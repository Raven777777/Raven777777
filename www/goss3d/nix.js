// nix.js — 单文件零依赖 WebGPU 3DGS 查看器（读 NiFi .nix 容器）
//
// 用法：
//   <script type="module" src="nix.js"></script>
//   <nix-gs src="/bllm_G0.nix" alt="Nix 4D Goss" style="width:555px"></nix-gs>
//
// 属性：
//   src      码流地址（.nix，需同源或带 CORS 头）
//   alt      兜底文案（不支持 WebGPU / 加载失败时显示）
//   spin     自转角速度 °/s（默认 5；0 = 停；负值反向）
//   drag="0" 禁用拖动转视角（默认开，触摸/鼠标）
//   zoom="0" 禁用滚轮缩放（默认开；禁用后滚轮交给页面滚动）
//   flip="0" 关掉绕 X 轴的 180° 翻转（默认开，源数据为 3DGS/COLMAP 朝向）
//   dpr      渲染分辨率上限（默认 2；填充率是瓶颈，1 省 4× 着色）
//   scale    模型大小倍数（默认 1，>1 更大）；zoom="0" 时唯一的尺寸旋钮，改数值实时生效
// 尺寸与背景走普通 CSS：<nix-gs> 默认 320px 宽、1:1、背景透明（页面背景透出），
//   style="width:555px"、"width:100%;height:300px"、"background:#111" 都生效。
//   取景按宽高里较小的那个维度算，所以盒子多窄/多高都不会把模型切掉 —— style 只管排版。
// 事件：nix-load（detail: {n,bytes,spec,label,src}）| nix-error（detail: {error}）
// 可读属性：el.N / el.fps / el.cam（相机，可程序化改 yaw/pitch/dist）；方法 el.load(url|File)
//
// 元素名必须含连字符（自定义元素的硬性要求），所以是 <nix-gs>。
//
// 解码核心 parseNix/decodeNix 无 DOM/GPU 依赖，可在 node 里 import 直接用。

const SH_C0 = 0.28209479177387814;

// .nix = "NIF1" | u32 headerLen | JSON spec | payload(熵编码见 spec.codec)
export async function parseNix(buf) {
  const d = new Uint8Array(buf);
  if (String.fromCharCode(d[0], d[1], d[2], d[3]) !== 'NIF1') throw new Error('不是 .nix 文件');
  const hlen = new DataView(d.buffer, d.byteOffset).getUint32(4, true);
  const spec = JSON.parse(new TextDecoder().decode(d.subarray(8, 8 + hlen)));
  if (spec.codec !== 'deflate-raw') throw new Error('熵编码 ' + spec.codec + ' 浏览器无法解码');
  const stream = new Response(d.subarray(8 + hlen)).body
    .pipeThrough(new DecompressionStream('deflate-raw'));   // 原生，零依赖
  return { spec, raw: new Uint8Array(await new Response(stream).arrayBuffer()) };
}

// 逐列反量化：code * step + min（step/min 按属性列给出）
function dequant(g, raw, dv) {
  const cols = g.shape[1] ?? 1, cnt = g.shape[0] * cols, v = new Float32Array(cnt);
  const wide = g.dtype === 'u2';
  for (let i = 0; i < cnt; i++) {
    const code = wide ? dv.getUint16(g.offset + 2 * i, true) : raw[g.offset + i];
    const c = i % cols;
    v[i] = code * g.step[c] + g.min[c];
  }
  return v;
}

