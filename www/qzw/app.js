"use strict";
/* ============================================================
   千字文 8×8 矩阵编解码器
   - 左矩阵常驻：空闲时用固定内容/口令反复编码并翻转
   - 右侧输入框：编码 / 解码，矩阵固定为右侧结果
   ============================================================ */

/* ---------- 字典 ---------- */
const CHARS = Array.from(window.DICT);
const IDX = Object.create(null);
CHARS.forEach((c, i) => (IDX[c] = i));

/* ---------- 常量 ---------- */
const BASE = 1000;
const TOTAL = 64;                 // 8×8
const AUTH = 6;                   // 认证标签 6 位 ≈ 59.8 bit
const SA = 3;                     // 每消息随机盐（HKDF 盐）3 位
const BODY = TOTAL - AUTH - SA;   // 55
const NP = BODY - 2;              // 载荷上限 53 位 ≈ 528 bit ≈ 66 字节
const NROW = 8, NCOL = 8;
const NTRANS = 8 * NROW * NCOL;   // 512 种矩阵排列 -> 9 bit
const CHK = 4;                    // 无口令模式公开校验位数
const SALT = new TextEncoder().encode("qzw-grid-v2");
const ITER = 200000;
const enc8 = new TextEncoder(), dec8 = new TextDecoder();
const IDLE_TEXT = "299792458";
const IDLE_PWD = "299792458";
const FLIP_ALL_MS = 3000;         // 3 秒内全部翻完
const FLIP_DUR = 600;
const FLIP_PAUSE = 1000;          // 翻完等 1 秒

/* ---------- 工具 ---------- */
const bytesToBig = b => { let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x); return n; };
const bigToMinBytes = n => {
  let h = n.toString(16); if (h.length & 1) h = "0" + h;
  const o = new Uint8Array(h.length / 2);
  for (let i = 0; i < o.length; i++) o[i] = parseInt(h.substr(i * 2, 2), 16);
  return o;
};
const bigToDigits = n => {
  if (n === 0n) return [0];
  const d = []; while (n > 0n) { d.push(Number(n % 1000n)); n /= 1000n; } return d.reverse();
};
const digitsToBig = d => { let n = 0n; for (const x of d) n = n * 1000n + BigInt(x); return n; };
const eqArr = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const randInt = n => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };

/* 输入字节上限：哨兵(1)+数据(d) 需 < 1000^NP */
const MAX_BYTES = (() => {
  for (let d = 0; ; d++) {
    const b = new Uint8Array(1 + d); b[0] = 1; b.fill(255, 1);
    if (bigToDigits(bytesToBig(b)).length > NP) return d - 1;
  }
})();

/* ---------- 压缩 ---------- */
async function deflateRaw(b) {
  const cs = new CompressionStream("deflate-raw");
  const w = cs.writable.getWriter(); w.write(b); w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}
