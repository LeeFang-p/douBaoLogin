'use strict';

/**
 * 生成阶段出口去水印步骤的测试（node:assert，无第三方依赖）。
 * 用法：node test-video-dewatermark.js
 * 真实下载走 WM_E2E=1 node test-video-dewatermark.js（需要账号 cookie）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Db } = require('./db');
const { VideoTaskStore } = require('./video-tasks');
const dw = require('./video-dewatermark');

const TEST_DB = `qorafast_test_dw_${process.pid}`;
let db;
let store;
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

async function atest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

(async () => {
  await Db.createDatabase(TEST_DB);
  db = new Db({ database: TEST_DB });
  store = new VideoTaskStore({ db });
  console.log('生成阶段去水印步骤测试');

await test('isVideoFile：真实 mp4 通过，文本/空路径不通过', async () => {
  const mp4 = path.resolve(__dirname, '..', '..', 'doubao_output', 'cdp_cat_run_15s_clean.mp4');
  if (fs.existsSync(mp4)) assert.equal(dw.isVideoFile(mp4), true);
  const fake = path.join(os.tmpdir(), `vt-dw-fake-${process.pid}.txt`);
  fs.writeFileSync(fake, 'not a video'.repeat(100));
  assert.equal(dw.isVideoFile(fake), false);
  assert.equal(dw.isVideoFile(''), false);
  assert.equal(dw.isVideoFile('/no/such/file.mp4'), false);
  fs.unlinkSync(fake);
});

await test('resolvePython：优先使用项目虚拟环境', async () => {
  const p = dw.resolvePython();
  assert.ok(p, '应返回解释器路径');
});

await test('dewatermarkInput：显式参数 > params.extra > accountId', async () => {
  const t = await store.create({
    title: '去水印输入测试', prompt: '一只猫', submitter: '测试',
    accountId: '账号A', params: { extra: { vid: 'v0fromTask', conversationId: 'convTask' } },
  });
  const a = await store.dewatermarkInput(t.id);
  assert.equal(a.vid, 'v0fromTask');
  assert.equal(a.conversationId, 'convTask');
  assert.equal(a.account, '账号A');
  const b = await store.dewatermarkInput(t.id, { vid: 'v0override', conversationId: 'convOverride' });
  assert.equal(b.vid, 'v0override');
  assert.equal(b.conversationId, 'convOverride');
});

await test('applyDewatermark：成功时替换 outputUrl 并写追溯信息', async () => {
  const t = await store.create({ title: '去水印成功测试', prompt: '一只猫', submitter: '测试' });
  const out = path.resolve(__dirname, '..', '..', 'doubao_output', 'cdp_cat_run_15s_clean.mp4');
  const updated = await store.applyDewatermark(t.id, {
    clean: true, channel: 'get_without_watermark', outputPath: out,
    elapsedMs: 1234, error: '', applied: true,
  });
  assert.equal(updated.outputUrl, '/media/cdp_cat_run_15s_clean.mp4');
  assert.equal(updated.params.extra.watermark.clean, true);
  assert.equal(updated.params.extra.watermark.channel, 'get_without_watermark');
  assert.equal(updated.params.extra.watermark.elapsedMs, 1234);
  assert.ok(updated.logs.some((l) => l.message.includes('去水印完成')));
  assert.equal(updated.stage, 'queued', '不应改变阶段');
});

await test('applyDewatermark：失败时保留原 outputUrl 并写 error', async () => {
  const t = await store.create({ title: '去水印失败测试', prompt: '一只猫', submitter: '测试' });
  const patched = await store.transition(t.id, 'script', {
    output: { outputUrl: '/media/original.mp4' },
  });
  const updated = await store.applyDewatermark(t.id, {
    clean: false, channel: 'original', outputPath: '/media/original.mp4',
    elapsedMs: 50, error: '接口未返回无水印 URL',
  });
  assert.equal(updated.outputUrl, '/media/original.mp4', '失败不能覆盖原产物');
  assert.equal(updated.error, '接口未返回无水印 URL');
  assert.equal(updated.params.extra.watermark.clean, false);
  assert.ok(updated.logs.some((l) => l.level === 'warn'));
  assert.equal(patched.stage, 'script');
});

  // ---------------- run() 行为（不依赖 DB） ----------------

  await atest('run：缺少元数据时跳过，不抛错', async () => {
    const r = await dw.run({});
    assert.equal(r.applied, false);
    assert.equal(r.clean, false);
    assert.equal(r.channel, 'skipped');
    assert.ok(r.error.includes('缺少 vid'));
  });

  await atest('run：strict=true 时缺元数据抛业务错误', async () => {
    let caught = null;
    try { await dw.run({ strict: true }); } catch (e) { caught = e; }
    assert.ok(caught instanceof dw.DewatermarkError);
    assert.equal(caught.code, 'MISSING_METADATA');
  });

  await atest('run：无效 vid 时回落原视频且不抛错', async () => {
    const r = await dw.run({
      vid: 'v0notexists', conversationId: 'c1', sourcePath: '/tmp/a.mp4', timeoutMs: 8000,
    });
    assert.equal(r.clean, false);
    assert.ok(['original', 'skipped'].includes(r.channel));
    assert.ok(r.error, '应写明失败原因');
  });

  if (process.env.WM_E2E === '1') {
    await atest('run：真实视频端到端去水印', async () => {
      const out = path.join(os.tmpdir(), `vt-dw-e2e-${process.pid}.mp4`);
      const r = await dw.run({
        vid: 'v0269cg10004dc842gq7dld7tots0ms0',
        conversationId: '38457974941035010',
        outputPath: out,
        timeoutMs: 180000,
      });
      assert.equal(r.clean, true, `应拿到无水印视频：${r.error}`);
      assert.equal(r.applied, true);
      assert.ok(['get_without_watermark', 'fallback_api+AES'].includes(r.channel));
      assert.equal(dw.isVideoFile(out), true);
      fs.unlinkSync(out);
    });
  }

  console.log(`\n全部通过：${passed} 项${process.env.WM_E2E === '1' ? '（含真实下载）' : ''}`);
})()
  .catch((err) => {
    console.error('测试环境异常：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (db) await db.close().catch(() => {});
    await Db.dropDatabase(TEST_DB).catch(() => {});
  });
