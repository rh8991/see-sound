// Spectrum engine - microphone input, noise handling, strike detection and
// spectrum drawing. Shared, game-agnostic building blocks.
//
// Design rule: every strike produces ONE number. That number is found in the
// same tonal spectrum that is drawn on the graph, so the result, the note name
// and the graph marker can never disagree.

const NOTE_NAMES_HE = ['דו', 'דו#', 'רה', 'רה#', 'מי', 'פה', 'פה#', 'סול', 'סול#', 'לה', 'לה#', 'סי'];
const NOTE_NAMES_EN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const MIN_DISPLAY_FREQ = 30;    // Hz - left edge of the graph
const MIN_DETECT_FREQ  = 100;   // Hz - below this is filtered out anyway
const MAX_DETECT_FREQ  = 8000;  // Hz - upper limit for the strike frequency
const RMS_WINDOW       = 1024;  // most recent samples used for the level / onset
const HIGHPASS_FREQ    = 100;   // Hz - removes rumble, wind, traffic, table thumps
const NOISE_CAPTURE_MS = 2000;  // length of the manual noise calibration
const STRIKE_SKIP_MS   = 100;   // ignore the broadband "click" of the impact
const STRIKE_WINDOW_MS = 700;   // measure the ringing until this time after a hit
const STRIKE_GAP_MS    = 250;   // minimum time between two strikes
const MIN_ABOVE_NOISE  = 12;    // dB a peak must rise above the noise floor
const MIN_PROMINENCE   = 8;     // dB a peak must rise above its neighbourhood
const TONAL_SPAN_OCT   = 1 / 3; // neighbourhood width (±1/6 octave)
const LIVE_RANGE_DB    = 50;    // dB above noise that fills the live graph
const TONAL_RANGE_DB   = 30;    // dB of prominence that fills the strike snapshot

// ── Helpers ───────────────────────────────────────────────────────────────

// RMS of the most recent samples (the end of the time-domain buffer)
function computeRms(buffer) {
  const n = Math.min(RMS_WINDOW, buffer.length);
  let sum = 0;
  for (let i = buffer.length - n; i < buffer.length; i++) sum += buffer[i] * buffer[i];
  return Math.sqrt(sum / n);
}

const dbToPower = (db) => (Number.isFinite(db) ? Math.pow(10, db / 10) : 0);
const powerToDb = (p) => 10 * Math.log10(p + 1e-20);

// Convert a frequency to the nearest tempered note (A4 = 440 Hz)
function frequencyToNote(freq) {
  const midi = 69 + 12 * Math.log2(freq / 440);
  const nearest = Math.round(midi);
  const index = ((nearest % 12) + 12) % 12;
  const octave = Math.floor(nearest / 12) - 1;
  return {
    index,
    octave,
    he: NOTE_NAMES_HE[index], // no octave digit: "רה#6" scrambles in RTL text
    en: `${NOTE_NAMES_EN[index]}${octave}`,
  };
}

// Tonal prominence per bin: how far each bin rises above the average of its
// ±1/6-octave neighbourhood. A broadband burst (the click of an impact, a
// thump) lifts the neighbourhood together with the bin and scores ~0; a
// ringing tone is a narrow spike and scores high. Bins that are not clearly
// above the noise floor score 0.
// This ONE array is used both to pick the strike frequency and to draw it.
function tonalSpectrum(db, noiseDb, binHz) {
  const len = db.length;
  // Neighbourhood average of the spectrum, never below the noise floor, so
  // silent / -Infinity bins next door cannot make a bin look "prominent"
  const prefix = new Float64Array(len + 1);
  for (let b = 0; b < len; b++) {
    let v = Number.isFinite(db[b]) ? db[b] : -200;
    if (noiseDb && Number.isFinite(noiseDb[b])) v = Math.max(v, noiseDb[b]);
    prefix[b + 1] = prefix[b] + v;
  }
  const half = Math.pow(2, TONAL_SPAN_OCT / 2);
  const minBin = Math.max(1, Math.floor(MIN_DETECT_FREQ / binHz / half));

  const tonal = new Float32Array(len);
  for (let b = minBin; b < len - 1; b++) {
    const floorDb = noiseDb ? noiseDb[b] : -200;
    if (!(db[b] - floorDb >= MIN_ABOVE_NOISE)) continue;
    const lo = Math.max(0, Math.floor(b / half));
    const hi = Math.min(len - 1, Math.max(lo + 4, Math.ceil(b * half)));
    const localMean = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
    tonal[b] = Math.max(0, db[b] - localMean);
  }
  return tonal;
}

