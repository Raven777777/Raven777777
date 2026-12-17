import { COLS, ROWS, CHARS, TAN_HALF_FOV } from "./config.js";

/* ================================ 3 · WGSL ================================
   两个 entry: shade(compute) 逐格求交写字形索引, draw(render) 把图集贴出来。
======================================================================== */
export const WGSL = /* wgsl */ `
struct U {
  t: f32, kx: f32, ky: f32, kz: f32,     // 时间, 各轴自转速率
  px: f32, py: f32, pz: f32, pad: f32,   // 初始姿态 (弧度)。全是标量成员, 不会有 vec3 对齐陷阱
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var cells: texture_storage_2d<r32uint, write>;

@group(1) @binding(0) var cellTex: texture_2d<u32>;
@group(1) @binding(1) var atlas: texture_2d<f32>;
@group(1) @binding(2) var samp: sampler;

const R = 1.0;              // 大圆半径
const r = 0.42;             // 小圆半径
const BOUND = R + r;        // 包围球半径
const AMBIENT = 0.12;       // 环境光下限, 量化前要减掉
const EPS = 0.003;          // 命中判据 (绝对量, 因为模型尺寸固定)
const STEPS = 128;          // 步数上限; 命中或走出包围球就 break, 用不满
const COL_HW = 2.0;         // 字符格 高:宽 = 2 (只是显示比例, 与字体无关)
const INK = vec3<f32>(0.624, 0.910, 0.769);
const GLYPHS = ${CHARS.length}u;   // 12
const BLANK = 255u;
const W: u32 = ${COLS}u;
const H: u32 = ${ROWS}u;
const TAN_FOV: f32 = ${TAN_HALF_FOV};

fn put(cell: vec2<u32>, g: u32) {
  textureStore(cells, vec2<i32>(cell), vec4<u32>(g, 0u, 0u, 0u));
}

// 甜甜圈的 SDF: 到"圆心在半径 R 的圆上、半径 r 的管"的距离
fn sdf(p: vec3<f32>) -> f32 {
  return length(vec2<f32>(length(p.xz) - R, p.y)) - r;
}

fn rotAxis(p: vec3<f32>, axis: u32, a: f32) -> vec3<f32> {
  let c = cos(a); let s = sin(a);
  if (axis == 0u) { return vec3<f32>(p.x, c * p.y - s * p.z, s * p.y + c * p.z); }
  if (axis == 1u) { return vec3<f32>(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }
  return vec3<f32>(c * p.x - s * p.y, s * p.x + c * p.y, p.z);
}

// 物体 -> 世界: 先摆姿态, 再自转
fn fwd(p: vec3<f32>) -> vec3<f32> {
  var q = rotAxis(p, 0u, u.px);
  q = rotAxis(q, 1u, u.py);
  q = rotAxis(q, 2u, u.pz);
  q = rotAxis(q, 0u, u.t * u.kx);
  q = rotAxis(q, 1u, u.t * u.ky);
  q = rotAxis(q, 2u, u.t * u.kz);
  return q;
}

// 世界 -> 物体: fwd 的逆 (顺序反转 + 角度取负)
fn inv(p: vec3<f32>) -> vec3<f32> {
  var q = rotAxis(p, 2u, -u.t * u.kz);
  q = rotAxis(q, 1u, -u.t * u.ky);
  q = rotAxis(q, 0u, -u.t * u.kx);
  q = rotAxis(q, 2u, -u.pz);
  q = rotAxis(q, 1u, -u.py);
  q = rotAxis(q, 0u, -u.px);
  return q;
}

// 解析法向: 圆环面的梯度有闭式解, 比 6 次中心差分省算力, 掠射处也不会抖。
// d = |q| - r, q = (ρ - R, p.y), ρ = |p.xz|;  ∇d ∝ (p.x(ρ-R)/ρ, p.y, p.z(ρ-R)/ρ)
fn nrm(p: vec3<f32>) -> vec3<f32> {
  let rho = length(p.xz);
  let k = (rho - R) / rho;          // ρ = 0 不在面上 (R > r), 不会除零
  return normalize(vec3<f32>(p.x * k, p.y, p.z * k));
}

@compute @workgroup_size(8, 8)
fn shade(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= W || gid.y >= H) { return; }

  // 透视相机: 像平面在 z = 1, 半高 tan(fov/2), 半宽再乘世界宽高比 W : 2H (= 1:1)。
  // 纹理第 0 行是画面顶行, 故图像 y 向下、世界 y 向上。
  let uv = (vec2<f32>(gid.xy) + 0.5) / vec2<f32>(f32(W), f32(H));
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let aspect = f32(W) / (f32(H) * COL_HW);
  let rdw = normalize(vec3<f32>(ndc.x * aspect * TAN_FOV, ndc.y * TAN_FOV, 1.0));  // 世界空间, 光照要用
  let cam = vec3<f32>(0.0, 0.0, -3.2);
  let rd = inv(rdw);                                             // 射线转进物体空间 = 旋转物体
  let ro = inv(cam);

  // 包围球 early-out: 打不到球 / 球在背后, 直接空白
  let mid = dot(ro, rd);
  let disc = mid * mid - (dot(ro, ro) - BOUND * BOUND);
  if (disc < 0.0) { put(gid.xy, BLANK); return; }
  let sq = sqrt(disc);
  let tExit = sq - mid;                                          // 出了球还没命中就没戏
  if (tExit < 0.0) { put(gid.xy, BLANK); return; }
  var t = max(-mid - sq, 0.0);

  var hit = false;
  for (var i = 0; i < STEPS; i = i + 1) {
    let d = sdf(ro + rd * t);
    if (d < EPS) { hit = true; break; }
    t = t + d;
    if (t > tExit) { break; }
  }
  if (!hit) { put(gid.xy, BLANK); return; }

  let n = fwd(nrm(ro + rd * t));                     // 法向转回世界空间, 让光固定不动
  let L = normalize(vec3<f32>(-0.45, 0.75, -0.5));   // 左上前方的平行光
  let diff = max(dot(n, L), 0.0);
  let spec = pow(max(dot(reflect(-L, n), -rdw), 0.0), 24.0);
  let lum = clamp(diff * 0.85 + AMBIENT + spec * 0.35, 0.0, 1.0);
  let q = u32((lum - AMBIENT) / (1.0 - AMBIENT) * f32(GLYPHS));  // 铺满 12 级, 最暗的 '.' 也用得上
  put(gid.xy, min(q, GLYPHS - 1u));
}

struct VOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };

// 一个盖住裁剪空间的三角形, 不需要顶点缓冲
@vertex
fn quad(@builtin(vertex_index) vi: u32) -> VOut {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -3.0), vec2<f32>(-1.0, 1.0), vec2<f32>(3.0, 1.0));
  let xy = p[vi];
  var o: VOut;
  o.pos = vec4<f32>(xy, 0.0, 1.0);
  o.uv = vec2<f32>(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);   // (0,0) 在左上
  return o;
}

@fragment
fn draw(i: VOut) -> @location(0) vec4<f32> {
  let grid = i.uv * vec2<f32>(f32(W), f32(H));            // 以格为单位
  let cell = clamp(vec2<i32>(floor(grid)), vec2<i32>(0), vec2<i32>(i32(W) - 1, i32(H) - 1));
  let g = textureLoad(cellTex, cell, 0).x;
  if (g >= GLYPHS) { return vec4<f32>(0.0); }             // 空白格
  let local = grid - vec2<f32>(cell);                     // 格内 [0,1)
  let a = textureSampleLevel(atlas, samp, vec2<f32>((f32(g) + local.x) / f32(GLYPHS), local.y), 0.0).a;
  return vec4<f32>(INK * a, a);                           // 预乘 alpha
}
`;