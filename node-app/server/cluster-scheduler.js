'use strict';

/**
 * 集群统一调度器（仅在 Leader 节点运行）：
 *   1. 扫描所有「待分配（unassigned）」视频任务，结合在线且已启用的节点负载、
 *      2.0 Fast / 2.5 会员分池、配额余量、风控冷却与账号健康度，原子派单到最优 (节点, 账号)。
 *   2. 租约回收：Worker 节点崩溃导致 lease_until 过期时，自动回收任务退回「待分配」改派其他节点。
 *   3. 秒级换号唤醒：支持 triggerNow()，当某账号风控/满额退单时 1~2 秒内立即重派下一个健康号。
 */

class ClusterScheduler {
  constructor({
    db,
    clusterManager,
    accountStore,
    videoTasks,
    videoQuota,
    inspector,
    healthTracker,
    nurtureService = null,
    logger = () => {},
  } = {}) {
    this.db = db;
    this.cluster = clusterManager;
    this.accounts = accountStore;
    this.videoTasks = videoTasks;
    this.quota = videoQuota;
    this.inspector = inspector;
    this.health = healthTracker;
    this.nurture = nurtureService;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.timer = null;
    this.ticking = false;
    this.pendingWake = false;
    this.rrCursor = 0;
    this.lastFailoverSweepAt = 0;
  }

  triggerNow() {
    if (!this.cluster || !this.cluster.isLeader) return;
    if (this.ticking) {
      this.pendingWake = true;
      return;
    }
    setTimeout(() => this.tick().catch(() => {}), 350);
  }