async function inflateRaw(b) {
  const ds = new DecompressionStream("deflate-raw");
  const w = ds.writable.getWriter(); w.write(b); w.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

/* ---------- 载荷 ---------- */
async function makePayload(text) {
  const raw = enc8.encode(text);
  const s1 = new Uint8Array(raw.length + 1); s1[0] = 1; s1.set(raw, 1);
  let ds = bigToDigits(bytesToBig(s1));
  if (ds.length <= NP) return { flag: 1, ds };
  try {
    const comp = await deflateRaw(raw);
    const s2 = new Uint8Array(comp.length + 1); s2[0] = 1; s2.set(comp, 1);
    ds = bigToDigits(bytesToBig(s2));
    if (ds.length <= NP) return { flag: 2, ds };
  } catch (e) {}
  throw new Error(`内容过长：最多约 ${MAX_BYTES} 字节（当前 ${raw.length} 字节）`);
}
async function readPayload(flag, ds) {
  let blob = bigToMinBytes(digitsToBig(ds)).slice(1);   // 去哨兵
  if (flag === 2) blob = await inflateRaw(blob);
  return dec8.decode(blob);
}

/* ---------- 加密（可选） ---------- */
const keyCache = new Map();                 // 口令 -> 基础密钥（避免反复 PBKDF2）
function baseKey(pwd) {
  let p = keyCache.get(pwd);
  if (!p) {
    p = (async () => {
      const b = await crypto.subtle.importKey("raw", enc8.encode(pwd), "PBKDF2", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: SALT, iterations: ITER, hash: "SHA-256" }, b, 256);
      return crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    })();
    keyCache.set(pwd, p);
    if (keyCache.size > 16) keyCache.delete(keyCache.keys().next().value);
  }
  return p;
}
/* HKDF-Extract：基础密钥 + 每消息盐 -> 工作密钥（不增加 PBKDF2 次数） */
async function saltKey(pwd, saltDigits) {
  const k = await baseKey(pwd);
  const msg = new Uint8Array(4 + saltDigits.length * 2);
  msg[0] = 0x53; msg[1] = 0x41; msg[2] = 0x4c; msg[3] = 0x54;      // "SALT"
  for (let i = 0; i < saltDigits.length; i++) { msg[4 + i * 2] = saltDigits[i] >> 8 & 255; msg[5 + i * 2] = saltDigits[i] & 255; }
  const raw = new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function prfDigits(key, tag, ctx, outlen) {
  const msg = new Uint8Array(4 + ctx.length * 2);
  msg[0] = tag >>> 24 & 255; msg[1] = tag >>> 16 & 255; msg[2] = tag >>> 8 & 255; msg[3] = tag & 255;
  for (let i = 0; i < ctx.length; i++) { msg[4 + i * 2] = ctx[i] >> 8 & 255; msg[5 + i * 2] = ctx[i] & 255; }
  const out = []; let counter = 0;
  while (out.length < outlen) {
    const buf = new Uint8Array(msg.length + 8); buf.set(msg);
    let x = counter++;
    for (let i = 7; i >= 0; i--) { buf[msg.length + i] = x & 255; x = Math.floor(x / 256); }
    const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, buf));
    for (let i = 0; i < 32; i += 2) { const v = (h[i] << 8) | h[i + 1]; if (v < 64000) { out.push(v % BASE); if (out.length >= outlen) break; } }
  }
  return out;
}
async function feistel(key, ds, inverse) {
  const m = ds.length;
  if (m === 0) return [];
  if (m === 1) { const k = (await prfDigits(key, 0xDEAD, [], 1))[0]; return [inverse ? (ds[0] - k + BASE) % BASE : (ds[0] + k) % BASE]; }
  const i = m >> 1, j = m - i;
  let L = ds.slice(0, i), R = ds.slice(i);
  if (!inverse) {
    for (let r = 0; r < 8; r++) { const pad = await prfDigits(key, r, R, L.length); const nL = R, nR = L.map((l, k) => (l + pad[k]) % BASE); L = nL; R = nR; }
  } else {
    for (let r = 7; r >= 0; r--) {
      const lsize = (r % 2 === 0) ? i : j, Rold = L;
      const pad = await prfDigits(key, r, Rold, lsize);
      const Lold = R.map((v, k) => (v - pad[k] + BASE) % BASE);
      L = Lold; R = Rold;
    }
  }
  return L.concat(R);
}

