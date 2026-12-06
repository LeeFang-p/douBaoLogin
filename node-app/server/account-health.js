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

async function cleanOldFilesInDir(dir, maxAgeMs) {
  let deleted = 0;
  const now = Date.now();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    // 保护心跳/锁/计数文件
    if (['exec-pool-heartbeat.json', 'exec-pool.lock', 'run-counts.json'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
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

class AccountHealthTracker {
  constructor({ db, logger = () => {} } = {}) {
    this.db = db || null;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.stats = {}; // accId -> { outcomes: number[] (max 10), risks: number[] (max 10) }
    this.cleanupTimer = null;
    this.firstCleanupTimer = null;
  }

  async init() {
    if (this.db) {
      try {
        const saved = await this.db.getSetting(HEALTH_STATS_KEY, {});
        if (saved && typeof saved === 'object') this.stats = { ...saved };
      } catch { /* ignore */ }
    }
    return this.stats;
  }

  async #save() {
    if (this.db) await this.db.setSetting(HEALTH_STATS_KEY, this.stats).catch(() => {});
  }

  #ensure(accId) {
    const id = String(accId || '');
    if (!id) return null;
    if (!this.stats[id] || typeof this.stats[id] !== 'object') {
      this.stats[id] = { outcomes: [], risks: [], riskStreak: 0, lastVideoAt: 0, rebindProtectUntil: 0 };
    }
    return this.stats[id];
  }

  async recordOutcome(accId, ok) {
    const st = this.#ensure(accId);
    if (!st) return;
    st.outcomes = [...(st.outcomes || []), ok ? 1 : 0].slice(-10);
    st.lastVideoAt = Date.now();
    if (ok) st.riskStreak = 0; // 成功出片立刻清零连续风控计数
    await this.#save();
  }

  async recordRisk(accId, at = Date.now()) {
    const st = this.#ensure(accId);
    if (!st) return 0;
    const cut = at - SEVEN_DAYS_MS;
    st.risks = [...(st.risks || []).filter((t) => Number(t) > cut), at].slice(-10);
    st.lastVideoAt = at;
    st.riskStreak = Number(st.riskStreak || 0) + 1;
    await this.#save();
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
    await this.#save();
  }

  getRebindProtectUntil(accId) {
    return Number(this.stats[String(accId || '')]?.rebindProtectUntil || 0);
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
    if (!acc.cookies?.s_v_web_id && !acc.cookies?.fp) {
      score -= 10;
      reasons.push('缺少设备指纹');
    }

    // 5) 养号活跃度
    const today = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const nurturedToday = nurtureState && nurtureState.dayKey === today && Number(nurtureState.dayCount || 0) > 0;
    if (nurturedToday) {
      score = Math.min(100, score + 5);
    } else {
      const lastAct = Math.max(Number(nurtureState?.lastNurtureAt || 0), Number(acc.createdAt || 0));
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

  /** 启动防膨胀定期清理（PG 过期流水 + 本机 3 天前临时文件）。 */
  startDailyCleanup({ clusterManager, genTmpDir, riskDebugDir } = {}) {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.firstCleanupTimer) clearTimeout(this.firstCleanupTimer);

    const run = async () => {
      try {
        let localDeleted = 0;
        if (genTmpDir) {
          localDeleted += await cleanOldFilesInDir(genTmpDir, THREE_DAYS_MS);
          localDeleted += await cleanOldFilesInDir(path.join(genTmpDir, 'queue', '_done'), 86_400_000);
          localDeleted += await cleanOldFilesInDir(path.join(genTmpDir, 'queue', '_dead'), 86_400_000);
          localDeleted += await cleanOldFilesInDir(path.join(genTmpDir, 'queue', '_stale'), 86_400_000);
        }
        if (riskDebugDir) {
          localDeleted += await cleanOldFilesInDir(riskDebugDir, THREE_DAYS_MS);
        }
        let dbClean = null;
        if (this.db && (!clusterManager || clusterManager.isLeader)) {
          dbClean = await this.db.cleanupExpiredData(Date.now());
        }
        if (localDeleted > 0 || (dbClean && (dbClean.commandsDeleted || dbClean.quotaLedgerDeleted || dbClean.quotaBlocksDeleted))) {
          this.log(
            `[资源清理] 本机清理临时文件 ${localDeleted} 个`
            + (dbClean ? `；DB 清理指令 ${dbClean.commandsDeleted} / 流水 ${dbClean.quotaLedgerDeleted} / 过期封锁 ${dbClean.quotaBlocksDeleted}` : ''),
          );
        }
      } catch (e) {
        this.log(`[资源清理] 异常：${e.message}`);
      }
    };

    this.firstCleanupTimer = setTimeout(run, 10 * 60 * 1000);
    if (typeof this.firstCleanupTimer.unref === 'function') this.firstCleanupTimer.unref();
    this.cleanupTimer = setInterval(run, 24 * 3600 * 1000);
    if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
  }
}

module.exports = { AccountHealthTracker };
