// Run: node test_dsp.mjs [path/to/dsp.js]
// Seeded, no dependencies. The optional path measures another dsp.js with the same trials.
// ONLY="bfsk fake" runs only the scenarios whose name contains that text.
// Scenarios run in parallel; each has its own random stream, so the results do not depend on order.
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const SR = 48000;
const SEED = Number(process.env.SEED) || 20260101;
const FALSE_TRIALS = Math.max(500, Number(process.env.FALSE_TRIALS) || 500);
const SIGNAL_TRIALS = Number(process.env.SIGNAL_TRIALS) || 40;
const source = readFileSync(
  process.argv[2] || fileURLToPath(new URL("./static/dsp.js", import.meta.url)), "utf8");

// ------------------------------------------------------------ browser stand-ins
function loadDsp({ AudioContext, navigator = {}, AudioWorkletNode } = {}) {
  const window = { AudioContext };
  new Function("window", "navigator", "AudioWorkletNode", source)(window, navigator, AudioWorkletNode);
  return window.DSP;
}

let lastBuffer = null;
class FakeTxContext {
  state = "running";
  sampleRate = SR;
  currentTime = 0;
  createBuffer(_, length) {
    lastBuffer = new Float32Array(length);
    return { getChannelData: () => lastBuffer };
  }
  createBufferSource() {
    return { connect() {}, disconnect() {}, start() {}, stop() {} };
  }
}
const DSP = loadDsp({ AudioContext: FakeTxContext });

/** The exact loop the teacher page would play. */
async function transmit(code, opts) {
  const done = DSP.sendSound(code, 1, opts);
  await new Promise(setImmediate); // the buffer is created after the async resume step
  DSP.stopSound();
  const { packetBits } = await done;
  return { cycle: lastBuffer, packetBits };
}

