'use strict';

/**
 * 多账号管理 + 会话保活 + 飞书(Lark Suite)令牌续签。
 *
 * 设计要点（依据抓包证据）：
 *   1. 被动吸收：浏览器通道下 Set-Cookie 由 Chrome cookie store 自动吸收，
 *      每次保活后回读 Network.getAllCookies 覆盖账号 Cookie；
 *   2. 会话续命：sessionid 的 30 天窗口靠 Passport 滑动续期（探活触发轮换），
 *      biz_auth 不下发 sessionid/sid_guard（抓包 324 行证实只下发 LARK_SUITE_ACCESS_TOKEN）；
 *   3. biz_auth（POST /passport/user/biz_auth/）：用豆包会话换飞书委托令牌，
 *      d_pop 为本地现生成的 ES256 DPoP proof（服务端只验签名与 header 公钥匹配，免注册）；
 *   4. 每个账号独立浏览器 profile（user-data-dir），避免多账号 Cookie 互相覆盖。
 */

const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { LoginError, PassportClient } = require('./passport');
const { getSharedTransport, closeSharedTransport } = require('./browser-transport');
const { deviceFileForPhone, fingerprintFileFor } = require('./device');
const { parseSidGuard } = require('./session-keeper');
const { applySetup, checkStatus } = require('./watermark-setup');
const { makeValidVerifyFp } = require('./http-persona');

const DAY_MS = 24 * 60 * 60 * 1000;
// 保活周期：随机 3~5 天一次（错峰）
const KEEPALIVE_MIN_MS = 3 * DAY_MS;
const KEEPALIVE_JITTER_MS = 2 * DAY_MS;
// 巡检间隔
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;
// 会话剩余不足 7 天时提前强制保活
const SESSION_THRESHOLD_MS = 7 * DAY_MS;
// 飞书令牌（LARK_SUITE_ACCESS_TOKEN，默认 7 天有效期）剩余不足 1 天时提前强制续签
const LARK_THRESHOLD_MS = 1 * DAY_MS;
// 新号首次保活的错峰窗口：taozi 的 next_due=0 是「立即纳入」，这里给 0~60 min 让新号尽快验证会话
const FIRST_DUE_JITTER_MS = 60 * 60 * 1000;

// ---- 保活限流（已切换纯 HTTPS GET，但仍串行限流+错峰防止突发） ----
// 每轮最多处理 N 个账号（用完就停，剩下的等下一轮 30 min 后再说）
const SWEEP_MAX_PER_ROUND = Math.max(1, Number(process.env.DOUBAO_SWEEP_MAX_PER_ROUND || 20));
// 连续失败 N 次熔断本轮
const SWEEP_MAX_CONSECUTIVE_FAILS = Math.max(1, Number(process.env.DOUBAO_SWEEP_MAX_FAILS || 3));
// 失败退避：失败的号把 nextDueAt 推后，避免下一轮立刻重试
const FAIL_BACKOFF_MS = Math.max(60 * 1000, Number(process.env.DOUBAO_FAIL_BACKOFF_MS || 6 * 60 * 60 * 1000));
// 单号保活硬超时：纯 HTTP 探测一般 <5s，超时设 45s 防止慢连接挂死
const KEEPALIVE_TIMEOUT_MS = Math.max(15 * 1000, Number(process.env.DOUBAO_KEEPALIVE_TIMEOUT_MS || 45 * 1000));

// 保活白名单：只保活豆包验证码直登账号。飞书授权、扫码、CK 导入及未知来源均不参与。
const KEEPALIVE_SMS_METHODS = new Set(['doubao_sms', 'doubao_sms_register']);
function isSmsKeepaliveAccount(acc) {
  return Boolean(acc && KEEPALIVE_SMS_METHODS.has(String(acc.loginMethod || '')));
}

const BIZ_AUTH_CLIENT_ID = 'cli_a872ee858eae100e';
const BIZ_AUTH_PATH = '/passport/user/biz_auth/';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** 生成独立 19 位设备数字 ID；已有 sessionid 时确定性派生，保证多号永不撞同一个硬编码 ID。 */
function genAccountNumericId(seed = '') {
  const s = String(seed || '').trim();
  if (s) {
    const buf = crypto.createHash('sha256').update(`doubao_dev:${s}`).digest();
    const head = (buf[0] % 9) + 1;
    let out = String(head);
    for (let i = 1; i < 19; i += 1) {
      out += String(buf[i] % 10);
    }
    return out;
  }
  let out = String(crypto.randomInt(1, 10));
  for (let i = 1; i < 19; i += 1) out += String(crypto.randomInt(0, 10));
  return out;
}

/** 补齐单账号独立的 device_id / web_id / fp 三元组（禁止 verify_<纯数字> 假格式）。 */
function ensureAccountDeviceTriplet(rawCookies, fallbackSeed = '') {
  if (!rawCookies || typeof rawCookies !== 'object') return { cookies: {}, changed: false };
  const cookies = { ...rawCookies };
  let changed = false;
  if (!cookies.device_id) {
    cookies.device_id = cookies.web_id
      ? String(cookies.web_id)
      : genAccountNumericId(cookies.sessionid || fallbackSeed);
    changed = true;
  } else {
    cookies.device_id = String(cookies.device_id);
  }
  if (!cookies.web_id) {
    cookies.web_id = String(cookies.device_id);
    changed = true;
  } else {
    cookies.web_id = String(cookies.web_id);
  }
  const svid = String(cookies.s_v_web_id || '').trim();
  const curFp = String(cookies.fp || '').trim();
  if (svid) {
    if (curFp !== svid) {
      cookies.fp = svid;
      changed = true;
    }
  } else if (!curFp || /^verify_\d+$/.test(curFp)) {
    cookies.fp = makeValidVerifyFp(cookies.device_id || cookies.sessionid || fallbackSeed);
    changed = true;
  }
  return { cookies, changed };
}

/** ES256 DPoP proof：header 内嵌公钥，payload 携带 htm/htu/iat/jti(/nonce)。 */
class DpopSigner {
  constructor(privKey, pubJwk) {
    this.privKey = privKey;
    this.pubJwk = pubJwk;
  }

  async proof(htu, { nonce } = {}) {
    const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: this.pubJwk };
    const payload = {
      jti: crypto.randomUUID(),
      htm: 'POST',
      htu,
      iat: Math.floor(Date.now() / 1000),
      ...(nonce ? { nonce } : {}),
    };
    const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = await crypto.webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      this.privKey,
      Buffer.from(input, 'utf8'),
    );
    return `${input}.${b64url(sig)}`;
  }
}

class AccountStore {
  /**
   * @param {object} opts
   * @param {string} opts.storeFile doubao_accounts.json 快照路径（仅导出兼容，不再是数据源）
   * @param {string} opts.cookieDir Cookie 落盘目录
   * @param {string} opts.profilesRoot 每账号浏览器 profile 根目录
   * @param {string} [opts.defaultProfileDir] 兼容旧单账号流程的共享 profile
   * @param {import('./db').Db} [opts.db] SQLite 存储层（传入后成为唯一事实源）
   * @param {(line:string)=>void} [opts.logger]
   */
  constructor({ storeFile, cookieDir, profilesRoot, defaultProfileDir, logger = () => {}, db = null, deviceProfileStore = null } = {}) {
    this.storeFile = storeFile;
    this.cookieDir = cookieDir;
    this.profilesRoot = profilesRoot;
    this.defaultProfileDir = defaultProfileDir;
    this.db = db;
    this.deviceProfileStore = deviceProfileStore;
    this.log = logger;
    this.accounts = [];
    this.timer = null;
    this.busy = new Map();
    this.inspector = null;
    this.clusterManager = null;
    this.nurtureService = null;
  }

  setInspector(inspector) {
    this.inspector = inspector;
  }

  setClusterManager(cm) {
    this.clusterManager = cm;
  }

  setNurtureService(ns) {
    this.nurtureService = ns;
  }

