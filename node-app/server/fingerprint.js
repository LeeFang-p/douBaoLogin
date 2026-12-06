'use strict';

/**
 * 设备指纹：seed → 自洽画像（profile）→ document-start 注入脚本 → 探针校验。
 *
 * 设计原则（与「手写一堆假字段」相反）：
 *   1. 一份 32 字节 seed 派生整套参数，同一个 profile 目录永远得到同一台「设备」；
 *   2. 画像内部必须自洽：屏幕尺寸 / dpr / inner / outer、GPU 厂商与 renderer 串、
 *      时区与语言，不能出现「1920 的屏 + 30fps 的软渲染器」这种组合；
 *   3. 只在真实浏览器暴露的值不对（HeadlessChrome、Basic Render Driver、outer 0×0）
 *      时才覆盖，其余一律保留真实值——假字段越少越难被识别；
 *   4. 注入后必须自检：探针读回来的值要和画像一致，且不能漏出真实硬件 ID。
 *
 * 画像落盘：{profileDir}/.fingerprint.json（含 seed 与已解析画像，便于人工核查与迁移）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PROFILE_VERSION = 1;
const PROFILE_FILE = '.fingerprint.json';

// ---------------- seed 派生 ----------------

function createSeed() {
  return crypto.randomBytes(32).toString('hex');
}

/** sha256(seed || '\0' || label)：由 seed 稳定派生任意子参数。 */
function derive(seed, label) {
  return crypto
    .createHmac('sha256', Buffer.from(String(seed), 'hex'))
    .update(String(label))
    .digest();
}

function pick(list, seed, label) {
  const buf = derive(seed, label);
  return list[buf.readUInt32BE(0) % list.length];
}

function randInt(seed, label, min, max) {
  const buf = derive(seed, label);
  return min + (buf.readUInt32BE(0) % (max - min + 1));
}

// ---------------- 硬件池（真实存在的组合） ----------------

/**
 * 屏幕按 CSS 像素描述（Chrome 的 screen.width 就是 CSS 像素），dpr 用于 devicePixelRatio。
 * taskbar 为 Windows 任务栏高度，availHeight = height - taskbar。
 */
const SCREENS = [
  { w: 1920, h: 1080, dpr: 1, taskbar: 40 }, // 最常见的 1080p 桌面
  { w: 1536, h: 864, dpr: 1.25, taskbar: 40 }, // 1920×1080 笔记本 @125%
  { w: 1366, h: 768, dpr: 1, taskbar: 40 }, // 老款笔记本
  { w: 1600, h: 900, dpr: 1, taskbar: 40 },
  { w: 2560, h: 1440, dpr: 1, taskbar: 48 }, // 2K 显示器
  { w: 2048, h: 1152, dpr: 1.25, taskbar: 48 }, // 2560×1440 @125%
  { w: 1280, h: 720, dpr: 1, taskbar: 40 },
  { w: 1707, h: 960, dpr: 1.5, taskbar: 40 }, // 2560×1440 笔记本 @150%
];

/** GPU：vendor / renderer 用真机 ANGLE 原文，maxTexture 与型号档次匹配。 */
const GPUS = [
  {
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    maxTexture: 16384,
    maxUniform: 4096,
  },
  {
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    maxTexture: 16384,
    maxUniform: 4096,
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer:
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    maxTexture: 32768,
    maxUniform: 4096,
  },
  {
    vendor: 'Google Inc. (NVIDIA)',
    renderer:
      'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 (0x00001F82) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    maxTexture: 32768,
    maxUniform: 4096,
  },
  {
    vendor: 'Google Inc. (AMD)',
    renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    maxTexture: 16384,
    maxUniform: 4096,
  },
  {
    vendor: 'Google Inc. (Intel)',
    renderer:
      'ANGLE (Intel, Intel(R) HD Graphics 520 (0x00001916) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    maxTexture: 8192,
    maxUniform: 1024,
  },
];

/** CPU 核数池：与实际存在的主流配置对齐，避免 3 / 7 这类不存在的值。 */
const CPUS = [4, 4, 8, 8, 8, 12, 16];

/** 语言池：主力是简体中文环境，少量带英文。 */
const LANG_SETS = [
  ['zh-CN', 'zh'],
  ['zh-CN', 'zh'],
  ['zh-CN', 'zh'],
  ['zh-CN', 'zh', 'en-US', 'en'],
];

