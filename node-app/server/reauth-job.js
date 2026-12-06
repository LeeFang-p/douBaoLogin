'use strict';

/**
 * 飞书→豆包 全量重授权任务（驻留在 API 服务进程内，页面/接口可控）。
 *
 * 用存量飞书 Cookie（含 session/session_list）直接完成豆包 OAuth 授权，
 * 不发短信。每个号独立浏览器 profile + Cookie 文件，用完即关。
 *
 * API：
 *   POST /api/reauth/start  { concurrency? }  启动（幂等：运行中则返回状态）
 *   POST /api/reauth/stop                              优雅停止（当前号跑完即收）
 *   GET  /api/reauth/status                            进度与失败明细
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { Db } = require('./db');
const { QrLoginManager } = require('./qr-login');
const { FeishuQrLogin } = require('./feishu-qr-login');
const { AccountStore } = require('./accounts');
const { closeSharedTransport } = require('./browser-transport');

const RETRY_PER_ACCOUNT = 2;

class ReauthJob {
  /**
   * @param {object} opts
   * @param {import('./db').Db} opts.db
   * @param {object} opts.accountStore  已初始化的 AccountStore（API 进程内复用）
   * @param {string} opts.projectRoot
   * @param {function} [opts.logger]
   */
  constructor({ db, accountStore, projectRoot, logger = () => {} } = {}) {
    this.db = db;
    this.accountStore = accountStore;
    this.projectRoot = projectRoot;
    this.log = logger;
    this.running = false;
    this.stopRequested = false;
    this.concurrency = 4;
    this.stats = { total: 0, done: 0, ok: 0, failed: 0, startedAt: 0, finishedAt: 0 };
    this.failures = [];
    this.queue = [];
  }

  get isRunning() { return this.running; }

  status() {
    const dbStats = this.db && this.db.pool ? null : null; // 由路由层补数据库口径
    return {
      running: this.running,
      stopRequested: this.stopRequested,
      concurrency: this.concurrency,
      ...this.stats,
      failures: this.failures.slice(-50),
      runtimeMin: this.stats.startedAt ? Math.round((Date.now() - this.stats.startedAt) / 60000) : 0,
    };
  }

  async start({ concurrency } = {}) {
    if (this.running) return this.status();
    this.running = true;
    this.stopRequested = false;
    this.concurrency = Math.max(1, Math.min(12, Number(concurrency) || 4));
    this.stats = { total: 0, done: 0, ok: 0, failed: 0, startedAt: Date.now(), finishedAt: 0 };
    this.failures = [];
    this.log(`全量重授权启动：并发 ${this.concurrency} 路`);
    // 不 await：任务在后台跑，路由立即返回
    this.#run().catch((err) => {
      this.log(`重授权任务异常终止：${err.message}`);
      this.running = false;
      this.stats.finishedAt = Date.now();
    });
    return this.status();
  }

  stop() {
    if (!this.running) return this.status();
    this.stopRequested = true;
    this.log('重授权任务：收到停止请求，当前号处理完后收敛');
    return this.status();
  }

  async #run() {
    const accounts = await this.#loadUnbound();
    this.stats.total = accounts.length;
    this.queue = accounts.slice();
    this.log(`待授权飞书号 ${accounts.length} 个`);
    await Promise.all(
      Array.from({ length: this.concurrency }, (_, i) => this.#worker(i + 1)),
    );
    this.running = false;
    this.stats.finishedAt = Date.now();
    const mins = Math.round((this.stats.finishedAt - this.stats.startedAt) / 60000);
    this.log(`重授权完成：成功 ${this.stats.ok} · 失败 ${this.stats.failed} · 用时 ${mins} 分钟`);
    if (this.stopRequested) this.log('（因停止请求提前收敛；再次调用 start 可继续处理剩余号）');
  }

  async #loadUnbound() {
    const r = await this.db.pool.query(`
      SELECT f.user_id, f.name, f.cookies
      FROM dl_feishu_accounts f
      WHERE NOT EXISTS (SELECT 1 FROM dl_feishu_doubao_bindings b WHERE b.feishu_user_id = f.user_id)
      ORDER BY f.updated_at DESC
    `);
    return r.rows;
  }

  async #worker(id) {
    for (;;) {
      const f = this.queue.shift();
      if (!f || this.stopRequested) return;
      let lastErr = null;
      for (let attempt = 1; attempt <= RETRY_PER_ACCOUNT; attempt++) {
        if (this.stopRequested) return;
        try {
          const detail = await this.#authOne(f);
          this.stats.done += 1;
          this.stats.ok += 1;
          this.log(`✅ [${this.stats.done}/${this.stats.total}] ${f.name || f.user_id} → ${detail}`);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < RETRY_PER_ACCOUNT) await new Promise((r) => setTimeout(r, 3000));
        }
      }
      if (lastErr) {
        this.stats.done += 1;
        this.stats.failed += 1;
        this.failures.push({ userId: f.user_id, name: f.name, code: lastErr.code || '', error: lastErr.message });
        this.log(`❌ [${this.stats.done}/${this.stats.total}] ${f.name || f.user_id}: ${lastErr.code || ''} ${lastErr.message}`);
        if (this.failures.length > 500) this.failures.splice(0, this.failures.length - 500);
      }
      // 号间 1~2s 抖动，降低同出口 IP 高频触发风控的概率
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1000));
    }
  }

  async #authOne(f) {
    const profileKey = String(f.user_id).replace(/[^\w-]/g, '').slice(-16) || crypto.randomBytes(6).toString('hex');
    const profileDir = path.join(this.projectRoot, '.doubao-profile-' + profileKey);
    const cookieFile = path.join(this.projectRoot, `doubao_reauth_${profileKey}.json`);
    const cookies = JSON.parse(f.cookies || '{}');
    if (!Object.keys(cookies).length) throw Object.assign(new Error('无存量 Cookie'), { code: 'NO_COOKIES' });

    const qr = new QrLoginManager({ profileDir, cookieDir: this.projectRoot, logger: () => {} });
    const { token } = await qr.start({ cookieFile, profileDir });

    const feishuQr = new FeishuQrLogin({
      profileDir,
      logger: () => {},
      onAccount: async ({ user, cookies: ck, cookieFile: file }) => {
        const accId = await this.accountStore.upsertFromLogin(user, ck, path.basename(file), {
          source: 'reauth',
          loginMethod: 'feishu_auto_doubao',
        });
        await this.db.upsertBinding({
          feishuUserId: f.user_id,
          doubaoUserId: user.userId,
          phone: '',
          source: 'reauth',
        }).catch(() => {});
        return accId;
      },
    });

    try {
      const result = await feishuQr.autoScan({ token, cookies, cookieFile, profileDir });
      return `${result.user.name || result.user.userId}（Cookie ${result.cookieCount} 条）`;
    } finally {
      // 用完即关：该号专属浏览器实例立即释放，防止成百个并存压垮机器
      await closeSharedTransport(profileDir).catch(() => {});
    }
  }
}

module.exports = { ReauthJob, RETRY_PER_ACCOUNT };
