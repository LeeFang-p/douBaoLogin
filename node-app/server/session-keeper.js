'use strict';

/**
 * 会话保活 / 自动续期（参考豆包客户端的会话维持机制）。
 *
 * 原理：字节 Passport 的 sessionid 没有 refresh_token 协议，采用「滑动续期」：
 *   1. 客户端本地保存 sid_guard = "sessionid|签发时间|有效期|过期日期"；
 *   2. 客户端定期带着会话访问 Passport（账号信息等接口）；
 *   3. 服务端判断会话临近过期时，通过 Set-Cookie 轮换出新 sessionid + 新 sid_guard；
 *   4. 客户端用新 Cookie 覆盖本地，实现无感续期。
 *
 * 这里用浏览器通道复刻第 2~4 步：
 *   - 把落盘的 Cookie 注入持久化浏览器 profile；
 *   - 重载豆包首页（登录态下前端 SSO 自动校验会话）；
 *   - 在页面内调用 /passport/account/info/v2/（SDK 自动补签名）触发服务端续期判定；
 *   - 读取浏览器最新 Cookie，若 sessionid 已轮换则覆盖落盘文件。
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { LoginError, PassportClient } = require('./passport');
// 保活/续期已改为纯 HTTP（不复用浏览器通道），这里不再需要 browser-transport

const DAY_MS = 24 * 60 * 60 * 1000;
// 剩余不足 7 天时主动续期（豆包 sessionid 有效期 30 天）
const REFRESH_THRESHOLD_MS = 7 * DAY_MS;
// 后台巡检间隔：6 小时
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 解析 sid_guard："sid|签发秒|有效期秒|过期日期"。 */
function parseSidGuard(value) {
  if (!value) return null;
  let raw = String(value);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* 保持原样 */
  }
  const parts = raw.split('|');
  if (parts.length < 3) return null;
  const sid = parts[0];
  const issuedAt = Number(parts[1]) * 1000;
  const ttlSec = Number(parts[2]);
  if (!sid || !Number.isFinite(issuedAt) || !ttlSec) return null;
  return { sid, issuedAt, ttlSec, expiresAt: issuedAt + ttlSec * 1000 };
}

class SessionKeeper {
  /**
   * @param {object} opts
   * @param {string} opts.cookieFile 落盘 Cookie 的绝对路径
   * @param {string} opts.profileDir 浏览器 profile 目录（与登录共用同一设备信任）
   * @param {(line:string)=>void} [opts.logger]
   */
  constructor({ cookieFile, profileDir, deviceFile = '', onRefreshed = null, logger = () => {} } = {}) {
    this.cookieFile = cookieFile;
    this.profileDir = profileDir;
    this.deviceFile = deviceFile;
    this.onRefreshed = typeof onRefreshed === 'function' ? onRefreshed : null;
    this.log = logger;
    this.timer = null;
    this.refreshing = null;
  }

