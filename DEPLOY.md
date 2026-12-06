# DoubaoLogin 多机集群部署与文件目录说明

> 适用系统：Alibaba Cloud Linux 4 / RHEL 9 / CentOS Stream 9（生产节点）及 Windows（主力节点）。  
> 架构特点：多机共享同一套 PostgreSQL 数据库；新节点启动自动入库为「待启用」状态，在控制台启用后即可参与统一调度与养号巡检。

---

## 一、目录与文件存储位置

### 1. 远程 Linux 服务器（默认部署根路径：`/opt/doubaoLogin`）

| 路径 | 用途说明 |
|---|---|
| `/opt/doubaoLogin/` | 项目代码根目录 |
| `/opt/doubaoLogin/node-app/server/` | Node.js 后端主服务（`index.js`、`video-exec-pool.js`、`cluster-manager.js`、`cluster-scheduler.js` 等） |
| `/opt/doubaoLogin/node-app/web/dist/` | 前端生产构建静态产物（由 `index.js` 直接托管访问） |
| `/opt/doubaoLogin/node-app/runtime/node-id.json` | **本机集群节点唯一 ID**（首次启动自动生成并持久化，重启不变） |
| `/opt/doubaoLogin/node-app/runtime/internal-token.txt` | 本机 CLI（如 `sms_login_native.js`）调用本地 API 的内部鉴权令牌 |
| `/opt/doubaoLogin/node-app/runtime/cookies/` | 本机登录账号 Cookie JSON 落盘目录 |
| `/opt/doubaoLogin/node-app/runtime/sms-platform.json` | 接码平台配置持久化文件 |
| `/opt/doubaoLogin/doubao-web-mcp/` | Python 视频生成、纯 HTTP 养号（`chat_nurture_cli.py`）与画布签名服务（`canvas-sign/sign-server.mjs`） |
| `/opt/doubaoLogin/doubao-web-mcp/oss-config.json` | 雨云 OSS（S3 兼容）上传配置 |
| `/opt/doubaoLogin/doubao-web-mcp/risk-debug/` | 风控原始响应抓包目录（每日自动清理 3 天前文件） |
| `/opt/doubaoLogin/doubao_output/.gen/` | 视频执行池队列（`queue/`、`_running/`、`_done/`、`_dead/`、`exec-pool-heartbeat.json`） |
| `/etc/systemd/system/doubao-sign.service` | 画布签名服务（端口 `3009`）systemd 单元 |
| `/etc/systemd/system/doubao-exec-pool.service` | 视频执行池守护进程 systemd 单元 |
| `/etc/systemd/system/doubao-server.service` | 主服务（端口 `3001`）systemd 单元 |
| `/swapfile` | 2GB 虚拟内存交换文件 |

### 2. PostgreSQL 共享数据库核心表（`dl_` 前缀）

| 表名 | 存储内容 |
|---|---|
| `dl_users` / `dl_user_sessions` | 控制台登录账号（`scrypt` 加盐密文）与会话令牌（`SHA-256` 摘要） |
| `dl_cluster_nodes` | 集群节点注册信息、在线心跳、启用开关、单机并发/账号上限、Leader 标志 |
| `dl_node_commands` | 跨机定向操作指令队列（自动清理 7 天前已完成记录） |
| `dl_doubao_accounts` | 豆包账号 Cookie、归属节点（`bound_node_id` / `home_node_id`）、临时托管标记（`failover_active`） |
| `dl_video_tasks` | 视频生成任务、状态轨迹、分配节点与执行租约（`lease_until`） |
| `dl_video_quota_ledger` / `dl_video_quota_blocks` | 2.0 Fast 配额流水与风控/额度冷却封锁表 |
| `dl_settings` | 动态集群配置（`cluster_config`）、账号画像（`account_profiles`）、养号状态（`nurture_state`）、健康统计（`account_health_stats`） |

---

## 二、Linux 服务器全新部署步骤（Alibaba Cloud Linux 4）

### 1. 基础环境与 Swap 安装