/** 音频设备池：多数 Windows 台式机/笔记本有扬声器 + 麦克风，摄像头可有可无。 */
const DEVICE_SETS = [
  { audioinput: 1, audiooutput: 1, videoinput: 0 },
  { audioinput: 1, audiooutput: 2, videoinput: 0 },
  { audioinput: 1, audiooutput: 1, videoinput: 1 },
];

// ---------------- 画像 ----------------

/** Chrome 窗口「非客户区」高度：标签栏 + 地址栏（±书签栏）。 */
function chromeChromeHeight(seed) {
  return randInt(seed, 'ui/chrome', 87, 126);
}

/**
 * 由 seed 派生一份自洽画像。
 * @param {string} seed 32 字节 hex
 * @param {object} [opts]
 * @param {{width:number,height:number}} [opts.hostScreen] 宿主真实屏幕（用于避免挑到比宿主更大的分辨率）
 * @param {string} [opts.timezone] 强制时区，默认 Asia/Shanghai
 * @param {string[]} [opts.languages] 强制语言列表
 * @param {boolean} [opts.rtcRelay] 是否把 WebRTC 限制为 relay（防真实 IP 泄漏），默认 true
 */
function buildProfile(seed, opts = {}) {
  const host = opts.hostScreen && opts.hostScreen.width ? opts.hostScreen : null;
  const candidates = host
    ? SCREENS.filter((s) => s.w <= Math.max(host.width, 1366) + 1)
    : SCREENS;
  // 有真实屏时在「不超过宿主」的候选里挑前几大的，避免给一台 1440p 主机安 1280×720 的屏
  const sorted = [...(candidates.length ? candidates : SCREENS)].sort((a, b) => b.w - a.w);
  const screen = pick(sorted.slice(0, Math.min(3, sorted.length)), seed, 'screen');
  const gpu = pick(GPUS, seed, 'gpu');
  const cpus = pick(CPUS, seed, 'cpu');
  const langs = opts.languages && opts.languages.length ? opts.languages : pick(LANG_SETS, seed, 'lang');
  const devices = pick(DEVICE_SETS, seed, 'devices');

  const availHeight = screen.h - screen.taskbar;
  // 最大化窗口：outer 撑满工作区，inner 再减去浏览器自身 UI
  const uiHeight = chromeChromeHeight(seed);
  const innerWidth = screen.w;
  const innerHeight = Math.max(560, availHeight - uiHeight);

  const profile = {
    seedVersion: PROFILE_VERSION,
    screen: {
      width: screen.w,
      height: screen.h,
      availWidth: screen.w,
      availHeight,
      availTop: 0,
      availLeft: 0,
      colorDepth: 24,
      pixelDepth: 24,
      dpr: screen.dpr,
    },
    win: {
      innerWidth,
      innerHeight,
      outerWidth: screen.w,
      outerHeight: availHeight,
      screenX: 0,
      screenY: 0,
    },
    hardware: {
      hardwareConcurrency: cpus,
      deviceMemory: 8,
      platform: 'Win32',
      vendor: 'Google Inc.',
      maxTouchPoints: 0,
      pdfViewerEnabled: true,
    },
    gpu: {
      vendor: gpu.vendor,
      renderer: gpu.renderer,
      maxTexture: gpu.maxTexture,
      maxUniform: gpu.maxUniform,
    },
    locale: {
      languages: langs.slice(),
      language: langs[0],
      timezone: opts.timezone || 'Asia/Shanghai',
    },
    media: devices,
    rtcRelay: opts.rtcRelay !== false,
    canvasSalt: derive(seed, 'canvas').toString('hex').slice(0, 16),
    audioSalt: derive(seed, 'audio').toString('hex').slice(0, 16),
    // 供审计：这台「设备」的档次描述
    persona: '',
  };
  profile.persona = describePersona(profile);
  return profile;
}

