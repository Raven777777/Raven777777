!function() {
    "use strict";
    function t(t) {
        return null == t ? "null" : "boolean" == typeof t ? t ? "true" : "false" : "number" == typeof t ? isFinite(t) ? String(t) : "null" : function(t) {
            return !("" === t || /^\s|\s$/.test(t) || /[\n\r\t]/.test(t) || /^[#\-?:,\[\]{}&*!|>'"%@`]/.test(t) || /^(true|false|yes|no|on|off|null|~)$/i.test(t) || /^[-+]?(\d[\d_]*)(\.\d+)?([eE][-+]?\d+)?$/.test(t) || /^0x[0-9a-fA-F]+$/.test(t) || /:\s/.test(t) || /\s#/.test(t))
        }(n = String(t)) ? n : JSON.stringify(n);
        var n
    }
    function n(r, i) {
        const s = "  ".repeat(i);
        if (Array.isArray(r))
            return 0 === r.length ? s + "[]" : r.map(function(r) {
                if (r && "object" == typeof r && !Array.isArray(r)) {
                    const t = Object.keys(r);
                    if (0 === t.length)
                        return s + "- {}";
                    let n = "";
                    return t.forEach(function(l, o) {
                        const c = 0 === o ? s + "- " : s + "  ";
                        n += e(l, r[l], c, i + 1),
                        o < t.length - 1 && (n += "\n")
                    }),
                    n
                }
                return Array.isArray(r) ? s + "-\n" + n(r, i + 1) : s + "- " + t(r)
            }).join("\n");
        const l = Object.keys(r);
        return 0 === l.length ? s + "{}" : l.map(function(t) {
            return e(t, r[t], s, i)
        }).join("\n")
    }
    function e(e, r, i, s) {
        const l = function(t) {
            return t = String(t),
            /^[A-Za-z0-9_][A-Za-z0-9_.\-]*$/.test(t) ? t : JSON.stringify(t)
        }(e);
        return null == r ? i + l + ": null" : Array.isArray(r) ? 0 === r.length ? i + l + ": []" : i + l + ":\n" + n(r, s + 1) : "object" == typeof r ? (o = r) && "object" == typeof o && !Array.isArray(o) && 0 === Object.keys(o).length ? i + l + ": {}" : i + l + ":\n" + n(r, s + 1) : i + l + ": " + t(r);
        var o
    }
    function r(t) {
        let n = !1
          , e = !1;
        for (let r = 0; r < t.length; r++) {
            const i = t[r];
            if (n)
                "'" === i && ("'" === t[r + 1] ? r++ : n = !1);
            else if (e)
                "\\" === i ? r++ : '"' === i && (e = !1);
            else if ("'" === i)
                n = !0;
            else if ('"' === i)
                e = !0;
            else if ("#" === i && (0 === r || /\s/.test(t[r - 1])))
                return t.slice(0, r)
        }
        return t
    }
    function i(t) {
        return "-" === t.content || /^-\s/.test(t.content)
    }
    function s(t) {
        let n = !1
          , e = !1
          , r = 0;
        for (let i = 0; i < t.length; i++) {
            const s = t[i];
            if (n)
                "'" === s && (n = !1);
            else if (e)
                "\\" === s ? i++ : '"' === s && (e = !1);
            else if ("'" === s)
                n = !0;
            else if ('"' === s)
                e = !0;
            else if ("[" === s || "{" === s)
                r++;
            else if ("]" === s || "}" === s)
                r--;
            else if (":" === s && 0 === r && (i === t.length - 1 || " " === t[i + 1] || "\t" === t[i + 1]))
                return i
        }
        return -1
    }
    function l(t) {
        return -1 !== s(t)
    }
    function o(t) {
        if ((t = t.trim()).length >= 2 && '"' === t[0] && '"' === t[t.length - 1])
            try {
                return JSON.parse(t)
            } catch (n) {
                return t.slice(1, -1)
            }
        return t.length >= 2 && "'" === t[0] && "'" === t[t.length - 1] ? t.slice(1, -1).replace(/''/g, "'") : t
    }
    function c(t) {
        const n = s(t);
        return -1 === n ? null : {
            key: t.slice(0, n).trim(),
            value: t.slice(n + 1).trim()
        }
    }
    function u(t) {
        const n = [];
        let e = ""
          , r = !1
          , i = !1
          , s = 0;
        for (let l = 0; l < t.length; l++) {
            const o = t[l];
            r ? (e += o,
            "'" === o && (r = !1)) : i ? (e += o,
            "\\" === o ? e += t[++l] || "" : '"' === o && (i = !1)) : "'" === o ? (r = !0,
            e += o) : '"' === o ? (i = !0,
            e += o) : "[" === o || "{" === o ? (s++,
            e += o) : "]" === o || "}" === o ? (s--,
            e += o) : "," === o && 0 === s ? (n.push(e),
            e = "") : e += o
        }
        return ("" !== e.trim() || n.length > 0) && n.push(e),
        n.map(function(t) {
            return t.trim()
        })
    }
    function f(t) {
        if ("" === (t = t.trim()) || "~" === t || /^null$/i.test(t))
            return null;
        if (/^true$/i.test(t))
            return !0;
        if (/^false$/i.test(t))
            return !1;
        if ('"' === t[0] && '"' === t[t.length - 1] && t.length >= 2)
            try {
                return JSON.parse(t)
            } catch (n) {
                return t.slice(1, -1)
            }
        if ("'" === t[0] && "'" === t[t.length - 1] && t.length >= 2)
            return t.slice(1, -1).replace(/''/g, "'");
        if ("[" === t[0] && "]" === t[t.length - 1] && t.length >= 2) {
            const n = t.slice(1, -1).trim();
            return "" === n ? [] : u(n).map(f)
        }
        if ("{" === t[0] && "}" === t[t.length - 1] && t.length >= 2) {
            const n = t.slice(1, -1).trim()
              , e = {};
            return "" === n || u(n).forEach(function(t) {
                const n = c(t);
                n && (e[o(n.key)] = f(n.value))
            }),
            e
        }
        return /^[-+]?(\d[\d_]*)(\.\d+)?([eE][-+]?\d+)?$/.test(t) ? Number(t.replace(/_/g, "")) : t
    }
    function h(t, n) {
        return n >= t.length ? [null, n] : i(t[n]) ? g(t, n, t[n].indent) : a(t, n, t[n].indent)
    }
    function a(t, n, e) {
        const r = {};
        let s = n;
        for (; s < t.length; ) {
            const n = t[s];
            if (n.indent < e)
                break;
            if (n.indent > e) {
                s++;
                continue
            }
            if (i(n))
                break;
            const l = c(n.content);
            if (!l) {
                s++;
                continue
            }
            const u = o(l.key)
              , a = l.value;
            if ("" === a) {
                const n = t[s + 1];
                if (n && n.indent > e) {
                    const n = h(t, s + 1);
                    r[u] = n[0],
                    s = n[1]
                } else if (n && n.indent === e && i(n)) {
                    const n = g(t, s + 1, e);
                    r[u] = n[0],
                    s = n[1]
                } else
                    r[u] = null,
                    s++
            } else if (/^[|>][-+]?\d*$/.test(a)) {
                const n = [];
                let i = s + 1;
                for (; i < t.length && t[i].indent > e; )
                    n.push(t[i].content),
                    i++;
                r[u] = n.join("\n"),
                s = i
            } else
                r[u] = f(a),
                s++
        }
        return [r, s]
    }
    function g(t, n, e) {
        const r = [];
        let s = n;
        for (; s < t.length; ) {
            const n = t[s];
            if (n.indent < e || !i(n))
                break;
            const o = n.content.replace(/^-\s*/, "");
            if ("" === o) {
                const n = t[s + 1];
                if (n && n.indent > e) {
                    const n = h(t, s + 1);
                    r.push(n[0]),
                    s = n[1]
                } else if (n && n.indent === e && i(n)) {
                    const n = g(t, s + 1, e);
                    r.push(n[0]),
                    s = n[1]
                } else
                    r.push(null),
                    s++
            } else if (l(o)) {
                const n = [{
                    indent: e + 2,
                    content: o
                }];
                for (s++; s < t.length && t[s].indent > e; )
                    n.push(t[s]),
                    s++;
                const i = a(n, 0, e + 2);
                r.push(i[0])
            } else
                r.push(f(o)),
                s++
        }
        return [r, s]
    }
    ("undefined" != typeof window ? window : globalThis).HY2YAML = {
        stringify: function(t) {
            return n(t, 0) + "\n"
        },
        parse: function(t) {
            const n = function(t) {
                const n = String(t).replace(/\r\n?/g, "\n").split("\n")
                  , e = [];
                for (let t = 0; t < n.length; t++) {
                    const i = r(n[t].replace(/\t/g, "  "));
                    if (/^\s*$/.test(i))
                        continue;
                    const s = i.match(/^ */)[0].length;
                    e.push({
                        indent: s,
                        content: i.trim()
                    })
                }
                return e
            }(t);
            return 0 === n.length ? {} : h(n, 0)[0]
        }
    }
}();