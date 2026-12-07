'use strict';

/**
 * 自动养号 & 风控冷却后自动闲聊复检调度器（纯 HTTP，不开浏览器）：
 *   1. 日常养号：在非夜间时段，每天给每个活跃原生号低频发送 1~2 条生活类闲聊（通过 chat_nurture_cli.py），
 *      保持账号自然交互活跃度，降低直接生视频触发风控的概率。
 *   2. 风控冷却自动复检：当账号因风控进入 30 分钟冷却，到期后自动发一条日常闲聊复检：
 *      - 未弹风控 → 记录复检通过，可立刻正常接单；
 *      - 仍弹 710022004 → 自动再续 30 分钟冷却，避免拿正式视频提示词硬撞。
 *
 * 配置与状态持久化到 PostgreSQL dl_settings（nurture_config / nurture_state）。
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

const CONFIG_KEY = 'nurture_config';
const STATE_KEY = 'nurture_state';

const DEFAULT_CONFIG = {
  enabled: true,
  dailyTargetPerAccount: 1,
  minIntervalHours: 10,
  quietStartHour: 0,
  quietEndHour: 7,
  maxPerRound: 3,
  cooldownMinutes: 30,
  warmupMinutes: 120, // 刚注册/新入池账号先停 2 小时冷却期才开始接单
  warmupMinChats: 2, // 2 小时内随机聊 2~4 次
  warmupMaxChats: 4,
  nurtureAfterWarmup: false, // 养好了就不再每天定时一直养（靠做视频前复检）
};

function todayKey(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000); // Asia/Shanghai
  return d.toISOString().slice(0, 10);
}

function cnHour(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000);
  return d.getUTCHours();
}

function runPythonNurture({ pythonBin, cliPath, cookiesPath, prompt = '', exclude = [], timeoutMs = 45_000 }) {
  return new Promise((resolve) => {
    const args = [cliPath, '--cookies', cookiesPath, '--timeout', '30'];
    if (prompt) args.push('--prompt', prompt);
    if (Array.isArray(exclude) && exclude.length) {
      args.push('--exclude', exclude.slice(-30).join('||'));
    }
    execFile(
      pythonBin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      },
      (err, stdout, stderr) => {
        const text = String(stdout || '').trim();
        const lines = text.split(/\r?\n/).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const parsed = JSON.parse(lines[i]);
            if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
              return resolve(parsed);
            }
          } catch { /* 继续往上找 */ }
        }
        resolve({
          ok: false,
          risk: false,
          question: prompt,
          reply: '',
          error: (err && err.message) || String(stderr || '').trim().slice(0, 200) || '养号脚本无有效输出',
        });
      },
    );
  });
}

class AccountNurtureService {
  constructor({
    db,
    accountStore,
    videoQuota,
    clusterManager = null,
    healthTracker = null,
    cookieDir,
    pythonBin = process.env.DOUBAO_PYTHON || 'python',
    cliPath,
    logger = () => {},
  } = {}) {
    this.db = db || null;
    this.accountStore = accountStore || null;
    this.videoQuota = videoQuota || null;
    this.clusterManager = clusterManager || null;
    this.healthTracker = healthTracker || null;
    this.cookieDir = cookieDir || '';
    this.pythonBin = pythonBin;
    this.cliPath = cliPath || '';
    this.log = typeof logger === 'function' ? logger : () => {};
    this.config = { ...DEFAULT_CONFIG };
    this.state = {}; // accountId -> { lastNurtureAt, lastNurtureOk, lastQuestion, lastReply, lastError, dayKey, dayCount, ... }
    this.riskWatch = new Map(); // accountId -> blockedUntil (用于检测冷却刚到期时自动复检)
    // 分通道独立互斥锁 + 单账号并发保护：避免冷启动大批量闲聊阻塞风控到期自动复检（risk-recheck）
    this.dailyRunning = false;
    this.warmupRunning = false;
    this.recheckRunning = false;
    this.busyAccounts = new Set();
    this.nurtureTimer = null;
    this.warmupTimer = null;
    this.recheckTimer = null;
  }

