!function() {
    "use strict";
    function n(n) {
        return n && "object" == typeof n && !Array.isArray(n)
    }
    function t(t) {
        return Array.isArray(t) && t.length > 0 && t.every(n)
    }
    function o(n) {
        return "string" == typeof n ? JSON.stringify(n) : "number" == typeof n ? isFinite(n) ? String(n) : "0" : "boolean" == typeof n ? n ? "true" : "false" : Array.isArray(n) ? "[" + n.map(o).join(", ") + "]" : JSON.stringify(String(n))
    }
    function r(n) {
        return /^[A-Za-z0-9_-]+$/.test(n) ? n : JSON.stringify(n)
    }
    function s(i, e, f) {
        const u = []
          , c = []
          , h = [];
        for (const s of Object.keys(i)) {
            const e = i[s];
            t(e) ? h.push([s, e]) : n(e) ? c.push([s, e]) : null != e && u.push(r(s) + " = " + o(e))
        }
        e.length && f.push("[" + e.map(r).join(".") + "]");
        for (const n of u)
            f.push(n);
        e.length && (c.length || h.length) && f.push("");
        for (const [n,t] of c)
            s(t, e.concat(n), f);
        for (const [n,t] of h)
            t.forEach( (o, i) => {
                const u = e.concat(n);
                f.push("[[" + u.map(r).join(".") + "]]");
                const c = [];
                s(o, u, c),
                c.length && c[0] === "[" + u.map(r).join(".") + "]" && c.shift();
                for (const n of c)
                    f.push(n);
                i < t.length - 1 && f.push("")
            }
            )
    }
    ("undefined" != typeof window ? window : globalThis).HY2TOML = {
        stringify: function(n, t) {
            const o = [];
            return t && o.push("# " + t),
            s(n, [], o),
            o.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
        }
    }
}();