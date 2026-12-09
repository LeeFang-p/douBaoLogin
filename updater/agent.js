'use strict';

/**
 * 云工作机独立自动更新守护进程（DoubaoUpdater）：
 *   - 独立于 DoubaoServer 运行，零外部 npm 依赖；
 *   - 定时轮询独立版本中心（release-server）的 /api/releases/latest；
 *   - 发现新版本后：下载雨云 OSS 安装包 → 校验 SHA256 → 优雅排空本机在途视频/接码任务
 *     → 备份旧代码 → 严格白名单覆盖新代码（绝不触碰 runtime/、oss-config.json、.venv/、doubao_output/）
 *     → 核心运行环境自检补齐（Python .venv + curl_cffi/certifi/aiohttp/... + node_modules）
 *     → 重启 DoubaoSignServer / DoubaoExecPool / DoubaoServer
 *     → 35 秒健康自检 → 通过即自动删除旧版本备份与安装包，失败则自动回滚旧版本！
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
const RELEASES_DIR = path.join(PROJECT_ROOT, 'releases');
const STAGING_DIR = path.join(RELEASES_DIR, 'staging');
const CONFIG_FILE = path.join(RUNTIME_DIR, 'updater-config.json');
const NODE_ID_FILE = path.join(RUNTIME_DIR, 'node-id.json');
const INTERNAL_TOKEN_FILE = path.join(RUNTIME_DIR, 'internal-token.txt');
const LOCK_FILE = path.join(RUNTIME_DIR, 'updater.lock');
const DEPS_STATE_FILE = path.join(RUNTIME_DIR, 'updater-deps.json');
const CFG_STATE_FILE = path.join(RUNTIME_DIR, 'updater-config-state.json');
const DB_CONFIG_FILE = path.join(RUNTIME_DIR, 'db-config.json');
const OSS_CONFIG_FILE = path.join(PROJECT_ROOT, 'doubao-web-mcp', 'oss-config.json');
const LOG_FILE = path.join(RUNTIME_DIR, 'updater.log');

fs.mkdirSync(RUNTIME_DIR, { recursive: true });
fs.mkdirSync(STAGING_DIR, { recursive: true });

function log(...args) {
  const line = `${new Date().toISOString()} [updater] ${args.join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
  } catch { /* ignore */ }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

// ---------------- 单实例锁 ----------------
function acquireSingleInstanceLock() {
  const existing = readJsonSafe(LOCK_FILE, null);
  if (existing && existing.pid && existing.pid !== process.pid) {
    let alive = false;
    try { process.kill(existing.pid, 0); alive = true; } catch { alive = false; }
    if (alive && Date.now() - Number(existing.at || 0) < 5 * 60_000) {
      log(`检测到已有 DoubaoUpdater 实例运行中 (pid=${existing.pid})，本实例退出`);
      process.exit(0);
    }
  }
  const write = () => {
    try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch { /* ignore */ }
  };
  write();
  const t = setInterval(write, 30_000);
  if (t.unref) t.unref();
}

function loadUpdaterConfig() {
  const raw = readJsonSafe(CONFIG_FILE, {}) || {};
  return {
    enabled: raw.enabled !== false,
    releaseServerUrl: String(process.env.RELEASE_SERVER_URL || raw.releaseServerUrl || '').replace(/\/+$/, ''),
    apiToken: String(process.env.RELEASE_API_TOKEN || raw.apiToken || '').trim(),
    pollIntervalSec: Math.max(15, Math.min(3600, Number(raw.pollIntervalSec) || 60)),
    drainTimeoutSec: Math.max(30, Math.min(3600, Number(raw.drainTimeoutSec) || 1200)),
    localServerPort: Number(raw.localServerPort || process.env.PORT || 3001),
  };
}

function getNodeIdentity() {
  const info = readJsonSafe(NODE_ID_FILE, {}) || {};
  return {
    nodeId: String(info.nodeId || os.hostname()),
    nodeName: String(info.nodeName || os.hostname()),
  };
}