// The most prominent tonal peak between minFreq and maxFreq, refined with
// parabolic interpolation on the original dB values. Returns Hz, or -1.
function findProminentPeak(db, tonal, binHz, minFreq, maxFreq) {
  const minBin = Math.max(1, Math.ceil(minFreq / binHz));
  const maxBin = Math.min(db.length - 2, Math.floor(maxFreq / binHz));

  let bestBin = -1;
  let bestScore = MIN_PROMINENCE;
  for (let b = minBin; b <= maxBin; b++) {
    if (tonal[b] < bestScore) continue;
    if (db[b] < db[b - 1] || db[b] < db[b + 1]) continue; // local maxima only
    bestScore = tonal[b];
    bestBin = b;
  }
  if (bestBin < 0) return -1;

  const y1 = db[bestBin - 1];
  const y2 = db[bestBin];
  const y3 = db[bestBin + 1];
  let offset = 0;
  if (Number.isFinite(y1) && Number.isFinite(y3)) {
    const denom = y1 - 2 * y2 + y3;
    if (denom !== 0) offset = Math.max(-0.5, Math.min(0.5, (0.5 * (y1 - y3)) / denom));
  }
  return (bestBin + offset) * binHz;
}

// ── Microphone engine ─────────────────────────────────────────────────────

class MicEngine {
  constructor() {
    this.audioContext = null;
    this.analyser = null;
    this.filter = null;
    this.source = null;
    this.stream = null;
    this.isRunning = false;
    this.freqData = null;   // Float32Array, dB per bin
    this.timeData = null;   // Float32Array, -1..1 samples

    // Background noise, learned automatically (and on demand)
    this.noisePower = null; // Float64Array, linear power per bin
    this.noiseDb = null;    // Float32Array, same in dB
    this.noiseRms = 0;
    this.gateFactor = 2.5;  // set from the sensitivity slider

    // Manual calibration
    this.capturingNoise = false;
    this.capturePower = null;
    this.captureRms = 0;
    this.captureFrames = 0;
  }

  // Ask for microphone access and wire up the analyser
  async start() {
    if (!window.isSecureContext) {
      throw new Error('insecure');
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('unsupported');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        // Keep the raw signal - these filters are tuned for speech and
        // would erase the ringing tone of a struck object
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    if (!this.audioContext) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      this.audioContext = new AudioContext();
    }
    if (this.audioContext.state === 'suspended') {
      await this.audioContext.resume();
    }

    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 8192;             // ~5.9 Hz resolution at 48 kHz
    this.analyser.smoothingTimeConstant = 0.5;
    this.analyser.minDecibels = -95;
    this.analyser.maxDecibels = -20;

    // High-pass filter: strips low-frequency rumble (wind, traffic, thumps)
    this.filter = this.audioContext.createBiquadFilter();
    this.filter.type = 'highpass';
    this.filter.frequency.value = HIGHPASS_FREQ;
    this.filter.Q.value = 0.7;

    this.source = this.audioContext.createMediaStreamSource(this.stream);
    this.source.connect(this.filter);
    this.filter.connect(this.analyser);
    // Note: the analyser is intentionally NOT connected to the destination,
    // otherwise the microphone would be played back and cause feedback.

    this.freqData = new Float32Array(this.analyser.frequencyBinCount);
    this.timeData = new Float32Array(this.analyser.fftSize);
    this.noisePower = null;
    this.noiseDb = null;
    this.noiseRms = 0;
    this.isRunning = true;
  }

