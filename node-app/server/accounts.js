'use strict';

/**
 * 多账号管理 + 会话保活 + 飞书(Lark Suite)令牌续签。
 *
 * 设计要点（依据抓包证据）：
 *   1. 被动吸收：浏览器通道下 Set-Cookie 由 Chrome cookie store 自动吸收，
 *      每次保活后回读 Network.getAllCookies 覆盖账号 Cookie；
 *   2. 会话续命：sessionid 的 30 天窗口靠 Passport 滑动续期（探活触发轮换），
 *      biz_auth 不下发 sessionid/sid_guard（抓包 324 行证实只下发 LARK_SUITE_ACCESS_TOKEN）；
 *   3. biz_auth（POST /passport/user/biz_auth/）：用豆包会话换飞书委托令牌，
 *      d_pop 为本地现生成的 ES256 DPoP proof（服务端只验签名与 header 公钥匹配，免注册）；
 *   4. 每个账号独立浏览器 profile（user-data-dir），避免多账号 Cookie 互相覆盖。
 */

const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { LoginError, PassportClient } = require('./passport');
const { getSharedTransport } = require('./browser-transport');
const { parseSidGuard } = require('./session-keeper');

const DAY_MS = 24 * 60 * 60 * 1000;
// 保活周期：随机 3~5 天一次（错峰）
const KEEPALIVE_MIN_MS = 3 * DAY_MS;
const KEEPALIVE_JITTER_MS = 2 * DAY_MS;
// 巡检间隔
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;
// 会话剩余不足 7 天时提前强制保活
const SESSION_THRESHOLD_MS = 7 * DAY_MS;

const BIZ_AUTH_CLIENT_ID = 'cli_a872ee858eae100e';
const BIZ_AUTH_PATH = '/passport/user/biz_auth/';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** ES256 DPoP proof：header 内嵌公钥，payload 携带 htm/htu/iat/jti(/nonce)。 */
class DpopSigner {
  constructor(privKey, pubJwk) {
    this.privKey = privKey;
    this.pubJwk = pubJwk;
  }

  async proof(htu, { nonce } = {}) {
    const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: this.pubJwk };
    const payload = {
      jti: crypto.randomUUID(),
      htm: 'POST',
      htu,
      iat: Math.floor(Date.now() / 1000),
      ...(nonce ? { nonce } : {}),
    };
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = await crypto.webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      this.privKey,
      Buffer.from(input, 'utf8'),
    );
    return `${input}.${b64url(sig)}`;
  }
}

