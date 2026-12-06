#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""账号维度的视频生成频率限制（自然周）。

规则
----
同一账号**成功**生成一次视频后，必须等到**下一自然周**（下周一 00:00，本地时区）
才能再次触发生成；同周内的后续请求一律拦截并返回明确提示。

- 自然周：周一 00:00:00 ~ 周日 23:59:59（本地时区，可用 TZ 环境变量调整）。
- 只有「成功」才写成功时间；失败（付费墙 / 次数用完 / 风控 / 超时 / 异常）
  只记失败日志，**不更新**成功时间，因此不会误伤账号。
- 无历史成功记录 → 直接放行。
- 记录按账号身份隔离：优先 user_id/userId，其次 cookie 里的 uid_tt，最后账号名。

存储
----
默认 ``~/.doubao-mcp/video_quota.json``，可用环境变量
``DOUBAO_VIDEO_QUOTA_FILE`` 指定（测试/多实例隔离用）。

文件结构（version 1）::

    {
      "version": 1,
      "updated_at": "2026-12-03T00:20:00+08:00",
      "accounts": {
        "<账号身份>": {
          "name": "显示名",
          "last_success_at": "2026-12-03T00:20:00+08:00",
          "last_success_ts": 1796...,
          "week_key": "2026-W49",
          "next_allowed_at": "2026-12-07T00:00:00+08:00",
          "success_count": 2,
          "fail_count": 1,
          "last_failure_at": "...",
          "last_failure_reason": "quota_exhausted",
          "history": [{"at": "...", "result": "success", "vid": "..."}]
        }
      }
    }

向后兼容
--------
读取时兼容三种历史写法，升级不会丢数据：
  1. 账号记录本身就是时间戳（int/float 秒）或 ISO 字符串；
  2. 字段名 ``last_success_at`` / ``last_success_time`` / ``success_at`` / ``ts``；
  3. 顶层没有 ``accounts``、直接把「账号名 → 时间」平铺的旧文件。
未知字段、未知顶层键一律原样保留，只增不删。
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, Optional

STORE_VERSION = 1
DEFAULT_STORE = "~/.doubao-mcp/video_quota.json"
HISTORY_LIMIT = 50

# 同一进程内的写串行化；跨进程靠原子替换（tmp + os.replace）兜底。
_LOCK = threading.RLock()

_WEEKDAY_CN = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")


# ------------------------------------------------------------------ 时间工具

def now_local(now: Optional[Any] = None) -> datetime:
    """统一成「带本地时区」的 datetime；支持 None / 时间戳 / ISO 串 / datetime。"""
    if now is None:
        return datetime.now().astimezone()
    if isinstance(now, (int, float)):
        return datetime.fromtimestamp(float(now)).astimezone()
    if isinstance(now, str):
        text = now.strip().replace("Z", "+00:00")
        try:
            dt = datetime.fromisoformat(text)
        except ValueError:
            dt = datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
        return dt.astimezone() if dt.tzinfo else dt.astimezone()
    if isinstance(now, datetime):
        return now.astimezone() if now.tzinfo else now.astimezone()
    raise TypeError(f"不支持的时间类型：{type(now)!r}")


def week_start(dt: datetime) -> datetime:
    """所在自然周的周一 00:00:00。"""
    dt = now_local(dt)
    monday = dt.date() - timedelta(days=dt.weekday())
    return datetime.combine(monday, datetime.min.time(), tzinfo=dt.tzinfo)


def week_key(dt: datetime) -> str:
    """ISO 周标识，如 2026-W49（用于跨周判断与展示）。"""
    dt = now_local(dt)
    iso = dt.isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def next_week_start(dt: datetime) -> datetime:
    """所在自然周的下一周周一 00:00:00 —— 即「下次可生成」的时间点。"""
    return week_start(dt) + timedelta(days=7)


# ------------------------------------------------------------------ 账号身份

