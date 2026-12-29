(() => {
  'use strict';

  const { CONFIG, AcousticDSP, state, el, cacheDomElements, getAudioContext, showToast, copyTextToClipboard, triggerDownload, ChartRenderer, AuditionEngine } = window.RoomEQ;

  const AppController = {
    getSolverConfig() {
      const fs = state.sampleRate || 48000;
      const maxUsableFreq = Math.max(30, fs * 0.45);
      const rawMin = parseFloat(el.cfgMinFreq.value);
      const minFreq = Math.min(maxUsableFreq - 1, Math.max(15, Number.isFinite(rawMin) ? rawMin : 25));
      const rawMax = parseFloat(el.cfgMaxFreq.value) || 500;
      const maxFreq = Math.max(minFreq + 1, Math.min(maxUsableFreq, rawMax));
      const maxFilters = Math.min(12, Math.max(1, parseInt(el.cfgFilterCount.value, 10) || 8));
      const rawBoost = parseFloat(el.cfgMaxBoost.value);
      const maxBoost = Number.isFinite(rawBoost) ? Math.max(0, Math.min(6, rawBoost)) : 0;
      const rawCut = parseFloat(el.cfgMaxCut.value);
      const maxCut = Number.isFinite(rawCut) ? Math.max(0, Math.min(24, Math.abs(rawCut))) : 12;
      const rawQ = parseFloat(el.cfgMaxQ.value);
      const maxQ = Number.isFinite(rawQ) ? Math.max(0.7, Math.min(15, rawQ)) : 8.0;

      return { minFreq, maxFreq, maxFilters, maxBoost, maxCut, maxQ, sampleRate: fs };
    },

    recalculatePEQ() {
      state.targetDb = AcousticDSP.interpolateTargetCurve(state.freqs, CONFIG.CONTROL_FREQS, state.controlGains);

      if (!state.measuredDb) {
        ChartRenderer.draw();
        return;
      }

      const cfg = this.getSolverConfig();
      const { filters, predictedDb } = AcousticDSP.solvePEQ({
        freqs: state.freqs,
        measuredDb: state.measuredDb,
        targetDb: state.targetDb,
        ...cfg
      });

      state.peqFilters = filters;
      state.predictedDb = predictedDb;

      const metrics = AcousticDSP.computeMetrics(
        state.freqs, state.measuredDb, state.targetDb, state.predictedDb, cfg.minFreq, cfg.maxFreq
      );
      el.statBeforeRmse.textContent = `${metrics.rmseBefore.toFixed(2)} dB`;
      el.statAfterRmse.textContent = `${metrics.rmseAfter.toFixed(2)} dB`;
      el.statImprovement.textContent = `${metrics.improvementPct > 0 ? '+' : ''}${metrics.improvementPct.toFixed(0)} %`;

      this.renderPEQTable();
      ChartRenderer.draw();
      AuditionEngine.syncFilters();
    },

    updateProcessedMeasured() {
      if (!state.rawMeasuredDb) return;
      state.measuredDb = AcousticDSP.smoothAndNormalize(
        state.rawMeasuredDb,
        state.freqs,
        el.selSmoothing.value,
        el.selNormFreq.value
      );
      this.recalculatePEQ();
    },

    async analyzeAudioBuffers(options = {}) {
      if (!state.responseBuffer) return;
      el.audioStatusBadge.textContent = 'DECONVOLVING...';
      await new Promise(r => setTimeout(r, 20));

      try {
        const result = await AcousticDSP.deconvolveResponse({
          responseBuffer: state.responseBuffer,
          stimulusBuffer: state.stimulusBuffer,
          channelMode: el.selMeasureChannel.value,
          freqs: state.freqs,
          autoAlign: options.autoAlign !== false
        });

        state.sampleRate = result.sampleRate;
        state.rawMeasuredDb = result.rawDb;
        el.emptyOverlay.classList.add('hidden');
        el.audioStatusBadge.textContent = result.usedDeconvolution ? 'DECONV OK' : 'FAST ESTIMATE';

        const align = result.alignment;
        if (align && state.responseBuffer) {
          const rb = state.responseBuffer;
          const alignText = align.aligned
            ? ` · 自动对齐 +${align.latencyMs.toFixed(0)} ms`
            : ' · 起音匹配较弱';
          el.subResponse.textContent = `${rb.sampleRate} Hz · ${rb.duration.toFixed(1)}s · ${rb.numberOfChannels}ch${alignText}`;
        }

        this.updateProcessedMeasured();
        showToast(
          result.usedDeconvolution
            ? (align && align.aligned ? `反卷积频响提取成功 · 自动对齐 +${align.latencyMs.toFixed(0)} ms` : '反卷积频响提取成功')
            : '快速频响估算完成；建议补充参考扫频 WAV',
          result.usedDeconvolution ? 'success' : 'warning'
        );
      } catch (err) {
        console.error(err);
        state.rawMeasuredDb = null;
        state.measuredDb = null;
        state.predictedDb = null;
        state.peqFilters = [];
        el.statBeforeRmse.textContent = '-- dB';
        el.statAfterRmse.textContent = '-- dB';
        el.statImprovement.textContent = '-- %';
        el.emptyOverlay.classList.remove('hidden');
        this.renderPEQTable();
        ChartRenderer.draw();
        AuditionEngine.syncFilters();
        el.audioStatusBadge.textContent = 'ERROR';
        showToast(err.message || '音频解析失败，请检查 WAV 文件', 'error');
      }
    },

    renderPEQTable() {
      if (!state.peqFilters || state.peqFilters.length === 0) {
        const msg = state.measuredDb
          ? '当前范围内已贴合目标曲线，无需额外滤波器。'
          : '暂无数据，请先导入音频或加载示例';
        el.peqTableBody.innerHTML = `<tr><td colspan="6" class="py-5 text-center text-inkMuted font-sans text-xs">${msg}</td></tr>`;
        return;
      }

      el.peqTableBody.innerHTML = state.peqFilters.map((f, idx) => {
        const isCut = f.gain < 0;
        const badgeClass = isCut
          ? 'bg-cyanScope/10 text-cyanScope border-cyanScope/40'
          : 'bg-braun/10 text-braun border-braun/40';
        const desc = isCut
          ? (f.q >= 3.5 ? '消除窄带驻波峰' : '平滑宽频能量凸起')
          : '补偿频响凹陷';

        return `
          <tr class="hover:bg-panel/70 transition">
            <td class="py-2 px-3 text-inkDim">#${idx + 1}</td>
            <td class="py-2 px-3 text-inkMuted">PK</td>
            <td class="py-2 px-3 font-semibold text-ink">${f.fc.toFixed(1)} Hz</td>
            <td class="py-2 px-3">
              <span class="px-1.5 py-0.5 rounded-[2px] border ${badgeClass}">
                ${f.gain > 0 ? '+' : ''}${f.gain.toFixed(1)} dB
              </span>
            </td>
            <td class="py-2 px-3 text-inkMuted">${f.q.toFixed(2)}</td>
            <td class="py-2 px-3 text-right font-sans text-[11px] text-inkMuted">${desc}</td>
          </tr>
        `;
      }).join('');
    },

    renderTargetSliders() {
      el.targetSlidersContainer.innerHTML = CONFIG.CONTROL_FREQS.map((freq, idx) => {
        const val = state.controlGains[idx];
        const label = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
        const valColor = val > 0 ? 'text-braun' : val < 0 ? 'text-cyanScope' : 'text-inkMuted';
        return `
          <div class="flex flex-col items-center bg-panel rounded-[2px] py-1.5 px-0.5 border border-hairline">
            <span id="val-ctrl-${idx}" class="text-[10px] font-mono tabular-nums ${valColor} mb-1">
              ${val > 0 ? '+' : ''}${val.toFixed(1)}
            </span>
            <input type="range" min="-10" max="10" step="0.1" value="${val}" data-idx="${idx}"
              class="v-slider" title="${freq} Hz" />
            <span class="text-[9px] font-mono text-inkDim mt-1">${label}</span>
          </div>
        `;
      }).join('');
    },

    setActivePresetButton(activeBtn) {
      document.querySelectorAll('.preset-btn').forEach(btn => {
        const isTarget = btn === activeBtn;
        btn.classList.toggle('border-braun', isTarget);
        btn.classList.toggle('bg-braun/10', isTarget);
        btn.classList.toggle('text-ink', isTarget);
        btn.classList.toggle('border-hairline', !isTarget);
        btn.classList.toggle('bg-well', !isTarget);
        btn.classList.toggle('text-inkMuted', !isTarget);
      });
    },

    loadDemoMeasurement() {
      state.responseBuffer = null;
      state.stimulusBuffer = null;
      el.labelStimulus.innerHTML = `原始激励 WAV <span class="text-inkDim font-mono text-[10px]">OPT</span>`;
      el.subStimulus.textContent = '用于反卷积；缺省时仅作快速估算';
      el.btnClearStimulus.classList.add('hidden');
      el.inputResponse.value = '';
      el.inputStimulus.value = '';

      state.sampleRate = 48000;
      state.rawMeasuredDb = state.freqs.map(f => {
        const lowRoll = f < 42 ? -24 * Math.log2(42 / f) : 0;
        const mode1 = 9.5 * Math.exp(-Math.pow((f - 54) / 6.5, 2));
        const dip1  = -6.5 * Math.exp(-Math.pow((f - 88) / 9.0, 2));
        const mode2 = 6.2 * Math.exp(-Math.pow((f - 128) / 14.0, 2));
        const mode3 = 3.8 * Math.exp(-Math.pow((f - 245) / 28.0, 2));
        const highTilt = f > 1000 ? -0.85 * Math.log2(f / 1000) : 0;
        const ripple = 0.8 * Math.sin(Math.log2(f) * 9.5) + 0.4 * Math.cos(Math.log2(f) * 21);
        return lowRoll + mode1 + dip1 + mode2 + mode3 + highTilt + ripple;
      });

      el.emptyOverlay.classList.add('hidden');
      el.audioStatusBadge.textContent = 'DEMO (54Hz / 128Hz)';
      el.labelResponse.innerHTML = `demo_living_room.wav <span class="text-braun font-mono text-[10px]">[DEMO]</span>`;
      el.subResponse.textContent = '模拟客厅书架箱听音位频响';

      this.updateProcessedMeasured();
      showToast('已加载房间驻波示例数据', 'info');
    },

    async handleAudioFileUpload(file, role) {
      if (!file) return;
      try {
        const arrayBuf = await file.arrayBuffer();
        const decoded = await getAudioContext().decodeAudioData(arrayBuf);
        if (role === 'response') {
          state.responseBuffer = decoded;
          el.labelResponse.textContent = file.name;
          el.subResponse.textContent = `${decoded.sampleRate} Hz · ${decoded.duration.toFixed(1)}s · ${decoded.numberOfChannels}ch`;
          await this.analyzeAudioBuffers();
        } else {
          state.stimulusBuffer = decoded;
          el.labelStimulus.textContent = file.name;
          el.subStimulus.textContent = `参考激励 · ${decoded.sampleRate} Hz · ${decoded.duration.toFixed(1)}s`;
          el.btnClearStimulus.classList.remove('hidden');
          if (state.responseBuffer) await this.analyzeAudioBuffers();
          else showToast('已加载原始激励 WAV，请继续导入现场录音 WAV', 'info');
        }
      } catch (err) {
        console.error(err);
        showToast(`无法解码 "${file.name}"，请确认是否为标准 WAV`, 'error');
      }
    },

    bindDropZone(zone, input, role) {
      input.addEventListener('change', (e) => {
        if (e.target.files?.[0]) this.handleAudioFileUpload(e.target.files[0], role);
      });
      zone.addEventListener('dragover', (e) => {
        e.preventDefault();
        zone.classList.add('border-cyanScope');
      });
      zone.addEventListener('dragleave', () => zone.classList.remove('border-cyanScope'));
      zone.addEventListener('drop', (e) => {
        e.preventDefault();
        zone.classList.remove('border-cyanScope');
        if (e.dataTransfer.files?.[0]) this.handleAudioFileUpload(e.dataTransfer.files[0], role);
      });
    },

    bindEvents() {
      // 01. 扫频发生器
      const invalidateSweep = () => {
        if (!state.generatedSweep) return;
        state.generatedSweep = null;
        el.btnDownloadSweep.disabled = true;
        el.btnUseSweepStimulus.disabled = true;
        el.sweepStatus.textContent = 'PARAMS CHANGED: 请重新生成扫频后再下载或设为参考激励';
      };

      [el.sweepStartFreq, el.sweepEndFreq, el.sweepDuration, el.sweepSampleRate].forEach(node => {
        node.addEventListener('change', invalidateSweep);
      });
      el.sweepLevel.addEventListener('input', () => {
        el.sweepLevelValue.textContent = `${el.sweepLevel.value} dB`;
        invalidateSweep();
      });

      el.btnGenerateSweep.addEventListener('click', () => {
        state.generatedSweep = null;
        el.btnDownloadSweep.disabled = true;
        el.btnUseSweepStimulus.disabled = true;
        try {
          const sweep = AcousticDSP.generateLogSweepSignal({
            startFreq: Number(el.sweepStartFreq.value),
            endFreq: Number(el.sweepEndFreq.value),
            duration: Number(el.sweepDuration.value),
            sampleRate: Number(el.sweepSampleRate.value),
            levelDb: Number(el.sweepLevel.value)
          });
          state.generatedSweep = sweep;
          el.btnDownloadSweep.disabled = false;
          el.btnUseSweepStimulus.disabled = false;
          el.sweepStatus.textContent = `READY: ${sweep.startFreq}–${sweep.endFreq} Hz · ${sweep.duration}s · ${sweep.sampleRate / 1000} kHz · ${sweep.levelDb} dBFS`;
          showToast('对数扫频已生成', 'success');
        } catch (err) {
          showToast(err.message || '扫频生成失败', 'error');
        }
      });

      el.btnDownloadSweep.addEventListener('click', () => {
        if (!state.generatedSweep) return;
        const s = state.generatedSweep;
        triggerDownload(AcousticDSP.encodeMonoPcm16Wav(s.samples, s.sampleRate), s.filename);
        showToast('扫频 WAV 已下载', 'success');
      });

      el.btnUseSweepStimulus.addEventListener('click', () => {
        const sweep = state.generatedSweep;
        if (!sweep) return showToast('请先生成扫频信号', 'warning');
        const samples = sweep.samples;
        state.stimulusBuffer = {
          sampleRate: sweep.sampleRate,
          numberOfChannels: 1,
          length: samples.length,
          duration: samples.length / sweep.sampleRate,
          getChannelData: (ch) => {
            if (ch !== 0) throw new RangeError('扫频信号只有一个声道');
            return samples;
          }
        };
        el.labelStimulus.textContent = sweep.filename;
        el.subStimulus.textContent = `GENERATED REF · ${sweep.sampleRate} Hz · 1CH`;
        el.btnClearStimulus.classList.remove('hidden');
        if (state.responseBuffer) this.analyzeAudioBuffers();
        else showToast('已设为参考激励；录制完成后导入测量 WAV', 'success');
      });

      // 02. 导入与预处理
      this.bindDropZone(el.dropResponse, el.inputResponse, 'response');
      this.bindDropZone(el.dropStimulus, el.inputStimulus, 'stimulus');

      el.btnClearStimulus.addEventListener('click', (e) => {
        e.stopPropagation();
        state.stimulusBuffer = null;
        el.inputStimulus.value = '';
        el.labelStimulus.innerHTML = `原始激励 WAV <span class="text-inkDim font-mono text-[10px]">OPT</span>`;
        el.subStimulus.textContent = '用于反卷积；缺省时仅作快速估算';
        el.btnClearStimulus.classList.add('hidden');
        if (state.responseBuffer) this.analyzeAudioBuffers();
      });

      el.selMeasureChannel.addEventListener('change', () => {
        if (state.responseBuffer) this.analyzeAudioBuffers();
      });
      [el.selSmoothing, el.selNormFreq].forEach(node => {
        node.addEventListener('change', () => this.updateProcessedMeasured());
      });

      // 03. 目标曲线与推子（事件委托）
      el.btnToggleSliders.addEventListener('click', () => {
        const isHidden = el.slidersDrawer.classList.toggle('hidden');
        el.iconSlidersChevron.classList.toggle('rotate-180', !isHidden);
      });

      el.targetSlidersContainer.addEventListener('input', (e) => {
        if (!e.target.matches('input[type="range"]')) return;
        const idx = parseInt(e.target.dataset.idx, 10);
        const v = parseFloat(e.target.value);
        state.controlGains[idx] = v;

        const valSpan = document.getElementById(`val-ctrl-${idx}`);
        if (valSpan) {
          valSpan.textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
          valSpan.className = `text-[10px] font-mono tabular-nums ${v > 0 ? 'text-braun' : v < 0 ? 'text-cyanScope' : 'text-inkMuted'} mb-1`;
        }

        this.setActivePresetButton(null);
        el.customBadge.classList.remove('hidden');
        this.recalculatePEQ();
      });

      document.querySelectorAll('.preset-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const presetKey = btn.dataset.preset;
          if (!CONFIG.HARMAN_PRESETS[presetKey]) return;
          this.setActivePresetButton(btn);
          el.customBadge.classList.add('hidden');
          state.controlGains = [...CONFIG.HARMAN_PRESETS[presetKey]];
          this.renderTargetSliders();
          this.recalculatePEQ();
        });
      });

      // 04. PEQ 参数限制
      [el.cfgMinFreq, el.cfgMaxFreq, el.cfgFilterCount, el.cfgMaxBoost, el.cfgMaxCut, el.cfgMaxQ].forEach(node => {
        node.addEventListener('change', () => this.recalculatePEQ());
      });
      el.btnRecalcPEQ.addEventListener('click', () => {
        this.recalculatePEQ();
        showToast('已重新求解 PEQ 参数', 'success');
      });

      // 图表开关与交互
      [el.chkShowMeasured, el.chkShowTarget, el.chkShowPredicted].forEach(node => {
        node.addEventListener('change', () => ChartRenderer.draw());
      });

      el.btnLoadDemo.addEventListener('click', () => this.loadDemoMeasurement());
      el.btnEmptyDemo.addEventListener('click', () => this.loadDemoMeasurement());

      // REW TXT 弹窗
      el.btnToggleTxtModal.addEventListener('click', () => {
        el.txtCurveEditor.value = CONFIG.CONTROL_FREQS.map((f, i) => `${f} ${state.controlGains[i].toFixed(1)}`).join('\n');
        el.txtModal.classList.remove('hidden');
      });
      el.btnCloseTxtModal.addEventListener('click', () => el.txtModal.classList.add('hidden'));
      el.btnCopyTargetTxt.addEventListener('click', () => copyTextToClipboard(el.txtCurveEditor.value));
      el.btnApplyTargetTxt.addEventListener('click', () => {
        const parsedByFreq = new Map();
        el.txtCurveEditor.value.split(/\r?\n/).forEach(line => {
          const clean = line.trim();
          if (!clean || clean.startsWith('#') || clean.startsWith('*')) return;
          const parts = clean.split(/[\s,;\t]+/);
          if (parts.length >= 2) {
            const f = Number(parts[0]);
            const g = Number(parts[1]);
            if (Number.isFinite(f) && Number.isFinite(g) && f >= 10 && f <= 25000 && g >= -24 && g <= 24) {
              parsedByFreq.set(f, { f, g });
            }
          }
        });
        const parsed = [...parsedByFreq.values()].sort((a, b) => a.f - b.f);
        if (parsed.length < 2) return showToast('未能解析出有效的“频率 增益”数据行', 'error');

        state.controlGains = CONFIG.CONTROL_FREQS.map(cf => {
          let g = 0;
          if (cf <= parsed[0].f) g = parsed[0].g;
          else if (cf >= parsed[parsed.length - 1].f) g = parsed[parsed.length - 1].g;
          else {
            for (let i = 0; i < parsed.length - 1; i++) {
              if (cf >= parsed[i].f && cf <= parsed[i + 1].f) {
                const t = Math.log10(cf / parsed[i].f) / Math.log10(parsed[i + 1].f / parsed[i].f);
                g = parsed[i].g + t * (parsed[i + 1].g - parsed[i].g);
                break;
              }
            }
          }
          // 与 13 段推子的 -10..10 dB 范围保持一致
          return Number(Math.max(-10, Math.min(10, g)).toFixed(1));
        });

        this.setActivePresetButton(null);
        this.renderTargetSliders();
        this.recalculatePEQ();
        el.txtModal.classList.add('hidden');
        el.customBadge.classList.remove('hidden');
        showToast('已应用自定义目标曲线', 'success');
      });

      // APO 配置导出
      const getApoText = () => {
        const cfg = this.getSolverConfig();
        const peakBoost = AcousticDSP.computeCombinedPeakBoostDb(state.freqs, state.peqFilters, state.sampleRate);
        return AcousticDSP.generateAPOConfigText(state.peqFilters, cfg.minFreq, cfg.maxFreq, peakBoost);
      };

      el.btnCopyAPO.addEventListener('click', () => {
        if (!state.peqFilters.length) return showToast('请先生成 PEQ 参数', 'warning');
        copyTextToClipboard(getApoText());
      });

      el.btnDownloadTxt.addEventListener('click', () => {
        if (!state.peqFilters.length) return showToast('请先生成 PEQ 参数', 'warning');
        const blob = new Blob([getApoText()], { type: 'text/plain;charset=utf-8' });
        triggerDownload(blob, 'harman_peq_filters.txt');
        showToast('已下载 harman_peq_filters.txt', 'success');
      });

      // Canvas 指针十字准星（直接更新缓存节点，避免 innerHTML 抖动）
      const handlePointerMove = (clientX) => {
        const rect = el.freqCanvas.getBoundingClientRect();
        const { left, right } = ChartRenderer.PAD;
        const plotW = rect.width - left - right;
        const relX = clientX - rect.left - left;

        if (relX < 0 || relX > plotW) {
          if (state.hoverIndex !== -1) {
            state.hoverIndex = -1;
            ChartRenderer.draw();
          }
          return;
        }

        const idx = Math.min(CONFIG.NUM_POINTS - 1, Math.max(0, Math.round((relX / plotW) * (CONFIG.NUM_POINTS - 1))));
        state.hoverIndex = idx;

        const f = state.freqs[idx];
        const fmt = (arr) => arr ? `${arr[idx] >= 0 ? '+' : ''}${arr[idx].toFixed(1)}` : '--';

        el.readoutFreq.textContent = f >= 1000 ? `${(f / 1000).toFixed(2)}k` : `${f.toFixed(0)}Hz`;
        el.readoutMeasured.textContent = fmt(state.measuredDb);
        el.readoutTarget.textContent = fmt(state.targetDb.length ? state.targetDb : null);
        el.readoutPredicted.textContent = fmt(state.predictedDb);

        ChartRenderer.draw();
      };

      el.freqCanvas.addEventListener('mousemove', (e) => handlePointerMove(e.clientX));
      el.freqCanvas.addEventListener('mouseleave', () => {
        state.hoverIndex = -1;
        ChartRenderer.draw();
      });
      el.freqCanvas.addEventListener('touchmove', (e) => {
        if (e.touches?.[0]) handlePointerMove(e.touches[0].clientX);
      }, { passive: true });

      window.addEventListener('resize', () => ChartRenderer.draw());
    },

    init() {
      cacheDomElements();
      this.renderTargetSliders();
      state.targetDb = AcousticDSP.interpolateTargetCurve(state.freqs, CONFIG.CONTROL_FREQS, state.controlGains);
      ChartRenderer.draw();
      this.bindEvents();
      AuditionEngine.init();
      if (window.RoomEQ.LiveMeasure) window.RoomEQ.LiveMeasure.init();
    }
  };

  window.RoomEQ.AppController = AppController;
  window.addEventListener('DOMContentLoaded', () => AppController.init());
})();
