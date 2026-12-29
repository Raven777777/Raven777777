!function(n) {
    "use strict";
    const t = n.crypto && n.crypto.subtle;
    function e(n) {
        let t = 0;
        for (const e of n)
            t += e.length;
        const e = new Uint8Array(t);
        let r = 0;
        for (const t of n)
            e.set(t, r),
            r += t.length;
        return e
    }
    function r(n) {
        return (new TextEncoder).encode(n)
    }
    function o(n) {
        let t = "";
        for (let e = 0; e < n.length; e++)
            t += String.fromCharCode(n[e]);
        return "function" == typeof btoa ? btoa(t) : Buffer.from(n).toString("base64")
    }
    function i(n, t) {
        const e = [];
        for (let t = 0; t < n.length; t++)
            e.push(n[t].toString(16).padStart(2, "0").toUpperCase());
        return t ? e.join(t) : e.join("")
    }
    function c(n) {
        if (n < 128)
            return new Uint8Array([n]);
        const t = [];
        let e = n;
        for (; e > 0; )
            t.unshift(255 & e),
            e = Math.floor(e / 256);
        return new Uint8Array([128 | t.length].concat(t))
    }
    function u(n, t) {
        const r = t instanceof Uint8Array ? t : new Uint8Array(t || 0);
        return e([new Uint8Array([n]), c(r.length), r])
    }
    function a() {
        return u(48, e(Array.prototype.slice.call(arguments)))
    }
    function s(n) {
        let t = 0;
        for (; t < n.length - 1 && 0 === n[t]; )
            t++;
        let r = n.slice(t);
        return 128 & r[0] && (r = e([new Uint8Array([0]), r])),
        u(2, r)
    }
    function f(n) {
        const t = n.split(".").map(Number)
          , e = [40 * t[0] + t[1]];
        for (let n = 2; n < t.length; n++) {
            let r = t[n];
            const o = [127 & r];
            for (r = Math.floor(r / 128); r > 0; )
                o.unshift(127 & r | 128),
                r = Math.floor(r / 128);
            for (const n of o)
                e.push(n)
        }
        return u(6, new Uint8Array(e))
    }
    function l(n, t) {
        return u(3, e([new Uint8Array([t || 0]), n]))
    }
    function p(n) {
        return u(4, n)
    }
    function y(n) {
        return u(1, new Uint8Array([n ? 255 : 0]))
    }
    function h(n) {
        const t = n.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"
          , e = n.getUTCFullYear() <= 2049;
        return u(e ? 23 : 24, r(e ? t.slice(2) : t))
    }
    function ip4Bytes(n) {
        if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(n))
            return null;
        const t = n.split(".");
        return t.some(n => +n > 255 || n.length > 1 && "0" === n[0]) ? null : new Uint8Array(t.map(Number))
    }
    function ip6Bytes(n) {
        const t = n.split("::");
        if (t.length > 2)
            return null;
        const s = n => {
            if (!n)
                return [];
            const t = n.split(":")
              , o = [];
            for (let n = 0; n < t.length; n++) {
                const e = t[n];
                if (n === t.length - 1 && -1 !== e.indexOf(".")) {
                    const n = ip4Bytes(e);
                    if (!n)
                        return null;
                    o.push(n[0] << 8 | n[1], n[2] << 8 | n[3])
                } else {
                    if (!/^[0-9a-fA-F]{1,4}$/.test(e))
                        return null;
                    o.push(parseInt(e, 16))
                }
            }
            return o
        }
          , e = s(t[0])
          , i = t.length > 1 ? s(t[1]) : [];
        if (!e || !i)
            return null;
        const o = e.length + i.length;
        if (t.length > 1 ? o > 7 : 8 !== o)
            return null;
        const c = t.length > 1 ? e.concat(new Array(8 - o).fill(0), i) : e
          , f = new Uint8Array(16);
        return c.forEach( (n, t) => {
            f[2 * t] = n >> 8 & 255,
            f[2 * t + 1] = 255 & n
        }
        ),
        f
    }
    function w(n) {
        return a(function() {
            return u(49, e(Array.prototype.slice.call(arguments)))
        }(a(f("2.5.4.3"), u(12, r(n)))))
    }
    const A = a(f("1.2.840.10045.4.3.3"));
    function g(n, t) {
        return "-----BEGIN " + t + "-----\n" + (o(n).match(/.{1,64}/g) || [""]).join("\n") + "\n-----END " + t + "-----\n"
    }
    n.HY2Cert = {
        generateSelfSigned: async function(e, o) {
            if (!t)
                throw new Error("当前环境不支持 Web Crypto，请使用 https 或 localhost 打开页面");
            e = String(e || "").trim().replace(/^\[(.*)\]$/, "$1");
            let v4 = null
              , v6 = null;
            if (/^[\d.]+$/.test(e)) {
                if (!(v4 = ip4Bytes(e)))
                    throw new Error("无效的 IPv4 地址：" + e)
            } else if (-1 !== e.indexOf(":")) {
                if (!(v6 = ip6Bytes(e.replace(/%.*$/, ""))))
                    throw new Error("无效的 IPv6 地址：" + e)
            } else if (!e || e.length > 253 || /[\s\x00-\x1f\x7f]/.test(e)) {
                throw new Error("无效的服务器地址：" + e)
            }
            const c = (o = o || {}).days || 3650
              , U = await t.generateKey({
                name: "ECDSA",
                namedCurve: "P-384"
            }, !0, ["sign", "verify"])
              , d = new Uint8Array(await t.exportKey("spki", U.publicKey))
              , m = new Date(Date.now() - 6e4)
              , C = new Date(Date.now() + 24 * c * 60 * 60 * 1e3)
              , E = a(u(160, function() {
                const n = [];
                let t = 2;
                for (; t > 0; )
                    n.unshift(255 & t),
                    t = Math.floor(t / 256);
                return s(new Uint8Array(n))
            }()), function() {
                const t = new Uint8Array(16);
                return n.crypto.getRandomValues(t),
                t[0] &= 127,
                0 === t[0] && (t[0] = 1),
                s(t)
            }(), A, w(e), a(h(m), h(C)), w(e), d, function(n) {
                const t = [];
                return t.push(a(f("2.5.29.17"), p(a(v4 || v6 ? u(135, v4 || v6) : u(130, r(n)))))),
                t.push(a(f("2.5.29.19"), y(!0), p(a()))),
                t.push(a(f("2.5.29.15"), y(!0), p(l(new Uint8Array([128]), 7)))),
                t.push(a(f("2.5.29.37"), p(a(f("1.3.6.1.5.5.7.3.1"))))),
                u(163, a.apply(null, t))
            }(e))
              , S = function(n) {
                const t = n.length / 2;
                return a(s(n.slice(0, t)), s(n.slice(t)))
            }(new Uint8Array(await t.sign({
                name: "ECDSA",
                hash: "SHA-384"
            }, U.privateKey, E)))
              , b = a(E, A, l(S, 0))
              , D = new Uint8Array(await t.exportKey("pkcs8", U.privateKey))
              , I = new Uint8Array(await t.digest("SHA-256", b));
            return {
                curve: "P-384 (secp384r1 / EC384)",
                certDer: b,
                certPem: g(b, "CERTIFICATE"),
                keyPem: g(D, "PRIVATE KEY"),
                fingerprint: i(I, ":"),
                pinHash: i(I, "").toLowerCase(),
                notBefore: m,
                notAfter: C
            }
        },
        toHex: i,
        bytesToBase64: o
    }
}("undefined" != typeof window ? window : globalThis);