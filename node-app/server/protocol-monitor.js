'use strict';

/**
 * 豆包协议 / 前端版本 / 签名风控异常检测器（ProtocolMonitor）。
 *
 * 设计原则：
 *   1. 零账号风控增量：被动统计近期任务里的画布失败回落与多号风控尖峰（零额外网络请求）；
 *   2. 匿名公网探测：每 12 小时（或手动触发）用 chromeFetch 不带任何账号 Cookie 访问一次
 *      https://www.doubao.com/chat/ 公开页，提取 webmssdk / 前端资源版本并与基线比对；
 *   3. 自动接入 /api/system/health 与工作台顶部告警栏，第一时间提醒升级协议或签名 SDK。
 */

const {
  chromeFetch,
  WEB_UA,
  WEB_SEC_CH_UA,
} = require('./http-persona');

const WINDOW_MS = 30 * 60 * 1000;       // 30 分钟滑动窗口
const PROBE_INTERVAL_MS = 24 * 3600_000; // 每 24 小时仅由 Leader 节点低频探测一次官网公开页
const SETTING_KEY = 'protocol_monitor_baseline';

class ProtocolMonitor {
  constructor({ db = null, logger = console.log } = {}) {
    this.db = db;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.canvasFailEvents = []; // [{ at, accountId, detail }]
    this.riskEvents = [];       // [{ at, accountId, code, detail }]
    this.baseline = null;       // { webmssdkUrl, webmssdkVer, capturedAt }
    this.latestProbe = null;    // { at, ok, status, webmssdkUrl, webmssdkVer, changed, error }
    this.timer = null;
    this._isLeaderChecker = null;
  }

  setLeaderChecker(fn) {
    this._isLeaderChecker = typeof fn === 'function' ? fn : null;
  }

