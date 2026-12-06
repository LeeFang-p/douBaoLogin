'use strict';

/**
 * 飞书「网页注册」链路（依据 飞书验证码登录.exe 完整逆向还原）。
 *
 * 与 feishu-login.js 的 App 登录链路不同：
 *   - API_HOST = https://www.feishu.cn（不是 accounts.feishu.cn）
 *   - credential 走 /accounts/ug_register/credential，flow_type 混用 login / ug_register
 *   - 验码返回 next_step=simple_register_entry 时，必须再 POST /accounts/tenant/create 自动建租户
 *   - 成功标志是 www.feishu.cn 域下的 session Cookie
 *   - 全程带 Web 端设备指纹 X-Device-Info、X-Passport-DPoP（ES256）、X-Flow-Key
 *
 * 步骤：
 *   1. GET  /accounts/page/ug_register                     初始化会话 Cookie
 *   2. POST /accounts/ug_register/credential               提交手机号，响应头取 X-Flow-Key
 *   3. POST /accounts/auth/code/apply                      发送验证码
 *   4. POST /accounts/auth/code/verify                     校验验证码 → next_step
 *   5. POST /accounts/tenant/create                        新用户自动建租户（可选）
 *   6. 校验 session Cookie，导出飞书授权所需的 Cookie
 *
 * 步骤 7~9（WebView2 授权豆包 / 令牌续签）由 feishu-qr-login.js 与浏览器通道负责。
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { LoginError } = require('./passport');
const { agentFor, maskProxy } = require('./proxy-agent');
const { getStored: dsGetStored, putStored: dsPutStored } = require('./device-state');

// Web 注册设备画像的 DB 存取适配（dl_device_states kind='web'，与 App 设备共用一张表）
const deviceStoreApi = { get: dsGetStored, save: dsPutStored };

// 飞书 Web 直连专用 dispatcher：TCP 长连接复用，规避 undici 默认每次新建连接的偶发超时
let feishuWebDispatcher = null;
try {
  const { Agent } = require('undici');
  feishuWebDispatcher = new Agent({
    keepAliveTimeout: 55 * 1000,
    keepAliveMaxTimeout: 120 * 1000,
    connect: { timeout: 10 * 1000 },
  });
} catch { /* undici 不可用时退回全局默认 */ }

const WEB_HOST = process.env.FEISHU_WEB_HOST || 'https://www.feishu.cn';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.38.20';
const AID_SIGN =
  'edea8d2dadda014e14d30c335be5c32c21d2dab95e0e89c508c314e4d43a7257';
const DEFAULT_DEVICE_FILE = path.join('runtime', 'devices', 'feishu_web_device.txt');

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/**
 * 飞书 device_id：19 位纯数字（首字符 1-9，其余 0-9），与 exe 的
 * Random.Next(1,10) + 18×Random.Next(0,10) 一致；服务端按 int64 解析。
 */
function generateNumericDeviceId() {
  return String(crypto.randomInt(1, 10)) + Array.from({ length: 18 }, () => crypto.randomInt(0, 10)).join('');
}

/** 归一化手机号：去空格/横线，补 +86。 */
function normalizeWebPhone(value) {
  let phone = String(value || '').replace(/[\s-]/g, '');
  if (!phone.startsWith('+')) phone = `+86${phone}`;
  if (!/^\+\d{8,16}$/.test(phone)) {
    throw new LoginError('请输入正确的手机号', 'INVALID_PHONE');
  }
  return phone;
}

/** exe 的 IsOk：body 里出现 "code":0 且后面不是数字。 */
/**
 * 解析 exe 风格的响应（{"code":0,...} / {"code":4202,"message":"..."}）。
 * 返回 { ok, code, message }，便于把业务错误转成友好提示。
 */
function parseWebResponse(body) {
  const text = String(body || '');
  const ok = /"code"\s*:\s*0[^\d]/.test(text);
  const codeMatch = /"code"\s*:\s*(\d+)/.exec(text);
  const msgMatch = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  let message = '';
  if (msgMatch) {
    try {
      message = JSON.parse(`"${msgMatch[1]}"`);
    } catch {
      message = msgMatch[1];
    }
  }
  return { ok, code: codeMatch ? Number(codeMatch[1]) : -1, message };
}

