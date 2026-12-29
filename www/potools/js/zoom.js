'use strict';

/* 公共图片缩放查看：桌面滚轮缩放、缩放后鼠标/单指拖拽平移、双指捏合缩放、双击复位 */
function createZoom(opts) {
  const viewport = opts.viewport;
  const target = opts.target;
  const canZoom = opts.canZoom || function () { return true; };
  const min = opts.min ?? 1;
  const max = opts.max ?? 8;
  const mobileBreakpoint = opts.mobileBreakpoint ?? 700;

  let zoom = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startTx = 0;
  let startTy = 0;
  const touches = new Map();
  let pinch = null;

  function apply() {
    target.classList.toggle('zoomed', zoom > min);
    target.style.transform = (zoom === 1 && tx === 0 && ty === 0)
      ? ''
      : 'translate(' + tx + 'px,' + ty + 'px) scale(' + zoom + ')';
  }

  function stopDrag() {
    dragging = false;
    target.classList.remove('dragging');
  }

  function reset() {
    zoom = 1;
    tx = 0;
    ty = 0;
    pinch = null;
    touches.clear();
    stopDrag();
    apply();
  }

  function zoomAt(clientX, clientY, nextZoom) {
    const r = target.getBoundingClientRect();
    if (!r.width || !r.height) return;
    nextZoom = Math.max(min, Math.min(max, nextZoom));
    if (nextZoom === min) {
      reset();
      return;
    }
    const baseX = r.left - tx;
    const baseY = r.top - ty;
    const localX = (clientX - r.left) / zoom;
    const localY = (clientY - r.top) / zoom;
    zoom = nextZoom;
    tx = clientX - baseX - zoom * localX;
    ty = clientY - baseY - zoom * localY;
    apply();
  }

  function startDrag(x, y) {
    dragging = true;
    startX = x;
    startY = y;
    startTx = tx;
    startTy = ty;
    target.classList.add('dragging');
  }

  function touchPair() {
    const it = touches.values();
    return [it.next().value, it.next().value];
  }

  function beginPinch() {
    const pair = touchPair();
    const a = pair[0], b = pair[1];
    if (!a || !b) return;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    const r = target.getBoundingClientRect();
    const baseX = r.left - tx;
    const baseY = r.top - ty;
    pinch = {
      dist,
      zoom,
      baseX,
      baseY,
      localX: (midX - baseX - tx) / zoom,
      localY: (midY - baseY - ty) / zoom,
    };
    dragging = false;
    target.classList.add('dragging');
  }

  function updatePinch() {
    if (!pinch || touches.size < 2) return;
    const pair = touchPair();
    const a = pair[0], b = pair[1];
    if (!a || !b) return;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    const nz = Math.max(min, Math.min(max, pinch.zoom * dist / pinch.dist));
    if (nz === min) {
      zoom = min;
      tx = 0;
      ty = 0;
      apply();
      return;
    }
    zoom = nz;
    tx = midX - pinch.baseX - zoom * pinch.localX;
    ty = midY - pinch.baseY - zoom * pinch.localY;
    apply();
  }

  /* ---------- 滚轮缩放 ---------- */
  viewport.addEventListener('wheel', function (e) {
    if (innerWidth <= mobileBreakpoint || !canZoom()) return;
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, zoom * Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  /* ---------- 鼠标拖拽 / 触屏单指拖拽 / 双指捏合 ---------- */
  target.addEventListener('pointerdown', function (e) {
    if (!canZoom()) return;
    if (e.pointerType === 'touch') {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (target.setPointerCapture) target.setPointerCapture(e.pointerId);
      if (touches.size === 1) {
        if (zoom > min) startDrag(e.clientX, e.clientY);
      } else if (touches.size === 2) {
        beginPinch();
      }
      e.preventDefault();
      return;
    }
    if (e.button !== 0 || zoom <= min) return;
    startDrag(e.clientX, e.clientY);
    if (target.setPointerCapture) target.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  target.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch') {
      const p = touches.get(e.pointerId);
      if (!p) return;
      p.x = e.clientX;
      p.y = e.clientY;
      if (touches.size >= 2) {
        updatePinch();
      } else if (dragging) {
        tx = startTx + (p.x - startX);
        ty = startTy + (p.y - startY);
        apply();
      }
      return;
    }
    if (!dragging) return;
    tx = startTx + (e.clientX - startX);
    ty = startTy + (e.clientY - startY);
    apply();
  });

  function endPointer(e) {
    if (e.pointerType === 'touch') {
      if (!touches.has(e.pointerId)) return;
      touches.delete(e.pointerId);
      if (e && target.hasPointerCapture && target.hasPointerCapture(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
      }
      if (touches.size >= 2) {
        beginPinch();
      } else if (touches.size === 1) {
        pinch = null;
        const p = touches.values().next().value;
        if (zoom > min) startDrag(p.x, p.y);
        else stopDrag();
      } else {
        pinch = null;
        stopDrag();
      }
      return;
    }
    stopDrag();
    if (e && target.hasPointerCapture && target.hasPointerCapture(e.pointerId)) {
      target.releasePointerCapture(e.pointerId);
    }
  }
  target.addEventListener('pointerup', endPointer);
  target.addEventListener('pointercancel', endPointer);
  target.addEventListener('lostpointercapture', endPointer);

  target.addEventListener('dblclick', reset);
  addEventListener('resize', function () {
    if (innerWidth <= mobileBreakpoint) reset();
  });

  return { reset: reset, getZoom: function () { return zoom; } };
}
