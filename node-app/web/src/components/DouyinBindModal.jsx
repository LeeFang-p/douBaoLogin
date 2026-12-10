import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Descriptions,
  InputNumber,
  Modal,
  Popconfirm,
  Space,
  Spin,
  Tag,
} from 'antd';
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  DisconnectOutlined,
  HistoryOutlined,
  LinkOutlined,
  QrcodeOutlined,
  ReloadOutlined,
  StopOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { apiGet, apiPost } from '../api.js';

const PHASE_META = {
  idle: { color: 'default', label: '待操作' },
  starting: { color: 'processing', label: '正在启动并加载设置页' },
  opening_qr: { color: 'processing', label: '正在申请抖音授权二维码' },
  waiting_scan: { color: 'processing', label: '等待手机抖音扫码' },
  qr_ready: { color: 'processing', label: '等待手机抖音扫码' },
  scanned: { color: 'warning', label: '已扫码，请在抖音确认授权' },
  confirmed: { color: 'processing', label: '正在完成绑定并提取新 CK' },
  binding: { color: 'processing', label: '正在完成绑定并提取新 CK' },
  bound_countdown: { color: 'success', label: '绑定成功 · 自动解绑倒计时中' },
  unbinding: { color: 'warning', label: '正在解绑抖音并提取最新 CK' },
  done_unbound: { color: 'success', label: '已解绑抖音（最新 CK 已落库 · 已记录曾绑历史）' },
  done_bound: { color: 'success', label: '已绑定抖音（最新 CK 已落库 · 已记录曾绑历史）' },
  already_bound: { color: 'cyan', label: '当前已绑定抖音' },
  done_checked: { color: 'blue', label: '绑定状态已更新' },
  qr_expired: { color: 'error', label: '二维码已过期' },
  canceled: { color: 'default', label: '已取消' },
  timeout: { color: 'error', label: '扫码超时' },
  error: { color: 'error', label: '执行失败' },
};

function fmtTime(ts) {
  if (!ts || Number(ts) <= 0) return '—';
  try {
    return new Date(Number(ts)).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '—';
  }
}

