# -*- coding: utf-8 -*-
"""
豆包视频「无水印下载」纯 API 备用方案
=====================================

背景：
  MCP 原本的视频下载走卡片 `download_url` / `video_list.video_1.main_url`，
  这些 URL 带 `lr=video_gen_watermark_dyn`，下载到的是**带"豆包AI生成"水印**的版本。
  豆包网页端「点视频 → 右侧面板 → 下载」拿到的却是无水印版，差异在于：

    带印播放/卡片 URL : ...&lr=video_gen_watermark_dyn
    面板下载干净 URL   : ...&lr=unwatermarked   （同一视频、完全不同的签名 URL）

  干净 URL 由 `POST /creativity/resource/get_without_watermark` 返回。
  浏览器靠 URL 的 Referer(conversation_id) 隐式定位视频；纯 API 复刻时必须把
  `vid` 作为 **query 参数**显式传入，才能返回 `without_watermark=true` + 干净 URL。

关键坑（已逐一实测排雷）：
  1. vid 必须放 **query 参数**（`?vid=xxx`），放 body 无效（body 传 vid 返回 710010202）。
     参数名是 `vid`（不是 resource_id / item_id / video_id）。
  2. cookie 必须用字符串直接塞进 `Cookie` 请求头。aiohttp 的
     `ClientSession(cookies=dict)` 因缺 domain 不会发送 sessionid，导致接口返回 false。
  3. 需要带 `Referer: https://www.doubao.com/chat/{conversation_id}`（aid 用视频端点 497858）。
  4. **不需要**任何会话初始化（GET 聊天页 / latest_messagelist 都不必），单发这一条即可。
  5. 干净 URL 是带鉴权的 CDN 签名链接，直接用普通 HTTP 流式下载即可，无需 cookie。
     下载用流式 chunk，避免 aiohttp 默认 read_bufsize 读不完大文件（ContentLengthError）。

用法：
  from doubao_video_clean_dl import download_clean_video
  path = await download_clean_video(vid, cookies_dict, conversation_id, "out.mp4")

  其中 cookies_dict 即 accounts.json 里某账号的 cookies（name->value 字典）。
"""
import asyncio
import hashlib
import json
import os
import re
import uuid

from browser_persona import (
    WEB_PC_VERSION,
    build_web_headers,
    format_cookie_header,
    resolve_web_fp,
    CurlSyncCompatClient,
)

_ENDPOINT = "https://www.doubao.com/creativity/resource/get_without_watermark"


def _cookie_str(cookies) -> str:
    return format_cookie_header(cookies)


def _derive_ids(cookies) -> tuple:
    ck = cookies if isinstance(cookies, dict) else {}
    dev = str(ck.get("device_id") or ck.get("_device_id") or "").strip()
    web = str(ck.get("web_id") or ck.get("_web_id") or "").strip()
    if not dev:
        sid = str(ck.get("sessionid") or "").strip()
        digest = int(hashlib.sha256(f"doubao_dev:{sid or 'anon'}".encode("utf-8")).hexdigest()[:16], 16)
        dev = str(10**18 + (digest % (9 * 10**18)))
    if not web:
        web = dev
    fp = resolve_web_fp(ck, dev)
    return dev, web, fp


def _lr(url: str) -> str:
    m = re.search(r"lr=([^&]+)", url or "")
    return m.group(1) if m else "?"


def _fetch_clean_url_sync(vid: str, cookies, conversation_id: str) -> str:
    cookie_str = _cookie_str(cookies)
    dev_id, web_id, fp = _derive_ids(cookies)
    params = {
        "version_code": "20800",
        "language": "zh",
        "device_platform": "web",
        "doubao_device_platform": "web",
        "aid": "497858",
        "real_aid": "497858",
        "pkg_type": "release_version",
        "device_id": dev_id,
        "pc_version": WEB_PC_VERSION,
        "doubao_pc_version": WEB_PC_VERSION,
        "web_id": web_id,
        "tea_uuid": web_id,
        "region": "CN",
        "sys_region": "CN",
        "samantha_web": "1",
        "web_platform": "browser",
        "use-olympus-account": "1",
        "fp": fp,
        "web_tab_id": str(uuid.uuid4()),
    }
    qs = "&".join(f"{k}={v}" for k, v in params.items())
    ref = f"https://www.doubao.com/chat/{conversation_id}"
    url = f"{_ENDPOINT}?{qs}&vid={vid}"
    headers = build_web_headers(
        referer=ref,
        origin="https://www.doubao.com",
        sec_fetch_site="same-origin",
        content_type="application/json",
        cookie_header=cookie_str,
    )
    proxy = str(os.environ.get("DOUBAO_EXPLICIT_PROXY") or "").strip() or None
    client = CurlSyncCompatClient(proxy=proxy, trust_env=False, timeout=30.0)
    try:
        r = client.post(url, headers=headers, data="{}")
        d = r.json()
    finally:
        client.close()
    data = d.get("data") or {}
    if not data.get("without_watermark"):
        return ""
    dw = data.get("download_video") or {}
    for vv in dw.values():
        u = vv.get("download_url") or ""
        if u:
            return u
    return ""


