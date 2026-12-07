#!/usr/bin/env python3
"""
Hysteria Realm Server Deployment Script

This script automates the deployment of hysteria-realm-server on a Linux VPS.
It handles:
- Downloading the release binary (with SHA-256 verification) or building from source
- Generating TLS certificates (self-signed with SAN, or Let's Encrypt)
- Creating a hardened systemd service
- Configuring the firewall (ufw/firewalld)
- Generating client configuration

Usage:
    sudo python3 deploy_hysteria_realm.py --port 7777 --metrics-port 0 --no-firewall

Nginx:
    location /v1/ {
    proxy_pass https://127.0.0.1:7777/v1/;
    proxy_redirect off;
    proxy_set_header Host $host;
    proxy_ssl_server_name on;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Server $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    }

Options:
    --domain DOMAIN          Domain name for TLS cert (enables Let's Encrypt)
    --email EMAIL            Email for Let's Encrypt registration
    --token TOKEN            Shared bearer token (reused from existing config if omitted)
    --port PORT              Listen port (default: 8443)
    --metrics-port PORT      Metrics port (default: 9090, 0 to disable)
    --metrics-bind ADDR      Metrics bind address (default: 127.0.0.1)
    --max-realms N           Max total realms (default: 65536)
    --max-realms-per-ip N    Max realms per IP (default: 33)
    --realm-pattern REGEX    Realm name pattern (default: ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$)
    --install-dir DIR        Installation directory (default: /opt/hysteria-realm)
    --config-dir DIR         Configuration directory (default: /etc/hysteria-realm)
    --user USER              Service user (default: hysteria-realm)
    --server-version TAG     Pin a specific release tag (default: latest)
    --upgrade                Re-download the binary even if already installed
    --force-cert             Regenerate the self-signed certificate
    --regenerate-token       Generate a new shared token instead of reusing the old one
    --udp                    Also open the listen port for UDP (QUIC)
    --no-firewall            Skip firewall configuration
    --no-systemd             Skip systemd service creation
    --output FILE            Write the client configuration to FILE
    --dry-run                Print actions without executing or modifying anything
    --uninstall              Remove deployment
    --yes                    Skip the uninstall confirmation prompt
    --verbose                Show executed commands and tracebacks
    --quiet                  Only print errors and the final summary
    --no-color               Disable ANSI colors
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import platform
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import traceback
from pathlib import Path
from typing import Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

__version__ = "2.0.0"

DEFAULT_INSTALL_DIR = "/opt/hysteria-realm"
DEFAULT_CONFIG_DIR = "/etc/hysteria-realm"
DEFAULT_LOG_DIR = "/var/log/hysteria-realm"
DEFAULT_STATE_DIR = "/var/lib/hysteria-realm"
SERVICE_NAME = "hysteria-realm"
GITHUB_REPO = "HyNetworks/hysteria-realm-server"
CERT_HOOK_PATH = Path("/usr/local/sbin/hysteria-realm-cert-hook")
SELF_SIGNED_DAYS = 825
USER_AGENT = "hysteria-realm-deploy/2.0"


class ConfigError(RuntimeError):
    """Invalid or unsupported configuration."""


class CommandError(RuntimeError):
    """A required external command failed or is missing."""


class Colors:
    RED = "\033[0;31m"
    GREEN = "\033[0;32m"
    YELLOW = "\033[1;33m"
    BLUE = "\033[0;34m"
    CYAN = "\033[0;36m"
    MAGENTA = "\033[0;35m"
    NC = "\033[0m"  # No Color


class Logger:
    """Small logger: stdout for progress, stderr for warnings/errors."""

    def __init__(self) -> None:
        self.color = False
        self.quiet = False
        self.verbose = False

    def configure(self, color: bool, quiet: bool, verbose: bool) -> None:
        self.color = color
        self.quiet = quiet
        self.verbose = verbose

    def _tag(self, color: str, label: str) -> str:
        if self.color:
            return f"{color}[{label}]{Colors.NC}"
        return f"[{label}]"

    def info(self, msg: str) -> None:
        if not self.quiet:
            print(f"{self._tag(Colors.GREEN, 'INFO')} {msg}")

    def ok(self, msg: str) -> None:
        if not self.quiet:
            print(f"{self._tag(Colors.GREEN, 'OK')} {msg}")

    def warn(self, msg: str) -> None:
        print(f"{self._tag(Colors.YELLOW, 'WARN')} {msg}", file=sys.stderr)

    def error(self, msg: str) -> None:
        print(f"{self._tag(Colors.RED, 'ERROR')} {msg}", file=sys.stderr)

    def debug(self, msg: str) -> None:
        if self.verbose:
            print(f"{self._tag(Colors.BLUE, 'DEBUG')} {msg}", file=sys.stderr)

    def dry(self, msg: str) -> None:
        if not self.quiet:
            print(f"{self._tag(Colors.MAGENTA, 'DRY')} {msg}")

    def step(self, msg: str) -> None:
        if self.quiet:
            return
        if self.color:
            print(f"\n{Colors.CYAN}=== {msg} ==={Colors.NC}")
        else:
            print(f"\n=== {msg} ===")

    def raw(self, msg: str) -> None:
        if not self.quiet:
            print(msg)

    def paint(self, text: str, color: str) -> str:
        return f"{color}{text}{Colors.NC}" if self.color else text


log = Logger()


def parse_env_file(path: Path) -> dict[str, str]:
    """Parse a systemd EnvironmentFile (KEY=VALUE, # comments)."""
    values: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return values
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key] = value
    return values


def is_loopback_addr(addr: str) -> bool:
    """True for 127.0.0.0/8, ::1 and friends. Hostnames count as public."""
    try:
        return ipaddress.ip_address(addr).is_loopback
    except ValueError:
        return False


