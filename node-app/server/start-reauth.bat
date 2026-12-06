@echo off
rem 一键启动：API 服务 + 暂停保活巡检 + 启动全量重授权
rem 用法：双击运行，或在 cmd 里执行。窗口保持打开即可持续授权。
chcp 65001 >nul
cd /d %~dp0

echo [1/3] 启动豆包登录 API（3001 端口）...
start "DoubaoAPI" /min cmd /c "node index.js"

echo [2/3] 等待服务就绪...
:wait
timeout /t 3 >nul
curl -s -m 3 -o nul http://localhost:3001/health
if errorlevel 1 goto wait

echo [3/3] 暂停保活巡检 + 启动全量重授权...
curl -s -X POST http://localhost:3001/api/keepalive/pause
echo.
curl -s -X POST http://localhost:3001/api/reauth/start -H "Content-Type: application/json" -d "{\"concurrency\":4}"
echo.
echo.
echo 已启动。进度查询：浏览器打开 http://localhost:5173 或执行
echo   curl http://localhost:3001/api/reauth/status
echo 停止任务：curl -X POST http://localhost:3001/api/reauth/stop
echo 完成授权后恢复保活：curl -X POST http://localhost:3001/api/keepalive/resume
pause
