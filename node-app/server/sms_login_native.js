/**
 * 原生豆包号短信登录（浏览器 CDP 通道 + 可选全自动接码）。
 *
 * 全自动模式（推荐）：
 *   node sms_login_native.js auto 15840577369 [accountIndex]
 *   → 浏览器打开登录页 → 自动发码 → 自动从接码平台收码 → 提交登录
 *   → 多账号时若指定了 accountIndex 自动重发码选定；未指定则列出账号退出
 *   → 登录成功自动登记号池（doubao_sms）
 *
 * 手动模式（均只需 1 次接码）：
 *   node sms_login_native.js send 15840577369           # 阶段1：发码
 *   node sms_login_native.js submit 15840577369 123456  # 阶段2：提交验证码（多账号时自动保存选号票据）
 *   node sms_login_native.js select 15840577369 0       # 阶段3：复用票据直接选号（无需二次接码）
 *   node sms_login_native.js select 15840577369 123456 0 # 或一步提交验证码并选定账号 0
 *
 * 注意：必须用 PowerShell 通道跑（bash 沙箱会连杀 Chrome 子进程）。
 * --proxy http://ip:port 可选；发码与提交必须同一代理 IP，且走浏览器通道。
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { PassportClient } = require('./passport');

const args = process.argv.slice(2);
const subCmd = args.find((a) => ['auto', 'auto2', 'send', 'submit', 'select'].includes(a));
const STAGE = subCmd || (args[1] ? 'submit' : 'send');
// --proxy http://ip:port （可选；发码与提交必须用同一代理 IP）
const proxyFlagIdx = args.indexOf('--proxy');
const PROXY = proxyFlagIdx >= 0 ? String(args[proxyFlagIdx + 1] || '').trim() : '';
const flagVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] || '').trim() : '';
};
const rest = args.filter((a, i) => a !== subCmd
  && !(a === '--proxy' || (proxyFlagIdx >= 0 && i === proxyFlagIdx + 1))
  && !['--domain', '--username', '--password', '--product'].includes(a)
  && !['--domain', '--username', '--password', '--product'].includes(args[i - 1]));
let phone = rest[0];
// select 支持两种形式：
//   1) select <phone> <index>        → 复用上次 submit/auto 落盘的选号票据（无需二次接码）
//   2) select <phone> <code> <index> → 一步提交验证码并选定账号
const hasSelectCodeAndIndex = STAGE === 'select' && rest.length >= 3;
const code = STAGE === 'submit' ? (rest[1] || '') : (hasSelectCodeAndIndex ? (rest[1] || '') : '');
const accountIndex = STAGE === 'select'
  ? (hasSelectCodeAndIndex ? rest[2] : rest[1])
  : (STAGE === 'auto' ? (rest[1] ?? null) : null);

// auto2（卡池全自动）不需要预先给手机号——号由平台取号接口发放
if (STAGE !== 'auto2' && (!phone || !/^\d{11}$/.test(phone.replace(/\D/g, '')))) {
  console.error('用法: node sms_login_native.js auto2 [--domain 域名 --username 账户 --password 密码 --product 项目ID] | auto <phone> [accountIndex] | send <phone> | submit <phone> <code> | select <phone> <code> <index>');
  process.exit(2);
}

let phoneDigits = phone ? phone.replace(/\D/g, '') : '';
let profileDir = phoneDigits ? path.join(__dirname, '.doubao-profile-native_sms_' + phoneDigits) : '';
let sessionCookieFile = phoneDigits ? path.join(__dirname, '..', 'runtime', 'native-sms', `cookies_${phoneDigits}.json`) : '';
let finalCookieFile = phoneDigits ? path.join(__dirname, '..', 'runtime', 'cookies', `doubao_sms_${phoneDigits}.json`) : '';

// ---- 接码平台（szfangmm 卡池面板，豆包验证码自动收取） ----
const SMS_API = process.env.SMS_LIST_API || 'http://sms.szfangmm.com:3000/api/smslist?token=siYpBscsMECkfoPbXne97j';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractCode(content) {
  const c = String(content || '');
  const m = c.match(/验证码[^0-9]{0,4}(\d{6})/); // 容错：验证码后可有空格/冒号/「是」等少量字符
  return m ? m[1] : null;
}

function smsMatchesPhone(item, digits) {
  const sim = String(item.simnum || item.number || '');
  return !sim || sim.includes(digits.slice(-4)) || sim.includes(digits);
}

/** 拉一次平台短信列表，提取指定手机号的豆包验证码（可排除已知码）。 */
async function fetchSmsCode(digits, exclude = new Set()) {
  try {
    const resp = await fetch(SMS_API, { signal: AbortSignal.timeout(15000), ...poolFetchOpts() });
    const rows = await resp.json();
    for (const m of Array.isArray(rows) ? rows : []) {
      const c = String(m.content || '');
      if (!c.includes('豆包')) continue;
      if (!smsMatchesPhone(m, digits)) continue;
      const code6 = extractCode(c);
      if (code6 && !exclude.has(code6)) return code6;
    }
  } catch (e) {
    console.log('[sms] 拉取失败，重试中:', e.message);
  }
  return null;
}

