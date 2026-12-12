'use strict';

/**
 * 清单接码（5 槽并行）分布式执行引擎
 *
 * 核心设计：
 * 1. 所有 5 槽任务与明细持久化在共享 PostgreSQL（dl_sms_list_jobs / dl_sms_list_items），
 *    由目标落地服务器本机认领执行（关网页/本地重启不中断，异机真并行、同机自动串行）。
 * 2. 每槽独立拉取各自的接码链接（不碰全局 smsReceiver 单例），发码前记录 maxId，
 *    优先按 COM 卡槽精确匹配，无 COM 时退回前 2 + 后 4 匹配。
 * 3. 强制通过 proxyPool.acquireStrict() 获取经 4.5s 豆包预检 + 24h 去重的动态代理，
 *    全池耗尽/不可用时立即熔断停跑并告警，绝不降级直连。
 * 4. 两轮接码策略：
 *    - 第一轮：40s 快速等码，先扫完 95% 正常卡；未收到码暂存 retry_slow 不原地死等；
 *    - 第二轮：复核 retry_slow 慢卡，先查首轮是否有延迟短信记录，再重发并预留 90s 等码；
 *      仍无短信直接判定「不可用卡（sms_failed）」，不再死磕。
 * 5. 登录成功后趁同一动态代理浏览器未关闭，顺手访问 doubao.com/chat/ 采齐 s_v_web_id；
 *    try/finally 严格关闭 Chrome 并自动删除临时 Chrome Profile 缓存目录（防 251 号爆盘）。
 */

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { PassportClient, describeUser } = require('./passport');
const { closeSharedTransport } = require('./browser-transport');
const { deviceFileForPhone } = require('./device');

const TEMPLATES_KEY = 'sms_list_templates';
const PASS1_POLL_MS = 45_000;
const PASS2_NO_PREV_CODE_POLL_MS = 120_000; // 之前未收到码时固定延长等待到 120s
const PASS2_DELAYED_DEFAULT_POLL_MS = 160_000;
const ADAPTIVE_EXTRA_WAIT_MS = 20_000; // 之前收到过码时：上次发码-收码耗时 + 20s
const SEND_CODE_TIMEOUT_SEC = 35;
const RISK_STREAK_LIMIT = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

/** 解析「COM97 13027682152」或纯「13027682152」多行文本，自动去重 */
function parseSmsListInput(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const phoneM = line.match(/\b(1[3-9]\d{9})\b/);
    if (!phoneM) continue;
    const phone = phoneM[1];
    if (seen.has(phone)) continue;
    seen.add(phone);
    const comM = line.match(/\b(COM\d+)\b/i);
    const com = comM ? comM[1].toUpperCase() : '';
    out.push({ com, phone });
  }
  return out;
}

