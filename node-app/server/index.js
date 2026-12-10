'use strict';

/** 启动计时基准：把「远程 PG 慢」量化成日志里的 +xxx ms，别靠感觉猜。 */
const BOOT_T0 = Date.now();

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');
const cors = require('cors');

const {
  LoginError,
  CaptchaRequired,
  PassportClient,
  commonTs,
  makeAidSign,
  mixEncode,
  describeAccount,
  describeUser,
} = require('./passport');
const { SessionKeeper, parseSidGuard } = require('./session-keeper');
const { AccountStore, isSmsKeepaliveAccount } = require('./accounts');
const { QrLoginManager } = require('./qr-login');
const { WebCkScanner } = require('./web-ck-scanner');
const { FeishuDoubaoBatch } = require('./feishu-doubao-batch');
const { FeishuPassport, FeishuSessionStore, parseFeishuUsers } = require('./feishu-login');
const { FeishuWebRegister } = require('./feishu-web-register');
const { resetDeviceState, setDeviceStore, syncDeviceStatesToDb } = require('./device-state');
const { deviceFileForPhone } = require('./device');
const { FeishuQrLogin } = require('./feishu-qr-login');
const { LoginRecordStore, normalizePhone, METHOD_LABELS } = require('./login-records');
const { SmsReceiver } = require('./sms-receiver');
const { Db } = require('./db');
const { ProxyPool } = require('./proxy-pool');
const { DeviceProfileStore } = require('./device-profile-store');
const { ProtocolMonitor } = require('./protocol-monitor');
const { startLocalProxyRelay } = require('./local-proxy-relay');
const { AccountInspector } = require('./account-inspector');
const { AccountNurtureService } = require('./account-nurture');
const { resolvePythonBin } = require('./http-persona');
const { ClusterManager } = require('./cluster-manager');
const { ClusterScheduler } = require('./cluster-scheduler');
const { getServerVersion } = require('./version');
const { AccountHealthTracker } = require('./account-health');
const { ReauthJob } = require('./reauth-job');
const { SmsChannelRegistry } = require('./sms-channels/registry');
const { SmsBatchEngine } = require('./sms-batch-engine');
const { SmsListEngine } = require('./sms-list-engine');
const { VideoTaskStore } = require('./video-tasks');
const { VideoGenerator } = require('./video-generator');
const { VideoQuotaService } = require('./video-quota');
const { VideoSettings, DEFAULTS: VideoSettingsDefaults } = require('./video-settings');
const videoDewatermark = require('./video-dewatermark');
const dirImport = require('./dir-import');
const { createNewApiRouter } = require('./newapi-compat');
const { DouyinBindManager } = require('./douyin-bind');

const app = express();
const PORT = Number(process.env.PORT || 3001);

// ── 进程级异常兜底 ──────────────────────────────────────────────
// 远程 PG / 上游 HTTP 的网络抖动（ECONNRESET 等）以前会把整个进程打崩，
// 导致批量任务中断。这里统一兜底：记录日志但不退出，服务继续运行，
// 由各层的重试机制（db.js 查询重试 / 批量任务重试队列）负责恢复。
process.on('unhandledRejection', (err) => {
  console.error('[进程] 未处理的 Promise 拒绝（已兜底，服务继续运行）：', (err && err.stack) || err);
});
process.on('uncaughtException', (err) => {
  console.error('[进程] 未捕获异常（已兜底，服务继续运行）：', (err && err.stack) || err);
});

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
const COOKIE_DIR = process.env.COOKIE_DIR
  ? path.resolve(process.env.COOKIE_DIR)
  : path.join(RUNTIME_DIR, 'cookies');
const SNAPSHOT_DIR = path.join(RUNTIME_DIR, 'snapshots');
const DEVICE_DIR = path.join(RUNTIME_DIR, 'devices');
const DEFAULT_COOKIE_FILE = 'doubao_cookies.json';

// 保活暂停的磁盘标记：pause/resume 写盘，服务重启后仍遵守，避免「一启动项目就开一堆浏览器」
const KEEPALIVE_PAUSE_FLAG = path.join(RUNTIME_DIR, 'keepalive.paused');
if (fs.existsSync(KEEPALIVE_PAUSE_FLAG)) {
  process.env.DOUBAO_KEEPALIVE_PAUSED = '1';
  console.log('[保活] 检测到持久化暂停标记 runtime/keepalive.paused，本次启动不自动巡检');
}

app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '64kb' }));
// 轻量内置 Gzip 压缩：对 >1KB 的 JSON 响应自动压缩，降低带宽占用
app.use((req, res, next) => {
  const ae = String(req.headers['accept-encoding'] || '');
  if (!ae.includes('gzip')) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const raw = Buffer.from(JSON.stringify(body));
    if (raw.length < 1024) return origJson(body);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Accept-Encoding');
    zlib.gzip(raw, (err, gz) => {
      if (err) return origJson(body);
      res.end(gz);
    });
    return res;
  };
  next();
});

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** 需要在服务端暂存会话：发码→登录复用同一 Cookie/csrf，以及选择账号。 */
const sessions = new Map();
const SESSION_TTL = 10 * 60 * 1000;

function createSession(client, phone, checkResult, type = 'account') {
  const id = crypto.randomUUID();
  sessions.set(id, { id, client, phone, checkResult, type, createdAt: Date.now() });
  return id;
}

function takeSession(id, type) {
  const item = sessions.get(id);
  if (!item || (type && item.type !== type)) {
    throw new LoginError('登录会话已失效，请重新获取验证码', 'SESSION_EXPIRED');
  }
  sessions.delete(id);
  return item;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, item] of sessions) {
    if (now - item.createdAt > SESSION_TTL) {
      item.client.close().catch(() => {});
      sessions.delete(id);
    }
  }
  for (const [id, item] of feishuSessions) {
    if (now - item.createdAt > FEISHU_SESSION_TTL) feishuSessions.delete(id);
  }
  for (const [id, item] of webRegisterSessions) {
    if (now - item.createdAt > WEB_REGISTER_TTL) webRegisterSessions.delete(id);
  }
}, 60 * 1000).unref();

/** 飞书接码登录的中间会话（发码 → 校验 → 选账号），与豆包短信会话隔离。 */
const feishuSessions = new Map();
const FEISHU_SESSION_TTL = 10 * 60 * 1000;

function createFeishuSession(client, phone, step, users = [], extra = {}) {
  const id = crypto.randomUUID();
  feishuSessions.set(id, {
    id, client, phone, step, users, createdAt: Date.now(), sentAt: 0, ...extra,
  });
  return id;
}

// 接码平台：可被 /api/sms/config 在运行时更新
const smsReceiver = new SmsReceiver({
  logger: (line) => console.log(`[接码] ${String(line).replace(/^\[接码\]\s*/, '')}`),
});

function takeFeishuSession(id, expectedStep) {
  const item = feishuSessions.get(String(id || ''));
  if (!item || (expectedStep && item.step !== expectedStep)) {
    throw new LoginError('飞书登录会话已失效，请重新获取验证码', 'SESSION_EXPIRED');
  }
  return item;
}

// ---------------- SQLite 数据库（唯一持久化事实源） ----------------

const db = new Db();

const IS_CONSOLE_ONLY_BOOT = process.env.CLUSTER_CONSOLE_ONLY === '1'
  || (process.env.CLUSTER_ALLOW_DESKTOP_WORKER !== '1'
      && require('node:os').hostname().toLowerCase().startsWith('desktop-'));

// 设备指纹入库：dl_device_states 为主存储，本地文件仅作缓存（纯管理控制台不反向推送本地残留设备文件）
setDeviceStore({
  get: (phone, kind) => db.getDeviceState(phone, kind),
  save: (phone, data, kind) => db.saveDeviceState(phone, data, kind),
  saveMany: (list) => db.saveDeviceStates(list),
  remove: (phone, kind) => db.deleteDeviceState(phone, kind),
});
if (!IS_CONSOLE_ONLY_BOOT) {
  db.ready
    .then(() => syncDeviceStatesToDb())
    .then((n) => {
      if (n) console.log(`[设备] 已将 ${n} 个本地设备指纹同步入库（dl_device_states）`);
    })
    .catch(() => {});
}

// Web 端浏览器设备身份 + 硬件指纹共享表（dl_device_profiles，~1.4KB/号，跨机换绑/生视频自动同步）
const deviceProfileStore = new DeviceProfileStore({
  db,
  devicesDir: path.join(PROJECT_ROOT, '.doubao-devices'),
  sourceNode: process.env.CLUSTER_NODE_NAME || require('node:os').hostname(),
  logger: (line) => console.log(line),
});
if (!IS_CONSOLE_ONLY_BOOT) {
  db.ready
    .then(() => deviceProfileStore.syncAll())
    .catch((err) => console.error('[device-profiles] 启动同步失败：', err.message));
}

// 豆包协议 / 前端版本 / 风控签名异常监测（零账号风控增量，自动并入健康告警栏）
const protocolMonitor = new ProtocolMonitor({
  db,
  logger: (line) => console.log(line),
});
protocolMonitor.start();

// ---------------- 代理池（页面「代理设置」可配置，登录/保活等上游请求共用） ----------------

const proxyPool = new ProxyPool({
  db,
  logger: (line) => console.log(`[代理] ${line}`),
});
proxyPool.init().catch((err) => console.error('[代理] 初始化失败：', err.message));
const RELAY_PORT = Number(process.env.LOCAL_PROXY_RELAY_PORT || 3010);
startLocalProxyRelay({
  port: RELAY_PORT,
  logger: (line) => console.log(line),
  defaultUpstreamProvider: () => proxyPool.acquire(),
});

// ---------------- 飞书会话/账号库（SQLite 事实源 + JSON 导出快照） ----------------

const feishuStore = new FeishuSessionStore(path.join(SNAPSHOT_DIR, 'feishu_sessions.json'), db);
feishuStore.load().then(() => {
  console.log(`[启动] 飞书会话库就绪 +${Date.now() - BOOT_T0}ms`);
}).catch((err) => {
  console.error('[feishu] 会话库加载失败：', err.message);
});

/**
 * 账实对账：批量任务、reauth-runner 等进程会直接写 DB，而本进程的账号库是启动时读进来的
 * 内存快照——不重载就会出现「页面 166、库里 175」这种对不上的情况。
 * 每 10 分钟比一次总数，只在真的不一致时才重载（一次全表查询约 4s）。
 */
async function reconcileStores() {
  try {
    const counts = await db.overviewCounts();
    if (counts.feishuTotal !== feishuStore.list().length) {
      const before = feishuStore.list().length;
      await feishuStore.load();
      console.log(`[feishu] 与 DB 数量不一致（内存 ${before} / DB ${counts.feishuTotal}），已重载为 ${feishuStore.list().length}`);
    }
    if (counts.doubaoTotal !== accountStore.list().length) {
      const before = accountStore.list().length;
      await accountStore.load();
      console.log(`[账号] 与 DB 数量不一致（内存 ${before} / DB ${counts.doubaoTotal}），已重载为 ${accountStore.list().length}`);
    }
  } catch (err) {
    console.warn('[对账] 跳过本轮：', err.message);
  }
}
// 启动 1 分钟后先对一次（把启动瞬间漏掉的行补上），之后每 10 分钟一次
setTimeout(reconcileStores, 60 * 1000).unref();
setInterval(reconcileStores, 10 * 60 * 1000).unref();

/** 飞书网页注册（ug_register）的中间会话：发码 → 校验 → 自动建租户，与 App 登录链路隔离。 */
const webRegisterSessions = new Map();
const WEB_REGISTER_TTL = 10 * 60 * 1000;

function takeWebRegisterSession(id) {
  const item = webRegisterSessions.get(String(id || ''));
  if (!item) throw new LoginError('飞书网页注册会话已失效，请重新获取验证码', 'SESSION_EXPIRED');
  return item;
}

function createWebRegisterSession(client, phone, sentAt = 0) {
  const id = crypto.randomUUID();
  webRegisterSessions.set(id, { id, client, phone, sentAt, createdAt: Date.now() });
  return id;
}

/** 只允许保存到 COOKIE_DIR 下的 .json 文件，避免任意路径写入。 */
function resolveCookieFile(name) {
  let file = String(name || DEFAULT_COOKIE_FILE).trim() || DEFAULT_COOKIE_FILE;
  file = path.basename(file);
  if (!/^[\w.\-\u4e00-\u9fa5]+\.json$/i.test(file)) {
    throw new LoginError('Cookie 文件名只能包含中英文、数字、下划线、点和短横线，并以 .json 结尾', 'INVALID_FILE');
  }
  return path.join(COOKIE_DIR, file);
}

/**
 * 默认走浏览器通道：请求在本地 Chrome 页面内发起，由页面 SDK 补全 sign / a_bogus，
 * 可稳定绕过 error_code=2156。设置 DOUBAO_TRANSPORT=direct 可退回 Node 直连。
 */
const TRANSPORT = process.env.DOUBAO_TRANSPORT === 'direct' ? 'direct' : 'browser';
const BROWSER_PROFILE = path.join(PROJECT_ROOT, '.doubao-browser-profile');
const LOGIN_PROFILE_ROOT = path.join(PROJECT_ROOT, '.doubao-browser-profiles');

