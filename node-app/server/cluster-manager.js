'use strict';

/**
 * 多机集群节点管理器（共享 PostgreSQL 零中间件架构）：
 *   1. 自动生成并持久化本机 nodeId（runtime/node-id.json），启动即自动入库 dl_cluster_nodes。
 *   2. 首次部署（表为空）时当前主力机自动启用并认领存量未绑定账号；此后新增机器默认 enabled=false（待启用）。
 *   3. 未启用（enabled=false）或达到单机绑定账号上限（max_accounts）的节点，严格拒绝添加/绑定/迁入账号。
 *   4. 仅 enabled=true 的在线节点参与 Leader 租约竞选、接单与后台养号/保活/巡检。
 *   5. 通过 dl_node_commands 实现零内网端口暴露的跨机定向指令执行（重测/养号/去水印）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLUSTER_CONFIG_KEY = 'cluster_config';

const DEFAULT_CLUSTER_CONFIG = {
  enabled: true, // 是否启用集群统一调度
  autoEnableNewNode: false, // 新机自动入库默认「待启用」，由管理员手动打开
  defaultMaxConcurrency: 1, // 单机默认视频并发（拟人化低并发）
  defaultMaxAccounts: 10, // 单机默认最大绑定有效账号数
  perAccountConcurrency: 1, // 单账号最大并发
  dispatchIntervalSec: 5, // Leader 扫描待分配任务间隔（秒）
  maxAssignPerRound: 6, // 单轮最大派单数
  dispatchJitterMinSec: 3, // 连续派单最小随机间隔（秒）
  dispatchJitterMaxSec: 12, // 连续派单最大随机间隔（秒）
  loadBalanceStrategy: 'least_loaded', // least_loaded | health_first | round_robin
  heartbeatTimeoutSec: 45, // 超过该秒数无心跳判定离线
  leaseTimeoutMin: 20, // 任务租约超时回收（分钟）
  offlineFailoverHours: 24, // 节点离线超过该小时数，将名下账号随机迁出给其他在线节点（0=关闭）
  autoRestoreHomeNode: true, // 原节点重新上线后，自动把临时托管出去的账号迁回原节点
  strictNodeBinding: true, // 严格账号-机器绑定（不跨机操作）
  autoReassignOnFailure: true, // 风控/额度/过期失败自动秒退回待分配换号
  maxAccountSwitches: 5, // 单任务最大自动换号次数
  // 拟人化后台巡检间隔（秒）
  nurtureDelayMinSec: 5,
  nurtureDelayMaxSec: 15,
  inspectDelayMinSec: 2,
  inspectDelayMaxSec: 6,
};

function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const item of list || []) {
      if (item && item.family === 'IPv4' && !item.internal) return item.address;
    }
  }
  return '127.0.0.1';
}

function loadOrCreateNodeId(runtimeDir) {
  const envId = String(process.env.CLUSTER_NODE_ID || '').trim();
  if (envId) return envId;
  const file = path.join(runtimeDir, 'node-id.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && parsed.nodeId) return String(parsed.nodeId).trim();
  } catch { /* 首次生成 */ }
  const hostSlug = os.hostname().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'node';
  const rand = crypto.randomBytes(3).toString('hex');
  const nodeId = `${hostSlug}-${rand}`;
  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ nodeId, createdAt: Date.now() }, null, 2)}\n`, 'utf8');
  } catch { /* ignore */ }
  return nodeId;
}

class ClusterManager {
  constructor({ db, runtimeDir, getRunningCount = () => 0, logger = () => {} } = {}) {
    this.db = db;
    this.runtimeDir = runtimeDir;
    this.getRunningCount = getRunningCount;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.nodeId = loadOrCreateNodeId(runtimeDir);
    this.nodeName = String(process.env.CLUSTER_NODE_NAME || os.hostname() || this.nodeId);
    this.config = { ...DEFAULT_CLUSTER_CONFIG };
    this.selfNode = null;
    this.isLeader = false;
    this.publicIp = '';
    this.heartbeatTimer = null;
    this.commandTimer = null;
    this.commandHandler = null;
    this._onLeaderChange = null;
    this._onBindingSync = null;
    this._getLocalBoundCount = null;
  }

  setBindingSyncHandler({ getLocalBoundCount, syncAccounts } = {}) {
    this._getLocalBoundCount = typeof getLocalBoundCount === 'function' ? getLocalBoundCount : null;
    this._onBindingSync = typeof syncAccounts === 'function' ? syncAccounts : null;
  }

  setCommandHandler(fn) {
    this.commandHandler = fn;
  }

  onLeaderChange(fn) {
    this._onLeaderChange = fn;
  }

  async #probePublicIp() {
    for (const url of ['https://api.ipify.org?format=json', 'https://ifconfig.me/ip']) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
        const text = (await res.text()).trim();
        if (text.startsWith('{')) {
          const j = JSON.parse(text);
          if (j.ip) return String(j.ip).trim();
        } else if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) {
          return text;
        }
      } catch { /* 忽略外网探测失败 */ }
    }
    return '';
  }

  #buildHostInfo() {
    return {
      hostname: os.hostname(),
      platform: `${os.platform()}-${os.arch()}`,
      cpus: os.cpus().length,
      memGb: Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10,
      localIp: getLocalIp(),
      publicIp: this.publicIp || '',
      pid: process.pid,
    };
  }

  async loadConfig() {
    if (!this.db) return this.config;
    try {
      const saved = await this.db.getSetting(CLUSTER_CONFIG_KEY, null);
      if (saved && typeof saved === 'object') {
        this.config = { ...DEFAULT_CLUSTER_CONFIG, ...saved };
      }
    } catch { /* 保持当前配置 */ }
    return this.config;
  }

  async updateConfig(patch = {}) {
    const next = { ...this.config };
    const boolKeys = ['enabled', 'autoEnableNewNode', 'strictNodeBinding', 'autoReassignOnFailure', 'autoRestoreHomeNode'];
    const numRanges = {
      defaultMaxConcurrency: [1, 10],
      defaultMaxAccounts: [1, 500],
      perAccountConcurrency: [1, 3],
      dispatchIntervalSec: [2, 60],
      maxAssignPerRound: [1, 30],
      dispatchJitterMinSec: [0, 60],
      dispatchJitterMaxSec: [0, 120],
      heartbeatTimeoutSec: [15, 300],
      leaseTimeoutMin: [5, 120],
      offlineFailoverHours: [0, 720],
      maxAccountSwitches: [1, 20],
      nurtureDelayMinSec: [1, 60],
      nurtureDelayMaxSec: [2, 120],
      inspectDelayMinSec: [1, 30],
      inspectDelayMaxSec: [2, 60],
    };
    for (const k of boolKeys) {
      if (typeof patch[k] === 'boolean') next[k] = patch[k];
    }
    for (const [k, [min, max]] of Object.entries(numRanges)) {
      if (patch[k] !== undefined && Number.isFinite(Number(patch[k]))) {
        next[k] = Math.max(min, Math.min(max, Math.round(Number(patch[k]))));
      }
    }
    if (['least_loaded', 'health_first', 'round_robin'].includes(patch.loadBalanceStrategy)) {
      next.loadBalanceStrategy = patch.loadBalanceStrategy;
    }
    if (next.dispatchJitterMaxSec < next.dispatchJitterMinSec) {
      next.dispatchJitterMaxSec = next.dispatchJitterMinSec;
    }
    this.config = next;
    if (this.db) await this.db.setSetting(CLUSTER_CONFIG_KEY, this.config);
    return this.config;
  }

  async init() {
    await this.loadConfig();
    // 异步探测出口 IP（不阻塞启动）
    this.#probePublicIp().then((ip) => { if (ip) this.publicIp = ip; }).catch(() => {});

    const existingCount = await this.db.countClusterNodes();
    const existingSelf = await this.db.getClusterNode(this.nodeId);
    // 首次升级部署（节点表为空）→ 当前主力机默认启用并自动认领历史未绑定账号；
    // 此后所有新增机器默认 enabled = autoEnableNewNode（默认 false，待管理员手动启用）。
    const isBootstrap = existingCount === 0;
    const defaultEnabled = existingSelf
      ? existingSelf.enabled
      : (isBootstrap ? true : Boolean(this.config.autoEnableNewNode));

    if (isBootstrap) {
      const claimed = await this.db.claimUnboundDoubaoAccounts(this.nodeId, this.nodeName).catch(() => 0);
      if (claimed > 0) {
        this.log(`[集群] 首次初始化节点 ${this.nodeId}，已自动认领 ${claimed} 个历史未绑定账号`);
      }
    }

    const boundCount = await this.db.countBoundAccountsByNode(this.nodeId).catch(() => 0);
    this.selfNode = await this.db.upsertClusterNode({
      nodeId: this.nodeId,
      nodeName: existingSelf?.nodeName || this.nodeName,
      hostInfo: this.#buildHostInfo(),
      status: existingSelf?.status === 'draining' ? 'draining' : 'online',
      enabled: defaultEnabled,
      maxConcurrency: existingSelf?.maxConcurrency || this.config.defaultMaxConcurrency,
      maxAccounts: existingSelf?.maxAccounts || this.config.defaultMaxAccounts,
      runningCount: this.getRunningCount(),
      boundAccountCount: boundCount,
      isLeader: false,
    });
    this.nodeName = this.selfNode.nodeName || this.nodeName;
    this.log(
      `[集群] 本机节点已自动入库：${this.nodeName} (${this.nodeId}) | 状态=${this.selfNode.enabled ? '已启用' : '待启用(静默)'} | 绑定账号=${boundCount}/${this.selfNode.maxAccounts}`,
    );
    await this.heartbeat();
    this.start();
    return this.selfNode;
  }

  isEnabled() {
    return Boolean(this.selfNode && this.selfNode.enabled);
  }

  isDraining() {
    return Boolean(this.selfNode && this.selfNode.status === 'draining');
  }

  /** 判断某个账号是否归属本机操作（强绑定模式只操作本机绑定的账号）。 */
  isAccountOwnedBySelf(acc) {
    if (!acc) return false;
    if (!this.config.strictNodeBinding) return true;
    if (!acc.boundNodeId) return false;
    return String(acc.boundNodeId) === String(this.nodeId);
  }

  /**
   * 校验目标节点是否允许添加/绑定/迁入新账号：
   *   1) 未启用（enabled=false）→ 拒绝添加与绑定
   *   2) 已达单机绑定账号上限（maxAccounts）→ 拒绝添加与绑定
   */
  async assertCanBindAccount(targetNodeId = this.nodeId, { existingAccId = '' } = {}) {
    const tid = String(targetNodeId || this.nodeId);
    const node = await this.db.getClusterNode(tid);
    if (!node) {
      throw new Error(`目标节点不存在：${tid}`);
    }
    if (!node.enabled) {
      throw new Error(`节点「${node.nodeName}」尚未启用，禁止添加或绑定账号（请先在「系统设置 → 集群与调度设置」中启用）`);
    }
    const currentCount = await this.db.countBoundAccountsByNode(tid);
    // 如果是更新该节点上已存在的账号（换新 Cookie），不额外占用名额
    const alreadyOnNode = existingAccId
      ? await this.db.pool.query(
          'SELECT 1 FROM dl_doubao_accounts WHERE acc_id = $1 AND bound_node_id = $2 LIMIT 1',
          [String(existingAccId), tid],
        ).then((r) => r.rowCount > 0).catch(() => false)
      : false;
    if (!alreadyOnNode && currentCount >= node.maxAccounts) {
      throw new Error(`节点「${node.nodeName}」已达绑定账号上限（${currentCount}/${node.maxAccounts}），请换其他已启用节点或在集群设置中调高上限`);
    }
    return { nodeId: node.nodeId, nodeName: node.nodeName, currentCount, maxAccounts: node.maxAccounts };
  }

  async heartbeat() {
    try {
      await this.loadConfig();
      const freshSelf = await this.db.getClusterNode(this.nodeId);
      const enabled = freshSelf ? freshSelf.enabled : false;
      const draining = freshSelf ? freshSelf.status === 'draining' : false;
      const boundCount = await this.db.countBoundAccountsByNode(this.nodeId).catch(() => 0);

      // 仅「已启用且非排空」的节点参与 Leader 竞选
      let nextLeader = false;
      if (enabled && !draining && this.config.enabled) {
        nextLeader = await this.db.tryAcquireLeaderLease(this.nodeId, 35_000).catch(() => false);
      }
      const leaderChanged = nextLeader !== this.isLeader;
      this.isLeader = nextLeader;

      this.selfNode = await this.db.upsertClusterNode({
        nodeId: this.nodeId,
        nodeName: freshSelf?.nodeName || this.nodeName,
        hostInfo: this.#buildHostInfo(),
        status: draining ? 'draining' : 'online',
        enabled,
        maxConcurrency: freshSelf?.maxConcurrency || this.config.defaultMaxConcurrency,
        maxAccounts: freshSelf?.maxAccounts || this.config.defaultMaxAccounts,
        runningCount: this.getRunningCount(),
        boundAccountCount: boundCount,
        isLeader: this.isLeader,
      });
      this.nodeName = this.selfNode.nodeName || this.nodeName;

      if (leaderChanged) {
        this.log(`[集群] 节点 ${this.nodeName} ${this.isLeader ? '当选集群主调度器 (Leader)' : '卸任主调度器'}`);
        if (typeof this._onLeaderChange === 'function') this._onLeaderChange(this.isLeader);
      }

      // 若 DB 中本机绑定账号数与本机内存不一致（如 Leader 触发了离线迁出/上线迁回），立即同步内存
      if (this._getLocalBoundCount && this._onBindingSync) {
        const localCount = this._getLocalBoundCount(this.nodeId);
        if (localCount !== boundCount) {
          this.log(`[集群] 检测到本机绑定账号数变化（内存 ${localCount} / DB ${boundCount}），自动同步账号列表`);
          await this._onBindingSync().catch(() => {});
        }
      }
    } catch (e) {
      this.log(`[集群] 心跳上报异常：${e.message}`);
    }
  }

  async #pollCommands() {
    if (!this.isEnabled() || typeof this.commandHandler !== 'function') return;
    try {
      const cmds = await this.db.claimPendingNodeCommands(this.nodeId, 3);
      for (const cmd of cmds) {
        try {
          const result = await this.commandHandler(cmd);
          await this.db.finishNodeCommand(cmd.id, { status: 'done', result: result || {} });
        } catch (err) {
          await this.db.finishNodeCommand(cmd.id, { status: 'failed', error: err.message });
        }
      }
    } catch { /* ignore */ }
  }

  /** 发送跨机指令并等待结果（用于 A 机控制台操作 B 机绑定的账号，保证 100% 由 B 机本机 IP 执行）。 */
  async dispatchRemoteCommand({ targetNodeId, accountId, action, payload = {}, waitMs = 35_000 }) {
    const node = await this.db.getClusterNode(targetNodeId);
    const timeoutMs = (this.config.heartbeatTimeoutSec || 45) * 1000;
    if (!node || !node.enabled || Date.now() - node.lastHeartbeatAt > timeoutMs) {
      throw new Error(`目标节点 ${node?.nodeName || targetNodeId} 未启用或已离线，无法跨机执行 ${action}`);
    }
    const cmdId = await this.db.enqueueNodeCommand({ targetNodeId, accountId, action, payload });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 700));
      const cur = await this.db.getNodeCommand(cmdId);
      if (!cur) break;
      if (cur.status === 'done') return cur.result;
      if (cur.status === 'failed') throw new Error(cur.error || '远端节点执行失败');
    }
    throw new Error(`等待远端节点 ${node.nodeName} 执行 ${action} 超时`);
  }

  async listNodesEnriched() {
    const [nodes, counts] = await Promise.all([
      this.db.listClusterNodes(),
      this.db.countBoundAccountsByNode().catch(() => ({})),
    ]);
    const now = Date.now();
    const timeoutMs = (this.config.heartbeatTimeoutSec || 45) * 1000;
    return nodes.map((n) => {
      const ageSec = n.lastHeartbeatAt ? Math.max(0, Math.round((now - n.lastHeartbeatAt) / 1000)) : 9999;
      const online = n.lastHeartbeatAt > 0 && (now - n.lastHeartbeatAt) <= timeoutMs;
      return {
        ...n,
        isSelf: n.nodeId === this.nodeId,
        online,
        heartbeatAgeSec: ageSec,
        displayStatus: !online ? 'offline' : (!n.enabled ? 'pending_enable' : (n.status === 'draining' ? 'draining' : 'online')),
        boundAccountCount: counts[n.nodeId] ?? n.boundAccountCount ?? 0,
      };
    });
  }

  start() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.commandTimer) clearInterval(this.commandTimer);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), 15_000);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
    this.commandTimer = setInterval(() => this.#pollCommands(), 4_000);
    if (typeof this.commandTimer.unref === 'function') this.commandTimer.unref();
  }

  stop() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.commandTimer) clearInterval(this.commandTimer);
  }
}

module.exports = { ClusterManager, DEFAULT_CLUSTER_CONFIG, CLUSTER_CONFIG_KEY };
