'use strict';

/**
 * 独立版本控制中心（Release Server）：
 *   - 零外部 npm 依赖，仅使用 Node.js 内置模块，可单独部署在任意一台机器上；
 *   - 不接收视频任务、不绑定账号、不运行浏览器/Python；
 *   - 托管版本元数据（版本号 / Commit / 代码指纹 / 雨云 OSS 下载直链 / SHA256 / 灰度节点 / 强制更新标记）；
 *   - 内置滚动升级并发配额（rollingMaxConcurrent），避免所有云机同一秒重启断服；
 *   - 若配置了雨云 OSS AK/SK，每次云机拉取时自动动态签发新鲜 15 分钟预签名直链，彻底避免 7 天链接过期！
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const BASE_DIR = __dirname;
const DATA_DIR = path.join(BASE_DIR, 'data');
const STATE_FILE = path.join(DATA_DIR, 'releases.json');
const CONFIG_FILE = path.join(BASE_DIR, 'config.json');
const PUBLIC_HTML = path.join(BASE_DIR, 'public', 'index.html');

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (e) {
      console.error('[release-server] 读取 config.json 失败：', e.message);
    }
  } else {
    // 首次启动自动生成安全随机 Token 的 config.json，开箱即用
    const autoCfg = {
      port: Number(process.env.RELEASE_PORT) || 3780,
      host: process.env.RELEASE_HOST || '0.0.0.0',
      apiToken: process.env.RELEASE_API_TOKEN || crypto.randomBytes(20).toString('hex'),
      adminToken: process.env.RELEASE_ADMIN_TOKEN || crypto.randomBytes(20).toString('hex'),
      rollingMaxConcurrent: Number(process.env.ROLLING_MAX_CONCURRENT) || 2,
      oss: {
        endpoint: process.env.OSS_ENDPOINT || 'https://cn-nb2.rains3.com',
        region: process.env.OSS_REGION || 'cn-nb2',
        bucket: process.env.OSS_BUCKET || 'qora1',
        accessKey: process.env.OSS_ACCESS_KEY || '',
        secretKey: process.env.OSS_SECRET_KEY || '',
      },
    };
    try {
      fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(autoCfg, null, 2)}\n`, 'utf8');
      console.log(`[release-server] 已首次自动生成配置文件：${CONFIG_FILE}`);
    } catch { /* ignore */ }
    fileCfg = autoCfg;
  }
  return {
    port: Number(process.env.RELEASE_PORT || fileCfg.port || 3780),
    host: String(process.env.RELEASE_HOST || fileCfg.host || '0.0.0.0'),
    apiToken: String(process.env.RELEASE_API_TOKEN || fileCfg.apiToken || '').trim(),
    adminToken: String(process.env.RELEASE_ADMIN_TOKEN || fileCfg.adminToken || '').trim(),
    rollingMaxConcurrent: Math.max(1, Math.min(20, Number(process.env.ROLLING_MAX_CONCURRENT || fileCfg.rollingMaxConcurrent || 2))),
    oss: {
      endpoint: String(process.env.OSS_ENDPOINT || fileCfg.oss?.endpoint || 'https://cn-nb2.rains3.com').replace(/\/+$/, ''),
      region: String(process.env.OSS_REGION || fileCfg.oss?.region || 'cn-nb2'),
      bucket: String(process.env.OSS_BUCKET || fileCfg.oss?.bucket || 'qora1'),
      accessKey: String(process.env.OSS_ACCESS_KEY || fileCfg.oss?.accessKey || '').trim(),
      secretKey: String(process.env.OSS_SECRET_KEY || fileCfg.oss?.secretKey || '').trim(),
    },
  };
}

const config = loadConfig();

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return {
      activeVersion: String(raw.activeVersion || ''),
      rollingMaxConcurrent: Math.max(1, Number(raw.rollingMaxConcurrent || config.rollingMaxConcurrent || 2)),
      releases: Array.isArray(raw.releases) ? raw.releases : [],
      nodes: raw.nodes && typeof raw.nodes === 'object' ? raw.nodes : {},
    };
  } catch {
    return {
      activeVersion: '',
      rollingMaxConcurrent: config.rollingMaxConcurrent || 2,
      releases: [],
      nodes: {},
    };
  }
}

