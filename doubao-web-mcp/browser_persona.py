# -*- coding: utf-8 -*-
"""统一 Web 浏览器人格、合法 fp 格式、独立硬件签名画像与 Set-Cookie 回写。"""

import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any, Dict, Optional

CHROME_MAJOR = os.environ.get("DOUBAO_CHROME_MAJOR", "146")
CURL_IMPERSONATE = os.environ.get("DOUBAO_CURL_IMPERSONATE", "chrome146")
WEB_UA = (
    f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    f"(KHTML, like Gecko) Chrome/{CHROME_MAJOR}.0.0.0 Safari/537.36"
)
WEB_SEC_CH_UA = f'"Chromium";v="{CHROME_MAJOR}", "Not-A.Brand";v="99", "Google Chrome";v="{CHROME_MAJOR}"'
WEB_SEC_CH_UA_MOBILE = "?0"
WEB_SEC_CH_UA_PLATFORM = '"Windows"'
WEB_PC_VERSION = "3.48.5"

_NUMERIC_VERIFY_RE = re.compile(r"^verify_\d+$")
NON_COOKIE_META_KEYS = {
    "device_id",
    "web_id",
    "fp",
    "_device_id",
    "_web_id",
    "ua",
    "chromeMajor",
    "chrome_major",
}


def _is_internal_cookie_key(key: str) -> bool:
    k = str(key or "").strip()
    return (not k) or k.startswith("_") or (k in NON_COOKIE_META_KEYS)


def format_cookie_header(cookies: Any) -> str:
    """组装标准 HTTP Cookie 头，自动剔除 device_id/web_id/fp 及一切 _ 前缀本地元数据键。"""
    if isinstance(cookies, dict):
        return "; ".join(
            f"{k}={v}"
            for k, v in cookies.items()
            if not _is_internal_cookie_key(k) and v is not None and str(v) != ""
        )
    if isinstance(cookies, list):
        out = []
        for c in cookies:
            if not isinstance(c, dict):
                continue
            k = str(c.get("name") or "").strip()
            v = c.get("value")
            if not _is_internal_cookie_key(k) and v is not None and str(v) != "":
                out.append(f"{k}={v}")
        return "; ".join(out)
    return ""

# 与 node-app/server/fingerprint.js 对齐的真实 Windows 桌面屏幕/硬件组合
_SIGN_SCREENS = [
    {"width": 1920, "height": 1080, "availHeight": 1040, "innerHeight": 950, "dpr": 1},
    {"width": 1536, "height": 864, "availHeight": 824, "innerHeight": 740, "dpr": 1.25},
    {"width": 1366, "height": 768, "availHeight": 728, "innerHeight": 644, "dpr": 1},
    {"width": 1600, "height": 900, "availHeight": 860, "innerHeight": 775, "dpr": 1},
    {"width": 2560, "height": 1440, "availHeight": 1392, "innerHeight": 1295, "dpr": 1},
    {"width": 2048, "height": 1152, "availHeight": 1104, "innerHeight": 1010, "dpr": 1.25},
]
_SIGN_CPUS = [4, 8, 8, 8, 12, 16]
_SIGN_MEMS = [4, 8, 8, 16]


def build_web_headers(
    referer: str = "https://www.doubao.com/",
    origin: str = "https://www.doubao.com",
    sec_fetch_site: str = "same-origin",
    content_type: str = "application/json",
    accept: str = "application/json, text/plain, */*",
    cookie_header: str = "",
    extra: Optional[Dict[str, str]] = None,
) -> Dict[str, str]:
    headers = {
        "User-Agent": WEB_UA,
        "Accept": accept,
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Origin": origin,
        "Referer": referer,
        "sec-ch-ua": WEB_SEC_CH_UA,
        "sec-ch-ua-mobile": WEB_SEC_CH_UA_MOBILE,
        "sec-ch-ua-platform": WEB_SEC_CH_UA_PLATFORM,
        "sec-fetch-site": sec_fetch_site,
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
        "priority": "u=1, i",
    }
    if content_type:
        headers["Content-Type"] = content_type
    if cookie_header:
        headers["Cookie"] = cookie_header
    if extra:
        headers.update(extra)
    return headers


def is_fake_numeric_fp(fp: str) -> bool:
    return bool(_NUMERIC_VERIFY_RE.match(str(fp or "").strip()))


