'use strict';

/**
 * 真实浏览器冒烟测试（会启动一次 Chrome）：
 *   node server/test/smoke-browser.js
 *
 * 校验点：
 *   1. 有头模式能否启动（窗口移出屏外），失败时是否按计划回落无头；
 *   2. CDP 覆盖 + document-start 注入后，探针读回的值是否与画像一致；
 *   3. WebGL 是否还漏出真实软渲染器（headless 下最容易命中）；
 *   4. envSnapshot() 能否给出稳定可用的 account_sdk_source_info 输入。
 *
 * 默认用本地静态页，不依赖外网；要验证真实站点可设 SMOKE_URL=https://www.doubao.com/chat/
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

/** 本地静态页：确认注入脚本没把页面搞崩。 */
function startLocalSite() {
  const page =
    '<!doctype html><meta charset="utf-8"><title>fp</title>' +
    '<h1 id="h">fingerprint smoke</h1><canvas id="c" width="120" height="40"></canvas>';
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  // HOME_URL 在模块加载时读取，必须先确定地址再 require
  let local = null;
  if (process.env.SMOKE_URL) {
    process.env.DOUBAO_HOME_URL = process.env.SMOKE_URL;
  } else {
    local = await startLocalSite();
    process.env.DOUBAO_HOME_URL = `http://127.0.0.1:${local.port}/`;
  }

  // eslint-disable-next-line global-require
  const { BrowserTransport } = require('../browser-transport');
  // eslint-disable-next-line global-require
  const { verifyProbe } = require('../fingerprint');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbfp-smoke-'));
  const transport = new BrowserTransport({ profileDir: dir, logger: (l) => console.log(l) });
  try {
    await transport.ensure();
    console.log('--- 启动模式 ---');
    console.log(transport.launchMode);
    console.log('--- 画像 ---');
    console.log(transport.fp && transport.fp.profile.persona);
    console.log(transport.fp && transport.fp.file);

    const env = await transport.envSnapshot();
    console.log('--- 页面实测 ---');
    console.log(JSON.stringify({
      ua: env.ua,
      webdriver: env.webdriver,
      hc: env.hc,
      plugins: env.plugins,
      screen: env.screen,
      win: env.win,
      gl: env.gl,
      tz: env.tz,
      lang: env.lang,
      canvas: env.canvas,
      timeOrigin: env.timeOrigin,
      navName: env.navName,
      chrome: env.chrome,
    }, null, 2));

    const verdict = verifyProbe(env, transport.fp.profile);
    console.log('--- 自检 ---');
    console.log(verdict.ok ? 'ok' : 'FAIL');
    for (const issue of verdict.issues) console.log(' -', issue);
    if (verdict.realHardwareLeak) console.log(' - 真实软渲染器泄漏');
    process.exitCode = verdict.ok ? 0 : 1;
  } catch (err) {
    console.error('冒烟测试失败：', err && err.message);
    process.exitCode = 2;
  } finally {
    await transport.close().catch(() => {});
    if (local) local.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