/** 画像的可读描述（日志/审计用）；GPU 被真实值替换后重新生成，避免日志自相矛盾。 */
function describePersona(profile) {
  const gpu = String((profile.gpu && profile.gpu.renderer) || '');
  const model = ((gpu.match(/,\s*([^,(]+?)\s*\(/) || [])[1] || 'GPU').trim();
  const vendor = /NVIDIA/.test(gpu) ? 'NVIDIA' : /AMD/.test(gpu) ? 'AMD' : 'Intel';
  return (
    `${profile.screen.width}x${profile.screen.height}@${profile.screen.dpr} ` +
    `${vendor} ${model} / ${profile.hardware.hardwareConcurrency} 核`
  );
}

/**
 * 读取或创建画像。
 * @param {string} ref profileDir（写入 {ref}/.fingerprint.json）或直接给定 .json 文件路径。
 *   按手机号归档时传文件路径，这样多个账号 profile 目录也能共用同一台「设备」。
 */
function loadProfile(ref, opts = {}) {
  const target = String(ref || '');
  const file = /\.json$/i.test(target) ? target : path.join(target, PROFILE_FILE);
  const profileDir = path.dirname(file);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.seed && raw.profile && raw.profile.seedVersion === PROFILE_VERSION) {
      // 宿主屏幕可能换了（笔记本外接显示器），只在旧画像明显大于宿主时收窄
      const host = opts.hostScreen;
      if (host && host.width && raw.profile.screen.width > host.width + 1) {
        const profile = buildProfile(raw.seed, { ...opts });
        saveProfile(file, raw.seed, profile);
        return { seed: raw.seed, profile, created: false, resized: true, file, profileDir };
      }
      return { seed: raw.seed, profile: raw.profile, created: false, file, profileDir };
    }
  } catch {
    /* 不存在或损坏 → 新建 */
  }
  const seed = opts.seed || createSeed();
  const profile = buildProfile(seed, opts);
  saveProfile(file, seed, profile);
  return { seed, profile, created: true, file, profileDir };
}