  #prune(now = Date.now()) {
    const cutoff = now - WINDOW_MS;
    this.canvasFailEvents = this.canvasFailEvents.filter((e) => e.at >= cutoff);
    this.riskEvents = this.riskEvents.filter((e) => e.at >= cutoff);
  }

  /** 记录画布链路非风控/非鉴权/非额度类异常（疑似接口字段变更） */
  recordCanvasAnomaly({ accountId = '', code = '', detail = '' } = {}) {
    const c = String(code || '').toLowerCase();
    if (['auth', 'risk', 'quota', 'content_rejected', 'no-runner'].includes(c)) return;
    const now = Date.now();
    this.canvasFailEvents.push({
      at: now,
      accountId: String(accountId || 'unknown'),
      code: c || 'error',
      detail: String(detail || '').slice(0, 180),
    });
    this.#prune(now);
  }

  /** 记录风控拦截事件（710022004 / risk / 2156 等） */
  recordRiskEvent({ accountId = '', code = 'risk', detail = '' } = {}) {
    const now = Date.now();
    this.riskEvents.push({
      at: now,
      accountId: String(accountId || 'unknown'),
      code: String(code || 'risk'),
      detail: String(detail || '').slice(0, 180),
    });
    this.#prune(now);
  }

  async #loadBaseline() {
    if (this.baseline || !this.db) return this.baseline;
    try {
      await this.db.ready;
      const { rows } = await this.db.pool.query(
        `SELECT value FROM dl_settings WHERE key = $1`,
        [SETTING_KEY],
      );
      if (rows.length && rows[0].value) {
        const raw = typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value;
        if (raw && typeof raw === 'object') this.baseline = raw;
      }
    } catch { /* ignore */ }
    return this.baseline;
  }

  async #saveBaseline(obj) {
    this.baseline = obj;
    if (!this.db) return;
    try {
      await this.db.ready;
      await this.db.pool.query(
        `INSERT INTO dl_settings (key, value, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3`,
        [SETTING_KEY, JSON.stringify(obj), Date.now()],
      );
    } catch { /* ignore */ }
  }

  /**
   * 匿名探测豆包公开首页 HTML（不带任何账号 Cookie），提取 webmssdk 版本并比对基线。
   */
  async probePublicVersion({ resetBaseline = false } = {}) {
    const now = Date.now();
    await this.#loadBaseline();
    try {
      const res = await chromeFetch('https://www.doubao.com/chat/', {
        method: 'GET',
        headers: {
          'User-Agent': WEB_UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'sec-ch-ua': WEB_SEC_CH_UA,
          'sec-ch-ua-mobile': '?0',
          'sec-ch-ua-platform': '"Windows"',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': 'none',
          'sec-fetch-user': '?1',
          'upgrade-insecure-requests': '1',
        },
        timeoutMs: 15000,
      });
      const html = await res.text();
      // 提取 webmssdk 脚本链接与版本号（如 webmssdk/1.0.0.xxx/webmssdk.es5.js 或 bdms）
      const sdkMatch = html.match(/https?:\/\/[^"'\s>]*webmssdk[^"'\s>]+\.js/i)
        || html.match(/\/\/[^"'\s>]*webmssdk[^"'\s>]+\.js/i);
      const webmssdkUrl = sdkMatch ? sdkMatch[0] : '';
      const verMatch = webmssdkUrl.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/)
        || html.match(/"pc_version"\s*:\s*"(\d+\.\d+\.\d+)"/i);
      const webmssdkVer = verMatch ? verMatch[1] : '';

      if (!this.baseline || resetBaseline) {
        if (webmssdkUrl || webmssdkVer) {
          await this.#saveBaseline({
            webmssdkUrl,
            webmssdkVer,
            capturedAt: now,
          });
        }
      }

      const changed = Boolean(
        this.baseline
        && webmssdkVer
        && this.baseline.webmssdkVer
        && webmssdkVer !== this.baseline.webmssdkVer,
      );

      this.latestProbe = {
        at: now,
        ok: res.status >= 200 && res.status < 400,
        status: res.status,
        webmssdkUrl,
        webmssdkVer,
        changed,
        error: '',
      };
      if (changed) {
        this.log(
          `[protocol-monitor] ⚠️ 检测到豆包官网 webmssdk 版本变更：${this.baseline.webmssdkVer} → ${webmssdkVer}`,
        );
      }
      return this.latestProbe;
    } catch (e) {
      this.latestProbe = {
        at: now,
        ok: false,
        status: 0,
        webmssdkUrl: '',
        webmssdkVer: '',
        changed: false,
        error: String(e?.message || e).slice(0, 160),
      };
      return this.latestProbe;
    }
  }

  start() {
    if (this.timer) return;
    const autoProbe = () => {
      if (this._isLeaderChecker && !this._isLeaderChecker()) return;
      this.probePublicVersion().catch(() => {});
    };
    // 启动 90 秒后仅由 Leader 节点做一次轻量匿名探测，之后每 24 小时一次，生产 Worker 节点零额外探测
    setTimeout(autoProbe, 90_000).unref?.();
    this.timer = setInterval(autoProbe, PROBE_INTERVAL_MS);
    this.timer.unref?.();
  }

  getAlerts() {
    this.#prune();
    const alerts = [];

    const riskAccs = new Set(this.riskEvents.map((e) => e.accountId));
    if (riskAccs.size >= 2) {
      const sample = this.riskEvents[this.riskEvents.length - 1]?.detail || '';
      alerts.push({
        level: 'error',
        code: 'protocol_risk_spike',
        message: `近 30 分钟内有 ${riskAccs.size} 个不同账号触发风控拦截（共 ${this.riskEvents.length} 次），疑似签名 SDK 或风控策略升级，请及时排查${sample ? `（最近：${sample.slice(0, 60)}）` : ''}`,
      });
    }

    const canvasAccs = new Set(this.canvasFailEvents.map((e) => e.accountId));
    if (canvasAccs.size >= 2) {
      const sample = this.canvasFailEvents[this.canvasFailEvents.length - 1]?.detail || '';
      alerts.push({
        level: 'warn',
        code: 'canvas_protocol_drift',
        message: `近 30 分钟内有 ${canvasAccs.size} 个账号画布链路异常回落（共 ${this.canvasFailEvents.length} 次），疑似豆包画布接口变更，建议检查${sample ? `（最近：${sample.slice(0, 60)}）` : ''}`,
      });
    }

    if (this.latestProbe?.changed && this.baseline?.webmssdkVer) {
      alerts.push({
        level: 'warn',
        code: 'webmssdk_version_changed',
        message: `检测到豆包官网 webmssdk 版本已升级（${this.baseline.webmssdkVer} → ${this.latestProbe.webmssdkVer}），如出现风控上升请及时更新签名 SDK`,
      });
    }

    return alerts;
  }

  getStatus() {
    this.#prune();
    return {
      ok: true,
      windowMinutes: Math.round(WINDOW_MS / 60_000),
      recentRiskCount: this.riskEvents.length,
      recentRiskAccounts: new Set(this.riskEvents.map((e) => e.accountId)).size,
      recentCanvasAnomalyCount: this.canvasFailEvents.length,
      recentCanvasAnomalyAccounts: new Set(this.canvasFailEvents.map((e) => e.accountId)).size,
      baseline: this.baseline,
      latestProbe: this.latestProbe,
      alerts: this.getAlerts(),
    };
  }
}

module.exports = { ProtocolMonitor };
