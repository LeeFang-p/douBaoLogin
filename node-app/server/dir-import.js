'use strict';

/**
 * 目录批量 CK 导入（带验活）。
 *
 * 设计要点：
 * 1. 扫描 runtime/cookies 下的 doubao_*.json（或调用方指定文件列表），逐个读取 CK。
 * 2. 每条 CK 必须先验活：独立 profile 起浏览器 → 注入 CK → 调 /passport/account/info/v2/
 *    → 判定登录态。验活失败的不入库。
 * 3. 串行执行，同一时刻最多 1 个浏览器；每条验活完在 finally 里 closeSharedTransport，
 *    复用「用完即关」修复，杜绝进程泄漏、设备指纹仍按号独立（不共用 transport）。
 * 4. 进度写盘到 runtime/dir-import-progress.json，前端轮询；可随时 stop。
 * 5. 全部验活通过后，账号对象已在 accountStore 内存中（deferSave），最后统一 save() 一次，
 *    避免 N 次全量写库。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { PassportClient } = require('./passport');
const { closeSharedTransport, getSharedTransport } = require('./browser-transport');
const { deviceFileForPhone, fingerprintFileFor } = require('./device');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
const COOKIE_DIR = process.env.COOKIE_DIR ? path.resolve(process.env.COOKIE_DIR) : path.join(RUNTIME_DIR, 'cookies');
const PROGRESS_FILE = path.join(RUNTIME_DIR, 'dir-import-progress.json');
const PROFILES_ROOT = path.join(PROJECT_ROOT, '.doubao-import-profiles');
const VERIFY_TIMEOUT_MS = Math.max(30 * 1000, Number(process.env.DOUBAO_IMPORT_VERIFY_TIMEOUT_MS || 90 * 1000));

function emptyProgress() {
  return {
    ok: true,
    running: false,
    stopRequested: false,
    total: 0,
    done: 0,
    valid: 0,
    invalid: 0,
    dup: 0,
    noSession: 0,
    failed: 0,
    current: '',
    startedAt: 0,
    finishedAt: 0,
    results: [],
    logs: [],
  };
}

let state = emptyProgress();
let runningJob = null;

async function writeProgress() {
  try {
    await fsp.mkdirSync(RUNTIME_DIR, { recursive: true });
  } catch { /* ignore */ }
  try {
    await fsp.writeFile(PROGRESS_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch { /* ignore */ }
}

function log(line) {
  state.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  if (state.logs.length > 400) state.logs = state.logs.slice(-400);
  console.log(`[目录导入] ${line}`);
}

/** 从文件名推断手机号/口名，如 doubao_com12_13770814746_1_054001.json */
function parseFileName(file) {
  const base = path.basename(file, '.json');
  const m = base.match(/com(\d+)[_-](\d{11})/i);
  if (m) return { com: `COM${m[1]}`, phone: m[2] };
  // doubao_ck_770938 之类，尝试提取 11 位手机号
  const phone = base.match(/(\d{11})/);
  return { com: '', phone: phone ? phone[1] : '' };
}

/** 解析 CK 内容：支持 {name:value} 字典、[{name,value}] 数组、{cookies:[...]} */
function parseCookies(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  let cookies = null;
  if (Array.isArray(data)) {
    cookies = {};
    for (const c of data) if (c && c.name) cookies[c.name] = c.value;
  } else if (data && Array.isArray(data.cookies)) {
    cookies = {};
    for (const c of data.cookies) if (c && c.name) cookies[c.name] = c.value;
  } else if (data && typeof data === 'object') {
    cookies = data;
  }
  return cookies && cookies.sessionid ? cookies : null;
}

/**
 * 验活单条 CK：独立 profile → 注入 → account/info → 判定。
 * 返回 { valid:boolean, info:object, liveCookies:object, error:string }
 */
async function verifyOne({ cookies, phone, fileIndex }) {
  // 每条 CK 独立 profile（device_id / 硬件画像按手机号或序号隔离，绝不共用 transport）
  const profileDir = path.join(PROFILES_ROOT, phone ? `ck-${phone}` : `ck-${fileIndex}`);
  const deviceFile = phone ? deviceFileForPhone(phone) || '' : '';
  const transport = getSharedTransport({
    profileDir,
    fpFile: fingerprintFileFor(deviceFile),
    logger: () => {},
  });
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`验活超时（${VERIFY_TIMEOUT_MS / 1000}s）`)), VERIFY_TIMEOUT_MS);
    if (timer.unref) timer.unref();
  });
  try {
    const job = (async () => {
      await transport.ensure();
      await transport.setCookies(cookies);
      await transport.reload();
      const client = new PassportClient({ transport: 'browser', profileDir, deviceFile: deviceFile || undefined });
      try {
        const payload = await client.request('GET', '/passport/account/info/v2/');
        const info = (payload && payload.data) || {};
        const valid = (payload && payload.message === 'success') || !!info.user_id_str || !!info.user_id;
        const live = await transport.cookies().catch(() => ({}));
        return {
          valid,
          info,
          liveCookies: { ...cookies, ...live },
          error: valid ? '' : `登录态失效（error_code=${info.error_code || 'unknown'}）`,
        };
      } finally {
        await client.close().catch(() => {});
      }
    })();
    return await Promise.race([job, guard]);
  } catch (err) {
    return { valid: false, info: {}, liveCookies: null, error: String(err && err.message || err) };
  } finally {
    clearTimeout(timer);
    // 用完即关：无论成功失败都必须关闭并释放 profile，否则堆浏览器
    await closeSharedTransport(profileDir).catch(() => {});
  }
}

