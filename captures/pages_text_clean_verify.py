#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""验证各页面介绍性文案已删除且页面无异常。"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cdp_lib  # noqa: E402

cdp_lib.PORT = 9338

GONE = [
    ("login", "豆包手机验证码 / 飞书验证码两种登录方式"),
    ("login", "接口参数依据抓包还原"),
    ("login", "实时展示会话初始化"),
    ("batch", "浏览器通道 + 飞书令牌续签"),
    ("batch", "接码链接与号码逐行粘贴"),
    ("records", "所有登录会话保留记录"),
    ("records", "按手机号 → 平台 → 账号 → 登录方式归类"),
    ("phones", "按手机号汇总豆包/飞书绑定情况"),
    ("phones", "来自登录记录与批量任务的实时聚合"),
    ("accounts", "错峰自动保活"),
    ("accounts", "服务端每 30 分钟巡检一次"),
    ("video-tasks", "从排队到交付的全阶段看板"),
    ("video-tasks", "阶段流转、进度与日志均由服务端记录"),
]

MUST_HAVE = {
    "video-tasks": ["任务列表", "已加载全部", "新建任务"],
    "login": ["获取验证码"],
    "batch": ["开始批量导入"],
    "records": ["登录会话归档"],
    "accounts": ["账号列表"],
    "phones": ["手机号列表"],
}

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok  {name}" + (f" | {detail}" if detail else ""))
    else:
        FAIL += 1
        print(f"  FAIL {name} | {detail}")


def main():
    for _ in range(40):
        try:
            page = cdp_lib.find_page()
            if page:
                break
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.5)
    else:
        raise SystemExit("页面未就绪")

    c = cdp_lib.CDP(page["webSocketDebuggerUrl"])
    c.call("Runtime.enable")
    c.call("Page.enable")
    c.call("Page.navigate", {"url": "about:blank"})

    for view in ["login", "batch", "video-tasks", "records", "accounts", "phones"]:
        # 应用不监听 hashchange，先离开再进目标 hash 触发整页加载
        c.call("Page.navigate", {"url": "about:blank"})
        c.call("Page.navigate", {"url": f"http://127.0.0.1:3001/#{view}"})
        # 轮询等待视图渲染出该页的功能入口，最多 8 秒
        expected = MUST_HAVE.get(view, [])
        text = ""
        for _ in range(20):
            time.sleep(0.4)
            c.eval("1")
            text = c.eval("document.body.innerText") or ""
            if all(s in text for s in expected):
                break
        print(f"  [{view}] text length = {len(text)}")
        for v, s in GONE:
            if v == view:
                check(f"[{view}] 已删除：{s[:18]}…", s not in text)
        for s in MUST_HAVE.get(view, []):
            check(f"[{view}] 功能入口保留：{s}", s in text)
        if view == "video-tasks":
            c.shot(str(Path(__file__).resolve().parent.parent / "captures" / "pages_text_clean_vt.png"))
        if view == "login":
            c.shot(str(Path(__file__).resolve().parent.parent / "captures" / "pages_text_clean_login.png"))

    errs = [e for e in c.events if e.get("method") == "Runtime.exceptionThrown"]
    warns = [
        e for e in c.events
        if e.get("method") == "Runtime.consoleAPICalled"
        and e["params"].get("type") in ("error", "warning")
    ]
    check("零 JS 异常", len(errs) == 0, str(errs[:1])[:160])
    check("零 console 错误/警告", len(warns) == 0, str(warns[:1])[:160])

    print(f"\n通过 {PASS} 项，失败 {FAIL} 项")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