/** 轮询接码平台等待新验证码。 */
async function waitForSmsCode(digits, exclude, timeoutMs = 150_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const got = await fetchSmsCode(digits, exclude);
    if (got) return got;
    await sleep(4000);
  }
  return null;
}

/** 发码前快照：平台上已有的旧验证码全部排除，避免拿到过期码。 */
async function snapshotExistingCodes(digits) {
  const known = new Set();
  try {
    const resp = await fetch(SMS_API, { signal: AbortSignal.timeout(15000), ...poolFetchOpts() });
    const rows = await resp.json();
    for (const m of Array.isArray(rows) ? rows : []) {
      if (!smsMatchesPhone(m, digits)) continue;
      const code6 = extractCode(String(m.content || ''));
      if (code6) known.add(code6);
    }
  } catch { /* 快照失败不阻断 */ }
  return known;
}

function normalizeMobile(p) {
  return p.startsWith('+86') ? p : '+86' + p.replace(/\D/g, '');
}

// ---- 卡池平台（apiLogin / getPhone / getCode，域名随时会换 → 全部走配置，绝不写死） ----
// 配置文件：runtime/sms-platform.json（命令行参数优先，命中后回写持久化）
const SMS_CFG_FILE = path.join(__dirname, '..', 'runtime', 'sms-platform.json');

