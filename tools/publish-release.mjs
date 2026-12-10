#!/usr/bin/env node
'use strict';

/**
 * 本地一键打包 + 上传雨云 OSS + 发布到独立版本控制中心（release-server）。
 *
 * 用法：
 *   node tools/publish-release.mjs --version 1.0.1 --notes "修复说明" [--server http://ip:3780] [--token <adminToken>] [--nodes BJ-02] [--force] [--skip-build] [--dry-run]
 *
 * 严格白名单打包（~3-5MB，绝不包含 runtime/、oss-config.json、.venv/、node_modules/、doubao_output/、.doubao-browser-profiles/）：
 *   1. node-app/package.json
 *   2. node-app/server/（除 node_modules/ 与临时文件）
 *   3. node-app/web/dist/（自动 npm run build）
 *   4. doubao-web-mcp/ 核心 .py / .json / requirements.txt（排除 oss-config.json、.venv、__pycache__、risk-debug）
 *   5. doubao-web-mcp/canvas-sign/（除 node_modules/）
 *   6. 自动生成 node-app/server/build-info.json 与根目录 manifest.json
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { nodes: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--version' || a === '-v') out.version = argv[++i];
    else if (a === '--notes' || a === '-m') out.notes = argv[++i];
    else if (a === '--server') out.server = argv[++i];
    else if (a === '--token') out.token = argv[++i];
    else if (a === '--nodes') out.nodes = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--force') out.force = true;
    else if (a === '--skip-build') out.skipBuild = true;
    else if (a === '--dry-run') out.dryRun = true;
  }
  return out;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function sha256TextNormalized(filePath) {
  if (!fs.existsSync(filePath)) return '';
  const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function computeCoreCodeHash() {
  const CORE_FILES = [
    'node-app/server/index.js',
    'node-app/server/db.js',
    'node-app/server/accounts.js',
    'node-app/server/cluster-manager.js',
    'node-app/server/cluster-scheduler.js',
    'node-app/server/video-generator.js',
    'node-app/server/video-exec-pool.js',
    'node-app/server/sms-list-engine.js',
    'doubao-web-mcp/oss_uploader.py',
    'doubao-web-mcp/canvas_video_cli.py',
  ];
  const hash = crypto.createHash('sha256');
  for (const rel of CORE_FILES) {
    const full = path.join(PROJECT_ROOT, rel);
    hash.update(rel);
    hash.update('\0');
    if (fs.existsSync(full)) {
      hash.update(fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'));
    } else {
      hash.update('MISSING');
    }
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 8);
}

function copyFiltered(src, dest, excludeFn) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, ent.name);
      const d = path.join(dest, ent.name);
      if (excludeFn && excludeFn(s, ent.name, ent.isDirectory())) continue;
      copyFiltered(s, d, excludeFn);
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

// ---------------- 纯 Node 雨云 OSS SigV4 上传 + 7天签名直链 ----------------

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function uploadToRainYunOss(cfg, ossKey, localFilePath) {
  const endpoint = String(cfg.endpoint || 'https://cn-nb2.rains3.com').replace(/\/+$/, '');
  const region = String(cfg.region || 'cn-nb2');
  const bucket = String(cfg.bucket || 'qora1');
  const ak = String(cfg.access_key || cfg.accessKey || '').trim();
  const sk = String(cfg.secret_key || cfg.secretKey || '').trim();
  if (!ak || !sk) throw new Error('oss-config.json 缺少 access_key / secret_key');

  const body = fs.readFileSync(localFilePath);
  const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const host = new URL(endpoint).host;
  const cleanKey = ossKey.replace(/^\/+/, '');
  const canonicalUri = `/${bucket}/${cleanKey.split('/').map(encodeRfc3986).join('/')}`;

  const hdrs = {
    'content-length': String(body.length),
    'content-type': 'application/zip',
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const signedKeys = Object.keys(hdrs).sort();
  const canonicalHeaders = signedKeys.map((k) => `${k}:${hdrs[k]}\n`).join('');
  const signedHeaders = signedKeys.join(';');
  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${sk}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const putUrl = `${endpoint}${canonicalUri}`;
  let res = null;
  let lastUploadErr = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      res = await fetch(putUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(body.length),
          'x-amz-date': amzDate,
          'x-amz-content-sha256': payloadHash,
          Authorization: `AWS4-HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
        },
        body,
      });
      lastUploadErr = null;
      break;
    } catch (e) {
      lastUploadErr = e;
      console.warn(`    [OSS 上传第 ${attempt}/4 次异常: ${e?.cause?.message || e?.message || e}] 正在重试...`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  if (lastUploadErr) throw lastUploadErr;
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`上传雨云 OSS 失败 HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }

  // 生成 7 天预签名 GET 直链作为兜底（若版本中心配了 OSS AK/SK 会自动动态续签）
  const queryParams = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${ak}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', '604800'],
    ['X-Amz-SignedHeaders', 'host'],
  ].sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const getCanonReq = ['GET', canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const getSts = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(getCanonReq, 'utf8').digest('hex'),
  ].join('\n');
  const getSig = crypto.createHmac('sha256', kSigning).update(getSts, 'utf8').digest('hex');
  return `${endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${getSig}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'node-app', 'package.json'), 'utf8'));
  const version = String(args.version || pkg.version || '').trim();
  if (!version) {
    console.error('请通过 --version 指定版本号，例如：node tools/publish-release.mjs --version 1.0.1 --notes "更新说明"');
    process.exit(1);
  }

  if (!args.skipBuild) {
    console.log('[1/5] 构建前端静态产物 (node-app/web/dist)...');
    const b = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--prefix', path.join(PROJECT_ROOT, 'node-app', 'web'), 'run', 'build'], {
      stdio: 'inherit',
      cwd: PROJECT_ROOT,
    });
    if (b.status !== 0) process.exit(b.status || 1);
  }

  let commit = '';
  try {
    commit = execSync('git rev-parse --short HEAD', { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim();
  } catch { /* ignore */ }
  const codeHash = computeCoreCodeHash();
  const builtAt = Date.now();
  const deps = {
    serverPkgHash: sha256TextNormalized(path.join(PROJECT_ROOT, 'node-app', 'server', 'package.json')),
    signPkgHash: sha256TextNormalized(path.join(PROJECT_ROOT, 'doubao-web-mcp', 'canvas-sign', 'package.json')),
    pyReqHash: sha256TextNormalized(path.join(PROJECT_ROOT, 'doubao-web-mcp', 'requirements.txt')),
  };

  console.log(`[2/5] 严格白名单收集发布文件（v${version} · ${commit || '-'} · #${codeHash}）...`);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-rel-'));
  try {
    // 1. node-app/package.json
    fs.mkdirSync(path.join(stageRoot, 'node-app'), { recursive: true });
    fs.copyFileSync(path.join(PROJECT_ROOT, 'node-app', 'package.json'), path.join(stageRoot, 'node-app', 'package.json'));

    // 2. node-app/server/（排除 node_modules、.doubao-profile-* 隐藏目录、test 与临时日志）
    copyFiltered(
      path.join(PROJECT_ROOT, 'node-app', 'server'),
      path.join(stageRoot, 'node-app', 'server'),
      (_p, name, isDir) => (isDir && (name === 'node_modules' || name === 'test' || name.startsWith('.'))) || name.endsWith('.log') || name.endsWith('.tmp'),
    );

    // 3. node-app/web/dist/
    const distDir = path.join(PROJECT_ROOT, 'node-app', 'web', 'dist');
    if (!fs.existsSync(distDir)) throw new Error('缺少 node-app/web/dist，请不要加 --skip-build');
    copyFiltered(distDir, path.join(stageRoot, 'node-app', 'web', 'dist'));

    // 4. doubao-web-mcp/ 核心脚本（排除 oss-config.json / .venv / __pycache__ / risk-debug / 测试临时目录）
    const mcpSrc = path.join(PROJECT_ROOT, 'doubao-web-mcp');
    const mcpDest = path.join(stageRoot, 'doubao-web-mcp');
    fs.mkdirSync(mcpDest, { recursive: true });
    for (const ent of fs.readdirSync(mcpSrc, { withFileTypes: true })) {
      if (ent.isDirectory()) continue;
      if (ent.name === 'oss-config.json' || ent.name.endsWith('.log') || ent.name.startsWith('test_') || ent.name.startsWith('test-')) continue;
      if (/\.(py|json|txt|md)$/i.test(ent.name)) {
        fs.copyFileSync(path.join(mcpSrc, ent.name), path.join(mcpDest, ent.name));
      }
    }

    // 5. doubao-web-mcp/canvas-sign/（排除 node_modules）
    copyFiltered(
      path.join(mcpSrc, 'canvas-sign'),
      path.join(mcpDest, 'canvas-sign'),
      (_p, name, isDir) => (isDir && name === 'node_modules') || name.endsWith('.log'),
    );

    // 6. 写入 build-info.json 与 manifest.json
    const buildInfo = { version, commit, codeHash, builtAt, notes: args.notes || '' };
    fs.writeFileSync(path.join(stageRoot, 'node-app', 'server', 'build-info.json'), `${JSON.stringify(buildInfo, null, 2)}\n`, 'utf8');
    const manifest = { ...buildInfo, deps };
    fs.writeFileSync(path.join(stageRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // 7. 压缩成 .zip
    const zipName = `doubaoLogin-v${version}${commit ? `-${commit}` : ''}.zip`;
    const outDir = path.join(PROJECT_ROOT, 'runtime', 'releases');
    fs.mkdirSync(outDir, { recursive: true });
    const zipPath = path.join(outDir, zipName);
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

    console.log(`[3/5] 打包压缩 ${zipName}...`);
    if (process.platform === 'win32') {
      const z = spawnSync('powershell', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stageRoot}\\*' -DestinationPath '${zipPath}' -Force`,
      ], { stdio: 'inherit' });
      if (z.status !== 0) throw new Error('Compress-Archive 压缩失败');
    } else {
      const z = spawnSync('zip', ['-rq', zipPath, '.'], { cwd: stageRoot, stdio: 'inherit' });
      if (z.status !== 0) throw new Error('zip 压缩失败');
    }

    const sizeBytes = fs.statSync(zipPath).size;
    const sha256 = sha256File(zipPath);
    console.log(`    包体积：${(sizeBytes / (1024 * 1024)).toFixed(2)} MB | SHA256: ${sha256}`);

    if (args.dryRun) {
      console.log(`[DRY-RUN] 已完成本地打包校验：${zipPath}（未上传 OSS 与发布）`);
      return;
    }

    // 8. 上传到雨云 OSS
    const ossCfgPath = path.join(PROJECT_ROOT, 'doubao-web-mcp', 'oss-config.json');
    const ossCfg = JSON.parse(fs.readFileSync(ossCfgPath, 'utf8'));
    const ossKey = `doubao-releases/${zipName}`;
    console.log(`[4/5] 上传安装包至雨云 OSS (${ossKey})...`);
    const downloadUrl = await uploadToRainYunOss(ossCfg, ossKey, zipPath);
    console.log('    上传成功！');

    // 9. 发布到独立版本控制中心（优先 CLI 参数 > 环境变量 > runtime/release-center.json > release-server/config.json）
    const rcInfoPath = path.join(PROJECT_ROOT, 'runtime', 'release-center.json');
    const rcInfo = fs.existsSync(rcInfoPath) ? JSON.parse(fs.readFileSync(rcInfoPath, 'utf8')) : {};
    const relCfgPath = path.join(PROJECT_ROOT, 'release-server', 'config.json');
    const localRelCfg = fs.existsSync(relCfgPath) ? JSON.parse(fs.readFileSync(relCfgPath, 'utf8')) : {};
    const serverUrl = String(args.server || process.env.RELEASE_SERVER_URL || rcInfo.url || (localRelCfg.port ? `http://127.0.0.1:${localRelCfg.port}` : '')).replace(/\/+$/, '');
    const adminToken = String(args.token || process.env.RELEASE_ADMIN_TOKEN || rcInfo.adminToken || localRelCfg.adminToken || '').trim();
    if (!serverUrl) {
      console.log('未指定 --server（版本中心地址），已上传 OSS，可手工在版本中心登记：', { version, ossKey, sha256, sizeBytes });
      return;
    }

    console.log(`[5/5] 推送版本元数据至版本中心 ${serverUrl}/api/releases/publish...`);
    const pubRes = await fetch(`${serverUrl}/api/releases/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(adminToken ? { 'x-admin-token': adminToken } : {}),
      },
      body: JSON.stringify({
        version,
        commit,
        codeHash,
        notes: args.notes || '',
        ossKey,
        downloadUrl,
        sha256,
        sizeBytes,
        deps,
        forceImmediate: Boolean(args.force),
        targetNodes: args.nodes,
        activate: true,
      }),
    });
    const pubJson = await pubRes.json().catch(() => ({}));
    if (!pubRes.ok || !pubJson.ok) {
      throw new Error(`发布失败 HTTP ${pubRes.status}: ${pubJson.error || JSON.stringify(pubJson)}`);
    }
    console.log(`✅ 版本 v${version} 已发布生效！所有已安装 DoubaoUpdater 的云工作机将在 60 秒内自动滚动升级。`);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('❌ 发布失败：', err.message || err);
  process.exit(1);
});
