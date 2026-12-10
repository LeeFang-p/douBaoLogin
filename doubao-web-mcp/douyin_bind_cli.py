# -*- coding: utf-8 -*-
"""豆包账号绑定 / 解绑抖音官方 OAuth 纯协议执行器（curl_cffi Chrome-146 TLS · 零浏览器开销）。

根因与架构说明：
  1. 为何弃用无头浏览器（Playwright/Chromium）：
     - 在无独立 GPU 的 2C2G 云服务器上启动全新 Playwright 上下文时，空 localStorage 会生成全新的
       `bd-ticket-guard-ree-public-key` 公私钥对，与短信登录时签发 `d_ticket / sessionid` 绑定的密钥不一致，
       导致 `accounts.doubao.com/passport/web/auth/bind/` 触发防劫持校验报错「会话过期，请重新登录」，甚至直接吊销原 30 天登录态；
     - 同时无头 Chromium 占用 250~400MB 内存，高并发或异常中断易产生孤儿进程。
  2. 纯 HTTP 协议直连闭环（0 浏览器进程、<10MB 内存、~0.3s 出二维码）：
     - 预检阶段：通过 `curl_cffi` (Chrome 146 TLS) 校验 `accounts.doubao.com/passport/account/info/v2/` 与
       `www.doubao.com/alice/user/get_account_info`，若豆包会话本身已过期，0.2s 内直接报错拦截，绝不让用户白扫二维码；
     - 抖音扫码阶段：使用完全隔离、零豆包 Cookie 的匿名 `curl_cffi` 会话请求官方 `open.douyin.com/oauth/get_qrcode/`
       与 `open.douyin.com/oauth/check_qrcode/`，手机确认授权后直接拿到官方一次性 OAuth `code`；
     - 绑定与自动/手动解绑阶段：使用 `x-tt-passport-aid-sign` + `sign` + `qs` + `x-tt-passport-csrf-token`
       直连 `POST https://accounts.doubao.com/passport/web/auth/bind/` 与 `/passport/web/auth/unbind/`，
       实时吸收全部 `Set-Cookie`（含新 `passport_mfa_token` / `d_ticket` / 轮换会话票据）并回写最新账号信息。
"""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import signal
import sys
import time
from typing import Any, Dict, List, Tuple
from urllib.parse import parse_qs, urlencode, urlparse

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from browser_persona import (  # noqa: E402
    CURL_IMPERSONATE,
    WEB_PC_VERSION,
    WEB_SEC_CH_UA,
    WEB_SEC_CH_UA_MOBILE,
    WEB_SEC_CH_UA_PLATFORM,
    WEB_UA,
    format_cookie_header,
    get_ascii_ca_bundle,
)
from curl_cffi import CurlOpt, requests as creq  # noqa: E402

PASSPORT_AID = "582478"
WEB_AID = "497858"
PASSPORT_APP_KEY = "2094abfcccefaeaffd24c622475fba10"
DOUYIN_CLIENT_KEY = "awi9bxweb2hc2yb9"
DOUYIN_PLATFORM_APP_ID = "15583"
DOUBAO_REDIRECT_URI = "https://www.doubao.com/auth/callback"

CORE_PROTECTED_AUTH_KEYS = {
    "sessionid",
    "sessionid_ss",
    "sid_tt",
    "uid_tt",
    "uid_tt_ss",
    "sid_ucp_v1",
    "ssid_ucp_v1",
}


def _atomic_write_json(path: Path, data: dict) -> None:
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


def _load_cookies_dict(cookie_file: Path) -> Dict[str, str]:
    raw = json.loads(cookie_file.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        out: Dict[str, str] = {}
        for item in raw:
            if isinstance(item, dict) and item.get("name"):
                out[str(item["name"])] = str(item.get("value") or "")
        return out
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items() if v is not None}
    return {}


def _extract_raw_set_cookies(resp: Any) -> List[str]:
    out: List[str] = []
    hdrs = getattr(resp, "headers", None)
    if hdrs is None:
        return out
    if hasattr(hdrs, "get_list"):
        try:
            out.extend([str(v) for v in hdrs.get_list("set-cookie") if v])
        except Exception:
            pass
    elif hasattr(hdrs, "multi_items"):
        try:
            for k, v in hdrs.multi_items():
                if str(k).lower() == "set-cookie" and v:
                    out.append(str(v))
        except Exception:
            pass
    if not out:
        raw_sc = hdrs.get("set-cookie") or hdrs.get("Set-Cookie")
        if isinstance(raw_sc, list):
            out.extend([str(v) for v in raw_sc if v])
        elif isinstance(raw_sc, str) and raw_sc.strip():
            out.append(raw_sc.strip())
    return out


