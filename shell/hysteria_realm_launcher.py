#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows one-script Hysteria 2 Realms game-port forwarder.

Invite codes are time-limited credentials encrypted for opaque sharing. Expiration
is enforced by this launcher; stop the host to revoke the Realm itself.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import random
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path
from typing import Any
from urllib.parse import quote
from urllib.request import Request, urlopen
from email.utils import parsedate_to_datetime
from datetime import datetime, timezone

# Hysteria banner shown at launcher startup.
HY2_ASCII = r"""
░█░█░█░█░█▀▀░▀█▀░█▀▀░█▀▄░▀█▀░█▀█░░░▀▀▄
░█▀█░░█░░▀▀█░░█░░█▀▀░█▀▄░░█░░█▀█░░░▄▀░
░▀░▀░░▀░░▀▀▀░░▀░░▀▀▀░▀░▀░▀▀▀░▀░▀░░░▀▀▀

a powerful, lightning fast and censorship resistant *****
"""

# ============================ User configuration ============================
# Hysteria rendezvous server settings. Project test server; keep as configured.
RENDEZVOUS_HOST = "realm.hy2.io"
RENDEZVOUS_PORT = 443
RENDEZVOUS_TOKEN = "public"
RENDEZVOUS_SCHEME = "realm"  # realm (HTTPS) or realm+http (development only)

# Executable is expected beside this script; change if needed.
HY2_EXE = "hysteria2.exe"
DATA_DIR = "hy2r_data"
# Invite-encryption passphrase: any text is accepted; use a long, hard-to-guess string.
# The host and joiners must use exactly the same text; changing it invalidates old invites.
APP_INVITE_SECRET = "cAm4dTpwj76Zab6CDS7odBAPcWu_vXM9NU4hkb6nNkcVH6q7x21YC9ubQHsxhccn"
# Client-side random loopback ports are allocated from this range.
LOCAL_PORT_MIN = 20000
LOCAL_PORT_MAX = 60000
# Set False only if you do not want a local SOCKS5 proxy alongside forwards.
ENABLE_SOCKS5 = False
SOCKS5_PORT = 1080
# Read INFO events internally to report concise startup/connection status.
# Set SHOW_HY2_DETAILS=True to print Hysteria raw log lines.
HY2_LOG_LEVEL = "info"
SHOW_HY2_DETAILS = False
# ============================================================================

# Internal invite-encryption parameters.
APP_INVITE_KEY = hashlib.sha256(APP_INVITE_SECRET.encode("utf-8")).digest()
INVITE_AAD = b"HY2E2"

# In a PyInstaller --onefile build, __file__ points inside the temporary _MEI directory.
# Resolve external files (hysteria2.exe) relative to the launcher executable instead.
SCRIPT_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
STATE_DIR = SCRIPT_DIR / DATA_DIR


def fail(message: str) -> None:
    print(f"\n错误：{message}")
    raise SystemExit(1)


def cleanup_stale_state() -> None:
    """Remove temporary host/client data left behind by an earlier crash."""
    if not STATE_DIR.is_dir():
        return
    for path in STATE_DIR.iterdir():
        if path.is_dir() and path.name.startswith(("host-", "client-")):
            try:
                shutil.rmtree(path)
            except OSError as exc:
                print(f"警告：无法清理上次运行遗留的临时目录 {path}：{exc}", flush=True)
    try:
        STATE_DIR.rmdir()  # Remove the now-empty parent; it is recreated when needed.
    except OSError:
        pass