def account_identity(acc: Optional[Dict[str, Any]]) -> str:
    """稳定账号标识：user_id/userId > cookie.uid_tt > 账号名 > 占位符。"""
    if not isinstance(acc, dict):
        return "unknown"
    for key in ("user_id", "userId", "uid", "uid_tt"):
        val = acc.get(key)
        if val not in (None, ""):
            return str(val).strip()
    cookies = acc.get("cookies") or {}
    if isinstance(cookies, dict):
        for key in ("uid_tt", "uid_tt_ss", "user_id"):
            val = cookies.get(key)
            if val not in (None, ""):
                return str(val).strip()
    name = str(acc.get("name") or "").strip()
    return name or "unknown"


def account_label(acc: Optional[Dict[str, Any]]) -> str:
    if isinstance(acc, dict) and acc.get("name"):
        return str(acc["name"])
    return account_identity(acc)


def _find_key(accounts: Dict[str, Any], acc: Optional[Dict[str, Any]]) -> str:
    """定位账号记录键：先按身份，缺失时按账号名唯一匹配回退。

    回退是为了兼容两类正常情况：
      - 只用账号名查询（CLI / 运维），拿不到 uid_tt；
      - uid_tt 轮换后身份变了，但账号名没变。
    仅当同名记录**唯一**时才回退，避免同名不同号被误合并。
    """
    key = _store_key(account_identity(acc))
    if key in accounts:
        return key
    name = account_label(acc)
    if name and name != "unknown":
        matches = [k for k, rec in accounts.items()
                   if isinstance(rec, dict) and rec.get("name") == name]
        if len(matches) == 1:
            return matches[0]
    return key


def _store_key(identity: str) -> str:
    identity = identity or "unknown"
    # 超长身份（部分 uid_tt 很长）截断，避免文件键过长
    return identity if len(identity) <= 80 else identity[:72] + "…" + str(abs(hash(identity)) % 10000)


# ------------------------------------------------------------------ 存储读写

def store_path(path: Optional[Any] = None) -> Path:
    raw = str(path or os.environ.get("DOUBAO_VIDEO_QUOTA_FILE") or DEFAULT_STORE)
    return Path(raw).expanduser()


def _empty_store() -> Dict[str, Any]:
    return {"version": STORE_VERSION, "updated_at": "", "accounts": {}}


def load_store(path: Optional[Any] = None) -> Dict[str, Any]:
    """读取配额文件；不存在/损坏都返回空结构（绝不抛异常影响主流程）。"""
    p = store_path(path)
    try:
        raw = p.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return _empty_store()
    if not raw.strip():
        return _empty_store()
    try:
        data = json.loads(raw)
    except ValueError:
        return _empty_store()
    if not isinstance(data, dict):
        # 旧格式：{"账号名": ts, ...}
        data = {"accounts": data} if isinstance(data, dict) else {}
    return _normalize_store(data)


def _normalize_store(data: Dict[str, Any]) -> Dict[str, Any]:
    """兼容旧结构：顶层平铺 / 缺 accounts / 记录是裸时间戳。"""
    if "accounts" in data and isinstance(data["accounts"], dict):
        accounts = data["accounts"]
    else:
        # 顶层除元信息外都是账号 → 平铺旧文件
        meta_keys = {"version", "updated_at", "updatedAt", "schema"}
        accounts = {k: v for k, v in data.items() if k not in meta_keys}
        if not accounts:
            accounts = {}
    normalized = {}
    for key, rec in accounts.items():
        norm = _normalize_record(key, rec)
        if norm is not None:
            normalized[key] = norm
    out = dict(data)                      # 保留未知顶层键
    out["version"] = data.get("version", STORE_VERSION)
    out["accounts"] = normalized
    return out


def _parse_ts(value: Any) -> Optional[float]:
    """把各种写法的时间字段转成 epoch 秒；无法解析返回 None。"""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        # 兼容毫秒时间戳
        return ts / 1000.0 if ts > 1e11 else ts
    if isinstance(value, str):
        try:
            return now_local(value).timestamp()
        except (ValueError, TypeError):
            return None
    return None


