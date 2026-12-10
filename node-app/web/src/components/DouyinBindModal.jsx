import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Descriptions,
  InputNumber,
  Modal,
  Space,
  Spin,
  Tag,
} from 'antd';
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  DisconnectOutlined,
  LinkOutlined,
  QrcodeOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost } from '../api.js';

const PHASE_META = {
  idle: { color: 'default', label: '待启动' },
  starting: { color: 'processing', label: '正在获取二维码' },
  waiting_scan: { color: 'processing', label: '等待抖音扫码' },
  scanned: { color: 'warning', label: '已扫码，请在手机确认' },
  confirmed: { color: 'processing', label: '正在完成绑定并提取新 CK' },
  bound_countdown: { color: 'success', label: '绑定成功 · 自动解绑倒计时中' },
  unbinding: { color: 'warning', label: '正在自动解绑抖音' },
  done_unbound: { color: 'success', label: '已完成绑定并自动解绑（CK 已刷新）' },
  done_bound: { color: 'success', label: '已绑定抖音（CK 已刷新）' },
  already_bound: { color: 'cyan', label: '该账号已绑定抖音' },
  canceled: { color: 'default', label: '已取消' },
  timeout: { color: 'error', label: '扫码超时' },
  error: { color: 'error', label: '执行失败' },
};

