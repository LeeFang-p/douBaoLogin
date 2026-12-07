'use strict';

/**
 * 设备身份与浏览器硬件指纹的 PostgreSQL 共享存储（dl_device_profiles）。
 *
 * 设计目的：
 *   - 单账号 <phone>.json（~80B）+ <phone>.fingerprint.json（~1.3KB）合计仅 ~1.4KB，
 *     入库后任意集群节点在登录、保活、补采 s_v_web_id、画布 X-Bogus 签名时均可自动拉取
 *     同一份原始设备身份，避免跨机换绑/重登触发 2046 或 710022004 设备画像跳变。
 *   - 合并策略遵循「先入库为权威」：已有非空 device_json / fingerprint_json 时不轻易覆盖，
 *     仅补全缺失部分，除非显式传入 overwrite=true。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

function normalizePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2);
  return digits;
}

function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function isNonEmptyObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0);
}

class DeviceProfileStore {
  constructor({ db, devicesDir, sourceNode = '', logger = console.log } = {}) {
    this.db = db;
    this.devicesDir = devicesDir || path.resolve(__dirname, '../../.doubao-devices');
    this.sourceNode = String(sourceNode || '');
    this.log = typeof logger === 'function' ? logger : () => {};
    this._schemaReady = false;
  }

  async ensureSchema() {
    if (this._schemaReady || !this.db) return;
    await this.db.ready;
    await this.db.pool.query(`
      CREATE TABLE IF NOT EXISTS dl_device_profiles (
        phone            TEXT PRIMARY KEY,
        device_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
        fingerprint_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        source_node      TEXT NOT NULL DEFAULT '',
        updated_at       BIGINT NOT NULL DEFAULT 0
      )
    `);
    this._schemaReady = true;
  }

  devicePath(phone) {
    const digits = normalizePhone(phone);
    if (!digits) return '';
    return path.join(this.devicesDir, `${digits}.json`);
  }

  fingerprintPath(phone) {
    const digits = normalizePhone(phone);
    if (!digits) return '';
    return path.join(this.devicesDir, `${digits}.fingerprint.json`);
  }

  /**
   * 将单个手机号本地 .doubao-devices 下的 device + fingerprint 同步到 PG。
   * 默认不覆盖 PG 里已有的非空记录（仅补全缺失字段），避免副节点新生成的假身份覆盖原始注册身份。
   */
  async pushPhoneToDb(phone, { overwrite = false, sourceNode } = {}) {
    const digits = normalizePhone(phone);
    if (!digits || !this.db) return false;
    await this.ensureSchema();
    const dev = readJsonSafe(this.devicePath(digits));
    const fp = readJsonSafe(this.fingerprintPath(digits));
    if (!isNonEmptyObj(dev) && !isNonEmptyObj(fp)) return false;

    const now = Date.now();
    const node = String(sourceNode || this.sourceNode || '');
    const devStr = JSON.stringify(isNonEmptyObj(dev) ? dev : {});
    const fpStr = JSON.stringify(isNonEmptyObj(fp) ? fp : {});

    if (overwrite) {
      await this.db.pool.query(
        `INSERT INTO dl_device_profiles (phone, device_json, fingerprint_json, source_node, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, $4, $5)
         ON CONFLICT (phone) DO UPDATE SET
           device_json = CASE WHEN $2::jsonb <> '{}'::jsonb THEN $2::jsonb ELSE dl_device_profiles.device_json END,
           fingerprint_json = CASE WHEN $3::jsonb <> '{}'::jsonb THEN $3::jsonb ELSE dl_device_profiles.fingerprint_json END,
           source_node = CASE WHEN $4 <> '' THEN $4 ELSE dl_device_profiles.source_node END,
           updated_at = $5`,
        [digits, devStr, fpStr, node, now],
      );
    } else {
      await this.db.pool.query(
        `INSERT INTO dl_device_profiles (phone, device_json, fingerprint_json, source_node, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, $4, $5)
         ON CONFLICT (phone) DO UPDATE SET
           device_json = CASE
             WHEN dl_device_profiles.device_json = '{}'::jsonb AND $2::jsonb <> '{}'::jsonb THEN $2::jsonb
             ELSE dl_device_profiles.device_json
           END,
           fingerprint_json = CASE
             WHEN dl_device_profiles.fingerprint_json = '{}'::jsonb AND $3::jsonb <> '{}'::jsonb THEN $3::jsonb
             ELSE dl_device_profiles.fingerprint_json
           END,
           source_node = CASE
             WHEN dl_device_profiles.source_node = '' AND $4 <> '' THEN $4
             ELSE dl_device_profiles.source_node
           END,
           updated_at = CASE
             WHEN (dl_device_profiles.device_json = '{}'::jsonb AND $2::jsonb <> '{}'::jsonb)
               OR (dl_device_profiles.fingerprint_json = '{}'::jsonb AND $3::jsonb <> '{}'::jsonb)
             THEN $5
             ELSE dl_device_profiles.updated_at
           END`,
        [digits, devStr, fpStr, node, now],
      );
    }
    return true;
  }

  /**
   * 按需确保单个手机号的 device + fingerprint 已落盘到本地 .doubao-devices/。
   * 本地已齐全时零网络开销；本地缺任一份时从 PG 拉取并落盘。
   */
  async ensurePhoneLocal(phone, { forcePull = false } = {}) {
    const digits = normalizePhone(phone);
    if (!digits || !this.db) return false;
    const dPath = this.devicePath(digits);
    const fPath = this.fingerprintPath(digits);
    const hasLocalDev = !forcePull && isNonEmptyObj(readJsonSafe(dPath));
    const hasLocalFp = !forcePull && isNonEmptyObj(readJsonSafe(fPath));
    if (hasLocalDev && hasLocalFp) return true;

    await this.ensureSchema();
    const { rows } = await this.db.pool.query(
      `SELECT device_json, fingerprint_json FROM dl_device_profiles WHERE phone = $1`,
      [digits],
    );
    if (!rows.length) return false;
    const row = rows[0];
    await fsp.mkdir(this.devicesDir, { recursive: true });
    let wrote = false;
    if ((!hasLocalDev || forcePull) && isNonEmptyObj(row.device_json)) {
      await fsp.writeFile(dPath, `${JSON.stringify(row.device_json, null, 2)}\n`, 'utf8');
      wrote = true;
    }
    if ((!hasLocalFp || forcePull) && isNonEmptyObj(row.fingerprint_json)) {
      await fsp.writeFile(fPath, `${JSON.stringify(row.fingerprint_json, null, 2)}\n`, 'utf8');
      wrote = true;
    }
    return wrote || (hasLocalDev && hasLocalFp);
  }

  /**
   * 扫描本地 .doubao-devices/ 全部文件批量推送至 PG（不覆盖已有权威记录）。
   */
  async syncDirToDb({ overwrite = false, sourceNode } = {}) {
    if (!this.db) return { scanned: 0, pushed: 0 };
    await this.ensureSchema();
    let entries = [];
    try {
      entries = await fsp.readdir(this.devicesDir);
    } catch {
      return { scanned: 0, pushed: 0 };
    }
    const phones = new Set();
    for (const name of entries) {
      const m = name.match(/^(\d{11})(?:\.fingerprint)?\.json$/i);
      if (m) phones.add(m[1]);
    }
    let pushed = 0;
    for (const phone of phones) {
      const ok = await this.pushPhoneToDb(phone, { overwrite, sourceNode });
      if (ok) pushed += 1;
    }
    return { scanned: phones.size, pushed };
  }

  /**
   * 从 PG 全量拉取设备指纹并补齐到本地 .doubao-devices/（forcePull=true 时以 PG 权威为准覆盖本地）。
   */
  async syncDbToDir({ forcePull = false } = {}) {
    if (!this.db) return { totalInDb: 0, writtenFiles: 0 };
    await this.ensureSchema();
    const { rows } = await this.db.pool.query(
      `SELECT phone, device_json, fingerprint_json FROM dl_device_profiles`,
    );
    await fsp.mkdir(this.devicesDir, { recursive: true });
    let writtenFiles = 0;
    for (const row of rows) {
      const digits = normalizePhone(row.phone);
      if (!digits) continue;
      const dPath = this.devicePath(digits);
      const fPath = this.fingerprintPath(digits);
      if (isNonEmptyObj(row.device_json) && (forcePull || !isNonEmptyObj(readJsonSafe(dPath)))) {
        await fsp.writeFile(dPath, `${JSON.stringify(row.device_json, null, 2)}\n`, 'utf8');
        writtenFiles += 1;
      }
      if (isNonEmptyObj(row.fingerprint_json) && (forcePull || !isNonEmptyObj(readJsonSafe(fPath)))) {
        await fsp.writeFile(fPath, `${JSON.stringify(row.fingerprint_json, null, 2)}\n`, 'utf8');
        writtenFiles += 1;
      }
    }
    return { totalInDb: rows.length, writtenFiles };
  }

  /**
   * 启动期双向同步：先把本机新生成的设备指纹推入 PG，再把 PG 中其他节点的指纹补齐到本机。
   */
  async syncAll({ overwrite = false, forcePull = false } = {}) {
    const up = await this.syncDirToDb({ overwrite });
    const down = await this.syncDbToDir({ forcePull });
    this.log(
      `[device-profiles] 双向同步完成：本地扫描 ${up.scanned} 个，入库 ${up.pushed} 个；DB 共 ${down.totalInDb} 个，补齐本地文件 ${down.writtenFiles} 份`,
    );
    return { ...up, ...down };
  }
}

module.exports = { DeviceProfileStore, normalizePhone };
