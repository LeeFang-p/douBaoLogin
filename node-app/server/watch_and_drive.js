'use strict';
/**
 * 接码平台守望者：轮询平台健康，恢复后自动跑全链路。
 * 用法：node watch_and_drive.js [手机号]
 */
const { execFile } = require('node:child_process');
const SMS_URL = 'http://sms.szfangmm.com:3000/api/smslist?token=F3gbB3yvUMVyJ32TEYcmJi';
const PHONE = process.argv[2] || '13770814746';
const PROXY = 'http://127.0.0.1:7897';

const curl = (args) => new Promise((resolve) => {
  execFile('curl', args, { timeout: 20000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const started = Date.now();
  let okCount = 0;
  for (let i = 1; i <= 90; i += 1) {
    const body = await curl(['-s', '-m', '10', '-x', PROXY, SMS_URL]);
    const up = body.includes('飞书') || body.includes('content');
    const mins = Math.round((Date.now() - started) / 60000);
    if (up) {
      okCount += 1;
      console.log(`[${mins}min] 平台恢复！连续 ${okCount}/2`);
      if (okCount >= 2) break;
    } else {
      okCount = 0;
      if (i % 5 === 1) console.log(`[${mins}min] 平台未恢复（第 ${i} 次探测）`);
    }
    await sleep(30000);
  }
  if (okCount < 2) {
    console.log('等待 45 分钟平台仍未稳定恢复，退出。');
    process.exit(1);
  }

  console.log('平台已稳定，等 90 秒让飞书风控冷却…');
  await sleep(90000);

  for (let round = 1; round <= 3; round += 1) {
    console.log(`\n=== 驱动第 ${round} 次 ===`);
    const out = await new Promise((resolve) => {
      execFile('node', ['drive_full_flow.js', PHONE], { timeout: 9 * 60 * 1000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ out: String(stdout || '') + (stderr ? `\n[stderr] ${stderr}` : ''), err: err ? err.message : '' });
      });
    });
    console.log(out.out);
    if (out.out.includes('[全链路成功]')) {
      console.log('守望者完成：全链路成功。');
      process.exit(0);
    }
    if (out.out.includes('4233') || out.out.includes('风控')) {
      console.log('仍在风控中，等 10 分钟后重试…');
      await sleep(10 * 60 * 1000);
    } else {
      await sleep(60000);
    }
  }
  console.log('3 次驱动均失败，退出。');
  process.exit(1);
})().catch((e) => {
  console.error('守望者异常：', e.message);
  process.exit(2);
});