function saveProfile(file, seed, profile) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ v: PROFILE_VERSION, seed, profile }, null, 2)}\n`, 'utf8');
  } catch {
    /* 无写权限时退化为进程内画像 */
  }
}

module.exports = {
  PROFILE_FILE,
  PROFILE_VERSION,
  SCREENS,
  GPUS,
  createSeed,
  derive,
  buildProfile,
  describePersona,
  loadProfile,
  buildInitScript,
  buildProbeScript,
  verifyProbe,
  looksSoftwareGl,
};

// ---------------- 注入脚本 ----------------

/**
 * 生成 document-start 注入脚本（自执行 IIFE）。
 * 必须在 Page.navigate 之前通过 Page.addScriptToEvaluateOnNewDocument 注册，
 * 这样每个新文档在页面脚本执行前就完成替换。
 */
function buildInitScript(profile) {
  const P = {
    screen: profile.screen,
    win: profile.win,
    hardware: profile.hardware,
    gpu: profile.gpu,
    locale: profile.locale,
    media: profile.media,
    rtcRelay: profile.rtcRelay,
    canvasSalt: profile.canvasSalt,
    audioSalt: profile.audioSalt,
  };
  return `(() => {
'use strict';
const P = ${JSON.stringify(P)};
const safe = (fn) => { try { return fn(); } catch (e) { return undefined; } };
const def = (obj, prop, getter, enumerable) => safe(() => {
  Object.defineProperty(obj, prop, { get: getter, configurable: true, enumerable: enumerable !== false });
});

// ---- 让被替换的函数 toString() 仍返回 native code ----
const nativeToString = Function.prototype.toString;
const maskMap = new WeakMap();
const markNative = (fn, name) => {
  try { maskMap.set(fn, 'function ' + (name || fn.name || '') + '() { [native code] }'); } catch (e) {}
  return fn;
};
safe(() => {
  Function.prototype.toString = new Proxy(nativeToString, {
    apply(target, self, args) {
      if (maskMap.has(self)) return maskMap.get(self);
      return Reflect.apply(target, self, args);
    },
  });
  markNative(Function.prototype.toString, 'toString');
});

// ---- Navigator ----
const N = Navigator.prototype;
const hw = P.hardware;
def(N, 'webdriver', () => false);
def(N, 'hardwareConcurrency', () => hw.hardwareConcurrency);
def(N, 'deviceMemory', () => hw.deviceMemory);
def(N, 'platform', () => hw.platform);
def(N, 'vendor', () => hw.vendor);
def(N, 'maxTouchPoints', () => hw.maxTouchPoints);
def(N, 'pdfViewerEnabled', () => hw.pdfViewerEnabled);
def(N, 'language', () => P.locale.language);
def(N, 'languages', () => Object.freeze(P.locale.languages.slice()));

// 插件列表：Chrome 内置 5 个 PDF 相关插件
safe(() => {
  const mkMime = (type, suffixes) => ({
    type, suffixes, description: 'Portable Document Format',
    enabledPlugin: null,
  });
  const names = [
    'PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer',
    'Microsoft Edge PDF Viewer', 'WebKit built-in PDF',
  ];
  const list = names.map((name) => {
    const mime = mkMime('application/pdf', 'pdf');
    const plugin = {
      name, filename: 'internal-pdf-viewer', description: 'Portable Document Format',
      length: 1,
    };
    plugin[0] = mime;
    plugin.item = (i) => (i === 0 ? mime : null);
    plugin.namedItem = (n) => (n === 'application/pdf' ? mime : null);
    mime.enabledPlugin = plugin;
    return plugin;
  });
  list.item = (i) => list[i] || null;
  list.namedItem = (n) => list.find((p) => p.name === n) || null;
  const mimes = [mkMime('application/pdf', 'pdf')];
  mimes.item = (i) => mimes[i] || null;
  mimes.namedItem = (n) => mimes.find((m) => m.type === n) || null;
  list.refresh = () => {};
  mimes.refresh = () => {};
  def(N, 'plugins', () => list);
  def(N, 'mimeTypes', () => mimes);
});

// connection：headless 下常缺字段
safe(() => {
  const cur = navigator.connection;
  if (!cur || typeof cur.effectiveType !== 'string') {
    def(N, 'connection', () => ({
      effectiveType: '4g', rtt: 50, downlink: 10, saveData: false,
      onchange: null, addEventListener() {}, removeEventListener() {},
    }));
  }
});

// ---- Screen / Window 尺寸 ----
const SCR = Screen.prototype;
def(SCR, 'width', () => P.screen.width);
def(SCR, 'height', () => P.screen.height);
def(SCR, 'availWidth', () => P.screen.availWidth);
def(SCR, 'availHeight', () => P.screen.availHeight);
def(SCR, 'availTop', () => P.screen.availTop);
def(SCR, 'availLeft', () => P.screen.availLeft);
def(SCR, 'colorDepth', () => P.screen.colorDepth);
def(SCR, 'pixelDepth', () => P.screen.pixelDepth);

const W = P.win;
def(window, 'outerWidth', () => W.outerWidth);
def(window, 'outerHeight', () => W.outerHeight);
def(window, 'screenX', () => W.screenX);
def(window, 'screenY', () => W.screenY);
def(window, 'screenLeft', () => W.screenX);
def(window, 'screenTop', () => W.screenY);

// ---- WebGL：vendor / renderer / 上限参数 ----
const patchGl = (proto) => {
  if (!proto) return;
  const nativeGetParameter = proto.getParameter;
  const nativeGetExtension = proto.getExtension;
  const MAP = {
    37445: P.gpu.vendor,       // UNMASKED_VENDOR_WEBGL
    37446: P.gpu.renderer,     // UNMASKED_RENDERER_WEBGL
    0x0d33: P.gpu.maxTexture,  // MAX_TEXTURE_SIZE
    0x851c: P.gpu.maxTexture,  // MAX_CUBE_MAP_TEXTURE_SIZE
    0x84e8: P.gpu.maxTexture,  // MAX_RENDERBUFFER_SIZE
    0x8dfb: P.gpu.maxUniform,  // MAX_VERTEX_UNIFORM_VECTORS
    0x8dfd: P.gpu.maxUniform,  // MAX_FRAGMENT_UNIFORM_VECTORS
    0x8624: 16,                // MAX_VERTEX_ATTRIBS
    0x8872: 16,                // MAX_TEXTURE_IMAGE_UNITS
    0x8b4d: 32,                // MAX_COMBINED_TEXTURE_IMAGE_UNITS
    0x8dfc: 30,                // MAX_VARYING_VECTORS
  };
  const patched = new Proxy(nativeGetParameter, {
    apply(target, self, args) {
      const pname = args[0];
      if (pname === 0x0d3a) return new Int32Array([P.gpu.maxTexture, P.gpu.maxTexture]);
      if (Object.prototype.hasOwnProperty.call(MAP, pname)) return MAP[pname];
      return Reflect.apply(target, self, args);
    },
  });
  maskMap.set(patched, 'function getParameter() { [native code] }');
  safe(() => { proto.getParameter = patched; });
  const patchedExt = new Proxy(nativeGetExtension, {
    apply(target, self, args) {
      const out = Reflect.apply(target, self, args);
      if (args[0] === 'WEBGL_debug_renderer_info' && !out) {
        return { UNMASKED_VENDOR_WEBGL: 37445, UNMASKED_RENDERER_WEBGL: 37446 };
      }
      return out;
    },
  });
  maskMap.set(patchedExt, 'function getExtension() { [native code] }');
  safe(() => { proto.getExtension = patchedExt; });
};
safe(() => patchGl(window.WebGLRenderingContext && WebGLRenderingContext.prototype));
safe(() => patchGl(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype));

// ---- Canvas：同一画布所有读法共用一套噪声（getImageData / toDataURL / toBlob 一致）----
safe(() => {
  const proto = HTMLCanvasElement.prototype;
  const ctxProto = CanvasRenderingContext2D.prototype;
  const nativeGetImageData = ctxProto.getImageData;
  const nativePutImageData = ctxProto.putImageData;
  const nativeToDataURL = proto.toDataURL;
  const nativeToBlob = proto.toBlob;
  const MAX_PIXELS = 250000;

  const hashBytes = (d) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < d.length; i += 97) {
      h ^= d[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  };
  const rng = (h) => {
    let s = (h ^ 0x9e3779b9) >>> 0;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s >>> 16) & 0xffff; };
  };
  const noised = new WeakMap();

  const noisify = (canvas) => {
    if (!canvas || !canvas.width || !canvas.height) return;
    if (canvas.width * canvas.height > MAX_PIXELS) return;
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) return;
    let img;
    try { img = nativeGetImageData.call(ctx, 0, 0, canvas.width, canvas.height); } catch (e) { return; }
    const d = img.data;
    const before = hashBytes(d);
    if (noised.get(canvas) === before) return;
    const r = rng(before ^ parseInt(P.canvasSalt, 16));
    for (let i = 0; i < d.length; i += 4) {
      if (r() & 3) continue;
      d[i] = (d[i] + 1) & 0xff;
      d[i + 1] = (d[i + 1] + 1) & 0xff;
      d[i + 2] = (d[i + 2] + 1) & 0xff;
    }
    try { nativePutImageData.call(ctx, img, 0, 0); } catch (e) { return; }
    noised.set(canvas, hashBytes(d));
  };

  const gid = new Proxy(nativeGetImageData, {
    apply(target, self, args) {
      noisify(self && self.canvas);
      return Reflect.apply(target, self, args);
    },
  });
  maskMap.set(gid, 'function getImageData() { [native code] }');
  safe(() => { ctxProto.getImageData = gid; });

  const tdu = new Proxy(nativeToDataURL, {
    apply(target, self, args) {
      noisify(self);
      return Reflect.apply(target, self, args);
    },
  });
  maskMap.set(tdu, 'function toDataURL() { [native code] }');
  safe(() => { proto.toDataURL = tdu; });

  const tb = new Proxy(nativeToBlob, {
    apply(target, self, args) {
      noisify(self);
      return Reflect.apply(target, self, args);
    },
  });
  maskMap.set(tb, 'function toBlob() { [native code] }');
  safe(() => { proto.toBlob = tb; });
});

