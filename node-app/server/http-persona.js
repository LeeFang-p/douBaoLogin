'use strict';

/**
 * 统一 Web 浏览器人格与请求头（对齐 curl_cffi chrome146 与本地抓包）：
 *   - 消除同一账号在登录/保活(Chrome 157)、巡检(Chrome 158)、去水印(2.38.20)、
 *     养号(2.36.14)、画布(Chrome 147)之间切换 5 套不同版本的“人格分裂”特征。
 *   - 补齐真实 Chrome 必带的 sec-ch-ua* / sec-fetch-* / Accept-Language 头。
 *   - 统一处理 Fetch 响应的 Set-Cookie 吸收回写，刷新 msToken / ttwid / sid_guard。
 */

const crypto = require('node:crypto');

const WEB_CHROME_MAJOR = '146';
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + `(KHTML, like Gecko) Chrome/${WEB_CHROME_MAJOR}.0.0.0 Safari/537.36`;
const WEB_SEC_CH_UA = `"Chromium";v="${WEB_CHROME_MAJOR}", "Not-A.Brand";v="99", "Google Chrome";v="${WEB_CHROME_MAJOR}"`;
const WEB_PC_VERSION = '3.48.5';

function buildDoubaoHeaders({
  cookie = '',
  origin = 'https://www.doubao.com',
  referer = 'https://www.doubao.com/',
  secFetchSite = 'same-origin',
  contentType = '',
  accept = 'application/json, text/plain, */*',
  extra = {},
} = {}) {
  const headers = {
    'User-Agent': WEB_UA,
    Accept: accept,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Origin: origin,
    Referer: referer,
    'sec-ch-ua': WEB_SEC_CH_UA,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-site': secFetchSite,
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    priority: 'u=1, i',
  };
  if (contentType) headers['Content-Type'] = contentType;
  if (cookie) headers.Cookie = cookie;
  if (extra && typeof extra === 'object') {
    Object.assign(headers, extra);
  }
  return headers;
}

/** 从 Node fetch Response 的 Set-Cookie 头吸收轮换后的 Cookie（如 msToken/ttwid/sid_guard）。 */
function absorbSetCookies(resp, cookieMap) {
  if (!resp || !resp.headers || !cookieMap || typeof cookieMap !== 'object') {
    return { changed: false, updatedKeys: [] };
  }
  let rawList = [];
  if (typeof resp.headers.getSetCookie === 'function') {
    rawList = resp.headers.getSetCookie() || [];
  } else if (typeof resp.headers.get === 'function') {
    const single = resp.headers.get('set-cookie');
    if (single) rawList = [single];
  }
  const updatedKeys = [];
  for (const line of rawList) {
    const semi = String(line || '').indexOf(';');
    const pair = (semi >= 0 ? String(line).slice(0, semi) : String(line)).trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name || !value) continue;
    if (String(cookieMap[name] || '') !== value) {
      cookieMap[name] = value;
      updatedKeys.push(name);
    }
  }
  return { changed: updatedKeys.length > 0, updatedKeys };
}

/**
 * 为尚未采集到真实 s_v_web_id 的账号生成符合字节 sec-sdk 结构的确定性占位 fp，
 * 避免以前 `verify_<19位纯数字>` 一眼被网关识别为脚本拼接。
 */
function makeValidVerifyFp(seed = '') {
  const hash = crypto.createHash('sha256').update(`doubao_svid:${seed || crypto.randomUUID()}`).digest();
  const base36 = '0123456789abcdefghijklmnopqrstuvwxyz';
  const b62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  // 时间戳前缀（m + 7位 base36，对齐 verify_mxxxxxxx）
  let tsPart = 'm';
  for (let i = 0; i < 7; i += 1) tsPart += base36[hash[i] % base36.length];
  const seg = (offset, len) => {
    let out = '';
    for (let i = 0; i < len; i += 1) {
      out += b62[hash[(offset + i) % hash.length] % b62.length];
    }
    return out;
  };
  return `verify_${tsPart}_${seg(7, 8)}_${seg(15, 4)}_${seg(19, 4)}_${seg(23, 4)}_${seg(27, 12)}`;
}

module.exports = {
  WEB_CHROME_MAJOR,
  WEB_UA,
  WEB_SEC_CH_UA,
  WEB_PC_VERSION,
  buildDoubaoHeaders,
  absorbSetCookies,
  makeValidVerifyFp,
};
