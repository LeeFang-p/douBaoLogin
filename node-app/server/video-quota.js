'use strict';

/**
 * seedance 2.0 Fast 生成配额：按账号登录方式区分周期与上限。
 *
 * 规则（2026-12-03）
 * -----------------
 *   豆包手机验证码直登（doubao_sms）            → 每天 2 条
 *   飞书授权扫码（feishu_auto_doubao / feishu_qr）→ 每周 1 条
 *   其它/未分类账号                              → 按更严的每周 1 条（不猜、不放宽）
 *
 * 只约束 seedance 2.0 Fast（前端显示名 "Seedance 2.0 Fast"，task.model = seedance_v2.0）；
 * mini / std / 2.5 等模型不占额度。
 *
 * 计数与防超额（2026-12-05 修正口径）
 * ----------------------------------
 * 配额台账 dl_video_quota_ledger 记录每次尝试：
 *   reserved（已预占）→ success（确认消耗）/ released（失败或超时释放）。
 *
 * 两种统计口径必须分开，不可混用：
 *   - 「占用」（reserved + success）：仅用于 reserve() 内部的并发保护，防止两个
 *     任务同时抢到最后一个名额。reserved 只代表本地预占，不等于豆包已扣额度。
 *   - 「消耗」（仅 success）：才是真正的「额度 -1」。describeMany / status /
 *     前端展示 / 满额暂停判断一律用这个——只有真正出片才算用掉一条。
 *     失败或超时释放的预留会变成 released，不进入消耗统计。
 *
 * 依据：豆包侧明确「视频生成失败，生成额度未扣除」，本地账本须与其对齐。
 *   - 预留用 pg_advisory_xact_lock 串行化，并发任务不会抢到同一个最后名额；
 *   - 失败/取消立即释放，不误伤账号；
 *   - 服务崩溃残留的预留超过 TTL 自动作废；
 *   - 每条台账同时记 day_key / week_key，登录方式变更后旧记录仍按新口径计入，
 *     避免「换类型多拿一份额度」的配额混用。
 *
 * 周期按 VIDEO_QUOTA_TIMEZONE（默认 Asia/Shanghai）的自然日 / 自然周（周一 00:00）计算。
 */

const DEFAULT_TZ = 'Asia/Shanghai';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function envInt(name, def, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : def;
}

/** 各种 seedance 2.0 写法归一化（含 2.0 / 2.0 Fast / 2.0 Mini / 2.0 Std）；2.5 单独识别。 */
const FAST_MODELS = new Set([
  'seedancev20',
  'seedancev20fast',
  'seedance20',
  'seedance20fast',
  'seedancev20mini',
  'seedancev20std',
  'seedance20mini',
  'seedance20std',
]);
const VIP25_MODELS = new Set(['seedancev25', 'seedance25']);
function isFastModel(model) {
  return FAST_MODELS.has(String(model || '').trim().toLowerCase().replace(/[\s_.-]/g, ''));
}
function is25Model(model) {
  const norm = String(model || '').trim().toLowerCase().replace(/[\s_.-]/g, '');
  return VIP25_MODELS.has(norm) || /2\.?5|v2\.?5/i.test(String(model || ''));
}

/** 判断是否为飞书系账号：优先按 data.mobile 实测结果（有脱敏手机号=原生豆包号，null=飞书号）。 */
function isLarkAccount(acc) {
  if (!acc || typeof acc !== 'object') return false;
  const kind = String(acc.accountKind || acc.profile?.accountKind || '').trim().toLowerCase();
  if (kind === 'doubao') return false;
  if (kind === 'lark' || kind === 'feishu') return true;
  const t = String(acc.accountType || acc.account_type || '').trim().toLowerCase();
  if (t === 'lark' || t === 'feishu') return true;
  if (acc.lark && (acc.lark.has === true || acc.lark.larkUid || acc.lark.token)) return true;
  const multiSids = String((acc.cookies && acc.cookies.multi_sids) || '');
  if (multiSids && multiSids.split('|').filter(Boolean).length >= 2) return true;
  return false;
}

