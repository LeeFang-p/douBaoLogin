'use strict';

/**
 * 全量重授权器：把所有未绑定豆包的飞书号，用存量 Cookie 直接授权豆包（不发短信）。
 *
 * 流程（每号）：
 *   取未绑定飞书号 → 按号隔离浏览器 profile + Cookie 文件 → 豆包二维码 token
 *   → 飞书存量 Cookie autoScan OAuth → code 换豆包会话 → 豆包 CK 入库 + 写绑定 → 关浏览器
 *
 * 用法：
 *   node reauth-runner.js                 # 前台跑，Ctrl+C 可停（优雅收敛当前号）
 *   REAUTH_CONCURRENCY=4 node reauth-runner.js   # 并发路数，默认 4
 *
 * 进度查询：node reauth-runner.js --status  （查 PG 绑定数 vs 飞书数）
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { Db } = require('./db');
const { QrLoginManager } = require('./qr-login');
const { FeishuQrLogin } = require('./feishu-qr-login');
const { AccountStore } = require('./accounts');
const { getSharedTransport, closeSharedTransport } = require('./browser-transport');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
const COOKIE_DIR = process.env.COOKIE_DIR
  ? path.resolve(process.env.COOKIE_DIR)
  : path.join(RUNTIME_DIR, 'cookies');
const SNAPSHOT_DIR = path.join(RUNTIME_DIR, 'snapshots');
const CONCURRENCY = Math.max(1, Math.min(12, Number(process.env.REAUTH_CONCURRENCY) || 4));
const RETRY_PER_ACCOUNT = 2;

let stopped = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (stopped) process.exit(1);
    stopped = true;
    log(`收到 ${sig}，当前号处理完后优雅停止…`);
  });
}

// 自带文件日志：脱离 shell 运行时输出不丢（Start-Process 无重定向也能查进度）
const LOG_FILE = path.join(__dirname, 'reauth-run.log');
const origLog = log;
log = (line) => {
  origLog(line);
  try { require('node:fs').appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ }
};

const stats = { total: 0, done: 0, ok: 0, failed: 0, skipped: 0, startedAt: Date.now() };
const failures = [];

function log(line) {
  console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`);
}

async function authOne(db, accountStore, f) {
  const profileKey = String(f.user_id).replace(/[^\w-]/g, '').slice(-16) || crypto.randomBytes(6).toString('hex');
  const profileDir = path.join(PROJECT_ROOT, '.doubao-profile-' + profileKey);
  const cookieFile = path.join(COOKIE_DIR, `doubao_reauth_${profileKey}.json`);
  const cookies = JSON.parse(f.cookies || '{}');
  if (!Object.keys(cookies).length) throw Object.assign(new Error('无存量 Cookie'), { code: 'NO_COOKIES' });

  const qr = new QrLoginManager({
    profileDir,
    cookieDir: COOKIE_DIR,
    logger: () => {},
  });
  const { token } = await qr.start({ cookieFile, profileDir });

  const feishuQr = new FeishuQrLogin({
    profileDir,
    logger: () => {},
    onAccount: async ({ user, cookies: ck, cookieFile: file }) => {
      const accId = await accountStore.upsertFromLogin(user, ck, path.basename(file), {
        source: 'reauth',
        loginMethod: 'feishu_auto_doubao',
        phone: f.phone || '',
        com: f.com || '',
      });
      await db.upsertBinding({
        feishuUserId: f.user_id,
        doubaoUserId: user.userId,
        phone: f.phone || '',
        source: 'reauth',
      }).catch(() => {});
      return accId;
    },
  });

  try {
    const result = await feishuQr.autoScan({ token, cookies, cookieFile, profileDir });
    return `${result.user.name || result.user.userId}（Cookie ${result.cookieCount} 条）`;
  } finally {
    // 用完即关：该号专属浏览器实例立即释放，防止几百个并存压垮机器
    await closeSharedTransport(profileDir).catch(() => {});
  }
}

async function worker(id, db, accountStore, queue) {
  for (;;) {
    const f = queue.shift();
    if (!f || stopped) return;
    let lastErr = null;
    for (let attempt = 1; attempt <= RETRY_PER_ACCOUNT; attempt++) {
      if (stopped) return;
      try {
        const detail = await authOne(db, accountStore, f);
        stats.done += 1;
        stats.ok += 1;
        log(`✅ [${stats.done}/${stats.total}] ${f.name || f.user_id} → ${detail}`);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < RETRY_PER_ACCOUNT) await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (lastErr) {
      stats.done += 1;
      stats.failed += 1;
      failures.push({ userId: f.user_id, name: f.name, code: lastErr.code || '', error: lastErr.message });
      log(`❌ [${stats.done}/${stats.total}] ${f.name || f.user_id}: ${lastErr.code || ''} ${lastErr.message}`);
    }
    // 号与号之间留 1~2s 间隔，降低同 IP 高频触发风控的概率
    await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000));
  }
}

async function loadUnbound(db) {
  const r = await db.pool.query(`
    SELECT f.user_id, f.name, f.cookies, coalesce(f.phone, '') AS phone, coalesce(f.com, '') AS com
    FROM dl_feishu_accounts f
    WHERE NOT EXISTS (SELECT 1 FROM dl_feishu_doubao_bindings b WHERE b.feishu_user_id = f.user_id)
    ORDER BY f.updated_at DESC
  `);
  return r.rows;
}

/**
 * 启动自愈：清掉上一轮遗留的孤儿 Chrome（user-data-dir 带 .doubao-profile- 前缀的调试实例）。
 * 只影响本授权器的浏览器命名空间，不碰 API 保活的 .doubao-browser-profile*。
 */