  async load() {
    if (this.db) {
      await this.db.repairDoubaoAccIds();
      // 同飞书侧：LIMIT 只防内存异常膨胀，不作为业务上限（原来 1000 会导致静默截断）
      this.accounts = await this.db.listDoubaoAccounts(5000);
      // 快照只「补缺」：先比对内存里的 DB 行，只把缺失/关键字段为空的那几条批量写回，
      // 不再整份快照上传（187 条含 Cookie ≈ 540KB，远程 PG 要走 3~9s）。
      try {
        const raw = await fs.readFile(this.storeFile, 'utf8');
        const parsed = JSON.parse(raw);
        const snapshot = (Array.isArray(parsed.accounts) ? parsed.accounts : [])
          .filter((acc) => acc && (acc.userId || acc.id));
        if (snapshot.length) {
          const byId = new Map(this.accounts.map((a) => [a.accId || a.id, a]));
          const missing = snapshot.filter((acc) => {
            const cur = byId.get(acc.accId || acc.id || (acc.userId ? `db${acc.userId}` : ''));
            if (!cur) return true;
            const dbCookies = cur.cookies ? Object.keys(cur.cookies).length : 0;
            const fpCookies = acc.cookies ? Object.keys(acc.cookies).length : 0;
            return (!cur.userId && acc.userId)
              || (!cur.name && acc.name)
              || (!dbCookies && fpCookies);
          });
          if (missing.length) {
            await this.db.backfillDoubaoAccounts(missing.map((acc) => this.#toDbRow(acc)));
            // 真有补写才重查一次（合并 DB 已有的值，避免内存被旧快照覆盖）
            this.accounts = await this.db.listDoubaoAccounts(5000);
          }
        }
      } catch {
        /* 没有快照文件则跳过 */
      }
      await this.#writeSnapshot(); // 回填后立即重写快照，保证两边一致
      // 为历史缺指纹账号补齐独立 device_id / web_id / fp（禁止运行时落回全局共享默认常量）
      const repairedTriplets = [];
      for (const acc of this.accounts) {
        if (!acc || !acc.cookies || !acc.cookies.sessionid) continue;
        const { cookies: patched, changed } = ensureAccountDeviceTriplet(acc.cookies, acc.userId || acc.id || acc.phone);
        if (changed) {
          acc.cookies = patched;
          repairedTriplets.push(acc);
        }
      }
      if (repairedTriplets.length) {
        await this.db.saveDoubaoAccounts(repairedTriplets.map((acc) => this.#toDbRow(acc))).catch(() => {});
        await this.#writeSnapshot().catch(() => {});
      }
      return this.accounts;
    }
    // 无 db 时退回纯 JSON 模式（脚本/单测场景）
    try {
      const raw = await fs.readFile(this.storeFile, 'utf8');
      const parsed = JSON.parse(raw);
      this.accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
    } catch {
      this.accounts = [];
    }
    return this.accounts;
  }

  /** DB 行 → 账号对象（persist 用）。 */
  #toDbRow(acc) {
    return {
      accId: acc.accId || acc.id || '',
      id: acc.id || acc.accId || '',
      userId: acc.userId || '',
      name: acc.name || '',
      secUid: acc.secUid || '',
      avatar: acc.avatar || '',
      mobile: acc.mobile || '',
      cookieFile: acc.cookieFile || '',
      cookies: acc.cookies || {},
      cookieCount: acc.cookies ? Object.keys(acc.cookies).length : 0,
      dpopPriv: acc.dpopPriv || '',
      dpopPub: acc.dpopPub || null,
      lark: acc.lark || null,
      lastKeepAliveAt: acc.lastKeepAliveAt || 0,
      nextDueAt: acc.nextDueAt || 0,
      invalid: Boolean(acc.invalid),
      disabled: Boolean(acc.disabled),
      lastError: acc.lastError || '',
      profileDir: acc.profileDir || '',
      com: acc.com || '',
      phone: acc.phone || '',
      source: acc.source || '',
      boundNodeId: acc.boundNodeId || '',
      boundNodeName: acc.boundNodeName || '',
      boundAt: acc.boundAt || 0,
      loginMethod: acc.loginMethod || '',
      watermarkStatus: acc.watermarkStatus || '',
      watermarkAt: acc.watermarkAt || 0,
      genConfirmStatus: acc.genConfirmStatus || '',
      genConfirmAt: acc.genConfirmAt || 0,
      createdAt: acc.createdAt,
    };
  }

  /** 全量落库 + 重写 JSON 快照（导出兼容）。DB 是唯一事实源，快照仅供外部脚本读取。 */
  async save() {
    // 一次往返批量 upsert；原实现逐号 saveDoubaoAccount（187 号 ≈ 400 次往返 ≈ 25s）
    if (this.db) await this.db.saveDoubaoAccounts(this.accounts.map((acc) => this.#toDbRow(acc)));
    await this.#writeSnapshot();
  }

  /**
   * 只落库单个账号（保活/AI 设置等高频单号路径）。
   * 全量 save() 是 O(n) 条 UPDATE，巡检每号都调会放大成 O(n²)；
   * 快照仍整体重写，保证外部脚本读到的 doubao_accounts.json 与服务一致。
   */
  async saveOne(acc) {
    if (!acc) return;
    if (this.db) await this.db.saveDoubaoAccount(this.#toDbRow(acc));
    await this.#writeSnapshot();
  }

  async setDisabled({ ids = [], all = false, disabled = true } = {}) {
    const flag = Boolean(disabled);
    const idSet = new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean));
    let affected = 0;
    for (const acc of this.accounts) {
      if (!acc) continue;
      if (all || idSet.has(String(acc.id)) || idSet.has(String(acc.accId || ''))) {
        acc.disabled = flag;
        affected += 1;
      }
    }
    if (this.db) {
      const dbUpdated = await this.db.setDoubaoAccountsDisabled({
        ids: [...idSet],
        all: Boolean(all),
        disabled: flag,
      });
      if (dbUpdated > 0) affected = dbUpdated;
    }
    await this.#writeSnapshot().catch(() => {});
    this.log(`[账号] 已${flag ? '停用' : '启用'} ${affected} 个账号`);
    return { affected, disabled: flag };
  }

  /**
   * 标记账号会话失效（单一入口，所有「发现号已经废了」的路径都走这里）。
   *
   * 为什么必须落库：invalid 是调度侧的硬性过滤条件 ——
   *   - 视频调度 `#filterCandidates` 只保留 `!a.invalid`；
   *   - 保活巡检按 `!acc.invalid` 挑选到期账号；
   *   - 代扫接口直接拒绝 invalid 账号。
   * 只在内存里改、不落库的话，服务重启后失效号会重新变成「有效」继续被调度。
   *
   * @param {object|string} idOrAcc 账号对象 / 账号 id / userId / name
   * @param {string} reason 失效原因（写入 lastError，页面 tooltip 展示）
   * @returns {Promise<object|null>} 被标记的账号；找不到返回 null
   */
  async markInvalid(idOrAcc, reason = '登录态已失效') {
    const key = String(
      (idOrAcc && (idOrAcc.id || idOrAcc.accId)) || idOrAcc || '',
    ).trim();
    if (!key) return null;
    const acc = this.accounts.find(
      (a) => a && (a.id === key || a.userId === key || a.name === key),
    );
    if (!acc) return null;
    const changed = !acc.invalid || acc.lastError !== String(reason || '');
    acc.invalid = true;
    acc.lastError = String(reason || '登录态已失效').slice(0, 300);
    // 已失效的号没有保活价值：清掉到期时间，避免巡检再排它（巡检本身也按 !invalid 过滤）。
    acc.nextDueAt = 0;
    if (changed) await this.saveOne(acc);
    return acc;
  }

  async #writeSnapshot() {
    await fs.mkdir(path.dirname(this.storeFile), { recursive: true });
    await fs.writeFile(
      this.storeFile,
      `${JSON.stringify({ accounts: this.accounts }, null, 2)}\n`,
      'utf8',
    );
  }

  async init(defaultCookieFile) {
    await this.load();
    // 兼容旧流程：库为空且默认 Cookie 文件已有登录态时，导入为默认账号
    if (!this.accounts.length && defaultCookieFile) {
      try {
        const cookies = JSON.parse(await fs.readFile(defaultCookieFile, 'utf8'));
        if (cookies && cookies.sessionid) {
          this.accounts.push(this.#blank({
            id: 'default',
            name: '默认账号',
            cookieFile: path.basename(defaultCookieFile),
            cookies,
            profileDir: this.defaultProfileDir,
          }));
          await this.save();
          this.log('[账号] 已导入默认 Cookie 为默认账号');
        }
      } catch {
        /* 没有默认 Cookie 则跳过 */
      }
    }
    // 批量任务期间重启时用 DOUBAO_KEEPALIVE_PAUSED=1 启动，避免巡检一上来就抢浏览器名额
    if (process.env.DOUBAO_KEEPALIVE_PAUSED === '1') {
      this.log('[账号] DOUBAO_KEEPALIVE_PAUSED=1，巡检不自动启动（可 POST /api/keepalive/resume 恢复）');
    } else {
      this.start();
    }
  }

  #blank(extra = {}) {
    const id = extra.id ? String(extra.id) : crypto.randomUUID().slice(0, 8);
    return {
      id,
      accId: id,
      name: '',
      userId: '',
      secUid: '',
      mobile: '',
      avatar: '',
      cookieFile: 'doubao_cookies.json',
      cookies: {},
      dpopPriv: '',
      dpopPub: null,
      lark: null,
      lastKeepAliveAt: 0,
      nextDueAt: Date.now() + Math.floor(Math.random() * FIRST_DUE_JITTER_MS),
      invalid: false,
      disabled: false,
      lastError: '',
      createdAt: Date.now(),
      profileDir: '',
      com: '',
      phone: '',
      source: '',
      // 登录方式：创建时一次性写入（doubao_sms / feishu_auto_doubao / feishu_qr / doubao_qr / unknown）
      loginMethod: '',
      watermarkStatus: '', // '' 未设置 | done 已完成 | failed 失败 | expired 登录过期
      watermarkAt: 0,
      genConfirmStatus: '', // 内容生成确认（素材合规承诺）：'' 未确认 | done | failed | expired
      genConfirmAt: 0,
      ...extra,
    };
  }

