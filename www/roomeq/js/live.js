(() => {
  'use strict';

  const { AcousticDSP, state, el, getAudioContext, showToast } = window.RoomEQ;

  const PRE_ROLL_SEC = 0.25;          // 开始播放前先录一小段，确保采集管线已热
  const TAIL_SEC = 1.5;               // 播放结束后继续录制的尾音（房间混响衰减）
  const ALIGN_GUARD_SEC = 0.1;        // 对齐裁剪时在扫频起音前保留的保护余量
  const RESPONSE_TAIL_KEEP_SEC = 1.0; // 对齐裁剪时在扫频缓冲结束后保留的时长
  const MAX_LATENCY_SEC = 4.0;        // 自动对齐搜索的最大延迟
  const MAX_ANALYSIS_RATE = 48000;    // 反卷积 FFT 上限保护（与 MAX_FFT_SIZE 匹配）
  const WORKLET_CHUNK = 4096;
  const MIN_ALIGN_CONFIDENCE = 0.03;

  const WORKLET_SOURCE = `
class RoomEQCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const size = (options && options.processorOptions && options.processorOptions.chunkSize) || 4096;
    this._chunkSize = size;
    this._buf = new Float32Array(size);
    this._pos = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'flush') {
        if (this._pos > 0) {
          const out = this._buf.slice(0, this._pos);
          this._pos = 0;
          this.port.postMessage(out, [out.buffer]);
        }
      }
    };
  }
  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (ch && ch.length > 0) {
      let offset = 0;
      while (offset < ch.length) {
        const fit = Math.min(ch.length - offset, this._chunkSize - this._pos);
        this._buf.set(ch.subarray(offset, offset + fit), this._pos);
        this._pos += fit;
        offset += fit;
        if (this._pos >= this._chunkSize) {
          const out = this._buf;
          this._buf = new Float32Array(this._chunkSize);
          this._pos = 0;
          this.port.postMessage(out, [out.buffer]);
        }
      }
    }
    return true;
  }
}
registerProcessor('roomeq-capture', RoomEQCaptureProcessor);
`;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const LiveMeasure = {
    phase: 'idle', // idle | requesting | preparing | recording | processing
    sessionId: 0,
    ctx: null,
    stream: null,
    micSource: null,
    captureNode: null,
    captureMode: 'none',
    silentGain: null,
    playSource: null,
    workletReady: false,
    workletFailed: false,
    workletUrl: null,
    chunks: [],
    capturedSamples: 0,
    clipped: false,
    sweep: null,
    micInfo: '',
    totalRecordSec: 0,
    playStartPerf: 0,
    timers: [],
    monitorRaf: 0,
    lastStatusPaint: 0,

    isBusy() {
      return this.phase !== 'idle';
    },

    updateButtons() {
      const p = this.phase;
      const busy = this.isBusy();
      const labels = {
        idle: '实时测量',
        requesting: '申请麦克风…',
        preparing: '准备采集…',
        recording: '录制中…',
        processing: '对齐计算中…'
      };
      el.btnLiveMeasure.disabled = busy;
      el.btnLiveMeasure.textContent = labels[p] || labels.idle;
      el.btnLiveCancel.classList.toggle('hidden', !(p === 'requesting' || p === 'preparing' || p === 'recording'));
    },

    setBadge(text) {
      el.liveStatusBadge.textContent = text;
    },

    setStatus(text) {
      el.liveStatus.textContent = text;
    },

    setLevel(db, peak) {
      const pct = Number.isFinite(db) ? Math.max(0, Math.min(100, ((db + 60) / 60) * 100)) : 0;
      el.liveMeterFill.style.width = `${pct}%`;
      const isClip = peak >= 0.99;
      const isWarn = peak >= 0.7;
      el.liveMeterFill.classList.toggle('is-clip', isClip);
      el.liveMeterFill.classList.toggle('is-warn', !isClip && isWarn);
      el.liveLevelText.textContent = Number.isFinite(db) ? `${db.toFixed(0)}` : '-∞';
    },

    releaseGraph() {
      for (const t of this.timers) clearTimeout(t);
      this.timers = [];
      if (this.monitorRaf) {
        cancelAnimationFrame(this.monitorRaf);
        this.monitorRaf = 0;
      }
      if (this.playSource) {
        try { this.playSource.onended = null; this.playSource.stop(); } catch (_) {}
        try { this.playSource.disconnect(); } catch (_) {}
        this.playSource = null;
      }
      if (this.captureNode) {
        try {
          if (this.captureNode.port) this.captureNode.port.onmessage = null;
          if ('onaudioprocess' in this.captureNode) this.captureNode.onaudioprocess = null;
        } catch (_) {}
        try { this.captureNode.disconnect(); } catch (_) {}
        this.captureNode = null;
      }
      if (this.micSource) {
        try { this.micSource.disconnect(); } catch (_) {}
        this.micSource = null;
      }
      if (this.silentGain) {
        try { this.silentGain.disconnect(); } catch (_) {}
        this.silentGain = null;
      }
      if (this.stream) {
        try { this.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        this.stream = null;
      }
      this.captureMode = 'none';
    },

    async buildCaptureGraph(session) {
      const ctx = this.ctx;
      const micSource = ctx.createMediaStreamSource(this.stream);
      this.micSource = micSource;

      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(ctx.destination);
      this.silentGain = silentGain;

      let captureNode = null;
      let mode = 'none';

      if (ctx.audioWorklet && !this.workletFailed) {
        try {
          if (!this.workletReady) {
            if (!this.workletUrl) {
              const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
              this.workletUrl = URL.createObjectURL(blob);
            }
            await ctx.audioWorklet.addModule(this.workletUrl);
            this.workletReady = true;
          }
          if (this.sessionId !== session) return;
          const node = new AudioWorkletNode(ctx, 'roomeq-capture', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions: { chunkSize: WORKLET_CHUNK }
          });
          node.port.onmessage = (event) => {
            if (this.sessionId !== session) return;
            const data = event.data;
            if (data instanceof Float32Array) {
              this.chunks.push(data);
              this.capturedSamples += data.length;
            }
          };
          node.onprocessorerror = (event) => console.error('采集 AudioWorklet 处理错误', event);
          captureNode = node;
          mode = 'worklet';
        } catch (err) {
          console.warn('AudioWorklet 不可用，回退至 ScriptProcessorNode：', err);
          this.workletFailed = true;
        }
      }

      if (!captureNode) {
        const node = ctx.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (event) => {
          if (this.sessionId !== session) return;
          const input = event.inputBuffer.getChannelData(0);
          this.chunks.push(new Float32Array(input));
          this.capturedSamples += input.length;
        };
        captureNode = node;
        mode = 'script';
      }

      this.captureNode = captureNode;
      this.captureMode = mode;
      micSource.connect(captureNode);
      captureNode.connect(silentGain);
    },

    mergeChunks() {
      const total = this.capturedSamples;
      if (!total) return null;
      const out = new Float32Array(total);
      let offset = 0;
      for (const chunk of this.chunks) {
        const remain = total - offset;
        if (remain <= 0) break;
        if (chunk.length <= remain) {
          out.set(chunk, offset);
          offset += chunk.length;
        } else {
          out.set(chunk.subarray(0, remain), offset);
          offset += remain;
        }
      }
      return offset === total ? out : out.subarray(0, offset);
    },

    startMonitor(session) {
      const paint = () => {
        if (this.sessionId !== session || this.phase !== 'recording') {
          this.monitorRaf = 0;
          return;
        }
        const lastChunk = this.chunks.length ? this.chunks[this.chunks.length - 1] : null;
        if (lastChunk && lastChunk.length) {
          let sumSq = 0;
          let peak = 0;
          const n = lastChunk.length;
          for (let i = 0; i < n; i++) {
            const v = lastChunk[i];
            const a = v < 0 ? -v : v;
            if (a > peak) peak = a;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / n);
          const db = rms > 1e-7 ? 20 * Math.log10(rms) : -Infinity;
          if (peak >= 0.99) this.clipped = true;
          this.setLevel(db, peak);
        }
        const now = performance.now();
        if (now - this.lastStatusPaint >= 100) {
          this.lastStatusPaint = now;
          const elapsed = (now - this.playStartPerf) / 1000;
          const shown = Math.min(elapsed, this.totalRecordSec);
          const clipTag = this.clipped ? ' · CLIP!' : '';
          this.setStatus(`录制中 ${shown.toFixed(1)}s / ${this.totalRecordSec.toFixed(1)}s · ${this.micInfo}${clipTag}`);
        }
        this.monitorRaf = requestAnimationFrame(paint);
      };
      this.monitorRaf = requestAnimationFrame(paint);
    },

    async start() {
      if (this.isBusy()) return;
      const session = ++this.sessionId;

      const ctx = getAudioContext();
      this.ctx = ctx;
      if (ctx.state === 'suspended') {
        const p = ctx.resume();
        if (p && p.catch) p.catch(() => {});
      }

      // 1) 以实际 AudioContext 采样率生成实时扫频（与硬件时钟一致）
      let sweep;
      try {
        sweep = AcousticDSP.generateLogSweepSignal({
          startFreq: Number(el.sweepStartFreq.value),
          endFreq: Number(el.sweepEndFreq.value),
          duration: Number(el.sweepDuration.value),
          sampleRate: ctx.sampleRate,
          levelDb: Number(el.sweepLevel.value)
        });
      } catch (err) {
        showToast(err.message || '扫频参数无效', 'error');
        return;
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showToast('当前环境不支持麦克风采集（需要 HTTPS 或 localhost）', 'error');
        return;
      }

      this.sweep = sweep;
      this.chunks = [];
      this.capturedSamples = 0;
      this.clipped = false;
      this.micInfo = '';
      this.phase = 'requesting';
      this.updateButtons();
      this.setBadge('MIC REQ');
      this.setStatus('正在申请麦克风权限…');
      this.setLevel(-Infinity, 0);

      const auditionAudio = el.auditionAudioEl;
      if (auditionAudio && !auditionAudio.paused) auditionAudio.pause();

      // 2) 申请麦克风：显式关闭 AGC / 降噪 / 回声消除，避免破坏频响测量
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 1 }
          }
        });
      } catch (err) {
        if (this.sessionId !== session) return;
        this.phase = 'idle';
        this.updateButtons();
        this.setBadge('IDLE');
        this.setStatus('麦克风权限被拒绝或设备不可用');
        const name = err && err.name;
        const msg = name === 'NotAllowedError' ? '麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问'
          : name === 'NotFoundError' ? '未找到可用的麦克风设备'
          : name === 'NotReadableError' ? '麦克风被其他程序占用或无法读取'
          : (err && err.message) || '无法访问麦克风';
        showToast(msg, 'error');
        return;
      }
      if (this.sessionId !== session) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      this.stream = stream;

      if (ctx.state === 'suspended') {
        const p = ctx.resume();
        if (p && p.catch) p.catch(() => {});
      }

      const track = stream.getAudioTracks()[0];
      const micLabel = (track && track.label) || '未命名输入设备';
      const settings = (track && track.getSettings && track.getSettings()) || {};
      const activeProcessing = [];
      if (settings.echoCancellation) activeProcessing.push('AEC');
      if (settings.noiseSuppression) activeProcessing.push('NS');
      if (settings.autoGainControl) activeProcessing.push('AGC');
      this.micInfo = `MIC: ${micLabel}${activeProcessing.length ? ` · 仍启用 ${activeProcessing.join('/')}` : ''}`;

      // 3) 建立采集管线
      this.phase = 'preparing';
      this.updateButtons();
      this.setBadge('ARMING');
      this.setStatus(`已获取麦克风，正在准备采集…`);
      try {
        await this.buildCaptureGraph(session);
      } catch (err) {
        console.error(err);
        if (this.sessionId === session) {
          this.releaseGraph();
          this.phase = 'idle';
          this.updateButtons();
          this.setBadge('ERROR');
          this.setStatus('音频采集管线初始化失败');
          showToast(`音频采集初始化失败：${(err && err.message) || err}`, 'error');
        }
        return;
      }
      if (this.sessionId !== session) return;

      // 4) 预录：让采集管线稳定运行一小段后再播放
      await sleep(PRE_ROLL_SEC * 1000);
      if (this.sessionId !== session) return;

      // 5) 现播现录
      let buffer;
      try {
        buffer = ctx.createBuffer(1, sweep.samples.length, sweep.sampleRate);
        buffer.copyToChannel(sweep.samples, 0);
      } catch (err) {
        this.releaseGraph();
        this.phase = 'idle';
        this.updateButtons();
        this.setBadge('ERROR');
        this.setStatus('创建扫频播放缓冲失败');
        showToast(`实时测量启动失败：${(err && err.message) || err}`, 'error');
        return;
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      this.playSource = src;

      const playBufferSec = sweep.samples.length / sweep.sampleRate;
      this.totalRecordSec = playBufferSec + TAIL_SEC;
      this.playStartPerf = performance.now();

      this.phase = 'recording';
      this.updateButtons();
      this.setBadge('REC');
      this.lastStatusPaint = 0;
      this.setStatus(`录制中 · 正在播放扫频 ${sweep.startFreq}–${sweep.endFreq} Hz · ${this.micInfo}`);
      if (activeProcessing.length) {
        showToast(`麦克风仍启用了 ${activeProcessing.join('/')}，可能影响频响精度`, 'warning');
      }

      src.onended = () => {
        if (this.sessionId !== session || this.phase !== 'recording') return;
        this.setBadge('TAIL');
        this.setStatus(`录制尾音衰减中… · ${this.micInfo}`);
        this.timers.push(setTimeout(() => {
          if (this.sessionId === session && this.phase === 'recording') this.finishRecording();
        }, TAIL_SEC * 1000));
      };

      // 兜底：设备切换或上下文挂起导致 onended 不触发时强制收尾
      this.timers.push(setTimeout(() => {
        if (this.sessionId === session && this.phase === 'recording') this.finishRecording();
      }, (playBufferSec + TAIL_SEC + 4) * 1000));

      try {
        src.start();
      } catch (err) {
        this.releaseGraph();
        this.phase = 'idle';
        this.updateButtons();
        this.setBadge('ERROR');
        this.setStatus('扫频播放失败');
        showToast(`实时测量启动失败：${(err && err.message) || err}`, 'error');
        return;
      }

      this.startMonitor(session);
    },

    cancel() {
      if (!this.isBusy()) return;
      this.sessionId++;
      this.releaseGraph();
      this.chunks = [];
      this.capturedSamples = 0;
      this.phase = 'idle';
      this.updateButtons();
      this.setBadge('IDLE');
      this.setStatus('已中止实时测量');
      this.setLevel(-Infinity, 0);
    },

    failProcessing(session, message) {
      if (this.sessionId !== session) return;
      this.phase = 'idle';
      this.updateButtons();
      this.setBadge('ERROR');
      this.setStatus(message);
      this.setLevel(-Infinity, 0);
      showToast(message, 'error');
    },

    async finishRecording() {
      if (this.phase !== 'recording') return;
      const session = this.sessionId;
      const ctx = this.ctx;
      const sweep = this.sweep;

      this.phase = 'processing';
      this.updateButtons();
      this.setBadge('ALIGN');
      this.setStatus('正在对齐录音头并计算频响…');

      // 先冲刷 Worklet 缓冲，再释放采集图与麦克风
      try {
        if (this.captureMode === 'worklet' && this.captureNode && this.captureNode.port) {
          if (this.micSource) this.micSource.disconnect();
          this.captureNode.port.postMessage({ type: 'flush' });
        }
      } catch (_) {}
      await sleep(120);
      if (this.sessionId !== session) return;

      this.releaseGraph();

      const recorded = this.mergeChunks();
      this.chunks = [];
      this.capturedSamples = 0;

      if (!recorded || recorded.length < Math.floor(ctx.sampleRate * 0.5)) {
        this.failProcessing(session, '录音数据为空，请检查麦克风输入');
        return;
      }

      let peak = 0;
      for (let i = 0; i < recorded.length; i++) {
        const a = Math.abs(recorded[i]);
        if (a > peak) peak = a;
      }
      if (peak < 1e-4) {
        this.failProcessing(session, '麦克风未采集到有效声音（输入电平过低）');
        return;
      }

      // 6) 自动对齐录音头：在录音中定位扫频起音，补偿蓝牙/输入链路延迟
      const align = AcousticDSP.findSweepAlignmentLag(recorded, sweep.samples, ctx.sampleRate, MAX_LATENCY_SEC);
      const weakAlign = align.lag < 0 || align.confidence < MIN_ALIGN_CONFIDENCE;
      const lag = align.lag >= 0 ? align.lag : 0;
      const latencyMs = (lag / ctx.sampleRate) * 1000;

      let aligned;
      if (weakAlign) {
        aligned = recorded;
      } else {
        const guard = Math.round(ctx.sampleRate * ALIGN_GUARD_SEC);
        const tailKeep = Math.round(ctx.sampleRate * RESPONSE_TAIL_KEEP_SEC);
        const startIdx = Math.max(0, lag - guard);
        const endIdx = Math.min(recorded.length, lag + sweep.samples.length + tailKeep);
        aligned = recorded.slice(startIdx, endIdx);
      }

      const analysisRate = ctx.sampleRate > MAX_ANALYSIS_RATE ? MAX_ANALYSIS_RATE : ctx.sampleRate;
      let stimSamples = sweep.samples;
      if (analysisRate !== ctx.sampleRate) {
        const wrapMono = (samples, sampleRate) => ({
          sampleRate,
          numberOfChannels: 1,
          length: samples.length,
          getChannelData: () => samples
        });
        try {
          aligned = await AcousticDSP.resampleBufferToMono(wrapMono(aligned, ctx.sampleRate), analysisRate);
          stimSamples = await AcousticDSP.resampleBufferToMono(wrapMono(sweep.samples, ctx.sampleRate), analysisRate);
        } catch (err) {
          console.error(err);
          this.failProcessing(session, '录音重采样失败');
          return;
        }
        if (this.sessionId !== session) return;
      }

      let respBuffer;
      try {
        respBuffer = ctx.createBuffer(1, aligned.length, analysisRate);
        respBuffer.copyToChannel(aligned, 0);
      } catch (err) {
        console.error(err);
        this.failProcessing(session, `创建录音缓冲区失败：${(err && err.message) || err}`);
        return;
      }

      const stimBuffer = {
        sampleRate: analysisRate,
        numberOfChannels: 1,
        length: stimSamples.length,
        duration: stimSamples.length / analysisRate,
        getChannelData: (ch) => {
          if (ch !== 0) throw new RangeError('扫频信号只有一个声道');
          return stimSamples;
        }
      };

      // 7) 注入现有分析管线（与导入 WAV 完全一致的反卷积 + PEQ 求解）
      state.responseBuffer = respBuffer;
      state.stimulusBuffer = stimBuffer;
      el.inputResponse.value = '';
      el.inputStimulus.value = '';
      el.labelResponse.innerHTML = `live_capture.wav <span class="text-calGreen font-mono text-[10px]">[LIVE]</span>`;
      el.subResponse.textContent = `${analysisRate} Hz · ${(aligned.length / analysisRate).toFixed(1)}s · 1ch · ${weakAlign ? '未对齐' : `对齐 +${latencyMs.toFixed(0)} ms`}`;
      el.labelStimulus.textContent = sweep.filename;
      el.subStimulus.textContent = `LIVE REF · ${analysisRate} Hz · 1CH`;
      el.btnClearStimulus.classList.remove('hidden');

      const confidencePct = Math.max(0, Math.min(100, align.confidence * 100));
      const alignText = weakAlign
        ? '未可靠匹配扫频起音（保留完整录音）'
        : `自动对齐 +${latencyMs.toFixed(0)} ms`;
      this.setBadge('CALC');
      this.setStatus(`${alignText} · 正在反卷积计算频响…`);
      await sleep(30);
      if (this.sessionId !== session) return;

      try {
        await window.RoomEQ.AppController.analyzeAudioBuffers({ autoAlign: false });
      } catch (err) {
        console.error(err);
      }
      if (this.sessionId !== session) return;

      const ok = Boolean(state.measuredDb);
      this.phase = 'idle';
      this.updateButtons();
      this.setLevel(-Infinity, 0);

      if (!ok) {
        this.setBadge('ERROR');
        this.setStatus('频响计算失败，请重试或改用 WAV 导入');
        return;
      }

      const clipNote = this.clipped ? ' · 检测到削波，建议降低音量重测' : '';
      this.setBadge(weakAlign ? 'WEAK ALIGN' : 'DONE');
      this.setStatus(`完成 · ${alignText} · 置信度 ${confidencePct.toFixed(0)}%${clipNote}`);

      if (this.clipped) {
        showToast('实时测量完成，但输入发生削波，建议降低电平重测', 'warning');
      } else if (weakAlign) {
        showToast('实时测量完成，但未能可靠匹配扫频起音', 'warning');
      } else {
        showToast(`实时测量完成 · 自动对齐延迟 ${latencyMs.toFixed(0)} ms`, 'success');
      }
    },

    init() {
      el.btnLiveMeasure.addEventListener('click', () => this.start());
      el.btnLiveCancel.addEventListener('click', () => this.cancel());
      window.addEventListener('pagehide', () => {
        if (this.isBusy()) this.cancel();
      });
      window.addEventListener('beforeunload', () => this.releaseGraph());
    }
  };

  window.RoomEQ.LiveMeasure = LiveMeasure;
})();
