'use strict';

/**
 * 端到端链路冒烟（不请求豆包接口，只验证「设备身份 + 画像 + 请求参数」是否同源）：
 *   node server/test/smoke-passport.js
 *
 * 校验：
 *   1. device.json 与 .fingerprint.json 落在同一个手机号目录下（一台设备一份）；
 *   2. PassportClient 实际用的 device_id 就是文件里那个；
 *   3. account_sdk_source_info 解码后与页面实测一致（视口、GPU、timeOrigin、导航 URL）。
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

function startLocalSite() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>fp</title><h1>ok</h1>');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function unxor(hex) {
  const bytes = Buffer.from(hex, 'hex');
  return Buffer.from(bytes.map((b) => b ^ 0x05)).toString('utf8');
}

(async () => {
  const local = await startLocalSite();
  process.env.DOUBAO_HOME_URL = `http://127.0.0.1:${local.port}/`;

  const { PassportClient } = require('../passport');
  // eslint-disable-next-line global-require
  const { deviceFileForPhone, fingerprintFileFor, loadDevice } = require('../device');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dbfp-passport-'));
  const phone = '13800138000';
  const deviceFile = path.join(root, phone + '.json');
  const profileDir = path.join(root, 'profile');
  const client = new PassportClient({ transport: 'browser', profileDir, deviceFile });
  client.setLogger((l) => console.log(l));

  let failed = 0;
  const check = (name, cond, detail) => {
    console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
    if (!cond) failed += 1;
  };

  try {
    await client.browser.ensure();
    const env = await client.browser.envSnapshot();

    check('device.json 已生成', fs.existsSync(deviceFile));
    check(
      '画像文件与设备文件同目录',
      fingerprintFileFor(deviceFile) === path.join(root, phone + '.fingerprint.json'),
      fingerprintFileFor(deviceFile),
    );
    check('画像文件已生成', fs.existsSync(fingerprintFileFor(deviceFile)));

    const fromFile = loadDevice(deviceFile);
    check('device_id 稳定', fromFile.deviceId === client.device.deviceId, fromFile.deviceId);

    const { deviceParams } = require('../device');
    const withEnv = deviceParams(client.device, 'trace', env);
    const info = JSON.parse(unxor(withEnv.account_sdk_source_info));
    check(
      'source_info 视口与页面一致',
      info.innerWidth === env.win[0] && info.innerHeight === env.win[1],
      `${info.innerWidth}x${info.innerHeight} vs ${env.win[0]}x${env.win[1]}`,
    );
    check('source_info GPU 与页面一致', info.webgl.renderer === env.gl.r);
    check('source_info timeOrigin 与页面一致', info.performance.timeOrigin === env.timeOrigin);
    check(
      'source_info 导航 URL 为真实地址',
      /^https?:\/\//.test(info.performance.navigationTiming.name),
      info.performance.navigationTiming.name,
    );
    check('webdriver=false 且插件数 5', info.webdriver === false && info.plugins === 5);
    check('device_id 与 fp 前缀绑定', withEnv.fp === `verify_${client.device.deviceId}`);
  } catch (err) {
    console.error('冒烟失败：', err && err.message);
    failed += 1;
  } finally {
    await client.close().catch(() => {});
    if (client.browser) await client.browser.close().catch(() => {});
    local.server.close();
  }

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exitCode = failed ? 1 : 0;
})();
