(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;

  const MAX_SIDE = 2048;
  const EXTRACT_MAX = 256;
  const MAX_FILE = 30 * 1024 * 1024;
  const VALID_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp']);

  const PALETTES = [
    { id: 'natural', key: 'pxPaletteNatural' },
    { id: 'warm-nostalgia', key: 'pxPaletteWarmNostalgia', colors: [[43,23,18],[85,37,30],[125,58,36],[166,83,46],[204,119,64],[227,155,90],[240,194,123],[247,224,163]] },
    { id: 'cool-blue', key: 'pxPaletteCoolBlue', colors: [[8,24,38],[16,45,68],[23,76,98],[35,106,123],[54,140,152],[98,174,180],[154,207,208],[217,238,238]] },
    { id: 'game-boy', key: 'pxPaletteRetroGreen', colors: [[15,56,15],[48,98,48],[139,172,15],[155,188,15]], titleSuffix: 'Game Boy' },
    { id: 'pico-8', key: 'pxPaletteVividGame', colors: [[0,0,0],[29,43,83],[126,37,83],[0,135,81],[171,82,54],[95,87,79],[194,195,199],[255,241,232],[255,0,77],[255,163,0],[255,236,39],[0,228,54],[41,173,255],[131,118,156],[255,119,168],[255,204,170]], titleSuffix: 'PICO-8' },
    { id: 'monochrome', key: 'pxPaletteClassicMono', colors: [[0,0,0],[255,255,255]] },
  ];
  const PRESET_MAP = new Map(PALETTES.filter(p => p.colors).map(p => [p.id, p]));
  const DEFAULT_SWATCH = [[239,68,68],[245,158,11],[34,197,94],[59,130,246],[139,92,246]];
  const PICK_COUNTS = [4, 8, 12, 16];

  const previewEl = $('pxPreview');
  const stage = $('pxStage');
  const pixelCanvas = $('pxPixelCanvas');
  const pixelCtx = pixelCanvas.getContext('2d', { willReadFrequently: true });
  const originalCanvas = $('pxOriginalCanvas');
  const originalCtx = originalCanvas.getContext('2d', { willReadFrequently: true });
  const originalWrap = $('pxOriginalWrap');
  const divider = $('pxDivider');
  const dropEl = $('pxDrop');
  const fileInput = $('pxFile');
  const pixelSizeEl = $('pxPixelSize');
  const maxColorsEl = $('pxMaxColors');
  const autoBtn = $('pxAutoBtn');
  const pickCountBtns = Array.from(document.querySelectorAll('#pxPickCounts button'));

  const info = {
    loaded: false,
    fileName: '',
    srcWidth: 0,
    srcHeight: 0,
    gridWidth: 0,
    gridHeight: 0,
    totalPixels: 0,
    uniqueColors: 0,
  };
  const params = { pixelSize: 8, maxColors: 256, palette: null };

  let paletteMode = 'natural';
  let extractedPalette = [];
  let pickCount = 8;
  let extracting = false;
  let loadError = '';
  let paletteError = '';
  let loadToken = 0;
  let rafId = null;
  let extractRaf = 0;
  const paletteBtns = {};
  const paletteTableCache = new Map();

  const pxZoom = createZoom({
    viewport: previewEl,
    target: stage,
    canZoom: () => info.loaded,
    max: 8,
  });

  const activeTool = () => document.body.dataset.tool === 'pixel';
  const toHex = (v) => v.toString(16).padStart(2, '0');
  const rgbCss = (c) => '#' + toHex(c[0]) + toHex(c[1]) + toHex(c[2]);

  /* ============================================================
     颜色量化 / 调色板映射
     ============================================================ */

  function makeBox(entries) {
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    for (const e of entries) {
      if (e.r < minR) minR = e.r;
      if (e.r > maxR) maxR = e.r;
      if (e.g < minG) minG = e.g;
      if (e.g > maxG) maxG = e.g;
      if (e.b < minB) minB = e.b;
      if (e.b > maxB) maxB = e.b;
    }
    const dr = maxR - minR, dg = maxG - minG, db = maxB - minB;
    const channel = dr >= dg && dr >= db ? 0 : dg >= db ? 1 : 2;
    return { entries, channel, range: Math.max(dr, dg, db) };
  }

  function medianCut(entries, limit) {
    if (entries.length <= limit) return entries.map(e => [e.r, e.g, e.b]);
    const boxes = [makeBox(entries)];
    while (boxes.length < limit) {
      let target = -1, bestRange = -1;
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        if (box.range > bestRange && box.entries.length > 1) {
          bestRange = box.range;
          target = i;
        }
      }
      if (target === -1) break;
      const box = boxes[target];
      const ch = box.channel;
      const sorted = box.entries.slice().sort((a, b) =>
        ch === 0 ? a.r - b.r : ch === 1 ? a.g - b.g : a.b - b.b
      );
      const total = sorted.reduce((sum, e) => sum + e.count, 0);
      let acc = 0, split = 0;
      for (let i = 0; i < sorted.length; i++) {
        acc += sorted[i].count;
        if (acc >= total / 2) { split = i; break; }
      }
      if (split === 0) split = 1;
      boxes.splice(target, 1, makeBox(sorted.slice(0, split)), makeBox(sorted.slice(split)));
    }
    return boxes.map(box => {
      let r = 0, g = 0, b = 0, n = 0;
      for (const e of box.entries) {
        r += e.r * e.count;
        g += e.g * e.count;
        b += e.b * e.count;
        n += e.count;
      }
      return n > 0 ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : [0, 0, 0];
    });
  }

  function quantizeImageData(imageData, limit) {
    const data = imageData.data;
    const counts = new Map();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      const entry = counts.get(key);
      if (entry) entry.count++;
      else if (counts.size < 65536) counts.set(key, { r: data[i], g: data[i + 1], b: data[i + 2], count: 1 });
    }
    if (counts.size <= limit) return counts.size;

    const palette = medianCut(Array.from(counts.values()), limit);
    const table = new Uint8Array(32768 * 3);
    for (let i = 0; i < 32768; i++) {
      const r = ((i >> 10 & 31) * 255 + 15) >> 5;
      const g = ((i >> 5 & 31) * 255 + 15) >> 5;
      const b = ((i & 31) * 255 + 15) >> 5;
      let best = Infinity, bestColor = palette[0];
      for (const c of palette) {
        const dr = r - c[0], dg = g - c[1], db = b - c[2];
        const d = dr * dr + dg * dg + db * db;
        if (d < best) { best = d; bestColor = c; }
      }
      table[i * 3] = bestColor[0];
      table[i * 3 + 1] = bestColor[1];
      table[i * 3 + 2] = bestColor[2];
    }
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const idx = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
      data[i] = table[idx * 3];
      data[i + 1] = table[idx * 3 + 1];
      data[i + 2] = table[idx * 3 + 2];
    }
    return palette.length;
  }

  function getPaletteTable(colors) {
    const key = colors.map(c => c.join(',')).join('|');
    const cached = paletteTableCache.get(key);
    if (cached) return cached;

    const table = new Uint8Array(32768 * 3);
    for (let i = 0; i < 32768; i++) {
      const r = ((i >> 10 & 31) * 255 + 15) >> 5;
      const g = ((i >> 5 & 31) * 255 + 15) >> 5;
      const b = ((i & 31) * 255 + 15) >> 5;
      let best = Infinity, bestColor = colors[0];
      for (const c of colors) {
        const dr = r - c[0], dg = g - c[1], db = b - c[2];
        const rmean = (r + c[0]) / 2;
        const d = (2 + rmean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rmean) / 256) * db * db;
        if (d < best) { best = d; bestColor = c; }
      }
      table[i * 3] = bestColor[0];
      table[i * 3 + 1] = bestColor[1];
      table[i * 3 + 2] = bestColor[2];
    }
    paletteTableCache.set(key, table);
    if (paletteTableCache.size > 12) paletteTableCache.delete(paletteTableCache.keys().next().value);
    return table;
  }

  function mapImageToPalette(imageData, colors) {
    const data = imageData.data;
    const table = getPaletteTable(colors);
    const used = new Set();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const idx = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
      const r = table[idx * 3], g = table[idx * 3 + 1], b = table[idx * 3 + 2];
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      used.add((r << 16) | (g << 8) | b);
    }
    return used.size;
  }

  /* ============================================================
     渲染
     ============================================================ */

  function scheduleRender() {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      render();
    });
  }

  function cancelScheduledRender() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // shortcut: renders on the main thread, move to a worker if very large images + high color counts lag
  function render() {
    if (!info.loaded || !info.srcWidth || !info.srcHeight) return;

    const gridW = Math.max(1, Math.ceil(info.srcWidth / params.pixelSize));
    const gridH = Math.max(1, Math.ceil(info.srcHeight / params.pixelSize));
    if (pixelCanvas.width !== gridW || pixelCanvas.height !== gridH) {
      pixelCanvas.width = gridW;
      pixelCanvas.height = gridH;
    }
    pixelCtx.imageSmoothingEnabled = false;
    pixelCtx.clearRect(0, 0, gridW, gridH);
    pixelCtx.drawImage(originalCanvas, 0, 0, gridW, gridH);

    let unique = 0;
    if (params.palette && params.palette.length) {
      const imageData = pixelCtx.getImageData(0, 0, gridW, gridH);
      unique = mapImageToPalette(imageData, params.palette);
      pixelCtx.putImageData(imageData, 0, 0);
    } else if (params.maxColors < 256) {
      const imageData = pixelCtx.getImageData(0, 0, gridW, gridH);
      unique = quantizeImageData(imageData, params.maxColors);
      pixelCtx.putImageData(imageData, 0, 0);
    }

    info.gridWidth = gridW;
    info.gridHeight = gridH;
    info.totalPixels = gridW * gridH;
    info.uniqueColors = unique;
    updateMeta();
  }

  /* ============================================================
     布局与界面状态
     ============================================================ */

  function layoutStage() {
    if (!info.srcWidth || !info.srcHeight) {
      stage.style.width = '0px';
      stage.style.height = '0px';
      return;
    }
    const cs = getComputedStyle(previewEl);
    const availW = Math.max(0,
      previewEl.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0));
    const availH = Math.max(0,
      previewEl.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0));
    if (!availW || !availH) return;
    const k = Math.min(availW / info.srcWidth, availH / info.srcHeight);
    stage.style.width = (info.srcWidth * k) + 'px';
    stage.style.height = (info.srcHeight * k) + 'px';
  }

  function updateMeta() {
    $('pxMetaGrid').textContent = t('pxGridLabel') + info.gridWidth + ' × ' + info.gridHeight;
    $('pxMetaPixels').textContent = info.totalPixels > 0 ? info.totalPixels.toLocaleString() + ' px' : '— px';
    $('pxMetaColors').textContent = info.uniqueColors > 0
      ? info.uniqueColors + ' ' + t('pxColorUnit')
      : t('pxFullColor');
  }

  function updateError() {
    const msg = loadError || paletteError;
    const el = $('pxError');
    el.textContent = msg;
    el.hidden = !msg;
  }

  function updateFileUI() {
    $('pxMetaFile').textContent = info.loaded
      ? info.fileName + ' · ' + info.srcWidth + ' × ' + info.srcHeight + ' px'
      : t('pxNoImageHint');
    $('pxDownloadPNG').disabled = !info.loaded;
    $('pxDownloadSVG').disabled = !info.loaded;
  }

  function paletteUsedCount() {
    if (paletteMode === 'image') return extractedPalette.length;
    const preset = PRESET_MAP.get(paletteMode);
    return preset ? preset.colors.length : 0;
  }

  function updateMaxColorsUI() {
    const natural = paletteMode === 'natural';
    maxColorsEl.disabled = !natural;
    if (natural) {
      $('pxMaxColorsVal').textContent = params.maxColors >= 256
        ? t('pxFullColor')
        : String(params.maxColors);
    } else {
      const count = paletteUsedCount();
      $('pxMaxColorsVal').textContent = count ? count + ' ' + t('pxColorUnit') : '';
    }
    $('pxMaxMin').hidden = !natural;
    $('pxMaxMax').hidden = !natural;
    $('pxMaxLocked').hidden = natural;
  }

  function fillSwatch(el, colors) {
    el.textContent = '';
    for (const c of colors) {
      const span = document.createElement('span');
      span.style.backgroundColor = rgbCss(c);
      el.appendChild(span);
    }
  }

  function updatePaletteUI() {
    for (const p of PALETTES) {
      const btn = paletteBtns[p.id];
      if (!btn) continue;
      const active = paletteMode === p.id;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    autoBtn.disabled = extracting || !info.loaded;
    autoBtn.classList.toggle('active', paletteMode === 'image');
    autoBtn.setAttribute('aria-pressed', paletteMode === 'image' ? 'true' : 'false');
    $('pxAutoTitle').textContent = t(paletteMode === 'image' ? 'pxPaletteImageResult' : 'pxPaletteAutoPick');
    $('pxAutoHint').textContent = extracting ? t('pxProcessing') : t('pxPaletteAutoPickHint');
    fillSwatch($('pxAutoSwatch'), extractedPalette.length ? extractedPalette : DEFAULT_SWATCH);

    const count = paletteUsedCount();
    const badge = $('pxPaletteCount');
    badge.hidden = paletteMode === 'natural' || count === 0;
    badge.textContent = count ? count + ' ' + t('pxColorUnit') : '';

    for (const btn of pickCountBtns) {
      const active = +btn.dataset.count === pickCount;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    updateMaxColorsUI();
  }

  /* ============================================================
     图片载入 / 调色板操作
     ============================================================ */

  function resetForLoad() {
    cancelScheduledRender();
    if (extractRaf) {
      cancelAnimationFrame(extractRaf);
      extractRaf = 0;
    }
    pxZoom.reset();
    info.loaded = false;
    info.fileName = '';
    info.srcWidth = 0;
    info.srcHeight = 0;
    info.gridWidth = 0;
    info.gridHeight = 0;
    info.totalPixels = 0;
    info.uniqueColors = 0;
    originalCanvas.width = 1;
    originalCanvas.height = 1;
    pixelCanvas.width = 1;
    pixelCanvas.height = 1;
    extractedPalette = [];
    extracting = false;
    if (paletteMode === 'image') {
      paletteMode = 'natural';
      params.palette = null;
    }
    loadError = '';
    paletteError = '';
    layoutStage();
    updateFileUI();
    updateMeta();
    updatePaletteUI();
    updateError();
  }

  async function loadFile(file) {
    if (!file) return;
    if (!VALID_TYPES.has(file.type)) {
      loadError = t('pxFileTypeError');
      updateError();
      return;
    }
    if (file.size > MAX_FILE) {
      loadError = t('pxFileSizeError');
      updateError();
      return;
    }

    const token = ++loadToken;
    resetForLoad();

    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch (err) {
      if (token !== loadToken) return;
      loadError = t('pxLoadError');
      updateError();
      return;
    }
    if (token !== loadToken) {
      if (bitmap.close) bitmap.close();
      return;
    }

    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    originalCanvas.width = w;
    originalCanvas.height = h;
    originalCtx.imageSmoothingEnabled = true;
    originalCtx.imageSmoothingQuality = 'high';
    originalCtx.clearRect(0, 0, w, h);
    originalCtx.drawImage(bitmap, 0, 0, w, h);
    if (bitmap.close) bitmap.close();

    info.loaded = true;
    info.fileName = file.name;
    info.srcWidth = w;
    info.srcHeight = h;
    updateFileUI();
    layoutStage();
    updatePaletteUI();
    render();
  }

  function applyPalette(id) {
    const preset = PRESET_MAP.get(id);
    paletteMode = preset ? id : 'natural';
    params.palette = preset ? preset.colors : null;
    paletteError = '';
    updatePaletteUI();
    updateError();
    scheduleRender();
  }

  function doExtractPalette(count) {
    if (!info.loaded) {
      extracting = false;
      updatePaletteUI();
      return;
    }
    const scale = Math.min(1, EXTRACT_MAX / Math.max(info.srcWidth, info.srcHeight));
    const w = Math.max(1, Math.round(info.srcWidth * scale));
    const h = Math.max(1, Math.round(info.srcHeight * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(originalCanvas, 0, 0, w, h);

    const data = ctx.getImageData(0, 0, w, h).data;
    const counts = new Map();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      const entry = counts.get(key);
      if (entry) entry.count++;
      else counts.set(key, { r: data[i], g: data[i + 1], b: data[i + 2], count: 1 });
    }

    const target = Math.max(2, Math.min(32, count));
    const colors = medianCut(Array.from(counts.values()), target);
    const seen = new Set();
    const unique = [];
    for (const color of colors) {
      const k = color.join(',');
      if (!seen.has(k)) {
        seen.add(k);
        unique.push(color);
      }
    }
    unique.sort((a, b) =>
      (a[0] * 0.2126 + a[1] * 0.7152 + a[2] * 0.0722) -
      (b[0] * 0.2126 + b[1] * 0.7152 + b[2] * 0.0722)
    );

    extracting = false;
    if (!unique.length) {
      paletteError = t('pxPaletteNoColors');
      updatePaletteUI();
      updateError();
      return;
    }
    extractedPalette = unique;
    paletteMode = 'image';
    params.palette = unique;
    paletteError = '';
    updatePaletteUI();
    updateError();
    scheduleRender();
  }

  function extractPalette(count) {
    if (!info.loaded) return;
    if (extractRaf) cancelAnimationFrame(extractRaf);
    extracting = true;
    updatePaletteUI();
    const token = loadToken;
    extractRaf = requestAnimationFrame(() => {
      extractRaf = 0;
      if (token !== loadToken) {
        extracting = false;
        updatePaletteUI();
        return;
      }
      doExtractPalette(count);
    });
  }

  /* ============================================================
     导出
     ============================================================ */

  function downloadBlob(blob, ext) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pixel-art-' + Date.now() + '.' + ext;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function downloadPNG() {
    if (!info.loaded) return;
    pixelCanvas.toBlob((blob) => {
      if (blob) downloadBlob(blob, 'png');
    }, 'image/png');
  }

  function downloadSVG() {
    if (!info.loaded) return;
    const w = pixelCanvas.width;
    const h = pixelCanvas.height;
    const data = pixelCtx.getImageData(0, 0, w, h).data;
    const groups = new Map();
    for (let y = 0; y < h; y++) {
      let x = 0;
      while (x < w) {
        const i = (y * w + x) * 4;
        const a = data[i + 3];
        if (a < 128) { x++; continue; }
        const r = data[i], g = data[i + 1], b = data[i + 2];
        let run = 1;
        while (x + run < w) {
          const j = (y * w + x + run) * 4;
          if (data[j] !== r || data[j + 1] !== g || data[j + 2] !== b || data[j + 3] !== a) break;
          run++;
        }
        const key = toHex(r) + toHex(g) + toHex(b) + toHex(a);
        const path = 'M' + x + ' ' + y + 'h' + run + 'v1H' + x + 'z';
        const list = groups.get(key);
        if (list) list.push(path);
        else groups.set(key, [path]);
        x += run;
      }
    }

    let body = '';
    for (const [key, paths] of groups) {
      const color = key.slice(0, 6);
      const alpha = parseInt(key.slice(6, 8), 16);
      const opacity = alpha < 255 ? ' fill-opacity="' + (alpha / 255).toFixed(3) + '"' : '';
      body += '<path fill="#' + color + '"' + opacity + ' d="' + paths.join('') + '"/>';
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h +
      '" viewBox="0 0 ' + w + ' ' + h + '" shape-rendering="crispEdges">' + body + '</svg>';
    downloadBlob(new Blob([svg], { type: 'image/svg+xml' }), 'svg');
  }

  /* ============================================================
     事件绑定
     ============================================================ */

  function buildPaletteButtons() {
    const wrap = $('pxPalettes');
    for (const p of PALETTES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'px-palette-btn';
      btn.dataset.palette = p.id;
      btn.title = t(p.key) + (p.titleSuffix ? ' · ' + p.titleSuffix : '');

      const name = document.createElement('span');
      name.className = 'px-palette-name';
      name.textContent = t(p.key);

      const swatch = document.createElement('span');
      swatch.className = 'px-swatch';
      swatch.setAttribute('aria-hidden', 'true');
      fillSwatch(swatch, p.colors || DEFAULT_SWATCH);

      btn.append(name, swatch);
      btn.addEventListener('click', () => applyPalette(p.id));
      wrap.appendChild(btn);
      paletteBtns[p.id] = btn;
    }
  }

  function updateSplit(e) {
    if (!info.loaded || stage.classList.contains('dragging')) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    const pct = clamp((e.clientX - rect.left) / rect.width * 100, 0, 100);
    originalWrap.style.clipPath = 'inset(0 ' + (100 - pct) + '% 0 0)';
    divider.style.left = 'calc(' + pct + '% - 0.5px)';
    originalWrap.style.opacity = '1';
    divider.style.opacity = '0.45';
  }

  function hideSplit() {
    originalWrap.style.opacity = '0';
    divider.style.opacity = '0';
  }

  stage.addEventListener('pointerenter', updateSplit);
  stage.addEventListener('pointermove', updateSplit);
  stage.addEventListener('pointerleave', hideSplit);

  dropEl.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) loadFile(file);
    e.target.value = '';
  });

  $('pxDownloadPNG').addEventListener('click', downloadPNG);
  $('pxDownloadSVG').addEventListener('click', downloadSVG);
  autoBtn.addEventListener('click', () => extractPalette(pickCount));

  for (const btn of pickCountBtns) {
    btn.addEventListener('click', () => {
      pickCount = +btn.dataset.count;
      updatePaletteUI();
      if (paletteMode === 'image') extractPalette(pickCount);
    });
  }

  pixelSizeEl.addEventListener('input', () => {
    params.pixelSize = clamp(+pixelSizeEl.value, 1, 100);
    $('pxPixelSizeVal').textContent = String(params.pixelSize);
    scheduleRender();
  });

  maxColorsEl.addEventListener('input', () => {
    params.maxColors = clamp(+maxColorsEl.value, 2, 256);
    updateMaxColorsUI();
    scheduleRender();
  });

  /* ---------- 拖拽 / 粘贴 ---------- */
  ['dragenter', 'dragover'].forEach((ev) => {
    dropEl.addEventListener(ev, (e) => {
      e.preventDefault();
      dropEl.classList.add('over');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dropEl.addEventListener(ev, (e) => {
      e.preventDefault();
      dropEl.classList.remove('over');
    });
  });
  dropEl.addEventListener('drop', (e) => {
    e.stopPropagation();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadFile(file);
  });

  window.addEventListener('dragover', (e) => {
    if (activeTool()) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!activeTool()) return;
    e.preventDefault();
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadFile(file);
  });
  window.addEventListener('paste', (e) => {
    if (!activeTool()) return;
    let file = e.clipboardData && e.clipboardData.files && e.clipboardData.files[0];
    if (!file && e.clipboardData && e.clipboardData.items) {
      for (const item of e.clipboardData.items) {
        if (item.type && item.type.indexOf('image') === 0) {
          file = item.getAsFile();
          if (file) break;
        }
      }
    }
    if (file) loadFile(file);
  });

  if (window.ResizeObserver) {
    new ResizeObserver(layoutStage).observe(previewEl);
  } else {
    window.addEventListener('resize', layoutStage);
  }

  /* ---------- 初始化 ---------- */
  buildPaletteButtons();
  originalCanvas.width = 1;
  originalCanvas.height = 1;
  pixelCanvas.width = 1;
  pixelCanvas.height = 1;
  updateFileUI();
  updateMeta();
  updatePaletteUI();
  updateError();
  layoutStage();
})();
