'use strict';

/**
 * 从本机豆包客户端读取登录态（Cookie）。
 *
 * 客户端（Chromium 147 / 2.38.16）会把各账号的 Cookie 存在：
 *   <安装目录>/data/Network/Cookies
 *   <安装目录>/data/Partitions/<id>/Network/Cookies
 * 这些 Cookie 以明文 value 存储，可直接读取并复用。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

function candidateRoots() {
  const roots = [];
  if (process.env.DOUBAO_CLIENT_DIR) roots.push(path.resolve(process.env.DOUBAO_CLIENT_DIR));
  const local = process.env.LOCALAPPDATA;
  if (local) roots.push(path.join(local, 'Doubao'));
  roots.push('G:\\Doubao');
  roots.push('C:\\Program Files\\Doubao');
  return [...new Set(roots)];
}

function existingRoot() {
  for (const root of candidateRoots()) {
    if (fs.existsSync(path.join(root, 'app')) || fs.existsSync(path.join(root, 'data'))) return root;
  }
  return '';
}

function cookieDbs(root) {
  const list = [];
  const main = path.join(root, 'data', 'Network', 'Cookies');
  if (fs.existsSync(main)) list.push({ file: main, label: '主配置' });
  const partitions = path.join(root, 'data', 'Partitions');
  if (fs.existsSync(partitions)) {
    for (const name of fs.readdirSync(partitions)) {
      const file = path.join(partitions, name, 'Network', 'Cookies');
      if (fs.existsSync(file)) list.push({ file, label: `分区 ${name}` });
    }
  }
  return list;
}

function readRows(file) {
  if (!DatabaseSync) throw new Error('当前 Node 版本不支持读取 Cookie 数据库');
  const tmp = path.join(os.tmpdir(), `doubao-cookies-${crypto.randomBytes(4).toString('hex')}.db`);
  fs.copyFileSync(file, tmp);
  try {
    const db = new DatabaseSync(tmp, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT host_key, name, value, path, expires_utc FROM cookies " +
            "WHERE host_key LIKE '%doubao.com' AND value <> ''",
        )
        .all();
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function expiryOf(rows) {
  const guard = rows.find((r) => r.name === 'sid_guard');
  const expires = rows
    .map((r) => Number(r.expires_utc) || 0)
    .filter(Boolean)
    .sort((a, b) => b - a)[0];
  const fromGuard = guard && /%7C(\d{10})%7C/.exec(String(guard.value));
  const seconds = fromGuard ? Number(fromGuard[1]) : expires ? expires / 1e6 - 11644473600 : 0;
  return seconds ? new Date(seconds * 1000).toISOString() : '';
}

/** 列出客户端里所有含豆包登录态的配置。 */
function listProfiles() {
  const root = existingRoot();
  if (!root) return { root: '', profiles: [] };
  const profiles = [];
  for (const item of cookieDbs(root)) {
    let rows;
    try {
      rows = readRows(item.file);
    } catch (err) {
      profiles.push({
        id: path.relative(root, item.file),
        label: item.label,
        readable: false,
        error: err.message,
        cookieCount: 0,
      });
      continue;
    }
    const hasSession = rows.some((r) => r.name === 'sessionid' && r.value);
    const stat = fs.statSync(item.file);
    profiles.push({
      id: path.relative(root, item.file),
      label: item.label,
      readable: true,
      loggedIn: hasSession,
      cookieCount: rows.length,
      updatedAt: stat.mtime.toISOString(),
      sessionExpiresAt: expiryOf(rows),
      authStatus: (rows.find((r) => r.name === 'passport_auth_status') || {}).value || '',
    });
  }
  return { root, profiles };
}

/** 按 id 读取该配置的 Cookie 字典。 */
function readProfileCookies(id) {
  const root = existingRoot();
  if (!root) throw new Error('未找到豆包客户端安装目录');
  const target = cookieDbs(root).find((item) => path.relative(root, item.file) === id);
  if (!target) throw new Error('配置不存在或已变更');
  const rows = readRows(target.file);
  const cookies = {};
  for (const row of rows) cookies[row.name] = row.value;
  return { label: target.label, cookies };
}

module.exports = { listProfiles, readProfileCookies, existingRoot };