async function makeClient({ proxy, timeout, cookies, phone }) {
  // 显式指定的代理优先；未指定时回落到页面配置的代理池
  const effective = String(proxy || '').trim() || (await proxyPool.acquire());
  let rawDigits = String(phone || '').replace(/\D/g, '');
  if (rawDigits.length === 13 && rawDigits.startsWith('86')) rawDigits = rawDigits.slice(2);
  const digits = /^1\d{10}$/.test(rawDigits) ? rawDigits : '';
  // 跨机登录/重登前优先从 PG 拉取该手机号权威设备身份与硬件画像
  if (digits) await deviceProfileStore.ensurePhoneLocal(digits).catch(() => {});
  // 每个有效 11 位手机号一个浏览器 profile；非完整手机号用独立随机临时目录防多号撞 profile
  const profileDir = digits
    ? path.join(LOGIN_PROFILE_ROOT, `login-${digits}`)
    : path.join(LOGIN_PROFILE_ROOT, `login-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  return new PassportClient({
    proxy: effective,
    timeout: timeout || 20,
    cookies: cookies || undefined,
    transport: TRANSPORT,
    profileDir,
    // 设备身份按 11 位手机号固定：发码 → 登录 → 保活 全程同一个 device_id
    deviceFile: digits ? deviceFileForPhone(digits) || undefined : undefined,
  });
}

// ---------------- 会话保活（参考豆包客户端的滑动续期机制） ----------------

const keeper = new SessionKeeper({
  cookieFile: path.join(COOKIE_DIR, DEFAULT_COOKIE_FILE),
  profileDir: BROWSER_PROFILE,
  logger: (line) => console.log(`[keeper] ${line}`),
});

// ---------------- 保活巡检暂停/恢复（批量授权等重资源任务期间降载用） ----------------

// 重启即恢复巡检，而批量任务往往正在跑：用环境变量把「暂停」持久化到启动参数，
// 批量期间重启就带 DOUBAO_KEEPALIVE_PAUSED=1，避免起来就抢浏览器名额。
let keepalivePaused = process.env.DOUBAO_KEEPALIVE_PAUSED === '1';
if (keepalivePaused) console.log('[保活] DOUBAO_KEEPALIVE_PAUSED=1，本次启动不自动巡检');

// 旧版单账号桌面端 SessionKeeper（aid=582478 + 数字 fp）已整体退役：
// 所有原生豆包账号统一由 AccountStore Web 温柔错峰续期（提前 10 天窗口 + 双域滑动续签 + 局部写库）托管，彻底消除双保活冲突。
function startDefaultKeeperIfEligible() {
  keeper.stop();
  return false;
}

// ---------------- 系统用户登录鉴权（scrypt 密文 + HttpOnly Cookie 会话） ----------------
const AUTH_COOKIE_NAME = 'qora_sid';
const INTERNAL_TOKEN_FILE = path.join(RUNTIME_DIR, 'internal-token.txt');
let INTERNAL_API_TOKEN = '';
try {
  INTERNAL_API_TOKEN = fs.readFileSync(INTERNAL_TOKEN_FILE, 'utf8').trim();
} catch { /* 首次生成 */ }
if (!INTERNAL_API_TOKEN) {
  INTERNAL_API_TOKEN = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(INTERNAL_TOKEN_FILE, INTERNAL_API_TOKEN, 'utf8');
  } catch { /* ignore */ }
}

let GLOBAL_NEWAPI_KEY = String(process.env.NEWAPI_KEY || INTERNAL_API_TOKEN || '').trim();

async function syncGlobalClusterSettings({ initial = false } = {}) {
  try {
    // 1) 全局统一 New API 密钥（持久化于 PG dl_settings.newapi_key，6 台机器 100% 同一个密钥）
    const envKey = String(process.env.NEWAPI_KEY || '').trim();
    let dbKey = await db.getSetting('newapi_key', '');
    dbKey = typeof dbKey === 'string' ? dbKey.trim() : '';
    if (envKey && envKey !== dbKey) {
      await db.setSetting('newapi_key', envKey);
      dbKey = envKey;
    } else if (!dbKey) {
      const seed = INTERNAL_API_TOKEN || crypto.randomBytes(24).toString('hex');
      if (db.pool) {
        await db.pool.query(
          `INSERT INTO dl_settings (key, value, updated_at) VALUES ('newapi_key', $1, $2) ON CONFLICT (key) DO NOTHING`,
          [JSON.stringify(seed), Date.now()],
        ).catch(() => {});
      } else {
        await db.setSetting('newapi_key', seed).catch(() => {});
      }
      const after = await db.getSetting('newapi_key', seed);
      dbKey = (typeof after === 'string' && after.trim()) ? after.trim() : seed;
    }
    if (dbKey) GLOBAL_NEWAPI_KEY = dbKey;

    // 2) 全局统一保活暂停/恢复状态（dl_settings.keepalive_paused）
    const dbPaused = await db.getSetting('keepalive_paused', null);
    if (dbPaused === null && initial) {
      await db.setSetting('keepalive_paused', Boolean(keepalivePaused)).catch(() => {});
    } else if (typeof dbPaused === 'boolean' && dbPaused !== keepalivePaused) {
      keepalivePaused = dbPaused;
      if (keepalivePaused) {
        keeper.stop();
        accountStore.stop();
        try {
          fs.mkdirSync(RUNTIME_DIR, { recursive: true });
          fs.writeFileSync(KEEPALIVE_PAUSE_FLAG, String(Date.now()));
        } catch { /* ignore */ }
        console.log('[保活] 已从全局数据库同步暂停状态：paused=true');
      } else {
        try {
          if (fs.existsSync(KEEPALIVE_PAUSE_FLAG)) fs.unlinkSync(KEEPALIVE_PAUSE_FLAG);
        } catch { /* ignore */ }
        if (!clusterManager?.isConsoleOnly) {
          accountStore.start();
        }
        console.log('[保活] 已从全局数据库同步恢复状态：paused=false');
      }
    }
  } catch (err) {
    if (initial) console.warn('[全局配置] 初始化同步异常：', err.message);
  }
}

db.ready.then(() => syncGlobalClusterSettings({ initial: true })).catch(() => {});

const _authSessionCache = new Map(); // token -> { session, cachedAt }

function parseCookiesHeader(raw) {
  const out = {};
  if (!raw) return out;
  for (const part of String(raw).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractAuthToken(req) {
  const cookies = parseCookiesHeader(req.headers.cookie);
  if (cookies[AUTH_COOKIE_NAME]) return cookies[AUTH_COOKIE_NAME];
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}

async function resolveAuthSession(req) {
  const token = extractAuthToken(req);
  if (!token) return null;
  const now = Date.now();
  const cached = _authSessionCache.get(token);
  if (cached && now - cached.cachedAt < 60_000 && cached.session.expiresAt > now) {
    return { token, ...cached.session };
  }
  const sess = await db.getUserSession(token);
  if (!sess) {
    _authSessionCache.delete(token);
    return null;
  }
  _authSessionCache.set(token, { session: sess, cachedAt: now });
  return { token, ...sess };
}

const PUBLIC_API_PATHS = new Set(['/auth/login', '/auth/logout', '/auth/me', '/system/health', '/version']);

app.use('/api', async (req, res, next) => {
  const internalHdr = String(req.headers['x-internal-token'] || '').trim();
  if (INTERNAL_API_TOKEN && internalHdr && internalHdr === INTERNAL_API_TOKEN) {
    req.authUser = { username: 'internal-cli', role: 'system', displayName: '内部脚本' };
    return next();
  }
  try {
    const sess = await resolveAuthSession(req);
    if (sess) req.authUser = sess;
    if (PUBLIC_API_PATHS.has(req.path)) return next();
    if (!sess) {
      return res.status(401).json({ ok: false, code: 'UNAUTHORIZED', error: '请先登录系统' });
    }
    return next();
  } catch (err) {
    if (PUBLIC_API_PATHS.has(req.path)) return next();
    return next(err);
  }
});

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: '请输入账号和密码' });
  }
  const user = await db.authenticateUser(username, password);
  if (!user) {
    return res.status(401).json({ ok: false, code: 'INVALID_CREDENTIALS', error: '账号或密码错误' });
  }
  const ttlMs = 7 * 86_400_000;
  const { token, expiresAt } = await db.createUserSession({
    userId: user.id,
    username: user.username,
    role: user.role,
    ttlMs,
  });
  _authSessionCache.set(token, {
    session: { userId: user.id, username: user.username, role: user.role, displayName: user.displayName, expiresAt },
    cachedAt: Date.now(),
  });
  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: ttlMs,
  });
  res.json({ ok: true, user });
}));

app.post('/api/auth/logout', asyncRoute(async (req, res) => {
  const token = extractAuthToken(req);
  if (token) {
    _authSessionCache.delete(token);
    await db.deleteUserSession(token);
  }
  res.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
}));

app.get('/api/auth/me', asyncRoute(async (req, res) => {
  const sess = await resolveAuthSession(req);
  if (!sess) {
    return res.json({ ok: true, authenticated: false, user: null });
  }
  res.json({
    ok: true,
    authenticated: true,
    user: {
      username: sess.username,
      role: sess.role,
      displayName: sess.displayName,
    },
  });
}));

app.post('/api/auth/change-password', asyncRoute(async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  const username = req.authUser?.username;
  if (!username || username === 'internal-cli') {
    return res.status(401).json({ ok: false, error: '请先登录' });
  }
  const r = await db.changeUserPassword(username, oldPassword, newPassword);
  if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
  res.json({ ok: true });
}));

app.get('/api/keepalive/status', (_req, res) => {
  const rawAccounts = accountStore.accounts || [];
  const eligible = rawAccounts.filter((acc) => isSmsKeepaliveAccount(acc, accountInspector)).length;
  res.json({
    ok: true,
    paused: keepalivePaused,
    policy: 'doubao_native_gentle_renewal',
    eligible,
    excluded: Math.max(0, rawAccounts.length - eligible),
  });
});

app.post('/api/keepalive/pause', asyncRoute(async (_req, res) => {
  keeper.stop();
  accountStore.stop();
  keepalivePaused = true;
  await db.setSetting('keepalive_paused', true).catch(() => {});
  // 写盘：重启后 SessionKeeper / AccountStore 读 DOUBAO_KEEPALIVE_PAUSED 不再自动起巡检
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(KEEPALIVE_PAUSE_FLAG, String(Date.now()));
  } catch (e) {
    console.error('[保活] 写暂停标记失败：', e.message);
  }
  console.log('[保活] 已全局暂停巡检（已同步至数据库与本机磁盘标记）');
  res.json({ ok: true, paused: true, clusterSynced: true });
}));

app.post('/api/keepalive/resume', asyncRoute(async (_req, res) => {
  startDefaultKeeperIfEligible();
  if (!clusterManager?.isConsoleOnly) {
    accountStore.start();
  }
  keepalivePaused = false;
  await db.setSetting('keepalive_paused', false).catch(() => {});
  // 删盘：下次启动恢复自动巡检
  try {
    if (fs.existsSync(KEEPALIVE_PAUSE_FLAG)) fs.unlinkSync(KEEPALIVE_PAUSE_FLAG);
  } catch (e) {
    console.error('[保活] 删除暂停标记失败：', e.message);
  }
  console.log('[保活] 已全局恢复巡检（已同步至数据库）');
  res.json({ ok: true, paused: false, clusterSynced: true });
}));

// ---------------- 飞书→豆包 全量重授权（服务内驻留任务） ----------------
// 注意：reauthJob 依赖 accountStore，实例化必须在其声明之后（见下方 accountStore.init 之后）

app.get('/api/reauth/status', asyncRoute(async (_req, res) => {
  const fe = (await db.pool.query('SELECT count(*) n FROM dl_feishu_accounts')).rows[0].n;
  const bd = (await db.pool.query('SELECT count(DISTINCT feishu_user_id) n FROM dl_feishu_doubao_bindings')).rows[0].n;
  const dou = (await db.pool.query('SELECT count(*) n FROM dl_doubao_accounts')).rows[0].n;
  res.json({ ok: true, db: { feishu: fe, bound: bd, doubao: dou, pending: fe - bd }, job: reauthJob.status() });
}));

app.post('/api/reauth/start', asyncRoute(async (_req, res) => {
  return res.status(410).json({ ok: false, error: '该批量飞书直连重授权接口已停用，请使用分布式「清单接码（5 槽并行）」在目标云服务器执行' });
}));

app.post('/api/reauth/stop', (_req, res) => {
  res.json({ ok: true, job: reauthJob.stop() });
});

// ---------------- 多账号管理（保活 + 飞书令牌续签） ----------------

const accountStore = new AccountStore({
  storeFile: path.join(SNAPSHOT_DIR, 'doubao_accounts.json'),
  cookieDir: COOKIE_DIR,
  profilesRoot: path.join(PROJECT_ROOT, '.doubao-browser-profiles'),
  defaultProfileDir: BROWSER_PROFILE,
  db,
  deviceProfileStore,
  logger: (line) => console.log(`[accounts] ${line}`),
});
accountStore.init(path.join(COOKIE_DIR, DEFAULT_COOKIE_FILE)).then(() => {
  startDefaultKeeperIfEligible();
  console.log(`[启动] 豆包账号库就绪 +${Date.now() - BOOT_T0}ms`);
}).catch((err) => {
  console.error('[accounts] 初始化失败：', err.message);
});

// ---------------- 飞书→豆包 全量重授权（服务内驻留任务） ----------------

const reauthJob = new ReauthJob({
  db,
  accountStore,
  projectRoot: PROJECT_ROOT,
  logger: (line) => console.log(`[重授权] ${line}`),
});

// ---------------- 登录会话记录（限制：每手机号豆包 1 个 / 飞书 29 个） ----------------

const loginRecords = new LoginRecordStore(path.join(SNAPSHOT_DIR, 'login_records.json'));loginRecords.load().then(async (records) => {
  // 首次启用时，把已有账号库迁移为种子记录（无手机号信息，归入「未绑定手机号」组）
  if (records.length) return;
  try {
    let seeded = 0;
    for (const acc of await db.listDoubaoAccounts(1000)) {
      if (!acc.userId) continue;
      await loginRecords.record({
        phone: '',
        platform: 'doubao',
        userId: acc.userId,
        name: acc.name || '',
        loginMethod: 'doubao_sms',
        cookieFile: acc.cookieFile || '',
      });
      seeded += 1;
    }
    for (const s of await db.listFeishuAccounts(5000)) {
      if (!s.userId) continue;
      await loginRecords.record({
        phone: '',
        platform: 'feishu',
        userId: s.userId,
        name: s.name || '',
        avatar: s.avatar || '',
        loginMethod: 'feishu_sms',
      });
      seeded += 1;
    }
    if (seeded) console.log(`[records] 已迁移 ${seeded} 条历史账号为会话记录种子`);
  } catch (err) {
    console.error('[records] 种子迁移失败：', err.message);
  }
});

// ---------------- 视频生成任务（列表 + 阶段机） ----------------

// 系统设置（换号上限 / 无资源等待 / 冷却 / 日志精简）：页面可改，落 dl_settings。
const videoSettings = new VideoSettings({
  db,
  logger: (line) => console.log(line),
});
const videoSettingsReady = videoSettings.load();

const videoTasks = new VideoTaskStore({
  db,
  settings: videoSettings,
  logger: (line) => console.log(line),
});

// 账号健康度评分与防膨胀定时清理
const healthTracker = new AccountHealthTracker({
  db,
  logger: (line) => console.log(line),
});
healthTracker.init().catch((err) => console.error('[健康度] 初始化失败：', err.message));

// 账号画像与订阅特惠检测器（原生豆包号/飞书号 + 会员状态 + 低于¥68特惠检测 + 串行错峰巡检）
const accountInspector = new AccountInspector({
  db,
  logger: (line) => console.log(line),
});
accountStore.setInspector(accountInspector);

// seedance 2.0 Fast 生成配额：原生豆包号每天 2 条、飞书号每周 1 条
const videoQuota = new VideoQuotaService({
  db,
  inspector: accountInspector,
  logger: (line) => console.log(line),
});

// 集群节点管理器（自动入库、默认待启用准入、单机账号上限校验、心跳选主、跨机指令队列）
const clusterManager = new ClusterManager({
  db,
  runtimeDir: RUNTIME_DIR,
  getRunningCount: () => (videoGenerator ? videoGenerator.running.size : 0),
  logger: (line) => console.log(line),
});
clusterManager.setBindingSyncHandler({
  getLocalBoundCount: (nodeId) => (accountStore.accounts || []).filter((a) => !a.invalid && !a.disabled && String(a.boundNodeId || '') === String(nodeId)).length,
  syncAccounts: (prevDigest, nextDigest) => {
    if (prevDigest && nextDigest && prevDigest.total === nextDigest.total && prevDigest.maxUpdatedAt > 0 && typeof accountStore.syncIncremental === 'function') {
      return accountStore.syncIncremental(prevDigest.maxUpdatedAt);
    }
    return accountStore.load();
  },
  syncRuntime: async (prevDigest, nextDigest) => {
    const sinceMs = prevDigest && prevDigest.runtimeMaxUpdated > 0
      ? Math.max(0, Number(prevDigest.runtimeMaxUpdated) - 2000)
      : 0;
    const snap = typeof db.loadAccountRuntimeStatesSince === 'function'
      ? await db.loadAccountRuntimeStatesSince(sinceMs).catch(() => null)
      : null;
    if (!snap) return;
    await Promise.all([
      accountInspector.reloadFromDb(snap).catch(() => {}),
      accountNurture.reloadFromDb(snap).catch(() => {}),
      healthTracker.reloadFromDb(snap).catch(() => {}),
    ]);
  },
});
clusterManager.setIpChangeHandler(async ({ oldIp, newIp }) => {
  const protectMin = Math.max(5, Number(clusterManager.config?.rebindProtectMinutes) || 30);
  const until = Date.now() + protectMin * 60_000;
  for (const acc of accountStore.accounts || []) {
    if (!acc || acc.invalid || acc.disabled) continue;
    if (String(acc.boundNodeId || '') === String(clusterManager.nodeId)) {
      await healthTracker.setRebindProtect(acc.id, until).catch(() => {});
    }
  }
  console.warn(`[集群安全] 本机出口 IP 从 ${oldIp} 变为 ${newIp}，已自动将本机绑定账号静默保护 ${protectMin} 分钟`);
});
accountStore.setClusterManager(clusterManager);
accountStore.setHealthTracker(healthTracker);
protocolMonitor.setLeaderChecker(() => Boolean(clusterManager && clusterManager.isLeader));

// 自动养号与风控冷却到期自动闲聊复检调度器（仅操作本机绑定号，拟人化串行错峰）
const accountNurture = new AccountNurtureService({
  db,
  accountStore,
  videoQuota,
  clusterManager,
  healthTracker,
  cookieDir: COOKIE_DIR,
  pythonBin: resolvePythonBin(),
  cliPath: path.join(PROJECT_ROOT, 'doubao-web-mcp', 'chat_nurture_cli.py'),
  logger: (line) => console.log(line),
});
accountStore.setNurtureService(accountNurture);
healthTracker.setNurtureEnabledChecker(() => Boolean(accountNurture && accountNurture.config && accountNurture.config.enabled));

// 集群统一调度器（仅在 Leader 节点运行：待分配 → 统一选号派单 + 故障秒级换号 + 租约回收）
const clusterScheduler = new ClusterScheduler({
  db,
  clusterManager,
  accountStore,
  videoTasks,
  videoQuota,
  inspector: accountInspector,
  healthTracker,
  nurtureService: accountNurture,
  settings: videoSettings,
  logger: (line) => console.log(line),
});

// 真实渲染管线桥：任务进入「生成中」自动提交 Seedance，成功后自动流转到完成（不走代理池，仅接码走动态代理）
const videoGenerator = new VideoGenerator({
  accounts: accountStore,
  quota: videoQuota,
  proxyProvider: null,
  settings: videoSettings,
  inspector: accountInspector,
  clusterManager,
  clusterScheduler,
  healthTracker,
  nurtureService: accountNurture,
  deviceProfileStore,
  protocolMonitor,
  logger: (line) => console.log(line),
});
const autoDrive = (task) => videoGenerator.maybeDrive(videoTasks, task);
clusterScheduler.setLocalAssignedHandler(() => {
  if (!clusterManager.isConsoleOnly) {
    drivePendingVideoTasks().catch(() => {});
  }
});
accountStore.setVideoBusyChecker(() => videoGenerator.running.size >= 2);
accountStore.setAccountBusyChecker((accId) => {
  if (videoGenerator.isAccountBusy(accId)) return true;
  const acc = accountStore.get(accId);
  return Boolean(acc?.phone && smsListEngine?.isPhoneBusy?.(acc.phone));
});

async function probeLocalWorkerServices() {
  if (clusterManager.isConsoleOnly) {
    return {
      consoleOnly: true,
      at: Date.now(),
      execPool: { ok: true, skipped: true, ageMs: 0, runningCount: 0, pendingCount: 0, deadCount: 0 },
      signServer: { ok: true, skipped: true, port: 3009, latencyMs: 0, error: '' },
    };
  }
  const net = require('node:net');
  const hbPath = path.join(PROJECT_ROOT, 'doubao_output', '.gen', 'exec-pool-heartbeat.json');
  let execPool = { ok: false, ageMs: -1, runningCount: 0, pendingCount: 0, deadCount: 0 };
  try {
    const hb = JSON.parse(fs.readFileSync(hbPath, 'utf8'));
    const ageMs = Date.now() - Number(hb.at || 0);
    execPool = {
      ok: ageMs < 25_000 && hb.selfTest?.ok !== false,
      ageMs,
      runningCount: Number(hb.runningCount || 0),
      pendingCount: Number(hb.pendingCount || 0),
      deadCount: Number(hb.deadCount || 0),
    };
  } catch { /* ignore */ }
  const signServer = await new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.createConnection({ host: '127.0.0.1', port: 3009 });
    let doneFlag = false;
    const finish = (ok, error = '') => {
      if (doneFlag) return;
      doneFlag = true;
      sock.destroy();
      resolve({ ok, port: 3009, latencyMs: Date.now() - t0, error });
    };
    sock.setTimeout(1500);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false, 'timeout'));
    sock.once('error', (e) => finish(false, e.code || e.message));
  });
  return { consoleOnly: false, at: Date.now(), execPool, signServer };
}

async function clearLocalDeadLetters() {
  if (clusterManager.isConsoleOnly) return { removed: 0 };
  const deadDir = path.join(PROJECT_ROOT, 'doubao_output', '.gen', 'queue', '_dead');
  let removed = 0;
  try {
    const entries = await fsp.readdir(deadDir);
    for (const name of entries) {
      const full = path.join(deadDir, name);
      try {
        await fsp.unlink(full);
        removed += 1;
      } catch { /* ignore */ }
    }
  } catch { /* 目录不存在则视为 0 */ }
  return { removed };
}

clusterManager.setLocalServiceProbe(() => probeLocalWorkerServices());
clusterManager.onLeaderChange((isLeader) => {
  if (isLeader) clusterScheduler.triggerNow();
});

app.use('/v1', createNewApiRouter({
  videoTasks,
  videoGenerator,
  getApiKey: () => GLOBAL_NEWAPI_KEY,
}));

app.get('/api/newapi/info', asyncRoute(async (_req, res) => {
  if (!GLOBAL_NEWAPI_KEY) await syncGlobalClusterSettings();
  res.json({
    ok: true,
    apiKey: GLOBAL_NEWAPI_KEY,
    clusterSynced: true,
    models: ['seedance_v2.0'],
  });
}));

const douyinBindManager = new DouyinBindManager({
  projectRoot: PROJECT_ROOT,
  runtimeDir: RUNTIME_DIR,
  accountStore,
  accountInspector,
  log: (...args) => console.log('[抖音绑定]', ...args),
});

// 跨机定向指令处理器：收到来自其他节点控制台的操作指令时，在本机用本机 IP 安全执行
clusterManager.setCommandHandler(async (cmd) => {
  if (cmd.action === 'cancel_video_task') {
    const tid = cmd.payload?.taskId || cmd.accountId;
    if (tid) videoGenerator.cancel(tid);
    return { canceled: true, taskId: tid };
  }
  if (cmd.action === 'test_proxy_pool') {
    return proxyPool.testPoolById(cmd.payload?.poolId);
  }
  if (cmd.action === 'clear_dead') {
    return clearLocalDeadLetters();
  }
  if (cmd.action === 'run_cleanup') {
    return healthTracker.runCleanupOnce({ forceDbClean: false });
  }
  const acc = (accountStore.accounts || []).find((a) => String(a.id) === String(cmd.accountId));
  if (!acc) throw new Error(`本机未找到账号 ${cmd.accountId}`);
  if (cmd.action === 'inspect') {
    const profile = await accountInspector.inspectAccount(acc);
    return { profile };
  }
  if (cmd.action === 'nurture') {
    throw new Error('纯画布零对话模式下已禁用对话闲聊操作');
  }
  if (cmd.action === 'watermark') {
    return accountStore.setupWatermark(acc.id, { check: Boolean(cmd.payload?.check) });
  }
  if (cmd.action === 'keepalive') {
    const logs = [];
    const res = await accountStore.keepalive(acc.id, { log: (line) => logs.push(line) });
    return { ...res, logs };
  }
  if (cmd.action === 'harvest_device') {
    return accountStore.harvestDeviceVerify(acc.id);
  }
  if (cmd.action === 'douyin_bind_start') {
    return douyinBindManager.startBind(acc, {
      autoUnbindSec: cmd.payload?.autoUnbindSec,
      timeoutSec: cmd.payload?.timeoutSec,
    });
  }
  if (cmd.action === 'douyin_bind_status') {
    return douyinBindManager.getStatus(cmd.payload?.jobId);
  }
  if (cmd.action === 'douyin_bind_control') {
    return douyinBindManager.control(cmd.payload?.jobId, cmd.payload?.action);
  }
  if (cmd.action === 'douyin_unbind') {
    return douyinBindManager.unbindAccount(acc, {
      timeoutSec: cmd.payload?.timeoutSec,
    });
  }
  if (cmd.action === 'douyin_check_status') {
    const profile = await accountInspector.checkDouyinStatus(acc);
    return { profile };
  }
  throw new Error(`不支持的跨机指令：${cmd.action}`);
});

/** 跨机行为路由辅助：绑定在远端机器的账号绝不从本机 IP 发包，统一通过 dl_node_commands 下发目标机器执行。 */
async function executeOnBoundNode(acc, action, payload, localFn) {
  if (!acc) throw new Error('账号不存在');
  if (clusterManager.config.strictNodeBinding) {
    if (!acc.boundNodeId) {
      throw new Error(`账号「${acc.name || acc.id}」尚未绑定任何云服务器，已拦截本机直接请求`);
    }
    if (String(acc.boundNodeId) !== String(clusterManager.nodeId)) {
      return clusterManager.dispatchRemoteCommand({
        targetNodeId: acc.boundNodeId,
        accountId: acc.id,
        action,
        payload,
      });
    }
    if (clusterManager.isConsoleOnly || !clusterManager.isEnabled()) {
      throw new Error(`节点「${clusterManager.nodeName}」未启用或为纯管理端，已拦截本机请求`);
    }
  }
  return localFn(acc);
}

// 15s 心跳全局设置热同步：确保任意节点修改视频管线参数、养号开关、全局 New API 密钥或保活暂停后，全集群所有机器 15 秒内内存同步生效
clusterManager.setSettingsSyncHandler(async () => {
  await Promise.all([
    videoSettings.load().catch(() => {}),
    accountNurture.reloadConfig().catch(() => {}),
    syncGlobalClusterSettings().catch(() => {}),
  ]);
});

// 初始化集群、画像、养号与防膨胀清理
clusterManager.init()
  .then(async () => {
    // 首次认领历史未绑定账号后，把 DB 里的 boundNodeId/boundNodeName 同步回内存
    if ((accountStore.accounts || []).some((a) => !a.boundNodeId)) {
      await accountStore.load().catch(() => {});
    }
    const isVideoPeakBusy = () => videoGenerator.running.size >= 2;
    await accountInspector.init().catch(() => {});
    accountInspector.setClusterManager(clusterManager);
    accountInspector.startDailySweep({ accountStore, clusterManager, isVideoBusy: isVideoPeakBusy });
    accountInspector.startMembershipSync({ accountStore, clusterManager, isVideoBusy: isVideoPeakBusy });
    // 周期性由“绑定节点自身”认领新分配到本机但尚未去水印的账号（遵守新号 2 小时静默期：满 95 分钟后低频错峰执行，且视频并发高峰自动让路）
    const wmPickupTimer = setInterval(() => {
      if (!clusterManager.isEnabled() || isVideoPeakBusy()) return;
      accountStore.setupWatermarkAll({ onlyPending: true, minAgeMs: 95 * 60_000 }).catch(() => {});
    }, 10 * 60 * 1000);
    if (typeof wmPickupTimer.unref === 'function') wmPickupTimer.unref();

    // 低频串行按需补采缺失 s_v_web_id（每 5 分钟至多处理 1 个本机绑定号，带单号 30 分钟冷却轮转，彻底根除队头阻塞）：
    //   - 严格遵守新号/重登号 2 小时静默期（满 95 分钟后才允许直连补采）；
    //   - 视频并发高峰或本机正在执行清单接码 Chrome 时自动让路，避免挤占 2C2G 内存与浏览器槽位。
    let svidBackfillBusy = false;
    const svidAttemptAt = new Map(); // accId -> timestamp
    const SVID_RETRY_COOLDOWN_MS = 30 * 60_000;
    const svidBackfillTimer = setInterval(async () => {
      if (svidBackfillBusy || !clusterManager.isEnabled()) return;
      if (isVideoPeakBusy() || smsListEngine.isRunning()) return;
      const now = Date.now();
      const candidates = (accountStore.accounts || []).filter((a) => {
        if (!a || a.invalid || a.disabled || !a.cookies?.sessionid) return false;
        if (!clusterManager.isAccountOwnedBySelf(a)) return false;
        if (videoGenerator.isAccountBusy(a.id)) return false;
        const svid = String(a.cookies?.s_v_web_id || '').trim();
        if (svid && !/^verify_\d+$/.test(svid)) return false;
        if (accountNurture.isWarmingUp && accountNurture.isWarmingUp(a, now)) {
          const wInfo = accountNurture.getWarmupInfo(a, now);
          if (wInfo.remainingMin > 25) return false;
        }
        const refTs = Math.max(Number(a.createdAt || 0), Number(a.lastLoginAt || 0));
        if (refTs > 0 && (now - refTs) < 95 * 60_000) return false;
        const lastTry = svidAttemptAt.get(String(a.id)) || 0;
        if (lastTry > 0 && (now - lastTry) < SVID_RETRY_COOLDOWN_MS) return false;
        return true;
      });
      if (!candidates.length) return;
      // 轮转优先挑选最久未尝试过的账号，杜绝单个疑难号阻塞同节点其余缺证账号
      candidates.sort((a, b) => (svidAttemptAt.get(String(a.id)) || 0) - (svidAttemptAt.get(String(b.id)) || 0));
      const target = candidates[0];

      svidBackfillBusy = true;
      svidAttemptAt.set(String(target.id), now);
      try {
        const res = await accountStore.harvestDeviceVerify(target.id, {
          force: false,
          reason: '缺失s_v_web_id安全补采',
        }).catch(() => null);
        if (res && res.ok) {
          svidAttemptAt.delete(String(target.id));
          const prevSt = accountNurture.state?.[target.id] || {};
          const nextSt = { ...prevSt, svidResignNeeded: false, svidResignReason: '', lastSvidRefreshAt: Date.now() };
          accountNurture.state[target.id] = nextSt;
          if (db && typeof db.upsertAccountRuntimeField === 'function') {
            await db.upsertAccountRuntimeField(target.id, 'nurture', nextSt).catch(() => {});
          }
        }
      } finally {
        svidBackfillBusy = false;
      }
    }, 5 * 60 * 1000);
    if (typeof svidBackfillTimer.unref === 'function') svidBackfillTimer.unref();

    // 每 30 分钟兜底清理超过 15 分钟未改动且不在活跃共享池中的孤儿 Chrome Profile 临时目录（含 .doubao-profile-*）
    const reapOrphanProfiles = async () => {
      try {
        const isActiveFn = browserTransportMod.isProfileActive || (() => false);
        const cutoff = Date.now() - 15 * 60 * 1000;
        let removed = 0;
        const root = accountStore.profilesRoot;
        if (root) {
          const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
          for (const ent of entries) {
            if (!ent.isDirectory()) continue;
            const full = path.join(root, ent.name);
            if (full === accountStore.defaultProfileDir || isActiveFn(full)) continue;
            const st = await fs.promises.stat(full).catch(() => null);
            if (!st || st.mtimeMs > cutoff) continue;
            await fs.promises.rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 }).then(() => { removed += 1; }).catch(() => {});
          }
        }
        const projEntries = await fs.promises.readdir(PROJECT_ROOT, { withFileTypes: true }).catch(() => []);
        for (const ent of projEntries) {
          if (!ent.isDirectory() || !ent.name.startsWith('.doubao-profile-')) continue;
          const full = path.join(PROJECT_ROOT, ent.name);
          if (isActiveFn(full)) continue;
          const st = await fs.promises.stat(full).catch(() => null);
          if (!st || st.mtimeMs > cutoff) continue;
          await fs.promises.rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 }).then(() => { removed += 1; }).catch(() => {});
        }
        if (removed > 0) console.log(`[磁盘回收] 已清理 ${removed} 个孤儿 Chrome Profile 目录`);
      } catch { /* ignore */ }
    };
    const profileReapInit = setTimeout(reapOrphanProfiles, 60 * 1000);
    if (typeof profileReapInit.unref === 'function') profileReapInit.unref();
    const profileReapTimer = setInterval(reapOrphanProfiles, 30 * 60 * 1000);
    if (typeof profileReapTimer.unref === 'function') profileReapTimer.unref();
    await accountNurture.init().catch(() => {});
    accountNurture.start();
    clusterScheduler.start();
    if (!clusterManager.isConsoleOnly) {
      smsListEngine.startWorker();
    }
    healthTracker.startDailyCleanup({
      clusterManager,
      genTmpDir: path.join(PROJECT_ROOT, 'doubao_output', '.gen'),
      riskDebugDir: path.join(PROJECT_ROOT, 'doubao-web-mcp', 'risk-debug'),
      outputDir: path.join(PROJECT_ROOT, 'doubao_output'),
      runtimeDir: RUNTIME_DIR,
      getActiveAccountIds: () => new Set((accountStore.accounts || []).map((a) => String(a.id))),
    });
  })
  .catch((err) => console.error('[集群] 初始化失败：', err.message));

// 常驻自动编排：2s 极速轮询本机已分配任务，管线内部的 running Map 去重；大幅缩短 queued 领单延迟。
const AUTO_DRIVE_TICK_MS = 2000;
async function drivePendingVideoTasks() {
  try {
    const tasks = await videoTasks.listDrivable({
      nodeId: clusterManager.nodeId,
      isLeader: clusterManager.isLeader,
      limit: 100,
    });
    let n = 0;
    const now = Date.now();
    for (const t of tasks) {
      // 待分配任务交由 Leader 统一调度器分配，自动编排轮询绝不抢跑
      if (t.status === 'unassigned' || t.stage === 'unassigned') continue;
      // 集群隔离：已分配给其他机器的任务本机不碰；未标节点的遗留 waiting/queued 任务在集群模式下退回待分配由调度器正规派单
      if (t.assignedNodeId && String(t.assignedNodeId) !== String(clusterManager.nodeId)) continue;
      if (!t.assignedNodeId) {
        if (clusterManager.config.enabled) {
          if (clusterManager.isLeader && (!t.nextRetryAt || t.nextRetryAt <= now)) {
            await videoTasks.returnToUnassigned(t.id, {
              reason: '未绑定执行节点的遗留待调度任务，自动转入集群统一派单',
            }).catch(() => {});
            clusterScheduler.triggerNow();
          }
          continue;
        }
        if (!clusterManager.isLeader) continue;
      }
      const waiting = t.status === 'waiting' || t.stage === 'waiting';
      if (waiting) {
        if (t.nextRetryAt && t.nextRetryAt > now) continue;
        videoGenerator.maybeDrive(videoTasks, t);
        n += 1;
        continue;
      }
      if (['queued', 'running'].includes(t.status)
          && ['queued', 'script', 'prepare', 'generating'].includes(t.stage)) {
        videoGenerator.maybeDrive(videoTasks, t);
        n += 1;
      }
    }
    return n;
  } catch (e) {
    console.error(`[video-gen] 自动编排轮询失败：${e.message}`);
    return 0;
  }
}

// ---------------- 多渠道批量接码执行器 ----------------

const smsChannelRegistry = new SmsChannelRegistry({
  db,
  projectRoot: PROJECT_ROOT,
});

const smsBatchEngine = new SmsBatchEngine({
  db,
  projectRoot: PROJECT_ROOT,
  cookieDir: COOKIE_DIR,
  channelRegistry: smsChannelRegistry,
  accountStore,
  clusterManager,
  proxyPool,
  deviceProfileStore,
  logger: (line) => console.log(line),
});

const smsListEngine = new SmsListEngine({
  db,
  accountStore,
  proxyPool,
  clusterManager,
  deviceProfileStore,
  cookieDir: COOKIE_DIR,
  profilesRoot: path.join(PROJECT_ROOT, '.doubao-browser-profiles'),
  logger: (line) => console.log(`[sms-list] ${line}`),
});

// ---------------- 扫码登录（复用浏览器签名通道） ----------------

async function saveAccountFromLogin({ user, cookies, cookieFile = DEFAULT_COOKIE_FILE, loginMethod = '' }) {
  // 落盘到指定 Cookie 文件 + 登记账号（短信 / 扫码 / 飞书扫码共用）
  const file = resolveCookieFile(cookieFile);
  await fsp.writeFile(file, `${JSON.stringify(cookies, null, 2)}\n`, 'utf8');
  console.log(`[account] Cookie 已保存：${file}`);
  return accountStore.upsertFromLogin(user, cookies, path.basename(file), { loginMethod });
}

const qrLogin = new QrLoginManager({
  profileDir: BROWSER_PROFILE,
  cookieDir: COOKIE_DIR,
  logger: (line) => console.log(`[qr] ${line.replace(/^\[(扫码|浏览器)\] /, '')}`),
  onAccount: saveAccountFromLogin,
});

/** 网页 CK 代扫码：用已登录账号的 CK 确认二维码（代替手机 App）。 */
const webCkScanner = new WebCkScanner({
  profileRoot: LOGIN_PROFILE_ROOT,
  logger: (line) => console.log(line.replace(/^\[CK扫\] /, '[qr][CK扫] ')),
});

/** 飞书扫豆包码：授权换豆包会话，复用同一套落盘/登记逻辑。 */
const feishuQrLogin = new FeishuQrLogin({
  profileDir: BROWSER_PROFILE,
  cookieDir: COOKIE_DIR,
  logger: (line) => console.log(`[飞书扫码] ${line.replace(/^\[飞书扫码\] /, '')}`),
  onAccount: saveAccountFromLogin,
});

/** 飞书账号批量授权豆包：低并发串行，跳过已绑定，失败记录继续。 */
const feishuDoubaoBatch = new FeishuDoubaoBatch({
  getFeishuSessions: () => feishuStore.list(),
  getBindingMap: async () => {
    const map = new Map();
    for (const b of await db.listBindings()) map.set(String(b.feishuUserId), b.doubaoUserId);
    return map;
  },
  runOne: async (f) => {
    const profileKey = String(f.userId || '').replace(/[^\w-]/g, '') || crypto.randomBytes(6).toString('hex');
    const profileDir = path.join(PROJECT_ROOT, '.doubao-profile-' + profileKey);
    const cookieFile = `doubao_bind_${String(f.userId || '').slice(-8)}.json`;
    resolveCookieFile(cookieFile);
    // 注：不强制完整 Cookie 罐 —— batch-runner 传 sessionKey + 空 jar 一样能授权成功
    // （autoScan 用 suiteSessionKey 兜底补 session/session_list，已有 177 个绑定实证）
    if (qrLogin.state && ['confirmed', 'failed', 'expired', 'refused'].includes(qrLogin.state.status)) {
      qrLogin.reset();
    }
    const qr = await qrLogin.start({ cookieFile, profileDir });
    const data = await feishuQrLogin.autoScan({
      token: qr.token,
      sessionKey: f.suiteSessionKey,
      cookies: f.cookies || null,
      cookieFile,
      profileDir,
    });
    const recordPhone = normalizePhone(f.phone || '');
    await loginRecords
      .record({
        phone: recordPhone,
        platform: 'doubao',
        userId: data.user.userId,
        name: data.user.name,
        avatar: data.user.avatar,
        loginMethod: 'feishu_auto_doubao',
        cookieFile,
        cookieCount: data.cookieCount,
      })
      .catch(() => {});
    await db
      .upsertBinding({
        feishuUserId: f.userId,
        doubaoUserId: data.user.userId,
        phone: recordPhone,
        source: 'auto_scan',
      })
      .catch(() => {});
    qrLogin.markConfirmed(data.user);
    return data;
  },
  logger: (line) => console.log(line),
});

app.get(
  '/api/accounts',
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, accounts: accountStore.list() });
  }),
);

// 豆包手机验证码登录（sms_login_native.js）成功后自动登记入库
app.post(
  '/api/accounts/register-sms',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯管理控制台或未启用，禁止在本机直接注册入池' });
    }
    const { phone, user, cookies, cookieFile } = req.body || {};
    if (!user || !cookies) return res.status(400).json({ ok: false, error: '缺少 user 或 cookies' });
    const meta = {
      loginMethod: 'doubao_sms',
      phone: normalizePhone(phone || user.mobile || ''),
      source: 'sms',
    };
    const fileName = cookieFile || `doubao_sms_${meta.phone || Date.now()}.json`;
    const id = await accountStore.upsertFromLogin(user, cookies, fileName, meta);
    res.json({ ok: true, id });
  }),
);

function isAccountInSilentWarmup95m(acc, now = Date.now()) {
  if (!acc) return false;
  if (accountNurture?.isWarmingUp?.(acc, now)) {
    const info = accountNurture.getWarmupInfo(acc, now);
    if (info && Number(info.remainingMin) > 25) return true;
  }
  const refTs = Math.max(Number(acc.createdAt || 0), Number(acc.lastLoginAt || 0));
  return Boolean(refTs > 0 && (now - refTs) < 95 * 60_000);
}

// 设备验证采集：豆包 /chat/completion 风控要求 cookie 带 s_v_web_id（与 fp 一致）
// 严格遵守“账号绑定到哪台机器，采集请求就由哪台机器发起”
app.post(
  '/api/accounts/harvest-device',
  asyncRoute(async (req, res) => {
    const { id, all = false } = req.body || {};
    if (all) {
      return res.status(410).json({ ok: false, error: '全量设备采集接口已停用（后台定时器会在新号入库满 95 分钟后自动低频补齐）' });
    }
    if (!id) return res.status(400).json({ ok: false, error: '缺少账号 id' });
    const acc = (accountStore.accounts || []).find((a) => String(a.id) === String(id));
    if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
    if (isAccountInSilentWarmup95m(acc)) {
      return res.status(400).json({ ok: false, error: '该账号正处于入池/重登 95 分钟静默保护期内，请等待静默期结束后自动补采' });
    }
    const result = await executeOnBoundNode(acc, 'harvest_device', {}, () =>
      accountStore.harvestDeviceVerify(acc.id),
    );
    return res.json({ ok: Boolean(result.ok), ...result });
  }),
);

// 去水印 / 合规承诺：仅支持单号且遵守 95 分钟新号静默保护，全量批量接口已下线
app.post(
  '/api/watermark/apply',
  asyncRoute(async (req, res) => {
    const { id, all = false, check = false } = req.body || {};
    if (all) {
      return res.status(410).json({ ok: false, error: '全量去水印接口已下线（纯画布出片自带无水印直链，后台定时器会自动低频补齐）' });
    }
    if (!id) return res.status(400).json({ ok: false, error: '缺少账号 id' });
    const acc = (accountStore.accounts || []).find((a) => String(a.id) === String(id));
    if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
    if (isAccountInSilentWarmup95m(acc)) {
      return res.status(400).json({ ok: false, error: '该账号正处于入池/重登 95 分钟静默保护期内，暂不发起机房设置请求' });
    }
    const result = await executeOnBoundNode(acc, 'watermark', { check }, () => accountStore.setupWatermark(id, { check }));
    return res.json({ ok: true, bizOk: result.ok, status: result.status, error: result.error, detail: result.detail, id: result.id || acc.id });
  }),
);

app.post(
  '/api/watermark/check-all',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({ ok: false, error: '全量去水印检测接口已下线，避免同 IP 突发批量请求' });
  }),
);

// 登录会话记录：按手机号 → 平台 → 账号 → 登录方式归类
app.get(
  '/api/login-records',
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, ...loginRecords.grouped() });
  }),
);


app.post(
  '/api/accounts/keepalive',
  asyncRoute(async (req, res) => {
    const { id } = req.body || {};
    const acc = (accountStore.accounts || []).find((a) => String(a.id) === String(id));
    if (!acc) throw new LoginError(`账号不存在：${id}`, 'NO_ACCOUNT');
    if (isAccountInSilentWarmup95m(acc)) {
      return res.status(400).json({ ok: false, error: '该账号正处于入池/重登 95 分钟静默保护期内，无需也禁止立即发起机房保活探活' });
    }
    const logs = [];
    res.locals.logs = logs;
    const result = await executeOnBoundNode(acc, 'keepalive', {}, () =>
      accountStore.keepalive(id, {
        log: (line) => {
          logs.push(line);
          console.log(`[accounts] ${line}`);
        },
      }),
    );
    res.json({ ok: true, ...result, logs: result.logs || logs });
  }),
);

app.post(
  '/api/accounts/delete',
  asyncRoute(async (req, res) => {
    const { id } = req.body || {};
    const removed = await accountStore.remove(id);
    if (!removed) throw new LoginError(`账号不存在：${id}`, 'NO_ACCOUNT');
    res.json({ ok: true, accounts: accountStore.list() });
  }),
);

app.get(
  '/api/session/status',
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, ...(await keeper.status()) });
  }),
);

app.post(
  '/api/session/refresh',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({ ok: false, error: '单机旧版会话刷新接口已停用，由各归属云服务器自动维护会话续期' });
  }),
);

async function finishLogin(client, user, extra, logs) {
  const described = describeUser(user);
  // 限制校验：同一手机号最多 1 个豆包账号（超出直接拒绝，Cookie 不落盘）
  const phone = normalizePhone(extra.phone);
  loginRecords.ensureAllowed({
    phone,
    platform: 'doubao',
    userId: described.userId,
    candidateName: described.name,
  });

  client.log('[步骤] 正在保存 Cookie');
  const file = resolveCookieFile(extra.cookieFile);
  const saved = await client.saveCookies(file);
  const cookies = client.cookies.toJSON();
  logs.push(`[成功] Cookie 已保存：${saved}`);
  // 登录成功即登记进账号列表（幂等：同 userId 更新不重复建）
  if (phone) deviceProfileStore.pushPhoneToDb(phone).catch(() => {});
  const accountId = await accountStore
    .upsertFromLogin(described, cookies, path.basename(saved), { phone, loginMethod: 'doubao_sms' })
    .catch((err) => {
      logs.push(`[信息] 账号登记失败：${err.message}`);
      return '';
    });
  // 保留登录会话记录（按手机号 / 平台 / 账号 / 登录方式归类）
  await loginRecords
    .record({
      phone,
      platform: 'doubao',
      userId: described.userId,
      name: described.name,
      loginMethod: 'doubao_sms',
      cookieFile: path.basename(saved),
      cookieCount: Object.keys(cookies).length,
    })
    .catch((err) => logs.push(`[信息] 会话记录写入失败：${err.message}`));
  await client.close();
  return {
    ok: true,
    status: 'success',
    logs,
    user: described,
    cookies,
    cookieCount: Object.keys(cookies).length,
    cookieFile: saved,
    cookieFileName: path.basename(saved),
    cookieDownloadUrl: '/api/cookies/download',
    accountId,
    ...extra.extra,
  };
}

// ---------------- 接口 ----------------

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'doubao-login-api',
    node: process.version,
    transport: TRANSPORT,
    ts: commonTs(),
    cookieDir: COOKIE_DIR,
    browserSlots: require('./browser-transport').browserSlotStats(),
  });
});

// 便于核对签名/编码与抓包是否一致
app.get('/api/debug/crypto', (req, res) => {
  const apiPath = String(req.query.path || '/passport/web/sms_login/');
  const ts = String(req.query.ts || commonTs());
  res.json({
    ok: true,
    ts,
    aidSign: makeAidSign(apiPath, ts),
    mixSample: mixEncode('+86 13800138000'),
  });
});

app.post(
  '/api/send-code',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({
        ok: false,
        error: '当前节点为纯管理控制台或未启用，已禁止在本机直连登录豆包（请前往「批量接码 → 清单接码 5 槽并行」选择目标云服务器导入）',
      });
    }
    const { phone, smsType = '24', proxy = '', timeout = 20 } = req.body || {};
    const logs = [];
    res.locals.logs = logs;
    const client = await makeClient({ proxy, timeout, phone });
    client.setLogger((line) => logs.push(line));
    let keepAlive = false;
    try {
      await client.initSession();
      const info = await client.sendCode(phone, String(smsType));
      const retryTime = Number(info.retry_time || info.retry_after || 0) || null;
      logs.push(`[成功] 验证码已发送${retryTime ? `，${retryTime} 秒后可重发` : ''}`);
      // 保留会话：登录时复用同一 Cookie/csrf/设备，避免被判定为换客户端
      const sessionId = createSession(client, phone, null, 'sms');
      const sentAt = Date.now();
      const s = sessions.get(sessionId);
      if (s) s.sentAt = sentAt;
      keepAlive = true;
      logs.push('[步骤] 已保留本次会话，登录时复用');
      res.json({
        ok: true,
        status: 'sent',
        logs,
        sessionId,
        sentAt,
        retryTime,
        remaining: info.remaining || null,
      });
    } finally {
      if (!keepAlive) await client.close();
    }
  }),
);

app.post(
  '/api/login',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({
        ok: false,
        error: '当前节点为纯管理控制台或未启用，已禁止在本机直连登录豆包（请使用「批量接码 → 清单接码 5 槽并行」选择目标云服务器导入）',
      });
    }
    const {
      phone,
      code,
      auto = false,
      since = 0,
      timeoutMs,
      accountIndex = null,
      sendFirst = false,
      smsType = '24',
      proxy = '',
      timeout = 20,
      cookieFile = DEFAULT_COOKIE_FILE,
      sessionId: incomingSession = '',
    } = req.body || {};

    const logs = [];
    res.locals.logs = logs;
    const targetFile = resolveCookieFile(cookieFile);

    // 自动接码：从接码平台轮询匹配的验证码（豆包/飞书短信）
    let usedCode = code;
    if (auto || !usedCode) {
      smsReceiver.setLogger((line) => logs.push(line));
      logs.push('[接码] 自动接码模式：等待豆包验证码短信');
      const hit = await smsReceiver.waitForCode({
        phone,
        since: Number(since) || 0,
        brand: '豆包|飞书|lark|feishu',
        timeoutMs: Number(timeoutMs) || 90_000,
        intervalMs: 2000,
      });
      usedCode = hit.code;
      const humanDelayMs = 1500 + Math.floor(Math.random() * 2000);
      logs.push(`[接码] 自动获取到验证码 ${usedCode}（来源 ${hit.simnum || '?'}），拟人停顿 ${(humanDelayMs / 1000).toFixed(1)}s 后提交`);
      await new Promise((r) => setTimeout(r, humanDelayMs));
    }

    let client = null;
    let sessionReady = false;

    // 优先复用「发送验证码」时的会话，保持 Cookie / csrf / 设备一致
    if (incomingSession) {
      const saved = sessions.get(String(incomingSession));
      const tail = (value) => String(value || '').replace(/\D/g, '').slice(-11);
      if (saved && saved.type === 'sms' && tail(saved.phone) === tail(phone)) {
        sessions.delete(saved.id);
        client = saved.client;
        sessionReady = true;
        logs.push('[步骤] 复用发送验证码时的会话（Cookie / csrf 一致）');
      } else if (saved && saved.type === 'sms') {
        logs.push('[信息] 手机号与发码会话不一致，改用新会话');
        sessions.delete(saved.id);
        saved.client.close().catch(() => {});
      } else {
        logs.push('[信息] 发码会话已过期，改用新会话继续');
      }
    }
    if (!client) client = await makeClient({ proxy, timeout, phone });
    client.setLogger((line) => logs.push(line));

    const attempt = () =>
      client.login(phone, usedCode, {
        accountIndex:
          accountIndex === null || accountIndex === undefined || accountIndex === ''
            ? null
            : Number(accountIndex),
        sendFirst: Boolean(sendFirst),
        smsType: String(smsType),
        sessionReady,
      });

    let outcome;
    try {
      outcome = await attempt();
    } catch (err) {
      if (err.code !== 'RISK_CONTROL' || TRANSPORT === 'browser') {
        await client.close();
        throw err;
      }
      // 直连模式下 2156 提示「重启客户端」：换一个全新会话再试一次
      logs.push('[信息] 命中风控（2156），已重建全新会话并重试一次');
      await client.close();
      client = await makeClient({ proxy, timeout, phone });
      client.setLogger((line) => logs.push(line));
      sessionReady = false;
      try {
        outcome = await attempt();
      } catch (retryErr) {
        await client.close();
        throw retryErr;
      }
    }

    if (outcome.status === 'need_account') {
      const sessionId = createSession(client, phone, outcome.checkResult, 'account');
      logs.push('[信息] 等待选择要登录的账号');
      res.json({
        ok: true,
        status: 'need_account',
        sessionId,
        logs,
        accounts: outcome.accounts.map(describeAccount),
        cookieFileHint: targetFile,
      });
      return;
    }

    res.json(
      await finishLogin(
        client,
        outcome.user,
        { cookieFile, phone, extra: { selectedIndex: outcome.selectedIndex } },
        logs,
      ),
    );
  }),
);

app.post(
  '/api/login/select',
  asyncRoute(async (req, res) => {
    const { sessionId, index, cookieFile = DEFAULT_COOKIE_FILE } = req.body || {};
    resolveCookieFile(cookieFile);
    const session = takeSession(sessionId, 'account');
    const logs = [];
    res.locals.logs = logs;
    session.client.setLogger((line) => logs.push(line));
    try {
      const accounts = session.checkResult.sub_account || [];
      const idx = Number(index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= accounts.length) {
        throw new LoginError(`账号序号超出范围，可选 0 ~ ${accounts.length - 1}`, 'BAD_INDEX');
      }
      const chosen = await session.client.selectAccount(
        session.phone,
        session.checkResult,
        accounts[idx],
      );
      logs.push(`[成功] 已选择账号：[${idx}] ${describeAccount(accounts[idx], idx).name}`);
      res.json(
        await finishLogin(
          session.client,
          chosen.user,
          { cookieFile, phone: session.phone, extra: { selectedIndex: idx } },
          logs,
        ),
      );
    } catch (err) {
      await session.client.close();
      throw err;
    }
  }),
);

app.post('/api/login/cancel', (req, res) => {
  const id = String((req.body && req.body.sessionId) || '');
  const item = sessions.get(id);
  if (item) {
    item.client.close().catch(() => {});
    sessions.delete(id);
  }
  res.json({ ok: true });
});

// ---------------- 扫码登录接口 ----------------

app.post(
  '/api/qr/start',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯管理控制台或未启用，已禁止在本机直连发起扫码登录' });
    }
    const logs = [];
    res.locals.logs = logs;
    const { cookieFile = DEFAULT_COOKIE_FILE } = req.body || {};
    resolveCookieFile(cookieFile);
    const state = await qrLogin.start({ cookieFile });
    res.json({
      ok: true,
      status: 'ready',
      image: state.image,
      expireAt: state.expireAt,
      reused: state.reused,
    });
  }),
);

app.get(
  '/api/qr/poll',
  asyncRoute(async (_req, res) => {
    const result = await qrLogin.poll();
    res.json({ ok: true, ...result });
  }),
);

app.post('/api/qr/cancel', (_req, res) => {
  qrLogin.reset();
  res.json({ ok: true });
});

// ---------------- 网页 CK 代扫码（全自动：指定账号的 CK 确认二维码） ----------------

app.post(
  '/api/qr/scan-by-ck',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({ ok: false, error: '本地 CK 代扫功能已下线，防止跨节点 IP 混用' });
  }),
);

// ---------------- 飞书会话自动扫豆包码（全自动，无需手机扫码） ----------------

app.post(
  '/api/qr/auto-scan',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯控制台或未启用，已禁止在本机执行自动扫码入库' });
    }
    const logs = [];
    res.locals.logs = logs;
    const {
      cookieFile = DEFAULT_COOKIE_FILE,
      sessionKey = '',
      phone = '',
      profileKey: explicitProfileKey = '',
      skipLimit = false,
    } = req.body || {};
    resolveCookieFile(cookieFile);

    // 浏览器 profile 隔离：豆包 SSO 会复用浏览器里已登录的会话，必须按账号隔离才能拿到各自的新会话。
    // 默认按手机号隔离；批量模式可显式传 profileKey（如飞书 userId）实现「一号一 profile」。
    const profileKey = String(explicitProfileKey || '').replace(/[^\w-]/g, '')
      || String(phone || '').replace(/[^\d]/g, '')
      || crypto.randomBytes(6).toString('hex');
    const requestProfile = path.join(PROJECT_ROOT, '.doubao-profile-' + profileKey);

    // 1. 生成（或复用有效期内的）豆包登录二维码，拿到贯穿全链路的 token
    const qr = await qrLogin.start({ cookieFile, profileDir: requestProfile });
    logs.push('[步骤] 豆包二维码已就绪，开始自动扫码…');

    // 2. 飞书会话密钥：优先请求参数，其次取最近一次飞书接码登录保存的会话
    let key = String(sessionKey || '').trim();
    let feishuCookieJar = null;
    if (!key) {
      const sessions = feishuStore.list();
      const latest = [...sessions].reverse().find((s) => s.suiteSessionKey);
      key = latest ? latest.suiteSessionKey : '';
      feishuCookieJar = latest ? latest.cookies || null : null;
    } else {
      const matched = feishuStore.list().find((s) => s.suiteSessionKey === key);
      feishuCookieJar = matched ? matched.cookies || null : null;
    }
    if (!key) {
      throw new LoginError('没有可用的飞书会话密钥，请先完成「飞书接码」登录', 'NO_FEISHU_SESSION');
    }
    // 飞书 web SSO 需要完整 Cookie 罐（swp_csrf_token / QXV0aHpDb250ZXh0 等），
    // 历史账号只保存了 suiteSessionKey，会在这里被明确拦截并给出可操作提示。
    const jarKeys = Object.keys(feishuCookieJar || {});
    if (!jarKeys.some((name) => ['swp_csrf_token', 'QXV0aHpDb250ZXh0', 'passport_web_did'].includes(name))) {
      throw new LoginError(
        '该飞书号只保存了会话密钥，缺少完整登录 Cookie，请重新接码登录该飞书号后再一键登录豆包',
        'FEISHU_COOKIE_MISSING',
      );
    }

    // 3. 飞书会话自动 authorize → code → lark/login 换豆包会话
    const data = await feishuQrLogin.autoScan({
      token: qr.token,
      sessionKey: key,
      cookies: feishuCookieJar,
      cookieFile,
      profileDir: requestProfile,
    });
    logs.push(`[成功] 自动扫码完成：${data.user.name || data.user.userId}，豆包会话已建立`);

    // 4. 限制校验：同一手机号最多 1 个豆包账号（记录归属到飞书登录手机号）
    //    批量模式 skipLimit=true 时跳过限制（目标是每个飞书号各出一个豆包 CK），但仍写记录便于追溯
    const recordPhone = normalizePhone(phone);
    if (!skipLimit) {
      loginRecords.ensureAllowed({
        phone: recordPhone,
        platform: 'doubao',
        userId: data.user.userId,
        candidateName: data.user.name,
      });
    }
    await loginRecords
      .record({
        phone: recordPhone,
        platform: 'doubao',
        userId: data.user.userId,
        name: data.user.name,
        avatar: data.user.avatar,
        loginMethod: 'feishu_auto_doubao',
        cookieFile,
        cookieCount: data.cookieCount,
      })
      .catch((err) => logs.push(`[信息] 会话记录写入失败：${err.message}`));

    // 4.5 自动记录飞书 → 豆包绑定关系（供账号页关联展示）
    try {
      const owner = feishuStore.list().find((s) => s.suiteSessionKey === key);
      if (owner?.userId) {
        await db.upsertBinding({
          feishuUserId: owner.userId,
          doubaoUserId: data.user.userId,
          phone: recordPhone,
          source: 'auto_scan',
        });
      }
    } catch (err) {
      logs.push(`[信息] 绑定关系写入失败：${err.message}`);
    }

    // 5. 同步二维码状态，前端轮询 /api/qr/poll 也能看到 confirmed
    qrLogin.markConfirmed(data.user);

    const file = resolveCookieFile(cookieFile);
    res.json({
      ok: true,
      status: 'confirmed',
      image: qr.image,
      expireAt: qr.expireAt,
      user: data.user,
      cookies: data.cookies,
      cookieCount: data.cookieCount,
      accountId: data.accountId,
      cookieFile: file,
      cookieFileName: path.basename(file),
      cookieDownloadUrl: '/api/cookies/download',
      logs,
    });
  }),
);

// ---------------- 飞书账号批量授权豆包（低并发串行） ----------------

app.post(
  '/api/feishu-batch/start',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({ ok: false, error: '本地批量飞书授权已停用，请使用分布式「清单接码（5 槽并行）」' });
  }),
);

app.get('/api/feishu-batch/status', (_req, res) => {
  res.json({ ok: true, ...feishuDoubaoBatch.status() });
});

app.post('/api/feishu-batch/stop', (_req, res) => {
  res.json({ ok: true, ...feishuDoubaoBatch.stop() });
});

// ---------------- 多渠道批量接码（渠道管理 / 节点容量 / 启动 / 状态 / 停止 / 清空） ----------------

app.get(
  '/api/sms-batch/channels',
  asyncRoute(async (_req, res) => {
    const channels = await smsChannelRegistry.listChannels();
    res.json({ ok: true, channels });
  }),
);

app.put(
  '/api/sms-batch/channels/:id/config',
  asyncRoute(async (req, res) => {
    const result = await smsChannelRegistry.saveConfig(req.params.id, req.body || {});
    res.json({ ok: true, ...result });
  }),
);

app.post(
  '/api/sms-batch/channels/:id/test',
  asyncRoute(async (req, res) => {
    const result = await smsChannelRegistry.testChannel(req.params.id, req.body || null);
    res.json({ ok: true, ...result });
  }),
);

app.get(
  '/api/sms-batch/nodes',
  asyncRoute(async (_req, res) => {
    const nodes = clusterManager ? await clusterManager.listNodesEnriched() : [];
    res.json({ ok: true, nodes });
  }),
);

app.post(
  '/api/sms-batch/start',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({
      ok: false,
      error: '旧版单机内存接码渠道已下线（防止本机登录再跨机绑号导致 IP 漂移），请使用「清单接码（5 槽并行）」由目标云服务器直接认领执行',
    });
  }),
);

app.post(
  '/api/sms-batch/stop',
  asyncRoute(async (_req, res) => {
    const result = await smsBatchEngine.stop();
    const status = await smsBatchEngine.status();
    res.json({ ok: true, ...result, ...status });
  }),
);

app.get(
  '/api/sms-batch/status',
  asyncRoute(async (req, res) => {
    const status = await smsBatchEngine.status({
      channelId: req.query.channelId || '',
      boundNodeId: req.query.boundNodeId || '',
      limit: req.query.limit || 100,
    });
    res.json({ ok: true, ...status });
  }),
);

app.post(
  '/api/sms-batch/clear',
  asyncRoute(async (_req, res) => {
    const result = await smsBatchEngine.clearHistory();
    res.json({ ok: true, ...result });
  }),
);

// ---------------- 多动态代理池队列（全局共享，按 priority 顺延） ----------------

app.get(
  '/api/proxy-pools',
  asyncRoute(async (_req, res) => {
    const pools = await db.listProxyPools();
    const active = pools.filter((p) => p.status === 'active' && p.apiUrl);
    const exhausted = pools.filter((p) => p.status === 'exhausted');
    const totalRemaining = active.reduce((sum, p) => sum + (p.remaining || 0), 0);
    res.json({
      ok: true,
      pools: pools.map((p) => ({ ...p, authPass: p.authPass ? '***' : '' })),
      summary: {
        total: pools.length,
        active: active.length,
        exhausted: exhausted.length,
        totalRemaining,
        allExhausted: active.length === 0,
      },
    });
  }),
);

app.post(
  '/api/proxy-pools',
  asyncRoute(async (req, res) => {
    const body = req.body || {};
    if (!String(body.apiUrl || '').trim()) {
      return res.status(400).json({ ok: false, error: '请填写代理 API 提取链接' });
    }
    const pool = await db.upsertProxyPool({
      id: body.id || undefined,
      name: body.name || '',
      apiUrl: body.apiUrl,
      authUser: body.authUser || '',
      authPass: body.authPass === '***' ? '' : (body.authPass || ''),
      totalQuota: body.totalQuota || 0,
      usedCount: body.usedCount || 0,
      status: body.status || 'active',
      priority: body.priority ?? 100,
    });
    res.json({ ok: true, pool: { ...pool, authPass: pool?.authPass ? '***' : '' } });
  }),
);

app.patch(
  '/api/proxy-pools/:id',
  asyncRoute(async (req, res) => {
    const patch = { ...(req.body || {}) };
    if (patch.authPass === '***' || (patch.authPass === '' && !patch.clearAuthPass)) {
      delete patch.authPass;
    }
    delete patch.clearAuthPass;
    const pool = await db.patchProxyPool(req.params.id, patch);
    if (!pool) return res.status(404).json({ ok: false, error: '未找到该代理池' });
    res.json({ ok: true, pool: { ...pool, authPass: pool.authPass ? '***' : '' } });
  }),
);

app.delete(
  '/api/proxy-pools/:id',
  asyncRoute(async (req, res) => {
    const deleted = await db.deleteProxyPool(req.params.id);
    res.json({ ok: true, deleted });
  }),
);

app.post(
  '/api/proxy-pools/:id/test',
  asyncRoute(async (req, res) => {
    // 若当前在本地纯控制台点击「测活」，强制委托在线已启用的云服务器实测（绝不回退本机家庭宽带戳豆包）
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      const nodes = await clusterManager.listNodesEnriched().catch(() => []);
      const onlineWorkers = nodes.filter((n) => n.online && n.enabled && !n.isConsoleOnly);
      if (!onlineWorkers.length) {
        return res.json({
          ok: true,
          testOk: false,
          exhausted: false,
          error: '当前无在线的云服务器工作节点可执行代理测活（纯管理控制台已禁止回退本机网络探测）',
        });
      }
      let lastErr = '';
      for (const w of onlineWorkers.slice(0, 2)) {
        try {
          const remoteRes = await clusterManager.dispatchRemoteCommand({
            targetNodeId: w.nodeId,
            accountId: '__proxy_test__',
            action: 'test_proxy_pool',
            payload: { poolId: req.params.id },
            waitMs: 22_000,
          });
          return res.json({
            ...(remoteRes || {}),
            ok: true,
            testOk: Boolean(remoteRes?.ok),
            testedFromNode: w.nodeName,
          });
        } catch (e) {
          lastErr = e.message || String(e);
        }
      }
      return res.json({
        ok: true,
        testOk: false,
        exhausted: false,
        error: `委托云工作节点测活超时或异常：${lastErr}`,
      });
    }
    const result = await proxyPool.testPoolById(req.params.id);
    res.json({ ...result, ok: true, testOk: Boolean(result?.ok) });
  }),
);

// ---------------- 清单接码（5 槽并行，分布式本机认领） ----------------

app.get(
  '/api/sms-list/status',
  asyncRoute(async (_req, res) => {
    const st = await smsListEngine.status();
    res.json({ ok: true, ...st });
  }),
);

app.post(
  '/api/sms-list/start',
  asyncRoute(async (req, res) => {
    const { slots = [] } = req.body || {};
    const result = await smsListEngine.startSlots(slots);
    const st = await smsListEngine.status();
    res.json({ ok: true, ...result, ...st });
  }),
);

app.post(
  '/api/sms-list/stop',
  asyncRoute(async (req, res) => {
    const { jobId = '' } = req.body || {};
    const result = await smsListEngine.stopJob(jobId);
    const st = await smsListEngine.status();
    res.json({ ok: true, ...result, ...st });
  }),
);

app.post(
  '/api/sms-list/retry-proxy',
  asyncRoute(async (req, res) => {
    const { jobId = '' } = req.body || {};
    const result = await smsListEngine.retryProxyErrors(jobId);
    const st = await smsListEngine.status();
    res.json({ ok: true, ...result, ...st });
  }),
);

app.post(
  '/api/sms-list/clear',
  asyncRoute(async (req, res) => {
    const { jobId = '' } = req.body || {};
    const curSt = await smsListEngine.status();
    const hasRunning = (curSt.jobs || []).some(
      (j) => (!jobId || j.jobId === jobId) && ['preparing', 'queued', 'running'].includes(j.status),
    );
    if (hasRunning) {
      return res.status(400).json({ ok: false, error: '当前仍有正在运行或排队的接码任务，请等待完成或先停止后再清空记录' });
    }
    await db.deleteSmsListJobs(jobId);
    const st = await smsListEngine.status();
    res.json({ ok: true, ...st });
  }),
);

// ---------------- 视频生成任务（列表 / 阶段流转 / 审核） ----------------

/**
 * 生成阶段出口的去水印钩子：只在 generating → post/review 时触发。
 * 失败默认放行并如实标注；strict=true 时抛业务错误，由 asyncRoute 转 400。
 */
async function maybeDewatermarkOnExit(id, fromStage, toStage, payload = {}) {
  if (fromStage !== 'generating' || !['post', 'review'].includes(toStage)) return null;
  const override = payload.dewatermark && typeof payload.dewatermark === 'object'
    ? payload.dewatermark : {};
  const task = await videoTasks.get(id);
  const input = await videoTasks.dewatermarkInput(id, override);
  if (!input.outputPath) {
    input.outputPath = path.join(PROJECT_ROOT, 'doubao_output', `${task.taskKey}_clean.mp4`);
  }
  const result = await videoDewatermark.run(input);
  await videoTasks.applyDewatermark(id, result);
  return result;
}

const DEWATERMARK_CONTRACT = {
  input: ['vid', 'conversationId', 'account?', 'sourcePath?', 'outputPath?',
          'fallbackApi?', 'keySeed?', 'timeoutMs?', 'strict?'],
  output: ['applied', 'clean', 'channel', 'outputPath', 'sourcePath', 'elapsedMs', 'error'],
  channels: ['get_without_watermark', 'fallback_api+AES', 'original', 'skipped'],
  trigger: 'generating → post / review（含 advance 与 stage 两种流转），或手动 /:id/dewatermark',
  onError: '默认保留原视频并标注 error 后放行；strict=true 时不放行并返回 400',
  note: '输出写入独立 _clean.mp4，不覆盖生成阶段原文件；视频格式与编码保持不变',
};

// ---------------- 视频管线系统设置（页面可配） ----------------

app.get(
  '/api/video-settings',
  asyncRoute(async (_req, res) => {
    await videoSettingsReady;
    res.json({ ok: true, settings: videoSettings.get(), defaults: VideoSettingsDefaults });
  }),
);

app.post(
  '/api/video-settings',
  asyncRoute(async (req, res) => {
    await videoSettingsReady;
    const settings = await videoSettings.update(req.body || {});
    res.json({ ok: true, settings });
  }),
);

// 参考素材管理（图≤2MB / 音视频≤5MB + 浏览器直传 OSS/COS 预签名 + 兜底服务端压缩落盘）
const MATERIALS_DIR = path.resolve(__dirname, '..', '..', 'doubao_output', '.materials');
const MCP_PY = process.env.DOUBAO_PYTHON || (process.platform === 'win32'
  ? path.resolve(__dirname, '..', '..', 'doubao-web-mcp', '.venv', 'Scripts', 'python.exe')
  : 'python3');
const MEDIA_COMPRESS_PY = path.resolve(__dirname, '..', '..', 'doubao-web-mcp', 'media_compress.py');
const OSS_CONFIG_JSON = path.resolve(__dirname, '..', '..', 'doubao-web-mcp', 'oss-config.json');

function loadOssConfig() {
  let cfg = {};
  try {
    if (fs.existsSync(OSS_CONFIG_JSON)) {
      cfg = JSON.parse(fs.readFileSync(OSS_CONFIG_JSON, 'utf8'));
    }
  } catch { /* ignore */ }
  return {
    endpoint: String(process.env.OSS_ENDPOINT || cfg.endpoint || '').replace(/\/+$/, ''),
    region: String(process.env.OSS_REGION || cfg.region || 'cn-nb2'),
    accessKey: String(process.env.OSS_ACCESS_KEY || cfg.access_key || ''),
    secretKey: String(process.env.OSS_SECRET_KEY || cfg.secret_key || ''),
    bucket: String(process.env.OSS_BUCKET || cfg.bucket || ''),
    proxy: String(process.env.OSS_PROXY || cfg.proxy || ''),
  };
}

function presignS3Url(method, cfg, key, expiresSec = 900) {
  const u = new URL(cfg.endpoint);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const encSeg = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const canonicalUri = `/${cfg.bucket}/${key.split('/').map(encSeg).join('/')}`;
  const query = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${cfg.accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(Math.min(604800, Math.max(60, expiresSec)))],
    ['X-Amz-SignedHeaders', 'host'],
  ].sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = query.map(([k, v]) => `${encSeg(k)}=${encSeg(v)}`).join('&');
  const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQuery, `host:${u.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const hashReq = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, hashReq].join('\n');
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const kSign = hmac(hmac(hmac(hmac(`AWS4${cfg.secretKey}`, dateStamp), cfg.region), 's3'), 'aws4_request');
  const sig = crypto.createHmac('sha256', kSign).update(stringToSign).digest('hex');
  return `${cfg.endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

function classifyMaterialExt(name) {
  const ext = path.extname(name).toLowerCase();
  if (/\.(mp4|mov|webm|mkv|avi)$/i.test(ext)) return 'video';
  if (/\.(mp3|wav|m4a|aac|flac|ogg|wma)$/i.test(ext)) return 'audio';
  return 'image';
}

function safeMaterialFilename(rawName) {
  let decoded = String(rawName || 'material.bin');
  try { decoded = decodeURIComponent(decoded); } catch {}
  return path.basename(decoded).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(0, 80) || 'material.bin';
}

function execPython(args, timeoutMs = 180000) {
  const { execFile } = require('node:child_process');
  return new Promise((resolve, reject) => {
    execFile(MCP_PY, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message || '').trim().slice(0, 300)));
      resolve(String(stdout || '').trim());
    });
  });
}

// 预签名直传：浏览器端压缩后直接 PUT 进 OSS/COS，完全不占用服务端带宽与内存
app.post(
  '/api/materials/presign',
  asyncRoute(async (req, res) => {
    const body = req.body || {};
    const safeName = safeMaterialFilename(body.filename || body.name || 'material.bin');
    const type = body.type || classifyMaterialExt(safeName);
    const sha = String(body.sha256 || '').replace(/[^a-f0-9]/gi, '').slice(0, 16) || crypto.randomBytes(8).toString('hex');
    const cfg = loadOssConfig();
    if (!cfg.endpoint || !cfg.bucket || !cfg.accessKey || !cfg.secretKey) {
      return res.json({ ok: true, directUpload: false, reason: 'OSS 未配置' });
    }
    const key = `materials/${sha}_${safeName}`;
    const putUrl = presignS3Url('PUT', cfg, key, 900);
    const getUrl = `${cfg.endpoint}/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
    res.json({ ok: true, directUpload: true, type, name: safeName, key, sha256: sha, putUrl, getUrl });
  }),
);

