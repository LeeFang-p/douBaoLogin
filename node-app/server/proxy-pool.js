'use strict';

/**
 * 代理池：统一管理上游请求使用的 IP 代理（如易代理 ydaili.cn）。
 *
 * 两种模式（页面「代理设置」可配置，持久化在 PG dl_settings）：
 *   - fixed：固定代理地址（http://ip:port，或带账号密码 http://user:pass@ip:port）
 *   - api  ：易代理「API 提取链接」模式 —— 定时调用 API 拉取 ip:port 列表，
 *             轮换使用；返回 0 条或全部失效时自动直连兜底
 *
 * 上游业务（登录/注册/保活/浏览器通道）在没有显式指定 proxy 时，
 * 统一回落到 proxyPool.acquire()；显式 proxy 优先级更高，不受影响。
 */

const SETTINGS_KEY = 'proxy_config';

const DEFAULT_CONFIG = {
  enabled: false,
  mode: 'fixed',        // fixed | api
  fixedProxy: '',       // 固定模式：代理地址
  apiUrl: '',           // API 模式：易代理生成的提取链接
  authUser: '',         // 可选：API 代理账密认证用户名（非空时自动拼入 http://user:pass@ip:port）
  authPass: '',         // 可选：API 代理账密认证密码
  refreshSec: 60,       // API 模式：列表刷新间隔（秒），易代理短效 IP 建议 ≥60
  ipMaxAgeSec: 90,      // 单条短效 IP 最长持有时长（秒，超时即使未满 4 号也主动弃用换新）
  extractCount: 8,      // API 模式：兜底提取条数（批量运行时按 ceil(并发/4) 自适应，见 #desiredExtractCount）
  probeUrl: 'https://myip.ipip.net', // 出口 IP 探测地址
  apiProxy: process.env.PROXY_API_FETCH_PROXY || '',
};

/** 单个代理连续失败达到该次数后暂时拉黑（仅 API 模式） */
const MAX_FAILS = 2;

/** 提取连续失败达到该次数后进入直连冷却 */
const MAX_EXTRACT_FAILS = 2;

/** 直连冷却时长（毫秒）：冷却期内 acquire() 返回 ''，业务自动直连 */
const DIRECT_COOLDOWN_MS = 120_000;

const EXHAUSTED_RE = /余额不足|余量不足|订单已过期|订单过期|套餐已过期|套餐过期|已用完|无可用余量|无余量|提取上限|order.*expired|insufficient|no.*balance/i;
const EXIT_IP_DEDUPE_MS = 24 * 60 * 60 * 1000;

function isExhaustedProxyResponse(text) {
  return EXHAUSTED_RE.test(String(text || ''));
}

function normalizeProxy(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return `http://${raw}`;
}

class ProxyPool {
  /**
   * @param {object} opts
   * @param {import('./db').Db} [opts.db]      持久化存储；不传则仅内存态
   * @param {function} [opts.logger]           日志函数
   */
  constructor({ db, logger } = {}) {
    this.db = db || null;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.config = { ...DEFAULT_CONFIG };
    this.loaded = false;
    // API 模式缓存
    this.proxies = [];          // [{ url, fails, addedAt }]
    this.cursor = 0;
    this.fetchedAt = 0;
    this.fetching = null;       // 并发去重
    // 固定模式探测缓存
    this.fixedProbe = { value: '', ok: true, at: 0 };
    this._timer = null;
    this.batchConcurrency = 0; // 批量执行器通知的当前并发路数（0=未知，回落到 extractCount）
    this.lastError = '';
    this.lastAuthError = '';
    this.lastProbeAt = 0;
    this.extractFails = 0;
    this.directUntil = 0;
    this.usedExitIps = new Map(); // pureIp -> timestamp (24h dedupe)
  }

  /** 业务方（batch-runner）通知当前批量并发数；IP 提取条数按 ceil(并发/4) 自适应。 */
  setBatchConcurrency(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    if (v === this.batchConcurrency) return;
    this.batchConcurrency = v;
    if (v) {
      this.log(`代理池：并发 ${v} 路 → 每次刷新提取 ${Math.ceil(v / 4)} 个 IP`);
      this.fetchedAt = 0; // 缓存失效，下次 acquire 立即按新条数重取
    }
  }