  get running() {
    return Boolean(this.dailyRunning || this.warmupRunning || this.recheckRunning);
  }

  async init() {
    if (this.db) {
      try {
        const cfg = await this.db.getSetting(CONFIG_KEY, null);
        if (cfg && typeof cfg === 'object') this.config = { ...DEFAULT_CONFIG, ...cfg };
        const { nurtureStates } = await this.db.loadAccountRuntimeStates();
        if (nurtureStates && typeof nurtureStates === 'object') this.state = { ...nurtureStates };
      } catch (e) {
        this.log(`[养号] 读取配置/状态失败：${e.message}`);
      }
    }
    // 重启后从 dl_video_quota_blocks 恢复待复检列表，避免重启丢失风控复检计时
    await this.syncRiskWatchFromQuota().catch(() => {});
    return this.getStatus();
  }

  async reloadFromDb() {
    if (!this.db) return this.state;
    try {
      const { nurtureStates } = await this.db.loadAccountRuntimeStates();
      if (nurtureStates && typeof nurtureStates === 'object') this.state = { ...nurtureStates };
    } catch { /* ignore */ }
    return this.state;
  }

  async syncRiskWatchFromQuota(now = Date.now()) {
    if (!this.accountStore || !this.videoQuota) return;
    const blocks = await this.videoQuota.doubaoBlocks(now).catch(() => ({}));
    for (const acc of this.accountStore.accounts || []) {
      if (!acc || acc.invalid) continue;
      if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) continue;
      const key = String(acc.accId || acc.userId || acc.id);
      const blk = blocks[key];
      if (blk && Number(blk.blockedUntil || 0) > now && /风控|710022004|冷却/.test(String(blk.reason || ''))) {
        this.riskWatch.set(String(acc.id), Number(blk.blockedUntil));
      }
    }
  }

  async updateConfig(patch = {}) {
    const next = { ...this.config };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (Number.isFinite(Number(patch.dailyTargetPerAccount))) {
      next.dailyTargetPerAccount = Math.max(0, Math.min(5, Math.round(Number(patch.dailyTargetPerAccount))));
    }
    if (Number.isFinite(Number(patch.minIntervalHours))) {
      next.minIntervalHours = Math.max(1, Math.min(48, Number(patch.minIntervalHours)));
    }
    if (Number.isFinite(Number(patch.maxPerRound))) {
      next.maxPerRound = Math.max(1, Math.min(20, Math.round(Number(patch.maxPerRound))));
    }
    if (Number.isFinite(Number(patch.warmupMinutes))) {
      next.warmupMinutes = Math.max(0, Math.min(1440, Math.round(Number(patch.warmupMinutes))));
    }
    if (Number.isFinite(Number(patch.warmupMinChats))) {
      next.warmupMinChats = Math.max(1, Math.min(10, Math.round(Number(patch.warmupMinChats))));
    }
    if (Number.isFinite(Number(patch.warmupMaxChats))) {
      next.warmupMaxChats = Math.max(next.warmupMinChats, Math.min(12, Math.round(Number(patch.warmupMaxChats))));
    }
    if (typeof patch.nurtureAfterWarmup === 'boolean') {
      next.nurtureAfterWarmup = patch.nurtureAfterWarmup;
    }
    this.config = next;
    if (this.db) await this.db.setSetting(CONFIG_KEY, this.config).catch(() => {});
    return this.config;
  }

  /**
   * 为新注册 / 新入池账号安排 2 小时冷启动冷却期：
   *   - warmupUntil = now + warmupMinutes（默认 120 分钟）
   *   - 随机抽取 2~4 次聊天，在 2 小时内随机分配不固定时间点
   */
  async scheduleWarmupForNewAccount(acc, now = Date.now()) {
    if (!acc || !acc.id) return null;
    const warmMin = Math.max(0, Number(this.config.warmupMinutes) || 120);
    if (warmMin === 0) return null;

    const minC = Math.max(1, Number(this.config.warmupMinChats) || 2);
    const maxC = Math.max(minC, Number(this.config.warmupMaxChats) || 4);
    const target = minC + Math.floor(Math.random() * (maxC - minC + 1));
    const until = now + warmMin * 60_000;

    // 在 [now + 90s, until - 5min] 之间随机生成 target 个递增时间戳（不固定间隔）
    const spanStart = now + 90_000;
    const spanEnd = Math.max(spanStart + 60_000, until - 5 * 60_000);
    const schedule = [];
    for (let i = 0; i < target; i += 1) {
      schedule.push(spanStart + Math.floor(Math.random() * (spanEnd - spanStart)));
    }
    schedule.sort((a, b) => a - b);

    const prev = this.state[acc.id] || {};
    this.state[acc.id] = {
      ...prev,
      warmedUp: false,
      warmupStartedAt: now,
      warmupUntil: until,
      warmupTarget: target,
      warmupChatsDone: 0,
      warmupSchedule: schedule,
    };
    await this.#saveAccountState(acc.id, this.state[acc.id]);
    this.log(
      `[新号冷启动] ${acc.name || acc.id} 已进入 ${warmMin} 分钟冷却期，计划随机闲聊 ${target} 次（解禁时间 ${new Date(until).toLocaleTimeString('zh-CN')}）`,
    );
    return this.state[acc.id];
  }

  /** 读取单号冷启动状态；若已满足「聊满且停满 2 小时」自动标记为 warmedUp=true。 */
  getWarmupInfo(acc, now = Date.now()) {
    if (!acc || !acc.id) return { warmingUp: false, warmedUp: true };
    const st = this.state[acc.id];
    // 存量老号或无冷启动记录的号默认视为已养好
    if (!st || st.warmedUp || !st.warmupUntil) {
      return { warmingUp: false, warmedUp: true, chatsDone: st?.warmupChatsDone || 0, chatsTarget: st?.warmupTarget || 0, warmupUntil: 0, remainingMin: 0 };
    }
    const target = Number(st.warmupTarget || 0);
    const done = Number(st.warmupChatsDone || 0);
    const until = Number(st.warmupUntil || 0);
    if (now >= until && done >= target) {
      st.warmedUp = true;
      this.#saveAccountState(acc.id, st).catch(() => {});
      return { warmingUp: false, warmedUp: true, chatsDone: done, chatsTarget: target, warmupUntil: until, remainingMin: 0 };
    }
    const remainingMin = Math.max(0, Math.ceil((until - now) / 60_000));
    return {
      warmingUp: true,
      warmedUp: false,
      chatsDone: done,
      chatsTarget: target,
      warmupUntil: until,
      remainingMin,
    };
  }

  isWarmingUp(acc, now = Date.now()) {
    return this.getWarmupInfo(acc, now).warmingUp;
  }

  async #saveAccountState(accId, stateObj) {
    if (this.db && accId) {
      await this.db.upsertAccountRuntimeField(accId, 'nurture', stateObj || {}).catch(() => {});
    }
  }

  getAccountState(accountId) {
    return this.state[String(accountId || '')] || null;
  }

  async #ensureCookieFile(acc) {
    const fname = path.basename(acc.cookieFile || `doubao_${acc.id}.json`);
    const full = path.join(this.cookieDir, fname);
    try {
      await fs.access(full);
      return full;
    } catch {
      await fs.mkdir(this.cookieDir, { recursive: true });
      await fs.writeFile(full, `${JSON.stringify(acc.cookies || {}, null, 2)}\n`, 'utf8');
      return full;
    }
  }

  /** 对单个账号发一条日常闲聊（用于日常养号或风控冷却后自动复检）。 */
  async nurtureAccount(acc, { reason = 'daily', prompt = '' } = {}) {
    if (!acc || !acc.cookies || !acc.cookies.sessionid) {
      return { id: acc?.id || '', ok: false, risk: false, error: '账号缺少 sessionid' };
    }
    if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) {
      return {
        id: acc.id,
        name: acc.name || acc.id,
        ok: false,
        risk: false,
        skipped: true,
        error: `账号已绑定至节点「${acc.boundNodeName || acc.boundNodeId}」，禁止本机直连养号`,
      };
    }
    const aid = String(acc.id);
    if (this.busyAccounts.has(aid)) {
      return { id: acc.id, name: acc.name || acc.id, ok: false, risk: false, skipped: true, error: '该账号正在执行养号/复检' };
    }
    this.busyAccounts.add(aid);
    try {
      if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
        await this.clusterManager.paceOutboundRequest(1500);
      }
      const ckPath = await this.#ensureCookieFile(acc);
      const prev = this.state[acc.id] || {};
      const prevRecent = Array.isArray(prev.recentQuestions) ? prev.recentQuestions : [];
      const res = await runPythonNurture({
        pythonBin: this.pythonBin,
        cliPath: this.cliPath,
        cookiesPath: ckPath,
        prompt,
        exclude: prevRecent,
      });

      const now = Date.now();
      const today = todayKey(now);
      const prevCount = prev.dayKey === today ? Number(prev.dayCount || 0) : 0;
      const recentQuestions = res.question
        ? [...prevRecent.filter((q) => q !== res.question), res.question].slice(-30)
        : prevRecent;

      const prevLogs = Array.isArray(prev.recentLogs) ? prev.recentLogs : [];
      const compactLog = {
        at: now,
        ok: Boolean(res.ok),
        risk: Boolean(res.risk),
        reason,
        q: String(res.question || '').slice(0, 30),
        err: String(res.error || '').slice(0, 40),
      };
      const recentLogs = [...prevLogs, compactLog].slice(-5); // 定长环形缓冲：单号最多 5 条（<1KB）

      const next = {
        ...prev,
        lastNurtureAt: now,
        lastNurtureOk: Boolean(res.ok),
        lastReason: reason,
        lastQuestion: String(res.question || '').slice(0, 40),
        lastReply: String(res.reply || '').slice(0, 50),
        lastError: String(res.error || '').slice(0, 60),
        recentQuestions,
        recentLogs,
        dayKey: today,
        dayCount: res.ok ? prevCount + 1 : prevCount,
      };
      if (reason === 'warmup' || (prev.warmupUntil && !prev.warmedUp)) {
        const doneCount = Number(prev.warmupChatsDone || 0) + (res.ok ? 1 : 0);
        next.warmupChatsDone = doneCount;
        if (now >= Number(prev.warmupUntil || 0) && doneCount >= Number(prev.warmupTarget || 0)) {
          next.warmedUp = true;
          this.log(`[新号冷启动] ${acc.name || acc.id} 已完成 ${doneCount} 次闲聊且满 2 小时冷却，正式开放接单`);
        }
      }
      if (reason === 'risk-recheck') {
        next.lastRiskRecheckAt = now;
        next.lastRiskRecheckOk = Boolean(res.ok && !res.risk);
        if (res.ok && !res.risk) {
          next.riskRecheckPending = false;
          next.riskCooldownUntil = 0;
        }
      }
      this.state[acc.id] = next;
      await this.#saveAccountState(acc.id, next);

      // 若闲聊触发风控（710022004/710022002），自动续冷随机 28~35 分钟并计入健康度
      if (res.risk && this.healthTracker) {
        await this.healthTracker.recordRisk(acc.id, now).catch(() => {});
      }
      if (res.risk) {
        const coolMs = this.randomRiskCooldownMs();
        const coolMin = Math.round(coolMs / 60000);
        const until = now + coolMs;
        next.riskRecheckPending = true;
        next.riskCooldownUntil = until;
        this.state[acc.id] = next;
        await this.#saveAccountState(acc.id, next);
        if (this.videoQuota && typeof this.videoQuota.blockDoubaoQuota === 'function') {
          await this.videoQuota.blockDoubaoQuota(acc, {
            reason: `${reason === 'risk-recheck' ? '风控冷却复检仍受限' : '日常养号触发风控'}，静默冷却 ${coolMin} 分钟`,
            resetAt: until,
          }, now).catch(() => {});
        }
        this.riskWatch.set(String(acc.id), until);
        this.log(`[养号] ${acc.name || acc.id}（${reason}）命中风控，已静默冷却 ${coolMin} 分钟（至 ${new Date(until).toLocaleString('zh-CN')}）`);
      } else if (res.ok) {
        this.log(`[养号] ${acc.name || acc.id}（${reason}）成功${reason === 'risk-recheck' ? '（风控解除，恢复接单）' : ''}：问「${res.question}」→ 复「${(res.reply || '').slice(0, 30)}」`);
      } else {
        this.log(`[养号] ${acc.name || acc.id}（${reason}）失败：${res.error}`);
      }

      return { id: acc.id, name: acc.name || acc.id, ...res, state: next };
    } finally {
      this.busyAccounts.delete(aid);
    }
  }

  /** 手动或定时批量养号。 */
  async runDailyRound({ force = false, limit = 0 } = {}) {
    if (this.dailyRunning || !this.accountStore) return { skipped: true, reason: 'busy', results: [] };
    if (!force && this.clusterManager && !this.clusterManager.isEnabled()) {
      return { skipped: true, reason: 'node_disabled', results: [] };
    }
    const now = Date.now();
    if (!force) {
      if (!this.config.enabled) return { skipped: true, reason: 'disabled', results: [] };
      if (!this.config.nurtureAfterWarmup) {
        return { skipped: true, reason: 'post_warmup_disabled', results: [] };
      }
      const h = cnHour(now);
      if (h >= this.config.quietStartHour && h < this.config.quietEndHour) {
        return { skipped: true, reason: 'quiet_hours', results: [] };
      }
    }

    this.dailyRunning = true;
    try {
      const today = todayKey(now);
      const minGapMs = Math.max(1, Number(this.config.minIntervalHours) || 10) * 3600 * 1000;
      const target = Math.max(1, Number(this.config.dailyTargetPerAccount) || 1);
      const cap = limit > 0 ? limit : (force ? 10 : this.config.maxPerRound);

      // 避开当前处于风控/额度封锁、冷启动、以及「今日额度已接满（静止养号至 0 点刷新）」的账号
      // 0 点刷新后仍有剩余额度（尚未接满/未接到单子）的账号才参与日常养号
      const blocks = this.videoQuota ? await this.videoQuota.doubaoBlocks(now).catch(() => ({})) : {};
      const allOwn = (this.accountStore.accounts || []).filter((a) => (
        a && !a.invalid && a.cookies?.sessionid
        && (!this.clusterManager || this.clusterManager.isAccountOwnedBySelf(a))
      ));
      const quotaMap = new Map();
      if (this.videoQuota && typeof this.videoQuota.describeMany === 'function' && allOwn.length) {
        const qList = await this.videoQuota.describeMany(allOwn, now).catch(() => []);
        qList.forEach((d) => { if (d && d.accountId) quotaMap.set(String(d.accountId), d); });
      }
      const accounts = allOwn.filter((a) => {
        const key = String(a.accId || a.userId || a.id);
        const blk = blocks[key];
        if (blk && Number(blk.blockedUntil || 0) > now) return false;
        if (!force && this.isWarmingUp(a, now)) return false;
        if (!force && this.isRiskCooldownPending(a.id, now)) return false;
        if (!force) {
          const qd = quotaMap.get(key);
          if (qd) {
            const quotaDone = qd.dedicatedTo25
              ? Boolean(qd.vip25Paused)
              : (Number(qd.used || 0) >= Number(qd.limit || 0) && Number(qd.limit || 0) > 0);
            if (quotaDone) return false; // 接满当日额度后静止养号，直到 0 点刷新
          }
        }
        if (force) return true;
        const st = this.state[a.id];
        if (!st) return true;
        const cnt = st.dayKey === today ? Number(st.dayCount || 0) : 0;
        if (cnt >= target) return false;
        if (now - Number(st.lastNurtureAt || 0) < minGapMs) return false;
        return true;
      });

      const picked = accounts.slice(0, cap);
      const results = [];
      const minDelay = Math.max(1, Number(this.clusterManager?.config?.nurtureDelayMinSec) || 5) * 1000;
      const maxDelay = Math.max(minDelay, Number(this.clusterManager?.config?.nurtureDelayMaxSec || 15) * 1000);
      for (let i = 0; i < picked.length; i += 1) {
        const acc = picked[i];
        results.push(await this.nurtureAccount(acc, { reason: force ? 'manual' : 'daily' }));
        // 拟人化串行错峰 5~15 秒
        if (i < picked.length - 1) {
          await new Promise((r) => setTimeout(r, minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1))));
        }
      }
      return {
        skipped: false,
        total: results.length,
        okCount: results.filter((r) => r.ok).length,
        riskCount: results.filter((r) => r.risk).length,
        results,
      };
    } finally {
      this.dailyRunning = false;
    }
  }

  /** 随机风控静默冷却时长：28~35 分钟。 */
  randomRiskCooldownMs() {
    return (28 * 60 + Math.floor(Math.random() * (7 * 60 + 1))) * 1000;
  }

  /** 登记账号进入风控静默冷却：期满前不接单，期满后必须先过 1 次随机闲聊养号复检才恢复接单。 */
  async scheduleRiskCooldown(acc, { until = 0, reason = '' } = {}) {
    if (!acc || !acc.id) return 0;
    const now = Date.now();
    const targetUntil = Number(until) > now ? Number(until) : (now + this.randomRiskCooldownMs());
    const prev = this.state[acc.id] || {};
    this.state[acc.id] = {
      ...prev,
      riskRecheckPending: true,
      riskCooldownUntil: targetUntil,
      lastRiskReason: String(reason || '').slice(0, 200),
    };
    this.riskWatch.set(String(acc.id), targetUntil);
    await this.#saveAccountState(acc.id, this.state[acc.id]);
    return targetUntil;
  }

  /** 是否仍处于风控静默冷却或等待复检恢复（未通过复检前不可接单）。 */
  isRiskCooldownPending(accId, now = Date.now()) {
    const st = this.state[String(accId || '')];
    if (!st) return false;
    if (st.riskRecheckPending) return true;
    return Number(st.riskCooldownUntil || 0) > now;
  }

  /** 风控冷却到期自动复检（独立通道锁，不被冷启动大批量闲聊阻塞）：到点即发一条闲聊确认是否解封。 */
  async checkExpiredRiskBlocks() {
    if (this.recheckRunning || !this.accountStore || !this.videoQuota) return;
    if (this.clusterManager && !this.clusterManager.isEnabled()) return;
    const now = Date.now();
    this.recheckRunning = true;
    try {
      const blocks = await this.videoQuota.doubaoBlocks(now).catch(() => ({}));
      // 1) 同步正在风控冷却（含服务重启后持久化的 riskRecheckPending）的本机账号
      for (const acc of this.accountStore.accounts || []) {
        if (!acc || acc.invalid) continue;
        if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) continue;
        const key = String(acc.accId || acc.userId || acc.id);
        const blk = blocks[key];
        if (blk && Number(blk.blockedUntil || 0) > now && /风控|710022004|risk-cooldown|冷却/.test(String(blk.reason || ''))) {
          this.riskWatch.set(String(acc.id), Number(blk.blockedUntil));
        }
        const st = this.state[acc.id];
        if (st && st.riskRecheckPending) {
          const until = Number(st.riskCooldownUntil || 0);
          if (!this.riskWatch.has(String(acc.id))) {
            this.riskWatch.set(String(acc.id), until);
          }
        }
      }
      // 2) 检查刚到期的风控账号 → 自动随机对话养号 1 次复检，无风控即恢复接单
      const dueIds = [];
      for (const [accId, until] of this.riskWatch.entries()) {
        if (until <= now) dueIds.push(accId);
      }
      for (let i = 0; i < dueIds.length; i += 1) {
        const accId = dueIds[i];
        this.riskWatch.delete(accId);
        const acc = (this.accountStore.accounts || []).find((a) => String(a.id) === accId);
        if (!acc || acc.invalid || !acc.cookies?.sessionid) continue;
        await this.nurtureAccount(acc, { reason: 'risk-recheck' });
        if (i < dueIds.length - 1) {
          await new Promise((r) => setTimeout(r, 2000 + Math.floor(Math.random() * 2000)));
        }
      }
    } catch (e) {
      this.log(`[养号复检] 巡检异常：${e.message}`);
    } finally {
      this.recheckRunning = false;
    }
  }

  /** 新号冷启动定时轮询：按随机时间表对冷启动中的本机账号串行发送 2~4 次闲聊（独立通道锁）。 */
  async runWarmupRound() {
    if (this.warmupRunning || !this.accountStore) return;
    if (this.clusterManager && !this.clusterManager.isEnabled()) return;
    const now = Date.now();
    const candidates = [];
    for (const acc of this.accountStore.accounts || []) {
      if (!acc || acc.invalid || !acc.cookies?.sessionid) continue;
      if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) continue;
      const info = this.getWarmupInfo(acc, now);
      if (!info.warmingUp) continue;
      const st = this.state[acc.id];
      const schedule = Array.isArray(st?.warmupSchedule) ? st.warmupSchedule : [];
      const done = Number(st?.warmupChatsDone || 0);
      const nextDue = schedule[done] || 0;
      if (done < info.chatsTarget && nextDue > 0 && now >= nextDue) {
        candidates.push(acc);
      }
    }
    if (!candidates.length) return;
    this.warmupRunning = true;
    try {
      for (let i = 0; i < candidates.length; i += 1) {
        await this.nurtureAccount(candidates[i], { reason: 'warmup' });
        if (i < candidates.length - 1) {
          await new Promise((r) => setTimeout(r, 4000 + Math.floor(Math.random() * 6000)));
        }
      }
    } finally {
      this.warmupRunning = false;
    }
  }

  start() {
    if (this.nurtureTimer) clearInterval(this.nurtureTimer);
    if (this.warmupTimer) clearInterval(this.warmupTimer);
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    // 每 2 分钟检查新号 2 小时冷启动随机时间表
    this.warmupTimer = setInterval(() => {
      this.runWarmupRound().catch((e) => this.log(`[新号冷启动] 异常：${e.message}`));
    }, 2 * 60 * 1000);
    if (typeof this.warmupTimer.unref === 'function') this.warmupTimer.unref();

    // 每 30 分钟检查一次日常养号（仅当开启 nurtureAfterWarmup 时）
    this.nurtureTimer = setInterval(() => {
      this.runDailyRound({ force: false }).catch((e) => this.log(`[养号] 定时任务异常：${e.message}`));
    }, 30 * 60 * 1000);
    if (typeof this.nurtureTimer.unref === 'function') this.nurtureTimer.unref();

    // 每 1 分钟巡检一次是否有风控冷却（随机 28~35 分钟）刚到期需要闲聊复检
    this.recheckTimer = setInterval(() => {
      this.checkExpiredRiskBlocks().catch(() => {});
    }, 60 * 1000);
    if (typeof this.recheckTimer.unref === 'function') this.recheckTimer.unref();
    this.log('[养号] 新号2h冷启动 + 风控到期自动复检调度器已启动');
  }

  getStatus() {
    const today = todayKey();
    const now = Date.now();
    const accounts = (this.accountStore?.accounts || []).filter((a) => !a.invalid);
    const nurturedToday = accounts.filter((a) => {
      const st = this.state[a.id];
      return st && st.dayKey === today && Number(st.dayCount || 0) > 0;
    }).length;
    const warmingUpCount = accounts.filter((a) => this.isWarmingUp(a, now)).length;
    return {
      config: this.config,
      running: this.running,
      today,
      nurturedToday,
      warmingUpCount,
      watchingRiskCount: this.riskWatch.size,
      totalAccounts: accounts.length,
    };
  }
}

module.exports = { AccountNurtureService, DEFAULT_CONFIG };