// 兜底上传：自动调用 media_compress.py 压缩（图≤2MB/音视频≤5MB），优先推送 OSS 供跨节点 2C2G 拉取，失败则留本地
app.post(
  '/api/materials/upload',
  express.raw({ type: '*/*', limit: '200mb' }),
  asyncRoute(async (req, res) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) {
      return res.status(400).json({ ok: false, error: '上传文件为空' });
    }
    const safeName = safeMaterialFilename(req.query.filename || req.headers['x-filename'] || 'material.bin');
    const type = classifyMaterialExt(safeName);
    const rawHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    await fsp.mkdir(MATERIALS_DIR, { recursive: true });
    const rawPath = path.join(MATERIALS_DIR, `${rawHash}_${safeName}`);
    if (!fs.existsSync(rawPath)) {
      await fsp.writeFile(rawPath, buf);
    }

    let finalPath = rawPath;
    let compressed = false;
    let finalSize = buf.length;
    try {
      const outJson = await execPython([MEDIA_COMPRESS_PY, '--kind', type, '--src', rawPath]);
      const parsed = JSON.parse(outJson);
      if (parsed && parsed.ok && parsed.path && fs.existsSync(parsed.path)) {
        finalPath = parsed.path;
        compressed = Boolean(parsed.compressed);
        finalSize = Number(parsed.dstSize) || fs.statSync(finalPath).size;
      }
    } catch { /* fallback raw */ }

    const finalBuf = finalPath === rawPath ? buf : await fsp.readFile(finalPath);
    const finalHash = crypto.createHash('sha256').update(finalBuf).digest('hex').slice(0, 16);
    const dedupName = path.basename(finalPath).replace(/^[a-f0-9]{16}_/, '');
    const storedPath = path.join(MATERIALS_DIR, `${finalHash}_${dedupName}`);
    if (finalPath !== storedPath) {
      if (!fs.existsSync(storedPath)) await fsp.rename(finalPath, storedPath);
      else if (finalPath !== rawPath) await fsp.unlink(finalPath).catch(() => {});
    }
    if (compressed && rawPath !== storedPath) {
      await fsp.unlink(rawPath).catch(() => {});
    }

    // 若已配 OSS，推送一份到 OSS（便于远程 2C2G 节点直接拉取），失败则继续返回本地路径
    let outUrl = storedPath;
    const cfg = loadOssConfig();
    if (cfg.endpoint && cfg.bucket && cfg.accessKey && cfg.secretKey) {
      try {
        const key = `materials/${finalHash}_${dedupName}`;
        const pyUpload = [
          '-c',
          'import asyncio, json, sys; from oss_uploader import load_config, put_file, presigned_get; '
          + 'c=load_config(); st=0; err=""; '
          + '\nfor px in ("", c.get("proxy","")):\n'
          + '  if px is None: continue\n'
          + '  try:\n'
          + '    st,et,err = asyncio.run(put_file(c["endpoint"], c["bucket"], sys.argv[2], sys.argv[1], c["access_key"], c["secret_key"], region=c.get("region","cn-nb2"), proxy=px))\n'
          + '    if st < 300: break\n'
          + '  except Exception as ex: err = str(ex)\n'
          + 'assert 0 < st < 300, err; '
          + 'print(f"{c[\'endpoint\'].rstrip(\'/\')}/{c[\'bucket\']}/{sys.argv[2]}")',
          storedPath,
          key,
        ];
        const ossUrl = await new Promise((resolve, reject) => {
          const { execFile } = require('node:child_process');
          execFile(MCP_PY, pyUpload, { cwd: path.dirname(MEDIA_COMPRESS_PY), windowsHide: true, timeout: 60000 }, (e, out, err) => {
            if (e) return reject(new Error(err || e.message));
            resolve(String(out || '').trim());
          });
        });
        if (/^https?:\/\//i.test(ossUrl)) outUrl = ossUrl;
      } catch { /* keep local storedPath */ }
    }

    if (clusterManager?.config?.enabled && !/^https?:\/\//i.test(String(outUrl || ''))) {
      return res.status(502).json({
        ok: false,
        error: '多机集群模式下参考素材同步至 OSS 对象存储失败，已拦截返回单机磁盘路径（请检查 OSS 配置或网络后重试）',
      });
    }

    res.json({
      ok: true,
      type,
      name: safeName,
      url: outUrl,
      size: finalSize,
      originalSize: buf.length,
      compressed,
      sha256: finalHash,
    });
  }),
);

