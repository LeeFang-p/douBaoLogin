import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Button, Popconfirm, Segmented, Space, Table, Tag } from 'antd';
import { CrownOutlined, DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import { apiGet, apiPost } from '../api.js';
import { SectionHeader } from '../ui.jsx';

export default function SubscriptionsPage() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(false);
  const [selectedRowKeys, setSelectedRowKeys] = useState([]);

  const subQ = useQuery({
    queryKey: ['accounts-subscriptions', filter],
    queryFn: () => apiGet(`/api/accounts/subscriptions?filter=${encodeURIComponent(filter)}`),
  });

  const items = subQ.data?.items || [];

  const onInspectAll = async () => {
    if (selectedRowKeys.length === 0 || selectedRowKeys.length > 5) {
      return message.warning('单次最多勾选 5 个账号低频错峰重扫');
    }
    setBusy(true);
    try {
      const r = await apiPost('/api/accounts/inspect-all', { ids: selectedRowKeys });
      const s = r.summary || {};
      const skipped = r.skippedWarmup ?? s.skippedWarmup ?? 0;
      const failPart = s.failedCount ? ` · 失败 ${s.failedCount} 个` : '';
      const skipPart = skipped ? ` · 跳过静默期 ${skipped} 个` : '';
      message.success(`扫描完成（成功 ${Math.max(0, (s.total || 0) - (s.failedCount || 0))}/${s.total || 0}）：会员 ${s.vipCount || 0} 个 · 特惠 ${s.discountCount || 0} 个${failPart}${skipPart}`);
      setSelectedRowKeys([]);
      qc.invalidateQueries({ queryKey: ['accounts-subscriptions'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const onExportDiscounts = async () => {
    try {
      const res = filter === 'discount' ? { items } : await apiGet('/api/accounts/subscriptions?filter=discount');
      const list = (res?.items || []).filter((x) => x.hasDiscount);
      if (!list.length) return message.info('当前号池中没有特惠降价账号');
      const header = '账号ID,昵称,手机号,绑定节点,特惠价,原价,标签';
      const lines = list.map((d) =>
        [d.id, d.name, d.phone || d.doubaoMobile, d.boundNodeName, d.lowestPriceYuan, d.stdMonthlyYuan, d.discountLabel]
          .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
          .join(','),
      );
      const blob = new Blob(['\uFEFF' + [header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `doubao_discounts_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      message.error(e.message || '导出失败');
    }
  };

  return (
    <div className="view-enter" key="view-subscriptions">
      <section className="card">
        <SectionHeader
          icon={<CrownOutlined />}
          title="会员与特惠管理（2.5 池 & <¥68 监控）"
          desc="专有精简接口 /api/accounts/subscriptions：付费会员专供 Seedance 2.5，到期自动回 2.0 Fast 池"
          action={
            <Space size={6}>
              <Button icon={<DownloadOutlined />} onClick={onExportDiscounts}>导出特惠 CSV</Button>
              <Popconfirm
                title={`确认重扫已勾选的 ${selectedRowKeys.length} 个账号的会员与特惠？`}
                description="为防同 IP 高频请求，每次限 1~5 个账号并自动由绑定节点错峰 10~15s 检测（新号静默期内自动跳过）"
                okText="确认重扫"
                cancelText="取消"
                disabled={selectedRowKeys.length === 0 || selectedRowKeys.length > 5}
                onConfirm={onInspectAll}
              >
                <Button type="primary" ghost loading={busy} disabled={selectedRowKeys.length === 0 || selectedRowKeys.length > 5}>
                  {selectedRowKeys.length === 0
                    ? '勾选 1~5 个号重扫'
                    : selectedRowKeys.length > 5
                      ? `单次限5个（已选${selectedRowKeys.length}）`
                      : `重扫已选 (${selectedRowKeys.length})`}
                </Button>
              </Popconfirm>
              <Button icon={<ReloadOutlined />} loading={subQ.isFetching} onClick={() => subQ.refetch()}>刷新</Button>
            </Space>
          }
        />

        <div style={{ marginBottom: 10 }}>
          <Segmented
            value={filter}
            onChange={(v) => {
              setFilter(v);
              setSelectedRowKeys([]);
            }}
            options={[
              { value: 'all', label: '全部有效号' },
              { value: 'discount', label: '🔥 特惠降价 (<¥68)' },
              { value: 'vip', label: '💎 2.5 付费会员' },
              { value: 'expiring', label: '⚠️ 3天内到期' },
            ]}
          />
        </div>

        <Table
          size="small"
          rowKey="id"
          rowSelection={{ selectedRowKeys, onChange: setSelectedRowKeys }}
          loading={subQ.isLoading}
          dataSource={items}
          pagination={{ pageSize: 20, showTotal: (t) => `共 ${t} 条` }}
          columns={[
            {
              title: '账号',
              key: 'name',
              render: (_, r) => (
                <Space size={4}>
                  <strong>{r.name}</strong>
                  <span className="mono" style={{ fontSize: 11, color: '#64748b' }}>{r.phone || r.doubaoMobile}</span>
                </Space>
              ),
            },
            { title: '绑定节点', dataIndex: 'boundNodeName', key: 'node', className: 'mono' },
            {
              title: '当前归属池',
              key: 'pool',
              width: 120,
              render: (_, r) => <Tag color={r.isVip ? 'purple' : 'default'}>{r.isVip ? 'Seedance 2.5' : '2.0 Fast'}</Tag>,
            },
            {
              title: '会员 / 特惠状态',
              key: 'status',
              render: (_, r) =>
                r.isVip ? (
                  <Space size={4}>
                    <Tag color="success">💎 {r.tierName}</Tag>
                    {r.vipRemainingText && <Tag color={r.vipExpiringSoon ? 'warning' : 'blue'}>{r.vipRemainingText}</Tag>}
                  </Space>
                ) : r.hasDiscount ? (
                  <Tag color="volcano">🔥 特惠 ¥{r.lowestPriceYuan}（原¥{r.stdMonthlyYuan}）</Tag>
                ) : (
                  <Tag>原价 ¥{r.stdMonthlyYuan}</Tag>
                ),
            },
            { title: '到期时间', dataIndex: 'expiresAtText', key: 'exp', className: 'mono', render: (v) => v || '—' },
          ]}
        />
      </section>
    </div>
  );
}
