// 号池服务外的常驻 CLI 执行器：本机安全软件会终止号池服务的非 Chrome 子进程
// （exit=5），python/video CLI 必须由本守护进程（独立进程树）代跑。
// 由 Start-Process / 计划任务启动后常驻，监听 doubao_output/.gen/queue/ 下的 *_job.json 任务单。
//
// 2026-12-06 重构要点：
//   1. 原子认领（先 rename 到 _running/ 再 spawn），彻底杜绝「删不掉导致每 2s 无限重提交」。
//   2. 严禁熔断计数自毁：同一 tag 累计启动超限后移入 _dead/ 且保留黑名单记录 24h。
//   3. 过期任务单（>30 分钟）直接进 _dead/，不补跑陈年僵尸单。
//   4. 写心跳文件 exec-pool-heartbeat.json，供 /api/system/health 实时观测。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const GEN_TMP = path.join(__dirname, '..', '..', 'doubao_output', '.gen');
const QUEUE = path.join(GEN_TMP, 'queue');
const RUNNING_DIR = path.join(QUEUE, '_running');
const DONE_DIR = path.join(QUEUE, '_done');
const DEAD_DIR = path.join(QUEUE, '_dead');
const STALE_DIR = path.join(QUEUE, '_stale');

const DEFAULT_MAX_CONCURRENT = Math.max(1, Math.min(20, Number(process.env.VIDEO_EXEC_MAX_CONCURRENT || 8) || 8));
const EXEC_CONFIG_FILE = path.join(GEN_TMP, 'exec-pool-config.json');
const TICK_MS = 2000;
const MAX_RUNS_PER_TAG = 2; // 同一任务单最多允许执行 2 次（正常 1 次 + 最多 1 次 stale 恢复）
const JOB_TTL_MS = 30 * 60 * 1000; // 任务单超过 30 分钟未领取视为过期，直接进死信
const HISTORY_KEEP_MS = 24 * 60 * 60 * 1000;

let _cachedMaxConcurrent = DEFAULT_MAX_CONCURRENT;
let _lastConfigCheckAt = 0;
function getMaxConcurrent() {
  const now = Date.now();
  if (now - _lastConfigCheckAt < 2000) return _cachedMaxConcurrent;
  _lastConfigCheckAt = now;
  try {
    const raw = JSON.parse(fs.readFileSync(EXEC_CONFIG_FILE, 'utf8'));
    const val = Number(raw?.maxConcurrency);
    if (Number.isFinite(val) && val >= 1) {
      _cachedMaxConcurrent = Math.max(1, Math.min(20, Math.round(val)));
      return _cachedMaxConcurrent;
    }
  } catch { /* ignore */ }
  _cachedMaxConcurrent = DEFAULT_MAX_CONCURRENT;
  return _cachedMaxConcurrent;
}

const LOG_FILE = path.join(__dirname, '..', 'exec-pool-out.log');
const LOCK_FILE = path.join(GEN_TMP, 'exec-pool.lock');
const RUN_COUNTS_FILE = path.join(GEN_TMP, 'run-counts.json');
const HEARTBEAT_FILE = path.join(GEN_TMP, 'exec-pool-heartbeat.json');
const LOCK_STALE_MS = 5 * 60 * 1000;

const STARTED_AT = Date.now();
let selfTestStatus = { ok: null, at: 0, detail: 'pending' };

const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} [exec-pool] ${a.join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
};

for (const dir of [QUEUE, RUNNING_DIR, DONE_DIR, DEAD_DIR, STALE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ---- 单实例独占锁 ----
const writeLock = () => {
  try {
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: Date.now() }));
    return true;
  } catch {
    return false;
  }
};

const isLockOwner = () => {
  try {
    const l = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (l.pid === process.pid) return true;
    let alive = false;
    try { process.kill(l.pid, 0); alive = true; } catch { alive = false; }
    if (!alive || Date.now() - (l.at || 0) > LOCK_STALE_MS) {
      if (writeLock()) {
        log('接管过期执行器锁', '旧pid=' + l.pid);
        return true;
      }
    }
    return false;
  } catch {
    return writeLock();
  }
};

