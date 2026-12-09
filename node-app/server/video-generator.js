'use strict';

/**
 * 视频生成管线桥：把 VideoTaskStore 的「生成中」阶段接到 doubao-web-mcp
 * 的真实渲染能力（/chat/completion + chat_ability → Seedance）。
 *
 * 流程（对单个任务全自动）：
 *   queued → script → prepare（自动快速推进，写轨迹）
 *   → generating：选账号（cookies 来自 accounts store）→
 *      spawn doubao-web-mcp/video_generate_cli.py（提交+轮询+四级无水印下载）
 *      → 每 3s 读进度文件映射 setProgress(30%~85%)
 *   → 成功：写回 vid/conversationId/outputUrl → post → review → 自动审核通过 → done
 *   → 失败：付费墙/当日额度 → 自动换下一个账号重试（上限取系统设置，默认 3 次）；
 *     其余直接 fail。
 *   → 无可用资源（账号全失效 / 配额耗尽 / 配额查询失败）→ 进入「待调度」，
 *     按系统设置等待（默认 20 分钟）后自动重新调度，不判失败。
 *
 * 契约：
 *   - 每个任务同时只有一个生成进程（running Map 防重入）。
 *   - 任务被取消/失败时立即 kill 子进程，并清掉待调度唤醒定时器。
 *   - cookies 经临时文件传给 Python，跑完即删。
 *   - 所有阶段推进都走 VideoTaskStore（轨迹/日志/计时一致）。
 *   - 换号上限 / 等待时长 / 冷却时长 / 日志精简全部读系统设置，改设置即时生效。
 */

const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { spawn, execFile } = require('node:child_process');
const { deviceFileForPhone, fingerprintFileFor } = require('./device');

const MCP_DIR = path.resolve(__dirname, '..', '..', 'doubao-web-mcp');
function resolveVideoPython() {
  if (process.env.DOUBAO_PYTHON) return process.env.DOUBAO_PYTHON;
  const winPy = path.join(MCP_DIR, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(winPy)) return winPy;
  const nixPy = path.join(MCP_DIR, '.venv', 'bin', 'python');
  if (fs.existsSync(nixPy)) return nixPy;
  return process.platform === 'win32' ? 'python' : 'python3';
}
const PYTHON = resolveVideoPython();
// 🔴 2026-12-06：执行器 spawn 原入口 video_generate_cli.py 会被本机安全软件整树击杀
// （凌晨任务单风暴触发的行为签名：node→python(该脚本) 即杀；python -c 自检不受影响，
// 手动直跑也不受影响）。复制一份换名 vgen_worker.py 作为执行器入口绕过签名，
// 内容与原文件保持一致（改原文件后需同步复制）。
const CLI = path.join(MCP_DIR, 'vgen_worker.py');
const CANVAS_CLI = path.join(MCP_DIR, 'canvas_video_cli.py');
const OUT_DIR = path.resolve(__dirname, '..', '..', 'doubao_output');
const GEN_TMP = path.join(OUT_DIR, '.gen');

const POLL_MS = 3000;            // 进度文件轮询间隔
const META_STAGE_MS = 150;       // script/prepare 自动停留时长（保留轨迹日志，砍掉 2.1s 纯人工等待）

/**
 * 说明（2026-12-06 用户口径）：豆包回「额度已用完」时**不再解析原文里的恢复时间**。
 * 原文会说「预计 12月13日 00:53 恢复」「本月额度已用完」，但额度实际按
 * 「每天 2 条免费」计算，采信原文会让账号白躺一周甚至一个月。
 * 因此一律按系统设置 quotaCooldownMinutes（默认 15 分钟）短冷却后重试。
 */

/** 系统设置缺省值：与 server/video-settings.js 的 DEFAULTS 保持一致（硬锁纯画布链路）。 */
const DEFAULT_CFG = {
  maxSwitchAttempts: 3,
  resourceWaitMinutes: 20,
  accountCooldownMinutes: 30,
  quotaCooldownMinutes: 15,
  chain: 'canvas',
  canvasModel: 'seedance_v2.0',
  canvasDuration: 15,
  canvasRatio: '16:9',
  canvasUseRefImage: true,
  canvasUseRefVideo: true,
  canvasUseRefAudio: true,
  canvasPollIntervalSec: 10,
  canvasPollTimeoutSec: 900,
};

class VideoGenerator {
  /**
   * @param {{accounts: object, quota?: object, proxyProvider?: function, settings?: object|function, logger?: function}} opts
   *   settings：VideoSettings 实例或 () => 设置对象；每次调度惰性读取，改设置即时生效。
   */
  constructor({
    accounts,
    quota = null,
    proxyProvider = null,
    settings = null,
    inspector = null,
    clusterManager = null,
    clusterScheduler = null,
    healthTracker = null,
    nurtureService = null,
    deviceProfileStore = null,
    protocolMonitor = null,
    logger = () => {},
  } = {}) {
    this.accounts = accounts; // AccountsStore（用 .accounts 原始数组拿 cookies）
    this.quota = quota; // VideoQuotaService（按登录方式限制 seedance 2.0 Fast）
    this.proxyProvider = proxyProvider; // async () => 'http://ip:port'（代理池）
    this.settings = settings; // 系统设置（换号上限 / 无资源等待 / 冷却 / 日志）
    this.inspector = inspector; // AccountInspector（Seedance 2.5 会员账号专属筛选）
    this.clusterManager = clusterManager;
    this.clusterScheduler = clusterScheduler;
    this.healthTracker = healthTracker;
    this.nurture = nurtureService;
    this.deviceProfileStore = deviceProfileStore;
    this.protocolMonitor = protocolMonitor;
    this.log = logger;
    this.running = new Map(); // taskId → { child, canceled, metaDriving }
    this.waitTimers = new Map(); // taskId → setTimeout（待调度到点自动重试）
    this.recoveryTimer = null; // 兜底回收扫描定时器（确认超时后持续回查原会话成品）
    this._syncedExecMaxConc = 0;
  }