/* ---------- 8×8 矩阵排列 ---------- */
function applyD(G, d) {
  const N = NROW, M = NCOL;
  const mk = f => Array.from({ length: N }, (_, i) => Array.from({ length: M }, (_, j) => f(i, j)));
  switch (d) {
    case 0: return G.map(r => r.slice());
    case 1: return mk((i, j) => G[N - 1 - j][i]);
    case 2: return mk((i, j) => G[N - 1 - i][M - 1 - j]);
    case 3: return mk((i, j) => G[j][M - 1 - i]);
    case 4: return G.map(r => r.slice().reverse());
    case 5: return G.slice().reverse().map(r => r.slice());
    case 6: return mk((i, j) => G[j][i]);
    default: return mk((i, j) => G[M - 1 - j][N - 1 - i]);
  }
}
const DINV = [0, 3, 2, 1, 4, 5, 6, 7];
function place(full, extra) {
  const d = Math.floor(extra / (NROW * NCOL)), r = Math.floor(extra / NCOL) % NROW, c = extra % NCOL;
  let G = []; for (let i = 0; i < NROW; i++) G.push(full.slice(i * NCOL, i * NCOL + NCOL));
  G = Array.from({ length: NROW }, (_, i) => G[(i - r + NROW) % NROW].slice());
  G = G.map(row => Array.from({ length: NCOL }, (_, j) => row[(j - c + NCOL) % NCOL]));
  return applyD(G, d);
}
function unplace(G, extra) {
  const d = Math.floor(extra / (NROW * NCOL)), r = Math.floor(extra / NCOL) % NROW, c = extra % NCOL;
  let H = applyD(G, DINV[d]);
  H = H.map(row => Array.from({ length: NCOL }, (_, j) => row[(j + c) % NCOL]));
  H = Array.from({ length: NROW }, (_, i) => H[(i + r) % NROW].slice());
  return H.flat();
}

/* ---------- 公开摘要（校验和） ---------- */
async function digestDigits(flag, ds, n) {
  const msg = new Uint8Array(1 + ds.length * 2);
  msg[0] = flag;
  for (let i = 0; i < ds.length; i++) { msg[1 + i * 2] = ds[i] >> 8 & 255; msg[2 + i * 2] = ds[i] & 255; }
  const out = []; let c = 0;
  while (out.length < n) {
    const buf = new Uint8Array(msg.length + 1); buf.set(msg); buf[msg.length] = c++;
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    for (let i = 0; i < 32; i += 2) { const v = (h[i] << 8) | h[i + 1]; if (v < 64000) { out.push(v % BASE); if (out.length >= n) break; } }
  }
  return out;
}

/* ---------- 主流程 ---------- */
const toGrid = (full, extra) => place(full, extra).map(r => r.map(x => CHARS[x]).join(""));

async function encodePlain(flag, ds) {
  const filler = (TOTAL - 2 - CHK) - ds.length;      // 填满 64 位
  const dig = await digestDigits(flag, ds, CHK + filler);
  const full = [flag, ds.length, ...ds, ...dig];
  const extra = (await digestDigits(flag, ds, 1))[0] % NTRANS;
  return { grid: toGrid(full, extra), extra };
}
async function decodePlain(G) {
  for (let e = 0; e < NTRANS; e++) {
    const full = unplace(G, e);
    const flag = full[0], plen = full[1];
    if ((flag !== 1 && flag !== 2) || plen < 1 || plen > TOTAL - 2 - CHK) continue;
    const ds = full.slice(2, 2 + plen), dig = full.slice(2 + plen);
    if (!eqArr(dig, await digestDigits(flag, ds, dig.length))) continue;
    return { text: await readPayload(flag, ds), extra: e };
  }
  throw new Error("解码失败：这不是有效的千字文矩阵");
}
async function encodeEncrypted(flag, ds, password) {
  const pad = NP - ds.length, rnd = new Uint16Array(pad); crypto.getRandomValues(rnd);
  const body = [flag, ds.length, ...ds]; for (let i = 0; i < pad; i++) body.push(rnd[i] % BASE);
  const salt = [randInt(BASE), randInt(BASE), randInt(BASE)].slice(0, SA);
  const key = await saltKey(password, salt);
  const ct = await feistel(key, body, false);
  const full = salt.concat(ct, await prfDigits(key, 0xAC, salt.concat(ct), AUTH));
  const extra = randInt(NTRANS);
  return { grid: toGrid(full, extra), extra };
}
async function encode(text, password) {
  if (!text.length) throw new Error("请输入内容");
  const { flag, ds } = await makePayload(text);
  return password ? encodeEncrypted(flag, ds, password) : encodePlain(flag, ds);
}
async function decode(flat, password) {
  flat = flat.replace(/\s+/g, "");
  if (flat.length !== TOTAL) throw new Error("需要正好 " + TOTAL + " 个字（当前 " + flat.length + "）");
  const G = [];
  for (let i = 0; i < NROW; i++) {
    const row = Array.from(flat.slice(i * NCOL, i * NCOL + NCOL));
    G.push(row.map(ch => IDX[ch] === undefined ? NaN : IDX[ch]));
  }
  if (G.flat().some(x => Number.isNaN(x))) throw new Error("含有非千字文字符");
  if (!password) return decodePlain(G);
  for (let e = 0; e < NTRANS; e++) {
    const full = unplace(G, e);
    const salt = full.slice(0, SA), ct = full.slice(SA, SA + BODY), tg = full.slice(SA + BODY);
    const key = await saltKey(password, salt);
    if (!eqArr(tg, await prfDigits(key, 0xAC, salt.concat(ct), AUTH))) continue;
    const body = await feistel(key, ct, true);
    const flag = body[0], plen = body[1];
    if ((flag !== 1 && flag !== 2) || plen < 1 || plen > NP) continue;
    return { text: await readPayload(flag, body.slice(2, 2 + plen)), extra: e };
  }
  throw new Error("认证失败：口令错误或内容被篡改");
}

