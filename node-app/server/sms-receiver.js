'use strict';
/**
 * 接码平台模块 —— 四方 SMS 列表接口
 *
 * 数据来源（用户提供的令牌）：
 *   GET http://sms.newszfang.vip:3000/api/smslist?token=<TOKEN>
 *   页面: http://sms.newszfang.vip:3000/<TOKEN>
 *
 * 返回示例：
 *   [{ id, number, content, time, simnum, com }, ...]
 *   content: "【豆包】验证码423319，用于手机验证码登录，5分钟内有效。..."
 *   simnum:  "17*****9078"   // 接收号码掩码（前2/3 + 星号 + 后4）
 *
 * 提供的能力：
 *   - fetchMessages(): 拉取全部短信
 *   - extractCode(content): 从短信正文提取 6 位验证码
 *   - pickCode(messages, { phone, since, brand }): 按手机号/时间/品牌筛选最佳验证码
 *   - waitForCode(opts): 轮询等待，直到拿到验证码或超时
 */

const DEFAULT_BASE = process.env.SMS_RECEIVER_BASE || 'http://sms.newszfang.vip:3000';
// 默认令牌来自用户提供的链接末尾 id；可用环境变量覆盖
const DEFAULT_TOKEN =
  process.env.SMS_RECEIVER_TOKEN || '59fb4f5e82fbb666c24c8b948e1cc431';

const { execFile } = require('node:child_process');

/**
 * fetch 失败时的 curl 兜底：undici 对纯 HTTP 目标的代理转发偶发 UND_ERR_SOCKET，
 * 而 curl（走同一代理）在网络恢复窗口内更稳。仅在本机代理可用时生效。
 */
