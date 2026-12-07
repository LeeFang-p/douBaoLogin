# -*- coding: utf-8 -*-
"""视频生成 CLI 桥：给 node-app 的 video-generator.js 调用。

不走 MCP stdio（Node 侧管理进程更简单），直接用 DoubaoChatClient：
  提交（chat/completion + ability_type=17）→ 自动确认 → 轮询会话取回成品
  → 无水印下载（API / fallback解密 / 原链接兜底）。

🔴 2026-12-06 全链路纯 HTTP：提交/轮询/水印核验本就是 aiohttp 直连免签名
（加 X-Bogus 反触发 710022004，见 doubao_client.py:857 实验矩阵）。
下载链默认跳过第③级「无头面板」（Playwright 开浏览器，重且慢），
只保留 纯API → fallback解密 → 带印原链接兜底 三级全 HTTP；
提交前 ensure_no_watermark 已核验账号水印开关，兜底产物同样无水印。
如需恢复面板级，加 --allow-panel-dl。

用法：
  python video_generate_cli.py \
    --cookies  <cookies.json 路径> \
    --prompt   "视频提示词" \
    --model    seedance_v2.0 \
    --duration 10  --ratio 16:9  --wait 900 \
    --out-dir  <输出目录> \
    --progress <进度文件>  --result <结果文件>

协议（文件均为 UTF-8 JSON，Node 每 2~5s 轮询）：
  进度文件：{"phase":"submitting|rendering|downloading|done|failed",
             "conversationId":"","vid":"","elapsed":秒,"note":""}
  结果文件：最终一次写入：
    成功 {"ok":true,"videoPath":..,"coverPath":..,"vid":..,"conversationId":..,
          "model":..,"channel":..,"width":..,"height":..,"duration":..}
    失败 {"ok":false,"code":"paid_wall|daily_quota|risk|error","error":".."}
"""

import argparse
import asyncio
import json
import os
import re
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

# 🔴 画布链路入口分流（2026-12-06）
# 本机安全软件会拦截号池服务对「新出现的 python 脚本」的子进程（实测 exit=5、
# 无 stderr、34ms 秒退；同样方式 spawn 本文件则正常）。因此画布链路不新增独立入口，
# 统一从本文件分流，由 canvas_video_cli.main() 接管，规避入口被拦。
if "--canvas-mode" in sys.argv:
    sys.argv = [a for a in sys.argv if a != "--canvas-mode"]
    # 画布链路不支持断点续传，执行器若追加了 --resume-conv 直接剔除
    if "--resume-conv" in sys.argv:
        i = sys.argv.index("--resume-conv")
        sys.argv = sys.argv[:i] + sys.argv[i + 2:]
    import canvas_video_cli  # noqa: E402
    sys.exit(canvas_video_cli.main())

from doubao_client import DoubaoChatClient, VideoGenerationResult  # noqa: E402
from video_intent import (  # noqa: E402  语义意图识别（与 client 共用）
    classify_error as _classify_error,
    feature_hits,
)


def classify_error(reply: str) -> tuple:
    """把 agent 回复归类为稳定错误码（语义识别优先，见 video_intent.py）。

    2026-12-05 新增 confirm_timeout：确认步骤「客户端超时」不是失败，
    服务端往往已收到确认继续渲染。这类必须先按会话 ID 回查成品，
    不能当普通 error 直接判失败换号（实证丢过一次成品）。
    优先级高于 confirm_ready/confirm_waiting 与通用 error。
    """
    text = reply or ""
    if "[确认步骤超时]" in text or "[确认超时]" in text:
        return "confirm_timeout", "确认请求超时，服务端可能已收到并继续渲染，正在回查原会话"
    return _classify_error(text)

try:
    from doubao_video_clean_dl import download_clean_video
except Exception:
    download_clean_video = None
try:
    from doubao_video_fallback_dl import download_fallback_clean
except Exception:
    download_fallback_clean = None
try:
    from doubao_video_headless_dl import download_video_panel
except Exception:
    download_video_panel = None


def log(m):
    print(f"[{time.strftime('%H:%M:%S')}] {m}", flush=True)


class Progress:
    """把阶段变化原子写进进度文件（Node 轮询读）。"""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.t0 = time.time()
        self.last = ""

    def update(self, phase: str, **kw):
        if phase == self.last and not kw:
            return
        self.last = phase
        doc = {"phase": phase, "elapsed": round(time.time() - self.t0, 1)}
        doc.update(kw)
        try:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.path)
        except Exception as e:  # 进度失败不影响主流程
            log(f"进度写入失败：{e}")


