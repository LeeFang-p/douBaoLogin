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
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  loadProfile,
  buildInitScript,
  buildProbeScript,
  verifyProbe,
  looksSoftwareGl,
  describePersona,
} = require('./fingerprint');
const { createLocalProxyBridge } = require('./local-proxy-relay');
const { isInternalCookieKey } = require('./http-persona');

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
// 空闲回收：浏览器最后一次操作后多久自动关闭。默认 90s（原 3min 太长，批量残留
// 期间长时间占着内存/CPU）。可用 DOUBAO_BROWSER_IDLE_MS 覆盖。
const IDLE_MS = Number(process.env.DOUBAO_BROWSER_IDLE_MS || 90 * 1000);
// 全局同时存活的 headless 浏览器上限：超出的启动请求排队等待，
// 防止批量授权时几十个浏览器并存把内存/CPU 打爆导致「浏览器启动超时」。
const MAX_LIVE_BROWSERS = Number(process.env.DOUBAO_MAX_BROWSERS || 8);
let liveBrowsers = 0;
const slotWaiters = [];
// 名额水位日志：写入 slot-debug.log 便于诊断「上限失效/僵尸浏览器」问题
function slotLog(action) {
  try {
    const stack = (new Error().stack || '')
      .split('\n')
      .slice(3, 6)
      .map((s) => s.trim().replace(/^at\s+/, ''))
      .join(' <- ');
    fs.appendFileSync(
      path.join(__dirname, 'slot-debug.log'),
      `${new Date().toISOString()} ${action} live=${liveBrowsers} waiters=${slotWaiters.length} | ${stack}\n`,
    );
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function acquireBrowserSlot() {
  if (liveBrowsers < MAX_LIVE_BROWSERS) {
    liveBrowsers += 1;
    slotLog('acquire');
    return Promise.resolve();
  }
  slotLog('queue');
  return new Promise((resolve) => slotWaiters.push(resolve));
}

function releaseBrowserSlot() {
  // 名额转让：有排队者时直接把名额交给下一个（计数不递减——所有权转移而非归还）。
  // 若先递减再唤醒，每次转让都会永久丢失 1 个计数，排队越多计数掉得越快，
  // 计数器归零后 acquire 全部直接放行，并发上限彻底失效（实际存活浏览器远超 MAX）。
  const next = slotWaiters.shift();
  if (next) {
    slotLog('transfer');
    next();
    return;
  }
  liveBrowsers = Math.max(0, liveBrowsers - 1);
  slotLog('release');
}

/** 探测 127.0.0.1:port 是否空闲（能成功 listen 即空闲）。 */
function probeFreePort(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

/** 随机挑选一个未被占用的调试端口，避免端口冲突导致浏览器起不来。 */
async function pickFreePort() {
  for (let i = 0; i < 12; i += 1) {
    const p = 9400 + Math.floor(Math.random() * 400);
    // eslint-disable-next-line no-await-in-loop
    if (await probeFreePort(p)) return p;
  }
  return 9400 + Math.floor(Math.random() * 400);
}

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
  constructor({ profileDir, proxy = '', logger, fpFile = '' } = {}) {
    this.profileDir = profileDir || path.join(process.cwd(), '.doubao-browser-profile');
    // 指纹画像文件：默认放在 profileDir 下；按手机号归档时由调用方给绝对路径，
    // 这样「登录时用的浏览器 profile」与「保活时的账号 profile」可以是同一台设备。
    this.fpFile = fpFile || '';
    // proxy 可以是字符串，也可以是异步函数（如代理池 acquire），每次启动浏览器时求值
    this.proxy = proxy;
    this.log = logger || (() => {});
    this.proc = null;
    this.ws = null;
    this.port = 0;
    this.slotHeld = null;
    this.launchSeq = 0;
    this.pending = new Map();
    this.seq = 0;
    this.ready = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
    // 指纹：fp = { seed, profile, file }，realEnv = 未注入前 about:blank 上的真实环境快照，
    // pageEnv = 注入后从真实页面探针读回的值（同时供 account_sdk_source_info 使用）
    this.fp = null;
    this.realEnv = null;
    this.pageEnv = null;
    this.launchMode = '';
    this._proxyBridge = null;
    this._closing = false;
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

  /**
   * 启动模式计划：
   *   headed  有头 Chrome，窗口移到屏幕外（--window-position=-32000,-32000）。
   *           有头才能拿到真实 GPU / 真实 UA / 真实窗口事件，指纹最难看穿；
   *   headless 无头。仅在有头起不来（服务会话、无桌面）时兜底。
   * DOUBAO_BROWSER_MODE=headless|headed 可强制固定，默认 auto（先有头后无头）。
   */
  #modePlan() {
    const want = String(process.env.DOUBAO_BROWSER_MODE || 'auto').toLowerCase();
    if (want === 'headless') return ['headless'];
    if (want === 'headed') return ['headed'];
    return ['headed', 'headless'];
  }

  async #launch() {
    // 先占用全局浏览器名额（超上限时排队），防止并发启动把系统压垮
    await acquireBrowserSlot();
    // 代际令牌：每次 launch 一个序号。旧 proc 的 exit 事件可能迟到（Windows 上 kill 是异步的），
    // 若不带代际校验会误释放新一次 launch 刚占的名额——计数漂移后并发上限彻底失效。
    const seq = (this.launchSeq = (this.launchSeq || 0) + 1);
    this.slotHeld = seq;
    const modes = this.#modePlan();
    let lastErr = null;
    for (let i = 0; i < modes.length; i += 1) {
      const mode = modes[i];
      try {
        await this.#launchInner(seq, mode);
        this.launchMode = mode;
        return;
      } catch (err) {
        lastErr = err;
        const emsg = String((err && err.message) || err || '');
        const hasConfiguredProxy = Boolean(this.proxy);
        const isProxyNavTimeout = hasConfiguredProxy && /页面加载超时|ERR_PROXY|ERR_TUNNEL|ERR_TIMED_OUT|ERR_CONNECTION/i.test(emsg);
        // 代理不通或经代理打开豆包超时属于代理节点故障：换 headless 模式只会用同一条死代理再白等 45s，直接结束交由上层换新代理
        if ((err && err.code === 'PROXY_UNAVAILABLE') || isProxyNavTimeout) {
          this.slotHeld = null;
          await this.#teardown().catch(() => {});
          this.#releaseFor(seq);
          throw err;
        }
        // 关键：先把名额所有权摘下来，否则被杀进程的迟到 exit 会把名额提前还掉，
        // 而下一轮启动仍以为持有名额 → 计数器漂移、并发上限失效。
        const stillHeld = this.slotHeld === seq;
        this.slotHeld = null;
        await this.#teardown().catch(() => {});
        if (stillHeld) {
          this.slotHeld = seq;
        } else {
          // 进程早于本轮失败就已退出（exit 事件已归还名额），重试前必须重新占一个
          await acquireBrowserSlot();
          this.slotHeld = seq;
        }
        const more = i < modes.length - 1 ? '，改试下一种模式' : '';
        this.log(`[浏览器] ${mode} 模式启动失败：${String(err && err.message).slice(0, 120)}${more}`);
      }
    }
    this.#releaseFor(seq);
    throw lastErr || new Error('浏览器启动失败');
  }

  /** 清掉当前进程与 CDP 连接（重试/关闭共用），不触碰名额计数。 */
  async #teardown() {
    this._closing = true;
    try {
      if (this.ws) this.ws.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.ready = null;
    this.pageEnv = null;
    const proc = this.proc;
    this.proc = null;
    if (proc) killProcessTree(proc.pid);
    // 关键：proc 为 null 不代表没有浏览器 —— Windows 下启动器 chrome.exe 秒退后
    // exit 事件已把 proc 清空（见 spawn 的 exit 处理），但真身浏览器可能仍存活并
    // 占着调试端口与内存。必须无条件按 profile 目录补杀真身，否则 close() 对
    // 「启动器秒退」形态的浏览器形同虚设，批量授权会持续积累孤儿浏览器拖垮整机。
    // 必须 await 强杀真正完成：旧实现是 fire-and-forget，close() 返回时
    // PowerShell 的 Stop-Process 可能还没跑完，进程仍占着内存/端口 —— 这就是
    // 「用完不关、资源无限占用」的直接原因。
    await killByProfileDir(this.profileDir).catch(() => {});
    if (proc) {
      // 必须等进程真正死透，否则同 profile 目录二次启动会撞上单例锁（SingletonLock）
      await Promise.race([new Promise((resolve) => proc.once('exit', resolve)), sleep(4000)]);
    }
    if (this._proxyBridge) {
      await this._proxyBridge.close().catch(() => {});
      this._proxyBridge = null;
    }
    await sleep(800);
  }

  /** 仅当 seq 与当前持有的代际一致时才释放名额；迟到的旧代事件直接忽略。 */
  #releaseFor(seq) {
    if (this.slotHeld !== seq) return;
    this.slotHeld = null;
    releaseBrowserSlot();
  }

  async #launchInner(seq, mode) {
    this._closing = false;
    const chrome = findChrome();
    this.port = await pickFreePort();
    fs.mkdirSync(this.profileDir, { recursive: true });
    const headless = mode === 'headless';

    const args = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-blink-features=AutomationControlled',
      // 窗口在屏幕外时 Windows 会把它判定为「被遮挡」进而节流动画/定时器，
      // 页面 SDK 的心跳与时间测量会失真——这三个开关关掉遮挡检测与后台节流。
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.profileDir}`,
      '--window-size=1440,900',
      'about:blank',
    ];
    if (headless) {
      // 不传 --disable-gpu：Chrome 112+ 的无头模式也能用真实 GPU，
      // 只有拿不到硬件时才回落到 SwiftShader（由画像覆盖，见 #applyFingerprint）。
      args.unshift('--headless=new');
    } else {
      // 有头但移出可见区域：既不干扰用户，也避免被识别为无头环境
      args.push('--window-position=-32000,-32000');
    }

    const proxySpec = typeof this.proxy === 'function' ? await this.proxy() : this.proxy;
    const proxy = await resolveProxy(proxySpec);
    if (proxy) {
      let browserProxy = proxy;
      try {
        const pu = new URL(proxy.includes('://') ? proxy : `http://${proxy}`);
        const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(pu.hostname);
        if (/^https?:$/i.test(pu.protocol) && (!isLocal || pu.username || pu.password)) {
          if (this._proxyBridge) {
            await this._proxyBridge.close().catch(() => {});
            this._proxyBridge = null;
          }
          this._proxyBridge = await createLocalProxyBridge(proxy);
          browserProxy = this._proxyBridge.url;
        }
      } catch { /* fallback direct --proxy-server */ }
      args.splice(2, 0, `--proxy-server=${browserProxy}`);
      this.log(`[浏览器] 启用代理通道 ${maskProxy(proxy)}${browserProxy !== proxy ? '（经本机中继）' : ''}`);
    }

    this.log(`[浏览器] 启动本地 Chrome（${mode === 'headless' ? '无头' : '有头·移出屏外'}）作为签名通道`);
    this.proc = spawn(chrome, args, { stdio: 'ignore', windowsHide: true });
    this.lastSpawnedPid = this.proc.pid;
    // spawn 注册表：记录 PID + 当时名额水位 + profile，用于核对「实际存活浏览器数」
    // 与「计数器水位」是否一致（诊断上限失效问题时一抓一个准）
    try {
      fs.appendFileSync(
        path.join(__dirname, 'slot-debug.log'),
        `${new Date().toISOString()} SPAWNED pid=${this.proc.pid} mode=${mode} live=${liveBrowsers} waiters=${slotWaiters.length} profile=${path.basename(this.profileDir)}\n`,
      );
    } catch {
      /* ignore */
    }
    // spawn 失败（如路径异常）也要释放名额，否则后续启动全部排队卡死
    this.proc.on('error', () => this.#releaseFor(seq));
    // exit 用闭包里的本次代际释放名额；旧代浏览器的迟到 exit 不会误放新一轮的名额
    this.proc.on('exit', (code, signal) => {
      try {
        fs.appendFileSync(
          path.join(__dirname, 'slot-debug.log'),
          `${new Date().toISOString()} EXITED pid=${(this.lastSpawnedPid || '?')} code=${code} signal=${signal} profile=${path.basename(this.profileDir)}\n`,
        );
      } catch { /* ignore */ }
      this.#releaseFor(seq);
      if (this.proc) this.proc = null;
      if (this._closing) {
        this.ws = null;
        this.ready = null;
        this.pageEnv = null;
        return;
      }
      // 关键：Windows 下 chrome.exe 可能以「启动器」形态立即退出（code=0），
      // 而真实浏览器进程存活并继续服务调试端口（实测 pid 分裂：launcher 46644
      // 秒退、真身 15168 长活）。若在此处立刻清空 ws/ready，下一次 ensure 会
      // 对同一 profile 重复 spawn → 撞单例锁 → 端口永不就绪 → 90s 超时假死。
      // 故轮询探测调试端口最长 30s（真身冷启动绑端口需要数秒）：期间端口
      // 一旦通了就保留连接继续复用，整窗都没通才清状态判定真死。
      setTimeout(() => {
        (async () => {
          for (let k = 0; k < 15; k++) {
            if (this._closing) break;
            await sleep(2000);
            if (this._closing) break;
            try {
              const res = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
                signal: AbortSignal.timeout(2000),
              });
              if (res.ok) {
                this.log('[浏览器] 启动器进程退出但调试端口仍存活，继续复用现有浏览器');
                return;
              }
            } catch {
              /* 端口未就绪，继续等 */
            }
          }
          this.ws = null;
          this.ready = null;
          this.pageEnv = null;
        })().catch(() => {});
      }, 0);
    });

    let target = null;
    // 新 profile 首次冷启动（首次初始化缓存/证书）可能超过 12s；批量高并发时 G 盘 I/O 紧张，
    // 60s 常出现「调试端口未就绪」误杀，放宽到 90s
    let lastPollErr = '';
    for (let i = 0; i < 300; i += 1) {
      await sleep(300);
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/json/list`);
        const text = await res.text();
        try {
          const list = JSON.parse(text);
          target = list.find((t) => t.type === 'page');
          if (target) break;
        } catch (parseErr) {
          // 端口通了但内容不对：大概率被别的服务占了端口，直接记下响应头两行
          lastPollErr = `HTTP ${res.status} 非 JSON: ${text.slice(0, 120).replace(/\s+/g, ' ')}`;
          if (i === 30 || i === 100 || i === 200) this.log(`[浏览器] 端口 ${this.port} 有响应但异常：${lastPollErr}`);
        }
      } catch (err) {
        lastPollErr = err.message;
        if (i === 60 || i === 200) this.log(`[浏览器] 端口探测持续失败（${Math.round(i * 0.3)}s）：${err.message}`);
      }
    }
    if (!target) throw new Error(`浏览器启动超时（调试端口未就绪）${lastPollErr ? '：' + lastPollErr.slice(0, 150) : ''}`);

    await this.#connect(target.webSocketDebuggerUrl);
    await this.#send('Page.enable');
    await this.#send('Runtime.enable');
    await this.#send('Network.enable');

    // 1) 先量真实环境：GPU 是真显卡就沿用它，是软渲染就换成画像；
    //    UA 里带 HeadlessChrome 才覆写。假字段越少，越难被识别。
    this.realEnv = await this.#probe().catch(() => null);
    // 2) 按真实屏 + seed 生成/加载画像，注入到 CDP 与页面
    await this.#applyFingerprint(this.realEnv, mode);

    this.log('[浏览器] 打开豆包站点，等待页面 SDK 就绪');
    await this.#send('Page.navigate', { url: HOME_URL });
    await sleep(6000);
    await this.#waitSdkReady();
    // 3) 注入后自检：读回来的值必须和画像一致，且不能漏真实硬件
    await this.#selfCheck();
    this.log('[浏览器] 页面 SDK 已就绪，后续请求将由页面自动补全签名');
  }

  /** 生成/加载画像 → 应用 CDP 覆盖 → 注册 document-start 注入。 */
  async #applyFingerprint(real, mode) {
    // 只有「有头且屏幕尺寸可信」才拿真实屏去裁剪画像。
    // 无头模式在注入前拿到的是 Chrome 默认的 800×600，用它裁剪只会把画像越改越小。
    const realScreen = real && Array.isArray(real.screen) ? real.screen : [];
    const hostScreen =
      mode !== 'headless' && Number(realScreen[0]) >= 1024
        ? { width: realScreen[0], height: realScreen[1] }
        : null;
    const loaded = loadProfile(this.fpFile || this.profileDir, {
      hostScreen,
      timezone: process.env.DOUBAO_FP_TZ || undefined,
      languages: process.env.DOUBAO_FP_LANGS
        ? String(process.env.DOUBAO_FP_LANGS).split(',').map((s) => s.trim()).filter(Boolean)
        : undefined,
      rtcRelay: String(process.env.DOUBAO_FP_RTC || 'relay').toLowerCase() !== 'off',
    });
    const profile = loaded.profile;

    // GPU 决策：真硬件 → 沿用真实值（最自洽）；软渲染/取不到 → 用画像档位
    const realGl = real && real.gl;
    let gpuSource = 'persona';
    if (realGl && realGl.r && !looksSoftwareGl(realGl.r)) {
      profile.gpu = {
        ...profile.gpu,
        vendor: realGl.v || profile.gpu.vendor,
        renderer: realGl.r,
        maxTexture: realGl.max || profile.gpu.maxTexture,
      };
      gpuSource = 'real';
    }
    profile.gpuSource = gpuSource;
    // GPU 换成真实值后重算描述，日志里不能出现「画像说 Intel、实际 NVIDIA」
    profile.persona = describePersona(profile);
    this.fp = { ...loaded, profile };
    if (loaded.created) {
      this.log(`[指纹] 新设备画像已生成：${profile.persona}（seed ${loaded.seed.slice(0, 8)}…）`);
    } else {
      this.log(`[指纹] 复用设备画像：${profile.persona}`);
    }
    if (gpuSource === 'real') {
      this.log(`[指纹] 检测到硬件 GPU，沿用真实 renderer：${String(profile.gpu.renderer).slice(0, 60)}`);
    } else {
      this.log('[指纹] 当前为软件渲染/无 GPU，WebGL 使用画像值覆盖');
    }

    // ---- CDP 层：视口/屏幕/时区/语言/UA ----
    await this.#send('Emulation.setDeviceMetricsOverride', {
      width: profile.win.innerWidth,
      height: profile.win.innerHeight,
      deviceScaleFactor: profile.screen.dpr,
      mobile: false,
      screenWidth: profile.screen.width,
      screenHeight: profile.screen.height,
      positionX: 0,
      positionY: 0,
      screenOrientation: { type: 'landscapePrimary', angle: 0 },
    }).catch((err) => this.log(`[指纹] 视口覆盖失败（可忽略）：${err.message}`));

    await this.#send('Emulation.setTimezoneOverride', {
      timezoneId: profile.locale.timezone,
    }).catch((err) => this.log(`[指纹] 时区覆盖失败：${err.message}`));

    await this.#send('Emulation.setLocaleOverride', {
      locale: profile.locale.language,
    }).catch(() => {});

    // UA 只在真值带 HeadlessChrome 时改写；有头模式保持原生 UA（含 Client Hints）
    const realUa =
      (real && real.ua) || (await this.#evaluate('navigator.userAgent').catch(() => '')) || '';
    if (realUa && /HeadlessChrome/.test(realUa)) {
      const ua = realUa.replace('HeadlessChrome', 'Chrome');
      const m = ua.match(/Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
      if (m) {
        const [major, minor, build, patch] = m.slice(1);
        const full = `${major}.${minor}.${build}.${patch}`;
        const brands = [
          { brand: 'Chromium', version: major },
          { brand: 'Google Chrome', version: major },
          { brand: 'Not_A Brand', version: '24' },
        ];
        const winBuild = Number(String(os.release()).split('.')[2] || 0);
        await this.#send('Network.setUserAgentOverride', {
          userAgent: ua,
          acceptLanguage: profile.locale.languages.join(','),
          platform: 'Win32',
          userAgentMetadata: {
            brands,
            fullVersion: full,
            fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === 'Not_A Brand' ? b.version : full })),
            platform: 'Windows',
            platformVersion: winBuild >= 22000 ? '15.0.0' : '10.0.0',
            architecture: 'x86',
            model: '',
            mobile: false,
            bitness: '64',
            wow64: false,
          },
        }).catch((err) => this.log(`[指纹] UA 覆盖失败：${err.message}`));
        this.log(`[指纹] UA 已覆写为 Chrome/${major}（原始值含 HeadlessChrome）`);
      }
    }

    // ---- 页面层：document-start 注入 ----
    await this.#send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildInitScript(profile),
      runImmediately: false,
    });
  }

  /** 注入后自检：与画像比对，暴露软渲染/尺寸不符时明确告警（不静默通过）。 */
  async #selfCheck() {
    const probe = await this.#probe().catch(() => null);
    this.pageEnv = probe;
    if (!probe || !probe.ok) {
      this.log('[指纹] 自检失败：探针未能执行');
      return;
    }
    const verdict = verifyProbe(probe, this.fp.profile);
    if (verdict.ok) {
      this.log(
        `[指纹] 自检通过：screen=${probe.screen[0]}x${probe.screen[1]} outer=${probe.win[2]}x${probe.win[3]} ` +
          `hw=${probe.hc} tz=${probe.tz} plugins=${probe.plugins}`,
      );
      return;
    }
    for (const issue of verdict.issues.slice(0, 6)) this.log(`[指纹] 不一致：${issue}`);
    if (verdict.realHardwareLeak) this.log('[指纹] 警告：WebGL 仍暴露真实软渲染器，账号极可能被标记');
  }

  /** 运行探针脚本（返回解析后的对象）。 */
  async #probe() {
    const raw = await this.#evaluate(buildProbeScript());
    return JSON.parse(raw || '{}');
  }

  /**
   * 页面环境快照（供 account_sdk_source_info 使用）：真实采集而非手写。
   * timeOrigin / navigationTiming 在同一文档内固定，不会每次请求抖动。
   */
  async envSnapshot() {
    await this.ensure();
    if (this.pageEnv && this.pageEnv.ok) return this.pageEnv;
    const probe = await this.#probe().catch(() => null);
    if (probe && probe.ok) this.pageEnv = probe;
    return probe;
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
        // 事件通道：供调用方诊断（如抓取页面发出的网络请求）
        if (msg.method) {
          if (!Array.isArray(this.cdpEvents)) this.cdpEvents = [];
          this.cdpEvents.push(msg);
          if (this.cdpEvents.length > 2000) this.cdpEvents.splice(0, 1000);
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
    let lastState = '';
    for (let i = 0; i < 65; i += 1) {
      const raw = await this.#evaluate(
        `JSON.stringify({ ready: document.readyState, host: location.host, href: location.href, hasFetch: Boolean(window.fetch) })`,
        { awaitPromise: false },
      ).catch(() => '');
      if (raw) {
        lastState = raw;
        try {
          const s = JSON.parse(raw);
          if (s.hasFetch && s.host && !String(s.href || '').startsWith('chrome-error://')
            && (s.ready === 'complete' || (i >= 30 && s.ready === 'interactive'))) {
            return;
          }
        } catch { /* ignore */ }
      }
      await sleep(600);
    }
    throw new Error(`豆包页面加载超时，请检查网络后重试${lastState ? ` (${lastState.slice(0, 120)})` : ''}`);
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

  /** 读取指定域名的 Cookie（如 accounts.feishu.cn 的 open_csrf_token）。 */
  async cookiesForDomain(domain) {
    const { cookies } = await this.#send('Network.getAllCookies');
    const map = {};
    for (const c of cookies || []) {
      const d = c.domain.replace(/^\./, '');
      if (d === domain || d.endsWith('.' + domain)) map[c.name] = c.value;
    }
    return map;
  }

  /** 按名称查找任意域的 Cookie 值（返回第一个命中）。 */
  async cookieValue(name) {
    const { cookies } = await this.#send('Network.getAllCookies');
    const hit = (cookies || []).find((c) => c.name === name);
    return hit ? hit.value : '';
  }

  /** 清空浏览器内全部现有 Cookie（用于强制复签 s_v_web_id 前彻底清掉旧凭证）。 */
  async clearCookies() {
    await this.ensure();
    await this.#send('Network.clearBrowserCookies');
  }

  /** 给任意域注入 Cookie（飞书授权需要把 session 注入 feishu.cn 域）；过滤全部本地元数据键（含 _ 前缀）防伪 Cookie 泄露。 */
  async setCookiesForDomain(map, domain) {
    await this.ensure();
    const entries = Object.entries(map || {}).filter(
      ([name, value]) => name && !isInternalCookieKey(name) && value !== undefined && value !== null && String(value) !== '',
    );
    if (!entries.length) return 0;
    const cookies = entries.map(([name, value]) => ({
      name,
      value: String(value),
      domain,
      path: '/',
      secure: true,
      expires: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 7,
    }));
    await this.#send('Network.setCookies', { cookies });
    return cookies.length;
  }

  /** 读取当前页面 outerHTML（用于提取 X-Auth-Flow-Key / user_id）。 */
  async outerHtml() {
    await this.ensure();
    return this.#evaluate('document.documentElement.outerHTML');
  }

  /** 在页面上下文执行任意 JS（公开通道，供诊断/驱动 UI）。 */
  async evalJs(expression) {
    await this.ensure();
    return this.#evaluate(expression);
  }

  /** 截图存盘（诊断 / 页面巡检用，不影响业务链路）。 */
  async screenshot(filePath, { fullPage = false } = {}) {
    await this.ensure();
    const { data } = await this.#send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: Boolean(fullPage),
    });
    await fs.promises.writeFile(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }

  /** 在页面上下文发起带自定义 headers 的 fetch（复刻 exe 的 bridge.FetchAsync）。 */
  async pageFetch({ url, method = 'GET', headers = {}, body, credentials = 'include' }) {
    await this.ensure();
    const data = { url, method, headers, body, credentials };
    const expr = `(async () => {
      const req = ${JSON.stringify(data)};
      try {
        const init = { method: req.method, credentials: req.credentials, headers: req.headers };
        if (req.body !== undefined && req.body !== null) init.body = req.body;
        const r = await fetch(req.url, init);
        const text = await r.text();
        const loc = r.headers.get('location') || '';
        return JSON.stringify({ status: r.status, url: r.url, location: loc, text });
      } catch (e) {
        return JSON.stringify({ status: 0, url: '', location: '', text: '', error: String(e && e.message || e) });
      }
    })()`;
    const raw = await this.#evaluate(expr);
    try { return JSON.parse(raw || '{}'); } catch { return { status: 0, text: String(raw || '') }; }
  }

  /** 导航到任意 URL 并等待页面加载（不强制 SDK 就绪，适用于飞书确认页）。 */
  async navigateAny(url, waitMs = 5000) {
    await this.ensure();
    this.touch();
    return this.run(async () => {
      this.log(`[浏览器] 导航到 ${String(url).slice(0, 90)}`);
      await this.#send('Page.navigate', { url });
      await sleep(waitMs);
    });
  }

  /** 把落盘的 Cookie 注入浏览器（会话恢复 / 续期前同步）；过滤本地元数据键防伪 Cookie 泄露。 */
  async setCookies(map) {
    await this.ensure();
    const skip = new Set(['device_id', 'web_id', 'fp', '_device_id', '_web_id']);
    const entries = Object.entries(map || {}).filter(([name, value]) => name && !skip.has(name) && value);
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
    // 名额必须在关浏览器时显式归还：Windows 下启动器 chrome.exe 秒退后 proc 的
    // exit 事件不会再来，若只靠 exit 回调释放，liveBrowsers 会只增不减，
    // 最终所有新启动请求永久排队（实测卡在 live=6、waiters=6 而实际只有 1 个浏览器）。
    const held = this.slotHeld;
    await this.#teardown().catch(() => {});
    if (held != null) this.#releaseFor(held);
    this.fp = null;
    this.realEnv = null;
    // 关键：把自己从共享池移除。空闲超时（touch→close）走的是这里，若不移除，
    // entry 会作为「已关闭实例」残留在 shared 里，下次 getSharedTransport 拿到它，
    // ensure() 又重新 launch —— 进程关了又开、开开关关，形成事实上的进程泄漏。
    if (typeof forgetShared === 'function') forgetShared(this);
  }
}

/** Windows 树杀：taskkill /T /F 连子进程一起结束；非 Windows 回退 kill。 */
function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const { execFile } = require('node:child_process');
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(pid);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按 profile 目录匹配强杀 Chrome（Windows）。
 * chrome.exe 以「启动器」形态秒退时 proc.pid 已死，树杀扑空，真身浏览器进程
 * 会永远存活 —— 曾导致一次批量任务留下 132 个孤儿 Chrome 把整机卡死。
 * 此函数按命令行中的 profile 路径找出真身并结束，保证 close() 真正释放资源。
 */
async function killByProfileDir(profileDir) {
  if (!profileDir) return;
  if (process.platform !== 'win32') return;
  const { execFile } = require('node:child_process');
  const pattern = String(profileDir).replace(/'/g, "''");
  // 用 PowerShell 脚本按 profile 目录强杀真身，并等待进程确实退出（最多 5s）。
  // 不能 fire-and-forget：否则 close() 提前返回，浏览器还活着，形成泄漏。
  await new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ` +
          `Where-Object { $_.CommandLine -like '*${pattern}*' }; ` +
          `foreach ($x in $p) { Stop-Process -Id $x.ProcessId -Force -ErrorAction SilentlyContinue }; ` +
          `for ($i=0; $i -lt 25; $i++) { ` +
          `  $left = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ` +
          `    Where-Object { $_.CommandLine -like '*${pattern}*' }; ` +
          `  if (-not $left) { break }; Start-Sleep -Milliseconds 200 }`,
      ],
      { windowsHide: true, timeout: 25000 },
      () => resolve(),
    );
  });
}

