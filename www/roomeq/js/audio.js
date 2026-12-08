(() => {
  'use strict';

  const { AcousticDSP, state, el, getAudioContext, showToast } = window.RoomEQ;

  const AuditionEngine = {
    initialized: false,
    isEqActive: false,
    sourceNode: null,
    bypassGain: null,
    eqPreampGain: null,
    eqWetGain: null,
    masterGain: null,
    analyser: null,
    biquadChain: [],
    objectUrl: null,
    animId: null,

    formatTime(sec) {
      if (!isFinite(sec) || sec < 0) return '0:00';
      const m = Math.floor(sec / 60);
      const s = Math.floor(sec % 60);
      return `${m}:${s < 10 ? '0' : ''}${s}`;
    },

    ensureGraph() {
      if (this.initialized) return;
      const ctx = getAudioContext();
      const audioEl = el.auditionAudioEl;

      this.sourceNode = ctx.createMediaElementSource(audioEl);
      this.bypassGain = ctx.createGain();
      this.eqPreampGain = ctx.createGain();
      this.eqWetGain = ctx.createGain();
      this.masterGain = ctx.createGain();
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 64;

      let prevNode = this.eqPreampGain;
      for (let i = 0; i < 12; i++) {
        const bq = ctx.createBiquadFilter();
        bq.type = 'peaking';
        bq.frequency.value = 1000;
        bq.gain.value = 0;
        bq.Q.value = 1.0;
        prevNode.connect(bq);
        this.biquadChain.push(bq);
        prevNode = bq;
      }

      this.sourceNode.connect(this.bypassGain);
      this.bypassGain.connect(this.masterGain);

      this.sourceNode.connect(this.eqPreampGain);
      prevNode.connect(this.eqWetGain);
      this.eqWetGain.connect(this.masterGain);

      this.masterGain.connect(this.analyser);
      this.analyser.connect(ctx.destination);

      this.masterGain.gain.value = parseFloat(el.auditionVolume.value) || 0.85;
      this.initialized = true;

      this.syncFilters();
      this.setMode(this.isEqActive, true);
    },

    syncFilters() {
      if (!this.initialized) return;
      const ctx = getAudioContext();
      const now = ctx.currentTime;
      const filters = state.peqFilters || [];
      const peakBoost = AcousticDSP.computeCombinedPeakBoostDb(state.freqs, filters, state.sampleRate);
      const netPreampDb = el.chkAutoHeadroom.checked ? -peakBoost : 0;
      const preampLinear = Math.pow(10, netPreampDb / 20);

      this.eqPreampGain.gain.setTargetAtTime(preampLinear, now, 0.015);

      for (let i = 0; i < this.biquadChain.length; i++) {
        const bq = this.biquadChain[i];
        if (i < filters.length) {
          bq.frequency.setTargetAtTime(Math.min(filters[i].fc, ctx.sampleRate * 0.45), now, 0.015);
          bq.gain.setTargetAtTime(filters[i].gain, now, 0.015);
          bq.Q.setTargetAtTime(filters[i].q, now, 0.015);
        } else {
          bq.gain.setTargetAtTime(0, now, 0.015);
        }
      }
    },

    setMode(active, immediate = false) {
      this.isEqActive = active;
      if (active) {
        el.btnModeActive.className = 'py-1.5 px-2.5 rounded-[1px] text-[11px] font-mono uppercase tracking-wider transition flex items-center justify-center gap-2 bg-calGreen text-chassis font-semibold';
        el.btnModeBypass.className = 'py-1.5 px-2.5 rounded-[1px] text-[11px] font-mono uppercase tracking-wider transition flex items-center justify-center gap-2 text-inkDim hover:text-ink';
      } else {
        el.btnModeBypass.className = 'py-1.5 px-2.5 rounded-[1px] text-[11px] font-mono uppercase tracking-wider transition flex items-center justify-center gap-2 bg-hairline text-ink font-semibold';
        el.btnModeActive.className = 'py-1.5 px-2.5 rounded-[1px] text-[11px] font-mono uppercase tracking-wider transition flex items-center justify-center gap-2 text-inkDim hover:text-ink';
      }

      if (!this.initialized) return;
      const ctx = getAudioContext();
      const now = ctx.currentTime;
      const tc = immediate ? 0.001 : 0.015;
      this.bypassGain.gain.setTargetAtTime(active ? 0 : 1, now, tc);
      this.eqWetGain.gain.setTargetAtTime(active ? 1 : 0, now, tc);
    },

    startMeter() {
      if (this.animId) cancelAnimationFrame(this.animId);
      const canvas = el.miniMeterCanvas;
      const mCtx = canvas.getContext('2d');
      const dataArr = new Uint8Array(this.analyser.frequencyBinCount);

      const renderMeter = () => {
        this.analyser.getByteFrequencyData(dataArr);
        mCtx.fillStyle = '#181A1D';
        mCtx.fillRect(0, 0, canvas.width, canvas.height);

        const bars = 10;
        const barW = 3, gap = 1.4;
        for (let i = 0; i < bars; i++) {
          const val = dataArr[i] / 255;
          const h = Math.max(2, val * (canvas.height - 4));
          mCtx.fillStyle = this.isEqActive ? '#10B981' : '#8E95A2';
          mCtx.fillRect(2 + i * (barW + gap), canvas.height - 2 - h, barW, h);
        }
        this.animId = requestAnimationFrame(renderMeter);
      };
      renderMeter();
    },

    stopMeter() {
      if (this.animId) {
        cancelAnimationFrame(this.animId);
        this.animId = null;
      }
    },

    loadTrack(file) {
      if (!file) return;
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = URL.createObjectURL(file);
      el.auditionAudioEl.src = this.objectUrl;

      el.labelAudition.textContent = file.name;
      el.subAudition.textContent = state.peqFilters.length
        ? `ACTIVE: ${state.peqFilters.length} PEQ BANDS`
        : 'NO PEQ FILTERS';

      el.btnAuditionPlay.disabled = false;
      el.auditionSeek.disabled = false;

      this.ensureGraph();
      const ctx = getAudioContext();
      if (ctx.state === 'suspended') ctx.resume();

      if (state.peqFilters.length > 0 && !this.isEqActive) {
        this.setMode(true);
      }
      el.auditionAudioEl.play().catch(() => {});
    },

    togglePlay() {
      const audioEl = el.auditionAudioEl;
      if (!audioEl.src) return;
      this.ensureGraph();
      const ctx = getAudioContext();
      if (ctx.state === 'suspended') ctx.resume();
      if (audioEl.paused) audioEl.play().catch(() => {});
      else audioEl.pause();
    },

    init() {
      const audioEl = el.auditionAudioEl;
      el.inputAudition.addEventListener('change', (e) => {
        if (e.target.files?.[0]) this.loadTrack(e.target.files[0]);
      });

      el.dropAudition.addEventListener('dragover', (e) => {
        e.preventDefault();
        el.dropAudition.classList.add('border-braun');
      });
      el.dropAudition.addEventListener('dragleave', () => el.dropAudition.classList.remove('border-braun'));
      el.dropAudition.addEventListener('drop', (e) => {
        e.preventDefault();
        el.dropAudition.classList.remove('border-braun');
        if (e.dataTransfer.files?.[0]) this.loadTrack(e.dataTransfer.files[0]);
      });

      el.btnModeBypass.addEventListener('click', () => this.setMode(false));
      el.btnModeActive.addEventListener('click', () => {
        if (!state.peqFilters.length) showToast('当前尚未生成 PEQ 参数，EQ 后与原声一致', 'warning');
        this.setMode(true);
      });

      el.chkAutoHeadroom.addEventListener('change', () => this.syncFilters());
      el.btnAuditionPlay.addEventListener('click', () => this.togglePlay());

      audioEl.addEventListener('play', () => {
        el.iconPlay.classList.add('hidden');
        el.iconPause.classList.remove('hidden');
        if (this.initialized) this.startMeter();
      });
      audioEl.addEventListener('pause', () => {
        el.iconPlay.classList.remove('hidden');
        el.iconPause.classList.add('hidden');
        this.stopMeter();
      });
      audioEl.addEventListener('ended', () => {
        el.iconPlay.classList.remove('hidden');
        el.iconPause.classList.add('hidden');
        this.stopMeter();
      });
      audioEl.addEventListener('error', () => showToast('浏览器无法解码该试听音频格式', 'error'));

      el.btnAuditionLoop.addEventListener('click', () => {
        audioEl.loop = !audioEl.loop;
        el.btnAuditionLoop.className = audioEl.loop
          ? 'px-2 py-0.5 rounded-[2px] text-[10px] font-mono uppercase border border-calGreen/50 bg-calGreen/10 text-calGreen transition shrink-0'
          : 'px-2 py-0.5 rounded-[2px] text-[10px] font-mono uppercase border border-hairline bg-panel text-inkDim transition shrink-0';
      });

      audioEl.addEventListener('loadedmetadata', () => {
        el.auditionSeek.max = audioEl.duration || 100;
        el.auditionDuration.textContent = this.formatTime(audioEl.duration);
      });
      audioEl.addEventListener('timeupdate', () => {
        el.auditionSeek.value = audioEl.currentTime;
        el.auditionCurrentTime.textContent = this.formatTime(audioEl.currentTime);
      });
      el.auditionSeek.addEventListener('input', () => {
        audioEl.currentTime = parseFloat(el.auditionSeek.value);
      });

      el.auditionVolume.addEventListener('input', () => {
        if (this.masterGain) {
          this.masterGain.gain.setTargetAtTime(parseFloat(el.auditionVolume.value), getAudioContext().currentTime, 0.01);
        }
      });

      window.addEventListener('keydown', (e) => {
        const activeTag = document.activeElement?.tagName;
        if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(activeTag) || document.activeElement?.isContentEditable) return;
        if (e.code === 'Space' && audioEl.src) {
          e.preventDefault();
          this.togglePlay();
        } else if (e.key === 'b' || e.key === 'B') {
          this.setMode(!this.isEqActive);
        }
      });
    }
  };


  window.RoomEQ.AuditionEngine = AuditionEngine;
})();