// 输出布局 [pos.xyz,-] [rgb,a] [scale.xyz,-] [qx,qy,qz,qw]（着色器期望 xyzw）
export function decodeNix(spec, raw, flip = true) {
  const n = spec.n, out = new Float32Array(n * 16);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const g = {};
  for (const grp of spec.groups) g[grp.name] = dequant(grp, raw, dv);
  for (let i = 0; i < n; i++) {
    const o = i * 16, j = i * 3;
    out[o] = g.xyz[j];                                   // flip：y=-y, z=-z（3DGS/COLMAP 上下颠倒）
    out[o + 1] = flip ? -g.xyz[j + 1] : g.xyz[j + 1];
    out[o + 2] = flip ? -g.xyz[j + 2] : g.xyz[j + 2];
    for (let c = 0; c < 3; c++)
      out[o + 4 + c] = Math.min(1, Math.max(0, 0.5 + g.f_dc[j + c] * SH_C0));  // SH DC → 线性色
    out[o + 7] = 1 / (1 + Math.exp(-g.opacity[i]));       // nix 存 logit
    out[o + 8] = Math.exp(g.scale[j]);
    out[o + 9] = Math.exp(g.scale[j + 1]);
    out[o + 10] = Math.exp(g.scale[j + 2]);
    // nix 只存 rot 的 (x,y,z)（w 编码时丢弃，由单位模长重算）；flip 时 q' = rotX(π)·q = (-x,w,-z,y)
    const x = g.rot[j], y = g.rot[j + 1], z = g.rot[j + 2];
    const w = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
    const q = flip ? [w, -z, y, -x] : [x, y, z, w];
    const L = Math.hypot(q[0], q[1], q[2], q[3]) || 1;   // 8bit 码模长有 ~0.5% 偏差，归一化
    out[o + 12] = q[0] / L; out[o + 13] = q[1] / L;
    out[o + 14] = q[2] / L; out[o + 15] = q[3] / L;
  }
  return out;
}

// ---------- GPU：device / pipeline / shader 全页共享，每个 <nix-gs> 只占自己的 buffer ----------
const SHADER = /* wgsl */`
struct Splat { pos: vec4f, col: vec4f, scl: vec4f, rot: vec4f }
struct Uni {
  viewProj: mat4x4f,
  view: mat4x4f,
  camPos: vec4f,
  frame: vec4f, // w, h, focal, near
};
@group(0) @binding(0) var<uniform> uni: Uni;
@group(0) @binding(1) var<storage, read> splats: array<Splat>;
@group(0) @binding(2) var<storage, read> order: array<u32>;

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) quad: vec2f,
  @location(1) col: vec4f,
};

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var corners = array<vec2f,6>(vec2f(-1.,-1.), vec2f(1.,-1.), vec2f(-1.,1.),
                               vec2f(1.,-1.), vec2f(1.,1.), vec2f(-1.,1.));
  var o: VOut;
  let s = splats[order[ii]];
  // 四边形只画到 α ≥ 1/255 的椭圆为止（qmax=1 即原来的 3σ）；低不透明度的巨大 splat 是填充率大头
  let qmax = min(1.0, sqrt(max(log(s.col.a * 255.0), 0.0) / 4.5));
  let corner = corners[vi] * qmax;
  o.quad = corner;

  // Σ3D = R S Sᵀ Rᵀ（rot 为 xyzw）
  let r = s.rot;
  let c0 = vec3f(1.-2.*(r.y*r.y+r.z*r.z), 2.*(r.x*r.y+r.w*r.z), 2.*(r.x*r.z-r.w*r.y)) * s.scl.x;
  let c1 = vec3f(2.*(r.x*r.y-r.w*r.z), 1.-2.*(r.x*r.x+r.z*r.z), 2.*(r.y*r.z+r.w*r.x)) * s.scl.y;
  let c2 = vec3f(2.*(r.x*r.z+r.w*r.y), 2.*(r.y*r.z-r.w*r.x), 1.-2.*(r.x*r.x+r.y*r.y)) * s.scl.z;
  let M = mat3x3f(c0, c1, c2);
  let Wv = mat3x3f(uni.view[0].xyz, uni.view[1].xyz, uni.view[2].xyz);
  let A = Wv * M;
  let Sig = A * transpose(A);

  let t = (uni.view * vec4f(s.pos.xyz, 1.0)).xyz;
  let f = uni.frame.z;
  let J0 = vec3f(-f / t.z, 0.0, f * t.x / (t.z * t.z));
  let J1 = vec3f(0.0, -f / t.z, f * t.y / (t.z * t.z));
  let g0 = Sig * J0;
  let g1 = Sig * J1;
  let a = dot(J0, g0);
  let b = dot(J0, g1);
  let c = dot(J1, g1);
  let mid = 0.5 * (a + c);
  let disc = sqrt(max(mid * mid - (a * c - b * b), 0.1));
  // 半径封顶（同 PlayCanvas capScale）：超大 splat 限制在半屏内，避免长条尖刺
  let cap = 0.5 * min(uni.frame.x, uni.frame.y);
  let r1 = min(3.0 * sqrt(max(mid + disc, 0.0)), cap);
  let r2 = min(3.0 * sqrt(max(mid - disc, 0.0)), cap);

  var dir1 = vec2f(1.0, 0.0);
  if (abs(b) > 1e-9) { dir1 = normalize(vec2f(b, mid + disc - a)); }
  else if (c > a) { dir1 = vec2f(0.0, 1.0); }
  let dir2 = vec2f(-dir1.y, dir1.x);
  let px = corner.x * r1 * dir1 + corner.y * r2 * dir2;

  let ndc = uni.viewProj * vec4f(s.pos.xyz, 1.0);
  if (ndc.w < uni.frame.w || s.col.a < 1.0 / 255.0 || r1 * qmax < 0.2) {
    o.clip = vec4f(0.0, 0.0, 2.0, 1.0);
    return o;
  }
  let off = px * vec2f(2.0 / uni.frame.x, 2.0 / uni.frame.y);
  o.clip = vec4f(ndc.xy / ndc.w + off, ndc.z / ndc.w, 1.0);
  o.col = s.col;
  return o;
}

@fragment
fn fs(o: VOut) -> @location(0) vec4f {
  let alpha = o.col.a * exp(-4.5 * dot(o.quad, o.quad)); // quad ∈ [-qmax,qmax] ↔ ±3σ
  if (alpha < 1.0 / 255.0) { discard; }                  // 低于 8bit 可分辨下限，不必混合
  return vec4f(clamp(o.col.rgb, vec3f(0.0), vec3f(1.0)) * alpha, alpha); // 预乘 alpha
}
`;

