#!/usr/bin/env python3
"""
纯 HTTP 轻量日常闲聊养号 / 风控复检 CLI（不启动浏览器）：
复用 DoubaoChatClient 发送一句日常小问题，检测是否触发 710022004 / 710022002 风控。
输出单行 JSON 到 stdout：
  {"ok": true, "risk": false, "question": "...", "reply": "...", "error": ""}
"""
import argparse
import asyncio
import json
import os
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from browser_persona import resolve_web_fp, absorb_cookie_updates  # noqa: E402
from doubao_client import DoubaoChatClient  # noqa: E402
from nurture_questions import pick_question  # noqa: E402


def _extract_reply_preview(raw: str) -> str:
    """从 SSE / JSON 原始响应中尽量提取一点可读回复摘要。"""
    if not raw:
        return ""
    texts = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("data:"):
            line = line[5:].strip()
        if not line or line == "[DONE]":
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if isinstance(obj, dict):
            ev_data = obj.get("event_data")
            if isinstance(ev_data, str) and ev_data.startswith("{"):
                try:
                    ev_data = json.loads(ev_data)
                except Exception:
                    pass
            if isinstance(ev_data, dict):
                msg = ev_data.get("message") or {}
                if isinstance(msg, dict):
                    content = msg.get("content")
                    if isinstance(content, str) and content.startswith("{"):
                        try:
                            cobj = json.loads(content)
                            if isinstance(cobj, dict) and cobj.get("text"):
                                texts.append(str(cobj["text"]))
                        except Exception:
                            pass
                    elif isinstance(content, str) and content:
                        texts.append(content)
    joined = "".join(texts).strip()
    return joined[:120]


async def run(cookies_path: str, prompt: str, timeout: int) -> dict:
    # 养号与网页端/视频生成对齐同一种 Chrome Web 人格，并清理宿主机代理环境变量，严防 Clash 导致出口 IP 漂移
    os.environ.setdefault("DOUBAO_FP_MODE", "web")
    for _pk in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        os.environ.pop(_pk, None)
    with open(cookies_path, "r", encoding="utf-8") as f:
        raw_obj = json.load(f)
    cookies = raw_obj.get("cookies") if isinstance(raw_obj, dict) and isinstance(raw_obj.get("cookies"), dict) else raw_obj
    if not isinstance(cookies, dict) or not cookies.get("sessionid"):
        return {"ok": False, "risk": False, "question": prompt, "reply": "", "error": "缺少 sessionid"}

    # 保存一份原始快照用于比较是否有 Set-Cookie 刷新（msToken/ttwid/sid_guard）
    before_cookies = dict(cookies)
    client_kwargs = {
        "cookies": cookies,
        "ms_token": cookies.get("msToken", ""),
    }
    device_id = cookies.get("device_id", "")
    web_id = cookies.get("web_id", "")
    fp = resolve_web_fp(cookies, str(device_id or cookies.get("sessionid") or ""))
    if device_id:
        client_kwargs["device_id"] = str(device_id)
    if web_id:
        client_kwargs["web_id"] = str(web_id)
    if fp:
        client_kwargs["fp"] = fp

    try:
        async with DoubaoChatClient(**client_kwargs) as c:
            payload = c._build_ability_payload(prompt, 0, {}, "%s")
            raw = await c._post_ability(payload, timeout)
            if c.cookies != before_cookies:
                absorb_cookie_updates(c.cookies, before_cookies, cookie_file=cookies_path)
    except Exception as e:
        return {"ok": False, "risk": False, "question": prompt, "reply": "", "error": str(e)}

    raw_s = str(raw or "")
    if "710022004" in raw_s or "710022002" in raw_s:
        return {
            "ok": False,
            "risk": True,
            "question": prompt,
            "reply": "",
            "error": "命中风控验证（710022004/710022002）",
        }
    if not raw_s.strip():
        return {"ok": False, "risk": False, "question": prompt, "reply": "", "error": "上游返回空响应"}

    preview = _extract_reply_preview(raw_s)
    return {
        "ok": True,
        "risk": False,
        "question": prompt,
        "reply": preview or "已收到正常回复",
        "error": "",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cookies", required=True)
    ap.add_argument("--prompt", default="")
    ap.add_argument("--exclude", default="", help="JSON 数组或 || 分隔的近期已提问列表，避免重复")
    ap.add_argument("--timeout", type=int, default=30)
    args = ap.parse_args()

    exclude = []
    raw_ex = (args.exclude or "").strip()
    if raw_ex:
        if raw_ex.startswith("["):
            try:
                parsed = json.loads(raw_ex)
                if isinstance(parsed, list):
                    exclude = [str(x) for x in parsed if x]
            except Exception:
                exclude = [x for x in raw_ex.split("||") if x]
        else:
            exclude = [x for x in raw_ex.split("||") if x]

    question = (args.prompt or "").strip() or pick_question(exclude=exclude)
    res = asyncio.run(run(args.cookies, question, args.timeout))
    sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
