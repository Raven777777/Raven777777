!function() {
    "use strict";
    const e = window.HY2YAML
      , t = window.HY2TOML
      , s = window.HY2Cert
      , n = window.HY2ECH
      , r = window.HY2Zip
      , a = e => document.getElementById(e)
      , o = "2.14.1"
      , i = {
        yaml: "yaml",
        json: "json",
        toml: "toml"
    }
      , c = {
        recommended: {
            label: "推荐 · 免域名 + ECH",
            desc: "免域名开箱即用：EC384 自签名证书 + ECH 加密 SNI（默认开启）+ Bing 反代伪装。适合大多数个人使用。",
            mode: "direct",
            tls: "selfsigned",
            obfs: "none",
            ech: !0,
            masq: "bing",
            bw: "none",
            port: "443",
            http: !0,
            quic: !1,
            mimic: !1
        },
        acme: {
            label: "官方模板 · ACME 自动证书",
            desc: "官方 Server.md 模板：ACME 自动申请真实证书 + ECH + 反代 news.ycombinator.com。需要域名解析到本机并放行 80 端口。",
            mode: "direct",
            tls: "acme",
            obfs: "none",
            ech: !0,
            masq: "ycombinator",
            bw: "none",
            port: "443",
            http: !0,
            quic: !1,
            mimic: !1
        },
        salamander: {
            label: "抗封锁 · Salamander + 端口跳跃",
            desc: "官方 Obfuscation + Port-Hopping 组合：Salamander 混淆 + 20000-50000 端口跳跃 + 反代伪装，规避 QUIC 特征识别与固定端口限速。服务端需 Linux + root。",
            mode: "porthop",
            tls: "selfsigned",
            obfs: "salamander",
            ech: !1,
            masq: "bing",
            bw: "none",
            port: "443",
            http: !0,
            quic: !1,
            mimic: !1
        },
        performance: {
            label: "高性能直连",
            desc: "不混淆、不伪装、不限速（BBR），使用 Hysteria 默认 QUIC 参数，速度与兼容性优先。",
            mode: "direct",
            tls: "selfsigned",
            obfs: "none",
            ech: !1,
            masq: "none",
            bw: "none",
            port: "443",
            http: !0,
            quic: !1,
            mimic: !1
        },
        realm: {
            label: "无公网 IP · Realms",
            desc: "官方 Realms P2P 模式：服务器无需公网 IP / 端口转发，靠 UDP 打洞直连；自签名证书 + pinSHA256 校验。默认会合服务器 realm.hy2.io。",
            mode: "realm",
            tls: "selfsigned",
            obfs: "salamander",
            ech: !1,
            masq: "none",
            bw: "none",
            port: "443",
            http: !0,
            quic: !1,
            mimic: !1
        }
    }
      , l = ["recommended", "acme", "salamander", "performance", "realm"]
      , u = "recommended"
      , d = {
        ycombinator: "https://news.ycombinator.com/",
        bing: "https://www.bing.com",
        cloudflare: "https://www.cloudflare.com"
    }
      , m = 32
      , p = {
        initStreamReceiveWindow: 26843545,
        maxStreamReceiveWindow: 26843545,
        initConnReceiveWindow: 67108864,
        maxConnReceiveWindow: 67108864
    }
      , h = {
        out: "server",
        format: "yaml",
        obfsPassword: "",
        cert: null,
        certHost: null,
        ech: null,
        echName: null,
        files: [],
        results: {
            server: "",
            client: "",
            cert: "",
            uri: ""
        },
        raw: {
            server: null,
            client: null
        },
        meta: null
    };
    function f(e, t) {
        const s = t || "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"
          , n = new Uint8Array(Math.max(1, e))
          , u = 256 - 256 % s.length;
        let r = "";
        for (; r.length < e; ) {
            crypto.getRandomValues(n);
            for (let t = 0; t < n.length && r.length < e; t++)
                n[t] < u && (r += s[n[t] % s.length])
        }
        return r
    }
    function v() {
        const e = "abcdefghijklmnopqrstuvwxyz0123456789";
        return f(1, "abcdefghijklmnopqrstuvwxyz") + f(15, e) + "-" + f(6, e)
    }
    function w(e) {
        return function(e) {
            return /^(\d{1,3}\.){3}\d{1,3}$/.test(e)
        }(e) || -1 !== e.indexOf(":")
    }
    function F(e, t) {
        return (-1 !== e.indexOf(":") && "[" !== e[0] ? "[" + e + "]" : e) + ":" + t
    }
    function g(e) {
        const t = e => String(e).padStart(2, "0");
        return e.getFullYear() + "-" + t(e.getMonth() + 1) + "-" + t(e.getDate())
    }
    function b(e, t) {
        const s = document.createElement("textarea");
        s.value = e,
        s.style.position = "fixed",
        s.style.opacity = "0",
        document.body.appendChild(s),
        s.select();
        try {
            document.execCommand("copy")
        } catch (e) {}
        document.body.removeChild(s),
        t && t()
    }
    function y() {
        const e = a("f_port").value;
        return "custom" === e ? String(parseInt(a("f_customport").value, 10) || 443) : e
    }
    function _(e) {
        const t = [];
        return String(e || "").split("\n").forEach(e => {
            if (!(e = e.trim()) || e.startsWith("#"))
                return;
            const s = e.split(/[\s,]+/).filter(Boolean);
            s.length >= 2 && t.push({
                listen: s[0],
                remote: s[1]
            })
        }
        ),
        t
    }
    function k() {
        const e = a("f_mode").value
          , t = "realm" === e
          , s = "porthop" === e;
        a("field-host").hidden = t,
        a("field-port").hidden = t || s,
        a("field-customport").hidden = t || s || "custom" !== a("f_port").value,
        a("field-hop").hidden = !s,
        a("field-hopint").hidden = !s,
        a("field-rendezvous").hidden = !t,
        a("field-token").hidden = !t,
        a("field-realmname").hidden = !t,
        a("field-email").hidden = t || "acme" !== a("f_tls").value,
        a("field-clienttls").hidden = "selfsigned" !== (t ? "selfsigned" : a("f_tls").value),
        a("field-masqurl").hidden = "custom" !== a("f_masq").value,
        a("field-ech-name").hidden = !(a("f_ech").checked && !t),
        a("field-statslisten").hidden = !a("f_stats").checked,
        a("field-statssecret").hidden = !a("f_stats").checked,
        a("field-linkmport").hidden = "porthop" !== e,
        a("f_tls").disabled = t
    }
    function C(e, t) {
        const s = "userinfo" === t ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~$&+,;=" : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~"
          , n = (new TextEncoder).encode(String(e));
        let r = "";
        for (let e = 0; e < n.length; e++) {
            const a = n[e]
              , o = String.fromCharCode(a);
            a < 128 && -1 !== s.indexOf(o) ? r += o : r += "query" === t && 32 === a ? "+" : "%" + a.toString(16).toUpperCase().padStart(2, "0")
        }
        return r
    }
    function S(e) {
        return Object.keys(e).sort().map(t => C(t, "query") + "=" + C(e[t], "query")).join("&")
    }
    function E(e) {
        return String(e || "").toLowerCase().replace(/[:-]/g, "")
    }
    function q(e, t, s, n, u) {
        const r = "server." + n
          , a = "client." + n
          , i = [];
        return i.push("Hysteria 2 一键生成配置（v" + o + "）"),
        i.push("================================================"),
        i.push(""),
        i.push("生成时间  : " + (new Date).toLocaleString()),
        i.push("部署方式  : " + ("realm" === e.mode ? "Realms（无公网 IP）" : "porthop" === e.mode ? "端口跳跃" : "公网端口")),
        i.push("服务器    : " + ("realm" === e.mode ? e.realmUri : F(e.host, e.addr))),
        i.push("认证密码  : " + e.password),
        i.push("混淆      : " + ("salamander" === e.obfs ? "salamander" : "关闭")),
        i.push("伪装      : " + ("none" === e.masq ? "关闭" : e.masqUrl)),
        i.push("带宽      : " + ("none" === e.bw ? "不限速（BBR）" : e.bw + " mbps（Brutal）")),
        i.push("证书      : " + ("selfsigned" === e.tls ? "EC384 自签名（server.crt / server.key）" : "ACME 自动申请")),
        i.push("ECH       : " + (e.ech && s ? "启用（公网名称 " + s.publicName + "）" : "关闭")),
        i.push("Mimic     : " + (e.mimic ? "启用（Linux）" : "关闭")),
        i.push("QUIC 调优 : " + (e.quic ? "启用" : "关闭")),
        i.push("测速      : " + (e.speedTest ? "启用" : "关闭")),
        i.push("流量统计  : " + (e.stats ? "启用（" + e.statsListen + "）" : "关闭")),
        e.tcpForwarding.length && i.push("TCP 转发  : " + e.tcpForwarding.length + " 条规则"),
        e.udpForwarding.length && i.push("UDP 转发  : " + e.udpForwarding.length + " 条规则"),
        i.push(""),
        i.push("分享链接（可直接导入客户端）:"),
        i.push("  " + (u || "<生成失败>")),
        i.push(""),
        i.push("文件说明:"),
        i.push("  " + r + "  服务端配置"),
        i.push("  " + a + "  客户端配置"),
        "selfsigned" === e.tls && (i.push("  server.crt   服务端证书 (X.509, ECDSA P-384)"),
        i.push("  server.key   服务端私钥 (PKCS#8)"),
        "ca" === e.clientTls && i.push("  ca.crt       客户端信任的证书（client.yaml 中的 tls.ca）"),
        i.push("  证书 pinSHA256（已写入客户端 tls.pinSHA256）:"),
        i.push("    " + (t.pinHash || E(t.fingerprint))),
        i.push("  openssl 指纹格式: " + t.fingerprint),
        i.push("  有效期: " + g(t.notBefore) + " ~ " + g(t.notAfter))),
        e.ech && s && (i.push("  ech.pem      ECH 密钥文件（含私钥，保密，不要给客户端）"),
        i.push("  客户端 tls.ech 配置列表:"),
        i.push("    " + s.clientValue)),
        i.push(""),
        i.push("快速部署（Linux + systemd，官方安装脚本）:"),
        i.push("  bash <(curl -fsSL https://get.hy2.sh/)            # 安装 / 升级"),
        i.push("  bash <(curl -fsSL https://get.hy2.sh/) --version v" + o),
        i.push("  # 把 " + r + ("selfsigned" === e.tls ? "、server.crt / server.key" : "") + (e.ech && s ? "、ech.pem" : "") + " 放到 /etc/hysteria/"),
        i.push("  # 可改名 config.yaml 后运行: hysteria server"),
        i.push("  # 记得修改配置文件中的证书路径"),
        i.push("  systemctl enable --now hysteria-server.service"),
        i.push("  systemctl restart hysteria-server.service"),
        i.push("  journalctl --no-pager -e -u hysteria-server.service"),
        i.push(""),
        i.push("手动运行:"),
        i.push("  hysteria server -c " + r),
        i.push("  hysteria client -c " + a),
        i.push("  浏览器 / 软件设置 SOCKS5 或 HTTP 代理 127.0.0.1:" + e.proxyPort),
        e.stats && (i.push(""),
        i.push("流量统计 API:"),
        i.push('  curl -H "Authorization: ' + (e.statsSecret || "<secret>") + '" http://127.0.0.1' + e.statsListen.replace(/^[^:]*/, "") + "/traffic")),
        e.quic && (i.push(""),
        i.push("Linux 系统缓冲优化（官方 Performance 文档，建议高速链路）:"),
        i.push("  sysctl -w net.core.rmem_max=16777216"),
        i.push("  sysctl -w net.core.wmem_max=16777216")),
        e.mimic && (i.push(""),
        i.push("Mimic 需要：两端都启用、Linux、root 权限、已安装 mimic，且不能与端口跳跃同用。")),
        "porthop" === e.mode && (i.push(""),
        i.push("端口跳跃的服务端内置端口范围仅支持 Linux，需要 nftables 或 iptables，并以 root 或 CAP_NET_ADMIN 运行。")),
        "realm" === e.mode && (i.push(""),
        i.push("Realms：两端都需能出 UDP。公共会合服务器不保证可用，长期使用建议自建。"),
        i.push("  会合服务器: " + e.rendezvous + "  token: " + e.token + "  realm: " + e.realmName)),
        i.push(""),
        i.push("安全提示:"),
        i.push("  压缩包内 server.key、ech.pem 含私钥（如存在），务必保密，不要发给客户端或提交到仓库。"),
        i.push("  上传服务器后建议限制权限: chmod 600 server.key ech.pem"),
        i.push("  客户端只需 client.* 与 ca.crt（使用 ca 校验时），不要把整个压缩包直接发给客户端。"),
        i.push(""),
        i.push("提示: 若服务器地址仍是 your.domain.com，请改成真实域名或 IP 后重新生成。"),
        i.join("\n") + "\n"
    }
    function x(s, n, r) {
        return "json" === n ? JSON.stringify(s, null, 2) + "\n" : "toml" === n ? t.stringify(s, r) : "# " + r + "\n" + e.stringify(s)
    }
    let H = null;
    function L() {
        clearTimeout(H),
        H = setTimeout( () => P(), 220)
    }
    async function P() {
        const e = function() {
            let e = a("f_mode").value;
            const t = (a("f_hopRange").value || "").trim() || "20000-50000"
              , s = (a("f_realmName").value || "").trim() || v()
              , n = (a("f_rendezvous").value || "").trim() || "realm.hy2.io"
              , r = (a("f_token").value || "").trim() || "public";
            let o = "";
            a("f_mimic").checked && "porthop" === e && (e = "direct",
            o = "Mimic 与端口跳跃互斥，已切换为公网端口");
            let i = (a("f_host").value || "").trim() || "your.domain.com";
            "realm" === e && (i = s);
            let c = d[a("f_masq").value] || "";
            return "custom" === a("f_masq").value && (c = (a("f_masqUrl").value || "").trim() || "https://www.bing.com"),
            {
                mode: e,
                hopNote: o,
                host: i,
                port: y(),
                hopRange: t,
                addr: "porthop" === e ? t : y(),
                hopInterval: a("f_hopInterval").value,
                rendezvous: n,
                token: r,
                realmName: s,
                realmUri: "realm://" + r + "@" + n + "/" + s,
                tls: "realm" === e ? "selfsigned" : a("f_tls").value,
                clientTls: a("f_clientTls").value,
                email: (a("f_email").value || "").trim(),
                password: (a("f_password").value || "").trim(),
                obfs: a("f_obfs").value,
                obfsPassword: h.obfsPassword,
                masq: a("f_masq").value,
                masqUrl: c,
                ech: a("f_ech").checked && "realm" !== e,
                echName: (a("f_echName").value || "").trim() || "www.cloudflare.com",
                mimic: a("f_mimic").checked,
                quic: a("f_quic").checked,
                stats: a("f_stats").checked,
                statsListen: (a("f_statsListen").value || "").trim() || ":9999",
                statsSecret: (a("f_statsSecret").value || "").trim(),
                bw: a("f_bw").value,
                proxyPort: String(parseInt(a("f_proxyport").value, 10) || 1080),
                http: a("f_http").checked,
                linkMport: a("f_linkMport").checked,
                linkNoInsecure: a("f_linkNoInsecure").checked,
                tcpForwarding: _(a("f_tcpForward").value),
                udpForwarding: _(a("f_udpForward").value),
                speedTest: a("f_speedtest").checked,
                lazy: a("f_lazy").checked,
                fastOpen: a("f_fastopen").checked
            }
        }();
        e.password || (e.password = f(m),
        a("f_password").value = e.password),
        h.obfsPassword || (h.obfsPassword = f(m)),
        e.stats && !e.statsSecret && (e.statsSecret = f(24),
        a("f_statsSecret").value = e.statsSecret),
        k();
        let t = null
          , r = null;
        try {
            t = await async function(e) {
                if ("selfsigned" !== e.tls)
                    return null;
                if (h.cert && h.certHost === e.host)
                    return h.cert;
                const t = await s.generateSelfSigned(e.host);
                return h.cert = t,
                h.certHost = e.host,
                t
            }(e),
            r = function(e) {
                if (!e.ech)
                    return null;
                if (h.ech && h.echName === e.echName)
                    return h.ech;
                const t = n.generateECH(e.echName);
                return h.ech = t,
                h.echName = e.echName,
                t
            }(e)
        } catch (e) {
            return void (a("statusText").innerHTML = '<span class="err">生成失败：' + (e && e.message ? e.message : e) + "</span>")
        }
        const o = function(e, t) {
            const s = {};
            return s.listen = "realm" === e.mode ? e.realmUri : ":" + e.addr,
            "selfsigned" === e.tls ? (s.tls = {
                cert: "server.crt",
                key: "server.key"
            },
            "realm" === e.mode && (s.tls.sniGuard = "disable")) : (s.acme = {
                domains: [e.host],
                type: "http"
            },
            e.email && (s.acme.email = e.email)),
            e.ech && t && (s.ech = {
                keyPath: "ech.pem"
            }),
            s.auth = {
                type: "password",
                password: e.password
            },
            "salamander" === e.obfs && (s.obfs = {
                type: "salamander",
                salamander: {
                    password: e.obfsPassword
                }
            }),
            "none" !== e.bw && (s.bandwidth = {
                up: e.bw + " mbps",
                down: e.bw + " mbps"
            }),
            e.quic && (s.quic = Object.assign({}, p)),
            e.speedTest && (s.speedTest = !0),
            e.stats && (s.trafficStats = {
                listen: e.statsListen,
                secret: e.statsSecret || f(24)
            }),
            e.mimic && (s.mimic = {
                enabled: !0
            }),
            "none" !== e.masq && (s.masquerade = {
                type: "proxy",
                proxy: {
                    url: e.masqUrl,
                    rewriteHost: !0
                }
            }),
            s
        }(e, r)
          , i = function(e, t, s) {
            const n = {};
            n.server = "realm" === e.mode ? e.realmUri : F(e.host, e.addr),
            n.auth = e.password;
            const r = {};
            if ("realm" === e.mode || w(e.host) || (r.sni = e.host),
            "selfsigned" === e.tls && t) {
                const s = t.pinHash || E(t.fingerprint);
                "ca" === e.clientTls ? (r.ca = "ca.crt",
                r.pinSHA256 = s) : (r.insecure = !0,
                r.pinSHA256 = s)
            }
            if (e.ech && s && (r.ech = s.clientValue),
            Object.keys(r).length && (n.tls = r),
            "porthop" === e.mode) {
                const t = {};
                "random" === e.hopInterval ? (t.minHopInterval = "15s",
                t.maxHopInterval = "45s") : t.hopInterval = "30s",
                n.transport = {
                    type: "udp",
                    udp: t
                }
            }
            return "salamander" === e.obfs && (n.obfs = {
                type: "salamander",
                salamander: {
                    password: e.obfsPassword
                }
            }),
            "none" !== e.bw && (n.bandwidth = {
                up: e.bw + " mbps",
                down: e.bw + " mbps"
            }),
            e.quic && (n.quic = Object.assign({}, p)),
            e.fastOpen && (n.fastOpen = !0),
            e.lazy && (n.lazy = !0),
            e.mimic && (n.mimic = {
                enabled: !0
            }),
            e.tcpForwarding.length && (n.tcpForwarding = e.tcpForwarding),
            e.udpForwarding.length && (n.udpForwarding = e.udpForwarding),
            n.socks5 = {
                listen: "127.0.0.1:" + e.proxyPort
            },
            e.http && (n.http = {
                listen: "127.0.0.1:" + e.proxyPort
            }),
            n
        }(e, t, r);
        h.raw = {
            server: o,
            client: i
        },
        h.meta = {
            o: e,
            cert: t,
            ech: r
        },
        N()
    }
    function N() {
        const {o: e, cert: t, ech: s} = h.meta
          , n = h.format
          , r = i[n]
          , c = x(h.raw.server, n, "Hysteria 2 server config (v" + o + ")")
          , l = x(h.raw.client, n, "Hysteria 2 client config (v" + o + ")")
          , u = function(e, t, s) {
            const n = {};
            if ("salamander" === e.obfs && (n.obfs = "salamander",
            n["obfs-password"] = e.obfsPassword),
            "realm" === e.mode || w(e.host) || (n.sni = e.host),
            "selfsigned" === e.tls && t && (e.linkNoInsecure || (n.insecure = "1"),
            n.pinSHA256 = t.pinHash || E(t.fingerprint)),
            e.ech && s && (n.ech = s.clientValue),
            "realm" === e.mode) {
                n.auth = e.password;
                const t = S(n);
                return "hysteria2+realm://" + C(e.token, "userinfo") + "@" + e.rendezvous + "/" + e.realmName + (t ? "?" + t : "")
            }
            let r = F(e.host, e.addr);
            if ("porthop" === e.mode && e.linkMport) {
                const t = String(e.hopRange).split(/[-,]/)[0] || "443";
                r = F(e.host, t),
                n.mport = e.hopRange
            }
            const a = function(e) {
                if (!e)
                    return "";
                const t = e.indexOf(":");
                return t >= 0 ? C(e.slice(0, t), "userinfo") + ":" + C(e.slice(t + 1), "userinfo") : C(e, "userinfo")
            }(e.password)
              , o = S(n);
            return "hysteria2://" + (a ? a + "@" : "") + r + "/" + (o ? "?" + o : "")
        }(e, t, s);
        let d = "";
        t ? (d += "# ───────── 自签名证书 ─────────\n# 类型       ECDSA P-384 (secp384r1 / EC384)\n# 有效期     " + g(t.notBefore) + " ~ " + g(t.notAfter) + "\n# SAN        " + e.host + "\n# SHA-256    " + t.fingerprint + "\n#\n# server.crt\n" + t.certPem + "\n# server.key\n" + t.keyPem,
        a("certInline").innerHTML = "<b>ECDSA P-384 (EC384)</b> · " + g(t.notBefore) + " ~ " + g(t.notAfter) + '<br><span class="fp">' + t.fingerprint + "</span>") : (d += "# ACME 模式：服务端启动时会自动申请证书，无需自签名证书与 server.key。\n",
        a("certInline").textContent = "ACME 自动申请（无需自签名证书）"),
        s && (d += "\n# ───────── ECH 密钥 ─────────\n# 公网名称（明文 SNI） " + s.publicName + "\n# config id            " + s.configId + "\n#\n# ech.pem（含私钥，保密）\n" + s.pem + "\n# 客户端 tls.ech 配置列表\n" + s.clientValue + "\n"),
        h.results = {
            server: c,
            client: l,
            cert: d,
            uri: u
        },
        h.files = [{
            name: "server." + r,
            data: c
        }, {
            name: "client." + r,
            data: l
        }],
        t && (h.files.push({
            name: "server.crt",
            data: t.certPem
        }),
        h.files.push({
            name: "server.key",
            data: t.keyPem
        }),
        "ca" === e.clientTls && h.files.push({
            name: "ca.crt",
            data: t.certPem
        })),
        s && h.files.push({
            name: "ech.pem",
            data: s.pem
        }),
        h.files.push({
            name: "使用说明.txt",
            data: q(e, t, s, r, u)
        }),
        A(),
        a("statusText").textContent = ("realm" === e.mode ? "Realms" : "porthop" === e.mode ? "端口跳跃" : e.host + ":" + e.addr) + " · " + n.toUpperCase() + (t ? " · EC384" : " · ACME") + (s ? " · ECH" : "") + (e.mimic ? " · Mimic" : "") + (e.quic ? " · QUIC+" : "") + (e.hopNote ? " · " + e.hopNote : "")
    }
    function A() {
        a("out-server").textContent = h.results.server,
        a("out-client").textContent = h.results.client,
        a("out-cert").textContent = h.results.cert,
        a("out-uri").textContent = h.results.uri;
        const e = {
            server: "out-server",
            client: "out-client",
            cert: "out-cert",
            uri: "out-uri"
        };
        for (const t in e)
            a(e[t]).hidden = t !== h.out
    }
    function I(e) {
        const t = c[e];
        t && (a("f_preset").value = e,
        a("presetDesc").textContent = t.desc,
        a("f_mode").value = t.mode,
        a("f_tls").value = t.tls,
        a("f_obfs").value = t.obfs,
        a("f_ech").checked = !!t.ech,
        a("f_masq").value = t.masq,
        a("f_bw").value = t.bw,
        a("f_http").checked = !!t.http,
        a("f_quic").checked = !!t.quic,
        a("f_mimic").checked = !!t.mimic,
        "custom" === t.port ? a("f_port").value = "custom" : a("f_port").value = t.port,
        k())
    }
    function T() {
        a("f_password").value = f(m),
        h.obfsPassword = f(m),
        a("f_statsSecret").value = f(24),
        a("f_realmName").value = v(),
        h.cert = null,
        h.certHost = null,
        h.ech = null,
        h.echName = null,
        P()
    }
    function U() {
        (function() {
            const e = a("f_preset");
            l.forEach(t => {
                const s = document.createElement("option");
                s.value = t,
                s.textContent = c[t].label,
                e.appendChild(s)
            }
            ),
            e.value = u,
            e.addEventListener("change", () => {
                I(e.value),
                P()
            }
            ),
            a("outTabs").addEventListener("click", e => {
                const t = e.target.closest("button[data-out]");
                t && (h.out = t.dataset.out,
                a("outTabs").querySelectorAll("button").forEach(e => e.classList.toggle("active", e === t)),
                A())
            }
            ),
            a("f_format").addEventListener("change", e => {
                h.format = e.target.value,
                N()
            }
            ),
            document.querySelectorAll("main input, main select, main textarea").forEach(e => {
                e.addEventListener("input", L),
                e.addEventListener("change", L)
            }
            ),
            a("pwBtn").addEventListener("click", e => {
                e.preventDefault(),
                a("f_password").value = f(m),
                P()
            }
            ),
            a("statsBtn").addEventListener("click", e => {
                e.preventDefault(),
                a("f_statsSecret").value = f(24),
                P()
            }
            ),
            a("realmBtn").addEventListener("click", e => {
                e.preventDefault(),
                a("f_realmName").value = v(),
                P()
            }
            ),
            a("regenBtn").addEventListener("click", T),
            a("downloadBtn").addEventListener("click", () => {
                h.files.length && function(e) {
                    const t = URL.createObjectURL(e)
                      , s = document.createElement("a");
                    s.href = t,
                    s.download = "hysteria2-config.zip",
                    document.body.appendChild(s),
                    s.click(),
                    document.body.removeChild(s),
                    setTimeout( () => URL.revokeObjectURL(t), 1500)
                }(r.createZip(h.files))
            }
            ),
            a("copyBtn").addEventListener("click", () => {
                var e, t;
                e = h.results[h.out] || "",
                t = () => {
                    const e = a("copyMsg");
                    e.classList.add("show"),
                    setTimeout( () => e.classList.remove("show"), 1400)
                }
                ,
                navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(e).then(t).catch( () => b(e, t)) : b(e, t)
            }
            )
        }
        )(),
        a("verBadge").textContent = "v" + o,
        I(u),
        a("f_host").value = "your.domain.com",
        a("f_password").value = f(m),
        h.obfsPassword = f(m),
        a("f_statsSecret").value = f(24),
        a("f_realmName").value = v(),
        a("f_proxyport").value = "1080",
        P()
    }
    "loading" === document.readyState ? document.addEventListener("DOMContentLoaded", U) : U()
}();