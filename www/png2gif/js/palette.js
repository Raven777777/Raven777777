'use strict';

/* =========================================================
   调色板：中位切分量化
   ========================================================= */
function makeBox(list) {
  let rMin=255,rMax=0,gMin=255,gMax=0,bMin=255,bMax=0,count=0;
  for (let i=0;i<list.length;i++){
    const c=list[i];
    if(c.r<rMin)rMin=c.r; if(c.r>rMax)rMax=c.r;
    if(c.g<gMin)gMin=c.g; if(c.g>gMax)gMax=c.g;
    if(c.b<bMin)bMin=c.b; if(c.b>bMax)bMax=c.b;
    count += c.n;
  }
  const dr = rMax-rMin, dg = gMax-gMin, db = bMax-bMin;
  return { list, range: Math.max(dr, dg, db), count, dr, dg, db };
}

function medianCut(colors, maxColors) {
  const boxes = [makeBox(colors)];
  while (boxes.length < maxColors) {
    let bi = -1, bestScore = 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.list.length < 2) continue;
      const score = b.range * b.count;
      if (score > bestScore) { bestScore = score; bi = i; }
    }
    if (bi < 0) break;

    const box = boxes[bi];
    const dr = box.dr, dg = box.dg, db = box.db;
    const axis = (dr >= dg && dr >= db) ? 'r' : (dg >= db ? 'g' : 'b');
    // 轴上加权直方图找中位切点：O(n+256)，不必排序
    const hist = new Float64Array(256);
    for (const c of box.list) hist[c[axis] | 0] += c.n;
    let acc = 0, val = 0;
    for (; val < 256; val++) { acc += hist[val]; if (acc >= box.count / 2) break; }

    const l1 = [], l2 = [];
    for (const c of box.list) ((c[axis] | 0) <= val ? l1 : l2).push(c);
    if (!l1.length || !l2.length) {
      // 所有颜色落在同一整数格：按顺序对半分
      const half = box.list.length >> 1;
      l1.length = 0; l2.length = 0;
      for (let i = 0; i < box.list.length; i++) (i < half ? l1 : l2).push(box.list[i]);
    }
    boxes.splice(bi, 1, makeBox(l1), makeBox(l2));
  }

  return boxes.map(b => {
    let r=0,g=0,bl=0,n=0;
    for (const c of b.list) { r += c.r*c.n; g += c.g*c.n; bl += c.b*c.n; n += c.n; }
    if (n === 0) return { r:0, g:0, b:0 };
    return { r: Math.round(r/n), g: Math.round(g/n), b: Math.round(bl/n) };
  });
}

function buildPaletteFromData(imgData, maxColors) {
  const d = imgData.data;
  const buckets = new Map();
  for (let i = 0; i < d.length; i += 4) {
    if (d[i+3] < 128) continue;
    const key = ((d[i] >> 3) << 10) | ((d[i+1] >> 3) << 5) | (d[i+2] >> 3);
    let e = buckets.get(key);
    if (e === undefined) { e = [0,0,0,0]; buckets.set(key, e); }
    e[0] += d[i]; e[1] += d[i+1]; e[2] += d[i+2]; e[3]++;
  }
  const colors = [];
  for (const e of buckets.values()) {
    colors.push({ r: e[0]/e[3], g: e[1]/e[3], b: e[2]/e[3], n: e[3] });
  }
  if (colors.length === 0) return [{ r:0, g:0, b:0 }];
  if (colors.length <= maxColors) {
    return colors.map(c => ({ r: Math.round(c.r), g: Math.round(c.g), b: Math.round(c.b) }));
  }
  return medianCut(colors, maxColors);
}

/* 5-bit/通道 → 调色板索引 的查找表 */
function buildLUT(palette) {
  const lut = new Uint8Array(32768);
  const n = palette.length;
  for (let k = 0; k < 32768; k++) {
    const r = ((k >> 10) & 31) * 8 + 4;
    const g = ((k >> 5) & 31) * 8 + 4;
    const b = (k & 31) * 8 + 4;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < n; i++) {
      const p = palette[i];
      const dr = r - p.r, dg = g - p.g, db = b - p.b;
      const dd = dr*dr + dg*dg + db*db;
      if (dd < bestD) { bestD = dd; best = i; }
    }
    lut[k] = best;
  }
  return lut;
}

function quantize(imgData, lut, transparentIndex) {
  const d = imgData.data;
  const n = d.length >> 2;
  const idx = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (d[p+3] < 128) { idx[i] = transparentIndex; continue; }
    idx[i] = lut[((d[p] >> 3) << 10) | ((d[p+1] >> 3) << 5) | (d[p+2] >> 3)];
  }
  return idx;
}
