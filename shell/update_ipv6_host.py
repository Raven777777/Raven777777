#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
联通光猫 (华为 ONT, WO-37) 自动配置脚本
功能:更新光猫IPv6虚拟主机IP
Python 标准库 Python 3.8+
python update_ipv6_host.py            # 执行
python update_ipv6_host.py --dry-run  # 只查询
"""

from __future__ import annotations

import argparse
import base64
import http.cookiejar
import ipaddress
import json
import re
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request

# ============================== 可配置项 ==============================

# ---- 光猫 / 登录 ----
ROUTER_IP = "10.10.10.1"            # 光猫地址
ROUTER_PORT = 80                    # 光猫 WEB 端口
LOGIN_USERNAME = "CUAdmin"          # 超级管理员用户名
LOGIN_PASSWORD = "299792458_cC"     # 登录密码 (明文, 脚本自动 base64)
LANGUAGE = "chinese"                # 界面语言

# ---- DNS ----
DNS_NAME = "key.love4z.cn"          # 要查询的域名
DNS_RECORD_TYPE = "AAAA"            # AAAA = IPv6 (填 IPv6虚拟主机), A = IPv4
DNS_USE_SYSTEM_FIRST = True         # 先尝试本机系统解析
DNS_DOH_SERVERS = [                 # 系统解析失败时的 DoH 备用服务器
    "https://cloudflare-dns.com/dns-query",
    "https://dns.alidns.com/resolve",
    "https://doh.pub/dns-query",
]
DNS_TIMEOUT = 10                    # DoH 超时(秒)

# ---- 要修改的映射条目 ----
MAPPING_NAME = "DXP"                # 表格里的"映射名称"; 留空 "" 表示第一条
CREATE_IF_MISSING = False           # 找不到该映射时是否自动新建
NEW_MAPPING_WAN = "InternetGatewayDevice.WANDevice.1.WANConnectionDevice.2.WANPPPConnection.1"
NEW_MAPPING_ENABLED = True          # 新建映射时是否勾选"使能端口映射"
NEW_MAPPING_PORTS = [               # 新建映射的端口: (协议, "起始端口:结束端口")
    ("TCP/UDP", "2233:2233"),
]

# ---- 其它 ----
HTTP_TIMEOUT = 20                   # HTTP 超时(秒)
VERIFY_AFTER_SAVE = True            # 保存后回读页面校验
# ====================================================================


# ------------------------------ 基础 HTTP ------------------------------

BASE = "http://{}{}".format(ROUTER_IP, "" if ROUTER_PORT == 80 else ":{}".format(ROUTER_PORT))
LOGIN_PAGE = "/CU.html"
MAPPING_PAGE = "/html/bbsp/ipv6portmapping/ipv6portmapping.asp"          # 浏览器访问路径
MAPPING_REQUEST_FILE = "html/bbsp/ipv6portmapping/ipv6portmapping.asp"  # CGI 的 RequestFile
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)


def log(msg=""):
    print(msg, flush=True)


class RouterError(RuntimeError):
    pass


class Router:
    """极简的光猫 WEB 客户端 (会话 Cookie 由 http.cookiejar 维护)。"""

    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar)
        )
        self.opener.addheaders = [
            ("User-Agent", USER_AGENT),
            ("Accept", "text/html,application/xhtml+xml,application/json,*/*"),
        ]

    # -- 底层请求 --
    def _open(self, path, data=None, referer=None, timeout=HTTP_TIMEOUT):
        url = BASE + (path if path.startswith("/") else "/" + path)
        body = data.encode("utf-8") if isinstance(data, str) else data
        req = urllib.request.Request(url, data=body)
        if referer:
            req.add_header("Referer", referer)
        if body is not None:
            req.add_header("Content-Type", "application/x-www-form-urlencoded")
        try:
            with self.opener.open(req, timeout=timeout) as resp:
                raw = resp.read()
                code = resp.getcode()
        except urllib.error.HTTPError as e:
            raw, code = e.read(), e.code
        except (urllib.error.URLError, OSError) as e:
            raise RouterError("无法连接光猫 {}: {}".format(BASE, e))
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = raw.decode("gbk", "replace")
        return code, text

    # -- 登录 --
    def login(self):
        self._open("/asp/GetRandCount.asp")  # 建立初始会话(可选)
        _, rand = self._open("/asp/GetRandCount.asp")
        token = rand.strip().strip('"').replace("\ufeff", "")
        if not token:
            raise RouterError("获取登录 Token (/asp/GetRandCount.asp) 失败")

        data = urllib.parse.urlencode({
            "UserName": LOGIN_USERNAME,
            "PassWord": base64.b64encode(LOGIN_PASSWORD.encode("utf-8")).decode("ascii"),
            "Language": LANGUAGE,
            "x.X_HW_Token": token,
        })
        _, text = self._open("/login.cgi", data, referer=BASE + LOGIN_PAGE)

        if "index.asp" in text or "preindex.asp" in text:
            log("[登录] 成功 ({} / {})".format(LOGIN_USERNAME, "已隐藏密码"))
            return
        if re.search(r"FailStat\s*=\s*'1'", text):
            raise RouterError("登录失败: 用户名或密码错误")
        raise RouterError("登录失败: 返回内容异常 (可能是密码错误或登录次数被锁定)")

    # -- 打开 IPv6 虚拟主机配置页 --
    def mapping_page(self, retry_login=True):
        _, text = self._open(MAPPING_PAGE, referer=BASE + "/index.asp")
        if "hwonttoken" in text:
            return text
        if retry_login:
            log("[会话] 已失效, 重新登录...")
            self.login()
            return self.mapping_page(retry_login=False)
        raise RouterError("打开 IPv6虚拟主机配置页失败 (会话无效)")

    # -- 保存 (修改已有条目) --
    def save_mapping(self, entry, new_ip, token):
        query = "x={}&RequestFile={}".format(entry["domain"], MAPPING_REQUEST_FILE)
        data = urllib.parse.urlencode({
            "x.Enabled": "1" if entry["enabled"] == "1" else "0",
            "x.Description": entry["description"],
            "x.InternalClient": new_ip,
            "x.RemoteHost": entry["remote_host"],
            "x.RemoteHostRange": entry["remote_host_range"],
            "x.X_HW_Token": token,
        })
        return self._open(
            "/complex.cgi?" + query, data, referer=BASE + MAPPING_PAGE
        )

    # -- 新建映射 --
    def create_mapping(self, new_ip, token):
        wan = NEW_MAPPING_WAN.rstrip(".")
        query = "x={}.X_HW_IPv6.PortForward&Add_aa=x.Portlist&RequestFile={}".format(
            wan, MAPPING_REQUEST_FILE
        )
        data = {
            "x.Enabled": "1" if NEW_MAPPING_ENABLED else "0",
            "x.Description": MAPPING_NAME,
            "x.InternalClient": new_ip,
            "x.RemoteHost": "",
            "x.RemoteHostRange": "",
            "x.X_HW_Token": token,
        }
        for idx, (proto, ports) in enumerate(NEW_MAPPING_PORTS):
            prefix = "Add_a" + chr(ord("a") + idx)
            data[prefix + ".Protocol"] = proto
            data[prefix + ".InternalPortList"] = ports
        return self._open(
            "/addcfg.cgi?" + query,
            urllib.parse.urlencode(data),
            referer=BASE + MAPPING_PAGE,
        )


# ------------------------------ 页面解析 ------------------------------

_JS_STR_RE = re.compile(r'"((?:[^"\\]|\\.)*)"')
_ESCAPE_RE = re.compile(r"\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)")
_SIMPLE_ESCAPES = {
    "n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f", "v": "\v",
    "'": "'", '"': '"', "\\": "\\", "/": "/",
}


def js_unescape(text):
    """还原 JS 字符串字面量里的转义, 例如 \\x3a -> ':'"""
    def repl(m):
        esc = m.group(1)
        if esc.startswith("x"):
            return chr(int(esc[1:], 16))
        if esc.startswith("u"):
            return chr(int(esc[1:], 16))
        return _SIMPLE_ESCAPES.get(esc, esc)
    return _ESCAPE_RE.sub(repl, text)


def parse_token(html):
    for tag in re.findall(r"<input[^>]*hwonttoken[^>]*>", html, re.I):
        m = re.search(r'value="([^"]+)"', tag)
        if m:
            return m.group(1)
    raise RouterError("页面中找不到 x.X_HW_Token (onttoken)")


def parse_entries(html):
    """解析页面里的 new stPortMap(domain, Enabled, InternalClient, RemoteHost,
    RemoteHostRange, Description) 条目。"""
    entries, seen = [], set()
    for m in re.finditer(r"new\s+stPortMap\s*\(([^()]*)\)", html):
        args = _JS_STR_RE.findall(m.group(1))
        if len(args) < 6:
            continue
        vals = [js_unescape(a) for a in args[:6]]
        domain, enabled, in_client, remote_host, remote_range, desc = vals
        if domain in seen:
            continue
        seen.add(domain)
        entries.append({
            "domain": domain,
            "enabled": enabled,
            "internal_client": in_client,
            "remote_host": remote_host,
            "remote_host_range": remote_range,
            "description": desc,
        })
    return entries


def find_entry(entries, name):
    if name:
        for e in entries:
            if e["description"] == name:
                return e
        return None
    return entries[0] if entries else None


# -------------------------------- DNS --------------------------------

_DOH_TYPE = {"AAAA": 28, "A": 1}


def resolve_via_system(name, record_type):
    family = socket.AF_INET6 if record_type == "AAAA" else socket.AF_INET
    try:
        infos = socket.getaddrinfo(name, None, family, socket.SOCK_STREAM)
    except OSError as e:
        log("[DNS] 本机解析失败: {}".format(e))
        return []
    addrs = []
    for info in infos:
        addr = info[4][0].split("%")[0]
        if addr and addr not in addrs:
            addrs.append(addr)
    return addrs


def resolve_via_doh(name, record_type):
    qtype = _DOH_TYPE.get(record_type.upper(), 28)
    for server in DNS_DOH_SERVERS:
        url = "{}?{}".format(
            server, urllib.parse.urlencode({"name": name, "type": record_type})
        )
        try:
            req = urllib.request.Request(
                url, headers={"Accept": "application/dns-json", "User-Agent": USER_AGENT}
            )
            with urllib.request.urlopen(req, timeout=DNS_TIMEOUT) as resp:
                payload = json.loads(resp.read().decode("utf-8", "replace"))
        except Exception as e:  # noqa: BLE001 - 换下一个服务器
            log("[DNS] {} 查询失败: {}".format(server, e))
            continue
        addrs = []
        for ans in payload.get("Answer", []) or []:
            if ans.get("type") == qtype and ans.get("data"):
                addr = ans["data"].split("%")[0]
                if addr not in addrs:
                    addrs.append(addr)
        if addrs:
            log("[DNS] {} 返回 {} 记录: {}".format(server, record_type, ", ".join(addrs)))
            return addrs
    return []


def resolve(name, record_type):
    record_type = record_type.upper()
    addrs = resolve_via_system(name, record_type) if DNS_USE_SYSTEM_FIRST else []
    if addrs:
        log("[DNS] 本机解析 {} -> {}".format(name, ", ".join(addrs)))
    if not addrs:
        addrs = resolve_via_doh(name, record_type)
    if not addrs:
        raise RouterError("DNS 查询失败: {} 没有 {} 记录".format(name, record_type))

    cls = ipaddress.IPv6Address if record_type == "AAAA" else ipaddress.IPv4Address
    for addr in addrs:
        try:
            return str(cls(addr))
        except ValueError:
            log("[DNS] 忽略非法地址: {}".format(addr))
    raise RouterError("DNS 返回的地址全部无效: {}".format(addrs))


# --------------------------------- 主流程 ---------------------------------

def print_entries(entries):
    if not entries:
        log("  (当前没有任何 IPv6 端口映射条目)")
        return
    log("  {:<6} {:<20} {:<3} {:<45} {}".format("序号", "映射名称", "使能", "内部主机", "WAN域名"))
    for i, e in enumerate(entries, 1):
        log("  {:<6} {:<20} {:<3} {:<45} {}".format(
            i, e["description"] or "--", e["enabled"], e["internal_client"] or "--", e["domain"]))


def main():
    parser = argparse.ArgumentParser(description="登录光猫并把 DNS 记录写入 IPv6虚拟主机的内部主机")
    parser.add_argument("--dry-run", action="store_true", help="只查询和显示, 不保存")
    args = parser.parse_args()

    log("=" * 78)
    log("光猫: {}    域名: {} ({})".format(BASE, DNS_NAME, DNS_RECORD_TYPE))
    log("=" * 78)

    # 1) 解析 DNS
    new_ip = resolve(DNS_NAME, DNS_RECORD_TYPE)

    # 2) 登录
    router = Router()
    router.login()

    # 3) 读取 IPv6 虚拟主机配置页
    page = router.mapping_page()
    token = parse_token(page)
    entries = parse_entries(page)
    log("[配置] IPv6虚拟主机(端口映射)当前条目:")
    print_entries(entries)

    target = find_entry(entries, MAPPING_NAME)
    if target is None:
        if not CREATE_IF_MISSING:
            raise RouterError(
                "找不到映射名称为 {!r} 的条目 (可修改脚本顶部 MAPPING_NAME, "
                "或把 CREATE_IF_MISSING 设为 True 自动新建)".format(MAPPING_NAME)
            )
        log("[新建] 未找到 {!r}, 将在 {} 上新建条目".format(MAPPING_NAME, NEW_MAPPING_WAN))
        if args.dry_run:
            log("[dry-run] 跳过保存")
            return 0
        _, resp = router.create_mapping(new_ip, token)
        result_page = resp if "hwonttoken" in resp else router.mapping_page()
        created = find_entry(parse_entries(result_page), MAPPING_NAME)
        if created is None:
            raise RouterError("新建条目失败 (光猫没有接受配置)")
        log("[新建] 成功: {} -> {}".format(created["description"], created["internal_client"]))
        return 0

    old_ip = target["internal_client"]
    log("-" * 78)
    log("[目标] 映射名称 : {}".format(target["description"]))
    log("[目标] WAN域名  : {}".format(target["domain"]))
    log("[目标] 内部主机 : {}  ==>  {}".format(old_ip or "--", new_ip))

    if old_ip == new_ip:
        log("[结果] 内部主机已经是该地址, 无需修改。")
        return 0
    if args.dry_run:
        log("[dry-run] 未保存 (去掉 --dry-run 即会写入光猫)")
        return 0

    # 4) 保存
    _, resp = router.save_mapping(target, new_ip, token)

    # 5) 校验
    if VERIFY_AFTER_SAVE:
        result_page = resp if "hwonttoken" in resp else router.mapping_page()
        after = find_entry(parse_entries(result_page), MAPPING_NAME)
        if after is None:
            raise RouterError("保存后回读失败: 找不到条目")
        if after["internal_client"] == new_ip:
            log("[保存] 成功! 内部主机 = {}".format(after["internal_client"]))
            return 0
        raise RouterError(
            "保存后回读不一致: 期望 {}, 实际 {}".format(new_ip, after["internal_client"])
        )

    log("[保存] 已提交 (未校验)")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RouterError as e:
        log("[错误] {}".format(e))
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
