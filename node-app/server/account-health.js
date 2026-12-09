'use strict';

/**
 * 账号健康度实时评分（0-100）+ 定长环形战绩统计 + 防膨胀定时清理：
 *   - 单号仅存最近 10 次视频成败标记 + 7 天风控时间戳（最多 10 个），体积恒定 < 200B。
 *   - 每天低峰自动清理 PG 过期流水（仅 Leader）及本机 3 天前临时文件（.gen / risk-debug）。
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const HEALTH_STATS_KEY = 'account_health_stats';
const SEVEN_DAYS_MS = 7 * 86_400_000;
const THREE_DAYS_MS = 3 * 86_400_000;

const PROTECTED_FILES = new Set([
  'exec-pool-heartbeat.json',
  'exec-pool.lock',
  'exec-pool-config.json',
  'run-counts.json',
  'video-recover-pending.json',
  'video-render-fails.json',
  'doubao_accounts.json',
  'feishu_sessions.json',
  'login_records.json',
]);

async function cleanOldFilesInDir(dir, maxAgeMs, { recursive = false, skipDirs = [] } = {}) {
  if (!dir || maxAgeMs <= 0) return 0;
  let deleted = 0;
  const now = Date.now();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const skipSet = new Set(skipDirs);
  for (const ent of entries) {
    if (PROTECTED_FILES.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!recursive || skipSet.has(ent.name)) continue;
      deleted += await cleanOldFilesInDir(full, maxAgeMs, { recursive: true });
      try {
        const rest = await fs.readdir(full);
        if (rest.length === 0) await fs.rmdir(full);
      } catch { /* ignore */ }
      continue;
    }
    if (!ent.isFile()) continue;
    try {
      const st = await fs.stat(full);
      if (now - st.mtimeMs > maxAgeMs) {
        await fs.unlink(full);
        deleted += 1;
      }
    } catch { /* ignore */ }
  }
  return deleted;
}

async function trimOversizedLog(filePath, maxBytes = 20 * 1024 * 1024, keepBytes = 2 * 1024 * 1024) {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= maxBytes) return false;
    const fh = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(keepBytes);
      await fh.read(buf, 0, keepBytes, st.size - keepBytes);
      await fs.writeFile(filePath, buf);
      return true;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

class AccountHealthTracker {
  constructor({ db, logger = () => {} } = {}) {
    this.db = db || null;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.stats = {}; // accId -> { outcomes: number[] (max 10), risks: number[] (max 10) }
    this.cleanupTimer = null;
    this.firstCleanupTimer = null;
    this._isNurtureEnabled = () => false;
  }

  setNurtureEnabledChecker(fn) {
    this._isNurtureEnabled = typeof fn === 'function' ? fn : () => false;
  }

  async init() {
    if (this.db) {
      try {
        const { healthStats } = await this.db.loadAccountRuntimeStates();
        if (healthStats && typeof healthStats === 'object') this.stats = { ...healthStats };
      } catch { /* ignore */ }
    }
    return this.stats;
  }

  async reloadFromDb(snapshot = null) {
    if (!this.db && !snapshot) return this.stats;
    try {
      const data = snapshot || await this.db.loadAccountRuntimeStates();
      const healthStats = data?.healthStats;
      if (healthStats && typeof healthStats === 'object') {
        if (data?.incremental) {
          Object.assign(this.stats, healthStats);
        } else {
          this.stats = { ...healthStats };
        }
      }
    } catch { /* ignore */ }
    return this.stats;
  }

