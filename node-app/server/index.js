'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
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
const { SessionKeeper } = require('./session-keeper');
const { AccountStore } = require('./accounts');
const { QrLoginManager } = require('./qr-login');
const { FeishuPassport, FeishuSessionStore, parseFeishuUsers } = require('./feishu-login');
const { FeishuQrLogin } = require('./feishu-qr-login');
const { LoginRecordStore, normalizePhone } = require('./login-records');

const app = express();
const PORT = Number(process.env.PORT || 3001);
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const COOKIE_DIR = process.env.COOKIE_DIR
  ? path.resolve(process.env.COOKIE_DIR)
  : PROJECT_ROOT;
const DEFAULT_COOKIE_FILE = 'doubao_cookies.json';

app.disable('x-powered-by');
app.use(cors());
app.use(express.json({ limit: '64kb' }));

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
}, 60 * 1000).unref();

/** 飞书接码登录的中间会话（发码 → 校验 → 选账号），与豆包短信会话隔离。 */
const feishuSessions = new Map();
const FEISHU_SESSION_TTL = 10 * 60 * 1000;

function createFeishuSession(client, phone, step, users = []) {
  const id = crypto.randomUUID();
  feishuSessions.set(id, { id, client, phone, step, users, createdAt: Date.now() });
  return id;
}

function takeFeishuSession(id, expectedStep) {
  const item = feishuSessions.get(String(id || ''));
  if (!item || (expectedStep && item.step !== expectedStep)) {
    throw new LoginError('飞书登录会话已失效，请重新获取验证码', 'SESSION_EXPIRED');
  }
  return item;
}

const feishuStore = new FeishuSessionStore(path.join(PROJECT_ROOT, 'feishu_sessions.json'));
feishuStore.load().catch((err) => {
  console.error('[feishu] 会话库加载失败：', err.message);
});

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

function makeClient({ proxy, timeout, cookies }) {
  return new PassportClient({
    proxy: proxy || '',
    timeout: timeout || 20,
    cookies: cookies || undefined,
    transport: TRANSPORT,
    profileDir: BROWSER_PROFILE,
  });
}

// ---------------- 会话保活（参考豆包客户端的滑动续期机制） ----------------

const keeper = new SessionKeeper({
  cookieFile: path.join(COOKIE_DIR, DEFAULT_COOKIE_FILE),
  profileDir: BROWSER_PROFILE,
  logger: (line) => console.log(`[keeper] ${line}`),
});
keeper.start();

// ---------------- 多账号管理（保活 + 飞书令牌续签） ----------------

const accountStore = new AccountStore({
  storeFile: path.join(PROJECT_ROOT, 'doubao_accounts.json'),
  cookieDir: COOKIE_DIR,
  profilesRoot: path.join(PROJECT_ROOT, '.doubao-browser-profiles'),
  defaultProfileDir: BROWSER_PROFILE,
  logger: (line) => console.log(`[accounts] ${line}`),
});
accountStore.init(path.join(COOKIE_DIR, DEFAULT_COOKIE_FILE)).catch((err) => {
  console.error('[accounts] 初始化失败：', err.message);
});

// ---------------- 登录会话记录（限制：每手机号豆包 1 个 / 飞书 29 个） ----------------

