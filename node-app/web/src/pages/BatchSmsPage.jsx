import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Space } from 'antd';
import { ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { apiGet } from '../api.js';
import { SectionHeader } from '../ui.jsx';
import SmsListSlotsPanel from '../components/SmsListSlotsPanel.jsx';

export default function BatchSmsPage() {
  const qc = useQueryClient();

  const nodesQ = useQuery({
    queryKey: ['cluster-nodes'],
    queryFn: () => apiGet('/api/cluster/nodes'),
    refetchInterval: 10000,
  });

  const nodes = nodesQ.data?.nodes || [];

  return (
    <div className="view-enter" key="view-batch-sms">
      <section className="card">
        <SectionHeader
          icon={<ThunderboltOutlined />}
          title="云端清单接码（5 槽并行 · 强制动态代理）"
          desc="任务写入共享数据库后由目标云服务器本机认领执行（严禁本机管理台直连接码），关网页不中断"
          action={
            <Space>
              <Button
                size="small"
                icon={<ReloadOutlined />}
                loading={nodesQ.isFetching}
                onClick={() => {
                  qc.invalidateQueries({ queryKey: ['cluster-nodes'] });
                  qc.invalidateQueries({ queryKey: ['sms-list-status'] });
                }}
              >
                刷新
              </Button>
            </Space>
          }
        />

        <SmsListSlotsPanel nodes={nodes} />
      </section>
    </div>
  );
}