  // Release the microphone
  stop() {
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch (e) {}
      this.source = null;
    }
    if (this.filter) {
      try { this.filter.disconnect(); } catch (e) {}
      this.filter = null;
    }
    this.capturingNoise = false;
    this.isRunning = false;
  }

  get sampleRate() {
    return this.audioContext ? this.audioContext.sampleRate : 48000;
  }

  get binHz() {
    return this.sampleRate / (this.analyser ? this.analyser.fftSize : 8192);
  }

  // Minimum level that counts as "a real sound" rather than background noise
  get rmsGate() {
    return Math.max(0.008, this.noiseRms * this.gateFactor);
  }

  // Higher sensitivity = quieter strikes are accepted
  setSensitivity(percent) {
    const clamped = Math.max(0, Math.min(100, percent));
    this.gateFactor = 4 - (clamped / 100) * 2.6; // 4.0 .. 1.4
  }

  updateData() {
    if (!this.analyser) return false;
    this.analyser.getFloatFrequencyData(this.freqData);
    this.analyser.getFloatTimeDomainData(this.timeData);
    return true;
  }

  // Automatic noise tracking. Called on frames that are not part of a strike.
  // Learns quickly while it is quiet, and drifts slowly when it gets louder,
  // so the floor follows a class that starts talking.
  learnNoise(rms, rate) {
    if (this.capturingNoise) return;
    if (!this.noisePower) {
      this.noisePower = new Float64Array(this.freqData.length);
      for (let b = 0; b < this.freqData.length; b++) this.noisePower[b] = dbToPower(this.freqData[b]);
      this.noiseRms = rms;
      this.noiseDb = new Float32Array(this.freqData.length);
    } else {
      if (rate <= 0) return;
      for (let b = 0; b < this.freqData.length; b++) {
        this.noisePower[b] += rate * (dbToPower(this.freqData[b]) - this.noisePower[b]);
      }
      this.noiseRms += rate * (rms - this.noiseRms);
    }
    for (let b = 0; b < this.noisePower.length; b++) this.noiseDb[b] = powerToDb(this.noisePower[b]);
  }

  // Manual calibration: a clean average over a couple of quiet seconds
  beginNoiseCapture() {
    this.capturingNoise = true;
    this.capturePower = new Float64Array(this.freqData.length);
    this.captureRms = 0;
    this.captureFrames = 0;
  }

  accumulateNoise(rms) {
    if (!this.capturingNoise) return;
    for (let b = 0; b < this.freqData.length; b++) this.capturePower[b] += dbToPower(this.freqData[b]);
    this.captureRms += rms;
    this.captureFrames++;
  }

  endNoiseCapture() {
    if (!this.capturingNoise) return false;
    this.capturingNoise = false;
    if (this.captureFrames === 0) return false;
    this.noisePower = new Float64Array(this.capturePower.length);
    this.noiseDb = new Float32Array(this.capturePower.length);
    for (let b = 0; b < this.capturePower.length; b++) {
      this.noisePower[b] = this.capturePower[b] / this.captureFrames;
      this.noiseDb[b] = powerToDb(this.noisePower[b]);
    }
    this.noiseRms = this.captureRms / this.captureFrames;
    this.capturePower = null;
    return true;
  }
}

// ── Spectrum visualizer ───────────────────────────────────────────────────

class SpectrumVisualizer {
  constructor(canvasId) {
    this.canvas = document.getElementById(canvasId);
    this.ctx = this.canvas.getContext('2d');
    this.width = 0;
    this.height = 0;
    this.axisHeight = 26;      // reserved strip for the frequency labels
    this.maxFreq = 5000;
    this.showNoteMarkers = true;

    // Snapshot of the last strike: tonal spectrum + its prominent frequency
    this.snapshot = null;      // { tonal: Float32Array, binHz, freq, label }

    // Game target zone (green band), or null
    this.target = null;        // { freq, tol }

    this.resize();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('orientationchange', () => setTimeout(() => this.resize(), 200));
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // The page is RTL; labels like "1245 Hz · רה#6" must render left-to-right
    this.ctx.direction = 'ltr';
    this.width = rect.width;
    this.height = rect.height;
  }

  setMaxFreq(freq) {
    this.maxFreq = freq;
  }

  setSnapshot(snapshot) {
    this.snapshot = snapshot;
  }