function getInternalToken() {
  try {
    return fs.readFileSync(INTERNAL_TOKEN_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

function getLocalVersionInfo() {
  try {
    delete require.cache[require.resolve(path.join(PROJECT_ROOT, 'node-app', 'server', 'version.js'))];
    const { getServerVersion } = require(path.join(PROJECT_ROOT, 'node-app', 'server', 'version.js'));
    return getServerVersion({ refresh: true });
  } catch {
    const bi = readJsonSafe(path.join(PROJECT_ROOT, 'node-app', 'server', 'build-info.json'), {}) || {};
    const pkg = readJsonSafe(path.join(PROJECT_ROOT, 'node-app', 'package.json'), {}) || {};
    return {
      version: String(bi.version || pkg.version || '1.0.0'),
      commit: String(bi.commit || ''),
      codeHash: String(bi.codeHash || ''),
    };
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 核心运行环境自检 & 自动补齐 ----------------

function checkRuntimeEnv() {
  const issues = [];
  const venvPy = process.platform === 'win32'
    ? path.join(PROJECT_ROOT, 'doubao-web-mcp', '.venv', 'Scripts', 'python.exe')
    : path.join(PROJECT_ROOT, 'doubao-web-mcp', '.venv', 'bin', 'python');
  if (!fs.existsSync(venvPy)) {
    issues.push('缺少 Python .venv');
  } else {
    const r = spawnSync(venvPy, ['-c', 'import curl_cffi, aiohttp, httpx, certifi, PIL, cryptography, imageio_ffmpeg'], {
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.status !== 0) {
      const errLine = String(r.stderr || '').trim().split(/\r?\n/).pop() || 'Python 依赖缺失';
      issues.push(errLine.slice(0, 120));
    }
  }
  if (!fs.existsSync(path.join(PROJECT_ROOT, 'node-app', 'server', 'node_modules'))) {
    issues.push('缺少 server/node_modules');
  }
  if (!fs.existsSync(path.join(PROJECT_ROOT, 'doubao-web-mcp', 'canvas-sign', 'node_modules'))) {
    issues.push('缺少 canvas-sign/node_modules');
  }
  return { ok: issues.length === 0, detail: issues.length ? issues.join('; ') : 'Python .venv 与 Node 依赖完整' };
}

function healRuntimeEnv(targetDeps = {}) {
  const prevDeps = readJsonSafe(DEPS_STATE_FILE, {}) || {};
  const mcpDir = path.join(PROJECT_ROOT, 'doubao-web-mcp');
  const venvPy = process.platform === 'win32'
    ? path.join(mcpDir, '.venv', 'Scripts', 'python.exe')
    : path.join(mcpDir, '.venv', 'bin', 'python');

  // 1) Python .venv 缺失自动创建
  if (!fs.existsSync(venvPy)) {
    log('检测到缺失 Python .venv，正在自动创建...');
    const sysPy = process.platform === 'win32' ? 'python' : 'python3';
    spawnSync(sysPy, ['-m', 'venv', path.join(mcpDir, '.venv')], { stdio: 'inherit', timeout: 120_000 });
  }

  // 2) Python 核心库缺失或 requirements.txt 哈希变化 → 自动补装（带 PYTHONUTF8=1 防 Windows GBK 报错）
  let needPyInstall = Boolean(targetDeps.pyReqHash && targetDeps.pyReqHash !== prevDeps.pyReqHash);
  if (!needPyInstall && fs.existsSync(venvPy)) {
    const chk = spawnSync(venvPy, ['-c', 'import curl_cffi, aiohttp, httpx, certifi, PIL, cryptography, imageio_ffmpeg'], { timeout: 15_000 });
    if (chk.status !== 0) needPyInstall = true;
  }
  if (needPyInstall && fs.existsSync(venvPy)) {
    log('正在自动补齐/更新 Python 依赖...');
    const reqFile = path.join(mcpDir, 'requirements.txt');
    const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    let r = spawnSync(venvPy, [
      '-m', 'pip', 'install', '--no-cache-dir', '--prefer-binary', '-r', reqFile,
      '-i', 'https://mirrors.aliyun.com/pypi/simple/', '--trusted-host', 'mirrors.aliyun.com',
    ], { cwd: mcpDir, env, timeout: 600_000, stdio: 'pipe' });
    if (r.status !== 0) {
      log('阿里云 PyPI 镜像安装未完全成功，回退官方 PyPI 重试...');
      r = spawnSync(venvPy, ['-m', 'pip', 'install', '--no-cache-dir', '--prefer-binary', '-r', reqFile], {
        cwd: mcpDir, env, timeout: 600_000, stdio: 'pipe',
      });
    }
    if (r.status !== 0) {
      log('Python 依赖补装告警：', String(r.stderr || '').slice(-300));
    } else {
      log('Python 依赖自检补齐完成');
    }
  }

  // 3) Node server / canvas-sign 依赖缺失或 package.json 变更 → 自动 npm install --omit=dev
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const serverDir = path.join(PROJECT_ROOT, 'node-app', 'server');
  if (!fs.existsSync(path.join(serverDir, 'node_modules')) || (targetDeps.serverPkgHash && targetDeps.serverPkgHash !== prevDeps.serverPkgHash)) {
    log('正在自动安装/更新 node-app/server 依赖...');
    spawnSync(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: serverDir, timeout: 300_000, stdio: 'pipe' });
  }
  const signDir = path.join(mcpDir, 'canvas-sign');
  if (!fs.existsSync(path.join(signDir, 'node_modules')) || (targetDeps.signPkgHash && targetDeps.signPkgHash !== prevDeps.signPkgHash)) {
    log('正在自动安装/更新 canvas-sign 依赖...');
    spawnSync(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: signDir, timeout: 300_000, stdio: 'pipe' });
  }

  try {
    fs.writeFileSync(DEPS_STATE_FILE, JSON.stringify({ ...prevDeps, ...targetDeps, updatedAt: Date.now() }, null, 2));
  } catch { /* ignore */ }
}

// ---------------- 与本地 DoubaoServer 通信（排空/查活跃任务/健康自检） ----------------

async function localServerFetch(port, reqPath, opts = {}) {
  const token = getInternalToken();
  const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'x-internal-token': token } : {}),
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

async function setLocalDraining(port, draining) {
  const attempts = draining ? 2 : 6;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const r = await localServerFetch(port, '/api/internal/drain', {
        method: 'POST',
        body: JSON.stringify({ draining: Boolean(draining) }),
      });
      if (r.ok) return true;
    } catch { /* 等待服务启动就绪 */ }
    if (i < attempts - 1) await sleep(2500);
  }
  return false;
}

async function waitForPortReady(port, timeoutSec = 30) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const r = await localServerFetch(port, '/api/version');
      if (r.ok) return true;
    } catch { /* 等待启动 */ }
    await sleep(1500);
  }
  return false;
}

