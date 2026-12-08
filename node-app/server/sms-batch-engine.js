'use strict';

/**
 * 多渠道批量接码引擎（SmsBatchEngine）
 *
 * 核心能力：
 *  - 多渠道隔离：通过 SmsChannelRegistry 调度任意已注册接码渠道（如 card_pool_v1）
 *  - 集群自动均衡落地：默认按各在线启用节点的剩余账号容量（maxAccounts - boundCount - inflight）自动分配落地机器，也支持手动指定某台机器
 *  - 原生豆包短信登录：独立浏览器 Profile + 独立指纹三元组（fp/device_id/web_id）+ 可选代理
 *  - 全量落库持久化：dl_sms_batch_tasks 记录渠道、手机号、阶段、账号、落地机器、耗时与错误
 */

const path = require('node:path');
const fsp = require('node:fs/promises');
const { PassportClient } = require('./passport');
const { closeSharedTransport } = require('./browser-transport');
const { deviceFileForPhone } = require('./device');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STAGE_LABEL = {
  queued: '排队中',
  acquiring_phone: '渠道取号中',
  sending_sms: '豆包发码中',
  waiting_code: '等待验证码',
  logging_in: '提交登录中',
  saving_account: '落库绑定中',
  success: '入库成功',
  failed: '失败',
  stopped: '已停止',
};

class SmsBatchEngine {
  constructor({ db, projectRoot, cookieDir, channelRegistry, accountStore, clusterManager, proxyPool = null, deviceProfileStore = null, logger = () => {} } = {}) {
    this.db = db;
    this.projectRoot = projectRoot;
    this.cookieDir = cookieDir;
    this.channelRegistry = channelRegistry;
    this.accountStore = accountStore;
    this.clusterManager = clusterManager;
    this.proxyPool = proxyPool;
    this.deviceProfileStore = deviceProfileStore;
    this.log = logger;

    this.running = false;
    this.stopping = false;
    this.concurrency = 1;
    this.activeWorkers = 0;
    this.queue = [];
    this.abortControllers = new Map(); // taskId -> AbortController
    this.nodeInflight = new Map();     // nodeId -> reserved in-flight count
    this.lastConfig = {
      channelId: 'card_pool_v1',
      targetCount: 5,
      concurrency: 1,
      targetNodeId: 'auto',
      useProxy: false,
    };
    this._schemaReady = null;
  }

  async ensureSchema() {
    if (this._schemaReady) return this._schemaReady;
    this._schemaReady = (async () => {
      if (!this.db?.pool) return;
      await this.db.pool.query(`
        CREATE TABLE IF NOT EXISTS dl_sms_batch_tasks (
          id              SERIAL PRIMARY KEY,
          batch_id        TEXT NOT NULL DEFAULT '',
          channel_id      TEXT NOT NULL DEFAULT '',
          channel_name    TEXT NOT NULL DEFAULT '',
          phone           TEXT NOT NULL DEFAULT '',
          status          TEXT NOT NULL DEFAULT 'queued',
          stage           TEXT NOT NULL DEFAULT 'queued',
          message         TEXT NOT NULL DEFAULT '',
          account_id      TEXT NOT NULL DEFAULT '',
          account_name    TEXT NOT NULL DEFAULT '',
          bound_node_id   TEXT NOT NULL DEFAULT '',
          bound_node_name TEXT NOT NULL DEFAULT '',
          target_node_id  TEXT NOT NULL DEFAULT 'auto',
          proxy_used      TEXT NOT NULL DEFAULT '',
          created_at      BIGINT NOT NULL DEFAULT 0,
          started_at      BIGINT NOT NULL DEFAULT 0,
          finished_at     BIGINT NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_dl_sms_batch_tasks_created ON dl_sms_batch_tasks(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_dl_sms_batch_tasks_channel ON dl_sms_batch_tasks(channel_id);
        CREATE INDEX IF NOT EXISTS idx_dl_sms_batch_tasks_node ON dl_sms_batch_tasks(bound_node_id);
      `);
      // 服务重启时把残留的运行中/排队任务标记为 stopped，避免幽灵状态
      await this.db.pool.query(
        `UPDATE dl_sms_batch_tasks SET status = 'stopped', stage = 'stopped', message = CASE WHEN message = '' THEN '服务重启自动中止' ELSE message END, finished_at = $1 WHERE status IN ('queued', 'running')`,
        [Date.now()],
      );
    })();
    return this._schemaReady;
  }