// ---- Audio ----
safe(() => {
  if (!window.AudioBuffer) return;
  const proto = AudioBuffer.prototype;
  const nativeGetChannelData = proto.getChannelData;
  const touched = new WeakSet();
  const patched = new Proxy(nativeGetChannelData, {
    apply(target, self, args) {
      const out = Reflect.apply(target, self, args);
      if (!touched.has(self)) {
        touched.add(self);
        const salt = parseInt(P.audioSalt, 16) >>> 0;
        let s = (salt ^ self.length) >>> 0;
        for (let i = 0; i < out.length; i += 1) {
          s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
          out[i] += ((s >>> 16) / 65535 - 0.5) * 1e-7;
        }
      }
      return out;
    },
  });
  maskMap.set(patched, 'function getChannelData() { [native code] }');
  safe(() => { proto.getChannelData = patched; });
});

// ---- WebRTC：强制 relay，避免真实出口 IP 从 ICE candidate 泄漏 ----
if (P.rtcRelay) {
  safe(() => {
    const Native = window.RTCPeerConnection;
    if (!Native) return;
    const Wrapped = function (cfg, ...rest) {
      const c = Object.assign({}, cfg || {});
      c.iceTransportPolicy = 'relay';
      if (!c.iceServers || !c.iceServers.length) {
        c.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
      }
      return new Native(c, ...rest);
    };
    Wrapped.prototype = Native.prototype;
    safe(() => { Wrapped.generateCertificate = Native.generateCertificate.bind(Native); });
    safe(() => { window.RTCPeerConnection = Wrapped; });
    safe(() => { if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Wrapped; });
  });
}