  /** 启动时加载持久化配置（未初始化成功也不阻塞，用默认值） */
  async init() {
    if (this.db) {
      try {
        const saved = await this.db.getSetting(SETTINGS_KEY, null);
        if (saved && typeof saved === 'object') {
          this.config = { ...DEFAULT_CONFIG, ...saved };
          if (this.config.apiProxy === 'http://127.0.0.1:7897' && !process.env.PROXY_API_FETCH_PROXY) {
            this.config.apiProxy = '';
          }
        }
        // 存量单链接平滑迁移进多池表（仅首次为空时执行一次）
        if (typeof this.db.listProxyPools === 'function' && this.config.apiUrl) {
          const existing = await this.db.listProxyPools();
          if (existing.length === 0) {
            let orderName = '默认动态代理池';
            try {
              const oid = new URL(this.config.apiUrl).searchParams.get('orderId');
              if (oid) orderName = oid;
            } catch { /* ignore */ }
            await this.db.upsertProxyPool({
              id: 'pool-default',
              name: orderName,
              apiUrl: this.config.apiUrl,
              authUser: this.config.authUser || '',
              authPass: this.config.authPass || '',
              totalQuota: 10000,
              usedCount: 0,
              status: 'active',
              priority: 1,
            });
            this.log(`已自动迁移原代理 API 链接至多代理池队列（${orderName}）`);
          }
        }
      } catch (err) {
        this.log(`代理配置读取失败，先用默认值：${err.message}`);
      }
    }
    this.loaded = true;
    this.#scheduleRefresh();
    return this.config;
  }

  getConfig() {
    // API 模式不回传完整提取链接之外的状态；前端展示当前缓存 IP 数即可
    const cooldown = Math.max(0, Math.ceil((this.directUntil - Date.now()) / 1000));
    return {
      ...this.config,
      authPass: this.config.authPass ? '***' : '',
      cacheCount: this.proxies.length,
      cooldownSec: cooldown,
      lastError: this.lastError || '',
      lastAuthError: this.lastAuthError || '',
    };
  }

  getDiagnostics() {
    const cooldown = Math.max(0, Math.ceil((this.directUntil - Date.now()) / 1000));
    const healthyCount = this.proxies.filter((p) => p.fails < MAX_FAILS).length;
    return {
      enabled: !!this.config.enabled,
      mode: this.config.mode,
      cacheCount: this.proxies.length,
      healthyCount,
      cooldownSec: cooldown,
      hasAuth: !!(this.config.authUser && this.config.authPass),
      lastError: this.lastError || '',
      lastAuthError: this.lastAuthError || '',
      lastProbeAt: this.lastProbeAt || 0,
    };
  }

  async updateConfig(patch = {}) {
    const next = { ...this.config, ...patch };
    if (patch.authPass === '***') next.authPass = this.config.authPass;
    if (next.mode !== 'fixed' && next.mode !== 'api') next.mode = DEFAULT_CONFIG.mode;
    next.fixedProxy = normalizeProxy(next.fixedProxy);
    next.apiUrl = String(next.apiUrl || '').trim();
    next.authUser = String(next.authUser || '').trim();
    next.authPass = String(next.authPass || '').trim();
    next.refreshSec = Math.max(30, Math.min(3600, Number(next.refreshSec) || DEFAULT_CONFIG.refreshSec));
    next.ipMaxAgeSec = Math.max(30, Math.min(1800, Number(next.ipMaxAgeSec) || DEFAULT_CONFIG.ipMaxAgeSec));
    next.extractCount = Math.max(1, Math.min(20, Math.round(Number(next.extractCount) || DEFAULT_CONFIG.extractCount)));
    this.config = next;
    this.lastError = '';
    this.lastAuthError = '';
    if (this.db) await this.db.setSetting(SETTINGS_KEY, next);
    this.log(`代理配置已更新：enabled=${next.enabled} mode=${next.mode}`);
    // 模式/地址变化：清缓存，立即按新配置取数
    this.proxies = [];
    this.cursor = 0;
    this.fetchedAt = 0;
    this.fixedProbe = { value: '', ok: true, at: 0 };
    this.extractFails = 0;
    this.directUntil = 0;
    this.#scheduleRefresh();
    return this.getConfig();
  }