```bash
# 1) 创建 2G Swap（小内存机器防止 OOM）
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

# 2) 安装基础工具与 Python 依赖
dnf install -y git tar gzip python3-pip curl
ln -sf /usr/bin/python3 /usr/bin/python
pip3 install -i https://pypi.tuna.tsinghua.edu.cn/simple aiohttp boto3 requests pycryptodome

# 3) 安装 Node.js 22 LTS
curl -fsSL https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz -o /tmp/node.tar.xz
tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
rm -f /tmp/node.tar.xz
```

### 2. 拉取代码并安装 Node 依赖

```bash
mkdir -p /opt/doubaoLogin/node-app/runtime /opt/doubaoLogin/doubao_output/.gen
# 将仓库代码与构建好的 node-app/web/dist 放入 /opt/doubaoLogin 后执行：
npm config set registry https://registry.npmmirror.com
cd /opt/doubaoLogin/node-app/server && npm ci --omit=dev
cd /opt/doubaoLogin/doubao-web-mcp/canvas-sign && npm ci --omit=dev
```

*(如果需要在本机重新构建前端：)*
```bash
cd /opt/doubaoLogin/node-app/web && npm install && npm run build
```

### 3. 配置三大 systemd 常驻服务

1. **`/etc/systemd/system/doubao-sign.service`**（端口 `3009`）：
```ini
[Unit]
Description=Doubao Canvas Sign Server (3009)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/doubaoLogin/doubao-web-mcp/canvas-sign
ExecStart=/usr/local/bin/node /opt/doubaoLogin/doubao-web-mcp/canvas-sign/sign-server.mjs
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

2. **`/etc/systemd/system/doubao-exec-pool.service`**：
```ini
[Unit]
Description=Doubao Video Exec Pool Daemon
After=network.target doubao-sign.service

[Service]
Type=simple
WorkingDirectory=/opt/doubaoLogin/node-app/server
ExecStart=/usr/local/bin/node /opt/doubaoLogin/node-app/server/video-exec-pool.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
Environment=DOUBAO_PYTHON=/usr/bin/python3

[Install]
WantedBy=multi-user.target
```

3. **`/etc/systemd/system/doubao-server.service`**（端口 `3001`，可通过 `CLUSTER_NODE_NAME` 自定义节点显示名）：
```ini
[Unit]
Description=Doubao Login & Cluster Control Server (3001)
After=network.target doubao-sign.service doubao-exec-pool.service

[Service]
Type=simple
WorkingDirectory=/opt/doubaoLogin/node-app/server
ExecStart=/usr/local/bin/node /opt/doubaoLogin/node-app/server/index.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=DOUBAO_PYTHON=/usr/bin/python3
Environment=CLUSTER_NODE_NAME=AlibabaCloud-BJ-01

[Install]
WantedBy=multi-user.target
```

启动并设置开机自启：
```bash
systemctl daemon-reload
systemctl enable doubao-sign doubao-exec-pool doubao-server
systemctl start doubao-sign doubao-exec-pool doubao-server
```

### 4. 防火墙与安全组放行
```bash
firewall-cmd --permanent --add-port=3001/tcp
firewall-cmd --reload
```
> [!IMPORTANT]
> 云服务器（如阿里云 ECS）还需在控制台 **安全组 → 入方向** 放行 TCP 端口 **`3001`**，外网才可访问控制台页面。

---

## 三、日常运维与常用命令

```bash
# 查看三大服务运行状态
systemctl status doubao-sign doubao-exec-pool doubao-server

# 重启主服务 / 执行池 / 签名服务
systemctl restart doubao-server
systemctl restart doubao-exec-pool

# 查看实时日志
journalctl -u doubao-server -f
journalctl -u doubao-exec-pool -n 50 --no-pager

# 本机健康检查（免鉴权）
curl -sS http://127.0.0.1:3001/api/system/health
```

### 新节点接入与账号安全
- 新服务器启动后会在 15 秒内自动注册进 **「系统设置 → 集群与调度」**，默认处于 **「待启用（静默）」**，在页面手动打开 **启用开关** 后即可绑定账号并接单。
- 首次访问控制台会自动跳转至 `#sys-login` 登录页；初始管理员账号创建后建议在右上角菜单中及时修改密码。
