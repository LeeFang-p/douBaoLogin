'use strict';

/**
 * 豆包手机号 + 短信验证码登录（Node 实现）。
 *
 * 接口与参数依据 doubao-machine-capture.jsonl 抓包还原：
 *   1. GET  /passport/safe/csrf_token/   获取 passport_csrf_token
 *   2. POST /passport/web/send_code/     （可选）发送短信验证码
 *   3. POST /passport/web/sms_login/     校验验证码
 *   4. POST /passport/web/sms_login/     一号多账号时携带 mobile_ticket 选择账号
 *
 * 依赖：undici（代理支持；普通请求也可用全局 fetch）
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { loadDevice, deviceParams, deviceFileFor, fingerprintFileFor } = require('./device');
const { getSharedTransport, shutdownBrowsers } = require('./browser-transport');
const { WEB_UA, WEB_SEC_CH_UA, chromeFetch, isInternalCookieKey } = require('./http-persona');

let undici = null;
try {
  // 需要代理时才强制使用 undici 的 fetch，保证 dispatcher 版本一致
  undici = require('undici');
} catch {
  undici = null;
}

const APP_KEY = '2094abfcccefaeaffd24c622475fba10';
const AID = '582478';
const API_HOST = process.env.DOUBAO_API_HOST || 'https://accounts.doubao.com';
const HOME_URL = process.env.DOUBAO_HOME_URL || 'https://www.doubao.com/';
const USER_AGENT = WEB_UA;

/**
 * 把登录接口响应压成可安全写入日志的摘要。
 * 只保留诊断用的少量标量字段；session_key / access_token / Cookie / 手机号等
 * 敏感字段只留字段名，不输出值。防止运行日志泄露登录凭据。
 */
const LOG_SAFE_KEYS = new Set([
  'error_code', 'description', 'message', 'status', 'captcha',
  'verify_center_decision_conf', 'retry_time', 'retry_after', 'sub_account',
]);
const LOG_SECRET_KEY = /session|token|cookie|password|secret|phone|mobile|email|avatar|passport|uid|user|key/i;
function summarizeForLog(value, depth = 0) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return `[数组 ${value.length}]${depth < 1 && value.length ? ` 首项:${summarizeForLog(value[0], depth + 1)}` : ''}`;
  }
  if (typeof value !== 'object') {
    const s = String(value);
    return s.length > 120 ? `${s.slice(0, 120)}…` : s;
  }
  const parts = [];
  for (const [k, v] of Object.entries(value)) {
    if (!LOG_SAFE_KEYS.has(k)) {
      if (LOG_SECRET_KEY.test(k) || typeof v === 'object') {
        parts.push(k); // 只留字段名
      } else {
        parts.push(`${k}=${summarizeForLog(v, depth + 1)}`);
      }
      continue;
    }
    if (k === 'sub_account') {
      parts.push(`sub_account=${Array.isArray(v) ? v.length : 0}项`);
    } else if (k === 'verify_center_decision_conf') {
      parts.push('verify_center_decision_conf=有');
    } else {
      parts.push(`${k}=${summarizeForLog(v, depth + 1)}`);
    }
  }
  return parts.join(' ').slice(0, 400);
}

class LoginError extends Error {
  constructor(message, code = 'LOGIN_ERROR') {
    super(message);
    this.name = 'LoginError';
    this.code = code;
  }
}

class CaptchaRequired extends LoginError {
  constructor(message, descUrl = '') {
    super(message, 'CAPTCHA_REQUIRED');
    this.name = 'CaptchaRequired';
    this.descUrl = descUrl;
  }
}

// ---------------- 抓包还原的算法 ----------------

function hmacHex(key, data) {
  const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(String(key), 'utf8');
  const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHmac('sha256', keyBuf).update(dataBuf).digest('hex');
}

function hexToBytes(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value, 'hex');
}

/** 与前端一致：取 UTC 当天 12:00:00 的秒级时间戳。 */
function commonTs() {
  const now = new Date();
  const ms = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0, 0);
  return String(ms / 1000);
}

