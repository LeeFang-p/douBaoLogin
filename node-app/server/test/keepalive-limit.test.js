'use strict';

/**
 * 保活限流回归测试（无浏览器/无 DB，纯逻辑）。
 * 覆盖：每轮限量、连续失败熔断、失败退避、用完即关浏览器。
 *
 * 运行：node node-app/server/test/keepalive-limit.test.js
 */

const assert = require('node:assert/strict');
const Module = require('node:module');

// 在加载 accounts 之前注入限流环境变量（模块顶层读取）
process.env.DOUBAO_SWEEP_MAX_PER_ROUND = '3';
process.env.DOUBAO_SWEEP_MAX_FAILS = '2';
process.env.DOUBAO_FAIL_BACKOFF_MS = '60000';
process.env.DOUBAO_KEEPALIVE_TIMEOUT_MS = '30000';

// ---- mock browser-transport：记录关闭调用，ensure 可切换失败 ----
const closeCalls = [];
let ensureShouldFail = false;
const mockTransport = {
  ensure: async () => {
    if (ensureShouldFail) throw new Error('Page.navigate 超时');
  },
  setCookies: async () => {},
  reload: async () => {},
  cookies: async () => ({}),
  close: async () => {},
};
function mockLoader(request, parent, isMain) {
  if (request === './browser-transport') {
    return {
      getSharedTransport: () => mockTransport,
      closeSharedTransport: async (profileDir) => closeCalls.push(profileDir),
    };
  }
  return origLoad.apply(this, arguments);
}
const origLoad = Module._load;
Module._load = mockLoader;
const { AccountStore } = require('../accounts');
Module._load = origLoad;

function makeStore(count) {
  const store = new AccountStore({
    storeFile: '/tmp/nonexistent-keepalive-test.json',
    cookieDir: '/tmp/nonexistent-keepalive-cookies',
    logger: () => {},
  });
  store.accounts = Array.from({ length: count }, (_, i) => ({
    id: `acc${i}`,
    name: `用户${i}`,
    userId: `u${i}`,
    loginMethod: 'doubao_sms',
    cookies: { sessionid: `sid${i}`, sid_guard: '' },
    profileDir: `/tmp/profiles/acc${i}`,
    nextDueAt: Date.now() - 1000,
    invalid: false,
    lark: null,
  }));
  return store;
}

function stubKeepalive(store, outcomes) {
  const called = [];
  store.keepalive = async (id) => {
    called.push(id);
    if (!outcomes[called.length - 1]) throw new Error('模拟保活失败');
    return { ok: true };
  };
  return called;
}

// 复用 start() 里的 run：把定时器回调替换成立即捕获
function captureRun(store) {
  let captured = null;
  const origSetTimeout = global.setTimeout;
  const origSetInterval = global.setInterval;
  global.setTimeout = (fn, ms, ...args) => {
    if (ms === 60 * 1000) { captured = fn; return { unref() {} }; }
    return origSetTimeout(fn, ms, ...args);
  };
  global.setInterval = (fn, ms, ...args) => ({ unref() {}, _fn: fn });
  try {
    store.start();
  } finally {
    global.setTimeout = origSetTimeout;
    global.setInterval = origSetInterval;
  }
  assert.ok(captured, '应捕获到首跑回调');
  return captured;
}

(async () => {
  // 1. 每轮限量：20 个到期号只处理 3 个
  {
    const store = makeStore(20);
    const called = stubKeepalive(store, new Array(20).fill(true));
    const run = captureRun(store);
    await run();
    store.stop();
    assert.equal(called.length, 3, `每轮最多 3 个，实际 ${called.length}`);
    console.log('✓ 每轮限量：20 个到期号只跑 3 个');
  }

  // 2. 连续失败熔断：前 2 个失败即停，不会跑第 3 个
  {
    const store = makeStore(20);
    const called = stubKeepalive(store, [false, false, true, true, true]);
    const run = captureRun(store);
    await run();
    store.stop();
    assert.equal(called.length, 2, `连续失败 2 次应熔断，实际跑了 ${called.length}`);
    console.log('✓ 连续失败熔断：2 次失败后不再起第 3 个浏览器');
  }

  // 3. 失败退避：失败号的 nextDueAt 被推后
  {
    const store = makeStore(3);
    const before = store.accounts[0].nextDueAt;
    stubKeepalive(store, [false, true, true]);
    const run = captureRun(store);
    await run();
    store.stop();
    assert.ok(store.accounts[0].nextDueAt > before + 60000, '失败号 nextDueAt 应推后至少 60s');
    console.log('✓ 失败退避：坏号下一轮不会立刻重试');
  }

  // 4. 用完即关：ensure 失败路径也要关浏览器
  {
    closeCalls.length = 0;
    ensureShouldFail = true;
    const store = makeStore(1);
    try {
      await store.keepalive('acc0', { log: () => {} });
    } catch {
      /* 预期失败 */
    }
    assert.equal(closeCalls.length, 1, 'ensure 失败后必须关闭浏览器实例');
    console.log('✓ 用完即关：Page.navigate 失败也释放 Chrome');
    ensureShouldFail = false;
  }

  // 5. 飞书/扫码/未知来源不参与巡检
  {
    const store = makeStore(6);
    store.accounts[0].loginMethod = 'feishu_auto_doubao';
    store.accounts[1].loginMethod = 'doubao_qr';
    store.accounts[2].loginMethod = '';
    store.accounts[3].loginMethod = 'doubao_sms_register';
    const called = stubKeepalive(store, new Array(6).fill(true));
    const run = captureRun(store);
    await run();
    store.stop();
    assert.deepEqual(called, ['acc3', 'acc4', 'acc5'], '只应保活验证码登录账号');
    console.log('✓ 白名单：飞书授权、扫码和未知来源全部跳过');
  }

  // 6. 手动单号保活也不能绕过白名单，且不会启动浏览器
  {
    const store = makeStore(1);
    store.accounts[0].loginMethod = 'feishu_auto_doubao';
    closeCalls.length = 0;
    await assert.rejects(
      () => store.keepalive('acc0', { log: () => {} }),
      (err) => err.code === 'KEEPALIVE_NOT_APPLICABLE',
    );
    assert.equal(closeCalls.length, 0, '被策略拒绝的账号不应启动浏览器');
    console.log('✓ 手动保活同样受白名单约束，不启动浏览器');
  }

  console.log('\nkeepalive-limit: 6/6 通过');
})().catch((err) => {
  console.error('FAIL', err.stack || err.message);
  process.exit(1);
});
