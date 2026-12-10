'use strict';

/**
 * 豆包账号绑定/解绑抖音会话管理器。
 *
 * 职责：
 *   1. 按账号拉起 doubao-web-mcp/douyin_bind_cli.py（Playwright 驱动官方设置页 OAuth 流程）；
 *   2. 轮询 state JSON，实时向外提供二维码图片、扫码状态、倒计时与阶段信息；
 *   3. 绑定成功（进入倒计时或完成）以及自动/手动解绑完成后，自动将最新 Cookie 原子合并回
 *      accountStore + PostgreSQL，并同步更新 accountInspector 里的 douyinBound / douyinScreenName。
 *   4. 即使前端弹窗提前关闭，后台轮询仍会等到子进程结束并把最新 CK 落库，避免丢失新会话。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const JOB_TTL_MS = 15 * 60 * 1000;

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
  }

  async #ensureWorkDir() {
    await fsp.mkdir(this.workDir, { recursive: true });
  }

  #pruneOldJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (!job.running && (now - (job.finishedAt || job.createdAt)) > JOB_TTL_MS) {
        this.#cleanupJobFiles(job);
        this.jobs.delete(id);
      }
    }
  }

  #cleanupJobFiles(job, { keepState = false } = {}) {
    if (!job) return;
    const targets = [job.cookieFile, job.controlFile];
    if (!keepState) targets.push(job.stateFile);
    for (const p of targets) {
      if (p) {
        fsp.unlink(p).catch(() => {});
      }
    }
  }

  async #persistStateToStore(job, state) {
    if (!state || typeof state !== 'object') return;
    const acc = this.accountStore?.get(job.accountId);
    if (!acc) return;

    const phase = String(state.phase || '');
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
    job.lastState = raw;
    const phase = String(raw.phase || (job.running ? 'starting' : 'error'));
    const done = Boolean(raw.done) || (!job.running && !['starting', 'opening_qr', 'waiting_scan', 'scanned', 'confirmed', 'bound_countdown', 'unbinding'].includes(phase));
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
      qrImage: raw.qrImage || '',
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

  /** 启动扫码绑定抖音任务（立即返回 jobId，前端轮询 status）。 */
  async startBind(acc, { autoUnbindSec = 10, timeoutSec = 180 } = {}) {
    if (!acc || !acc.cookies || !acc.cookies.sessionid) {
      throw new Error('账号缺少有效 sessionid Cookie，无法发起抖音绑定');
    }
    this.#pruneOldJobs();
    await this.#ensureWorkDir();

    // 若同账号有在途绑定任务，先发取消信号，防止双开 Chrome
    for (const existing of this.jobs.values()) {
      if (String(existing.accountId) === String(acc.id) && existing.running) {
        await this.control(existing.jobId, 'cancel').catch(() => {});
      }
    }

    const sec = Math.max(0, Math.min(300, Math.round(Number(autoUnbindSec) || 0)));
    const timeout = Math.max(60, Math.min(300, Math.round(Number(timeoutSec) || 180)));
    const jobId = `dy_${crypto.randomBytes(6).toString('hex')}`;
    const cookieFile = path.join(this.workDir, `cookies_${jobId}.json`);
    const stateFile = path.join(this.workDir, `state_${jobId}.json`);
    const controlFile = path.join(this.workDir, `control_${jobId}.json`);

    await fsp.writeFile(cookieFile, JSON.stringify(acc.cookies || {}, null, 2), 'utf8');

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
      createdAt: Date.now(),
      finishedAt: 0,
      lastState: {
        phase: 'starting',
        autoUnbindSec: sec,
        message: '正在打开豆包账号设置页并获取抖音二维码…',
        updatedAt: Date.now(),
      },
      lastPersistKey: '',
      cookieSavedCount: 0,
      stderrTail: '',
      child: null,
      pollTimer: null,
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
      windowsHide: true,
    });
    job.child = child;
    this.jobs.set(jobId, job);

    child.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) job.stderrTail = text.slice(-400);
    });
    child.stdout.on('data', () => { /* stateFile 为主通道 */ });

    // 后台定时同步状态并落库 CK，确保即使前端关闭弹窗，绑定后与自动解绑后的新 CK 都会落库
    job.pollTimer = setInterval(() => {
      const st = safeReadJsonSync(job.stateFile);
      if (st) {
        job.lastState = st;
        this.#persistStateToStore(job, st).catch(() => {});
      }
    }, 1000);
    if (typeof job.pollTimer.unref === 'function') job.pollTimer.unref();

    child.on('exit', async (code) => {
      if (job.pollTimer) {
        clearInterval(job.pollTimer);
        job.pollTimer = null;
      }
      job.running = false;
      job.finishedAt = Date.now();
      job.child = null;
      const finalSt = safeReadJsonSync(job.stateFile);
      if (finalSt) {
        job.lastState = finalSt;
        await this.#persistStateToStore(job, finalSt).catch(() => {});
      } else if (code !== 0) {
        job.lastState = {
          ...(job.lastState || {}),
          phase: 'error',
          done: true,
          ok: false,
          error: job.stderrTail || `进程异常退出 (exit=${code})`,
          updatedAt: Date.now(),
        };
      }
      this.#cleanupJobFiles(job, { keepState: true });
    });

    child.on('error', (err) => {
      if (job.pollTimer) {
        clearInterval(job.pollTimer);
        job.pollTimer = null;
      }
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
      this.#cleanupJobFiles(job, { keepState: true });
    });

    return {
      ok: true,
      jobId,
      state: this.#publicState(job),
    };
  }

  /** 查询绑定任务实时状态，并在检测到新 CK 时立即落库。 */
  async getStatus(jobId) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) {
      return { ok: false, error: '未找到对应的抖音绑定任务（可能已过期）' };
    }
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

  /** 发送控制指令：cancel（取消整个流程）| cancel_auto_unbind（保留绑定）| unbind_now（跳过倒计时立即解绑）。 */
  async control(jobId, action) {
    const job = this.jobs.get(String(jobId || ''));
    if (!job) return { ok: false, error: '未找到对应的绑定任务' };
    const act = String(action || '').trim();
    if (!['cancel', 'cancel_auto_unbind', 'unbind_now'].includes(act)) {
      throw new Error(`不支持的控制指令: ${act}`);
    }
    if (job.running && job.controlFile) {
      await fsp.writeFile(
        job.controlFile,
        JSON.stringify({ action: act, at: Date.now() }),
        'utf8',
      ).catch(() => {});
      if (act === 'cancel') {
        setTimeout(() => {
          if (job.running && job.child && !job.child.killed) {
            try { job.child.kill('SIGTERM'); } catch { /* ignore */ }
          }
        }, 5000).unref?.();
      }
    }
    return { ok: true, jobId: job.jobId, action: act };
  }

  /** 手动执行一次抖音解绑（同步等待完成后落库最新 CK 与解绑状态）。 */
  async unbindAccount(acc, { timeoutSec = 60 } = {}) {
    if (!acc || !acc.cookies || !acc.cookies.sessionid) {
      throw new Error('账号缺少有效 sessionid Cookie，无法解绑抖音');
    }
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
    };

    const args = [
      this.cliScript,
      '--mode', 'unbind',
      '--cookie-file', cookieFile,
      '--state-file', stateFile,
      '--timeout', String(Math.max(30, Math.min(120, Number(timeoutSec) || 60))),
    ];

    try {
      await new Promise((resolve, reject) => {
        const child = spawn(this.pythonBin, args, {
          cwd: path.join(this.projectRoot, 'doubao-web-mcp'),
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        const killer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          reject(new Error('解绑抖音超时'));
        }, (Math.max(30, Number(timeoutSec) || 60) + 15) * 1000);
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
      this.#cleanupJobFiles(job, { keepState: false });
    }
  }
}

module.exports = { DouyinBindManager };