  // tol is a fraction, e.g. 0.03 for ±3%
  setTarget(freq, tol) {
    this.target = freq > 0 ? { freq, tol } : null;
  }

  drawTarget() {
    const t = this.target;
    if (!t) return;
    const { ctx } = this;
    const plotH = this.plotHeight;
    const x1 = this.freqToX(t.freq * (1 - t.tol));
    const x2 = this.freqToX(t.freq * (1 + t.tol));
    const xc = this.freqToX(t.freq);

    ctx.fillStyle = 'rgba(39, 174, 96, 0.18)';
    ctx.fillRect(x1, 0, Math.max(3, x2 - x1), plotH);
    ctx.strokeStyle = 'rgba(39, 174, 96, 0.9)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(xc, 0);
    ctx.lineTo(xc, plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    const label = `🎯 ${Math.round(t.freq)} Hz`;
    ctx.font = 'bold 12px "Segoe UI", Tahoma, sans-serif';
    const w = ctx.measureText(label).width + 12;
    const boxX = Math.min(this.width - w - 2, Math.max(2, xc - w / 2));
    ctx.fillStyle = 'rgba(39, 174, 96, 0.95)';
    ctx.fillRect(boxX, plotH - 26, w, 20);
    ctx.fillStyle = 'white';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, boxX + w / 2, plotH - 16);
  }

  get plotHeight() {
    return Math.max(10, this.height - this.axisHeight);
  }

  // Logarithmic frequency axis: equal screen distance per octave
  freqToX(freq) {
    const clamped = Math.max(MIN_DISPLAY_FREQ, Math.min(this.maxFreq, freq));
    const ratio =
      Math.log(clamped / MIN_DISPLAY_FREQ) / Math.log(this.maxFreq / MIN_DISPLAY_FREQ);
    return ratio * this.width;
  }

  xToFreq(x) {
    const ratio = x / this.width;
    return MIN_DISPLAY_FREQ * Math.pow(this.maxFreq / MIN_DISPLAY_FREQ, ratio);
  }

