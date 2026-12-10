import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Drawer,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  CheckCircleOutlined,
  ClusterOutlined,
  DisconnectOutlined,
  HistoryOutlined,
  LinkOutlined,
  PauseCircleOutlined,
  QrcodeOutlined,
  ReloadOutlined,
  SearchOutlined,
  SyncOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost, fmtAgoShort } from '../api.js';
import { SectionHeader, StatsRow } from '../ui.jsx';
import DouyinBindModal from '../components/DouyinBindModal.jsx';

export default function AccountsPage({ onOpenImport }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [session, setSession] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [douyinFilter, setDouyinFilter] = useState('');
  const [busyId, setBusyId] = useState('');
  const [nurtureDrawerId, setNurtureDrawerId] = useState('');
  const [disableBatchBusy, setDisableBatchBusy] = useState(false);
  const [selectedRowKeys, setSelectedRowKeys] = useState([]);
  const [rebindOpen, setRebindOpen] = useState(false);
  const [targetNodeId, setTargetNodeId] = useState('');
  const [rebindBusy, setRebindBusy] = useState(false);
  const [douyinModal, setDouyinModal] = useState({ account: null, mode: 'auto', autoStart: false });

  const nodesQ = useQuery({
    queryKey: ['cluster-nodes'],
    queryFn: () => apiGet('/api/cluster/nodes'),
  });

  const onConfirmBatchRebind = async () => {
    if (!targetNodeId) return message.warning('请先选择目标服务器');
    setRebindBusy(true);
    try {
      const r = await apiPost('/api/accounts/batch-bind-node', {
        accountIds: selectedRowKeys,
        nodeId: targetNodeId,
      });
      message.success(`已将 ${r.updated} 个账号换绑至「${r.nodeName}」`);
      setRebindOpen(false);
      setSelectedRowKeys([]);
      setTargetNodeId('');
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setRebindBusy(false);
    }
  };

  const listQ = useQuery({
    queryKey: ['accounts-list', page, pageSize, q, kind, session, nodeId, douyinFilter],
    queryFn: () => {
      const p = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (q.trim()) p.set('q', q.trim());
      if (kind) p.set('kind', kind);
      if (session) p.set('session', session);
      if (nodeId) p.set('nodeId', nodeId);
      if (douyinFilter) p.set('douyin', douyinFilter);
      return apiGet(`/api/accounts/list?${p.toString()}`);
    },
  });

  const detailQ = useQuery({
    queryKey: ['account-nurture-detail', nurtureDrawerId],
    queryFn: () => apiGet(`/api/accounts/${encodeURIComponent(nurtureDrawerId)}/nurture`),
    enabled: Boolean(nurtureDrawerId),
  });

  const data = listQ.data || {};
  const summary = data.summary || {};

  const onToggleDisableOne = async (r) => {
    const nextDisabled = !r.disabled;
    setBusyId(`dis-${r.id}`);
    try {
      await apiPost('/api/accounts/set-disabled', { id: r.id, disabled: nextDisabled });
      message.success(nextDisabled ? `已停用「${r.name}」` : `已启用「${r.name}」`);
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setBusyId('');
    }
  };

  const onSetDisabledBatch = async ({ disabled }) => {
    setDisableBatchBusy(true);
    try {
      const payload = { ids: selectedRowKeys, disabled };
      const r = await apiPost('/api/accounts/set-disabled', payload);
      message.success(`${disabled ? '停用' : '启用'}完成：共 ${r.affected || 0} 个账号`);
      setSelectedRowKeys([]);
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setDisableBatchBusy(false);
    }
  };

  const onInspectOne = async (id) => {
    setBusyId(`insp-${id}`);
    try {
      await apiPost(`/api/accounts/${encodeURIComponent(id)}/inspect`);
      message.success('检测已更新');
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setBusyId('');
    }
  };

  const onFixWatermark = async (id) => {
    setBusyId(`wm-${id}`);
    try {
      const r = await apiPost('/api/watermark/apply', { id });
      if (r.bizOk) message.success('去水印已设为无水印');
      else message.warning(r.error || '去水印未完成');
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setBusyId('');
    }
  };

  const onUnbindDouyinOne = async (r) => {
    setBusyId(`dyu-${r.id}`);
    try {
      const res = await apiPost(`/api/accounts/${encodeURIComponent(r.id)}/douyin-unbind`, {});
      message.success(res?.state?.message || '已手动解绑抖音并刷新最新 Cookie');
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message || '解绑抖音失败');
    } finally {
      setBusyId('');
    }
  };

  const onCheckDouyinStatusOne = async (r) => {
    setBusyId(`dyc-${r.id}`);
    try {
      const res = await apiPost(`/api/accounts/${encodeURIComponent(r.id)}/douyin-status`, {});
      message.success(
        res?.douyinBound
          ? `已绑定抖音${res.douyinScreenName ? `：${res.douyinScreenName}` : ''}`
          : (res?.douyinEverBound ? '当前未绑定（历史曾绑定过抖音）' : '当前未绑定（从未绑定过）'),
      );
      qc.invalidateQueries({ queryKey: ['accounts-list'] });
    } catch (e) {
      message.error(e.message || '检测绑定状态失败');
    } finally {
      setBusyId('');
    }
  };

  const columns = [
    {
      title: '账号 / 官方 UID',
      key: 'name',
      width: 215,
      render: (_, r) => (
        <div>
          <Space size={4} wrap>
            <strong style={{ fontSize: 13, opacity: r.disabled ? 0.55 : 1 }}>{r.name}</strong>
            <Tag color={r.accountKind === 'lark' ? 'purple' : 'blue'} style={{ margin: 0, fontSize: 11 }}>
              {r.accountKind === 'lark' ? '飞书' : '原生'}
            </Tag>
            {r.disabled && <Tag color="default" style={{ margin: 0, fontSize: 11 }}>已停用</Tag>}
          </Space>
          <div className="mono" style={{ fontSize: 11, color: '#64748b' }}>
            {r.phone || r.doubaoMobile || '—'}
          </div>
          {r.userId && (
            <div className="mono" style={{ fontSize: 10, color: '#94a3b8' }} title={`豆包官方账号ID: ${r.userId}`}>
              UID {r.userId}
            </div>
          )}
        </div>
      ),
    },
    {
      title: '绑定服务器',
      key: 'boundServer',
      width: 165,
      render: (_, r) => (
        <div style={{ fontSize: 12, lineHeight: 1.4 }}>
          <Space size={4} wrap>
            <span style={{ fontWeight: 500, color: '#0f172a' }}>
              {r.boundNodeRemark || r.boundNodeName || '未绑定'}
            </span>
            {r.boundNodeId && !r.boundNodeOnline && <Tag color="default" style={{ margin: 0, fontSize: 10 }}>离线</Tag>}
            {r.boundNodeStatus === 'circuit_open' && <Tag color="error" style={{ margin: 0, fontSize: 10 }}>熔断</Tag>}
            {r.boundNodeStatus === 'draining' && <Tag color="purple" style={{ margin: 0, fontSize: 10 }}>排空</Tag>}
          </Space>
          <div className="mono" style={{ fontSize: 11, color: '#64748b' }}>
            {r.boundNodeIp || r.boundNodeName || ''}
          </div>
        </div>
      ),
    },
    {
      title: '会话',
      key: 'session',
      width: 100,
      render: (_, r) => (
        <Space size={4}>
          <Tag color={r.sessionValid ? 'success' : 'error'} style={{ margin: 0 }}>
            {r.sessionValid ? '有效' : '失效'}
          </Tag>
          {r.sessionRemainingDays != null && <span className="mono" style={{ fontSize: 11, color: '#64748b' }}>{r.sessionRemainingDays}d</span>}
        </Space>
      ),
    },
    {
      title: '2.0 Fast 额度',
      key: 'quota',
      width: 115,
      render: (_, r) =>
        r.dedicatedTo25 ? (
          <Tag color="purple" style={{ margin: 0 }}>专供 2.5</Tag>
        ) : (
          <Tag color={r.quotaRemaining <= 0 ? 'error' : r.quotaRemaining === 1 ? 'warning' : 'default'} style={{ margin: 0 }}>
            {r.quotaUsed}/{r.quotaLimit} · 剩{r.quotaRemaining}
          </Tag>
        ),
    },
    {
      title: '会员 / 特惠',
      key: 'sub',
      width: 175,
      render: (_, r) => {
        if (r.isVip) {
          return (
            <div>
              <Space size={4}>
                <Tag color="success" style={{ margin: 0 }}>💎 {r.tierName}</Tag>
                {r.vipRemainingText && <Tag color={r.vipExpiringSoon ? 'warning' : 'blue'} style={{ margin: 0 }}>{r.vipRemainingText}</Tag>}
              </Space>
              <div style={{ fontSize: 11, color: '#64748b' }}>{r.expiresAtText}</div>
            </div>
          );
        }
        if (r.hasDiscount) {
          return <Tag color="volcano" style={{ margin: 0 }}>🔥 特惠 ¥{r.lowestPriceYuan}</Tag>;
        }
        return <span style={{ fontSize: 12, color: '#64748b' }}>免费 · ¥{r.stdMonthlyYuan}</span>;
      },
    },
    {
      title: '健康度 / 冷却',
      key: 'health',
      width: 175,
      render: (_, r) => {
        if (r.warmup?.warmingUp) {
          return (
            <Button type="link" size="small" style={{ padding: 0, height: 'auto', textAlign: 'left' }} onClick={() => setNurtureDrawerId(r.id)}>
              <div>
                <Tag color="processing" style={{ margin: 0 }}>
                  {r.warmup.rebindProtect ? '换绑保护' : '新号静默'} · 剩{r.warmup.remainingMin}分
                </Tag>
              </div>
            </Button>
          );
        }
        const c = r.healthLevel === 'healthy' ? 'success' : r.healthLevel === 'subhealthy' ? 'warning' : 'error';
        return (
          <Button type="link" size="small" style={{ padding: 0, height: 'auto', textAlign: 'left' }} onClick={() => setNurtureDrawerId(r.id)}>
            <Space size={4}>
              <Tag color={c} style={{ margin: 0 }}>{r.healthScore}分 · {r.healthLabel}</Tag>
            </Space>
          </Button>
        );
      },
    },
    {
      title: '去水印',
      key: 'wm',
      width: 80,
      render: (_, r) =>
        r.watermarkStatus === 'done' ? (
          <Tag color="success" style={{ margin: 0 }}>无水印</Tag>
        ) : (
          <Tooltip title={!r.boundNodeId ? '请先绑定工作节点' : !r.boundNodeOnline ? '绑定服务器当前离线' : !r.sessionValid ? '会话已失效' : r.warmup?.warmingUp ? '静默保护期内，到期前自动补设' : ''}>
            <Button
              size="small"
              type="link"
              style={{ padding: 0 }}
              disabled={Boolean(r.disabled) || !r.boundNodeId || !r.boundNodeOnline || !r.sessionValid || Boolean(r.warmup?.warmingUp)}
              loading={busyId === `wm-${r.id}`}
              onClick={() => onFixWatermark(r.id)}
            >
              补设
            </Button>
          </Tooltip>
        ),
    },
    {
      title: '注册 / 入池',
      key: 'createdAt',
      width: 132,
      render: (_, r) => {
        const fmt = (ts, withYear = false) => {
          if (!ts) return '—';
          const d = new Date(Number(ts));
          const yy = d.getFullYear();
          const mm = String(d.getMonth() + 1).padStart(2, '0');
          const dd = String(d.getDate()).padStart(2, '0');
          const hh = String(d.getHours()).padStart(2, '0');
          const mi = String(d.getMinutes()).padStart(2, '0');
          return withYear ? `${yy}-${mm}-${dd}` : `${mm}-${dd} ${hh}:${mi}`;
        };
        return (
          <div className="mono" style={{ fontSize: 11, lineHeight: 1.45 }}>
            <div style={{ color: '#0f172a' }} title="豆包官方注册时间">
              注 {fmt(r.doubaoRegisteredAt, true)}
            </div>
            <div style={{ color: '#64748b' }} title="本系统入池时间">
              入 {fmt(r.createdAt, false)}
            </div>
          </div>
        );
      },
    },
    {
      title: '抖音绑定 / 历史',
      key: 'douyin',
      width: 170,
      render: (_, r) => {
        const canAct = r.sessionValid && (!r.boundNodeId || r.boundNodeOnline);
        const histTip = r.douyinEverBound
          ? `历史曾绑定过抖音${r.douyinBindCount ? `（累计 ${r.douyinBindCount} 次）` : ''}${r.douyinLastScreenName ? ` · 最近抖音号：${r.douyinLastScreenName}` : ''}`
          : (r.douyinCheckedAt > 0 ? '已检测：从未绑定过抖音' : '尚未检测当前绑定状态');
        return (
          <div style={{ lineHeight: 1.55 }}>
            <Space size={4} wrap>
              {r.douyinBound ? (
                <Tag color="success" style={{ margin: 0, fontSize: 11 }}>
                  已绑{r.douyinScreenName ? `:${r.douyinScreenName}` : ''}
                </Tag>
              ) : r.douyinCheckedAt > 0 ? (
                <Tag color="default" style={{ margin: 0, fontSize: 11 }}>未绑定</Tag>
              ) : (
                <Tag style={{ margin: 0, fontSize: 11, opacity: 0.7 }}>未检测</Tag>
              )}
              <Tooltip title={canAct ? '实时判断当前抖音绑定状态' : '会话失效或绑定节点离线'}>
                <Button
                  type="text"
                  size="small"
                  style={{ padding: '0 4px', height: 20 }}
                  icon={<SyncOutlined spin={busyId === `dyc-${r.id}`} style={{ fontSize: 12 }} />}
                  disabled={!canAct}
                  onClick={() => onCheckDouyinStatusOne(r)}
                />
              </Tooltip>
            </Space>
            <div style={{ marginTop: 2 }}>
              <Tooltip title={histTip}>
                {r.douyinEverBound ? (
                  <Tag color="purple" icon={<HistoryOutlined />} style={{ margin: 0, fontSize: 11 }}>
                    曾绑过{r.douyinBindCount > 1 ? `(${r.douyinBindCount}次)` : ''}{!r.douyinBound ? '·已解' : ''}
                  </Tag>
                ) : r.douyinCheckedAt > 0 ? (
                  <span style={{ fontSize: 11, color: '#94a3b8' }}>从未绑过</span>
                ) : (
                  <span style={{ fontSize: 11, color: '#cbd5e1' }}>点↻查状态</span>
                )}
              </Tooltip>
            </div>
          </div>
        );
      },
    },
    {
      title: '操作',
      key: 'act',
      width: 300,
      render: (_, r) => {
        const canDouyin = r.sessionValid && (!r.boundNodeId || r.boundNodeOnline);
        return (
          <Space size={4} wrap>
            <Tooltip title={!canDouyin ? '会话已失效或绑定节点离线' : '扫码绑定抖音后按可配置秒数自动解绑并刷新 CK'}>
              <Button
                size="small"
                type="primary"
                ghost
                icon={<QrcodeOutlined />}
                disabled={!canDouyin}
                onClick={() => setDouyinModal({ account: r, mode: 'auto', autoStart: false })}
              >
                闪绑
              </Button>
            </Tooltip>
            <Tooltip title={!canDouyin ? '会话已失效或绑定节点离线' : '手动扫码绑定抖音（保持绑定不自动解绑）并刷新 CK'}>
              <Button
                size="small"
                icon={<LinkOutlined />}
                disabled={!canDouyin}
                onClick={() => setDouyinModal({ account: r, mode: 'manual', autoStart: true })}
              >
                手动绑定
              </Button>
            </Tooltip>
            <Popconfirm
              title={`确认手动解绑「${r.name || r.id}」的抖音并刷新最新 Cookie？（曾绑记录会保留）`}
              okText="确认解绑"
              cancelText="取消"
              disabled={!canDouyin}
              onConfirm={() => onUnbindDouyinOne(r)}
            >
              <Button
                size="small"
                icon={<DisconnectOutlined />}
                disabled={!canDouyin}
                loading={busyId === `dyu-${r.id}`}
              >
                手动解绑
              </Button>
            </Popconfirm>
            <Tooltip title={!r.boundNodeId ? '请先绑定工作节点' : !r.boundNodeOnline ? '绑定服务器当前离线' : !r.sessionValid ? '会话已失效' : r.warmup?.warmingUp ? '静默冷却期内暂不主动探测' : ''}>
              <Button
                size="small"
                disabled={Boolean(r.disabled) || !r.boundNodeId || !r.boundNodeOnline || !r.sessionValid || Boolean(r.warmup?.warmingUp)}
                loading={busyId === `insp-${r.id}`}
                onClick={() => onInspectOne(r.id)}
              >
                重测
              </Button>
            </Tooltip>
            <Button
              size="small"
              type={r.disabled ? 'primary' : 'default'}
              ghost={Boolean(r.disabled)}
              danger={!r.disabled}
              icon={r.disabled ? <CheckCircleOutlined /> : <PauseCircleOutlined />}
              loading={busyId === `dis-${r.id}`}
              onClick={() => onToggleDisableOne(r)}
            >
              {r.disabled ? '启用' : '停用'}
            </Button>
          </Space>
        );
      },
    },
  ];

  return (
    <div className="view-enter" key="view-accounts">
      <StatsRow
        items={[
          { value: summary.total || 0, label: '账号总数', tone: 'accent' },
          { value: summary.valid || 0, label: '启用有效', tone: 'ok' },
          { value: summary.douyinEverBound || 0, label: '曾绑抖音(含已解)', tone: 'info' },
          { value: summary.douyinBound || 0, label: '当前已绑抖音', tone: 'ok' },
          { value: summary.vip || 0, label: '2.5 付费会员', tone: 'info' },
          { value: summary.discount || 0, label: '特惠降价号', warn: (summary.discount || 0) > 0 },
        ]}
      />

      <section className="card">
        <SectionHeader
          icon={<TeamOutlined />}
          title="高密度账号台账"
          desc="精简接口 /api/accounts/list（无 Cookie/日志冗余），点击健康度查看冷却与历史记录"
          action={
            <Space size={6} wrap>
              {selectedRowKeys.length > 0 && (
                <>
                  <Button type="primary" icon={<ClusterOutlined />} onClick={() => setRebindOpen(true)}>
                    批量换绑服务器 ({selectedRowKeys.length})
                  </Button>
                  <Popconfirm
                    title={`确认停用已勾选的 ${selectedRowKeys.length} 个账号？`}
                    okText="确认停用"
                    cancelText="取消"
                    onConfirm={() => onSetDisabledBatch({ disabled: true })}
                  >
                    <Button danger icon={<PauseCircleOutlined />} loading={disableBatchBusy}>
                      停用选中 ({selectedRowKeys.length})
                    </Button>
                  </Popconfirm>
                  <Popconfirm
                    title={`确认启用已勾选的 ${selectedRowKeys.length} 个账号？`}
                    okText="确认启用"
                    cancelText="取消"
                    onConfirm={() => onSetDisabledBatch({ disabled: false })}
                  >
                    <Button icon={<CheckCircleOutlined />} loading={disableBatchBusy}>
                      启用选中 ({selectedRowKeys.length})
                    </Button>
                  </Popconfirm>
                </>
              )}
              <Button icon={<ReloadOutlined />} loading={listQ.isFetching} onClick={() => listQ.refetch()}>刷新</Button>
            </Space>
          }
        />

        <Space size={8} wrap style={{ marginBottom: 10 }}>
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: '#94a3b8' }} />}
            placeholder="搜昵称 / 手机号 / 节点"
            value={q}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
            style={{ width: 220 }}
          />
          <Select
            value={kind}
            onChange={(v) => { setKind(v); setPage(1); }}
            style={{ width: 150 }}
            options={[
              { value: '', label: '全部号型/会员' },
              { value: 'doubao', label: '豆包原生号' },
              { value: 'lark', label: '飞书号' },
              { value: 'vip', label: '💎 2.5 付费会员' },
              { value: 'discount', label: '🔥 特惠降价' },
            ]}
          />
          <Select
            value={session}
            onChange={(v) => { setSession(v); setPage(1); }}
            style={{ width: 120 }}
            options={[
              { value: '', label: '全部状态' },
              { value: 'enabled', label: '仅启用' },
              { value: 'disabled', label: '仅已停用' },
              { value: 'valid', label: '仅有效(启用)' },
              { value: 'invalid', label: '仅失效' },
            ]}
          />
          <Select
            value={douyinFilter}
            onChange={(v) => { setDouyinFilter(v); setPage(1); }}
            style={{ width: 165 }}
            options={[
              { value: '', label: '全部抖音绑定' },
              { value: 'bound', label: '🟢 当前已绑抖音' },
              { value: 'ever', label: '🟣 曾绑过抖音(含解绑)' },
              { value: 'unbound_ever', label: '🔄 已解绑(曾绑过)' },
              { value: 'never', label: '⚪ 从未绑过(已测)' },
              { value: 'unchecked', label: '❔ 未检测绑定' },
            ]}
          />
          <Select
            value={nodeId}
            onChange={(v) => { setNodeId(v); setPage(1); }}
            style={{ width: 220 }}
            loading={nodesQ.isLoading}
            options={[
              { value: '', label: '全部服务器' },
              ...(nodesQ.data?.nodes || []).map((n) => ({
                value: n.nodeId,
                label: `${n.remark || n.nodeName}${n.hostInfo?.publicIp ? ` (${n.hostInfo.publicIp})` : ''}`,
              })),
              { value: '__unbound__', label: '未绑定服务器' },
            ]}
          />
        </Space>

        <Table
          size="small"
          rowKey="id"
          rowSelection={{
            selectedRowKeys,
            onChange: setSelectedRowKeys,
          }}
          loading={listQ.isLoading}
          dataSource={data.items || []}
          columns={columns}
          scroll={{ x: 1060 }}
          pagination={{
            current: page,
            pageSize,
            total: data.total || 0,
            showSizeChanger: { getPopupContainer: () => document.body },
            pageSizeOptions: [15, 20, 50, 100],
            showTotal: (t) => `共 ${t} 个账号`,
            onChange: (p, ps) => { setPage(p); setPageSize(ps); },
          }}
        />
      </section>

      <Drawer
        title={detailQ.data ? `${detailQ.data.name} · 健康度与冷却明细` : '账号健康度与冷却明细'}
        open={Boolean(nurtureDrawerId)}
        onClose={() => setNurtureDrawerId('')}
        width={420}
      >
        {detailQ.data && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div>
              <strong>绑定节点：</strong><span className="mono">{detailQ.data.boundNodeName || '未绑定'}</span>
            </div>
            <div>
              <strong>健康评分：</strong>
              <Tag color={detailQ.data.health?.level === 'healthy' ? 'success' : detailQ.data.health?.level === 'subhealthy' ? 'warning' : 'error'}>
                {detailQ.data.health?.score} 分 · {detailQ.data.health?.label}
              </Tag>
            </div>
            <div>
              <strong>扣分原因：</strong>
              {detailQ.data.health?.reasons?.length ? detailQ.data.health.reasons.join('；') : '无异常扣分'}
            </div>
            <div>
              <strong>最近历史记录：</strong>
              {(detailQ.data.recentLogs || []).length === 0 ? (
                <div style={{ color: '#94a3b8', marginTop: 6 }}>暂无记录</div>
              ) : (
                <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {detailQ.data.recentLogs.slice().reverse().map((lg, i) => (
                    <div key={i} style={{ padding: '6px 10px', borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: 12 }}>
                      <div>{lg.ok ? '✅' : lg.risk ? '🛡️ 风控' : '⚠️'} <strong>{lg.q || lg.err || '记录'}</strong></div>
                      <div style={{ color: '#64748b', marginTop: 2 }}>{fmtAgoShort(lg.at)} · {lg.reason}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Space>
        )}
      </Drawer>

      <Modal
        title={`批量换绑服务器（已选 ${selectedRowKeys.length} 个账号）`}
        open={rebindOpen}
        onCancel={() => setRebindOpen(false)}
        onOk={onConfirmBatchRebind}
        confirmLoading={rebindBusy}
        okText="确认换绑"
        destroyOnClose
      >
        <div style={{ marginBottom: 8, color: '#64748b', fontSize: 12 }}>
          仅允许换绑至「在线 · 已启用 · 非排空 · 非管理控制台」且未达上限的工作节点（换绑后自动进入跨机冷却保护，防止新旧 IP 瞬切）：
        </div>
        <Select
          style={{ width: '100%' }}
          placeholder="选择目标服务器"
          value={targetNodeId || undefined}
          onChange={setTargetNodeId}
          loading={nodesQ.isLoading}
          options={(nodesQ.data?.nodes || [])
            .filter((n) => !n.isConsoleOnly && !String(n.nodeId || '').toLowerCase().startsWith('desktop-'))
            .map((n) => {
              const full = Number(n.maxAccounts || 0) > 0 && Number(n.boundAccountCount || 0) >= Number(n.maxAccounts);
              const draining = n.status === 'draining' || n.displayStatus === 'draining';
              const disabled = !n.enabled || !n.online || draining || full;
              const tag = !n.enabled ? ' [未启用]' : !n.online ? ' [离线]' : draining ? ' [排空中]' : full ? ' [已满]' : '';
              return {
                value: n.nodeId,
                disabled,
                label: `${n.remark ? `${n.remark} (${n.nodeName})` : n.nodeName} · ${n.boundAccountCount}/${n.maxAccounts}${tag}`,
              };
            })}
        />
      </Modal>

      <DouyinBindModal
        open={Boolean(douyinModal.account)}
        account={douyinModal.account}
        initialMode={douyinModal.mode}
        autoStart={douyinModal.autoStart}
        onClose={() => setDouyinModal({ account: null, mode: 'auto', autoStart: false })}
        onUpdated={() => qc.invalidateQueries({ queryKey: ['accounts-list'] })}
      />
    </div>
  );
}
