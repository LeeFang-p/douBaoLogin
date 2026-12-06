'use strict';

/**
 * 存量账号 login_method 回填（一次性）。
 *
 * 背景：以前「登录方式」只写 login_records.json，且首次迁移把 85 个豆包号
 * 全标成 doubao_sms（手机号为空），手动飞书扫码又完全不写记录，所以不可靠。
 * 现在改成账号创建时一次性写入 dl_*_accounts.login_method，这里按证据回填一次。
 *
 * 豆包号判定优先级：
 *   1. login_records 里明确是 feishu_auto_doubao → feishu_auto_doubao
 *   2. 有飞书绑定关系（dl_feishu_doubao_bindings） → feishu_auto_doubao（飞书链路）
 *   3. login_records 里是 doubao_sms 且该记录手机号非空 → doubao_sms
 *   4. source=reauth → feishu_auto_doubao
 *   5. 其余 → unknown（不猜）
 *
 * 飞书号判定优先级：
 *   1. login_records 里 feishu_sms 且记录手机号非空 → feishu_sms（种子迁移的 1000 条手机号为空，不认）
 *   2. 有 suite_session_key → feishu_sms（有会话必然登录过）
 *   3. source=register → feishu_register
 *   4. 其余 → unknown
 *
 * 用法：node tools/backfill-login-method.js [--apply]
 * 默认只打印分布，不写库；--apply 才执行 UPDATE。
 */

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
// pg 装在 node-app/server/node_modules，脚本在 tools/ 下，显式从 server 目录解析
const { Pool } = createRequire(path.join(ROOT, 'node-app/server/_'))('pg');
const RECORD_FILE = path.join(ROOT, 'login_records.json');
const APPLY = process.argv.includes('--apply');
const PG = {
  host: '152.175.227.134',
  port: 5432,
  database: 'qoraFast',
  user: 'postgres',
  password: 'PhZ7mNWmwW4SiB3b',
  max: 2,
  connectionTimeoutMillis: 8000,
};

function loadRecords() {
  try {
    const d = JSON.parse(fs.readFileSync(RECORD_FILE, 'utf8'));
    return Array.isArray(d.records) ? d.records : [];
  } catch {
    return [];
  }
}

/** 取每个 (platform,userId) 的「最后一次」记录，按时间倒序覆盖。 */
function lastMethodMap(records) {
  const map = new Map();
  for (const r of records) {
    if (!r || !r.userId || !r.platform) continue;
    const key = `${r.platform}:${r.userId}`;
    const prev = map.get(key);
    if (!prev || String(r.loggedAt || '') >= String(prev.loggedAt || '')) map.set(key, r);
  }
  return map;
}

(async () => {
  const pool = new Pool(PG);
  try {
    const records = loadRecords();
    const byKey = lastMethodMap(records);
    console.log(`登录流水 ${records.length} 条，覆盖 ${byKey.size} 个账号\n`);

    // ---- 豆包号 ----
    const dRows = (await pool.query(`
      SELECT d.user_id, d.source, d.phone, d.mobile, d.cookies,
             b.feishu_user_id
        FROM dl_doubao_accounts d
        LEFT JOIN dl_feishu_doubao_bindings b ON b.doubao_user_id = d.user_id
    `)).rows;
    const doubaoUpdates = [];
    const dStat = {};
    const seenDoubao = new Set();
    for (const r of dRows) {
      const uid = String(r.user_id || '');
      if (!uid || seenDoubao.has(uid)) continue;
      seenDoubao.add(uid);
      const rec = byKey.get(`doubao:${uid}`);
      let method;
      let why;
      if (rec && rec.loginMethod === 'feishu_auto_doubao') {
        method = 'feishu_auto_doubao'; why = '记录:自动授权';
      } else if (r.feishu_user_id) {
        method = 'feishu_auto_doubao'; why = '有飞书绑定';
      } else if (rec && rec.loginMethod === 'doubao_sms' && String(rec.phone || '').replace(/\D/g, '').length >= 11) {
        method = 'doubao_sms'; why = '记录:短信且手机号非空';
      } else if (r.source === 'reauth') {
        method = 'feishu_auto_doubao'; why = 'source=reauth';
      } else if (rec && rec.loginMethod === 'doubao_sms') {
        method = 'unknown'; why = '种子误标(手机号空)';
      } else {
        method = 'unknown'; why = '无可靠记录';
      }
      dStat[method] = (dStat[method] || 0) + 1;
      doubaoUpdates.push({ uid, method, why });
    }
    console.log('豆包号回填分布：', dStat);

    // ---- 飞书号 ----
    const fRows = (await pool.query(`
      SELECT user_id, source, suite_session_key FROM dl_feishu_accounts
    `)).rows;
    const feishuUpdates = [];
    const fStat = {};
    for (const r of fRows) {
      const uid = String(r.user_id || '');
      if (!uid) continue;
      const rec = byKey.get(`feishu:${uid}`);
      let method;
      if (rec && rec.loginMethod === 'feishu_sms'
          && String(rec.phone || '').replace(/\D/g, '').length >= 11) {
        method = 'feishu_sms';
      } else if (String(r.suite_session_key || '')) {
        method = 'feishu_sms';
      } else if (r.source === 'register') {
        method = 'feishu_register';
      } else {
        method = 'unknown';
      }
      fStat[method] = (fStat[method] || 0) + 1;
      feishuUpdates.push({ uid, method });
    }
    console.log('飞书号回填分布：', fStat);

    // 抽样打印依据
    const byWhy = {};
    for (const u of doubaoUpdates) (byWhy[u.why] || (byWhy[u.why] = [])).push(u.uid);
    console.log('\n豆包判定依据样本：');
    for (const [why, uids] of Object.entries(byWhy)) {
      console.log(`  ${why}: ${uids.length} 个，例 ${uids.slice(0, 3).join(', ')}`);
    }

    if (!APPLY) {
      console.log('\n[dry-run] 未写库。确认后加 --apply 执行。');
      return;
    }

    // 批量 UPDATE（按 method 分组，一组一条 SQL）
    const applyGroups = async (table, updates) => {
      const groups = {};
      for (const u of updates) (groups[u.method] || (groups[u.method] = [])).push(u.uid);
      for (const [method, uids] of Object.entries(groups)) {
        for (let i = 0; i < uids.length; i += 500) {
          const part = uids.slice(i, i + 500);
          await pool.query(
            `UPDATE ${table} SET login_method = $1 WHERE user_id = ANY($2::text[])`,
            [method, part],
          );
        }
      }
    };
    await applyGroups('dl_doubao_accounts', doubaoUpdates);
    await applyGroups('dl_feishu_accounts', feishuUpdates);
    console.log('\n[apply] 回填完成。');

    const check = await pool.query(`
      SELECT 'doubao' t, login_method, count(*) n FROM dl_doubao_accounts GROUP BY 1,2
      UNION ALL
      SELECT 'feishu' t, login_method, count(*) n FROM dl_feishu_accounts GROUP BY 1,2
      ORDER BY 1,3 DESC
    `);
    console.log('\n落库核对：');
    check.rows.forEach((r) => console.log(`  ${r.t.padEnd(7)} ${(r.login_method || '(空)').padEnd(22)} ${r.n}`));
  } finally {
    await pool.end();
  }
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