/** 把业务错误转成可读文案（复用 App 链路的错误语义）。 */
function describeWebError(action, parsed, body) {
  const { code, message } = parsed;
  if (code === 4202 || code === 4206) return new LoginError(`${action}失败：验证码错误或已过期，请重新获取`, 'BAD_CODE');
  if (code === 4233) return new LoginError(`${action}失败：触发飞书风控，请稍后重试`, 'RISK_CONTROL');
  if (code === 4402) return new LoginError(`${action}失败：注册流程已过期，请重新获取验证码`, 'FLOW_EXPIRED');
  if (code === 1009 || code === 429 || String(message).includes('频繁')) {
    return new LoginError(`${action}失败：${message || '操作过于频繁'}`, 'RATE_LIMIT');
  }
  // 终态错误：重试也不会成功（biz_code 4601 = 手机号绑定账号数上限；40018 = 需实名认证），
  // 用专属 code 标记，让批量链路立即停止注册补齐而不是空烧短信
  const msg = String(message || '');
  if (msg.includes('已达上限')) {
    return new LoginError(`${action}失败：${message || '该手机号绑定的账号数已达上限'}`, 'PHONE_LIMIT');
  }
  if (msg.includes('实名认证')) {
    return new LoginError(`${action}失败：${message || '当前操作需完成实名认证，请前往移动端操作'}`, 'VERIFY_REQUIRED');
  }
  return new LoginError(`${action}失败（code=${code}）：${message || short(body, 200)}`, 'API_ERROR');
}

function isOk(body) {
  return parseWebResponse(body).ok;
}

