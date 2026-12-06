#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""轻量 CDP 工具库：连接已开调试端口的 Chrome，提供 eval / 截图。"""
import base64
import json
import time
import urllib.request

PORT = 9334


def http(path):
    return json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}{path}", timeout=8))


def find_page(fragment=""):
    for t in http("/json"):
        if t.get("type") != "page":
            continue
        if fragment and fragment not in (t.get("url") or ""):
            continue
        return t
    return None


class CDP:
    def __init__(self, ws_url):
        import websocket
        self.ws = websocket.create_connection(ws_url, timeout=40, max_size=64 * 1024 * 1024)
        self.seq = 0
        self.events = []

    def send(self, method, params=None):
        self.seq += 1
        mid = self.seq
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        return mid

    def call(self, method, params=None, timeout=40):
        mid = self.send(method, params)
        end = time.time() + timeout
        while time.time() < end:
            try:
                self.ws.settimeout(max(1, end - time.time()))
                msg = json.loads(self.ws.recv())
            except Exception:  # noqa: BLE001
                break
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
            if "method" in msg:
                self.events.append(msg)
        raise RuntimeError(f"{method}: 超时")

    def eval(self, expr, timeout=40):
        r = self.call("Runtime.evaluate", {
            "expression": expr, "returnByValue": True, "awaitPromise": True,
            "userGesture": True,
        }, timeout=timeout)
        res = r.get("result", {})
        if res.get("subtype") == "error":
            raise RuntimeError(str(res.get("description"))[:400])
        return res.get("value")

    def shot(self, path):
        r = self.call("Page.captureScreenshot", {"format": "png"}, timeout=30)
        with open(path, "wb") as f:
            f.write(base64.b64decode(r["data"]))
        return path
