'use strict';

/**
 * 豆包账号"源头去水印 + 合规承诺"自动设置。
 *
 * 抓包逆向自豆包桌面客户端（www.doubao.com），账号级云端设置，仅靠 cookie 鉴权：
 *   1) POST /privacy/watermark_config/set   {"configs":[{"object":150,"value":1,"version":0}]}  图片视频无水印
 *   2) POST /creativity/user_config/set     {"config_type":1,"config_value":{"watermark_option":{"is_on":true}}}  确认去除 AI 水印
 *   3) POST /creativity/user_config/set     {"config_type":2,"config_value":{"portrait_auth":{"status":1,"source":1}}}  素材合规承诺
 * 读取（用于状态检测）：
 *   - POST /privacy/watermark_config/get   {"objects":[150]}
 *   - POST /creativity/user_config/get     {}
 *
 * 所有请求必须带该账号自己的完整 cookie（含 sessionid / LARK_SUITE_ACCESS_TOKEN），
 * 用 Node 全局 fetch 直连即可，无需浏览器通道。
 */

const { buildDoubaoHeaders, absorbSetCookies, chromeFetch, formatCookiesHeader } = require('./http-persona');

const BASE = 'https://www.doubao.com';
const TIMEOUT_MS = 15000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (minMs, maxMs) => sleep(minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1)));

function cookiesToHeader(cookies) {
  return formatCookiesHeader(cookies);
}

function buildWebQuery(cookies, opts = {}) {
  const ck = cookies && typeof cookies === 'object' ? cookies : {};
  const qs = new URLSearchParams({
    version_code: '20800',
    language: 'zh',
    device_platform: 'web',
    doubao_device_platform: 'web',
    aid: '497858',
    real_aid: '497858',
    os: 'windows',
    pc_version: '3.48.5',
    doubao_pc_version: '3.48.5',
    samantha_web: '1',
    web_platform: 'browser',
  });
  const did = String(ck.device_id || opts.deviceId || '').trim();
  const wid = String(ck.web_id || opts.webId || '').trim();
  const svid = String(ck.s_v_web_id || opts.fp || '').trim();
  if (did) qs.set('device_id', did);
  if (wid) qs.set('web_id', wid);
  if (svid && !/^verify_\d+$/.test(svid)) qs.set('fp', svid);
  return qs.toString();
}

function makeHeaders(cookies) {
  return buildDoubaoHeaders({
    cookie: cookiesToHeader(cookies),
    origin: BASE,
    referer: `${BASE}/chat/`,
    secFetchSite: 'same-origin',
    contentType: 'application/json',
    extra: { 'agw-js-conv': 'str' },
  });
}

async function call(cookies, apiPath, body, opts = {}) {
  const { log, retries = 2 } = opts;
  const sep = apiPath.includes('?') ? '&' : '?';
  const url = `${BASE}${apiPath}${sep}${buildWebQuery(cookies, opts)}`;
  let resp = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      resp = await chromeFetch(url, {
        method: 'POST',
        headers: makeHeaders(cookies),
        body: JSON.stringify(body),
        timeoutMs: TIMEOUT_MS,
      });
      absorbSetCookies(resp, cookies);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
  }
  if (lastErr || !resp) {
    const detail = (lastErr && (lastErr.cause?.code || lastErr.cause?.message || lastErr.message)) || 'fetch failed';
    if (log) log(`[去水印] 请求失败 ${apiPath}（已重试 ${retries} 次）: ${detail}`);
    return { ok: false, error: detail, code: null };
  }
  let json;
  try {
    json = await resp.json();
  } catch {
    const text = await resp.text().catch(() => '');
    if (log) log(`[去水印] 非JSON响应 ${apiPath}: HTTP ${resp.status} ${text.slice(0, 120)}`);
    return { ok: false, error: `HTTP ${resp.status} 非JSON响应`, code: null };
  }
  const code = Number(json && json.code);
  // 业务成功：code === 0；"登录已过期"(710012001)/"用户不合法"(710012000) 视为失效
  const ok = code === 0;
  return { ok, code, msg: json && json.msg, data: json && json.data };
}

/** 对单个账号应用完整设置（3 个写接口）。cookies 为该账号完整 cookie 对象。 */
async function applySetup(cookies, { log } = {}) {
  const steps = [
    ['无水印', '/privacy/watermark_config/set', { configs: [{ object: 150, value: 1, version: 0 }] }],
    ['去水印确认', '/creativity/user_config/set', { config_type: 1, config_value: { watermark_option: { is_on: true } } }],
    ['合规承诺', '/creativity/user_config/set', { config_type: 2, config_value: { portrait_auth: { status: 1, source: 1 } } }],
  ];
  const results = [];
  for (let i = 0; i < steps.length; i += 1) {
    if (i > 0) await jitter(1500, 4000); // 消除“毫秒级三连写”机器特征
    const [name, path, body] = steps[i];
    const r = await call(cookies, path, body, { log });
    results.push({ name, ...r });
    if (!r.ok) break; // 任一步失败（如登录过期）后续大概率也失败，提前中止
  }
  const ok = results.length === steps.length && results.every((r) => r.ok);
  const failed = results.find((r) => !r.ok);
  return {
    ok,
    steps: results,
    error: ok ? '' : (failed ? `${failed.name}: ${failed.msg || failed.error || ('code=' + failed.code)}` : ''),
    expired: results.some((r) => r.code === 710012001 || r.code === 710012000),
  };
}

/** 检测单个账号当前设置状态（2 个读接口）。 */
async function checkStatus(cookies, { log } = {}) {
  const wm = await call(cookies, '/privacy/watermark_config/get', { objects: [150] }, { log });
  await jitter(500, 1200);
  const uc = await call(cookies, '/creativity/user_config/get', {}, { log });
  const expired = wm.code === 710012001 || wm.code === 710012000
    || uc.code === 710012001 || uc.code === 710012000;
  if (!wm.ok && !expired) {
    return { ok: false, expired, done: false, error: wm.msg || wm.error || '读取水印配置失败' };
  }
  const wmCfg = (wm.data && wm.data.configs || []).find((c) => Number(c.object) === 150);
  const noWatermark = Boolean(wmCfg && Number(wmCfg.value) === 1);
  const cmap = (uc.data && uc.data.config_map) || {};
  const option = Boolean(cmap['1'] && cmap['1'].watermark_option && cmap['1'].watermark_option.is_on);
  const portrait = Boolean(cmap['2'] && cmap['2'].portrait_auth && Number(cmap['2'].portrait_auth.status) === 1);
  return {
    ok: wm.ok && uc.ok,
    expired,
    noWatermark,
    option,
    portrait,
    done: noWatermark && option && portrait,
  };
}

module.exports = { applySetup, checkStatus, cookiesToHeader };
