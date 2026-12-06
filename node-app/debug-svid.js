/** 调试：单账号开浏览器访问豆包首页，观察页面状态与 cookie 签发过程。 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { getSharedTransport, closeSharedTransport } = require('./server/browser-transport');

const ACC_ID = process.argv[2] || '';

async function main() {
  const { Db } = require('./server/db');
  const db = new Db();
  const rows = await db.listDoubaoAccounts(5000);
  const acc = ACC_ID ? rows.find((a) => a.id === ACC_ID) : rows.find((a) => a.cookies && a.cookies.sessionid && !a.cookies.s_v_web_id && !a.invalid);
  if (!acc) { console.log('找不到目标账号'); return; }
  console.log(`目标：${acc.id} ${acc.name}`);

  const profileDir = acc.profileDir
    ? path.join(ROOT, '.doubao-browser-profiles', acc.profileDir)
    : path.join(ROOT, '.doubao-browser-profile');
  console.log('profileDir =', profileDir);

  // 直连（不走代理），排除代理干扰
  const t = getSharedTransport({ profileDir, proxy: '', logger: (l) => console.log(`[br] ${l}`) });
  await t.setCookiesForDomain(acc.cookies || {}, '.doubao.com');
  await t.navigateAny('https://www.doubao.com/', 30000);
  for (let i = 1; i <= 10; i += 1) {
    await new Promise((r) => setTimeout(r, 3000));
    const all = await t.cookies().catch(() => ({}));
    const names = Object.keys(all);
    const svid = all.s_v_web_id || '';
    const html = await t.outerHtml().catch((e) => `outerHtml失败:${e.message}`);
    const head = String(html).slice(0, 120).replace(/\s+/g, ' ');
    console.log(`#${i} svid=${svid ? '有(尾' + svid.slice(-8) + ')' : '无'} cookies=${names.length} [${names.slice(0, 14).join(',')}]`);
    console.log(`   html=${head}`);
    if (svid) { console.log('✅ 已签发:', svid); break; }
  }
  await closeSharedTransport(profileDir).catch(() => {});
}

main().catch((e) => { console.error('调试失败：', e.message); process.exitCode = 1; }).finally(() => process.exit(process.exitCode || 0));
