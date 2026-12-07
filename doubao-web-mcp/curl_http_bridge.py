#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Lightweight Chrome-146 TLS HTTP bridge for Node callers (watermark-setup,
account-inspector, passport direct keepalive).
Reads a single JSON request on stdin and prints a single JSON response on stdout.
"""

import base64
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from browser_persona import CURL_IMPERSONATE, get_ascii_ca_bundle  # noqa: E402


def _extract_set_cookies(resp: Any, sess: Any) -> List[str]:
    out: List[str] = []
    hdrs = getattr(resp, "headers", None)
    if hdrs is not None:
        if hasattr(hdrs, "get_list"):
            try:
                out.extend([str(v) for v in hdrs.get_list("set-cookie") if v])
            except Exception:
                pass
        elif hasattr(hdrs, "multi_items"):
            try:
                for k, v in hdrs.multi_items():
                    if str(k).lower() == "set-cookie" and v:
                        out.append(str(v))
            except Exception:
                pass
    if not out and hdrs is not None:
        raw_sc = hdrs.get("set-cookie") or hdrs.get("Set-Cookie")
        if isinstance(raw_sc, list):
            out.extend([str(v) for v in raw_sc if v])
        elif isinstance(raw_sc, str) and raw_sc.strip():
            out.append(raw_sc.strip())
    if not out:
        try:
            for k, v in dict(getattr(resp, "cookies", {}) or {}).items():
                if k and v is not None:
                    out.append(f"{k}={v}")
            for k, v in dict(getattr(sess, "cookies", {}) or {}).items():
                if k and v is not None:
                    out.append(f"{k}={v}")
        except Exception:
            pass
    return out


def main() -> int:
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": f"invalid request json: {exc}"}))
        return 0

    url = str(req.get("url") or "").strip()
    if not url:
        sys.stdout.write(json.dumps({"ok": False, "error": "missing url"}))
        return 0

    method = str(req.get("method") or "GET").upper()
    headers = req.get("headers") if isinstance(req.get("headers"), dict) else {}
    body = req.get("body")
    proxy = str(req.get("proxy") or "").strip() or None
    timeout_s = max(1.0, float(req.get("timeoutMs") or 15000) / 1000.0)
    allow_redirects = str(req.get("redirect") or "follow").lower() != "manual"

    try:
        from curl_cffi import requests as cr
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": f"curl_cffi unavailable: {exc}"}))
        return 0

    sess = None
    try:
        ca_bundle = get_ascii_ca_bundle()
        sess_kwargs: Dict[str, Any] = {
            "impersonate": CURL_IMPERSONATE,
            "proxy": proxy,
            "trust_env": False,
        }
        if ca_bundle:
            sess_kwargs["verify"] = ca_bundle
        sess = cr.Session(**sess_kwargs)
        kwargs: Dict[str, Any] = {
            "headers": {str(k): str(v) for k, v in headers.items() if v is not None},
            "timeout": timeout_s,
            "allow_redirects": allow_redirects,
        }
        if body is not None and method not in ("GET", "HEAD"):
            kwargs["data"] = body.encode("utf-8") if isinstance(body, str) else body

        resp = sess.request(method, url, **kwargs)
        resp_headers: Dict[str, str] = {}
        if getattr(resp, "headers", None) is not None:
            for k, v in resp.headers.items():
                kl = str(k).lower()
                if kl != "set-cookie":
                    resp_headers[kl] = str(v)
        set_cookies = _extract_set_cookies(resp, sess)
        raw_bytes = bytes(getattr(resp, "content", b"") or b"")
        text = raw_bytes.decode("utf-8", errors="replace")
        out = {
            "ok": 200 <= int(resp.status_code) < 300,
            "status": int(resp.status_code),
            "headers": resp_headers,
            "setCookies": set_cookies,
            "text": text,
            "bodyBase64": base64.b64encode(raw_bytes).decode("ascii") if len(raw_bytes) <= 2_000_000 else "",
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
        return 0
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "status": 0, "error": str(exc)}, ensure_ascii=False))
        return 0
    finally:
        if sess is not None:
            try:
                sess.close()
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
