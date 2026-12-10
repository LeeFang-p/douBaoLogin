# -*- coding: utf-8 -*-
"""豆包账号绑定 / 解绑抖音官方 OAuth 流程执行器（Playwright 驱动官方设置页）。

功能：
  1. --mode bind:
     - 加载豆包账号 Cookie，打开官方账号管理页 https://www.doubao.com/flow-account/setting-flow-pc
     - 点击「抖音 → 绑定」，监听官方页拉取的 open.douyin.com/oauth/get_qrcode/ 二维码并实时写入 --state-file
     - 实时同步扫码状态（new -> scanned -> confirmed）
     - 官方回调页完成 /passport/web/auth/bind/ 后，导出最新 Cookie + 账号信息写入 --state-file
     - 若 --auto-unbind-sec > 0：实时倒计时（支持 --control-file 随时取消自动解绑或立即解绑），
       到期后自动触发官方解绑流程，再次刷新并导出最新 Cookie + 账号信息
  2. --mode unbind:
     - 加载豆包账号 Cookie，打开官方设置页触发解绑抖音并刷新导出最新 Cookie + 账号信息
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

SETTING_URL = "https://www.doubao.com/flow-account/setting-flow-pc"
CHAT_URL = "https://www.doubao.com/chat/?openInSettingModal=account"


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


def _to_playwright_cookies(ck_dict: dict) -> list[dict]:
    items = []
    for name, value in ck_dict.items():
        if not name or name.startswith("_"):
            continue
        items.append({
            "name": str(name),
            "value": str(value),
            "domain": ".doubao.com",
            "path": "/",
            "secure": True,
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


def _fetch_account_snapshot(page) -> dict:
    """在官方页面上下文内拉取最新账号与绑定信息。"""
    snap = {"user": {}, "connects": [], "douyinBound": False, "douyinScreenName": ""}
    try:
        res = page.evaluate("""async () => {
            const out = { accountInfo: null, passportInfo: null };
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
                const r2 = await fetch('https://www.doubao.com/passport/account/info/v2/', {
                    method: 'GET',
                    credentials: 'include'
                });
                out.passportInfo = await r2.json();
            } catch {}
            return out;
        }""")
        ai = (res or {}).get("accountInfo") or {}
        aid = ai.get("data") or {}
        connects = aid.get("connect_account_info") or []
        snap["connects"] = connects
        for item in connects:
            if isinstance(item, dict) and str(item.get("platform") or "") in ("aweme_v2", "aweme", "douyin"):
                snap["douyinBound"] = True
                snap["douyinScreenName"] = str(item.get("platform_screen_name") or "")
        pi = ((res or {}).get("passportInfo") or {}).get("data") or {}
        if pi:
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


def _click_douyin_button(page, action_text: str) -> bool:
    """在官方账号设置页定位抖音行并点击「绑定」或「解绑」按钮。"""
    js = """(targetAction) => {
        const norm = (s) => (s || '').replace(/\\s+/g, '').trim();
        const isUnbind = targetAction === 'unbind';
        const matchBtnText = (txt) => {
            const t = norm(txt);
            if (!t) return false;
            if (isUnbind) return t === '解绑' || t === '解除绑定' || t.includes('解绑');
            return t === '绑定' || t === '去绑定' || t === '立即绑定';
        };
        // 1) 找到包含「抖音」文字的最近容器，在容器内找对应按钮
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
                        b.click();
                        return true;
                    }
                }
            }
        }
        return false;
    }"""
    try:
        return bool(page.evaluate(js, action_text))
    except Exception:
        return False


def _confirm_unbind_dialog(page) -> bool:
    """确认解绑二次确认弹窗。"""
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
        return bool(page.evaluate(js))
    except Exception:
        return False


def _find_chrome_exe() -> str | None:
    for p in (
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("LocalAppData", ""), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Microsoft\Edge\Application\msedge.exe"),
    ):
        if p and os.path.exists(p):
            return p
    return None


def main():
    ap = argparse.ArgumentParser(description="豆包绑定/解绑抖音官方流程执行器")
    ap.add_argument("--mode", choices=["bind", "unbind", "check"], required=True)
    ap.add_argument("--cookies", "--cookie-file", dest="cookies", required=True)
    ap.add_argument("--state-file", required=True)
    ap.add_argument("--control-file", default="")
    ap.add_argument("--auto-unbind-sec", type=int, default=10)
    ap.add_argument("--timeout", type=int, default=180)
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
        "bind_ok": False,
        "bind_error": "",
        "unbind_ok": False,
        "unbind_error": "",
    }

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
                        phase="qr_ready",
                        qrImage=qr_b64,
                        qrStatus="new",
                        message="二维码已就绪，请用手机抖音扫码确认绑定",
                    )
            elif "/oauth/check_qrcode/" in url:
                j = resp.json()
                d = (j or {}).get("data") or {}
                st = str(d.get("status") or "").strip()
                if st and st != events["qr_status"]:
                    events["qr_status"] = st
                    msg_map = {
                        "new": "二维码已就绪，请用手机抖音扫码确认绑定",
                        "scanned": "已扫码，请在手机抖音上点击「确认授权」…",
                        "confirmed": "手机已确认授权，正在完成绑定并获取最新 CK…",
                        "expired": "二维码已过期，请重新点击绑定",
                    }
                    save_state(
                        phase="qr_expired" if st == "expired" else ("binding" if st == "confirmed" else "qr_ready"),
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
        "args": ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    }
    if exe:
        launch_kw["executable_path"] = exe
    if args.proxy:
        launch_kw["proxy"] = {"server": args.proxy}

    with sync_playwright() as p:
        browser = p.chromium.launch(**launch_kw)
        ctx = browser.new_context(viewport={"width": 1280, "height": 860}, locale="zh-CN")
        ctx.add_cookies(_to_playwright_cookies(base_cookies))
        ctx.on("response", on_response)
        page = ctx.new_page()

        try:
            page.goto(SETTING_URL, wait_until="domcontentloaded", timeout=45000)
            page.wait_for_timeout(2500)
            init_snap = _fetch_account_snapshot(page)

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
                clicked = _click_douyin_button(page, "unbind")
                if not clicked:
                    raise RuntimeError("未在官方设置页找到「解绑」按钮（可能登录态失效或页面未加载完成）")
                page.wait_for_timeout(1200)
                _confirm_unbind_dialog(page)
                deadline = time.time() + 25
                while time.time() < deadline and not events["unbind_ok"] and not events["unbind_error"]:
                    page.wait_for_timeout(400)
                if events["unbind_error"]:
                    raise RuntimeError(events["unbind_error"])
                page.wait_for_timeout(1500)
                after_snap = _fetch_account_snapshot(page)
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
            clicked = _click_douyin_button(page, "bind")
            if not clicked:
                # 兜底尝试打开 /chat/?openInSettingModal=account
                page.goto(CHAT_URL, wait_until="domcontentloaded", timeout=45000)
                page.wait_for_timeout(3000)
                clicked = _click_douyin_button(page, "bind")
            if not clicked:
                raise RuntimeError("未在豆包设置页找到抖音「绑定」入口（请检查该账号 Cookie 是否仍有效）")

            deadline = time.time() + max(60, int(args.timeout))
            while time.time() < deadline:
                ctrl = _read_control(control_path)
                if ctrl == "cancel":
                    save_state(phase="canceled", done=True, ok=False, message="已手动取消绑定")
                    return
                if events["bind_error"]:
                    raise RuntimeError(events["bind_error"])
                if events["bind_ok"]:
                    break
                if events["qr_status"] == "expired":
                    raise RuntimeError("二维码已过期，请重新点击绑定")
                page.wait_for_timeout(400)

            if not events["bind_ok"]:
                raise RuntimeError("等待扫码绑定超时")

            # 绑定成功：等待页面落盘 Set-Cookie 并刷新账号信息
            page.wait_for_timeout(1500)
            bound_snap = _fetch_account_snapshot(page)
            bound_ck = _export_merged_cookies(ctx, base_cookies)
            auto_sec = max(0, int(args.auto_unbind_sec))

            bound_sname = str(bound_snap.get("douyinScreenName") or "")
            save_state(
                phase="bound_countdown" if auto_sec > 0 else "done_bound",
                done=(auto_sec <= 0),
                ok=True,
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

            # 可配置秒数倒计时，支持中途取消自动解绑或立即解绑
            t_end = time.time() + auto_sec
            last_rem = auto_sec
            while time.time() < t_end:
                ctrl = _read_control(control_path)
                if ctrl == "cancel_auto_unbind":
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
                        message=f"绑定成功（{bound_snap.get('douyinScreenName') or '抖音已绑定'}），已保存新 CK；{rem} 秒后自动解绑…",
                    )
                page.wait_for_timeout(400)

            # 回到设置页触发官方解绑
            save_state(phase="unbinding", countdownSec=0, message="正在自动解绑抖音并再次获取最新 CK…")
            page.goto(SETTING_URL, wait_until="domcontentloaded", timeout=45000)
            page.wait_for_timeout(2000)
            if not _click_douyin_button(page, "unbind"):
                raise RuntimeError("自动解绑失败：未在设置页找到「解绑」按钮（绑定时的 CK 已保存）")
            page.wait_for_timeout(1200)
            _confirm_unbind_dialog(page)
            ub_deadline = time.time() + 25
            while time.time() < ub_deadline and not events["unbind_ok"] and not events["unbind_error"]:
                page.wait_for_timeout(400)
            if events["unbind_error"]:
                raise RuntimeError(events["unbind_error"])
            page.wait_for_timeout(1500)
            final_snap = _fetch_account_snapshot(page)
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
                error=str(exc),
                message=f"操作失败：{exc}",
            )
            sys.exit(1)
        finally:
            try:
                ctx.close()
                browser.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
