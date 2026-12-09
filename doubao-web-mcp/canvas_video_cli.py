# -*- coding: utf-8 -*-
"""画布视频生成 CLI 桥（纯 API，不走 CDP）：给 node-app 的 video-generator.js 调用。

与 video_generate_cli.py 输出契约完全一致，Node 侧可无缝切换。

链路（2026-12-06 抓包实证）：
  POST /creativity/canvas_workspace/doc/create        建画布 → cws + conversation_id
  POST /creativity/canvas_workspace/doc/get           取 idgen_session（节点 id 前缀）
  POST /alice/resource/prepare_upload                 STS 凭证
  GET  /top/v1?Action=ApplyImageUpload                上传地址
  POST https://{tos}/upload/v1/{uri}                  直传二进制
  POST /top/v1?Action=CommitImageUpload               提交
  POST /creativity/canvas_workspace/doc/actions       建视频生成器节点(type=101)
  POST /creativity/canvas_workspace/tool/exec         提交生成（★唯一需要风控签名的接口）
  POST /creativity/canvas_workspace/doc/get           轮询（item_ids 只拉单节点）
  成品：asset.video_info.video_model.video_list.video_1.main_url（base64，lr=unwatermarked）

签名：/creativity/canvas_workspace/tool/exec 强制风控签名。浏览器用 a_bogus，
      服务端同样接受 X-Bogus（实测等价），由 canvas-sign/sign_xbogus.js 本地离线计算。

用法：
  python canvas_video_cli.py \
    --cookies <cookies.json> --prompt "..." \
    --model seedance_v2.0 --duration 15 --ratio 16:9 --wait 900 \
    --out-dir <dir> --base doubao_canvas \
    --progress <progress.json> --result <result.json> \
    [--ref-image a.jpg] [--ref-video a.mp4]
"""

import argparse
import base64
import hashlib
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import time
import uuid
import zlib
from pathlib import Path

from urllib.parse import urlencode

import httpx

from browser_persona import (
    WEB_UA,
    build_web_headers,
    format_cookie_header,
    resolve_web_fp,
    load_sign_profile_from_fp_file,
    absorb_cookie_updates,
    CurlSyncCompatClient,
)

HERE = Path(__file__).resolve().parent
SIGN_SCRIPT = HERE / "canvas-sign" / "doubao-signer.mjs"
# 常驻签名服务（sign-server.mjs）：DOUBAO_SIGNER_URL 可指向别处，DOUBAO_SIGNER_URL=off 彻底禁用走子进程
_SIGNER_URL_ENV = os.environ.get("DOUBAO_SIGNER_URL", "http://127.0.0.1:3009/sign").strip()
SIGNER_URL = _SIGNER_URL_ENV if _SIGNER_URL_ENV.lower() != "off" else ""
_SIGNER_DISABLED = not SIGNER_URL

BASE = "https://www.doubao.com"
UA = WEB_UA

CANVAS_TYPE_VIDEO = 50          # 画布类型：视频生成
ITEM_TYPE_VIDEO = 102           # 节点类型：视频/视频生成器
TRIGGER_SCENE = "infinite_canvas_video_generator"


def _derive_device_ids(ck: dict, arg_device_id: str = "", arg_web_id: str = ""):
    """为缺失指纹的账号生成独立 19 位设备三元组，禁止多账号共用硬编码默认 ID。"""
    device_id = str(arg_device_id or ck.get("device_id") or ck.get("_device_id") or "").strip()
    web_id = str(arg_web_id or ck.get("web_id") or ck.get("_web_id") or "").strip()
    if not device_id:
        sid = str(ck.get("sessionid") or "").strip()
        if sid:
            digest = int(hashlib.sha256(f"doubao_dev:{sid}".encode("utf-8")).hexdigest()[:16], 16)
            device_id = str(10**18 + (digest % (9 * 10**18)))
        else:
            device_id = str(random.randint(10**18, 10**19 - 1))
    if not web_id:
        web_id = device_id
    return device_id, web_id


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


class Progress:
    def __init__(self, path):
        self.path = Path(path)
        self.t0 = time.time()
        self.state = {}

    def write(self, **kw):
        self.state.update(kw)
        self.state["elapsed"] = int(time.time() - self.t0)
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(self.path.suffix + ".tmp")
            tmp.write_text(json.dumps(self.state, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.path)
        except Exception:
            pass


class ResultWriter:
    def __init__(self, path):
        self.path = Path(path)

    def write(self, obj):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, self.path)


def image_size_bytes(data: bytes):
    """读取图片真实宽高（优先 PIL + EXIF 方向校正，兜底 PNG/JPEG/WEBP 二进制头解析）。"""
    if not data:
        return 0, 0
    try:
        import io as _io
        from PIL import Image as _Image, ImageOps as _ImageOps
        with _Image.open(_io.BytesIO(data)) as _im:
            _im = _ImageOps.exif_transpose(_im)
            w, h = _im.size
            if w > 0 and h > 0:
                return int(w), int(h)
    except Exception:
        pass
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        w, h = struct.unpack(">II", data[16:24])
        return int(w), int(h)
    if data[:2] == b"\xff\xd8":  # JPEG
        i = 2
        while i < len(data) - 9:
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return int(w), int(h)
            seg = struct.unpack(">H", data[i + 2:i + 4])[0]
            i += 2 + seg
    if len(data) >= 30 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8X" and len(data) >= 30:
            w = 1 + int.from_bytes(data[24:27], "little")
            h = 1 + int.from_bytes(data[27:30], "little")
            return int(w), int(h)
        if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
            w = int.from_bytes(data[26:28], "little") & 0x3FFF
            h = int.from_bytes(data[28:30], "little") & 0x3FFF
            return int(w), int(h)
        if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
            bits = int.from_bytes(data[21:25], "little")
            w = (bits & 0x3FFF) + 1
            h = ((bits >> 14) & 0x3FFF) + 1
            return int(w), int(h)
    return 0, 0


def image_size(path):
    """读 PNG/JPEG/WEBP 文件头拿宽高，避免依赖 PIL。"""
    try:
        return image_size_bytes(Path(path).read_bytes())
    except Exception:
        return 0, 0