def make_valid_verify_fp(seed: str = "") -> str:
    """生成符合 sec-sdk 结构的 verify_<ts36>_<8>_<4>_<4>_<4>_<12> 占位值，杜绝纯数字 verify_123。"""
    digest = hashlib.sha256(f"doubao_svid:{seed}".encode("utf-8")).digest()
    b36 = "0123456789abcdefghijklmnopqrstuvwxyz"
    b62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
    ts_part = "m" + "".join(b36[digest[i] % len(b36)] for i in range(7))

    def seg(offset: int, length: int) -> str:
        return "".join(b62[digest[(offset + i) % len(digest)] % len(b62)] for i in range(length))

    return f"verify_{ts_part}_{seg(7, 8)}_{seg(15, 4)}_{seg(19, 4)}_{seg(23, 4)}_{seg(27, 12)}"


def resolve_web_fp(cookies: Dict[str, Any], device_id: str = "") -> str:
    """仅返回由字节 sec-sdk 真实签发的 s_v_web_id；缺失时返回空串，绝不伪造假 verify_ 指纹。"""
    svid = str(cookies.get("s_v_web_id") or "").strip()
    if svid and not is_fake_numeric_fp(svid):
        return svid
    return ""


def derive_sign_profile(seed: str = "") -> Dict[str, Any]:
    """按账号/设备种子生成稳定一致的 X-Bogus 沙箱硬件配置，避免全号池同一套 1920x1080/8核/8G。"""
    digest = hashlib.sha256(f"doubao_hw:{seed}".encode("utf-8")).digest()
    scr = _SIGN_SCREENS[int.from_bytes(digest[0:4], "big") % len(_SIGN_SCREENS)]
    hw = _SIGN_CPUS[int.from_bytes(digest[4:8], "big") % len(_SIGN_CPUS)]
    mem = _SIGN_MEMS[int.from_bytes(digest[8:12], "big") % len(_SIGN_MEMS)]
    return {
        "screenWidth": scr["width"],
        "screenHeight": scr["height"],
        "availHeight": scr["availHeight"],
        "innerWidth": scr["width"],
        "innerHeight": scr["innerHeight"],
        "outerWidth": scr["width"],
        "outerHeight": scr["availHeight"],
        "dpr": scr["dpr"],
        "hw": hw,
        "mem": mem,
    }


def load_sign_profile_from_fp_file(fp_file: str = "", fallback_seed: str = "") -> Dict[str, Any]:
    """优先读取注册期落盘的 .doubao-devices/<phone>.fingerprint.json，使 X-Bogus 硬件画像与浏览器完全一致。"""
    if fp_file:
        try:
            p = Path(fp_file)
            if p.exists():
                raw = json.loads(p.read_text(encoding="utf-8"))
                prof = raw.get("profile") if isinstance(raw, dict) else None
                if isinstance(prof, dict):
                    scr = prof.get("screen") or {}
                    win = prof.get("win") or {}
                    hw = prof.get("hardware") or {}
                    sw = int(scr.get("width") or 0)
                    sh = int(scr.get("height") or 0)
                    if sw >= 800 and sh >= 600:
                        ah = int(scr.get("availHeight") or max(600, sh - 40))
                        return {
                            "screenWidth": sw,
                            "screenHeight": sh,
                            "availHeight": ah,
                            "innerWidth": int(win.get("innerWidth") or sw),
                            "innerHeight": int(win.get("innerHeight") or max(500, ah - 90)),
                            "outerWidth": int(win.get("outerWidth") or sw),
                            "outerHeight": int(win.get("outerHeight") or ah),
                            "dpr": float(scr.get("dpr") or 1),
                            "hw": int(hw.get("hardwareConcurrency") or 8),
                            "mem": int(hw.get("deviceMemory") or 8),
                        }
        except Exception:
            pass
    return derive_sign_profile(fallback_seed)


def absorb_cookie_updates(
    incoming: Optional[Dict[str, str]],
    target_cookies: Dict[str, Any],
    cookie_file: Optional[str] = None,
) -> bool:
    """将服务端下发的 Set-Cookie（如 msToken/ttwid/tt_scid）回填到字典与落盘文件。"""
    if not incoming or not isinstance(target_cookies, dict):
        return False
    changed = False
    for k, v in incoming.items():
        if not k or _is_internal_cookie_key(k) or v is None:
            continue
        val = str(v).strip()
        if not val:
            continue
        # 不覆盖已被清空或仅短态异常的值
        if str(target_cookies.get(k) or "") != val:
            target_cookies[k] = val
            changed = True
    if changed and cookie_file:
        try:
            p = Path(cookie_file)
            if p.exists():
                raw_obj = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(raw_obj, dict) and isinstance(raw_obj.get("cookies"), dict):
                    raw_obj["cookies"].update({k: v for k, v in target_cookies.items() if isinstance(v, str)})
                    out_text = json.dumps(raw_obj, ensure_ascii=False, indent=2) + "\n"
                else:
                    out_text = json.dumps(target_cookies, ensure_ascii=False, indent=2) + "\n"
                tmp = p.with_suffix(p.suffix + ".tmp")
                tmp.write_text(out_text, encoding="utf-8")
                os.replace(tmp, p)
        except Exception:
            pass
    return changed


