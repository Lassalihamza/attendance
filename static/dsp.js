// Owner: audio member

// Section 4A: BFSK frequency pairs (Hz)
const FREQ_AUDIBLE = { f0: 2000, f1: 2800 };
const FREQ_ULTRASONIC = { f0: 18000, f1: 18800 }; // Fallback if weak on laptop speakers: 16500 / 17300 Hz

// Mode switch: "audible" (default for fast testing) or "ultrasonic"
const AUDIO_MODE = "audible";

// Section 4B: Framing & timing constants
const BIT_DURATION_MS = 50; // 20 bits/s
const PREAMBLE = "10110010"; // 8 bits
const PACKET_GAP_SEC = 0.2; // silence between repeated 1.6s packets
const RECORD_TIME_SEC = 3.6; // > 2x packet length (1.6s)

// TODO (Section 4A): Do NOT hardcode sampleRate. Read the real sampleRate from
// `new AudioContext().sampleRate` at runtime (must satisfy Nyquist: fs > 2 * f1, e.g. 48000 or >= 44100 Hz).

// TODO (Section 4B): Implement CRC-8 calculation over the 16-bit challenge code (8-bit checksum)
// and assemble the 32-bit packet: PREAMBLE (8 bits) + challenge (16 bits) + CRC-8 (8 bits).

// TODO (Section 4A): Implement BFSK tone generation via Web Audio API using active mode frequencies
// (FREQ_AUDIBLE or FREQ_ULTRASONIC) repeated with PACKET_GAP_SEC for durationSec seconds.

// TODO (Section 4C): Request microphone with call processing disabled so >8 kHz frequencies are preserved:
// navigator.mediaDevices.getUserMedia({
//   audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
// });

// TODO (Section 4C): Implement Goertzel demodulation over RECORD_TIME_SEC:
// - Compute signal energy at f0 and f1 for each 50 ms bit window (skip first 10 ms to reduce ISI).
// - Decide bit as '1' if E_f1 > E_f0 else '0'.
// - Locate PREAMBLE ("10110010"), extract 16-bit challenge + 8-bit CRC-8, and verify CRC-8.

async function sendSound(code16Bit, durationSec = 12) {
  console.log("sendSound (mock) called with:", { code16Bit, durationSec });
}

async function receiveSound() {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return { ok: true, code: "1011001010110010" };
}
