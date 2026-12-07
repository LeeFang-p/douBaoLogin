#!/usr/bin/env bash
set -euo pipefail

# DoubaoLogin 生产 Linux 节点一键部署/更新脚本
# 用法：bash /opt/doubaoLogin/deploy-linux.sh

APP_DIR="${APP_DIR:-/opt/doubaoLogin}"
REPO_URL="${REPO_URL:-https://github.com/LeeFang-p/douBaoLogin.git}"

echo "=== [1/5] 拉取最新代码 ==="
if [ ! -d "$APP_DIR/.git" ]; then
  git clone --depth=1 "$REPO_URL" "$APP_DIR"
else
  git -C "$APP_DIR" fetch origin main
  git -C "$APP_DIR" reset --hard origin/main
fi

echo "=== [2/5] 检查并安装系统/Python 依赖 (ffmpeg, httpx, Pillow, aiohttp) ==="
if ! command -v ffmpeg >/dev/null 2>&1; then
  if command -v dnf >/dev/null 2>&1; then
    dnf install -y epel-release || true
    dnf install -y ffmpeg || true
  elif command -v apt-get >/dev/null 2>&1; then
    apt-get update && apt-get install -y ffmpeg
  fi
fi
python3 - <<'PY' || pip3 install -i https://pypi.tuna.tsinghua.edu.cn/simple httpx pillow aiohttp boto3 requests pycryptodome curl_cffi certifi imageio-ffmpeg
import httpx, PIL, aiohttp, curl_cffi, certifi, imageio_ffmpeg
print("PY_DEPS_OK")
PY

echo "=== [3/5] 安装 Node 后端依赖 & 构建前端产物 ==="
npm config set registry https://registry.npmmirror.com
cd "$APP_DIR/node-app/server" && npm ci --omit=dev
cd "$APP_DIR/doubao-web-mcp/canvas-sign" && npm ci --omit=dev
if [ ! -f "$APP_DIR/node-app/web/dist/index.html" ]; then
  cd "$APP_DIR/node-app/web" && npm ci && npm run build
fi

echo "=== [4/5] 确保运行目录与重启 systemd 服务 ==="
mkdir -p "$APP_DIR/node-app/runtime/cookies" "$APP_DIR/doubao_output/.gen" "$APP_DIR/doubao_output/.materials"
systemctl restart doubao-sign doubao-exec-pool doubao-server
sleep 3

echo "=== [5/5] 健康检查 ==="
systemctl is-active doubao-sign doubao-exec-pool doubao-server
curl -fsS http://127.0.0.1:3001/api/system/health
echo ""
echo "DEPLOY_OK"