def _extract_timeout(timeout: Any, default: float = 120.0):
    if timeout is None:
        return default
    if isinstance(timeout, (int, float)):
        return float(timeout)
    # httpx.Timeout / aiohttp.ClientTimeout 兼容
    total = getattr(timeout, "total", None)
    if total is not None:
        return float(total)
    read = getattr(timeout, "read", None)
    conn = getattr(timeout, "connect", None)
    sock_read = getattr(timeout, "sock_read", None)
    if sock_read is not None:
        return (float(conn or 30.0), float(sock_read))
    if conn is not None and read is not None:
        return (float(conn), float(read))
    if read is not None:
        return float(read)
    return default


class _SyncStreamCtx:
    def __init__(self, session, method: str, url: str, on_cookies=None, **kwargs):
        self._session = session
        self._method = method
        self._url = url
        self._on_cookies = on_cookies
        self._kwargs = kwargs
        self._resp = None

    def __enter__(self):
        self._kwargs["stream"] = True
        self._resp = self._session.request(self._method, self._url, **self._kwargs)
        if self._on_cookies:
            try:
                ck = dict(self._session.cookies)
                if ck:
                    self._on_cookies(ck)
            except Exception:
                pass
        self._session.cookies.clear()
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._resp is not None and hasattr(self._resp, "close"):
            try:
                self._resp.close()
            except Exception:
                pass

    def raise_for_status(self):
        if self._resp is not None and self._resp.status_code >= 400:
            raise RuntimeError(f"HTTP {self._resp.status_code}")

    def iter_bytes(self, chunk_size: int = 65536):
        if self._resp is None:
            return iter(())
        return self._resp.iter_content(chunk_size=chunk_size)


def get_ascii_ca_bundle() -> Optional[str]:
    """Windows 下若项目路径含中文，libcurl 读非 ASCII CAfile 会报 curl(77)；复制到纯 ASCII 临时目录保持全 TLS 校验。"""
    try:
        import certifi
        src = certifi.where()
    except Exception:
        return None
    if not src or not os.path.exists(src):
        return None
    if os.name != "nt" or all(ord(c) < 128 for c in src):
        return src
    candidates = [tempfile.gettempdir(), r"C:\Windows\Temp", r"C:\Temp"]
    for base in candidates:
        if not base or not all(ord(c) < 128 for c in base):
            continue
        try:
            os.makedirs(base, exist_ok=True)
            dst = os.path.join(base, "doubao_curl_cacert.pem")
            src_size = os.path.getsize(src)
            if not os.path.exists(dst) or os.path.getsize(dst) != src_size:
                shutil.copyfile(src, dst)
            return dst
        except Exception:
            continue
    return src


class CurlSyncCompatClient:
    """兼容 httpx.Client 接口，底层走 curl_cffi Chrome 146 TLS/HTTP2 指纹并回写 Set-Cookie。"""

    def __init__(self, proxy: Optional[str] = None, trust_env: bool = False, on_cookies=None, timeout: float = 120.0):
        from curl_cffi import requests as cr
        self._on_cookies = on_cookies
        self._default_timeout = _extract_timeout(timeout, 120.0)
        ca_bundle = get_ascii_ca_bundle()
        sess_kwargs: Dict[str, Any] = {
            "impersonate": CURL_IMPERSONATE,
            "proxy": proxy or None,
            "trust_env": trust_env,
        }
        if ca_bundle:
            sess_kwargs["verify"] = ca_bundle
        self._sess = cr.Session(**sess_kwargs)

    def _absorb(self, resp):
        if self._on_cookies:
            try:
                ck = dict(getattr(resp, "cookies", {}) or {})
                ck.update(dict(self._sess.cookies))
                if ck:
                    self._on_cookies(ck)
            except Exception:
                pass
        try:
            self._sess.cookies.clear()
        except Exception:
            pass

    def _prep(self, kwargs: dict) -> dict:
        out = dict(kwargs)
        if "content" in out:
            out["data"] = out.pop("content")
        out["timeout"] = _extract_timeout(out.get("timeout"), self._default_timeout)
        return out

    def get(self, url: str, **kwargs):
        resp = self._sess.get(url, **self._prep(kwargs))
        self._absorb(resp)
        return resp

    def post(self, url: str, **kwargs):
        resp = self._sess.post(url, **self._prep(kwargs))
        self._absorb(resp)
        return resp

    def stream(self, method: str, url: str, **kwargs):
        return _SyncStreamCtx(self._sess, method, url, on_cookies=self._on_cookies, **self._prep(kwargs))

    def close(self):
        try:
            self._sess.close()
        except Exception:
            pass


