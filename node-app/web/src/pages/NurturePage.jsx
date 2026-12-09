import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Space, Table, Tag } from 'antd';
import { HeartOutlined, ReloadOutlined } from '@ant-design/icons';
import { apiGet, fmtAgoShort } from '../api.js';
import { SectionHeader, StatsRow } from '../ui.jsx';

export default function NurturePage() {
  const statusQ = useQuery({
    queryKey: ['nurture-status'],
    queryFn: () => apiGet('/api/nurture/status'),
    refetchInterval: 20_000,
  });
  const listQ = useQuery({
    queryKey: ['accounts-list-nurture'],
    queryFn: () => apiGet('/api/accounts/list?page=1&pageSize=100&session=enabled'),
  });

  const st = statusQ.data || {};
  const summary = listQ.data?.summary || {};
  const items = listQ.data?.items || [];
  const coolingTotal = Number.isFinite(summary.cooling)
    ? summary.cooling
    : items.filter((x) => x.coolingUntil > Date.now()).length;
  const warmingTotal = Number.isFinite(summary.warmingUp)
    ? summary.warmingUp
    : (st.warmingUpCount || 0);

  return (
    <div className="view-enter" key="view-nurture">
      <StatsRow
        items={[
          { value: warmingTotal, label: '新号静默冷却中', tone: warmingTotal > 0 ? 'busy' : '' },
          { value: summary.valid || st.totalAccounts || 0, label: '启用有效号', tone: 'ok' },
          { value: coolingTotal, label: '风控冷却中', warn: coolingTotal > 0 },
          { value: st.watchingRiskCount || 0, label: '等待到期恢复', tone: 'busy' },
          { value: '零主动打扰', label: '保号运行模式', tone: 'info' },
        ]}
      />

      <section className="card">
        <SectionHeader
          icon={<HeartOutlined />}
          title="新号静默期 & 风控冷却只读监控"
          desc="已永久停用定时闲聊与人工强发养号（零主动高频请求）；新入池账号自动静默沉淀 95 分钟后再按需接单"
          action={
            <Space size={8} wrap>
              <Button icon={<ReloadOutlined />} loading={listQ.isFetching || statusQ.isFetching} onClick={() => { statusQ.refetch(); listQ.refetch(); }}>
                刷新
              </Button>
            </Space>
          }
        />

        <Table
          size="small"
          rowKey="id"
          loading={listQ.isLoading}
          dataSource={items}
          pagination={{ pageSize: 20, showTotal: (t) => `当前展示前 ${t} 个启用账号` }}
          columns={[
            { title: '账号', dataIndex: 'name', key: 'name', render: (v, r) => <span><strong>{v}</strong> <span className="mono" style={{ fontSize: 11, color: '#64748b' }}>{r.phone}</span></span> },
            { title: '绑定节点', dataIndex: 'boundNodeName', key: 'node', className: 'mono' },
            {
              title: '健康度',
              key: 'h',
              width: 125,
              render: (_, r) => (
                <Tag color={r.healthLevel === 'healthy' ? 'success' : r.healthLevel === 'subhealthy' ? 'warning' : 'error'}>
                  {r.healthScore}分 · {r.healthLabel}
                </Tag>
              ),
            },
            {
              title: '最近活跃',
              dataIndex: 'lastNurtureAt',
              key: 'last',
              width: 110,
              render: (v) => <span className="mono">{fmtAgoShort(v)}</span>,
            },
            {
              title: '冷却 / 状态',
              key: 'cool',
              width: 175,
              render: (_, r) =>
                r.warmup?.warmingUp ? (
                  <Tag color="processing">新号静默冷却剩 {r.warmup.remainingMin} 分钟</Tag>
                ) : r.coolingUntil > Date.now() ? (
                  <Tag color="error">风控冷却剩 {Math.max(1, Math.ceil((r.coolingUntil - Date.now()) / 60_000))} 分钟</Tag>
                ) : (
                  <Tag color="success">健康 · 可接单</Tag>
                ),
            },
          ]}
        />
      </section>
    </div>
  );
}