const state = loadState();

function saveState() {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

// ---------------- 雨云 OSS SigV4 预签名 GET（可选动态续签） ----------------

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function presignOssGet(ossKey, expiresSec = 900) {
  const { endpoint, region, bucket, accessKey, secretKey } = config.oss;
  if (!ossKey || !accessKey || !secretKey || !bucket || !endpoint) return '';
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const host = new URL(endpoint).host;
  const cleanKey = String(ossKey).replace(/^\/+/, '');
  const canonicalUri = `/${bucket}/${cleanKey.split('/').map(encodeRfc3986).join('/')}`;
  const queryParams = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(Math.min(604800, Math.max(60, Number(expiresSec) || 900)))],
    ['X-Amz-SignedHeaders', 'host'],
  ].sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  return `${endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function resolveDownloadUrl(rel) {
  if (!rel) return '';
  if (rel.ossKey && config.oss.accessKey && config.oss.secretKey) {
    const fresh = presignOssGet(rel.ossKey, 1800);
    if (fresh) return fresh;
  }
  return String(rel.downloadUrl || '');
}

// ---------------- HTTP 辅助 ----------------

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error(`JSON 解析失败：${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

function extractToken(req, urlObj) {
  const hdr = String(req.headers['x-release-token'] || req.headers['x-admin-token'] || '').trim();
  if (hdr) return hdr;
  const auth = String(req.headers.authorization || '').trim();
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return String(urlObj.searchParams.get('token') || '').trim();
}

function safeEqual(a, b) {
  const sa = Buffer.from(String(a || ''), 'utf8');
  const sb = Buffer.from(String(b || ''), 'utf8');
  if (!sa.length || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(sa, sb);
}

function isAdminAuthed(req, urlObj) {
  if (!config.adminToken) return true;
  return safeEqual(extractToken(req, urlObj), config.adminToken);
}

function isAgentAuthed(req, urlObj) {
  if (!config.apiToken) return true;
  const t = extractToken(req, urlObj);
  return safeEqual(t, config.apiToken) || (config.adminToken && safeEqual(t, config.adminToken));
}

function getUpdatingNodes(now = Date.now()) {
  const activeStates = new Set(['downloading', 'draining', 'deploying', 'verifying']);
  const out = [];
  for (const n of Object.values(state.nodes)) {
    if (!n || !n.nodeId) continue;
    // 超过 25 分钟无上报视为升级状态过期，避免僵尸锁卡死滚动升级
    if (activeStates.has(n.state) && (now - Number(n.reportedAt || 0)) < 25 * 60_000) {
      out.push(n.nodeId);
    }
  }
  return out;
}

// ---------------- 路由 ----------------

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  try {
    // 1. 健康检查
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'doubao-release-server',
        activeVersion: state.activeVersion,
        releaseCount: state.releases.length,
        nodeCount: Object.keys(state.nodes).length,
        uptimeSec: Math.round(process.uptime()),
      });
    }

    // 2. 独立管理面板页面
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(PUBLIC_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 3. 云工作机拉取最新版本信息（支持灰度白名单与滚动并发配额）
    if (method === 'GET' && pathname === '/api/releases/latest') {
      if (!isAgentAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '未授权的更新器令牌' });
      const nodeId = String(urlObj.searchParams.get('nodeId') || '').trim();
      const nodeName = String(urlObj.searchParams.get('nodeName') || '').trim();
      const rel = state.releases.find((r) => r.version === state.activeVersion) || null;
      const now = Date.now();
      const updatingNodes = getUpdatingNodes(now);
      const maxRolling = Math.max(1, Number(state.rollingMaxConcurrent || config.rollingMaxConcurrent || 2));
      let eligible = Boolean(rel);
      if (rel && Array.isArray(rel.targetNodes) && rel.targetNodes.length > 0) {
        eligible = rel.targetNodes.some((t) => t === nodeId || t === nodeName);
      }
      const alreadyUpdating = Boolean(nodeId && updatingNodes.includes(nodeId));
      const rollingAllowed = Boolean(rel && (rel.forceImmediate || alreadyUpdating || updatingNodes.length < maxRolling));
      return sendJson(res, 200, {
        ok: true,
        serverTime: now,
        eligible,
        rollingAllowed,
        rollingMaxConcurrent: maxRolling,
        updatingNodes,
        latest: rel
          ? {
              version: rel.version,
              commit: rel.commit || '',
              codeHash: rel.codeHash || '',
              notes: rel.notes || '',
              ossKey: rel.ossKey || '',
              downloadUrl: resolveDownloadUrl(rel),
              sha256: rel.sha256 || '',
              sizeBytes: Number(rel.sizeBytes || 0),
              deps: rel.deps || {},
              forceImmediate: Boolean(rel.forceImmediate),
              targetNodes: Array.isArray(rel.targetNodes) ? rel.targetNodes : [],
              publishedAt: Number(rel.publishedAt || 0),
            }
          : null,
      });
    }

    // 4. 云工作机上报当前版本、环境自检与升级进度
    if (method === 'POST' && pathname === '/api/releases/report') {
      if (!isAgentAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '未授权的更新器令牌' });
      const body = await readJsonBody(req);
      const nodeId = String(body.nodeId || '').trim();
      if (!nodeId) return sendJson(res, 400, { ok: false, error: '缺少 nodeId' });
      const prev = state.nodes[nodeId] || {};
      state.nodes[nodeId] = {
        ...prev,
        nodeId,
        nodeName: String(body.nodeName || prev.nodeName || nodeId),
        currentVersion: String(body.currentVersion || prev.currentVersion || ''),
        codeHash: String(body.codeHash || prev.codeHash || ''),
        commit: String(body.commit || prev.commit || ''),
        targetVersion: String(body.targetVersion || ''),
        state: String(body.state || 'idle'),
        message: String(body.message || ''),
        envOk: body.envOk !== undefined ? Boolean(body.envOk) : prev.envOk,
        envDetail: body.envDetail !== undefined ? String(body.envDetail) : (prev.envDetail || ''),
        uptimeSec: Number(body.uptimeSec || 0),
        reportedAt: Date.now(),
      };
      saveState();
      return sendJson(res, 200, { ok: true });
    }

    // 5. 管理员：查看所有版本与节点状态
    if (method === 'GET' && pathname === '/api/releases') {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const now = Date.now();
      const nodes = Object.values(state.nodes)
        .map((n) => ({
          ...n,
          ageSec: Math.max(0, Math.round((now - Number(n.reportedAt || 0)) / 1000)),
          online: (now - Number(n.reportedAt || 0)) < 180_000,
        }))
        .sort((a, b) => String(a.nodeName).localeCompare(String(b.nodeName)));
      return sendJson(res, 200, {
        ok: true,
        activeVersion: state.activeVersion,
        rollingMaxConcurrent: state.rollingMaxConcurrent,
        ossAutoSign: Boolean(config.oss.accessKey && config.oss.secretKey),
        releases: state.releases.slice().sort((a, b) => Number(b.publishedAt || 0) - Number(a.publishedAt || 0)),
        nodes,
      });
    }

    // 6. 管理员：发布新版本（通常由 tools/publish-release.mjs 上传雨云 OSS 后调用）
    if (method === 'POST' && pathname === '/api/releases/publish') {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const body = await readJsonBody(req);
      const version = String(body.version || '').trim();
      const sha256 = String(body.sha256 || '').trim().toLowerCase();
      const ossKey = String(body.ossKey || '').trim();
      const downloadUrl = String(body.downloadUrl || '').trim();
      if (!version) return sendJson(res, 400, { ok: false, error: '缺少版本号 version' });
      if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) return sendJson(res, 400, { ok: false, error: '缺少合法 64 位 SHA256 校验码' });
      if (!ossKey && !downloadUrl) return sendJson(res, 400, { ok: false, error: 'ossKey 与 downloadUrl 至少提供一个' });

      const targetNodes = Array.isArray(body.targetNodes)
        ? body.targetNodes.map((x) => String(x || '').trim()).filter(Boolean)
        : [];
      const record = {
        version,
        commit: String(body.commit || '').trim(),
        codeHash: String(body.codeHash || '').trim(),
        notes: String(body.notes || '').trim(),
        ossKey,
        downloadUrl,
        sha256,
        sizeBytes: Number(body.sizeBytes || 0),
        deps: body.deps && typeof body.deps === 'object' ? body.deps : {},
        forceImmediate: Boolean(body.forceImmediate),
        targetNodes,
        publishedAt: Date.now(),
      };
      const idx = state.releases.findIndex((r) => r.version === version);
      if (idx >= 0) state.releases[idx] = record;
      else state.releases.unshift(record);
      if (body.activate !== false) {
        state.activeVersion = version;
      }
      saveState();
      console.log(`[release-server] 已发布版本 ${version}（commit=${record.commit || '-'}, hash=${record.codeHash || '-'}, activate=${body.activate !== false}）`);
      return sendJson(res, 200, { ok: true, activeVersion: state.activeVersion, release: record });
    }

    // 7. 管理员：切换生效版本（一键回滚 / 灰度转全量 / 调整强制更新与滚动并发数）
    if (method === 'POST' && pathname === '/api/releases/activate') {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const body = await readJsonBody(req);
      if (body.rollingMaxConcurrent !== undefined) {
        state.rollingMaxConcurrent = Math.max(1, Math.min(20, Math.round(Number(body.rollingMaxConcurrent) || 2)));
      }
      if (body.version) {
        const target = state.releases.find((r) => r.version === String(body.version).trim());
        if (!target) return sendJson(res, 404, { ok: false, error: `版本不存在：${body.version}` });
        if (typeof body.forceImmediate === 'boolean') target.forceImmediate = body.forceImmediate;
        if (Array.isArray(body.targetNodes)) {
          target.targetNodes = body.targetNodes.map((x) => String(x || '').trim()).filter(Boolean);
        }
        state.activeVersion = target.version;
      }
      saveState();
      return sendJson(res, 200, {
        ok: true,
        activeVersion: state.activeVersion,
        rollingMaxConcurrent: state.rollingMaxConcurrent,
      });
    }

    // 8. 管理员：删除历史非当前版本记录
    if (method === 'DELETE' && pathname.startsWith('/api/releases/')) {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const ver = decodeURIComponent(pathname.slice('/api/releases/'.length)).trim();
      if (!ver) return sendJson(res, 400, { ok: false, error: '缺少版本号' });
      if (ver === state.activeVersion) return sendJson(res, 400, { ok: false, error: '不能删除当前生效版本，请先切换到其他版本' });
      const before = state.releases.length;
      state.releases = state.releases.filter((r) => r.version !== ver);
      if (state.releases.length === before) return sendJson(res, 404, { ok: false, error: '版本不存在' });
      saveState();
      return sendJson(res, 200, { ok: true, deleted: ver });
    }

    return sendJson(res, 404, { ok: false, error: `接口不存在：${method} ${pathname}` });
  } catch (err) {
    console.error('[release-server] 请求异常：', err);
    return sendJson(res, 500, { ok: false, error: err.message || '服务端错误' });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`[release-server] 独立版本控制中心已启动：http://${config.host}:${config.port}`);
  console.log(`[release-server] 当前生效版本：${state.activeVersion || '尚未发布'} | 滚动并发上限：${state.rollingMaxConcurrent}`);
  console.log(`[release-server] 配置文件：${CONFIG_FILE}`);
});
