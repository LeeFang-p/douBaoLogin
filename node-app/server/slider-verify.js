'use strict';

/**
 * 滑块验证辅助：用指定 cookie 打开豆包网页（有头浏览器），让用户手动过
 * shark_admin 的人机验证滑块。验证通过后导出浏览器最新 cookie（含验证票据）。
 *
 * 用法（必须从 PowerShell 通道跑，bash 沙箱会连杀 Chrome 子进程）：
 *   node slider-verify.js <cookieFile.json> [持续秒数=600]
 *
 * 流程：注入 cookie → 打开 doubao.com/chat → 用户在页面输入框随便发一条
 * 消息触发滑块并拖过 → 脚本每 30s 导出最新 cookie 到 *_dump.json。
 */

const path = require('node:path');
const fs = require('node:fs');
const { getSharedTransport } = require('./browser-transport');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const cookieFile = process.argv[2];
  const totalSec = Number(process.argv[3] || 600);
  if (!cookieFile) throw new Error('用法: node slider-verify.js <cookieFile.json> [秒数]');

  const jar = JSON.parse(fs.readFileSync(cookieFile, 'utf8'));
  const cookieMap = {};
  for (const [k, v] of Object.entries(jar)) {
    cookieMap[k] = typeof v === 'string' ? v : String(v?.value ?? v);
  }
  console.log(`[信息] 注入 ${Object.keys(cookieMap).length} 个 cookie（sessionid=${cookieMap.sessionid ? 'yes' : 'NO'}）`);

  const profileDir = path.join(PROJECT_ROOT, '.doubao-profile-slider-verify');
  // 不删旧 profile（批量删除会被环境安全策略拦截）；直接复用，cookie 由注入覆盖

  const transport = getSharedTransport({ profileDir });
  await transport.setCookiesForDomain(cookieMap, '.doubao.com');
  console.log('[步骤] 打开豆包聊天页…');
  await transport.navigateAny('https://www.doubao.com/chat/', 8000);

  const dumpFile = cookieFile.replace(/\.json$/, '') + '_slider_dump.json';
  console.log('=====================================================');
  console.log('👉 浏览器已打开豆包聊天页。请在页面输入框随便发一条消息');
  console.log('   （例如：画一朵红色的玫瑰花），弹出滑块后手动拖过。');
  console.log(`👉 通过后告诉我；期间每 30s 自动导出 cookie 到 ${path.basename(dumpFile)}`);
  console.log('=====================================================');

  const deadline = Date.now() + totalSec * 1000;
  let lastUrl = '';
  while (Date.now() < deadline) {
    await sleep(30_000);
    transport.touch();
    try {
      const url = (await transport.evalJs('location.href')) || '';
      const hasVerify = /verify|captcha|captchaweb/i.test(url);
      if (url !== lastUrl) {
        console.log(`[页面] ${url}${hasVerify ? '  ← 检测到验证页' : ''}`);
        lastUrl = url;
      }
      // 导出最新 cookie（含 HttpOnly 与验证票据）
      const dump = await transport.cookies();
      fs.writeFileSync(dumpFile, JSON.stringify(dump, null, 2));
      console.log(`[导出] ${Object.keys(dump).length} 个 doubao cookie → ${path.basename(dumpFile)}`);
    } catch (e) {
      console.log('[警告] 轮询失败：', e.message);
    }
  }
  console.log('[结束] 时限到，浏览器保持打开由空闲超时回收。');
  process.exit(0);
}

main().catch((e) => { console.error('[错误]', e.message); process.exit(1); });
