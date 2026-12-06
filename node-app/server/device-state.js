'use strict';

/**
 * 每手机号持久化设备指纹（对齐 LarkBridge「飞书验证码登录」的 device_state.txt 模式）：
 *
 *   - loadDeviceState(phone)  ≈ LoadDeviceState：文件存在则原样加载，设备身份跨次稳定
 *   - （内部生成）            ≈ SaveDeviceState：首次使用时生成并落盘
 *   - resetDeviceState(phone) ≈ ResetDevice：删除状态文件，下次调用 load 重新生成
 *
 * 状态字段：
 *   device_id / install_id —— 19 位纯数字（与真实设备 ID 同形态），每手机号独立
 *   front_uuid             —— 客户端 UUID
 *   dpop                   —— EC P-256 JWK（含私钥 d），DPoP proof 使用与设备绑定的固定密钥
 *
 * 文件：{stateDir}/device_state_{纯手机号}.txt（JSON 明文缓存，便于人工检查/删除）
 *
 * 存储分层：远程 PG dl_device_states 表为主存储（换机迁移/集中备份只需 DB），
 *           本地文件为缓存。index.js 启动时通过 setDeviceStore 注入 db；
 *           未注入时退化为纯文件模式（行为与旧版一致）。
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const STATE_DIR = process.env.FEISHU_DEVICE_STATE_DIR
  || path.join(__dirname, '..', 'device_states');

// 模块级存储后端：{ get(phone, kind) -> state|null, save(phone, state, kind), remove(phone, kind) }
let deviceStore = null;

/** 注入数据库存储后端（index.js 启动时调用一次）。 */
function setDeviceStore(store) {
  deviceStore = store && typeof store.get === 'function' ? store : null;
}

/** 读取数据库中的设备状态（供其他模块如网页注册链路复用同一张表）。 */
async function getStored(phone, kind = 'app') {
  if (!deviceStore) return null;
  return deviceStore.get(phone, kind).catch(() => null);
}

/** 写入数据库中的设备状态。 */
async function putStored(phone, data, kind = 'app') {
  if (!deviceStore) return false;
  return deviceStore.save(phone, data, kind).catch(() => false);
}

/** 删除数据库中的设备状态。 */
async function removeStored(phone, kind = 'app') {
  if (!deviceStore) return false;
  return deviceStore.remove(phone, kind).catch(() => false);
}

const normPhone = (phone) => String(phone || '').replace(/\D/g, '') || 'default';

const fileFor = (phone, dir) =>
  path.join(dir || STATE_DIR, `device_state_${normPhone(phone)}.txt`);

/** 生成 19 位纯数字 ID（首位非 0，形态与真实 device_id / install_id 一致）。 */
function genNumericId() {
  let s = String(1 + Math.floor(Math.random() * 9));
  for (let i = 0; i < 18; i++) s += Math.floor(Math.random() * 10);
  return s;
}

/** 生成全新设备状态（含 DPoP P-256 密钥对）。 */
async function generateState() {
  const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  // 私钥 JWK（含 d）用于签 proof；公钥部分（x/y）内嵌进 DPoP header
  const privJwk = await crypto.webcrypto.subtle.exportKey('jwk', privateKey);
  const pubJwk = await crypto.webcrypto.subtle.exportKey('jwk', publicKey);
  return {
    device_id: genNumericId(),
    install_id: genNumericId(),
    front_uuid: crypto.randomUUID(),
    dpop: { kty: 'EC', crv: 'P-256', x: pubJwk.x, y: pubJwk.y, d: privJwk.d },
    created_at: Date.now(),
  };
}

/** 加载（优先级：文件缓存 → 数据库 → 生成）。始终返回一个可用的状态对象。 */
async function loadDeviceState(phone, dir) {
  const file = fileFor(phone, dir);
  // 1) 文件缓存
  try {
    const raw = await fs.readFile(file, 'utf8');
    const state = JSON.parse(raw);
    if (state && state.device_id && state.dpop?.d) {
      // 缓存命中：回写 DB（首次启动/迁移场景补齐），失败不影响使用
      if (deviceStore) await deviceStore.save(phone, state, 'app').catch(() => {});
      return state;
    }
  } catch {
    /* 不存在或损坏 → 走 DB */
  }
  // 2) 数据库主存储
  if (deviceStore) {
    const stored = await deviceStore.get(phone, 'app').catch(() => null);
    if (stored && stored.device_id && stored.dpop?.d) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(stored, null, 2), 'utf8').catch(() => {});
      return stored;
    }
  }
  // 3) 生成全新设备：文件 + DB 双写
  const state = await generateState();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(state, null, 2), 'utf8');
  if (deviceStore) await deviceStore.save(phone, state, 'app').catch(() => {});
  return state;
}

/** ResetDevice：删除文件缓存 + 数据库记录，下次加载会重新生成全新设备。 */
async function resetDeviceState(phone, dir) {
  let removed = false;
  try {
    await fs.unlink(fileFor(phone, dir));
    removed = true;
  } catch {
    /* 文件不存在 */
  }
  if (deviceStore) {
    try {
      await deviceStore.remove(phone, 'app');
      removed = true;
    } catch {
      /* DB 删除失败不阻塞 */
    }
  }
  return removed;
}

/** 启动期迁移：把已存在的文件缓存全量同步进 DB（幂等，只补缺）。 */
async function syncDeviceStatesToDb(dir) {
  if (!deviceStore) return 0;
  let n = 0;
  try {
    const base = dir || STATE_DIR;
    const files = (await fs.readdir(base)).filter((f) => /^device_state_\d+\.txt$/.test(f));
    const list = [];
    for (const f of files) {
      const phone = f.replace(/^device_state_/, '').replace(/\.txt$/, '');
      try {
        const state = JSON.parse(await fs.readFile(path.join(base, f), 'utf8'));
        if (state && state.device_id) list.push({ phone, data: state, kind: 'app' });
      } catch { /* 单个文件损坏跳过 */ }
    }
    if (!list.length) return 0;
    // 批量写：逐号 save 是 N 次往返（远程 PG 每次 60~300ms，127 个号就是 10~40s）
    if (typeof deviceStore.saveMany === 'function') {
      n = await deviceStore.saveMany(list);
    } else {
      for (const item of list) {
        await deviceStore.save(item.phone, item.data, item.kind);
        n += 1;
      }
    }
  } catch { /* 目录不存在 */ }
  return n;
}

module.exports = {
  loadDeviceState,
  resetDeviceState,
  syncDeviceStatesToDb,
  setDeviceStore,
  getStored,
  putStored,
  removeStored,
  STATE_DIR,
};
