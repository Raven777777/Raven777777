!function(n) {
    "use strict";
    const t = (1n << 255n) - 19n
      , e = new Uint8Array(32);
    function r(n) {
        let t = 0n;
        for (let e = n.length - 1; e >= 0; e--)
            t = t << 8n | BigInt(n[e]);
        return t
    }
    function o(n) {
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
    function c(n) {
        return new Uint8Array([255 & n])
    }
    function i(n) {
        return new Uint8Array([n >> 8 & 255, 255 & n])
    }
    function u(t) {
        return n.HY2Cert.bytesToBase64(t)
    }
    function f(n, t) {
        return "-----BEGIN " + n + "-----\n" + (u(t).match(/.{1,64}/g) || [""]).join("\n") + "\n-----END " + n + "-----\n"
    }
    e[0] = 9,
    n.HY2ECH = {
        generateECH: function(l, s) {
            if (l = String(l || "").trim() || "www.cloudflare.com",
            "number" != typeof s || s < 0 || s > 255) {
                const t = new Uint8Array(1);
                n.crypto.getRandomValues(t),
                s = t[0]
            }
            const a = new Uint8Array(32);
            n.crypto.getRandomValues(a);
            const g = function(n, e) {
                const o = n.slice();
                o[0] &= 248,
                o[31] &= 127,
                o[31] |= 64;
                const c = r(o)
                  , i = r(e) & (1n << 255n) - 1n;
                let u = 1n
                  , f = 0n
                  , l = i
                  , s = 1n
                  , a = 0n;
                for (let n = 254; n >= 0; n--) {
                    const e = c >> BigInt(n) & 1n;
                    if (a ^= e,
                    a) {
                        let n = u;
                        u = l,
                        l = n,
                        n = f,
                        f = s,
                        s = n
                    }
                    a = e;
                    const r = (u + f) % t
                      , o = r * r % t
                      , g = (u - f + t) % t
                      , w = g * g % t
                      , y = (o - w + t) % t
                      , m = (l - s + t) % t * r % t
                      , E = (l + s) % t * g % t
                      , d = (m + E) % t;
                    l = d * d % t;
                    const h = (m - E + t) % t;
                    s = i * (h * h % t) % t,
                    u = o * w % t,
                    f = y * ((o + 121665n * y) % t) % t
                }
                if (a) {
                    let n = u;
                    u = l,
                    l = n,
                    n = f,
                    f = s,
                    s = n
                }
                return function(n) {
                    const t = new Uint8Array(32);
                    for (let e = 0; e < 32; e++)
                        t[e] = Number(0xffn & n),
                        n >>= 8n;
                    return t
                }(u * function(n, t, e) {
                    let r = 1n;
                    for (n %= e; t > 0n; )
                        1n & t && (r = r * n % e),
                        n = n * n % e,
                        t >>= 1n;
                    return r
                }((f % (g = t) + g) % g, g - 2n, g) % t);
                var g
            }(a, e)
              , w = function(n, t, e) {
                const r = (new TextEncoder).encode(n)
                  , u = o([c(t), i(32), i(e.length), e, i(4), i(1), i(1), c(0), c(r.length), r, i(0)])
                  , f = o([i(65037), i(u.length), u]);
                return o([i(f.length), f])
            }(l, s, g)
              , y = o([i(a.length), a, w]);
            return {
                publicName: l,
                configId: s,
                publicKey: g,
                keyPem: f("ECH KEYS", y),
                configPem: f("ECH CONFIGS", w),
                pem: f("ECH KEYS", y) + f("ECH CONFIGS", w),
                clientValue: u(w)
            }
        }
    }
}("undefined" != typeof window ? window : globalThis);