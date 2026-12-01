# douBaoLogin

豆包 / 飞书登录台：短信验证码登录、飞书接码登录后自动授权豆包，自动保存 Cookie、会话记录与多账号保活。

## 功能

- **豆包手机验证码登录**：发送验证码 → 校验 → 选号 → 登录，签名由浏览器 SDK 通道自动补全
- **飞书验证码登录**：接码登录飞书后自动完成豆包账号授权与绑定
- **会话配额**：同一手机号最多 1 个豆包账号 + 29 个飞书账号，超限拒绝并提示原因
- **会话记录**：按手机号 / 平台 / 账号 / 登录方式归类，所有登录记录保留
- **账号保活**：过期时间监控、sessionid 滑动续期、飞书令牌 DPoP 续签
- **Web 界面**：React + Vite + Ant Design 5，Apple 风格玻璃拟态，支持桌面 / 移动端

## 目录结构

```
doubao_login.py / doubao_login_gui.py   早期 Python 实现（保留）
node-app/server/                        Express API、登录协议、会话与保活
node-app/web/src/                       React 前端
captures/                               抓包分析脚本（frida / mitmproxy 辅助）
```

## 运行

```bash
# 后端（默认 http://localhost:3001）
cd node-app/server && npm install && node index.js

# 前端开发模式
cd node-app/web && npm install && npm run dev

# 前端生产构建（由后端静态托管）
cd node-app/web && npm run build
```

浏览器签名通道需要本机 Chrome 并开启 CDP（默认端口 9334）。

## 安全说明

`.gitignore` 已排除所有运行时凭据：Cookie、飞书会话密钥、账号数据、登录记录、
抓包数据（`.mitm`）、浏览器配置文件与截图。**请勿将这些文件提交到公开仓库**——
它们包含真实登录态，泄露会导致账号被盗。
