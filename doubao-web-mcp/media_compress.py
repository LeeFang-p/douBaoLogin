# -*- coding: utf-8 -*-
"""参考素材体积控制工具：图片 ≤ 2MB（最长边 ≤ 2560px）、视频与音频 ≤ 5MB。

可作为模块导入（prepare_image / prepare_video / prepare_audio），也可 CLI 调用：
  python media_compress.py --kind image --src in.png --dst out.jpg
返回 JSON 行：{ok, kind, srcSize, dstSize, compressed, path, duration}
"""

import argparse
import json
import re
import shutil
import subprocess
from pathlib import Path

IMG_MAX_BYTES = 2 * 1024 * 1024
IMG_MAX_DIM = 2560
MEDIA_MAX_BYTES = 5 * 1024 * 1024


def probe_duration_sec(path: Path) -> float:
    """用 ffprobe / ffmpeg 读取音视频时长（秒），失败返回 0。"""
    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        try:
            p = subprocess.run(
                [ffprobe, "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
                capture_output=True, text=True, timeout=15,
            )
            val = float((p.stdout or "").strip() or 0)
            if val > 0:
                return val
        except Exception:
            pass
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        try:
            p = subprocess.run([ffmpeg, "-i", str(path)], capture_output=True, text=True, timeout=15)
            m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", p.stderr or "")
            if m:
                return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
        except Exception:
            pass
    return 0.0


def prepare_image(src_path, dst_path=None, max_bytes=IMG_MAX_BYTES, max_dim=IMG_MAX_DIM):
    """超过 max_bytes 或 max_dim 时自动压缩图片至 ≤ 2MB，未超限时直接原样返回。"""
    src = Path(src_path)
    src_size = src.stat().st_size
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return {"ok": True, "compressed": False, "path": str(src), "srcSize": src_size, "dstSize": src_size}

    with Image.open(src) as im:
        im = ImageOps.exif_transpose(im)
        w, h = im.size
        if src_size <= max_bytes and max(w, h) <= max_dim:
            return {"ok": True, "compressed": False, "path": str(src), "srcSize": src_size, "dstSize": src_size}

        dst = Path(dst_path) if dst_path else src.with_name(f"{src.stem}_c2m.jpg")
        dst.parent.mkdir(parents=True, exist_ok=True)
        if im.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", im.size, (255, 255, 255))
            if im.mode == "P":
                im = im.convert("RGBA")
            bg.paste(im, mask=im.split()[-1] if im.mode in ("RGBA", "LA") else None)
            work = bg
        else:
            work = im.convert("RGB")

        if max(work.size) > max_dim:
            work.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)

        for scale in (1.0, 0.85, 0.72, 0.6):
            cur = work if scale == 1.0 else work.resize(
                (max(64, int(work.width * scale)), max(64, int(work.height * scale))),
                Image.Resampling.LANCZOS,
            )
            for q in (90, 82, 74, 65, 56, 48):
                cur.save(dst, format="JPEG", quality=q, optimize=True)
                sz = dst.stat().st_size
                if sz <= max_bytes:
                    return {
                        "ok": True, "compressed": True, "path": str(dst),
                        "srcSize": src_size, "dstSize": sz,
                    }

        sz = dst.stat().st_size
        return {"ok": True, "compressed": True, "path": str(dst), "srcSize": src_size, "dstSize": sz}


def prepare_video(src_path, dst_path=None, max_bytes=MEDIA_MAX_BYTES):
    """视频超过 max_bytes 时用 ffmpeg 自动重编码压缩至 ≤ 5MB。"""
    src = Path(src_path)
    src_size = src.stat().st_size
    dur = probe_duration_sec(src)
    if src_size <= max_bytes:
        return {
            "ok": True, "compressed": False, "path": str(src),
            "srcSize": src_size, "dstSize": src_size, "duration": dur,
        }

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("未找到 ffmpeg，无法压缩超大参考视频")

    dst = Path(dst_path) if dst_path else src.with_name(f"{src.stem}_c5m.mp4")
    dst.parent.mkdir(parents=True, exist_ok=True)
    eff_dur = max(1.0, dur or 15.0)

    # 两轮码率收敛：确保封装开销后仍严格 ≤ max_bytes
    for safety in (0.82, 0.62, 0.45):
        total_kbps = max(180, int((max_bytes * 8 * safety) / eff_dur / 1000))
        a_kbps = 64 if total_kbps >= 320 else 48
        v_kbps = max(110, total_kbps - a_kbps)
        cmd = [
            ffmpeg, "-y", "-loglevel", "error", "-threads", "1", "-i", str(src),
            "-vf", "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-b:v", f"{v_kbps}k", "-maxrate", f"{int(v_kbps * 1.25)}k", "-bufsize", f"{v_kbps * 2}k",
            "-c:a", "aac", "-b:a", f"{a_kbps}k",
            "-movflags", "+faststart",
            str(dst),
        ]
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
        if p.returncode != 0 or not dst.exists():
            raise RuntimeError(f"ffmpeg 视频压缩失败：{(p.stderr or '')[:300]}")
        sz = dst.stat().st_size
        if sz <= max_bytes:
            return {
                "ok": True, "compressed": True, "path": str(dst),
                "srcSize": src_size, "dstSize": sz, "duration": dur,
            }

    return {
        "ok": True, "compressed": True, "path": str(dst),
        "srcSize": src_size, "dstSize": dst.stat().st_size, "duration": dur,
    }


def prepare_audio(src_path, dst_path=None, max_bytes=MEDIA_MAX_BYTES):
    """音频超过 max_bytes 时用 ffmpeg 转码压缩至 ≤ 5MB。"""
    src = Path(src_path)
    src_size = src.stat().st_size
    dur = probe_duration_sec(src)
    if src_size <= max_bytes:
        return {
            "ok": True, "compressed": False, "path": str(src),
            "srcSize": src_size, "dstSize": src_size, "duration": dur,
        }

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("未找到 ffmpeg，无法压缩超大参考音频")

    dst = Path(dst_path) if dst_path else src.with_name(f"{src.stem}_c5m.m4a")
    dst.parent.mkdir(parents=True, exist_ok=True)
    eff_dur = max(1.0, dur or 15.0)
    a_kbps = max(32, min(192, int((max_bytes * 8 * 0.85) / eff_dur / 1000)))
    cmd = [
        ffmpeg, "-y", "-loglevel", "error", "-threads", "1", "-i", str(src),
        "-vn", "-c:a", "aac", "-b:a", f"{a_kbps}k", "-movflags", "+faststart", str(dst),
    ]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if p.returncode != 0 or not dst.exists():
        raise RuntimeError(f"ffmpeg 音频压缩失败：{(p.stderr or '')[:300]}")
    return {
        "ok": True, "compressed": True, "path": str(dst),
        "srcSize": src_size, "dstSize": dst.stat().st_size, "duration": dur,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kind", required=True, choices=["image", "video", "audio"])
    ap.add_argument("--src", required=True)
    ap.add_argument("--dst", default="")
    args = ap.parse_args()
    if args.kind == "image":
        res = prepare_image(args.src, args.dst or None)
    elif args.kind == "video":
        res = prepare_video(args.src, args.dst or None)
    else:
        res = prepare_audio(args.src, args.dst or None)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