const loginRecords = new LoginRecordStore(path.join(PROJECT_ROOT, 'login_records.json'));
loginRecords.load().then(async (records) => {
  // 首次启用时，把已有账号库迁移为种子记录（无手机号信息，归入「未绑定手机号」组）
  if (records.length) return;
  try {
    const [accRaw, feishuRaw] = await Promise.all([
      fsp.readFile(path.join(PROJECT_ROOT, 'doubao_accounts.json'), 'utf8').catch(() => '{}'),
      fsp.readFile(path.join(PROJECT_ROOT, 'feishu_sessions.json'), 'utf8').catch(() => '{}'),
    ]);
    let seeded = 0;
    const accData = JSON.parse(accRaw);
    for (const acc of accData.accounts || []) {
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
    const feishuData = JSON.parse(feishuRaw);
    for (const s of feishuData.sessions || []) {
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

// ---------------- 扫码登录（复用浏览器签名通道） ----------------

async function saveAccountFromLogin({ user, cookies, cookieFile = DEFAULT_COOKIE_FILE }) {
  // 落盘到指定 Cookie 文件 + 登记账号（短信 / 扫码 / 飞书扫码共用）
  const file = resolveCookieFile(cookieFile);
  await fsp.writeFile(file, `${JSON.stringify(cookies, null, 2)}\n`, 'utf8');
  console.log(`[account] Cookie 已保存：${file}`);
  return accountStore.upsertFromLogin(user, cookies, path.basename(file));
}

const qrLogin = new QrLoginManager({
  profileDir: BROWSER_PROFILE,
  cookieDir: COOKIE_DIR,
  logger: (line) => console.log(`[qr] ${line.replace(/^\[(扫码|浏览器)\] /, '')}`),
  onAccount: saveAccountFromLogin,
});

/** 飞书扫豆包码：授权换豆包会话，复用同一套落盘/登记逻辑。 */
const feishuQrLogin = new FeishuQrLogin({
  profileDir: BROWSER_PROFILE,
  cookieDir: COOKIE_DIR,
  logger: (line) => console.log(`[飞书扫码] ${line.replace(/^\[飞书扫码\] /, '')}`),
  onAccount: saveAccountFromLogin,
});

app.get(
  '/api/accounts',
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, accounts: accountStore.list() });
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
    const logs = [];
    res.locals.logs = logs;
    const result = await accountStore.keepalive(id, {
      log: (line) => {
        logs.push(line);
        console.log(`[accounts] ${line}`);
      },
    });
    res.json({ ok: true, ...result, logs });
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
  asyncRoute(async (req, res) => {
    const logs = [];
    res.locals.logs = logs;
    const result = await keeper.refresh({
      log: (line) => {
        logs.push(line);
        console.log(`[keeper] ${line}`);
      },
    });
    res.json({ ok: true, ...result, logs });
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
  const accountId = await accountStore
    .upsertFromLogin(described, cookies, path.basename(saved))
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
    const { phone, smsType = '24', proxy = '', timeout = 20 } = req.body || {};
    const logs = [];
    res.locals.logs = logs;
    const client = makeClient({ proxy, timeout });
    client.setLogger((line) => logs.push(line));
    let keepAlive = false;
    try {
      await client.initSession();
      const info = await client.sendCode(phone, String(smsType));
      const retryTime = Number(info.retry_time || info.retry_after || 0) || null;
      logs.push(`[成功] 验证码已发送${retryTime ? `，${retryTime} 秒后可重发` : ''}`);
      // 保留会话：登录时复用同一 Cookie/csrf/设备，避免被判定为换客户端
      const sessionId = createSession(client, phone, null, 'sms');
      keepAlive = true;
      logs.push('[步骤] 已保留本次会话，登录时复用');
      res.json({
        ok: true,
        status: 'sent',
        logs,
        sessionId,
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
    const {
      phone,
      code,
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
    if (!client) client = makeClient({ proxy, timeout });
    client.setLogger((line) => logs.push(line));

    const attempt = () =>
      client.login(phone, code, {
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
      client = makeClient({ proxy, timeout });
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

// ---------------- 飞书会话自动扫豆包码（全自动，无需手机扫码） ----------------

app.post(
  '/api/qr/auto-scan',
  asyncRoute(async (req, res) => {
    const logs = [];
    res.locals.logs = logs;
    const { cookieFile = DEFAULT_COOKIE_FILE, sessionKey = '', phone = '' } = req.body || {};
    resolveCookieFile(cookieFile);

    // 1. 生成（或复用有效期内的）豆包登录二维码，拿到贯穿全链路的 token
    const qr = await qrLogin.start({ cookieFile });
    logs.push('[步骤] 豆包二维码已就绪，开始自动扫码…');

    // 2. 飞书会话密钥：优先请求参数，其次取最近一次飞书接码登录保存的会话
    let key = String(sessionKey || '').trim();
    if (!key) {
      const sessions = feishuStore.list();
      const latest = [...sessions].reverse().find((s) => s.suiteSessionKey);
      key = latest ? latest.suiteSessionKey : '';
    }
    if (!key) {
      throw new LoginError('没有可用的飞书会话密钥，请先完成「飞书接码」登录', 'NO_FEISHU_SESSION');
    }

    // 3. 飞书会话自动 authorize → code → lark/login 换豆包会话
    const data = await feishuQrLogin.autoScan({ token: qr.token, sessionKey: key, cookieFile });
    logs.push(`[成功] 自动扫码完成：${data.user.name || data.user.userId}，豆包会话已建立`);

    // 4. 限制校验：同一手机号最多 1 个豆包账号（记录归属到飞书登录手机号）
    const recordPhone = normalizePhone(phone);
    loginRecords.ensureAllowed({
      phone: recordPhone,
      platform: 'doubao',
      userId: data.user.userId,
      candidateName: data.user.name,
    });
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

// ---------------- 飞书接码登录 ----------------

app.post(
  '/api/feishu/send-code',
  asyncRoute(async (req, res) => {
    const { phone } = req.body || {};
    const logs = [];
    res.locals.logs = logs;
    const client = new FeishuPassport({ logger: (line) => logs.push(line) });
    let keepAlive = false;
    try {
      await client.credential(phone);
      await client.applyCode();
      const sessionId = createFeishuSession(client, phone, 'verify');
      keepAlive = true;
      logs.push('[成功] 飞书验证码已发送，请在 10 分钟内完成校验');
      res.json({ ok: true, status: 'sent', sessionId, logs });
    } finally {
      if (!keepAlive) await client.close?.().catch?.(() => {});
    }
  }),
);

app.post(
  '/api/feishu/login',
  asyncRoute(async (req, res) => {
    const { sessionId, code } = req.body || {};
    const session = takeFeishuSession(sessionId, 'verify');
    const logs = [];
    res.locals.logs = logs;
    session.client.setLogger((line) => logs.push(line));
    try {
      const data = await session.client.verifyCode(code);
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
      });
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

app.get(
  '/api/feishu/accounts',
  asyncRoute(async (_req, res) => {
    res.json({ ok: true, accounts: feishuStore.list() });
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

// ---------------- 飞书扫豆包码登录豆包 ----------------

app.post(
  '/api/feishu-qr/start',
  asyncRoute(async (req, res) => {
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

// ---------------- 生产模式：托管前端构建产物 ----------------
const WEB_DIST = path.resolve(__dirname, '../web/dist');
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST, { index: false }));
  // SPA 兜底：仅限页面路径；/assets/ 等资源不存在时必须 404，
  // 否则旧缓存的 HTML 会把兜底 HTML 当 JS 加载导致白屏
  app.get(/^\/(?!api\/|assets\/).*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
}

app.use((req, res) => {
  res.status(404).json({ ok: false, code: 'NOT_FOUND', error: `接口不存在：${req.method} ${req.path}` });
});

app.use((err, _req, res, _next) => {
  const business = err instanceof LoginError;
  let status = business ? 400 : 500;
  let code = business ? err.code || 'LOGIN_ERROR' : 'INTERNAL_ERROR';
  let message = business ? err.message : '服务端内部错误';

  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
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

app.listen(PORT, () => {
  console.log(`豆包登录 API 已启动：http://localhost:${PORT}`);
  console.log(`Cookie 保存目录：${COOKIE_DIR}`);
});
