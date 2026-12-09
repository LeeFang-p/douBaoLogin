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
const { AsyncLocalStorage } = require('node:async_hooks');
const { getServerVersion } = require('./version');

const CLUSTER_CONFIG_KEY = 'cluster_config';
const NODE_CIRCUIT_KEY = 'cluster_node_circuits';

const DEFAULT_CLUSTER_CONFIG = {
  enabled: true, // 是否启用集群统一调度
  autoEnableNewNode: false, // 新机自动入库默认「待启用」，由管理员手动打开
  defaultMaxConcurrency: 8, // 单机默认视频并发（2C2G 全场景统一 8 路稳跑）
  defaultMaxAccounts: 251, // 单机默认最大绑定有效账号数（硬上限 251）
  perAccountConcurrency: 1, // 单账号最大并发
  dispatchIntervalSec: 2, // Leader 扫描待分配任务间隔（秒，2s 快速响应）
  maxAssignPerRound: 6, // 单轮最大派单数
  dispatchJitterMinSec: 3, // 连续派单最小随机间隔（秒）
  dispatchJitterMaxSec: 12, // 连续派单最大随机间隔（秒）
  loadBalanceStrategy: 'least_loaded', // least_loaded | health_first | round_robin
  heartbeatTimeoutSec: 45, // 超过该秒数无心跳判定离线
  leaseTimeoutMin: 20, // 任务租约超时回收（分钟）
  offlineFailoverHours: 0, // 节点离线超过该小时数，将名下账号随机迁出给其他在线节点（0=默认关闭，防重启/断网误跨机迁移）
  autoRestoreHomeNode: true, // 原节点重新上线后，自动把临时托管出去的账号迁回原节点
  strictNodeBinding: true, // 严格账号-机器绑定（不跨机操作）
  autoReassignOnFailure: true, // 风控/额度/过期失败自动秒退回待分配换号
  maxAccountSwitches: 5, // 单任务最大自动换号次数
  // 风控与账号安全保护（热更新）
  perAccountMinGapSec: 300, // 同账号两次生视频最小间隔（秒），默认 5 分钟防连击
  nodeCircuitWindowMin: 10, // 节点 IP 熔断统计窗口（分钟）
  nodeCircuitRiskThreshold: 3, // 窗口内连续不同账号风控阈值（0=关闭熔断）
  nodeCircuitCooldownMin: 20, // 节点熔断暂停派单时长（分钟）
  riskEscalationEnabled: true, // 连续多次风控阶梯冷却（30m → 30m → 2h → 4h）
  rebindProtectMinutes: 30, // 跨机换绑服务器后的新 IP 静默保护（分钟）
  // 系统资源与数据回收（热更新，防磁盘与数据库无限膨胀）
  videoTaskRetentionDays: 14, // 已完成/失败视频与接码批任务保留天数（0=不清理）
  outputFileRetentionDays: 7, // 本地视频产物（doubao_output）保留天数（0=不清理）
  tempFileRetentionDays: 3, // 临时/风控调试/快照文件保留天数
  cleanupIntervalHours: 6, // 资源回收执行周期（小时）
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

function isConsoleOnlyNodeId(nodeId = '', nodeName = '') {
  if (process.env.CLUSTER_ALLOW_DESKTOP_WORKER === '1') return false;
  const id = String(nodeId || '').toLowerCase();
  const nm = String(nodeName || '').toLowerCase();
  return id.startsWith('desktop-') || nm.startsWith('desktop-');
}

class ClusterManager {
  constructor({ db, runtimeDir, getRunningCount = () => 0, logger = () => {} } = {}) {
    this.db = db;
    this.runtimeDir = runtimeDir;
    this.getRunningCount = getRunningCount;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.nodeId = loadOrCreateNodeId(runtimeDir);
    this.nodeName = String(process.env.CLUSTER_NODE_NAME || os.hostname() || this.nodeId);
    this.isConsoleOnly = process.env.CLUSTER_CONSOLE_ONLY === '1' || isConsoleOnlyNodeId(this.nodeId, this.nodeName);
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
    this._outboundLock = Promise.resolve();
    this._lastOutboundAt = 0;
    this._nonGenLock = Promise.resolve();
    this._nonGenAls = new AsyncLocalStorage();
    this._nonGenActiveLabel = '';
    this._lastAccountDigest = null;
    this.ipDriftAlert = null;
    this._onIpChanged = null;
    this._onRuntimeSync = null;
  }

  setBindingSyncHandler({ getLocalBoundCount, syncAccounts, syncRuntime } = {}) {
    this._getLocalBoundCount = typeof getLocalBoundCount === 'function' ? getLocalBoundCount : null;
    this._onBindingSync = typeof syncAccounts === 'function' ? syncAccounts : null;
    this._onRuntimeSync = typeof syncRuntime === 'function' ? syncRuntime : null;
  }

  setIpChangeHandler(fn) {
    this._onIpChanged = typeof fn === 'function' ? fn : null;
  }

  /** 同机出站轻量请求串行节流，避免后台养号/巡检与生视频请求在同一毫秒并发打到豆包。 */
  async paceOutboundRequest(minGapMs = 1500) {
    const prev = this._outboundLock;
    let release;
    this._outboundLock = new Promise((r) => { release = r; });
    await prev.catch(() => {});
    try {
      const wait = (this._lastOutboundAt + minGapMs) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this._lastOutboundAt = Date.now();
    } finally {
      release();
    }
  }

  /**
   * 全局非生成任务严格串行队列（保活 / 巡检 / 养号 / 去水印 / 补采 s_v_web_id / 接码授权共用）：
   * 除了视频生成任务本身，同一时间本机只允许执行 1 个非生成任务，且支持同调用链可重入（防死锁）。
   */
  async runNonGenSerial(taskLabel, fn, minGapMs = 1500) {
    if (typeof fn !== 'function') return undefined;
    if (this._nonGenAls.getStore()) {
      return fn();
    }
    const prev = this._nonGenLock;
    let release;
    this._nonGenLock = new Promise((r) => { release = r; });
    await prev.catch(() => {});
    this._nonGenActiveLabel = String(taskLabel || 'non_gen');
    try {
      return await this._nonGenAls.run(true, () => fn());
    } finally {
      this._nonGenActiveLabel = '';
      if (minGapMs > 0) {
        const jitterMs = minGapMs + Math.floor(Math.random() * 1000);
        await new Promise((r) => setTimeout(r, jitterMs));
      }
      release();
    }
  }

  setCommandHandler(fn) {
    this.commandHandler = fn;
  }

  setSettingsSyncHandler(fn) {
    this._onSettingsSync = fn;
  }

  async #loadCircuits() {
    if (!this.db) return this.circuits || {};
    try {
      const saved = typeof this.db.listNodeCircuits === 'function'
        ? await this.db.listNodeCircuits()
        : await this.db.getSetting(NODE_CIRCUIT_KEY, {});
      if (saved && typeof saved === 'object') this.circuits = { ...saved };
    } catch { /* ignore */ }
    return this.circuits || {};
  }

  async #saveNodeCircuit(nid, obj) {
    if (!this.db || !nid) return;
    if (typeof this.db.saveNodeCircuit === 'function') {
      await this.db.saveNodeCircuit(nid, obj).catch(() => {});
    } else {
      await this.db.setSetting(NODE_CIRCUIT_KEY, this.circuits || {}).catch(() => {});
    }
  }

  async recordNodeRisk(nodeId, accId, now = Date.now(), opts = {}) {
    const run = async () => {
      const nid = String(nodeId || this.nodeId);
      const severity = opts && opts.severity === 'soft' ? 'soft' : 'hard';
      const hardThreshold = Number(this.config.nodeCircuitRiskThreshold) || 0;
      if (!nid || hardThreshold <= 0) return { tripped: false, circuitUntil: 0 };
      const cur = this.db && typeof this.db.getNodeCircuit === 'function'
        ? await this.db.getNodeCircuit(nid).catch(() => ({ events: [], softEvents: [], circuitUntil: 0, lastClearedAt: 0 }))
        : ((this.circuits && this.circuits[nid]) || { events: [], softEvents: [], circuitUntil: 0, lastClearedAt: 0 });
      const hardWinMs = Math.max(1, Number(this.config.nodeCircuitWindowMin) || 10) * 60_000;
      const hardCoolMs = Math.max(1, Number(this.config.nodeCircuitCooldownMin) || 20) * 60_000;
      const softWinMs = 5 * 60_000;
      const softThreshold = 8;
      const softCoolMs = 5 * 60_000;

      const prevUntil = Number(cur.circuitUntil || 0);
      const lastClearedAt = prevUntil > 0 && prevUntil <= now
        ? Math.max(Number(cur.lastClearedAt || 0), prevUntil)
        : Number(cur.lastClearedAt || 0);

      // 硬风控（710022004）事件滑窗
      const hardCutoff = Math.max(now - hardWinMs, lastClearedAt);
      const hardByAcc = new Map();
      for (const e of (cur.events || [])) {
        const eat = Number(e?.at || 0);
        const eid = String(e?.accId || '');
        if (eid && eat > hardCutoff) hardByAcc.set(eid, eat);
      }
      if (severity === 'hard' && accId) hardByAcc.set(String(accId), now);
      const events = [...hardByAcc.entries()]
        .map(([id, at]) => ({ accId: id, at }))
        .sort((a, b) => a.at - b.at)
        .slice(-20);

      // 画布软拒单（code=3）独立滑窗：5 分钟内 8 个不同号连撞才短休 5 分钟，避免正常并发批次误杀全集群
      const softCutoff = Math.max(now - softWinMs, lastClearedAt);
      const softByAcc = new Map();
      for (const e of (cur.softEvents || [])) {
        const eat = Number(e?.at || 0);
        const eid = String(e?.accId || '');
        if (eid && eat > softCutoff) softByAcc.set(eid, eat);
      }
      if (severity === 'soft' && accId) softByAcc.set(String(accId), now);
      const softEvents = [...softByAcc.entries()]
        .map(([id, at]) => ({ accId: id, at }))
        .sort((a, b) => a.at - b.at)
        .slice(-30);

      let circuitUntil = prevUntil > now ? prevUntil : 0;
      let tripped = false;
      if (severity === 'hard' && events.length >= hardThreshold && circuitUntil <= now) {
        circuitUntil = now + hardCoolMs;
        tripped = true;
        this.log(`[节点熔断] 节点 ${nid} 在 ${this.config.nodeCircuitWindowMin} 分钟内有 ${events.length} 个不同账号触发硬风控，暂停派单 ${this.config.nodeCircuitCooldownMin} 分钟`);
      } else if (severity === 'soft' && softEvents.length >= softThreshold && circuitUntil <= now) {
        circuitUntil = now + softCoolMs;
        tripped = true;
        this.log(`[节点短休] 节点 ${nid} 在 5 分钟内有 ${softEvents.length} 个不同账号触发画布软拒单(code=3)，暂停派单 5 分钟`);
      }
      const nextObj = { events, softEvents, circuitUntil, lastClearedAt };
      this.circuits = { ...(this.circuits || {}), [nid]: nextObj };
      await this.#saveNodeCircuit(nid, nextObj);
      return { tripped, circuitUntil, distinctAccs: severity === 'soft' ? softEvents.length : events.length, severity };
    };
    const next = (this._circuitLock || Promise.resolve()).then(run, run);
    this._circuitLock = next.catch(() => {});
    return next;
  }

  async clearNodeCircuit(nodeId) {
    const nid = String(nodeId || '');
    if (!nid) return;
    const nextObj = { events: [], softEvents: [], circuitUntil: 0, lastClearedAt: Date.now() };
    this.circuits = { ...(this.circuits || {}), [nid]: nextObj };
    await this.#saveNodeCircuit(nid, nextObj);
    this.log(`[节点熔断] 已手动解除节点 ${nid} 的 IP 熔断`);
  }

  getNodeCircuitUntil(nodeId, now = Date.now()) {
    const until = Number((this.circuits && this.circuits[String(nodeId || '')]?.circuitUntil) || 0);
    return until > now ? until : 0;
  }

  onLeaderChange(fn) {
    this._onLeaderChange = fn;
  }

  async #probePublicIp() {
    for (const url of [
      'https://ip.3322.net',
      'https://api-ipv4.ip.sb/ip',
      'https://ipinfo.io/ip',
      'https://api.ipify.org?format=json',
    ]) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
        const text = (await res.text()).trim();
        if (text.startsWith('{')) {
          const j = JSON.parse(text);
          if (j.ip && /^\d+\.\d+\.\d+\.\d+$/.test(String(j.ip).trim())) return String(j.ip).trim();
        } else if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) {
          return text;
        }
      } catch { /* 忽略外网探测失败 */ }
    }
    return '';
  }

  #sampleCpuPct() {
    try {
      const cpus = os.cpus() || [];
      let idle = 0;
      let total = 0;
      for (const c of cpus) {
        const t = c.times || {};
        idle += t.idle || 0;
        total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.irq || 0) + (t.idle || 0);
      }
      const prev = this._prevCpuSample;
      this._prevCpuSample = { idle, total };
      if (!prev || total <= prev.total) return null;
      const dIdle = idle - prev.idle;
      const dTotal = total - prev.total;
      return Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
    } catch {
      return null;
    }
  }

  #sampleDisk() {
    try {
      if (typeof fs.statfsSync !== 'function') return null;
      const target = this.runtimeDir || process.cwd();
      const st = fs.statfsSync(target);
      const totalBytes = Number(st.blocks || 0) * Number(st.bsize || 0);
      const freeBytes = Number(st.bavail || st.bfree || 0) * Number(st.bsize || 0);
      if (totalBytes <= 0) return null;
      const totalGb = Math.round((totalBytes / (1024 ** 3)) * 10) / 10;
      const freeGb = Math.round((freeBytes / (1024 ** 3)) * 10) / 10;
      const usedPct = Math.max(0, Math.min(100, Math.round(((totalBytes - freeBytes) / totalBytes) * 100)));
      const mount = process.platform === 'win32' ? (path.parse(path.resolve(target)).root || 'C:\\').replace(/\\$/, '') : '/';
      return { diskFreeGb: freeGb, diskTotalGb: totalGb, diskUsedPct: usedPct, diskMount: mount };
    } catch {
      return null;
    }
  }

  setLocalServiceProbe(fn) {
    this._localServiceProbe = typeof fn === 'function' ? fn : null;
  }

  #buildHostInfo(svcSnapshot = null) {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const memGb = Math.round((totalMem / (1024 ** 3)) * 10) / 10;
    const freeMemGb = Math.round((freeMem / (1024 ** 3)) * 100) / 100;
    const memUsedPct = totalMem > 0 ? Math.max(0, Math.min(100, Math.round(((totalMem - freeMem) / totalMem) * 100))) : 0;
    const cpuUsedPct = this.#sampleCpuPct();
    const disk = this.#sampleDisk();

    const alerts = [];
    if (disk) {
      if (disk.diskFreeGb < 5 || disk.diskUsedPct >= 90) {
        alerts.push({ level: 'error', code: 'disk_critical', text: `磁盘告急(${disk.diskMount} 剩 ${disk.diskFreeGb}G)` });
      } else if (disk.diskFreeGb < 10 || disk.diskUsedPct >= 80) {
        alerts.push({ level: 'warning', code: 'disk_low', text: `磁盘偏紧(${disk.diskMount} 剩 ${disk.diskFreeGb}G)` });
      }
    }
    if (freeMemGb < 0.35 || memUsedPct >= 92) {
      alerts.push({ level: 'error', code: 'mem_critical', text: `内存紧张(剩 ${freeMemGb}G)` });
    } else if (freeMemGb < 0.55 || memUsedPct >= 85) {
      alerts.push({ level: 'warning', code: 'mem_high', text: `内存偏高(剩 ${freeMemGb}G)` });
    }
    if (cpuUsedPct != null) {
      if (cpuUsedPct >= 90) alerts.push({ level: 'error', code: 'cpu_critical', text: `CPU 满载(${cpuUsedPct}%)` });
      else if (cpuUsedPct >= 80) alerts.push({ level: 'warning', code: 'cpu_high', text: `CPU 偏高(${cpuUsedPct}%)` });
    }

    const drift = this.ipDriftAlert && (Date.now() - Number(this.ipDriftAlert.at || 0) < 2 * 3600_000)
      ? this.ipDriftAlert
      : null;

    return {
      hostname: os.hostname(),
      platform: `${os.platform()}-${os.arch()}`,
      cpus: os.cpus().length,
      memGb,
      freeMemGb,
      memUsedPct,
      cpuUsedPct,
      ...(disk || {}),
      alerts,
      localIp: getLocalIp(),
      publicIp: this.publicIp || '',
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      version: getServerVersion(),
      services: svcSnapshot || this._lastSvcSnapshot || null,
      ipDriftAlert: drift,
    };
  }

  async loadConfig() {
    if (!this.db) return this.config;
    try {
      const saved = await this.db.getSetting(CLUSTER_CONFIG_KEY, null);
      if (saved && typeof saved === 'object') {
        this.config = this.#enforceSafeConfig({ ...DEFAULT_CLUSTER_CONFIG, ...saved });
      }
    } catch { /* 保持当前配置 */ }
    return this.config;
  }

  #enforceSafeConfig(cfg = {}) {
    const out = { ...DEFAULT_CLUSTER_CONFIG, ...cfg };
    out.enabled = true;
    if (process.env.ALLOW_LOOSE_NODE_BINDING !== '1') {
      out.strictNodeBinding = true;
    }
    if (process.env.ALLOW_OFFLINE_FAILOVER !== '1') {
      out.offlineFailoverHours = 0;
    }
    out.autoEnableNewNode = false;
    out.perAccountMinGapSec = Math.max(120, Math.min(3600, Number(out.perAccountMinGapSec) || 300));
    out.rebindProtectMinutes = Math.max(15, Math.min(240, Number(out.rebindProtectMinutes) || 30));
    out.dispatchJitterMinSec = Math.max(2, Math.min(60, Number(out.dispatchJitterMinSec) || 3));
    out.dispatchJitterMaxSec = Math.max(out.dispatchJitterMinSec, Math.min(120, Number(out.dispatchJitterMaxSec) || 12));
    out.inspectDelayMinSec = Math.max(2, Math.min(30, Number(out.inspectDelayMinSec) || 2));
    out.inspectDelayMaxSec = Math.max(out.inspectDelayMinSec, Math.min(60, Number(out.inspectDelayMaxSec) || 6));
    out.nodeCircuitRiskThreshold = Math.max(1, Math.min(8, Number(out.nodeCircuitRiskThreshold) || 3));
    out.maxAccountSwitches = Math.max(1, Math.min(8, Number(out.maxAccountSwitches) || 5));
    out.defaultMaxAccounts = Math.max(1, Math.min(251, Number(out.defaultMaxAccounts) || 251));
    return out;
  }

  async updateConfig(patch = {}) {
    const next = { ...this.config };
    const boolKeys = ['enabled', 'autoReassignOnFailure', 'autoRestoreHomeNode', 'riskEscalationEnabled'];
    const numRanges = {
      defaultMaxConcurrency: [1, 10],
      defaultMaxAccounts: [1, 251],
      perAccountConcurrency: [1, 2],
      dispatchIntervalSec: [2, 60],
      maxAssignPerRound: [1, 16],
      dispatchJitterMinSec: [2, 60],
      dispatchJitterMaxSec: [3, 120],
      heartbeatTimeoutSec: [15, 300],
      leaseTimeoutMin: [5, 120],
      offlineFailoverHours: [0, 0],
      maxAccountSwitches: [1, 8],
      perAccountMinGapSec: [120, 3600],
      nodeCircuitWindowMin: [1, 60],
      nodeCircuitRiskThreshold: [1, 8],
      nodeCircuitCooldownMin: [5, 180],
      rebindProtectMinutes: [15, 240],
      videoTaskRetentionDays: [0, 365],
      outputFileRetentionDays: [0, 180],
      tempFileRetentionDays: [1, 30],
      cleanupIntervalHours: [1, 72],
      nurtureDelayMinSec: [1, 60],
      nurtureDelayMaxSec: [2, 120],
      inspectDelayMinSec: [2, 30],
      inspectDelayMaxSec: [4, 60],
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
    this.config = this.#enforceSafeConfig(next);
    if (this.db) await this.db.setSetting(CLUSTER_CONFIG_KEY, this.config);
    return this.config;
  }

  async init() {
    await this.loadConfig();
    const existingCount = await this.db.countClusterNodes();
    const existingSelf = await this.db.getClusterNode(this.nodeId);
    // 继承上次记录的公网 IP，立即探测当前公网 IP，感知重拨/换代理导致的 IP 漂移
    this.publicIp = String(existingSelf?.hostInfo?.publicIp || '');
    this.#probePublicIp().then((ip) => {
      if (ip && this.publicIp && ip !== this.publicIp) {
        this.#handlePublicIpDrift(this.publicIp, ip).catch(() => {});
      }
      if (ip) this.publicIp = ip;
    }).catch(() => {});
    // 首次升级部署（节点表为空）→ 当前主力机默认启用并自动认领历史未绑定账号；
    // 此后所有新增机器默认 enabled = autoEnableNewNode（默认 false，待管理员手动启用）。
    const isBootstrap = existingCount === 0 && !this.isConsoleOnly;
    const defaultEnabled = this.isConsoleOnly
      ? false
      : (existingSelf
          ? existingSelf.enabled
          : (isBootstrap ? true : Boolean(this.config.autoEnableNewNode)));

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
    if (this.isConsoleOnly) return false;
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
    if ((node.nodeId === this.nodeId && this.isConsoleOnly) || isConsoleOnlyNodeId(node.nodeId, node.nodeName)) {
      throw new Error(`节点「${node.nodeName}」为纯管理控制台，禁止绑定或运行账号`);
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

  async #handlePublicIpDrift(oldIp, newIp) {
    this.ipDriftAlert = { oldIp, newIp, at: Date.now() };
    this.log(`[集群安全] 检测到本机出口 IP 变化：${oldIp} → ${newIp}，正在触发本机账号新 IP 保护期`);
    if (typeof this._onIpChanged === 'function') {
      await this._onIpChanged({ nodeId: this.nodeId, oldIp, newIp }).catch(() => {});
    }
  }

  async heartbeat() {
    if (this._heartbeating) return;
    this._heartbeating = true;
    try {
      await this.loadConfig();
      if (typeof this._onSettingsSync === 'function') {
        await this._onSettingsSync().catch(() => {});
      }
      // 出口 IP 探测异步执行，绝不阻塞 15s 心跳主路径（避免外网抖动导致 35s Leader 租约误抢占或假离线）
      if (!this._ipProbing && (!this.publicIp || Date.now() - Number(this._lastPublicIpAt || 0) > 15 * 60_000)) {
        this._ipProbing = true;
        this._lastPublicIpAt = Date.now();
        this.#probePublicIp()
          .then(async (ip) => {
            if (ip) {
              if (this.publicIp && ip !== this.publicIp) {
                await this.#handlePublicIpDrift(this.publicIp, ip);
              }
              this.publicIp = ip;
            }
          })
          .catch(() => {})
          .finally(() => { this._ipProbing = false; });
      }
      const freshSelf = await this.db.getClusterNode(this.nodeId);
      const enabled = this.isConsoleOnly ? false : (freshSelf ? freshSelf.enabled : false);
      const draining = freshSelf ? freshSelf.status === 'draining' : false;
      const boundCount = await this.db.countBoundAccountsByNode(this.nodeId).catch(() => 0);

      // 仅「已启用、非排空、非纯控制台」的节点参与 Leader 竞选
      let nextLeader = false;
      if (enabled && !this.isConsoleOnly && !draining && this.config.enabled) {
        nextLeader = await this.db.tryAcquireLeaderLease(this.nodeId, 35_000).catch(() => false);
      }
      const leaderChanged = nextLeader !== this.isLeader;
      this.isLeader = nextLeader;

      let svcSnapshot = null;
      if (typeof this._localServiceProbe === 'function' && !this.isConsoleOnly) {
        svcSnapshot = await this._localServiceProbe().catch(() => null);
        if (svcSnapshot) this._lastSvcSnapshot = svcSnapshot;
      }

      this.selfNode = await this.db.upsertClusterNode({
        nodeId: this.nodeId,
        nodeName: freshSelf?.nodeName || this.nodeName,
        hostInfo: this.#buildHostInfo(svcSnapshot),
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

      // 全量摘要同步（消除跨机时钟偏差：比对 total / maxUpdatedAt / sumUpdated / invalidCount / disabledCount / stateHash / runtimeMaxUpdated）
      if (this._onBindingSync && typeof this.db.getDoubaoAccountSyncDigest === 'function') {
        const digest = await this.db.getDoubaoAccountSyncDigest().catch(() => null);
        if (digest) {
          const prev = this._lastAccountDigest;
          this._lastAccountDigest = digest;
          const accChanged = !prev
            || prev.total !== digest.total
            || prev.maxUpdatedAt !== digest.maxUpdatedAt
            || prev.sumUpdated !== digest.sumUpdated
            || prev.invalidCount !== digest.invalidCount
            || prev.disabledCount !== digest.disabledCount
            || prev.stateHash !== digest.stateHash;
          const rtChanged = !prev || prev.runtimeMaxUpdated !== digest.runtimeMaxUpdated;
          if (accChanged) {
            if (prev) this.log(`[集群] 检测到账号库更新（total=${digest.total}, hash=${digest.stateHash}），自动增量同步本机内存`);
            await this._onBindingSync(prev, digest).catch(() => {});
          }
          if (accChanged || rtChanged) {
            this._lastRuntimeSyncAt = Date.now();
            if (this._onRuntimeSync) await this._onRuntimeSync(prev, digest).catch(() => {});
          }
        }
      } else if (this._getLocalBoundCount && this._onBindingSync) {
        const localCount = this._getLocalBoundCount(this.nodeId);
        if (localCount !== boundCount) {
          this.log(`[集群] 检测到本机绑定账号数变化（内存 ${localCount} / DB ${boundCount}），自动同步账号列表`);
          await this._onBindingSync().catch(() => {});
        }
      }
      // 兜底同步间隔放宽至 5 分钟（平时已由 15s 摘要中的 runtimeMaxUpdated 精确增量触发，避免 6 机反复全表拉取打满 PG 带宽）
      if (this._onRuntimeSync && Date.now() - Number(this._lastRuntimeSyncAt || 0) > 300_000) {
        this._lastRuntimeSyncAt = Date.now();
        await this._onRuntimeSync(this._lastAccountDigest, this._lastAccountDigest).catch(() => {});
      }
    } catch (e) {
      this.log(`[集群] 心跳上报异常：${e.message}`);
    } finally {
      this._heartbeating = false;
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
    await this.#loadCircuits();
    const [nodes, counts] = await Promise.all([
      this.db.listClusterNodes(),
      this.db.countBoundAccountsByNode().catch(() => ({})),
    ]);
    const now = Date.now();
    const timeoutMs = (this.config.heartbeatTimeoutSec || 45) * 1000;
    const localVer = getServerVersion();
    let expectedHash = localVer.codeHash;
    let expectedBuiltAt = Number(localVer.builtAt || 0);
    for (const n of nodes) {
      const online = n.lastHeartbeatAt > 0 && (now - n.lastHeartbeatAt) <= timeoutMs;
      const v = n.hostInfo?.version;
      if (online && v?.codeHash && Number(v.builtAt || 0) > expectedBuiltAt) {
        expectedBuiltAt = Number(v.builtAt || 0);
        expectedHash = v.codeHash;
      }
    }
    return nodes.map((n) => {
      const ageSec = n.lastHeartbeatAt ? Math.max(0, Math.round((now - n.lastHeartbeatAt) / 1000)) : 9999;
      const online = n.lastHeartbeatAt > 0 && (now - n.lastHeartbeatAt) <= timeoutMs;
      const circuitUntil = this.getNodeCircuitUntil(n.nodeId, now);
      const isConsoleOnly = (n.nodeId === this.nodeId && this.isConsoleOnly) || isConsoleOnlyNodeId(n.nodeId, n.nodeName);
      const effectiveEnabled = isConsoleOnly ? false : Boolean(n.enabled);
      const nodeVer = n.nodeId === this.nodeId ? localVer : (n.hostInfo?.version || null);
      const versionMismatch = Boolean(online && expectedHash && (!nodeVer?.codeHash || nodeVer.codeHash !== expectedHash));
      return {
        ...n,
        enabled: effectiveEnabled,
        isConsoleOnly,
        isSelf: n.nodeId === this.nodeId,
        online,
        heartbeatAgeSec: ageSec,
        circuitUntil,
        circuitRemainingMin: circuitUntil > now ? Math.max(1, Math.ceil((circuitUntil - now) / 60_000)) : 0,
        version: nodeVer,
        expectedCodeHash: expectedHash,
        versionMismatch,
        displayStatus: !online
          ? 'offline'
          : (isConsoleOnly
              ? 'console_only'
              : (!effectiveEnabled ? 'pending_enable' : (circuitUntil > now ? 'circuit_open' : (n.status === 'draining' ? 'draining' : 'online')))),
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

module.exports = { ClusterManager, DEFAULT_CLUSTER_CONFIG, CLUSTER_CONFIG_KEY, isConsoleOnlyNodeId };
