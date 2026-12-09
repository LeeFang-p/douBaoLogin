import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Badge,
  Button,
  Card,
  Checkbox,
  Col,
  Input,
  Popconfirm,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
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

function fmtTs(ts) {
  const n = Number(ts || 0);
  if (!n || Number.isNaN(n)) return '—';
  const d = new Date(n);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function itemKeyOf(it) {
  return String(it?.phone || it?.id || '');
}

async function writeClipboardText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('clipboard_failed');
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
  const [selectedBySec, setSelectedBySec] = useState({
    sms_failed: [],
    risk_blocked: [],
    proxy_error: [],
  });
  const [copyWithMeta, setCopyWithMeta] = useState(false);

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
    const plannedByNode = new Map();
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
      const nextPlanned = (plannedByNode.get(s.targetNodeId) || 0) + cnt;
      if (sel.maxCap > 0 && sel.boundCount + nextPlanned > sel.maxCap) {
        message.warning(`槽位 #${s.slotIndex} 累计预计新增 ${nextPlanned} 号超出节点「${sel.label}」容量上限（${sel.boundCount}/${sel.maxCap}），请拆分或更换服务器`);
        return;
      }
      plannedByNode.set(s.targetNodeId, nextPlanned);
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

  const formatCopyLine = (it) => {
    const base = `${it.com ? `${it.com} ` : ''}${it.phone}`;
    if (!copyWithMeta) return base;
    const ts = fmtTs(it.updatedAt || it.createdAt);
    const src = it.sourceTag ? ` [${it.sourceTag}]` : '';
    const msg = it.message ? ` · ${it.message}` : '';
    return `${base} [${ts}]${src}${msg}`;
  };

  const copyItems = async (list, label) => {
    if (!list.length) return message.info(`暂无可复制的${label}`);
    const text = list.map(formatCopyLine).join('\n');
    try {
      await writeClipboardText(text);
      message.success(list.length === 1 ? `已复制 ${list[0].com ? `${list[0].com} ` : ''}${list[0].phone}` : `已复制 ${list.length} 条${label}`);
    } catch {
      message.error('复制失败，请手动选中复制');
    }
  };

  const toggleOneInSec = (secKey, k) => {
    setSelectedBySec((prev) => {
      const cur = new Set(prev[secKey] || []);
      if (cur.has(k)) cur.delete(k);
      else cur.add(k);
      return { ...prev, [secKey]: Array.from(cur) };
    });
  };

  const selectAllInSec = (secKey, list) => {
    setSelectedBySec((prev) => ({
      ...prev,
      [secKey]: list.map(itemKeyOf),
    }));
  };

  const invertInSec = (secKey, list) => {
    setSelectedBySec((prev) => {
      const cur = new Set(prev[secKey] || []);
      const next = list.map(itemKeyOf).filter((k) => !cur.has(k));
      return { ...prev, [secKey]: next };
    });
  };

  const clearSelInSec = (secKey) => {
    setSelectedBySec((prev) => ({ ...prev, [secKey]: [] }));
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
                两轮自适应策略：首轮 45s 快扫 → 二轮/补跑自动按历史收码延迟+20s（无收码记录延长至 120s）终审；同机自动串行，异机真并行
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
              width: 205,
              render: (_, r) => (
                <Space size={4}>
                  <Tag color="green">成 {r.successCount}</Tag>
                  <Tag color="red">败 {r.failCount}</Tag>
                  <Tag>共 {r.totalCount}</Tag>
                  {r.skippedCount > 0 && <Tag color="default">跳 {r.skippedCount}</Tag>}
                </Space>
              ),
            },
            {
              title: '时间（创建 / 完成）',
              key: 'time',
              width: 155,
              render: (_, r) => (
                <div style={{ fontSize: 11, lineHeight: 1.4, fontFamily: 'monospace', color: '#475569' }}>
                  <div>起 {fmtTs(r.startedAt || r.createdAt)}</div>
                  {r.finishedAt > 0 && <div style={{ color: '#64748b' }}>完 {fmtTs(r.finishedAt)}</div>}
                </div>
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
                  {(r.proxyFailCount > 0 || (r.proxyFailCount === undefined && r.failCount > 0)) && r.status !== 'running' && r.status !== 'queued' && r.status !== 'preparing' && (
                    <Popconfirm
                      title={`确认重跑该批次中的「代理异常」号码${r.proxyFailCount ? `（${r.proxyFailCount} 个）` : ''}？`}
                      description="仅针对代理网络波动未发码/超时号码重新分配动态代理 IP 补跑，不会改动已入池账号"
                      okText="确认补跑"
                      cancelText="取消"
                      onConfirm={() => handleRetryProxy(r.jobId)}
                    >
                      <Button size="small" icon={<RedoOutlined />} loading={retryBusyId === r.jobId}>
                        重跑代理异常{r.proxyFailCount ? ` (${r.proxyFailCount})` : ''}
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card
        size="small"
        title="异常号码统一归档（不可用卡 / 风控拦截 / 代理异常 · 自动过滤已补跑入池号）"
        extra={
          <Checkbox checked={copyWithMeta} onChange={(e) => setCopyWithMeta(e.target.checked)} style={{ fontSize: 12 }}>
            复制时附带时间与原因
          </Checkbox>
        }
      >
        <Row gutter={[12, 12]}>
          {[
            { key: 'sms_failed', title: '🔴 不可用卡（终审仍无短信）', shortLabel: '不可用卡', color: '#dc2626' },
            { key: 'risk_blocked', title: '🟠 风控 / 频控拦截', shortLabel: '风控拦截号', color: '#d97706' },
            { key: 'proxy_error', title: '⚪ 代理异常（可点上方重跑）', shortLabel: '代理异常号', color: '#64748b' },
          ].map((sec) => {
            const list = failedSummary[sec.key] || [];
            const validKeySet = new Set(list.map(itemKeyOf));
            const activeSelSet = new Set((selectedBySec[sec.key] || []).filter((k) => validKeySet.has(k)));
            const selList = list.filter((it) => activeSelSet.has(itemKeyOf(it)));
            return (
              <Col xs={24} md={8} key={sec.key}>
                <Card
                  size="small"
                  title={<span style={{ color: sec.color, fontSize: 13 }}>{sec.title} ({list.length})</span>}
                  extra={
                    <Button
                      size="small"
                      icon={<CopyOutlined />}
                      disabled={list.length === 0}
                      onClick={() => copyItems(list, sec.shortLabel)}
                    >
                      复制全部
                    </Button>
                  }
                >
                  {list.length > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 4,
                        paddingBottom: 6,
                        marginBottom: 6,
                        borderBottom: '1px solid #e2e8f0',
                      }}
                    >
                      <Space size={4} wrap>
                        <Button size="small" style={{ fontSize: 11, padding: '0 6px' }} onClick={() => selectAllInSec(sec.key, list)}>
                          全选
                        </Button>
                        <Button size="small" style={{ fontSize: 11, padding: '0 6px' }} onClick={() => invertInSec(sec.key, list)}>
                          反选
                        </Button>
                        {selList.length > 0 && (
                          <Button size="small" type="text" style={{ fontSize: 11, padding: '0 4px' }} onClick={() => clearSelInSec(sec.key)}>
                            取消
                          </Button>
                        )}
                      </Space>
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<CopyOutlined />}
                        disabled={selList.length === 0}
                        style={{ fontSize: 11 }}
                        onClick={() => copyItems(selList, `已选${sec.shortLabel}`)}
                      >
                        复制已选 ({selList.length})
                      </Button>
                    </div>
                  )}
                  <div style={{ maxHeight: 230, overflowY: 'auto', fontSize: 12, fontFamily: 'monospace' }}>
                    {list.length === 0 ? (
                      <Text type="secondary">暂无记录</Text>
                    ) : (
                      list.map((it) => {
                        const k = itemKeyOf(it);
                        const checked = activeSelSet.has(k);
                        const tsText = fmtTs(it.updatedAt || it.createdAt);
                        return (
                          <div
                            key={it.id}
                            style={{
                              padding: '4px 2px',
                              borderBottom: '1px dashed #f1f5f9',
                              background: checked ? '#eef2ff' : 'transparent',
                              borderRadius: 4,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                              <div
                                style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', flexWrap: 'wrap', minWidth: 0 }}
                                onClick={() => toggleOneInSec(sec.key, k)}
                              >
                                <Checkbox checked={checked} onClick={(e) => e.stopPropagation()} onChange={() => toggleOneInSec(sec.key, k)} />
                                <b>{it.com ? `${it.com} ` : ''}{it.phone}</b>
                                {it.delayedSmsFound && <Tag color="gold" style={{ margin: 0, fontSize: 10, lineHeight: '16px' }}>慢卡</Tag>}
                              </div>
                              <Tooltip title="单独复制该号码">
                                <Button
                                  size="small"
                                  type="text"
                                  icon={<CopyOutlined />}
                                  style={{ padding: '0 4px', height: 20, fontSize: 11, flexShrink: 0 }}
                                  onClick={() => copyItems([it], '单条号码')}
                                >
                                  复制
                                </Button>
                              </Tooltip>
                            </div>
                            <div style={{ paddingLeft: 22, color: '#94a3b8', fontSize: 11, marginTop: 1 }}>
                              <span>🕒 {tsText}</span>
                              {it.targetNodeName && <span style={{ marginLeft: 6 }}>· {it.targetNodeName}</span>}
                              {it.sourceTag && <span style={{ marginLeft: 6 }}>· {it.sourceTag}</span>}
                            </div>
                            <div style={{ paddingLeft: 22, color: '#64748b', fontSize: 11, marginTop: 1 }}>{it.message}</div>
                          </div>
                        );
                      })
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
