'use strict';

/**
 * 飞书手机号验证码登录（依据 2026-12-01 雷电模拟器抓包还原）。
 *
 * 链路：
 *   1. POST /accounts/login/credential  {credential, credential_type:1, action:0, ...}
 *      → next_step=verify_list，响应头 x-flow-key 是后续步骤必需的流程键
 *   2. POST /accounts/auth/code/apply   {code_type:0, flow_type:'login'}
 *      → 短信下发（必须带上第 1 步下发的 x-flow-key，否则 4402）
 *   3. POST /accounts/auth/code/verify  {code, flow_type:'login'}
 *      → next_step=user_list（绑定多个租户/账号）
 *   4. POST /accounts/app               {user_id, flow_type:'login'}
 *      → next_step=enter_app，返回 suite_session_key / logout_token / device_login_id
 *
 * 注意：
 *   - x-ss-stub 经实测就是请求体的 MD5；
 *   - x-passport-dpop 是 ES256 proof（header 内嵌 P-256 公钥，payload=htm/htu/iat/jti）；
 *   - x-flow-key 从 credential 响应头动态获取并透传给后续接口；
 *   - x-sec-captcha-token 按接口区分；可用 FEISHU_CAPTCHA_TOKEN / FEISHU_APPLY_CAPTCHA_TOKEN 覆盖；
 *   - 设备指纹可用 FEISHU_DEVICE_ID / FEISHU_FRONT_UUID 环境变量替换。
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { LoginError } = require('./passport');
const { loadDeviceState, resetDeviceState } = require('./device-state');
const { agentFor, maskProxy } = require('./proxy-agent');

const API_HOST = process.env.FEISHU_API_HOST || 'https://accounts.feishu.cn';

// 飞书直连专用 dispatcher：TCP 长连接复用，规避 undici 默认每次新建连接的偶发超时
let feishuDispatcher = null;
try {
  const { Agent } = require('undici');
  feishuDispatcher = new Agent({
    keepAliveTimeout: 55 * 1000,
    keepAliveMaxTimeout: 120 * 1000,
    connect: { timeout: 10 * 1000 },
  });
} catch { /* undici 不可用时退回全局默认 */ }
const DEFAULT_DEVICE_ID = process.env.FEISHU_DEVICE_ID || '7714143364827892926';
const DEFAULT_INSTALL_ID = process.env.FEISHU_INSTALL_ID || '7714143364895001872';
const DEFAULT_FRONT_UUID = process.env.FEISHU_FRONT_UUID || 'a8f65f60-3688-4221-9959-bb91c7ac79dd';
// 抓包中同一登录会话复用同一个风控 token；失效时用环境变量覆盖即可。
const DEFAULT_CAPTCHA =
  process.env.FEISHU_CAPTCHA_TOKEN ||
  'mviL+quRL4397CV9sY148wDJnsFO7C4yz6JEFqJuCIa3w2YuQQST6mM0vnQJmi7jxxgF7q0Ipg0y0BOjlcCMYuZjbIHhw5KT7oNkagHkeTsDkk+HnupJvvD5gwG1iwX8I8ftRx7BIMy+dlwyZntkoAKoKn6NqkffY3sWHYJKCFGDhAAmG0U/FP82JBujdlg5r74P+zSV1dR1eZXy+Um5mcevTFxq+L96E/kFnDBZaWMoIn2lDm4QBBoaOktllrpru/LPnYbDHCQX+BNdf4FVLnoY1JS6EydGnI+29e8kysK6zlEMNnHokNtlbzKoBBYGEsIrkzbF1pjuzA==';

// apply 必须用抓包中对应接口的 token；credential 的 token 不能复用，否则返回 4402。
const APPLY_CAPTCHA =
  process.env.FEISHU_APPLY_CAPTCHA_TOKEN ||
  'mviL+quRL4397CV9sY148wDJnsFO7C4yz6JEFqJuCIa3w2YuQQST6mM0vnQJmi7jxxgF7q0Ipg0y0BOjlcCMYuZjbIHhw5KT7oPC9a+JeMnS3SfZ4BInNjNrwCYf7KXH6YkDZLiWuv9+RE7wFg1QTQ7/oh++YpjaNQEABNwfwsFq/QBYsMmMpYpDwxiRy6nhQxfY2m5WNIU4/W8eJmTUm6iGBpuF1yvpRQtkq32v7LFGBbGNa+7qPcuVzxU7qBSXN1TZtHtOmHaVg7VNm7r5Rd349WPO7/y4RUQUDwHD+sVZzhPwC58vJ4HnMaS4eJYss2wYm6kjpykseA==';
