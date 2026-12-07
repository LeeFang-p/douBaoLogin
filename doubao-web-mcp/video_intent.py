# -*- coding: utf-8 -*-
"""视频生成回复的语义意图识别（确认卡 + 失败调度）。

设计原则
--------
不依赖单条精确文案匹配，而是按「意图族」判定：每个意图定义一组语义等价的
触发词/句式（含常见变体、措辞差异、边界说法），命中任一即归入该意图。
判定顺序有优先级，避免互相误伤：

    风控 > 付费墙 > 额度耗尽 > 服务端繁忙/限流(换号) > 仍在渲染 > 未知错误

确认卡识别独立于此顺序，且带负向信号（失败文案里也含「确认生成」，
必须先被失败信号否决，否则会把失败的会话当成确认卡反复推确认）。

被以下两处共用，保证 CLI 与 client 判定不漂移：
  - doubao_client.py  _is_video_confirm_card / _confirm_card_reply
  - video_generate_cli.py  classify_error
"""

import re

# ---------------------------------------------------------------- 确认卡意图

# 确认卡的「等待确认」语义：方案已就绪 / 尚未收到确认 / 暂不生成 / 回复确认
CONFIRM_PLAN_READY = (
    "视频生成参数确认", "请确认以下参数", "确认后我再开始生成", "确认后我再开始",
    "方案已就绪", "方案已备好", "方案已准备好", "方案已经准备好", "方案已保留",
    "方案已确定", "参数已就绪", "已按确认参数",
)
CONFIRM_WAITING = (
    "确认", "同意", "选择", "回复", "答复",
)
CONFIRM_NOT_GENERATED = (
    "暂不生成", "暂不开始生成", "暂不开始", "本次暂不生成", "本次视频暂不生成",
    "没有消耗额度", "未消耗额度", "没有生成", "未开始生成", "尚未生成",
    "本次暂不", "先不生成",
)
# 确认卡的负向信号：失败/限流文案里常也含「确认生成」「重新发起」，
# 命中这些就绝不判为确认卡。
CONFIRM_NEGATIVE = (
    "服务访问频繁", "视频无法生成", "无法生成", "服务限流", "限流堵塞", "限流阻塞",
    "访问受限", "阻塞状态", "持续繁忙", "服务繁忙", "重试都没成功", "重试均未成功",
    "两次重试", "三次请求", "未能完成", "生成失败", "视频生成未成功",
    "生成确认等待超时且未收到", "平台侧限流",
)

_RE_REPLY_CONFIRM = re.compile(
    r"回复\s*(?:[「『\u201c\"']?\s*(确认生成|确认|按照生成|生成)\s*[」』\u201d\"']?)"
    r"|(?:直接|这里|只需|请)?回复\s*(确认生成|按照生成|确认|生成)"
)
_RE_CONFIRM_OPT = re.compile(r"^\s*[1１][\.、．)）:：]\s*([^\n]{1,30})\s*$", re.M)
_RE_QUOTED_TOKEN = re.compile(
    r"回复[「『\u201c\"']([^」』\u201d\"']{1,20})[」』\u201d\"']\s*(?:即可|就行|吧)?"
)
_NEGATIVE_OPTIONS = ("暂不", "取消", "不生成", "拒绝", "放弃", "换个", "修改")


def is_confirm_required(text: str) -> bool:
    """agent 回复是否在等待用户确认生成（语义意图，非精确串匹配）。

    覆盖的常见变体（2026-12-04 网页实测）：
      - 视频生成参数确认 / 请先确认以下参数 / 确认后我再开始生成视频
      - 方案已就绪 / 方案已备好 / 方案已保留 / 方案已经准备好
      - 尚未收到你的明确同意 / 还没有收到你的生成确认 / 尚未收到你的选择
      - 你暂时没有确认，本次视频暂不生成 / 本次暂不开始生成
      - 回复「确认生成」即可 / 你回复确认后，我就按这个方案制作
      - 预计消耗 X 免费额度（与方案/确认共现时是确认卡，不是额度耗尽）
    """
    if not text:
        return False
    if any(k in text for k in CONFIRM_NEGATIVE):
        return False
    # 经典参数确认卡
    if "视频生成参数确认" in text or "请确认以下参数" in text:
        return True
    # 方案已就绪 + (等待确认 | 尚未生成)
    plan_ready = any(k in text for k in CONFIRM_PLAN_READY)
    waiting = any(k in text for k in CONFIRM_WAITING)
    not_generated = any(k in text for k in CONFIRM_NOT_GENERATED)
    if plan_ready and (waiting or not_generated):
        return True
    # 尚未/没有收到 + 确认/同意/选择
    if any(k in text for k in ("尚未收到", "还没有收到", "未收到", "没有收到", "未提供")) \
            and any(k in text for k in ("确认", "同意", "选择", "答复")):
        return True
    # 暂不生成 + 回复/确认
    if not_generated and any(k in text for k in ("回复", "确认", "继续")):
        return True
    # 回复…即可 / 回复确认后
    if re.search(r"回复.{0,16}(确认|生成).{0,8}(即可|就行|吧|后)", text):
        return True
    return False


