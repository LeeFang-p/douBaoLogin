# -*- coding: utf-8 -*-
"""从 doubao_accounts.json 取最新的一条豆包 CK，注入到
.doubao-ck-web-profile 浏览器配置目录并打开豆包验证登录态。

用法:
    python inject_ck_browser.py                # 自动选 createdAt 最新的一条
    python inject_ck_browser.py 用户878593     # 按账号名指定
    python inject_ck_browser.py --uid 2671130323459497
"""
import asyncio
import json
import os
import subprocess
import sys
import time

import requests
import websockets

ROOT = os.path.dirname(os.path.abspath(__file__))
PROFILE_DIR = os.path.join(ROOT, ".doubao-ck-web-profile")
ACCOUNTS_FILE = os.path.join(ROOT, "doubao_accounts.json")
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
CDP_PORT = 9334
START_URL = "https://www.doubao.com/chat/"
DOUBAO_DOMAIN = ".doubao.com"


def pick_account():
    data = json.load(open(ACCOUNTS_FILE, encoding="utf-8"))
    accs = [a for a in data["accounts"] if (a.get("cookies") or {}).get("sessionid")]
    args = sys.argv[1:]
    if args and args[0] == "--uid":
        uid = args[1]
        acc = next(a for a in accs if a.get("userId") == uid)
    elif args:
        name = args[0]
        acc = next(a for a in accs if a.get("name") == name)
    else:
        accs.sort(key=lambda a: a.get("createdAt", 0), reverse=True)
        acc = accs[0]
    return acc


def cdp_ready():
    try:
        requests.get(f"http://127.0.0.1:{CDP_PORT}/json/version", timeout=2)
        return True
    except Exception:
        return False


def launch_chrome():
    """确保 Chrome 以独立进程运行，脚本退出后浏览器不会被关闭。

    优先复用已运行的实例（CDP 端口已就绪时不再启动）。
    Windows 下通过 powershell Start-Process 启动，脱离当前进程树，
    避免脚本/终端退出时浏览器被一并关闭。
    """
    if cdp_ready():
        print("[launch] CDP 已就绪，复用现有 Chrome 实例")
        return None
    cmd = (
        f'Start-Process -FilePath "{CHROME}" -ArgumentList '
        f"'--user-data-dir=\"{PROFILE_DIR}\"',"
        f"'--remote-debugging-port={CDP_PORT}',"
        f"'--no-first-run','--no-default-browser-check','{START_URL}'"
    )
    return subprocess.run(
        ["powershell", "-NoProfile", "-Command", cmd],
        check=True, capture_output=True,
    )


async def ws_call(ws, _id, method, params=None, timeout=15):
    await ws.send(json.dumps({"id": _id, "method": method, "params": params or {}}))
    deadline = time.time() + timeout
    while time.time() < deadline:
        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=deadline - time.time()))
        if msg.get("id") == _id:
            if "error" in msg:
                raise RuntimeError(f"CDP {method}: {msg['error']}")
            return msg.get("result", {})
    raise TimeoutError(f"CDP {method} timeout")


async def main():
    acc = pick_account()
    cookies = acc["cookies"]
    print(f"[select] 账号={acc['name']} uid={acc.get('userId')} "
          f"sessionid={cookies['sessionid'][:10]}... cookie数={len(cookies)}")

    # 等待 CDP 就绪
    ver = None
    for _ in range(60):
        try:
            ver = requests.get(f"http://127.0.0.1:{CDP_PORT}/json/version", timeout=2).json()
            break
        except Exception:
            time.sleep(0.5)
    if not ver:
        raise SystemExit("CDP 未就绪")
    print("[cdp] browser:", ver.get("Browser"))

    cdp_cookies = []
    for name, value in cookies.items():
        cdp_cookies.append({
            "name": name,
            "value": str(value),
            "domain": DOUBAO_DOMAIN,
            "path": "/",
            "httpOnly": name in {
                "sessionid", "sessionid_ss", "sid_tt", "sid_guard",
                "uid_tt", "uid_tt_ss", "sid_ucp_v1", "ssid_ucp_v1",
                "passport_csrf_token", "passport_csrf_token_default",
            },
            "secure": False,
        })

    browser_ws = ver["webSocketDebuggerUrl"]
    async with websockets.connect(browser_ws, max_size=20 * 1024 * 1024) as ws:
        res = await ws_call(ws, 1, "Storage.setCookies", {"cookies": cdp_cookies})
        print("[inject] Storage.setCookies ->", "ok" if res == {} else res)

        # 打开新标签进入豆包
        tgt = await ws_call(ws, 2, "Target.createTarget", {"url": START_URL})
        page_id = tgt["targetId"]
        print("[open] targetId:", page_id)

        # 等页面加载后验证
        await asyncio.sleep(6)
        sessions = requests.get(f"http://127.0.0.1:{CDP_PORT}/json", timeout=5).json()
        page = next((s for s in sessions if s.get("id") == page_id), None)
        if not page:
            raise SystemExit("找不到新开的页面")
        async with websockets.connect(page["webSocketDebuggerUrl"], max_size=20 * 1024 * 1024) as pws:
            ev = await ws_call(pws, 10, "Runtime.evaluate", {
                "expression":
                    "fetch('/passport/account/info/').then(r=>r.json())"
                    ".then(d=>JSON.stringify({uid:d&&d.data&&d.data.user_id_str,"
                    "name:d&&d.data&&d.data.name,msg:d&&d.message}))",
                "awaitPromise": True, "returnByValue": True,
            }, timeout=20)
            info = json.loads(ev["result"]["value"])
            print("[verify] 身份接口返回:", info)
            ok = info.get("uid") == acc.get("userId")
            print("[verify]", "✅ 登录态注入成功" if ok else "❌ uid 不匹配，请检查 CK")
            title = await ws_call(pws, 11, "Runtime.evaluate",
                                  {"expression": "location.href + ' | ' + document.title",
                                   "returnByValue": True})
            print("[page]", title["result"]["value"])


if __name__ == "__main__":
    launch_chrome()
    asyncio.run(main())
