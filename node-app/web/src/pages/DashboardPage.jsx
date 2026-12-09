import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App as AntApp, Button, Popconfirm, Space, Table, Tag } from 'antd';
import {
  ClusterOutlined,
  DashboardOutlined,
  DeleteOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost } from '../api.js';
import { SectionHeader, StatsRow } from '../ui.jsx';

export default function DashboardPage({ onNavigate }) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();

  const statsQ = useQuery({
    queryKey: ['video-stats'],
    queryFn: () => apiGet('/api/video-tasks/stats'),
    refetchInterval: 15_000,
  });
  const servicesQ = useQuery({
    queryKey: ['system-services'],
    queryFn: () => apiGet('/api/system/services'),
    refetchInterval: 20_000,
  });
  const alertsQ = useQuery({
    queryKey: ['system-alerts'],
    queryFn: () => apiGet('/api/system/alerts'),
    refetchInterval: 30_000,
  });
  const nodesQ = useQuery({
    queryKey: ['cluster-nodes'],
    queryFn: () => apiGet('/api/cluster/nodes'),
    refetchInterval: 20_000,
  });

  const st = statsQ.data || {};
  const svc = servicesQ.data || {};
  const al = alertsQ.data || {};
  const nodes = nodesQ.data?.nodes || [];
  const workerNodes = nodes.filter((n) => !n.isConsoleOnly && n.displayStatus !== 'console_only');
  const onlineNodes = workerNodes.filter((n) => n.online && n.enabled).length;

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['video-stats'] });
    qc.invalidateQueries({ queryKey: ['system-services'] });
    qc.invalidateQueries({ queryKey: ['system-alerts'] });
    qc.invalidateQueries({ queryKey: ['cluster-nodes'] });
  };

  const clearDead = async () => {
    try {
      const r = await apiPost('/api/system/clear-dead');
      message.success(`已全局清理 ${r.removed || 0} 条死信任务${r.nodesCleared ? `（覆盖 ${r.nodesCleared} 台工作节点）` : ''}`);
      qc.invalidateQueries({ queryKey: ['system-alerts'] });
      qc.invalidateQueries({ queryKey: ['system-services'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  const serviceRows = [
    {
      key: 'server',
      name: '集群工作节点主控 (DoubaoServer)',
      ok: Boolean(svc.server?.ok),
      detail: svc.server
        ? (svc.server.totalWorkers != null
            ? `在线工作节点 ${svc.server.onlineWorkers}/${svc.server.totalWorkers} 台${svc.server.version?.label ? ` · ${svc.server.version.label}` : ''}${svc.server.versionAligned === false ? ` · 版本滞后: ${(svc.server.mismatchedNodes || []).join(',')}` : ''}`
            : `PID ${svc.server.pid} · 运行 ${Math.round((svc.server.uptimeSec || 0) / 60)} 分钟`)
        : '检测中',
    },
    {
      key: 'execPool',
      name: '全集群视频执行池 (DoubaoExecPool)',
      ok: Boolean(svc.execPool?.ok),
      detail: svc.execPool
        ? (svc.execPool.totalWorkers != null
            ? `正常节点 ${svc.execPool.okWorkers}/${svc.execPool.onlineWorkers} 台 · 在途运行 ${svc.execPool.runningCount || 0} · 排队 ${svc.execPool.pendingCount || 0} · 死信 ${svc.execPool.deadCount || 0}${svc.execPool.unhealthyNodes?.length ? ` · 异常: ${svc.execPool.unhealthyNodes.join(',')}` : ''}`
            : `运行中 ${svc.execPool.runningCount || 0} · 死信 ${svc.execPool.deadCount || 0}`)
        : '检测中',
    },
    {
      key: 'signServer',
      name: '全集群画布签名池 (Port 3009)',
      ok: Boolean(svc.signServer?.ok),
      detail: svc.signServer
        ? (svc.signServer.totalWorkers != null
            ? `正常节点 ${svc.signServer.okWorkers}/${svc.signServer.onlineWorkers} 台 · 最高延迟 ${svc.signServer.latencyMs || 0}ms${svc.signServer.unhealthyNodes?.length ? ` · 异常: ${svc.signServer.unhealthyNodes.join(',')}` : ''}`
            : (svc.signServer.ok ? `延迟 ${svc.signServer.latencyMs}ms` : svc.signServer.error))
        : '检测中',
    },
  ];

  return (
    <div className="view-enter" key="view-dashboard">
      {((al.alerts || []).length > 0 || (al.deadCount || 0) > 0) && (
        <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
          {(al.alerts || []).map((item) => (
            <Alert
              key={item.code}
              showIcon
              type={item.level === 'error' ? 'error' : item.level === 'promo' ? 'info' : 'warning'}
              message={item.message}
              action={
                item.code === 'discounts_found' || item.code === 'vip_expiring' ? (
                  <Button size="small" type="primary" onClick={() => onNavigate?.('subscriptions')}>
                    前往查看
                  </Button>
                ) : null
              }
            />
          ))}
          {(al.deadCount || 0) > 0 && (
            <Alert
              showIcon
              type="warning"
              message={`执行池存在 ${al.deadCount} 条死信记录`}
              action={
                <Popconfirm
                  title="确认清空所有死信记录？"
                  description="清空后将无法查看这些失败任务单的原始现场"
                  okText="确认清空"
                  cancelText="取消"
                  onConfirm={clearDead}
                >
                  <Button size="small" icon={<DeleteOutlined />}>
                    一键清理
                  </Button>
                </Popconfirm>
              }
            />
          )}
        </Space>
      )}

      <StatsRow
        items={[
          { value: st.total || 0, label: '任务总数', tone: 'accent' },
          { value: st.byViewStatus?.unassigned || 0, label: '待分配', tone: (st.byViewStatus?.unassigned || 0) > 0 ? 'busy' : '' },
          { value: st.inProgress || 0, label: '进行中', tone: (st.inProgress || 0) > 0 ? 'busy' : '' },
          { value: st.byViewStatus?.success || 0, label: '成功出片', tone: 'ok' },
          { value: st.today || 0, label: '今日新增', tone: 'info' },
          { value: `${onlineNodes}/${workerNodes.length}`, label: '在线工作节点', tone: onlineNodes > 0 ? 'ok' : 'bad' },
        ]}
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 14 }}>
        <section className="card">
          <SectionHeader
            icon={<SafetyCertificateOutlined />}
            title="核心服务健康监控"
            desc="独立精简心跳接口（/api/system/services），零冗余字段"
            action={
              <Button size="small" icon={<ReloadOutlined />} onClick={refreshAll}>
                刷新
              </Button>
            }
          />
          <Table
            size="small"
            pagination={false}
            rowKey="key"
            dataSource={serviceRows}
            columns={[
              { title: '服务组件', dataIndex: 'name', key: 'name' },
              {
                title: '状态',
                key: 'ok',
                width: 85,
                render: (_, r) => <Tag color={r.ok ? 'success' : 'error'}>{r.ok ? '正常' : '异常'}</Tag>,
              },
              { title: '实时指标', dataIndex: 'detail', key: 'detail', className: 'mono' },
            ]}
          />
        </section>

        <section className="card">
          <SectionHeader
            icon={<ClusterOutlined />}
            title="集群节点负载速览"
            desc="独立节点接口（/api/cluster/nodes），点击进入完整管理"
            action={
              <Button size="small" type="link" onClick={() => onNavigate?.('cluster-nodes')}>
                节点管理 →
              </Button>
            }
          />
          <Table
            size="small"
            pagination={false}
            rowKey="nodeId"
            dataSource={nodes}
            columns={[
              {
                title: '节点',
                key: 'name',
                render: (_, n) => (
                  <Space size={4}>
                    <strong>{n.nodeName}</strong>
                    {n.isLeader && <Tag color="purple" style={{ margin: 0 }}>Leader</Tag>}
                  </Space>
                ),
              },
              {
                title: '状态',
                key: 'st',
                width: 110,
                render: (_, n) => {
                  const map = {
                    console_only: { color: 'blue', text: '管理控制台' },
                    online: { color: 'success', text: '在线' },
                    circuit_open: { color: 'error', text: 'IP 熔断' },
                    draining: { color: 'purple', text: '排空中' },
                    pending_enable: { color: 'warning', text: '待启用' },
                    offline: { color: 'default', text: '离线' },
                  };
                  const m = map[n.displayStatus] || map.offline;
                  return <Tag color={m.color}>{m.text}</Tag>;
                },
              },
              {
                title: '版本',
                key: 'ver',
                width: 125,
                render: (_, n) => {
                  const v = n.version || n.hostInfo?.version;
                  if (!v) return <span className="mono" style={{ color: '#94a3b8' }}>—</span>;
                  return (
                    <Tag color={n.versionMismatch ? 'warning' : 'cyan'} style={{ margin: 0 }} className="mono">
                      v{v.version} #{v.codeHash || '?'}
                    </Tag>
                  );
                },
              },
              {
                title: '绑定账号',
                key: 'acc',
                width: 90,
                render: (_, n) =>
                  n.isConsoleOnly || n.displayStatus === 'console_only' ? (
                    <span className="mono" style={{ color: '#94a3b8' }}>—</span>
                  ) : (
                    <span className="mono">{n.boundAccountCount}/{n.maxAccounts}</span>
                  ),
              },
              {
                title: '并发槽',
                key: 'conc',
                width: 80,
                render: (_, n) =>
                  n.isConsoleOnly || n.displayStatus === 'console_only' ? (
                    <span className="mono" style={{ color: '#94a3b8' }}>—</span>
                  ) : (
                    <span className="mono">{n.runningCount}/{n.maxConcurrency}</span>
                  ),
              },
            ]}
          />
        </section>
      </div>
    </div>
  );
}