class _AsyncLineReader:
    def __init__(self, resp):
        self._resp = resp

    def __aiter__(self):
        return self._resp.aiter_lines(decode_unicode=False)


class _AsyncRespWrapper:
    def __init__(self, sess, resp, on_cookies=None):
        self._sess = sess
        self._resp = resp
        self._on_cookies = on_cookies
        self.status = int(resp.status_code)
        self.headers = resp.headers
        self.content = _AsyncLineReader(resp)

    def _emit_cookies(self):
        if self._on_cookies:
            try:
                ck = dict(getattr(self._resp, "cookies", {}) or {})
                ck.update(dict(self._sess.cookies))
                if ck:
                    self._on_cookies(ck)
            except Exception:
                pass
        try:
            self._sess.cookies.clear()
        except Exception:
            pass

    async def read(self) -> bytes:
        chunks = []
        async for chunk in self._resp.aiter_content():
            chunks.append(chunk)
        self._emit_cookies()
        return b"".join(chunks)

    async def text(self) -> str:
        raw = await self.read()
        return raw.decode("utf-8", errors="replace")

    async def json(self):
        return json.loads(await self.text())


class _AsyncReqCtx:
    def __init__(self, sess, method: str, url: str, default_headers: dict, cookie_header: str, on_cookies=None, **kwargs):
        self._sess = sess
        self._method = method
        self._url = url
        self._default_headers = default_headers
        self._cookie_header = cookie_header
        self._on_cookies = on_cookies
        self._kwargs = kwargs
        self._resp = None
        self._wrapper = None

    async def __aenter__(self):
        kw = dict(self._kwargs)
        hdrs = dict(self._default_headers)
        req_hdrs = kw.pop("headers", None) or {}
        hdrs.update(req_hdrs)
        if self._cookie_header and "Cookie" not in hdrs and "cookie" not in hdrs:
            hdrs["Cookie"] = self._cookie_header
        kw["headers"] = hdrs
        kw["timeout"] = _extract_timeout(kw.get("timeout"), 120.0)
        kw["stream"] = True
        self._resp = await self._sess.request(self._method, self._url, **kw)
        self._wrapper = _AsyncRespWrapper(self._sess, self._resp, on_cookies=self._on_cookies)
        if self._on_cookies:
            try:
                ck = dict(self._sess.cookies)
                if ck:
                    self._on_cookies(ck)
            except Exception:
                pass
        return self._wrapper

    async def __aexit__(self, exc_type, exc, tb):
        if self._wrapper is not None:
            self._wrapper._emit_cookies()
        if self._resp is not None and hasattr(self._resp, "aclose"):
            try:
                await self._resp.aclose()
            except Exception:
                pass


class CurlAsyncSessionCompat:
    """兼容 aiohttp.ClientSession 接口，底层走 curl_cffi Chrome 146 TLS/HTTP2 指纹并吸收 Set-Cookie。"""

    def __init__(
        self,
        cookies: Dict[str, Any],
        headers: Dict[str, str],
        trust_env: bool = False,
        proxy: Optional[str] = None,
        on_cookies=None,
    ):
        from curl_cffi import requests as cr
        self._default_headers = dict(headers or {})
        self._on_cookies = on_cookies
        self._cookies_ref = cookies
        ca_bundle = get_ascii_ca_bundle()
        sess_kwargs: Dict[str, Any] = {
            "impersonate": CURL_IMPERSONATE,
            "trust_env": trust_env,
        }
        if proxy:
            sess_kwargs["proxy"] = proxy
        if ca_bundle:
            sess_kwargs["verify"] = ca_bundle
        self._sess = cr.AsyncSession(**sess_kwargs)

    def _cookie_str(self) -> str:
        return format_cookie_header(self._cookies_ref)

    def get(self, url: str, **kwargs):
        return _AsyncReqCtx(self._sess, "GET", url, self._default_headers, self._cookie_str(), on_cookies=self._on_cookies, **kwargs)

    def post(self, url: str, **kwargs):
        return _AsyncReqCtx(self._sess, "POST", url, self._default_headers, self._cookie_str(), on_cookies=self._on_cookies, **kwargs)

    async def close(self):
        try:
            await self._sess.close()
        except Exception:
            pass

