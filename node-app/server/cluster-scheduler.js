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
    settings = null,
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
    this.settings = settings;
    this.onLocalAssigned = null;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.timer = null;
    this.ticking = false;
    this.pendingWake = false;
    this.rrCursor = 0;
    this.lastFailoverSweepAt = 0;
    this.nodeNextDispatchAt = new Map(); // nodeId -> 下一次允许派单时间戳（实现 dispatchJitter）
    this.accLastAssignedAt = new Map(); // accId -> Leader 内存最近派单时间戳（防 2s 相邻轮次连击穿透 perAccountMinGapSec）
    this.unassignedReasons = new Map(); // taskId -> 最近一轮未能分配的原因（透出到前端）
  }

  setLocalAssignedHandler(fn) {
    this.onLocalAssigned = typeof fn === 'function' ? fn : null;
  }

  getUnassignedReason(taskId) {
    return this.unassignedReasons.get(String(taskId || '')) || '';
  }

  triggerNow() {
    if (!this.cluster || !this.cluster.isLeader) return;
    if (this.ticking) {
      this.pendingWake = true;
      return;
    }
    setTimeout(() => this.tick().catch(() => {}), 80);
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
      let nodes = null;
      let activeTasks = null;
      // 1) 租约超时回收 + 离线节点尚未提交渲染的排队单快速改派
      nodes = await this.cluster.listNodesEnriched();
      activeTasks = typeof this.db.listActiveVideoTasksForDispatch === 'function'
        ? await this.db.listActiveVideoTasksForDispatch()
        : ((await this.db.listVideoTasks({ limit: 100, offset: 0 })).tasks || []);
      await this.#reclaimExpiredLeases(now, nodes, activeTasks);

      // 1.5) 节点长离线自动迁出 & 旧节点上线自动迁回（每 30 秒巡检一次）
      if (now - this.lastFailoverSweepAt >= 30_000) {
        this.lastFailoverSweepAt = now;
        await this.#syncOfflineFailoverAndRestore(now, nodes, activeTasks);
      }

      // 2) 拉取足够多的待分配任务（上限 50），避免前几条缺 VIP 的 2.5 任务把后面的 2.0 Fast 任务卡死（消除队头阻塞）
      const maxRound = Math.max(12, Number(this.cluster.config.maxAssignPerRound) || 16);
      const scanLimit = Math.max(maxRound * 4, 50);
      const unassigned = typeof this.db.listUnassignedVideoTasks === 'function'
        ? await this.db.listUnassignedVideoTasks(scanLimit)
        : ((await this.db.listVideoTasks({ status: 'unassigned', limit: scanLimit, offset: 0 })).tasks || []);
      if (!unassigned.length) {
        this.unassignedReasons.clear();
        return;
      }

      // 3) 实时统计各账号、各节点在途占槽（直接查 SQL queued+running，绕过 15s 心跳滞后与 5s 列表缓存）
      if (!activeTasks) {
        activeTasks = typeof this.db.listActiveVideoTasksForDispatch === 'function'
          ? await this.db.listActiveVideoTasksForDispatch()
          : ((await this.db.listVideoTasks({ limit: 100, offset: 0 })).tasks || []);
      }
      const accActiveCount = new Map();
      const nodeDbRunningCount = new Map();
      for (const at of activeTasks) {
        if (['queued', 'running'].includes(at.status)) {
          if (at.accountId) {
            const aid = String(at.accountId);
            accActiveCount.set(aid, (accActiveCount.get(aid) || 0) + 1);
          }
          if (at.assignedNodeId) {
            const nid = String(at.assignedNodeId);
            nodeDbRunningCount.set(nid, (nodeDbRunningCount.get(nid) || 0) + 1);
          }
        }
      }

      // 4) 在线且已启用、非排空、未熔断的节点容量表（取 heartbeat runningCount 与 DB 实时在途数的较大值）
      if (!nodes) nodes = await this.cluster.listNodesEnriched();
      const nodeMap = new Map();
      const slotMap = new Map();
      for (const n of nodes) {
        nodeMap.set(n.nodeId, n);
        // 跳过未启用、离线、排空中、或正处于 IP 风控熔断中的节点
        if (n.online && n.enabled && n.status !== 'draining' && !(n.circuitUntil > now)) {
          const cap = Math.max(1, Number(n.maxConcurrency || this.cluster.config.defaultMaxConcurrency || 1));
          const used = Math.max(Number(n.runningCount || 0), nodeDbRunningCount.get(String(n.nodeId)) || 0);
          const free = Math.max(0, cap - used);
          slotMap.set(n.nodeId, { node: n, free, cap, used });
        }
      }
      if (!slotMap.size) {
        for (const t of unassigned) {
          this.unassignedReasons.set(String(t.id), '当前无在线且已启用/未熔断的执行节点');
        }
        return;
      }

      // 5) 加载有效账号与当前封锁情况
      const allAccounts = (this.accounts?.accounts || []).filter(
        (a) => a && !a.invalid && !a.disabled && a.cookies?.sessionid,
      );
      if (!allAccounts.length) {
        for (const t of unassigned) {
          this.unassignedReasons.set(String(t.id), '号池暂无有效账号');
        }
        return;
      }
      const blocks = this.quota ? await this.quota.doubaoBlocks(now).catch(() => ({})) : {};

      const leaseMs = Math.max(5, Number(this.cluster.config.leaseTimeoutMin) || 20) * 60_000;
      const maxSwitches = Math.max(1, Number(this.cluster.config.maxAccountSwitches) || 5);
      const perAccCap = Math.max(1, Number(this.cluster.config.perAccountConcurrency) || 1);
      const chainMode = 'canvas';

      let assignedCount = 0;
      const activeUnassignedIds = new Set(unassigned.map((t) => String(t.id)));
      for (const k of this.unassignedReasons.keys()) {
        if (!activeUnassignedIds.has(k)) this.unassignedReasons.delete(k);
      }

      for (const task of unassigned) {
        if (assignedCount >= maxRound) break;
        const nextTaskDispatchAt = Number(task.params?.extra?.nextDispatchAfter || 0);
        if (nextTaskDispatchAt > now) {
          this.unassignedReasons.set(String(task.id), '正在重新错峰匹配健康账号...');
          continue;
        }
        const tried = new Set((Array.isArray(task.triedAccounts) ? task.triedAccounts : []).map(String));
        if (tried.size >= maxSwitches) {
          await this.videoTasks.fail(task.id, `已连续换号 ${tried.size} 次仍失败，请检查提示词或号池状态`).catch(() => {});
          this.unassignedReasons.delete(String(task.id));
          continue;
        }

        const rawBounce = task.params?.extra?.bounceSkipAccounts;
        const bounceSkip = new Set();
        const bouncedNodeIds = new Set();
        const accNodeLookup = new Map(allAccounts.map((a) => [String(a.id), String(a.boundNodeId || '')]));
        if (rawBounce && typeof rawBounce === 'object') {
          for (const [bid, bts] of Object.entries(rawBounce)) {
            if (bid && (now - Number(bts || 0)) < 120_000) {
              bounceSkip.add(String(bid));
              const bn = accNodeLookup.get(String(bid));
              if (bn) bouncedNodeIds.add(bn);
            }
          }
        }

        const is25 = /2\.?5|v2\.?5/i.test(String(task.model || ''));
        const minGapMs = Math.max(0, Number(this.cluster.config.perAccountMinGapSec) || 0) * 1000;
        let reasonCounts = { model: 0, warm: 0, cool: 0, gap: 0, slot: 0, quota: 0, busy: 0 };

        // 筛选绑定在「在线+已启用+未熔断+有空闲并发槽位」节点上的健康账号（允许同节点同轮按空闲槽位并发分配不同账号）
        let pool = allAccounts.filter((acc) => {
          if (tried.has(String(acc.id)) || bounceSkip.has(String(acc.id))) return false;
          // 纯画布出片硬门槛：必须具备真实字节签发的 s_v_web_id，缺证号先静默等待补采，严禁裸奔或伪造 verify_
          const svid = String(acc.cookies?.s_v_web_id || '').trim();
          if (!svid || /^verify_\d+$/.test(svid)) {
            reasonCounts.warm += 1;
            return false;
          }
          const prof = this.inspector ? this.inspector.getProfile(acc.id) : null;
          if (is25 && !prof?.canSeedance25) { reasonCounts.model += 1; return false; }
          if (!is25 && prof?.canSeedance25) { reasonCounts.model += 1; return false; }
          if ((accActiveCount.get(String(acc.id)) || 0) >= perAccCap) { reasonCounts.busy += 1; return false; }
          if (this.nurture && this.nurture.busyAccounts && this.nurture.busyAccounts.has(String(acc.id))) { reasonCounts.busy += 1; return false; }
          if (this.nurture && this.nurture.isWarmingUp(acc, now)) { reasonCounts.warm += 1; return false; }
          if (this.nurture && this.nurture.isRiskCooldownPending && this.nurture.isRiskCooldownPending(acc.id, now)) { reasonCounts.cool += 1; return false; }
          if (this.health) {
            if (this.health.getRebindProtectUntil(acc.id) > now) { reasonCounts.warm += 1; return false; }
            if (chainMode === 'canvas' && this.health.isCanvasQuotaExhausted && this.health.isCanvasQuotaExhausted(acc.id, now)) {
              reasonCounts.quota += 1;
              return false;
            }
          }
          if (minGapMs > 0) {
            const lastV = Math.max(
              Number(this.health ? this.health.getLastVideoAt(acc.id) : 0),
              Number(this.accLastAssignedAt.get(String(acc.id)) || 0),
            );
            if (lastV > 0 && (now - lastV) < minGapMs) { reasonCounts.gap += 1; return false; }
          }
          const blk = blocks[String(acc.accId || acc.id || acc.userId)];
          if (blk && Number(blk.blockedUntil || 0) > now) { reasonCounts.cool += 1; return false; }
          const bNodeId = String(acc.boundNodeId || '');
          const slot = slotMap.get(bNodeId);
          if (!slot || slot.free <= 0) { reasonCounts.slot += 1; return false; }
          // 注：不再用 nodeNextDispatchAt 整机锁死同节点的多余并发槽位！
          // 选号派单在 1 轮内瞬时完成（消除「待分配」积压），真正的同 IP 出站发包错峰由各 Worker 本机 paceOutboundRequest(2~4.5s) 严格串行保障。
          return true;
        });

        // 2.0 Fast 走配额筛选
        if (pool.length && this.quota && this.quota.isLimitedModel(task.model)) {
          const preLen = pool.length;
          const q = await this.quota.eligible(pool, task.model, now).catch(() => ({ eligible: [] }));
          pool = q.eligible || [];
          if (preLen > 0 && !pool.length) reasonCounts.quota = preLen;
        }

        if (!pool.length) {
          const parts = [];
          if (is25 && reasonCounts.model && reasonCounts.cool === 0 && reasonCounts.busy === 0) {
            parts.push('暂无已开通 2.5 付费会员账号');
          }
          if (reasonCounts.quota > 0) parts.push(`${reasonCounts.quota} 个账号今日/本周额度已满`);
          if (reasonCounts.cool > 0) parts.push(`${reasonCounts.cool} 个账号风控/额度冷却中`);
          if (reasonCounts.warm > 0) parts.push(`${reasonCounts.warm} 个账号冷启动/换绑保护中`);
          if (reasonCounts.gap > 0) parts.push(`${reasonCounts.gap} 个账号处于防连击间隔`);
          if (reasonCounts.busy > 0) parts.push(`${reasonCounts.busy} 个账号正在执行任务`);
          if (reasonCounts.slot > 0) parts.push(`${reasonCounts.slot} 个账号所属节点满载或派单抖动等待中`);
          this.unassignedReasons.set(String(task.id), parts.join('；') || '暂无可用健康账号，等待资源释放');
          continue; // 跳过当前卡住的任务，继续分配队列后面的其他可执行任务！
        }

        // 按策略排序：未近期退单节点优先 → 已完成去水印预检就绪号优先 → 无风控记录优先 → 节点空闲度 + 账号健康度
        const strategy = this.cluster.config.loadBalanceStrategy || 'least_loaded';
        const scored = pool.map((acc) => {
          const bNodeId = String(acc.boundNodeId || '');
          const slot = slotMap.get(bNodeId);
          const loadRatio = slot ? slot.used / Math.max(1, slot.cap) : 1;
          const h = this.health
            ? this.health.compute({ acc, doubaoBlock: blocks[String(acc.accId || acc.id || acc.userId)] })
            : { score: 80, riskCount7d: 0 };
          const hasRiskHistory = Number(h.riskCount7d || 0) > 0;
          const canvasExhausted = chainMode === 'canvas-first'
            && Boolean(this.health?.isCanvasQuotaExhausted?.(acc.id, now));
          const preflightReady = acc.watermarkStatus === 'done' && acc.genConfirmStatus === 'done';
          const nodeBounced = bouncedNodeIds.has(bNodeId);
          return { acc, slot, loadRatio, healthScore: h.score, hasRiskHistory, canvasExhausted, preflightReady, nodeBounced };
        });

        const bounceNodeCmp = (a, b) => (a.nodeBounced ? 1 : 0) - (b.nodeBounced ? 1 : 0);
        const readyCmp = (a, b) => (a.preflightReady ? 0 : 1) - (b.preflightReady ? 0 : 1);
        const riskCmp = (a, b) => (a.hasRiskHistory ? 1 : 0) - (b.hasRiskHistory ? 1 : 0);
        const canvasCmp = (a, b) => (a.canvasExhausted ? 1 : 0) - (b.canvasExhausted ? 1 : 0);
        if (strategy === 'health_first') {
          scored.sort((a, b) => bounceNodeCmp(a, b) || readyCmp(a, b) || riskCmp(a, b) || canvasCmp(a, b) || (b.healthScore - a.healthScore) || (a.loadRatio - b.loadRatio));
        } else if (strategy === 'round_robin') {
          this.rrCursor = (this.rrCursor + 1) % scored.length;
          const rotated = [...scored.slice(this.rrCursor), ...scored.slice(0, this.rrCursor)];
          rotated.sort((a, b) => bounceNodeCmp(a, b) || readyCmp(a, b) || riskCmp(a, b) || canvasCmp(a, b));
          scored.splice(0, scored.length, ...rotated);
        } else {
          // least_loaded（默认）：未退单节点优先 → 已就绪免预检号优先 → 无风控记录优先 → 节点负载率最低 → 账号健康分最高
          scored.sort((a, b) => bounceNodeCmp(a, b) || readyCmp(a, b) || riskCmp(a, b) || canvasCmp(a, b) || (a.loadRatio - b.loadRatio) || (b.healthScore - a.healthScore));
        }

        const pick = scored[0];
        const ok = await this.db.assignVideoTaskAtomic(task.id, {
          accountId: pick.acc.id,
          assignedNodeId: pick.acc.boundNodeId,
          leaseUntil: now + leaseMs,
        });
        if (ok) {
          assignedCount += 1;
          this.unassignedReasons.delete(String(task.id));
          pick.slot.free -= 1;
          pick.slot.used += 1;
          accActiveCount.set(String(pick.acc.id), (accActiveCount.get(String(pick.acc.id)) || 0) + 1);
          this.accLastAssignedAt.set(String(pick.acc.id), now);
          await this.videoTasks.addLog(task.id, {
            level: 'info',
            stage: 'queued',
            message: `统一调度分配至节点「${pick.slot.node.nodeName}」· 账号「${pick.acc.name || pick.acc.id}」（健康度 ${pick.healthScore}）`,
          }).catch(() => {});
          this.log(
            `[统一调度] ${task.taskKey} → 节点 ${pick.slot.node.nodeName} / 账号 ${pick.acc.name || pick.acc.id}（健康度 ${pick.healthScore}）`,
          );
          if (String(pick.acc.boundNodeId) === String(this.cluster.nodeId) && this.onLocalAssigned) {
            Promise.resolve(this.onLocalAssigned(task.id)).catch(() => {});
          }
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

  async #reclaimExpiredLeases(now, nodes = [], activeTasks = []) {
    const expired = await this.db.listExpiredLeaseTasks(now).catch(() => []);
    const reclaimedIds = new Set();
    for (const row of expired) {
      reclaimedIds.add(Number(row.id));
      if (this.quota && typeof this.quota.releaseByTaskId === 'function') {
        await this.quota.releaseByTaskId(row.id, 'lease_expired', now).catch(() => {});
      }
      await this.videoTasks.returnToUnassigned(row.id, {
        reason: `节点 ${row.assigned_node_id} 执行租约超时（疑似宕机或卡死），自动回收重分配`,
        failedAccountId: row.account_id || '',
        countAsSwitch: false,
      }).catch(() => {});
      this.log(`[统一调度] 回收超时任务 ${row.task_key}（原节点 ${row.assigned_node_id}）→ 重回待分配`);
    }

    // 针对尚未真正进入 generating 阶段（仍停留在 queued / script / prepare）且目标节点已离线 >90s 的任务，无需死等 20 分钟租约，立即无损改派
    if (Array.isArray(nodes) && nodes.length && Array.isArray(activeTasks) && activeTasks.length) {
      const offlineOver90s = new Set(
        nodes
          .filter((n) => !n.online && Number(n.lastHeartbeatAt || 0) > 0 && (now - Number(n.lastHeartbeatAt)) > 90_000)
          .map((n) => String(n.nodeId)),
      );
      if (offlineOver90s.size > 0) {
        for (const t of activeTasks) {
          if (reclaimedIds.has(Number(t.id))) continue;
          if (!t.assignedNodeId || !offlineOver90s.has(String(t.assignedNodeId))) continue;
          if (t.params?.extra?.forceAccountId) continue;
          if (['queued', 'script', 'prepare'].includes(t.stage)) {
            if (this.quota && typeof this.quota.releaseByTaskId === 'function') {
              await this.quota.releaseByTaskId(t.id, 'node_offline_pre_gen', now).catch(() => {});
            }
            await this.videoTasks.returnToUnassigned(t.id, {
              reason: `目标节点 ${t.assignedNodeId} 离线超 90s 且任务尚未提交豆包渲染，立即改派其他在线节点`,
              failedAccountId: t.accountId || '',
              countAsSwitch: false,
            }).catch(() => {});
            this.log(`[统一调度] 快速改派离线节点未启动任务 ${t.taskKey || t.id}（原节点 ${t.assignedNodeId}）`);
          }
        }
      }
    }
  }

  /**
   * 节点长离线迁出 & 旧节点上线自动迁回：
   *   1) 若原节点重新上线且已启用，把此前因离线临时托管出去且当前空闲的账号迁回原节点；
   *   2) 若某节点离线超过 offlineFailoverHours（默认 24 小时），将其名下账号随机分配给其他有余量的在线节点，并保留原节点记录。
   */
  async #syncOfflineFailoverAndRestore(now, nodes = [], activeTasks = []) {
    const allAccounts = (this.accounts?.accounts || []).filter((a) => a && !a.invalid && !a.disabled);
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
          const prevNodeId = String(acc.boundNodeId || '');
          const prevNodeName = acc.boundNodeName || acc.boundNodeId;
          await this.db.setDoubaoAccountNode(acc.id, home.nodeId, home.nodeName, { isFailover: false }).catch(() => {});
          acc.boundNodeId = home.nodeId;
          acc.boundNodeName = home.nodeName;
          acc.boundAt = now;
          acc.failoverActive = false;
          home.boundAccountCount = Number(home.boundAccountCount || 0) + 1;
          const prevNode = nodeMap.get(prevNodeId);
          if (prevNode) prevNode.boundAccountCount = Math.max(0, Number(prevNode.boundAccountCount || 0) - 1);
          if (this.health && typeof this.health.setRebindProtect === 'function') {
            const protectMin = Math.max(15, Number(this.cluster.config?.rebindProtectMinutes) || 30);
            await this.health.setRebindProtect(acc.id, now + protectMin * 60_000).catch(() => {});
          }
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
      if (this.health && typeof this.health.setRebindProtect === 'function') {
        const protectMin = Math.max(15, Number(this.cluster.config?.rebindProtectMinutes) || 30);
        await this.health.setRebindProtect(acc.id, now + protectMin * 60_000).catch(() => {});
      }
      this.log(
        `[离线迁出] 节点「${oldName}」离线超 ${failHours}h，账号「${acc.name || acc.id}」已随机临时分配至「${target.nodeName}」（原归属：${acc.homeNodeName || acc.homeNodeId}）`,
      );
    }
  }
}

module.exports = { ClusterScheduler };