  async #saveAccount(accId) {
    if (this.db && accId) {
      await this.db.upsertAccountRuntimeField(accId, 'health', this.stats[String(accId)] || {}).catch(() => {});
    }
  }

  #ensure(accId) {
    const id = String(accId || '');
    if (!id) return null;
    if (!this.stats[id] || typeof this.stats[id] !== 'object') {
      this.stats[id] = { outcomes: [], risks: [], riskStreak: 0, lastVideoAt: 0, rebindProtectUntil: 0 };
    }
    return this.stats[id];
  }

  async touchVideoAt(accId, at = Date.now()) {
    const st = this.#ensure(accId);
    if (!st) return;
    st.lastVideoAt = at;
    await this.#saveAccount(accId);
  }

  async recordOutcome(accId, ok) {
    const st = this.#ensure(accId);
    if (!st) return;
    st.outcomes = [...(st.outcomes || []), ok ? 1 : 0].slice(-10);
    st.lastVideoAt = Date.now();
    if (ok) st.riskStreak = 0; // 成功出片立刻清零连续风控计数
    await this.#saveAccount(accId);
  }

  async recordRisk(accId, at = Date.now()) {
    const st = this.#ensure(accId);
    if (!st) return 0;
    const cut = at - SEVEN_DAYS_MS;
    st.risks = [...(st.risks || []).filter((t) => Number(t) > cut), at].slice(-10);
    st.lastVideoAt = at;
    st.riskStreak = Number(st.riskStreak || 0) + 1;
    await this.#saveAccount(accId);
    return st.riskStreak;
  }

  getRiskStreak(accId) {
    return Number(this.stats[String(accId || '')]?.riskStreak || 0);
  }

  getLastVideoAt(accId) {
    return Number(this.stats[String(accId || '')]?.lastVideoAt || 0);
  }

  async setRebindProtect(accId, untilTs) {
    const st = this.#ensure(accId);
    if (!st) return;
    st.rebindProtectUntil = Number(untilTs || 0);
    await this.#saveAccount(accId);
  }

  getRebindProtectUntil(accId) {
    return Number(this.stats[String(accId || '')]?.rebindProtectUntil || 0);
  }

  #cnTodayKey(now = Date.now()) {
    return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /** 记录某账号当日画布额度已耗尽（与对话通道日额度隔离，次日 0 点自动失效）。 */
  async recordCanvasQuotaExhausted(accId, now = Date.now()) {
    const st = this.#ensure(accId);
    if (!st) return;
    const day = this.#cnTodayKey(now);
    if (st.canvasExhaustedDay === day) return;
    st.canvasExhaustedDay = day;
    await this.#saveAccount(accId);
  }

  isCanvasQuotaExhausted(accId, now = Date.now()) {
    const st = this.stats[String(accId || '')];
    return Boolean(st && st.canvasExhaustedDay === this.#cnTodayKey(now));
  }

  /**
   * 实时计算单号健康度（0-100）：
   *   - healthy (>=80) | subhealthy (50-79) | restricted (<50)
   */
  compute({ acc, nurtureState = null, doubaoBlock = null, sessionRemainingDays = null } = {}) {
    const now = Date.now();
    const reasons = [];
    if (!acc || acc.invalid || !acc.cookies?.sessionid) {
      return {
        score: 0,
        level: 'restricted',
        label: '会话失效',
        coolingUntil: 0,
        riskCount7d: 0,
        recentSuccessRate: null,
        reasons: ['登录态已失效'],
      };
    }

    let score = 100;
    const st = this.stats[String(acc.id)] || { outcomes: [], risks: [] };
    const recentRisks = (st.risks || []).filter((t) => Number(t) > now - SEVEN_DAYS_MS);

    // 1) 会话剩余天数
    if (sessionRemainingDays !== null && sessionRemainingDays < 3) {
      score -= 20;
      reasons.push(`会话临近过期(${sessionRemainingDays}天)`);
    }

    // 2) 7 天风控频次 + 当前是否处于冷却期
    const coolingUntil = doubaoBlock && Number(doubaoBlock.blockedUntil || 0) > now
      ? Number(doubaoBlock.blockedUntil)
      : 0;
    if (recentRisks.length > 0) {
      const pen = Math.min(45, recentRisks.length * 15);
      score -= pen;
      reasons.push(`近7天风控${recentRisks.length}次`);
    }
    if (coolingUntil > now) {
      score = Math.min(score, 45);
      const mins = Math.max(1, Math.ceil((coolingUntil - now) / 60_000));
      reasons.push(`冷却中(剩${mins}分)`);
    }

    // 3) 近 10 次视频出片表现
    const outcomes = Array.isArray(st.outcomes) ? st.outcomes : [];
    let recentSuccessRate = null;
    if (outcomes.length >= 2) {
      const okN = outcomes.filter((x) => x === 1).length;
      recentSuccessRate = Math.round((okN / outcomes.length) * 100);
      const failRate = 1 - okN / outcomes.length;
      if (failRate >= 0.5) {
        score -= 25;
        reasons.push(`近期成功率偏低(${recentSuccessRate}%)`);
      } else if (failRate >= 0.3) {
        score -= 10;
        reasons.push(`近期偶发失败(${recentSuccessRate}%)`);
      }
    }

    // 4) 环境完整度（去水印 / s_v_web_id）
    if (acc.watermarkStatus && acc.watermarkStatus !== 'done') {
      score -= 10;
      reasons.push('去水印未完成');
    }
    if (!acc.cookies?.s_v_web_id && !acc.cookies?.fp && !acc.cookies?.device_id) {
      score -= 10;
      reasons.push('缺少设备指纹');
    }

    // 5) 养号活跃度（仅在开启对话养号模式时考核未养号扣分；纯画布零对话模式下绝不误扣 -10 分）
    const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const nurturedToday = nurtureState && nurtureState.dayKey === today && Number(nurtureState.dayCount || 0) > 0;
    if (nurturedToday) {
      score = Math.min(100, score + 5);
    } else if (this._isNurtureEnabled && this._isNurtureEnabled()) {
      const lastAct = Math.max(
        Number(nurtureState?.lastNurtureAt || 0),
        Number(st?.lastVideoAt || 0),
        Number(acc.createdAt || 0),
      );
      if (lastAct > 0 && now - lastAct > THREE_DAYS_MS) {
        score -= 10;
        reasons.push('超过3天未养号');
      }
    }

    score = Math.max(0, Math.min(100, Math.round(score)));
    let level = 'healthy';
    let label = '健康';
    if (coolingUntil > now) {
      level = 'restricted';
      label = '冷却中';
    } else if (score < 50) {
      level = 'restricted';
      label = '受限';
    } else if (score < 80) {
      level = 'subhealthy';
      label = '亚健康';
    }

    return {
      score,
      level,
      label,
      coolingUntil,
      riskCount7d: recentRisks.length,
      recentSuccessRate,
      reasons,
    };
  }

  /** 清理已删除或长期无活动的僵尸账号健康记录，防止内存与 dl_settings 膨胀。 */
  async pruneStaleStats(now = Date.now(), activeIds = null, { allowDbDelete = false } = {}) {
    const cut = now - SEVEN_DAYS_MS;
    let pruned = 0;
    for (const [accId, st] of Object.entries(this.stats)) {
      if (activeIds && activeIds.has(accId)) continue;
      const lastAt = Number(st?.lastVideoAt || 0);
      const protectUntil = Number(st?.rebindProtectUntil || 0);
      const hasRecentRisk = Array.isArray(st?.risks) && st.risks.some((t) => Number(t) > cut);
      if (lastAt < cut && protectUntil < now && !hasRecentRisk) {
        delete this.stats[accId];
        pruned += 1;
      }
    }
    if (allowDbDelete && this.db) {
      await this.db.deleteOrphanAccountRuntimeStates().catch(() => {});
    }
    return pruned;
  }

  /** 执行一次系统资源与数据回收（本机临时/产物/大日志 + Leader/手动触发清理 PG 过期记录）。 */
  async runCleanupOnce({ forceDbClean = false } = {}) {
    const opts = this._cleanupOpts || {};
    const cm = opts.clusterManager || null;
    const isConsole = Boolean(cm && cm.isConsoleOnly);
    const cfg = cm?.config || {};
    const tempDays = Math.max(1, Number(cfg.tempFileRetentionDays ?? 3));
    const outputDays = Math.max(0, Number(cfg.outputFileRetentionDays ?? 7));
    const taskDays = Math.max(0, Number(cfg.videoTaskRetentionDays ?? 14));
    const tempMs = tempDays * 86_400_000;
    const now = Date.now();

    let localDeleted = 0;
    if (!isConsole && opts.genTmpDir) {
      localDeleted += await cleanOldFilesInDir(opts.genTmpDir, tempMs);
      localDeleted += await cleanOldFilesInDir(path.join(opts.genTmpDir, 'queue', '_done'), 86_400_000);
      localDeleted += await cleanOldFilesInDir(path.join(opts.genTmpDir, 'queue', '_dead'), 86_400_000);
      localDeleted += await cleanOldFilesInDir(path.join(opts.genTmpDir, 'queue', '_stale'), 86_400_000);
    }
    if (!isConsole && opts.riskDebugDir) {
      localDeleted += await cleanOldFilesInDir(opts.riskDebugDir, tempMs, { recursive: true });
    }
    if (opts.runtimeDir) {
      localDeleted += await cleanOldFilesInDir(path.join(opts.runtimeDir, 'snapshots'), tempMs, { recursive: true });
      await trimOversizedLog(path.join(opts.runtimeDir, 'server-out.log'));
      await trimOversizedLog(path.join(opts.runtimeDir, 'server-err.log'));
      await trimOversizedLog(path.join(opts.runtimeDir, 'server.log'));
      await trimOversizedLog(path.join(opts.runtimeDir, 'exec-pool.log'));
      await trimOversizedLog(path.join(opts.runtimeDir, 'sign-server.log'));
    }
    await trimOversizedLog(path.join(__dirname, 'slot-debug.log'));
    if (!isConsole && opts.outputDir && outputDays > 0) {
      localDeleted += await cleanOldFilesInDir(opts.outputDir, outputDays * 86_400_000, {
        recursive: true,
        skipDirs: ['.gen'],
      });
    }

    const shouldCleanDb = Boolean(this.db && (forceDbClean || !cm || cm.isLeader));
    const activeIds = typeof opts.getActiveAccountIds === 'function' ? opts.getActiveAccountIds() : null;
    const statsPruned = await this.pruneStaleStats(now, activeIds, { allowDbDelete: shouldCleanDb }).catch(() => 0);

    let dbClean = null;
    if (shouldCleanDb) {
      dbClean = await this.db.cleanupExpiredData(now, { videoTaskRetentionDays: taskDays });
    }
    this._lastCleanupAt = now;
    const dbTotal = dbClean
      ? (dbClean.commandsDeleted + dbClean.quotaLedgerDeleted + dbClean.quotaBlocksDeleted
        + dbClean.sessionsDeleted + dbClean.deviceStatesDeleted + dbClean.videoTasksDeleted + dbClean.batchTasksDeleted)
      : 0;
    if (localDeleted > 0 || statsPruned > 0 || dbTotal > 0) {
      this.log(
        `[资源清理] 本机文件 ${localDeleted} / 内存状态 ${statsPruned}`
        + (dbClean
          ? `；DB 清理任务 ${dbClean.videoTasksDeleted} / 批任务 ${dbClean.batchTasksDeleted} / 指令 ${dbClean.commandsDeleted} / 流水 ${dbClean.quotaLedgerDeleted} / 封锁 ${dbClean.quotaBlocksDeleted} / 会话 ${dbClean.sessionsDeleted}`
          : ''),
      );
    }
    return { ok: true, localDeleted, statsPruned, dbClean };
  }

  /** 启动防膨胀定期清理（支持热更新 cleanupIntervalHours / 保留天数）。 */
  startDailyCleanup(opts = {}) {
    this._cleanupOpts = opts;
    this._lastCleanupAt = this._lastCleanupAt || 0;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.firstCleanupTimer) clearTimeout(this.firstCleanupTimer);

    const checkAndRun = async () => {
      try {
        const hours = Math.max(1, Number(this._cleanupOpts?.clusterManager?.config?.cleanupIntervalHours ?? 6));
        if (Date.now() - this._lastCleanupAt >= hours * 3600 * 1000) {
          await this.runCleanupOnce();
        }
      } catch (e) {
        this.log(`[资源清理] 异常：${e.message}`);
      }
    };

    this.firstCleanupTimer = setTimeout(() => { this.runCleanupOnce().catch((e) => this.log(`[资源清理] 异常：${e.message}`)); }, 10 * 60 * 1000);
    if (typeof this.firstCleanupTimer.unref === 'function') this.firstCleanupTimer.unref();
    this.cleanupTimer = setInterval(checkAndRun, 60 * 60 * 1000);
    if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
  }
}

module.exports = { AccountHealthTracker };
