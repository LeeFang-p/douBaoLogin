'use strict';

/**
 * 接码渠道 1：卡池自动取号渠道（apiLogin / getPhone / getCode）
 * 对应已实测跑通的 sms_login_native.js auto2 协议。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeBase(domain) {
  const d = String(domain || '').trim().replace(/\/+$/, '');
  if (!d) throw new Error('缺少接码平台域名（domain）');
  return /^https?:\/\//.test(d) ? d : `http://${d}`;
}

function makeFetchOpts(cfg) {
  const proxy = String(cfg?.proxy || '').trim();
  if (!proxy) return {};
  try {
    const { ProxyAgent } = require('undici');
    return { dispatcher: new ProxyAgent(proxy) };
  } catch {
    return {};
  }
}

async function apiLogin(cfg) {
  const base = normalizeBase(cfg.domain);
  const url = `${base}/api/user/apiLogin?username=${encodeURIComponent(cfg.username || '')}&password=${encodeURIComponent(cfg.password || '')}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000), ...makeFetchOpts(cfg) });
  const data = await resp.json();
  if (data?.code !== 200 || !data?.result?.token) {
    throw new Error(`平台登录失败: ${data?.msg || JSON.stringify(data).slice(0, 180)}`);
  }
  return String(data.result.token);
}

async function apiGetPhone(cfg, token) {
  try {
    const base = normalizeBase(cfg.domain);
    const url = `${base}/api/phone/getPhone?productId=${encodeURIComponent(cfg.productId || '')}&username=${encodeURIComponent(cfg.username || '')}&token=${encodeURIComponent(token)}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000), ...makeFetchOpts(cfg) });
    return await resp.json();
  } catch {
    return null;
  }
}

async function apiGetCode(cfg, token, digits) {
  try {
    const base = normalizeBase(cfg.domain);
    const url = `${base}/api/phone/getCode?productId=${encodeURIComponent(cfg.productId || '')}&username=${encodeURIComponent(cfg.username || '')}&token=${encodeURIComponent(token)}&phone=${encodeURIComponent(digits)}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000), ...makeFetchOpts(cfg) });
    const data = await resp.json();
    if (data?.code === 200 && data?.result?.code) {
      return String(data.result.code).trim();
    }
    return null;
  } catch {
    return null;
  }
}

const cardPoolV1Provider = {
  meta: {
    id: 'card_pool_v1',
    name: '卡池自动取号 (API)',
    mode: 'auto_pool',
    badge: '已验证',
    description: '支持 apiLogin / getPhone / getCode 自动循环取号并轮询豆包验证码，卡余量不足时自动重试等待。',
    configFields: [
      { key: 'domain', label: '平台域名 / IP:端口', placeholder: '例如 13.230.80.128:8000', required: true },
      { key: 'username', label: '平台账号', placeholder: '接码平台用户名', required: true },
      { key: 'password', label: '平台密码', placeholder: '接码平台密码', required: true, secret: true },
      { key: 'productId', label: '项目 ID', placeholder: '例如 408', required: true },
      { key: 'proxy', label: '接口代理（可选）', placeholder: '例如 http://127.0.0.1:7897，留空直连', required: false },
    ],
  },

  validateConfig(cfg = {}) {
    for (const f of this.meta.configFields) {
      if (f.required && !String(cfg[f.key] || '').trim()) {
        throw new Error(`渠道「${this.meta.name}」缺少必填配置：${f.label}`);
      }
    }
  },

  async testConnection(cfg) {
    this.validateConfig(cfg);
    const t0 = Date.now();
    const token = await apiLogin(cfg);
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      message: `平台登录成功（Token 长度 ${token.length}，耗时 ${Date.now() - t0}ms）`,
    };
  },

  async acquirePhone(cfg, { signal, onLog = () => {}, timeoutMs = 300_000 } = {}) {
    this.validateConfig(cfg);
    const token = await apiLogin(cfg);
    const start = Date.now();
    let n = 0;
    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) throw new Error('任务已停止');
      n++;
      const r = await apiGetPhone(cfg, token);
      if (r && r.code === 200 && r.result && r.result.phones) {
        const ph = String(r.result.phones).replace(/\D/g, '');
        if (/^\d{11}$/.test(ph)) {
          onLog(`第 ${n} 次取号成功：${ph}`);
          return { phone: ph, token };
        }
      } else if (n === 1 || n % 15 === 0) {
        onLog(`第 ${n} 次取号等待中：${r?.msg || '卡余量不足/网络波动'}`);
      }
      await sleep(600);
    }
    throw new Error('取号超时：5 分钟内未获取到可用手机号');
  },

  async snapshotStaleCode(cfg, phone, { token } = {}) {
    if (!token) return null;
    return apiGetCode(cfg, token, phone);
  },

  async waitForCode(cfg, phone, { token, staleCode = null, signal, onLog = () => {}, timeoutMs = 180_000 } = {}) {
    const activeToken = token || (await apiLogin(cfg));
    const start = Date.now();
    let n = 0;
    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) throw new Error('任务已停止');
      n++;
      const code = await apiGetCode(cfg, activeToken, phone);
      if (code && code !== staleCode) {
        onLog(`第 ${n} 次轮询收到验证码：${code}`);
        return code;
      }
      if (n % 10 === 0) {
        onLog(`等待验证码中（已轮询 ${Math.round((Date.now() - start) / 1000)}s）...`);
      }
      await sleep(1500);
    }
    throw new Error('3 分钟内未收到豆包验证码');
  },
};

module.exports = { cardPoolV1Provider };
