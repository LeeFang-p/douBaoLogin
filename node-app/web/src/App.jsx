import React, { useEffect, useRef, useState } from 'react';
import VideoTasksView from './VideoTasks.jsx';
import ClusterSettings from './ClusterSettings.jsx';
import LoginPage from './LoginPage.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import AccountsPage from './pages/AccountsPage.jsx';
import SubscriptionsPage from './pages/SubscriptionsPage.jsx';
import NurturePage from './pages/NurturePage.jsx';
import ApiDocsPage from './pages/ApiDocsPage.jsx';
import ClusterCommandsPage from './pages/ClusterCommandsPage.jsx';
import { StatsRow, SectionHeader, MetricGrid, EmptyHint } from './ui.jsx';
import {
  Alert,
  App as AntApp,
  Button,
  Checkbox,
  Collapse,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Layout,
  List,
  Menu,
  Modal,
  Pagination,
  Popconfirm,
  Progress,
  Segmented,
  Select,
  Space,
  Steps,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  ClusterOutlined,
  CopyOutlined,
  CrownOutlined,
  DashboardOutlined,
  DeleteOutlined,
  DownloadOutlined,
  HeartOutlined,
  KeyOutlined,
  LinkOutlined,
  LoginOutlined,
  MobileOutlined,
  ApiOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PauseCircleFilled,
  CloseCircleFilled,
  QrcodeOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  SyncOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  DatabaseOutlined,
  DownOutlined,
  ImportOutlined,
  UserOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';

const { Title, Text, Paragraph } = Typography;
const { Sider, Content } = Layout;

async function callApi(path, payload, method = 'POST') {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(payload || {}),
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
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('qora-auth-expired'));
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

/** 登录方式展示名脱敏：界面不展示第三方平台字样，只保留豆包侧语义。 */
const METHOD_TEXT = {
  doubao_sms: '验证码登录',
  doubao_qr: '扫码登录',
  feishu_auto_doubao: '授权登录',
  feishu_qr: '授权登录',
  feishu_sms: '验证码登录',
  feishu_register: '注册导入',
  unknown: '历史数据',
};
function methodText(method) {
  return METHOD_TEXT[method] || '历史数据';
}

/** 顶部纯色导航栏：视图标题映射 */
const VIEW_TITLE = {
  dashboard: '总览看板',
  'video-tasks': '视频任务',
  accounts: '账号台账',
  subscriptions: '会员与特惠',
  nurture: '养号与风控',
  login: '账号入池',
  batch: '批量接码',
  'cluster-nodes': '节点管理',
  'cluster-commands': '跨机指令',
  'settings-cluster': '集群与调度',
  settings: '视频管线',
  proxy: '代理设置',
  'api-docs': 'API 对接',
};

/* ---------------- 批量接码：阶段定义与子组件 ---------------- */

const BATCH_STAGES = [
  ['doubao_send_code', '发码'],
  ['doubao_recv_code', '接码'],
  ['doubao_verify', '校验'],
  ['doubao_saved', '验真入池'],
  ['done', '完成'],
];

const FEISHU_BATCH_STAGES = [
  ['send_code', '发码'],
  ['recv_code', '接码'],
  ['verify', '校验'],
  ['select', '选号'],
  ['register', '注册补齐'],
  ['feishu_saved', '飞书入库'],
  ['qr', '二维码'],
  ['scan', '自动扫码'],
  ['db_save', '豆包入库'],
];

const BATCH_PLACEHOLDER = `接码链接与号码逐行粘贴，支持逗号或空格分隔，例如：

COM43,13026360356
COM44,13071297265
http://sms.newszfang.vip:3000/53Tpe6WyXkRXiz4Wp3cUmB

· 一条链接可对应多个号码；自动核验是否「首次新号」
· 若检测到早于本次发码注册的旧号 / 多账号历史号，将自动标红留证供联系售后`;

/** 环形进度：antd Progress 圆环，居中百分比 + 副标题。 */
function ProgressRing({ percent, size = 92, stroke = 9, tone }) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent || 0)));
  return (
    <Progress
      type="circle"
      className="batch-ring"
      percent={clamped}
      size={size}
      strokeWidth={stroke}
      strokeColor={tone || undefined}
      format={(p) => (
        <span className="batch-ring-format">
          <b className="mono">{p}%</b>
          <i>导入进度</i>
        </span>
      )}
    />
  );
}

