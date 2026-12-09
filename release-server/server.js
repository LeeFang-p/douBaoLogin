'use strict';

/**
 * 独立版本控制中心（Release Server — WebSocket 长连接实时心跳 + 毫秒级推送 + 雨云 OSS 直传）：
 *   - 单独部署在专用控制服务器（不接视频任务、不绑账号、不跑浏览器/Python）；
 *   - WebSocket 全双工长连接：
 *       * /ws/agent：云工作机（DoubaoUpdater）长连接接入，15s 持续心跳上报版本/配置/环境/资源/在途任务；
 *       * /ws/admin：管理面板实时推送，节点在线与升级进度毫秒级刷新；
 *   - 毫秒级主动推送：发版、回滚、修改 OSS/数据库配置时，第一时间通过长连接推送给所有在线云机；
 *   - 滚动升级令牌协同：按 rollingMaxConcurrent（默认 2 台）接力发放升级许可，前一台完成立刻唤醒下一台；
 *   - 文件上传走雨云 OSS 直连：签发 15 分钟 SigV4 PUT 预签名直传链接，浏览器/CLI 直传雨云 OSS，不占控制中心磁盘与带宽。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { WebSocketServer } = require('ws');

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

function computeConfigHash(rc) {
  const norm = {
    oss: {
      endpoint: String(rc?.oss?.endpoint || '').trim(),
      region: String(rc?.oss?.region || '').trim(),
      bucket: String(rc?.oss?.bucket || '').trim(),
      access_key: String(rc?.oss?.access_key || '').trim(),
      secret_key: String(rc?.oss?.secret_key || '').trim(),
    },
    database: {
      dbUrl: String(rc?.database?.dbUrl || '').trim(),
      poolMax: Number(rc?.database?.poolMax || 0) || 0,
    },
  };
  if (!norm.oss.access_key && !norm.database.dbUrl) return '';
  return crypto.createHash('sha256').update(JSON.stringify(norm), 'utf8').digest('hex').slice(0, 8);
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const rc = raw.runtimeConfig && typeof raw.runtimeConfig === 'object'
      ? raw.runtimeConfig
      : { oss: {}, database: {}, configVersion: 0, configHash: '', updatedAt: 0 };
    if (!rc.configHash) rc.configHash = computeConfigHash(rc);
    return {
      activeVersion: String(raw.activeVersion || ''),
      rollingMaxConcurrent: Math.max(1, Number(raw.rollingMaxConcurrent || config.rollingMaxConcurrent || 2)),
      releases: Array.isArray(raw.releases) ? raw.releases : [],
      nodes: raw.nodes && typeof raw.nodes === 'object' ? raw.nodes : {},
      runtimeConfig: rc,
    };
  } catch {
    const seedOss = config.oss.accessKey
      ? {
          endpoint: config.oss.endpoint,
          region: config.oss.region,
          bucket: config.oss.bucket,
          access_key: config.oss.accessKey,
          secret_key: config.oss.secretKey,
        }
      : {};
    const rc = { oss: seedOss, database: {}, configVersion: seedOss.access_key ? 1 : 0, configHash: '', updatedAt: Date.now() };
    rc.configHash = computeConfigHash(rc);
    return {
      activeVersion: '',
      rollingMaxConcurrent: config.rollingMaxConcurrent || 2,
      releases: [],
      nodes: {},
      runtimeConfig: rc,
    };
  }
}

const state = loadState();
let _saveTimer = null;
function saveState(immediate = false) {
  const flush = () => {
    _saveTimer = null;
    try {
      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      console.error('[release-server] 保存状态失败：', e.message);
    }
  };
  if (immediate) {
    if (_saveTimer) clearTimeout(_saveTimer);
    flush();
  } else if (!_saveTimer) {
    _saveTimer = setTimeout(flush, 1500);
  }
}

// ---------------- 雨云 OSS SigV4 预签名（GET 下载 / PUT 浏览器直传） ----------------

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function getEffectiveOss() {
  const rc = state.runtimeConfig?.oss || {};
  return {
    endpoint: String(rc.endpoint || config.oss.endpoint || 'https://cn-nb2.rains3.com').replace(/\/+$/, ''),
    region: String(rc.region || config.oss.region || 'cn-nb2'),
    bucket: String(rc.bucket || config.oss.bucket || 'qora1'),
    accessKey: String(rc.access_key || config.oss.accessKey || '').trim(),
    secretKey: String(rc.secret_key || config.oss.secretKey || '').trim(),
  };
}

function presignOssUrl(method, ossKey, expiresSec = 900) {
  const { endpoint, region, bucket, accessKey, secretKey } = getEffectiveOss();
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
    method.toUpperCase(),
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
  if (rel.ossKey) {
    const fresh = presignOssUrl('GET', rel.ossKey, 1800);
    if (fresh) return fresh;
  }
  return String(rel.downloadUrl || '');
}

// ---------------- WebSocket 长连接中心（云机 + 实时管理面板） ----------------

const agentSockets = new Map(); // nodeId -> { ws, nodeId, nodeName, connectedAt, alive }
const adminSockets = new Set();

function getUpdatingNodes(now = Date.now()) {
  const activeStates = new Set(['downloading', 'draining', 'deploying', 'verifying']);
  const out = [];
  for (const n of Object.values(state.nodes)) {
    if (!n || !n.nodeId) continue;
    if (activeStates.has(n.state) && (now - Number(n.reportedAt || 0)) < 25 * 60_000) {
      out.push(n.nodeId);
    }
  }
  return out;
}

function buildLatestPayloadForNode(nodeId, nodeName) {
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
  return {
    serverTime: now,
    eligible,
    rollingAllowed,
    rollingMaxConcurrent: maxRolling,
    updatingNodes,
    configVersion: Number(state.runtimeConfig?.configVersion || 0),
    configHash: String(state.runtimeConfig?.configHash || ''),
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
  };
}

function sendWsJson(ws, obj) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function buildAdminSnapshot() {
  const now = Date.now();
  const ossEff = getEffectiveOss();
  const nodes = Object.values(state.nodes)
    .map((n) => {
      const wsEntry = agentSockets.get(n.nodeId);
      const wsConnected = Boolean(wsEntry && wsEntry.ws.readyState === 1);
      const ageSec = Math.max(0, Math.round((now - Number(n.reportedAt || 0)) / 1000));
      return {
        ...n,
        wsConnected,
        ageSec,
        online: wsConnected || ageSec < 60,
      };
    })
    .sort((a, b) => String(a.nodeName).localeCompare(String(b.nodeName)));
  return {
    ok: true,
    activeVersion: state.activeVersion,
    rollingMaxConcurrent: state.rollingMaxConcurrent,
    ossAutoSign: Boolean(ossEff.accessKey && ossEff.secretKey),
    runtimeConfig: state.runtimeConfig || { oss: {}, database: {}, configVersion: 0, configHash: '', updatedAt: 0 },
    releases: state.releases.slice().sort((a, b) => Number(b.publishedAt || 0) - Number(a.publishedAt || 0)),
    nodes,
  };
}

let _adminBroadcastTimer = null;
function broadcastAdminSnapshot() {
  if (!adminSockets.size) return;
  if (_adminBroadcastTimer) return;
  _adminBroadcastTimer = setTimeout(() => {
    _adminBroadcastTimer = null;
    const msg = JSON.stringify({ type: 'snapshot', data: buildAdminSnapshot() });
    for (const ws of adminSockets) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch { /* ignore */ }
      }
    }
  }, 250);
}

