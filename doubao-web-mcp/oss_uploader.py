"""雨云 OSS（S3 兼容）上传与预签名下载 URL。

2026-12-03 接入：endpoint https://cn-nb2.rains3.com（path-style）。
纯 Python 实现 AWS SigV4（hashlib/hmac，无第三方依赖）：
  - put_file: 上传本地文件（PUT object）
  - presigned_get: 生成带签名的临时下载 URL（SigV4 query auth，
    最长 604800 秒 = 7 天，正好满足需求）
  - list_buckets: 列举 bucket（用于自动发现 bucket 名）

凭证来源优先级：CLI 参数 > 环境变量 > oss-config.json。
"""

import hashlib
import hmac
import json
import mimetypes
import os
import ssl
from datetime import datetime, timezone
from email.utils import formatdate
from urllib.parse import quote, urlencode

import aiohttp
try:
    import certifi as _certifi
except Exception:
    _certifi = None


def _build_ssl_context():
    """Windows Server 新镜像根证书库未预载雨云 OSS CA，显式加载 certifi 根证书束避免 CERTIFICATE_VERIFY_FAILED。"""
    if _certifi is not None:
        try:
            return ssl.create_default_context(cafile=_certifi.where())
        except Exception:
            pass
    return ssl.create_default_context()


def _make_session():
    return aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=_build_ssl_context()))

try:
    from browser_persona import WEB_UA as _CDN_WEB_UA, WEB_SEC_CH_UA as _CDN_SEC_CH_UA
except Exception:
    _CDN_WEB_UA = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"
    )
    _CDN_SEC_CH_UA = '"Chromium";v="146", "Not-A.Brand";v="99", "Google Chrome";v="146"'

_CDN_PULL_HEADERS = {
    "User-Agent": _CDN_WEB_UA,
    "Accept": "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "Origin": "https://www.doubao.com",
    "Referer": "https://www.doubao.com/",
    "sec-ch-ua": _CDN_SEC_CH_UA,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "video",
}

def _build_cdn_pull_headers(key: str = "", src_url: str = "") -> dict:
    probe = f"{key} {src_url.split('?', 1)[0]}".lower()
    is_img = any(probe.endswith(ext) or f"{ext} " in probe for ext in (".jpg", ".jpeg", ".png", ".webp", ".gif"))
    hdrs = dict(_CDN_PULL_HEADERS)
    if is_img:
        hdrs["sec-fetch-dest"] = "image"
        hdrs["Accept"] = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
    return hdrs


DEFAULT_ENDPOINT = "https://cn-nb2.rains3.com"
DEFAULT_REGION = "cn-nb2"
# SigV4 预签名 URL 最长 7 天
MAX_PRESIGN = 604800

CONFIG_FILE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "oss-config.json")


def load_config(**overrides):
    """读取 OSS 配置：参数 > 环境变量 > oss-config.json。"""
    cfg = {}
    if os.path.exists(CONFIG_FILE):
        try:
            with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                cfg = json.load(f)
        except Exception:
            cfg = {}
    cfg.update({k: v for k, v in {
        "endpoint": overrides.get("endpoint") or os.environ.get("OSS_ENDPOINT"),
        "region": overrides.get("region") or os.environ.get("OSS_REGION"),
        "access_key": overrides.get("access_key") or os.environ.get("OSS_ACCESS_KEY"),
        "secret_key": overrides.get("secret_key") or os.environ.get("OSS_SECRET_KEY"),
        "bucket": overrides.get("bucket") or os.environ.get("OSS_BUCKET"),
    }.items() if v})
    return cfg


def save_config(cfg):
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)


# ---------------- SigV4 核心 ----------------

def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sigv4_key(secret: str, date: str, region: str, service: str) -> bytes:
    k_date = _hmac_sha256(("AWS4" + secret).encode("utf-8"), date)
    k_region = hmac.new(k_date, region.encode("utf-8"), hashlib.sha256).digest()
    k_service = hmac.new(k_region, service.encode("utf-8"), hashlib.sha256).digest()
    return hmac.new(k_service, b"aws4_request", hashlib.sha256).digest()


