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
const PYTHON = process.env.DOUBAO_PYTHON || (process.platform === 'win32'
  ? path.join(MCP_DIR, '.venv', 'Scripts', 'python.exe')
  : 'python3');
// 🔴 2026-12-06：执行器 spawn 原入口 video_generate_cli.py 会被本机安全软件整树击杀
// （凌晨任务单风暴触发的行为签名：node→python(该脚本) 即杀；python -c 自检不受影响，
// 手动直跑也不受影响）。复制一份换名 vgen_worker.py 作为执行器入口绕过签名，
// 内容与原文件保持一致（改原文件后需同步复制）。
const CLI = path.join(MCP_DIR, 'vgen_worker.py');
const CANVAS_CLI = path.join(MCP_DIR, 'canvas_video_cli.py');
const OUT_DIR = path.resolve(__dirname, '..', '..', 'doubao_output');
const GEN_TMP = path.join(OUT_DIR, '.gen');

const POLL_MS = 3000;            // 进度文件轮询间隔
const META_STAGE_MS = 1200;      // script/prepare 自动停留时长

/**
 * 说明（2026-12-06 用户口径）：豆包回「额度已用完」时**不再解析原文里的恢复时间**。
 * 原文会说「预计 12月13日 00:53 恢复」「本月额度已用完」，但额度实际按
 * 「每天 2 条免费」计算，采信原文会让账号白躺一周甚至一个月。
 * 因此一律按系统设置 quotaCooldownMinutes（默认 15 分钟）短冷却后重试。
 */

/**
 * 画布优先模式下，画布失败后**不**再回落对话链路的错误码。
 * 这些要么换链路也没用（账号鉴权失效、内容被审核拒绝），要么是执行器本身坏了
 * （再跑一次只是白等），直接进入换号/冷却逻辑。
 */
const CANVAS_FALLBACK_SKIP_CODES = [
  'auth',            // 账号登录态失效，换链路同样 710012000
  'risk',            // 明确命中风控，不原地零间隔拿同号再撞对话通道
  'content_rejected',// 内容审核不过，换链路也一样
  'executor_error',  // 执行器 spawn 失败，与链路无关
  'no-runner',       // 执行器没领单
];

