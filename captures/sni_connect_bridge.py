"""SNI / Host -> HTTP CONNECT bridge for transparent interception.

Listens on 127.0.0.1:8443 (TLS) and 127.0.0.1:9080 (plain HTTP).
Forwards to mitmproxy regular HTTP proxy at 127.0.0.1:8888.
"""

import socket
import threading

PROXY_HOST = "127.0.0.1"
PROXY_PORT = 8888


def parse_sni(data: bytes):
    try:
        if len(data) < 9 or data[0] != 0x16:
            return None
        rec_len = int.from_bytes(data[3:5], "big")
        hs = data[5:5 + rec_len]
        if not hs or hs[0] != 0x01:
            return None
        hs_len = int.from_bytes(hs[1:4], "big")
        body = hs[4:4 + hs_len]
        i = 2 + 32
        sid_len = body[i]
        i += 1 + sid_len
        cs_len = int.from_bytes(body[i:i + 2], "big")
        i += 2 + cs_len
        comp_len = body[i]
        i += 1 + comp_len
        ext_len = int.from_bytes(body[i:i + 2], "big")
        i += 2
        end = min(i + ext_len, len(body))
        while i < end:
            etype = int.from_bytes(body[i:i + 2], "big")
            i += 2
            elen = int.from_bytes(body[i:i + 2], "big")
            i += 2
            edata = body[i:i + elen]
            i += elen
            if etype == 0x0000 and len(edata) >= 5:
                list_len = int.from_bytes(edata[0:2], "big")
                p = 2
                while p < list_len + 2 and p < len(edata):
                    name_type = edata[p]
                    p += 1
                    name_len = int.from_bytes(edata[p:p + 2], "big")
                    p += 2
                    if name_type == 0:
                        return edata[p:p + name_len].decode("utf-8", "ignore")
                    p += name_len
    except Exception:
        return None
    return None


def relay(src, dst):
    try:
        while True:
            chunk = src.recv(65536)
            if not chunk:
                break
            dst.sendall(chunk)
    except Exception:
        pass
    try:
        dst.shutdown(socket.SHUT_WR)
    except Exception:
        pass


def handle_tls(client):
    data = b""
    client.settimeout(10)
    host = None
    while len(data) < 65536:
        try:
            chunk = client.recv(16384)
        except socket.timeout:
            break
        if not chunk:
            break
        data += chunk
        host = parse_sni(data)
        if host:
            break
    if not host:
        print("[TLS] no SNI, closing")
        client.close()
        return
    print(f"[TLS] CONNECT {host}:443", flush=True)
    upstream = socket.create_connection((PROXY_HOST, PROXY_PORT), timeout=10)
    upstream.sendall(
        f"CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n".encode()
    )
    resp = b""
    while b"\r\n\r\n" not in resp:
        part = upstream.recv(4096)
        if not part:
            break
        resp += part
    if b" 200 " not in resp.split(b"\r\n", 1)[0]:
        print(f"[TLS] proxy rejected: {resp[:200]!r}", flush=True)
        client.close()
        upstream.close()
        return
    upstream.sendall(data)
    client.settimeout(None)
    t1 = threading.Thread(target=relay, args=(client, upstream), daemon=True)
    t2 = threading.Thread(target=relay, args=(upstream, client), daemon=True)
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    client.close()
    upstream.close()


def handle_http(client):
    data = b""
    client.settimeout(10)
    while b"\r\n\r\n" not in data and len(data) < 65536:
        try:
            chunk = client.recv(16384)
        except socket.timeout:
            break
        if not chunk:
            break
        data += chunk
    if not data:
        client.close()
        return
    head, sep, rest = data.partition(b"\r\n\r\n")
    lines = head.split(b"\r\n")
    parts = lines[0].split(b" ", 2)
    if len(parts) < 3:
        client.close()
        return
    method, target, version = parts
    host = b""
    for line in lines[1:]:
        if line.lower().startswith(b"host:"):
            host = line.split(b":", 1)[1].strip()
            break
    if host and not target.startswith(b"http"):
        target = b"http://" + host + target
    lines[0] = method + b" " + target + b" " + version
    print(f"[HTTP] {method.decode()} {target.decode(errors='ignore')[:120]}", flush=True)
    upstream = socket.create_connection((PROXY_HOST, PROXY_PORT), timeout=10)
    upstream.sendall(b"\r\n".join(lines) + b"\r\n\r\n" + rest)
    client.settimeout(None)
    t1 = threading.Thread(target=relay, args=(client, upstream), daemon=True)
    t2 = threading.Thread(target=relay, args=(upstream, client), daemon=True)
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    client.close()
    upstream.close()


def serve(port, handler):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", port))
    srv.listen(128)
    print(f"[bridge] listening on 127.0.0.1:{port}", flush=True)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handler, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    threading.Thread(target=serve, args=(8443, handle_tls), daemon=True).start()
    serve(9080, handle_http)
