@echo off
chcp 65001 >nul
title DoubaoLogin Server :3001
cd /d "%~dp0node-app\server"
node index.js
echo.
echo [server stopped] press any key to close
pause >nul
