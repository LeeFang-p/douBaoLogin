'use strict';

/**
 * 写入视频任务示例数据（覆盖全部阶段，便于验收列表与阶段展示）。
 *
 * 用法：
 *   node seed-video-tasks.js           # 表为空时写入
 *   node seed-video-tasks.js --reset   # 清空后重建
 */

const { Db } = require('./db');
const { VideoTaskStore } = require('./video-tasks');

const reset = process.argv.includes('--reset');
const db = new Db();
const store = new VideoTaskStore({ db, logger: (line) => console.log(line) });

(async () => {
  const result = await store.seed({ reset });
  if (result.skipped) {
    console.log('已有任务数据，跳过（如需重建请加 --reset）');
  } else {
    console.log(`已写入 ${result.seeded} 条示例任务`);
  }
  const { tasks } = await store.list({ limit: 50 });
  console.log(`当前共 ${(await db.videoTaskStats()).total} 条任务：`);
  for (const t of tasks) {
    console.log(`  ${t.taskKey}  ${t.stageName.padEnd(6, ' ')}  ${String(t.progress).padStart(3)}%  ${t.title}`);
  }
})()
  .catch((err) => {
    console.error('种子写入失败：', err.message);
    process.exitCode = 1;
  })
  .finally(() => db.close());