// 元数据接口：只返回筛选选项 / 阶段定义 / 分页配置 / 去水印契约，不含任何统计汇总。
app.get(
  '/api/video-tasks/meta',
  asyncRoute(async (_req, res) => {
    res.json({
      ok: true,
      ...(await videoTasks.meta()),
      dewatermark: DEWATERMARK_CONTRACT,
    });
  }),
);

// 统计接口（职责单一）：返回任务状态汇总 + 今日 2.0 Fast 池额度（已用/总数/剩余，不含 2.5 专供会员号）。
app.get(
  '/api/video-tasks/stats',
  asyncRoute(async (_req, res) => {
    const now = Date.now();
    const [taskStats, quotaList] = await Promise.all([
      db.videoTaskStats(),
      (async () => {
        if (now - _accountsQuotaCache.at > 5000) {
          const all = accountStore.accounts || [];
          const [ql, blks] = await Promise.all([
            videoQuota.describeMany(all, now).catch(() => []),
            videoQuota.doubaoBlocks(now).catch(() => ({})),
          ]);
          _accountsQuotaCache = {
            at: now,
            quotaById: new Map(ql.map((q) => [String(q.accountId), q])),
            blocks: blks,
          };
        }
        return Array.from(_accountsQuotaCache.quotaById.values());
      })(),
    ]);
    let fastLimit = 0;
    let fastUsed = 0;
    let fastRemaining = 0;
    for (const q of quotaList) {
      if (q.dedicatedTo25) continue;
      fastLimit += Number(q.limit || 0);
      fastUsed += Number(q.used || 0);
      fastRemaining += Number(q.remaining || 0);
    }

    // 实时统计「目前可用账号」与「冷却中账号」（严格对齐调度器准入条件，仅统计启用节点上的有效号）
    const activeAccounts = (accountStore.accounts || []).filter(
      (a) => a && !a.invalid && !a.disabled && a.cookies && a.cookies.sessionid,
    );
    const blocks = _accountsQuotaCache.blocks || {};
    const quotaById = _accountsQuotaCache.quotaById || new Map();
    const enrichedNodes = await clusterManager.listNodesEnriched().catch(() => []);
    const readyNodeIds = new Set(
      enrichedNodes
        .filter((n) => n.online && n.enabled && n.displayStatus !== 'circuit_open' && n.status !== 'draining')
        .map((n) => String(n.nodeId)),
    );
    let availableCount = 0;
    let warmingUpCount = 0;
    let riskCoolingCount = 0;
    let quotaExhaustedCount = 0;
    let offlineNodeCount = 0;
    for (const acc of activeAccounts) {
      const key = String(acc.accId || acc.id || acc.userId);
      const bNodeId = String(acc.boundNodeId || '');
      if (clusterManager.config?.enabled && bNodeId && !readyNodeIds.has(bNodeId)) {
        offlineNodeCount += 1;
        continue;
      }
      const isWarming = Boolean(accountNurture.isWarmingUp && accountNurture.isWarmingUp(acc, now));
      const isRebindProtect = Boolean(healthTracker.getRebindProtectUntil && healthTracker.getRebindProtectUntil(acc.id) > now);
      const isRiskPending = Boolean(accountNurture.isRiskCooldownPending && accountNurture.isRiskCooldownPending(acc.id, now));
      const blk = blocks[key];
      const isBlocked = Boolean(blk && Number(blk.blockedUntil || 0) > now);
      if (isBlocked || isRiskPending) {
        riskCoolingCount += 1;
        continue;
      }
      const svid = String(acc.cookies?.s_v_web_id || '').trim();
      const missingSvid = !svid || /^verify_\d+$/.test(svid);
      if (isWarming || isRebindProtect || missingSvid) {
        warmingUpCount += 1;
        continue;
      }
      const q = quotaById.get(key);
      const isPureCanvas = String(videoSettings.get()?.chain || 'canvas') === 'canvas';
      const canvasExhausted = isPureCanvas && Boolean(healthTracker.isCanvasQuotaExhausted && healthTracker.isCanvasQuotaExhausted(acc.id, now));
      if (canvasExhausted || (q && !q.dedicatedTo25 && Number(q.limit || 0) > 0 && Number(q.remaining || 0) <= 0)) {
        quotaExhaustedCount += 1;
        continue;
      }
      availableCount += 1;
    }

    res.json({
      ok: true,
      ...taskStats,
      fastQuota: {
        totalLimit: fastLimit,
        usedToday: fastUsed,
        remainingToday: fastRemaining,
      },
      accountPool: {
        activeTotal: activeAccounts.length,
        availableCount,
        coolingTotal: warmingUpCount + riskCoolingCount,
        warmingUpCount,
        riskCoolingCount,
        quotaExhaustedCount,
        offlineNodeCount,
      },
    });
  }),
);