# 确认卡一律回复的固定文案（2026-12-05 用户明确要求）。
# 不再解析「按照生成 / 确认 / 1.选项原文」等不同措辞——只要识别出是
# 「等待确认生成」意图，就统一输出这四个字，避免各变体回复不一致。
CONFIRM_FIXED_REPLY = "确认生成"


def extract_confirm_reply(text: str, round_no: int = 1) -> str:
    """返回固定确认文案「确认生成」（语义识别由 is_confirm_required 负责）。

    历史背景：曾按选项原文/引号词做精细提取，但不同话术（「按照生成」/
    「确认」/「1.选项」）导致回复不一致，且自由文本会被豆包归入「自定义
    描述」分支不真正开渲染。2026-12-05 用户明确要求：识别到需确认即固定
    输出「确认生成」。保留参数签名兼容既有调用点。
    """
    return CONFIRM_FIXED_REPLY


# ---------------------------------------------------------------- 失败意图

_QUOTA_EXHAUSTED = (
    "免费次数用完", "次数已用完", "额度已用完", "额度用完", "免费额度已用完",
    "免费额度用完", "额度耗尽", "额度已耗尽", "没有免费额度", "无免费额度",
    "7 天免费额度已用完", "近 7 天免费额度已用完", "7天免费额度已用完",
)
_PAID_WALL = (
    "不可用于创作", "升级正式订阅", "免费体验套餐", "订阅标准套餐专属能力",
    "订阅标准套餐", "无该视频模型", "需开通会员", "需订阅", "专属能力",
)
_RISK = (
    "风控", "710022004", "710022002", "人机验证", "安全验证", "验证码",
    "请求被拦截", "网关拦截",
)
# 服务端繁忙/限流 → 当前账号不可用，node 侧换账号重新调度
_SERVER_BUSY = (
    # —— 访问频繁 / 限流 / 拥塞（核心信号）——
    "服务访问频繁", "访问频繁", "临时限流", "限流", "拥塞",
    "服务限流", "限流堵塞", "限流阻塞", "平台侧限流", "服务侧访问受限",
    "访问受限", "阻塞状态", "持续繁忙", "服务繁忙", "服务正忙", "队列繁忙",
    "服务器繁忙", "系统繁忙", "服务暂时繁忙", "后端繁忙", "服务当前繁忙",
    # —— 生成失败 / 未产出（结果信号）——
    "视频无法生成", "无法生成", "生成失败", "未能生成", "未成功生成",
    "未能完成", "视频生成未成功", "视频生成未能成功", "本次视频生成未能完成",
    "生成未成功", "未能完成", "暂时没能生成", "没能生成", "视频暂时没能", "未产出", "无可交付的产物", "未返回任何视频资源",
    "无返回的视频链接", "未伪造占位产物", "未附链接",
    # —— 重试耗尽 / 待恢复（过程信号）——
    "两次重试", "三次请求", "两次调用均被拒绝", "重试都没成功", "重试均未成功",
    "连续调用", "连续返回", "多次调用生成接口", "后端均返回",
    "稍后再帮你重试", "稍后可再次发起生成", "待服务恢复", "服务恢复后",
    "重新发起生成", "按原方案重新", "请稍后重新", "额度/限流缓解后",
)
_STILL_RENDERING = (
    "大约需要", "正在生成", "正在创作", "生成中", "渲染中", "制作中",
    "已开始制作", "已开始生成", "视频已开始制作", "请稍等",
)

