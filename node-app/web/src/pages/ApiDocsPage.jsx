import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { App as AntApp, Button, Card, Descriptions, Space, Tag, Typography } from 'antd';
import { ApiOutlined, CopyOutlined, EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';
import { apiGet } from '../api.js';
import { SectionHeader } from '../ui.jsx';

const { Paragraph, Text } = Typography;

const PRE_STYLE = {
  margin: 0,
  fontSize: 12,
  lineHeight: 1.55,
  background: '#f8fafc',
  border: '1px solid #e2e8f0',
  padding: '10px 12px',
  borderRadius: 6,
  overflowX: 'auto',
};

function CodeBlock({ title, code, onCopy }) {
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <Text strong style={{ fontSize: 12, color: '#334155' }}>
          {title}
        </Text>
        <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => onCopy(code, title)}>
          复制
        </Button>
      </div>
      <pre style={PRE_STYLE}>{code}</pre>
    </div>
  );
}

export default function ApiDocsPage() {
  const { message } = AntApp.useApp();
  const [showKey, setShowKey] = useState(false);

  const infoQ = useQuery({
    queryKey: ['newapi-info'],
    queryFn: () => apiGet('/api/newapi/info'),
  });

  const baseUrl = window.location.origin;
  const isLocalOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(baseUrl);
  const apiKey = infoQ.data?.apiKey || '';
  const maskedKey = apiKey ? `${apiKey.slice(0, 6)}••••••••${apiKey.slice(-4)}` : '加载中...';
  const shownKeyInCurl = showKey ? (apiKey || '<API_KEY>') : (apiKey ? maskedKey : '<API_KEY>');

  const copyText = async (val, label = '内容') => {
    if (!val) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(val);
      } else {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!ok) throw new Error('execCommand failed');
      }
      message.success(`已复制${label}`);
    } catch {
      message.error('复制失败，请手动选中复制');
    }
  };

  const curlModels = `curl -X GET "${baseUrl}/v1/models" \\\n  -H "Authorization: Bearer ${shownKeyInCurl}"`;

  const modelsRes = JSON.stringify(
    {
      object: 'list',
      data: [
        {
          id: 'seedance_v2.0',
          object: 'model',
          owned_by: 'doubao',
          description: 'Seedance 2.0 Fast',
          created: 1735689600,
        },
      ],
    },
    null,
    2,
  );

  const createBody = JSON.stringify(
    {
      model: 'seedance_v2.0',
      prompt: '阳光明媚的客厅里一只橘猫在伸懒腰，电影感慢镜头',
      ratio: '16:9',
      duration: 15,
      ref_images: ['https://cn-nb2.rains3.com/qora1/materials/demo.jpg'],
      ref_videos: ['https://cn-nb2.rains3.com/qora1/materials/ref.mp4'],
      ref_audios: ['https://cn-nb2.rains3.com/qora1/materials/bgm.mp3'],
    },
    null,
    2,
  );

  const curlCreate = `curl -X POST "${baseUrl}/v1/videos" \\\n  -H "Authorization: Bearer ${shownKeyInCurl}" \\\n  -H "Content-Type: application/json" \\\n  -d '${createBody}'`;

  const createRes = JSON.stringify(
    {
      id: 'task_140',
      task_id: 140,
      task_key: 'VT-20261207-0140',
      object: 'video',
      model: 'seedance_v2.0',
      status: 'queued',
      progress: 0,
      created_at: 1765080000,
      completed_at: null,
      video_url: null,
      url: null,
      cover_url: null,
      duration: 15,
      resolution: null,
      error: null,
    },
    null,
    2,
  );

  const curlQuery = `curl -X GET "${baseUrl}/v1/videos/task_140" \\\n  -H "Authorization: Bearer ${shownKeyInCurl}"`;

  const querySuccessRes = JSON.stringify(
    {
      id: 'task_140',
      task_id: 140,
      task_key: 'VT-20261207-0140',
      object: 'video',
      model: 'seedance_v2.0',
      status: 'completed',
      progress: 100,
      created_at: 1765080000,
      completed_at: 1765080120,
      video_url: 'https://cn-nb2.rains3.com/qora1/videos/VT-20261207-0140.mp4',
      url: 'https://cn-nb2.rains3.com/qora1/videos/VT-20261207-0140.mp4',
      cover_url: 'https://cn-nb2.rains3.com/qora1/videos/VT-20261207-0140.jpg',
      duration: 15,
      resolution: '1080p',
      error: null,
    },
    null,
    2,
  );

  const queryFailedRes = JSON.stringify(
    {
      id: 'task_140',
      task_id: 140,
      task_key: 'VT-20261207-0140',
      object: 'video',
      model: 'seedance_v2.0',
      status: 'failed',
      progress: 0,
      created_at: 1765080000,
      completed_at: 1765080060,
      video_url: null,
      url: null,
      cover_url: null,
      duration: 15,
      resolution: null,
      error: {
        message: '提示词触发安全审核',
        code: 'generation_failed',
      },
    },
    null,
    2,
  );

  const errorRes = JSON.stringify(
    {
      error: {
        message: 'Invalid API key',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      },
    },
    null,
    2,
  );

  return (
    <div className="view-enter" key="view-api-docs">
      <section className="card">
        <SectionHeader
          icon={<ApiOutlined />}
          title="New API 对接与密钥"
          desc="标准 OpenAI / New API 异步视频协议（当前仅开放 Seedance 2.0 Fast）"
        />

        <Descriptions bordered size="small" column={1} style={{ marginBottom: 16 }}>
          <Descriptions.Item label="Base URL">
            <Space wrap>
              <Text code>{baseUrl}</Text>
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyText(baseUrl, 'Base URL')}>
                复制
              </Button>
              {isLocalOrigin && (
                <Text type="warning" style={{ fontSize: 12 }}>
                  提示：外部 New API 服务器接入时，请将 127.0.0.1 替换为任意在线云节点公网地址（如 http://47.93.200.247:3001）
                </Text>
              )}
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="API Key (Bearer)">
            <Space wrap>
              <Text code>{showKey ? apiKey || '—' : maskedKey}</Text>
              <Tag color="green">全集群数据库全局统一</Tag>
              <Button
                size="small"
                icon={showKey ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? '隐藏' : '显示'}
              </Button>
              <Button type="primary" size="small" icon={<CopyOutlined />} onClick={() => copyText(apiKey, 'API Key')}>
                一键复制密钥
              </Button>
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="支持模型">
            <Space size={6} wrap>
              <Tag color="blue">seedance_v2.0</Tag>
              <Tag>别名: seedance-2.0-fast</Tag>
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyText('seedance_v2.0', '模型名')}>
                复制模型名
              </Button>
            </Space>
          </Descriptions.Item>
        </Descriptions>

        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Card size="small" title="1. 查询模型列表 — GET /v1/models">
            <CodeBlock title="请求样例（cURL）" code={curlModels} onCopy={copyText} />
            <CodeBlock title="响应样例（200 OK）" code={modelsRes} onCopy={copyText} />
          </Card>

          <Card size="small" title="2. 创建异步视频任务 — POST /v1/videos">
            <Paragraph style={{ marginBottom: 4, fontSize: 12, color: '#64748b' }}>
              支持 <Text code>ref_images</Text>、<Text code>ref_videos</Text>、<Text code>ref_audios</Text> 或{' '}
              <Text code>materials</Text>（传入公开直链）；建议图片 ≤2MB，音视频 ≤5MB 且总时长 ≤15s。
            </Paragraph>
            <CodeBlock title="请求体（JSON）" code={createBody} onCopy={copyText} />
            <CodeBlock title="请求样例（cURL）" code={curlCreate} onCopy={copyText} />
            <CodeBlock title="响应样例（200 OK · 任务已入队）" code={createRes} onCopy={copyText} />
          </Card>

          <Card size="small" title="3. 查询任务状态与成片直链 — GET /v1/videos/:id">
            <Paragraph style={{ marginBottom: 4, fontSize: 12, color: '#64748b' }}>
              路径参数支持 <Text code>task_140</Text>、<Text code>140</Text> 或 <Text code>VT-20261207-0140</Text>；状态枚举：
              <Text code>queued</Text>（排队中） / <Text code>in_progress</Text>（生成中） / <Text code>completed</Text>（已完成） /{' '}
              <Text code>failed</Text>（失败）。
            </Paragraph>
            <CodeBlock title="请求样例（cURL）" code={curlQuery} onCopy={copyText} />
            <CodeBlock title="响应样例（200 OK · 生成成功）" code={querySuccessRes} onCopy={copyText} />
            <CodeBlock title="响应样例（200 OK · 生成失败）" code={queryFailedRes} onCopy={copyText} />
          </Card>

          <Card size="small" title="4. 通用错误响应（401 / 400 / 404 / 500）">
            <CodeBlock title="错误响应格式（JSON）" code={errorRes} onCopy={copyText} />
          </Card>
        </Space>
      </section>
    </div>
  );
}