  start() {
    if (this.timer) clearInterval(this.timer);
    const loop = () => {
      const sec = Math.max(2, Number(this.cluster?.config?.dispatchIntervalSec) || 5);
      this.timer = setTimeout(async () => {
        try {
          await this.tick();
        } catch (e) {
          this.log(`[统一调度] 异常：${e.message}`);
        } finally {
          loop();
        }
      }, sec * 1000);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    };
    loop();
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async tick() {
    if (this.ticking) return;
    if (!this.cluster || !this.cluster.isLeader) return;
    if (!this.cluster.config.enabled) return;

    this.ticking = true;
    try {
      const now = Date.now();
      // 1) 租约超时回收：宕机节点的在途任务自动退回待分配
      await this.#reclaimExpiredLeases(now);

      // 1.5) 节点长离线自动迁出 & 旧节点上线自动迁回（每 30 秒巡检一次）
      let nodes = null;
      let activeTasks = null;
      if (now - this.lastFailoverSweepAt >= 30_000) {
        this.lastFailoverSweepAt = now;
        nodes = await this.cluster.listNodesEnriched();
        const activeRes = await this.db.listVideoTasks({ limit: 100, offset: 0 });
        activeTasks = activeRes.tasks || [];
        await this.#syncOfflineFailoverAndRestore(now, nodes, activeTasks);
      }

      // 2) 拉取待分配任务
      const maxRound = Math.max(1, Number(this.cluster.config.maxAssignPerRound) || 6);
      const { tasks: unassigned } = await this.db.listVideoTasks({
        status: 'unassigned',
        limit: maxRound,
        offset: 0,
      });
      if (!unassigned.length) return;

      // 3) 在线且已启用、非排空的节点容量表
      if (!nodes) nodes = await this.cluster.listNodesEnriched();
      const nodeMap = new Map();
      const slotMap = new Map();
      for (const n of nodes) {
        nodeMap.set(n.nodeId, n);
        // 跳过未启用、离线、排空中、或正处于 IP 风控熔断中的节点
        if (n.online && n.enabled && n.status !== 'draining' && !(n.circuitUntil > now)) {
          const cap = Math.max(1, Number(n.maxConcurrency || this.cluster.config.defaultMaxConcurrency || 1));
          const free = Math.max(0, cap - Number(n.runningCount || 0));
          slotMap.set(n.nodeId, { node: n, free, cap, used: Number(n.runningCount || 0) });
        }
      }
      if (!slotMap.size) return;

      // 4) 加载账号与当前封锁/在途占用情况
      const allAccounts = (this.accounts?.accounts || []).filter(
        (a) => a && !a.invalid && a.cookies?.sessionid,
      );
      if (!allAccounts.length) return;
      const blocks = this.quota ? await this.quota.doubaoBlocks(now).catch(() => ({})) : {};
      const busyAccIds = new Set();
      // 查询当前已在途（queued/running）占用的账号，保证单账号并发=1
      if (!activeTasks) {
        const activeRes = await this.db.listVideoTasks({ limit: 100, offset: 0 });
        activeTasks = activeRes.tasks || [];
      }
      for (const at of activeTasks) {
        if (['queued', 'running'].includes(at.status) && at.accountId) {
          busyAccIds.add(String(at.accountId));
        }
      }

      const leaseMs = Math.max(5, Number(this.cluster.config.leaseTimeoutMin) || 20) * 60_000;
      const maxSwitches = Math.max(1, Number(this.cluster.config.maxAccountSwitches) || 5);

      for (const task of unassigned) {
        const tried = new Set((Array.isArray(task.triedAccounts) ? task.triedAccounts : []).map(String));
        if (tried.size >= maxSwitches) {
          await this.videoTasks.fail(task.id, `已连续换号 ${tried.size} 次仍失败，请检查提示词或号池状态`).catch(() => {});
          continue;
        }

        const is25 = /2\.?5|v2\.?5/i.test(String(task.model || ''));
        const minGapMs = Math.max(0, Number(this.cluster.config.perAccountMinGapSec) || 0) * 1000;
        // 筛选绑定在「在线+已启用+未熔断+有空闲并发槽位」节点上的健康账号
        let pool = allAccounts.filter((acc) => {
          if (tried.has(String(acc.id))) return false;
          if (busyAccIds.has(String(acc.id))) return false;
          if (this.nurture && this.nurture.isWarmingUp(acc, now)) return false;
          if (this.health) {
            if (this.health.getRebindProtectUntil(acc.id) > now) return false;
            if (minGapMs > 0) {
              const lastV = this.health.getLastVideoAt(acc.id);
              if (lastV > 0 && (now - lastV) < minGapMs) return false;
            }
          }
          const bNodeId = String(acc.boundNodeId || '');
          const slot = slotMap.get(bNodeId);
          if (!slot || slot.free <= 0) return false;
          const prof = this.inspector ? this.inspector.getProfile(acc.id) : null;
          if (is25 && !prof?.canSeedance25) return false;
          if (!is25 && prof?.canSeedance25) return false;
          const blk = blocks[String(acc.accId || acc.userId || acc.id)];
          if (blk && Number(blk.blockedUntil || 0) > now) return false;
          return true;
        });

        // 2.0 Fast 走配额筛选
        if (pool.length && this.quota && this.quota.isLimitedModel(task.model)) {
          const q = await this.quota.eligible(pool, task.model, now).catch(() => ({ eligible: [] }));
          pool = q.eligible || [];
        }

        if (!pool.length) continue;

        // 按策略排序：节点空闲度 + 账号健康度
        const strategy = this.cluster.config.loadBalanceStrategy || 'least_loaded';
        const scored = pool.map((acc) => {
          const slot = slotMap.get(String(acc.boundNodeId));
          const loadRatio = slot ? slot.used / Math.max(1, slot.cap) : 1;
          const h = this.health
            ? this.health.compute({ acc, doubaoBlock: blocks[String(acc.accId || acc.userId || acc.id)] })
            : { score: 80 };
          return { acc, slot, loadRatio, healthScore: h.score };
        });

        if (strategy === 'health_first') {
          scored.sort((a, b) => (b.healthScore - a.healthScore) || (a.loadRatio - b.loadRatio));
        } else if (strategy === 'round_robin') {
          this.rrCursor = (this.rrCursor + 1) % scored.length;
          const rotated = [...scored.slice(this.rrCursor), ...scored.slice(0, this.rrCursor)];
          scored.splice(0, scored.length, ...rotated);
        } else {
          // least_loaded（默认）：优先选负载率最低的节点，其次选健康分最高的账号
          scored.sort((a, b) => (a.loadRatio - b.loadRatio) || (b.healthScore - a.healthScore));
        }

        const pick = scored[0];
        const ok = await this.db.assignVideoTaskAtomic(task.id, {
          accountId: pick.acc.id,
          assignedNodeId: pick.acc.boundNodeId,
          leaseUntil: now + leaseMs,
        });
        if (ok) {
          pick.slot.free -= 1;
          pick.slot.used += 1;
          busyAccIds.add(String(pick.acc.id));
          await this.videoTasks.addLog(task.id, {
            level: 'info',
            stage: 'queued',
            message: `统一调度分配至节点「${pick.slot.node.nodeName}」· 账号「${pick.acc.name || pick.acc.id}」（健康度 ${pick.healthScore}）`,
          }).catch(() => {});
          this.log(
            `[统一调度] ${task.taskKey} → 节点 ${pick.slot.node.nodeName} / 账号 ${pick.acc.name || pick.acc.id}（健康度 ${pick.healthScore}）`,
          );
        }
      }
    } finally {
      this.ticking = false;
      if (this.pendingWake) {
        this.pendingWake = false;
        this.triggerNow();
      }
    }
  }

  async #reclaimExpiredLeases(now) {
    const expired = await this.db.listExpiredLeaseTasks(now).catch(() => []);
    for (const row of expired) {
      await this.videoTasks.returnToUnassigned(row.id, {
        reason: `节点 ${row.assigned_node_id} 执行租约超时（疑似宕机或卡死），自动回收重分配`,
        failedAccountId: row.account_id || '',
      }).catch(() => {});
      this.log(`[统一调度] 回收超时任务 ${row.task_key}（原节点 ${row.assigned_node_id}）→ 重回待分配`);
    }
  }

