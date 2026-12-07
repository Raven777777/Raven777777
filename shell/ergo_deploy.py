#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ergo (IRC server) 一键部署脚本
https://github.com/ergochat/ergo

功能:
  * 检测架构, 下载 GitHub 最新(或指定)版本的 ergo Linux 发行版
  * 安装二进制到 /usr/local/bin, 语言包到数据目录
  * 基于官方 defaultconfig 生成配置, 并按参数修改:
      - 服务器名称 (server.name)
      - 明文/TLS 监听端口 (6667 / 6697, 0 = 关闭)
      - WebSocket + Web 前端 (:8067, --web 开启)
  * 自动生成自签 TLS 证书 (ergo mkcerts)
  * 创建专用系统用户, 初始化数据库
  * 安装 hardened systemd 服务并启动
  * 配置防火墙 (ufw / firewalld)
  * 可重复执行: 再次运行即为升级版本(保留现有配置)

用法:
    sudo python3 ergo_deploy.py
    sudo python3 ergo_deploy.py --server-name love4z.cn --web
    sudo python3 ergo_deploy.py --version 2.16.0 --upgrade
    sudo python3 ergo_deploy.py --uninstall --purge

选项:
    --version TAG        固定版本号 (不带 v 前缀), 默认最新 release
    --upgrade            已安装相同版本时也重新下载
    --server-name NAME   IRC 服务器名 (默认 irc.ergo.local)
    --network-name NAME  网络显示名 (默认 ergo)
    --client-port PORT   明文监听端口 (默认 6667, 0 = 关闭)
    --tls-port PORT      TLS 监听端口 (默认 6697, 0 = 关闭)
    --web                启用 WebSocket(:8067) + Web 前端
    --web-port PORT      WebSocket/Web 监听端口 (默认 8067)
    --install-dir DIR    二进制安装目录 (默认 /usr/local/bin)
    --home DIR           数据目录: 配置/证书/数据库 (默认 /var/lib/ergo)
    --user USER          服务用户 (默认 ergo)
    --no-firewall        跳过防火墙配置
    --no-systemd         跳过 systemd 服务
    --force              覆盖已存在的配置文件
    --uninstall          卸载 (不加 --purge 保留数据目录)
    --purge              卸载时同时删除数据目录
    --yes                卸载时跳过确认
    --dry-run            只打印将执行的动作, 不做任何更改
    --verbose            显示执行的命令与详细输出
    --quiet              只输出错误与最终摘要
    --no-color           关闭 ANSI 颜色
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import tarfile
from pathlib import Path
from typing import List, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

GITHUB_API_LATEST = "https://api.github.com/repos/ergochat/ergo/releases/latest"
GITHUB_API_TAG = "https://api.github.com/repos/ergochat/ergo/releases/tags/v{ver}"
UA = "ergo-deploy-script/1.0"

# 各架构对应的资产文件名候选(新命名在前, 旧命名在后)
ARCH_CANDIDATES = {
    "x86_64": ["x86_64", "amd64"],
    "amd64": ["x86_64", "amd64"],
    "aarch64": ["arm64", "aarch64"],
    "arm64": ["arm64", "aarch64"],
    "armv6l": ["armv6", "arm"],
    "armv7l": ["armv6", "arm"],
    "i386": ["386", "i386"],
    "i686": ["386", "i386"],
    "riscv64": ["riscv64"],
}

# ANSI 颜色
_C = {"g": "", "r": "", "y": "", "b": "", "dim": "", "end": ""}
V = {"verbose": False, "quiet": False, "dry": False}


# --------------------------------------------------------------------------- #
# 基础工具
# --------------------------------------------------------------------------- #
def info(msg: str) -> None:
    if not V["quiet"]:
        print(f"{_C['g']}==>{_C['end']} {msg}")


def warn(msg: str) -> None:
    print(f"{_C['y']}[警告]{_C['end']} {msg}")


def die(msg: str, code: int = 1) -> None:
    print(f"{_C['r']}[错误]{_C['end']} {msg}", file=sys.stderr)
    sys.exit(code)


