'use strict';

/**
 * PostgreSQL 存储层：飞书 CK / 豆包 CK / 批量任务 / 视频生成任务。
 *
 * 设计要点（2026-12-03 起）：
 *   - DB 是唯一持久化事实源；连接 Qora 远程 PG 独立新库
 *     （47.116.169.131:35432/qoraDoubaoLogin），所有表带 dl_ 前缀
 *   - 账号/会话读写一律走这里；原 JSON 文件（doubao_accounts.json /
 *     feishu_sessions.json）仅作为「导出兼容快照」写穿一份，不再作为数据源
 *   - 内存临时登录会话（10 分钟 TTL Map）不落库，保持瞬态
 *   - 历史 SQLite（doubao_login.db）已迁入 PG；时间戳仍为毫秒 BIGINT，业务层零改动
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = crypto.scryptSync(String(password), salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

/**
 * 视频任务对外固定状态（与前端 VideoTasks.jsx / STATUS_META 逐字一致）。
 * 内部 status + stage 通过同一条 CASE 映射，筛选与统计共用，避免两处口径漂移。
 * pending（待调度）= 此刻没有可用账号/配额，等待资源释放后自动重试，不算失败。
 */
const VIEW_STATUS_KEYS = ['unassigned', 'queued', 'pending', 'material', 'generating', 'archived', 'success', 'failed', 'canceled'];
const VIEW_STATUS_CASE = `CASE
  WHEN status = 'canceled' THEN 'canceled'
  WHEN status = 'failed' THEN 'failed'
  WHEN status = 'success' THEN 'success'
  WHEN status = 'unassigned' OR stage = 'unassigned' THEN 'unassigned'
  WHEN status = 'waiting' OR stage = 'waiting' THEN 'pending'
  WHEN status = 'paused' THEN 'queued'
  WHEN stage IN ('script','prepare') THEN 'material'
  WHEN stage = 'generating' THEN 'generating'
  WHEN stage IN ('post','review') THEN 'archived'
  WHEN stage = 'done' THEN 'success'
  ELSE 'queued'
END`;

/** 默认连接参数：可用环境变量 DB_URL / DB_* 覆盖。 */
const DEFAULT_PG = {
  host: '47.116.169.131',
  port: 35432,
  database: 'qoraDoubaoLogin',
  user: 'postgres',
  password: 'PhZ7mNWmwW4SiB3b',
  max: Math.max(2, Math.min(12, Number(process.env.DB_POOL_MAX) || (process.env.CLUSTER_CONSOLE_ONLY === '1' ? 3 : 7))),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
};

// BIGINT（int8，oid=20）默认按字符串返回，这里统一转 Number（毫秒时间戳/计数都在安全整数范围内）
const pgTypes = require('pg').types;
pgTypes.setTypeParser(20, (v) => (v == null ? null : Number(v)));

/**
 * 豆包账号批量写入的公共 SQL 片段。
 *
 * 远程 PG 单次往返实测 ≈ 60ms。逐号 SELECT + UPDATE/INSERT 的写法下，一次「全量保存」
 * 187 个账号 = 400+ 次往返（20~25s），启动回填更狠（每个号 3~4 次往返，约 750 次）。
 * 批量路径一律压成一条 json_to_recordset 多行 upsert，往返次数与账号数无关。
 */
const DOUBAO_COLS = `acc_id, user_id, name, sec_uid, avatar, mobile, cookie_file, cookies, cookie_count,
         dpop_priv, dpop_pub, lark, last_keepalive_at, next_due_at, invalid, disabled, last_error,
         profile_dir, com, phone, source, watermark_status, watermark_at, gen_confirm_status, gen_confirm_at, login_method, created_at, updated_at`;

const DOUBAO_JSON_TYPES = `acc_id text, user_id text, name text, sec_uid text, avatar text, mobile text,
          cookie_file text, cookies text, cookie_count integer, dpop_priv text, dpop_pub text,
          lark text, last_keepalive_at bigint, next_due_at bigint, invalid integer, disabled integer,
          last_error text, profile_dir text, com text, phone text, source text,
          watermark_status text, watermark_at bigint, gen_confirm_status text, gen_confirm_at bigint, login_method text, created_at bigint, updated_at bigint`;

const DOUBAO_SELECT = `x.acc_id, x.user_id, coalesce(x.name, ''), coalesce(x.sec_uid, ''),
         coalesce(x.avatar, ''), coalesce(x.mobile, ''), coalesce(x.cookie_file, ''),
         coalesce(x.cookies, '{}'), coalesce(x.cookie_count, 0), coalesce(x.dpop_priv, ''),
         coalesce(x.dpop_pub, ''), coalesce(x.lark, ''), coalesce(x.last_keepalive_at, 0),
         coalesce(x.next_due_at, 0), coalesce(x.invalid, 0), coalesce(x.disabled, 0), coalesce(x.last_error, ''),
         coalesce(x.profile_dir, ''), coalesce(x.com, ''), coalesce(x.phone, ''),
         coalesce(x.source, ''), coalesce(x.watermark_status, ''), coalesce(x.watermark_at, 0),
         coalesce(x.gen_confirm_status, ''), coalesce(x.gen_confirm_at, 0),
         coalesce(x.login_method, ''), coalesce(x.created_at, @now), coalesce(x.updated_at, @now)`;

class Db {
  constructor(config = {}) {
    const { parse } = require('pg-connection-string');
    let cfg = { ...DEFAULT_PG };
    // 优先读取版本中心自动下发的 runtime/db-config.json（环境变量 DB_URL 仍具最高优先级）
    try {
      const dbCfgPath = path.resolve(__dirname, '..', '..', 'runtime', 'db-config.json');
      if (fs.existsSync(dbCfgPath)) {
        const diskCfg = JSON.parse(fs.readFileSync(dbCfgPath, 'utf8'));
        if (diskCfg && typeof diskCfg === 'object') {
          if (diskCfg.dbUrl) {
            const parsedDisk = parse(String(diskCfg.dbUrl).trim());
            cfg = { ...cfg, ...parsedDisk, password: parsedDisk.password || cfg.password };
          }
          if (Number(diskCfg.poolMax) >= 2 && process.env.CLUSTER_CONSOLE_ONLY !== '1' && !process.env.DB_POOL_MAX) {
            cfg.max = Math.max(2, Math.min(20, Math.round(Number(diskCfg.poolMax))));
          }
        }
      }
    } catch { /* ignore */ }
    if (process.env.DB_URL) {
      const parsed = parse(process.env.DB_URL);
      cfg = { ...cfg, ...parsed, password: process.env.DB_PASSWORD || parsed.password };
    }
    this.pool = new Pool({ ...cfg, ...config });
    // 远程 PG 经 NAT/防火墙可能掐断空闲 TCP，pg-pool 会在空闲 client 上发 'error'；
    // 必须挂兜底 handler，否则未捕获的 'error' 事件会直接打崩整个 Node 进程
    this.pool.on('error', (err) => {
      console.error('[db] 连接池空闲连接异常（已被池自动回收，不影响后续请求）：', err.code || err.message);
    });
    // 初始化 promise：所有方法先 await this.ready，保证建表先于任何读写
    this.ready = this.#init();
    this.ready.catch((err) => {
      console.error('[db] PostgreSQL 初始化失败：', err.message);
    });
  }

  /** @name 占位符 → $n 序号参数（复用原有 SQL 写法，减少方言改写量）。 */
  #bind(sql, vals = {}) {
    const names = [];
    const text = sql.replace(/@([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, name) => {
      names.push(name);
      return `$${names.length}`;
    });
    const values = names.map((n) => vals[n]);
    return { text, values };
  }

