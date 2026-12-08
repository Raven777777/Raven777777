(() => {
  'use strict';

  const { CONFIG, state, el } = window.RoomEQ;

  const ChartRenderer = {
    PAD: { top: 18, right: 20, bottom: 30, left: 42 },

    draw() {
      const canvas = el.freqCanvas;
      const wrapper = el.canvasWrapper;
      const dpr = window.devicePixelRatio || 1;
      const width = wrapper.clientWidth;
      const height = wrapper.clientHeight;
      if (width <= 0 || height <= 0) return;

      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }

      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.scale(dpr, dpr);

      const { top, right, bottom, left } = this.PAD;
      const plotW = width - left - right;
      const plotH = height - top - bottom;

      ctx.fillStyle = CONFIG.COLORS.wellBg;
      ctx.fillRect(0, 0, width, height);

      const minDb = -20, maxDb = 20;
      const freqToX = (f) => left + (Math.log10(f / CONFIG.MIN_FREQ) / Math.log10(CONFIG.MAX_FREQ / CONFIG.MIN_FREQ)) * plotW;
      const dbToY = (db) => top + ((maxDb - Math.max(minDb, Math.min(maxDb, db))) / (maxDb - minDb)) * plotH;

      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';

      for (let db = minDb; db <= maxDb; db += 5) {
        const y = Math.round(dbToY(db)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(left + plotW, y);
        ctx.strokeStyle = db === 0 ? CONFIG.COLORS.gridZero : CONFIG.COLORS.gridMinor;
        ctx.lineWidth = db === 0 ? 1.2 : 1;
        ctx.stroke();

        ctx.fillStyle = db === 0 ? CONFIG.COLORS.axisZeroText : CONFIG.COLORS.axisText;
        ctx.fillText(`${db > 0 ? '+' : ''}${db}`, left - 8, y);
      }

      const gridFreqs = [20, 30, 40, 50, 60, 80, 100, 150, 200, 300, 400, 500, 800, 1000, 2000, 3000, 5000, 8000, 10000, 15000, 20000];
      const labelFreqs = new Set([20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]);

      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';

      gridFreqs.forEach(f => {
        const x = Math.round(freqToX(f)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, top);
        ctx.lineTo(x, top + plotH);
        ctx.strokeStyle = labelFreqs.has(f) ? CONFIG.COLORS.gridMajor : CONFIG.COLORS.gridMinor;
        ctx.lineWidth = 1;
        ctx.stroke();

        if (labelFreqs.has(f)) {
          ctx.fillStyle = CONFIG.COLORS.axisText;
          ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, top + plotH + 8);
        }
      });

      const cfgMin = parseFloat(el.cfgMinFreq.value) || 25;
      const cfgMax = parseFloat(el.cfgMaxFreq.value) || 500;
      const xStart = Math.max(left, freqToX(cfgMin));
      const xEnd = Math.min(left + plotW, freqToX(cfgMax));
      if (xEnd > xStart) {
        ctx.fillStyle = CONFIG.COLORS.activeBandFill;
        ctx.fillRect(xStart, top, xEnd - xStart, plotH);
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, plotW, plotH);
      ctx.clip();

      const strokeCurve = (dataArr, color, lineWidth, dash = []) => {
        if (!dataArr || dataArr.length === 0) return;
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash(dash);
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = 'round';
        for (let i = 0; i < CONFIG.NUM_POINTS; i++) {
          const x = freqToX(state.freqs[i]);
          const y = dbToY(dataArr[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };

      if (el.chkShowTarget.checked && state.targetDb.length > 0) {
        strokeCurve(state.targetDb, CONFIG.COLORS.target, 1.8, [5, 4]);
      }
      if (el.chkShowMeasured.checked && state.measuredDb) {
        strokeCurve(state.measuredDb, CONFIG.COLORS.measured, 1.9);
      }
      if (el.chkShowPredicted.checked && state.predictedDb) {
        strokeCurve(state.predictedDb, CONFIG.COLORS.predicted, 2.2);
      }

      if (state.peqFilters && state.predictedDb) {
        state.peqFilters.forEach(flt => {
          const x = freqToX(flt.fc);
          let bestI = 0, minD = Infinity;
          for (let i = 0; i < CONFIG.NUM_POINTS; i++) {
            const d = Math.abs(state.freqs[i] - flt.fc);
            if (d < minD) { minD = d; bestI = i; }
          }
          const y = dbToY(state.predictedDb[bestI]);
          ctx.beginPath();
          ctx.rect(x - 2.5, y - 2.5, 5, 5);
          ctx.fillStyle = CONFIG.COLORS.predicted;
          ctx.fill();
          ctx.strokeStyle = CONFIG.COLORS.wellBg;
          ctx.lineWidth = 1;
          ctx.stroke();
        });
      }

      if (state.hoverIndex >= 0 && state.hoverIndex < CONFIG.NUM_POINTS) {
        const idx = state.hoverIndex;
        const hx = Math.round(freqToX(state.freqs[idx])) + 0.5;
        ctx.beginPath();
        ctx.moveTo(hx, top);
        ctx.lineTo(hx, top + plotH);
        ctx.strokeStyle = CONFIG.COLORS.crosshair;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.stroke();
        ctx.setLineDash([]);

        if (state.measuredDb) {
          ctx.beginPath();
          ctx.arc(hx, dbToY(state.measuredDb[idx]), 3.5, 0, Math.PI * 2);
          ctx.fillStyle = CONFIG.COLORS.measured;
          ctx.fill();
        }
        if (state.predictedDb) {
          ctx.beginPath();
          ctx.arc(hx, dbToY(state.predictedDb[idx]), 3.5, 0, Math.PI * 2);
          ctx.fillStyle = CONFIG.COLORS.predicted;
          ctx.fill();
        }
      }

      ctx.restore();
      ctx.restore();
    }
  };


  window.RoomEQ.ChartRenderer = ChartRenderer;
})();