  async #insertTask(row) {
    await this.ensureSchema();
    const { rows } = await this.db.pool.query(
      `INSERT INTO dl_sms_batch_tasks
       (batch_id, channel_id, channel_name, phone, status, stage, message, target_node_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [
        row.batchId || '',
        row.channelId || '',
        row.channelName || '',
        row.phone || '',
        row.status || 'queued',
        row.stage || 'queued',
        row.message || '',
        row.targetNodeId || 'auto',
        row.createdAt || Date.now(),
      ],
    );
    return rows[0].id;
  }

  async #updateTask(id, patch = {}) {
    await this.ensureSchema();
    const map = {
      phone: 'phone',
      status: 'status',
      stage: 'stage',
      message: 'message',
      accountId: 'account_id',
      accountName: 'account_name',
      boundNodeId: 'bound_node_id',
      boundNodeName: 'bound_node_name',
      proxyUsed: 'proxy_used',
      startedAt: 'started_at',
      finishedAt: 'finished_at',
    };
    const sets = [];
    const vals = [];
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) {
        vals.push(patch[k]);
        sets.push(`${col} = $${vals.length}`);
      }
    }
    if (!sets.length) return;
    vals.push(id);
    await this.db.pool.query(`UPDATE dl_sms_batch_tasks SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  }

  /** 按集群各节点剩余容量自动均衡挑选落地机器（或校验指定机器）。 */
  async #reserveTargetNode(requestedNodeId = 'auto') {
    if (!this.clusterManager) {
      return { nodeId: '', nodeName: '本机' };
    }
    const reqId = String(requestedNodeId || 'auto').trim();
    if (reqId && reqId !== 'auto') {
      const bindInfo = await this.clusterManager.assertCanBindAccount(reqId);
      const cur = this.nodeInflight.get(bindInfo.nodeId) || 0;
      const nodes = await this.clusterManager.listNodesEnriched();
      const target = nodes.find((n) => n.nodeId === bindInfo.nodeId);
      const bound = Number(target?.boundAccountCount ?? target?.boundCount ?? 0);
      if (target && target.maxAccounts > 0 && bound + cur >= target.maxAccounts) {
        throw new Error(`目标节点「${target.nodeName}」剩余容量不足（${bound}+${cur}/${target.maxAccounts}）`);
      }
      this.nodeInflight.set(bindInfo.nodeId, cur + 1);
      return { nodeId: bindInfo.nodeId, nodeName: bindInfo.nodeName };
    }

    const now = Date.now();
    const nodes = await this.clusterManager.listNodesEnriched();
    const candidates = nodes
      .filter((n) => n.enabled && n.online && !(Number(n.circuitUntil) > now))
      .map((n) => {
        const inflight = this.nodeInflight.get(n.nodeId) || 0;
        const cap = Number(n.maxAccounts) > 0 ? Number(n.maxAccounts) : 9999;
        const used = Number(n.boundAccountCount ?? n.boundCount ?? 0) + inflight;
        const remaining = cap - used;
        return { ...n, inflight, used, remaining };
      })
      .filter((n) => n.remaining > 0)
      .sort((a, b) => b.remaining - a.remaining || a.used - b.used);

