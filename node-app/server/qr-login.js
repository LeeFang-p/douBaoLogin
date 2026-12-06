'use strict';

/**
 * 扫码登录（QR）：复用浏览器签名通道，在豆包页面上下文里调用 Passport Web 的
 * 二维码接口，由页面 SDK 自动补全 sign / msToken / a_bogus。
 *
 * 流程（与抓包一致）：
 *   1. GET /passport/web/get_qrcode/            → { qrcode(dataURL), token, expire_time }
 *   2. GET /passport/web/check_qrconnect/?token → status: new → scanned → confirmed
 *   3. confirmed 后 navigate(redirect_url)      → 服务端 Set-Cookie 建立会话
 *   4. 回读浏览器 Cookie（含 HttpOnly）→ 落盘 + 登记账号
 */

const fs = require('node:fs');
const path = require('node:path');
const { getSharedTransport } = require('./browser-transport');

const AID = '497858';
const NEXT = 'https%3A%2F%2Fwww.doubao.com';
const SDK_PARAMS = `passport_jssdk_version=4.4.6&passport_jssdk_type=normal&is_from_ttaccountsdk=1&aid=${AID}&language=zh&account_app_language=zh-CN`;

const QR_GET_URL = `https://accounts.doubao.com/passport/web/get_qrcode/?next=${NEXT}&${SDK_PARAMS}`;
const qrCheckUrl = (token) =>
  `https://accounts.doubao.com/passport/web/check_qrconnect/?next=${NEXT}&token=${encodeURIComponent(token)}&${SDK_PARAMS}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class QrLoginManager {
  constructor({ profileDir, cookieDir, onAccount, logger } = {}) {
    this.profileDir = profileDir;
    this.cookieDir = cookieDir;
    this.onAccount = onAccount; // async ({user, cookies, cookieFileName}) => accountId
    this.log = logger || (() => {});
    this.state = null; // { token, image, expireAt, startedAt, status, user, redirectUrl }
    this.busy = false;
  }

  /** 生成二维码（同一 token 有效期内复用，不重复请求）。 */
  async start({ cookieFile = 'doubao_cookies.json', profileDir } = {}) {
    if (this.busy) throw new Error('扫码登录正在进行中，请稍候');
    const effectiveProfile = profileDir || this.profileDir;
    if (
      effectiveProfile === this.profileDir &&
      this.state &&
      this.state.token &&
      Date.now() < this.state.expireAt - 5000
    ) {
      return { ...this.state, image: this.state.image, reused: true };
    }

    this.busy = true;
    const transport = getSharedTransport({ profileDir: effectiveProfile });
    try {
      const res = await transport.request({ url: QR_GET_URL, method: 'GET' });
      const json = JSON.parse(res.text || '{}');
      const data = json.data || {};
      if (json.error_code || data.error_code) {
        throw new Error(`获取二维码失败：${json.message || data.description || res.status}`);
      }
      if (!data.qrcode || !data.token) {
        throw new Error(`二维码响应缺少关键字段（token=${Boolean(data.token)}）`);
      }
      this.state = {
        token: data.token,
        image: data.qrcode,
        expireAt: Number(data.expire_time || 0) * 1000 || Date.now() + 5 * 60 * 1000,
        startedAt: Date.now(),
        status: 'new',
        user: null,
        redirectUrl: '',
        cookieFile: cookieFile || 'doubao_cookies.json',
      };
      this.log(`[扫码] 二维码已生成（token 尾号 ${this.state.token.slice(-6)}，约 5 分钟有效）`);
      return { ...this.state, reused: false };
    } finally {
      this.busy = false;
    }
  }

  /**
   * 轮询扫码状态。confirmed 时自动完成落地：navigate(redirect_url) →
   * 回读 Cookie → 落盘 → 登记账号。
   */
  async poll() {
    if (!this.state || !this.state.token) {
      return { status: 'idle', message: '请先生成二维码' };
    }
    if (this.state.status === 'confirmed') {
      return { status: 'confirmed', user: this.state.user, message: '登录成功' };
    }
    if (Date.now() > this.state.expireAt) {
      this.state.status = 'expired';
      return { status: 'expired', message: '二维码已过期，请刷新重新生成' };
    }

    const transport = getSharedTransport({ profileDir: this.profileDir });
    const res = await transport.request({
      url: qrCheckUrl(this.state.token),
      method: 'GET',
    });
    const json = JSON.parse(res.text || '{}');
    const data = json.data || {};
    const status = data.status || 'unknown';

    if (status === 'scanned') {
      const who = data.scan_user_info?.screen_name || '';
      this.log(`[扫码] 已扫码${who ? `（${who}）` : ''}，等待手机上确认`);
    }

    if (status === 'confirmed') {
      this.state.status = 'confirmed';
      this.state.redirectUrl = data.redirect_url || 'https://www.doubao.com';
      const rawUser = data.user_data || {};
      const user = {
        name: rawUser.screen_name || rawUser.name || '',
        userId: rawUser.user_id_str || String(rawUser.user_id || ''),
        secUid: rawUser.sec_user_id || '',
        mobile: '',
        appId: rawUser.app_id || '',
        avatar: rawUser.avatar_url || '',
      };
      this.state.user = user;
      this.log(`[扫码] 已确认（${user.name}），正在建立会话…`);

      // 落地：跟随 redirect_url，让服务端 Set-Cookie 建立完整会话
      await transport.navigate(this.state.redirectUrl);
      const cookies = await transport.cookies();
      if (!cookies.sessionid) {
        this.log('[扫码] 首次落地未拿到 sessionid，重试一次');
        await sleep(2000);
        await transport.navigate(this.state.redirectUrl);
        Object.assign(cookies, await transport.cookies());
      }
      if (!cookies.sessionid) {
        this.state.status = 'failed';
        throw new Error('扫码已确认但会话未建立（未拿到 sessionid），请重试');
      }
      this.state.cookies = cookies;
      this.log(`[扫码] 会话已建立（Cookie ${Object.keys(cookies).length} 条）`);

      let accountId = '';
      if (typeof this.onAccount === 'function') {
        accountId = await this.onAccount({ user, cookies, cookieFile: this.state.cookieFile, loginMethod: 'doubao_qr' }).catch((err) => {
          this.log(`[扫码] 账号登记失败：${err.message}`);
          return '';
        });
      }
      return { status: 'confirmed', user, accountId, message: '登录成功' };
    }

    this.state.status = status;
    const text =
      status === 'new'
        ? '等待扫码'
        : status === 'scanned'
          ? '已扫码，请在手机上确认'
          : `状态：${status}`;
    return { status, message: text };
  }

  /** 自动扫码成功后同步内部状态，让 poll() 也返回 confirmed。 */
  markConfirmed(user) {
    if (this.state && this.state.token) {
      this.state.status = 'confirmed';
      this.state.user = user || null;
    }
  }

  /** 清空当前二维码状态（过期刷新 / 取消）。 */
  reset() {
    this.state = null;
    return { ok: true };
  }
}

module.exports = { QrLoginManager };