async function waitForGracefulDrain(port, timeoutSec, onTick) {
  await setLocalDraining(port, true);
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const r = await localServerFetch(port, '/api/internal/activity');
      if (r.ok) {
        const vRun = Number(r.data.videoRunning || 0);
        const sRun = Number(r.data.smsRunning || 0);
        if (vRun === 0 && sRun === 0) {
          log('本机在途任务已完全排空，可以安全升级');
          return true;
        }
        if (onTick) await onTick(`等待在途任务跑完：视频 ${vRun} 个 / 接码 ${sRun} 个`);
      } else {
        return true; // 本机服务未运行，可直接更新
      }
    } catch {
      return true;
    }
    await sleep(5000);
  }
  log(`排空等待达到上限 ${timeoutSec}s，继续执行升级`);
  return true;
}

function probeTcpPort(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

// ---------------- 严格白名单备份 / 覆盖 / 回滚 ----------------

const PROTECTED_TOP = new Set([
  'runtime',
  'releases',
  'doubao_output',
  '.doubao-browser-profile',
  '.doubao-browser-profiles',
  '.doubao-devices',
  'release-server',
  'updater',
]);

function isProtectedRelPath(rel) {
  const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.includes('..')) return true;
  const parts = norm.split('/');
  if (PROTECTED_TOP.has(parts[0])) return true;
  if (parts.some((p) => p.startsWith('.doubao-'))) return true;
  if (parts.includes('node_modules') || parts.includes('.venv') || parts.includes('__pycache__') || parts.includes('risk-debug')) return true;
  if (norm === 'doubao-web-mcp/oss-config.json') return true;
  return false;
}

