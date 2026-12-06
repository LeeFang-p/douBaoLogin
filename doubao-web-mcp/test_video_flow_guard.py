#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""doubao_video 主流程 + 周频控 的端到端（离线）集成测试。

不访问豆包网络：把账号选择、HTTP 客户端、下载通道都替换成桩，
只验证「拦截发生在提交之前」「成功后锁定」「失败不锁定」三条主链路。

运行（需要 mcp 依赖，用项目 venv）：
  ./.venv/Scripts/python.exe test_video_flow_guard.py -v
"""

import asyncio
import os
import tempfile
import unittest

import direct_server as ds
import video_quota as vq


class FakeVideo:
    def __init__(self, vid="v-001"):
        self.vid = vid
        self.video_url = ""


class FakeResult:
    def __init__(self, videos=None, reply="", model="seedance_v2.0"):
        self.videos = videos or []
        self.agent_reply = reply
        self.model = model
        self.conversation_id = "conv-1"


class FakeClient:
    """记录 generate_video 调用次数；行为由类属性控制。"""

    calls = 0
    result = None

    def __init__(self, *a, **kw):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def upload_image(self, data, name):
        return {"uri": "fake-uri"}

    async def generate_video(self, *a, **kw):
        FakeClient.calls += 1
        return FakeClient.result


class VideoFlowGuardTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._old_env = os.environ.get("DOUBAO_VIDEO_QUOTA_FILE")
        os.environ["DOUBAO_VIDEO_QUOTA_FILE"] = os.path.join(self._tmp.name, "q.json")
        FakeClient.calls = 0
        self.acc = {"name": "集成测试号", "cookies": {"sessionid": "s", "uid_tt": "uid-int-1"}}

        # 桩：账号、cookies、客户端、下载
        self._orig = (ds._pick_account, ds.get_fresh_cookies, ds._new_client, ds._download_video_clean)
        ds._pick_account = lambda: ([self.acc], self.acc)

        async def fake_cookies(acc, ttl=300):
            return acc["cookies"]

        ds.get_fresh_cookies = fake_cookies
        ds._new_client = lambda acc, cookies=None, timeout=180: FakeClient()

        async def fake_dl(v, acc, conv_id):
            return os.path.join(self._tmp.name, "out.mp4"), "无水印(API)"

        ds._download_video_clean = fake_dl

    def tearDown(self):
        (ds._pick_account, ds.get_fresh_cookies, ds._new_client,
         ds._download_video_clean) = self._orig
        if self._old_env is None:
            os.environ.pop("DOUBAO_VIDEO_QUOTA_FILE", None)
        else:
            os.environ["DOUBAO_VIDEO_QUOTA_FILE"] = self._old_env
        self._tmp.cleanup()

    def run_video(self, acc=None, **kw):
        if acc is not None:
            ds._pick_account = lambda: ([acc], acc)
        ds._LAST_VIDEO_TS = 0.0      # 跳过 6-12s 的防自动化提交间隔，测试不必真等
        return asyncio.run(ds.doubao_video(prompt="测试提示词", wait=0, **kw))

    # ------------------------------------------------ 成功 → 锁定

    def test_success_records_and_blocks_next_call(self):
        FakeClient.result = FakeResult(videos=[FakeVideo()])
        first = self.run_video()
        self.assertIn("✅ 视频已保存", first)
        self.assertIn("本周额度：已用", first)

        second = self.run_video()
        self.assertIn("已拦截", second)
        self.assertIn("下次可用", second)
        self.assertEqual(FakeClient.calls, 1, "被拦的请求不应到达 generate_video")

        info = vq.check(self.acc)
        self.assertFalse(info["allowed"])
        self.assertEqual(info["code"], "BLOCKED_SAME_WEEK")

    def test_second_call_after_block_allows_other_account(self):
        FakeClient.result = FakeResult(videos=[FakeVideo()])
        self.run_video()

        other = {"name": "另一个号", "cookies": {"sessionid": "s2", "uid_tt": "uid-int-2"}}
        text = self.run_video(acc=other)
        self.assertIn("✅", text)
        self.assertEqual(FakeClient.calls, 2)

    # ------------------------------------------------ 失败 → 不锁定

    def test_paid_wall_failure_does_not_block(self):
        FakeClient.result = FakeResult(videos=[], reply="当前免费体验套餐不可用于创作使用")
        text = self.run_video()
        self.assertIn("🔒", text)
        self.assertTrue(vq.check(self.acc)["allowed"], "失败不应占用本周额度")

    def test_daily_quota_failure_does_not_block(self):
        FakeClient.result = FakeResult(videos=[], reply="今日免费次数已用完")
        text = self.run_video()
        self.assertIn("今日视频免费次数已用完", text)
        self.assertTrue(vq.check(self.acc)["allowed"])

    def test_risk_control_failure_does_not_block(self):
        FakeClient.result = FakeResult(videos=[], reply="710022004 访问频繁")
        text = self.run_video()
        self.assertIn("网关拦截", text)
        self.assertTrue(vq.check(self.acc)["allowed"])

    def test_exception_does_not_block(self):
        def boom(*a, **kw):
            raise RuntimeError("network down")

        ds._new_client = boom
        text = self.run_video()
        self.assertIn("❌", text)
        self.assertTrue(vq.check(self.acc)["allowed"])
        rec = vq.status(self.acc)
        self.assertEqual(rec["success_count"], 0)
        self.assertGreaterEqual(rec["fail_count"], 1)

    def test_failure_then_success_locks(self):
        FakeClient.result = FakeResult(videos=[], reply="当前免费体验套餐不可用于创作使用")
        self.run_video()
        self.assertTrue(vq.check(self.acc)["allowed"])

        FakeClient.result = FakeResult(videos=[FakeVideo("v-ok")])
        self.run_video()
        self.assertFalse(vq.check(self.acc)["allowed"])

    # ------------------------------------------------ 跨周放行

    def test_blocked_then_next_week_allowed(self):
        FakeClient.result = FakeResult(videos=[FakeVideo()])
        self.run_video()
        rec = vq.load_store()["accounts"][vq._store_key(vq.account_identity(self.acc))]
        from datetime import datetime, timedelta
        allowed = datetime.fromisoformat(rec["next_allowed_at"])
        info = vq.check(self.acc, now=allowed + timedelta(seconds=1))
        self.assertTrue(info["allowed"])
        self.assertEqual(FakeClient.calls, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