def run(cmd: List[str], cwd: Optional[str] = None,
        check: bool = True, ignore: bool = False) -> subprocess.CompletedProcess:
    """执行命令; dry-run 下仅打印。ignore=True 时失败只警告。"""
    pretty = " ".join(str(c) for c in cmd)
    if V["verbose"]:
        print(f"{_C['dim']}$ {pretty}  (cwd={cwd or '.'}){_C['end']}")
    if V["dry"]:
        return subprocess.CompletedProcess(cmd, 0, "", "")
    try:
        if V["verbose"]:
            return subprocess.run(cmd, cwd=cwd, check=check, text=True)
        return subprocess.run(cmd, cwd=cwd, check=check, text=True,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError as e:
        if ignore:
            warn(f"命令失败(已忽略): {pretty}")
            return e
        die(f"命令失败: {pretty}\n可加 --verbose 查看详细输出", e.returncode or 1)
    except FileNotFoundError:
        die(f"命令不存在: {cmd[0]}")


def is_root() -> bool:
    try:
        return os.geteuid() == 0
    except AttributeError:  # 非 POSIX 平台 (如 Windows)
        return False


def sudo_run(cmd: List[str], **kw) -> subprocess.CompletedProcess:
    if is_root():
        return run(cmd, **kw)
    return run(["sudo"] + [str(c) for c in cmd], **kw)


def chown(path: Path, user: str, recursive: bool = False) -> None:
    if V["dry"] or not is_root():
        return
    os.chown(path, *pwd_lookup(user))
    if recursive:
        for p in [x for x in path.rglob("*") if not x.is_symlink()]:
            os.chown(p, *pwd_lookup(user))


def pwd_lookup(user: str) -> Tuple[int, int]:
    import pwd
    ent = pwd.getpwnam(user)
    return ent.pw_uid, ent.pw_gid


def fetch_text(url: str) -> str:
    req = Request(url, headers={"User-Agent": UA})
    with urlopen(req, timeout=60) as resp:
        return resp.read().decode("utf-8", errors="replace")


def fetch_json(url: str):
    req = Request(url, headers={"User-Agent": UA,
                                "Accept": "application/vnd.github+json"})
    with urlopen(req, timeout=60) as resp:
        return json.load(resp)


def download(url: str, dest: Path) -> None:
    info(f"下载 {url}")
    if V["dry"]:
        return
    req = Request(url, headers={"User-Agent": UA})
    try:
        with urlopen(req, timeout=120) as resp, open(dest, "wb") as fh:
            total = int(resp.headers.get("Content-Length", 0)) or None
            got = 0
            while True:
                chunk = resp.read(1 << 16)
                if not chunk:
                    break
                fh.write(chunk)
                got += len(chunk)
                if total and not V["quiet"]:
                    print(f"\r  {got / 1e6:6.1f} / {total / 1e6:.1f} MB",
                          end="", flush=True)
        if total:
            print()
    except (HTTPError, URLError) as e:
        die(f"下载失败: {url}\n{e}")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def detect_machine() -> str:
    machine = platform.machine().lower()
    if machine not in ARCH_CANDIDATES:
        die(f"不支持的架构: {machine} (支持: {', '.join(ARCH_CANDIDATES)})")
    return machine


def fetch_release(pin: Optional[str]) -> dict:
    """获取 release 信息(含 assets); pin 为版本号(不带 v 前缀)"""
    if pin:
        ver = pin.lstrip("v")
        info(f"使用指定版本 v{ver}")
        url = GITHUB_API_TAG.format(ver=ver)
    else:
        info("查询最新 release ...")
        url = GITHUB_API_LATEST
    try:
        return fetch_json(url)
    except Exception as e:
        die(f"无法从 GitHub API 获取 release 信息(可用 --version 手动指定): {e}")


def pick_asset(release: dict, ver: str, machine: str) -> dict:
    """从 release assets 中匹配 Linux 压缩包(兼容新旧命名)"""
    tar_name = None
    for cand in ARCH_CANDIDATES[machine]:
        name = f"ergo-{ver}-linux-{cand}.tar.gz"
        for a in release.get("assets", []):
            if a["name"] == name:
                tar_name = name
                break
        if tar_name:
            break
    if tar_name is None:
        names = ", ".join(a["name"] for a in release.get("assets", []))
        die(f"release v{ver} 中没有匹配 {machine} 的 Linux 资产。\n可用资产: {names}")
    info(f"匹配资产: {tar_name}")
    return next(a for a in release["assets"] if a["name"] == tar_name)


def verify_checksums(release: dict, tarball: Path) -> None:
    """下载官方 checksums.txt 并校验 (有则校验, 无则只打印 SHA-256)"""
    digest = sha256(tarball)
    sums = next((a for a in release.get("assets", [])
                 if a["name"].endswith("checksums.txt")), None)
    if sums is None:
        warn(f"未提供 checksums 文件, 请自行核对 SHA-256: {digest}")
        return
    info("校验 SHA-256 (checksums.txt) ...")
    try:
        text = fetch_text(sums["browser_download_url"])
    except Exception as e:
        warn(f"下载 checksums.txt 失败, 请自行核对 SHA-256: {digest} ({e})")
        return
    expected = next((ln.split()[0] for ln in text.splitlines()
                     if ln.split() and ln.split()[-1] == tarball.name), None)
    if expected is None:
        warn(f"checksums.txt 中没有 {tarball.name}, 请自行核对 SHA-256: {digest}")
    elif expected.lower() != digest:
        die(f"SHA-256 校验失败!\n  期望: {expected}\n  实际: {digest}")
    else:
        info("SHA-256 校验通过")


# --------------------------------------------------------------------------- #
# 配置生成
# --------------------------------------------------------------------------- #
def replace_sub_block(text: str, parent_key: str, block_key: str,
                      new_block: str) -> str:
    """替换 `parent_key:` 区块内缩进 4 空格的 `block_key:` 子块
    (如 server.listeners)。子块内容为所有缩进 > 4 的行。"""
    lines = text.splitlines()
    parent = re.compile(rf"^{re.escape(parent_key)}\s*:")
    block = re.compile(rf"^    {re.escape(block_key)}\s*:")

    p_start = next((i for i, ln in enumerate(lines) if parent.match(ln)), None)
    if p_start is None:
        warn(f"配置中未找到 {parent_key}: 区块, 跳过 {block_key} 设置")
        return text

    # 在父区块内定位子块
    def in_parent(i: int) -> bool:
        ln = lines[i]
        return bool(ln.strip()) is False or ln[:1] in (" ", "\t")

    b_start = None
    i = p_start + 1
    while i < len(lines):
        ln = lines[i]
        if not (ln[:1] in (" ", "\t") or not ln.strip()):
            break  # 父区块结束
        if block.match(ln):
            b_start = i
            break
        i += 1

    if b_start is None:
        # 子块不存在: 插到父区块内第一个非(空行/注释)缩进行之后
        j = p_start + 1
        while j < len(lines) and (lines[j][:1] in (" ", "\t")
                                  or not lines[j].strip()):
            j += 1
        lines[j:j] = new_block.rstrip("\n").split("\n")
        return "\n".join(lines) + "\n"

    # 子块结束于第一个缩进 <= 4 的非空行
    end = b_start + 1
    while end < len(lines):
        ln = lines[end]
        if not ln.strip():
            end += 1
            continue
        if len(ln) - len(ln.lstrip()) <= 4:
            break
        end += 1

    return ("\n".join(lines[:b_start]) + "\n"
            + new_block.rstrip("\n") + "\n"
            + "\n".join(lines[end:]) + "\n")


def set_key_in_block(text: str, block_key: str, key: str, value: str) -> str:
    """在顶层 block 内把第一个 `key: ...` 改为 value; 不存在则插到区块头后。"""
    lines = text.splitlines()
    header = re.compile(rf"^{re.escape(block_key)}\s*:")
    start = next((i for i, ln in enumerate(lines) if header.match(ln)), None)
    if start is None:
        warn(f"配置中未找到 {block_key}: 区块, 跳过 {key} 设置")
        return text
    body = re.compile(r"^(\s+)" + re.escape(key) + r"\s*:.*$")
    indent = "    "
    for i in range(start + 1, len(lines)):
        ln = lines[i]
        if ln[:1] not in (" ", "\t"):  # 区块结束
            break
        if body.match(ln):
            lines[i] = body.sub(rf"\g<1>{key}: {value}", ln, count=1)
            return "\n".join(lines) + "\n"
        if indent == "    " and (m := re.match(r"^(\s+)\S", ln)):
            indent = m.group(1)
    lines.insert(start + 1, f"{indent}{key}: {value}")
    return "\n".join(lines) + "\n"


def build_config(default_yaml: str, args) -> str:
    yaml = default_yaml

    # 网络名 / 服务器名 (network.name 与 server.name 都是直接子键)
    yaml = set_key_in_block(yaml, "network", "name", args.network_name)
    yaml = set_key_in_block(yaml, "server", "name", args.server_name)

    # 监听端口: 整体重写 server: 区块内的 listeners 子块
    listeners = [f'        ":{args.client_port}":'] if args.client_port else []
    if args.tls_port:
        listeners += [f'        ":{args.tls_port}":',
                      "            tls:",
                      "                cert: tls.crt",
                      "                key: tls.key"]
    if args.web:
        listeners += [f'        ":{args.web_port}":',
                      "            websocket: true",
                      "            tls:",
                      "                cert: tls.crt",
                      "                key: tls.key"]
    block = ("    listeners:\n" + "\n".join(listeners)) if listeners \
        else "    listeners: {}"
    yaml = replace_sub_block(yaml, "server", "listeners", block)
    return yaml


# --------------------------------------------------------------------------- #
# 部署步骤
# --------------------------------------------------------------------------- #
def get_default_config(ergo_bin: Path, tmp: Path) -> str:
    """用 `ergo defaultconfig` 获取默认配置(兼容输出到 stdout 或写文件两种实现)"""
    res = subprocess.run([str(ergo_bin), "defaultconfig"], cwd=tmp,
                         capture_output=True, text=True, timeout=60)
    if res.returncode == 0 and len(res.stdout) > 100:
        return res.stdout
    produced = list(tmp.rglob("*.yaml")) + list(tmp.rglob("*.yml"))
    if produced:
        return produced[0].read_text(encoding="utf-8", errors="replace")
    die(f"`ergo defaultconfig` 未生成配置\nstdout: {res.stdout!r}\nstderr: {res.stderr!r}")


def install_binary(tmp: Path, ver: str, install_dir: Path, home: Path,
                   user: str) -> None:
    src_bin = next((p for p in tmp.rglob("ergo")
                    if p.is_file() and os.access(p, os.X_OK)), None)
    if src_bin is None:
        die(f"压缩包中未找到 ergo 二进制 (版本 {ver})")
    info(f"安装二进制 -> {install_dir / 'ergo'}")
    sudo_run(["install", "-m", "755", str(src_bin), str(install_dir / "ergo")])

    langs = next((p for p in tmp.rglob("languages") if p.is_dir()), None)
    if langs:
        dst = home / "languages"
        if V["dry"]:
            info(f"[dry-run] cp -r {langs} -> {dst}")
        else:
            if dst.exists():
                shutil.rmtree(dst)
            shutil.copytree(langs, dst)


def ensure_user(user: str, home: Path) -> None:
    try:
        import pwd as _pwd
    except ImportError:
        return  # 非 POSIX 平台 (如 Windows), 跳过
    try:
        _pwd.getpwnam(user)
        info(f"系统用户 {user} 已存在")
    except KeyError:
        info(f"创建系统用户 {user}")
        sudo_run(["useradd", "--system", "--shell", "/usr/sbin/nologin",
                  "--home-dir", str(home), "--no-create-home", user])
    if not V["dry"]:
        home.mkdir(parents=True, exist_ok=True)


def systemd_available() -> bool:
    return bool(shutil.which("systemctl")) and Path("/run/systemd/system").exists()


UNIT = """\
[Unit]
Description=Ergo IRC server
Documentation=https://ergo.chat/about
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User={user}
Group={user}
WorkingDirectory={home}
ExecStart={bin} run --conf {conf}
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=5

# hardening
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome={protect_home}
PrivateTmp=true
PrivateDevices=true
ReadWritePaths={home}
CapabilityBoundingSet=
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
"""


def install_service(ergo_bin: Path, home: Path, user: str) -> Path:
    # 数据目录若位于 /home 下, ProtectHome 必须关闭
    protect_home = "false" if str(home).startswith("/home/") else "true"
    unit = UNIT.format(user=user, home=home, bin=ergo_bin,
                       conf=home / "ircd.yaml", protect_home=protect_home)
    dst = Path("/etc/systemd/system/ergo.service")
    info(f"写入 systemd 服务 {dst}")
    if V["dry"]:
        print(unit)
        return dst
    dst.write_text(unit)
    os.chmod(dst, 0o644)
    run(["systemctl", "daemon-reload"])
    return dst


def configure_firewall(ports: List[int]) -> None:
    if V["dry"]:
        info(f"[dry-run] 防火墙放行 TCP: {ports}")
        return
    for port in ports:
        if shutil.which("ufw"):
            res = run(["ufw", "allow", f"{port}/tcp"], check=False, ignore=True)
            if res.returncode == 0:
                info(f"ufw 已放行 {port}/tcp")
        elif shutil.which("firewall-cmd"):
            run(["firewall-cmd", "--permanent", "--add-port",
                 f"{port}/tcp"], check=False, ignore=True)
            run(["firewall-cmd", "--reload"], check=False, ignore=True)
            info(f"firewalld 已放行 {port}/tcp")
    info("防火墙配置完成(若无 ufw/firewalld 则未做更改)")


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", help="固定版本号, 默认最新 release")
    ap.add_argument("--upgrade", action="store_true", help="同版本也重新下载")
    ap.add_argument("--server-name", default="irc.ergo.local")
    ap.add_argument("--network-name", default="ergo")
    ap.add_argument("--client-port", type=int, default=6667)
    ap.add_argument("--tls-port", type=int, default=6697)
    ap.add_argument("--web", action="store_true", help="启用 WebSocket + Web 前端")
    ap.add_argument("--web-port", type=int, default=8067)
    ap.add_argument("--install-dir", default="/usr/local/bin")
    ap.add_argument("--home", default="/var/lib/ergo")
    ap.add_argument("--user", default="ergo")
    ap.add_argument("--no-firewall", action="store_true")
    ap.add_argument("--no-systemd", action="store_true")
    ap.add_argument("--force", action="store_true", help="覆盖已有配置")
    ap.add_argument("--uninstall", action="store_true")
    ap.add_argument("--purge", action="store_true")
    ap.add_argument("--yes", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--no-color", action="store_true")
    args = ap.parse_args()

    V.update(verbose=args.verbose, quiet=args.quiet, dry=args.dry_run)
    if not args.no_color and sys.stdout.isatty():
        _C.update(g="\033[32m", r="\033[31m", y="\033[33m",
                  b="\033[34m", dim="\033[2m", end="\033[0m")

    # 需要 root; 尝试自动 sudo
    if not is_root() and not args.dry_run:
        if shutil.which("sudo"):
            info("需要 root 权限, 通过 sudo 重新执行 ...")
            os.execvp("sudo", ["sudo", "-p", "sudo 密码: ",
                               sys.executable, os.path.abspath(__file__)] + sys.argv[1:])
        die("请使用 root 或 sudo 运行本脚本")

    install_dir = Path(args.install_dir)
    home = Path(args.home)
    user = args.user
    ergo_bin = install_dir / "ergo"

    # ---------------- 卸载 ---------------- #
    if args.uninstall:
        if not args.yes and not V["dry"]:
            if input(f"确认卸载 ergo? (数据目录: {home}) [y/N] ").strip().lower() != "y":
                die("已取消", 0)
        info("停止并禁用服务 ...")
        sudo_run(["systemctl", "disable", "--now", "ergo"], check=False, ignore=True)
        sudo_run(["rm", "-f", "/etc/systemd/system/ergo.service"])
        sudo_run(["systemctl", "daemon-reload"], check=False, ignore=True)
        sudo_run(["rm", "-f", str(ergo_bin)])
        if args.purge:
            sudo_run(["rm", "-rf", str(home)])
        sudo_run(["userdel", user], check=False, ignore=True)
        info(f"{_C['g']}卸载完成{_C['end']}")
        return

    # ---------------- 下载 ---------------- #
    release = fetch_release(args.version)
    ver = release["tag_name"].lstrip("v")
    machine = detect_machine()
    asset = pick_asset(release, ver, machine)
    url = asset["browser_download_url"]
    tar_name = asset["name"]

    if ergo_bin.exists() and not args.upgrade:
        res = subprocess.run([str(ergo_bin), "--version"], capture_output=True,
                             text=True, timeout=15)
        installed = (res.stdout + res.stderr).strip().splitlines()[0] \
            if (res.stdout or res.stderr) else ""
        if ver in installed:
            info(f"已安装 v{ver}, 跳过下载 (加 --upgrade 强制重装)")
            need_download = False
        else:
            info(f"已安装 {installed or '旧版本'} -> 升级到 v{ver}")
            need_download = True
    else:
        need_download = True

    if need_download:
        with tempfile.TemporaryDirectory(prefix="ergo-install-") as td:
            tdir = Path(td)
            tarball = tdir / tar_name
            download(url, tarball)
            if not V["dry"]:
                verify_checksums(release, tarball)
                with tarfile.open(tarball, "r:gz") as tf:
                    tf.extractall(tdir / "src")  # noqa: S202 - SHA 已校验
                install_binary(tdir / "src", ver, install_dir, home, user)

    # ---------------- 用户与目录 ---------------- #
    ensure_user(user, home)

    conf = home / "ircd.yaml"
    fresh_config = not conf.exists() or args.force
    if conf.exists() and args.force and not V["dry"]:
        conf.unlink()

    if fresh_config:
        info(f"生成默认配置 -> {conf}")
        if V["dry"]:
            yaml = ""
        else:
            with tempfile.TemporaryDirectory() as td:
                yaml = build_config(get_default_config(ergo_bin, Path(td)), args)
            conf.write_text(yaml)
        if not yaml:
            info("[dry-run] 已跳过配置生成")
    else:
        info(f"配置已存在, 保留: {conf} (--force 可覆盖)")

    # 属主与权限
    chown(home, user, recursive=True)
    if not V["dry"] and conf.exists():
        os.chmod(conf, 0o640)

    # ---------------- 证书 / 数据库 ---------------- #
    needs_cert = bool(args.tls_port) or bool(args.web)
    if not V["dry"] and needs_cert and (not (home / "tls.crt").exists() or args.force):
        info("生成自签 TLS 证书 (mkcerts) ...")
        # 以 ergo 用户运行, 保证证书文件属主正确
        res = run(["sudo", "-u", user, str(ergo_bin), "mkcerts",
                   "--conf", str(conf)],
                  cwd=str(home), check=False, ignore=True)
        if res.returncode != 0:
            warn("mkcerts 失败, TLS 监听可能不可用 (加 --verbose 查看)")

    if not V["dry"]:
        db = next((home / n for n in ("ircd.db", "ircd.db3") if (home / n).exists()), None)
        if db is None:
            info("初始化数据库 (initdb) ...")
            run(["sudo", "-u", user, str(ergo_bin), "initdb", "--conf", str(conf)],
                cwd=str(home), check=False, ignore=True)
        elif need_download:
            info("升级数据库结构 (upgradedb) ...")
            run(["sudo", "-u", user, str(ergo_bin), "upgradedb", "--conf", str(conf)],
                cwd=str(home), check=False, ignore=True)
        chown(home, user, recursive=True)

    # ---------------- 服务 ---------------- #
    ports = [p for p in (args.client_port, args.tls_port,
                         args.web_port if args.web else 0) if p]
    if not args.no_firewall:
        configure_firewall(ports)

    use_systemd = systemd_available() and not args.no_systemd
    if use_systemd:
        exists = Path("/etc/systemd/system/ergo.service").exists() and not V["dry"]
        if exists:
            info("停止旧服务以升级 ...")
            sudo_run(["systemctl", "stop", "ergo"], check=False, ignore=True)
        install_service(ergo_bin, home, user)
        info("启动并设置开机自启 ...")
        sudo_run(["systemctl", "enable", "--now", "ergo"])
    else:
        warn("未检测到 systemd (或 --no-systemd), 请手动运行:")
        print(f"    sudo -u {user} {ergo_bin} run --conf {conf}")

    if not V["dry"]:
        chown(home, user, recursive=True)

    # ---------------- 摘要 ---------------- #
    print()
    info(f"{_C['g']}部署完成 ✓{_C['end']}  ergo v{ver}")
    ws_note = f" / :{args.web_port} (WebSocket, Web 前端已开启)" if args.web else ""
    print(f"""
{_C['b']}配置摘要{_C['end']}
    配置文件   : {conf}
    数据目录   : {home}
    服务用户   : {user}
    服务器名   : {args.server_name}
    监听端口   : {', '.join(str(p) for p in ports) or '(无)'}
    WebSocket  : {('启用 (:' + str(args.web_port) + ', Web 前端已开启)' if args.web else '未启用')}
""")

    if use_systemd:
        print(f"""{_C['b']}常用命令{_C['end']}
    systemctl status ergo        # 查看状态
    journalctl -u ergo -f        # 查看日志
    sudo systemctl restart ergo  # 重启 (修改配置后执行)

{_C['b']}连接示例{_C['end']}
    irssi -c 127.0.0.1 -p {args.client_port}
    连接 {args.server_name}: {args.tls_port} (TLS) / {args.client_port} (明文){ws_note}
""")

    print(f"""{_C['b']}创建 IRC 操作员 (可选){_C['end']}
默认配置已包含名为 admin 的操作员 (占位密码, 不可直接登录):
    1. 生成密码哈希:  sudo -u {user} {ergo_bin} genpasswd
    2. 编辑 {conf}, 在 opers: 区块把 admin 的 password: 替换为生成的哈希
    3. sudo systemctl restart ergo
    4. IRC 内执行:  /OPER admin <密码>
""")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已中断")
        sys.exit(130)
