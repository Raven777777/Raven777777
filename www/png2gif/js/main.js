'use strict';


const $ = id => document.getElementById(id);
const clamp = (v,a,b) => v < a ? a : v > b ? b : v;
const sleep = ms => new Promise(r => setTimeout(r, ms));
/* 让出主线程；scheduler.yield 没有 setTimeout(0) 的 4ms 嵌套延迟 */
const yieldNow = () => globalThis.scheduler?.yield?.() ?? sleep(0);

const TRANSPARENT_INDEX = 255;

/* =========================================================
   应用状态 / DOM
   ========================================================= */
const preview = $('preview');
const stage   = $('stage');
const mainEl  = document.querySelector('main');
const pctx    = preview.getContext('2d');

const state = {
  img: null,
  demoImg: null,       // 未载入图片时的示例图
  items: [],           // 批量：所有待导出的 {name, img}
  srcBuf: null,        // (W+2)×(H+2) 的 ImageData，四周各留 1px 透明边
  palette: null,       // 预览用调色板，与导出的一致
  lut: null,
  W: 256,
  H: 256,
  seed: { x: 0, y: 0 },   // 预览图的噪声种子（载入时随机，每张图独立）
  playing: true,
  exporting: false,
};

function getCfg() {
  return {
    W: state.W,
    H: state.H,
    amp: parseFloat($('amp').value),
    freq: parseFloat($('freq').value),
    oct: parseInt($('oct').value, 10),
    frames: parseInt($('fr').value, 10),
    fps: parseInt($('fps').value, 10),
    colors: parseInt($('colors').value, 10) || 255,
  };
}