# ---------------------------------------------------------------- 软拒绝/引导去面板
# 2026-12-05 截图实证：agent 首轮常常「只给优化提示词 + 使用说明」，不进确认卡。
# 这类回复不是失败（不该换号），而是需要再追问一句「继续生成」，agent 才会弹
# 「确认是否生成视频？1.确认生成 2.暂不生成」确认卡，再回复确认词才真正提交。
_PROMPT_ONLY = (
    "已为你优化", "已优化好", "优化提示词", "专用提示词", "增强版", "推荐增强版",
    "复制到视频生成面板", "去视频生成面板", "视频生成入口", "粘贴进去",
    "保留你原版提示词", "可直接粘贴使用", "直接粘贴使用",
    "模型选择", "要不要我再帮你做", "备选版本", "时长选择", "时长设置",
)
_ASK_WHY_NOT = (
    "为什么不能直接", "为何不能直接", "不能直接生产", "不能直接生成",
    "不支持直接调用", "没有可以直接调用", "没有可以直接运行", "我不能直接调用", "不能直接调用",
    "无法直接调用", "无法直接生成", "无法直接产出", "不能直接输出视频文件",
    "无法直接触发", "进入豆包视频生成面板", "执行入口", "没有视频生成入口",
    "没办法直接帮你", "没办法直接生成", "没办法直接渲染",
    "不能直接产出", "复制到支持", "复制这条提示词", "复制到", "生成入口",
    "继续帮你优化", "帮你优化这条提示词",
)
# 更宽松的句式：「不能直接/无法直接调用 <模型名> 模型来生成视频」
# 以及「没有可以直接运行 <模型> 生成视频的执行入口，没办法直接帮你渲染出…」
_RE_ASK_WHY_NOT = re.compile(
    r"(?:不能|无法|没办法|没法)(?:直接|帮你|为你)?[^。；\n]{0,30}(?:生成视频|生成.{0,6}视频|调用.{0,20}模型|输出视频|渲染出)"
    r"|(?:不能|无法|没办法|没法)[^。；\n]{0,20}(?:调用|生成|产出|渲染)[^。；\n]{0,30}(?:生成视频|模型来生成|视频文件|视频)"
    r"|(?:没有|暂无|缺乏|缺少)[^。；\n]{0,30}(?:执行入口|生成入口|运行[^。；\n]{0,25}入口|生成视频[^。；\n]{0,15}入口)"
    r"|(?:复制|粘贴)[^。；\n]{0,40}(?:生成入口|视频生成面板|粘贴使用)"
)


def is_prompt_only_reply(text: str) -> bool:
    """agent 只给了优化提示词/引导去面板，未进确认卡也未真正生成。

    这类需要再追问一句引导它弹确认卡，见 FOLLOWUP_PROMPT_ONLY。
    """
    if not text:
        return False
    return any(k in text for k in _PROMPT_ONLY) or bool(_RE_ASK_WHY_NOT.search(text))


def is_ask_why_not(text: str) -> bool:
    """agent 用「我不能直接调用/生成」话术回避（截图里用户追问前的那类）。"""
    if not text:
        return False
    return any(k in text for k in _ASK_WHY_NOT) or bool(_RE_ASK_WHY_NOT.search(text))


# 首轮软拒绝后的固定追问文案（2026-12-05 用户明确：直接回这句，让它按原提示词生成）。
# 说完这句若还弹选项卡（确认卡），由 _generate_video_agent 循环继续点「确认生成」。
FOLLOWUP_PROMPT_ONLY = "按照我的原版本提示词 直接生成"


def is_quota_exhausted(text: str) -> bool:
    """额度耗尽（区别于确认卡的「预计消耗 X 免费额度」）。"""
    if not text:
        return False
    if "预计消耗" in text and not any(k in text for k in _QUOTA_EXHAUSTED):
        return False
    if any(k in text for k in _QUOTA_EXHAUSTED):
        return True
    if any(k in text for k in ("今日", "今天", "近 7 天", "7 天")) and "用完" in text:
        return True
    # 「额度…恢复」句式：额度字样 + 恢复 + (预计|用完)，但排除纯预计消耗
    if "额度" in text and "恢复" in text and "预计消耗" not in text:
        return True
    return False


def is_paid_wall(text: str) -> bool:
    if not text:
        return False
    return any(k in text for k in _PAID_WALL)


def is_risk_block(text: str) -> bool:
    if not text:
        return False
    return any(k in text for k in _RISK)