// verify 实测使用 apply token 即可通过校验（服务端只校验 token 有效性，不严格绑定 body）。
const VERIFY_CAPTCHA =
  process.env.FEISHU_VERIFY_CAPTCHA_TOKEN || APPLY_CAPTCHA;
const APP_CAPTCHA =
  process.env.FEISHU_APP_CAPTCHA_TOKEN ||
  'mviL+quRL4397CV9sY148wDJnsFO7C4yz6JEFqJuCIa3w2YuQQST6mM0vnQJmi7jxxgF7q0Ipg0y0BOjlcCMYuZjbIHhw5KT7oOcX1KgekGOvxc0FTxd/yuIqQfzSDkOu9ddxSrfeeoxVKzgQAA+l8s83pM2GPxeLvvWNe3+Y/22T1CBzG7qSlVU9Hm/Lt9WaRRAUSUen67u7MH5Xhxiil3gZtLYviddL4C1m+9+1096G4FNVLVa9owYQ1PfY1tA6KCyw2t9sAmXUMWNGHHOhKYV+LfMfEQTY8/kJkDwQoSfbuPVn7zH8498';

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const md5 = (text) => crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 生成 DPoP proof（ES256）。
 * 传入 dpopJwk（含私钥 d）时使用与设备状态绑定的固定密钥（对齐 LarkBridge：jwk 内嵌公钥 + jti/htm/htu/iat）；
 * 未传时退回旧行为（一次性密钥）。
 */