/** 复现前端 x-tt-passport-aid-sign：HMAC(派生密钥, aid&path&ts)。 */
function makeAidSign(path, ts, aid = AID, appKey = APP_KEY) {
  const seed = hexToBytes(hmacHex(Buffer.from(ts, 'utf8'), appKey));
  let derived = Buffer.alloc(0);
  let block = '';
  let counter = 0;
  while (derived.length < 32) {
    counter += 1;
    block = hmacHex(seed, Buffer.concat([hexToBytes(block), Buffer.from([counter])]));
    derived = Buffer.concat([derived, hexToBytes(block)]);
  }
  return hmacHex(derived.subarray(0, 32), `aid=${aid}&path=${path}&ts=${ts}`);
}

/** mix_mode=1：UTF-8 字节逐字节 XOR 0x05，再转小写十六进制。 */
function mixEncode(value) {
  return Array.from(Buffer.from(String(value), 'utf8'), (b) =>
    (b ^ 0x05).toString(16).padStart(2, '0'),
  ).join('');
}

// ---------------- 输入校验 ----------------

function normalizeMobile(value) {
  const digits = String(value || '').replace(/\D/g, '');
  let mobile = digits;
  if (mobile.startsWith('86') && mobile.length === 13) mobile = mobile.slice(2);
  if (mobile.length !== 11 || !mobile.startsWith('1')) {
    throw new LoginError(`手机号格式不正确：${value}`, 'INVALID_PHONE');
  }
  return `+86 ${mobile}`;
}

function validateCode(code) {
  const value = String(code || '').trim();
  if (!/^\d{6}$/.test(value)) {
    throw new LoginError('验证码应为 6 位数字', 'INVALID_CODE');
  }
  return value;
}

function normalizeProxy(value) {
  const proxy = String(value || '').trim();
  if (!proxy) return '';
  let url;
  try {
    url = new URL(proxy);
  } catch {
    throw new LoginError('代理地址格式不正确，应形如 http://127.0.0.1:7890', 'INVALID_PROXY');
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new LoginError('代理仅支持 http / https 协议', 'INVALID_PROXY');
  }
  if (!undici) {
    throw new LoginError('当前环境缺少 undici 依赖，无法使用代理', 'PROXY_UNAVAILABLE');
  }
  return proxy;
}

function unwrap(payload, action) {
  const info = payload && typeof payload === 'object' ? payload.data || {} : {};
  if (payload && payload.message === 'success') return info;
  if (info.error_code === 0) return info;
  const code = info.error_code;
  const desc = info.description || (payload && payload.message) || '未知错误';
  if (info.captcha || info.verify_center_decision_conf) {
    throw new CaptchaRequired(`${action}需要额外验证：${desc}`, info.desc_url || '');
  }
  if (code === 2156) {
    throw new LoginError(
      `${action}被服务端风控拦截（error_code=2156）：${desc}。` +
        '建议关闭代理或切换网络、等待几分钟后重试；若持续出现，请先在浏览器登录一次豆包以建立设备信任。',
      'RISK_CONTROL',
    );
  }
  throw new LoginError(`${action}失败（error_code=${code}）：${desc}`, 'API_ERROR');
}

// ---------------- Cookie 容器 ----------------

const INTERNAL_COOKIE_META_KEYS = new Set(['device_id', 'web_id', 'fp', '_device_id', '_web_id']);

class CookieJar {
  constructor(initial) {
    this.map = new Map(initial ? Object.entries(initial) : []);
  }