// ---- mediaDevices：固定设备清单（无摄像头的台式机很常见，不硬凑）----
safe(() => {
  const md = navigator.mediaDevices;
  if (!md) return;
  const m = P.media || { audioinput: 0, audiooutput: 0, videoinput: 0 };
  const build = () => {
    const out = [];
    const push = (kind, label, id) => out.push({
      deviceId: id, kind, label, groupId: 'default-group',
      toJSON() { return this; },
    });
    for (let i = 0; i < (m.audioinput || 0); i += 1) {
      push('audioinput', i ? '麦克风阵列 (Realtek(R) Audio)' : '默认 - 麦克风 (Realtek(R) Audio)', 'default');
    }
    for (let i = 0; i < (m.audiooutput || 0); i += 1) {
      push('audiooutput', i ? '扬声器 (Realtek(R) Audio)' : '默认 - 扬声器 (Realtek(R) Audio)',
        'default-out-' + i);
    }
    for (let i = 0; i < (m.videoinput || 0); i += 1) {
      push('videoinput', 'Integrated Camera', 'cam-' + i);
    }
    return out;
  };
  const nativeEnum = md.enumerateDevices && md.enumerateDevices.bind(md);
  if (!nativeEnum) return;
  const patched = new Proxy(nativeEnum, {
    apply() { return Promise.resolve(build()); },
  });
  maskMap.set(patched, 'function enumerateDevices() { [native code] }');
  safe(() => { md.enumerateDevices = patched; });
});

