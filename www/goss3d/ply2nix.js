// ply2nix.js — 单文件零依赖的 PLY → .nix 编码器（nix.py 的 pack 端，纯 Web 标准库）
//
// 用法（浏览器 / node 均可）：
//   import { pack, encode, parsePly } from './ply2nix.js';
//   const { levels } = await pack(plyBuffer, { min: 4000, levels: 4 });
//   levels[0].nix      // Uint8Array，NIF1 码流，直接喂给 nix.js 的 <nix-gs> / parseNix
//
// 与 nix.py pack 同一套率控制三件套，输出可被 nix.js 直接解码：
//   1. prune    几何阶梯 |G_l| = c_min·exp(ln(|G|/c_min)·l/(L-1))，重要性 = sigmoid(opacity)·∏scale
//   2. quantize 位置按层级 10/12/14/16 bit 定点，其余属性 8 bit；高于本层 SH 阶的 f_rest 丢弃
//   3. entropy  deflate-raw（浏览器 CompressionStream 原生，无需依赖）
// 熵编码器与 nix.py 不同（zlib level 9 vs 浏览器默认），码流比 Python 大几个百分点；解码后一致。
//
// 只做转换：不写 .ply（浏览器里直接预览 .nix 就行），不做 CLI。
// ponytail: 位运算/浮点按 numpy float32 语义对齐（Math.fround），换来的好处是与 nix.py 的码流
//           基本逐字节一致 —— out/ply2nix_test.mjs 就在验这件事。

const MAGIC = 'NIF1';
// SH 阶 -> f_rest 每通道系数个数（deg 0/1/2/3 -> 0/3/8/15）
export const SH_COEFFS = { 0: 0, 1: 3, 2: 8, 3: 15 };
const POS_BITS = [10, 12, 14, 16];
const PLAN = ['xyz', 'rot', 'scale', 'opacity', 'f_dc', 'f_rest'];
const GROUPS = ['xyz', 'rot', 'scale', 'opacity', 'f_dc', 'f_rest'];

const PLY_TYPES = {   // [DataView getter, 字节数]
  float: ['getFloat32', 4], float32: ['getFloat32', 4], double: ['getFloat64', 8], float64: ['getFloat64', 8],
  uchar: ['getUint8', 1], uint8: ['getUint8', 1], char: ['getInt8', 1], int8: ['getInt8', 1],
  short: ['getInt16', 2], int16: ['getInt16', 2], ushort: ['getUint16', 2], uint16: ['getUint16', 2],
  int: ['getInt32', 4], int32: ['getInt32', 4], uint: ['getUint32', 4], uint32: ['getUint32', 4],
};

// numpy 语义：float32 运算 + round-half-to-even（np.rint）
const f32 = Math.fround;
const rint = x => {   // 只用于非负数（code ≥ 0，因为 v ≥ lo）
  const f = Math.floor(x), d = x - f;
  return d > 0.5 ? f + 1 : d < 0.5 ? f : (f & 1 ? f + 1 : f);
};

// ---------------------------------------------------------------- ply i/o