  header() {
    return Array.from(this.map)
      .filter(([k, v]) => !isInternalCookieKey(k) && v !== undefined && v !== null && String(v) !== '')
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  get(name) {
    return this.map.get(name);
  }

  set(name, value) {
    if (!name) return;
    if (value === '' || value === undefined) this.map.delete(name);
    else this.map.set(name, value);
  }

  absorb(headers) {
    let list = [];
    if (typeof headers.getSetCookie === 'function') {
      list = headers.getSetCookie();
    } else {
      const raw = headers.get('set-cookie');
      if (raw) list = [raw];
    }
    for (const item of list) {
      const pair = String(item).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (/expires=thu,\s*01\s*jan\s*1970/i.test(String(item))) this.map.delete(name);
      else this.set(name, value);
    }
  }

  toJSON() {
    return Object.fromEntries(this.map);
  }
}

// ---------------- 客户端 ----------------

class PassportClient {
  /**
   * @param {object} opts
   * @param {'browser'|'direct'} [opts.transport]
   *   browser：请求在真实 Chrome 页面内发起，由页面 SDK 补全 sign / a_bogus（推荐，可绕过 2156）
   *   direct ：Node 直连上游，只带已还原的 aid-sign（缺少运行时签名，易被风控）
   */
  constructor({ timeout = 20, proxy = '', cookies, deviceFile, transport = 'browser', profileDir } = {}) {
    this.timeout = Math.min(Math.max(Number(timeout) || 20, 5), 60) * 1000;
    this.proxy = normalizeProxy(proxy);
    this.cookies = new CookieJar(cookies);
    this.mode = transport === 'direct' ? 'direct' : 'browser';
    // 纯 direct Web 探活未指定手机号/profileDir 时不触碰根目录共享 .doubao-device.json，按需懒加载
    this.deviceFile = (deviceFile || profileDir) ? (deviceFile || deviceFileFor(profileDir)) : '';
    this.device = this.deviceFile ? loadDevice(this.deviceFile, { profileDir }) : null;
    this.dispatcher = this.proxy ? new undici.ProxyAgent(this.proxy) : null;
    this.browser =
      this.mode === 'browser'
        ? getSharedTransport({
            profileDir,
            proxy: this.proxy,
            // 硬件画像与 device_id 同源，保证「这台设备」的指纹前后一致
            fpFile: fingerprintFileFor(this.deviceFile || deviceFileFor(profileDir)),
            logger: (line) => this.log(line),
          })
        : null;
    this.log = () => {};
  }

  setLogger(fn) {
    if (typeof fn === 'function') this.log = fn;
  }

  async close() {
    // 浏览器实例被多个客户端共享，这里只释放代理；浏览器由空闲计时器回收
    if (this.dispatcher && typeof this.dispatcher.close === 'function') {
      await this.dispatcher.close().catch(() => {});
    }
  }

  async rawFetch(url, options = {}) {
    const isDoubaoWeb = String(url).startsWith('https://www.doubao.com');
    const headers = {
      'User-Agent': USER_AGENT,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'sec-ch-ua': WEB_SEC_CH_UA,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-site': isDoubaoWeb ? 'same-origin' : 'same-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      ...(options.headers || {}),
    };
    const cookie = this.cookies.header();
    if (cookie) headers.Cookie = cookie;
    const res = await chromeFetch(url, {
      ...options,
      headers,
      redirect: 'manual',
      timeoutMs: this.timeout,
      proxy: this.proxy || '',
    });
    this.cookies.absorb(res.headers);
    return res;
  }

  /** 访问首页拿 ttwid 等基础 Cookie，手动跟随少量重定向以收集沿途 Cookie。 */
  async fetchHome() {
    let url = HOME_URL;
    for (let hop = 0; hop < 4; hop += 1) {
      const res = await this.rawFetch(url, {
        headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
      });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.arrayBuffer().catch(() => {});
        url = new URL(location, url).toString();
        continue;
      }
      await res.arrayBuffer().catch(() => {});
      return;
    }
  }