function killStaleProfileBrowsers() {
  return new Promise((resolve) => {
    const ps = `Get-CimInstance Win32_Process -Filter "name='chrome.exe'" | Where-Object { $_.CommandLine -like '*.doubao-profile-*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 30_000 }, (err, _out, stderr) => {
      if (err) log(`清理孤儿浏览器失败（忽略继续）：${String(stderr || err.message).slice(0, 100)}`);
      else log('已清理上一轮遗留的孤儿浏览器');
      resolve();
    });
  });
}

async function main() {
  if (process.argv.includes('--status')) {
    const db = new Db();
    const fe = (await db.pool.query('SELECT count(*) n FROM dl_feishu_accounts')).rows[0].n;
    const bd = (await db.pool.query('SELECT count(DISTINCT feishu_user_id) n FROM dl_feishu_doubao_bindings')).rows[0].n;
    const dou = (await db.pool.query('SELECT count(*) n FROM dl_doubao_accounts')).rows[0].n;
    console.log(`飞书 ${fe} 个 · 已绑定 ${bd} 个 · 豆包 CK ${dou} 个 · 待授权 ${fe - bd} 个`);
    process.exit(0);
  }

  const db = new Db();
  await killStaleProfileBrowsers();
  const accountStore = new AccountStore({
    storeFile: path.join(SNAPSHOT_DIR, 'doubao_accounts.json'),
    cookieDir: COOKIE_DIR,
    profilesRoot: path.join(PROJECT_ROOT, '.doubao-browser-profiles'),
    defaultProfileDir: path.join(PROJECT_ROOT, '.doubao-browser-profile'),
    db,
    logger: () => {},
  });

  const accounts = await loadUnbound(db);
  stats.total = accounts.length;
  log(`待授权飞书号 ${accounts.length} 个，并发 ${CONCURRENCY} 路（浏览器授权，预计 ${(accounts.length * 25 / CONCURRENCY / 3600).toFixed(1)} 小时）`);

  const queue = accounts;
  await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i + 1, db, accountStore, queue)));

  const mins = Math.round((Date.now() - stats.startedAt) / 60000);
  log(`完成：成功 ${stats.ok} · 失败 ${stats.failed} · 用时 ${mins} 分钟`);
  if (failures.length) {
    log(`失败明细（前 20 条）：`);
    for (const f of failures.slice(0, 20)) log(`  ${f.name || f.userId}: [${f.code}] ${f.error}`);
    const fs = require('node:fs');
    const out = path.join(PROJECT_ROOT, 'reauth_failures.json');
    fs.writeFileSync(out, JSON.stringify(failures, null, 2));
    log(`全部 ${failures.length} 条失败已写入 ${out}`);
  }
  process.exit(stopped ? 2 : 0);
}

main().catch((err) => {
  console.error('[致命]', err.message);
  process.exit(1);
});