/** 单任务行：COM/号码 + 纯豆包/飞书阶段流水 + 1/1 产出 + 首次验真与售后日志。 */
function TaskCard({ task, selected, onSelect, onDelete, onlyDoubao = true }) {
  const stages = onlyDoubao ? BATCH_STAGES : FEISHU_BATCH_STAGES;
  const effectiveStage = task.status === 'success' ? 'done' : task.stage;
  const stageIndex = stages.findIndex(([key]) => key === effectiveStage);
  const statusMeta = {
    pending: { icon: <ClockCircleOutlined />, cls: 'pending', text: '排队中' },
    running: { icon: <SyncOutlined spin />, cls: 'running', text: '执行中' },
    retrying: { icon: <SyncOutlined spin />, cls: 'pending', text: '等待重试' },
    non_fresh: { icon: <CloseCircleFilled />, cls: 'warn', text: '非新号(售后)' },
    success: { icon: <CheckCircleFilled />, cls: 'success', text: '成功' },
    failed: { icon: <CloseCircleFilled />, cls: 'failed', text: '失败' },
    stopped: { icon: <PauseCircleFilled />, cls: 'stopped', text: '已停止' },
  }[task.status] || { icon: <ClockCircleOutlined />, cls: 'pending', text: task.status };
  const deletable = !['running', 'pending', 'queued', 'retrying'].includes(task.status);
  const nfReport = task.extra?.nonFreshReport;
  const freshReport = task.extra?.freshReport;

  const fmtTime = (ts) => (ts ? new Date(ts).toTimeString().slice(0, 8) : '—');
  const fmtElapsed = (ms) => {
    if (!ms) return '—';
    const s = Math.round(ms / 1000);
    return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
  };
  const stageTime = (key) => {
    const ts = task.stageTimes?.[key];
    return ts ? new Date(ts).toTimeString().slice(0, 8) : '';
  };

  return (
    <div className={`batch-task is-${task.status} view-enter`} key={task.id}>
      <div className="batch-task-head">
        {onDelete ? (
          <Checkbox
            className="batch-task-check"
            checked={selected}
            disabled={!deletable}
            onChange={(e) => onSelect?.(task.id, e.target.checked)}
          />
        ) : null}
        <span className={`batch-task-icon ${statusMeta.cls}`}>{statusMeta.icon}</span>
        <div className="batch-task-id">
          <span className="batch-task-com mono">{task.com || '——'}</span>
          <span className="batch-task-phone mono">{task.phone}</span>
          {task.retries ? <Tag className="batch-retry-tag">重试 {task.retries}/3</Tag> : null}
        </div>
        <div className="batch-task-msg" title={task.message}>{task.message || statusMeta.text}</div>
        <div className="batch-task-timing mono">
          <span title={`创建 ${fmtTime(task.createdAt)}`}>开始 {fmtTime(task.startedAt)}</span>
          <span>用时 {fmtElapsed(task.elapsed)}</span>
          {onDelete && deletable ? (
            <Popconfirm title="删除该任务记录？" okText="删除" cancelText="取消" onConfirm={() => onDelete(task.id)}>
              <Button className="batch-task-del" type="text" size="small" icon={<DeleteOutlined />} />
            </Popconfirm>
          ) : null}
        </div>
      </div>
      <Steps
        className="batch-steps"
        size="small"
        current={stageIndex < 0 ? 0 : stageIndex}
        status={task.status === 'success' ? 'finish' : (task.status === 'failed' || task.status === 'non_fresh') ? 'error' : 'process'}
        items={stages.map(([key, label]) => ({
          title: (
            <Tooltip title={stageTime(key) ? `${label} @ ${stageTime(key)}` : `${label}（未到）`}>
              <span className="batch-step-label">{label}</span>
            </Tooltip>
          ),
          description: stageTime(key) || undefined,
        }))}
      />
      <div className="batch-bars">
        {!onlyDoubao && (
          <div className="batch-bar-row">
            <span className="batch-bar-label">飞书 {task.feishuSaved || 0}/{task.feishuTarget || 29}{task.feishuName ? ` · ${task.feishuName}` : ''}</span>
            <Progress
              size={['100%', 5]}
              showInfo={false}
              strokeColor="#7177ea"
              percent={Math.min(100, Math.round(((task.feishuSaved || 0) / (task.feishuTarget || 29)) * 100)) || 0}
            />
          </div>
        )}
        <div className="batch-bar-row">
          <span className="batch-bar-label">
            豆包 {task.doubaoSaved || 0}/{onlyDoubao ? 1 : (task.doubaoTarget || 1)}{task.doubaoName ? ` · ${task.doubaoName}` : ''}
          </span>
          <Progress
            size={['100%', 5]}
            showInfo={false}
            strokeColor={task.status === 'non_fresh' ? '#faad14' : '#555dce'}
            percent={onlyDoubao
              ? (task.status === 'success' || (task.doubaoSaved || 0) >= 1 ? 100 : 0)
              : (Math.min(100, Math.round(((task.doubaoSaved || 0) / (task.doubaoTarget || 1)) * 100)) || 0)}
          />
        </div>
      </div>
      <div className="batch-task-outputs">
        <span>CK：{task.cookieFile ? `${task.cookieFile} · ${task.cookieCount} 条` : '—'}</span>
        {freshReport?.createdAtText ? (
          <Tag color="success" style={{ margin: 0 }}>全新首注 {freshReport.createdAtText}</Tag>
        ) : null}
        {nfReport ? (
          <Tag color="error" style={{ margin: 0 }}>⚠️ 售后证据：{nfReport.createdAtText || '历史号'} · {nfReport.reason}</Tag>
        ) : null}
        {task.smsUrl ? <span className="mono batch-task-sms" title={task.smsUrl}>接码 {task.smsUrl.replace(/^https?:\/\//, '').slice(0, 34)}</span> : null}
      </div>
      {task.logs?.length ? (
        <details className="batch-task-log">
          <summary>执行日志（{task.logs.length}）</summary>
          <div className="batch-log-body">
            {task.logs.slice(-14).map((line, idx) => (
              <div className="log-line" key={`${idx}-${line}`}>{line}</div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function MainWorkspace({ authUser, onLogout }) {
  const { message } = AntApp.useApp();
  const [pwdOpen, setPwdOpen] = useState(false);
  const [pwdBusy, setPwdBusy] = useState(false);
  const [pwdForm] = Form.useForm();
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
  // ---- IP 代理设置（易代理等） ----
  const [proxyForm] = Form.useForm();
  const [proxyConfig, setProxyConfig] = useState(null);
  const [proxyBusy, setProxyBusy] = useState('');
  const [proxyTest, setProxyTest] = useState(null);
  // ---- 系统设置（视频管线参数） ----
  const [sysForm] = Form.useForm();
  const [sysBusy, setSysBusy] = useState('');
  const [sysDefaults, setSysDefaults] = useState(null);
  const [feishuAccounts, setFeishuAccounts] = useState([]);
  const [bindings, setBindings] = useState([]);
  // 服务端 SQL 统计（全量计数）：列表可能被 LIMIT 截断、内存 store 也可能落后于 DB，
  // 顶部数字一律以这里为准，避免「列表长度当成总数」导致的口径不一致。
  const [acctStats, setAcctStats] = useState(null);
  // 统一台账：飞书号与豆包号在同一张表里，不再按平台切 tab
  const [bindBusy, setBindBusy] = useState('');
  const [kaBusy, setKaBusy] = useState('');
  const [wmBusy, setWmBusy] = useState(''); // 去水印设置：'' | 账号id | 'all' | 'check'
  const [ckScanBusy, setCkScanBusy] = useState(''); // CK 代扫：'' | 账号id
  const [fbBatch, setFbBatch] = useState(null); // 飞书批量授权豆包进度
  const fbTimerRef = useRef(null);
  const [view, setView] = useState(() => {
    // 支持 #video-tasks 之类的深链，刷新后停留在当前视图
    const hash = window.location.hash.replace('#', '');
    // 旧书签 #records 已并入账号台账，直接落到 accounts
    if (hash === 'records') return 'accounts';
    return [
      'dashboard', 'video-tasks', 'accounts', 'subscriptions', 'nurture',
      'login', 'batch', 'cluster-nodes', 'cluster-commands',
      'settings-cluster', 'settings', 'proxy',
    ].includes(hash) ? hash : 'dashboard';
  });

  useEffect(() => {
    window.history.replaceState(null, '', `#${view}`);
  }, [view]);
  const [loginMode, setLoginMode] = useState('sms');
  const [autoQr, setAutoQr] = useState(false); // 飞书登录成功后自动授权豆包的展示面板
  const [qr, setQr] = useState(null); // { image, expireAt, status, message, user }
  const [records, setRecords] = useState(null); // 登录会话记录（按手机号归类）
  const [feishuSessionId, setFeishuSessionId] = useState('');
  const [accountSource, setAccountSource] = useState('doubao');
  const [feishuSmsForm] = Form.useForm();
  const [feishuAutoCode, setFeishuAutoCode] = useState(false); // 飞书自动接码开关
  const [feishuSentAt, setFeishuSentAt] = useState(0); // 飞书发码时间戳
  const [feishuWebForm] = Form.useForm(); // 飞书网页注册（ug_register）
  const [feishuWebSessionId, setFeishuWebSessionId] = useState('');
  const [feishuWebResult, setFeishuWebResult] = useState(null); // { userId, session, cookies }
  const [feishuWebAutoCode, setFeishuWebAutoCode] = useState(true); // Web 注册默认自动接码
  const [feishuWebSentAt, setFeishuWebSentAt] = useState(0);
  const [doubaoAutoCode, setDoubaoAutoCode] = useState(false); // 豆包自动接码开关
  const [doubaoSentAt, setDoubaoSentAt] = useState(0); // 豆包发码时间戳
  const [collapsed, setCollapsed] = useState(false);
  // ---- 批量接码 ----
  const [batchRaw, setBatchRaw] = useState('');
  const [batchStatus, setBatchStatus] = useState(null); // { running, total, done, failed, pending, tasks, concurrency }
  const [batchBusy, setBatchBusy] = useState(false);
  // 清单实时摘要：手机号 / 接码链接 / 目标飞书号（每号 29）
  const batchSummary = (() => {
    const lines = batchRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const links = lines.filter((l) => /^https?:\/\//i.test(l)).length;
    const phones = new Set(lines.flatMap((l) => l.match(/1[3-9]\d{9}/g) || [])).size;
    return { phones, links, target: phones * 29 };
  })();
  // ---- MainForm 同款：登录注册 + 账号管理/保活 ----
  const [mfPhone, setMfPhone] = useState('');
  const [mfCode, setMfCode] = useState('');
  const [mfStatus, setMfStatus] = useState('就绪');
  const [mfBusy, setMfBusy] = useState('');
  const [mfCountdown, setMfCountdown] = useState(0);
  const [mfSessionId, setMfSessionId] = useState('');
  const [overview, setOverview] = useState(null); // { counters, doubao, feishu }
  const [kaAllBusy, setKaAllBusy] = useState(false);
  const importInputRef = useRef(null);
  const [dirImp, setDirImp] = useState(null); // 目录批量 CK 导入进度
  const [dirImpBusy, setDirImpBusy] = useState(false);
  const dirImpNotifiedRef = useRef(''); // 已提示过的导入批次，防止轮询反复弹完成提示
  const dirImpStartedHereRef = useRef(false); // 仅对当前页面启动的导入弹完成提示（刷新后不回放历史结果）
  const [dirImpDir, setDirImpDir] = useState(''); // 自定义目录（留空用默认 runtime/cookies）
  const [ckImportOpen, setCkImportOpen] = useState(false); // 低频工具：CK 导入弹窗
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

  // 后端偶尔会把接口原始响应塞进日志（含 session_key / access_token 等），
  // 前端统一做长度截断与敏感值打码，避免运行日志泄露凭据、刷屏。
  const sanitizeLogText = (raw) => {
    let s = String(raw ?? '');
    s = s.replace(/"(session_key|access_token|token|cookie|password|secret|phone|mobile|email|passport|user_id|sec_uid)"\s*:\s*"[^"]*"/gi,
      (_, k) => `"${k}":"***"`);
    if (s.length > 260) s = `${s.slice(0, 260)}…（已截断）`;
    return s;
  };

  const pushLogs = (lines) => {
    if (!Array.isArray(lines) || !lines.length) return;
    const cleaned = lines.map(sanitizeLogText);
    setLogs((prev) => [...prev, ...cleaned.map((text) => ({ text, time: stamp(), level: levelOf(text) }))]);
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
    loadAccountMeta();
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

  useEffect(() => {
    if (view === 'proxy') loadProxy();
    if (view === 'settings') loadVideoSettings();
  }, [view]);

  // ---------------- IP 代理设置 ----------------

  const loadProxy = async () => {
    try {
      const res = await fetch('/api/proxy-settings');
      const data = await res.json();
      if (data.ok) {
        setProxyConfig(data.config);
        proxyForm.setFieldsValue({
          enabled: Boolean(data.config.enabled),
          mode: data.config.mode || 'fixed',
          fixedProxy: data.config.fixedProxy || '',
          apiUrl: data.config.apiUrl || '',
          refreshSec: data.config.refreshSec || 60,
          extractCount: data.config.extractCount || 8,
        });
      }
    } catch {
      /* 服务未启动时静默 */
    }
  };

  const saveProxy = async (values) => {
    setProxyBusy('save');
    try {
      const data = await callApi('/api/proxy-settings', values);
      if (!data.ok) throw new Error(data.error || '保存失败');
      setProxyConfig(data.config);
      message.success('代理设置已保存');
    } catch (err) {
      message.error(err.message || '保存失败');
    } finally {
      setProxyBusy('');
    }
  };

  const testProxy = async () => {
    setProxyBusy('test');
    setProxyTest(null);
    try {
      const data = await callApi('/api/proxy-test', {});
      setProxyTest(data);
      if (data.ok && data.exitIp) {
        message.success(`代理可用，出口 IP：${data.exitIp}（${data.latencyMs}ms）`);
      } else {
        message.warning(data.error || '代理不可用');
      }
    } catch (err) {
      setProxyTest({ ok: false, error: err.message || '测试失败' });
    } finally {
      setProxyBusy('');
    }
  };

  // ---------------- 系统设置（视频管线参数） ----------------

  const loadVideoSettings = async () => {
    try {
      const res = await fetch('/api/video-settings');
      const data = await res.json();
      if (!data.ok) return;
      setSysDefaults(data.defaults || null);
      sysForm.setFieldsValue(data.settings || {});
    } catch {
      /* 服务未启动时静默 */
    }
  };

  const saveVideoSettings = async (values) => {
    setSysBusy('save');
    try {
      const data = await callApi('/api/video-settings', values);
      sysForm.setFieldsValue(data.settings || {});
      message.success('系统设置已保存，下一次调度立即生效');
    } catch (err) {
      message.error(err.message || '保存失败');
    } finally {
      setSysBusy('');
    }
  };

  const loadAccounts = async () => {
    try {
      const res = await fetch('/api/accounts');
      const data = await res.json();
      if (data.ok) setAccountList(data.accounts || []);
    } catch {
      /* 服务未启动时静默 */
    }
  };

  // 飞书号清单 + 飞书→豆包绑定关系
  // 服务刚启动时飞书号库还在从远程 PG 拉（2000+ 行），接口会先返回空数组 + 真实总数；
  // 这里遇到「有总数但列表空」就短暂重试，避免页面把「加载中」显示成「没有飞书号」。
  const loadAccountMeta = async (attempt = 0) => {
    try {
      const [fa, bi] = await Promise.all([
        fetch('/api/feishu/accounts'),
        fetch('/api/accounts/bindings'),
      ]);
      const [faData, biData] = await Promise.all([fa.json(), bi.json()]);
      if (faData.ok) {
        const list = faData.accounts || [];
        setFeishuAccounts(list);
        if (faData.stats) setAcctStats(faData.stats);
        if (!list.length && (faData.total || 0) > 0 && attempt < 8) {
          setTimeout(() => loadAccountMeta(attempt + 1), 2500);
        }
      }
      if (biData.ok) setBindings(biData.bindings || []);
    } catch {
      /* 服务未启动时静默 */
    }
  };

  // 未绑定飞书号：一键完成豆包授权并自动建立绑定
  const bindDoubao = async (f) => {
    setBindBusy(f.userId);
    try {
      const data = await callApi('/api/qr/auto-scan', {
        sessionKey: f.suiteSessionKey,
        phone: '',
        skipLimit: true,
        profileKey: String(f.userId || ''),
        cookieFile: `doubao_bind_${String(f.userId || '').slice(-8)}.json`,
      });
      if (!data.ok) throw new Error(data.error || '飞书授权豆包失败');
      message.success(`已绑定豆包：${data.user?.name || data.user?.userId}`);
      await Promise.all([loadAccounts(), loadAccountMeta()]);
    } catch (err) {
      message.error(err.message || '一键登录豆包失败');
    } finally {
      setBindBusy('');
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
    // 账号台账要展示登录方式/最近登录，进账号页时一并拉登录流水
    if (view === 'accounts' || view === 'records') loadRecords();
  }, [view]);

  // ---- 批量接码：全局轮询（批量页 / 批量进行中 1.5s，其余 6s） ----
  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      try {
        const res = await fetch('/api/batch/status');
        const data = await res.json();
        if (!stopped && data.ok) setBatchStatus(data);
      } catch {
        /* 服务未启动时静默 */
      }
    };
    tick();
    const timer = setInterval(tick, view === 'batch' || batchStatus?.running ? 1500 : 6000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [view, batchStatus?.running]);

  // ---- 目录批量 CK 导入：进行中 1.5s 轮询进度 ----
  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      try {
        const res = await fetch('/api/db/import-dir/progress');
        const data = await res.json();
        if (stopped) return;
        setDirImp(data);
        if (data && !data.running) {
          setDirImpBusy(false);
          const batchKey = `${data.startedAt || 0}:${data.finishedAt || 0}`;
          if (
            data.finishedAt &&
            data.startedAt &&
            data.finishedAt >= data.startedAt &&
            dirImpNotifiedRef.current !== batchKey &&
            dirImpStartedHereRef.current
          ) {
            dirImpNotifiedRef.current = batchKey;
            dirImpStartedHereRef.current = false;
            message.success(
              `CK 导入完成：新增 ${data.valid || 0}，合并 ${data.dup || 0}，失效 ${data.invalid || 0}，跳过 ${data.noSession || 0}`,
            );
            loadOverview();
          }
        }
      } catch {
        /* 服务未启动时静默 */
      }
    };
    tick();
    // 空闲时只做一次状态同步；运行中才快速轮询，避免历史完成记录被反复弹提示。
    const timer = dirImpBusy ? setInterval(tick, 1500) : null;
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [dirImpBusy]);

  const batchStart = async () => {
    setBatchBusy(true);
    try {
      const data = await callApi('/api/batch/start', { raw: batchRaw });
      message.success(`批量导入已启动：${data.started} 个任务`);
    } catch (err) {
      message.error(err.message);
    } finally {
      setBatchBusy(false);
    }
  };

  const batchStop = async () => {
    try {
      await callApi('/api/batch/stop', {});
      message.info('已停止批量导入');
    } catch (err) {
      message.error(err.message);
    }
  };

  /** 运行中/空闲时动态调整并发路数（1~30）。 */
  const batchSetConcurrency = async (value) => {
    try {
      const data = await callApi('/api/batch/concurrency', { value });
      message.success(`并发已设为 ${data.concurrency} 路`);
    } catch (err) {
      message.error(err.message);
    }
  };

  // ---- 批量流程开关：原生豆包新号 / 非新号拦截 / 风控切代理 / 全程代理（4号一IP） ----
  const [flowSettings, setFlowSettings] = useState({
    doubaoFirst: true,
    registerDoubao: true,
    registerFeishu: false,
    rejectNonFresh: true,
    registerProxyOnRisk: true,
    registerUseProxy: false,
  });
  useEffect(() => {
    callApi('/api/batch/flow-settings', null, 'GET')
      .then((d) => setFlowSettings({
        doubaoFirst: d.doubaoFirst !== false,
        registerDoubao: d.registerDoubao !== false,
        registerFeishu: !!d.registerFeishu,
        rejectNonFresh: d.rejectNonFresh !== false,
        registerProxyOnRisk: d.registerProxyOnRisk !== false,
        registerUseProxy: !!d.registerUseProxy,
      }))
      .catch(() => {});
  }, []);
  const updateFlowSetting = async (key, value) => {
    const next = { ...flowSettings, [key]: value };
    if (key === 'doubaoFirst' && value) next.registerDoubao = true;
    if (!next.registerDoubao && !next.registerFeishu) next.registerDoubao = true;
    setFlowSettings(next);
    try {
      const data = await callApi('/api/batch/flow-settings', next);
      setFlowSettings({
        doubaoFirst: !!data.doubaoFirst,
        registerDoubao: !!data.registerDoubao,
        registerFeishu: !!data.registerFeishu,
        rejectNonFresh: data.rejectNonFresh !== false,
        registerProxyOnRisk: data.registerProxyOnRisk !== false,
        registerUseProxy: !!data.registerUseProxy,
      });
      message.success('流程开关已保存');
    } catch (err) {
      message.error(err.message);
    }
  };

  /** 一键清空任务列表（已完成/失败/停止的任务）。 */
  const batchClearTasks = async () => {
    try {
      await callApi('/api/batch/clear', {});
      message.success('任务列表已清空');
    } catch (err) {
      message.error(err.message);
    }
  };

  // ---- 任务勾选与批量删除 ----
  const [selectedTaskIds, setSelectedTaskIds] = useState([]);
  const toggleTaskSelect = (id, checked) => {
    setSelectedTaskIds((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((n) => n !== id)));
  };
  // 轮询刷新后剔除已不存在的 id，避免"幽灵勾选"
  useEffect(() => {
    const alive = new Set((batchStatus?.tasks || []).map((t) => t.id));
    setSelectedTaskIds((prev) => prev.filter((id) => alive.has(id)));
  }, [batchStatus?.tasks]);
  /** 删除任务（单个 id 或 id 数组）。 */
  const batchDeleteTasks = async (ids) => {
    try {
      const list = Array.isArray(ids) ? ids : [ids];
      const res = await callApi('/api/batch/delete', { ids: list });
      setSelectedTaskIds((prev) => prev.filter((id) => !list.includes(id)));
      message.success(res?.removed ? `已删除 ${res.removed} 个任务记录` : '已删除');
    } catch (err) {
      message.error(err.message);
    }
  };

  // ---- MainForm 同款逻辑 ----

  useEffect(() => {
    if (!mfCountdown) return undefined;
    const timer = setTimeout(() => setMfCountdown((n) => n - 1), 1000);
    return () => clearTimeout(timer);
  }, [mfCountdown]);

  // 账号总览：批量页 8 秒轮询，其余视图静止
  useEffect(() => {
    if (view !== 'batch') return undefined;
    loadOverview();
    const timer = setInterval(loadOverview, 8000);
    return () => clearInterval(timer);
  }, [view]);

  const loadOverview = async () => {
    try {
      const res = await fetch('/api/db/overview');
      const data = await res.json();
      if (data.ok) setOverview(data);
    } catch {
      /* 服务未启动时静默 */
    }
  };

  /** 发送验证码（MainForm「发送验证码」按钮）。 */
  const mfSendCode = async () => {
    if (!/^1[3-9]\d{9}$/.test(mfPhone)) { message.error('请输入正确的手机号'); return; }
    setMfBusy('send'); setMfStatus('请求中...');
    try {
      const data = await callApi('/api/feishu/send-code', { phone: mfPhone });
      setMfSessionId(data.sessionId);
      setMfCountdown(60);
      setMfStatus(`验证码已发送至 ${mfPhone}，10 分钟内有效`);
      pushLogs(data.logs);
      message.success('验证码已发送');
    } catch (err) {
      setMfStatus(`错误: ${err.message}`);
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
    } finally { setMfBusy(''); }
  };

  /** 一键登录并授权豆包：发码(可选) → 接码/校验 → 选号 → 自动扫码。 */
  const mfOneClick = async () => {
    if (!/^1[3-9]\d{9}$/.test(mfPhone)) { message.error('请输入正确的手机号'); return; }
    setMfBusy('login'); setMfStatus('请求中...');
    try {
      let sid = mfSessionId;
      if (!sid) {
        const sent = await callApi('/api/feishu/send-code', { phone: mfPhone });
        sid = sent.sessionId;
        setMfSessionId(sid);
        pushLogs(sent.logs);
      }
      setMfStatus(mfCode ? '校验验证码...' : '等待验证码短信并自动校验...');
      const login = await callApi('/api/feishu/login', {
        sessionId: sid, code: mfCode || undefined, auto: !mfCode, timeoutMs: 100000,
      });
      pushLogs(login.logs);
      setMfStatus('选择飞书账号...');
      const sel = await callApi('/api/feishu/select', { sessionId: sid, index: 0 });
      pushLogs(sel.logs);
      setMfSessionId('');
      setMfStatus('飞书登录完成，自动扫码授权豆包...');
      const scan = await callApi('/api/qr/auto-scan', {
        cookieFile: `doubao_main_${mfPhone}.json`,
        phone: mfPhone,
        skipLimit: true,
        profileKey: sel.account?.userId || '',
        sessionKey: sel.sessionKey,
      });
      pushLogs(scan.logs || []);
      if (scan.ok) {
        setMfStatus(`完成：${scan.user?.name || scan.user?.userId}（Cookie ${scan.cookieCount} 条，${scan.cookieFileName}）`);
        message.success('一键登录并授权豆包完成');
        loadOverview();
      } else {
        setMfStatus(`错误: ${scan.message || '授权失败'}`);
        message.error(scan.message || '授权失败');
      }
    } catch (err) {
      setMfStatus(`错误: ${err.message}`);
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally { setMfBusy(''); }
  };

  /** 重置设备身份（MainForm「重置设备身份」按钮）。 */
  const mfResetDevice = async () => {
    setMfBusy('reset'); setMfStatus('请求中...');
    try {
      const data = await callApi('/api/feishu-web/device/reset', {});
      pushLogs(data.logs || [`[成功] 已重置设备身份`]);
      setMfStatus('已重置设备身份，后续注册将生成新设备画像');
      message.success('设备身份已重置');
    } catch (err) {
      setMfStatus(`错误: ${err.message}`);
      pushLogs([`[失败] ${err.message}`]);
    } finally { setMfBusy(''); }
  };

  /** 批量保活（MainForm「批量保活」按钮）：逐账号串行，汇总 [OK]/[失效]。 */
  const kaAll = async () => {
    setKaAllBusy(true); setMfStatus('批量保活中...');
    try {
      const res = await fetch('/api/accounts/keepalive-all', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      const data = await res.json();
      if (data.ok) {
        data.results.forEach((r) => {
          pushLogs(r.logs);
          pushLogs([r.ok ? `[成功] ${r.name || r.id} ${r.statusText}` : `[失败] ${r.name || r.id} ${r.statusText} ${r.message || ''}`]);
        });
        pushLogs([`[信息] 批量保活完成：成功 ${data.summary.success}，失败 ${data.summary.failed}`]);
        message.success(`批量保活完成：成功 ${data.summary.success}，失败 ${data.summary.failed}`);
        loadOverview(); loadAccounts(); refreshLedger();
        setMfStatus(`批量保活完成：成功 ${data.summary.success}，失败 ${data.summary.failed}`);
      }
    } catch (err) {
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally { setKaAllBusy(false); }
  };

  /** 导入账号（MainForm「导入账号」）：选择 txt/json 文件，Cookie 串/逐行/JSON 均可。 */
  const onImportFiles = async (event) => {
    const files = [...(event.target.files || [])];
    event.target.value = '';
    for (const file of files) {
      try {
        const text = await file.text();
        const res = await fetch('/api/db/import', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, name: file.name.replace(/\.(txt|json)$/i, '') }),
        });
        const data = await res.json();
        if (data.ok) {
          pushLogs(data.logs);
          message.success(`${file.name}：新增 ${data.imported}，合并 ${data.merged}，跳过 ${data.skipped}`);
        } else message.error(`${file.name} 导入失败`);
      } catch (err) {
        message.error(err.message);
        pushLogs([`[失败] 导入 ${file.name}：${err.message}`]);
      }
    }
    loadOverview();
  };

  /** 目录批量 CK 导入：扫描目录 → 逐条验活 → 有效入库；串行、可停止。 */
  const onDirImportStart = async () => {
    dirImpStartedHereRef.current = true;
    setDirImpBusy(true);
    try {
      const body = dirImpDir.trim() ? { dir: dirImpDir.trim() } : {};
      const res = await fetch('/api/db/import-dir/start', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.ok) {
        message.success(`已启动：扫描到 ${data.total} 个 CK 文件，串行验活中`);
        pushLogs([`[步骤] 目录批量 CK 导入启动：${data.total} 个文件，每号独立 profile 验活`]);
      } else {
        setDirImpBusy(false);
        message.error(data.error || '启动失败');
      }
    } catch (err) {
      setDirImpBusy(false);
      message.error(err.message);
      pushLogs([`[失败] 目录导入启动：${err.message}`]);
    }
  };

  const onDirImportStop = async () => {
    try {
      const res = await fetch('/api/db/import-dir/stop', { method: 'POST' });
      const data = await res.json();
      message.info(data.ok ? '已请求停止（当前 CK 验活完成后中止）' : (data.error || '停止失败'));
    } catch (err) {
      message.error(err.message);
    }
  };

  /** 批量导出（MainForm「批量导出」）：标准单行 Cookie 串 txt。 */
  const mfExport = () => {
    window.open('/api/db/export');
    pushLogs(['[信息] 已触发批量导出（标准单行 Cookie 串）']);
  };

  const onKeepalive = async (id) => {
    setKaBusy(id);
    try {
      const data = await callApi('/api/accounts/keepalive', { id });
      pushLogs(data.logs);
      if (data.status) {
        setAccountList((prev) => prev.map((a) => (a.id === id ? data.status : a)));
      }
      refreshLedger();
      message.success('保活完成');
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
      loadAccounts();
      refreshLedger();
    } finally {
      setKaBusy('');
    }
  };

  /** 单个账号：CK 代扫（用该账号的网页会话确认新二维码，产出新设备会话并入库）。 */
  const onScanByCk = async (id) => {
    setCkScanBusy(id);
    pushLogs([`[步骤] CK 代扫开始（账号 ${id}）：生成二维码 → CK 确认 → 新会话入库…`]);
    try {
      const data = await callApi('/api/qr/scan-by-ck', { id });
      pushLogs(data.logs);
      if (data.user?.name) {
        message.success(`CK 代扫完成：${data.user.name} 新会话已入库`);
        pushLogs([`[成功] CK 代扫完成：${data.user.name}（新会话 ${data.cookieFileName || ''}）`]);
      } else {
        message.success('CK 代扫完成');
      }
      loadAccounts();
      refreshLedger();
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] CK 代扫：${err.message}`]);
      message.error(`CK 代扫失败：${err.message}`);
    } finally {
      setCkScanBusy('');
    }
  };

  /** 飞书批量授权豆包：拉进度（running 时由轮询驱动）。 */
  const loadFbBatch = React.useCallback(async () => {
    try {
      const res = await fetch('/api/feishu-batch/status');
      const data = await res.json();
      if (data.ok) setFbBatch(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  const startFbBatch = async () => {
    try {
      const data = await callApi('/api/feishu-batch/start', {});
      setFbBatch(data);
      message.success('批量授权已启动（串行低并发，可随时停止）');
      pushLogs(['[步骤] 飞书批量授权豆包已启动']);
    } catch (err) {
      message.error(err.message || '启动失败');
    }
  };

  const stopFbBatch = async () => {
    try {
      await callApi('/api/feishu-batch/stop', {});
      message.info('已请求停止，当前账号完成后退出');
    } catch (err) {
      message.error(err.message || '停止失败');
    }
  };

  // 批量授权进行中：2.5s 轮询进度；结束时刷新台账
  useEffect(() => {
    loadFbBatch();
  }, [loadFbBatch]);
  useEffect(() => {
    if (fbBatch?.running) {
      fbTimerRef.current = setInterval(() => {
        loadFbBatch().then((d) => {
          if (d && !d.running) {
            clearInterval(fbTimerRef.current);
            fbTimerRef.current = null;
            loadLedger();
            message.success(
              `批量授权完成：成功 ${d.success} / 失败 ${d.failed} / 跳过 ${d.skipped}`,
            );
          }
        });
      }, 2500);
      return () => clearInterval(fbTimerRef.current);
    }
    return undefined;
  }, [fbBatch?.running, loadFbBatch]);

  /** 单个账号：设置（或检测）去水印 + 合规承诺。 */
  const onWatermarkApply = async (id, check = false) => {
    setWmBusy(id);
    try {
      const data = await callApi('/api/watermark/apply', { id, check });
      const ok = data.bizOk;
      if (check) {
        if (ok) message.success('检测完成：已设置无水印 + 合规承诺');
        else message.warning(`检测：未完成（${data.status === 'expired' ? '需重新登录' : data.error || '未设置'}）`);
      } else {
        if (ok) message.success('设置完成：无水印 + 合规承诺已开启');
        else message.error(`设置失败：${data.error || data.status}`);
      }
      await loadAccounts();
      refreshLedger();
    } catch (err) {
      message.error(err.message || '操作失败');
    } finally {
      setWmBusy('');
    }
  };

  /** 批量：对所有豆包账号补设去水印；或仅检测全部状态。 */
  const onWatermarkBatch = async (mode = 'apply') => {
    setWmBusy(mode === 'check' ? 'check' : 'all');
    try {
      const data = mode === 'check'
        ? await callApi('/api/watermark/check-all', {})
        : await callApi('/api/watermark/apply', { all: true });
      message.success(mode === 'check'
        ? `检测完成：${data.done}/${data.total} 已设置`
        : `批量设置完成：成功 ${data.done} / 共 ${data.total}`);
      await loadAccounts();
      refreshLedger();
    } catch (err) {
      message.error(err.message || '操作失败');
    } finally {
      setWmBusy('');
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
      const targets = accountList.filter((acc) => acc.keepaliveEligible);
      if (!targets.length) {
        message.info('没有豆包验证码登录账号需要保活');
        return;
      }
      for (const acc of targets) {
        try {
          const data = await callApi('/api/accounts/keepalive', { id: acc.id });
          pushLogs(data.logs);
        } catch (err) {
          if (err.logs) pushLogs(err.logs);
          pushLogs([`[失败] ${acc.name}：${err.message}`]);
        }
      }
      await loadAccounts();
      refreshLedger();
      message.success(`验证码账号保活完成：${targets.length} 个`);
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
      setDoubaoSentAt(data.sentAt || Date.now());
      setCountdown(Number(data.retryTime) > 0 ? Number(data.retryTime) : 60);
      message.success(doubaoAutoCode ? '验证码已发送，将自动从接码平台获取' : '验证码已发送');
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
      ...(doubaoAutoCode
        ? { auto: true, since: doubaoSentAt, timeoutMs: 90000 }
        : {}),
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
      refreshLedger();
      // 登录成功后服务端会异步补设去水印/合规承诺（几秒），再刷一次才能看到最终状态
      setTimeout(refreshLedger, 4000);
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
        refreshLedger();
        setTimeout(refreshLedger, 4000);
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
      refreshLedger();
      setTimeout(refreshLedger, 4000);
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
      setFeishuSentAt(data.sentAt || Date.now());
      setCountdown(60);
      message.success(
        data.autoCodeAvailable && feishuAutoCode
          ? '飞书验证码已发送，将自动从接码平台获取'
          : '飞书验证码已发送',
      );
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
        auto: feishuAutoCode,
        ...(feishuAutoCode ? { timeoutMs: 90000 } : {}),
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

  // ---------------- 飞书网页注册（ug_register） ----------------

  const onFeishuWebSendCode = async () => {
    const phone = feishuWebForm.getFieldValue('phone');
    if (!/^1\d{10}$/.test(String(phone || '').replace(/\D/g, '').slice(-11))) {
      message.warning('请先填写正确的 11 位手机号');
      return;
    }
    setBusy('feishu-web-send');
    try {
      const data = await callApi('/api/feishu-web/send-code', { phone });
      pushLogs(data.logs);
      setFeishuWebSessionId(data.sessionId || '');
      setFeishuWebSentAt(data.sentAt || Date.now());
      setCountdown(60);
      message.success(
        data.autoCodeAvailable && feishuWebAutoCode
          ? '验证码已发送，将自动从接码平台获取（等待 3 分钟）'
          : '验证码已发送',
      );
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const onFeishuWebRegister = async (values) => {
    setBusy('feishu-web-register');
    try {
      const data = await callApi('/api/feishu-web/register', {
        sessionId: feishuWebSessionId,
        code: values.code,
        auto: feishuWebAutoCode,
        ...(feishuWebAutoCode ? { timeoutMs: 180000 } : {}),
      });
      pushLogs(data.logs);
      setFeishuWebResult({
        userId: data.userId,
        session: data.session,
        cookies: data.cookies,
        nextStep: data.nextStep,
      });
      setFeishuWebSessionId('');
      setResult(data);
      loadRecords();
      message.success(`飞书 Web 注册成功（${data.userId || '—'}）`);
    } catch (err) {
      if (err.logs) pushLogs(err.logs);
      pushLogs([`[失败] ${err.message}`]);
      message.error(err.message);
    } finally {
      setBusy('');
    }
  };

  const onResetWebDevice = async () => {
    setBusy('web-device-reset');
    try {
      const data = await callApi('/api/feishu-web/device/reset', {});
      pushLogs([`[信息] Web 注册设备身份已重置：${data.deviceId}`]);
      message.success('设备身份已重置');
    } catch (err) {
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
          refreshLedger();
          setTimeout(refreshLedger, 4000);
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

  // 相对时间：1 小时内按分钟、24 小时内按小时、30 天内按天，更早退回完整时间
  const fmtRelTime = (iso) => {
    if (!iso) return '—';
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return fmtTime(iso);
    const diff = Date.now() - t;
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
    return fmtTime(iso);
  };

  // 未来时间：距现在还有多久（额度重置 / 豆包侧受限解除用，fmtRelTime 只适合过去时间）
  const fmtUntil = (ts) => {
    const t = typeof ts === 'number' ? ts : new Date(ts).getTime();
    if (!t || Number.isNaN(t)) return '—';
    const diff = t - Date.now();
    if (diff <= 0) return '已到期';
    if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟后`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时后`;
    return `${Math.floor(diff / 86_400_000)} 天后`;
  };

  // 额度恢复 / 重置时间：Fast 额度按自然日 00:00 重置，零点直接说「0 点」比「X 小时后」更直观
  const fmtResetAt = (ts, verb = '重置') => {
    const t = typeof ts === 'number' ? ts : new Date(ts).getTime();
    if (!t || Number.isNaN(t)) return '—';
    const d = new Date(t);
    if (d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0) {
      const now = new Date();
      const dayDiff = Math.round(
        (new Date(d.getFullYear(), d.getMonth(), d.getDate())
          - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000,
      );
      if (dayDiff === 1) return `次日 0 点${verb}`;
      if (dayDiff === 0) return `今日 0 点${verb}`;
      return `${d.getMonth() + 1}/${d.getDate()} 0 点${verb}`;
    }
    return `${fmtUntil(t)}${verb}`;
  };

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

  // ---- 手机号 → 账号 主从视图 ----
  const [phoneFilter, setPhoneFilter] = useState(''); // '' = 全部
  const bindingMap = new Map(bindings.map((b) => [String(b.feishuUserId), b]));

  // ---- 统一台账：飞书号与豆包号合成一张表（后端分页） ----
  // 行数据由 /api/ledger 在 DB 查询阶段按页返回（当前页数据 + 总数 + 分页信息），
  // 前端不再一次性拉全量、不再本地切片分页；筛选 / 搜索 / 翻页都作为查询参数下发。
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [ledgerData, setLedgerData] = useState({
    rows: [],
    total: 0,
    page: 1,
    pageSize: 20,
    totalPages: 1,
    feishuCount: 0,
    doubaoCount: 0,
  });
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerPageSize, setLedgerPageSize] = useState(20);
  const [ledgerPlatform, setLedgerPlatform] = useState(''); // '' = 全部
  const [ledgerMethod, setLedgerMethod] = useState('doubao_sms'); // 默认只显示豆包手机验证码登录的账号；'' = 全部
  const [ledgerWatermark, setLedgerWatermark] = useState(''); // '' = 全部
  const [ledgerHasPhone, setLedgerHasPhone] = useState(''); // '' = 全部 | yes | no
  const [ledgerSession, setLedgerSession] = useState(''); // '' = 全部 | valid | invalid
  const [ledgerKindFilter, setLedgerKindFilter] = useState(''); // '' = 全部 | doubao | lark | discount | vip
  const [inspectBusy, setInspectBusy] = useState(false);
  const [nurtureBusy, setNurtureBusy] = useState(false);
  const [deadClearBusy, setDeadClearBusy] = useState(false);
  const [sysHealth, setSysHealth] = useState(null);
  const [ledgerSource, setLedgerSource] = useState(''); // '' = 全部
  const [ledgerFoldSamePhone, setLedgerFoldSamePhone] = useState(false);
  const [ledgerExpandedPhones, setLedgerExpandedPhones] = useState([]);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  // 台账刷新触发器：登录 / 保活 / 去水印 / 代扫等任何会改动账号状态的操作，
  // 结束后 +1 让下方分页 effect 重新查询 —— 否则列表一直停在操作前的旧快照
  // （用户重新登录成功后仍显示「已失效」就是这么来的）。
  const [ledgerTick, setLedgerTick] = useState(0);
  const refreshLedger = () => setLedgerTick((n) => n + 1);
  const ledgerKw = ledgerSearch.trim().toLowerCase();

  const loadSysHealth = async () => {
    try {
      const res = await fetch('/api/system/health');
      const data = await res.json();
      if (data && data.ok) setSysHealth(data);
    } catch { /* ignore */ }
  };

  useEffect(() => {
    loadSysHealth();
    const t = setInterval(loadSysHealth, 60_000);
    return () => clearInterval(t);
  }, []);

  const onRunNurtureAll = async () => {
    setNurtureBusy(true);
    try {
      const res = await fetch('/api/nurture/run-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '养号失败');
      if (data.skipped) {
        message.info(`本轮养号已跳过（${data.reason}）`);
      } else {
        message.success(`养号完成：共 ${data.total || 0} 个，成功 ${data.okCount || 0} 个，命中风控 ${data.riskCount || 0} 个`);
      }
      loadSysHealth();
      loadLedger();
    } catch (e) {
      message.error(`养号失败：${e.message}`);
    } finally {
      setNurtureBusy(false);
    }
  };

  const onClearDeadTasks = async () => {
    setDeadClearBusy(true);
    try {
      const res = await fetch('/api/system/clear-dead', { method: 'POST' });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '清理失败');
      message.success(`已清理 ${data.removed || 0} 个执行池死信任务`);
      loadSysHealth();
    } catch (e) {
      message.error(`清理死信失败：${e.message}`);
    } finally {
      setDeadClearBusy(false);
    }
  };

  const onExportDiscounts = () => {
    const list = sysHealth?.discounts || [];
    if (!list.length) {
      message.info('当前暂无特惠降价账号');
      return;
    }
    const header = '账号ID,昵称,手机号,豆包脱敏号,号型,特惠价(元),原价(元),标签';
    const lines = list.map((d) =>
      [d.id, d.name, d.phone, d.doubaoMobile, d.accountKind, d.lowestPriceYuan, d.stdMonthlyYuan, d.discountLabel]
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
    message.success(`已导出 ${list.length} 个特惠账号清单`);
  };

  const onInspectAllAccounts = async () => {
    setInspectBusy(true);
    try {
      const res = await fetch('/api/accounts/inspect-all', { method: 'POST' });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '检测失败');
      const s = data.summary || {};
      message.success(
        `检测完成（共 ${s.total || 0} 个）：原生豆包号 ${s.doubaoCount || 0} · 飞书号 ${s.larkCount || 0} · 已开会员 ${s.vipCount || 0} · 特惠降价 ${s.discountCount || 0}`,
      );
      loadLedger();
      loadAccounts();
      loadSysHealth();
    } catch (e) {
      message.error(`检测失败：${e.message}`);
    } finally {
      setInspectBusy(false);
    }
  };

  const onInspectOneAccount = async (accId) => {
    if (!accId) return;
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accId)}/inspect`, { method: 'POST' });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || '检测失败');
      const p = data.profile || {};
      const kindText = p.accountKind === 'doubao' ? '原生豆包号' : p.accountKind === 'lark' ? '飞书号' : '未知';
      message.success(`${kindText} · ${p.discountLabel || p.tierName || '已更新'}`);
      loadLedger();
      loadAccounts();
    } catch (e) {
      message.error(`检测失败：${e.message}`);
    }
  };

  // 同号折叠 + 号型/会员/特惠快捷筛选
  const ledgerVisibleRows = (ledgerFoldSamePhone
    ? ledgerData.rows.filter((r, i, rows) => {
        if (!r.phone) return true;
        return rows.findIndex((x) => x.phone === r.phone) === i
          || ledgerExpandedPhones.includes(r.phone);
      })
    : ledgerData.rows
  ).filter((r) => {
    if (!ledgerKindFilter) return true;
    if (ledgerKindFilter === 'doubao') return r.accountKind === 'doubao';
    if (ledgerKindFilter === 'lark') return r.accountKind === 'lark';
    if (ledgerKindFilter === 'discount') return Boolean(r.subscription?.hasDiscount);
    if (ledgerKindFilter === 'vip') return Boolean(r.subscription?.isVip);
    return true;
  });

  const loadLedger = async (override = {}) => {
      const params = {
        page: override.page ?? ledgerPage,
        pageSize: override.pageSize ?? ledgerPageSize,
        keyword: ledgerSearch.trim(),
        platform: 'doubao', // 账号列表只展示豆包账号，不混入其它平台
        method: override.method ?? ledgerMethod,
      watermark: override.watermark ?? ledgerWatermark,
      hasPhone: ledgerHasPhone,
      session: ledgerSession,
      source: ledgerSource,
      phone: phoneFilter,
    };
    setLedgerLoading(true);
    try {
      const res = await fetch(`/api/ledger?${new URLSearchParams(params)}`);
      const data = await res.json();
      if (data.ok) {
        setLedgerData({
          rows: data.rows || [],
          total: data.total || 0,
          page: data.page || 1,
          pageSize: data.pageSize || 20,
          totalPages: data.totalPages || 1,
          feishuCount: data.feishuCount || 0,
          doubaoCount: data.doubaoCount || 0,
        });
        // 服务端对越界页码做了收敛，回写保持受控分页一致
        if (data.page && data.page !== ledgerPage) setLedgerPage(data.page);
      }
    } catch {
      /* 服务未启动时静默 */
    } finally {
      setLedgerLoading(false);
    }
  };

  // 搜索 / 筛选变化回到第 1 页
  useEffect(() => {
    setLedgerPage(1);
  }, [ledgerSearch, ledgerPlatform, ledgerMethod, ledgerWatermark, ledgerHasPhone, ledgerSession, ledgerSource, phoneFilter]);

  // 统一分页查询入口：260ms 防抖，搜索连续输入只发最后一次请求；
  // 页码 / 页大小 / 筛选变化都会经过这里重新查询
  useEffect(() => {
    const t = setTimeout(() => { loadLedger(); }, 260);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ledgerPage, ledgerPageSize, ledgerPlatform, ledgerMethod, ledgerWatermark, ledgerHasPhone, ledgerSession, ledgerSource, phoneFilter, ledgerSearch, ledgerTick]);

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
          <span className="app-icon" aria-hidden="true">Q</span>
          {!collapsed && (
            <span className="brand-title">
              <span className="brand-text">Qora 工作台</span>
            </span>
          )}
          <Button
            type="text"
            size="small"
            className="sider-toggle"
            aria-label={collapsed ? '展开菜单栏' : '收起菜单栏'}
            icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => setCollapsed((v) => !v)}
          />
        </div>
        {collapsed ? (
          <nav className="rail-nav" aria-label="主导航">
            <Tooltip title="登录会话" placement="right">
              <button type="button" className={`rail-item ${view === 'login' ? 'active' : ''}`} onClick={() => setView('login')}>
                <LoginOutlined />
              </button>
            </Tooltip>
            {/* 批量接码入口已按需求下线（飞书链路），代码保留可随时恢复
            <Tooltip title="批量接码" placement="right">
              <button type="button" className={`rail-item ${view === 'batch' ? 'active' : ''}`} onClick={() => setView('batch')}>
                <ThunderboltOutlined />
              </button>
            </Tooltip>
            */}
            <span className="rail-divider" aria-hidden="true" />
            <Tooltip title="视频任务" placement="right">
              <button type="button" className={`rail-item ${view === 'video-tasks' ? 'active' : ''}`} onClick={() => setView('video-tasks')}>
                <VideoCameraOutlined />
              </button>
            </Tooltip>
            <Tooltip title="账号列表" placement="right">
              <button type="button" className={`rail-item ${view === 'accounts' ? 'active' : ''}`} onClick={() => setView('accounts')}>
                <TeamOutlined />
              </button>
            </Tooltip>
            <Tooltip title="代理设置" placement="right">
              <button type="button" className={`rail-item ${view === 'proxy' ? 'active' : ''}`} onClick={() => setView('proxy')}>
                <ApiOutlined />
              </button>
            </Tooltip>
            <Tooltip title="系统设置" placement="right">
              <button type="button" className={`rail-item ${view === 'settings' ? 'active' : ''}`} onClick={() => setView('settings')}>
                <SettingOutlined />
              </button>
            </Tooltip>
          </nav>
        ) : (
        <Menu
          theme="dark"
          className="sider-menu"
          mode="inline"
          selectedKeys={[view]}
          onClick={({ key }) => setView(key)}
          defaultOpenKeys={['group-dispatch', 'group-pool', 'group-cluster', 'group-settings']}
          items={[
            {
              key: 'group-dispatch',
              icon: <DashboardOutlined />,
              label: <span className="mi">调度中心</span>,
              children: [
                { key: 'dashboard', label: '总览看板' },
                { key: 'video-tasks', label: '视频任务' },
              ],
            },
            {
              key: 'group-pool',
              icon: <TeamOutlined />,
              label: <span className="mi">号池管理</span>,
              children: [
                { key: 'accounts', label: '账号台账' },
                { key: 'subscriptions', label: '会员与特惠' },
                { key: 'nurture', label: '养号与风控' },
                { key: 'login', label: '账号入池' },
                { key: 'batch', label: '批量接码' },
              ],
            },
            {
              key: 'group-cluster',
              icon: <ClusterOutlined />,
              label: <span className="mi">集群节点</span>,
              children: [
                { key: 'cluster-nodes', label: '节点管理' },
                { key: 'cluster-commands', label: '跨机指令' },
              ],
            },
            {
              key: 'group-settings',
              icon: <SettingOutlined />,
              label: <span className="mi">系统设置</span>,
              children: [
                { key: 'settings-cluster', label: '集群与调度' },
                { key: 'settings', label: '视频管线' },
                { key: 'proxy', label: '代理设置' },
                { key: 'api-docs', label: 'API 对接' },
              ],
            },
          ]}
        />
        )}
        <div className="sider-foot">
          <span className="live-dot" aria-hidden="true" />
          {!collapsed && (
            <span className="foot-text">
              自动保活巡检中
              <span className="foot-ver">v2.0</span>
            </span>
          )}
        </div>
      </Sider>

      <Content className="app-content">
        <header className="top-nav" aria-label="顶部导航">
          <div className="top-nav-brand">
            <span className="top-nav-logo" aria-hidden="true">Q</span>
            <span className="top-nav-title">{VIEW_TITLE[view] || '工作台'}</span>
          </div>
          <nav className="top-nav-links" aria-label="快捷入口">
            <button type="button" className={`top-nav-link${view === 'login' ? ' active' : ''}`} onClick={() => setView('login')}>
              <LoginOutlined /><span>登录会话</span>
            </button>
            <button type="button" className={`top-nav-link${view === 'video-tasks' ? ' active' : ''}`} onClick={() => setView('video-tasks')}>
              <VideoCameraOutlined /><span>视频任务</span>
            </button>
            <button type="button" className={`top-nav-link${view === 'accounts' ? ' active' : ''}`} onClick={() => setView('accounts')}>
              <TeamOutlined /><span>账号列表</span>
            </button>
            <button type="button" className={`top-nav-link${view === 'proxy' ? ' active' : ''}`} onClick={() => setView('proxy')}>
              <ApiOutlined /><span>代理设置</span>
            </button>
            <button type="button" className={`top-nav-link${view === 'settings' ? ' active' : ''}`} onClick={() => setView('settings')}>
              <SettingOutlined /><span>系统设置</span>
            </button>
            <Dropdown
              menu={{
                items: [
                  { key: 'pwd', label: '修改登录密码', onClick: () => setPwdOpen(true) },
                  { type: 'divider' },
                  { key: 'logout', danger: true, label: '退出登录', onClick: onLogout },
                ],
              }}
            >
              <Button size="small" icon={<UserOutlined />} style={{ marginLeft: 8 }}>
                {authUser?.displayName || authUser?.username || 'admin'} <DownOutlined />
              </Button>
            </Dropdown>
          </nav>
        </header>
        <main className={`shell${view === 'video-tasks' ? ' shell-wide' : ''}`}>
          {view === 'login' ? (
            <div className="view-enter" key="view-login">
              <div className="grid">
                <section className="card form-card">
            <SectionHeader
              icon={<MobileOutlined />}
              title="账号信息"
            />

            {/* 前端只保留豆包手机验证码登录（飞书模式代码保留在后端与下方，未删除） */}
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
                    label="自动接码"
                    className="auto-code-switch"
                    tooltip="开启后无需手动填写验证码，登录时自动从接码平台（四方 SMS）获取该手机号的最新验证码"
                  >
                    <Switch
                      checked={feishuAutoCode}
                      onChange={(v) => {
                        setFeishuAutoCode(v);
                        if (!v) feishuSmsForm.setFieldValue('code', '');
                      }}
                      disabled={Boolean(busy)}
                    />
                    <span className="auto-code-label">
                      {feishuAutoCode ? '自动获取验证码（接码平台）' : '手动输入验证码'}
                    </span>
                  </Form.Item>
                  {!feishuAutoCode && (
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
                  )}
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
            ) : loginMode === 'feishu-web' ? (
              <div className="feishu-panel">
                <Alert
                  type="info"
                  showIcon
                  className="web-register-tip"
                  message="飞书网页注册链路（ug_register）"
                  description="与 App 登录链路不同，可尝试 App 链路收不到短信的号码。"
                />
                <Form
                  form={feishuWebForm}
                  layout="vertical"
                  requiredMark={false}
                  onFinish={onFeishuWebRegister}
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
                          loading={busy === 'feishu-web-send'}
                          disabled={countdown > 0 || Boolean(busy)}
                          onClick={onFeishuWebSendCode}
                        >
                          {countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}
                        </Button>
                      }
                    />
                  </Form.Item>
                  <Form.Item label="自动接码" className="auto-code-switch">
                    <Switch
                      checked={feishuWebAutoCode}
                      onChange={(v) => {
                        setFeishuWebAutoCode(v);
                        if (!v) feishuWebForm.setFieldValue('code', '');
                      }}
                      disabled={Boolean(busy)}
                    />
                    <span className="auto-code-label">
                      {feishuWebAutoCode ? '自动获取验证码（等待 3 分钟）' : '手动输入验证码'}
                    </span>
                  </Form.Item>
                  {!feishuWebAutoCode && (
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
                  )}
                  <div className="actions">
                    <Button
                      type="primary"
                      size="large"
                      htmlType="submit"
                      loading={busy === 'feishu-web-register'}
                      icon={<LoginOutlined />}
                      className="primary-btn"
                    >
                      注册并获取飞书会话
                    </Button>
                    <Button
                      size="large"
                      icon={<ReloadOutlined />}
                      onClick={() => {
                        feishuWebForm.resetFields();
                        setFeishuWebSessionId('');
                        setFeishuWebResult(null);
                      }}
                      disabled={Boolean(busy)}
                    >
                      重置
                    </Button>
                    <Button size="large" icon={<SyncOutlined />} onClick={onResetWebDevice} disabled={Boolean(busy)}>
                      重置设备身份
                    </Button>
                  </div>
                  {feishuWebResult ? (
                    <Alert
                      type="success"
                      showIcon
                      className="web-register-result"
                      message="飞书注册完成"
                      description={
                        <div>
                          <div>user_id：{feishuWebResult.userId || '—'}</div>
                          <div>session Cookie：{feishuWebResult.session ? `${feishuWebResult.session.slice(0, 12)}…` : '—'}</div>
                          <div>next_step：{feishuWebResult.nextStep || '—'}</div>
                        </div>
                      }
                    />
                  ) : null}
                  <p className="footnote">
                    <SafetyCertificateOutlined /> 设备身份保存在 feishu_web_device.txt，重置后将生成新 device_id 与 DPoP 密钥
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
                label="自动接码"
                className="auto-code-switch"
                tooltip="开启后无需手动填写验证码，登录时自动从接码平台（四方 SMS）获取该手机号的最新验证码"
              >
                <Switch
                  checked={doubaoAutoCode}
                  onChange={(v) => {
                    setDoubaoAutoCode(v);
                    if (!v) form.setFieldValue('code', '');
                  }}
                  disabled={Boolean(busy)}
                />
                <span className="auto-code-label">
                  {doubaoAutoCode ? '自动获取验证码（接码平台）' : '手动输入验证码'}
                </span>
              </Form.Item>

              <Form.Item
                label="短信验证码"
                name="code"
                rules={
                  doubaoAutoCode
                    ? []
                    : [
                        { required: true, message: '请输入验证码' },
                        { pattern: /^\d{6}$/, message: '验证码为 6 位数字' },
                      ]
                }
              >
                <Input
                  size="large"
                  className="soft-input code-input"
                  placeholder={doubaoAutoCode ? '自动接码，无需填写' : '6 位数字'}
                  maxLength={6}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  disabled={doubaoAutoCode}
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

              <MetricGrid
                items={[
                  { icon: <UserOutlined />, label: '用户 ID', value: (result.user && result.user.userId) || result.account?.userId || '—' },
                  { icon: <MobileOutlined />, label: '手机号', value: (result.user && result.user.mobile) || '已绑定' },
                  { icon: <KeyOutlined />, label: 'sec_uid', value: (result.user && result.user.secUid) || '—', small: true },
                  { icon: <SafetyCertificateOutlined />, label: '保存位置', value: result.cookieFile, small: true },
                ]}
              />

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
          ) : view === 'batch' ? (
            <div className="view-enter" key="view-batch">
              {sysHealth && ((sysHealth.alerts || []).length > 0 || (sysHealth.execPool?.deadCount || 0) > 0) && (
                <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
                  {(sysHealth.alerts || []).map((al) => (
                    <Alert
                      key={al.code}
                      showIcon
                      type={al.level === 'error' ? 'error' : al.level === 'promo' ? 'info' : 'warning'}
                      message={al.message}
                      action={
                        al.code === 'discounts_found' ? (
                          <Space size={6}>
                            <Button size="small" type="primary" onClick={() => setLedgerKindFilter('discount')}>
                              只看特惠号
                            </Button>
                            <Button size="small" icon={<DownloadOutlined />} onClick={onExportDiscounts}>
                              导出特惠清单
                            </Button>
                          </Space>
                        ) : null
                      }
                    />
                  ))}
                  {(sysHealth.execPool?.deadCount || 0) > 0 && (
                    <Alert
                      showIcon
                      type="warning"
                      message={`视频执行池存在 ${sysHealth.execPool.deadCount} 条历史死信任务记录`}
                      action={
                        <Button size="small" loading={deadClearBusy} icon={<DeleteOutlined />} onClick={onClearDeadTasks}>
                          一键清理死信
                        </Button>
                      }
                    />
                  )}
                </Space>
              )}

              {batchStatus?.regProxy?.lastError ? (
                <Alert
                  showIcon
                  type="warning"
                  style={{ marginBottom: 14 }}
                  message={`注册代理异常（4 号/IP）：${batchStatus.regProxy.lastError}`}
                  description="触发风控需要自动切换代理注册，当前代理池未提取到可用 IP（例如订单数量用完或未启用）。请更新代理配置后重试。"
                  action={
                    <Button size="small" type="primary" onClick={() => setView('proxy')}>
                      前往 IP 代理设置
                    </Button>
                  }
                />
              ) : null}

              <StatsRow
                items={[
                  { value: batchStatus?.total || 0, label: '任务总数' },
                  { value: batchStatus?.done || 0, label: '全新入池', tone: 'ok' },
                  { value: batchStatus?.nonFreshCount || 0, label: '⚠️ 非新号(售后)', warn: (batchStatus?.nonFreshCount || 0) > 0 },
                  { value: batchStatus?.failed || 0, label: '失败', tone: 'bad' },
                  { value: batchStatus?.pending || 0, label: '排队' },
                  {
                    value: (batchStatus?.tasks || []).filter((t) => t.status === 'running').length,
                    label: '执行中',
                    tone: 'busy',
                  },
                  { value: batchStatus?.concurrency || 3, label: '并发路数' },
                ]}
              />

              {(() => {
                const nonFreshTasks = (batchStatus?.tasks || []).filter((t) => t.status === 'non_fresh' || t.extra?.nonFreshReport);
                if (!nonFreshTasks.length) return null;
                const copyText = nonFreshTasks.map((t) => {
                  const r = t.extra?.nonFreshReport || {};
                  return `${t.com || ''},${t.phone} | 注册时间: ${r.createdAtText || '多账号'} | 账号: ${r.name || r.userId || (r.subAccounts || []).join('/') || '-'} | 原因: ${r.reason || t.message}`;
                }).join('\n');
                return (
                  <Alert
                    showIcon
                    type="error"
                    style={{ marginBottom: 14 }}
                    message={`⚠️ 检测到 ${nonFreshTasks.length} 个「非首次新号」（已拦截入池，可直接找号商售后）`}
                    action={
                      <Button
                        size="small"
                        type="primary"
                        danger
                        icon={<CopyOutlined />}
                        onClick={() => {
                          navigator.clipboard?.writeText(copyText);
                          message.success(`已复制 ${nonFreshTasks.length} 条售后清单`);
                        }}
                      >
                        一键复制售后清单
                      </Button>
                    }
                    description={
                      <div style={{ marginTop: 6, maxHeight: 160, overflow: 'auto', fontSize: 12 }} className="mono">
                        {nonFreshTasks.map((t) => {
                          const r = t.extra?.nonFreshReport || {};
                          return (
                            <div key={t.id} style={{ padding: '2px 0' }}>
                              <strong>{t.com || '—'},{t.phone}</strong> · 注册时间：{r.createdAtText || '—'} · 原因：{r.reason || t.message}
                            </div>
                          );
                        })}
                      </div>
                    }
                  />
                );
              })()}

              {/* 批量接码主卡：清单输入 + 全局进度，一屏收纳 */}
              <section className="card batch-main-card">
                <div className="batch-main-grid">
                  <div className="batch-compose">
                    <SectionHeader
                      icon={<ThunderboltOutlined />}
                      title="导入清单"
                      desc="每行一条：接码链接，或「COM43,13026360356」（支持逗号/空格）"
                    />
                    <Input.TextArea
                      className="batch-input"
                      value={batchRaw}
                      onChange={(e) => setBatchRaw(e.target.value)}
                      placeholder={BATCH_PLACEHOLDER}
                      autoSize={{ minRows: 7, maxRows: 14 }}
                    />
                    <div className="batch-summary">
                      <span className={`batch-chip ${batchSummary.phones ? 'on' : ''}`}>手机号 {batchSummary.phones}</span>
                      <span className={`batch-chip ${batchSummary.links ? 'on' : ''}`}>接码链接 {batchSummary.links}</span>
                      <span className={`batch-chip ${batchSummary.phones ? 'on' : ''}`}>目标豆包号 {batchSummary.phones}</span>
                      <span className="batch-chip on batch-conc-chip">
                        并发
                        <Select
                          size="small"
                          variant="borderless"
                          popupMatchSelectWidth={false}
                          style={{ width: 64 }}
                          value={batchStatus?.concurrency || 3}
                          onChange={batchSetConcurrency}
                          options={[1, 2, 3, 4, 6, 8, 12].map((n) => ({ value: n, label: `${n} 路` }))}
                        />
                      </span>
                    </div>
                    <div className="batch-flow-switches" style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center', margin: '4px 0 10px' }}>
                      <Tooltip title="每个手机号通过验证码首登/注册原生豆包（1/1），已停用飞书通道">
                        <Tag color="blue" style={{ margin: 0 }}>仅原生豆包（1/1）</Tag>
                      </Tooltip>
                      <Tooltip title="开启后核验账号注册时间与历史绑定：若非本次首次注册新号（老号/多账号）直接拦截不入池，并留证方便售后">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 13 }}>非新号拦截(售后)</span>
                          <Switch
                            size="small"
                            checked={flowSettings.rejectNonFresh}
                            onChange={(v) => updateFlowSetting('rejectNonFresh', v)}
                          />
                        </span>
                      </Tooltip>
                      <Tooltip title="触发 7/2046/2156 等风控或频控时，自动开启代理注册，每 4 个号或达有效时限(90s)即自动换 IP">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 13 }}>风控切代理(4号/限时)</span>
                          <Switch
                            size="small"
                            checked={flowSettings.registerProxyOnRisk}
                            onChange={(v) => updateFlowSetting('registerProxyOnRisk', v)}
                          />
                        </span>
                      </Tooltip>
                      <Tooltip title="始终通过代理池注册，每满 4 个号或代理接近时限(90s)均会自动轮换新 IP">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 13 }}>全程代理注册(4号/限时)</span>
                          <Switch
                            size="small"
                            checked={flowSettings.registerUseProxy}
                            onChange={(v) => updateFlowSetting('registerUseProxy', v)}
                          />
                        </span>
                      </Tooltip>
                      {batchStatus?.regProxy?.active && batchStatus?.regProxy?.hasProxy ? (
                        <Tag color="cyan" style={{ margin: 0 }}>
                          代理注册中 {batchStatus.regProxy.proxyMasked} · {batchStatus.regProxy.usedCount}/{batchStatus.regProxy.maxPerProxy || 4}号 · {batchStatus.regProxy.ageSec || 0}/{batchStatus.regProxy.maxAgeSec || 90}s
                        </Tag>
                      ) : null}
                    </div>
                    <div className="batch-actions">
                      {batchStatus?.running ? (
                        <Popconfirm title="停止后清空剩余队列，已完成的任务保留。" onConfirm={batchStop}>
                          <Button danger size="large" icon={<PauseCircleFilled />}>停止队列</Button>
                        </Popconfirm>
                      ) : (
                        <Button
                          type="primary"
                          size="large"
                          icon={<ThunderboltOutlined />}
                          loading={batchBusy}
                          disabled={!batchRaw.trim()}
                          onClick={batchStart}
                        >
                          开始批量接码
                        </Button>
                      )}
                      <span className="batch-hint">
                        {batchStatus?.running
                          ? `队列执行中 · 待处理 ${batchStatus.pending || 0} 个`
                          : (flowSettings.registerFeishu
                            ? '自动完成豆包/飞书接码 → 豆包授权，按队列错峰执行'
                            : '原生豆包新号模式：发码 → 接码 → 验真首次注册时间 → 预热入池（老号拦截留证售后）')}
                      </span>
                    </div>
                  </div>
                  <div className="batch-progress-side">
                    <ProgressRing
                      percent={
                        batchStatus?.total
                          ? Math.round(((batchStatus.done || 0) + (batchStatus.failed || 0)) / batchStatus.total * 100)
                          : 0
                      }
                    />
                    <div className="batch-progress-meta">
                      <div className="batch-meta-row">
                        <span className="batch-meta-num mono">{batchStatus?.done || 0}</span>
                        <span className="batch-meta-label">成功</span>
                        <span className="batch-meta-num mono warn">{batchStatus?.failed || 0}</span>
                        <span className="batch-meta-label">失败</span>
                        <span className="batch-meta-num mono">{batchStatus?.pending || 0}</span>
                        <span className="batch-meta-label">排队</span>
                      </div>
                      {batchStatus?.tasks?.find((t) => t.status === 'running') ? (
                        <div className="batch-current">
                          <span className="live-dot" aria-hidden="true" />
                          正在处理 {(() => {
                            const t = batchStatus.tasks.find((x) => x.status === 'running');
                            return `${t.com || ''} ${t.phone} · ${t.message || t.stage || '执行中'}`;
                          })()}
                        </div>
                      ) : (
                        <div className="batch-current idle">{batchStatus?.total ? '队列空闲' : '尚无任务'}</div>
                      )}
                    </div>
                  </div>
                </div>
              </section>

              {/* 任务列表：逐阶段时间戳 + 用时 + 产出，每卡自带可展开日志 */}
              <section className="card accounts-card">
                <div className="batch-task-head">
                  <SectionHeader
                    icon={<ClockCircleOutlined />}
                    title="任务列表"
                    desc={batchStatus?.tasks?.length ? `共 ${batchStatus.tasks.length} 个任务` : undefined}
                  />
                  {batchStatus?.tasks?.length ? (
                    <Space size={8}>
                      {selectedTaskIds.length ? (
                        <Popconfirm
                          title={`删除所选 ${selectedTaskIds.length} 个任务记录？`}
                          onConfirm={() => batchDeleteTasks(selectedTaskIds)}
                        >
                          <Button size="small" danger icon={<DeleteOutlined />}>删除所选</Button>
                        </Popconfirm>
                      ) : null}
                      <Popconfirm title="清空全部任务记录？（执行中的任务不受影响）" onConfirm={batchClearTasks}>
                        <Button size="small" icon={<DeleteOutlined />}>一键清理</Button>
                      </Popconfirm>
                    </Space>
                  ) : null}
                </div>
                {batchStatus?.tasks?.length ? (
                  <div className="batch-task-list">
                    {batchStatus.tasks.map((t) => (
                      <TaskCard
                        task={t}
                        key={t.id}
                        onlyDoubao={!flowSettings.registerFeishu}
                        selected={selectedTaskIds.includes(t.id)}
                        onSelect={toggleTaskSelect}
                        onDelete={batchDeleteTasks}
                      />
                    ))}
                  </div>
                ) : (
                  <EmptyHint
                    icon={<ClockCircleOutlined />}
                    title="暂无任务"
                    sub="在上方粘贴清单后点击「开始批量接码」，任务会按队列串行执行并实时展示阶段进度"
                  />
                )}
              </section>
            </div>
          ) : view === 'video-tasks' ? (
            <VideoTasksView />
          ) : view === 'proxy' ? (
            <div className="view-enter" key="view-proxy">
              <section className="card span-2">
                <SectionHeader icon={<ApiOutlined />} title="IP 代理（易代理 ydaili.cn 等）" />

                <Form
                  form={proxyForm}
                  layout="vertical"
                  onFinish={saveProxy}
                  disabled={proxyBusy === 'save'}
                  className="proxy-form"
                >
                  <div className="advanced-grid">
                    <Form.Item label="启用代理" name="enabled" valuePropName="checked" className="grid-item">
                      <Switch />
                    </Form.Item>
                    <Form.Item label="接入方式" name="mode" className="grid-item">
                      <Segmented
                        options={[
                          { label: '固定地址', value: 'fixed' },
                          { label: 'API 提取', value: 'api' },
                        ]}
                      />
                    </Form.Item>
                    <Form.Item
                      noStyle
                      shouldUpdate={(p, c) => p.mode !== c.mode || p.enabled !== c.enabled}
                    >
                      {({ getFieldValue }) => {
                        const mode = getFieldValue('mode');
                        const enabled = getFieldValue('enabled');
                        if (!enabled) {
                          return <div className="grid-item" />;
                        }
                        if (mode === 'fixed') {
                          return (
                            <Form.Item
                              label="代理地址"
                              name="fixedProxy"
                              className="grid-item"
                              rules={[{ required: true, message: '填写 ip:port 或 http://ip:port' }]}
                            >
                              <Input placeholder="http://ip:port（可带账号密码 http://user:pass@ip:port）" allowClear />
                            </Form.Item>
                          );
                        }
                        return (
                          <>
                            <Form.Item
                              label="API 提取链接"
                              name="apiUrl"
                              className="grid-item"
                              rules={[{ required: true, message: '粘贴易代理生成的 API 提取链接' }]}
                            >
                              <Input placeholder="http://api.ydaili.cn/api/getip?..." allowClear />
                            </Form.Item>
                            <Form.Item label="刷新间隔（秒）" name="refreshSec" className="grid-item">
                              <InputNumber min={30} max={3600} style={{ width: '100%' }} />
                            </Form.Item>
                            <Form.Item
                              label="每次提取条数"
                              name="extractCount"
                              className="grid-item"
                              tooltip="批量运行时自动按 ceil(并发/4) 提取 IP（如并发 30 → 8 个），此项仅作并发未知时的兜底值"
                            >
                              <InputNumber min={1} max={20} style={{ width: '100%' }} />
                            </Form.Item>
                          </>
                        );
                      }}
                    </Form.Item>
                  </div>

                  <Space size={12} wrap>
                    <Button type="primary" htmlType="submit" loading={proxyBusy === 'save'}>
                      保存设置
                    </Button>
                    <Button loading={proxyBusy === 'test'} onClick={testProxy}>
                      提取并测试
                    </Button>
                    {proxyConfig?.mode === 'api' && proxyConfig?.cacheCount ? (
                      <Text type="secondary">代理池当前缓存 {proxyConfig.cacheCount} 个 IP</Text>
                    ) : null}
                    {proxyConfig?.cooldownSec > 0 ? (
                      <Tag color="warning">API 不可达，直连冷却中 {proxyConfig.cooldownSec}s 后自动重试</Tag>
                    ) : null}
                  </Space>
                </Form>

                {proxyTest ? (
                  <div style={{ marginTop: 16 }}>
                    {proxyTest.ok ? (
                      <Alert
                        type="success"
                        showIcon
                        message={`代理可用 · 出口 IP ${proxyTest.exitIp} · 延迟 ${proxyTest.latencyMs}ms`}
                        description={proxyTest.proxy ? <span className="mono small">经 {proxyTest.proxy}</span> : null}
                      />
                    ) : (
                      <Alert type="error" showIcon message="代理不可用，本次请求将直连" description={proxyTest.error} />
                    )}
                  </div>
                ) : (
                  <div style={{ marginTop: 16 }}>
                    <Text type="secondary" className="small">
                      登录、注册、保活等上游请求在未单独填写代理时自动走这里；代理失效自动直连，不影响业务稳定性。
                    </Text>
                  </div>
                )}
              </section>
            </div>
          ) : view === 'dashboard' ? (
            <DashboardPage onNavigate={setView} />
          ) : view === 'subscriptions' ? (
            <SubscriptionsPage />
          ) : view === 'nurture' ? (
            <NurturePage />
          ) : view === 'api-docs' ? (
            <ApiDocsPage />
          ) : view === 'cluster-nodes' ? (
            <ClusterSettings mode="nodes" />
          ) : view === 'cluster-commands' ? (
            <ClusterCommandsPage />
          ) : view === 'settings-cluster' ? (
            <ClusterSettings mode="config" />
          ) : view === 'accounts' ? (
            <AccountsPage onOpenImport={() => setCkImportOpen(true)} />
          ) : view === 'settings' ? (
            <div className="view-enter" key="view-settings">
              <section className="card span-2">
                <SectionHeader icon={<SettingOutlined />} title="视频管线参数" />

                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 16 }}
                  message="保存后立即生效，无需重启服务"
                  description="调度类参数在下一次任务调度时读取；日志类参数在下一条日志写入时生效。"
                />

                <Form
                  form={sysForm}
                  layout="vertical"
                  onFinish={saveVideoSettings}
                  disabled={sysBusy === 'save'}
                  className="proxy-form"
                >
                  <div className="advanced-grid">
                    <Form.Item
                      label="换号上限（次）"
                      name="maxSwitchAttempts"
                      className="grid-item"
                      tooltip="生成失败后最多换几个账号尝试；耗尽即判任务失败。范围 1~30"
                    >
                      <InputNumber min={1} max={30} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="无资源等待（分钟）"
                      name="resourceWaitMinutes"
                      className="grid-item"
                      tooltip="没有可用账号或配额时，任务进入「待调度」并等待这么久后自动重试（不算失败）。范围 1~1440"
                    >
                      <InputNumber min={1} max={1440} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="账号冷却（分钟）"
                      name="accountCooldownMinutes"
                      className="grid-item"
                      tooltip="限流/风控类错误后该账号暂停调度的时长。范围 1~10080"
                    >
                      <InputNumber min={1} max={10080} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="额度冷却（分钟）"
                      name="quotaCooldownMinutes"
                      className="grid-item"
                      tooltip="豆包回「额度已用完」时的冷却时长。额度按每天 2 条免费计算，不采信豆包原文里的「12月13日恢复」「本月额度」，所以只做短冷却后重试。范围 1~1440"
                    >
                      <InputNumber min={1} max={1440} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="日志保留条数"
                      name="logLimit"
                      className="grid-item"
                      tooltip="单个任务最多保留多少条运行日志，超出后丢弃最早的。范围 10~200"
                    >
                      <InputNumber min={10} max={200} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="只记关键日志"
                      name="conciseLogs"
                      valuePropName="checked"
                      className="grid-item"
                      tooltip="开启后仅记录关键事件（创建、提交渲染、换号、待调度、成功、失败、重试、取消）；阶段流转与进度更新只进阶段轨迹"
                    >
                      <Switch checkedChildren="精简" unCheckedChildren="完整" />
                    </Form.Item>
                  </div>

                  <div style={{ margin: '4px 0 12px' }}>
                    <Text strong>生成链路</Text>
                    <Text type="secondary" className="small" style={{ marginLeft: 8 }}>
                      选画布链路后新任务改走画布接口（纯 API），进行中的任务不受影响
                    </Text>
                  </div>
                  <div className="advanced-grid">
                    <Form.Item
                      label="链路"
                      name="chain"
                      className="grid-item"
                      tooltip="画布优先（推荐）：先走画布接口，失败自动用对话链路兜底。画布链路：POST /creativity/canvas_workspace/tool/exec（自带无水印直链）。对话链路：POST /chat/completion + ability_type=17（原有稳定链路）"
                    >
                      <Select
                        options={[
                          { value: 'canvas-first', label: '画布优先，失败对话兜底（推荐）' },
                          { value: 'canvas', label: '仅画布链路（canvas tool/exec）' },
                          { value: 'conversation', label: '仅对话链路（chat/completion）' },
                        ]}
                      />
                    </Form.Item>
                  </div>

                  <div style={{ margin: '4px 0 12px' }}>
                    <Text strong>画布链路参数</Text>
                    <Text type="secondary" className="small" style={{ marginLeft: 8 }}>
                      仅在选择画布链路时生效
                    </Text>
                  </div>
                  <div className="advanced-grid">
                    <Form.Item
                      label="画布模型"
                      name="canvasModel"
                      className="grid-item"
                      tooltip="提交参数 use_model，例如 seedance_v2.0"
                    >
                      <Input placeholder="seedance_v2.0" />
                    </Form.Item>
                    <Form.Item
                      label="时长（秒）"
                      name="canvasDuration"
                      className="grid-item"
                      tooltip="提交参数 video_param.duration。范围 1~60"
                    >
                      <InputNumber min={1} max={60} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="比例"
                      name="canvasRatio"
                      className="grid-item"
                      tooltip="提交参数 video_param.ratio"
                    >
                      <Select
                        options={['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].map((v) => ({ value: v, label: v }))}
                      />
                    </Form.Item>
                    <Form.Item
                      label="轮询间隔（秒）"
                      name="canvasPollIntervalSec"
                      className="grid-item"
                      tooltip="画布没有独立进度接口，靠反复拉 doc/get 判断出片。范围 3~120"
                    >
                      <InputNumber min={3} max={120} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="出片超时（秒）"
                      name="canvasPollTimeoutSec"
                      className="grid-item"
                      tooltip="单次尝试等待出片的最长时间。范围 60~3600"
                    >
                      <InputNumber min={60} max={3600} style={{ width: '100%' }} />
                    </Form.Item>
                    <Form.Item
                      label="上送参考图"
                      name="canvasUseRefImage"
                      valuePropName="checked"
                      className="grid-item"
                      tooltip="任务带参考图时是否上传并作为 attachment_type=1 附带"
                    >
                      <Switch checkedChildren="上送" unCheckedChildren="忽略" />
                    </Form.Item>
                    <Form.Item
                      label="上送参考视频"
                      name="canvasUseRefVideo"
                      valuePropName="checked"
                      className="grid-item"
                      tooltip="任务带参考视频时是否上传到 VOD 并作为 attachment_type=3 附带"
                    >
                      <Switch checkedChildren="上送" unCheckedChildren="忽略" />
                    </Form.Item>
                    <Form.Item
                      label="上送参考音频"
                      name="canvasUseRefAudio"
                      valuePropName="checked"
                      className="grid-item"
                      tooltip="任务带参考音频时是否自动用 ffmpeg 封装为 MP4 走参考视频通道（attachment_type=3）上送"
                    >
                      <Switch checkedChildren="上送" unCheckedChildren="忽略" />
                    </Form.Item>
                  </div>

                  <Space size={12} wrap>
                    <Button type="primary" htmlType="submit" loading={sysBusy === 'save'}>
                      保存设置
                    </Button>
                    <Button onClick={loadVideoSettings} disabled={sysBusy === 'save'}>
                      重新读取
                    </Button>
                    {sysDefaults ? (
                      <Button
                        onClick={() => sysForm.setFieldsValue(sysDefaults)}
                        disabled={sysBusy === 'save'}
                      >
                        恢复默认
                      </Button>
                    ) : null}
                  </Space>
                </Form>

                <div style={{ marginTop: 16 }}>
                  <Text type="secondary" className="small">
                    「待调度」表示此刻没有可用账号或配额，任务会按上面的等待时长自动重试；只有连续生成失败达到换号上限才会判为失败。
                  </Text>
                </div>
              </section>
            </div>
          ) : (
            <div className="view-enter" key="view-accounts">
              {sysHealth && ((sysHealth.alerts || []).length > 0 || (sysHealth.execPool?.deadCount || 0) > 0) && (
                <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
                  {(sysHealth.alerts || []).map((al) => (
                    <Alert
                      key={al.code}
                      showIcon
                      type={al.level === 'error' ? 'error' : al.level === 'promo' ? 'info' : 'warning'}
                      message={al.message}
                      action={
                        al.code === 'discounts_found' ? (
                          <Space size={6}>
                            <Button size="small" type="primary" onClick={() => setLedgerKindFilter('discount')}>
                              只看特惠号
                            </Button>
                            <Button size="small" icon={<DownloadOutlined />} onClick={onExportDiscounts}>
                              导出特惠清单
                            </Button>
                          </Space>
                        ) : null
                      }
                    />
                  ))}
                  {(sysHealth.execPool?.deadCount || 0) > 0 && (
                    <Alert
                      showIcon
                      type="warning"
                      message={`视频执行池存在 ${sysHealth.execPool.deadCount} 条历史死信任务记录`}
                      action={
                        <Button size="small" loading={deadClearBusy} icon={<DeleteOutlined />} onClick={onClearDeadTasks}>
                          一键清理死信
                        </Button>
                      }
                    />
                  )}
                </Space>
              )}

              {batchStatus?.regProxy?.lastError ? (
                <Alert
                  showIcon
                  type="warning"
                  style={{ marginBottom: 14 }}
                  message={`注册代理异常（4 号/IP）：${batchStatus.regProxy.lastError}`}
                  description="触发风控需要自动切换代理注册，当前代理池未提取到可用 IP（例如订单数量用完或未启用）。请更新代理配置后重试。"
                  action={
                    <Button size="small" type="primary" onClick={() => setView('proxy')}>
                      前往 IP 代理设置
                    </Button>
                  }
                />
              ) : null}

              <StatsRow
                items={[
                  { value: acctStats?.doubaoTotal ?? 0, label: '账号总数' },
                  { value: acctStats?.doubaoValid ?? 0, label: '会话有效', tone: 'ok' },
                  { value: acctStats?.doubaoInvalid ?? 0, label: '会话失效', warn: true },
                ]}
              />

              <section className="card accounts-card span-2">
                <SectionHeader
                  icon={<TeamOutlined />}
                  title="豆包账号"
                  desc="额度为 Seedance 2.0 Fast 生成额度，每天 0 点重置；只有成功出片才扣减"
                  action={
                    <Space size={8}>
                      <Tooltip
                        title={
                          sysHealth?.nurture
                            ? `今日已养号 ${sysHealth.nurture.nurturedToday}/${sysHealth.nurture.totalAccounts}；风控冷却监听中 ${sysHealth.nurture.watchingRiskCount} 个`
                            : '向活跃账号发一条日常闲聊，保持活跃并检测风控状态'
                        }
                      >
                        <Popconfirm
                          title="确认立即执行一轮养号？（可在账号台账/养号页勾选指定账号批量养号）"
                          okText="确认养号"
                          cancelText="取消"
                          onConfirm={onRunNurtureAll}
                        >
                          <Button loading={nurtureBusy} icon={<ThunderboltOutlined />}>
                            立即养号{sysHealth?.nurture ? ` (${sysHealth.nurture.nurturedToday}/${sysHealth.nurture.totalAccounts})` : ''}
                          </Button>
                        </Popconfirm>
                      </Tooltip>
                      <Popconfirm
                        title="确认全池检测所有有效账号的号型与会员/特惠？耗时较长，建议先勾选指定账号。"
                        okText="确认检测"
                        cancelText="取消"
                        onConfirm={onInspectAllAccounts}
                      >
                        <Button type="primary" ghost loading={inspectBusy}>
                          检测号型/特惠
                        </Button>
                      </Popconfirm>
                      <Button icon={<ImportOutlined />} onClick={() => setCkImportOpen(true)}>
                        导入 CK
                      </Button>
                      <Button icon={<SyncOutlined />} onClick={() => { loadLedger(); loadAccountMeta(); loadSysHealth(); }}>
                        刷新
                      </Button>
                    </Space>
                  }
                />

                <div className="acct-table-wrap">
                    <div className="ledger-toolbar">
                      <Space size={8} wrap>
                        <Input
                          allowClear
                          prefix={<SearchOutlined style={{ color: 'var(--ink-3)' }} />}
                          placeholder="搜手机号 / 账号 / UID"
                          value={ledgerSearch}
                          onChange={(e) => setLedgerSearch(e.target.value)}
                          style={{ width: 260 }}
                        />
                        <Select
                          aria-label="会话筛选"
                          value={ledgerSession}
                          onChange={setLedgerSession}
                          style={{ width: 130 }}
                          options={[
                            { value: '', label: '全部会话' },
                            { value: 'valid', label: '会话有效' },
                            { value: 'invalid', label: '会话无效' },
                          ]}
                        />
                        <Select
                          aria-label="号型与会员筛选"
                          value={ledgerKindFilter}
                          onChange={setLedgerKindFilter}
                          style={{ width: 180 }}
                          options={[
                            { value: '', label: '全部号型 / 会员' },
                            { value: 'doubao', label: '豆包原生号（日2）' },
                            { value: 'lark', label: '飞书号（周1）' },
                            { value: 'discount', label: '🔥 特惠降价（<¥68）' },
                            { value: 'vip', label: '💎 已开会员（2.5）' },
                          ]}
                        />
                      </Space>
                    </div>

                    <Table
                      className="account-table ledger-table"
                      rowKey="key"
                      size="middle"
                      key={phoneFilter || 'all'}
                      dataSource={ledgerVisibleRows}
                      loading={ledgerLoading}
                      scroll={{ x: 1240 }}
                      rowClassName={(r) => `ledger-row ledger-row-${r.platform}${r.raw?.invalid ? ' ledger-row-dead' : ''}`}
                      locale={{
                        emptyText: ledgerKw
                          ? `没有匹配「${ledgerSearch}」的账号`
                          : phoneFilter
                            ? '该手机号下暂无关联账号'
                            : '暂无账号 · 完成一次豆包短信登录后会自动加入列表',
                      }}
                      onChange={(_pagination, filters) => {
                        // 筛选下沉到服务端：只接收筛选值变化，由分页 effect 重新查询
                        setLedgerMethod((filters.method || [])[0] || '');
                        setLedgerWatermark((filters.watermark || [])[0] || '');
                      }}
                      pagination={{
                        current: ledgerPage,
                        pageSize: ledgerPageSize,
                        total: ledgerData.total,
                        showSizeChanger: { getPopupContainer: () => document.body },
                        pageSizeOptions: [20, 50, 100],
                        showQuickJumper: true,
                        showTotal: (total, range) =>
                          `共 ${total} 个账号 · 当前 ${range[0]}-${range[1]}`,
                        onChange: (p, ps) => {
                          setLedgerPage(p);
                          setLedgerPageSize(ps);
                        },
                      }}
                      columns={[
                        {
                          title: '账号',
                          key: 'name',
                          width: 240,
                          render: (_, r) => (
                            <div className="cell-account">
                              <span className="row-avatar" aria-hidden="true">
                                {(r.name || '?').slice(0, 1)}
                              </span>
                              <div className="cell-meta">
                                <span className="cell-name">
                                  {r.name}
                                  {r.platform === 'doubao' && r.accountKind === 'doubao' ? (
                                    <Tag color="blue" className="small">豆包原生</Tag>
                                  ) : r.platform === 'doubao' && r.accountKind === 'lark' ? (
                                    <Tag color="purple" className="small">飞书号</Tag>
                                  ) : null}
                                  {r.platform === 'doubao' && r.raw.invalid ? (
                                    <Tag color="error" className="row-invalid">已失效</Tag>
                                  ) : null}
                                  {Number(r.phoneCount) > 1 ? (
                                    <Tooltip title={`本页同手机号共 ${r.phoneCount} 个账号`}>
                                      <Tag color="blue" className="small">同号 {r.phoneCount}</Tag>
                                    </Tooltip>
                                  ) : null}
                                </span>
                                <span className="row-sub mono">
                                  {r.phone
                                    ? `${r.phone} · UID ···${r.userId ? r.userId.slice(-8) : '——'}`
                                    : `UID ···${r.userId ? r.userId.slice(-8) : '——'}`}
                                </span>
                              </div>
                            </div>
                          ),
                        },
                        {
                          title: '注册 / 入池时间',
                          key: 'createdAt',
                          width: 155,
                          render: (_, r) => {
                            const ts = r.createdAt || r.raw?.createdAt;
                            if (!ts) return <span className="row-sub">—</span>;
                            return (
                              <div className="cell-expiry">
                                <span className="mono" style={{ fontSize: 12 }}>{fmtTime(ts)}</span>
                                <span className="row-sub">{fmtAgo(ts)}</span>
                              </div>
                            );
                          },
                        },
                        {
                          title: '会话',
                          key: 'session',
                          width: 140,
                          render: (_, r) => {
                            const reason = String(r.keepaliveError || '').trim();
                            const dead = r.raw?.invalid || r.sessionLabel === '已失效';
                            const tag = (
                              <Tag
                                color={
                                  r.sessionValid
                                    ? 'success'
                                    : r.sessionLabel === '已失效'
                                      ? 'error'
                                      : 'default'
                                }
                                className="count-tag"
                              >
                                {r.sessionLabel}
                              </Tag>
                            );
                            return (
                              <div className="cell-expiry">
                                {dead && reason ? (
                                  <Tooltip title={`已失效：${reason}（重新登录后自动恢复调度）`}>
                                    {tag}
                                  </Tooltip>
                                ) : (
                                  tag
                                )}
                                {dead ? (
                                  <span className="row-sub" style={{ color: 'var(--danger)' }}>
                                    需重新登录
                                  </span>
                                ) : r.remainingDays !== null && r.remainingDays !== undefined ? (
                                  <span className="row-sub">剩 {r.remainingDays} 天</span>
                                ) : null}
                              </div>
                            );
                          },
                        },
                        {
                          title: (
                            <Tooltip title="Seedance 2.0 Fast 生成额度：按账号登录方式统计周期（验证码直登按自然日），只有成功出片才扣减">
                              <span>额度（Fast）</span>
                            </Tooltip>
                          ),
                          key: 'quota',
                          width: 150,
                          render: (_, r) => {
                            if (r.platform !== 'doubao') return <span className="row-sub">—</span>;
                            const q = r.quota;
                            if (!q) return <span className="row-sub">—</span>;
                            const unit = q.period === 'week' ? '本周' : '今日';
                            if (q.blocked) {
                              return (
                                <Tooltip
                                  title={`${q.blockedReason || '豆包侧已限制该账号提交生成'}${q.blockedUntil ? `；${fmtResetAt(q.blockedUntil, '恢复')}（${fmtTime(q.blockedUntil)}）` : ''}`}
                                >
                                  <div className="cell-quota">
                                    <Tag color="error" className="count-tag">豆包侧受限</Tag>
                                    <span className="row-sub">
                                      本地剩 {q.remaining} 条{q.blockedUntil ? ` · ${fmtResetAt(q.blockedUntil, '恢复')}` : ''}
                                    </span>
                                  </div>
                                </Tooltip>
                              );
                            }
                            if (r.subscription?.isVip) {
                              return (
                                <Tooltip title="已开通付费会员，专供 Seedance 2.5 调度，不消耗于 2.0 Fast">
                                  <div className="cell-quota">
                                    <Tag color="purple" className="count-tag">专供 2.5</Tag>
                                    <span className="row-sub">不占 Fast</span>
                                  </div>
                                </Tooltip>
                              );
                            }
                            const tone = q.remaining <= 0 ? 'error' : q.remaining === 1 ? 'warning' : 'default';
                            return (
                              <Tooltip
                                title={`${q.label}：${q.period === 'week' ? '每自然周' : '每自然日'}上限 ${q.limit} 条，已用 ${q.used} 条${q.inFlight ? `，渲染中 ${q.inFlight} 条（未出片不扣）` : ''}${q.resetAt ? `；${fmtResetAt(q.resetAt, '重置')}` : ''}`}
                              >
                                <div className="cell-quota">
                                  <Tag color={tone} className="count-tag">
                                    {unit} {q.used}/{q.limit}
                                  </Tag>
                                  <span className="row-sub">
                                    剩 {q.remaining} 条{q.inFlight ? ` · 渲染中 ${q.inFlight}` : ''}
                                  </span>
                                </div>
                              </Tooltip>
                            );
                          },
                        },
                        {
                          title: (
                            <Tooltip title="已开通豆包会员自动用于 Seedance 2.5；未开通且包月价低于 ¥68 自动标红特惠">
                              <span>会员 / 特惠</span>
                            </Tooltip>
                          ),
                          key: 'subscription',
                          width: 165,
                          render: (_, r) => {
                            if (r.platform !== 'doubao') return <span className="row-sub">—</span>;
                            const sub = r.subscription;
                            if (!sub) {
                              return (
                                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => onInspectOneAccount(r.accId)}>
                                  检测会员/特惠
                                </Button>
                              );
                            }
                            if (sub.isVip) {
                              return (
                                <div className="cell-expiry">
                                  <Space size={4} wrap>
                                    <Tag color="success" className="count-tag">
                                      💎 {sub.tierName || '会员'} · 2.5专供
                                    </Tag>
                                    {sub.vipRemainingText && (
                                      <Tag color={sub.vipExpiringSoon ? 'warning' : 'blue'} className="count-tag">
                                        {sub.vipRemainingText}
                                      </Tag>
                                    )}
                                  </Space>
                                  <span className="row-sub">
                                    {sub.expiresAtText
                                      ? `到期 ${sub.expiresAtText}`
                                      : sub.expiresAt
                                        ? `至 ${new Date(sub.expiresAt).toLocaleDateString('zh-CN')}`
                                        : '支持 Seedance 2.5'}
                                    {` · 2.5今日 ${sub.v25UsedToday || 0} 条`}
                                  </span>
                                </div>
                              );
                            }
                            if (sub.vipExpired) {
                              return (
                                <div className="cell-expiry">
                                  <Tag color="default" className="count-tag">已到期 · 已回 2.0 池</Tag>
                                  <span className="row-sub">
                                    {sub.expiresAtText ? `到期 ${sub.expiresAtText} · ` : ''}
                                    <Button type="link" size="small" style={{ padding: 0, fontSize: 12 }} onClick={() => onInspectOneAccount(r.accId)}>
                                      续费后重测
                                    </Button>
                                  </span>
                                </div>
                              );
                            }
                            if (sub.hasDiscount) {
                              return (
                                <div className="cell-expiry">
                                  <Tag color="volcano" className="count-tag">
                                    🔥 特惠 ¥{sub.lowestPriceYuan}
                                  </Tag>
                                  <span className="row-sub">
                                    原价 ¥{sub.stdMonthlyYuan || 68} · 建议购买
                                  </span>
                                </div>
                              );
                            }
                            return (
                              <div className="cell-expiry">
                                <Tag className="count-tag">免费 · ¥{sub.stdMonthlyYuan || 68}</Tag>
                                <span className="row-sub">
                                  <Button type="link" size="small" style={{ padding: 0, fontSize: 12 }} onClick={() => onInspectOneAccount(r.accId)}>
                                    重测
                                  </Button>
                                </span>
                              </div>
                            );
                          },
                        },
                        {
                          title: (
                            <Tooltip title="综合会话、近期风控、出片表现与养号活跃度实时评分；悬浮查看最近 5 条定长养号记录与绑定机器">
                              <span>健康度 / 养号</span>
                            </Tooltip>
                          ),
                          key: 'health',
                          width: 170,
                          render: (_, r) => {
                            if (r.platform !== 'doubao') return <span className="row-sub">—</span>;
                            const h = r.health;
                            const n = r.nurture;
                            const logs = Array.isArray(n?.recentLogs) ? n.recentLogs : [];
                            const color = !h ? 'default' : h.level === 'healthy' ? 'success' : h.level === 'subhealthy' ? 'warning' : 'error';
                            const tip = (
                              <div style={{ maxWidth: 280, fontSize: 12 }}>
                                <div>
                                  <strong>当前节点：</strong>{r.boundNodeName || r.boundNodeId || '未绑定'}
                                  {r.boundNodeOnline === false ? '（离线暂停接单）' : ''}
                                </div>
                                {(r.boundNodePublicIp || r.boundNodeLocalIp) && (
                                  <div>
                                    <strong>节点 IP：</strong>
                                    公网 {r.boundNodePublicIp || '—'} / 内网 {r.boundNodeLocalIp || '—'}
                                  </div>
                                )}
                                {r.failoverActive && r.homeNodeName && (
                                  <div><strong>原归属节点：</strong>{r.homeNodeName}（临时托管中，原机上线自动迁回）</div>
                                )}
                                {h?.reasons?.length ? <div><strong>扣分项：</strong>{h.reasons.join('；')}</div> : <div>状态良好，无异常扣分</div>}
                                {logs.length > 0 && (
                                  <div style={{ marginTop: 6, borderTop: '1px solid rgba(255,255,255,0.2)', paddingTop: 4 }}>
                                    <div><strong>最近养号（最多 5 条）：</strong></div>
                                    {logs.slice().reverse().map((lg, idx) => (
                                      <div key={idx}>
                                        {lg.ok ? '✅' : lg.risk ? '🛡️' : '⚠️'} {lg.q || lg.err || '闲聊'} ({fmtAgo(lg.at)})
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            );
                            return (
                              <Tooltip title={tip}>
                                <div className="cell-expiry">
                                  <Tag color={color} className="count-tag">
                                    {h ? `${h.score}分 · ${h.label}` : '未评估'}
                                  </Tag>
                                  <span className="row-sub">
                                    {n?.lastNurtureAt
                                      ? `今日养 ${n.dayCount || 0} 次 · ${fmtAgo(n.lastNurtureAt)}`
                                      : '待养号'}
                                    {r.boundNodeName ? ` · ${r.boundNodeName}` : ''}
                                  </span>
                                </div>
                              </Tooltip>
                            );
                          },
                        },
                        {
                          title: '保活',
                          key: 'keepalive',
                          width: 140,
                          render: (_, r) => {
                            if (r.platform !== 'doubao' || !r.keepaliveEligible) {
                              return <span className="row-sub">—</span>;
                            }
                            const last = Number(r.lastKeepaliveAt) || 0;
                            const next = Number(r.nextDueAt) || 0;
                            const err = r.keepaliveError;
                            return (
                              <div className="cell-expiry">
                                {err ? (
                                  <Tag color="error" className="count-tag">保活异常</Tag>
                                ) : next > Date.now() ? (
                                  <Tag color="processing" className="count-tag">计划中</Tag>
                                ) : (
                                  <Tag className="count-tag">待保活</Tag>
                                )}
                                <span className="row-sub">
                                  {last ? `上次 ${fmtRelTime(last)}` : '尚未保活'}
                                  {next ? ` · 下次 ${fmtRelTime(next)}` : ''}
                                </span>
                              </div>
                            );
                          },
                        },
                        {
                          title: '去水印',
                          key: 'watermark',
                          width: 110,
                          // 筛选在服务端完成（filteredValue 受控），不再对当前页做本地过滤
                          filters: [
                            { text: '已设置', value: 'done' },
                            { text: '未设置', value: 'pending' },
                            { text: '失败', value: 'failed' },
                          ],
                          filteredValue: ledgerWatermark ? [ledgerWatermark] : null,
                          render: (_, r) => {
                            if (r.platform !== 'doubao') return <span className="row-sub">—</span>;
                            const s = r.watermarkStatus;
                            const tag = s === 'done'
                              ? <Tag color="success" className="count-tag">无水印</Tag>
                              : s === 'expired'
                                ? <Tag color="warning" className="count-tag">需重新登录</Tag>
                                : s === 'failed'
                                  ? <Tag color="error" className="count-tag">失败</Tag>
                                  : <Tag className="count-tag">未设置</Tag>;
                            return (
                              <div className="cell-expiry">
                                {tag}
                                {s === 'done' && r.watermarkAt ? (
                                  <span className="row-sub">{fmtRelTime(r.watermarkAt)}</span>
                                ) : null}
                              </div>
                            );
                          },
                        },
                        {
                          title: '登录方式',
                          key: 'method',
                          width: 110,
                          filters: [
                            { text: '验证码登录', value: 'doubao_sms' },
                            { text: '扫码登录', value: 'doubao_qr' },
                            { text: '授权登录', value: 'feishu_auto_doubao' },
                            { text: '历史数据', value: 'unknown' },
                          ],
                          filteredValue: ledgerMethod ? [ledgerMethod] : null,
                          render: (_, r) => (
                            <span className={`method-label method-${r.method || 'unknown'}`}>
                              {methodText(r.method)}
                            </span>
                          ),
                        },
                        {
                          title: '最近登录',
                          key: 'loggedAt',
                          width: 125,
                          sorter: (a, b) =>
                            String(a.loggedAt || '').localeCompare(String(b.loggedAt || '')),
                          render: (_, r) => (
                            <span className="row-sub" title={r.loggedAt ? fmtTime(r.loggedAt) : ''}>
                              {r.loggedAt ? fmtRelTime(r.loggedAt) : '—'}
                            </span>
                          ),
                        },
                        {
                          title: '操作',
                          key: 'actions',
                          width: 220,
                          render: (_, r) => (
                            <div className="row-actions">
                              <Tooltip title="用该账号的网页会话确认新二维码，产出新设备会话并入库">
                                <Button
                                  size="small"
                                  icon={<QrcodeOutlined />}
                                  loading={ckScanBusy === r.raw.id}
                                  onClick={() => onScanByCk(r.raw.id)}
                                >
                                  代扫
                                </Button>
                              </Tooltip>
                              <Tooltip title="重新设置无水印 + 合规承诺">
                                <Button
                                  size="small"
                                  icon={<SafetyCertificateOutlined />}
                                  loading={wmBusy === r.raw.id}
                                  onClick={() => onWatermarkApply(r.raw.id)}
                                >
                                  设置
                                </Button>
                              </Tooltip>
                              <Popconfirm
                                title="移除账号"
                                description="只从列表移除，不删除 Cookie 文件"
                                okText="移除"
                                cancelText="取消"
                                onConfirm={() => onDeleteAccount(r.raw.id)}
                              >
                                <Button
                                  size="small"
                                  danger
                                  icon={<DeleteOutlined />}
                                  aria-label="移除账号"
                                />
                              </Popconfirm>
                            </div>
                          ),
                        },
                      ]}
                    />
                  </div>
              </section>

            </div>
          )}

          <footer className="footer">
            账号管理工具
          </footer>
        </main>

        {/* 低频工具弹窗：目录批量 CK 导入，主界面只保留触发按钮 */}
        <Modal
          title="目录批量 CK 导入"
          open={ckImportOpen}
          onCancel={() => setCkImportOpen(false)}
          footer={null}
          destroyOnClose
          width={560}
        >
          <p className="small" style={{ color: 'var(--ink-3)', margin: '0 0 12px' }}>
            扫描目录下所有 doubao_*.json，逐条验活，只入库有效会话；串行执行、用完即关。
          </p>
          <Input
            allowClear
            placeholder="留空 = 默认 runtime/cookies；可填其它目录绝对路径"
            value={dirImpDir}
            onChange={(e) => setDirImpDir(e.target.value)}
            disabled={dirImpBusy}
          />
          <div style={{ marginTop: 14 }}>
            {dirImpBusy ? (
              <Button danger icon={<PauseCircleFilled />} onClick={onDirImportStop}>停止</Button>
            ) : (
              <Button type="primary" icon={<ImportOutlined />} onClick={onDirImportStart}>开始导入</Button>
            )}
          </div>
          {dirImp && (dirImp.total > 0 || dirImp.running) && (
            <div style={{ marginTop: 16 }}>
              <Progress
                percent={dirImp.total ? Math.round((dirImp.done / dirImp.total) * 100) : 0}
                status={dirImp.running ? 'active' : (dirImp.failed ? 'exception' : 'success')}
                size="small"
              />
              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', marginTop: 8, fontSize: 13 }}>
                <span>进度：{dirImp.done}/{dirImp.total}</span>
                <span style={{ color: 'var(--ok-color, #52c41a)' }}>有效入库：{dirImp.valid || 0}</span>
                <span>合并：{dirImp.dup || 0}</span>
                <span style={{ color: 'var(--warn-color, #faad14)' }}>失效：{dirImp.invalid || 0}</span>
                <span>失败：{dirImp.failed || 0}</span>
              </div>
              {!!dirImp.logs?.length && (
                <div
                  style={{
                    marginTop: 8, maxHeight: 140, overflow: 'auto', fontSize: 12,
                    background: 'var(--ink-0)', padding: 8, borderRadius: 6, whiteSpace: 'pre-wrap',
                  }}
                >
                  {dirImp.logs.slice(-20).join('\n')}
                </div>
              )}
            </div>
          )}
        </Modal>

        {view !== 'batch' && batchStatus && (batchStatus.running || batchStatus.total > 0) ? (
          <button
            type="button"
            className={`batch-float ${batchStatus.running ? 'is-running' : ''}`}
            onClick={() => setView('batch')}
            aria-label="查看批量导入进度"
          >
            <ProgressRing
              size={40}
              stroke={5}
              percent={batchStatus.total
                ? Math.round(((batchStatus.done || 0) + (batchStatus.failed || 0)) / batchStatus.total * 100)
                : 0}
            />
            <span className="batch-float-text">
              <span className="batch-float-title">批量导入</span>
              <span className="batch-float-sub">
                {batchStatus.done || 0} 成功 · {batchStatus.failed || 0} 失败 · {batchStatus.pending || 0} 排队
              </span>
            </span>
          </button>
        ) : null}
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
        <List
          className="account-list"
          dataSource={accounts || []}
          rowKey={(item) => item.secUid || item.index}
          renderItem={(item) => (
            <List.Item
              className="account-item"
              onClick={() => onChooseAccount(item.index)}
              actions={[<span className="account-index mono" key="idx">#{item.index}</span>]}
            >
              <span className="account-avatar">
                {item.avatar ? <img src={item.avatar} alt="" /> : (item.name || '?').slice(0, 1)}
              </span>
              <List.Item.Meta
                title={<span className="account-name">{item.name}</span>}
                description={<span className="account-type">{item.type}账号</span>}
              />
            </List.Item>
          )}
        />
        <Button block size="large" onClick={cancelSelect} className="sheet-cancel">
          取消
        </Button>
      </Modal>

      <Modal
        title="修改登录密码"
        open={pwdOpen}
        onCancel={() => { setPwdOpen(false); pwdForm.resetFields(); }}
        onOk={async () => {
          try {
            const vals = await pwdForm.validateFields();
            if (vals.newPassword !== vals.confirmPassword) {
              message.error('两次输入的新密码不一致');
              return;
            }
            setPwdBusy(true);
            await callApi('/api/auth/change-password', {
              oldPassword: vals.oldPassword,
              newPassword: vals.newPassword,
            });
            message.success('密码修改成功');
            setPwdOpen(false);
            pwdForm.resetFields();
          } catch (e) {
            if (e && e.message) message.error(e.message);
          } finally {
            setPwdBusy(false);
          }
        }}
        confirmLoading={pwdBusy}
        okText="确认修改"
        cancelText="取消"
        destroyOnClose
      >
        <Form form={pwdForm} layout="vertical">
          <Form.Item name="oldPassword" label="原密码" rules={[{ required: true, message: '请输入原密码' }]}>
            <Input.Password placeholder="请输入原密码" />
          </Form.Item>
          <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: '请输入新密码' }, { min: 6, message: '至少 6 位' }]}>
            <Input.Password placeholder="至少 6 位" />
          </Form.Item>
          <Form.Item name="confirmPassword" label="确认新密码" rules={[{ required: true, message: '请再次输入新密码' }]}>
            <Input.Password placeholder="请再次输入新密码" />
          </Form.Item>
        </Form>
      </Modal>
    </Layout>
  );
}

export default function App() {
  const { message } = AntApp.useApp();
  const [authState, setAuthState] = useState({ checking: true, user: null });

  useEffect(() => {
    let alive = true;
    fetch('/api/auth/me')
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        setAuthState({ checking: false, user: d?.authenticated ? d.user : null });
      })
      .catch(() => {
        if (alive) setAuthState({ checking: false, user: null });
      });

    const onExpired = () => {
      setAuthState((prev) => {
        if (prev.user) message.warning('登录会话已失效，请重新登录');
        return { checking: false, user: null };
      });
    };
    window.addEventListener('qora-auth-expired', onExpired);
    return () => {
      alive = false;
      window.removeEventListener('qora-auth-expired', onExpired);
    };
  }, [message]);

  useEffect(() => {
    if (!authState.checking && !authState.user) {
      if (window.location.hash !== '#sys-login') {
        window.history.replaceState(null, '', '#sys-login');
      }
    }
  }, [authState.checking, authState.user]);

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch { /* ignore */ }
    setAuthState({ checking: false, user: null });
    window.history.replaceState(null, '', '#sys-login');
    message.info('已退出登录');
  };

  if (authState.checking) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b' }}>
        正在校验登录态…
      </div>
    );
  }

  if (!authState.user) {
    return (
      <LoginPage
        onSuccess={(user) => {
          if (window.location.hash === '#sys-login' || !window.location.hash) {
            window.history.replaceState(null, '', '#accounts');
          }
          setAuthState({ checking: false, user });
        }}
      />
    );
  }

  return <MainWorkspace authUser={authState.user} onLogout={handleLogout} />;
}
