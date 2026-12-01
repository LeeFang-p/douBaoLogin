#!/usr/bin/env python3
"""豆包手机号 + 短信验证码自动登录。

接口与参数依据 doubao-machine-capture.jsonl 抓包还原：
  1. GET  /passport/safe/csrf_token/          获取 passport_csrf_token
  2. POST /passport/web/send_code/            （可选）发送短信验证码
  3. POST /passport/web/sms_login/            校验验证码
  4. POST /passport/web/sms_login/            号码绑定多账号时选择账号完成登录

依赖：requests（pip install requests）
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import secrets
import sys
from pathlib import Path
from typing import Any, Callable

import requests

# 来自抓包中的 flow-web 前端 SDK 配置
APP_KEY = "2094abfcccefaeaffd24c622475fba10"
AID = "582478"
API_HOST = "https://accounts.doubao.com"
HOME_URL = "https://www.doubao.com/"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
)
MIX_XOR = 0x05


class LoginError(RuntimeError):
    """登录流程中的业务错误。"""


class CaptchaRequired(LoginError):
    """服务端要求先完成滑块/二次验证。"""

    def __init__(self, message: str, desc_url: str = "") -> None:
        super().__init__(message)
        self.desc_url = desc_url


def hmac_hex(key: bytes | str, data: bytes | str) -> str:
    if isinstance(key, str):
        key = key.encode("utf-8")
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hmac.new(key, data, hashlib.sha256).hexdigest()


def _hex_to_bytes(value: str | bytes) -> bytes:
    return value if isinstance(value, bytes) else bytes.fromhex(value)


def common_ts() -> str:
    """与前端一致：取 UTC 当天 12:00:00 的秒级时间戳。"""
    now = dt.datetime.now(dt.timezone.utc)
    noon = dt.datetime(now.year, now.month, now.day, 12, 0, tzinfo=dt.timezone.utc)
    return str(int(noon.timestamp()))


def make_aid_sign(path: str, ts: str, aid: str = AID, app_key: str = APP_KEY) -> str:
    """复现前端 x-tt-passport-aid-sign 的生成算法。"""
    # 内层派生密钥：以 HMAC(ts, appKey) 为种子，做 32 轮 HMAC 扩展
    seed = _hex_to_bytes(hmac_hex(ts.encode(), app_key.encode()))
    derived = b""
    block = ""
    counter = 0
    while len(derived) < 32:
        counter += 1
        block = hmac_hex(seed, _hex_to_bytes(block) + bytes([counter]))
        derived += _hex_to_bytes(block)
    key = derived[:32]
    sign_msg = f"aid={aid}&path={path}&ts={ts}"
    return hmac_hex(key, sign_msg)


def mix_encode(value: str) -> str:
    """mix_mode=1：UTF-8 字节逐字节 XOR 0x05，再转小写十六进制。"""
    return "".join(f"{(byte ^ MIX_XOR) & 0xFF:02x}" for byte in value.encode("utf-8"))


def normalize_mobile(value: str) -> str:
    digits = "".join(ch for ch in value if ch.isdigit())
    if digits.startswith("86") and len(digits) == 13:
        digits = digits[2:]
    if len(digits) != 11 or not digits.startswith("1"):
        raise ValueError(f"手机号格式不正确：{value!r}")
    return "+86 " + digits


class DoubaoLogin:
    def __init__(
        self,
        aid: str = AID,
        app_key: str = APP_KEY,
        timeout: float = 20.0,
        proxies: dict[str, str] | None = None,
    ) -> None:
        self.aid = aid
        self.app_key = app_key
        self.timeout = timeout
        self.session = requests.Session()
        if proxies:
            self.session.proxies.update(proxies)
        self.session.headers.update(
            {
                "User-Agent": USER_AGENT,
                "Accept": "application/json, text/plain, */*",
                "Accept-Language": "zh-CN,zh;q=0.9",
                "Origin": "https://www.doubao.com",
                "Referer": "https://www.doubao.com/",
            }
        )

    # ---------- 基础请求 ----------
    def _common_params(self) -> dict[str, Any]:
        return {
            "passport_jssdk_version": "4.4.6",
            "passport_jssdk_type": "normal",
            "is_from_ttaccountsdk": 1,
            "aid": self.aid,
            "language": "zh",
            "account_app_language": "zh-CN",
            "multi_login": 1,
            "account_sdk_source": "web",
            "ts": common_ts(),
        }

    def _request_headers(self, path: str) -> dict[str, str]:
        ts = self._common_params()["ts"]
        csrf = self.session.cookies.get(
            "passport_csrf_token"
        ) or self.session.cookies.get("passport_csrf_token_default", "")
        headers = {
            "x-tt-passport-aid-sign": make_aid_sign(path, ts, self.aid, self.app_key),
            "x-tt-passport-csrf-token": csrf,
            "x-tt-passport-trace-id": secrets.token_hex(4),
        }
        return headers

    def _request(self, method: str, path: str, *, data: dict[str, str] | None = None) -> dict:
        params = self._common_params()
        headers = self._request_headers(path)
        if data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        response = self.session.request(
            method,
            API_HOST + path,
            params=params,
            headers=headers,
            data=data,
            timeout=self.timeout,
        )
        response.raise_for_status()
        try:
            payload = response.json()
        except ValueError as exc:
            raise LoginError(f"接口返回非 JSON：{response.text[:200]}") from exc
        return payload

    @staticmethod
    def _unwrap(payload: dict, action: str) -> dict:
        info = payload.get("data") or {}
        if payload.get("message") == "success" or info.get("error_code") == 0:
            return info
        code = info.get("error_code")
        desc = info.get("description") or payload.get("message") or "未知错误"
        if info.get("captcha") or info.get("verify_center_decision_conf"):
            raise CaptchaRequired(f"{action}需要额外验证：{desc}", info.get("desc_url", ""))
        raise LoginError(f"{action}失败（error_code={code}）：{desc}")

    # ---------- 登录流程 ----------
    def init_session(self) -> None:
        """访问首页获取 ttwid，再取 csrf token。"""
        self.session.get(HOME_URL, timeout=self.timeout)
        info = self._unwrap(
            self._request("GET", "/passport/safe/csrf_token/"), "初始化 csrf token"
        )
        token = info.get("passport_csrf_token") or self.session.cookies.get(
            "passport_csrf_token"
        )
        if not token:
            raise LoginError("未能获取 passport_csrf_token")
        self.session.cookies.set("passport_csrf_token", token, domain=".doubao.com")
        self.session.cookies.set("passport_csrf_token_default", token, domain=".doubao.com")

    def send_code(self, mobile: str, sms_type: str = "24") -> dict:
        """（可选）发送短信验证码。sms_type 的抓包值为 24。"""
        mobile = normalize_mobile(mobile)
        data = {
            "mix_mode": "1",
            "mobile": mix_encode(mobile),
            "type": mix_encode(sms_type),
            "is6Digits": "1",
            "fixed_mix_mode": "1",
        }
        return self._unwrap(self._request("POST", "/passport/web/send_code/", data=data), "发送验证码")

    def check_code(self, mobile: str, code: str) -> dict:
        """第一步：提交手机号和验证码。返回 data 节点。"""
        mobile = normalize_mobile(mobile)
        data = {
            "mix_mode": "1",
            "mobile": mix_encode(mobile),
            "code": mix_encode(str(code).strip()),
            "login_only": "false",
            "fixed_mix_mode": "1",
        }
        return self._request("POST", "/passport/web/sms_login/", data=data).get("data") or {}

    def select_account(
        self,
        mobile: str,
        check_result: dict,
        account_index: int = 0,
    ) -> dict:
        """第二步：一个手机号绑定多个账号时，选择其中一个完成登录。"""
        accounts = check_result.get("sub_account") or []
        if not accounts:
            raise LoginError("服务端要求选择账号，但返回的账号列表为空")
        if account_index < 0 or account_index >= len(accounts):
            raise LoginError(f"--account-index 超出范围，可选 0 ~ {len(accounts) - 1}")
        account = accounts[account_index]
        data = {
            "mix_mode": "1",
            "mobile": mix_encode(normalize_mobile(mobile)),
            "code": "",
            "login_only": "false",
            "mobile_ticket": check_result.get("mobile_ticket", ""),
            "sms_code_key": mix_encode(check_result.get("sms_code_key", "")),
            "register_new_user": "false",
            "sec_uid": account.get("sec_uid", ""),
            "fixed_mix_mode": "1",
        }
        return self._unwrap(
            self._request("POST", "/passport/web/sms_login/", data=data), "选择账号"
        )

    def login(
        self,
        mobile: str,
        code: str,
        account_index: int = 0,
        *,
        send_code: bool = False,
        sms_type: str = "24",
        log: Callable[[str], None] = print,
    ) -> dict:
        """完整登录流程，返回用户信息。"""
        self.init_session()
        if send_code:
            sent = self.send_code(mobile, sms_type)
            log(f"[信息] 验证码已发送，retry_time={sent.get('retry_time', '?')}s")

        result = self.check_code(mobile, code)
        err = result.get("error_code")
        if err == 0:
            return result  # 单账号，直接登录成功
        if err == 1454:  # 多账号
            accounts = result.get("sub_account") or []
            log(f"[信息] 该手机号绑定了 {len(accounts)} 个账号：")
            for idx, item in enumerate(accounts):
                kind = "个人" if item.get("passport_enterprise_user_type") == 0 else "企业"
                log(f"  [{idx}] {item.get('name', '(无昵称)')}  ({kind})")
            chosen = accounts[account_index] if 0 <= account_index < len(accounts) else None
            log(f"[信息] 自动选择：[{account_index}] {chosen.get('name') if chosen else '?'}")
            user = self.select_account(mobile, result, account_index)
            user["_selected_account"] = chosen
            return user

        desc = result.get("description") or "未知错误"
        if result.get("captcha") or result.get("verify_center_decision_conf"):
            raise CaptchaRequired(f"验证码校验需要额外验证：{desc}", result.get("desc_url", ""))
        raise LoginError(f"验证码校验失败（error_code={err}）：{desc}")

    def save_cookies(self, path: str | Path) -> None:
        path = Path(path).expanduser()
        path.parent.mkdir(parents=True, exist_ok=True)
        cookies = self.session.cookies.get_dict()
        path.write_text(
            json.dumps(cookies, ensure_ascii=False, indent=2), encoding="utf-8"
        )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="豆包手机号 + 短信验证码自动登录（基于抓包还原接口）"
    )
    parser.add_argument("--phone", help="手机号，支持 13800138000 / +86 13800138000")
    parser.add_argument("--code", help="短信验证码（6 位）")
    parser.add_argument(
        "--send-code", action="store_true", help="登录前先调用接口发送短信验证码"
    )
    parser.add_argument(
        "--sms-type", default="24", help="发送验证码的 type 参数，抓包值为 24"
    )
    parser.add_argument(
        "--account-index",
        type=int,
        default=0,
        help="一个手机号绑定多个账号时选择的序号，默认 0",
    )
    parser.add_argument(
        "--cookies",
        default="doubao_cookies.json",
        help="登录成功后保存 Cookie 的文件，默认 doubao_cookies.json",
    )
    parser.add_argument("--proxy", help="代理地址，如 http://127.0.0.1:7890")
    parser.add_argument("--timeout", type=float, default=20.0, help="请求超时秒数")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    phone = args.phone or input("手机号：").strip()
    code = args.code or input("短信验证码：").strip()
    if not code.isdigit() or len(code) != 6:
        print("[错误] 验证码应为 6 位数字", file=sys.stderr)
        return 2

    proxies = {"http": args.proxy, "https": args.proxy} if args.proxy else None
    client = DoubaoLogin(timeout=args.timeout, proxies=proxies)
    try:
        user = client.login(
            phone,
            code,
            account_index=args.account_index,
            send_code=args.send_code,
            sms_type=args.sms_type,
        )
    except (LoginError, ValueError, requests.RequestException) as exc:
        print(f"[失败] {exc}", file=sys.stderr)
        return 1

    client.save_cookies(args.cookies)
    print(
        "[成功] 已登录："
        f"{user.get('name') or user.get('screen_name') or user.get('user_id_str', '')}"
    )
    print(f"[成功] Cookie 已保存到 {args.cookies}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
