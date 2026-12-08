import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Button, Popconfirm, Space, Switch, Table, Tag } from 'antd';
import { HeartOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { apiGet, apiPost, fmtAgoShort } from '../api.js';
import { SectionHeader, StatsRow } from '../ui.jsx';

export default function NurturePage() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [runBusy, setRunBusy] = useState(false);
  const [selectedRowKeys, setSelectedRowKeys] = useState([]);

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
      const payload = selectedRowKeys.length > 0 ? { ids: selectedRowKeys } : { limit: 5 };
      const r = await apiPost('/api/nurture/run-now', payload);
      if (r.skipped) message.info(`已跳过（${r.reason}）`);
      else message.success(`养号完成：成功 ${r.okCount || 0}/${r.total || 0}，风控 ${r.riskCount || 0}`);
      if (selectedRowKeys.length > 0) setSelectedRowKeys([]);
      qc.invalidateQueries({ queryKey: ['nurture-status'] });
      qc.invalidateQueries({ queryKey: ['accounts-list-nurture'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setRunBusy(false);
    }
  };

  const toggleConfig = async (patch, tip) => {
    try {
      await apiPost('/api/nurture/config', patch);
      message.success(tip);
      qc.invalidateQueries({ queryKey: ['nurture-status'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  return (
    <div className="view-enter" key="view-nurture">
      <StatsRow
        items={[
          { value: st.warmingUpCount || 0, label: '新号 2h 冷却中', tone: (st.warmingUpCount || 0) > 0 ? 'busy' : '' },
          { value: `${st.nurturedToday || 0}/${st.totalAccounts || 0}`, label: '今日已闲聊', tone: 'ok' },
          { value: coolingItems.length, label: '风控冷却中', warn: coolingItems.length > 0 },
          { value: st.watchingRiskCount || 0, label: '等待到期复检', tone: 'busy' },
          { value: st.config?.nurtureAfterWarmup ? '定时+复检' : '仅做前复检', label: '老号养号策略', tone: 'info' },
        ]}
      />

      <section className="card">
        <SectionHeader
          icon={<HeartOutlined />}
          title="新号冷启动 & 做前复检监控"
          desc={`1,000+ 题库随机抽取 · 新号停 ${st.config?.warmupMinutes ?? 120} 分钟内随机聊 ${st.config?.warmupMinChats ?? 2}-${st.config?.warmupMaxChats ?? 4} 次 · 养好后靠做视频前闲聊复检`}
          action={
            <Space size={8} wrap>
              <Popconfirm
                title={st.config?.nurtureAfterWarmup ? '确认切换为「老号仅做前复检」？' : '确认开启「老号日常定时养号」？'}
                description="将立即影响全集群所有已养好账号的后台对话策略"
                okText="确认切换"
                cancelText="取消"
                onConfirm={() => {
                  const v = !st.config?.nurtureAfterWarmup;
                  toggleConfig({ nurtureAfterWarmup: v }, v ? '已开启老号日常定时养号' : '已切换为：养好后仅做视频前复检');
                }}
              >
                <Button size="small">
                  {st.config?.nurtureAfterWarmup ? '老号定时养：已开' : '老号仅做前复检'}
                </Button>
              </Popconfirm>
              <Popconfirm
                title={st.config?.enabled ? '确认关闭全局自动养号？' : '确认开启全局自动养号？'}
                description={st.config?.enabled ? '关闭后将暂停新号预热与老号定时串行养号' : '开启后将按串行间隔自动完成新号预热与日常养号'}
                okText={st.config?.enabled ? '确认关闭' : '确认开启'}
                cancelText="取消"
                onConfirm={() => toggleConfig({ enabled: !st.config?.enabled }, st.config?.enabled ? '已关闭全局自动养号' : '已开启全局自动养号')}
              >
                <Button
                  type={st.config?.enabled ? 'primary' : 'default'}
                  ghost={Boolean(st.config?.enabled)}
                  icon={<ThunderboltOutlined />}
                >
                  {st.config?.enabled ? '自动养号：已开启' : '开启自动养号'}
                </Button>
              </Popconfirm>
              <Button icon={<ReloadOutlined />} onClick={() => { statusQ.refetch(); listQ.refetch(); }}>
                刷新
              </Button>
            </Space>
          }
        />

        <Table
          size="small"
          rowKey="id"
          rowSelection={{ selectedRowKeys, onChange: setSelectedRowKeys }}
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
              title: '冷却 / 阶段',
              key: 'cool',
              width: 165,
              render: (_, r) =>
                r.warmup?.warmingUp ? (
                  <Tag color="processing">新号冷却剩 {r.warmup.remainingMin}m ({r.warmup.chatsDone}/{r.warmup.chatsTarget}聊)</Tag>
                ) : r.coolingUntil > Date.now() ? (
                  <Tag color="error">风控剩 {Math.max(1, Math.ceil((r.coolingUntil - Date.now()) / 60_000))} 分钟</Tag>
                ) : (
                  <Tag color="success">已养好 · 可接单</Tag>
                ),
            },
          ]}
        />
      </section>
    </div>
  );
}
