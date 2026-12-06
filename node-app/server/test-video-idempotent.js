// 幂等创建回归测试：同一提示词 + 模型 + 参数只保留一条任务，重复提交累加 retryCount。
// 不启动生成链路（不调 autoDrive），不会消耗豆包额度。
'use strict';
const { Db } = require('./db');
const { VideoTaskStore } = require('./video-tasks');

const db = new Db();
const store = new VideoTaskStore({ db, logger: (l) => console.log('  ' + l) });

const TAG = `__IDEMPOTENT_TEST_${Date.now()}__`;
const base = { title: '幂等测试', submitter: 'selftest', prompt: TAG, model: 'seedance_v2.0', params: { ratio: '16:9', duration: 15 } };

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`✓ ${name}`); }
  else { fail += 1; console.log(`✗ ${name} ${extra}`); }
};

(async () => {
  let first;
  try {
    // 1) 首次创建
    first = await store.create(base);
    check('首次创建未合并', !first.merged && first.status === 'queued', JSON.stringify({ merged: first.merged, status: first.status }));

    // 2) 同参数再提交 → 进行中，直接复用
    const second = await store.create(base);
    check('进行中重复提交 → 合并为同一任务', second.merged === true && second.id === first.id, JSON.stringify({ merged: second.merged, id: second.id, first: first.id }));
    check('合并原因 = in-flight', second.mergeReason === 'in-flight', String(second.mergeReason));

    // 3) 标记失败后再提交 → 复用并累加重试次数
    await db.updateVideoTask(first.id, { stage: 'failed', status: 'failed', error: '测试失败' });
    const third = await store.create(base);
    check('失败后重复提交 → 复用同一任务', third.merged === true && third.id === first.id, JSON.stringify({ merged: third.merged, id: third.id }));
    check('累加为第 1 次重试', third.retryCount === 1, String(third.retryCount));
    check('合并原因 = retried', third.mergeReason === 'retried', String(third.mergeReason));
    check('重试后回到排队', third.status === 'queued', third.status);

    // 4) 参数不同（时长 10s）→ 视为另一个任务，允许新建
    const other = await store.create({ ...base, params: { ratio: '16:9', duration: 10 } });
    check('参数不同 → 新建独立任务', !other.merged && other.id !== first.id, JSON.stringify({ merged: other.merged, id: other.id }));
    await db.deleteVideoTask(other.id);

    // 5) allowDuplicate 强制新建
    const dup = await store.create({ ...base, allowDuplicate: true });
    check('allowDuplicate=true → 强制新建', !dup.merged && dup.id !== first.id, JSON.stringify({ merged: dup.merged, id: dup.id }));
    await db.deleteVideoTask(dup.id);

    // 6) 已达重试上限 → 合并但不重试
    await db.updateVideoTask(first.id, { stage: 'failed', status: 'failed', retryCount: 3, maxRetries: 3, error: '测试失败' });
    const capped = await store.create(base);
    check('达重试上限 → 合并且不再重试', capped.merged === true && capped.mergeReason === 'retry-limit', JSON.stringify({ merged: capped.merged, reason: capped.mergeReason }));
    check('重试次数保持 3', capped.retryCount === 3, String(capped.retryCount));
  } catch (e) {
    fail += 1;
    console.log('✗ 异常: ' + e.message + '\n' + (e.stack || '').split('\n').slice(1, 4).join('\n'));
  } finally {
    if (first && first.id) { try { await db.deleteVideoTask(first.id); } catch { /* ignore */ } }
    console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
    process.exit(fail ? 1 : 0);
  }
})();
