import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Badge,
  Button,
  Card,
  Col,
  Input,
  Popconfirm,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  ClearOutlined,
  CloudServerOutlined,
  CopyOutlined,
  PlayCircleOutlined,
  RedoOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost } from '../api.js';

const { Text } = Typography;
const { TextArea } = Input;

function countParsedPhones(raw) {
  const seen = new Set();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = line.match(/\b(1[3-9]\d{9})\b/);
    if (m) seen.add(m[1]);
  }
  return seen.size;
}

const JOB_STATUS_TAG = {
  preparing: { color: 'default', text: '写入清单中' },
  queued: { color: 'default', text: '排队待认领' },
  running: { color: 'processing', text: '执行中' },
  done: { color: 'success', text: '已完成' },
  failed: { color: 'error', text: '异常中止' },
  stopped: { color: 'warning', text: '已停止' },
};

export default function SmsListSlotsPanel({ nodes = [] }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();

  const [slots, setSlots] = useState(() =>
    [1, 2, 3, 4, 5].map((slotIndex) => ({
      slotIndex,
      smsUrl: '',
      targetNodeId: '',
      sourceTag: '',
      rawText: '',
    })),
  );
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retryBusyId, setRetryBusyId] = useState('');

  const statusQ = useQuery({
    queryKey: ['sms-list-status'],
    queryFn: () => apiGet('/api/sms-list/status'),
    refetchInterval: 4000,
  });

  const data = statusQ.data || {};
  const jobs = data.jobs || [];
  const failedSummary = data.failedSummary || { sms_failed: [], risk_blocked: [], proxy_error: [] };
  const proxyStatus = data.proxyStatus || { activeCount: 0, exhaustedCount: 0, totalRemaining: 0, allExhausted: true };

  const nodeOptions = useMemo(
    () =>
      nodes
        .filter((n) => !n.isConsoleOnly && !String(n.nodeId || '').toLowerCase().startsWith('desktop-'))
        .map((n) => {
          const cap = Number(n.maxAccounts || 0);
          const used = Number(n.boundAccountCount || 0);
          const full = cap > 0 && used >= cap;
          const offline = !n.online;
          const draining = n.status === 'draining' || n.displayStatus === 'draining';
          const disabled = offline || !n.enabled || draining || full;
          const tag = offline ? '离线' : !n.enabled ? '已停用' : draining ? '排空中' : full ? '已满' : '在线';
          return {
            value: n.nodeId,
            label: `${n.nodeName || n.nodeId}（${used}${cap > 0 ? `/${cap}` : ''} · ${tag}）`,
            boundCount: used,
            maxCap: cap,
            disabled,
          };
        }),
    [nodes],
  );

  // 首次加载恢复各槽位上次填的接码链接和落地节点（自动清洗已失效/管理台节点）
  useEffect(() => {
    if (templatesLoaded || !Array.isArray(data.templates) || !nodes.length) return;
    const validNodeIds = new Set(nodeOptions.filter((o) => !o.disabled).map((o) => o.value));
    setSlots((prev) =>
      prev.map((s) => {
        const t = data.templates.find((x) => Number(x.slotIndex) === s.slotIndex);
        if (!t) return s;
        const candidateNode = s.targetNodeId || t.targetNodeId || '';
        return {
          ...s,
          smsUrl: s.smsUrl || t.smsUrl || '',
          targetNodeId: validNodeIds.has(candidateNode) ? candidateNode : '',
          sourceTag: s.sourceTag || t.sourceTag || '',
        };
      }),
    );
    setTemplatesLoaded(true);
  }, [data.templates, templatesLoaded, nodes.length, nodeOptions]);

  const updateSlot = (idx, patch) => {
    setSlots((prev) => prev.map((s) => (s.slotIndex === idx ? { ...s, ...patch } : s)));
  };

  const handleStart = async (targetSlots) => {
    const filled = targetSlots.filter((s) => countParsedPhones(s.rawText) > 0);
    if (!filled.length) {
      message.warning('请先在对应槽位粘贴至少一个 11 位手机号');
      return;
    }
    for (const s of filled) {
      if (!s.targetNodeId) {
        message.warning(`槽位 #${s.slotIndex} 请先选择目标落地云服务器`);
        return;
      }
      const sel = nodeOptions.find((o) => o.value === s.targetNodeId);
      if (!sel || sel.disabled) {
        message.warning(`槽位 #${s.slotIndex} 所选服务器不可用，请重新选择在线工作节点`);
        return;
      }
      const cnt = countParsedPhones(s.rawText);
      if (sel.maxCap > 0 && sel.boundCount + cnt > sel.maxCap) {
        message.warning(`槽位 #${s.slotIndex} 预计新增 ${cnt} 号超出节点容量上限（${sel.boundCount}/${sel.maxCap}），请拆分或更换服务器`);
        return;
      }
    }
    setSubmitting(true);
    try {
      const r = await apiPost('/api/sms-list/start', { slots: filled });
      message.success(`已提交 ${r.jobs?.length || 0} 个槽位任务，目标服务器将自动认领执行`);
      // 清空已提交槽位的号码框，保留接码链接与节点
      const submittedIds = new Set(filled.map((s) => s.slotIndex));
      setSlots((prev) => prev.map((s) => (submittedIds.has(s.slotIndex) ? { ...s, rawText: '' } : s)));
      qc.invalidateQueries({ queryKey: ['sms-list-status'] });
    } catch (e) {
      message.error(e.message || '启动失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async (jobId = '') => {
    try {
      await apiPost('/api/sms-list/stop', { jobId });
      message.success(jobId ? '已停止该槽位任务' : '已停止全部进行中的任务');
      qc.invalidateQueries({ queryKey: ['sms-list-status'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  const handleRetryProxy = async (jobId) => {
    setRetryBusyId(jobId);
    try {
      await apiPost('/api/sms-list/retry-proxy', { jobId });
      message.success('已为「代理异常」的号码创建补跑任务');
      qc.invalidateQueries({ queryKey: ['sms-list-status'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setRetryBusyId('');
    }
  };

  const handleClear = async () => {
    try {
      await apiPost('/api/sms-list/clear', {});
      message.success('已清空历史清单记录');
      qc.invalidateQueries({ queryKey: ['sms-list-status'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  const copyList = (list, label) => {
    if (!list.length) return message.info(`暂无${label}`);
    const text = list.map((it) => `${it.com ? `${it.com} ` : ''}${it.phone}`).join('\n');
    navigator.clipboard.writeText(text).then(
      () => message.success(`已复制 ${list.length} 条${label}`),
      () => message.error('复制失败，请手动选中复制'),
    );
  };

  const runningCount = jobs.filter((j) => j.status === 'running' || j.status === 'queued' || j.status === 'preparing').length;

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      {proxyStatus.allExhausted ? (
        <Alert
          type="error"
          showIcon
          message="动态代理池不可用 / 全部已耗尽，已禁止启动接码"
          description="为防止服务器固定 IP 裸奔触发风控，必须先在「代理设置」添加或重新启用至少 1 条可用动态代理 API 链接。"
        />
      ) : (
        <Alert
          type="info"
          showIcon
          message={
            <Space wrap size={12}>
              <span>
                全局动态代理池：<Tag color="green">可用 {proxyStatus.activeCount} 个</Tag>
                {proxyStatus.exhaustedCount > 0 && <Tag color="red">已耗尽 {proxyStatus.exhaustedCount} 个</Tag>}
                <Tag color="blue">预估剩余 {proxyStatus.totalRemaining} IP</Tag>
              </span>
              <Text type="secondary" style={{ fontSize: 12 }}>
                两轮策略：首轮 40s 快扫 → 二轮自动复核慢卡并预留 90s，仍无短信直接归档不可用卡；同机自动串行，异机真并行
              </Text>
            </Space>
          }
        />
      )}

      <Space wrap>
        <Button
          type="primary"
          icon={<PlayCircleOutlined />}
          disabled={proxyStatus.allExhausted}
          loading={submitting}
          onClick={() => handleStart(slots)}
        >
          一键启动所有已填槽位
        </Button>
        <Button danger icon={<StopOutlined />} disabled={runningCount === 0} onClick={() => handleStop('')}>
          停止全部 ({runningCount})
        </Button>
        <Popconfirm
          title="确认清空所有已完成的历史清单任务记录？"
          disabled={runningCount > 0}
          onConfirm={handleClear}
        >
          <Button icon={<ClearOutlined />} disabled={runningCount > 0}>清空记录</Button>
        </Popconfirm>
        <Button icon={<ReloadOutlined />} loading={statusQ.isFetching} onClick={() => statusQ.refetch()}>
          刷新
        </Button>
      </Space>

      <Row gutter={[12, 12]}>
        {slots.map((slot) => {
          const parsedCount = countParsedPhones(slot.rawText);
          const selNode = nodeOptions.find((n) => n.value === slot.targetNodeId);
          return (
            <Col xs={24} lg={12} xl={8} key={slot.slotIndex}>
              <Card
                size="small"
                title={
                  <Space size={6}>
                    <Badge count={slot.slotIndex} style={{ backgroundColor: '#4f46e5' }} />
                    <span>接码槽位 #{slot.slotIndex}</span>
                    {parsedCount > 0 && <Tag color="purple">识别 {parsedCount} 号</Tag>}
                  </Space>
                }
                extra={
                  <Button
                    size="small"
                    type="primary"
                    ghost
                    disabled={proxyStatus.allExhausted || parsedCount === 0}
                    loading={submitting}
                    onClick={() => handleStart([slot])}
                  >
                    启动本槽
                  </Button>
                }
              >
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Input
                    size="small"
                    placeholder="取码地址（如 http://sms.newszfang.vip:3000/xxxx）"
                    value={slot.smsUrl}
                    onChange={(e) => updateSlot(slot.slotIndex, { smsUrl: e.target.value })}
                  />
                  <Space.Compact style={{ width: '100%' }}>
                    <Select
                      size="small"
                      style={{ width: '68%' }}
                      placeholder="选择目标落地服务器（必选）"
                      value={slot.targetNodeId || undefined}
                      options={nodeOptions}
                      onChange={(v) => updateSlot(slot.slotIndex, { targetNodeId: v })}
                    />
                    <Input
                      size="small"
                      style={{ width: '32%' }}
                      placeholder="来源标签(可选)"
                      value={slot.sourceTag}
                      onChange={(e) => updateSlot(slot.slotIndex, { sourceTag: e.target.value })}
                    />
                  </Space.Compact>
                  <TextArea
                    rows={5}
                    placeholder={'一行一个号，自动识别，例如：\nCOM97 13027682152\n13250840171'}
                    value={slot.rawText}
                    onChange={(e) => updateSlot(slot.slotIndex, { rawText: e.target.value })}
                  />
                  {selNode && parsedCount > 0 && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      <CloudServerOutlined /> 落地后预计：{selNode.boundCount} + {parsedCount} ≈ {selNode.boundCount + parsedCount} 个有效号（已入池号自动跳过）
                    </Text>
                  )}
                </Space>
              </Card>
            </Col>
          );
        })}
      </Row>

      <Card size="small" title="槽位任务实时进度（由目标服务器本机认领执行，关网页不中断）">
        <Table
          size="small"
          rowKey="jobId"
          pagination={{ pageSize: 8 }}
          dataSource={jobs}
          columns={[
            { title: '槽位', dataIndex: 'slotIndex', width: 62, render: (v) => <Tag color="blue">#{v}</Tag> },
            { title: '来源', dataIndex: 'sourceTag', width: 100, render: (v) => v || '—' },
            { title: '落地服务器', dataIndex: 'targetNodeName', width: 150 },
            {
              title: '状态',
              dataIndex: 'status',
              width: 96,
              render: (st) => {
                const t = JOB_STATUS_TAG[st] || { color: 'default', text: st };
                return <Tag color={t.color}>{t.text}</Tag>;
              },
            },
            {
              title: '进度（成功 / 失败 / 总待导 / 跳过）',
              width: 210,
              render: (_, r) => (
                <Space size={4}>
                  <Tag color="green">成 {r.successCount}</Tag>
                  <Tag color="red">败 {r.failCount}</Tag>
                  <Tag>共 {r.totalCount}</Tag>
                  {r.skippedCount > 0 && <Tag color="default">跳 {r.skippedCount}</Tag>}
                </Space>
              ),
            },
            { title: '当前说明', dataIndex: 'message', ellipsis: true },
            {
              title: '操作',
              width: 155,
              render: (_, r) => (
                <Space size={4}>
                  {(r.status === 'running' || r.status === 'queued') && (
                    <Button size="small" danger onClick={() => handleStop(r.jobId)}>停止</Button>
                  )}
                  {r.failCount > 0 && r.status !== 'running' && r.status !== 'queued' && r.status !== 'preparing' && (
                    <Popconfirm
                      title="确认重跑该批次中的「代理异常」号码？"
                      description="仅针对代理网络波动未发码的号码重新分配动态代理 IP 补跑，不会改动已入池账号"
                      okText="确认补跑"
                      cancelText="取消"
                      onConfirm={() => handleRetryProxy(r.jobId)}
                    >
                      <Button size="small" icon={<RedoOutlined />} loading={retryBusyId === r.jobId}>
                        重跑代理异常
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card size="small" title="异常号码统一归档（不可用卡 / 风控拦截 / 代理异常）">
        <Row gutter={[12, 12]}>
          {[
            { key: 'sms_failed', title: '🔴 不可用卡（二轮90s仍无短信）', color: '#dc2626' },
            { key: 'risk_blocked', title: '🟠 风控 / 频控拦截', color: '#d97706' },
            { key: 'proxy_error', title: '⚪ 代理异常（可点上方重跑）', color: '#64748b' },
          ].map((sec) => {
            const list = failedSummary[sec.key] || [];
            return (
              <Col xs={24} md={8} key={sec.key}>
                <Card
                  size="small"
                  title={<span style={{ color: sec.color, fontSize: 13 }}>{sec.title} ({list.length})</span>}
                  extra={
                    <Button size="small" icon={<CopyOutlined />} onClick={() => copyList(list, sec.title)}>
                      复制
                    </Button>
                  }
                >
                  <div style={{ maxHeight: 180, overflowY: 'auto', fontSize: 12, fontFamily: 'monospace' }}>
                    {list.length === 0 ? (
                      <Text type="secondary">暂无记录</Text>
                    ) : (
                      list.map((it) => (
                        <div key={it.id} style={{ padding: '2px 0', borderBottom: '1px dashed #f1f5f9' }}>
                          <b>{it.com ? `${it.com} ` : ''}{it.phone}</b>
                          {it.delayedSmsFound && <Tag color="gold" style={{ marginLeft: 4 }}>慢卡</Tag>}
                          <div style={{ color: '#64748b', fontSize: 11 }}>{it.message}</div>
                        </div>
                      ))
                    )}
                  </div>
                </Card>
              </Col>
            );
          })}
        </Row>
      </Card>
    </Space>
  );
}
