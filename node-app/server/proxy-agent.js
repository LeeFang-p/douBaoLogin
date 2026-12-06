'use strict';

/**
 * 飞书链路代理接线：从代理池取代理 → 复用 undici ProxyAgent（按 URL 缓存）。
 *
 * 使用方式：宿主（index.js）把 proxyPool.acquire 传给业务类（FeishuPassport /
 * FeishuWebRegister）的 proxyProvider 选项；业务类每次请求前调 dispatcherFor
 * 取 dispatcher。代理池为空/禁用时返回直连 Agent。
 */

let undici = null;
try { undici = require('undici'); } catch { /* undici 不可用时全部直连 */ }

const agents = new Map(); // proxyUrl -> ProxyAgent（跨请求复用连接池）
const MAX_AGENTS = 64;    // 简单上限，防代理频繁轮换导致句柄泄漏

function agentFor(proxyUrl) {
  if (!undici || !proxyUrl) return null;
  let agent = agents.get(proxyUrl);
  if (!agent) {
    try {
      agent = new undici.ProxyAgent(proxyUrl);
    } catch {
      return null;
    }
    agents.set(proxyUrl, agent);
    if (agents.size > MAX_AGENTS) {
      const first = agents.keys().next().value;
      agents.delete(first);
    }
  }
  return agent;
}

const maskProxy = (url) => String(url || '').replace(/\/\/[^@/]*@/, '//***@');

module.exports = { dispatcherFor: agentFor, agentFor, maskProxy };