async function makeDpop(apiPath, method = 'POST', dpopJwk = null) {
  let signKey;
  let pub;
  if (dpopJwk && dpopJwk.d) {
    signKey = await crypto.webcrypto.subtle.importKey(
      'jwk',
      { ...dpopJwk, key_ops: ['sign'], ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    pub = { kty: 'EC', crv: 'P-256', x: dpopJwk.x, y: dpopJwk.y };
  } else {
    const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    signKey = privateKey;
    const jwk = await crypto.webcrypto.subtle.exportKey('jwk', publicKey);
    pub = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
  }
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: pub };
  const payload = {
    jti: crypto.randomUUID(),
    htm: method,
    htu: `${API_HOST}${apiPath}`,
    iat: Math.floor(Date.now() / 1000),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signKey,
    Buffer.from(input, 'utf8'),
  );
  return `${input}.${b64url(sig)}`;
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  const mobile = digits.startsWith('86') && digits.length === 13 ? digits.slice(2) : digits;
  if (mobile.length !== 11 || !mobile.startsWith('1')) {
    throw new LoginError('请输入正确的 11 位手机号', 'INVALID_PHONE');
  }
  return `+86 ${mobile}`;
}

function unwrap(payload, action) {
  if (!payload || typeof payload !== 'object') {
    throw new LoginError(`${action}返回异常`, 'BAD_RESPONSE');
  }
  if (payload.code === 0) return payload.data || {};
  const code = payload.code;
  const message = payload.message || '未知错误';
  if (code === 4202 || code === 4203 || code === 4206) {
    throw new LoginError(`${action}失败：${message}`, 'BAD_CODE');
  }
  if (code === 4233) {
    throw new LoginError(`${action}失败：触发飞书风控，请在飞书 App 完成安全验证后重试`, 'RISK_CONTROL');
  }
  // 4401：当前账号暂时无法登录——号/设备维度的临时限制，按风控长退避处理
  if (code === 4401) {
    throw new LoginError(`${action}失败（code=4401）：${message}`, 'RISK_CONTROL');
  }
  if (code === 4402) {
    throw new LoginError(`${action}失败：登录流程已过期，请重新获取验证码`, 'FLOW_EXPIRED');
  }
  if (code === 1009 || code === 429 || String(message).includes('频繁')) {
    throw new LoginError(`${action}失败：${message}`, 'RATE_LIMIT');
  }
  throw new LoginError(`${action}失败（code=${code}）：${message}`, 'API_ERROR');
}

class FeishuPassport {
  constructor({ phone, stateDir, deviceId = DEFAULT_DEVICE_ID, captchaToken = DEFAULT_CAPTCHA, logger = () => {}, proxyProvider = null, onProxyResult = null } = {}) {
    this.deviceId = String(deviceId);
    this.installId = DEFAULT_INSTALL_ID;
    this.frontUuid = DEFAULT_FRONT_UUID;
    this.dpopJwk = null;
    this.captchaToken = String(captchaToken || '');
    this.phone = phone ? String(phone) : '';
    // 代理接线：proxyProvider 返回本次会话使用的代理地址（代理池 acquire）；
    // 一个登录会话固定一个代理 IP（中途换 IP 易触发风控），网络失败才轮换。
    this.proxyProvider = typeof proxyProvider === 'function' ? proxyProvider : null;
    this.onProxyResult = typeof onProxyResult === 'function' ? onProxyResult : null;
    this.currentProxyUrl = undefined; // undefined=未取，''=直连，字符串=代理
    this.traceId = crypto.randomBytes(8).toString('hex');
    this.log = logger;
    this.cookies = {};
    // 服务端在 credential 响应头 x-flow-key 中下发后续步骤的流程键；缺失会导致 apply 返回 4402。
    this.flowKey = '';
    // 每手机号持久化设备指纹（LarkBridge 模式）：传入 phone 即启用，
    // 状态文件 device_state_{phone}.txt 首次生成后跨次复用（设备身份稳定）。
    if (phone) {
      this.stateReady = loadDeviceState(phone, stateDir)
        .then((s) => {
          this.deviceId = s.device_id;
          this.installId = s.install_id;
          this.frontUuid = s.front_uuid;
          this.dpopJwk = s.dpop;
          this.log(`[设备] 已加载独立设备指纹 device_id=${s.device_id}`);
          return s;
        })
        .catch((e) => this.log(`[设备] 状态加载失败，退回内置指纹：${e.message}`));
    }
    this.tokens = {
      '/accounts/login/credential': this.captchaToken || DEFAULT_CAPTCHA,
      '/accounts/auth/code/apply': APPLY_CAPTCHA,
      '/accounts/auth/code/verify': VERIFY_CAPTCHA,
      '/accounts/app': APP_CAPTCHA,
    };
  }

  /** ResetDevice：删除本号设备状态，下次登录会生成全新设备身份。 */
  async resetDevice() {
    if (!this.phone) return false;
    await resetDeviceState(this.phone);
    return true;
  }

  setLogger(fn) {
    if (typeof fn === 'function') this.log = fn;
  }

  async #headers(apiPath, body) {
    // 等待每号设备状态加载完成（未启用时立即通过）
    if (this.stateReady) await this.stateReady;
    const headers = {
      'content-type': 'application/json;charset=utf-8',
      accept: '*/*',
      'user-agent': 'okhttp/3.12.13.18',
      'x-locale': 'zh_CN',
      'x-terminal-type': '3',
      'x-app-id': '1',
      'x-appid': '1161',
      'x-api-version': '1.0.28',
      'x-ss-stub': md5(body),
      'x-request-id': crypto.randomUUID(),
      'x-passport-unit': 'eu_nc',
      'x-passport-uni-did': this.deviceId,
      'x-front-uuid': this.frontUuid,
      'x-lgw-locale': 'zh-CN',
      'x-lgw-app-version': '7.62.6',
      'x-lgw-terminal-type': '3',
      'x-lgw-device-id': this.deviceId,
      'x-lgw-install-id': this.installId,
      'x-lgw-app-id': '1161',
      'x-lgw-os-version': '14',
      'x-lgw-device-type': '2509FPN0BC',
      'x-lgw-os-type': '4',
      'x-lgw-req-mode': '36',
      'x-lscbd-aid': '1664',
      'x-lscbd-platform': 'android',
      'x-leanmode-enable': 'false',
      'x-device-info':
        `device_id=${this.deviceId};rust_version=af9a03a4_7.62.5;device_name=XIAOMI%202509FPN0BC;` +
        'device_os=Android%2014;device_model=2509FPN0BC;package_name=com.ss.android.lark;' +
        'package_brand=feishu;lark_version=7.62.6;channel=xiaomi_1161_x64;tt_app_id=1161;',
      'x-passport-dpop': await makeDpop(apiPath, 'POST', this.dpopJwk),
    };
    const token = this.tokens[apiPath] || this.captchaToken;
    if (token) headers['x-sec-captcha-token'] = token;
    if (this.flowKey) headers['x-flow-key'] = this.flowKey;
    const cookie = Object.entries(this.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookie) headers.cookie = cookie;
    return headers;
  }

  /** 解析本请求使用的 dispatcher：代理池可用且取到 IP 时走代理，否则直连。 */
  async #proxyDispatcher(forceRotate = false) {
    if (!this.proxyProvider) return feishuDispatcher || null;
    if (forceRotate || this.currentProxyUrl === undefined) {
      try {
        this.currentProxyUrl = String((await this.proxyProvider()) || '');
      } catch (e) {
        this.currentProxyUrl = '';
        this.log(`[代理] 获取代理失败，直连兜底：${e.message}`);
      }
      if (this.currentProxyUrl) this.log(`[代理] 本次登录会话使用代理 ${maskProxy(this.currentProxyUrl)}`);
    }
    if (!this.currentProxyUrl) return feishuDispatcher || null;
    return agentFor(this.currentProxyUrl) || (feishuDispatcher || null);
  }

  async #post(apiPath, data, action) {
    const body = JSON.stringify(data);
    const headers = await this.#headers(apiPath, body);
    // 直连 + 长连接：undici 默认每次新建 TCP 连接偶发卡死（实测 ~50% 超时），
    // 复用持久 Agent 后连接保持打开；网络错误再快速重试兜底。
    // 配置代理池时：会话固定一个代理 IP，网络失败上报并轮换下一个。
    let res;
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const dispatcher = await this.#proxyDispatcher(attempt > 1);
      try {
        res = await fetch(`${API_HOST}${apiPath}`, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(20 * 1000),
          ...(dispatcher ? { dispatcher } : {}),
        });
        lastErr = undefined;
        if (this.currentProxyUrl && this.onProxyResult) this.onProxyResult(this.currentProxyUrl, true);
        break;
      } catch (err) {
        lastErr = err;
        if (this.currentProxyUrl && this.onProxyResult) this.onProxyResult(this.currentProxyUrl, false);
        // 非网络类中止（如超时之外的主动取消）不重试
        if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
    if (!res) {
      throw new LoginError(`${action}网络请求失败：${lastErr?.message || 'fetch failed'}`, 'NETWORK_ERROR');
    }
    const nextFlowKey = res.headers.get('x-flow-key');
    if (nextFlowKey) this.flowKey = nextFlowKey;
    const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const item of setCookie) {
      const pair = String(item).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new LoginError(`${action}返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`, 'BAD_RESPONSE');
    }
    if (!res.ok && payload.code === 0) {
      throw new LoginError(`${action} HTTP ${res.status}`, 'HTTP_ERROR');
    }
    this.log(`[飞书] ${apiPath} → HTTP ${res.status}，code=${payload.code}`);
    return unwrap(payload, action);
  }

  /** 第一步：手机号 → verify_list。 */
  async credential(phone) {
    const value = normalizePhone(phone);
    this.log(`[飞书] 提交手机号 ${value.replace(/(\d{3})\d{4}(\d{4})/, '$1****$2')}`);
    return this.#post(
      '/accounts/login/credential',
      { credential: value, credential_type: 1, action: 0, use_package_domain: true, support_qr_code: true },
      '提交手机号',
    );
  }

  /** 第二步：下发短信验证码。 */
  async applyCode() {
    return this.#post('/accounts/auth/code/apply', { code_type: 0, flow_type: 'login' }, '发送验证码');
  }

  /** 第三步：校验验证码 → user_list。 */
  async verifyCode(code) {
    const value = String(code || '').trim();
    if (!/^\d{6}$/.test(value)) throw new LoginError('验证码应为 6 位数字', 'INVALID_CODE');
    return this.#post('/accounts/auth/code/verify', { code: value, flow_type: 'login' }, '校验验证码');
  }

  /** 第四步：选择账号 → suite_session_key。 */
  async selectAccount(userId) {
    if (!userId) throw new LoginError('缺少要登录的 user_id', 'NO_USER');
    return this.#post('/accounts/app', { user_id: String(userId), flow_type: 'login' }, '选择账号');
  }
}