/** 毫秒级推送版本更新指令给在线云机（遵循滚动并发配额，其余排队等待前序完成即刻唤醒）。 */
function pushReleaseUpdateToAgents(reason = 'release_update') {
  const rel = state.releases.find((r) => r.version === state.activeVersion) || null;
  if (!rel) return 0;
  const maxRolling = Math.max(1, Number(state.rollingMaxConcurrent || config.rollingMaxConcurrent || 2));
  const now = Date.now();
  const updating = new Set(getUpdatingNodes(now));
  let pushed = 0;

  for (const [nodeId, entry] of agentSockets.entries()) {
    if (!entry || entry.ws.readyState !== 1) continue;
    const nodeRec = state.nodes[nodeId] || {};
    const nodeName = entry.nodeName || nodeRec.nodeName || nodeId;
    const alreadyOnTarget = (rel.codeHash && nodeRec.codeHash === rel.codeHash && nodeRec.currentVersion === rel.version)
      || (!rel.codeHash && nodeRec.currentVersion === rel.version);
    if (alreadyOnTarget) continue;

    const payload = buildLatestPayloadForNode(nodeId, nodeName);
    if (!payload.eligible) continue;

    const canGrant = rel.forceImmediate || updating.has(nodeId) || updating.size < maxRolling;
    payload.rollingAllowed = canGrant;
    if (canGrant) updating.add(nodeId);

    if (sendWsJson(entry.ws, { type: 'release_update', reason, ...payload })) {
      pushed += 1;
    }
  }
  console.log(`[release-server] 已通过长连接即时推送版本 ${rel.version} 给 ${pushed} 台在线节点 (reason=${reason})`);
  return pushed;
}