function copyFiltered(src, dest, relBase = '') {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (isProtectedRelPath(rel)) continue;
      copyFiltered(path.join(src, ent.name), path.join(dest, ent.name), rel);
    }
  } else {
    if (isProtectedRelPath(relBase)) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function backupCurrentCode(backupDir) {
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.mkdirSync(backupDir, { recursive: true });
  const targets = [
    'node-app/package.json',
    'node-app/server',
    'node-app/web/dist',
    'doubao-web-mcp',
  ];
  for (const rel of targets) {
    const src = path.join(PROJECT_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    copyFiltered(src, path.join(backupDir, rel), rel);
  }
}

function restoreBackupCode(backupDir) {
  if (!fs.existsSync(backupDir)) return;
  copyFiltered(backupDir, PROJECT_ROOT, '');
}

function extractZip(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`,
    ], { timeout: 120_000, stdio: 'pipe' });
    if (r.status !== 0) throw new Error(`Expand-Archive 解压失败：${String(r.stderr || '').slice(-200)}`);
  } else {
    const r = spawnSync('unzip', ['-oq', zipPath, '-d', destDir], { timeout: 120_000, stdio: 'pipe' });
    if (r.status !== 0) throw new Error(`unzip 解压失败：${String(r.stderr || '').slice(-200)}`);
  }
}

// ---------------- 启停本机 3 大服务（Windows 计划任务） ----------------

function stopWorkerServices(port) {
  if (process.platform === 'win32') {
    const ps = `
      foreach ($pt in @(${port}, 3009)) {
        $pids = (Get-NetTCPConnection -LocalPort $pt -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -Unique
        foreach ($p in $pids) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }
      }
      Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'video-exec-pool\\.js|sign-server\\.mjs' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    `;
    spawnSync('powershell', ['-NoProfile', '-Command', ps], { timeout: 20_000, stdio: 'ignore' });
  }
}

function startWorkerServices() {
  if (process.platform === 'win32') {
    for (const taskName of ['DoubaoSignServer', 'DoubaoExecPool', 'DoubaoServer']) {
      spawnSync('schtasks', ['/Run', '/TN', taskName], { timeout: 10_000, stdio: 'ignore' });
    }
  }
}

async function waitServiceHealthy(port, expectedVersion, expectedHash, timeoutSec = 35) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const r = await localServerFetch(port, '/api/version');
      const signOk = await probeTcpPort(3009, 1500);
      if (r.ok && signOk) {
        const v = r.data || {};
        const matched = (expectedHash && v.codeHash === expectedHash) || (expectedVersion && v.version === expectedVersion);
        if (matched) return { ok: true, actual: v };
      }
    } catch { /* 等待启动 */ }
    await sleep(2000);
  }
  return { ok: false, error: '重启后 35s 内未通过健康自检（3001 /api/version 或 3009 签名服务未就绪）' };
}

// ---------------- 上报与主循环 ----------------

async function reportToCenter(cfg, identity, payload) {
  if (!cfg.releaseServerUrl) return;
  try {
    await fetch(`${cfg.releaseServerUrl}/api/releases/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiToken ? { 'x-release-token': cfg.apiToken } : {}),
      },
      body: JSON.stringify({
        nodeId: identity.nodeId,
        nodeName: identity.nodeName,
        uptimeSec: Math.round(process.uptime()),
        ...payload,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch { /* 忽略上报网络抖动 */ }
}

function getAppliedConfigHash() {
  const st = readJsonSafe(CFG_STATE_FILE, {}) || {};
  return String(st.configHash || '');
}

/** 从版本中心同步雨云 OSS 与 PostgreSQL 配置（不走压缩包，走鉴权 API 直发），返回 { synced, dbChanged, configHash }。 */
async function syncRuntimeConfigIfNeeded(cfg, remoteConfigHash) {
  const targetHash = String(remoteConfigHash || '').trim();
  const curHash = getAppliedConfigHash();
  const missingOss = !fs.existsSync(OSS_CONFIG_FILE);
  if (!targetHash || (targetHash === curHash && !missingOss)) {
    return { synced: false, dbChanged: false, configHash: curHash };
  }
  const res = await fetch(`${cfg.releaseServerUrl}/api/releases/config`, {
    headers: cfg.apiToken ? { 'x-release-token': cfg.apiToken } : {},
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `拉取配置失败 HTTP ${res.status}`);

  // 1) 写入雨云 OSS 配置（云机不写本地 Clash proxy，直连雨云）
  if (data.oss && data.oss.access_key && data.oss.secret_key) {
    const ossDoc = {
      endpoint: String(data.oss.endpoint || 'https://cn-nb2.rains3.com').trim(),
      region: String(data.oss.region || 'cn-nb2').trim(),
      access_key: String(data.oss.access_key).trim(),
      secret_key: String(data.oss.secret_key).trim(),
      bucket: String(data.oss.bucket || 'qora1').trim(),
    };
    const nextOssText = `${JSON.stringify(ossDoc, null, 2)}\n`;
    const prevOssText = fs.existsSync(OSS_CONFIG_FILE) ? fs.readFileSync(OSS_CONFIG_FILE, 'utf8') : '';
    if (nextOssText !== prevOssText) {
      fs.mkdirSync(path.dirname(OSS_CONFIG_FILE), { recursive: true });
      fs.writeFileSync(OSS_CONFIG_FILE, nextOssText, 'utf8');
      log(`已同步雨云 OSS 配置至 ${OSS_CONFIG_FILE} (bucket=${ossDoc.bucket})`);
    }
  }

  // 2) 写入 PostgreSQL 配置（dbUrl 或 poolMax 变更时标记需重启 DoubaoServer）
  let dbChanged = false;
  if (data.database && data.database.dbUrl) {
    const prevDb = readJsonSafe(DB_CONFIG_FILE, {}) || {};
    const nextDb = {
      dbUrl: String(data.database.dbUrl).trim(),
      poolMax: Number(data.database.poolMax) || 7,
      configVersion: Number(data.configVersion || 0),
      configHash: targetHash,
      updatedAt: Date.now(),
    };
    if (String(prevDb.dbUrl || '') !== nextDb.dbUrl || Number(prevDb.poolMax || 0) !== nextDb.poolMax) {
      dbChanged = true;
    }
    fs.writeFileSync(DB_CONFIG_FILE, `${JSON.stringify(nextDb, null, 2)}\n`, 'utf8');
    if (dbChanged) log(`已同步 PostgreSQL 配置至 ${DB_CONFIG_FILE} (poolMax=${nextDb.poolMax})`);
  }

  fs.writeFileSync(CFG_STATE_FILE, `${JSON.stringify({
    configVersion: Number(data.configVersion || 0),
    configHash: targetHash,
    appliedAt: Date.now(),
  }, null, 2)}\n`, 'utf8');

  return { synced: true, dbChanged, configHash: targetHash };
}

let upgrading = false;
let currentState = 'up_to_date';
let currentMessage = '长连接已就绪';
let agentWs = null;
let wsReconnectDelay = 2000;
let wsConnected = false;

function sampleLocalResources() {
  let memFreeGb = Math.round((os.freemem() / (1024 ** 3)) * 100) / 100;
  let diskFreeGb = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(PROJECT_ROOT);
      diskFreeGb = Math.round(((Number(st.bavail || st.bfree || 0) * Number(st.bsize || 0)) / (1024 ** 3)) * 10) / 10;
    }
  } catch { /* ignore */ }
  return { memFreeGb, diskFreeGb };
}

async function sampleLocalActivity(port) {
  try {
    const r = await localServerFetch(port, '/api/internal/activity');
    if (r.ok) {
      return { videoRunning: Number(r.data.videoRunning || 0), smsRunning: Number(r.data.smsRunning || 0) };
    }
  } catch { /* ignore */ }
  return { videoRunning: 0, smsRunning: 0 };
}

async function sendWsHeartbeat() {
  if (!agentWs || agentWs.readyState !== 1) return;
  const cfg = loadUpdaterConfig();
  const identity = getNodeIdentity();
  const cur = getLocalVersionInfo();
  const envCheck = checkRuntimeEnv();
  const res = sampleLocalResources();
  const act = await sampleLocalActivity(cfg.localServerPort);
  try {
    agentWs.send(JSON.stringify({
      type: 'heartbeat',
      nodeId: identity.nodeId,
      nodeName: identity.nodeName,
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: getAppliedConfigHash(),
      state: currentState,
      message: currentMessage,
      envOk: envCheck.ok,
      envDetail: envCheck.detail,
      videoRunning: act.videoRunning,
      smsRunning: act.smsRunning,
      memFreeGb: res.memFreeGb,
      diskFreeGb: res.diskFreeGb,
      uptimeSec: Math.round(process.uptime()),
    }));
  } catch { /* ignore */ }
}

async function handleSyncOrPush(latestResp, triggerReason = 'poll') {
  if (upgrading || !latestResp) return;
  const cfg = loadUpdaterConfig();
  const identity = getNodeIdentity();
  const cur = getLocalVersionInfo();
  const envCheck = checkRuntimeEnv();

  // 先同步集中下发的 OSS / PostgreSQL 配置
  let appliedConfigHash = getAppliedConfigHash();
  let pendingDbRestart = false;
  if (latestResp.configHash) {
    try {
      const cfgSync = await syncRuntimeConfigIfNeeded(cfg, latestResp.configHash);
      appliedConfigHash = cfgSync.configHash || appliedConfigHash;
      pendingDbRestart = Boolean(cfgSync.dbChanged);
    } catch (cfgErr) {
      log(`同步集中配置失败：${cfgErr.message}`);
    }
  }

  const latest = latestResp.latest;
  if (!latest || !latestResp.eligible) {
    if (pendingDbRestart) {
      log('检测到数据库配置变更，优雅排空并重启 DoubaoServer 使新连接生效...');
      currentState = 'draining';
      currentMessage = '数据库配置变更，排空重启中';
      await sendWsHeartbeat();
      await waitForGracefulDrain(cfg.localServerPort, cfg.drainTimeoutSec);
      stopWorkerServices(cfg.localServerPort);
      await sleep(1500);
      startWorkerServices();
      await waitForPortReady(cfg.localServerPort, 30);
      await setLocalDraining(cfg.localServerPort, false);
    }
    currentState = 'up_to_date';
    currentMessage = pendingDbRestart ? '已同步最新 OSS/数据库配置' : (latest ? '不在灰度目标列表内' : '已连接控制中心');
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: appliedConfigHash,
      state: currentState,
      message: currentMessage,
      envOk: envCheck.ok,
      envDetail: envCheck.detail,
    });
    return;
  }

  const alreadyLatest = (latest.codeHash && cur.codeHash === latest.codeHash && cur.version === latest.version)
    || (!latest.codeHash && cur.version === latest.version);

  if (alreadyLatest) {
    if (!envCheck.ok) {
      log(`代码已是最新 v${cur.version}，但检测到环境异常（${envCheck.detail}），触发自愈...`);
      healRuntimeEnv(latest.deps || {});
    }
    if (pendingDbRestart) {
      log('检测到数据库配置变更，优雅排空并重启 DoubaoServer 使新连接生效...');
      currentState = 'draining';
      currentMessage = '数据库配置变更，排空重启中';
      await sendWsHeartbeat();
      await waitForGracefulDrain(cfg.localServerPort, cfg.drainTimeoutSec);
      stopWorkerServices(cfg.localServerPort);
      await sleep(1500);
      startWorkerServices();
      await waitForPortReady(cfg.localServerPort, 30);
      await setLocalDraining(cfg.localServerPort, false);
    }
    const postEnv = checkRuntimeEnv();
    currentState = 'up_to_date';
    currentMessage = pendingDbRestart ? '已同步最新数据库与 OSS 配置并重启生效' : '已运行最新版本';
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
      envOk: postEnv.ok,
      envDetail: postEnv.detail,
    });
    return;
  }

  if (!latestResp.rollingAllowed) {
    log(`[${triggerReason}] 发现新版本 v${latest.version}，当前升级节点已达滚动并发上限，排队等待唤醒`);
    currentState = 'idle';
    currentMessage = '排队等待滚动升级令牌';
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
      envOk: envCheck.ok,
      envDetail: envCheck.detail,
    });
    return;
  }

  // ---- 开始执行自动升级 ----
  upgrading = true;
  const zipPath = path.join(STAGING_DIR, `release-${latest.version}-${Date.now()}.zip`);
  const extractDir = path.join(STAGING_DIR, `extract-${latest.version}-${Date.now()}`);
  const backupDir = path.join(RELEASES_DIR, `_backup_${cur.version || 'prev'}_${Date.now()}`);

  try {
    log(`[${triggerReason}] 收到新版本 v${latest.version}（当前 v${cur.version} #${cur.codeHash} → 目标 #${latest.codeHash}），立即开始下载...`);
    currentState = 'downloading';
    currentMessage = `正在从雨云 OSS 下载 v${latest.version}`;
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
      envOk: envCheck.ok,
      envDetail: envCheck.detail,
    });

    const dlRes = await fetch(latest.downloadUrl, { signal: AbortSignal.timeout(180_000) });
    if (!dlRes.ok) throw new Error(`下载安装包失败 HTTP ${dlRes.status}`);
    const buf = Buffer.from(await dlRes.arrayBuffer());
    fs.writeFileSync(zipPath, buf);

    const actualSha = sha256File(zipPath);
    if (latest.sha256 && actualSha.toLowerCase() !== String(latest.sha256).toLowerCase()) {
      throw new Error(`安装包 SHA256 校验不匹配（期望 ${latest.sha256.slice(0, 12)}，实得 ${actualSha.slice(0, 12)}）`);
    }
    log(`安装包下载并校验 SHA256 通过（${(buf.length / (1024 * 1024)).toFixed(2)} MB）`);

    if (!latest.forceImmediate) {
      currentState = 'draining';
      currentMessage = '已切为排空状态，等待在途任务跑完';
      await reportToCenter(cfg, identity, {
        currentVersion: cur.version,
        commit: cur.commit,
        codeHash: cur.codeHash,
        configHash: appliedConfigHash,
        targetVersion: latest.version,
        state: currentState,
        message: currentMessage,
      });
      await waitForGracefulDrain(cfg.localServerPort, cfg.drainTimeoutSec, async (msg) => {
        currentMessage = msg;
        await reportToCenter(cfg, identity, {
          currentVersion: cur.version,
          commit: cur.commit,
          codeHash: cur.codeHash,
          configHash: appliedConfigHash,
          targetVersion: latest.version,
          state: 'draining',
          message: msg,
        });
      });
    } else {
      log('检测到强制立即更新标记，跳过排空直接重启升级');
    }

    currentState = 'deploying';
    currentMessage = '备份旧版本并部署新代码与环境自检';
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
    });

    extractZip(zipPath, extractDir);
    backupCurrentCode(backupDir);

    stopWorkerServices(cfg.localServerPort);
    await sleep(1500);
    copyFiltered(extractDir, PROJECT_ROOT, '');
    healRuntimeEnv(latest.deps || {});
    startWorkerServices();

    currentState = 'verifying';
    currentMessage = '新服务已启动，正在进行 3001/3009 健康自检';
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
    });
    const health = await waitServiceHealthy(cfg.localServerPort, latest.version, latest.codeHash, 35);
    if (!health.ok) {
      throw new Error(health.error || '健康自检未通过');
    }

    await setLocalDraining(cfg.localServerPort, false);
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    for (const ent of fs.readdirSync(RELEASES_DIR, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('_backup_')) {
        fs.rmSync(path.join(RELEASES_DIR, ent.name), { recursive: true, force: true });
      }
    }

    const nextVer = getLocalVersionInfo();
    const postEnv = checkRuntimeEnv();
    currentState = 'up_to_date';
    currentMessage = `已成功升级至 v${nextVer.version} 并清理旧版本`;
    log(`✅ 升级成功：v${cur.version} → v${nextVer.version} (#${nextVer.codeHash})，旧版本备份与安装包已清理`);
    await reportToCenter(cfg, identity, {
      currentVersion: nextVer.version,
      commit: nextVer.commit,
      codeHash: nextVer.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
      envOk: postEnv.ok,
      envDetail: postEnv.detail,
    });
  } catch (err) {
    log(`❌ 升级失败：${err.message}，正在自动回滚旧版本...`);
    try {
      if (fs.existsSync(backupDir)) {
        stopWorkerServices(cfg.localServerPort);
        await sleep(1000);
        restoreBackupCode(backupDir);
        startWorkerServices();
        await sleep(3000);
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
      await setLocalDraining(cfg.localServerPort, false);
    } catch (rbErr) {
      log(`回滚过程异常：${rbErr.message}`);
    }
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });

    const curAfter = getLocalVersionInfo();
    currentState = 'rolled_back';
    currentMessage = `升级失败已回滚：${String(err.message || err).slice(0, 180)}`;
    await reportToCenter(cfg, identity, {
      currentVersion: curAfter.version,
      commit: curAfter.commit,
      codeHash: curAfter.codeHash,
      configHash: appliedConfigHash,
      targetVersion: latest.version,
      state: currentState,
      message: currentMessage,
    });
  } finally {
    upgrading = false;
  }
}