class DeploymentConfig:
    def __init__(self, args: argparse.Namespace):
        self.domain: Optional[str] = args.domain
        self.email: Optional[str] = args.email
        self.port: int = args.port
        self.metrics_port: int = args.metrics_port
        self.metrics_bind: str = args.metrics_bind
        self.max_realms: int = args.max_realms
        self.max_realms_per_ip: int = args.max_realms_per_ip
        self.realm_pattern: str = args.realm_pattern
        self.install_dir: Path = Path(args.install_dir)
        self.config_dir: Path = Path(args.config_dir)
        self.user: str = args.user
        self.no_firewall: bool = args.no_firewall
        self.no_systemd: bool = args.no_systemd
        self.dry_run: bool = args.dry_run
        self.uninstall: bool = args.uninstall
        self.upgrade: bool = args.upgrade
        self.force_cert: bool = args.force_cert
        self.regenerate_token: bool = args.regenerate_token
        self.open_udp: bool = args.udp
        self.output: Optional[Path] = Path(args.output) if args.output else None
        self.assume_yes: bool = args.yes
        self.version: Optional[str] = args.server_version
        self.token_provided: bool = bool(args.token)

        # Paths and identifiers
        self.binary_name = "hysteria-realm-server"
        self.binary_path = self.install_dir / self.binary_name
        self.cert_dir = self.config_dir / "certs"
        self.env_path = self.config_dir / "environment"
        self.service_name = SERVICE_NAME
        self.service_path = Path(f"/etc/systemd/system/{self.service_name}.service")
        self.log_dir = Path(DEFAULT_LOG_DIR)
        self.state_dir = Path(DEFAULT_STATE_DIR)
        self.cert_hook_path = CERT_HOOK_PATH
        self.release_url = f"https://api.github.com/repos/{GITHUB_REPO}/releases"

        # Derived
        self.use_letsencrypt = bool(self.domain and self.email)
        self.listen_addr = f":{self.port}"
        self.metrics_listen = (
            f"{self.metrics_bind}:{self.metrics_port}" if self.metrics_port > 0 else ""
        )

        self.token = self._resolve_token(args)

    @staticmethod
    def _generate_token() -> str:
        return secrets.token_urlsafe(32)

    def _resolve_token(self, args: argparse.Namespace) -> str:
        if args.token:
            return args.token
        if self.regenerate_token:
            return self._generate_token()
        existing = parse_env_file(self.config_dir / "environment").get(
            "HYSTERIA_REALM_TOKEN", ""
        )
        if existing:
            log.info(f"Reusing existing token from {self.config_dir / 'environment'}")
            log.info("Use --regenerate-token to issue a new one")
            return existing
        return self._generate_token()

    def get_cert_paths(self) -> Tuple[Path, Path]:
        """Paths the service reads. Let's Encrypt files are copied here by a hook."""
        if self.use_letsencrypt:
            return self.cert_dir / "fullchain.pem", self.cert_dir / "privkey.pem"
        return self.cert_dir / "server.pem", self.cert_dir / "server.key"

    @property
    def metrics_public(self) -> bool:
        """True when the metrics endpoint would be reachable from outside."""
        if self.metrics_port <= 0:
            return False
        return not is_loopback_addr(self.metrics_bind)

    @staticmethod
    def _is_posix_absolute(path: Path) -> bool:
        """Validate against Linux semantics even when previewing on another OS."""
        return str(path).replace("\\", "/").startswith("/")

    @staticmethod
    def _posix_depth(path: Path) -> int:
        parts = str(path).replace("\\", "/").split("/")
        return len([part for part in parts if part])

    def validate(self) -> None:
        if not 1 <= self.port <= 65535:
            raise ConfigError(f"--port must be between 1 and 65535 (got {self.port})")
        if not 0 <= self.metrics_port <= 65535:
            raise ConfigError(
                f"--metrics-port must be between 0 and 65535 (got {self.metrics_port})"
            )
        if self.metrics_port and self.metrics_port == self.port:
            raise ConfigError("--metrics-port must differ from --port")
        if self.max_realms < 1:
            raise ConfigError("--max-realms must be at least 1")
        if self.max_realms_per_ip < 1:
            raise ConfigError("--max-realms-per-ip must be at least 1")
        if self.max_realms_per_ip > self.max_realms:
            raise ConfigError("--max-realms-per-ip cannot exceed --max-realms")
        try:
            re.compile(self.realm_pattern)
        except re.error as exc:
            raise ConfigError(f"--realm-pattern is not a valid regex: {exc}") from None
        if not self._is_posix_absolute(self.install_dir):
            raise ConfigError("--install-dir must be an absolute path")
        if not self._is_posix_absolute(self.config_dir):
            raise ConfigError("--config-dir must be an absolute path")
        if self._posix_depth(self.install_dir) < 1:
            raise ConfigError("--install-dir must not be the filesystem root")
        if self._posix_depth(self.config_dir) < 1:
            raise ConfigError("--config-dir must not be the filesystem root")
        if self.install_dir == self.config_dir:
            raise ConfigError("--install-dir and --config-dir must differ")
        if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", self.user):
            raise ConfigError(f"Invalid service user name: {self.user!r}")
        if bool(self.domain) != bool(self.email):
            raise ConfigError("--domain and --email must be used together")
        if self.domain and not re.fullmatch(
            r"(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}",
            self.domain,
        ):
            raise ConfigError(f"Invalid domain name: {self.domain!r}")
        if self.email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", self.email):
            raise ConfigError(f"Invalid email address: {self.email!r}")
        if self.regenerate_token and self.token_provided:
            raise ConfigError("--token and --regenerate-token are mutually exclusive")
        self._validate_env_value("--token", self.token)
        self._validate_env_value("--realm-pattern", self.realm_pattern)
        if re.search(r"\s", self.token):
            raise ConfigError("--token must not contain whitespace")
        if not self.metrics_bind:
            raise ConfigError("--metrics-bind must not be empty")
        if not re.fullmatch(r"[A-Za-z0-9._:\-]+", self.metrics_bind):
            raise ConfigError(f"Invalid --metrics-bind address: {self.metrics_bind!r}")

    @staticmethod
    def _validate_env_value(name: str, value: str) -> None:
        """systemd EnvironmentFile is line based; reject values that would break it."""
        if not value:
            raise ConfigError(f"{name} must not be empty")
        if any(ch in value for ch in "\r\n"):
            raise ConfigError(f"{name} must not contain newlines")
        if value != value.strip():
            raise ConfigError(f"{name} must not start or end with whitespace")