async def get_clean_video_url(vid: str, cookies, conversation_id: str) -> str:
    """拿无水印视频的签名下载 URL（统一 Windows Chrome 146 TLS + 账号独立设备 ID）。失败返回空串。"""
    return await asyncio.to_thread(_fetch_clean_url_sync, vid, cookies, conversation_id)


def _download_stream_sync(url: str, ref: str, out_path: str, chunk_size: int) -> str:
    os.makedirs(os.path.dirname(os.path.abspath(out_path)) or ".", exist_ok=True)
    headers = build_web_headers(
        referer=ref,
        origin="https://www.doubao.com",
        sec_fetch_site="cross-site",
        content_type="",
        accept="*/*",
    )
    proxy = str(os.environ.get("DOUBAO_EXPLICIT_PROXY") or "").strip() or None
    client = CurlSyncCompatClient(proxy=proxy, trust_env=False, timeout=300.0)
    try:
        with client.stream("GET", url, headers=headers, timeout=300.0) as r:
            r.raise_for_status()
            with open(out_path, "wb") as f:
                for chunk in r.iter_bytes(chunk_size=chunk_size):
                    if chunk:
                        f.write(chunk)
    finally:
        client.close()
    return out_path


async def download_clean_video(
    vid: str, cookies, conversation_id: str, out_path: str, chunk_size: int = 1 << 16
) -> str:
    """下载无水印视频到 out_path，返回路径；失败抛异常。"""
    url = await get_clean_video_url(vid, cookies, conversation_id)
    if not url:
        raise RuntimeError(f"get_without_watermark 未返回干净 URL (vid={vid})")
    ref = f"https://www.doubao.com/chat/{conversation_id}"
    return await asyncio.to_thread(_download_stream_sync, url, ref, out_path, chunk_size)


if __name__ == "__main__":
    # CLI：python doubao_video_clean_dl.py <vid> <conversation_id> <out.mp4> [account_name]
    # 一级用 get_without_watermark；失败时若给了 --fallback-api/--key-seed 再走 AES 解密。
    import argparse
    import subprocess

    ap = argparse.ArgumentParser(description="下载豆包视频的无水印版本")
    ap.add_argument("vid")
    ap.add_argument("conversation_id")
    ap.add_argument("out")
    ap.add_argument("account", nargs="?", default="")
    ap.add_argument("--fallback-api", default="")
    ap.add_argument("--key-seed", default="")
    args = ap.parse_args()

    pool = json.load(open(os.path.expanduser("~/.doubao-mcp/accounts.json"), encoding="utf-8"))
    name = args.account or pool.get("active") or pool["accounts"][0]["name"]
    acc = next(a for a in pool["accounts"] if a["name"] == name)
    try:
        path = asyncio.run(download_clean_video(
            args.vid, acc["cookies"], args.conversation_id, args.out))
        channel = "get_without_watermark"
    except Exception as e:  # noqa: BLE001
        print(f"[一级失败] {e}", flush=True)
        if not args.fallback_api:
            raise SystemExit("未给 --fallback-api，无法走二级解密")
        from doubao_video_fallback_dl import download_fallback_clean
        path = asyncio.run(download_fallback_clean(
            {"fallback_api": args.fallback_api, "key_seed": args.key_seed}, args.out))
        channel = "fallback_api+AES"

    print(f"saved -> {path} ({os.path.getsize(path)} bytes, 通道 {channel})", flush=True)
    for ts, suffix in (("2.3", "f1"), ("7.0", "f2")):
        frame = os.path.splitext(path)[0] + f"_{suffix}.png"
        subprocess.run(["ffmpeg", "-y", "-ss", ts, "-i", path,
                        "-frames:v", "1", "-q:v", "2", frame], capture_output=True)
        print("frame", frame, flush=True)