    if (!candidates.length) {
      throw new Error('集群无可用落地节点（请检查节点是否在线、已启用且未达账号上限）');
    }
    const picked = candidates[0];
    this.nodeInflight.set(picked.nodeId, picked.inflight + 1);
    return { nodeId: picked.nodeId, nodeName: picked.nodeName };
  }

  #releaseTargetNode(nodeId) {
    if (!nodeId) return;
    const cur = this.nodeInflight.get(nodeId) || 0;
    if (cur <= 1) this.nodeInflight.delete(nodeId);
    else this.nodeInflight.set(nodeId, cur - 1);
  }

  async start({ channelId = 'card_pool_v1', targetCount = 5, concurrency = 3, targetNodeId = 'auto', useProxy = false } = {}) {
    await this.ensureSchema();
    const provider = this.channelRegistry.getProvider(channelId);
    const cfg = await this.channelRegistry.getConfig(channelId);
    provider.validateConfig(cfg);

    const count = Math.max(1, Math.min(100, Math.round(Number(targetCount) || 1)));
    const conc = 1;
    const reqNode = String(targetNodeId || 'auto').trim() || 'auto';
    this.concurrency = conc;
    this.stopping = false;
    this.lastConfig = { channelId, targetCount: count, concurrency: conc, targetNodeId: reqNode, useProxy: Boolean(useProxy) };

    const batchId = `B${Date.now()}`;
    const createdIds = [];
    for (let i = 0; i < count; i++) {
      const id = await this.#insertTask({
        batchId,
        channelId: provider.meta.id,
        channelName: provider.meta.name,
        status: 'queued',
        stage: 'queued',
        message: '等待分配执行',
        targetNodeId: reqNode,
        createdAt: Date.now(),
      });
      this.queue.push({
        id,
        batchId,
        channelId: provider.meta.id,
        channelName: provider.meta.name,
        targetNodeId: reqNode,
        useProxy: Boolean(useProxy),
      });
      createdIds.push(id);
    }

    this.running = true;
    this.log(`[接码批次] 已启动 ${count} 个任务（渠道=${provider.meta.name}，并发=${conc}，落地策略=${reqNode === 'auto' ? '自动均衡' : reqNode}）`);
    this.#pumpWorkers();
    return { started: createdIds.length, batchId };
  }

  async stop() {
    this.stopping = true;
    const dropped = this.queue.splice(0, this.queue.length);
    const now = Date.now();
    for (const item of dropped) {
      await this.#updateTask(item.id, { status: 'stopped', stage: 'stopped', message: '用户手动停止', finishedAt: now }).catch(() => {});
    }
    for (const ac of this.abortControllers.values()) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    if (this.activeWorkers === 0) {
      this.running = false;
      this.stopping = false;
    }
    this.log(`[接码批次] 已触发停止（取消排队 ${dropped.length} 个，等待 ${this.activeWorkers} 个在途任务收尾）`);
    return { stoppedQueued: dropped.length, activeWorkers: this.activeWorkers };
  }

  #pumpWorkers() {
    if (!this.running || this.stopping) return;
    const desired = Math.min(this.concurrency, this.activeWorkers + this.queue.length);
    while (this.activeWorkers < desired && this.queue.length > 0) {
      const job = this.queue.shift();
      this.activeWorkers++;
      this.#runJob(job)
        .catch((err) => this.log(`[接码批次] 任务 #${job.id} 异常：${err.message || err}`))
        .finally(() => {
          this.activeWorkers--;
          if (this.stopping && this.activeWorkers === 0) {
            this.running = false;
            this.stopping = false;
          } else if (!this.stopping && this.queue.length > 0) {
            this.#pumpWorkers();
          } else if (this.activeWorkers === 0 && this.queue.length === 0) {
            this.running = false;
          }
        });
    }
  }

  async #acquireOptionalProxy(useProxy) {
    if (!useProxy || !this.proxyPool) return '';
    try {
      // 批量接码显式勾选 useProxy=true 时，即使全局代理开关（保活/养号/生视频直连）关闭，也强制从代理池取动态代理
      const got = await this.proxyPool.acquire?.({ ignoreDisabled: true });
      if (typeof got === 'string') return got;
      if (got && got.url) return String(got.url);
    } catch { /* ignore */ }
    return '';
  }

  async #runJob(job) {
    const ac = new AbortController();
    this.abortControllers.set(job.id, ac);
    let reservedNode = null;
    let client = null;
    let profileDir = '';

    const setStage = async (stage, message = '') => {
      await this.#updateTask(job.id, { status: 'running', stage, message });
    };

    try {
      await this.#updateTask(job.id, { status: 'running', stage: 'acquiring_phone', startedAt: Date.now(), message: '正在分配落地机器并向渠道取号...' });

      // 1. 预留集群落地节点
      reservedNode = await this.#reserveTargetNode(job.targetNodeId);
      await this.#updateTask(job.id, {
        boundNodeId: reservedNode.nodeId,
        boundNodeName: reservedNode.nodeName,
        message: `已分配落地节点「${reservedNode.nodeName}」，正在取号...`,
      });

      // 2. 渠道取号
      const provider = this.channelRegistry.getProvider(job.channelId);
      const cfg = await this.channelRegistry.getConfig(job.channelId);
      const acquired = await provider.acquirePhone(cfg, {
        signal: ac.signal,
        onLog: (msg) => {
          this.#updateTask(job.id, { message: msg }).catch(() => {});
        },
      });
      const phone = acquired.phone;
      await this.#updateTask(job.id, { phone, stage: 'sending_sms', message: `已取号 ${phone}，准备发码...` });

      // 3. 发码前快照残留旧码
      const staleCode = provider.snapshotStaleCode
        ? await provider.snapshotStaleCode(cfg, phone, { token: acquired.token }).catch(() => null)
        : null;

      // 4. 独立浏览器 Profile + 可选代理发码
      const proxy = await this.#acquireOptionalProxy(job.useProxy);
      if (proxy) {
        const maskedProxy = proxy.replace(/\/\/[^@]*@/, '//***@');
        await this.#updateTask(job.id, { proxyUsed: maskedProxy });
      }
      profileDir = path.join(this.projectRoot, 'runtime', 'sms-batch-profiles', `p_${job.id}_${phone}`);
      // 强制清空同名残留目录，杜绝跨账号 Cookie/SSO（如 bd_sso_hi3jfd）污染
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
      await fsp.mkdir(profileDir, { recursive: true });

      if (this.deviceProfileStore && phone) {
        await this.deviceProfileStore.ensurePhoneLocal(phone).catch(() => {});
      }
      client = new PassportClient({
        transport: 'browser',
        profileDir,
        deviceFile: deviceFileForPhone(phone) || undefined,
        proxy: proxy || undefined,
        logger: () => {},
      });
      await client.initSession();
      if (ac.signal.aborted) throw new Error('任务已停止');
      await client.sendCode(phone);
      await setStage('waiting_code', '豆包验证码已发出，等待渠道回传...');

      // 5. 轮询收码
      const code = await provider.waitForCode(cfg, phone, {
        token: acquired.token,
        staleCode,
        signal: ac.signal,
        onLog: (msg) => {
          this.#updateTask(job.id, { message: msg }).catch(() => {});
        },
      });

      // 6. 模拟真人看短信与输入验证码的 1.5~3.5 秒停顿，再提交登录
      const humanDelayMs = 1500 + Math.floor(Math.random() * 2000);
      await setStage('logging_in', `收到验证码 ${code}，拟人停顿 ${(humanDelayMs / 1000).toFixed(1)}s 后提交登录...`);
      await new Promise((r) => setTimeout(r, humanDelayMs));
      if (ac.signal.aborted) throw new Error('任务已停止');
      const result = await client.login(phone, code, { sessionReady: true });
      if (this.deviceProfileStore && phone) {
        this.deviceProfileStore.pushPhoneToDb(phone).catch(() => {});
      }
      if (result.status === 'need_account') {
        throw new Error(`该手机号已绑定多个豆包号（${(result.accounts || []).length} 个），跳过入库`);
      }

      // 7. 预热豆包网页端提取真实三元组并落库绑定到目标机器（直接复用网页登录返回的 result.user，不再混打桌面端 info 接口）
      await setStage('saving_account', `登录成功，正在落库到「${reservedNode.nodeName}」...`);
      const info = null;
      let webTriplet = {};
      try {
        const nav = client.browser || client.transport;
        if (nav && typeof nav.navigateAny === 'function') {
          await nav.navigateAny('https://www.doubao.com/chat/', 8000);
          // 轮询等待 sec-sdk 签发 s_v_web_id（最多 8 次 × 1.5s = 12s），尽量在注册落库阶段即拿齐人机指纹
          for (let waitIdx = 0; waitIdx < 8; waitIdx += 1) {
            await sleep(1500);
            const curCk = typeof nav.cookies === 'function' ? await nav.cookies().catch(() => ({})) : {};
            if (curCk && curCk.s_v_web_id) break;
          }
          const extracted = await nav.evalJs(`(() => {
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
      } catch { /* ignore */ }

      const cookieFileName = `doubao_sms_${phone}.json`;
      const cookieFullPath = path.join(this.cookieDir, cookieFileName);
      await fsp.mkdir(this.cookieDir, { recursive: true });
      await client.saveCookies(cookieFullPath);
      const cookiesFinal = JSON.parse(await fsp.readFile(cookieFullPath, 'utf8'));
      if (cookiesFinal.s_v_web_id) cookiesFinal.fp = String(cookiesFinal.s_v_web_id);
      if (webTriplet.web_id) cookiesFinal.web_id = String(webTriplet.web_id);
      if (webTriplet.device_id) cookiesFinal.device_id = String(webTriplet.device_id);
      else if (webTriplet.web_id && !cookiesFinal.device_id) cookiesFinal.device_id = String(webTriplet.web_id);

      const regUser = info
        ? { userId: info.user_id_str || info.user_id, name: info.name, secUid: info.sec_uid || '', mobile: info.mobile || phone }
        : result.user
          ? { userId: result.user.user_id_str || result.user.user_id, name: result.user.name, mobile: phone }
          : { userId: '', name: `豆包_${phone.slice(-4)}`, mobile: phone };

      const accId = await this.accountStore.upsertFromLogin(regUser, cookiesFinal, cookieFileName, {
        phone,
        source: job.channelId,
        loginMethod: 'doubao_sms',
        targetNodeId: reservedNode.nodeId,
      });
      const savedAcc = this.accountStore.get(accId);
      const finalNodeId = savedAcc?.boundNodeId || reservedNode.nodeId;
      const finalNodeName = savedAcc?.boundNodeName || reservedNode.nodeName;

      await this.#updateTask(job.id, {
        status: 'success',
        stage: 'success',
        accountId: accId,
        accountName: savedAcc?.name || regUser.name || '',
        boundNodeId: finalNodeId,
        boundNodeName: finalNodeName,
        message: `入库成功，已落到「${finalNodeName}」`,
        finishedAt: Date.now(),
      });
      this.log(`[接码批次] #${job.id} 成功：${phone} → ${savedAcc?.name || accId}（落到 ${finalNodeName}）`);
    } catch (err) {
      const stopped = ac.signal.aborted || String(err?.message || '').includes('任务已停止');
      await this.#updateTask(job.id, {
        status: stopped ? 'stopped' : 'failed',
        stage: stopped ? 'stopped' : 'failed',
        message: String(err?.message || err || '执行失败').slice(0, 300),
        finishedAt: Date.now(),
      }).catch(() => {});
      this.log(`[接码批次] #${job.id} ${stopped ? '已停止' : '失败'}：${err?.message || err}`);
    } finally {
      this.abortControllers.delete(job.id);
      if (reservedNode?.nodeId) this.#releaseTargetNode(reservedNode.nodeId);
      if (client) await client.close().catch(() => {});
      if (profileDir) {
        await closeSharedTransport(profileDir).catch(() => {});
        await sleep(900);
        await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 400 }).catch(() => {});
      }
    }
  }

  async status({ channelId = '', boundNodeId = '', limit = 100 } = {}) {
    await this.ensureSchema();
    const conds = [];
    const params = [];
    if (channelId) {
      params.push(String(channelId));
      conds.push(`channel_id = $${params.length}`);
    }
    if (boundNodeId) {
      params.push(String(boundNodeId));
      conds.push(`bound_node_id = $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const lim = Math.max(10, Math.min(300, Number(limit) || 100));
    params.push(lim);

    const { rows } = await this.db.pool.query(
      `SELECT * FROM dl_sms_batch_tasks ${where} ORDER BY id DESC LIMIT $${params.length}`,
      params,
    );

    const { rows: summaryRows } = await this.db.pool.query(
      `SELECT status, COUNT(*)::int AS cnt FROM dl_sms_batch_tasks ${where} GROUP BY status`,
      params.slice(0, -1),
    );
    const summary = { total: 0, queued: 0, running: 0, success: 0, failed: 0, stopped: 0 };
    for (const r of summaryRows) {
      summary.total += r.cnt;
      if (r.status in summary) summary[r.status] = r.cnt;
    }

    const { rows: nodeRows } = await this.db.pool.query(
      `SELECT bound_node_id, bound_node_name, COUNT(*)::int AS cnt
       FROM dl_sms_batch_tasks
       WHERE status = 'success' AND bound_node_id <> ''
       ${channelId ? 'AND channel_id = $1' : ''}
       GROUP BY bound_node_id, bound_node_name
       ORDER BY cnt DESC`,
      channelId ? [String(channelId)] : [],
    );

    const tasks = rows.map((r) => ({
      id: r.id,
      batchId: r.batch_id,
      channelId: r.channel_id,
      channelName: r.channel_name,
      phone: r.phone,
      status: r.status,
      stage: r.stage,
      stageLabel: STAGE_LABEL[r.stage] || r.stage,
      message: r.message,
      accountId: r.account_id,
      accountName: r.account_name,
      boundNodeId: r.bound_node_id,
      boundNodeName: r.bound_node_name,
      targetNodeId: r.target_node_id,
      proxyUsed: r.proxy_used,
      createdAt: Number(r.created_at) || 0,
      startedAt: Number(r.started_at) || 0,
      finishedAt: Number(r.finished_at) || 0,
    }));

    return {
      running: this.running,
      stopping: this.stopping,
      concurrency: this.concurrency,
      activeWorkers: this.activeWorkers,
      queuedInMemory: this.queue.length,
      lastConfig: this.lastConfig,
      summary,
      nodeDistribution: nodeRows.map((r) => ({
        nodeId: r.bound_node_id,
        nodeName: r.bound_node_name || r.bound_node_id,
        count: r.cnt,
      })),
      tasks,
    };
  }

  async clearHistory() {
    await this.ensureSchema();
    const res = await this.db.pool.query(
      `DELETE FROM dl_sms_batch_tasks WHERE status IN ('success', 'failed', 'stopped')`,
    );
    return { deleted: res.rowCount || 0 };
  }
}

module.exports = { SmsBatchEngine };