  /**
   * 取一个代理地址（异步）。
   * @param {object} [opts]
   * @param {boolean} [opts.ignoreDisabled] 触发风控自动切代理时，即使总开关未手动打开也尝试使用已配置代理
   * @returns {Promise<string>} 代理地址；禁用/不可用时返回 ''（业务直连）
   */
  async acquire({ ignoreDisabled = false } = {}) {
    await this.#ensureLoaded();
    if (!this.config.enabled && !ignoreDisabled) return '';
    if (this.config.mode === 'fixed') {
      const fixed = String(this.config.fixedProxy || '').trim();
      if (!fixed) return '';
      if (this.fixedProbe.value === fixed && Date.now() - this.fixedProbe.at < 30_000) {
        return this.fixedProbe.ok ? fixed : '';
      }
      const alive = await this.#tcpAlive(fixed, 2000);
      this.fixedProbe = { value: fixed, ok: alive, at: Date.now() };
      if (!alive) {
        this.lastError = `固定代理 ${this.#mask(fixed)} 端口不可达`;
        return '';
      }
      return fixed;
    }
    // 直连冷却期：API 不可达/代理全挂时不再发放死代理，业务自动直连
    if (Date.now() < this.directUntil) return '';
    // api 模式：确保列表新鲜后轮换取下一个；若当前缓存全部探活失败，尝试重新拉取一次新列表
    for (let round = 0; round < 2; round++) {
      await this.#refreshIfNeeded();
      if (!this.proxies.length) return '';
      const total = this.proxies.length;
      for (let i = 0; i < total; i++) {
        const p = this.proxies[this.cursor % this.proxies.length];
        this.cursor = (this.cursor + 1) % Math.max(1, this.proxies.length);
        if (p.fails >= MAX_FAILS || this.#isExpired(p)) continue;
        // 发放前双验活：先验出口 IP（防白名单 430 / 过期），再验 https://www.doubao.com/ 连通性（防极速池半残 IP 放进 Chrome 导致页面加载超时）
        try {
          await this.#probeExitIp(p.url, this.config.probeUrl);
          await this.#probeDoubaoReachable(p.url);
          this.lastError = '';
          this.lastAuthError = '';
          this.lastProbeAt = Date.now();
          return p.url;
        } catch (e) {
          const msg = this.#formatProbeError(e);
          this.lastError = msg;
          if (/430|407|Authentication Failed/i.test(msg)) {
            this.lastAuthError = msg;
          }
          p.fails = MAX_FAILS; // 探活失败直接淘汰，避免同批次再次抽中半残节点
          this.log(`代理 ${this.#mask(p.url)} 探活失败（${msg}），换下一个`);
        }
      }
      if (Date.now() >= this.directUntil) {
        this.fetchedAt = 0;
        this.proxies = [];
      } else {
        break;
      }
    }
    return ''; // 全部被拉黑，直连兜底
  }

  /** 查询已缓存代理的获取/过期元数据（供批量调度器判断 IP 剩余有效时间） */
  getProxyMeta(url) {
    const p = this.proxies.find((x) => x.url === url);
    if (!p) return null;
    return {
      addedAt: p.addedAt || 0,
      expiresAt: p.expiresAt || 0,
      maxAgeMs: Math.max(30, Number(this.config.ipMaxAgeSec) || DEFAULT_CONFIG.ipMaxAgeSec) * 1000,
    };
  }

  #isExpired(p, minRemainMs = 25_000) {
    if (!p) return true;
    const now = Date.now();
    if (p.expiresAt && p.expiresAt > 0 && now >= p.expiresAt - minRemainMs) return true;
    const maxAgeMs = Math.max(30, Number(this.config.ipMaxAgeSec) || DEFAULT_CONFIG.ipMaxAgeSec) * 1000;
    return p.addedAt > 0 && now - p.addedAt >= maxAgeMs;
  }

  /** 代理请求失败时上报（API 模式用于拉黑劣质 IP） */
  reportFailure(url) {
    const p = this.proxies.find((x) => x.url === url);
    if (p) {
      p.fails += 1;
      if (p.fails >= MAX_FAILS) this.log(`代理 ${this.#mask(url)} 连续失败 ${p.fails} 次，暂时拉黑`);
    }
  }

  /** 代理请求成功时清零失败计数 */
  reportSuccess(url) {
    const p = this.proxies.find((x) => x.url === url);
    if (p) p.fails = 0;
  }

