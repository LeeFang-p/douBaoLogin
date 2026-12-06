#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""video_quota 单元测试（纯本地，无网络依赖）。

覆盖：无历史成功记录 / 已有成功记录被拦 / 跨自然周放行 / 失败不更新成功时间 /
边界（周日深夜 → 周一凌晨）/ 持久化与损坏容错 / 旧数据结构兼容 / 账号隔离。

运行：python test_video_quota.py -v
"""

import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta

import video_quota as vq

LOCAL_TZ = datetime.now().astimezone().tzinfo


def dt(*args) -> datetime:
    """构造本地时区的 datetime，避免测试受运行机器时区影响。"""
    return datetime(*args, tzinfo=LOCAL_TZ)


def monday_of(day: datetime) -> datetime:
    return vq.week_start(day)


ACC_A = {"name": "账号A", "cookies": {"uid_tt": "uid-aaa", "sessionid": "s1"}}
ACC_B = {"name": "账号B", "cookies": {"uid_tt": "uid-bbb", "sessionid": "s2"}}


class QuotaTestBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.store = os.path.join(self._tmp.name, "video_quota.json")
        # 用 2026-12-02（周三）10:00 作为「本周」基准
        self.now = dt(2026, 12, 2, 10, 0, 0)
        self.week_start = monday_of(self.now)          # 2026-11-30 周一
        self.next_week = self.week_start + timedelta(days=7)   # 2026-12-07 周一

    def tearDown(self):
        self._tmp.cleanup()

    def load(self):
        with open(self.store, encoding="utf-8") as fh:
            return json.load(fh)


class TestNoHistory(QuotaTestBase):
    def test_no_record_allows(self):
        info = vq.check(ACC_A, now=self.now, path=self.store)
        self.assertTrue(info["allowed"])
        self.assertEqual(info["code"], "NO_HISTORY")
        self.assertIsNone(info["last_success_at"])
        self.assertEqual(info["message"], "")

    def test_check_does_not_create_file(self):
        vq.check(ACC_A, now=self.now, path=self.store)
        self.assertFalse(os.path.exists(self.store), "只读检查不应写盘")


class TestBlockedSameWeek(QuotaTestBase):
    def test_success_then_blocked_in_same_week(self):
        vq.record_success(ACC_A, {"vid": "v123", "model": "seedance_v2.0"},
                          now=self.now, path=self.store)
        later = self.now + timedelta(hours=5)
        info = vq.check(ACC_A, now=later, path=self.store)

        self.assertFalse(info["allowed"])
        self.assertEqual(info["code"], "BLOCKED_SAME_WEEK")
        self.assertEqual(info["week_key"], vq.week_key(self.now))
        self.assertEqual(info["next_allowed_at"], self.next_week.isoformat(timespec="seconds"))
        self.assertIn("已拦截", info["message"])
        self.assertIn("下次可用：2026-12-07 00:00", info["message"])

    def test_success_immediately_after_is_blocked(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        info = vq.check(ACC_A, now=self.now + timedelta(seconds=1), path=self.store)
        self.assertFalse(info["allowed"])

    def test_sunday_2359_still_same_week(self):
        sunday = self.week_start + timedelta(days=6, hours=23, minutes=59)
        vq.record_success(ACC_A, now=sunday, path=self.store)
        info = vq.check(ACC_A, now=sunday + timedelta(seconds=30), path=self.store)
        self.assertFalse(info["allowed"])           # 差 30 秒到周一，仍属本周


class TestCrossWeek(QuotaTestBase):
    def test_next_monday_allows(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        info = vq.check(ACC_A, now=self.next_week, path=self.store)
        self.assertTrue(info["allowed"])
        self.assertEqual(info["code"], "OK")

    def test_one_second_before_next_monday_blocked(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        info = vq.check(ACC_A, now=self.next_week - timedelta(seconds=1), path=self.store)
        self.assertFalse(info["allowed"])
        self.assertLessEqual(info["remaining_seconds"], 1.0)

    def test_success_on_sunday_night_unlocks_monday(self):
        sunday = self.week_start + timedelta(days=6, hours=23, minutes=30)
        vq.record_success(ACC_A, now=sunday, path=self.store)
        blocked = vq.check(ACC_A, now=sunday + timedelta(minutes=5), path=self.store)
        self.assertFalse(blocked["allowed"])
        ok = vq.check(ACC_A, now=self.next_week + timedelta(minutes=1), path=self.store)
        self.assertTrue(ok["allowed"])

    def test_two_weeks_later_allows(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        info = vq.check(ACC_A, now=self.next_week + timedelta(days=10), path=self.store)
        self.assertTrue(info["allowed"])

    def test_second_success_rolls_window_forward(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        second = self.next_week + timedelta(days=1)
        vq.record_success(ACC_A, meta={"vid": "v2"}, now=second, path=self.store)
        rec = self.load()["accounts"][vq._store_key(vq.account_identity(ACC_A))]
        self.assertEqual(rec["success_count"], 2)
        # 新窗口：second 所在自然周的下一周
        self.assertEqual(rec["next_allowed_at"],
                         vq.next_week_start(second).isoformat(timespec="seconds"))


class TestFailureDoesNotUpdate(QuotaTestBase):
    def test_failure_only_never_blocks(self):
        vq.record_failure(ACC_A, "quota_exhausted", now=self.now, path=self.store)
        info = vq.check(ACC_A, now=self.now, path=self.store)
        self.assertTrue(info["allowed"])
        self.assertEqual(info["code"], "NO_HISTORY")

    def test_failure_after_success_keeps_success_time(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        before = self.load()["accounts"][vq._store_key(vq.account_identity(ACC_A))]

        vq.record_failure(ACC_A, "risk_control", now=self.now + timedelta(hours=1), path=self.store)
        after = self.load()["accounts"][vq._store_key(vq.account_identity(ACC_A))]

        self.assertEqual(before["last_success_at"], after["last_success_at"])
        self.assertEqual(before["last_success_ts"], after["last_success_ts"])
        self.assertEqual(before["next_allowed_at"], after["next_allowed_at"])
        self.assertEqual(after["fail_count"], 1)
        self.assertEqual(after["last_failure_reason"], "risk_control")

        info = vq.check(ACC_A, now=self.now + timedelta(hours=2), path=self.store)
        self.assertFalse(info["allowed"], "失败不应把窗口提前释放")

    def test_failure_before_success_then_success(self):
        vq.record_failure(ACC_A, "timeout", now=self.now - timedelta(days=1), path=self.store)
        vq.record_success(ACC_A, now=self.now, path=self.store)
        rec = self.load()["accounts"][vq._store_key(vq.account_identity(ACC_A))]
        self.assertEqual(rec["success_count"], 1)
        self.assertEqual(rec["fail_count"], 1)
        self.assertFalse(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])


class TestIdentityAndIsolation(QuotaTestBase):
    def test_accounts_isolated(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        self.assertFalse(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])
        self.assertTrue(vq.check(ACC_B, now=self.now, path=self.store)["allowed"])

    def test_identity_prefers_uid_tt_over_name(self):
        # 同一账号改名后仍命中同一条记录
        vq.record_success(ACC_A, now=self.now, path=self.store)
        renamed = {**ACC_A, "name": "账号A-改过名"}
        self.assertFalse(vq.check(renamed, now=self.now, path=self.store)["allowed"])

    def test_uid_tt_rotated_still_blocked_by_name(self):
        """uid_tt 轮换（身份变了）时，用账号名兜住，不会放跑同一账号。"""
        vq.record_success({"name": "同名账号", "cookies": {"uid_tt": "old"}},
                          now=self.now, path=self.store)
        info = vq.check({"name": "同名账号", "cookies": {"uid_tt": "new"}},
                        now=self.now, path=self.store)
        self.assertFalse(info["allowed"])

    def test_name_only_account(self):
        vq.record_success({"name": "纯名字账号"}, now=self.now, path=self.store)
        self.assertFalse(vq.check({"name": "纯名字账号"}, now=self.now, path=self.store)["allowed"])

    def test_name_fallback_when_identity_missing(self):
        """只用账号名查询（CLI/运维，无 cookie）也要命中 uid_tt 写的记录。"""
        vq.record_success(ACC_A, now=self.now, path=self.store)
        info = vq.check({"name": "账号A"}, now=self.now, path=self.store)
        self.assertFalse(info["allowed"])
        self.assertTrue(vq.reset({"name": "账号A"}, path=self.store))
        self.assertTrue(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])

    def test_name_fallback_skipped_when_ambiguous(self):
        """同名但不同身份的记录存在多条时，不做名称回退，避免误合并。"""
        ts = self.now.timestamp()
        seed = {"version": 1, "accounts": {
            "uid-x1": {"name": "同名", "last_success_ts": ts},
            "uid-x2": {"name": "同名", "last_success_ts": ts},
        }}
        with open(self.store, "w", encoding="utf-8") as fh:
            json.dump(seed, fh)
        info = vq.check({"name": "同名"}, now=self.now, path=self.store)
        self.assertTrue(info["allowed"])
        self.assertEqual(info["code"], "NO_HISTORY")

    def test_record_success_reuses_name_matched_record(self):
        """uid_tt 轮换后成功后不产生重复记录。"""
        vq.record_success({"name": "会换号的号", "cookies": {"uid_tt": "old"}},
                          now=self.now, path=self.store)
        vq.record_success({"name": "会换号的号", "cookies": {"uid_tt": "new"}},
                          now=self.now, path=self.store)
        self.assertEqual(len(self.load()["accounts"]), 1)


class TestPersistenceAndCompat(QuotaTestBase):
    def test_file_written_atomically_with_version(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        data = self.load()
        self.assertEqual(data["version"], 1)
        self.assertIn("updated_at", data)
        self.assertNotIn(".tmp", "".join(os.listdir(self._tmp.name)))

    def test_corrupt_file_treated_as_empty(self):
        with open(self.store, "w", encoding="utf-8") as fh:
            fh.write("{ this is not json")
        info = vq.check(ACC_A, now=self.now, path=self.store)
        self.assertTrue(info["allowed"])
        # 仍然可以正常写入（覆盖损坏文件）
        vq.record_success(ACC_A, now=self.now, path=self.store)
        self.assertFalse(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])

    def test_legacy_bare_timestamp_record(self):
        legacy = {"accounts": {vq._store_key(vq.account_identity(ACC_A)): self.now.timestamp()}}
        with open(self.store, "w", encoding="utf-8") as fh:
            json.dump(legacy, fh)
        info = vq.check(ACC_A, now=self.now, path=self.store)
        self.assertFalse(info["allowed"])

    def test_legacy_flat_map_and_alt_field_names(self):
        legacy = {
            vq._store_key(vq.account_identity(ACC_A)): {
                "last_success_time": self.now.isoformat(),
                "备注": "旧字段应保留",
            }
        }
        with open(self.store, "w", encoding="utf-8") as fh:
            json.dump(legacy, fh)
        self.assertFalse(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])
        vq.record_failure(ACC_A, "x", now=self.now, path=self.store)
        rec = self.load()["accounts"][vq._store_key(vq.account_identity(ACC_A))]
        self.assertEqual(rec["备注"], "旧字段应保留")

    def test_millisecond_timestamp_supported(self):
        key = vq._store_key(vq.account_identity(ACC_A))
        with open(self.store, "w", encoding="utf-8") as fh:
            json.dump({"accounts": {key: {"last_success_ts": self.now.timestamp() * 1000}}}, fh)
        self.assertFalse(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])

    def test_env_var_store_path(self):
        target = os.path.join(self._tmp.name, "env-store.json")
        old = os.environ.get("DOUBAO_VIDEO_QUOTA_FILE")
        os.environ["DOUBAO_VIDEO_QUOTA_FILE"] = target
        try:
            vq.record_success(ACC_A, now=self.now)
            self.assertTrue(os.path.exists(target))
        finally:
            if old is None:
                os.environ.pop("DOUBAO_VIDEO_QUOTA_FILE", None)
            else:
                os.environ["DOUBAO_VIDEO_QUOTA_FILE"] = old


class TestStatusAndReset(QuotaTestBase):
    def test_status_all_marks_blocked(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        data = vq.status(now=self.now, path=self.store)
        self.assertEqual(len(data["accounts"]), 1)
        self.assertTrue(data["accounts"][0]["blocked"])
        self.assertEqual(data["accounts"][0]["success_count"], 1)

    def test_status_one_account(self):
        info = vq.status(ACC_A, now=self.now, path=self.store)
        self.assertTrue(info["allowed"])
        self.assertEqual(info["success_count"], 0)

    def test_reset_unblocks(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        self.assertTrue(vq.reset(ACC_A, path=self.store))
        self.assertTrue(vq.check(ACC_A, now=self.now, path=self.store)["allowed"])
        self.assertFalse(vq.reset(ACC_A, path=self.store), "无记录时 reset 应返回 False")

    def test_history_capped(self):
        vq.record_success(ACC_A, now=self.now, path=self.store)
        for i in range(vq.HISTORY_LIMIT + 5):
            vq.record_failure(ACC_A, f"fail-{i}", now=self.now, path=self.store)
        rec = self.load()["accounts"][vq._store_key(vq.account_identity(ACC_A))]
        self.assertLessEqual(len(rec["history"]), vq.HISTORY_LIMIT)


if __name__ == "__main__":
    unittest.main(verbosity=2)
