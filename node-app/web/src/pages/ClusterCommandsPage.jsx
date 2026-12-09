import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Table, Tag } from 'antd';
import { ApiOutlined, ReloadOutlined } from '@ant-design/icons';
import { apiGet, fmtAgoShort } from '../api.js';
import { SectionHeader } from '../ui.jsx';

export default function ClusterCommandsPage() {
  const q = useQuery({
    queryKey: ['cluster-commands'],
    queryFn: () => apiGet('/api/cluster/commands?limit=30'),
    refetchInterval: 15_000,
  });

  return (
    <div className="view-enter" key="view-cluster-commands">
      <section className="card">
        <SectionHeader
          icon={<ApiOutlined />}
          title="跨机定向指令日志（dl_node_commands）"
          desc="跨机器操作（单号重测/去水印/取消在途任务/代理池测速）通过共享 PG 下发至目标节点本机执行，自动保留最近 7 天"
          action={
            <Button icon={<ReloadOutlined />} loading={q.isFetching} onClick={() => q.refetch()}>
              刷新
            </Button>
          }
        />
        <Table
          size="small"
          rowKey="id"
          loading={q.isLoading}
          dataSource={q.data?.commands || []}
          pagination={{ pageSize: 20 }}
          columns={[
            { title: 'ID', dataIndex: 'id', key: 'id', width: 70, className: 'mono' },
            { title: '目标节点', dataIndex: 'targetNodeId', key: 'node', width: 170, className: 'mono' },
            { title: '账号 ID', dataIndex: 'accountId', key: 'acc', width: 110, className: 'mono' },
            { title: '动作', dataIndex: 'action', key: 'act', width: 100, render: (v) => <Tag color="blue">{v}</Tag> },
            {
              title: '状态',
              dataIndex: 'status',
              key: 'st',
              width: 95,
              render: (v) => <Tag color={v === 'done' ? 'success' : v === 'failed' ? 'error' : 'processing'}>{v}</Tag>,
            },
            {
              title: '耗时',
              key: 'ms',
              width: 90,
              render: (_, r) => (r.finishedAt && r.createdAt ? <span className="mono">{r.finishedAt - r.createdAt}ms</span> : '—'),
            },
            { title: '时间', dataIndex: 'createdAt', key: 't', width: 100, render: (v) => fmtAgoShort(v) },
            { title: '错误信息', dataIndex: 'error', key: 'err', ellipsis: true },
          ]}
        />
      </section>
    </div>
  );
}
