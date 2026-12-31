// ============================================================
// وحدة معالجة الإشارة الصوتية (DSP) — النسخة الهجينة (v7)
// تدعم بروتوكولين:
//   1) bfsk       : النسخة الأساسية (Goertzel + CRC-8)
//   2) hybrid_css : Chirp BOK + I/Q + Interleaved Soft Golay(24,12) + Combining
// ============================================================
(function (global) {
  "use strict";

  const DSP_CONFIG = {
    DEFAULT_PROTOCOL: "hybrid_css", // يبقى bfsk افتراضياً حتى إثبات تفوق hybrid_css ميدانياً
    DEFAULT_MODE: "ultrasonic",
    PREAMBLE: "10110010",
    CODE_BITS: 16,
    CRC_BITS: 8,
    BIT_DURATION_SEC: 0.05,
    GAP_SEC: 0.2,
    RECORD_DURATION_SEC: 5.2,
    MIN_SNR_DB: 6,
    MODES: {
      ultrasonic: { f0: 18000, f1: 18800, gain: 0.85 },
      audible: { f0: 2000, f1: 2800, gain: 0.15 }
    },
    HYBRID_CSS: {
      SYNC_SEC: 0.12,           // نبضة تزامن Up-Chirp (BT = 144 => +21.6 dB)
      SYNC_GAP_SEC: 0.044,      // فاصل لامتصاص صدى نبضة التزامن
      SYM_SEC: 0.032,           // مدة الرمز الواحد (48 رمزاً × 32ms = 1.536s)
      CYCLE_GAP_SEC: 0.15,      // فاصل بين الدورات => الدورة = 1.85s
      TAPER_SEC: 0.003,         // تدرّج ناعم 3ms لمنع الطقطقة المسموعة
      CODED_BITS: 48,           // كتلتا Extended Golay(24,12) مشبّكتان
      RECORD_DURATION_SEC: 5.4, // يضمن حزمتين كاملتين: 3 * 1.85 - 0.15 = 5.40s
      MIN_SYNC_SNR_DB: 13.0,    // بوابة قمة التزامن ضد الضوضاء
      MIN_SYMBOL_SNR_DB: 4.0,   // بوابة جودة الرموز
      MAX_BLOCK_ERRORS: 3,      // حد كل كتلة Golay (نصف قطر التصحيح المضمون: d_min = 8)، أي 6 كحد أقصى للحزمة
      MODES: {
        ultrasonic: { fLow: 18000, fHigh: 19200, gain: 0.85 },
        audible: { fLow: 2000, fHigh: 3200, gain: 0.15 }
      }
    }
  };

  const RESUME_TIMEOUT_MS = 3000;

  let currentProtocol = DSP_CONFIG.DEFAULT_PROTOCOL;
  let currentMode = DSP_CONFIG.DEFAULT_MODE;
  let txCtx = null;
  let currentSource = null;
  let currentStopResolver = null;
  let txSessionToken = 0;

  // ============================================================
  // 1) طبقة Extended Binary Golay(24,12) + Soft ML Decoding
  // ============================================================
  // مصفوفة التكافؤ P (12×12) المبنية من البواقي التربيعية mod 11 => d_min = 8
  const GOLAY_P_ROWS = [
    0x7ff, 0xee2, 0xb71, 0xdb8, 0xadc, 0x96e,
    0x8b7, 0xc5b, 0xe2d, 0xf16, 0xb8b, 0xdc5
  ];

  let GOLAY_CODEWORDS = null;

  function ensureGolayTable() {
    if (GOLAY_CODEWORDS) return GOLAY_CODEWORDS;
    const table = new Int32Array(4096);
    for (let m = 0; m < 4096; m++) {
      let parity = 0;
      for (let i = 0; i < 12; i++) {
        if ((m >> (11 - i)) & 1) {
          parity ^= GOLAY_P_ROWS[i];
        }
      }
      table[m] = (m << 12) | parity;
    }
    GOLAY_CODEWORDS = table;
    return table;
  }

  function popcount24(x) {
    let c = 0;
    let v = x & 0xffffff;
    while (v) {
      v &= v - 1;
      c += 1;
    }
    return c;
  }

  function golayEncode12(msg12) {
    const table = ensureGolayTable();
    return table[msg12 & 0xfff];
  }

  /**
   * فك التشفير الناعم الأمثل (Maximum-Likelihood Soft-Decision)
   * llrs24: 24 قيمة ثقة (> 0 يعني '1' و < 0 يعني '0')
   */
  function golayDecodeSoft24(llrs24) {
    const table = ensureGolayTable();
    const t0 = new Float64Array(256);
    const t1 = new Float64Array(256);
    const t2 = new Float64Array(256);

    for (let b = 0; b < 256; b++) {
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      for (let bit = 0; bit < 8; bit++) {
        const mask = 1 << (7 - bit);
        s0 += (b & mask) ? llrs24[bit] : -llrs24[bit];
        s1 += (b & mask) ? llrs24[8 + bit] : -llrs24[8 + bit];
        s2 += (b & mask) ? llrs24[16 + bit] : -llrs24[16 + bit];
      }
      t0[b] = s0;
      t1[b] = s1;
      t2[b] = s2;
    }

    let bestMsg = 0;
    let bestScore = -Infinity;
    for (let m = 0; m < 4096; m++) {
      const cw = table[m];
      const score = t0[(cw >> 16) & 0xff] + t1[(cw >> 8) & 0xff] + t2[cw & 0xff];
      if (score > bestScore) {
        bestScore = score;
        bestMsg = m;
      }
    }

    // حساب عدد الأخطاء الأولية (Hard-Decision disagreements) كمعيار أمان إضافي
    const bestCw = table[bestMsg];
    let hardWord = 0;
    for (let j = 0; j < 24; j++) {
      hardWord = (hardWord << 1) | (llrs24[j] >= 0 ? 1 : 0);
    }
    const hardErrors = popcount24(hardWord ^ bestCw);

    return { msg12: bestMsg, codeword24: bestCw, score: bestScore, hardErrors };
  }

  function encodePayloadGolayInterleaved(code16) {
    if (!/^[01]{16}$/.test(code16)) {
      throw new Error("الكود يجب أن يتكون من 16 بت (أصفار وآحاد فقط).");
    }
    const payload24 = code16 + computeCRC8(code16);
    const mA = parseInt(payload24.slice(0, 12), 2);
    const mB = parseInt(payload24.slice(12, 24), 2);
    const cwA = golayEncode12(mA);
    const cwB = golayEncode12(mB);

    const bits48 = new Uint8Array(48);
    for (let i = 0; i < 24; i++) {
      bits48[2 * i] = (cwA >> (23 - i)) & 1;
      bits48[2 * i + 1] = (cwB >> (23 - i)) & 1;
    }
    return bits48;
  }

  function decodePayloadGolayInterleaved(soft48) {
    const softA = new Float64Array(24);
    const softB = new Float64Array(24);
    for (let i = 0; i < 24; i++) {
      softA[i] = soft48[2 * i];
      softB[i] = soft48[2 * i + 1];
    }
    const decA = golayDecodeSoft24(softA);
    const decB = golayDecodeSoft24(softB);

    const payload24 =
      decA.msg12.toString(2).padStart(12, "0") +
      decB.msg12.toString(2).padStart(12, "0");
    const code16 = payload24.slice(0, 16);
    const rxCrc = payload24.slice(16, 24);
    const crcOk = computeCRC8(code16) === rxCrc;
    const hardErrors = decA.hardErrors + decB.hardErrors;

    return {
      ok: crcOk,
      code: code16,
      crcOk,
      hardErrors,
      maxBlockErrors: Math.max(decA.hardErrors, decB.hardErrors),
      score: decA.score + decB.score
    };
  }

  // ============================================================
  // 2) تحويل فورييه السريع (Radix-2 Cooley-Tukey FFT/IFFT)
  // ============================================================
  function nextPow2(n) {
    let p = 1;
    while (p < n) p <<= 1;
    return p;
  }

  function fftInPlace(re, im, invert) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) {
        j ^= bit;
      }
      j ^= bit;
      if (i < j) {
        let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }

    const sign = invert ? 1 : -1;
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (sign * 2 * Math.PI) / len;
      const wlenRe = Math.cos(ang);
      const wlenIm = Math.sin(ang);
      const half = len >> 1;

      for (let i = 0; i < n; i += len) {
        let wRe = 1;
        let wIm = 0;
        for (let j = 0; j < half; j++) {
          const uRe = re[i + j];
          const uIm = im[i + j];
          const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
          const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;

          re[i + j] = uRe + vRe;
          im[i + j] = uIm + vIm;
          re[i + j + half] = uRe - vRe;
          im[i + j + half] = uIm - vIm;

          const nextWRe = wRe * wlenRe - wIm * wlenIm;
          wIm = wRe * wlenIm + wIm * wlenRe;
          wRe = nextWRe;
        }
      }
    }

    if (invert) {
      const invN = 1 / n;
      for (let i = 0; i < n; i++) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }

  // ============================================================
  // 3) إدارة سياق الصوت والإعدادات العامة
  // ============================================================
  function ensureTxContext() {
    if (!txCtx) {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error("المتصفح لا يدعم Web Audio API.");
      }
      txCtx = new AudioCtx();
    }
    return txCtx;
  }

  // resume() قد يبقى معلقاً للأبد إذا منع المتصفح الصوت
  async function resumeContext(ctx) {
    if (ctx.state === "running") return;
    let timer;
    try {
      await Promise.race([
        ctx.resume(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("لم يستجب محرك الصوت في المتصفح. اضغط الزر مرة أخرى.")),
            RESUME_TIMEOUT_MS
          );
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // حالة سياق الإرسال: "running" تعني أن الصوت يخرج فعلاً
  function getTxState() {
    return txCtx ? txCtx.state : "none";
  }

  function unlockAudio() {
    try {
      const ctx = ensureTxContext();
      if (ctx.state !== "running") {
        ctx.resume().catch(() => {});
      }
    } catch (_) {}
  }

  function getAudioMode() {
    return currentMode;
  }

  function setAudioMode(mode) {
    if (mode === "audible" || mode === "ultrasonic") {
      currentMode = mode;
    }
    return currentMode;
  }

  function getAudioProtocol() {
    return currentProtocol;
  }

  function setAudioProtocol(protocol) {
    if (protocol === "bfsk" || protocol === "hybrid_css") {
      currentProtocol = protocol;
    }
    return currentProtocol;
  }

  function resolveConfig(modeOrOptions) {
    let mode = currentMode;
    let protocol = currentProtocol;
    let opts = {};

    if (typeof modeOrOptions === "string") {
      mode = modeOrOptions;
    } else if (modeOrOptions && typeof modeOrOptions === "object") {
      opts = modeOrOptions;
      if (opts.mode === "audible" || opts.mode === "ultrasonic") {
        mode = opts.mode;
      }
      if (opts.protocol === "bfsk" || opts.protocol === "hybrid_css") {
        protocol = opts.protocol;
      }
    }

    if (protocol === "hybrid_css") {
      const hc = DSP_CONFIG.HYBRID_CSS;
      const base = hc.MODES[mode] || hc.MODES[DSP_CONFIG.DEFAULT_MODE];
      const fLow = Number(opts.fLow || opts.f_low) || base.fLow;
      const fHigh = Number(opts.fHigh || opts.f_high) || base.fHigh;
      const gain = typeof opts.gain === "number" ? opts.gain : base.gain;
      const syncSec = Number(opts.syncSec) || hc.SYNC_SEC;
      const syncGapSec = Number(opts.syncGapSec) || hc.SYNC_GAP_SEC;
      const symSec = Number(opts.symSec) || hc.SYM_SEC;
      const cycleGapSec = Number(opts.cycleGapSec) || hc.CYCLE_GAP_SEC;
      const taperSec = Number(opts.taperSec) || hc.TAPER_SEC;

      const activeSec = syncSec + syncGapSec + hc.CODED_BITS * symSec;
      const cycleSec = activeSec + cycleGapSec;
      const minTwoPacketsSec = 3 * cycleSec - cycleGapSec;
      const recordDurationSec =
        Number(opts.recordDurationSec || opts.record_duration_sec) ||
        Math.max(hc.RECORD_DURATION_SEC, Number(minTwoPacketsSec.toFixed(2)));

      return {
        protocol: "hybrid_css",
        mode,
        fLow,
        fHigh,
        f0: fLow,
        f1: fHigh,
        gain,
        syncSec,
        syncGapSec,
        symSec,
        cycleGapSec,
        taperSec,
        activeSec,
        cycleSec,
        recordDurationSec
      };
    }

    const base = DSP_CONFIG.MODES[mode] || DSP_CONFIG.MODES[DSP_CONFIG.DEFAULT_MODE];
    const f0 = Number(opts.f0) || base.f0;
    const f1 = Number(opts.f1) || base.f1;
    const gain = typeof opts.gain === "number" ? opts.gain : base.gain;
    const bitDurationSec =
      Number(opts.bitDurationSec || opts.bit_duration_sec) || DSP_CONFIG.BIT_DURATION_SEC;

    const totalBits = DSP_CONFIG.PREAMBLE.length + DSP_CONFIG.CODE_BITS + DSP_CONFIG.CRC_BITS;
    const cycleSec = totalBits * bitDurationSec + DSP_CONFIG.GAP_SEC;
    const minTwoPacketsSec = 3 * cycleSec - DSP_CONFIG.GAP_SEC;
    const recordDurationSec =
      Number(opts.recordDurationSec || opts.record_duration_sec) ||
      Math.max(DSP_CONFIG.RECORD_DURATION_SEC, Number(minTwoPacketsSec.toFixed(2)));

    return {
      protocol: "bfsk",
      mode,
      f0,
      f1,
      gain,
      bitDurationSec,
      cycleSec,
      recordDurationSec
    };
  }

  function getAudioConfig(modeOrOptions = null) {
    return resolveConfig(modeOrOptions);
  }

  function computeCRC8(bitString) {
    let crc = 0x00;
    for (let i = 0; i < bitString.length; i++) {
      const bit = bitString[i] === "1" ? 1 : 0;
      const msb = (crc >> 7) & 1;
      crc = (crc << 1) & 0xff;
      if (msb ^ bit) {
        crc ^= 0x07;
      }
    }
    return crc.toString(2).padStart(8, "0");
  }

  function buildPacket(code16) {
    if (!/^[01]{16}$/.test(code16)) {
      throw new Error("الكود يجب أن يتكون من 16 بت (أصفار وآحاد فقط).");
    }
    return DSP_CONFIG.PREAMBLE + code16 + computeCRC8(code16);
  }

  // ============================================================
  // 4) توليد موجات الإرسال (BFSK و Hybrid CSS)
  // ============================================================
  function writeChirp(out, startIdx, numSamples, sr, fLow, fHigh, isUp, gain, taperSec) {
    const fCenter = 0.5 * (fLow + fHigh);
    const bw = fHigh - fLow;
    const dur = numSamples / sr;
    const mu = (isUp ? 1 : -1) * (bw / dur);
    const taperSamples = Math.min(Math.round(sr * taperSec), Math.floor(numSamples / 4));

    for (let n = 0; n < numSamples; n++) {
      const t = n / sr;
      const tMid = t - 0.5 * dur;
      const phase = 2 * Math.PI * fCenter * t + Math.PI * mu * tMid * tMid;

      let env = 1.0;
      if (taperSamples > 0) {
        if (n < taperSamples) {
          env = 0.5 * (1 - Math.cos((Math.PI * n) / taperSamples));
        } else if (n >= numSamples - taperSamples) {
          const rem = numSamples - 1 - n;
          env = 0.5 * (1 - Math.cos((Math.PI * rem) / taperSamples));
        }
      }
      out[startIdx + n] = Math.cos(phase) * gain * env;
    }
  }

  function synthesizeBfskCycle(code16, sr, cfg) {
    const packetBits = buildPacket(code16);
    const samplesPerBit = Math.round(sr * cfg.bitDurationSec);
    const packetSamples = packetBits.length * samplesPerBit;
    const gapSamples = Math.round(sr * DSP_CONFIG.GAP_SEC);
    const data = new Float32Array(packetSamples + gapSamples);

    let phase = 0;
    const fadeSamples = Math.min(Math.round(sr * 0.005), Math.floor(samplesPerBit / 4));

    for (let b = 0; b < packetBits.length; b++) {
      const freq = packetBits[b] === "1" ? cfg.f1 : cfg.f0;
      const phaseStep = (2 * Math.PI * freq) / sr;
      const bitStart = b * samplesPerBit;

      for (let s = 0; s < samplesPerBit; s++) {
        const idx = bitStart + s;
        let env = 1.0;
        if (idx < fadeSamples) {
          env = idx / fadeSamples;
        } else if (idx >= packetSamples - fadeSamples) {
          env = (packetSamples - 1 - idx) / fadeSamples;
        }
        data[idx] = Math.sin(phase) * cfg.gain * env;
        phase += phaseStep;
        if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
      }
    }
    return { data, packetBits };
  }

  function synthesizeHybridCssCycle(code16, sr, cfg) {
    const bits48 = encodePayloadGolayInterleaved(code16);
    const syncSamples = Math.round(sr * cfg.syncSec);
    const syncGapSamples = Math.round(sr * cfg.syncGapSec);
    const symSamples = Math.round(sr * cfg.symSec);
    const cycleGapSamples = Math.round(sr * cfg.cycleGapSec);

    const totalCycleSamples =
      syncSamples + syncGapSamples + bits48.length * symSamples + cycleGapSamples;
    const data = new Float32Array(totalCycleSamples);

    // نبضة التزامن (Up-Chirp)
    writeChirp(data, 0, syncSamples, sr, cfg.fLow, cfg.fHigh, true, cfg.gain, cfg.taperSec);

    // 48 رمز بيانات (1 = Up-Chirp، 0 = Down-Chirp)
    let cursor = syncSamples + syncGapSamples;
    for (let b = 0; b < bits48.length; b++) {
      writeChirp(
        data,
        cursor,
        symSamples,
        sr,
        cfg.fLow,
        cfg.fHigh,
        bits48[b] === 1,
        cfg.gain,
        cfg.taperSec
      );
      cursor += symSamples;
    }

    return { data, packetBits: Array.from(bits48).join("") };
  }

  function stopSound() {
    txSessionToken += 1;
    const src = currentSource;
    const resolver = currentStopResolver;
    currentSource = null;
    currentStopResolver = null;

    if (src) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch (_) {}
    }
    if (resolver) {
      resolver();
    }
  }

  async function sendSound(code, durationSec = 12, modeOrOptions = null) {
    stopSound();
    const myToken = txSessionToken;

    const cfg = resolveConfig(modeOrOptions);
    const ctx = ensureTxContext();
    try {
      await resumeContext(ctx);
    } catch (err) {
      if (myToken === txSessionToken) throw err; // وإلا فقد حلّ بث أحدث محل هذا
    }

    const sr = ctx.sampleRate;
    const synth =
      cfg.protocol === "hybrid_css"
        ? synthesizeHybridCssCycle(code, sr, cfg)
        : synthesizeBfskCycle(code, sr, cfg);

    if (myToken !== txSessionToken) {
      return {
        protocol: cfg.protocol,
        packetBits: synth.packetBits,
        durationSec,
        mode: cfg.mode,
        f0: cfg.f0,
        f1: cfg.f1,
        sampleRate: sr,
        stoppedEarly: true
      };
    }

    const buffer = ctx.createBuffer(1, synth.data.length, sr);
    buffer.getChannelData(0).set(synth.data);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(ctx.destination);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (stoppedEarly) => {
        if (settled) return;
        settled = true;
        if (currentSource === source) {
          currentSource = null;
          currentStopResolver = null;
        }
        resolve({
          protocol: cfg.protocol,
          packetBits: synth.packetBits,
          durationSec,
          mode: cfg.mode,
          f0: cfg.f0,
          f1: cfg.f1,
          sampleRate: sr,
          stoppedEarly
        });
      };

      currentSource = source;
      currentStopResolver = () => finish(true);
      source.onended = () => finish(false);

      const now = ctx.currentTime;
      source.start(now);
      source.stop(now + durationSec);
    });
  }

  // ============================================================
  // 5) التقاط الصوت الخام عبر AudioWorklet
  // ============================================================
  const WORKLET_CODE = `
class RawRecorderProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}
registerProcessor("raw-recorder-processor", RawRecorderProcessor);
`;

  async function recordRawAudio(durationSec) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("الميكروفون غير متاح (تأكد من فتح الصفحة عبر رابط HTTPS آمن).");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    });

    let rxCtx = null;
    let workletUrl = null;

    try {
      const track = stream.getAudioTracks()[0];
      const trackSettings = track && track.getSettings ? track.getSettings() : null;

      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      rxCtx = new AudioCtx();
      await resumeContext(rxCtx);

      if (!rxCtx.audioWorklet) {
        throw new Error("المتصفح لا يدعم AudioWorklet (تحقق من HTTPS أو حدّث المتصفح).");
      }

      const sr = rxCtx.sampleRate;
      const targetSamples = Math.ceil(sr * durationSec);
      const buffer = new Float32Array(targetSamples);
      let offset = 0;

      const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
      workletUrl = URL.createObjectURL(blob);

      await rxCtx.audioWorklet.addModule(workletUrl);
      const source = rxCtx.createMediaStreamSource(stream);
      const workletNode = new AudioWorkletNode(rxCtx, "raw-recorder-processor");
      const silentGain = rxCtx.createGain();
      silentGain.gain.value = 0;

      source.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(rxCtx.destination);

      await new Promise((resolve, reject) => {
        let finished = false;
        const timer = setTimeout(() => {
          if (!finished) {
            finished = true;
            reject(new Error("انتهت مهلة التسجيل دون استلام عينات من الميكروفون."));
          }
        }, (durationSec + 2.5) * 1000);

        workletNode.port.onmessage = (event) => {
          if (finished) return;
          const chunk = event.data;
          const copyLen = Math.min(chunk.length, targetSamples - offset);
          buffer.set(chunk.subarray(0, copyLen), offset);
          offset += copyLen;

          if (offset >= targetSamples) {
            finished = true;
            clearTimeout(timer);
            resolve();
          }
        };
      });

      source.disconnect();
      workletNode.disconnect();
      silentGain.disconnect();
      return { samples: buffer, sampleRate: sr, trackSettings };
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      if (workletUrl) URL.revokeObjectURL(workletUrl);
      if (rxCtx) rxCtx.close().catch(() => {});
    }
  }

  // ============================================================
  // 6) فك التشفير — المسار الأول: BFSK (Goertzel)
  // ============================================================
  function goertzelPower(samples, offset, win, coeff) {
    let s1 = 0;
    let s2 = 0;
    const len = win.length;
    for (let n = 0; n < len; n++) {
      const s0 = samples[offset + n] * win[n] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
  }

  function decodeBFSK(samples, sr, cfg) {
    const f0 = cfg.f0;
    const f1 = cfg.f1;
    const fNoise = (f0 + f1) / 2;

    const samplesPerBit = sr * cfg.bitDurationSec;
    const SUBSTEPS = 10;
    const stepSamples = samplesPerBit / SUBSTEPS;

    const guardStart = Math.round(sr * (cfg.bitDurationSec * 0.2));
    const winLen = Math.round(sr * (cfg.bitDurationSec * 0.7));

    const win = new Float32Array(winLen);
    for (let n = 0; n < winLen; n++) {
      win[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (winLen - 1)));
    }

    const coeff0 = 2 * Math.cos((2 * Math.PI * f0) / sr);
    const coeff1 = 2 * Math.cos((2 * Math.PI * f1) / sr);
    const coeffNoise = 2 * Math.cos((2 * Math.PI * fNoise) / sr);

    const numFrames = Math.floor((samples.length - guardStart - winLen) / stepSamples);
    const preamble = DSP_CONFIG.PREAMBLE;
    const totalBits = preamble.length + DSP_CONFIG.CODE_BITS + DSP_CONFIG.CRC_BITS;
    const maxStart = numFrames - 1 - (totalBits - 1) * SUBSTEPS;

    if (maxStart < 0) {
      return {
        ok: false,
        code: null,
        reason: "مدة التسجيل غير كافية لتحليل الحزمة.",
        diagnostics: { preambleHits: 0, crcHits: 0, bestSnrDb: null }
      };
    }

    const e0 = new Float64Array(numFrames);
    const e1 = new Float64Array(numFrames);

    for (let i = 0; i < numFrames; i++) {
      const offset = Math.round(i * stepSamples) + guardStart;
      e0[i] = goertzelPower(samples, offset, win, coeff0);
      e1[i] = goertzelPower(samples, offset, win, coeff1);
    }

    let preambleHits = 0;
    let crcHits = 0;
    let bestMatch = null;

    for (let k = 0; k <= maxStart; k++) {
      let preambleOk = true;
      for (let b = 0; b < preamble.length; b++) {
        const idx = k + b * SUBSTEPS;
        const bit = e1[idx] > e0[idx] ? "1" : "0";
        if (bit !== preamble[b]) {
          preambleOk = false;
          break;
        }
      }
      if (!preambleOk) continue;
      preambleHits += 1;

      let code16 = "";
      for (let b = 0; b < DSP_CONFIG.CODE_BITS; b++) {
        const idx = k + (preamble.length + b) * SUBSTEPS;
        code16 += e1[idx] > e0[idx] ? "1" : "0";
      }

      let rxCrc = "";
      for (let b = 0; b < DSP_CONFIG.CRC_BITS; b++) {
        const idx = k + (preamble.length + DSP_CONFIG.CODE_BITS + b) * SUBSTEPS;
        rxCrc += e1[idx] > e0[idx] ? "1" : "0";
      }

      if (computeCRC8(code16) !== rxCrc) continue;
      crcHits += 1;

      let sumWin = 0;
      let sumNoise = 0;
      for (let b = 0; b < totalBits; b++) {
        const idx = k + b * SUBSTEPS;
        sumWin += Math.max(e0[idx], e1[idx]);
        const offset = Math.round(idx * stepSamples) + guardStart;
        sumNoise += goertzelPower(samples, offset, win, coeffNoise);
      }

      const snrDb = 10 * Math.log10((sumWin + 1e-12) / (sumNoise + 1e-12));

      if (!bestMatch || snrDb > bestMatch.snrDb) {
        bestMatch = { code: code16, snrDb };
      }
    }

    const diagnostics = {
      preambleHits,
      crcHits,
      bestSnrDb: bestMatch ? Number(bestMatch.snrDb.toFixed(1)) : null
    };

    if (bestMatch && bestMatch.snrDb >= DSP_CONFIG.MIN_SNR_DB) {
      return {
        ok: true,
        code: bestMatch.code,
        snrDb: Number(bestMatch.snrDb.toFixed(1)),
        diagnostics
      };
    }

    let reason = "لم يتم التقاط حزمة صوتية سليمة.";
    if (preambleHits === 0) {
      reason = "لم يتم رصد بداية الإشارة (Preamble) — تأكد أن البث يعمل والصوت مرتفع.";
    } else if (crcHits === 0) {
      reason = "تم رصد الإشارة لكنها تضررت بالضوضاء أو الصدى (فشل فحص CRC-8).";
    } else if (bestMatch) {
      reason = `الإشارة ضعيفة مقارنة بالضوضاء (SNR: ${bestMatch.snrDb.toFixed(1)} dB).`;
    }

    return { ok: false, code: null, reason, diagnostics };
  }

  // ============================================================
  // 7) فك التشفير — المسار الثاني: Hybrid CSS + Soft Golay + Combining
  // ============================================================
  function designBlackmanLowpass(numTaps, cutoffHz, sr) {
    const h = new Float64Array(numTaps);
    const half = (numTaps - 1) / 2;
    const fc = cutoffHz / sr;
    let sum = 0;

    for (let i = 0; i < numTaps; i++) {
      const n = i - half;
      const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
      const w =
        0.42 -
        0.5 * Math.cos((2 * Math.PI * i) / (numTaps - 1)) +
        0.08 * Math.cos((4 * Math.PI * i) / (numTaps - 1));
      h[i] = sinc * w;
      sum += h[i];
    }
    for (let i = 0; i < numTaps; i++) h[i] /= sum;
    return h;
  }

  function downconvertAndDecimate(samples, sr, fCenter, cutoffHz) {
    const decFactor = Math.max(1, Math.floor(sr / 6000));
    const fsDec = sr / decFactor;
    const n = samples.length;

    // 1. خلط رباعي (I/Q Mixing) لنقل التردد المركزي إلى 0 Hz
    const mixI = new Float32Array(n);
    const mixQ = new Float32Array(n);
    const phaseStep = (2 * Math.PI * fCenter) / sr;
    const twoPi = 2 * Math.PI;
    let phase = 0;

    for (let i = 0; i < n; i++) {
      const s = samples[i] * 2;
      mixI[i] = s * Math.cos(phase);
      mixQ[i] = -s * Math.sin(phase);
      phase += phaseStep;
      if (phase >= twoPi) phase -= twoPi;
    }

    // 2. ترشيح تمرير منخفض (Blackman-Sinc، صفر تأخير طوري) + تخفيض العينات
    const numTaps = 2 * Math.round(sr / 1500) + 1; // 65 معاملاً عند 48kHz
    const half = (numTaps - 1) >> 1;
    const h = designBlackmanLowpass(numTaps, cutoffHz, sr);

    const outLen = Math.floor(n / decFactor);
    const bbI = new Float64Array(outLen);
    const bbQ = new Float64Array(outLen);

    for (let k = 0; k < outLen; k++) {
      const center = k * decFactor;
      let accI = 0;
      let accQ = 0;
      const start = Math.max(0, center - half);
      const end = Math.min(n - 1, center + half);
      for (let idx = start; idx <= end; idx++) {
        const coeff = h[idx - center + half];
        accI += mixI[idx] * coeff;
        accQ += mixQ[idx] * coeff;
      }
      bbI[k] = accI;
      bbQ[k] = accQ;
    }

    return { bbI, bbQ, fsDec, decFactor };
  }

  function makeBasebandChirpTemplate(numSamples, fsDec, bw, isUp, taperSec) {
    const rI = new Float64Array(numSamples);
    const rQ = new Float64Array(numSamples);
    const dur = numSamples / fsDec;
    const mu = (isUp ? 1 : -1) * (bw / dur);
    const taperSamples = Math.min(Math.round(fsDec * taperSec), Math.floor(numSamples / 4));

    let energy = 0;
    for (let m = 0; m < numSamples; m++) {
      const tMid = m / fsDec - 0.5 * dur;
      const theta = Math.PI * mu * tMid * tMid;
      let env = 1.0;
      if (taperSamples > 0) {
        if (m < taperSamples) {
          env = 0.5 * (1 - Math.cos((Math.PI * m) / taperSamples));
        } else if (m >= numSamples - taperSamples) {
          const rem = numSamples - 1 - m;
          env = 0.5 * (1 - Math.cos((Math.PI * rem) / taperSamples));
        }
      }
      rI[m] = env * Math.cos(theta);
      rQ[m] = env * Math.sin(theta);
      energy += rI[m] * rI[m] + rQ[m] * rQ[m];
    }

    // تطبيع الطاقة لتصبح 1.0 (يضمن دقة قياس SNR بالمقارنة مع أرضية الضوضاء)
    const invNorm = 1 / Math.sqrt(energy + 1e-18);
    for (let m = 0; m < numSamples; m++) {
      rI[m] *= invNorm;
      rQ[m] *= invNorm;
    }
    return { rI, rQ };
  }

  function correlateComplexAt(bbI, bbQ, offset, tpl) {
    const rI = tpl.rI;
    const rQ = tpl.rQ;
    const len = rI.length;
    let re = 0;
    let im = 0;
    for (let m = 0; m < len; m++) {
      const yi = bbI[offset + m];
      const yq = bbQ[offset + m];
      const ti = rI[m];
      const tq = rQ[m];
      re += yi * ti + yq * tq;
      im += yq * ti - yi * tq;
    }
    return Math.hypot(re, im);
  }

  function estimateMedian(arr, len) {
    const stride = Math.max(1, Math.floor(len / 4096));
    const sample = [];
    for (let i = 0; i < len; i += stride) {
      sample.push(arr[i]);
    }
    sample.sort((a, b) => a - b);
    return sample.length > 0 ? sample[sample.length >> 1] : 1e-12;
  }

  function extractPacketSoftSymbols(bbI, bbQ, startIdx, fsDec, cfg, tplUp, tplDown) {
    const soft48 = new Float64Array(DSP_CONFIG.HYBRID_CSS.CODED_BITS);
    const dataOffsetSec = cfg.syncSec + cfg.syncGapSec;
    let sumWinPower = 0;

    for (let b = 0; b < soft48.length; b++) {
      const symStart = Math.round(startIdx + (dataOffsetSec + b * cfg.symSec) * fsDec);
      const magUp = correlateComplexAt(bbI, bbQ, symStart, tplUp);
      const magDown = correlateComplexAt(bbI, bbQ, symStart, tplDown);
      soft48[b] = magUp - magDown;
      const winMag = magUp > magDown ? magUp : magDown;
      sumWinPower += winMag * winMag;
    }

    return {
      soft48,
      meanWinPower: sumWinPower / soft48.length
    };
  }

  function decodeHybridCSS(samples, sr, cfg) {
    const hc = DSP_CONFIG.HYBRID_CSS;
    const fCenter = 0.5 * (cfg.fLow + cfg.fHigh);
    const bw = cfg.fHigh - cfg.fLow;

    // 1. تحويل للتردد الأساسي + تخفيض العينات
    const { bbI, bbQ, fsDec } = downconvertAndDecimate(samples, sr, fCenter, bw * 0.95);
    const nDec = bbI.length;

    const syncLen = Math.round(cfg.syncSec * fsDec);
    const symLen = Math.round(cfg.symSec * fsDec);
    const activeLen = Math.ceil(cfg.activeSec * fsDec);
    const cycleLen = Math.round(cfg.cycleSec * fsDec);
    const maxValidStart = nDec - activeLen - 2;

    if (maxValidStart <= 0) {
      return {
        ok: false,
        code: null,
        reason: "مدة التسجيل غير كافية لتحليل حزمة Hybrid CSS.",
        diagnostics: { syncPeaks: 0, syncSnrDb: null, crcHits: 0, hardErrors: null, combinedUsed: false }
      };
    }

    // 2. قوالب الارتباط المطابقة (Unit-Energy Normalized)
    const syncTpl = makeBasebandChirpTemplate(syncLen, fsDec, bw, true, cfg.taperSec);
    const tplUp = makeBasebandChirpTemplate(symLen, fsDec, bw, true, cfg.taperSec);
    const tplDown = makeBasebandChirpTemplate(symLen, fsDec, bw, false, cfg.taperSec);

    // 3. ارتباط متقاطع سريع لنبضة التزامن عبر FFT
    const fftSize = nextPow2(nDec + syncLen);
    const yRe = new Float64Array(fftSize);
    const yIm = new Float64Array(fftSize);
    const hRe = new Float64Array(fftSize);
    const hIm = new Float64Array(fftSize);

    yRe.set(bbI);
    yIm.set(bbQ);
    hRe.set(syncTpl.rI);
    hIm.set(syncTpl.rQ);

    fftInPlace(yRe, yIm, false);
    fftInPlace(hRe, hIm, false);

    // Y * conj(H)
    for (let i = 0; i < fftSize; i++) {
      const yr = yRe[i];
      const yi = yIm[i];
      const hr = hRe[i];
      const hi = hIm[i];
      yRe[i] = yr * hr + yi * hi;
      yIm[i] = yi * hr - yr * hi;
    }
    fftInPlace(yRe, yIm, true);

    const corrPower = new Float64Array(maxValidStart + 1);
    for (let k = 0; k <= maxValidStart; k++) {
      corrPower[k] = yRe[k] * yRe[k] + yIm[k] * yIm[k];
    }

    // تقدير أرضية الضوضاء عبر الوسيط (مقاوم لوجود قمم الإشارة)
    const medianPower = estimateMedian(corrPower, corrPower.length);
    const noisePower = Math.max(medianPower / Math.LN2, 1e-18);

    // 4. استخراج أقوى قمم التزامن المتباعدة
    const minSep = Math.round(0.5 * cycleLen);
    const peaks = [];
    const suppressed = new Uint8Array(corrPower.length);

    for (let p = 0; p < 5; p++) {
      let bestIdx = -1;
      let bestVal = 0;
      for (let k = 0; k < corrPower.length; k++) {
        if (!suppressed[k] && corrPower[k] > bestVal) {
          bestVal = corrPower[k];
          bestIdx = k;
        }
      }
      if (bestIdx < 0) break;

      const syncSnrDb = 10 * Math.log10(bestVal / noisePower);
      if (syncSnrDb < hc.MIN_SYNC_SNR_DB - 2.0) break;

      peaks.push({ idx: bestIdx, power: bestVal, syncSnrDb });

      const lo = Math.max(0, bestIdx - minSep);
      const hi = Math.min(corrPower.length - 1, bestIdx + minSep);
      for (let k = lo; k <= hi; k++) suppressed[k] = 1;
    }

    if (peaks.length === 0) {
      let maxVal = 0;
      for (let k = 0; k < corrPower.length; k++) {
        if (corrPower[k] > maxVal) maxVal = corrPower[k];
      }
      const bestSyncDb = Number((10 * Math.log10(maxVal / noisePower)).toFixed(1));
      return {
        ok: false,
        code: null,
        reason: `لم يتم رصد نبضة التزامن (Sync Chirp) — أقوى قمة: ${bestSyncDb} dB.`,
        diagnostics: {
          syncPeaks: 0,
          syncSnrDb: bestSyncDb,
          crcHits: 0,
          hardErrors: null,
          combinedUsed: false
        }
      };
    }

    // 5. استخراج الحزم + الدمج الناعم عبر التكرارات (Soft Combining)
    const driftTol = Math.round(0.012 * fsDec); // ±12ms لتعويض اختلاف الساعة بين الجهازين
    let crcHits = 0;
    let bestAccepted = null;
    let lowestHardErrors = 48;

    function findLocalPeakNear(targetIdx) {
      const lo = Math.max(0, targetIdx - driftTol);
      const hi = Math.min(maxValidStart, targetIdx + driftTol);
      if (lo > hi) return -1;
      let bestI = lo;
      let bestV = corrPower[lo];
      for (let i = lo + 1; i <= hi; i++) {
        if (corrPower[i] > bestV) {
          bestV = corrPower[i];
          bestI = i;
        }
      }
      return bestI;
    }

    function evaluateCandidate(soft48, symSnrDb, syncSnrDb, combinedUsed) {
      const dec = decodePayloadGolayInterleaved(soft48);
      if (dec.hardErrors < lowestHardErrors) lowestHardErrors = dec.hardErrors;
      if (!dec.crcOk) return;
      crcHits += 1;

      if (
        syncSnrDb >= hc.MIN_SYNC_SNR_DB &&
        symSnrDb >= hc.MIN_SYMBOL_SNR_DB &&
        dec.maxBlockErrors <= hc.MAX_BLOCK_ERRORS
      ) {
        // نفضّل الأقل أخطاء أولية ثم الأعلى SNR
        const rank = symSnrDb - dec.hardErrors * 1.5 + (combinedUsed ? 1.0 : 0);
        if (!bestAccepted || rank > bestAccepted.rank) {
          bestAccepted = {
            code: dec.code,
            snrDb: Number(symSnrDb.toFixed(1)),
            syncSnrDb: Number(syncSnrDb.toFixed(1)),
            hardErrors: dec.hardErrors,
            combinedUsed,
            rank
          };
        }
      }
    }

    const extractedCache = new Map();
    function getExtracted(idx) {
      if (!extractedCache.has(idx)) {
        extractedCache.set(idx, extractPacketSoftSymbols(bbI, bbQ, idx, fsDec, cfg, tplUp, tplDown));
      }
      return extractedCache.get(idx);
    }

    for (const pk of peaks) {
      const pkt1 = getExtracted(pk.idx);
      const snr1 = 10 * Math.log10(pkt1.meanWinPower / noisePower);

      // محاولة الحزمة المفردة أولاً
      evaluateCandidate(pkt1.soft48, snr1, pk.syncSnrDb, false);

      // البحث عن الحزمة المكررة التالية أو السابقة للدمج الناعم (+3 dB)
      const neighborTargets = [pk.idx + cycleLen, pk.idx - cycleLen];
      for (const target of neighborTargets) {
        if (target < 0 || target > maxValidStart) continue;
        const idx2 = findLocalPeakNear(target);
        if (idx2 < 0) continue;

        const pkt2 = getExtracted(idx2);
        const combinedSoft = new Float64Array(hc.CODED_BITS);
        for (let b = 0; b < hc.CODED_BITS; b++) {
          combinedSoft[b] = pkt1.soft48[b] + pkt2.soft48[b];
        }
        const snr2 = 10 * Math.log10(pkt2.meanWinPower / noisePower);
        // جمع دورتين يجمع ضوضاءهما أيضاً، لذلك نقسم على ضعف أرضية الضوضاء
        const combinedSnr =
          10 * Math.log10((pkt1.meanWinPower + pkt2.meanWinPower) / (2 * noisePower));
        const pairSyncDb = Math.max(pk.syncSnrDb, 10 * Math.log10(corrPower[idx2] / noisePower));

        evaluateCandidate(combinedSoft, combinedSnr, pairSyncDb, true);
        evaluateCandidate(pkt2.soft48, snr2, 10 * Math.log10(corrPower[idx2] / noisePower), false);
      }
    }

    const topSyncDb = Number(peaks[0].syncSnrDb.toFixed(1));
    if (bestAccepted) {
      return {
        ok: true,
        code: bestAccepted.code,
        snrDb: bestAccepted.snrDb,
        diagnostics: {
          syncPeaks: peaks.length,
          syncSnrDb: bestAccepted.syncSnrDb,
          crcHits,
          hardErrors: bestAccepted.hardErrors,
          combinedUsed: bestAccepted.combinedUsed
        }
      };
    }

    let reason = "تم رصد نبضة التزامن لكن تعذّر فك الحزمة بدقة كافية.";
    if (crcHits === 0) {
      reason = `تم رصد التزامن (${topSyncDb} dB) لكن الإشارة تضررت فوق حد التصحيح (أقل أخطاء: ${lowestHardErrors}/48).`;
    } else {
      reason = "تم فك الكود لكنه لم يستوفِ بوابة جودة الإشارة (SNR / أخطاء البتات).";
    }

    return {
      ok: false,
      code: null,
      reason,
      diagnostics: {
        syncPeaks: peaks.length,
        syncSnrDb: topSyncDb,
        crcHits,
        hardErrors: lowestHardErrors,
        combinedUsed: false
      }
    };
  }

  // ============================================================
  // 8) واجهة الاستقبال الموحدة والمتوازية
  // ============================================================
  async function captureAudio(durationSec = null, modeOrOptions = null) {
    const cfg = resolveConfig(modeOrOptions);
    const dur = Number(durationSec) || cfg.recordDurationSec;
    try {
      const { samples, sampleRate, trackSettings } = await recordRawAudio(dur);
      return { ok: true, samples, sampleRate, trackSettings, durationSec: dur };
    } catch (err) {
      return {
        ok: false,
        samples: null,
        sampleRate: null,
        durationSec: dur,
        reason: "تعذر فتح الميكروفون: " + err.message
      };
    }
  }

  function decodeCapturedAudio(samples, sampleRate, modeOrOptions = null) {
    const cfg = resolveConfig(modeOrOptions);
    const maxFreq = cfg.protocol === "hybrid_css" ? cfg.fHigh : Math.max(cfg.f0, cfg.f1);
    if (sampleRate < maxFreq * 2 + 2000) {
      return {
        ok: false,
        code: null,
        sampleRate,
        mode: cfg.mode,
        protocol: cfg.protocol,
        reason: `معدل العينات (${sampleRate} Hz) لا يكفي لالتقاط التردد ${maxFreq} Hz.`,
        diagnostics: { preambleHits: 0, syncPeaks: 0, crcHits: 0, bestSnrDb: null }
      };
    }

    const t0 = performance.now();
    const result =
      cfg.protocol === "hybrid_css"
        ? decodeHybridCSS(samples, sampleRate, cfg)
        : decodeBFSK(samples, sampleRate, cfg);
    const decodeMs = Math.round(performance.now() - t0);

    return {
      ...result,
      decodeMs,
      sampleRate,
      mode: cfg.mode,
      protocol: cfg.protocol,
      f0: cfg.f0,
      f1: cfg.f1
    };
  }

  async function receiveSound(modeOrOptions = null) {
    const cfg = resolveConfig(modeOrOptions);
    const cap = await captureAudio(cfg.recordDurationSec, cfg);
    if (!cap.ok) {
      return {
        ok: false,
        code: null,
        mode: cfg.mode,
        protocol: cfg.protocol,
        reason: cap.reason,
        diagnostics: { preambleHits: 0, syncPeaks: 0, crcHits: 0, bestSnrDb: null }
      };
    }
    const result = decodeCapturedAudio(cap.samples, cap.sampleRate, cfg);
    result.diagnostics.trackSettings = cap.trackSettings;
    return result;
  }

  // ============================================================
  // 9) الاختبار المخبري الذاتي الرقمي (بدون ميكروفون)
  // ============================================================
  function runHybridSelfTest() {
    const report = [];

    // اختبار 1: إثبات أن المسافة الدنيا لشيفرة Golay(24,12) هي 8 بالضبط
    const table = ensureGolayTable();
    let minWeight = 24;
    for (let m = 1; m < 4096; m++) {
      const w = popcount24(table[m]);
      if (w < minWeight) minWeight = w;
    }
    report.push({
      name: "1. فحص مصفوفة Golay(24,12) (المتوقع d_min = 8)",
      pass: minWeight === 8,
      detail: `d_min = ${minWeight}`
    });

    // اختبار 2: تصحيح 6 أخطاء متتالية (Burst Error) عبر Interleaving + Soft Golay
    const testCode = "1011010011001010";
    const bits48 = encodePayloadGolayInterleaved(testCode);
    const soft48 = new Float64Array(48);
    for (let i = 0; i < 48; i++) soft48[i] = bits48[i] ? 1.0 : -1.0;
    for (let i = 10; i < 16; i++) soft48[i] = -soft48[i]; // قلب 6 بتات متتالية
    const burstDec = decodePayloadGolayInterleaved(soft48);
    report.push({
      name: "2. تصحيح 6 أخطاء متتالية (Burst Error)",
      pass: burstDec.ok && burstDec.code === testCode,
      detail: `decoded=${burstDec.code}, hardErrors=${burstDec.hardErrors}, crcOk=${burstDec.crcOk}`
    });

    // اختبار 3: محاكاة قناة صوتية قاسية (18-19.2 kHz + صدى 8ms + ضوضاء كلام ×5 + ضوضاء بيضاء -3 dB)
    const sr = 48000;
    const cfg = resolveConfig({ protocol: "hybrid_css", mode: "ultrasonic" });
    const cycle = synthesizeHybridCssCycle(testCode, sr, cfg).data;
    const recLen = Math.ceil(sr * cfg.recordDurationSec);
    const rx = new Float32Array(recLen);

    // إزاحة بداية عشوائية (أسوأ توقيت ضغط: منتصف الحزمة)
    const startShift = Math.round(sr * 0.73);
    const echoDelay = Math.round(sr * 0.008); // صدى بعد 8ms

    // توليد ضوضاء غاوسية (Box-Muller) + ضوضاء كلام منخفضة التردد
    let sigPow = 0;
    for (let i = 0; i < recLen; i++) {
      const idx = (i + startShift) % cycle.length;
      const direct = cycle[idx];
      const echo = i >= echoDelay ? 0.5 * cycle[(i - echoDelay + startShift) % cycle.length] : 0;
      const clean = direct + echo;
      rx[i] = clean;
      sigPow += direct * direct;
    }
    const sigRms = Math.sqrt(sigPow / recLen);
    // ضبط الضوضاء البيضاء لتكون أقوى من الإشارة (+3 dB ضوضاء => SNR دخل = -3 dB)
    const noiseStd = sigRms * Math.pow(10, 3 / 20);
    for (let i = 0; i < recLen; i++) {
      const u1 = Math.max(1e-7, Math.random());
      const u2 = Math.random();
      const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const voice = 4.0 * sigRms * (Math.sin((2 * Math.PI * 450 * i) / sr) + Math.sin((2 * Math.PI * 1100 * i) / sr));
      rx[i] += noiseStd * gauss + voice;
    }

    const simRes = decodeCapturedAudio(rx, sr, { protocol: "hybrid_css", mode: "ultrasonic" });
    report.push({
      name: "3. محاكاة كاملة (صدى 8ms + كلام ×4 + ضوضاء -3 dB)",
      pass: simRes.ok && simRes.code === testCode,
      detail: simRes.ok
        ? `نجاح في ${simRes.decodeMs}ms | SNR: +${simRes.snrDb}dB | sync: ${simRes.diagnostics.syncSnrDb}dB | أخطاء مصحّحة: ${simRes.diagnostics.hardErrors} | دمج: ${simRes.diagnostics.combinedUsed}`
        : `فشل: ${simRes.reason}`
    });

    // اختبار 4: التأكد من رفض الضوضاء الصافية (فحص FAR)
    const pureNoise = new Float32Array(recLen);
    for (let i = 0; i < recLen; i++) pureNoise[i] = (Math.random() * 2 - 1) * 0.2;
    const noiseRes = decodeCapturedAudio(pureNoise, sr, { protocol: "hybrid_css", mode: "ultrasonic" });
    report.push({
      name: "4. رفض الضوضاء الصافية (اختبار الأمان FAR)",
      pass: !noiseRes.ok,
      detail: !noiseRes.ok ? `مرفوض بنجاح (${noiseRes.reason})` : `تحذير: قبول خاطئ ${noiseRes.code}`
    });

    return {
      allPassed: report.every((r) => r.pass),
      report
    };
  }

  const api = {
    DSP_CONFIG,
    getAudioMode,
    setAudioMode,
    getAudioProtocol,
    setAudioProtocol,
    getAudioConfig,
    unlockAudio,
    getTxState,
    computeCRC8,
    buildPacket,
    sendSound,
    stopSound,
    captureAudio,
    decodeCapturedAudio,
    receiveSound,
    runHybridSelfTest
  };

  global.DSP = api;
  global.DSP_CONFIG = DSP_CONFIG;
  global.getAudioMode = getAudioMode;
  global.setAudioMode = setAudioMode;
  global.getAudioProtocol = getAudioProtocol;
  global.setAudioProtocol = setAudioProtocol;
  global.getAudioConfig = getAudioConfig;
  global.unlockAudio = unlockAudio;
  global.getTxState = getTxState;
  global.computeCRC8 = computeCRC8;
  global.buildPacket = buildPacket;
  global.sendSound = sendSound;
  global.stopSound = stopSound;
  global.captureAudio = captureAudio;
  global.decodeCapturedAudio = decodeCapturedAudio;
  global.receiveSound = receiveSound;
  global.runHybridSelfTest = runHybridSelfTest;
})(window);