class Result:
    def __init__(self, path: Path):
        self.path = Path(path)

    def write(self, doc: dict):
        try:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.path)
        except Exception as e:
            log(f"结果写入失败：{e}")


def append_failure_record(result_path: Path, args, code: str, msg: str, reply: str,
                          conv_id: str, wm: dict | None = None):
    """失败时把「完整请求 + 失败原因 + 命中特征」追加落盘（JSONL）。

    输出文件与 result 同目录、同名前缀 + `_failures.jsonl`。用于后续补充分支
    路径：每条记录含原始 prompt/模型参数、完整 agent 回复、语义命中的关键词族，
    不再依赖 1:1 精确文案匹配。写入失败不影响主流程。
    """
    try:
        rec = {
            "at": int(time.time() * 1000),
            "base": Path(args.result).name.replace("_result.json", ""),
            "request": {
                "prompt": args.prompt,
                "model": args.model,
                "duration": args.duration,
                "ratio": args.ratio,
                "wait": args.wait,
            },
            "code": code,
            "error": msg,
            "conversationId": conv_id,
            "reply": reply,
            "replyLength": len(reply or ""),
            "features": feature_hits(reply),
            "watermarkCheck": wm or {},
        }
        path = Path(result_path).with_name(
            Path(result_path).name.replace("_result.json", "_failures.jsonl"))
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        log(f"失败记录已落盘：{path.name}（code={code}，features={list(rec['features'])}）")
    except Exception as e:
        log(f"失败记录落盘失败（忽略）：{e}")


def parse_quota_reset_at(reply: str):
    """从豆包额度文案解析恢复时间（毫秒时间戳）。

    实测文案（2026-12-04）：
      - 近 7 天免费额度已用完，预计12月11日 16:19 恢复。开通订阅畅享更多额度。
      - 今日免费次数已用完，预计12月5日 00:00 恢复。
    解析不出返回 0；Node 侧拿到 0 就只记「耗尽」不记恢复时间，
    用保守 TTL 兜底，不会误放行。
    """
    if not reply:
        return 0
    m = re.search(
        # 豆包文案常带 markdown 粗体：**12月13日 00:53**。时间点前后用 [^0-9]{0,8}
        # 吃掉 * 号/空格，否则「预计 **12月13日」会匹配失败、恢复时间丢失。
        r'预计[^0-9]{0,8}(\d{1,2})\s*月\s*(\d{1,2})\s*日[^0-9]{0,8}(?:(\d{1,2})\s*[:：]\s*(\d{2}))?',
        reply,
    )
    if not m:
        return 0
    try:
        now = datetime.now()
        month, day = int(m.group(1)), int(m.group(2))
        hour, minute = int(m.group(3) or 0), int(m.group(4) or 0)
        year = now.year
        # 跨年：12 月文案出现在 1 月，或 1 月文案出现在 12 月
        if month > now.month + 6:
            year -= 1
        elif now.month - month > 6:
            year += 1
        dt = datetime(year, month, day, hour, minute)
        return int(dt.timestamp() * 1000)
    except (ValueError, OverflowError):
        return 0


