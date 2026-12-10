# -*- coding: utf-8 -*-
"""豆包账号绑定 / 解绑抖音官方 OAuth 流程执行器（Playwright 同源 iframe 桥接 + 严格资源回收）。

根因说明：
  豆包官方设置页 `/flow-account/setting-flow-pc` 仅在 `is_setting_iframe=1` 且处于 iframe 内
  （`window.self !== window.top`）时走 Web `postMessage({ type: 'flow-account/open-third-auth', url })`
  返回抖音 OAuth 授权地址；若顶层直开则会尝试调用桌面客户端原生 IPC `ShellApiAccountV2.openAuthWindow` 导致挂起。
  本脚本在同源 `https://www.doubao.com/__douyin_bind_host__` 内嵌官方 `setting-flow-pc?is_setting_iframe=1` iframe，
  100% 走官方前端 SDK 获取授权 URL、展示二维码、完成 `/passport/web/auth/bind/` 与自动/手动解绑，并在退出/异常/信号时彻底回收所有浏览器页面与进程。
"""

import argparse
import base64
import json
import os
import signal
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urlparse

from playwright.sync_api import sync_playwright

HOST_WRAPPER_URL = "https://www.doubao.com/__douyin_bind_host__"
SETTING_IFRAME_URL = (
    "https://www.doubao.com/flow-account/setting-flow-pc"
    "?biz_name=doubao&is_setting_iframe=1&locale=zh"
    "&setting_host_origin=https%3A%2F%2Fwww.doubao.com"
)