if (!isLockOwner()) {
  log('检测到已有执行器实例持锁，本实例退出（避免多实例竞态）');
  process.exit(0);
}
writeLock();
setInterval(() => { if (isLockOwner()) writeLock(); }, 30_000).unref();

// ---- 跨重启持久计数（防任何异常导致的无限循环） ----
function loadRunCounts() {
  try {
    const raw = JSON.parse(fs.readFileSync(RUN_COUNTS_FILE, 'utf8'));
    const now = Date.now();
    const map = new Map();
    for (const [k, v] of Object.entries(raw || {})) {
      if (typeof v === 'number') {
        map.set(k, { count: v, at: now });
      } else if (v && typeof v === 'object' && now - (v.at || 0) < HISTORY_KEEP_MS) {
        map.set(k, { count: Number(v.count) || 0, at: Number(v.at) || now });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

const runHistory = loadRunCounts();

function saveRunCounts() {
  try {
    const now = Date.now();
    const out = {};
    for (const [k, v] of runHistory.entries()) {
      if (now - (v.at || 0) < HISTORY_KEEP_MS) out[k] = v;
    }
    fs.writeFileSync(RUN_COUNTS_FILE, JSON.stringify(out));
  } catch { /* ignore */ }
}

function getRunCount(tag) {
  return (runHistory.get(tag)?.count) || 0;
}

function incRunCount(tag) {
  const next = getRunCount(tag) + 1;
  runHistory.set(tag, { count: next, at: Date.now() });
  saveRunCounts();
  return next;
}

function safeMove(src, destDir, newName) {
  if (!fs.existsSync(src)) return false;
  const target = path.join(destDir, newName || path.basename(src));
  try {
    fs.renameSync(src, target);
    return true;
  } catch {
    try {
      fs.copyFileSync(src, target);
      fs.rmSync(src, { force: true });
      return !fs.existsSync(src);
    } catch {
      return false;
    }
  }
}

function writeEarlyExit(jobOrFile, fallbackTag, reason) {
  let exitFile = '';
  if (jobOrFile && typeof jobOrFile === 'object' && jobOrFile.exitFile) {
    exitFile = jobOrFile.exitFile;
  } else if (typeof jobOrFile === 'string' && fs.existsSync(jobOrFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jobOrFile, 'utf8'));
      if (parsed && parsed.exitFile) exitFile = parsed.exitFile;
    } catch { /* ignore */ }
  }
  if (!exitFile && fallbackTag) {
    exitFile = path.join(GEN_TMP, `${fallbackTag}_runner_exit.json`);
  }
  if (!exitFile) return;
  try {
    fs.writeFileSync(exitFile, JSON.stringify({
      code: null,
      signal: null,
      executor_error: reason,
      at: Date.now(),
    }));
  } catch { /* ignore */ }
}

function extractTaskKeyPrefix(tag) {
  const m = String(tag || '').match(/^(VT-\d{8}-\d+)/);
  return m ? m[1] : '';
}

// 启动时清理上次异常退出遗留在 _running/ 的孤儿单（写 exitFile 唤醒或收尾后移入 _dead/，不盲目重跑）
try {
  for (const f of fs.readdirSync(RUNNING_DIR)) {
    const src = path.join(RUNNING_DIR, f);
    const fallbackTag = f.replace(/_job\.json$/, '');
    writeEarlyExit(src, fallbackTag, '执行器重启回收孤儿运行单');
    if (safeMove(src, DEAD_DIR, `${Date.now()}_recovered_${f}`)) {
      log('启动清理：遗留运行中任务单已转入 _dead', f);
    }
  }
} catch { /* ignore */ }

const running = new Map(); // tag -> { child, runningFile, job, spawnAt }

function writeHeartbeat() {
  try {
    let pendingCount = 0;
    let deadCount = 0;
    try { pendingCount = fs.readdirSync(QUEUE).filter((f) => f.endsWith('_job.json')).length; } catch { /* ignore */ }
    try { deadCount = fs.readdirSync(DEAD_DIR).length; } catch { /* ignore */ }
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      pid: process.pid,
      startedAt: STARTED_AT,
      at: Date.now(),
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      runningCount: running.size,
      activeTags: [...running.keys()],
      pendingCount,
      deadCount,
      selfTest: selfTestStatus,
    }));
  } catch { /* ignore */ }
}