  #profileOf(acc) {
    return acc.profileDir || path.join(this.profilesRoot, acc.id);
  }

  #cookieFilePath(acc) {
    return path.join(this.cookieDir, path.basename(acc.cookieFile || 'doubao_cookies.json'));
  }

  /** 硬拦截：严格绑定模式下，非本机绑定账号绝不允许从本机 IP 发起任何豆包请求。 */
  #assertOwnedBySelf(acc, actionLabel = '操作') {
    if (acc && acc.disabled) {
      throw new LoginError(`账号「${acc.name || acc.id}」已手动停用，禁止执行${actionLabel}`, 'ACCOUNT_DISABLED');
    }
    if (this.clusterManager && acc && !this.clusterManager.isAccountOwnedBySelf(acc)) {
      const target = acc.boundNodeName || acc.boundNodeId || '其他节点';
      throw new LoginError(
        `账号「${acc.name || acc.id}」已绑定至节点「${target}」，禁止本机直连执行${actionLabel}（请由绑定节点发起）`,
        'WRONG_NODE',
      );
    }
  }

  async #runSerial(label, fn) {
    if (this.clusterManager && typeof this.clusterManager.runNonGenSerial === 'function') {
      return this.clusterManager.runNonGenSerial(label, fn);
    }
    return fn();
  }

  /**
   * 对单个账号应用"源头去水印 + 合规承诺"设置（3 个写接口）。
   * 结果状态：done 成功 | failed 失败 | expired 登录过期；写回内存与 DB。
   */
  async setupWatermark(id, { check = false } = {}) {
    return this.#runSerial('watermark', async () => {
    const acc = this.accounts.find((a) => a.id === String(id));
    if (!acc) throw new LoginError('账号不存在', 'NOT_FOUND');
    this.#assertOwnedBySelf(acc, '去水印设置');
    if (!acc.cookies || !acc.cookies.sessionid) {
      const status = 'failed';
      acc.watermarkStatus = status;
      acc.watermarkAt = Date.now();
      if (this.db) await this.db.setWatermarkStatus(acc.id, status, acc.watermarkAt);
      return { id: acc.id, ok: false, status, error: '缺少 sessionid' };
    }
    let result;
    if (check) {
      const st = await checkStatus(acc.cookies, { log: this.log });
      result = st.done
        ? { ok: true, status: 'done', detail: st }
        : { ok: false, status: st.expired ? 'expired' : 'failed', error: st.error || '尚未设置完成', detail: st };
    } else {
      const applied = await applySetup(acc.cookies, { log: this.log });
      result = {
        ok: applied.ok,
        status: applied.ok ? 'done' : (applied.expired ? 'expired' : 'failed'),
        error: applied.error,
        detail: applied,
      };
    }
    acc.watermarkStatus = result.status;
    acc.watermarkAt = Date.now();
    if (this.db) {
      await this.db.setWatermarkStatus(acc.id, result.status, acc.watermarkAt);
      // 同步可能被 Set-Cookie 刷新的 msToken / ttwid
      await this.db.saveDoubaoAccount(this.#toDbRow(acc)).catch(() => {});
    }
    // 会话过期就顺带标记失效（与预检 / 生成鉴权失败同一口径）：
    // 去水印接口返回过期说明号已经不能用了，继续留在候选池只会白耗换号次数。
    if (result.status === 'expired') {
      await this.markInvalid(acc, '去水印设置返回会话过期').catch((e) =>
        this.log(`[去水印] 标记账号失效失败：${e.message}`),
      );
    }
    this.log(`[去水印] 账号 ${acc.name || acc.id} ${result.ok ? '设置完成' : `设置失败(${result.status})：${result.error || ''}`}`);
    return { id: acc.id, ...result };
    });
  }

  /** 登录后自动设置（非阻塞、仅本机绑定号执行、新号带冷启动错峰延迟防同 IP 并发突发）。 */
  autoSetupWatermark(acc, { delayMs = 0 } = {}) {
    if (!acc || acc.disabled) return;
    if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) {
      this.log(`[去水印] 账号 ${acc.name || acc.id} 归属远端节点「${acc.boundNodeName || acc.boundNodeId}」，本机跳过直连设置`);
      return;
    }
    const run = () => this.setupWatermark(acc.id).catch((err) => this.log(`[去水印] 自动设置异常：${err.message}`));
    if (delayMs > 0) {
      const t = setTimeout(run, delayMs);
      if (typeof t.unref === 'function') t.unref();
    } else {
      Promise.resolve().then(run);
    }
  }

  /** 登录入池后自动检测号型（原生/飞书）、会员状态与特惠价（非阻塞、仅本机绑定号执行、新号错峰）。 */
  autoInspect(acc, { delayMs = 0 } = {}) {
    if (!this.inspector || !acc || acc.disabled || !acc.cookies?.sessionid) return;
    if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) {
      this.log(`[账号画像] 账号 ${acc.name || acc.id} 归属远端节点「${acc.boundNodeName || acc.boundNodeId}」，本机跳过直连检测`);
      return;
    }
    const run = () => this.inspector.inspectAccount(acc)
      .then((p) => {
        if (p) {
          this.log(`[账号画像] 入池自动检测 ${acc.name || acc.id}：${p.accountKind} | ${p.discountLabel}`);
        }
      })
      .catch((err) => this.log(`[账号画像] 入池自动检测异常：${err.message}`));
    if (delayMs > 0) {
      const t = setTimeout(run, delayMs);
      if (typeof t.unref === 'function') t.unref();
    } else {
      Promise.resolve().then(run);
    }
  }

  /**
   * 视频生成前置检查（2026-12-03）：确保账号已「确认内容生成」和「去水印」。
   * 先读后写：checkStatus 未全达成时 applySetup 自动补齐（写接口 3 步），
   * 两个参数状态分别入库：
   *   - watermarkStatus    无水印开关(privacy object 150) + 去水印确认(config_type 1)
   *   - genConfirmStatus   内容生成确认（素材合规承诺 portrait_auth，config_type 2）
   * 返回 { ok, watermarkStatus, genConfirmStatus, expired }；ok=false 时调用方应跳过该账号。
   */
  async preflightVideo(id) {
    const acc = this.accounts.find((a) => a.id === String(id));
    if (!acc) throw new LoginError('账号不存在', 'NOT_FOUND');
    this.#assertOwnedBySelf(acc, '视频生成前置检查');
    const now = Date.now();
    const cookiesSnap = JSON.stringify(acc.cookies || {});
    const persist = async () => {
      if (!this.db) return;
      if (acc.watermarkStatus) {
        await this.db.setWatermarkStatus(acc.id, acc.watermarkStatus, acc.watermarkAt || now).catch(() => {});
      }
      if (acc.genConfirmStatus) {
        await this.db.setGenConfirmStatus(acc.id, acc.genConfirmStatus, acc.genConfirmAt || now).catch(() => {});
      }
      if (JSON.stringify(acc.cookies || {}) !== cookiesSnap) {
        await this.db.saveDoubaoAccount(this.#toDbRow(acc)).catch(() => {});
      }
    };
    if (!acc.cookies || !acc.cookies.sessionid) {
      acc.watermarkStatus = 'failed';
      acc.genConfirmStatus = 'failed';
      acc.watermarkAt = now;
      acc.genConfirmAt = now;
      await persist();
      return { ok: false, watermarkStatus: 'failed', genConfirmStatus: 'failed', error: '缺少 sessionid' };
    }
    // 已确认完成去水印与内容生成确认的健康号直接短路跳过，避免 8 并发视频前同时齐射直连预检请求
    if (acc.watermarkStatus === 'done' && acc.genConfirmStatus === 'done') {
      return { ok: true, watermarkStatus: 'done', genConfirmStatus: 'done', expired: false, cached: true };
    }
    if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
      await this.clusterManager.paceOutboundRequest(1200);
    }
    const st = await checkStatus(acc.cookies, { log: this.log });
    if (st.expired) {
      acc.watermarkStatus = 'expired';
      acc.genConfirmStatus = 'expired';
      acc.watermarkAt = now;
      acc.genConfirmAt = now;
      await persist();
      return { ok: false, expired: true, watermarkStatus: 'expired', genConfirmStatus: 'expired' };
    }
    if (!st.done) {
      const applied = await applySetup(acc.cookies, { log: this.log });
      if (applied.ok) {
        acc.watermarkStatus = 'done';
        acc.genConfirmStatus = 'done';
      } else if (applied.expired) {
        acc.watermarkStatus = 'expired';
        acc.genConfirmStatus = 'expired';
      } else {
        // 单项失败时保留已达成的状态
        if (st.noWatermark && st.option) acc.watermarkStatus = acc.watermarkStatus === 'done' ? 'done' : 'failed';
        else acc.watermarkStatus = 'failed';
        if (st.portrait) acc.genConfirmStatus = acc.genConfirmStatus === 'done' ? 'done' : 'failed';
        else acc.genConfirmStatus = 'failed';
      }
    } else {
      // 已全部达成：按检测值回填（首次给没有状态记录的账号补 done）
      acc.watermarkStatus = (st.noWatermark && st.option) ? 'done' : (acc.watermarkStatus || 'done');
      acc.genConfirmStatus = st.portrait ? 'done' : (acc.genConfirmStatus || 'done');
      if (!acc.watermarkAt) acc.watermarkAt = now;
      if (!acc.genConfirmAt) acc.genConfirmAt = now;
    }
    await persist();
    // 预检发现会话过期 ≠ 只是这次预检没通过：号已经死了，继续留在候选池里
    // 只会让每个视频任务白吃一次换号名额（历史故障里就是这么白耗的）。
    // 打上 invalid 后：调度过滤、保活巡检、代扫全部跳过，页面显示「已失效」。
    if (acc.watermarkStatus === 'expired' || acc.genConfirmStatus === 'expired') {
      await this.markInvalid(
        acc,
        '预检返回会话过期（去水印 / 内容生成确认不可用）',
      ).catch((e) => this.log(`[预检] 标记账号失效失败：${e.message}`));
    }
    const ok = acc.watermarkStatus === 'done' && acc.genConfirmStatus === 'done';
    this.log(`[预检] 账号 ${acc.name || acc.id} 去水印=${acc.watermarkStatus || '未设置'} 内容生成确认=${acc.genConfirmStatus || '未设置'}${ok ? ' ✓' : '（需处理）'}`);
    return {
      ok,
      watermarkStatus: acc.watermarkStatus,
      genConfirmStatus: acc.genConfirmStatus,
      expired: acc.watermarkStatus === 'expired' || acc.genConfirmStatus === 'expired',
      detail: st,
    };
  }

  /**
   * 采集/复签设备验证 cookie（s_v_web_id，verify_xxx 格式）。
   * 🔑 豆包 /chat/completion 网关校验 URL 参数 fp 与 cookie s_v_web_id 一致；
   * 若账号触发 710022004 风控或长期运行出现凭证降权，可传 { force: true } 强制复签：
   * 保留登录态（sessionid），清除旧 s_v_web_id/fp/msToken，用原硬件画像重新访问豆包首页，
   * 让 sec-sdk 签发整套全新共生 s_v_web_id + ttwid + odin_tt + msToken。
   */
  async harvestDeviceVerify(id, { force = false, reason = '' } = {}) {
    return this.#runSerial('harvest_svid', async () => {
    const acc = this.accounts.find((a) => a.id === String(id));
    if (!acc) throw new LoginError('账号不存在', 'NOT_FOUND');
    this.#assertOwnedBySelf(acc, '设备指纹(s_v_web_id)采集');
    if (!force && acc.cookies && acc.cookies.s_v_web_id) {
      return { ok: true, svid: acc.cookies.s_v_web_id, skipped: true };
    }
    const oldSvid = String(acc.cookies?.s_v_web_id || '');
    const seedCookies = { ...(acc.cookies || {}) };
    if (force) {
      delete seedCookies.s_v_web_id;
      delete seedCookies.fp;
      delete seedCookies.msToken;
    }
    const { getSharedTransport, closeSharedTransport } = require('./browser-transport');
    const profileDir = this.#profileOf(acc);
    // 尽量沿用登录期按手机号归档的硬件画像，避免直连补采时切换成另一套屏幕/CPU 指纹
    if (acc.phone && this.deviceProfileStore) {
      await this.deviceProfileStore.ensurePhoneLocal(acc.phone).catch(() => {});
    }
    const fpFile = acc.phone ? fingerprintFileFor(deviceFileForPhone(acc.phone)) : '';
    // 浏览器启动受批量任务/代理波动影响较大，整段重试并强制换新实例（重开浏览器才会换代理）
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await closeSharedTransport(profileDir).catch(() => {});
      const t = getSharedTransport({
        profileDir,
        fpFile,
        // 实测：走代理池时 sec-sdk 不签发 s_v_web_id，直连 3 秒即签发 → 采集必须直连
        proxy: process.env.HARVEST_PROXY !== undefined ? process.env.HARVEST_PROXY : '',
        logger: (l) => this.log(l),
      });
      try {
        if (force && typeof t.clearCookies === 'function') {
          await t.clearCookies();
        }
        await t.setCookiesForDomain(seedCookies, '.doubao.com');
        await t.navigateAny('https://www.doubao.com/', 20000);
        let svid = '';
        let freshCookies = {};
        for (let i = 0; i < 8 && !svid; i += 1) {
          await new Promise((r) => setTimeout(r, 2000));
          const ck = await t.cookies();
          freshCookies = ck || {};
          const cand = freshCookies.s_v_web_id || '';
          if (cand && (!force || !oldSvid || cand !== oldSvid)) {
            svid = cand;
          }
        }
        if (!svid) {
          lastErr = new Error('未能采集到 s_v_web_id（sec-sdk 未签发）');
          this.log(`[账号] ${acc.name || acc.id} 第 ${attempt} 次采集未拿到 s_v_web_id`);
          continue;
        }
        // s_v_web_id / ttwid / odin_tt / sid_guard 是同一签发批次的共生 token，
        // 只写回 svid 会让新 svid 与旧 ttwid 不匹配 → 710022004。
        // 因此把浏览器刷新后的整套 cookie 合并写回（浏览器值优先，原账号独有字段保留）。
        const merged = { ...(acc.cookies || {}), ...freshCookies };
        merged.s_v_web_id = svid;
        // 真实 s_v_web_id 必须同步覆盖掉历史占位 fp（如 verify_<纯数字>）
        merged.fp = svid;
        // sessionid 是登录凭据，绝不能被浏览器空值覆盖
        if (!merged.sessionid && acc.cookies && acc.cookies.sessionid) {
          merged.sessionid = acc.cookies.sessionid;
        }
        if (!merged.sessionid_ss && acc.cookies && acc.cookies.sessionid_ss) {
          merged.sessionid_ss = acc.cookies.sessionid_ss;
        }
        acc.cookies = merged;
        acc.cookieCount = Object.keys(acc.cookies).length;
        // 同步刷新本地 Cookie 文件，确保下一次养号/生视频立即读到新签发的 s_v_web_id 共生批次
        await fs.mkdir(this.cookieDir, { recursive: true }).catch(() => {});
        await fs.writeFile(this.#cookieFilePath(acc), `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8').catch(() => {});
        await this.saveOne(acc);
        const tag = force
          ? `已完成设备验证复签（${reason || 'force'}，${oldSvid ? `旧 ${oldSvid.slice(-6)} → ` : ''}新 ${svid.slice(-8)}，共 ${acc.cookieCount} 项）`
          : `已采集设备验证并同步整套 cookie（svid 尾号 ${svid.slice(-8)}，共 ${acc.cookieCount} 项）`;
        this.log(`[账号] ${acc.name || acc.id} ${tag}`);
        return { ok: true, svid, cookieCount: acc.cookieCount, forced: Boolean(force) };
      } catch (err) {
        lastErr = err;
        this.log(`[账号] ${acc.name || acc.id} 第 ${attempt} 次采集失败：${err.message}`);
      } finally {
        // 无论采集成功或失败，均释放浏览器并延时重试清理临时 Chrome Profile，避免 Windows EBUSY 句柄泄漏导致 C 盘爆盘
        await closeSharedTransport(profileDir).catch(() => {});
        if (profileDir && this.profilesRoot && profileDir.startsWith(this.profilesRoot) && profileDir !== this.defaultProfileDir) {
          await new Promise((r) => setTimeout(r, 900));
          await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 }).catch(() => {});
        }
      }
    }
    throw lastErr || new Error('s_v_web_id 采集失败');
    });
  }

  /** 批量采集缺失 s_v_web_id 的账号（仅处理本机绑定号，逐个开浏览器串行防挤占）。 */
  async harvestDeviceVerifyAll({ limit = 10 } = {}) {
    const targets = this.accounts
      .filter((a) => !a.invalid && !a.disabled
        && a.cookies && a.cookies.sessionid && !a.cookies.s_v_web_id
        && (!this.clusterManager || this.clusterManager.isAccountOwnedBySelf(a)))
      .slice(0, limit);
    const results = [];
    for (const a of targets) {
      try {
        results.push({ id: a.id, name: a.name, ...(await this.harvestDeviceVerify(a.id)) });
      } catch (err) {
        results.push({ id: a.id, name: a.name, ok: false, error: err.message });
      }
    }
    return {
      total: targets.length,
      ok: results.filter((r) => r.ok).length,
      results,
    };
  }

  /** 批量补设：对所有未完成的账号应用设置，严格串行防风控（仅处理本机绑定号，且跳过入池不足 30 秒的新号以保持冷启动错峰）。 */
  async setupWatermarkAll({ onlyPending = true, minAgeMs = 0 } = {}) {
    return this.#runSerial('watermark_all', async () => {
    const now = Date.now();
    // 已失效的号与非本机绑定的号不再本地直接发包（保证单号单 IP）
    const targets = this.accounts.filter(
      (a) => !a.invalid && !a.disabled
        && (!onlyPending || a.watermarkStatus !== 'done')
        && (!minAgeMs || !a.createdAt || (now - Number(a.createdAt)) >= minAgeMs)
        && (!this.clusterManager || this.clusterManager.isAccountOwnedBySelf(a)),
    );
    const results = [];
    for (let i = 0; i < targets.length; i += 1) {
      if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
        await this.clusterManager.paceOutboundRequest(1200);
      }
      const r = await this.setupWatermark(targets[i].id).catch((err) => ({ id: targets[i].id, ok: false, status: 'failed', error: err.message }));
      results.push(r);
      if (i < targets.length - 1) await new Promise((res) => setTimeout(res, 3500 + Math.floor(Math.random() * 4500)));
    }
    return {
      total: targets.length,
      done: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
    });
  }

  /** 登录成功后自动注册 / 更新账号（按 userId 幂等）。meta 可携带 com/phone/source。 */
  async upsertFromLogin(user, cookies, cookieFileName, meta = {}) {
    const userId = String(user.userId || user.user_id || '');
    const normPhone = String(meta.phone || '').replace(/\D/g, '').slice(-11);
    // 批量接码重复命中同一豆包账号（按官方 userId 优先，其次按手机号）→ 覆盖 CK/session/昵称，
    // 保留原 acc.id 与 dl_video_quota_ledger 今日已用配额不变！
    let acc = this.accounts.find((a) => (userId && a.userId === userId) || (normPhone && a.phone === normPhone && (!a.userId || !userId)));
    const isBrandNew = !acc;
    // 集群准入与单机账号上限硬拦截：未启用节点或已达上限一律拒绝新增/绑定账号
    let bindInfo = null;
    if (this.clusterManager) {
      const targetNodeId = String(meta.targetNodeId || '').trim() || this.clusterManager.nodeId;
      bindInfo = await this.clusterManager.assertCanBindAccount(targetNodeId, {
        existingAccId: acc?.id || '',
      });
    }
    if (!acc) {
      const { cookies: safeCookies } = ensureAccountDeviceTriplet(cookies || {}, userId || normPhone);
      acc = this.#blank({
        name: user.name || '',
        userId,
        secUid: user.secUid || '',
        mobile: user.mobile || '',
        avatar: user.avatar || '',
        cookieFile: cookieFileName || acc?.cookieFile || 'doubao_cookies.json',
        cookies: safeCookies,
        // 登录方式只在账号首次创建时定下；后续保活/重授权传空值也不覆盖
        loginMethod: meta.loginMethod || '',
        nextDueAt: Date.now() + Math.floor(Math.random() * FIRST_DUE_JITTER_MS),
      });
      this.accounts.push(acc);
    } else {
      const { cookies: safeCookies } = ensureAccountDeviceTriplet(cookies || acc.cookies || {}, userId || acc.id || normPhone);
      acc.name = user.name || acc.name;
      acc.secUid = user.secUid || acc.secUid;
      acc.mobile = user.mobile || acc.mobile;
      acc.avatar = user.avatar || acc.avatar || '';
      acc.cookies = safeCookies;
      acc.cookieFile = cookieFileName || acc.cookieFile;
      acc.invalid = false;
      acc.lastError = '';
      // 会话已换新：之前由「过期」推导出的去水印/合规承诺状态一律作废，
      // 否则页面会一边显示会话有效、一边显示「需重新登录」，互相打架。
      // 真实状态交给 autoSetupWatermark 重新检测后回填。
      if (acc.watermarkStatus === 'expired') acc.watermarkStatus = '';
      if (acc.genConfirmStatus === 'expired') acc.genConfirmStatus = '';
      acc.nextDueAt = Date.now() + KEEPALIVE_MIN_MS + Math.floor(Math.random() * KEEPALIVE_JITTER_MS);
    }
    acc.com = meta.com || acc.com || '';
    acc.phone = meta.phone || acc.phone || '';
    acc.source = meta.source || acc.source || '';
    // 存量账号补写登录方式；已有值一律保留（一次登记，终身不变）
    if (!acc.loginMethod && meta.loginMethod) acc.loginMethod = meta.loginMethod;
    // 写一遍账号自己的 Cookie 文件，保证保活流程有落盘可读
    await fs.mkdir(this.cookieDir, { recursive: true });
    await fs.writeFile(this.#cookieFilePath(acc), `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8');
    if (bindInfo) {
      acc.boundNodeId = bindInfo.nodeId;
      acc.boundNodeName = bindInfo.nodeName;
      acc.boundAt = Date.now();
      acc.homeNodeId = bindInfo.nodeId;
      acc.homeNodeName = bindInfo.nodeName;
      acc.failoverActive = false;
    }
    // 仅增量保存当前账号，严禁全量 save() 覆盖其他节点在 PG 中刚更新的 sessionid / s_v_web_id
    await this.saveOne(acc);
    if (bindInfo && this.db) {
      await this.db.setDoubaoAccountNode(acc.id, bindInfo.nodeId, bindInfo.nodeName, { isFailover: false }).catch(() => {});
    }
    this.log(`[账号] 已登记账号：${acc.name || acc.id}（${this.accounts.length} 个${bindInfo ? `，绑定节点 ${bindInfo.nodeName}` : ''}）`);
    // 登录成功后自动设置"源头去水印 + 合规承诺"与号型巡检：
    // 严格遵守“账号绑定到哪台机器，所有请求就由哪台机器发起”：
    //   - 归属本机：新号加入随机冷启动错峰（去水印 15~60s、画像检测 60~180s），避免批量接码瞬间同 IP 齐射触发风控；
    //   - 归属远端节点：本机绝不代发，交由目标绑定节点的定时任务/远程指令从目标机 IP 执行。
    const ownedBySelf = !this.clusterManager || this.clusterManager.isAccountOwnedBySelf(acc);
    if (ownedBySelf) {
      const wmDelay = isBrandNew ? (15_000 + Math.floor(Math.random() * 45_000)) : 0;
      const inspDelay = isBrandNew ? (60_000 + Math.floor(Math.random() * 120_000)) : 0;
      if (!meta.skipWatermark) this.autoSetupWatermark(acc, { delayMs: wmDelay });
      this.autoInspect(acc, { delayMs: inspDelay });
    } else {
      this.log(`[账号] ${acc.name || acc.id} 已绑定至远端节点「${acc.boundNodeName || acc.boundNodeId}」，本机跳过入池直连去水印/巡检（交由绑定节点 IP 执行）`);
    }
    // 仅新注册/新入池账号：启动 2 小时冷启动冷却期（仅写 PG 计划，实际养号对话由绑定节点自行执行）
    if (isBrandNew && this.nurtureService) {
      this.nurtureService.scheduleWarmupForNewAccount(acc).catch(() => {});
    }
    return acc.id;
  }

  async remove(id) {
    const before = this.accounts.length;
    this.accounts = this.accounts.filter((a) => a.id !== String(id));
    const removed = this.accounts.length < before;
    if (removed && this.db) await this.db.deleteDoubaoAccount(String(id));
    // 仅无 PG 时回写本地文件；有 PG 时绝不调用全量 save() 覆盖他机数据
    if (!this.db) await this.save();
    return removed;
  }

  /**
   * 导入 Cookie（Cookie 串 / 逐行 / JSON 对象），与桌面版「导入账号」一致：
   * 无 sessionid 跳过；同 sessionid 合并更新；uid/name 留待首次保活时回填。
   */
  async importCookies(cookies, { name = '导入账号', cookieFile = '', phone = '', com = '', loginMethod = '', profileDir = '', deferSave = false } = {}) {
    if (!cookies || typeof cookies !== 'object' || !cookies.sessionid) {
      throw new LoginError('Cookie 缺少 sessionid，已跳过', 'NO_SESSION');
    }
    const { cookies: safeCookies } = ensureAccountDeviceTriplet(cookies, phone || name);
    const existing = this.accounts.find((a) => a.cookies && a.cookies.sessionid === safeCookies.sessionid);
    if (existing) {
      Object.assign(existing, { cookies: safeCookies, invalid: false, lastError: '' });
      if (cookieFile && !existing.cookieFile) existing.cookieFile = cookieFile;
      if (!deferSave) await this.saveOne(existing);
      this.log(`[导入] 已合并已有账号「${existing.name || existing.id}」`);
      return { id: existing.id, merged: true };
    }
    const acc = this.#blank({
      name,
      cookies: safeCookies,
      cookieFile: cookieFile || `doubao_import_${Date.now()}.json`,
      source: 'import',
      phone: phone || '',
      com: com || '',
      loginMethod: loginMethod || 'ck_import',
      profileDir: profileDir || '',
    });
    this.accounts.push(acc);
    if (!deferSave) await this.saveOne(acc);
    this.log(`[导入] 新增账号「${name}」（sessionid 尾号 ${String(cookies.sessionid).slice(-8)}）`);
    return { id: acc.id, merged: false, account: acc };
  }

  /** 导出为标准单行 Cookie 串（与桌面版「批量导出」一致，一行一个账号）。 */
  exportLines() {
    return this.accounts.map((acc) => {
      const pairs = Object.entries(acc.cookies || {}).map(([k, v]) => `${k}=${v}`);
      return pairs.join('; ');
    });
  }

  /** 概览（不发网络请求）。 */
  list() {
    return this.accounts.map((acc) => this.#enrich(acc));
  }

  #enrich(acc) {
    const guard = parseSidGuard(acc.cookies && acc.cookies.sid_guard);
    const now = Date.now();
    const sessionExpiresAt = guard ? guard.expiresAt : null;
    const remainingMs = sessionExpiresAt ? sessionExpiresAt - now : null;
    // 账号体系判定：multi_sids 携带两个及以上会话（豆包+飞书）或已有飞书令牌 → 飞书打通账号
    const multiSids = String((acc.cookies && acc.cookies.multi_sids) || '');
    const sidCount = multiSids ? multiSids.split('|').filter(Boolean).length : 0;
    const isLarkLinked = sidCount >= 2 || Boolean(acc.lark && acc.lark.larkUid);
    const prof = this.inspector ? this.inspector.getProfile(acc.id) : null;
    // 优先采用官方 /passport/account/info/v2/ data.mobile 实测结果：有脱敏手机号=原生豆包号，null=飞书号
    const accountKind = (prof && (prof.accountKind === 'doubao' || prof.accountKind === 'lark'))
      ? prof.accountKind
      : (isLarkLinked ? 'lark' : 'doubao');
    return {
      id: acc.id,
      name: acc.name || '未命名账号',
      userId: acc.userId,
      userIdTail: acc.userId ? String(acc.userId).slice(-6) : '',
      secUid: acc.secUid,
      mobile: prof?.doubaoMobile || acc.mobile,
      doubaoMobile: prof?.doubaoMobile || '',
      cookieFile: acc.cookieFile,
      cookieCount: acc.cookies ? Object.keys(acc.cookies).length : 0,
      sessionIdTail: acc.cookies && acc.cookies.sessionid ? String(acc.cookies.sessionid).slice(-8) : '',
      sessionExpiresAt: sessionExpiresAt ? new Date(sessionExpiresAt).toISOString() : null,
      sessionRemainingDays: remainingMs === null ? null : Math.max(0, Math.round((remainingMs / DAY_MS) * 10) / 10),
      sessionValid: remainingMs === null ? !acc.invalid : remainingMs > 0,
      invalid: Boolean(acc.invalid),
      disabled: Boolean(acc.disabled),
      lastError: acc.lastError || '',
      accountType: accountKind,
      accountKind,
      sidCount,
      subscription: prof ? {
        isVip: Boolean(prof.isVip),
        canSeedance25: Boolean(prof.canSeedance25),
        tierName: prof.tierName || '免费体验',
        skuKey: prof.skuKey || '',
        expiresAt: prof.expiresAt || 0,
        expiresAtText: prof.expiresAtText || '',
        vipDaysLeft: prof.vipDaysLeft ?? null,
        vipRemainingMs: prof.vipRemainingMs || 0,
        vipRemainingText: prof.vipRemainingText || '',
        vipExpiringSoon: Boolean(prof.vipExpiringSoon),
        vipExpired: Boolean(prof.vipExpired),
        pool: prof.pool || 'seedance_2.0_fast',
        stdMonthlyYuan: prof.stdMonthlyYuan || 68,
        lowestPriceYuan: prof.lowestPriceYuan || 68,
        hasDiscount: Boolean(prof.hasDiscount),
        discountLabel: prof.discountLabel || '',
        checkedAt: prof.checkedAt || 0,
      } : null,
      // 归属信息（DB 里有但之前投影丢失，导致页面按手机号对不上账）
      com: acc.com || '',
      phone: acc.phone || '',
      source: acc.source || '',
      boundNodeId: acc.boundNodeId || '',
      boundNodeName: acc.boundNodeName || '',
      boundAt: acc.boundAt || 0,
      loginMethod: acc.loginMethod || '',
      keepaliveEligible: isSmsKeepaliveAccount(acc),
      watermarkStatus: acc.watermarkStatus || '',
      watermarkAt: acc.watermarkAt ? new Date(acc.watermarkAt).toISOString() : null,
      createdAt: acc.createdAt ? new Date(acc.createdAt).toISOString() : null,
      lark: acc.lark
        ? {
            has: true,
            expiresAt: new Date(acc.lark.expiresAt).toISOString(),
            remainingDays: Math.max(0, Math.round(((acc.lark.expiresAt - now) / DAY_MS) * 10) / 10),
            larkUid: acc.lark.larkUid || '',
            larkTid: acc.lark.larkTid || '',
            scheme: acc.lark.scheme || 'DPoP',
          }
        : { has: false },
      lastKeepAliveAt: acc.lastKeepAliveAt ? new Date(acc.lastKeepAliveAt).toISOString() : null,
      nextCheckAt: acc.nextDueAt ? new Date(acc.nextDueAt).toISOString() : null,
    };
  }

  /** 账号的 DPoP 签名器（密钥对持久化在账号记录里）。 */
  async #dpop(acc) {
    if (acc.dpopPriv) {
      try {
        const privKey = await crypto.webcrypto.subtle.importKey(
          'pkcs8',
          Buffer.from(acc.dpopPriv, 'base64url'),
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign'],
        );
        if (acc.dpopPub) return new DpopSigner(privKey, acc.dpopPub);
        // 公钥缺失：无法重建 jwk，重生成整对密钥（旧令牌随之失效，重新签发即可）
      } catch {
        /* 密钥损坏则重生成 */
      }
    }
    // 现生成 P-256 密钥对并持久化（服务端免注册，仅验证签名与 header 公钥匹配）
    const pair = await crypto.webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    const pkcs8 = await crypto.webcrypto.subtle.exportKey('pkcs8', pair.privateKey);
    const rawPub = await crypto.webcrypto.subtle.exportKey('raw', pair.publicKey);
    const pub = Buffer.from(rawPub);
    acc.dpopPriv = b64url(pkcs8);
    acc.dpopPub = { kty: 'EC', crv: 'P-256', ext: true, key_ops: ['verify'], x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) };
    const privKey = pair.privateKey;
    await this.saveOne(acc);
    return new DpopSigner(privKey, acc.dpopPub);
  }

  /** 飞书令牌续签：POST /passport/user/biz_auth/（页面内 fetch，SDK 自动补签名）。 */
  async #renewLark(client, acc, log) {
    const signer = await this.#dpop(acc);
    const htu = 'https://accounts.doubao.com' + BIZ_AUTH_PATH;
    const attempt = async (nonce) =>
      client.request('POST', BIZ_AUTH_PATH, {
        client_id: BIZ_AUTH_CLIENT_ID,
        client_type: 'Lark',
        scope: 'internal',
        d_pop: await signer.proof(htu, { nonce }),
        terminal_type: '1',
        os_type: '1',
      });

    log('[飞书] 调用 biz_auth 续签 LARK_SUITE_ACCESS_TOKEN（DPoP 自签）');
    let payload = await attempt();
    let data = (payload && payload.data) || {};

    // dpop-nonce 握手兜底：响应体若携带 nonce（或明确 nonce 相关错误）则带 nonce 重试一次
    if (!data.access_token) {
      const nonce = (payload && (payload.dpop_nonce || payload.nonce)) || (data && (data.dpop_nonce || data.nonce));
      if (nonce) {
        log('[飞书] 响应要求 DPoP nonce，重试一次');
        payload = await attempt(nonce);
        data = (payload && payload.data) || {};
      }
    }

    if (!data.access_token) {
      const code = (data && data.error_code) || (payload && payload.error_code) || 'unknown';
      throw new LoginError(`biz_auth 未返回 access_token（code=${code}）`, 'LARK_RENEW_FAILED');
    }

    acc.lark = {
      token: data.access_token,
      expiresAt: Date.now() + (Number(data.expires_in) || 604800) * 1000,
      larkUid: data.lark_uid || '',
      larkTid: data.lark_tid || '',
      scheme: data.auth_scheme || 'DPoP',
    };
    log(`[成功] 飞书令牌已续签（有效期 ${Math.round((acc.lark.expiresAt - Date.now()) / DAY_MS)} 天）`);
    return acc.lark;
  }

  /**
   * 单账号保活（纯 API，不起浏览器）：直连 Passport 探活 → 吸收轮换 Cookie → 飞书令牌续签。
   */
  async keepalive(id, opts = {}) {
    const log = typeof opts === 'function' ? opts : opts.log || this.log;
    const key = String(id);
    const accRef = this.accounts.find((a) => a.id === key);
    if (accRef) this.#assertOwnedBySelf(accRef, '保活');
    if (this.busy.has(key)) return this.busy.get(key);
    // 单号硬超时：页面加载卡死时不要一直占着 Chrome 名额/进程
    let timer;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new LoginError(`保活超时（${Math.round(KEEPALIVE_TIMEOUT_MS / 1000)}s）`, 'KEEPALIVE_TIMEOUT')),
        KEEPALIVE_TIMEOUT_MS,
      );
      if (timer.unref) timer.unref();
    });
    const job = this.#runSerial('keepalive', () => Promise.race([this.#doKeepalive(key, log), guard]))
      .finally(() => {
        clearTimeout(timer);
        this.busy.delete(key);
      });
    this.busy.set(key, job);
    return job;
  }

  async #doKeepalive(id, log) {
    const acc = this.accounts.find((a) => a.id === id);
    if (!acc) throw new LoginError(`账号不存在：${id}`, 'NO_ACCOUNT');
    if (!isSmsKeepaliveAccount(acc)) {
      throw new LoginError(`账号「${acc.name || id}」不是豆包验证码登录账号，按策略不参与保活`, 'KEEPALIVE_NOT_APPLICABLE');
    }
    if (!acc.cookies || !acc.cookies.sessionid) {
      throw new LoginError(`账号 ${acc.name || id} 没有 sessionid，请重新登录`, 'NO_SESSION');
    }

    // 保活与登录共用同一台「设备」：device_id 与硬件画像都按手机号归档
    const deviceFile = acc.phone ? deviceFileForPhone(acc.phone) || '' : '';
    // 纯 API 保活（2026-12-06 改造）：不再启 Chrome / 不依赖 CDP。
    // 原理：字节 Passport 的滑动续期只要求「带当前会话访问一次 passport 接口」，
    // 服务端在临近过期时用 Set-Cookie 轮换 sessionid + sid_guard，本地吸收即可。
    // 旧实现起浏览器是为了让页面 SDK 补 a_bogus，但 /passport/account/info/v2
    // 实测直连（带 aid-sign + 设备参数）同样返回正常 JSON 并下发轮换 Cookie，
    // 所以整条链路可退化成一次普通 HTTPS GET。
    log(`[保活] 账号「${acc.name || acc.id}」直连 Passport 网页探活（Chrome 146 TLS，纯 Web 参数）`);
    const client = new PassportClient({
      transport: 'direct',
      cookies: acc.cookies,
      deviceFile: deviceFile || undefined,
    });
    client.setLogger(log);
    try {
      const payload = await client.fetchWebAccountInfo();
      const info = (payload && payload.data) || {};
      const valid = (payload && payload.message === 'success') || info.user_id_str || info.user_id;
      // 失效判据必须收紧：只有「明确的会话过期」才把账号标记失效。
      // 纯 API 通道少了浏览器那层签名保护，可能遇到风控/限流/网关抖动（非 200、非 JSON、
      // 2156 等），这些是**可重试**的临时错误，不能一次就把好号永久踢出候选池。
      const expired =
        Number(info.error_code) === 13 ||
        /会话过期|重新登录|登录态已失效|session_expired/i.test(
          String(info.description || info.message || ''),
        );
      if (!valid && !expired) {
        acc.lastError = `保活探活异常（message=${(payload && payload.message) || 'unknown'}, error_code=${info.error_code || '-'}）`;
        await this.saveOne(acc);
        throw new LoginError(
          `账号 ${acc.name || id} 保活探活异常（非会话过期，稍后重试）：${acc.lastError}`,
          'KEEPALIVE_TRANSIENT',
        );
      }
      if (!valid) {
        await this.markInvalid(
          acc,
          `登录态已失效（error_code=${info.error_code || 'unknown'}）`,
        );
        throw new LoginError(`账号 ${acc.name || id} 登录态已失效，请重新登录`, 'SESSION_INVALID');
      }

      // 吸收轮换 Cookie：rawFetch 内部的 CookieJar.absorb 已把 Set-Cookie 灌进 jar，
      // 这里整体回填到账号（比浏览器通道更全，含 sid_guard/sessionid_ss 等）
      const live = client.cookies.toJSON();
      const oldSid = String(acc.cookies.sessionid);
      acc.cookies = { ...acc.cookies, ...live };
      const rotated = acc.cookies.sessionid && String(acc.cookies.sessionid) !== oldSid;
      acc.invalid = false;
      acc.lastError = '';
      // 探活通过说明会话是活的：旧的「过期」预检结论作废（否则页面会话有效、
      // 去水印却显示需重新登录，自相矛盾）；真实状态等下次预检/去水印再回填。
      if (acc.watermarkStatus === 'expired') acc.watermarkStatus = '';
      if (acc.genConfirmStatus === 'expired') acc.genConfirmStatus = '';
      acc.lastKeepAliveAt = Date.now();
      acc.nextDueAt =
        Date.now() + KEEPALIVE_MIN_MS + Math.floor(Math.random() * KEEPALIVE_JITTER_MS);
      if (info.name || info.screen_name) acc.name = info.name || info.screen_name;
      acc.userId = String(info.user_id_str || info.user_id || acc.userId || '');

      await fs.writeFile(this.#cookieFilePath(acc), `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8');
      if (rotated) log(`[成功] sessionid 已轮换（尾号 ${oldSid.slice(-8)} → ${String(acc.cookies.sessionid).slice(-8)}）`);
      else log('[信息] sessionid 未轮换，会话仍被服务端认可');

      // 纯豆包短信账号不再调用飞书 biz_auth 续签接口；仅真实绑定飞书的历史号才按需续签
      let lark = null;
      const isPureDoubao = isSmsKeepaliveAccount(acc) && !(acc.lark && acc.lark.larkUid);
      if (!isPureDoubao) {
        try {
          lark = await this.#renewLark(client, acc, log);
        } catch (err) {
          log(`[信息] 飞书令牌续签失败（不影响会话）：${err.message}`);
        }
      }

      await this.saveOne(acc);
      const status = this.#enrich(acc);
      return { ok: true, rotated, lark: lark ? { has: true, expiresAt: status.lark.expiresAt, remainingDays: status.lark.remainingDays } : { has: false }, status };
    } finally {
      // 直连模式只需释放代理 dispatcher，没有浏览器要回收
      await client.close().catch(() => {});
    }
  }

  /** 非短信账号临期/过期只读探测（不起浏览器、不强制续签；确认已过期才标记 invalid 避免任务白撞）。 */
  async #passiveSessionCheck(acc) {
    if (!acc || !acc.cookies?.sessionid) return { ok: false, expired: false };
    const deviceFile = acc.phone ? deviceFileForPhone(acc.phone) || '' : '';
    const client = new PassportClient({
      transport: 'direct',
      cookies: acc.cookies,
      deviceFile: deviceFile || undefined,
    });
    try {
      const payload = await client.fetchWebAccountInfo();
      const info = (payload && payload.data) || {};
      const valid = (payload && payload.message === 'success') || info.user_id_str || info.user_id;
      const expired =
        Number(info.error_code) === 13
        || /会话过期|重新登录|登录态已失效|session_expired/i.test(String(info.description || info.message || ''));
      if (!valid && expired) {
        await this.markInvalid(acc, `被动巡检确认会话已过期（error_code=${info.error_code || 'unknown'}）`);
        this.log(`[保活] 非短信账号「${acc.name || acc.id}」会话已确认过期，已标记失效以免派单空耗`);
        return { ok: false, expired: true };
      }
      if (valid) {
        const live = client.cookies.toJSON();
        const oldSid = String(acc.cookies.sessionid);
        acc.cookies = { ...acc.cookies, ...live };
        if (acc.cookies.sessionid && String(acc.cookies.sessionid) !== oldSid) {
          await fs.writeFile(this.#cookieFilePath(acc), `${JSON.stringify(acc.cookies, null, 2)}\n`, 'utf8').catch(() => {});
          await this.saveOne(acc).catch(() => {});
        }
        return { ok: true, expired: false };
      }
      return { ok: false, expired: false };
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * 后台巡检：错峰保活每个账号。
   * 使用 _sweeping 重入锁、同机出站节流与连续失败熔断，并在纯 HTTP 下兼顾非短信账号的临期预警验证。
   */
  start() {
    if (this.timer) return;
    const run = async () => {
      if (this._sweeping) {
        this.log('[保活] 上一轮巡检未结束，跳过本轮');
        return;
      }
      this._sweeping = true;
      await this.#runSerial('keepalive_sweep', async () => {
      let done = 0;
      let failed = 0;
      let consecutiveFails = 0;
      try {
        const now = Date.now();
        for (const acc of this.accounts.slice()) {
          // 巡检被暂停（timer 已清空）就不再往下跑：否则「暂停」按钮要等整轮跑完才生效。
          if (!this.timer) {
            this.log('[保活] 巡检已暂停，本轮中止');
            break;
          }
          // 每轮最多 N 个
          if (done >= SWEEP_MAX_PER_ROUND) {
            this.log(`[保活] 本轮已达上限 ${SWEEP_MAX_PER_ROUND} 个，剩余账号下一轮再处理`);
            break;
          }
          // 连续失败熔断
          if (consecutiveFails >= SWEEP_MAX_CONSECUTIVE_FAILS) {
            this.log(`[保活] 连续失败 ${consecutiveFails} 次，熔断本轮（${FAIL_BACKOFF_MS / 60000}min 后重试）`);
            break;
          }
          if (this.clusterManager && !this.clusterManager.isEnabled()) {
            break;
          }
          if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) {
            continue;
          }
          if (acc.invalid || acc.disabled || !acc.cookies || !acc.cookies.sessionid) continue;

          const guard = parseSidGuard(acc.cookies && acc.cookies.sid_guard);
          if (!isSmsKeepaliveAccount(acc)) {
            // 非短信账号不做主动续期；仅在 sid_guard 显示已过期或不足 1 天时做只读临期核验（每 12h 至多 1 次）
            const passiveDue = guard && (guard.expiresAt <= now || (guard.expiresAt - now < DAY_MS));
            const lastPassive = Number(acc._lastPassiveCheckAt || 0);
            if (passiveDue && (now - lastPassive) >= 12 * 3600 * 1000) {
              acc._lastPassiveCheckAt = now;
              done += 1;
              if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
                await this.clusterManager.paceOutboundRequest(1500);
              }
              await this.#passiveSessionCheck(acc).catch(() => {});
              await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 1500)));
            }
            continue;
          }

          const sessionUrgent =
            guard && guard.expiresAt - now > 0 && guard.expiresAt - now < SESSION_THRESHOLD_MS;
          const due = acc.nextDueAt || 0;
          if (now >= due || sessionUrgent) {
            if (sessionUrgent) this.log(`[保活] 账号「${acc.name || acc.id}」会话临近过期，提前保活`);
            done += 1;
            if (this.clusterManager && this.clusterManager.paceOutboundRequest) {
              await this.clusterManager.paceOutboundRequest(1500);
            }
            try {
              await this.keepalive(acc.id);
              consecutiveFails = 0;
            } catch (err) {
              failed += 1;
              consecutiveFails += 1;
              this.log(`[保活] 账号「${acc.name || acc.id}」保活失败：${err.message}`);
              // 失败退避：推后 nextDueAt，保证下一轮不会立刻重试同一个坏号
              const backoff = FAIL_BACKOFF_MS + Math.floor(Math.random() * FAIL_BACKOFF_MS);
              acc.nextDueAt = Date.now() + backoff;
              acc.lastError = err.message;
              await this.saveOne(acc).catch(() => {});
            }
            await new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 1500)));
          }
        }
        if (done) this.log(`[保活] 本轮结束：处理 ${done} 个（成功 ${done - failed}，失败 ${failed}）`);
      } finally {
        this._sweeping = false;
      }
      });
    };
    const first = setTimeout(run, 60 * 1000);
    if (first.unref) first.unref();
    this._firstTimer = first;
    this.timer = setInterval(run, SWEEP_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
    const eligible = this.accounts.filter(isSmsKeepaliveAccount).length;
    this.log(`[账号] 保活巡检已启动：仅豆包验证码登录 ${eligible} 个（飞书授权不保活），错峰 3~5 天/账号，每轮最多 ${SWEEP_MAX_PER_ROUND} 个、连续失败 ${SWEEP_MAX_CONSECUTIVE_FAILS} 次熔断、失败退避 ${FAIL_BACKOFF_MS / 3600000}h、单号超时 ${KEEPALIVE_TIMEOUT_MS / 1000}s`);
  }

  stop() {
    // 首跑 Timer 也要清：启动后 60s 内点暂停，否则它还会触发一轮
    if (this._firstTimer) {
      clearTimeout(this._firstTimer);
      this._firstTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = { AccountStore, DpopSigner, BIZ_AUTH_CLIENT_ID, BIZ_AUTH_PATH, isSmsKeepaliveAccount };
