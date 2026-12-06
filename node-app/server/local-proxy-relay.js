'use strict';

/**
 * 本地 HTTP/CONNECT 代理中继（默认监听 127.0.0.1:3010）。
 *
 * 背景：在 Happ TUN 开启且已配置 node.exe 直连的场景下，node.exe 能直接连通国内易代理节点，
 * 而 python.exe 子进程（如 venv 指向多层解释器）可能仍被 TUN 拦截导致超时/430。
 *
 * 机制：
 *   - python CLI 将代理设为 http://<upstreamHost>_<upstreamPort>:relay@127.0.0.1:3010
 *   - 请求走本机回环 127.0.0.1:3010（不经 TUN），由 node.exe 转发到上游易代理 <upstreamHost>:<upstreamPort>
 *   - 也支持 upstreamHost='direct'，直接由 node.exe 直连目标服务器。
 */

const http = require('node:http');
const net = require('node:net');

function parseUpstreamFromAuth(header) {
  if (!header || !header.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const [user] = decoded.split(':');
    if (!user) return null;
    if (user === 'direct') return { direct: true };
    const m = user.match(/^(\d{1,3}(?:\.\d{1,3}){3})[_:](\d{1,5})$/);
    if (!m) return null;
    return { direct: false, host: m[1], port: Number(m[2]) };
  } catch {
    return null;
  }
}

function buildRelayUrl(upstreamProxyUrl, relayPort = 3010) {
  const raw = String(upstreamProxyUrl || '').trim();
  if (!raw || raw === 'direct') return `http://direct:relay@127.0.0.1:${relayPort}`;
  try {
    const u = new URL(raw.includes('://') ? raw : `http://${raw}`);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `http://${u.hostname}_${port}:relay@127.0.0.1:${relayPort}`;
  } catch {
    return raw;
  }
}

function startLocalProxyRelay({ port = 3010, logger = () => {}, defaultUpstreamProvider = null } = {}) {
  let cachedDefault = { up: null, at: 0 };
  const resolveDefault = async () => {
    if (!defaultUpstreamProvider) return null;
    if (cachedDefault.up && Date.now() - cachedDefault.at < 25_000) return cachedDefault.up;
    try {
      const raw = String((await defaultUpstreamProvider()) || '').trim();
      if (!raw) return null;
      const u = new URL(raw.includes('://') ? raw : `http://${raw}`);
      const up = { direct: false, host: u.hostname, port: Number(u.port || 80) };
      cachedDefault = { up, at: Date.now() };
      return up;
    } catch {
      return null;
    }
  };

  const server = http.createServer(async (req, res) => {
    let up = parseUpstreamFromAuth(req.headers['proxy-authorization']);
    if (!up) up = await resolveDefault();
    if (!up) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('No upstream proxy available');
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    if (up.direct) {
      let target;
      try { target = new URL(req.url); } catch {
        res.writeHead(400); res.end('Bad URL'); return;
      }
      const upstreamReq = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: req.method,
        headers,
      }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      upstreamReq.on('error', (e) => {
        if (!res.headersSent) res.writeHead(502);
        res.end(`Relay error: ${e.message}`);
      });
      req.pipe(upstreamReq);
      return;
    }

    const upstreamReq = http.request({
      host: up.host,
      port: up.port,
      path: req.url,
      method: req.method,
      headers,
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstreamReq.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(`Relay upstream error: ${e.message}`);
    });
    req.pipe(upstreamReq);
  });

  server.on('connect', async (req, clientSocket, head) => {
    let up = parseUpstreamFromAuth(req.headers['proxy-authorization']);
    if (!up) up = await resolveDefault();
    if (!up) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    if (up.direct) {
      const [host, portStr] = String(req.url || '').split(':');
      const portNum = Number(portStr) || 443;
      const targetSock = net.connect(portNum, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) targetSock.write(head);
        targetSock.pipe(clientSocket);
        clientSocket.pipe(targetSock);
      });
      targetSock.setTimeout(30_000);
      targetSock.on('error', () => {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
        clientSocket.destroy();
      });
      clientSocket.on('error', () => targetSock.destroy());
      return;
    }

    // 经上游易代理建立 CONNECT 隧道
    const upSock = net.connect(up.port, up.host, () => {
      upSock.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
    });
    upSock.setTimeout(30_000);
    let headerBuf = Buffer.alloc(0);
    let established = false;

    const onUpData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      upSock.removeListener('data', onUpData);
      const statusLine = headerBuf.slice(0, headerBuf.indexOf('\r\n')).toString('utf8');
      const rest = headerBuf.slice(idx + 4);
      if (/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        established = true;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) clientSocket.write(rest);
        if (head && head.length) upSock.write(head);
        clientSocket.pipe(upSock);
        upSock.pipe(clientSocket);
      } else {
        clientSocket.write(headerBuf.slice(0, idx + 4));
        clientSocket.destroy();
        upSock.destroy();
      }
    };
    upSock.on('data', onUpData);
    upSock.on('error', () => {
      if (!established) {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
      }
      clientSocket.destroy();
    });
    upSock.on('timeout', () => {
      upSock.destroy();
      clientSocket.destroy();
    });
    clientSocket.on('error', () => upSock.destroy());
  });

  server.on('error', (e) => {
    logger(`[proxy-relay] 监听 127.0.0.1:${port} 失败：${e.message}`);
  });

  server.listen(port, '127.0.0.1', () => {
    logger(`[proxy-relay] 已启动本地中继 http://127.0.0.1:${port}`);
  });

  return server;
}

module.exports = { startLocalProxyRelay, buildRelayUrl };