  /** 连接类错误（网络抖动/被 NAT 掐断/连接池枯竭），可安全重试 */
  #isTransientDbError(err) {
    if (!err) return false;
    const msg = String(err.message || '');
    return (
      ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENOTFOUND'].includes(err.code) ||
      /timeout exceeded|Connection terminated|server closed|connection closed|too many clients/i.test(msg)
    );
  }

  async #query(sql, vals = {}, attempt = 0) {
    // 数组参数（$1 风格）直通；对象参数走 @name → $n 绑定
    let promise;
    if (Array.isArray(vals)) promise = this.pool.query(sql, vals);
    else {
      const { text, values } = this.#bind(sql, vals);
      promise = this.pool.query(text, values);
    }
    try {
      return await promise;
    } catch (err) {
      // 远程 PG 网络抖动（超时/重置）：自动重试，最多 3 次，间隔递增
      if (attempt < 2 && this.#isTransientDbError(err)) {
        const delay = 800 * (attempt + 1);
        console.error(`[db] 查询失败（${err.code || err.message}），${delay}ms 后重试第 ${attempt + 2} 次`);
        await new Promise((r) => setTimeout(r, delay));
        return this.#query(sql, vals, attempt + 1);
      }
      throw err;
    }
    // 存量已绑定账号补齐 home_node_id（原归属节点）
    try {
      await this.pool.query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = bound_node_id, home_node_name = bound_node_name
         WHERE (home_node_id IS NULL OR home_node_id = '') AND bound_node_id IS NOT NULL AND bound_node_id != ''`,
      );
    } catch { /* ignore */ }

    // 初始化默认管理员账号（密文加盐 scrypt 存储，绝不存明文）
    try {
      const exists = await this.pool.query('SELECT id FROM dl_users WHERE username = $1', ['admin']);
      if (!exists.rowCount) {
        const now = Date.now();
        await this.pool.query(
          `INSERT INTO dl_users (username, password_hash, role, display_name, enabled, created_at, updated_at)
           VALUES ($1, $2, 'admin', '管理员', TRUE, $3, $3)
           ON CONFLICT (username) DO NOTHING`,
          ['admin', hashPassword('li970225fang.'), now],
        );
      }
    } catch { /* ignore */ }
  }

  async #init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dl_feishu_accounts (
        user_id        TEXT PRIMARY KEY,
        name           TEXT DEFAULT '',
        avatar         TEXT DEFAULT '',
        tenant_id      TEXT DEFAULT '',
        tenant_name    TEXT DEFAULT '',
        suite_session_key TEXT DEFAULT '',
        logout_token   TEXT DEFAULT '',
        device_login_id TEXT DEFAULT '',
        cookies        TEXT DEFAULT '{}',
        com            TEXT DEFAULT '',
        phone          TEXT DEFAULT '',
        source         TEXT DEFAULT 'batch',
        login_method   TEXT DEFAULT '',
        created_at     BIGINT,
        updated_at     BIGINT
      );
      CREATE TABLE IF NOT EXISTS dl_doubao_accounts (
        id             SERIAL PRIMARY KEY,
        user_id        TEXT,
        name           TEXT DEFAULT '',
        sec_uid        TEXT DEFAULT '',
        avatar         TEXT DEFAULT '',
        cookie_file    TEXT DEFAULT '',
        cookies        TEXT DEFAULT '{}',
        cookie_count   INTEGER DEFAULT 0,
        com            TEXT DEFAULT '',
        phone          TEXT DEFAULT '',
        source         TEXT DEFAULT '',
        created_at     BIGINT,
        updated_at     BIGINT,
        acc_id         TEXT,
        mobile         TEXT DEFAULT '',
        dpop_priv      TEXT DEFAULT '',
        dpop_pub       TEXT DEFAULT '',
        lark           TEXT DEFAULT '',
        last_keepalive_at BIGINT DEFAULT 0,
        next_due_at    BIGINT DEFAULT 0,
        invalid        INTEGER DEFAULT 0,
        last_error     TEXT DEFAULT '',
        profile_dir    TEXT DEFAULT '',
        watermark_status TEXT DEFAULT '',
        watermark_at   BIGINT DEFAULT 0,
        login_method   TEXT DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_dl_doubao_acc_id
        ON dl_doubao_accounts(acc_id) WHERE acc_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS dl_batch_tasks (
        id             SERIAL PRIMARY KEY,
        com            TEXT DEFAULT '',
        phone          TEXT DEFAULT '',
        sms_base       TEXT DEFAULT '',
        sms_token      TEXT DEFAULT '',
        status         TEXT DEFAULT 'pending',
        stage          TEXT DEFAULT '',
        message        TEXT DEFAULT '',
        feishu_user_id TEXT DEFAULT '',
        feishu_saved   INTEGER DEFAULT 0,
        doubao_user_id TEXT DEFAULT '',
        doubao_saved   INTEGER DEFAULT 0,
        logs           TEXT DEFAULT '[]',
        created_at     BIGINT,
        updated_at     BIGINT
      );
      CREATE INDEX IF NOT EXISTS idx_dl_tasks_status ON dl_batch_tasks(status);
      CREATE TABLE IF NOT EXISTS dl_feishu_doubao_bindings (
        feishu_user_id TEXT PRIMARY KEY,
        doubao_user_id TEXT DEFAULT '',
        phone          TEXT DEFAULT '',
        source         TEXT DEFAULT 'auto_scan',
        created_at     BIGINT
      );
      CREATE TABLE IF NOT EXISTS dl_video_tasks (
        id               SERIAL PRIMARY KEY,
        task_key         TEXT DEFAULT '',
        title            TEXT DEFAULT '',
        status           TEXT DEFAULT 'queued',
        stage            TEXT DEFAULT 'queued',
        progress         INTEGER DEFAULT 0,
        submitter        TEXT DEFAULT '',
        account_id       TEXT DEFAULT '',
        prompt           TEXT DEFAULT '',
        materials        TEXT DEFAULT '[]',
        model            TEXT DEFAULT '',
        params           TEXT DEFAULT '{}',
        estimated_seconds INTEGER DEFAULT 0,
        actual_seconds   INTEGER DEFAULT 0,
        output_url       TEXT DEFAULT '',
        thumbnail_url    TEXT DEFAULT '',
        resolution       TEXT DEFAULT '',
        duration_seconds DOUBLE PRECISION DEFAULT 0,
        logs             TEXT DEFAULT '[]',
        stage_history    TEXT DEFAULT '[]',
        error            TEXT DEFAULT '',
        retry_count      INTEGER DEFAULT 0,
        max_retries      INTEGER DEFAULT 3,
        started_at       BIGINT,
        finished_at      BIGINT,
        created_at       BIGINT,
        updated_at       BIGINT
      );
      CREATE INDEX IF NOT EXISTS idx_dl_video_tasks_status ON dl_video_tasks(status);
      CREATE INDEX IF NOT EXISTS idx_dl_video_tasks_stage ON dl_video_tasks(stage);
      CREATE INDEX IF NOT EXISTS idx_dl_video_tasks_created ON dl_video_tasks(created_at);
      CREATE INDEX IF NOT EXISTS idx_dl_video_tasks_stats_cover ON dl_video_tasks(status, stage, created_at);
      -- 视频生成配额台账：预留（reserved）→ 成功（success）/ 释放（released）。
      -- 同时存 day_key / week_key，使登录方式变更后旧记录仍能按新口径计入对应周期，
      -- 避免「换一种登录方式就多拿一份额度」的配额混用。
      CREATE TABLE IF NOT EXISTS dl_video_quota_ledger (
        id            SERIAL PRIMARY KEY,
        task_id       INTEGER,
        account_id    TEXT DEFAULT '',
        user_id       TEXT DEFAULT '',
        account_name  TEXT DEFAULT '',
        login_method  TEXT DEFAULT '',
        quota_class   TEXT DEFAULT '',
        model         TEXT DEFAULT '',
        day_key       TEXT DEFAULT '',
        week_key      TEXT DEFAULT '',
        status        TEXT DEFAULT 'reserved',
        reserved_at   BIGINT DEFAULT 0,
        generated_at  BIGINT DEFAULT 0,
        released_at   BIGINT DEFAULT 0,
        reason        TEXT DEFAULT '',
        created_at    BIGINT,
        updated_at    BIGINT
      );
      CREATE INDEX IF NOT EXISTS idx_dl_video_quota_account
        ON dl_video_quota_ledger(account_id, day_key, week_key, status);
      CREATE INDEX IF NOT EXISTS idx_dl_video_quota_task ON dl_video_quota_ledger(task_id);
      CREATE INDEX IF NOT EXISTS idx_dl_video_quota_status ON dl_video_quota_ledger(status);
      -- 豆包侧「免费额度已用完」的账号级封锁：与本地配额分开记录，
      -- 调度前按账号查询，恢复时间到点自动失效，不再提交后才被豆包拒绝。
      CREATE TABLE IF NOT EXISTS dl_video_quota_blocks (
        account_id    TEXT PRIMARY KEY,
        account_name  TEXT DEFAULT '',
        blocked_until BIGINT NOT NULL,
        reason        TEXT DEFAULT '',
        reply         TEXT DEFAULT '',
        created_at    BIGINT,
        updated_at    BIGINT
      );
      CREATE TABLE IF NOT EXISTS dl_settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at BIGINT
      );
      CREATE TABLE IF NOT EXISTS dl_device_states (
        phone      TEXT NOT NULL,
        kind       TEXT NOT NULL DEFAULT 'app',
        data       TEXT NOT NULL DEFAULT '{}',
        updated_at BIGINT,
        PRIMARY KEY (phone, kind)
      );
    `);
    // 存量表列迁移：CREATE TABLE 只对新建生效，老库需要幂等补列
    for (const col of ['doubao_saved', 'feishu_saved']) {
      try {
        await this.pool.query(`ALTER TABLE dl_batch_tasks ADD COLUMN ${col} INTEGER DEFAULT 0`);
      } catch { /* 列已存在则忽略 */ }
    }
    try {
      await this.pool.query(`ALTER TABLE dl_batch_tasks ADD COLUMN extra TEXT DEFAULT '{}'`);
    } catch { /* 列已存在则忽略 */ }
    // 豆包账号表：去水印设置状态（存量库补列）
    try {
      await this.pool.query(`ALTER TABLE dl_doubao_accounts ADD COLUMN watermark_status TEXT DEFAULT ''`);
    } catch { /* 列已存在则忽略 */ }
    try {
      await this.pool.query(`ALTER TABLE dl_doubao_accounts ADD COLUMN watermark_at BIGINT DEFAULT 0`);
    } catch { /* 列已存在则忽略 */ }
    // 登录方式：账号创建时一次性写入，后续保活/重授权不覆盖
    try {
      await this.pool.query(`ALTER TABLE dl_doubao_accounts ADD COLUMN login_method TEXT DEFAULT ''`);
    } catch { /* 列已存在则忽略 */ }
    // 内容生成确认状态（视频生成前置检查）：'' 未确认 | done 已确认 | failed 失败 | expired 登录过期
    try {
      await this.pool.query(`ALTER TABLE dl_doubao_accounts ADD COLUMN gen_confirm_status TEXT DEFAULT ''`);
    } catch { /* 列已存在则忽略 */ }
    try {
      await this.pool.query(`ALTER TABLE dl_doubao_accounts ADD COLUMN gen_confirm_at BIGINT DEFAULT 0`);
    } catch { /* 列已存在则忽略 */ }
    try {
      await this.pool.query(`ALTER TABLE dl_feishu_accounts ADD COLUMN login_method TEXT DEFAULT ''`);
    } catch { /* 列已存在则忽略 */ }

    // 集群节点注册表 & 跨机定向指令表（2026-12-06 多机集群调度）
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dl_cluster_nodes (
        node_id             TEXT PRIMARY KEY,
        node_name           TEXT NOT NULL DEFAULT '',
        host_info           TEXT NOT NULL DEFAULT '{}',
        status              TEXT NOT NULL DEFAULT 'online',
        enabled             BOOLEAN NOT NULL DEFAULT FALSE,
        max_concurrency     INTEGER NOT NULL DEFAULT 8,
        max_accounts        INTEGER NOT NULL DEFAULT 10,
        running_count       INTEGER NOT NULL DEFAULT 0,
        bound_account_count INTEGER NOT NULL DEFAULT 0,
        is_leader           BOOLEAN NOT NULL DEFAULT FALSE,
        first_seen_at       BIGINT NOT NULL DEFAULT 0,
        last_heartbeat_at   BIGINT NOT NULL DEFAULT 0,
        updated_at          BIGINT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS dl_node_commands (
        id              SERIAL PRIMARY KEY,
        target_node_id  TEXT NOT NULL,
        account_id      TEXT NOT NULL DEFAULT '',
        action          TEXT NOT NULL,
        payload         TEXT NOT NULL DEFAULT '{}',
        status          TEXT NOT NULL DEFAULT 'pending',
        result          TEXT NOT NULL DEFAULT '{}',
        error           TEXT NOT NULL DEFAULT '',
        created_at      BIGINT NOT NULL DEFAULT 0,
        finished_at     BIGINT NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_dl_node_commands_target ON dl_node_commands(target_node_id, status);

      -- 按账号分片存储运行态（profile / nurture / health），杜绝多机并发写 dl_settings 互相覆盖
      CREATE TABLE IF NOT EXISTS dl_account_runtime_state (
        acc_id      TEXT PRIMARY KEY,
        profile     TEXT NOT NULL DEFAULT '{}',
        nurture     TEXT NOT NULL DEFAULT '{}',
        health      TEXT NOT NULL DEFAULT '{}',
        updated_at  BIGINT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS dl_users (
        id            SERIAL PRIMARY KEY,
        username      TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL DEFAULT 'admin',
        display_name  TEXT NOT NULL DEFAULT '',
        enabled       BOOLEAN NOT NULL DEFAULT TRUE,
        last_login_at BIGINT NOT NULL DEFAULT 0,
        created_at    BIGINT NOT NULL DEFAULT 0,
        updated_at    BIGINT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS dl_user_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id    INTEGER NOT NULL,
        username   TEXT NOT NULL,
        role       TEXT NOT NULL DEFAULT 'admin',
        expires_at BIGINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_dl_user_sessions_expires ON dl_user_sessions(expires_at);

      -- 多动态代理池队列（按 priority 顺序顺延，used_count 原子自增防多机覆盖）
      CREATE TABLE IF NOT EXISTS dl_proxy_pools (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL DEFAULT '',
        api_url          TEXT NOT NULL DEFAULT '',
        auth_user        TEXT NOT NULL DEFAULT '',
        auth_pass        TEXT NOT NULL DEFAULT '',
        total_quota      INTEGER NOT NULL DEFAULT 0,
        used_count       INTEGER NOT NULL DEFAULT 0,
        status           TEXT NOT NULL DEFAULT 'active',
        exhausted_reason TEXT NOT NULL DEFAULT '',
        priority         INTEGER NOT NULL DEFAULT 100,
        created_at       BIGINT NOT NULL DEFAULT 0,
        updated_at       BIGINT NOT NULL DEFAULT 0
      );

      -- 清单接码（5 槽并行）分布式任务表：由目标落地服务器本机认领执行
      CREATE TABLE IF NOT EXISTS dl_sms_list_jobs (
        job_id          TEXT PRIMARY KEY,
        slot_index      INTEGER NOT NULL DEFAULT 1,
        sms_url         TEXT NOT NULL DEFAULT '',
        source_tag      TEXT NOT NULL DEFAULT '',
        target_node_id  TEXT NOT NULL DEFAULT '',
        target_node_name TEXT NOT NULL DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'queued',
        stage           TEXT NOT NULL DEFAULT '',
        message         TEXT NOT NULL DEFAULT '',
        total_count     INTEGER NOT NULL DEFAULT 0,
        skipped_count   INTEGER NOT NULL DEFAULT 0,
        success_count   INTEGER NOT NULL DEFAULT 0,
        fail_count      INTEGER NOT NULL DEFAULT 0,
        risk_streak     INTEGER NOT NULL DEFAULT 0,
        started_at      BIGINT NOT NULL DEFAULT 0,
        finished_at     BIGINT NOT NULL DEFAULT 0,
        created_at      BIGINT NOT NULL DEFAULT 0,
        updated_at      BIGINT NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_dl_sms_list_jobs_node ON dl_sms_list_jobs(target_node_id, status);

      CREATE TABLE IF NOT EXISTS dl_sms_list_items (
        id                SERIAL PRIMARY KEY,
        job_id            TEXT NOT NULL,
        slot_index        INTEGER NOT NULL DEFAULT 1,
        com               TEXT NOT NULL DEFAULT '',
        phone             TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'queued',
        fail_category     TEXT NOT NULL DEFAULT '',
        pass_num          INTEGER NOT NULL DEFAULT 1,
        attempts          INTEGER NOT NULL DEFAULT 0,
        delayed_sms_found BOOLEAN NOT NULL DEFAULT FALSE,
        proxy_used        TEXT NOT NULL DEFAULT '',
        account_id        TEXT NOT NULL DEFAULT '',
        account_name      TEXT NOT NULL DEFAULT '',
        message           TEXT NOT NULL DEFAULT '',
        created_at        BIGINT NOT NULL DEFAULT 0,
        updated_at        BIGINT NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_dl_sms_list_items_job ON dl_sms_list_items(job_id, status);

      -- 跨机共享 24h 动态代理出口 IP 去重表（BJ-01 / BJ-02 并行接码绝不撞 IP）
      CREATE TABLE IF NOT EXISTS dl_proxy_used_ips (
        ip      TEXT PRIMARY KEY,
        used_at BIGINT NOT NULL DEFAULT 0
      );
    `);

    // 账号-机器强绑定列
    for (const ddl of [
      `ALTER TABLE dl_cluster_nodes ADD COLUMN remark TEXT DEFAULT ''`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN bound_node_id TEXT DEFAULT ''`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN bound_node_name TEXT DEFAULT ''`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN bound_at BIGINT DEFAULT 0`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN home_node_id TEXT DEFAULT ''`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN home_node_name TEXT DEFAULT ''`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN failover_active BOOLEAN DEFAULT FALSE`,
      `ALTER TABLE dl_doubao_accounts ADD COLUMN disabled INTEGER DEFAULT 0`,
      `CREATE INDEX IF NOT EXISTS idx_dl_doubao_accounts_bound_node ON dl_doubao_accounts(bound_node_id)`,
      // 视频任务统一调度与租约列
      `ALTER TABLE dl_video_tasks ADD COLUMN assigned_node_id TEXT DEFAULT ''`,
      `ALTER TABLE dl_video_tasks ADD COLUMN assigned_at BIGINT DEFAULT 0`,
      `ALTER TABLE dl_video_tasks ADD COLUMN lease_until BIGINT DEFAULT 0`,
      `ALTER TABLE dl_video_tasks ADD COLUMN tried_accounts TEXT DEFAULT '[]'`,
      `CREATE INDEX IF NOT EXISTS idx_dl_video_tasks_dispatch ON dl_video_tasks(status, assigned_node_id, lease_until)`,
    ]) {
      try {
        await this.pool.query(ddl);
      } catch { /* 列或索引已存在则忽略 */ }
    }
    // 存量已绑定账号补齐 home_node_id（原归属节点）
    try {
      await this.pool.query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = bound_node_id, home_node_name = bound_node_name
         WHERE (home_node_id IS NULL OR home_node_id = '') AND bound_node_id IS NOT NULL AND bound_node_id != ''`,
      );
    } catch { /* ignore */ }

    // 初始化默认管理员账号（密文加盐 scrypt 存储，绝不存明文）
    try {
      const exists = await this.pool.query('SELECT id FROM dl_users WHERE username = $1', ['admin']);
      if (!exists.rowCount) {
        const now = Date.now();
        await this.pool.query(
          `INSERT INTO dl_users (username, password_hash, role, display_name, enabled, created_at, updated_at)
           VALUES ($1, $2, 'admin', '管理员', TRUE, $3, $3)
           ON CONFLICT (username) DO NOTHING`,
          ['admin', hashPassword('li970225fang.'), now],
        );
      }
    } catch { /* ignore */ }
  }

  // ---------- 通用键值设置（代理配置等） ----------

  async getSetting(key, fallback = null) {
    await this.ready;
    const r = await this.#query('SELECT value FROM dl_settings WHERE key = @key', { key });
    if (!r.rows.length) return fallback;
    try { return JSON.parse(r.rows[0].value); } catch { return r.rows[0].value; }
  }

  async setSetting(key, value) {
    await this.ready;
    await this.#query(`
      INSERT INTO dl_settings (key, value, updated_at) VALUES (@key, @value, @now)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `, { key, value: JSON.stringify(value), now: Date.now() });
    return value;
  }

  // ---------- 飞书 CK ----------

  async saveFeishuAccount(a) {
    await this.ready;
    const now = Date.now();
    await this.#query(`
      INSERT INTO dl_feishu_accounts
        (user_id, name, avatar, tenant_id, tenant_name, suite_session_key,
         logout_token, device_login_id, cookies, com, phone, source, login_method, created_at, updated_at)
      VALUES (@user_id, @name, @avatar, @tenant_id, @tenant_name, @suite_session_key,
         @logout_token, @device_login_id, @cookies, @com, @phone, @source, @login_method, @created_at, @updated_at)
      ON CONFLICT(user_id) DO UPDATE SET
        name=excluded.name, avatar=excluded.avatar, tenant_id=excluded.tenant_id,
        tenant_name=excluded.tenant_name,
        -- 关键：空值不覆盖已有值。
        -- 「网页注册」流程 upsert 时只带 name/phone/cookies，suite_session_key 传的是空串；
        -- 以前直接覆盖，等于「同一个飞书号再注册一次就把它的会话密钥抹掉」——库里 156 个
        -- 已绑定豆包的飞书号因此变成「有绑定、无会话」，再也无法重新授权。
        suite_session_key=CASE WHEN excluded.suite_session_key <> '' THEN excluded.suite_session_key
                               ELSE dl_feishu_accounts.suite_session_key END,
        logout_token=CASE WHEN excluded.logout_token <> '' THEN excluded.logout_token
                          ELSE dl_feishu_accounts.logout_token END,
        device_login_id=CASE WHEN excluded.device_login_id <> '' THEN excluded.device_login_id
                             ELSE dl_feishu_accounts.device_login_id END,
        cookies=CASE WHEN excluded.cookies NOT IN ('', '{}') THEN excluded.cookies
                     ELSE dl_feishu_accounts.cookies END,
        com=CASE WHEN excluded.com != '' THEN excluded.com ELSE dl_feishu_accounts.com END,
        phone=CASE WHEN excluded.phone != '' THEN excluded.phone ELSE dl_feishu_accounts.phone END,
        login_method=CASE WHEN excluded.login_method <> '' THEN excluded.login_method
                          ELSE dl_feishu_accounts.login_method END,
        updated_at=excluded.updated_at
    `, {
      user_id: String(a.userId || ''),
      name: a.name || '',
      avatar: a.avatar || '',
      tenant_id: String(a.tenantId || ''),
      tenant_name: a.tenantName || '',
      suite_session_key: a.suiteSessionKey || '',
      logout_token: a.logoutToken || '',
      device_login_id: a.deviceLoginId || '',
      cookies: JSON.stringify(a.cookies || {}),
      com: a.com || '',
      phone: a.phone || '',
      source: a.source || 'batch',
      login_method: a.loginMethod || '',
      created_at: a.createdAt || now,
      updated_at: now,
    });
  }

  /**
   * 分片并行拉取（用于「一次要拿全表」的账号列表）。
   *
   * 远程 PG 的单条大结果集会被 TCP 窗口卡死：RTT ≈ 60~300ms 时单连接实测只有
   * ~25KB/s。同样 2368 行：单路 39.6s，4 路并行 9.0s。所以按稳定排序切页、有限
   * 并发并行取，再按页序拼回。`chunk * concurrency` 控制在连接池（max=10）以内。
   */
  async #selectPaged({ count, page }, { chunk, concurrency = 8, limit = 5000 } = {}) {
    const { rows: [c] } = await this.#query(count);
    const total = Math.min(Number(c && c.n) || 0, Number(limit) || 5000);
    if (total <= 0) return [];
    // 每页大小按总行数反推：目标「两次并发就能拉完」，既别让单页大到卡满一条连接的窗口，
    // 也别让页数多到 OFFSET 和往返开销占主导。
    const size = chunk || Math.min(400, Math.max(40, Math.ceil(total / (concurrency * 2))));
    const offsets = [];
    for (let off = 0; off < total; off += size) offsets.push(off);
    const out = [];
    for (let i = 0; i < offsets.length; i += concurrency) {
      const slice = offsets.slice(i, i + concurrency);
      const pages = await Promise.all(
        slice.map((off) => this.#query(page, [Math.min(size, total - off), off])),
      );
      for (const p of pages) out.push(...p.rows);
    }
    return out;
  }

  async listFeishuAccounts(limit = 200) {
    await this.ready;
    // cookies 只对「有会话」的号有用（授权豆包时要用 Cookie 罐）；纯注册号（无 suite_session_key）
    // 的 cookies 永远用不上，直接返回 '{}'，把载荷压到原来的 1/4。
    // 排序带上 user_id 做稳定分页键，否则 updated_at 相同时并行分页会重复/漏行。
    const rows = await this.#selectPaged({
      count: 'SELECT count(*)::int AS n FROM dl_feishu_accounts',
      page: `SELECT user_id, name, avatar, tenant_id, tenant_name, suite_session_key,
                    logout_token, device_login_id, com, phone, source, login_method, created_at, updated_at,
                    CASE WHEN coalesce(suite_session_key, '') <> '' THEN cookies ELSE '{}' END AS cookies
               FROM dl_feishu_accounts
              ORDER BY updated_at DESC, user_id ASC
              LIMIT $1 OFFSET $2`,
    }, { limit: Number(limit) || 200 });
    return rows.map(rowToFeishu);
  }

  /** 按手机号查已登录入库的飞书号（任务预检：判断选号列表里的号是否已存在）。 */
  async listFeishuByPhone(phone, limit = 200) {
    await this.ready;
    const { rows } = await this.#query(
      'SELECT * FROM dl_feishu_accounts WHERE phone = $1 ORDER BY updated_at DESC LIMIT $2',
      [String(phone || ''), Number(limit) || 200],
    );
    return rows.map(rowToFeishu);
  }

  // ---- 设备指纹主存储（文件仅作本地缓存；换机迁移/集中备份以 DB 为准） ----

  /** 读取某手机号某类设备状态；不存在返回 null。kind: 'app'（App 登录）| 'web'（网页注册）。 */
  async getDeviceState(phone, kind = 'app') {
    await this.ready;
    const { rows } = await this.#query(
      'SELECT data FROM dl_device_states WHERE phone = $1 AND kind = $2',
      [String(phone || '').replace(/\D/g, '') || 'default', String(kind || 'app')],
    );
    if (!rows.length) return null;
    try {
      return JSON.parse(rows[0].data);
    } catch {
      return null;
    }
    // 存量已绑定账号补齐 home_node_id（原归属节点）
    try {
      await this.pool.query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = bound_node_id, home_node_name = bound_node_name
         WHERE (home_node_id IS NULL OR home_node_id = '') AND bound_node_id IS NOT NULL AND bound_node_id != ''`,
      );
    } catch { /* ignore */ }

    // 初始化默认管理员账号（密文加盐 scrypt 存储，绝不存明文）
    try {
      const exists = await this.pool.query('SELECT id FROM dl_users WHERE username = $1', ['admin']);
      if (!exists.rowCount) {
        const now = Date.now();
        await this.pool.query(
          `INSERT INTO dl_users (username, password_hash, role, display_name, enabled, created_at, updated_at)
           VALUES ($1, $2, 'admin', '管理员', TRUE, $3, $3)
           ON CONFLICT (username) DO NOTHING`,
          ['admin', hashPassword('li970225fang.'), now],
        );
      }
    } catch { /* ignore */ }
  }

  /** 写入/更新设备状态（整对象覆盖）。 */
  async saveDeviceState(phone, data, kind = 'app') {
    await this.ready;
    await this.#query(
      `INSERT INTO dl_device_states (phone, kind, data, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (phone, kind) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
      [
        String(phone || '').replace(/\D/g, '') || 'default',
        String(kind || 'app'),
        JSON.stringify(data || {}),
        Date.now(),
      ],
    );
    return true;
  }

  /** 批量写设备指纹（启动期把本地 txt 同步上库）：一次往返，替代逐号 saveDeviceState。 */
  async saveDeviceStates(list = []) {
    await this.ready;
    const now = Date.now();
    const rows = (Array.isArray(list) ? list : [])
      .filter((x) => x && x.phone)
      .map((x) => ({
        phone: String(x.phone || '').replace(/\D/g, '') || 'default',
        kind: String(x.kind || 'app'),
        data: JSON.stringify(x.data || {}),
        updated_at: now,
      }));
    if (!rows.length) return 0;
    const r = await this.#query(
      `INSERT INTO dl_device_states (phone, kind, data, updated_at)
       SELECT x.phone, x.kind, x.data, x.updated_at
         FROM json_to_recordset(@payload::json) AS x(phone text, kind text, data text, updated_at bigint)
       ON CONFLICT (phone, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      { payload: JSON.stringify(rows) },
    );
    return r.rowCount || 0;
  }

  /** 删除设备状态（重置设备身份时调用）。 */
  async deleteDeviceState(phone, kind = 'app') {
    await this.ready;
    await this.#query(
      'DELETE FROM dl_device_states WHERE phone = $1 AND kind = $2',
      [String(phone || '').replace(/\D/g, '') || 'default', String(kind || 'app')],
    );
    return true;
  }

  /** 全量列出设备状态（迁移/备份检查用）。 */
  async listDeviceStates() {
    await this.ready;
    const { rows } = await this.#query(
      'SELECT phone, kind, data, updated_at FROM dl_device_states ORDER BY phone, kind',
    );
    return rows.map((row) => {
      let data = {};
      try {
        data = JSON.parse(row.data);
      } catch { /* ignore */ }
      return { phone: row.phone, kind: row.kind, data, updatedAt: row.updated_at };
    });
  }

  /**
   * 批量回填 JSON 快照：只补 DB 里缺的 userId，一条 SQL 搞定。
   *
   * 原来按行循环（SELECT + UPDATE），1000 行要 2000 次远程往返，启动期接口会「列表空」几十秒；
   * 而且哪怕字段完全一致也会重写一遍。这里改成 json_to_recordset + ON CONFLICT DO NOTHING：
   * 一次往返、只插缺行、绝不覆盖 DB 已有值。
   */
  async backfillFeishuAccounts(list = []) {
    await this.ready;
    const rows = (Array.isArray(list) ? list : [])
      .filter((a) => a && a.userId)
      .map((a) => ({
        user_id: String(a.userId),
        name: a.name || '',
        avatar: a.avatar || '',
        tenant_id: a.tenantId || '',
        tenant_name: a.tenantName || '',
        suite_session_key: a.suiteSessionKey || '',
        logout_token: a.logoutToken || '',
        device_login_id: a.deviceLoginId || '',
        cookies: JSON.stringify(a.cookies || {}),
        com: a.com || '',
        phone: a.phone || '',
        source: a.source || 'snapshot',
        created_at: Number(a.createdAt) || Date.now(),
        updated_at: Number(a.updatedAt) || Number(a.createdAt) || Date.now(),
      }));
    if (!rows.length) return 0;
    const now = Date.now();
    const r = await this.#query(
      `INSERT INTO dl_feishu_accounts
         (user_id, name, avatar, tenant_id, tenant_name, suite_session_key,
          logout_token, device_login_id, cookies, com, phone, source, login_method, created_at, updated_at)
       SELECT x.user_id, coalesce(x.name, ''), coalesce(x.avatar, ''), coalesce(x.tenant_id, ''),
              coalesce(x.tenant_name, ''), coalesce(x.suite_session_key, ''), coalesce(x.logout_token, ''),
              coalesce(x.device_login_id, ''), coalesce(x.cookies, '{}'), coalesce(x.com, ''),
              coalesce(x.phone, ''), coalesce(x.source, 'snapshot'), coalesce(x.login_method, ''),
              coalesce(x.created_at, @now), coalesce(x.updated_at, @now)
         FROM json_to_recordset(@payload::json) AS x(
           user_id text, name text, avatar text, tenant_id text, tenant_name text,
           suite_session_key text, logout_token text, device_login_id text, cookies text,
           com text, phone text, source text, login_method text, created_at bigint, updated_at bigint
         )
       WHERE x.user_id IS NOT NULL AND x.user_id <> ''
       ON CONFLICT (user_id) DO NOTHING`,
      { payload: JSON.stringify(rows), now },
    );
    return r.rowCount || 0;
  }

  /** 启动期一次性回填：JSON 快照里有、DB 里缺的行/字段补上，不覆盖 DB 已有值。 */
  async backfillFeishuAccount(a) {
    await this.ready;
    const userId = String(a.userId || '');
    const row = userId
      ? (await this.#query('SELECT * FROM dl_feishu_accounts WHERE user_id = $1', [userId])).rows[0]
      : null;
    if (!row) {
      await this.saveFeishuAccount(a);
      return;
    }
    const merged = {
      userId,
      name: row.name || a.name || '',
      avatar: row.avatar || a.avatar || '',
      tenantId: row.tenant_id || a.tenantId || '',
      tenantName: row.tenant_name || a.tenantName || '',
      suiteSessionKey: row.suite_session_key || a.suiteSessionKey || '',
      logoutToken: row.logout_token || a.logoutToken || '',
      deviceLoginId: row.device_login_id || a.deviceLoginId || '',
      cookies: Object.keys(safeParse(row.cookies, {})).length ? safeParse(row.cookies, {}) : (a.cookies || {}),
      loginMethod: row.login_method || a.loginMethod || '',
      createdAt: row.created_at || a.createdAt || Date.now(),
    };
    await this.saveFeishuAccount(merged);
  }

  async deleteFeishuAccount(userId) {
    await this.ready;
    const r = await this.#query('DELETE FROM dl_feishu_accounts WHERE user_id = $1', [String(userId)]);
    return r.rowCount > 0;
  }

  // ---------- 豆包 CK ----------

  async saveDoubaoAccount(a) {
    await this.ready;
    const now = Date.now();
    // 无 accId 时用 userId 生成稳定 id（历史快照里存在 id 为空的账号）
    const accId = String(a.accId || a.id || (a.userId ? `db${a.userId}` : '')) || null;
    const userId = String(a.userId || '');
    // 定位已有行：优先 acc_id，其次 user_id（兼容旧数据行，顺带回填 acc_id）
    let target = accId
      ? (await this.#query('SELECT id, acc_id FROM dl_doubao_accounts WHERE acc_id = $1', [accId])).rows[0]
      : null;
    if (!target && userId) {
      target = (await this.#query(
        'SELECT id, acc_id FROM dl_doubao_accounts WHERE user_id = $1 LIMIT 1', [userId],
      )).rows[0];
    }
    const finalAccId = (target && target.acc_id) ? String(target.acc_id) : accId;
    const row = {
      acc_id: finalAccId,
      user_id: userId || null, // 空 userId 导入账号不会互相冲突（PG 里 NULL 不参与唯一索引）
      name: a.name || '',
      sec_uid: a.secUid || '',
      avatar: a.avatar || '',
      mobile: a.mobile || '',
      cookie_file: a.cookieFile || '',
      cookies: JSON.stringify(a.cookies || {}),
      cookie_count: a.cookieCount || (a.cookies ? Object.keys(a.cookies).length : 0),
      dpop_priv: a.dpopPriv || '',
      dpop_pub: a.dpopPub ? JSON.stringify(a.dpopPub) : '',
      lark: a.lark ? JSON.stringify(a.lark) : '',
      last_keepalive_at: a.lastKeepAliveAt || 0,
      next_due_at: a.nextDueAt || 0,
      invalid: a.invalid ? 1 : 0,
      disabled: a.disabled ? 1 : 0,
      last_error: a.lastError || '',
      profile_dir: a.profileDir || '',
      com: a.com || '',
      phone: a.phone || '',
      source: a.source || '',
      watermark_status: a.watermarkStatus || '',
      watermark_at: a.watermarkAt || 0,
      gen_confirm_status: a.genConfirmStatus || '',
      gen_confirm_at: a.genConfirmAt || 0,
      // 登录方式只在创建时写入；保活/重授权走同一 upsert 时空串不覆盖
      login_method: a.loginMethod || '',
      created_at: a.createdAt || now,
      updated_at: now,
    };
    if (target) {
      await this.#query(`
        UPDATE dl_doubao_accounts SET
          acc_id=COALESCE(NULLIF(dl_doubao_accounts.acc_id, ''), @acc_id), user_id=@user_id, name=@name, sec_uid=@sec_uid, avatar=@avatar,
          mobile=@mobile, cookie_file=@cookie_file, cookies=@cookies, cookie_count=@cookie_count,
          dpop_priv=@dpop_priv, dpop_pub=@dpop_pub, lark=@lark,
          last_keepalive_at=@last_keepalive_at, next_due_at=@next_due_at,
          invalid=@invalid, disabled=@disabled, last_error=@last_error, profile_dir=@profile_dir,
          watermark_status=CASE WHEN @watermark_status != '' THEN @watermark_status ELSE watermark_status END,
          watermark_at=CASE WHEN @watermark_at != 0::bigint THEN @watermark_at ELSE watermark_at END,
          gen_confirm_status=CASE WHEN @gen_confirm_status != '' THEN @gen_confirm_status ELSE gen_confirm_status END,
          gen_confirm_at=CASE WHEN @gen_confirm_at != 0::bigint THEN @gen_confirm_at ELSE gen_confirm_at END,
          com=CASE WHEN @com != '' THEN @com ELSE com END,
          phone=CASE WHEN @phone != '' THEN @phone ELSE phone END,
          source=CASE WHEN @source != '' THEN @source ELSE source END,
          login_method=CASE WHEN @login_method != '' THEN @login_method ELSE login_method END,
          created_at=CASE WHEN created_at IS NULL THEN @created_at ELSE created_at END,
          updated_at=@updated_at
        WHERE id=@id
      `, { ...row, id: target.id });
      return finalAccId;
    }
    await this.#query(`
      INSERT INTO dl_doubao_accounts
        (acc_id, user_id, name, sec_uid, avatar, mobile, cookie_file, cookies, cookie_count,
         dpop_priv, dpop_pub, lark, last_keepalive_at, next_due_at, invalid, disabled, last_error,
         profile_dir, com, phone, source, watermark_status, watermark_at,
         gen_confirm_status, gen_confirm_at, login_method, created_at, updated_at)
      VALUES (@acc_id, @user_id, @name, @sec_uid, @avatar, @mobile, @cookie_file, @cookies,
         @cookie_count, @dpop_priv, @dpop_pub, @lark, @last_keepalive_at, @next_due_at,
         @invalid, @disabled, @last_error, @profile_dir, @com, @phone, @source, @watermark_status, @watermark_at,
         @gen_confirm_status, @gen_confirm_at, @login_method, @created_at, @updated_at)
    `, row);
    return finalAccId;
  }

  /** 账号对象 → json_to_recordset 行。acc_id 缺失时用 db<userId> 兜底（与原逻辑一致）。 */
  #doubaoBulkRow(a, now) {
    const accId = String(a.accId || a.id || (a.userId ? `db${a.userId}` : ''));
    if (!accId) return null;
    return {
      acc_id: accId,
      user_id: a.userId ? String(a.userId) : null,
      name: a.name || '',
      sec_uid: a.secUid || '',
      avatar: a.avatar || '',
      mobile: a.mobile || '',
      cookie_file: a.cookieFile || '',
      cookies: JSON.stringify(a.cookies || {}),
      cookie_count: Number(a.cookieCount) || (a.cookies ? Object.keys(a.cookies).length : 0),
      dpop_priv: a.dpopPriv || '',
      dpop_pub: a.dpopPub ? JSON.stringify(a.dpopPub) : '',
      lark: a.lark ? JSON.stringify(a.lark) : '',
      last_keepalive_at: Number(a.lastKeepAliveAt) || 0,
      next_due_at: Number(a.nextDueAt) || 0,
      invalid: a.invalid ? 1 : 0,
      disabled: a.disabled ? 1 : 0,
      last_error: a.lastError || '',
      profile_dir: a.profileDir || '',
      com: a.com || '',
      phone: a.phone || '',
      source: a.source || '',
      watermark_status: a.watermarkStatus || '',
      watermark_at: Number(a.watermarkAt) || 0,
      gen_confirm_status: a.genConfirmStatus || '',
      gen_confirm_at: Number(a.genConfirmAt) || 0,
      login_method: a.loginMethod || '',
      created_at: Number(a.createdAt) || now,
      updated_at: now,
    };
  }

  /**
   * 批量保存豆包账号：一次往返写完 N 行（等价于逐号 saveDoubaoAccount，只是压成一条 SQL）。
   * 覆盖规则与单行版一致：水印状态、com/phone/source 空值不回退，created_at 保留旧值。
   */
  async saveDoubaoAccounts(list = []) {
    await this.ready;
    const now = Date.now();
    const rows = (Array.isArray(list) ? list : [])
      .map((a) => this.#doubaoBulkRow(a, now))
      .filter(Boolean);
    if (!rows.length) return 0;
    const r = await this.#query(`
      INSERT INTO dl_doubao_accounts (${DOUBAO_COLS})
      SELECT ${DOUBAO_SELECT}
        FROM json_to_recordset(@payload::json) AS x(${DOUBAO_JSON_TYPES})
       WHERE x.acc_id IS NOT NULL AND x.acc_id <> ''
      ON CONFLICT (acc_id) WHERE acc_id IS NOT NULL DO UPDATE SET
        acc_id=excluded.acc_id,
        user_id=excluded.user_id,
        name=excluded.name,
        sec_uid=excluded.sec_uid,
        avatar=excluded.avatar,
        mobile=excluded.mobile,
        cookie_file=excluded.cookie_file,
        cookies=excluded.cookies,
        cookie_count=excluded.cookie_count,
        dpop_priv=excluded.dpop_priv,
        dpop_pub=excluded.dpop_pub,
        lark=excluded.lark,
        last_keepalive_at=excluded.last_keepalive_at,
        next_due_at=excluded.next_due_at,
        invalid=excluded.invalid,
        disabled=excluded.disabled,
        last_error=excluded.last_error,
        profile_dir=excluded.profile_dir,
        watermark_status=CASE WHEN excluded.watermark_status <> '' THEN excluded.watermark_status
                              ELSE dl_doubao_accounts.watermark_status END,
        watermark_at=CASE WHEN excluded.watermark_at <> 0 THEN excluded.watermark_at
                          ELSE dl_doubao_accounts.watermark_at END,
        gen_confirm_status=CASE WHEN excluded.gen_confirm_status <> '' THEN excluded.gen_confirm_status
                                ELSE dl_doubao_accounts.gen_confirm_status END,
        gen_confirm_at=CASE WHEN excluded.gen_confirm_at <> 0 THEN excluded.gen_confirm_at
                            ELSE dl_doubao_accounts.gen_confirm_at END,
        com=CASE WHEN excluded.com <> '' THEN excluded.com ELSE dl_doubao_accounts.com END,
        phone=CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE dl_doubao_accounts.phone END,
        source=CASE WHEN excluded.source <> '' THEN excluded.source ELSE dl_doubao_accounts.source END,
        -- 登录方式是一次性事实：保活/批量重载带空值时必须保留原值
        login_method=CASE WHEN excluded.login_method <> '' THEN excluded.login_method
                          ELSE dl_doubao_accounts.login_method END,
        created_at=CASE WHEN dl_doubao_accounts.created_at IS NULL THEN excluded.created_at
                        ELSE dl_doubao_accounts.created_at END,
        updated_at=excluded.updated_at
    `, { payload: JSON.stringify(rows), now });
    return r.rowCount || 0;
  }

  /**
   * 批量回填（启动期一次性）：DB 里缺的行插入，已有的行只在字段为空时用快照补值。
   * 一次往返；原实现每号 3~4 次往返，187 个号 ≈ 750 次（45s+）。
   */
  async backfillDoubaoAccounts(list = []) {
    await this.ready;
    const now = Date.now();
    const rows = (Array.isArray(list) ? list : [])
      .map((a) => this.#doubaoBulkRow(a, now))
      .filter(Boolean);
    if (!rows.length) return 0;
    const r = await this.#query(`
      INSERT INTO dl_doubao_accounts (${DOUBAO_COLS})
      SELECT ${DOUBAO_SELECT}
        FROM json_to_recordset(@payload::json) AS x(${DOUBAO_JSON_TYPES})
       WHERE x.acc_id IS NOT NULL AND x.acc_id <> ''
      ON CONFLICT (acc_id) WHERE acc_id IS NOT NULL DO UPDATE SET
        user_id=CASE WHEN coalesce(dl_doubao_accounts.user_id, '') <> '' THEN dl_doubao_accounts.user_id
                     ELSE excluded.user_id END,
        name=CASE WHEN coalesce(dl_doubao_accounts.name, '') <> '' THEN dl_doubao_accounts.name
                  ELSE excluded.name END,
        sec_uid=CASE WHEN coalesce(dl_doubao_accounts.sec_uid, '') <> '' THEN dl_doubao_accounts.sec_uid
                     ELSE excluded.sec_uid END,
        avatar=CASE WHEN coalesce(dl_doubao_accounts.avatar, '') <> '' THEN dl_doubao_accounts.avatar
                    ELSE excluded.avatar END,
        mobile=CASE WHEN coalesce(dl_doubao_accounts.mobile, '') <> '' THEN dl_doubao_accounts.mobile
                    ELSE excluded.mobile END,
        cookie_file=CASE WHEN coalesce(dl_doubao_accounts.cookie_file, '') <> '' THEN dl_doubao_accounts.cookie_file
                         ELSE excluded.cookie_file END,
        cookies=CASE WHEN coalesce(dl_doubao_accounts.cookies, '') NOT IN ('', '{}') THEN dl_doubao_accounts.cookies
                     ELSE excluded.cookies END,
        cookie_count=CASE WHEN coalesce(dl_doubao_accounts.cookie_count, 0) <> 0 THEN dl_doubao_accounts.cookie_count
                          ELSE excluded.cookie_count END,
        dpop_priv=CASE WHEN coalesce(dl_doubao_accounts.dpop_priv, '') <> '' THEN dl_doubao_accounts.dpop_priv
                       ELSE excluded.dpop_priv END,
        dpop_pub=CASE WHEN coalesce(dl_doubao_accounts.dpop_pub, '') <> '' THEN dl_doubao_accounts.dpop_pub
                      ELSE excluded.dpop_pub END,
        lark=CASE WHEN coalesce(dl_doubao_accounts.lark, '') <> '' THEN dl_doubao_accounts.lark
                  ELSE excluded.lark END,
        last_keepalive_at=CASE WHEN coalesce(dl_doubao_accounts.last_keepalive_at, 0) <> 0
                               THEN dl_doubao_accounts.last_keepalive_at ELSE excluded.last_keepalive_at END,
        next_due_at=CASE WHEN coalesce(dl_doubao_accounts.next_due_at, 0) <> 0
                         THEN dl_doubao_accounts.next_due_at ELSE excluded.next_due_at END,
        invalid=CASE WHEN coalesce(dl_doubao_accounts.invalid, 0) <> 0 THEN dl_doubao_accounts.invalid
                     ELSE excluded.invalid END,
        disabled=CASE WHEN coalesce(dl_doubao_accounts.disabled, 0) <> 0 THEN dl_doubao_accounts.disabled
                      ELSE excluded.disabled END,
        last_error=CASE WHEN coalesce(dl_doubao_accounts.last_error, '') <> '' THEN dl_doubao_accounts.last_error
                        ELSE excluded.last_error END,
        profile_dir=CASE WHEN coalesce(dl_doubao_accounts.profile_dir, '') <> '' THEN dl_doubao_accounts.profile_dir
                         ELSE excluded.profile_dir END,
        com=CASE WHEN coalesce(dl_doubao_accounts.com, '') <> '' THEN dl_doubao_accounts.com
                 ELSE excluded.com END,
        phone=CASE WHEN coalesce(dl_doubao_accounts.phone, '') <> '' THEN dl_doubao_accounts.phone
                   ELSE excluded.phone END,
        source=CASE WHEN coalesce(dl_doubao_accounts.source, '') <> '' THEN dl_doubao_accounts.source
                    ELSE excluded.source END,
        watermark_status=CASE WHEN coalesce(dl_doubao_accounts.watermark_status, '') <> ''
                              THEN dl_doubao_accounts.watermark_status ELSE excluded.watermark_status END,
        watermark_at=CASE WHEN coalesce(dl_doubao_accounts.watermark_at, 0) <> 0
                          THEN dl_doubao_accounts.watermark_at ELSE excluded.watermark_at END,
        gen_confirm_status=CASE WHEN coalesce(dl_doubao_accounts.gen_confirm_status, '') <> ''
                                THEN dl_doubao_accounts.gen_confirm_status ELSE excluded.gen_confirm_status END,
        gen_confirm_at=CASE WHEN coalesce(dl_doubao_accounts.gen_confirm_at, 0) <> 0
                            THEN dl_doubao_accounts.gen_confirm_at ELSE excluded.gen_confirm_at END,
        login_method=CASE WHEN coalesce(dl_doubao_accounts.login_method, '') <> ''
                          THEN dl_doubao_accounts.login_method ELSE excluded.login_method END,
        created_at=CASE WHEN dl_doubao_accounts.created_at IS NOT NULL THEN dl_doubao_accounts.created_at
                        ELSE excluded.created_at END
    `, { payload: JSON.stringify(rows), now });
    return r.rowCount || 0;
  }

  /** 启动期一次性回填：JSON 快照里有、DB 里缺的行/字段补上，不覆盖 DB 已有值。 */
  async backfillDoubaoAccount(a) {
    await this.ready;
    const accId = String(a.accId || a.id || '');
    const userId = String(a.userId || '');
    const row = (accId && (await this.#query('SELECT * FROM dl_doubao_accounts WHERE acc_id = $1', [accId])).rows[0])
      || (userId && (await this.#query('SELECT * FROM dl_doubao_accounts WHERE user_id = $1 LIMIT 1', [userId])).rows[0])
      || null;
    if (!row) {
      await this.saveDoubaoAccount(a);
      return;
    }
    const merged = {
      accId: row.acc_id || accId,
      id: row.acc_id || accId,
      userId: row.user_id || userId,
      name: row.name || a.name || '',
      secUid: row.sec_uid || a.secUid || '',
      avatar: row.avatar || a.avatar || '',
      mobile: row.mobile || a.mobile || '',
      cookieFile: row.cookie_file || a.cookieFile || '',
      cookies: safeParse(row.cookies, {}) && Object.keys(safeParse(row.cookies, {})).length
        ? safeParse(row.cookies, {})
        : (a.cookies || {}),
      cookieCount: row.cookie_count || a.cookieCount || 0,
      dpopPriv: row.dpop_priv || a.dpopPriv || '',
      dpopPub: safeParse(row.dpop_pub, null) || a.dpopPub || null,
      lark: safeParse(row.lark, null) || a.lark || null,
      lastKeepAliveAt: row.last_keepalive_at || a.lastKeepAliveAt || 0,
      nextDueAt: row.next_due_at || a.nextDueAt || 0,
      invalid: row.invalid || a.invalid || false,
      disabled: row.disabled || a.disabled || false,
      lastError: row.last_error || a.lastError || '',
      profileDir: row.profile_dir || a.profileDir || '',
      watermarkStatus: row.watermark_status || a.watermarkStatus || '',
      watermarkAt: row.watermark_at || a.watermarkAt || 0,
      genConfirmStatus: row.gen_confirm_status || a.genConfirmStatus || '',
      genConfirmAt: row.gen_confirm_at || a.genConfirmAt || 0,
      loginMethod: row.login_method || a.loginMethod || '',
      createdAt: row.created_at || a.createdAt || Date.now(),
    };
    await this.saveDoubaoAccount(merged);
  }

  async deleteDoubaoAccount(accId) {
    await this.ready;
    const r = await this.#query('DELETE FROM dl_doubao_accounts WHERE acc_id = $1', [String(accId)]);
    return r.rowCount > 0;
  }

  /**
   * 仅原子更新单个账号的 cookies 与 cookie_count 列（绝不触碰 disabled / invalid / bound_node_id 等状态列），
   * 彻底根除后台巡检/出片回写旧快照把管理员刚停用的账号复活的竞态。
   * bumpUpdatedAt 仅在核心会话凭证（sessionid / sid_guard / s_v_web_id）轮换时传 true，避免普通 msToken 刷新惊动全集群每 15s 重拉全表。
   */
  async patchDoubaoAccountCookies(accId, cookiesObj, { bumpUpdatedAt = false } = {}) {
    await this.ready;
    const key = String(accId || '').trim();
    if (!key || !cookiesObj || typeof cookiesObj !== 'object') return false;
    const json = JSON.stringify(cookiesObj);
    const cnt = Object.keys(cookiesObj).length;
    if (bumpUpdatedAt) {
      const r = await this.#query(
        'UPDATE dl_doubao_accounts SET cookies = $1, cookie_count = $2, updated_at = $3 WHERE acc_id = $4',
        [json, cnt, Date.now(), key],
      );
      return (r.rowCount || 0) > 0;
    }
    const r = await this.#query(
      'UPDATE dl_doubao_accounts SET cookies = $1, cookie_count = $2 WHERE acc_id = $3',
      [json, cnt, key],
    );
    return (r.rowCount || 0) > 0;
  }

  /** 只更新单个账号的去水印状态，不动其他字段。status: '' | 'done' | 'failed' | 'expired' */
  async setWatermarkStatus(accId, status, at = Date.now()) {
    await this.ready;
    await this.#query(
      'UPDATE dl_doubao_accounts SET watermark_status = $1, watermark_at = $2, updated_at = $2 WHERE acc_id = $3',
      [status || '', at, String(accId)],
    );
  }

  /** 只更新单个账号的内容生成确认状态。status: '' | 'done' | 'failed' | 'expired' */
  async setGenConfirmStatus(accId, status, at = Date.now()) {
    await this.ready;
    await this.#query(
      'UPDATE dl_doubao_accounts SET gen_confirm_status = $1, gen_confirm_at = $2, updated_at = $2 WHERE acc_id = $3',
      [status || '', at, String(accId)],
    );
  }

  /** 一次性将已完成去水印但漏标 gen_confirm_status 的存量号对齐为 done，免去每个号首单前 2 次冗余 HTTP 预检。 */
  async alignWatermarkGenConfirmDone() {
    await this.ready;
    const r = await this.#query(
      `UPDATE dl_doubao_accounts
       SET gen_confirm_status = 'done',
           gen_confirm_at = CASE WHEN gen_confirm_at > 0 THEN gen_confirm_at ELSE COALESCE(NULLIF(watermark_at, 0), $1) END
       WHERE watermark_status = 'done'
         AND (gen_confirm_status IS NULL OR gen_confirm_status = '')`,
      [Date.now()],
    );
    return Number(r.rowCount || 0);
  }

  /**
   * 仅原子更新保活调度元数据列（绝不触碰 disabled / bound_node_id / cookies 列），
   * 彻底杜绝保活写库把刚停用的账号复活，且常规探活不刷 updated_at 避免触发三节点 15s 全表重拉风暴。
   */
  async patchDoubaoAccountKeepalive(accId, fields = {}, { bumpUpdatedAt = false } = {}) {
    await this.ready;
    const key = String(accId || '').trim();
    if (!key || !fields || typeof fields !== 'object') return false;
    const sets = [];
    const params = [];
    const addCol = (col, val) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };
    if (fields.lastKeepAliveAt !== undefined) addCol('last_keepalive_at', Number(fields.lastKeepAliveAt) || 0);
    if (fields.nextDueAt !== undefined) addCol('next_due_at', Number(fields.nextDueAt) || 0);
    if (fields.invalid !== undefined) addCol('invalid', fields.invalid ? 1 : 0);
    if (fields.lastError !== undefined) addCol('last_error', String(fields.lastError || ''));
    if (fields.watermarkStatus !== undefined) addCol('watermark_status', String(fields.watermarkStatus || ''));
    if (fields.genConfirmStatus !== undefined) addCol('gen_confirm_status', String(fields.genConfirmStatus || ''));
    if (fields.name !== undefined && String(fields.name)) addCol('name', String(fields.name));
    if (fields.userId !== undefined && String(fields.userId)) addCol('user_id', String(fields.userId));
    if (fields.lark !== undefined) addCol('lark', fields.lark ? JSON.stringify(fields.lark) : '');
    if (!sets.length) return false;
    if (bumpUpdatedAt) addCol('updated_at', Date.now());
    params.push(key);
    const r = await this.#query(
      `UPDATE dl_doubao_accounts SET ${sets.join(', ')} WHERE acc_id = $${params.length}`,
      params,
    );
    return Number(r.rowCount || 0) > 0;
  }

  /** 仅标记账号会话失效，绝不覆盖并发修改的 disabled、bound_node_id 或 cookies。 */
  async markDoubaoAccountInvalidOnly(accId, lastError = '') {
    await this.ready;
    const key = String(accId || '').trim();
    if (!key) return false;
    const r = await this.#query(
      `UPDATE dl_doubao_accounts
       SET invalid = 1, last_error = $1, next_due_at = 0, updated_at = $2
       WHERE acc_id = $3`,
      [String(lastError || '会话已过期'), Date.now(), key],
    );
    return Number(r.rowCount || 0) > 0;
  }

  /** 批量/单个启停账号：disabled=1 停用（暂停调度、养号、保活与巡检，不改动 Cookie，不占用节点配额）。 */
  async setDoubaoAccountsDisabled({ ids = [], all = false, disabled = true } = {}) {
    await this.ready;
    const now = Date.now();
    const flag = disabled ? 1 : 0;
    if (all) {
      const r = await this.#query(
        'UPDATE dl_doubao_accounts SET disabled = $1, updated_at = $2',
        [flag, now],
      );
      return Number(r.rowCount || 0);
    }
    const list = (Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean);
    if (!list.length) return 0;
    const r = await this.#query(
      'UPDATE dl_doubao_accounts SET disabled = $1, updated_at = $2 WHERE acc_id = ANY($3::text[])',
      [flag, now, list],
    );
    return Number(r.rowCount || 0);
  }

  /** 修复无 acc_id 的遗留行：有 userId 的补稳定 id；双写时代留下的空行清理。 */
  async repairDoubaoAccIds() {
    await this.ready;
    // 集合操作一次做完：acc_id 为空的行补成 db<user_id>；user_id 也空的行是旧导入接口
    // 双写的产物（AccountStore 永远触达不到），直接删。
    // 原实现是逐行 SELECT + UPDATE，孤儿行多时同样吃满往返延迟（62ms/次）。
    let fixed = 0;
    try {
      const r = await this.#query(`
        UPDATE dl_doubao_accounts t
           SET acc_id = 'db' || t.user_id
         WHERE t.id IN (
           SELECT DISTINCT ON ('db' || a.user_id) a.id
             FROM dl_doubao_accounts a
            WHERE coalesce(a.acc_id, '') = ''
              AND coalesce(a.user_id, '') <> ''
              AND NOT EXISTS (
                SELECT 1 FROM dl_doubao_accounts o WHERE o.acc_id = 'db' || a.user_id
              )
            ORDER BY 'db' || a.user_id, a.id
         )
      `);
      fixed = r.rowCount || 0;
      await this.#query(`
        DELETE FROM dl_doubao_accounts
         WHERE coalesce(acc_id, '') = '' AND coalesce(user_id, '') = ''
      `);
    } catch (err) {
      // 修复失败不该阻断启动：留日志，下次启动再试
      console.error(`[db] 修复豆包 acc_id 失败：${err.message}`);
    }
    return fixed;
  }

  async listDoubaoAccounts(limit = 200) {
    await this.ready;
    const rows = await this.#selectPaged({
      count: 'SELECT count(*)::int AS n FROM dl_doubao_accounts',
      page: `SELECT * FROM dl_doubao_accounts
              ORDER BY updated_at DESC, id DESC
              LIMIT $1 OFFSET $2`,
    }, { limit: Number(limit) || 200 });
    return rows.map(rowToDoubao);
  }

  /** 增量拉取 updated_at >= sinceTs 的豆包账号行，避免单号状态微变引发全集群重拉 2MB 全表。 */
  async listDoubaoAccountsUpdatedSince(sinceTs = 0, limit = 500) {
    await this.ready;
    const ts = Math.max(0, Number(sinceTs) || 0);
    const lim = Math.max(1, Math.min(2000, Number(limit) || 500));
    const { rows } = await this.#query(
      `SELECT * FROM dl_doubao_accounts
       WHERE COALESCE(updated_at, 0) >= $1
       ORDER BY updated_at DESC, id DESC
       LIMIT $2`,
      [ts, lim],
    );
    return rows.map(rowToDoubao);
  }

  // ---------- 统一台账（飞书号 + 豆包号）后端分页查询 ----------

  /**
   * 两张账号表 UNION 成统一行集（platform 字段区分来源）。
   * withCookies=false 用于 count（避免为计数搬运几 MB 的 Cookie 串）。
   * phone 口径与前端一致：豆包号 phone 缺失时用 mobile 兜底。
   */
  #ledgerUnion(withCookies) {
    const feishuCookies = withCookies
      ? `CASE WHEN coalesce(suite_session_key, '') <> '' THEN cookies ELSE '{}' END AS cookies`
      : `'' AS cookies`;
    const doubaoCookies = withCookies ? 'cookies' : `'' AS cookies`;
    // sid_guard 落盘时 '|' 被编码成 %7C；与 parseSidGuard 保持同一套口径。
    const sidGuard = `replace(replace(coalesce(cookies::json->>'sid_guard', ''), '%7C', '|'), '%7c', '|')`;
    const doubaoSessionValid = `CASE
      WHEN coalesce(invalid, 0) <> 0 THEN false
      WHEN nullif(${sidGuard}, '') IS NULL THEN true
      WHEN ${sidGuard} ~ '^[^|]+[|][0-9]+[|][0-9]+' THEN
        (split_part(${sidGuard}, '|', 2)::bigint * 1000
          + split_part(${sidGuard}, '|', 3)::bigint * 1000) > (extract(epoch FROM now())::bigint * 1000)
      ELSE true
    END`;
    return `
      SELECT platform, user_id, name, phone, mobile, com, tenant_name, suite_session_key,
             cookie_count, invalid, watermark_status, watermark_at, lark, cookies, login_method,
             source, session_valid, acc_id, last_error, last_keepalive_at, next_due_at,
             CASE WHEN coalesce(phone, '') = '' THEN 1
                  ELSE count(*) OVER (PARTITION BY phone) END AS phone_count,
             updated_at
        FROM (
          SELECT 'feishu' AS platform,
                 user_id, name, coalesce(phone, '') AS phone,
                 '' AS mobile, com, tenant_name, suite_session_key,
                 0 AS cookie_count, 0 AS invalid,
                 '' AS watermark_status, 0 AS watermark_at,
                 NULL AS lark,
                 ${feishuCookies}, login_method,
                 coalesce(source, '') AS source,
                 (coalesce(suite_session_key, '') <> '') AS session_valid,
                 '' AS acc_id,
                 '' AS last_error, 0 AS last_keepalive_at, 0 AS next_due_at,
                 updated_at
            FROM dl_feishu_accounts
          UNION ALL
          SELECT 'doubao' AS platform,
                 user_id, name, coalesce(nullif(phone, ''), mobile, '') AS phone,
                 coalesce(mobile, '') AS mobile, com,
                 '' AS tenant_name, '' AS suite_session_key,
                 coalesce(cookie_count, 0) AS cookie_count,
                 coalesce(invalid, 0) AS invalid,
                 coalesce(watermark_status, '') AS watermark_status,
                 coalesce(watermark_at, 0) AS watermark_at,
                 lark, ${doubaoCookies}, login_method,
                 coalesce(source, '') AS source,
                 ${doubaoSessionValid} AS session_valid,
                 coalesce(acc_id, '') AS acc_id,
                 coalesce(last_error, '') AS last_error,
                 coalesce(last_keepalive_at, 0) AS last_keepalive_at,
                 coalesce(next_due_at, 0) AS next_due_at,
                 updated_at
            FROM dl_doubao_accounts
        ) u
    `;
  }

  /** 台账筛选条件（平台 / 手机号 / 关键字 / 去水印状态），与旧前端本地筛选口径一致。 */
  #ledgerWhere(filters = {}) {
    const conds = [];
    const vals = [];
    const next = (val) => {
      vals.push(val);
      return `$${vals.length}`;
    };
    if (filters.platform === 'feishu' || filters.platform === 'doubao') {
      conds.push(`platform = ${next(filters.platform)}`);
    }
    if (filters.method) {
      // 前缀匹配：doubao_sms 同时覆盖 doubao_sms_register 等派生方式
      conds.push(`login_method LIKE ${next(`${String(filters.method)}%`)}`);
    }
    if (filters.phone) {
      conds.push(`phone = ${next(String(filters.phone))}`);
    }
    if (filters.hasPhone === 'yes') conds.push(`coalesce(phone, '') <> ''`);
    if (filters.hasPhone === 'no') conds.push(`coalesce(phone, '') = ''`);
    if (filters.session === 'valid') conds.push(`session_valid = true`);
    if (filters.session === 'invalid') conds.push(`session_valid = false`);
    if (filters.source) {
      conds.push(`source = ${next(String(filters.source))}`);
    }
    const kw = String(filters.keyword || '').trim().toLowerCase();
    if (kw) {
      const p = next(`%${kw}%`);
      conds.push(
        `(lower(coalesce(name, '')) LIKE ${p} OR lower(coalesce(user_id, '')) LIKE ${p}`
        + ` OR lower(coalesce(phone, '')) LIKE ${p} OR lower(coalesce(mobile, '')) LIKE ${p})`,
      );
    }
    // 去水印只对豆包号有意义：旧前端筛选时飞书号一律排除，这里保持同样口径
    if (filters.watermark === 'done' || filters.watermark === 'failed' || filters.watermark === 'pending') {
      conds.push(`platform = 'doubao'`);
      conds.push(
        filters.watermark === 'pending'
          ? `coalesce(watermark_status, '') = ${next('')}`
          : `watermark_status = ${next(filters.watermark)}`,
      );
    }
    return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', vals };
  }

  /** 符合筛选条件的总行数（分页 total 来源）。 */
  async countLedgerRows(filters = {}) {
    await this.ready;
    const { where, vals } = this.#ledgerWhere(filters);
    const { rows } = await this.#query(
      `SELECT count(*)::int AS n FROM (${this.#ledgerUnion(false)}) t ${where}`,
      vals,
    );
    return Number(rows[0] && rows[0].n) || 0;
  }

  /** 按页取台账行：DB 内完成筛选与排序，只取当前页 LIMIT/OFFSET。 */
  async listLedgerPage(filters = {}, limit = 20, offset = 0) {
    await this.ready;
    const { where, vals } = this.#ledgerWhere(filters);
    // 排序带上 user_id 做稳定分页键（updated_at 相同时避免重复/漏行）
    const { rows } = await this.#query(
      `SELECT * FROM (${this.#ledgerUnion(true)}) t ${where}
        ORDER BY updated_at DESC, platform ASC, user_id ASC
        LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`,
      [...vals, Number(limit) || 20, Number(offset) || 0],
    );
    return rows;
  }

  async stats() {
    await this.ready;
    const [f, d, t] = await Promise.all([
      this.#query('SELECT COUNT(*) AS n FROM dl_feishu_accounts'),
      this.#query('SELECT COUNT(*) AS n FROM dl_doubao_accounts'),
      this.#query('SELECT status, COUNT(*) AS n FROM dl_batch_tasks GROUP BY status'),
    ]);
    return {
      feishu: f.rows[0].n,
      doubao: d.rows[0].n,
      tasks: Object.fromEntries(t.rows.map((x) => [x.status, x.n])),
    };
  }

  /**
   * 账号页顶部统计：全部按 DB 计数。
   *
   * 之前页面用的是「内存数组长度」，有两个坑：
   *   1) 两个 store 启动时都只 `LIMIT 1000`，飞书实际 2000+ 条时显示被截断成 1000；
   *   2) 别的进程（reauth-runner / 旧实例）写库后主进程不会重载，页面数量停在启动那一刻。
   * 统计一律走 SQL，列表再谈分页，口径才可能自洽。
   *
   * 飞书号里绝大多数是「网页注册」产物（source=register，没有 suite_session_key），
   * 这种号没有会话、做不了豆包授权，所以「待绑定」只算有会话的，否则会虚高一个数量级。
   */
  async overviewCounts() {
    await this.ready;
    // 基础计数 + 台账同口径的会话统计并行。
    // 会话有效/失效必须复用 #ledgerUnion(false) 的 session_valid（sid_guard 剩余窗口），
    // 否则顶部数字与台账筛选「会话有效」的结果对不上——这是之前统计不准的根因。
    const [base, sess] = await Promise.all([
      this.#query(`
        SELECT
          (SELECT count(*) FROM dl_feishu_accounts) AS feishu_total,
          (SELECT count(*) FROM dl_feishu_accounts
            WHERE coalesce(suite_session_key, '') <> '') AS feishu_with_session,
          (SELECT count(*) FROM dl_doubao_accounts) AS doubao_total,
          (SELECT count(*) FROM dl_doubao_accounts
            WHERE coalesce(login_method, '') LIKE 'doubao_sms%') AS doubao_sms,
          (SELECT count(DISTINCT b.feishu_user_id)
             FROM dl_feishu_doubao_bindings b
             JOIN dl_feishu_accounts f ON f.user_id = b.feishu_user_id) AS feishu_bound,
          (SELECT count(DISTINCT b.feishu_user_id)
             FROM dl_feishu_doubao_bindings b
             JOIN dl_feishu_accounts f ON f.user_id = b.feishu_user_id
            WHERE coalesce(f.suite_session_key, '') <> '') AS feishu_bound_with_session,
          (SELECT count(DISTINCT b.doubao_user_id)
             FROM dl_feishu_doubao_bindings b
             JOIN dl_doubao_accounts a ON a.user_id = b.doubao_user_id) AS doubao_bound
      `),
      this.#query(`
        SELECT
          count(*) FILTER (WHERE platform = 'doubao' AND session_valid)::int AS doubao_valid,
          count(*) FILTER (WHERE platform = 'doubao' AND NOT session_valid)::int AS doubao_invalid
        FROM (${this.#ledgerUnion(false)}) u
      `),
    ]);
    const row = base.rows[0] || {};
    const srow = sess.rows[0] || {};
    const n = (v) => Number(v) || 0;
    const feishuTotal = n(row.feishu_total);
    const feishuWithSession = n(row.feishu_with_session);
    const boundWithSession = n(row.feishu_bound_with_session);
    return {
      feishuTotal,
      feishuWithSession,
      feishuNoSession: Math.max(0, feishuTotal - feishuWithSession),
      feishuBound: n(row.feishu_bound),
      // 「待绑定」= 有会话但还没绑豆包的飞书号（这才是能一键授权的那部分）
      feishuPending: Math.max(0, feishuWithSession - boundWithSession),
      doubaoTotal: n(row.doubao_total),
      // 会话有效/失效：台账同口径（sid_guard），与列表筛选结果严格一致
      doubaoValid: n(srow.doubao_valid),
      doubaoInvalid: n(srow.doubao_invalid),
      doubaoSms: n(row.doubao_sms),
      doubaoBound: n(row.doubao_bound),
      doubaoUnbound: Math.max(0, n(row.doubao_total) - n(row.doubao_bound)),
    };
  }

  // ---------- 批量任务 ----------

  async insertTask(t) {
    await this.ready;
    const now = Date.now();
    const r = await this.#query(`
      INSERT INTO dl_batch_tasks (com, phone, sms_base, sms_token, status, created_at, updated_at)
      VALUES (@com, @phone, @sms_base, @sms_token, 'pending', @now, @now)
      RETURNING id
    `, { com: t.com, phone: t.phone, sms_base: t.smsBase, sms_token: t.smsToken, now });
    this._videoStatsCache = null;
    this._videoListCache = null;
    return r.rows[0].id;
  }

  async updateTask(id, patch) {
    await this.ready;
    // 支持 camelCase（batch-runner）与 snake_case 两种入参
    const map = {
      status: 'status', stage: 'stage', message: 'message',
      feishuUserId: 'feishu_user_id', feishu_user_id: 'feishu_user_id',
      feishuSaved: 'feishu_saved', feishu_saved: 'feishu_saved',
      doubaoUserId: 'doubao_user_id', doubao_user_id: 'doubao_user_id',
      doubaoSaved: 'doubao_saved', doubao_saved: 'doubao_saved',
      logs: 'logs',
      extra: 'extra',
    };
    const sets = [];
    const vals = { id, updated_at: Date.now() };
    for (const key of Object.keys(patch)) {
      const col = map[key];
      if (!col || sets.includes(`${col} = @${col}`)) continue;
      sets.push(`${col} = @${col}`);
      if (col === 'logs') vals[col] = JSON.stringify(patch.logs || []);
      else if (col === 'extra') vals[col] = JSON.stringify(patch.extra || {});
      else vals[col] = patch[key];
    }
    if (!sets.length) return;
    await this.#query(
      `UPDATE dl_batch_tasks SET ${sets.join(', ')}, updated_at = @updated_at WHERE id = @id`, vals,
    );
  }

  async listTasks(limit = 100) {
    await this.ready;
    const { rows } = await this.#query(
      'SELECT * FROM dl_batch_tasks ORDER BY id DESC LIMIT $1', [Number(limit) || 100],
    );
    return rows.map((row) => ({
      ...row,
      logs: safeParse(row.logs, []),
      extra: safeParse(row.extra, {}),
    }));
  }

  /** 清空批量任务记录（保留执行中的任务）。 */
  async clearTasks() {
    await this.ready;
    await this.#query(`DELETE FROM dl_batch_tasks WHERE status != 'running'`);
  }

  /** 按 id 批量删除任务（执行中的任务不允许删，由调用方过滤）。 */
  async deleteTasks(ids) {
    await this.ready;
    const list = (Array.isArray(ids) ? ids : [ids])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!list.length) return 0;
    const { rowCount } = await this.#query(
      `DELETE FROM dl_batch_tasks WHERE id = ANY($1::int[]) AND status != 'running'`,
      [list],
    );
    return rowCount || 0;
  }

  // ---------- 飞书 → 豆包 绑定 ----------

  async upsertBinding(b) {
    await this.ready;
    const feishuUserId = String(b.feishuUserId || '');
    if (!feishuUserId || !b.doubaoUserId) return false;
    await this.#query(`
      INSERT INTO dl_feishu_doubao_bindings (feishu_user_id, doubao_user_id, phone, source, created_at)
      VALUES (@feishu_user_id, @doubao_user_id, @phone, @source, @created_at)
      ON CONFLICT(feishu_user_id) DO UPDATE SET
        doubao_user_id=excluded.doubao_user_id,
        phone=CASE WHEN excluded.phone != '' THEN excluded.phone ELSE dl_feishu_doubao_bindings.phone END,
        source=excluded.source,
        created_at=excluded.created_at
    `, {
      feishu_user_id: feishuUserId,
      doubao_user_id: String(b.doubaoUserId),
      phone: b.phone || '',
      source: b.source || 'auto_scan',
      created_at: Date.now(),
    });
    return true;
  }

  async listBindings() {
    await this.ready;
    const { rows } = await this.#query(
      'SELECT * FROM dl_feishu_doubao_bindings ORDER BY created_at DESC',
    );
    return rows.map((r) => ({
      feishuUserId: r.feishu_user_id,
      doubaoUserId: r.doubao_user_id,
      phone: r.phone,
      source: r.source,
      createdAt: r.created_at,
    }));
  }

  // ---------- 视频生成任务 ----------

  async insertVideoTask(t) {
    await this.ready;
    const now = Date.now();
    const r = await this.#query(`
      INSERT INTO dl_video_tasks
        (task_key, title, status, stage, progress, submitter, account_id, prompt,
         materials, model, params, estimated_seconds, actual_seconds, output_url,
         thumbnail_url, resolution, duration_seconds, logs, stage_history, error,
         retry_count, max_retries, started_at, finished_at, created_at, updated_at)
      VALUES
        (@task_key, @title, @status, @stage, @progress, @submitter, @account_id, @prompt,
         @materials, @model, @params, @estimated_seconds, @actual_seconds, @output_url,
         @thumbnail_url, @resolution, @duration_seconds, @logs, @stage_history, @error,
         @retry_count, @max_retries, @started_at, @finished_at, @created_at, @updated_at)
      RETURNING id
    `, {
      task_key: t.taskKey || '',
      title: t.title || '',
      status: t.status || 'queued',
      stage: t.stage || 'queued',
      progress: t.progress || 0,
      submitter: t.submitter || '',
      account_id: t.accountId || '',
      prompt: t.prompt || '',
      materials: JSON.stringify(t.materials || []),
      model: t.model || '',
      params: JSON.stringify(t.params || {}),
      estimated_seconds: t.estimatedSeconds || 0,
      actual_seconds: t.actualSeconds || 0,
      output_url: t.outputUrl || '',
      thumbnail_url: t.thumbnailUrl || '',
      resolution: t.resolution || '',
      duration_seconds: t.durationSeconds || 0,
      logs: JSON.stringify(t.logs || []),
      stage_history: JSON.stringify(t.stageHistory || []),
      error: t.error || '',
      retry_count: t.retryCount || 0,
      max_retries: t.maxRetries == null ? 3 : t.maxRetries,
      started_at: t.startedAt || null,
      finished_at: t.finishedAt || null,
      created_at: t.createdAt || now,
      updated_at: now,
    });
    this._videoStatsCache = null;
    this._videoListCache = null;
    return r.rows[0].id;
  }

  async updateVideoTask(id, patch) {
    await this.ready;
    const fields = {
      taskKey: 'task_key',
      title: 'title',
      status: 'status',
      stage: 'stage',
      progress: 'progress',
      submitter: 'submitter',
      accountId: 'account_id',
      prompt: 'prompt',
      materials: 'materials',
      model: 'model',
      params: 'params',
      estimatedSeconds: 'estimated_seconds',
      actualSeconds: 'actual_seconds',
      outputUrl: 'output_url',
      thumbnailUrl: 'thumbnail_url',
      resolution: 'resolution',
      durationSeconds: 'duration_seconds',
      logs: 'logs',
      stageHistory: 'stage_history',
      error: 'error',
      retryCount: 'retry_count',
      maxRetries: 'max_retries',
      startedAt: 'started_at',
      finishedAt: 'finished_at',
      assignedNodeId: 'assigned_node_id',
      assignedAt: 'assigned_at',
      leaseUntil: 'lease_until',
      triedAccounts: 'tried_accounts',
    };
    const jsonKeys = new Set(['materials', 'params', 'logs', 'stageHistory', 'triedAccounts']);
    const sets = [];
    const vals = { id, updated_at: Date.now() };
    for (const [key, column] of Object.entries(fields)) {
      if (!(key in patch)) continue;
      sets.push(`${column} = @${column}`);
      vals[column] = jsonKeys.has(key) ? JSON.stringify(patch[key] ?? (key === 'params' ? {} : [])) : patch[key];
    }
    if (!sets.length) return false;
    const r = await this.#query(
      `UPDATE dl_video_tasks SET ${sets.join(', ')}, updated_at = @updated_at WHERE id = @id`, vals,
    );
    if (r.rowCount > 0) {
      this._videoStatsCache = null;
      this._videoListCache = null;
    }
    return r.rowCount > 0;
  }

  async listVideoTasks({ status, stage, submitter, q, limit = 100, offset = 0, viewStatus } = {}) {
    await this.ready;
    const where = [];
    const vals = {};
    if (status) {
      where.push('t.status = @status');
      vals.status = status;
    }
    if (stage) {
      where.push('t.stage = @stage');
      vals.stage = stage;
    }
    // 对外固定六种状态：筛选与统计共用同一条 CASE，保证和前端展示口径逐字一致。
    if (viewStatus && VIEW_STATUS_KEYS.includes(viewStatus)) {
      where.push(`(${VIEW_STATUS_CASE.replace(/\b(status|stage)\b/g, 't.$1')}) = @viewStatus`);
      vals.viewStatus = viewStatus;
    }
    if (submitter) {
      where.push('t.submitter = @submitter');
      vals.submitter = submitter;
    }
    if (q) {
      // PG 的 LIKE 区分大小写，用 ILIKE 对齐 SQLite 的行为
      where.push('(t.title ILIKE @q OR t.task_key ILIKE @q OR t.prompt ILIKE @q OR t.submitter ILIKE @q)');
      vals.q = `%${q}%`;
    }
    const lim = Number(limit) || 100;
    const off = Number(offset) || 0;
    const cacheKey = `${status || ''}|${stage || ''}|${viewStatus || ''}|${submitter || ''}|${q || ''}|${lim}|${off}`;
    const now = Date.now();
    if (this._videoListCache && this._videoListCache.key === cacheKey && (now - this._videoListCache.at) < 5000) {
      return this._videoListCache.data;
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const listColumns = 't.id, t.task_key, t.title, t.status, t.stage, t.progress, t.submitter, t.account_id, '
      + 't.assigned_node_id, t.assigned_at, t.lease_until, t.tried_accounts, '
      + 't.model, '
      + "CASE WHEN left(COALESCE(t.params, ''), 1) = '{' THEN t.params::jsonb #>> '{extra,oss,url}' ELSE NULL END AS join_oss_url, "
      + 't.estimated_seconds, t.actual_seconds, t.output_url, t.thumbnail_url, t.resolution, '
      + 't.duration_seconds, t.retry_count, t.max_retries, t.started_at, t.finished_at, t.created_at, t.updated_at, '
      + "COALESCE(a.name, '') AS join_account_name, COALESCE(NULLIF(a.phone, ''), a.mobile, '') AS join_account_phone, "
      + '(a.acc_id IS NOT NULL) AS join_account_found, '
      + 'COUNT(*) OVER()::int AS __total';
    const listRes = await this.#query(
      `SELECT ${listColumns}
       FROM dl_video_tasks t
       LEFT JOIN dl_doubao_accounts a ON a.acc_id = t.account_id
       ${clause}
       ORDER BY t.created_at DESC, t.id DESC LIMIT @limit OFFSET @offset`,
      { ...vals, limit: lim, offset: off },
    );
    const total = listRes.rows.length > 0 ? Number(listRes.rows[0].__total || 0) : 0;
    const data = { total, tasks: listRes.rows.map((r) => rowToVideoTask(r, { summary: true })) };
    this._videoListCache = { key: cacheKey, at: now, data };
    return data;
  }

  /** 轻量取提交人去选项，避免 meta 接口把整张任务表读进内存。 */
  async videoTaskSubmitters() {
    await this.ready;
    const { rows } = await this.#query(
      "SELECT DISTINCT submitter FROM dl_video_tasks WHERE submitter IS NOT NULL AND submitter != '' ORDER BY submitter",
    );
    return rows.map((r) => r.submitter).sort();
  }

  async getVideoTask(idOrKey) {
    await this.ready;
    const key = String(idOrKey || '');
    const { rows } = /^\d+$/.test(key)
      ? await this.#query('SELECT * FROM dl_video_tasks WHERE id = $1', [Number(key)])
      : await this.#query('SELECT * FROM dl_video_tasks WHERE task_key = $1', [key]);
    return rows[0] ? rowToVideoTask(rows[0]) : null;
  }

  async deleteVideoTask(id) {
    await this.ready;
    const r = await this.#query('DELETE FROM dl_video_tasks WHERE id = $1', [Number(id)]);
    if (r.rowCount > 0) {
      this._videoStatsCache = null;
      this._videoListCache = null;
    }
    return r.rowCount > 0;
  }

  /**
   * 幂等查重：找出「同一提示词 + 同一模型」且尚未终结的任务，供创建时合并。
   * 只用 prompt/model 做粗过滤（走索引），关键参数签名由调用方比对 ——
   * params 里含 extra（执行账号快照、convId 等运行时字段），直接等值比较会误判。
   */
  async findReusableVideoTasks({ prompt, model, limit = 8 }) {
    await this.ready;
    const { rows } = await this.#query(
      `SELECT * FROM dl_video_tasks
        WHERE prompt = $1 AND model = $2 AND stage NOT IN ('done', 'archived')
        ORDER BY id DESC LIMIT $3`,
      [String(prompt || ''), String(model || ''), Math.max(1, Number(limit) || 8)],
    );
    return rows.map(rowToVideoTask);
  }

  /** 清空全部视频任务（用户显式要求时使用；不触碰生成文件与账号数据）。 */
  async clearVideoTasks() {
    await this.ready;
    const r = await this.#query('DELETE FROM dl_video_tasks');
    this._videoStatsCache = null;
    this._videoListCache = null;
    return Number(r.rowCount) || 0;
  }

  async videoTaskStats() {
    await this.ready;
    const now = Date.now();
    const todayTs = startOfToday();
    // 5 秒写失效短缓存（任何增删改立刻清缓存，自动刷新轮询零 DB 往返）
    if (this._videoStatsCache && this._videoStatsCache.todayTs === todayTs && (now - this._videoStatsCache.at) < 5000) {
      return this._videoStatsCache.data;
    }
    // 单条聚合 SQL + 复合覆盖索引 (status, stage, created_at)：
    // 一次索引扫描替代原来的 5 次全表扫描与 5 次远程 PG 往返。
    const { rows } = await this.#query(
      `SELECT
         status,
         stage,
         (${VIEW_STATUS_CASE}) AS view_status,
         COUNT(*)::int AS n,
         COUNT(*) FILTER (WHERE created_at >= $1)::int AS today_n
       FROM dl_video_tasks
       GROUP BY status, stage, (${VIEW_STATUS_CASE})`,
      [todayTs],
    );

    const byStatus = {};
    const byStage = {};
    const byViewStatus = Object.fromEntries(VIEW_STATUS_KEYS.map((k) => [k, 0]));
    let totalCount = 0;
    let todayCount = 0;

    for (const r of rows) {
      const n = Number(r.n) || 0;
      const tn = Number(r.today_n) || 0;
      totalCount += n;
      todayCount += tn;
      if (r.status) byStatus[r.status] = (byStatus[r.status] || 0) + n;
      if (r.stage) byStage[r.stage] = (byStage[r.stage] || 0) + n;
      if (r.view_status && r.view_status in byViewStatus) {
        byViewStatus[r.view_status] += n;
      }
    }

    const data = {
      total: totalCount,
      today: todayCount,
      byViewStatus,
      inProgress: Math.max(0, totalCount - (byViewStatus.success || 0) - (byViewStatus.failed || 0) - (byViewStatus.unassigned || 0) - (byStatus.canceled || 0)),
      byStatus,
      byStage,
    };
    this._videoStatsCache = { at: now, todayTs, data };
    return data;
  }

  // ---------- 多机集群节点、绑定、统一调度与防膨胀清理 ----------

  async countClusterNodes() {
    await this.ready;
    const r = await this.#query('SELECT COUNT(*)::int AS n FROM dl_cluster_nodes');
    return Number(r.rows[0]?.n || 0);
  }

  /** 获取账号表与运行态全局摘要（含停用数、绑定哈希与运行态更新时间），消除跨机器时钟偏差导致换绑/停用不同步。 */
  async getDoubaoAccountSyncDigest() {
    await this.ready;
    const r = await this.#query(
      `SELECT COUNT(*)::int AS total,
              COALESCE(MAX(updated_at), 0)::bigint AS max_updated,
              COALESCE(SUM(updated_at % 1000000000), 0)::bigint AS sum_updated,
              COUNT(*) FILTER (WHERE invalid = 1)::int AS invalid_count,
              COUNT(*) FILTER (WHERE disabled = 1)::int AS disabled_count,
              COALESCE(hashtext(string_agg(
                COALESCE(acc_id, '') || ':' || COALESCE(bound_node_id, '') || ':' || COALESCE(disabled, 0)::text || ':' || COALESCE(invalid, 0)::text || ':' || COALESCE(watermark_status, ''),
                ',' ORDER BY acc_id
              )), 0)::int AS state_hash,
              (SELECT COALESCE(MAX(updated_at), 0)::bigint FROM dl_account_runtime_state) AS runtime_max_updated
       FROM dl_doubao_accounts`,
    );
    const row = r.rows[0] || {};
    return {
      total: Number(row.total || 0),
      maxUpdatedAt: Number(row.max_updated || 0),
      sumUpdated: Number(row.sum_updated || 0),
      invalidCount: Number(row.invalid_count || 0),
      disabledCount: Number(row.disabled_count || 0),
      stateHash: Number(row.state_hash || 0),
      runtimeMaxUpdated: Number(row.runtime_max_updated || 0),
    };
  }

  /** 首次迁移旧 dl_settings 大 JSON 到按 acc_id 分片的 dl_account_runtime_state，并返回全部状态。 */
  async loadAccountRuntimeStates() {
    await this.ready;
    let { rows } = await this.#query('SELECT acc_id, profile, nurture, health FROM dl_account_runtime_state');
    if (rows.length === 0) {
      const [legacyProf, legacyNurt, legacyHealth] = await Promise.all([
        this.getSetting('account_profiles', {}),
        this.getSetting('nurture_state', {}),
        this.getSetting('account_health_stats', {}),
      ]);
      const allIds = new Set([
        ...Object.keys(legacyProf && typeof legacyProf === 'object' ? legacyProf : {}),
        ...Object.keys(legacyNurt && typeof legacyNurt === 'object' ? legacyNurt : {}),
        ...Object.keys(legacyHealth && typeof legacyHealth === 'object' ? legacyHealth : {}),
      ]);
      const now = Date.now();
      for (const accId of allIds) {
        if (!accId) continue;
        await this.#query(
          `INSERT INTO dl_account_runtime_state (acc_id, profile, nurture, health, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (acc_id) DO NOTHING`,
          [
            String(accId),
            JSON.stringify(legacyProf?.[accId] || {}),
            JSON.stringify(legacyNurt?.[accId] || {}),
            JSON.stringify(legacyHealth?.[accId] || {}),
            now,
          ],
        ).catch(() => {});
      }
      if (allIds.size > 0) {
        rows = (await this.#query('SELECT acc_id, profile, nurture, health FROM dl_account_runtime_state')).rows;
      }
    }
    const profiles = {};
    const nurtureStates = {};
    const healthStats = {};
    for (const r of rows) {
      const id = String(r.acc_id || '');
      if (!id) continue;
      const p = safeParse(r.profile, {});
      const n = safeParse(r.nurture, {});
      const h = safeParse(r.health, {});
      if (p && Object.keys(p).length) profiles[id] = p;
      if (n && Object.keys(n).length) nurtureStates[id] = n;
      if (h && Object.keys(h).length) healthStats[id] = h;
    }
    return { profiles, nurtureStates, healthStats };
  }

  /** 增量拉取 updated_at >= sinceMs 的运行态行（单次查询供 inspector/nurture/health 三模块共用，减少 98% PG 流量）。 */
  async loadAccountRuntimeStatesSince(sinceMs = 0) {
    await this.ready;
    const cutoff = Math.max(0, Number(sinceMs) || 0);
    if (cutoff <= 0) {
      const full = await this.loadAccountRuntimeStates();
      return { ...full, incremental: false };
    }
    const { rows } = await this.#query(
      'SELECT acc_id, profile, nurture, health FROM dl_account_runtime_state WHERE updated_at >= $1',
      [cutoff],
    );
    const profiles = {};
    const nurtureStates = {};
    const healthStats = {};
    for (const r of rows) {
      const id = String(r.acc_id || '');
      if (!id) continue;
      const p = safeParse(r.profile, {});
      const n = safeParse(r.nurture, {});
      const h = safeParse(r.health, {});
      if (p && Object.keys(p).length) profiles[id] = p;
      if (n && Object.keys(n).length) nurtureStates[id] = n;
      if (h && Object.keys(h).length) healthStats[id] = h;
    }
    return { profiles, nurtureStates, healthStats, incremental: true, rowCount: rows.length };
  }

  /** 按账号粒度原子更新运行态单列，多机并发写互不覆盖。 */
  async upsertAccountRuntimeField(accId, field, value) {
    await this.ready;
    if (!['profile', 'nurture', 'health'].includes(field)) {
      throw new Error(`非法 runtime field: ${field}`);
    }
    const id = String(accId || '');
    if (!id) return;
    const now = Date.now();
    const json = JSON.stringify(value && typeof value === 'object' ? value : {});
    await this.#query(
      `INSERT INTO dl_account_runtime_state (acc_id, ${field}, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (acc_id) DO UPDATE SET ${field} = EXCLUDED.${field}, updated_at = EXCLUDED.updated_at`,
      [id, json, now],
    );
  }

  async deleteOrphanAccountRuntimeStates() {
    await this.ready;
    const r = await this.#query(
      `DELETE FROM dl_account_runtime_state r
       WHERE NOT EXISTS (SELECT 1 FROM dl_doubao_accounts a WHERE a.acc_id = r.acc_id)`,
    ).catch(() => ({ rowCount: 0 }));
    return Number(r.rowCount || 0);
  }

  /** 单节点 IP 熔断读写（按 nodeId 独立 key 存储，多机互不覆盖）。 */
  async getNodeCircuit(nodeId) {
    await this.ready;
    const key = `cluster_node_circuit:${String(nodeId)}`;
    return this.getSetting(key, { events: [], circuitUntil: 0 });
  }

  async saveNodeCircuit(nodeId, circuitObj) {
    await this.ready;
    const key = `cluster_node_circuit:${String(nodeId)}`;
    return this.setSetting(key, circuitObj || { events: [], circuitUntil: 0 });
  }

  async listNodeCircuits() {
    await this.ready;
    const r = await this.#query(`SELECT key, value FROM dl_settings WHERE key LIKE 'cluster_node_circuit:%'`);
    const out = {};
    for (const row of r.rows) {
      const nid = String(row.key || '').replace(/^cluster_node_circuit:/, '');
      if (nid) out[nid] = safeParse(row.value, { events: [], circuitUntil: 0 });
    }
    return out;
  }

  /** 调度专用的待分配任务列表（不受分页缓存与小 limit 阻塞：重试优先、先到先得）。 */
  async listUnassignedVideoTasks(limit = 50) {
    await this.ready;
    const { rows } = await this.#query(
      `SELECT id, task_key, title, status, stage, progress, submitter, account_id,
              assigned_node_id, assigned_at, lease_until, tried_accounts,
              model, params, estimated_seconds, actual_seconds, output_url, thumbnail_url,
              resolution, duration_seconds, retry_count, max_retries, started_at, finished_at,
              created_at, updated_at
       FROM dl_video_tasks
       WHERE status = 'unassigned'
       ORDER BY retry_count DESC, created_at ASC, id ASC
       LIMIT $1`,
      [Math.max(1, Math.min(200, Number(limit) || 50))],
    );
    return rows.map((r) => rowToVideoTask(r, { summary: true }));
  }

  /** 调度专用的实时在途任务占槽查询（绕过列表 5s 缓存且不截断 100 条）。 */
  async listActiveVideoTasksForDispatch() {
    await this.ready;
    const { rows } = await this.#query(
      `SELECT id, account_id, assigned_node_id, status, stage, model
       FROM dl_video_tasks
       WHERE status IN ('queued', 'running')`,
    );
    return rows.map((r) => ({
      id: r.id,
      accountId: String(r.account_id || ''),
      assignedNodeId: String(r.assigned_node_id || ''),
      status: r.status,
      stage: r.stage,
      model: r.model || '',
    }));
  }

  /** 自动编排轮询专用轻量查询：只查 queued/running/waiting 且归属本机（或 Leader 兜底未指派）的任务。 */
  async listDrivableVideoTasks({ nodeId = '', isLeader = false, limit = 100 } = {}) {
    await this.ready;
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const nid = String(nodeId || '');
    const listColumns = 'id, task_key, title, status, stage, progress, submitter, account_id, '
      + 'assigned_node_id, assigned_at, lease_until, tried_accounts, '
      + 'model, params, estimated_seconds, actual_seconds, output_url, thumbnail_url, resolution, '
      + 'duration_seconds, retry_count, max_retries, started_at, finished_at, created_at, updated_at';
    const { rows } = await this.#query(
      `SELECT ${listColumns}
       FROM dl_video_tasks
       WHERE status IN ('queued', 'running', 'waiting')
         AND (
           ($1 <> '' AND assigned_node_id = $1)
           OR ($2::boolean AND (assigned_node_id IS NULL OR assigned_node_id = ''))
         )
       ORDER BY created_at ASC, id ASC
       LIMIT $3`,
      [nid, Boolean(isLeader), lim],
    );
    return rows.map((r) => rowToVideoTask(r, { summary: true }));
  }

  async upsertClusterNode(node) {
    await this.ready;
    const now = Date.now();
    await this.#query(`
      INSERT INTO dl_cluster_nodes
        (node_id, node_name, host_info, status, enabled, max_concurrency, max_accounts,
         running_count, bound_account_count, is_leader, first_seen_at, last_heartbeat_at, updated_at)
      VALUES
        (@node_id, @node_name, @host_info, @status, @enabled, @max_concurrency, @max_accounts,
         @running_count, @bound_account_count, @is_leader, @now, @now, @now)
      ON CONFLICT (node_id) DO UPDATE SET
        host_info           = EXCLUDED.host_info,
        status              = CASE WHEN dl_cluster_nodes.status = 'draining' THEN 'draining' ELSE EXCLUDED.status END,
        running_count       = EXCLUDED.running_count,
        bound_account_count = EXCLUDED.bound_account_count,
        is_leader           = EXCLUDED.is_leader,
        last_heartbeat_at   = EXCLUDED.last_heartbeat_at,
        updated_at          = EXCLUDED.updated_at
    `, {
      node_id: String(node.nodeId),
      node_name: String(node.nodeName || node.nodeId),
      host_info: JSON.stringify(node.hostInfo || {}),
      status: String(node.status || 'online'),
      enabled: Boolean(node.enabled),
      max_concurrency: Math.max(1, Number(node.maxConcurrency) || 8),
      max_accounts: Math.max(1, Number(node.maxAccounts) || 10),
      running_count: Math.max(0, Number(node.runningCount) || 0),
      bound_account_count: Math.max(0, Number(node.boundAccountCount) || 0),
      is_leader: Boolean(node.isLeader),
      now,
    });
    return this.getClusterNode(node.nodeId);
  }

  async getClusterNode(nodeId) {
    await this.ready;
    const r = await this.#query('SELECT * FROM dl_cluster_nodes WHERE node_id = $1', [String(nodeId || '')]);
    return r.rows[0] ? rowToClusterNode(r.rows[0]) : null;
  }

  async listClusterNodes() {
    await this.ready;
    const r = await this.#query('SELECT * FROM dl_cluster_nodes ORDER BY first_seen_at ASC, node_id ASC');
    return r.rows.map(rowToClusterNode);
  }

  async updateClusterNode(nodeId, patch = {}) {
    await this.ready;
    const sets = [];
    const vals = { node_id: String(nodeId), updated_at: Date.now() };
    if ('nodeName' in patch) { sets.push('node_name = @node_name'); vals.node_name = String(patch.nodeName || '').trim(); }
    if ('remark' in patch) { sets.push('remark = @remark'); vals.remark = String(patch.remark || '').trim().slice(0, 80); }
    if ('enabled' in patch) { sets.push('enabled = @enabled'); vals.enabled = Boolean(patch.enabled); }
    if ('status' in patch && ['online', 'draining', 'offline'].includes(patch.status)) {
      sets.push('status = @status');
      vals.status = patch.status;
    }
    if ('maxConcurrency' in patch) {
      sets.push('max_concurrency = @max_concurrency');
      vals.max_concurrency = Math.max(1, Math.min(10, Math.round(Number(patch.maxConcurrency) || 1)));
    }
    if ('maxAccounts' in patch) {
      sets.push('max_accounts = @max_accounts');
      vals.max_accounts = Math.max(1, Math.min(500, Math.round(Number(patch.maxAccounts) || 10)));
    }
    if (!sets.length) return this.getClusterNode(nodeId);
    await this.#query(`UPDATE dl_cluster_nodes SET ${sets.join(', ')}, updated_at = @updated_at WHERE node_id = @node_id`, vals);
    return this.getClusterNode(nodeId);
  }

  async deleteClusterNode(nodeId) {
    await this.ready;
    const r = await this.#query('DELETE FROM dl_cluster_nodes WHERE node_id = $1', [String(nodeId)]);
    return r.rowCount > 0;
  }

  async setDoubaoAccountNode(accId, nodeId, nodeName = '', { isFailover = false } = {}) {
    await this.ready;
    const now = Date.now();
    if (isFailover) {
      await this.#query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = CASE WHEN (home_node_id IS NULL OR home_node_id = '') THEN COALESCE(bound_node_id, '') ELSE home_node_id END,
             home_node_name = CASE WHEN (home_node_id IS NULL OR home_node_id = '') THEN COALESCE(bound_node_name, '') ELSE home_node_name END,
             bound_node_id = $1,
             bound_node_name = $2,
             bound_at = $3,
             failover_active = TRUE,
             updated_at = $3
         WHERE acc_id = $4`,
        [String(nodeId || ''), String(nodeName || ''), now, String(accId)],
      );
    } else {
      await this.#query(
        `UPDATE dl_doubao_accounts
         SET bound_node_id = $1, bound_node_name = $2, bound_at = $3,
             home_node_id = $1, home_node_name = $2, failover_active = FALSE,
             updated_at = $3
         WHERE acc_id = $4`,
        [String(nodeId || ''), String(nodeName || ''), now, String(accId)],
      );
    }
  }

  async claimUnboundDoubaoAccounts(nodeId, nodeName = '') {
    await this.ready;
    const now = Date.now();
    const r = await this.#query(
      `UPDATE dl_doubao_accounts
       SET bound_node_id = $1, bound_node_name = $2, bound_at = $3,
           home_node_id = $1, home_node_name = $2, failover_active = FALSE,
           updated_at = $3
       WHERE (bound_node_id IS NULL OR bound_node_id = '')`,
      [String(nodeId), String(nodeName || nodeId), now],
    );
    return Number(r.rowCount || 0);
  }

  async countBoundAccountsByNode(nodeId = '') {
    await this.ready;
    if (nodeId) {
      const r = await this.#query(
        'SELECT COUNT(*)::int AS n FROM dl_doubao_accounts WHERE bound_node_id = $1 AND (invalid IS NULL OR invalid = 0) AND (disabled IS NULL OR disabled = 0)',
        [String(nodeId)],
      );
      return Number(r.rows[0]?.n || 0);
    }
    const r = await this.#query(
      `SELECT COALESCE(bound_node_id, '') AS node_id, COUNT(*)::int AS n
       FROM dl_doubao_accounts WHERE (invalid IS NULL OR invalid = 0) AND (disabled IS NULL OR disabled = 0)
       GROUP BY COALESCE(bound_node_id, '')`,
    );
    return Object.fromEntries(r.rows.map((x) => [x.node_id, Number(x.n)]));
  }

  /** 原子抢占 / 续约 Leader 租约（dl_settings.cluster_leader_lease）。 */
  async tryAcquireLeaderLease(nodeId, ttlMs = 30_000) {
    await this.ready;
    const now = Date.now();
    const leaseUntil = now + ttlMs;
    const key = 'cluster_leader_lease';
    const nextVal = JSON.stringify({ leaderId: String(nodeId), leaseUntil, updatedAt: now });
    // 先确保键存在
    await this.#query(
      `INSERT INTO dl_settings (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
      [key, nextVal, now],
    );
    // 原子更新：仅当当前已是自己，或原租约已过期时抢占成功
    const r = await this.#query(`
      UPDATE dl_settings
      SET value = $1, updated_at = $2
      WHERE key = $3
        AND (
          (value::jsonb ->> 'leaderId') = $4
          OR COALESCE((value::jsonb ->> 'leaseUntil')::bigint, 0) < $2
        )
      RETURNING value
    `, [nextVal, now, key, String(nodeId)]);
    return r.rowCount > 0;
  }

  /** 原子分配待分配任务（防多实例重复派单）。 */
  async assignVideoTaskAtomic(taskId, { accountId, assignedNodeId, leaseUntil }) {
    await this.ready;
    const now = Date.now();
    const r = await this.#query(`
      UPDATE dl_video_tasks
      SET status = 'queued', stage = 'queued',
          account_id = $1, assigned_node_id = $2, assigned_at = $3, lease_until = $4, updated_at = $3
      WHERE id = $5 AND status = 'unassigned'
      RETURNING id
    `, [String(accountId || ''), String(assignedNodeId || ''), now, Number(leaseUntil || 0), Number(taskId)]);
    if (r.rowCount > 0) {
      this._videoStatsCache = null;
      this._videoListCache = null;
    }
    return r.rowCount > 0;
  }

  async renewTaskLease(taskId, nodeId, leaseUntil) {
    await this.ready;
    const r = await this.#query(
      `UPDATE dl_video_tasks SET lease_until = $1, updated_at = $2 WHERE id = $3 AND assigned_node_id = $4 AND status IN ('queued','running')`,
      [Number(leaseUntil), Date.now(), Number(taskId), String(nodeId)],
    );
    return r.rowCount > 0;
  }

  async listExpiredLeaseTasks(now = Date.now()) {
    await this.ready;
    const r = await this.#query(
      `SELECT id, task_key, assigned_node_id, account_id, retry_count, max_retries, tried_accounts
       FROM dl_video_tasks
       WHERE assigned_node_id IS NOT NULL AND assigned_node_id != ''
         AND status IN ('queued','running')
         AND lease_until > 0 AND lease_until < $1
       LIMIT 30`,
      [now],
    );
    return r.rows;
  }

  async enqueueNodeCommand({ targetNodeId, accountId = '', action, payload = {} }) {
    await this.ready;
    const now = Date.now();
    const r = await this.#query(
      `INSERT INTO dl_node_commands (target_node_id, account_id, action, payload, status, created_at)
       VALUES ($1, $2, $3, $4, 'pending', $5) RETURNING id`,
      [String(targetNodeId), String(accountId), String(action), JSON.stringify(payload || {}), now],
    );
    return Number(r.rows[0].id);
  }

  async claimPendingNodeCommands(nodeId, limit = 5) {
    await this.ready;
    const r = await this.#query(
      `UPDATE dl_node_commands SET status = 'running'
       WHERE id IN (
         SELECT id FROM dl_node_commands
         WHERE target_node_id = $1 AND status = 'pending'
         ORDER BY id ASC LIMIT $2
       )
       RETURNING *`,
      [String(nodeId), limit],
    );
    return r.rows.map((x) => ({
      id: x.id,
      targetNodeId: x.target_node_id,
      accountId: x.account_id,
      action: x.action,
      payload: safeParse(x.payload, {}),
      createdAt: Number(x.created_at || 0),
    }));
  }

  async finishNodeCommand(id, { status = 'done', result = {}, error = '' }) {
    await this.ready;
    await this.#query(
      `UPDATE dl_node_commands SET status = $1, result = $2, error = $3, finished_at = $4 WHERE id = $5`,
      [String(status), JSON.stringify(result || {}), String(error || ''), Date.now(), Number(id)],
    );
  }

  async getNodeCommand(id) {
    await this.ready;
    const r = await this.#query('SELECT * FROM dl_node_commands WHERE id = $1', [Number(id)]);
    if (!r.rows[0]) return null;
    const x = r.rows[0];
    return {
      id: x.id,
      targetNodeId: x.target_node_id,
      accountId: x.account_id,
      action: x.action,
      status: x.status,
      result: safeParse(x.result, {}),
      error: x.error || '',
      createdAt: Number(x.created_at || 0),
      finishedAt: Number(x.finished_at || 0),
    };
  }

  /** 防膨胀：定期清理过期跨机指令、配额流水、已完成视频/接码任务、过期会话与陈旧设备状态。 */
  async cleanupExpiredData(now = Date.now(), options = {}) {
    await this.ready;
    const taskRetentionDays = Number(options.videoTaskRetentionDays ?? 14);
    const cmdCut = now - 7 * 86_400_000;
    const ledgerCut = now - 30 * 86_400_000;
    const blockCut = now - 7 * 86_400_000;
    const deviceCut = now - 90 * 86_400_000;
    const taskCut = taskRetentionDays > 0 ? now - taskRetentionDays * 86_400_000 : 0;

    const smsCut = now - 30 * 86_400_000;
    const queries = [
      this.#query(`DELETE FROM dl_node_commands WHERE status IN ('done','failed') AND created_at < $1`, [cmdCut]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_video_quota_ledger WHERE created_at < $1`, [ledgerCut]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_video_quota_blocks WHERE blocked_until < $1`, [blockCut]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_user_sessions WHERE expires_at < $1`, [now]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_device_states WHERE updated_at IS NOT NULL AND updated_at < $1`, [deviceCut]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_sms_list_items WHERE status NOT IN ('queued','running','retry_slow') AND created_at < $1`, [smsCut]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_sms_list_jobs WHERE status NOT IN ('queued','running') AND created_at < $1`, [smsCut]).catch(() => ({ rowCount: 0 })),
      this.#query(`DELETE FROM dl_sms_batch_tasks WHERE status NOT IN ('queued','running') AND created_at < $1`, [smsCut]).catch(() => ({ rowCount: 0 })),
    ];
    if (taskCut > 0) {
      queries.push(
        this.#query(`DELETE FROM dl_video_tasks WHERE status IN ('done','success','failed','canceled','cancelled') AND updated_at IS NOT NULL AND updated_at < $1`, [taskCut]).catch(() => ({ rowCount: 0 })),
        this.#query(`DELETE FROM dl_batch_tasks WHERE status != 'running' AND updated_at IS NOT NULL AND updated_at < $1`, [taskCut]).catch(() => ({ rowCount: 0 })),
      );
    }
    const results = await Promise.all(queries);
    const [c1, c2, c3, c4, c5, c8, c9, c10, c6, c7] = results;
    return {
      commandsDeleted: Number(c1?.rowCount || 0),
      quotaLedgerDeleted: Number(c2?.rowCount || 0),
      quotaBlocksDeleted: Number(c3?.rowCount || 0),
      sessionsDeleted: Number(c4?.rowCount || 0),
      deviceStatesDeleted: Number(c5?.rowCount || 0),
      videoTasksDeleted: Number(c6?.rowCount || 0),
      batchTasksDeleted: Number(c7?.rowCount || 0) + Number(c8?.rowCount || 0) + Number(c9?.rowCount || 0) + Number(c10?.rowCount || 0),
    };
  }

  // ---------- 系统登录用户与会话管理（密文 scrypt + SHA-256 令牌） ----------

  async authenticateUser(username, password) {
    await this.ready;
    const uname = String(username || '').trim();
    if (!uname || !password) return null;
    const r = await this.#query('SELECT * FROM dl_users WHERE username = $1', [uname]);
    const user = r.rows[0];
    if (!user || !user.enabled) return null;
    if (!verifyPassword(password, user.password_hash)) return null;
    const now = Date.now();
    await this.#query('UPDATE dl_users SET last_login_at = $1, updated_at = $1 WHERE id = $2', [now, user.id]).catch(() => {});
    return {
      id: user.id,
      username: user.username,
      role: user.role || 'admin',
      displayName: user.display_name || user.username,
    };
  }

  async changeUserPassword(username, oldPassword, newPassword) {
    await this.ready;
    const user = await this.authenticateUser(username, oldPassword);
    if (!user) return { ok: false, error: '原密码不正确' };
    if (String(newPassword || '').length < 6) return { ok: false, error: '新密码长度不能少于 6 位' };
    const now = Date.now();
    await this.#query(
      'UPDATE dl_users SET password_hash = $1, updated_at = $2 WHERE id = $3',
      [hashPassword(newPassword), now, user.id],
    );
    return { ok: true };
  }

  async createUserSession({ userId, username, role = 'admin', ttlMs = 7 * 86_400_000 }) {
    await this.ready;
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(token);
    const now = Date.now();
    const expiresAt = now + ttlMs;
    await this.#query(
      `INSERT INTO dl_user_sessions (token_hash, user_id, username, role, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tokenHash, Number(userId), String(username), String(role), expiresAt, now],
    );
    return { token, expiresAt };
  }

  async getUserSession(token) {
    await this.ready;
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const r = await this.#query(
      `SELECT s.*, u.display_name, u.enabled
       FROM dl_user_sessions s
       JOIN dl_users u ON u.id = s.user_id
       WHERE s.token_hash = $1`,
      [tokenHash],
    );
    const row = r.rows[0];
    if (!row || !row.enabled || Number(row.expires_at) <= Date.now()) {
      if (row) await this.#query('DELETE FROM dl_user_sessions WHERE token_hash = $1', [tokenHash]).catch(() => {});
      return null;
    }
    return {
      userId: Number(row.user_id),
      username: row.username,
      role: row.role || 'admin',
      displayName: row.display_name || row.username,
      expiresAt: Number(row.expires_at),
    };
  }

  async deleteUserSession(token) {
    await this.ready;
    if (!token) return;
    await this.#query('DELETE FROM dl_user_sessions WHERE token_hash = $1', [hashSessionToken(token)]).catch(() => {});
  }

  // ---------- 视频生成配额台账 ----------

  /**
   * 事务执行器：配额预留需要「查余量 + 写入预留」原子化，
   * 配合 pg_advisory_xact_lock 防止并发任务同时抢到最后一个名额。
   */
  async transaction(fn) {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 连接已断 */ }
      throw err;
    } finally {
      client.release();
    }
    // 存量已绑定账号补齐 home_node_id（原归属节点）
    try {
      await this.pool.query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = bound_node_id, home_node_name = bound_node_name
         WHERE (home_node_id IS NULL OR home_node_id = '') AND bound_node_id IS NOT NULL AND bound_node_id != ''`,
      );
    } catch { /* ignore */ }

    // 初始化默认管理员账号（密文加盐 scrypt 存储，绝不存明文）
    try {
      const exists = await this.pool.query('SELECT id FROM dl_users WHERE username = $1', ['admin']);
      if (!exists.rowCount) {
        const now = Date.now();
        await this.pool.query(
          `INSERT INTO dl_users (username, password_hash, role, display_name, enabled, created_at, updated_at)
           VALUES ($1, $2, 'admin', '管理员', TRUE, $3, $3)
           ON CONFLICT (username) DO NOTHING`,
          ['admin', hashPassword('li970225fang.'), now],
        );
      }
    } catch { /* ignore */ }
  }

  async insertVideoQuotaLedger(row) {
    await this.ready;
    const at = row.createdAt || Date.now();
    const r = await this.#query(`
      INSERT INTO dl_video_quota_ledger
        (task_id, account_id, user_id, account_name, login_method, quota_class, model,
         day_key, week_key, status, reserved_at, reason, created_at, updated_at)
      VALUES (@taskId, @accountId, @userId, @accountName, @loginMethod, @quotaClass, @model,
              @dayKey, @weekKey, 'reserved', @reservedAt, @reason, @at, @at)
      RETURNING id
    `, {
      taskId: row.taskId || null,
      accountId: String(row.accountId || ''),
      userId: String(row.userId || ''),
      accountName: String(row.accountName || ''),
      loginMethod: String(row.loginMethod || ''),
      quotaClass: String(row.quotaClass || ''),
      model: String(row.model || ''),
      dayKey: String(row.dayKey || ''),
      weekKey: String(row.weekKey || ''),
      reservedAt: row.reservedAt || at,
      reason: String(row.reason || ''),
      at,
    });
    this._videoStatsCache = null;
    this._videoListCache = null;
    return r.rows[0].id;
  }

  async updateVideoQuotaLedger(id, patch = {}, options = {}) {
    await this.ready;
    const sets = [];
    const vals = { id: Number(id) };
    if (options.onlyStatus) vals.onlyStatus = String(options.onlyStatus);
    const mapping = {
      status: 'status',
      generatedAt: 'generated_at',
      releasedAt: 'released_at',
      reason: 'reason',
      model: 'model',
      loginMethod: 'login_method',
      quotaClass: 'quota_class',
    };
    for (const [k, col] of Object.entries(mapping)) {
      if (patch[k] === undefined) continue;
      sets.push(`${col} = @${k}`);
      vals[k] = patch[k];
    }
    if (patch.accountId !== undefined) { sets.push('account_id = @accountId'); vals.accountId = String(patch.accountId); }
    sets.push('updated_at = @now');
    vals.now = patch.updatedAt || Date.now();
    const guard = options.onlyStatus ? ' AND status = @onlyStatus' : '';
    const r = await this.#query(
      `UPDATE dl_video_quota_ledger SET ${sets.join(', ')} WHERE id = @id${guard}`,
      vals,
    );
    return r.rowCount > 0;
  }

  /** 某任务是否已记过成功额度（confirm 幂等：同一任务不能扣两次）。 */
  async hasVideoQuotaSuccess(taskId, accountId = '') {
    await this.ready;
    if (!taskId) return false;
    const r = await this.#query(`
      SELECT 1 FROM dl_video_quota_ledger
       WHERE task_id = @taskId AND status = 'success' LIMIT 1
    `, { taskId: Number(taskId) || 0 });
    return (r.rowCount || 0) > 0;
  }

  /** 预留已被超时作废但生成实际成功时，补记一条 success，避免少算导致后续超额。 */
  async insertVideoQuotaSuccess(row) {
    await this.ready;
    const at = row.generatedAt || Date.now();
    await this.#query(`
      INSERT INTO dl_video_quota_ledger
        (task_id, account_id, user_id, account_name, login_method, quota_class, model,
         day_key, week_key, status, reserved_at, generated_at, created_at, updated_at)
      VALUES (@taskId, @accountId, @userId, @accountName, @loginMethod, @quotaClass, @model,
              @dayKey, @weekKey, 'success', @at, @at, @at, @at)
    `, {
      taskId: row.taskId || null,
      accountId: String(row.accountId || ''),
      userId: String(row.userId || ''),
      accountName: String(row.accountName || ''),
      loginMethod: String(row.loginMethod || ''),
      quotaClass: String(row.quotaClass || ''),
      model: String(row.model || ''),
      dayKey: String(row.dayKey || ''),
      weekKey: String(row.weekKey || ''),
      at,
    });
    return true;
  }

  /**
   * 统计某账号在当前配额周期内已占用次数（成功 + 仍有效的预留）。
   * 过期预留由 releaseExpiredVideoQuota 显式改成 released，这里不再按时间过滤，
   * 否则一次耗时较长的生成会在运行途中「自我过期」，被另一个任务抢走名额。
   * periodField 只允许 day/week，避免拼接成注入点。
   */
  async countVideoQuotaUsage({ accountId, periodKey, periodField = 'day', consumedOnly = false } = {}) {
    await this.ready;
    const col = periodField === 'week' ? 'week_key' : 'day_key';
    // consumedOnly=true 只数真正出片（success）；默认仍数「占用」（reserved+success），
    // 供并发保护使用。两种口径必须分开：预占不等于消耗，失败释放后不该算 -1。
    const statusCond = consumedOnly ? "status = 'success'" : "status IN ('reserved', 'success')";
    const r = await this.#query(`
      SELECT COUNT(*)::int AS n FROM dl_video_quota_ledger
       WHERE account_id = @accountId
         AND ${statusCond}
         AND ${col} = @periodKey
    `, { accountId: String(accountId || ''), periodKey: String(periodKey || '') });
    return Number(r.rows[0]?.n || 0);
  }

  /**
   * 批量统计当前周期内所有账号的已占用次数：一次往返替代逐号查询。
   * 187 个账号逐条查远端 PG 要 10s 以上，会直接拖慢每次生成调度。
   */
  async batchVideoQuotaUsage({ periodKey, periodField = 'day', consumedOnly = false } = {}) {
    await this.ready;
    const col = periodField === 'week' ? 'week_key' : 'day_key';
    // consumedOnly=true 只数真正出片（success）用于展示/暂停判断；
    // 默认数「占用」（reserved+success）保留给并发保护场景。
    const statusCond = consumedOnly ? "status = 'success'" : "status IN ('reserved', 'success')";
    const r = await this.#query(`
      SELECT account_id, COUNT(*)::int AS n FROM dl_video_quota_ledger
       WHERE ${statusCond} AND ${col} = @periodKey
       GROUP BY account_id
    `, { periodKey: String(periodKey || '') });
    return Object.fromEntries(r.rows.map((x) => [x.account_id, Number(x.n) || 0]));
  }

  /** 残留预留（服务崩溃/CLI 被杀）超过 TTL 后自动作废，不永久占额度。 */
  async releaseExpiredVideoQuota(cutoff, now = Date.now()) {
    await this.ready;
    const r = await this.#query(`
      UPDATE dl_video_quota_ledger
         SET status = 'released', released_at = @now, reason = 'expired', updated_at = @now
       WHERE status = 'reserved' AND reserved_at < @cutoff
    `, { now, cutoff });
    return r.rowCount || 0;
  }

  async listVideoQuotaLedger({ accountId = '', status = '', limit = 50, offset = 0 } = {}) {
    await this.ready;
    const conds = [];
    const vals = { limit: Math.max(1, Math.min(200, Number(limit) || 50)), offset: Math.max(0, Number(offset) || 0) };
    if (accountId) { conds.push('account_id = @accountId'); vals.accountId = String(accountId); }
    if (status) { conds.push('status = @status'); vals.status = String(status); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const r = await this.#query(
      `SELECT * FROM dl_video_quota_ledger ${where} ORDER BY id DESC LIMIT @limit OFFSET @offset`,
      vals,
    );
    return r.rows.map(rowToQuotaLedger);
  }

  /**
   * 记录豆包侧额度耗尽（账号级）。只延长封锁时间，不提前解除：
   * 豆包返回的恢复时间若被后续再次确认，取更晚的那个，避免过早放行。
   */
  async upsertVideoQuotaBlock({ accountId, accountName = '', blockedUntil, reason = '', reply = '', now = Date.now() } = {}) {
    await this.ready;
    const key = String(accountId || '').trim();
    if (!key) return false;
    await this.#query(`
      INSERT INTO dl_video_quota_blocks
        (account_id, account_name, blocked_until, reason, reply, created_at, updated_at)
      VALUES (@accountId, @accountName, @blockedUntil, @reason, @reply, @now, @now)
      ON CONFLICT (account_id) DO UPDATE SET
        account_name  = EXCLUDED.account_name,
        -- 以最新一次写入为准，不能用 GREATEST：否则历史长封锁（比如按豆包原文
        -- 写的「12月13日恢复」）会永远压过后来改短的 15 分钟冷却，账号白躺一周。
        blocked_until = EXCLUDED.blocked_until,
        reason        = EXCLUDED.reason,
        reply         = EXCLUDED.reply,
        updated_at    = EXCLUDED.updated_at
    `, {
      accountId: key,
      accountName: String(accountName || ''),
      blockedUntil: Number(blockedUntil) || 0,
      reason: String(reason || '').slice(0, 200),
      reply: String(reply || '').slice(0, 500),
      now,
    });
    return true;
  }

  /** 当前仍被豆包侧封锁的账号 → { accountId: {blockedUntil, reason, ...} }。 */
  async listVideoQuotaBlocks(now = Date.now()) {
    await this.ready;
    const r = await this.#query(`
      SELECT account_id, account_name, blocked_until, reason, reply, updated_at
        FROM dl_video_quota_blocks
       WHERE blocked_until > @now
    `, { now });
    return Object.fromEntries(r.rows.map((x) => [x.account_id, {
      accountId: x.account_id,
      name: x.account_name || '',
      blockedUntil: Number(x.blocked_until) || 0,
      reason: x.reason || '',
      reply: x.reply || '',
      updatedAt: Number(x.updated_at) || 0,
    }]));
  }

  /** 删除封锁记录（运维/测试用）：传空账号清全部。 */
  async deleteVideoQuotaBlocks(accountId = '') {
    await this.ready;
    const r = accountId
      ? await this.#query('DELETE FROM dl_video_quota_blocks WHERE account_id = @accountId', { accountId: String(accountId) })
      : await this.#query('DELETE FROM dl_video_quota_blocks');
    return r.rowCount || 0;
  }

  // ── 多动态代理池队列（dl_proxy_pools） ────────────────────────────

  async listProxyPools() {
    await this.ready;
    const r = await this.#query(
      `SELECT * FROM dl_proxy_pools ORDER BY priority ASC, created_at ASC`,
    );
    return r.rows.map((x) => {
      const totalQuota = Math.max(0, Number(x.total_quota) || 0);
      const usedCount = Math.max(0, Number(x.used_count) || 0);
      return {
        id: x.id,
        name: x.name || '',
        apiUrl: x.api_url || '',
        authUser: x.auth_user || '',
        authPass: x.auth_pass || '',
        totalQuota,
        usedCount,
        remaining: totalQuota > 0 ? Math.max(0, totalQuota - usedCount) : null,
        status: x.status || 'active',
        exhaustedReason: x.exhausted_reason || '',
        priority: Number(x.priority) || 100,
        createdAt: Number(x.created_at) || 0,
        updatedAt: Number(x.updated_at) || 0,
      };
    });
  }

  async upsertProxyPool(pool = {}) {
    await this.ready;
    const now = Date.now();
    const id = String(pool.id || `pool_${now}_${crypto.randomBytes(3).toString('hex')}`).trim();
    const status = ['active', 'exhausted', 'disabled'].includes(pool.status) ? pool.status : 'active';
    await this.#query(`
      INSERT INTO dl_proxy_pools
        (id, name, api_url, auth_user, auth_pass, total_quota, used_count, status, exhausted_reason, priority, created_at, updated_at)
      VALUES
        (@id, @name, @api_url, @auth_user, @auth_pass, @total_quota, @used_count, @status, @exhausted_reason, @priority, @now, @now)
      ON CONFLICT (id) DO UPDATE SET
        name             = EXCLUDED.name,
        api_url          = EXCLUDED.api_url,
        auth_user        = EXCLUDED.auth_user,
        auth_pass        = EXCLUDED.auth_pass,
        total_quota      = EXCLUDED.total_quota,
        used_count       = EXCLUDED.used_count,
        status           = EXCLUDED.status,
        exhausted_reason = EXCLUDED.exhausted_reason,
        priority         = EXCLUDED.priority,
        updated_at       = EXCLUDED.updated_at
    `, {
      id,
      name: String(pool.name || '').trim() || '动态代理池',
      api_url: String(pool.apiUrl || '').trim(),
      auth_user: String(pool.authUser || '').trim(),
      auth_pass: String(pool.authPass || '').trim(),
      total_quota: Math.max(0, Math.round(Number(pool.totalQuota) || 0)),
      used_count: Math.max(0, Math.round(Number(pool.usedCount) || 0)),
      status,
      exhausted_reason: status === 'active' ? '' : String(pool.exhaustedReason || '').trim(),
      priority: Math.round(Number(pool.priority) || 100),
      now,
    });
    const list = await this.listProxyPools();
    return list.find((x) => x.id === id) || null;
  }

  async patchProxyPool(id, patch = {}) {
    await this.ready;
    const key = String(id || '').trim();
    if (!key) return null;
    const sets = ['updated_at = @now'];
    const vals = { id: key, now: Date.now() };
    if ('name' in patch) { sets.push('name = @name'); vals.name = String(patch.name || '').trim(); }
    if ('apiUrl' in patch) { sets.push('api_url = @api_url'); vals.api_url = String(patch.apiUrl || '').trim(); }
    if ('authUser' in patch) { sets.push('auth_user = @auth_user'); vals.auth_user = String(patch.authUser || '').trim(); }
    if ('authPass' in patch) { sets.push('auth_pass = @auth_pass'); vals.auth_pass = String(patch.authPass || '').trim(); }
    if ('totalQuota' in patch) { sets.push('total_quota = @total_quota'); vals.total_quota = Math.max(0, Math.round(Number(patch.totalQuota) || 0)); }
    if ('usedCount' in patch) { sets.push('used_count = @used_count'); vals.used_count = Math.max(0, Math.round(Number(patch.usedCount) || 0)); }
    if ('priority' in patch) { sets.push('priority = @priority'); vals.priority = Math.round(Number(patch.priority) || 100); }
    if ('status' in patch && ['active', 'exhausted', 'disabled'].includes(patch.status)) {
      sets.push('status = @status');
      vals.status = patch.status;
      if (patch.status === 'active' && !('exhaustedReason' in patch)) {
        sets.push("exhausted_reason = ''");
      }
    }
    if ('exhaustedReason' in patch) { sets.push('exhausted_reason = @exhausted_reason'); vals.exhausted_reason = String(patch.exhaustedReason || '').trim(); }
    await this.#query(`UPDATE dl_proxy_pools SET ${sets.join(', ')} WHERE id = @id`, vals);
    const list = await this.listProxyPools();
    return list.find((x) => x.id === key) || null;
  }

  async incrementProxyPoolUsed(id, delta = 1) {
    await this.ready;
    const key = String(id || '').trim();
    const d = Math.max(1, Math.round(Number(delta) || 1));
    const r = await this.#query(
      `UPDATE dl_proxy_pools SET used_count = used_count + @d, updated_at = @now WHERE id = @id RETURNING used_count, total_quota`,
      { id: key, d, now: Date.now() },
    );
    return r.rows[0] || null;
  }

  async setProxyPoolStatus(id, status, reason = '') {
    await this.ready;
    const key = String(id || '').trim();
    if (!key) return false;
    await this.#query(
      `UPDATE dl_proxy_pools SET status = @status, exhausted_reason = @reason, updated_at = @now WHERE id = @id`,
      { id: key, status: String(status), reason: String(reason || '').slice(0, 200), now: Date.now() },
    );
    return true;
  }

  async deleteProxyPool(id) {
    await this.ready;
    const r = await this.#query(`DELETE FROM dl_proxy_pools WHERE id = @id`, { id: String(id || '').trim() });
    return (r.rowCount || 0) > 0;
  }

  // ── 清单接码（5 槽并行）任务与明细（dl_sms_list_jobs / items） ────

  async createSmsListJob(job) {
    await this.ready;
    const now = Date.now();
    await this.#query(`
      INSERT INTO dl_sms_list_jobs
        (job_id, slot_index, sms_url, source_tag, target_node_id, target_node_name,
         status, stage, message, total_count, skipped_count, success_count, fail_count, risk_streak,
         started_at, finished_at, created_at, updated_at)
      VALUES
        (@job_id, @slot_index, @sms_url, @source_tag, @target_node_id, @target_node_name,
         @status, @stage, @message, @total_count, @skipped_count, 0, 0, 0,
         0, 0, @now, @now)
    `, {
      job_id: String(job.jobId),
      slot_index: Math.max(1, Math.min(5, Number(job.slotIndex) || 1)),
      sms_url: String(job.smsUrl || ''),
      source_tag: String(job.sourceTag || ''),
      target_node_id: String(job.targetNodeId || ''),
      target_node_name: String(job.targetNodeName || ''),
      status: String(job.status || 'queued'),
      stage: String(job.stage || 'queued'),
      message: String(job.message || ''),
      total_count: Math.max(0, Number(job.totalCount) || 0),
      skipped_count: Math.max(0, Number(job.skippedCount) || 0),
      now,
    });
    return this.getSmsListJob(job.jobId);
  }

  async getSmsListJob(jobId) {
    await this.ready;
    const r = await this.#query(`SELECT * FROM dl_sms_list_jobs WHERE job_id = @job_id`, { job_id: String(jobId) });
    return r.rows[0] ? rowToSmsListJob(r.rows[0]) : null;
  }

  async listSmsListJobs(limit = 30) {
    await this.ready;
    const r = await this.#query(
      `SELECT * FROM dl_sms_list_jobs ORDER BY created_at DESC LIMIT @limit`,
      { limit: Math.max(1, Math.min(200, Number(limit) || 30)) },
    );
    return r.rows.map(rowToSmsListJob);
  }

  async updateSmsListJob(jobId, patch = {}) {
    await this.ready;
    const sets = ['updated_at = @now'];
    const vals = { job_id: String(jobId), now: Date.now() };
    const map = {
      status: 'status', stage: 'stage', message: 'message',
      successCount: 'success_count', failCount: 'fail_count', riskStreak: 'risk_streak',
      startedAt: 'started_at', finishedAt: 'finished_at',
    };
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) { sets.push(`${col} = @${col}`); vals[col] = patch[k]; }
    }
    const protectStop = (patch.status === 'done' || patch.status === 'failed' || (!patch.status && patch.message))
      ? ` AND status != 'stopped'`
      : '';
    await this.#query(`UPDATE dl_sms_list_jobs SET ${sets.join(', ')} WHERE job_id = @job_id${protectStop}`, vals);
    return this.getSmsListJob(jobId);
  }

  async claimSmsListJob(jobId, nodeId) {
    await this.ready;
    const r = await this.#query(
      `UPDATE dl_sms_list_jobs
       SET status = 'running', updated_at = $1, started_at = CASE WHEN started_at = 0 THEN $1 ELSE started_at END
       WHERE job_id = $2 AND target_node_id = $3 AND status IN ('queued', 'running')`,
      [Date.now(), String(jobId), String(nodeId)],
    );
    return Number(r.rowCount || 0) > 0 ? this.getSmsListJob(jobId) : null;
  }

  async insertSmsListItems(jobId, slotIndex, items = []) {
    await this.ready;
    const now = Date.now();
    for (const it of items) {
      await this.#query(`
        INSERT INTO dl_sms_list_items
          (job_id, slot_index, com, phone, status, fail_category, pass_num, attempts, delayed_sms_found,
           proxy_used, account_id, account_name, message, created_at, updated_at)
        VALUES
          (@job_id, @slot_index, @com, @phone, @status, '', 1, 0, FALSE,
           '', '', '', @message, @now, @now)
      `, {
        job_id: String(jobId),
        slot_index: Number(slotIndex) || 1,
        com: String(it.com || ''),
        phone: String(it.phone || ''),
        status: String(it.status || 'queued'),
        message: String(it.message || ''),
        now,
      });
    }
  }

  async listSmsListItems({ jobId = '', slotIndex = 0, limit = 500, newestFirst = false } = {}) {
    await this.ready;
    const conds = [];
    const vals = { limit: Math.max(1, Math.min(2000, Number(limit) || 500)) };
    if (jobId) { conds.push('job_id = @job_id'); vals.job_id = String(jobId); }
    if (slotIndex) { conds.push('slot_index = @slot_index'); vals.slot_index = Number(slotIndex); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const orderDir = newestFirst ? 'DESC' : 'ASC';
    const r = await this.#query(
      `SELECT * FROM dl_sms_list_items ${where} ORDER BY id ${orderDir} LIMIT @limit`,
      vals,
    );
    return r.rows.map(rowToSmsListItem);
  }

  async updateSmsListItem(id, patch = {}) {
    await this.ready;
    const sets = ['updated_at = @now'];
    const vals = { id: Number(id), now: Date.now() };
    const map = {
      status: 'status', failCategory: 'fail_category', passNum: 'pass_num',
      attempts: 'attempts', delayedSmsFound: 'delayed_sms_found',
      proxyUsed: 'proxy_used', accountId: 'account_id', accountName: 'account_name', message: 'message',
    };
    for (const [k, col] of Object.entries(map)) {
      if (k in patch) { sets.push(`${col} = @${col}`); vals[col] = patch[k]; }
    }
    await this.#query(`UPDATE dl_sms_list_items SET ${sets.join(', ')} WHERE id = @id`, vals);
  }

  async deleteSmsListJobs(jobId = '') {
    await this.ready;
    if (jobId) {
      await this.#query(`DELETE FROM dl_sms_list_items WHERE job_id = @job_id`, { job_id: String(jobId) });
      await this.#query(`DELETE FROM dl_sms_list_jobs WHERE job_id = @job_id`, { job_id: String(jobId) });
    } else {
      await this.#query(`DELETE FROM dl_sms_list_items`);
      await this.#query(`DELETE FROM dl_sms_list_jobs`);
    }
  }

  /** 跨机 24h 出口 IP 去重：检查是否已用过并原子占位（冲突返回 false） */
  async claimProxyExitIp(ip, ttlMs = 24 * 60 * 60 * 1000) {
    await this.ready;
    const key = String(ip || '').trim();
    if (!key) return true;
    const now = Date.now();
    const cutoff = now - ttlMs;
    await this.#query(`DELETE FROM dl_proxy_used_ips WHERE used_at < @cutoff`, { cutoff }).catch(() => {});
    const r = await this.#query(
      `INSERT INTO dl_proxy_used_ips (ip, used_at) VALUES (@ip, @now)
       ON CONFLICT (ip) DO NOTHING RETURNING ip`,
      { ip: key, now },
    );
    return (r.rowCount || 0) > 0;
  }

  async close() {
    await this.pool.end();
  }

  /** 单测辅助：在同实例上创建一次性数据库（存在则先删）。 */
  static async createDatabase(name) {
    const { Client } = require('pg');
    const c = new Client({ ...DEFAULT_PG, database: 'postgres' });
    await c.connect();
    try {
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.query(`CREATE DATABASE ${name}`);
    } finally {
      await c.end();
    }
    // 存量已绑定账号补齐 home_node_id（原归属节点）
    try {
      await this.pool.query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = bound_node_id, home_node_name = bound_node_name
         WHERE (home_node_id IS NULL OR home_node_id = '') AND bound_node_id IS NOT NULL AND bound_node_id != ''`,
      );
    } catch { /* ignore */ }

    // 初始化默认管理员账号（密文加盐 scrypt 存储，绝不存明文）
    try {
      const exists = await this.pool.query('SELECT id FROM dl_users WHERE username = $1', ['admin']);
      if (!exists.rowCount) {
        const now = Date.now();
        await this.pool.query(
          `INSERT INTO dl_users (username, password_hash, role, display_name, enabled, created_at, updated_at)
           VALUES ($1, $2, 'admin', '管理员', TRUE, $3, $3)
           ON CONFLICT (username) DO NOTHING`,
          ['admin', hashPassword('li970225fang.'), now],
        );
      }
    } catch { /* ignore */ }
  }

  /** 单测辅助：删除一次性数据库（强制断开残留连接）。 */
  static async dropDatabase(name) {
    const { Client } = require('pg');
    const c = new Client({ ...DEFAULT_PG, database: 'postgres' });
    await c.connect();
    try {
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await c.end();
    }
    // 存量已绑定账号补齐 home_node_id（原归属节点）
    try {
      await this.pool.query(
        `UPDATE dl_doubao_accounts
         SET home_node_id = bound_node_id, home_node_name = bound_node_name
         WHERE (home_node_id IS NULL OR home_node_id = '') AND bound_node_id IS NOT NULL AND bound_node_id != ''`,
      );
    } catch { /* ignore */ }

    // 初始化默认管理员账号（密文加盐 scrypt 存储，绝不存明文）
    try {
      const exists = await this.pool.query('SELECT id FROM dl_users WHERE username = $1', ['admin']);
      if (!exists.rowCount) {
        const now = Date.now();
        await this.pool.query(
          `INSERT INTO dl_users (username, password_hash, role, display_name, enabled, created_at, updated_at)
           VALUES ($1, $2, 'admin', '管理员', TRUE, $3, $3)
           ON CONFLICT (username) DO NOTHING`,
          ['admin', hashPassword('li970225fang.'), now],
        );
      }
    } catch { /* ignore */ }
  }
}