HOST_WRAPPER_HTML = f"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Doubao Account Host</title></head>
<body style="margin:0;padding:0">
<script>
window.__THIRD_AUTH_URLS__ = [];
window.addEventListener('message', function(ev) {{
  try {{
    var d = ev && ev.data;
    if (typeof d === 'string') {{
      try {{ d = JSON.parse(d); }} catch (_e) {{}}
    }}
    if (d && typeof d === 'object') {{
      if (d.type === 'flow-account/open-third-auth' && d.url) {{
        window.__THIRD_AUTH_URLS__.push(String(d.url));
      }} else if (d.url && String(d.url).indexOf('open.douyin.com') !== -1) {{
        window.__THIRD_AUTH_URLS__.push(String(d.url));
      }}
    }}
  }} catch (_err) {{}}
}});
</script>
<iframe id="setting_frame" src="{SETTING_IFRAME_URL}" style="width:1200px;height:820px;border:0"></iframe>
</body></html>"""


def _atomic_write_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _read_control(path: Path | None) -> str:
    if not path or not path.exists():
        return ""
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
        return str(obj.get("action") or "").strip()
    except Exception:
        return ""


def _load_cookies_dict(cookie_file: Path) -> dict:
    raw = json.loads(cookie_file.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        out = {}
        for item in raw:
            if isinstance(item, dict) and item.get("name"):
                out[str(item["name"])] = str(item.get("value") or "")
        return out
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items() if v is not None}
    return {}


INTERNAL_OR_STALE_KEYBOUND_COOKIES = {
    # 本地元数据键（非真实浏览器 Cookie）
    "device_id",
    "web_id",
    "fp",
    "ua",
    "chromeMajor",
    "chrome_major",
    # 旧浏览器 localStorage 私钥强绑定的票据：新开 Playwright 上下文拥有全新 bd-ticket-guard / DPoP 密钥对，
    # 若注入旧 d_ticket 会触发 accounts.doubao.com bd-ticket-guard 验签不匹配并报错「会话过期，请重新登录」。
    # 剔除后页面凭 sessionid/sessionid_ss/sid_tt/sid_ucp_v1 自动签发匹配当前上下文的新票据。
    "d_ticket",
    "passport_mfa_token",
    "LARK_SUITE_DPOP",
    "feishu_dpop_keypair",
    "LARK_SUITE_ACCESS_TOKEN",
}


def _to_playwright_cookies(ck_dict: dict) -> list[dict]:
    items = []
    exp = int(time.time()) + 7 * 86400
    for name, value in ck_dict.items():
        if not name or name.startswith("_") or name in INTERNAL_OR_STALE_KEYBOUND_COOKIES:
            continue
        val = str(value)
        if not val:
            continue
        for dom in (".doubao.com", "accounts.doubao.com"):
            items.append({
                "name": str(name),
                "value": val,
                "domain": dom,
                "path": "/",
                "secure": True,
                "sameSite": "None",
                "expires": exp,
            })
    return items


def _export_merged_cookies(ctx, base_cookies: dict) -> dict:
    merged = dict(base_cookies)
    try:
        for c in ctx.cookies(["https://www.doubao.com", "https://accounts.doubao.com"]):
            n = str(c.get("name") or "").strip()
            v = c.get("value")
            if n and v is not None:
                merged[n] = str(v)
    except Exception:
        pass
    return merged


def _fetch_account_snapshot(target_frame_or_page) -> dict:
    """在官方同源上下文内拉取最新账号与抖音绑定信息，同时预热 accounts.doubao.com (aid=582478) 跨域会话。"""
    snap = {
        "user": {},
        "connects": [],
        "douyinBound": False,
        "douyinScreenName": "",
        "accountsPassportOk": False,
        "accountsPassportError": "",
    }
    try:
        res = target_frame_or_page.evaluate("""async () => {
            const out = { accountInfo: null, passportInfo: null, accountsPassport: null };
            try {
                const r1 = await fetch('https://www.doubao.com/alice/user/get_account_info', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'content-type': 'application/json' },
                    body: '{}'
                });
                out.accountInfo = await r1.json();
            } catch {}
            try {
                const r2 = await fetch('https://www.doubao.com/passport/account/info/v2/?aid=497858&account_sdk_source=web&language=zh&is_from_ttaccountsdk=1', {
                    method: 'GET',
                    credentials: 'include'
                });
                out.passportInfo = await r2.json();
            } catch {}
            try {
                const r3 = await fetch('https://accounts.doubao.com/passport/account/info/v2/?aid=497858&account_sdk_source=web&language=zh&is_from_ttaccountsdk=1', {
                    method: 'GET',
                    credentials: 'include'
                });
                out.accountsPassport = await r3.json();
            } catch {}
            return out;
        }""")
        ap = (res or {}).get("accountsPassport") or {}
        apd = ap.get("data") or {}
        if str(ap.get("message") or "").lower() == "success" and (apd.get("user_id") or apd.get("user_id_str")):
            snap["accountsPassportOk"] = True
        else:
            snap["accountsPassportError"] = str(apd.get("description") or ap.get("message") or "")
        ai = (res or {}).get("accountInfo") or {}
        aid = ai.get("data") or {}
        connects = aid.get("connect_account_info") or []
        snap["connects"] = connects
        for item in connects:
            if isinstance(item, dict) and str(item.get("platform") or "").lower() in ("aweme_v2", "aweme", "douyin"):
                snap["douyinBound"] = True
                snap["douyinScreenName"] = str(item.get("platform_screen_name") or "")
        pi = ((res or {}).get("passportInfo") or {}).get("data") or apd or {}
        if pi:
            for item in (pi.get("connects") or []):
                if isinstance(item, dict) and str(item.get("platform") or "").lower() in ("aweme_v2", "aweme", "douyin"):
                    snap["douyinBound"] = True
                    if not snap["douyinScreenName"]:
                        snap["douyinScreenName"] = str(item.get("platform_screen_name") or item.get("screen_name") or "")
            snap["user"] = {
                "userId": str(pi.get("user_id_str") or pi.get("user_id") or ""),
                "name": str(pi.get("name") or pi.get("screen_name") or ""),
                "avatar": str(pi.get("avatar_url") or ""),
                "mobile": str(pi.get("mobile") or (aid.get("base_account_info") or {}).get("mobile") or ""),
                "secUid": str(pi.get("sec_user_id") or ""),
            }
    except Exception:
        pass
    return snap


def _get_setting_frame(host_page):
    for fr in host_page.frames:
        if "setting-flow-pc" in (fr.url or ""):
            return fr
    return None


def _wait_setting_frame_ready(host_page, timeout_sec: float = 15.0):
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        fr = _get_setting_frame(host_page)
        if fr:
            try:
                txt = fr.evaluate("() => (document.body && document.body.innerText) || ''")
                if "抖音" in txt or "绑定" in txt or "解绑" in txt:
                    return fr
            except Exception:
                pass
        host_page.wait_for_timeout(350)
    return _get_setting_frame(host_page)


def _click_douyin_button_in_frame(frame, action_text: str) -> bool:
    """在官方账号设置 iframe 内定位抖音行并点击「绑定」或「解绑」按钮。"""
    js = """(targetAction) => {
        const norm = (s) => (s || '').replace(/\\s+/g, '').trim();
        const isUnbind = targetAction === 'unbind';
        const matchBtnText = (txt) => {
            const t = norm(txt);
            if (!t) return false;
            if (isUnbind) return t === '解绑' || t === '解除绑定' || t.includes('解绑');
            return t === '绑定' || t === '去绑定' || t === '立即绑定';
        };
        const allNodes = Array.from(document.querySelectorAll('*'));
        for (const el of allNodes) {
            if (el.children.length > 2) continue;
            const txt = norm(el.textContent);
            if (txt !== '抖音' && txt !== '抖音账号') continue;
            let row = el.parentElement;
            for (let depth = 0; depth < 6 && row; depth++, row = row.parentElement) {
                const btns = Array.from(row.querySelectorAll('button, a, [role="button"], span, div'));
                for (const b of btns) {
                    if (b.children.length > 1) continue;
                    if (matchBtnText(b.textContent)) {
                        const rect = b.getBoundingClientRect();
                        if (rect.width > 0 && rect.height > 0) {
                            b.click();
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    }"""
    try:
        return bool(frame.evaluate(js, action_text))
    except Exception:
        return False


def _confirm_unbind_dialog(frame) -> bool:
    js = """() => {
        const norm = (s) => (s || '').replace(/\\s+/g, '').trim();
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        for (const b of btns) {
            const t = norm(b.textContent);
            if (['确认解绑', '确定解绑', '解除绑定', '确认', '确定'].includes(t)) {
                const rect = b.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                    b.click();
                    return true;
                }
            }
        }
        return false;
    }"""
    try:
        return bool(frame.evaluate(js))
    except Exception:
        return False


def _rewrite_oauth_navigate_path(oauth_url: str) -> str:
    """把 OAuth state 中的 navigatePath 指向同源 setting-flow-pc iframe URL，扫码确认后直接跳回完成 authBind。"""
    try:
        parsed = urlparse(oauth_url)
        qs = parse_qs(parsed.query, keep_blank_values=True)
        st_b64 = (qs.get("state") or [""])[0]
        if not st_b64:
            return oauth_url
        pad = "=" * ((4 - len(st_b64) % 4) % 4)
        st_json = base64.b64decode(st_b64 + pad).decode("utf-8")
        st_obj = json.loads(st_json)
        if isinstance(st_obj, dict):
            st_obj["navigatePath"] = (
                "/flow-account/setting-flow-pc"
                "?biz_name=doubao&is_setting_iframe=1&locale=zh"
                "&setting_host_origin=https%3A%2F%2Fwww.doubao.com"
            )
            new_b64 = base64.b64encode(
                json.dumps(st_obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            ).decode("ascii")
            flat_q = []
            for k, vals in qs.items():
                if k == "state":
                    flat_q.append(("state", new_b64))
                else:
                    for v in vals:
                        flat_q.append((k, v))
            return f"{parsed.scheme}://{parsed.netloc}{parsed.path}?{urlencode(flat_q)}"
    except Exception:
        pass
    return oauth_url


def _build_fallback_oauth2_state_url(callback_url: str) -> str:
    """当扫码跳回 /auth/callback?code=...&state=... 时，构造兜底 setting-flow-pc?oauth2State=... 地址。"""
    try:
        parsed = urlparse(callback_url)
        qs = parse_qs(parsed.query, keep_blank_values=True)
        if "oauth2State" in qs and qs["oauth2State"][0]:
            return f"{SETTING_IFRAME_URL}&oauth2State={quote(qs['oauth2State'][0], safe='')}"
        code = (qs.get("code") or [""])[0]
        st_b64 = (qs.get("state") or [""])[0]
        if not code:
            return ""
        csrf_token = ""
        if st_b64:
            try:
                pad = "=" * ((4 - len(st_b64) % 4) % 4)
                st_obj = json.loads(base64.b64decode(st_b64 + pad).decode("utf-8"))
                csrf_token = str(st_obj.get("csrfToken") or "")
            except Exception:
                pass
        oauth2_state = {
            "authLoginData": {
                "platform_app_id": 15583,
                "code": code,
                "csrf_token": csrf_token,
                "extra_params": {},
            },
            "type": "bind",
            "platform": "aweme_v2",
        }
        return f"{SETTING_IFRAME_URL}&oauth2State={quote(json.dumps(oauth2_state, separators=(',', ':')), safe='')}"
    except Exception:
        return ""


def _find_chrome_exe() -> str | None:
    if sys.platform.startswith("win"):
        candidates = (
            os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Google\Chrome\Application\chrome.exe"),
            os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Google\Chrome\Application\chrome.exe"),
            os.path.join(os.environ.get("LocalAppData", ""), r"Google\Chrome\Application\chrome.exe"),
            os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Microsoft\Edge\Application\msedge.exe"),
        )
    else:
        candidates = (
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium-browser",
            "/usr/bin/chromium",
        )
    for p in candidates:
        if p and os.path.exists(p):
            return p
    return None


def _safe_close_page(pg):
    if not pg:
        return
    try:
        if not pg.is_closed():
            pg.close()
    except Exception:
        pass


def main():
    ap = argparse.ArgumentParser(description="豆包绑定/解绑抖音官方流程执行器")
    ap.add_argument("--mode", choices=["bind", "unbind", "check"], required=True)
    ap.add_argument("--cookies", "--cookie-file", dest="cookies", required=True)
    ap.add_argument("--state-file", required=True)
    ap.add_argument("--control-file", default="")
    ap.add_argument("--auto-unbind-sec", type=int, default=10)
    ap.add_argument("--timeout", type=int, default=120)
    ap.add_argument("--proxy", default="")
    args = ap.parse_args()

    cookie_path = Path(args.cookies)
    state_path = Path(args.state_file)
    control_path = Path(args.control_file) if args.control_file else None
    base_cookies = _load_cookies_dict(cookie_path)
    if not base_cookies.get("sessionid"):
        _atomic_write_json(state_path, {
            "phase": "error",
            "done": True,
            "ok": False,
            "error": "账号 Cookie 中缺少 sessionid，无法执行绑定/解绑",
            "updatedAt": int(time.time() * 1000),
        })
        sys.exit(1)

    aborted = {"sig": False}

    def _on_signal(_signum, _frame):
        aborted["sig"] = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    state = {
        "phase": "starting",
        "mode": args.mode,
        "done": False,
        "ok": False,
        "message": "正在启动浏览器并加载豆包账号设置页…",
        "qrImage": "",
        "qrStatus": "",
        "autoUnbindSec": max(0, int(args.auto_unbind_sec)),
        "countdownSec": 0,
        "douyinBound": False,
        "douyinScreenName": "",
        "wasBoundBefore": False,
        "prevDouyinScreenName": "",
        "user": {},
        "cookies": None,
        "cookieCount": 0,
        "updatedAt": int(time.time() * 1000),
    }

    def save_state(**patch):
        state.update(patch)
        state["updatedAt"] = int(time.time() * 1000)
        _atomic_write_json(state_path, state)

    save_state()

    events = {
        "qr_image": "",
        "qr_status": "",
        "callback_url": "",
        "callback_at": 0.0,
        "bind_ok": False,
        "bind_error": "",
        "unbind_ok": False,
        "unbind_error": "",
    }

    def on_request(req):
        try:
            u = req.url
            if ("doubao.com/auth/callback" in u or "doubao.com/flow-account/web-auth/callback" in u) and "code=" in u:
                if not events["callback_url"]:
                    events["callback_url"] = u
                    events["callback_at"] = time.time()
        except Exception:
            pass

    def on_response(resp):
        try:
            url = resp.url
            host = (urlparse(url).hostname or "").lower()
            if "douyin" not in host and "doubao" not in host:
                return
            if "/oauth/get_qrcode/" in url and resp.request.method == "GET":
                j = resp.json()
                d = (j or {}).get("data") or {}
                qr_b64 = str(d.get("qrcode") or "").strip()
                if qr_b64:
                    if not qr_b64.startswith("data:image"):
                        qr_b64 = "data:image/png;base64," + qr_b64
                    events["qr_image"] = qr_b64
                    events["qr_status"] = "new"
                    save_state(
                        phase="waiting_scan",
                        qrImage=qr_b64,
                        qrStatus="new",
                        message="二维码已就绪，请使用手机抖音 App 扫码授权绑定",
                    )
            elif "/oauth/check_qrcode/" in url:
                j = resp.json()
                d = (j or {}).get("data") or {}
                st = str(d.get("status") or "").strip()
                redir = str(d.get("redirect_url") or "").strip()
                if redir and "code=" in redir and not events["callback_url"]:
                    events["callback_url"] = redir
                    events["callback_at"] = time.time()
                if st and st != events["qr_status"]:
                    events["qr_status"] = st
                    phase_map = {
                        "new": "waiting_scan",
                        "scanned": "scanned",
                        "confirmed": "confirmed",
                        "expired": "qr_expired",
                    }
                    msg_map = {
                        "new": "二维码已就绪，请使用手机抖音 App 扫码授权绑定",
                        "scanned": "已扫码，请在手机抖音上点击「同意 / 确认授权」…",
                        "confirmed": "手机已确认授权，正在完成豆包绑定并提取最新 CK…",
                        "expired": "二维码已过期，请点击重新获取二维码",
                    }
                    save_state(
                        phase=phase_map.get(st, "waiting_scan"),
                        qrStatus=st,
                        message=msg_map.get(st, f"扫码状态：{st}"),
                    )
            elif "/passport/web/auth/bind/" in url:
                j = resp.json()
                if str((j or {}).get("message") or "").lower() == "success" or ((j or {}).get("data") or {}).get("user_id"):
                    events["bind_ok"] = True
                else:
                    d = (j or {}).get("data") or {}
                    events["bind_error"] = str(d.get("description") or f"绑定失败(code={d.get('error_code')})")
            elif "/passport/web/auth/unbind/" in url:
                j = resp.json()
                if str((j or {}).get("message") or "").lower() == "success":
                    events["unbind_ok"] = True
                else:
                    d = (j or {}).get("data") or {}
                    events["unbind_error"] = str(d.get("description") or f"解绑失败(code={d.get('error_code')})")
        except Exception:
            pass

    exe = _find_chrome_exe()
    launch_kw = {
        "headless": True,
        "args": [
            "--disable-blink-features=AutomationControlled",
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-translate",
            "--mute-audio",
            "--no-first-run",
            "--js-flags=--max-old-space-size=256",
        ],
    }
    if exe:
        launch_kw["executable_path"] = exe
    if args.proxy:
        launch_kw["proxy"] = {"server": args.proxy}

    browser = None
    ctx = None
    host_page = None
    qr_page = None

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(**launch_kw)
            ctx = browser.new_context(viewport={"width": 1240, "height": 840}, locale="zh-CN")
            ctx.add_cookies(_to_playwright_cookies(base_cookies))

            # 拦截虚拟同源宿主页面，提供真实 iframe 环境以触发官方 flow-account/open-third-auth postMessage
            def _fulfill_host(route):
                route.fulfill(status=200, content_type="text/html; charset=utf-8", body=HOST_WRAPPER_HTML)

            ctx.route(HOST_WRAPPER_URL, _fulfill_host)
            ctx.on("request", on_request)
            ctx.on("response", on_response)

            host_page = ctx.new_page()
            host_page.goto(HOST_WRAPPER_URL, wait_until="domcontentloaded", timeout=30000)
            setting_frame = _wait_setting_frame_ready(host_page, timeout_sec=16.0)
            if not setting_frame:
                raise RuntimeError("加载豆包官方账号设置页超时，请检查节点网络或账号登录态")

            init_snap = _fetch_account_snapshot(setting_frame)

            # ---------- check 模式 ----------
            if args.mode == "check":
                fresh_ck = _export_merged_cookies(ctx, base_cookies)
                is_bound = bool(init_snap.get("douyinBound"))
                sname = str(init_snap.get("douyinScreenName") or "")
                save_state(
                    phase="done_checked",
                    done=True,
                    ok=True,
                    douyinBound=is_bound,
                    douyinScreenName=sname,
                    wasBoundBefore=is_bound,
                    prevDouyinScreenName=sname,
                    user=init_snap.get("user") or {},
                    cookies=fresh_ck,
                    cookieCount=len(fresh_ck),
                    message=f"当前状态：{'已绑定抖音（' + (sname or '已绑') + '）' if is_bound else '未绑定抖音'}",
                )
                return

            # ---------- unbind 模式 ----------
            if args.mode == "unbind":
                if not init_snap.get("douyinBound"):
                    fresh_ck = _export_merged_cookies(ctx, base_cookies)
                    save_state(
                        phase="done_unbound",
                        done=True,
                        ok=True,
                        douyinBound=False,
                        douyinScreenName="",
                        wasBoundBefore=False,
                        prevDouyinScreenName="",
                        user=init_snap.get("user") or {},
                        cookies=fresh_ck,
                        cookieCount=len(fresh_ck),
                        message="该账号当前未绑定抖音，已刷新并保存最新 CK 与账号信息",
                    )
                    return

                prev_sname = str(init_snap.get("douyinScreenName") or "")
                save_state(phase="unbinding", wasBoundBefore=True, prevDouyinScreenName=prev_sname, message="正在执行解绑抖音…")
                if not _click_douyin_button_in_frame(setting_frame, "unbind"):
                    raise RuntimeError("未在官方设置页找到「解绑」按钮（可能登录态失效或页面未加载完成）")
                host_page.wait_for_timeout(1000)
                _confirm_unbind_dialog(setting_frame)
                deadline = time.time() + 18
                while time.time() < deadline and not events["unbind_ok"] and not events["unbind_error"] and not aborted["sig"]:
                    host_page.wait_for_timeout(350)
                if events["unbind_error"]:
                    raise RuntimeError(events["unbind_error"])
                host_page.wait_for_timeout(1200)
                after_snap = _fetch_account_snapshot(setting_frame)
                fresh_ck = _export_merged_cookies(ctx, base_cookies)
                save_state(
                    phase="done_unbound",
                    done=True,
                    ok=True,
                    douyinBound=bool(after_snap.get("douyinBound")),
                    douyinScreenName=str(after_snap.get("douyinScreenName") or ""),
                    wasBoundBefore=True,
                    prevDouyinScreenName=prev_sname,
                    user=after_snap.get("user") or init_snap.get("user") or {},
                    cookies=fresh_ck,
                    cookieCount=len(fresh_ck),
                    message="解绑抖音成功，已更新最新 CK 与账号信息（已记录曾绑定历史）",
                )
                return

            # ---------- bind 模式 ----------
            if init_snap.get("douyinBound"):
                fresh_ck = _export_merged_cookies(ctx, base_cookies)
                sname = str(init_snap.get("douyinScreenName") or "")
                save_state(
                    phase="already_bound",
                    done=True,
                    ok=True,
                    douyinBound=True,
                    douyinScreenName=sname,
                    wasBoundBefore=True,
                    prevDouyinScreenName=sname,
                    user=init_snap.get("user") or {},
                    cookies=fresh_ck,
                    cookieCount=len(fresh_ck),
                    message=f"该账号当前已绑定抖音（{sname or '已绑定'}），如需换绑请先点击「手动解绑」",
                )
                return

            save_state(phase="opening_qr", message="正在向抖音开放平台申请授权二维码…")
            clicked = _click_douyin_button_in_frame(setting_frame, "bind")
            if not clicked:
                # 兜底通过官方 auto_bind=aweme_v2 参数自动触发 handleThirdAuth
                host_page.evaluate(
                    "(u) => { document.getElementById('setting_frame').src = u + '&auto_bind=aweme_v2'; }",
                    SETTING_IFRAME_URL,
                )

            # 最多等待 12 秒捕获官方 postMessage 吐出的抖音 OAuth 授权地址
            oauth_url = ""
            url_deadline = time.time() + 12.0
            while time.time() < url_deadline and not aborted["sig"]:
                if _read_control(control_path) == "cancel":
                    save_state(phase="canceled", done=True, ok=False, message="已取消绑定并回收浏览器资源")
                    return
                urls = host_page.evaluate("() => window.__THIRD_AUTH_URLS__ || []")
                if urls:
                    oauth_url = str(urls[-1])
                    break
                # 检查是否直接弹出了新 tab
                for pg in ctx.pages:
                    if pg != host_page and "open.douyin.com" in (pg.url or ""):
                        qr_page = pg
                        oauth_url = pg.url
                        break
                if oauth_url:
                    break
                host_page.wait_for_timeout(300)

            if not oauth_url:
                raise RuntimeError("未能从官方设置页获取抖音 OAuth 授权链接（可能账号会话已过期，请重登后再试）")

            if not qr_page:
                qr_page = ctx.new_page()
                # 拦截 open.douyin.com 扫码确认后的跨站回调跳转，避免在空 sessionStorage 的 qr_page 上重复消费单次有效 code，
                # 统一交由下方 host_page 内的同源 setting_frame 单次完成 authBind 提交！
                def _intercept_qr_callback(route):
                    u = route.request.url
                    if "code=" in u and not events["callback_url"]:
                        events["callback_url"] = u
                        events["callback_at"] = time.time()
                    try:
                        route.abort()
                    except Exception:
                        pass

                qr_page.route("https://www.doubao.com/**", _intercept_qr_callback)
                qr_page.goto(oauth_url, wait_until="domcontentloaded", timeout=25000)

            # 严格限制 15 秒内必须拿到二维码图片，超时立即失败并回收进程，绝不死等
            qr_img_deadline = time.time() + 15.0
            while time.time() < qr_img_deadline and not events["qr_image"] and not aborted["sig"]:
                if _read_control(control_path) == "cancel":
                    save_state(phase="canceled", done=True, ok=False, message="已取消绑定并回收浏览器资源")
                    return
                qr_page.wait_for_timeout(300)

            if not events["qr_image"]:
                raise RuntimeError("加载抖音开放平台二维码超时（15s），已自动终止并回收浏览器资源")

            # 等待用户手机抖音扫码确认并由同源 setting_frame 单次提交 auth/bind
            scan_deadline = time.time() + max(45, min(240, int(args.timeout)))
            callback_dispatched = False
            while time.time() < scan_deadline and not aborted["sig"]:
                ctrl = _read_control(control_path)
                if ctrl == "cancel":
                    save_state(phase="canceled", done=True, ok=False, message="已手动取消绑定并回收浏览器资源")
                    return
                if events["bind_error"]:
                    raise RuntimeError(events["bind_error"])
                if events["bind_ok"]:
                    break
                if events["qr_status"] == "expired":
                    raise RuntimeError("二维码已过期，请点击重新获取二维码")
                # 若抖音扫码登录后在 open.douyin.com 网页端弹出了二次「授权/同意」按钮，自动点击推进回调
                if qr_page and not events["callback_url"]:
                    try:
                        qr_page.evaluate("""() => {
                            const norm = (s) => (s || '').replace(/\\s+/g, '').trim();
                            const targets = ['授权', '同意', '确认授权', '同意并授权', '允许', '确认'];
                            const btns = Array.from(document.querySelectorAll('button, [role="button"], .auth-btn, .confirm-btn, div, span'));
                            for (const b of btns) {
                                if (b.children.length > 1) continue;
                                const t = norm(b.textContent);
                                if (targets.includes(t)) {
                                    const r = b.getBoundingClientRect();
                                    if (r.width > 20 && r.height > 16) {
                                        b.click();
                                        return true;
                                    }
                                }
                            }
                            return false;
                        }""")
                    except Exception:
                        pass
                # 一旦捕获到抖音授权确认返回的 code/callback_url，立刻关闭 qr_page 并驱动同源 setting_frame 执行官方绑定
                if events["callback_url"] and not callback_dispatched:
                    fb_url = _build_fallback_oauth2_state_url(events["callback_url"])
                    if fb_url:
                        callback_dispatched = True
                        save_state(
                            phase="confirmed",
                            qrStatus="confirmed",
                            qrImage="",
                            message="抖音已确认授权，正在提交豆包绑定并提取最新 CK…",
                        )
                        _safe_close_page(qr_page)
                        qr_page = None
                        try:
                            host_page.evaluate(
                                "(u) => { const f = document.getElementById('setting_frame'); if (f) f.src = u; }",
                                fb_url,
                            )
                        except Exception:
                            pass
                host_page.wait_for_timeout(350)

            if aborted["sig"]:
                save_state(phase="canceled", done=True, ok=False, message="任务被系统终止，已回收浏览器资源")
                return

            if not events["bind_ok"]:
                raise RuntimeError("等待扫码绑定超时，已自动关闭并回收浏览器资源")

            # 绑定成功：立即关闭二维码子页面释放内存，等待 Set-Cookie 落盘并读取最新账号快照
            host_page.wait_for_timeout(1200)
            _safe_close_page(qr_page)
            qr_page = None

            snap_target = _get_setting_frame(host_page) or host_page
            bound_snap = _fetch_account_snapshot(snap_target)
            bound_ck = _export_merged_cookies(ctx, base_cookies)
            auto_sec = max(0, int(args.auto_unbind_sec))
            bound_sname = str(bound_snap.get("douyinScreenName") or "")

            save_state(
                phase="bound_countdown" if auto_sec > 0 else "done_bound",
                done=(auto_sec <= 0),
                ok=True,
                qrImage="",
                douyinBound=True,
                douyinScreenName=bound_sname,
                wasBoundBefore=True,
                prevDouyinScreenName=bound_sname,
                user=bound_snap.get("user") or init_snap.get("user") or {},
                cookies=bound_ck,
                cookieCount=len(bound_ck),
                countdownSec=auto_sec,
                message=(
                    f"绑定成功（{bound_sname or '抖音已绑定'}），已保存新 CK；{auto_sec} 秒后自动解绑…"
                    if auto_sec > 0
                    else f"手动绑定成功（{bound_sname or '抖音已绑定'}），最新 CK 与账号信息已保存"
                ),
            )

            if auto_sec <= 0:
                return

            # 可配置秒数倒计时
            t_end = time.time() + auto_sec
            last_rem = auto_sec
            while time.time() < t_end and not aborted["sig"]:
                ctrl = _read_control(control_path)
                if ctrl in ("cancel_auto_unbind", "cancel"):
                    save_state(
                        phase="done_bound",
                        done=True,
                        ok=True,
                        countdownSec=0,
                        message=f"已取消自动解绑，保持抖音绑定状态（{bound_sname or '已绑定'}），新 CK 已保存",
                    )
                    return
                if ctrl == "unbind_now":
                    break
                rem = max(0, int(round(t_end - time.time())))
                if rem != last_rem:
                    last_rem = rem
                    save_state(
                        phase="bound_countdown",
                        countdownSec=rem,
                        message=f"绑定成功（{bound_sname or '抖音已绑定'}），已保存新 CK；{rem} 秒后自动解绑…",
                    )
                host_page.wait_for_timeout(350)

            # 重新刷新官方设置 iframe 触发解绑
            save_state(phase="unbinding", countdownSec=0, message="正在自动解绑抖音并再次获取最新 CK…")
            host_page.goto(HOST_WRAPPER_URL, wait_until="domcontentloaded", timeout=30000)
            ub_frame = _wait_setting_frame_ready(host_page, timeout_sec=15.0)
            if not ub_frame or not _click_douyin_button_in_frame(ub_frame, "unbind"):
                raise RuntimeError("自动解绑失败：未在设置页找到「解绑」按钮（绑定后的新 CK 已保存）")
            host_page.wait_for_timeout(1000)
            _confirm_unbind_dialog(ub_frame)
            ub_deadline = time.time() + 18
            while time.time() < ub_deadline and not events["unbind_ok"] and not events["unbind_error"] and not aborted["sig"]:
                host_page.wait_for_timeout(350)
            if events["unbind_error"]:
                raise RuntimeError(events["unbind_error"])
            host_page.wait_for_timeout(1200)
            final_snap = _fetch_account_snapshot(ub_frame)
            final_ck = _export_merged_cookies(ctx, bound_ck)
            save_state(
                phase="done_unbound",
                done=True,
                ok=True,
                douyinBound=bool(final_snap.get("douyinBound")),
                douyinScreenName=str(final_snap.get("douyinScreenName") or ""),
                wasBoundBefore=True,
                prevDouyinScreenName=bound_sname,
                user=final_snap.get("user") or bound_snap.get("user") or {},
                cookies=final_ck,
                cookieCount=len(final_ck),
                message="绑定并自动解绑全部完成！最新 CK 与账号信息已保存（已标记曾绑定过）",
            )
        except Exception as exc:
            save_state(
                phase="error",
                done=True,
                ok=False,
                qrImage="",
                error=str(exc),
                message=f"操作失败：{exc}",
            )
            sys.exit(1)
        finally:
            _safe_close_page(qr_page)
            _safe_close_page(host_page)
            if ctx is not None:
                try:
                    for extra_pg in list(ctx.pages):
                        _safe_close_page(extra_pg)
                except Exception:
                    pass
                try:
                    ctx.close()
                except Exception:
                    pass
            if browser is not None:
                try:
                    browser.close()
                except Exception:
                    pass


if __name__ == "__main__":
    main()
