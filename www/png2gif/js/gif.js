'use strict';

/* =========================================================
   GIF LZW 编码
   ========================================================= */
function lzwEncode(pixels, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let dict = new Map();

  const out = [];
  let bitBuf = 0, bitCnt = 0;

  function emit(code) {
    bitBuf |= code << bitCnt;
    bitCnt += codeSize;
    while (bitCnt >= 8) {
      out.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCnt -= 8;
    }
    // 码宽增长（与 Poskanzer 实现一致）
    if (nextCode > (1 << codeSize) - 1 && codeSize < 12) codeSize++;
  }

  emit(clearCode);
  let prefix = pixels[0];

  for (let i = 1; i < pixels.length; i++) {
    const k = pixels[i];
    const key = prefix * 4096 + k;
    const found = dict.get(key);
    if (found !== undefined) { prefix = found; continue; }

    emit(prefix);
    if (nextCode < 4096) {
      dict.set(key, nextCode++);
    } else {
      emit(clearCode);
      dict = new Map();
      nextCode = eoiCode + 1;
      codeSize = minCodeSize + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoiCode);
  if (bitCnt > 0) out.push(bitBuf & 0xff);

  return new Uint8Array(out);
}

/* =========================================================
   GIF 写入器
   ========================================================= */
class GifWriter {
  constructor(w, h, palette, transparentIndex, delayCs, loopCount) {
    this.w = w; this.h = h;
    this.palette = palette;
    this.transparentIndex = transparentIndex;
    this.delay = delayCs;
    this.loopCount = loopCount || 0;
    this.frames = [];
    this.header = this._buildHeader();
  }

  _buildHeader() {
    const out = [];
    const str = s => { for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); };

    str('GIF89a');
    out.push(this.w & 255, (this.w >> 8) & 255);
    out.push(this.h & 255, (this.h >> 8) & 255);
    out.push(0xF7);          // 全局色表 + 8bit 色分辨率 + 256 色
    out.push(this.transparentIndex);  // 背景色索引
    out.push(0);             // 像素宽高比

    // 全局调色板 256 项
    for (let i = 0; i < 256; i++) {
      const c = this.palette[i];
      if (c) out.push(c.r & 255, c.g & 255, c.b & 255);
      else out.push(0, 0, 0);
    }

    // Netscape 循环扩展
    out.push(0x21, 0xFF, 0x0B);
    str('NETSCAPE2.0');
    out.push(0x03, 0x01, this.loopCount & 255, (this.loopCount >> 8) & 255, 0x00);

    return new Uint8Array(out);
  }

  addFrame(indices) {
    const out = [];

    // Graphic Control Extension
    out.push(0x21, 0xF9, 0x04);
    out.push((2 << 2) | 1);   // 处置方法2（恢复背景）+ 透明色标志
    out.push(this.delay & 255, (this.delay >> 8) & 255);
    out.push(this.transparentIndex);
    out.push(0x00);

    // Image Descriptor
    out.push(0x2C);
    out.push(0, 0, 0, 0);
    out.push(this.w & 255, (this.w >> 8) & 255);
    out.push(this.h & 255, (this.h >> 8) & 255);
    out.push(0x00);           // 无局部色表

    // LZW
    out.push(8);
    const data = lzwEncode(indices, 8);
    for (let i = 0; i < data.length; i += 255) {
      const end = Math.min(i + 255, data.length);
      out.push(end - i);
      for (let j = i; j < end; j++) out.push(data[j]);
    }
    out.push(0x00);

    this.frames.push(new Uint8Array(out));
  }

  finish() {
    const parts = [this.header, ...this.frames, new Uint8Array([0x3B])];
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
}
