"""Run an independent, loopback-only Mihomo. Output anonymous routes, never proxy settings."""
import concurrent.futures
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time


def bind_private_job():
    """Assign this helper before spawn. A hard exit closes the sole job handle."""
    import ctypes as ct
    from ctypes import wintypes as wt

    class BasicLimits(ct.Structure):
        _fields_ = [
            ("process_time", ct.c_int64), ("job_time", ct.c_int64),
            ("flags", wt.DWORD), ("min_set", ct.c_size_t), ("max_set", ct.c_size_t),
            ("active", wt.DWORD), ("affinity", ct.c_size_t),
            ("priority", wt.DWORD), ("scheduling", wt.DWORD),
        ]

    class ExtendedLimits(ct.Structure):
        _fields_ = [
            ("basic", BasicLimits), ("io", ct.c_uint64 * 6),
            ("memory_limits_and_peaks", ct.c_size_t * 4),
        ]

    kernel = ct.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateJobObjectW
    create.argtypes, create.restype = [ct.c_void_p, wt.LPCWSTR], wt.HANDLE
    configure = kernel.SetInformationJobObject
    configure.argtypes = [wt.HANDLE, ct.c_int, ct.c_void_p, wt.DWORD]
    configure.restype = wt.BOOL
    assign = kernel.AssignProcessToJobObject
    assign.argtypes, assign.restype = [wt.HANDLE, wt.HANDLE], wt.BOOL
    job = create(None, None)
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    # JobObjectExtendedLimitInformation = 9. -1 is GetCurrentProcess().
    if not job or not configure(job, 9, ct.byref(limits), ct.sizeof(limits)) or not assign(job, -1):
        raise ct.WinError(ct.get_last_error())
    # The unnamed, non-inheritable handle stays open until this helper exits.
    return job


def core_environment(work):
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR") if k in os.environ}
    env.update(TEMP=work, TMP=work, HOME=work, USERPROFILE=work, APPDATA=work, LOCALAPPDATA=work)
    return env


def watch_parent(stop):
    # EOF also arrives if Node dies during startup, a blocked write or a TLS probe.
    try:
        os.read(sys.stdin.fileno(), 1)
    except OSError:
        pass
    finally:
        stop.set()
    # If cleanup itself stalls, process exit triggers automatic job teardown.
    time.sleep(6)
    os._exit(2)


def candidates(config):
    nodes = list(config.get("proxies") or [])
    for provider in (config.get("proxy-providers") or {}).values():
        if provider.get("type") == "inline":
            nodes.extend(provider.get("payload") or [])
    seen = set()
    for item in nodes:
        if not isinstance(item, dict) or item.get("type") not in (
                "ss", "vmess", "vless", "trojan", "anytls", "hysteria2", "tuic"):
            continue
        if any(item.get(k) for k in ("dialer-proxy", "plugin", "interface-name", "routing-mark")):
            continue
        if any(word in str(item.get("name", "")) for word in ("剩余", "流量", "到期", "官网", "套餐")):
            continue
        key = (item.get("server"), item.get("port"), item["type"])
        if not key[0] or not key[1] or key in seen:
            continue
        seen.add(key)
        yield dict(item, name=f"route-{len(seen)}", udp=False)
        if len(seen) >= 80:
            break


def isolated_config(nodes, ports):
    return {
        "mode": "rule", "log-level": "silent", "allow-lan": False,
        "profile": {"store-selected": False, "store-fake-ip": False},
        "proxies": nodes, "rules": ["MATCH,REJECT"],
        "listeners": [
            {"name": f"upload-{i}", "type": "http", "listen": "127.0.0.1",
             "port": port, "proxy": node["name"]}
            for i, (node, port) in enumerate(zip(nodes, ports, strict=True))
        ],
    }


def handshake(pair, context, stop):
    index, port = pair
    host = "uploads.github.com"
    if stop.is_set():
        return None
    try:
        start = time.monotonic()
        with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
            sock.sendall(f"CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n".encode())
            data = b""
            while b"\r\n\r\n" not in data and len(data) < 4096:
                if stop.is_set() or time.monotonic() - start > 5:
                    return None
                block = sock.recv(1024)
                if not block:
                    return None
                data += block
            if not data.startswith((b"HTTP/1.1 200 ", b"HTTP/1.0 200 ")):
                return None
            with context.wrap_socket(sock, server_hostname=host):
                return {"node": index, "port": str(port), "tlsMs": round((time.monotonic() - start) * 1000)}
    except OSError:
        return None


def serve():
    if sys.platform != "win32":
        return
    bind_private_job()  # Fail closed if job assignment is unavailable.
    stop = threading.Event()
    threading.Thread(target=watch_parent, args=(stop,), daemon=True).start()
    import yaml
    default = Path(os.environ.get("APPDATA", "")) / "io.github.clash-verge-rev.clash-verge-rev" / "clash-verge.yaml"
    profile = Path(os.environ.get("CODEXPP_UPLOAD_PROFILE", default))
    exe = Path(os.environ.get("CODEXPP_MIHOMO", r"D:\Clash Verge\verge-mihomo.exe"))
    if not profile.is_absolute() or not profile.is_file() or not exe.is_absolute() or not exe.is_file():
        return
    nodes = list(candidates(yaml.safe_load(profile.read_bytes())))
    if not nodes or stop.is_set():
        return
    sockets = []
    try:
        for _ in nodes:
            sock = socket.socket()
            sockets.append(sock)
            sock.bind(("127.0.0.1", 0))
        ports = [s.getsockname()[1] for s in sockets]
    finally:
        for sock in sockets:
            sock.close()
    payload = json.dumps(isolated_config(nodes, ports)).encode()
    with tempfile.TemporaryDirectory(prefix="codexpp-upload-") as work:
        # -f - reads the config through stdin. No credentials in argv, logs or config files.
        with subprocess.Popen([str(exe), "-d", work, "-f", "-"], cwd=work,
                              env=core_environment(work), close_fds=True,
                              stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as core:
            try:
                core.stdin.write(payload)
                core.stdin.close()
                for _ in range(60):
                    if stop.is_set() or core.poll() is not None:
                        return
                    try:
                        with socket.create_connection(("127.0.0.1", ports[0]), timeout=0.1):
                            break
                    except OSError:
                        stop.wait(0.1)
                else:
                    return
                context = ssl.create_default_context()
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                    results = pool.map(lambda pair: handshake(pair, context, stop), enumerate(ports, 1))
                    live = sorted(filter(None, results), key=lambda r: r["tlsMs"])
                if stop.is_set() or not live or core.poll() is not None:
                    return
                print(json.dumps({"total": len(nodes), "live": len(live), "routes": live[:6]}), flush=True)
                while not stop.wait(0.25):
                    if core.poll() is not None:
                        return
            finally:
                if core.poll() is None:
                    core.terminate()
                    core.wait(timeout=3)


if __name__ == "__main__":
    try:
        serve()
    except Exception:
        # Parser errors can contain secrets from the input profile.
        sys.exit(1)
