(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

  const VIEW = $('wpView');
  const ctx = VIEW.getContext('2d');
  const RESULT = $('wpResult');

  const PREVIEW_MAX = 1600;   // 预览画布最长边上限，导出仍用完整分辨率
  const MAX_FRAMES = 600;     // 动画最大帧数（避免编码过久 / 内存过大）

  let source = null;          // { kind, name, outputName, width, height, ... }
  let resultBlob = null;
  let resultName = 'output.webp';
  let resultUrl = '';
  let busy = false;
  let webpSupport = null;
  let loadToken = 0;
  let previewRaf = 0;
  let previewToken = 0;

  const wpZoom = createZoom({
    viewport: document.querySelector('#tool-webp main'),
    target: $('wpViewWrap'),
    canZoom: () => !!source || !!resultBlob,
  });

  /* ============================================================
     基础工具
     ============================================================ */

  function setStatus(msg, cls) {
    const el = $('wpInfo');
    el.textContent = msg || '';
    el.className = 'status' + (cls ? ' ' + cls : '');
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function canEncodeWebp() {
    if (webpSupport !== null) return webpSupport;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const blob = await new Promise((r) => c.toBlob(r, 'image/webp', 0.8));
      webpSupport = !!blob && blob.type === 'image/webp';
    } catch (e) {
      webpSupport = false;
    }
    return webpSupport;
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob && blob.type === type) resolve(blob);
        else reject(new Error(t('wpEncodeFail')));
      }, type, quality);
    });
  }

  function targetSize(w, h, maxSide) {
    if (maxSide > 0 && Math.max(w, h) > maxSide) {
      const s = maxSide / Math.max(w, h);
      return {
        w: Math.max(1, Math.round(w * s)),
        h: Math.max(1, Math.round(h * s)),
      };
    }
    return { w, h };
  }

  /* ============================================================
     预览
     ============================================================ */

  function stopPreview() {
    previewToken++;
    if (previewRaf) {
      cancelAnimationFrame(previewRaf);
      previewRaf = 0;
    }
  }

  function fitPreview(w, h) {
    const k = Math.min(1, PREVIEW_MAX / Math.max(w, h));
    VIEW.width = Math.max(1, Math.round(w * k));
    VIEW.height = Math.max(1, Math.round(h * k));
  }

  function drawPreview(frame) {
    ctx.clearRect(0, 0, VIEW.width, VIEW.height);
    ctx.drawImage(frame, 0, 0, VIEW.width, VIEW.height);
  }

  function startGifPreview(src) {
    stopPreview();
    const token = ++previewToken;
    const frames = src.frames;
    const delays = src.delays;
    let idx = 0;
    let last = performance.now();
    let acc = 0;
    drawPreview(frames[0]);

    function tick(now) {
      if (token !== previewToken) return;
      previewRaf = requestAnimationFrame(tick);
      if (document.body.dataset.tool !== 'webp') {
        last = now;
        acc = 0;
        return;
      }
      acc += Math.min(250, now - last);
      last = now;
      let changed = false;
      let guard = 0;
      while (acc >= delays[idx] && guard++ < frames.length + 2) {
        acc -= delays[idx];
        idx = (idx + 1) % frames.length;
        changed = true;
      }
      if (changed) drawPreview(frames[idx]);
    }
    previewRaf = requestAnimationFrame(tick);
  }

  function updateSourceInfo() {
    if (!source) return;
    const maxSide = parseInt($('wpMaxSide').value, 10) || 0;
    const out = targetSize(source.width, source.height, maxSide);
    let msg;
    if (source.kind === 'image') {
      msg = t('wpInfoImage', source.width, source.height);
    } else if (source.kind === 'gif') {
      msg = t('wpInfoGif', source.width, source.height, source.frames.length, (source.totalMs / 1000).toFixed(1));
    } else {
      msg = t('wpInfoVideo', source.width, source.height, source.duration.toFixed(1));
    }
    msg += '\n' + t('wpOutputInfo', out.w, out.h);
    setStatus(msg, '');
  }

  function clearResultUrl() {
    if (resultUrl) {
      URL.revokeObjectURL(resultUrl);
      resultUrl = '';
    }
    RESULT.removeAttribute('src');
  }

  function showSourcePreview() {
    clearResultUrl();
    RESULT.hidden = true;
    VIEW.hidden = false;
    wpZoom.reset();
  }

  function showResultPreview(blob) {
    clearResultUrl();
    resultUrl = URL.createObjectURL(blob);
    RESULT.src = resultUrl;
    RESULT.hidden = false;
    VIEW.hidden = true;
    wpZoom.reset();
  }

  function invalidateResult() {
    if (!source || busy) return;
    resultBlob = null;
    $('wpDownload').disabled = true;
    showSourcePreview();
    updateSourceInfo();
  }

  function releaseSource() {
    stopPreview();
    showSourcePreview();
    if (source) {
      if (source.url) URL.revokeObjectURL(source.url);
      if (source.video) {
        try { source.video.pause(); } catch (e) { /* ignore */ }
        source.video.removeAttribute('src');
        try { source.video.load(); } catch (e) { /* ignore */ }
      }
    }
    source = null;
  }

  /* ============================================================
     GIF 解码（LZW + 帧合成）
     ============================================================ */

  function lzwDecode(data, minCodeSize, pixelCount) {
    const out = new Uint8Array(pixelCount);
    if (minCodeSize < 2) minCodeSize = 2;
    if (minCodeSize > 8) minCodeSize = 8;

    const clear = 1 << minCodeSize;
    const eoi = clear + 1;
    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const stack = new Uint8Array(4096);
    for (let i = 0; i < clear; i++) suffix[i] = i;

    let codeSize = minCodeSize + 1;
    let next = eoi + 1;
    let prev = -1;
    let firstChar = 0;
    let outPos = 0;
    let bitBuf = 0;
    let bitCnt = 0;
    let pos = 0;

    while (outPos < pixelCount) {
      while (bitCnt < codeSize) {
        if (pos >= data.length) return out;
        bitBuf |= data[pos++] << bitCnt;
        bitCnt += 8;
      }
      const code = bitBuf & ((1 << codeSize) - 1);
      bitBuf >>>= codeSize;
      bitCnt -= codeSize;

      if (code === clear) {
        codeSize = minCodeSize + 1;
        next = eoi + 1;
        prev = -1;
        continue;
      }
      if (code === eoi) break;

      const inCode = code;
      let cur = code;
      let sp = 0;
      if (cur >= next) {
        // KwKwK：当前码尚未入表
        if (cur !== next || prev < 0) break;
        stack[sp++] = firstChar;
        cur = prev;
      }
      let corrupt = false;
      while (cur >= clear) {
        if (sp >= 4095 || cur >= next) { corrupt = true; break; }
        stack[sp++] = suffix[cur];
        cur = prefix[cur];
      }
      if (corrupt) break;
      firstChar = cur;
      stack[sp++] = firstChar;

      while (sp > 0 && outPos < pixelCount) out[outPos++] = stack[--sp];

      if (prev >= 0 && next < 4096) {
        prefix[next] = prev;
        suffix[next] = firstChar;
        next++;
        if (next === (1 << codeSize) && codeSize < 12) codeSize++;
      }
      prev = inCode;
    }
    return out;
  }

  function decodeGif(buffer) {
    const u8 = new Uint8Array(buffer);
    let p = 0;
    if (u8.length < 13) throw new Error(t('wpGifFail'));
    const readByte = () => u8[p++];
    const readU16 = () => { const v = u8[p] | (u8[p + 1] << 8); p += 2; return v; };
    const readString = (n) => {
      let s = '';
      for (let i = 0; i < n; i++) s += String.fromCharCode(u8[p++]);
      return s;
    };
    const skipSubBlocks = () => {
      for (;;) {
        if (p >= u8.length) return;
        const sz = u8[p++];
        if (!sz) return;
        p += sz;
      }
    };

    const sig = readString(6);
    if (sig !== 'GIF87a' && sig !== 'GIF89a') throw new Error(t('wpGifFail'));
    const W = readU16();
    const H = readU16();
    const packed = readByte();
    readByte(); // 背景色索引
    readByte(); // 像素宽高比
    if (!W || !H) throw new Error(t('wpGifFail'));

    let gct = null;
    if (packed & 0x80) {
      const n = 2 << (packed & 7);
      if (p + n * 3 > u8.length) throw new Error(t('wpGifFail'));
      gct = u8.subarray(p, p + n * 3);
      p += n * 3;
    }

    const frames = [];
    let gce = { disposal: 0, delay: 0, transparent: -1 };

    while (p < u8.length) {
      const block = readByte();
      if (block === 0x3b) break;
      if (block === 0x21) {
        const label = readByte();
        if (label === 0xf9) {
          const size = readByte();
          if (size >= 4) {
            const gp = readByte();
            const delay = readU16();
            const ti = readByte();
            p += size - 4;
            skipSubBlocks();
            gce = { disposal: (gp >> 2) & 7, delay, transparent: (gp & 1) ? ti : -1 };
          } else {
            p += size;
            skipSubBlocks();
          }
        } else {
          skipSubBlocks();
        }
        continue;
      }
      if (block === 0x2c) {
        if (p + 9 > u8.length) break;
        const left = readU16();
        const top = readU16();
        const fw = readU16();
        const fh = readU16();
        const ip = readByte();
        let ct = gct;
        if (ip & 0x80) {
          const n = 2 << (ip & 7);
          if (p + n * 3 > u8.length) throw new Error(t('wpGifFail'));
          ct = u8.subarray(p, p + n * 3);
          p += n * 3;
        }
        const interlace = !!(ip & 0x40);
        const minCodeSize = readByte();
        const chunks = [];
        let total = 0;
        for (;;) {
          if (p >= u8.length) break;
          const sz = u8[p++];
          if (!sz) break;
          const part = u8.subarray(p, Math.min(u8.length, p + sz));
          chunks.push(part);
          total += part.length;
          p += sz;
        }
        if (ct && fw && fh) {
          const data = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { data.set(c, off); off += c.length; }
          const indices = lzwDecode(data, minCodeSize, fw * fh);
          frames.push({
            left, top, w: fw, h: fh, ct, indices, interlace,
            disposal: gce.disposal, delay: gce.delay, transparent: gce.transparent,
          });
        }
        gce = { disposal: 0, delay: 0, transparent: -1 };
        continue;
      }
      break;
    }
    if (!frames.length) throw new Error(t('wpGifFail'));
    return { W, H, frames };
  }

  function interlaceMap(h) {
    const map = new Int32Array(h);
    let i = 0;
    const passes = [[0, 8], [4, 8], [2, 4], [1, 2]];
    for (const [start, step] of passes) {
      for (let y = start; y < h; y += step) map[i++] = y;
    }
    return map;
  }

  function renderGif(gif) {
    const { W, H, frames } = gif;
    const work = new Uint8ClampedArray(W * H * 4);
    const outFrames = [];
    const delays = [];

    for (const f of frames) {
      let saved = null;
      if (f.disposal === 3) saved = new Uint8ClampedArray(work);

      const rows = f.interlace ? interlaceMap(f.h) : null;
      const { left, top, w, h, indices, ct, transparent } = f;
      const colors = ct.length / 3;

      for (let sy = 0; sy < h; sy++) {
        const dy = top + (rows ? rows[sy] : sy);
        if (dy < 0 || dy >= H) continue;
        const rowOff = sy * w;
        for (let sx = 0; sx < w; sx++) {
          const dx = left + sx;
          if (dx < 0 || dx >= W) continue;
          const ci = indices[rowOff + sx];
          if (ci === transparent || ci >= colors) continue;
          const di = (dy * W + dx) * 4;
          const c = ci * 3;
          work[di] = ct[c];
          work[di + 1] = ct[c + 1];
          work[di + 2] = ct[c + 2];
          work[di + 3] = 255;
        }
      }

      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(work), W, H), 0, 0);
      outFrames.push(c);
      // 浏览器约定：0 / 1 厘秒按 100ms 播放
      delays.push(f.delay < 2 ? 100 : f.delay * 10);

      if (f.disposal === 2) {
        const x0 = Math.max(0, left);
        const y0 = Math.max(0, top);
        const x1 = Math.min(W, left + w);
        const y1 = Math.min(H, top + h);
        for (let y = y0; y < y1; y++) {
          const start = (y * W + x0) * 4;
          work.fill(0, start, start + (x1 - x0) * 4);
        }
      } else if (f.disposal === 3 && saved) {
        work.set(saved);
      }
    }
    return { frames: outFrames, delays };
  }

  async function loadGif(file) {
    const buffer = await file.arrayBuffer();
    const gif = decodeGif(buffer);
    if (gif.frames.length > MAX_FRAMES) throw new Error(t('wpTooManyFrames', gif.frames.length, MAX_FRAMES));
    const rendered = renderGif(gif);
    return {
      kind: 'gif',
      width: gif.W,
      height: gif.H,
      frames: rendered.frames,
      delays: rendered.delays,
      totalMs: rendered.delays.reduce((a, b) => a + b, 0),
    };
  }

  /* ============================================================
     静态图片 / 视频载入
     ============================================================ */

  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        if (!img.naturalWidth || !img.naturalHeight) {
          URL.revokeObjectURL(url);
          reject(new Error(t('wpLoadFail')));
          return;
        }
        resolve({ kind: 'image', img, url, width: img.naturalWidth, height: img.naturalHeight });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(t('wpLoadFail')));
      };
      img.src = url;
    });
  }

  function loadVideo(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      let done = false;

      video.onloadeddata = () => {
        if (done) return;
        done = true;
        const width = video.videoWidth;
        const height = video.videoHeight;
        if (!width || !height || !isFinite(video.duration) || video.duration <= 0) {
          URL.revokeObjectURL(url);
          video.removeAttribute('src');
          reject(new Error(t('wpNoVideo')));
          return;
        }
        resolve({ kind: 'video', video, url, width, height, duration: video.duration });
      };
      video.onerror = () => {
        if (done) return;
        done = true;
        URL.revokeObjectURL(url);
        reject(new Error(t('wpLoadFail')));
      };
      video.src = url;
      video.load();
    });
  }

  function seekVideo(video, time) {
    return new Promise((resolve, reject) => {
      if (video.readyState >= 2 && Math.abs(video.currentTime - time) < 0.0005) {
        resolve();
        return;
      }
      function onSeeked() { cleanup(); resolve(); }
      function onError() { cleanup(); reject(new Error(t('wpLoadFail'))); }
      function cleanup() {
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
      }
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onError);
      try {
        video.currentTime = Math.max(0, time);
      } catch (e) {
        cleanup();
        reject(e);
      }
    });
  }

  /* ============================================================
     动态 WebP 封装
     ============================================================ */

  function makeWebpChunk(id, data) {
    const size = data.length;
    const out = new Uint8Array(8 + size + (size & 1));
    for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
    new DataView(out.buffer, out.byteOffset, 8).setUint32(4, size, true);
    out.set(data, 8);
    return out;
  }

  function putU24(arr, off, v) {
    arr[off] = v & 0xff;
    arr[off + 1] = (v >> 8) & 0xff;
    arr[off + 2] = (v >> 16) & 0xff;
  }

  /* 从浏览器编码出的单帧 WebP 中取出 VP8/VP8L/ALPH 码流块 */
  async function extractFrame(blob, width, height) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WEBP') {
      throw new Error(t('wpEncodeFail'));
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chunks = [];
    let alpha = false;
    let off = 12;
    while (off + 8 <= bytes.length) {
      const id = tag(off);
      const size = dv.getUint32(off + 4, true);
      const start = off + 8;
      if (start + size > bytes.length) break;
      if (id === 'VP8X') {
        if (bytes[start] & 0x10) alpha = true;
      } else if (id === 'ALPH' || id === 'VP8 ' || id === 'VP8L') {
        if (id === 'ALPH') alpha = true;
        else if (id === 'VP8L' && size >= 5 && bytes[start] === 0x2f) {
          const bits = (bytes[start + 1] | (bytes[start + 2] << 8) |
            (bytes[start + 3] << 16) | ((bytes[start + 4] << 24) >>> 0)) >>> 0;
          if ((bits >>> 28) & 1) alpha = true;
        }
        chunks.push({ id, data: bytes.subarray(start, start + size) });
      }
      off = start + size + (size & 1);
    }
    if (!chunks.length) throw new Error(t('wpEncodeFail'));
    return { chunks, alpha, width, height };
  }

  function buildAnimatedWebp(frames, width, height, loop) {
    const hasAlpha = frames.some((f) => f.alpha);

    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x02 | (hasAlpha ? 0x10 : 0);   // 动画标志 + 透明标志
    putU24(vp8x, 4, width - 1);
    putU24(vp8x, 7, height - 1);

    const anim = new Uint8Array(6);
    anim[4] = loop & 0xff;
    anim[5] = (loop >> 8) & 0xff;

    const parts = [
      makeWebpChunk('VP8X', vp8x),
      makeWebpChunk('ANIM', anim),
    ];

    for (const frame of frames) {
      const subs = frame.chunks.map((c) => makeWebpChunk(c.id, c.data));
      let payloadLen = 16;
      for (const s of subs) payloadLen += s.length;
      const payload = new Uint8Array(payloadLen);
      putU24(payload, 0, 0);          // x = 0
      putU24(payload, 3, 0);          // y = 0
      putU24(payload, 6, width - 1);
      putU24(payload, 9, height - 1);
      putU24(payload, 12, clamp(Math.round(frame.duration), 0, 0xffffff));
      payload[15] = 0x02;             // 不混合，整帧替换
      let off = 16;
      for (const s of subs) { payload.set(s, off); off += s.length; }
      parts.push(makeWebpChunk('ANMF', payload));
    }

    let total = 0;
    for (const p of parts) total += p.length;
    const header = new Uint8Array(12);
    header.set([0x52, 0x49, 0x46, 0x46], 0);   // RIFF
    header.set([0x57, 0x45, 0x42, 0x50], 8);   // WEBP
    new DataView(header.buffer).setUint32(4, 4 + total, true);
    return new Blob([header, ...parts], { type: 'image/webp' });
  }

  /* ============================================================
     文件载入
     ============================================================ */

  async function loadFile(file) {
    if (!file || busy) return;
    const name = file.name || 'input';
    const lower = name.toLowerCase();
    const type = file.type || '';
    const isGif = type === 'image/gif' || lower.endsWith('.gif');
    const isVideo = type.startsWith('video/') || /\.(mp4|m4v|webm|mov|ogv|ogg|mkv)$/i.test(lower);
    const isImage = type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif|svg|ico|tiff?)$/i.test(lower);

    if (!isGif && !isVideo && !isImage) {
      setStatus(t('wpUnsupported'), 'err');
      return;
    }

    const token = ++loadToken;
    releaseSource();
    resultBlob = null;
    $('wpDownload').disabled = true;
    $('wpConvert').disabled = true;
    setStatus(t('wpLoading'), '');

    if (!(await canEncodeWebp())) {
      if (token === loadToken) setStatus(t('wpWebpUnsupported'), 'err');
      return;
    }
    await sleep(0);

    try {
      let src;
      if (isVideo) src = await loadVideo(file);
      else if (isGif) src = await loadGif(file);
      else src = await loadImage(file);

      if (token !== loadToken) {
        if (src.url) URL.revokeObjectURL(src.url);
        return;
      }

      src.name = name;
      const base = name.replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'output';
      src.outputName = base + '.webp';
      source = src;

      fitPreview(src.width, src.height);
      wpZoom.reset();
      $('wpFpsRow').hidden = src.kind !== 'video';
      $('wpConvert').disabled = false;

      if (src.kind === 'gif') {
        startGifPreview(src);
      } else if (src.kind === 'image') {
        drawPreview(src.img);
      } else {
        try {
          await seekVideo(src.video, 0);
          await nextFrame();
          if (token === loadToken) drawPreview(src.video);
        } catch (e) { /* 预览失败不影响转换 */ }
      }
      if (token === loadToken) updateSourceInfo();
    } catch (err) {
      console.error(err);
      if (token !== loadToken) return;
      releaseSource();
      $('wpConvert').disabled = true;
      setStatus(err && err.message ? err.message : t('wpLoadFail'), 'err');
    }
  }

  /* ============================================================
     转换为 WebP
     ============================================================ */

  function finishResult(blob, src, W, H, frameCount) {
    resultBlob = blob;
    resultName = src.outputName || 'output.webp';
    showResultPreview(blob);
    $('wpDownload').disabled = false;
    const kb = (blob.size / 1024).toFixed(1);
    setStatus(frameCount > 1
      ? t('wpDoneAnim', W, H, frameCount, kb)
      : t('wpDoneStatic', W, H, kb), 'ok');
  }

  async function convert() {
    if (!source || busy) return;
    if (!(await canEncodeWebp())) {
      setStatus(t('wpWebpUnsupported'), 'err');
      return;
    }

    const src = source;
    busy = true;
    resultBlob = null;
    showSourcePreview();
    $('wpConvert').disabled = true;
    $('wpDownload').disabled = true;

    try {
      const quality = clamp(parseInt($('wpQuality').value, 10) || 80, 1, 100) / 100;
      const maxSide = parseInt($('wpMaxSide').value, 10) || 0;
      const fps = clamp(parseInt($('wpFps').value, 10) || 24, 1, 60);
      const out = targetSize(src.width, src.height, maxSide);
      const W = out.w;
      const H = out.h;

      const work = document.createElement('canvas');
      work.width = W;
      work.height = H;
      const wctx = work.getContext('2d');
      wctx.imageSmoothingEnabled = true;
      wctx.imageSmoothingQuality = 'high';

      /* ---------- 静态图片 ---------- */
      if (src.kind === 'image') {
        setStatus(t('wpEncoding', 1, 1), '');
        await sleep(0);
        wctx.drawImage(src.img, 0, 0, W, H);
        const blob = await canvasToBlob(work, 'image/webp', quality);
        finishResult(blob, src, W, H, 1);
        return;
      }

      /* ---------- GIF ---------- */
      if (src.kind === 'gif') {
        const total = src.frames.length;
        if (total > MAX_FRAMES) throw new Error(t('wpTooManyFrames', total, MAX_FRAMES));
        if (total === 1) {
          setStatus(t('wpEncoding', 1, 1), '');
          await sleep(0);
          wctx.drawImage(src.frames[0], 0, 0, W, H);
          const blob = await canvasToBlob(work, 'image/webp', quality);
          finishResult(blob, src, W, H, 1);
          return;
        }

        const encoded = [];
        for (let i = 0; i < total; i++) {
          if (source !== src) return;
          setStatus(t('wpEncoding', i + 1, total), '');
          wctx.clearRect(0, 0, W, H);
          wctx.drawImage(src.frames[i], 0, 0, W, H);
          const blob = await canvasToBlob(work, 'image/webp', quality);
          const info = await extractFrame(blob, W, H);
          encoded.push({ chunks: info.chunks, alpha: info.alpha, duration: src.delays[i] });
          await sleep(0);
        }
        setStatus(t('wpPacking'), '');
        await sleep(0);
        const blob = buildAnimatedWebp(encoded, W, H, 0);
        finishResult(blob, src, W, H, total);
        return;
      }

      /* ---------- 视频 ---------- */
      if (src.kind === 'video') {
        const video = src.video;
        const duration = src.duration;
        const total = Math.max(1, Math.floor(duration * fps));
        if (total > MAX_FRAMES) throw new Error(t('wpTooManyFrames', total, MAX_FRAMES));

        if (total === 1) {
          setStatus(t('wpEncoding', 1, 1), '');
          await seekVideo(video, 0);
          await nextFrame();
          wctx.drawImage(video, 0, 0, W, H);
          const blob = await canvasToBlob(work, 'image/webp', quality);
          finishResult(blob, src, W, H, 1);
          return;
        }

        const encoded = [];
        for (let i = 0; i < total; i++) {
          if (source !== src) return;
          setStatus(t('wpEncoding', i + 1, total), '');
          const t0 = i / fps;
          const time = Math.min(t0, Math.max(0, duration - 0.001));
          await seekVideo(video, time);
          await nextFrame();
          if (source !== src) return;
          wctx.clearRect(0, 0, W, H);
          wctx.drawImage(video, 0, 0, W, H);
          const blob = await canvasToBlob(work, 'image/webp', quality);
          const info = await extractFrame(blob, W, H);
          const nextT = Math.min((i + 1) / fps, duration);
          const dur = Math.max(1, Math.round((nextT - Math.min(t0, duration)) * 1000));
          encoded.push({ chunks: info.chunks, alpha: info.alpha, duration: dur });
          await sleep(0);
        }
        setStatus(t('wpPacking'), '');
        await sleep(0);
        const blob = buildAnimatedWebp(encoded, W, H, 0);
        finishResult(blob, src, W, H, total);
        return;
      }
    } catch (err) {
      console.error(err);
      if (source === src) {
        setStatus(t('wpFail', err && err.message ? err.message : String(err)), 'err');
      }
    } finally {
      busy = false;
      $('wpConvert').disabled = !source;
      $('wpDownload').disabled = !resultBlob;
    }
  }

  /* ============================================================
     控件事件
     ============================================================ */

  const qualityEl = $('wpQuality');
  const qualityVal = $('wpQualityVal');
  function updateQuality() { qualityVal.textContent = qualityEl.value; }
  qualityEl.addEventListener('input', () => { updateQuality(); invalidateResult(); });

  const maxSideEl = $('wpMaxSide');
  const maxSideVal = $('wpMaxSideVal');
  function updateMaxSide() {
    const v = parseInt(maxSideEl.value, 10) || 0;
    maxSideVal.textContent = v === 0 ? t('wpOriginal') : v + ' px';
  }
  maxSideEl.addEventListener('input', () => { updateMaxSide(); invalidateResult(); });

  const fpsEl = $('wpFps');
  const fpsVal = $('wpFpsVal');
  function updateFps() { fpsVal.textContent = fpsEl.value + ' fps'; }
  fpsEl.addEventListener('input', () => { updateFps(); invalidateResult(); });

  updateQuality();
  updateMaxSide();
  updateFps();

  $('wpConvert').addEventListener('click', convert);
  $('wpDownload').addEventListener('click', () => {
    if (resultBlob) saveBlob(resultBlob, resultName);
  });

  /* ---------- 文件选择 ---------- */
  $('wpDrop').addEventListener('click', () => $('wpFile').click());
  $('wpFile').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    loadFile(f);
  });

  /* ---------- 拖拽 ---------- */
  const drop = $('wpDrop');
  ['dragenter', 'dragover'].forEach((ev) => {
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
  });
  drop.addEventListener('drop', (e) => {
    loadFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (document.body.dataset.tool !== 'webp') return;
    loadFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  window.addEventListener('paste', (e) => {
    if (document.body.dataset.tool !== 'webp') return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const type = items[i].type || '';
      if (type.startsWith('image/') || type.startsWith('video/')) {
        const f = items[i].getAsFile();
        if (f) loadFile(f);
        break;
      }
    }
  });

})();