def validate_config() -> None:
    if not isinstance(RENDEZVOUS_HOST, str) or not RENDEZVOUS_HOST.strip() or re.search(r"[\s/@?#]", RENDEZVOUS_HOST):
        fail("RENDEZVOUS_HOST 配置无效")
    if not isinstance(RENDEZVOUS_PORT, int) or isinstance(RENDEZVOUS_PORT, bool) or not 1 <= RENDEZVOUS_PORT <= 65535:
        fail("RENDEZVOUS_PORT 必须在 1–65535 之间")
    if not isinstance(RENDEZVOUS_TOKEN, str) or not RENDEZVOUS_TOKEN.strip():
        fail("RENDEZVOUS_TOKEN 不能为空")
    if RENDEZVOUS_SCHEME not in ("realm", "realm+http"):
        fail("RENDEZVOUS_SCHEME 必须是 realm 或 realm+http")
    if (not isinstance(LOCAL_PORT_MIN, int) or isinstance(LOCAL_PORT_MIN, bool)
            or not isinstance(LOCAL_PORT_MAX, int) or isinstance(LOCAL_PORT_MAX, bool)
            or not 1 <= LOCAL_PORT_MIN <= LOCAL_PORT_MAX <= 65535):
        fail("本地随机端口范围配置无效")
    if ENABLE_SOCKS5 and (not isinstance(SOCKS5_PORT, int) or isinstance(SOCKS5_PORT, bool)
                          or not 1 <= SOCKS5_PORT <= 65535):
        fail("SOCKS5_PORT 必须在 1–65535 之间")
    if HY2_LOG_LEVEL not in ("debug", "info", "warn", "error"):
        fail("HY2_LOG_LEVEL 必须是 debug、info、warn 或 error")
    if not isinstance(HY2_EXE, str) or not HY2_EXE.strip():
        fail("HY2_EXE 不能为空")


def exe_path() -> Path:
    p = SCRIPT_DIR / HY2_EXE
    if not p.is_file():
        fail(f"未找到 Hysteria 程序：{p}\n请将 hysteria2.exe 放在脚本同目录，或修改脚本顶部 HY2_EXE。")
    return p


def run_hy2_version(exe: Path) -> None:
    try:
        result = subprocess.run(
            [str(exe), "version"], cwd=SCRIPT_DIR, capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=10,
        )
    except subprocess.TimeoutExpired:
        fail("Hysteria 版本检查超时")
    except OSError as exc:
        fail(f"无法运行 Hysteria：{exc}")
    if result.returncode:
        fail("无法运行 Hysteria：" + (result.stderr.strip() or result.stdout.strip()))
    # Keep startup output short while surfacing version.
    match = re.search(r"Version:\s*(\S+)", result.stdout)
    if match:
        print(f"Hysteria 版本：{match.group(1)}")


def yaml_scalar(value: Any) -> str:
    # JSON strings/scalars are valid YAML scalars and avoid quoting/injection bugs.
    return json.dumps(value, ensure_ascii=False)


def write_yaml(path: Path, config: dict[str, Any]) -> None:
    """Serialize the limited nested Hysteria config shape without PyYAML."""
    lines: list[str] = []
    for key, value in config.items():
        if isinstance(value, dict):
            lines.append(f"{key}:")
            for subkey, subvalue in value.items():
                if isinstance(subvalue, list):
                    lines.append(f"  {subkey}:")
                    for item in subvalue:
                        lines.append(f"    - {yaml_scalar(item)}")
                else:
                    lines.append(f"  {subkey}: {yaml_scalar(subvalue)}")
        elif isinstance(value, list):
            lines.append(f"{key}:")
            for item in value:
                if not isinstance(item, dict):
                    lines.append(f"  - {yaml_scalar(item)}")
                    continue
                first = True
                for subkey, subvalue in item.items():
                    prefix = "  - " if first else "    "
                    lines.append(f"{prefix}{subkey}: {yaml_scalar(subvalue)}")
                    first = False
        else:
            lines.append(f"{key}: {yaml_scalar(value)}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def parse_ports(prompt: str) -> list[int]:
    raw = input(prompt).strip()
    if not raw:
        return []
    result: list[int] = []
    for part in raw.replace("，", ",").split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            bits = part.split("-", 1)
            if not all(x.strip().isdigit() for x in bits):
                fail(f"无效端口范围：{part}")
            start, end = (int(x.strip()) for x in bits)
            if start > end or end - start > 100:
                fail(f"端口范围无效或过大：{part}（单段最多 101 个端口）")
            values = range(start, end + 1)
        else:
            if not part.isdigit():
                fail(f"无效端口：{part}")
            values = [int(part)]
        for port in values:
            if not 1 <= port <= 65535:
                fail(f"端口必须在 1–65535：{port}")
            if port not in result:
                result.append(port)
    if len(result) > 128:
        fail("单类最多设置 128 个端口")
    return result


def collect_game_ports() -> list[dict[str, Any]]:
    print("\n输入端口、逗号列表或范围（例：25565、27015,27016、27015-27017）。")
    tcp = parse_ports("TCP（无则回车）：")
    udp = parse_ports("UDP（无则回车）：")
    mappings = [{"proto": proto, "remote_port": port} for proto, ports in (("tcp", tcp), ("udp", udp)) for port in ports]
    if not mappings:
        fail("至少需要配置一个 TCP 或 UDP 游戏端口")
    return mappings


def make_cert_and_pin(cert_path: Path, key_path: Path) -> str:
    """Create a self-signed ECDSA secp384r1 certificate and return SHA-256 pin."""
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.x509.oid import NameOID
        from datetime import timedelta
    except ImportError:
        fail("缺少 cryptography 依赖。请在命令行运行：python -m pip install cryptography")
    private_key = ec.generate_private_key(ec.SECP384R1())
    subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Hysteria Realms self-signed")])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=3650))
        .sign(private_key, hashes.SHA384())
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))
    # Hysteria pinSHA256 expects colon-separated SHA-256 fingerprint of cert DER.
    digest = cert.fingerprint(hashes.SHA256())
    return ":".join(f"{b:02X}" for b in digest)


