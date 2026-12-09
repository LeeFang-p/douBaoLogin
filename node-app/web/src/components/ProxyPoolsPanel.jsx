import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost, apiRequest } from '../api.js';

const { Text } = Typography;

export default function ProxyPoolsPanel() {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState('');

  const poolsQ = useQuery({
    queryKey: ['proxy-pools'],
    queryFn: () => apiGet('/api/proxy-pools'),
    refetchInterval: 15000,
  });

  const pools = poolsQ.data?.pools || [];
  const summary = poolsQ.data?.summary || { total: 0, active: 0, exhausted: 0, totalRemaining: 0, allExhausted: false };

  const openAdd = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({ totalQuota: 10000, usedCount: 0, priority: (pools.length + 1) * 10, status: 'active' });
    setModalOpen(true);
  };

  const openEdit = (rec) => {
    setEditing(rec);
    form.setFieldsValue({
      name: rec.name,
      apiUrl: rec.apiUrl,
      authUser: rec.authUser || '',
      authPass: '',
      totalQuota: rec.totalQuota,
      usedCount: rec.usedCount,
      priority: rec.priority,
      status: rec.status,
    });
    setModalOpen(true);
  };

  const onApiUrlBlur = (e) => {
    const val = String(e.target.value || '').trim();
    if (!val || form.getFieldValue('name')) return;
    try {
      const oid = new URL(val).searchParams.get('orderId');
      if (oid) form.setFieldValue('name', oid);
    } catch { /* ignore */ }
  };

  const handleSave = async () => {
    const vals = await form.validateFields();
    setSaving(true);
    try {
      if (editing) {
        await apiRequest(`/api/proxy-pools/${encodeURIComponent(editing.id)}`, {
          method: 'PATCH',
          body: vals,
        });
        message.success('代理池已更新');
      } else {
        await apiPost('/api/proxy-pools', vals);
        message.success('已添加到多代理池队列');
      }
      setModalOpen(false);
      qc.invalidateQueries({ queryKey: ['proxy-pools'] });
      qc.invalidateQueries({ queryKey: ['sms-list-status'] });
    } catch (e) {
      message.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  const handleReactivate = async (rec) => {
    try {
      await apiRequest(`/api/proxy-pools/${encodeURIComponent(rec.id)}`, {
        method: 'PATCH',
        body: { status: 'active', exhaustedReason: '' },
      });
      message.success(`已重新启用「${rec.name}」`);
      qc.invalidateQueries({ queryKey: ['proxy-pools'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  const handleDelete = async (id) => {
    try {
      await apiRequest(`/api/proxy-pools/${encodeURIComponent(id)}`, { method: 'DELETE' });
      message.success('已删除代理池');
      qc.invalidateQueries({ queryKey: ['proxy-pools'] });
    } catch (e) {
      message.error(e.message);
    }
  };

  const handleTest = async (rec) => {
    setTestingId(rec.id);
    try {
      const r = await apiPost(`/api/proxy-pools/${encodeURIComponent(rec.id)}/test`, {});
      const passed = r.testOk !== undefined ? Boolean(r.testOk) : Boolean(r.ok);
      if (passed) {
        const fromTip = r.testedFromNode ? `（由 ${r.testedFromNode} 实测）` : '';
        message.success(`连通正常${fromTip}！出口 IP ${r.exitIp}，豆包预检耗时 ${r.latencyMs}ms`);
      } else {
        message.error(r.exhausted ? `该池已耗尽并自动标红：${r.error}` : `测试失败：${r.error}`);
      }
      qc.invalidateQueries({ queryKey: ['proxy-pools'] });
      qc.invalidateQueries({ queryKey: ['sms-list-status'] });
    } catch (e) {
      message.error(e.message);
      qc.invalidateQueries({ queryKey: ['proxy-pools'] });
    } finally {
      setTestingId('');
    }
  };

  return (
    <Card
      size="small"
      style={{ marginBottom: 14 }}
      title={
        <Space size={8}>
          <span>多动态代理池顺延队列（全局共享）</span>
          <Tag color={summary.active > 0 ? 'green' : 'red'}>可用 {summary.active} / 共 {summary.total}</Tag>
          <Tag color="blue">总预估剩余 {summary.totalRemaining} IP</Tag>
        </Space>
      }
      extra={
        <Space size={6}>
          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={openAdd}>
            添加代理池
          </Button>
          <Button size="small" icon={<ReloadOutlined />} loading={poolsQ.isFetching} onClick={() => poolsQ.refetch()}>
            刷新
          </Button>
        </Space>
      }
    >
      {summary.allExhausted && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 10 }}
          message="当前没有可用的动态代理池！批量清单接码已自动熔断保护（绝不降级直连），请补充新订单链接。"
        />
      )}
      <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
        按「优先级」从小到大自动顺延；任一池子返回余量不足/订单过期时自动标红「已耗尽」并无缝切换下一池，全集群原子计数不冲突。
      </Text>
      <Table
        size="small"
        rowKey="id"
        pagination={false}
        dataSource={pools}
        columns={[
          { title: '优先级', dataIndex: 'priority', width: 68 },
          { title: '订单号 / 备注', dataIndex: 'name', width: 180 },
          {
            title: '状态',
            dataIndex: 'status',
            width: 96,
            render: (st, r) => {
              if (st === 'active') return <Tag color="green">使用中</Tag>;
              if (st === 'exhausted') return <Tag color="red" title={r.exhaustedReason}>已耗尽</Tag>;
              return <Tag color="default">已停用</Tag>;
            },
          },
          { title: '购买数', dataIndex: 'totalQuota', width: 82 },
          { title: '已用数', dataIndex: 'usedCount', width: 82 },
          {
            title: '预估剩余',
            dataIndex: 'remaining',
            width: 96,
            render: (v) => (v == null ? '—' : <b style={{ color: v > 200 ? '#16a34a' : '#dc2626' }}>{v}</b>),
          },
          { title: '异常说明', dataIndex: 'exhaustedReason', ellipsis: true, render: (v) => v || '—' },
          {
            title: '操作',
            width: 220,
            render: (_, r) => (
              <Space size={4}>
                <Button size="small" icon={<ThunderboltOutlined />} loading={testingId === r.id} onClick={() => handleTest(r)}>
                  测活
                </Button>
                <Button size="small" icon={<EditOutlined />} onClick={() => openEdit(r)}>校准</Button>
                {r.status !== 'active' && (
                  <Button size="small" type="primary" ghost icon={<CheckCircleOutlined />} onClick={() => handleReactivate(r)}>
                    启用
                  </Button>
                )}
                <Popconfirm title={`确认删除「${r.name}」？`} onConfirm={() => handleDelete(r.id)}>
                  <Button size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              </Space>
            ),
          },
        ]}
      />

      <Modal
        open={modalOpen}
        title={editing ? `校准 / 编辑代理池：${editing.name}` : '添加动态代理池（顺延队列）'}
        onCancel={() => setModalOpen(false)}
        onOk={handleSave}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
      >
        <Form form={form} layout="vertical" size="small">
          <Form.Item name="apiUrl" label="API 提取链接" rules={[{ required: true, message: '请粘贴代理提取链接' }]}>
            <Input placeholder="https://api3.ydaili.cn/tools/MeasureApi.ashx?..." onBlur={onApiUrlBlur} />
          </Form.Item>
          <Form.Item name="name" label="订单号 / 备注名称" rules={[{ required: true, message: '请填写备注' }]}>
            <Input placeholder="如 SH20261207174636447（粘贴链接后自动识别 orderId）" />
          </Form.Item>
          <Space style={{ width: '100%' }} size={12}>
            <Form.Item name="totalQuota" label="购买总数">
              <InputNumber min={0} style={{ width: 130 }} />
            </Form.Item>
            <Form.Item name="usedCount" label="当前已用数（可手动校准）">
              <InputNumber min={0} style={{ width: 150 }} />
            </Form.Item>
            <Form.Item name="priority" label="优先级（越小越先用）">
              <InputNumber min={1} style={{ width: 120 }} />
            </Form.Item>
          </Space>
          <Space style={{ width: '100%' }} size={12}>
            <Form.Item name="authUser" label="代理认证账号（留空继承全局）">
              <Input style={{ width: 210 }} />
            </Form.Item>
            <Form.Item name="authPass" label={editing ? '代理认证密码（留空保持原密码不变）' : '代理认证密码（留空继承全局）'}>
              <Input.Password placeholder={editing ? '留空不修改原密码' : ''} style={{ width: 210 }} />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </Card>
  );
}
