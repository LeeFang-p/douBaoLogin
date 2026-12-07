'use strict';

/**
 * 多渠道接码注册中心（SmsChannelRegistry）
 *
 * 扩展方式：
 *   1. 在 ./providers/ 下新增渠道文件，实现 { meta, validateConfig, testConnection, acquirePhone, waitForCode }；
 *   2. 在 BUILTIN_PROVIDERS 数组中注册即可自动出现在前端页面与 API 列表中。
 */

const fs = require('node:fs');
const path = require('node:path');
const { cardPoolV1Provider } = require('./providers/card-pool-v1');

const SETTINGS_KEY = 'sms_channels_config';

const BUILTIN_PROVIDERS = [
  cardPoolV1Provider,
];

class SmsChannelRegistry {
  constructor({ db, projectRoot } = {}) {
    this.db = db;
    this.projectRoot = projectRoot || path.resolve(__dirname, '..', '..');
    this.providers = new Map();
    for (const p of BUILTIN_PROVIDERS) {
      this.providers.set(p.meta.id, p);
    }
  }

  getProvider(channelId) {
    const p = this.providers.get(String(channelId || '').trim());
    if (!p) throw new Error(`未知的接码渠道：${channelId}`);
    return p;
  }

  #readLegacyCardPoolFile() {
    const candidates = [
      path.join(this.projectRoot, 'runtime', 'sms-platform.json'),
      path.join(this.projectRoot, 'node-app', 'runtime', 'sms-platform.json'),
    ];
    for (const file of candidates) {
      try {
        if (fs.existsSync(file)) {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (parsed && parsed.domain) return parsed;
        }
      } catch { /* ignore */ }
    }
    return null;
  }

  async #loadAllConfigs() {
    let stored = (await this.db?.getSetting?.(SETTINGS_KEY, null)) || {};
    if (typeof stored !== 'object' || Array.isArray(stored)) stored = {};
    // 首次启动自动迁移已有 runtime/sms-platform.json 到 card_pool_v1
    if (!stored.card_pool_v1 || !stored.card_pool_v1.domain) {
      const legacy = this.#readLegacyCardPoolFile();
      if (legacy) {
        stored = {
          ...stored,
          card_pool_v1: {
            domain: String(legacy.domain || ''),
            username: String(legacy.username || ''),
            password: String(legacy.password || ''),
            productId: String(legacy.productId || ''),
            proxy: String(legacy.proxy || ''),
          },
        };
        await this.db?.setSetting?.(SETTINGS_KEY, stored).catch(() => {});
      }
    }
    return stored;
  }

  async getConfig(channelId) {
    this.getProvider(channelId);
    const all = await this.#loadAllConfigs();
    return { ...(all[channelId] || {}) };
  }

  async saveConfig(channelId, patch = {}) {
    const provider = this.getProvider(channelId);
    const all = await this.#loadAllConfigs();
    const prev = all[channelId] || {};
    const next = { ...prev };
    for (const f of provider.meta.configFields) {
      if (!(f.key in patch)) continue;
      const val = String(patch[f.key] ?? '').trim();
      // 密码类字段若前端留空，保留旧值，避免误清空
      if (f.secret && !val && prev[f.key]) continue;
      next[f.key] = val;
    }
    all[channelId] = next;
    await this.db?.setSetting?.(SETTINGS_KEY, all);
    return this.#maskConfig(provider, next);
  }

  #maskConfig(provider, cfg = {}) {
    const masked = {};
    const secretSet = {};
    for (const f of provider.meta.configFields) {
      const val = String(cfg[f.key] || '');
      if (f.secret) {
        masked[f.key] = '';
        secretSet[f.key] = Boolean(val);
      } else {
        masked[f.key] = val;
      }
    }
    const configured = provider.meta.configFields
      .filter((f) => f.required)
      .every((f) => Boolean(String(cfg[f.key] || '').trim()));
    return { config: masked, secretSet, configured };
  }

  async listChannels() {
    const all = await this.#loadAllConfigs();
    return [...this.providers.values()].map((p) => {
      const { config, secretSet, configured } = this.#maskConfig(p, all[p.meta.id] || {});
      return {
        ...p.meta,
        config,
        secretSet,
        configured,
      };
    });
  }

  async testChannel(channelId, overridePatch = null) {
    const provider = this.getProvider(channelId);
    let cfg = await this.getConfig(channelId);
    if (overridePatch && typeof overridePatch === 'object') {
      const merged = { ...cfg };
      for (const f of provider.meta.configFields) {
        if (!(f.key in overridePatch)) continue;
        const val = String(overridePatch[f.key] ?? '').trim();
        if (f.secret && !val && cfg[f.key]) continue;
        merged[f.key] = val;
      }
      cfg = merged;
    }
    return provider.testConnection(cfg);
  }
}

module.exports = { SmsChannelRegistry };