// ------------------------------------------------------------ seeded channel
let rngState = 0;
function rand() { // mulberry32
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
/** Each scenario gets its own stream, so adding one never changes another. */
function seedFor(name) {
  let h = SEED | 0;
  for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  rngState = h;
}
const randomBits = (n) => Array.from({ length: n }, () => (rand() < 0.5 ? "0" : "1")).join("");
/** Gaussian quantiles: one 32-bit draw gives two samples (much faster than Box-Muller). */
const GAUSS = new Float32Array(65536);
for (let x = -5, cdf = 0, k = 0; k < 65536; x += 1e-4) {
  cdf += (1e-4 * Math.exp(-0.5 * x * x)) / Math.sqrt(2 * Math.PI);
  while (k < 65536 && ((k + 0.5) / 65536 <= cdf || x > 4.9)) GAUSS[k++] = x;
}
function addNoise(rx, std) {
  for (let i = 0; i < rx.length; i += 2) {
    const u = (rand() * 4294967296) >>> 0;
    rx[i] += std * GAUSS[u >>> 16];
    if (i + 1 < rx.length) rx[i + 1] += std * GAUSS[u & 65535];
  }
  return rx;
}
function rms(x) {
  let s = 0;
  for (const v of x) s += v * v;
  return Math.sqrt(s / x.length);
}
/** Direct path + 80 decaying reflections; the loop makes the tail wrap around. */
function reverberate(cycle, rt60, directToReverbDb) {
  const taps = Array.from({ length: 80 }, () => {
    const delay = 0.003 + rand() * rt60;
    return { d: Math.round(delay * SR), g: (rand() * 2 - 1) * Math.pow(10, (-3 * delay) / rt60) };
  });
  const energy = Math.sqrt(taps.reduce((s, t) => s + t.g * t.g, 0));
  const scale = Math.pow(10, -directToReverbDb / 20) / energy;
  const out = Float32Array.from(cycle);
  for (const { d, g } of taps) {
    for (let i = 0; i < out.length; i++) out[i] += scale * g * cycle[(i + cycle.length - (d % cycle.length)) % cycle.length];
  }
  return out;
}
function record(cycle, snrDb, opts) {
  const rx = new Float32Array(Math.ceil(SR * DSP.getAudioConfig(opts).recordDurationSec));
  const shift = Math.floor(rand() * cycle.length);
  for (let i = 0; i < rx.length; i++) rx[i] = cycle[(i + shift) % cycle.length];
  return addNoise(rx, rms(cycle) * Math.pow(10, -snrDb / 20));
}

// ------------------------------------------------------------ reporting
let results = [];
function check(name, pass, detail = "") {
  results.push({ pass, line: `${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  ->  " + detail : ""}` });
}

/** snrDb: broadband (0-24 kHz) signal-to-noise at the microphone. */
async function signalScenario(name, protocol, mode, snrDb, minRate, reverb) {
  seedFor(name);
  const opts = { protocol, mode };
  let good = 0, wrong = 0;
  for (let t = 0; t < SIGNAL_TRIALS; t++) {
    const code = randomBits(16);
    let { cycle } = await transmit(code, opts);
    if (reverb) cycle = reverberate(cycle, reverb.rt60, reverb.drr);
    const res = DSP.decodeCapturedAudio(record(cycle, snrDb, opts), SR, opts);
    if (res.ok) res.code === code ? good++ : wrong++;
  }
  check(name, good / SIGNAL_TRIALS >= minRate && wrong === 0,
    `${good}/${SIGNAL_TRIALS} correct, ${wrong} wrong (need >= ${Math.round(minRate * 100)}%, 0 wrong)`);
}

async function falseScenario(name, protocol, maxFalse, makeRecording, note = "") {
  seedFor(name);
  const opts = { protocol, mode: "ultrasonic" };
  let falseDecodes = 0;
  for (let t = 0; t < FALSE_TRIALS; t++) {
    if (DSP.decodeCapturedAudio(await makeRecording(opts), SR, opts).ok) falseDecodes++;
  }
  check(name, falseDecodes <= maxFalse * FALSE_TRIALS,
    `${falseDecodes}/${FALSE_TRIALS} false decodes (allowed ${Math.floor(maxFalse * FALSE_TRIALS)})${note}`);
}

const noiseOnly = (opts) =>
  addNoise(new Float32Array(Math.ceil(SR * DSP.getAudioConfig(opts).recordDurationSec)), 0.1);

/** Real sync/preamble in every cycle, silence where the data should be, then noise. */
async function syncThenNoise(opts) {
  const { cycle } = await transmit(randomBits(16), opts);
  const level = rms(cycle);
  cycle.fill(0, Math.round(SR * (opts.protocol === "bfsk" ? 0.4 : 0.12)));
  return addNoise(record(cycle, 200, opts), level * Math.pow(10, (-24 + 36 * rand()) / 20));
}

/** Real sync/preamble followed by strong, repeated, random symbols: only the code can reject it. */
async function syncThenRandomSymbols(opts) {
  const { cycle, packetBits } = await transmit("1011010011001010", opts);
  const css = opts.protocol === "hybrid_css";
  const start = css ? Math.round(SR * 0.12) + Math.round(SR * 0.044) : SR * 0.4;
  const symLen = SR * (css ? 0.032 : 0.05);
  const bits = css ? packetBits : packetBits.slice(8);
  const symbol = (bit) => {
    // An interior symbol: the last BFSK one is faded out.
    const at = start + bits.slice(0, -1).indexOf(bit) * symLen;
    return cycle.slice(at, at + symLen);
  };
  const wave = { 0: symbol("0"), 1: symbol("1") };
  [...randomBits(bits.length)].forEach((bit, i) => cycle.set(wave[bit], start + i * symLen));
  return record(cycle, 0, opts);
}

// ------------------------------------------------------------ microphone lifecycle
async function micScenarios() {
  const run = async (contextBehaviour) => {
    let stopped = 0;
    const track = { stop: () => stopped++, getSettings: () => ({ sampleRate: SR, noiseSuppression: true }) };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    class Ctx {
      state = "suspended";
      sampleRate = SR;
      destination = {};
      audioWorklet = { addModule: async () => {} };
      constructor() { if (contextBehaviour === "throws") throw new Error("no context"); }
      resume() {
        if (contextBehaviour === "rejects") return Promise.reject(new Error("denied"));
        if (contextBehaviour === "hangs") return new Promise(() => {});
        this.state = "running";
        return Promise.resolve();
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
      async close() {}
    }
    class Node {
      port = {};
      constructor() { setTimeout(() => this.port.onmessage({ data: new Float32Array(SR) }), 5); }
      connect() {}
      disconnect() {}
    }
    const dsp = loadDsp({
      AudioContext: Ctx, AudioWorkletNode: Node,
      navigator: { mediaDevices: { getUserMedia: async () => stream } }
    });
    let timer;
    const guard = new Promise((r) => { timer = setTimeout(() => r("hung"), 8000); });
    const result = await Promise.race([dsp.captureAudio(0.1), guard]);
    clearTimeout(timer);
    return { result, stopped };
  };
  for (const behaviour of ["throws", "rejects", "hangs"]) {
    const { result, stopped } = await run(behaviour);
    check(`mic released when AudioContext ${behaviour}`, result !== "hung" && !result.ok && stopped > 0,
      result === "hung" ? "capture never returned" : `tracks stopped: ${stopped > 0}`);
  }
  const { result, stopped } = await run("works");
  check("capture succeeds and reports track settings",
    result.ok && stopped > 0 && result.trackSettings?.noiseSuppression === true);
}

// ------------------------------------------------------------ scenarios
const jobs = [];
function job(name, run) {
  if (name.includes(process.env.ONLY || "")) jobs.push(run);
}
function signal(protocol, mode, snrDb, minRate, reverb = null) {
  const name = `${protocol} ${mode} ${snrDb} dB` +
    (reverb ? ` reverb RT60=${reverb.rt60}s DRR=${reverb.drr}dB` : " white noise");
  job(name, () => signalScenario(name, protocol, mode, snrDb, minRate, reverb));
}
function falseDecodes(protocol, kind, maxFalse, makeRecording, note) {
  const name = `${protocol} ${kind}`;
  job(name, () => falseScenario(name, protocol, maxFalse, makeRecording, note));
}

job("mic", micScenarios);

// The last level of each group is past the design limit: only wrong codes fail there.
for (const [snr, rate] of [[-16, 0.98], [-18, 0.95], [-20, 0.9], [-22, 0]]) {
  signal("hybrid_css", "ultrasonic", snr, rate);
}
signal("hybrid_css", "audible", -16, 0.98);
for (const [rt60, drr, snr, rate] of [[0.3, 3, -6, 0.95], [0.5, 0, -6, 0.9], [0.8, 0, -10, 0.9], [0.8, -3, -10, 0]]) {
  signal("hybrid_css", "ultrasonic", snr, rate, { rt60, drr });
}
for (const [snr, rate] of [[-6, 0.98], [-10, 0.95], [-14, 0]]) {
  signal("bfsk", "ultrasonic", snr, rate);
}
signal("bfsk", "audible", -6, 0.98);
for (const [rt60, drr, snr, rate] of [[0.3, 3, -6, 0.9], [0.5, 0, -6, 0]]) {
  signal("bfsk", "ultrasonic", snr, rate, { rt60, drr });
}

falseDecodes("hybrid_css", "noise only", 0, noiseOnly);
falseDecodes("hybrid_css", "fake sync + noise", 0, syncThenNoise);
// Strong random symbols pass every SNR gate. About 32% are within 3 errors of a codeword in
// both blocks and 1/256 of those pass CRC-8, so roughly 0.1-0.3% per recording is unavoidable.
falseDecodes("hybrid_css", "fake sync + random symbols", 0.004, syncThenRandomSymbols);
falseDecodes("bfsk", "noise only", 0, noiseOnly);
// Known weakness, only capped here: BFSK has CRC-8 but no error-correction margin to check.
const known = " KNOWN BFSK LIMIT";
falseDecodes("bfsk", "fake sync + noise", 0.12, syncThenNoise, known);
falseDecodes("bfsk", "fake sync + random symbols", 0.04, syncThenRandomSymbols, known);

if (isMainThread) {
  const started = Date.now();
  console.log(`seed=${SEED}, ${SIGNAL_TRIALS} trials per signal scenario, ${FALSE_TRIALS} per false-decode scenario\n`);
  const reports = new Array(jobs.length);
  let next = jobs.length; // last first: the false-decode jobs are the longest
  await Promise.all(Array.from({ length: Math.max(1, availableParallelism() - 1) }, () =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2) });
      const feed = () => (next > 0 ? worker.postMessage(--next) : worker.terminate().then(resolve));
      worker.on("message", ({ job, results }) => { reports[job] = results; feed(); });
      worker.on("error", reject);
      feed();
    })));
  const all = reports.flat();
  for (const { line } of all) console.log(line);
  const failures = all.filter((r) => !r.pass).length;
  console.log(`\n${failures ? failures + " FAILED" : "ALL PASSED"} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exit(failures ? 1 : 0);
} else {
  parentPort.on("message", async (job) => {
    results = [];
    await jobs[job]();
    parentPort.postMessage({ job, results });
  });
}