// 分页接口（职责单一）：只返回指定页数据列表 + 分页游标，并附带待分配原因提示。
app.get(
  '/api/video-tasks',
  asyncRoute(async (req, res) => {
    const { status, stage, submitter, q, viewStatus, limit, offset } = req.query;
    const data = await videoTasks.list({
      status: status ? String(status) : '',
      stage: stage ? String(stage) : '',
      submitter: submitter ? String(submitter) : '',
      q: q ? String(q) : '',
      viewStatus: viewStatus ? String(viewStatus) : '',
      limit,
      offset,
    });
    const tasks = (data.tasks || []).map((t) => {
      if (t.status === 'unassigned' || t.stage === 'unassigned') {
        const reason = clusterScheduler.getUnassignedReason(t.id);
        return reason ? { ...t, unassignedReason: reason } : t;
      }
      return t;
    });
    res.json({ ok: true, ...data, tasks });
  }),
);

// 示例任务已停用：会重新灌入假任务并被自动编排误当真实生成，直接拒绝。
app.post(
  '/api/video-tasks/seed',
  asyncRoute(async (_req, res) => {
    res.status(410).json({ ok: false, error: '示例任务已停用，请新建真实任务' });
  }),
);

// 清空全部任务：先终止正在跑的生成进程，再删库记录，避免异步回调把状态写回已删任务。
app.post(
  '/api/video-tasks/clear',
  asyncRoute(async (_req, res) => {
    for (const id of videoGenerator.running.keys()) videoGenerator.cancel(id);
    if (clusterManager && db.listActiveVideoTasksForDispatch) {
      const active = await db.listActiveVideoTasksForDispatch().catch(() => []);
      for (const t of active) {
        if (t?.id && videoQuota?.releaseByTaskId) {
          await videoQuota.releaseByTaskId(t.id, 'tasks_cleared').catch(() => {});
        }
        if (t?.assignedNodeId && String(t.assignedNodeId) !== String(clusterManager.nodeId)) {
          clusterManager.dispatchRemoteCommand({
            targetNodeId: t.assignedNodeId,
            accountId: String(t.id),
            action: 'cancel_video_task',
            payload: { taskId: t.id },
            waitMs: 5_000,
          }).catch(() => {});
        }
      }
    }
    const { removed } = await videoTasks.clearAll();
    res.json({ ok: true, removed, total: (await db.videoTaskStats()).total });
  }),
);

app.get(
  '/api/video-tasks/:id',
  asyncRoute(async (req, res) => {
    res.json({ ok: true, task: await videoTasks.get(req.params.id) });
  }),
);

app.post(
  '/api/video-tasks',
  asyncRoute(async (req, res) => {
    const body = { ...(req.body || {}) };
    const forceAccountId = String(body.forceAccountId || '').trim();
    if (forceAccountId) {
      const acc = accountStore.get(forceAccountId);
      if (!acc || acc.disabled || acc.invalid) {
        return res.status(400).json({ ok: false, error: `指定账号 ${forceAccountId} 不存在、已停用或已失效` });
      }
      if (!acc.boundNodeId) {
        return res.status(400).json({ ok: false, error: `指定账号「${acc.name || acc.id}」未绑定任何启用云服务器` });
      }
      body.accountId = acc.id;
      body.assignedNodeId = acc.boundNodeId;
    }
    const task = await videoTasks.create(body);
    if (forceAccountId) {
      if (clusterManager && String(body.assignedNodeId) === String(clusterManager.nodeId) && clusterManager.isEnabled()) {
        videoGenerator.startFrom(videoTasks, task.id, {
          forceAccountId,
          ignoreQuota: Boolean(body.ignoreQuota),
        }).catch((e) => console.error(`[video-gen] 指定账号启动失败：${e.message}`));
      } else if (clusterScheduler) {
        clusterScheduler.triggerNow();
      }
    } else {
      autoDrive(task); // 新任务自动开始全链路（元阶段快速推进 + 真实渲染）
    }
    res.json({ ok: true, task });
  }),
);

app.post(
  '/api/video-tasks/:id/generate',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯控制台或未启用，请使用「重试」交由归属云服务器自动调度执行' });
    }
    const { forceAccountId, ignoreQuota } = req.body || {};
    const options = {
      forceAccountId: String(forceAccountId || '').trim(),
      ignoreQuota: Boolean(ignoreQuota),
    };
    let current = await videoTasks.get(req.params.id);
    if (current.assignedNodeId && clusterManager && String(current.assignedNodeId) !== String(clusterManager.nodeId)) {
      return res.status(403).json({ ok: false, error: `该任务归属节点 ${current.assignedNodeId}，禁止跨节点直接启动生成` });
    }
    if (['failed', 'canceled'].includes(current.status) && (options.forceAccountId || options.ignoreQuota)) {
      current = await videoTasks.retry(req.params.id, { operator: 'force-generate' });
    }
    const task = await videoGenerator.startFrom(videoTasks, req.params.id, options);
    res.json({ ok: true, task });
  }),
);

app.post(
  '/api/video-tasks/:id/generate-cancel',
  asyncRoute(async (req, res) => {
    videoGenerator.cancel(req.params.id);
    res.json({ ok: true });
  }),
);

app.post(
  '/api/video-tasks/:id/advance',
  asyncRoute(async (req, res) => {
    const { note, progress, output, dewatermark } = req.body || {};
    const before = await videoTasks.get(req.params.id);
    const dw = await maybeDewatermarkOnExit(req.params.id, before.stage, 'post', { dewatermark });
    const task = await videoTasks.advance(req.params.id, { note, progress, output });
    autoDrive(task);
    res.json({ ok: true, task, dewatermark: dw });
  }),
);

app.post(
  '/api/video-tasks/:id/stage',
  asyncRoute(async (req, res) => {
    const { stage, note, progress, output, error, dewatermark } = req.body || {};
    const before = await videoTasks.get(req.params.id);
    const target = String(stage || '');
    const dw = await maybeDewatermarkOnExit(req.params.id, before.stage, target, { dewatermark });
    const task = await videoTasks.transition(req.params.id, target, { note, progress, output, error });
    autoDrive(task);
    res.json({ ok: true, task, dewatermark: dw });
  }),
);

/** 手动重跑去水印：已下线跨机本机直连执行（纯画布链路直出无水印视频）。 */
app.post(
  '/api/video-tasks/:id/dewatermark',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({ ok: false, error: '纯画布链路已原生输出无水印视频，已禁用本机跨 IP 手动去水印请求' });
  }),
);

app.post(
  '/api/video-tasks/:id/progress',
  asyncRoute(async (req, res) => {
    const { progress, note } = req.body || {};
    res.json({ ok: true, task: await videoTasks.setProgress(req.params.id, progress, { note }) });
  }),
);

app.post(
  '/api/video-tasks/:id/complete',
  asyncRoute(async (req, res) => {
    const { output, note } = req.body || {};
    res.json({ ok: true, task: await videoTasks.complete(req.params.id, output || {}, { note }) });
  }),
);

app.post(
  '/api/video-tasks/:id/fail',
  asyncRoute(async (req, res) => {
    const before = await videoTasks.get(req.params.id).catch(() => null);
    videoGenerator.cancel(req.params.id);
    if (before?.assignedNodeId && clusterManager && String(before.assignedNodeId) !== String(clusterManager.nodeId)) {
      clusterManager.dispatchRemoteCommand({
        targetNodeId: before.assignedNodeId,
        accountId: String(req.params.id),
        action: 'cancel_video_task',
        payload: { taskId: req.params.id },
        waitMs: 6_000,
      }).catch(() => {});
    }
    if (videoQuota?.releaseByTaskId) {
      await videoQuota.releaseByTaskId(req.params.id, 'manual_fail').catch(() => {});
    }
    const { error } = req.body || {};
    res.json({ ok: true, task: await videoTasks.fail(req.params.id, error) });
  }),
);

app.post(
  '/api/video-tasks/:id/review',
  asyncRoute(async (req, res) => {
    const { approved, note, output } = req.body || {};
    res.json({
      ok: true,
      task: await videoTasks.review(req.params.id, { approved: Boolean(approved), note, output }),
    });
  }),
);

app.post(
  '/api/video-tasks/:id/retry',
  asyncRoute(async (req, res) => {
    const task = await videoTasks.retry(req.params.id, {
      toUnassigned: Boolean(clusterManager?.config?.enabled),
    });
    autoDrive(task); // 集群模式下自动唤醒统一调度器重新分配健康节点与账号，单机下直接入队推进
    res.json({ ok: true, task });
  }),
);

app.post(
  '/api/video-tasks/:id/cancel',
  asyncRoute(async (req, res) => {
    const before = await videoTasks.get(req.params.id).catch(() => null);
    videoGenerator.cancel(req.params.id); // 若在本机则直接终止
    if (before?.assignedNodeId && clusterManager && String(before.assignedNodeId) !== String(clusterManager.nodeId)) {
      clusterManager.dispatchRemoteCommand({
        targetNodeId: before.assignedNodeId,
        accountId: String(req.params.id),
        action: 'cancel_video_task',
        payload: { taskId: req.params.id },
        waitMs: 8_000,
      }).catch(() => {});
    }
    if (videoQuota?.releaseByTaskId) {
      await videoQuota.releaseByTaskId(req.params.id, 'task_canceled').catch(() => {});
    }
    const { reason } = req.body || {};
    res.json({ ok: true, task: await videoTasks.cancel(req.params.id, reason) });
  }),
);

app.delete(
  '/api/video-tasks/:id',
  asyncRoute(async (req, res) => {
    const cur = await videoTasks.get(req.params.id).catch(() => null);
    if (cur && (['unassigned', 'queued', 'running', 'waiting', 'review'].includes(cur.status)
        || ['generating', 'post', 'review'].includes(cur.stage))) {
      return res.status(400).json({ ok: false, error: '任务仍处于待分配/排队/执行/审核中，请先点击「取消」终止任务后再删除' });
    }
    if (videoQuota?.releaseByTaskId) {
      await videoQuota.releaseByTaskId(req.params.id, 'task_deleted').catch(() => {});
    }
    res.json({ ok: true, ...(await videoTasks.remove(req.params.id)) });
  }),
);

// ---------------- seedance 2.0 Fast 生成配额 ----------------

app.get(
  '/api/video-quota/status',
  asyncRoute(async (req, res) => {
    const accountId = String(req.query.accountId || '').trim();
    const data = await videoQuota.status({
      accounts: accountStore.accounts || [],
      accountId,
      now: Date.now(),
    });
    res.json({ ok: true, ...data });
  }),
);

app.get(
  '/api/video-quota/ledger',
  asyncRoute(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const rows = await videoQuota.ledger({
      accountId: String(req.query.accountId || '').trim(),
      status: String(req.query.status || '').trim(),
      limit,
      offset,
    });
    res.json({ ok: true, rows, total: rows.length });
  }),
);

// ---------------- 数据库查询（CK 入库情况） ----------------

app.get(
  '/api/db/stats',
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, ...(await db.stats()) });
  }),
);

app.get(
  '/api/db/accounts',
  asyncRoute(async (req, res) => {
    const platform = String(req.query.platform || 'feishu');
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    if (platform === 'doubao') {
      res.json({ ok: true, platform, accounts: await db.listDoubaoAccounts(limit) });
    } else {
      res.json({ ok: true, platform: 'feishu', accounts: await db.listFeishuAccounts(limit) });
    }
  }),
);

// ---------------- 账号总览（桌面版「账号管理 / 保活」同款信息架构） ----------------

// 计数行：共 X 个账号, X 个有效, X 个有飞书令牌 + 双端账号明细
app.get(
  '/api/db/overview',
  asyncRoute(async (_req, res) => {
    const doubao = accountStore.list();
    const dbRows = new Map((await db.listDoubaoAccounts(5000)).map((a) => [String(a.userId), a]));
    const feishu = await db.listFeishuAccounts(5000);
    const withCom = doubao.map((a) => {
      const row = dbRows.get(String(a.userId));
      return { ...a, com: row?.com || '', phone: row?.phone || '' };
    });
    // 计数一律取 SQL 全量统计：feishu 数组可能被 LIMIT 截断，内存 store 也可能落后于 DB
    const counts = await db.overviewCounts();
    const counters = {
      total: counts.doubaoTotal,
      valid: counts.doubaoValid,
      larkLinked: withCom.filter((a) => a.accountType === 'lark' || a.lark?.has).length,
      feishuTotal: counts.feishuTotal,
      feishuWithSession: counts.feishuWithSession,
    };
    res.json({ ok: true, counters, doubao: withCom, feishu });
  }),
);

// 全量批量保活接口已下线（由各云服务器后台低频温和自动续期维护）
app.post(
  '/api/accounts/keepalive-all',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({
      ok: false,
      error: '全量手动保活接口已下线，避免同 IP 突发批量请求；各云服务器后台已自动按临期窗口低频温和续期',
    });
  }),
);

app.post(
  '/api/db/import',
  asyncRoute(async (_req, res) => {
    return res.status(410).json({
      ok: false,
      error: '本地直接导入 Cookie 接口已下线（防止无归属节点或跨 IP 验活），请通过「清单接码（5 槽并行）」在目标云服务器入库',
    });
  }),
);

app.post('/api/db/import-dir/start', (_req, res) => {
  return res.status(410).json({
    ok: false,
    error: '本地目录批量导入已下线（防止本机 IP 连续开浏览器验活及覆盖数据库），请通过「清单接码（5 槽并行）」在目标云服务器入库',
  });
});

app.get('/api/db/import-dir/progress', (_req, res) => {
  res.json(dirImport.getProgress());
});

app.post('/api/db/import-dir/stop', (_req, res) => {
  res.json(dirImport.stopImport());
});

