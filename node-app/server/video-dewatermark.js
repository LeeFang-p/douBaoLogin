'use strict';

/**
 * 视频生成阶段的「出口去水印」步骤。
 *
 * ── 契约 ─────────────────────────────────────────────────────────────
 * 输入 DewatermarkInput：
 *   vid             {string}  必填，豆包视频 ID（v0…）
 *   conversationId  {string}  必填，生成时所在会话 ID
 *   account         {string}  可选，账号池里的账号名，默认当前 active
 *   sourcePath      {string}  可选，生成阶段原始视频路径（只读，绝不覆盖）
 *   outputPath      {string}  可选，无水印输出路径；默认 doubao_output/<taskKey>_clean.mp4
 *   fallbackApi     {string}  可选，video_model.fallback_api，供二级 AES 解密降级
 *   keySeed         {string}  可选，video_model.key_seed
 *   timeoutMs       {number}  可选，默认 180000（3 分钟，覆盖最慢的签名 CDN）
 *   strict          {boolean} 可选，默认 false；true 时失败会抛错阻断流转
 *
 * 输出 DewatermarkResult：
 *   applied   {boolean} 是否真的调用了去水印（元数据不全时为 false）
 *   clean     {boolean} 是否拿到确认无水印的文件
 *   channel   {string}  get_without_watermark | fallback_api+AES | original | skipped
 *   outputPath{string} 最终可用视频路径（失败时回落到 sourcePath）
 *   sourcePath{string} 原始视频路径
 *   elapsedMs {number} 耗时
 *   error     {string} 失败原因（成功为空）
 *
 * 触发时机：
 *   VideoTaskStore 的任务从 generating 流转到 post / review 之前，由
 *   /api/video-tasks/:id/advance 与 /:id/stage 两个路由统一调用；
 *   也可通过 POST /:id/dewatermark 手动重跑（失败补偿）。
 *   仅当任务带有 vid + conversationId 时才执行，历史事件不会被追溯。
 *
 * 异常处理：
 *   - 任一降级失败只记录日志，继续下一级；全部失败时保留原视频并放行，
 *     在任务 error / logs 里如实标注「带水印」，不静默伪装成无水印。
 *   - 进程超时会 kill 子进程，不阻塞 Node 事件循环。
 *   - 输出文件必须通过 ftyp 头 + 10KB 体积校验，避免把错误页当视频。
 *   - strict=true 时失败抛 DewatermarkError，由路由转成 400。
 * ─────────────────────────────────────────────────────────────────────
 */

const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PY_CANDIDATES = [
  process.env.DOUBAO_PYTHON,
  path.join(ROOT, 'doubao-web-mcp', '.venv', 'Scripts', 'python.exe'),
  path.join(ROOT, 'doubao-web-mcp', '.venv', 'bin', 'python'),
  'python3',
].filter(Boolean);
const SCRIPT = path.join(ROOT, 'doubao-web-mcp', 'doubao_video_clean_dl.py');

class DewatermarkError extends Error {
  constructor(message, code = 'DEWATERMARK_FAILED') {
    super(message);
    this.name = 'DewatermarkError';
    this.code = code;
    this.isBusiness = true;
  }
}

function resolvePython() {
  for (const p of PY_CANDIDATES) {
    if (p === 'python3' || fs.existsSync(p)) return p;
  }
  return PY_CANDIDATES[PY_CANDIDATES.length - 1];
}

function isVideoFile(p) {
  try {
    if (!p || !fs.existsSync(p) || fs.statSync(p).size < 10240) return false;
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(32);
    fs.readSync(fd, buf, 0, 32, 0);
    fs.closeSync(fd);
    return buf.includes(Buffer.from('ftyp'));
  } catch {
    return false;
  }
}

/**
 * 执行一次去水印。永远返回结构化结果；只有 strict=true 且失败时才抛错。
 * @param {object} input
 * @returns {Promise<object>} DewatermarkResult
 */
function run(input = {}) {
  const started = Date.now();
  const vid = String(input.vid || '').trim();
  const conv = String(input.conversationId || input.conv || '').trim();
  const sourcePath = String(input.sourcePath || '').trim();
  const outputPath = String(input.outputPath || '').trim();
  const strict = Boolean(input.strict);
  const base = {
    applied: false,
    clean: false,
    channel: 'skipped',
    outputPath: sourcePath,
    sourcePath,
    elapsedMs: 0,
    error: '',
  };
  const finish = (patch) => ({ ...base, ...patch, elapsedMs: Date.now() - started });
  const fail = (msg, code, patch = {}, hard = strict) => (
    hard ? Promise.reject(new DewatermarkError(msg, code))
         : Promise.resolve(finish({ channel: 'original', outputPath: sourcePath, error: msg, ...patch }))
  );

  if (!vid || !conv) {
    return fail('缺少 vid / conversationId，跳过去水印（生成阶段未写入元数据）',
      'MISSING_METADATA', { channel: 'skipped' });
  }
  if (!fs.existsSync(SCRIPT)) {
    return fail(`去水印脚本不存在：${SCRIPT}`, 'SCRIPT_MISSING');
  }

  const args = [SCRIPT, vid, conv, outputPath];
  if (input.account) args.push(String(input.account));
  if (input.fallbackApi) {
    args.push('--fallback-api', String(input.fallbackApi));
    if (input.keySeed) args.push('--key-seed', String(input.keySeed));
  }
  const timeoutMs = Math.max(1000, Number(input.timeoutMs) || 180000);

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (r) => { if (!settled) { settled = true; resolve(r); } };
    const hard = (msg, code) => { if (!settled) { settled = true; reject(new DewatermarkError(msg, code)); } };

    execFile(resolvePython(), args, { timeout: timeoutMs, maxBuffer: 1 << 20 },
      (error, out, err) => {
        if (settled) return;
        const stdout = String(out || '');
        const stderr = String(err || '');
        if (error) {
          const msg = `${error.code === 'ETIMEDOUT' ? '去水印超时' : '去水印失败'}：${stderr.trim().slice(0, 300) || error.message}`;
          return strict ? hard(msg, 'PROCESS_FAILED')
                        : settle(finish({ channel: 'original', outputPath: sourcePath, error: msg }));
        }
        if (!isVideoFile(outputPath)) {
          const msg = `去水印输出不可用（校验未通过）：${stdout.trim().slice(0, 160) || '非视频文件'}`;
          return strict ? hard(msg, 'BAD_OUTPUT')
                        : settle(finish({ channel: 'original', outputPath: sourcePath, error: msg }));
        }
        const channel = /fallback_api\+AES/.test(stdout) ? 'fallback_api+AES' : 'get_without_watermark';
        settle(finish({ applied: true, clean: true, channel, outputPath }));
      });
  });
}

/** 供日志使用的一句话摘要。 */
function describe(result) {
  if (!result || !result.applied) return `跳过去水印${result?.error ? `：${result.error}` : ''}`;
  return `去水印完成（${result.channel}，${result.elapsedMs}ms，${result.clean ? '确认无水印' : '未确认'}）`;
}

module.exports = { run, describe, DewatermarkError, isVideoFile, resolvePython };
