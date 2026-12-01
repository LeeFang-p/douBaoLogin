import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Collapse,
  Form,
  Input,
  InputNumber,
  Layout,
  Menu,
  Modal,
  Popconfirm,
  Segmented,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  KeyOutlined,
  LinkOutlined,
  LoginOutlined,
  MobileOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';

const { Title, Text, Paragraph } = Typography;
const { Sider, Content } = Layout;

async function callApi(path, payload) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  } catch {
    const err = new Error('无法连接本地服务，请确认后端已启动');
    err.code = 'OFFLINE';
    throw err;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    const err = new Error(`服务返回异常（HTTP ${res.status}）`);
    err.code = 'BAD_RESPONSE';
    throw err;
  }
  if (!data.ok) {
    const err = new Error(data.error || '请求失败');
    err.code = data.code;
    err.descUrl = data.descUrl;
    err.logs = data.logs;
    throw err;
  }
  return data;
}

function levelOf(line) {
  const match = /^\[(.*?)\]/.exec(line);
  const tag = match ? match[1] : '';
  if (tag.includes('失败') || tag.includes('错误')) return 'error';
  if (tag.includes('成功')) return 'success';
  if (tag.includes('网络')) return 'net';
  if (tag.includes('信息')) return 'info';
  return 'step';
}

