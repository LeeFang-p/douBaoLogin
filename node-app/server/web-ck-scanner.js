'use strict';

/**
 * 网页 CK 代扫码（设备 B = 扫码方）。
 *
 * 用已登录豆包的网页会话（Cookie 罐）代替手机 App 确认二维码，协议链路
 * （自 scan-login_page.6191f612.js / async-2728.js 反解，2026-12-04 实证）：
 *   1. POST /passport/mobile/scan_qrcode/?token=<token>&aid=482431…（带 CK 会话）
 *      → 返回扫码方信息 + confirmed_url（相对串，内含 csrf_token / csrf_ts）
 *   2. POST /passport/mobile/confirm_qrcode/?decision=0&token=…&csrf_token=…&csrf_ts=…
 *      → decision=0 才是「同意」，1=拒绝（与直觉相反，已实证）
 *
 * 独立浏览器 profile 注入 CK 发起请求（与被登录方设备 A 隔离，
 * 同一 profile 既生成又确认会被判定 refused，见 v3 实验记录）。
 */

const path = require('node:path');
const { getSharedTransport } = require('./browser-transport');

const MOBILE_PARAMS =
  'passport_jssdk_version=4.4.6&passport_jssdk_type=normal&is_from_ttaccountsdk=1&aid=482431&language=zh&account_app_language=zh-CN';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从 confirmed_url（可能是 "?a=1&b=2" 相对串）提取 csrf_token / csrf_ts。 */
function parseCsrf(confirmedUrl) {
  const raw = String(confirmedUrl || '');
  const qs = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw.replace(/^\?/, '');
  const q = new URLSearchParams(qs);
  return { csrfToken: q.get('csrf_token') || '', csrfTs: q.get('csrf_ts') || '' };
}

class WebCkScanner {
  constructor({ profileRoot, logger } = {}) {
    this.profileRoot = profileRoot; // 扫码方 profile 存放目录（按 sessionid 尾号隔离）
    this.log = logger || (() => {});
  }

  /**
   * 用 CK 扫码并确认。返回 { scan, confirm, csrfToken, scannerInfo }。
   * @param {object} opts
   * @param {object} opts.cookieJar   豆包网页 Cookie 罐（{name: value}）
   * @param {string} opts.token       二维码 token（设备 A 的 get_qrcode 返回）
   * @param {string} [opts.decision]  确认语义，默认 '0'（同意）
   */
  async scanAndConfirm({ cookieJar, token, decision = '0' } = {}) {
    if (!cookieJar || !cookieJar.sessionid) {
      throw new Error('Cookie 罐缺少 sessionid，无法作为扫码方');
    }
    if (!token) throw new Error('缺少二维码 token');

    // profile 按 sessionid 尾号隔离，避免多账号 Cookie 互相污染
    const sidTail = String(cookieJar.sessionid).slice(-8) || 'unknown';
    const profileDir = path.join(this.profileRoot, `webck-${sidTail}`);
    const transport = getSharedTransport({ profileDir });
    await transport.setCookiesForDomain(cookieJar, '.doubao.com');
    this.log(`[CK扫] 已注入会话 Cookie（${Object.keys(cookieJar).length} 条，sid 尾号 …${sidTail}）`);

    // 1) 标记扫码：scan_qrcode → confirmed_url 内含 csrf
    const scan = await transport.pageFetch({
      url: `https://accounts.doubao.com/passport/mobile/scan_qrcode/?token=${encodeURIComponent(token)}&${MOBILE_PARAMS}`,
      method: 'POST',
    });
    let scanData = {};
    try {
      scanData = JSON.parse(scan.text || '{}');
    } catch {}
    const d = scanData.data || {};
    this.log(
      `[CK扫] scan_qrcode HTTP ${scan.status} error_code=${d.error_code} 扫码方=${d.name || ''} 归属地=${d.address || ''} risklevel=${d.risklevel}`,
    );
    if (d.error_code) {
      throw new Error(`扫码失败（error_code=${d.error_code}）：${d.description || d.message || scan.text.slice(0, 120)}`);
    }

    const { csrfToken, csrfTs } = parseCsrf(d.confirmed_url);
    this.log(`[CK扫] csrf_token=${csrfToken ? '已获取' : '(空)'} csrf_ts=${csrfTs ? '已获取' : '(空)'}`);

    // 2) 确认登录：decision=0=同意
    const qstr = `decision=${decision}&token=${encodeURIComponent(token)}&csrf_token=${encodeURIComponent(csrfToken)}&csrf_ts=${encodeURIComponent(csrfTs)}`;
    const confirm = await transport.pageFetch({
      url: `https://accounts.doubao.com/passport/mobile/confirm_qrcode/?${qstr}&${MOBILE_PARAMS}`,
      method: 'POST',
    });
    let confirmData = {};
    try {
      confirmData = JSON.parse(confirm.text || '{}');
    } catch {}
    this.log(`[CK扫] confirm_qrcode HTTP ${confirm.status}: ${String(confirm.text || '').slice(0, 160)}`);
    if ((confirmData.data || {}).error_code) {
      throw new Error(
        `确认失败（error_code=${confirmData.data.error_code}）：${confirmData.data.description || confirm.text.slice(0, 120)}`,
      );
    }

    return {
      scan: d,
      confirm: confirmData.data || confirmData,
      csrfToken,
      scannerInfo: { name: d.name || '', address: d.address || '', risklevel: d.risklevel },
    };
  }
}

module.exports = { WebCkScanner, parseCsrf };