/** 名额水位快照：用于诊断「浏览器越开越多 / 调度永久排队」。 */
function browserSlotStats() {
  return { live: liveBrowsers, max: MAX_LIVE_BROWSERS, waiters: slotWaiters.length };
}

module.exports = {
  BrowserTransport,
  findChrome,
  browserSlotStats,
  randomTraceId: () => crypto.randomBytes(4).toString('hex'),
  sleep,
};

/** 同一 profile 目录复用同一个浏览器实例，页面只加载一次。 */
const shared = new Map();

/** 从共享池移除指定实例（供 close() 自清理，杜绝空闲关闭后残留僵尸 entry）。 */
function forgetShared(entry) {
  for (const [key, val] of shared) {
    if (val === entry) { shared.delete(key); return; }
  }
}

// 代理不可用时的处理：默认直接报错（拒绝静默直连）。
// 原因：同一账号的出口 IP 从「美国代理」瞬间「瞬移」回本机，比这次跑失败危险得多——
// 这是风控最容易抓的账号关联信号。DOUBAO_ALLOW_DIRECT_FALLBACK=1 可恢复旧的直连行为。
let proxyProbe = { value: '', at: 0, ok: true };

function proxyAlive(url, timeoutMs = 900) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    const host = parsed.hostname;
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (!host || !port) {
      resolve(false);
      return;
    }
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function resolveProxy(proxy) {
  const value = String(proxy || '').trim();
  if (!value) return '';
  if (proxyProbe.value === value && Date.now() - proxyProbe.at < 10_000) {
    if (proxyProbe.ok) return value;
    if (process.env.DOUBAO_ALLOW_DIRECT_FALLBACK !== '1') throw proxyDown(value, false);
    return '';
  }
  let ok = await proxyAlive(value);
  // 代理池里常有响应慢的节点：900ms 内没连上不代表死了，给一次更长的重试再判死，
  // 否则会误杀可用代理、把本该成功的登录变成「代理不可用」。
  if (!ok) ok = await proxyAlive(value, 2500);
  proxyProbe = { value, at: Date.now(), ok };
  if (!ok) {
    if (process.env.DOUBAO_ALLOW_DIRECT_FALLBACK === '1') {
      console.warn(`[浏览器] 代理 ${maskProxy(value)} 不可用，按 DOUBAO_ALLOW_DIRECT_FALLBACK=1 改用直连`);
      return '';
    }
    throw proxyDown(value, true);
  }
  return value;
}

