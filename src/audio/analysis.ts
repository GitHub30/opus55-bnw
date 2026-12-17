/**
 * Offline analysis helpers for the audio tests and the sandbox (not imported by the game bundle):
 * buffer statistics, a radix-2 FFT, spectral centroid, and waveform + spectrogram drawing on a canvas.
 */

export interface BufferStats {
  /** Max |sample| over all channels (linear). */
  peak: number;
  peakDb: number;
  /** RMS over the active region (dBFS). */
  rmsDb: number;
  /** Loudest 50 ms window RMS (dBFS) — "how loud does it get". */
  maxShortRmsDb: number;
  /** Seconds between the first and last 10 ms window within 45 dB of the loudest window. */
  activeDur: number;
  onset: number;
  /** Largest per-channel mean (DC offset). */
  dc: number;
  /** Count of NaN / ±Infinity samples. */
  nonFinite: number;
  /** Samples with |x| > 0.98 (should be 0 — the limiter ceiling). */
  overCeiling: number;
  /** Spectral centroid (Hz) of the active region. */
  centroid: number;
  /** Longest run (s) of near-silence (< −70 dBFS) inside the active region. */
  longestGap: number;
  /** Left/right RMS balance in dB (positive = louder on the left). */
  balanceDb: number;
  duration: number;
}

const db = (x: number): number => (x > 1e-9 ? 20 * Math.log10(x) : -180);

export function bufferStats(buf: AudioBuffer): BufferStats {
  const sr = buf.sampleRate;
  const n = buf.length;
  const chans: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  let peak = 0;
  let nonFinite = 0;
  let over = 0;
  let dc = 0;
  const chRms: number[] = [];
  for (const d of chans) {
    let sum = 0;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const v = d[i];
      if (!Number.isFinite(v)) {
        nonFinite++;
        continue;
      }
      const a = Math.abs(v);
      if (a > peak) peak = a;
      if (a > 0.98) over++;
      sum += v;
      sq += v * v;
    }
    dc = Math.max(dc, Math.abs(sum / Math.max(1, n)));
    chRms.push(Math.sqrt(sq / Math.max(1, n)));
  }
  // 10 ms window RMS envelope (mono sum)
  const win = Math.max(1, Math.round(sr * 0.01));
  const nw = Math.floor(n / win);
  const env = new Float32Array(nw);
  for (let w = 0; w < nw; w++) {
    let sq = 0;
    for (const d of chans) for (let i = w * win; i < (w + 1) * win; i++) sq += Number.isFinite(d[i]) ? d[i] * d[i] : 0;
    env[w] = Math.sqrt(sq / (win * chans.length));
  }
  // loudest 50 ms (5 windows)
  let maxShort = 0;
  for (let w = 0; w + 5 <= nw; w++) {
    let sq = 0;
    for (let k = 0; k < 5; k++) sq += env[w + k] * env[w + k];
    maxShort = Math.max(maxShort, Math.sqrt(sq / 5));
  }
  let envMax = 0;
  for (let w = 0; w < nw; w++) envMax = Math.max(envMax, env[w]);
  const thr = envMax * Math.pow(10, -45 / 20);
  let first = -1;
  let last = -1;
  for (let w = 0; w < nw; w++) {
    if (env[w] > thr && env[w] > 1e-6) {
      if (first < 0) first = w;
      last = w;
    }
  }
  const activeDur = first < 0 ? 0 : ((last - first + 1) * win) / sr;
  // RMS over the active region and the longest near-silent gap inside it
  let sq = 0;
  let cnt = 0;
  let gap = 0;
  let run = 0;
  const silent = Math.pow(10, -70 / 20);
  if (first >= 0) {
    for (let w = first; w <= last; w++) {
      sq += env[w] * env[w];
      cnt++;
      if (env[w] < silent) {
        run++;
        gap = Math.max(gap, run);
      } else run = 0;
    }
  }
  const rms = cnt ? Math.sqrt(sq / cnt) : 0;
  const centroid = first < 0 ? 0 : spectralCentroid(chans, sr, first * win, (last + 1) * win);
  return {
    peak,
    peakDb: db(peak),
    rmsDb: db(rms),
    maxShortRmsDb: db(maxShort),
    activeDur,
    onset: first < 0 ? 0 : (first * win) / sr,
    dc,
    nonFinite,
    overCeiling: over,
    centroid,
    longestGap: (gap * win) / sr,
    balanceDb: chRms.length > 1 ? db(chRms[0]) - db(chRms[1]) : 0,
    duration: n / sr,
  };
}

