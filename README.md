# douBaoLogin

豆包 / 飞书登录台：短信验证码登录、飞书接码登录后自动授权豆包，自动保存 Cookie、会话记录与多账号保活。

**存储：PostgreSQL**（复用 doubaoFast 的远程实例 `152.175.227.134:5432/qoraFast`，
所有表带 `dl_` 前缀隔离；可用环境变量 `DB_URL` + `DB_PASSWORD` 覆盖连接）。
原 SQLite（doubao_login.db）已迁入，迁移脚本 `node-app/server/migrate-sqlite-to-pg.js`。

## 功能

- **豆包手机验证码登录**：发送验证码 → 校验 → 选号 → 登录，签名由浏览器 SDK 通道自动补全
- **飞书验证码登录**：接码登录飞书后自动完成豆包账号授权与绑定
- **会话配额**：同一手机号最多 29 个豆包账号 + 29 个飞书账号（豆包按「每个飞书号各授权 1 个」计），超限拒绝并提示原因
- **生成配额（Seedance 2.0 Fast）**：按账号登录方式区分——豆包手机验证码直登每天 2 条、飞书授权扫码每周 1 条；
  调度前识别类型并预占额度，达上限自动暂停该账号，失败不占额度。详见 `docs/视频生成配额-20261203.md`
- **会话记录**：按手机号 / 平台 / 账号 / 登录方式归类，所有登录记录保留
- **账号保活**：过期时间监控、sessionid 滑动续期、飞书令牌 DPoP 续签
- **视频生成任务看板**：八阶段（排队 → 脚本生成 → 分镜/素材准备 → 视频生成 → 后期处理 → 审核 → 完成 / 失败）追踪，
  记录提交人、提示词、素材、模型参数、预计/实际耗时、缩略图与产物；支持审核通过/驳回、失败重试、取消、删除。
  列表按需加载：首屏只请求首批（12 条，服务端单页上限 50），滚动接近底部或点「加载更多」追加下一批；
  搜索 / 状态 / 阶段 / 提交人筛选全部下沉到服务端（搜索 300ms 防抖），加载中、空数据、失败重试、已加载全部四类状态齐全
- **生成阶段出口自动去水印**：任务从「视频生成」流转到后期/审核前自动执行，产出独立 `_clean.mp4`，
  不覆盖原片、不改编码与格式；通道与结果写入任务日志和详情，失败默认放行并标注（strict 时阻断）
- **Web 界面**：React + Vite + Ant Design 5，Apple 风格玻璃拟态，支持桌面 / 移动端

## 目录结构

```
doubao_login.py / doubao_login_gui.py   早期 Python 实现（保留）
node-app/server/                        Express API、登录协议、会话与保活
node-app/server/video-tasks.js          视频任务阶段机（阶段流转 / 进度 / 日志 / 审核 / 重试）
node-app/server/video-quota.js          按登录方式区分的生成配额（识别 / 预占 / 确认 / 释放）
node-app/server/video-dewatermark.js    生成阶段出口去水印步骤（输入/输出/触发/异常处理的显式契约）
node-app/web/src/VideoTasks.jsx         视频任务列表视图（筛选、详情抽屉、新建任务、配额概览）
node-app/web/src/ui.jsx                 跨视图共享的页头 / 统计芯片 / 区块头
node-app/server/test-video-tasks.js     任务模块单测（node test-video-tasks.js）
node-app/server/test-video-quota.js     生成配额单测（node test-video-quota.js）
node-app/server/test-video-dewatermark.js  去水印步骤单测（node test-video-dewatermark.js）
node-app/web/src/                       React 前端
runtime/cookies/                        豆包 Cookie 凭据（按账号文件归档）
runtime/devices/                        飞书网页注册设备身份文件
runtime/snapshots/                      JSON 导出兼容快照（不作为数据源）
runtime/archive-manifest.json           文件归档清单（记录原路径，可回滚）
captures/                               抓包分析脚本（frida / mitmproxy 辅助）
```

Cookie 目录可用环境变量 `COOKIE_DIR` 覆盖；未设置时默认 `runtime/cookies`。
快照与设备文件固定落在 `runtime/`，由服务端读写，请勿手工删除。