async function pollOnce() {
  if (upgrading) return;
  const cfg = loadUpdaterConfig();
  if (!cfg.enabled || !cfg.releaseServerUrl) return;
  const identity = getNodeIdentity();
  try {
    const qs = new URLSearchParams({ nodeId: identity.nodeId, nodeName: identity.nodeName });
    const res = await fetch(`${cfg.releaseServerUrl}/api/releases/latest?${qs}`, {
      headers: cfg.apiToken ? { 'x-release-token': cfg.apiToken } : {},
      signal: AbortSignal.timeout(10_000),
    });
    const latestResp = await res.json();
    if (!res.ok || !latestResp.ok) throw new Error(latestResp.error || `HTTP ${res.status}`);
    await handleSyncOrPush(latestResp, 'http_poll');
  } catch (err) {
    log(`HTTP 兜底拉取失败：${err.message}`);
  }
}

function connectAgentWebSocket() {
  const cfg = loadUpdaterConfig();
  if (!cfg.enabled || !cfg.releaseServerUrl || typeof WebSocket !== 'function') return;
  const identity = getNodeIdentity();
  const baseWs = cfg.releaseServerUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const qs = new URLSearchParams({
    nodeId: identity.nodeId,
    nodeName: identity.nodeName,
    ...(cfg.apiToken ? { token: cfg.apiToken } : {}),
  });
  const wsUrl = `${baseWs}/ws/agent?${qs.toString()}`;
  try {
    const ws = new WebSocket(wsUrl);
    agentWs = ws;
    ws.addEventListener('open', () => {
      wsConnected = true;
      wsReconnectDelay = 2000;
      log(`✅ 已与控制中心建立 WebSocket 长连接 (${baseWs}/ws/agent)`);
      sendWsHeartbeat().catch(() => {});
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.type === 'sync' || msg.type === 'release_update') {
          handleSyncOrPush(msg, `ws_${msg.reason || msg.type}`).catch((e) => log(`处理推送异常：${e.message}`));
        } else if (msg.type === 'config_update') {
          log(`收到控制中心即时配置推送 (#${msg.configHash || '-'})，立即同步...`);
          handleSyncOrPush({ configHash: msg.configHash, latest: null, eligible: false }, 'ws_config_push').catch((e) => log(`配置同步异常：${e.message}`));
        }
      } catch { /* ignore */ }
    });
    ws.addEventListener('close', () => {
      wsConnected = false;
      if (agentWs === ws) {
        agentWs = null;
        const delay = wsReconnectDelay;
        wsReconnectDelay = Math.min(30_000, wsReconnectDelay * 2);
        log(`长连接已断开，${Math.round(delay / 1000)}s 后自动重连...`);
        setTimeout(() => connectAgentWebSocket(), delay);
      }
    });
    ws.addEventListener('error', () => {
      // close 事件会紧随触发重连
    });
  } catch (err) {
    log(`建立长连接失败：${err.message}`);
    setTimeout(() => connectAgentWebSocket(), 5000);
  }
}

acquireSingleInstanceLock();
log(`DoubaoUpdater 长连接守护进程已启动 (pid=${process.pid}, root=${PROJECT_ROOT})`);
connectAgentWebSocket();

// 每 15 秒通过长连接持续发送心跳（上报版本、配置、环境、在途任务、内存磁盘）
setInterval(() => {
  if (wsConnected) sendWsHeartbeat().catch(() => {});
}, 15_000);

// HTTP 兜底巡检：仅在长连接意外断开时保底轮询，不断档
const scheduleNext = () => {
  const cfg = loadUpdaterConfig();
  setTimeout(async () => {
    try {
      if (!wsConnected) await pollOnce();
    } catch (e) {
      log('兜底轮询异常：', e.message);
    } finally {
      scheduleNext();
    }
  }, cfg.pollIntervalSec * 1000);
};
scheduleNext();