def _normalize_record(key: str, rec: Any) -> Optional[Dict[str, Any]]:
    """把单条账号记录收敛成标准结构；裸时间戳也能升级。"""
    if rec is None:
        return None
    if isinstance(rec, (int, float, str)):
        ts = _parse_ts(rec)
        if ts is None:
            return None
        rec = {"last_success_ts": ts}
    if not isinstance(rec, dict):
        return None

    out = dict(rec)                       # 保留历史字段，只补标准字段
    ts = None
    for field in ("last_success_ts", "last_success_at", "last_success_time",
                  "success_at", "success_ts", "ts"):
        ts = _parse_ts(out.get(field))
        if ts is not None:
            break
    if ts is None:
        # 从未成功（只失败过）的账号：保持无成功时间
        out.setdefault("success_count", int(out.get("success_count") or 0))
        out.setdefault("fail_count", int(out.get("fail_count") or 0))
        out.setdefault("history", list(out.get("history") or [])[-HISTORY_LIMIT:])
        return out

    last = datetime.fromtimestamp(ts).astimezone()
    out["last_success_ts"] = ts
    out["last_success_at"] = last.isoformat(timespec="seconds")
    out["week_key"] = week_key(last)
    out["next_allowed_at"] = next_week_start(last).isoformat(timespec="seconds")
    out.setdefault("name", str(key))
    out.setdefault("success_count", 1)
    out.setdefault("fail_count", 0)
    out.setdefault("history", [])
    return out