function stamp() {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

/** 统一页头：状态胶囊 + 标题 + 副标题，三个视图共用同一层级与对齐。 */
function PageHeader({ status, tone = 'idle', title, subtitle }) {
  return (
    <header className="masthead">
      {status ? (
        <div className={`status-pill status-${tone}`} role="status">
          <span className="status-dot" />
          {status}
        </div>
      ) : null}
      <Title level={1} className="title">{title}</Title>
      <Paragraph className="subtitle">{subtitle}</Paragraph>
    </header>
  );
}

/** 统一统计芯片：数据驱动，自动适配任意数量（替代各页手写的 stats-row）。 */
function StatsRow({ items }) {
  return (
    <div className="stats-row">
      {items.map((item, i) => (
        <div className="stat-chip" style={{ '--stagger': `${i * 40}ms` }} key={item.label}>
          <span className={`stat-num${item.warn ? ' warn' : ''}`}>{item.value}</span>
          <span className="stat-label">{item.label}</span>
        </div>
      ))}
    </div>
  );
}

/** 统一区块头：徽标（+可选头像）+ 标题 + 说明 + 右侧操作，收敛 card-head / result-head 两套结构。 */
function SectionHeader({ icon, badge, tone, avatar, title, desc, action }) {
  return (
    <div className="section-head">
      {icon ? (
        <span className={badge ? `section-badge ${tone || ''}` : 'section-icon'}>{icon}</span>
      ) : null}
      {avatar}
      <div className="section-title">
        <h2>{title}</h2>
        {desc ? <p>{desc}</p> : null}
      </div>
      {action}
    </div>
  );
}

export default function App() {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const [busy, setBusy] = useState('');
  const [logs, setLogs] = useState([]);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [accounts, setAccounts] = useState(null);
  const [sessionId, setSessionId] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [autoSelect, setAutoSelect] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [session, setSession] = useState(null);
  const [accountList, setAccountList] = useState([]);
  const [kaBusy, setKaBusy] = useState('');
  const [view, setView] = useState('login');
  const [loginMode, setLoginMode] = useState('sms');
  const [autoQr, setAutoQr] = useState(false); // 飞书登录成功后自动授权豆包的展示面板
  const [qr, setQr] = useState(null); // { image, expireAt, status, message, user }
  const [records, setRecords] = useState(null); // 登录会话记录（按手机号归类）
  const [feishuSessionId, setFeishuSessionId] = useState('');
  const [accountSource, setAccountSource] = useState('doubao');
  const [feishuSmsForm] = Form.useForm();
  const [collapsed, setCollapsed] = useState(false);
  const copyAreaRef = useRef(null);
  const logRef = useRef(null);
  const resultRef = useRef(null);

  useEffect(() => {
    if (!countdown) return undefined;
    const timer = setTimeout(() => setCountdown((n) => n - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  useEffect(() => {
    if (result && resultRef.current) {
      resultRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [result]);

  const pushLogs = (lines) => {
    if (!Array.isArray(lines) || !lines.length) return;
    setLogs((prev) => [...prev, ...lines.map((text) => ({ text, time: stamp(), level: levelOf(text) }))]);
  };

  const loadSession = async () => {
    try {
      const res = await fetch('/api/session/status');
      const data = await res.json();
      if (data.ok) setSession(data);
    } catch {
      /* 静默：服务未启动时不显示保活卡片 */
    }
  };

  useEffect(() => {
    loadSession();
    loadAccounts();
  }, []);

  // 账号列表页 15 秒轮询：自动保活由服务端错峰执行，这里反映其最新状态
  useEffect(() => {
    if (view !== 'accounts') return undefined;
    const timer = setInterval(() => {
      loadAccounts();
      loadSession();
    }, 15000);
    return () => clearInterval(timer);
  }, [view]);

  const loadAccounts = async () => {
    try {
      const res = await fetch('/api/accounts');
      const data = await res.json();
      if (data.ok) setAccountList(data.accounts || []);
    } catch {
      /* 服务未启动时静默 */
    }
  };

  // 登录会话记录：按手机号 → 平台 → 账号 → 登录方式归类
  const loadRecords = async () => {
    try {
      const res = await fetch('/api/login-records');
      const data = await res.json();
      if (data.ok) setRecords(data);
    } catch {
      /* 服务未启动时静默 */
    }
  };

  useEffect(() => {
    if (view === 'records') loadRecords();
  }, [view]);

  const onKeepalive = async (id) => {
    setKaBusy(id);
    try {
      const data = await callApi('/api/accounts/keepalive', { id });
      pushLogs(data.logs);
      if (data.status) {
        setAccountList((prev) => prev.map((a) => (a.id === id ? data.status : a)));
      }
      message.success('保活完成');
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
      loadAccounts();
    } finally {
      setKaBusy('');
    }
  };

  const onDeleteAccount = async (id) => {
    try {
      const res = await fetch('/api/accounts/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const data = await res.json();
      if (data.ok) {
        setAccountList(data.accounts || []);
        message.success('已移除');
      } else {
        message.error(data.error || '移除失败');
      }
    } catch {
      message.error('无法连接本地服务');
    }
  };

  const onKeepaliveAll = async () => {
    setKaBusy('all');
    try {
      for (const acc of accountList) {
        try {
          const data = await callApi('/api/accounts/keepalive', { id: acc.id });
          pushLogs(data.logs);
        } catch (err) {
          if (err.logs) pushLogs(err.logs);
          pushLogs([`[失败] ${acc.name}：${err.message}`]);
        }
      }
      await loadAccounts();
      message.success('全部账号保活完成');
    } finally {
      setKaBusy('');
    }
  };

  const onRefreshSession = async () => {
    setBusy('session');
    try {
      const data = await callApi('/api/session/refresh', {});
      pushLogs(data.logs);
      if (data.status) setSession(data.status);
      message.success(data.rotated ? 'sessionid 已轮换，登录态已续期' : '会话有效，服务端无需轮换');
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const reset = () => {
    if (sessionId) {
      const endpoint = accountSource === 'feishu' ? '/api/feishu/cancel' : '/api/login/cancel';
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).catch(() => {});
    }
    setAccountSource('doubao');
    setLogs([]);
    setResult(null);
    setError(null);
    setAccounts(null);
    setSessionId('');
  };

  const readOptions = (values) => ({
    phone: values.phone,
    proxy: values.proxy || '',
    timeout: values.timeout || 20,
    smsType: values.smsType || '24',
    cookieFile: values.cookieFile || 'doubao_cookies.json',
  });

  const onSendCode = async () => {
    const phone = form.getFieldValue('phone');
    if (!/^1\d{10}$/.test(String(phone || '').replace(/\D/g, '').slice(-11))) {
      message.warning('请先填写正确的 11 位手机号');
      return;
    }
    setBusy('send');
    setError(null);
    try {
      const data = await callApi('/api/send-code', {
        ...readOptions(form.getFieldsValue(true)),
        phone,
      });
      pushLogs(data.logs);
      setSessionId(data.sessionId || '');
      setCountdown(Number(data.retryTime) > 0 ? Number(data.retryTime) : 60);
      message.success('验证码已发送');
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      setError(err);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const onLogin = async (values) => {
    setBusy('login');
    reset();
    const payload = {
      ...readOptions(values),
      code: values.code,
      sendFirst: Boolean(values.sendFirst),
      accountIndex: autoSelect && values.accountIndex !== undefined ? values.accountIndex : null,
      sessionId: sessionId || '',
    };
    try {
      const data = await callApi('/api/login', payload);
      pushLogs(data.logs);
      if (data.status === 'need_account') {
        setAccounts(data.accounts || []);
        setSessionId(data.sessionId);
        message.info('该手机号绑定了多个账号，请选择一个');
        return;
      }
      setResult(data);
      setSessionId('');
      loadSession();
      loadAccounts();
      loadRecords();
      message.success('登录成功');
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      setError(err);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const onChooseAccount = async (index) => {
    setBusy('select');
    try {
      const isFeishu = accountSource === 'feishu';
      const data = await callApi(isFeishu ? '/api/feishu/select' : '/api/login/select', {
        sessionId,
        index,
        ...(isFeishu ? {} : { cookieFile: form.getFieldValue('cookieFile') || 'doubao_cookies.json' }),
      });
      pushLogs(data.logs);
      setAccounts(null);
      setSessionId('');
      setResult(data);
      if (isFeishu) {
        setAccountSource('doubao');
        setFeishuSessionId('');
        loadRecords();
        message.success('飞书登录成功');
        // 飞书验证码登录（选号）成功 → 自动登录对应豆包账号
        const phone = feishuSmsForm.getFieldValue('phone');
        setTimeout(() => autoStartDoubaoQr(phone), 0);
      } else {
        loadSession();
        loadAccounts();
        loadRecords();
        message.success('登录成功');
      }
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      setError(err);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const cancelSelect = () => {
    const id = sessionId;
    setAccounts(null);
    setSessionId('');
    if (id) {
      const endpoint = accountSource === 'feishu' ? '/api/feishu/cancel' : '/api/login/cancel';
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: id }),
      }).catch(() => {});
    }
    setAccountSource('doubao');
  };

  /**
   * 飞书接码登录成功后：自动生成豆包二维码，并直接用飞书会话完成扫码授权
   * （authorize → code → lark/login），全程无需手动扫码，属于「飞书验证码登录」
   * 的自动延伸步骤。超限 / 失败时给出原因提示，不提供手动扫码兜底。
   */
  const autoStartDoubaoQr = async (phone) => {
    setAutoQr(true);
    setError(null);
    pushLogs(['[步骤] 飞书登录成功，正在自动生成豆包二维码并完成扫码绑定…']);
    setBusy('qr');
    try {
      const data = await callApi('/api/qr/auto-scan', {
        cookieFile: form.getFieldValue('cookieFile') || 'doubao_cookies.json',
        phone,
      });
      pushLogs(data.logs || []);
      setQr({
        image: data.image,
        expireAt: data.expireAt,
        status: 'confirmed',
        message: '已自动完成扫码登录',
        user: data.user,
      });
      setResult(data);
      loadSession();
      loadAccounts();
      loadRecords();
      message.success(`自动扫码登录成功${data.user?.name ? `（${data.user.name}）` : ''}`);
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] 自动登录豆包失败：${err.message}`]);
      message.error(err.message);
      setAutoQr(false);
    } finally {
      setBusy('');
    }
  };

  // ---------------- 飞书接码登录 ----------------

  const onFeishuSendCode = async () => {
    const phone = feishuSmsForm.getFieldValue('phone');
    if (!/^1\d{10}$/.test(String(phone || '').replace(/\D/g, '').slice(-11))) {
      message.warning('请先填写正确的 11 位手机号');
      return;
    }
    setBusy('feishu-send');
    try {
      const data = await callApi('/api/feishu/send-code', { phone });
      pushLogs(data.logs);
      setFeishuSessionId(data.sessionId || '');
      setCountdown(60);
      message.success('飞书验证码已发送');
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const onFeishuLogin = async (values) => {
    setBusy('feishu-login');
    try {
      const data = await callApi('/api/feishu/login', {
        sessionId: feishuSessionId,
        code: values.code,
      });
      pushLogs(data.logs);
      if (data.status === 'need_select') {
        setAccountSource('feishu');
        setSessionId(data.sessionId || '');
        setAccounts(data.accounts || []);
        return;
      }
      setResult(data);
      setFeishuSessionId('');
      loadRecords();
      message.success('飞书登录成功');
      // 飞书验证码登录成功 → 自动登录对应豆包账号（生成二维码并用飞书会话授权）
      // 延后到下一 tick，避免被本函数 finally 的 setBusy('') 覆盖 loading
      const phone = feishuSmsForm.getFieldValue('phone');
      setTimeout(() => autoStartDoubaoQr(phone), 0);
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  // 轮询扫码状态：new → scanned → confirmed（飞书自动授权豆包的展示链路）
  useEffect(() => {
    if (!qr || ['confirmed', 'expired', 'failed'].includes(qr.status)) return undefined;
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/qr/poll');
        const data = await res.json();
        if (!data.ok) return;
        if (data.status !== qr.status || data.message !== qr.message) {
          setQr((prev) => ({
            ...prev,
            status: data.status,
            message: data.message || prev.message,
            user: data.user || prev.user,
          }));
        }
        if (data.status === 'confirmed') {
          pushLogs([`[成功] 扫码登录成功：${(data.user && data.user.name) || ''}`]);
          loadSession();
          loadAccounts();
          message.success(`登录成功（${(data.user && data.user.name) || ''}）`);
        }
      } catch {
        /* 网络抖动静默 */
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [qr]);

  // ---------------- 会话记录：展平 + 手机号分组（rowSpan） ----------------

  const fmtTime = (iso) => {
    try {
      return iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—';
    } catch {
      return iso || '—';
    }
  };

  const recordRows = [];
  const recordGroups = records?.groups || [];
  recordGroups.forEach((group) => {
    group.records.forEach((r, idx) => {
      recordRows.push({
        ...r,
        key: r.id,
        phoneSpan: idx === 0 ? group.records.length : 0,
        phoneLabel: group.phone || '未绑定手机号',
      });
    });
  });
  const doubaoTotal = recordGroups.reduce((n, g) => n + g.doubaoCount, 0);
  const feishuTotal = recordGroups.reduce((n, g) => n + g.feishuCount, 0);

  const downloadCookies = () => {
    if (!result) return;
    const blob = new Blob([JSON.stringify(result.cookies, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = result.cookieFileName || 'doubao_cookies.json';
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const copyCookies = async () => {
    if (!result) return;
    const text = JSON.stringify(result.cookies, null, 2);

    // 1) 标准 Clipboard API（需要安全上下文与权限）
    try {
      await navigator.clipboard.writeText(text);
      message.success('Cookie 已复制到剪贴板');
      return;
    } catch {
      /* 继续降级 */
    }

    // 2) 隐藏输入框 + execCommand（兼容非安全上下文 / iframe 权限受限）
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      if (ok) {
        message.success('Cookie 已复制到剪贴板');
        return;
      }
    } catch {
      /* 继续降级 */
    }

    // 3) 都失败：弹窗展示内容并自动全选，手动 Ctrl+C
    setCopyOpen(true);
    message.info('已打开复制窗口，请手动按 Ctrl+C 复制');
  };

  useEffect(() => {
    if (copyOpen && copyAreaRef.current) {
      copyAreaRef.current.focus();
      copyAreaRef.current.select();
    }
  }, [copyOpen]);

  const status = result ? 'success' : error ? 'error' : busy ? 'busy' : 'idle';
  const statusText = {
    success: '登录成功',
    error: '登录失败',
    busy: busy === 'send' ? '正在发送验证码' : busy === 'select' ? '正在选择账号' : '正在登录',
    idle: '就绪',
  }[status];

  return (
    <Layout className="app-layout">
      <div className="blob blob-a" aria-hidden="true" />
      <div className="blob blob-b" aria-hidden="true" />
      <div className="blob blob-c" aria-hidden="true" />

      <Sider
        className="app-sider"
        width={236}
        collapsed={collapsed}
        collapsedWidth={76}
        breakpoint="lg"
        onBreakpoint={(broken) => setCollapsed(broken)}
        trigger={null}
      >
        <div className="sider-brand">
          <span className="brand-dot" aria-hidden="true" />
          {!collapsed && <span className="brand-text">豆包登录台</span>}
          <Button
            type="text"
            size="small"
            className="sider-toggle"
            aria-label={collapsed ? '展开菜单栏' : '收起菜单栏'}
            icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => setCollapsed((v) => !v)}
          />
        </div>
        <Menu
          className="sider-menu"
          mode="inline"
          inlineCollapsed={collapsed}
          selectedKeys={[view]}
          onClick={({ key }) => setView(key)}
          items={[
            {
              type: 'group',
              label: '登录',
              children: [{ key: 'login', icon: <LoginOutlined />, label: '登录会话' }],
            },
            {
              type: 'group',
              label: '管理',
              children: [
                {
                  key: 'records',
                  icon: <ClockCircleOutlined />,
                  label: '会话记录',
                },
                {
                  key: 'accounts',
                  icon: <TeamOutlined />,
                  label: `账号列表${accountList.length ? ` · ${accountList.length}` : ''}`,
                },
              ],
            },
          ]}
        />
        <div className="sider-foot">
          <span className="live-dot" aria-hidden="true" />
          {!collapsed && '自动保活巡检中'}
        </div>
      </Sider>

      <Content className="app-content">
        <main className="shell">
          {view === 'login' ? (
            <div className="view-enter" key="view-login">
              <PageHeader
                status={statusText}
                tone={status}
                title="豆包登录"
                subtitle="豆包手机验证码 / 飞书验证码两种登录方式，登录成功自动保存 Cookie 并保留会话记录"
              />

              <div className="grid">
                <section className="card form-card">
            <SectionHeader
              icon={<MobileOutlined />}
              title="账号信息"
              desc="接口参数依据抓包还原，签名与编码在前端算法层复现"
            />

            <Segmented
              block
              className="login-mode"
              value={loginMode}
              onChange={setLoginMode}
              options={[
                { label: '豆包手机验证码', value: 'sms', icon: <MobileOutlined /> },
                { label: '飞书验证码', value: 'feishu-sms', icon: <MobileOutlined /> },
              ]}
            />

            {autoQr ? (
              <div className="qr-panel">
                {qr && qr.image ? (
                  <>
                    <div className="qr-wrap">
                      <img src={qr.image} alt="登录二维码" className="qr-img" />
                      {['confirmed', 'expired', 'failed'].includes(qr.status) ? (
                        <div className={`qr-mask ${qr.status}`}>
                          {qr.status === 'confirmed' ? (
                            <>
                              <CheckCircleFilled />
                              <span>登录成功</span>
                            </>
                          ) : (
                            <>
                              <ReloadOutlined />
                              <span>{qr.status === 'expired' ? '二维码已过期' : '登录失败'}</span>
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                    <p className={`qr-status ${qr.status}`}>{qr.message}</p>
                    {qr.user ? (
                      <div className="qr-user-card">
                        {qr.user.avatar ? (
                          <img className="qr-user-avatar" src={qr.user.avatar} alt="豆包账号头像" />
                        ) : (
                          <span className="qr-user-avatar qr-user-avatar-fallback">
                            {(qr.user.name || '豆').slice(0, 1)}
                          </span>
                        )}
                        <div className="qr-user-meta">
                          <span className="qr-user-name">
                            <CheckCircleFilled /> {qr.user.name || '豆包用户'}
                          </span>
                          <span className="qr-user-sub">抖音号 {qr.user.userId || '—'}</span>
                        </div>
                      </div>
                    ) : null}
                    <p className="tiny hint">系统已用飞书会话自动完成扫码授权，无需手动扫码</p>
                    <Button type="link" size="small" onClick={() => setAutoQr(false)}>
                      返回登录表单
                    </Button>
                  </>
                ) : (
                  <div className="qr-empty">
                    <span className="qr-loading-hint">
                      <SyncOutlined spin /> 正在生成二维码并自动完成扫码授权…
                    </span>
                  </div>
                )}
              </div>
            ) : loginMode === 'feishu-sms' ? (
              <div className="feishu-panel">
                <Form
                  form={feishuSmsForm}
                  layout="vertical"
                  requiredMark={false}
                  onFinish={onFeishuLogin}
                >
                  <Form.Item
                    label="手机号"
                    name="phone"
                    rules={[
                      { required: true, message: '请输入手机号' },
                      { pattern: /^(\+?86)?1\d{10}$/, message: '请输入正确的 11 位手机号' },
                    ]}
                  >
                    <Input
                      size="large"
                      className="soft-input"
                      prefix={<span className="prefix">+86</span>}
                      placeholder="13800138000"
                      inputMode="numeric"
                      maxLength={14}
                      allowClear
                      suffix={
                        <Button
                          type="link"
                          size="small"
                          className="inline-send"
                          loading={busy === 'feishu-send'}
                          disabled={countdown > 0 || Boolean(busy)}
                          onClick={onFeishuSendCode}
                        >
                          {countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}
                        </Button>
                      }
                    />
                  </Form.Item>
                  <Form.Item
                    label="飞书验证码"
                    name="code"
                    rules={[
                      { required: true, message: '请输入验证码' },
                      { pattern: /^\d{6}$/, message: '验证码为 6 位数字' },
                    ]}
                  >
                    <Input
                      size="large"
                      className="soft-input code-input"
                      placeholder="6 位数字"
                      maxLength={6}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                    />
                  </Form.Item>
                  <div className="actions">
                    <Button
                      type="primary"
                      size="large"
                      htmlType="submit"
                      loading={busy === 'feishu-login' || busy === 'select'}
                      icon={<LoginOutlined />}
                      className="primary-btn"
                    >
                      登录飞书
                    </Button>
                    <Button
                      size="large"
                      icon={<ReloadOutlined />}
                      onClick={() => {
                        feishuSmsForm.resetFields();
                        setFeishuSessionId('');
                      }}
                      disabled={Boolean(busy)}
                    >
                      重置
                    </Button>
                  </div>
                  <p className="footnote">
                    <SafetyCertificateOutlined /> 飞书会话密钥（suite_session_key）保存在本机 feishu_sessions.json
                  </p>
                </Form>
              </div>
            ) : (
            <Form
              form={form}
              layout="vertical"
              requiredMark={false}
              initialValues={{
                sendFirst: false,
                smsType: '24',
                timeout: 20,
                cookieFile: 'doubao_cookies.json',
                accountIndex: 0,
              }}
              onFinish={onLogin}
            >
              <Form.Item
                label="手机号"
                name="phone"
                rules={[
                  { required: true, message: '请输入手机号' },
                  { pattern: /^(\+?86)?1\d{10}$/, message: '请输入正确的 11 位手机号' },
                ]}
              >
                <Input
                  size="large"
                  className="soft-input"
                  prefix={<span className="prefix">+86</span>}
                  placeholder="13800138000"
                  autoComplete="tel"
                  inputMode="numeric"
                  maxLength={14}
                  allowClear
                />
              </Form.Item>

              <Form.Item
                label="短信验证码"
                name="code"
                rules={[
                  { required: true, message: '请输入验证码' },
                  { pattern: /^\d{6}$/, message: '验证码为 6 位数字' },
                ]}
              >
                <Input
                  size="large"
                  className="soft-input code-input"
                  placeholder="6 位数字"
                  maxLength={6}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  suffix={
                    <Button
                      type="link"
                      size="small"
                      className="inline-send"
                      loading={busy === 'send'}
                      disabled={countdown > 0 || Boolean(busy)}
                      onClick={onSendCode}
                    >
                      {countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}
                    </Button>
                  }
                />
              </Form.Item>

              <Collapse
                ghost
                className="advanced"
                items={[
                  {
                    key: 'advanced',
                    label: '高级选项',
                    children: (
                      <div className="advanced-grid">
                        <Form.Item label="代理地址" name="proxy" className="grid-item">
                          <Input placeholder="http://127.0.0.1:7890" allowClear />
                        </Form.Item>
                        <Form.Item label="Cookie 文件名" name="cookieFile" className="grid-item">
                          <Input placeholder="doubao_cookies.json" />
                        </Form.Item>
                        <Form.Item label="短信类型 type" name="smsType" className="grid-item">
                          <Input placeholder="24" />
                        </Form.Item>
                        <Form.Item label="请求超时（秒）" name="timeout" className="grid-item">
                          <InputNumber min={5} max={60} style={{ width: '100%' }} />
                        </Form.Item>
                        <Form.Item label="登录前先发送验证码" name="sendFirst" valuePropName="checked" className="grid-item">
                          <Switch />
                        </Form.Item>
                        <Form.Item label="多账号自动选择" className="grid-item">
                          <Space size={8}>
                            <Switch checked={autoSelect} onChange={setAutoSelect} />
                            {autoSelect ? (
                              <Form.Item name="accountIndex" noStyle>
                                <InputNumber min={0} max={20} placeholder="序号" style={{ width: 84 }} />
                              </Form.Item>
                            ) : (
                              <Text type="secondary" className="tiny">
                                关闭时手动选择
                              </Text>
                            )}
                          </Space>
                        </Form.Item>
                      </div>
                    ),
                  },
                ]}
              />

              {error ? (
                <Alert
                  type="error"
                  showIcon
                  className="alert"
                  message={error.message}
                  description={
                    error.descUrl ? (
                      <a href={error.descUrl} target="_blank" rel="noreferrer" className="desc-link">
                        <LinkOutlined /> 打开验证地址
                      </a>
                    ) : error.code === 'CAPTCHA_REQUIRED' ? (
                      '账号触发风控，需要先完成滑块或二次验证。'
                    ) : error.code === 'RISK_CONTROL' ? (
                      '可依次尝试：确认验证码是通过本页「获取验证码」发送 → 关闭代理或切换网络 → 等待 5～10 分钟 → 在浏览器登录一次豆包建立设备信任后重试。'
                    ) : null
                  }
                  closable
                  onClose={() => setError(null)}
                />
              ) : null}

              <div className="actions">
                <Button
                  type="primary"
                  size="large"
                  htmlType="submit"
                  loading={busy === 'login' || busy === 'select'}
                  icon={<LoginOutlined />}
                  className="primary-btn"
                >
                  登录
                </Button>
                <Button size="large" icon={<ReloadOutlined />} onClick={reset} disabled={Boolean(busy)}>
                  重置
                </Button>
              </div>

              <p className="footnote">
                <SafetyCertificateOutlined /> 账号密码不会离开本机，验证码仅用于本次登录请求
              </p>
            </Form>
            )}
          </section>

          <section className="card log-card">
            <SectionHeader
              icon={<ThunderboltOutlined />}
              title="运行日志"
              desc="实时展示会话初始化、验证码校验与 Cookie 落盘"
              action={
                <Button type="text" size="small" onClick={() => setLogs([])} disabled={!logs.length}>
                  清空
                </Button>
              }
            />
            <div className="log-panel" role="log" aria-live="polite" ref={logRef}>
              {logs.length ? (
                logs.map((item, idx) => (
                  <div className="log-line" key={`${idx}-${item.text}`}>
                    <span className="log-time">{item.time}</span>
                    <span className={`log-text level-${item.level}`}>{item.text}</span>
                  </div>
                ))
              ) : (
                <div className="log-empty">
                  还没有运行记录
                  <br />
                  填写手机号后点击「获取验证码」开始
                </div>
              )}
            </div>
          </section>

          {result ? (
            <section className="card result-card span-2" ref={resultRef}>
              <SectionHeader
                badge
                tone="success"
                icon={<CheckCircleFilled />}
                avatar={
                  result.user && result.user.avatar ? (
                    <img className="result-avatar" src={result.user.avatar} alt="豆包账号头像" />
                  ) : null
                }
                title={(result.user && result.user.name) || result.account?.name || '已登录'}
                desc={`豆包账号${result.user && result.user.userId ? ` · 抖音号 ${result.user.userId}` : ''}${result.status === 'success' && result.sessionKey ? ' · 会话密钥已保存' : ' · Cookie 已保存到本机'}`}
                action={
                  <Tag color="success" className="count-tag">
                    {result.cookieCount ?? result.account?.cookieCount ?? '—'} 个 Cookie
                  </Tag>
                }
              />

              <div className="result-grid">
                <div className="metric">
                  <span className="metric-label">
                    <UserOutlined /> 用户 ID
                  </span>
                  <span className="metric-value">{(result.user && result.user.userId) || result.account?.userId || '—'}</span>
                </div>
                <div className="metric">
                  <span className="metric-label">
                    <MobileOutlined /> 手机号
                  </span>
                  <span className="metric-value">{(result.user && result.user.mobile) || '已绑定'}</span>
                </div>
                <div className="metric">
                  <span className="metric-label">
                    <KeyOutlined /> sec_uid
                  </span>
                  <span className="metric-value mono">{(result.user && result.user.secUid) || '—'}</span>
                </div>
                <div className="metric">
                  <span className="metric-label">
                    <SafetyCertificateOutlined /> 保存位置
                  </span>
                  <span className="metric-value mono small">{result.cookieFile}</span>
                </div>
              </div>

              <div className="result-actions">
                <Button type="primary" icon={<DownloadOutlined />} onClick={downloadCookies}>
                  下载 Cookie JSON
                </Button>
                <Button icon={<CopyOutlined />} onClick={copyCookies}>
                  复制 Cookie
                </Button>
                <a className="ghost-link" href={`/api/cookies/download?file=${encodeURIComponent(result.cookieFileName)}`}>
                  从服务端下载
                </a>
              </div>
            </section>
          ) : null}
              </div>
            </div>
          ) : view === 'records' ? (
            <div className="view-enter" key="view-records">
              <PageHeader
                status="会话归档"
                title="会话记录"
                subtitle="所有登录会话保留记录 · 同一手机号最多 1 个豆包账号 + 29 个飞书账号，超出将拒绝登录"
              />

              <StatsRow
                items={[
                  { value: records?.total ?? 0, label: '会话总数' },
                  { value: records?.phoneCount ?? 0, label: '绑定手机号' },
                  { value: doubaoTotal, label: '豆包账号 · 每号限 1' },
                  { value: feishuTotal, label: '飞书账号 · 每号限 29' },
                ]}
              />

              <section className="card accounts-card span-2">
                <SectionHeader
                  icon={<ClockCircleOutlined />}
                  title="登录会话归档"
                  desc="按手机号 → 平台 → 账号 → 登录方式归类，重复登录同一账号自动合并更新"
                  action={
                    <Button icon={<SyncOutlined />} onClick={loadRecords}>
                      刷新
                    </Button>
                  }
                />

                <Table
                  className="account-table"
                  rowKey="key"
                  size="middle"
                  dataSource={recordRows}
                  locale={{ emptyText: '暂无会话记录，完成一次登录后自动归档' }}
                  pagination={{
                    pageSize: 10,
                    showSizeChanger: true,
                    pageSizeOptions: [10, 20, 50],
                    showTotal: (total, range) => `共 ${total} 条会话 · 当前 ${range[0]}-${range[1]}`,
                  }}
                  columns={[
                    {
                      title: '手机号',
                      key: 'phone',
                      width: 160,
                      render: (_, row) => ({
                        children: (
                          <div className="cell-phone">
                            <span className="cell-name mono">{row.phoneLabel}</span>
                            {row.phone ? (
                              <span className="row-sub">
                                豆包 {recordGroups.find((g) => g.phone === row.phone)?.doubaoCount ?? 0} / 1 ·
                                飞书 {recordGroups.find((g) => g.phone === row.phone)?.feishuCount ?? 0} / 29
                              </span>
                            ) : (
                              <span className="row-sub">历史迁移记录</span>
                            )}
                          </div>
                        ),
                        props: { rowSpan: row.phoneSpan },
                      }),
                    },
                    {
                      title: '平台',
                      dataIndex: 'platform',
                      key: 'platform',
                      width: 90,
                      filters: [
                        { text: '豆包', value: 'doubao' },
                        { text: '飞书', value: 'feishu' },
                      ],
                      onFilter: (value, row) => row.platform === value,
                      render: (_, row) => (
                        <Tag color={row.platform === 'doubao' ? 'blue' : 'purple'}>
                          {row.platform === 'doubao' ? '豆包' : '飞书'}
                        </Tag>
                      ),
                    },
                    {
                      title: '账号',
                      key: 'account',
                      width: 200,
                      render: (_, row) => (
                        <div className="cell-account">
                          {row.avatar ? (
                            <img className="row-avatar-img" src={row.avatar} alt="" />
                          ) : (
                            <span className="row-avatar" aria-hidden="true">
                              {(row.name || '?').slice(0, 1)}
                            </span>
                          )}
                          <div className="cell-meta">
                            <span className="cell-name">{row.name || '未命名账号'}</span>
                            <span className="row-sub mono">UID ···{row.userId ? String(row.userId).slice(-6) : '——'}</span>
                          </div>
                        </div>
                      ),
                    },
                    {
                      title: '登录方式',
                      dataIndex: 'methodLabel',
                      key: 'methodLabel',
                      width: 200,
                      render: (_, row) => <span className="method-label">{row.methodLabel || row.loginMethod}</span>,
                    },
                    {
                      title: '最近登录',
                      dataIndex: 'loggedAt',
                      key: 'loggedAt',
                      width: 170,
                      sorter: (a, b) => String(a.loggedAt || '').localeCompare(String(b.loggedAt || '')),
                      defaultSortOrder: 'descend',
                      render: (_, row) => <span className="row-sub">{fmtTime(row.loggedAt)}</span>,
                    },
                    {
                      title: 'Cookie',
                      dataIndex: 'cookieCount',
                      key: 'cookieCount',
                      width: 90,
                      render: (_, row) => (row.platform === 'doubao' ? `${row.cookieCount ?? '—'} 条` : '—'),
                    },
                  ]}
                />
              </section>
            </div>
          ) : (
            <div className="view-enter" key="view-accounts">
              <PageHeader
                status={kaBusy === 'all' ? '正在保活' : '自动保活'}
                tone={kaBusy === 'all' ? 'busy' : 'idle'}
                title="账号列表"
                subtitle="错峰自动保活（3~5 天/账号）· 飞书令牌同步续签 · 每账号独立浏览器指纹"
              />

              <StatsRow
                items={[
                  { value: accountList.length, label: '账号总数' },
                  { value: accountList.filter((a) => a.sessionValid && !a.invalid).length, label: '会话有效' },
                  {
                    value: accountList.filter(
                      (a) => !a.invalid && a.sessionRemainingDays !== null && a.sessionRemainingDays < 7,
                    ).length,
                    label: '7 天内到期',
                    warn: true,
                  },
                  { value: accountList.filter((a) => a.accountType === 'lark').length, label: '飞书号' },
                  { value: accountList.filter((a) => a.accountType === 'doubao').length, label: '豆包号' },
                ]}
              />

              <section className="card accounts-card span-2">
                <SectionHeader
                  icon={<TeamOutlined />}
                  title="账号管理"
                  desc="服务端每 30 分钟巡检一次，到期自动错峰续签"
                  action={
                    <Button
                      type="primary"
                      icon={<SyncOutlined />}
                      loading={kaBusy === 'all'}
                      onClick={onKeepaliveAll}
                      disabled={!accountList.length}
                    >
                      全部保活
                    </Button>
                  }
                />

                <Table
                  className="account-table"
                  rowKey="id"
                  size="middle"
                  dataSource={accountList}
                  locale={{ emptyText: '暂无账号，完成一次登录后会自动加入列表' }}
                  pagination={{
                    pageSize: 8,
                    showSizeChanger: true,
                    pageSizeOptions: [8, 16, 32],
                    showQuickJumper: true,
                    showTotal: (total, range) => `共 ${total} 个账号 · 当前 ${range[0]}-${range[1]}`,
                  }}
                  columns={[
                    {
                      title: '账号',
                      key: 'name',
                      width: 200,
                      render: (_, acc) => (
                        <div className="cell-account">
                          <span className="row-avatar" aria-hidden="true">
                            {(acc.name || '?').slice(0, 1)}
                          </span>
                          <div className="cell-meta">
                            <span className="cell-name">
                              {acc.name}
                              {acc.invalid ? <Tag color="error" className="row-invalid">已失效</Tag> : null}
                            </span>
                            <span className="row-sub mono">
                              UID ···{acc.userIdTail || '——'} · sid ···{acc.sessionIdTail || '——'}
                              {acc.mobile ? ` · ${acc.mobile}` : ''}
                            </span>
                          </div>
                        </div>
                      ),
                    },
                    {
                      title: '类型',
                      key: 'accountType',
                      width: 100,
                      filters: [
                        { text: '飞书号', value: 'lark' },
                        { text: '豆包号', value: 'doubao' },
                      ],
                      onFilter: (value, acc) => acc.accountType === value,
                      render: (_, acc) => (
                        <Tag color={acc.accountType === 'lark' ? 'geekblue' : 'cyan'}>
                          {acc.accountType === 'lark' ? '飞书号' : '豆包号'}
                        </Tag>
                      ),
                    },
                    {
                      title: '会话到期',
                      key: 'sessionExpiresAt',
                      width: 190,
                      sorter: (a, b) =>
                        (a.sessionExpiresAt ? Date.parse(a.sessionExpiresAt) : 0) -
                        (b.sessionExpiresAt ? Date.parse(b.sessionExpiresAt) : 0),
                      render: (_, acc) => (
                        <div className="cell-expiry">
                          <span className="mono small">
                            {acc.sessionExpiresAt ? new Date(acc.sessionExpiresAt).toLocaleString('zh-CN') : '未知'}
                          </span>
                          <Tag
                            color={
                              acc.invalid
                                ? 'error'
                                : acc.sessionRemainingDays !== null && acc.sessionRemainingDays < 7
                                  ? 'warning'
                                  : acc.sessionValid
                                    ? 'success'
                                    : 'default'
                            }
                          >
                            {acc.sessionRemainingDays !== null
                              ? `剩 ${acc.sessionRemainingDays} 天`
                              : acc.invalid
                                ? '失效'
                                : '未知'}
                          </Tag>
                        </div>
                      ),
                    },
                    {
                      title: '飞书令牌',
                      key: 'lark',
                      width: 190,
                      render: (_, acc) =>
                        acc.lark && acc.lark.has ? (
                          <div className="cell-expiry">
                            <span className="mono small">
                              {new Date(acc.lark.expiresAt).toLocaleString('zh-CN')}
                            </span>
                            <Tag color={acc.lark.remainingDays < 2 ? 'warning' : 'geekblue'}>
                              剩 {acc.lark.remainingDays} 天
                            </Tag>
                          </div>
                        ) : (
                          <Tag>未签发</Tag>
                        ),
                    },
                    {
                      title: '保活',
                      key: 'keepalive',
                      width: 190,
                      render: (_, acc) => (
                        <div className="cell-expiry">
                          <span className="row-sub">
                            上次 {acc.lastKeepAliveAt ? new Date(acc.lastKeepAliveAt).toLocaleString('zh-CN') : '—'}
                          </span>
                          <span className="row-sub">
                            下次 {acc.nextCheckAt ? new Date(acc.nextCheckAt).toLocaleString('zh-CN') : '—'}
                          </span>
                        </div>
                      ),
                    },
                    {
                      title: 'Cookie',
                      key: 'cookieCount',
                      width: 80,
                      align: 'center',
                      sorter: (a, b) => a.cookieCount - b.cookieCount,
                      render: (_, acc) => <span className="mono small">{acc.cookieCount}</span>,
                    },
                    {
                      title: '操作',
                      key: 'actions',
                      width: 130,
                      render: (_, acc) => (
                        <div className="row-actions">
                          <Button
                            size="small"
                            icon={<SyncOutlined />}
                            loading={kaBusy === acc.id}
                            onClick={() => onKeepalive(acc.id)}
                          >
                            保活
                          </Button>
                          <Popconfirm
                            title="移除账号"
                            description="只从列表移除，不删除 Cookie 文件"
                            okText="移除"
                            cancelText="取消"
                            onConfirm={() => onDeleteAccount(acc.id)}
                          >
                            <Button size="small" danger icon={<DeleteOutlined />} aria-label="移除账号" />
                          </Popconfirm>
                        </div>
                      ),
                    },
                  ]}
                />
              </section>

              {session && session.exists ? (
                <section className="card session-card span-2">
                  <SectionHeader
                    badge
                    tone={session.loggedIn ? 'ok' : 'bad'}
                    icon={<SafetyCertificateOutlined />}
                    title="全局登录态保活"
                    desc={
                      session.loggedIn
                        ? session.needsRefresh
                          ? '会话即将过期，建议立即续期'
                          : '参考豆包客户端的滑动续期机制，临近过期自动轮换 sessionid'
                        : session.message || '登录态已失效，请重新登录'
                    }
                    action={
                      <Tag
                        color={session.loggedIn ? (session.needsRefresh ? 'warning' : 'success') : 'error'}
                        className="count-tag"
                      >
                        {session.loggedIn
                          ? session.needsRefresh
                            ? '即将过期'
                            : `剩余 ${session.remainingDays ?? '?'} 天`
                          : '已失效'}
                      </Tag>
                    }
                  />

                  <div className="result-grid">
                    <div className="metric">
                      <span className="metric-label">
                        <ClockCircleOutlined /> 到期时间
                      </span>
                      <span className="metric-value mono small">
                        {session.expiresAt ? new Date(session.expiresAt).toLocaleString('zh-CN') : '未知'}
                      </span>
                    </div>
                    <div className="metric">
                      <span className="metric-label">
                        <KeyOutlined /> sessionid 尾号
                      </span>
                      <span className="metric-value mono small">{session.sessionIdTail || '—'}</span>
                    </div>
                    <div className="metric">
                      <span className="metric-label">
                        <UserOutlined /> 有效期
                      </span>
                      <span className="metric-value">{session.ttlDays ? `${session.ttlDays} 天` : '—'}</span>
                    </div>
                    <div className="metric">
                      <span className="metric-label">
                        <SafetyCertificateOutlined /> Cookie 数量
                      </span>
                      <span className="metric-value">{session.cookieCount ?? '—'}</span>
                    </div>
                  </div>

                  <div className="result-actions">
                    <Button
                      type="primary"
                      icon={<SyncOutlined />}
                      loading={busy === 'session'}
                      disabled={!session.loggedIn}
                      onClick={onRefreshSession}
                    >
                      立即续期
                    </Button>
                    <Text type="secondary" className="tiny">
                      服务端每 6 小时巡检一次，剩余不足 7 天自动续期
                    </Text>
                  </div>
                </section>
              ) : null}
            </div>
          )}

          <footer className="footer">
            Node.js + Express + React + Ant Design · 签名算法与抓包逐字节一致
          </footer>
        </main>
      </Content>

      <Modal
        open={copyOpen}
        title="复制 Cookie JSON"
        width={520}
        centered
        footer={[
          <Button key="ok" type="primary" onClick={() => setCopyOpen(false)}>
            关闭
          </Button>,
        ]}
        onCancel={() => setCopyOpen(false)}
      >
        <p className="copy-hint">剪贴板权限被浏览器拦截，已自动全选下方内容，请按 Ctrl+C（macOS 为 ⌘C）复制。</p>
        <textarea
          ref={copyAreaRef}
          className="copy-area"
          readOnly
          value={result ? JSON.stringify(result.cookies, null, 2) : ''}
          rows={12}
          onFocus={(e) => e.target.select()}
        />
      </Modal>

      <Modal
        open={Boolean(accounts)}
        footer={null}
        closable={false}
        centered
        maskClosable={false}
        className="sheet-modal"
        title={null}
        width={440}
        onCancel={cancelSelect}
      >
        <div className="sheet-grabber" aria-hidden="true" />
        <h3 className="sheet-title">选择要登录的账号</h3>
        <p className="sheet-desc">该手机号绑定了 {accounts ? accounts.length : 0} 个账号</p>
        <div className="account-list">
          {accounts
            ? accounts.map((item) => (
                <button
                  type="button"
                  key={item.secUid || item.index}
                  className="account-item"
                  disabled={busy === 'select'}
                  onClick={() => onChooseAccount(item.index)}
                >
                  <span className="account-avatar">
                    {item.avatar ? <img src={item.avatar} alt="" /> : (item.name || '?').slice(0, 1)}
                  </span>
                  <span className="account-meta">
                    <span className="account-name">{item.name}</span>
                    <span className="account-type">{item.type}账号</span>
                  </span>
                  <span className="account-index">#{item.index}</span>
                </button>
              ))
            : null}
        </div>
        <Button block size="large" onClick={cancelSelect} className="sheet-cancel">
          取消
        </Button>
      </Modal>
    </Layout>
  );
}
