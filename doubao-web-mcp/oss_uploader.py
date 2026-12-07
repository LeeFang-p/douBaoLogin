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
from datetime import datetime, timezone
from email.utils import formatdate
from urllib.parse import quote, urlencode

import aiohttp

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
    async with aiohttp.ClientSession() as s:
        async with s.get(url, headers=headers,
                         timeout=aiohttp.ClientTimeout(total=timeout)) as r:
            text = await r.text()
            return r.status, text


async def put_file(endpoint, bucket, key, local_path, ak, sk,
                   region=DEFAULT_REGION, timeout=300, proxy=""):
    """上传本地文件到 bucket/key（path-style PUT）。返回 (status, etag, error)。"""
    url = f"{endpoint}/{bucket}/{quote(key, safe='/~')}"
    ctype = mimetypes.guess_type(local_path)[0] or "application/octet-stream"
    with open(local_path, "rb") as f:
        body = f.read()
    headers = {
        "Content-Type": ctype,
        "Content-Length": str(len(body)),
    }
    headers = _sign_headers("PUT", url, headers, body, ak, sk, region)
    px = (proxy or "").strip() or None
    async with aiohttp.ClientSession() as s:
        async with s.put(url, data=body, headers=headers, proxy=px,
                         timeout=aiohttp.ClientTimeout(total=timeout)) as r:
            text = await r.text()
            etag = (r.headers.get("ETag") or "").strip('"')
            return r.status, etag, ("" if r.status < 300 else text[:300])


async def transfer_file(endpoint, bucket, key, src_url, ak, sk,
                        region=DEFAULT_REGION, timeout=600, proxy=""):
    """流式转发：从 src_url（豆包 CDN 成品直链）拉取字节流直接 PUT 进 OSS。

    2026-12-06 用户要求「OSS 拉取 CDN 直连，不要经过本地」——雨云 ROS 是 S3 兼容
    协议且**没有服务端回源接口**（API 清单里桶 Proxy 设置只是绑自定义域名走 RCDN
    分发），所以做**内存级管道**：本地不落盘、不写磁盘文件，下载流分块转发进
    上传请求体（下载/上传并行）。
    签名用 UNSIGNED-PAYLOAD（S3 预签名同款），否则无法给未知长度的流做 payload 哈希。
    注意：cn-nb2.rains3.com 本机直连不通（实测超时），必须走 Clash 代理 ——
    proxy 传 os.environ 里保住的地址（oss-config.json 的 proxy 字段）。
    """
    from urllib.parse import urlsplit, quote as _q
    url = f"{endpoint}/{bucket}/{quote(key, safe='/~')}"
    px = (proxy or "").strip() or None
    async with aiohttp.ClientSession() as s:
        # 源（豆包 CDN）直连可达且更快，不走代理；只有 OSS 侧需要 Clash 代理
        async with s.get(src_url, timeout=aiohttp.ClientTimeout(
                total=None, sock_connect=30, sock_read=180)) as r:
            if r.status >= 300:
                return r.status, "", f"源拉取失败 HTTP {r.status}"
            clen = r.headers.get("Content-Length") or ""
            ctype = r.headers.get("Content-Type") or ""
            if "video" not in ctype:
                ctype = "video/mp4"
            body = r.content  # aiohttp 流式 reader，边下边传
            headers = {"Content-Type": ctype}
            if clen:
                headers["Content-Length"] = clen  # 必须显式带，否则 S3 收到 chunked 拒签
            # UNSIGNED-PAYLOAD 签名（不读流做哈希）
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
                             timeout=aiohttp.ClientTimeout(total=timeout)) as pr:
                text = await pr.text()
                etag = (pr.headers.get("ETag") or "").strip('"')
                return pr.status, etag, ("" if pr.status < 300 else text[:300])