def save_store(data: Dict[str, Any], path: Optional[Any] = None) -> None:
    p = store_path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    data["version"] = data.get("version", STORE_VERSION)
    data["updated_at"] = now_local().isoformat(timespec="seconds")
    payload = json.dumps(data, ensure_ascii=False, indent=2, sort_keys=False)
    with _LOCK:
        fd, tmp = tempfile.mkstemp(dir=str(p.parent), prefix=".video_quota-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, p)            # 原子替换：读到的永远是完整文件
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise


# ------------------------------------------------------------------ 判定

def _fmt_dt(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M")


def short_time(iso_text: Optional[str]) -> str:
    """把 ISO 时间显示成 MM-DD HH:MM，供工具输出使用。"""
    if not iso_text:
        return ""
    try:
        return datetime.fromisoformat(str(iso_text)).strftime("%m-%d %H:%M")
    except ValueError:
        return str(iso_text)


def _fmt_remaining(seconds: float) -> str:
    seconds = max(0, int(seconds))
    if seconds < 60:
        return "不足 1 分钟"
    days, rest = divmod(seconds, 86400)
    hours, rest = divmod(rest, 3600)
    minutes = rest // 60
    parts = []
    if days:
        parts.append(f"{days} 天")
    if hours:
        parts.append(f"{hours} 小时")
    if minutes or not parts:
        parts.append(f"{minutes} 分钟")
    return " ".join(parts)


def _block_message(label: str, rec: Dict[str, Any], now: datetime) -> str:
    last_ts = float(rec["last_success_ts"])
    last = datetime.fromtimestamp(last_ts).astimezone()
    allowed_from = datetime.fromtimestamp(
        datetime.fromisoformat(rec["next_allowed_at"]).timestamp()
    ).astimezone()
    return (
        f"🚫 账号（{label}）本周已成功生成过视频，按「每账号每自然周 1 次」限制，"
        "本次请求已拦截，未提交给豆包。\n"
        f"   上次成功：{_fmt_dt(last)}（{rec.get('week_key') or week_key(last)}，"
        f"{_WEEKDAY_CN[last.weekday()]}）\n"
        f"   下次可用：{_fmt_dt(allowed_from)}（下周一 00:00，{week_key(allowed_from)}）\n"
        f"   还需等待：{_fmt_remaining(allowed_from.timestamp() - now.timestamp())}\n"
        "   可选：换用其他账号（doubao_accounts action=switch），"
        "或等到下次可用时间再试。"
    )


def check(acc: Optional[Dict[str, Any]], now: Optional[Any] = None,
          path: Optional[Any] = None) -> Dict[str, Any]:
    """判断账号此刻能否发起视频生成。不写文件。

    返回::

        {
          "allowed": bool,
          "code": "OK" | "NO_HISTORY" | "BLOCKED_SAME_WEEK",
          "account": 显示名, "identity": 身份键,
          "last_success_at": ISO 或 None,
          "next_allowed_at": ISO 或 None,
          "week_key": 上次成功所在周,
          "remaining_seconds": float,
          "message": 面向用户的提示（拦截时非空）
        }
    """
    now_dt = now_local(now)
    identity = account_identity(acc)
    label = account_label(acc)
    accounts = load_store(path).get("accounts", {})
    key = _find_key(accounts, acc)
    rec = accounts.get(key)

    base = {
        "allowed": True,
        "code": "NO_HISTORY",
        "account": label,
        "identity": identity,
        "last_success_at": None,
        "next_allowed_at": None,
        "week_key": None,
        "remaining_seconds": 0.0,
        "message": "",
    }
    if not rec:
        return base

    last_ts = _parse_ts(rec.get("last_success_ts") or rec.get("last_success_at"))
    if last_ts is None:
        return base

    last = datetime.fromtimestamp(last_ts).astimezone()
    allowed_from = next_week_start(last)      # 成功所在自然周的下一周周一 00:00
    base.update({
        "last_success_at": last.isoformat(timespec="seconds"),
        "next_allowed_at": allowed_from.isoformat(timespec="seconds"),
        "week_key": week_key(last),
    })

    if now_dt >= allowed_from:                # 已跨入下一自然周（或更晚）
        base["code"] = "OK"
        return base

    base.update({
        "allowed": False,
        "code": "BLOCKED_SAME_WEEK",
        "remaining_seconds": max(0.0, allowed_from.timestamp() - now_dt.timestamp()),
        "message": _block_message(label, {**rec, "last_success_ts": last_ts}, now_dt),
    })
    return base


# ------------------------------------------------------------------ 记录

def record_success(acc: Optional[Dict[str, Any]], meta: Optional[Dict[str, Any]] = None,
                   now: Optional[Any] = None, path: Optional[Any] = None) -> Dict[str, Any]:
    """记录一次成功生成，并写死「下次可用时间」。返回写入后的账号记录。"""
    now_dt = now_local(now)
    label = account_label(acc)
    allowed_from = next_week_start(now_dt)

    with _LOCK:
        data = load_store(path)
        accounts = data.setdefault("accounts", {})
        key = _find_key(accounts, acc)
        rec = accounts.get(key) or {}
        history = list(rec.get("history") or [])
        entry = {
            "at": now_dt.isoformat(timespec="seconds"),
            "result": "success",
            "week": week_key(now_dt),
        }
        for field in ("vid", "model", "duration", "ratio", "prompt", "channel"):
            val = (meta or {}).get(field)
            if val not in (None, ""):
                entry[field] = str(val)[:200]

        rec.update({
            "name": label,
            "last_success_at": now_dt.isoformat(timespec="seconds"),
            "last_success_ts": now_dt.timestamp(),
            "week_key": week_key(now_dt),
            "next_allowed_at": allowed_from.isoformat(timespec="seconds"),
            "success_count": int(rec.get("success_count") or 0) + 1,
        })
        rec.setdefault("fail_count", 0)
        history.append(entry)
        rec["history"] = history[-HISTORY_LIMIT:]
        accounts[key] = rec
        data["accounts"] = accounts
        save_store(data, path)
    return rec


def record_failure(acc: Optional[Dict[str, Any]], reason: str = "", meta: Optional[Dict[str, Any]] = None,
                   now: Optional[Any] = None, path: Optional[Any] = None) -> Dict[str, Any]:
    """记录一次失败。**绝不触碰** last_success_at / next_allowed_at。"""
    now_dt = now_local(now)
    label = account_label(acc)

    with _LOCK:
        data = load_store(path)
        accounts = data.setdefault("accounts", {})
        key = _find_key(accounts, acc)
        rec = dict(accounts.get(key) or {})
        history = list(rec.get("history") or [])
        entry = {
            "at": now_dt.isoformat(timespec="seconds"),
            "result": "failure",
            "reason": str(reason or "unknown")[:200],
        }
        for field in ("model", "duration", "ratio"):
            val = (meta or {}).get(field)
            if val not in (None, ""):
                entry[field] = str(val)[:100]

        rec["name"] = rec.get("name") or label
        rec["fail_count"] = int(rec.get("fail_count") or 0) + 1
        rec["last_failure_at"] = now_dt.isoformat(timespec="seconds")
        rec["last_failure_reason"] = str(reason or "unknown")[:200]
        history.append(entry)
        rec["history"] = history[-HISTORY_LIMIT:]
        accounts[key] = rec
        data["accounts"] = accounts
        save_store(data, path)
    return rec


def reset(acc: Optional[Dict[str, Any]], path: Optional[Any] = None) -> bool:
    """手动解除限制（运维用）。返回是否真的删掉了记录。"""
    with _LOCK:
        data = load_store(path)
        accounts = data.get("accounts") or {}
        key = _find_key(accounts, acc)
        if key not in accounts:
            return False
        accounts.pop(key)
        save_store(data, path)
    return True


def status(acc: Optional[Dict[str, Any]] = None, now: Optional[Any] = None,
           path: Optional[Any] = None) -> Any:
    """单个账号配额状态；不传 acc 时返回全部账号概览。"""
    if acc is not None:
        info = check(acc, now=now, path=path)
        info["success_count"] = 0
        info["fail_count"] = 0
        accounts = load_store(path).get("accounts", {})
        rec = accounts.get(_find_key(accounts, acc)) or {}
        info["success_count"] = int(rec.get("success_count") or 0)
        info["fail_count"] = int(rec.get("fail_count") or 0)
        return info
    now_dt = now_local(now)
    items = []
    for key, rec in (load_store(path).get("accounts") or {}).items():
        last_ts = _parse_ts(rec.get("last_success_ts") or rec.get("last_success_at"))
        item = {
            "key": key,
            "name": rec.get("name") or key,
            "last_success_at": rec.get("last_success_at"),
            "next_allowed_at": rec.get("next_allowed_at"),
            "success_count": int(rec.get("success_count") or 0),
            "fail_count": int(rec.get("fail_count") or 0),
            "blocked": False,
        }
        if last_ts is not None:
            item["blocked"] = now_dt < next_week_start(datetime.fromtimestamp(last_ts))
        items.append(item)
    items.sort(key=lambda x: (not x["blocked"], x["name"]))
    return {"now": now_dt.isoformat(timespec="seconds"), "accounts": items}


# ------------------------------------------------------------------ CLI

def _cli(argv=None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="账号维度视频生成频率限制（自然周）")
    parser.add_argument("action", nargs="?", default="status",
                        choices=["status", "check", "reset"])
    parser.add_argument("--account", "-a", default="", help="账号名（对应账号池 name）")
    parser.add_argument("--store", default="", help="配额文件路径（默认 ~/.doubao-mcp/video_quota.json）")
    args = parser.parse_args(argv)
    path = args.store or None
    acc = {"name": args.account} if args.account else None

    if args.action == "reset":
        if not args.account:
            print("❌ reset 需要 --account")
            return 2
        print("✅ 已解除限制" if reset(acc, path=path) else "⚪ 该账号没有成功记录，无需解除")
        return 0
    if args.action == "check":
        if not args.account:
            print("❌ check 需要 --account")
            return 2
        info = check(acc, path=path)
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0 if info["allowed"] else 1

    data = status(acc, path=path)
    print(json.dumps(data, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli())
