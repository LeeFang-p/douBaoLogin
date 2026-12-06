'use strict';

/**
 * 视频任务模块单测（node:assert，无第三方测试框架依赖）。
 * 用法：node test-video-tasks.js
 * 存储为同实例一次性 PG 测试库（跑完即删），不触碰 dl_ 真实数据。
 */

const assert = require('node:assert/strict');
const { Db } = require('./db');
const { VideoTaskStore, VideoTaskError, STAGES } = require('./video-tasks');

const TEST_DB = `qorafast_test_dl_${process.pid}`;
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

async function expectError(fn, code) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof VideoTaskError, '应为业务错误');
    if (code) assert.equal(err.code, code);
    return err;
  }
  throw new Error('预期抛错但没有抛');
}

(async () => {
  await Db.createDatabase(TEST_DB);
  db = new Db({ database: TEST_DB });
  store = new VideoTaskStore({ db });
  console.log('视频任务模块测试');

  await test('新建任务：默认排队、生成任务号、写首条日志与轨迹', async () => {
    const t = await store.create({
      title: '测试任务 A',
      prompt: '一只猫在跑',
      submitter: '测试员',
      model: 'seedance_v2.0',
      params: { ratio: '16:9', duration: 15, resolution: '1280x720' },
      materials: [{ type: 'image', name: 'a.png', url: 'http://x/a.png' }],
      estimatedSeconds: 600,
    });
    assert.equal(t.stage, 'queued');
    assert.equal(t.status, 'queued');
    assert.equal(t.progress, 5);
    assert.match(t.taskKey, /^VT-\d{8}-\d{4}$/);
    assert.equal(t.stageName, '排队');
    assert.equal(t.logs.length, 1);
    assert.equal(t.stageHistory[0].stage, 'queued');
    assert.equal(t.retryCount, 0);
    assert.equal(t.canRetry, false);
  });

  await test('新建任务：标题/提示词必填', async () => {
    await expectError(() => store.create({ prompt: 'x' }), 'TITLE_REQUIRED');
    await expectError(() => store.create({ title: 'x' }), 'PROMPT_REQUIRED');
  });

  await test('阶段推进：排队 → 脚本 → 分镜 → 生成，进度与状态同步', async () => {
    const t = await store.create({ title: '测试任务 B', prompt: '城市夜景' });
    let cur = await store.advance(t.id);
    assert.equal(cur.stage, 'script');
    assert.equal(cur.status, 'running');
    assert.ok(cur.startedAt > 0);
    cur = await store.advance(t.id);
    assert.equal(cur.stage, 'prepare');
    assert.equal(cur.progress, 30);
    cur = await store.advance(t.id);
    assert.equal(cur.stage, 'generating');
    assert.equal(cur.status, 'running');
    assert.equal(cur.stageOrder, 4);
    assert.equal(cur.stageTotal, 7);
  });

  await test('非法流转被拒绝（排队不能直接到完成）', async () => {
    const t = await store.create({ title: '测试任务 C', prompt: 'x' });
    await expectError(() => store.transition(t.id, 'done'), 'INVALID_TRANSITION');
    await expectError(() => store.transition(t.id, 'nope'), 'UNKNOWN_STAGE');
  });

  await test('进度更新：单调递增，回退报错', async () => {
    const t = await store.create({ title: '测试任务 D', prompt: 'x' });
    await store.advance(t.id); // script 15
    const up = await store.setProgress(t.id, 20, { note: '分镜完成' });
    assert.equal(up.progress, 20);
    await expectError(() => store.setProgress(t.id, 10), 'PROGRESS_REGRESSION');
  });

  await test('失败：记录原因与耗时，可重试', async () => {
    const t = await store.create({ title: '测试任务 E', prompt: 'x' });
    await store.advance(t.id);
    await store.advance(t.id);
    await store.advance(t.id); // generating
    const failed = await store.fail(t.id, '账号本周额度已用尽');
    assert.equal(failed.stage, 'failed');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, '账号本周额度已用尽');
    assert.ok(failed.finishedAt > 0);
    assert.equal(failed.canRetry, true);
    assert.ok(failed.actualSeconds >= 0);

    const retried = await store.retry(t.id);
    assert.equal(retried.stage, 'queued');
    assert.equal(retried.status, 'queued');
    assert.equal(retried.retryCount, 1);
    assert.equal(retried.error, '');
    assert.equal(retried.progress, 5);
  });

  await test('重试次数上限', async () => {
    const t = await store.create({ title: '测试任务 F', prompt: 'x', maxRetries: 1 });
    await store.fail(t.id, 'boom');
    await store.retry(t.id);
    await store.fail(t.id, 'boom again');
    await expectError(() => store.retry(t.id), 'RETRY_LIMIT');
  });

  await test('审核通过 → 完成，写入产物信息', async () => {
    const t = await store.create({ title: '测试任务 G', prompt: 'x' });
    for (const s of ['script', 'prepare', 'generating', 'post', 'review']) {
      await store.transition(t.id, s);
    }
    const done = await store.review(t.id, {
      approved: true,
      note: '画面无问题',
      output: {
        outputUrl: '/media/a.mp4',
        thumbnailUrl: '/media/a.jpg',
        resolution: '1280x720',
        durationSeconds: 15.1,
      },
    });
    assert.equal(done.stage, 'done');
    assert.equal(done.status, 'success');
    assert.equal(done.progress, 100);
    assert.equal(done.outputUrl, '/media/a.mp4');
    assert.equal(done.durationSeconds, 15.1);
    assert.equal(done.canRetry, false);
  });

  await test('审核驳回 → 回到视频生成', async () => {
    const t = await store.create({ title: '测试任务 H', prompt: 'x' });
    for (const s of ['script', 'prepare', 'generating', 'post', 'review']) await store.transition(t.id, s);
    const back = await store.review(t.id, { approved: false, note: '人物脸部崩坏' });
    assert.equal(back.stage, 'generating');
    assert.equal(back.status, 'running');
  });

  await test('取消任务：状态置为取消且不可再推进', async () => {
    const t = await store.create({ title: '测试任务 I', prompt: 'x' });
    await store.advance(t.id);
    const canceled = await store.cancel(t.id, '不需要了');
    assert.equal(canceled.status, 'canceled');
    await expectError(() => store.advance(t.id), 'TASK_CANCELED');
    await expectError(() => store.setProgress(t.id, 50), 'TASK_FINISHED');
  });

  await test('列表：按状态/阶段/关键词过滤，统计正确', async () => {
    const all = await store.list({ limit: 200 });
    assert.ok(all.total >= 9);
    const failed = await store.list({ status: 'failed' });
    assert.ok(failed.tasks.every((x) => x.status === 'failed'));
    const byStage = await store.list({ stage: 'queued' });
    assert.ok(byStage.tasks.every((x) => x.stage === 'queued'));
    const q = await store.list({ q: '城市夜景' });
    assert.ok(q.total >= 1);
    const stats = await db.videoTaskStats();
    assert.equal(stats.total, all.total);
    assert.ok(typeof stats.byStatus.running === 'number');
  });

  await test('按任务号查询与删除', async () => {
    const t = await store.create({ title: '测试任务 J', prompt: 'x' });
    const byKey = await store.get(t.taskKey);
    assert.equal(byKey.id, t.id);
    await store.remove(t.id);
    await expectError(() => store.get(t.id), 'TASK_NOT_FOUND');
  });

  await test('示例数据覆盖全部阶段', async () => {
    const result = await store.seed({ reset: true });
    assert.equal(result.seeded, 8);
    const { tasks } = await store.list({ limit: 200 });
    const stages = new Set(tasks.map((t) => t.stage));
    for (const stage of STAGES.map((s) => s.key)) {
      assert.ok(stages.has(stage), `示例数据缺少阶段：${stage}`);
    }
    const done = tasks.find((t) => t.stage === 'done');
    assert.ok(done.outputUrl, '完成态应有输出地址');
    assert.equal(done.status, 'success');
    const failed = tasks.find((t) => t.stage === 'failed');
    assert.ok(failed.error && failed.retryCount === 1);
  });

  await test('不重复播种', async () => {
    const again = await store.seed();
    assert.equal(again.skipped, true);
    assert.equal(again.seeded, 0);
  });

  await test('按需分页：首批只返回 limit 条并给出 hasMore / offset', async () => {
    const first = await store.list({ limit: 3, offset: 0 });
    assert.equal(first.tasks.length, 3);
    assert.equal(first.total, 8);
    assert.equal(first.limit, 3);
    assert.equal(first.offset, 0);
    assert.equal(first.hasMore, true);
    const second = await store.list({ limit: 3, offset: 3 });
    assert.equal(second.tasks.length, 3);
    assert.equal(second.offset, 3);
    assert.equal(second.hasMore, true);
    const third = await store.list({ limit: 3, offset: 6 });
    assert.equal(third.tasks.length, 2);
    assert.equal(third.hasMore, false);
    const ids = new Set([...first.tasks, ...second.tasks, ...third.tasks].map((t) => t.id));
    assert.equal(ids.size, 8, '分页不应重复或漏行');
  });

  await test('按需分页：单页上限与非法 offset 防御', async () => {
    const big = await store.list({ limit: 5000, offset: -10 });
    assert.equal(big.limit, 50, '单页必须被钳制到上限');
    assert.equal(big.offset, 0);
    assert.equal(big.hasMore, false);
  });

  await test('服务端筛选与分页叠加', async () => {
    const all = await store.list({ limit: 2 });
    const filtered = await store.list({ q: '城市夜景', limit: 2 });
    assert.ok(filtered.total > 0 && filtered.total < all.total);
    assert.ok(
      filtered.tasks.every((t) => /城市夜景/.test(`${t.title}${t.prompt}${t.taskKey}`)),
      '关键词筛选必须在服务端生效',
    );
    const success = await store.list({ status: 'success', limit: 2 });
    assert.ok(success.tasks.every((t) => t.status === 'success'));
  });

  await test('meta 返回轻量提交人列表与分页契约', async () => {
    const meta = await store.meta();
    assert.ok(Array.isArray(meta.submitters));
    assert.ok(meta.submitters.length > 0);
    assert.deepEqual(meta.pageSize, { default: 20, max: 50 });
  });

  console.log(`\n${process.exitCode ? '存在失败用例' : '全部通过'}：${passed} 项`);
})()
  .catch((err) => {
    console.error('测试环境异常：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.close().catch(() => {});
    await Db.dropDatabase(TEST_DB).catch(() => {});
  });