/* ============ 界面 ============ */
const $ = id => document.getElementById(id);
const matrixEl = $("matrix"), inputEl = $("input"), pwdEl = $("pwd");
const outEl = $("out"), metaEl = $("meta"), msgEl = $("msg"), infoEl = $("info");
const panelEl = document.querySelector(".panel");

/* 卡片高度锁定为矩阵高度，避免结果出现时被撞高 */
function syncHeights() {
  if (window.innerWidth > 860) panelEl.style.height = matrixEl.offsetHeight + "px";
  else panelEl.style.height = "";
}

let cells = [];
let idleOn = false, idleTimer = null, runMsgTimer = null;

function buildGrid() {
  matrixEl.innerHTML = "";
  matrixEl.setAttribute("aria-hidden", "true");       // 装饰性矩阵，对读屏隐藏
  cells = [];
  for (let i = 0; i < TOTAL; i++) {
    const d = document.createElement("div");
    d.className = "cell"; d.textContent = CHARS[0];
    matrixEl.appendChild(d); cells.push(d);
  }
}
function setGridStatic(flat) { for (let i = 0; i < TOTAL; i++) cells[i].textContent = flat[i]; }

function flipTo(flat, maxDelay, dur) {
  let maxEnd = 0;
  for (let i = 0; i < TOTAL; i++) {
    const cell = cells[i], ch = flat[i];
    if (cell.textContent === ch) continue;
    const delay = Math.random() * maxDelay;
    maxEnd = Math.max(maxEnd, delay + dur);
    setTimeout(() => {
      cell.animate(
        [{ transform: "rotateY(0deg)" }, { transform: "rotateY(90deg)" }, { transform: "rotateY(0deg)" }],
        { duration: dur, easing: "ease-in-out" }
      );
      setTimeout(() => { cell.textContent = ch; }, dur / 2);
    }, delay);
  }
  return maxEnd;
}