  /**
   * 节点长离线迁出 & 旧节点上线自动迁回：
   *   1) 若原节点重新上线且已启用，把此前因离线临时托管出去且当前空闲的账号迁回原节点；
   *   2) 若某节点离线超过 offlineFailoverHours（默认 24 小时），将其名下账号随机分配给其他有余量的在线节点，并保留原节点记录。
   */
  async #syncOfflineFailoverAndRestore(now, nodes = [], activeTasks = []) {
    const allAccounts = (this.accounts?.accounts || []).filter((a) => a && !a.invalid);
    if (!allAccounts.length || !nodes.length) return;

    const nodeMap = new Map(nodes.map((n) => [String(n.nodeId), n]));
    const busyAccIds = new Set(
      (activeTasks || [])
        .filter((t) => ['queued', 'running'].includes(t.status) && t.accountId)
        .map((t) => String(t.accountId)),
    );

    // 1) 旧服务器上线 → 把临时托管出去的账号迁回原服务器
    if (this.cluster.config.autoRestoreHomeNode !== false) {
      for (const acc of allAccounts) {
        if (!acc.failoverActive || !acc.homeNodeId) continue;
        if (String(acc.homeNodeId) === String(acc.boundNodeId)) continue;
        if (busyAccIds.has(String(acc.id))) continue; // 正在跑视频的等跑完再迁回，不中断任务
        const home = nodeMap.get(String(acc.homeNodeId));
        if (home && home.online && home.enabled && home.status !== 'draining') {
          await this.db.setDoubaoAccountNode(acc.id, home.nodeId, home.nodeName, { isFailover: false }).catch(() => {});
          const prevNodeName = acc.boundNodeName || acc.boundNodeId;
          acc.boundNodeId = home.nodeId;
          acc.boundNodeName = home.nodeName;
          acc.boundAt = now;
          acc.failoverActive = false;
          home.boundAccountCount = Number(home.boundAccountCount || 0) + 1;
          const prevNode = nodeMap.get(String(prevNodeName));
          if (prevNode) prevNode.boundAccountCount = Math.max(0, Number(prevNode.boundAccountCount || 0) - 1);
          this.log(`[集群迁回] 原节点「${home.nodeName}」已上线，账号「${acc.name || acc.id}」已从「${prevNodeName}」自动迁回`);
        }
      }
    }

    // 2) 服务器离线超过阈值（默认 24 小时）→ 随机分配给其他有余量的在线已启用节点
    const failHours = Number(this.cluster.config.offlineFailoverHours);
    if (!Number.isFinite(failHours) || failHours <= 0) return;
    const thresholdMs = failHours * 3600 * 1000;

    const longOfflineNodeIds = new Set(
      nodes
        .filter((n) => !n.online && n.lastHeartbeatAt > 0 && (now - n.lastHeartbeatAt) >= thresholdMs)
        .map((n) => String(n.nodeId)),
    );
    if (!longOfflineNodeIds.size) return;

    const candidates = nodes.filter(
      (n) => n.online && n.enabled && n.status !== 'draining' && Number(n.boundAccountCount || 0) < Number(n.maxAccounts || 10),
    );
    if (!candidates.length) return;

    for (const acc of allAccounts) {
      if (!longOfflineNodeIds.has(String(acc.boundNodeId || ''))) continue;
      if (busyAccIds.has(String(acc.id))) continue;
      const available = candidates.filter((n) => Number(n.boundAccountCount || 0) < Number(n.maxAccounts || 10));
      if (!available.length) break;
      const target = available[Math.floor(Math.random() * available.length)];
      const oldName = acc.boundNodeName || acc.boundNodeId;
      await this.db.setDoubaoAccountNode(acc.id, target.nodeId, target.nodeName, { isFailover: true }).catch(() => {});
      if (!acc.homeNodeId) {
        acc.homeNodeId = acc.boundNodeId;
        acc.homeNodeName = oldName;
      }
      acc.boundNodeId = target.nodeId;
      acc.boundNodeName = target.nodeName;
      acc.boundAt = now;
      acc.failoverActive = true;
      target.boundAccountCount = Number(target.boundAccountCount || 0) + 1;
      this.log(
        `[离线迁出] 节点「${oldName}」离线超 ${failHours}h，账号「${acc.name || acc.id}」已随机临时分配至「${target.nodeName}」（原归属：${acc.homeNodeName || acc.homeNodeId}）`,
      );
    }
  }
}

module.exports = { ClusterScheduler };