// -> { header, props, model, n }；model[组] = { cols, data: Float32Array(n*cols) }，列序即文件里的出现序
export function parsePly(buf) {
  const d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const head = new TextDecoder('latin1').decode(d.subarray(0, Math.min(d.length, 1 << 20)));
  const end = head.indexOf('end_header');
  if (end < 0) throw new Error('不是 ply（没有 end_header）');
  const body = head.indexOf('\n', end) + 1;
  const header = head.slice(0, body);

  let n = 0, stride = 0;
  const props = [];   // { name, group, get, off }
  for (const line of header.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'element') { if (t[1] === 'vertex') n = +t[2]; }
    else if (t[0] === 'property') {
      if (t[1] === 'list') throw new Error('暂不支持带 list 属性的 ply');
      const type = PLY_TYPES[t[1]];
      if (!type) throw new Error('不认识的 ply 属性类型: ' + t[1]);
      props.push({ name: t[2], off: stride, get: type[0] });
      stride += type[1];
    }
  }
  if (!n) throw new Error('ply 里没有 vertex');
  if (d.length < body + n * stride) throw new Error('ply 数据不完整');

  const dv = new DataView(d.buffer, d.byteOffset + body, n * stride);
  const model = {};
  for (const g of GROUPS) model[g] = { cols: 0, data: new Float32Array(0) };
  const cols = Object.fromEntries(GROUPS.map(g => [g, props.filter(p => (p.group = groupOf(p.name)) === g)]));
  for (const g of GROUPS) {
    const list = cols[g], k = list.length;
    const data = new Float32Array(n * k);
    for (let j = 0; j < k; j++) for (let i = 0; i < n; i++)
      data[i * k + j] = dv[list[j].get](i * stride + list[j].off, true);
    model[g] = { cols: k, data };
  }
  return { header, props, model, n };
}

function groupOf(name) {
  if (name === 'x' || name === 'y' || name === 'z') return 'xyz';
  if (name.startsWith('rot_')) return 'rot';
  if (name.startsWith('scale_')) return 'scale';
  if (name === 'opacity') return 'opacity';
  if (name.startsWith('f_dc_')) return 'f_dc';
  if (name.startsWith('f_rest_')) return 'f_rest';
  return null;
}

// ---------------------------------------------------------------- prune

export function ladder(nTotal, nMin, levels) {
  if (levels === 1) return [Math.min(nMin, nTotal)];
  return Array.from({ length: levels },
    (_, l) => Math.round(nMin * Math.exp(Math.log(nTotal / nMin) * l / (levels - 1))));
}

// 重要性 = sigmoid(opacity) × ∏exp(scale)（体积×不透明度，无训练视图可用时的替代判据）
export function prune(model, nKeep) {
  const n = model.opacity.data.length;
  if (nKeep >= n) return model;
  const { cols: sc, data: sd } = model.scale;
  const score = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let vol = 1;
    for (let c = 0; c < sc; c++) vol *= Math.exp(sd[i * sc + c]);
    score[i] = (1 / (1 + Math.exp(-model.opacity.data[i]))) * vol;
  }
  const keep = Array.from({ length: n }, (_, i) => i).sort((a, b) => score[b] - score[a]).slice(0, nKeep);
  const out = {};
  for (const g of GROUPS) {
    const { cols, data } = model[g];
    const sub = new Float32Array(nKeep * cols);
    for (let j = 0; j < nKeep; j++) for (let c = 0; c < cols; c++)
      sub[j * cols + c] = data[keep[j] * cols + c];
    out[g] = { cols, data: sub };
  }
  return out;
}

// ---------------------------------------------------------------- quantize