/**
 * 启动目录批量导入。
 * @param {object} opts
 * @param {string} [opts.dir]      要扫描的目录（默认 COOKIE_DIR）
 * @param {string[]} [opts.files]  显式文件列表（绝对路径），给定则忽略 dir
 * @param {object} opts.accountStore  AccountStore 实例
 * @param {RegExp} [opts.pattern]  文件名匹配（默认 doubao_*.json）
 */
function startImport({ dir, files, accountStore, pattern = /^doubao_.*\.json$/i } = {}) {
  if (state.running) return { ok: false, error: '已有导入任务在运行', progress: state };
  const scanDir = dir ? path.resolve(dir) : COOKIE_DIR;

  let targets = [];
  if (Array.isArray(files) && files.length) {
    targets = files.map((f) => path.resolve(f)).filter((f) => f.endsWith('.json'));
  } else {
    try {
      targets = fs.readdirSync(scanDir)
        .filter((f) => pattern.test(f))
        .map((f) => path.join(scanDir, f));
    } catch (e) {
      return { ok: false, error: `扫描目录失败：${e.message}` };
    }
  }

  state = emptyProgress();
  state.running = true;
  state.total = targets.length;
  state.startedAt = Date.now();
  writeProgress();
  log(`任务启动：共 ${targets.length} 个 CK 文件，串行验活，每号独立 profile`);

  const job = (async () => {
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (state.stopRequested) { log('收到停止请求，本轮中止'); break; }
        const file = targets[i];
        const base = path.basename(file);
        state.current = base;
        state.done = i + 1;
        const meta = parseFileName(file);
        let raw;
        try { raw = await fsp.readFile(file, 'utf8'); } catch (e) {
          state.failed += 1;
          state.results.push({ file: base, status: 'read_error', error: e.message });
          log(`[${i + 1}/${targets.length}] ${base} 读取失败：${e.message}`);
          await writeProgress();
          continue;
        }
        const cookies = parseCookies(raw);
        if (!cookies) {
          state.noSession += 1;
          state.results.push({ file: base, status: 'no_session', error: '无 sessionid' });
          log(`[${i + 1}/${targets.length}] ${base} 跳过（无 sessionid）`);
          await writeProgress();
          continue;
        }
        // 验活
        log(`[${i + 1}/${targets.length}] ${base} 验活中（phone=${meta.phone || '-'}）…`);
        const vr = await verifyOne({ cookies, phone: meta.phone, fileIndex: i });
        if (!vr.valid) {
          state.invalid += 1;
          state.results.push({ file: base, status: 'invalid', error: vr.error });
          log(`[${i + 1}/${targets.length}] ${base} 验活失败，不入库：${vr.error}`);
          await writeProgress();
          continue;
        }
        // 验活通过 → 入库（deferSave，最后统一 save）
        const name = (vr.info.name || vr.info.screen_name || meta.phone || base.replace(/\.json$/i, '')).slice(0, 60);
        try {
          const res = await accountStore.importCookies(vr.liveCookies, {
            name,
            cookieFile: path.relative(RUNTIME_DIR, file),
            phone: meta.phone,
            com: meta.com,
            loginMethod: 'ck_import',
            profileDir: path.join(PROFILES_ROOT, meta.phone ? `ck-${meta.phone}` : `ck-${i}`),
            deferSave: true,
          });
          if (res.merged) {
            state.dup += 1;
            state.results.push({ file: base, status: 'merged', id: res.id, name });
            log(`[${i + 1}/${targets.length}] ${base} 验活通过，合并已有账号`);
          } else {
            state.valid += 1;
            state.results.push({ file: base, status: 'imported', id: res.id, name });
            log(`[${i + 1}/${targets.length}] ${base} 验活通过，新增入库：${name}`);
          }
        } catch (e) {
          state.failed += 1;
          state.results.push({ file: base, status: 'save_error', error: e.message });
          log(`[${i + 1}/${targets.length}] ${base} 入库失败：${e.message}`);
        }
        await writeProgress();
      }
      // 统一落库一次（避免 N 次全量写）
      await accountStore.save();
      log(`统一落库完成。汇总：新增 ${state.valid}，合并 ${state.dup}，失效 ${state.invalid}，无session ${state.noSession}，失败 ${state.failed}`);
    } catch (err) {
      log(`任务异常：${err && err.stack || err}`);
      // 异常也尽量把内存里的账号落库
      try { await accountStore.save(); } catch { /* ignore */ }
    } finally {
      state.running = false;
      state.stopRequested = false;
      state.current = '';
      state.finishedAt = Date.now();
      await writeProgress();
      runningJob = null;
    }
  })();
  runningJob = job;
  return { ok: true, total: targets.length, progress: state };
}

function stopImport() {
  if (!state.running) return { ok: false, error: '当前没有运行中的导入任务' };
  state.stopRequested = true;
  log('已请求停止（当前 CK 验活完成后中止）');
  writeProgress();
  return { ok: true };
}

function getProgress() {
  // 从磁盘读，保证重启/多进程视角一致；内存态作为兜底
  try {
    const disk = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
    return disk && typeof disk === 'object' ? disk : state;
  } catch {
    return state;
  }
}

module.exports = { startImport, stopImport, getProgress, emptyProgress, PROGRESS_FILE };
