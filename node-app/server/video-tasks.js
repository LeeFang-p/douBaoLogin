'use strict';

const path = require('node:path');

/**
 * 视频生成任务：阶段机 + 任务服务。
 *
 * 设计要点：
 *   - 阶段是任务的主线（排队 → 脚本 → 分镜/素材 → 生成 → 后期 → 审核 → 完成），
 *     失败可从任意阶段进入，重试回到排队；状态（status）由阶段派生，便于列表聚合。
 *   - 每次阶段变化都写 stage_history + logs，保证「状态变化可追踪」；
 *   - 时间口径统一：created_at / started_at / finished_at，actual_seconds 由服务端算，
 *     不信任前端传入，避免各端展示不一致；
 *   - 落在远程 PostgreSQL（qoraFast 实例，dl_ 前缀表），与 batch_tasks 同库隔离共存。
 */

/** 列表分页：单页上限，防止一次性把整张任务表拉回前端。 */
const LIST_PAGE_MAX = 50;
const LIST_PAGE_DEFAULT = 20;

const STAGES = [
  {
    key: 'unassigned',
    name: '待分配',
    order: 0,
    progress: 2,
    status: 'unassigned',
    desc: '等待集群统一调度器分配执行节点与账号',
  },
  {
    key: 'queued',
    name: '排队',
    order: 1,
    progress: 5,
    status: 'queued',
    desc: '等待可用账号与并发槽位',
  },
  {
    // 待调度：不是失败，而是「此刻没有可用资源（账号/配额）」，到点自动重试。
    key: 'waiting',
    name: '待调度',
    order: 1,
    progress: 5,
    status: 'waiting',
    desc: '暂无可用账号或配额，等待资源释放后自动重试',
  },
  {
    key: 'script',
    name: '脚本生成',
    order: 2,
    progress: 15,
    status: 'running',
    desc: '生成/改写提示词与分镜脚本',
  },
  {
    key: 'prepare',
    name: '分镜/素材准备',
    order: 3,
    progress: 30,
    status: 'running',
    desc: '参考图/音频/视频上传与分镜对齐',
  },
  {
    key: 'generating',
    name: '视频生成',
    order: 4,
    progress: 60,
    status: 'running',
    desc: 'Seedance 渲染中，官方口径约 3~10 分钟',
  },
  {
    key: 'post',
    name: '后期处理',
    order: 5,
    progress: 80,
    status: 'running',
    desc: '拼接、配乐、去水印与转码',
  },
  {
    key: 'review',
    name: '审核',
    order: 6,
    progress: 92,
    status: 'review',
    desc: '人工/规则审核，通过后交付',
  },
  {
    key: 'done',
    name: '完成',
    order: 7,
    progress: 100,
    status: 'success',
    desc: '成品已产出，可预览与下载',
  },
  {
    key: 'failed',
    name: '失败',
    order: 8,
    progress: null,
    status: 'failed',
    desc: '生成失败，可查看原因后重试',
  },
];

const STAGE_MAP = new Map(STAGES.map((s) => [s.key, s]));
const STAGE_ORDER = ['queued', 'script', 'prepare', 'generating', 'post', 'review', 'done'];

/** 允许的阶段流转；failed 是「任意阶段可进、只能回到排队」的汇点。 */
const NEXT = {
  unassigned: ['queued', 'waiting', 'failed'],
  queued: ['unassigned', 'script', 'waiting', 'failed'],
  waiting: ['unassigned', 'script', 'queued', 'generating', 'failed'],
  script: ['prepare', 'failed'],
  prepare: ['generating', 'failed'],
  generating: ['post', 'review', 'failed'],
  post: ['review', 'done', 'failed'],
  review: ['done', 'generating', 'failed'],
  done: [],
  failed: ['unassigned', 'queued'],
};

/** 对外固定状态：与前端 VideoTasks.jsx 的 STATUS_META 一一对应。 */
const VIEW_STATUSES = [
  { key: 'unassigned', name: '待分配' },
  { key: 'queued', name: '排队中' },
  { key: 'pending', name: '待调度' },
  { key: 'material', name: '素材提交' },
  { key: 'generating', name: '生成中' },
  { key: 'archived', name: '成片归档' },
  { key: 'success', name: '成功' },
  { key: 'failed', name: '失败' },
  { key: 'canceled', name: '已取消' },
];
const VIEW_STATUS_TEXT = Object.fromEntries(VIEW_STATUSES.map((s) => [s.key, s.name]));

/** 内部 status + stage → 对外状态；与 db.js 的 VIEW_STATUS_CASE、前端 viewStatusOf 完全一致。 */
function viewStatusOf(task) {
  if (!task) return 'queued';
  if (task.status === 'canceled') return 'canceled';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'success') return 'success';
  if (task.status === 'unassigned' || task.stage === 'unassigned') return 'unassigned';
  // 待调度优先于其它映射：waiting 可能停在任意阶段（排队/生成中）之后。
  if (task.status === 'waiting' || task.stage === 'waiting') return 'pending';
  if (task.status === 'paused') return 'queued';
  switch (task.stage) {
    case 'script':
    case 'prepare':
      return 'material';
    case 'generating':
      return 'generating';
    case 'post':
    case 'review':
      return 'archived';
    case 'done':
      return 'success';
    default:
      return 'queued';
  }
}

// 兼容旧调用方：历史上读 statusText 拿到的是内部状态名，现改为对外六状态名。
const STATUS_TEXT = VIEW_STATUS_TEXT;

const MATERIAL_TYPES = new Set(['image', 'audio', 'video']);
/** 日志保留条数的兜底上限；实际取值来自系统设置（logLimit）。 */
/**
 * 轨迹/日志的硬上限。自动编排在换号、等待、回查时会产生大量重复节点，
 * 之前 200 条的上限让单条任务记录能涨到几十 KB。现在只留最近的关键节点，
 * 完整报文在 doubao_output/.gen/*.jsonl 里，不在任务记录里重复堆。
 */
const LOG_LIMIT = 30;

/**
 * 精简模式下仍然写日志的阶段：这些是「关键事件」，其余阶段流转与进度更新
 * 只进 stageHistory（阶段轨迹），不再重复写进运行日志。
 */
const KEY_LOG_STAGES = new Set(['generating', 'done', 'failed', 'waiting']);

class VideoTaskError extends Error {
  constructor(message, code = 'VIDEO_TASK_ERROR') {
    super(message);
    this.name = 'VideoTaskError';
    this.code = code;
    this.isBusiness = true;
  }
}

function nowIso(ts = Date.now()) {
  return new Date(ts).toISOString();
}

/** 时间戳归一成毫秒：秒级（<1e12）×1000，毫秒/非法值原样返回。 */
function toMs(ts) {
  if (!ts || ts < 1e12) return Math.round((ts || 0) * 1000);
  return ts;
}

