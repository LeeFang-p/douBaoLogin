import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Space, Table, Tag } from 'antd';
import { HeartOutlined, ReloadOutlined } from '@ant-design/icons';
import { apiGet, fmtAgoShort } from '../api.js';
import { SectionHeader, StatsRow } from '../ui.jsx';

export default function NurturePage() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const statusQ = useQuery({
    queryKey: ['nurture-status'],
    queryFn: () => apiGet('/api/nurture/status'),
    refetchInterval: 20_000,
  });
  const listQ = useQuery({
    queryKey: ['accounts-list-nurture', page, pageSize],
    queryFn: () => apiGet(`/api/accounts/list?page=${page}&pageSize=${pageSize}&session=enabled`),
    refetchInterval: 20_000,
  });

  const st = statusQ.data || {};
  const summary = listQ.data?.summary || {};
  const total = listQ.data?.total || 0;
  const items = listQ.data?.items || [];
  const coolingTotal = Number.isFinite(summary.cooling)
    ? summary.cooling
    : items.filter((x) => x.coolingUntil > Date.now()).length;
  const warmingTotal = Number.isFinite(summary.warmingUp)
    ? summary.warmingUp
    : (st.warmingUpCount || 0);
  const validTotal = Number.isFinite(summary.valid) ? summary.valid : (st.totalAccounts || 0);
  const readyTotal = Math.max(0, validTotal - warmingTotal - coolingTotal);

  return (
    <div className="view-enter" key="view-nurture">
      <StatsRow
        items={[
          { value: warmingTotal, label: '静默 / 换绑保护中', tone: warmingTotal > 0 ? 'busy' : '' },
          { value: validTotal, label: '启用有效号', tone: 'ok' },
          { value: readyTotal, label: '当前健康可接单', tone: 'ok' },
          { value: coolingTotal, label: '风控 / 额度冷却中', warn: coolingTotal > 0 },
          { value: '零主动打扰', label: '纯画布保号模式', tone: 'info' },
        ]}
      />

      <section className="card">
        <SectionHeader
          icon={<HeartOutlined />}
          title="新号静默期 & 风控冷却全局监控"
          desc="已永久停用定时闲聊与人工强发养号（零主动高频请求）；新入池/重登账号自动静默沉淀 120 分钟（末 20 分钟低频补齐无水印与画像）后再接单"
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
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            pageSizeOptions: [20, 50, 100],
            showTotal: (t) => `共 ${t} 个启用账号`,
            onChange: (p, ps) => {
              setPage(p);
              setPageSize(ps);
            },
          }}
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
              title: '最近出片',
              dataIndex: 'lastVideoAt',
              key: 'last',
              width: 115,
              render: (v, r) => <span className="mono">{fmtAgoShort(v || r.lastNurtureAt)}</span>,
            },
            {
              title: '冷却 / 状态',
              key: 'cool',
              width: 190,
              render: (_, r) =>
                r.warmup?.warmingUp ? (
                  <Tag color="processing">
                    {r.warmup.rebindProtect ? '换绑新IP保护' : '新号静默冷却'}剩 {r.warmup.remainingMin} 分钟
                  </Tag>
                ) : r.coolingUntil > Date.now() ? (
                  <Tag color="error">风控/额度冷却剩 {Math.max(1, Math.ceil((r.coolingUntil - Date.now()) / 60_000))} 分钟</Tag>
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
