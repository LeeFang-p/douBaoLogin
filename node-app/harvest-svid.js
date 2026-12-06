/**
 * 独立 s_v_web_id 采集脚本（不启动 HTTP 服务，跑完即退）。
 * 用法：node harvest-svid.js [账号ID1 账号ID2 ... | --all N]
 * 不带参数：自动挑 3 个 session 有效且缺 s_v_web_id 的账号。
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { Db } = require('./server/db');
const { AccountStore } = require('./server/accounts');
const { ProxyPool } = require('./server/proxy-pool');
const browserTransportMod = require('./server/browser-transport');

async function main() {
  const db = new Db();
  const proxyPool = new ProxyPool({ db, logger: (l) => console.log(`[proxy] ${l}`) });
  await proxyPool.init().catch((e) => console.log(`[proxy] init 失败（忽略，走直连）：${e.message}`));
  browserTransportMod.setProxyProvider(() => proxyPool.acquire());

  const store = new AccountStore({
    storeFile: path.join(ROOT, 'doubao_accounts.json'),
    cookieDir: ROOT,
    profilesRoot: path.join(ROOT, '.doubao-browser-profiles'),
    defaultProfileDir: path.join(ROOT, '.doubao-browser-profile'),
    db,
    logger: (l) => console.log(`[accounts] ${l}`),
  });
  // 跳过 load() 的串行回填，直接读 DB 列表
  store.accounts = await db.listDoubaoAccounts(5000);
  console.log(`[harvest] 账号总数 ${store.accounts.length}`);

  const args = process.argv.slice(2);
  let targets;
  if (args.length && args[0] !== '--all') {
    targets = args.map((id) => store.accounts.find((a) => a.id === String(id))).filter(Boolean);
  } else {
    const limit = args[0] === '--all' ? Number(args[1] || 10) : 3;
    targets = store.accounts
      .filter((a) => a.cookies && a.cookies.sessionid && !a.cookies.s_v_web_id && !a.invalid)
      .slice(0, limit);
  }
  console.log(`[harvest] 待采集 ${targets.length} 个：${targets.map((t) => t.id).join(', ')}`);
  if (!targets.length) {
    console.log('[harvest] 无需采集');
    return;
  }

  const results = [];
  for (const t of targets) {
    try {
      const r = await store.harvestDeviceVerify(t.id);
      results.push({ id: t.id, name: t.name, ...r });
      console.log(`[harvest] ${t.id} ${t.name} → ${r.ok ? 'OK ' + r.svid.slice(-8) : 'FAIL ' + (r.error || '')}`);
    } catch (err) {
      results.push({ id: t.id, name: t.name, ok: false, error: err.message });
      console.log(`[harvest] ${t.id} ${t.name} → 异常 ${err.message}`);
    }
  }
  const ok = results.filter((r) => r.ok).length;
  console.log(`[harvest] 完成：成功 ${ok}/${results.length}`);
  console.log(JSON.stringify(results, null, 2));
}

main()
  .catch((e) => { console.error('[harvest] 致命错误：', e); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode || 0));
