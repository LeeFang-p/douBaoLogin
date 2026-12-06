'use strict';

/**
 * 用现有「飞书授权」流程，让豆包桌面客户端显示的二维码完成登录。
 *
 * 桌面客户端二维码 URL 里的 token（如 b208..._lq）是豆包 flow-account/scan-login
 * 下发的会话 token。要让桌面端确认，需要：
 *   1) 用飞书会话（feishu_sessions.json）走 authorize → confirm 拿到 code
 *   2) code 回调到 scan-login?token=<桌面token>&code=<code>，服务端把该 token 标记 confirmed
 *   3) 桌面客户端轮询 check_qrconnect 看到 confirmed → 登录
 *
 * 用法：
 *   node desktop-qr-login.js <桌面二维码token> [飞书会话序号] [chromeProfile]
 */

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { getSharedTransport } = require('./browser-transport');
const { commonTs, LoginError } = require('./passport');
const { FEISHU_CLIENT_ID } = require('./feishu-login');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const SESSIONS_FILE = path.join(PROJECT_ROOT, 'runtime', 'snapshots', 'feishu_sessions.json');
const REDIRECT_BASE = 'https://www.doubao.com/flow-account/scan-login';
const LARK_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 14; 2509FPN0BC Build/UQ1A.240205.11171628; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/146.0.7680.119 Safari/537.36 ' +
  'Lark/7.62.6 LarkLocale/zh_CN ChannelName/Feishu appid/1161; appname/Feishu;';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (buf) => Buffer.from(buf).toString('base64url');

function loadSessions() {
  const d = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
  return d.sessions || [];
}

async function main() {
  const token = process.argv[2];
  const idx = Number(process.argv[3] || 0);
  const profileName = process.argv[4] || 'desktop-qr-login';
  if (!token) throw new Error('用法: node desktop-qr-login.js <桌面二维码token> [飞书会话序号]');

  const sessions = loadSessions();
  const sess = sessions[idx];
  if (!sess || !sess.suiteSessionKey) throw new Error(`飞书会话 #${idx} 无 suiteSessionKey`);
  const sessionKey = sess.suiteSessionKey;
  console.log(`[信息] 使用飞书会话 #${idx}: ${sess.name || sess.userId} (${sess.userId})`);
  console.log(`[信息] 桌面二维码 token: ${token}`);

  const profileDir = path.join(PROJECT_ROOT, '.doubao-profile-' + profileName.replace(/[^\w-]/g, ''));
  const transport = getSharedTransport({ profileDir });
  const log = (m) => console.log('[步骤] ' + m);

  // 1) 构造 authorize URL（redirect_uri 带桌面 token）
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

  // 2) 注入飞书 session 到 feishu.cn 域
  log('注入飞书会话到浏览器…');
  await transport.setCookiesForDomain(
    { session: sessionKey, session_list: sessionKey },
    '.feishu.cn',
  );

  // 3) 打开授权页，走浏览器 confirm 流程拿 code
  log('打开飞书授权页…');
  await transport.navigateAny(authorizeUrl, 6000);
  let html = (await transport.outerHtml()) || '';
  let code = '';
  let callbackUrl = '';

  // 路径：确认页 → POST confirm（飞书 Web 会话必走此路）
  if (!code) {
    log('确认页：提取 flow key / csrf 并确认授权…');
    const flowMatch = html.match(/"X-Auth-Flow-Key"\s*:\s*"([^"]+)"/);
    const uidMatch = html.match(/"user_id"\s*:\s*"(\d+)"/);
    const feCookies = await transport.cookiesForDomain('feishu.cn');
    const csrf = feCookies.open_csrf_token || '';
    if (!flowMatch) throw new Error('未找到 X-Auth-Flow-Key（飞书会话可能失效）');
    if (!csrf) throw new Error('未找到 open_csrf_token');

    const confirmBody = JSON.stringify({
      app_id: FEISHU_CLIENT_ID,
      user_id: uidMatch ? uidMatch[1] : sess.userId,
      scope: 'auth:user.id:read doubao:suitemanagement:manage doubao:userinfo:readonly offline_access',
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
    try { payload = JSON.parse(confirm.text || '{}'); } catch {}
    if (payload.code !== 0 || !payload.data || !payload.data.redirect_uri) {
      throw new Error('飞书授权确认失败: ' + (payload.message || String(confirm.text || '').slice(0, 120)));
    }
    callbackUrl = String(payload.data.redirect_uri).replace(/\\u0026/g, '&');
    try { code = new URL(callbackUrl).searchParams.get('code') || ''; } catch {}
  }
  if (!code) throw new Error('未拿到飞书授权 code');
  log('已拿到飞书授权 code');

  // 4) 用 code 回调桌面 token（让豆包服务端确认二维码）
  //    桌面客户端 check_qrconnect(token) 轮询到 confirmed 后即登录
  const confirmUrl =
    `${REDIRECT_BASE}?device_platform=desktop&qr_source_aid=582478&scene=&sec_uid=` +
    `&token=${encodeURIComponent(token)}&code=${encodeURIComponent(code)}&state=${state}`;
  log('回调 scan-login 确认桌面二维码…');
  const cb = await transport.pageFetch({ url: confirmUrl, method: 'GET' });
  console.log('[结果] 回调状态:', cb.status, '响应片段:', String(cb.text || '').slice(0, 200));

  // 5) 同时用 lark/login 换取会话（保持与现有流程一致）
  log('换取豆包会话…');
  const form = {
    code,
    platform_app_id: '22520',
    redirect_uri: redirectUri,
    code_verifier: verifier,
  };
  const target = `https://accounts.doubao.com/passport/doubao/web/lark/login/?` +
    `passport_jssdk_version=4.4.6&passport_jssdk_type=normal&is_from_ttaccountsdk=1&aid=497858` +
    `&language=zh&account_app_language=zh-CN&ts=${commonTs()}`;
  const ex = await transport.request({ url: target, method: 'POST', form });
  console.log('[结果] lark/login 状态:', ex.status, '响应片段:', String(ex.text || '').slice(0, 200));

  const cookies = await transport.cookiesForDomain('.doubao.com');
  console.log('[结果] 豆包会话 sessionid:', (cookies.sessionid || '').slice(0, 20));
  console.log('[完成] 桌面客户端应已登录。请在客户端查看。');

  // 保持浏览器一会儿让回调落地
  await sleep(3000);
}

main().catch((e) => { console.error('[失败]', e.stack || e); process.exit(1); });