def is_server_busy(text: str) -> bool:
    """服务端繁忙/限流/失败 → 建议换账号调度（语义意图）。"""
    if not text:
        return False
    return any(k in text for k in _SERVER_BUSY)


# 🔴 2026-12-05 实证拆分：号池被标记账号提交后服务端明确回
# 「视频生成失败，生成额度未扣除」——这是账号级渲染拒绝（风控静默拒绝），
# 与短时全域 server_busy 性质不同：换号重试也是同样结果，冷却 1h 期满再试
# 仍然失败。必须独立成 render_failed 码，由 node 侧按次数升级冷却。
# 注意必须先于 is_server_busy 判定（_SERVER_BUSY 含「生成失败」会先命中）。
_RENDER_FAILED = (
    "生成额度未扣除",
    "视频生成失败",
    "渲染失败",
    "未能生成视频",
)


def is_render_failed(text: str) -> bool:
    """提交成功但服务端渲染明确拒绝（账号级），额度未扣。"""
    if not text:
        return False
    return any(k in text for k in _RENDER_FAILED)


def is_still_rendering(text: str) -> bool:
    if not text:
        return False
    return any(k in text for k in _STILL_RENDERING)


# node 侧 switchable 列表使用的稳定错误码
CODE_SWITCH_ACCOUNT = "server_busy"

# 需要给账号「冷却 1 小时」的错误码：账号侧临时不可用，
# 冷却期内调度跳过，期满自动可再试（区别于永久性的额度耗尽 24h 封锁）。
COOLDOWN_CODES = ("server_busy", "risk")
COOLDOWN_MS = 60 * 60 * 1000  # 1 小时


def feature_hits(text: str) -> dict:
    """提取文本命中的意图特征（关键词族 → 命中词列表）。

    用于失败时把「完整回复 + 命中特征」一起落盘，后续据此补充分支路径，
    而不是靠 1:1 精确文案匹配。返回 {意图名: [命中的关键词...]}。
    """
    groups = {
        "quota_exhausted": _QUOTA_EXHAUSTED,
        "paid_wall": _PAID_WALL,
        "risk": _RISK,
        "server_busy": _SERVER_BUSY,
        "render_failed": _RENDER_FAILED,
        "still_rendering": _STILL_RENDERING,
        "confirm_ready": CONFIRM_PLAN_READY,
        "confirm_waiting": CONFIRM_WAITING,
        "confirm_not_generated": CONFIRM_NOT_GENERATED,
    }
    hits = {}
    for name, words in groups.items():
        matched = [w for w in words if w in (text or "")]
        if matched:
            hits[name] = matched
    return hits


def classify_error(reply: str) -> tuple:
    """把 agent 回复归类为稳定错误码（语义意图，优先级防误伤）。

    返回 (code, message)。code 取值：
      risk / paid_wall / daily_quota / server_busy / still_rendering / error
    其中 server_busy 为可换账号调度码，node 侧据此重新选号。
    """
    text = reply or ""
    # 风控优先（风控文案常含「稍后重试」，先判避免落入 server_busy）
    if is_risk_block(text):
        return "risk", f"疑似风控拦截：{text[:120]}"
    if is_paid_wall(text):
        return "paid_wall", "当前账号套餐无法使用所选模型（免费档：seedance_v2.0_mini / seedance_v2.0）"
    if is_quota_exhausted(text):
        return "daily_quota", "账号视频免费次数已用完，任务未进入渲染"
    # 渲染明确拒绝（账号级标记）→ 独立码，node 侧按次数升级冷却。
    # 必须在 server_busy 之前判定（「生成失败」词族重叠）。
    if is_render_failed(text):
        return "render_failed", f"服务端渲染拒绝（账号疑似被标记，额度未扣）：{text[:120]}"
    # 服务端繁忙/限流/失败 → 换账号调度
    if is_server_busy(text):
        return CODE_SWITCH_ACCOUNT, f"服务端繁忙/限流，换账号重新调度：{text[:120]}"
    # 对话通道追问后仍文字拒绝触发视频生成 → 归入可换号调度码，不卡死也不直接判死
    if is_ask_why_not(text):
        return CODE_SWITCH_ACCOUNT, f"对话通道未触发视频生成（文字拒单），换账号重试：{text[:120]}"
    if is_still_rendering(text):
        return "still_rendering", f"任务已受理仍在渲染：{text[:120]}"
    return "error", (text[:200] or "未知错误")
