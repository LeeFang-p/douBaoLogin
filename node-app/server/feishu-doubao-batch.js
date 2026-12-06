'use strict';

/**
 * 飞书账号批量授权登录豆包（低并发串行）。
 *
 * 目标：所有「有飞书会话（suiteSessionKey + Cookie 罐）但尚未绑定豆包」的飞书号，
 * 逐个走 二维码生成 → 飞书会话 OAuth 自动授权 → 豆包会话落地入库 → 建绑定。
 * 跳过已绑定/无会话账号；失败记录原因继续下一个；全程进度可查、可随时停止。
 *
 * 并发约束：串行执行（concurrency 固定 1），同一时刻只占一个浏览器 profile，
 * 避免资源占用过高。
 */

class FeishuDoubaoBatch {
  /**
   * @param {object} deps
   * @param {() => Array<object>} deps.getFeishuSessions  飞书会话列表（feishuStore.list()）
   * @param {() => Promise<Map>}  deps.getBindingMap      feishuUserId → doubaoUserId（已有绑定即跳过）
   * @param {(session: object, ctx: {cookieFile: string, profileDir: string}) => Promise<object>} deps.runOne
   *        单账号授权流程，返回 { user, cookieCount, accountId }；抛错即失败。
   * @param {(line: string) => void} [deps.logger]
   */
  constructor({ getFeishuSessions, getBindingMap, runOne, logger } = {}) {
    this.getFeishuSessions = getFeishuSessions;
    this.getBindingMap = getBindingMap;
    this.runOne = runOne;
    this.log = logger || (() => {});
    this.state = null;
  }

  /** 当前进度快照（无任务时返回 idle 骨架）。 */
  status() {
    if (!this.state) {
      return { running: false, total: 0, done: 0, success: 0, failed: 0, skipped: 0, current: null, results: [] };
    }
    const s = this.state;
    return {
      running: s.running,
      stopping: s.stopping,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      total: s.total,
      done: s.results.length,
      success: s.results.filter((r) => r.status === 'success').length,
      failed: s.results.filter((r) => r.status === 'failed').length,
      skipped: s.results.filter((r) => r.status === 'skipped').length,
      current: s.current,
      results: s.results,
    };
  }

  /**
   * 启动批量任务（重复启动直接拒绝）。
   * @param {object} [opts]
   * @param {number} [opts.limit] 最多处理多少个未绑定账号（默认全部）
   */
  start({ limit = 0 } = {}) {
    if (this.state && this.state.running) {
      const e = new Error('批量授权任务正在进行中');
      e.code = 'BATCH_BUSY';
      throw e;
    }
    this.state = {
      running: true,
      stopping: false,
      startedAt: Date.now(),
      finishedAt: 0,
      total: 0,
      current: null,
      results: [],
      _limit: Number(limit) || 0,
    };
    // 异步跑，接口立即返回
    this.#run().catch((err) => {
      this.log(`[飞书批量] 异常终止：${err.message}`);
      if (this.state) {
        this.state.running = false;
        this.state.finishedAt = Date.now();
      }
    });
    return this.status();
  }

  stop() {
    if (this.state && this.state.running) {
      this.state.stopping = true;
      this.log('[飞书批量] 收到停止请求，当前账号完成后退出');
    }
    return { ok: true };
  }

  async #run() {
    const s = this.state;
    const sessions = this.getFeishuSessions();
    const bindingMap = await this.getBindingMap();

    // 目标账号：有飞书会话 且 未绑定豆包；limit 截断
    let targets = sessions.filter((f) => f.suiteSessionKey && !bindingMap.has(String(f.userId || '')));
    if (s._limit > 0) targets = targets.slice(0, s._limit);
    // 无会话的未绑定号（纯注册号）无法授权，只在汇总计数，不逐个刷结果
    const noSessionCount = sessions.filter(
      (f) => !f.suiteSessionKey && !bindingMap.has(String(f.userId || '')),
    ).length;

    s.total = targets.length;
    s.noSessionCount = noSessionCount;
    this.log(
      `[飞书批量] 目标 ${targets.length} 个待授权（另有 ${noSessionCount} 个无会话纯注册号无法授权，已忽略）`,
    );

    for (const f of targets) {
      if (s.stopping) {
        this.log('[飞书批量] 已停止（剩余账号未处理）');
        break;
      }
      const label = `${f.name || f.phone || f.userId}`;
      s.current = { userId: f.userId, name: f.name || '', phone: f.phone || '', startedAt: Date.now() };
      const started = Date.now();
      try {
        const out = await this.runOne(f, this);
        s.results.push({
          userId: f.userId,
          name: f.name || '',
          status: 'success',
          doubaoName: out.user?.name || '',
          doubaoUserId: out.user?.userId || '',
          cookieCount: out.cookieCount || 0,
          elapsed: Date.now() - started,
        });
        this.log(`[飞书批量] ✓ ${label} → ${out.user?.name || out.user?.userId}（${Date.now() - started}ms）`);
      } catch (err) {
        s.results.push({
          userId: f.userId,
          name: f.name || '',
          status: 'failed',
          reason: err.message || String(err),
          elapsed: Date.now() - started,
        });
        this.log(`[飞书批量] ✗ ${label}：${err.message || err}（继续下一个）`);
      }
      s.current = null;
      // 账号间留 2 秒间隔，降低风控/资源压力
      await new Promise((r) => setTimeout(r, 2000));
    }

    s.running = false;
    s.finishedAt = Date.now();
    const ok = s.results.filter((r) => r.status === 'success').length;
    const bad = s.results.filter((r) => r.status === 'failed').length;
    this.log(
      `[飞书批量] 完成：成功 ${ok} / 失败 ${bad} / 目标 ${s.total}（另有 ${s.noSessionCount || 0} 个无会话号未纳入），用时 ${Math.round((s.finishedAt - s.startedAt) / 1000)}s`,
    );
  }
}

module.exports = { FeishuDoubaoBatch };