class Deployer:
    def __init__(self, config: DeploymentConfig):
        self.cfg = config
        self.arch = self._detect_arch()
        self._public_ip: Optional[str] = None
        self._public_ip_checked = False

    # ------------------------------------------------------------------ utils

    def _detect_arch(self) -> str:
        machine = platform.machine().lower()
        if machine in ("x86_64", "amd64"):
            return "amd64"
        if machine in ("aarch64", "arm64"):
            return "arm64"
        raise ConfigError(
            f"Unsupported architecture: {machine} (supported: x86_64, aarch64)"
        )

    def run(
        self,
        cmd: list[str],
        check: bool = True,
        capture: bool = False,
        cwd: Optional[Path] = None,
        timeout: Optional[int] = None,
        env: Optional[dict[str, str]] = None,
    ) -> subprocess.CompletedProcess:
        """Execute a command with dry-run, timeout and error handling."""
        argv = [str(part) for part in cmd]
        pretty = shlex.join(argv)
        if self.cfg.dry_run:
            log.dry(pretty)
            return subprocess.CompletedProcess(argv, 0, "", "")

        log.debug(f"Running: {pretty}")
        try:
            return subprocess.run(
                argv,
                check=check,
                text=True,
                cwd=str(cwd) if cwd else None,
                timeout=timeout,
                env=env,
                capture_output=capture,
            )
        except FileNotFoundError:
            raise CommandError(f"Required command not found: {argv[0]}") from None
        except subprocess.TimeoutExpired:
            raise CommandError(f"Command timed out after {timeout}s: {pretty}") from None
        except subprocess.CalledProcessError as exc:
            log.error(f"Command failed (exit {exc.returncode}): {pretty}")
            for label in ("stdout", "stderr"):
                text = getattr(exc, label, None)
                if text and text.strip():
                    for line in text.strip().splitlines():
                        log.error(f"  {label}: {line}")
            raise

    def mkdir(
        self,
        path: Path,
        mode: int = 0o750,
        owner: str = "root",
        group: Optional[str] = None,
    ) -> None:
        if self.cfg.dry_run:
            log.dry(f"mkdir -p {path} (mode {mode:04o}, {owner}:{group or owner})")
            return
        os.makedirs(path, exist_ok=True)
        os.chmod(path, mode)
        self.chown(path, owner, group or owner)

    def chown(self, path: Path, owner: str, group: Optional[str] = None) -> None:
        if self.cfg.dry_run:
            return
        try:
            if group:
                shutil.chown(path, owner, group)
            else:
                shutil.chown(path, owner)
        except LookupError:
            # Group missing (odd useradd setups): fall back to the primary group.
            self.run(["chown", f"{owner}:", str(path)])

    def write_file(
        self,
        path: Path,
        content: str,
        mode: int = 0o640,
        owner: str = "root",
        group: Optional[str] = None,
    ) -> None:
        if self.cfg.dry_run:
            log.dry(f"write {path} (mode {mode:04o}, {owner}:{group or owner})")
            return
        os.makedirs(path.parent, exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
        os.chmod(path, mode)
        self.chown(path, owner, group)

    def remove(self, path: Path, recursive: bool = False) -> None:
        if self.cfg.dry_run:
            log.dry(f"remove {path}{' (recursive)' if recursive else ''}")
            return
        if not path.exists() and not path.is_symlink():
            return
        if recursive and path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()

    @staticmethod
    def _safe_to_delete(path: Path) -> None:
        resolved = path.resolve()
        protected = {
            candidate.resolve()
            for candidate in (
                Path("/"),
                Path("/etc"),
                Path("/usr"),
                Path("/var"),
                Path("/opt"),
                Path("/home"),
                Path("/root"),
                Path("/srv"),
                Path("/tmp"),
            )
        }
        if resolved in protected or len(resolved.parts) < 2:
            raise ConfigError(f"Refusing to delete unsafe path: {resolved}")

    # ------------------------------------------------------------- prereqs

    def check_root(self) -> None:
        if self.cfg.dry_run:
            log.debug("Skipping root check for --dry-run")
            return
        if hasattr(os, "geteuid") and os.geteuid() != 0:
            raise ConfigError("This script must be run as root (use sudo)")

    def preflight(self) -> None:
        if not sys.platform.startswith("linux"):
            message = "This script only supports Linux (systemd, ufw/firewalld)"
            if self.cfg.dry_run:
                log.warn(f"{message}; continuing because --dry-run is set")
            else:
                raise ConfigError(message)
        if self.cfg.dry_run:
            return

        required = ["chown", "chmod", "useradd", "userdel"]
        if not self.cfg.no_systemd:
            required.append("systemctl")
        if not self.cfg.use_letsencrypt:
            required.append("openssl")
        missing = [tool for tool in required if shutil.which(tool) is None]
        if missing:
            raise ConfigError("Missing required commands: " + ", ".join(missing))

        if not self.cfg.no_systemd and self._port_in_use(self.cfg.port):
            active = self.run(
                ["systemctl", "is-active", "--quiet", self.cfg.service_name],
                check=False,
                timeout=30,
            )
            if active.returncode != 0:
                log.warn(
                    f"Port {self.cfg.port} is already in use by another process"
                )

    def _port_in_use(self, port: int) -> bool:
        if shutil.which("ss") is None:
            return False
        result = self.run(["ss", "-H", "-lnt"], capture=True, check=False, timeout=30)
        ports = {int(match) for match in re.findall(r":(\d+)\s", result.stdout or "")}
        return port in ports

    @property
    def public_ip(self) -> Optional[str]:
        if not self._public_ip_checked:
            self._public_ip_checked = True
            self._public_ip = self._detect_public_ip()
        return self._public_ip

    def _detect_public_ip(self) -> Optional[str]:
        if self.cfg.dry_run:
            return None
        providers = ("https://api.ipify.org", "https://ifconfig.me/ip")
        for url in providers:
            try:
                request = Request(url, headers={"User-Agent": USER_AGENT})
                with urlopen(request, timeout=5) as response:
                    value = response.read().decode().strip()
                if value:
                    return value
            except (OSError, HTTPError, URLError, ValueError):
                continue
        return None

    @property
    def server_address(self) -> str:
        return self.cfg.domain or self.public_ip or "YOUR_VPS_IP"

    # -------------------------------------------------------------- binary

    def _github_headers(self) -> dict[str, str]:
        headers = {
            "User-Agent": USER_AGENT,
            "Accept": "application/vnd.github+json",
        }
        token = os.environ.get("GITHUB_TOKEN")
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def get_release_info(self) -> dict:
        if self.cfg.version:
            url = f"{self.cfg.release_url}/tags/{self.cfg.version}"
        else:
            url = f"{self.cfg.release_url}/latest"
        log.debug(f"GET {url}")
        try:
            with urlopen(Request(url, headers=self._github_headers()), timeout=30) as resp:
                return json.load(resp)
        except HTTPError as exc:
            if exc.code == 403:
                raise CommandError(
                    "GitHub API rate limit hit (60 requests/hour unauthenticated). "
                    "Set GITHUB_TOKEN or retry later."
                ) from None
            if exc.code == 404:
                raise CommandError(
                    f"Release not found: {self.cfg.version or 'latest'} in {GITHUB_REPO}"
                ) from None
            raise CommandError(f"GitHub API error {exc.code}: {exc.reason}") from None
        except (URLError, OSError) as exc:
            raise CommandError(f"Cannot reach GitHub: {exc}") from None

    def _select_asset(self, release: dict) -> dict:
        want = f"hysteria-realm-server-linux-{self.arch}"
        assets = release.get("assets") or []
        for asset in assets:
            if asset.get("name") == want:
                return asset
        for asset in assets:
            name = asset.get("name", "")
            if f"linux-{self.arch}" in name:
                log.warn(f"Using fallback asset: {name}")
                return asset
        available = ", ".join(a.get("name", "?") for a in assets) or "(none)"
        raise CommandError(f"Could not find asset {want}. Available: {available}")

    def _download_file(self, asset: dict, dest: Path) -> None:
        url = asset["browser_download_url"]
        log.info(f"Downloading {asset.get('name', url)}")
        request = Request(url, headers=self._github_headers())
        with urlopen(request, timeout=60) as response, open(dest, "wb") as out:
            try:
                total = int(response.headers.get("Content-Length") or 0)
            except (TypeError, ValueError):
                total = 0
            received = 0
            last_pct = -1
            while True:
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                received += len(chunk)
                if total:
                    pct = received * 100 // total
                    if pct >= last_pct + 20:
                        last_pct = pct
                        log.info(
                            f"  {pct}% ({received / 1048576:.1f} / "
                            f"{total / 1048576:.1f} MiB)"
                        )
        log.info(f"Downloaded {received / 1048576:.1f} MiB")

    def _verify_checksum(self, asset: dict, path: Path) -> None:
        digest = str(asset.get("digest") or "")
        if not digest.startswith("sha256:"):
            log.warn(
                "Release asset has no SHA-256 digest; skipping integrity verification"
            )
            return
        expected = digest.split(":", 1)[1].lower()
        hasher = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                hasher.update(chunk)
        actual = hasher.hexdigest()
        if actual != expected:
            raise CommandError(
                f"SHA-256 mismatch for {asset.get('name')} "
                f"(expected {expected}, got {actual}); refusing to install"
            )
        log.ok("SHA-256 checksum verified")

    def download_binary(self) -> Path:
        log.step("Downloading hysteria-realm-server binary")
        if self.cfg.dry_run:
            log.dry(
                f"download {self.arch} release "
                f"{self.cfg.version or '(latest)'} -> {self.cfg.binary_path}"
            )
            return self.cfg.binary_path

        release = self.get_release_info()
        log.info(f"Release: {release.get('tag_name', 'unknown')}")
        asset = self._select_asset(release)

        tmp_path: Optional[Path] = None
        try:
            with tempfile.NamedTemporaryFile(
                delete=False, suffix=".tmp", prefix="hysteria-realm-"
            ) as tmp:
                tmp_path = Path(tmp.name)
            self._download_file(asset, tmp_path)
            self._verify_checksum(asset, tmp_path)
            os.chmod(tmp_path, 0o755)

            self.mkdir(self.cfg.install_dir, mode=0o755, owner="root", group="root")
            shutil.move(str(tmp_path), str(self.cfg.binary_path))
            tmp_path = None
            self.chown(self.cfg.binary_path, "root", "root")
            os.chmod(self.cfg.binary_path, 0o755)
        finally:
            if tmp_path is not None and tmp_path.exists():
                tmp_path.unlink()

        log.ok(f"Binary installed: {self.cfg.binary_path}")
        return self.cfg.binary_path

    def build_from_source(self) -> Path:
        log.step("Building from source")
        if self.cfg.dry_run:
            log.dry(f"build from source -> {self.cfg.binary_path}")
            return self.cfg.binary_path

        for tool in ("git", "go"):
            if shutil.which(tool) is None:
                raise CommandError(
                    f"{tool} is not installed; install it or retry the download later"
                )

        clone_cmd = [
            "git",
            "clone",
            "--depth",
            "1",
            f"https://github.com/{GITHUB_REPO}.git",
        ]
        if self.cfg.version:
            clone_cmd += ["--branch", self.cfg.version]

        with tempfile.TemporaryDirectory(prefix="hysteria-realm-build-") as tmpdir:
            source = Path(tmpdir) / "src"
            self.run(clone_cmd + [str(source)], timeout=600)
            output = Path(tmpdir) / self.cfg.binary_name
            self.run(
                [
                    "go",
                    "build",
                    "-trimpath",
                    "-ldflags=-s -w",
                    "-o",
                    str(output),
                    ".",
                ],
                cwd=source,
                timeout=1800,
            )
            os.chmod(output, 0o755)
            self.mkdir(self.cfg.install_dir, mode=0o755, owner="root", group="root")
            shutil.move(str(output), str(self.cfg.binary_path))
            self.chown(self.cfg.binary_path, "root", "root")

        log.ok(f"Binary built: {self.cfg.binary_path}")
        return self.cfg.binary_path

    def ensure_binary(self) -> None:
        binary = self.cfg.binary_path
        if binary.exists() and not self.cfg.upgrade:
            if not os.access(binary, os.X_OK):
                log.warn(f"{binary} is not executable; fixing permissions")
                if not self.cfg.dry_run:
                    os.chmod(binary, 0o755)
            log.info(f"Binary already installed: {binary} (use --upgrade to update)")
            return

        try:
            self.download_binary()
        except (CommandError, HTTPError, URLError, OSError) as exc:
            log.warn(f"Download failed: {exc}")
            log.warn("Falling back to building from source (requires git + go)")
            self.build_from_source()

    # ---------------------------------------------------------- user/dirs

    def create_user(self) -> None:
        log.step("Creating system user")
        if self.cfg.dry_run:
            log.dry(
                f"useradd --system --user-group --no-create-home {self.cfg.user} "
                "(skipped if it already exists)"
            )
            return
        exists = self.run(["id", self.cfg.user], check=False, capture=True, timeout=30)
        if exists.returncode == 0:
            log.info(f"User {self.cfg.user} already exists")
            return
        self.run(
            [
                "useradd",
                "--system",
                "--user-group",
                "--no-create-home",
                "--shell",
                "/usr/sbin/nologin",
                "--comment",
                "Hysteria Realm Server",
                self.cfg.user,
            ],
            timeout=60,
        )
        log.ok(f"Created user: {self.cfg.user}")

    def setup_directories(self) -> None:
        log.step("Setting up directories")
        targets = [
            # Programs stay root-owned; only the service group can traverse config.
            (self.cfg.install_dir, 0o755, "root", "root"),
            (self.cfg.config_dir, 0o750, "root", self.cfg.user),
            (self.cfg.cert_dir, 0o750, "root", self.cfg.user),
            (self.cfg.state_dir, 0o750, self.cfg.user, self.cfg.user),
            (self.cfg.log_dir, 0o750, self.cfg.user, self.cfg.user),
        ]
        for path, mode, owner, group in targets:
            self.mkdir(path, mode=mode, owner=owner, group=group)

    # -------------------------------------------------------- certificates

    def _cert_sans(self) -> list[str]:
        cn = self.cfg.domain or "hysteria-realm"
        sans = [f"DNS:{cn}", "DNS:localhost", "IP:127.0.0.1"]
        if self.cfg.domain and f"DNS:{self.cfg.domain}" not in sans:
            sans.append(f"DNS:{self.cfg.domain}")
        ip = self.public_ip
        if ip:
            try:
                ipaddress.ip_address(ip)
                sans.append(f"IP:{ip}")
            except ValueError:
                pass
        # Preserve order, drop duplicates.
        return list(dict.fromkeys(sans))

    def generate_self_signed_cert(self, cert_path: Path, key_path: Path) -> None:
        log.step("Generating self-signed TLS certificate")
        cn = self.cfg.domain or "hysteria-realm"
        sans = self._cert_sans()

        if self.cfg.dry_run:
            log.dry(
                f"openssl req -x509 (CN={cn}, SAN={','.join(sans)}) "
                f"-> {cert_path}, {key_path}"
            )
            return

        self.mkdir(cert_path.parent, mode=0o750, owner="root", group=self.cfg.user)
        config = textwrap.dedent(
            f"""\
            [req]
            distinguished_name = dn
            x509_extensions = v3_req
            prompt = no

            [dn]
            CN = {cn}

            [v3_req]
            basicConstraints = critical, CA:FALSE
            keyUsage = critical, digitalSignature
            extendedKeyUsage = serverAuth
            subjectAltName = {",".join(sans)}
            """
        )

        with tempfile.TemporaryDirectory(prefix="hysteria-realm-cert-") as tmpdir:
            config_path = Path(tmpdir) / "openssl.cnf"
            config_path.write_text(config, encoding="utf-8", newline="\n")
            self.run(
                [
                    "openssl",
                    "req",
                    "-x509",
                    "-newkey",
                    "ec",
                    "-pkeyopt",
                    "ec_paramgen_curve:prime256v1",
                    "-nodes",
                    "-sha256",
                    "-days",
                    str(SELF_SIGNED_DAYS),
                    "-keyout",
                    str(key_path),
                    "-out",
                    str(cert_path),
                    "-config",
                    str(config_path),
                ],
                timeout=120,
            )

        os.chmod(key_path, 0o640)
        os.chmod(cert_path, 0o644)
        self.chown(key_path, "root", self.cfg.user)
        self.chown(cert_path, "root", "root")
        log.ok(f"Certificate: {cert_path}")
        log.ok(f"Private key: {key_path}")

    def _firewall_backend(self) -> Optional[str]:
        if shutil.which("ufw"):
            return "ufw"
        if shutil.which("firewall-cmd"):
            return "firewalld"
        return None

    def _fw_open(self, port: int, proto: str = "tcp") -> None:
        backend = self._firewall_backend()
        if backend == "ufw":
            self.run(["ufw", "allow", f"{port}/{proto}"], check=False, timeout=60)
        elif backend == "firewalld":
            self.run(
                ["firewall-cmd", "--permanent", "--add-port", f"{port}/{proto}"],
                check=False,
                timeout=60,
            )
            self.run(["firewall-cmd", "--reload"], check=False, timeout=60)
        else:
            log.warn(f"No firewall tool found; port {port}/{proto} not opened")

    def _fw_close(self, port: int, proto: str = "tcp") -> None:
        backend = self._firewall_backend()
        if backend == "ufw":
            self.run(["ufw", "delete", "allow", f"{port}/{proto}"], check=False, timeout=60)
        elif backend == "firewalld":
            self.run(
                ["firewall-cmd", "--permanent", "--remove-port", f"{port}/{proto}"],
                check=False,
                timeout=60,
            )
            self.run(["firewall-cmd", "--reload"], check=False, timeout=60)

    def _cert_hook_script(self) -> str:
        return textwrap.dedent(
            f"""\
            #!/bin/sh
            # Copies the Let's Encrypt certificate into the service config dir and
            # restarts the service. Installed by deploy_hysteria_realm.py.
            set -eu
            LIVE="/etc/letsencrypt/live/{self.cfg.domain}"
            DEST="{self.cfg.cert_dir}"
            install -d -m 0750 -o root -g {self.cfg.user} "$DEST"
            install -m 0644 -o root -g root "$LIVE/fullchain.pem" "$DEST/fullchain.pem"
            install -m 0640 -o root -g {self.cfg.user} "$LIVE/privkey.pem" "$DEST/privkey.pem"
            if command -v systemctl >/dev/null 2>&1; then
                systemctl try-restart {self.cfg.service_name} || true
            fi
            """
        )

    def _install_packages(self, packages: list[str]) -> None:
        if self.cfg.dry_run:
            log.dry(f"install packages: {' '.join(packages)}")
            return
        env = {**os.environ, "DEBIAN_FRONTEND": "noninteractive"}
        if shutil.which("apt-get"):
            self.run(["apt-get", "update"], timeout=900, env=env)
            self.run(["apt-get", "install", "-y", *packages], timeout=900, env=env)
        elif shutil.which("dnf"):
            self.run(["dnf", "install", "-y", *packages], timeout=900, env=env)
        elif shutil.which("yum"):
            self.run(["yum", "install", "-y", *packages], timeout=900, env=env)
        else:
            raise ConfigError(
                "No supported package manager (apt-get/dnf/yum); "
                f"install manually: {' '.join(packages)}"
            )

    def setup_letsencrypt(self, cert_path: Path, key_path: Path) -> None:
        log.step("Setting up Let's Encrypt certificate")

        if not shutil.which("certbot"):
            log.info("Installing certbot...")
            self._install_packages(["certbot"])

        # A renewal hook copies the certificate somewhere the service user can read.
        self.write_file(
            self.cfg.cert_hook_path, self._cert_hook_script(), mode=0o755,
            owner="root", group="root",
        )

        if self.cfg.dry_run:
            log.dry("stop any web server on port 80 (nginx/apache2/httpd), then restore it")
            log.dry(
                f"certbot certonly --standalone --agree-tos --email "
                f"{self.cfg.email} -d {self.cfg.domain} "
                f"--deploy-hook {self.cfg.cert_hook_path}"
            )
            log.dry(f"run {self.cfg.cert_hook_path} to install the certificate")
            return

        # Remember which web servers we stop so they are always restored.
        stopped: list[str] = []
        opened_http = False
        web_servers = ("nginx", "apache2", "httpd")
        try:
            for service in web_servers:
                active = self.run(
                    ["systemctl", "is-active", "--quiet", service],
                    check=False,
                    capture=True,
                    timeout=30,
                )
                if active.returncode == 0:
                    log.info(f"Temporarily stopping {service} (port 80 is required)")
                    self.run(["systemctl", "stop", service], check=False, timeout=120)
                    stopped.append(service)

            if self._port_in_use(80):
                raise ConfigError(
                    "Port 80 is still in use; certbot --standalone cannot complete "
                    "the HTTP challenge. Free port 80 or use a DNS challenge."
                )

            if not self.cfg.no_firewall and self._firewall_backend():
                self._fw_open(80, "tcp")
                opened_http = True

            self.run(
                [
                    "certbot",
                    "certonly",
                    "--standalone",
                    "--non-interactive",
                    "--agree-tos",
                    "--email",
                    self.cfg.email or "",
                    "-d",
                    self.cfg.domain or "",
                    "--deploy-hook",
                    str(self.cfg.cert_hook_path),
                ],
                timeout=600,
            )

            # --deploy-hook only fires on renewal, so run the hook once now.
            self.run([str(self.cfg.cert_hook_path)], check=False, timeout=120)

            if not self.cfg.dry_run and not (cert_path.exists() and key_path.exists()):
                raise CommandError(
                    f"certbot reported success but {cert_path} or {key_path} is missing"
                )
            log.ok(f"Let's Encrypt certificate installed for {self.cfg.domain}")
            log.info("Renewals run via certbot.timer and the installed deploy hook")
        finally:
            if opened_http:
                self._fw_close(80, "tcp")
            for service in stopped:
                log.info(f"Restarting {service}")
                self.run(["systemctl", "start", service], check=False, timeout=120)

    def setup_certificates(self) -> Tuple[Path, Path]:
        cert_path, key_path = self.cfg.get_cert_paths()
        if self.cfg.use_letsencrypt:
            self.setup_letsencrypt(cert_path, key_path)
        elif cert_path.exists() and key_path.exists() and not self.cfg.force_cert:
            log.info(f"Keeping existing self-signed certificate: {cert_path}")
            log.info("Use --force-cert to regenerate it")
        else:
            self.generate_self_signed_cert(cert_path, key_path)
        return cert_path, key_path

    # -------------------------------------------------------------- config

    def generate_config(self, cert_path: Path, key_path: Path) -> Path:
        log.step("Generating configuration")
        config_path = self.cfg.env_path
        lines = [
            "# Hysteria Realm Server Configuration",
            "# Generated by deploy_hysteria_realm.py -- do not edit by hand.",
            "",
            f"HYSTERIA_REALM_LISTEN={self.cfg.listen_addr}",
            f"HYSTERIA_REALM_TOKEN={self.cfg.token}",
            f"HYSTERIA_REALM_CERT={cert_path}",
            f"HYSTERIA_REALM_KEY={key_path}",
            "HYSTERIA_REALM_DEBUG=false",
            f"HYSTERIA_REALM_MAX_REALMS={self.cfg.max_realms}",
            f"HYSTERIA_REALM_MAX_REALMS_PER_IP={self.cfg.max_realms_per_ip}",
            f"HYSTERIA_REALM_REALM_NAME_PATTERN={self.cfg.realm_pattern}",
        ]
        if self.cfg.metrics_listen:
            lines.append(f"HYSTERIA_REALM_METRICS_LISTEN={self.cfg.metrics_listen}")
        content = "\n".join(lines) + "\n"

        if self.cfg.dry_run:
            log.raw(content)
        # systemd reads EnvironmentFile as root; the service never needs to.
        self.write_file(config_path, content, mode=0o600, owner="root", group="root")
        log.ok(f"Configuration written to {config_path}")
        return config_path

    def create_systemd_service(self) -> None:
        if self.cfg.no_systemd:
            log.info("Skipping systemd service (--no-systemd)")
            return

        log.step("Creating systemd service")
        if self.cfg.port < 1024:
            capabilities = textwrap.dedent(
                """\
                # Capabilities (required for a privileged port)
                AmbientCapabilities=CAP_NET_BIND_SERVICE
                CapabilityBoundingSet=CAP_NET_BIND_SERVICE
                """
            )
        else:
            capabilities = "CapabilityBoundingSet=\n"

        service_content = textwrap.dedent(
            f"""\
            [Unit]
            Description=Hysteria Realm Server
            Documentation=https://github.com/{GITHUB_REPO}
            After=network.target network-online.target
            Wants=network-online.target
            StartLimitIntervalSec=60
            StartLimitBurst=3

            [Service]
            Type=simple
            User={self.cfg.user}
            Group={self.cfg.user}
            EnvironmentFile={self.cfg.env_path}
            ExecStart={self.cfg.binary_path}
            Restart=on-failure
            RestartSec=5
            TimeoutStopSec=10

            # systemd owns these directories, so they stay writable with ProtectSystem=strict
            StateDirectory={self.cfg.state_dir.name}
            StateDirectoryMode=0750
            LogsDirectory={self.cfg.log_dir.name}
            LogsDirectoryMode=0750
            ReadWritePaths={self.cfg.state_dir} {self.cfg.log_dir}

            # Sandboxing
            UMask=0077
            NoNewPrivileges=yes
            PrivateTmp=yes
            PrivateDevices=yes
            ProtectSystem=strict
            ProtectHome=yes
            ProtectKernelTunables=yes
            ProtectKernelModules=yes
            ProtectControlGroups=yes
            ProtectClock=yes
            ProtectHostname=yes
            RestrictNamespaces=yes
            RestrictRealtime=yes
            RestrictSUIDSGID=yes
            LockPersonality=yes
            MemoryDenyWriteExecute=yes
            RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
            SystemCallFilter=@system-service
            SystemCallErrorNumber=EPERM

            @@CAPABILITIES@@# Resource limits
            LimitNOFILE=65536
            LimitNPROC=4096

            # Logging
            StandardOutput=journal
            StandardError=journal
            SyslogIdentifier={self.cfg.service_name}

            [Install]
            WantedBy=multi-user.target
            """
        ).replace("@@CAPABILITIES@@", capabilities)

        if self.cfg.dry_run:
            log.raw(service_content)
        self.write_file(
            self.cfg.service_path, service_content, mode=0o644,
            owner="root", group="root",
        )
        self.run(["systemctl", "daemon-reload"], timeout=120)
        self.run(["systemctl", "enable", self.cfg.service_name], timeout=120)
        log.ok(f"Systemd service created: {self.cfg.service_path}")

    # ------------------------------------------------------------ firewall

    def configure_firewall(self) -> None:
        if self.cfg.no_firewall:
            log.info("Skipping firewall configuration (--no-firewall)")
            return

        log.step("Configuring firewall")
        backend = self._firewall_backend()

        if backend == "ufw":
            log.info("Configuring UFW...")
            status = self.run(
                ["ufw", "status"], capture=True, check=False, timeout=60
            ).stdout or ""

            # Never enable UFW before SSH is allowed: that locks out the session.
            if "OpenSSH" not in status and "22/tcp" not in status:
                log.info("Allowing SSH before enabling UFW")
                self.run(["ufw", "allow", "OpenSSH"], check=False, timeout=60)

            self._fw_open(self.cfg.port, "tcp")
            if self.cfg.open_udp:
                self._fw_open(self.cfg.port, "udp")
            if self.cfg.metrics_public:
                self._fw_open(self.cfg.metrics_port, "tcp")

            if "Status: active" not in status:
                log.warn("Enabling UFW (this changes the system firewall policy)")
                self.run(["ufw", "--force", "enable"], check=False, timeout=120)
        elif backend == "firewalld":
            log.info("Configuring firewalld...")
            self.run(
                ["firewall-cmd", "--permanent", "--add-service=ssh"],
                check=False,
                timeout=60,
            )
            self._fw_open(self.cfg.port, "tcp")
            if self.cfg.open_udp:
                self._fw_open(self.cfg.port, "udp")
            if self.cfg.metrics_public:
                self._fw_open(self.cfg.metrics_port, "tcp")
            self.run(["firewall-cmd", "--reload"], check=False, timeout=60)
        else:
            ports = f"TCP {self.cfg.port}"
            if self.cfg.open_udp:
                ports += f", UDP {self.cfg.port}"
            if self.cfg.metrics_public:
                ports += f", TCP {self.cfg.metrics_port} (metrics)"
            log.warn("No supported firewall found (ufw/firewalld); skipping")
            log.warn(f"Open these ports manually: {ports}")

        if backend:
            log.warn(
                "Cloud provider security groups (AWS/Aliyun/GCP) must also allow these ports"
            )

    # ------------------------------------------------------------- service

    def start_service(self) -> None:
        if self.cfg.no_systemd:
            log.info("Skipping service start (--no-systemd)")
            return

        log.step("Starting service")
        # restart (not start) so an upgraded binary is actually picked up
        self.run(
            ["systemctl", "restart", self.cfg.service_name], check=False, timeout=120
        )

        healthy = False
        for _ in range(20):
            result = self.run(
                ["systemctl", "is-active", "--quiet", self.cfg.service_name],
                check=False,
                capture=True,
                timeout=30,
            )
            if result.returncode == 0:
                healthy = True
                break
            time.sleep(0.5)

        if not healthy:
            journal = self.run(
                ["journalctl", "-u", self.cfg.service_name, "-n", "50", "--no-pager"],
                check=False,
                capture=True,
                timeout=60,
            )
            if journal.stdout:
                log.raw(journal.stdout.strip())
            raise CommandError(
                f"{self.cfg.service_name} failed to start; see logs above"
            )

        log.ok("Service started successfully")

    # ------------------------------------------------------------- summary

    def generate_client_config(self) -> str:
        address = self.server_address
        metrics = ""
        if self.cfg.metrics_port > 0:
            host = "127.0.0.1" if not self.cfg.metrics_public else address
            metrics = (
                f"\n# Metrics (local only unless --metrics-bind is public):\n"
                f"# curl http://{host}:{self.cfg.metrics_port}/metrics\n"
            )
        return textwrap.dedent(
            f"""\
            # Hysteria Realm Client Configuration
            # Server: {address}:{self.cfg.port}
            # Token:  {self.cfg.token}

            # For Hysteria 2 client (hysteria.yaml):
            hysteria:
              realm:
                enabled: true
                server: "{address}:{self.cfg.port}"
                token: "{self.cfg.token}"
                # If using a self-signed cert, you may need:
                # insecure: true
                # Or provide the certificate:
                # ca: "{self.cfg.cert_dir / 'server.pem' if not self.cfg.use_letsencrypt else '/path/to/ca.pem'}"

            # For CLI usage:
            # export HYSTERIA_REALM_SERVER="{address}:{self.cfg.port}"
            # export HYSTERIA_REALM_TOKEN="{self.cfg.token}"

            # Realm name must match: {self.cfg.realm_pattern}
            # Example realm name: my-realm-1
            """
        ) + metrics

    def write_client_config(self) -> None:
        if not self.cfg.output:
            return
        content = self.generate_client_config()
        # Hand the file to the invoking user when running via sudo.
        owner = os.environ.get("SUDO_USER") or "root"
        self.write_file(self.cfg.output, content, mode=0o600, owner=owner)
        log.ok(f"Client configuration written to {self.cfg.output}")

    def print_summary(self, cert_path: Path, key_path: Path) -> None:
        address = self.server_address
        tls = "Let's Encrypt" if self.cfg.use_letsencrypt else "Self-signed"
        title = "Hysteria Realm Server Deployment Complete!"
        if self.cfg.dry_run:
            title = "DRY RUN complete - nothing was changed"
        border = "=" * 60

        print(log.paint(f"\n{border}\n  {title}\n{border}\n", Colors.GREEN))

        print(log.paint("Server Information:", Colors.CYAN))
        print(f"  Address:     {address}:{self.cfg.port}")
        print(f"  Token:       {self.cfg.token}")
        print(f"  TLS:         {tls}")
        print(f"  Cert:        {cert_path}")
        print(f"  Key:         {key_path}")
        print(f"  Config:      {self.cfg.env_path}")
        if self.cfg.metrics_port > 0:
            metrics_host = self.cfg.metrics_bind
            if metrics_host in ("", "0.0.0.0", "::"):
                metrics_host = address
            print(
                f"  Metrics:     http://{metrics_host}:{self.cfg.metrics_port}/metrics"
            )

        if self.cfg.no_systemd:
            print(log.paint("\nRun manually:", Colors.CYAN))
            print(f"  set -a; . {self.cfg.env_path}; set +a")
            print(f"  sudo -u {self.cfg.user} {self.cfg.binary_path}")
        else:
            print(log.paint("\nService Management:", Colors.CYAN))
            print(f"  Start:   systemctl start {self.cfg.service_name}")
            print(f"  Stop:    systemctl stop {self.cfg.service_name}")
            print(f"  Restart: systemctl restart {self.cfg.service_name}")
            print(f"  Status:  systemctl status {self.cfg.service_name}")
            print(f"  Logs:    journalctl -u {self.cfg.service_name} -f")

        print(log.paint("\nClient Configuration:", Colors.CYAN))
        print(self.generate_client_config())

        print(log.paint("Security Notes:", Colors.CYAN))
        print("  - Token is shared between all realms (single-token model)")
        print(f"  - Max realms per IP: {self.cfg.max_realms_per_ip}")
        print(f"  - Realm name pattern: {self.cfg.realm_pattern}")
        print(f"  - Service runs as unprivileged user: {self.cfg.user}")
        print("  - systemd hardening enabled (ProtectSystem=strict, no new privs, ...)")
        if self.cfg.metrics_public:
            print(
                f"  - Metrics are exposed on {self.cfg.metrics_bind}:"
                f"{self.cfg.metrics_port} (public!)"
            )

        if not self.cfg.use_letsencrypt:
            print(
                log.paint(
                    "\nWARNING: Using a self-signed certificate.", Colors.YELLOW
                )
            )
            print("  Clients must either:")
            print("  1. Use 'insecure: true' in the client config")
            print(f"  2. Trust the certificate: {cert_path}")

    # ----------------------------------------------------------- uninstall

    def _confirm_uninstall(self) -> None:
        if self.cfg.dry_run or self.cfg.assume_yes:
            return
        if not sys.stdin.isatty():
            log.warn("Non-interactive shell: proceeding with uninstall")
            return
        prompt = (
            f"Remove {self.cfg.service_name}, {self.cfg.install_dir} and "
            f"{self.cfg.config_dir}? [y/N] "
        )
        answer = input(prompt).strip().lower()
        if answer not in ("y", "yes"):
            raise ConfigError("Uninstall cancelled")

    def _installed_ports(self) -> list[Tuple[int, str]]:
        env = parse_env_file(self.cfg.env_path)
        ports: list[Tuple[int, str]] = []

        listen = env.get("HYSTERIA_REALM_LISTEN", "")
        match = re.search(r":(\d+)$", listen)
        if match:
            ports.append((int(match.group(1)), "tcp"))
        if self.cfg.open_udp and ports:
            ports.append((ports[0][0], "udp"))

        metrics = env.get("HYSTERIA_REALM_METRICS_LISTEN", "")
        match = re.search(r":(\d+)$", metrics)
        if match:
            bind = metrics[: match.start()]
            if not is_loopback_addr(bind or "0.0.0.0"):
                ports.append((int(match.group(1)), "tcp"))
        return ports

    def uninstall(self) -> None:
        log.step("Uninstalling Hysteria Realm Server")
        self.check_root()
        self._confirm_uninstall()
        ports = self._installed_ports()

        self.run(["systemctl", "stop", self.cfg.service_name], check=False, timeout=120)
        self.run(["systemctl", "disable", self.cfg.service_name], check=False, timeout=120)

        if self.cfg.service_path.exists():
            self.remove(self.cfg.service_path)
            self.run(["systemctl", "daemon-reload"], check=False, timeout=120)

        self.remove(self.cfg.cert_hook_path)

        targets = [
            (self.cfg.install_dir, True),
            (self.cfg.config_dir, True),
            (self.cfg.log_dir, True),
            (self.cfg.state_dir, True),
        ]
        for path, recursive in targets:
            self._safe_to_delete(path)
            if path.exists():
                self.remove(path, recursive=recursive)
                log.ok(f"Removed {path}")

        self.run(["userdel", self.cfg.user], check=False, timeout=60)

        for port, proto in ports:
            self._fw_close(port, proto)
        if ports:
            log.info("Firewall rules for the removed deployment were closed")

        log.ok("Uninstall complete")

    # --------------------------------------------------------------- deploy

    def deploy(self) -> None:
        if self.cfg.uninstall:
            self.uninstall()
            return

        self.check_root()
        self.preflight()

        log.step("Starting Hysteria Realm Server Deployment")
        if self.cfg.dry_run:
            log.warn("DRY RUN: no changes will be made to this system")
        log.info(f"Install directory: {self.cfg.install_dir}")
        log.info(f"Config directory:  {self.cfg.config_dir}")
        log.info(f"Service user:      {self.cfg.user}")
        log.info(f"Listen port:       {self.cfg.port}")
        tls_label = "Let's Encrypt" if self.cfg.use_letsencrypt else "self-signed"
        log.info(f"TLS:               {tls_label}")

        self.ensure_binary()
        self.create_user()
        self.setup_directories()
        cert_path, key_path = self.setup_certificates()
        self.generate_config(cert_path, key_path)
        self.create_systemd_service()
        self.configure_firewall()
        self.start_service()
        self.write_client_config()
        self.print_summary(cert_path, key_path)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Deploy Hysteria Realm Server on a Linux VPS",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=textwrap.dedent(
            """\
            Examples:
              # Basic deployment with a self-signed certificate
              sudo python3 deploy_hysteria_realm.py

              # With Let's Encrypt (domain must point at this VPS, port 80 free)
              sudo python3 deploy_hysteria_realm.py --domain realm.example.com --email admin@example.com

              # Custom port and token
              sudo python3 deploy_hysteria_realm.py --port 9443 --token my-secret-token

              # Preview without touching the system
              python3 deploy_hysteria_realm.py --dry-run

              # Uninstall
              sudo python3 deploy_hysteria_realm.py --uninstall --yes
            """
        ),
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument("--domain", help="Domain name for the Let's Encrypt certificate")
    parser.add_argument("--email", help="Email for Let's Encrypt registration")
    parser.add_argument(
        "--token", help="Shared bearer token (reused from existing config if omitted)"
    )
    parser.add_argument("--port", type=int, default=8443, help="Listen port (default: 8443)")
    parser.add_argument(
        "--metrics-port",
        type=int,
        default=9090,
        help="Metrics port (default: 9090, 0 to disable)",
    )
    parser.add_argument(
        "--metrics-bind",
        default="127.0.0.1",
        help="Metrics bind address (default: 127.0.0.1, use 0.0.0.0 to expose)",
    )
    parser.add_argument(
        "--max-realms", type=int, default=65536, help="Max total realms (default: 65536)"
    )
    parser.add_argument(
        "--max-realms-per-ip",
        type=int,
        default=33,
        help="Max realms per IP (default: 33)",
    )
    parser.add_argument(
        "--realm-pattern",
        default=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
        help="Realm name regex pattern",
    )
    parser.add_argument(
        "--install-dir", default=DEFAULT_INSTALL_DIR, help="Installation directory"
    )
    parser.add_argument(
        "--config-dir", default=DEFAULT_CONFIG_DIR, help="Configuration directory"
    )
    parser.add_argument("--user", default=SERVICE_NAME, help="Service user")
    parser.add_argument(
        "--server-version",
        help="Pin a specific release tag instead of the latest release",
    )
    parser.add_argument(
        "--upgrade", action="store_true", help="Re-download the binary if already installed"
    )
    parser.add_argument(
        "--force-cert",
        action="store_true",
        help="Regenerate the self-signed certificate",
    )
    parser.add_argument(
        "--regenerate-token",
        action="store_true",
        help="Generate a new token instead of reusing the existing one",
    )
    parser.add_argument(
        "--udp",
        action="store_true",
        help="Also open the listen port for UDP (needed for QUIC)",
    )
    parser.add_argument(
        "--no-firewall", action="store_true", help="Skip firewall configuration"
    )
    parser.add_argument(
        "--no-systemd", action="store_true", help="Skip systemd service creation"
    )
    parser.add_argument(
        "--output", help="Write the generated client configuration to this file"
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print actions without executing or modifying anything",
    )
    parser.add_argument("--uninstall", action="store_true", help="Remove the deployment")
    parser.add_argument(
        "--yes", action="store_true", help="Skip the uninstall confirmation prompt"
    )
    parser.add_argument(
        "--verbose", action="store_true", help="Show executed commands and tracebacks"
    )
    parser.add_argument(
        "--quiet", action="store_true", help="Only print errors and the final summary"
    )
    parser.add_argument("--no-color", action="store_true", help="Disable ANSI colors")
    return parser


def main(argv: Optional[list[str]] = None) -> int:
    if sys.version_info < (3, 9):
        print("Python 3.9 or higher is required", file=sys.stderr)
        return 1

    args = build_parser().parse_args(argv)
    log.configure(
        color=(
            not args.no_color
            and not os.environ.get("NO_COLOR")
            and sys.stdout.isatty()
        ),
        quiet=args.quiet,
        verbose=args.verbose,
    )

    try:
        config = DeploymentConfig(args)
        config.validate()
        Deployer(config).deploy()
    except KeyboardInterrupt:
        log.error("Interrupted by user")
        return 130
    except (ConfigError, CommandError) as exc:
        log.error(str(exc))
        if args.verbose:
            traceback.print_exc()
        return 1
    except subprocess.CalledProcessError:
        # run() already printed the failing command and its output.
        if args.verbose:
            traceback.print_exc()
        return 1
    except Exception as exc:  # noqa: BLE001 - top-level guard
        log.error(f"Deployment failed: {exc}")
        if args.verbose:
            traceback.print_exc()
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