def _sign_headers(method, url, headers, body, ak, sk, region, service="s3"):
    """返回追加了 Host / x-amz-date / x-amz-content-sha256 / Authorization 的 headers。"""
    from urllib.parse import urlsplit, quote as _q, urlencode as _ue, parse_qsl
    parts = urlsplit(url)
    now = datetime.now(timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    payload_hash = _sha256_hex(body or b"")

    hdrs = {k.lower(): str(v) for k, v in headers.items()}
    hdrs["host"] = parts.netloc
    hdrs["x-amz-date"] = amz_date
    hdrs["x-amz-content-sha256"] = payload_hash

    canonical_uri = _q(parts.path or "/", safe="/~")
    query_items = sorted(parse_qsl(parts.query, keep_blank_values=True))
    canonical_query = _ue(query_items, safe="~")
    signed_headers = ";".join(sorted(hdrs))
    canonical_headers = "".join(
        f"{k}:{hdrs[k].strip()}\n" for k in sorted(hdrs)
    )
    canonical_request = "\n".join([
        method.upper(), canonical_uri, canonical_query,
        canonical_headers, signed_headers, payload_hash,
    ])
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256", amz_date, scope,
        _sha256_hex(canonical_request.encode("utf-8")),
    ])
    signature = hmac.new(
        _sigv4_key(sk, date_stamp, region, service),
        string_to_sign.encode("utf-8"), hashlib.sha256,
    ).hexdigest()
    out = {
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={ak}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
        "x-amz-date": amz_date,
        "x-amz-content-sha256": payload_hash,
    }
    for k, v in hdrs.items():
        if k not in ("host", "x-amz-date", "x-amz-content-sha256"):
            out[k] = v
    return out


def presigned_get(endpoint, bucket, key, ak, sk, region=DEFAULT_REGION,
                  expires=MAX_PRESIGN, download_name=""):
    """生成带签名的临时下载 URL（SigV4 query string，最长 7 天）。"""
    return _presigned_url("GET", endpoint, bucket, key, ak, sk, region=region,
                          expires=expires, download_name=download_name)


def presigned_put(endpoint, bucket, key, ak, sk, region=DEFAULT_REGION,
                  expires=900):
    """生成带签名的直传 PUT URL（SigV4 query string，供浏览器直接上传 OSS，不走服务器）。"""
    return _presigned_url("PUT", endpoint, bucket, key, ak, sk, region=region,
                          expires=expires)


def _presigned_url(method, endpoint, bucket, key, ak, sk, region=DEFAULT_REGION,
                   expires=MAX_PRESIGN, download_name=""):
    from urllib.parse import urlsplit
    expires = min(int(expires) or MAX_PRESIGN, MAX_PRESIGN)
    now = datetime.now(timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")
    scope = f"{datestamp}/{region}/s3/aws4_request"
    host = urlsplit(endpoint).netloc
    canonical_uri = f"/{bucket}/{quote(key, safe='/~')}"
    query = {
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
        "X-Amz-Credential": f"{ak}/{scope}",
        "X-Amz-Date": amz_date,
        "X-Amz-Expires": str(expires),
        "X-Amz-SignedHeaders": "host",
    }
    if download_name and method.upper() == "GET":
        # SigV4 规范：response-content-disposition 必须放在 query 参数中参与签名，不能拼到 canonical_uri
        query["response-content-disposition"] = f'attachment; filename="{download_name}"'
    canonical_query = urlencode(sorted(query.items()), safe="~", quote_via=quote)
    canonical_headers = f"host:{host}\n"
    canonical_request = "\n".join([
        method.upper(), canonical_uri, canonical_query,
        canonical_headers, "host", "UNSIGNED-PAYLOAD",
    ])
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256", amz_date, scope,
        _sha256_hex(canonical_request.encode("utf-8")),
    ])
    signature = hmac.new(
        _sigv4_key(sk, datestamp, region, "s3"),
        string_to_sign.encode("utf-8"), hashlib.sha256,
    ).hexdigest()
    q = canonical_query + f"&X-Amz-Signature={signature}"
    return f"{endpoint}{canonical_uri}?{q}"


async def list_buckets(endpoint, ak, sk, region=DEFAULT_REGION, timeout=20):
    url = f"{endpoint}/"
    headers = _sign_headers("GET", url, {}, b"", ak, sk, region)
    async with _make_session() as s:
        async with s.get(url, headers=headers,
                         timeout=aiohttp.ClientTimeout(total=timeout)) as r:
            text = await r.text()
            return r.status, text


def _proxy_candidates(proxy=""):
    """直连优先；若配了备用代理且直连失败，仅在非本机回环或本机代理端口确实存活时才尝试代理，
    避免云服务器上残留 127.0.0.1:7897 配置导致 WinError 10061；本机死代理自动改为二次直连重试。"""
    cands = [None]
    p = (proxy or "").strip()
    if p:
        try:
            from urllib.parse import urlsplit as _us
            import socket as _sock
            u = _us(p if "://" in p else f"http://{p}")
            host = (u.hostname or "").lower()
            port = u.port or 80
            if host in ("127.0.0.1", "localhost", "::1"):
                with _sock.create_connection((host, port), timeout=0.15):
                    cands.append(p)
            else:
                cands.append(p)
        except Exception:
            cands.append(None)
    else:
        cands.append(None)
    return cands


