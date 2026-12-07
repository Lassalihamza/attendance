// ============================================================
// وحدة معالجة الإشارة الصوتية (DSP) — النسخة المحسّنة (MVP v1.2)
// ============================================================
(function (global) {
  "use strict";

  const DSP_CONFIG = {
    PREAMBLE: "10110010",       // 8 بتات بداية ثابتة للتزامن
    CODE_BITS: 16,              // طول كود التحدي من الخادم
    CRC_BITS: 8,                // طول فحص الأخطاء CRC-8
    BIT_DURATION_SEC: 0.05,     // 50ms لكل بت (20 بت/ثانية)
    GAP_SEC: 0.2,               // 200ms صمت بين كل تكرار وآخر
    RECORD_DURATION_SEC: 5.2,   // يضمن حزمتين كاملتين في أسوأ توقيت: (2+1)*1.8 - 0.2 = 5.2s
    MIN_SNR_DB: 6,              // أقل SNR مقبول لرفض الضوضاء العشوائية
    DEFAULT_MODE: "ultrasonic",
    MODES: {
      ultrasonic: { f0: 18000, f1: 18800, gain: 0.85 },
      audible: { f0: 2000, f1: 2800, gain: 0.15 }
    }
  };

  let currentMode = DSP_CONFIG.DEFAULT_MODE;
  let txCtx = null;
  let currentSource = null;
  let currentStopResolver = null;
  let txSessionToken = 0;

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

  function unlockAudio() {
    try {
      const ctx = ensureTxContext();
      if (ctx.state === "suspended") {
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

  function resolveConfig(modeOrOptions) {
    let mode = currentMode;
    let opts = {};

    if (typeof modeOrOptions === "string") {
      mode = modeOrOptions;
    } else if (modeOrOptions && typeof modeOrOptions === "object") {
      opts = modeOrOptions;
      if (opts.mode === "audible" || opts.mode === "ultrasonic") {
        mode = opts.mode;
      }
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

    return { mode, f0, f1, gain, bitDurationSec, recordDurationSec };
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
    const packetBits = buildPacket(code);
    const ctx = ensureTxContext();

    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    if (myToken !== txSessionToken) {
      return {
        packetBits,
        durationSec,
        mode: cfg.mode,
        f0: cfg.f0,
        f1: cfg.f1,
        sampleRate: ctx.sampleRate,
        stoppedEarly: true
      };
    }

    const sr = ctx.sampleRate;
    const samplesPerBit = Math.round(sr * cfg.bitDurationSec);
    const packetSamples = packetBits.length * samplesPerBit;
    const gapSamples = Math.round(sr * DSP_CONFIG.GAP_SEC);
    const totalCycleSamples = packetSamples + gapSamples;

    const buffer = ctx.createBuffer(1, totalCycleSamples, sr);
    const data = buffer.getChannelData(0);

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
          packetBits,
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
  // قسم الاستقبال وفك التشفير (Goertzel + Sync + CRC-8 + Diagnostics)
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

    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    const rxCtx = new AudioCtx();
    if (rxCtx.state === "suspended") {
      await rxCtx.resume();
    }

    if (!rxCtx.audioWorklet) {
      stream.getTracks().forEach((t) => t.stop());
      await rxCtx.close();
      throw new Error("المتصفح لا يدعم AudioWorklet (تحقق من HTTPS أو حدّث المتصفح).");
    }

    const sr = rxCtx.sampleRate;
    const targetSamples = Math.ceil(sr * durationSec);
    const buffer = new Float32Array(targetSamples);
    let offset = 0;

    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    const workletUrl = URL.createObjectURL(blob);

    try {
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
      return { samples: buffer, sampleRate: sr };
    } finally {
      URL.revokeObjectURL(workletUrl);
      stream.getTracks().forEach((t) => t.stop());
      await rxCtx.close();
    }
  }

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

  /**
   * المرحلة 1 من الاستقبال المتوازي: تسجيل الصوت الخام فوراً دون انتظار الشبكة
   */
  async function captureAudio(durationSec = DSP_CONFIG.RECORD_DURATION_SEC) {
    try {
      const { samples, sampleRate } = await recordRawAudio(durationSec);
      return { ok: true, samples, sampleRate, durationSec };
    } catch (err) {
      return {
        ok: false,
        samples: null,
        sampleRate: null,
        durationSec,
        reason: "تعذر فتح الميكروفون: " + err.message
      };
    }
  }

  /**
   * المرحلة 2 من الاستقبال المتوازي: فك التشفير بعد وصول معاملات الجلسة من الخادم
   */
  function decodeCapturedAudio(samples, sampleRate, modeOrOptions = null) {
    const cfg = resolveConfig(modeOrOptions);
    const maxFreq = Math.max(cfg.f0, cfg.f1);
    if (sampleRate < maxFreq * 2 + 2000) {
      return {
        ok: false,
        code: null,
        sampleRate,
        mode: cfg.mode,
        reason: `معدل العينات (${sampleRate} Hz) لا يكفي لالتقاط التردد ${maxFreq} Hz.`,
        diagnostics: { preambleHits: 0, crcHits: 0, bestSnrDb: null }
      };
    }

    const t0 = performance.now();
    const result = decodeBFSK(samples, sampleRate, cfg);
    const decodeMs = Math.round(performance.now() - t0);

    return {
      ...result,
      decodeMs,
      sampleRate,
      mode: cfg.mode,
      f0: cfg.f0,
      f1: cfg.f1
    };
  }

  /**
   * الدالة الموحدة (تُستخدم في الاختبار المعزول أو عند توفر المعاملات مسبقاً)
   */
  async function receiveSound(modeOrOptions = null) {
    const cfg = resolveConfig(modeOrOptions);
    const cap = await captureAudio(cfg.recordDurationSec);
    if (!cap.ok) {
      return {
        ok: false,
        code: null,
        mode: cfg.mode,
        reason: cap.reason,
        diagnostics: { preambleHits: 0, crcHits: 0, bestSnrDb: null }
      };
    }
    return decodeCapturedAudio(cap.samples, cap.sampleRate, cfg);
  }

  const api = {
    DSP_CONFIG,
    getAudioMode,
    setAudioMode,
    getAudioConfig,
    unlockAudio,
    computeCRC8,
    buildPacket,
    sendSound,
    stopSound,
    captureAudio,
    decodeCapturedAudio,
    receiveSound
  };

  global.DSP = api;
  global.DSP_CONFIG = DSP_CONFIG;
  global.getAudioMode = getAudioMode;
  global.setAudioMode = setAudioMode;
  global.getAudioConfig = getAudioConfig;
  global.unlockAudio = unlockAudio;
  global.computeCRC8 = computeCRC8;
  global.buildPacket = buildPacket;
  global.sendSound = sendSound;
  global.stopSound = stopSound;
  global.captureAudio = captureAudio;
  global.decodeCapturedAudio = decodeCapturedAudio;
  global.receiveSound = receiveSound;
})(window);