/** 登录方式 + 账号类型 → 配额档位。所有非飞书原生豆包号（短信/扫码/CK导入）均为日 2；飞书号一律周 1；未知从严。 */
function classifyLoginMethod(raw, account = null) {
  const method = String(raw || '').trim().toLowerCase();
  if (isLarkAccount(account) || method === 'feishu_auto_doubao' || method === 'feishu_qr' || method.startsWith('feishu_')) {
    return {
      quotaClass: 'feishu_auth_weekly',
      label: isLarkAccount(account) && method === 'doubao_sms' ? '飞书号（周配额）' : '飞书授权扫码',
      period: 'week',
      limit: envInt('VIDEO_QUOTA_FEISHU_WEEKLY_LIMIT', 1),
      unclassified: false,
    };
  }
  const kind = String(account?.accountKind || account?.profile?.accountKind || '').trim().toLowerCase();
  if (['doubao_sms', 'doubao_sms_register', 'doubao_qr', 'ck_import'].includes(method) || kind === 'doubao') {
    const limit = envInt('VIDEO_QUOTA_SMS_DAILY_LIMIT', 2);
    return {
      quotaClass: 'doubao_sms_daily',
      label: '原生豆包号（每日 2 条）',
      period: 'day',
      limit,
      unclassified: false,
    };
  }
  return {
    quotaClass: 'restricted_weekly',
    label: `未分类登录方式（${method || '空'}）`,
    period: 'week',
    limit: envInt('VIDEO_QUOTA_UNKNOWN_WEEKLY_LIMIT', 1),
    unclassified: true,
  };
}

function timezone() {
  return String(process.env.VIDEO_QUOTA_TIMEZONE || DEFAULT_TZ);
}

const fmtCache = new Map();
function partsAt(ts) {
  const zone = timezone();
  let fmt = fmtCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      weekday: 'short', timeZoneName: 'longOffset',
    });
    fmtCache.set(zone, fmt);
  }
  const out = {};
  for (const part of fmt.formatToParts(new Date(ts))) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return out;
}

function pad(n) { return String(n).padStart(2, '0'); }

function weekdayIndex(parts) {
  const i = WEEKDAYS.indexOf(parts.weekday);
  return i < 0 ? 0 : i; // 周日 = 0
}