function curlFallback(url) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
  const args = ['-s', '-m', '12'];
  if (proxy) args.push('-x', proxy);
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile('curl', args, { timeout: 15 * 1000, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从短信正文里提取 6 位验证码。优先"验证码"字样后面的数字。 */
function extractCode(content) {
  const text = String(content || '');
  // 1) 明确的验证码语义：验证码/动态码/校验码 + 可选分隔 + 6位
  let m = text.match(/(?:验证码|动态码|校验码|登录码)[^0-9]{0,8}(\d{6})(?!\d)/);
  if (m) return m[1];
  // 2) 【品牌】xxx 6位数字 xxx，如 "验证码是 123456"
  m = text.match(/(?:是|为|code|CODE)\D{0,4}(\d{6})(?!\d)/);
  if (m) return m[1];
  // 3) 兜底：正文中独立的 6 位数字（排除长数字串）
  m = text.match(/(?<!\d)(\d{6})(?!\d)/);
  return m ? m[1] : '';
}

/** 解析接码平台时间 "2026-12-02 10:10:39" 为毫秒时间戳（本地时区）。 */
function parseTime(value) {
  if (!value) return 0;
  // 兼容 "2026-12-02 10:10:39" / "2026/12/02 10:10:39" / ISO
  const m = String(value).match(
    /(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2}):(\d{1,2})/,
  );
  if (m) {
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  }
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

/** 手机号掩码匹配：simnum="17*****9078" 对 phone="13800138000" */
function phoneMatches(simnum, phone) {
  const mask = String(simnum || '').trim();
  const num = String(phone || '').replace(/\D/g, '').slice(-11);
  if (!mask || !num) return false;
  // 取掩码的可见前缀（去掉星号后的前段与后段）
  const parts = mask.split(/\*+/);
  const prefix = parts[0] || '';
  const suffix = parts[parts.length - 1] || '';
  if (prefix && !num.startsWith(prefix)) return false;
  if (suffix && !num.endsWith(suffix)) return false;
  return true;
}

/**
 * 从短信列表里挑出最匹配的验证码。
 * @returns { code, message, reason } 或 null
 */
function pickCode(messages, { phone = '', since = 0, brand = '豆包|飞书|lark|feishu|doubao' } = {}) {
  const brandRe = brand ? new RegExp(brand, 'i') : null;
  const brandMsgs = [];
  const otherMsgs = [];

  for (const item of messages || []) {
    const code = extractCode(item.content);
    if (!code) continue;
    const ts = parseTime(item.time);
    const rec = { code, ts, message: item.content, id: item.id, simnum: item.simnum, time: item.time };
    const isBrand = !brandRe || brandRe.test(item.content);
    if (isBrand) brandMsgs.push(rec);
    else otherMsgs.push(rec);
  }

  const choose = (list, strictTime) => {
    let cand = list;
    // 时间过滤：只保留 since（发送验证码时刻）之后到达的；留 2s 容差。
    // strictTime=true 时若没有新短信则返回 null（让轮询继续等），避免误取旧验证码。
    if (since) {
      const fresh = cand.filter((x) => x.ts >= since - 2000);
      if (fresh.length) cand = fresh;
      else if (strictTime) return null;
    }
    // 手机号匹配：掩码命中优先
    if (phone) {
      const matched = cand.filter((x) => phoneMatches(x.simnum, phone));
      if (matched.length) cand = matched;
      else if (strictTime) return null;
    }
    // 按时间倒序取最新
    cand.sort((a, b) => b.ts - a.ts);
    return cand[0] || null;
  };

  // 指定了 since：严格只认发码后的新短信，避免竞态下取到上一条旧码
  const hit = since
    ? choose(brandMsgs, true) || choose(otherMsgs, true)
    : choose(brandMsgs, false) || choose(otherMsgs, false);
  if (!hit) return null;
  return {
    code: hit.code,
    message: hit.message,
    time: hit.time,
    simnum: hit.simnum,
    reason: brandRe && brandRe.test(hit.message) ? 'brand' : 'fallback',
  };
}

class SmsReceiver {
  constructor({ baseUrl = DEFAULT_BASE, token = DEFAULT_TOKEN, logger = () => {} } = {}) {
    this.baseUrl = String(baseUrl || DEFAULT_BASE).replace(/\/$/, '');
    this.token = String(token || DEFAULT_TOKEN);
    this.log = logger;
  }

  setLogger(fn) {
    if (typeof fn === 'function') this.log = fn;
  }

  /** 拉取短信列表原始数组。 */
  async fetchMessages() {
    if (!this.token) throw new Error('接码平台 token 未配置');
    const url = `${this.baseUrl}/api/smslist?token=${encodeURIComponent(this.token)}`;
    let text = '';
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15 * 1000),
      });
      text = await res.text();
      if (!res.ok) text = ''; // 502 等网关错误走 curl 兜底
    } catch {
      text = '';
    }
    if (!text) {
      try {
        text = await curlFallback(url);
      } catch (err) {
        throw new Error(`接码平台拉取失败（fetch + curl 双通道）：${err.message}`);
      }
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`接码平台返回非 JSON：${text.slice(0, 120)}`);
    }
    return Array.isArray(data) ? data : data?.data || [];
  }

  /** 立即取一次匹配的验证码。 */
  async getCode(opts = {}) {
    const messages = await this.fetchMessages();
    return pickCode(messages, opts);
  }

  /**
   * 轮询等待验证码。
   * @param opts.phone 手机号（用于掩码匹配）
   * @param opts.since 起始时间戳（send-code 时刻）
   * @param opts.timeoutMs 总超时，默认 60s
   * @param opts.intervalMs 轮询间隔，默认 2s
   */
  async waitForCode(opts = {}) {
    const { timeoutMs = 60_000, intervalMs = 2000 } = opts;
    const deadline = Date.now() + timeoutMs;
    let lastCount = -1;
    while (Date.now() < deadline) {
      try {
        const messages = await this.fetchMessages();
        if (messages.length !== lastCount) {
          lastCount = messages.length;
          this.log(`[接码] 短信列表 ${messages.length} 条`);
        }
        const hit = pickCode(messages, opts);
        if (hit) {
          this.log(`[接码] 命中验证码 ${hit.code}（来源 ${hit.simnum || '?'}, ${hit.time || '?'}）`);
          return hit;
        }
      } catch (err) {
        this.log(`[接码] 拉取失败：${err.message}`);
      }
      await sleep(intervalMs);
    }
    const err = new Error('等待接码超时：未在限定时间内收到验证码短信，请确认该号码能收到平台短信后重试');
    err.name = 'SmsTimeoutError';
    err.code = 'SMS_TIMEOUT';
    throw err;
  }

  /** 当前配置摘要（不泄露完整 token）。 */
  config() {
    return {
      baseUrl: this.baseUrl,
      tokenSet: Boolean(this.token),
      tokenTail: this.token ? this.token.slice(-6) : '',
    };
  }
}

module.exports = {
  SmsReceiver,
  extractCode,
  parseTime,
  phoneMatches,
  pickCode,
  DEFAULT_BASE,
  DEFAULT_TOKEN,
};