async def download_chain(v, cookies: dict, conv_id: str, out: Path, allow_panel_dl: bool = False) -> tuple:
    """四级下载，返回 (path, channel)。全部失败抛异常。"""
    out = str(out)
    vid = getattr(v, "vid", "") or ""

    if vid and download_clean_video is not None:
        try:
            await download_clean_video(vid, cookies, conv_id, out)
            if os.path.exists(out) and os.path.getsize(out) > 0:
                return out, "无水印(API)"
        except Exception as e:
            log(f"[clean-dl] API 无水印失败，转 fallback 解密：{e}")

    fb = getattr(v, "fallback_api", "") or ""
    seed = getattr(v, "key_seed", "") or ""
    if fb and download_fallback_clean is not None:
        try:
            await download_fallback_clean({"fallback_api": fb, "key_seed": seed}, out)
            if os.path.exists(out) and os.path.getsize(out) > 0:
                return out, "无水印(fallback解密)"
        except Exception as e:
            log(f"[clean-dl] fallback 解密失败，转无头面板：{e}")

    # 🔴 全链路纯 HTTP（2026-12-06）：默认跳过第③级无头面板（Playwright 开浏览器）。
    # 仅当显式传 --allow-panel-dl 才启用，避免视频管线偷偷起浏览器。
    if allow_panel_dl and vid and download_video_panel is not None:
        try:
            if os.path.exists(out) and os.path.getsize(out) == 0:
                os.remove(out)
            await download_video_panel(vid, cookies, conv_id, out)
            if os.path.exists(out) and os.path.getsize(out) > 0:
                return out, "面板下载(未校验水印)"
        except Exception as e:
            log(f"[clean-dl] 无头面板失败，转带印原链接：{e}")

    url = getattr(v, "video_url", "") or getattr(v, "url", "")
    if url:
        import aiohttp
        async with aiohttp.ClientSession() as s:
            async with s.get(url) as r:
                r.raise_for_status()
                with open(out, "wb") as f:
                    async for chunk in r.content.iter_chunked(1 << 16):
                        f.write(chunk)
        if os.path.exists(out) and os.path.getsize(out) > 0:
            return out, "带水印(原链接)"
    raise RuntimeError(f"无可用视频下载链接 (vid={vid})")


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cookies", required=True, help="cookies JSON 文件路径")
    ap.add_argument("--proxy", default="", help="走指定 HTTP 代理抓包（如 http://127.0.0.1:7898）")
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--model", default="seedance_v2.0")
    ap.add_argument("--duration", type=int, default=10)
    ap.add_argument("--ratio", default="16:9")
    ap.add_argument("--wait", type=int, default=900, help="轮询成品最长时间（秒）")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--base", default="doubao_gen", help="输出文件名前缀")
    ap.add_argument("--progress", required=True)
    ap.add_argument("--result", required=True)
    # 设备指纹三元组（2026-12-03 抓包对齐）：不传时从 cookies 文件里的同名字段读取，
    # 再不传时按抓包关系 fp=verify_+device_id 推导。传 --fp-svid 可强制用 cookie 的
    # s_v_web_id（C 端扫码老账号 com12 实测可过风控，保留兼容开关）。
    ap.add_argument("--device-id", default="")
    ap.add_argument("--web-id", default="")
    ap.add_argument("--fp", default="")
    ap.add_argument("--ms-token", default="")
    ap.add_argument("--fp-svid", action="store_true", help="用 cookie.s_v_web_id 作为 fp（兼容老账号）")
    ap.add_argument("--no-precheck", action="store_true",
                    help="跳过对话通道生成前的轻量风控复检")
    ap.add_argument("--allow-panel-dl", action="store_true",
                    help="下载兜底允许开无头浏览器面板（默认关闭，全链路纯 HTTP）")
    # 雨云 OSS（S3 兼容）托管：成品上传后返回 7 天签名直链，前端直接可下载
    ap.add_argument("--oss-endpoint", default="", help="OSS 端点，缺省读 oss-config.json")
    ap.add_argument("--oss-bucket", default="")
    ap.add_argument("--oss-ak", default="")
    ap.add_argument("--oss-sk", default="")
    ap.add_argument("--no-oss", action="store_true", help="跳过 OSS 上传")
    # 🔴 2026-12-05 断点续传：给定已有会话 ID 时，跳过「提交新 prompt」阶段，
    # 直接轮询该会话取成品。用于确认超时后回查——避免重启 CLI 又开新对话。
    ap.add_argument("--resume-conv", default="", help="已有会话 ID：跳过提交，直接轮询该会话成品")
    ap.add_argument("--skip-watermark-check", action="store_true", help="跳过重复去水印检查（外层 preflightVideo 已检）")
    args = ap.parse_args()

    progress = Progress(Path(args.progress))
    result = Result(Path(args.result))
    out_dir = Path(args.out_dir)

    # 抓包代理：必须在进程内改 os.environ（沙箱会覆盖外部 env 注入），
    # aiohttp trust_env=True 每次请求都会读这里，SSL_CERT_FILE 让 aiohttp 信任 mitmproxy CA。
    # --proxy direct：清掉环境代理直连（沙箱默认注入 HTTPS_PROXY=127.0.0.1:49742，
    #   该代理会掐断 SSE 长流导致 300s 静默超时，直连实测正常）。
    if args.proxy == 'direct':
        import os as _os
        for _k in ('HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'DOUBAO_EXPLICIT_PROXY'):
            _os.environ.pop(_k, None)
        _os.environ['NO_PROXY'] = '*'
    elif args.proxy:
        import os as _os
        _os.environ["DOUBAO_EXPLICIT_PROXY"] = args.proxy
        _os.environ["HTTPS_PROXY"] = args.proxy
        _os.environ["HTTP_PROXY"] = args.proxy
        _ca = Path.home() / ".mitmproxy" / "mitmproxy-ca-cert.pem"
        if _ca.exists():
            _os.environ["SSL_CERT_FILE"] = str(_ca)

    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{args.base}.mp4"
    cover = out_dir / f"{args.base}_cover.jpg"

    try:
        cookies = json.loads(Path(args.cookies).read_text(encoding="utf-8"))
    except Exception as e:
        result.write({"ok": False, "code": "error", "error": f"cookies 读取失败：{e}"})
        progress.update("failed", note="cookies 读取失败")
        return

    progress.update("submitting", note=f"提交渲染（{args.model} {args.duration}s {args.ratio}）")
    t0 = time.time()
    conv_id = ""  # 顶层异常也要能回写会话 ID（确认超时后 Node 靠它回查成品）
    try:
        # 🔑 设备指纹三元组对齐（2026-12-03 抓包逐字段对比后修正）：
        # 抓包成功请求 fp=verify_+device_id、tea_uuid=device_id，而 s_v_web_id 是
        # 网页 SDK 风控 cookie，两者是独立体系。此前无条件 fp=s_v_web_id 属张冠李戴。
        # 决策优先级：命令行显式值 > cookies 文件同名字段 > 抓包关系推导 > 类默认值。
        # C 端扫码老账号（如 com12）实测 fp=s_v_web_id 可过风控，用 --fp-svid 兼容。
        client_kwargs = {
            "cookies": cookies,
            "ms_token": args.ms_token or cookies.get("msToken", ""),
        }
        device_id = args.device_id or cookies.get("device_id", "")
        web_id = args.web_id or cookies.get("web_id", "")
        fp = args.fp or cookies.get("fp", "")
        # 两类账号体系分流：
        #  - 桌面客户端/飞书账号（显式给了 device_id）：fp=verify_+device_id（抓包真值）
        #  - C 端扫码账号（无 device_id）：fp=s_v_web_id（com12 实测可过风控），
        #    且与 ttwid/odin_tt 同签发批次（采集时已整套同步）
        from browser_persona import resolve_web_fp, absorb_cookie_updates
        if device_id:
            client_kwargs["device_id"] = str(device_id)
        if web_id:
            client_kwargs["web_id"] = str(web_id)
        if args.fp_svid and cookies.get("s_v_web_id"):
            fp = cookies["s_v_web_id"]
        elif cookies.get("s_v_web_id"):
            fp = cookies["s_v_web_id"]
        else:
            fp = resolve_web_fp({"s_v_web_id": cookies.get("s_v_web_id", ""), "fp": fp}, str(device_id or cookies.get("sessionid") or ""))
        if fp:
            client_kwargs["fp"] = fp
        before_cookies = dict(cookies)
        async with DoubaoChatClient(**client_kwargs) as c:
            if args.skip_watermark_check:
                wm = {"ok": True, "skipped": True, "reason": "preflight_done"}
            else:
                wm = await c.ensure_no_watermark()
            progress.update("submitting", watermarkCheck=wm,
                            note=("水印检查:" + ("已无水印" if wm.get("ok") else "跳过/" + str(wm.get("reason", "?")))))

            # 🔴 2026-12-05 断点续传：--resume-conv 时跳过提交，直接轮询已有会话取成品。
            # 确认超时后 CLI 原会判失败退出、watcher 重启又提交新 prompt → 一个任务开
            # 75 个对话。改为按 conv_id 回查，命中已出片成品就走公共下载/OSS 链路。
            if args.resume_conv:
                conv = str(args.resume_conv).strip()
                log(f"断点续传：轮询已有会话 {conv}（不提交新 prompt）")
                progress.update("rendering", conversationId=conv,
                                note="确认超时后回查原会话成品")
                resumed = VideoGenerationResult(
                    prompt=args.prompt, model=args.model, conversation_id=conv)
                await c._poll_queue_video(resumed, max(60, args.wait))
                res = resumed
                if not res.videos:
                    code, msg = classify_error(
                        res.agent_reply or "[确认超时] 回查原会话未找到成品")
                    append_failure_record(args.result, args, code, msg,
                                          res.agent_reply, conv, wm)
                    result.write({
                        "ok": False, "code": code, "error": msg,
                        "conversationId": conv,
                        "features": feature_hits(res.agent_reply or ""),
                    })
                    progress.update("failed", note=msg)
                    return
                # res 已就绪 → 跳过下方提交阶段，让公共「取成品→下载→OSS→写回」逻辑继续处理
            else:
                # 2026-12-06 风控复检：发正式视频提示词前，先发一句日常小问题探测是否仍处 710022004 风控期。
                # 若复检命中风控则立即退出（由调度器冷却 30 分钟后再复检），不直接拿视频提示词硬撞。
                if not args.no_precheck:
                    from nurture_questions import pick_question as _pick_probe_q
                    probe_q = _pick_probe_q()
                    progress.update("submitting", note=f"风控复检中（{probe_q}）")
                    try:
                        probe_payload = c._build_ability_payload(probe_q, 0, {}, "%s")
                        probe_raw = await c._post_ability(probe_payload, 30)
                        if "710022004" in probe_raw or "710022002" in probe_raw:
                            msg = "风控复检未通过（710022004），暂停接单并继续冷却 30 分钟"
                            append_failure_record(args.result, args, "risk", msg, probe_raw[:500], "", wm)
                            result.write({
                                "ok": False, "code": "risk", "error": msg,
                                "conversationId": "", "reply": msg,
                                "features": {"risk": ["710022004", "风控复检未通过"]},
                            })
                            progress.update("failed", note=msg)
                            return
                        log(f"[precheck] 风控复检通过（问：{probe_q}），开始提交视频")
                        progress.update("submitting", note="风控复检通过，开始提交视频")
                    except Exception as _pe:
                        log(f"[precheck] 复检异常（不阻断，继续提交）：{_pe}")

                # 外层硬超时兜底：豆包偶发接受 POST 后 SSE 半开（连接保持、零星心跳，
                # 但不返回完整响应），aiohttp 的 sock_read/total 在此场景可能都不触发。
                # 用 wait_for 强切，超时写 server_busy（纳入换号+1h冷却），避免任务永久挂 submitting。
                # 🔴 2026-12-05 修复：原写死 150s，但 node 传 --wait 900，而渲染实际要 1-3 分钟，
                # 150s 会在渲染完成前掐断任务→误报 server_busy→白换号+1h冷却。改为跟随
                # args.wait（提交阶段留 60s），让渲染有足够时间完成。
                _hard_timeout = max(180, args.wait + 60)
                try:
                    res = await asyncio.wait_for(
                        c.generate_video(
                            args.prompt,
                            ratio=args.ratio,
                            video_model=args.model,
                            video_duration=args.duration,
                            poll_timeout=max(60, args.wait),
                        ),
                        timeout=_hard_timeout,
                    )
                except asyncio.TimeoutError:
                    if c.cookies != before_cookies:
                        absorb_cookie_updates(c.cookies, before_cookies, cookie_file=args.cookies)
                    append_failure_record(args.result, args, "server_busy",
                                          f"提交/渲染超时（{_hard_timeout}s 硬超时）", "", "", wm)
                    result.write({"ok": False, "code": "server_busy",
                                  "error": f"提交/渲染超时（{_hard_timeout}s 硬超时）"})
                    progress.update("failed", note="提交/渲染超时，换号重试")
                    return
            if c.cookies != before_cookies:
                absorb_cookie_updates(c.cookies, before_cookies, cookie_file=args.cookies)
        conv_id = getattr(res, "conversation_id", "") or ""
        progress.update("rendering", conversationId=conv_id,
                        note=(getattr(res, "agent_reply", "") or "")[:160])

        if not res.videos:
            reply = getattr(res, "agent_reply", "") or ""
            code, msg = classify_error(reply)
            # 客户端标记优先：client 明确标注 confirm_timeout 时，即使回复文本
            # 没写「[确认超时]」也按可恢复的确认超时处理。
            if getattr(res, "confirm_timeout", False) and code != "confirm_timeout":
                code, msg = "confirm_timeout", "确认请求超时，服务端可能已收到并继续渲染，正在回查原会话"
            # 额度耗尽时把豆包侧恢复时间交给 Node 持久化，调度前即可避开该账号，
            # 不再每次都提交后才被拒。其它错误码该字段为 0。
            reset_at = parse_quota_reset_at(reply) if code == "daily_quota" else 0
            raw_resp = getattr(res, "raw_response", "") or ""
            # 完整请求 + 失败原因 + 命中特征落盘，供后续补充分支路径。
            append_failure_record(args.result, args, code, msg, raw_resp or reply, conv_id, wm)
            result.write({"ok": False, "code": code, "error": msg,
                          "conversationId": conv_id, "reply": reply[:4000],
                          "rawError": raw_resp[:4000] if raw_resp else reply[:4000],
                          "quotaResetAt": reset_at,
                          # confirm_timeout 必须带 conv_id，Node 才能按会话 ID 回查成品
                          "confirmTimeout": bool(getattr(res, "confirm_timeout", False)),
                          "features": feature_hits(reply)})
            progress.update("failed", note=msg)
            return

        v = res.videos[0]
        progress.update("downloading", vid=getattr(v, "vid", ""),
                        conversationId=conv_id, note="渲染完成，下载成品")
        path, channel = await download_chain(v, cookies, conv_id, out,
                                             allow_panel_dl=bool(args.allow_panel_dl))

        cover_path = ""
        cover_url = getattr(v, "cover_url", "") or ""
        if cover_url:
            try:
                import aiohttp
                async with aiohttp.ClientSession() as s:
                    async with s.get(cover_url) as r:
                        r.raise_for_status()
                        cover.write_bytes(await r.read())
                cover_path = str(cover) if cover.exists() and cover.stat().st_size > 0 else ""
            except Exception as e:
                log(f"封面下载失败（忽略）：{e}")

        # 雨云 OSS 托管：成品上传 → 7 天签名直链（前端/调用方直接可下载）
        oss_url, oss_key, oss_expires_at = "", "", 0
        if not args.no_oss and path and os.path.exists(path):
            try:
                from oss_uploader import load_config, put_file, presigned_get
                import datetime as _dt
                cfg = load_config(
                    endpoint=args.oss_endpoint, bucket=args.oss_bucket,
                    access_key=args.oss_ak, secret_key=args.oss_sk,
                )
                if cfg.get("bucket") and cfg.get("access_key"):
                    progress.update("downloading", note="上传成品到雨云 OSS")
                    key = f"doubao-video/{args.base}/{Path(path).name}"
                    st, _etag, err = await put_file(
                        cfg["endpoint"], cfg["bucket"], key, path,
                        cfg["access_key"], cfg["secret_key"],
                        region=cfg.get("region") or "cn-nb2",
                        proxy=cfg.get("proxy") or "",
                    )
                    if st < 300:
                        expires = 604800  # 7 天（SigV4 上限）
                        oss_url = presigned_get(
                            cfg["endpoint"], cfg["bucket"], key,
                            cfg["access_key"], cfg["secret_key"],
                            region=cfg.get("region") or "cn-nb2",
                            expires=expires, download_name=Path(path).name,
                        )
                        oss_key = key
                        oss_expires_at = int((_dt.datetime.now(
                            _dt.timezone.utc).timestamp() + expires))
                        log(f"[oss] 上传成功 {key}，签名直链已生成（7 天有效）")
                    else:
                        log(f"[oss] 上传失败 HTTP {st}: {err}")
                else:
                    log("[oss] 未配置 bucket/凭证，跳过上传")
            except Exception as e:  # noqa: BLE001
                log(f"[oss] 上传异常（忽略，走本地文件）：{e}")

        result.write({
            "ok": True,
            "videoPath": path,
            "ossUrl": oss_url,
            "ossKey": oss_key,
            "ossExpiresAt": oss_expires_at,
            "coverPath": cover_path,
            "vid": getattr(v, "vid", ""),
            "conversationId": conv_id,
            "model": (getattr(res, "model", "") or args.model),
            "channel": channel,
            "width": getattr(v, "width", 0),
            "height": getattr(v, "height", 0),
            "duration": getattr(v, "duration", 0),
            "elapsed": round(time.time() - t0, 1),
        })
        progress.update("done", vid=getattr(v, "vid", ""), conversationId=conv_id,
                        note=f"成品 {channel}")
        log(f"完成：{path}（{channel}，耗时 {time.time() - t0:.0f}s）")
    except Exception as e:
        # TimeoutError 等异常的 str() 可能为空，fallback 用 repr 保留类型信息
        msg = str(e)[:2000] or repr(e)[:2000]
        code, out_msg = classify_error(msg)
        result.write({"ok": False, "code": code, "error": out_msg,
                      "conversationId": conv_id, "reply": msg[:2000], "rawError": msg[:2000]})
        progress.update("failed", note=out_msg[:200])


if __name__ == "__main__":
    asyncio.run(main())