async function loadSmsPlatformConfig() {
  try {
    return JSON.parse(await fs.readFile(SMS_CFG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveSmsPlatformConfig(cfg) {
  await fs.mkdir(path.dirname(SMS_CFG_FILE), { recursive: true });
  await fs.writeFile(SMS_CFG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  console.log('[pool] 平台配置已持久化:', SMS_CFG_FILE);
}

function smsBase(domain) {
  const d = String(domain || '').trim().replace(/\/+$/, '');
  if (!d) throw new Error('缺少接码平台域名（--domain 或 runtime/sms-platform.json 的 domain 字段）');
  return /^https?:\/\//.test(d) ? d : 'http://' + d;
}

// 平台接口走代理（Node fetch 不吃系统代理环境变量； overseas 域名直连常被墙）。
// 只影响平台三接口的 fetch，不影响 127.0.0.1 号池登记等本地请求。
let poolDispatcher = null;
if (PROXY) {
  try {
    poolDispatcher = new (require('undici').ProxyAgent)(PROXY);
    console.log('[pool] 平台接口走代理:', PROXY);
  } catch (e) {
    console.log('[warn] undici 不可用，平台接口直连:', e.message);
  }
}
const poolFetchOpts = () => (poolDispatcher ? { dispatcher: poolDispatcher } : {});

/** 平台登录拿 token。 */
async function apiPoolLogin(cfg) {
  const url = `${smsBase(cfg.domain)}/api/user/apiLogin?username=${encodeURIComponent(cfg.username)}&password=${encodeURIComponent(cfg.password)}`;
  const r = await (await fetch(url, { signal: AbortSignal.timeout(15000), ...poolFetchOpts() })).json();
  if (r.code !== 200 || !r.result || !r.result.token) {
    throw new Error(`平台登录失败: ${JSON.stringify(r).slice(0, 200)}`);
  }
  return r.result.token;
}

/** 取号（原始响应交由调用方处理重试；网络异常返回 null）。 */
async function apiPoolGetPhone(cfg, token) {
  try {
    const url = `${smsBase(cfg.domain)}/api/phone/getPhone?productId=${encodeURIComponent(cfg.productId)}&username=${encodeURIComponent(cfg.username)}&token=${encodeURIComponent(token)}`;
    const r = await (await fetch(url, { signal: AbortSignal.timeout(15000), ...poolFetchOpts() })).json();
    return r;
  } catch (e) {
    console.log('[pool] 取号请求异常（忽略重试）:', e.message);
    return null;
  }
}

/** 循环取号：卡余量不足(code 500)等提示时反复重试，每次间隔 ≥0.1s（这里 0.6s）。 */
async function acquirePoolPhone(cfg, token, timeoutMs = 300_000) {
  const start = Date.now();
  let n = 0;
  while (Date.now() - start < timeoutMs) {
    n++;
    const r = await apiPoolGetPhone(cfg, token);
    if (r && r.code === 200 && r.result && r.result.phones) {
      const ph = String(r.result.phones).replace(/\D/g, '');
      if (/^\d{11}$/.test(ph)) {
        console.log(`[pool] 第 ${n} 次取号成功: ${ph}（耗时 ${((Date.now() - start) / 1000).toFixed(1)}s）`);
        return ph;
      }
      console.log(`[pool] 第 ${n} 次取号返回异常号码，重试: ${r.result.phones}`);
    } else {
      console.log(`[pool] 第 ${n} 次取号: ${r && r.msg ? r.msg : JSON.stringify(r).slice(0, 120)} → 等待重试`);
    }
    await sleep(600);
  }
  throw new Error('取号超时：5 分钟内平台未发放可用号码（卡余量持续不足？）');
}

/** 单次取码（平台偶发超时/断连 → 返回 null 继续轮询，不炸任务）。 */
async function apiPoolGetCode(cfg, token, digits) {
  try {
    const url = `${smsBase(cfg.domain)}/api/phone/getCode?productId=${encodeURIComponent(cfg.productId)}&username=${encodeURIComponent(cfg.username)}&token=${encodeURIComponent(token)}&phone=${digits}`;
    const r = await (await fetch(url, { signal: AbortSignal.timeout(15000), ...poolFetchOpts() })).json();
    if (r && r.code === 200 && r.result && r.result.code) return String(r.result.code);
    return null;
  } catch (e) {
    console.log('[pool] 取码请求异常（忽略继续）:', e.message);
    return null;
  }
}

/** 轮询取码：窗口固定 3 分钟（短信可能晚到）。 */
async function waitForPoolCode(cfg, token, digits, timeoutMs = 180_000) {
  const start = Date.now();
  let n = 0;
  while (Date.now() - start < timeoutMs) {
    n++;
    const c = await apiPoolGetCode(cfg, token, digits);
    if (c) {
      console.log(`[pool] 第 ${n} 次取码命中: ${c}（耗时 ${((Date.now() - start) / 1000).toFixed(1)}s）`);
      return c;
    }
    if (n % 8 === 0) console.log(`[pool] 已取码 ${n} 次，${Math.round((Date.now() - start) / 1000)}s...`);
    await sleep(1500);
  }
  return null;
}


async function loadSavedCookies(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 登录成功后的统一收尾：保存最终登录态 + 自动登记号池。 */
async function saveAndRegister(client, result) {
  let info = null;
  try {
    info = await client.fetchAccountInfo();
  } catch (e) {
    console.log('[warn] fetchAccountInfo 失败（不阻断）:', e.message);
  }
  // 登录后顺带访问一次 www.doubao.com/chat/，刷新网页端 ttwid/odin_tt 并提取真实 fp/device_id/web_id 三元组
  let webTriplet = {};
  try {
    if (client.transport && typeof client.transport.navigateAny === 'function') {
      await client.transport.navigateAny('https://www.doubao.com/chat/', 8000);
      await sleep(3000);
      const extracted = await client.transport.evalJs(`(() => {
        const out = {};
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i) || '';
            if (k.includes('__tea_cache_tokens')) {
              const obj = JSON.parse(localStorage.getItem(k) || '{}');
              if (obj.web_id) out.web_id = String(obj.web_id);
              if (obj.user_unique_id && !out.device_id) out.device_id = String(obj.user_unique_id);
            }
          }
        } catch {}
        return out;
      })()`).catch(() => ({}));
      if (extracted && typeof extracted === 'object') webTriplet = extracted;
    }
  } catch (e) {
    console.log('[warn] 网页三元组预热失败（不阻断）:', e.message);
  }
  await client.saveCookies(finalCookieFile);
  // 把 fp(=s_v_web_id) 与提取到的 device_id/web_id 合并落盘，避免对话通道随机生成假三元组触发 710022004
  try {
    const savedJar = await loadSavedCookies(finalCookieFile);
    if (savedJar) {
      if (savedJar.s_v_web_id && !savedJar.fp) savedJar.fp = String(savedJar.s_v_web_id);
      if (webTriplet.web_id) savedJar.web_id = String(webTriplet.web_id);
      if (webTriplet.device_id) savedJar.device_id = String(webTriplet.device_id);
      else if (webTriplet.web_id && !savedJar.device_id) savedJar.device_id = String(webTriplet.web_id);
      await fs.writeFile(finalCookieFile, JSON.stringify(savedJar, null, 2), 'utf8');
    }
  } catch { /* ignore */ }
  console.log('=== LOGIN OK ===');
  console.log('[user]', JSON.stringify(info ? { name: info.name, user_id: info.user_id_str || info.user_id } : result.user && { name: result.user.name, user_id: result.user.user_id_str }));
  console.log('[done] 登录态已保存:', finalCookieFile);
  // 自动登记到号池（豆包短信登录账号），失败不阻断登录
  try {
    const cookiesFinal = await loadSavedCookies(finalCookieFile);
    const regUser = info
      ? { userId: info.user_id_str || info.user_id, name: info.name, secUid: info.sec_uid || '', mobile: info.mobile || phone }
      : result.user
        ? { userId: result.user.user_id_str || result.user.user_id, name: result.user.name, mobile: phone }
        : null;
    if (regUser && cookiesFinal) {
      let internalToken = '';
      try {
        internalToken = await fs.readFile(path.join(__dirname, '..', 'runtime', 'internal-token.txt'), 'utf8');
        internalToken = internalToken.trim();
      } catch { /* ignore */ }
      const headers = { 'Content-Type': 'application/json' };
      if (internalToken) headers['x-internal-token'] = internalToken;
      const resp = await fetch('http://127.0.0.1:3001/api/accounts/register-sms', {
        method: 'POST',
        headers,
        body: JSON.stringify({ phone: phoneDigits, user: regUser, cookies: cookiesFinal, cookieFile: path.basename(finalCookieFile) }),
      });
      const rd = await resp.json().catch(() => ({}));
      if (resp.ok && rd.ok) console.log('[done] 已登记到号池账号列表（豆包短信）id=', rd.id);
      else console.log('[warn] 号池登记未成功:', resp.status, JSON.stringify(rd).slice(0, 200));
    } else {
      console.log('[warn] 缺少账号信息或 Cookie，跳过号池登记');
    }
  } catch (e) {
    console.log('[warn] 号池登记失败（不影响登录态）:', e.message);
  }
}

/** 新建浏览器通道客户端（CDP 操作真实 Chrome）。 */
function newBrowserClient(cookies = null) {
  return new PassportClient({
    transport: 'browser',
    profileDir, // 同 profile = 同 device_id / 同指纹
    cookies: cookies || undefined,
    proxy: PROXY,
    logger: (l) => console.log('[client]', l),
  });
}

(async () => {
  // ---------- 全自动模式 2：卡池平台取号 → 发码 → 取码 → 登录 → 入库 ----------
  if (STAGE === 'auto2') {
    // 0) 配置：文件为底、命令行覆盖，命中后回写持久化（域名随时会换，绝不写死）
    let cfg = await loadSmsPlatformConfig();
    const over = {};
    const flagMap = { domain: '--domain', username: '--username', password: '--password', productId: '--product' };
    for (const [k, flagName] of Object.entries(flagMap)) {
      const v = flagVal(flagName);
      if (v) over[k] = v;
    }
    cfg = { ...cfg, ...over };
    if (!cfg.domain || !cfg.username || !cfg.password || !cfg.productId) {
      console.error('[FAIL] 平台配置不完整（domain/username/password/productId）。'
        + '可用 --domain/--username/--password/--product 传入，或提前写好 runtime/sms-platform.json。'
        + '当前配置: ' + JSON.stringify({ ...cfg, password: cfg.password ? '***' : '' }));
      process.exit(2);
    }
    await saveSmsPlatformConfig(cfg);
    console.log(`[pool] 平台: ${smsBase(cfg.domain)} · 项目ID: ${cfg.productId} · 账户: ${cfg.username}`);

    // 1) 平台登录（502/网络抖动自动重试：每 5s 一次，最多 10 分钟）
    let token = null;
    const loginStart = Date.now();
    for (let i = 1; i <= 120 && !token; i++) {
      try {
        token = await apiPoolLogin(cfg);
        console.log(`[pool] 平台登录成功（第 ${i} 次尝试，等待 ${((Date.now() - loginStart) / 1000).toFixed(0)}s），token 已获取`);
      } catch (e) {
        if (i === 1 || i % 12 === 0) console.log(`[pool] 平台登录第 ${i} 次失败: ${e.message.slice(0, 120)} → 5s 后重试（最多 10 分钟）`);
        await sleep(5000);
      }
    }
    if (!token) {
      console.error('[FAIL] 平台登录 10 分钟未恢复（域名/服务故障？），请确认后重跑');
      process.exit(6);
    }

    // 2) 取号（卡余量不足自动循环重试）
    phoneDigits = await acquirePoolPhone(cfg, token);
    phone = phoneDigits;
    profileDir = path.join(__dirname, '.doubao-profile-native_sms_' + phoneDigits);
    sessionCookieFile = path.join(__dirname, '..', 'runtime', 'native-sms', `cookies_${phoneDigits}.json`);
    finalCookieFile = path.join(__dirname, '..', 'runtime', 'cookies', `doubao_sms_${phoneDigits}.json`);
    console.log('[auto2] 已取号:', phoneDigits);

    // 3) 浏览器 CDP 发码（豆包登录走浏览器；平台接码走 HTTP 接口）
    // 发码前快照卡上残留旧码（共享卡池上一个项目的短信可能还在），取码时排除
    const staleCode = await apiPoolGetCode(cfg, token, phoneDigits);
    if (staleCode) console.log('[auto2] 发码前卡上已有旧码:', staleCode, '（将排除）');
    const client = newBrowserClient();
    await client.initSession();
    const sent = await client.sendCode(phone);
    console.log('[auto2] sendCode 响应:', JSON.stringify(sent).slice(0, 500));
    console.log('[auto2] 豆包验证码已发出（浏览器通道），3 分钟窗口等待平台取码...');

    // 4) 取码（固定 3 分钟窗口；排除残留旧码）
    const code1 = await (async () => {
      const start = Date.now();
      let n = 0;
      while (Date.now() - start < 180_000) {
        n++;
        const c = await apiPoolGetCode(cfg, token, phoneDigits);
        if (c && c !== staleCode) {
          console.log(`[pool] 第 ${n} 次取码命中新码: ${c}（耗时 ${((Date.now() - start) / 1000).toFixed(1)}s）`);
          return c;
        }
        if (n % 8 === 0) console.log(`[pool] 已取码 ${n} 次，${Math.round((Date.now() - start) / 1000)}s...`);
        await sleep(1500);
      }
      return null;
    })();
    if (!code1) {
      await client.saveCookies(sessionCookieFile).catch(() => {});
      await client.close().catch(() => {});
      console.error('[FAIL] 3 分钟内未取到验证码（会话已保存，可 send/submit 手动续跑）');
      process.exit(4);
    }

    // 5) 提交登录
    let result = await client.login(phone, code1, { sessionReady: true });

    if (result.status === 'need_account') {
      console.log('=== NEED_ACCOUNT ===');
      console.log(JSON.stringify(result.accounts.map((a, i) => ({ index: i, name: a.name, secUid: a.sec_uid })), null, 2));
      console.log('[auto2] 该手机号绑定多个账号：请用 send/submit/select 手动模式选定（新取号码通常单账号，极少见）');
      await client.saveCookies(sessionCookieFile);
      await client.close().catch(() => {});
      process.exit(3);
    }

    await saveAndRegister(client, result);
    await client.close().catch(() => {});
    process.exit(0);
  }

  // ---------- 全自动模式 ----------
  if (STAGE === 'auto') {
    console.log('[auto] 全自动浏览器通道：发码 → 接码平台收码 → 提交登录 → 入库');
    const known = await snapshotExistingCodes(phoneDigits);
    console.log('[auto] 发码前平台上已有', known.size, '条旧码（将全部排除）');

    const client = newBrowserClient();
    await client.initSession();
    await client.sendCode(phone);
    console.log('[auto] 验证码已发出，等待接码平台收码...');
    const code1 = await waitForSmsCode(phoneDigits, known);
    if (!code1) {
      await client.saveCookies(sessionCookieFile).catch(() => {});
      await client.close().catch(() => {});
      console.error('[FAIL] 150 秒内未收到新验证码（会话已保存，可稍后手动 submit）');
      process.exit(4);
    }
    console.log('[auto] 收到验证码:', code1);

    let result = await client.login(phone, code1, { sessionReady: true });

    if (result.status === 'need_account') {
      console.log('=== NEED_ACCOUNT ===');
      console.log(JSON.stringify(result.accounts.map((a, i) => ({ index: i, name: a.name, secUid: a.sec_uid })), null, 2));
      const idx = accountIndex === null || accountIndex === undefined || accountIndex === '' ? null : Number(accountIndex);
      if (idx === null || Number.isNaN(idx) || idx < 0 || idx >= result.accounts.length) {
        const pendingFile = path.join(path.dirname(sessionCookieFile), `pending_select_${phoneDigits}.json`);
        await fs.writeFile(pendingFile, JSON.stringify({ checkResult: result.checkResult, accounts: result.accounts, at: Date.now() }), 'utf8');
        await client.saveCookies(sessionCookieFile);
        console.log('[auto] 该手机号绑定多个账号且未指定 accountIndex，已保存选号票据（无需二次接码）。');
        console.log('[auto] 直接选号: node sms_login_native.js select ' + phoneDigits + ' <index>');
        await client.close().catch(() => {});
        process.exit(3);
      }
      // 直接复用本次校验返回的 checkResult 选号，不需要二次发码！
      console.log('[auto] 复用本次校验票据直接选定账号 index=' + idx + '（无需二次接码）');
      const chosen = await client.selectAccount(phone, result.checkResult, result.accounts[idx]);
      await saveAndRegister(client, { status: 'success', user: chosen.user, accounts: result.accounts, selectedIndex: idx });
      await client.close().catch(() => {});
      process.exit(0);
    }

    await saveAndRegister(client, result);
    await client.close().catch(() => {});
    process.exit(0);
  }

  // ---------- 手动模式（兼容保留） ----------
  if (STAGE === 'send') {
    const client = newBrowserClient();
    await client.initSession();
    const sent = await client.sendCode(phone);
    await client.saveCookies(sessionCookieFile);
    console.log('=== SEND OK ===');
    console.log(JSON.stringify(sent, null, 2).slice(0, 1200));
    console.log('[done] 会话 Cookie 已存:', sessionCookieFile);
    await client.close().catch(() => {});
    process.exit(0);
  }

  if (STAGE === 'submit' || STAGE === 'select') {
    const pendingFile = path.join(path.dirname(sessionCookieFile), `pending_select_${phoneDigits}.json`);
    const saved = await loadSavedCookies(sessionCookieFile);
    if (!saved) {
      console.error('[fail] 找不到发码会话 Cookie，请先执行 send 阶段:', sessionCookieFile);
      process.exit(1);
    }

    // select <phone> <index>（不传 code）：直接复用 submit/auto 落盘的选号票据，免二次接码
    if (STAGE === 'select' && !code) {
      const idx = Number(accountIndex);
      if (accountIndex === null || accountIndex === undefined || accountIndex === '' || Number.isNaN(idx) || idx < 0) {
        console.error('用法: node sms_login_native.js select <phone> <index> | select <phone> <code> <index>');
        process.exit(2);
      }
      let pending;
      try {
        pending = JSON.parse(await fs.readFile(pendingFile, 'utf8'));
      } catch {
        console.error('[fail] 找不到选号票据，请先 submit 或使用 select <phone> <code> <index>:', pendingFile);
        process.exit(1);
      }
      if (!Array.isArray(pending.accounts) || idx >= pending.accounts.length) {
        console.error(`[fail] 账号序号越界，可选 0 ~ ${(pending.accounts || []).length - 1}`);
        process.exit(2);
      }
      const client = newBrowserClient(saved);
      await client.initSession();
      const chosen = await client.selectAccount(phone, pending.checkResult, pending.accounts[idx]);
      await fs.rm(pendingFile, { force: true }).catch(() => {});
      await saveAndRegister(client, { status: 'success', user: chosen.user, accounts: pending.accounts, selectedIndex: idx });
      await client.close().catch(() => {});
      process.exit(0);
    }

    if (!code) {
      console.error('用法: node sms_login_native.js submit <phone> <code> | select <phone> <index> | select <phone> <code> <index>');
      process.exit(2);
    }
    const client = newBrowserClient(saved);
    await client.initSession(); // 重新拉起页面并刷新 csrf（浏览器内 Cookie 与已存 Cookie 同源）
    const loginOpts = { sessionReady: true };
    if (STAGE === 'select') {
      loginOpts.accountIndex = Number(accountIndex);
      loginOpts.sendFirst = false;
    }
    const result = await client.login(phone, code, loginOpts);

    if (result.status === 'need_account') {
      console.log('=== NEED_ACCOUNT ===');
      console.log(JSON.stringify(result.accounts.map((a, i) => ({ index: i, name: a.name, secUid: a.sec_uid })), null, 2));
      await fs.writeFile(pendingFile, JSON.stringify({ checkResult: result.checkResult, accounts: result.accounts, at: Date.now() }), 'utf8');
      await client.saveCookies(sessionCookieFile); // 保留 mobile_ticket 会话
      console.log('[note] 该手机号绑定多个账号，选号票据已保存（无需二次接码），直接运行:');
      console.log(`       node sms_login_native.js select ${phoneDigits} <index>`);
      await client.close().catch(() => {});
      process.exit(0);
    }

    await fs.rm(pendingFile, { force: true }).catch(() => {});
    await saveAndRegister(client, result);
    await client.close().catch(() => {});
    process.exit(0);
  }
})().catch((e) => {
  console.error('[FAIL]', e.code || '', e.message);
  if (e.descUrl) console.error('[captcha-url]', e.descUrl);
  process.exit(1);
});
