'use strict';

/**
 * New API / OpenAI 兼容接口适配器（挂载于 /v1）：
 *   - GET  /v1/models
 *   - POST /v1/videos
 *   - GET  /v1/videos/:id
 *   - POST /v1/chat/completions
 */

const express = require('express');

const MODEL_LIST = [
  { id: 'seedance_v2.0', object: 'model', owned_by: 'doubao', description: 'Seedance 2.0 Fast' },
  { id: 'seedance_v2.0_mini', object: 'model', owned_by: 'doubao', description: 'Seedance 2.0 Mini' },
  { id: 'seedance_v2.0_std', object: 'model', owned_by: 'doubao', description: 'Seedance 2.0' },
  { id: 'seedance_v2.5', object: 'model', owned_by: 'doubao', description: 'Seedance 2.5 (VIP)' },
];

const MODEL_ALIASES = {
  'seedance-2.0-fast': 'seedance_v2.0',
  'seedance-2.0': 'seedance_v2.0_std',
  'seedance-2.0-mini': 'seedance_v2.0_mini',
  'seedance-2.5': 'seedance_v2.5',
};

function normalizeModel(raw) {
  const s = String(raw || 'seedance_v2.0').trim();
  return MODEL_ALIASES[s.toLowerCase()] || s;
}

function mapStatus(viewStatus) {
  switch (String(viewStatus || '').toLowerCase()) {
    case 'success':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'running':
      return 'in_progress';
    default:
      return 'queued';
  }
}

function toAbsoluteUrl(req, rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.get('host') || '127.0.0.1:3001';
  return `${proto}://${host}${s.startsWith('/') ? '' : '/'}${s}`;
}

function formatVideoTask(req, task) {
  const status = mapStatus(task.viewStatus || task.status);
  const videoUrl = toAbsoluteUrl(req, task.outputUrl);
  const coverUrl = toAbsoluteUrl(req, task.thumbnailUrl);
  return {
    id: `task_${task.id}`,
    task_id: task.id,
    task_key: task.taskKey,
    object: 'video',
    model: task.model || 'seedance_v2.0',
    status,
    progress: Number(task.progress) || 0,
    created_at: Math.floor((Number(task.createdAt) || Date.now()) / 1000),
    completed_at: task.finishedAt ? Math.floor(Number(task.finishedAt) / 1000) : null,
    video_url: videoUrl || null,
    url: videoUrl || null,
    cover_url: coverUrl || null,
    duration: Number(task.durationSeconds) || Number(task.params?.duration) || 0,
    resolution: task.resolution || null,
    error: status === 'failed' ? { message: task.error?.message || task.waitingReason || '生成失败', code: task.error?.code || 'generation_failed' } : null,
  };
}

function extractMaterialsFromBody(body) {
  const materials = [];
  const push = (type, url) => {
    const s = String(url || '').trim();
    if (s) materials.push({ type, name: s.split('/').pop().slice(0, 80) || type, url: s });
  };
  if (Array.isArray(body.materials)) {
    for (const m of body.materials) {
      if (m && m.url) push(m.type || 'image', m.url);
    }
  }
  for (const u of [].concat(body.ref_images || body.refImages || body.image_url || body.input_reference || [])) {
    if (u) push('image', typeof u === 'string' ? u : u.url);
  }
  for (const u of [].concat(body.ref_videos || body.refVideos || body.video_url || [])) {
    if (u) push('video', typeof u === 'string' ? u : u.url);
  }
  for (const u of [].concat(body.ref_audios || body.refAudios || body.audio_url || [])) {
    if (u) push('audio', typeof u === 'string' ? u : u.url);
  }
  return materials;
}

function parseChatMessages(messages) {
  const texts = [];
  const materials = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || msg.role === 'system') continue;
    const c = msg.content;
    if (typeof c === 'string') {
      if (msg.role === 'user' && c.trim()) texts.push(c.trim());
    } else if (Array.isArray(c)) {
      for (const part of c) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && part.text) texts.push(String(part.text).trim());
        else if (part.type === 'image_url' && part.image_url?.url) {
          materials.push({ type: 'image', name: 'image', url: String(part.image_url.url) });
        } else if (part.type === 'video_url' && part.video_url?.url) {
          materials.push({ type: 'video', name: 'video', url: String(part.video_url.url) });
        } else if (part.type === 'audio_url' && part.audio_url?.url) {
          materials.push({ type: 'audio', name: 'audio', url: String(part.audio_url.url) });
        }
      }
    }
  }
  return { prompt: texts.join('\n').trim(), materials };
}

