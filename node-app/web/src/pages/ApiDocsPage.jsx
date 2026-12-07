import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { App as AntApp, Button, Card, Descriptions, Space, Tag, Typography } from 'antd';
import { ApiOutlined, CopyOutlined, EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';
import { apiGet } from '../api.js';
import { SectionHeader } from '../ui.jsx';

const { Paragraph, Text } = Typography;

export default function ApiDocsPage() {
  const { message } = AntApp.useApp();
  const [showKey, setShowKey] = useState(false);

  const infoQ = useQuery({
    queryKey: ['newapi-info'],
    queryFn: () => apiGet('/api/newapi/info'),
  });

  const baseUrl = window.location.origin;
  const apiKey = infoQ.data?.apiKey || '';
  const maskedKey = apiKey ? `${apiKey.slice(0, 6)}••••••••${apiKey.slice(-4)}` : '加载中...';

  const copyText = async (val, label = '内容') => {
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      message.success(`已复制${label}`);
    } catch {
      message.error('复制失败，请手动选中复制');
    }
  };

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

  const curlCreate = `curl -X POST "${baseUrl}/v1/videos" \\\n  -H "Authorization: Bearer ${apiKey || '<API_KEY>'}" \\\n  -H "Content-Type: application/json" \\\n  -d '${createBody}'`;
  const curlQuery = `curl -X GET "${baseUrl}/v1/videos/task_140" \\\n  -H "Authorization: Bearer ${apiKey || '<API_KEY>'}"`;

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
            <Space>
              <Text code>{baseUrl}</Text>
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyText(baseUrl, 'Base URL')}>
                复制
              </Button>
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="API Key (Bearer)">
            <Space>
              <Text code>{showKey ? apiKey || '—' : maskedKey}</Text>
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

        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Card
            size="small"
            title="1. 查询模型列表 — GET /v1/models"
            extra={
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => copyText(`curl -H "Authorization: Bearer ${apiKey || '<API_KEY>'}" "${baseUrl}/v1/models"`, 'cURL')}
              >
                复制 cURL
              </Button>
            }
          >
            <Paragraph style={{ marginBottom: 0 }}>
              <Text code>GET {baseUrl}/v1/models</Text>（Header: <Text code>Authorization: Bearer {'<API_KEY>'}</Text>）
            </Paragraph>
          </Card>

          <Card
            size="small"
            title="2. 创建异步视频任务 — POST /v1/videos"
            extra={
              <Space size={6}>
                <Button size="small" icon={<CopyOutlined />} onClick={() => copyText(createBody, '请求体 JSON')}>
                  复制 JSON
                </Button>
                <Button size="small" icon={<CopyOutlined />} onClick={() => copyText(curlCreate, 'cURL')}>
                  复制 cURL
                </Button>
              </Space>
            }
          >
            <pre style={{ margin: 0, fontSize: 12, background: '#f8fafc', padding: 10, borderRadius: 6, overflowX: 'auto' }}>
              {createBody}
            </pre>
            <div style={{ marginTop: 8, fontSize: 12, color: '#64748b' }}>
              说明：支持 <Text code>ref_images</Text>、<Text code>ref_videos</Text>、<Text code>ref_audios</Text> 或 <Text code>materials</Text>；建议图片 ≤2MB，音视频 ≤5MB 且总时长 ≤15s。
            </div>
          </Card>

          <Card
            size="small"
            title="3. 查询任务状态与成片直链 — GET /v1/videos/:id"
            extra={
              <Button size="small" icon={<CopyOutlined />} onClick={() => copyText(curlQuery, 'cURL')}>
                复制 cURL
              </Button>
            }
          >
            <Paragraph style={{ marginBottom: 4 }}>
              支持传 <Text code>task_140</Text>、<Text code>140</Text> 或 <Text code>VT-20261207-0140</Text>，返回 <Text code>status</Text>（<Text code>queued</Text> / <Text code>in_progress</Text> / <Text code>completed</Text> / <Text code>failed</Text>）与 <Text code>video_url</Text>。
            </Paragraph>
            <pre style={{ margin: 0, fontSize: 12, background: '#f8fafc', padding: 10, borderRadius: 6, overflowX: 'auto' }}>
              {curlQuery}
            </pre>
          </Card>
        </Space>
      </section>
    </div>
  );
}
