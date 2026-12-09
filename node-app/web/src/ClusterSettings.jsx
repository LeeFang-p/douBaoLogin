import React, { useEffect, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  ClusterOutlined,
  DeleteOutlined,
  ReloadOutlined,
  SaveOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { SectionHeader } from './ui.jsx';

export default function ClusterSettings({ mode = 'all' }) {
  const { message } = AntApp.useApp();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [overview, setOverview] = useState(null);
  const [form] = Form.useForm();

  const load = async () => {
    setLoading(true);
    try {
      const [nodesData, cfgData] = await Promise.all([
        mode === 'config' ? Promise.resolve(null) : fetch('/api/cluster/nodes').then((r) => r.json()),
        mode === 'nodes' ? Promise.resolve(null) : fetch('/api/cluster/config').then((r) => r.json()),
      ]);
      setOverview((prev) => ({
        ...(prev || {}),
        ...(nodesData || {}),
        config: cfgData?.config || prev?.config,
      }));
      if (cfgData?.config) form.setFieldsValue(cfgData.config);
    } catch (e) {
      message.error(`加载集群信息失败：${e.message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [mode]);

  const patchNode = async (nodeId, patch, tip = '节点配置已更新') => {
    try {
      const res = await fetch(`/api/cluster/nodes/${encodeURIComponent(nodeId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '更新失败');
      message.success(tip);
      load();
    } catch (e) {
      message.error(e.message);
    }
  };

  const deleteNode = async (nodeId) => {
    try {
      const res = await fetch(`/api/cluster/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '移除失败');
      message.success('节点已移除');
      load();
    } catch (e) {
      message.error(e.message);
    }
  };

  const onSaveConfig = async (values) => {
    setSaving(true);
    try {
      const res = await fetch('/api/cluster/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '保存失败');
      message.success('集群调度参数已保存，各节点 15 秒内热生效');
      load();
    } catch (e) {
      message.error(`保存失败：${e.message}`);
    } finally {
      setSaving(false);
    }
  };

  const nodes = overview?.nodes || [];
  const pendingCount = nodes.filter((n) => !n.isConsoleOnly && n.displayStatus === 'pending_enable').length;

  const nodeColumns = [
    {
      title: '机器节点',
      key: 'node',
      width: 240,
      render: (_, n) => (
        <div>
          <Space size={6} wrap>
            <strong>{n.nodeName}</strong>
            {n.isSelf && <Tag color="blue" style={{ margin: 0 }}>本机</Tag>}
            {n.isLeader && <Tag color="purple" style={{ margin: 0 }}>主调度 Leader</Tag>}
          </Space>
          <div style={{ fontSize: 12, color: '#64748b' }} className="mono">
            {n.nodeId}
          </div>
        </div>
      ),
    },
    {
      title: '服务器备注',
      key: 'remark',
      width: 170,
      render: (_, n) => (
        <Input
          key={`${n.nodeId}-rmk-${n.remark || ''}`}
          size="small"
          placeholder="添加备注（如：杭州1号机）"
          defaultValue={n.remark || ''}
          maxLength={40}
          onPressEnter={(e) => e.currentTarget.blur()}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v !== (n.remark || '')) {
              patchNode(n.nodeId, { remark: v }, '服务器备注已保存');
            }
          }}
        />
      ),
    },
    {
      title: '主机 / IP',
      key: 'host',
      width: 215,
      render: (_, n) => (
        <div style={{ fontSize: 12, lineHeight: 1.55 }}>
          <div className="mono">
            <span style={{ color: '#64748b' }}>公网：</span>
            {n.hostInfo?.publicIp || '未探测'}
          </div>
          <div className="mono">
            <span style={{ color: '#64748b' }}>内网：</span>
            {n.hostInfo?.localIp || '—'}
          </div>
          <div style={{ color: '#64748b' }}>
            {n.hostInfo?.hostname || ''} {n.hostInfo?.cpus ? `· ${n.hostInfo.cpus}C/${n.hostInfo.memGb}G` : ''}
          </div>
          {(() => {
            const v = n.version || n.hostInfo?.version;
            if (!v) return null;
            return (
              <div style={{ marginTop: 3 }}>
                <Tag
                  color={n.versionMismatch ? 'warning' : 'cyan'}
                  style={{ margin: 0, fontSize: 11 }}
                  className="mono"
                >
                  v{v.version}{v.commit ? `·${v.commit}` : ''} #{v.codeHash || '?'}
                </Tag>
                {n.versionMismatch && (
                  <Tag color="error" style={{ marginLeft: 4, fontSize: 11 }}>版本滞后</Tag>
                )}
              </div>
            );
          })()}
        </div>
      ),
    },
    {
      title: '剩余资源 / 预警',
      key: 'resources',
      width: 220,
      render: (_, n) => {
        const hi = n.hostInfo || {};
        const hasRes = hi.freeMemGb != null || hi.diskFreeGb != null;
        if (!hasRes) return <span style={{ color: '#94a3b8', fontSize: 12 }}>等待上报…</span>;
        const alerts = Array.isArray(hi.alerts) ? hi.alerts : [];
        const memColor = (hi.freeMemGb < 0.35 || hi.memUsedPct >= 92) ? '#dc2626'
          : (hi.freeMemGb < 0.55 || hi.memUsedPct >= 85) ? '#d97706' : '#16a34a';
        const diskColor = (hi.diskFreeGb != null && (hi.diskFreeGb < 5 || hi.diskUsedPct >= 90)) ? '#dc2626'
          : (hi.diskFreeGb != null && (hi.diskFreeGb < 10 || hi.diskUsedPct >= 80)) ? '#d97706' : '#16a34a';
        const cpuColor = (hi.cpuUsedPct != null && hi.cpuUsedPct >= 90) ? '#dc2626'
          : (hi.cpuUsedPct != null && hi.cpuUsedPct >= 80) ? '#d97706' : '#475569';
        return (
          <div style={{ fontSize: 12, lineHeight: 1.55 }}>
            {hi.freeMemGb != null && (
              <div className="mono">
                <span style={{ color: '#64748b' }}>内存：</span>
                <b style={{ color: memColor }}>剩 {hi.freeMemGb}G</b>
                <span style={{ color: '#94a3b8' }}> / {hi.memGb}G ({hi.memUsedPct}%)</span>
              </div>
            )}
            {hi.diskFreeGb != null && (
              <div className="mono">
                <span style={{ color: '#64748b' }}>磁盘({hi.diskMount || '盘'})：</span>
                <b style={{ color: diskColor }}>剩 {hi.diskFreeGb}G</b>
                <span style={{ color: '#94a3b8' }}> / {hi.diskTotalGb}G ({hi.diskUsedPct}%)</span>
              </div>
            )}
            {hi.cpuUsedPct != null && (
              <div className="mono">
                <span style={{ color: '#64748b' }}>CPU：</span>
                <b style={{ color: cpuColor }}>{hi.cpuUsedPct}%</b>
              </div>
            )}
            {alerts.length > 0 && (
              <div style={{ marginTop: 3 }}>
                <Space size={4} wrap>
                  {alerts.map((a) => (
                    <Tag key={a.code} color={a.level === 'error' ? 'error' : 'warning'} style={{ margin: 0, fontSize: 11 }}>
                      {a.text}
                    </Tag>
                  ))}
                </Space>
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: '状态',
      key: 'status',
      width: 145,
      render: (_, n) => {
        const map = {
          console_only: { color: 'blue', text: '纯管理控制台' },
          online: { color: 'success', text: '在线 · 接单中' },
          pending_enable: { color: 'warning', text: '新入库 · 待启用' },
          circuit_open: { color: 'error', text: n.circuitRemainingMin ? `IP 熔断 · 剩${n.circuitRemainingMin}分` : 'IP 熔断' },
          draining: { color: 'purple', text: '排空中' },
          offline: { color: 'default', text: '离线' },
        };
        const m = map[n.displayStatus] || map.offline;
        return (
          <div>
            <Tag color={m.color} style={{ margin: 0 }}>{m.text}</Tag>
            <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 2 }}>
              {n.online ? `心跳 ${n.heartbeatAgeSec}s 前` : `失联 ${n.heartbeatAgeSec}s`}
            </div>
          </div>
        );
      },
    },
    {
      title: '启用开关',
      key: 'enabled',
      width: 100,
      render: (_, n) =>
        n.isConsoleOnly || n.displayStatus === 'console_only' ? (
          <Tag color="default" style={{ margin: 0 }}>不接任务</Tag>
        ) : (
          <Popconfirm
            title={n.enabled ? `确认停用节点「${n.nodeName}」？` : `确认启用节点「${n.nodeName}」？`}
            description={n.enabled ? '停用后立即静默：不再派单、不执行接码、禁止新增绑定账号' : '开启后允许绑定账号、接视频单并运行本机按需检测'}
            okText={n.enabled ? '确认停用' : '确认启用'}
            cancelText="取消"
            onConfirm={() =>
              patchNode(n.nodeId, { enabled: !n.enabled }, !n.enabled ? `已启用节点「${n.nodeName}」` : `已停用节点「${n.nodeName}」`)
            }
          >
            <Switch
              checked={Boolean(n.enabled)}
              checkedChildren="启用"
              unCheckedChildren="停用"
            />
          </Popconfirm>
        ),
    },
    {
      title: '绑定账号 / 上限',
      key: 'accounts',
      width: 155,
      render: (_, n) =>
        n.isConsoleOnly || n.displayStatus === 'console_only' ? (
          <span className="mono" style={{ color: '#94a3b8' }}>0 / 0</span>
        ) : (
          <Space size={6}>
            <span className="mono" style={{ fontWeight: 600 }}>
              {n.boundAccountCount} /
            </span>
            <InputNumber
              key={`${n.nodeId}-acc-${n.maxAccounts}`}
              size="small"
              min={1}
              max={251}
              defaultValue={Math.min(251, Number(n.maxAccounts) || 120)}
              style={{ width: 64 }}
              onPressEnter={(e) => e.currentTarget.blur()}
              onBlur={(e) => {
                const v = Math.min(251, Number(e.target.value));
                if (Number.isFinite(v) && v >= 1 && v !== n.maxAccounts) {
                  patchNode(n.nodeId, { maxAccounts: v }, `已更新「${n.nodeName}」账号上限为 ${v}`);
                }
              }}
            />
          </Space>
        ),
    },
    {
      title: '视频并发 / 上限',
      key: 'concurrency',
      width: 155,
      render: (_, n) =>
        n.isConsoleOnly || n.displayStatus === 'console_only' ? (
          <span className="mono" style={{ color: '#94a3b8' }}>—</span>
        ) : (
          <Space size={6}>
            <span className="mono" style={{ fontWeight: 600 }}>
              {n.runningCount} /
            </span>
            <InputNumber
              key={`${n.nodeId}-conc-${n.maxConcurrency}`}
              size="small"
              min={1}
              max={10}
              defaultValue={n.maxConcurrency}
              style={{ width: 64 }}
              onPressEnter={(e) => e.currentTarget.blur()}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 1 && v !== n.maxConcurrency) {
                  patchNode(n.nodeId, { maxConcurrency: v }, `已更新「${n.nodeName}」并发上限为 ${v}`);
                }
              }}
            />
          </Space>
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 175,
      render: (_, n) => (
        <Space size={6} wrap>
          {!n.isConsoleOnly && n.displayStatus === 'circuit_open' && (
            <Popconfirm
              title={`确认提前解除「${n.nodeName}」的 IP 熔断？`}
              description="若该服务器 IP 仍在豆包风控期内，提前解除可能继续触发风控"
              okText="确认解除"
              cancelText="取消"
              onConfirm={async () => {
                try {
                  const res = await fetch(`/api/cluster/nodes/${encodeURIComponent(n.nodeId)}/clear-circuit`, { method: 'POST' });
                  const out = await res.json();
                  if (!out.ok) throw new Error(out.error || '解除熔断失败');
                  message.success(`已解除「${n.nodeName}」IP 熔断`);
                  load();
                } catch (e) {
                  message.error(e.message || '解除熔断失败');
                }
              }}
            >
              <Button size="small" type="primary" danger>
                解除熔断
              </Button>
            </Popconfirm>
          )}
          {!n.isConsoleOnly && n.online && n.enabled && (
            <Popconfirm
              title={n.status === 'draining' ? `确认恢复节点「${n.nodeName}」接单？` : `确认将节点「${n.nodeName}」设为排空维护？`}
              okText="确认"
              cancelText="取消"
              onConfirm={() =>
                patchNode(
                  n.nodeId,
                  { status: n.status === 'draining' ? 'online' : 'draining' },
                  n.status === 'draining' ? '已恢复接单' : '已设为排空维护（不接新单）',
                )
              }
            >
              <Button size="small">
                {n.status === 'draining' ? '恢复' : '排空'}
              </Button>
            </Popconfirm>
          )}
          {!n.isSelf && !n.isConsoleOnly && (
            <Popconfirm
              title={`确定移除节点「${n.nodeName}」？`}
              onConfirm={() => deleteNode(n.nodeId)}
              okText="移除"
              cancelText="取消"
            >
              <Button size="small" danger icon={<DeleteOutlined />} />
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  const resourceAlerts = (nodes || []).flatMap((n) => {
    if (n.displayStatus === 'offline') return [];
    const list = Array.isArray(n.hostInfo?.alerts) ? n.hostInfo.alerts : [];
    return list.map((a) => ({ ...a, nodeName: n.nodeName || n.nodeId }));
  });
  const hasCriticalAlert = resourceAlerts.some((a) => a.level === 'error');

  return (
    <div className="view-enter" key={`view-settings-cluster-${mode}`}>
      {mode !== 'config' && resourceAlerts.length > 0 && (
        <Alert
          showIcon
          type={hasCriticalAlert ? 'error' : 'warning'}
          style={{ marginBottom: 14 }}
          message={`节点资源预警（${resourceAlerts.length} 项）`}
          description={resourceAlerts.map((a) => `【${a.nodeName}】${a.text}`).join(' ； ')}
        />
      )}
      {mode !== 'config' && pendingCount > 0 && (
        <Alert
          showIcon
          type="warning"
          style={{ marginBottom: 14 }}
          message={`发现 ${pendingCount} 台新自动入库机器处于「待启用」状态（未启用前禁止绑定账号、不接单），请在下方核对后手动开启。`}
        />
      )}

      {mode !== 'config' && (
      <section className="card" style={{ marginBottom: 16 }}>
        <SectionHeader
          icon={<ClusterOutlined />}
          title="集群节点管理（自动入库 · 人工启用）"
          desc="新机器连上同一数据库后自动入库，默认待启用；未启用或达到账号上限的机器一律拒绝新增/绑定账号"
          action={
            <Button icon={<ReloadOutlined />} loading={loading} onClick={load}>
              刷新节点
            </Button>
          }
        />
        <Table
          size="small"
          rowKey="nodeId"
          loading={loading}
          dataSource={nodes}
          columns={nodeColumns}
          pagination={false}
          scroll={{ x: 960 }}
        />
      </section>
      )}

      {mode !== 'nodes' && (
      <section className="card">
        <SectionHeader
          icon={<SettingOutlined />}
          title="动态调度与拟人化参数"
          desc="保存后写入共享 PostgreSQL，集群内所有机器 15 秒内自动热生效，无需重启"
        />
        <Form form={form} layout="vertical" onFinish={onSaveConfig}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
            <Form.Item
              name="enabled"
              label="启用集群统一调度（已锁常开）"
              valuePropName="checked"
              tooltip="安全锁定常开：全集群统一派单不可关闭，单台服务器维护请使用上方节点列表的「排空」或「停用」"
            >
              <Switch disabled checkedChildren="常开" unCheckedChildren="暂停" />
            </Form.Item>
            <Form.Item name="autoEnableNewNode" label="新机自动入库默认启用（已锁关闭）" valuePropName="checked" tooltip="安全锁定关闭：新机器入库后必须经人工核对再开启">
              <Switch disabled checkedChildren="自动启用" unCheckedChildren="待启用" />
            </Form.Item>
            <Form.Item name="strictNodeBinding" label="严格账号-机器绑定（已锁开启）" valuePropName="checked" tooltip="安全锁定开启：每个账号永久只在自身绑定服务器 IP 上发请求">
              <Switch disabled checkedChildren="严格绑定" unCheckedChildren="宽松" />
            </Form.Item>
            <Form.Item name="autoReassignOnFailure" label="风控/满额秒级自动换号" valuePropName="checked">
              <Switch checkedChildren="秒切" unCheckedChildren="关闭" />
            </Form.Item>

            <Form.Item name="loadBalanceStrategy" label="负载均衡策略">
              <Select
                options={[
                  { value: 'least_loaded', label: '节点空闲度优先（推荐）' },
                  { value: 'health_first', label: '账号健康度优先' },
                  { value: 'round_robin', label: '轮询分配' },
                ]}
              />
            </Form.Item>
            <Form.Item name="defaultMaxConcurrency" label="全局默认单机视频并发">
              <InputNumber min={1} max={10} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="defaultMaxAccounts" label="单机默认最大绑定账号数（上限 251）">
              <InputNumber min={1} max={251} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="maxAccountSwitches" label="单任务最大自动换号次数（1~8）">
              <InputNumber min={1} max={8} style={{ width: '100%' }} />
            </Form.Item>

            <Form.Item name="dispatchIntervalSec" label="统一调度扫描间隔（秒）">
              <InputNumber min={2} max={60} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="maxAssignPerRound" label="单轮最大派单数（1~16）">
              <InputNumber min={1} max={16} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="heartbeatTimeoutSec" label="节点心跳离线阈值（秒）">
              <InputNumber min={15} max={300} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="leaseTimeoutMin" label="任务崩溃租约回收（分钟）">
              <InputNumber min={5} max={120} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="offlineFailoverHours"
              label="离线超期随机迁出（已锁 0=关闭）"
              tooltip="为防服务器短暂离线导致账号集体跨 IP 漂移引发批量掉号，已强制锁定关闭"
            >
              <InputNumber disabled min={0} max={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="autoRestoreHomeNode"
              label="旧节点上线自动迁回原账号"
              valuePropName="checked"
              tooltip="原绑定节点恢复在线后，自动把临时托管出去的账号迁回原节点（含跨机冷却保护）"
            >
              <Switch checkedChildren="自动迁回" unCheckedChildren="不迁回" />
            </Form.Item>

            <Form.Item name="inspectDelayMinSec" label="按需检测最小错峰（秒，2~30）">
              <InputNumber min={2} max={30} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="inspectDelayMaxSec" label="按需检测最大错峰（秒，4~60）">
              <InputNumber min={4} max={60} style={{ width: '100%' }} />
            </Form.Item>

            <Form.Item
              name="perAccountMinGapSec"
              label="同号视频最小间隔（秒，≥120）"
              tooltip="同一账号连续两次提交视频生成之间的最小间隔秒数（最低锁定 120 秒）"
            >
              <InputNumber min={120} max={3600} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="nodeCircuitWindowMin"
              label="节点熔断统计窗口（分钟，1~60）"
              tooltip="在该时间窗口内，同一机器节点触发风控的不同账号数达到阈值时自动熔断暂停派单"
            >
              <InputNumber min={1} max={60} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="nodeCircuitRiskThreshold"
              label="节点熔断触发风控次数（1~8）"
              tooltip="统计窗口内同一节点出现多少个不同账号风控后触发节点 IP 熔断（禁止设为 0 关闭）"
            >
              <InputNumber min={1} max={8} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="nodeCircuitCooldownMin"
              label="节点熔断暂停时长（分钟，5~180）"
              tooltip="节点触发 IP 熔断后暂停向该节点派发新任务的冷却时长（也可手动解除）"
            >
              <InputNumber min={5} max={180} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="rebindProtectMinutes"
              label="跨机换绑保护冷却（分钟，≥15）"
              tooltip="账号换绑到其他服务器后，至少静默冷却 15 分钟再从新 IP 派发视频单，严防新旧 IP 瞬切掉号"
            >
              <InputNumber min={15} max={240} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="riskEscalationEnabled"
              label="连续风控阶梯拉长冷却"
              valuePropName="checked"
              tooltip="开启后连续触发风控冷却时长递增：第1-2次 30分，第3次 120分，第4次及以上 240分；成功出片自动清零"
            >
              <Switch checkedChildren="阶梯加长" unCheckedChildren="固定冷却" />
            </Form.Item>

            <Form.Item
              name="videoTaskRetentionDays"
              label="已完成任务保留天数（0=不清理）"
              tooltip="自动清理超过该天数的已完成/失败/取消视频任务及批量接码任务记录，防止数据库膨胀"
            >
              <InputNumber min={0} max={365} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="outputFileRetentionDays"
              label="本地视频产物保留天数（0=不清理）"
              tooltip="自动清理本机 doubao_output 目录下超过该天数的视频/封面及测试临时目录"
            >
              <InputNumber min={0} max={180} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="tempFileRetentionDays"
              label="临时与调试文件保留天数"
              tooltip="自动清理 .gen、risk-debug、snapshots 中的过期临时文件，并自动截断超过 20MB 的运行日志"
            >
              <InputNumber min={1} max={30} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="cleanupIntervalHours"
              label="资源回收执行周期（小时）"
              tooltip="系统后台自动执行数据库与磁盘清理的间隔小时数（热生效）"
            >
              <InputNumber min={1} max={72} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <Space size={10}>
            <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={saving}>
              保存并热生效
            </Button>
            <Popconfirm
              title="确认立即执行全量资源回收？"
              description="将按保留天数清理过期本地产物、临时文件及数据库历史记录"
              okText="确认回收"
              cancelText="取消"
              onConfirm={async () => {
                try {
                  const res = await fetch('/api/system/cleanup', { method: 'POST' });
                  const r = await res.json();
                  if (!r.ok) throw new Error(r.error || '资源回收失败');
                  const d = r.dbClean || {};
                  const dbN = (d.videoTasksDeleted || 0) + (d.batchTasksDeleted || 0) + (d.commandsDeleted || 0) + (d.quotaLedgerDeleted || 0) + (d.quotaBlocksDeleted || 0) + (d.sessionsDeleted || 0) + (d.deviceStatesDeleted || 0);
                  const totalFiles = (r.localTempDeleted || 0) + (r.localOutputDeleted || 0) + (r.localDeleted || 0);
                  message.success(`全局资源回收完成：清理文件 ${totalFiles} 个${r.remoteNodesCleaned ? `（含 ${r.remoteNodesCleaned} 台云节点）` : ''}，孤儿状态 ${r.statsPruned || 0} 条，数据库记录 ${dbN} 条`);
                } catch (e) {
                  message.error(e.message || '资源回收失败');
                }
              }}
            >
              <Button>
                立即回收资源
              </Button>
            </Popconfirm>
          </Space>
        </Form>
      </section>
      )}
    </div>
  );
}