  /**
   * 测试：取一个代理并探测出口 IP。
   * @returns {Promise<{ok:boolean, proxy:string, exitIp:string, latencyMs:number, error:string}>}
   */
  async test() {
    await this.#ensureLoaded();
    const started = Date.now();
    let proxy = '';
    try {
      if (!this.config.enabled) {
        return { ok: false, proxy: '', exitIp: '', latencyMs: 0, error: '代理未启用' };
      }
      proxy = await this.acquire();
      if (!proxy) {
        const directIp = await this.#probeDirectIp().catch(() => '');
        const detail = this.lastAuthError
          ? `${this.lastAuthError}${directIp ? `（当前本机实际出口 IP：${directIp}，请将该 IP 加入代理白名单或将全局 TUN 改为规则分流）` : ''}`
          : (this.lastError || (this.config.mode === 'api' ? 'API 未提取到可用 IP' : '固定代理地址为空'));
        return { ok: false, proxy: '', exitIp: '', directIp, latencyMs: Date.now() - started, error: detail };
      }
      const exitIp = await this.#probeExitIp(proxy, this.config.probeUrl);
      this.lastError = '';
      this.lastAuthError = '';
      this.lastProbeAt = Date.now();
      return { ok: true, proxy: this.#mask(proxy), exitIp, latencyMs: Date.now() - started, error: '' };
    } catch (err) {
      if (proxy) this.reportFailure(proxy);
      const msg = this.#formatProbeError(err);
      this.lastError = msg;
      return { ok: false, proxy: this.#mask(proxy), exitIp: '', latencyMs: Date.now() - started, error: msg };
    }
  }

  // ---------- 内部实现 ----------

  async #ensureLoaded() {
    if (!this.loaded) await this.init();
  }

  async #refreshIfNeeded() {
    if (this.proxies.length && Date.now() - this.fetchedAt < this.config.refreshSec * 1000) return;
    if (this.fetching) return this.fetching;
    const target = await this.#desiredExtractCount();
    this.fetching = this.#fetchMany(target)
      .then(async (items) => {
        // 入池前逐个 TCP 探测，死 IP（未到期就被回收/端口未开）直接丢弃
        const alive = [];
        for (const item of items) {
          const url = typeof item === 'string' ? item : item.url;
          const expiresAt = typeof item === 'object' ? (item.expiresAt || 0) : 0;
          if (await this.#tcpAlive(url)) alive.push({ url, expiresAt });
          else this.log(`代理 ${this.#mask(url)} 探测不通，丢弃`);
        }
        if (!alive.length) throw new Error(`提取 ${items.length} 个 IP 全部探测失败`);
        const now = Date.now();
        this.proxies = alive.map((it) => ({ url: it.url, fails: 0, addedAt: now, expiresAt: it.expiresAt }));
        this.cursor = 0;
        this.fetchedAt = now;
        if (this.extractFails) this.log(`代理池恢复：连续失败 ${this.extractFails} 次后重新提取成功`);
        this.extractFails = 0;
        this.directUntil = 0;
        this.log(`代理池刷新：${alive.length}/${items.length} 个 IP 可用`);
        return undefined;
      })
      .catch((err) => {
        this.extractFails += 1;
        this.log(`代理 API 提取失败（连续第 ${this.extractFails} 次）：${err.message}`);
        // 连续失败：清空陈旧缓存 + 进入直连冷却，避免短效 IP 过期后仍被发放拖垮业务
        if (this.extractFails >= MAX_EXTRACT_FAILS) {
          if (this.proxies.length) this.log(`代理池：清空 ${this.proxies.length} 个陈旧缓存 IP，直连冷却 ${Math.round(DIRECT_COOLDOWN_MS / 1000)}s 后重试提取`);
          this.proxies = [];
          this.cursor = 0;
          this.directUntil = Date.now() + DIRECT_COOLDOWN_MS;
        }
        return undefined;
      })
      .finally(() => { this.fetching = null; });
    return this.fetching;
  }

  /** 快速 TCP 连通性探测（约 1.2s 超时），验证 ip:port 是否真的可连 */
  #tcpAlive(proxyUrl, timeoutMs = 1200) {
    return new Promise((resolve) => {
      let parsed;
      try { parsed = new URL(proxyUrl); } catch { resolve(false); return; }
      const host = parsed.hostname;
      const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
      if (!host || !port) { resolve(false); return; }
      const socket = require('node:net').createConnection({ host, port });
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    });
  }

