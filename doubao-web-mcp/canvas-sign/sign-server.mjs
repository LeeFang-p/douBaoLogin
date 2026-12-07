/**
 * sign-server.mjs —— 豆包签名 HTTP 微服务（常驻，供 Python/其他进程按需调用）
 *
 * 为什么常驻：canvas_video_cli.py 原来每次签名 spawn 一个 node 子进程重建 jsdom
 * （1~2s/次）；常驻沙箱后单次签名 ~1ms。服务挂掉也不影响链路——
 * 调用方（canvas_video_cli.py）会自动回退到 sign_xbogus.js 一次性子进程模式。
 *
 * 接口：
 *   POST /sign   body {"url"?: string, "ua"?: string}   → {"X-Bogus": "..."}
 *   GET  /health                                        → {"ok":true,"pool":N}
 *
 * 启动：node sign-server.mjs      （端口 env DOUBAO_SIGN_PORT，默认 3009，仅绑 127.0.0.1）
 */
import http from 'node:http';
import { sign, poolSize, closeAll, DEFAULT_UA } from './doubao-signer.mjs';

const PORT = Number(process.env.DOUBAO_SIGN_PORT) || 3009;
const HOST = '127.0.0.1';

const server = http.createServer((req, res) => {
  const done = (code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  };
  if (req.method === 'GET' && req.url.startsWith('/health')) {
    return done(200, { ok: true, pool: poolSize(), sdk: 'webmssdk.es5.js' });
  }
  if (req.method === 'POST' && req.url.startsWith('/sign')) {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 65536) chunks.push(c); });
    req.on('end', () => {
      let url = '';
      let ua = DEFAULT_UA;
      let profile = null;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        if (body && typeof body.url === 'string') url = body.url;
        if (body && typeof body.ua === 'string' && body.ua) ua = body.ua;
        if (body && body.profile && typeof body.profile === 'object') profile = body.profile;
      } catch { /* 空/坏 body 按无参签名处理（服务端不绑定参数） */ }
      try {
        const sig = sign({ url, ua, profile });
        done(200, { 'X-Bogus': sig });
      } catch (e) {
        done(500, { error: String((e && e.message) || e) });
      }
    });
    return;
  }
  done(404, { error: 'not found（POST /sign 或 GET /health）' });
});

server.listen(PORT, HOST, () => {
  console.log(`[doubao-sign] 签名服务已启动 http://${HOST}:${PORT}（SDK=webmssdk.es5.js，池上限=${process.env.DOUBAO_SIGN_POOL || 4}）`);
});

process.on('SIGINT', () => { closeAll(); process.exit(0); });
process.on('SIGTERM', () => { closeAll(); process.exit(0); });
