'use strict';

/**
 * 视频生成配额模块单测（node:assert，无第三方框架）。
 * 用法：node test-video-quota.js
 * 存储为一次性 PG 测试库，不触碰 dl_ 真实数据。
 */

const assert = require('node:assert/strict');
const { Db } = require('./db');
const {
  VideoQuotaService,
  classifyLoginMethod,
  isFastModel,
  periodKeys,
  resetAt,
} = require('./video-quota');

const TEST_DB = `qorafast_test_quota_${process.pid}`;
// 2026-12-07 是周一；以下均为 UTC 时间戳，对应 Asia/Shanghai 本地时间。
const T_MON = Date.UTC(2026, 11, 6, 16, 30, 0);   // 12-07 周一 00:30
const T_TUE = Date.UTC(2026, 11, 7, 10, 0, 0);    // 12-08 周二 18:00
const T_SUN = Date.UTC(2026, 11, 12, 15, 59, 0);  // 12-13 周日 23:59
const T_NEXT = Date.UTC(2026, 11, 13, 16, 30, 0); // 12-14 下周一 00:30

let db;
let quota;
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

(async () => {
  process.env.VIDEO_QUOTA_TIMEZONE = 'Asia/Shanghai';
  await Db.createDatabase(TEST_DB);
  db = new Db({ database: TEST_DB });
  quota = new VideoQuotaService({ db });

  console.log('视频生成配额模块测试');

  await test('登录方式映射：短信日 2 / 飞书周 1 / 未分类从严', () => {
    assert.deepEqual(
      [classifyLoginMethod('doubao_sms').period, classifyLoginMethod('doubao_sms').limit],
      ['day', 2],
    );
    for (const m of ['feishu_auto_doubao', 'feishu_qr']) {
      assert.deepEqual([classifyLoginMethod(m).period, classifyLoginMethod(m).limit], ['week', 1]);
    }
    for (const m of ['', 'unknown', 'doubao_qr', 'feishu_sms']) {
      const c = classifyLoginMethod(m);
      assert.equal(c.period, 'week');
      assert.equal(c.limit, 1);
      assert.equal(c.unclassified, true, `${m} 应标记为未分类`);
    }
  });

  await test('仅 seedance 2.0 Fast 受限，mini/std/2.5 不占额度', () => {
    assert.equal(isFastModel('seedance_v2.0'), true);
    assert.equal(isFastModel('seedance_v2.0_fast'), true);
    assert.equal(isFastModel('Seedance 2.0 Fast'), false); // 展示名不是任务 model
    for (const m of ['seedance_v2.0_mini', 'seedance_v2.0_std', 'seedance_v2.5', '']) {
      assert.equal(isFastModel(m), false, m);
    }
  });

  await test('自然日/自然周边界与下次重置时间', () => {
    const mon = periodKeys(T_MON);
    assert.equal(mon.dayKey, '2026-12-07');
    assert.equal(mon.weekKey, '2026-12-07');
    assert.equal(periodKeys(T_SUN).weekKey, '2026-12-07', '周日仍属同一周');
    assert.equal(periodKeys(T_NEXT).weekKey, '2026-12-14', '周一 00:00 进入新周');
    assert.equal(resetAt(T_MON, 'day') - T_MON, 24 * 3600 * 1000 - 30 * 60 * 1000);
    assert.equal(new Date(resetAt(T_MON, 'week')).toISOString(), new Date(T_NEXT - 30 * 60 * 1000).toISOString());
  });

  const sms = { accId: 'sms-1', name: '短信号A', loginMethod: 'doubao_sms' };

  await test('短信号：每天 2 条，第 3 条拦截；失败释放后可再次调度', async () => {
    const r1 = await quota.reserve(sms, 101, 'seedance_v2.0', T_MON);
    const r2 = await quota.reserve(sms, 102, 'seedance_v2.0', T_MON);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r2.used, 2);
    const r3 = await quota.reserve(sms, 103, 'seedance_v2.0', T_MON);
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, 'quota_exhausted');
    assert.equal(r3.used, 2);

    await quota.release(r1.id, 'paid_wall', T_MON + 1000);
    const r4 = await quota.reserve(sms, 103, 'seedance_v2.0', T_MON + 2000);
    assert.equal(r4.ok, true, '失败名额释放后应可重新调度');
    await quota.confirm(r2.id, { model: 'seedance_v2.0' }, T_MON + 3000);
    await quota.confirm(r4.id, { model: 'seedance_v2.0' }, T_MON + 4000);
    const st = await quota.describe(sms, T_MON + 5000);
    assert.equal(st.used, 2);
    assert.equal(st.paused, true);
    assert.equal(st.periodKey, '2026-12-07');
    assert.equal((await quota.describe(sms, T_NEXT)).paused, false, '次日应重置');
  });

  const fsAcc = { accId: 'fs-1', name: '飞书号A', loginMethod: 'feishu_auto_doubao' };

  await test('飞书授权号：每周 1 条，同周不同日仍拦截，下周重置', async () => {
    const r1 = await quota.reserve(fsAcc, 201, 'seedance_v2.0', T_MON);
    assert.equal(r1.ok, true);
    const r2 = await quota.reserve(fsAcc, 202, 'seedance_v2.0', T_TUE);
    assert.equal(r2.ok, false);
    assert.equal(r2.periodKey, '2026-12-07');
    const r3 = await quota.reserve(fsAcc, 203, 'seedance_v2.0', T_SUN);
    assert.equal(r3.ok, false, '周日仍在同一自然周');
    const r4 = await quota.reserve(fsAcc, 204, 'seedance_v2.0', T_NEXT);
    assert.equal(r4.ok, true, '下周一应重置');
  });

  await test('飞书扫码 feishu_qr 走同一周配额；同任务重复预留不重复扣', async () => {
    const qr = { accId: 'qr-1', name: '扫码号', loginMethod: 'feishu_qr' };
    const a = await quota.reserve(qr, 301, 'seedance_v2.0', T_MON);
    const again = await quota.reserve(qr, 301, 'seedance_v2.0', T_MON);
    assert.equal(a.ok, true);
    assert.equal(again.ok, true);
    assert.equal(again.reused, true);
    assert.equal(again.id, a.id);
    const b = await quota.reserve(qr, 302, 'seedance_v2.0', T_MON);
    assert.equal(b.ok, false, '飞书扫码与自动授权应共用同一档配额');
  });

  await test('登录方式变更后旧记录仍计入同一周，不能靠换类型多拿额度', async () => {
    const switched = { accId: 'switch-1', name: '换类型号', loginMethod: 'doubao_sms' };
    const r = await quota.reserve(switched, 401, 'seedance_v2.0', T_MON);
    assert.equal(r.ok, true);
    await quota.confirm(r.id, { model: 'seedance_v2.0' }, T_MON + 1000);
    const asFeishu = { ...switched, loginMethod: 'feishu_auto_doubao' };
    const st = await quota.describe(asFeishu, T_TUE);
    assert.equal(st.used, 1, '短信号本周已成功出片 1 条，改成飞书后仍占本周唯一额度');
    assert.equal(st.paused, true);
    assert.equal((await quota.reserve(asFeishu, 402, 'seedance_v2.0', T_TUE)).ok, false);
  });

  await test('只有成功出片才扣额度：预占不算 -1，失败释放后仍为 0', async () => {
    const acc = { accId: 'consume-1', name: '口径号', loginMethod: 'doubao_sms' };
    // 预占：占用名额但不消耗额度
    const r1 = await quota.reserve(acc, 1101, 'seedance_v2.0', T_MON);
    assert.equal(r1.ok, true);
    let st = await quota.describe(acc, T_MON + 1000);
    assert.equal(st.used, 0, '仅预占、尚未出片，不能算已用额度');
    assert.equal(st.inFlight, 1, '预占应体现在在途数');
    assert.equal(st.paused, false, '未出片前不能误判为满额暂停');
    // 失败：释放后既不消耗也不在途
    await quota.release(r1.id, 'render_failed', T_MON + 2000);
    st = await quota.describe(acc, T_MON + 3000);
    assert.equal(st.used, 0, '失败释放后额度不变');
    assert.equal(st.inFlight, 0);
    // 再次预占并成功：只有这一步才 -1
    const r2 = await quota.reserve(acc, 1102, 'seedance_v2.0', T_MON + 4000);
    await quota.confirm(r2.id, { model: 'seedance_v2.0', taskId: 1102 }, T_MON + 5000);
    st = await quota.describe(acc, T_MON + 6000);
    assert.equal(st.used, 1, '成功出片后额度才 -1');
    assert.equal(st.inFlight, 0);
    assert.equal(st.remaining, 1, '短信日 2 条，用掉 1 条剩 1 条');
    // 幂等：同一任务重复 confirm 不能扣两次
    await quota.confirm(null, {
      taskId: 1102, account: acc, model: 'seedance_v2.0',
      loginMethod: acc.loginMethod,
    }, T_MON + 7000);
    assert.equal((await quota.describe(acc, T_MON + 8000)).used, 1, '重复确认不能重复扣额度');
  });

  await test('崩溃残留的预留超时自动作废', async () => {
    const stale = { accId: 'stale-1', name: '残留号', loginMethod: 'doubao_sms' };
    const r = await quota.reserve(stale, 501, 'seedance_v2.0', T_MON);
    assert.equal(r.ok, true);
    assert.equal((await quota.reserve({ ...stale }, 502, 'seedance_v2.0', T_MON)).ok, true);
    assert.equal((await quota.reserve(stale, 503, 'seedance_v2.0', T_MON)).ok, false);
    await quota.releaseExpired(T_MON + 31 * 60 * 1000);
    assert.equal((await quota.reserve(stale, 503, 'seedance_v2.0', T_MON + 31 * 60 * 1000)).ok, true);
  });

  await test('非 Fast 模型完全绕过配额：不查库、不写台账', async () => {
    const before = (await quota.ledger({ limit: 200 })).length;
    const r = await quota.reserve(sms, 901, 'seedance_v2.0_mini', T_MON);
    assert.deepEqual({ ok: r.ok, id: r.id, bypass: r.bypass }, { ok: true, id: null, bypass: true });
    const after = (await quota.ledger({ limit: 200 })).length;
    assert.equal(after, before);
    const e = await quota.eligible([{ accId: 'bypass-1', loginMethod: 'doubao_sms' }], 'seedance_v2.5', T_MON);
    assert.equal(e.limited, false);
    assert.equal(e.eligible.length, 1);
  });

  await test('调度前筛选：只保留有剩余额度的账号', async () => {
    const available = { accId: 'ok-1', name: '有名额', loginMethod: 'doubao_sms' };
    const e = await quota.eligible([sms, fsAcc, available], 'seedance_v2.0', T_MON);
    assert.equal(e.limited, true);
    // fs-1 的上一条预留属于下一周，本周仍视为有名额；sms 当日已满。
    assert.deepEqual(e.eligible.map((a) => a.accId), ['fs-1', 'ok-1']);
    assert.deepEqual(e.paused.map((p) => p.accountId), ['sms-1']);
    assert.ok(e.paused.every((p) => p.remaining === 0 && p.resetAt > T_MON));
  });

  await test('预留已作废但生成成功：补记成功，不漏算额度', async () => {
    const late = { accId: 'late-1', name: '迟到成功号', loginMethod: 'doubao_sms' };
    const r = await quota.reserve(late, 801, 'seedance_v2.0', T_MON);
    await quota.release(r.id, 'expired', T_MON + 1000);
    const ok = await quota.confirm(r.id, {
      model: 'seedance_v2.0', taskId: 801, account: late,
      loginMethod: late.loginMethod, quotaClass: 'doubao_sms_daily',
    }, T_MON + 2000);
    assert.equal(ok, true);
    assert.equal((await quota.describe(late, T_MON + 3000)).used, 1);
  });

  await test('并发预占：同时抢最后一个名额只有一个成功', async () => {
    const racer = { accId: 'race-1', name: '并发号', loginMethod: 'feishu_auto_doubao' };
    const [a, b] = await Promise.all([
      quota.reserve(racer, 701, 'seedance_v2.0', T_MON),
      quota.reserve(racer, 702, 'seedance_v2.0', T_MON),
    ]);
    assert.equal([a.ok, b.ok].filter(Boolean).length, 1, '周 1 额度不能被并发任务同时占用');
  });

  await test('状态接口按档位汇总，并给出未分类标记', async () => {
    const data = await quota.status({
      accounts: [
        sms,
        fsAcc,
        { accId: 'ok-1', name: '有名额', loginMethod: 'doubao_sms' },
        { accId: 'u-1', name: '未知号', loginMethod: 'unknown' },
      ],
      now: T_MON,
    });
    const by = Object.fromEntries(data.summary.map((s) => [s.quotaClass, s]));
    assert.equal(by.doubao_sms_daily.accounts, 2);
    assert.equal(by.feishu_auth_weekly.accounts, 1);
    assert.equal(by.restricted_weekly.accounts, 1);
    assert.equal(data.accounts.find((a) => a.accountId === 'u-1').unclassified, true);
    assert.equal(data.timezone, 'Asia/Shanghai');
  });

  await test('豆包侧额度耗尽：封锁账号被排除，恢复时间到点自动放行', async () => {
    const acc = { accId: 'blocked-1', name: '额度耗尽号', loginMethod: 'feishu_auto_doubao' };
    const ok = { accId: 'ok-2', name: '正常号', loginMethod: 'doubao_sms' };
    const until = T_TUE + 3600000;
    await quota.blockDoubaoQuota(acc, { resetAt: until, reason: '近7天免费额度已用完' }, T_MON);

    const before = await quota.eligible([acc, ok], 'seedance_v2.0', T_MON);
    assert.deepEqual(before.eligible.map((a) => a.accId), ['ok-2']);
    assert.equal(before.paused.length, 1);
    assert.equal(before.details.find((d) => d.accountId === 'blocked-1').doubaoBlocked, true);

    // 恢复时间之前仍封锁
    const mid = await quota.eligible([acc, ok], 'seedance_v2.0', until - 1000);
    assert.deepEqual(mid.eligible.map((a) => a.accId), ['ok-2']);
    // 恢复时间之后自动放行（本地周配额仍为 1，未用过）
    const after = await quota.eligible([acc, ok], 'seedance_v2.0', until + 1000);
    assert.deepEqual(after.eligible.map((a) => a.accId), ['blocked-1', 'ok-2']);
  });

  await test('豆包侧封锁解析不到恢复时间时用保守 TTL 兜底', async () => {
    const acc = { accId: 'blocked-2', name: '无恢复时间', loginMethod: 'feishu_auto_doubao' };
    const now = T_MON;
    await quota.blockDoubaoQuota(acc, { resetAt: 0, reason: '额度已用完' }, now);
    const blocks = await quota.doubaoBlocks(now + 1);
    assert.ok(blocks['blocked-2'].blockedUntil > now);
    const released = await quota.doubaoBlocks(now + 25 * 3600000);
    assert.equal(released['blocked-2'], undefined);
  });

  await test('额度类封锁的恢复时间对齐次日 0 点（不采用豆包原文解析出的时间点）', async () => {
    const acc = { accId: 'midnight-1', name: '零点恢复号', loginMethod: 'doubao_sms' };
    // 北京时间 2026-12-06 23:20（= 15:20Z），次日 0 点应为 2026-12-07 00:00+08（= 2026-12-06T16:00Z）
    const now = Date.UTC(2026, 11, 6, 15, 20, 0);
    const parsed = Date.UTC(2026, 11, 7, 9, 33, 21); // 豆包原文解析出的次日 17:33
    await quota.blockDoubaoQuota(
      acc,
      { resetAt: parsed, alignToDailyReset: true, reason: '本月额度已用完' },
      now,
    );
    const st = await quota.describe(acc, now);
    assert.equal(st.doubaoBlocked, true);
    assert.equal(
      new Date(st.doubaoBlockedUntil).toISOString(),
      '2026-12-06T16:00:00.000Z',
      '恢复时间应为次日 0 点（Asia/Shanghai），而不是原文解析出的 17:33',
    );
    // 到次日 0 点即放行
    const after = await quota.eligible([acc], 'seedance_v2.0', Date.UTC(2026, 11, 6, 16, 0, 1));
    assert.deepEqual(after.eligible.map((a) => a.accId), ['midnight-1']);
  });

  console.log(`\n${process.exitCode ? '存在失败用例' : '全部通过'}：${passed} 项`);
})()
  .catch((err) => {
    console.error('测试环境异常：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db?.close().catch(() => {});
    await Db.dropDatabase(TEST_DB).catch(() => {});
  });
