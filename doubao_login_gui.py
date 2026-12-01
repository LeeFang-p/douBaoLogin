#!/usr/bin/env python3
"""豆包手机号 + 短信验证码登录的桌面 GUI。

运行：python doubao_login_gui.py
"""

from __future__ import annotations

import queue
import threading
from pathlib import Path

import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from doubao_login import (
    CaptchaRequired,
    DoubaoLogin,
    LoginError,
    normalize_mobile,
)


class LoginApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.q: queue.Queue = queue.Queue()
        self.root.title("豆包短信登录")
        self.root.geometry("520x470")
        self.root.minsize(460, 420)

        self.phone_var = tk.StringVar()
        self.code_var = tk.StringVar()
        self.index_var = tk.IntVar(value=0)
        self.cookie_var = tk.StringVar(value="doubao_cookies.json")
        self.proxy_var = tk.StringVar()
        self.send_first_var = tk.BooleanVar(value=False)
        self.status_var = tk.StringVar(value="就绪")
        self.busy = False

        self._build_ui()
        self.root.after(80, self._poll)

    # ---------------- UI ----------------
    def _build_ui(self) -> None:
        main = ttk.Frame(self.root, padding=14)
        main.pack(fill=tk.BOTH, expand=True)

        title = ttk.Label(
            main,
            text="豆包手机号登录",
            font=("Microsoft YaHei UI", 15, "bold"),
        )
        title.grid(row=0, column=0, columnspan=3, sticky="w", pady=(0, 10))

        self.status_label = ttk.Label(main, textvariable=self.status_var, foreground="#333333")
        self.status_label.grid(row=1, column=0, columnspan=3, sticky="w", pady=(0, 8))

        ttk.Label(main, text="手机号").grid(row=2, column=0, sticky="w", pady=4)
        phone_entry = ttk.Entry(main, textvariable=self.phone_var, width=34)
        phone_entry.grid(row=2, column=1, columnspan=2, sticky="ew", pady=4)

        ttk.Label(main, text="验证码").grid(row=3, column=0, sticky="w", pady=4)
        code_entry = ttk.Entry(main, textvariable=self.code_var, width=34)
        code_entry.grid(row=3, column=1, columnspan=2, sticky="ew", pady=4)

        ttk.Label(main, text="账号序号").grid(row=4, column=0, sticky="w", pady=4)
        ttk.Spinbox(main, from_=0, to=20, textvariable=self.index_var, width=8).grid(
            row=4, column=1, sticky="w", pady=4
        )
        ttk.Label(main, text="一号多账号时选择，默认 0").grid(
            row=4, column=2, sticky="w", pady=4
        )

        ttk.Label(main, text="Cookie 保存").grid(row=5, column=0, sticky="w", pady=4)
        ttk.Entry(main, textvariable=self.cookie_var).grid(
            row=5, column=1, sticky="ew", pady=4
        )
        ttk.Button(main, text="浏览", command=self._choose_cookie_path, width=8).grid(
            row=5, column=2, sticky="e", pady=4
        )

        ttk.Label(main, text="代理（可选）").grid(row=6, column=0, sticky="w", pady=4)
        ttk.Entry(main, textvariable=self.proxy_var).grid(
            row=6, column=1, columnspan=2, sticky="ew", pady=4
        )
        ttk.Label(
            main,
            text="例：http://127.0.0.1:7890",
            foreground="#777777",
        ).grid(row=7, column=1, columnspan=2, sticky="w")

        ttk.Checkbutton(
            main,
            text="登录前先发送短信验证码",
            variable=self.send_first_var,
        ).grid(row=8, column=0, columnspan=3, sticky="w", pady=(8, 2))

        btn_frame = ttk.Frame(main)
        btn_frame.grid(row=9, column=0, columnspan=3, sticky="ew", pady=8)
        self.send_btn = ttk.Button(
            btn_frame, text="仅发送验证码", command=self.start_send_code, width=15
        )
        self.send_btn.pack(side=tk.LEFT, padx=(0, 8))
        self.login_btn = ttk.Button(
            btn_frame, text="登录", command=self.start_login, width=15
        )
        self.login_btn.pack(side=tk.LEFT, padx=(0, 8))
        ttk.Button(btn_frame, text="清空日志", command=self.clear_log, width=12).pack(
            side=tk.LEFT
        )

        ttk.Label(main, text="运行日志").grid(row=10, column=0, columnspan=3, sticky="w")
        self.log_text = tk.Text(main, height=12, wrap=tk.WORD, font=("Consolas", 10))
        self.log_text.grid(row=11, column=0, columnspan=3, sticky="nsew", pady=(4, 0))
        scrollbar = ttk.Scrollbar(
            main, orient=tk.VERTICAL, command=self.log_text.yview
        )
        scrollbar.grid(row=11, column=3, sticky="ns")
        self.log_text.configure(yscrollcommand=scrollbar.set)

        main.columnconfigure(1, weight=1)
        main.rowconfigure(11, weight=1)

    # ---------------- 队列通信 ----------------
    def _poll(self) -> None:
        while True:
            try:
                item = self.q.get_nowait()
            except queue.Empty:
                break
            kind = item[0]
            if kind == "log":
                self._append_log(item[1])
            elif kind == "status":
                self.status_var.set(item[1])
                self.status_label.configure(foreground=item[2])
            elif kind == "busy":
                self._set_busy(item[1])
        self.root.after(80, self._poll)

    def _append_log(self, text: str) -> None:
        self.log_text.insert(tk.END, text + "\n")
        self.log_text.see(tk.END)

    def log(self, text: str) -> None:
        self.q.put(("log", text))

    def _status(self, text: str, color: str = "#333333") -> None:
        self.q.put(("status", text, color))

    def clear_log(self) -> None:
        self.log_text.delete("1.0", tk.END)

    def _set_busy(self, busy: bool) -> None:
        self.busy = busy
        state = tk.DISABLED if busy else tk.NORMAL
        self.login_btn.configure(state=state)
        self.send_btn.configure(state=state)

    def _choose_cookie_path(self) -> None:
        path = filedialog.asksaveasfilename(
            title="Cookie 保存位置",
            defaultextension=".json",
            filetypes=[("JSON 文件", "*.json"), ("所有文件", "*.*")],
            initialfile=self.cookie_var.get() or "doubao_cookies.json",
        )
        if path:
            self.cookie_var.set(path)

    # ---------------- 业务逻辑 ----------------
    def _make_client(self) -> DoubaoLogin:
        proxy = self.proxy_var.get().strip()
        proxies = {"http": proxy, "https": proxy} if proxy else None
        return DoubaoLogin(timeout=20.0, proxies=proxies)

    def _validate_phone(self) -> str | None:
        raw = self.phone_var.get().strip()
        try:
            return normalize_mobile(raw)
        except ValueError as exc:
            messagebox.showerror("输入错误", str(exc))
            return None

    def _validate_code(self) -> str | None:
        code = self.code_var.get().strip()
        if len(code) != 6 or not code.isdigit():
            messagebox.showerror("输入错误", "验证码应为 6 位数字")
            return None
        return code

    def start_send_code(self) -> None:
        if self.busy:
            return
        if not self._validate_phone():
            return
        self._set_busy(True)
        self._status("正在发送验证码…", "#1a5fb4")
        threading.Thread(target=self._send_worker, daemon=True).start()

    def _send_worker(self) -> None:
        phone = self.phone_var.get().strip()
        try:
            client = self._make_client()
            self.log("[步骤] 初始化会话并获取 csrf token…")
            client.init_session()
            info = client.send_code(phone)
            retry = info.get("retry_time", "?")
            self.log(f"[成功] 验证码已发送，重发等待 {retry} 秒")
            self._status("验证码已发送", "#0a7d28")
        except CaptchaRequired as exc:
            self.log(f"[失败] 需要先完成验证：{exc}")
            if exc.desc_url:
                self.log(f"[提示] 验证地址：{exc.desc_url}")
            self._status("需要额外验证", "#c01c28")
        except (LoginError, ValueError, Exception) as exc:
            self.log(f"[失败] {exc}")
            self._status("发送失败", "#c01c28")
        finally:
            self.q.put(("busy", False))

    def start_login(self) -> None:
        if self.busy:
            return
        if not self._validate_phone():
            return
        if not self._validate_code():
            return
        self._set_busy(True)
        self._status("正在登录…", "#1a5fb4")
        threading.Thread(target=self._login_worker, daemon=True).start()

    def _login_worker(self) -> None:
        phone = self.phone_var.get().strip()
        code = self.code_var.get().strip()
        index = int(self.index_var.get())
        cookie_path = Path(self.cookie_var.get().strip() or "doubao_cookies.json")
        try:
            client = self._make_client()
            self.log("[步骤] 初始化会话并获取 csrf token…")
            user = client.login(
                phone,
                code,
                account_index=index,
                send_code=self.send_first_var.get(),
                log=self.log,
            )
            client.save_cookies(cookie_path)
            selected = user.get("_selected_account") or {}
            name = (
                user.get("name")
                or user.get("screen_name")
                or selected.get("name")
                or user.get("user_id_str", "")
            )
            self.log(f"[成功] 已登录：{name}")
            self.log(f"[成功] Cookie 已保存：{cookie_path.resolve()}")
            self._status("登录成功", "#0a7d28")
        except CaptchaRequired as exc:
            self.log(f"[失败] 需要额外验证：{exc}")
            if exc.desc_url:
                self.log(f"[提示] 验证地址：{exc.desc_url}")
            self._status("需要额外验证", "#c01c28")
        except (LoginError, ValueError, Exception) as exc:
            self.log(f"[失败] {exc}")
            self._status("登录失败", "#c01c28")
        finally:
            self.q.put(("busy", False))


def main() -> None:
    root = tk.Tk()
    LoginApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
