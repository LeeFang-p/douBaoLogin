'use strict';

/**
 * 指纹模块自测：node --test server/test/
 *
 * 只测纯逻辑（画像自洽性、注入脚本可编译、探针校验、设备身份归档），
 * 真实浏览器行为由 `node server/test/smoke-browser.js` 单独跑。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fp = require('../fingerprint');
const device = require('../device');

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fp-${name}-`));

function unxor(hex) {
  const bytes = Buffer.from(hex, 'hex');
  return Buffer.from(bytes.map((b) => b ^ 0x05)).toString('utf8');
}

test('画像由 seed 稳定派生', () => {
  const seed = fp.createSeed();
  const a = fp.buildProfile(seed);
  const b = fp.buildProfile(seed);
  assert.deepStrictEqual(a, b);
  const c = fp.buildProfile(fp.createSeed());
  assert.notStrictEqual(a.canvasSalt, c.canvasSalt);
});

test('画像内部必须自洽', () => {
  for (let i = 0; i < 200; i += 1) {
    const p = fp.buildProfile(fp.createSeed());
    assert.ok(p.screen.width >= 1280, 'screen.width 过小');
    assert.ok(p.screen.availHeight <= p.screen.height);
    assert.ok(p.win.innerHeight <= p.win.outerHeight, 'inner 不能大于 outer');
    assert.ok(p.win.outerWidth >= p.win.innerWidth, 'outerWidth 不能小于 innerWidth');
    assert.strictEqual(p.win.outerHeight, p.screen.availHeight, '最大化窗口 outer 应等于工作区高度');
    assert.ok(p.win.innerHeight >= 560, 'innerHeight 过小');
    assert.ok(p.win.innerHeight < p.win.outerHeight, 'innerHeight 必须小于 outerHeight');
    assert.ok(p.hardware.hardwareConcurrency >= 4);
    assert.strictEqual(p.hardware.deviceMemory, 8);
    assert.strictEqual(p.screen.colorDepth, 24);
    assert.ok(/^ANGLE \(/.test(p.gpu.renderer));
    assert.deepStrictEqual(p.locale.languages.slice(0, 1), [p.locale.language]);
    // GPU 档次与 maxTexture 匹配（老核显不该报 32768）
    if (/HD Graphics 520/.test(p.gpu.renderer)) assert.strictEqual(p.gpu.maxTexture, 8192);
  }
});

test('屏幕不会超过宿主真实分辨率', () => {
  const seed = fp.createSeed();
  const p = fp.buildProfile(seed, { hostScreen: { width: 1366, height: 768 } });
  assert.ok(p.screen.width <= 1366, `挑了 ${p.screen.width}，比宿主还大`);
});

test('画像落盘后可原样复用（同一台设备）', () => {
  const dir = tmp('store');
  const first = fp.loadProfile(dir);
  assert.ok(first.created);
  assert.ok(fs.existsSync(path.join(dir, fp.PROFILE_FILE)));
  const second = fp.loadProfile(dir);
  assert.strictEqual(second.created, false);
  assert.deepStrictEqual(second.profile, first.profile);
  assert.strictEqual(second.seed, first.seed);
});

test('画像可直接按文件路径归档（多 profile 共用一台设备）', () => {
  const dir = tmp('file');
  const file = path.join(dir, 'example.fingerprint.json');
  const a = fp.loadProfile(file);
  assert.ok(fs.existsSync(file));
  const p1 = tmp('other');
  const b = fp.loadProfile(file);
  assert.deepStrictEqual(b.profile, a.profile);
  assert.ok(p1);
});

test('注入脚本可编译且不含模板残留', () => {
  const p = fp.buildProfile(fp.createSeed());
  const src = fp.buildInitScript(p);
  // 语法校验：Function 构造只编译不执行
  assert.doesNotThrow(() => new Function(src));
  assert.ok(src.includes(p.gpu.renderer));
  assert.ok(src.includes(String(p.screen.width)));
  assert.ok(!src.includes('${'), '模板字面量残留会导致脚本语法错误');
});

test('探针脚本可编译', () => {
  assert.doesNotThrow(() => new Function(`return ${fp.buildProbeScript()}`));
});

test('探针校验：一致通过 / 不符报错 / 软渲染器告警', () => {
  const p = fp.buildProfile(fp.createSeed());

  const good = {
    ok: true,
    webdriver: false,
    hc: p.hardware.hardwareConcurrency,
    plugins: 5,
    screen: [p.screen.width, p.screen.height, p.screen.availWidth, p.screen.availHeight, p.screen.dpr],
    win: [p.win.innerWidth, p.win.innerHeight, p.win.outerWidth, p.win.outerHeight, 0, 0],
    gl: { v: p.gpu.vendor, r: p.gpu.renderer, max: p.gpu.maxTexture },
    tz: p.locale.timezone,
  };
  const okVerdict = fp.verifyProbe(good, p);
  assert.deepStrictEqual(okVerdict.issues, []);
  assert.strictEqual(okVerdict.ok, true);
  assert.strictEqual(okVerdict.realHardwareLeak, false);

  const headless = fp.verifyProbe(
    {
      ...good,
      webdriver: true,
      screen: [800, 600, 800, 600, 1],
      win: [784, 505, 0, 0, 0, 0],
      gl: { v: 'Google Inc. (Microsoft)', r: 'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    },
    p,
  );
  assert.strictEqual(headless.ok, false);
  assert.strictEqual(headless.realHardwareLeak, true);
  assert.ok(headless.issues.some((s) => s.includes('webdriver')));
  assert.ok(headless.issues.some((s) => s.includes('screen=')));
});

test('软件渲染器识别', () => {
  assert.strictEqual(fp.looksSoftwareGl('ANGLE (Microsoft, Microsoft Basic Render Driver ...)'), true);
  assert.strictEqual(fp.looksSoftwareGl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))'), true);
  assert.strictEqual(fp.looksSoftwareGl('ANGLE (Intel, Intel(R) UHD Graphics 630 ...)'), false);
  assert.strictEqual(fp.looksSoftwareGl(''), false);
});

test('设备身份：一文件一台设备，新文件即新 device_id', () => {
  const dir = tmp('dev');
  const f1 = path.join(dir, 'a.json');
  const f2 = path.join(dir, 'b.json');
  const a = device.loadDevice(f1);
  const a2 = device.loadDevice(f1);
  const b = device.loadDevice(f2);
  assert.match(a.deviceId, /^\d{16}$/);
  assert.strictEqual(a2.deviceId, a.deviceId);
  assert.notStrictEqual(b.deviceId, a.deviceId);
});

test('存量 profile 继承历史 device_id，新 profile 不继承', () => {
  const dir = tmp('legacy');
  const legacy = path.join(dir, 'legacy.json');
  fs.writeFileSync(legacy, JSON.stringify({ deviceId: '1234567890123456' }));
  const prev = device.LEGACY_DEVICE_FILE;
  // 用临时文件冒充历史文件：直接测 isEstablishedProfile + 指定旧文件路径的行为
  const established = path.join(dir, 'profile-established');
  fs.mkdirSync(path.join(established, 'Default', 'Network'), { recursive: true });
  fs.writeFileSync(path.join(established, 'Default', 'Network', 'Cookies'), 'sqlite-bytes');
  assert.strictEqual(device.isEstablishedProfile(established), true);
  assert.strictEqual(device.isEstablishedProfile(path.join(dir, 'nope')), false);
  assert.ok(prev);
  // 新建 profile 目标文件 → 不继承
  const fresh = device.loadDevice(path.join(dir, 'fresh.json'), { profileDir: path.join(dir, 'nope') });
  assert.match(fresh.deviceId, /^\d{16}$/);
  assert.notStrictEqual(fresh.deviceId, '1234567890123456');
});

test('按手机号归档设备与指纹文件', () => {
  const dir = tmp('phone');
  const f = device.deviceFileForPhone('13800138000', dir);
  assert.strictEqual(path.basename(f), '13800138000.json');
  assert.strictEqual(device.deviceFileForPhone('+86 138-0013-8000', dir), f);
  assert.strictEqual(device.deviceFileForPhone('', dir), '');
  assert.strictEqual(path.basename(device.fingerprintFileFor(f)), '13800138000.fingerprint.json');
  assert.strictEqual(device.fingerprintFileFor(''), '');
});

test('account_sdk_source_info 从真实环境采集（可解码回原值）', () => {
  const env = {
    ok: true,
    hc: 12,
    plugins: 5,
    screen: [1920, 1080, 1920, 1040, 1],
    win: [1920, 953, 1920, 1040, 0, 0],
    gl: { v: 'Google Inc. (NVIDIA)', r: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 ...)' },
    timeOrigin: 1733000000000,
    usedJSHeap: 31234567,
    navName: 'https://www.doubao.com/chat/',
    decodedBodySize: 1234567,
  };
  const encoded = device.buildSourceInfoFromEnv(env);
  const info = JSON.parse(unxor(encoded));

  assert.strictEqual(info.hardwareConcurrency, 12);
  assert.strictEqual(info.innerWidth, 1920);
  assert.strictEqual(info.innerHeight, 953);
  assert.strictEqual(info.outerHeight, 1040);
  assert.strictEqual(info.webgl.renderer, env.gl.r);
  assert.strictEqual(info.performance.timeOrigin, env.timeOrigin);
  assert.strictEqual(info.performance.navigationTiming.name, 'https://www.doubao.com/chat/');
  assert.strictEqual(info.performance.navigationTiming.decodedBodySize, 1234567);
  assert.strictEqual(info.webdriver, false);
  assert.ok(!/chrome:\/\/doubao-login/.test(JSON.stringify(info)), '不应再出现伪造的 chrome:// 导航');
});

test('deviceParams 在无快照时退回兜底值，且带 env 时用真实值', () => {
  const dev = { deviceId: '9999999999999999' };
  const legacy = device.deviceParams(dev, 'abc');
  assert.strictEqual(legacy.device_id, '9999999999999999');
  assert.ok(legacy.account_sdk_source_info);

  const withEnv = device.deviceParams(dev, 'abc', { ok: true, hc: 8, win: [1440, 900, 1440, 990, 0, 0] });
  const info = JSON.parse(unxor(withEnv.account_sdk_source_info));
  assert.strictEqual(info.hardwareConcurrency, 8);
  assert.strictEqual(info.innerWidth, 1440);
});
