# 独立版本控制中心（release-server）部署指南

`release-server` 是一个**零外部依赖**（仅需 Node.js 18+）的独立轻量服务：
- 不接收视频任务、不绑定任何豆包/飞书账号、不运行 Chrome/Python、不参与集群调度；
- 安装包全部托管在**雨云 OSS**（`cn-nb2.rains3.com/qora1/doubao-releases/...`），版本中心仅存版本元数据与节点升级进度；
- 配置了雨云 OSS AK/SK 后，每次云工作机拉包时自动动态签发 30 分钟新直链，永不过期。

## 1. 部署到单独的机器（Windows / Linux 通用）

1. 将整个 `release-server/` 文件夹复制到你的版本控制专用服务器（如 `C:\doubaoReleaseServer` 或 `/opt/doubao-release-server`）。
2. 复制 `config.example.json` 为 `config.json`，填写：
   - `port`：默认 `3780`（请在防火墙/阿里云安全组放行 `3780` 端口）
   - `apiToken`：云工作机 `DoubaoUpdater` 通信密钥（随机 32 位字符串）
   - `adminToken`：管理员面板与本地 `publish-release.mjs` 发版密钥
   - `oss`：填入雨云 OSS 的 `endpoint / region / bucket / accessKey / secretKey`（与 `doubao-web-mcp/oss-config.json` 一致）
3. 启动服务：
   ```bash
   node server.js
   ```
4. 浏览器打开 `http://<版本中心IP>:3780/`，输入 `adminToken` 即可查看所有云机版本与一键回滚。

## 2. 本地一键打包 + 上传雨云 OSS + 发布新版本

在本地开发机 `G:\原创经济科普\catcup\doubaoLogin` 目录执行：

```bash
node tools/publish-release.mjs \
  --version 1.0.1 \
  --notes "修复 OSS 证书与集群调度优化" \
  --server http://<版本中心IP>:3780 \
  --token <你的adminToken>
```

可选参数：
- `--nodes AlibabaCloud-BJ-02`：仅灰度推送给指定节点，验证无误后在版本中心面板点「灰度转全量」
- `--force`：紧急止血模式，跳过等待在途任务立即强停升级
- `--skip-build`：跳过前端 `npm run build`（仅改后端/Python 时加速打包）

## 3. 在每台云工作机安装自动更新守护进程（DoubaoUpdater）

1. 在云机 `C:\doubaoLogin\runtime\updater-config.json` 写入：
   ```json
   {
     "enabled": true,
     "releaseServerUrl": "http://<版本中心IP>:3780",
     "apiToken": "<与版本中心一致的apiToken>",
     "pollIntervalSec": 60,
     "drainTimeoutSec": 1200
   }
   ```
2. 在云机管理员 PowerShell 执行注册常驻计划任务：
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\doubaoLogin\updater\install-windows-task.ps1
   ```
   此后该云机每 60 秒自动向版本中心检测新版本：发现更新 → 下载校验 SHA256 → 优雅排空在途任务 → 备份旧版 → 覆盖代码 + 环境依赖自检补齐 → 重启 3 大服务 → 30 秒健康自检 → **通过即自动删除旧版本与安装包，失败自动回滚旧版本**！