// ───────────────────────────────────────────────────────────── FFT

/** In-place radix-2 complex FFT (re/im length must be a power of two). */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k];
        const ai = im[i + k];
        const br = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const bi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ar + br;
        im[i + k] = ai + bi;
        re[i + k + len / 2] = ar - br;
        im[i + k + len / 2] = ai - bi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

const hann = new Map<number, Float32Array>();
function hannWindow(n: number): Float32Array {
  let w = hann.get(n);
  if (!w) {
    w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    hann.set(n, w);
  }
  return w;
}

function spectralCentroid(chans: Float32Array[], sr: number, from: number, to: number): number {
  const N = 2048;
  const w = hannWindow(N);
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  let num = 0;
  let den = 0;
  const hop = Math.max(N, Math.floor((to - from) / 64));
  for (let s = from; s + N <= to; s += hop) {
    for (let i = 0; i < N; i++) {
      let v = 0;
      for (const d of chans) v += d[s + i];
      re[i] = (v / chans.length) * w[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 1; k < N / 2; k++) {
      const m = Math.hypot(re[k], im[k]);
      num += m * ((k * sr) / N);
      den += m;
    }
  }
  return den > 0 ? num / den : 0;
}

// ───────────────────────────────────────────────────────────── drawing

const PALETTE: [number, number, number, number][] = [
  [0, 4, 9, 18],
  [0.25, 10, 48, 78],
  [0.5, 20, 140, 140],
  [0.72, 45, 212, 191],
  [0.88, 245, 180, 60],
  [1, 255, 248, 230],
];
function colour(v: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, v));
  for (let i = 1; i < PALETTE.length; i++) {
    const [p1, r1, g1, b1] = PALETTE[i];
    const [p0, r0, g0, b0] = PALETTE[i - 1];
    if (x <= p1) {
      const t = (x - p0) / (p1 - p0);
      return [r0 + (r1 - r0) * t, g0 + (g1 - g0) * t, b0 + (b1 - b0) * t];
    }
  }
  return [255, 248, 230];
}

export interface DrawOptions {
  title: string;
  subtitle?: string;
  /** Seconds shown (defaults to the buffer duration). */
  seconds?: number;
  compact?: boolean;
}