// -> { spec（= .nix 头 JSON）, raw: Uint8Array（量化码拼接，未压缩）}；与 nix.py quantize 同布局
export function quantize(model, shDeg, posBits) {
  const n = model.opacity.data.length;
  if (model.rot.cols !== 4) throw new Error('rot 需要 rot_0..rot_3 四个分量');
  for (const g of ['xyz', 'scale', 'f_dc'])
    if (model[g].cols !== 3) throw new Error(`${g} 需要 3 个分量，实际 ${model[g].cols}`);
  const nKeep = SH_COEFFS[shDeg] * 3;
  const spec = { n, sh_deg: shDeg, groups: [] };
  const chunks = [];
  let offset = 0;

  for (const name of PLAN) {
    let bits = name === 'xyz' ? posBits : 8;
    let { cols, data } = model[name];
    if (name === 'rot') {   // 存 (x,y,z)，w 由单位模长在解码端重算（见 nix.js decodeNix）
      const out = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        let ss = 0;
        for (let c = 0; c < 4; c++) ss = f32(ss + f32(data[i * 4 + c] * data[i * 4 + c]));
        const L = f32(Math.sqrt(ss)) || 1, sign = data[i * 4] < 0 ? -1 : 1;
        for (let c = 1; c < 4; c++) out[i * 3 + c - 1] = f32(data[i * 4 + c] / L) * sign;
      }
      data = out; cols = 3;
    } else if (name === 'f_rest') {   // 高于本层 SH 阶的系数直接丢（补零到 nKeep 列）
      const keep = Math.min(nKeep, cols);
      if (cols !== nKeep) {
        const out = new Float32Array(n * nKeep);
        for (let i = 0; i < n; i++) for (let c = 0; c < keep; c++) out[i * nKeep + c] = data[i * cols + c];
        data = out;
      }
      cols = nKeep;
    }
    if (cols === 0) continue;

    const wide = bits > 8;
    const bytes = new Uint8Array(n * cols * (wide ? 2 : 1));
    const dv = new DataView(bytes.buffer);
    const min = [], step = [];
    for (let c = 0; c < cols; c++) {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) { const v = data[i * cols + c]; if (v < lo) lo = v; if (v > hi) hi = v; }
      const st = hi > lo ? f32(f32(hi - lo) / (2 ** bits - 1)) : 1;
      min.push(lo); step.push(st);
      for (let i = 0; i < n; i++) {
        const code = rint(f32(f32(data[i * cols + c] - lo) / st));
        wide ? dv.setUint16((i * cols + c) * 2, code, true) : dv.setUint8(i * cols + c, code);
      }
    }
    spec.groups.push({
      name, bits, dtype: wide ? 'u2' : 'u1', min, step,
      shape: name === 'opacity' ? [n] : [n, cols],   // opacity 是一维，和 nix.py 一致
      offset, nbytes: bytes.length,
    });
    chunks.push(bytes);
    offset += bytes.length;
  }

  const raw = new Uint8Array(offset);
  let at = 0;
  for (const c of chunks) { raw.set(c, at); at += c.length; }
  return { spec, raw };
}

// ---------------------------------------------------------------- container

async function deflate(raw) {
  const stream = new Response(raw).body.pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// -> { spec, blob: Uint8Array（NIF1 容器，等价于 nix.py 写出的 .nix）, rawBytes }
export async function encode(model, shDeg, posBits, codec = 'deflate-raw') {
  if (codec !== 'deflate-raw') throw new Error('浏览器只能出 deflate-raw 码流');
  const { spec, raw } = quantize(model, shDeg, posBits);
  const payload = await deflate(raw);
  spec.raw_bytes = raw.length;
  spec.codec = codec;
  const head = new TextEncoder().encode(JSON.stringify(spec));
  const blob = new Uint8Array(8 + head.length + payload.length);
  new DataView(blob.buffer).setUint32(4, head.length, true);
  for (let i = 0; i < 4; i++) blob[i] = MAGIC.charCodeAt(i);
  blob.set(head, 8); blob.set(payload, 8 + head.length);
  return { spec, blob, rawBytes: raw.length };
}

// 整条 pack：ply 字节 -> 每级 { level, gaussians, sh_deg, quantizedBytes, bytes, rate, spec, nix }
// opts: { min=2000, levels=4, top=Infinity, codec='deflate-raw' }
export async function pack(buf, { min = 2000, levels = 4, top = Infinity, codec = 'deflate-raw' } = {}) {
  const sourceBytes = buf.byteLength;
  const { model, n } = parsePly(buf);
  const out = [];
  for (const [l, nKeep] of ladder(Math.min(top, n), min, levels).entries()) {
    const shDeg = Math.min(l, 3);
    const { spec, blob } = await encode(prune(model, nKeep), shDeg, POS_BITS[shDeg], codec);
    out.push({
      level: `G${l}`, gaussians: spec.n, sh_deg: shDeg, codec,
      quantizedBytes: spec.raw_bytes, bytes: blob.length, rate: sourceBytes / blob.length,
      name: `G${l}.nix`, spec, nix: blob,
    });
  }
  return { sourceBytes, gaussians: n, levels: out };
}
