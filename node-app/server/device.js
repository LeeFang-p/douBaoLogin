'use strict';

/**
 * 复刻前端 passport SDK 的设备身份与指纹参数。
 *
 * 抓包中每次 send_code / sms_login 都会携带：
 *   fp / verifyFp = verify_<device_id>
 *   device_id     = 16 位数字
 *   account_sdk_source_info = 浏览器环境 JSON 的 XOR(0x05) 十六进制
 *   p_ca / p_ca_real / device_platform / os_type / terminal_type / version_code
 *
 * 缺少这些参数时，服务端在验证码正确、需要建立登录态的阶段会返回
 * error_code=2156（服务繁忙，请重启客户端或重装后重试）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const P_CA = '4.0.26';
const P_CA_REAL = '1.0.0.1044';
const VERSION_CODE = '2.38.16';

// 历史遗留：所有账号共用的一份设备身份。仅用于「存量已登录 profile 平滑迁移」，
// 新设备不再写这里。
const LEGACY_DEVICE_FILE = path.resolve(__dirname, '../../.doubao-device.json');

function xorHex(text) {
  return Array.from(Buffer.from(text, 'utf8'), (b) =>
    (b ^ 0x05).toString(16).padStart(2, '0'),
  ).join('');
}

function randomDigits(length) {
  let out = String(crypto.randomInt(1, 10));
  for (let i = 1; i < length; i += 1) out += String(crypto.randomInt(0, 10));
  return out;
}

/** 设备身份文件：默认跟着浏览器 profile 走，一个账号一份，不再全局共享。 */
function deviceFileFor(profileDir) {
  if (process.env.DEVICE_FILE) return process.env.DEVICE_FILE;
  if (!profileDir) return LEGACY_DEVICE_FILE;
  return path.join(profileDir, 'device.json');
}

/**
 * 按手机号定设备身份文件：登录与后续保活的 profile 目录往往不同，
 * 只有按手机号归档才能保证「发码 → 登录 → 保活」始终是同一台设备。
 */
function deviceFileForPhone(phone, rootDir) {
  if (process.env.DEVICE_FILE) return process.env.DEVICE_FILE;
  let digits = String(phone || '').replace(/\D/g, '');
  // 抓包里手机号常带 86 前缀（+86 138…），统一成 11 位，避免同一号码两套身份
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2);
  if (!digits) return '';
  const root = rootDir || path.resolve(__dirname, '../../.doubao-devices');
  return path.join(root, `${digits}.json`);
}

/**
 * 设备身份文件对应的指纹画像文件：同一台「设备」的 device_id 与硬件画像必须绑在一起，
 * 否则会出现「同一个 device_id 登录时是 3060、保活时是核显」这种自相矛盾。
 */
function fingerprintFileFor(deviceFile) {
  const file = String(deviceFile || '');
  if (!file || !/\.json$/i.test(file)) return '';
  return file.replace(/\.json$/i, '.fingerprint.json');
}

/**
 * 该 profile 是否「已经登录过」：有非空 Cookie 库即视为存量设备。
 * 存量设备沿用旧 device_id 是有意为之——登录态与设备强绑定，
 * 中途换 device_id 反而会让服务端看到「设备突变」，比继续共用更危险。
 */
function isEstablishedProfile(profileDir) {
  if (!profileDir) return false;
  const candidates = [
    path.join(profileDir, 'Default', 'Network', 'Cookies'),
    path.join(profileDir, 'Default', 'Cookies'),
  ];
  return candidates.some((file) => {
    try {
      return fs.statSync(file).size > 0;
    } catch {
      return false;
    }
  });
}

function readDeviceFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && /^\d{16}$/.test(data.deviceId || '')) return data;
  } catch {
    /* 不存在或损坏 */
  }
  return null;
}