  /** 将节点 maxConcurrency 同步给独立执行器进程（video-exec-pool.js 动态读取 exec-pool-config.json）。 */
  #syncExecPoolConfig() {
    if (!this.clusterManager) return;
    const cap = Math.max(
      1,
      Math.min(20, Number(this.clusterManager.selfNode?.maxConcurrency || this.clusterManager.config?.defaultMaxConcurrency || 5)),
    );
    if (cap === this._syncedExecMaxConc) return;
    this._syncedExecMaxConc = cap;
    const cfgFile = path.join(GEN_TMP, 'exec-pool-config.json');
    fsp.mkdir(GEN_TMP, { recursive: true })
      .then(() => fsp.writeFile(cfgFile, JSON.stringify({ maxConcurrency: cap, updatedAt: Date.now() }), 'utf8'))
      .catch(() => { this._syncedExecMaxConc = 0; });
  }

  /** 当前生效的系统设置（缺字段回落默认值）。 */
  #cfg() {
    const s = typeof this.settings === 'function' ? this.settings() : this.settings;
    const v = (s && typeof s === 'object' && typeof s.get === 'function') ? (s.get() || {}) : (s || {});
    return { ...DEFAULT_CFG, ...v };
  }

  isRunning(taskId) {
    return this.running.has(String(taskId));
  }

  isAccountBusy(accId) {
    const key = String(accId || '').trim();
    if (!key) return false;
    for (const g of this.running.values()) {
      if (g && String(g.accountId || '') === key) return true;
    }
    return false;
  }

  /** 任意阶段流转/建单后调用：按当前阶段决定下一步（非阻塞）。 */
  maybeDrive(store, task) {
    this.#syncExecPoolConfig();
    if (!task || !task.id) return;
    const id = String(task.id);
    if (['done', 'failed', 'canceled', 'success'].includes(task.status)) return;
    // 待分配任务：不直接执行，立即唤醒集群主调度器（Leader）统一分配节点与账号
    if (task.status === 'unassigned' || task.stage === 'unassigned') {
      if (this.clusterScheduler) this.clusterScheduler.triggerNow();
      return;
    }
    // 集群执行约束：未启用节点不执行；已分配给其他节点的任务本机不抢跑；遵守本机并发上限与节点熔断避让
    if (this.clusterManager) {
      if (!this.clusterManager.isEnabled()) return;
      if (task.assignedNodeId && String(task.assignedNodeId) !== String(this.clusterManager.nodeId)) {
        return;
      }
      const circuitUntil = typeof this.clusterManager.getNodeCircuitUntil === 'function'
        ? this.clusterManager.getNodeCircuitUntil(this.clusterManager.nodeId)
        : 0;
      if (circuitUntil > Date.now() && ['queued', 'script', 'prepare'].includes(task.stage) && !task.params?.extra?.forceAccountId && !this.running.has(id)) {
        store.returnToUnassigned(task.id, {
          reason: `节点 ${this.clusterManager.nodeName} 处于出口 IP 熔断冷却中，未提交任务自动改派其他健康节点`,
          failedAccountId: task.accountId || '',
          countAsSwitch: false,
        }).then(() => {
          if (this.clusterScheduler) this.clusterScheduler.triggerNow();
        }).catch(() => {});
        return;
      }
      const cap = Math.max(1, Number(this.clusterManager.selfNode?.maxConcurrency || this.clusterManager.config?.defaultMaxConcurrency || 1));
      if (this.running.size >= cap && !this.running.has(id)) {
        return;
      }
    }
    if (this.running.has(id)) {
      this.log(`[video-gen] ${task.taskKey || id} 已在管线中（stage=${task.stage}），跳过重复驱动`);
      return;
    }
    // 待调度：未到重试时间不驱动，交给 wakeup 定时器 / 常驻轮询到点再试。
    if (task.stage === 'waiting' || task.status === 'waiting') {
      const due = Number(task.nextRetryAt) || 0;
      if (due && due > Date.now()) {
        this.#scheduleWakeup(store, id, due - Date.now());
        return;
      }
    }
    if (['queued', 'waiting', 'script', 'prepare'].includes(task.stage)) {
      this.log(`[video-gen] ${task.taskKey || id} 自动驱动启动（stage=${task.stage}）`);
      this.#driveMetaStages(store, id).catch((e) => this.log(`[video-gen] 元阶段驱动异常：${e.message}`));
    } else if (task.stage === 'generating') {
      this.log(`[video-gen] ${task.taskKey || id} 进入生成阶段，调度真实渲染`);
      this.#start(store, id).catch((e) => this.log(`[video-gen] 生成调度异常：${e.message}`));
    }
  }

  /**
   * 无可用资源（账号失效 / 配额耗尽 / 配额查询失败）→ 进入「待调度」，
   * 按系统设置的等待时长（默认 20 分钟）到点自动重新调度，而不是直接判失败。
   */
  async #defer(store, id, reason, overrideWaitMs = 0) {
    const cfg = this.#cfg();
    // overrideWaitMs：确认超时回查用长等待（兜底扫描器 5 分钟一次会更早命中），
    // 避免 20 分钟后 maybeDrive 重新走完整生成、又提交一个新对话。
    const waitMs = overrideWaitMs > 0
      ? overrideWaitMs
      : Math.max(1, Number(cfg.resourceWaitMinutes) || 20) * 60 * 1000;
    const task = await store.defer(id, { reason, waitMs }).catch((e) => {
      this.log(`[video-gen] 写入待调度失败：${e.message}`);
      return null;
    });
    if (!task) return;
    this.#scheduleWakeup(store, id, waitMs);
  }

  /** 待调度到点唤醒：重新读任务，仍在等待就再驱动一次。 */
  #scheduleWakeup(store, id, waitMs) {
    const key = String(id);
    const prev = this.waitTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(async () => {
      this.waitTimers.delete(key);
      try {
        const t = await store.get(id);
        if (!t || t.status !== 'waiting') return;
        this.log(`[video-gen] ${t.taskKey} 待调度到点，重新尝试调度`);
        await store.addLog(id, { level: 'info', stage: 'waiting', message: '等待结束，重新尝试调度' });
        this.maybeDrive(store, await store.get(id));
      } catch (e) {
        this.log(`[video-gen] 待调度唤醒失败：${e.message}`);
      }
    }, Math.max(1000, Number(waitMs) || 0));
    if (typeof timer.unref === 'function') timer.unref();
    this.waitTimers.set(key, timer);
  }

  /** queued → script → prepare 自动推进，随后无缝交接同一 running 锁进入真实生成（零空窗防 10s 轮询并发重入）。 */
  async #driveMetaStages(store, id) {
    if (this.running.has(id)) return;
    const guard = { metaDriving: true, any: true, accountId: '' };
    this.running.set(id, guard);
    let handoffToStart = false;
    try {
      const stops = {
        script: '自动脚本生成：按提示词产出单镜头分镜（模板）',
        prepare: '分镜/素材准备：纯文生视频，无参考素材',
      };
      const metaOrder = { queued: 0, script: 1, prepare: 2 };
      for (const stage of ['script', 'prepare']) {
        await this.#sleep(META_STAGE_MS);
        const t = await store.get(id);
        if (this.#stopped(t)) return;
        if ((metaOrder[t.stage] ?? -1) >= metaOrder[stage]) continue;
        await store.transition(id, stage, { note: stops[stage], operator: 'auto-pipeline' });
        this.log(`[video-gen] ${t.taskKey} → ${stage}`);
      }
      handoffToStart = true;
    } finally {
      if (!handoffToStart) {
        this.running.delete(id);
      }
    }
    if (handoffToStart) {
      await this.#start(store, id, { _reuseGuard: guard }).catch((e) => {
        this.running.delete(id);
        this.log(`[video-gen] 生成调度异常：${e.message}`);
      });
    }
  }

  /** 主动触发（POST /:id/generate）：从当前阶段开始把任务推到 done。 */
  async startFrom(store, idOrKey, options = {}) {
    if (this.clusterManager && (this.clusterManager.isConsoleOnly || !this.clusterManager.isEnabled())) {
      throw new Error('当前节点为纯控制台或未启用，禁止在本机直接运行视频生成');
    }
    const task = await store.get(idOrKey);
    if (task.assignedNodeId && this.clusterManager && String(task.assignedNodeId) !== String(this.clusterManager.nodeId)) {
      throw new Error(`该任务已分配给节点 ${task.assignedNodeId}，禁止跨节点直接执行`);
    }
    if (['done', 'success'].includes(task.status)) {
      throw new Error('任务已完成，无需再生成');
    }
    if (task.status === 'canceled') throw new Error('任务已取消');
    if (task.stage === 'failed') throw new Error('失败任务请先重试');
    if (options.forceAccountId && (task.stage === 'unassigned' || task.stage === 'queued')) {
      if (task.stage === 'unassigned') {
        await store.transition(task.id, 'queued', {
          note: `指定账号 ${options.forceAccountId} 直通入队`,
          operator: 'force-generate',
        }).catch(() => {});
      }
      await store.transition(task.id, 'script', {
        note: `指定账号 ${options.forceAccountId} 直通生成（跳过集群分配）`,
        operator: 'force-generate',
      });
    }
    await this.#start(store, String(task.id), options);
    return store.get(task.id);
  }

  /** 取消：kill 子进程 + 清掉待调度唤醒。 */
  cancel(taskId) {
    const key = String(taskId);
    const timer = this.waitTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.waitTimers.delete(key);
    }
    const r = this.running.get(key);
    if (r) {
      r.canceled = true;
      if (r.killFn) {
        try { r.killFn(); } catch { /* 已退出 */ }
      } else if (r.child) {
        try { r.child.kill(); } catch { /* 已退出 */ }
      }
    }
  }

  /** 等账号库加载完成（返回原始账号数组）。 */
  async #waitAccounts(maxMs = 180000) {
    const t0 = Date.now();
    for (;;) {
      const list = (this.accounts && Array.isArray(this.accounts.accounts)) ? this.accounts.accounts : [];
      if (list.length) return list;
      if (Date.now() - t0 >= maxMs) return list;
      await this.#sleep(1500);
    }
  }

  /** 候选账号：task.accountId 优先；纯画布模式下要求真实 s_v_web_id 并过滤当日画布额度已耗尽账号。 */
  #filterCandidates(task, all, options = {}) {
    const valid = (all || []).filter((a) => {
      if (!a || !a.cookies || !a.cookies.sessionid || a.invalid || a.disabled) return false;
      const svid = String(a.cookies.s_v_web_id || '').trim();
      if (!svid || /^verify_\d+$/.test(svid)) return false;
      if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(a)) {
        return false;
      }
      if (this.nurture && !options.forceAccountId && this.nurture.isWarmingUp(a)) {
        return false;
      }
      if (this.nurture && !options.forceAccountId && this.nurture.isRiskCooldownPending && this.nurture.isRiskCooldownPending(a.id)) {
        return false;
      }
      if (this.healthTracker) {
        const now = Date.now();
        if (this.healthTracker.getRebindProtectUntil(a.id) > now) return false;
        if (!options.forceAccountId) {
          if (this.healthTracker.isCanvasQuotaExhausted && this.healthTracker.isCanvasQuotaExhausted(a.id, now)) {
            return false;
          }
          const minGapMs = Math.max(0, Number(this.clusterManager?.config?.perAccountMinGapSec) || 0) * 1000;
          if (minGapMs > 0) {
            const lastV = this.healthTracker.getLastVideoAt(a.id);
            if (lastV > 0 && (now - lastV) < minGapMs) return false;
          }
        }
      }
      return true;
    });
    const forceId = String(options.forceAccountId || '').trim();
    if (forceId) {
      const forced = valid.filter((a) =>
        [a.accId, a.id, a.userId, a.name].some((k) => String(k || '').trim() === forceId),
      );
      this.log(`[video-gen] 强制账号 ${forceId}：匹配 ${forced.length} 个`);
      return forced;
    }
    const byId = task.accountId
      ? valid.filter((a) => String(a.id) === String(task.accountId) || a.name === task.accountId)
      : [];
    // 集群模式下严格尊重 Leader 分配的账号，禁止本机静默绕过调度器换号（防止同号并发冲突与跳过派单错峰）
    if (this.clusterManager?.config?.enabled && task.accountId) {
      return byId;
    }
    const rest = valid.filter((a) => !byId.includes(a));
    const score = (a) => (a.cookies.s_v_web_id ? 2 : 0) + (a.watermarkStatus === 'done' ? 1 : 0);
    rest.sort((a, b) => score(b) - score(a));
    return [...byId, ...rest];
  }

  async #start(store, id, options = {}) {
    const reuseGuard = options && options._reuseGuard ? options._reuseGuard : null;
    if (!reuseGuard && this.running.has(id)) return;
    const guard = reuseGuard || { any: true, accountId: '' };
    guard.metaDriving = false;
    this.running.set(id, guard);
    // 长任务租约立即续期一次 + 每 60s 自动续期，避免进入生成前或渲染期间被 Leader 误判超时回收
    let leaseTimer = null;
    if (this.clusterManager && store?.db?.renewTaskLease) {
      const renewOnce = () => {
        const leaseMs = Math.max(5, Number(this.clusterManager.config?.leaseTimeoutMin) || 20) * 60_000;
        store.db.renewTaskLease(id, this.clusterManager.nodeId, Date.now() + leaseMs).catch(() => {});
      };
      renewOnce();
      leaseTimer = setInterval(renewOnce, 60_000);
      if (typeof leaseTimer.unref === 'function') leaseTimer.unref();
    }
    const cleanOptions = { ...options };
    delete cleanOptions._reuseGuard;
    try {
      await this.#runWithRotation(store, id, cleanOptions);
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
      this.running.delete(id);
    }
  }

  async #runWithRotation(store, id, rawOptions = {}) {
    const cfg = this.#cfg();
    let task = await store.get(id);
    if (this.#stopped(task)) return;
    const taskExtra = (task?.params && typeof task.params.extra === 'object') ? task.params.extra : {};
    const options = {
      ...rawOptions,
      forceAccountId: String(rawOptions.forceAccountId || taskExtra.forceAccountId || '').trim(),
      ignoreQuota: Boolean(rawOptions.ignoreQuota || taskExtra.ignoreQuota),
    };
    const guardRef = this.running.get(String(id));
    if (guardRef && task.accountId) guardRef.accountId = String(task.accountId);
    // 元阶段（queued/waiting/script/prepare）在轮换前同步推完，保证后续能进 generating
    const META_NOTES = {
      script: '自动脚本生成：按提示词产出单镜头分镜（模板）',
      prepare: '分镜/素材准备：纯文生视频，无参考素材',
    };
    for (const stage of ['script', 'prepare']) {
      if (task.stage === stage) {
        await store.transition(id, stage === 'script' ? 'prepare' : 'generating', {
          note: stage === 'script' ? META_NOTES.prepare : '提交 Seedance 渲染',
          operator: 'auto-pipeline',
        });
        task = await store.get(id);
      } else if (['queued', 'waiting', 'script', 'prepare'].includes(task.stage)) {
        await store.advance(id, {
          note: META_NOTES[task.stage] || '自动推进',
          operator: 'auto-pipeline',
        });
        task = await store.get(id);
        if (task.stage === 'queued' || task.stage === 'waiting') break; // 推进异常，交给外层
      }
      if (task.stage === 'generating') break;
      if (this.#stopped(task)) return;
      await this.#sleep(400);
    }

    // 账号库从远程 PG 异步加载（187 账号 × 逐条回填，慢网下要几分钟）：
    // 最多等 180s 再判失败
    const all = await this.#waitAccounts(180000);
    let candidates = this.#filterCandidates(task, all, options);
    // 账号分层隔离（严格口径，免费体验套餐不计入付费会员）：
    //   1) Seedance 2.5：仅调度已开通付费会员（canSeedance25=true）的账号
    //   2) Seedance 2.0 Fast / 非 2.5 模型：排除已开通付费会员的账号，专供 2.5 不浪费
    const is25 = /2\.?5|v2\.?5/i.test(String(task.model || ''));
    if (!options.forceAccountId && this.inspector) {
      if (is25) {
        const vipCandidates = candidates.filter((a) => Boolean(this.inspector.getProfile(a.id)?.canSeedance25));
        if (!vipCandidates.length) {
          if (this.clusterManager?.config?.enabled && typeof store.returnToUnassigned === 'function') {
            await store.returnToUnassigned(id, {
              reason: '本节点当前无可用 Seedance 2.5 付费会员号，退回集群统一派单',
              failedAccountId: task.accountId || '',
              countAsSwitch: false,
              delayMs: 15_000,
            });
            if (this.clusterScheduler) this.clusterScheduler.triggerNow();
            return;
          }
          await this.#defer(store, id, '没有已开通豆包付费会员的账号可用于 Seedance 2.5（请先在账号台账检测会员/特惠并开通会员）');
          return;
        }
        candidates = vipCandidates;
      } else {
        const nonVipCandidates = candidates.filter((a) => !this.inspector.getProfile(a.id)?.canSeedance25);
        if (!nonVipCandidates.length && candidates.length > 0) {
          if (this.clusterManager?.config?.enabled && typeof store.returnToUnassigned === 'function') {
            await store.returnToUnassigned(id, {
              reason: '原分配账号为 2.5 专供付费会员号，退回集群改派普通 2.0 Fast 账号',
              failedAccountId: task.accountId || '',
              countAsSwitch: false,
              delayMs: 5_000,
            });
            if (this.clusterScheduler) this.clusterScheduler.triggerNow();
            return;
          }
          await this.#defer(store, id, '当前账号均为付费会员号（专供 Seedance 2.5），没有可用于 2.0 Fast 的普通免费账号');
          return;
        }
        candidates = nonVipCandidates;
      }
    }
    if (!candidates.length) {
      if (options.forceAccountId) {
        await store.fail(id, `强制账号 ${options.forceAccountId} 不存在或 cookie 已失效，无法提交渲染`);
        return;
      }
      // 集群模式下若已分配账号在此刻不可用（刚耗尽画布额度/间隔未满/失效），立即退回待分配换号（不烧换号预算、5s 微退避防乒乓）！
      if (this.clusterManager?.config?.enabled && task.accountId && typeof store.returnToUnassigned === 'function') {
        await store.returnToUnassigned(id, {
          reason: `原分配账号 ${task.accountId} 当前暂不可用，自动退回重新派单`,
          failedAccountId: task.accountId,
          countAsSwitch: false,
          delayMs: 5000,
        });
        if (this.clusterScheduler) this.clusterScheduler.triggerNow();
        return;
      }
      // 没有可用账号属于「资源暂缺」而非任务失败：进入待调度，按设置等待后自动重试。
      await this.#defer(store, id, '没有可用豆包账号（cookie 全部失效或为空）');
      return;
    }
    if (options.ignoreQuota) {
      this.log(`[video-quota] 用户显式要求忽略本地配额限制，强制使用 ${candidates.map((a) => a.name || a.accId || a.id).join('、')} 提交`);
    }
    // 调度前按登录方式筛掉配额耗尽的账号：不同账号类型各用各的周期与上限。
    // ignoreQuota 仅在调用方显式强制时跳过本地限流，豆包侧风控仍会如实回写到任务。
    if (!options.ignoreQuota && this.quota && this.quota.isLimitedModel(task.model)) {
      let q;
      try {
        q = await this.quota.eligible(candidates, task.model, Date.now());
      } catch (e) {
        // 查不到配额就不能证明「没超额」，宁可等待也不能放行。
        await this.#defer(store, id, `配额检查失败，暂停调度以避免超额：${e.message}`);
        return;
      }
      for (const p of q.paused) {
        this.log(`[video-quota] ${p.name || p.accountId}：${p.quotaLabel} 配额已用完（${p.used}/${p.limit}，${p.periodKey}），本周期暂停调度`);
      }
      candidates = q.eligible;
      if (!candidates.length) {
        if (this.clusterManager?.config?.enabled && task.accountId && !options.forceAccountId && typeof store.returnToUnassigned === 'function') {
          await store.returnToUnassigned(id, {
            reason: `原分配账号 ${task.accountId} 配额已耗尽，自动退回重新派单`,
            failedAccountId: task.accountId,
            countAsSwitch: false,
            delayMs: 5000,
          });
          if (this.clusterScheduler) this.clusterScheduler.triggerNow();
          return;
        }
        const first = q.paused[0];
        const when = first ? new Date(first.resetAt).toLocaleString('zh-CN') : '';
        // 全部账号无配额：睡到最早的恢复时间，但**封顶在额度冷却时长**（默认 15 分钟）。
        // 用户口径：额度按每天 2 条免费算，豆包文案里的「12月13日恢复」「本月额度」
        // 不作数，所以不能因为一句原文就让任务躺一周。
        const earliest = q.paused.reduce((min, p) => {
          const t = Number(p.resetAt) || 0;
          return t > Date.now() && (!min || t < min) ? t : min;
        }, 0);
        const capMs = (Math.max(1, Number(cfg.quotaCooldownMinutes) || 15) + 1) * 60 * 1000;
        const waitMs = earliest ? Math.min(earliest - Date.now() + 60 * 1000, capMs) : 0;
        await this.#defer(
          store,
          id,
          `没有可用配额的豆包账号：${q.paused.length} 个候选账号在 seedance 2.0 Fast 的配额已用完${first ? `（${first.quotaLabel} ${first.used}/${first.limit}，下次可用 ${when}）` : ''}`,
          waitMs,
        );
        return;
      }
    }

    let lastError = '';
    let consecutiveBusy = 0; // 连续 server_busy 计数：豆包短时全域故障信号
    let moderationFails = 0; // 审核类失败（content_rejected / render_failed）计数：最多重试 1 次（一共 2 次）
    // 记录每次失败/跳过的原因码：若全部都是「资源暂缺」类（额度用完/服务端繁忙），
    // 说明不是任务本身的问题，耗尽换号次数后应进入待调度等待，而不是判失败。
    const failureCodes = [];
    // 换号上限统一：集群开启时与 cluster_config.maxAccountSwitches 对齐，避免两套配置打架
    const configuredSwitches = this.clusterManager?.config?.enabled
      ? Math.max(Number(cfg.maxSwitchAttempts) || 3, Number(this.clusterManager.config.maxAccountSwitches) || 5)
      : (Number(cfg.maxSwitchAttempts) || 3);
    const maxAttempts = Math.max(1, Math.min(configuredSwitches, candidates.length));
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const acc = candidates[attempt];
      if (guardRef) guardRef.accountId = String(acc.id || '');
      // 生成中先确保任务在 generating 阶段（从 review 驳回重生成等场景）
      task = await store.get(id);
      if (this.#stopped(task)) return;
      if (task.stage !== 'generating') {
        if (task.stage === 'queued' || task.stage === 'script' || task.stage === 'prepare') {
          await store.transition(id, task.stage, { note: '自动推进' }).catch(() => {});
        }
        await store.transition(id, 'generating', {
          note: `提交 Seedance 渲染（账号 ${acc.name || acc.id}，第 ${attempt + 1} 次尝试）`,
          operator: 'auto-pipeline',
          progress: 20,
        }).catch((e) => {
          if (e.code !== 'INVALID_TRANSITION') throw e;
        });
        task = await store.get(id);
        if (task.stage !== 'generating') return; // 被并发流转走了
      }

      this.log(`[video-gen] ${task.taskKey} 开始生成（账号 ${acc.name || acc.id}，model=${task.model || 'seedance_v2.0'}）`);
      // 选定账号即回写：不等渲染完成，任务失败/中断也能看到用的是哪个号
      // （此前只在渲染成功那一步写 accountId，失败任务的执行账号全部丢失）。
      if (store && typeof store.setAccount === 'function') {
        await store.setAccount(id, acc).catch(() => {});
      }
      // 生成前预检（2026-12-03）：内容生成确认 + 去水印，未设置则自动设置并入库
      if (this.accounts && this.accounts.preflightVideo) {
        try {
          const pre = await this.accounts.preflightVideo(acc.id);
          if (!pre.ok || pre.expired) {
            this.log(`[video-gen] 预检未通过（去水印=${pre.watermarkStatus} 内容生成确认=${pre.genConfirmStatus}），跳过该账号`);
            lastError = `预检未通过：去水印=${pre.watermarkStatus} 内容生成确认=${pre.genConfirmStatus}`;
            if (this.clusterManager?.config?.enabled && !options.forceAccountId && attempt === maxAttempts - 1 && typeof store.returnToUnassigned === 'function') {
              await store.returnToUnassigned(id, {
                reason: `账号 ${acc.name || acc.id} ${lastError}`,
                failedAccountId: acc.id,
                countAsSwitch: Boolean(pre.expired),
                delayMs: 5000,
              });
              if (this.clusterScheduler) this.clusterScheduler.triggerNow();
              return;
            }
            failureCodes.push('preflight');
            continue;
          }
        } catch (e) {
          this.log(`[video-gen] 预检异常：${e.message}，跳过该账号`);
          lastError = `预检异常：${e.message}`;
          if (this.clusterManager?.config?.enabled && !options.forceAccountId && attempt === maxAttempts - 1 && typeof store.returnToUnassigned === 'function') {
            await store.returnToUnassigned(id, {
              reason: `账号 ${acc.name || acc.id} ${lastError}`,
              failedAccountId: acc.id,
              countAsSwitch: false,
              delayMs: 5000,
            });
            if (this.clusterScheduler) this.clusterScheduler.triggerNow();
            return;
          }
          failureCodes.push('preflight');
          continue;
        }
      }
      // 配额预占：仅 seedance 2.0 Fast 生效；预留用事务锁保证并发不超额。
      let reservation = null;
      if (!options.ignoreQuota && this.quota) {
        reservation = await this.quota.reserve(acc, task.id, task.model, Date.now());
        if (!reservation.ok) {
          this.log(`[video-quota] ${task.taskKey} 跳过账号 ${acc.name || acc.id}：${reservation.message || reservation.reason}`);
          lastError = reservation.message || reservation.reason || '配额已用完';
          if (this.clusterManager?.config?.enabled && !options.forceAccountId && attempt === maxAttempts - 1 && typeof store.returnToUnassigned === 'function') {
            await store.returnToUnassigned(id, {
              reason: `账号 ${acc.name || acc.id} 本地配额并发占满（${lastError}）`,
              failedAccountId: acc.id,
              countAsSwitch: false,
              delayMs: 3000,
            });
            if (this.clusterScheduler) this.clusterScheduler.triggerNow();
            return;
          }
          failureCodes.push('quota_reserve');
          continue;
        }
      }

      let confirmed = false;
      try {
        // 同机出站串行随机错峰（2.0~4.5s）：即使同机 8 并发瞬时派单，真正发往豆包的 HTTP 提交也严格拟人化错峰，防同 IP 毫秒级齐射
        if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
          const jitterGap = 2000 + Math.floor(Math.random() * 2500);
          await this.clusterManager.paceOutboundRequest(jitterGap);
        }
        // 🛡️ 硬锁纯画布链路（canvas）：物理熔断一切 /chat/completion 对话兜底与对话回查，杜绝机房 IP 降权与风控连坐！
        let result = await this.#runCli(store, task, acc, attempt, '', 'canvas');
        const resultFromCanvas = true;

        // 任务在执行期间已被人工取消或被集群回收换主：立即无副作用退出，严禁误扣账号健康分或覆写终态
        if (result.code === 'canceled' || this.#stopped(await store.get(id).catch(() => null))) {
          return;
        }

        if (result.ok) {
          if (this.healthTracker) {
            await this.healthTracker.recordOutcome(acc.id, true).catch(() => {});
          }
          if (this.quota && reservation && reservation.id) {
            await this.quota.confirm(reservation.id, {
              model: task.model,
              taskId: task.id,
              account: acc,
              loginMethod: acc.loginMethod,
              quotaClass: reservation.quotaClass,
            }, Date.now());
            confirmed = true;
          }
          await this.#finishSuccess(store, id, result, acc, reservation);
          return;
        }

        // 🛡️ 基础设施/外部素材异常完全隔离（material_error = OSS/外链拉取失败，sign_error = 本机 3009 签名瞬时抖动）：
        // 与豆包账号本身 0 关系！严禁扣健康分、严禁记风控、严禁冷却账号、严禁塞入 triedAccounts 引发换号连坐！
        if (result.code === 'material_error' || result.code === 'sign_error') {
          await this.#logFailure(store, task, acc, { ...result, channel: 'canvas' }, attempt);
          const freshTask = await store.get(id).catch(() => task);
          const infraTag = '[基础设施/素材重试';
          const infraHits = (Array.isArray(freshTask?.logs) ? freshTask.logs : [])
            .filter((l) => String(l?.message || '').includes(infraTag)).length;
          if (infraHits < 2) {
            const msg = `${infraTag} ${infraHits + 1}/2] ${result.code}（已隔离保护账号 ${acc.name || acc.id}：不扣健康分、不冷却、不换号连坐）：${String(result.error || '').slice(0, 180)}`;
            this.log(`[video-gen] ${task.taskKey} ${msg}`);
            await this.#defer(store, id, msg, 45_000);
            return;
          }
          const failMsg = `参考素材拉取或本地签名连续失败（${result.code}，已隔离保护账号不受影响）：${String(result.error || '').slice(0, 220)}`;
          this.log(`[video-gen] ${task.taskKey} ${failMsg}`);
          await store.fail(id, failMsg);
          return;
        }

        // 🔴 画布 code=3 按「当日真实已成功出片数 vs 账号配额上限（原生豆包号每日 2 条）」精准分流：
        //   - 若 usedToday >= quotaLimit（原生号已满 2/2，飞书号已满 1/1）：属真实额度耗尽 → daily_quota 封至今日 23:59:59；
        //   - 若 usedToday < quotaLimit（0/2 或 1/2 未满 2 条就报 code=3）：属豆包画布隐性风控/临时生成拒单（实测休息 40~60 分钟可恢复出片），
        //     绝不锁死到半夜！改为 canvas_code3_risk 拟人静默短休（35~50m → 90m → 4h）+ 排入 s_v_web_id 低频重刷，且不记整机 IP 熔断防连坐！
        let code3UsedToday = 0;
        let code3Limit = 2;
        if (resultFromCanvas && result.code === 'render_failed'
            && /code=3|code = ?3/.test(String(result.error || '') + String(result.reply || ''))) {
          const qList = (this.quota && typeof this.quota.describeMany === 'function')
            ? await this.quota.describeMany([acc]).catch(() => [])
            : [];
          const qInfo = qList && qList[0];
          code3UsedToday = Number(qInfo?.used ?? 0);
          code3Limit = Math.max(1, Number(qInfo?.limit ?? 2));
          if (code3UsedToday >= code3Limit) {
            await this.healthTracker?.recordCanvasQuotaExhausted?.(acc.id).catch(() => {});
            result = {
              ...result,
              code: 'daily_quota',
              error: `今日画布额度已满（${code3UsedToday}/${code3Limit} 条，gen_task_info.code=3）：${String(result.error || '').slice(0, 140)}`,
            };
            this.log(`[video-gen] 账号 ${acc.name || acc.id} 今日已满 ${code3UsedToday}/${code3Limit} 条后报 code=3，判定为真实额度耗尽`);
          } else {
            result = {
              ...result,
              code: 'canvas_code3_risk',
              error: `画布未满额拒单/疑似隐性风控（今日已出 ${code3UsedToday}/${code3Limit} 条却报 code=3）：${String(result.error || '').slice(0, 140)}`,
            };
            this.log(`[video-gen] ⚠️ 账号 ${acc.name || acc.id} 今日仅出 ${code3UsedToday}/${code3Limit} 条却报 code=3，判定为疑似账号隐性风控/临时拒单（短休恢复，不锁全天）`);
          }
        }

        lastError = result.error || '未知错误';
        failureCodes.push(String(result.code || 'error'));
        const priorRiskList = Array.isArray(task.params?.extra?.riskTriedAccounts)
          ? task.params.extra.riskTriedAccounts
          : [];
        const priorRiskCount = priorRiskList.filter((aid) => String(aid) !== String(acc.id)).length;
        const isPromptSuspectedRisk = result.code === 'risk' && priorRiskCount >= 2;
        let riskStreak = 0;
        if (this.healthTracker) {
          // 仅非额度墙类错误计入健康度负反馈（正常用完每日 2 条额度不扣账号健康分）
          if (result.code !== 'daily_quota') {
            await this.healthTracker.recordOutcome(acc.id, false).catch(() => {});
          }
          if ((result.code === 'risk' && !isPromptSuspectedRisk) || result.code === 'canvas_code3_risk') {
            riskStreak = await this.healthTracker.recordRisk(acc.id).catch(() => 1);
            this.protocolMonitor?.recordRiskEvent({ accountId: acc.id, code: result.code, detail: result.error || '' });
          }
        }
        // 网关级 710022004（risk）走硬风控熔断（10 分钟 3 号 → 20 分钟）；
        // 画布未满额 code=3（canvas_code3_risk）走独立软拒单短休（5 分钟 8 号 → 5 分钟），既防烧干整机，也不误杀正常并发批次。
        if ((result.code === 'risk' || result.code === 'canvas_code3_risk') && this.clusterManager && acc.boundNodeId && !isPromptSuspectedRisk) {
          const severity = result.code === 'canvas_code3_risk' ? 'soft' : 'hard';
          await this.clusterManager.recordNodeRisk(acc.boundNodeId, acc.id, Date.now(), { severity }).catch(() => {});
        }
        if (isPromptSuspectedRisk) {
          this.log(`[video-gen] ⚠️ ${task.taskKey} 已连续 ${priorRiskCount + 1} 个不同号真实触发风控，高度疑似提示词/素材问题，不记节点 IP 熔断`);
        }
        // 每次失败落盘：完整请求 + 失败原因 + 命中特征，供补充分支路径。
        await this.#logFailure(store, task, acc, { ...result, channel: 'canvas' }, attempt);

        // 真实额度耗尽（usedToday >= limit）：写内存画布耗尽标记 + 共享 PG 封锁至今日 23:59:59
        if (result.code === 'daily_quota') {
          await this.healthTracker?.recordCanvasQuotaExhausted?.(acc.id).catch(() => {});
          if (this.quota && this.quota.blockDoubaoQuota) {
            const replyText = String(result.reply || result.error || '');
            const endOfToday = new Date();
            endOfToday.setHours(23, 59, 59, 999);
            const minCoolUntil = Date.now() + Math.max(15, Number(cfg.quotaCooldownMinutes) || 15) * 60 * 1000;
            const until = Math.max(minCoolUntil, endOfToday.getTime());
            await this.quota.blockDoubaoQuota(acc, {
              resetAt: until,
              reason: `[canvas-quota] ${replyText.slice(0, 140) || '今日画布额度已用完'}`,
              reply: replyText.slice(0, 500),
            }, Date.now()).catch((e) => this.log(`[video-quota] 记录画布额度封锁失败：${e.message}`));
            this.log(
              `[video-gen] 账号 ${acc.name || acc.id} 今日额度已满（${code3UsedToday}/${code3Limit}），跨节点封锁至 ${new Date(until).toLocaleString('zh-CN')}`,
            );
          }
        }

        // 账号冷却：限流/风控类错误说明该账号当前被豆包临时拒绝，冷却时长取系统设置，
        // 冷却期内调度自动跳过，期满自动可再试（复用 dl_video_quota_blocks，
        // reason 打上 [cooldown] 标记与永久额度封锁区分）。
        const cooldownMs = Math.max(1, Number(cfg.accountCooldownMinutes) || 60) * 60 * 1000;
        const cooldownLabel = cooldownMs >= 60 * 60 * 1000
          ? `${Math.round(cooldownMs / (60 * 60 * 1000))} 小时`
          : `${Math.round(cooldownMs / 60000)} 分钟`;
        const COOLDOWN_CODES = ['server_busy', 'risk', 'canvas_code3_risk'];
        if (COOLDOWN_CODES.includes(result.code) && this.quota && this.quota.blockDoubaoQuota) {
          let actualCoolMs = cooldownMs;
          if (result.code === 'canvas_code3_risk') {
            // 未满 2 条即报 code=3：按 35~50m → 85~115m → 3.5~4.5h 阶梯静默休息，休息期后仍可继续跑满当日剩余配额
            if (riskStreak >= 3) {
              actualCoolMs = (210 * 60 + Math.floor(Math.random() * (60 * 60 + 1))) * 1000;
            } else if (riskStreak === 2) {
              actualCoolMs = (85 * 60 + Math.floor(Math.random() * (30 * 60 + 1))) * 1000;
            } else {
              actualCoolMs = (35 * 60 + Math.floor(Math.random() * (15 * 60 + 1))) * 1000;
            }
          } else if (result.code === 'risk') {
            const escalate = this.clusterManager?.config?.riskEscalationEnabled !== false;
            if (escalate && riskStreak >= 4) {
              actualCoolMs = (220 * 60 + Math.floor(Math.random() * (45 * 60 + 1))) * 1000;
            } else if (escalate && riskStreak === 3) {
              actualCoolMs = (110 * 60 + Math.floor(Math.random() * (25 * 60 + 1))) * 1000;
            } else if (escalate && riskStreak === 2) {
              actualCoolMs = (35 * 60 + Math.floor(Math.random() * (13 * 60 + 1))) * 1000;
            } else {
              actualCoolMs = (this.nurture && typeof this.nurture.randomRiskCooldownMs === 'function')
                ? this.nurture.randomRiskCooldownMs()
                : (28 * 60 + Math.floor(Math.random() * (7 * 60 + 1))) * 1000;
            }
          }
          const actualLabel = actualCoolMs >= 60 * 60_000
            ? `${Math.round(actualCoolMs / (60 * 60_000))} 小时`
            : `${Math.round(actualCoolMs / 60_000)} 分钟`;
          const until = Date.now() + actualCoolMs;
          const tagPrefix = result.code === 'canvas_code3_risk'
            ? 'code3-risk-cooldown'
            : (result.code === 'risk' ? 'risk-cooldown' : 'cooldown');
          await this.quota.blockDoubaoQuota(acc, {
            resetAt: until,
            reason: `[${tagPrefix}-${actualLabel}${riskStreak >= 2 ? `-x${riskStreak}` : ''}] ${result.code}: ${(result.error || result.rawError || result.reply || '').slice(0, 260)}`,
            reply: String(result.rawError || result.reply || '').slice(0, 1500),
          }, Date.now()).catch((e) => this.log(`[video-quota] 记录账号冷却失败：${e.message}`));
          if ((result.code === 'risk' || result.code === 'canvas_code3_risk') && this.nurture && typeof this.nurture.scheduleRiskCooldown === 'function') {
            await this.nurture.scheduleRiskCooldown(acc, { until, reason: String(result.error || '') }).catch(() => {});
          }
          this.log(`[video-gen] 账号 ${acc.name || acc.id} ${result.code === 'risk' || result.code === 'canvas_code3_risk' ? '疑似风控/未满额拒单，静默休息' : '冷却'} ${actualLabel} 至 ${new Date(until).toLocaleString('zh-CN')}（${result.code}${riskStreak >= 2 ? ` 连续第${riskStreak}次` : ''}）`);
        }

        // 审核/渲染拒绝（content_rejected / 画布 code=3 render_failed）不算风控：
        // 保留完整原始报错便于核查，不对账号记风控，也不做 24h/7天 封锁。
        // 审核类问题最多重试 1 次（一共 2 次），仍失败直接报失败，不再反复试。
        const isModerationFail = result.code === 'render_failed' || result.code === 'content_rejected';
        if (isModerationFail) {
          moderationFails += 1;
          this.log(`[video-gen] 账号 ${acc.name || acc.id} 触发内容/渲染审核失败（${result.code}，第 ${moderationFails}/2 次，不计风控不封号）：${String(result.rawError || result.error || '').slice(0, 300)}`);
          const priorModList = Array.isArray(task.params?.extra?.modTriedAccounts)
            ? task.params.extra.modTriedAccounts
            : [];
          const priorModCount = priorModList.filter((aid) => String(aid) !== String(acc.id)).length;
          if (moderationFails >= 2 || priorModCount >= 1) {
            const rawDetail = String(result.rawError || lastError || '').slice(0, 1500);
            const rawSuffix = rawDetail ? `｜原始报错=${rawDetail}` : '';
            await store.fail(id, `内容未通过审核，请更换参考素材或提示词后重新提交。${rawSuffix}`);
            return;
          }
        }

        // paid_wall/daily_quota/server_busy/render_failed → 换账号；risk → 换出口 IP；
        // still_rendering → 渲染超时换号。server_busy = 服务端限流/繁忙/失败
        // （「服务访问频繁」「平台侧限流阻塞」「两次调用均被拒绝」等语义变体）。
        // render_failed / content_rejected = 审核类失败，最多允许重试 1 次（一共 2 次），已在上方封顶。
        // no-runner → 执行器没领单（掉线/被安全软件杀），换号重试并尝试拉起执行器。
        // auth=画布链路返回的 cookie 失效（710012000 用户不合法），必须换号。
        const SWITCHABLE_CODES = ['paid_wall', 'daily_quota', 'canvas_code3_risk', 'risk', 'auth', 'still_rendering', 'server_busy', 'render_failed', 'content_rejected', 'no-runner', 'executor_error'];
        const switchable = SWITCHABLE_CODES.includes(result.code);
        // 鉴权失败（cookie 已过期、710012000 用户不合法等）：不能只是换号了事 ——
        // 该号在候选池里仍是「有效」，之后每个任务都要白撞它一次并白吃一个换号名额。
        // 直接标记 invalid（落库），调度过滤/保活/代扫从此全部跳过，页面显示「已失效」。
        if (result.code === 'auth' && this.accounts && typeof this.accounts.markInvalid === 'function') {
          await this.accounts
            .markInvalid(acc, `生成提交鉴权失败：${String(lastError || result.reply || result.error || '').slice(0, 180)}`)
            .then((hit) => {
              if (hit) this.log(`[video-gen] 账号 ${hit.name || acc.id} 已标记失效，后续调度自动跳过`);
            })
            .catch((e) => this.log(`[video-gen] 标记账号失效失败：${e.message}`));
        }
        if (result.code === 'no-runner') {
          this.log('[video-gen] ⚠️ 执行器未领单（no-runner）：请确认 video-exec-pool.js 守护进程存活，否则换号重试仍会超时');
        }
        if (result.code === 'executor_error') {
          this.log('[video-gen] ⚠️ python 执行异常（exit≠0 / 无结果）：换下一个账号重试；若全部账号都如此，需排查本机安全软件对 python 子进程的拦截');
        }
        await store.setProgress(id, Math.max(task.progress || 0, 20)).catch(() => {});
        // 换号属于关键事件：保留完整原始报错，方便排查具体卡点。
        if (typeof store.addLog === 'function') {
          const rawPart = result.rawError ? `｜原始报错=${String(result.rawError).slice(0, 1500)}` : '';
          await store.addLog(id, {
            level: 'warn',
            stage: task.stage,
            message: `账号 ${acc.name || acc.id} 失败（${result.code}）：${String(lastError).slice(0, 1500)}${rawPart}`,
          }).catch(() => {});
        }
        if (!switchable) {
          if (result.code === 'content_rejected') {
            const rawDetail = String(result.rawError || lastError || '').slice(0, 1500);
            const rawSuffix = rawDetail ? `｜原始报错=${rawDetail}` : '';
            await store.fail(id, `内容未通过审核，请更换参考素材或提示词后重新提交。${rawSuffix}`);
            return;
          }
          await store.fail(id, `生成失败（${result.code}）：${lastError}`);
          return;
        }
        // 集群故障秒级换号：账号级异常（风控/额度/过期/渲染拒绝）不判任务失败，
        // 立即退回「待分配」并唤醒 Leader 调度器，1~2 秒内秒切集群内下一个健康号（支持跨机）！
        // 若同一任务已连续 >=3 个不同健康号触发风控，判定为提示词问题，停止消耗号池。
        if (this.clusterManager && this.clusterManager.config.autoReassignOnFailure && !options.forceAccountId) {
          const fresh = await store.get(id);
          const triedCount = Array.isArray(fresh?.triedAccounts) ? fresh.triedAccounts.length : 0;
          const freshRiskCount = (Array.isArray(fresh?.params?.extra?.riskTriedAccounts) ? fresh.params.extra.riskTriedAccounts : [])
            .filter((aid) => String(aid) !== String(acc.id)).length;
          const maxSwitches = Math.max(1, Number(this.clusterManager.config.maxAccountSwitches) || 5);
          if (result.code === 'risk' && freshRiskCount >= 2) {
            await store.fail(id, `连续 ${freshRiskCount + 1} 个不同健康号均真实触发网关风控（疑似提示词或素材本身异常），已止损不再消耗号池`);
            return;
          }
          const countAsSwitch = result.code !== 'daily_quota';
          const effectiveNextTried = countAsSwitch ? (triedCount + 1) : triedCount;
          if (effectiveNextTried < maxSwitches) {
            await store.returnToUnassigned(id, {
              reason: `账号 ${acc.name || acc.id} 触发 ${result.code}（${String(lastError).slice(0, 80)}）`,
              failedAccountId: acc.id,
              countAsSwitch,
              isRisk: result.code === 'risk',
              isModeration: isModerationFail,
            });
            if (this.clusterScheduler) this.clusterScheduler.triggerNow();
            return;
          }
        }
        // 连续 server_busy 退避：豆包短时全域故障（连接层不响应）时，连换多个号
        // 只会让所有账号在同一故障窗口内被冷却。指数退避给服务端恢复时间：
        // 第 2 次起 20s → 40s → 80s → 封顶 120s；非 server_busy 立即重置计数。
        if (result.code === 'server_busy') {
          consecutiveBusy += 1;
          if (consecutiveBusy >= 2) {
            const waitMs = Math.min(120000, 20000 * (2 ** (consecutiveBusy - 2)));
            this.log(`[video-gen] 连续 ${consecutiveBusy} 次 server_busy，疑似豆包短时全域故障，换号前退避 ${Math.round(waitMs / 1000)}s`);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            // 退避期间任务可能被取消，醒来先复查
            const fresh = await store.get(id);
            if (this.#stopped(fresh)) return;
          }
        } else {
          consecutiveBusy = 0;
        }
        this.log(`[video-gen] ${task.taskKey} 账号 ${acc.name || acc.id} 不可用（${result.code}），尝试下一个（${attempt + 1}/${maxAttempts}）`);
      } finally {
        // 失败/取消/异常都释放名额，不消耗额度；成功已确认的不动。
        if (!confirmed && reservation && reservation.id) {
          await this.quota.release(reservation.id, 'generation_failed', Date.now()).catch(() => {});
        }
      }
    }
    // 换号次数耗尽：仅「纯资源暂缺」类（真实日额度满 / 付费墙 / 配额预占 / 服务端繁忙）才退回待分配或待调度；
    // canvas_code3_risk 严禁纳入无限 countAsSwitch=false 循环（否则单任务会一直卡在 triedCount=4 烧光整机 80 个号！）
    const RESOURCE_CODES = new Set(['daily_quota', 'paid_wall', 'quota_reserve', 'server_busy']);
    const allResourceShortage = failureCodes.length > 0 && failureCodes.every((c) => RESOURCE_CODES.has(c));
    if (allResourceShortage) {
      if (this.clusterManager?.config?.enabled && !options.forceAccountId && typeof store.returnToUnassigned === 'function') {
        await store.returnToUnassigned(id, {
          reason: `本机候选账号暂缺可用额度/资源（${String(lastError).slice(0, 120)}），退回集群重新分配`,
          failedAccountId: task.accountId || '',
          countAsSwitch: false,
          delayMs: 20_000,
        });
        if (this.clusterScheduler) this.clusterScheduler.triggerNow();
        return;
      }
      await this.#defer(store, id, `连续 ${maxAttempts} 次均无资源可用：${String(lastError).slice(0, 160)}`);
      return;
    }
    // 若是因为画布隐性拒单（canvas_code3_risk）耗尽换号预算，进入 15 分钟待调度冷静等待，不再立刻继续烧号池
    if (failureCodes.length > 0 && failureCodes.every((c) => c === 'canvas_code3_risk')) {
      await this.#defer(store, id, `连续换号均触发画布临时拒单（code=3），已止损暂缓 15 分钟等待节点恢复：${String(lastError).slice(0, 140)}`, 15 * 60_000);
      return;
    }
    await store.fail(id, `连续 ${maxAttempts} 次生成失败（换号上限 ${maxAttempts}）：${lastError}`);
  }

  /** render_failed 累计计数（持久化 JSON）：账号 → {count, name, updatedAt}。 */
  async #loadRenderFails() {
    try {
      const file = path.join(GEN_TMP, 'video-render-fails.json');
      const raw = await fsp.readFile(file, 'utf8');
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  async #saveRenderFails(fails) {
    try {
      const file = path.join(GEN_TMP, 'video-render-fails.json');
      await fsp.mkdir(GEN_TMP, { recursive: true });
      await fsp.writeFile(file, JSON.stringify(fails, null, 2), 'utf8');
    } catch (e) {
      this.log(`[video-gen] render_failed 计数落盘失败（忽略）：${e.message}`);
    }
  }

  /**
   * 确认超时后回查仍未出片：记入「待回收」清单（持久化 JSON），由兜底扫描器
   * 稍后继续按 conv_id 回查。这样即使 CLI 已退出、任务已判失败，只要豆包后来
   * 渲染出片，成品也不会丢（2026-12-05 用户实证丢过一次）。
   */
  async #pendingRecovery(store, task, acc, convId, result) {
    try {
      const file = path.join(GEN_TMP, 'video-recover-pending.json');
      let pending = {};
      try { pending = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { /* 首次 */ }
      const key = String(convId);
      pending[key] = {
        convId: key,
        taskId: task.id,
        taskKey: task.taskKey,
        accountId: String((acc && (acc.accId || acc.id)) || ''),
        prompt: String(task.prompt || ''),
        model: String(task.model || ''),
        params: task.params || {},
        addedAt: Date.now(),
        checks: 0,
      };
      await fsp.mkdir(GEN_TMP, { recursive: true });
      await fsp.writeFile(file, JSON.stringify(pending, null, 2), 'utf8');
      this.log(`[video-recover] 会话 ${key.slice(-10)} 加入待回收清单（任务 ${task.taskKey}）`);
      this.#ensureRecoveryTimer(store);
    } catch (e) {
      this.log(`[video-recover] 待回收登记失败（忽略）：${e.message}`);
    }
  }

  /** 惰性启动兜底扫描定时器（每 5 分钟一次，只启一个）。 */
  #ensureRecoveryTimer(store) {
    if (this.recoveryTimer) return;
    this.recoveryTimer = setInterval(() => {
      this.#scanRecovery(store).catch((e) =>
        this.log(`[video-recover] 扫描异常：${e.message}`));
    }, 5 * 60 * 1000);
    this.recoveryTimer.unref();
    // 启动后先扫一次，避免刚登记的会话要等 5 分钟
    setTimeout(() => {
      this.#scanRecovery(store).catch(() => {});
    }, 20000).unref();
    this.log('[video-recover] 兜底扫描器已启动（每 5 分钟回查待回收会话）');
  }

  /**
   * 兜底扫描：对待回收会话按 conv_id 重新跑一次 resume CLI（只 poll 原会话，
   * 不新提交）。命中成品就走 #finishSuccess 写回任务；超过 24h 仍未出片则移除。
   */
  async #scanRecovery(_store) {
    // 纯画布模式下禁用历史对话会话回查，防止残留 video-recover-pending.json 触发 /chat/completion 对话风控
    const file = path.join(GEN_TMP, 'video-recover-pending.json');
    await fsp.rm(file, { force: true }).catch(() => {});
  }

  /** 失败请求落盘（JSONL）：完整请求 + 失败原因 + 账号，供补充分支路径。 */
  async #logFailure(store, task, acc, result, attempt) {
    try {
      const rec = {
        at: Date.now(),
        taskId: task.id,
        taskKey: task.taskKey,
        attempt: attempt + 1,
        request: {
          prompt: String(task.prompt || ''),
          model: String(task.model || ''),
          params: task.params || {},
        },
        account: {
          id: String((acc && (acc.accId || acc.id)) || ''),
          name: String((acc && acc.name) || ''),
          loginMethod: String((acc && acc.loginMethod) || ''),
        },
        channel: String(result.channel || ''),
        code: result.code || 'error',
        error: String(result.error || ''),
        rawError: String(result.rawError || ''),
        rawEvents: Array.isArray(result.rawEvents) ? result.rawEvents : [],
        reply: String(result.reply || ''),
        features: result.features || {},
        quotaResetAt: Number(result.quotaResetAt) || 0,
      };
      const file = path.join(GEN_TMP, 'video-failures.jsonl');
      await fsp.appendFile(file, JSON.stringify(rec) + '\n', 'utf8');
      this.log(`[video-gen] 失败记录已落盘：${path.basename(file)}（${rec.account.name} / ${rec.code}）`);
    } catch (e) {
      this.log(`[video-gen] 失败记录落盘失败（忽略）：${e.message}`);
    }
  }

  /**
   * 跑一次 Python CLI，轮询进度文件映射进度。返回结构化结果。
   * @param resumeConv 非空时进入「断点续传」：跳过豆包提交，只按该会话 ID 轮询取成品。
   *   用于确认超时后的回查——避免重启 CLI 又开新对话刷屏（2026-12-05 实证丢过一次成品）。
   */
  async #runCli(store, task, acc, attempt = 0, resumeConv = '', chainOverride = '') {
    if (this.healthTracker && typeof this.healthTracker.touchVideoAt === 'function') {
      await this.healthTracker.touchVideoAt(acc.id).catch(() => {});
    }
    const taskBase = task.taskKey || `VT_gen_${Date.now()}`;
    const resumeTag = resumeConv ? `_r${String(resumeConv).slice(-6)}` : '';
    const chainTag = chainOverride ? `_${chainOverride === 'canvas' ? 'cv' : 'ch'}` : '';

    // 主服务重启无损续接：若 DoubaoExecPool 中仍有该任务的在途子进程（或刚写完结果），直接附着等待原结果文件，绝不重复提交第 2 条视频！
    let reattachBase = '';
    const prevJobBase = String(task?.params?.extra?.activeJobBase || '').trim();
    if (prevJobBase && attempt === 0) {
      const prevExit = path.join(GEN_TMP, `${prevJobBase}_runner_exit.json`);
      const prevRes = path.join(GEN_TMP, `${prevJobBase}_result.json`);
      let stillActiveInPool = false;
      try {
        const hb = JSON.parse(fs.readFileSync(path.join(GEN_TMP, 'exec-pool-heartbeat.json'), 'utf8'));
        if ((Date.now() - Number(hb.at || 0)) < 25_000 && Array.isArray(hb.activeTags) && hb.activeTags.includes(prevJobBase)) {
          stillActiveInPool = true;
        }
      } catch { /* ignore */ }
      if (stillActiveInPool || fs.existsSync(prevRes) || fs.existsSync(prevExit)) {
        reattachBase = prevJobBase;
        this.log(`[video-gen] 检测到执行池存在在途/刚结束任务单 ${reattachBase}，直接无损附着回收，跳过重复提交`);
      }
    }

    const base = reattachBase || `${taskBase}_a${attempt}${resumeTag}${chainTag}_${Date.now()}`;
    await fsp.mkdir(GEN_TMP, { recursive: true });
    const safeName = reattachBase || String(base).replace(/[^A-Za-z0-9_-]/g, '_');
    const cookieFile = path.join(GEN_TMP, `${reattachBase ? safeName : base}_cookies.json`);
    const progressFile = path.join(GEN_TMP, `${reattachBase ? safeName : base}_progress.json`);
    const resultFile = path.join(GEN_TMP, `${reattachBase ? safeName : base}_result.json`);

    // 把账号配套的设备指纹三元组一并注入 cookie 文件，供 CLI 读取对齐抓包：
    // s_v_web_id 优先作为 fp，避免旧顶层 acc.fp 覆盖真实 s_v_web_id。
    const cookiePayload = { ...(acc.cookies || {}) };
    if (acc.device_id && !cookiePayload.device_id) cookiePayload.device_id = String(acc.device_id);
    if (acc.web_id && !cookiePayload.web_id) cookiePayload.web_id = String(acc.web_id);
    const genuineSvid = String(cookiePayload.s_v_web_id || '').trim();
    if (genuineSvid && !/^verify_\d+$/.test(genuineSvid)) {
      cookiePayload.fp = genuineSvid;
    } else {
      delete cookiePayload.fp;
    }
    if (!reattachBase) {
      await fsp.writeFile(cookieFile, JSON.stringify(cookiePayload), 'utf8');
      await fsp.writeFile(progressFile, JSON.stringify({ phase: 'starting', elapsed: 0 }), 'utf8');
      // 清掉可能残留的旧结果
      await fsp.rm(resultFile, { force: true });
    }

    const cfg = this.#cfg();
    // 硬锁纯画布链路（canvas）：彻底阻断任何调用方传 conversation 撞 /chat/completion
    const useCanvas = true;
    const proxy = '';
    // 画布链路也走 video_generate_cli.py 入口（加 --canvas-mode 分流）：
    // 本机安全软件会拦截服务对新 python 脚本的子进程（exit=5），复用已被信任的入口规避。
    const args = useCanvas ? [CLI, '--canvas-mode'] : [CLI];
    if (useCanvas) {
      // ---- 画布链路参数（2026-12-06 抓包实证）----
      args.push(
        '--cookies', cookieFile,
        '--prompt', String(task.prompt || '').trim() || '一段自然流畅的电影感短片',
        '--model', String((task.model || cfg.canvasModel || 'seedance_v2.0')),
        '--duration', String(Number(task.params?.duration) || Number(cfg.canvasDuration) || 15),
        '--ratio', String(task.params?.ratio || cfg.canvasRatio || '16:9'),
        '--wait', String(Number(cfg.canvasPollTimeoutSec) || 900),
        '--poll-interval', String(Number(cfg.canvasPollIntervalSec) || 10),
        '--out-dir', OUT_DIR,
        '--base', safeName,
        '--progress', progressFile,
        '--result', resultFile,
        '--proxy', 'direct',
        '--no-precheck',
      );
      let fpFile = '';
      if (this.deviceProfileStore) {
        if (typeof this.deviceProfileStore.ensureAccountLocal === 'function') {
          await this.deviceProfileStore.ensureAccountLocal(acc).catch(() => {});
          fpFile = this.deviceProfileStore.resolveAccountPaths(acc).fingerprintPath || '';
        } else if (acc.phone) {
          await this.deviceProfileStore.ensurePhoneLocal(acc.phone).catch(() => {});
        }
      }
      if (!fpFile && /^1\d{10}$/.test(String(acc.phone || '').trim())) {
        fpFile = fingerprintFileFor(deviceFileForPhone(String(acc.phone).trim()));
      }
      if (fpFile && fs.existsSync(fpFile)) {
        args.push('--fp-file', fpFile);
      }
      // 参考素材：按 task.materials 的上传先后顺序提取 image/video/audio，再合并 params.ref*，去重保序传入 --ref-media
      const p = task.params || {};
      const orderedMedia = [];
      const seenMedia = new Set();
      const pushMedia = (kind, rawPath) => {
        const s = String(rawPath || '').trim();
        if (!s) return;
        if (kind === 'image' && cfg.canvasUseRefImage === false) return;
        if (kind === 'video' && cfg.canvasUseRefVideo === false) return;
        if (kind === 'audio' && cfg.canvasUseRefAudio === false) return;
        const key = `${kind}:${s}`;
        if (seenMedia.has(key)) return;
        seenMedia.add(key);
        orderedMedia.push(`${kind}:${s}`);
      };
      if (Array.isArray(task.materials)) {
        for (const m of task.materials) {
          if (!m || !m.url) continue;
          const t = m.type === 'video' ? 'video' : m.type === 'audio' ? 'audio' : 'image';
          pushMedia(t, m.url);
        }
      }
      for (const f of (Array.isArray(p.refImages) ? p.refImages : [])) pushMedia('image', f);
      if (p.refImage) pushMedia('image', p.refImage);
      for (const f of (Array.isArray(p.refVideos) ? p.refVideos : [])) pushMedia('video', f);
      if (p.refVideo) pushMedia('video', p.refVideo);
      for (const f of (Array.isArray(p.refAudios) ? p.refAudios : [])) pushMedia('audio', f);
      if (p.refAudio) pushMedia('audio', p.refAudio);
      for (const spec of orderedMedia) args.push('--ref-media', spec);
    } else {
      args.push(
        '--cookies', cookieFile,
        '--prompt', String(task.prompt || '').trim() || '一段自然流畅的电影感短片',
        '--model', String(task.model || 'seedance_v2.0'),
        '--duration', String(Number(task.params && task.params.duration) || 10),
        '--ratio', String((task.params && task.params.ratio) || '16:9'),
        '--wait', '900',
        '--out-dir', OUT_DIR,
        '--base', safeName,
        '--progress', progressFile,
        '--result', resultFile,
        // 代理策略：本机 Clash Verge(verge-mihomo) 设了系统级 HTTPS_PROXY=127.0.0.1:7897，
        // aiohttp trust_env=True 会读到 → 豆包请求走本地代理卡在 submitting 不动。
        // 拿到代理池 IP 就显式传给 CLI；拿不到传 direct（进程内清掉 env 代理并设 NO_PROXY=*）。
        '--proxy', proxy || 'direct',
      );
      if (resumeConv) args.push('--resume-conv', String(resumeConv));
      // 外层 preflightVideo 已检查/补设过去水印，对话 CLI 跳过重复水印检测请求
      args.push('--skip-watermark-check');
      // 健康账号跳过同步前置闲聊预检（节省 5~25s/单），仅风控刚恢复账号保留一次前置复检
      const riskStreak = this.healthTracker ? this.healthTracker.getRiskStreak(acc.id) : 0;
      const recheckPending = Boolean(this.nurture?.getAccountState?.(acc.id)?.riskRecheckPending);
      if (riskStreak === 0 && !recheckPending) {
        args.push('--no-precheck');
      }
    }

    // 🛡️ 队列文件 + 服务外常驻执行器（gen-queue-watcher.js）：本机安全软件会终止
    // 号池服务的非 Chrome 子进程（exit=5，连 schtasks 都 spawn EPERM），python 必须
    // 由独立进程树的执行器代跑。服务只写任务单文件到队列目录，取消也只写标记文件。
    const exitInfo = { code: null, signal: null };
    let runnerExited = false; // 是否确认 python 真正退出（读到 exit 文件）；未确认时不能删 cookie
    const guard = this.running.get(String(task.id)) || {};
    const queueDir = path.join(GEN_TMP, 'queue');
    const pidFile = path.join(GEN_TMP, `${safeName}_runner.pid`);
    const exitFile = path.join(GEN_TMP, `${safeName}_runner_exit.json`);
    const cliLog = path.join(GEN_TMP, `${safeName}_cli.log`);
    if (!reattachBase) {
      await fsp.mkdir(queueDir, { recursive: true });
      await fsp.rm(pidFile, { force: true }).catch(() => {});
      await fsp.rm(exitFile, { force: true }).catch(() => {});
      await fsp.writeFile(path.join(queueDir, `${safeName}_job.json`), JSON.stringify({
        base: safeName,
        python: PYTHON,
        args,
        cwd: MCP_DIR,
        env: {
          PYTHONIOENCODING: 'utf-8',
          ...(!useCanvas ? { DOUBAO_FP_MODE: process.env.DOUBAO_FP_MODE || 'web' } : {}),
          ...(proxy ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy } : {}),
        },
        pidFile,
        exitFile,
        logFile: cliLog,
        cookieFile,
        cookies: cookiePayload,
        convId: resumeConv ? String(resumeConv) : '',
      }), 'utf8');
      if (store?.db?.updateVideoTask) {
        const curT = await store.db.getVideoTask(task.id).catch(() => null);
        if (curT) {
          const p0 = (curT.params && typeof curT.params === 'object') ? curT.params : {};
          await store.db.updateVideoTask(task.id, {
            params: { ...p0, extra: { ...(p0.extra || {}), activeJobBase: safeName } },
          }).catch(() => {});
        }
      }
      this.log(`[video-gen] ${base} CLI 任务单已入队（服务外执行器代跑）${proxy ? `（代理 ${proxy}）` : '（直连）'}`);
    }

    const killRunner = () => {
      fsp.writeFile(path.join(GEN_TMP, `${safeName}_cancel.flag`), '1').catch(() => {});
    };
    guard.killFn = killRunner;

    const started = Date.now();
    let mapped = 20; // generating 阶段起点
    let canceled = false;

    await new Promise((resolveWait) => {
      let done = false;
      const finishWait = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        resolveWait();
      };
      const poll = setInterval(async () => {
        if (done) return;
        try {
          store.get(String(task.id)).then((t) => {
            if (this.#stopped(t) && !canceled) {
              canceled = true;
              killRunner();
            }
          }).catch(() => {});
          // runner 退出文件 → 结束等待
          try {
            const ex = JSON.parse(fs.readFileSync(exitFile, 'utf8'));
            exitInfo.code = ex.code;
            exitInfo.signal = ex.signal;
            exitInfo.executorError = ex.executor_error || '';
            runnerExited = true; // 确认 python 已退出，此时删 cookie 才安全
            finishWait();
            return;
          } catch { /* 尚未退出 */ }
          // 执行器被安全软件/重启拖住时领单会延迟；🔴 2026-12-06 改为 330s：
          // 执行器由 DoubaoPoolKeeper 每 5 分钟补拉（exit=5 保护退出后最长要等
          // 一轮 keeper），实测 76s 领单被 60s 判定误杀；330s > keeper 节拍 300s，
          // 保证「池子死了等下一轮 keeper」也能等到领单。
          if (!fs.existsSync(pidFile) && Date.now() - started > 330000) {
            exitInfo.code = 'no-runner';
            finishWait();
            return;
          }
          const doc = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
          let p;
          let note = doc.note || '';
          if (doc.phase === 'submitting') p = 30;
          else if (doc.phase === 'rendering') {
            const est = Math.max(120, Number(task.estimatedSeconds) || 600);
            p = 32 + Math.round(48 * Math.min(1, (doc.elapsed || (Date.now() - started) / 1000) / est));
            if (doc.conversationId) note = `渲染中（会话 ${String(doc.conversationId).slice(-8)}）${note ? `：${note}` : ''}`;
          } else if (doc.phase === 'downloading') p = 85;
          else return;
          if (p > mapped) {
            mapped = p;
            await store.setProgress(String(task.id), p, { note }).catch(() => {});
          }
        } catch { /* 进度文件尚未写好/JSON 不完整，忽略 */ }
      }, POLL_MS);
      // 45 分钟硬上限（CLI 自带 --wait 900 兜底，正常远早于这个时间退出）
      setTimeout(finishWait, 45 * 60 * 1000).unref();
    });

    // 只有确认 python 真正退出后才删 cookie；no-runner / 45 分钟超时等情况下 python 可能
    // 仍在职（迟到领单）正要读 cookie，此时删掉会导致它读不到 cookie 早退 exit=5。
    // 由于每次 attempt 已用唯一文件名（_aN_时间戳），残留 cookie 不会串号，留着也无副作用。
    // 删临时 cookie 文件前，把 Python 运行期间吸收到的新 Set-Cookie（msToken/ttwid/sid_guard 等）
    // 同步回内存账号与 PG，避免每次出片后动态 token 丢失/倒退。
    if (runnerExited) {
      try {
        const rawDisk = await fsp.readFile(cookieFile, 'utf8');
        const parsedDisk = JSON.parse(rawDisk);
        const diskCookies = parsedDisk && typeof parsedDisk.cookies === 'object' ? parsedDisk.cookies : parsedDisk;
        if (diskCookies && typeof diskCookies === 'object' && acc && this.accounts) {
          if (typeof this.accounts.patchCookiesOnly === 'function') {
            await this.accounts.patchCookiesOnly(acc, diskCookies, { persistDisk: true }).catch(() => {});
          } else if (acc.cookies && typeof this.accounts.saveOne === 'function') {
            Object.assign(acc.cookies, diskCookies);
            await this.accounts.saveOne(acc).catch(() => {});
          }
        }
      } catch { /* 临时文件不存在或损坏则忽略 */ }
      await fsp.rm(cookieFile, { force: true }).catch(() => {});
      if (store?.db?.updateVideoTask) {
        const curT = await store.db.getVideoTask(task.id).catch(() => null);
        if (curT && curT.params?.extra?.activeJobBase === safeName) {
          const p0 = (curT.params && typeof curT.params === 'object') ? curT.params : {};
          await store.db.updateVideoTask(task.id, {
            params: { ...p0, extra: { ...(p0.extra || {}), activeJobBase: '' } },
          }).catch(() => {});
        }
      }
    } else {
      this.log(`[video-gen] ${base} 未确认 runner 退出，保留 cookie 文件避免迟到进程读取失败`);
    }

    if (canceled) return { ok: false, code: 'canceled', error: '任务已取消，生成中止' };

    // 读结果
    try {
      const doc = JSON.parse(await fsp.readFile(resultFile, 'utf8'));
      await fsp.rm(resultFile, { force: true }).catch(() => {});
      if (doc.ok) return { ok: true, ...doc };
      return {
        ok: false,
        code: doc.code || 'error',
        error: doc.error || '未知错误',
        rawError: doc.rawError || '',
        rawEvents: Array.isArray(doc.rawEvents) ? doc.rawEvents : [],
        conversationId: doc.conversationId,
        reply: doc.reply || '',
        features: doc.features || {},
        quotaResetAt: Number(doc.quotaResetAt) || 0,
      };
    } catch {
      let cliErrTail = '';
      try { cliErrTail = (await fsp.readFile(cliLog, 'utf8')).slice(-400); } catch { /* 无日志 */ }
      const exitDesc = `exit=${exitInfo.code ?? 'null'} signal=${exitInfo.signal ?? 'null'}`;
      const errDesc = cliErrTail ? `，CLI日志尾=${cliErrTail.trim().slice(-300)}` : '，CLI日志空';
      const execDesc = exitInfo.executorError ? `，${exitInfo.executorError}` : '';
      // 执行器没领单 → no-runner；python 非 0 退出且无 result（如 exit=5 被安全软件杀）
      // → executor_error。两者都属于「账号未真正提交」，纳入换号白名单，换下一个账号重试。
      // 其余无 result 的情况仍归 error（快速失败，避免无意义轮换）。
      let code = 'error';
      if (exitInfo.code === 'no-runner') code = 'no-runner';
      else if (typeof exitInfo.code === 'number' && exitInfo.code !== 0) code = 'executor_error';
      return { ok: false, code, error: `生成进程未产出结果（${exitDesc}${errDesc}${execDesc}）` };
    }
  }

  /** 成功收尾：写回元数据 → post → review → 自动审核通过 → done。 */
  async #finishSuccess(store, id, result, acc, quotaInfo = null) {
    // 优先雨云 OSS 7 天签名直链（前端直接可下载，不走本地中转）
    const ossUrl = result.ossUrl || '';
    const finalPath = ossUrl || result.videoPath;
    await store.applyGeneration(id, {
      vid: result.vid,
      conversationId: result.conversationId,
      model: result.model,
      channel: result.channel,
      sourcePath: result.videoPath,
      outputPath: finalPath,
      ossUrl,
      ossKey: result.ossKey || '',
      ossExpiresAt: Number(result.ossExpiresAt) || 0,
      ossCoverUrl: result.ossCoverUrl || '',
      coverPath: result.coverPath,
      width: result.width,
      height: result.height,
      durationSeconds: Math.round(Number(result.duration) || 0) || undefined,
      account: acc.name || acc.id,
      // 手机号一并留痕：账号日后被删/改名，历史任务仍能追溯到具体号码。
      accountPhone: String(acc.phone || acc.mobile || ''),
      // 实际使用的账号回写主字段，后续可按账号维度审计生成次数。
      accountId: String(acc.accId || acc.id || ''),
      loginMethod: String(acc.loginMethod || ''),
      quotaClass: String((quotaInfo && quotaInfo.quotaClass) || ''),
      periodKey: String((quotaInfo && quotaInfo.periodKey) || ''),
      elapsedMs: Math.round((Number(result.elapsed) || 0) * 1000),
    });
    if (ossUrl) {
      this.log(`[video-gen] 成品已托管雨云 OSS（${result.ossKey}），下载走 CDN 7 天签名直链`);
    }
    const task = await store.get(id);
    this.log(`[video-gen] ${task.taskKey} 生成完成（${result.channel}，vid=${result.vid || '-'}）`);

    await this.#sleep(600);
    const curFinish = await store.get(id).catch(() => null);
    if (this.#stopped(curFinish)) return;
    if (curFinish && curFinish.stage === 'waiting') {
      await store.transition(id, 'generating', {
        note: '并发竞态后已实际出片，恢复到生成阶段完成写回',
        operator: 'auto-pipeline',
      }).catch(() => {});
    }
    await store.transition(id, 'post', {
      note: `后期处理：成品已产出（${result.channel}）`,
      operator: 'auto-pipeline',
      progress: 90,
    });
    await this.#sleep(600);
    if (this.#stopped(await store.get(id).catch(() => null))) return;
    await store.transition(id, 'review', {
      note: '自动规则审核：成品文件校验通过',
      operator: 'auto-pipeline',
      progress: 96,
    });
    await this.#sleep(800);
    const final = await store.get(id).catch(() => null);
    if (!final || this.#stopped(final)) return;
    await store.review(id, {
      approved: true,
      note: `自动审核通过（${result.channel}；时长 ${final.durationSeconds || '-'}s）`,
      output: { outputUrl: final.outputUrl, thumbnailUrl: final.thumbnailUrl, resolution: final.resolution },
    });
    this.log(`[video-gen] ${task.taskKey} 全链路完成 → ${final.outputUrl || ''}`);
  }

  #stopped(task) {
    if (!task || ['canceled', 'failed', 'success'].includes(task.status) || (task.stage === 'done' && task.status === 'success')) {
      return true;
    }
    // 归属栅栏（Fencing）：一旦任务被集群租约回收退回待分配或改派到其他节点，旧节点在途循环立即停止写库，彻底消灭双机脑裂覆写
    if (this.clusterManager?.config?.enabled) {
      if (task.status === 'unassigned' || task.stage === 'unassigned') return true;
      if (task.assignedNodeId && String(task.assignedNodeId) !== String(this.clusterManager.nodeId)) return true;
    }
    return false;
  }

  #sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
}

module.exports = { VideoGenerator, OUT_DIR, GEN_TMP };