/** exe 的 Extract：从 body 抓 "key":"value"。 */
function extractField(body, key) {
  const m = new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`).exec(String(body || ''));
  return m ? m[1] : '';
}

/** exe 的 Short：日志截断，换行压平。 */
function short(body, max = 500) {
  const text = String(body || '').replace(/\n/g, ' ').replace(/\r/g, '');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function makeDeviceInfo(deviceId) {
  return (
    `device_id=${deviceId};device_name=Chrome;device_os=Windows;device_model=Chrome;` +
    'lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;' +
    'is_dpop_supported=true;is_iframe=false'
  );
}

/** 生成/恢复稳定的 P-256 DPoP 密钥对（exe 把它存在 device_state.txt 的 #dpop_priv）。 */
async function loadDpopKeys(privatePem) {
  if (privatePem) {
    try {
      const privateKey = await crypto.webcrypto.subtle.importKey(
        'pkcs8',
        Buffer.from(privatePem, 'base64'),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign'],
      );
      // 从私钥派生公钥：用 Node 原生 crypto 读取 JWK
      const keyObj = crypto.createPrivateKey({
        key: Buffer.from(privatePem, 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
      const jwk = keyObj.export({ format: 'jwk' });
      const publicKey = await crypto.webcrypto.subtle.importKey(
        'jwk',
        { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
        { name: 'ECDSA', namedCurve: 'P-256' },
        true, // 必须可导出：DPoP proof header 要内嵌 JWK 公钥
        [],
      );
      return { privateKey, publicKey, privatePem };
    } catch {
      /* 私钥损坏则重新生成 */
    }
  }
  // extractable 必须为 true：每次请求要导出公钥 JWK 放进 DPoP proof 的 header。
  const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = await crypto.webcrypto.subtle.exportKey('pkcs8', privateKey);
  return { privateKey, publicKey, privatePem: Buffer.from(pkcs8).toString('base64') };
}

class FeishuWebRegister {
  constructor({ logger = () => {}, deviceFile = '', phone = '', proxy = '', proxyProvider = null, onProxyResult = null } = {}) {
    this.log = logger;
    this.deviceFile = deviceFile || path.resolve(__dirname, '../..', DEFAULT_DEVICE_FILE);
    this.phone = String(phone || '').replace(/\D/g, '');
    this.proxy = String(proxy || '');
    // 代理接线：固定代理字符串优先；否则每轮注册会话从代理池取一个 IP 固定使用
    this.proxyProvider = typeof proxyProvider === 'function' ? proxyProvider : null;
    this.onProxyResult = typeof onProxyResult === 'function' ? onProxyResult : null;
    this.currentProxyUrl = this.proxy || undefined;
    this.cookies = {};
    this.flowKey = '';
    this.deviceId = '';
    this.keys = null;
    this.dpopNonce = '';
    this.stepInfo = {};
  }

  /** 解析本请求使用的 dispatcher：代理池取到 IP 时走代理，否则直连。 */
  async #proxyDispatcher(forceRotate = false) {
    if (this.proxy) return agentFor(this.proxy) || feishuWebDispatcher;
    if (!this.proxyProvider) return feishuWebDispatcher || null;
    if (forceRotate || this.currentProxyUrl === undefined) {
      try {
        this.currentProxyUrl = String((await this.proxyProvider()) || '');
      } catch (e) {
        this.currentProxyUrl = '';
        this.log(`[代理] 获取代理失败，直连兜底：${e.message}`);
      }
      if (this.currentProxyUrl) this.log(`[代理] 本轮注册会话使用代理 ${maskProxy(this.currentProxyUrl)}`);
    }
    if (!this.currentProxyUrl) return feishuWebDispatcher || null;
    return agentFor(this.currentProxyUrl) || (feishuWebDispatcher || null);
  }

  setLogger(fn) {
    if (typeof fn === 'function') this.log = fn;
  }

  /** 读取或生成设备身份（跨会话稳定，保证设备画像一致）。 */
  async ensureDevice() {
    if (this.deviceId && this.keys) return;
    let deviceId = '';
    let priv = '';
    try {
      const text = await fs.readFile(this.deviceFile, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('#device_id=')) deviceId = line.slice('#device_id='.length).trim();
        if (line.startsWith('#dpop_priv=')) priv = line.slice('#dpop_priv='.length).trim();
      }
    } catch {
      /* 首次运行 */
    }
    // 文件缺失时回退到数据库主存储（dl_device_states kind='web'）
    if (!deviceId && deviceStoreApi) {
      const stored = await deviceStoreApi.get(this.phone, 'web').catch(() => null);
      if (stored && stored.device_id) {
        deviceId = stored.device_id;
        priv = stored.dpop_priv || '';
      }
    }
    if (!deviceId) deviceId = generateNumericDeviceId();
    this.deviceId = deviceId;
    this.keys = await loadDpopKeys(priv);
    await this.saveDevice();
    this.log(`[设备] Web 注册设备身份已就绪 (device_id=${deviceId})`);
  }

  async saveDevice() {
    const body = `#device_id=${this.deviceId}\n#dpop_priv=${this.keys.privatePem}\n`;
    await fs.writeFile(this.deviceFile, body, 'utf8');
    // 双写数据库主存储（kind='web'），换机迁移/备份以 DB 为准
    if (deviceStoreApi) {
      await deviceStoreApi
        .save(this.phone, { device_id: this.deviceId, dpop_priv: this.keys.privatePem }, 'web')
        .catch(() => {});
    }
  }

  /** 重置设备身份：换 device_id + 换 DPoP 私钥。 */
  async resetDevice() {
    this.deviceId = generateNumericDeviceId();
    this.keys = await loadDpopKeys('');
    this.cookies = {};
    this.flowKey = '';
    await this.saveDevice();
    this.log(`[设备] 已重置 Web 注册设备身份 (device_id=${this.deviceId})`);
    return this.deviceId;
  }

  /** ES256 DPoP proof：header 内嵌 JWK，payload = jti/htm/htu/iat/nonce。 */
  async #makeDpop(method, url) {
    const jwkExport = await crypto.webcrypto.subtle.exportKey('jwk', this.keys.publicKey);
    const { x, y } = jwkExport;
    const header = {
      typ: 'dpop+jwt',
      alg: 'ES256',
      jwk: { crv: 'P-256', ext: true, key_ops: ['verify'], kty: 'EC', x, y },
    };
    const u = new URL(url);
    const payload = {
      jti: crypto.randomUUID(),
      htm: method,
      htu: `${u.origin}${u.pathname}`,
      iat: Math.floor(Date.now() / 1000),
    };
    if (this.dpopNonce) payload.nonce = this.dpopNonce;
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = await crypto.webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      this.keys.privateKey,
      Buffer.from(input, 'utf8'),
    );
    return `${input}.${b64url(sig)}`;
  }

  /** exe 的 Request：统一拼头、管 Cookie、解析 X-Flow-Key。 */
  async #request(method, url, { body = '', flowKey = '', contentType = '', referer = '', authFlowKey = '', openCsrf = '', passportCsrf = '' } = {}) {
    await this.ensureDevice();
    const u = new URL(url);
    const isPost = method === 'POST';
    const accept = isPost ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    const headers = {
      'user-agent': USER_AGENT,
      accept,
      referer: referer || `${WEB_HOST}/`,
      'x-api-version': '1.0.31',
      'x-terminal-type': '2',
      'x-app-id': '12',
      'x-locale': 'zh-CN',
      // exe 的 DeviceInfo() 是固定字符串常量，头里 device_id 永远是 0；
      // 随机 device_id 只用于别处（如 DPoP / 设备文件），不能放进这个头。
      'x-device-info': makeDeviceInfo('0'),
      'sec-ch-ua': '"Chromium";v="147", "Not.A/Brand";v="8"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'x-lsc-terminal': 'web',
      'x-lsc-version': '1',
      'x-lsc-bizid': '',
      'x-lgw-terminal-type': '2',
      'x-lgw-os-type': '1',
      origin: u.origin,
    };
    if (authFlowKey) headers['x-auth-flow-key'] = authFlowKey;
    if (openCsrf) headers['open-csrf-token'] = openCsrf;
    if (passportCsrf) {
      headers['x-tt-passport-csrf-token'] = passportCsrf;
      headers['x-tt-passport-aid-sign'] = AID_SIGN;
      headers['x-tt-passport-trace-id'] = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    }
    if (isPost) {
      headers['content-type'] = contentType || 'application/json';
      headers['x-request-id'] = crypto.randomUUID();
      headers['x-captcha-unit'] = '1';
      if (flowKey) headers['x-flow-key'] = flowKey;
      if (headers['content-type'] === 'application/json') {
        headers['x-passport-dpop'] = await this.#makeDpop(method, url);
      }
    }
    const cookie = Object.entries(this.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookie) headers.cookie = cookie;

    const thisFlowKey = flowKey || this.flowKey;
    if (thisFlowKey && !headers['x-flow-key']) headers['x-flow-key'] = thisFlowKey;

    // 直连用长连接 Agent（复用 TCP，规避每次新建连接的偶发超时）；配置代理池时走代理
    let res;
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const dispatcher = await this.#proxyDispatcher(attempt > 1);
      try {
        res = await fetch(url, {
          method,
          headers,
          ...(isPost ? { body } : {}),
          signal: AbortSignal.timeout(25 * 1000),
          ...(dispatcher ? { dispatcher } : {}),
        });
        lastErr = undefined;
        if (this.currentProxyUrl && this.onProxyResult) this.onProxyResult(this.currentProxyUrl, true);
        break;
      } catch (err) {
        lastErr = err;
        if (this.currentProxyUrl && this.onProxyResult) this.onProxyResult(this.currentProxyUrl, false);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
    if (!res) {
      throw new Error(`网络请求失败：${lastErr?.message || 'fetch failed'}`);
    }
    const nextFlowKey = res.headers.get('x-flow-key');
    if (nextFlowKey) this.flowKey = nextFlowKey;
    const nonce = res.headers.get('dpop-nonce');
    if (nonce) this.dpopNonce = nonce;
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const item of setCookies) {
      const pair = String(item).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    const text = await res.text();
    return { status: res.status, flowKey: this.flowKey, body: text, headers: res.headers };
  }

  /** 步骤 1：初始化会话。 */
  async initSession() {
    const resp = await this.#request('GET', `${WEB_HOST}/accounts/page/ug_register`);
    this.log(`[1] 初始化会话 HTTP ${resp.status}, Cookie ${Object.keys(this.cookies).length} 个`);
    return resp;
  }

  /** 步骤 2：提交手机号 → X-Flow-Key。 */
  async submitPhone(phone) {
    const credential = normalizeWebPhone(phone);
    const body = JSON.stringify({
      app_id: 12,
      reg_params: JSON.stringify({ land_page: '{}', app_id: '12' }),
      pattern: 0,
      flow_type: 'login',
      template_id: null,
      redirect_uri: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
      use_package_domain: true,
      credential,
      credential_type: 1,
    });
    const resp = await this.#request('POST', `${WEB_HOST}/accounts/ug_register/credential`, {
      body,
      flowKey: this.flowKey,
      contentType: 'application/json',
    });
    this.log(`[2] 提交手机号 HTTP ${resp.status} -> ${short(resp.body)}`);
    if (!this.flowKey) throw new LoginError('未获取到 X-Flow-Key（注册流程键缺失）', 'NO_FLOW_KEY');
    if (!isOk(resp.body)) throw describeWebError('提交手机号', parseWebResponse(resp.body), resp.body);
    this.log(`[信息] 手机号已提交，X-Flow-Key 已获取`);
    return resp;
  }

  /** 步骤 3：发送验证码。 */
  async applyCode() {
    const resp = await this.#request('POST', `${WEB_HOST}/accounts/auth/code/apply`, {
      body: JSON.stringify({ flow_type: 'ug_register', code_type: 0 }),
      flowKey: this.flowKey,
      contentType: 'application/json',
    });
    this.log(`[3] 发送验证码 HTTP ${resp.status} -> ${short(resp.body)}`);
    if (!isOk(resp.body)) throw describeWebError('发送验证码', parseWebResponse(resp.body), resp.body);
    this.log('[成功] 验证码已发送');
    return resp;
  }

  /** 步骤 4：校验验证码 → next_step。 */
  async verifyCode(code) {
    const value = String(code || '').trim();
    if (!/^\d{6}$/.test(value)) throw new LoginError('验证码应为 6 位数字', 'INVALID_CODE');
    const resp = await this.#request('POST', `${WEB_HOST}/accounts/auth/code/verify`, {
      body: JSON.stringify({ code: value, flow_type: 'ug_register', register_source: '' }),
      flowKey: this.flowKey,
      contentType: 'application/json',
    });
    this.log(`[4] 校验验证码 HTTP ${resp.status} -> ${short(resp.body)}`);
    if (!isOk(resp.body)) throw describeWebError('验证码校验', parseWebResponse(resp.body), resp.body);
    const nextStep = extractField(resp.body, 'next_step');
    this.stepInfo.nextStep = nextStep;
    this.log(`[信息] next_step = ${nextStep || '(空)'}`);
    return { resp, nextStep, body: resp.body };
  }

  /** 步骤 5：新用户自动创建租户。 */
  async createTenant() {
    const body = JSON.stringify({
      app_id: 12,
      reg_params: JSON.stringify({ land_page: '{}', app_id: '12' }),
      flow_type: 'simple_register',
      use_package_domain: true,
    });
    const resp = await this.#request('POST', `${WEB_HOST}/accounts/tenant/create`, {
      body,
      flowKey: this.flowKey,
      contentType: 'application/json',
    });
    this.log(`[5] 创建租户 HTTP ${resp.status} -> ${short(resp.body)}`);
    if (!isOk(resp.body)) throw describeWebError('创建租户', parseWebResponse(resp.body), resp.body);
    const userId = extractField(resp.body, 'front_user_id');
    if (userId) {
      this.stepInfo.userId = userId;
      this.log(`[信息] user_id = ${userId}`);
    }
    return { resp, userId };
  }

  /** 步骤 6：确认 session Cookie。 */
  sessionCookie() {
    return this.cookies.session || '';
  }

  /** 一次性跑完发码（步骤 1~3）。 */
  async sendCode(phone) {
    await this.ensureDevice();
    await this.initSession();
    await this.submitPhone(phone);
    await this.applyCode();
    return this.cookies;
  }

  /** 一次性跑完注册（步骤 4~6）。 */
  async register(code) {
    const verified = await this.verifyCode(code);
    let tenant = null;
    if (verified.nextStep === 'simple_register_entry') {
      this.log('[信息] 新用户，自动创建租户...');
      tenant = await this.createTenant();
    }
    const session = this.sessionCookie();
    if (!session) {
      throw new LoginError('飞书登录失败：未获取到飞书 session Cookie', 'NO_SESSION');
    }
    return {
      nextStep: verified.nextStep,
      userId: tenant?.userId || this.stepInfo.userId || extractField(verified.body, 'user_id') || '',
      session,
      cookies: { ...this.cookies },
      flowKey: this.flowKey,
    };
  }

  /** 导出可给浏览器通道使用的 Cookie 串。 */
  cookieHeader() {
    return Object.entries(this.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
}

module.exports = {
  FeishuWebRegister,
  normalizeWebPhone,
  isOk,
  parseWebResponse,
  describeWebError,
  extractField,
  WEB_HOST,
  DEFAULT_DEVICE_FILE,
};