export default function DouyinBindModal({
  open,
  account,
  initialMode = 'auto', // 'auto' (扫码+N秒自动解绑) | 'manual' (仅手动绑定不自动解绑)
  autoStart = false,
  onClose,
  onUpdated,
}) {
  const { message } = AntApp.useApp();
  const [autoUnbindSec, setAutoUnbindSec] = useState(10);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState('');
  const [liveStatus, setLiveStatus] = useState(null);
  const [startingMode, setStartingMode] = useState(''); // '' | 'manual' | 'auto'
  const [unbinding, setUnbinding] = useState(false);
  const [ctrlBusy, setCtrlBusy] = useState('');
  const [jobId, setJobId] = useState('');
  const [state, setState] = useState(null);
  const timerRef = useRef(null);
  const notifiedDoneRef = useRef('');
  const autoStartedRef = useRef(false);

  const accountId = account?.id || account?.userId || '';
  const accountLabel = account?.name || account?.phone || accountId || '当前账号';

  const stopPolling = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const handleStartWithSec = async (secValue, modeTag = 'auto') => {
    if (!accountId) return message.error('缺少账号 ID，无法发起绑定');
    stopPolling();
    setStartingMode(modeTag);
    setProbeError('');
    setState(null);
    setJobId('');
    notifiedDoneRef.current = '';
    try {
      const sec = Math.max(0, Math.min(300, Math.round(Number(secValue) || 0)));
      const res = await apiPost(
        `/api/accounts/${encodeURIComponent(accountId)}/douyin-bind/start`,
        { autoUnbindSec: sec },
      );
      if (!res?.ok || !res?.jobId) {
        throw new Error(res?.error || '启动抖音绑定失败');
      }
      setJobId(res.jobId);
      setState(res.state || {
        phase: 'starting',
        autoUnbindSec: sec,
        message: sec > 0
          ? `正在获取抖音二维码（绑定后 ${sec} 秒自动解绑）…`
          : '正在获取抖音二维码（手动绑定模式，绑定后保持绑定）…',
      });
    } catch (err) {
      message.error(err?.message || '启动抖音绑定失败');
    } finally {
      setStartingMode('');
    }
  };

  const probeStatus = async ({ silent = false } = {}) => {
    if (!accountId) return null;
    setProbing(true);
    setProbeError('');
    try {
      const res = await apiPost(`/api/accounts/${encodeURIComponent(accountId)}/douyin-status`, {});
      if (res?.ok) {
        setLiveStatus(res);
        onUpdated?.(res);
        if (!silent) {
          message.success(
            res.douyinBound
              ? `当前已绑定抖音${res.douyinScreenName ? `：${res.douyinScreenName}` : ''}`
              : (res.douyinEverBound ? '当前未绑定（历史曾绑定过抖音）' : '当前未绑定（从未绑定过抖音）'),
          );
        }
        return res;
      }
    } catch (err) {
      const errMsg = err?.message || '检测绑定状态失败';
      setProbeError(errMsg);
      if (!silent) message.error(errMsg);
    } finally {
      setProbing(false);
    }
    return null;
  };

  useEffect(() => {
    if (!open) {
      stopPolling();
      setJobId('');
      setState(null);
      setLiveStatus(null);
      setProbeError('');
      setStartingMode('');
      setCtrlBusy('');
      notifiedDoneRef.current = '';
      autoStartedRef.current = false;
      return;
    }
    setAutoUnbindSec(initialMode === 'manual' ? 0 : 10);
    // 打开弹窗时自动判断一次最新绑定状态，若指定了 autoStart 且当前未绑定则自动拉起二维码
    let cancelled = false;
    (async () => {
      const st = await probeStatus({ silent: true });
      if (cancelled) return;
      if (autoStart && !autoStartedRef.current) {
        autoStartedRef.current = true;
        if (st && !st.douyinBound) {
          const sec = initialMode === 'manual' ? 0 : 10;
          handleStartWithSec(sec, initialMode === 'manual' ? 'manual' : 'auto');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, accountId, initialMode, autoStart]);

  useEffect(() => {
    if (!open || !jobId || !accountId) return undefined;
    let alive = true;
    // 串行轮询（上一次返回后再延迟 1.8s 发下一次），彻底杜绝跨节点 PG 指令堆积
    const scheduleNext = (delayMs = 1800) => {
      if (!alive) return;
      stopPolling();
      timerRef.current = setTimeout(async () => {
        if (!alive) return;
        const finished = await pollOnce();
        if (alive && !finished) {
          scheduleNext(1800);
        }
      }, delayMs);
    };

    const pollOnce = async () => {
      try {
        const res = await apiGet(
          `/api/accounts/${encodeURIComponent(accountId)}/douyin-bind/status?jobId=${encodeURIComponent(jobId)}`,
        );
        if (!alive) return true;
        if (res?.ok && res?.state) {
          setState(res.state);
          if (res.state.phase === 'bound_countdown' && res.state.cookieSavedCount > 0) {
            onUpdated?.(res.state);
          }
          if (res.state.done) {
            stopPolling();
            if (notifiedDoneRef.current !== jobId) {
              notifiedDoneRef.current = jobId;
              setLiveStatus((prev) => ({
                ...(prev || {}),
                douyinBound: Boolean(res.state.douyinBound),
                douyinEverBound: Boolean(res.state.douyinEverBound || res.state.douyinBound || prev?.douyinEverBound),
                douyinScreenName: res.state.douyinScreenName || '',
                douyinLastScreenName: res.state.douyinLastScreenName || prev?.douyinLastScreenName || '',
                douyinBindCount: res.state.douyinBindCount || prev?.douyinBindCount || 0,
                douyinFirstBoundAt: res.state.douyinFirstBoundAt || prev?.douyinFirstBoundAt || 0,
                douyinLastBoundAt: res.state.douyinLastBoundAt || prev?.douyinLastBoundAt || 0,
                douyinLastUnboundAt: res.state.douyinLastUnboundAt || prev?.douyinLastUnboundAt || 0,
                douyinCheckedAt: Date.now(),
                cookieCount: res.state.cookieCount,
              }));
              onUpdated?.(res.state);
              if (res.state.phase === 'done_unbound') {
                message.success('已完成绑定与自动解绑，最新 Cookie 已落库（已记录曾绑定历史）');
              } else if (res.state.phase === 'done_bound') {
                message.success('已完成抖音绑定，最新 Cookie 已落库');
              } else if (res.state.phase === 'already_bound') {
                message.info(res.state.message || '该账号当前已绑定抖音');
              } else if (!res.state.ok && (res.state.error || res.state.message)) {
                message.error(res.state.error || res.state.message);
              }
            }
            return true;
          }
        } else if (res && res.ok === false) {
          stopPolling();
          return true;
        }
      } catch (err) {
        if (!alive) return true;
        console.warn('[DouyinBindModal] poll error:', err?.message || err);
      }
      return false;
    };

    scheduleNext(300);
    return () => {
      alive = false;
      stopPolling();
    };
  }, [open, jobId, accountId]);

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
      if (res.state) {
        setLiveStatus((prev) => ({
          ...(prev || {}),
          douyinBound: Boolean(res.state.douyinBound),
          douyinEverBound: Boolean(res.state.douyinEverBound || prev?.douyinEverBound),
          douyinScreenName: res.state.douyinScreenName || '',
          douyinLastScreenName: res.state.douyinLastScreenName || prev?.douyinLastScreenName || '',
          douyinBindCount: res.state.douyinBindCount || prev?.douyinBindCount || 0,
          douyinLastUnboundAt: res.state.douyinLastUnboundAt || Date.now(),
          douyinCheckedAt: Date.now(),
          cookieCount: res.state.cookieCount,
        }));
      }
      message.success(res.state?.message || '已手动解绑抖音并刷新最新 Cookie');
      onUpdated?.(res.state);
    } catch (err) {
      message.error(err?.message || '解绑抖音失败');
    } finally {
      setUnbinding(false);
    }
  };

  const handleClose = () => {
    if (jobId && state && ['starting', 'opening_qr', 'waiting_scan', 'qr_ready', 'scanned'].includes(state.phase) && !state.done) {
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
  const starting = Boolean(startingMode);

  // 合并展示用的当前绑定状态与曾绑历史
  const curBound = state
    ? Boolean(state.douyinBound)
    : (liveStatus ? Boolean(liveStatus.douyinBound) : Boolean(account?.douyinBound));
  const curScreenName = (state?.douyinScreenName ?? liveStatus?.douyinScreenName ?? account?.douyinScreenName) || '';
  const everBound = Boolean(
    state?.douyinEverBound
    || liveStatus?.douyinEverBound
    || account?.douyinEverBound
    || curBound,
  );
  const lastScreenName = state?.douyinLastScreenName
    || liveStatus?.douyinLastScreenName
    || account?.douyinLastScreenName
    || curScreenName
    || '';
  const bindCount = Number(
    state?.douyinBindCount
    ?? liveStatus?.douyinBindCount
    ?? account?.douyinBindCount
    ?? (everBound ? 1 : 0),
  );
  const checkedAt = Number(
    state?.douyinCheckedAt
    || liveStatus?.douyinCheckedAt
    || account?.douyinCheckedAt
    || 0,
  );
  const lastBoundAt = Number(
    state?.douyinLastBoundAt
    || liveStatus?.douyinLastBoundAt
    || account?.douyinLastBoundAt
    || 0,
  );
  const lastUnboundAt = Number(
    state?.douyinLastUnboundAt
    || liveStatus?.douyinLastUnboundAt
    || account?.douyinLastUnboundAt
    || 0,
  );

  return (
    <Modal
      open={open}
      onCancel={handleClose}
      title={
        <Space size={8} wrap>
          <LinkOutlined />
          <span>抖音绑定管理 — {accountLabel}</span>
          {curBound ? (
            <Tag color="success">当前已绑定{curScreenName ? `：${curScreenName}` : ''}</Tag>
          ) : checkedAt > 0 ? (
            <Tag color="default">当前未绑定</Tag>
          ) : (
            <Tag>检测中…</Tag>
          )}
          {everBound ? (
            <Tag color="purple" icon={<HistoryOutlined />}>
              曾绑定过{bindCount > 1 ? ` (${bindCount}次)` : ''}
            </Tag>
          ) : checkedAt > 0 ? (
            <Tag color="default">从未绑定过</Tag>
          ) : null}
        </Space>
      }
      width={600}
      footer={
        <Space wrap>
          <Button
            icon={<SyncOutlined spin={probing} />}
            disabled={isRunning || starting || unbinding}
            onClick={() => probeStatus({ silent: false })}
          >
            检测绑定状态
          </Button>
          {isRunning && ['starting', 'opening_qr', 'waiting_scan', 'qr_ready', 'scanned'].includes(phase) && (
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
            <Popconfirm
              title="确认手动解绑当前账号的抖音并刷新最新 Cookie？（历史「曾绑定过」记录会永久保留）"
              okText="确认解绑"
              cancelText="取消"
              onConfirm={handleManualUnbind}
            >
              <Button
                danger
                icon={<DisconnectOutlined />}
                loading={unbinding}
                disabled={starting}
              >
                手动解绑抖音
              </Button>
            </Popconfirm>
          )}
          <Button onClick={handleClose}>关闭</Button>
        </Space>
      }
      destroyOnClose
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        {/* 操作模式栏：同时提供「手动绑定（保持绑定）」与「扫码绑定 + N秒自动解绑」 */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: '12px 14px',
            borderRadius: 8,
            background: 'rgba(15,23,42,0.04)',
            border: '1px solid rgba(15,23,42,0.09)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <Space size={8} wrap>
              <Button
                type={initialMode === 'manual' ? 'primary' : 'default'}
                icon={<LinkOutlined />}
                loading={startingMode === 'manual'}
                disabled={isRunning || starting || unbinding}
                onClick={() => handleStartWithSec(0, 'manual')}
              >
                手动绑定（不自动解绑）
              </Button>
              <Popconfirm
                title="确认手动解绑抖音并刷新最新 Cookie？"
                okText="确认解绑"
                cancelText="取消"
                disabled={isRunning || starting || unbinding}
                onConfirm={handleManualUnbind}
              >
                <Button
                  danger
                  icon={<DisconnectOutlined />}
                  loading={unbinding}
                  disabled={isRunning || starting}
                >
                  手动解绑
                </Button>
              </Popconfirm>
            </Space>

            <Space size={6} wrap>
              <ClockCircleOutlined />
              <span style={{ fontSize: 13 }}>自动解绑：</span>
              <InputNumber
                min={1}
                max={300}
                step={1}
                value={autoUnbindSec > 0 ? autoUnbindSec : 10}
                disabled={isRunning || starting}
                onChange={(v) => setAutoUnbindSec(Math.max(1, Number(v ?? 10)))}
                style={{ width: 84 }}
                addonAfter="秒"
              />
              <Button
                type="primary"
                icon={jobId ? <ReloadOutlined /> : <QrcodeOutlined />}
                loading={startingMode === 'auto'}
                disabled={isRunning || starting || unbinding}
                onClick={() => handleStartWithSec(autoUnbindSec > 0 ? autoUnbindSec : 10, 'auto')}
              >
                扫码绑定+{autoUnbindSec > 0 ? autoUnbindSec : 10}秒自动解绑
              </Button>
            </Space>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Space size={8}>
            <span style={{ opacity: 0.7 }}>执行进度：</span>
            <Tag color={meta.color}>{meta.label}</Tag>
          </Space>
          {state?.countdownSec > 0 && phase === 'bound_countdown' && (
            <Tag color="gold" style={{ fontSize: 13, padding: '2px 10px' }}>
              {state.countdownSec} 秒后自动解绑
            </Tag>
          )}
        </div>

        {(state?.error || probeError) && (
          <Alert type="error" showIcon message={state?.error || probeError} />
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
            minHeight: 210,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            borderRadius: 10,
            background: 'rgba(15,23,42,0.03)',
            border: '1px dashed rgba(15,23,42,0.16)',
          }}
        >
          {starting || (isRunning && !state?.qrImage && ['starting', 'opening_qr', 'waiting_scan', 'qr_ready'].includes(phase)) ? (
            <Space direction="vertical" align="center" size={10}>
              <Spin size="large" />
              <span style={{ fontSize: 13, opacity: 0.8 }}>正在校验豆包会话并申请抖音官方授权二维码…</span>
            </Space>
          ) : state?.qrImage && ['waiting_scan', 'qr_ready', 'scanned', 'opening_qr'].includes(phase) ? (
            <Space direction="vertical" align="center" size={10}>
              <div style={{ padding: 10, background: '#fff', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)' }}>
                <img
                  src={state.qrImage}
                  alt="抖音授权二维码"
                  style={{ width: 200, height: 200, display: 'block' }}
                />
              </div>
              <span style={{ fontSize: 13, fontWeight: 500 }}>
                {phase === 'scanned'
                  ? '手机已扫码，请在抖音 App 点击「同意 / 确认授权」'
                  : '请使用手机抖音 App 扫描上方二维码完成绑定'}
              </span>
            </Space>
          ) : phase === 'idle' ? (
            <Space direction="vertical" align="center" size={6}>
              <span style={{ fontSize: 13, opacity: 0.75 }}>
                {probing
                  ? '正在自动判断当前账号的抖音绑定状态…'
                  : curBound
                    ? `当前已绑定抖音${curScreenName ? `（${curScreenName}）` : ''}，可点击「手动解绑」解绑并刷新 CK。`
                    : '点击上方「手动绑定」或「扫码绑定+N秒自动解绑」即可弹出抖音二维码。'}
              </span>
            </Space>
          ) : (
            <Space direction="vertical" align="center" size={8}>
              {isRunning ? (
                <Spin size="large" />
              ) : state?.ok ? (
                <CheckCircleOutlined style={{ fontSize: 36, color: '#52c41a' }} />
              ) : (
                <CloseCircleOutlined style={{ fontSize: 36, color: '#ff4d4f' }} />
              )}
              <span style={{ fontSize: 13, opacity: 0.9, textAlign: 'center' }}>
                {!isRunning && !state?.ok && state?.error ? state.error : meta.label}
              </span>
            </Space>
          )}
        </div>

        <Descriptions size="small" column={2} bordered>
          <Descriptions.Item label="当前绑定状态">
            {probing ? (
              <Spin size="small" />
            ) : curBound ? (
              <Tag color="green">已绑定{curScreenName ? `：${curScreenName}` : ''}</Tag>
            ) : checkedAt > 0 ? (
              <Tag color="default">未绑定</Tag>
            ) : (
              <Tag>待检测</Tag>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="是否绑定过(含已解绑)">
            {everBound ? (
              <Space size={4} wrap>
                <Tag color="purple">是 · 曾绑定过{bindCount > 0 ? ` (${bindCount}次)` : ''}</Tag>
                {lastScreenName && <span style={{ fontSize: 12, opacity: 0.8 }}>最近：{lastScreenName}</span>}
              </Space>
            ) : checkedAt > 0 ? (
              <Tag color="default">否 · 从未绑定</Tag>
            ) : (
              <span style={{ opacity: 0.6 }}>待检测</span>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="最近绑定 / 解绑">
            <span style={{ fontSize: 12 }}>
              绑 {fmtTime(lastBoundAt)} / 解 {fmtTime(lastUnboundAt)}
            </span>
          </Descriptions.Item>
          <Descriptions.Item label="最新 Cookie 数">
            <Space size={6}>
              <span>{state?.cookieCount ?? liveStatus?.cookieCount ?? account?.cookieCount ?? '—'} 项</span>
              {state?.cookieSavedCount > 0 && (
                <Tag color="success" style={{ margin: 0 }}>已落库 {state.cookieSavedCount} 次</Tag>
              )}
            </Space>
          </Descriptions.Item>
        </Descriptions>
      </Space>
    </Modal>
  );
}
