'use strict';

/**
 * 飞书扫豆包码登录豆包（依据 2026-12-01 抓包还原）。
 *
 * 链路：
 *   1. 系统生成 PKCE verifier/challenge + state，构造飞书授权 URL
 *      GET accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_a92bdaf158381bdf
 *          &response_type=code&redirect_uri=<豆包 scan-login>&state=...
 *          &code_challenge=<S256>&code_challenge_method=S256&scope=doubao:userinfo:readonly
 *   2. 用户在已登录的飞书里打开授权页，被 302 回豆包 scan-login?code=...&state=...
 *   3. 把回跳地址贴回本系统，POST accounts.doubao.com/passport/doubao/web/lark/login/
 *      携带 code + code_verifier + redirect_uri + platform_app_id=22520
 *      → 响应 Set-Cookie 直接下发完整豆包会话（sessionid / sid_tt / multi_sids ...）
 *   4. 回读浏览器 Cookie → 落盘 + 登记账号（与短信/扫码登录同一套流程）
 *
 * 安全提示（可选）：
 *   lark/login 之后页面会调用 /passport/mobile/scan_qrcode/ 展示二次确认，
 *   用户用飞书扫码后 /passport/mobile/confirm_qrcode/ 下发 passport_mfa_token / d_ticket。
 *   这里提供 best-effort 接口，不影响基础会话建立。
 */

const crypto = require('node:crypto');
const { Agent } = require('undici');
const { getSharedTransport } = require('./browser-transport');
const { commonTs, LoginError } = require('./passport');
const { FEISHU_CLIENT_ID } = require('./feishu-login');

const LARK_LOGIN_PATH = '/passport/doubao/web/lark/login/';
const SCAN_QR_PATH = '/passport/mobile/scan_qrcode/';
const CONFIRM_QR_PATH = '/passport/mobile/confirm_qrcode/';
const SDK_PARAMS =
  'passport_jssdk_version=4.4.6&passport_jssdk_type=normal&is_from_ttaccountsdk=1&aid=497858' +
  '&language=zh&account_app_language=zh-CN';
const MOBILE_SDK_PARAMS =
  'passport_jssdk_version=4.4.6&passport_jssdk_type=normal&is_from_ttaccountsdk=1&aid=482431' +
  '&language=zh&account_app_language=zh-CN';
const PLATFORM_APP_ID = '22520';
const REDIRECT_BASE = 'https://www.doubao.com/flow-account/scan-login';
/** authorize 请求使用飞书 App WebView 的 UA（与抓包一致）。 */
const LARK_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 14; 2509FPN0BC Build/UQ1A.240205.11171628; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/146.0.7680.119 Safari/537.36 ' +
  'Lark/7.62.6 LarkLocale/zh_CN ChannelName/Feishu appid/1161; appname/Feishu;';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (buf) => Buffer.from(buf).toString('base64url');

// 本地 Clash 等代理随时可能退出；全局 fetch 若走环境代理会直接失败。
// 单独保留一个直连 dispatcher，作为代理请求失败后的兜底通道。
const DIRECT_DISPATCHER = new Agent({ connect: { timeout: 15_000 } });

function parseUser(data) {
  const raw = data && typeof data === 'object' ? data : {};
  return {
    name: raw.screen_name || raw.name || '',
    userId: String(raw.user_id_str || raw.user_id || ''),
    secUid: raw.sec_user_id || raw.sec_uid || '',
    mobile: raw.mobile || '',
    appId: String(raw.app_id || ''),
    avatar: raw.avatar_url || '',
    sessionKey: raw.session_key || '',
  };
}