  async request(method, apiPath, data, { referer = 'https://www.doubao.com/' } = {}) {
    if (!this.device) {
      this.deviceFile = this.deviceFile || deviceFileFor(undefined);
      this.device = loadDevice(this.deviceFile);
    }
    const ts = commonTs();
    const traceId = crypto.randomBytes(4).toString('hex');
    const url = new URL(API_HOST + apiPath);
    // 浏览器通道：设备环境快照从真实页面读，保证 account_sdk_source_info
    // 与页面 SDK 自己算 a_bogus 时用的那套值完全一致。
    const env = this.browser ? await this.browser.envSnapshot().catch(() => null) : null;
    const params = {
      passport_jssdk_version: '4.4.6',
      passport_jssdk_type: 'normal',
      is_from_ttaccountsdk: 1,
      aid: AID,
      language: 'zh',
      account_app_language: 'zh-CN',
      multi_login: 1,
      account_sdk_source: 'web',
      ts,
      ...deviceParams(this.device, traceId, env),
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

    if (this.browser) {
      const { status, text } = await this.browser.request({
        url: url.toString(),
        method,
        form: data || null,
        traceId,
      });
      // 浏览器持有真实 Cookie，回填到本地容器以便落盘
      const browserCookies = await this.browser.cookies();
      for (const [name, value] of Object.entries(browserCookies)) this.cookies.set(name, value);
      this.log(`[网络] ${method} ${apiPath} → HTTP ${status}（页面 SDK 自动签名）`);
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new LoginError(`接口返回非 JSON（HTTP ${status}）：${String(text).slice(0, 120)}`, 'BAD_RESPONSE');
      }
      return payload;
    }

    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Origin: 'https://www.doubao.com',
      Referer: referer,
      'x-tt-passport-aid-sign': makeAidSign(apiPath, ts),
      'x-tt-passport-csrf-token':
        this.cookies.get('passport_csrf_token') ||
        this.cookies.get('passport_csrf_token_default') ||
        '',
      'x-tt-passport-trace-id': traceId,
    };

