import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Image,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleFilled,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  EyeOutlined,
  FileImageOutlined,
  HourglassOutlined,
  InboxOutlined,
  LoadingOutlined,
  MinusCircleOutlined,
  PlayCircleFilled,
  PlusOutlined,
  ReloadOutlined,
  SoundOutlined,
  StopOutlined,
  SyncOutlined,
  ThunderboltOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import { fmtDuration, fmtFull, fmtRelative, fmtShort, fmtTime } from './videoTaskTime.js';
import { StatsRow, SectionHeader } from './ui.jsx';

const { Text, Paragraph } = Typography;

/** 服务端分页：默认每页条数与可选页大小（后端单页上限 50）。 */
const DEFAULT_PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = [10, 20, 50];

const IMG_MAX_BYTES = 2 * 1024 * 1024;
const IMG_MAX_DIM = 2560;
const MEDIA_MAX_BYTES = 5 * 1024 * 1024;

function guessMaterialType(name = '', mime = '') {
  const n = name.toLowerCase();
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/i.test(n)) return 'video';
  if (mime.startsWith('audio/') || /\.(mp3|wav|m4a|aac|flac|ogg|wma)$/i.test(n)) return 'audio';
  return 'image';
}

async function sha256HexPrefix(blob) {
  try {
    const buf = await blob.arrayBuffer();
    const hashBuf = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
  } catch {
    return `${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 10)}`;
  }
}

async function compressImageInBrowser(file) {
  try {
    const bmp = await createImageBitmap(file);
    const { width, height } = bmp;
    if (file.size <= IMG_MAX_BYTES && Math.max(width, height) <= IMG_MAX_DIM) {
      bmp.close?.();
      return { blob: file, name: file.name, compressed: false };
    }
    const baseRatio = Math.min(1, IMG_MAX_DIM / Math.max(width, height));
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    for (const scale of [1, 0.85, 0.72, 0.6]) {
      const w = Math.max(64, Math.round(width * baseRatio * scale));
      const h = Math.max(64, Math.round(height * baseRatio * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bmp, 0, 0, w, h);
      for (const q of [0.9, 0.82, 0.74, 0.65, 0.55]) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', q));
        if (blob && blob.size <= IMG_MAX_BYTES) {
          bmp.close?.();
          const outName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
          return { blob, name: outName, compressed: true };
        }
      }
    }
    bmp.close?.();
  } catch { /* fallback raw */ }
  return { blob: file, name: file.name, compressed: false };
}