/** 当前自然日 / 自然周（周一）的键，格式 YYYY-MM-DD。 */
function periodKeys(ts = Date.now()) {
  const p = partsAt(ts);
  const y = Number(p.year);
  const m = Number(p.month);
  const d = Number(p.day);
  const dayKey = `${y}-${pad(m)}-${pad(d)}`;
  const sinceMonday = (weekdayIndex(p) + 6) % 7;
  const monday = new Date(Date.UTC(y, m - 1, d) - sinceMonday * 86400000);
  const weekKey = `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
  return { dayKey, weekKey, timezone: timezone() };
}

function offsetMsAt(ts) {
  const name = partsAt(ts).timeZoneName || 'GMT+00:00';
  const m = /^GMT([+-])(\d{2}):(\d{2})$/.exec(name);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3])) * 60000;
}

/** 指定时区的下一个自然日 / 自然周起点（毫秒时间戳）。 */
function resetAt(ts = Date.now(), period = 'day') {
  const p = partsAt(ts);
  let base = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
  if (period === 'week') {
    base -= ((weekdayIndex(p) + 6) % 7) * 86400000;
    base += 7 * 86400000;
  } else {
    base += 86400000;
  }
  return base - offsetMsAt(base);
}

/** 账号稳定标识：accId / id / userId。不用手机号——多个豆包号可能共用一个手机号。 */
function accountKey(acc) {
  if (!acc) return '';
  return String(acc.accId || acc.id || acc.userId || '').trim();
}

class VideoQuotaService {
  /** @param {{db: object, logger?: function, inspector?: object}} opts */
  constructor({ db, logger = () => {}, inspector = null } = {}) {
    if (!db) throw new Error('VideoQuotaService 需要 db');
    this.db = db;
    this.log = logger;
    this.inspector = inspector;
  }

  setInspector(inspector) {
    this.inspector = inspector;
  }

  #withProfile(acc) {
    if (!acc || !this.inspector) return acc;
    const prof = this.inspector.getProfile(acc.id || acc.accId);
    return prof ? { ...acc, profile: prof, accountKind: prof.accountKind } : acc;
  }

  isLimitedModel(model) { return isFastModel(model) || is25Model(model); }

  #classifyForModel(acc, model) {
    if (is25Model(model)) {
      return {
        quotaClass: 'seedance_25_daily',
        label: '付费会员 Seedance 2.5（每日 1 单）',
        period: 'day',
        limit: envInt('VIDEO_QUOTA_25_DAILY_LIMIT', 1),
        unclassified: false,
      };
    }
    return classifyLoginMethod(acc && acc.loginMethod, acc);
  }

  /**
   * 豆包侧「免费额度已用完」封锁（账号级，与登录方式配额独立）。
   * 恢复时间由 CLI 从豆包原文解析；解析不到时用保守 TTL，避免无限封锁。
   *
   * alignToDailyReset：额度类封锁专用——豆包 Fast 额度按自然日 00:00 重置，
   * 恢复时间必须对齐次日零点，而不是沿用原文里解析出的时间点（实测豆包回的
   * 「本月额度已用完」被解析成次日 17:33，与「每天 0 点重置」的实际口径不符）。
   * 冷却类封锁（[cooldown] / [render-failed]）不走这个开关，仍按各自时长。
   */
  async blockDoubaoQuota(acc, { resetAt: resetAtTs = 0, reason = '', reply = '', alignToDailyReset = false } = {}, now = Date.now()) {
    const key = accountKey(acc);
    if (!key) return false;
    const fallbackMs = envInt('VIDEO_QUOTA_BLOCK_FALLBACK_HOURS', 24) * 3600000;
    const until = alignToDailyReset
      ? resetAt(now, 'day')
      : (Number(resetAtTs) > now ? Number(resetAtTs) : now + fallbackMs);
    await this.db.upsertVideoQuotaBlock({
      accountId: key,
      accountName: String((acc && acc.name) || ''),
      blockedUntil: until,
      reason: reason || '豆包侧免费额度已用完',
      reply,
      now,
    });
    this.log(`[video-quota] 豆包侧额度耗尽，账号 ${(acc && acc.name) || key} 暂停至 ${new Date(until).toLocaleString('zh-CN')}`);
    return true;
  }

  /** 当前被豆包侧封锁的账号表（已过期的自动不返回）。 */
  async doubaoBlocks(now = Date.now()) {
    return this.db.listVideoQuotaBlocks(now);
  }

  #buildStatus(acc, now, cls, keys, used, inFlight = 0) {
    const key = accountKey(acc);
    const periodKey = cls.period === 'week' ? keys.weekKey : keys.dayKey;
    const activeInFlight = Math.max(0, Number(inFlight) || 0);
    const remaining = Math.max(0, cls.limit - used - activeInFlight);
    return {
      accountId: key,
      name: String((acc && acc.name) || ''),
      loginMethod: String((acc && acc.loginMethod) || ''),
      quotaClass: cls.quotaClass,
      quotaLabel: cls.label,
      period: cls.period,
      periodKey,
      limit: cls.limit,
      // used = 已真正出片数（仅 success），即「额度 -1」的唯一口径。
      used,
      // inFlight = 正在渲染或有效预占数，同步扣入 remaining 以保证调度器 eligible() 与执行器 reserve() 100% 一致防弹回循环。
      inFlight: activeInFlight,
      remaining,
      paused: remaining === 0,
      resetAt: resetAt(now, cls.period),
      unclassified: cls.unclassified,
    };
  }

  /**
   * 批量配额状态：日/周各一次聚合查询，避免 187 个账号发 187 次远端 PG 请求。
   * used 只数真正出片（success）；在途预占（reserved）单独放 inFlight，不扣额度。
   */
  async describeMany(accounts, now = Date.now()) {
    const list = Array.isArray(accounts) ? accounts : [];
    const keys = periodKeys(now);
    const [dayUsed, weekUsed, dayActive, weekActive, blocks] = await Promise.all([
      this.db.batchVideoQuotaUsage({ periodKey: keys.dayKey, periodField: 'day', consumedOnly: true }),
      this.db.batchVideoQuotaUsage({ periodKey: keys.weekKey, periodField: 'week', consumedOnly: true }),
      this.db.batchVideoQuotaUsage({ periodKey: keys.dayKey, periodField: 'day', consumedOnly: false }),
      this.db.batchVideoQuotaUsage({ periodKey: keys.weekKey, periodField: 'week', consumedOnly: false }),
      this.db.listVideoQuotaBlocks(now),
    ]);
    return list.map((rawAcc) => {
      const acc = this.#withProfile(rawAcc);
      const cls = classifyLoginMethod(acc && acc.loginMethod, acc);
      const key = accountKey(acc);
      const usageMap = cls.period === 'week' ? weekUsed : dayUsed;
      const activeMap = cls.period === 'week' ? weekActive : dayActive;
      const used = key ? (usageMap[key] || 0) : 0;
      const occupied = key ? (activeMap[key] || 0) : 0;
      const status = this.#buildStatus(acc, now, cls, keys, used, Math.max(0, occupied - used));
      // 已开通付费会员的账号（不含免费体验套餐）专供 Seedance 2.5（每日 1 单，0 点刷新），不参与 2.0 Fast 调度
      const prof = this.inspector && rawAcc && rawAcc.id ? this.inspector.getProfile(rawAcc.id) : null;
      const vip25Limit = envInt('VIDEO_QUOTA_25_DAILY_LIMIT', 1);
      const vip25Used = key ? (dayUsed[key] || 0) : 0;
      const vip25Occupied = key ? (dayActive[key] || 0) : 0;
      const vip25InFlight = Math.max(0, vip25Occupied - vip25Used);
      const vip25Remaining = Math.max(0, vip25Limit - vip25Used - vip25InFlight);
      if (prof && prof.canSeedance25) {
        status.dedicatedTo25 = true;
        status.paused = true; // 2.0 Fast 池跳过
        status.remaining = 0;
        status.vip25Limit = vip25Limit;
        status.vip25Used = vip25Used;
        status.vip25Remaining = vip25Remaining;
        status.vip25Paused = vip25Remaining === 0;
        status.quotaLabel = `${prof.tierName || '付费会员'}（2.5 每日 ${vip25Limit} 单，今日剩 ${vip25Remaining}）`;
      } else {
        status.dedicatedTo25 = false;
        status.vip25Limit = 0;
        status.vip25Used = 0;
        status.vip25Remaining = 0;
        status.vip25Paused = true;
      }
      const block = key ? blocks[key] : null;
      // 封锁时间一律以库里的 blockedUntil 为准，读取时不再截断。
      // 历史实现把「额度类封锁」强制收敛到次日 0 点（当时是为了兜住被误解析的
      // 「本月额度已用完」），结果「近 7 天额度用完、12月13日才恢复」的账号
      // 每天 0 点被放开一次、每次都被豆包再拒一次。现在恢复时间由 CLI / 生成器
      // 精确解析后写入，读侧照用即可。
      const blockUntil = block ? (Number(block.blockedUntil) || 0) : 0;
      if (block && blockUntil > now) {
        status.doubaoBlocked = true;
        status.doubaoBlockedUntil = blockUntil;
        status.doubaoBlockReason = block.reason || '';
        status.paused = true; // 豆包侧已拒绝，本地有额度也不能再提交
        status.resetAt = Math.max(status.resetAt, blockUntil);
      } else {
        status.doubaoBlocked = false;
        status.doubaoBlockedUntil = 0;
        status.doubaoBlockReason = '';
      }
      return status;
    });
  }

  /** 单个账号当前配额状态（不写库）。 */
  async describe(acc, now = Date.now()) {
    return (await this.describeMany([acc], now))[0];
  }

  /**
   * 调度前筛掉配额耗尽的账号。非 Fast 模型原样放行、不查库。
   * @returns {{eligible: object[], paused: object[], details: object[], limited: boolean}}
   */
  async eligible(accounts, model, now = Date.now()) {
    const list = Array.isArray(accounts) ? accounts : [];
    const for25 = is25Model(model);
    if (!isFastModel(model) && !for25) return { eligible: list, paused: [], details: [], limited: false };
    // 先清理上次崩溃遗留的预留，避免它们继续占用名额（按真实时钟，不受调用方传入的分析时间影响）。
    await this.releaseExpired();
    const details = await this.describeMany(list, now);
    const byKey = new Map();
    details.forEach((d, i) => byKey.set(d.accountId || `idx:${i}`, d));
    const eligible = [];
    const paused = [];
    list.forEach((a, i) => {
      const d = byKey.get(accountKey(a) || `idx:${i}`);
      const isPaused = for25
        ? Boolean(d && (d.vip25Paused || d.doubaoBlocked))
        : Boolean(d && d.paused);
      if (isPaused) paused.push(d);
      else eligible.push(a);
    });
    return { eligible, paused, details, limited: true };
  }

  /**
   * 原子预留一个配额名额。成功返回 {ok:true,id}，超额返回 {ok:false,reason:'quota_exhausted'}。
   * 同一任务重复预留同一账号会复用原记录（重试不会重复扣额度）。
   */
  async reserve(acc, taskId, model, now = Date.now()) {
    if (!this.isLimitedModel(model)) return { ok: true, bypass: true, id: null };
    const enriched = this.#withProfile(acc);
    const cls = this.#classifyForModel(enriched, model);
    const keys = periodKeys(now);
    const key = accountKey(acc);
    if (!key) return { ok: false, reason: 'missing_account', message: '账号缺少稳定 ID，无法记录配额' };
    const periodKey = cls.period === 'week' ? keys.weekKey : keys.dayKey;
    const periodCol = cls.period === 'week' ? 'week_key' : 'day_key';

    return this.db.transaction(async (client) => {
      // 同一账号同一周期串行化：两个并发任务不会同时看到「还剩 1 个名额」。
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`video-quota:${key}:${periodKey}`]);
      // 过期判定用真实时钟：调用方可能传入用于分析的模拟时间，不能让它误杀有效预留。
      const realNow = Date.now();
      await client.query(`
        UPDATE dl_video_quota_ledger
           SET status = 'released', released_at = $2, reason = 'expired', updated_at = $2
         WHERE status = 'reserved' AND account_id = $1 AND reserved_at < $3
      `, [key, realNow, realNow - this.reservationTtl()]);

      const existing = await client.query(`
        SELECT * FROM dl_video_quota_ledger
         WHERE task_id = $1 AND account_id = $2 AND status IN ('reserved', 'success')
         ORDER BY id DESC LIMIT 1
      `, [Number(taskId) || null, key]);
      if (existing.rows.length) {
        return {
          ok: true, id: existing.rows[0].id, reused: true,
          limit: cls.limit, period: cls.period, periodKey, quotaClass: cls.quotaClass,
        };
      }

      const cnt = await client.query(`
        SELECT COUNT(*)::int AS n FROM dl_video_quota_ledger
         WHERE account_id = $1 AND status IN ('reserved', 'success')
           AND ${periodCol} = $2
      `, [key, periodKey]);
      const used = Number(cnt.rows[0]?.n || 0);
      if (used >= cls.limit) {
        const next = resetAt(now, cls.period);
        return {
          ok: false, reason: 'quota_exhausted', used, limit: cls.limit,
          period: cls.period, periodKey, resetAt: next,
          message: `账号 ${(acc && acc.name) || key} 的「${cls.label}」配额已用完（${used}/${cls.limit}，${cls.period === 'week' ? '本周' : '今天'} ${periodKey}），下次可用 ${new Date(next).toLocaleString('zh-CN', { timeZone: timezone() })}`,
        };
      }

      const ins = await client.query(`
        INSERT INTO dl_video_quota_ledger
          (task_id, account_id, user_id, account_name, login_method, quota_class, model,
           day_key, week_key, status, reserved_at, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'reserved', $10, $10, $10)
        RETURNING id
      `, [
        Number(taskId) || null, key, String((acc && acc.userId) || ''), String((acc && acc.name) || ''),
        String((acc && acc.loginMethod) || ''), cls.quotaClass, String(model || ''),
        keys.dayKey, keys.weekKey, now,
      ]);
      return {
        ok: true, id: ins.rows[0].id, reused: false,
        used: used + 1, remaining: Math.max(0, cls.limit - used - 1),
        limit: cls.limit, period: cls.period, periodKey, quotaClass: cls.quotaClass,
      };
    });
  }

  /** 生成成功：预留转为实际消耗。失败/取消绝不能调用。 */
  async confirm(id, meta = {}, now = Date.now()) {
    const patch = {
      status: 'success',
      generatedAt: now,
      updatedAt: now,
      ...(meta.model ? { model: String(meta.model) } : {}),
      ...(meta.loginMethod ? { loginMethod: String(meta.loginMethod) } : {}),
      ...(meta.quotaClass ? { quotaClass: String(meta.quotaClass) } : {}),
    };
    if (id && await this.db.updateVideoQuotaLedger(id, patch, { onlyStatus: 'reserved' })) return true;
    // 预留已因超时被作废，但这次生成确实成功了 —— 补记成功，绝不能漏算。
    if (!meta.account) return false;
    // 幂等：兜底回收与主流程可能都命中同一个成功任务，重复调用不能扣两次。
    if (meta.taskId && typeof this.db.hasVideoQuotaSuccess === 'function'
        && await this.db.hasVideoQuotaSuccess(meta.taskId)) return true;
    const keys = periodKeys(now);
    await this.db.insertVideoQuotaSuccess({
      taskId: meta.taskId,
      accountId: accountKey(meta.account),
      userId: meta.account.userId,
      accountName: meta.account.name,
      loginMethod: meta.loginMethod || meta.account.loginMethod,
      quotaClass: meta.quotaClass || classifyLoginMethod(meta.account.loginMethod, meta.account).quotaClass,
      model: meta.model,
      dayKey: keys.dayKey,
      weekKey: keys.weekKey,
      generatedAt: now,
    });
    return true;
  }

  /** 生成失败/取消：释放名额，不消耗额度。 */
  async release(id, reason = 'generation_failed', now = Date.now()) {
    if (!id) return false;
    return this.db.updateVideoQuotaLedger(id, {
      status: 'released', releasedAt: now, updatedAt: now, reason: String(reason).slice(0, 200),
    });
  }

  /** 按任务 ID 释放所有在途 reserved 预留（用于任务取消、强制判败、节点宕机租约回收）。 */
  async releaseByTaskId(taskId, reason = 'task_aborted', now = Date.now()) {
    const tid = Number(taskId);
    if (!tid || !this.db?.pool) return 0;
    const r = await this.db.pool.query(
      `UPDATE dl_video_quota_ledger
          SET status = 'released', released_at = $2, updated_at = $2, reason = $3
        WHERE task_id = $1 AND status = 'reserved'`,
      [tid, now, String(reason || 'task_aborted').slice(0, 200)],
    ).catch(() => ({ rowCount: 0 }));
    return Number(r.rowCount || 0);
  }

  /** 服务启动时清掉上次崩溃遗留的预留。 */
  async releaseExpired(now = Date.now()) {
    const n = await this.db.releaseExpiredVideoQuota(now - this.reservationTtl(), now);
    if (n) this.log(`[video-quota] 已释放 ${n} 条超时预留`);
    return n;
  }

  reservationTtl() {
    // 须大于 video-generator.js 单次 CLI 45 分钟硬轮询上限，避免渲染末期预留提前过期引发并发撞额
    return envInt('VIDEO_QUOTA_RESERVE_TTL_MS', 50 * 60 * 1000, { min: 60000 });
  }

  /** 台账/状态查询，供接口与前端展示。 */
  async status({ accounts = [], accountId = '', now = Date.now() } = {}) {
    const list = (Array.isArray(accounts) ? accounts : [])
      .filter((a) => !accountId || accountKey(a) === accountId);
    const [rows, blocks] = await Promise.all([
      this.describeMany(list, now),
      this.doubaoBlocks(now),
    ]);
    const summaryMap = new Map();
    for (const d of rows) {
      const g = summaryMap.get(d.quotaClass) || {
        quotaClass: d.quotaClass, label: d.quotaLabel, period: d.period,
        limit: d.limit, accounts: 0, paused: 0, used: 0, inFlight: 0, remaining: 0,
      };
      g.accounts += 1;
      g.paused += d.paused ? 1 : 0;
      g.used += d.used;
      g.inFlight += d.inFlight || 0;
      g.remaining += d.remaining;
      summaryMap.set(d.quotaClass, g);
    }
    return {
      timezone: timezone(),
      now,
      model: 'seedance_v2.0 (Seedance 2.0 Fast)',
      reservationTtlMs: this.reservationTtl(),
      rules: [
        { quotaClass: 'doubao_sms_daily', label: '豆包验证码直登', period: 'day', limit: envInt('VIDEO_QUOTA_SMS_DAILY_LIMIT', 2) },
        { quotaClass: 'feishu_auth_weekly', label: '飞书授权扫码', period: 'week', limit: envInt('VIDEO_QUOTA_FEISHU_WEEKLY_LIMIT', 1) },
        { quotaClass: 'restricted_weekly', label: '未分类（从严）', period: 'week', limit: envInt('VIDEO_QUOTA_UNKNOWN_WEEKLY_LIMIT', 1) },
      ],
      summary: [...summaryMap.values()],
      accounts: rows,
      doubaoBlocks: Object.values(blocks),
    };
  }

  ledger(params = {}) { return this.db.listVideoQuotaLedger(params); }
}

module.exports = {
  VideoQuotaService,
  classifyLoginMethod,
  isFastModel,
  periodKeys,
  resetAt,
  accountKey,
};