function startOfToday() {
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  return since.getTime();
}

function safeParse(text, fallback) {
  try {
    const v = JSON.parse(text || '');
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

function rowToFeishu(row) {
  return {
    userId: row.user_id,
    name: row.name,
    avatar: row.avatar,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    suiteSessionKey: row.suite_session_key,
    logoutToken: row.logout_token,
    deviceLoginId: row.device_login_id,
    cookies: JSON.parse(row.cookies || '{}'),
    com: row.com,
    phone: row.phone,
    source: row.source,
    loginMethod: row.login_method || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToQuotaLedger(row) {
  return {
    id: row.id,
    taskId: row.task_id,
    accountId: row.account_id,
    userId: row.user_id,
    accountName: row.account_name,
    loginMethod: row.login_method,
    quotaClass: row.quota_class,
    model: row.model,
    dayKey: row.day_key,
    weekKey: row.week_key,
    status: row.status,
    reservedAt: row.reserved_at,
    generatedAt: row.generated_at,
    releasedAt: row.released_at,
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToVideoTask(row, { summary = false } = {}) {
  // 摘要模式：列表行只带表格渲染需要的字段，详情字段（提示词/素材/日志/阶段轨迹/错误）
  // 由 getVideoTask 单独按需加载，未展开时不查询也不返回。
  const base = {
    id: row.id,
    taskKey: row.task_key,
    title: row.title,
    status: row.status,
    stage: row.stage,
    progress: row.progress,
    submitter: row.submitter,
    accountId: row.account_id,
    accountName: row.join_account_name || '',
    accountPhone: row.join_account_phone || '',
    accountFound: Boolean(row.join_account_found),
    assignedNodeId: row.assigned_node_id || '',
    assignedAt: Number(row.assigned_at || 0),
    leaseUntil: Number(row.lease_until || 0),
    triedAccounts: safeParse(row.tried_accounts, []),
    model: row.model,
    params: row.params !== undefined
      ? JSON.parse(row.params || '{}')
      : (row.join_oss_url ? { extra: { oss: { url: row.join_oss_url } } } : {}),
    estimatedSeconds: row.estimated_seconds,
    actualSeconds: row.actual_seconds,
    outputUrl: row.output_url,
    thumbnailUrl: row.thumbnail_url,
    resolution: row.resolution,
    durationSeconds: row.duration_seconds,
    retryCount: row.retry_count,
    maxRetries: row.max_retries,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (summary) return base;
  return {
    ...base,
    prompt: row.prompt,
    materials: JSON.parse(row.materials || '[]'),
    logs: JSON.parse(row.logs || '[]'),
    stageHistory: JSON.parse(row.stage_history || '[]'),
    error: row.error,
  };
}

function rowToDoubao(row) {
  return {
    id: row.acc_id || '',
    accId: row.acc_id || '',
    userId: row.user_id || '',
    name: row.name,
    secUid: row.sec_uid,
    avatar: row.avatar,
    mobile: row.mobile || '',
    cookieFile: row.cookie_file,
    cookies: JSON.parse(row.cookies || '{}'),
    cookieCount: row.cookie_count,
    dpopPriv: row.dpop_priv || '',
    dpopPub: safeParse(row.dpop_pub, null),
    lark: safeParse(row.lark, null),
    lastKeepAliveAt: row.last_keepalive_at || 0,
    nextDueAt: row.next_due_at || 0,
    invalid: Boolean(row.invalid),
    disabled: Boolean(row.disabled),
    lastError: row.last_error || '',
    profileDir: row.profile_dir || '',
    com: row.com,
    phone: row.phone,
    source: row.source,
    loginMethod: row.login_method || '',
    watermarkStatus: row.watermark_status || '',
    watermarkAt: row.watermark_at || 0,
    genConfirmStatus: row.gen_confirm_status || '',
    genConfirmAt: row.gen_confirm_at || 0,
    boundNodeId: row.bound_node_id || '',
    boundNodeName: row.bound_node_name || '',
    boundAt: Number(row.bound_at || 0),
    homeNodeId: row.home_node_id || '',
    homeNodeName: row.home_node_name || '',
    failoverActive: Boolean(row.failover_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToClusterNode(row) {
  return {
    nodeId: row.node_id,
    nodeName: row.node_name || row.node_id,
    remark: row.remark || '',
    hostInfo: safeParse(row.host_info, {}),
    status: row.status || 'online',
    enabled: Boolean(row.enabled),
    maxConcurrency: Number(row.max_concurrency || 8),
    maxAccounts: Number(row.max_accounts || 10),
    runningCount: Number(row.running_count || 0),
    boundAccountCount: Number(row.bound_account_count || 0),
    isLeader: Boolean(row.is_leader),
    firstSeenAt: Number(row.first_seen_at || 0),
    lastHeartbeatAt: Number(row.last_heartbeat_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function rowToSmsListJob(row) {
  return {
    jobId: row.job_id,
    slotIndex: Number(row.slot_index) || 1,
    smsUrl: row.sms_url || '',
    sourceTag: row.source_tag || '',
    targetNodeId: row.target_node_id || '',
    targetNodeName: row.target_node_name || '',
    status: row.status || 'queued',
    stage: row.stage || '',
    message: row.message || '',
    totalCount: Number(row.total_count) || 0,
    skippedCount: Number(row.skipped_count) || 0,
    successCount: Number(row.success_count) || 0,
    failCount: Number(row.fail_count) || 0,
    riskStreak: Number(row.risk_streak) || 0,
    startedAt: Number(row.started_at) || 0,
    finishedAt: Number(row.finished_at) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function rowToSmsListItem(row) {
  return {
    id: Number(row.id),
    jobId: row.job_id,
    slotIndex: Number(row.slot_index) || 1,
    com: row.com || '',
    phone: row.phone || '',
    status: row.status || 'queued',
    failCategory: row.fail_category || '',
    passNum: Number(row.pass_num) || 1,
    attempts: Number(row.attempts) || 0,
    delayedSmsFound: Boolean(row.delayed_sms_found),
    proxyUsed: row.proxy_used || '',
    accountId: row.account_id || '',
    accountName: row.account_name || '',
    message: row.message || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

module.exports = { Db };