// 批量导出：标准单行 Cookie 串，一行一个账号（与桌面版导出一致）
app.get('/api/db/export', (_req, res) => {
  const lines = accountStore.exportLines().filter(Boolean);
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="doubao_cookies_${Date.now()}.txt"`);
  res.send(lines.join('\n'));
});

// ---------------- IP 代理池（易代理等，页面「代理设置」） ----------------

const browserTransportMod = require('./browser-transport');
// 豆包浏览器通道不走代理池：易代理短效 IP 寿命仅几分钟，扫码授权是长会话，
// 代理中途过期会导致页面请求 Failed to fetch。浏览器统一直连（本机网络）。
browserTransportMod.setProxyProvider(null);

app.get('/api/proxy-settings', (_req, res) => {
  res.json({ ok: true, config: proxyPool.getConfig() });
});

app.post('/api/proxy-settings', asyncRoute(async (req, res) => {
  const config = await proxyPool.updateConfig(req.body || {});
  res.json({ ok: true, config });
}));

// 提取并测试：经代理请求出口 IP，返回延迟与出口地址
app.post('/api/proxy-test', asyncRoute(async (_req, res) => {
  res.json({ ok: true, ...(await proxyPool.test()) });
}));

// ---------------- 账号号型（原生豆包号/飞书号）+ 会员与特惠价检测 ----------------
app.post('/api/accounts/:id/inspect', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const acc = (accountStore.accounts || []).find((a) => a.id === id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  if (isAccountInSilentWarmup95m(acc)) {
    return res.status(400).json({ ok: false, error: '该账号正处于入池/重登 95 分钟静默保护期内，暂不发起检测请求' });
  }
  const out = await executeOnBoundNode(acc, 'inspect', {}, async () => ({
    profile: await accountInspector.inspectAccount(acc),
  }));
  const profile = out?.profile || accountInspector.getProfile(acc.id);
  const account = accountStore.list().find((a) => a.id === acc.id) || null;
  res.json({ ok: true, profile, account });
}));

// ---------------- 豆包绑定/解绑抖音（扫码授权 + 可配置秒数自动解绑 + 刷新 CK/账号信息） ----------------
async function executeDouyinAction(acc, action, payload, localFn) {
  if (!acc) throw new Error('账号不存在');
  if (acc.boundNodeId && String(acc.boundNodeId) !== String(clusterManager.nodeId)) {
    return clusterManager.dispatchRemoteCommand({
      targetNodeId: acc.boundNodeId,
      accountId: acc.id,
      action,
      payload,
    });
  }
  return localFn(acc);
}

app.post('/api/accounts/:id/douyin-bind/start', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const acc = accountStore.get(id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const autoUnbindSec = Math.max(0, Math.min(300, Math.round(Number(req.body?.autoUnbindSec ?? 10) || 0)));
  const timeoutSec = Math.max(60, Math.min(300, Math.round(Number(req.body?.timeoutSec ?? 180) || 180)));
  const out = await executeDouyinAction(
    acc,
    'douyin_bind_start',
    { autoUnbindSec, timeoutSec },
    () => douyinBindManager.startBind(acc, { autoUnbindSec, timeoutSec }),
  );
  res.json(out);
}));

app.get('/api/accounts/:id/douyin-bind/status', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const jobId = String(req.query.jobId || '').trim();
  const acc = accountStore.get(id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  if (!jobId) return res.status(400).json({ ok: false, error: '缺少 jobId' });
  const out = await executeDouyinAction(
    acc,
    'douyin_bind_status',
    { jobId },
    () => douyinBindManager.getStatus(jobId),
  );
  // 若远端节点已完成落库，同步回本机内存，保证列表立即显示最新 CK 与绑定状态
  const isRemote = Boolean(acc.boundNodeId && String(acc.boundNodeId) !== String(clusterManager.nodeId));
  if (isRemote && out?.ok && out?.state && (out.state.done || out.state.phase === 'bound_countdown')) {
    await accountStore.load().catch(() => {});
    if (typeof accountInspector.init === 'function') {
      await accountInspector.init().catch(() => {});
    }
  }
  res.json(out);
}));

app.post('/api/accounts/:id/douyin-bind/control', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const jobId = String(req.body?.jobId || '').trim();
  const action = String(req.body?.action || '').trim();
  const acc = accountStore.get(id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  if (!jobId) return res.status(400).json({ ok: false, error: '缺少 jobId' });
  const out = await executeDouyinAction(
    acc,
    'douyin_bind_control',
    { jobId, action },
    () => douyinBindManager.control(jobId, action),
  );
  res.json(out);
}));

app.post('/api/accounts/:id/douyin-unbind', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const acc = accountStore.get(id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const out = await executeDouyinAction(
    acc,
    'douyin_unbind',
    { timeoutSec: 60 },
    () => douyinBindManager.unbindAccount(acc, { timeoutSec: 60 }),
  );
  const isRemote = Boolean(acc.boundNodeId && String(acc.boundNodeId) !== String(clusterManager.nodeId));
  if (isRemote) {
    await accountStore.load().catch(() => {});
    if (typeof accountInspector.init === 'function') {
      await accountInspector.init().catch(() => {});
    }
  }
  res.json(out);
}));

app.post('/api/accounts/:id/douyin-status', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const acc = accountStore.get(id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const out = await executeDouyinAction(
    acc,
    'douyin_check_status',
    {},
    async () => ({ profile: await accountInspector.checkDouyinStatus(acc) }),
  );
  const isRemote = Boolean(acc.boundNodeId && String(acc.boundNodeId) !== String(clusterManager.nodeId));
  if (isRemote && typeof accountInspector.init === 'function') {
    await accountInspector.init().catch(() => {});
  }
  const prof = out?.profile || accountInspector.getProfile(acc.id) || {};
  res.json({
    ok: true,
    accountId: acc.id,
    douyinBound: Boolean(prof.douyinBound),
    douyinEverBound: Boolean(prof.douyinEverBound || prof.douyinBound),
    douyinScreenName: String(prof.douyinScreenName || ''),
    douyinLastScreenName: String(prof.douyinLastScreenName || prof.douyinScreenName || ''),
    douyinBindCount: Number(prof.douyinBindCount || 0),
    douyinFirstBoundAt: Number(prof.douyinFirstBoundAt || 0),
    douyinLastBoundAt: Number(prof.douyinLastBoundAt || 0),
    douyinLastUnboundAt: Number(prof.douyinLastUnboundAt || 0),
    douyinCheckedAt: Number(prof.douyinCheckedAt || Date.now()),
    cookieCount: acc.cookies ? Object.keys(acc.cookies).length : Number(acc.cookieCount || 0),
    profile: prof,
  });
}));

// ---------------- 集群节点管理与动态调度配置 API ----------------
app.get('/api/cluster/nodes', asyncRoute(async (_req, res) => {
  const nodes = await clusterManager.listNodesEnriched();
  res.json({
    ok: true,
    selfNodeId: clusterManager.nodeId,
    isLeader: clusterManager.isLeader,
    nodes,
  });
}));

app.get('/api/cluster/config', asyncRoute(async (_req, res) => {
  res.json({ ok: true, config: clusterManager.config });
}));

app.get('/api/cluster/commands', asyncRoute(async (req, res) => {
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 30));
  const r = await db.pool.query(
    'SELECT id, target_node_id, account_id, action, status, error, created_at, finished_at FROM dl_node_commands ORDER BY id DESC LIMIT $1',
    [limit],
  );
  res.json({
    ok: true,
    commands: r.rows.map((x) => ({
      id: x.id,
      targetNodeId: x.target_node_id,
      accountId: x.account_id,
      action: x.action,
      status: x.status,
      error: x.error || '',
      createdAt: Number(x.created_at || 0),
      finishedAt: Number(x.finished_at || 0),
    })),
  });
}));

async function buildClusterServicesSnapshot() {
  const [localSvc, nodes] = await Promise.all([
    probeLocalWorkerServices(),
    clusterManager.listNodesEnriched().catch(() => []),
  ]);
  const enabledWorkers = nodes.filter((n) => n.enabled && !n.isConsoleOnly);
  const onlineWorkers = enabledWorkers.filter((n) => n.online);

  let execOkWorkers = 0;
  let signOkWorkers = 0;
  let runningCount = 0;
  let pendingCount = 0;
  let deadCount = 0;
  let maxSignLatencyMs = 0;
  const execUnhealthyNodes = [];
  const signUnhealthyNodes = [];
  const workerRows = [];

  for (const n of enabledWorkers) {
    const isSelf = String(n.nodeId) === String(clusterManager.nodeId);
    const svc = isSelf ? localSvc : (n.hostInfo?.services || null);
    const ep = svc?.execPool || null;
    const ss = svc?.signServer || null;
    const epOk = Boolean(n.online && (ep ? ep.ok : true));
    const ssOk = Boolean(n.online && (ss ? ss.ok : true));
    if (n.online) {
      if (epOk) execOkWorkers += 1;
      else execUnhealthyNodes.push(n.nodeName);
      if (ssOk) signOkWorkers += 1;
      else signUnhealthyNodes.push(n.nodeName);
      runningCount += Number(ep?.runningCount ?? n.runningCount ?? 0);
      pendingCount += Number(ep?.pendingCount || 0);
      deadCount += Number(ep?.deadCount || 0);
      maxSignLatencyMs = Math.max(maxSignLatencyMs, Number(ss?.latencyMs || 0));
    }
    workerRows.push({
      nodeId: n.nodeId,
      nodeName: n.nodeName,
      online: Boolean(n.online),
      uptimeSec: Number(n.hostInfo?.uptimeSec || 0),
      execPoolOk: epOk,
      signServerOk: ssOk,
      runningCount: Number(ep?.runningCount ?? n.runningCount ?? 0),
      deadCount: Number(ep?.deadCount || 0),
      signLatencyMs: Number(ss?.latencyMs || 0),
      version: n.version || null,
      versionMismatch: Boolean(n.versionMismatch),
    });
  }

  const hasWorkers = enabledWorkers.length > 0;
  const allWorkersOnline = hasWorkers ? onlineWorkers.length === enabledWorkers.length : !clusterManager.isConsoleOnly;
  const execAllOk = hasWorkers ? (onlineWorkers.length > 0 && execUnhealthyNodes.length === 0) : Boolean(localSvc.execPool?.ok);
  const signAllOk = hasWorkers ? (onlineWorkers.length > 0 && signUnhealthyNodes.length === 0) : Boolean(localSvc.signServer?.ok);
  const localVersion = getServerVersion();
  const mismatchedNodes = nodes.filter((n) => n.online && n.versionMismatch).map((n) => n.nodeName);

  return {
    ok: true,
    isConsoleOnly: Boolean(clusterManager.isConsoleOnly),
    healthy: Boolean(onlineWorkers.length > 0 && execAllOk && signAllOk),
    version: localVersion,
    nodes,
    server: {
      ok: hasWorkers ? onlineWorkers.length > 0 : true,
      allOnline: allWorkersOnline,
      onlineWorkers: onlineWorkers.length,
      totalWorkers: enabledWorkers.length,
      version: localVersion,
      versionAligned: mismatchedNodes.length === 0,
      mismatchedNodes,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
    },
    execPool: {
      ok: execAllOk,
      runningCount,
      pendingCount,
      deadCount,
      okWorkers: execOkWorkers,
      onlineWorkers: onlineWorkers.length,
      totalWorkers: enabledWorkers.length,
      unhealthyNodes: execUnhealthyNodes,
    },
    signServer: {
      ok: signAllOk,
      port: 3009,
      latencyMs: maxSignLatencyMs,
      okWorkers: signOkWorkers,
      onlineWorkers: onlineWorkers.length,
      totalWorkers: enabledWorkers.length,
      unhealthyNodes: signUnhealthyNodes,
    },
    workers: workerRows,
  };
}

// 本机版本信息与更新器内部排空接口（仅限本机 internal-token 调用）
app.get('/api/version', (_req, res) => {
  res.json({
    ok: true,
    nodeId: clusterManager.nodeId,
    nodeName: clusterManager.nodeName,
    ...getServerVersion(),
  });
});

app.get('/api/internal/activity', (req, res) => {
  const tok = String(req.headers['x-internal-token'] || '').trim();
  if (!tok || tok !== INTERNAL_API_TOKEN) return res.status(401).json({ ok: false, error: '未授权内部调用' });
  res.json({
    ok: true,
    nodeId: clusterManager.nodeId,
    draining: Boolean(clusterManager.isDraining && clusterManager.isDraining()),
    videoRunning: videoGenerator ? videoGenerator.running.size : 0,
    smsRunning: smsListEngine && typeof smsListEngine.isRunning === 'function' ? (smsListEngine.isRunning() ? 1 : 0) : 0,
  });
});

app.post('/api/internal/drain', asyncRoute(async (req, res) => {
  const tok = String(req.headers['x-internal-token'] || '').trim();
  if (!tok || tok !== INTERNAL_API_TOKEN) return res.status(401).json({ ok: false, error: '未授权内部调用' });
  const draining = Boolean(req.body?.draining);
  const nextStatus = draining ? 'draining' : 'online';
  await db.updateClusterNode(clusterManager.nodeId, { status: nextStatus }).catch(() => {});
  if (clusterManager.selfNode) clusterManager.selfNode.status = nextStatus;
  console.log(`[更新器排空] 本机节点状态已切换为 ${nextStatus}`);
  res.json({ ok: true, status: nextStatus });
}));

// ---------------- 单一职责精简接口（全局集群工作节点聚合监控，杜绝控制台本机假红灯） ----------------
app.get('/api/system/services', asyncRoute(async (_req, res) => {
  const snap = await buildClusterServicesSnapshot();
  const { nodes: _omitNodes, ...payload } = snap;
  res.json(payload);
}));

app.get('/api/system/alerts', asyncRoute(async (_req, res) => {
  const accounts = (accountStore.accounts || []).filter((a) => a && !a.disabled);
  const discounts = accountInspector.getDiscountAccounts(accounts);
  const expiringVips = accountInspector.getExpiringVipAccounts(accounts, 3);
  const snap = await buildClusterServicesSnapshot();
  const clusterNodes = snap.nodes || [];
  const deadCount = Number(snap.execPool.deadCount || 0);
  const alerts = [];
  if (snap.server.totalWorkers > 0 && snap.server.onlineWorkers === 0) {
    alerts.push({ level: 'error', code: 'all_workers_offline', message: '所有已启用的云工作节点当前均离线，请检查服务器网络与守护任务' });
  } else {
    if (snap.execPool.unhealthyNodes.length > 0) {
      alerts.push({
        level: 'error',
        code: 'exec_pool_down',
        message: `工作节点视频执行池心跳异常：${snap.execPool.unhealthyNodes.join('、')}`,
      });
    }
    if (snap.signServer.unhealthyNodes.length > 0) {
      alerts.push({
        level: 'error',
        code: 'sign_server_down',
        message: `工作节点 3009 签名服务异常：${snap.signServer.unhealthyNodes.join('、')}`,
      });
    }
  }
  const offlineWorkers = clusterNodes.filter((n) => n.enabled && !n.isConsoleOnly && !n.online);
  if (offlineWorkers.length > 0 && snap.server.onlineWorkers > 0) {
    alerts.push({
      level: 'warn',
      code: 'worker_offline',
      message: `部分云工作节点离线：${offlineWorkers.map((n) => n.nodeName).join('、')}`,
    });
  }
  if (Array.isArray(snap.server.mismatchedNodes) && snap.server.mismatchedNodes.length > 0) {
    alerts.push({
      level: 'warn',
      code: 'version_mismatch',
      message: `部分节点代码版本未与最新一致：${snap.server.mismatchedNodes.join('、')}（可通过版本中心自动更新对齐）`,
    });
  }
  if (discounts.length > 0) {
    alerts.push({ level: 'promo', code: 'discounts_found', message: `发现 ${discounts.length} 个特惠降价账号（最低 ¥${discounts[0].lowestPriceYuan}）` });
  }
  if (expiringVips.length > 0) {
    alerts.push({ level: 'warn', code: 'vip_expiring', message: `有 ${expiringVips.length} 个付费会员将在 3 天内到期` });
  }
  const circuitNodes = clusterNodes.filter((n) => n.displayStatus === 'circuit_open');
  if (circuitNodes.length > 0) {
    const names = circuitNodes.map((n) => `${n.nodeName}(剩${n.circuitRemainingMin || 0}分)`).join('、');
    alerts.push({ level: 'error', code: 'node_circuit_open', message: `节点 IP 熔断中，已暂停派单：${names}` });
  }
  for (const n of clusterNodes) {
    const drift = n.hostInfo?.ipDriftAlert;
    if (drift && Date.now() - Number(drift.at || 0) < 2 * 3600_000) {
      alerts.push({
        level: 'warn',
        code: `ip_drift_${n.nodeId}`,
        message: `节点 ${n.nodeName} 出口 IP 发生变化（${drift.oldIp} → ${drift.newIp}），已自动进入新 IP 静默保护`,
      });
    }
  }
  alerts.push(...protocolMonitor.getAlerts());
  res.json({ ok: true, alerts, deadCount, discountCount: discounts.length, expiringVipCount: expiringVips.length });
}));

app.post('/api/system/cleanup', asyncRoute(async (_req, res) => {
  const localRes = await healthTracker.runCleanupOnce({ forceDbClean: true });
  const nodes = await clusterManager.listNodesEnriched().catch(() => []);
  const remoteWorkers = nodes.filter(
    (n) => n.online && n.enabled && !n.isConsoleOnly && String(n.nodeId) !== String(clusterManager.nodeId),
  );
  let remoteTempDeleted = 0;
  let remoteOutputDeleted = 0;
  let remoteNodesCleaned = 0;
  if (remoteWorkers.length > 0) {
    const settled = await Promise.allSettled(
      remoteWorkers.map((w) =>
        clusterManager.dispatchRemoteCommand({
          targetNodeId: w.nodeId,
          accountId: '__system_cleanup__',
          action: 'run_cleanup',
          payload: {},
          waitMs: 25_000,
        }),
      ),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) {
        remoteNodesCleaned += 1;
        remoteTempDeleted += Number(s.value.localTempDeleted || 0);
        remoteOutputDeleted += Number(s.value.localOutputDeleted || 0);
      }
    }
  }
  res.json({
    ...localRes,
    localTempDeleted: Number(localRes.localTempDeleted || 0) + remoteTempDeleted,
    localOutputDeleted: Number(localRes.localOutputDeleted || 0) + remoteOutputDeleted,
    remoteNodesCleaned,
  });
}));

app.get('/api/system/protocol-check', asyncRoute(async (_req, res) => {
  res.json(protocolMonitor.getStatus());
}));

app.post('/api/system/protocol-check', asyncRoute(async (req, res) => {
  if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
    return res.status(403).json({ ok: false, error: '纯管理控制台不直接探测豆包协议，由主调度云服务器定时静默监测' });
  }
  const resetBaseline = Boolean(req.body?.resetBaseline);
  const probe = await protocolMonitor.probePublicVersion({ resetBaseline });
  res.json({ ...protocolMonitor.getStatus(), probe });
}));

let _accountsQuotaCache = { at: 0, quotaById: new Map(), blocks: {} };

app.get('/api/accounts/list', asyncRoute(async (req, res) => {
  const now = Date.now();
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(200, Math.max(5, Number(req.query.pageSize) || 20));
  const kw = String(req.query.q || '').trim().toLowerCase();
  const kind = String(req.query.kind || '').trim(); // doubao | lark | vip | discount
  const session = String(req.query.session || '').trim(); // valid | invalid
  const nodeId = String(req.query.nodeId || '').trim();
  const douyin = String(req.query.douyin || '').trim(); // bound | ever | unbound_ever | never | unchecked

  const all = accountStore.accounts || [];
  // 5 秒短缓存：避免翻页/筛选/轮询重复打远程 PG 6 次配额聚合查询
  if (now - _accountsQuotaCache.at > 5000) {
    const [quotaList, blocks] = await Promise.all([
      videoQuota.describeMany(all, now).catch(() => []),
      videoQuota.doubaoBlocks(now).catch(() => ({})),
    ]);
    _accountsQuotaCache = {
      at: now,
      quotaById: new Map(quotaList.map((q) => [String(q.accountId), q])),
      blocks,
    };
  }
  const { quotaById, blocks } = _accountsQuotaCache;
  const nodesList = await clusterManager.listNodesEnriched().catch(() => []);
  const nodeInfoById = new Map(nodesList.map((n) => [n.nodeId, n]));
  const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);

  let items = all.map((acc) => {
    const prof = accountInspector.getProfile(acc.id);
    const nst = accountNurture.getAccountState(acc.id);
    const guard = parseSidGuard(acc.cookies?.sid_guard);
    const remMs = guard ? guard.expiresAt - now : null;
    const remDays = remMs === null ? null : Math.max(0, Math.round((remMs / 86_400_000) * 10) / 10);
    const sessionValid = remMs === null ? !acc.invalid : (remMs > 0 && !acc.invalid);
    const q = quotaById.get(String(acc.accId || acc.userId || acc.id)) || null;
    const blk = blocks[String(acc.accId || acc.userId || acc.id)] || null;
    const h = healthTracker.compute({ acc, nurtureState: nst, doubaoBlock: blk, sessionRemainingDays: remDays });
    const accountKind = (prof && (prof.accountKind === 'doubao' || prof.accountKind === 'lark')) ? prof.accountKind : 'doubao';
    const bNode = nodeInfoById.get(String(acc.boundNodeId || '')) || null;
    return {
      id: acc.id,
      userId: String(acc.userId || ''),
      name: acc.name || '未命名',
      phone: acc.phone || '',
      doubaoMobile: prof?.doubaoMobile || '',
      accountKind,
      pool: prof?.pool || 'seedance_2.0_fast',
      boundNodeId: acc.boundNodeId || '',
      boundNodeName: bNode?.nodeName || acc.boundNodeName || '',
      boundNodeRemark: bNode?.remark || '',
      boundNodeIp: bNode?.hostInfo?.publicIp || bNode?.hostInfo?.localIp || '',
      boundNodePublicIp: bNode?.hostInfo?.publicIp || '',
      boundNodeLocalIp: bNode?.hostInfo?.localIp || '',
      boundNodeOnline: bNode ? Boolean(bNode.online) : true,
      boundNodeStatus: bNode ? (bNode.displayStatus || bNode.status || 'online') : 'online',
      homeNodeId: acc.homeNodeId || acc.boundNodeId || '',
      homeNodeName: acc.homeNodeName || acc.boundNodeName || '',
      failoverActive: Boolean(acc.failoverActive),
      disabled: Boolean(acc.disabled),
      sessionValid,
      sessionRemainingDays: remDays,
      quotaUsed: q ? q.used : 0,
      quotaLimit: q ? q.limit : 2,
      quotaRemaining: q ? q.remaining : 2,
      dedicatedTo25: Boolean(q?.dedicatedTo25 || prof?.canSeedance25),
      isVip: Boolean(prof?.isVip),
      tierName: prof?.tierName || '免费体验',
      expiresAtText: prof?.expiresAtText || '',
      vipRemainingText: prof?.vipRemainingText || '',
      vipExpiringSoon: Boolean(prof?.vipExpiringSoon),
      hasDiscount: Boolean(prof?.hasDiscount),
      lowestPriceYuan: prof?.lowestPriceYuan || 68,
      stdMonthlyYuan: prof?.stdMonthlyYuan || 68,
      healthScore: h.score,
      healthLevel: h.level,
      healthLabel: h.label,
      coolingUntil: Math.max(
        Number(h.coolingUntil || 0),
        Boolean(accountNurture.isRiskCooldownPending && accountNurture.isRiskCooldownPending(acc.id, now))
          ? Number(nst?.riskCooldownUntil || (now + 60_000))
          : 0,
      ),
      rebindProtectUntil: Number(healthTracker.getRebindProtectUntil ? healthTracker.getRebindProtectUntil(acc.id) : 0),
      lastVideoAt: Number(healthTracker.getLastVideoAt ? healthTracker.getLastVideoAt(acc.id) : 0),
      watermarkStatus: acc.watermarkStatus || '',
      nurtureTodayCount: nst && nst.dayKey === today ? Number(nst.dayCount || 0) : 0,
      lastNurtureAt: nst?.lastNurtureAt || 0,
      warmup: (() => {
        const w = accountNurture.getWarmupInfo(acc, now);
        const rebUntil = Number(healthTracker.getRebindProtectUntil ? healthTracker.getRebindProtectUntil(acc.id) : 0);
        if (rebUntil > now && !w?.warmingUp) {
          return {
            ...w,
            warmingUp: true,
            warmedUp: false,
            rebindProtect: true,
            warmupUntil: rebUntil,
            remainingMin: Math.max(1, Math.ceil((rebUntil - now) / 60_000)),
          };
        }
        return { ...w, rebindProtect: rebUntil > now };
      })(),
      createdAt: Number(acc.createdAt || 0),
      doubaoRegisteredAt: Number(prof?.doubaoRegisteredAt || 0),
      loginMethod: acc.loginMethod || '',
      cookieCount: acc.cookies ? Object.keys(acc.cookies).length : Number(acc.cookieCount || 0),
      douyinBound: Boolean(prof?.douyinBound),
      douyinEverBound: Boolean(prof?.douyinEverBound || prof?.douyinBound),
      douyinScreenName: String(prof?.douyinScreenName || ''),
      douyinLastScreenName: String(prof?.douyinLastScreenName || prof?.douyinScreenName || ''),
      douyinBindCount: Number(prof?.douyinBindCount || ((prof?.douyinEverBound || prof?.douyinBound) ? 1 : 0)),
      douyinFirstBoundAt: Number(prof?.douyinFirstBoundAt || 0),
      douyinLastBoundAt: Number(prof?.douyinLastBoundAt || 0),
      douyinLastUnboundAt: Number(prof?.douyinLastUnboundAt || 0),
      douyinCheckedAt: Number(prof?.douyinCheckedAt || prof?.douyinUpdatedAt || 0),
      douyinUpdatedAt: Number(prof?.douyinUpdatedAt || 0),
    };
  });

  const allEnriched = items;
  // 按创建时间从最新到最旧排序
  items = items.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  if (kw) {
    items = items.filter((x) =>
      x.name.toLowerCase().includes(kw)
      || x.phone.includes(kw)
      || x.doubaoMobile.toLowerCase().includes(kw)
      || x.id.toLowerCase().includes(kw)
      || x.userId.toLowerCase().includes(kw)
      || x.boundNodeName.toLowerCase().includes(kw)
      || x.boundNodeRemark.toLowerCase().includes(kw)
      || x.boundNodeIp.toLowerCase().includes(kw),
    );
  }
  if (kind === 'doubao') items = items.filter((x) => x.accountKind === 'doubao');
  else if (kind === 'lark') items = items.filter((x) => x.accountKind === 'lark');
  else if (kind === 'vip') items = items.filter((x) => x.isVip);
  else if (kind === 'discount') items = items.filter((x) => x.hasDiscount);
  if (session === 'valid') items = items.filter((x) => x.sessionValid && !x.disabled);
  else if (session === 'invalid') items = items.filter((x) => !x.sessionValid);
  else if (session === 'disabled') items = items.filter((x) => x.disabled);
  else if (session === 'enabled') items = items.filter((x) => !x.disabled);
  if (nodeId === '__unbound__') items = items.filter((x) => !x.boundNodeId);
  else if (nodeId) items = items.filter((x) => x.boundNodeId === nodeId);
  if (douyin === 'bound') items = items.filter((x) => x.douyinBound);
  else if (douyin === 'ever') items = items.filter((x) => x.douyinEverBound);
  else if (douyin === 'unbound_ever') items = items.filter((x) => x.douyinEverBound && !x.douyinBound);
  else if (douyin === 'never') items = items.filter((x) => !x.douyinEverBound && x.douyinCheckedAt > 0);
  else if (douyin === 'unchecked') items = items.filter((x) => !x.douyinEverBound && !x.douyinCheckedAt);

  const total = items.length;
  const start = (page - 1) * pageSize;
  const enabledValidRows = allEnriched.filter((x) => x.sessionValid && !x.disabled);
  const warmingUpTotal = enabledValidRows.filter((x) => Boolean(x.warmup?.warmingUp)).length;
  const coolingTotal = enabledValidRows.filter((x) => Number(x.coolingUntil || 0) > now).length;
  res.json({
    ok: true,
    total,
    page,
    pageSize,
    summary: {
      total: allEnriched.length,
      valid: enabledValidRows.length,
      disabled: allEnriched.filter((x) => x.disabled).length,
      vip: enabledValidRows.filter((x) => x.isVip).length,
      discount: enabledValidRows.filter((x) => x.hasDiscount).length,
      warmingUp: warmingUpTotal,
      cooling: coolingTotal,
      douyinBound: allEnriched.filter((x) => x.douyinBound).length,
      douyinEverBound: allEnriched.filter((x) => x.douyinEverBound).length,
    },
    items: items.slice(start, start + pageSize),
  });
}));

// 批量/单个停用或启用账号（不影响会话本身，停用后不参与调度/养号/保活/巡检）
app.post('/api/accounts/set-disabled', asyncRoute(async (req, res) => {
  const { id, ids, all = false, disabled = true } = req.body || {};
  const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : (id ? [String(id)] : []);
  if (!all && !list.length) {
    return res.status(400).json({ ok: false, error: '请传入 id / ids 或 all=true' });
  }
  const result = await accountStore.setDisabled({ ids: list, all: Boolean(all), disabled: Boolean(disabled) });
  _accountsQuotaCache.at = 0;
  res.json({ ok: true, ...result });
}));

app.get('/api/accounts/:id/nurture', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const acc = (accountStore.accounts || []).find((a) => String(a.id) === id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const now = Date.now();
  const nst = accountNurture.getAccountState(acc.id);
  const blocks = await videoQuota.doubaoBlocks(now).catch(() => ({}));
  const blk = blocks[String(acc.accId || acc.userId || acc.id)] || null;
  const health = healthTracker.compute({ acc, nurtureState: nst, doubaoBlock: blk });
  res.json({
    ok: true,
    id: acc.id,
    name: acc.name || acc.id,
    boundNodeName: acc.boundNodeName || acc.boundNodeId || '',
    health,
    recentLogs: Array.isArray(nst?.recentLogs) ? nst.recentLogs : [],
  });
}));

app.get('/api/accounts/subscriptions', asyncRoute(async (req, res) => {
  const filter = String(req.query.filter || 'all'); // all | vip | discount | expiring
  const all = (accountStore.accounts || []).filter((a) => a && !a.invalid && !a.disabled);
  let items = all.map((acc) => {
    const p = accountInspector.getProfile(acc.id);
    return {
      id: acc.id,
      name: acc.name || '未命名',
      phone: acc.phone || '',
      doubaoMobile: p?.doubaoMobile || '',
      accountKind: p?.accountKind || 'doubao',
      boundNodeName: acc.boundNodeName || '',
      pool: p?.pool || 'seedance_2.0_fast',
      isVip: Boolean(p?.isVip),
      tierName: p?.tierName || '免费体验',
      expiresAtText: p?.expiresAtText || '',
      vipRemainingText: p?.vipRemainingText || '',
      vipDaysLeft: p?.vipDaysLeft ?? null,
      vipExpiringSoon: Boolean(p?.vipExpiringSoon),
      hasDiscount: Boolean(p?.hasDiscount),
      lowestPriceYuan: p?.lowestPriceYuan || 68,
      stdMonthlyYuan: p?.stdMonthlyYuan || 68,
      discountLabel: p?.discountLabel || '原价 ¥68',
      checkedAt: p?.checkedAt || 0,
    };
  });
  if (filter === 'vip') items = items.filter((x) => x.isVip);
  else if (filter === 'discount') items = items.filter((x) => x.hasDiscount);
  else if (filter === 'expiring') items = items.filter((x) => x.vipExpiringSoon);
  res.json({ ok: true, total: items.length, items });
}));

app.get('/api/cluster/overview', asyncRoute(async (_req, res) => {
  const nodes = await clusterManager.listNodesEnriched();
  res.json({
    ok: true,
    selfNodeId: clusterManager.nodeId,
    selfNodeName: clusterManager.nodeName,
    isLeader: clusterManager.isLeader,
    config: clusterManager.config,
    nodes,
  });
}));

app.post('/api/cluster/config', asyncRoute(async (req, res) => {
  const prevMaxAcc = clusterManager.config.defaultMaxAccounts;
  const prevMaxConc = clusterManager.config.defaultMaxConcurrency;
  const config = await clusterManager.updateConfig(req.body || {});
  // 同步更新仍使用旧默认值的已有节点（避免改了全局默认后，已入库节点还停留在旧值）
  const nodes = await db.listClusterNodes();
  for (const n of nodes) {
    const patch = {};
    if (config.defaultMaxAccounts !== prevMaxAcc && n.maxAccounts === prevMaxAcc) {
      patch.maxAccounts = config.defaultMaxAccounts;
    }
    if (config.defaultMaxConcurrency !== prevMaxConc && n.maxConcurrency === prevMaxConc) {
      patch.maxConcurrency = config.defaultMaxConcurrency;
    }
    if (Object.keys(patch).length) {
      const updated = await db.updateClusterNode(n.nodeId, patch);
      if (n.nodeId === clusterManager.nodeId) clusterManager.selfNode = updated;
    }
  }
  res.json({ ok: true, config });
}));

app.patch('/api/cluster/nodes/:nodeId', asyncRoute(async (req, res) => {
  const nodeId = String(req.params.nodeId || '').trim();
  const existing = await db.getClusterNode(nodeId);
  if (!existing) return res.status(404).json({ ok: false, error: '节点不存在' });
  const isConsole = nodeId.toLowerCase().startsWith('desktop-') || String(existing.nodeName || '').toLowerCase().startsWith('desktop-');
  const patch = { ...(req.body || {}) };
  if (isConsole && patch.enabled === true) {
    return res.status(400).json({ ok: false, error: `节点「${existing.nodeName}」为纯管理控制台，已锁定禁止开启账号执行权限` });
  }
  if (patch.maxAccounts !== undefined) {
    patch.maxAccounts = Math.max(1, Math.min(251, Math.round(Number(patch.maxAccounts) || 251)));
  }
  if (patch.maxConcurrency !== undefined) {
    patch.maxConcurrency = Math.max(1, Math.min(10, Math.round(Number(patch.maxConcurrency) || 8)));
  }
  const updated = await db.updateClusterNode(nodeId, patch);
  if (nodeId === clusterManager.nodeId) {
    clusterManager.selfNode = updated;
    if (updated.nodeName) clusterManager.nodeName = updated.nodeName;
  }
  if (updated.enabled) clusterScheduler.triggerNow();
  res.json({ ok: true, node: updated });
}));

app.delete('/api/cluster/nodes/:nodeId', asyncRoute(async (req, res) => {
  const nodeId = String(req.params.nodeId || '').trim();
  if (nodeId === clusterManager.nodeId) {
    return res.status(400).json({ ok: false, error: '不能移除当前正在提供服务的本机节点' });
  }
  const bound = await db.countBoundAccountsByNode(nodeId);
  if (bound > 0) {
    return res.status(400).json({ ok: false, error: `该节点仍绑定了 ${bound} 个有效账号，请先迁移账号后再移除` });
  }
  const deleted = await db.deleteClusterNode(nodeId);
  res.json({ ok: true, deleted });
}));

app.post('/api/cluster/nodes/:nodeId/clear-circuit', asyncRoute(async (req, res) => {
  const nodeId = String(req.params.nodeId || '').trim();
  if (!nodeId) return res.status(400).json({ ok: false, error: '缺少节点 ID' });
  await clusterManager.clearNodeCircuit(nodeId);
  res.json({ ok: true, nodeId });
}));

app.post('/api/accounts/:id/bind-node', asyncRoute(async (req, res) => {
  const id = String(req.params.id || '').trim();
  const targetNodeId = String(req.body?.nodeId || '').trim();
  if (!targetNodeId) return res.status(400).json({ ok: false, error: '请选择目标节点' });
  const acc = (accountStore.accounts || []).find((a) => String(a.id) === id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  // 严格准入与单机上限校验：未启用或达上限的目标机拒绝迁入
  const info = await clusterManager.assertCanBindAccount(targetNodeId, { existingAccId: acc.id });
  const prevNode = String(acc.boundNodeId || '');
  await db.setDoubaoAccountNode(acc.id, info.nodeId, info.nodeName, { isFailover: false });
  acc.boundNodeId = info.nodeId;
  acc.boundNodeName = info.nodeName;
  acc.boundAt = Date.now();
  acc.homeNodeId = info.nodeId;
  acc.homeNodeName = info.nodeName;
  acc.failoverActive = false;
  const protectMin = Math.max(15, Number(clusterManager.config?.rebindProtectMinutes ?? 30));
  if (prevNode !== info.nodeId && protectMin > 0) {
    await healthTracker.setRebindProtect(acc.id, Date.now() + protectMin * 60_000);
  }
  res.json({ ok: true, accountId: acc.id, boundNodeId: info.nodeId, boundNodeName: info.nodeName });
}));

app.post('/api/accounts/batch-bind-node', asyncRoute(async (req, res) => {
  const ids = Array.isArray(req.body?.accountIds) ? req.body.accountIds.map(String).filter(Boolean) : [];
  const targetNodeId = String(req.body?.nodeId || '').trim();
  if (!ids.length) return res.status(400).json({ ok: false, error: '请先选择要换绑的账号' });
  if (!targetNodeId) return res.status(400).json({ ok: false, error: '请选择目标服务器节点' });

  const node = await db.getClusterNode(targetNodeId);
  if (!node) return res.status(404).json({ ok: false, error: '目标服务器节点不存在' });
  const isConsole = targetNodeId.toLowerCase().startsWith('desktop-') || String(node.nodeName || '').toLowerCase().startsWith('desktop-');
  if (isConsole || !node.enabled) {
    return res.status(400).json({ ok: false, error: `节点「${node.nodeName}」未启用或为纯管理控制台，禁止换绑入号` });
  }
  const timeoutMs = (clusterManager.config.heartbeatTimeoutSec || 45) * 1000;
  const isOnline = node.lastHeartbeatAt > 0 && (Date.now() - node.lastHeartbeatAt) <= timeoutMs;
  if (!isOnline || node.status === 'draining') {
    return res.status(400).json({ ok: false, error: `节点「${node.nodeName}」当前离线或处于排空维护中，禁止换绑入号` });
  }
  const currentCount = await db.countBoundAccountsByNode(targetNodeId);
  const targets = (accountStore.accounts || []).filter((a) => ids.includes(String(a.id)));
  const incomingActiveNew = targets.filter((a) => !a.disabled && !a.invalid && String(a.boundNodeId || '') !== targetNodeId).length;
  if (currentCount + incomingActiveNew > node.maxAccounts) {
    return res.status(400).json({
      ok: false,
      error: `目标节点「${node.nodeName}」剩余名额不足（当前 ${currentCount}/${node.maxAccounts}，本次新增启用号 ${incomingActiveNew} 个）`,
    });
  }
  const now = Date.now();
  const protectMin = Math.max(15, Number(clusterManager.config?.rebindProtectMinutes ?? 30));
  for (const acc of targets) {
    const prevNode = String(acc.boundNodeId || '');
    await db.setDoubaoAccountNode(acc.id, node.nodeId, node.nodeName, { isFailover: false });
    acc.boundNodeId = node.nodeId;
    acc.boundNodeName = node.nodeName;
    acc.boundAt = now;
    acc.homeNodeId = node.nodeId;
    acc.homeNodeName = node.nodeName;
    acc.failoverActive = false;
    if (prevNode !== node.nodeId && protectMin > 0) {
      await healthTracker.setRebindProtect(acc.id, now + protectMin * 60_000);
    }
  }
  _accountsQuotaCache.at = 0;
  res.json({ ok: true, updated: targets.length, nodeId: node.nodeId, nodeName: node.nodeName });
}));

app.post('/api/accounts/inspect-all', asyncRoute(async (req, res) => {
  const reqIds = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
  if (!reqIds.length) {
    return res.status(400).json({
      ok: false,
      error: '全池无差别巡检已禁用（防止同 IP 突发批量请求），请勾选不超过 5 个指定账号再重扫',
    });
  }
  if (reqIds.length > 5) {
    return res.status(400).json({
      ok: false,
      error: `单次手动重扫最多允许勾选 5 个账号（当前勾选了 ${reqIds.length} 个），其余账号请交由后台自动低频巡检`,
    });
  }
  const idSet = new Set(reqIds);
  const now = Date.now();
  let skippedWarmup = 0;
  const list = (accountStore.accounts || []).filter((a) => {
    if (!a || !a.cookies?.sessionid || a.invalid || a.disabled || !idSet.has(String(a.id))) return false;
    if (isAccountInSilentWarmup95m(a, now)) {
      skippedWarmup += 1;
      return false;
    }
    return true;
  });
  const results = [];
  let doubaoCount = 0;
  let larkCount = 0;
  let vipCount = 0;
  let discountCount = 0;
  let failedCount = 0;
  for (let i = 0; i < list.length; i += 1) {
    const acc = list[i];
    try {
      const out = await executeOnBoundNode(acc, 'inspect', {}, async () => ({
        profile: await accountInspector.inspectAccount(acc),
      }));
      const profile = out?.profile || accountInspector.getProfile(acc.id);
      if (profile?.accountKind === 'doubao') doubaoCount += 1;
      else if (profile?.accountKind === 'lark') larkCount += 1;
      if (profile?.isVip) vipCount += 1;
      if (profile?.hasDiscount) discountCount += 1;
      results.push({ id: acc.id, name: acc.name, ok: true, profile });
    } catch (e) {
      failedCount += 1;
      results.push({ id: acc.id, name: acc.name, ok: false, error: e.message });
    }
    if (i < list.length - 1) await new Promise((r) => setTimeout(r, 3_500 + Math.floor(Math.random() * 2_000)));
  }
  _accountsQuotaCache.at = 0;
  res.json({
    ok: true,
    skippedWarmup,
    summary: { total: list.length, skippedWarmup, doubaoCount, larkCount, vipCount, discountCount, failedCount },
    results,
  });
}));

app.get('/api/accounts/discounts', asyncRoute(async (_req, res) => {
  const accounts = (accountStore.accounts || []).filter((a) => a && !a.disabled);
  res.json({
    ok: true,
    discounts: accountInspector.getDiscountAccounts(accounts),
    expiringVips: accountInspector.getExpiringVipAccounts(accounts, 3),
    sweep: accountInspector.getSweepStatus(),
  });
}));

// ---------------- 自动养号 & 风控冷却自动复检 ----------------
app.get('/api/nurture/status', asyncRoute(async (_req, res) => {
  res.json({ ok: true, ...accountNurture.getStatus() });
}));

app.post('/api/nurture/config', asyncRoute(async (_req, res) => {
  return res.status(403).json({
    ok: false,
    error: '纯画布零对话防风控路线已硬锁，禁止开启后台对话闲聊',
  });
}));

app.post('/api/nurture/run-now', asyncRoute(async (_req, res) => {
  return res.status(410).json({
    ok: false,
    error: '纯画布零对话模式下已永久下线手动闲聊接口',
  });
}));

// ---------------- 清理执行池死信任务（全集群广播） ----------------
app.post('/api/system/clear-dead', asyncRoute(async (_req, res) => {
  const localOut = await clearLocalDeadLetters();
  let totalRemoved = Number(localOut.removed || 0);
  let nodesCleared = clusterManager.isConsoleOnly ? 0 : 1;
  const nodes = await clusterManager.listNodesEnriched().catch(() => []);
  const remoteWorkers = nodes.filter(
    (n) => n.online && n.enabled && !n.isConsoleOnly && String(n.nodeId) !== String(clusterManager.nodeId),
  );
  if (remoteWorkers.length > 0) {
    const settled = await Promise.allSettled(
      remoteWorkers.map((w) =>
        clusterManager.dispatchRemoteCommand({
          targetNodeId: w.nodeId,
          accountId: '__clear_dead__',
          action: 'clear_dead',
          payload: {},
          waitMs: 12_000,
        }),
      ),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) {
        nodesCleared += 1;
        totalRemoved += Number(s.value.removed || 0);
      }
    }
  }
  res.json({ ok: true, removed: totalRemoved, nodesCleared });
}));

// ---------------- 系统统一健康检查（主服务 / 执行器 / 签名服务 / 代理池 / 配额） ----------------
app.get('/api/system/health', asyncRoute(async (req, res) => {
  const net = require('node:net');
  const genTmp = path.join(PROJECT_ROOT, 'doubao_output', '.gen');
  const hbPath = path.join(genTmp, 'exec-pool-heartbeat.json');

  // 1) 执行器心跳
  let execPool = { ok: false, reason: '未检测到心跳文件' };
  try {
    const hb = JSON.parse(fs.readFileSync(hbPath, 'utf8'));
    const ageMs = Date.now() - Number(hb.at || 0);
    execPool = {
      ok: ageMs < 20_000 && hb.selfTest?.ok !== false,
      ageMs,
      ...hb,
    };
  } catch { /* ignore */ }

  // 2) 画布签名服务（端口 3009）
  const signServer = await new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.createConnection({ host: '127.0.0.1', port: 3009 });
    let settled = false;
    const done = (ok, err = '') => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ ok, port: 3009, latencyMs: Date.now() - t0, error: err });
    };
    sock.setTimeout(1500);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false, 'timeout'));
    sock.once('error', (e) => done(false, e.code || e.message));
  });

  // 3) 代理池诊断
  const proxyDiag = proxyPool.getDiagnostics();

  // 4) 配额概览
  let quotaSummary = null;
  try {
    const activeAccounts = (accountStore.accounts || []).filter((a) => !a.invalid && !a.disabled);
    const qs = await videoQuota.status({ accounts: activeAccounts });
    quotaSummary = {
      totalAccounts: (qs.accounts || []).length,
      remaining: (qs.summary || []).reduce((acc, s) => acc + Number(s.remaining || 0), 0),
      blockedCount: (qs.doubaoBlocks || []).length,
    };
  } catch { /* ignore */ }

  const accounts = (accountStore.accounts || []).filter((a) => a && !a.disabled);
  const discounts = accountInspector.getDiscountAccounts(accounts);
  const expiringVips = accountInspector.getExpiringVipAccounts(accounts, 3);
  const nurtureStatus = accountNurture.getStatus();
  const alerts = [];
  if (!clusterManager.isConsoleOnly) {
    if (!signServer.ok) alerts.push({ level: 'error', code: 'sign_down', message: `签名服务（3009）离线：${signServer.error || '不可达'}` });
    if (!execPool.ok) alerts.push({ level: 'error', code: 'exec_pool_down', message: `视频执行池异常：${execPool.reason || '心跳超时'}` });
  }
  if (quotaSummary && quotaSummary.totalAccounts > 0 && quotaSummary.blockedCount >= quotaSummary.totalAccounts) {
    alerts.push({ level: 'warn', code: 'all_blocked', message: '号池内所有账号均处于风控/额度冷却中，冷却到期将自动复检' });
  }
  if (discounts.length > 0) {
    const minPrice = discounts[0].lowestPriceYuan;
    alerts.push({ level: 'promo', code: 'discounts_found', message: `发现 ${discounts.length} 个特惠降价账号（最低 ¥${minPrice}），可筛选导出后充值开 Seedance 2.5` });
  }
  if (expiringVips.length > 0) {
    alerts.push({ level: 'warn', code: 'vip_expiring', message: `有 ${expiringVips.length} 个会员账号将在 3 天内到期，请注意续费或换号` });
  }
  const clusterNodes = await clusterManager.listNodesEnriched().catch(() => []);
  const circuitNodes = clusterNodes.filter((n) => n.displayStatus === 'circuit_open');
  if (circuitNodes.length > 0) {
    const names = circuitNodes.map((n) => `${n.nodeName}(剩${n.circuitRemainingMin || 0}分)`).join('、');
    alerts.push({ level: 'error', code: 'node_circuit_open', message: `节点 IP 熔断中，已暂停派单：${names}` });
  }
  if (clusterManager.ipDriftAlert && Date.now() - clusterManager.ipDriftAlert.at < 2 * 3600_000) {
    alerts.push({
      level: 'warn',
      code: 'ip_drift',
      message: `节点 ${clusterManager.nodeName} 出口 IP 发生变化（${clusterManager.ipDriftAlert.oldIp} → ${clusterManager.ipDriftAlert.newIp}），已自动进入新 IP 静默保护`,
    });
  }
  alerts.push(...protocolMonitor.getAlerts());

  const overallOk = clusterManager.isConsoleOnly ? true : (execPool.ok && signServer.ok);
  // 未登录外部请求仅返回基础存活状态，严禁向公网泄露手机号、特惠账号清单与服务器公网 IP
  if (!req.authUser) {
    return res.json({
      ok: true,
      healthy: overallOk,
      now: Date.now(),
      server: { ok: true, uptimeSec: Math.round(process.uptime()) },
      signServer: { ok: Boolean(signServer.ok), port: 3009, latencyMs: signServer.latencyMs || 0 },
      execPool: { ok: Boolean(execPool.ok), selfTest: execPool.selfTest ? { ok: execPool.selfTest.ok, detail: execPool.selfTest.detail } : null },
      alerts: [],
    });
  }
  res.json({
    ok: true,
    healthy: overallOk,
    now: Date.now(),
    server: { ok: true, pid: process.pid, uptimeSec: Math.round(process.uptime()) },
    execPool,
    signServer,
    proxyPool: proxyDiag,
    quota: quotaSummary,
    discounts,
    expiringVips,
    sweep: accountInspector.getSweepStatus(),
    nurture: nurtureStatus,
    protocol: protocolMonitor.getStatus(),
    alerts,
  });
}));

// ---------------- 接码平台（四方 SMS） ----------------

// 查看/更新接码配置，不泄露完整 token
app.get('/api/sms/status', (_req, res) => res.json({ ok: true, ...smsReceiver.config() }));

app.post('/api/sms/config', asyncRoute(async (req, res) => {
  const { baseUrl, token } = req.body || {};
  if (baseUrl) smsReceiver.baseUrl = String(baseUrl).replace(/\/$/, '');
  if (token) smsReceiver.token = String(token);
  res.json({ ok: true, ...smsReceiver.config() });
}));

// 手动拉取一次：立即从平台取出匹配的验证码（供前端预览/调试）
app.post('/api/sms/fetch', asyncRoute(async (req, res) => {
  const { phone, since, brand } = req.body || {};
  const logs = [];
  res.locals.logs = logs;
  smsReceiver.setLogger((line) => logs.push(line));
  const messages = await smsReceiver.fetchMessages();
  const { pickCode } = require('./sms-receiver');
  const hit = pickCode(messages, { phone: phone || '', since: Number(since) || 0, brand });
  logs.push(`[接码] 平台共 ${messages.length} 条短信`);
  if (!hit) {
    res.json({ ok: true, found: false, count: messages.length, logs });
    return;
  }
  res.json({ ok: true, found: true, count: messages.length, ...hit, logs });
}));

// ---------------- 飞书接码登录 ----------------

/** ResetDevice：重置某手机号的独立设备指纹（被风控标记后使用，下次登录生成全新设备）。 */
app.post(
  '/api/feishu/reset-device',
  asyncRoute(async (req, res) => {
    const { phone } = req.body || {};
    if (!phone) throw new LoginError('缺少手机号', 'INVALID_PHONE');
    const reset = await resetDeviceState(phone);
    res.json({ ok: true, reset, logs: [reset ? `[设备] 已重置 ${phone} 的设备指纹` : '[设备] 该号暂无设备状态文件'] });
  }),
);

app.post(
  '/api/feishu/send-code',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯管理控制台或未启用，已禁止在本机发起飞书登录请求' });
    }
    const { phone } = req.body || {};
    const logs = [];
    res.locals.logs = logs;
    const client = new FeishuPassport({
      phone,
      logger: (line) => logs.push(line),
      proxyProvider: () => proxyPool.acquire(),
      onProxyResult: (url, ok) => (ok ? proxyPool.reportSuccess(url) : proxyPool.reportFailure(url)),
    });
    let keepAlive = false;
    try {
      await client.credential(phone);
      await client.applyCode();
      const sessionId = createFeishuSession(client, phone, 'verify', [], { sentAt: Date.now() });
      keepAlive = true;
      logs.push('[成功] 飞书验证码已发送，请在 10 分钟内完成校验');
      const smsConfig = smsReceiver.config();
      res.json({ ok: true, status: 'sent', sessionId, autoCodeAvailable: smsConfig.tokenSet, logs });
    } finally {
      if (!keepAlive) await client.close?.().catch?.(() => {});
    }
  }),
);

app.post(
  '/api/feishu/login',
  asyncRoute(async (req, res) => {
    const { sessionId, code, auto = false, timeoutMs } = req.body || {};
    const session = takeFeishuSession(sessionId, 'verify');
    const logs = [];
    res.locals.logs = logs;
    session.client.setLogger((line) => logs.push(line));
    smsReceiver.setLogger((line) => logs.push(line));
    let usedCode = code;
    try {
      if (auto || !usedCode) {
        logs.push('[接码] 自动接码模式：等待飞书验证码短信');
        smsReceiver.setLogger((line) => logs.push(line));
        const hit = await smsReceiver.waitForCode({
          phone: session.phone,
          since: session.sentAt || session.createdAt,
          brand: '豆包|飞书|lark|feishu',
          timeoutMs: Number(timeoutMs) || 90_000,
          intervalMs: 2000,
        });
        usedCode = hit.code;
        logs.push(`[接码] 自动获取到验证码 ${usedCode}（来源 ${hit.simnum || '?'}）`);
      }
      const data = await session.client.verifyCode(usedCode);
      const users = parseFeishuUsers(data);
      if (!users.length) throw new LoginError('验证码通过，但未返回可登录的飞书账号', 'NO_USER');
      session.step = 'select';
      session.users = users;
      feishuSessions.set(session.id, session);
      logs.push(`[信息] 该手机号关联 ${users.length} 个飞书账号，请选择`);
      res.json({
        ok: true,
        status: 'need_select',
        sessionId: session.id,
        logs,
        accounts: users.map((u) => ({
          index: u.index,
          name: u.name,
          avatar: u.avatar,
          type: u.tenantName || u.type,
          userId: u.userId,
        })),
      });
    } catch (err) {
      feishuSessions.delete(session.id);
      throw err;
    }
  }),
);

app.post(
  '/api/feishu/select',
  asyncRoute(async (req, res) => {
    const { sessionId, userId, index } = req.body || {};
    const session = takeFeishuSession(sessionId, 'select');
    const logs = [];
    res.locals.logs = logs;
    session.client.setLogger((line) => logs.push(line));
    let chosen = null;
    if (userId) {
      chosen = session.users.find((u) => u.userId === String(userId));
    } else {
      chosen = session.users[Number(index)];
    }
    if (!chosen) throw new LoginError('选择的飞书账号不存在', 'BAD_INDEX');
    try {
      const data = await session.client.selectAccount(chosen.userId);
      const entered = (data?.step_info?.user_list || [])
        .map((item) => ({
          userId: String(item.user?.id || ''),
          suiteSessionKey: item.suite_session_key || '',
          logoutToken: item.logout_token || '',
          deviceLoginId: item.device_login_id || '',
        }))
        .find((item) => item.userId === chosen.userId);
      const saved = await feishuStore.upsert({
        userId: chosen.userId,
        name: chosen.name,
        avatar: chosen.avatar,
        tenantId: chosen.tenantId,
        tenantName: chosen.tenantName,
        suiteSessionKey: entered?.suiteSessionKey || chosen.suiteSessionKey,
        logoutToken: entered?.logoutToken || chosen.logoutToken,
        deviceLoginId: entered?.deviceLoginId || chosen.deviceLoginId,
        // 保留登录全程的完整 Cookie 罐：飞书 web SSO 可能要求比 suite_session_key 更全的登录态
        // CookieJar 必须调用 toJSON()；直接展开只会得到内部 Map，落库后是空对象
        cookies: typeof session.client.cookies?.toJSON === 'function'
          ? session.client.cookies.toJSON()
          : { ...(session.client.cookies || {}) },
      }, { loginMethod: 'feishu_sms' });
      // 限制校验：同一手机号最多 29 个飞书账号（超出拒绝并提示原因）
      const phone = normalizePhone(session.phone);
      loginRecords.ensureAllowed({
        phone,
        platform: 'feishu',
        userId: chosen.userId,
        candidateName: chosen.name,
      });
      await loginRecords
        .record({
          phone,
          platform: 'feishu',
          userId: chosen.userId,
          name: chosen.name,
          avatar: chosen.avatar,
          loginMethod: 'feishu_sms',
        })
        .catch((err) => logs.push(`[信息] 会话记录写入失败：${err.message}`));
      feishuSessions.delete(session.id);
      logs.push(`[成功] 飞书登录完成：${saved.name}（session key 已保存）`);
      res.json({ ok: true, status: 'success', logs, account: saved, sessionKey: saved.suiteSessionKey });
    } catch (err) {
      throw err;
    }
  }),
);

// 统一台账（飞书号 + 豆包号）分页列表：分页 / 筛选 / 搜索 / 排序全部在 DB 查询里完成，
// 前端只接收「当前页数据 + 总数 + 分页信息」，不再全量拉取后本地切片。
// 页码越界、每页数量异常、总页数计算都在这里兜底。
const LEDGER_DAY_MS = 24 * 60 * 60 * 1000;

const safeJsonParse = (text, fallback) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

app.get(
  '/api/ledger',
  asyncRoute(async (req, res) => {
    const q = req.query || {};
    // 每页数量异常兜底：非法 / 非正数回退 20，超出上限截到 200
    let pageSize = Number.parseInt(q.pageSize, 10);
    if (!Number.isInteger(pageSize) || pageSize <= 0) pageSize = 20;
    pageSize = Math.min(pageSize, 200);
    // 页码异常兜底：非法 / 小于 1 回到第 1 页
    let page = Number.parseInt(q.page, 10);
    if (!Number.isInteger(page) || page < 1) page = 1;

    const filters = {
      platform: q.platform === 'feishu' || q.platform === 'doubao' ? q.platform : '',
      method: String(q.method || '').trim(),
      phone: String(q.phone || '').trim(),
      hasPhone: q.hasPhone === 'yes' || q.hasPhone === 'no' ? q.hasPhone : '',
      session: q.session === 'valid' || q.session === 'invalid' ? q.session : '',
      source: String(q.source || '').trim(),
      keyword: String(q.keyword || '').trim(),
      watermark: ['done', 'pending', 'failed'].includes(q.watermark) ? q.watermark : '',
    };

    const total = await db.countLedgerRows(filters);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    // 页码越界（数据变少 / 跳页超过末页）：收敛到最后一页再查
    if (page > totalPages) page = totalPages;

    const [rows, stats] = await Promise.all([
      db.listLedgerPage(filters, pageSize, (page - 1) * pageSize),
      db.stats(),
    ]);

    // 登录方式 / 最近登录：loginRecords 常驻内存，只为当前页几十行做关联，
    // 不影响「分页在 DB 完成」——排序用的是 DB 里的 updated_at。
    const loginMap = new Map();
    for (const r of loginRecords.records) {
      if (r && r.platform && r.userId) loginMap.set(`${r.platform}:${r.userId}`, r);
    }
    const now = Date.now();
    // 统计今日各账号 Seedance 2.5 成功出片数（供会员账本展示）
    const v25TodayByAcc = new Map();
    const doubaoBlocksMap = await videoQuota.doubaoBlocks(now).catch(() => ({}));
    const memAccById = new Map((accountStore.accounts || []).map((a) => [String(a.id), a]));
    try {
      const cnTodayStart = new Date(new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10) + 'T00:00:00+08:00').getTime();
      const recent = await videoTasks.list({ limit: 300 });
      for (const t of recent.tasks || []) {
        if (!t || !/2\.5/.test(String(t.model || ''))) continue;
        if (!['done', 'success'].includes(String(t.status || ''))) continue;
        const ts = Number(t.completedAt || t.updatedAt || t.createdAt || 0);
        if (ts < cnTodayStart) continue;
        const aid = String(t.accountId || '');
        if (aid) v25TodayByAcc.set(aid, (v25TodayByAcc.get(aid) || 0) + 1);
      }
    } catch { /* ignore */ }

    const ledgerRows = rows.map((row) => {
      const login = loginMap.get(`${row.platform}:${row.user_id}`) || null;
      if (row.platform === 'feishu') {
        return {
          key: `feishu:${row.user_id}`,
          platform: 'feishu',
          userId: String(row.user_id || ''),
          name: row.name || '未命名账号',
          phone: String(row.phone || (login && login.phone) || ''),
          com: row.com || '',
          sessionValid: Boolean(row.suite_session_key),
          sessionLabel: row.suite_session_key ? '已授权' : '无会话',
          expiresAt: '',
          remainingDays: null,
          cookieCount: null,
          // 登录方式以账号表 login_method 为准（入口写入，保活/重授权不覆盖）
          method: row.login_method || '',
          methodLabel: row.login_method
            ? (METHOD_LABELS[row.login_method] || row.login_method)
            : (login && (login.methodLabel || login.loginMethod)) || '',
          loggedAt: (login && login.loggedAt) || '',
          note: row.tenant_name || '',
          phoneCount: Number(row.phone_count) || 0,
          source: row.source || '',
          raw: {
            userId: row.user_id,
            name: row.name,
            avatar: row.avatar,
            tenantName: row.tenant_name,
            com: row.com,
            phone: row.phone,
            source: row.source,
            hasSession: Boolean(row.suite_session_key),
          },
        };
      }
      // 豆包号：会话有效性由 sid_guard 剩余窗口推导（与 /api/accounts 同口径）
      const cookies = safeJsonParse(row.cookies, {});
      const guard = parseSidGuard(cookies.sid_guard);
      const expiresAtMs = guard ? guard.expiresAt : null;
      const remainingMs = expiresAtMs ? expiresAtMs - now : null;
      const sessionValid = remainingMs === null ? !row.invalid : remainingMs > 0;
      const larkRaw = safeJsonParse(row.lark, null);
      const lark = larkRaw && larkRaw.expiresAt
        ? {
            has: true,
            expiresAt: new Date(larkRaw.expiresAt).toISOString(),
            remainingDays: Math.max(
              0,
              Math.round(((larkRaw.expiresAt - now) / LEDGER_DAY_MS) * 10) / 10,
            ),
          }
        : { has: false };
      const prof = accountInspector.getProfile(row.acc_id || '');
      const nst = accountNurture.getAccountState(row.acc_id || '');
      const memAcc = memAccById.get(String(row.acc_id || '')) || null;
      const blk = doubaoBlocksMap[String(row.acc_id || row.user_id || '')] || null;
      const remDays = remainingMs === null ? null : Math.max(0, Math.round((remainingMs / LEDGER_DAY_MS) * 10) / 10);
      const health = healthTracker.compute({
        acc: memAcc || { id: row.acc_id, invalid: Boolean(row.invalid), cookies, watermarkStatus: row.watermark_status, createdAt: row.created_at },
        nurtureState: nst,
        doubaoBlock: blk,
        sessionRemainingDays: remDays,
      });
      const accountKind = (prof && (prof.accountKind === 'doubao' || prof.accountKind === 'lark'))
        ? prof.accountKind
        : (lark.has ? 'lark' : 'doubao');
      return {
        key: `doubao:${row.user_id || row.cookie_file || row.name || ''}`,
        platform: 'doubao',
        accId: String(row.acc_id || ''),
        userId: String(row.user_id || ''),
        name: row.name || '未命名账号',
        phone: String(row.phone || (login && login.phone) || ''),
        doubaoMobile: prof?.doubaoMobile || '',
        boundNodeId: memAcc?.boundNodeId || '',
        boundNodeName: memAcc?.boundNodeName || '',
        health,
        accountKind,
        subscription: prof ? {
          isVip: Boolean(prof.isVip),
          canSeedance25: Boolean(prof.canSeedance25),
          tierName: prof.tierName || '免费体验',
          expiresAt: prof.expiresAt || 0,
          expiresAtText: prof.expiresAtText || '',
          vipDaysLeft: prof.vipDaysLeft ?? null,
          vipRemainingMs: prof.vipRemainingMs || 0,
          vipRemainingText: prof.vipRemainingText || '',
          vipExpiringSoon: Boolean(prof.vipExpiringSoon),
          vipExpired: Boolean(prof.vipExpired),
          pool: prof.pool || 'seedance_2.0_fast',
          v25UsedToday: v25TodayByAcc.get(String(row.acc_id || '')) || 0,
          stdMonthlyYuan: prof.stdMonthlyYuan || 68,
          lowestPriceYuan: prof.lowestPriceYuan || 68,
          hasDiscount: Boolean(prof.hasDiscount),
          discountLabel: prof.discountLabel || '',
          checkedAt: prof.checkedAt || 0,
        } : null,
        nurture: nst ? {
          lastNurtureAt: nst.lastNurtureAt || 0,
          lastNurtureOk: Boolean(nst.lastNurtureOk),
          dayCount: nst.dayKey === new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10) ? Number(nst.dayCount || 0) : 0,
          lastQuestion: nst.lastQuestion || '',
          recentLogs: Array.isArray(nst.recentLogs) ? nst.recentLogs : [],
        } : null,
        com: row.com || '',
        sessionValid,
        sessionLabel: row.invalid ? '已失效' : sessionValid ? '有效' : '未知',
        expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : '',
        remainingDays: remainingMs === null ? null : Math.max(0, Math.round((remainingMs / LEDGER_DAY_MS) * 10) / 10),
        cookieCount: Number(row.cookie_count) || 0,
        method: row.login_method || '',
        methodLabel: row.login_method
          ? (METHOD_LABELS[row.login_method] || row.login_method)
          : (login && (login.methodLabel || login.loginMethod)) || '',
        loggedAt: (login && login.loggedAt) || '',
        note: lark.has ? `飞书令牌剩 ${lark.remainingDays} 天` : '',
        phoneCount: Number(row.phone_count) || 0,
          source: row.source || '',
          loginMethod: row.login_method || '',
          keepaliveEligible: isSmsKeepaliveAccount(
            { id: row.acc_id, loginMethod: row.login_method, lark, accountKind: prof?.accountKind },
            accountInspector,
          ),
          watermarkStatus: row.watermark_status || '',
          // 保活信息：上次保活时间 / 下次计划保活时间 / 保活错误
          lastKeepaliveAt: Number(row.last_keepalive_at) || 0,
          nextDueAt: Number(row.next_due_at) || 0,
          keepaliveError: row.last_error || '',
        watermarkAt: row.watermark_at ? new Date(row.watermark_at).toISOString() : null,
        raw: {
          userId: row.user_id,
          name: row.name,
          avatar: row.avatar,
          invalid: Boolean(row.invalid),
          com: row.com,
          phone: row.phone,
          source: row.source,
          watermarkStatus: row.watermark_status || '',
          watermarkAt: row.watermark_at || 0,
          lark,
        },
      };
    });

    // 豆包号附带 Seedance 2.0 Fast 配额（已用 / 剩余）：只对当前页的豆包号批量查一次，
    // 避免 N+1；周期（日/周）由账号登录方式决定，resetAt 为该周期重置时间。
    try {
      const doubaoRows = ledgerRows.filter((r) => r.platform === 'doubao');
      if (doubaoRows.length) {
        const quotaList = await videoQuota.describeMany(
          doubaoRows.map((r) => ({ accId: r.accId, loginMethod: r.loginMethod, accountKind: r.accountKind, name: r.name })),
        );
        const quotaMap = new Map(quotaList.map((q) => [String(q.accountId || ''), q]));
        for (const r of doubaoRows) {
          const q = quotaMap.get(String(r.accId || ''));
          r.quota = q
            ? {
                label: q.quotaLabel,
                period: q.period,
                limit: q.limit,
                used: q.used,
                inFlight: q.inFlight,
                remaining: q.remaining,
                paused: q.paused,
                resetAt: q.resetAt,
                periodKey: q.periodKey,
                // 豆包侧风控标记：本地有额度也不能提交，必须让前端看得出来
                blocked: Boolean(q.doubaoBlocked),
                blockedUntil: Number(q.doubaoBlockedUntil) || 0,
                blockedReason: String(q.doubaoBlockReason || ''),
              }
            : null;
        }
      }
    } catch (e) {
      // 配额查询失败不影响账号列表本身
      console.error(`[ledger] 附带配额信息失败：${e.message}`);
    }

    res.json({
      ok: true,
      rows: ledgerRows,
      total,
      page,
      pageSize,
      totalPages,
      feishuCount: stats.feishu,
      doubaoCount: stats.doubao,
    });
  }),
);

app.get(
  '/api/feishu/accounts',
  asyncRoute(async (_req, res) => {
    // cookies 只在服务端做授权用（auto-scan 要完整 Cookie 罐），不下发到浏览器：
    // 2000+ 条 × 每条约 1KB 的 Cookie 串会让这个接口变成几 MB 的响应。
    const accounts = feishuStore.list().map(({ cookies, ...rest }) => rest);
    let stats = null;
    try {
      stats = await db.overviewCounts();
    } catch {
      /* 统计失败不影响列表本身 */
    }
    res.json({ ok: true, accounts, total: stats ? stats.feishuTotal : accounts.length, stats });
  }),
);

// 飞书 → 豆包绑定关系：auto-scan 落库的显式绑定 + 旧数据 lark 令牌推断
app.get(
  '/api/accounts/bindings',
  asyncRoute(async (_req, res) => {
    const map = new Map();
    for (const b of await db.listBindings()) map.set(b.feishuUserId, b);
    for (const a of accountStore.list()) {
      const uid = a.lark?.larkUid;
      if (uid && !map.has(uid)) {
        map.set(uid, {
          feishuUserId: uid,
          doubaoUserId: a.userId,
          phone: '',
          source: 'lark_token',
          createdAt: 0,
        });
      }
    }
    res.json({ ok: true, bindings: [...map.values()] });
  }),
);

app.post(
  '/api/feishu/delete',
  asyncRoute(async (req, res) => {
    const removed = await feishuStore.remove(String((req.body || {}).userId || ''));
    if (!removed) throw new LoginError('飞书账号不存在', 'NO_ACCOUNT');
    res.json({ ok: true, accounts: feishuStore.list() });
  }),
);

app.post('/api/feishu/cancel', (req, res) => {
  const id = String((req.body || {}).sessionId || '');
  feishuSessions.delete(id);
  res.json({ ok: true });
});

// ---------------- 飞书网页注册（ug_register，依据 exe 逆向） ----------------

app.post(
  '/api/feishu-web/send-code',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯管理控制台或未启用，已禁止在本机发起飞书网页注册请求' });
    }
    const { phone } = req.body || {};
    const logs = [];
    res.locals.logs = logs;
    const client = new FeishuWebRegister({
      logger: (line) => logs.push(line),
      phone,
      deviceFile: path.join(DEVICE_DIR, `feishu_web_device_${String(phone).replace(/\D/g, '')}.txt`),
      proxyProvider: () => proxyPool.acquire(),
      onProxyResult: (url, ok) => (ok ? proxyPool.reportSuccess(url) : proxyPool.reportFailure(url)),
    });
    try {
      const cookies = await client.sendCode(phone);
      const sessionId = createWebRegisterSession(client, phone, Date.now());
      logs.push(`[成功] Web 注册验证码已发送（Cookie ${Object.keys(cookies).length} 个）`);
      res.json({
        ok: true,
        status: 'sent',
        sessionId,
        sentAt: Date.now(),
        autoCodeAvailable: smsReceiver.config().tokenSet,
        deviceId: client.deviceId,
        logs,
      });
    } catch (err) {
      logs.push(`[失败] ${err.message}`);
      throw err;
    }
  }),
);

app.post(
  '/api/feishu-web/register',
  asyncRoute(async (req, res) => {
    const { sessionId, code, auto = false, timeoutMs } = req.body || {};
    const session = takeWebRegisterSession(sessionId);
    const client = session.client;
    const logs = [];
    res.locals.logs = logs;
    client.setLogger((line) => logs.push(line));
    smsReceiver.setLogger((line) => logs.push(line));
    let usedCode = code;
    try {
      if (auto || !usedCode) {
        logs.push('[接码] 自动接码模式：等待飞书注册验证码短信');
        const hit = await smsReceiver.waitForCode({
          phone: session.phone,
          since: session.sentAt || session.createdAt,
          brand: '飞书|lark|feishu|豆包',
          timeoutMs: Number(timeoutMs) || 180_000,
          intervalMs: 2000,
        });
        usedCode = hit.code;
        logs.push(`[接码] 自动获取到验证码 ${usedCode}（来源 ${hit.simnum || '?'}）`);
      }
      const result = await client.register(usedCode);
      webRegisterSessions.delete(sessionId);
      logs.push(`[成功] 飞书 Web 注册完成：user_id=${result.userId || '?'}，已获取 session Cookie`);
      res.json({
        ok: true,
        status: 'registered',
        ...result,
        logs,
      });
    } catch (err) {
      webRegisterSessions.delete(sessionId);
      logs.push(`[失败] ${err.message}`);
      throw err;
    }
  }),
);

app.post('/api/feishu-web/cancel', (req, res) => {
  webRegisterSessions.delete(String((req.body || {}).sessionId || ''));
  res.json({ ok: true });
});

app.post('/api/feishu-web/device/reset', asyncRoute(async (_req, res) => {
  const client = new FeishuWebRegister({
    deviceFile: path.join(DEVICE_DIR, 'feishu_web_device.txt'),
    proxyProvider: () => proxyPool.acquire(),
    onProxyResult: (url, ok) => (ok ? proxyPool.reportSuccess(url) : proxyPool.reportFailure(url)),
  });
  const deviceId = await client.resetDevice();
  res.json({ ok: true, deviceId });
}));

// ---------------- 飞书扫豆包码登录豆包 ----------------

app.post(
  '/api/feishu-qr/start',
  asyncRoute(async (req, res) => {
    if (clusterManager && (clusterManager.isConsoleOnly || !clusterManager.isEnabled())) {
      return res.status(403).json({ ok: false, error: '当前节点为纯管理控制台或未启用，已禁止在本机发起飞书扫码登录' });
    }
    const logs = [];
    res.locals.logs = logs;
    const { cookieFile = DEFAULT_COOKIE_FILE } = req.body || {};
    resolveCookieFile(cookieFile);
    const state = await feishuQrLogin.start({ cookieFile });
    logs.push('[步骤] 请在已登录的飞书里打开授权链接，授权后把回跳地址粘贴回来');
    res.json({ ok: true, status: 'ready', ...state, logs });
  }),
);

app.post(
  '/api/feishu-qr/exchange',
  asyncRoute(async (req, res) => {
    const logs = [];
    res.locals.logs = logs;
    const { url, state, cookieFile = DEFAULT_COOKIE_FILE } = req.body || {};
    const data = await feishuQrLogin.exchange({ url, state, cookieFile });
    logs.push(`[成功] 飞书授权换豆包会话完成：${data.user.name || data.user.userId}`);
    res.json({ ok: true, ...data, logs });
  }),
);

app.post(
  '/api/feishu-qr/security/start',
  asyncRoute(async (_req, res) => {
    const data = await feishuQrLogin.securityStart();
    res.json({ ok: true, ...data });
  }),
);

app.post(
  '/api/feishu-qr/security/confirm',
  asyncRoute(async (_req, res) => {
    const data = await feishuQrLogin.securityConfirm();
    res.json({ ok: true, ...data });
  }),
);

app.post('/api/feishu-qr/cancel', (_req, res) => {
  feishuQrLogin.reset();
  res.json({ ok: true });
});

// 最近一次落盘的 Cookie，便于刷新页面后继续使用
app.get(
  '/api/cookies/latest',
  asyncRoute(async (req, res) => {
    const file = resolveCookieFile(req.query.file || DEFAULT_COOKIE_FILE);
    try {
      const [raw, stat] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)]);
      const cookies = JSON.parse(raw);
      res.json({
        ok: true,
        exists: true,
        file,
        fileName: path.basename(file),
        updatedAt: stat.mtime.toISOString(),
        cookieCount: Object.keys(cookies).length,
        cookies,
      });
    } catch {
      res.json({ ok: true, exists: false, file, fileName: path.basename(file) });
    }
  }),
);

app.get(
  '/api/cookies/download',
  asyncRoute(async (req, res) => {
    const file = resolveCookieFile(req.query.file || DEFAULT_COOKIE_FILE);
    if (!fs.existsSync(file)) throw new LoginError('还没有保存过 Cookie', 'NO_COOKIE_FILE');
    res.download(file);
  }),
);

// ---------------- 本地视频产物（成品预览） ----------------

const MEDIA_DIR = path.join(PROJECT_ROOT, 'doubao_output');
if (fs.existsSync(MEDIA_DIR)) {
  app.use('/media', express.static(MEDIA_DIR, { maxAge: '5m', fallthrough: true }));
}
// 跨节点 /media/ 兜底：若本机磁盘无该文件（例如本地控制台或另一台节点打开了尚未上传 OSS 的云机本地视频），自动重定向至实际生成节点的 /media/
app.get('/media/:filename', asyncRoute(async (req, res) => {
  const fname = path.basename(String(req.params.filename || '').trim());
  if (!fname) return res.status(404).end();
  const relUrl = `/media/${fname}`;
  try {
    const r = await db.pool.query(
      `SELECT assigned_node_id, output_url, params FROM dl_video_tasks
       WHERE output_url = $1 OR output_url LIKE $2
       ORDER BY id DESC LIMIT 1`,
      [relUrl, `%/${fname}%`],
    );
    const row = r.rows[0];
    if (row) {
      if (row.output_url && /^https?:\/\//i.test(row.output_url)) {
        return res.redirect(302, row.output_url);
      }
      const p = typeof row.params === 'string' ? JSON.parse(row.params) : (row.params || {});
      if (p?.extra?.oss?.url && /^https?:\/\//i.test(p.extra.oss.url)) {
        return res.redirect(302, p.extra.oss.url);
      }
      if (row.assigned_node_id && String(row.assigned_node_id) !== String(clusterManager.nodeId)) {
        const node = await db.getClusterNode(row.assigned_node_id).catch(() => null);
        const pubIp = String(node?.hostInfo?.publicIp || '').trim();
        if (pubIp) {
          return res.redirect(302, `http://${pubIp}:${PORT}/media/${encodeURIComponent(fname)}`);
        }
      }
    }
  } catch { /* ignore */ }
  return res.status(404).json({ ok: false, error: '媒体文件不存在' });
}));

