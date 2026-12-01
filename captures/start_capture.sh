#!/usr/bin/env bash
# 一键启动飞书抓包链路（雷电14 / Android14 / houdini ARM64）
# 用法: bash start_capture.sh [option]
#   start  - 启动全部（默认）
#   hook   - 仅给当前飞书进程注入 TLS 绕过
#   stop   - 停止全部并还原模拟器
set -u

ADB="/f/leidian/LDPlayer14/adb.exe"
# 目标模拟器：环境可能同时出现 emulator-5554 与 127.0.0.1:5555，
# 显式指定避免 "more than one device/emulator"。可用 DEV 环境变量覆盖。
DEV="${DEV:-emulator-5554}"
A="$ADB -s $DEV"
PY="/c/Users/49321/.workbuddy/binaries/python/versions/3.13.12/python.exe"
FRIDA="/c/Users/49321/.workbuddy/binaries/python/versions/3.13.12/Scripts/frida.exe"
DIR="G:/原创经济科普/catcup/doubaoLogin/captures"
BRIDGE="$DIR/sni_connect_bridge.py"
HOOK="$DIR/frida_ssl_new_bypass.js"
ACTION="${1:-start}"

case "$ACTION" in
  hook)
    PID=$("$A" shell 'ps -A' | grep -i "com.ss.android.lark$" | awk '{print $2}' | head -1)
    if [ -z "$PID" ]; then echo "飞书未运行"; exit 1; fi
    echo "注入 PID=$PID"
    "$FRIDA" -D "$DEV" -p "$PID" --realm emulated -l "$HOOK"
    ;;
  stop)
    "$A" shell 'iptables -t nat -D OUTPUT -p tcp -d 127.0.0.1 -j RETURN' 2>/dev/null
    "$A" shell 'iptables -t nat -D OUTPUT -p tcp --dport 443 -j REDIRECT --to-ports 9443' 2>/dev/null
    "$A" shell 'iptables -t nat -D OUTPUT -p tcp --dport 80 -j REDIRECT --to-ports 9080' 2>/dev/null
    "$A" shell 'iptables -D OUTPUT -p udp --dport 443 -j DROP' 2>/dev/null
    "$A" shell 'settings put global http_proxy :0' 2>/dev/null
    "$A" reverse --remove-all 2>/dev/null
    pkill -f sni_connect_bridge 2>/dev/null
    pkill -f mitmweb 2>/dev/null
    echo "已停止并还原"
    ;;
  start)
    echo "1/4 端口转发"
    "$A" reverse tcp:9443 tcp:8443
    "$A" reverse tcp:9080 tcp:9080
    "$A" reverse tcp:8888 tcp:8888

    echo "2/4 透明代理规则"
    "$A" shell 'iptables -t nat -A OUTPUT -p tcp -d 127.0.0.1 -j RETURN'
    "$A" shell 'iptables -t nat -A OUTPUT -p tcp --dport 443 -j REDIRECT --to-ports 9443'
    "$A" shell 'iptables -t nat -A OUTPUT -p tcp --dport 80 -j REDIRECT --to-ports 9080'
    "$A" shell 'iptables -A OUTPUT -p udp --dport 443 -j DROP'

    echo "3/4 启动 mitmweb(http://127.0.0.1:8081) 与 SNI 桥（请另开终端）"
    echo "   mitmweb --listen-host 127.0.0.1 --listen-port 8888 --web-host 127.0.0.1 --web-port 8081"
    echo "   python \"$BRIDGE\""

    echo "4/4 给飞书注入 TLS 绕过"
    PID=$("$A" shell 'ps -A' | grep -i "com.ss.android.lark$" | awk '{print $2}' | head -1)
    if [ -n "$PID" ]; then
      "$FRIDA" -D "$DEV" -p "$PID" --realm emulated -l "$HOOK"
    else
      echo "飞书未运行，启动后再执行: bash start_capture.sh hook"
    fi
    ;;
  *)
    echo "用法: bash start_capture.sh {start|hook|stop}"
    ;;
esac
