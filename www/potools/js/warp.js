'use strict';


/* =========================================================
   位移场（低分辨率网格 + 双线性放大，速度快）
   ========================================================= */
const FIELD_STEP = 4;

function buildField(W, H, t, cfg, seed) {
  const gw = Math.ceil(W / FIELD_STEP) + 2;
  const gh = Math.ceil(H / FIELD_STEP) + 2;
  const fx = new Float32Array(gw * gh);
  const fy = new Float32Array(gw * gh);

  const unit = Math.max(W, H) / cfg.freq;   // 每个噪声格子对应的像素数（各向同性）
  const tz = t * TIME_CELLS;                // t∈[0,1) → z∈[0,T)，首尾闭合
  const oct = cfg.oct, amp = cfg.amp;
  const sx = seed.x, sy = seed.y;           // 每张图的种子：空间偏移，时间周期不受影响

  for (let gy = 0; gy < gh; gy++) {
    const py = gy * FIELD_STEP;
    const ny = py / unit + sy;
    for (let gx = 0; gx < gw; gx++) {
      const nx = (gx * FIELD_STEP) / unit + sx;
      const i = gy * gw + gx;
      fx[i] = (fbm(nx + 13.1, ny + 5.7, tz, oct) - 0.5) * 2 * amp;
      fy[i] = (fbm(nx - 21.7, ny + 33.1, tz + 4.0, oct) - 0.5) * 2 * amp;
    }
  }
  return { fx, fy, gw };
}

/* 位移场取决于配置、帧号和种子，同一张图（同一个种子）内缓存复用；
   批量导出时每张图各建一份，上限 1024²、60 帧时约 32 MB。 */
let fieldKey = '', fieldCache = [];
function fieldFor(frameIdx, cfg, seed) {
  const key = cfg.W + 'x' + cfg.H + '|' + cfg.amp + '|' + cfg.freq + '|' + cfg.oct + '|' +
              cfg.frames + '|' + seed.x + ',' + seed.y;
  if (key !== fieldKey) { fieldKey = key; fieldCache = []; }
  return fieldCache[frameIdx] ||
         (fieldCache[frameIdx] = buildField(cfg.W, cfg.H, frameIdx / cfg.frames, cfg, seed));
}

/* =========================================================
   渲染一帧（反向映射 + 双线性采样，预乘 Alpha）
   返回 ImageData，由调用方量化 / 绘制
   ========================================================= */
function renderFrameTo(frameIdx, cfg, srcBuf, seed) {
  const W = cfg.W, H = cfg.H;
  const { fx, fy, gw } = fieldFor(frameIdx, cfg, seed);

  const out = new ImageData(W, H);
  const od = out.data;
  const sd = srcBuf.data;
  const BW = W + 2;                          // 源缓冲区每行像素数
  const inv = 1 / FIELD_STEP;

  for (let y = 0; y < H; y++) {
    const gyF = y * inv;
    const iy = Math.floor(gyF), ty = gyF - iy;
    const row0 = iy * gw, row1 = row0 + gw;
    const oyBase = y * W * 4;

    for (let x = 0; x < W; x++) {
      const gxF = x * inv;
      const ix = Math.floor(gxF), tx = gxF - ix;

      const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty,       w11 = tx * ty;
      const i00 = row0 + ix, i10 = i00 + 1, i01 = row1 + ix, i11 = i01 + 1;

      const dx = fx[i00]*w00 + fx[i10]*w10 + fx[i01]*w01 + fx[i11]*w11;
      const dy = fy[i00]*w00 + fy[i10]*w10 + fy[i01]*w01 + fy[i11]*w11;

      // 反向映射：采样源图 (x-dx, y-dy)
      let ax = x - dx, ay = y - dy;
      if (ax < -1) ax = -1; else if (ax > W - 0.001) ax = W - 0.001;
      if (ay < -1) ay = -1; else if (ay > H - 0.001) ay = H - 0.001;

      const x0 = Math.floor(ax), y0 = Math.floor(ay);
      const fxA = ax - x0, fyA = ay - y0;

      const bx = x0 + 1, by = y0 + 1;        // 缓冲区坐标（四周留 1px 透明边）
      const p00 = (by * BW + bx) * 4;
      const p10 = p00 + 4;
      const p01 = p00 + BW * 4;
      const p11 = p01 + 4;

      // 源图按位移后坐标的小数部分做双线性采样（w00..w11 只用于位移场）
      const u0 = 1 - fxA, v0 = 1 - fyA;
      const b00 = u0 * v0, b10 = fxA * v0, b01 = u0 * fyA, b11 = fxA * fyA;

      const a00 = sd[p00+3], a10 = sd[p10+3], a01 = sd[p01+3], a11 = sd[p11+3];
      const aw00 = a00*b00, aw10 = a10*b10, aw01 = a01*b01, aw11 = a11*b11;
      const aSum = aw00 + aw10 + aw01 + aw11;

      const oi = oyBase + x * 4;
      if (aSum < 1) {
        od[oi] = od[oi+1] = od[oi+2] = od[oi+3] = 0;
      } else {
        const k = 1 / aSum;
        od[oi]   = (sd[p00]  *aw00 + sd[p10]  *aw10 + sd[p01]  *aw01 + sd[p11]  *aw11) * k;
        od[oi+1] = (sd[p00+1]*aw00 + sd[p10+1]*aw10 + sd[p01+1]*aw01 + sd[p11+1]*aw11) * k;
        od[oi+2] = (sd[p00+2]*aw00 + sd[p10+2]*aw10 + sd[p01+2]*aw01 + sd[p11+2]*aw11) * k;
        od[oi+3] = aSum;
      }
    }
  }
  return out;
}