// ---------------- 生产模式：托管前端构建产物 ----------------
const WEB_DIST = path.resolve(__dirname, '../web/dist');
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST, { index: false }));
  // SPA 兜底：仅限前端页面路径；/api/、/assets/、/media/、/v1/ 不存在时必须返回标准 404
  app.get(/^\/(?!api\/|assets\/|media\/|v1\/).*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
}

app.use((req, res) => {
  res.status(404).json({ ok: false, code: 'NOT_FOUND', error: `接口不存在：${req.method} ${req.path}` });
});

app.use((err, _req, res, _next) => {
  const business = err instanceof LoginError || err.isBusiness === true;
  let status = business ? 400 : 500;
  let code = business ? err.code || 'LOGIN_ERROR' : 'INTERNAL_ERROR';
  // 非业务异常也要给出可读原因（如浏览器启动超时），否则页面只能看到「服务端内部错误」无法排查
  let message = business ? err.message : err?.message || '服务端内部错误';

  if (err && err.name === 'SmsTimeoutError') {
    status = 408;
    code = 'SMS_TIMEOUT';
    message = err.message;
  } else if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    status = 504;
    code = 'TIMEOUT';
    message = '请求上游超时，请检查网络或代理';
  } else if (!business) {
    const causeCode = (err && err.cause && err.cause.code) || err.code || '';
    if (['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(causeCode)) {
      status = 502;
      code = 'NETWORK';
      message =
        causeCode === 'ECONNREFUSED'
          ? '连接被拒绝，请检查代理地址与端口是否正确'
          : '无法连接 accounts.doubao.com，请检查网络或代理设置';
    }
  }
  if (!business) console.error('[error]', err);

  const body = { ok: false, code, error: message };
  if (res.locals && Array.isArray(res.locals.logs) && res.locals.logs.length) {
    body.logs = res.locals.logs;
  }
  if (err instanceof CaptchaRequired) body.descUrl = err.descUrl;
  res.status(status).json(body);
});