  clear(message) {
    const { ctx } = this;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, this.width, this.height);
    this.drawGrid();
    this.drawNoteMarkers();
    this.drawTarget();
    if (message) {
      ctx.font = '600 15px "Segoe UI", Tahoma, sans-serif';
      ctx.fillStyle = 'rgba(118, 75, 162, 0.6)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(message, this.width / 2, this.plotHeight / 2);
    }
  }

  drawGrid() {
    const { ctx } = this;
    const plotH = this.plotHeight;
    const ticks = [30, 50, 100, 200, 300, 500, 1000, 2000, 3000, 5000, 10000, 20000];

    // Horizontal amplitude guides
    ctx.strokeStyle = '#eeeeee';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (plotH / 4) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.width, y);
      ctx.stroke();
    }

    // Vertical frequency guides + labels
    ctx.font = '11px "Segoe UI", Tahoma, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    let lastLabelX = -100;
    ticks.forEach((freq) => {
      if (freq < MIN_DISPLAY_FREQ || freq > this.maxFreq) return;
      const x = this.freqToX(freq);
      ctx.strokeStyle = '#e0e0e0';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();

      if (x - lastLabelX < 42) return; // avoid crowded labels on phones
      lastLabelX = x;
      ctx.fillStyle = '#999';
      const label = freq >= 1000 ? `${freq / 1000}k` : String(freq);
      ctx.fillText(label, Math.min(this.width - 12, Math.max(12, x)), plotH + 5);
    });

    // Axis baseline
    ctx.strokeStyle = '#764ba2';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, plotH);
    ctx.lineTo(this.width, plotH);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = '#999';
    ctx.font = '11px "Segoe UI", Tahoma, sans-serif';
    ctx.fillText('Hz', 2, plotH + 5);
  }

  // Light vertical marks at every C, so the octaves are easy to spot
  drawNoteMarkers() {
    if (!this.showNoteMarkers) return;
    const { ctx } = this;
    const plotH = this.plotHeight;
    ctx.font = '10px "Segoe UI", Tahoma, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';

    for (let octave = 1; octave <= 9; octave++) {
      const freq = 440 * Math.pow(2, (12 * (octave + 1) - 69) / 12); // C of this octave
      if (freq < MIN_DISPLAY_FREQ || freq > this.maxFreq) continue;
      const x = this.freqToX(freq);
      ctx.strokeStyle = 'rgba(102, 126, 234, 0.22)';
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(102, 126, 234, 0.75)';
      ctx.fillText('דו', x, plotH - 3);
    }
  }

  // Max of a per-bin array over each pixel column of the log axis
  columnsFrom(values, binHz, transform) {
    const columns = Math.ceil(this.width);
    const out = new Float32Array(columns);
    for (let x = 0; x < columns; x++) {
      let binStart = Math.floor(this.xToFreq(x) / binHz);
      let binEnd = Math.ceil(this.xToFreq(x + 1) / binHz);
      if (binEnd <= binStart) binEnd = binStart + 1;
      binStart = Math.max(0, binStart);
      binEnd = Math.min(values.length - 1, binEnd);
      let best = -Infinity;
      for (let b = binStart; b <= binEnd; b++) {
        const v = transform ? transform(values[b], b) : values[b];
        if (v > best) best = v;
      }
      out[x] = best;
    }
    return out;
  }

  fillCurve(heights, fillStyle, strokeStyle) {
    const { ctx } = this;
    const plotH = this.plotHeight;
    ctx.beginPath();
    ctx.moveTo(0, plotH);
    for (let x = 0; x < heights.length; x++) ctx.lineTo(x, plotH - heights[x] * plotH);
    ctx.lineTo(heights.length - 1, plotH);
    ctx.closePath();
    ctx.fillStyle = fillStyle;
    ctx.fill();
    if (strokeStyle) {
      ctx.beginPath();
      for (let x = 0; x < heights.length; x++) {
        const y = plotH - heights[x] * plotH;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  // freqData: live dB per bin. noiseDb: learned noise floor per bin (or null).
  draw(freqData, binHz, minDb, maxDb, noiseDb) {
    const { ctx } = this;
    const plotH = this.plotHeight;

    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, this.width, this.height);
    this.drawGrid();
    this.drawNoteMarkers();
    this.drawTarget();

    // 1. Live spectrum, light: how far each frequency rises above the noise
    const live = noiseDb
      ? this.columnsFrom(freqData, binHz, (v, b) => (v - noiseDb[b] - 3) / LIVE_RANGE_DB)
      : this.columnsFrom(freqData, binHz, (v) => (v - minDb) / Math.max(1, maxDb - minDb));
    for (let x = 0; x < live.length; x++) live[x] = Math.max(0, Math.min(1, live[x]));
    this.fillCurve(live, 'rgba(102, 126, 234, 0.18)', 'rgba(102, 126, 234, 0.45)');

    // 2. Snapshot of the last strike - the tonal spectrum the frequency came from
    const snap = this.snapshot;
    if (!snap) return;

    const tonal = this.columnsFrom(snap.tonal, snap.binHz, (v) => v / TONAL_RANGE_DB);
    for (let x = 0; x < tonal.length; x++) tonal[x] = Math.max(0, Math.min(1, tonal[x]));
    const gradient = ctx.createLinearGradient(0, 0, 0, plotH);
    gradient.addColorStop(0, 'rgba(240, 147, 251, 0.9)');
    gradient.addColorStop(0.5, 'rgba(118, 75, 162, 0.8)');
    gradient.addColorStop(1, 'rgba(118, 75, 162, 0.45)');
    this.fillCurve(tonal, gradient, '#764ba2');

    // 3. Marker on the prominent frequency, with the same label as the card
    if (snap.freq < MIN_DISPLAY_FREQ || snap.freq > this.maxFreq) return;
    const x = this.freqToX(snap.freq);
    ctx.strokeStyle = '#e74c3c';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, plotH);
    ctx.stroke();

    ctx.font = 'bold 13px "Segoe UI", Tahoma, sans-serif';
    const textWidth = ctx.measureText(snap.label).width + 12;
    const boxX = Math.min(this.width - textWidth - 2, Math.max(2, x - textWidth / 2));
    ctx.fillStyle = 'rgba(231, 76, 60, 0.95)';
    ctx.fillRect(boxX, 4, textWidth, 22);
    ctx.fillStyle = 'white';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(snap.label, boxX + textWidth / 2, 15);
  }
}