/** 解析 verify/user_list 里的账号列表（兼容 group_list 分组与选号响应的扁平 user_list）。 */
function parseFeishuUsers(data) {
  const step = data?.step_info || {};
  const groups = Array.isArray(step.group_list)
    ? step.group_list
    : Array.isArray(step.user_list)
      ? [{ user_list: step.user_list }]
      : [];
  const users = [];
  groups.forEach((group) => {
    (Array.isArray(group.user_list) ? group.user_list : []).forEach((item, idx) => {
      const user = item.user || {};
      const tenant = user.tenant || {};
      users.push({
        index: users.length,
        userId: String(user.id || ''),
        name: user.display_name || user.name || '(无昵称)',
        avatar: user.avatar_url || '',
        tenantId: String(tenant.id || ''),
        tenantName: tenant.name || '',
        tenantDomain: tenant.tenant_full_domain || '',
        type: tenant.tenant_brand === 'feishu' ? '飞书' : 'Lark',
        raw: item,
        suiteSessionKey: item.suite_session_key || '',
        logoutToken: item.logout_token || '',
        deviceLoginId: item.device_login_id || '',
      });
    });
  });
  return users;
}

/** 飞书会话落盘（独立于豆包账号库，避免污染现有账号表）。 */
class FeishuSessionStore {
  /**
   * @param {string} file JSON 快照路径（仅导出兼容，不再是数据源）
   * @param {import('./db').Db} [db] SQLite 存储层（传入后成为唯一事实源）
   */
  constructor(file, db = null) {
    this.file = file;
    this.db = db;
    this.sessions = [];
  }

