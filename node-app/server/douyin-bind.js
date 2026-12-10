'use strict';

/**
 * 豆包账号绑定/解绑抖音会话管理器（含全进程树强制回收 + 三重看门狗防泄漏）。
 *
 * 资源回收保障：
 *   1. 进程组整树回收：Linux 下以独立进程组 (detached) 启动，终止时对 -pid 发送 SIGTERM -> SIGKILL，
 *      Windows 下调用 taskkill /PID /T /F，确保 Python + Playwright + Chromium 全部子进程零残留；
 *   2. 二维码获取超时看门狗（35s）：若 35 秒内仍卡在 starting / opening_qr 未拿到二维码，自动强杀回收；
 *   3. 前端心跳断联看门狗（45s）：在等待扫码阶段，若前端关闭标签页/刷新页面超过 45 秒未轮询 status，
 *      自动判定放弃扫码并整树回收（若已扫码进入 bound_countdown / unbinding，则允许后台跑完倒计时落库最新 CK）；
 *   4. 最大生命周期硬超时看门狗 + 单节点单浏览器并发上限（2C2G 云服务器防爆内存） + 临时文件与进程退出钩子自动清理。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const JOB_TTL_MS = 10 * 60 * 1000;
const QR_ACQUIRE_WATCHDOG_MS = 35 * 1000;
const CLIENT_IDLE_WATCHDOG_MS = 45 * 1000;
const STALE_FILE_MAX_AGE_MS = 15 * 60 * 1000;

const SCAN_WAIT_PHASES = new Set(['starting', 'opening_qr', 'waiting_scan', 'qr_ready', 'scanned']);
const RUNNING_PHASES = new Set([
  'starting',
  'opening_qr',
  'waiting_scan',
  'qr_ready',
  'scanned',
  'confirmed',
  'binding',
  'bound_countdown',
  'unbinding',
]);

function resolvePythonBin(projectRoot) {
  if (process.env.DOUBAO_PYTHON) return process.env.DOUBAO_PYTHON;
  const mcpDir = path.join(projectRoot, 'doubao-web-mcp');
  const winPy = path.join(mcpDir, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(winPy)) return winPy;
  const nixPy = path.join(mcpDir, '.venv', 'bin', 'python');
  if (fs.existsSync(nixPy)) return nixPy;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function safeReadJsonSync(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 强制整树回收 Python + Playwright + Chromium 子进程，彻底杜绝僵尸浏览器残留。 */
function killProcessTree(child, { graceMs = 1500 } = {}) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      tk.on('error', () => {});
      tk.unref?.();
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    return;
  }

  // Linux / macOS：优先向进程组 -pid 发送 SIGTERM，graceMs 后补发 SIGKILL
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  const t = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, Math.max(300, graceMs));
  t.unref?.();
}

class DouyinBindManager {
  constructor({ projectRoot, runtimeDir, accountStore, accountInspector, log } = {}) {
    this.projectRoot = projectRoot;
    this.runtimeDir = runtimeDir;
    this.workDir = path.join(runtimeDir, 'douyin-bind');
    this.accountStore = accountStore;
    this.accountInspector = accountInspector;
    this.log = typeof log === 'function' ? log : (...args) => console.log('[douyin-bind]', ...args);
    this.pythonBin = resolvePythonBin(projectRoot);
    this.cliScript = path.join(projectRoot, 'doubao-web-mcp', 'douyin_bind_cli.py');
    this.jobs = new Map(); // jobId -> job record

    // 服务退出/热更新时同步回收所有在途子进程树
    const cleanupAllSync = () => {
      for (const job of this.jobs.values()) {
        this.#clearJobTimers(job);
        if (job.child) {
          killProcessTree(job.child, { graceMs: 300 });
          job.child = null;
        }
        this.#cleanupJobFilesSync(job);
      }
    };
    process.once('exit', cleanupAllSync);
    this.#sweepStaleWorkDir().catch(() => {});
  }