// 端口被占（多为计划任务每分钟重复拉起的多余实例）：静默退出，不弹未捕获异常窗。
const server = app.listen(PORT, () => {
  console.log(`豆包登录 API 已启动：http://localhost:${PORT}（+${Date.now() - BOOT_T0}ms）`);
  console.log(`Cookie 保存目录：${COOKIE_DIR}`);

  if (!clusterManager.isConsoleOnly) {
    // 上次进程被杀时残留的配额预留先释放，避免账号被永久占用一个额度。
    videoQuota.releaseExpired().catch((e) => console.error(`[video-quota] 清理残留预留失败：${e.message}`));

    // 视频任务自愈：仅工作节点驱动执行中阶段（纯管理控制台不参与任务自愈轮询）。
    setTimeout(async () => {
      await videoSettingsReady;
      const n = await drivePendingVideoTasks();
      if (n) console.log(`[video-gen] 重启自愈：${n} 个进行中的视频任务已重新驱动`);
    }, 15000);
    const autoDriveTimer = setInterval(async () => {
      await videoSettingsReady;
      drivePendingVideoTasks();
    }, AUTO_DRIVE_TICK_MS);
    autoDriveTimer.unref();
  }
});

// 端口被占（多为计划任务每分钟重复拉起的多余实例）：静默退出，不弹未捕获异常窗。
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    // 已有健康实例在跑（计划任务每分钟重复触发会拉起多余实例），静默退出即可。
    console.log(`[boot] 端口 ${PORT} 已被占用，检测到已有实例在运行，本实例退出。`);
    process.exit(0);
  }
  console.error('[boot] 服务启动失败：', err);
  process.exit(1);
});