/** 兼容网页地址（http://sms.newszfang.vip:3000/<token>）和直连 API 地址 */
function parseSmsGatewayUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    const qToken = u.searchParams.get('token');
    if (qToken) {
      return {
        baseUrl: `${u.protocol}//${u.host}`,
        token: qToken.trim(),
        apiUrl: `${u.protocol}//${u.host}/api/smslist?token=${encodeURIComponent(qToken.trim())}`,
      };
    }
    const segs = u.pathname.split('/').filter(Boolean);
    const last = segs[segs.length - 1] || '';
    if (last && last.length >= 8) {
      return {
        baseUrl: `${u.protocol}//${u.host}`,
        token: last,
        apiUrl: `${u.protocol}//${u.host}/api/smslist?token=${encodeURIComponent(last)}`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchGatewayMessages(apiUrl) {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(apiUrl, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (err) {
      lastErr = err;
      await sleep(1000);
    }
  }
  throw lastErr;
}

function getMaxMessageId(messages) {
  let maxId = 0;
  for (const m of messages || []) {
    const id = Number(m?.id || 0);
    if (Number.isFinite(id) && id > maxId) maxId = id;
  }
  return maxId;
}

function matchSmsItem(item, com, phone) {
  const comNum = String(com || '').replace(/^COM/i, '').trim();
  const itemCom = String(item?.com ?? '').replace(/^COM/i, '').trim();
  const rawSim = String(item?.simnum ?? '').trim().replace(/^\+?86(?=\d{7,}|1[3-9])/, '');
  const simMatchPhone = (s, p) => {
    if (!s || p.length !== 11) return true;
    const digits = s.replace(/\D/g, '');
    if (digits.length === 11) return digits === p;
    // 兼容 13*****3849（前2+后4）、132****3849（前3+后4）等不同脱敏掩码格式
    const masked = s.match(/^(\d{2,4})\*+(\d{2,4})$/);
    if (masked) return p.startsWith(masked[1]) && p.endsWith(masked[2]);
    return s.startsWith(p.slice(0, 2)) && s.endsWith(p.slice(-4));
  };
  if (comNum && itemCom) {
    if (itemCom !== comNum) return false;
    // 若网关同时回传了可读 simnum，交叉核验号段前后缀以防卡槽换卡串号
    if (rawSim && /\d{3}/.test(rawSim) && phone.length === 11) {
      return simMatchPhone(rawSim, phone);
    }
    return true;
  }
  if (rawSim && phone.length === 11) {
    return simMatchPhone(rawSim, phone);
  }
  return false;
}

function extractDoubaoCode(content) {
  const s = String(content || '');
  if (!/豆包|doubao|字节|飞书/i.test(s)) return '';
  const m = s.match(/(?:验证码[^\d]{0,6}|code[^\d]{0,6})(\d{4,6})/i) || s.match(/\b(\d{6})\b/);
  return m ? m[1] : '';
}

function isProxyOrNetworkError(msg) {
  return /代理.*不可用|端口不通|已拒绝启动|timeout|aborted|Failed to fetch|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(msg || ''));
}

function isRiskError(msg) {
  const s = String(msg || '');
  if (isProxyOrNetworkError(s)) return false;
  // error_code=7（访问太频繁）在换代理重试仍失败时本质是短效代理出口拥塞而非卡本身风控，归入 proxy_error 允许后续换代理补跑
  return /2156|2046|安全验证|滑块|1206|发送太频繁|命中风控|触发风控|暂不支持此操作/i.test(s);
}

/** 趁同一动态代理 Chrome 未关，导航至 doubao.com/chat/ 同 IP 采齐 s_v_web_id + web_id + device_id 三元组 */
async function harvestSameIpTriplet(browser, cookies) {
  if (!browser || !cookies) return;
  try {
    await browser.navigateAny('https://www.doubao.com/chat/', 11_000).catch(() => {});
    for (let k = 0; k < 8; k++) {
      const live = await browser.cookies().catch(() => null);
      if (live) {
        for (const [ck, cv] of Object.entries(live)) {
          if (cv) cookies[ck] = cv;
        }
      }
      if (cookies.s_v_web_id) break;
      await sleep(1200);
    }
    if (typeof browser.evalJs === 'function') {
      const extracted = await browser.evalJs(`(() => {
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
      if (extracted && typeof extracted === 'object') {
        if (extracted.web_id) cookies.web_id = String(extracted.web_id);
        if (extracted.device_id) cookies.device_id = String(extracted.device_id);
        else if (extracted.web_id && !cookies.device_id) cookies.device_id = String(extracted.web_id);
      }
    }
    if (cookies.s_v_web_id) cookies.fp = String(cookies.s_v_web_id);
  } catch { /* 非致命 */ }
}

async function safeRemoveDir(dir) {
  if (!dir) return;
  // Windows 上 Chrome 退出后子进程释放文件句柄需 ~0.6-1s，延迟+重试避免 EBUSY 静默残留
  await sleep(900);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 }).catch(() => {});
}

class SmsListEngine {
  constructor({
    db,
    accountStore,
    proxyPool,
    clusterManager,
    deviceProfileStore,
    cookieDir,
    profilesRoot,
    logger,
  }) {
    this.db = db;
    this.accountStore = accountStore;
    this.proxyPool = proxyPool;
    this.clusterManager = clusterManager;
    this.deviceProfileStore = deviceProfileStore || null;
    this.cookieDir = cookieDir;
    this.profilesRoot = profilesRoot;
    this.log = typeof logger === 'function' ? logger : (l) => console.log(`[sms-list] ${l}`);

    this._running = false;
    this._activePhone = '';
    this._timer = null;
    this._stoppedJobIds = new Set();
    this._lastSentAtByPhone = new Map();
  }

  isRunning() {
    return Boolean(this._running);
  }

  isPhoneBusy(phone) {
    const norm = String(phone || '').replace(/\D/g, '').slice(-11);
    return Boolean(norm && this._activePhone && this._activePhone === norm);
  }

  startWorker() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.#tick().catch((err) => this.log(`后台轮询异常：${err.message}`));
    }, 3000);
    if (typeof this._timer.unref === 'function') this._timer.unref();
    this.log('清单接码分布式认领器已启动（3s 轮询）');
  }

  stopWorker() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  async getTemplates() {
    const saved = await this.db.getSetting(TEMPLATES_KEY, null);
    if (Array.isArray(saved) && saved.length === 5) return saved;
    return [1, 2, 3, 4, 5].map((slotIndex) => ({
      slotIndex,
      smsUrl: '',
      targetNodeId: '',
      sourceTag: '',
    }));
  }

  async saveTemplates(templates) {
    if (!Array.isArray(templates)) return;
    const clean = [1, 2, 3, 4, 5].map((idx) => {
      const found = templates.find((t) => Number(t?.slotIndex) === idx) || {};
      return {
        slotIndex: idx,
        smsUrl: String(found.smsUrl || '').trim(),
        targetNodeId: String(found.targetNodeId || '').trim(),
        sourceTag: String(found.sourceTag || '').trim(),
      };
    });
    await this.db.setSetting(TEMPLATES_KEY, clean);
  }

  /** 提交 1~5 个槽位任务，自动跳过库里已启用的号，并返回各槽位预览/任务 ID */
  async startSlots(slots = []) {
    if (!Array.isArray(slots) || !slots.length) {
      throw new Error('请至少填写一个槽位');
    }

    // 1. 启动前强制检查动态代理池是否有至少 1 个 active 池
    const pools = await this.db.listProxyPools();
    const activePools = pools.filter((p) => p.status === 'active' && p.apiUrl);
    if (!activePools.length) {
      throw new Error('当前没有任何可用的动态代理池（或全部已耗尽），请先在「代理设置」添加/启用动态代理池后再启动');
    }

    // 2. 加载节点清单、各节点当前有效绑号数、在途接码明细与已启用手机号集合
    const [nodes, boundByNode, activeRes, inflightRes] = await Promise.all([
      this.db.listClusterNodes(),
      typeof this.db.countBoundAccountsByNode === 'function' ? this.db.countBoundAccountsByNode().catch(() => ({})) : {},
      this.db.pool.query(
        `SELECT phone FROM dl_doubao_accounts WHERE disabled = 0 AND invalid = 0 AND phone IS NOT NULL AND phone != ''`,
      ),
      this.db.pool.query(
        `SELECT i.phone, j.target_node_id
           FROM dl_sms_list_items i
           JOIN dl_sms_list_jobs j ON j.job_id = i.job_id
          WHERE j.status IN ('preparing', 'queued', 'running')
            AND i.status IN ('queued', 'running', 'retry_slow')`,
      ),
    ]);
    const now = Date.now();
    const nodeMap = new Map(nodes.map((n) => [n.nodeId, n]));
    const plannedByNode = new Map();
    const inflightPhones = new Set();
    for (const r of inflightRes.rows) {
      const p = String(r.phone || '').trim();
      const nid = String(r.target_node_id || '').trim();
      if (p) inflightPhones.add(p);
      if (nid) plannedByNode.set(nid, (plannedByNode.get(nid) || 0) + 1);
    }
    const activePhones = new Set(activeRes.rows.map((r) => String(r.phone).trim()));
    const seenAcrossSlots = new Set();

    const validatedSlots = [];
    const templatesToSave = await this.getTemplates();

    // 第一阶段：全槽位原子预校验（任一槽位报错均不落库半截任务）
    for (const rawSlot of slots) {
      const slotIndex = Math.max(1, Math.min(5, Number(rawSlot.slotIndex) || 1));
      const smsUrl = String(rawSlot.smsUrl || '').trim();
      const targetNodeId = String(rawSlot.targetNodeId || '').trim();
      const sourceTag = String(rawSlot.sourceTag || '').trim();
      const parsed = parseSmsListInput(rawSlot.rawText || '');

      const tIdx = templatesToSave.findIndex((t) => t.slotIndex === slotIndex);
      if (tIdx >= 0 && (smsUrl || targetNodeId || sourceTag)) {
        templatesToSave[tIdx] = { slotIndex, smsUrl, targetNodeId, sourceTag };
      }

      if (!parsed.length) continue;
      if (!parseSmsGatewayUrl(smsUrl)) {
        throw new Error(`槽位 #${slotIndex} 的接码链接格式无效，请填写类似 http://sms.newszfang.vip:3000/<token>`);
      }
      const node = nodeMap.get(targetNodeId);
      if (!node) {
        throw new Error(`槽位 #${slotIndex} 请先选择有效的目标落地服务器`);
      }
      const isConsole = String(node.nodeId || '').toLowerCase().startsWith('desktop-')
        || String(node.nodeName || '').toLowerCase().startsWith('desktop-')
        || Boolean(node.hostInfo?.consoleOnly);
      const isOnline = (now - Number(node.lastHeartbeatAt || 0)) < 60_000 && node.status !== 'offline';
      const isDraining = node.status === 'draining';
      if (isConsole || !node.enabled) {
        throw new Error(`槽位 #${slotIndex} 的目标节点「${node.nodeName}」未启用或为纯管理控制台，请选择已启用的云服务器`);
      }
      if (!isOnline) {
        throw new Error(`槽位 #${slotIndex} 的目标节点「${node.nodeName}」当前离线，无法认领接码任务`);
      }
      if (isDraining) {
        throw new Error(`槽位 #${slotIndex} 的目标节点「${node.nodeName}」处于排空维护状态，请更换其他在线服务器`);
      }

      const todo = [];
      let skippedCount = 0;
      for (const item of parsed) {
        if (activePhones.has(item.phone) || inflightPhones.has(item.phone) || seenAcrossSlots.has(item.phone)) {
          skippedCount += 1;
        } else {
          seenAcrossSlots.add(item.phone);
          todo.push(item);
        }
      }
      if (!todo.length) {
        throw new Error(`槽位 #${slotIndex} 的 ${parsed.length} 个号码全部已在号池启用或在途执行中，无需重复提交`);
      }
      const curBound = Number(boundByNode[node.nodeId] ?? node.boundAccountCount ?? 0);
      const alreadyPlanned = plannedByNode.get(node.nodeId) || 0;
      const maxCap = Number(node.maxAccounts || 251);
      if (curBound + alreadyPlanned + todo.length > maxCap) {
        throw new Error(
          `槽位 #${slotIndex} 目标节点「${node.nodeName}」剩余容量不足（当前已绑 ${curBound}/${maxCap}，在途+本次拟入 ${alreadyPlanned + todo.length} 个）`,
        );
      }
      plannedByNode.set(node.nodeId, alreadyPlanned + todo.length);
      validatedSlots.push({ slotIndex, smsUrl, sourceTag, node, todo, skippedCount });
    }

    if (!validatedSlots.length) {
      throw new Error('未识别到任何有效的 11 位手机号，请检查输入格式');
    }

    // 第二阶段：全部校验通过后再统一创建任务与明细
    const createdJobs = [];
    for (const v of validatedSlots) {
      const jobId = `SL${Date.now()}_S${v.slotIndex}_${crypto.randomBytes(2).toString('hex')}`;
      await this.db.createSmsListJob({
        jobId,
        slotIndex: v.slotIndex,
        smsUrl: v.smsUrl,
        sourceTag: v.sourceTag,
        targetNodeId: v.node.nodeId,
        targetNodeName: v.node.nodeName || v.node.nodeId,
        status: 'preparing',
        stage: 'preparing',
        message: `正在写入号码清单（${v.todo.length} 个）...`,
        totalCount: v.todo.length,
        skippedCount: v.skippedCount,
      });
      await this.db.insertSmsListItems(jobId, v.slotIndex, v.todo.map((x) => ({
        com: x.com,
        phone: x.phone,
        status: 'queued',
        message: '排队等待第一轮快速接码',
      })));
      const job = await this.db.updateSmsListJob(jobId, {
        status: 'queued',
        stage: 'queued',
        message: `待目标节点「${v.node.nodeName || v.node.nodeId}」认领执行（待导入 ${v.todo.length}，自动跳过已启用/重复 ${v.skippedCount}）`,
      });
      createdJobs.push(job);
    }

    await this.saveTemplates(templatesToSave);
    this.#tick().catch(() => {});
    return { jobs: createdJobs };
  }

  async stopJob(jobId = '') {
    if (jobId) {
      this._stoppedJobIds.add(jobId);
      await this.db.updateSmsListJob(jobId, {
        status: 'stopped',
        stage: 'stopped',
        message: '已手动停止',
        finishedAt: Date.now(),
      });
      return { stopped: 1 };
    }
    const jobs = await this.db.listSmsListJobs(50);
    let stopped = 0;
    for (const j of jobs) {
      if (['queued', 'running'].includes(j.status)) {
        this._stoppedJobIds.add(j.jobId);
        await this.db.updateSmsListJob(j.jobId, {
          status: 'stopped',
          stage: 'stopped',
          message: '已手动全部停止',
          finishedAt: Date.now(),
        });
        stopped += 1;
      }
    }
    return { stopped };
  }

  /** 仅重跑某任务里「代理异常」的号码（不可用卡与风控号不重跑） */
  async retryProxyErrors(jobId) {
    const oldJob = await this.db.getSmsListJob(jobId);
    if (!oldJob) throw new Error('未找到该接码任务');
    const items = await this.db.listSmsListItems({ jobId, limit: 2000 });
    const proxyFailed = items.filter((it) => it.status === 'failed' && it.failCategory === 'proxy_error');
    if (!proxyFailed.length) {
      throw new Error('该任务中没有「代理异常」的失败号码');
    }
    const rawText = proxyFailed.map((it) => `${it.com ? `${it.com} ` : ''}${it.phone}`).join('\n');
    return this.startSlots([{
      slotIndex: oldJob.slotIndex,
      smsUrl: oldJob.smsUrl,
      targetNodeId: oldJob.targetNodeId,
      sourceTag: oldJob.sourceTag,
      rawText,
    }]);
  }

  async status() {
    const [jobs, items, templates, pools] = await Promise.all([
      this.db.listSmsListJobs(50),
      this.db.listSmsListItems({ limit: 1500, newestFirst: true }),
      this.getTemplates(),
      this.db.listProxyPools(),
    ]);
    const activePools = pools.filter((p) => p.status === 'active' && p.apiUrl);
    const exhaustedPools = pools.filter((p) => p.status === 'exhausted');
    const totalRemaining = activePools.reduce((sum, p) => sum + (p.remaining || 0), 0);

    // 按手机号取最新一次状态归档，自动剔除后续补跑已成功或已在有效号池中的号码
    const activePhones = new Set(
      (this.accountStore?.accounts || [])
        .filter((a) => a && !a.disabled && !a.invalid && a.phone)
        .map((a) => String(a.phone)),
    );
    const jobMap = new Map(jobs.map((j) => [j.jobId, j]));
    const proxyFailCountByJob = new Map();
    for (const it of items) {
      if (it.status === 'failed' && it.failCategory === 'proxy_error') {
        proxyFailCountByJob.set(it.jobId, (proxyFailCountByJob.get(it.jobId) || 0) + 1);
      }
    }
    const enrichedJobs = jobs.map((j) => ({
      ...j,
      proxyFailCount: proxyFailCountByJob.get(j.jobId) || 0,
    }));
    const seenPhones = new Set();
    const failedSummary = {
      sms_failed: [],
      risk_blocked: [],
      proxy_error: [],
    };
    for (const it of items) {
      const phoneKey = String(it.phone || '').trim();
      if (phoneKey) {
        if (seenPhones.has(phoneKey)) continue;
        seenPhones.add(phoneKey);
        if (activePhones.has(phoneKey)) continue;
      }
      if (it.status !== 'failed') continue;
      const parentJob = jobMap.get(it.jobId);
      const enriched = {
        ...it,
        sourceTag: parentJob?.sourceTag || '',
        targetNodeName: parentJob?.targetNodeName || '',
      };
      if (it.failCategory === 'sms_failed') failedSummary.sms_failed.push(enriched);
      else if (it.failCategory === 'risk_blocked') failedSummary.risk_blocked.push(enriched);
      else failedSummary.proxy_error.push(enriched);
    }

    return {
      jobs: enrichedJobs,
      items,
      templates,
      failedSummary,
      proxyStatus: {
        activeCount: activePools.length,
        exhaustedCount: exhaustedPools.length,
        totalCount: pools.length,
        totalRemaining,
        allExhausted: activePools.length === 0,
      },
    };
  }

  // ── 本机分布式认领与串行执行 ──────────────────────────────────────

  async #tick() {
    if (this._running) return;
    if (this.clusterManager && (this.clusterManager.isConsoleOnly || !this.clusterManager.isEnabled())) return;
    const myNodeId = this.clusterManager?.nodeId || '';
    if (!myNodeId) return;
    const jobs = await this.db.listSmsListJobs(30);
    // 严格只认领明确指定给本机（targetNodeId === myNodeId）的任务，并通过 PG 原子 claim 锁定
    const mine = jobs
      .filter((j) => (j.status === 'queued' || j.status === 'running') && Boolean(j.targetNodeId) && j.targetNodeId === myNodeId)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (!mine.length) return;

    this._running = true;
    try {
      const claimed = (typeof this.db.claimSmsListJob === 'function')
        ? await this.db.claimSmsListJob(mine[0].jobId, myNodeId)
        : mine[0];
      if (!claimed) return;
      await this.#runJob(claimed);
    } finally {
      this._activePhone = '';
      this._running = false;
    }
  }

  async #isStopped(jobId) {
    if (this._stoppedJobIds.has(jobId)) return true;
    const latest = await this.db.getSmsListJob(jobId);
    if (!latest || latest.status === 'stopped') {
      this._stoppedJobIds.add(jobId);
      return true;
    }
    return false;
  }

  async #runJob(job) {
    const { jobId, slotIndex, smsUrl, sourceTag } = job;
    const gw = parseSmsGatewayUrl(smsUrl);
    if (!gw) {
      await this.db.updateSmsListJob(jobId, {
        status: 'failed', stage: 'failed', message: '接码链接格式无效', finishedAt: Date.now(),
      });
      return;
    }

    this.log(`开始执行槽位 #${slotIndex} 任务 ${jobId}（${job.totalCount} 个号，节点 ${job.targetNodeName}）`);
    await this.db.updateSmsListJob(jobId, {
      status: 'running',
      stage: 'pass1',
      message: '第一轮：快速接码扫描中（40s 等码）',
      startedAt: job.startedAt || Date.now(),
    });

    const pass1MaxIds = new Map(); // item.id -> maxId before pass1 send
    const pass1SentAts = new Map(); // item.id -> timestamp when pass1 sendCode completed
    let successCount = job.successCount || 0;
    let failCount = job.failCount || 0;
    let riskStreak = job.riskStreak || 0;
    let abortedByProxy = false;
    let abortedByRisk = false;

    const allItems = await this.db.listSmsListItems({ jobId, limit: 2000 });
    const pass1Items = allItems.filter((it) => it.status === 'queued' || it.status === 'running');

    // 预拉一次历史收件箱与历史重跑记录，支持跨任务重跑时自动识别是否曾收到过码
    let initialMsgs = [];
    try {
      initialMsgs = await fetchGatewayMessages(gw.apiUrl);
    } catch { /* ignore */ }
    let prevItemsByPhone = new Map();
    try {
      const phones = pass1Items.map((it) => it.phone).filter(Boolean);
      if (phones.length && this.db?.pool) {
        const histRes = await this.db.pool.query(
          `SELECT DISTINCT ON (phone) phone, status, fail_category, delayed_sms_found, message, created_at, updated_at
           FROM dl_sms_list_items
           WHERE job_id != $1 AND phone = ANY($2)
           ORDER BY phone, id DESC`,
          [jobId, phones],
        );
        for (const row of histRes.rows) {
          prevItemsByPhone.set(String(row.phone), row);
        }
      }
    } catch { /* ignore */ }

    for (let i = 0; i < pass1Items.length; i++) {
      if (await this.#isStopped(jobId)) return;
      const item = pass1Items[i];
      const hasPrevAttempt = prevItemsByPhone.has(item.phone);
      let itemPollMs = PASS1_POLL_MS;
      let effectivePassNum = 1;
      let prevHadCode = false;
      if (hasPrevAttempt) {
        const calc = this.#computeAdaptivePollInfo({
          msgs: initialMsgs,
          item,
          prevDbRow: prevItemsByPhone.get(item.phone) || null,
          prevSentAt: this._lastSentAtByPhone.get(item.phone) || 0,
        });
        itemPollMs = calc.pollMs;
        prevHadCode = calc.hadCode;
        effectivePassNum = 2; // 历史失败号重跑直接按自适应时长单轮终审，不再重复二轮死等
      }
      this._activePhone = item.phone;
      const res = await this.#processOneItem({
        job, gw, item, passNum: effectivePassNum, pollMs: itemPollMs, delayedFound: prevHadCode,
      });
      this._activePhone = '';
      if (res.outcome === 'stopped' || (await this.#isStopped(jobId))) return;

      if (res.preMaxId != null) pass1MaxIds.set(item.id, res.preMaxId);
      if (res.sentAt) pass1SentAts.set(item.id, res.sentAt);

      if (res.outcome === 'success') {
        successCount += 1;
        riskStreak = 0;
      } else if (res.outcome === 'retry_slow') {
        riskStreak = 0;
      } else if (res.outcome === 'proxy_exhausted') {
        failCount += 1;
        abortedByProxy = true;
        await this.db.updateSmsListJob(jobId, {
          status: 'failed',
          stage: 'proxy_exhausted',
          message: `强制熔断：${res.reason}（已停止后续发码，拒绝直连）`,
          successCount,
          failCount,
          finishedAt: Date.now(),
        });
        return;
      } else if (res.outcome === 'risk_blocked') {
        failCount += 1;
        riskStreak += 1;
        if (riskStreak >= RISK_STREAK_LIMIT) {
          abortedByRisk = true;
          await this.db.updateSmsListJob(jobId, {
            status: 'stopped',
            stage: 'risk_circuit',
            message: `风控熔断：连续 ${riskStreak} 个号触发豆包风控/频控，已自动暂停该槽位`,
            successCount,
            failCount,
            riskStreak,
            finishedAt: Date.now(),
          });
          return;
        }
      } else {
        failCount += 1;
        riskStreak = 0;
      }

      await this.db.updateSmsListJob(jobId, {
        successCount,
        failCount,
        riskStreak,
        message: `第一轮进度 ${i + 1}/${pass1Items.length}（成功 ${successCount} · 失败 ${failCount}）`,
      });

      if (i < pass1Items.length - 1 && !(await this.#isStopped(jobId))) {
        await sleep(randInt(10, 16) * 1000);
      }
    }

    if (abortedByProxy || abortedByRisk || (await this.#isStopped(jobId))) return;

    // ── 第二轮：慢卡终审复核（有延迟码按「上次发码-收码耗时+20s」，无历史收码按 120s） ──
    const refreshed = await this.db.listSmsListItems({ jobId, limit: 2000 });
    const slowItems = refreshed.filter((it) => it.status === 'retry_slow');
    if (slowItems.length > 0) {
      await this.db.updateSmsListJob(jobId, {
        stage: 'pass2',
        message: `第二轮：正在复核 ${slowItems.length} 张首轮未收码卡（自适应等码终审）`,
      });

      for (let i = 0; i < slowItems.length; i++) {
        if (await this.#isStopped(jobId)) return;
        const item = slowItems[i];
        const prevMaxId = pass1MaxIds.get(item.id) || 0;
        const prevSentAt = pass1SentAts.get(item.id) || this._lastSentAtByPhone.get(item.phone) || 0;

        let delayedFound = false;
        let existingCode = '';
        let adaptivePollMs = PASS2_NO_PREV_CODE_POLL_MS;
        try {
          const msgs = await fetchGatewayMessages(gw.apiUrl);
          const matched = [];
          for (const m of msgs) {
            if (Number(m?.id || 0) <= prevMaxId) continue;
            if (!matchSmsItem(m, item.com, item.phone)) continue;
            const c = extractDoubaoCode(m?.content);
            if (c) matched.push({ m, code: c, id: Number(m?.id || 0) });
          }
          if (matched.length) {
            delayedFound = true;
            matched.sort((a, b) => b.id - a.id);
            const newest = matched[0];
            const rawTime = String(newest.m?.time || '').trim();
            const parsedTs = rawTime ? Date.parse(rawTime.replace(' ', 'T') + '+08:00') : 0;
            if (parsedTs > 0 && prevSentAt > 0 && parsedTs >= prevSentAt - 5000) {
              const lastLatencyMs = Math.max(15_000, parsedTs - prevSentAt);
              adaptivePollMs = Math.min(260_000, Math.max(45_000, lastLatencyMs + ADAPTIVE_EXTRA_WAIT_MS));
            } else {
              adaptivePollMs = PASS2_DELAYED_DEFAULT_POLL_MS;
            }
            if (!parsedTs || (Date.now() - parsedTs) < 250_000) {
              existingCode = newest.code;
            }
          }
        } catch { /* ignore */ }

        const effectivePollMs = delayedFound ? adaptivePollMs : PASS2_NO_PREV_CODE_POLL_MS;
        if (delayedFound) {
          await this.db.updateSmsListItem(item.id, {
            delayedSmsFound: true,
            message: existingCode
              ? '检测到首轮延迟验证码仍在有效期内，优先直接登录中...'
              : `检测到首轮延迟短信，按上次来码耗时+20s 预留 ${Math.round(effectivePollMs / 1000)}s 重发登录...`,
          });
        }

        this._activePhone = item.phone;
        const res = await this.#processOneItem({
          job, gw, item, passNum: 2, pollMs: effectivePollMs, delayedFound, existingCode,
        });
        this._activePhone = '';
        if (res.outcome === 'stopped' || (await this.#isStopped(jobId))) return;

        if (res.outcome === 'success') {
          successCount += 1;
          riskStreak = 0;
        } else if (res.outcome === 'proxy_exhausted') {
          failCount += 1;
          await this.db.updateSmsListJob(jobId, {
            status: 'failed',
            stage: 'proxy_exhausted',
            message: `二轮强制熔断：${res.reason}`,
            successCount,
            failCount,
            finishedAt: Date.now(),
          });
          return;
        } else {
          failCount += 1;
          if (res.outcome === 'risk_blocked') {
            riskStreak += 1;
            if (riskStreak >= RISK_STREAK_LIMIT) {
              await this.db.updateSmsListJob(jobId, {
                status: 'stopped',
                stage: 'risk_circuit',
                message: `二轮风控熔断：连续 ${riskStreak} 个号触发风控，已暂停`,
                successCount,
                failCount,
                riskStreak,
                finishedAt: Date.now(),
              });
              return;
            }
          } else {
            riskStreak = 0;
          }
        }

        await this.db.updateSmsListJob(jobId, {
          successCount,
          failCount,
          riskStreak,
          message: `第二轮复核 ${i + 1}/${slowItems.length}（总成功 ${successCount} · 总失败 ${failCount}）`,
        });

        if (i < slowItems.length - 1 && !(await this.#isStopped(jobId))) {
          await sleep(randInt(10, 16) * 1000);
        }
      }
    }

    const finalItems = await this.db.listSmsListItems({ jobId, limit: 2000 });
    const finalSuccess = finalItems.filter((it) => it.status === 'success').length;
    const finalFail = finalItems.filter((it) => it.status === 'failed').length;
    await this.db.updateSmsListJob(jobId, {
      status: 'done',
      stage: 'done',
      message: `全部完成：成功入池 ${finalSuccess} 个，失败 ${finalFail} 个`,
      successCount: finalSuccess,
      failCount: finalFail,
      finishedAt: Date.now(),
    });
    this.log(`槽位 #${slotIndex} 任务 ${jobId} 全部完成：成功 ${finalSuccess}，失败 ${finalFail}`);
  }

  async #processOneItem({ job, gw, item, passNum, pollMs, delayedFound = false, existingCode = '' }) {
    await this.db.updateSmsListItem(item.id, {
      status: 'running',
      passNum,
      attempts: (item.attempts || 0) + 1,
      message: passNum === 1 ? '获取动态代理并预检豆包连通性...' : '二轮复核：获取新代理并预留 90s 等码...',
    });

    // 1. 严格获取动态代理（6s 豆包预检 + 24h 去重 + 多池顺延，绝不降级直连）
    const pRes = await this.proxyPool.acquireStrict({ requireDoubao: true, dedupe24h: true, doubaoTimeoutMs: 6000 });
    if (!pRes.ok) {
      await this.db.updateSmsListItem(item.id, {
        status: 'failed',
        failCategory: 'proxy_error',
        message: pRes.error,
      });
      return { outcome: 'proxy_exhausted', reason: pRes.error };
    }

    // 2. 启动独立 Chrome 会话（严格 try/finally 销毁并清理临时 Profile 缓存防 C 盘爆满）
    const tempProfileDir = path.join(this.profilesRoot, `tmp_sl_${item.phone}_${Date.now()}`);
    const deviceFile = deviceFileForPhone(item.phone);
    if (this.deviceProfileStore) {
      await this.deviceProfileStore.ensurePhoneLocal(item.phone).catch(() => {});
    }

    const client = new PassportClient({
      proxy: pRes.proxy,
      timeout: SEND_CODE_TIMEOUT_SEC,
      deviceFile,
      profileDir: tempProfileDir,
      transport: 'browser',
    });

    let preMaxId = 0;
    try {
      await this.db.updateSmsListItem(item.id, {
        proxyUsed: pRes.maskedProxy,
        message: existingCode
          ? `代理 ${pRes.exitIp} 正在复用首轮有效验证码直接登录...`
          : `代理 ${pRes.exitIp} (${pRes.poolName}) 正在初始化页面会话...`,
      });

      await client.initSession();
      let outcome = null;

      // 若二轮发现首轮延迟到达的验证码仍在 5 分钟有效期内，优先直接提交校验（免去二次发码再等 3~4 分钟！）
      if (existingCode) {
        try {
          await sleep(randInt(1200, 2500));
          outcome = await client.login(item.phone, existingCode, { sessionReady: true });
        } catch {
          outcome = null;
        }
      }

      let sentAt = 0;
      if (!outcome) {
        // 紧贴 sendCode 前快照当前收件箱 maxId；若接码网关不可达则直接报网关异常，严禁 preMaxId=0 误取旧验证码！
        try {
          const preMsgs = await fetchGatewayMessages(gw.apiUrl);
          preMaxId = getMaxMessageId(preMsgs);
        } catch (gwErr) {
          throw new Error(`接码网关连接失败（已拦截发码防串读旧短信）：${gwErr.message || gwErr}`);
        }
        await client.sendCode(item.phone, '24');
        sentAt = Date.now();
        this._lastSentAtByPhone.set(item.phone, sentAt);

        await this.db.updateSmsListItem(item.id, {
          message: `发码成功，等待短信（最长 ${Math.round(pollMs / 1000)}s）...`,
        });

        // 4. 轮询短信（只认 id > preMaxId，且按 id DESC 取最新一条）
        let code = '';
        const deadline = Date.now() + pollMs;
        while (Date.now() < deadline) {
          if (await this.#isStopped(job.jobId)) {
            await this.db.updateSmsListItem(item.id, { status: 'stopped', message: '任务已手动停止' });
            return { outcome: 'stopped', preMaxId, sentAt };
          }
          await sleep(3000);
          try {
            const msgs = await fetchGatewayMessages(gw.apiUrl);
            const candidates = [];
            for (const m of msgs) {
              const mid = Number(m?.id || 0);
              if (mid <= preMaxId) continue;
              if (!matchSmsItem(m, item.com, item.phone)) continue;
              const c = extractDoubaoCode(m?.content);
              if (c) candidates.push({ id: mid, code: c });
            }
            if (candidates.length) {
              candidates.sort((a, b) => b.id - a.id);
              code = candidates[0].code;
              break;
            }
          } catch { /* ignore transient poll err */ }
        }

        if (!code) {
          if (passNum === 1) {
            await this.db.updateSmsListItem(item.id, {
              status: 'retry_slow',
              message: `首轮 ${Math.round(pollMs / 1000)}s 未收到短信，已转入二轮复核`,
            });
            return { outcome: 'retry_slow', preMaxId, sentAt };
          }
          const verdict = delayedFound
            ? `首轮曾有延迟短信，但二轮 ${Math.round(pollMs / 1000)}s 仍未收到，判定不可用卡`
            : `首轮无延迟记录且二轮 ${Math.round(pollMs / 1000)}s 仍未收到短信，判定不可用卡`;
          await this.db.updateSmsListItem(item.id, {
            status: 'failed',
            failCategory: 'sms_failed',
            message: verdict,
          });
          return { outcome: 'sms_failed', preMaxId, sentAt };
        }

        // 5. 拟人延迟 1.5~3.5s 后提交登录；若已拿到有效验证码但当前短效代理恰好过期或出口受限，换一次干净代理重试提交
        await sleep(randInt(1500, 3500));
        try {
          outcome = await client.login(item.phone, code, { sessionReady: true });
        } catch (loginErr) {
          const lmsg = String(loginErr?.message || loginErr);
          if (isProxyOrNetworkError(lmsg) || /error_code=7|访问太频繁/.test(lmsg)) {
            const pRes2 = await this.proxyPool.acquireStrict({ requireDoubao: true, dedupe24h: true, doubaoTimeoutMs: 6000 });
            if (pRes2.ok) {
              const tempProfileDir2 = path.join(this.profilesRoot, `tmp_sl2_${item.phone}_${Date.now()}`);
              const client2 = new PassportClient({
                proxy: pRes2.proxy,
                timeout: SEND_CODE_TIMEOUT_SEC,
                deviceFile,
                profileDir: tempProfileDir2,
                transport: 'browser',
              });
              try {
                await client2.initSession();
                await sleep(randInt(1000, 2200));
                outcome = await client2.login(item.phone, code, { sessionReady: true });
                // 复用 client2 采齐同代理 s_v_web_id 后交接回 cookies
                let user2 = outcome.user;
                if (outcome.status === 'need_account' && outcome.accounts?.length) {
                  const chosen2 = await client2.selectAccount(item.phone, outcome.checkResult, outcome.accounts[0]);
                  user2 = chosen2.user;
                }
                const cookies2 = client2.cookies.toJSON();
                await harvestSameIpTriplet(client2.browser, cookies2);
                const desc2 = describeUser(user2 || {});
                const saved2 = await this.accountStore.upsertFromLogin(
                  desc2,
                  cookies2,
                  `doubao_${item.phone}.json`,
                  {
                    phone: item.phone,
                    com: item.com,
                    source: job.sourceTag || '清单接码',
                    loginMethod: 'doubao_sms',
                    targetNodeId: job.targetNodeId || '',
                  },
                );
                if (this.deviceProfileStore) {
                  await this.deviceProfileStore.pushPhoneToDb(item.phone).catch(() => {});
                }
                const savedId2 = typeof saved2 === 'string' ? saved2 : (saved2?.id || '');
                await this.db.updateSmsListItem(item.id, {
                  status: 'success',
                  failCategory: '',
                  proxyUsed: pRes2.maskedProxy,
                  accountId: savedId2,
                  accountName: (typeof saved2 === 'object' && saved2?.name) || desc2.name || '',
                  message: `入池成功${cookies2.s_v_web_id ? '（同IP已采齐s_v_web_id）' : ''}`,
                });
                return { outcome: 'success', preMaxId, sentAt };
              } finally {
                await client2.close().catch(() => {});
                await closeSharedTransport(tempProfileDir2).catch(() => {});
                await safeRemoveDir(tempProfileDir2);
              }
            }
          }
          throw loginErr;
        }
      }
      let user = outcome.user;
      if (outcome.status === 'need_account' && outcome.accounts?.length) {
        const chosen = await client.selectAccount(item.phone, outcome.checkResult, outcome.accounts[0]);
        user = chosen.user;
      }

      // 6. 趁同一动态代理浏览器未关，访问 doubao.com/chat/ 同 IP 采齐真实 s_v_web_id + web_id + device_id 三元组
      const cookies = client.cookies.toJSON();
      await harvestSameIpTriplet(client.browser, cookies);

      // 7. 落库入池（注意 upsertFromLogin 为 4 个位置参数）+ 同步设备指纹到 PG
      const desc = describeUser(user || {});
      const saved = await this.accountStore.upsertFromLogin(
        desc,
        cookies,
        `doubao_${item.phone}.json`,
        {
          phone: item.phone,
          com: item.com,
          source: job.sourceTag || '清单接码',
          loginMethod: 'doubao_sms',
          targetNodeId: job.targetNodeId || '',
        },
      );
      if (this.deviceProfileStore) {
        await this.deviceProfileStore.pushPhoneToDb(item.phone).catch(() => {});
      }

      const savedId = typeof saved === 'string' ? saved : (saved?.id || '');
      await this.db.updateSmsListItem(item.id, {
        status: 'success',
        failCategory: '',
        accountId: savedId,
        accountName: (typeof saved === 'object' && saved?.name) || desc.name || '',
        message: `入池成功${cookies.s_v_web_id ? '（同IP已采齐s_v_web_id）' : ''}`,
      });
      return { outcome: 'success', preMaxId, sentAt };
    } catch (err) {
      const msg = String(err?.message || err);
      const isRisk = isRiskError(msg);
      const failCategory = isRisk ? 'risk_blocked' : 'proxy_error';
      await this.db.updateSmsListItem(item.id, {
        status: 'failed',
        failCategory,
        message: msg.slice(0, 180),
      });
      return { outcome: isRisk ? 'risk_blocked' : 'proxy_error', reason: msg, preMaxId, sentAt };
    } finally {
      await client.close().catch(() => {});
      // 必须显式关闭共享 Chrome 进程，否则 PassportClient.close() 不关浏览器导致 Windows EBUSY 锁目录+进程堆叠
      await closeSharedTransport(tempProfileDir).catch(() => {});
      // 延迟+重试清理临时 Chrome 缓存目录（避开 Windows EBUSY 文件锁，彻底杜绝 C 盘膨胀）
      await safeRemoveDir(tempProfileDir);
    }
  }

  /**
   * 计算跨任务重跑/小批量首轮的自适应等码时长：
   * - 若历史收件箱或上次任务确认该卡收到过码：取「上次发码-收码耗时 + 20s」（安全范围 45s~260s）
   * - 若之前没有收到过码（非停留短误杀）：固定延长等待到 120s
   */
  #computeAdaptivePollInfo({ msgs = [], item, prevDbRow = null, prevSentAt = 0 }) {
    const matched = [];
    for (const m of msgs || []) {
      if (!matchSmsItem(m, item.com, item.phone)) continue;
      const c = extractDoubaoCode(m?.content);
      if (c) matched.push(m);
    }
    matched.sort((a, b) => Number(b?.id || 0) - Number(a?.id || 0));

    if (matched.length > 0) {
      const rawTime = String(matched[0]?.time || '').trim();
      const smsTs = rawTime ? Date.parse(rawTime.replace(' ', 'T') + '+08:00') : 0;
      if (smsTs > 0 && prevSentAt > 0 && smsTs >= prevSentAt - 5000 && (smsTs - prevSentAt) <= 300_000) {
        const deliveryMs = Math.max(15_000, smsTs - prevSentAt);
        return { hadCode: true, pollMs: Math.min(260_000, Math.max(45_000, deliveryMs + ADAPTIVE_EXTRA_WAIT_MS)) };
      }
      if (smsTs > 0 && prevDbRow && Number(prevDbRow.updated_at) > 0) {
        const updTs = Number(prevDbRow.updated_at);
        if (updTs >= smsTs && (updTs - smsTs) <= 60_000) {
          // 正常快卡发码后 ~20-30s 来码，+20s 后给 55s 充裕窗口
          return { hadCode: true, pollMs: 55_000 };
        }
      }
      return { hadCode: true, pollMs: PASS2_DELAYED_DEFAULT_POLL_MS };
    }

    if (prevDbRow) {
      const prevMsg = String(prevDbRow.message || '');
      const hadCodePreviously = Boolean(prevDbRow.delayed_sms_found) || /验证码校验失败/.test(prevMsg);
      if (hadCodePreviously) {
        return {
          hadCode: true,
          pollMs: /验证码校验失败/.test(prevMsg) ? 55_000 : PASS2_DELAYED_DEFAULT_POLL_MS,
        };
      }
    }

    // 之前未收到过码：统一等待 120s
    return { hadCode: false, pollMs: PASS2_NO_PREV_CODE_POLL_MS };
  }
}

module.exports = {
  SmsListEngine,
  parseSmsListInput,
  parseSmsGatewayUrl,
};