/** Draw waveform (top) + log-frequency spectrogram (bottom) of a buffer into a canvas region. */
export function drawAnalysis(ctx: CanvasRenderingContext2D, buf: AudioBuffer, x0: number, y0: number, w: number, h: number, o: DrawOptions): void {
  const sr = buf.sampleRate;
  const secs = Math.min(o.seconds ?? buf.duration, buf.duration);
  const n = Math.floor(secs * sr);
  const chans: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const head = o.compact ? 30 : 44;
  const waveH = Math.round((h - head) * 0.32);
  const specH = h - head - waveH - 6;
  ctx.save();
  ctx.fillStyle = '#050b12';
  ctx.fillRect(x0, y0, w, h);
  ctx.fillStyle = '#e8f1f8';
  ctx.font = `600 ${o.compact ? 13 : 17}px system-ui, sans-serif`;
  ctx.fillText(o.title, x0 + 10, y0 + (o.compact ? 18 : 24));
  if (o.subtitle) {
    ctx.fillStyle = '#a9bccb';
    ctx.font = `${o.compact ? 10 : 12}px ui-monospace, monospace`;
    ctx.fillText(o.subtitle, x0 + 10, y0 + (o.compact ? 28 : 39));
  }
  // waveform (min/max per column), ±1 full scale with the 0.98 ceiling marked
  const wy = y0 + head;
  const mid = wy + waveH / 2;
  ctx.fillStyle = '#0a1622';
  ctx.fillRect(x0, wy, w, waveH);
  ctx.strokeStyle = 'rgba(248,113,113,0.5)';
  ctx.setLineDash([4, 4]);
  for (const s of [-1, 1]) {
    ctx.beginPath();
    ctx.moveTo(x0, mid - s * 0.98 * (waveH / 2));
    ctx.lineTo(x0 + w, mid - s * 0.98 * (waveH / 2));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.fillStyle = '#2dd4bf';
  const per = n / w;
  for (let px = 0; px < w; px++) {
    let mn = 0;
    let mx = 0;
    const a = Math.floor(px * per);
    const b = Math.min(n, Math.floor((px + 1) * per));
    for (const d of chans)
      for (let i = a; i < b; i++) {
        const v = d[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    const top = mid - mx * (waveH / 2);
    const bot = mid - mn * (waveH / 2);
    ctx.fillRect(x0 + px, top, 1, Math.max(1, bot - top));
  }
  // spectrogram
  const sy = wy + waveH + 6;
  const N = 1024;
  const win = hannWindow(N);
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const img = ctx.createImageData(w, specH);
  const fMin = 30;
  const fMax = Math.min(20000, sr / 2);
  const lMin = Math.log(fMin);
  const lMax = Math.log(fMax);
  const mag = new Float32Array(N / 2);
  for (let px = 0; px < w; px++) {
    const start = Math.floor(px * per + per / 2 - N / 2);
    for (let i = 0; i < N; i++) {
      const idx = start + i;
      let v = 0;
      if (idx >= 0 && idx < n) for (const d of chans) v += d[idx];
      re[i] = (v / chans.length) * win[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]) / (N / 4);
    for (let py = 0; py < specH; py++) {
      const f0 = Math.exp(lMax - ((py + 1) / specH) * (lMax - lMin));
      const f1 = Math.exp(lMax - (py / specH) * (lMax - lMin));
      const k0 = Math.max(1, Math.floor((f0 * N) / sr));
      const k1 = Math.max(k0, Math.min(N / 2 - 1, Math.ceil((f1 * N) / sr)));
      let m = 0;
      for (let k = k0; k <= k1; k++) m = Math.max(m, mag[k]);
      const v = (db(m) + 90) / 90; // −90 dB … 0 dB
      const [r, g, b] = colour(v);
      const o4 = (py * w + px) * 4;
      img.data[o4] = r;
      img.data[o4 + 1] = g;
      img.data[o4 + 2] = b;
      img.data[o4 + 3] = 255;
    }
  }
  ctx.putImageData(img, x0, sy);
  // axes labels
  ctx.fillStyle = 'rgba(232,241,248,0.75)';
  ctx.font = `${o.compact ? 9 : 11}px ui-monospace, monospace`;
  for (const f of [100, 1000, 10000]) {
    if (f > fMax) continue;
    const py = sy + specH * (1 - (Math.log(f) - lMin) / (lMax - lMin));
    ctx.fillRect(x0, py, 6, 1);
    ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x0 + 8, py + 4);
  }
  const step = secs > 8 ? 2 : secs > 3 ? 1 : secs > 1 ? 0.5 : 0.1;
  for (let t = step; t < secs; t += step) {
    const px = x0 + (t / secs) * w;
    ctx.fillRect(px, sy + specH - 5, 1, 5);
    if (!o.compact || t % (step * 2) < 1e-6) ctx.fillText(`${+t.toFixed(1)}s`, px + 2, sy + specH - 7);
  }
  ctx.restore();
}
