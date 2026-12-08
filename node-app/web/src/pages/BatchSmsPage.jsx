import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Badge,
  Button,
  Card,
  Collapse,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  ClearOutlined,
  CloudServerOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SettingOutlined,
  StopOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost, apiRequest } from '../api.js';
import { SectionHeader } from '../ui.jsx';
import SmsListSlotsPanel from '../components/SmsListSlotsPanel.jsx';

const { Text } = Typography;

const STATUS_TAG = {
  queued: { color: 'default', text: '排队中' },
  running: { color: 'processing', text: '执行中' },
  success: { color: 'success', text: '已入库' },
  failed: { color: 'error', text: '失败' },
  stopped: { color: 'warning', text: '已停止' },
};

function fmtDuration(start, end) {
  if (!start) return '—';
  const ms = Math.max(0, (end || Date.now()) - start);
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

export default function BatchSmsPage() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm();

  const [activeChannelId, setActiveChannelId] = useState('sms_list_5slot');
  const [targetCount, setTargetCount] = useState(5);
  const [concurrency, setConcurrency] = useState(3);
  const [targetNodeId, setTargetNodeId] = useState('auto');
  const [useProxy, setUseProxy] = useState(false);

  const [filterChannel, setFilterChannel] = useState('');
  const [filterNode, setFilterNode] = useState('');

  const [savingCfg, setSavingCfg] = useState(false);
  const [testingCfg, setTestingCfg] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const channelsQ = useQuery({
    queryKey: ['sms-batch-channels'],
    queryFn: () => apiGet('/api/sms-batch/channels'),
  });

  const nodesQ = useQuery({
    queryKey: ['sms-batch-nodes'],
    queryFn: () => apiGet('/api/sms-batch/nodes'),
    refetchInterval: 10000,
  });

  const statusQ = useQuery({
    queryKey: ['sms-batch-status', filterChannel, filterNode],
    queryFn: () => {
      const qs = new URLSearchParams();
      if (filterChannel) qs.set('channelId', filterChannel);
      if (filterNode) qs.set('boundNodeId', filterNode);
      qs.set('limit', '120');
      return apiGet(`/api/sms-batch/status?${qs.toString()}`);
    },
    refetchInterval: (q) => (q.state.data?.running ? 2000 : 8000),
  });

  const channels = channelsQ.data?.channels || [];
  const activeChannel = useMemo(
    () => channels.find((c) => c.id === activeChannelId) || channels[0] || null,
    [channels, activeChannelId],
  );

  useEffect(() => {
    if (activeChannelId === 'sms_list_5slot') return;
    if (activeChannel && activeChannel.id !== activeChannelId) {
      setActiveChannelId(activeChannel.id);
    }
  }, [activeChannel, activeChannelId]);

  useEffect(() => {
    if (!activeChannel) return;
    form.setFieldsValue(activeChannel.config || {});
  }, [activeChannel, form]);

  const nodes = nodesQ.data?.nodes || [];
  const statusData = statusQ.data || {};
  const summary = statusData.summary || { total: 0, queued: 0, running: 0, success: 0, failed: 0, stopped: 0 };
  const nodeDist = statusData.nodeDistribution || [];
  const tasks = statusData.tasks || [];
  const isRunning = Boolean(statusData.running);

  const handleSaveConfig = async () => {
    if (!activeChannel) return;
    const values = form.getFieldsValue();
    setSavingCfg(true);
    try {
      await apiRequest(`/api/sms-batch/channels/${encodeURIComponent(activeChannel.id)}/config`, {
        method: 'PUT',
        body: values,
      });
      message.success(`已保存渠道「${activeChannel.name}」配置`);
      qc.invalidateQueries({ queryKey: ['sms-batch-channels'] });
    } catch (e) {
      message.error(e.message || '保存配置失败');
    } finally {
      setSavingCfg(false);
    }
  };

  const handleTestConfig = async () => {
    if (!activeChannel) return;
    const values = form.getFieldsValue();
    setTestingCfg(true);
    try {
      const res = await apiPost(`/api/sms-batch/channels/${encodeURIComponent(activeChannel.id)}/test`, values);
      message.success(res.message || '渠道连通正常');
    } catch (e) {
      message.error(e.message || '渠道连通测试失败');
    } finally {
      setTestingCfg(false);
    }
  };

  const handleStart = async () => {
    if (!activeChannel) return;
    setSubmitting(true);
    try {
      const res = await apiPost('/api/sms-batch/start', {
        channelId: activeChannel.id,
        targetCount,
        concurrency,
        targetNodeId,
        useProxy,
      });
      message.success(`已启动 ${res.started || targetCount} 个接码任务（渠道：${activeChannel.name}）`);
      qc.invalidateQueries({ queryKey: ['sms-batch-status'] });
      qc.invalidateQueries({ queryKey: ['sms-batch-nodes'] });
    } catch (e) {
      message.error(e.message || '启动失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async () => {
    setSubmitting(true);
    try {
      await apiPost('/api/sms-batch/stop', {});
      message.info('已发出停止指令，等待在途任务收尾');
      qc.invalidateQueries({ queryKey: ['sms-batch-status'] });
    } catch (e) {
      message.error(e.message || '停止失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleClear = async () => {
    try {
      const res = await apiPost('/api/sms-batch/clear', {});
      message.success(`已清空 ${res.deleted || 0} 条历史记录`);
      qc.invalidateQueries({ queryKey: ['sms-batch-status'] });
    } catch (e) {
      message.error(e.message || '清空失败');
    }
  };

  const nodeOptions = useMemo(() => {
    const list = [
      {
        value: 'auto',
        label: '自动按集群剩余容量均衡分配（推荐）',
      },
    ];
    for (const n of nodes) {
      const bound = Number(n.boundAccountCount ?? n.boundCount ?? 0);
      const cap = n.maxAccounts > 0 ? `${bound}/${n.maxAccounts}` : `${bound}/不限`;
      const circuitOpen = Number(n.circuitUntil) > Date.now();
      const state = !n.enabled ? '未启用' : !n.online ? '离线' : circuitOpen ? '熔断' : '在线';
      list.push({
        value: n.nodeId,
        label: `${n.nodeName} [${state} · 已绑 ${cap}]`,
        disabled: !n.enabled || !n.online,
      });
    }
    return list;
  }, [nodes]);

  const columns = [
    {
      title: '#',
      dataIndex: 'id',
      width: 64,
      render: (id) => <Text type="secondary">#{id}</Text>,
    },
    {
      title: '接码渠道',
      dataIndex: 'channelName',
      width: 150,
      render: (name, row) => (
        <Tag color="blue" style={{ margin: 0 }}>
          {name || row.channelId}
        </Tag>
      ),
    },
    {
      title: '手机号',
      dataIndex: 'phone',
      width: 130,
      render: (p) => (p ? <Text code>{p}</Text> : <Text type="secondary">待取号</Text>),
    },
    {
      title: '状态 / 阶段',
      key: 'status',
      width: 155,
      render: (_, row) => {
        const meta = STATUS_TAG[row.status] || { color: 'default', text: row.status };
        return (
          <Space direction="vertical" size={2}>
            <Tag color={meta.color} style={{ margin: 0 }}>
              {row.stageLabel || meta.text}
            </Tag>
          </Space>
        );
      },
    },
    {
      title: '豆包账号',
      key: 'account',
      width: 155,
      render: (_, row) =>
        row.accountName || row.accountId ? (
          <div>
            <div style={{ fontWeight: 500 }}>{row.accountName || '已入库'}</div>
            <Text type="secondary" style={{ fontSize: 11 }}>
              {row.accountId}
            </Text>
          </div>
        ) : (
          <Text type="secondary">—</Text>
        ),
    },
    {
      title: '落地机器',
      key: 'boundNode',
      width: 185,
      render: (_, row) =>
        row.boundNodeName || row.boundNodeId ? (
          <Space size={4}>
            <CloudServerOutlined style={{ color: '#2563eb' }} />
            <div>
              <div style={{ fontWeight: 500, lineHeight: 1.25 }}>{row.boundNodeName || row.boundNodeId}</div>
              {row.boundNodeId && row.boundNodeId !== row.boundNodeName ? (
                <Text type="secondary" style={{ fontSize: 11 }}>
                  {row.boundNodeId}
                </Text>
              ) : null}
            </div>
          </Space>
        ) : (
          <Text type="secondary">待分配</Text>
        ),
    },
    {
      title: '耗时',
      key: 'duration',
      width: 78,
      render: (_, row) => <Text type="secondary">{fmtDuration(row.startedAt, row.finishedAt)}</Text>,
    },
    {
      title: '说明 / 错误信息',
      dataIndex: 'message',
      ellipsis: true,
      render: (msg, row) => (
        <Text type={row.status === 'failed' ? 'danger' : 'secondary'} style={{ fontSize: 12 }}>
          {msg || '—'}
        </Text>
      ),
    },
  ];

  return (
    <div className="view-enter" key="view-batch-sms">
      <section className="card">
        <SectionHeader
          icon={<ThunderboltOutlined />}
          title="多渠道批量接码"
          desc="支持多接码渠道独立配置与扩展；新入池账号默认按集群各节点剩余容量自动均衡落地"
          action={
            <Space>
              <Button
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => {
                  qc.invalidateQueries({ queryKey: ['sms-batch-channels'] });
                  qc.invalidateQueries({ queryKey: ['sms-batch-nodes'] });
                  qc.invalidateQueries({ queryKey: ['sms-batch-status'] });
                }}
              >
                刷新
              </Button>
            </Space>
          }
        />

        {/* 多渠道切换 Tab（默认展示 5 槽清单接码，原自动取号渠道保留） */}
        <Tabs
          activeKey={activeChannelId}
          onChange={setActiveChannelId}
          items={[
            {
              key: 'sms_list_5slot',
              label: (
                <Space size={6}>
                  <ThunderboltOutlined />
                  <span>清单接码（5 槽并行）</span>
                  <Tag color="purple" style={{ margin: 0 }}>推荐</Tag>
                </Space>
              ),
            },
            ...channels.map((ch) => ({
              key: ch.id,
              label: (
                <Space size={6}>
                  <ApiOutlined />
                  <span>{ch.name}</span>
                  {ch.badge ? <Tag color="green" style={{ margin: 0 }}>{ch.badge}</Tag> : null}
                  <Badge status={ch.configured ? 'success' : 'warning'} />
                </Space>
              ),
            })),
          ]}
        />

        {activeChannelId === 'sms_list_5slot' ? (
          <SmsListSlotsPanel nodes={nodes} />
        ) : activeChannel ? (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Alert
              type={activeChannel.configured ? 'info' : 'warning'}
              showIcon
              message={
                <Space size={8} wrap>
                  <Text strong>{activeChannel.name}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {activeChannel.description}
                  </Text>
                </Space>
              }
            />

            {/* 渠道配置（动态按 configFields 渲染，不同渠道互不干扰） */}
            <Collapse
              size="small"
              defaultActiveKey={activeChannel.configured ? [] : ['cfg']}
              items={[
                {
                  key: 'cfg',
                  label: (
                    <Space size={8}>
                      <SettingOutlined />
                      <span>渠道参数配置</span>
                      <Tag color={activeChannel.configured ? 'success' : 'orange'}>
                        {activeChannel.configured ? '已配置' : '待完善'}
                      </Tag>
                    </Space>
                  ),
                  children: (
                    <Form form={form} layout="vertical" size="small">
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
                        {(activeChannel.configFields || []).map((f) => (
                          <Form.Item
                            key={f.key}
                            name={f.key}
                            label={
                              <span>
                                {f.label}
                                {f.secret && activeChannel.secretSet?.[f.key] ? (
                                  <Tag color="green" style={{ marginLeft: 6, fontSize: 11 }}>
                                    已保存（留空不变）
                                  </Tag>
                                ) : null}
                              </span>
                            }
                            style={{ marginBottom: 4 }}
                          >
                            {f.secret ? (
                              <Input.Password placeholder={f.placeholder} autoComplete="new-password" />
                            ) : (
                              <Input placeholder={f.placeholder} />
                            )}
                          </Form.Item>
                        ))}
                      </div>
                      <Space style={{ marginTop: 10 }}>
                        <Button type="primary" loading={savingCfg} onClick={handleSaveConfig}>
                          保存渠道配置
                        </Button>
                        <Button icon={<CheckCircleOutlined />} loading={testingCfg} onClick={handleTestConfig}>
                          测试连通性
                        </Button>
                      </Space>
                    </Form>
                  ),
                },
              ]}
            />

            {/* 批量发车控制栏 */}
            <Card size="small" title="发车控制与落地节点策略">
              <Space wrap size={[16, 12]} align="center">
                <Space size={6}>
                  <Text>目标数量：</Text>
                  <InputNumber min={1} max={100} value={targetCount} onChange={(v) => setTargetCount(v || 1)} style={{ width: 84 }} />
                </Space>
                <Space size={6}>
                  <Text>并发路数：</Text>
                  <InputNumber min={1} max={12} value={concurrency} onChange={(v) => setConcurrency(v || 1)} style={{ width: 84 }} />
                </Space>
                <Space size={6}>
                  <Text>落地机器：</Text>
                  <Select
                    value={targetNodeId}
                    onChange={setTargetNodeId}
                    options={nodeOptions}
                    style={{ minWidth: 290 }}
                  />
                </Space>
                <Space size={6}>
                  <Text>浏览器代理：</Text>
                  <Switch checked={useProxy} onChange={setUseProxy} size="small" />
                </Space>
                <Space size={8}>
                  <Button
                    type="primary"
                    icon={<PlayCircleOutlined />}
                    loading={submitting}
                    disabled={!activeChannel.configured}
                    onClick={handleStart}
                  >
                    开始批量接码
                  </Button>
                  <Button
                    danger
                    icon={<StopOutlined />}
                    disabled={!isRunning}
                    loading={submitting}
                    onClick={handleStop}
                  >
                    停止
                  </Button>
                  <Button icon={<ClearOutlined />} onClick={handleClear}>
                    清空历史
                  </Button>
                </Space>
              </Space>
            </Card>

            {/* 实时汇总 + 各机器落地分布 */}
            <Card size="small">
              <Space wrap size={[12, 8]} style={{ width: '100%', justifyContent: 'space-between' }}>
                <Space wrap size={8}>
                  <Tag>总计 {summary.total}</Tag>
                  <Tag color="success">入库成功 {summary.success}</Tag>
                  <Tag color="processing">执行中 {summary.running}</Tag>
                  <Tag>排队 {summary.queued}</Tag>
                  <Tag color="error">失败 {summary.failed}</Tag>
                </Space>
                <Space wrap size={6}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    <CloudServerOutlined /> 账号落地分布：
                  </Text>
                  {nodeDist.length ? (
                    nodeDist.map((d) => (
                      <Tag
                        key={d.nodeId}
                        color={filterNode === d.nodeId ? 'blue' : 'geekblue'}
                        style={{ cursor: 'pointer', margin: 0 }}
                        onClick={() => setFilterNode((prev) => (prev === d.nodeId ? '' : d.nodeId))}
                      >
                        {d.nodeName}：{d.count} 个
                      </Tag>
                    ))
                  ) : (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      暂无入库记录
                    </Text>
                  )}
                </Space>
              </Space>
            </Card>

            {/* 筛选 + 任务明细表 */}
            <Card
              size="small"
              title="接码任务明细"
              extra={
                <Space size={8}>
                  <Select
                    size="small"
                    allowClear
                    placeholder="按渠道筛选"
                    value={filterChannel || undefined}
                    onChange={(v) => setFilterChannel(v || '')}
                    style={{ width: 160 }}
                    options={channels.map((c) => ({ value: c.id, label: c.name }))}
                  />
                  <Select
                    size="small"
                    allowClear
                    placeholder="按落地机器筛选"
                    value={filterNode || undefined}
                    onChange={(v) => setFilterNode(v || '')}
                    style={{ width: 180 }}
                    options={nodes.map((n) => ({ value: n.nodeId, label: n.nodeName }))}
                  />
                </Space>
              }
            >
              <Table
                size="small"
                rowKey="id"
                columns={columns}
                dataSource={tasks}
                loading={statusQ.isLoading}
                pagination={{ pageSize: 20, showSizeChanger: false }}
                scroll={{ x: 980 }}
              />
            </Card>
          </Space>
        ) : null}
      </section>
    </div>
  );
}
