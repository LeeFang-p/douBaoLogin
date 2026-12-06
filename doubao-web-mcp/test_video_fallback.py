#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fallback_api 无水印降级的离线单测（不联网、不依赖真实视频）。"""
import base64
import hashlib
import sys

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from doubao_video_fallback_dl import (
    _SALT_B64, decrypt_url, transform_fallback,
)

PASS = 0


def _raises(fn):
    try:
        fn()
        return False
    except Exception:  # noqa: BLE001
        return True


def ok(name, cond):
    global PASS
    if not cond:
        raise AssertionError(name)
    PASS += 1
    print(f"  ok  {name}")


def encrypt_url(plain: str, seed_b64: str) -> str:
    """按解密端的逆过程造一段密文，用于闭环验证。"""
    seed = base64.b64decode(seed_b64)
    derived = hashlib.sha512(hashlib.sha512(seed).digest()
                             + base64.b64decode(_SALT_B64)).digest()
    key, iv = derived[:16], derived[16:32]
    data = plain.encode()
    pad = 16 - len(data) % 16
    data += bytes([pad]) * pad
    enc = Cipher(algorithms.AES(key), modes.CBC(iv)).encryptor().update(data)
    raw = b"qAAB" + enc
    return base64.b64encode(raw).decode().replace("+", "-").replace("/", "_")


print("fallback_api 无水印降级测试")

seed = base64.b64encode(b"unit-test-key-seed-1234").decode()
url = "https://v9-default.douyin.com/path/video.mp4?a=1&lr=unwatermarked"
enc = encrypt_url(url, seed)
ok("解密还原明文 URL", decrypt_url(enc, seed) == url)

# 非 url-safe 字母也要能处理
enc2 = encrypt_url(url * 2, seed)
ok("遇到 + / 字符不炸", decrypt_url(enc2, seed) == url * 2)

ok("空密文返回异常", _raises(lambda: decrypt_url("", seed)))
ok("空 seed 返回异常", _raises(lambda: decrypt_url(enc, "")))

src = ("https://vas-lf-x.snssdk.com/video/fplay/1/abc/v0x?aid=1938&codec_type=3"
       "&force_fids=NzZkNg%3D%3D&imp=false&key_seed=SEED%3D&logo_type=video_gen_watermark_dyn"
       "&stream_type=normal")
out = transform_fallback(src)
ok("删除 force_fids", "force_fids" not in out)
ok("删除 logo_type", "logo_type" not in out)
ok("置 codec_type=1", "codec_type=1" in out)
ok("保留 key_seed", "key_seed=SEED%3D" in out)

print(f"\n全部通过：{PASS} 项")