def _absorb_set_cookies(resp: Any, ck_dict: Dict[str, str]) -> int:
    """将 HTTP 响应中的 Set-Cookie 安全合并到账号 Cookie 字典，严防 21600s 游客态或空值覆盖核心凭证。"""
    changed = 0
    for item in _extract_raw_set_cookies(resp):
        parts = [p.strip() for p in str(item).split(";") if p.strip()]
        if not parts or "=" not in parts[0]:
            continue
        name, val = parts[0].split("=", 1)
        name = name.strip()
        val = val.strip()
        if not name:
            continue
        low_item = item.lower()
        is_delete = (
            val == ""
            or "max-age=0" in low_item
            or "max-age=-" in low_item
            or "1970" in low_item
        )
        if is_delete:
            if name not in CORE_PROTECTED_AUTH_KEYS and name != "sid_guard" and name in ck_dict:
                ck_dict.pop(name, None)
                changed += 1
            continue
        if name == "sid_guard" and ("|21600|" in val or "%7c21600%7c" in val.lower()):
            continue
        if ck_dict.get(name) != val:
            ck_dict[name] = val
            changed += 1
    return changed


def _new_curl_session(proxy: str = "") -> creq.Session:
    ca_bundle = get_ascii_ca_bundle()
    kw: Dict[str, Any] = {
        "impersonate": CURL_IMPERSONATE,
        "trust_env": False,
        "curl_options": {CurlOpt.IPRESOLVE: 1},
    }
    if proxy and proxy.strip():
        kw["proxy"] = proxy.strip()
    if ca_bundle:
        kw["verify"] = ca_bundle
    return creq.Session(**kw)


def _hmac_hex(key: bytes, data: bytes) -> str:
    return hmac.new(key, data, hashlib.sha256).hexdigest()


def _common_ts() -> str:
    now = datetime.now(timezone.utc)
    dt = datetime(now.year, now.month, now.day, 12, 0, 0, tzinfo=timezone.utc)
    return str(int(dt.timestamp()))


def _make_aid_sign(api_path: str, ts: str, aid: str = PASSPORT_AID, app_key: str = PASSPORT_APP_KEY) -> str:
    seed = bytes.fromhex(_hmac_hex(ts.encode("utf-8"), app_key.encode("utf-8")))
    derived = b""
    block = b""
    counter = 0
    while len(derived) < 32:
        counter += 1
        block = bytes.fromhex(_hmac_hex(seed, block + bytes([counter])))
        derived += block
    return _hmac_hex(derived[:32], f"aid={aid}&path={api_path}&ts={ts}".encode("utf-8"))


def _xor_hex_sdk(text: str) -> str:
    return "".join(f"{b ^ 5:x}" for b in text.encode("utf-8"))


