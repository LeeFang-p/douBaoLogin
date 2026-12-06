'use strict';

/**
 * 批量接码执行器：并发 worker 池（不同手机号并行）。
 *
 * 每个任务 = 一个号码（COM 口 + 手机号 + 接码链接），目标：该号 29 个飞书号全部登录：
 *   1. App 登录链路：发验证码 → 接码 → 校验 → 该号下已有账号全量入库（1 条短信）
 *   2. 不足 29 → 网页注册链路（ug_register）逐个补齐新飞书号（每轮 1 条短信）
 *   3. 满 29 才算导入完成 → 选定带会话密钥的号 → 豆包二维码自动扫码授权 → 豆包 CK 落库
 *
 * 风控策略：
 *   - 全局发码限速（SMS_GLOBAL_GAP_MS，跨任务/跨轮次生效）
 *   - 同号两轮之间冷却（ROUND_DELAY_MS + 随机抖动）
 *   - 4233 / 频繁 → 单轮退避重试（RISK_BACKOFF_MS），重试耗尽才整任务失败
 *   - 连续多轮注册无新增 → 提前中止，避免空烧短信
 */

const path = require('node:path');
const fsp = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { FeishuPassport, parseFeishuUsers } = require('./feishu-login');
const { FeishuQrLogin } = require('./feishu-qr-login');
const { FeishuWebRegister } = require('./feishu-web-register');
const { QrLoginManager } = require('./qr-login');
const { closeSharedTransport } = require('./browser-transport');
const { SmsReceiver } = require('./sms-receiver');
const { LoginError, PassportClient, describeUser } = require('./passport');

const FEISHU_TARGET = 29; // 每手机号飞书号目标（1 个号登录满 29 个才算完成导入）
const TASK_DELAY_MS = Number(process.env.BATCH_TASK_DELAY_MS || 8000);
const RISK_BACKOFF_MS = Number(process.env.BATCH_RISK_BACKOFF_MS || 90000);
const BATCH_CONCURRENCY = Math.max(1, Math.min(30, Number(process.env.BATCH_CONCURRENCY || 3)));
const SMS_GLOBAL_GAP_MS = Number(process.env.BATCH_SMS_GAP_MS || 6000); // 全局发码最小间隔
const ROUND_DELAY_MS = Number(process.env.BATCH_ROUND_DELAY_MS || 15000); // 同号两轮之间冷却
const ROUND_MAX_RETRY = Number(process.env.BATCH_ROUND_RETRY || 3); // 单轮最大重试
const REGISTER_STALL_LIMIT = 2; // 连续 N 轮注册无新增 → 提前中止
const TASK_MAX_RETRIES = 3;     // 任务级失败自动重试次数（0 = 不重试）
const TASK_RETRY_DELAY_MS = Number(process.env.BATCH_TASK_RETRY_DELAY_MS || 10 * 60_000); // 重试冷却：10 分钟（风控类错误叠加 90s 退避）
const REG_ACCOUNTS_PER_PROXY = Math.max(1, Number(process.env.BATCH_REG_PER_PROXY || 4)); // 代理注册：每组最多共用 4 个号
const REG_PROXY_MAX_AGE_MS = Math.max(30_000, Number(process.env.BATCH_REG_PROXY_MAX_AGE_MS || 90_000)); // 单代理最长持有时限：90s（即使未满 4 号，到期也主动换新 IP）

const NON_FRESH_GRACE_MS = 15 * 60 * 1000; // 注册时间早于本次发码超过 15 分钟即判定为历史老号（非首次新号）

function maskProxyUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
  } catch {
    return String(value || '').replace(/\/\/[^@]*@/, '//***@');
  }
}

function fmtCnTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  } catch {
    return '';
  }
}

function parseSmsLink(link) {
  const url = String(link || '').trim();
  if (!url) throw new LoginError('接码链接为空', 'NO_SMS_LINK');
  const u = new URL(url);
  const token = u.pathname.replace(/^\/+|\/+$/g, '');
  if (!token) throw new LoginError(`接码链接缺少令牌：${url}`, 'BAD_SMS_LINK');
  return { baseUrl: u.origin, token };
}

class BatchRunner extends EventEmitter {
  constructor({ db, projectRoot, cookieDir, feishuStore, loginRecords, accountStore, proxyPool = null, logger = () => {} } = {}) {
    super();
    this.db = db;
    this.projectRoot = projectRoot;
    this.cookieDir = cookieDir;
    this.feishuStore = feishuStore;
    this.loginRecords = loginRecords;
    this.accountStore = accountStore;
    this.proxyPool = proxyPool; // 飞书 HTTP 链路的代理来源（豆包扫码浏览器不走短效代理）
    this.log = logger;
    this.queue = [];          // 待执行任务
    this.currents = new Set(); // 并发执行中的任务
    this.running = false;
    this.stopped = false;
    this.concurrency = BATCH_CONCURRENCY; // 运行中可通过 setConcurrency 动态调整
    this.activeWorkers = 0;   // 存活 worker 数
    this.lastSmsAt = 0;       // 全局发码限速时间戳
    this.regBlockedPhones = new Set(); // 已确认注册受限（名额满/需实名）的手机号，重试时跳过登录/注册直接收尾（持久化见 #restoreHistory）
    this.regProxy = {
      active: false,
      proxy: '',
      usedCount: 0,
      maxPerProxy: REG_ACCOUNTS_PER_PROXY,
      acquiredAt: 0,
      expiresAt: 0,
      switchCount: 0,
      riskTriggered: false,
      lastError: '',
      updatedAt: 0,
    };
    this._regProxyLock = Promise.resolve();
    this.history = [];        // 已完成任务快照（供状态接口，重启后从 DB 恢复）
    this.#restoreHistory().catch((e) => this.log(`[批量] 历史恢复失败：${e.message}`));
  }