function writeDeviceFile(file, device) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(device, null, 2)}\n`, 'utf8');
  } catch {
    /* 无写权限时退化为进程内身份 */
  }
}

/**
 * 读取或创建设备身份。
 *   - 文件存在 → 原样使用（跨次稳定）
 *   - 文件缺失且 profile 已登录过 → 继承历史共享 device_id（存量账号平滑迁移）
 *   - 否则 → 生成全新 16 位 device_id（新账号互不相同）
 */
function loadDevice(file = process.env.DEVICE_FILE || LEGACY_DEVICE_FILE, opts = {}) {
  const target = file || deviceFileFor(opts.profileDir);
  const hit = readDeviceFile(target);
  if (hit) return hit;

  let inherited = false;
  let deviceId = '';
  if (opts.profileDir && isEstablishedProfile(opts.profileDir) && path.resolve(target) !== path.resolve(LEGACY_DEVICE_FILE)) {
    const legacy = readDeviceFile(LEGACY_DEVICE_FILE);
    if (legacy) {
      deviceId = legacy.deviceId;
      inherited = true;
    }
  }
  if (!deviceId) deviceId = randomDigits(16);

  const device = {
    deviceId,
    createdAt: new Date().toISOString(),
    ...(inherited ? { inheritedFrom: path.basename(LEGACY_DEVICE_FILE) } : {}),
  };
  writeDeviceFile(target, device);
  return device;
}

/**
 * 生成 account_sdk_source_info：结构与抓包一致，性能字段按当前时间填充。
 * （直连通道的兜底版本；浏览器通道请用 buildSourceInfoFromEnv 从真实页面采集。）
 */
function buildSourceInfo(deviceId) {
  const now = Date.now();
  const bootOffset = 4000 + Math.floor(Math.random() * 26000);
  const width = 1920;
  const height = 995;
  const loginStartTs = now - 3000;
  const info = {
    hardwareConcurrency: Math.min(Math.max(os.cpus().length || 8, 4), 32),
    webdriver: false,
    chromedriver: false,
    shelldriver: false,
    plugins: 5,
    innerHeight: height,
    innerWidth: width,
    outerHeight: height + 37,
    outerWidth: width,
    webgl: {
      vendor: 'Google Inc. (Intel)',
      renderer:
        'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    automation: {
      s: '02000000',
      c: '0001',
      p: '0000000',
      s1: '00000000',
      c1: '0000',
      p1: '0',
    },
    performance: {
      timeOrigin: now - bootOffset,
      usedJSHeapSize: 24000000 + Math.floor(Math.random() * 16000000),
      navigationTiming: {
        decodedBodySize: 13172,
        entryType: 'navigation',
        initiatorType: 'navigation',
        name:
          'chrome://doubao-login/login?device_flow=enabled&enterMethod=add_account' +
          `&loginStartTs=${loginStartTs}` +
          '&entry=app_main_chat&feature=add_account&afterLoginToUrl=&from_login=1' +
          `&parent_width=${width}&parent_height=${height}`,
        renderBlockingStatus: 'non-blocking',
        serverTiming: '',
        guleStart: 'none',
        guleDuration: 'none',
      },
    },
    browser: {
      t: `0${now}`,
      bit_protocol: '',
      bit_helper: false,
    },
  };
  return xorHex(JSON.stringify(info));
}

/**
 * 从真实页面探针快照生成 account_sdk_source_info。
 *
 * 之前这些字段是手写的常量（1920×995 / Intel UHD 630 / chrome://doubao-login 导航），
 * 而同一请求里的 a_bogus 是真实页面在 1424×905 下算出来的——同一次请求两套指纹互相矛盾，
 * 这是最容易被抓的破绽。改成从页面采集后，服务端看到的和浏览器实际的是同一套值。
 *
 * @param {object} env BrowserTransport#envSnapshot() 的返回值
 */
function buildSourceInfoFromEnv(env) {
  const now = Date.now();
  const win = Array.isArray(env.win) ? env.win : [];
  const screen = Array.isArray(env.screen) ? env.screen : [];
  // 视口尺寸优先取 inner/outer；缺失时退回屏幕尺寸
  const innerWidth = Number(win[0]) || Number(screen[0]) || 1440;
  const innerHeight = Number(win[1]) || Number(screen[1]) || 900;
  const outerWidth = Number(win[2]) || innerWidth;
  const outerHeight = Number(win[3]) || innerHeight + 90;
  const info = {
    hardwareConcurrency: Number(env.hc) || Math.min(Math.max(os.cpus().length || 8, 4), 32),
    webdriver: false,
    chromedriver: false,
    shelldriver: false,
    plugins: Number(env.plugins) > 0 ? Number(env.plugins) : 5,
    innerHeight,
    innerWidth,
    outerHeight,
    outerWidth,
    webgl: {
      vendor: (env.gl && env.gl.v) || 'Google Inc. (Intel)',
      renderer:
        (env.gl && env.gl.r) ||
        'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    automation: {
      s: '02000000',
      c: '0001',
      p: '0000000',
      s1: '00000000',
      c1: '0000',
      p1: '0',
    },
    performance: {
      // 同一文档内固定：反复请求不会因为 timeOrigin 抖动而被判为「伪造」
      timeOrigin: Number(env.timeOrigin) || now,
      usedJSHeapSize: Number(env.usedJSHeap) || 24000000 + Math.floor(Math.random() * 16000000),
      navigationTiming: {
        decodedBodySize: Number(env.decodedBodySize) || 0,
        entryType: 'navigation',
        initiatorType: 'navigation',
        // 真实页面 URL（与 Referer / 页面自身一致），不再是 chrome://doubao-login
        name: env.navName || process.env.DOUBAO_HOME_URL || 'https://www.doubao.com/chat/',
        renderBlockingStatus: 'non-blocking',
        serverTiming: '',
        guleStart: 'none',
        guleDuration: 'none',
      },
    },
    browser: {
      t: `0${now}`,
      bit_protocol: '',
      bit_helper: false,
    },
  };
  return xorHex(JSON.stringify(info));
}

/** 本次请求要附加的设备参数（biz_trace_id 由调用方与请求头保持一致）。 */
function deviceParams(device, bizTraceId, env) {
  const useLegacy = String(process.env.DOUBAO_SOURCE_INFO || '').toLowerCase() === 'legacy';
  const sourceInfo =
    env && env.ok && !useLegacy ? buildSourceInfoFromEnv(env) : buildSourceInfo(device.deviceId);
  return {
    p_ca: P_CA,
    p_ca_real: P_CA_REAL,
    fp: `verify_${device.deviceId}`,
    verifyFp: `verify_${device.deviceId}`,
    device_platform: 'desktop',
    device_id: device.deviceId,
    os_type: 1,
    terminal_type: 1,
    version_code: VERSION_CODE,
    biz_trace_id: bizTraceId,
    account_sdk_source_info: sourceInfo,
  };
}

module.exports = {
  P_CA,
  P_CA_REAL,
  VERSION_CODE,
  LEGACY_DEVICE_FILE,
  loadDevice,
  deviceFileFor,
  deviceFileForPhone,
  fingerprintFileFor,
  isEstablishedProfile,
  buildSourceInfo,
  buildSourceInfoFromEnv,
  deviceParams,
  xorHex,
};
