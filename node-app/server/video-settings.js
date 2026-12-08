'use strict';

/**
 * 视频管线系统设置：落 dl_settings（key = video_pipeline），页面可改、即时生效。
 *
 * 覆盖四类参数：
 *   - 调度：无资源（账号/配额）时的等待时长、生成失败换号上限、账号冷却时长；
 *   - 日志：是否只记关键信息、保留条数上限；
 *   - 链路：走对话链路（chat/completion）还是画布链路（canvas tool/exec）；
 *   - 画布：模型、时长、比例、参考素材开关、轮询间隔与超时。
 * 所有读取方（VideoTaskStore / VideoGenerator）都通过 get() 惰性取值，
 * 因此改设置不需要重启服务，下一次调度/写日志即生效。
 */

const SETTING_KEY = 'video_pipeline';

/** 默认值：与 2026-12-05 用户口径一致（等 20 分钟、最多失败 3 次、只记关键日志）。 */
const DEFAULTS = Object.freeze({
  maxSwitchAttempts: 3,       // 生成失败后最多换几个号尝试
  resourceWaitMinutes: 20,    // 没有可用资源时进入「待调度」等待多久再试
  accountCooldownMinutes: 30, // 限流/风控类错误的账号冷却时长（默认 30 分钟，冷却后对话通道先做轻量复检再接单）
  quotaCooldownMinutes: 15,   // 豆包回「额度已用完」时的冷却时长（额度以每天 2 条免费为准，不采信原文里的恢复时间）
  conciseLogs: true,          // true = 只记关键日志；false = 记录每次阶段流转与进度
  logLimit: 60,               // 单任务日志保留条数上限

  // ---- 链路选择（默认纯画布链路，不降级撞 /chat/completion 对话接口防机房风控）----
  chain: 'canvas',            // canvas（纯画布，不走对话）| canvas-first | conversation
  // ---- 画布链路参数（2026-12-06 抓包实证的取值）----
  canvasModel: 'seedance_v2.0',
  canvasDuration: 15,         // 秒
  canvasRatio: '16:9',
  canvasUseRefImage: true,    // 任务带参考图时是否上送到画布
  canvasUseRefVideo: true,    // 任务带参考视频时是否上送到画布
  canvasUseRefAudio: true,    // 任务带参考音频时是否自动转 MP4 走参考视频通道上送
  canvasPollIntervalSec: 10,  // 轮询 doc/get 间隔
  canvasPollTimeoutSec: 900,  // 单任务最长等待出片
});

/** 归一化规则：整数区间 + 布尔 + 枚举；非法值回落到默认，避免脏数据把调度搞崩。 */
const SPEC = {
  maxSwitchAttempts: { min: 1, max: 30 },
  resourceWaitMinutes: { min: 1, max: 1440 },
  accountCooldownMinutes: { min: 1, max: 10080 },
  quotaCooldownMinutes: { min: 1, max: 1440 },
  logLimit: { min: 10, max: 200 },
  canvasDuration: { min: 1, max: 60 },
  canvasPollIntervalSec: { min: 3, max: 120 },
  canvasPollTimeoutSec: { min: 60, max: 3600 },
};

const ENUMS = {
  chain: ['canvas-first', 'canvas', 'conversation'],
  canvasRatio: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
};

const BOOLS = ['conciseLogs', 'canvasUseRefImage', 'canvasUseRefVideo', 'canvasUseRefAudio'];

function normalize(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = { ...DEFAULTS };
  for (const [key, rule] of Object.entries(SPEC)) {
    const n = Number(src[key]);
    if (!Number.isFinite(n)) continue;
    out[key] = Math.min(rule.max, Math.max(rule.min, Math.round(n)));
  }
  for (const [key, allowed] of Object.entries(ENUMS)) {
    if (allowed.includes(src[key])) out[key] = src[key];
  }
  for (const key of BOOLS) {
    if (typeof src[key] === 'boolean') out[key] = src[key];
    else if (src[key] === 'true' || src[key] === 'false') out[key] = src[key] === 'true';
  }
  // 模型名：只允许字母数字点下划线短横，防注入到命令行
  if (typeof src.canvasModel === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(src.canvasModel)) {
    out.canvasModel = src.canvasModel;
  }
  return out;
}

class VideoSettings {
  constructor({ db, logger = () => {} } = {}) {
    this.db = db;
    this.logger = logger;
    this.value = { ...DEFAULTS };
    this.listeners = new Set();
    this.loaded = false;
  }

  /** 启动时从库里读一次；读失败用默认值，不阻断服务启动。 */
  async load() {
    try {
      const raw = await this.db.getSetting(SETTING_KEY, null);
      if (raw) this.value = normalize(raw);
      this.loaded = true;
    } catch (e) {
      this.logger(`[video-settings] 读取失败，使用默认值：${e.message}`);
    }
    return this.value;
  }

  get() {
    return this.value;
  }

  /** 合并保存：只接受白名单字段，非法值被 normalize 夹回合法区间。 */
  async update(patch = {}) {
    const next = normalize({ ...this.value, ...(patch && typeof patch === 'object' ? patch : {}) });
    this.value = next;
    try {
      await this.db.setSetting(SETTING_KEY, next);
    } catch (e) {
      this.logger(`[video-settings] 保存失败（内存已生效）：${e.message}`);
      throw e;
    }
    for (const fn of this.listeners) {
      try { fn(next); } catch { /* 监听器异常不影响保存 */ }
    }
    this.logger(`[video-settings] 已更新：${JSON.stringify(next)}`);
    return next;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

module.exports = { VideoSettings, DEFAULTS, SPEC, ENUMS, BOOLS, normalize, SETTING_KEY };