  /** 从数据库恢复历史任务列表（服务重启不丢明细），并把未完成任务自动续跑。 */
  async #restoreHistory() {
    try {
      // 恢复上次保存的并发设置（重启不再退回默认值）
      const savedConc = await this.db.getSetting('batch_concurrency', null).catch(() => null);
      if (savedConc) {
        this.concurrency = Math.max(1, Math.min(30, Math.round(Number(savedConc) || BATCH_CONCURRENCY)));
        this.log(`[批量] 已恢复并发设置：${this.concurrency} 路`);
        this.proxyPool?.setBatchConcurrency?.(this.concurrency); // 代理池按并发自适应 IP 条数
      }
      // 双机分片：设置 BATCH_SHARD_TOTAL=2 后，本机只认领 id % 2 === BATCH_SHARD_INDEX 的任务，
      // 两台机器连同一个数据库也不会抢单/重复注册（0 号机认领偶数 id，1 号机认领奇数 id）
      this.shardTotal = Math.max(1, Math.round(Number(process.env.BATCH_SHARD_TOTAL) || 1));
      this.shardIndex = Math.max(0, Math.round(Number(process.env.BATCH_SHARD_INDEX) || 0)) % this.shardTotal;
      if (this.shardTotal > 1) {
        this.log(`[批量] 分片模式：本机只处理 id % ${this.shardTotal} === ${this.shardIndex} 的任务`);
      }
      // 恢复「注册受限手机号」名单：重启后不再对已确认 4401/需实名的手机号空烧短信
      const savedBlocked = await this.db.getSetting('batch_regblocked_phones', []).catch(() => []);
      if (Array.isArray(savedBlocked)) {
        for (const p of savedBlocked) this.regBlockedPhones.add(String(p).replace(/\D/g, ''));
        if (this.regBlockedPhones.size) {
          this.log(`[批量] 已恢复注册受限名单：${this.regBlockedPhones.size} 个手机号（重试时跳过登录/注册直接收尾）`);
        }
      }
      const rows = (await this.db.listTasks(100)).reverse();
      const resume = [];
      this.history = [];
      for (const row of rows) {
        // 分片模式下跳过不属于本机的任务：不续跑、不改状态，留给另一台机器处理
        if (this.shardTotal > 1 && row.id % this.shardTotal !== this.shardIndex) continue;
        // 被重启打断的 running 任务同样恢复（预检机制让重跑很便宜，不会浪费已入库进度）
        const status = row.status === 'running' ? 'pending' : row.status;
        const snap = {
          id: row.id, com: row.com, phone: row.phone,
          smsUrl: row.sms_base ? `${row.sms_base}/${row.sms_token}` : '',
          status, stage: row.stage, message: row.message,
          feishuUserId: row.feishu_user_id || '', doubaoUserId: row.doubao_user_id || '',
          feishuSaved: row.feishu_saved || 0, feishuTarget: FEISHU_TARGET,
          doubaoSaved: row.doubao_saved || 0, doubaoTarget: row.feishu_saved || FEISHU_TARGET,
          extra: (row.extra && typeof row.extra === 'object') ? row.extra : {},
          logs: (row.logs || []).slice(-40),
          createdAt: row.created_at, finishedAt: row.updated_at,
        };
        if (status === 'pending' || status === 'retrying') {
          // 未完成任务：重建为可执行的完整任务对象，重新入队并自动启动 worker
          resume.push({
            id: row.id, com: row.com, phone: row.phone,
            smsBase: row.sms_base || '', smsToken: row.sms_token || '',
            smsUrl: snap.smsUrl, source: 'batch',
            status: 'pending', stage: '', message: '服务重启，自动续跑',
            extra: snap.extra || {},
            logs: snap.logs, createdAt: row.created_at,
            startedAt: 0, finishedAt: 0, stageTimes: {},
            feishuSaved: row.feishu_saved || 0, feishuTarget: FEISHU_TARGET,
            doubaoSaved: row.doubao_saved || 0, doubaoTarget: snap.doubaoTarget,
            round: row.round || 0, retries: row.retries || 0,
            feishuUserId: snap.feishuUserId, doubaoUserId: snap.doubaoUserId,
          });
          await this.db.updateTask(row.id, { status: 'pending', message: '服务重启，自动续跑' }).catch(() => {});
        } else {
          this.history.unshift(snap);
        }
      }
      if (resume.length) {
        // 全局降载保护：runtime/keepalive.paused 存在时（用户手动暂停保活/批量期间），
        // 服务重启不自动续跑未完成批量任务，避免一启动项目就起一堆浏览器把电脑卡死。
        // 任务明细已恢复，用户需要时 POST /api/batch/start 手动续跑即可。
        const pauseFlag = path.join(this.projectRoot, 'runtime', 'keepalive.paused');
        let paused = false;
        try { paused = await fsp.access(pauseFlag).then(() => true).catch(() => false); } catch { /* noop */ }
        if (paused) {
          this.log(`[批量] 检测到全局暂停标记，${resume.length} 个未完成任务不自动续跑（可手动 POST /api/batch/start）`);
        } else {
          this.queue.push(...resume);
          this.log(`[批量] 服务重启：自动续跑 ${resume.length} 个未完成任务`);
          this.start();
        }
      }
    } catch {
      this.history = [];
    }
  }

  /** 解析并登记批量任务（号码行 "COM17 13291271597" + 接码链接按行配对）。 */
  async addTasks({ phones = [], links = [], source = 'batch' } = {}) {
    if (!phones.length) throw new LoginError('没有可执行的号码', 'NO_PHONES');
    if (!links.length) throw new LoginError('没有接码链接', 'NO_LINKS');
    const created = [];
    for (let i = 0; i < phones.length; i++) {
      const p = phones[i];
      const link = links.length === 1 ? links[0] : links[i % links.length];
      const { baseUrl, token } = parseSmsLink(link);
      const id = await this.db.insertTask({ com: p.com, phone: p.phone, smsBase: baseUrl, smsToken: token });
      const task = {
        id, com: p.com, phone: p.phone, smsBase: baseUrl, smsToken: token, source,
        smsUrl: `${baseUrl}/${token}`,
        status: 'pending', stage: '', message: '', logs: [],
        createdAt: Date.now(), startedAt: 0, finishedAt: 0, stageTimes: {},
        feishuUserId: '', feishuName: '', doubaoUserId: '', doubaoName: '',
        cookieFile: '', cookieCount: 0,
        feishuSaved: 0, feishuTarget: FEISHU_TARGET, doubaoSaved: 0, doubaoTarget: 1, round: 0, extra: {},
      };
      this.queue.push(task);
      await this.db.updateTask(id, { status: 'pending' });
      created.push(task);
    }
    this.log(`[批量] 已登记 ${created.length} 个任务（并发 ${this.concurrency} 路）`);
    this.#emitStatus();
    return created;
  }

  /** 启动队列（幂等）：并发 worker 池，不同手机号并行。 */
  start() {
    if (this.running && !this.stopped) return { ok: true, running: true, concurrency: this.concurrency };
    this.running = true;
    this.stopped = false;
    this.#syncWorkers();
    return { ok: true, running: true, concurrency: this.concurrency };
  }

  /** 按目标并发数增补 worker（运行中调整并发立即生效）。 */
  #syncWorkers() {
    if (!this.running || this.stopped) return;
    // 需要的 worker 数 = 存活数 + 排队数（每个 worker 同一时刻只处理 1 个任务），
    // 上限 = concurrency。旧公式 max(queue.length, activeWorkers) 在「worker 忙 + 队列有任务」时
    // 永远不补新 worker，导致排队任务饿死（COM12 案例）。
    const desired = Math.max(1, Math.min(this.concurrency, this.activeWorkers + this.queue.length));
    while (this.activeWorkers < desired) {
      this.activeWorkers++;
      this.#worker(this.activeWorkers)
        .catch((e) => this.log(`[批量·W${this.activeWorkers}] worker 异常退出：${e.message || e}`))
        .finally(() => {
          this.activeWorkers--;
          this.#maybeFinish();
        });
    }
  }

  /** 队列收尾：worker 全部退出且无待执行任务 → 结束本轮。 */
  #maybeFinish() {
    if (!this.running) return;
    if (this.stopped) {
      // 停止后等在途任务自然退出，全部退出才算收尾
      if (this.activeWorkers === 0) {
        this.running = false;
        this.currents.clear();
        this.#emitStatus();
        this.emit('done');
      }
      return;
    }
    if (this.activeWorkers === 0 && this.queue.length === 0) {
      this.running = false;
      this.currents.clear();
      this.#emitStatus();
      this.emit('done');
    } else {
      this.#syncWorkers();
    }
  }

  /** 运行中动态调整并发（1~30 路），并持久化到 DB（重启后保持）。 */
  setConcurrency(n) {
    const v = Math.max(1, Math.min(30, Math.round(Number(n) || 0)));
    if (!v) return { ok: false, concurrency: this.concurrency };
    this.concurrency = v;
    this.proxyPool?.setBatchConcurrency?.(v); // 代理池按并发自适应 IP 条数
    this.db.setSetting('batch_concurrency', v).catch(() => {});
    this.log(`[批量] 并发调整为 ${v} 路`);
    this.#syncWorkers();
    this.#emitStatus();
    return { ok: true, concurrency: this.concurrency };
  }

  /** 停止：清空队列并中止所有执行中的任务（同步将排队与在途任务落盘为 stopped）。 */
  stop() {
    this.stopped = true;
    const queued = this.queue;
    this.queue = [];
    for (const t of queued) {
      this.#setTask(t, { status: 'stopped', message: '手动停止' });
      this.history = [this.#snapshot(t), ...this.history].slice(0, 200);
    }
    for (const t of this.currents) {
      this.#setTask(t, { status: 'stopped', message: '手动停止' });
    }
    this.log('[批量] 已停止');
    this.#emitStatus();
    return { ok: true };
  }

  /** 清空任务列表（内存快照 + 数据库记录）。 */
  async clearHistory() {
    this.history = [];
    try {
      await this.db.clearTasks();
      this.log('[批量] 任务列表已清空');
    } catch (e) {
      this.log(`[批量] 清空任务记录失败：${e.message}`);
    }
    this.#emitStatus();
    return { ok: true };
  }

  /**
   * 删除任务（支持批量）。执行中/排队中的任务不允许删；
   * 其余（成功/失败/停止/重试等待）从内存快照与 PG 中一并移除。
   */
  async deleteTasks(ids) {
    const want = new Set((Array.isArray(ids) ? ids : [ids]).map((n) => Number(n)).filter(Number.isInteger));
    const blocked = [];
    // 内存态：队列与执行中的任务受保护
    for (const id of want) {
      const inQueue = this.queue.some((t) => t.id === id);
      const inCurrents = [...this.currents].some((t) => t.id === id);
      if (inQueue || inCurrents) blocked.push(id);
    }
    const deletable = [...want].filter((id) => !blocked.includes(id));
    let removed = 0;
    if (deletable.length) {
      try {
        removed = await this.db.deleteTasks(deletable);
      } catch (e) {
        this.log(`[批量] 删除任务失败：${e.message}`);
      }
      const set = new Set(deletable);
      this.history = this.history.filter((h) => !set.has(h.id));
      this.log(`[批量] 已删除 ${deletable.length} 个任务记录${blocked.length ? `（${blocked.length} 个执行中不可删）` : ''}`);
    }
    this.#emitStatus();
    return { ok: true, removed, blocked };
  }

  status() {
    const tasks = [
      ...[...this.currents].map((t) => this.#snapshot(t)),
      ...this.queue.map((t) => this.#snapshot(t)),
      ...this.history,
    ];
    const done = tasks.filter((t) => t.status === 'success').length;
    const nonFreshCount = tasks.filter((t) => t.status === 'non_fresh').length;
    const failed = tasks.filter((t) => ['failed', 'stopped'].includes(t.status)).length;
    return {
      // 停止后立即对前端上报空闲（在途任务自然退出期间不算执行中）
      running: this.running && !this.stopped,
      stopping: this.running && this.stopped,
      concurrency: this.concurrency,
      feishuTarget: FEISHU_TARGET,
      total: tasks.length,
      done,
      nonFreshCount,
      failed,
      pending: tasks.filter((t) => ['pending', 'queued', 'retrying'].includes(t.status)).length,
      regProxy: {
        active: Boolean(this.regProxy.active || this.proxyPool?.config?.enabled),
        riskTriggered: Boolean(this.regProxy.riskTriggered),
        usedCount: this.regProxy.usedCount || 0,
        maxPerProxy: REG_ACCOUNTS_PER_PROXY,
        ageSec: this.regProxy.proxy && this.regProxy.acquiredAt ? Math.round((Date.now() - this.regProxy.acquiredAt) / 1000) : 0,
        maxAgeSec: Math.round(REG_PROXY_MAX_AGE_MS / 1000),
        switchCount: this.regProxy.switchCount || 0,
        hasProxy: Boolean(this.regProxy.proxy),
        proxyMasked: this.regProxy.proxy ? maskProxyUrl(this.regProxy.proxy) : '',
        lastError: this.regProxy.lastError || '',
      },
      tasks,
    };
  }

  #snapshot(t) {
    const now = Date.now();
    const elapsed = t.startedAt
      ? ((t.finishedAt || now) - t.startedAt)
      : 0;
    return {
      id: t.id, com: t.com, phone: t.phone, smsUrl: t.smsUrl || '',
      status: t.status, stage: t.stage, message: t.message,
      feishuUserId: t.feishuUserId || '', feishuName: t.feishuName || '',
      doubaoUserId: t.doubaoUserId || '', doubaoName: t.doubaoName || '',
      cookieFile: t.cookieFile || '', cookieCount: t.cookieCount || 0,
      feishuSaved: t.feishuSaved || 0, feishuTarget: t.feishuTarget || FEISHU_TARGET,
      doubaoSaved: t.doubaoSaved || 0, doubaoTarget: t.doubaoTarget || 1,
      round: t.round || 0,
      retries: t.retries || 0,
      extra: t.extra || {},
      createdAt: t.createdAt || 0, startedAt: t.startedAt || 0,
      finishedAt: t.finishedAt || 0, elapsed, stageTimes: t.stageTimes || {},
      logs: (t.logs || []).slice(-40),
    };
  }

  #emitStatus() {
    this.emit('status', this.status());
  }

  #setTask(task, patch, logLine) {
    // 阶段切换时记录时间戳（供前端展示逐阶段用时）
    if (patch.stage && patch.stage !== task.stage) {
      task.stageTimes = { ...(task.stageTimes || {}), [patch.stage]: Date.now() };
    }
    if (patch.status === 'running' && !task.startedAt) task.startedAt = Date.now();
    if (['success', 'failed', 'stopped', 'non_fresh'].includes(patch.status) && !task.finishedAt) {
      task.finishedAt = Date.now();
    }
    Object.assign(task, patch);
    if (logLine) {
      task.logs = [...(task.logs || []), logLine].slice(-500);
      this.log(`[批量#${task.id}·${task.com}] ${logLine.replace(/^\[[^\]]*\]\s*/, '')}`);
    }
    const dbPatch = { logs: task.logs };
    const keyMap = { feishuSaved: 'feishu_saved', doubaoSaved: 'doubao_saved' };
    for (const [k, v] of Object.entries(patch)) dbPatch[keyMap[k] || k] = v;
    this.db.updateTask(task.id, dbPatch).catch((e) => this.log(`[批量#${task.id}] 落库失败：${e.message}`));
    this.#emitStatus();
  }

  /** 并发 worker：从队列取任务直到清空或停止。 */
  async #worker(workerIdx) {
    while (!this.stopped) {
      // 并发被调低时，多余 worker 自动退出
      if (this.activeWorkers > this.concurrency) break;
      const task = this.queue.shift();
      if (!task) break;
      this.currents.add(task);
      let retrying = false;
      try {
        await this.#runTask(task);
      } catch (err) {
        const isRisk = err.code === 'RISK_CONTROL';
        // 任务级自动重试：失败后进重试队列（风控错误叠加 90s 退避），重试耗尽才判失败
        const canRetry =
          !this.stopped &&
          (task.retries || 0) < TASK_MAX_RETRIES &&
          !['LOGIN_LIMIT_EXCEEDED', 'STOPPED', 'NON_FRESH_ACCOUNT', 'NODE_DISABLED', 'NODE_LIMIT_REACHED'].includes(err.code);
        if (canRetry) {
          retrying = true;
          task.retries = (task.retries || 0) + 1;
          const delay = isRisk ? RISK_BACKOFF_MS + TASK_RETRY_DELAY_MS : TASK_RETRY_DELAY_MS;
          this.#setTask(task, {
            status: 'retrying',
            stage: '',
            message: `第 ${task.retries}/${TASK_MAX_RETRIES} 次失败，${Math.round(delay / 1000)}s 后自动重试`,
          }, `[重试] ${err.message || err} → ${Math.round(delay / 1000)}s 后第 ${task.retries + 1} 次尝试`);
          setTimeout(() => {
            if (this.stopped) return;
            task.status = 'pending';
            task.startedAt = 0;
            task.finishedAt = 0;
            this.queue.push(task);
            this.#emitStatus();
            this.start();
          }, delay);
        } else {
          this.#setTask(task, {
            status: 'failed',
            message: err.message || String(err),
          }, `[失败] ${err.message || err}`);
          if (isRisk) {
            this.log(`[批量·W${workerIdx}] 触发飞书风控，退避 ${RISK_BACKOFF_MS / 1000}s 后继续`);
            await sleep(RISK_BACKOFF_MS);
          }
        }
      }
      this.currents.delete(task);
      if (!retrying) {
        this.history = [this.#snapshot(task), ...this.history].slice(0, 200);
        if (this.queue.length && !this.stopped) await sleep(TASK_DELAY_MS);
      }
    }
  }

  /** 全局发码限速：任意两个任务的发码动作之间至少间隔 SMS_GLOBAL_GAP_MS。 */
  async #throttleSms() {
    const wait = this.lastSmsAt + SMS_GLOBAL_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastSmsAt = Date.now();
  }

  // ---------------- 流程开关（是否注册豆包 / 先豆包后飞书 / 是否注册飞书） ----------------

  /** 读取流程开关（默认开启原生豆包新号接码 + 非新号拦截 + 触发风控自动切代理；改开关对后续任务立即生效）。 */
  async getFlowSettings() {
    const [doubaoFirst, registerDoubao, registerFeishu, rejectNonFresh, registerProxyOnRisk, registerUseProxy] = await Promise.all([
      this.db.getSetting('flow_doubao_first', true),
      this.db.getSetting('flow_register_doubao', true),
      this.db.getSetting('flow_register_feishu', false),
      this.db.getSetting('flow_reject_non_fresh', true),
      this.db.getSetting('flow_register_proxy_on_risk', true),
      this.db.getSetting('flow_register_use_proxy', false),
    ]);
    return {
      doubaoFirst: doubaoFirst !== false,
      registerDoubao: registerDoubao !== false,
      registerFeishu: registerFeishu === true,
      rejectNonFresh: rejectNonFresh !== false,
      registerProxyOnRisk: registerProxyOnRisk !== false,
      registerUseProxy: registerUseProxy === true,
    };
  }

  /** 保存流程开关（含依赖约束：先豆包需开启豆包注册；两者不可同时关闭）。 */
  async setFlowSettings(patch = {}) {
    const next = { ...(await this.getFlowSettings()) };
    for (const k of ['doubaoFirst', 'registerDoubao', 'registerFeishu', 'rejectNonFresh', 'registerProxyOnRisk', 'registerUseProxy']) {
      if (k in patch) next[k] = patch[k] === true;
    }
    if (next.doubaoFirst) next.registerDoubao = true; // 「先豆包」隐含要求执行豆包注册
    if (!next.registerDoubao && !next.registerFeishu) next.registerDoubao = true; // 兜底：不允许全关
    await Promise.all([
      this.db.setSetting('flow_doubao_first', next.doubaoFirst),
      this.db.setSetting('flow_register_doubao', next.registerDoubao),
      this.db.setSetting('flow_register_feishu', next.registerFeishu),
      this.db.setSetting('flow_reject_non_fresh', next.rejectNonFresh),
      this.db.setSetting('flow_register_proxy_on_risk', next.registerProxyOnRisk),
      this.db.setSetting('flow_register_use_proxy', next.registerUseProxy),
    ]);
    if (!next.registerUseProxy && !this.proxyPool?.config?.enabled) {
      this.regProxy.active = false;
    }
    this.log(`[批量] 流程开关已更新：注册豆包=${next.registerDoubao} · 先豆包后飞书=${next.doubaoFirst} · 注册飞书=${next.registerFeishu} · 非新号拦截=${next.rejectNonFresh} · 风控切代理=${next.registerProxyOnRisk} · 全程代理=${next.registerUseProxy}`);
    return next;
  }

  #isRiskOrFreqError(err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || err || '');
    return code === 'RISK_CONTROL'
      || code === 'RATE_LIMIT'
      || /error_code=7|访问太频繁|请稍后再试|1206|2046|2156|风控/i.test(msg);
  }

  /**
   * 为原生豆包注册分配代理（最多 4 个号共用 1 个代理 IP + 有效时间限制，先到先换）：
   *   - 未满 4 个号、未超持有时间上限（默认 90s 或接近官方 expire_time）、且非强制轮换时复用并计数 +1；
   *   - 满 4 个号、时间到期、或触发风控/代理失效时，自动从代理池拉取新 IP 并重置计时与计数。
   */
  #acquireRegProxy({ forceRotate = false, staleProxy = '' } = {}) {
    const run = async () => {
      if (!this.proxyPool) {
        this.regProxy.lastError = '代理池未初始化';
        return '';
      }
      const now = Date.now();
      const ageMs = this.regProxy.acquiredAt ? (now - this.regProxy.acquiredAt) : 0;
      const pastExpire = Boolean(this.regProxy.expiresAt && now >= this.regProxy.expiresAt - 25_000);
      const timedOut = Boolean(this.regProxy.proxy) && (ageMs >= REG_PROXY_MAX_AGE_MS || pastExpire);
      const sameStale = staleProxy && this.regProxy.proxy === staleProxy;
      const canReuseCurrent = Boolean(this.regProxy.proxy)
        && !forceRotate
        && !sameStale
        && !timedOut
        && this.regProxy.usedCount < REG_ACCOUNTS_PER_PROXY;

      if (canReuseCurrent) {
        this.regProxy.usedCount += 1;
        this.regProxy.updatedAt = now;
        this.#emitStatus();
        return this.regProxy.proxy;
      }
      if (staleProxy && this.regProxy.proxy && this.regProxy.proxy !== staleProxy && !timedOut && this.regProxy.usedCount < REG_ACCOUNTS_PER_PROXY) {
        this.regProxy.usedCount += 1;
        this.regProxy.updatedAt = now;
        this.#emitStatus();
        return this.regProxy.proxy;
      }
      if (timedOut && !forceRotate && !sameStale) {
        this.log(`[代理轮换] 代理 ${maskProxyUrl(this.regProxy.proxy)} 已持有 ${Math.round(ageMs / 1000)}s（已用 ${this.regProxy.usedCount}/${REG_ACCOUNTS_PER_PROXY} 号），未满也按时限更换新 IP`);
      }
      if (forceRotate && this.regProxy.proxy) {
        this.proxyPool.reportFailure?.(this.regProxy.proxy);
      }
      const nextProxy = await this.proxyPool.acquire({ ignoreDisabled: true }).catch(() => '');
      if (nextProxy) {
        const meta = this.proxyPool.getProxyMeta?.(nextProxy);
        if (nextProxy !== this.regProxy.proxy) this.regProxy.switchCount += 1;
        this.regProxy.proxy = nextProxy;
        this.regProxy.usedCount = 1;
        this.regProxy.acquiredAt = meta?.addedAt || Date.now();
        this.regProxy.expiresAt = meta?.expiresAt || 0;
        this.regProxy.active = true;
        this.regProxy.lastError = '';
        this.regProxy.updatedAt = Date.now();
        this.log(`[代理池·4号/限时] 注册分配代理 ${maskProxyUrl(nextProxy)}（第 ${this.regProxy.switchCount} 组 · 1/${REG_ACCOUNTS_PER_PROXY}）`);
        this.#emitStatus();
        return nextProxy;
      }
      const diag = this.proxyPool.getDiagnostics?.() || {};
      this.regProxy.proxy = '';
      this.regProxy.usedCount = 0;
      this.regProxy.acquiredAt = 0;
      this.regProxy.expiresAt = 0;
      this.regProxy.lastError = diag.lastAuthError
        || diag.lastError
        || (this.proxyPool.config?.mode === 'api' && !this.proxyPool.config?.apiUrl ? '未配置代理 API 提取链接' : '代理池暂无可用 IP');
      this.regProxy.updatedAt = Date.now();
      this.#emitStatus();
      return '';
    };
    const next = this._regProxyLock.then(run, run);
    this._regProxyLock = next.catch(() => {});
    return next;
  }

  #jarToJson(jar) {
    return typeof jar?.toJSON === 'function' ? jar.toJSON() : { ...(jar || {}) };
  }

  /** 单轮失败退避：风控/频控长退避，其它短退避。 */
  async #roundBackoff(task, err, attempt, label) {
    const risk = err.code === 'RISK_CONTROL' || err.code === 'RATE_LIMIT';
    // 1206 发码频控：8 秒急重试只会继续撞 1206，按风控级别退避
    const freq = String(err.message || '').includes('太频繁') || String(err.message || '').includes('1206');
    const wait = risk || freq ? RISK_BACKOFF_MS : 8000;
    this.#setTask(task, {}, `[重试] ${label}第 ${attempt} 次失败（${err.code || 'ERROR'}），`
      + `${risk || freq ? `风控/频控退避 ${Math.round(wait / 1000)}s` : `${wait / 1000}s`} 后重试`);
    await sleep(wait);
  }

  /** 接码等待（统一参数）。 */
  #waitSms(sms, task, since, label) {
    return sms.waitForCode({
      phone: task.phone,
      since,
      brand: '飞书|lark|feishu',
      timeoutMs: 100000,
      intervalMs: 2500,
    }).catch((err) => {
      this.#setTask(task, {}, `[失败] ${label}取码超时或失败：${err.message || err}`);
      throw err;
    });
  }

  /**
   * 任务主流程（飞书登录与豆包授权同步进行）：
   *   阶段 A：App 登录链路拿存量账号（1 条短信）
   *   阶段 B：不足 29 → 网页注册补齐（每轮 1 条短信），满 29 才算完成
   *   同步授权：飞书号每入库一个 → 立即开始该号的豆包授权（与 A/B 并行，不再等最后）
   */
  async #runTask(task) {
    const phoneDigits = String(task.phone).replace(/\D/g, '');
    const sms = new SmsReceiver({ baseUrl: task.smsBase, token: task.smsToken });
    sms.setLogger((l) => this.#setTask(task, {}, l));

    // 统一入库：suiteSessionKey 或 cookies 至少有一项才算有效凭证
    const savedUsers = [];
    const doubaoQueue = []; // 新入库飞书号实时进入豆包授权队列（消费者见 #doubaoSyncLoop）
    const saveFeishuUser = (u, jar, source = 'batch') => {
      const uid = String(u.userId || '');
      if (!uid) return false;
      const hasCred = Boolean(u.suiteSessionKey) || Boolean(u.cookies && Object.keys(u.cookies).length);
      if (!hasCred) return false;
      // 幂等：已存在的账号直接覆盖更新（刷新会话密钥与 Cookie）
      this.feishuStore.upsert({
        userId: uid,
        name: u.name || '',
        avatar: u.avatar || '',
        tenantId: u.tenantId || '',
        tenantName: u.tenantName || '',
        suiteSessionKey: u.suiteSessionKey || '',
        logoutToken: u.logoutToken || '',
        deviceLoginId: u.deviceLoginId || '',
        cookies: jar || {},
      }, { com: task.com, phone: task.phone, source, loginMethod: 'feishu_register' });
      this.loginRecords.ensureAllowed({
        phone: phoneDigits,
        platform: 'feishu',
        userId: uid,
        candidateName: u.name || '',
      });
      this.loginRecords.record({
        phone: phoneDigits,
        platform: 'feishu',
        userId: uid,
        name: u.name || '',
        avatar: u.avatar || '',
        loginMethod: 'feishu_sms',
      }).catch(() => {});
      if (!savedUsers.some((x) => x.userId === uid)) {
        savedUsers.push({ ...u, userId: uid });
        doubaoQueue.push(savedUsers[savedUsers.length - 1]);
        task.feishuName = u.name || `用户${String(uid).slice(-6)}`;
      }
      return true;
    };

    // ---- 启动豆包同步授权消费者：飞书号每入库一个即授权一个 ----
    // haveDoubao 语义 = 已有豆包绑定的「飞书号 userId」集合（来自绑定表）。
    // 之前错误地用豆包 userId 对比飞书 userId，永远匹配不上 → 已授权的号反复重授权。
    const bindings = await this.db.listBindings().catch(() => []);
    const haveDoubao = new Set(
      bindings
        .filter((b) => !b.phone || String(b.phone) === phoneDigits || String(b.phone).endsWith(phoneDigits.slice(-11)))
        .map((b) => String(b.feishuUserId)),
    );
    // 计数起点：该手机号下历史已授权的数量（与数据库对齐，而不是每次重跑从 0 开始）
    task.doubaoSaved = [...haveDoubao].length;
    task.feishuDone = false;

    // ---- 阶段 0：注册豆包（受流程开关控制） ----
    //   registerDoubao 开启 → 先用手机号验证码登录/注册豆包（首登即注册），提取豆包 CK 落库；
    //   doubaoFirst 开启 → 豆包注册失败直接判任务失败，不进入飞书注册。
    const flow = await this.getFlowSettings();
    if (!flow.registerDoubao && !flow.registerFeishu) {
      throw new LoginError('「注册豆包」与「注册飞书」均已关闭，任务无可执行步骤', 'NOTHING_TO_DO');
    }
    if (flow.registerDoubao) {
      const regRes = await this.#doubaoRegisterRound(task, sms, flow);
      if (regRes === 'non_fresh') {
        // 非首次新号：已按「需售后」落库归档，不再进入飞书也不按成功计入可用号池
        return;
      }
      if (!regRes) {
        if (flow.doubaoFirst || !flow.registerFeishu) {
          throw new LoginError('豆包接码登录失败，请检查取码状态或稍后重试', 'DOUBAO_REGISTER_FAILED');
        }
        this.#setTask(task, {}, '[警告] 豆包注册失败（未开启「先豆包后飞书」），继续飞书注册流程');
      }
    }
    if (!flow.registerFeishu) {
      const f = task.extra?.freshReport;
      this.#setTask(task, {
        status: 'success',
        stage: 'done',
        doubaoSaved: 1,
        message: f?.createdAtText
          ? `✅ 全新首注已入池（${f.name || f.userId} · 注册于 ${f.createdAtText}）`
          : '完成：原生豆包号已入池（仅豆包模式）',
      }, `[成功] 原生豆包新号入池完成：${f?.name || task.doubaoRegUserId || task.phone}${f?.createdAtText ? `（注册时间 ${f.createdAtText}）` : ''}`);
      return;
    }

    const doubaoLoop = this.#doubaoSyncLoop(task, phoneDigits, doubaoQueue, haveDoubao);

    // 注册终态受限原因（名额满/需实名），非空则跳过剩余注册并直接收尾。
    // 注意：必须声明在 try 块外 —— try/finally 之后还要读它，let 块级作用域在块外不可见
    //（此前声明放在 try 内导致运行时 ReferenceError: regBlocked is not defined）。
    let regBlocked = '';

    try {
      // ---- 预检：该手机号下已登录入库的飞书号 ----
      //   已存在的号直接复用（不重复登录/选号），满目标则整体跳过登录/注册；
      //   不足目标时保留已存在的，仅对缺的部分走登录/注册补齐。
      const existingRows = await this.db.listFeishuByPhone(phoneDigits, 300);
      for (const row of existingRows) {
        if (savedUsers.some((x) => String(x.userId) === String(row.userId))) continue;
        const u = {
          userId: row.userId,
          name: row.name || '',
          avatar: row.avatar || '',
          tenantId: row.tenantId || '',
          suiteSessionKey: row.suiteSessionKey || '',
          cookies: row.cookies || {},
        };
        const hasCred = Boolean(u.suiteSessionKey) || Object.keys(u.cookies || {}).length > 0;
        if (!hasCred) continue;
        savedUsers.push(u);
        doubaoQueue.push(u);
      }
      if (savedUsers.length) {
        this.#setTask(task, {
          feishuSaved: savedUsers.length,
          feishuName: savedUsers[savedUsers.length - 1].name || `用户${String(savedUsers[savedUsers.length - 1].userId).slice(-6)}`,
        }, `[预检] 该手机号下已有 ${savedUsers.length} 个已登录飞书号（直接复用，豆包授权已并行开始）`);
      }
      if (savedUsers.length >= FEISHU_TARGET) {
        this.#setTask(task, {
          stage: 'feishu_saved',
          feishuSaved: savedUsers.length,
          message: `已有 ${savedUsers.length}/${FEISHU_TARGET} 个飞书号，跳过登录/注册，直接授权豆包`,
        }, `[跳过] 该手机号飞书号已满 ${FEISHU_TARGET} 个，无需登录/注册，直接进入豆包授权`);
      } else if (this.regBlockedPhones.has(phoneDigits)) {
        // 本进程内已确认该手机号注册受限（名额满/需实名）：跳过登录与注册，
        // 直接按预检复用的已入库号进入豆包授权收尾，不再空烧短信
        regBlocked = '该手机号此前已确认注册受限（记忆）';
        this.#setTask(task, {
          stage: 'feishu_saved',
          feishuSaved: savedUsers.length,
          message: `注册受限（记忆），按已入库 ${savedUsers.length}/${FEISHU_TARGET} 个直接授权豆包`,
        }, `[跳过] 该手机号此前已触发注册上限，跳过登录/注册，直接进入豆包授权收尾`);
      } else {
        // ---- 阶段 A：存量账号全量登录（1 条短信） ----
        await this.#loginRound(task, sms, saveFeishuUser, savedUsers);
        this.#setTask(task, { feishuSaved: savedUsers.length },
          `[进度] 已入库 ${savedUsers.length}/${FEISHU_TARGET} 个飞书号`);

        // ---- 阶段 B：网页注册补齐到 29（每轮 1 条短信） ----
        let stall = 0;
        while (savedUsers.length < FEISHU_TARGET && !this.stopped) {
          const before = savedUsers.length;
          task.round = (task.round || 0) + 1;
          try {
            await this.#registerRound(task, sms, saveFeishuUser, task.round);
          } catch (err) {
            if (err.code === 'PHONE_LIMIT' || err.code === 'VERIFY_REQUIRED') {
              // 手机号名额已达上限 / 需实名认证：继续重试只会空烧短信与验证码，
              // 直接按已入库数量进入豆包授权收尾；同时记入受限名单，任务重试时不再碰注册
              regBlocked = err.message;
              this.regBlockedPhones.add(phoneDigits);
              // 名单持久化：服务重启后依然记得该手机号注册受限，不再空烧短信
              this.db.setSetting('batch_regblocked_phones', [...this.regBlockedPhones]).catch(() => {});
              this.#setTask(task, { message: `${err.message}，停止注册补齐` },
                `[注册] ${err.message} → 不再重试，按已入库 ${savedUsers.length}/${FEISHU_TARGET} 个进入豆包授权收尾`);
              break;
            }
            throw err;
          }
          this.#setTask(task, { feishuSaved: savedUsers.length },
            `[进度] 已入库 ${savedUsers.length}/${FEISHU_TARGET} 个飞书号`);
          if (savedUsers.length === before) {
            stall += 1;
            if (stall >= REGISTER_STALL_LIMIT) {
              throw new LoginError(
                `补齐中止：连续 ${stall} 轮注册没有新增飞书号（当前 ${savedUsers.length}/${FEISHU_TARGET}，可能已达注册上限或触发风控）`,
                'REGISTER_STALL',
              );
            }
          } else {
            stall = 0;
          }
          if (savedUsers.length < FEISHU_TARGET && !this.stopped) {
            await sleep(ROUND_DELAY_MS + Math.floor(Math.random() * 5000));
          }
        }
        if (!regBlocked && savedUsers.length < FEISHU_TARGET) {
          throw new LoginError(`已停止：该号共入库 ${savedUsers.length}/${FEISHU_TARGET} 个飞书号，未达目标`, 'INCOMPLETE');
        }
      }
    } finally {
      // 无论成功/中止，都让消费者把已入库号的豆包授权跑完
      task.feishuDone = true;
    }

    this.#setTask(task, {
      stage: 'feishu_saved',
      feishuSaved: savedUsers.length,
      message: regBlocked
        ? `注册受限（${savedUsers.length}/${FEISHU_TARGET}），豆包授权收尾中`
        : `飞书号已全部登录（${savedUsers.length}/${FEISHU_TARGET}），豆包授权收尾中`,
    }, regBlocked
      ? `[收尾] ${regBlocked}，按已入库 ${savedUsers.length} 个飞书号进入豆包授权收尾`
      : `[成功] 该号 ${savedUsers.length} 个飞书号全部登录完成，等待豆包授权收尾`);

    const { doubaoSaved, doubaoFailed, total } = await doubaoLoop;
    if (doubaoSaved < total) {
      throw new LoginError(
        `豆包授权未完成：${doubaoSaved}/${total}（失败 ${doubaoFailed} 个）`,
        'INCOMPLETE',
      );
    }
    this.#setTask(task, {
      status: 'success',
      stage: 'done',
      doubaoSaved,
      message: `完成：飞书号 ${savedUsers.length}/${FEISHU_TARGET}${regBlocked ? '（注册受限）' : ''} · 豆包 ${doubaoSaved}/${total}`,
    }, `[成功] 全链路完成：${savedUsers.length} 个飞书号${regBlocked ? `（${regBlocked}）` : ''} + ${doubaoSaved} 个豆包号`);
  }

  /** 豆包同步授权消费者：队列里有新号就授权，飞书登录/注册结束后清空剩余队列。 */
  async #doubaoSyncLoop(task, phoneDigits, queue, haveDoubao) {
    // 计数起点 = 历史已授权数（任务开始时按绑定表统计），新增授权在此基础上累加
    let doubaoSaved = Number(task.doubaoSaved || 0);
    let doubaoFailed = 0;
    let idx = 0;
    while (!this.stopped) {
      if (task.feishuDone && idx >= queue.length) break;
      if (idx >= queue.length) {
        await sleep(1500);
        continue;
      }
      const u = queue[idx];
      idx += 1;
      const uidStr = String(u.userId || '');
      if (haveDoubao.has(uidStr)) {
        doubaoSaved += 1;
        this.#setTask(task, { doubaoSaved }, `[跳过] ${u.name || uidStr} 已有豆包号，无需重复授权`);
        continue;
      }
      const idxLabel = `${doubaoSaved + doubaoFailed + 1}`;
      const cookieFile = `doubao_${String(task.com || 'batch').toLowerCase()}_${phoneDigits}_${idx}_${uidStr.slice(-6)}.json`;
      const profileKey = uidStr.replace(/[^\w-]/g, '');
      const requestProfile = path.join(this.projectRoot, '.doubao-profile-' + profileKey);
      try {
        this.#setTask(task, { stage: 'qr', message: `豆包授权中（${idxLabel}）` },
          `[豆包] 开始授权 ${u.name || uidStr}${u.suiteSessionKey ? '' : '（Web 会话）'}`);
        const qr = new QrLoginManager({
          profileDir: requestProfile,
          cookieDir: this.cookieDir,
          logger: (l) => this.#setTask(task, {}, l),
        });
        const qrState = await qr.start({ cookieFile, profileDir: requestProfile });

        const runner = this;
        const feishuQr = new FeishuQrLogin({
          profileDir: requestProfile,
          cookieDir: this.cookieDir,
          logger: (l) => this.#setTask(task, {}, l),
          onAccount: async ({ user, cookies, cookieFile: file }) => {
            const target = path.join(runner.cookieDir, path.basename(file));
            await fsp.writeFile(target, `${JSON.stringify(cookies, null, 2)}\n`, 'utf8');
            runner.#setTask(task, {
              stage: 'db_save',
              doubaoUserId: user.userId,
              doubaoName: user.name || '',
              cookieFile: path.basename(file),
              cookieCount: Object.keys(cookies).length,
              message: '豆包 CK 落库',
            }, `[步骤] Cookie 已保存：${path.basename(file)}`);
            await runner.accountStore
              .upsertFromLogin(user, cookies, path.basename(file), {
                com: task.com,
                phone: task.phone,
                source: 'batch',
                loginMethod: 'feishu_auto_doubao',
              })
              .catch(() => '');
            runner.loginRecords.ensureAllowed({
              phone: phoneDigits,
              platform: 'doubao',
              userId: user.userId,
              candidateName: user.name,
            });
            await runner.loginRecords.record({
              phone: phoneDigits,
              platform: 'doubao',
              userId: user.userId,
              name: user.name,
              avatar: user.avatar,
              loginMethod: 'feishu_auto_doubao',
              cookieFile: path.basename(file),
              cookieCount: Object.keys(cookies).length,
            }).catch(() => {});
          },
        });

        this.#setTask(task, { stage: 'scan', message: `自动扫码授权中（${idxLabel}）` });
        const result = await feishuQr.autoScan({
          token: qrState.token,
          sessionKey: u.suiteSessionKey || '',
          cookies: u.cookies || {},
          cookieFile,
          profileDir: requestProfile,
        });
        await this.db.upsertBinding({
          feishuUserId: uidStr,
          doubaoUserId: result.user.userId,
          phone: phoneDigits,
          source: 'batch',
        }).catch(() => {});
        doubaoSaved += 1;
        this.#setTask(task, { doubaoSaved, message: `豆包授权进度 ${doubaoSaved}` },
          `[豆包] ${result.user.name || result.user.userId} 授权完成`);
      } catch (err) {
        doubaoFailed += 1;
        this.#setTask(task, {}, `[失败] 豆包授权 ${u.name || uidStr}：${err.message}`);
        if (this.stopped) break;
      } finally {
        // 用完即关：授权结束（无论成败）立即释放该号的浏览器实例，
        // 不再等 10 分钟空闲回收——几十个并存会把系统压垮（浏览器启动超时/服务卡死的根因）
        await closeSharedTransport(requestProfile).catch(() => {});
      }
    }
    return { doubaoSaved, doubaoFailed, total: queue.length };
  }

  /** 阶段 A：App 登录链路——校验一次返回该号下所有已有账号，全量入库。 */
  async #loginRound(task, sms, save, existing = []) {
    for (let attempt = 1; attempt <= ROUND_MAX_RETRY; attempt++) {
      if (this.stopped) throw new LoginError('已手动停止', 'STOPPED');
      try {
        this.#setTask(task, { status: 'running', stage: 'send_code', message: '发送飞书验证码' });
        const feishu = new FeishuPassport({
          phone: task.phone,
          logger: (l) => this.#setTask(task, {}, l),
          ...(this.proxyPool ? {
            proxyProvider: () => this.proxyPool.acquire(),
            onProxyResult: (url, ok) => (ok ? this.proxyPool.reportSuccess(url) : this.proxyPool.reportFailure(url)),
          } : {}),
        });
        await this.#throttleSms();
        await feishu.credential(task.phone);
        await feishu.applyCode();
        const sentAt = Date.now();
        this.#setTask(task, { stage: 'recv_code', message: '自动接码中' }, `[步骤] 验证码已发送，开始自动接码`);
        const hit = await this.#waitSms(sms, task, sentAt, '登录');
        this.#setTask(task, { stage: 'verify', message: '校验验证码' }, `[步骤] 取到验证码 ${hit.code}`);
        const data = await feishu.verifyCode(hit.code);
        const users = parseFeishuUsers(data);
        if (!users.length) {
          // 手机号下还没有任何飞书号：不报错，直接转入阶段 B 自动注册补齐
          this.#setTask(task, { stage: 'select', message: '该号暂无飞书号，自动注册中' },
            '[步骤] 验证通过，但该手机号下还没有飞书号 → 转入自动注册补齐');
          return [];
        }
        const jar = this.#jarToJson(feishu.cookies);
        // 选号去重：列表里已存在的号不重复入库；仅当旧记录缺会话密钥而本次带来了新的才刷新
        const fresh = users.filter((u) => {
          const exist = existing.find((x) => String(x.userId) === String(u.userId));
          if (!exist) return true;
          return !exist.suiteSessionKey && Boolean(u.suiteSessionKey);
        });
        fresh.forEach((u) => save(u, jar, 'batch'));
        this.#setTask(task, { stage: 'select', message: `该号已有 ${users.length} 个飞书号` },
          `[步骤] 选号列表 ${users.length} 个：已存在 ${users.length - fresh.length} 个（跳过），新选号入库 ${fresh.length} 个`);
        return users;
      } catch (err) {
        if (attempt >= ROUND_MAX_RETRY || this.stopped || err.code === 'LOGIN_LIMIT_EXCEEDED') throw err;
        await this.#roundBackoff(task, err, attempt, '登录');
      }
    }
  }

  /** 阶段 B：网页注册链路补齐新飞书号（每轮消耗 1 条短信）。 */
  async #registerRound(task, sms, save, roundIdx) {
    for (let attempt = 1; attempt <= ROUND_MAX_RETRY; attempt++) {
      if (this.stopped) throw new LoginError('已手动停止', 'STOPPED');
      try {
        this.#setTask(task, { stage: 'register', message: `注册新飞书号（第 ${roundIdx} 轮）` },
          `[步骤] 网页注册补齐新飞书号（第 ${roundIdx} 轮）`);
        const reg = new FeishuWebRegister({
          logger: (l) => this.#setTask(task, {}, l),
          phone: task.phone,
          // 每号独立设备画像，避免并发任务共用同一设备文件产生写冲突
          deviceFile: path.join(this.projectRoot, 'runtime', 'devices', `feishu_web_device_${String(task.phone).replace(/\D/g, '')}.txt`),
          ...(this.proxyPool ? {
            proxyProvider: () => this.proxyPool.acquire(),
            onProxyResult: (url, ok) => (ok ? this.proxyPool.reportSuccess(url) : this.proxyPool.reportFailure(url)),
          } : {}),
        });
        await this.#throttleSms();
        await reg.sendCode(task.phone);
        const sentAt = Date.now();
        this.#setTask(task, { stage: 'recv_code', message: '自动接码中（注册）' },
          `[步骤] 注册验证码已发送，开始自动接码`);
        const hit = await this.#waitSms(sms, task, sentAt, '注册');
        const result = await reg.register(hit.code);
        const uid = String(result.userId || '');
        if (!uid) throw new LoginError('注册流程完成但未返回 user_id', 'NO_USER');
        const saved = save({
          userId: uid,
          name: `飞书号·${uid.slice(-4)}`,
          suiteSessionKey: '',
          cookies: result.cookies || {},
        }, result.cookies || {}, 'register');
        if (!saved) throw new LoginError('注册结果缺少可用凭证（无 userId / cookies）', 'NO_SESSION');
        this.#setTask(task, {}, `[成功] 新飞书号已入库：${uid}`);
        return result;
      } catch (err) {
        // 终态错误（手机号名额满 / 需实名认证）重试无意义，立即上抛由阶段 B 处理
        if (attempt >= ROUND_MAX_RETRY || this.stopped
          || ['LOGIN_LIMIT_EXCEEDED', 'PHONE_LIMIT', 'VERIFY_REQUIRED'].includes(err.code)) throw err;
        await this.#roundBackoff(task, err, attempt, '注册');
      }
    }
  }

  /**
   * 阶段 0：原生豆包号接码登录 + 首次新号验真（按 user_create_time / 多账号 / 第三方绑定核验）：
   *   - 全新首次号：预热网页设备三元组 (web_id/device_id/fp) → 落盘入池 → 返回 true
   *   - 非首次新号（老号/多账号）：写明注册时间与售后证据（extra.nonFreshReport），
   *     默认拒绝入可用号池并将任务置为 status='non_fresh' 以便联系号商售后 → 返回 'non_fresh'
   *   - 失败：返回 false（或终态拦截直接上抛）
   */
  async #doubaoRegisterRound(task, sms, flow) {
    const phoneDigits = String(task.phone).replace(/\D/g, '');
    const profilesRoot = path.join(path.dirname(this.cookieDir), 'profiles');
    let useProxy = Boolean(flow.registerUseProxy || this.proxyPool?.config?.enabled || this.regProxy.active);
    let preparedProxy = '';
    for (let attempt = 1; attempt <= ROUND_MAX_RETRY; attempt++) {
      if (this.stopped) throw new LoginError('已手动停止', 'STOPPED');
      const requestProfile = path.join(profilesRoot, `doubao_reg_${phoneDigits}_${Date.now()}`);
      this.#setTask(task, { status: 'running', stage: 'doubao_send_code', message: useProxy ? '分配并检测代理' : '发送豆包验证码' });
      let proxyUrl = '';
      if (preparedProxy) {
        proxyUrl = preparedProxy;
        preparedProxy = '';
      } else if (useProxy) {
        proxyUrl = await this.#acquireRegProxy();
        if (!proxyUrl && this.regProxy.lastError) {
          this.#setTask(task, {}, `[代理提示] ${this.regProxy.lastError}（暂用直连继续，建议在「IP 代理」更新有效代理）`);
        }
      }
      if (proxyUrl) {
        const ageS = this.regProxy.acquiredAt ? Math.round((Date.now() - this.regProxy.acquiredAt) / 1000) : 0;
        this.#setTask(task, {}, `[代理注册] 使用代理 ${maskProxyUrl(proxyUrl)}（第 ${this.regProxy.usedCount}/${REG_ACCOUNTS_PER_PROXY} 号 · 已用 ${ageS}s/${Math.round(REG_PROXY_MAX_AGE_MS / 1000)}s）`);
      }
      const client = new PassportClient({
        transport: 'browser',
        profileDir: requestProfile,
        proxy: proxyUrl,
        logger: (l) => this.#setTask(task, {}, l),
      });
      try {
        this.#setTask(task, { status: 'running', stage: 'doubao_send_code', message: '发送豆包验证码' },
          `[豆包接码] 开始（第 ${attempt}/${ROUND_MAX_RETRY} 次）：${task.com || ''} ${phoneDigits}`);
        await client.initSession();
        await this.#throttleSms();
        const sentAt = Date.now();
        await client.sendCode(task.phone, '24');
        this.#setTask(task, { stage: 'doubao_recv_code', message: '等待接码（最长 3 分钟）' },
          '[步骤] 豆包验证码已发送，轮询平台取码（最长 180 秒）');
        const hit = await sms.waitForCode({
          phone: task.phone,
          since: sentAt,
          brand: '豆包|doubao',
          timeoutMs: 180_000,
          intervalMs: 2500,
        });
        this.#setTask(task, { stage: 'doubao_verify', message: `校验验证码 ${hit.code}` },
          `[步骤] 取到豆包验证码 ${hit.code}，正在校验登录并核验注册时间`);
        const result = await client.login(task.phone, hit.code, { sessionReady: true });

        // 1) 触发多账号选择 → 100% 为被使用过的非新号，立即拦截并留证售后
        if (result.status === 'need_account') {
          const names = (result.accounts || []).map((a) => a.name || a.screen_name || '未命名');
          const report = {
            com: task.com || '',
            phone: phoneDigits,
            reason: `名下已绑定 ${names.length} 个历史账号（非新号）`,
            subAccounts: names,
            userCreateTime: 0,
            createdAtText: '多账号历史号',
            detectedAt: Date.now(),
          };
          const msg = `⚠️ 非新号需售后：已绑 ${names.length} 个账号（${names.slice(0, 3).join('、')}${names.length > 3 ? '…' : ''}）`;
          if (flow.rejectNonFresh !== false) {
            if (proxyUrl) this.proxyPool?.reportSuccess?.(proxyUrl);
            this.#setTask(task, {
              status: 'non_fresh',
              stage: 'non_fresh',
              extra: { ...(task.extra || {}), nonFresh: true, nonFreshReport: report },
              message: msg,
            }, `[售后拦截] ${task.com || ''} ${phoneDigits} ${report.reason}，已拒绝入池`);
            return 'non_fresh';
          }
          throw new LoginError(msg, 'NON_FRESH_ACCOUNT');
        }

        if (result.status !== 'success') {
          throw new LoginError('豆包验证码校验未返回成功状态', 'DOUBAO_LOGIN_FAILED');
        }

        // 2) 读取官方账号信息：重点核验 user_create_time（官方注册时间）与 connects（历史第三方绑定）
        let info = null;
        try {
          info = await client.fetchAccountInfo();
        } catch (e) {
          this.#setTask(task, {}, `[警告] 拉取账号注册详情失败（不阻断基础校验）：${e.message}`);
        }
        const user = describeUser(info ? { ...result.user, ...info } : result.user);
        if (!user.userId) throw new LoginError('豆包登录成功但未返回 user_id', 'NO_USER');

        const createSec = Number(info?.user_create_time || result.user?.user_create_time || 0);
        const createMs = createSec > 0 ? createSec * 1000 : 0;
        const createdAtText = createMs ? fmtCnTime(createMs) : '';
        const connects = Array.isArray(info?.connects) ? info.connects.map((c) => c.platform).filter(Boolean) : [];
        const ageBeforeSendMs = createMs ? (sentAt - createMs) : 0;
        const isOldCreate = createMs > 0 && ageBeforeSendMs > NON_FRESH_GRACE_MS;
        const isConnectedOld = connects.length > 0;

        if (isOldCreate || isConnectedOld) {
          const reasons = [];
          if (isOldCreate) reasons.push(`非首次注册（注册于 ${createdAtText}）`);
          if (isConnectedOld) reasons.push(`已绑定历史平台（${connects.join(',')}）`);
          const report = {
            com: task.com || '',
            phone: phoneDigits,
            userId: user.userId,
            name: user.name || '',
            userCreateTime: createMs,
            createdAtText: createdAtText || '未知',
            connects,
            reason: reasons.join('；'),
            detectedAt: Date.now(),
          };
          const msg = `⚠️ 非新号需售后：${report.reason}`;
          if (flow.rejectNonFresh !== false) {
            if (proxyUrl) this.proxyPool?.reportSuccess?.(proxyUrl);
            this.#setTask(task, {
              status: 'non_fresh',
              stage: 'non_fresh',
              doubaoUserId: user.userId,
              doubaoName: user.name || '',
              extra: { ...(task.extra || {}), nonFresh: true, nonFreshReport: report },
              message: msg,
            }, `[售后拦截] ${task.com || ''} ${phoneDigits}（${user.name || user.userId}）${report.reason}，已拒绝入池`);
            return 'non_fresh';
          }
          task.extra = { ...(task.extra || {}), nonFresh: true, nonFreshReport: report };
          this.#setTask(task, { extra: task.extra }, `[警告] ${task.com || ''} ${phoneDigits} ${report.reason}（已配置允许入池）`);
        }

        // 3) 确认为全新首次新号 → 预热网页端获取真实 device_id / web_id / fp 三元组（防 710022004）
        let webTriplet = {};
        try {
          if (client.browser && typeof client.browser.navigateAny === 'function') {
            await client.browser.navigateAny('https://www.doubao.com/chat/', 7000);
            await sleep(2500);
            const extracted = await client.browser.evalJs(`(() => {
              const out = {};
              try {
                for (let i = 0; i < localStorage.length; i++) {
                  const k = localStorage.key(i) || '';
                  if (k.includes('__tea_cache_tokens')) {
                    const obj = JSON.parse(localStorage.getItem(k) || '{}');
                    if (obj.web_id) out.web_id = String(obj.web_id);
                    if (obj.user_unique_id && !out.device_id) out.device_id = String(obj.user_unique_id);
                  }
                }
              } catch {}
              return out;
            })()`).catch(() => ({}));
            if (extracted && typeof extracted === 'object') webTriplet = extracted;
          }
        } catch (e) {
          this.#setTask(task, {}, `[提示] 网页设备预热跳过：${e.message}`);
        }

        const cookieFile = `doubao_sms_${phoneDigits}.json`;
        const fullCookiePath = path.join(this.cookieDir, cookieFile);
        await client.saveCookies(fullCookiePath);
        const cookies = this.#jarToJson(client.cookies);
        if (!cookies || !Object.keys(cookies).length) throw new LoginError('豆包登录成功但未取到 Cookie', 'NO_COOKIES');
        if (cookies.s_v_web_id && !cookies.fp) cookies.fp = String(cookies.s_v_web_id);
        if (webTriplet.web_id) cookies.web_id = String(webTriplet.web_id);
        if (webTriplet.device_id) cookies.device_id = String(webTriplet.device_id);
        else if (webTriplet.web_id && !cookies.device_id) cookies.device_id = String(webTriplet.web_id);
        // 兜底：每号独立 19 位 device_id / web_id / fp 三元组，避免落盘缺指纹或回退共享默认 device_id
        if (!cookies.device_id) {
          let did = String(1 + Math.floor(Math.random() * 9));
          for (let i = 0; i < 18; i += 1) did += String(Math.floor(Math.random() * 10));
          cookies.device_id = did;
        }
        if (!cookies.web_id) cookies.web_id = String(cookies.device_id);
        if (!cookies.fp) cookies.fp = cookies.s_v_web_id ? String(cookies.s_v_web_id) : `verify_${cookies.device_id}`;
        await fsp.writeFile(fullCookiePath, `${JSON.stringify(cookies, null, 2)}\n`, 'utf8');

        // 4) 写入号池（受当前节点 enabled 与 maxAccounts 上限保护）
        let registeredId = '';
        try {
          registeredId = await this.accountStore.upsertFromLogin(user, cookies, cookieFile, {
            com: task.com,
            phone: phoneDigits,
            source: 'batch',
            loginMethod: 'doubao_sms',
          });
        } catch (regErr) {
          const rmsg = String(regErr.message || regErr);
          if (rmsg.includes('尚未启用')) throw new LoginError(rmsg, 'NODE_DISABLED');
          if (rmsg.includes('绑定账号上限')) throw new LoginError(rmsg, 'NODE_LIMIT_REACHED');
          throw regErr;
        }

        this.loginRecords.ensureAllowed({
          phone: phoneDigits,
          platform: 'doubao',
          userId: user.userId,
          candidateName: user.name,
        });
        await this.loginRecords.record({
          phone: phoneDigits,
          platform: 'doubao',
          userId: user.userId,
          name: user.name,
          avatar: user.avatar,
          loginMethod: 'doubao_sms',
          cookieFile,
          cookieCount: Object.keys(cookies).length,
        }).catch(() => {});

        const freshReport = {
          com: task.com || '',
          phone: phoneDigits,
          accId: registeredId,
          userId: user.userId,
          name: user.name || '',
          userCreateTime: createMs,
          createdAtText: createdAtText || fmtCnTime(Date.now()),
        };
        task.doubaoRegUserId = user.userId;
        if (proxyUrl) this.proxyPool?.reportSuccess?.(proxyUrl);
        this.#setTask(task, {
          stage: 'doubao_saved',
          doubaoUserId: user.userId,
          doubaoName: user.name || '',
          cookieFile,
          cookieCount: Object.keys(cookies).length,
          extra: { ...(task.extra || {}), nonFresh: false, freshReport },
          message: `✅ 全新号已入池（${user.name || user.userId}）`,
        }, `[成功] 全新原生豆包号入池：${user.name || user.userId}（注册时间 ${freshReport.createdAtText}，CK ${Object.keys(cookies).length} 条）`);
        return true;
      } catch (err) {
        const msg = String(err.message || err);
        this.#setTask(task, {}, `[失败] 豆包接码第 ${attempt} 次：${msg}`);
        if (msg.includes('2046')) {
          this.#setTask(task, {}, '[提示] 豆包短信通道触发 2046 设备风控（该手机号/IP/设备组合被拦），切换代理 IP 或环境后可恢复');
        }
        const isRisk = this.#isRiskOrFreqError(err);
        const isProxyNetErr = Boolean(proxyUrl) && (
          err.code === 'PROXY_UNAVAILABLE'
          || /Failed to fetch|ERR_PROXY|ERR_TUNNEL|PROXY_|页面加载超时|指令超时|net::ERR_|TimeoutError/i.test(msg)
        );
        if (proxyUrl && (isRisk || isProxyNetErr)) {
          this.proxyPool?.reportFailure?.(proxyUrl);
        }
        if (['NON_FRESH_ACCOUNT', 'NODE_DISABLED', 'NODE_LIMIT_REACHED', 'LOGIN_LIMIT_EXCEEDED'].includes(err.code)) {
          throw err;
        }
        if (attempt >= ROUND_MAX_RETRY || this.stopped) {
          return false;
        }
        if (isRisk && flow.registerProxyOnRisk !== false) {
          this.regProxy.riskTriggered = true;
          this.regProxy.active = true;
          useProxy = true;
          const nextProxy = await this.#acquireRegProxy({
            forceRotate: true,
            staleProxy: proxyUrl || '__direct__',
          });
          if (nextProxy) {
            preparedProxy = nextProxy;
            this.#setTask(task, {}, `[风控切代理] 触发风控/频控，已切换代理 ${maskProxyUrl(nextProxy)}（每 IP 最多 ${REG_ACCOUNTS_PER_PROXY} 号 · 当前 1/${REG_ACCOUNTS_PER_PROXY}），3s 后重发`);
            await sleep(3000);
            continue;
          }
          this.#setTask(task, {}, `[代理告警] 触发风控需开启代理注册（4号/IP），但暂无可用代理：${this.regProxy.lastError || '请在「IP 代理」设置有效代理'}，改按常规退避`);
        } else if (isProxyNetErr) {
          const nextProxy = await this.#acquireRegProxy({ forceRotate: true, staleProxy: proxyUrl });
          if (nextProxy) {
            preparedProxy = nextProxy;
            this.#setTask(task, {}, `[代理失效] 已轮换代理 ${maskProxyUrl(nextProxy)}，3s 后重试`);
            await sleep(3000);
            continue;
          }
        }
        await this.#roundBackoff(task, err, attempt, '豆包接码');
      } finally {
        await closeSharedTransport(requestProfile).catch(() => {});
        fsp.rm(requestProfile, { recursive: true, force: true }).catch(() => {});
      }
    }
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 解析批量输入文本：逐行识别
 *   - 接码链接：http(s)://.../<token>
 *   - 号码行：COM43,13026360356 / COM17 13291271597 / 13291271597（支持逗号、空格、Tab 分隔）
 * 返回 { phones: [{com, phone}], links: [原始链接] }
 */
function parseBatchText(text) {
  const phones = [];
  const links = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^https?:\/\//i.test(line)) {
      parseSmsLink(line); // 校验合法性
      links.push(line);
      continue;
    }
    // 兼容逗号 / 中文逗号 / 空格 / Tab："COM43,13026360356"、"COM17 13291271597" 或裸手机号
    const parts = line.split(/[\s,，\t]+/).filter(Boolean);
    const phone = parts.find((p) => /^1[3-9]\d{9}$/.test(p));
    if (!phone) continue;
    const comRaw = parts.find((p) => p !== phone) || '';
    const com = (comRaw ? comRaw.toUpperCase() : `#${phones.length + 1}`).slice(0, 16);
    phones.push({ com, phone });
  }
  return { phones, links };
}

module.exports = { BatchRunner, parseSmsLink, parseBatchText, FEISHU_TARGET };