def _build_source_info() -> str:
    now_ms = int(time.time() * 1000)
    info = {
        "hardwareConcurrency": 8,
        "webdriver": False,
        "chromedriver": False,
        "shelldriver": False,
        "plugins": 5,
        "innerHeight": 820,
        "innerWidth": 1240,
        "outerHeight": 900,
        "outerWidth": 1240,
        "webgl": {
            "vendor": "Google Inc. (Intel)",
            "renderer": "ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        },
        "automation": {
            "s": "00000000",
            "c": "0001",
            "p": "0000000",
            "s1": "00000000",
            "c1": "0000",
            "p1": "0",
        },
        "performance": {
            "timeOrigin": now_ms - 8420,
            "usedJSHeapSize": 28450000,
            "navigationTiming": {
                "decodedBodySize": 13172,
                "entryType": "navigation",
                "initiatorType": "navigation",
                "name": (
                    "https://www.doubao.com/flow-account/setting-flow-pc"
                    "?biz_name=doubao&is_setting_iframe=1&locale=zh"
                    "&setting_host_origin=https%3A%2F%2Fwww.doubao.com"
                ),
                "renderBlockingStatus": "non-blocking",
                "serverTiming": "",
                "guleStart": "none",
                "guleDuration": "none",
            },
        },
        "browser": {
            "t": f"0{now_ms}",
            "bit_protocol": "",
            "bit_helper": False,
        },
    }
    return _xor_hex_sdk(json.dumps(info, separators=(",", ":")))


def _resolve_fp(ck_dict: Dict[str, str]) -> str:
    svid = str(ck_dict.get("s_v_web_id") or "").strip()
    if svid and not (svid.startswith("verify_") and svid[7:].isdigit()):
        return svid
    fp_val = str(ck_dict.get("fp") or "").strip()
    if fp_val and not (fp_val.startswith("verify_") and fp_val[7:].isdigit()):
        return fp_val
    did = str(ck_dict.get("device_id") or "").strip()
    return svid or fp_val or (f"verify_{did}" if did else "")


def _base_doubao_headers(ck_dict: Dict[str, str], *, host: str = "https://accounts.doubao.com") -> Dict[str, str]:
    is_main = "www.doubao.com" in host
    csrf = str(ck_dict.get("passport_csrf_token") or ck_dict.get("passport_csrf_token_default") or "").strip()
    hdrs = {
        "User-Agent": WEB_UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Origin": "https://www.doubao.com",
        "Referer": "https://www.doubao.com/",
        "sec-ch-ua": WEB_SEC_CH_UA,
        "sec-ch-ua-mobile": WEB_SEC_CH_UA_MOBILE,
        "sec-ch-ua-platform": WEB_SEC_CH_UA_PLATFORM,
        "sec-fetch-site": "same-origin" if is_main else "same-site",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
        "Cookie": format_cookie_header(ck_dict),
    }
    if csrf:
        hdrs["x-tt-passport-csrf-token"] = csrf
    return hdrs


def _ensure_csrf_token(sess: creq.Session, ck_dict: Dict[str, str]) -> None:
    if ck_dict.get("passport_csrf_token") or ck_dict.get("passport_csrf_token_default"):
        return
    try:
        url = (
            f"https://accounts.doubao.com/passport/safe/csrf_token/"
            f"?version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid={PASSPORT_AID}&os=windows"
        )
        r = sess.get(url, headers=_base_doubao_headers(ck_dict, host="https://accounts.doubao.com"), timeout=10)
        _absorb_set_cookies(r, ck_dict)
        j = r.json()
        tok = str(((j or {}).get("data") or {}).get("passport_csrf_token") or "").strip()
        if tok and not ck_dict.get("passport_csrf_token"):
            ck_dict["passport_csrf_token"] = tok
            ck_dict["passport_csrf_token_default"] = tok
    except Exception:
        pass


def _passport_post(
    sess: creq.Session,
    ck_dict: Dict[str, str],
    api_path: str,
    form_data: Dict[str, str],
    *,
    host: str = "https://accounts.doubao.com",
    aid: str = PASSPORT_AID,
) -> Dict[str, Any]:
    _ensure_csrf_token(sess, ck_dict)
    ts = _common_ts()
    trace_id = secrets.token_hex(4)
    fp_val = _resolve_fp(ck_dict)
    params: Dict[str, str] = {
        "passport_jssdk_version": "4.4.6",
        "passport_jssdk_type": "normal",
        "is_from_ttaccountsdk": "1",
        "aid": aid,
        "language": "zh",
        "account_app_language": "zh-CN",
        "ts": ts,
        "p_ca": "4.0.26",
        "p_ca_real": "1.0.0.1069",
        "fp": fp_val,
        "verifyFp": fp_val,
        "multi_login": "1",
        "account_sdk_source": "web",
        "account_sdk_source_info": _build_source_info(),
        "biz_trace_id": trace_id,
        "device_platform": "web",
        "device_id": "",
        "os_type": "1",
        "terminal_type": "1",
    }
    p_keys = sorted(params.keys())[:10]
    p_str = "&".join(f"{k}={params[k]}" for k in p_keys)
    d_str = "&".join(f"{k}={form_data[k]}" for k in sorted(form_data.keys()))
    raw = f"{p_str}&{d_str}&app_key={PASSPORT_APP_KEY}"
    params["sign"] = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    params["qs"] = _xor_hex_sdk(",".join(p_keys))

    url = f"{host}{api_path}?{urlencode(params)}"
    hdrs = _base_doubao_headers(ck_dict, host=host)
    hdrs["Content-Type"] = "application/x-www-form-urlencoded"
    hdrs["x-tt-passport-trace-id"] = trace_id
    hdrs["x-tt-passport-aid-sign"] = _make_aid_sign(api_path, ts, aid, PASSPORT_APP_KEY)

    resp = sess.post(url, data=urlencode(form_data), headers=hdrs, timeout=15)
    _absorb_set_cookies(resp, ck_dict)
    # 同步吸收响应头里的 d_ticket（若 Set-Cookie 未覆盖）
    dt_hdr = resp.headers.get("d_ticket") or resp.headers.get("d-ticket")
    if dt_hdr and str(dt_hdr).strip():
        ck_dict["d_ticket"] = str(dt_hdr).strip()
    return resp.json()


def _extract_douyin_from_connects(connects: Any) -> Tuple[bool, str]:
    if not isinstance(connects, list):
        return False, ""
    for item in connects:
        if not isinstance(item, dict):
            continue
        plat = str(item.get("platform") or item.get("platform_name") or "").strip().lower()
        app_id = int(item.get("platform_app_id") or 0) if str(item.get("platform_app_id") or "").isdigit() else 0
        if plat in ("aweme_v2", "aweme", "douyin") or app_id == 15583:
            sname = str(
                item.get("platform_screen_name")
                or item.get("screen_name")
                or item.get("nickname")
                or item.get("name")
                or ""
            ).strip()
            return True, sname
    return False, ""


def _fetch_account_snapshot(sess: creq.Session, ck_dict: Dict[str, str]) -> Dict[str, Any]:
    """纯 HTTP 校验豆包登录态有效性并读取当前抖音绑定关系，同时吸收 Set-Cookie。"""
    snap: Dict[str, Any] = {
        "sessionOk": False,
        "sessionExpired": False,
        "sessionError": "",
        "user": {},
        "connects": [],
        "douyinBound": False,
        "douyinScreenName": "",
    }
    fp_val = _resolve_fp(ck_dict)
    qs_dict = {
        "aid": WEB_AID,
        "account_sdk_source": "web",
        "sdk_version": "2.2.12-beta.3",
        "account_app_language": "zh-CN",
        "language": "zh",
        "is_from_ttaccountsdk": "1",
    }
    if fp_val:
        qs_dict["fp"] = fp_val
        qs_dict["verifyFp"] = fp_val
    qs_str = urlencode(qs_dict)

    passport_data: Dict[str, Any] = {}
    last_desc = ""
    last_code = 0

    for host in ("https://accounts.doubao.com", "https://www.doubao.com"):
        try:
            r = sess.get(
                f"{host}/passport/account/info/v2/?{qs_str}",
                headers=_base_doubao_headers(ck_dict, host=host),
                timeout=12,
            )
            _absorb_set_cookies(r, ck_dict)
            j = r.json()
            d = (j or {}).get("data") or {}
            uid = str(d.get("user_id_str") or d.get("user_id") or "").strip()
            if str((j or {}).get("message") or "").lower() == "success" and uid:
                snap["sessionOk"] = True
                passport_data = d
                break
            last_code = int(d.get("error_code") or 0) if str(d.get("error_code") or "").lstrip("-").isdigit() else 0
            last_desc = str(d.get("description") or (j or {}).get("message") or "").strip()
            if last_code == 13 or any(k in last_desc for k in ("会话过期", "重新登录", "登录态已失效", "未登录")):
                snap["sessionExpired"] = True
        except Exception as exc:
            last_desc = str(exc)

    if not snap["sessionOk"]:
        snap["sessionError"] = last_desc or (f"error_code={last_code}" if last_code else "无法校验账号登录态")
        return snap

    bound_p, sname_p = _extract_douyin_from_connects(passport_data.get("connects"))
    if bound_p:
        snap["douyinBound"] = True
        snap["douyinScreenName"] = sname_p
        snap["connects"] = passport_data.get("connects") or []

    # 补充查询 /alice/user/get_account_info（获取实时 connect_account_info）
    alice_mobile = ""
    try:
        c_qs = {
            "version_code": "20800",
            "language": "zh",
            "device_platform": "web",
            "doubao_device_platform": "web",
            "aid": WEB_AID,
            "os": "windows",
            "real_aid": WEB_AID,
            "pc_version": WEB_PC_VERSION,
            "doubao_pc_version": WEB_PC_VERSION,
            "samantha_web": "1",
            "web_platform": "browser",
        }
        if ck_dict.get("device_id"):
            c_qs["device_id"] = str(ck_dict["device_id"])
        if ck_dict.get("web_id"):
            c_qs["web_id"] = str(ck_dict["web_id"])
        if fp_val:
            c_qs["fp"] = fp_val
        hdrs_alice = _base_doubao_headers(ck_dict, host="https://www.doubao.com")
        hdrs_alice["Content-Type"] = "application/json"
        r_alice = sess.post(
            f"https://www.doubao.com/alice/user/get_account_info?{urlencode(c_qs)}",
            data="{}",
            headers=hdrs_alice,
            timeout=12,
        )
        _absorb_set_cookies(r_alice, ck_dict)
        j_alice = r_alice.json()
        if (j_alice or {}).get("code") == 0 and isinstance((j_alice or {}).get("data"), dict):
            ad = j_alice["data"]
            alice_mobile = str((ad.get("base_account_info") or {}).get("mobile") or "").strip()
            conns = ad.get("connect_account_info")
            if isinstance(conns, list):
                snap["connects"] = conns
                bound_a, sname_a = _extract_douyin_from_connects(conns)
                snap["douyinBound"] = bound_a or bound_p
                if sname_a:
                    snap["douyinScreenName"] = sname_a
    except Exception:
        pass

    snap["user"] = {
        "userId": str(passport_data.get("user_id_str") or passport_data.get("user_id") or ""),
        "name": str(passport_data.get("name") or passport_data.get("screen_name") or ""),
        "avatar": str(passport_data.get("avatar_url") or ""),
        "mobile": str(passport_data.get("mobile") or alice_mobile or ""),
        "secUid": str(passport_data.get("sec_user_id") or ""),
    }
    return snap


def _request_douyin_qrcode(douyin_sess: creq.Session) -> Tuple[str, str, str, Dict[str, str]]:
    """向抖音开放平台申请官方 OAuth 扫码二维码（零豆包 Cookie 隔离会话）。"""
    state_obj = {
        "entry": "",
        "platform": "aweme_v2",
        "navigatePath": "/chat/?openInSettingModal=account",
        "type": "bind",
        "method": "custom_open",
        "timestamp": int(time.time() * 1000),
        "csrfToken": secrets.token_hex(16),
    }
    state_b64 = base64.b64encode(
        json.dumps(state_obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).decode("ascii")
    referer = (
        f"https://open.douyin.com/platform/oauth/pc/auth"
        f"?client_key={DOUYIN_CLIENT_KEY}&optionalScope=&client_id={DOUYIN_CLIENT_KEY}"
        f"&redirect_uri={urlencode({'u': DOUBAO_REDIRECT_URI})[2:]}"
        f"&response_type=code&scope=user_info&state={urlencode({'s': state_b64})[2:]}"
    )

    base_hdrs: Dict[str, str] = {
        "User-Agent": WEB_UA,
        "Accept-Language": "zh-CN,zh;q=0.9",
        "sec-ch-ua": WEB_SEC_CH_UA,
        "sec-ch-ua-mobile": WEB_SEC_CH_UA_MOBILE,
        "sec-ch-ua-platform": WEB_SEC_CH_UA_PLATFORM,
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
        "Referer": referer,
    }

    ware_csrf = ""
    try:
        h_resp = douyin_sess.head(
            "https://open.douyin.com/oauth/get_qrcode/",
            headers={
                **base_hdrs,
                "Accept": "*/*",
                "x-secsdk-csrf-request": "1",
                "x-secsdk-csrf-version": "1.2.22",
            },
            timeout=10,
        )
        raw_ware = str(h_resp.headers.get("x-ware-csrf-token") or "").strip()
        if raw_ware:
            parts = raw_ware.split(",")
            if len(parts) >= 2 and parts[1].strip():
                ware_csrf = parts[1].strip()
    except Exception:
        pass

    poll_hdrs = {
        **base_hdrs,
        "Accept": "application/json, text/javascript",
    }
    if ware_csrf:
        poll_hdrs["x-secsdk-csrf-token"] = ware_csrf

    qr_qs = urlencode({
        "passport_jssdk_version": "1.0.26",
        "passport_jssdk_type": "pro",
        "aid": "1128",
        "language": "zh",
        "client_key": DOUYIN_CLIENT_KEY,
        "scope": "user_info",
        "next": DOUBAO_REDIRECT_URI,
        "state": state_b64,
        "jump_type": "native",
        "optional_scope_check": "",
        "optional_scope_uncheck": "",
        "need_short_url": "true",
        "need_logo": "true",
        "customize_params": '{"comment_id":"","source":"pc_auth","not_skip_confirm":"true","enter_from":""}',
        "account_sdk_source": "web",
    })
    r_qr = douyin_sess.get(
        f"https://open.douyin.com/oauth/get_qrcode/?{qr_qs}",
        headers=poll_hdrs,
        timeout=12,
    )
    j_qr = r_qr.json()
    d_qr = (j_qr or {}).get("data") or {}
    qr_b64 = str(d_qr.get("qrcode") or "").strip()
    qr_token = str(d_qr.get("token") or "").strip()
    if not qr_b64 or not qr_token:
        desc = str(d_qr.get("description") or (j_qr or {}).get("message") or "未返回二维码数据")
        raise RuntimeError(f"向抖音开放平台申请授权二维码失败：{desc}")
    if not qr_b64.startswith("data:image"):
        qr_b64 = "data:image/png;base64," + qr_b64
    return qr_b64, qr_token, state_b64, poll_hdrs


def _poll_douyin_qrcode(
    douyin_sess: creq.Session,
    qr_token: str,
    state_b64: str,
    poll_hdrs: Dict[str, str],
) -> Tuple[str, str, str]:
    """轮询一次抖音二维码状态，返回 (status, oauth_code, error_desc)。"""
    chk_qs = urlencode({
        "passport_jssdk_version": "1.0.26",
        "passport_jssdk_type": "pro",
        "aid": "1128",
        "language": "zh",
        "client_key": DOUYIN_CLIENT_KEY,
        "token": qr_token,
        "scope": "user_info",
        "next": DOUBAO_REDIRECT_URI,
        "state": state_b64,
        "timestamp": str(int(time.time() * 1000)),
        "jump_type": "native",
        "optional_scope_check": "",
        "optional_scope_uncheck": "",
        "customize_params": '{"comment_id":"","source":"pc_auth","not_skip_confirm":"true","enter_from":""}',
        "account_sdk_source": "web",
    })
    r = douyin_sess.get(
        f"https://open.douyin.com/oauth/check_qrcode/?{chk_qs}",
        headers=poll_hdrs,
        timeout=10,
    )
    j = r.json()
    d = (j or {}).get("data") or {}
    st = str(d.get("status") or "").strip()
    code = str(d.get("code") or "").strip()
    if not code:
        redir = str(d.get("redirect_url") or "").strip()
        if redir and "code=" in redir:
            q = parse_qs(urlparse(redir).query)
            code = str((q.get("code") or [""])[0]).strip()
    err_desc = ""
    if not st and str((j or {}).get("message") or "").lower() == "error":
        err_desc = str(d.get("description") or f"check_qrcode error(code={d.get('error_code')})")
    return st, code, err_desc


def _format_passport_error(j: Dict[str, Any], action_label: str) -> str:
    d = (j or {}).get("data") or {}
    desc = str(d.get("description") or (j or {}).get("message") or "").strip()
    tips = str(d.get("dialog_tips") or "").strip()
    err_code = d.get("error_code")
    if desc and tips and tips not in desc:
        return f"{desc}（{tips}）"
    if desc:
        return desc
    return f"{action_label}失败（error_code={err_code}）"


def main() -> None:
    ap = argparse.ArgumentParser(description="豆包绑定/解绑抖音官方纯协议执行器")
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
    ck_dict = _load_cookies_dict(cookie_path)
    if not ck_dict.get("sessionid"):
        _atomic_write_json(state_path, {
            "phase": "error",
            "done": True,
            "ok": False,
            "sessionExpired": True,
            "error": "账号 Cookie 中缺少 sessionid，无法执行绑定/解绑",
            "updatedAt": int(time.time() * 1000),
        })
        sys.exit(1)

    aborted = {"sig": False}

    def _on_signal(_signum: Any, _frame: Any) -> None:
        aborted["sig"] = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    state: Dict[str, Any] = {
        "phase": "starting",
        "mode": args.mode,
        "done": False,
        "ok": False,
        "sessionExpired": False,
        "message": "正在校验豆包账号登录态并同步绑定信息…",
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
        "cookieCount": len(ck_dict),
        "updatedAt": int(time.time() * 1000),
    }

    def save_state(**patch: Any) -> None:
        state.update(patch)
        state["updatedAt"] = int(time.time() * 1000)
        _atomic_write_json(state_path, state)

    save_state()

    doubao_sess: creq.Session | None = None
    douyin_sess: creq.Session | None = None

    try:
        doubao_sess = _new_curl_session(args.proxy)
        prefetched_qr = None
        if args.mode == "bind":
            douyin_sess = _new_curl_session(args.proxy)
            with ThreadPoolExecutor(max_workers=2) as pool:
                f_snap = pool.submit(_fetch_account_snapshot, doubao_sess, ck_dict)
                f_qr = pool.submit(_request_douyin_qrcode, douyin_sess)
                init_snap = f_snap.result()
                if init_snap.get("sessionOk") and not init_snap.get("douyinBound"):
                    prefetched_qr = f_qr.result()
        else:
            init_snap = _fetch_account_snapshot(doubao_sess, ck_dict)

        if not init_snap.get("sessionOk"):
            err_detail = str(init_snap.get("sessionError") or "会话过期，请重新登录")
            is_exp = bool(init_snap.get("sessionExpired")) or ("会话过期" in err_detail) or ("重新登录" in err_detail)
            save_state(
                phase="error",
                done=True,
                ok=False,
                sessionExpired=is_exp,
                qrImage="",
                error=(
                    f"该豆包账号登录会话已失效（{err_detail}），请先重新登录该豆包号，或换其他有效账号进行绑定"
                    if is_exp
                    else f"校验豆包登录态失败：{err_detail}"
                ),
                message=(
                    f"该豆包账号登录会话已失效（{err_detail}），请先重新登录该豆包号，或换其他有效账号进行绑定"
                    if is_exp
                    else f"校验豆包登录态失败：{err_detail}"
                ),
            )
            sys.exit(1)

        # ---------- check 模式 ----------
        if args.mode == "check":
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
                cookies=dict(ck_dict),
                cookieCount=len(ck_dict),
                message=f"当前状态：{'已绑定抖音（' + (sname or '已绑') + '）' if is_bound else '未绑定抖音'}",
            )
            return

        # ---------- unbind 模式 ----------
        if args.mode == "unbind":
            if not init_snap.get("douyinBound"):
                save_state(
                    phase="done_unbound",
                    done=True,
                    ok=True,
                    douyinBound=False,
                    douyinScreenName="",
                    wasBoundBefore=False,
                    prevDouyinScreenName="",
                    user=init_snap.get("user") or {},
                    cookies=dict(ck_dict),
                    cookieCount=len(ck_dict),
                    message="该账号当前未绑定抖音，已刷新并保存最新 CK 与账号信息",
                )
                return

            prev_sname = str(init_snap.get("douyinScreenName") or "")
            save_state(
                phase="unbinding",
                wasBoundBefore=True,
                prevDouyinScreenName=prev_sname,
                message="正在向豆包官方提交解绑抖音并提取最新 CK…",
            )
            ub_res = _passport_post(
                doubao_sess,
                ck_dict,
                "/passport/web/auth/unbind/",
                {"platform": "aweme_v2"},
            )
            ub_code = ((ub_res or {}).get("data") or {}).get("error_code")
            if str((ub_res or {}).get("message") or "").lower() != "success" and ub_code != 1058:
                raise RuntimeError(_format_passport_error(ub_res, "解绑抖音"))

            after_snap = _fetch_account_snapshot(doubao_sess, ck_dict)
            save_state(
                phase="done_unbound",
                done=True,
                ok=True,
                douyinBound=bool(after_snap.get("douyinBound")) if after_snap.get("sessionOk") else False,
                douyinScreenName=str(after_snap.get("douyinScreenName") or "") if after_snap.get("sessionOk") else "",
                wasBoundBefore=True,
                prevDouyinScreenName=prev_sname,
                user=after_snap.get("user") or init_snap.get("user") or {},
                cookies=dict(ck_dict),
                cookieCount=len(ck_dict),
                message="解绑抖音成功，已更新最新 CK 与账号信息（已永久保留曾绑定记录）",
            )
            return

        # ---------- bind 模式 ----------
        if init_snap.get("douyinBound"):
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
                cookies=dict(ck_dict),
                cookieCount=len(ck_dict),
                message=f"该账号当前已绑定抖音（{sname or '已绑定'}），如需换绑请先点击「手动解绑」",
            )
            return

        if prefetched_qr:
            qr_b64, qr_token, state_b64, poll_hdrs = prefetched_qr
        else:
            save_state(phase="opening_qr", message="正在向抖音开放平台申请官方授权二维码…")
            if douyin_sess is None:
                douyin_sess = _new_curl_session(args.proxy)
            qr_b64, qr_token, state_b64, poll_hdrs = _request_douyin_qrcode(douyin_sess)

        save_state(
            phase="waiting_scan",
            qrImage=qr_b64,
            qrStatus="new",
            message="二维码已就绪，请使用手机抖音 App 扫码并点击确认授权",
        )

        scan_deadline = time.time() + max(45, min(240, int(args.timeout)))
        last_qr_status = "new"
        oauth_code = ""

        while time.time() < scan_deadline and not aborted["sig"]:
            if _read_control(control_path) == "cancel":
                save_state(phase="canceled", done=True, ok=False, qrImage="", message="已取消本次扫码绑定")
                return

            time.sleep(1.4)
            if aborted["sig"]:
                break
            if _read_control(control_path) == "cancel":
                save_state(phase="canceled", done=True, ok=False, qrImage="", message="已取消本次扫码绑定")
                return

            try:
                st, code, poll_err = _poll_douyin_qrcode(douyin_sess, qr_token, state_b64, poll_hdrs)
            except Exception:
                continue

            if code:
                oauth_code = code
                break
            if st == "expired":
                raise RuntimeError("二维码已过期，请点击重新获取二维码")
            if poll_err:
                raise RuntimeError(poll_err)
            if st and st != last_qr_status:
                last_qr_status = st
                if st == "scanned":
                    save_state(
                        phase="scanned",
                        qrStatus="scanned",
                        message="已扫码，请在手机抖音 App 上点击「同意 / 确认授权」…",
                    )

        if aborted["sig"]:
            save_state(phase="canceled", done=True, ok=False, qrImage="", message="绑定任务已终止")
            return

        if not oauth_code:
            raise RuntimeError("等待手机抖音扫码超时，请重新点击发起绑定")

        # 手机已确认授权：立即清空二维码并直连提交官方 /passport/web/auth/bind/
        save_state(
            phase="confirmed",
            qrStatus="confirmed",
            qrImage="",
            message="抖音已确认授权，正在提交豆包绑定并提取最新 CK…",
        )

        bind_res = _passport_post(
            doubao_sess,
            ck_dict,
            "/passport/web/auth/bind/",
            {
                "platform_app_id": DOUYIN_PLATFORM_APP_ID,
                "code": oauth_code,
            },
        )
        bind_data = (bind_res or {}).get("data") or {}
        bind_uid = str(bind_data.get("user_id_str") or bind_data.get("user_id") or "").strip()
        if str((bind_res or {}).get("message") or "").lower() != "success" and not bind_uid:
            raise RuntimeError(_format_passport_error(bind_res, "绑定抖音"))

        _, sname_from_bind = _extract_douyin_from_connects(bind_data.get("connects"))
        bound_snap = _fetch_account_snapshot(doubao_sess, ck_dict)
        bound_sname = str(
            sname_from_bind
            or bound_snap.get("douyinScreenName")
            or ""
        ).strip()
        bound_user = bound_snap.get("user") or {
            "userId": bind_uid or (init_snap.get("user") or {}).get("userId", ""),
            "name": str(bind_data.get("name") or bind_data.get("screen_name") or (init_snap.get("user") or {}).get("name", "")),
            "avatar": str(bind_data.get("avatar_url") or (init_snap.get("user") or {}).get("avatar", "")),
            "mobile": str(bind_data.get("mobile") or (init_snap.get("user") or {}).get("mobile", "")),
            "secUid": str(bind_data.get("sec_user_id") or (init_snap.get("user") or {}).get("secUid", "")),
        }

        auto_sec = max(0, int(args.auto_unbind_sec))
        save_state(
            phase="bound_countdown" if auto_sec > 0 else "done_bound",
            done=(auto_sec <= 0),
            ok=True,
            qrImage="",
            douyinBound=True,
            douyinScreenName=bound_sname,
            wasBoundBefore=True,
            prevDouyinScreenName=bound_sname,
            user=bound_user,
            cookies=dict(ck_dict),
            cookieCount=len(ck_dict),
            countdownSec=auto_sec,
            message=(
                f"绑定成功（{bound_sname or '抖音已绑定'}），已保存最新 CK；{auto_sec} 秒后自动解绑…"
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
            time.sleep(0.3)

        if aborted["sig"]:
            save_state(
                phase="done_bound",
                done=True,
                ok=True,
                countdownSec=0,
                message=f"服务中断前已完成绑定（{bound_sname or '已绑定'}），新 CK 已保存",
            )
            return

        # 执行自动解绑并再次提取解绑后最新 CK
        save_state(phase="unbinding", countdownSec=0, message="正在自动解绑抖音并再次获取最新 CK…")
        ub_res = _passport_post(
            doubao_sess,
            ck_dict,
            "/passport/web/auth/unbind/",
            {"platform": "aweme_v2"},
        )
        ub_code = ((ub_res or {}).get("data") or {}).get("error_code")
        if str((ub_res or {}).get("message") or "").lower() != "success" and ub_code != 1058:
            raise RuntimeError(f"绑定已完成（新 CK 已保存），但自动解绑失败：{_format_passport_error(ub_res, '自动解绑')}")

        final_snap = _fetch_account_snapshot(doubao_sess, ck_dict)
        save_state(
            phase="done_unbound",
            done=True,
            ok=True,
            douyinBound=bool(final_snap.get("douyinBound")) if final_snap.get("sessionOk") else False,
            douyinScreenName=str(final_snap.get("douyinScreenName") or "") if final_snap.get("sessionOk") else "",
            wasBoundBefore=True,
            prevDouyinScreenName=bound_sname,
            user=final_snap.get("user") or bound_user,
            cookies=dict(ck_dict),
            cookieCount=len(ck_dict),
            message=f"绑定（{bound_sname or '抖音'}）并自动解绑全部完成！最新 CK 与账号信息已落库（已记录曾绑定历史）",
        )
    except Exception as exc:
        err_str = str(exc)
        is_exp = ("会话过期" in err_str) or ("重新登录" in err_str)
        save_state(
            phase="error",
            done=True,
            ok=False,
            sessionExpired=is_exp,
            qrImage="",
            error=err_str,
            message=f"操作失败：{err_str}",
        )
        sys.exit(1)
    finally:
        for s in (douyin_sess, doubao_sess):
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass


if __name__ == "__main__":
    main()