  async load() {
    if (this.db) {
      // 先取列表：接口要能立刻用（以前是先逐行回填 1000 条快照再取列表，
      // 远程 PG 上等于 2000 次往返，启动后几十秒内飞书号列表都是空的）
      this.sessions = await this.db.listFeishuAccounts(5000);
      // 快照只补缺（老 JSON 里有、DB 里没有的行），一条批量 SQL，失败不影响启动
      try {
        const parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
        const snapshot = Array.isArray(parsed.sessions) ? parsed.sessions : [];
        if (snapshot.length) {
          // 只传 DB 里没有的号：整份快照 2000+ 行（≈1MB）上传在远程 PG 上要 1~3s，
          // 而绝大多数号早就入库了，纯属重复搬运。
          const known = new Set(this.sessions.map((s) => String(s.userId || '')));
          const missing = snapshot.filter((s) => s && s.userId && !known.has(String(s.userId)));
          if (missing.length) {
            const inserted = await this.db.backfillFeishuAccounts(missing);
            if (inserted) this.sessions = await this.db.listFeishuAccounts(5000);
          }
        }
      } catch {
        /* 没有快照文件则跳过 */
      }
      return this.sessions;
    }
    // 无 db 时退回纯 JSON 模式（脚本/单测场景）
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
    } catch {
      this.sessions = [];
    }
    return this.sessions;
  }

  /**
   * 只重写 JSON 快照（导出兼容）。
   *
   * 以前这里会把 sessions 全量再写一遍 DB——配合 upsert 调用后，等于「每登录一个飞书号就
   * 整表重写 2000+ 行到远程 PG」，登录耗时随账号数线性增长，启动回填也要跑两遍。
   * DB 写入改由 upsert/remove 单行完成，快照仅本地导出用。
   */
  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}`, `${JSON.stringify({ sessions: this.sessions }, null, 2)}\n`, 'utf8');
  }

  /** 按 userId 幂等写入；meta 可携带 com/phone/source（批量任务归属）。 */
  async upsert(user, meta = {}) {
    const now = Date.now();
    let item = this.sessions.find((s) => s.userId === user.userId);
    // 空值不覆盖已有值：网页注册流程 upsert 时 suiteSessionKey/cookies 都是空的，
    // 直接 Object.assign 会把已登录号的会话密钥抹掉（DB 侧同样保护）。
    const patch = { ...user, ...meta };
    // 登录方式同豆包侧：账号创建时一次性定下，后续刷新会话/Cookie 不覆盖
    if (!patch.loginMethod && item && item.loginMethod) patch.loginMethod = item.loginMethod;
    for (const k of ['suiteSessionKey', 'logoutToken', 'deviceLoginId']) {
      if (!patch[k]) delete patch[k];
    }
    if (!patch.cookies || !Object.keys(patch.cookies).length) delete patch.cookies;
    if (!item) {
      item = { ...patch, createdAt: now };
      this.sessions.push(item);
    } else {
      Object.assign(item, patch, { createdAt: item.createdAt || now, updatedAt: now });
    }
    // 只写这一行，别整表重写
    if (this.db) await this.db.saveFeishuAccount(item);
    await this.save();
    return item;
  }

  list() {
    return this.sessions.map(({ raw, ...rest }) => rest);
  }

  async remove(userId) {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.userId !== userId);
    if (this.sessions.length === before) return false;
    if (this.db) await this.db.deleteFeishuAccount(String(userId));
    await this.save();
    return true;
  }
}

module.exports = {
  FeishuPassport,
  FeishuSessionStore,
  parseFeishuUsers,
  normalizePhone,
  FEISHU_CLIENT_ID: 'cli_a92bdaf158381bdf',
};
