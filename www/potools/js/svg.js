(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  // 这些标签不参与渲染，保留在原位置，不包进 transform 分组
  const RESOURCE_TAGS = new Set([
    'defs', 'style', 'title', 'desc', 'metadata', 'script',
    'linearGradient', 'radialGradient', 'pattern', 'filter',
    'clipPath', 'mask', 'marker', 'symbol', 'font', 'font-face',
    'color-profile', 'cursor', 'view'
  ]);

  const $ = (id) => document.getElementById(id);

  const ratioInput = $('svRatio');
  const ratioValue = $('svRatioVal');
  const addRectInput = $('svAddRect');
  const resultsEl = $('svResults');
  const hiddenRender = $('svHidden');
  const statusEl = $('svStatus');

  const state = { results: [] };
  let activeUrls = [];
  let ratioTimer = null;
  let toastTimer = null;

  /* ---------- 工具函数 ---------- */

  function fmt(n, d) {
    d = d === undefined ? 3 : d;
    if (!isFinite(n)) return '0';
    const p = Math.pow(10, d);
    const v = Math.round(n * p) / p;
    return v === 0 ? '0' : String(v);
  }

  function getRatio() {
    return parseFloat(ratioInput.value) / 100;
  }

  function setStatus(msg, cls) {
    statusEl.textContent = msg || '';
    statusEl.className = 'status' + (cls ? ' ' + cls : '');
  }

  /* ---------- SVG 解析与处理 ---------- */

  function parseSvg(svgText) {
    const text = String(svgText).replace(/^\uFEFF/, '').trim();

    try {
      const xmlDoc = new DOMParser().parseFromString(text, 'image/svg+xml');
      const err = xmlDoc.querySelector('parsererror');
      const svg = xmlDoc.documentElement;
      if (!err && svg && svg.nodeName.toLowerCase() === 'svg' && svg.namespaceURI === SVG_NS) {
        return svg;
      }
    } catch (e) { /* 走回退分支 */ }

    const htmlDoc = new DOMParser().parseFromString(text, 'text/html');
    const htmlSvg = htmlDoc.querySelector('svg');
    if (!htmlSvg) throw new Error(t('svErrNoSvg'));

    const serialized = new XMLSerializer().serializeToString(htmlSvg);
    const xmlDoc2 = new DOMParser().parseFromString(serialized, 'image/svg+xml');
    const svg2 = xmlDoc2.documentElement;
    if (!svg2 || svg2.namespaceURI !== SVG_NS) throw new Error(t('svErrNs'));
    return svg2;
  }

  function renderAndGetBBox(svg) {
    const clone = svg.cloneNode(true);
    clone.setAttribute('width', '200');
    clone.setAttribute('height', '200');
    try {
      clone.style.width = '200px';
      clone.style.height = '200px';
    } catch (e) { /* ignore */ }

    hiddenRender.innerHTML = '';
    hiddenRender.appendChild(clone);

    let bbox;
    try {
      bbox = clone.getBBox();
    } finally {
      hiddenRender.innerHTML = '';
    }
    if (!bbox) throw new Error(t('svErrBBox'));
    return bbox;
  }

  function analyzeSvg(svg) {
    let vb = null;

    const vbAttr = svg.getAttribute('viewBox');
    if (vbAttr) {
      const parts = vbAttr.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts.every((n) => isFinite(n))) vb = parts;
    }

    const bbox = renderAndGetBBox(svg);

    if (!vb) {
      const wAttr = (svg.getAttribute('width') || '').trim();
      const hAttr = (svg.getAttribute('height') || '').trim();
      const plain = (s) => /^\d*\.?\d+(px)?$/i.test(s);
      if (plain(wAttr) && plain(hAttr)) {
        const w = parseFloat(wAttr);
        const h = parseFloat(hAttr);
        if (w > 0 && h > 0) vb = [0, 0, w, h];
      }
    }

    if (!vb) {
      if (!(bbox.width > 0 && bbox.height > 0)) {
        throw new Error(t('svErrSize'));
      }
      vb = [bbox.x, bbox.y, bbox.width, bbox.height];
    }

    if (!(bbox.width > 0 && bbox.height > 0)) {
      throw new Error(t('svErrEmpty'));
    }

    return { vb, bbox };
  }

  function processSvgText(svgText, ratio, addRect) {
    const svg = parseSvg(svgText);
    const { vb, bbox } = analyzeSvg(svg);

    const vbX = vb[0], vbY = vb[1], vbW = vb[2], vbH = vb[3];
    if (!(vbW > 0 && vbH > 0)) throw new Error(t('svErrViewBox'));

    const targetW = vbW * ratio;
    const targetH = vbH * ratio;
    const scale = Math.min(targetW / bbox.width, targetH / bbox.height);

    const cx = vbX + vbW / 2;
    const cy = vbY + vbH / 2;
    const tx = cx - scale * (bbox.x + bbox.width / 2);
    const ty = cy - scale * (bbox.y + bbox.height / 2);

    const transform = 'translate(' + fmt(tx) + ' ' + fmt(ty) + ') scale(' + fmt(scale, 5) + ')';

    const newSvg = document.createElementNS(SVG_NS, 'svg');
    for (const attr of svg.attributes) {
      if (attr.name === 'viewBox' || attr.name === 'xmlns') continue;
      newSvg.setAttribute(attr.name, attr.value);
    }
    newSvg.setAttribute('viewBox', vb.map((n) => fmt(n, 3)).join(' '));
    if (!newSvg.getAttribute('xmlns')) {
      newSvg.setAttribute('xmlns', SVG_NS);
    }

    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('transform', transform);

    for (const child of Array.from(svg.childNodes)) {
      if (child.nodeType === 1) {
        const tag = child.nodeName.toLowerCase();
        const clone = child.cloneNode(true);
        if (RESOURCE_TAGS.has(tag)) {
          newSvg.appendChild(clone);
        } else {
          g.appendChild(clone);
        }
      } else if (child.nodeType === 8) {
        newSvg.appendChild(child.cloneNode(false));
      } else if (child.nodeType === 3 && child.nodeValue.trim()) {
        g.appendChild(child.cloneNode(false));
      }
    }

    if (addRect) {
      const rect = document.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', fmt(cx - targetW / 2));
      rect.setAttribute('y', fmt(cy - targetH / 2));
      rect.setAttribute('width', fmt(targetW));
      rect.setAttribute('height', fmt(targetH));
      rect.setAttribute('fill', 'none');
      rect.setAttribute('stroke', 'none');
      rect.setAttribute('pointer-events', 'none');
      rect.setAttribute('aria-hidden', 'true');
      newSvg.insertBefore(rect, newSvg.firstChild);
    }

    newSvg.appendChild(g);

    let out = new XMLSerializer().serializeToString(newSvg);
    out = out.replace(/></g, '>\n<');

    return { svg: out };
  }

  /* ---------- 结果管理 ---------- */

  function addResult(name, inputSvg) {
    const ratio = getRatio();
    const addRect = addRectInput.checked;
    const item = {
      id: Math.random().toString(36).slice(2),
      name: name,
      inputSvg: inputSvg,
      output: '',
      ok: false,
      error: ''
    };
    try {
      item.output = processSvgText(inputSvg, ratio, addRect).svg;
      item.ok = true;
    } catch (e) {
      item.ok = false;
      item.error = e.message || String(e);
    }
    state.results.push(item);
    renderResults();
  }

  function reprocessAll() {
    const ratio = getRatio();
    const addRect = addRectInput.checked;
    for (const item of state.results) {
      try {
        item.output = processSvgText(item.inputSvg, ratio, addRect).svg;
        item.ok = true;
        item.error = '';
      } catch (e) {
        item.ok = false;
        item.error = e.message || String(e);
      }
    }
    renderResults();
  }

  function createSvgImg(svgText) {
    const img = document.createElement('img');
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    activeUrls.push(url);
    img.src = url;
    img.alt = '';
    return img;
  }

  function renderResults() {
    for (const url of activeUrls) URL.revokeObjectURL(url);
    activeUrls = [];
    resultsEl.innerHTML = '';
    for (const item of state.results) resultsEl.appendChild(renderCard(item));
  }

  function renderCard(item) {
    const card = document.createElement('div');
    card.className = 'sv-card';

    const header = document.createElement('div');
    header.className = 'sv-head';

    const nameEl = document.createElement('div');
    nameEl.className = 'sv-name';
    nameEl.textContent = item.name;
    nameEl.title = item.name;
    header.appendChild(nameEl);

    const actions = document.createElement('div');
    actions.className = 'sv-actions';

    if (item.ok) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = t('svCopy');
      copyBtn.addEventListener('click', () => copyText(item.output));
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.textContent = t('svDownload');
      dlBtn.addEventListener('click', () => downloadSvg(item.name, item.output));
      actions.appendChild(copyBtn);
      actions.appendChild(dlBtn);
    }
    header.appendChild(actions);
    card.appendChild(header);

    if (!item.ok) {
      const st = document.createElement('div');
      st.className = 'status err';
      st.textContent = t('svFailed', item.error);
      card.appendChild(st);
      return card;
    }

    const body = document.createElement('div');
    body.className = 'sv-body';

    [[t('svOriginal'), item.inputSvg], [t('svAfter'), item.output]].forEach(([label, svg]) => {
      const pane = document.createElement('div');
      pane.className = 'sv-pane';
      const lab = document.createElement('div');
      lab.className = 'sv-label';
      lab.textContent = label;
      const sim = document.createElement('div');
      sim.className = 'sv-sim';
      sim.appendChild(createSvgImg(svg));
      pane.appendChild(lab);
      pane.appendChild(sim);
      body.appendChild(pane);
    });
    card.appendChild(body);

    const code = document.createElement('div');
    code.className = 'sv-code';
    code.textContent = item.output;
    card.appendChild(code);

    return card;
  }

  /* ---------- 复制 / 下载 ---------- */

  function showToast(msg) {
    const toast = $('svToast');
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 1600);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(t('svCopied')),
        () => fallbackCopy(text)
      );
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(t('svCopied'));
    } catch (e) {
      showToast(t('svCopyFail'));
    }
    document.body.removeChild(ta);
  }

  function downloadSvg(name, text) {
    const base = String(name).replace(/\.svg$/i, '') || 'icon';
    const blob = new Blob([text], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = base + '.safe.svg';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------- 输入处理 ---------- */

  function extractSvgBlocks(text) {
    const re = /<svg\b[\s\S]*?<\/svg>/gi;
    const matches = text.match(re);
    return matches ? matches.map((s) => s.trim()) : [];
  }

  function handleFiles(files) {
    const arr = Array.from(files).filter((f) => /\.svg$/i.test(f.name) || f.type === 'image/svg+xml');
    if (arr.length === 0) return;

    let remaining = arr.length;
    arr.forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        addResult(file.name, String(reader.result));
        if (--remaining === 0) setStatus(t('svLoaded', arr.length), 'ok');
      };
      reader.onerror = () => {
        addResult(file.name, '');
        if (--remaining === 0) setStatus(t('svLoaded', arr.length), 'ok');
      };
      reader.readAsText(file);
    });
  }

  /* ---------- 事件绑定 ---------- */

  $('svDrop').addEventListener('click', () => $('svFile').click());

  $('svFile').addEventListener('change', (e) => {
    handleFiles(e.target.files);
    e.target.value = '';
  });

  const dz = $('svDrop');
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add('over');
  }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.remove('over');
  }));
  dz.addEventListener('drop', (e) => {
    handleFiles(e.dataTransfer.files);
  });

  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (document.body.dataset.tool !== 'svg') return;
    if (dz.contains(e.target)) return;
    handleFiles(e.dataTransfer.files);
  });

  $('svProcessPaste').addEventListener('click', () => {
    const text = $('svPasteArea').value.trim();
    if (!text) return;
    const blocks = extractSvgBlocks(text);
    if (blocks.length === 0) {
      setStatus(t('svNoBlocks'), 'err');
      return;
    }
    blocks.forEach((svgText, i) => {
      addResult(blocks.length > 1 ? t('svPasteNameN', i + 1) : t('svPasteName'), svgText);
    });
    $('svPasteArea').value = '';
    setStatus(t('svLoaded', blocks.length), 'ok');
  });

  $('svClear').addEventListener('click', () => {
    state.results = [];
    renderResults();
    setStatus('');
  });

  $('svCopyAll').addEventListener('click', () => {
    const parts = state.results.filter((r) => r.ok).map((r) => r.output);
    if (parts.length === 0) {
      showToast(t('svNothingToCopy'));
      return;
    }
    copyText(parts.join('\n\n'));
  });

  ratioInput.addEventListener('input', () => {
    ratioValue.textContent = parseFloat(ratioInput.value).toFixed(1) + '%';
    clearTimeout(ratioTimer);
    ratioTimer = setTimeout(reprocessAll, 200);
  });

  addRectInput.addEventListener('change', reprocessAll);

})();