async function idleCycle() {
  if (!idleOn) return;
  let end = FLIP_PAUSE;
  try {
    const { grid } = await encode(IDLE_TEXT, IDLE_PWD);   // 每轮因随机填充而不同
    if (!idleOn) return;
    end = flipTo(grid.join(""), FLIP_ALL_MS - FLIP_DUR, FLIP_DUR);
  } catch (e) { /* 忽略，继续下一轮 */ }
  idleTimer = setTimeout(() => { if (idleOn) idleCycle(); }, end + FLIP_PAUSE);
}
function enterIdle() {
  if (idleOn) return;
  idleOn = true;
  outEl.classList.add("hidden");
  infoEl.classList.remove("hidden");
  metaEl.textContent = ""; msgEl.textContent = ""; msgEl.className = "msg";
  idleCycle();
}
function exitIdle() { idleOn = false; clearTimeout(idleTimer); }

async function run(kind) {
  /* 输入为空：不停动画，继续（或恢复）空闲演算，只给个提示 */
  if (inputEl.value.trim() === "") {
    enterIdle();
    msgEl.textContent = "请输入内容"; msgEl.className = "msg err";
    clearTimeout(runMsgTimer);
    runMsgTimer = setTimeout(() => { if (idleOn) { msgEl.textContent = ""; msgEl.className = "msg"; } }, 1500);
    return;
  }
  exitIdle();
  msgEl.textContent = "计算中…"; msgEl.className = "msg"; outEl.classList.add("hidden");
  try {
    if (kind === "enc") {
      const { grid, extra } = await encode(inputEl.value, pwdEl.value);
      flipTo(grid.join(""), 800, 500);
      infoEl.classList.add("hidden");
      outEl.textContent = grid.join(""); outEl.classList.remove("hidden");
      metaEl.textContent = "矩阵方位 " + extra + " / " + NTRANS + " · " + (pwdEl.value ? "已加密" : "无口令");
      msgEl.textContent = "编码完成";
    } else {
      const { text, extra } = await decode(inputEl.value, pwdEl.value);
      setGridStatic(inputEl.value.replace(/\s+/g, ""));    // 左侧固定为输入密文
      infoEl.classList.add("hidden");
      outEl.textContent = text; outEl.classList.remove("hidden");
      metaEl.textContent = "矩阵方位 " + extra + " / " + NTRANS;
      msgEl.textContent = "解码完成";
    }
  } catch (e) {
    msgEl.textContent = e.message || String(e); msgEl.className = "msg err";
  }
}

function updateSub() {
  const n = enc8.encode(inputEl.value).length;
  const over = n > MAX_BYTES;
  $("sub").textContent = `输入 ≤ ${MAX_BYTES} 字节 · 当前 ${n} 字节`;
  $("sub").style.color = over ? "#d24b4b" : "";
}

/* 事件 */
$("enc").onclick = () => run("enc");
$("dec").onclick = () => run("dec");
inputEl.addEventListener("input", () => {
  updateSub();
  if (inputEl.value.trim() === "") enterIdle();
  else exitIdle();
});
inputEl.addEventListener("keydown", e => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") run("enc"); });
window.addEventListener("resize", syncHeights);
window.addEventListener("load", syncHeights);

/* 点击输出框复制 */
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; }
  catch (e) {
    const ta = document.createElement("textarea");
    ta.value = t; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch (_) {}
    document.body.removeChild(ta); return ok;
  }
}
outEl.addEventListener("click", async () => {
  const t = outEl.textContent;
  if (!t) return;
  const ok = await copyText(t);
  outEl.classList.add("copied");
  const pm = msgEl.textContent, pc = msgEl.className, pe = metaEl.textContent;
  msgEl.textContent = ok ? "已复制" : "复制失败"; msgEl.className = "msg" + (ok ? "" : " err");
  setTimeout(() => { outEl.classList.remove("copied"); msgEl.textContent = pm; msgEl.className = pc; metaEl.textContent = pe; }, 1200);
});
if (!(self.crypto && self.crypto.subtle)) {
  msgEl.textContent = "当前环境不支持 Web Crypto，请用 https 或 localhost 打开";
  msgEl.className = "msg err";
}

/* 启动 */
buildGrid();
updateSub();
syncHeights();
enterIdle();