let deviceP = null, pipeline = null, canvasFormat = null;

function getDevice() {
  return deviceP ??= (async () => {
    if (!navigator.gpu) throw new Error('浏览器不支持 WebGPU（需要 Chrome/Edge 113+ 且为 https）');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('找不到可用的 GPU 适配器');
    return adapter.requestDevice();   // ponytail: 全页共享一个 device，不做 device-lost 恢复（刷新即可）
  })();
}
async function getPipeline() {
  const device = await getDevice();
  if (!pipeline) {
    canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    const module = device.createShaderModule({ code: SHADER });   // vs/fs 同一个 module，编译一次
    pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: {
        module, entryPoint: 'fs',
        targets: [{
          format: canvasFormat,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    });
  }
  return pipeline;
}

// ---------- 相机 / 矩阵 ----------
const FOV = 77 * Math.PI / 180;
function perspective(out, fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  out.fill(0);
  // WebGPU depth range: 0..1
  out[0] = f / aspect;
  out[5] = f;
  out[10] = far / (near - far);
  out[11] = -1;
  out[14] = near * far / (near - far);
}
function lookAt(out, eye, ct, up) {
  const z = norm(sub(eye, ct)), x = norm(cross(up, z)), y = cross(z, x);
  out.set([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0,
           -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
}
function mul(out, a, b) {
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
    out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const off = v => /^(0|false|off|no|none)$/i.test(v ?? '');

// ---------- 全页一个渲染循环，只喂在屏的实例 ----------
const live = new Set();
let rafId = 0, wasHidden = false;
function tick(now) {
  const hidden = typeof document !== 'undefined' && document.hidden;
  if (!hidden) {
    if (wasHidden) { wasHidden = false; for (const v of live) v._force = true; }   // 回前台可能丢帧，强制重画
    for (const v of live) v._render(now);
  } else wasHidden = true;
  rafId = live.size ? requestAnimationFrame(tick) : 0;   // 没有实例就自然停掉（不从别处 cancel，避免取消错帧）
}

// node 里 import 本模块只为拿解码核心，此时没有 HTMLElement
const Base = globalThis.HTMLElement ?? class {};

export default class NixGS extends Base {
  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host{display:inline-block;position:relative;width:320px;aspect-ratio:1;overflow:hidden;
            touch-action:none;user-select:none;-webkit-user-select:none;cursor:grab;contain:content}
      :host([data-nodrag]){cursor:default;touch-action:auto}
      :host:active{cursor:grabbing}
      canvas{display:block;width:100%;height:100%}
      #fb{position:absolute;inset:0;display:none;place-items:center;padding:6px;box-sizing:border-box;
          color:#889;font:12px/1.4 ui-monospace,monospace;text-align:center;white-space:pre-wrap;overflow:hidden}
      :host([data-failed]) #fb{display:grid}
    </style><canvas part="canvas"></canvas><div id="fb" part="fallback"></div>`;
    this.canvas = root.querySelector('canvas');
    this.fb = root.querySelector('#fb');
    this.cam = { yaw: Math.PI + 2.4, pitch: 0.35, dist: 2.5, target: [0, 0, 0], minDist: 0.05, maxDist: 50 };
    this.N = 0; this.fps = 0; this.ready = false; this.visible = true;
    this.splatData = null; this.label = ''; this.radius = 1;
    this._drag = null; this._lastT = 0; this._seq = 0; this._force = true; this._up = false;

    const el = this.canvas;
    el.addEventListener('pointerdown', e => {
      if (off(this.getAttribute('drag'))) return;
      this._drag = { x: e.clientX, y: e.clientY };
      el.setPointerCapture?.(e.pointerId);
    });
    el.addEventListener('pointermove', e => {
      if (!this._drag) return;
      this.cam.yaw += (e.clientX - this._drag.x) * 0.006;
      this.cam.pitch = Math.min(1.5, Math.max(-1.5, this.cam.pitch + (e.clientY - this._drag.y) * 0.006));
      this._drag = { x: e.clientX, y: e.clientY };
    });
    for (const t of ['pointerup', 'pointercancel']) el.addEventListener(t, () => this._drag = null);
    el.addEventListener('wheel', e => {
      if (off(this.getAttribute('zoom'))) return;   // 不拦滚轮 → 页面正常滚动
      e.preventDefault();
      this.cam.dist = Math.min(this.cam.maxDist, Math.max(this.cam.minDist, this.cam.dist * Math.exp(e.deltaY * 0.001)));
    }, { passive: false });
  }

  static get observedAttributes() { return ['src', 'drag', 'flip', 'scale']; }

  connectedCallback() {
    this._up = true;   // 标记：升级期间 attributeChangedCallback 先跑，不能在它里面 load
    this.toggleAttribute('data-nodrag', off(this.getAttribute('drag')));
    const alt = this.getAttribute('alt');      // <img alt> 那套：读屏软件认这个，不只是报错文案
    if (alt) { this.setAttribute('role', 'img'); this.setAttribute('aria-label', alt); }
    if (typeof ResizeObserver === 'function') (this._ro ??= new ResizeObserver(() => this._resize())).observe(this);
    if (typeof IntersectionObserver === 'function') {
      this._io ??= new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this._lastT = 0; this._force = true; },
                                           { rootMargin: '64px' });
      this._io.observe(this);
    }
    live.add(this);
    if (!rafId) rafId = requestAnimationFrame(tick);
    const src = this._src ?? this.getAttribute('src');
    if (this.splatData) this._upload(this.splatData).catch(e => this._fail(e));   // 重新插回 DOM：复用已解好的数据，不重新下载
    else if (src) this.load(src);
    else this._fail(new Error('缺少 src 属性'));
  }
  disconnectedCallback() {
    live.delete(this);   // 循环下一帧自己停，不用 cancelAnimationFrame
    this._ro?.disconnect(); this._io?.disconnect();
    this._free();
  }
  attributeChangedCallback(name, oldV, newV) {
    if (oldV === newV) return;
    if (name === 'src') { if (this.isConnected && this._up) this.load(newV); }   // 升级时 _up 还是 false，交给下面的 connectedCallback 加载一次
    else if (name === 'flip') { if (this.splatData) this.load(this._src ?? this.getAttribute('src')); }
    else if (name === 'drag') this.toggleAttribute('data-nodrag', off(newV));
    else if (name === 'scale' && this._fit) {   // 实时改大小：只动相机距离，不重建 buffer
      const s = this._scale();
      this.cam.dist = this.cam.dist * this._distScale / s;
      this._distScale = s;
    }
  }

  _free() {   // device 是共享的，自己不释放就没人释放
    this.ready = false;
    for (const b of [this.splatBuf, this.orderBuf, this.uniBuf]) b?.destroy();
    this.splatBuf = this.orderBuf = this.uniBuf = this.bind = null;
  }
  _fail(e) {
    this.ready = false;
    this.setAttribute('data-failed', '');
    const alt = this.getAttribute('alt');
    this.fb.textContent = (alt ? alt + '\n' : '') + e.message;
    this.dispatchEvent(new CustomEvent('nix-error', { detail: { error: e }, bubbles: true, composed: true }));
  }

  // 加载 .nix：url 或 File/Blob
  async load(src) {
    const seq = ++this._seq;   // 连续改 src 时丢弃过期结果
    this._src = src;
    try {
      const name = typeof src === 'string' ? src : src.name;
      const buf = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : await src.arrayBuffer();
      const { spec, raw } = await parseNix(buf);
      const data = decodeNix(spec, raw, !off(this.getAttribute('flip')));
      if (seq !== this._seq) return;
      this.splatData = data;
      this.removeAttribute('data-failed');
      const kb = buf.byteLength / 1024;
      this.label = `${name}  N=${data.length / 16}  SH${spec.sh_deg}  ` +
                   (kb < 1000 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(2)} MB`);
      await this._upload(data, seq);
      if (seq !== this._seq) return;
      this.dispatchEvent(new CustomEvent('nix-load', { bubbles: true, composed: true,
        detail: { n: this.N, bytes: buf.byteLength, spec, label: this.label, src } }));
    } catch (e) {
      if (seq === this._seq) this._fail(e);
    }
  }

  async _upload(data, seq = this._seq) {
    const device = await getDevice();
    const pipe = await getPipeline();
    if (seq !== this._seq) return;   // 期间又换了模型：不白建 buffer
    const n = data.length / 16;
    if (!n) throw new Error('.nix 里没有高斯');
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const splatBuf = device.createBuffer({ size: data.byteLength, usage });
    device.queue.writeBuffer(splatBuf, 0, data);
    const orderBuf = device.createBuffer({ size: n * 4, usage });
    const uniBuf = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const bind = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniBuf } },
        { binding: 1, resource: { buffer: splatBuf } },
        { binding: 2, resource: { buffer: orderBuf } },
      ],
    });
    this._free();
    this._dev = device;
    this.ctx ??= this.canvas.getContext('webgpu');
    this.ctx.configure({ device, format: canvasFormat, alphaMode: 'premultiplied' });   // 透明底，页面背景透出
    Object.assign(this, {
      splatBuf, orderBuf, uniBuf, bind, N: n, ready: true, _force: true,
      orderArr: new Uint32Array(n), depths: new Float32Array(n), dkey: new Uint16Array(n),
      hist: new Uint32Array(65536), uni: new Float32Array(40),
      view: new Float32Array(16), proj: new Float32Array(16), vp: new Float32Array(16),
      frames: 0, t0: performance.now(),
    });
    // 相机按模型包围盒自适应（不同压缩层级的尺度差别很大）
    const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
    for (let i = 0; i < data.length; i += 16)
      for (let c = 0; c < 3; c++) { mn[c] = Math.min(mn[c], data[i + c]); mx[c] = Math.max(mx[c], data[i + c]); }
    this.cam.target = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
    this.radius = Math.max(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) / 2 || 1;
    this._distScale = this._scale();
    this._refit();
    this.cam.dist = this._fit / this._distScale;                 // scale>1 → 拉近 → 看起来更大
    this.cam.minDist = Math.min(0.02 * this.radius, this.cam.dist); this.cam.maxDist = 20 * this.radius;
    this._resize();
  }

  // 取景距离：包围球在宽、高两个方向都得装得下（按较小维度算），所以盒子多窄都不会切掉模型，
  // style 只管排版。相机 FOV 是竖直的，窄盒子就得多退一点，否则两侧被裁。
  _refit() {
    const aspect = (this.canvas.width || 1) / (this.canvas.height || 1);
    const f = this.radius / (Math.tan(FOV / 2) * Math.min(1, aspect) * (2 / 3));   // 模型约占画布 2/3
    if (f !== this._fit) {          // 容器比例变了：按比例换距离，保留用户/scale 已经调出来的那份缩放
      this.cam.dist *= f / (this._fit || f);
      this._fit = f;
    }
  }

  _spin() {   // °/s，缺省自转 5
    const v = this.getAttribute('spin');
    return v == null || v === '' ? 5 : +v || 0;
  }
  _scale() {
    const v = parseFloat(this.getAttribute('scale'));
    return Number.isFinite(v) && v > 0 ? v : 1;
  }

  _resize() {
    const dpr = Math.min(devicePixelRatio || 1, Math.max(0.25, Math.min(3, +this.getAttribute('dpr') || 2)));
    const w = Math.max(1, Math.round((this.clientWidth || 1) * dpr));
    const h = Math.max(1, Math.round((this.clientHeight || 1) * dpr));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }

  // 深度计数排序（远→近）：16bit 直方图 + 前缀和，O(N)，比 orderArr.sort(比较器) 快 ~10×
  _sort(fwd) {
    const { splatData, N, depths, dkey, hist, orderArr } = this;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < N; i++) {
      const z = splatData[i * 16] * fwd[0] + splatData[i * 16 + 1] * fwd[1] + splatData[i * 16 + 2] * fwd[2];
      depths[i] = z; if (z < lo) lo = z; if (z > hi) hi = z;
    }
    const s = 65535 / ((hi - lo) || 1);
    hist.fill(0);
    for (let i = 0; i < N; i++) { const k = Math.min(65535, (depths[i] - lo) * s | 0); dkey[i] = k; hist[k]++; }
    let acc = 0;                                            // 前缀和：key 越大 → 越远 → 先画
    for (let k = 65535; k >= 0; k--) { const c = hist[k]; hist[k] = acc; acc += c; }
    for (let i = 0; i < N; i++) orderArr[hist[dkey[i]]++] = i;
  }

  _render(now) {
    if (!this.ready || !this.visible) return;
    if (!this._ro) this._resize();
    const { canvas, cam, uni, view, proj, vp } = this;
    if (!canvas.width || !canvas.height) return;
    this._refit();   // 容器比例变了（比如 width 和 height 不成比例）就重新取景
    const dt = this._lastT ? Math.min(0.1, (now - this._lastT) / 1000) : 0;
    this._lastT = now;
    if (!this._drag) cam.yaw += this._spin() * Math.PI / 180 * dt;   // 拖动查看时暂停自转
    // 自转已上账后再判断：相机和画布尺寸都没变就不重画 —— 静态模型（spin=0）不烧 GPU，嵌入页面的常态
    if (!this._force && cam.yaw === this._yaw && cam.pitch === this._pitch && cam.dist === this._dist &&
        canvas.width === this._w && canvas.height === this._h) return;
    this._force = false;
    this._yaw = cam.yaw; this._pitch = cam.pitch; this._dist = cam.dist;
    this._w = canvas.width; this._h = canvas.height;

    const cp = Math.cos(cam.pitch);
    const eye = [
      cam.target[0] + cam.dist * cp * Math.sin(cam.yaw),
      cam.target[1] + cam.dist * Math.sin(cam.pitch),
      cam.target[2] + cam.dist * cp * Math.cos(cam.yaw),
    ];
    lookAt(view, eye, cam.target, [0, 1, 0]);
    const near = cam.dist / 1000;                            // 随缩放走，避免拉近后被近平面裁掉
    perspective(proj, FOV, canvas.width / canvas.height, near, cam.dist + 10 * this.radius);
    mul(vp, proj, view);

    this._sort(norm(sub(cam.target, eye)));
    const device = this._dev;
    device.queue.writeBuffer(this.orderBuf, 0, this.orderArr);

    const focal = 0.5 * canvas.height / Math.tan(FOV / 2);
    uni.set(vp, 0); uni.set(view, 16);
    uni.set([eye[0], eye[1], eye[2], 0], 32);
    uni.set([canvas.width, canvas.height, focal, near], 36);
    device.queue.writeBuffer(this.uniBuf, 0, uni);

    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: this.ctx.getCurrentTexture().createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },             // 透明底
        loadOp: 'clear', storeOp: 'store',
      }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.bind);
    pass.draw(6, this.N);
    pass.end();
    device.queue.submit([enc.finish()]);

    this.frames++;
    if (now - this.t0 > 500) {
      this.fps = Math.round(this.frames * 1000 / (now - this.t0));
      this.frames = 0; this.t0 = now;
    }
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('nix-gs')) customElements.define('nix-gs', NixGS);