def trusted_unix_time() -> int:
    """Read HTTPS Date headers; do not silently fall back to an untrusted local clock."""
    sources = ("https://www.bilibili.com/", "https://www.baidu.com/")
    for url in sources:
        try:
            request = Request(url, headers={"User-Agent": "Hy2R-Launcher/2", "Range": "bytes=0-0"})
            with urlopen(request, timeout=6) as response:
                value = response.headers.get("Date")
            if not value:
                continue
            parsed = parsedate_to_datetime(value)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(parsed.timestamp())
        except Exception:
            continue
    fail("无法从 HTTPS 时间源获取可信时间，请检查网络后重试")
    raise AssertionError


def choose_invite_lifetime() -> int:
    print("邀请有效期：1) 5 分钟  2) 10 分钟  3) 30 分钟  4) 1 小时  5) 自定义")
    choice = input("选择 [2]：").strip() or "2"
    preset = {"1": 5, "2": 10, "3": 30, "4": 60}
    if choice in preset:
        return preset[choice]
    if choice == "5":
        raw = input("有效期分钟数（1–1440）：").strip()
        if raw.isdigit() and 1 <= int(raw) <= 1440:
            return int(raw)
    fail("无效的邀请有效期")
    raise AssertionError


def make_invite(payload: dict[str, Any]) -> str:
    """Compress and AEAD-encrypt all invite fields for opaque sharing."""
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        fail("缺少 cryptography 依赖。请运行：python -m pip install -r requirements.txt")
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    compressed = zlib.compress(raw, level=9)
    nonce = os.urandom(12)
    ciphertext = AESGCM(APP_INVITE_KEY).encrypt(nonce, compressed, INVITE_AAD)
    token = base64.urlsafe_b64encode(nonce + ciphertext).decode("ascii").rstrip("=")
    return "HY2E2-" + token