/** 任务号里的日期用**本地**日期（不能用 toISOString，否则跨零点会算到前一天）。 */
function dateKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function clampProgress(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeMaterials(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((m) => m && typeof m === 'object')
    .map((m) => ({
      type: MATERIAL_TYPES.has(m.type) ? m.type : 'image',
      name: String(m.name || '').slice(0, 120),
      url: String(m.url || '').slice(0, 2000),
      size: Number(m.size) || 0,
      note: String(m.note || '').slice(0, 200),
    }))
    .filter((m) => m.name || m.url);
}

/**
 * 幂等签名：只取影响成片的参数，忽略 extra（执行账号快照、convId 等运行时字段）。
 * 同一提示词 + 模型 + 同一签名 = 同一个任务，重复提交只累加重试次数。
 */
function paramsSignature(params, materials = []) {
  const p = params && typeof params === 'object' ? params : {};
  const matSig = (Array.isArray(materials) ? materials : [])
    .filter((m) => m && (m.url || m.name))
    .map((m) => `${m.type || 'image'}:${String(m.url || m.name || '').trim()}`);
  return JSON.stringify({
    ratio: p.ratio || '',
    duration: Number(p.duration) || 0,
    resolution: p.resolution || '',
    fps: Number(p.fps) || 0,
    seed: p.seed || '',
    watermark: p.watermark == null ? null : Boolean(p.watermark),
    refImage: p.refImage || '',
    refImages: Array.isArray(p.refImages) ? p.refImages : [],
    refVideo: p.refVideo || '',
    refVideos: Array.isArray(p.refVideos) ? p.refVideos : [],
    refAudio: p.refAudio || '',
    refAudios: Array.isArray(p.refAudios) ? p.refAudios : [],
    materials: matSig,
  });
}

function normalizeParams(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  if (src.ratio) out.ratio = String(src.ratio).slice(0, 20);
  if (src.duration != null) out.duration = Number(src.duration) || 0;
  if (src.resolution) out.resolution = String(src.resolution).slice(0, 40);
  if (src.fps != null) out.fps = Number(src.fps) || 0;
  if (src.seed != null) out.seed = String(src.seed).slice(0, 40);
  if (src.watermark != null) out.watermark = Boolean(src.watermark);
  if (src.refImage) out.refImage = String(src.refImage).slice(0, 2000);
  if (Array.isArray(src.refImages)) out.refImages = src.refImages.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10);
  if (src.refVideo) out.refVideo = String(src.refVideo).slice(0, 2000);
  if (Array.isArray(src.refVideos)) out.refVideos = src.refVideos.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10);
  if (src.refAudio) out.refAudio = String(src.refAudio).slice(0, 2000);
  if (Array.isArray(src.refAudios)) out.refAudios = src.refAudios.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10);
  if (src.extra && typeof src.extra === 'object') out.extra = src.extra;
  return out;
}

class VideoTaskStore {
  /**
   * @param {{db: object, logger?: function, settings?: object|function}} opts
   *   settings 可以是 VideoSettings 实例或 () => 设置对象；缺省时用内置默认值。
   */
  constructor({ db, logger = () => {}, settings = null }) {
    this.db = db;
    this.logger = logger;
    this.settings = settings;
  }

  // ---------------- 日志策略 ----------------

