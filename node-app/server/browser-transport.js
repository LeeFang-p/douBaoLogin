'use strict';

/**
 * 浏览器传输层。
 *
 * 为什么需要它：passport 的 sms_login 除了 x-tt-passport-aid-sign（已还原）外，
 * 还要求前端 SDK 在运行时生成的 sign / a_bogus 等风控参数。这部分依赖设备指纹、
 * 运行时状态和混淆代码，离线复现代价极高且极易失效。
 *
 * 做法：用真实 Chrome 打开豆包站点，把请求放进页面上下文发起，
 * 让页面自己的 SDK 去补全签名，Node 只负责调度与结果回收。
 * 这样签名始终由官方 SDK 生成，天然跟随其版本变化。
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHROME_CANDIDATES = [
  process.env.DOUBAO_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

const HOME_URL = process.env.DOUBAO_HOME_URL || 'https://www.doubao.com/chat/';
const IDLE_MS = Number(process.env.DOUBAO_BROWSER_IDLE_MS || 10 * 60 * 1000);

function findChrome() {
  for (const item of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(item)) return item;
    } catch {
      /* ignore */
    }
  }
  throw new Error('未找到可用的 Chrome / Edge，可通过环境变量 DOUBAO_CHROME 指定浏览器路径');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BrowserTransport {
  constructor({ profileDir, proxy = '', logger } = {}) {
    this.profileDir = profileDir || path.join(process.cwd(), '.doubao-browser-profile');
    this.proxy = proxy;
    this.log = logger || (() => {});
    this.proc = null;
    this.ws = null;
    this.port = 0;
    this.pending = new Map();
    this.seq = 0;
    this.ready = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
  }

  /** 串行化所有页面操作，避免并发请求互相干扰。 */
  run(task) {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  async ensure() {
    if (!this.ready) {
      this.ready = this.#launch().catch((err) => {
        this.ready = null;
        throw err;
      });
    }
    return this.ready;
  }

  async #launch() {
    const chrome = findChrome();
    this.port = 9400 + Math.floor(Math.random() * 400);
    fs.mkdirSync(this.profileDir, { recursive: true });

    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-blink-features=AutomationControlled',
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.profileDir}`,
      '--window-size=1440,1000',
      'about:blank',
    ];
    if (this.proxy) args.splice(2, 0, `--proxy-server=${this.proxy}`);

    this.log('[浏览器] 启动本地 Chrome 作为签名通道');
    this.proc = spawn(chrome, args, { stdio: 'ignore', windowsHide: true });
    this.proc.on('exit', () => {
      this.proc = null;
      this.ws = null;
      this.ready = null;
    });

    let target = null;
    for (let i = 0; i < 40; i += 1) {
      await sleep(300);
      try {
        const list = await fetch(`http://127.0.0.1:${this.port}/json/list`).then((r) => r.json());
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch {
        /* 还没起来 */
      }
    }
    if (!target) throw new Error('浏览器启动超时（调试端口未就绪）');

    await this.#connect(target.webSocketDebuggerUrl);
    await this.#send('Page.enable');
    await this.#send('Runtime.enable');
    await this.#send('Network.enable');

    this.log('[浏览器] 打开豆包站点，等待页面 SDK 就绪');
    await this.#send('Page.navigate', { url: HOME_URL });
    await sleep(6000);
    await this.#waitSdkReady();
    this.log('[浏览器] 页面 SDK 已就绪，后续请求将由页面自动补全签名');
  }

  #connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const done = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          done(msg);
        }
      };
      ws.onerror = () => reject(new Error('无法连接浏览器调试通道'));
      ws.onopen = () => {
        this.ws = ws;
        resolve();
      };
    });
  }

  #send(method, params = {}) {
    if (!this.ws) return Promise.reject(new Error('浏览器通道未建立'));
    this.seq += 1;
    const id = this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`浏览器指令超时：${method}`));
      }, 60000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || method));
        else resolve(msg.result || {});
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async #evaluate(expression, { awaitPromise = true, timeout = 45000 } = {}) {
    const res = await this.#send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      timeout,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`页面脚本执行失败：${detail}`);
    }
    return res.result?.value;
  }

  async #waitSdkReady() {
    for (let i = 0; i < 30; i += 1) {
      const ok = await this.#evaluate(
        `Boolean(window.fetch && location.host && document.readyState === 'complete')`,
        { awaitPromise: false },
      ).catch(() => false);
      if (ok) return;
      await sleep(600);
    }
    throw new Error('豆包页面加载超时，请检查网络后重试');
  }

  /** 页面健康检查：落到错误页 / 未加载完成时重新导航。 */
  async #ensureHealthy() {
    const state = await this.#evaluate(
      `JSON.stringify({ href: location.href, ready: document.readyState === 'complete', host: location.host })`,
      { awaitPromise: false },
    ).catch(() => null);
    let info = null;
    try {
      info = state ? JSON.parse(state) : null;
    } catch {
      info = null;
    }
    const healthy = info && /doubao\.com$/.test(info.host || '') && info.ready;
    if (!healthy) {
      this.log('[浏览器] 页面状态异常，正在重新加载');
      await this.#send('Page.navigate', { url: HOME_URL }).catch(() => {});
      await sleep(6000);
      await this.#waitSdkReady();
      this.log('[浏览器] 页面已恢复');
    }
  }

  touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.close().catch(() => {});
    }, IDLE_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  /** 读取浏览器中的 Cookie（含 HttpOnly）。 */
  async cookies() {
    const { cookies } = await this.#send('Network.getAllCookies');
    const map = {};
    for (const c of cookies || []) {
      if (!/doubao\.com$/.test(c.domain.replace(/^\./, ''))) continue;
      map[c.name] = c.value;
    }
    return map;
  }

  /** 把落盘的 Cookie 注入浏览器（会话恢复 / 续期前同步）。 */
  async setCookies(map) {
    await this.ensure();
    const entries = Object.entries(map || {}).filter(([name, value]) => name && value);
    if (!entries.length) return 0;
    const cookies = entries.map(([name, value]) => ({
      name,
      value: String(value),
      domain: '.doubao.com',
      path: '/',
      secure: true,
      expires: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
    }));
    await this.#send('Network.setCookies', { cookies });
    return cookies.length;
  }

  /** 重新加载豆包首页：登录态下前端 SSO 会校验会话并触发 Passport 滑动续期。 */
  async reload() {
    await this.ensure();
    this.touch();
    return this.run(async () => {
      this.log('[浏览器] 重新加载豆包页面（触发 SSO 会话校验）');
      await this.#send('Page.navigate', { url: HOME_URL });
      await sleep(6000);
      await this.#waitSdkReady();
    });
  }

  /** 导航到任意 doubao 页面并等待 SDK 就绪（扫码确认后落地用）。 */
  async navigate(url) {
    await this.ensure();
    this.touch();
    return this.run(async () => {
      this.log(`[浏览器] 导航到 ${String(url).slice(0, 80)}`);
      await this.#send('Page.navigate', { url });
      await sleep(6000);
      await this.#waitSdkReady();
    });
  }

  /**
   * 在页面上下文发起一次 passport 请求，由页面 SDK 补全签名。
   * csrf 通过 CDP 读取后注入，避免依赖 document.cookie（错误页/受限态下会抛 SecurityError）。
   * @returns {Promise<{status:number, text:string}>}
   */
  async request({ url, method = 'POST', form = null, traceId }) {
    await this.ensure();
    this.touch();

    return this.run(async () => {
      await this.#ensureHealthy();

      const all = await this.cookies();
      const csrf = all.passport_csrf_token || all.passport_csrf_token_default || '';

      const buildExpr = (data) => `(async () => {
        const req = ${JSON.stringify(data)};
        const headers = {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-tt-passport-csrf-token': req.csrf || '',
        };
        try {
          const r = await fetch(req.url, {
            method: req.method,
            credentials: 'include',
            headers,
            body: req.form ? new URLSearchParams(req.form).toString() : undefined,
          });
          const text = await r.text();
          return JSON.stringify({ status: r.status, text });
        } catch (e) {
          return JSON.stringify({ status: 0, text: '', error: String(e && e.message || e) });
        }
      })()`;

      const runOnce = async (data) => JSON.parse((await this.#evaluate(buildExpr(data))) || '{}');

      let out;
      try {
        out = await runOnce({ url, method, form, traceId, csrf });
      } catch (err) {
        // 页面状态导致的执行失败（如 SecurityError）：重载一次再试
        this.log(`[浏览器] 页面执行异常（${String(err.message).slice(0, 60)}），重载后重试`);
        await this.#send('Page.navigate', { url: HOME_URL }).catch(() => {});
        await sleep(6000);
        await this.#waitSdkReady();
        const fresh = await this.cookies();
        out = await runOnce({
          url,
          method,
          form,
          traceId,
          csrf: fresh.passport_csrf_token || fresh.passport_csrf_token_default || '',
        });
      }

      if (out.error) throw new Error(`页面请求失败：${out.error}`);
      return { status: out.status, text: out.text };
    });
  }

  async close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    try {
      if (this.ws) this.ws.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.ready = null;
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* ignore */
      }
      this.proc = null;
    }
  }
}

module.exports = {
  BrowserTransport,
  findChrome,
  randomTraceId: () => crypto.randomBytes(4).toString('hex'),
  sleep,
};

/** 同一 profile 目录复用同一个浏览器实例，页面只加载一次。 */
const shared = new Map();

function getSharedTransport({ profileDir, proxy = '', logger } = {}) {
  const key = path.resolve(profileDir || path.join(process.cwd(), '.doubao-browser-profile'));
  let entry = shared.get(key);
  if (!entry) {
    entry = new BrowserTransport({ profileDir: key, proxy });
    shared.set(key, entry);
  }
  if (typeof logger === 'function') {
    const prev = entry.log;
    entry.log = (...args) => {
      try {
        prev(...args);
      } catch {
        /* ignore */
      }
      logger(...args);
    };
  }
  return entry;
}

async function shutdownBrowsers() {
  const all = Array.from(shared.values());
  shared.clear();
  await Promise.all(all.map((b) => b.close().catch(() => {})));
}

module.exports.getSharedTransport = getSharedTransport;
module.exports.shutdownBrowsers = shutdownBrowsers;