class AccountStore {
  /**
   * @param {object} opts
   * @param {string} opts.storeFile doubao_accounts.json 绝对路径
   * @param {string} opts.cookieDir Cookie 落盘目录
   * @param {string} opts.profilesRoot 每账号浏览器 profile 根目录
   * @param {string} [opts.defaultProfileDir] 兼容旧单账号流程的共享 profile
   * @param {(line:string)=>void} [opts.logger]
   */
  constructor({ storeFile, cookieDir, profilesRoot, defaultProfileDir, logger = () => {} } = {}) {
    this.storeFile = storeFile;
    this.cookieDir = cookieDir;
    this.profilesRoot = profilesRoot;
    this.defaultProfileDir = defaultProfileDir;
    this.log = logger;
    this.accounts = [];
    this.timer = null;
    this.busy = new Map();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.storeFile, 'utf8');
      const parsed = JSON.parse(raw);
      this.accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
    } catch {
      this.accounts = [];
    }
    return this.accounts;
  }

  async save() {
    await fs.mkdir(path.dirname(this.storeFile), { recursive: true });
    await fs.writeFile(
      this.storeFile,
      `${JSON.stringify({ accounts: this.accounts }, null, 2)}\n`,
      'utf8',
    );
  }

  async init(defaultCookieFile) {
    await this.load();
    // 兼容旧流程：库为空且默认 Cookie 文件已有登录态时，导入为默认账号
    if (!this.accounts.length && defaultCookieFile) {
      try {
        const cookies = JSON.parse(await fs.readFile(defaultCookieFile, 'utf8'));
        if (cookies && cookies.sessionid) {
          this.accounts.push(this.#blank({
            id: 'default',
            name: '默认账号',
            cookieFile: path.basename(defaultCookieFile),
            cookies,
            profileDir: this.defaultProfileDir,
          }));
          await this.save();
          this.log('[账号] 已导入默认 Cookie 为默认账号');
        }
      } catch {
        /* 没有默认 Cookie 则跳过 */
      }
    }
    this.start();
  }

  #blank(extra = {}) {
    return {
      id: crypto.randomUUID().slice(0, 8),
      name: '',
      userId: '',
      secUid: '',
      mobile: '',
      cookieFile: 'doubao_cookies.json',
      cookies: {},
      dpopPriv: '',
      dpopPub: null,
      lark: null,
      lastKeepAliveAt: 0,
      nextDueAt: Date.now() + Math.floor(Math.random() * 12 * 60 * 60 * 1000), // 首次错峰 0~12h
      invalid: false,
      lastError: '',
      createdAt: Date.now(),
      profileDir: '',
      ...extra,
    };
  }

  #profileOf(acc) {
    return acc.profileDir || path.join(this.profilesRoot, acc.id);
  }

  #cookieFilePath(acc) {
    return path.join(this.cookieDir, path.basename(acc.cookieFile || 'doubao_cookies.json'));
  }

  /** 登录成功后自动注册 / 更新账号（按 userId 幂等）。 */
  async upsertFromLogin(user, cookies, cookieFileName) {
    const userId = String(user.userId || user.user_id || '');
    let acc = this.accounts.find((a) => a.userId && a.userId === userId);
    if (!acc) {
      acc = this.#blank({
        name: user.name || '',
        userId,
        secUid: user.secUid || '',
        mobile: user.mobile || '',
        cookieFile: cookieFileName || acc?.cookieFile || 'doubao_cookies.json',
        cookies: cookies || {},
        nextDueAt: Date.now() + Math.floor(Math.random() * 12 * 60 * 60 * 1000),
      });
      this.accounts.push(acc);
    } else {
      acc.name = user.name || acc.name;
      acc.secUid = user.secUid || acc.secUid;
      acc.mobile = user.mobile || acc.mobile;
      acc.cookies = cookies || acc.cookies;
      acc.cookieFile = cookieFileName || acc.cookieFile;
      acc.invalid = false;
      acc.lastError = '';
      acc.nextDueAt = Date.now() + KEEPALIVE_MIN_MS + Math.floor(Math.random() * KEEPALIVE_JITTER_MS);
    }
    // 写一遍账号自己的 Cookie 文件，保证保活流程有落盘可读
    await fs.mkdir(this.cookieDir, { recursive: true });
    await fs.writeFile(this.#cookieFilePath(acc), `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8');
    await this.save();
    this.log(`[账号] 已登记账号：${acc.name || acc.id}（${this.accounts.length} 个）`);
    return acc.id;
  }

  async remove(id) {
    const before = this.accounts.length;
    this.accounts = this.accounts.filter((a) => a.id !== String(id));
    await this.save();
    return this.accounts.length < before;
  }

  /** 概览（不发网络请求）。 */
  list() {
    return this.accounts.map((acc) => this.#enrich(acc));
  }

  #enrich(acc) {
    const guard = parseSidGuard(acc.cookies && acc.cookies.sid_guard);
    const now = Date.now();
    const sessionExpiresAt = guard ? guard.expiresAt : null;
    const remainingMs = sessionExpiresAt ? sessionExpiresAt - now : null;
    // 账号体系判定：multi_sids 携带两个及以上会话（豆包+飞书）或已有飞书令牌 → 飞书打通账号
    const multiSids = String((acc.cookies && acc.cookies.multi_sids) || '');
    const sidCount = multiSids ? multiSids.split('|').filter(Boolean).length : 0;
    const isLarkLinked = sidCount >= 2 || Boolean(acc.lark && acc.lark.larkUid);
    return {
      id: acc.id,
      name: acc.name || '未命名账号',
      userId: acc.userId,
      userIdTail: acc.userId ? String(acc.userId).slice(-6) : '',
      secUid: acc.secUid,
      mobile: acc.mobile,
      cookieFile: acc.cookieFile,
      cookieCount: acc.cookies ? Object.keys(acc.cookies).length : 0,
      sessionIdTail: acc.cookies && acc.cookies.sessionid ? String(acc.cookies.sessionid).slice(-8) : '',
      sessionExpiresAt: sessionExpiresAt ? new Date(sessionExpiresAt).toISOString() : null,
      sessionRemainingDays: remainingMs === null ? null : Math.max(0, Math.round((remainingMs / DAY_MS) * 10) / 10),
      sessionValid: remainingMs === null ? !acc.invalid : remainingMs > 0,
      invalid: Boolean(acc.invalid),
      lastError: acc.lastError || '',
      accountType: isLarkLinked ? 'lark' : 'doubao',
      sidCount,
      createdAt: acc.createdAt ? new Date(acc.createdAt).toISOString() : null,
      lark: acc.lark
        ? {
            has: true,
            expiresAt: new Date(acc.lark.expiresAt).toISOString(),
            remainingDays: Math.max(0, Math.round(((acc.lark.expiresAt - now) / DAY_MS) * 10) / 10),
            larkUid: acc.lark.larkUid || '',
            larkTid: acc.lark.larkTid || '',
            scheme: acc.lark.scheme || 'DPoP',
          }
        : { has: false },
      lastKeepAliveAt: acc.lastKeepAliveAt ? new Date(acc.lastKeepAliveAt).toISOString() : null,
      nextCheckAt: acc.nextDueAt ? new Date(acc.nextDueAt).toISOString() : null,
    };
  }

  /** 账号的 DPoP 签名器（密钥对持久化在账号记录里）。 */
  async #dpop(acc) {
    if (acc.dpopPriv) {
      try {
        const privKey = await crypto.webcrypto.subtle.importKey(
          'pkcs8',
          Buffer.from(acc.dpopPriv, 'base64url'),
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign'],
        );
        if (acc.dpopPub) return new DpopSigner(privKey, acc.dpopPub);
        // 公钥缺失：无法重建 jwk，重生成整对密钥（旧令牌随之失效，重新签发即可）
      } catch {
        /* 密钥损坏则重生成 */
      }
    }
    // 现生成 P-256 密钥对并持久化（服务端免注册，仅验证签名与 header 公钥匹配）
    const pair = await crypto.webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    const pkcs8 = await crypto.webcrypto.subtle.exportKey('pkcs8', pair.privateKey);
    const rawPub = await crypto.webcrypto.subtle.exportKey('raw', pair.publicKey);
    const pub = Buffer.from(rawPub);
    acc.dpopPriv = b64url(pkcs8);
    acc.dpopPub = { kty: 'EC', crv: 'P-256', ext: true, key_ops: ['verify'], x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) };
    const privKey = pair.privateKey;
    await this.save();
    return new DpopSigner(privKey, acc.dpopPub);
  }

  /** 飞书令牌续签：POST /passport/user/biz_auth/（页面内 fetch，SDK 自动补签名）。 */
  async #renewLark(client, acc, log) {
    const signer = await this.#dpop(acc);
    const htu = 'https://accounts.doubao.com' + BIZ_AUTH_PATH;
    const attempt = async (nonce) =>
      client.request('POST', BIZ_AUTH_PATH, {
        client_id: BIZ_AUTH_CLIENT_ID,
        client_type: 'Lark',
        scope: 'internal',
        d_pop: await signer.proof(htu, { nonce }),
        terminal_type: '1',
        os_type: '1',
      });

    log('[飞书] 调用 biz_auth 续签 LARK_SUITE_ACCESS_TOKEN（DPoP 自签）');
    let payload = await attempt();
    let data = (payload && payload.data) || {};

    // dpop-nonce 握手兜底：响应体若携带 nonce（或明确 nonce 相关错误）则带 nonce 重试一次
    if (!data.access_token) {
      const nonce = (payload && (payload.dpop_nonce || payload.nonce)) || (data && (data.dpop_nonce || data.nonce));
      if (nonce) {
        log('[飞书] 响应要求 DPoP nonce，重试一次');
        payload = await attempt(nonce);
        data = (payload && payload.data) || {};
      }
    }

    if (!data.access_token) {
      const code = (data && data.error_code) || (payload && payload.error_code) || 'unknown';
      throw new LoginError(`biz_auth 未返回 access_token（code=${code}）`, 'LARK_RENEW_FAILED');
    }

    acc.lark = {
      token: data.access_token,
      expiresAt: Date.now() + (Number(data.expires_in) || 604800) * 1000,
      larkUid: data.lark_uid || '',
      larkTid: data.lark_tid || '',
      scheme: data.auth_scheme || 'DPoP',
    };
    log(`[成功] 飞书令牌已续签（有效期 ${Math.round((acc.lark.expiresAt - Date.now()) / DAY_MS)} 天）`);
    return acc.lark;
  }

  /**
   * 单账号保活：注入 Cookie → 重载页面 → 探活 + 吸收轮换 → 飞书令牌续签。
   */
  async keepalive(id, opts = {}) {
    const log = typeof opts === 'function' ? opts : opts.log || this.log;
    const key = String(id);
    if (this.busy.has(key)) return this.busy.get(key);
    const job = this.#doKeepalive(key, log).finally(() => this.busy.delete(key));
    this.busy.set(key, job);
    return job;
  }

  async #doKeepalive(id, log) {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) throw new LoginError(`账号不存在：${id}`, 'NO_ACCOUNT');
    if (!acc.cookies || !acc.cookies.sessionid) {
      throw new LoginError(`账号 ${acc.name || id} 没有 sessionid，请重新登录`, 'NO_SESSION');
    }

    const profileDir = this.#profileOf(acc);
    log(`[保活] 账号「${acc.name || acc.id}」开始（profile：${path.basename(profileDir)}）`);
    const transport = getSharedTransport({ profileDir, logger: log });
    await transport.ensure();
    await transport.setCookies(acc.cookies);
    await transport.reload();

    const client = new PassportClient({ transport: 'browser', profileDir });
    client.setLogger(log);
    try {
      log('[保活] 调用账号信息接口探活（等待 Passport 滑动续期）');
      const payload = await client.request('GET', '/passport/account/info/v2/');
      const info = (payload && payload.data) || {};
      const valid = (payload && payload.message === 'success') || info.user_id_str || info.user_id;
      if (!valid) {
        acc.invalid = true;
        acc.lastError = `登录态已失效（error_code=${info.error_code || 'unknown'}）`;
        await this.save();
        throw new LoginError(`账号 ${acc.name || id} 登录态已失效，请重新登录`, 'SESSION_INVALID');
      }

      // 吸收轮换 Cookie
      const live = await transport.cookies().catch(() => ({}));
      const oldSid = String(acc.cookies.sessionid);
      acc.cookies = { ...acc.cookies, ...live };
      const rotated = acc.cookies.sessionid && String(acc.cookies.sessionid) !== oldSid;
      acc.invalid = false;
      acc.lastError = '';
      acc.lastKeepAliveAt = Date.now();
      acc.nextDueAt =
        Date.now() + KEEPALIVE_MIN_MS + Math.floor(Math.random() * KEEPALIVE_JITTER_MS);
      if (info.name || info.screen_name) acc.name = info.name || info.screen_name;
      acc.userId = String(info.user_id_str || info.user_id || acc.userId || '');

      await fs.writeFile(this.#cookieFilePath(acc), `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8');
      if (rotated) log(`[成功] sessionid 已轮换（尾号 ${oldSid.slice(-8)} → ${String(acc.cookies.sessionid).slice(-8)}）`);
      else log('[信息] sessionid 未轮换，会话仍被服务端认可');

      // 飞书令牌续签（失败不影响会话保活结果）
      let lark = null;
      try {
        lark = await this.#renewLark(client, acc, log);
      } catch (err) {
        log(`[信息] 飞书令牌续签失败（不影响会话）：${err.message}`);
      }

      await this.save();
      const status = this.#enrich(acc);
      return { ok: true, rotated, lark: lark ? { has: true, expiresAt: status.lark.expiresAt, remainingDays: status.lark.remainingDays } : { has: false }, status };
    } finally {
      await client.close().catch(() => {});
    }
  }

  /** 后台巡检：错峰保活每个账号。 */
  start() {
    if (this.timer) return;
    const run = async () => {
      const now = Date.now();
      for (const acc of this.accounts.slice()) {
        const guard = parseSidGuard(acc.cookies && acc.cookies.sid_guard);
        const sessionUrgent =
          guard && guard.expiresAt - now > 0 && guard.expiresAt - now < SESSION_THRESHOLD_MS;
        const due = acc.nextDueAt || 0;
        if (!acc.invalid && acc.cookies && acc.cookies.sessionid && (now >= due || sessionUrgent)) {
          if (sessionUrgent) this.log(`[保活] 账号「${acc.name || acc.id}」会话临近过期，提前保活`);
          try {
            await this.keepalive(acc.id);
          } catch (err) {
            this.log(`[保活] 账号「${acc.name || acc.id}」保活失败：${err.message}`);
          }
        }
      }
    };
    const first = setTimeout(run, 60 * 1000);
    if (first.unref) first.unref();
    this.timer = setInterval(run, SWEEP_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
    this.log('[账号] 保活巡检已启动：错峰 3~5 天/账号，会话剩余 <7 天提前强制');
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = { AccountStore, DpopSigner, BIZ_AUTH_CLIENT_ID, BIZ_AUTH_PATH };