    let body;
    if (data) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(data).toString();
    }

    const res = await this.rawFetch(url.toString(), { method, headers, body });
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new LoginError(`接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`, 'BAD_RESPONSE');
    }
    this.log(`[网络] ${method} ${apiPath} → HTTP ${res.status}`);
    return payload;
  }

  async initSession() {
    if (this.browser) {
      await this.browser.ensure();
      this.log('[步骤] 已加载豆包页面（浏览器通道，SDK 自动签名）');
      const existing = await this.browser.cookies();
      for (const [name, value] of Object.entries(existing)) this.cookies.set(name, value);
      let token = this.cookies.get('passport_csrf_token') || this.cookies.get('passport_csrf_token_default');
      if (!token) {
        const info = unwrap(await this.request('GET', '/passport/safe/csrf_token/'), '初始化 csrf token');
        token = info.passport_csrf_token || this.cookies.get('passport_csrf_token');
      }
      if (!token) throw new LoginError('未能获取 passport_csrf_token', 'NO_CSRF');
      this.cookies.set('passport_csrf_token', token);
      this.cookies.set('passport_csrf_token_default', token);
      this.log('[步骤] csrf token 已就绪');
      return;
    }

    await this.fetchHome();
    this.log('[步骤] 已获取首页 Cookie');
    const info = unwrap(await this.request('GET', '/passport/safe/csrf_token/'), '初始化 csrf token');
    const token =
      info.passport_csrf_token ||
      this.cookies.get('passport_csrf_token') ||
      this.cookies.get('passport_csrf_token_default');
    if (!token) throw new LoginError('未能获取 passport_csrf_token', 'NO_CSRF');
    this.cookies.set('passport_csrf_token', token);
    this.cookies.set('passport_csrf_token_default', token);
    this.log('[步骤] csrf token 已就绪');
  }

  async sendCode(phone, smsType = '24') {
    const mobile = normalizeMobile(phone);
    const data = {
      mix_mode: '1',
      mobile: mixEncode(mobile),
      type: mixEncode(smsType),
      is6Digits: '1',
      fixed_mix_mode: '1',
    };
    this.log(`[步骤] 向 ${mobile} 发送验证码（type=${smsType}）`);
    return unwrap(await this.request('POST', '/passport/web/send_code/', data), '发送验证码');
  }

  async checkCode(phone, code) {
    const mobile = normalizeMobile(phone);
    const data = {
      mix_mode: '1',
      mobile: mixEncode(mobile),
      code: mixEncode(validateCode(code)),
      login_only: 'false',
      fixed_mix_mode: '1',
    };
    this.log('[步骤] 提交手机号与验证码');
    const payload = await this.request('POST', '/passport/web/sms_login/', data);
    const info = payload && payload.data ? payload.data : {};
    // 豆包 sms_login 成功有两种响应格式：
    //   ① { message:'success', data:{ session, session_key, user_id, ... } } —— data 里没有 error_code
    //   ② { data:{ error_code:0, ... } }
    // 旧逻辑只看 data.error_code === 0，导致 ① 这种「已经登录成功」被误判成
    // error_code=undefined 失败。这里归一化成 error_code:0，避免误判与重复发码。
    if (payload && payload.message === 'success') {
      return { ...info, error_code: 0 };
    }
    // 兜底：data 里带 user_id + session(session_key) 且无错误码，同样视为成功
    if (info.error_code === undefined && info.user_id && (info.session_key || info.session)) {
      return { ...info, error_code: 0 };
    }
    return info;
  }

  async selectAccount(phone, checkResult, account) {
    if (!account) throw new LoginError('未选择账号', 'NO_ACCOUNT');
    const data = {
      mix_mode: '1',
      mobile: mixEncode(normalizeMobile(phone)),
      code: '',
      login_only: 'false',
      mobile_ticket: checkResult.mobile_ticket || '',
      sms_code_key: mixEncode(checkResult.sms_code_key || ''),
      register_new_user: 'false',
      sec_uid: account.sec_uid || '',
      fixed_mix_mode: '1',
    };
    const user = unwrap(await this.request('POST', '/passport/web/sms_login/', data), '选择账号');
    return { user, account };
  }

  /**
   * 完整登录。
   * @returns {{status:'success'|'need_account', user?:object, accounts?:array, checkResult?:object}}
   */
  async login(phone, code, { accountIndex = null, sendFirst = false, smsType = '24', sessionReady = false } = {}) {
    if (sessionReady) {
      this.log('[步骤] 复用已建立的会话（跳过重复初始化）');
    } else {
      await this.initSession();
    }

    if (sendFirst) {
      const sent = await this.sendCode(phone, smsType);
      const retry = sent.retry_time || sent.retry_after || null;
      this.log(`[成功] 验证码已发送${retry ? `，重发等待 ${retry} 秒` : ''}`);
    }

    const result = await this.checkCode(phone, code);
    const err = result.error_code;

    if (err === 0) {
      this.log('[成功] 验证码校验通过，登录完成');
      return { status: 'success', user: result, accounts: [] };
    }

    if (err === 1454) {
      const accounts = Array.isArray(result.sub_account) ? result.sub_account : [];
      this.log(`[信息] 该手机号绑定了 ${accounts.length} 个账号`);
      if (accountIndex !== null && accountIndex !== undefined && accountIndex !== '') {
        const index = Number(accountIndex);
        if (!Number.isInteger(index) || index < 0 || index >= accounts.length) {
          throw new LoginError(`账号序号超出范围，可选 0 ~ ${accounts.length - 1}`, 'BAD_INDEX');
        }
        const chosen = await this.selectAccount(phone, result, accounts[index]);
        this.log(`[成功] 已选择账号：[${index}] ${chosen.account.name || '(无昵称)'}`);
        return { status: 'success', user: chosen.user, accounts, selectedIndex: index, checkResult: result };
      }
      return { status: 'need_account', accounts, checkResult: result };
    }

    const desc = result.description || '未知错误';
    if (result.captcha || result.verify_center_decision_conf) {
      throw new CaptchaRequired(`验证码校验需要额外验证：${desc}`, result.desc_url || '');
    }
    if (err === 2156) {
      throw new LoginError(
        `验证码校验被服务端风控拦截（error_code=2156）：${desc}。` +
          '建议关闭代理或切换网络、等待几分钟后重试；若持续出现，请先在浏览器登录一次豆包以建立设备信任。',
        'RISK_CONTROL',
      );
    }
    // error_code 缺失（如「未授权对象」）时只输出诊断字段与字段名，
    // 绝不把 session_key / access_token / 手机号 / Cookie 等敏感原文写进日志。
    this.log(`[诊断] sms_login 响应摘要：${summarizeForLog(result)}`);
    throw new LoginError(`验证码校验失败（error_code=${err}）：${desc}`, 'API_ERROR');
  }

  /**
   * 网页端纯 Web 参数探活（保活专用）：对齐 aid=497858 / account_sdk_source=web，
   * 不再携带旧桌面客户端 aid=582478、device_platform=desktop 与硬编码核显 account_sdk_source_info。
   */
  async fetchWebAccountInfo({ domain = API_HOST } = {}) {
    const host = String(domain || API_HOST).replace(/\/+$/, '');
    const isMainSite = host.includes('www.doubao.com');
    const qs = new URLSearchParams({
      aid: '497858',
      account_sdk_source: 'web',
      sdk_version: '2.2.12-beta.3',
      account_app_language: 'zh-CN',
      language: 'zh',
      is_from_ttaccountsdk: '1',
    });
    const svid = String(this.cookies.get('s_v_web_id') || '').trim();
    if (svid && !/^verify_\d+$/.test(svid)) {
      qs.set('verifyFp', svid);
      qs.set('fp', svid);
    }
    const url = `${host}/passport/account/info/v2/?${qs.toString()}`;
    const csrf =
      this.cookies.get('passport_csrf_token')
      || this.cookies.get('passport_csrf_token_default')
      || '';
    const hdrs = {
      Accept: 'application/json, text/plain, */*',
      Origin: 'https://www.doubao.com',
      Referer: 'https://www.doubao.com/',
      'sec-fetch-site': isMainSite ? 'same-origin' : 'same-site',
    };
    if (csrf) hdrs['x-tt-passport-csrf-token'] = String(csrf);
    const res = await this.rawFetch(url, {
      method: 'GET',
      headers: hdrs,
    });
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new LoginError(`网页保活接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`, 'BAD_RESPONSE');
    }
    this.log(`[网络] GET ${isMainSite ? 'www' : 'accounts'}/passport/account/info/v2/ (web) → HTTP ${res.status}`);
    return payload;
  }

  /** 读取当前 Cookie 对应的账号信息，用于校验导入的登录态是否有效。 */
  async fetchAccountInfo() {
    const ts = commonTs();
    const apiPath = '/passport/account/info/v2/';
    const url = new URL(API_HOST + apiPath);
    const params = {
      aid: AID,
      account_sdk_source: 'web',
      sdk_version: '2.2.11-doubao.0',
      device_id: this.device.deviceId,
      device_platform: 'desktop',
      ts,
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const res = await this.rawFetch(url.toString(), {
      headers: {
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://www.doubao.com',
        Referer: 'https://www.doubao.com/',
        'x-tt-passport-aid-sign': makeAidSign(apiPath, ts),
        'x-tt-passport-trace-id': crypto.randomBytes(4).toString('hex'),
      },
    });
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new LoginError(`账号校验返回非 JSON（HTTP ${res.status}）`, 'BAD_RESPONSE');
    }
    const info = (payload && payload.data) || {};
    if (!info.user_id_str && !info.user_id) {
      throw new LoginError('登录态已失效，请先在豆包客户端登录后再导入', 'NO_SESSION');
    }
    return info;
  }

  async saveCookies(filePath) {
    if (this.browser) {
      const live = await this.browser.cookies().catch(() => null);
      if (live) for (const [name, value] of Object.entries(live)) this.cookies.set(name, value);
    }
    const target = path.resolve(filePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const cookies = this.cookies.toJSON();
    await fs.writeFile(target, `${JSON.stringify(cookies, null, 2)}\n`, 'utf8');
    return target;
  }
}

/** 统一整理账号信息，供前端展示。 */
function describeAccount(item, index) {
  return {
    index,
    name: item.name || item.screen_name || '(无昵称)',
    type: Number(item.passport_enterprise_user_type) === 0 ? '个人' : '企业',
    secUid: item.sec_uid || '',
    avatar: item.avatar_url || item.avatar_thumb?.url_list?.[0] || '',
  };
}

function describeUser(user) {
  return {
    name: user.name || user.screen_name || '',
    userId: user.user_id_str || user.user_id || '',
    secUid: user.sec_user_id || user.sec_uid || '',
    mobile: user.mobile || '',
    appId: user.app_id || '',
    sessionKey: user.session_key || '',
  };
}

module.exports = {
  AID,
  APP_KEY,
  LoginError,
  CaptchaRequired,
  PassportClient,
  commonTs,
  makeAidSign,
  mixEncode,
  normalizeMobile,
  normalizeProxy,
  validateCode,
  describeAccount,
  describeUser,
  shutdownBrowsers,
};
