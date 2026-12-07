'use strict';

/* 周期性 3D 值噪声
   · 空间 x / y：普通整数网格
   · 时间 z：网格索引对 T 取模（T 为整数）
   => 只要输入的 z 是 0..T 的线性映射，噪声在时间上就严格
      以 T 为周期，从而保证动画首尾完全一致。 */

const TIME_CELLS = 8;   // 时间维度的格子数（整数！）

function hash3i(x, y, z, T) {
  z = ((z % T) + T) % T;                     // ← 时间维环绕
  let n = Math.imul(x | 0, 0x27d4eb2d)
        ^ Math.imul(y | 0, 0x165667b1)
        ^ Math.imul(z | 0, 0x9e3779b1);
  n = Math.imul(n ^ (n >>> 15), 0x85ebca6b);
  n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
  n ^= n >>> 16;
  return (n >>> 0) / 4294967296;
}

function noise3(x, y, z, T) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const w = zf * zf * (3 - 2 * zf);

  const c000 = hash3i(xi,   yi,   zi,   T);
  const c100 = hash3i(xi+1, yi,   zi,   T);
  const c010 = hash3i(xi,   yi+1, zi,   T);
  const c110 = hash3i(xi+1, yi+1, zi,   T);
  const c001 = hash3i(xi,   yi,   zi+1, T);
  const c101 = hash3i(xi+1, yi,   zi+1, T);
  const c011 = hash3i(xi,   yi+1, zi+1, T);
  const c111 = hash3i(xi+1, yi+1, zi+1, T);

  const a0 = c000 + (c100 - c000) * u;
  const a1 = c010 + (c110 - c010) * u;
  const a2 = c001 + (c101 - c001) * u;
  const a3 = c011 + (c111 - c011) * u;
  const b0 = a0 + (a1 - a0) * v;
  const b1 = a2 + (a3 - a2) * v;
  return b0 + (b1 - b0) * w;
}

/* 分形叠加：每个八度只缩放空间频率，时间保持同一周期 */
function fbm(x, y, z, oct) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let i = 0; i < oct; i++) {
    sum += amp * noise3(x * f, y * f, z + i * 2.3, TIME_CELLS);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}
