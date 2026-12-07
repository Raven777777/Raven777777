!function(t) {
    "use strict";
    const e = function() {
        const t = new Uint32Array(256);
        for (let e = 0; e < 256; e++) {
            let n = e;
            for (let t = 0; t < 8; t++)
                n = 1 & n ? 3988292384 ^ n >>> 1 : n >>> 1;
            t[e] = n >>> 0
        }
        return t
    }();
    function n(t) {
        let n = 4294967295;
        for (let i = 0; i < t.length; i++)
            n = e[255 & (n ^ t[i])] ^ n >>> 8;
        return (4294967295 ^ n) >>> 0
    }
    t.HY2Zip = {
        createZip: function(t, e) {
            const i = 65535 & ((e = e || new Date).getHours() << 11 | e.getMinutes() << 5 | e.getSeconds() >> 1)
              , s = 65535 & (e.getFullYear() - 1980 << 9 | e.getMonth() + 1 << 5 | e.getDate())
              , r = []
              , U = [];
            let o = 0;
            t.forEach(function(t) {
                const e = (new TextEncoder).encode(t.name)
                  , c = function(t) {
                    return t instanceof Uint8Array ? t : t instanceof ArrayBuffer ? new Uint8Array(t) : (new TextEncoder).encode(String(t))
                }(t.data)
                  , a = n(c)
                  , l = new Uint8Array(30 + e.length)
                  , f = new DataView(l.buffer);
                f.setUint32(0, 67324752, !0),
                f.setUint16(4, 20, !0),
                f.setUint16(6, 2048, !0),
                f.setUint16(8, 0, !0),
                f.setUint16(10, i, !0),
                f.setUint16(12, s, !0),
                f.setUint32(14, a, !0),
                f.setUint32(18, c.length, !0),
                f.setUint32(22, c.length, !0),
                f.setUint16(26, e.length, !0),
                f.setUint16(28, 0, !0),
                l.set(e, 30),
                r.push(l, c);
                const g = new Uint8Array(46 + e.length)
                  , u = new DataView(g.buffer);
                u.setUint32(0, 33639248, !0),
                u.setUint16(4, 20, !0),
                u.setUint16(6, 20, !0),
                u.setUint16(8, 2048, !0),
                u.setUint16(10, 0, !0),
                u.setUint16(12, i, !0),
                u.setUint16(14, s, !0),
                u.setUint32(16, a, !0),
                u.setUint32(20, c.length, !0),
                u.setUint32(24, c.length, !0),
                u.setUint16(28, e.length, !0),
                u.setUint16(30, 0, !0),
                u.setUint16(32, 0, !0),
                u.setUint16(34, 0, !0),
                u.setUint16(36, 0, !0),
                u.setUint32(38, 0, !0),
                u.setUint32(42, o, !0),
                g.set(e, 46),
                U.push(g),
                o += l.length + c.length
            });
            let c = 0;
            for (const t of U)
                c += t.length;
            const a = new Uint8Array(22)
              , l = new DataView(a.buffer);
            l.setUint32(0, 101010256, !0),
            l.setUint16(8, t.length, !0),
            l.setUint16(10, t.length, !0),
            l.setUint32(12, c, !0),
            l.setUint32(16, o, !0);
            const f = r.concat(U, [a]);
            return new Blob(f,{
                type: "application/zip"
            })
        },
        crc32: n
    }
}("undefined" != typeof window ? window : globalThis);