setInterval(writeHeartbeat, 5000).unref();

const tick = () => {
  // 0) 自杀标记
  const stopFlag = path.join(GEN_TMP, 'watcher_stop.flag');
  if (fs.existsSync(stopFlag)) {
    try { fs.rmSync(stopFlag, { force: true }); } catch { /* ignore */ }
    log('收到自杀标记，守护退出');
    process.exit(0);
  }

  // 1) 处理取消标记
  let flags = [];
  try { flags = fs.readdirSync(GEN_TMP).filter((f) => f.endsWith('_cancel.flag')); } catch { /* ignore */ }
  for (const f of flags) {
    const base = f.slice(0, -'_cancel.flag'.length);
    const entry = running.get(base);
    if (entry?.child) {
      try {
        if (process.platform === 'win32' && entry.child.pid) {
          require('node:child_process').spawn('taskkill', ['/PID', String(entry.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          entry.child.kill();
        }
        log('取消标记 → 已终止进程树', base, 'pid=' + entry.child.pid);
      } catch { /* ignore */ }
    }
    // 若尚未被领取，也直接写 exitFile 并移入 _done/（取消属正常中止，不污染死信告警）
    const pendingFile = path.join(QUEUE, `${base}_job.json`);
    if (fs.existsSync(pendingFile)) {
      writeEarlyExit(pendingFile, base, '任务在入队等待期已被取消');
      safeMove(pendingFile, DONE_DIR, `${Date.now()}_canceled_${base}_job.json`);
    }
    try { fs.rmSync(path.join(GEN_TMP, f), { force: true }); } catch { /* ignore */ }
  }

  // 2) 扫描并原子认领新任务单（若已进入排空重启模式则不再领新单，等在途任务全部结束后退出）
  if (global.__drainingForRestart) {
    if (running.size === 0) {
      log('排空完成（0 在途任务），守护退出等待重启');
      writeHeartbeat();
      process.exit(0);
    }
    return;
  }
  const maxConc = getMaxConcurrent();
  let files = [];
  try { files = fs.readdirSync(QUEUE).filter((f) => f.endsWith('_job.json')).sort(); } catch { /* ignore */ }
  for (const f of files) {
    if (running.size >= maxConc) break;
    const pendingFile = path.join(QUEUE, f);
    const fallbackTag = f.replace(/_job\.json$/, '');

    // 检查是否过期
    try {
      const st = fs.statSync(pendingFile);
      if (Date.now() - st.mtimeMs > JOB_TTL_MS) {
        writeEarlyExit(pendingFile, fallbackTag, '任务单入队超 30 分钟未被认领，已超时作废');
        safeMove(pendingFile, DEAD_DIR, `${Date.now()}_expired_${f}`);
        log('⛔ 任务单已超过 TTL（30m），移入 _dead', fallbackTag);
        continue;
      }
    } catch {
      continue;
    }

    // 原子认领：先移入 _running/，失败则直接跳过，绝不重复 spawn
    const runningFile = path.join(RUNNING_DIR, f);
    try {
      fs.renameSync(pendingFile, runningFile);
    } catch {
      continue;
    }

    let job;
    try {
      job = JSON.parse(fs.readFileSync(runningFile, 'utf8'));
    } catch (e) {
      log('任务单 JSON 损坏，移入 _dead', f, e.message);
      writeEarlyExit(null, fallbackTag, `任务单 JSON 损坏: ${e.message}`);
      safeMove(runningFile, DEAD_DIR, `${Date.now()}_corrupt_${f}`);
      continue;
    }

    const tag = job.base || fallbackTag;
    const taskPrefix = extractTaskKeyPrefix(tag);
    const dupTaskRunning = taskPrefix
      ? [...running.keys()].some((k) => extractTaskKeyPrefix(k) === taskPrefix)
      : false;
    if (running.has(tag) || dupTaskRunning) {
      log('⚠️ 相同 tag 或同一任务已在运行中，重复单移入 _dead', tag);
      writeEarlyExit(job, tag, '同一任务已有活跃生成子进程在运行，拦截重复启动');
      safeMove(runningFile, DEAD_DIR, `${Date.now()}_dup_${f}`);
      continue;
    }

    // 总熔断检查（移入 _dead 且绝不清零计数）
    if (getRunCount(tag) >= MAX_RUNS_PER_TAG) {
      writeEarlyExit(job, tag, `同一任务单累计启动已达上限(${MAX_RUNS_PER_TAG})`);
      safeMove(runningFile, DEAD_DIR, `${Date.now()}_fuse_${f}`);
      log(`⛔ 累计启动已达上限(${MAX_RUNS_PER_TAG})，已移入 _dead（防无限重提交）`, tag);
      continue;
    }

    const spawnArgs = [...(job.args || [])];
    if (job.convId) {
      const i = spawnArgs.indexOf('--resume-conv');
      if (i >= 0) spawnArgs[i + 1] = String(job.convId);
      else spawnArgs.push('--resume-conv', String(job.convId));
      log('续传模式（只 poll 原会话，不新提交）', tag, 'conv=' + String(job.convId).slice(-10));
    }

    if (job.cookieFile && job.cookies) {
      try {
        fs.writeFileSync(job.cookieFile, JSON.stringify(job.cookies));
      } catch (e) {
        log('cookie 快照重写失败', tag, e.message);
      }
    }

    // 清理可能从宿主继承的会话级代理变量
    const cleanEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) {
      if (/^(https?|all|ftp)_proxy$/i.test(k) || /^CODEBUDDY_(SERVICE_PROXY|MCP|PROXY)/i.test(k) || /^NO_PROXY$/i.test(k)) {
        delete cleanEnv[k];
      }
    }

    let child;
    try {
      child = spawn(job.python, spawnArgs, {
        cwd: job.cwd,
        windowsHide: true,
        env: { ...cleanEnv, ...(job.env || {}) },
      });
    } catch (e) {
      log('spawn 失败', tag, e.message);
      try { fs.writeFileSync(job.exitFile, JSON.stringify({ code: null, signal: null, error: e.message, at: Date.now() })); } catch { /* ignore */ }
      safeMove(runningFile, DEAD_DIR, `${Date.now()}_spawnerr_${f}`);
      continue;
    }

    const attemptNum = incRunCount(tag);
    const spawnAt = Date.now();
    running.set(tag, { child, runningFile, job, spawnAt });
    try { fs.writeFileSync(job.pidFile, String(child.pid)); } catch { /* ignore */ }
    log('已启动', tag, `pid=${child.pid}`, `attempt=${attemptNum}/${MAX_RUNS_PER_TAG}`);
    writeHeartbeat();

    let errTail = '';
    let logStream = null;
    try {
      logStream = fs.createWriteStream(job.logFile, { flags: 'a' });
      logStream.on('error', () => {});
    } catch { /* ignore */ }
    const appendLog = (chunk) => {
      if (logStream) {
        try { logStream.write(chunk); } catch { /* ignore */ }
      }
    };
    child.stdout && child.stdout.on('data', (d) => { appendLog(String(d)); });
    child.stderr && child.stderr.on('data', (d) => {
      const s = String(d);
      errTail = (errTail + s).slice(-4000);
      appendLog(s);
    });

    child.on('close', (code, signal) => {
      if (logStream) { try { logStream.end(); } catch { /* ignore */ } }
      running.delete(tag);
      const elapsed = Date.now() - spawnAt;
      const resultPath = (() => {
        const i = (job.args || []).indexOf('--result');
        return i >= 0 ? job.args[i + 1] : '';
      })();
      let resultExists = false;
      try { resultExists = !!(resultPath && fs.existsSync(resultPath)); } catch { /* ignore */ }

      const fastFail = elapsed < 3000 && !resultExists;
      const permDenied = code === 5 && elapsed < 3000;
      const exitPayload = {
        code,
        signal,
        stderrTail: errTail.slice(-400),
        at: Date.now(),
        elapsed,
        ...(permDenied
          ? { executor_error: '子进程创建被系统拒绝（exit=5），执行器需重启' }
          : fastFail
            ? { executor_error: 'python 秒退未产出结果（<3s 且无 result 文件）' }
            : {}),
      };
      try { fs.writeFileSync(job.exitFile, JSON.stringify(exitPayload)); } catch { /* ignore */ }

      if (permDenied) {
        safeMove(runningFile, STALE_DIR, f);
        try {
          fs.writeFileSync(path.join(GEN_TMP, 'pool_stale.flag'), JSON.stringify({ at: Date.now(), tag, pid: process.pid }));
        } catch { /* ignore */ }
        global.__drainingForRestart = true;
        if (running.size === 0) {
          log('⛔ 创建子进程被拒（exit=5），当前无其他在途任务，守护立即退出等待重启', tag);
          writeHeartbeat();
          process.exit(0);
        }
        log(`⛔ 创建子进程被拒（exit=5），已进入排空重启模式，等待其余 ${running.size} 个在途任务自然结束`, tag);
        writeHeartbeat();
        return;
      }

      // 只要 Python 正常写出了结构化 result.json（含业务级 ok:false 如额度已满/审核未过，退出码为 1），均属正常执行完结进 _done，不误报死信告警
      if (resultExists) {
        safeMove(runningFile, DONE_DIR, `${Date.now()}_${f}`);
      } else {
        safeMove(runningFile, DEAD_DIR, `${Date.now()}_exit${code ?? 'null'}_${f}`);
      }
      log('退出', tag, `exit=${code}`, `elapsed=${elapsed}ms`, resultExists ? 'hasResult=1' : 'hasResult=0');
      writeHeartbeat();
      if (!fastFail) setImmediate(tick);
    });

    child.on('error', (e) => {
      if (logStream) { try { logStream.end(); } catch { /* ignore */ } }
      running.delete(tag);
      try { fs.writeFileSync(job.exitFile, JSON.stringify({ code: null, signal: null, error: e.message, at: Date.now() })); } catch { /* ignore */ }
      safeMove(runningFile, DEAD_DIR, `${Date.now()}_err_${f}`);
      log('spawn 异常', tag, e.message);
      writeHeartbeat();
    });
  }
};

setInterval(tick, TICK_MS);
tick();
writeHeartbeat();
log('已启动，监听队列', QUEUE);

// 启动自检：验证 python 子进程可执行（跨平台兼容 Windows .venv 与 Linux python3）
function resolvePythonBin() {
  if (process.env.DOUBAO_PYTHON) return process.env.DOUBAO_PYTHON;
  const winPy = path.join(__dirname, '..', '..', 'doubao-web-mcp', '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(winPy)) return winPy;
  const nixPy = path.join(__dirname, '..', '..', 'doubao-web-mcp', '.venv', 'bin', 'python');
  if (fs.existsSync(nixPy)) return nixPy;
  return process.platform === 'win32' ? 'python' : 'python3';
}

{
  const t0 = Date.now();
  const c = spawn(
    resolvePythonBin(),
    ['-c', "import sys; sys.stdout.write('PYOK'); sys.stdout.flush(); sys.exit(0)"],
    { cwd: path.join(__dirname, '..', '..', 'doubao-web-mcp'), windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }
  );
  let out = '';
  let err = '';
  c.stdout && c.stdout.on('data', (d) => { out += String(d); });
  c.stderr && c.stderr.on('data', (d) => { err += String(d); });
  c.on('error', (e) => {
    selfTestStatus = { ok: false, at: Date.now(), detail: e.message };
    writeHeartbeat();
    log(`[自检] spawn异常: ${e.message}`);
  });
  c.on('close', (code, signal) => {
    const ok = code === 0 && out.includes('PYOK');
    selfTestStatus = { ok, at: Date.now(), elapsedMs: Date.now() - t0, code, detail: ok ? 'PYOK' : err.slice(0, 120) };
    writeHeartbeat();
    log(`[自检] close: code=${code} signal=${signal} 耗时=${Date.now() - t0}ms out=${out.slice(0, 20)} err=${err.slice(0, 120)}`);
  });
}