/** 代理不可用：带 code 让上层直接失败，不再白白重试另一种启动模式。 */
function proxyDown(value, verbose) {
  const err = new Error(
    verbose
      ? `代理 ${maskProxy(value)} 不可用（端口不通），已拒绝启动：` +
        '静默改直连会让同一账号出口 IP 突变，风控代价远高于本次失败。' +
        '确需直连请设置 DOUBAO_ALLOW_DIRECT_FALLBACK=1。'
      : `代理 ${maskProxy(value)} 不可用，已拒绝启动（避免出口 IP 跳回直连）`,
  );
  err.code = 'PROXY_UNAVAILABLE';
  return err;
}

/** 打码代理地址：只留 协议+主机:端口，账号密码不落日志。 */
function maskProxy(value) {
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
  } catch {
    return String(value).replace(/\/\/[^@]*@/, '//***@');
  }
}

/** 全局代理来源注入：由入口（index.js）把代理池的 acquire 挂进来，避免双实例。 */
let globalProxyProvider = null;
function setProxyProvider(fn) {
  globalProxyProvider = typeof fn === 'function' ? fn : null;
}

function getSharedTransport({ profileDir, proxy, logger, fpFile } = {}) {
  const key = path.resolve(profileDir || path.join(process.cwd(), '.doubao-browser-profile'));
  let entry = shared.get(key);
  if (!entry) {
    // 优先级：显式 proxy 参数 > 环境变量 > 全局代理池（异步求值）
    const effective =
      proxy !== undefined
        ? proxy
        : process.env.DOUBAO_BROWSER_PROXY ||
          (() => (globalProxyProvider ? globalProxyProvider() : Promise.resolve('')));
    entry = new BrowserTransport({ profileDir: key, proxy: effective, fpFile: fpFile || '' });
    shared.set(key, entry);
  } else if (fpFile && !entry.fpFile && !entry.fp) {
    // 首次启动前补上指纹文件没问题；已启动的实例换画像会导致「同浏览器两台设备」，直接忽略
    entry.fpFile = fpFile;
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

/**
 * 用完即关：关闭指定 profile 的共享浏览器实例并从缓存移除。
 * 批量授权每个飞书号一个独立 profile，若只靠 10 分钟空闲回收，
 * 几十个浏览器并存会耗尽内存/CPU（「浏览器启动超时」的根因）。
 */
async function closeSharedTransport(profileDir) {
  const key = path.resolve(profileDir || path.join(process.cwd(), '.doubao-browser-profile'));
  const entry = shared.get(key);
  if (!entry) return false;
  shared.delete(key);
  await entry.close().catch(() => {});
  return true;
}

/** 代理配置变化后重建浏览器实例，让新代理在下次启动时生效。 */
async function resetSharedTransports() {
  await shutdownBrowsers();
}

/** 判断指定 profile 目录当前是否在共享活跃浏览器池中（防止孤儿清理误删运行中 Profile）。 */
function isProfileActive(dir) {
  if (!dir) return false;
  return shared.has(path.resolve(dir));
}

module.exports.getSharedTransport = getSharedTransport;
module.exports.closeSharedTransport = closeSharedTransport;
module.exports.shutdownBrowsers = shutdownBrowsers;
module.exports.setProxyProvider = setProxyProvider;
module.exports.resetSharedTransports = resetSharedTransports;
module.exports.isProfileActive = isProfileActive;
