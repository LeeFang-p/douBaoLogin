'use strict';

/**
 * 登录会话记录库
 * - 每次登录成功（豆包短信 / 飞书短信 / 飞书自动授权豆包）都保留一条记录
 * - 同一手机号：飞书账号最多 29 个；豆包账号按「每个飞书号各授权 1 个豆包号」同样最多 29 个
 *   （可用环境变量 DOUBAO_LIMIT 覆盖），超出时拒绝登录并说明原因
 * - 支持按手机号 → 平台（豆包/飞书）→ 账号 → 登录方式归类查询
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { LoginError } = require('./passport');

/** 同一手机号允许的账号上限（豆包 = 每个飞书号各 1 个，默认与飞书号同上限） */
const DOUBAO_LIMIT = Math.max(1, Number(process.env.DOUBAO_LIMIT || 29));
const FEISHU_LIMIT = 29;

/** 登录方式展示名 */
const METHOD_LABELS = {
  doubao_sms: '豆包手机验证码登录',
  feishu_sms: '飞书验证码登录',
  feishu_auto_doubao: '飞书扫码授权豆包',
  feishu_qr: '飞书手动扫码授权豆包',
  doubao_qr: '豆包扫码登录',
  feishu_register: '飞书网页注册',
  unknown: '未知（历史数据）',
};

/** 归一化手机号：只保留数字并取后 11 位。 */
function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.slice(-11) || '';
}

class LoginRecordStore {
  constructor(file) {
    this.file = file;
    this.records = [];
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.records = Array.isArray(parsed.records) ? parsed.records : [];
    } catch {
      this.records = [];
    }
    return this.records;
  }

  async #save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(
      this.file,
      `${JSON.stringify({ records: this.records }, null, 2)}\n`,
      'utf8',
    );
  }

  #find(phone, platform, userId) {
    return this.records.find(
      (r) => r.phone === phone && r.platform === platform && r.userId === String(userId || ''),
    );
  }

  #countBy(phone, platform) {
    return this.records.filter((r) => r.phone === phone && r.platform === platform).length;
  }

  /**
   * 登录前限制校验：超出上限时抛 LoginError（拒绝登录并提示原因）。
   * - 同一 (手机号, 平台, 账号) 重复登录视为幂等重登，放行；
   * - 手机号为空（历史数据 / 未知手机号）不做限制。
   */
  ensureAllowed({ phone, platform, userId, candidateName = '' }) {
    const p = normalizePhone(phone);
    if (!p) return;
    const uid = String(userId || '');
    if (this.#find(p, platform, uid)) return; // 幂等重登
    const limit = platform === 'doubao' ? DOUBAO_LIMIT : FEISHU_LIMIT;
    const count = this.#countBy(p, platform);
    if (count >= limit) {
      const platformLabel = platform === 'doubao' ? '豆包' : '飞书';
      const existing = this.records
        .filter((r) => r.phone === p && r.platform === platform)
        .map((r) => `「${r.name || r.userId}」`)
        .join('、');
      throw new LoginError(
        platform === 'doubao'
          ? `登录被拒绝：手机号 ${p} 名下已有 ${count} 个豆包账号（上限 ${limit} 个，每个飞书号各授权 1 个），无法登录新账号${candidateName ? `「${candidateName}」` : ''}`
          : `登录被拒绝：手机号 ${p} 名下已有 ${count} 个飞书账号（上限 ${limit} 个），无法登录新账号${candidateName ? `「${candidateName}」` : ''}`,
        'LOGIN_LIMIT_EXCEEDED',
      );
    }
  }

  /**
   * 登录成功后保留记录（幂等：同 手机号+平台+账号 更新不重复建）。
   * 返回 'created' | 'updated'。
   */
  async record({
    phone,
    platform,
    userId,
    name = '',
    avatar = '',
    loginMethod,
    cookieFile = '',
    cookieCount = null,
  }) {
    const p = normalizePhone(phone);
    const uid = String(userId || '');
    if (!platform || !uid) return 'skipped';
    const now = new Date().toISOString();
    const item = this.#find(p, platform, uid);
    if (item) {
      item.name = name || item.name;
      item.avatar = avatar || item.avatar;
      item.loginMethod = loginMethod || item.loginMethod;
      item.methodLabel = METHOD_LABELS[item.loginMethod] || item.methodLabel || loginMethod;
      if (cookieFile) item.cookieFile = cookieFile;
      if (cookieCount !== null && cookieCount !== undefined) item.cookieCount = cookieCount;
      item.loggedAt = now;
      item.updatedAt = now;
      await this.#save();
      return 'updated';
    }
    this.records.push({
      id: crypto.randomUUID(),
      phone: p,
      platform,
      userId: uid,
      name,
      avatar,
      loginMethod,
      methodLabel: METHOD_LABELS[loginMethod] || loginMethod,
      cookieFile,
      cookieCount,
      loggedAt: now,
      updatedAt: now,
    });
    await this.#save();
    return 'created';
  }

  /** 限额配置（供接口返回展示）。 */
  get limits() {
    return { doubao: DOUBAO_LIMIT, feishu: FEISHU_LIMIT };
  }

  /** 按手机号 → 平台 → 账号归类。 */
  grouped() {
    const byPhone = new Map();
    for (const r of this.records) {
      if (!byPhone.has(r.phone)) byPhone.set(r.phone, []);
      byPhone.get(r.phone).push(r);
    }
    const groups = [...byPhone.entries()]
      .map(([phone, records]) => {
        records.sort((a, b) => String(b.loggedAt || '').localeCompare(String(a.loggedAt || '')));
        return {
          phone,
          doubaoCount: records.filter((r) => r.platform === 'doubao').length,
          feishuCount: records.filter((r) => r.platform === 'feishu').length,
          latestAt: records[0] ? records[0].loggedAt : '',
          records,
        };
      })
      .sort((a, b) => {
        // 有手机号的分组在前，其余按最近登录时间倒序
        if (a.phone && !b.phone) return -1;
        if (!a.phone && b.phone) return 1;
        return String(b.latestAt || '').localeCompare(String(a.latestAt || ''));
      });
    return {
      total: this.records.length,
      phoneCount: [...byPhone.keys()].filter(Boolean).length,
      limits: this.limits,
      groups,
    };
  }
}

module.exports = { LoginRecordStore, normalizePhone, METHOD_LABELS, DOUBAO_LIMIT, FEISHU_LIMIT };
