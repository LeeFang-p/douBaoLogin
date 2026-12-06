import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Button, Space, Switch, Table, Tag } from 'antd';
import { HeartOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { apiGet, apiPost, fmtAgoShort } from '../api.js';
import { SectionHeader, StatsRow } from '../ui.jsx';

export default function NurturePage() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [runBusy, setRunBusy] = useState(false);

  const statusQ = useQuery({
    queryKey: ['nurture-status'],
    queryFn: () => apiGet('/api/nurture/status'),
    refetchInterval: 20_000,
  });
  const listQ = useQuery({
    queryKey: ['accounts-list-nurture'],
    queryFn: () => apiGet('/api/accounts/list?page=1&pageSize=50'),
  });

  const st = statusQ.data || {};
  const items = listQ.data?.items || [];
  const coolingItems = items.filter((x) => x.coolingUntil > Date.now());

  const onRunNow = async () => {
    setRunBusy(true);
    try {
      const r = await apiPost('/api/nurture/run-now', { limit: 5 });
      if (r.skipped) message.info(`已跳过（${r.reason}）`);
      else message.success(`养号完成：成功 ${r.okCount || 0}/${r.total || 0}，风控 ${r.riskCount || 0}`);
      qc.invalidateQueries({ queryKey: ['nurture-status'] });
      qc.invalidateQueries({ queryKey: ['accounts-list-nurture'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setRunBusy(false);
    }
  };

  const toggleEnabled = async (enabled) => {
    try {
      await apiPost('/api/nurture/config', { enabled });
      message.success(enabled ? '已开启自动养号' : '已暂停自动养号');
      qc.invalidateQueries({ queryKey: ['nurture-status'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  return (
    <div className="view-enter" key="view-nurture">
      <StatsRow
        items={[
          { value: `${st.nurturedToday || 0}/${st.totalAccounts || 0}`, label: '今日已养号', tone: 'ok' },
          { value: coolingItems.length, label: '风控冷却中', warn: coolingItems.length > 0 },
          { value: st.watchingRiskCount || 0, label: '等待到期复检', tone: 'busy' },
          { value: st.config?.enabled ? '运行中' : '已暂停', label: '自动养号状态', tone: st.config?.enabled ? 'ok' : 'bad' },
        ]}
      />

      <section className="card">
        <SectionHeader
          icon={<HeartOutlined />}
          title="自动养号与风控冷却监控"
          desc="477 条去重日常题库 · 串行随机错峰 · 风控冷满 30 分钟自动闲聊复检"
          action={
            <Space size={8}>
              <Switch
                checked={Boolean(st.config?.enabled)}
                checkedChildren="自动养号开"
                unCheckedChildren="已暂停"
                onChange={toggleEnabled}
              />
              <Button type="primary" icon={<ThunderboltOutlined />} loading={runBusy} onClick={onRunNow}>
                立即养号一轮
              </Button>
              <Button icon={<ReloadOutlined />} onClick={() => { statusQ.refetch(); listQ.refetch(); }}>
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
          pagination={{ pageSize: 20 }}
          columns={[
            { title: '账号', dataIndex: 'name', key: 'name', render: (v, r) => <span><strong>{v}</strong> <span className="mono" style={{ fontSize: 11, color: '#64748b' }}>{r.phone}</span></span> },
            { title: '绑定节点', dataIndex: 'boundNodeName', key: 'node', className: 'mono' },
            {
              title: '健康度',
              key: 'h',
              width: 115,
              render: (_, r) => (
                <Tag color={r.healthLevel === 'healthy' ? 'success' : r.healthLevel === 'subhealthy' ? 'warning' : 'error'}>
                  {r.healthScore}分 · {r.healthLabel}
                </Tag>
              ),
            },
            {
              title: '今日养号',
              dataIndex: 'nurtureTodayCount',
              key: 'cnt',
              width: 90,
              render: (v) => <Tag color={v > 0 ? 'success' : 'default'}>{v} 次</Tag>,
            },
            {
              title: '上次养号',
              dataIndex: 'lastNurtureAt',
              key: 'last',
              width: 100,
              render: (v) => <span className="mono">{fmtAgoShort(v)}</span>,
            },
            {
              title: '冷却状态',
              key: 'cool',
              width: 130,
              render: (_, r) =>
                r.coolingUntil > Date.now() ? (
                  <Tag color="error">剩 {Math.max(1, Math.ceil((r.coolingUntil - Date.now()) / 60_000))} 分钟</Tag>
                ) : (
                  <Tag color="success">正常可接单</Tag>
                ),
            },
          ]}
        />
      </section>
    </div>
  );
}