function status(msg, cls) {
  const el = $('status');
  el.textContent = msg || '';
  el.className = cls || '';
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

/* ---------- 尺寸同步 ---------- */
function syncSize() {
  const W = clamp(parseInt($('ow').value, 10) || 256, 8, 1024);
  const H = clamp(parseInt($('oh').value, 10) || 256, 8, 1024);
  $('ow').value = W; $('oh').value = H;
  state.W = W; state.H = H;
  preview.width = W;
  preview.height = H;
  if (state.img || state.demoImg) prepareSource();
}

/* ---------- 把原图按 contain 方式画进带 1px 边框的缓冲区 ---------- */
function sourceBuffer(img, W, H) {
  const c = document.createElement('canvas');
  c.width = W + 2; c.height = H + 2;
  const cx = c.getContext('2d');
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';

  // 安全边界：图片四周各内缩 inset px，给扭曲位移留出空间，避免边缘被裁
  const maxInset = Math.floor((Math.min(W, H) - 1) / 2);
  const inset = clamp(parseInt($('safe').value, 10) || 0, 0, maxInset);
  const iw = W - inset * 2, ih = H - inset * 2;

  const s = Math.min(iw / img.width, ih / img.height);
  const dw = img.width * s;
  const dh = img.height * s;
  cx.drawImage(img, 1 + inset + (iw - dw) / 2, 1 + inset + (ih - dh) / 2, dw, dh);

  return cx.getImageData(0, 0, W + 2, H + 2);
}

function prepareSource() {
  const img = state.img || state.demoImg;
  if (!img) return;
  state.srcBuf = sourceBuffer(img, state.W, state.H);
  buildPalette();
}

/* 预览用调色板：和导出同一条路径，保证预览色 = GIF 色 */
function buildPalette() {
  if (!state.srcBuf) return;
  state.palette = buildPaletteFromData(state.srcBuf, getCfg().colors);
  state.lut = buildLUT(state.palette);
}

/* ---------- 预览循环 ---------- */
let frameIdx = 0;
let lastTime = 0;

function previewLoop(now) {
  requestAnimationFrame(previewLoop);
  if (!state.srcBuf || !state.playing || state.exporting) return;

  const cfg = getCfg();
  const interval = 1000 / cfg.fps;
  if (now - lastTime < interval) return;
  lastTime = now;

  frameIdx %= cfg.frames;                  // 帧数刚被调小时先归位
  showQuantized(cfg, renderFrameTo(frameIdx, cfg, state.srcBuf, state.seed));
  frameIdx = (frameIdx + 1) % cfg.frames;
}
requestAnimationFrame(previewLoop);

/* 未载入图片时：左侧示例图，右侧按当前参数实时预览 */
const demoSrc = $('demoSrc');
function startDemo() {
  state.demoImg = demoSrc;
  state.seed = { x: Math.random() * 1024, y: Math.random() * 1024 };
  prepareSource();
  redrawStatic();
}
if (demoSrc.complete && demoSrc.naturalWidth) startDemo();
else demoSrc.addEventListener('load', startDemo, { once: true });

/* 预览按导出的调色板量化，所见即所得（透明像素也用 GIF 的 1-bit 透明） */
function showQuantized(cfg, img) {
  if (!state.lut) return;
  const idx = quantize(img, state.lut, TRANSPARENT_INDEX);
  const d = img.data;
  for (let i = 0, p = 0; i < idx.length; i++, p += 4) {
    const c = state.palette[idx[i]];
    if (c) { d[p] = c.r; d[p + 1] = c.g; d[p + 2] = c.b; d[p + 3] = 255; }
    else d[p + 3] = 0;
  }
  pctx.putImageData(img, 0, 0);
}

function redrawStatic() {
  if (!state.srcBuf) return;
  const cfg = getCfg();
  frameIdx %= cfg.frames;
  showQuantized(cfg, renderFrameTo(frameIdx, cfg, state.srcBuf, state.seed));
}

/* =========================================================
   文件载入
   ========================================================= */
const dropEl = $('drop');
const fileEl = $('file');

dropEl.addEventListener('click', () => fileEl.click());
fileEl.addEventListener('change', e => {
  const files = [...(e.target.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length) loadFiles(files);
  fileEl.value = '';                 // 允许重复选同一批文件
});

['dragenter', 'dragover'].forEach(ev =>
  dropEl.addEventListener(ev, e => { e.preventDefault(); dropEl.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev =>
  dropEl.addEventListener(ev, e => { e.preventDefault(); dropEl.classList.remove('over'); }));
dropEl.addEventListener('drop', e => {
  const files = [...(e.dataTransfer.files || [])].filter(f => f.type.startsWith('image/'));
  if (files.length) loadFiles(files);
});

// 拖到放置区以外时不要让浏览器打开文件、丢掉当前页面
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => e.preventDefault());

function loadFiles(files) {
  const loaded = new Array(files.length);
  Promise.all(files.map((f, i) => new Promise(done => {
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload  = () => { URL.revokeObjectURL(url); loaded[i] = { name: f.name, img }; done(); };
    img.onerror = () => { URL.revokeObjectURL(url); done(); };
    img.src = url;
  }))).then(() => {
    const items = loaded.filter(Boolean);
    if (!items.length) return status(t('loadFail'), 'err');

    state.items = items;
    state.img = items[0].img;
    items.forEach(it => { it.seed = { x: Math.random() * 1024, y: Math.random() * 1024 }; });
    state.seed = items[0].seed;

    // 默认输出尺寸 = 第一张图的尺寸（上限 1024）
    const maxDim = 1024;
    let w = state.img.width, h = state.img.height;
    if (Math.max(w, h) > maxDim) {
      const s = maxDim / Math.max(w, h);
      w = Math.round(w * s); h = Math.round(h * s);
    }
    $('ow').value = w;
    $('oh').value = h;

    frameIdx = 0;
    syncSize();
    setZoom(1);

    document.body.classList.add('loaded');
    stage.classList.add('bordered');
    $('exportBtn').disabled = false;
    $('exportBtn').textContent = items.length > 1 ? t('exportN', items.length) : t('export');

    redrawStatic();
    status(items.length > 1
      ? t('loadedN', items.length)
      : t('loadedOne', items[0].name), 'ok');
  });
}

/* =========================================================
   控件事件
   ========================================================= */
function bindSlider(id, valId, suffix, fixed, after) {
  const el = $(id), out = $(valId);
  const upd = () => {
    out.textContent = fixed ? parseFloat(el.value).toFixed(fixed) + suffix
                            : el.value + suffix;
  };
  el.addEventListener('input', () => {
    upd();
    if (after) after();
    else if (!state.playing) redrawStatic();
  });
  upd();
}
bindSlider('amp',  'ampV',  ' px', 1);
bindSlider('freq', 'freqV', '',    1);
bindSlider('oct',  'octV',  '',    0);
bindSlider('fr',   'frV',   '',    0);
bindSlider('fps',  'fpsV',  '',    0);

/* 颜色数：255 显示为“原彩”（滑条上限即 255，索引 255 永远留给透明） */
const colorsEl = $('colors'), colorsV = $('colorsV');
let colorsRaf = 0;
const updColors = () => {
  colorsV.textContent = colorsEl.value === '255' ? t('originalColors') : colorsEl.value;
  if (!state.srcBuf || colorsRaf) return;
  colorsRaf = requestAnimationFrame(() => {
    colorsRaf = 0;
    buildPalette();
    redrawStatic();
  });
};
colorsEl.addEventListener('input', updColors);
updColors();

/* 安全边界：重建源缓冲区（rAF 合并，避免拖动区间反复 getImageData） */
let safeRaf = 0;
bindSlider('safe', 'safeV', ' px', 0, () => {
  if (!state.srcBuf || safeRaf) return;
  safeRaf = requestAnimationFrame(() => {
    safeRaf = 0;
    prepareSource();
    if (!state.playing) redrawStatic();
  });
});

/* 宽高比例锁：改动一边时按当前比例跟改另一边 */
let linked = true;
function setLinked(v) {
  linked = v;
  $('linkBtn').classList.toggle('off', !v);
  $('linkBtn').setAttribute('aria-pressed', String(v));
  $('linkBtn').title = t(v ? 'linkLocked' : 'linkUnlocked');
  $('linkBtn').setAttribute('aria-label', $('linkBtn').title);
}
function relink(axis) {
  if (!linked) return;
  const v = parseInt($(axis === 'w' ? 'ow' : 'oh').value, 10);
  if (!(v > 0)) return;
  if (axis === 'w') $('oh').value = clamp(Math.round(v * state.H / state.W), 8, 1024);
  else $('ow').value = clamp(Math.round(v * state.W / state.H), 8, 1024);
}
$('linkBtn').addEventListener('click', () => setLinked(!linked));

/* ---------- 预览缩放：桌面端滚轮，以光标为中心；手机不变 ---------- */
let zoom = 1;
function setZoom(z, ox, oy) {
  zoom = clamp(z, 1, 8);
  if (ox !== undefined) stage.style.transformOrigin = ox + '% ' + oy + '%';
  stage.style.transform = zoom === 1 ? '' : 'scale(' + zoom + ')';
}

mainEl.addEventListener('wheel', e => {
  if (innerWidth <= 700 || !state.img) return;
  e.preventDefault();
  const r = stage.getBoundingClientRect();
  setZoom(zoom * Math.exp(-e.deltaY * 0.0015),
          (e.clientX - r.left) / r.width * 100,
          (e.clientY - r.top) / r.height * 100);
}, { passive: false });

stage.addEventListener('dblclick', () => setZoom(1));
addEventListener('resize', () => { if (innerWidth <= 700) setZoom(1); });

$('ow').addEventListener('change', () => { relink('w'); syncSize(); redrawStatic(); });
$('oh').addEventListener('change', () => { relink('h'); syncSize(); redrawStatic(); });

$('playBtn').addEventListener('click', () => {
  state.playing = !state.playing;
  $('playBtn').textContent = t(state.playing ? 'pause' : 'play');
  if (!state.playing) redrawStatic();
});

/* =========================================================
   导出 GIF
   ========================================================= */
$('exportBtn').addEventListener('click', async () => {
  if (!state.items.length || state.exporting) return;
  const items = state.items.slice();      // 导出期间再拖入新图不影响本次
  state.exporting = true;
  $('exportBtn').disabled = true;
  $('playBtn').disabled = true;

  try {
    const cfg = getCfg();
    const total = cfg.frames;
    const delayCs = Math.max(2, Math.round(100 / cfg.fps));
    const many = items.length > 1;
    const packed = [];
    let bytesTotal = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const srcBuf = sourceBuffer(it.img, cfg.W, cfg.H);   // 每张图自己的缓冲区
      const tag = many ? t('imageN', i + 1, items.length) : '';

      status(tag + t('palette'));
      await sleep(16);

      // 全局调色板（从源图取色，最多 cfg.colors 色，索引 255 留给透明）
      const palette = buildPaletteFromData(srcBuf, cfg.colors);
      const lut = buildLUT(palette);
      const writer = new GifWriter(cfg.W, cfg.H, palette, TRANSPARENT_INDEX, delayCs, 0);

      // 随机播放头：循环旋转帧序，步长/周期不变，首尾依然无缝
      const start = Math.floor(Math.random() * total);
      for (let f = 0; f < total; f++) {
        writer.addFrame(quantize(renderFrameTo((f + start) % total, cfg, srcBuf, it.seed), lut, TRANSPARENT_INDEX));
        status(tag + t('encoding', f + 1, total));
        await yieldNow();   // 让出主线程，保持界面响应
      }

      const bytes = writer.finish();
      bytesTotal += bytes.length;

      const base = it.name.replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'image';
      const name = `${base}-${cfg.W}x${cfg.H}-${total}f.gif`;
      if (many) packed.push({ name: `${i + 1}-${name}`, data: bytes });
      else saveBlob(new Blob([bytes], { type: 'image/gif' }), name);
    }

    if (many) {
      status(t('packing'));
      await sleep(16);
      saveBlob(new Blob([zipStore(packed)], { type: 'application/zip' }), `noise-batch-${items.length}.zip`);
      status(t('doneN', items.length, cfg.W, cfg.H, total), 'ok');
    } else {
      status(t('doneOne', cfg.W, cfg.H, total, (bytesTotal / 1024).toFixed(1)), 'ok');
    }
  } catch (err) {
    console.error(err);
    status(t('fail', err.message), 'err');
  } finally {
    state.exporting = false;
    $('exportBtn').disabled = false;
    $('playBtn').disabled = false;
    frameIdx = 0;
  }
});
