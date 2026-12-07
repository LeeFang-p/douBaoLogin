# -*- coding: utf-8 -*-
"""语义意图识别测试：确认卡 + 错误分类（覆盖 2026-12-04 网页实测话术变体）。

用法：
  python test-video-intent.py
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from video_intent import (  # noqa: E402
    CONFIRM_FIXED_REPLY,
    COOLDOWN_CODES,
    COOLDOWN_MS,
    classify_error,
    extract_confirm_reply,
    feature_hits,
    is_confirm_required,
    is_quota_exhausted,
    is_server_busy,
)

passed = 0
failed = 0


def check(label, got, expect):
    global passed, failed
    if got == expect:
        passed += 1
        print(f"  PASS {label}: {got}")
    else:
        failed += 1
        print(f"  FAIL {label}: got={got!r} expect={expect!r}")


# ---------------------------------------------------------------- 确认卡识别
print("== 确认卡识别（is_confirm_required）==")
confirm_cases = [
    # 2026-12-04 网页实测截图原文
    ("方案已经准备好，但刚才的生成确认等待超时、尚未收到你的明确同意，所以本次暂不生成，没有消耗额度。你回来后回复「确认生成」，我就按这个方案开始制作。", True),
    ("本次预计消耗 1270 免费额度。未提供回答。方案和参数已经备好，目前还没有收到你的生成确认，本次暂不开始生成。你回来后回复「确认生成」即可。", True),
    ("你暂时没有确认，本次视频暂不生成。方案已保留：seedance 2.0 fast、15 秒、16:9 横屏。需要继续时回复「确认生成」即可。", True),
    ("生成确认尚未收到你的选择，本次暂不开始生成。方案已就绪：seedance 2.0 fast、15 秒。你回复确认后，我就按这个方案制作。", True),
    # 经典卡面
    ("请先确认以下参数：视频生成参数确认，确认后我再开始生成视频。", True),
    ("视频生成参数确认：模型 seedance 2.0 fast，时长 15 秒。1.按照生成 2.暂不生成", True),
    ("方案已就绪，预计消耗 2856 免费额度，回复「确认生成」即可开始制作。", True),
    ("已按确认参数提交：模型 seedance_2.0_fast、时长 15 秒、比例 16:9。", True),
    # 负向：失败文案不能误判成确认卡
    ("视频生成未成功。交付状态：失败（服务限流堵塞）。当前属于平台侧限流阻塞，建议稍后由用户再次确认生成。", False),
    ("本次视频生成未能完成：文生视频服务连续返回「服务访问频繁，视频无法生成」。待服务恢复后可按原方案重新发起生成。", False),
    ("你好！刚才那条视频因为生成服务持续繁忙，两次重试都没成功。需要我稍后再帮你重试，还是先换个模型试试？", False),
    ("近 7 天免费额度已用完，预计12月11日 16:19 恢复。开通订阅畅享更多额度。", False),
    ("你好，有什么我能帮你的吗？", False),
    ("", False),
]
for i, (text, expect) in enumerate(confirm_cases, 1):
    check(f"confirm#{i}", is_confirm_required(text), expect)

# ---------------------------------------------------------------- 确认词提取
print("\n== 确认词提取（extract_confirm_reply）==")
reply_cases = [
    # 用户口述场景：这里直接回复确认生成即可 → 确认生成
    ("这里直接回复确认生成即可", "确认生成"),
    ("方案已就绪，你直接回复确认生成即可开始制作", "确认生成"),
    ("你回来后回复「确认生成」即可，我就按这个方案开始制作", "确认生成"),
    ("需要继续时回复「确认生成」即可，我再按此方案制作", "确认生成"),
    ("你回复确认后，我就按这个方案制作", "确认生成"),
    ("回复「确认生成」", "确认生成"),
    ("回复确认生成即可", "确认生成"),
    # 2026-12-05 起一律固定「确认生成」，不再解析选项原文
    ("1.按照生成\n2.暂不生成\n3.自定义描述", "确认生成"),
    ("1、确认生成\n2、暂不生成", "确认生成"),
    ("如果你要调整可以说，或者自定义描述你的要求", "确认生成"),
    # 兜底
    ("方案已就绪，预计消耗 1270 免费额度。", "确认生成"),
    # 第 2 轮强制确认生成
    ("1.按照生成", "确认生成"),
]
for i, (text, expect) in enumerate(reply_cases, 1):
    round_no = 2 if i == len(reply_cases) else 1
    check(f"reply#{i}(round={round_no})", extract_confirm_reply(text, round_no), expect)

# ---------------------------------------------------------------- 额度耗尽
print("\n== 额度耗尽（is_quota_exhausted）==")
quota_cases = [
    ("本次预计消耗 1270 免费额度，回复确认生成即可开始制作", False),  # 关键：确认卡不能误判
    ("方案已就绪，预计消耗 2856 免费额度。", False),
    ("近 7 天免费额度已用完，预计12月11日 16:19 恢复。", True),
    ("今日免费次数已用完，预计12月5日 00:00 恢复。", True),
    ("账号额度已用完，任务未进入渲染", True),
    ("免费额度用完啦", True),
    ("视频生成参数确认，预计消耗 500 免费额度", False),
]
for i, (text, expect) in enumerate(quota_cases, 1):
    check(f"quota#{i}", is_quota_exhausted(text), expect)

# ---------------------------------------------------------------- 换号语义
print("\n== 换号调度（is_server_busy）==")
busy_cases = [
    ("视频生成未成功。交付状态：失败（服务限流堵塞）。当前属于平台侧限流阻塞，建议稍后由用户再次确认生成。", True),
    ("本次视频生成未能完成：文生视频服务连续返回「服务访问频繁，视频无法生成」。当前属于服务侧访问受限的阻塞状态，待服务恢复后可按原方案重新发起生成。", True),
    ("你好！刚才那条「两只熊抢蜂蜜」的视频因为生成服务持续繁忙，两次重试都没成功。需要我稍后再帮你重试，还是先换个模型试试？", True),
    ("服务访问频繁，视频无法生成", True),
    ("生成失败", True),
    ("系统繁忙，请稍后重新提交", True),
    ("视频已开始制作，大约需要 3 分钟", False),
    ("这里直接回复确认生成即可", False),
]
for i, (text, expect) in enumerate(busy_cases, 1):
    check(f"busy#{i}", is_server_busy(text), expect)

# ---------------------------------------------------------------- 错误分类
print("\n== 错误分类（classify_error）==")
classify_cases = [
    ("近 7 天免费额度已用完，预计12月11日 16:19 恢复。", "daily_quota"),
    ("服务访问频繁，视频无法生成", "server_busy"),
    ("本次视频生成未能完成，待服务恢复后按原方案重新发起", "server_busy"),
    ("风控拦截 710022004", "risk"),
    ("不可用于创作，请升级正式订阅", "paid_wall"),
    ("任务已受理，正在生成中", "still_rendering"),
    ("方案已就绪，预计消耗 1270 免费额度，回复确认生成即可", "error"),  # 确认卡不是错误
    ("", "error"),
]
for i, (text, expect) in enumerate(classify_cases, 1):
    code, _msg = classify_error(text)
    check(f"classify#{i}", code, expect)

# ---------------------------------------------------------------- 2026-12-05 截图 5 类话术 + 新功能
print("\n== 截图话术：限流/换号（server_busy）==")
screenshot_busy = [
    # 截图1：抱歉视频本次未能生成，连续多次调用均返回服务访问频繁，临时限流/拥塞
    "抱歉，视频本次未能生成。已连续多次调用生成接口，后端均返回「服务访问频繁，视频无法生成」，属于服务端临时限流/拥塞，而非参数问题。已就绪的生成方案如下，服务恢复后可直接重跑。",
    # 截图2：服务访问频繁，未产出可用视频，未伪造占位产物，稍后可再次发起
    "视频生成未能成功：当前服务访问频繁，本次生成未产出可用视频（无返回的视频链接或任务标识）。未伪造占位产物，也未自行重试或重新生成；稍后可再次发起生成。",
    # 截图3：两次调用均被拒绝，未返回任何视频资源，无可交付的产物
    "视频生成未能成功：视频生成服务当前访问频繁，两次调用均被拒绝，未返回任何视频资源，因此无可交付的产物（未生成空卡片、未附链接）。",
]
for i, text in enumerate(screenshot_busy, 1):
    check(f"shot-busy#{i}", is_server_busy(text), True)
    check(f"shot-busy-classify#{i}", classify_error(text)[0], "server_busy")

print("\n== 截图话术：确认卡（固定回复「确认生成」）==")
screenshot_confirm = [
    # 截图4：方案已备好，回复「确认生成」我就按此方案开始制作
    "本次预计消耗较多免费额度。视频生成尚未开始，刚才的生成确认超时未收到你的选择，按规则我没有擅自生成。方案已备好，参数如下：模型 seedance 2.0 fast，时长 15 秒。你回来后回复「确认生成」，我就按此方案开始制作。",
    # 截图5：视频生成参数确认，等待你的确认后再开始生成，回复确认即可
    "视频生成参数确认：模型 seedance 2.0 fast，时长 15 秒，比例 16:9。方案与生成参数已准备完毕，等待你的确认后再开始生成。目前状态：未提交生成，不产生额度消耗。你回到对话后，回复确认即可按以下方案制作。",
]
for i, text in enumerate(screenshot_confirm, 1):
    check(f"shot-confirm#{i}", is_confirm_required(text), True)
    check(f"shot-confirm-reply#{i}", extract_confirm_reply(text), "确认生成")
    # 确认卡不能被误判成额度耗尽（「预计消耗」不是耗尽）
    check(f"shot-confirm-notquota#{i}", is_quota_exhausted(text), False)

print("\n== 固定文案 & 冷却常量 ==")
check("fixed-reply-concat", CONFIRM_FIXED_REPLY, "确认生成")
check("extract-round1", extract_confirm_reply("方案已就绪，1.按照生成"), "确认生成")
check("extract-round2", extract_confirm_reply("任意文案", round_no=2), "确认生成")
check("cooldown-codes", set(COOLDOWN_CODES) >= {"server_busy", "risk"}, True)
check("cooldown-1h", COOLDOWN_MS, 3600000)

print("\n== 失败特征命中（feature_hits）==")
fh = feature_hits("服务访问频繁，视频无法生成，两次调用均被拒绝，无可交付的产物")
check("feature-server-busy", "server_busy" in fh, True)
check("feature-has-matched-words", len(fh.get("server_busy", [])) >= 3, True)
fh2 = feature_hits("方案已就绪，预计消耗 1270 免费额度，回复确认生成即可")
check("feature-confirm", "confirm_ready" in fh2, True)
check("feature-not-busy", "server_busy" not in fh2, True)

print("\n== 无执行入口/没办法渲染 拒答识别 ==")
from video_intent import is_ask_why_not, is_prompt_only_reply, FOLLOWUP_PROMPT_ONLY
no_entry_reply = "我这边**没有可以直接运行 Seedance 2.0 fast 生成视频的执行入口**，没办法直接帮你渲染出这条15秒视频。 ✅ 保留你原版提示词原样，可直接粘贴使用："
check("no-entry-ask-why-not", is_ask_why_not(no_entry_reply), True)
check("no-entry-prompt-only", is_prompt_only_reply(no_entry_reply), True)
check("no-entry-classify", classify_error(no_entry_reply)[0], "server_busy")
check("followup-text-nonempty", bool(FOLLOWUP_PROMPT_ONLY), True)

print(f"\n总计: {passed} PASS / {failed} FAIL")
sys.exit(1 if failed else 0)