  /**
   * 计算本次刷新应提取的 IP 条数：
   * 优先按批量并发自适应 ceil(并发/4)（并发未知时读 DB 里的 batch_concurrency）；
   * 都拿不到才回落到页面配置的 extractCount。
   */
  async #desiredExtractCount() {
    let conc = this.batchConcurrency;
    if (!conc && this.db) {
      conc = Number(await this.db.getSetting('batch_concurrency', 0).catch(() => 0)) || 0;
    }
    if (conc > 0) return Math.max(1, Math.ceil(conc / 4));
    return Math.max(1, Math.round(Number(this.config.extractCount) || 1));
  }

  #scheduleRefresh() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    // 改为完全按需懒加载提取（acquire / acquireStrict 时才请求提取链接），
    // 彻底杜绝 6 台机器后台每 60s 空跑轮询消耗动态代理套餐额度
  }

  /**
   * 连续调用提取链接 count 次，合并去重出最多 count 个不同 IP。
   * 单次调用失败不致命（短效 API 偶发限流），只要凑到至少 1 个即可；
   * 一次都没成功才抛错。两次调用间隔 300ms，避免触发提取频率限制。
   */
  async #fetchMany(count) {
    const merged = new Map();
    let lastErr = null;
    for (let i = 0; i < count; i++) {
      try {
        for (const item of await this.#fetchFromApi()) {
          if (!merged.has(item.url)) merged.set(item.url, item);
        }
        if (merged.size >= count) break;
      } catch (err) {
        lastErr = err;
      }
      if (i < count - 1) await new Promise((r) => setTimeout(r, 300));
    }
    if (!merged.size) {
      throw new Error(lastErr ? `全部 ${count} 次提取均失败：${lastErr.message}` : '提取结果为空');
    }
    return [...merged.values()];
  }

  #parseExpireMs(raw) {
    if (!raw) return 0;
    if (typeof raw === 'number' && raw > 0 && raw < 10_000_000) return Date.now() + raw * 1000;
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return n > 1e12 ? n : (n > 1e9 ? n * 1000 : Date.now() + n * 1000);
    }
    // 易代理格式 "2026-12-07 04:30:00" 默认东八区时间
    const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}+08:00`;
    const ts = Date.parse(iso);
    return Number.isFinite(ts) ? ts : 0;
  }

  /** 调用易代理提取链接，兼容纯文本 ip:port / JSON 两种返回（含 expire_time 解析） */
  async #fetchFromApi() {
    const url = this.config.apiUrl;
    if (!url) throw new Error('未配置 API 提取链接');
    // 拉取 API 本身可走代理（雨动 API 本机直连超时，需经 Clash）；若调度代理连不上则回退直连，且瞬态超时自动重试 1 次
    const fetchOnce = async () => {
      const fetchOpts = { signal: AbortSignal.timeout(10_000) };
      if (this.config.apiProxy) {
        try {
          const undici = require('undici');
          fetchOpts.dispatcher = new undici.ProxyAgent(this.config.apiProxy);
        } catch { /* 调度器构建失败则直连拉取 */ }
      }
      try {
        return await fetch(url, fetchOpts);
      } catch (err) {
        if (!fetchOpts.dispatcher) throw err;
        return await fetch(url, { signal: AbortSignal.timeout(10_000) });
      }
    };
    let res;
    try {
      res = await fetchOnce();
    } catch {
      await new Promise((r) => setTimeout(r, 1200));
      res = await fetchOnce();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const found = new Map();
    const push = (ip, port, expiresAt = 0) => {
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && /^\d{1,5}$/.test(port)) {
        const auth = (this.config.authUser && this.config.authPass)
          ? `${encodeURIComponent(this.config.authUser)}:${encodeURIComponent(this.config.authPass)}@`
          : '';
        const proxyUrl = `http://${auth}${ip}:${port}`;
        if (!found.has(proxyUrl)) found.set(proxyUrl, { url: proxyUrl, expiresAt });
      }
    };
    let jsonApiMsg = '';
    try {
      const data = JSON.parse(text);
      const arr = Array.isArray(data) ? data : (data.data || data.list || data.result || []);
      for (const item of arr || []) {
        if (typeof item === 'string') {
          const m = item.match(/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/);
          if (m) push(m[1], m[2], 0);
        } else if (item && typeof item === 'object') {
          const ip = item.ip || item.addr || item.host || '';
          const port = String(item.port || '');
          const expiresAt = this.#parseExpireMs(item.expire_time || item.expireTime || item.ttl);
          push(ip, port, expiresAt);
        }
      }
      if (!found.size && data && typeof data === 'object' && !Array.isArray(data)) {
        jsonApiMsg = String(data.info || data.msg || data.message || '').trim();
      }
    } catch {
      for (const m of text.matchAll(/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/g)) push(m[1], m[2], 0);
    }
    if (!found.size && jsonApiMsg) {
      throw new Error(jsonApiMsg);
    }
    return [...found.values()];
  }

  #formatProbeError(err) {
    const raw = String(err?.cause?.message || err?.message || err || '');
    if (/430|407|Proxy Authentication Failed/i.test(raw)) {
      return `代理白名单/认证失败（${raw}）`;
    }
    return raw || '未知代理探测错误';
  }

  async #probeDirectIp() {
    const res = await fetch('http://ip.3322.net', { signal: AbortSignal.timeout(5000) });
    const text = (await res.text()).trim();
    const m = text.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
    return m ? m[1] : '';
  }

  /** 经代理请求出口 IP 探测地址 */
  async #probeExitIp(proxy, probeUrl) {
    const undici = require('undici');
    const agent = new undici.ProxyAgent(proxy);
    try {
      const url = probeUrl || DEFAULT_CONFIG.probeUrl;
      const res = await fetch(url, {
        dispatcher: agent,
        signal: AbortSignal.timeout(6000),
        headers: { 'user-agent': 'Mozilla/5.0 (proxy-pool probe)' },
      });
      const text = (await res.text()).slice(0, 500);
      const m = text.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
      return m ? m[1] : text.trim().slice(0, 64);
    } finally {
      await agent.destroy().catch(() => {});
    }
  }

  /** 实测经该代理能否打开豆包主站（避免仅通 ipip 但对 doubao.com TLS 断连/卡死的半残节点流入浏览器） */
  async #probeDoubaoReachable(proxy, timeoutMs = 4500) {
    const undici = require('undici');
    const agent = new undici.ProxyAgent(proxy);
    try {
      const res = await fetch('https://www.doubao.com/', {
        dispatcher: agent,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' },
      });
      await res.body?.cancel?.().catch(() => {});
      if (res.status >= 500) throw new Error(`豆包站点返回 HTTP ${res.status}`);
    } finally {
      await agent.destroy().catch(() => {});
    }
  }

  #pruneUsedExitIps() {
    const cutoff = Date.now() - EXIT_IP_DEDUPE_MS;
    for (const [ip, ts] of this.usedExitIps.entries()) {
      if (ts < cutoff) this.usedExitIps.delete(ip);
    }
  }

  async #fetchCandidatesFromPool(pool) {
    const url = String(pool?.apiUrl || '').trim();
    if (!url) throw new Error('未配置 API 提取链接');
    const apiProxy = String(this.config?.apiProxy || '').trim();
    const fetchOnce = async (useApiProxy) => {
      if (useApiProxy && apiProxy) {
        let agent = null;
        try {
          const { ProxyAgent } = require('undici');
          agent = new ProxyAgent(apiProxy);
          return await fetch(url, { dispatcher: agent, signal: AbortSignal.timeout(10_000) });
        } finally {
          if (agent && typeof agent.destroy === 'function') agent.destroy();
        }
      }
      return fetch(url, { signal: AbortSignal.timeout(10_000) });
    };
    let res;
    try {
      res = await fetchOnce(Boolean(apiProxy));
    } catch {
      await new Promise((r) => setTimeout(r, 1200));
      res = await fetchOnce(false);
    }
    const text = await res.text();
    if (isExhaustedProxyResponse(text)) {
      const err = new Error(text.trim().slice(0, 120) || '代理池余量已耗尽');
      err.isExhausted = true;
      throw err;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.trim().slice(0, 80)}`);

    const authUser = pool.authUser || this.config.authUser || '';
    const authPass = pool.authPass || this.config.authPass || '';
    const auth = (authUser && authPass)
      ? `${encodeURIComponent(authUser)}:${encodeURIComponent(authPass)}@`
      : '';
    const found = [];
    const seen = new Set();
    const minValidUntil = Date.now() + 65_000;
    const pushItem = (ip, port, expiresAt = 0) => {
      const cleanIp = String(ip || '').trim();
      const cleanPort = String(port || '').trim();
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleanIp) || !/^\d{1,5}$/.test(cleanPort)) return;
      if (expiresAt > 0 && expiresAt < minValidUntil) return;
      const key = `${cleanIp}:${cleanPort}`;
      if (seen.has(key)) return;
      seen.add(key);
      found.push({ ip: cleanIp, port: cleanPort, expiresAt, url: `http://${auth}${cleanIp}:${cleanPort}` });
    };
    let jsonErrMsg = '';
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed.data || parsed.list || parsed.proxy_list || parsed.result || []);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === 'string') {
            const m = item.match(/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/);
            if (m) pushItem(m[1], m[2], 0);
          } else if (item && typeof item === 'object') {
            const ip = item.ip || item.addr || item.host || item.server || '';
            const port = item.port || '';
            const exp = this.#parseExpireMs(item.expire_time || item.expireTime || item.ttl || item.timeout);
            pushItem(ip, port, exp);
          }
        }
      }
      if (!found.length && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jsonErrMsg = String(parsed.msg || parsed.message || parsed.info || parsed.error || '').trim();
        if (isExhaustedProxyResponse(jsonErrMsg)) {
          const err = new Error(jsonErrMsg.slice(0, 120) || '代理池余量已耗尽');
          err.isExhausted = true;
          throw err;
        }
      }
    } catch (e) {
      if (e && e.isExhausted) throw e;
      for (const m of text.matchAll(/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/g)) {
        pushItem(m[1], m[2], 0);
      }
    }
    if (!found.length) {
      throw new Error(jsonErrMsg || `未解析出有效且剩余有效期 ≥65s 的 IP:PORT（返回：${text.trim().slice(0, 100)}）`);
    }
    return found;
  }

  /**
   * 严格动态代理获取（防风控红线）：
   * - 按 priority 顺序轮询 dl_proxy_pools 中所有 active 池；
   * - 仅在明确返回业务耗尽/过期关键字时自动标红 exhausted 并无缝切下一池；
   * - 强制 24h 出口 IP 去重 + TCP 验活 + 4.5s doubao.com 连通性预检；
   * - 成功后原子自增 used_count；全部不可用返回 ok:false（绝不降级直连）。
   */
  async acquireStrict({ requireDoubao = true, dedupe24h = true, doubaoTimeoutMs = 6000 } = {}) {
    await this.#ensureLoaded();
    this.#pruneUsedExitIps();

    let pools = [];
    if (this.db && typeof this.db.listProxyPools === 'function') {
      pools = (await this.db.listProxyPools()).filter((p) => p.status === 'active' && p.apiUrl);
    }
    if (!pools.length && this.config.apiUrl) {
      pools = [{
        id: 'legacy-inline',
        name: '默认动态代理池',
        apiUrl: this.config.apiUrl,
        authUser: this.config.authUser || '',
        authPass: this.config.authPass || '',
      }];
    }
    if (!pools.length) {
      return { ok: false, exhaustedAll: true, error: '未配置任何可用的动态代理池（或全部已耗尽），请补充新链接' };
    }

    let lastErr = '';
    for (const pool of pools) {
      for (let round = 0; round < 5; round++) {
        let candidates;
        try {
          candidates = await this.#fetchCandidatesFromPool(pool);
        } catch (err) {
          lastErr = `${pool.name || pool.id}: ${err.message}`;
          if (err.isExhausted) {
            this.log(`[多代理池] 「${pool.name}」余量已耗尽，自动切下一池：${err.message}`);
            if (this.db && pool.id !== 'legacy-inline') {
              await this.db.setProxyPoolStatus(pool.id, 'exhausted', err.message).catch(() => {});
            }
            break; // 立即切换下一个池子
          }
          // 普通网络抖动/QPS限流：不标耗尽，重试一次后再尝试下一池
          if (round === 0) await new Promise((r) => setTimeout(r, 1200));
          continue;
        }

        for (const c of candidates) {
          if (dedupe24h && this.usedExitIps.has(c.ip)) continue;
          // 探测豆包前先在 PG 检查他机 24h 内是否已占用该出口 IP，避免多机拿同一短效 IP 并发戳豆包
          if (dedupe24h && this.db?.pool) {
            try {
              const dup = await this.db.pool.query(
                'SELECT 1 FROM dl_proxy_used_ips WHERE ip = $1 AND used_at >= $2 LIMIT 1',
                [c.ip, Date.now() - EXIT_IP_DEDUPE_MS],
              );
              if (dup.rowCount > 0) {
                this.usedExitIps.set(c.ip, Date.now());
                continue;
              }
            } catch {
              // PG 查询异常时严格阻断（fail-closed），绝不冒撞 IP 风险放行
              continue;
            }
          }
          if (!(await this.#tcpAlive(c.url, 1500))) continue;
          if (requireDoubao) {
            try {
              await this.#probeDoubaoReachable(c.url, doubaoTimeoutMs);
            } catch (e) {
              lastErr = `${pool.name} ${c.ip} 不通豆包: ${this.#formatProbeError(e)}`;
              continue;
            }
          }
          // 跨机 24h 出口 IP 原子占位（fail-closed：DB 异常返回 false，100% 杜绝多机并行接码撞 IP）
          if (dedupe24h && this.db && typeof this.db.claimProxyExitIp === 'function') {
            const claimed = await this.db.claimProxyExitIp(c.ip, EXIT_IP_DEDUPE_MS).catch(() => false);
            if (!claimed) {
              this.usedExitIps.set(c.ip, Date.now());
              continue;
            }
          }
          this.usedExitIps.set(c.ip, Date.now());
          if (this.db && pool.id !== 'legacy-inline') {
            await this.db.incrementProxyPoolUsed(pool.id, 1).catch(() => {});
          }
          return {
            ok: true,
            proxy: c.url,
            maskedProxy: this.#mask(c.url),
            exitIp: c.ip,
            poolId: pool.id,
            poolName: pool.name || pool.id,
          };
        }
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    return {
      ok: false,
      exhaustedAll: true,
      error: `全部动态代理池当前均无法获取连通豆包的 IP（${lastErr || '请检查代理余额或补充新链接'}）`,
    };
  }

  /** 单池实测（供代理设置页测试按钮） */
  async testPoolById(poolId, { allowMarkExhausted = true } = {}) {
    await this.#ensureLoaded();
    if (!this.db || typeof this.db.listProxyPools !== 'function') {
      return { ok: false, error: '数据库未就绪' };
    }
    const pools = await this.db.listProxyPools();
    const pool = pools.find((p) => p.id === poolId);
    if (!pool) return { ok: false, error: '未找到该代理池' };
    const started = Date.now();
    try {
      const candidates = await this.#fetchCandidatesFromPool(pool);
      for (const c of candidates) {
        if (!(await this.#tcpAlive(c.url, 1800))) continue;
        await this.#probeDoubaoReachable(c.url, 4500);
        await this.db.incrementProxyPoolUsed(pool.id, 1).catch(() => {});
        return {
          ok: true,
          exitIp: c.ip,
          latencyMs: Date.now() - started,
          error: '',
          exhausted: false,
        };
      }
      return { ok: false, exitIp: '', latencyMs: Date.now() - started, error: '提取到的 IP 均无法在 4.5s 内连通豆包', exhausted: false };
    } catch (err) {
      if (err.isExhausted && allowMarkExhausted) {
        await this.db.setProxyPoolStatus(pool.id, 'exhausted', err.message).catch(() => {});
      }
      return {
        ok: false,
        exitIp: '',
        latencyMs: Date.now() - started,
        error: err.message,
        exhausted: Boolean(err.isExhausted),
      };
    }
  }

  #mask(url) {
    try {
      const u = new URL(url);
      if (u.password) u.password = '***';
      if (u.username) u.username = u.username.slice(0, 2) + '***';
      return u.toString();
    } catch { return url; }
  }
}

module.exports = { ProxyPool, normalizeProxy, DEFAULT_CONFIG, SETTINGS_KEY };