  async #ensureWorkDir() {
    await fsp.mkdir(this.workDir, { recursive: true });
  }

  async #sweepStaleWorkDir() {
    try {
      if (!fs.existsSync(this.workDir)) return;
      const now = Date.now();
      const entries = await fsp.readdir(this.workDir);
      for (const name of entries) {
        const full = path.join(this.workDir, name);
        try {
          const st = await fsp.stat(full);
          if ((now - st.mtimeMs) > STALE_FILE_MAX_AGE_MS) {
            await fsp.rm(full, { recursive: true, force: true });
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  #clearJobTimers(job) {
    if (!job) return;
    if (job.pollTimer) {
      clearInterval(job.pollTimer);
      job.pollTimer = null;
    }
    if (job.hardTimer) {
      clearTimeout(job.hardTimer);
      job.hardTimer = null;
    }
  }

  #cleanupJobFiles(job, { keepState = false } = {}) {
    if (!job) return;
    const targets = [job.cookieFile, job.controlFile];
    if (!keepState) targets.push(job.stateFile);
    for (const p of targets) {
      if (p) fsp.unlink(p).catch(() => {});
    }
  }

  #cleanupJobFilesSync(job) {
    if (!job) return;
    for (const p of [job.cookieFile, job.controlFile, job.stateFile]) {
      if (p) {
        try { fs.unlinkSync(p); } catch { /* ignore */ }
      }
    }
  }

  #pruneOldJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (!job.running && (now - (job.finishedAt || job.createdAt)) > JOB_TTL_MS) {
        this.#clearJobTimers(job);
        this.#cleanupJobFiles(job, { keepState: false });
        this.jobs.delete(id);
      }
    }
    this.#sweepStaleWorkDir().catch(() => {});
  }

  async #terminateJob(job, reason = '已取消并回收浏览器资源', phase = 'canceled') {
    if (!job) return;
    this.#clearJobTimers(job);
    if (job.controlFile) {
      await fsp.writeFile(
        job.controlFile,
        JSON.stringify({ action: 'cancel', at: Date.now() }),
        'utf8',
      ).catch(() => {});
    }
    if (job.child) {
      const ch = job.child;
      job.child = null;
      killProcessTree(ch, { graceMs: 1200 });
    }
    job.running = false;
    job.finishedAt = Date.now();
    job.lastState = {
      ...(job.lastState || {}),
      phase,
      done: true,
      ok: false,
      qrImage: '',
      error: phase === 'error' ? reason : (job.lastState?.error || ''),
      message: reason,
      updatedAt: Date.now(),
    };
    this.#cleanupJobFiles(job, { keepState: false });
  }

  async #persistStateToStore(job, state) {
    if (!state || typeof state !== 'object') return;
    const acc = this.accountStore?.get(job.accountId);
    if (!acc) return;

    const phase = String(state.phase || '');
    if (phase === 'error' && state.sessionExpired && this.accountInspector && !job.expiredSynced) {
      job.expiredSynced = true;
      try {
        const prev = this.accountInspector.getProfile(acc.id) || {};
        await this.accountInspector.setProfile(acc.id, {
          ...prev,
          sessionOk: false,
          infoError: String(state.error || '会话过期，请重新登录'),
          checkedAt: Date.now(),
        });
      } catch { /* ignore */ }
    }
    const persistKey = `${phase}:${state.cookieCount || 0}:${state.douyinBound ? 1 : 0}:${state.douyinScreenName || ''}:${state.wasBoundBefore ? 1 : 0}`;
    if (job.lastPersistKey === persistKey) return;

    const shouldPersistCookies = state.cookies
      && typeof state.cookies === 'object'
      && Object.keys(state.cookies).length > 0
      && ['bound_countdown', 'done_bound', 'done_unbound', 'already_bound', 'done_checked'].includes(phase);

    let cookieSaved = false;
    if (shouldPersistCookies) {
      try {
        await this.accountStore.patchCookiesOnly(acc, state.cookies, {
          persistDisk: true,
          forceBump: ['bound_countdown', 'done_bound', 'done_unbound'].includes(phase),
        });
        cookieSaved = true;
        job.cookieSavedCount = (job.cookieSavedCount || 0) + 1;
        this.log(`账号 ${acc.name || acc.id} (${phase}) 已落库最新 Cookie (${Object.keys(state.cookies).length} 项)`);
      } catch (err) {
        this.log(`账号 ${acc.name || acc.id} Cookie 落库失败: ${err?.message || err}`);
      }
    }

    const shouldUpdateProfile = ['bound_countdown', 'done_bound', 'done_unbound', 'already_bound', 'done_checked'].includes(phase);
    if (shouldUpdateProfile && this.accountInspector) {
      try {
        const prev = this.accountInspector.getProfile(acc.id) || {};
        const extraPatch = {};
        if (state.user && typeof state.user === 'object') {
          if (state.user.mobile && !prev.doubaoMobile) {
            extraPatch.doubaoMobile = String(state.user.mobile);
          }
          if (state.user.name && (!acc.name || acc.name === '未命名' || acc.name === acc.phone)) {
            acc.name = String(state.user.name);
            await this.accountStore.saveOne(acc).catch(() => {});
          }
        }
        const incrementBindCount = Boolean(
          !job.bindCountIncremented
          && job.mode === 'bind'
          && ['bound_countdown', 'done_bound'].includes(phase),
        );
        if (incrementBindCount) job.bindCountIncremented = true;
        const everBound = Boolean(
          state.douyinBound
          || state.wasBoundBefore
          || (job.mode === 'bind' && ['bound_countdown', 'done_bound', 'done_unbound', 'already_bound'].includes(phase)),
        );
        const justUnbound = Boolean(phase === 'done_unbound' && (state.wasBoundBefore || job.mode === 'bind'));

        if (typeof this.accountInspector.updateDouyinStatus === 'function') {
          await this.accountInspector.updateDouyinStatus(
            acc.id,
            {
              douyinBound: Boolean(state.douyinBound),
              douyinScreenName: String(state.douyinScreenName || ''),
              wasBoundBefore: Boolean(state.wasBoundBefore),
              prevDouyinScreenName: String(state.prevDouyinScreenName || ''),
              everBound,
              incrementBindCount,
              justUnbound,
            },
            extraPatch,
          );
        } else if (typeof this.accountInspector.setProfile === 'function') {
          await this.accountInspector.setProfile(acc.id, {
            ...prev,
            ...extraPatch,
            douyinBound: Boolean(state.douyinBound),
            douyinEverBound: Boolean(prev.douyinEverBound || everBound),
            douyinScreenName: String(state.douyinScreenName || ''),
            douyinLastScreenName: String(state.douyinScreenName || state.prevDouyinScreenName || prev.douyinLastScreenName || ''),
            douyinUpdatedAt: Date.now(),
            douyinCheckedAt: Date.now(),
          });
        }
      } catch (err) {
        this.log(`账号 ${acc.name || acc.id} 画像同步失败: ${err?.message || err}`);
      }
    }

    if (cookieSaved || shouldUpdateProfile) {
      job.lastPersistKey = persistKey;
    }
  }

  #publicState(job) {
    const raw = safeReadJsonSync(job.stateFile) || job.lastState || {};
    if (raw && Object.keys(raw).length > 0) job.lastState = raw;
    const phase = String(raw.phase || (job.running ? 'starting' : 'error'));
    const done = Boolean(raw.done) || (!job.running && !RUNNING_PHASES.has(phase));
    const acc = this.accountStore?.get(job.accountId);
    const prof = this.accountInspector?.getProfile?.(job.accountId) || {};
    const douyinBound = raw.douyinBound !== undefined ? Boolean(raw.douyinBound) : Boolean(prof.douyinBound);
    const douyinEverBound = Boolean(prof.douyinEverBound || douyinBound || raw.wasBoundBefore);
    return {
      jobId: job.jobId,
      accountId: job.accountId,
      accountName: acc?.name || job.accountName || '',
      mode: job.mode,
      running: Boolean(job.running),
      done,
      ok: raw.ok !== undefined ? Boolean(raw.ok) : (!done || ['done_bound', 'done_unbound', 'already_bound', 'done_checked'].includes(phase)),
      phase,
      qrImage: done ? '' : (raw.qrImage || ''),
      qrStatus: raw.qrStatus || '',
      autoUnbindSec: Number(raw.autoUnbindSec ?? job.autoUnbindSec ?? 0),
      countdownSec: Number(raw.countdownSec ?? 0),
      douyinBound,
      douyinEverBound,
      douyinScreenName: String(raw.douyinScreenName || (douyinBound ? prof.douyinScreenName : '') || ''),
      douyinLastScreenName: String(raw.douyinScreenName || raw.prevDouyinScreenName || prof.douyinLastScreenName || ''),
      douyinBindCount: Number(prof.douyinBindCount || (douyinEverBound ? 1 : 0)),
      douyinFirstBoundAt: Number(prof.douyinFirstBoundAt || 0),
      douyinLastBoundAt: Number(prof.douyinLastBoundAt || 0),
      douyinLastUnboundAt: Number(prof.douyinLastUnboundAt || 0),
      douyinCheckedAt: Number(prof.douyinCheckedAt || 0),
      cookieCount: Number(raw.cookieCount || (acc?.cookies ? Object.keys(acc.cookies).length : 0)),
      cookieSavedCount: Number(job.cookieSavedCount || 0),
      user: raw.user || null,
      message: raw.message || (job.running ? '正在准备抖音授权二维码…' : (job.stderrTail || '')),
      error: raw.error || (!job.running && !raw.ok && phase === 'error' ? (job.stderrTail || '执行失败') : ''),
      updatedAt: Number(raw.updatedAt || Date.now()),
    };
  }

  /** 启动扫码绑定抖音任务（单节点并发限 1，启动前自动回收旧在途浏览器进程树）。 */
  async startBind(acc, { autoUnbindSec = 10, timeoutSec = 120 } = {}) {
    if (!acc || !acc.cookies || !acc.cookies.sessionid) {
      throw new Error('账号缺少有效 sessionid Cookie，无法发起抖音绑定');
    }
    this.#pruneOldJobs();
    await this.#ensureWorkDir();

    // 单节点在途绑定浏览器限 1：自动回收同节点之前未结束的扫码进程树，防止 2C2G 云机堆积 Chromium
    for (const existing of this.jobs.values()) {
      if (existing.running) {
        const curPhase = String(existing.lastState?.phase || 'starting');
        // 若旧任务还在等待扫码阶段（或同账号重开），立即整树回收
        if (String(existing.accountId) === String(acc.id) || SCAN_WAIT_PHASES.has(curPhase)) {
          this.log(`启动新绑定前自动回收旧任务 ${existing.jobId} (${curPhase})`);
          await this.#terminateJob(existing, '已被新发起的绑定任务接替，旧浏览器资源已自动回收', 'canceled').catch(() => {});
        }
      }
    }

    const sec = Math.max(0, Math.min(300, Math.round(Number(autoUnbindSec) || 0)));
    const timeout = Math.max(45, Math.min(240, Math.round(Number(timeoutSec) || 120)));
    const jobId = `dy_${crypto.randomBytes(6).toString('hex')}`;
    const cookieFile = path.join(this.workDir, `cookies_${jobId}.json`);
    const stateFile = path.join(this.workDir, `state_${jobId}.json`);
    const controlFile = path.join(this.workDir, `control_${jobId}.json`);

    await fsp.writeFile(cookieFile, JSON.stringify(acc.cookies || {}, null, 2), 'utf8');

    const now = Date.now();
    const job = {
      jobId,
      accountId: String(acc.id),
      accountName: acc.name || acc.phone || acc.id,
      mode: 'bind',
      autoUnbindSec: sec,
      cookieFile,
      stateFile,
      controlFile,
      running: true,
      createdAt: now,
      lastClientPollAt: now,
      finishedAt: 0,
      lastState: {
        phase: 'starting',
        autoUnbindSec: sec,
        message: '正在校验豆包会话并获取抖音官方授权二维码…',
        updatedAt: now,
      },
      lastPersistKey: '',
      bindCountIncremented: false,
      cookieSavedCount: 0,
      stderrTail: '',
      child: null,
      pollTimer: null,
      hardTimer: null,
    };

    const args = [
      this.cliScript,
      '--mode', 'bind',
      '--cookie-file', cookieFile,
      '--state-file', stateFile,
      '--control-file', controlFile,
      '--auto-unbind-sec', String(sec),
      '--timeout', String(timeout),
    ];

    const child = spawn(this.pythonBin, args, {
      cwd: path.join(this.projectRoot, 'doubao-web-mcp'),
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', // Linux 下创建独立进程组以便整树回收
      windowsHide: true,
    });
    job.child = child;
    this.jobs.set(jobId, job);

    child.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) job.stderrTail = text.slice(-400);
    });
    child.stdout.on('data', () => {});

    // 最大生命周期硬超时看门狗
    const hardMaxMs = (timeout + sec + 40) * 1000;
    job.hardTimer = setTimeout(() => {
      if (job.running) {
        this.log(`任务 ${jobId} 触发最大生命周期硬超时 (${Math.round(hardMaxMs / 1000)}s)，强制整树回收`);
        this.#terminateJob(job, '任务执行超时，已强制回收浏览器资源', 'error').catch(() => {});
      }
    }, hardMaxMs);
    job.hardTimer.unref?.();

    // 后台 1s 巡检：同步 CK 落库 + 二维码获取超时看门狗 (35s) + 前端断联空闲回收看门狗 (45s)
    job.pollTimer = setInterval(() => {
      const st = safeReadJsonSync(job.stateFile);
      if (st) {
        job.lastState = st;
        this.#persistStateToStore(job, st).catch(() => {});
      }
      if (!job.running) return;
      const tNow = Date.now();
      const curPhase = String((st || job.lastState)?.phase || 'starting');
      const hasQr = Boolean((st || job.lastState)?.qrImage);

      // 看门狗 1：超过 35s 仍卡在 starting / opening_qr 且无二维码 → 立即强杀报错
      if (!hasQr && (curPhase === 'starting' || curPhase === 'opening_qr') && (tNow - job.createdAt) > QR_ACQUIRE_WATCHDOG_MS) {
        this.log(`任务 ${jobId} 获取二维码超过 ${QR_ACQUIRE_WATCHDOG_MS / 1000}s，自动强杀回收`);
        this.#terminateJob(job, '获取抖音授权二维码超时（35s），已自动关闭并回收浏览器资源', 'error').catch(() => {});
        return;
      }

      // 看门狗 2：尚在等待扫码阶段，但前端已超过 45s 未轮询 status（关闭了页面/断网）→ 自动强杀回收
      if (SCAN_WAIT_PHASES.has(curPhase) && (tNow - job.lastClientPollAt) > CLIENT_IDLE_WATCHDOG_MS) {
        this.log(`任务 ${jobId} 前端停止轮询超过 ${CLIENT_IDLE_WATCHDOG_MS / 1000}s，自动回收孤儿浏览器`);
        this.#terminateJob(job, '前端窗口已关闭，后台已自动回收浏览器资源', 'canceled').catch(() => {});
      }
    }, 1000);
    job.pollTimer.unref?.();

    child.on('exit', async (code) => {
      const prevChild = job.child;
      job.child = null;
      this.#clearJobTimers(job);
      // 兜底清扫同进程组可能残留的 Chromium 子进程
      if (prevChild) killProcessTree(prevChild, { graceMs: 300 });
      job.running = false;
      job.finishedAt = Date.now();
      const finalSt = safeReadJsonSync(job.stateFile);
      if (finalSt) {
        job.lastState = finalSt;
        await this.#persistStateToStore(job, finalSt).catch(() => {});
      } else if (code !== 0 && !job.lastState?.done) {
        job.lastState = {
          ...(job.lastState || {}),
          phase: 'error',
          done: true,
          ok: false,
          qrImage: '',
          error: job.stderrTail || `进程异常退出 (exit=${code})`,
          updatedAt: Date.now(),
        };
      }
      // 进程退出后立即删除临时 cookie/control/state 磁盘文件（lastState 已缓存在内存）
      this.#cleanupJobFiles(job, { keepState: false });
    });

    child.on('error', (err) => {
      this.#clearJobTimers(job);
      job.running = false;
      job.finishedAt = Date.now();
      job.child = null;
      job.lastState = {
        phase: 'error',
        done: true,
        ok: false,
        error: `启动 Python 失败: ${err?.message || err}`,
        updatedAt: Date.now(),
      };
      this.#cleanupJobFiles(job, { keepState: false });
    });

    return {
      ok: true,
      jobId,
      state: this.#publicState(job),
    };
  }

  /** 查询绑定任务实时状态（刷新前端活跃心跳时间戳，并在检测到新 CK 时落库）。 */
  async getStatus(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) {
      return { ok: false, error: '未找到对应的抖音绑定任务（已结束或已自动回收）' };
    }
    job.lastClientPollAt = Date.now();
    const raw = safeReadJsonSync(job.stateFile);
    if (raw) {
      job.lastState = raw;
      await this.#persistStateToStore(job, raw).catch(() => {});
    }
    return {
      ok: true,
      state: this.#publicState(job),
    };
  }

  /** 发送控制指令：cancel（取消并立即强杀回收）| cancel_auto_unbind（保留绑定）| unbind_now（立即解绑）。 */
  async control(jobId, action) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) return { ok: true, jobId: String(jobId || ''), action: String(action || ''), alreadyClosed: true };
    const act = String(action || '').trim();
    if (!['cancel', 'cancel_auto_unbind', 'unbind_now'].includes(act)) {
      throw new Error(`不支持的控制指令: ${act}`);
    }
    job.lastClientPollAt = Date.now();
    if (act === 'cancel') {
      await this.#terminateJob(job, '已取消扫码绑定并回收浏览器资源', 'canceled');
      return { ok: true, jobId: job.jobId, action: act };
    }
    if (job.running && job.controlFile) {
      await fsp.writeFile(
        job.controlFile,
        JSON.stringify({ action: act, at: Date.now() }),
        'utf8',
      ).catch(() => {});
    }
    return { ok: true, jobId: job.jobId, action: act };
  }

  /** 手动执行一次抖音解绑（同步等待完成后落库最新 CK 并整树回收浏览器进程）。 */
  async unbindAccount(acc, { timeoutSec = 45 } = {}) {
    if (!acc || !acc.cookies || !acc.cookies.sessionid) {
      throw new Error('账号缺少有效 sessionid Cookie，无法解绑抖音');
    }
    this.#pruneOldJobs();
    await this.#ensureWorkDir();
    const jobId = `dyu_${crypto.randomBytes(6).toString('hex')}`;
    const cookieFile = path.join(this.workDir, `cookies_${jobId}.json`);
    const stateFile = path.join(this.workDir, `state_${jobId}.json`);
    await fsp.writeFile(cookieFile, JSON.stringify(acc.cookies || {}, null, 2), 'utf8');

    const job = {
      jobId,
      accountId: String(acc.id),
      accountName: acc.name || acc.phone || acc.id,
      mode: 'unbind',
      cookieFile,
      stateFile,
      controlFile: '',
      running: true,
      createdAt: Date.now(),
      lastPersistKey: '',
      cookieSavedCount: 0,
      stderrTail: '',
      child: null,
    };

    const maxSec = Math.max(25, Math.min(90, Number(timeoutSec) || 45));
    const args = [
      this.cliScript,
      '--mode', 'unbind',
      '--cookie-file', cookieFile,
      '--state-file', stateFile,
      '--timeout', String(maxSec),
    ];

    let childRef = null;
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(this.pythonBin, args, {
          cwd: path.join(this.projectRoot, 'doubao-web-mcp'),
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
        childRef = child;
        job.child = child;
        const killer = setTimeout(() => {
          killProcessTree(child, { graceMs: 800 });
          reject(new Error('解绑抖音超时，已自动回收浏览器资源'));
        }, (maxSec + 10) * 1000);
        child.stderr.on('data', (chunk) => {
          const t = String(chunk || '').trim();
          if (t) job.stderrTail = t.slice(-400);
        });
        child.on('error', (err) => {
          clearTimeout(killer);
          reject(err);
        });
        child.on('exit', () => {
          clearTimeout(killer);
          resolve();
        });
      });

      const finalSt = safeReadJsonSync(stateFile);
      job.running = false;
      if (finalSt) {
        job.lastState = finalSt;
        await this.#persistStateToStore(job, finalSt);
      } else {
        throw new Error(job.stderrTail || '解绑进程未返回结果');
      }
      const pub = this.#publicState(job);
      if (!pub.ok) {
        throw new Error(pub.error || pub.message || '解绑抖音失败');
      }
      return { ok: true, state: pub };
    } finally {
      if (childRef) killProcessTree(childRef, { graceMs: 300 });
      job.child = null;
      this.#cleanupJobFiles(job, { keepState: false });
    }
  }
}

module.exports = { DouyinBindManager };
