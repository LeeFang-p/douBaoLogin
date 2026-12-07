/**
 * 本地生成豆包风控签名（X-Bogus）
 *
 * 用法:
 *   node sign_xbogus.js              # 输出一个 X-Bogus
 *   node sign_xbogus.js <url>        # 针对指定 url 计算
 *
 * 输出: 纯字符串（单行），失败时 stderr + 退出码非 0
 *
 * 说明:
 *   豆包 /creativity/canvas_workspace/tool/exec 强制要求风控签名。
 *   浏览器里前端用 a_bogus，但服务端同样接受 X-Bogus（实测等价），
 *   因此这里用官方 webmssdk 在 jsdom 里离线算出 X-Bogus，全程不启动浏览器。
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

function buildWindow() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://www.doubao.com/chat/',
    referrer: 'https://www.doubao.com/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    userAgent: UA,
  });
  const w = dom.window;

  // 补 webmssdk 依赖的浏览器环境（缺一项它就抛错或算出无效值）
  w.navigator.hardwareConcurrency = 8;
  w.navigator.deviceMemory = 8;
  w.navigator.languages = ['zh-CN', 'zh', 'en'];
  w.navigator.platform = 'Win32';
  w.navigator.vendor = 'Google Inc.';
  w.navigator.maxTouchPoints = 0;
  Object.defineProperty(w.navigator, 'webdriver', { get: () => false });
  Object.defineProperty(w, 'screen', {
    configurable: true,
    value: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
    },
  });
  w.innerWidth = 1920;
  w.innerHeight = 937;
  w.devicePixelRatio = 1;
  w.outerWidth = 1920;
  w.outerHeight = 1040;

  const sdk = fs.readFileSync(path.join(__dirname, 'webmssdk.es5.js'), 'utf-8');
  w.eval(sdk);
  return w;
}

function main() {
  const target = process.argv[2] || '';
  const w = buildWindow();
  const ac = w.byted_acrawler;
  if (!ac || typeof ac.frontierSign !== 'function') {
    throw new Error('webmssdk 未正确挂载 byted_acrawler.frontierSign');
  }

  const res = target ? ac.frontierSign({ url: target }) : ac.frontierSign({});
  const sig = res && (res['X-Bogus'] || res['x-bogus'] || res.xBogus);
  if (!sig) {
    throw new Error('签名结果不含 X-Bogus: ' + JSON.stringify(res));
  }
  process.stdout.write(String(sig));
}

try {
  main();
} catch (e) {
  process.stderr.write(String((e && e.stack) || e));
  process.exit(1);
}
