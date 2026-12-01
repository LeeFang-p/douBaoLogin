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

const DEFAULT_DEVICE_FILE = path.resolve(__dirname, '../../.doubao-device.json');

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

/** 读取或创建设备身份，保证多次登录使用同一个 device_id。 */
function loadDevice(file = process.env.DEVICE_FILE || DEFAULT_DEVICE_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && /^\d{16}$/.test(data.deviceId || '')) return data;
  } catch {
    /* 首次运行或文件损坏，重新生成 */
  }
  const device = {
    deviceId: randomDigits(16),
    createdAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(device, null, 2)}\n`, 'utf8');
  } catch {
    /* 无写权限时退化为进程内身份 */
  }
  return device;
}

/**
 * 生成 account_sdk_source_info：结构与抓包一致，性能字段按当前时间填充。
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

/** 本次请求要附加的设备参数（biz_trace_id 由调用方与请求头保持一致）。 */
function deviceParams(device, bizTraceId) {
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
    account_sdk_source_info: buildSourceInfo(device.deviceId),
  };
}

module.exports = {
  P_CA,
  P_CA_REAL,
  VERSION_CODE,
  loadDevice,
  buildSourceInfo,
  deviceParams,
  xorHex,
};
