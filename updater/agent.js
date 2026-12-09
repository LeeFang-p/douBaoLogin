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
  try {
    await localServerFetch(port, '/api/internal/drain', {
      method: 'POST',
      body: JSON.stringify({ draining: Boolean(draining) }),
    });
  } catch { /* 本地服务未启动时忽略 */ }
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

let upgrading = false;

async function pollOnce() {
  if (upgrading) return;
  const cfg = loadUpdaterConfig();
  if (!cfg.enabled || !cfg.releaseServerUrl) return;

  const identity = getNodeIdentity();
  const cur = getLocalVersionInfo();
  const envCheck = checkRuntimeEnv();

  let latestResp;
  try {
    const qs = new URLSearchParams({ nodeId: identity.nodeId, nodeName: identity.nodeName });
    const res = await fetch(`${cfg.releaseServerUrl}/api/releases/latest?${qs}`, {
      headers: cfg.apiToken ? { 'x-release-token': cfg.apiToken } : {},
      signal: AbortSignal.timeout(10_000),
    });
    latestResp = await res.json();
    if (!res.ok || !latestResp.ok) throw new Error(latestResp.error || `HTTP ${res.status}`);
  } catch (err) {
    log(`拉取版本中心失败：${err.message}`);
    return;
  }

  const latest = latestResp.latest;
  if (!latest || !latestResp.eligible) {
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      state: 'up_to_date',
      message: latest ? '不在灰度目标列表内' : '版本中心尚未发布版本',
      envOk: envCheck.ok,
      envDetail: envCheck.detail,
    });
    return;
  }

  const alreadyLatest = (latest.codeHash && cur.codeHash === latest.codeHash && cur.version === latest.version)
    || (!latest.codeHash && cur.version === latest.version);

  if (alreadyLatest) {
    // 即使代码已是最新，若检测到环境缺件则自动静默补齐
    if (!envCheck.ok) {
      log(`代码已是最新 v${cur.version}，但检测到环境异常（${envCheck.detail}），触发自愈...`);
      healRuntimeEnv(latest.deps || {});
    }
    const postEnv = checkRuntimeEnv();
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      targetVersion: latest.version,
      state: 'up_to_date',
      message: '已运行最新版本',
      envOk: postEnv.ok,
      envDetail: postEnv.detail,
    });
    return;
  }

  if (!latestResp.rollingAllowed) {
    log(`发现新版本 v${latest.version}，当前正在升级节点数已达滚动并发上限（${(latestResp.updatingNodes || []).join(',')}），本轮礼让排队`);
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      targetVersion: latest.version,
      state: 'idle',
      message: '排队等待滚动升级配额',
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
    log(`发现新版本 v${latest.version}（当前 v${cur.version} #${cur.codeHash} → 目标 #${latest.codeHash}），开始下载...`);
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      targetVersion: latest.version,
      state: 'downloading',
      message: `正在从雨云 OSS 下载 v${latest.version}`,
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

    // 优雅排空（除非紧急强制更新）
    if (!latest.forceImmediate) {
      await reportToCenter(cfg, identity, {
        currentVersion: cur.version,
        commit: cur.commit,
        codeHash: cur.codeHash,
        targetVersion: latest.version,
        state: 'draining',
        message: '已切为排空状态，等待在途任务跑完',
      });
      await waitForGracefulDrain(cfg.localServerPort, cfg.drainTimeoutSec, async (msg) => {
        await reportToCenter(cfg, identity, {
          currentVersion: cur.version,
          commit: cur.commit,
          codeHash: cur.codeHash,
          targetVersion: latest.version,
          state: 'draining',
          message: msg,
        });
      });
    } else {
      log('检测到强制立即更新标记，跳过排空直接重启升级');
    }

    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      targetVersion: latest.version,
      state: 'deploying',
      message: '备份旧版本并部署新代码与环境自检',
    });

    // 解压到临时目录 + 备份当前旧版本
    extractZip(zipPath, extractDir);
    backupCurrentCode(backupDir);

    // 停服务 → 严格白名单覆盖 → 环境依赖自检补齐 → 重启 3 大服务
    stopWorkerServices(cfg.localServerPort);
    await sleep(1500);
    copyFiltered(extractDir, PROJECT_ROOT, '');
    healRuntimeEnv(latest.deps || {});
    startWorkerServices();

    // 健康自检
    await reportToCenter(cfg, identity, {
      currentVersion: cur.version,
      commit: cur.commit,
      codeHash: cur.codeHash,
      targetVersion: latest.version,
      state: 'verifying',
      message: '新服务已启动，正在进行 3001/3009 健康自检',
    });
    const health = await waitServiceHealthy(cfg.localServerPort, latest.version, latest.codeHash, 35);
    if (!health.ok) {
      throw new Error(health.error || '健康自检未通过');
    }

    // 自检通过 → 解除排空 → 立即删除旧版本备份与安装包释放磁盘！
    await setLocalDraining(cfg.localServerPort, false);
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    // 清理历史残留备份
    for (const ent of fs.readdirSync(RELEASES_DIR, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('_backup_')) {
        fs.rmSync(path.join(RELEASES_DIR, ent.name), { recursive: true, force: true });
      }
    }

    const nextVer = getLocalVersionInfo();
    const postEnv = checkRuntimeEnv();
    log(`✅ 升级成功：v${cur.version} → v${nextVer.version} (#${nextVer.codeHash})，旧版本备份与安装包已清理`);
    await reportToCenter(cfg, identity, {
      currentVersion: nextVer.version,
      commit: nextVer.commit,
      codeHash: nextVer.codeHash,
      targetVersion: latest.version,
      state: 'up_to_date',
      message: `已成功升级至 v${nextVer.version} 并清理旧版本`,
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
    await reportToCenter(cfg, identity, {
      currentVersion: curAfter.version,
      commit: curAfter.commit,
      codeHash: curAfter.codeHash,
      targetVersion: latest.version,
      state: 'rolled_back',
      message: `升级失败已回滚：${String(err.message || err).slice(0, 180)}`,
    });
  } finally {
    upgrading = false;
  }
}

acquireSingleInstanceLock();
log(`DoubaoUpdater 守护进程已启动 (pid=${process.pid}, root=${PROJECT_ROOT})`);
pollOnce().catch(() => {});

const scheduleNext = () => {
  const cfg = loadUpdaterConfig();
  setTimeout(async () => {
    try {
      await pollOnce();
    } catch (e) {
      log('轮询异常：', e.message);
    } finally {
      scheduleNext();
    }
  }, cfg.pollIntervalSec * 1000);
};
scheduleNext();
