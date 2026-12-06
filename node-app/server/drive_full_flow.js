'use strict';
/**
 * 全链路自动驱动：发码 → 自动接码 → 飞书登录 → 选号 → 自动扫码登豆包。
 * 源站间歇宕机时靠重试撞窗口。用法：node drive_full_flow.js [手机号]
 */
const API = 'http://localhost:3001';
const PHONE = process.argv[2] || '13770814746';
const COOKIE_FILE = 'doubao_com12_03_13770814746.json';
// 优先选这个飞书账号（上次已登录过）；不在列表里就选第一个没有豆包 CK 的
const PREFER_USER_ID = '7714632230045191111';

const post = async (path, body, timeoutMs = 200000) => {
  const res = await fetch(API + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
};

(async () => {
  for (let cycle = 1; cycle <= 4; cycle += 1) {
    console.log(`\n===== 第 ${cycle} 轮 =====`);
    const sent = await post('/api/feishu/send-code', { phone: PHONE }, 40000);
    if (!sent.ok) {
      console.log('[发码失败]', sent.error, JSON.stringify(sent.logs || []).slice(0, 200));
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    console.log('[发码成功] sessionId=', sent.sessionId);

    const login = await post(
      '/api/feishu/login',
      { sessionId: sent.sessionId, auto: true, timeoutMs: 100000 },
      150000,
    );
    if (!login.ok || login.status !== 'need_select') {
      console.log('[接码/校验失败]', login.code, login.error);
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    console.log('[校验通过] 关联', login.accounts.length, '个飞书账号');

    const accs = login.accounts;
    let chosen = accs.find((a) => String(a.userId) === PREFER_USER_ID);
    if (!chosen) {
      const acc = require('../../runtime/snapshots/doubao_accounts.json');
      const have = new Set((acc.accounts || []).map((a) => String(a.userId)));
      chosen = accs.find((a) => !have.has(String(a.userId))) || accs[0];
    }
    console.log('[选号]', chosen.index, chosen.name, chosen.userId);

    const sel = await post('/api/feishu/select', { sessionId: sent.sessionId, index: chosen.index });
    if (!sel.ok) {
      console.log('[选号失败]', sel.error);
      continue;
    }
    console.log('[飞书登录完成]', sel.account.name, 'sessionKey尾号:', (sel.sessionKey || '').slice(-8));

    console.log('[开始自动扫豆包码]…');
    const scan = await post('/api/qr/auto-scan', {
      cookieFile: COOKIE_FILE,
      phone: PHONE,
      skipLimit: true,
      profileKey: chosen.userId,
      sessionKey: sel.sessionKey,
    });
    if (scan.ok) {
      console.log('[全链路成功]', JSON.stringify({
        user: scan.user,
        cookieCount: scan.cookieCount,
        cookieFile: scan.cookieFileName,
        accountId: scan.accountId,
      }, null, 2));
      process.exit(0);
    }
    console.log('[自动扫码失败]', scan.code, scan.error);
    await new Promise((r) => setTimeout(r, 20000));
  }
  console.log('\n4 轮均未成功，退出。');
  process.exit(1);
})().catch((e) => {
  console.error('驱动异常：', e.message);
  process.exit(2);
});
