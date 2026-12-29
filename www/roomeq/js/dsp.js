(() => {
  'use strict';

  const { CONFIG } = window.RoomEQ;

  const AcousticDSP = {
    createLogFreqGrid(minFreq, maxFreq, count) {
      const freqs = new Array(count);
      const ratio = maxFreq / minFreq;
      for (let i = 0; i < count; i++) {
        freqs[i] = minFreq * Math.pow(ratio, i / (count - 1));
      }
      return freqs;
    },

    fftRadix2(re, im, inverse = false) {
      const n = re.length;
      for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
          let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
          tmp = im[i]; im[i] = im[j]; im[j] = tmp;
        }
      }
      const dir = inverse ? 1 : -1;
      for (let len = 2; len <= n; len <<= 1) {
        const half = len >> 1;
        const angle = (dir * 2 * Math.PI) / len;
        const wLenRe = Math.cos(angle);
        const wLenIm = Math.sin(angle);
        for (let i = 0; i < n; i += len) {
          let wRe = 1, wIm = 0;
          for (let j = 0; j < half; j++) {
            const uRe = re[i + j];
            const uIm = im[i + j];
            const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
            const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
            re[i + j] = uRe + vRe;
            im[i + j] = uIm + vIm;
            re[i + j + half] = uRe - vRe;
            im[i + j + half] = uIm - vIm;
            const nextWRe = wRe * wLenRe - wIm * wLenIm;
            wIm = wRe * wLenIm + wIm * wLenRe;
            wRe = nextWRe;
          }
        }
      }
      if (inverse) {
        for (let i = 0; i < n; i++) {
          re[i] /= n;
          im[i] /= n;
        }
      }
    },

    getMonoChannelData(audioBuffer, mode = 'mix') {
      const numChannels = audioBuffer.numberOfChannels;
      const len = audioBuffer.length;
      if (mode === 'left') return audioBuffer.getChannelData(0).slice();
      if (mode === 'right') return audioBuffer.getChannelData(Math.min(1, numChannels - 1)).slice();
      if (numChannels === 1) return audioBuffer.getChannelData(0).slice();

      const mono = new Float32Array(len);
      for (let c = 0; c < numChannels; c++) {
        const ch = audioBuffer.getChannelData(c);
        for (let i = 0; i < len; i++) mono[i] += ch[i] / numChannels;
      }
      return mono;
    },

    trimSilence(signal, sampleRate = 48000) {
      let peak = 0;
      for (let i = 0; i < signal.length; i++) {
        const abs = Math.abs(signal[i]);
        if (abs > peak) peak = abs;
      }
      if (peak < 1e-7) throw new Error('音频电平过低或文件为空');

      const threshold = Math.max(1e-7, peak * 0.0005);
      let start = 0;
      let end = signal.length - 1;
      while (start < end && Math.abs(signal[start]) < threshold) start++;
      while (end > start && Math.abs(signal[end]) < threshold) end--;

      const preRoll = Math.round(sampleRate * 0.05);
      const postRoll = Math.round(sampleRate * 0.5);
      start = Math.max(0, start - preRoll);
      end = Math.min(signal.length - 1, end + postRoll);
      return signal.subarray(start, end + 1);
    },

    decimateForCorrelation(signal, factor) {
      const outLen = Math.floor(signal.length / factor);
      const out = new Float32Array(outLen);
      const inv = 1 / factor;
      for (let i = 0; i < outLen; i++) {
        let sum = 0;
        const base = i * factor;
        for (let j = 0; j < factor; j++) sum += signal[base + j];
        out[i] = sum * inv;
      }
      return out;
    },

    // 在录音中定位扫频起音位置（样本偏移），用于补偿蓝牙麦克风/输入链路延迟。
    // 返回 { lag, confidence }：lag 为录音中与 sweep[0] 对齐的样本索引，未找到时为 -1。
    findSweepAlignmentLag(recording, sweep, sampleRate, maxLatencySec = 4.0) {
      const sLen = sweep.length;
      const rLen = recording.length;
      if (sLen === 0 || rLen < sLen) return { lag: -1, confidence: 0 };

      let sPeak = 0;
      for (let i = 0; i < sLen; i++) {
        const a = Math.abs(sweep[i]);
        if (a > sPeak) sPeak = a;
      }
      if (sPeak < 1e-9) return { lag: -1, confidence: 0 };

      // 扫频有效段（跳过首尾静音）
      const activeThr = sPeak * 0.01;
      let activeStart = 0;
      while (activeStart < sLen && Math.abs(sweep[activeStart]) < activeThr) activeStart++;
      let activeEnd = sLen - 1;
      while (activeEnd > activeStart && Math.abs(sweep[activeEnd]) < activeThr) activeEnd--;
      if (activeEnd <= activeStart) return { lag: -1, confidence: 0 };

      const maxLagSamples = Math.min(rLen - sLen, Math.max(0, Math.round(maxLatencySec * sampleRate)));
      if (!(maxLagSamples > 0)) {
        return { lag: 0, confidence: 0 };
      }

      // 粗搜索：降采样后在频域做互相关
      const D = 16;
      const recD = this.decimateForCorrelation(recording, D);
      const swD = this.decimateForCorrelation(sweep, D);
      let n = 1;
      while (n < recD.length + swD.length) n <<= 1;
      if (n < 4) return { lag: -1, confidence: 0 };

      const rRe = new Float64Array(n), rIm = new Float64Array(n);
      const sRe = new Float64Array(n), sIm = new Float64Array(n);
      rRe.set(recD.subarray(0, Math.min(recD.length, n)));
      sRe.set(swD.subarray(0, Math.min(swD.length, n)));
      this.fftRadix2(rRe, rIm, false);
      this.fftRadix2(sRe, sIm, false);

      const cRe = new Float64Array(n), cIm = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        // R * conj(S)
        cRe[k] = rRe[k] * sRe[k] + rIm[k] * sIm[k];
        cIm[k] = rIm[k] * sRe[k] - rRe[k] * sIm[k];
      }
      this.fftRadix2(cRe, cIm, true);

      const maxCoarse = Math.min(n - 1, Math.floor(maxLagSamples / D) + 1);
      let bestCoarse = 0;
      let bestCoarseVal = -Infinity;
      for (let m = 0; m <= maxCoarse; m++) {
        const v = cRe[m];
        if (v > bestCoarseVal) {
          bestCoarseVal = v;
          bestCoarse = m;
        }
      }

      // 细搜索：在粗估计附近用原始采样率直接相关扫频中段
      const activeLen = activeEnd - activeStart + 1;
      const winStart = activeStart + Math.floor(activeLen * 0.1);
      const winLen = Math.max(256, Math.min(Math.floor(sampleRate * 0.5), Math.floor(activeLen * 0.25)));
      const center = bestCoarse * D;
      const radius = D * 2 + 1;
      const lo = Math.max(0, center - radius);
      const hi = Math.min(maxLagSamples, center + radius);
      let bestLag = Math.max(0, Math.min(maxLagSamples, center));
      let bestScore = -Infinity;
      for (let lag = lo; lag <= hi; lag++) {
        const recBase = lag + winStart;
        let sum = 0;
        for (let i = 0; i < winLen; i++) {
          sum += recording[recBase + i] * sweep[winStart + i];
        }
        if (sum > bestScore) {
          bestScore = sum;
          bestLag = lag;
        }
      }

      // 归一化相关系数（统计扫频有效段，长扫频按步长抽样以控制耗时）
      let dot = 0, eS = 0, eR = 0;
      const stride = Math.max(1, Math.floor(activeLen / 200000));
      for (let i = activeStart; i <= activeEnd; i += stride) {
        const sv = sweep[i];
        const rv = recording[bestLag + i];
        dot += sv * rv;
        eS += sv * sv;
        eR += rv * rv;
      }
      const denom = Math.sqrt(eS * eR);
      const confidence = denom > 1e-12 ? dot / denom : 0;

      return { lag: bestLag, confidence };
    },

    async resampleBufferToMono(buffer, targetRate) {
      const mono = this.getMonoChannelData(buffer);
      if (buffer.sampleRate === targetRate) return mono;

      const outputLength = Math.max(1, Math.ceil(mono.length * targetRate / buffer.sampleRate));
      const OfflineContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OfflineContext) {
        try {
          const offline = new OfflineContext(1, outputLength, targetRate);
          const sourceBuffer = offline.createBuffer(1, mono.length, buffer.sampleRate);
          sourceBuffer.copyToChannel(mono, 0);
          const source = offline.createBufferSource();
          source.buffer = sourceBuffer;
          source.connect(offline.destination);
          source.start(0);
          const rendered = await offline.startRendering();
          return rendered.getChannelData(0).slice();
        } catch (err) {
          console.warn('OfflineAudioContext 重采样失败，改用线性重采样：', err);
        }
      }

      const output = new Float32Array(outputLength);
      const ratio = buffer.sampleRate / targetRate;
      for (let i = 0; i < outputLength; i++) {
        const pos = i * ratio;
        const i0 = Math.min(mono.length - 1, Math.floor(pos));
        const i1 = Math.min(mono.length - 1, i0 + 1);
        const frac = pos - i0;
        output[i] = mono[i0] * (1 - frac) + mono[i1] * frac;
      }
      return output;
    },

    async deconvolveResponse({ responseBuffer, stimulusBuffer, channelMode, freqs, autoAlign = true }) {
      const sampleRate = responseBuffer.sampleRate;
      const respMono = this.getMonoChannelData(responseBuffer, channelMode);
      const stimMono = stimulusBuffer ? await this.resampleBufferToMono(stimulusBuffer, sampleRate) : null;

      // 自动对齐录音头：以原始激励为基准在录音中定位扫频起音，
      // 裁剪前置静音/延迟（可补偿蓝牙麦克风、录音机启动延迟等），再进入反卷积
      let alignment = null;
      let respSource = respMono;
      if (autoAlign && stimMono) {
        const align = this.findSweepAlignmentLag(respMono, stimMono, sampleRate, 15);
        if (align.lag >= 0 && align.confidence >= 0.03) {
          const guard = Math.round(sampleRate * 0.1);
          const keepTail = Math.round(sampleRate * 1.0);
          const startIdx = Math.max(0, align.lag - guard);
          const endIdx = Math.min(respMono.length, align.lag + stimMono.length + keepTail);
          respSource = respMono.subarray(startIdx, endIdx);
          alignment = {
            aligned: true,
            lag: align.lag,
            confidence: align.confidence,
            latencyMs: (align.lag / sampleRate) * 1000
          };
        } else {
          alignment = {
            aligned: false,
            lag: align.lag,
            confidence: align.confidence,
            latencyMs: 0
          };
        }
      }

      const respRaw = this.trimSilence(respSource, sampleRate);
      const stimRaw = stimMono ? this.trimSilence(stimMono, sampleRate) : null;

      const impulseWindowSamples = Math.ceil(sampleRate * 0.515);
      const requiredLen = Math.max(respRaw.length, stimRaw ? stimRaw.length + impulseWindowSamples : 0);
      const MAX_FFT_SIZE = 1048576;
      if (requiredLen > MAX_FFT_SIZE) {
        throw new Error('录音过长：请裁掉多余静音，或缩短扫频时长后重新测量');
      }

      let fftSize = 32768;
      while (fftSize < requiredLen) fftSize <<= 1;

      const yRe = new Float64Array(fftSize);
      const yIm = new Float64Array(fftSize);
      const copyLenY = Math.min(respRaw.length, fftSize);
      for (let i = 0; i < copyLenY; i++) yRe[i] = respRaw[i];

      this.fftRadix2(yRe, yIm, false);
      const magSpectrum = new Float64Array(fftSize / 2);

      if (stimRaw) {
        const xRe = new Float64Array(fftSize);
        const xIm = new Float64Array(fftSize);
        const copyLenX = Math.min(stimRaw.length, fftSize);
        for (let i = 0; i < copyLenX; i++) xRe[i] = stimRaw[i];

        this.fftRadix2(xRe, xIm, false);

        let maxPower = 0;
        for (let k = 0; k < fftSize; k++) {
          const p = xRe[k] * xRe[k] + xIm[k] * xIm[k];
          if (p > maxPower) maxPower = p;
        }
        const eps = maxPower * 1e-6 + 1e-12;

        const hRe = new Float64Array(fftSize);
        const hIm = new Float64Array(fftSize);
        for (let k = 0; k < fftSize; k++) {
          const denom = xRe[k] * xRe[k] + xIm[k] * xIm[k] + eps;
          hRe[k] = (yRe[k] * xRe[k] + yIm[k] * xIm[k]) / denom;
          hIm[k] = (yIm[k] * xRe[k] - yRe[k] * xIm[k]) / denom;
        }

        this.fftRadix2(hRe, hIm, true);

        let peakIdx = 0;
        let peakVal = 0;
        for (let i = 0; i < fftSize; i++) {
          const v = Math.abs(hRe[i]);
          if (v > peakVal) { peakVal = v; peakIdx = i; }
        }

        const preSamples = Math.max(1, Math.floor(sampleRate * 0.015));
        const postSamples = Math.floor(sampleRate * 0.500);
        for (let i = 0; i < fftSize; i++) {
          let offset = i - peakIdx;
          if (offset > fftSize / 2) offset -= fftSize;
          else if (offset < -fftSize / 2) offset += fftSize;

          if (offset < -preSamples || offset > postSamples) {
            hRe[i] = 0;
            hIm[i] = 0;
            continue;
          }

          let w = 1.0;
          if (offset < 0) {
            w = 0.5 * (1 + Math.cos(Math.PI * offset / preSamples));
          } else if (offset > postSamples * 0.7) {
            const t = (offset - postSamples * 0.7) / (postSamples * 0.3);
            w = 0.5 * (1 + Math.cos(Math.PI * t));
          }
          hRe[i] *= w;
          hIm[i] *= w;
        }

        this.fftRadix2(hRe, hIm, false);
        for (let k = 1; k < fftSize / 2; k++) {
          magSpectrum[k] = Math.hypot(hRe[k], hIm[k]);
        }
      } else {
        for (let k = 1; k < fftSize / 2; k++) {
          const freq = (k * sampleRate) / fftSize;
          magSpectrum[k] = Math.hypot(yRe[k], yIm[k]) * Math.sqrt(Math.max(freq, 20));
        }
      }

      const rawDb = new Array(freqs.length);
      const binWidth = sampleRate / fftSize;
      for (let i = 0; i < freqs.length; i++) {
        const fCenter = freqs[i];
        const fLow = i === 0 ? fCenter * 0.96 : Math.sqrt(freqs[i - 1] * fCenter);
        const fHigh = i === freqs.length - 1 ? fCenter * 1.04 : Math.sqrt(fCenter * freqs[i + 1]);

        const kStart = Math.max(1, Math.floor(fLow / binWidth));
        const kEnd = Math.min(magSpectrum.length - 1, Math.ceil(fHigh / binWidth));

        let sumSq = 0, count = 0;
        for (let k = kStart; k <= kEnd; k++) {
          sumSq += magSpectrum[k] * magSpectrum[k];
          count++;
        }
        const rms = count > 0 ? Math.sqrt(sumSq / count) : 1e-9;
        rawDb[i] = 20 * Math.log10(Math.max(rms, 1e-9));
      }

      return {
        sampleRate,
        rawDb,
        usedDeconvolution: Boolean(stimRaw),
        alignment: stimRaw ? alignment : null
      };
    },

    smoothAndNormalize(rawDb, freqs, smoothMode, normMode) {
      const n = freqs.length;
      const smoothed = new Array(n);
      const ptsPerOctave = (n - 1) / Math.log2(CONFIG.MAX_FREQ / CONFIG.MIN_FREQ);

      for (let i = 0; i < n; i++) {
        if (smoothMode === 'none') {
          smoothed[i] = rawDb[i];
          continue;
        }
        const f = freqs[i];
        let octWidth = 1 / 6;
        if (smoothMode === '1/12') {
          octWidth = 1 / 12;
        } else if (smoothMode === 'var') {
          if (f <= 100) octWidth = 1 / 48;
          else if (f >= 10000) octWidth = 1 / 3;
          else {
            const t = Math.log10(f / 100) / Math.log10(10000 / 100);
            octWidth = (1 / 48) * Math.pow((1 / 3) / (1 / 48), t);
          }
        }

        const halfSpan = Math.max(0, Math.round((octWidth * ptsPerOctave) / 2));
        if (halfSpan === 0) {
          smoothed[i] = rawDb[i];
          continue;
        }

        let weightedSum = 0, weightTotal = 0;
        const start = Math.max(0, i - halfSpan);
        const end = Math.min(n - 1, i + halfSpan);
        for (let j = start; j <= end; j++) {
          const dist = (j - i) / (halfSpan + 0.5);
          const w = Math.exp(-2.5 * dist * dist);
          weightedSum += rawDb[j] * w;
          weightTotal += w;
        }
        smoothed[i] = weightedSum / weightTotal;
      }

      let offsetDb = 0;
      if (normMode === '500' || normMode === '1000') {
        const targetF = parseFloat(normMode);
        let bestIdx = 0, minDiff = Infinity;
        for (let i = 0; i < n; i++) {
          const d = Math.abs(freqs[i] - targetF);
          if (d < minDiff) { minDiff = d; bestIdx = i; }
        }
        offsetDb = smoothed[bestIdx];
      } else {
        let sum = 0, cnt = 0;
        for (let i = 0; i < n; i++) {
          if (freqs[i] >= 300 && freqs[i] <= 2000) {
            sum += smoothed[i];
            cnt++;
          }
        }
        offsetDb = cnt > 0 ? sum / cnt : 0;
      }

      return smoothed.map(v => v - offsetDb);
    },

    interpolateTargetCurve(freqs, controlFreqs, controlGains) {
      const logCtrl = controlFreqs.map(f => Math.log10(f));
      return freqs.map(f => {
        const lf = Math.log10(f);
        if (lf <= logCtrl[0]) return controlGains[0];
        if (lf >= logCtrl[logCtrl.length - 1]) return controlGains[controlGains.length - 1];
        for (let i = 0; i < logCtrl.length - 1; i++) {
          if (lf >= logCtrl[i] && lf <= logCtrl[i + 1]) {
            const t = (lf - logCtrl[i]) / (logCtrl[i + 1] - logCtrl[i]);
            return controlGains[i] + t * (controlGains[i + 1] - controlGains[i]);
          }
        }
        return 0;
      });
    },

    computeBiquadPeakingResponse(freqs, fc, gainDb, q, fs = 48000) {
      if (Math.abs(gainDb) < 0.01) return new Float64Array(freqs.length);
      const safeFc = Math.min(fc, fs * 0.45);
      const A = Math.pow(10, gainDb / 40);
      const w0 = (2 * Math.PI * safeFc) / fs;
      const sinW0 = Math.sin(w0);
      const cosW0 = Math.cos(w0);
      const alpha = sinW0 / (2 * q);

      const b0 = 1 + alpha * A;
      const b1 = -2 * cosW0;
      const b2 = 1 - alpha * A;
      const a0 = 1 + alpha / A;
      const a1 = -2 * cosW0;
      const a2 = 1 - alpha / A;

      const resp = new Float64Array(freqs.length);
      for (let i = 0; i < freqs.length; i++) {
        const w = (2 * Math.PI * freqs[i]) / fs;
        const cosW = Math.cos(w);
        const cos2W = Math.cos(2 * w);
        const sinW = Math.sin(w);
        const sin2W = Math.sin(2 * w);

        const numRe = b0 + b1 * cosW + b2 * cos2W;
        const numIm = -b1 * sinW - b2 * sin2W;
        const denRe = a0 + a1 * cosW + a2 * cos2W;
        const denIm = -a1 * sinW - a2 * sin2W;

        const numMagSq = numRe * numRe + numIm * numIm;
        const denMagSq = denRe * denRe + denIm * denIm;
        resp[i] = 10 * Math.log10(Math.max(numMagSq / denMagSq, 1e-12));
      }
      return resp;
    },

    solvePEQ({ freqs, measuredDb, targetDb, sampleRate, minFreq, maxFreq, maxFilters, maxBoost, maxCut, maxQ }) {
      const n = freqs.length;
      const currentResponse = [...measuredDb];
      const filters = [];

      for (let step = 0; step < maxFilters; step++) {
        let bestIdx = -1;
        let maxWeightedError = 0;
        let neededGain = 0;

        for (let i = 0; i < n; i++) {
          const f = freqs[i];
          if (f < minFreq || f > maxFreq) continue;

          const diff = targetDb[i] - currentResponse[i];
          const clampedGain = Math.max(-maxCut, Math.min(maxBoost, diff));
          if (Math.abs(clampedGain) < 0.6) continue;

          let proximityPenalty = 1.0;
          for (const existing of filters) {
            const octDist = Math.abs(Math.log2(f / existing.fc));
            if (octDist < 0.08) proximityPenalty *= 0.45;
          }

          const score = Math.abs(clampedGain) * proximityPenalty;
          if (score > maxWeightedError) {
            maxWeightedError = score;
            bestIdx = i;
            neededGain = clampedGain;
          }
        }

        if (bestIdx === -1) break;

        const fc = freqs[bestIdx];
        const peakDiff = targetDb[bestIdx] - currentResponse[bestIdx];
        const halfTarget = peakDiff * 0.5;

        let leftIdx = bestIdx;
        while (leftIdx > 0) {
          const d = targetDb[leftIdx] - currentResponse[leftIdx];
          if ((peakDiff > 0 && d <= halfTarget) || (peakDiff < 0 && d >= halfTarget)) break;
          leftIdx--;
        }
        let rightIdx = bestIdx;
        while (rightIdx < n - 1) {
          const d = targetDb[rightIdx] - currentResponse[rightIdx];
          if ((peakDiff > 0 && d <= halfTarget) || (peakDiff < 0 && d >= halfTarget)) break;
          rightIdx++;
        }

        const bwOctaves = Math.max(0.08, Math.log2(freqs[rightIdx] / freqs[leftIdx]));
        const octaveRatio = Math.pow(2, bwOctaves);
        const qFromBandwidth = Math.sqrt(octaveRatio) / Math.max(1e-6, octaveRatio - 1);
        const estQ = Math.min(maxQ, Math.max(0.7, qFromBandwidth));

        let bestQ = estQ;
        let bestGain = neededGain;

        const qCandidates = [0.65, 0.85, 1.0, 1.3, 1.65].map(m => Math.min(maxQ, Math.max(0.7, estQ * m)));
        const gCandidates = [
          neededGain * 0.5,
          neededGain * 0.8,
          neededGain,
          Math.max(-maxCut, Math.min(maxBoost, neededGain * 1.1))
        ];

        let baseErr = 0;
        for (let i = 0; i < n; i++) {
          const f = freqs[i];
          if (f >= minFreq && f <= maxFreq) {
            const err = currentResponse[i] - targetDb[i];
            baseErr += err * err;
          }
        }
        let bestErr = baseErr;

        for (const qCand of qCandidates) {
          for (const gCand of gCandidates) {
            const eqCurve = this.computeBiquadPeakingResponse(freqs, fc, gCand, qCand, sampleRate);
            let sqErr = 0;
            for (let i = 0; i < n; i++) {
              const f = freqs[i];
              if (f >= minFreq && f <= maxFreq) {
                const err = (currentResponse[i] + eqCurve[i]) - targetDb[i];
                sqErr += err * err;
              }
            }
            if (sqErr < bestErr) {
              bestErr = sqErr;
              bestQ = qCand;
              bestGain = gCand;
            }
          }
        }

        if (bestErr >= baseErr) break;

        const appliedEq = this.computeBiquadPeakingResponse(freqs, fc, bestGain, bestQ, sampleRate);
        for (let i = 0; i < n; i++) currentResponse[i] += appliedEq[i];

        filters.push({
          fc: Number(fc.toFixed(1)),
          gain: Number(bestGain.toFixed(1)),
          q: Number(bestQ.toFixed(2))
        });
      }

      filters.sort((a, b) => a.fc - b.fc);

      const predictedDb = [...measuredDb];
      for (const flt of filters) {
        const resp = this.computeBiquadPeakingResponse(freqs, flt.fc, flt.gain, flt.q, sampleRate);
        for (let i = 0; i < n; i++) predictedDb[i] += resp[i];
      }

      return { filters, predictedDb };
    },

    computeCombinedPeakBoostDb(freqs, filters, sampleRate = 48000) {
      if (!filters || filters.length === 0) return 0;
      const totalEq = new Float64Array(freqs.length);
      for (const flt of filters) {
        const resp = this.computeBiquadPeakingResponse(freqs, flt.fc, flt.gain, flt.q, sampleRate);
        for (let i = 0; i < freqs.length; i++) totalEq[i] += resp[i];
      }
      let maxBoost = 0;
      for (let i = 0; i < freqs.length; i++) {
        if (totalEq[i] > maxBoost) maxBoost = totalEq[i];
      }
      return maxBoost;
    },

    computeMetrics(freqs, measuredDb, targetDb, predictedDb, minFreq, maxFreq) {
      let sumSqBefore = 0, sumSqAfter = 0, cnt = 0;
      for (let i = 0; i < freqs.length; i++) {
        const f = freqs[i];
        if (f >= minFreq && f <= maxFreq) {
          const eb = measuredDb[i] - targetDb[i];
          const ea = predictedDb[i] - targetDb[i];
          sumSqBefore += eb * eb;
          sumSqAfter += ea * ea;
          cnt++;
        }
      }
      const rmseBefore = cnt > 0 ? Math.sqrt(sumSqBefore / cnt) : 0;
      const rmseAfter = cnt > 0 ? Math.sqrt(sumSqAfter / cnt) : 0;
      const improvementPct = rmseBefore > 0.01 ? ((rmseBefore - rmseAfter) / rmseBefore) * 100 : 0;
      return { rmseBefore, rmseAfter, improvementPct };
    },

    generateLogSweepSignal({ startFreq, endFreq, duration, sampleRate, levelDb }) {
      const nyquist = sampleRate / 2;
      if (!Number.isFinite(startFreq) || !Number.isFinite(endFreq) || startFreq < 10 || endFreq <= startFreq || endFreq >= nyquist * 0.98) {
        throw new Error(`频率范围无效；结束频率必须低于 ${Math.floor(nyquist * 0.98)} Hz`);
      }
      if (!Number.isFinite(duration) || duration < 2 || duration > 15) {
        throw new Error('扫频时长须为 2–15 秒');
      }
      if (!Number.isFinite(levelDb) || levelDb < -30 || levelDb > -6) {
        throw new Error('信号电平须为 -30 至 -6 dBFS');
      }

      const leadSeconds = 0.5;
      const tailSeconds = 1.0;
      const fadeSeconds = Math.min(0.05, duration * 0.02);
      const sweepSamples = Math.floor(duration * sampleRate);
      const samples = new Float32Array(Math.ceil((leadSeconds + duration + tailSeconds) * sampleRate));
      const amplitude = Math.pow(10, levelDb / 20);
      const logRatio = Math.log(endFreq / startFreq);
      const sweepConstant = duration / logRatio;
      const leadSamples = Math.floor(leadSeconds * sampleRate);
      const fadeSamples = Math.max(1, Math.floor(fadeSeconds * sampleRate));

      for (let i = 0; i < sweepSamples; i++) {
        const t = i / sampleRate;
        const phase = 2 * Math.PI * startFreq * sweepConstant * (Math.exp(t / sweepConstant) - 1);
        let envelope = 1;
        if (i < fadeSamples) envelope *= Math.sin((i / fadeSamples) * Math.PI / 2);
        const fadeOutStart = sweepSamples - fadeSamples;
        if (i >= fadeOutStart) envelope *= Math.sin(((sweepSamples - 1 - i) / fadeSamples) * Math.PI / 2);
        samples[leadSamples + i] = amplitude * envelope * Math.sin(phase);
      }

      return {
        samples,
        sampleRate,
        startFreq,
        endFreq,
        duration,
        levelDb,
        leadSeconds,
        tailSeconds,
        filename: `log_sweep_${Math.round(startFreq)}-${Math.round(endFreq)}Hz_${duration}s_${sampleRate / 1000}kHz.wav`
      };
    },

    encodeMonoPcm16Wav(samples, sampleRate) {
      const bytesPerSample = 2;
      const dataBytes = samples.length * bytesPerSample;
      const buffer = new ArrayBuffer(44 + dataBytes);
      const view = new DataView(buffer);
      const writeAscii = (offset, val) => {
        for (let i = 0; i < val.length; i++) view.setUint8(offset + i, val.charCodeAt(i));
      };

      writeAscii(0, 'RIFF');
      view.setUint32(4, 36 + dataBytes, true);
      writeAscii(8, 'WAVE');
      writeAscii(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * bytesPerSample, true);
      view.setUint16(32, bytesPerSample, true);
      view.setUint16(34, 16, true);
      writeAscii(36, 'data');
      view.setUint32(40, dataBytes, true);

      let offset = 44;
      for (let i = 0; i < samples.length; i++, offset += 2) {
        const sample = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      }
      return new Blob([buffer], { type: 'audio/wav' });
    },

    generateAPOConfigText(filters, minFreq, maxFreq, peakBoostDb) {
      const preamp = peakBoostDb > 0.05 ? -peakBoostDb : 0;
      const lines = [
        `# Room EQ Studio 自动生成参量均衡配置`,
        `# 兼容 Equalizer APO / Peace Equalizer`,
        `# 校正范围: ${minFreq} Hz - ${maxFreq} Hz`,
        ``,
        `Preamp: ${preamp.toFixed(1)} dB`
      ];
      filters.forEach((f, idx) => {
        const sign = f.gain > 0 ? '+' : '';
        lines.push(`Filter ${idx + 1}: ON PK Fc ${f.fc.toFixed(1)} Hz Gain ${sign}${f.gain.toFixed(1)} dB Q ${f.q.toFixed(2)}`);
      });
      return lines.join('\n');
    }
  };


  window.RoomEQ.AcousticDSP = AcousticDSP;
})();