/** 毫秒级推送 OSS / 数据库配置变更给全部在线云机。 */
function pushConfigUpdateToAgents() {
  let pushed = 0;
  const rc = state.runtimeConfig || {};
  for (const [nodeId, entry] of agentSockets.entries()) {
    if (!entry || entry.ws.readyState !== 1) continue;
    if (sendWsJson(entry.ws, {
      type: 'config_update',
      configVersion: Number(rc.configVersion || 0),
      configHash: String(rc.configHash || ''),
      updatedAt: Number(rc.updatedAt || Date.now()),
    })) {
      pushed += 1;
    }
  }
  console.log(`[release-server] 已通过长连接即时推送全局配置 #${rc.configHash || '-'} 给 ${pushed} 台在线节点`);
  return pushed;
}

function handleNodeReport(body, wsConnected = false) {
  const nodeId = String(body.nodeId || '').trim();
  if (!nodeId) return;
  const prev = state.nodes[nodeId] || {};
  const prevState = prev.state || '';
  const nextState = String(body.state || prev.state || 'idle');
  state.nodes[nodeId] = {
    ...prev,
    nodeId,
    nodeName: String(body.nodeName || prev.nodeName || nodeId),
    currentVersion: String(body.currentVersion || prev.currentVersion || ''),
    codeHash: String(body.codeHash || prev.codeHash || ''),
    commit: String(body.commit || prev.commit || ''),
    configHash: body.configHash !== undefined ? String(body.configHash || '') : (prev.configHash || ''),
    targetVersion: body.targetVersion !== undefined ? String(body.targetVersion || '') : (prev.targetVersion || ''),
    state: nextState,
    message: body.message !== undefined ? String(body.message || '') : (prev.message || ''),
    envOk: body.envOk !== undefined ? Boolean(body.envOk) : prev.envOk,
    envDetail: body.envDetail !== undefined ? String(body.envDetail) : (prev.envDetail || ''),
    videoRunning: body.videoRunning !== undefined ? Number(body.videoRunning || 0) : Number(prev.videoRunning || 0),
    smsRunning: body.smsRunning !== undefined ? Number(body.smsRunning || 0) : Number(prev.smsRunning || 0),
    memFreeGb: body.memFreeGb !== undefined ? Number(body.memFreeGb) : prev.memFreeGb,
    diskFreeGb: body.diskFreeGb !== undefined ? Number(body.diskFreeGb) : prev.diskFreeGb,
    uptimeSec: Number(body.uptimeSec || prev.uptimeSec || 0),
    wsConnected,
    reportedAt: Date.now(),
  };
  saveState(false);
  broadcastAdminSnapshot();

  // 当一台机器刚完成升级或回滚释放滚动配额时，毫秒级唤醒下一台排队的在线机器！
  const wasBusy = ['downloading', 'draining', 'deploying', 'verifying'].includes(prevState);
  if (wasBusy && (nextState === 'up_to_date' || nextState === 'rolled_back' || nextState === 'error')) {
    setTimeout(() => pushReleaseUpdateToAgents('rolling_slot_freed'), 400);
  }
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

// ---------------- HTTP 路由 ----------------

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'doubao-release-server',
        activeVersion: state.activeVersion,
        releaseCount: state.releases.length,
        connectedAgents: agentSockets.size,
        nodeCount: Object.keys(state.nodes).length,
        uptimeSec: Math.round(process.uptime()),
      });
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(PUBLIC_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // 云工作机兜底 HTTP 拉取最新版本
    if (method === 'GET' && pathname === '/api/releases/latest') {
      if (!isAgentAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '未授权的更新器令牌' });
      const nodeId = String(urlObj.searchParams.get('nodeId') || '').trim();
      const nodeName = String(urlObj.searchParams.get('nodeName') || '').trim();
      return sendJson(res, 200, { ok: true, ...buildLatestPayloadForNode(nodeId, nodeName) });
    }

    // 云工作机拉取全局运行配置（OSS / 数据库）
    if (method === 'GET' && pathname === '/api/releases/config') {
      if (!isAgentAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '未授权的更新器令牌' });
      const rc = state.runtimeConfig || {};
      return sendJson(res, 200, {
        ok: true,
        configVersion: Number(rc.configVersion || 0),
        configHash: String(rc.configHash || ''),
        updatedAt: Number(rc.updatedAt || 0),
        oss: rc.oss || {},
        database: rc.database || {},
      });
    }

    // 云工作机 HTTP 上报兜底
    if (method === 'POST' && pathname === '/api/releases/report') {
      if (!isAgentAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '未授权的更新器令牌' });
      const body = await readJsonBody(req);
      if (!body.nodeId) return sendJson(res, 400, { ok: false, error: '缺少 nodeId' });
      handleNodeReport(body, agentSockets.has(String(body.nodeId)));
      return sendJson(res, 200, { ok: true });
    }

    // 管理员：查看版本列表与节点状态
    if (method === 'GET' && pathname === '/api/releases') {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      return sendJson(res, 200, buildAdminSnapshot());
    }

    // 管理员：签发雨云 OSS 15 分钟 PUT 预签名直传链接（浏览器直接传雨云 OSS，不走控制中心带宽/磁盘）
    if (method === 'POST' && pathname === '/api/releases/presign-upload') {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const body = await readJsonBody(req);
      const safeName = String(body.fileName || `doubaoLogin-v${body.version || Date.now()}.zip`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const ossKey = `doubao-releases/${safeName}`;
      const putUrl = presignOssUrl('PUT', ossKey, 900);
      if (!putUrl) return sendJson(res, 400, { ok: false, error: '尚未配置雨云 OSS AccessKey / SecretKey，请先在下方全局配置中保存' });
      const downloadUrl = presignOssUrl('GET', ossKey, 604800);
      return sendJson(res, 200, { ok: true, ossKey, putUrl, downloadUrl });
    }

    // 管理员：保存并经长连接即时下发全局运行配置（OSS / PostgreSQL）
    if (method === 'POST' && pathname === '/api/config') {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const body = await readJsonBody(req);
      const prev = state.runtimeConfig || { oss: {}, database: {}, configVersion: 0 };
      const nextOss = {
        endpoint: String(body.oss?.endpoint ?? prev.oss?.endpoint ?? 'https://cn-nb2.rains3.com').trim().replace(/\/+$/, ''),
        region: String(body.oss?.region ?? prev.oss?.region ?? 'cn-nb2').trim(),
        bucket: String(body.oss?.bucket ?? prev.oss?.bucket ?? 'qora1').trim(),
        access_key: String(body.oss?.access_key ?? prev.oss?.access_key ?? '').trim(),
        secret_key: String(body.oss?.secret_key ?? prev.oss?.secret_key ?? '').trim(),
      };
      const nextDb = {
        dbUrl: String(body.database?.dbUrl ?? prev.database?.dbUrl ?? '').trim(),
        poolMax: Math.max(0, Math.min(20, Number(body.database?.poolMax ?? prev.database?.poolMax ?? 7) || 0)),
      };
      const nextRc = {
        oss: nextOss,
        database: nextDb,
        configVersion: Number(prev.configVersion || 0) + 1,
        configHash: '',
        updatedAt: Date.now(),
      };
      nextRc.configHash = computeConfigHash(nextRc);
      state.runtimeConfig = nextRc;
      saveState(true);
      const pushed = pushConfigUpdateToAgents();
      broadcastAdminSnapshot();
      return sendJson(res, 200, { ok: true, runtimeConfig: nextRc, pushedNodes: pushed });
    }

    // 管理员：发布新版本并毫秒级推送给在线云机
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
      saveState(true);
      const pushed = body.activate !== false ? pushReleaseUpdateToAgents('publish') : 0;
      broadcastAdminSnapshot();
      return sendJson(res, 200, { ok: true, activeVersion: state.activeVersion, pushedNodes: pushed, release: record });
    }

    // 管理员：切换生效版本 / 回滚 / 灰度转全量 / 调整滚动并发并立即推送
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
      saveState(true);
      const pushed = pushReleaseUpdateToAgents('activate');
      broadcastAdminSnapshot();
      return sendJson(res, 200, {
        ok: true,
        activeVersion: state.activeVersion,
        rollingMaxConcurrent: state.rollingMaxConcurrent,
        pushedNodes: pushed,
      });
    }

    // 管理员：定向通知单个在线节点立即检查更新/同步配置
    if (method === 'POST' && pathname.startsWith('/api/nodes/') && pathname.endsWith('/push')) {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const nodeId = decodeURIComponent(pathname.slice('/api/nodes/'.length, -'/push'.length)).trim();
      const entry = agentSockets.get(nodeId);
      if (!entry || entry.ws.readyState !== 1) return sendJson(res, 404, { ok: false, error: '该节点当前未建立长连接' });
      const payload = buildLatestPayloadForNode(nodeId, entry.nodeName);
      sendWsJson(entry.ws, { type: 'release_update', reason: 'manual_push', ...payload });
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/releases/')) {
      if (!isAdminAuthed(req, urlObj)) return sendJson(res, 401, { ok: false, error: '管理员令牌无效' });
      const ver = decodeURIComponent(pathname.slice('/api/releases/'.length)).trim();
      if (!ver) return sendJson(res, 400, { ok: false, error: '缺少版本号' });
      if (ver === state.activeVersion) return sendJson(res, 400, { ok: false, error: '不能删除当前生效版本' });
      const before = state.releases.length;
      state.releases = state.releases.filter((r) => r.version !== ver);
      if (state.releases.length === before) return sendJson(res, 404, { ok: false, error: '版本不存在' });
      saveState(true);
      broadcastAdminSnapshot();
      return sendJson(res, 200, { ok: true, deleted: ver });
    }

    return sendJson(res, 404, { ok: false, error: `接口不存在：${method} ${pathname}` });
  } catch (err) {
    console.error('[release-server] 请求异常：', err);
    return sendJson(res, 500, { ok: false, error: err.message || '服务端错误' });
  }
});