export default function DouyinBindModal({
  open,
  account,
  onClose,
  onUpdated,
}) {
  const { message } = AntApp.useApp();
  const [autoUnbindSec, setAutoUnbindSec] = useState(10);
  const [starting, setStarting] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [ctrlBusy, setCtrlBusy] = useState('');
  const [jobId, setJobId] = useState('');
  const [state, setState] = useState(null);
  const timerRef = useRef(null);
  const notifiedDoneRef = useRef('');

  const accountId = account?.id || account?.userId || '';
  const accountLabel = account?.name || account?.phone || accountId || '当前账号';

  const stopPolling = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    if (!open) {
      stopPolling();
      setJobId('');
      setState(null);
      setStarting(false);
      setCtrlBusy('');
      notifiedDoneRef.current = '';
    }
  }, [open]);

  useEffect(() => {
    if (!open || !jobId || !accountId) return undefined;
    let alive = true;
    const pollOnce = async () => {
      try {
        const res = await apiGet(
          `/api/accounts/${encodeURIComponent(accountId)}/douyin-bind/status?jobId=${encodeURIComponent(jobId)}`,
        );
        if (!alive) return;
        if (res?.ok && res?.state) {
          setState(res.state);
          if (res.state.phase === 'bound_countdown' && res.state.cookieSavedCount > 0) {
            onUpdated?.(res.state);
          }
          if (res.state.done) {
            stopPolling();
            if (notifiedDoneRef.current !== jobId) {
              notifiedDoneRef.current = jobId;
              onUpdated?.(res.state);
              if (res.state.phase === 'done_unbound') {
                message.success('已完成抖音绑定与自动解绑，最新 Cookie 已落库');
              } else if (res.state.phase === 'done_bound') {
                message.success('已完成抖音绑定，最新 Cookie 已落库');
              }
            }
          }
        }
      } catch (err) {
        if (!alive) return;
        // 瞬时轮询报错不立刻中断，等下次重试
        console.warn('[DouyinBindModal] poll error:', err?.message || err);
      }
    };
    pollOnce();
    timerRef.current = setInterval(pollOnce, 1200);
    return () => {
      alive = false;
      stopPolling();
    };
  }, [open, jobId, accountId]);

  const handleStart = async () => {
    if (!accountId) return message.error('缺少账号 ID，无法发起绑定');
    stopPolling();
    setStarting(true);
    setState(null);
    setJobId('');
    notifiedDoneRef.current = '';
    try {
      const sec = Math.max(0, Math.min(300, Math.round(Number(autoUnbindSec) || 0)));
      const res = await apiPost(
        `/api/accounts/${encodeURIComponent(accountId)}/douyin-bind/start`,
        { autoUnbindSec: sec },
      );
      if (!res?.ok || !res?.jobId) {
        throw new Error(res?.error || '启动抖音绑定失败');
      }
      setJobId(res.jobId);
      setState(res.state || { phase: 'starting', autoUnbindSec: sec, message: '正在获取抖音授权二维码…' });
    } catch (err) {
      message.error(err?.message || '启动抖音绑定失败');
    } finally {
      setStarting(false);
    }
  };

  const handleControl = async (action) => {
    if (!jobId || !accountId) return;
    setCtrlBusy(action);
    try {
      await apiPost(
        `/api/accounts/${encodeURIComponent(accountId)}/douyin-bind/control`,
        { jobId, action },
      );
      if (action === 'cancel_auto_unbind') {
        message.info('已取消自动解绑，将保留当前抖音绑定');
      } else if (action === 'unbind_now') {
        message.info('已触发立即解绑，正在执行…');
      } else if (action === 'cancel') {
        message.info('已发送取消指令');
      }
    } catch (err) {
      message.error(err?.message || '控制指令发送失败');
    } finally {
      setCtrlBusy('');
    }
  };

  const handleManualUnbind = async () => {
    if (!accountId) return message.error('缺少账号 ID');
    setUnbinding(true);
    try {
      const res = await apiPost(`/api/accounts/${encodeURIComponent(accountId)}/douyin-unbind`, {});
      if (!res?.ok) throw new Error(res?.error || '解绑抖音失败');
      setState(res.state || null);
      message.success(res.state?.message || '已解绑抖音并刷新最新 Cookie');
      onUpdated?.(res.state);
    } catch (err) {
      message.error(err?.message || '解绑抖音失败');
    } finally {
      setUnbinding(false);
    }
  };

  const handleClose = () => {
    // 若还在等待扫码阶段关闭弹窗，顺手取消子进程避免残留浏览器；
    // 若已进入 bound_countdown，则保留后台倒计时继续执行自动解绑与最终 CK 落库。
    if (jobId && state && ['starting', 'waiting_scan', 'scanned'].includes(state.phase) && !state.done) {
      apiPost(`/api/accounts/${encodeURIComponent(accountId)}/douyin-bind/control`, {
        jobId,
        action: 'cancel',
      }).catch(() => {});
    }
    stopPolling();
    onClose?.();
  };

  const phase = state?.phase || 'idle';
  const meta = PHASE_META[phase] || PHASE_META.idle;
  const isRunning = Boolean(jobId && state && !state.done);

  return (
    <Modal
      open={open}
      onCancel={handleClose}
      title={
        <Space size={8}>
          <LinkOutlined />
          <span>绑定 / 解绑抖音 — {accountLabel}</span>
        </Space>
      }
      width={560}
      footer={
        <Space>
          {isRunning && ['starting', 'waiting_scan', 'scanned'].includes(phase) && (
            <Button
              danger
              icon={<StopOutlined />}
              loading={ctrlBusy === 'cancel'}
              onClick={() => handleControl('cancel')}
            >
              取消本次扫码
            </Button>
          )}
          {!isRunning && (
            <Button
              danger
              icon={<DisconnectOutlined />}
              loading={unbinding}
              onClick={handleManualUnbind}
            >
              手动解绑抖音
            </Button>
          )}
          <Button onClick={handleClose}>关闭</Button>
        </Space>
      }
      destroyOnClose
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: '10px 12px',
            borderRadius: 8,
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <Space size={8} wrap>
            <ClockCircleOutlined />
            <span>绑定后自动解绑秒数：</span>
            <InputNumber
              min={0}
              max={300}
              step={1}
              value={autoUnbindSec}
              disabled={isRunning || starting}
              onChange={(v) => setAutoUnbindSec(Number(v ?? 0))}
              style={{ width: 88 }}
              addonAfter="秒"
            />
            <span style={{ fontSize: 12, opacity: 0.65 }}>（0 = 仅绑定不自动解绑）</span>
          </Space>
          <Button
            type="primary"
            icon={jobId ? <ReloadOutlined /> : <QrcodeOutlined />}
            loading={starting}
            disabled={isRunning || unbinding}
            onClick={handleStart}
          >
            {jobId ? '重新获取二维码' : '生成抖音授权二维码'}
          </Button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Space size={8}>
            <span style={{ opacity: 0.7 }}>当前状态：</span>
            <Tag color={meta.color}>{meta.label}</Tag>
          </Space>
          {state?.countdownSec > 0 && phase === 'bound_countdown' && (
            <Tag color="gold" style={{ fontSize: 13, padding: '2px 10px' }}>
              {state.countdownSec} 秒后自动解绑
            </Tag>
          )}
        </div>

        {state?.error && (
          <Alert type="error" showIcon message={state.error} />
        )}

        {state?.message && !state?.error && (
          <Alert
            type={['done_unbound', 'done_bound', 'bound_countdown'].includes(phase) ? 'success' : 'info'}
            showIcon
            message={state.message}
          />
        )}

        {phase === 'bound_countdown' && (
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
            <Button
              type="primary"
              danger
              icon={<DisconnectOutlined />}
              loading={ctrlBusy === 'unbind_now'}
              onClick={() => handleControl('unbind_now')}
            >
              立即解绑
            </Button>
            <Button
              icon={<CheckCircleOutlined />}
              loading={ctrlBusy === 'cancel_auto_unbind'}
              onClick={() => handleControl('cancel_auto_unbind')}
            >
              取消自动解绑（保留绑定）
            </Button>
          </div>
        )}

        <div
          style={{
            minHeight: 220,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            borderRadius: 10,
            background: 'rgba(0,0,0,0.18)',
            border: '1px dashed rgba(255,255,255,0.12)',
          }}
        >
          {starting || (isRunning && !state?.qrImage && ['starting', 'waiting_scan'].includes(phase)) ? (
            <Space direction="vertical" align="center" size={10}>
              <Spin size="large" />
              <span style={{ fontSize: 13, opacity: 0.75 }}>正在打开豆包官方设置页加载抖音二维码…</span>
            </Space>
          ) : state?.qrImage && ['waiting_scan', 'scanned'].includes(phase) ? (
            <Space direction="vertical" align="center" size={10}>
              <div style={{ padding: 10, background: '#fff', borderRadius: 10 }}>
                <img
                  src={state.qrImage}
                  alt="抖音授权二维码"
                  style={{ width: 200, height: 200, display: 'block' }}
                />
              </div>
              <span style={{ fontSize: 13, opacity: 0.85 }}>
                {phase === 'scanned'
                  ? '手机已扫码，请在抖音 App 点击「确认授权」'
                  : '请使用手机抖音 App 扫描上方二维码授权绑定'}
              </span>
            </Space>
          ) : phase === 'idle' ? (
            <span style={{ fontSize: 13, opacity: 0.65 }}>
              设置好自动解绑秒数（默认 10 秒）后，点击右上角「生成抖音授权二维码」即可开始扫码。
            </span>
          ) : (
            <Space direction="vertical" align="center" size={8}>
              {isRunning ? <Spin size="large" /> : <CheckCircleOutlined style={{ fontSize: 36, color: '#52c41a' }} />}
              <span style={{ fontSize: 13, opacity: 0.85 }}>{meta.label}</span>
            </Space>
          )}
        </div>

        <Descriptions size="small" column={2} bordered>
          <Descriptions.Item label="账号">{accountLabel}</Descriptions.Item>
          <Descriptions.Item label="抖音绑定状态">
            {state ? (
              state.douyinBound
                ? <Tag color="green">已绑定{state.douyinScreenName ? `：${state.douyinScreenName}` : ''}</Tag>
                : <Tag color="default">未绑定</Tag>
            ) : account?.douyinBound ? (
              <Tag color="green">已绑定{account?.douyinScreenName ? `：${account.douyinScreenName}` : ''}</Tag>
            ) : (
              <Tag color="default">未绑定</Tag>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="最新 Cookie 数">
            {state?.cookieCount ?? account?.cookieCount ?? '—'} 项
          </Descriptions.Item>
          <Descriptions.Item label="CK 落库刷新">
            {state?.cookieSavedCount > 0
              ? <Tag color="success">已自动刷新 {state.cookieSavedCount} 次</Tag>
              : <span style={{ opacity: 0.65 }}>绑定/解绑后自动落库</span>}
          </Descriptions.Item>
        </Descriptions>
      </Space>
    </Modal>
  );
}
