'use strict';

/**
 * 一次性迁移脚本：doubao_login.db (SQLite) → 远程 PostgreSQL qoraFast（dl_ 前缀表）。
 *
 * 用法：node migrate-sqlite-to-pg.js [--dry-run]
 * 幂等：先 TRUNCATE dl_* 再整表写入；写完把 SERIAL 序列拨到 MAX(id)。
 */

const path = require('node:path');
const Database = require('better-sqlite3');
const { Db } = require('./db');

const DRY = process.argv.includes('--dry-run');
const SQLITE_FILE = path.join(__dirname, '../..', 'doubao_login.db');

const TABLES = [
  { name: 'dl_feishu_accounts', pk: null },
  { name: 'dl_doubao_accounts', pk: 'id' },
  { name: 'dl_batch_tasks', pk: 'id' },
  { name: 'dl_feishu_doubao_bindings', pk: null },
  { name: 'dl_video_tasks', pk: 'id' },
];

async function main() {
  const lite = new Database(SQLITE_FILE, { readonly: true });
  const db = new Db();
  await db.ready; // 等建表完成

  const report = [];
  for (const t of TABLES) {
    const cols = lite.prepare(`PRAGMA table_info(${t.name.replace('dl_', '')})`).all().map((c) => c.name);
    const rows = lite.prepare(`SELECT * FROM ${t.name.replace('dl_', '')}`).all();
    if (!DRY) {
      await db.pool.query(`TRUNCATE TABLE ${t.name} RESTART IDENTITY CASCADE`);
      for (const row of rows) {
        const values = cols.map((c) => (row[c] === undefined ? null : row[c]));
        const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
        const collist = cols.join(', ');
        await db.pool.query(
          `INSERT INTO ${t.name} (${collist}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values,
        );
      }
      if (t.pk && rows.length) {
        await db.pool.query(
          `SELECT setval(pg_get_serial_sequence('${t.name}', '${t.pk}'), (SELECT MAX(${t.pk}) FROM ${t.name}))`,
        );
      }
    }
    report.push({ table: t.name, sqlite: rows.length });
  }

  // 校验：PG 侧行数应与 SQLite 一致
  let ok = true;
  for (const r of report) {
    const pg = (await db.pool.query(`SELECT COUNT(*) AS n FROM ${r.table}`)).rows[0].n;
    const match = pg === r.sqlite;
    if (!match) ok = false;
    console.log(`${match ? '✓' : '✗'} ${r.table}: sqlite=${r.sqlite} pg=${pg}`);
  }
  console.log(ok ? '迁移完成，行数一致' : '存在行数不一致，请检查');
  await db.close();
  lite.close();
  if (!ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error('迁移失败：', err.message);
  process.exit(1);
});