def parse_invite(code: str) -> dict[str, Any]:
    code = re.sub(r"\s+", "", code.strip())
    if not code.startswith("HY2E2-"):
        fail("邀请格式无效")
    encoded = code[6:]
    if not encoded or len(encoded) > 12000 or not re.fullmatch(r"[A-Za-z0-9_-]+", encoded):
        fail("邀请格式无效")
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        padded = encoded + "=" * (-len(encoded) % 4)
        packed = base64.urlsafe_b64decode(padded.encode("ascii"))
        if len(packed) < 12 + 16:
            raise ValueError("invite too short")
        nonce, ciphertext = packed[:12], packed[12:]
        compressed = AESGCM(APP_INVITE_KEY).decrypt(nonce, ciphertext, INVITE_AAD)
        # Bound expansion while decompressing to reject compressed bombs.
        decoder = zlib.decompressobj()
        data = decoder.decompress(compressed, 65537)
        if len(data) > 65536 or decoder.unconsumed_tail or not decoder.eof or decoder.unused_data:
            raise ValueError("invalid or oversized payload")
        obj = json.loads(data.decode("utf-8"))
    except ImportError:
        fail("缺少 cryptography 依赖。请运行：python -m pip install -r requirements.txt")
    except Exception:
        fail("邀请无法解密或已损坏；请确认来自匹配版本的启动器")
    if not isinstance(obj, dict) or obj.get("version") != 2:
        fail("不支持的邀请版本")
    for field in ("rendezvous", "rendezvous_token", "realm_name", "auth", "pin", "mappings", "expires_at"):
        if field not in obj:
            fail(f"密钥缺少字段：{field}")
    if not isinstance(obj["rendezvous"], dict):
        fail("密钥中的牵线服务器信息无效")
    if not isinstance(obj["rendezvous_token"], str) or not obj["rendezvous_token"]:
        fail("密钥中的牵线服务器 token 无效")
    if not isinstance(obj["auth"], str) or not obj["auth"]:
        fail("密钥中的认证密码无效")
    if not isinstance(obj["pin"], str) or not re.fullmatch(r"(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}", obj["pin"]):
        fail("密钥中的证书指纹无效")
    if (not isinstance(obj["expires_at"], int) or isinstance(obj["expires_at"], bool)
            or obj["expires_at"] <= 0):
        fail("邀请有效期信息无效")
    if not isinstance(obj["mappings"], list) or not obj["mappings"]:
        fail("邀请中没有端口转发规则")
    if len(obj["mappings"]) > 256:
        fail("端口转发规则数量异常")
    if not isinstance(obj["realm_name"], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{5,63}", obj["realm_name"]):
        fail("密钥中的 Realm 名称无效")
    for mapping in obj["mappings"]:
        if not isinstance(mapping, dict):
            fail("密钥内含无效的 TCP/UDP 端口规则")
        proto, remote_port = mapping.get("proto"), mapping.get("remote_port")
        if (proto not in ("tcp", "udp") or not isinstance(remote_port, int)
                or isinstance(remote_port, bool) or not 1 <= remote_port <= 65535):
            fail("密钥内含无效的 TCP/UDP 端口规则")
    return obj


def rendezvous_uri(host: str, port: int, token: str, realm: str, scheme: str | None = None) -> str:
    scheme = scheme or RENDEZVOUS_SCHEME
    # Bracket IPv6 literals in URI authority; ordinary DNS names/IPv4 stay unchanged.
    uri_host = f"[{host}]" if ":" in host and not host.startswith("[") else host
    hostport = uri_host if port == (443 if scheme == "realm" else 80) else f"{uri_host}:{port}"
    return f"{scheme}://{quote(token, safe='')}@{hostport}/{quote(realm, safe='')}"


def generate_realm_name() -> str:
    return "hy2-" + os.urandom(16).hex()


def run_foreground(exe: Path, mode: str, config: Path) -> bool:
    """Run Hysteria; return True only when a local bind conflict merits retry."""
    command = [str(exe), mode, "--log-level", HY2_LOG_LEVEL, "-c", str(config)]
    seen: set[str] = set()
    active_peer_count = 0
    if mode == "server":
        print("\n正在启动服务端并注册牵线信息；按 Ctrl+C 可停止。", flush=True)
    else:
        print("\n正在启动客户端并连接房主；按 Ctrl+C 可停止。", flush=True)
    try:
        proc = subprocess.Popen(
            command, cwd=SCRIPT_DIR, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, encoding="utf-8",
            errors="replace", bufsize=1,
        )
    except OSError as exc:
        print(f"无法启动 Hysteria：{exc}")
        return False

    port_conflict = False
    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = re.sub(r"\x1b\[[0-9;]*m", "", raw_line).strip()
            if not line:
                continue
            lower = line.lower()
            conflict_markers = (
                "address already in use", "only one usage of each socket address",
                "eaddrinuse", "wsaeaddrinuse", "10048",
            )
            if mode == "client" and any(marker in lower for marker in conflict_markers):
                port_conflict = True
                print("检测到本地监听端口被占用，正在重新分配端口并重试……", flush=True)
                proc.terminate()
                break
            if SHOW_HY2_DETAILS:
                print(line, flush=True)
                continue
            # Only treat explicit ERROR/FATAL log levels as failures. A WARN such as
            # "TCP error" for a cancelled api.hy2.io probe is routine and is hidden.
            is_error_level = re.search(r"^\S+\s+(?:ERROR|FATAL)\s", line.upper()) is not None
            if is_error_level and "error" not in seen:
                print("Hysteria 启动或连接遇到错误；可将脚本顶部 SHOW_HY2_DETAILS 设为 True 查看详细日志。", flush=True)
                seen.add("error")
            if mode == "server":
                if "realm registered" in lower and "realm-registered" not in seen:
                    print("牵线注册成功，正在等待加入者连接。", flush=True)
                    seen.add("realm-registered")
                if "server up and running" in lower and "server-ready" not in seen:
                    print("服务端启动成功，等待加入者。", flush=True)
                    seen.add("server-ready")
                # A Realm server can serve multiple peers over its lifetime. Do not
                # put peer events in `seen`: that set is only for one-time startup notices.
                if "client connected" in lower:
                    active_peer_count += 1
                    print(f"🎉 有加入者连接成功（当前在线：{active_peer_count}）。", flush=True)
                if "client disconnected" in lower:
                    active_peer_count = max(0, active_peer_count - 1)
                    print(f"加入者已断开连接（当前在线：{active_peer_count}）。", flush=True)
            else:
                if "connected to server" in lower and "client-connected" not in seen:
                    print("🎉 已成功连接房主，游戏端口转发已就绪。", flush=True)
                    seen.add("client-connected")
                if "disconnected from server" in lower:
                    print("与房主的连接已断开。", flush=True)
        try:
            return_code = proc.wait(timeout=5 if port_conflict else None)
        except subprocess.TimeoutExpired:
            proc.kill()
            return_code = proc.wait()
        if port_conflict:
            return True
        # Treat normal signal/console-close exits as user stops, not failures.
        normal_stop_codes = {0, -2, 130, 3221225786, -1073741510}  # includes Windows STATUS_CONTROL_C_EXIT
        if return_code not in normal_stop_codes:
            print(f"Hysteria 异常退出（代码 {return_code}）。", flush=True)
        else:
            print("服务端已停止。" if mode == "server" else "客户端已停止。", flush=True)
        return False
    except KeyboardInterrupt:
        print("\n正在停止服务端..." if mode == "server" else "\n正在停止客户端...", flush=True)
        # Ctrl+C is normally delivered to both this launcher and the child.
        # Give Hysteria time to shut down cleanly before force-terminating it.
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        print("服务端已停止。" if mode == "server" else "客户端已停止。", flush=True)
        return False


def host_mode(exe: Path) -> None:
    print("\n=== 房主模式 ===")
    mappings = collect_game_ports()
    lifetime = choose_invite_lifetime()
    expires_at = trusted_unix_time() + lifetime * 60
    expires_text = datetime.fromtimestamp(expires_at, timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S %Z")
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    run_dir = Path(tempfile.mkdtemp(prefix="host-", dir=STATE_DIR))
    try:
        cert_path = run_dir / "server.crt"
        key_path = run_dir / "server.key"
        pin = make_cert_and_pin(cert_path, key_path)
        auth = base64.urlsafe_b64encode(os.urandom(32)).decode("ascii").rstrip("=")
        realm_name = generate_realm_name()
        rv = rendezvous_uri(RENDEZVOUS_HOST, RENDEZVOUS_PORT, RENDEZVOUS_TOKEN, realm_name)
        config_path = run_dir / "server.yaml"
        write_yaml(config_path, {
            "listen": rv,
            "tls": {"cert": str(cert_path), "key": str(key_path), "sniGuard": "disable"},
            "auth": {"type": "password", "password": auth},
        })
        invite = make_invite({
            "version": 2,
            "rendezvous": {"host": RENDEZVOUS_HOST, "port": RENDEZVOUS_PORT, "scheme": RENDEZVOUS_SCHEME},
            "rendezvous_token": RENDEZVOUS_TOKEN,
            "realm_name": realm_name,
            "auth": auth,
            "pin": pin,
            "mappings": mappings,
            "expires_at": expires_at,
        })
        print(f"\n邀请有效至：{expires_text}（UTC 校准）")
        print("请在有效期内将邀请 Token 发给朋友，请勿公开：\n")
        print(invite)
        run_foreground(exe, "server", config_path)
    finally:
        # Remove only this invocation's files; do not delete other runs or user data.
        try:
            shutil.rmtree(run_dir)
        except FileNotFoundError:
            pass
        except OSError as exc:
            print(f"警告：无法清理临时目录 {run_dir}：{exc}", flush=True)


def allocate_port(proto: str, used: set[tuple[str, int]]) -> int:
    socktype = socket.SOCK_STREAM if proto == "tcp" else socket.SOCK_DGRAM
    for _ in range(300):
        port = random.randint(LOCAL_PORT_MIN, LOCAL_PORT_MAX)
        if (proto, port) in used:
            continue
        s = socket.socket(socket.AF_INET, socktype)
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            continue
        finally:
            s.close()
        used.add((proto, port))
        return port
    fail("无法在配置的随机端口范围内找到可用端口")
    raise AssertionError


def join_mode(exe: Path) -> None:
    print("\n=== 加入 ===")
    code = input("粘贴房主邀请：\n> ").strip()
    invite = parse_invite(code)
    now = trusted_unix_time()
    if now >= invite["expires_at"]:
        fail("邀请已过期，请向房主索取新邀请")
    mappings: list[tuple[str, int]] = []
    for mapping in invite["mappings"]:
        proto = mapping.get("proto")
        remote_port = mapping.get("remote_port")
        if (proto not in ("tcp", "udp") or not isinstance(remote_port, int)
                or isinstance(remote_port, bool) or not 1 <= remote_port <= 65535):
            fail("密钥内含无效的 TCP/UDP 端口规则")
        mappings.append((proto, remote_port))
    realm = invite["realm_name"]
    if not isinstance(realm, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{5,63}", realm):
        fail("密钥中的 Realm 名称无效")
    rvdata = invite["rendezvous"]
    host = rvdata.get("host")
    port = rvdata.get("port")
    scheme = rvdata.get("scheme")
    if (not isinstance(host, str) or not host or len(host) > 253
            or re.search(r"[\s/@?#]", host)
            or not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535
            or scheme not in ("realm", "realm+http")):
        fail("密钥中的牵线服务器地址无效")
    server = rendezvous_uri(host, port, invite["rendezvous_token"], realm, scheme)
    client_config: dict[str, Any] = {
        "server": server,
        "auth": invite["auth"],
        "tls": {"insecure": True, "pinSHA256": invite["pin"]},
    }
    if ENABLE_SOCKS5:
        client_config["socks5"] = {"listen": f"127.0.0.1:{SOCKS5_PORT}", "disableUDP": False}
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    run_dir = Path(tempfile.mkdtemp(prefix="client-", dir=STATE_DIR))
    try:
        config_path = run_dir / "client.yaml"
        reserved: set[tuple[str, int]] = set()
        if ENABLE_SOCKS5:
            # Hysteria SOCKS5 may bind both TCP and UDP on this local port.
            reserved.update((("tcp", SOCKS5_PORT), ("udp", SOCKS5_PORT)))
        tried: set[tuple[str, int]] = set()
        max_attempts = 5
        for attempt in range(1, max_attempts + 1):
            used = reserved | tried
            tcp_rules: list[dict[str, str]] = []
            udp_rules: list[dict[str, str]] = []
            endpoint_rows: list[tuple[str, int]] = []
            for proto, remote_port in mappings:
                local_port = allocate_port(proto, used)
                rule = {"listen": f"127.0.0.1:{local_port}", "remote": f"127.0.0.1:{remote_port}"}
                if proto == "tcp":
                    tcp_rules.append(rule)
                else:
                    rule["timeout"] = "60s"
                    udp_rules.append(rule)
                endpoint_rows.append((proto.upper(), local_port))
            tried.update(used - reserved)
            attempt_config = dict(client_config)
            if tcp_rules:
                attempt_config["tcpForwarding"] = tcp_rules
            if udp_rules:
                attempt_config["udpForwarding"] = udp_rules
            write_yaml(config_path, attempt_config)
            print("\n本地连接端口：")
            for proto, local_port in endpoint_rows:
                print(f"{proto}: 127.0.0.1:{local_port}")
            if not run_foreground(exe, "client", config_path):
                break
            if attempt == max_attempts:
                print(f"已尝试 {max_attempts} 次，仍遇到端口占用；请检查本机端口或调整端口范围。", flush=True)
    finally:
        try:
            shutil.rmtree(run_dir)
        except FileNotFoundError:
            pass
        except OSError as exc:
            print(f"警告：无法清理临时目录 {run_dir}：{exc}", flush=True)


def main() -> None:
    os.chdir(SCRIPT_DIR)
    cleanup_stale_state()
    validate_config()
    exe = exe_path()
    print(HY2_ASCII)
    run_hy2_version(exe)
    print("\nRealms 游戏联机")
    choice = input("1 房主 / 2 加入：").strip()
    if choice == "1":
        host_mode(exe)
    elif choice == "2":
        join_mode(exe)
    else:
        fail("请输入 1 或 2")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已取消。")