class CanvasClient:
    def __init__(self, cookies, device_id, web_id, proxy=None, cookie_file=None, fp_file=""):
        self.cookies = cookies
        self.device_id = device_id
        self.web_id = web_id
        self.fp = resolve_web_fp(cookies, str(device_id or cookies.get("sessionid") or ""))
        self.web_tab_id = str(uuid.uuid4())
        self.cookie_file = cookie_file
        self.sign_profile = load_sign_profile_from_fp_file(fp_file, str(device_id or cookies.get("sessionid") or ""))
        on_ck = lambda inc: absorb_cookie_updates(inc, self.cookies, cookie_file=self.cookie_file)
        try:
            self.http = CurlSyncCompatClient(
                proxy=proxy or None,
                # 直连时不要读系统代理（本机 Clash 设了 HTTPS_PROXY，会劫持请求卡在 submitting）
                trust_env=bool(proxy),
                on_cookies=on_ck,
                timeout=120.0,
            )
            # 跨域上传/CDN拉流专用浏览器 TLS 会话：同款 Chrome 指纹，但零豆包 Cookie 外发、零第三方 Set-Cookie 污染
            self.upload_http = CurlSyncCompatClient(
                proxy=proxy or None,
                trust_env=bool(proxy),
                on_cookies=None,
                timeout=180.0,
            )
        except Exception as exc:
            if os.environ.get("DOUBAO_ALLOW_STDLIB_TLS") != "1":
                raise RuntimeError(f"curl_cffi Chrome 146 TLS 初始化失败，拒绝静默降级 httpx：{exc}") from exc
            self.http = httpx.Client(
                timeout=httpx.Timeout(120.0, connect=30.0),
                follow_redirects=True,
                proxy=proxy or None,
                trust_env=bool(proxy),
            )
            self.upload_http = self.http
        self._sign_cache = None
        self.raw_events = []

    def close(self):
        for h in (getattr(self, "http", None), getattr(self, "upload_http", None)):
            if h is not None and hasattr(h, "close"):
                try:
                    h.close()
                except Exception:
                    pass

    # ---------------- 基础设施 ----------------
    def _params(self):
        params = {
            "version_code": "20800",
            "language": "zh",
            "device_platform": "web",
            "doubao_device_platform": "web",
            "aid": "497858",
            "os": "windows",
            "real_aid": "497858",
            "pkg_type": "release_version",
            "device_id": self.device_id,
            "pc_version": "3.48.5",
            "doubao_pc_version": "3.48.5",
            "web_id": self.web_id,
            "tea_uuid": self.web_id,
            "region": "CN",
            "sys_region": "CN",
            "samantha_web": "1",
            "web_platform": "browser",
            "use-olympus-account": "1",
            "web_tab_id": self.web_tab_id,
        }
        if self.fp:
            params["fp"] = self.fp
        return params

    def _headers(self, cws=None):
        return build_web_headers(
            referer=f"{BASE}/canvas/{cws}" if cws else f"{BASE}/chat/",
            origin=BASE,
            sec_fetch_site="same-origin",
            content_type="application/json",
            cookie_header=format_cookie_header(self.cookies),
            extra={
                "x-tt-passport-csrf-token": (
                    self.cookies.get("passport_csrf_token")
                    or self.cookies.get("passport_csrf_token_default")
                    or ""
                ),
            },
        )

    def post(self, path, payload, cws=None, signed=False, timeout=120.0):
        params = self._params()
        if signed:
            sign_url = f"{BASE}{path}?{urlencode(params)}"
            params["X-Bogus"] = self.signature(full_url=sign_url)
        try:
            r = self.http.post(
                BASE + path,
                params=params,
                content=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers=self._headers(cws),
                timeout=timeout,
            )
        except Exception as net_exc:
            raise CanvasError("server_busy", f"{path} 网络请求超时或连接异常：{net_exc}")
        body = r.text
        if r.status_code == 401:
            raise CanvasError("auth", f"{path} 登录态失效（HTTP 401）")
        if r.status_code == 403:
            raw_info = {"path": path, "http_status": 403, "body": body[:1000]}
            self.raw_events.append(raw_info)
            raise CanvasError("risk", f"{path} 访问受限（HTTP 403）", raw=json.dumps(raw_info, ensure_ascii=False))
        if r.status_code in (429, 500, 502, 503, 504):
            raw_info = {"path": path, "http_status": r.status_code, "body": body[:600]}
            self.raw_events.append(raw_info)
            raise CanvasError("server_busy", f"{path} 上游限流或网关繁忙（HTTP {r.status_code}）", raw=json.dumps(raw_info, ensure_ascii=False))
        if not body.strip():
            # 空响应 = 被风控拦截（源站 200 + text/plain + 0 字节）
            raw_info = {"path": path, "http_status": r.status_code, "body": ""}
            self.raw_events.append(raw_info)
            raise CanvasError("risk", f"{path} 返回空响应（风控拦截），HTTP {r.status_code}",
                              raw=json.dumps(raw_info, ensure_ascii=False))
        try:
            return r.json()
        except Exception:
            raw_info = {"path": path, "http_status": r.status_code, "body": body[:1000]}
            self.raw_events.append(raw_info)
            low_b = body.lower()
            if any(w in low_b for w in ("captcha", "verify", "waf", "bds", "人机", "滑块")):
                raise CanvasError("risk", f"{path} 返回验证拦截页（HTTP {r.status_code}）", raw=json.dumps(raw_info, ensure_ascii=False))
            raise CanvasError("error", f"{path} 返回非 JSON（HTTP {r.status_code}）：{body[:300]}",
                              raw=json.dumps(raw_info, ensure_ascii=False))

    def signature(self, full_url: str = ""):
        """本地用 webmssdk 算 X-Bogus：传入完整请求 URL + 账号独立硬件画像。"""
        if not _SIGNER_DISABLED:
            for attempt in range(2):
                try:
                    r = httpx.post(
                        SIGNER_URL,
                        json={"url": full_url, "ua": UA, "profile": self.sign_profile},
                        timeout=10.0,
                    )
                    if r.status_code == 200:
                        sig = str(r.json().get("X-Bogus", "")).strip()
                        if sig:
                            self._sign_cache = sig
                            return sig
                except Exception:
                    if attempt == 0:
                        time.sleep(1.5)
        if not SIGN_SCRIPT.exists():
            raise CanvasError("sign_error", f"签名脚本缺失：{SIGN_SCRIPT}")
        try:
            cmd = ["node", str(SIGN_SCRIPT), full_url or "", json.dumps(self.sign_profile or {}, ensure_ascii=False), UA]
            p = subprocess.run(
                cmd,
                capture_output=True, text=True, timeout=60,
            )
        except Exception as e:
            raise CanvasError("sign_error", f"签名进程启动失败：{e}")
        sig = (p.stdout or "").strip()
        if p.returncode != 0 or not sig:
            raise CanvasError("sign_error", f"签名生成失败：{(p.stderr or '')[:300]}")
        self._sign_cache = sig
        return sig

    # ---------------- 画布 ----------------
    def create_workspace(self, title=""):
        if not title:
            title = random.choice(["新建画布", "视频草稿", "分镜测试", "短片制作", "灵感画布"])
        ext = json.dumps(
            {"agent_task_param": json.dumps({"runtime_type": 1}), "mode_id": "3",
             "model_item_key": "9", "reasoning_effort": "8"}, ensure_ascii=False)
        j = self.post("/creativity/canvas_workspace/doc/create",
                      {"req": {"conversation_id": "0", "title": title,
                               "initial_assets": [], "create_new_conversation": True,
                               "conversation_init_ext": ext}})
        self._check(j, "doc/create")
        d = j["data"]
        return d["snapshot"]["canvas_workspace_id"], d["conversation_id"]

    def get_idgen(self, cws, conv):
        j = self.post("/creativity/canvas_workspace/doc/get",
                      {"req": {"conversation_id": conv, "canvas_workspace_id": cws,
                               "need_idgen_session": True}}, cws=cws)
        self._check(j, "doc/get(idgen)")
        d = j["data"]
        return d.get("idgen_session"), (d.get("snapshot") or {}).get("version")

    def add_video_node(self, cws, conv, idgen, version):
        item_id = f"{self._rand8()}-{idgen}-0202"
        action = {
            "type": 101, "base_version": "0",
            "target_item": {
                "id": item_id, "type": ITEM_TYPE_VIDEO, "title": "视频", "frame_id": "",
                "transform": {"x": 0, "y": 0, "width": 2048, "height": 2048,
                              "rotation": 0, "z_index": 0,
                              "flip_horizontal": False, "flip_vertical": False},
                "status": 1, "version": 1, "created_by": 2, "ext": {},
                "asset": {"asset_key": "", "asset_short_url": "", "type": 2,
                          "ext": {}, "status": 0, "video_info": {}},
            },
        }
        j = self.post("/creativity/canvas_workspace/doc/actions",
                      {"req": {"canvas_workspace_id": cws, "workspace_version": str(version),
                               "actions": [action]}}, cws=cws)
        self._check(j, "doc/actions")
        d = j["data"] or {}
        return item_id, d.get("workspace_version") or version

    # ---------------- 素材上传 ----------------
    def _cross_site_headers(self, content_type: str = "", extra: dict = None):
        return build_web_headers(
            referer=f"{BASE}/",
            origin=BASE,
            sec_fetch_site="cross-site",
            content_type=content_type,
            cookie_header="",
            extra=extra or {},
        )

    def upload_image(self, path, cws=None):
        """从本地路径上传图片。"""
        p = Path(path)
        return self.upload_image_bytes(p.read_bytes(), p.name, cws=cws)

    def upload_image_bytes(self, data: bytes, name: str, cws=None):
        """纯内存直传图片：prepare_upload(rt=2) → ApplyImageUpload → PUT → Commit，返回 tos uri。"""
        w, h = image_size_bytes(data)
        if w <= 0 or h <= 0:
            raise CanvasError("material_error", f"参考图片损坏或无法识别有效宽高({w}x{h})：{name}")
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else "jpg"
        crc = format(zlib.crc32(data) & 0xFFFFFFFF, "08x")

        j = self.post("/alice/resource/prepare_upload",
                      {"tenant_id": "5", "scene_id": "5", "resource_type": 2}, cws=cws)
        self._check(j, "prepare_upload(image)")
        d = j["data"]
        service_id = d["service_id"]
        tok = d["upload_auth_token"]

        apply_url = (
            f"{BASE}/top/v1?Action=ApplyImageUpload&Version=2018-08-01"
            f"&ServiceId={service_id}&NeedFallback=true"
            f"&FileSize={len(data)}&FileExtension=.{ext}&s=jdnfglwfkl"
        )
        apply_hdrs = self._headers(cws)
        apply_hdrs.pop("Content-Type", None)
        apply_hdrs.update(self._aws_headers("GET", apply_url, "", tok))
        r = self.http.get(apply_url, headers=apply_hdrs)
        body = r.json()
        res = body.get("Result")
        if not res:
            err = (body.get("ResponseMetadata") or {}).get("Error") or {}
            raise CanvasError("error", f"ApplyImageUpload 失败：{err.get('Code')} {err.get('Message')}")
        addr = res["UploadAddress"]
        store = addr["StoreInfos"][0]
        store_uri, tos_auth, session_key = store["StoreUri"], store["Auth"], addr["SessionKey"]
        hosts = addr.get("UploadHosts") or ["tos-mya2lf.vodupload.com"]

        tos_hdrs = self._cross_site_headers(
            content_type="application/octet-stream",
            extra={"Authorization": tos_auth, "Content-CRC32": crc},
        )
        up = self.upload_http.post(
            f"https://{hosts[0]}/upload/v1/{store_uri}",
            content=data,
            headers=tos_hdrs,
            timeout=httpx.Timeout(300.0, connect=30.0),
        )
        try:
            upj = up.json()
        except Exception:
            raise CanvasError("error", f"TOS 上传返回非 JSON：{up.text[:200]}")
        if upj.get("code") != 2000:
            raise CanvasError("error", f"TOS 上传失败：{upj.get('message', upj)}")

        commit_url = f"{BASE}/top/v1?Action=CommitImageUpload&Version=2018-08-01&ServiceId={service_id}"
        cbody = json.dumps({"SessionKey": session_key})
        hh = self._headers(cws)
        hh.update(self._aws_headers("POST", commit_url, cbody, tok))
        hh["Content-Type"] = "application/json"
        cr = self.http.post(commit_url, content=cbody, headers=hh)
        cj = cr.json()
        results = (cj.get("Result") or {}).get("Results") or []
        if not results or results[0].get("UriStatus") != 2000:
            raise CanvasError("error", f"CommitImageUpload 失败：{str(cj)[:300]}")

        # 注册资源：抓包里上传完必须 register 一次（scene_id=148），否则提交生成时
        # 服务端拿不到资源归属，会直接回「生成失败，请重试」
        import hashlib
        fmt = {"jpg": "jpeg", "jpeg": "jpeg", "png": "png", "webp": "webp"}.get(ext, ext)
        reg = self.post("/alice/resource/register", {
            "tenant_id": "5",
            "scene_id": "148",
            "resource_list": [{
                "uri": store_uri,
                "resource_type": 2,
                "meta": {"image_meta": {
                    "data": {"md5": hashlib.md5(data).hexdigest(), "identifier": str(uuid.uuid4())},
                    "parse_extra": {},
                    "image_info": {"width": w, "height": h, "format": fmt,
                                   "size": len(data), "file_name": name},
                }},
            }],
        }, cws=cws)
        rid = None
        if isinstance(reg, dict) and reg.get("code") == 0:
            rid = ((reg.get("data") or {}).get(store_uri) or {}).get("resource_id")
        else:
            self.raw_events.append({"path": "/alice/resource/register", "response": reg})
            # 注册失败不阻断：提交时 attachments 只引用 uri，实测非必需
            log(f"[warn] 资源注册未成功（继续）：{json.dumps(reg, ensure_ascii=False) if isinstance(reg, dict) else reg}")
        log(f"图片已上传：{store_uri} ({w}x{h}) resource_id={rid or '-'}")
        return {"uri": store_uri, "width": w, "height": h, "name": name, "resource_id": rid}

    def upload_video(self, path, cws=None):
        """从本地路径上传视频。"""
        p = Path(path)
        return self.upload_video_bytes(p.read_bytes(), p.name, cws=cws)

    def upload_video_bytes(self, data: bytes, name: str, cws=None):
        """纯内存直传视频：prepare_upload(rt=4, tenant=4/scene=133) → VOD ApplyUploadInner(2020-11-19) → TOS → CommitUploadInner。"""
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else "mp4"
        crc = format(zlib.crc32(data) & 0xFFFFFFFF, "08x")

        j = self.post("/alice/resource/prepare_upload",
                      {"tenant_id": "4", "scene_id": "133", "resource_type": 4}, cws=cws)
        self._check(j, "prepare_upload(video)")
        d = j["data"]
        service_id = d["service_id"]
        tok = d["upload_auth_token"]

        apply_url = (
            f"https://vod.bytedanceapi.com/?Action=ApplyUploadInner&Version=2020-11-19"
            f"&SpaceName={service_id}&FileType=video&IsInner=1"
            f"&FileSize={len(data)}&FileExtension=.{ext}"
        )
        vod_apply_hdrs = self._cross_site_headers(
            content_type="",
            extra=self._aws_headers("GET", apply_url, "", tok, service="vod"),
        )
        r = self.upload_http.get(apply_url, headers=vod_apply_hdrs)
        body = r.json()
        res = body.get("Result")
        if not res:
            err = (body.get("ResponseMetadata") or {}).get("Error") or {}
            raise CanvasError("error", f"ApplyUploadInner(video) 失败：{err.get('Code')} {err.get('Message')}")
        inner = res.get("InnerUploadAddress") or {}
        nodes = inner.get("UploadNodes") or []
        if not nodes:
            raise CanvasError("error", f"ApplyUploadInner(video) 无 UploadNodes：{str(body)[:300]}")
        node = nodes[0]
        store = (node.get("StoreInfos") or [{}])[0]
        store_uri = store.get("StoreUri") or ""
        auth = store.get("Auth") or ""
        session_key = node.get("SessionKey") or ""
        host = node.get("UploadHost") or "tos-cn-v-3640cb.snssdk.com"
        pre_vid = node.get("Vid") or ""

        vod_tos_hdrs = self._cross_site_headers(
            content_type="application/octet-stream",
            extra={"Authorization": auth, "Content-CRC32": crc},
        )
        up = self.upload_http.post(
            f"https://{host}/upload/v1/{store_uri}",
            content=data,
            headers=vod_tos_hdrs,
            timeout=httpx.Timeout(600.0, connect=30.0),
        )
        try:
            upj = up.json()
        except Exception:
            raise CanvasError("error", f"VOD 上传返回非 JSON：{up.text[:200]}")
        if upj.get("code") not in (2000, 0):
            raise CanvasError("error", f"VOD 上传失败：{upj.get('message', upj)}")

        commit_url = f"https://vod.bytedanceapi.com/?Action=CommitUploadInner&Version=2020-11-19&SpaceName={service_id}"
        cbody = json.dumps({"SessionKey": session_key, "Functions": []})
        hh = self._cross_site_headers(
            content_type="application/json",
            extra=self._aws_headers("POST", commit_url, cbody, tok, service="vod"),
        )
        cr = self.upload_http.post(commit_url, content=cbody, headers=hh)
        cj = cr.json()
        results = (cj.get("Result") or {}).get("Results") or []
        vid = (results[0].get("Vid") if results else "") or pre_vid
        if not vid:
            raise CanvasError("error", f"CommitUploadInner(video) 失败：{str(cj)[:300]}")
        log(f"视频已上传：vid={vid} ({name})")
        return {"vid": vid, "store_uri": store_uri, "name": name}

    def upload_audio_as_video(self, path, tmp_dir, cws=None):
        """豆包画布原生仅支持图片(1)与视频(3)，用 ffmpeg 将音频封装为带原声音轨的 MP4 后走参考视频通道上传（限制 ≤ 5MB）。"""
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            try:
                import imageio_ffmpeg
                ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
            except Exception:
                ffmpeg = None
        if not ffmpeg:
            raise CanvasError("material_error", "未检测到 ffmpeg，无法将参考音频封装为 MP4")
        src = Path(path)
        out_mp4 = Path(tmp_dir) / f"aud_{uuid.uuid4().hex[:10]}.mp4"
        out_mp4.parent.mkdir(parents=True, exist_ok=True)
        try:
            from media_compress import probe_duration_sec, MEDIA_MAX_BYTES
            dur = probe_duration_sec(src) or 15.0
            a_kbps = max(48, min(128, int((MEDIA_MAX_BYTES * 8 * 0.65) / max(1.0, dur) / 1000)))
        except Exception:
            a_kbps = 96
        cmd = [
            ffmpeg, "-y", "-loglevel", "error", "-threads", "1",
            "-f", "lavfi", "-i", "color=c=black:s=640x360:r=15",
            "-i", str(src),
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "stillimage", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", f"{a_kbps}k",
            "-shortest", "-movflags", "+faststart",
            str(out_mp4),
        ]
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if p.returncode != 0 or not out_mp4.exists():
            raise CanvasError("material_error", f"参考音频转封装 MP4 失败：{(p.stderr or '')[:300]}")
        try:
            info = self.upload_video(str(out_mp4), cws=cws)
            log(f"参考音频已封装并上传：{src.name} -> vid={info['vid']}")
            return info
        finally:
            try:
                out_mp4.unlink(missing_ok=True)
            except Exception:
                pass

    def _aws_headers(self, method, url, body, tok, service="imagex", region="cn-north-1"):
        if service == "imagex":
            from doubao_client import _aws_sign_v4  # 复用现有的 AWS V4 签名
            return _aws_sign_v4(method, url, body, tok["access_key"], tok["secret_key"], tok["session_token"])
        import datetime, hashlib, hmac
        from urllib.parse import urlparse, parse_qsl, quote
        u = urlparse(url)
        now = datetime.datetime.now(datetime.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")
        payload_hash = hashlib.sha256((body or "").encode("utf-8")).hexdigest()
        qs_pairs = sorted(parse_qsl(u.query, keep_blank_values=True))
        canon_qs = "&".join(f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in qs_pairs)
        canon_headers = f"x-amz-date:{amz_date}\nx-amz-security-token:{tok['session_token']}\n"
        signed_headers = "x-amz-date;x-amz-security-token"
        canon_req = "\n".join([method.upper(), u.path or "/", canon_qs, canon_headers, signed_headers, payload_hash])
        cred_scope = f"{date_stamp}/{region}/{service}/aws4_request"
        str_to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, cred_scope, hashlib.sha256(canon_req.encode()).hexdigest()])
        def _h(k, m): return hmac.new(k, m.encode("utf-8"), hashlib.sha256).digest()
        k_date = _h(("AWS4" + tok["secret_key"]).encode("utf-8"), date_stamp)
        k_region = _h(k_date, region)
        k_service = _h(k_region, service)
        k_sign = _h(k_service, "aws4_request")
        sig = hmac.new(k_sign, str_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
        return {
            "X-Amz-Date": amz_date,
            "X-Amz-Security-Token": tok["session_token"],
            "Authorization": f"AWS4-HMAC-SHA256 Credential={tok['access_key']}/{cred_scope}, SignedHeaders={signed_headers}, Signature={sig}",
        }

    # ---------------- 提交与轮询 ----------------
    def submit(self, cws, conv, item_id, version, prompt, model, duration, ratio, attachments):
        rid = f"canvas-video:{item_id}:{uuid.uuid4()}"
        payload = {"req": {
            "canvas_workspace_id": cws,
            "biding_item": {
                "id": item_id, "type": ITEM_TYPE_VIDEO, "title": "视频",
                "transform": {"x": 0, "y": 0, "width": 2048, "height": 2048,
                              "rotation": 0, "z_index": 0,
                              "flip_horizontal": False, "flip_vertical": False},
                "status": 1, "version": 1, "created_by": 2, "ext": {},
                "asset": {"asset_key": "", "asset_short_url": "", "type": 2,
                          "ext": {}, "status": 0, "video_info": {}},
            },
            "execute_request": {
                "request_id": rid,
                "operation": {
                    "canvas_type": CANVAS_TYPE_VIDEO,
                    "generate_type": 1,
                    "prompt": prompt,
                    "attachments": attachments,
                    "use_model": model,
                    "video_param": {"duration": duration, "ratio": ratio},
                },
                "canvas_context": {"conversation_id": conv, "trigger_scene": TRIGGER_SCENE},
            },
            "callback_args": str(uuid.uuid4()),
            "workspace_version": str(version),
        }}
        j = self.post("/creativity/canvas_workspace/tool/exec", payload, cws=cws, signed=True, timeout=180.0)
        self._check(j, "tool/exec")
        d = j["data"] or {}
        snap = d.get("task_snapshot") or {}
        log(f"已提交：canvas_id={snap.get('canvas_id')} task_status={snap.get('task_status')}")
        return {"request_id": rid, "task": snap, "workspace_version": d.get("workspace_version")}

    def poll(self, cws, conv, item_id, wait_s, interval_s, progress):
        t0 = time.time()
        while time.time() - t0 < wait_s:
            try:
                j = self.post("/creativity/canvas_workspace/doc/get",
                              {"req": {"conversation_id": conv, "canvas_workspace_id": cws,
                                       "item_ids": [item_id], "need_idgen_session": False}},
                              cws=cws, timeout=60.0)
            except CanvasError as e:
                if e.code in ("risk", "auth"):
                    raise
                log(f"轮询异常（继续）：{e}")
                time.sleep(max(3.0, interval_s * random.uniform(0.8, 1.4)))
                continue
            if j.get("code") == 0:
                items = ((j["data"].get("snapshot") or {}).get("doc") or {}).get("items") or {}
                it = items.get(item_id) or {}
                asset = it.get("asset") or {}
                vi = asset.get("video_info") or {}
                if vi:
                    return {"video_info": vi, "meta": asset.get("meta") or {}}
                # 服务端已判失败时立即退出，不能干等到超时（实测 gen_task_info.code=3
                # 「生成失败，请重试」，此前会空转满 --wait 才报超时，白占账号）
                gt = asset.get("gen_task_info") or {}
                gcode = gt.get("code")
                if gcode not in (None, 0):
                    gmsg = gt.get("message") or f"生成失败(code={gcode})"
                    raw_snap = {"gen_task_info": gt, "asset_status": asset.get("status"), "asset_ext": asset.get("ext")}
                    self.raw_events.append({"path": "/creativity/canvas_workspace/doc/get", **raw_snap})
                    mapped = CanvasClient._map_code(gcode, gmsg)
                    err_code = "content_rejected" if mapped == "content_rejected" else ("render_failed" if gcode == 3 else mapped)
                    raise CanvasError(
                        err_code,
                        f"画布任务失败：{gmsg}（code={gcode}）",
                        raw=json.dumps(raw_snap, ensure_ascii=False),
                    )
                key = asset.get("asset_key") or ""
                progress.write(phase="rendering", vid="", note=("排队中" if not key else "渲染中"))
            else:
                # 轮询遇到非 0 错误码（如中途登录过期/风控）立即按错误码中止，绝不空转刷 90 次接口
                self._check(j, "轮询画布任务")
            time.sleep(max(3.0, interval_s * random.uniform(0.8, 1.4)))
        raise CanvasError("server_busy", f"轮询 {wait_s}s 未出片")

    # ---------------- 工具 ----------------
    @staticmethod
    def _rand8():
        import random
        import string
        return "".join(random.choices(string.ascii_letters + string.digits, k=8))

    @staticmethod
    def _map_code(code, msg):
        """画布接口错误码 → 与 video-generator/classify_error 对齐的稳定错误码。"""
        text = f"{code} {msg}".lower()
        if code in (710012000, 710012001, 710012002) or "不合法" in text or "登录已过期" in text or "未登录" in text:
            return "auth"
        if any(k in text for k in ("额度", "配额", "quota", "次数已用完", "已达上限")):
            return "daily_quota"
        if any(k in text for k in ("付费", "会员", "订阅", "paid")):
            return "paid_wall"
        if any(k in text for k in ("710022004", "710022002", "风控", "risk", "验证", "2156", "shark", "captcha", "verify_center", "bds", "waf", "滑块", "人机")):
            return "risk"
        if any(k in text for k in ("繁忙", "busy", "限流", "rate limit", "频繁", "稍后再试", "稍后重试", "过快", "too many", "429")):
            return "server_busy"
        if any(k in text for k in ("审核", "违规", "敏感", "内容不合规")):
            return "content_rejected"
        return "error"

    @staticmethod
    def _check(j, where):
        if not isinstance(j, dict):
            raise CanvasError("error", f"{where} 返回异常：{j}")
        code = j.get("code")
        if code == 0:
            return
        msg = j.get("msg") or j.get("message") or ""
        raise CanvasError(CanvasClient._map_code(code, msg), f"{where} 失败：code={code} {msg}",
                          raw=json.dumps({"where": where, "response": j}, ensure_ascii=False))


class CanvasError(Exception):
    def __init__(self, code, message, raw=""):
        super().__init__(message)
        self.code = code
        self.message = message
        self.raw = raw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cookies", required=True)
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--model", default="seedance_v2.0")
    ap.add_argument("--duration", type=int, default=15)
    ap.add_argument("--ratio", default="16:9")
    ap.add_argument("--wait", type=int, default=900)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--base", default="doubao_canvas")
    ap.add_argument("--progress", required=True)
    ap.add_argument("--result", required=True)
    ap.add_argument("--device-id", default="")
    ap.add_argument("--web-id", default="")
    ap.add_argument("--fp-file", default="")
    ap.add_argument("--proxy", default="")
    ap.add_argument("--poll-interval", type=int, default=10)
    ap.add_argument("--ref-media", action="append", default=[], help="保序参考素材，格式 image:路径 / video:路径 / audio:路径，可多次")
    ap.add_argument("--ref-image", action="append", default=[], help="参考图路径，可多次")
    ap.add_argument("--ref-video", action="append", default=[], help="参考视频路径，可多次")
    ap.add_argument("--ref-audio", action="append", default=[], help="参考音频路径（自动封装 MP4 走参考视频通道），可多次")
    # 雨云 OSS 托管（与 video_generate_cli.py 对齐）：不传参则读 oss-config.json
    ap.add_argument("--oss-endpoint", default="", help="OSS 端点，缺省读 oss-config.json")
    ap.add_argument("--oss-bucket", default="")
    ap.add_argument("--oss-ak", default="")
    ap.add_argument("--oss-sk", default="")
    ap.add_argument("--no-oss", action="store_true", help="跳过 OSS 上传")
    ap.add_argument("--no-precheck", action="store_true", help="跳过做视频前日常闲聊风控复检")
    args = ap.parse_args()

    progress = Progress(args.progress)
    result = ResultWriter(args.result)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    try:
        ck = json.loads(Path(args.cookies).read_text(encoding="utf-8"))
        if isinstance(ck, dict) and isinstance(ck.get("cookies"), dict):
            ck = ck["cookies"]
    except Exception as e:
        result.write({"ok": False, "code": "error", "error": f"cookies 读取失败：{e}"})
        return 2

    device_id, web_id = _derive_device_ids(ck, args.device_id, args.web_id)

    # 代理处理：与 video_generate_cli.py 的约定一致 —— "--proxy direct" 表示强制直连，
    # 需要清掉本机系统级 HTTPS_PROXY（Clash 会劫持），否则 httpx trust_env 会走本地代理卡住。
    proxy_val = None
    if args.proxy and args.proxy.strip().lower() == "direct":
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
                  "http_proxy", "https_proxy", "all_proxy"):
            os.environ.pop(k, None)
        os.environ["NO_PROXY"] = "*"
        os.environ["no_proxy"] = "*"
    elif args.proxy:
        proxy_val = args.proxy.strip()

    cli = CanvasClient(ck, device_id, web_id, proxy=proxy_val, cookie_file=args.cookies, fp_file=args.fp_file)

    # 纯画布模式下彻底禁用做视频前 /chat/completion 闲聊复检，杜绝机房 IP 撞对话网关被降权风控
    try:
        import gc as _gc
        import hashlib as _hashlib
        from urllib.parse import urlparse as _urlparse

        MAX_REMOTE_MEM_BYTES = 25 * 1024 * 1024  # 单素材上限 25MB（配合本地磁盘缓存，避免并发重拉）
        MEDIA_CACHE_TTL_SEC = 2 * 3600           # 同 URL 参考素材本机磁盘缓存 2 小时，8 并发只拉取一次
        cache_dir = out_dir.parent / ".tmp_media_cache"

        raw_specs = []
        for spec in args.ref_media:
            if ":" in spec:
                k, p = spec.split(":", 1)
                k = k.strip().lower()
                if k in ("image", "video", "audio") and p.strip():
                    raw_specs.append((k, p.strip()))
        for p in args.ref_image:
            if p and p.strip():
                raw_specs.append(("image", p.strip()))
        for p in args.ref_video:
            if p and p.strip():
                raw_specs.append(("video", p.strip()))
        for p in args.ref_audio:
            if p and p.strip():
                raw_specs.append(("audio", p.strip()))

        ordered_unique = []  # [(idx, kind, src)]
        seen_keys = set()
        for kind, raw_src in raw_specs:
            dedup_key = f"{kind}:{raw_src}"
            if dedup_key in seen_keys:
                log(f"跳过重复参考素材（已去重）：[{kind}] {raw_src[:80]}")
                continue
            if not raw_src.lower().startswith(("http://", "https://")) and not Path(raw_src).exists():
                log(f"参考{kind}不存在，跳过：{raw_src}")
                continue
            seen_keys.add(dedup_key)
            ordered_unique.append((len(ordered_unique), kind, raw_src))

        def _purge_expired_media_cache():
            try:
                if not cache_dir.exists():
                    return
                now_ts = time.time()
                for fp in cache_dir.iterdir():
                    try:
                        if fp.is_file() and (now_ts - fp.stat().st_mtime) > MEDIA_CACHE_TTL_SEC:
                            fp.unlink(missing_ok=True)
                    except Exception:
                        pass
            except Exception:
                pass

        def _acquire_ffmpeg_lock(timeout_s=240.0):
            """跨进程文件互斥锁：同机同一时刻最多只允许 1 个 ffmpeg 压缩进程，防 8 并发打爆 2C2G 云服务器。"""
            cache_dir.mkdir(parents=True, exist_ok=True)
            lock_file = cache_dir / ".ffmpeg_transcode.lock"
            deadline = time.time() + timeout_s
            while time.time() < deadline:
                try:
                    if lock_file.exists() and (time.time() - lock_file.stat().st_mtime) > 180:
                        lock_file.unlink(missing_ok=True)
                except Exception:
                    pass
                try:
                    fd = os.open(str(lock_file), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                    os.write(fd, str(os.getpid()).encode("ascii"))
                    os.close(fd)
                    return lock_file
                except FileExistsError:
                    time.sleep(0.5 + random.uniform(0.0, 0.4))
                except Exception:
                    return None
            return None

        def _ensure_compliant_cached_file(kind_: str, src_file: Path, logical_name: str):
            """校验并对超限参考素材自动压缩（图 ≤ 2MB/2560px，音视频 ≤ 5MB），消除超限导致豆包报 code=3 误判风控。"""
            from media_compress import (
                IMG_MAX_BYTES,
                IMG_MAX_DIM,
                MEDIA_MAX_BYTES,
                prepare_image,
                prepare_video,
                prepare_audio,
            )
            try:
                if not src_file.exists() or not src_file.is_file():
                    raise CanvasError("material_error", f"参考{kind_}文件不存在：{logical_name}")
                st_info = src_file.stat()
                st_sz = st_info.st_size
            except CanvasError:
                raise
            except Exception as exc:
                raise CanvasError("material_error", f"读取参考{kind_}文件失败({exc})：{logical_name}") from exc
            if st_sz <= 0:
                raise CanvasError("material_error", f"参考{kind_}文件为空(0字节)：{logical_name}")
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache_sig = _hashlib.sha256(
                f"{src_file.resolve()}|{st_sz}|{int(st_info.st_mtime)}".encode("utf-8", "ignore")
            ).hexdigest()[:24]
            if kind_ == "image":
                raw_b = src_file.read_bytes()
                w0, h0 = image_size_bytes(raw_b)
                if w0 <= 0 or h0 <= 0:
                    raise CanvasError("material_error", f"参考图片格式无效或无法读取宽高：{logical_name}")
                if st_sz <= IMG_MAX_BYTES and max(w0, h0) <= IMG_MAX_DIM:
                    return raw_b, logical_name
                comp_cache = cache_dir / f"norm_img_{cache_sig}.jpg"
                if comp_cache.exists() and comp_cache.stat().st_size > 0:
                    return comp_cache.read_bytes(), f"{Path(logical_name).stem}.jpg"
                tmp_dst = cache_dir / f".imgc_{os.getpid()}_{uuid.uuid4().hex[:8]}.jpg"
                try:
                    prepare_image(str(src_file), str(tmp_dst))
                    try:
                        os.replace(tmp_dst, comp_cache)
                        out_b = comp_cache.read_bytes()
                    except Exception:
                        out_b = tmp_dst.read_bytes() if tmp_dst.exists() else comp_cache.read_bytes()
                    log(f"[material] 参考图片超限自动压缩：{logical_name} ({st_sz // 1024}KB, {w0}x{h0}) -> {len(out_b) // 1024}KB")
                    return out_b, f"{Path(logical_name).stem}.jpg"
                except Exception as exc:
                    raise CanvasError("material_error", f"参考图片压缩失败({exc})：{logical_name}") from exc
                finally:
                    tmp_dst.unlink(missing_ok=True)

            if st_sz <= MEDIA_MAX_BYTES:
                return src_file.read_bytes(), logical_name

            out_ext = ".mp4" if kind_ == "video" else ".m4a"
            comp_cache = cache_dir / f"norm_{kind_}_{cache_sig}{out_ext}"
            if comp_cache.exists() and comp_cache.stat().st_size > 0:
                return comp_cache.read_bytes(), f"{Path(logical_name).stem}{out_ext}"
            lk = _acquire_ffmpeg_lock()
            tmp_dst = cache_dir / f".medc_{os.getpid()}_{uuid.uuid4().hex[:8]}{out_ext}"
            try:
                if comp_cache.exists() and comp_cache.stat().st_size > 0:
                    return comp_cache.read_bytes(), f"{Path(logical_name).stem}{out_ext}"
                if kind_ == "video":
                    prepare_video(str(src_file), str(tmp_dst))
                else:
                    prepare_audio(str(src_file), str(tmp_dst))
                try:
                    os.replace(tmp_dst, comp_cache)
                    out_b = comp_cache.read_bytes()
                except Exception:
                    out_b = tmp_dst.read_bytes() if tmp_dst.exists() else comp_cache.read_bytes()
                log(f"[material] 参考{kind_}超限自动限核压缩：{logical_name} ({st_sz // 1024}KB) -> {len(out_b) // 1024}KB")
                return out_b, f"{Path(logical_name).stem}{out_ext}"
            except Exception as exc:
                raise CanvasError("material_error", f"参考{kind_}超限压缩失败({exc})：{logical_name}") from exc
            finally:
                tmp_dst.unlink(missing_ok=True)
                if lk is not None:
                    try:
                        lk.unlink(missing_ok=True)
                    except Exception:
                        pass

        def _fetch_remote_bytes(kind_, url_):
            """直连拉取远程参考素材（带 2h 本地原子文件缓存 + 超限自动压缩 + 3 次指数退避直连重试，失败抛 material_error）。"""
            parsed_u = _urlparse(url_)
            name_ = Path(parsed_u.path or "").name or f"remote_{kind_}.bin"
            ext_ = Path(name_).suffix[:12] or ".bin"
            url_hash = _hashlib.sha256(url_.encode("utf-8", "ignore")).hexdigest()[:28]
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache_file = cache_dir / f"{kind_}_{url_hash}{ext_}"
            now_ts = time.time()
            if cache_file.exists():
                try:
                    st = cache_file.stat()
                    if st.st_size > 0 and (now_ts - st.st_mtime) < MEDIA_CACHE_TTL_SEC:
                        return _ensure_compliant_cached_file(kind_, cache_file, name_)
                except CanvasError:
                    raise
                except Exception:
                    pass

            last_err = None
            backoffs = [0.0, 1.2 + random.uniform(0.0, 0.8), 2.8 + random.uniform(0.0, 1.4)]
            dl_headers = {
                "User-Agent": UA,
                "Accept": "*/*",
                "Accept-Language": "zh-CN,zh;q=0.9",
            }
            for attempt_idx, wait_s in enumerate(backoffs):
                if wait_s > 0:
                    time.sleep(wait_s)
                tmp_file = cache_dir / f".dl_{os.getpid()}_{uuid.uuid4().hex[:8]}.part"
                try:
                    with httpx.Client(
                        timeout=httpx.Timeout(90.0, connect=20.0),
                        follow_redirects=True,
                        proxy=None,
                        trust_env=False,
                        headers=dl_headers,
                    ) as hc:
                        with hc.stream("GET", url_) as resp:
                            if resp.status_code >= 300:
                                raise RuntimeError(f"HTTP {resp.status_code}")
                            cl = int(resp.headers.get("content-length") or 0)
                            if cl > MAX_REMOTE_MEM_BYTES:
                                raise RuntimeError(f"体积 {cl // 1048576}MB 超过单素材上限 {MAX_REMOTE_MEM_BYTES // 1048576}MB")
                            total = 0
                            with open(tmp_file, "wb") as wf:
                                for chunk in resp.iter_bytes(chunk_size=65536):
                                    if not chunk:
                                        continue
                                    total += len(chunk)
                                    if total > MAX_REMOTE_MEM_BYTES:
                                        raise RuntimeError(f"流式读取超过单素材上限 {MAX_REMOTE_MEM_BYTES // 1048576}MB")
                                    wf.write(chunk)
                            if total <= 0:
                                raise RuntimeError("下载字节数为 0")
                    target_path = cache_file
                    try:
                        os.replace(tmp_file, cache_file)
                    except Exception:
                        if not (cache_file.exists() and cache_file.stat().st_size > 0):
                            target_path = tmp_file
                    return _ensure_compliant_cached_file(kind_, target_path, name_)
                except CanvasError:
                    raise
                except Exception as ex:
                    last_err = ex
                    log(f"[material] 拉取参考{kind_}第 {attempt_idx + 1}/3 次异常：{ex}")
                finally:
                    try:
                        tmp_file.unlink(missing_ok=True)
                    except Exception:
                        pass
            raise CanvasError("material_error", f"节点拉取参考{kind_}失败({last_err})：{url_[:120]}")

        # ① 前置预拉取与超限压缩全部参考素材（含远程 URL 与本地大文件）：若损坏/抖动，在创建豆包画布前直接退出，0 空画布残留、0 账号污染！
        prefetched_media = {}
        if ordered_unique:
            _purge_expired_media_cache()
            progress.write(phase="submitting", note=f"预检并规范化 {len(ordered_unique)} 个参考素材")
            for idx_, k_, s_ in ordered_unique:
                if s_.lower().startswith(("http://", "https://")):
                    prefetched_media[idx_] = _fetch_remote_bytes(k_, s_)
                else:
                    local_p = Path(s_)
                    prefetched_media[idx_] = _ensure_compliant_cached_file(k_, local_p, local_p.name)

        # ② 素材就绪后再创建画布 + 拟人化微停顿（模拟真人打开画布 → 建节点 → 上传素材 → 点击生成的自然节奏）
        progress.write(phase="submitting", note="创建画布")
        cws, conv = cli.create_workspace()
        progress.write(phase="submitting", conversationId=conv, note="画布已创建")
        log(f"画布：{cws}  会话：{conv}")
        time.sleep(random.uniform(0.8, 1.8))

        idgen, version = cli.get_idgen(cws, conv)
        time.sleep(random.uniform(0.35, 0.85))
        item_id, version = cli.add_video_node(cws, conv, idgen, version)
        log(f"节点：{item_id}  version={version}")

        attachments = []
        if ordered_unique:
            progress.write(phase="submitting", conversationId=conv, note=f"上传 {len(ordered_unique)} 个参考素材")
            tmp_media_dir = out_dir / ".tmp_media"

            def _upload_one(item):
                idx_, kind_, src_ = item
                data = None
                tmp_aud = None
                try:
                    if idx_ in prefetched_media:
                        data, name_ = prefetched_media.pop(idx_)
                    elif src_.lower().startswith(("http://", "https://")):
                        data, name_ = _fetch_remote_bytes(kind_, src_)
                    else:
                        lp = Path(src_)
                        data, name_ = _ensure_compliant_cached_file(kind_, lp, lp.name)

                    if kind_ == "image":
                        info = cli.upload_image_bytes(data, name_, cws=cws)
                        return idx_, {
                            "attachment_type": 1,
                            "image": {"uri": info["uri"], "width": info["width"], "height": info["height"]},
                        }
                    if kind_ == "video":
                        info = cli.upload_video_bytes(data, name_, cws=cws)
                        return idx_, {"attachment_type": 3, "video": {"vid": info["vid"]}}
                    tmp_media_dir.mkdir(parents=True, exist_ok=True)
                    tmp_aud = tmp_media_dir / f"audin_{uuid.uuid4().hex[:8]}_{name_}"
                    tmp_aud.write_bytes(data)
                    del data
                    data = None
                    aud_lock = _acquire_ffmpeg_lock()
                    try:
                        info = cli.upload_audio_as_video(str(tmp_aud), tmp_media_dir, cws=cws)
                    finally:
                        if aud_lock is not None:
                            try:
                                aud_lock.unlink(missing_ok=True)
                            except Exception:
                                pass
                    return idx_, {"attachment_type": 3, "video": {"vid": info["vid"]}}
                finally:
                    if data is not None:
                        del data
                    if tmp_aud is not None:
                        try:
                            tmp_aud.unlink(missing_ok=True)
                        except Exception:
                            pass

            results_by_idx = {}
            for idx_i, it in enumerate(ordered_unique):
                idx_, att_ = _upload_one(it)
                results_by_idx[idx_] = att_
                if idx_i < len(ordered_unique) - 1:
                    time.sleep(random.uniform(0.45, 1.05))

            prefetched_media.clear()
            for i in range(len(ordered_unique)):
                if i in results_by_idx:
                    attachments.append(results_by_idx[i])
            _gc.collect()
            log(f"参考素材串行上传完成：{len(attachments)} 个（本地缓存命中+严格保序，已回收）")

        def _pace_host_submit(min_gap_s=12.0, max_gap_s=20.0, lock_timeout_s=30.0):
            """同机跨进程提交限流器：预上传照常并发，最终调用 tool/exec 前预约本机时间槽（间隔 12~20s 随机抖动）。"""
            lock_dir = HERE / ".runtime_locks"
            lock_dir.mkdir(parents=True, exist_ok=True)
            lock_file = lock_dir / "submit_pace.lock"
            ts_file = lock_dir / "submit_pace.ts"
            deadline = time.time() + lock_timeout_s
            acquired = False
            while time.time() < deadline:
                try:
                    if lock_file.exists() and (time.time() - lock_file.stat().st_mtime) > 30:
                        lock_file.unlink(missing_ok=True)
                except Exception:
                    pass
                try:
                    fd = os.open(str(lock_file), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                    os.write(fd, str(os.getpid()).encode("ascii"))
                    os.close(fd)
                    acquired = True
                    break
                except FileExistsError:
                    time.sleep(0.15 + random.uniform(0.0, 0.2))
                except Exception:
                    break

            wait_s = 0.0
            try:
                now_ts = time.time()
                next_allowed = 0.0
                if ts_file.exists():
                    try:
                        next_allowed = float(ts_file.read_text(encoding="utf-8").strip() or "0")
                    except Exception:
                        next_allowed = 0.0
                # 防止系统时钟回拨或异常残留超大时间戳
                if next_allowed > now_ts + 300.0:
                    next_allowed = now_ts
                fire_at = max(now_ts, next_allowed)
                wait_s = max(0.0, fire_at - now_ts)
                reserved_next = fire_at + random.uniform(min_gap_s, max_gap_s)
                tmp_ts = lock_dir / f"submit_pace.{os.getpid()}.tmp"
                tmp_ts.write_text(f"{reserved_next:.3f}", encoding="utf-8")
                os.replace(tmp_ts, ts_file)
            except Exception:
                pass
            finally:
                if acquired:
                    try:
                        lock_file.unlink(missing_ok=True)
                    except Exception:
                        pass

            if wait_s > 0.05:
                log(f"[pace] 同机提交排队节流：等待 {wait_s:.1f}s 后发起 tool/exec")
                progress.write(phase="submitting", conversationId=conv, note=f"同机提交错峰排队 ({wait_s:.1f}s)")
                time.sleep(wait_s)
            else:
                time.sleep(random.uniform(0.9, 2.1))

        _pace_host_submit(12.0, 20.0)
        sub = cli.submit(cws, conv, item_id, version, args.prompt,
                         args.model, args.duration, args.ratio, attachments)
        progress.write(phase="rendering", conversationId=conv, vid="", note="已提交渲染")

        got = cli.poll(cws, conv, item_id, args.wait, args.poll_interval, progress)
        vi = got["video_info"]
        meta = got["meta"]

        vid = vi.get("vid") or ""
        url = pick_unwatermarked(vi)
        if not url:
            raise CanvasError("error", "成品里没有可用视频地址")
        poster = vi.get("poster_url") or ""
        stamp = time.strftime("%Y%m%d-%H%M%S")

        # 2026-12-06 用户要求：OSS 拉取 CDN 直连，不经过本地。
        # 雨云 OSS（S3 兼容）没有服务端回源接口，这里用内存级管道实现
        # 「CDN → OSS」流式转发：本地零落盘、零磁盘占用（见 oss_uploader.transfer_file）。
        # OSS 不可用/失败时回退旧的本地下载路径，保证任务不因托管失败而丢成品。
        oss_url, oss_key, oss_expires_at, oss_cover_url = "", "", 0, ""
        video_path, cover_path = "", ""

        def _oss_cfg():
            from oss_uploader import load_config
            cfg = load_config(
                endpoint=args.oss_endpoint, bucket=args.oss_bucket,
                access_key=args.oss_ak, secret_key=args.oss_sk,
            )
            return cfg if (cfg.get("bucket") and cfg.get("access_key")) else None

        cfg_oss = None if args.no_oss else _oss_cfg()
        if cfg_oss:
            try:
                import asyncio as _asyncio
                import datetime as _dt
                from oss_uploader import transfer_file, presigned_get
                region_ = cfg_oss.get("region") or "cn-nb2"
                vkey = f"doubao-video/{args.base}/{args.base}_{stamp}.mp4"
                ckey = f"doubao-video/{args.base}/{args.base}_{stamp}.jpg"

                async def _pipe():
                    st, _et, err = await transfer_file(
                        cfg_oss["endpoint"], cfg_oss["bucket"], vkey, url,
                        cfg_oss["access_key"], cfg_oss["secret_key"], region=region_,
                        proxy=cfg_oss.get("proxy") or "")
                    if st >= 300:
                        raise RuntimeError(f"视频转存 HTTP {st}: {err}")
                    vurl = presigned_get(
                        cfg_oss["endpoint"], cfg_oss["bucket"], vkey,
                        cfg_oss["access_key"], cfg_oss["secret_key"],
                        region=region_, expires=604800,
                        download_name=f"{args.base}_{stamp}.mp4")
                    curl_ = ""
                    if poster:
                        st2, _et2, err2 = await transfer_file(
                            cfg_oss["endpoint"], cfg_oss["bucket"], ckey, poster,
                            cfg_oss["access_key"], cfg_oss["secret_key"], region=region_,
                            proxy=cfg_oss.get("proxy") or "")
                        if st2 < 300:
                            curl_ = presigned_get(
                                cfg_oss["endpoint"], cfg_oss["bucket"], ckey,
                                cfg_oss["access_key"], cfg_oss["secret_key"],
                                region=region_, expires=604800)
                    return vurl, curl_

                progress.write(phase="downloading", vid=vid, note="OSS 流式转存成品（不落盘）")
                oss_url, oss_cover_url = _asyncio.run(_pipe())
                oss_key = vkey
                oss_expires_at = int(_dt.datetime.now(_dt.timezone.utc).timestamp() + 604800)
                log(f"[oss] CDN→OSS 流式转存成功 {vkey}（本地不落盘），封面：{'有' if oss_cover_url else '无'}")
            except Exception as e:  # noqa: BLE001
                log(f"[oss] 流式转存失败（回退本地下载）：{e}")
                oss_url, oss_key, oss_expires_at, oss_cover_url = "", "", 0, ""

        if not oss_url:
            progress.write(phase="downloading", vid=vid, note="下载无水印成品")
            fpath = out_dir / f"{args.base}_{stamp}.mp4"
            cdn_dl_headers = cli._cross_site_headers(content_type="")
            download(cli.upload_http, url, fpath, progress, headers=cdn_dl_headers)
            video_path = str(fpath)
            if poster:
                cp = out_dir / f"{args.base}_{stamp}.jpg"
                try:
                    download(cli.upload_http, poster, cp, progress=None, headers=cdn_dl_headers)
                    cover_path = str(cp)
                except Exception as e:
                    log(f"封面下载失败（忽略）：{e}")
            # 若流式转存因 CDN chunked 等原因失败，下载落盘后用带精确 Content-Length 的 put_file 二次补传 OSS，确保多节点统一可访问
            if cfg_oss and fpath.exists():
                try:
                    import asyncio as _asyncio
                    import datetime as _dt
                    from oss_uploader import put_file, presigned_get
                    region_ = cfg_oss.get("region") or "cn-nb2"
                    vkey = f"doubao-video/{args.base}/{args.base}_{stamp}.mp4"
                    ckey = f"doubao-video/{args.base}/{args.base}_{stamp}.jpg"

                    async def _put_local():
                        st, _et, err = await put_file(
                            cfg_oss["endpoint"], cfg_oss["bucket"], vkey, str(fpath),
                            cfg_oss["access_key"], cfg_oss["secret_key"], region=region_,
                            proxy=cfg_oss.get("proxy") or "")
                        if st >= 300:
                            raise RuntimeError(f"本地补传 OSS HTTP {st}: {err}")
                        vurl = presigned_get(
                            cfg_oss["endpoint"], cfg_oss["bucket"], vkey,
                            cfg_oss["access_key"], cfg_oss["secret_key"],
                            region=region_, expires=604800,
                            download_name=f"{args.base}_{stamp}.mp4")
                        curl_ = ""
                        if cover_path and Path(cover_path).exists():
                            st2, _et2, _err2 = await put_file(
                                cfg_oss["endpoint"], cfg_oss["bucket"], ckey, cover_path,
                                cfg_oss["access_key"], cfg_oss["secret_key"], region=region_,
                                proxy=cfg_oss.get("proxy") or "")
                            if st2 < 300:
                                curl_ = presigned_get(
                                    cfg_oss["endpoint"], cfg_oss["bucket"], ckey,
                                    cfg_oss["access_key"], cfg_oss["secret_key"],
                                    region=region_, expires=604800)
                        return vurl, curl_

                    oss_url, oss_cover_url = _asyncio.run(_put_local())
                    oss_key = vkey
                    oss_expires_at = int(_dt.datetime.now(_dt.timezone.utc).timestamp() + 604800)
                    log(f"[oss] 本地落盘后二次补传 OSS 成功 {vkey}")
                except Exception as e2:
                    log(f"[oss] 本地补传 OSS 仍失败（保留本地产物）：{e2}")

        progress.write(phase="done", vid=vid, note="完成")
        result.write({
            "ok": True,
            "videoPath": video_path,
            "ossUrl": oss_url,
            "ossKey": oss_key,
            "ossExpiresAt": oss_expires_at,
            "ossCoverUrl": oss_cover_url,
            "coverPath": cover_path,
            "vid": vid,
            "conversationId": conv,
            "model": args.model,
            "channel": "canvas",
            "width": meta.get("natural_width") or 0,
            "height": meta.get("natural_height") or 0,
            "duration": meta.get("duration") or 0,
            "canvasWorkspaceId": cws,
            "itemId": item_id,
        })
        log(f"完成：{video_path}")
        return 0

    except CanvasError as e:
        raw_out = getattr(e, "raw", "") or ""
        progress.write(phase="failed", note=e.message)
        result.write({
            "ok": False,
            "code": e.code,
            "error": e.message,
            "rawError": raw_out,
            "rawEvents": getattr(cli, "raw_events", []),
        })
        log(f"失败[{e.code}]：{e.message}" + (f" | raw={raw_out}" if raw_out else ""))
        return 1
    except Exception as e:
        import traceback as _tb
        tb_str = _tb.format_exc()
        progress.write(phase="failed", note=str(e))
        result.write({
            "ok": False,
            "code": "error",
            "error": str(e),
            "rawError": tb_str[:4000],
            "rawEvents": getattr(cli, "raw_events", []),
        })
        log(f"异常：{e}\n{tb_str[:2000]}")
        return 1
    finally:
        cli.close()


def pick_unwatermarked(vi):
    """从 video_info 取无水印直链：优先 video_model.video_list 的 main_url（base64）。"""
    import base64 as _b64
    raw = vi.get("video_model") or ""
    try:
        vm = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except Exception:
        vm = {}
    vl = vm.get("video_list") or {}
    best = None
    for _k, v in vl.items():
        mu = v.get("main_url") or ""
        if not mu:
            continue
        try:
            dec = _b64.b64decode(mu + "=" * (-len(mu) % 4)).decode("utf-8", "replace")
        except Exception:
            dec = mu
        if dec.startswith("http"):
            if "lr=unwatermarked" in dec:
                return dec
            if not best:
                best = dec
    return best or vi.get("download_url") or ""


def download(http, url, dest, progress=None, headers=None):
    tmp = Path(str(dest) + ".part")
    total = 0
    kw = {"timeout": httpx.Timeout(300.0, connect=30.0)}
    if headers:
        kw["headers"] = headers
    with http.stream("GET", url, **kw) as r:
        r.raise_for_status()
        with open(tmp, "wb") as f:
            for chunk in r.iter_bytes(65536):
                f.write(chunk)
                total += len(chunk)
    os.replace(tmp, dest)
    log(f"已下载 {dest.name} ({total/1024/1024:.2f} MB)")


if __name__ == "__main__":
    sys.exit(main())