function createNewApiRouter({ videoTasks, videoGenerator, getApiKey }) {
  const router = express.Router();

  router.use((req, res, next) => {
    const authHdr = String(req.headers.authorization || '').trim();
    const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
    const key = bearer || String(req.headers['x-api-key'] || req.headers['x-internal-token'] || '').trim();
    const expected = String(process.env.NEWAPI_KEY || (typeof getApiKey === 'function' ? getApiKey() : '') || '').trim();
    if (!expected || key !== expected) {
      return res.status(401).json({
        error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' },
      });
    }
    return next();
  });

  router.get('/models', (_req, res) => {
    res.json({
      object: 'list',
      data: MODEL_LIST.map((m) => ({ ...m, created: 1735689600 })),
    });
  });

  router.post('/videos', async (req, res) => {
    try {
      const body = req.body || {};
      const prompt = String(body.prompt || '').trim();
      if (!prompt) {
        return res.status(400).json({ error: { message: 'prompt is required', type: 'invalid_request_error' } });
      }
      const model = normalizeModel(body.model);
      const ratio = String(body.ratio || body.aspect_ratio || body.size || '16:9');
      const duration = Number(body.duration || body.seconds) || 15;
      const materials = extractMaterialsFromBody(body);

      const created = await videoTasks.create({
        title: String(body.title || prompt).slice(0, 80),
        prompt,
        model,
        params: { ratio, duration },
        materials,
        submitter: 'newapi',
      });
      videoGenerator.maybeDrive(videoTasks, created);
      res.json(formatVideoTask(req, created));
    } catch (err) {
      res.status(400).json({ error: { message: err.message || 'Create task failed', type: 'api_error' } });
    }
  });

  router.get('/videos/:id', async (req, res) => {
    try {
      const rawId = String(req.params.id || '').replace(/^task_/i, '');
      let task = null;
      if (/^\d+$/.test(rawId)) {
        task = await videoTasks.get(Number(rawId));
      } else {
        const list = await videoTasks.list({ q: rawId, limit: 5 });
        task = (list.items || []).find((t) => t.taskKey === rawId) || null;
      }
      if (!task) {
        return res.status(404).json({ error: { message: 'Video task not found', type: 'invalid_request_error' } });
      }
      res.json(formatVideoTask(req, task));
    } catch (err) {
      res.status(500).json({ error: { message: err.message || 'Query failed', type: 'api_error' } });
    }
  });

  router.post('/chat/completions', async (req, res) => {
    try {
      const body = req.body || {};
      const { prompt, materials } = parseChatMessages(body.messages);
      if (!prompt) {
        return res.status(400).json({ error: { message: 'messages prompt is empty', type: 'invalid_request_error' } });
      }
      const model = normalizeModel(body.model);
      const ratio = String(body.ratio || body.aspect_ratio || '16:9');
      const duration = Number(body.duration || body.seconds) || 15;
      const stream = Boolean(body.stream);
      const waitSec = Math.min(900, Math.max(30, Number(body.wait_seconds) || 600));

      const created = await videoTasks.create({
        title: prompt.slice(0, 80),
        prompt,
        model,
        params: { ratio, duration },
        materials,
        submitter: 'newapi-chat',
      });
      videoGenerator.maybeDrive(videoTasks, created);

      const chatId = `chatcmpl-${created.id}`;
      const nowSec = () => Math.floor(Date.now() / 1000);

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const sendChunk = (delta, finishReason = null) => {
          res.write(`data: ${JSON.stringify({
            id: chatId,
            object: 'chat.completion.chunk',
            created: nowSec(),
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`);
        };
        sendChunk({ role: 'assistant', content: `已提交视频任务 \`${created.taskKey}\`，正在渲染中...\n` });
        const deadline = Date.now() + waitSec * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 8000));
          const cur = await videoTasks.get(created.id);
          if (!cur) break;
          const st = mapStatus(cur.viewStatus || cur.status);
          if (st === 'completed') {
            const url = toAbsoluteUrl(req, cur.outputUrl);
            sendChunk({ content: `\n生成完成：[点击查看/下载视频](${url})\n` }, 'stop');
            res.write('data: [DONE]\n\n');
            return res.end();
          }
          if (st === 'failed') {
            sendChunk({ content: `\n生成失败：${cur.error?.message || '未知错误'}\n` }, 'stop');
            res.write('data: [DONE]\n\n');
            return res.end();
          }
          sendChunk({ content: '' });
        }
        sendChunk({ content: `\n任务仍在后台渲染中，请稍后查询 \`/v1/videos/task_${created.id}\`\n` }, 'stop');
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      const deadline = Date.now() + waitSec * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 6000));
        const cur = await videoTasks.get(created.id);
        if (!cur) break;
        const st = mapStatus(cur.viewStatus || cur.status);
        if (st === 'completed') {
          const url = toAbsoluteUrl(req, cur.outputUrl);
          return res.json({
            id: chatId,
            object: 'chat.completion',
            created: nowSec(),
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: url }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          });
        }
        if (st === 'failed') {
          return res.status(500).json({ error: { message: cur.error?.message || 'Video generation failed', type: 'api_error' } });
        }
      }
      return res.status(202).json({
        id: chatId,
        object: 'chat.completion',
        created: nowSec(),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: `task_${created.id}` }, finish_reason: 'length' }],
      });
    } catch (err) {
      res.status(500).json({ error: { message: err.message || 'Chat completion failed', type: 'api_error' } });
    }
  });

  return router;
}

module.exports = { createNewApiRouter };