// ---- window.chrome：headless 下可能缺失（正常 Chrome 一定有）----
safe(() => {
  if (window.chrome && window.chrome.loadTimes) return;
  const chrome = window.chrome || {};
  if (!chrome.loadTimes) {
    chrome.loadTimes = function loadTimes() {
      return {
        requestTime: (performance.timeOrigin || Date.now()) / 1000,
        startLoadTime: (performance.timeOrigin || Date.now()) / 1000,
        commitLoadTime: (performance.timeOrigin || Date.now()) / 1000 + 0.05,
        finishDocumentLoadTime: (performance.timeOrigin || Date.now()) / 1000 + 0.2,
        finishLoadTime: (performance.timeOrigin || Date.now()) / 1000 + 0.3,
        firstPaintTime: (performance.timeOrigin || Date.now()) / 1000 + 0.1,
        firstPaintAfterLoadTime: 0,
        navigationType: 'Other',
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false,
        connectionInfo: 'h2',
      };
    };
  }
  if (!chrome.csi) {
    chrome.csi = function csi() {
      return { onloadT: Date.now(), startE: performance.timeOrigin || Date.now(), pageT: 1000, tran: 15 };
    };
  }
  safe(() => { window.chrome = chrome; });
});
})();`;
}

// ---------------- 探针 ----------------

/** 探针脚本：异步 IIFE，返回 JSON 字符串（含 canvas 哈希与时间信息）。 */
function buildProbeScript() {
  return `(async () => {
  const out = { ok: true };
  try {
    out.ua = navigator.userAgent;
    out.webdriver = navigator.webdriver;
    out.hc = navigator.hardwareConcurrency;
    out.dm = navigator.deviceMemory;
    out.platform = navigator.platform;
    out.plugins = navigator.plugins ? navigator.plugins.length : -1;
    out.lang = navigator.language;
    out.langs = (navigator.languages || []).join(',');
    out.tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return ''; } })();
    out.screen = [screen.width, screen.height, screen.availWidth, screen.availHeight, devicePixelRatio];
    out.win = [innerWidth, innerHeight, outerWidth, outerHeight, screenX, screenY];
    out.gl = (() => {
      try {
        const c = document.createElement('canvas');
        const g = c.getContext('webgl') || c.getContext('experimental-webgl');
        if (!g) return { err: 'no-webgl' };
        const ext = g.getExtension('WEBGL_debug_renderer_info');
        return {
          v: ext ? g.getParameter(ext.UNMASKED_VENDOR_WEBGL) : g.getParameter(g.VENDOR),
          r: ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER),
          max: g.getParameter(g.MAX_TEXTURE_SIZE),
        };
      } catch (e) { return { err: String(e && e.message || e) }; }
    })();
    out.canvas = (() => {
      try {
        const c = document.createElement('canvas');
        c.width = 220; c.height = 60;
        const x = c.getContext('2d');
        x.textBaseline = 'top';
        x.font = '16px Arial';
        x.fillStyle = '#f60';
        x.fillRect(2, 2, 60, 20);
        x.fillStyle = '#069';
        x.fillText('doubao-fp-probe', 5, 25);
        const url = c.toDataURL();
        let h = 0x811c9dc5;
        for (let i = 0; i < url.length; i += 1) { h ^= url.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
        return h >>> 0;
      } catch (e) { return -1; }
    })();
    out.timeOrigin = Math.round(performance.timeOrigin);
    out.navName = (() => {
      try { const n = performance.getEntriesByType('navigation')[0]; return n ? n.name : ''; } catch (e) { return ''; }
    })();
    out.decodedBodySize = (() => {
      try { const n = performance.getEntriesByType('navigation')[0]; return n ? n.decodedBodySize : 0; } catch (e) { return 0; }
    })();
    out.usedJSHeap = (() => {
      try { return performance.memory ? performance.memory.usedJSHeapSize : 0; } catch (e) { return 0; }
    })();
    out.chrome = Boolean(window.chrome && window.chrome.loadTimes);
  } catch (e) {
    out.ok = false;
    out.error = String(e && e.message || e);
  }
  return JSON.stringify(out);
})()`;
}

/**
 * 软件渲染器特征：出现这些说明当前是 CPU 软渲染 / SwiftShader，必须换成画像里的 GPU，
 * 否则 WebGL 指纹会自报「虚拟机」。
 */
function looksSoftwareGl(renderer) {
  const r = String(renderer || '');
  return /swiftshader|basic render|llvmpipe|software|microsoft basic|angle \(google/i.test(r);
}

/**
 * 校验探针结果与画像是否一致。
 * @returns {{ok:boolean, issues:string[], realHardwareLeak:boolean, snapshot:object}}
 */
function verifyProbe(probe, profile) {
  const issues = [];
  if (!probe || !probe.ok) return { ok: false, issues: ['探针执行失败'], realHardwareLeak: false, snapshot: probe || {} };
  const p = profile;
  if (probe.webdriver) issues.push('navigator.webdriver 为 true');
  if (probe.hc !== p.hardware.hardwareConcurrency) {
    issues.push(`hardwareConcurrency=${probe.hc}（画像 ${p.hardware.hardwareConcurrency}）`);
  }
  if (Array.isArray(probe.screen)) {
    if (probe.screen[0] !== p.screen.width || probe.screen[1] !== p.screen.height) {
      issues.push(`screen=${probe.screen[0]}x${probe.screen[1]}（画像 ${p.screen.width}x${p.screen.height}）`);
    }
    if (Math.abs((probe.screen[4] || 0) - p.screen.dpr) > 0.01) {
      issues.push(`devicePixelRatio=${probe.screen[4]}（画像 ${p.screen.dpr}）`);
    }
  }
  if (Array.isArray(probe.win)) {
    if (probe.win[2] !== p.win.outerWidth || probe.win[3] !== p.win.outerHeight) {
      issues.push(`outer=${probe.win[2]}x${probe.win[3]}（画像 ${p.win.outerWidth}x${p.win.outerHeight}）`);
    }
  }
  const leak = Boolean(probe.gl && probe.gl.r && looksSoftwareGl(probe.gl.r));
  if (leak) issues.push(`WebGL 暴露真实软渲染器：${probe.gl.r}`);
  else if (probe.gl && probe.gl.r && probe.gl.r !== p.gpu.renderer) {
    issues.push(`WebGL renderer 与画像不一致：${probe.gl.r}`);
  }
  if (probe.tz && probe.tz !== p.locale.timezone) issues.push(`timezone=${probe.tz}（画像 ${p.locale.timezone}）`);
  if (probe.plugins >= 0 && probe.plugins !== 5) issues.push(`plugins=${probe.plugins}（画像 5）`);
  return { ok: issues.length === 0, issues, realHardwareLeak: leak, snapshot: probe };
}