## 运行

```bash
# 后端（默认 http://localhost:3001）
cd node-app/server && npm install && node index.js

# 前端开发模式
cd node-app/web && npm install && npm run dev

# 前端生产构建（由后端静态托管）
cd node-app/web && npm run build

# 视频任务：写入覆盖全部 8 个阶段的示例数据（--reset 可清空重建）
cd node-app/server && npm run seed:video-tasks

# 视频任务 / 生成配额模块单测
cd node-app/server && node test-video-tasks.js && node test-video-quota.js

# 生成阶段出口去水印步骤单测（WM_E2E=1 可加跑真实下载）
cd node-app/server && npm run test:video-dewatermark
```

### 生成配额契约（Seedance 2.0 Fast）

| 账号登录方式（`login_method`） | 周期 | 上限 |
| --- | --- | --- |
| `doubao_sms`（豆包手机验证码直登） | 每个自然日 | 2 条 |
| `feishu_auto_doubao` / `feishu_qr`（飞书授权扫码） | 每个自然周（周一 00:00 重置） | 1 条 |
| 其它 / 未分类 | 每个自然周（从严，不猜） | 1 条 |

- 只对 `task.model = seedance_v2.0`（前端显示 Seedance 2.0 Fast）生效；mini / std / 2.5 不占额度。
- 周期按 `VIDEO_QUOTA_TIMEZONE`（默认 `Asia/Shanghai`）计算。
- 台账 `dl_video_quota_ledger` 记录 `reserved → success / released`：调度前原子预占，失败释放，崩溃残留按
  `VIDEO_QUOTA_RESERVE_TTL_MS`（默认 30 分钟）作废旧预留；达上限的账号自动退出候选，不再被调度。
- 接口：`GET /api/video-quota/status`（可按 `accountId` 过滤）、`GET /api/video-quota/ledger`。
- 上限可用 `VIDEO_QUOTA_SMS_DAILY_LIMIT` / `VIDEO_QUOTA_FEISHU_WEEKLY_LIMIT` / `VIDEO_QUOTA_UNKNOWN_WEEKLY_LIMIT` 覆盖。

### 生成阶段出口去水印契约

- **输入**：`vid`、`conversationId`（必填）；`account`、`sourcePath`、`outputPath`、`fallbackApi`、`keySeed`、`timeoutMs`（默认 180s）、`strict`（默认 false）可选。元数据优先取调用方传入，其次任务 `params.extra`，最后 `accountId`。
- **输出**：`applied / clean / channel / outputPath / sourcePath / elapsedMs / error`。`channel` 为 `get_without_watermark`、`fallback_api+AES`、`original` 或 `skipped`。结果回写 `params.extra.watermark` 与任务日志，成功时替换 `outputUrl` 为 `/media/<taskKey>_clean.mp4`。
- **触发时机**：任务从 `generating` 流转到 `post` / `review` 之前，由 `advance` 与 `stage` 两个路由统一触发；也可 `POST /api/video-tasks/:id/dewatermark` 手动重跑。没有 vid/会话 ID 的历史任务直接跳过，不追溯。
- **异常处理**：任一级失败只记日志并继续降级；全部失败时保留原片、写入 error 后放行，`strict=true` 时返回 400 阻断。子进程超时自动 kill，输出必须通过 `ftyp` 头与 10KB 校验。原文件只读，输出独立 `_clean.mp4`，编码/格式/分辨率不变。
- 完整契约也可从 `GET /api/video-tasks/meta` 的 `dewatermark` 字段读取。

浏览器签名通道需要本机 Chrome 并开启 CDP（默认端口 9334）。

## 安全说明

`.gitignore` 已排除 `runtime/` 整个目录（Cookie、设备身份、账号快照、登录记录），
以及根目录下历史遗留的 `doubao_com*.json` / `doubao_reauth_*.json` /
`feishu_web_device_*.txt` / `acc.json`、抓包数据（`.mitm`）、浏览器配置文件与截图。
**请勿将这些文件提交到公开仓库**——它们包含真实登录态，泄露会导致账号被盗。