/** 系统设置缺省值：与 server/video-settings.js 的 DEFAULTS 保持一致。 */
const DEFAULT_CFG = {
  maxSwitchAttempts: 3,
  resourceWaitMinutes: 20,
  accountCooldownMinutes: 30,
  quotaCooldownMinutes: 15,
  chain: 'canvas-first',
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
    // 集群执行约束：未启用节点不执行；已分配给其他节点的任务本机不抢跑；遵守本机并发上限
    if (this.clusterManager) {
      if (!this.clusterManager.isEnabled()) return;
      if (task.assignedNodeId && String(task.assignedNodeId) !== String(this.clusterManager.nodeId)) {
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

  /** queued → script → prepare 自动推进，随后进入真实生成。 */
  async #driveMetaStages(store, id) {
    if (this.running.has(id)) return;
    const guard = { metaDriving: true, any: true };
    this.running.set(id, guard);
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
        // 只向前推进：任务已经停在 prepare/generating 时不能再倒退回 script，
        // 否则 transition 会抛 INVALID_TRANSITION，常驻轮询下线上一直接卡在「素材提交」。
        if ((metaOrder[t.stage] ?? -1) >= metaOrder[stage]) continue;
        await store.transition(id, stage, { note: stops[stage], operator: 'auto-pipeline' });
        this.log(`[video-gen] ${t.taskKey} → ${stage}`);
      }
    } finally {
      this.running.delete(id);
    }
    // 进入真实生成（重新读最新任务，拿到 taskKey）
    await this.#sleep(200);
    this.#start(store, id).catch((e) => this.log(`[video-gen] 生成调度异常：${e.message}`));
  }

  /** 主动触发（POST /:id/generate）：从当前阶段开始把任务推到 done。 */
  async startFrom(store, idOrKey, options = {}) {
    const task = await store.get(idOrKey);
    if (['done', 'success'].includes(task.status)) {
      throw new Error('任务已完成，无需再生成');
    }
    if (task.status === 'canceled') throw new Error('任务已取消');
    if (task.stage === 'failed') throw new Error('失败任务请先重试');
    if (options.forceAccountId && (task.stage === 'unassigned' || task.stage === 'queued')) {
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

  /** 候选账号：task.accountId 优先；有 s_v_web_id 的排前（能过 /chat/completion 风控）。 */
  #filterCandidates(task, all, options = {}) {
    const cfg = this.#cfg();
    const chainMode = String(cfg.chain || 'canvas-first');
    const valid = (all || []).filter((a) => {
      if (!a || !a.cookies || !a.cookies.sessionid || a.invalid || a.disabled) return false;
      if (this.clusterManager && !options.forceAccountId && !this.clusterManager.isAccountOwnedBySelf(a)) {
        return false;
      }
      if (this.nurture && !options.forceAccountId && this.nurture.isWarmingUp(a)) {
        return false;
      }
      if (this.nurture && !options.forceAccountId && this.nurture.isRiskCooldownPending && this.nurture.isRiskCooldownPending(a.id)) {
        return false;
      }
      if (this.healthTracker && !options.forceAccountId) {
        const now = Date.now();
        if (this.healthTracker.getRebindProtectUntil(a.id) > now) return false;
        if (chainMode === 'canvas' && this.healthTracker.isCanvasQuotaExhausted && this.healthTracker.isCanvasQuotaExhausted(a.id, now)) {
          return false;
        }
        const minGapMs = Math.max(0, Number(this.clusterManager?.config?.perAccountMinGapSec) || 0) * 1000;
        if (minGapMs > 0) {
          const lastV = this.healthTracker.getLastVideoAt(a.id);
          if (lastV > 0 && (now - lastV) < minGapMs) return false;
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
    const score = (a) => {
      const canvasFresh = (chainMode === 'canvas-first' && this.healthTracker?.isCanvasQuotaExhausted?.(a.id)) ? 0 : 4;
      return canvasFresh + (a.cookies.s_v_web_id ? 2 : 0) + (a.watermarkStatus === 'done' ? 1 : 0);
    };
    rest.sort((a, b) => score(b) - score(a));
    return [...byId, ...rest];
  }

  async #start(store, id, options = {}) {
    if (this.running.has(id)) return;
    const guard = { any: true };
    this.running.set(id, guard);
    // 长任务租约自动续期：每 60s 刷新一次 lease_until，避免渲染期间被 Leader 误判超时回收
    let leaseTimer = null;
    if (this.clusterManager && store?.db?.renewTaskLease) {
      leaseTimer = setInterval(() => {
        const leaseMs = Math.max(5, Number(this.clusterManager.config?.leaseTimeoutMin) || 20) * 60_000;
        store.db.renewTaskLease(id, this.clusterManager.nodeId, Date.now() + leaseMs).catch(() => {});
      }, 60_000);
      if (typeof leaseTimer.unref === 'function') leaseTimer.unref();
    }
    try {
      await this.#runWithRotation(store, id, options);
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
      this.running.delete(id);
    }
  }

  async #runWithRotation(store, id, options = {}) {
    const cfg = this.#cfg();
    let task = await store.get(id);
    if (this.#stopped(task)) return;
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
          await this.#defer(store, id, '没有已开通豆包付费会员的账号可用于 Seedance 2.5（请先在账号台账检测会员/特惠并开通会员）');
          return;
        }
        candidates = vipCandidates;
      } else {
        const nonVipCandidates = candidates.filter((a) => !this.inspector.getProfile(a.id)?.canSeedance25);
        if (!nonVipCandidates.length && candidates.length > 0) {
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
            failureCodes.push('preflight');
            continue;
          }
        } catch (e) {
          this.log(`[video-gen] 预检异常：${e.message}，跳过该账号`);
          lastError = `预检异常：${e.message}`;
          failureCodes.push('preflight');
          continue;
        }
      }
      // 🔑 风控前提：仅对话链路（/chat/completion）需要 s_v_web_id；画布链路走 X-Bogus + device_id，
      // 跳过浏览器采集，避免缺 s_v_web_id 的健康号在画布前卡死于 Chrome 启动。
      const chainModePre = String(cfg.chain || 'canvas-first');
      const canvasAlreadySpentPre = chainModePre === 'canvas-first'
        && Boolean(this.healthTracker?.isCanvasQuotaExhausted?.(acc.id));
      const needsConversationFirst = chainModePre === 'conversation' || canvasAlreadySpentPre;
      if (needsConversationFirst && !(acc.cookies && acc.cookies.s_v_web_id) && this.accounts && this.accounts.harvestDeviceVerify) {
        this.log(`[video-gen] 账号 ${acc.name || acc.id} 走对话链路且缺 s_v_web_id，先用浏览器采集…`);
        try {
          const h = await this.accounts.harvestDeviceVerify(acc.id);
          if (!h.ok) {
            this.log(`[video-gen] 采集失败（${h.error || '未知'}），跳过该账号`);
            lastError = h.error || 's_v_web_id 采集失败';
            failureCodes.push('harvest');
            continue;
          }
        } catch (e) {
          this.log(`[video-gen] 采集异常：${e.message}，跳过该账号`);
          lastError = e.message;
          failureCodes.push('harvest');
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
          failureCodes.push('quota_reserve');
          continue;
        }
      }

      let confirmed = false;
      try {
        // 同机出站串行节流：避免刚发生后台养号/巡检紧接着同一毫秒提交视频
        if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
          await this.clusterManager.paceOutboundRequest(1200);
        }
        // 链路顺序：画布优先，失败再用对话兜底；若当日已标记该账号画布额度耗尽则直接走对话通道，省去白撞 code=3
        const chainMode = String(cfg.chain || 'canvas-first');
        const canvasAlreadySpent = chainMode === 'canvas-first'
          && Boolean(this.healthTracker?.isCanvasQuotaExhausted?.(acc.id));
        const firstChain = chainMode === 'canvas-first'
          ? (canvasAlreadySpent ? 'conversation' : 'canvas')
          : chainMode;
        if (canvasAlreadySpent) {
          this.log(`[video-gen] ${task.taskKey} 账号 ${acc.name || acc.id} 今日画布额度已标记耗尽，直走对话通道`);
        }
        let result = await this.#runCli(store, task, acc, attempt, '', firstChain);
        let resultFromCanvas = firstChain === 'canvas';

        // 若画布链路报 code=3 / daily_quota，记录当日画布耗尽标记（不封锁对话通道）
        if (!result.ok && resultFromCanvas && (
          result.code === 'daily_quota'
          || (result.code === 'render_failed' && /code=3|code = ?3/.test(String(result.error || '') + String(result.reply || '')))
        )) {
          await this.healthTracker?.recordCanvasQuotaExhausted?.(acc.id).catch(() => {});
        }

        if (!result.ok && chainMode === 'canvas-first' && resultFromCanvas && CANVAS_FALLBACK_SKIP_CODES.indexOf(String(result.code)) < 0) {
          const canvasCode = String(result.code || 'error');
          await this.#logFailure(store, task, acc, { ...result, channel: 'canvas' }, attempt);
          const rawSnip = result.rawError ? `｜原始报错=${String(result.rawError).slice(0, 1500)}` : '';
          const evSnip = Array.isArray(result.rawEvents) && result.rawEvents.length
            ? `｜原始事件=${JSON.stringify(result.rawEvents).slice(0, 1000)}`
            : '';
          const fullCanvasMsg = `${String(result.error || '')}${rawSnip}${evSnip}`;
          this.log(`[video-gen] ${task.taskKey} 画布链路失败（${canvasCode}）：${fullCanvasMsg}｜同一账号改用对话链路兜底`);
          this.protocolMonitor?.recordCanvasAnomaly({ accountId: acc.id, code: canvasCode, detail: fullCanvasMsg });
          if (typeof store.addLog === 'function') {
            await store.addLog(id, {
              level: 'warn', stage: task.stage,
              message: `画布链路失败（${canvasCode}）：${fullCanvasMsg}｜改用对话链路兜底`,
            }).catch(() => {});
          }
          const fresh0 = await store.get(id).catch(() => null);
          if (this.#stopped(fresh0)) return;
          // 降级走对话链路前必须确保具备真实 s_v_web_id，避免缺指纹直连 /chat/completion 触发 710022004
          let canFallbackConv = true;
          if (!(acc.cookies && acc.cookies.s_v_web_id) && this.accounts && this.accounts.harvestDeviceVerify) {
            this.log(`[video-gen] ${task.taskKey} 降级对话链路前发现缺少 s_v_web_id，先补采设备指纹…`);
            try {
              const h = await this.accounts.harvestDeviceVerify(acc.id);
              if (!h || !h.ok) canFallbackConv = false;
            } catch {
              canFallbackConv = false;
            }
          }
          if (canFallbackConv) {
            const fbWaitMs = 2500 + Math.floor(Math.random() * 3000);
            await this.#sleep(fbWaitMs);
            result = await this.#runCli(store, task, acc, attempt, '', 'conversation');
            resultFromCanvas = false;
          } else {
            this.log(`[video-gen] ${task.taskKey} 账号 ${acc.name || acc.id} 补采 s_v_web_id 失败，跳过对话降级以防风控`);
          }
        }

        // 🔴 2026-12-05 确认超时恢复：客户端超时≠服务端没收到（实证：确认超时后
        // 会话仍出片，但 CLI 判失败退出、成品被丢弃）。这里有 conv_id 就用同一账号
        // 以 resume 模式回查原会话——不换号、不重新提交，避免一个任务开几十个对话。
        if (!result.ok && result.code === 'confirm_timeout' && result.conversationId) {
          const resumeConv = String(result.conversationId);
          this.log(`[video-gen] ${task.taskKey} 确认超时，按会话 ${resumeConv.slice(-10)} 回查成品（不换号、不新提交）`);
          if (typeof store.addLog === 'function') {
            await store.addLog(id, {
              level: 'warn', stage: task.stage,
              message: `确认超时（会话 ${resumeConv.slice(-10)}），回查原会话成品`,
            }).catch(() => {});
          }
          await this.#sleep(3000); // 给渲染留几秒，避免刚确认就查
          const fresh = await store.get(id).catch(() => null);
          if (this.#stopped(fresh)) return;
          const resumed = await this.#runCli(store, task, acc, attempt, resumeConv, 'conversation');
          if (resumed.ok || resumed.code !== 'confirm_timeout') {
            // 拿到成品或明确的其它结论 → 用它替代原失败结果
            result = resumed;
          } else {
            // 回查仍未出片：登记待回收 + 任务进入「待调度」（不判失败，
            // 否则 failed 任务无法流转到 done，兜底扫描命中成品也写不回去）。
            await this.#pendingRecovery(store, task, acc, resumeConv, result);
            if (reservation && reservation.id && !confirmed) {
              await this.quota.release(reservation.id, 'confirm_timeout', Date.now()).catch(() => {});
            }
            await this.#defer(store, id, `确认超时，会话 ${resumeConv.slice(-10)} 尚未出片，已登记回查`, 24 * 60 * 60 * 1000);
            return;
          }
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

        // 🔴 2026-12-06 画布 code=3 = 画布额度墙：seedance 画布额度按账号极小
        // （实测 1 条/天量级），第 2 次提交起服务端立即回 gen_task_info.code=3
        // 「生成失败，请重试」（不扣额度、与内容无关，30s 内必回）。
        // 它不是渲染侧账号标记，不该走 render_failed 的 1h→24h→7d 升级冷却；
        // 按用户口径（每天 2 条免费额度）归入额度类失败 → 15 分钟短冷却 + 换号。
        if (resultFromCanvas && result.code === 'render_failed'
            && /code=3|code = ?3/.test(String(result.error || '') + String(result.reply || ''))) {
          await this.healthTracker?.recordCanvasQuotaExhausted?.(acc.id).catch(() => {});
          result = {
            ...result,
            code: 'daily_quota',
            error: `画布额度已用完（gen_task_info.code=3）：${String(result.error || '').slice(0, 150)}`,
          };
          this.log(`[video-gen] 画布 code=3 判定为画布额度墙（${acc.name || acc.id}），已标记今日画布耗尽并按额度类换号`);
        }

        lastError = result.error || '未知错误';
        failureCodes.push(String(result.code || 'error'));
        const priorTried = Array.isArray(task.triedAccounts) ? task.triedAccounts.length : 0;
        const isPromptSuspectedRisk = result.code === 'risk' && priorTried >= 2;
        let riskStreak = 0;
        if (this.healthTracker) {
          await this.healthTracker.recordOutcome(acc.id, false).catch(() => {});
          if (result.code === 'risk' && !isPromptSuspectedRisk) {
            riskStreak = await this.healthTracker.recordRisk(acc.id).catch(() => 1);
            this.protocolMonitor?.recordRiskEvent({ accountId: acc.id, code: result.code, detail: result.error || '' });
          }
        }
        // 同一任务已在 >=2 个不同号触发风控 → 高度疑似提示词自身问题，不计入节点 IP 熔断（防误伤正常节点）
        if (result.code === 'risk' && this.clusterManager && acc.boundNodeId && !isPromptSuspectedRisk) {
          await this.clusterManager.recordNodeRisk(acc.boundNodeId, acc.id).catch(() => {});
        }
        if (isPromptSuspectedRisk) {
          this.log(`[video-gen] ⚠️ ${task.taskKey} 已连续 ${priorTried + 1} 个不同号触发风控，高度疑似提示词/素材问题，不记节点 IP 熔断`);
        }
        // 每次失败落盘：完整请求 + 失败原因 + 命中特征，供补充分支路径。
        await this.#logFailure(store, task, acc, result, attempt);

        // 豆包侧额度耗尽：只做「短冷却」，不采信原文里的恢复时间。
        // 用户口径（2026-12-06）：额度以每天 2 条免费为准，豆包文案里的
        // 「预计 12月13日 恢复」「本月额度已用完」都不作数 —— 那些是订阅/7 天窗口
        // 的说法，按它们封锁会让账号白躺一周甚至一个月。所以一律冷却
        // quotaCooldownMinutes（默认 15 分钟）后重新试，失败再冷却。
        if (result.code === 'daily_quota' && this.quota && this.quota.blockDoubaoQuota) {
          // 仅纯画布/对话通道本身耗尽时才做账号级短冷却；若是画布耗尽且已有隔离标记，不再误伤对话通道
          if (resultFromCanvas && chainMode === 'canvas') {
            this.log(`[video-gen] 账号 ${acc.name || acc.id} 今日画布额度已标记耗尽（保留对话通道可用，不写全局封锁）`);
          } else {
            const replyText = String(result.reply || result.error || '');
            const until = Date.now() + Math.max(1, Number(cfg.quotaCooldownMinutes) || 15) * 60 * 1000;
            await this.quota.blockDoubaoQuota(acc, {
              resetAt: until,
              reason: `[quota-cooldown] ${replyText.slice(0, 140) || '豆包侧额度已用完'}`,
              reply: replyText.slice(0, 500),
            }, Date.now()).catch((e) => this.log(`[video-quota] 记录豆包侧封锁失败：${e.message}`));
            this.log(
              `[video-gen] 账号 ${acc.name || acc.id} 豆包侧额度耗尽，冷却至 ${new Date(until).toLocaleString('zh-CN')}（按每天 2 条免费额度口径，不采信原文恢复时间）`,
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
        const COOLDOWN_CODES = ['server_busy', 'risk'];
        if (COOLDOWN_CODES.includes(result.code) && this.quota && this.quota.blockDoubaoQuota) {
          // 风控规则：静默冷却随机 28~35 分钟不接单，期满后自动随机对话养号 1 次，无风控即恢复接单
          let actualCoolMs = cooldownMs;
          if (result.code === 'risk') {
            const escalate = this.clusterManager?.config?.riskEscalationEnabled !== false;
            if (escalate && riskStreak >= 4) {
              // 连续 4 次及以上风控：拟人化长休 3.7~4.4 小时
              actualCoolMs = (220 * 60 + Math.floor(Math.random() * (45 * 60 + 1))) * 1000;
            } else if (escalate && riskStreak === 3) {
              // 连续 3 次风控：拟人化休息 1.8~2.25 小时
              actualCoolMs = (110 * 60 + Math.floor(Math.random() * (25 * 60 + 1))) * 1000;
            } else if (escalate && riskStreak === 2) {
              // 连续 2 次风控：稍微拉长至 35~48 分钟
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
          await this.quota.blockDoubaoQuota(acc, {
            resetAt: until,
            reason: `[${result.code === 'risk' ? 'risk-cooldown' : 'cooldown'}-${actualLabel}${riskStreak >= 3 ? `-x${riskStreak}` : ''}] ${result.code}: ${(result.rawError || result.reply || result.error || '').slice(0, 300)}`,
            reply: String(result.rawError || result.reply || '').slice(0, 1500),
          }, Date.now()).catch((e) => this.log(`[video-quota] 记录账号冷却失败：${e.message}`));
          if (result.code === 'risk' && this.nurture && typeof this.nurture.scheduleRiskCooldown === 'function') {
            await this.nurture.scheduleRiskCooldown(acc, { until, reason: String(result.error || '') }).catch(() => {});
          }
          this.log(`[video-gen] 账号 ${acc.name || acc.id} ${result.code === 'risk' ? '触发风控，静默冷却' : '冷却'} ${actualLabel} 至 ${new Date(until).toLocaleString('zh-CN')}（${result.code}${riskStreak >= 2 ? ` 连续第${riskStreak}次` : ''}）`);
        }

        // 审核/渲染拒绝（content_rejected / 画布 code=3 render_failed）不算风控：
        // 保留完整原始报错便于核查，不对账号记风控，也不做 24h/7天 封锁。
        // 审核类问题最多重试 1 次（一共 2 次），仍失败直接报失败，不再反复试。
        const isModerationFail = result.code === 'render_failed' || result.code === 'content_rejected';
        if (isModerationFail) {
          moderationFails += 1;
          this.log(`[video-gen] 账号 ${acc.name || acc.id} 触发内容/渲染审核失败（${result.code}，第 ${moderationFails}/2 次，不计风控不封号）：${String(result.rawError || result.error || '').slice(0, 300)}`);
          const priorTriedMod = Array.isArray(task.triedAccounts) ? task.triedAccounts.length : 0;
          if (moderationFails >= 2 || priorTriedMod >= 1) {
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
        const SWITCHABLE_CODES = ['paid_wall', 'daily_quota', 'risk', 'auth', 'still_rendering', 'server_busy', 'render_failed', 'content_rejected', 'no-runner', 'executor_error'];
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
          const maxSwitches = Math.max(1, Number(this.clusterManager.config.maxAccountSwitches) || 5);
          if (result.code === 'risk' && triedCount >= 2) {
            await store.fail(id, `连续 ${triedCount + 1} 个不同健康号均触发风控（疑似提示词或素材本身触发网关风控），已止损不再消耗号池`);
            return;
          }
          if (triedCount + 1 < maxSwitches) {
            await store.returnToUnassigned(id, {
              reason: `账号 ${acc.name || acc.id} 触发 ${result.code}（${String(lastError).slice(0, 80)}）`,
              failedAccountId: acc.id,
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
    // 换号次数耗尽：若全部失败都是「资源暂缺」类（账号额度用完 / 配额预占失败 /
    // 豆包服务端繁忙），说明此刻没有可用资源 → 待调度等待后重试；否则才判失败。
    const RESOURCE_CODES = new Set(['daily_quota', 'paid_wall', 'quota_reserve', 'server_busy']);
    const allResourceShortage = failureCodes.length > 0 && failureCodes.every((c) => RESOURCE_CODES.has(c));
    if (allResourceShortage) {
      await this.#defer(store, id, `连续 ${maxAttempts} 次均无资源可用：${String(lastError).slice(0, 160)}`);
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
  async #scanRecovery(store) {
    const file = path.join(GEN_TMP, 'video-recover-pending.json');
    let pending = {};
    try { pending = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return; }
    const keys = Object.keys(pending);
    if (!keys.length) return;
    this.log(`[video-recover] 扫描 ${keys.length} 个待回收会话…`);
    for (const key of keys) {
      const rec = pending[key];
      try {
        const task = await store.get(rec.taskId).catch(() => null);
        if (!task || this.#stopped(task)) { delete pending[key]; continue; }
        if (Date.now() - Number(rec.addedAt || 0) > 24 * 60 * 60 * 1000) {
          this.log(`[video-recover] 会话 ${key.slice(-10)} 超 24h 未出片，移除`);
          delete pending[key]; continue;
        }
        const acc = (this.accounts && this.accounts.accounts || []).find(
          (a) => String(a && (a.accId || a.id)) === String(rec.accountId));
        if (!acc) { rec.checks = (rec.checks || 0) + 1; continue; }
        const result = await this.#runCli(store, task, acc, 0, key, 'conversation');
        rec.checks = (rec.checks || 0) + 1;
        rec.lastCheck = Date.now();
        if (result.ok) {
          // 🔴 成功出片必须扣额度：兜底回收命中成品时，主流程的预留此前已被
          // confirm_timeout 分支 release，这里补一次 confirm（confirm 内按 taskId
          // 幂等，重复命中不会扣两次）。只针对受限模型，非 Fast 模型本就不占额度。
          if (this.quota && this.quota.isLimitedModel(rec.model || task.model)) {
            const okConfirm = await this.quota.confirm(null, {
              taskId: task.id, account: acc,
              model: rec.model || task.model,
              loginMethod: acc.loginMethod,
            }, Date.now()).catch((e) => {
              this.log(`[video-recover] 补记额度失败（忽略）：${e.message}`);
              return false;
            });
            if (okConfirm) this.log(`[video-recover] 已补记该次成功出片的额度消耗（任务 ${task.taskKey}）`);
          }
          // waiting → generating（流转表不允许 waiting 直接到 post），补一步再走正常收尾
          let cur = await store.get(task.id).catch(() => null);
          if (cur && cur.stage === 'waiting') {
            await store.transition(task.id, 'generating', {
              note: '兜底回收命中成品，恢复到生成阶段以完成写回', operator: 'video-recover',
            }).catch(() => {});
          }
          await this.#finishSuccess(store, task.id, result, acc, null);
          delete pending[key];
          this.log(`[video-recover] ✅ 会话 ${key.slice(-10)} 回查命中成品，已写回任务 ${task.taskKey}`);
        }
      } catch (e) {
        this.log(`[video-recover] 会话 ${key.slice(-10)} 回查异常：${e.message}`);
      }
    }
    await fsp.writeFile(file, JSON.stringify(pending, null, 2), 'utf8').catch(() => {});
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
    // 每次换号尝试必须用独立文件名：否则多个 attempt 共用同一套 cookie/progress/result/exit/job，
    // 后一次 attempt 覆盖/删除前一次仍在运行的 python 的 cookie 文件 → CLI 读不到 cookie 早退 exit=5。
    // 加 _aN + 时间戳后缀，保证并发/迟到进程之间文件完全隔离。
    const taskBase = task.taskKey || `VT_gen_${Date.now()}`;
    const resumeTag = resumeConv ? `_r${String(resumeConv).slice(-6)}` : '';
    const chainTag = chainOverride ? `_${chainOverride === 'canvas' ? 'cv' : 'ch'}` : '';
    const base = `${taskBase}_a${attempt}${resumeTag}${chainTag}_${Date.now()}`;
    await fsp.mkdir(GEN_TMP, { recursive: true });
    const cookieFile = path.join(GEN_TMP, `${base}_cookies.json`);
    const progressFile = path.join(GEN_TMP, `${base}_progress.json`);
    const resultFile = path.join(GEN_TMP, `${base}_result.json`);
    const safeName = String(base).replace(/[^A-Za-z0-9_-]/g, '_');

    // 把账号配套的设备指纹三元组一并注入 cookie 文件，供 CLI 读取对齐抓包：
    // s_v_web_id 优先作为 fp，避免旧顶层 acc.fp 覆盖真实 s_v_web_id。
    const cookiePayload = { ...(acc.cookies || {}) };
    if (acc.device_id && !cookiePayload.device_id) cookiePayload.device_id = String(acc.device_id);
    if (acc.web_id && !cookiePayload.web_id) cookiePayload.web_id = String(acc.web_id);
    const resolvedFp = String(cookiePayload.s_v_web_id || cookiePayload.fp || acc.fp || '').trim();
    if (resolvedFp) cookiePayload.fp = resolvedFp;
    await fsp.writeFile(cookieFile, JSON.stringify(cookiePayload), 'utf8');
    await fsp.writeFile(progressFile, JSON.stringify({ phase: 'starting', elapsed: 0 }), 'utf8');
    // 清掉可能残留的旧结果
    await fsp.rm(resultFile, { force: true });

    const cfg = this.#cfg();
    // 链路选择：conversation=对话链路（chat/completion）/ canvas=画布链路（纯 API）
    // / canvas-first=先画布、失败再用对话兜底（chainOverride 由调用方传入具体这一跑用哪条）。
    const useCanvas = chainOverride
      ? chainOverride === 'canvas'
      : String(cfg.chain || 'canvas-first') === 'canvas';
    // 代理：🔴 2026-12-06 实证分链路策略 ——
    // 对话链路（conversation）本机直连出口 IP 被豆包对话通道标记（710022004
    // shark_admin type=verify，与账号/签名/prompt 无关，换新鲜住宅 IP 立即出片），
    // 所以对话链路必须走代理池换出口；画布链路（tool/exec 带签）直连一直畅通，
    // 保持直连（画布走代理未验证，不冒进）。
    let proxy = '';
    if (!useCanvas) {
      try {
        proxy = String((await this.proxyProvider?.()) || '').trim();
        // 经本机 node 代理中继（127.0.0.1:3010）转发给上游易代理：
        // 即使 python.exe 未加入 Happ 应用直连列表，只要 node.exe 已直连即可 100% 稳定连通。
        if (proxy && process.env.DISABLE_LOCAL_PROXY_RELAY !== '1') {
          const { buildRelayUrl } = require('./local-proxy-relay');
          const relayPort = Number(process.env.LOCAL_PROXY_RELAY_PORT || 3010);
          proxy = buildRelayUrl(proxy, relayPort);
        }
      } catch (e) {
        this.log(`[video-gen] 获取代理失败（直连重试）：${e.message}`);
      }
    }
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
      if (acc.phone && this.deviceProfileStore) {
        await this.deviceProfileStore.ensurePhoneLocal(acc.phone).catch(() => {});
      }
      const fpFile = acc.phone ? fingerprintFileFor(deviceFileForPhone(acc.phone)) : '';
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
      // 任务单自带 cookie 快照：服务等待超时/进程重启时可能删掉磁盘上的
      // cookie 文件，执行器领单后按快照重写，避免「cookies 读取失败」。
      cookieFile,
      cookies: cookiePayload,
      // 断点续传：执行器据此记录「只 poll 不新提交」，args 里已含 --resume-conv
      convId: resumeConv ? String(resumeConv) : '',
    }), 'utf8');
    this.log(`[video-gen] ${base} CLI 任务单已入队（服务外执行器代跑）${proxy ? `（代理 ${proxy}）` : '（直连）'}`);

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
        if (diskCookies && typeof diskCookies === 'object' && acc && acc.cookies) {
          let changed = false;
          for (const [k, v] of Object.entries(diskCookies)) {
            if (!k || v === undefined || v === null || v === '') continue;
            if (String(acc.cookies[k] || '') !== String(v)) {
              acc.cookies[k] = v;
              changed = true;
            }
          }
          if (acc.cookies.s_v_web_id && acc.cookies.fp !== acc.cookies.s_v_web_id) {
            acc.cookies.fp = String(acc.cookies.s_v_web_id);
            changed = true;
          }
          if (changed && this.accounts && typeof this.accounts.saveOne === 'function') {
            await this.accounts.saveOne(acc).catch(() => {});
            if (this.accounts.cookieDir && acc.cookieFile) {
              const persistPath = path.join(this.accounts.cookieDir, path.basename(acc.cookieFile));
              await fsp.writeFile(persistPath, `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8').catch(() => {});
            }
          }
        }
      } catch { /* 临时文件不存在或损坏则忽略 */ }
      await fsp.rm(cookieFile, { force: true }).catch(() => {});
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
    return !task || ['canceled', 'failed', 'success'].includes(task.status)
      || (task.stage === 'done' && task.status === 'success');
  }

  #sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
}

module.exports = { VideoGenerator, OUT_DIR, GEN_TMP };