  #settings() {
    const s = typeof this.settings === 'function' ? this.settings() : this.settings;
    return (s && typeof s === 'object' && typeof s.get === 'function') ? (s.get() || {}) : (s || {});
  }

  /** 精简模式：只记关键信息（默认开）。 */
  get conciseLogs() {
    const v = this.#settings().conciseLogs;
    return v === undefined ? true : Boolean(v);
  }

  get logLimit() {
    const n = Number(this.#settings().logLimit);
    return Number.isFinite(n) && n >= 1 ? Math.round(n) : LOG_LIMIT;
  }

  #trimLogs(logs) {
    return (logs || []).slice(-this.logLimit);
  }

  /**
   * 追加阶段轨迹：与上一条「阶段 + 说明」完全相同时只刷新时间和次数，不再新增一条。
   * 这样数据库里一条任务的关键节点是收敛的，前端看到的 ×N 也来自真实计数。
   */
  #pushHistory(history, entry) {
    const list = Array.isArray(history) ? history.slice() : [];
    const last = list[list.length - 1];
    const same = last
      && last.stage === entry.stage
      && String(last.note || '') === String(entry.note || '');
    if (same) {
      last.at = entry.at;
      last.count = Math.min(999, Number(last.count || 1) + 1);
      if (entry.operator) last.operator = entry.operator;
    } else {
      list.push({ ...entry, count: 1 });
    }
    return list.slice(-this.logLimit);
  }

  /** 追加一条日志（不改变阶段）；level: info | step | warn | error | success。 */
  async addLog(idOrKey, entry = {}) {
    const task = await this.get(idOrKey);
    const message = String(entry.message || '').trim();
    if (!message) return task;
    const at = Date.now();
    const stage = entry.stage || task.stage;
    const logs = (task.logs || []).slice();
    const last = logs[logs.length - 1];
    // 同阶段同文案只刷新时间并累加次数，避免重复日志撑大任务记录。
    if (last && last.stage === stage && String(last.message || '') === message) {
      last.at = nowIso(at);
      last.count = Math.min(999, Number(last.count || 1) + 1);
    } else {
      logs.push({ at: nowIso(at), level: entry.level || 'info', stage, message });
    }
    await this.db.updateVideoTask(task.id, { logs: this.#trimLogs(logs) });
    return this.get(task.id);
  }

  /**
   * 进入「待调度」：此刻没有可用资源（账号失效 / 配额耗尽 / 配额查询失败），
   * 不算失败，记录下次重试时间后由调度器到点自动再试。
   * 直接写库而不走 transition —— waiting 可能从任意阶段进入，流转表不逐一枚举。
   */
  async defer(idOrKey, { reason = '', waitMs = 0, operator = 'auto-pipeline' } = {}) {
    const task = await this.get(idOrKey);
    if (['success', 'failed', 'canceled'].includes(task.status)) return task;
    const at = Date.now();
    const ms = Math.max(0, Number(waitMs) || 0);
    const nextRetryAt = at + ms;
    const text = String(reason || '暂无可用资源').slice(0, 300);
    const params = (task.params && typeof task.params === 'object') ? task.params : {};
    await this.db.updateVideoTask(task.id, {
      stage: 'waiting',
      status: 'waiting',
      error: '',
      params: {
        ...params,
        extra: {
          ...(params.extra || {}),
          schedule: { nextRetryAt, waitMs: ms, reason: text, at: nowIso(at) },
        },
      },
      stageHistory: this.#pushHistory(task.stageHistory, {
        stage: 'waiting',
        at: nowIso(at),
        note: text,
        operator,
      }),
      logs: this.#trimLogs([
        ...task.logs,
        {
          at: nowIso(at),
          level: 'warn',
          stage: 'waiting',
          message: `待调度：${text}${ms ? `（${Math.round(ms / 60000)} 分钟后自动重试）` : ''}`,
        },
      ]),
    });
    this.logger(`[video-task] ${task.taskKey} → 待调度（${text}），${Math.round(ms / 60000)} 分钟后重试`);
    return this.get(task.id);
  }

  /**
   * 故障秒级换号退单：账号遇到风控/额度/过期/渲染异常时，不判任务失败，
   * 清空 account_id 与 assigned_node_id，分离记录真实风控号(riskTriedAccounts)、审核失败号(modTriedAccounts)与本地预检弹回号(bounceSkipAccounts)，
   * 且内部自动换号绝不累加 retryCount（保留 retryCount 专供人工手动重试）。
   */
  async returnToUnassigned(
    idOrKey,
    {
      reason = '',
      failedAccountId = '',
      countAsSwitch = true,
      isRisk = false,
      isModeration = false,
      delayMs = 0,
    } = {},
  ) {
    const task = await this.get(idOrKey);
    if (['success', 'done', 'canceled'].includes(task.status)) return task;
    const at = Date.now();
    const accKey = failedAccountId ? String(failedAccountId) : '';
    const prevTried = Array.isArray(task.triedAccounts) ? task.triedAccounts.map(String) : [];
    const prevParams = task.params && typeof task.params === 'object' ? task.params : {};
    const prevExtra = prevParams.extra && typeof prevParams.extra === 'object' ? prevParams.extra : {};
    const prevBounceCounts = prevExtra.bounceCounts && typeof prevExtra.bounceCounts === 'object'
      ? prevExtra.bounceCounts
      : {};
    const nextBounceCounts = { ...prevBounceCounts };
    let effectiveCountAsSwitch = countAsSwitch !== false;
    if (!effectiveCountAsSwitch && accKey) {
      const hits = Number(nextBounceCounts[accKey] || 0) + 1;
      nextBounceCounts[accKey] = hits;
      // 同一任务在同一账号上连续 >=2 次本地预检/预占弹回（如持续去水印 failed）：自动升级记入 triedAccounts 换其他健康号，根除 45s 死循环
      if (hits >= 2) {
        effectiveCountAsSwitch = true;
      }
    }

    const nextTried = (effectiveCountAsSwitch && accKey && !prevTried.includes(accKey))
      ? [...prevTried, accKey]
      : prevTried;

    const prevRiskTried = Array.isArray(prevExtra.riskTriedAccounts) ? prevExtra.riskTriedAccounts.map(String) : [];
    const prevModTried = Array.isArray(prevExtra.modTriedAccounts) ? prevExtra.modTriedAccounts.map(String) : [];
    const nextRiskTried = (isRisk && accKey && !prevRiskTried.includes(accKey))
      ? [...prevRiskTried, accKey]
      : prevRiskTried;
    const nextModTried = (isModeration && accKey && !prevModTried.includes(accKey))
      ? [...prevModTried, accKey]
      : prevModTried;

    const rawBounce = prevExtra.bounceSkipAccounts && typeof prevExtra.bounceSkipAccounts === 'object'
      ? prevExtra.bounceSkipAccounts
      : {};
    const nextBounce = {};
    if (!effectiveCountAsSwitch) {
      for (const [k, ts] of Object.entries(rawBounce)) {
        if (k && (at - Number(ts || 0)) < 60_000) nextBounce[k] = Number(ts);
      }
      if (accKey) nextBounce[accKey] = at;
    }

    const nextExtra = {
      ...prevExtra,
      riskTriedAccounts: nextRiskTried,
      modTriedAccounts: nextModTried,
      bounceSkipAccounts: nextBounce,
      bounceCounts: nextBounceCounts,
      nextDispatchAfter: Number(delayMs) > 0 ? (at + Number(delayMs)) : 0,
    };

    const tag = !effectiveCountAsSwitch ? '预检避让退回待分配' : `已退回待分配并自动换号（已试 ${nextTried.length} 个号）`;
    await this.db.updateVideoTask(task.id, {
      status: 'unassigned',
      stage: 'unassigned',
      progress: 2,
      accountId: '',
      assignedNodeId: '',
      assignedAt: 0,
      leaseUntil: 0,
      triedAccounts: nextTried,
      params: {
        ...prevParams,
        extra: nextExtra,
      },
      logs: this.#trimLogs([
        ...task.logs,
        {
          at: nowIso(at),
          level: 'warn',
          stage: 'unassigned',
          message: `${tag}：${String(reason || '账号异常').slice(0, 1000)}`,
        },
      ]),
    });
    this.logger(`[video-task] ${task.taskKey} ${tag}（${reason || '换号'}）`);
    return this.get(task.id);
  }

  // ---------------- 查询 ----------------

  async meta() {
    const submitters = await this.db.videoTaskSubmitters();
    return {
      // 对外固定六状态（前端筛选与统计卡直接消费）
      viewStatuses: VIEW_STATUSES.map((s) => ({ ...s })),
      statusText: VIEW_STATUS_TEXT,
      // 内部阶段仅作进度说明，name 归一到对外状态，避免页面出现第二套口径。
      stages: STAGES.map((s) => ({
        key: s.key,
        name: VIEW_STATUS_TEXT[viewStatusOf({ stage: s.key, status: s.status })] || s.name,
        internalName: s.name,
        order: s.order,
        progress: s.progress,
        status: s.status,
        desc: s.desc,
      })),
      submitters,
      pageSize: { default: LIST_PAGE_DEFAULT, max: LIST_PAGE_MAX },
    };
  }

  async list(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || LIST_PAGE_DEFAULT, 1), LIST_PAGE_MAX);
    const offset = Math.max(Number(options.offset) || 0, 0);
    const { total, tasks } = await this.db.listVideoTasks({
      status: options.status || '',
      stage: options.stage || '',
      submitter: options.submitter || '',
      q: String(options.q || '').trim(),
      viewStatus: options.viewStatus || '',
      limit,
      offset,
    });
    // 分页接口只负责当前页数据 + 分页游标；汇总统计走独立 GET /api/video-tasks/stats，
    // 避免每次翻页都重复跑一遍全量 GROUP BY 聚合（职责单一、互不依赖）。
    const decorated = tasks.map((t) => {
      const d = this.#decorate(t);
      const snap = (d.params && d.params.extra && d.params.extra.account) || null;
      if (!d.accountName && snap?.name) d.accountName = String(snap.name);
      if (!d.accountPhone && snap?.phone) d.accountPhone = String(snap.phone);
      return d;
    });
    return {
      total,
      tasks: decorated,
      limit,
      offset,
      hasMore: offset + tasks.length < total,
    };
  }

  /** 自动编排轮询专用轻量列表：仅查在途/待重试任务，避免每 10s 拉取已完成历史行。 */
  async listDrivable({ nodeId = '', isLeader = false, limit = 100 } = {}) {
    if (typeof this.db.listDrivableVideoTasks === 'function') {
      const rows = await this.db.listDrivableVideoTasks({ nodeId, isLeader, limit });
      return rows.map((t) => this.#decorate(t));
    }
    const { tasks } = await this.list({ limit });
    return tasks;
  }

  /**
   * 批量补全执行账号的昵称 / 手机号（按当前页的 accountId 一次性查，避免 N+1）。
   * 任务未分配账号（排队中 / 自动分配）时字段留空，前端据此显示「自动分配」。
   * 账号已被删除时保留 accountId 本身，便于按 ID 追溯历史记录。
   */
  async #attachAccounts(tasks) {
    const ids = [...new Set(
      (tasks || []).map((t) => String(t.accountId || '').trim()).filter(Boolean),
    )];
    const byId = new Map();
    if (ids.length && this.db) {
      try {
        const now = Date.now();
        if (!this._accMiniCache || (now - this._accMiniCache.at) > 30_000) {
          let rows = [];
          if (this.db.pool && typeof this.db.pool.query === 'function') {
            const r = await this.db.pool.query('SELECT acc_id, user_id, name, phone, mobile FROM dl_doubao_accounts');
            rows = r.rows.map((x) => ({
              id: x.acc_id || '',
              accId: x.acc_id || '',
              userId: x.user_id || '',
              name: x.name || '',
              phone: x.phone || '',
              mobile: x.mobile || '',
            }));
          } else if (typeof this.db.listDoubaoAccounts === 'function') {
            rows = await this.db.listDoubaoAccounts(200);
          }
          const map = new Map();
          for (const a of rows || []) {
            for (const key of [a.id, a.accId, a.userId, a.name]) {
              const k = String(key || '').trim();
              if (k) map.set(k, a);
            }
          }
          this._accMiniCache = { at: now, map };
        }
        for (const [k, v] of this._accMiniCache.map.entries()) byId.set(k, v);
      } catch {
        /* 账号库不可用：保持空映射 */
      }
    }
    for (const t of tasks || []) {
      const id = String(t.accountId || '').trim();
      const acc = id ? byId.get(id) : null;
      // 兜底：账号库查不到（账号已删 / accountId 未回写）时，用生成时落库的快照。
      const snap = (t.params && t.params.extra && t.params.extra.account) || null;
      t.accountName = acc ? String(acc.name || '') : String((snap && snap.name) || '');
      // 豆包号 phone 缺失时用 mobile 兜底，与统一台账口径一致。
      t.accountPhone = acc
        ? String(acc.phone || acc.mobile || '')
        : String((snap && snap.phone) || '');
      t.accountFound = Boolean(acc);
    }
  }

  /**
   * 记录执行账号：生成阶段选定账号时调用，失败/中断的任务也能追溯到具体号码。
   * 昵称与手机号一并落库（账号日后被删/改名，历史任务仍可审计）。
   */
  async setAccount(id, acc) {
    if (!acc) return;
    const patch = {
      accountId: String(acc.accId || acc.id || ''),
    };
    const extra = {
      name: String(acc.name || ''),
      phone: String(acc.phone || acc.mobile || ''),
    };
    // 昵称/手机号没有独立列，写进 params.extra.account 便于历史追溯。
    const task = await this.db.getVideoTask(id);
    if (!task) return;
    const params = (task.params && typeof task.params === 'object') ? task.params : {};
    patch.params = {
      ...params,
      extra: { ...(params.extra || {}), account: extra },
    };
    await this.db.updateVideoTask(id, patch);
  }

  async get(idOrKey) {
    const task = await this.db.getVideoTask(idOrKey);
    if (!task) throw new VideoTaskError(`任务不存在：${idOrKey}`, 'TASK_NOT_FOUND');
    const decorated = this.#decorate(task);
    await this.#attachAccounts([decorated]);
    return decorated;
  }

  #decorate(task) {
    const stage = STAGE_MAP.get(task.stage) || STAGE_MAP.get('queued');
    const end = task.finishedAt || Date.now();
    const viewStatus = viewStatusOf(task);
    const schedule = (task.params && task.params.extra && task.params.extra.schedule) || null;
    const isTerminal = task.status === 'completed' || task.status === 'failed' || task.status === 'canceled';
    return {
      ...task,
      // 对外状态字段：前端直接消费，不再自行推导，前后端口径由同一映射保证一致。
      viewStatus,
      viewStatusName: VIEW_STATUS_TEXT[viewStatus],
      stageName: VIEW_STATUS_TEXT[viewStatus],
      internalStageName: stage.name,
      stageDesc: stage.desc,
      stageOrder: stage.order,
      stageTotal: STAGE_ORDER.length,
      statusText: VIEW_STATUS_TEXT[viewStatus],
      // 待调度：下次自动重试时间与原因（终态任务清空过期调度提示，避免误导前端）。
      nextRetryAt: !isTerminal && schedule ? Number(schedule.nextRetryAt) || 0 : 0,
      waitingReason: !isTerminal && schedule ? String(schedule.reason || '') : '',
      elapsedSeconds: task.startedAt ? Math.max(0, Math.round((end - task.startedAt) / 1000)) : 0,
      canRetry:
        (task.status === 'failed' || task.status === 'canceled') &&
        Number(task.retryCount || 0) < Number(task.maxRetries || 3),
      nextStage: (NEXT[task.stage] || [])[0] || '',
    };
  }

  // ---------------- 写入 ----------------

  async create(input = {}) {
    const title = String(input.title || '').trim();
    if (!title) throw new VideoTaskError('请填写任务标题', 'TITLE_REQUIRED');
    if (title.length > 120) throw new VideoTaskError('任务标题不超过 120 字', 'TITLE_TOO_LONG');

    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new VideoTaskError('请填写输入提示词', 'PROMPT_REQUIRED');

    const submitter = String(input.submitter || '').trim() || '未署名';
    const model = String(input.model || 'seedance_v2.0').trim();
    const params = normalizeParams(input.params);
    const materials = normalizeMaterials(input.materials);
    const estimatedSeconds = Math.max(0, Number(input.estimatedSeconds) || 0);
    const at = Date.now();

    // 幂等：同一提示词 + 模型 + 关键参数视为同一个任务。
    // 连点创建、失败后反复重试都不再产生新行，只累加 retryCount（用户明确要求「重试算作一个」）。
    // 确实需要同一提示词再出一条时，调用方传 allowDuplicate: true。
    if (!input.allowDuplicate) {
      const signature = paramsSignature(params, materials);
      const candidates = await this.db.findReusableVideoTasks({ prompt, model });
      const dup = candidates.find((t) => paramsSignature(t.params, t.materials) === signature);
      if (dup) {
        const isFailedOrCanceled = ['failed', 'canceled'].includes(dup.status);
        const retryable = isFailedOrCanceled && Number(dup.retryCount) < Number(dup.maxRetries);
        if (retryable) {
          const retried = await this.retry(dup.id, { operator: submitter });
          this.logger(`[video-task] 幂等合并 ${dup.taskKey}：按第 ${retried.retryCount} 次重试处理（未新建）`);
          return { ...retried, merged: true, mergeReason: 'retried' };
        }
        // 仅对仍在途运行的同签名任务做防连点合并；若旧任务已达最大重试上限彻底失败，则允许正常新建新单！
        if (!isFailedOrCanceled) {
          const decoratedDup = await this.get(dup.id);
          this.logger(`[video-task] 幂等合并在途任务 ${dup.taskKey}（${dup.status}）：未重复新建`);
          return { ...decoratedDup, merged: true, mergeReason: 'in-flight' };
        }
      }
    }

    const forceAcc = String(input.forceAccountId || input.accountId || '').trim();
    const ignoreQuota = Boolean(input.ignoreQuota);
    if (forceAcc || ignoreQuota) {
      params.extra = {
        ...(params.extra && typeof params.extra === 'object' ? params.extra : {}),
        ...(forceAcc ? { forceAccountId: forceAcc } : {}),
        ...(ignoreQuota ? { ignoreQuota: true } : {}),
      };
    }
    const assignNode = String(input.assignedNodeId || '').trim();
    const initialStage = forceAcc ? 'queued' : 'unassigned';
    const initialProgress = STAGE_MAP.get(initialStage).progress;
    const id = await this.db.insertVideoTask({
      taskKey: '',
      title,
      status: initialStage,
      stage: initialStage,
      progress: initialProgress,
      submitter,
      accountId: forceAcc,
      prompt,
      materials,
      model,
      params,
      estimatedSeconds,
      retryCount: 0,
      maxRetries: Math.max(0, Number(input.maxRetries) || 5),
      logs: [
        {
          at: nowIso(at),
          level: 'info',
          stage: initialStage,
          message: forceAcc
            ? `任务已创建并直派测试账号 ${forceAcc}（模型 ${model}）`
            : `任务已创建，进入待分配队列（模型 ${model}）`,
        },
      ],
      stageHistory: [{
        stage: initialStage,
        at: nowIso(at),
        note: forceAcc ? `指定账号 ${forceAcc}` : '创建任务，等待集群统一调度',
        operator: submitter,
      }],
      createdAt: at,
    });

    const taskKey = `VT-${dateKey(at)}-${String(id).padStart(4, '0')}`;
    await this.db.updateVideoTask(id, {
      taskKey,
      ...(assignNode ? { assignedNodeId: assignNode, assignedAt: at, leaseUntil: at + 20 * 60_000 } : {}),
    });
    this.logger(`[video-task] 新建 ${taskKey} ${title}`);
    return this.get(id);
  }

  /**
   * 组装去水印步骤的输入。
   * 优先级：调用方显式传入 > 任务 params.extra > 任务 accountId。
   * 这样历史事件（没有 vid/conversationId）不会被追溯执行。
   */
  async dewatermarkInput(idOrKey, override = {}) {
    const task = await this.get(idOrKey);
    const extra = task.params && typeof task.params.extra === 'object' ? task.params.extra : {};
    const o = override && typeof override === 'object' ? override : {};
    return {
      vid: String(o.vid || extra.vid || task.params.vid || '').trim(),
      conversationId: String(o.conversationId || extra.conversationId || task.params.conversationId || '').trim(),
      account: String(o.account || task.accountId || '').trim(),
      sourcePath: String(o.sourcePath || extra.sourcePath || '').trim(),
      fallbackApi: String(o.fallbackApi || extra.fallbackApi || '').trim(),
      keySeed: String(o.keySeed || extra.keySeed || '').trim(),
      strict: Boolean(o.strict),
      timeoutMs: o.timeoutMs,
    };
  }

  /**
   * 把去水印结果写回任务：只在确认干净时替换 outputUrl，
   * 并把通道/耗时/错误写进 params.extra.watermark 与 logs，便于在详情里追溯。
   * 不改动 stage/status/progress，因此不会影响阶段流转。
   */
  async applyDewatermark(idOrKey, result = {}) {
    const task = await this.get(idOrKey);
    const at = Date.now();
    const clean = Boolean(result.clean);
    const extra = task.params && typeof task.params.extra === 'object' ? task.params.extra : {};
    const patch = {
      params: {
        ...task.params,
        extra: {
          ...extra,
          watermark: {
            clean,
            channel: String(result.channel || 'skipped'),
            outputPath: String(result.outputPath || ''),
            elapsedMs: Number(result.elapsedMs) || 0,
            error: String(result.error || ''),
            at: nowIso(at),
          },
        },
      },
      logs: [
        ...task.logs,
        {
          at: nowIso(at),
          level: clean ? 'success' : 'warn',
          stage: task.stage,
          message: clean
            ? `生成阶段去水印完成：${result.channel}（${result.elapsedMs || 0}ms）`
            : `生成阶段去水印未成功，保留原视频：${result.error || '未知原因'}`,
        },
      ].slice(-this.logLimit),
    };
    if (clean && result.outputPath) {
      const file = path.basename(String(result.outputPath));
      patch.outputUrl = `/media/${file}`;
    }
    if (!clean) {
      patch.error = String(result.error || '去水印未成功').slice(0, 500);
    }
    await this.db.updateVideoTask(task.id, patch);
    this.logger(`[video-task] ${task.taskKey} 去水印 ${clean ? '完成' : '未成功'}（${result.channel || 'skipped'}）`);
    return this.get(task.id);
  }

  /**
   * 把真实渲染结果写回任务：vid/conversationId/model/通道写入 params.extra，
   * 成品/封面 URL、分辨率、时长写入主字段（供详情页预览与下载）。
   * 不改 stage/status——阶段流转由 video-generator 编排。
   */
  async applyGeneration(idOrKey, gen = {}) {
    const task = await this.get(idOrKey);
    const at = Date.now();
    const extra = task.params && typeof task.params.extra === 'object' ? task.params.extra : {};
    const vid = String(gen.vid || '').trim();
    const conv = String(gen.conversationId || '').trim();
    const patch = {
      params: {
        ...task.params,
        extra: {
          ...extra,
          vid,
          conversationId: conv,
          generation: {
            model: String(gen.model || ''),
            channel: String(gen.channel || ''),
            account: String(gen.account || ''),
            loginMethod: String(gen.loginMethod || ''),
            quotaClass: String(gen.quotaClass || ''),
            periodKey: String(gen.periodKey || ''),
            elapsedMs: Number(gen.elapsedMs) || 0,
            at: nowIso(at),
          },
          oss: gen.ossUrl ? {
            url: String(gen.ossUrl),
            key: String(gen.ossKey || ''),
            // CLI 侧写的是秒级 Unix 时间戳，前端用 Date.now()（毫秒）比较，
            // 这里统一归一成毫秒，否则「7 天后过期」会被算成「已过期」。
            expiresAt: toMs(Number(gen.ossExpiresAt) || 0),
          } : (extra.oss || undefined),
        },
      },
      logs: [
        ...task.logs,
        {
          at: nowIso(at),
          level: 'success',
          stage: task.stage,
          message: gen.ossUrl
            ? `Seedance 渲染完成并已托管雨云 OSS：下载走 CDN 签名直链（7 天有效，耗时 ${Math.round((gen.elapsedMs || 0) / 1000)}s，账号 ${gen.account || '-'}）`
            : `Seedance 渲染完成：${gen.channel || '成品已下载'}（耗时 ${Math.round((gen.elapsedMs || 0) / 1000)}s，账号 ${gen.account || '-'}）`,
        },
      ].slice(-this.logLimit),
    };
    // 回写实际执行账号（此前只写在 params.extra.generation.account，按账号统计不可靠）。
    if (gen.accountId) patch.accountId = String(gen.accountId);
    // 雨云 OSS 签名直链优先：前端/调用方直接可下载，不经过本地中转
    if (gen.ossUrl) {
      patch.outputUrl = String(gen.ossUrl);
    } else if (gen.outputPath) {
      patch.outputUrl = `/media/${path.basename(String(gen.outputPath))}`;
    }
    if (gen.ossCoverUrl) {
      patch.thumbnailUrl = String(gen.ossCoverUrl);
    } else if (gen.coverPath) {
      patch.thumbnailUrl = `/media/${path.basename(String(gen.coverPath))}`;
    }
    if (gen.width && gen.height) {
      patch.resolution = `${gen.width}x${gen.height}`;
    }
    if (gen.durationSeconds) {
      patch.durationSeconds = Number(gen.durationSeconds);
    }
    await this.db.updateVideoTask(task.id, patch);
    this.logger(`[video-task] ${task.taskKey} 渲染元数据已写回（vid=${vid ? vid.slice(-10) : '-'}）`);
    return this.get(task.id);
  }

  /** 推进到下一阶段（列表里的「开始 / 进入下一步」）。 */
  async advance(id, options = {}) {
    const task = await this.get(id);
    if (task.stage === 'failed') {
      throw new VideoTaskError('失败任务请走「重试」，不要直接推进阶段', 'USE_RETRY');
    }
    const next = (NEXT[task.stage] || [])[0];
    if (!next) {
      throw new VideoTaskError(
        task.stage === 'done' ? '任务已完成，不能继续推进' : '当前阶段没有可推进的下一步',
        'NO_NEXT_STAGE',
      );
    }
    return this.transition(id, next, options);
  }

  /** 阶段跳转：校验流转合法性，写轨迹与日志，同步 status/progress/计时。 */
  async transition(id, stage, options = {}) {
    const task = await this.get(id);
    const target = STAGE_MAP.get(stage);
    if (!target) throw new VideoTaskError(`未知阶段：${stage}`, 'UNKNOWN_STAGE');
    if (task.status === 'canceled') throw new VideoTaskError('任务已取消，不能变更阶段', 'TASK_CANCELED');

    const allowed = NEXT[task.stage] || [];
    const sameStage = task.stage === stage;
    if (!sameStage && !allowed.includes(stage)) {
      throw new VideoTaskError(
        `不能从「${STAGE_MAP.get(task.stage)?.name || task.stage}」直接进入「${target.name}」`,
        'INVALID_TRANSITION',
      );
    }

    const at = Date.now();
    const note = String(options.note || '').trim();
    const operator = String(options.operator || '').trim() || task.submitter;
    const progress = clampProgress(
      options.progress != null ? options.progress : target.progress ?? task.progress,
      target.progress ?? task.progress,
    );

    const patch = {
      stage,
      status: target.status,
      progress,
      error: stage === 'failed' ? String(options.error || note || '未提供失败原因').slice(0, 4000) : '',
      stageHistory: this.#pushHistory(task.stageHistory, {
        stage,
        at: nowIso(at),
        note: note || target.name,
        operator,
      }),
    };

    // 阶段流转本身已经完整记在 stageHistory（阶段轨迹）里；
    // 精简模式下只有关键阶段的「首次进入」才额外写运行日志：
    // 换号会反复 transition 到同一阶段，那种重复不该写进日志。
    const entering = task.stage !== stage;
    const writeLog = options.keyLog === true
      || (options.keyLog !== false && (!this.conciseLogs || (KEY_LOG_STAGES.has(stage) && entering)));
    if (writeLog) {
      patch.logs = this.#trimLogs([
        ...task.logs,
        {
          at: nowIso(at),
          level: stage === 'failed' ? 'error' : stage === 'done' ? 'success' : 'step',
          stage,
          message: note ? `进入「${target.name}」：${note}` : `进入「${target.name}」阶段`,
        },
      ]);
    }

    const startedStages = ['script', 'prepare', 'generating', 'post', 'review'];
    if (!task.startedAt && startedStages.includes(stage)) {
      patch.startedAt = at;
    }
    if (stage === 'done' || stage === 'failed') {
      patch.finishedAt = at;
      const start = task.startedAt || task.createdAt;
      patch.actualSeconds = Math.max(0, Math.round((at - start) / 1000));
    }

    Object.assign(patch, this.#outputPatch(options.output));
    await this.db.updateVideoTask(task.id, patch);
    this.logger(`[video-task] ${task.taskKey} → ${target.name}${note ? `（${note}）` : ''}`);
    return this.get(task.id);
  }

  #outputPatch(output) {
    if (!output || typeof output !== 'object') return {};
    const patch = {};
    if (output.outputUrl) patch.outputUrl = String(output.outputUrl).slice(0, 2000);
    if (output.thumbnailUrl) patch.thumbnailUrl = String(output.thumbnailUrl).slice(0, 2000);
    if (output.resolution) patch.resolution = String(output.resolution).slice(0, 40);
    if (output.durationSeconds != null) patch.durationSeconds = Number(output.durationSeconds) || 0;
    return patch;
  }

  /** 更新进度（单调递增，避免进度条来回跳）。 */
  async setProgress(id, progress, options = {}) {
    const task = await this.get(id);
    if (['success', 'failed', 'canceled'].includes(task.status)) {
      throw new VideoTaskError('任务已结束，不能再更新进度', 'TASK_FINISHED');
    }
    const next = clampProgress(progress, task.progress);
    if (next < task.progress) {
      throw new VideoTaskError(`进度不能回退（当前 ${task.progress}%）`, 'PROGRESS_REGRESSION');
    }
    const at = Date.now();
    const note = String(options.note || '').trim();
    const patch = { progress: next };
    // 进度更新属于高频噪音：精简模式下只改进度条，不写日志。
    if (!this.conciseLogs) {
      patch.logs = this.#trimLogs([
        ...task.logs,
        {
          at: nowIso(at),
          level: 'info',
          stage: task.stage,
          message: `进度更新为 ${next}%${note ? `：${note}` : ''}`,
        },
      ]);
    }
    await this.db.updateVideoTask(task.id, patch);
    return this.get(task.id);
  }

  async fail(id, error) {
    const message = String(error || '').trim();
    if (!message) throw new VideoTaskError('请填写失败原因', 'ERROR_REQUIRED');
    return this.transition(id, 'failed', { error: message, note: message });
  }

  async complete(id, output = {}, options = {}) {
    return this.transition(id, 'done', {
      note: options.note || '成品已产出',
      output,
    });
  }

  /** 审核：通过 → 完成；驳回 → 回到视频生成（保留重试次数）。 */
  async review(id, { approved, note, output } = {}) {
    const task = await this.get(id);
    if (task.stage !== 'review') {
      throw new VideoTaskError('只有「审核」阶段的任务可以审核', 'NOT_IN_REVIEW');
    }
    if (approved) {
      return this.complete(id, output || {}, { note: note || '审核通过' });
    }
    const reason = String(note || '审核驳回，需重新生成').trim();
    return this.transition(id, 'generating', { note: `审核驳回：${reason}` });
  }

  async retry(id, options = {}) {
    const task = await this.get(id);
    if (!['failed', 'canceled'].includes(task.status)) {
      throw new VideoTaskError('只有失败/已取消的任务可以重试', 'NOT_RETRYABLE');
    }
    if (Number(task.retryCount) >= Number(task.maxRetries)) {
      throw new VideoTaskError(`已达最大重试次数（${task.maxRetries}）`, 'RETRY_LIMIT');
    }
    const at = Date.now();
    const retryCount = Number(task.retryCount) + 1;
    const note = `第 ${retryCount} 次重试`;
    const toUnassigned = options.toUnassigned !== false && options.operator !== 'force-generate';
    const targetStage = toUnassigned ? 'unassigned' : 'queued';
    const prevParams = task.params && typeof task.params === 'object' ? task.params : {};
    const prevExtra = prevParams.extra && typeof prevParams.extra === 'object' ? prevParams.extra : {};
    const cleanParams = {
      ...prevParams,
      extra: {
        ...prevExtra,
        riskTriedAccounts: [],
        modTriedAccounts: [],
        bounceSkipAccounts: {},
        bounceCounts: {},
        nextDispatchAfter: 0,
      },
    };
    const updatePayload = {
      stage: targetStage,
      status: targetStage,
      progress: toUnassigned ? 2 : STAGE_MAP.get('queued').progress,
      error: '',
      retryCount,
      startedAt: null,
      finishedAt: null,
      actualSeconds: 0,
      params: cleanParams,
      stageHistory: this.#pushHistory(task.stageHistory, {
        stage: targetStage,
        at: nowIso(at),
        note,
        operator: String(options.operator || task.submitter),
      }),
      logs: this.#trimLogs([
        ...task.logs,
        {
          at: nowIso(at),
          level: 'info',
          stage: targetStage,
          message: toUnassigned ? `${note}，已回待分配池重新挑选健康节点与账号` : `${note}，重新排队`,
        },
      ]),
    };
    if (toUnassigned) {
      updatePayload.accountId = '';
      updatePayload.assignedNodeId = '';
      updatePayload.assignedAt = 0;
      updatePayload.leaseUntil = 0;
      updatePayload.triedAccounts = [];
    }
    await this.db.updateVideoTask(task.id, updatePayload);
    this.logger(`[video-task] ${task.taskKey} 重试 ${retryCount}/${task.maxRetries}`);
    return this.get(task.id);
  }

  async cancel(id, reason = '') {
    const task = await this.get(id);
    if (['success', 'failed', 'canceled'].includes(task.status)) {
      throw new VideoTaskError('任务已结束，不能取消', 'TASK_FINISHED');
    }
    const at = Date.now();
    const message = String(reason || '').trim() || '手动取消';
    await this.db.updateVideoTask(task.id, {
      status: 'canceled',
      finishedAt: at,
      actualSeconds: task.startedAt ? Math.round((at - task.startedAt) / 1000) : 0,
      logs: [
        ...task.logs,
        { at: nowIso(at), level: 'error', stage: task.stage, message: `任务已取消：${message}` },
      ].slice(-this.logLimit),
    });
    return this.get(task.id);
  }

  async remove(id) {
    const task = await this.get(id);
    if (!(await this.db.deleteVideoTask(task.id))) throw new VideoTaskError('删除失败', 'DELETE_FAILED');
    this.logger(`[video-task] 删除 ${task.taskKey}`);
    return { removed: task.taskKey };
  }

  /** 清空全部任务记录（不做阶段校验，调用方负责先取消运行中的生成进程）。 */
  async clearAll() {
    const removed = await this.db.clearVideoTasks();
    this.logger(`[video-task] 已清空 ${removed} 条任务记录`);
    return { removed };
  }

  // ---------------- 示例数据 ----------------

  async seed({ reset = false } = {}) {
    if (reset) {
      for (const t of (await this.db.listVideoTasks({ limit: 500 })).tasks) await this.db.deleteVideoTask(t.id);
    } else if ((await this.db.videoTaskStats()).total > 0) {
      return { seeded: 0, skipped: true };
    }
    const now = Date.now();
    const min = 60_000;
    const demo = [
      {
        title: '橘猫窗台伸懒腰 · 15s 电影感',
        submitter: '王倩',
        status: 'success',
        stage: 'done',
        progress: 100,
        model: 'seedance_v2.0',
        prompt: '一只橘猫在阳光下的窗台上伸懒腰，毛发细节清晰，电影质感，柔和自然光，缓慢镜头推进',
        params: { ratio: '16:9', duration: 15, resolution: '1280x720' },
        materials: [{ type: 'image', name: 'ref_image.png', url: '/media/cdp_cat_run_15s.jpg', note: '主体参考' }],
        age: 26 * 60 * min,
        startedAfter: 2 * min,
        finishedAfter: 388 * min,
        actualSeconds: 386,
        estimatedSeconds: 600,
        output: {
          outputUrl: '/media/cdp_cat_run_15s.mp4',
          thumbnailUrl: '/media/cdp_cat_run_15s.jpg',
          resolution: '1280x720',
          durationSeconds: 15.1,
        },
        logs: ['任务已创建，进入排队（模型 seedance_v2.0）', '进入「脚本生成」阶段', '进入「分镜/素材准备」阶段：参考图 1 张', '进入「视频生成」阶段', '进度更新为 60%：Seedance 2.0 Fast 已提交渲染', '进入「后期处理」阶段：去水印 + H.264 转码', '进入「审核」阶段', '进入「完成」阶段：成品已产出'],
      },
      {
        title: '城市夜景延时 · 竖屏 10s',
        submitter: '陈默',
        status: 'review',
        stage: 'review',
        progress: 92,
        model: 'seedance_v2.0_std',
        prompt: '上海外滩夜景延时，车流灯轨，画面干净通透，蓝色调，30fps 质感',
        params: { ratio: '9:16', duration: 10, resolution: '1080x1920' },
        materials: [{ type: 'image', name: 'bund_ref.jpg', url: '', note: '构图参考' }],
        age: 5 * 60 * min,
        startedAfter: 1 * min,
        finishedAfter: 260 * min,
        actualSeconds: 259,
        estimatedSeconds: 480,
        output: {
          outputUrl: '/media/cdp_cat_run_15s.mp4',
          thumbnailUrl: '/media/cdp_cat_run_15s.jpg',
          resolution: '720x1280',
          durationSeconds: 10,
        },
        logs: ['任务已创建，进入排队（模型 seedance_v2.0_std）', '进入「脚本生成」阶段：补充分镜描述', '进入「分镜/素材准备」阶段', '进入「视频生成」阶段', '进度更新为 70%：渲染完成 70%', '进入「后期处理」阶段', '进入「审核」阶段：等待人工确认'],
      },
      {
        title: '产品开箱 · 三素材融合',
        submitter: '李昂',
        status: 'running',
        stage: 'post',
        progress: 83,
        model: 'seedance_v2.0',
        prompt: '参考图作为产品主体，参考音频作为节奏，参考视频作为运镜，生成 15 秒开箱短片',
        params: { ratio: '16:9', duration: 15, resolution: '1280x720' },
        materials: [
          { type: 'image', name: 'product.png', url: '', note: '主体' },
          { type: 'audio', name: 'bgm.mp3', url: '', note: '配乐' },
          { type: 'video', name: 'camera.mp4', url: '', note: '运镜参考' },
        ],
        age: 42 * min,
        startedAfter: 1 * min,
        finishedAfter: 36 * min,
        actualSeconds: 0,
        estimatedSeconds: 900,
        logs: ['任务已创建，进入排队（模型 seedance_v2.0）', '进入「脚本生成」阶段', '进入「分镜/素材准备」阶段：图/音/视频各 1', '进入「视频生成」阶段', '进度更新为 60%：三素材已提交', '进入「后期处理」阶段：混音 + 封面抽帧'],
      },
      {
        title: '宠物拟人短剧 EP03',
        submitter: '王倩',
        status: 'running',
        stage: 'generating',
        progress: 64,
        model: 'seedance_v2.5',
        prompt: '两只猫在咖啡馆对话，拟人化表演，暖色调，镜头缓慢横移，带环境音',
        params: { ratio: '16:9', duration: 30, resolution: '1920x1080' },
        materials: [
          { type: 'image', name: 'cat_a.png', url: '', note: '角色 A' },
          { type: 'image', name: 'cat_b.png', url: '', note: '角色 B' },
          { type: 'audio', name: 'voice.mp3', url: '', note: '对白' },
        ],
        age: 12 * min,
        startedAfter: 1 * min,
        finishedAfter: 0,
        actualSeconds: 0,
        estimatedSeconds: 1200,
        logs: ['任务已创建，进入排队（模型 seedance_v2.5）', '进入「脚本生成」阶段：拆分 3 个镜头', '进入「分镜/素材准备」阶段：6 个素材已上传', '进入「视频生成」阶段', '进度更新为 45%：第 2/3 镜头渲染中', '进度更新为 64%：第 3/3 镜头渲染中'],
      },
      {
        title: '水墨山水转场 · 国风',
        submitter: '周可',
        status: 'running',
        stage: 'prepare',
        progress: 32,
        model: 'seedance_v2.0_mini',
        prompt: '水墨山水画风，云雾流动转场，留白构图，缓慢推镜',
        params: { ratio: '4:3', duration: 10, resolution: '1024x768' },
        materials: [{ type: 'image', name: 'ink_ref.jpg', url: '', note: '风格参考' }],
        age: 8 * min,
        startedAfter: 2 * min,
        finishedAfter: 0,
        actualSeconds: 0,
        estimatedSeconds: 600,
        logs: ['任务已创建，进入排队（模型 seedance_v2.0_mini）', '进入「脚本生成」阶段：输出 4 镜头分镜', '进入「分镜/素材准备」阶段：上传风格参考图'],
      },
      {
        title: '口播数字人 · 30s 横版',
        submitter: '陈默',
        status: 'running',
        stage: 'script',
        progress: 18,
        model: 'seedance_v2.0',
        prompt: '数字人口播，正面半身，办公室背景，自然光，轻微点头与手势',
        params: { ratio: '16:9', duration: 30, resolution: '1920x1080' },
        materials: [{ type: 'audio', name: 'script_voice.mp3', url: '', note: '口播音频' }],
        age: 3 * min,
        startedAfter: 1 * min,
        finishedAfter: 0,
        actualSeconds: 0,
        estimatedSeconds: 720,
        logs: ['任务已创建，进入排队（模型 seedance_v2.0）', '进入「脚本生成」阶段：正在按音频切分段落'],
      },
      {
        title: '春节祝福模板 · 批量第 12 条',
        submitter: '李昂',
        status: 'queued',
        stage: 'queued',
        progress: 5,
        model: 'seedance_v2.0',
        prompt: '红金配色春节祝福，灯笼与烟花，中文字幕「新春快乐」，竖屏',
        params: { ratio: '9:16', duration: 10, resolution: '1080x1920' },
        materials: [],
        age: 1 * min,
        startedAfter: 0,
        finishedAfter: 0,
        actualSeconds: 0,
        estimatedSeconds: 480,
        logs: ['任务已创建，进入排队（模型 seedance_v2.0）'],
      },
      {
        title: '赛博朋克街道 · 重试中',
        submitter: '周可',
        status: 'failed',
        stage: 'failed',
        progress: 60,
        model: 'seedance_v2.0_std',
        prompt: '赛博朋克雨夜街道，霓虹反射，低机位推轨，电影级景深',
        params: { ratio: '21:9', duration: 10, resolution: '2560x1080' },
        materials: [{ type: 'image', name: 'cyber_ref.jpg', url: '', note: '场景参考' }],
        age: 95 * min,
        startedAfter: 1 * min,
        finishedAfter: 21 * min,
        actualSeconds: 1247,
        estimatedSeconds: 600,
        retryCount: 1,
        error: '账号 b29_13770814746_05 本周额度已用尽（710022002 风控叠加），任务未进入渲染',
        logs: ['任务已创建，进入排队（模型 seedance_v2.0_std）', '进入「脚本生成」阶段', '进入「分镜/素材准备」阶段', '进入「视频生成」阶段', '第 1 次重试，重新排队', '进入「视频生成」阶段', '任务失败：账号本周额度已用尽'],
      },
    ];

    // 日志 → 阶段：让示例数据的阶段轨迹真实反映「逐阶段推进」，而不是全部堆在末态。
    // 优先认「进入「X」阶段」，其次认明确结果词；识别不了就延续上一个阶段。
    const NAME_TO_STAGE = {
      排队: 'queued',
      脚本生成: 'script',
      '分镜/素材准备': 'prepare',
      视频生成: 'generating',
      后期处理: 'post',
      审核: 'review',
      完成: 'done',
      失败: 'failed',
    };
    const inferStage = (message) => {
      const hit = /进入「([^」]+)」/.exec(message);
      if (hit && NAME_TO_STAGE[hit[1]]) return NAME_TO_STAGE[hit[1]];
      if (/失败|取消/.test(message)) return 'failed';
      if (/成品已产出|任务完成/.test(message)) return 'done';
      if (/进入排队|已创建/.test(message)) return 'queued';
      return '';
    };

    let seeded = 0;
    for (const item of demo) {
      const createdAt = now - item.age;
      const startedAt = item.startedAfter ? createdAt + item.startedAfter : null;
      const finishedAt = item.finishedAfter ? createdAt + item.finishedAfter : null;
      let cursor = 'queued';
      const trail = (item.logs || []).map((message, i) => {
        const stage = inferStage(message) || cursor;
        cursor = stage;
        return { stage, message, at: nowIso(createdAt + i * 45_000) };
      });
      const id = await this.db.insertVideoTask({
        taskKey: '',
        title: item.title,
        status: item.status,
        stage: item.stage,
        progress: item.progress,
        submitter: item.submitter,
        prompt: item.prompt,
        materials: item.materials,
        model: item.model,
        params: item.params,
        estimatedSeconds: item.estimatedSeconds,
        actualSeconds: item.actualSeconds,
        ...(item.output || {}),
        retryCount: item.retryCount || 0,
        maxRetries: 3,
        error: item.error || '',
        startedAt,
        finishedAt,
        createdAt,
        logs: trail.map((entry) => ({
          at: entry.at,
          level: entry.message.includes('失败')
            ? 'error'
            : entry.stage === 'done'
              ? 'success'
              : 'step',
          stage: entry.stage,
          message: entry.message,
        })),
        stageHistory: trail.map((entry) => ({
          stage: entry.stage,
          at: entry.at,
          note: entry.message,
          operator: item.submitter,
        })),
      });
      const taskKey = `VT-${dateKey(createdAt)}-${String(id).padStart(4, '0')}`;
      await this.db.updateVideoTask(id, { taskKey });
      seeded += 1;
    }
    this.logger(`[video-task] 已写入 ${seeded} 条示例任务`);
    return { seeded, skipped: false };
  }
}

module.exports = {
  STAGES,
  STAGE_ORDER,
  STAGE_MAP,
  STATUS_TEXT,
  VIEW_STATUSES,
  VIEW_STATUS_TEXT,
  viewStatusOf,
  NEXT,
  VideoTaskError,
  VideoTaskStore,
};
