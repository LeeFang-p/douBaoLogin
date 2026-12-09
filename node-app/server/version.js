'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');

const SERVER_DIR = __dirname;
const PROJECT_ROOT = path.resolve(SERVER_DIR, '..', '..');
const STARTED_AT = Date.now();

const CORE_FILES = [
  'node-app/server/index.js',
  'node-app/server/db.js',
  'node-app/server/accounts.js',
  'node-app/server/cluster-manager.js',
  'node-app/server/cluster-scheduler.js',
  'node-app/server/video-generator.js',
  'node-app/server/video-exec-pool.js',
  'node-app/server/sms-list-engine.js',
  'doubao-web-mcp/oss_uploader.py',
  'doubao-web-mcp/canvas_video_cli.py',
];

let _cached = null;

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function detectGitCommit() {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).toString('utf8').trim();
  } catch {
    return '';
  }
}

function computeCodeHash() {
  const hash = crypto.createHash('sha256');
  let latestMtime = 0;
  for (const rel of CORE_FILES) {
    const full = path.join(PROJECT_ROOT, rel);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs > latestMtime) latestMtime = Math.round(st.mtimeMs);
      const buf = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      hash.update(rel);
      hash.update('\0');
      hash.update(buf);
      hash.update('\0');
    } catch {
      hash.update(rel);
      hash.update('\0MISSING\0');
    }
  }
  return {
    codeHash: hash.digest('hex').slice(0, 8),
    latestFileMtime: latestMtime,
  };
}

function getServerVersion({ refresh = false } = {}) {
  if (_cached && !refresh) return _cached;
  const pkg = readJsonSafe(path.join(PROJECT_ROOT, 'node-app', 'package.json')) || {};
  const buildInfo = readJsonSafe(path.join(SERVER_DIR, 'build-info.json')) || {};
  const version = String(buildInfo.version || pkg.version || '1.0.0').trim();
  const commit = String(buildInfo.commit || detectGitCommit() || '').trim();
  const { codeHash, latestFileMtime } = computeCodeHash();
  const builtAt = Number(buildInfo.builtAt || latestFileMtime || STARTED_AT);
  const label = commit
    ? `v${version} · ${commit} (#${codeHash})`
    : `v${version} · #${codeHash}`;
  _cached = {
    version,
    commit,
    codeHash,
    label,
    builtAt,
    startedAt: STARTED_AT,
    nodeVersion: process.version,
  };
  return _cached;
}

module.exports = { getServerVersion };