// ---------------- WebSocket Upgrade 路由（/ws/agent & /ws/admin） ----------------

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (urlObj.pathname === '/ws/agent') {
    if (!isAgentAuthed(req, urlObj)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const nodeId = String(urlObj.searchParams.get('nodeId') || '').trim();
    const nodeName = String(urlObj.searchParams.get('nodeName') || nodeId).trim();
    if (!nodeId) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const prev = agentSockets.get(nodeId);
      if (prev && prev.ws && prev.ws !== ws) {
        try { prev.ws.terminate(); } catch { /* ignore */ }
      }
      const entry = { ws, nodeId, nodeName, connectedAt: Date.now(), alive: true };
      agentSockets.set(nodeId, entry);
      console.log(`[ws-agent] 节点长连接上线：${nodeName} (${nodeId}) | 当前在线长连接=${agentSockets.size}`);

      ws.on('pong', () => { entry.alive = true; });
      ws.on('message', (raw) => {
        entry.alive = true;
        try {
          const msg = JSON.parse(String(raw || '{}'));
          if (msg.type === 'heartbeat' || msg.type === 'report') {
            handleNodeReport({ ...msg, nodeId, nodeName: msg.nodeName || nodeName }, true);
            sendWsJson(ws, { type: 'heartbeat_ack', serverTime: Date.now() });
          } else if (msg.type === 'pull_latest') {
            sendWsJson(ws, { type: 'sync', ...buildLatestPayloadForNode(nodeId, nodeName) });
          }
        } catch { /* ignore */ }
      });
      ws.on('close', () => {
        if (agentSockets.get(nodeId) === entry) {
          agentSockets.delete(nodeId);
          if (state.nodes[nodeId]) state.nodes[nodeId].wsConnected = false;
          console.log(`[ws-agent] 节点长连接断开：${nodeName} (${nodeId}) | 剩余在线=${agentSockets.size}`);
          broadcastAdminSnapshot();
        }
      });

      // 建链瞬间立即推送当前最新版本与配置状态（不漏掉断线期间的更新）
      sendWsJson(ws, { type: 'sync', ...buildLatestPayloadForNode(nodeId, nodeName) });
      broadcastAdminSnapshot();
    });
    return;
  }

  if (urlObj.pathname === '/ws/admin') {
    if (!isAdminAuthed(req, urlObj)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      adminSockets.add(ws);
      sendWsJson(ws, { type: 'snapshot', data: buildAdminSnapshot() });
      ws.on('close', () => adminSockets.delete(ws));
    });
    return;
  }

  socket.destroy();
});

// 30s WebSocket TCP 级 Ping/Pong 死连接清理
setInterval(() => {
  for (const [nodeId, entry] of agentSockets.entries()) {
    if (!entry.alive) {
      console.log(`[ws-agent] 心跳超时断开死连接：${entry.nodeName} (${nodeId})`);
      try { entry.ws.terminate(); } catch { /* ignore */ }
      agentSockets.delete(nodeId);
      if (state.nodes[nodeId]) state.nodes[nodeId].wsConnected = false;
      broadcastAdminSnapshot();
      continue;
    }
    entry.alive = false;
    try { entry.ws.ping(); } catch { /* ignore */ }
  }
}, 30_000).unref();

server.listen(config.port, config.host, () => {
  console.log(`[release-server] 独立版本控制中心（WebSocket 长连接版）已启动：http://${config.host}:${config.port}`);
  console.log(`[release-server] 当前生效版本：${state.activeVersion || '尚未发布'} | 滚动并发上限：${state.rollingMaxConcurrent}`);
});