// ── Strike detector ───────────────────────────────────────────────────────
//
// A sudden jump in level starts a strike. After skipping the impact click,
// the spectrum is averaged while the object rings; at the end of the window
// the most prominent tonal peak of that average becomes THE result.
// Frames that are not part of a strike feed the automatic noise learning.

class StrikeDetector {
  // callbacks: onStrikeStart(), onStrike(result), onUnclear()
  //   result = { freq, rounded, note, snapshot }
  // getMaxFreq(): upper limit for the search (the graph range)
  constructor(mic, callbacks) {
    this.mic = mic;
    this.cb = callbacks;
    this.paused = false;
    this.strike = null;        // { start, powerSum, frames } while measuring
    this.prevRms = 0;
    this.lastStrikeAt = -Infinity;
  }

  reset() {
    this.strike = null;
    this.prevRms = 0;
    this.lastStrikeAt = -Infinity;
  }

  // While paused, nothing counts as a strike and the noise is not learned
  // (used while the game itself plays a sound)
  pause() {
    this.paused = true;
    this.strike = null;
  }

  resume() {
    this.paused = false;
    this.strike = null;
    this.prevRms = Infinity;                  // no onset on the very next frame
    this.lastStrikeAt = performance.now();    // short grace period
  }

  get isMeasuring() {
    return this.strike !== null;
  }

  // Call once per animation frame with fresh analyser data
  process(rms, now, freqData, binHz) {
    if (this.paused || this.mic.capturingNoise) {
      this.prevRms = rms;
      return;
    }
    const gate = this.mic.rmsGate;

    if (!this.strike) {
      const onset =
        this.mic.noiseDb &&
        rms > gate &&
        rms > this.prevRms * 2 &&
        now - this.lastStrikeAt > STRIKE_GAP_MS;
      if (onset) {
        this.strike = { start: now, powerSum: new Float64Array(freqData.length), frames: 0 };
        this.lastStrikeAt = now;
        if (this.cb.onStrikeStart) this.cb.onStrikeStart();
      } else {
        // Quiet: learn fast. Loud but no strike lately (e.g. the class is
        // talking): drift slowly. Right after a strike the object is still
        // ringing - don't learn its tone as "noise".
        const sinceStrike = now - this.lastStrikeAt;
        let rate = sinceStrike > 1500 ? 0.03 : 0;
        if (rms >= gate) rate = sinceStrike > 2500 ? 0.002 : 0;
        this.mic.learnNoise(rms, rate);
      }
      this.prevRms = rms;
      return;
    }

    const elapsed = now - this.strike.start;
    if (elapsed >= STRIKE_SKIP_MS) {
      for (let b = 0; b < freqData.length; b++) this.strike.powerSum[b] += dbToPower(freqData[b]);
      this.strike.frames++;
    }
    if (elapsed >= STRIKE_WINDOW_MS) this.finish(binHz);
    this.prevRms = rms;
  }

  finish(binHz) {
    const { powerSum, frames } = this.strike;
    this.strike = null;
    if (frames === 0) return;

    const avgDb = new Float32Array(powerSum.length);
    for (let b = 0; b < powerSum.length; b++) avgDb[b] = powerToDb(powerSum[b] / frames);

    const tonal = tonalSpectrum(avgDb, this.mic.noiseDb, binHz);
    const maxFreq = Math.min(MAX_DETECT_FREQ, this.cb.getMaxFreq ? this.cb.getMaxFreq() : MAX_DETECT_FREQ);
    const freq = findProminentPeak(avgDb, tonal, binHz, MIN_DETECT_FREQ, maxFreq);

    if (freq <= 0) {
      if (this.cb.onUnclear) this.cb.onUnclear();
      return;
    }
    const note = frequencyToNote(freq);
    const rounded = Math.round(freq);
    this.cb.onStrike({
      freq,
      rounded,
      note,
      snapshot: { tonal, binHz, freq, label: `${rounded} Hz` },
    });
  }
}