  async readCookies() {
    try {
      const raw = await fs.readFile(this.cookieFile, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /** 当前登录态概览（不发起网络请求）。 */
  async status() {
    const cookies = await this.readCookies();
    if (!cookies || !Object.keys(cookies).length) {
      return { exists: false, loggedIn: false, message: '尚未保存过登录 Cookie' };
    }
    if (!cookies.sessionid) {
      return { exists: true, loggedIn: false, message: 'Cookie 中没有 sessionid，登录态无效' };
    }
    const guard = parseSidGuard(cookies.sid_guard);
    const now = Date.now();
    const remainingMs = guard ? guard.expiresAt - now : null;
    const remainingDays = remainingMs === null ? null : Math.max(0, remainingMs / DAY_MS);
    const expired = remainingMs !== null && remainingMs <= 0;
    return {
      exists: true,
      loggedIn: !expired,
      expired,
      sessionIdTail: String(cookies.sessionid).slice(-8),
      issuedAt: guard ? new Date(guard.issuedAt).toISOString() : null,
      expiresAt: guard ? new Date(guard.expiresAt).toISOString() : null,
      ttlDays: guard ? Math.round((guard.ttlSec * 1000) / DAY_MS) : null,
      remainingDays: remainingDays === null ? null : Math.round(remainingDays * 10) / 10,
      needsRefresh: remainingMs !== null && remainingMs > 0 && remainingMs < REFRESH_THRESHOLD_MS,
      cookieCount: Object.keys(cookies).length,
    };
  }

  /**
   * 触发一次续期：注入 Cookie → 重载页面（SSO 校验）→ 调账号信息接口 → 回读 Cookie。
   * @returns {Promise<{ok:boolean, rotated:boolean, valid:boolean, user?:object, status:object}>}
   */
  async refresh({ log = this.log } = {}) {
    // 同一时刻只允许一个续期任务
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.#doRefresh(log).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async #doRefresh(log) {
    const oldCookies = await this.readCookies();
    if (!oldCookies || !oldCookies.sessionid) {
      throw new LoginError('还没有可续期的登录态，请先完成一次登录', 'NO_SESSION');
    }
    const oldSid = String(oldCookies.sessionid);

    log('[续期] 直连 Passport 探活（纯 API，不起浏览器）');
    const client = new PassportClient({
      transport: 'direct',
      cookies: oldCookies,
      deviceFile: this.deviceFile || undefined,
    });
    client.setLogger(log);
    let payload;
    try {
      payload = await client.request('GET', '/passport/account/info/v2/');
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }

    const info = (payload && payload.data) || {};
    const valid = Boolean(payload && (payload.message === 'success' || info.user_id_str || info.user_id));
    if (!valid) {
      await client.close().catch(() => {});
      const code = info && info.error_code;
      throw new LoginError(
        `登录态已失效（${code || 'no user'}），无法续期，请重新走一次短信登录`,
        'SESSION_INVALID',
      );
    }

    // 吸收轮换 Cookie：rawFetch 内 CookieJar.absorb 已把 Set-Cookie 灌进 jar
    const live = client.cookies.toJSON();
    const merged = { ...oldCookies, ...live };

    const newSid = String(merged.sessionid || '');
    const rotated = Boolean(newSid) && newSid !== oldSid;
    const guard = parseSidGuard(merged.sid_guard);

    const target = this.cookieFile;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    await client.close().catch(() => {});

    if (typeof this.onRefreshed === 'function') {
      await this.onRefreshed({
        cookies: merged,
        rotated,
        user: {
          userId: info.user_id_str || info.user_id || '',
          name: info.name || info.screen_name || '',
        },
      }).catch(() => {});
    }

    if (rotated) {
      log(`[成功] sessionid 已轮换（尾号 ${oldSid.slice(-8)} → ${newSid.slice(-8)}），新 Cookie 已落盘`);
    } else {
      log('[信息] sessionid 未轮换，会话仍被服务端认可（滑动续期按需触发）');
    }
    if (guard) {
      log(
        `[信息] 当前会话有效期至 ${new Date(guard.expiresAt).toLocaleString('zh-CN')}（约 ${Math.round(
          (guard.expiresAt - Date.now()) / DAY_MS,
        )} 天）`,
      );
    }

    const st = await this.status();
    return {
      ok: true,
      rotated,
      valid: true,
      user: {
        userId: info.user_id_str || info.user_id || '',
        name: info.name || info.screen_name || '',
      },
      status: st,
    };
  }

  /** 启动后台巡检：每 6 小时检查一次，临近过期（<7 天）自动续期。 */
  start() {
    if (this.timer) return;
    const run = async () => {
      try {
        const st = await this.status();
        if (!st.loggedIn) return;
        if (st.needsRefresh) {
          this.log(`[保活] 会话剩余 ${st.remainingDays} 天（<7 天），自动续期`);
          await this.refresh().catch((err) => {
            this.log(`[保活] 自动续期失败：${err.message}`);
          });
        }
      } catch {
        /* 巡检失败静默，下轮再试 */
      }
    };
    const first = setTimeout(run, 30 * 1000);
    if (first.unref) first.unref();
    this.timer = setInterval(run, CHECK_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
    this.log('[保活] 会话巡检已启动：每 6 小时检查一次，剩余不足 7 天自动续期');
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = { SessionKeeper, parseSidGuard, REFRESH_THRESHOLD_MS, CHECK_INTERVAL_MS };
