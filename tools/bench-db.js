'use strict';

/** 临时性能对比脚本：量一遍豆包账号启动路径的往返成本。用完可删。 */
const fs = require('node:fs');
const path = require('node:path');

const { Db } = require('../node-app/server/db');

const storeFile = path.join(__dirname, '..', 'doubao_accounts.json');

function ms(t) {
  return `${Date.now() - t}ms`;
}

(async () => {
  const db = new Db();
  await db.ready;

  let t = Date.now();
  const parsed = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const snapshot = (parsed.accounts || []).filter((a) => a && (a.userId || a.id));
  console.log(`读取快照 ${snapshot.length} 条: ${ms(t)}`);

  const rows = snapshot.map((a) => ({
    accId: a.accId || a.id || '',
    id: a.id || a.accId || '',
    userId: a.userId || '',
    name: a.name || '',
    secUid: a.secUid || '',
    avatar: a.avatar || '',
    mobile: a.mobile || '',
    cookieFile: a.cookieFile || '',
    cookies: a.cookies || {},
    cookieCount: a.cookies ? Object.keys(a.cookies).length : 0,
    dpopPriv: a.dpopPriv || '',
    dpopPub: a.dpopPub || null,
    lark: a.lark || null,
    lastKeepAliveAt: a.lastKeepAliveAt || 0,
    nextDueAt: a.nextDueAt || 0,
    invalid: Boolean(a.invalid),
    lastError: a.lastError || '',
    profileDir: a.profileDir || '',
    com: a.com || '',
    phone: a.phone || '',
    source: a.source || '',
    watermarkStatus: a.watermarkStatus || '',
    watermarkAt: a.watermarkAt || 0,
    createdAt: a.createdAt,
  }));

  t = Date.now();
  const n1 = await db.backfillDoubaoAccounts(rows);
  console.log(`批量回填 backfillDoubaoAccounts: ${ms(t)} (rowCount=${n1})`);

  t = Date.now();
  const fixed = await db.repairDoubaoAccIds();
  console.log(`repairDoubaoAccIds: ${ms(t)} (fixed=${fixed})`);

  t = Date.now();
  const list = await db.listDoubaoAccounts(5000);
  console.log(`listDoubaoAccounts: ${ms(t)} (${list.length} 行)`);

  t = Date.now();
  const n2 = await db.saveDoubaoAccounts(rows);
  console.log(`批量保存 saveDoubaoAccounts: ${ms(t)} (rowCount=${n2})`);

  t = Date.now();
  const list2 = await db.listDoubaoAccounts(5000);
  console.log(`再次 listDoubaoAccounts: ${ms(t)} (${list2.length} 行)`);

  await db.close();
})().catch((err) => {
  console.error('ERR', err.message);
  process.exit(1);
});
