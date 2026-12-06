/**
 * doubao-signer.mjs —— 豆包风控签名器（常驻 jsdom 沙箱池跑官方 webmssdk）
 *
 * 架构对齐 catcup/website 项目 lib/gnarly-signer.mjs 的思路（2026-12-06）：
 *   - 每个沙箱 = 一个 JSDOM 实例 + 注入 webmssdk.es5.js，签名毫秒级；
 *   - 沙箱按 UA 池化（LRU），进程内复用，避免「每次签名 spawn node 重建 jsdom」的 1~2s 开销；
 *   - CLI 兼容模式：node doubao-signer.mjs [url] 输出单行签名（与 sign_xbogus.js 行为一致）。
 *
 * 逆向结论（实证，勿凭感觉改）：
 *   1. /creativity/canvas_workspace/tool/exec 是唯一强制风控签名的画布接口；
 *      浏览器前端用 a_bogus，服务端同样接受 X-Bogus（2026-12-05 实测等价）。
 *   2. 本 bundle（webmssdk.es5.js，1.0.0.43，来自 lf-security.bytegoofy.com）的
 *      byted_acrawler.frontierSign 只产出 X-Bogus（16 位变体，非 TikTok 28 位 DFS 前缀）。
 *   3. frontierSign({}) 不带 URL 也能出签，且服务端不绑定参数/账号 → 签名输入不敏感，
 *      但为了未来兼容仍支持传 url（frontierSign({url})）。
 *   4. conversation 链路（/samantha/chat/completion）加 X-Bogus 反触发 710022004 人机验证，
 *      免签名才是正解 —— 签名器只服务画布链路，不要接到对话链路上。
 *
 * 环境对齐（与 sign_xbogus.js 一致，缺一项 SDK 抛错或算出无效值）：
 *   navigator.hardwareConcurrency/deviceMemory/languages/platform/vendor/maxTouchPoints/webdriver
 *   screen 1920x1080、window inner/outer 尺寸、devicePixelRatio=1。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_PATH = path.join(__dirname, 'webmssdk.es5.js');
const RAW_BUNDLE = fs.readFileSync(BUNDLE_PATH, 'utf-8');

export const DEFAULT_UA =
  process.env.DOUBAO_SIGN_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const POOL_MAX = Math.max(1, Number(process.env.DOUBAO_SIGN_POOL) || 4);

// ---- jsdom 沙箱（与 sign_xbogus.js 的 buildWindow 逐项一致）----
function makeSandbox(ua) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://www.doubao.com/chat/',
    referrer: 'https://www.doubao.com/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    userAgent: ua,
  });
  const w = dom.window;
  // 注意：sign_xbogus.js（CJS 宽松模式）里直接赋值 getter-only 属性会静默失败，
  // ESM 严格模式会抛错 —— 这里统一用 defineProperty 保证真正生效。
  const def = (obj, key, value) => Object.defineProperty(obj, key, { configurable: true, value });
  def(w.navigator, 'hardwareConcurrency', 8);
  def(w.navigator, 'deviceMemory', 8);
  def(w.navigator, 'languages', ['zh-CN', 'zh', 'en']);
  def(w.navigator, 'platform', 'Win32');
  def(w.navigator, 'vendor', 'Google Inc.');
  def(w.navigator, 'maxTouchPoints', 0);
  def(w.navigator, 'webdriver', false);
  def(w, 'screen', {
    width: 1920, height: 1080, availWidth: 1920, availHeight: 1040,
    colorDepth: 24, pixelDepth: 24,
  });
  def(w, 'innerWidth', 1920);
  def(w, 'innerHeight', 937);
  def(w, 'devicePixelRatio', 1);
  def(w, 'outerWidth', 1920);
  def(w, 'outerHeight', 1040);
  w.eval(RAW_BUNDLE);
  const ac = w.byted_acrawler;
  if (!ac || typeof ac.frontierSign !== 'function') {
    throw new Error('webmssdk 未正确挂载 byted_acrawler.frontierSign');
  }
  return { window: w, ac, lastUsed: Date.now() };
}

// ---- 沙箱池（按 UA 键控，LRU 淘汰）----
const pool = new Map(); // ua -> sandbox
function getSandbox(ua) {
  const hit = pool.get(ua);
  if (hit) { hit.lastUsed = Date.now(); return hit; }
  const sb = makeSandbox(ua);
  pool.set(ua, sb);
  // LRU：超限淘汰最久未用
  if (pool.size > POOL_MAX) {
    const sorted = [...pool.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [k, v] of sorted.slice(0, pool.size - POOL_MAX)) {
      try { v.window.close(); } catch { /* ignore */ }
      pool.delete(k);
    }
  }
  return sb;
}

/**
 * 生成豆包 X-Bogus 签名。
 * @param {{url?: string, ua?: string}} [o] url 参与签名输入（实测服务端不绑定，可不传）
 * @returns {string} X-Bogus
 */
export function sign(o = {}) {
  const ua = o.ua || DEFAULT_UA;
  const sb = getSandbox(ua);
  let res;
  if (o.url) res = sb.ac.frontierSign({ url: String(o.url) });
  else res = sb.ac.frontierSign({});
  const sig = res && (res['X-Bogus'] || res['x-bogus'] || res.xBogus);
  if (!sig) throw new Error('签名结果不含 X-Bogus: ' + JSON.stringify(res));
  return String(sig);
}

export function poolSize() { return pool.size; }

export function closeAll() {
  for (const [, v] of pool) { try { v.window.close(); } catch { /* ignore */ } }
  pool.clear();
}

// ---- CLI 兼容模式：node doubao-signer.mjs [url] ----
// 输出单行签名，与 sign_xbogus.js 行为一致（可互为替代）。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const target = process.argv[2] || '';
    process.stdout.write(target ? sign({ url: target }) : sign());
  } catch (e) {
    process.stderr.write(String((e && e.stack) || e));
    process.exit(1);
  }
}
