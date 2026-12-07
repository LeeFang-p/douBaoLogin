# -*- coding: utf-8 -*-
"""豆包视频无水印「第二级」下载：fallback_api + AES-CBC 解密。

背景（2026-12-03 实测）：
  `POST /creativity/resource/get_without_watermark?vid=` 能拿到无水印签名 URL，
  但接口偶发返回 without_watermark=false。此时可从视频卡片的 `video_model`
  里取 `fallback_api`，按豆包网页脚本的方式改参数后请求，返回的是**加密**的
  main_url / backup_url_1，用 key_seed 派生的 AES-CBC 密钥解密即得无水印直链。

  同一条 15s 视频实测（vid=v0269cg10004dc842gq7dld7tots0ms0）：
    带印原链接      hevc 1280x720 1781404 B  右下/左上均有「豆包AI生成」
    get_play_info   h264 1280x720 2557699 B  仍有水印（改 lr 参数无效）
    get_without_wm  h264 1280x720 2505319 B  ✅ 无水印
    fallback_api    hevc 1280x720 1727473 B  ✅ 无水印

参数变换（来自 catscarlet 油猴脚本，2026-11）：
  删 force_fids / logo_type，置 codec_type=1；保留 key_seed。
  注意早期灰度版本见过 codec_type=8&logo_type=unwatermarked，
  若某账号返回空，以 get_without_watermark 为准，不要在此硬重试。

密钥派生：
  first   = SHA512(base64url_decode(key_seed))            # 64 B
  material= first + SALT(64 B)
  derived = SHA512(material)
  key, iv = derived[:16], derived[16:32]
  plain   = AES-CBC(key, iv).decrypt(ciphertext[4:]) 去 PKCS#7

依赖：aiohttp（项目已有）+ cryptography（见 requirements.txt）。
"""
import asyncio
import base64
import hashlib
import json
import os
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from browser_persona import WEB_UA as UA, CurlSyncCompatClient
_SALT_B64 = ("TdTC5rgxYgkOUrPHpnM7pByyRiuCmrWKGWs521cXdST0m69/"
             "COjWjSanLjfBqVovHwWlGJKu8pSXMrYqOKrdWA==")


def _b64url_bytes(v) -> bytes:
    s = str(v or "")
    s = s.replace("-", "+").replace("_", "/")
    s += "=" * (-len(s) % 4)
    try:
        return base64.b64decode(s)
    except Exception:  # noqa: BLE001
        return b""


def decrypt_url(enc_b64: str, key_seed_b64: str) -> str:
    """解出 fallback_api 返回的加密直链；失败抛异常。"""
    enc = _b64url_bytes(enc_b64)
    seed = _b64url_bytes(key_seed_b64)
    if len(enc) < 5 or not seed:
        raise RuntimeError("密文或 key_seed 为空")
    first = hashlib.sha512(seed).digest()
    derived = hashlib.sha512(first + base64.b64decode(_SALT_B64)).digest()
    key, iv = derived[:16], derived[16:32]
    plain = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor().update(enc[4:])
    pad = plain[-1]
    if 1 <= pad <= 16 and all(x == pad for x in plain[-pad:]):
        plain = plain[:-pad]
    return plain.decode("utf-8", "ignore").strip()


def transform_fallback(url: str) -> str:
    """把视频卡片的 fallback_api 换成可用的无水印查询接口。"""
    p = urlsplit(url or "")
    q = [(k, v) for k, v in parse_qsl(p.query, keep_blank_values=True)
         if k not in ("force_fids", "logo_type")]
    q.append(("codec_type", "1"))
    return urlunsplit((p.scheme, p.netloc, p.path, urlencode(q), p.fragment))


def _get_fallback_clean_url_sync(url: str, timeout: int) -> dict:
    proxy = str(os.environ.get("DOUBAO_EXPLICIT_PROXY") or "").strip() or None
    client = CurlSyncCompatClient(proxy=proxy, trust_env=False, timeout=float(timeout))
    try:
        r = client.get(url, headers={"User-Agent": UA}, timeout=float(timeout))
        if r.status_code != 200:
            return {}
        return json.loads(r.text)
    finally:
        client.close()


async def get_fallback_clean_url(video_model: dict, timeout: int = 30) -> str:
    """从 video_model 出发拿无水印直链；任意环节失败返回空串（不抛）。"""
    fb = video_model.get("fallback_api") or ""
    if not fb:
        return ""
    url = transform_fallback(fb)
    try:
        data = await asyncio.to_thread(_get_fallback_clean_url_sync, url, timeout)
        if not data:
            return ""
        vi = ((data.get("video_info") or {}).get("data") or {})
        seed = vi.get("key_seed") or video_model.get("key_seed") or ""
        vl = vi.get("video_list") or {}
        for q in ("video_1", "video_2"):
            item = vl.get(q) or {}
            for field in ("main_url", "backup_url_1"):
                enc = item.get(field)
                if not enc:
                    continue
                try:
                    plain = decrypt_url(enc, seed)
                    if plain.startswith("http"):
                        return plain
                except Exception:  # noqa: BLE001
                    continue
    except Exception:  # noqa: BLE001
        return ""
    return ""


def _download_fallback_sync(url: str, out_path: str, chunk_size: int) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(out_path)) or ".", exist_ok=True)
    proxy = str(os.environ.get("DOUBAO_EXPLICIT_PROXY") or "").strip() or None
    client = CurlSyncCompatClient(proxy=proxy, trust_env=False, timeout=120.0)
    try:
        with client.stream("GET", url, headers={"User-Agent": UA}, timeout=120.0) as r:
            r.raise_for_status()
            with open(out_path, "wb") as f:
                for chunk in r.iter_bytes(chunk_size=chunk_size):
                    if chunk:
                        f.write(chunk)
    finally:
        client.close()
    return out_path


async def download_fallback_clean(video_model: dict, out_path: str,
                                  chunk_size: int = 1 << 16) -> str:
    """无水印直链落盘；失败抛异常。"""
    url = await get_fallback_clean_url(video_model)
    if not url:
        raise RuntimeError("fallback_api 未返回可用的无水印直链")
    return await asyncio.to_thread(_download_fallback_sync, url, out_path, chunk_size)