async def put_file(endpoint, bucket, key, local_path, ak, sk,
                   region=DEFAULT_REGION, timeout=300, proxy=""):
    """上传本地文件到 bucket/key（path-style PUT）。返回 (status, etag, error)。"""
    url = f"{endpoint}/{bucket}/{quote(key, safe='/~')}"
    ctype = mimetypes.guess_type(local_path)[0] or "application/octet-stream"
    with open(local_path, "rb") as f:
        body = f.read()
    base_headers = {
        "Content-Type": ctype,
        "Content-Length": str(len(body)),
    }
    last_err = ""
    async with _make_session() as s:
        for px in _proxy_candidates(proxy):
            headers = _sign_headers("PUT", url, base_headers, body, ak, sk, region)
            try:
                async with s.put(url, data=body, headers=headers, proxy=px,
                                 timeout=aiohttp.ClientTimeout(total=timeout, sock_connect=10)) as r:
                    text = await r.text()
                    etag = (r.headers.get("ETag") or "").strip('"')
                    if r.status < 300:
                        return r.status, etag, ""
                    last_err = f"HTTP {r.status}: {text[:250]}"
            except Exception as exc:  # noqa: BLE001
                last_err = str(exc)
    return 599, "", last_err


async def transfer_file(endpoint, bucket, key, src_url, ak, sk,
                        region=DEFAULT_REGION, timeout=600, proxy=""):
    """流式转发：从 src_url（豆包 CDN 成品直链）拉取字节流直接 PUT 进 OSS。

    优先直连 OSS，失败时自动尝试配置的备用代理，确保本机无 Clash 或 Linux 节点都能稳定转存。
    签名用 UNSIGNED-PAYLOAD（S3 预签名同款），支持未知/流式请求体转发。
    """
    from urllib.parse import urlsplit, quote as _q
    url = f"{endpoint}/{bucket}/{quote(key, safe='/~')}"
    last_err = ""
    async with _make_session() as s:
        for px in _proxy_candidates(proxy):
            try:
                pull_hdrs = _build_cdn_pull_headers(key, src_url)
                async with s.get(src_url, headers=pull_hdrs, timeout=aiohttp.ClientTimeout(
                        total=None, sock_connect=25, sock_read=180)) as r:
                    if r.status >= 300:
                        return r.status, "", f"源拉取失败 HTTP {r.status}"
                    clen = r.headers.get("Content-Length") or ""
                    ctype = r.headers.get("Content-Type") or ""
                    if "video" not in ctype and key.endswith(".mp4"):
                        ctype = "video/mp4"
                    elif not ctype:
                        ctype = mimetypes.guess_type(key)[0] or "application/octet-stream"
                    body = r.content  # aiohttp 流式 reader，边下边传
                    headers = {"Content-Type": ctype}
                    if clen:
                        headers["Content-Length"] = clen  # 必须显式带，否则 S3 收到 chunked 拒签
                    hdrs = {k.lower(): str(v) for k, v in headers.items()}
                    hdrs["host"] = urlsplit(url).netloc
                    now = datetime.now(timezone.utc)
                    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
                    datestamp = now.strftime("%Y%m%d")
                    payload_hash = "UNSIGNED-PAYLOAD"
                    hdrs["x-amz-date"] = amz_date
                    hdrs["x-amz-content-sha256"] = payload_hash
                    signed_headers = ";".join(sorted(hdrs))
                    canonical_headers = "".join(f"{k}:{hdrs[k].strip()}\n" for k in sorted(hdrs))
                    canonical_request = "\n".join([
                        "PUT", _q(urlsplit(url).path or "/", safe="/~"), "",
                        canonical_headers, signed_headers, payload_hash,
                    ])
                    scope = f"{datestamp}/{region}/s3/aws4_request"
                    string_to_sign = "\n".join([
                        "AWS4-HMAC-SHA256", amz_date, scope,
                        _sha256_hex(canonical_request.encode("utf-8")),
                    ])
                    signature = hmac.new(
                        _sigv4_key(sk, datestamp, region, "s3"),
                        string_to_sign.encode("utf-8"), hashlib.sha256,
                    ).hexdigest()
                    out = {
                        "Authorization": (
                            f"AWS4-HMAC-SHA256 Credential={ak}/{scope}, "
                            f"SignedHeaders={signed_headers}, Signature={signature}"
                        ),
                        "x-amz-date": amz_date,
                        "x-amz-content-sha256": payload_hash,
                    }
                    for k, v in headers.items():
                        out.setdefault(k, v)
                    async with s.put(url, data=body, headers=out, proxy=px,
                                     timeout=aiohttp.ClientTimeout(total=timeout, sock_connect=10)) as pr:
                        text = await pr.text()
                        etag = (pr.headers.get("ETag") or "").strip('"')
                        if pr.status < 300:
                            return pr.status, etag, ""
                        last_err = f"HTTP {pr.status}: {text[:250]}"
            except Exception as exc:  # noqa: BLE001
                last_err = str(exc)
    return 599, "", last_err
