'use strict';

/**
 * 统一 Web 浏览器人格与请求头（对齐 curl_cffi chrome146 与本地抓包）：
 *   - 消除同一账号在登录/保活(Chrome 157)、巡检(Chrome 158)、去水印(2.38.20)、
 *     养号(2.36.14)、画布(Chrome 147)之间切换 5 套不同版本的“人格分裂”特征。
 *   - 补齐真实 Chrome 必带的 sec-ch-ua* / sec-fetch-* / Accept-Language 头。
 *   - 统一处理 Fetch 响应的 Set-Cookie 吸收回写，刷新 msToken / ttwid / sid_guard。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const CURL_BRIDGE_PY = path.join(PROJECT_ROOT, 'doubao-web-mcp', 'curl_http_bridge.py');

function resolvePythonBin() {
  if (process.env.DOUBAO_PYTHON) return process.env.DOUBAO_PYTHON;
  const winPy = path.join(PROJECT_ROOT, 'doubao-web-mcp', '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(winPy)) return winPy;
  const nixPy = path.join(PROJECT_ROOT, 'doubao-web-mcp', '.venv', 'bin', 'python');
  if (fs.existsSync(nixPy)) return nixPy;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function makeResponseShim(payload) {
  const status = Number(payload?.status || 0);
  const rawHeaders = payload?.headers && typeof payload.headers === 'object' ? payload.headers : {};
  const setCookies = Array.isArray(payload?.setCookies) ? payload.setCookies : [];
  const textBody = String(payload?.text || '');
  const b64 = String(payload?.bodyBase64 || '');
  const headers = {
    get(name) {
      const k = String(name || '').toLowerCase();
      if (k === 'set-cookie') return setCookies[0] || null;
      return k in rawHeaders ? rawHeaders[k] : null;
    },
    getSetCookie() {
      return setCookies.slice();
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async text() {
      return textBody;
    },
    async json() {
      return JSON.parse(textBody);
    },
    async arrayBuffer() {
      const buf = b64 ? Buffer.from(b64, 'base64') : Buffer.from(textBody, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

/**
 * 走 Python curl_cffi (chrome146 TLS/HTTP2) 发 HTTP 请求，避免 Node undici TLS 指纹暴露。
 */
function chromeFetch(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15_000;
  const body = options.body !== undefined && options.body !== null ? String(options.body) : null;
  const reqSpec = {
    url: String(url),
    method: String(options.method || 'GET').toUpperCase(),
    headers: options.headers || {},
    body,
    proxy: String(options.proxy || '').trim(),
    timeoutMs,
    redirect: options.redirect || 'follow',
  };
  return new Promise((resolve, reject) => {
    const py = resolvePythonBin();
    const child = spawn(py, [CURL_BRIDGE_PY], {
      cwd: path.dirname(CURL_BRIDGE_PY),
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });
    let out = '';
    let errText = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`chromeFetch timeout (${timeoutMs}ms)`));
    }, timeoutMs + 5000);
    if (timer.unref) timer.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errText += d; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out.trim() || '{}');
        if (!parsed.status && parsed.error) {
          return reject(new Error(parsed.error));
        }
        resolve(makeResponseShim(parsed));
      } catch (e) {
        reject(new Error(`chromeFetch bad response: ${errText || out.slice(0, 120) || e.message}`));
      }
    });
    child.stdin.end(JSON.stringify(reqSpec));
  });
}

const WEB_CHROME_MAJOR = '146';
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + `(KHTML, like Gecko) Chrome/${WEB_CHROME_MAJOR}.0.0.0 Safari/537.36`;
const WEB_SEC_CH_UA = `"Chromium";v="${WEB_CHROME_MAJOR}", "Not-A.Brand";v="99", "Google Chrome";v="${WEB_CHROME_MAJOR}"`;
const WEB_PC_VERSION = '3.48.5';

const INTERNAL_COOKIE_META_KEYS = new Set([
  'device_id',
  'web_id',
  'fp',
  '_device_id',
  '_web_id',
  'ua',
  'chromeMajor',
  'chrome_major',
]);

/** 判断是否为本地内部元数据键（严禁拼入 HTTP Cookie 头或注入浏览器 Cookie）。 */
function isInternalCookieKey(name) {
  const k = String(name || '').trim();
  return !k || k.startsWith('_') || INTERNAL_COOKIE_META_KEYS.has(k);
}

/** 统一组装干净的 HTTP Cookie 请求头，自动剔除一切内部元数据键。 */
function formatCookiesHeader(cookies) {
  if (!cookies || typeof cookies !== 'object') return '';
  return Object.entries(cookies)
    .filter(([k, v]) => !isInternalCookieKey(k) && v !== null && v !== undefined && String(v) !== '')
    .map(([k, v]) => `${k}=${typeof v === 'object' ? (v.value ?? '') : v}`)
    .join('; ');
}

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
    const rawStr = String(line || '');
    const semi = rawStr.indexOf(';');
    const pair = (semi >= 0 ? rawStr.slice(0, semi) : rawStr).trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (isInternalCookieKey(name)) continue;
    if (/expires=thu,\s*01\s*jan\s*1970/i.test(rawStr) || /max-age=0\b/i.test(rawStr)) continue;
    if (!value) continue;
    if (String(cookieMap[name] || '') !== value) {
      cookieMap[name] = value;
      updatedKeys.push(name);
    }
  }
  const coreRotated = updatedKeys.some((k) => ['sessionid', 'sessionid_ss', 'sid_guard', 's_v_web_id'].includes(k));
  return { changed: updatedKeys.length > 0, coreRotated, updatedKeys };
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
  INTERNAL_COOKIE_META_KEYS,
  isInternalCookieKey,
  formatCookiesHeader,
  buildDoubaoHeaders,
  absorbSetCookies,
  makeValidVerifyFp,
  resolvePythonBin,
  chromeFetch,
};