/** 从用户粘贴的回跳地址/原始 code 中解析授权码与 state。 */
function parseRedirect(input) {
  const value = String(input || '').trim();
  if (!value) throw new LoginError('请粘贴飞书授权后的回跳地址或 code', 'NO_CODE');
  let code = '';
  let state = '';
  try {
    const url = new URL(value);
    code = url.searchParams.get('code') || '';
    state = url.searchParams.get('state') || '';
  } catch {
    // 纯 code：去掉可能携带的空白与引号
    code = value.replace(/^["']|["']$/g, '');
  }
  if (!code) throw new LoginError('回跳地址中没有 code 参数', 'NO_CODE');
  return { code, state };
}

class FeishuQrLogin {
  constructor({ profileDir, cookieDir, onAccount, logger = () => {} } = {}) {
    this.profileDir = profileDir;
    this.cookieDir = cookieDir;
    this.onAccount = onAccount;
    this.log = logger;
    this.pending = null;
    this.security = null;
  }

  /** 生成授权链接；有效期 5 分钟。 */
  async start({ cookieFile = 'doubao_cookies.json' } = {}) {
    const verifier = crypto.randomUUID();
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = crypto.randomBytes(16).toString('hex');
    const token = `${crypto.randomBytes(8).toString('hex')}_lq`;
    const redirectUri =
      `${REDIRECT_BASE}?device_platform=desktop&qr_source_aid=582478&scene=&sec_uid=&token=${token}`;
    const authorizeUrl =
      `https://accounts.feishu.cn/open-apis/authen/v1/authorize` +
      `?auto_cross_brand=true&client_id=${FEISHU_CLIENT_ID}&response_type=code` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}` +
      `&code_challenge=${challenge}&code_challenge_method=S256` +
      `&scope=${encodeURIComponent('doubao:userinfo:readonly')}`;

    this.pending = {
      verifier,
      state,
      redirectUri,
      cookieFile: cookieFile || 'doubao_cookies.json',
      createdAt: Date.now(),
      expiresAt: Date.now() + 5 * 60 * 1000,
    };
    this.log('[飞书扫码] 已生成授权链接（PKCE S256，5 分钟有效）');
    return {
      authorizeUrl,
      state,
      redirectUri,
      expiresAt: this.pending.expiresAt,
    };
  }

  /** 用授权 code 换取豆包会话并落盘。 */
  async exchange({ url, state, cookieFile } = {}) {
    if (!this.pending) throw new LoginError('请先生成飞书授权链接', 'NO_PENDING');
    if (Date.now() > this.pending.expiresAt) {
      this.pending = null;
      throw new LoginError('授权链接已过期，请重新生成', 'EXPIRED');
    }
    const parsed = parseRedirect(url);
    const wantState = String(state || parsed.state || '');
    if (!wantState || wantState !== this.pending.state) {
      throw new LoginError('state 不匹配，请确认粘贴的是本次授权返回的完整地址', 'BAD_STATE');
    }

    const result = await this.#doExchange({
      code: parsed.code,
      redirectUri: this.pending.redirectUri,
      verifier: this.pending.verifier,
      cookieFile,
    });
    this.pending = null;
    return result;
  }

  /** lark/login 换豆包会话 + 落盘登记（手动粘贴回跳与自动扫码共用）。 */
  async #doExchange({ code, redirectUri, verifier, cookieFile, profileDir } = {}) {
    if (!code) throw new LoginError('缺少飞书授权 code', 'NO_CODE');
    const form = {
      code,
      platform_app_id: PLATFORM_APP_ID,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    };
    const transport = getSharedTransport({ profileDir: profileDir || this.profileDir });
    const target = `https://accounts.doubao.com${LARK_LOGIN_PATH}?${SDK_PARAMS}&ts=${commonTs()}`;
    this.log('[飞书扫码] 正在用授权 code 换取豆包会话…');
    const { status, text } = await transport.request({ url: target, method: 'POST', form });
    let payload;
    try {
      payload = JSON.parse(text || '{}');
    } catch {
      throw new LoginError(`授权交换返回非 JSON（HTTP ${status}）`, 'BAD_RESPONSE');
    }
    const data = payload.data || {};
    if (payload.message && payload.message !== 'success' && !data.user_id_str) {
      throw new LoginError(`授权交换失败：${payload.message}`, 'EXCHANGE_FAILED');
    }
    if (!data.user_id_str) {
      throw new LoginError(`授权交换失败：未返回 user_id（HTTP ${status}）`, 'EXCHANGE_FAILED');
    }

    const cookies = await transport.cookies();
    if (!cookies.sessionid) {
      this.log('[飞书扫码] 首次未拿到 sessionid，重载页面重试一次');
      await sleep(2000);
      Object.assign(cookies, await transport.cookies());
    }
    if (!cookies.sessionid) {
      throw new LoginError('授权成功但未建立豆包会话（缺少 sessionid）', 'NO_SESSION');
    }

    const user = parseUser(data);
    const file = cookieFile || this.pending?.cookieFile || 'doubao_cookies.json';
    let accountId = '';
    if (typeof this.onAccount === 'function') {
      accountId = await this.onAccount({ user, cookies, cookieFile: file, loginMethod: 'feishu_qr' }).catch((err) => {
        this.log(`[飞书扫码] 账号登记失败：${err.message}`);
        return '';
      });
    }

    this.log(`[飞书扫码] 登录成功：${user.name || user.userId}（Cookie ${Object.keys(cookies).length} 条）`);
    return {
      status: 'success',
      user,
      cookies,
      cookieCount: Object.keys(cookies).length,
      accountId,
    };
  }

  /**
   * 自动扫码：用飞书接码登录保存的会话密钥（suite_session_key = 飞书 web `session` cookie，
   * 已由抓包证实）自动完成飞书 OAuth authorize → code → lark/login，全程无需人工扫码。
   * token 为豆包 get_qrcode 下发的二维码 token，贯穿 redirect_uri 让 check_qrconnect 变 confirmed。
   * cookies 为可选的全量 Cookie 罐（飞书 App 登录全程累积），优先使用；仅传 sessionKey 时走旧逻辑。
   */
  async autoScan({ token, sessionKey, cookieFile, profileDir, cookies } = {}) {
    if (!token) throw new LoginError('缺少豆包二维码 token', 'NO_TOKEN');
    const effectiveProfile = profileDir || this.profileDir;
    // 组装登录态 Cookie：全量罐优先，suite_session_key 兜底补 session / session_list
    const jar = { ...(cookies || {}) };
    if (sessionKey) {
      jar.session = jar.session || sessionKey;
      jar.session_list = jar.session_list || sessionKey;
    }
    if (!Object.keys(jar).length) {
      throw new LoginError('缺少飞书会话密钥，请先完成「飞书接码」登录', 'NO_FEISHU_SESSION');
    }
    const cookieHeader = Object.entries(jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');

    const verifier = crypto.randomUUID();
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = crypto.randomBytes(16).toString('hex');
    const redirectUri =
      `${REDIRECT_BASE}?device_platform=desktop&qr_source_aid=582478&scene=&sec_uid=` +
      `&token=${encodeURIComponent(token)}`;
    const authorizeUrl =
      `https://accounts.feishu.cn/open-apis/authen/v1/authorize` +
      `?auto_cross_brand=true&client_id=${FEISHU_CLIENT_ID}&response_type=code` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}` +
      `&code_challenge=${challenge}&code_challenge_method=S256` +
      `&scope=${encodeURIComponent('doubao:userinfo:readonly')}`;

    this.log('[自动扫码] 用飞书会话自动完成 OAuth 授权…');

    // 路径 A：部分会话 authorize 会直接 302 回跳带 code（旧链路）。
    // 依次尝试多个 UA：会话可能与签发时的端类型绑定（App WebView / 桌面浏览器）。
    let code = '';
    let authorizeStatus = 0;
    const uaList = [LARK_WEBVIEW_UA,
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36'];
    for (const ua of uaList) {
      try {
        const options = {
          headers: {
            cookie: cookieHeader,
            'user-agent': ua,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            referer: 'https://www.doubao.com/',
          },
          redirect: 'manual',
        };
        let res;
        try {
          res = await fetch(authorizeUrl, { ...options, signal: AbortSignal.timeout(20 * 1000) });
        } catch (proxyErr) {
          // 环境代理可能已退出：立即用直连重试一次，避免整条一键登录链路被代理拖垮
          res = await fetch(authorizeUrl, {
            ...options,
            dispatcher: DIRECT_DISPATCHER,
            signal: AbortSignal.timeout(20 * 1000),
          });
        }
        authorizeStatus = res.status;
        const location = res.headers.get('location');
        if (location) {
          try {
            // Location 可能是相对路径，必须带 base 解析
            code = new URL(location, 'https://accounts.feishu.cn/').searchParams.get('code') || '';
            if (!code && new URL(location, 'https://accounts.feishu.cn/').pathname.includes('/accounts/page/login')) {
              this.log('[自动扫码] authorize 302 到登录页（当前 UA 会话不被认可），换 UA 重试…');
              continue;
            }
          } catch {
            /* 非 URL 回跳 */
          }
          if (code) break;
        } else if (res.status === 200) {
          // 200 说明落在确认页/授权页，交给路径 B 处理
          break;
        }
      } catch (err) {
        this.log(`[自动扫码] 直连授权请求异常：${err.message}`);
      }
    }

    // 路径 B：飞书 Web 注册的新会话会返回「确认页」而非自动回跳，需要浏览器上下文
    // 显式 POST /authen/v1/confirm（依赖页面 JS 生成的 open_csrf_token，纯 HTTP 拿不到）。
    // 依据 exe 的 WebView2 授权流程还原。
    if (!code) {
      this.log('[自动扫码] 飞书返回确认页，改用浏览器通道完成授权确认…');
      const transport = getSharedTransport({ profileDir: effectiveProfile });

      // 1) 把飞书登录态全量注入 feishu.cn 域（仅 session 会不够，服务端会踢回登录页）
      await transport.setCookiesForDomain(jar, '.feishu.cn');

      // 2) 在浏览器里打开授权页，让页面 JS 生成 flow key / csrf
      await transport.navigateAny(authorizeUrl, 6000);
      const html = (await transport.outerHtml()) || '';
      const flowMatch = html.match(/"X-Auth-Flow-Key"\s*:\s*"([^"]+)"/);
      const uidMatch = html.match(/"user_id"\s*:\s*"(\d+)"/);
      const feCookies = await transport.cookiesForDomain('feishu.cn');
      const csrf = feCookies.open_csrf_token || '';

      if (!flowMatch) {
        throw new LoginError(
          `浏览器授权页未找到 X-Auth-Flow-Key（HTTP ${authorizeStatus}），飞书会话可能已失效`,
          'NO_FLOW_KEY',
        );
      }
      if (!csrf) {
        throw new LoginError('未获取到 open_csrf_token，无法完成授权确认', 'NO_CSRF');
      }

      // 3) 浏览器上下文发 confirm（exe IL 还原的精确 body / headers）
      const confirmBody = JSON.stringify({
        app_id: FEISHU_CLIENT_ID,
        user_id: uidMatch ? uidMatch[1] : '',
        scope:
          'auth:user.id:read doubao:suitemanagement:manage doubao:userinfo:readonly offline_access',
      });
      const confirm = await transport.pageFetch({
        url: 'https://accounts.feishu.cn/open-apis/authen/v1/confirm',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Auth-Flow-Key': flowMatch[1],
          'open-csrf-token': csrf,
        },
        body: confirmBody,
      });
      let payload = {};
      try {
        payload = JSON.parse(confirm.text || '{}');
      } catch {
        /* ignore */
      }
      if (payload.code !== 0 || !payload.data || !payload.data.redirect_uri) {
        throw new LoginError(
          `飞书授权确认失败：${payload.message || String(confirm.text || '').slice(0, 120)}`,
          'CONFIRM_FAILED',
        );
      }
      const callback = String(payload.data.redirect_uri).replace(/\\u0026/g, '&');
      try {
        code = new URL(callback).searchParams.get('code') || '';
      } catch {
        /* ignore */
      }
      if (!code) {
        throw new LoginError('授权确认回跳缺少 code，请稍后重试', 'NO_CODE');
      }
      this.log('[自动扫码] 浏览器授权确认完成，已拿到 code');
    }

    this.log('[自动扫码] 已拿到飞书授权 code，正在换取豆包会话…');
    return this.#doExchange({ code, redirectUri, verifier, cookieFile, profileDir: effectiveProfile });
  }

  /**
   * 可选：发起二次安全确认（页面生成提示，用户用飞书扫码后在手机上确认）。
   * 这是 risklevel 较高时的附加校验，基础会话在 exchange() 里已经建立。
   */
  async securityStart() {
    const transport = getSharedTransport({ profileDir: this.profileDir });
    const url = `https://accounts.doubao.com${SCAN_QR_PATH}?${MOBILE_SDK_PARAMS}&ts=${commonTs()}`;
    const { status, text } = await transport.request({ url, method: 'POST' });
    let payload;
    try {
      payload = JSON.parse(text || '{}');
    } catch {
      throw new LoginError(`安全校验返回非 JSON（HTTP ${status}）`, 'BAD_RESPONSE');
    }
    // 上游用 error_code != 0 表达失败（如 3=缺少参数），不能当成成功返回
    const errCode = Number(payload.error_code || (payload.data && payload.data.error_code) || 0);
    const message = payload.description || payload.message || '';
    if (errCode !== 0) {
      throw new LoginError(
        `二步验证暂不可用（error_code=${errCode}${message ? `：${message}` : ''}）。` +
          `当前飞书扫码登录无需此步骤，直接完成授权即可登录。`,
        'SECURITY_UNAVAILABLE',
      );
    }
    if (payload.message && payload.message !== 'success' && !payload.data) {
      throw new LoginError(`安全校验失败：${payload.message}`, 'SECURITY_FAILED');
    }
    this.security = { data: payload.data || {}, startedAt: Date.now() };
    this.log('[飞书扫码] 已生成安全确认提示，请用飞书扫描页面二维码');
    return {
      ...this.security.data,
      confirmUrl: this.security.data.confirmed_url || '',
      expireAt: Number(this.security.data.expire_time || 0) * 1000 || Date.now() + 5 * 60 * 1000,
    };
  }

  /** 可选：用户在手机上点「同意」后调用，落 d_ticket / passport_mfa_token。 */
  async securityConfirm() {
    if (!this.security) throw new LoginError('请先发起安全确认', 'NO_SECURITY');
    const transport = getSharedTransport({ profileDir: this.profileDir });
    const url = `https://accounts.doubao.com${CONFIRM_QR_PATH}?${MOBILE_SDK_PARAMS}&ts=${commonTs()}`;
    const { status, text } = await transport.request({ url, method: 'POST' });
    let payload;
    try {
      payload = JSON.parse(text || '{}');
    } catch {
      throw new LoginError(`确认返回非 JSON（HTTP ${status}）`, 'BAD_RESPONSE');
    }
    if (payload.message !== 'success') {
      throw new LoginError(`安全确认失败：${payload.message || '未知错误'}`, 'SECURITY_FAILED');
    }
    const cookies = await transport.cookies();
    this.security = null;
    this.log('[飞书扫码] 安全确认通过');
    return { ok: true, cookieCount: Object.keys(cookies).length };
  }

  reset() {
    this.pending = null;
    this.security = null;
    return { ok: true };
  }
}

module.exports = { FeishuQrLogin, parseRedirect, parseUser };