async function uploadMaterialSmart(file) {
  const type = guessMaterialType(file.name, file.type || '');
  let payloadBlob = file;
  let uploadName = file.name;
  let clientCompressed = false;

  if (type === 'image') {
    const r = await compressImageInBrowser(file);
    payloadBlob = r.blob;
    uploadName = r.name;
    clientCompressed = r.compressed;
  }

  // 图片 ≤2MB 或 音视频 ≤5MB：直接拿雨云 OSS 预签名，浏览器直传 OSS，不走服务器带宽与内存
  const canDirectOss = (type === 'image' && payloadBlob.size <= IMG_MAX_BYTES)
    || (type !== 'image' && payloadBlob.size <= MEDIA_MAX_BYTES);
  if (canDirectOss) {
    try {
      const sha256 = await sha256HexPrefix(payloadBlob);
      const presignResp = await fetch('/api/materials/presign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha256, filename: uploadName, type, size: payloadBlob.size }),
      });
      const presign = await presignResp.json();
      if (presignResp.ok && presign.ok && presign.directUpload && presign.putUrl) {
        const putResp = await fetch(presign.putUrl, {
          method: 'PUT',
          body: payloadBlob,
        });
        if (putResp.ok) {
          return {
            ok: true,
            type: presign.type || type,
            name: presign.name || uploadName,
            url: presign.getUrl,
            size: payloadBlob.size,
            originalSize: file.size,
            compressed: clientCompressed,
            directOss: true,
          };
        }
      }
    } catch { /* 直传异常时自动回退服务端压缩+中转 */ }
  }

  // 兜底（如 >5MB 的视频/音频需服务端 ffmpeg 压到 ≤5MB，或浏览器直传 OSS 不通时）
  const resp = await fetch(`/api/materials/upload?filename=${encodeURIComponent(uploadName)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: payloadBlob,
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) throw new Error(data.error || `上传失败：${file.name}`);
  return { ...data, compressed: data.compressed || clientCompressed, originalSize: file.size };
}

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('无法连接本地服务，请确认后端已启动');
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`服务返回异常（HTTP ${res.status}）`);
  }
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('qora-auth-expired'));
  }
  if (!data.ok) throw new Error(data.error || '请求失败');
  return data;
}

// ---------- 展开详情：按需加载 + 缓存 ----------
// 列表接口只返回摘要（不含 prompt/materials/logs/stageHistory/error），
// 展开行 / 详情抽屉才按 id 调 GET /api/video-tasks/:id 拉详情。
const DETAIL_TTL = 15_000; // 缓存有效期：任务运行中日志会增长，过期后再次展开才重拉
const detailCache = new Map(); // id -> { status: 'loading'|'loaded'|'error', data, error, at, inflight }
const detailListeners = new Set();
const notifyDetail = () => detailListeners.forEach((fn) => fn());
const invalidateTaskDetail = (id) => {
  detailCache.delete(id);
  notifyDetail();
};

/** 拉取单条详情；缓存命中复用，进行中的请求共享同一个 Promise，避免并发重复请求。 */
async function fetchTaskDetail(id, force = false) {
  const now = Date.now();
  const hit = detailCache.get(id);
  if (!force && hit && hit.status === 'loaded' && now - hit.at < DETAIL_TTL) return hit.data;
  if (hit && hit.status === 'loading' && hit.inflight) return hit.inflight;
  const inflight = (async () => {
    try {
      const res = await api(`/api/video-tasks/${encodeURIComponent(id)}`);
      detailCache.set(id, { status: 'loaded', data: res.task, error: null, at: Date.now(), inflight: null });
      notifyDetail();
      return res.task;
    } catch (err) {
      detailCache.set(id, { status: 'error', data: null, error: err.message, at: now, inflight: null });
      notifyDetail();
      throw err;
    }
  })();
  detailCache.set(id, { status: 'loading', data: hit?.data ?? null, error: null, at: now, inflight });
  notifyDetail();
  return inflight;
}

/** 订阅某个任务的详情状态；id 变化且无有效缓存/进行中请求时才发起加载。 */
function useTaskDetailEntry(id) {
  const [, forceRender] = useState(0);
  useEffect(() => {
    const listener = () => forceRender((n) => n + 1);
    detailListeners.add(listener);
    return () => detailListeners.delete(listener);
  }, []);
  const entry = id != null ? detailCache.get(id) : null;
  useEffect(() => {
    if (id == null) return;
    const hit = detailCache.get(id);
    const fresh = hit && hit.status === 'loaded' && Date.now() - hit.at < DETAIL_TTL;
    if (fresh || (hit && hit.status === 'loading')) return; // 已缓存/加载中不重复请求
    fetchTaskDetail(id).catch(() => {}); // 失败状态由 entry.error 呈现
  }, [id]);
  return entry;
}

/** 对外固定状态；内部阶段/状态统一映射到这几项，不再展示其他口径。 */
const STATUS_META = {
  unassigned: { text: '待分配', color: 'geekblue', icon: <ClockCircleOutlined /> },
  queued: { text: '排队中', color: 'default', icon: <ClockCircleOutlined /> },
  pending: { text: '待调度', color: 'warning', icon: <HourglassOutlined /> },
  material: { text: '素材提交', color: 'blue', icon: <FileImageOutlined /> },
  generating: { text: '生成中', color: 'processing', icon: <SyncOutlined spin /> },
  archived: { text: '成片归档', color: 'gold', icon: <InboxOutlined /> },
  success: { text: '成功', color: 'success', icon: <CheckCircleFilled /> },
  failed: { text: '失败', color: 'error', icon: <CloseCircleFilled /> },
  canceled: { text: '已取消', color: 'default', icon: <StopOutlined /> },
};

/** 内部阶段 + 原始状态 → 对外固定状态，与后端 viewStatus 映射保持一致。 */
function viewStatusOf(task) {
  if (!task) return 'queued';
  if (task.status === 'canceled') return 'canceled';
  // 后端已输出统一状态，优先直接采用；本地映射仅作为旧数据/离线兼容。
  if (Object.prototype.hasOwnProperty.call(STATUS_META, task.viewStatus)) return task.viewStatus;
  if (task.status === 'failed') return 'failed';
  if (task.status === 'success') return 'success';
  if (task.status === 'unassigned' || task.stage === 'unassigned') return 'unassigned';
  // 待调度优先：waiting 可能停在任意阶段之后。
  if (task.status === 'waiting' || task.stage === 'waiting') return 'pending';
  if (task.status === 'paused') return 'queued';
  switch (task.stage) {
    case 'script':
    case 'prepare':
      return 'material';
    case 'generating':
      return 'generating';
    case 'post':
    case 'review':
      return 'archived';
    case 'done':
      return 'success';
    default:
      return 'queued';
  }
}

/** 失败原因：优先结构化 error，其次最近一条错误日志，避免只显示「失败」而无细节。 */
function failureReasonOf(task) {
  if (!task) return '';
  if (task.error) return task.error;
  const logs = task.logs || [];
  const lastError = [...logs].reverse().find((log) => log.level === 'error' || log.level === 'failed');
  return lastError?.message || '';
}

const STAGE_TONE = {
  unassigned: '#4f46e5',
  queued: '#8e9199',
  waiting: '#d48806',
  script: '#555dce',
  prepare: '#7177ea',
  generating: '#8e5bff',
  post: '#c25bd6',
  review: '#e0a106',
  done: '#43a56c',
  failed: '#d7382f',
};

const MATERIAL_ICON = {
  image: <FileImageOutlined />,
  audio: <ThunderboltOutlined />,
  video: <VideoCameraOutlined />,
};

const MATERIAL_TEXT = { image: '图片', audio: '音频', video: '视频' };

function StagePill({ task, stageMeta }) {
  const meta = stageMeta.get(task.stage) || {};
  const tone = STAGE_TONE[task.stage] || '#8e9199';
  return (
    <span className="vt-stage" style={{ '--tone': tone }}>
      <span className="vt-stage-dot" aria-hidden="true" />
      <span className="vt-stage-name">{stageName(task.stage)}</span>
      {task.stage !== 'failed' ? (
        <span className="vt-stage-step">
          {task.stageOrder}/{task.stageTotal}
        </span>
      ) : (
        <span className="vt-stage-step">异常</span>
      )}
    </span>
  );
}

function Thumb({ task }) {
  if (task.thumbnailUrl) {
    return <img className="vt-thumb" src={task.thumbnailUrl} alt={`${task.title} 缩略图`} loading="lazy" />;
  }
  const tone = STAGE_TONE[task.stage] || '#8e9199';
  return (
    <span className="vt-thumb vt-thumb-empty" style={{ '--tone': tone }} aria-hidden="true">
      {task.stage === 'failed' ? <CloseCircleFilled /> : <VideoCameraOutlined />}
    </span>
  );
}

/**
 * 素材内联预览网格：
 *  - 图片：直接渲染缩略图，支持 Antd PreviewGroup 点击放大/左右切换；
 *  - 视频：采用 #t=0.1 + preload="metadata" 直接展示首帧，点击页内播放器播放；
 *  - 音频：主流内联 <audio controls preload="metadata">，无需弹窗直接试听。
 */
function MaterialPreviewGrid({ materials = [], onPlayVideo, onRemove }) {
  if (!materials || !materials.length) return null;
  const detectType = (m) => {
    const t = String(m?.type || '').toLowerCase();
    if (t === 'video' || t === 'audio' || t === 'image') return t;
    const u = String(m?.url || m?.name || '').toLowerCase();
    if (/\.(mp4|mov|webm|mkv)(\?|#|$)/.test(u)) return 'video';
    if (/\.(mp3|wav|m4a|aac|flac|ogg)(\?|#|$)/.test(u)) return 'audio';
    return 'image';
  };
  const images = [];
  const videos = [];
  const audios = [];
  materials.forEach((m, idx) => {
    if (!m || (!m.url && !m.name)) return;
    const kind = detectType(m);
    const item = { ...m, kind, _idx: idx };
    if (kind === 'video') videos.push(item);
    else if (kind === 'audio') audios.push(item);
    else images.push(item);
  });

  return (
    <div className="vt-mat-preview-wrap">
      {(images.length > 0 || videos.length > 0) && (
        <Image.PreviewGroup>
          <div className="vt-mat-grid">
            {images.map((m) => (
              <div className="vt-mat-card" key={`img-${m._idx}-${m.url || m.name}`}>
                {m.url ? (
                  <Image
                    src={m.url}
                    alt={m.name || '参考图'}
                    width="100%"
                    height="100%"
                    style={{ objectFit: 'cover' }}
                    loading="lazy"
                  />
                ) : (
                  <div className="vt-mat-empty"><FileImageOutlined /></div>
                )}
                <span className="vt-mat-badge">图</span>
                <span className="vt-mat-caption" title={m.name || m.url}>{m.name || '图片'}</span>
                {onRemove ? (
                  <button type="button" className="vt-mat-del" title="移除" onClick={() => onRemove(m._idx)}>×</button>
                ) : null}
              </div>
            ))}
            {videos.map((m) => {
              const firstFrameSrc = m.url ? (m.url.includes('#') ? m.url : `${m.url}#t=0.1`) : '';
              return (
                <div className="vt-mat-card vt-mat-video-card" key={`vid-${m._idx}-${m.url || m.name}`}>
                  {firstFrameSrc ? (
                    <button
                      type="button"
                      className="vt-mat-video-btn"
                      title={`点击在线播放：${m.name || '参考视频'}`}
                      onClick={() => onPlayVideo?.(m.url, m.name || '参考视频')}
                    >
                      <video src={firstFrameSrc} preload="metadata" muted playsInline />
                      <span className="vt-mat-play-icon"><PlayCircleFilled /></span>
                    </button>
                  ) : (
                    <div className="vt-mat-empty"><VideoCameraOutlined /></div>
                  )}
                  <span className="vt-mat-badge video">视频</span>
                  <span className="vt-mat-caption" title={m.name || m.url}>{m.name || '视频'}</span>
                  {onRemove ? (
                    <button type="button" className="vt-mat-del" title="移除" onClick={() => onRemove(m._idx)}>×</button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </Image.PreviewGroup>
      )}

      {audios.length > 0 && (
        <div className="vt-mat-audio-list">
          {audios.map((m) => (
            <div className="vt-mat-audio-card" key={`aud-${m._idx}-${m.url || m.name}`}>
              <div className="vt-mat-audio-head">
                <SoundOutlined style={{ color: '#2563eb' }} />
                <span className="vt-mat-audio-name" title={m.name || m.url}>{m.name || '参考音频'}</span>
                <Tag color="purple" style={{ margin: 0, fontSize: 11 }}>音频</Tag>
                {onRemove ? (
                  <Button type="text" size="small" danger onClick={() => onRemove(m._idx)}>移除</Button>
                ) : null}
              </div>
              {m.url ? (
                <audio className="vt-mat-audio-player" controls preload="metadata" src={m.url} />
              ) : (
                <Text type="secondary" style={{ fontSize: 12 }}>无音频地址</Text>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 「原片」列：优先取 CDN 原片（params.extra.oss.url），若本地归档则回落到 outputUrl；
 * 优先渲染 thumbnailUrl 封面图（轻量不缓冲），无封面时用 video preload=metadata 显示首帧，
 * 点击缩略图用页内播放器在线播放。
 */
function CdnFrameCell({ task, onPlay }) {
  const videoUrl = task.params?.extra?.oss?.url || task.outputUrl || '';
  const thumbUrl = task.thumbnailUrl || '';
  const [thumbFailed, setThumbFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setThumbFailed(false);
    setFailed(false);
  }, [videoUrl, thumbUrl]);
  if (!videoUrl) return <span className="vt-cell-muted" title="该任务尚无原片地址">—</span>;
  if (failed && (!thumbUrl || thumbFailed)) return <span className="vt-cell-muted" title={videoUrl}>链接已失效</span>;
  return (
    <button
      type="button"
      className="vt-cdn-frame"
      title="点击在线播放原片"
      aria-label="在线播放原片"
      onClick={() => onPlay(videoUrl, task.title, thumbUrl)}
    >
      {thumbUrl && !thumbFailed ? (
        <img src={thumbUrl} alt={`${task.title} 首帧`} loading="lazy" onError={() => setThumbFailed(true)} />
      ) : (
        <video src={videoUrl} preload="metadata" muted playsInline onError={() => setFailed(true)} />
      )}
      <span className="vt-cdn-frame-play"><PlayCircleFilled /></span>
    </button>
  );
}

function StatusTag({ task }) {
  const key = viewStatusOf(task);
  const meta = STATUS_META[key];
  return (
    <Tooltip title={`状态：${meta.text}`}>
      <Tag color={meta.color} className="vt-status" icon={meta.icon}>
        {meta.text}
      </Tag>
    </Tooltip>
  );
}

/** 列表状态单元格：失败时在状态下方直接展示具体失败原因；待调度时展示等待原因与重试时间。 */
function StatusCell({ task }) {
  const key = viewStatusOf(task);
  const retried = Number(task.retryCount) > 0;
  const reason = key === 'failed'
    ? failureReasonOf(task)
    : key === 'pending'
      ? `${task.waitingReason || '暂无可用资源'}${task.nextRetryAt ? ` · ${fmtShort(task.nextRetryAt)} 后重试` : ''}`
      : '';
  return (
    <div className="vt-status-cell">
      <span className="vt-status-tags">
        <StatusTag task={task} />
        {retried ? (
          <Tooltip title={`同一任务已重试 ${task.retryCount} 次（上限 ${task.maxRetries} 次），不产生新任务`}>
            <Tag className="vt-retry-tag">{`重试 ${task.retryCount}/${task.maxRetries}`}</Tag>
          </Tooltip>
        ) : null}
      </span>
      {reason ? (
        <Tooltip title={reason}>
          <span className="vt-fail-reason">{reason}</span>
        </Tooltip>
      ) : null}
    </div>
  );
}

/**
 * 模板化的自动编排说明很长且反复出现，展示时收敛成短句；
 * 完整原文通过 Tooltip / title 保留，不影响追溯。
 */
function shortNote(text) {
  const s = String(text || '');
  if (!s) return '';
  // 日志里的「进入「阶段」：xxx」「待调度：xxx」前缀属于冗余信息
  const body = s
    .replace(/^进入「[^」]+」：/, '')
    .replace(/^待调度[：:]\s*/, '')
    .trim();
  // 轨迹写「创建任务」、日志写「任务已创建，进入排队（模型 X）」——同一件事，统一成一句
  if (/^任务已创建/.test(body)) return '创建任务';
  if (/^自动脚本生成[：:]/.test(body)) return '自动生成分镜脚本';
  if (/^分镜\/素材准备[：:]/.test(body)) return body.replace(/^分镜\/素材准备[：:]\s*/, '');
  // 换号/等待时后端会写多种措辞，语义都是「没有可用账号」，统一成一句才能合并计数
  if (/没有可用配额的豆包账号/.test(body)) return '豆包账号配额已用完';
  if (/^连续\s*\d+\s*个账号均不可用/.test(body)) return '候选账号均不可用';
  if (body === '自动推进') return '';
  // 「第 N 次重试，重新排队」与轨迹里的「第 N 次重试」是同一件事
  return body.replace(/[，,]\s*重新排队$/, '');
}

/**
 * 核心事件流：把「阶段轨迹」和「运行日志」合成一条线。
 * 两栏原本内容高度重叠（同一次流转同时出现在轨迹和日志里），这里按文字去重：
 * 同一句话只留一行，保留更靠后的阶段与更近的时间，并累加次数；
 * 完整报文在后端 jsonl 里，不在页面上铺开。
 */
const STAGE_RANK = {
  queued: 0,
  waiting: 1,
  script: 2,
  prepare: 3,
  generating: 4,
  post: 5,
  review: 6,
  done: 7,
  archived: 8,
  canceled: 9,
  failed: 9,
};

function CoreTimeline({ task }) {
  const [expanded, setExpanded] = useState(false);
  const events = useMemo(() => {
    const out = [];
    const index = new Map();
    const push = (item) => {
      const text = shortNote(item.text);
      // 文字相同即视为同一件事（轨迹和日志会各写一遍，阶段名还可能不同）
      const key = text || `#${item.stage}`;
      const hit = index.get(key);
      if (hit) {
        if ((STAGE_RANK[item.stage] ?? 0) > (STAGE_RANK[hit.stage] ?? 0)) hit.stage = item.stage;
        // 同一次流转会被轨迹和日志各记一遍（时间几乎相同）→ 只保留一行，不计次数；
        // 真正间隔一段时间重复发生的事件（如反复换号）才累加 ×N。
        if (Math.abs(item.at - hit.at) > 3000) hit.count += item.count || 1;
        hit.at = Math.max(hit.at, item.at);
        if (item.level === 'error') hit.level = 'error';
        if (item.level === 'success') hit.level = 'success';
        return;
      }
      const next = { ...item, text, key, count: item.count || 1 };
      index.set(key, next);
      out.push(next);
    };
    for (const h of task.stageHistory || []) {
      push({
        stage: h.stage,
        at: Date.parse(h.at) || 0,
        text: h.note,
        count: h.count || 1,
        level: h.stage === 'failed' ? 'error' : 'step',
      });
    }
    for (const l of task.logs || []) {
      // 「进入「X」阶段」这类消息已经由轨迹表达，跳过避免同一件事出现两次
      if (/^进入「/.test(String(l.message || ''))) continue;
      push({
        stage: l.stage,
        at: Date.parse(l.at) || 0,
        text: l.message,
        count: l.count || 1,
        level: l.level || 'info',
      });
    }
    return out.sort((a, b) => b.at - a.at);
  }, [task]);

  if (!events.length) return <Text type="secondary">暂无关键节点</Text>;
  const shown = expanded ? events : events.slice(0, 8);
  return (
    <div className="vt-events-wrap">
      <ol className="vt-events">
        {shown.map((e, i) => (
          <li className={`vt-event vt-event-${e.level}`} key={`${e.key}-${i}`}>
            <span className="vt-event-dot" style={{ '--tone': STAGE_TONE[e.stage] || '#8e9199' }} aria-hidden="true" />
            <span className="vt-event-stage">{stageName(e.stage)}</span>
            {e.text ? (
              <Tooltip title={String(e.text)}>
                <span className="vt-event-text">{e.text}</span>
              </Tooltip>
            ) : null}
            {e.count > 1 ? <span className="vt-event-count">×{e.count}</span> : null}
            <span className="vt-event-time mono">{fmtShort(e.at)}</span>
          </li>
        ))}
      </ol>
      {events.length > 8 ? (
        <Button type="link" size="small" className="vt-more-btn" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : `展开全部 ${events.length} 个节点`}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * 时间轴/日志里的阶段名归一到对外状态，避免出现七个以上状态口径。
 * 阶段轨迹本身仍保留原始 note，便于追溯。
 */
const STAGE_TO_VIEW = {
  queued: 'queued',
  waiting: 'pending',
  script: 'material',
  prepare: 'material',
  generating: 'generating',
  post: 'archived',
  review: 'archived',
  done: 'success',
  failed: 'failed',
};

function stageName(key) {
  const viewKey = STAGE_TO_VIEW[key];
  return viewKey ? STATUS_META[viewKey].text : key;
}

/**
 * 首帧画面卡：用 <video preload="metadata"> 只加载首帧，不自动播放。
 * 加载失败（链接过期/跨域/无成品）显示占位，不阻塞其它信息。
 */
function FirstFrameCard({ label, url, hint }) {
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  // url 变化时重置状态（切换任务/刷新详情后重新探测）
  useEffect(() => {
    setFailed(false);
    setReady(false);
  }, [url]);
  return (
    <div className="vt-frame">
      <div className="vt-frame-head">
        <span className="vt-frame-label">{label}</span>
        {hint ? <span className="vt-frame-hint mono">{hint}</span> : null}
      </div>
      <div className="vt-frame-body">
        {url && !failed ? (
          <>
            <video
              className="vt-frame-video"
              src={url}
              preload="metadata"
              muted
              playsInline
              onLoadedData={() => setReady(true)}
              onError={() => setFailed(true)}
            />
            {!ready ? <span className="vt-frame-loading"><Spin size="small" /></span> : null}
          </>
        ) : (
          <span className="vt-frame-empty">
            {url ? '首帧加载失败（链接可能已过期）' : '暂无视频'}
          </span>
        )}
      </div>
    </div>
  );
}

/** CDN 原片 vs 归档成品 首帧对比；两者同源时只显示一张。 */
function FirstFrameCompare({ detail }) {
  const extra = detail.params?.extra || {};
  const cdnUrl = extra.oss?.url || '';
  const archivedUrl = detail.outputUrl || '';
  const cdnExpires = Number(extra.oss?.expiresAt) || 0;
  const wm = extra.watermark;
  // 归档成品优先用封面（去水印/下载阶段已生成），没有封面再用视频首帧
  const archivedHint = detail.resolution
    ? `${detail.resolution}${detail.durationSeconds ? ` · ${detail.durationSeconds}s` : ''}`
    : '';
  const cdnHint = cdnExpires
    ? `签名直链 · ${cdnExpires > Date.now() ? `${Math.ceil((cdnExpires - Date.now()) / 86_400_000)} 天后过期` : '已过期'}`
    : '签名直链';
  if (!cdnUrl && !archivedUrl) return null;
  const sameSource = Boolean(cdnUrl) && cdnUrl === archivedUrl;
  return (
    <div className="vt-frames">
      {cdnUrl ? <FirstFrameCard label="CDN 原片 · 首帧" url={cdnUrl} hint={cdnHint} /> : null}
      {archivedUrl && !sameSource ? (
        <FirstFrameCard
          label="归档成品 · 首帧"
          url={detail.thumbnailUrl || archivedUrl}
          hint={wm?.clean ? `已去水印${archivedHint ? ` · ${archivedHint}` : ''}` : archivedHint}
        />
      ) : null}
    </div>
  );
}

export default function VideoTasksView() {
  const { message } = AntApp.useApp();
  const [tasks, setTasks] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [stats, setStats] = useState({ total: 0, today: 0, byStatus: {}, byStage: {}, byViewStatus: {} });
  const [stages, setStages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [status, setStatus] = useState('all');
  const [stage, setStage] = useState('all');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [busy, setBusy] = useState('');
  const [detailId, setDetailId] = useState(null);
  // 页内在线播放源：不再用 window.open 打开 CDN 直链（会被浏览器当成下载）。
  const [player, setPlayer] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm();

  // 请求序号用于丢弃过期响应，避免翻页/筛选快速切换时旧结果覆盖新页。
  const requestSeq = useRef(0);

  const stageMeta = useMemo(() => new Map(stages.map((s) => [s.key, s])), [stages]);

  // 筛选已下沉到服务端，不再对已加载的窗口做二次过滤（否则翻页结果会错位）。
  const filterActive = Boolean(debouncedQ) || status !== 'all' || stage !== 'all';
  const resetFilters = () => {
    setQ('');
    setDebouncedQ('');
    setStatus('all');
    setStage('all');
  };

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 300);
    return () => clearTimeout(timer);
  }, [q]);

  const queryUrl = useCallback(
    (pageNo, size) => {
      const params = new URLSearchParams({
        limit: String(size),
        offset: String((pageNo - 1) * size),
      });
      if (debouncedQ) params.set('q', debouncedQ);
      // 工具栏的「状态」是对外状态（排队中/待调度/素材提交/…），必须走 viewStatus；
      // 直接当内部 status 列过滤会匹配不到 material/pending 这类派生状态。
      if (status !== 'all') params.set('viewStatus', status);
      if (stage !== 'all') params.set('stage', stage);
      return `/api/video-tasks?${params.toString()}`;
    },
    [debouncedQ, status, stage],
  );

  // 阶段元数据只在首次进入页面拉取一次，避免每次自动刷新重复查库
  useEffect(() => {
    api('/api/video-tasks/meta')
      .then((meta) => { if (meta?.stages) setStages(meta.stages); })
      .catch(() => {});
  }, []);

  /** 加载当前页（筛选、翻页、手动刷新、操作后重载都走这里）。 */
  const load = useCallback(
    async (silent = false) => {
      const seq = ++requestSeq.current;
      if (!silent) setLoading(true);
      setError('');
      try {
        const [list, statsInfo] = await Promise.all([
          api(queryUrl(page, pageSize)),
          api('/api/video-tasks/stats').catch(() => null), // 统计走单条聚合 SQL + 短缓存
        ]);
        if (seq !== requestSeq.current) return;
        setTasks(list.tasks || []);
        setTotal(Number(list.total) || 0);
        if (statsInfo) setStats(statsInfo);
      } catch (err) {
        if (seq === requestSeq.current) setError(err.message);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [queryUrl, page, pageSize],
  );

  /** 筛选变化时回到第一页，避免停留在越界页。 */
  useEffect(() => {
    setPage(1);
  }, [debouncedQ, status, stage]);

  useEffect(() => {
    load();
  }, [load]);

  /** 自动刷新只静默更新当前页，不打断用户翻页与操作。 */
  useEffect(() => {
    if (!autoRefresh) return undefined;
    const timer = setInterval(() => {
      if (!loading && !document.hidden) load(true);
    }, 8000);
    return () => clearInterval(timer);
  }, [autoRefresh, load, loading]);

  const runAction = async (key, fn, okText) => {
    setBusy(key);
    try {
      await fn();
      if (okText) message.success(okText);
      // 操作会改写日志/阶段轨迹，失效该任务的详情缓存后重载，避免详情显示旧数据。
      const idMatch = String(key).match(/-([^-]+)$/);
      if (idMatch && idMatch[1] !== 'seed') invalidateTaskDetail(idMatch[1]);
      await load(true);
    } catch (err) {
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const act = {
    retry: (task) =>
      runAction(`retry-${task.id}`, () => api(`/api/video-tasks/${task.id}/retry`, { method: 'POST', body: {} }), '已重新排队'),
    approve: (task) =>
      runAction(
        `review-${task.id}`,
        () => api(`/api/video-tasks/${task.id}/review`, { method: 'POST', body: { approved: true } }),
        '审核通过，任务完成',
      ),
    reject: (task) => {
      let note = '';
      Modal.confirm({
        title: `驳回：${task.title}`,
        content: (
          <Input.TextArea
            rows={3}
            placeholder="填写驳回原因，任务会退回「视频生成」"
            onChange={(e) => {
              note = e.target.value;
            }}
          />
        ),
        okText: '驳回',
        okButtonProps: { danger: true },
        onOk: () => {
          if (!note.trim()) {
            message.warning('请填写驳回原因');
            return Promise.reject(new Error('empty'));
          }
          return runAction(`reject-${task.id}`, () =>
            api(`/api/video-tasks/${task.id}/review`, { method: 'POST', body: { approved: false, note } }),
          );
        },
      });
    },
    fail: (task) => {
      let reason = '';
      Modal.confirm({
        title: `标记失败：${task.title}`,
        content: (
          <Input.TextArea
            rows={3}
            placeholder="填写失败原因（会写入任务日志，便于追溯）"
            onChange={(e) => {
              reason = e.target.value;
            }}
          />
        ),
        okText: '确认失败',
        okButtonProps: { danger: true },
        onOk: () => {
          if (!reason.trim()) {
            message.warning('请填写失败原因');
            return Promise.reject(new Error('empty'));
          }
          return runAction(`fail-${task.id}`, () =>
            api(`/api/video-tasks/${task.id}/fail`, { method: 'POST', body: { error: reason } }),
          );
        },
      });
    },
    cancel: (task) =>
      runAction(`cancel-${task.id}`, () =>
        api(`/api/video-tasks/${task.id}/cancel`, { method: 'POST', body: { reason: '手动取消' } }), '任务已取消'),
    remove: (task) =>
      runAction(
        `remove-${task.id}`,
        async () => {
          await api(`/api/video-tasks/${task.id}`, { method: 'DELETE' });
          setDetailId((cur) => (cur === task.id ? null : cur));
        },
        '任务已删除',
      ),
  };

  // 详情抽屉：打开时才按需加载完整详情；未加载完成前用列表摘要占位。
  const detailEntry = useTaskDetailEntry(detailId);
  const detailSummary = useMemo(() => tasks.find((t) => t.id === detailId) || null, [tasks, detailId]);
  const detail = (detailEntry?.status === 'loaded' ? detailEntry.data : null) || detailSummary;

  const totalCount = Number(stats.total) || 0;
  const successCount = Number(stats.byViewStatus?.success ?? stats.byStatus?.success) || 0;
  const failedCount = Number(stats.byViewStatus?.failed ?? stats.byStatus?.failed) || 0;
  const unassignedCount = Number(stats.byViewStatus?.unassigned ?? stats.byStatus?.unassigned) || 0;
  const pendingCount = Number(stats.byViewStatus?.pending) || 0;
  const inProgressCount = Number.isFinite(stats.inProgress)
    ? Number(stats.inProgress)
    : Math.max(0, totalCount - successCount - failedCount - unassignedCount);

  const onCreate = async () => {
    try {
      const values = await form.validateFields();
      setCreating(true);
      const res = await api('/api/video-tasks', {
        method: 'POST',
        body: {
          title: values.title,
          prompt: values.prompt,
          model: values.model,
          params: {
            ratio: values.ratio,
            duration: values.duration,
            resolution: values.resolution,
          },
          estimatedSeconds: (values.estimateMinutes || 0) * 60,
          materials: (values.materials || []).filter((m) => m && m.name),
        },
      });
      // 后端按「提示词 + 模型 + 参数」幂等：重复提交会合并到原任务，只累加重试次数。
      const merged = res && res.task && res.task.merged;
      if (merged) {
        const n = res.task.retryCount || 0;
        message.info(
          res.task.mergeReason === 'retry-limit'
            ? `同参数任务已达重试上限（${res.task.maxRetries} 次），已合并到 ${res.task.taskKey}`
            : `已存在同参数任务，合并为第 ${n} 次重试（未新建）`,
        );
      } else {
        message.success('任务已创建，进入排队');
      }
      setCreateOpen(false);
      form.resetFields();
      await load(true);
    } catch (err) {
      if (err?.errorFields) return; // 表单校验
      message.error(err.message);
    } finally {
      setCreating(false);
    }
  };

  // 在线播放：不再 window.open CDN 直链（浏览器会按附件下载），改为页内 <video> 播放。
  const openPlayer = (url, title, poster) => {
    if (!url) {
      message.warning('该任务暂无可在线播放的视频');
      return;
    }
    setPlayer({ url, title: title || '视频', poster: poster || '' });
  };

  const rowMenu = (task) => ({
    items: [
      {
        key: 'detail',
        icon: <EyeOutlined />,
        label: '查看详情',
        onClick: () => setDetailId(task.id),
      },
      {
        key: 'copy',
        icon: <CopyOutlined />,
        label: '复制任务ID',
        onClick: () => {
          navigator.clipboard?.writeText(task.taskKey);
          message.success(`已复制 ${task.taskKey}`);
        },
      },
      {
        key: 'fail',
        icon: <CloseCircleFilled />,
        label: '标记失败',
        disabled: ['success', 'failed', 'canceled'].includes(task.status),
        onClick: () => act.fail(task),
      },
      {
        key: 'cancel',
        icon: <StopOutlined />,
        label: '取消任务',
        disabled: ['success', 'failed', 'canceled'].includes(task.status),
        onClick: () => act.cancel(task),
      },
      { type: 'divider' },
      {
        key: 'delete',
        icon: <DeleteOutlined />,
        label: (['unassigned', 'queued', 'running', 'waiting', 'review'].includes(task.status) || ['generating', 'post', 'review'].includes(task.stage))
          ? '删除任务（请先取消）'
          : '删除任务',
        danger: true,
        disabled: ['unassigned', 'queued', 'running', 'waiting', 'review'].includes(task.status) || ['generating', 'post', 'review'].includes(task.stage),
        onClick: () => {
          Modal.confirm({
            title: `删除任务 ${task.taskKey}？`,
            content: '删除后无法恢复，任务日志与阶段轨迹会一并清除。',
            okText: '删除',
            okButtonProps: { danger: true },
            onOk: () => act.remove(task),
          });
        },
      },
    ],
  });

  const primaryAction = (task) => {
    if (task.status === 'failed' || task.status === 'canceled') {
      return (
        <Button
          size="small"
          type="primary"
          icon={<ReloadOutlined />}
          loading={busy === `retry-${task.id}`}
          disabled={!task.canRetry}
          onClick={() => act.retry(task)}
        >
          重试
        </Button>
      );
    }
    if (task.stage === 'review') {
      return (
        <Button
          size="small"
          type="primary"
          icon={<CheckCircleFilled />}
          loading={busy === `review-${task.id}`}
          onClick={() => act.approve(task)}
        >
          通过
        </Button>
      );
    }
    if (task.stage === 'done') {
      return (
        <Button size="small" icon={<PlayCircleFilled />} onClick={() => openPlayer(task.outputUrl, task.title, task.thumbnailUrl)}>
          播放
        </Button>
      );
    }
    // 阶段推进由服务端常驻编排自动完成：这里不再提供手动推进按钮。
    // 状态文字在「当前阶段 / 状态」列已有，操作列只放真正可点的按钮。
    return null;
  };

  const columns = [
    {
      title: '任务',
      key: 'task',
      width: 240,
      fixed: 'left',
      render: (_, task) => (
        <div className="vt-cell-main" style={{ cursor: 'pointer' }} onClick={() => setDetailId(task.id)}>
          <span className="vt-cell-title" title={`${task.taskKey} · ${task.title}`}>
            {task.title}
          </span>
          <span className="vt-cell-sub mono">
            {task.taskKey}
            {task.model ? ` · ${task.model}` : ''}
            {task.retryCount ? ` · 重试${task.retryCount}` : ''}
          </span>
        </div>
      ),
    },
    {
      // 豆包原片 = CDN 签名直链（params.extra.oss.url），只展示首帧，点击页内播放，不自动下载。
      title: '原片',
      key: 'cdnOriginal',
      width: 100,
      render: (_, task) => <CdnFrameCell task={task} onPlay={openPlayer} />,
    },
    {
      title: '执行账号',
      key: 'account',
      width: 155,
      render: (_, task) => {
        // 排队中/自动分配：账号要到生成阶段才落定，显示「待统一分配」而非空。
        if (!task.accountId) {
          const isUnassigned = task.status === 'unassigned' || task.stage === 'unassigned';
          return (
            <Tooltip title={isUnassigned && task.unassignedReason ? `未分配原因：${task.unassignedReason}` : ''}>
              <span className="vt-cell-muted">
                {isUnassigned ? (task.unassignedReason ? '等待资源' : '待统一分配') : '自动分配'}
              </span>
            </Tooltip>
          );
        }
        const name = task.accountName || `账号 ${String(task.accountId).slice(-6)}`;
        const phone = task.accountPhone;
        return (
          <div className="vt-cell-account">
            <span className="vt-cell-acct-name" title={name}>{name}</span>
            <span className="vt-cell-acct-phone mono">
              {phone || (task.accountFound === false ? '账号已删除' : '—')}
            </span>
          </div>
        );
      },
    },
    {
      title: '状态 / 进度',
      key: 'status',
      width: 175,
      render: (_, task) => (
        <div>
          <StatusCell task={task} />
          <Progress
            className="vt-progress"
            percent={task.progress}
            size="small"
            style={{ marginTop: 2 }}
            status={
              task.status === 'failed'
                ? 'exception'
                : task.status === 'success'
                  ? 'success'
                  : task.status === 'running'
                    ? 'active'
                    : 'normal'
            }
            strokeColor={task.status === 'failed' ? undefined : STAGE_TONE[task.stage]}
          />
        </div>
      ),
    },
    {
      title: '耗时 / 等待',
      key: 'elapsed',
      width: 124,
      render: (_, task) => {
        const isWaiting = ['unassigned', 'waiting'].includes(task.status) || ['unassigned', 'waiting'].includes(task.stage);
        const endWait = task.assignedAt > 0
          ? Number(task.assignedAt)
          : (task.startedAt ? Number(task.startedAt) : Date.now());
        const waitSec = task.createdAt
          ? Math.max(0, Math.floor(((isWaiting ? Date.now() : endWait) - Number(task.createdAt)) / 1000))
          : 0;
        return (
          <div className="vt-cell-elapsed">
            {isWaiting ? (
              <span className="mono small" style={{ color: '#d97706', fontWeight: 600 }}>
                已等 {fmtDuration(waitSec)}
              </span>
            ) : (
              <span className="mono small">实际 {fmtDuration(task.actualSeconds || task.elapsedSeconds)}</span>
            )}
            <span className="vt-cell-sub mono">
              {isWaiting
                ? `预计 ${task.estimatedSeconds ? fmtDuration(task.estimatedSeconds) : '——'}`
                : `等待 ${fmtDuration(waitSec)}`}
            </span>
          </div>
        );
      },
    },
    {
      title: '更新时间',
      key: 'updatedAt',
      width: 172,
      render: (_, task) => (
        <Tooltip title={`${fmtRelative(task.updatedAt)} · 创建 ${fmtFull(task.createdAt)}`}>
          <span className="vt-cell-time mono">{fmtFull(task.updatedAt)}</span>
        </Tooltip>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 258,
      fixed: 'right',
      render: (_, task) => {
        const finished = ['success', 'failed', 'canceled'].includes(task.status);
        return (
          <Space size={4} className="vt-row-actions">
            {primaryAction(task)}
            <Button size="small" icon={<EyeOutlined />} onClick={() => setDetailId(task.id)}>
              详情
            </Button>
            <Button
              size="small"
              type="text"
              icon={<CopyOutlined />}
              title="复制任务ID"
              onClick={() => {
                navigator.clipboard?.writeText(task.taskKey);
                message.success(`已复制 ${task.taskKey}`);
              }}
            />
            {!finished ? (
              <Popconfirm
                title={`确认取消任务 #${task.id}？`}
                okText="确认取消"
                cancelText="保留"
                onConfirm={() => act.cancel(task)}
              >
                <Button
                  size="small"
                  type="text"
                  icon={<StopOutlined />}
                  title="取消任务"
                  loading={busy === `cancel-${task.id}`}
                />
              </Popconfirm>
            ) : null}
            <Dropdown menu={rowMenu(task)} trigger={['click']}>
              <Button size="small" type="text" icon={<DownOutlined />} aria-label="更多操作" />
            </Dropdown>
          </Space>
        );
      },
    },
  ];

  return (
    <div className="view-enter" key="view-video-tasks">
      <StatsRow
        items={[
          { value: totalCount, label: '任务总数', tone: 'accent' },
          { value: unassignedCount, label: '待分配', tone: unassignedCount > 0 ? 'busy' : '' },
          { value: inProgressCount, label: '进行中', tone: inProgressCount > 0 ? 'busy' : '' },
          { value: pendingCount, label: '待调度', warn: pendingCount > 0 },
          { value: successCount, label: '成功', tone: 'ok' },
          { value: failedCount, label: '失败', tone: failedCount > 0 ? 'bad' : '' },
          { value: stats.today || 0, label: '今日新增', tone: 'info' },
          {
            value: `${stats.fastQuota?.usedToday ?? 0}/${stats.fastQuota?.totalLimit ?? 0}`,
            label: '今日 Fast 已用/总数',
            tone: (stats.fastQuota?.remainingToday ?? 0) > 0 ? 'ok' : 'bad',
            hint: `今日 2.0 Fast 剩余 ${stats.fastQuota?.remainingToday ?? 0} 条（不含 2.5 专供会员号）`,
          },
          {
            value: stats.accountPool?.availableCount ?? 0,
            label: '目前可用账号',
            tone: (stats.accountPool?.availableCount ?? 0) > 0 ? 'ok' : 'bad',
            hint: `总有效 ${stats.accountPool?.activeTotal ?? 0} 个 · 今日额度满 ${stats.accountPool?.quotaExhaustedCount ?? 0} 个`,
          },
          {
            value: stats.accountPool?.coolingTotal ?? 0,
            label: '冷却中账号',
            warn: (stats.accountPool?.coolingTotal ?? 0) > 0,
            hint: `新号冷启动 ${stats.accountPool?.warmingUpCount ?? 0} · 风控/额度冷却 ${stats.accountPool?.riskCoolingCount ?? 0}`,
          },
        ]}
      />

      {error ? (
        <Alert
          className="vt-alert"
          type="error"
          showIcon
          message="任务列表加载失败"
          description={error}
          action={
            <Button size="small" icon={<ReloadOutlined />} onClick={() => load()}>
              重试
            </Button>
          }
        />
      ) : null}

      <section className="card vt-card">
        <SectionHeader
          icon={<VideoCameraOutlined />}
          title="任务列表"
          action={
            <Space wrap>
              <Switch
                checkedChildren="自动刷新"
                unCheckedChildren="已暂停刷新"
                checked={autoRefresh}
                onChange={setAutoRefresh}
              />
              <Button icon={<ReloadOutlined />} onClick={() => load()} loading={loading}>
                刷新
              </Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
                新建任务
              </Button>
            </Space>
          }
        />

        <div className="vt-toolbar">
          <Input.Search
            allowClear
            className="vt-search"
            placeholder="搜索标题 / 任务ID / 提示词"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <Segmented
            value={status}
            onChange={setStatus}
            options={[
              { label: '全部', value: 'all' },
              ...Object.entries(STATUS_META).map(([key, meta]) => ({ label: meta.text, value: key })),
            ]}
          />
          <span className="vt-count">
            {loading ? '加载中…' : `共 ${total} 个任务`}
          </span>
        </div>

        <div className="vt-table-host">
          <Table
            className="vt-table"
            rowKey="id"
            size="small"
            loading={{ spinning: loading, indicator: <Spin size="small" /> }}
            dataSource={tasks}
            columns={columns}
            scroll={{ x: 960 }}
            tableLayout="fixed"
            rowClassName={(task) => `vt-row vt-row-${task.status}`}
            pagination={{
              current: page,
              pageSize,
              total,
              showSizeChanger: { getPopupContainer: () => document.body },
              pageSizeOptions: PAGE_SIZE_OPTIONS,
              showQuickJumper: true,
              showTotal: (t, range) => `共 ${t} 个任务 · 当前 ${range[0]}-${range[1]}`,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            locale={{
              emptyText: loading ? (
                <div className="vt-empty-hint">正在加载首批任务…</div>
              ) : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={filterActive ? '没有符合筛选条件的任务' : '还没有视频任务，新建一条后会自动开始生成'}
                >
                  {filterActive ? (
                    <Button size="small" onClick={resetFilters}>
                      清除筛选
                    </Button>
                  ) : (
                    <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
                      新建任务
                    </Button>
                  )}
                </Empty>
              ),
            }}
          />
        </div>
      </section>

      <Drawer
        className="vt-drawer"
        width={680}
        open={Boolean(detailId)}
        onClose={() => setDetailId(null)}
        title={
          detail ? (
            <div className="vt-drawer-title">
              <span className="mono vt-drawer-key">{detail.taskKey}</span>
              <span className="vt-drawer-name" title={detail.title}>{detail.title}</span>
            </div>
          ) : null
        }
        destroyOnClose
      >
        {detail ? (
          <div className="vt-detail">
            {/* 概览：状态 / 阶段 / 进度只在这里出现一次，下面各区块不再重复 */}
            <div className="vt-hero">
              <div className="vt-hero-row">
                <StatusTag task={detail} />
                {detail.stage !== 'failed' && detail.stageTotal ? (
                  <span className="vt-hero-step mono">
                    第 {detail.stageOrder}/{detail.stageTotal} 步
                  </span>
                ) : null}
                <span className="vt-hero-pct mono">{Math.round(detail.progress || 0)}%</span>
              </div>
              <Progress
                className="vt-hero-progress"
                percent={Math.round(detail.progress || 0)}
                showInfo={false}
                status={viewStatusOf(detail) === 'failed' ? 'exception' : viewStatusOf(detail) === 'success' ? 'success' : 'active'}
                strokeColor={STAGE_TONE[detail.stage]}
              />
              <div className="vt-hero-meta mono">
                创建 {fmtFull(detail.createdAt)} · 耗时{' '}
                {fmtDuration(detail.actualSeconds || detail.elapsedSeconds)}
              </div>
            </div>

            {detailEntry?.status === 'loading' || (detailId != null && !detailEntry) ? (
              <Alert className="vt-detail-hint" type="info" showIcon message="正在加载任务详情…" />
            ) : detailEntry?.status === 'error' ? (
              <Alert
                className="vt-detail-hint"
                type="error"
                showIcon
                message="详情加载失败"
                description={detailEntry.error}
                action={
                  <Button size="small" icon={<ReloadOutlined />} onClick={() => fetchTaskDetail(detailId, true).catch(() => {})}>
                    重试
                  </Button>
                }
              />
            ) : null}

            {viewStatusOf(detail) === 'pending' ? (
              <Alert
                className="vt-fail-alert"
                type="warning"
                showIcon
                message="待调度：暂无可用资源（不算失败）"
                description={`${detail.waitingReason || '没有可用账号或配额'}${detail.nextRetryAt ? `；将在 ${fmtFull(detail.nextRetryAt)} 自动重新调度` : ''}`}
              />
            ) : null}

            {viewStatusOf(detail) === 'failed' ? (
              <Alert
                className="vt-fail-alert"
                type="error"
                showIcon
                message="失败原因"
                description={failureReasonOf(detail) || '任务标记失败，但未记录具体原因'}
              />
            ) : null}

            {detail.outputUrl ? (
              <section className="vt-block">
                <div className="vt-block-head">
                  <h4>成品视频</h4>
                  <span className="vt-block-hint mono">
                    {detail.resolution || '—'} · {detail.durationSeconds ? `${detail.durationSeconds}s` : '—'}
                  </span>
                </div>
                <div className="vt-preview">
                  <video
                    controls
                    preload="metadata"
                    poster={detail.thumbnailUrl || undefined}
                    src={detail.outputUrl}
                  />
                  <div className="vt-preview-bar">
                    <span className="mono small">成片已归档</span>
                    <Space size={6}>
                      <Button
                        size="small"
                        icon={<PlayCircleFilled />}
                        onClick={() => openPlayer(detail.outputUrl, detail.title, detail.thumbnailUrl)}
                      >
                        大屏播放
                      </Button>
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => {
                          navigator.clipboard?.writeText(detail.outputUrl);
                          message.success('已复制视频地址');
                        }}
                      >
                        复制直链
                      </Button>
                    </Space>
                  </div>
                </div>
              </section>
            ) : null}

            <section className="vt-block">
              <div className="vt-block-head">
                <h4>任务信息</h4>
              </div>
              <Descriptions
                className="vt-desc"
                size="small"
                column={2}
                bordered
                items={[
                  {
                    key: 'account',
                    label: '执行账号',
                    children: detail.accountName
                      ? `${detail.accountName}${detail.accountPhone ? ` (${detail.accountPhone})` : ''}`
                      : (detail.accountId || '待统一分配'),
                  },
                  { key: 'model', label: '模型', children: <span className="mono">{detail.model || '—'}</span> },
                  {
                    key: 'params',
                    label: '参数',
                    children: (
                      <span className="mono small">
                        {[
                          detail.params?.ratio,
                          detail.params?.duration ? `${detail.params.duration}s` : '',
                          detail.params?.resolution || detail.resolution,
                        ].filter(Boolean).join(' · ') || '默认'}
                      </span>
                    ),
                  },
                  { key: 'retry', label: '重试次数', children: <span className="mono">{detail.retryCount} / {detail.maxRetries}</span> },
                  {
                    key: 'elapsed',
                    label: '实际耗时',
                    children: <span className="mono">{fmtDuration(detail.actualSeconds || detail.elapsedSeconds)}</span>,
                  },
                  {
                    key: 'finished',
                    label: '完成时间',
                    children: <span className="mono">{detail.finishedAt ? fmtFull(detail.finishedAt) : '—'}</span>,
                  },
                ]}
              />

              <div className="vt-field" style={{ marginTop: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <span className="vt-field-label" style={{ margin: 0 }}>提示词</span>
                  {detail.prompt && (
                    <Button
                      type="link"
                      size="small"
                      icon={<CopyOutlined />}
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => {
                        navigator.clipboard?.writeText(detail.prompt);
                        message.success('已复制提示词');
                      }}
                    >
                      复制
                    </Button>
                  )}
                </div>
                <Paragraph className="vt-prompt" style={{ marginBottom: 0 }}>{detail.prompt || '—'}</Paragraph>
              </div>

              <div className="vt-field">
                <span className="vt-field-label">素材</span>
                {detail.materials?.length ? (
                  <MaterialPreviewGrid
                    materials={detail.materials}
                    onPlayVideo={(url, title) => openPlayer(url, title)}
                  />
                ) : (
                  <Text type="secondary" className="small">无参考素材（纯文生视频）</Text>
                )}
              </div>
            </section>

            <section className="vt-block">
              <div className="vt-block-head">
                <h4>运行轨迹</h4>
                <span className="vt-block-hint">轨迹与日志已合并，同一条事件只显示一次</span>
              </div>
              <CoreTimeline task={detail} />
            </section>

            <div className="vt-drawer-actions">
              {primaryAction(detail)}
              {detail.stage === 'review' ? (
                <Button danger onClick={() => act.reject(detail)}>
                  驳回
                </Button>
              ) : null}
              <Dropdown menu={rowMenu(detail)} trigger={['click']}>
                <Button icon={<DownOutlined />}>更多</Button>
              </Dropdown>
            </div>
          </div>
        ) : null}
      </Drawer>

      <Modal
        className="vt-modal"
        title="新建视频任务"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={onCreate}
        okText="创建并排队"
        confirmLoading={creating}
        width={620}
        destroyOnClose
      >
        <Form
          form={form}
          layout="vertical"
          initialValues={{
            model: 'seedance_v2.0',
            ratio: '16:9',
            duration: 15,
            resolution: '1280x720',
            estimateMinutes: 10,
            materials: [],
          }}
        >
          <Form.Item name="title" label="任务标题" rules={[{ required: true, message: '请填写任务标题' }]}>
            <Input placeholder="例如：橘猫窗台伸懒腰 · 15s 电影感" maxLength={120} showCount />
          </Form.Item>
          <Form.Item name="model" label="模型">
            <Select
              options={[
                { label: 'Seedance 2.0 Fast（原生号每日 2 条免费池）', value: 'seedance_v2.0' },
                { label: 'Seedance 2.5（付费会员号专供池）', value: 'seedance_v2.5' },
              ]}
            />
          </Form.Item>
          <Form.Item name="prompt" label="输入提示词" rules={[{ required: true, message: '请填写提示词' }]}>
            <Input.TextArea rows={3} placeholder="描述画面、运镜、光线、时长要求；三素材任务请写明各自作用" />
          </Form.Item>
          <Space size={12} style={{ display: 'flex' }}>
            <Form.Item name="ratio" label="比例" style={{ flex: 1 }}>
              <Select
                options={['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].map((v) => ({ label: v, value: v }))}
              />
            </Form.Item>
            <Form.Item name="duration" label="时长（秒，4~15s）" style={{ flex: 1 }}>
              <Select options={[5, 10, 15].map((v) => ({ label: `${v}s`, value: v }))} />
            </Form.Item>
            <Form.Item name="resolution" label="分辨率" style={{ flex: 1 }}>
              <Input placeholder="1280x720" />
            </Form.Item>
            <Form.Item name="estimateMinutes" label="预计耗时(分钟)" style={{ flex: 1 }}>
              <InputNumber min={0} max={180} style={{ width: '100%' }} />
            </Form.Item>
          </Space>

          <Form.List name="materials">
            {(fields, { add, remove }) => (
              <div className="vt-form-materials">
                <div className="vt-form-materials-head">
                  <span>参考素材（图自动压 ≤2MB · 音视频压 ≤5MB · 雨云 OSS 直传免走服务器，总长建议 ≤15s）</span>
                  <Space size={6}>
                    <Button
                      type="primary"
                      ghost
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        const input = document.createElement('input');
                        input.type = 'file';
                        input.multiple = true;
                        input.accept = 'image/*,video/*,audio/*,.mp4,.mov,.webm,.mp3,.wav,.m4a,.aac,.flac';
                        input.onchange = async () => {
                          const files = Array.from(input.files || []);
                          if (!files.length) return;
                          const hide = message.loading(`正在压缩并并发上传 ${files.length} 个素材...`, 0);
                          try {
                            const uploaded = await Promise.all(files.map(uploadMaterialSmart));
                            const current = form.getFieldValue('materials') || [];
                            const existingUrls = new Set(current.map((m) => m && m.url).filter(Boolean));
                            let added = 0;
                            let directCount = 0;
                            let compCount = 0;
                            for (const item of uploaded) {
                              if (existingUrls.has(item.url)) continue;
                              existingUrls.add(item.url);
                              add({ type: item.type, name: item.name, url: item.url });
                              added += 1;
                              if (item.directOss) directCount += 1;
                              if (item.compressed) compCount += 1;
                            }
                            const hints = [];
                            if (directCount) hints.push(`OSS 直传 ${directCount} 个`);
                            if (compCount) hints.push(`自动压缩 ${compCount} 个`);
                            if (added < uploaded.length) hints.push(`去重跳过 ${uploaded.length - added} 个`);
                            message.success(`已添加 ${added} 个素材${hints.length ? `（${hints.join(' · ')}）` : ''}`);
                          } catch (err) {
                            message.error(err.message || '素材上传失败');
                          } finally {
                            hide();
                          }
                        };
                        input.click();
                      }}
                    >
                      选择本地文件（自动上传雨云 OSS）
                    </Button>
                  </Space>
                </div>
                <Form.Item noStyle shouldUpdate>
                  {() => {
                    const mats = form.getFieldValue('materials') || [];
                    return mats.some((m) => m && m.url) ? (
                      <div style={{ marginBottom: 10 }}>
                        <MaterialPreviewGrid
                          materials={mats}
                          onPlayVideo={(url, title) => openPlayer(url, title)}
                          onRemove={(idx) => remove(idx)}
                        />
                      </div>
                    ) : null;
                  }}
                </Form.Item>
                {fields.map((field) => (
                  <Space key={field.key} align="baseline" className="vt-form-material">
                    <Form.Item name={[field.name, 'type']} noStyle>
                      <Select
                        style={{ width: 88 }}
                        options={[
                          { label: '图片', value: 'image' },
                          { label: '音频', value: 'audio' },
                          { label: '视频', value: 'video' },
                        ]}
                      />
                    </Form.Item>
                    <Form.Item name={[field.name, 'name']} noStyle>
                      <Input placeholder="文件名 / 描述" style={{ width: 180 }} />
                    </Form.Item>
                    <Form.Item name={[field.name, 'url']} noStyle>
                      <Input placeholder="地址（可选）" style={{ width: 220 }} />
                    </Form.Item>
                    <MinusCircleOutlined onClick={() => remove(field.name)} />
                  </Space>
                ))}
              </div>
            )}
          </Form.List>
        </Form>
      </Modal>

      {/* 在线播放器：CDN/归档成品都在这里播放，绝不使用 download 属性或 window.open 触发下载 */}
      <Modal
        open={Boolean(player)}
        onCancel={() => setPlayer(null)}
        afterClose={() => setPlayer(null)}
        footer={null}
        width={880}
        title={player?.title || '在线播放'}
        destroyOnClose
      >
        {player?.url ? (
          <video
            className="vt-online-player"
            controls
            autoPlay
            playsInline
            src={player.url}
            poster={player.poster || undefined}
          />
        ) : null}
      </Modal>
    </div>
  );
}
