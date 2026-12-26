/// <reference types="node" />
/**
 * Audio resilience unit tests: playback latencyHint (buffer underrun protection), dynamic load shedding
 * (voice caps, scheduling lead, minGap, music/mixer load), click-free anchored voice stealing & music
 * ducking, and global+category crowd gain staging.
 *
 * Run: npx tsx --test src/audio/test/audio-resilience.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCore } from '../core';
import { createAudio } from '../index';
import { CATEGORY_CAPS, GLOBAL_CAP } from '../sfx';
import type { Settings, SettingsStore } from '../../app/contracts';

interface ParamOp {
  op: string;
  args: number[];
}

function makeFakeParam(initial = 0) {
  const ops: ParamOp[] = [];
  let val = initial;
  return {
    ops,
    automationRate: 'a-rate',
    get value() {
      return val;
    },
    set value(v: number) {
      val = v;
      ops.push({ op: 'set', args: [v] });
    },
    setValueAtTime(v: number, t: number) {
      val = v;
      ops.push({ op: 'setValueAtTime', args: [v, t] });
    },
    linearRampToValueAtTime(v: number, t: number) {
      ops.push({ op: 'linearRampToValueAtTime', args: [v, t] });
    },
    exponentialRampToValueAtTime(v: number, t: number) {
      ops.push({ op: 'exponentialRampToValueAtTime', args: [v, t] });
    },
    setTargetAtTime(v: number, t: number, tau: number) {
      ops.push({ op: 'setTargetAtTime', args: [v, t, tau] });
    },
    setValueCurveAtTime(_c: Float32Array, t: number, d: number) {
      ops.push({ op: 'setValueCurveAtTime', args: [t, d] });
    },
    cancelScheduledValues(t: number) {
      ops.push({ op: 'cancelScheduledValues', args: [t] });
    },
  };
}

interface FakeGain {
  gain: ReturnType<typeof makeFakeParam>;
  connect(): void;
  disconnect(): void;
}

function makeFakeAudioContext() {
  let now = 1.0;
  const gains: FakeGain[] = [];
  const sources: { startedAt: number | null; stoppedAt: number | null }[] = [];

  function makeGain(): FakeGain {
    const g: FakeGain = {
      gain: makeFakeParam(1),
      connect() {},
      disconnect() {},
    };
    gains.push(g);
    return g;
  }

  const ctx = {
    sampleRate: 48000,
    state: 'running' as AudioContextState,
    baseLatency: 0.02,
    destination: { connect() {}, disconnect() {} },
    get currentTime() {
      return now;
    },
    setTime(t: number) {
      now = t;
    },
    addEventListener() {},
    resume: () => Promise.resolve(),
    suspend: () => Promise.resolve(),
    close: () => Promise.resolve(),
    createGain: makeGain,
    createIIRFilter: () => ({ connect() {}, disconnect() {} }),
    createDynamicsCompressor: () => ({
      threshold: makeFakeParam(-10),
      knee: makeFakeParam(8),
      ratio: makeFakeParam(4),
      attack: makeFakeParam(0.003),
      release: makeFakeParam(0.22),
      connect() {},
      disconnect() {},
    }),
    createWaveShaper: () => ({ curve: null, oversample: 'none', connect() {}, disconnect() {} }),
    createConvolver: () => ({ normalize: false, buffer: null, connect() {}, disconnect() {} }),
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: makeFakeParam(1000),
      Q: makeFakeParam(1),
      gain: makeFakeParam(0),
      detune: makeFakeParam(0),
      connect() {},
      disconnect() {},
    }),
    createStereoPanner: () => ({ pan: makeFakeParam(0), connect() {}, disconnect() {} }),
    createAnalyser: () => ({ fftSize: 2048, smoothingTimeConstant: 0.6, connect() {}, disconnect() {} }),
    createPeriodicWave: () => ({}),
    createBuffer: (ch: number, len: number, sr: number) => {
      const chs = Array.from({ length: ch }, () => new Float32Array(len));
      return {
        numberOfChannels: ch,
        length: len,
        sampleRate: sr,
        duration: len / sr,
        getChannelData: (i: number) => chs[i],
        copyToChannel: (src: Float32Array, i: number) => chs[i].set(src),
      };
    },
    createBufferSource: () => {
      const s = {
        buffer: null,
        loop: false,
        playbackRate: makeFakeParam(1),
        startedAt: null as number | null,
        stoppedAt: null as number | null,
        onended: null as (() => void) | null,
        start(t = 0) {
          s.startedAt = t;
        },
        stop(t = 0) {
          s.stoppedAt = t;
        },
        connect() {},
        disconnect() {},
      };
      sources.push(s);
      return s;
    },
    createOscillator: () => {
      const o = {
        type: 'sine',
        frequency: makeFakeParam(440),
        detune: makeFakeParam(0),
        startedAt: null as number | null,
        stoppedAt: null as number | null,
        onended: null as (() => void) | null,
        setPeriodicWave() {},
        start(t = 0) {
          o.startedAt = t;
        },
        stop(t = 0) {
          o.stoppedAt = t;
        },
        connect() {},
        disconnect() {},
      };
      sources.push(o);
      return o;
    },
  };

  return { ctx, gains, sources };
}

test('VoiceManager: dynamic load shedding tightens world caps, widens lead, and steals voices with anchored linear fade', () => {
  const { ctx, gains } = makeFakeAudioContext();
  const core = createCore(ctx as unknown as BaseAudioContext, { seed: 123 });

  // Normal load: full global cap, 14 ms scheduling lead
  assert.equal(core.voices.limits().global, GLOBAL_CAP);
  assert.ok(core.voices.play('gunMedium', 0, 0, 1));
  const leadNormal = core.voices.lastStart - ctx.currentTime;
  assert.ok(leadNormal >= 0.013 && leadNormal <= 0.016, `expected ~14 ms lead, got ${leadNormal * 1000} ms`);

  // Heavy load (0.85): world caps drop significantly, UI/alert/stinger/sonar stay intact, lead widens
  core.setLoad(0.85);
  const lim = core.voices.limits();
  assert.ok(lim.global < GLOBAL_CAP * 0.65, `expected tight global cap under load, got ${lim.global}/${GLOBAL_CAP}`);
  assert.equal(lim.categories.ui, CATEGORY_CAPS.ui);
  assert.equal(lim.categories.alert, CATEGORY_CAPS.alert);
  assert.equal(lim.categories.stinger, CATEGORY_CAPS.stinger);
  assert.equal(lim.categories.sonar, CATEGORY_CAPS.sonar);

  ctx.setTime(2.0);
  assert.ok(core.voices.play('gunSmall', 0, 0, 1));
  const leadHeavy = core.voices.lastStart - ctx.currentTime;
  assert.ok(leadHeavy > 0.03, `expected wider scheduling lead under load (>30 ms), got ${leadHeavy * 1000} ms`);

  // Trigger a voice steal on a running voice and verify anchored linear ramp to 0 (no unanchored snap)
  const beforeGains = gains.length;
  ctx.setTime(3.0);
  assert.ok(core.voices.play('alarm', 0, 0, 1)); // maxVoices = 1
  const firstAlarmHead = gains[beforeGains];
  // Advance past its minGap (1.2s) while still playing (dur 1.32s), then trigger a replacement alarm to steal it
  ctx.setTime(4.25);
  assert.ok(core.voices.play('alarm', 0, 0, 1));
  assert.equal(core.voices.snapshot().stolen, 1, 'first alarm should be stolen');
  const ops = firstAlarmHead.gain.ops;
  const cancelIdx = ops.findIndex((o) => o.op === 'cancelScheduledValues');
  assert.ok(cancelIdx >= 0, 'stolen voice must cancel scheduled values');
  assert.equal(ops[cancelIdx + 1]?.op, 'setValueAtTime', 'stolen voice must anchor gain with setValueAtTime before ramping');
  assert.equal(ops[cancelIdx + 2]?.op, 'linearRampToValueAtTime', 'stolen voice must linearly ramp to exact 0');
  assert.equal(ops[cancelIdx + 2]?.args[0], 0);

  core.dispose();
});

test('Mixer: duckMusic throttles rapid redundant blasts and anchors current gain before ramping', () => {
  const { ctx, gains } = makeFakeAudioContext();
  const core = createCore(ctx as unknown as BaseAudioContext, { seed: 456 });
  // musicDuck is created right after musicIn inside createMixer
  const duckCallsBefore = gains.map((g) => g.gain.ops.length);
  core.mixer.duckMusic(3, 0.5, 0.8);
  const duckNode = gains.find((g, i) => g.gain.ops.length > duckCallsBefore[i]);
  assert.ok(duckNode, 'expected musicDuck gain node to receive automation');

  const opsAfterFirst = duckNode.gain.ops.length;
  const cancelIdx = duckNode.gain.ops.findIndex((o) => o.op === 'cancelScheduledValues');
  assert.equal(duckNode.gain.ops[cancelIdx + 1]?.op, 'setValueAtTime', 'duckMusic must anchor gain before target ramp');

  // Calling duckMusic again immediately at same depth/hold must be throttled (no redundant cancel spam)
  ctx.setTime(1.02);
  core.mixer.duckMusic(3, 0.5, 0.8);
  assert.equal(duckNode.gain.ops.length, opsAfterFirst, 'redundant rapid duckMusic call should be throttled');

  core.dispose();
});

test('WebAudioEngine: unlocks with latencyHint="playback" and smooths setLoad() pressure', () => {
  const seenOpts: (AudioContextOptions | undefined)[] = [];
  const { ctx } = makeFakeAudioContext();
  class FakeAudioContext {
    constructor(opts?: AudioContextOptions) {
      seenOpts.push(opts);
      return ctx as unknown as FakeAudioContext;
    }
  }
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = {
    AudioContext: FakeAudioContext,
    addEventListener() {},
    removeEventListener() {},
  };
  (globalThis as unknown as { document: unknown }).document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeSettings: SettingsStore = {
    get: (): Readonly<Settings> => ({
      quality: 'high',
      masterVolume: 0.8,
      musicVolume: 0.7,
      sfxVolume: 0.9,
      muted: false,
      theme: 'system',
      lang: 'ja',
      autoFullscreen: false,
      cameraShake: true,
      healthBars: 'damaged',
      showFps: false,
      diagnostics: false,
      speed: 1,
    }),
    set() {},
    subscribe: () => () => {},
  };
  try {
    const audio = createAudio(fakeSettings, { autoUnlock: false, profile: 'full' });
    audio.unlock();
    assert.deepEqual(seenOpts, [{ latencyHint: 'playback' }]);
    assert.equal(audio.debug().load, 0);

    // Fast attack when heavy load starts, smooth decay when recovering
    audio.setLoad?.(1);
    const afterSpike = audio.debug().load;
    assert.ok(afterSpike > 0.2 && afterSpike < 0.4, `expected smoothed attack ~0.25, got ${afterSpike}`);
    for (let i = 0; i < 15; i++) audio.setLoad?.(1);
    assert.ok(audio.debug().load > 0.95);
    assert.ok(audio.debug().voiceCap < GLOBAL_CAP);

    audio.setLoad?.(0);
    assert.ok(audio.debug().load > 0.85, 'release should decay slowly to avoid oscillation');

    audio.dispose();
  } finally {
    (globalThis as unknown as { window: unknown }).window = origWindow;
    (globalThis as unknown as { document: unknown }).document = origDoc;
  }
});

test('Music and Ambience schedulers stay bounded under extreme or non-finite timestamps', () => {
  const { ctx } = makeFakeAudioContext();
  const core = createCore(ctx as unknown as AudioContext, { seed: 9 });
  core.ambience.set('storm', 0.1);
  core.music.setIntensity(0.8);
  const t0 = performance.now();
  // Extreme future horizons and NaN must never spin indefinitely
  core.music.scheduleUntil(1e9);
  core.music.scheduleUntil(Number.NaN);
  core.ambience.tick(ctx.currentTime, 1e9);
  core.ambience.tick(Number.NaN, 2.5);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 500, `schedulers must remain bounded, took ${elapsed.toFixed(1)}ms`);
  core.dispose();
});

