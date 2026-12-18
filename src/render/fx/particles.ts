/**
 * Analytic GPU particle pool: one InstancedBufferGeometry (4-vertex quad) + one interleaved instance
 * buffer of 8 × vec4 spawn attributes per particle. Particles are written once at spawn time into a
 * ring buffer; only the slots written during a frame are uploaded (addUpdateRange, ≤ 2 ranges).
 *
 * Allocation: the ring head advances; a slot whose particle is still alive is skipped (bounded probe).
 * When the probe finds no free slot the pool is saturated: low-priority spawns are dropped, high-priority
 * spawns (flashes, fireballs) steal the probed slot. `load` (live / ring size, refreshed 4×/s) lets
 * effect recipes thin out their particle counts before the pool is full (graceful degradation).
 */
import {
  BufferAttribute,
  DynamicDrawUsage,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
} from '../../gpu';
import type { Renderer, ShaderMaterial } from '../../gpu';

export const STRIDE = 32;
const MAX_PROBE = 24;

/** Mutable spawn template (reset() → defaults). Effect recipes fill it and call pool.emit(). */
export class Spawn {
  x = 0;
  y = 0;
  z = 0;
  /** Absolute fx time of birth (may be in the future for delayed sub-effects). */
  birth = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  life = 1;
  ax = 0;
  ay = 0;
  az = 0;
  drag = 0;
  size0 = 1;
  size1 = 1;
  rot = 0;
  spin = 0;
  r = 1;
  g = 1;
  b = 1;
  opacity = 1;
  frame = 0;
  flags = 0;
  /** Kelvin for FIRE, intensity for EMISSIVE. */
  emit = 0;
  /** Emission decay rate (1/s). */
  cool = 0;
  /** Size curve exponent (1 = linear, >1 fast-then-slow). */
  grow = 1;
  fadeIn = 0.08;
  /** Max erosion threshold reached at end of life (0..0.95). */
  erode = 0;
  /** Quad height / width (non-stretched); width factor for STRETCH. */
  aspect = 1;
  /** Life fraction where the fade-out starts. */
  fadeOut = 0.6;
  /** Seconds of motion blur for STRETCH particles. */
  stretch = 0;
  wobble = 0;
  wobbleFreq = 0;

  reset(): this {
    this.x = this.y = this.z = 0;
    this.birth = 0;
    this.vx = this.vy = this.vz = 0;
    this.life = 1;
    this.ax = this.ay = this.az = 0;
    this.drag = 0;
    this.size0 = this.size1 = 1;
    this.rot = this.spin = 0;
    this.r = this.g = this.b = 1;
    this.opacity = 1;
    this.frame = 0;
    this.flags = 0;
    this.emit = 0;
    this.cool = 0;
    this.grow = 1;
    this.fadeIn = 0.08;
    this.erode = 0;
    this.aspect = 1;
    this.fadeOut = 0.6;
    this.stretch = 0;
    this.wobble = 0;
    this.wobbleFreq = 0;
    return this;
  }
  pos(x: number, y: number, z: number): this {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }
  vel(x: number, y: number, z: number): this {
    this.vx = x;
    this.vy = y;
    this.vz = z;
    return this;
  }
  acc(x: number, y: number, z: number): this {
    this.ax = x;
    this.ay = y;
    this.az = z;
    return this;
  }
  color(r: number, g: number, b: number, opacity = this.opacity): this {
    this.r = r;
    this.g = g;
    this.b = b;
    this.opacity = opacity;
    return this;
  }
  sizes(s0: number, s1: number, grow = this.grow): this {
    this.size0 = s0;
    this.size1 = s1;
    this.grow = grow;
    return this;
  }
}

/** Upload-range entries kept before collapsing them into one full upload (pool not drawn for a while). */
const MAX_RANGES = 24;

export class ParticlePool {
  readonly mesh: Mesh;
  readonly geometry: InstancedBufferGeometry;
  private buffer: InstancedInterleavedBuffer;
  private data: Float32Array;
  private death: Float32Array;
  private capacity: number;
  private ringSize: number;
  private head = 0;
  private frameStart = -1;
  private frameAdvance = 0;
  private lastCount = -1;
  /** Live particles at the last census. */
  live = 0;
  /** live / ring size (0..1). */
  load = 0;
  /** Spawns dropped because the pool was saturated (diagnostics). */
  dropped = 0;
  spawned = 0;

  constructor(
    readonly name: string,
    material: ShaderMaterial,
    size: number,
    private readonly renderer: Renderer | null = null,
  ) {
    this.capacity = Math.max(64, size);
    this.ringSize = this.capacity;
    this.data = new Float32Array(this.capacity * STRIDE);
    this.death = new Float32Array(this.capacity);
    this.geometry = new InstancedBufferGeometry();
    const quad = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
    this.geometry.setAttribute('position', new BufferAttribute(quad, 3));
    this.geometry.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
    this.buffer = this.makeBuffer();
    this.mesh = new Mesh(this.geometry, material);
    this.mesh.name = 'fx.' + name;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
  }

  private makeBuffer(): InstancedInterleavedBuffer {
    const buf = new InstancedInterleavedBuffer(this.data, STRIDE, 1);
    buf.setUsage(DynamicDrawUsage);
    for (let i = 0; i < 8; i++) this.geometry.setAttribute('a' + i, new InterleavedBufferAttribute(buf, 4, i * 4));
    this.geometry.instanceCount = this.ringSize;
    return buf;
  }

  /** Active ring size (budget share). Grows the buffers if needed (rare: quality change). */
  setSize(n: number): void {
    n = Math.max(64, Math.floor(n));
    if (n > this.capacity) {
      const data = new Float32Array(n * STRIDE);
      data.set(this.data);
      const death = new Float32Array(n);
      death.set(this.death);
      this.data = data;
      this.death = death;
      this.capacity = n;
      this.renderer?.resources.releaseBuffer(this.buffer); // drops the old GPU buffer
      this.buffer = this.makeBuffer();
      this.buffer.needsUpdate = true;
    }
    if (n < this.ringSize) {
      // shrinking: slots past the new end are simply no longer drawn
      for (let i = n; i < this.ringSize; i++) this.death[i] = 0;
    }
    this.ringSize = n;
    if (this.head >= n) this.head = 0;
    this.geometry.instanceCount = n;
    this.frameStart = -1;
    this.frameAdvance = 0;
  }

  get size(): number {
    return this.ringSize;
  }

  /** Write a particle. Returns false when dropped (pool saturated and priority too low). */
  emit(s: Spawn, now: number, priority = 0): boolean {
    const ring = this.ringSize;
    if (this.frameStart < 0) {
      this.frameStart = this.head;
      this.frameAdvance = 0;
    }
    let idx = -1;
    let probe = this.head;
    let steps = 0;
    for (; steps < MAX_PROBE; steps++) {
      if (this.death[probe] <= now) {
        idx = probe;
        break;
      }
      probe = probe + 1 === ring ? 0 : probe + 1;
    }
    if (idx < 0) {
      if (priority <= 0) {
        // skip past this block of long-lived particles so the next spawn probes fresh slots
        this.head = probe;
        this.frameAdvance += steps;
        this.dropped++;
        return false;
      }
      idx = this.head; // steal the oldest probed slot
      steps = 0;
    }
    if (this.geometry.instanceCount === 0) this.geometry.instanceCount = ring;
    this.frameAdvance += steps + 1;
    this.head = idx + 1 === ring ? 0 : idx + 1;

    const o = idx * STRIDE;
    const d = this.data;
    d[o] = s.x;
    d[o + 1] = s.y;
    d[o + 2] = s.z;
    d[o + 3] = s.birth;
    d[o + 4] = s.vx;
    d[o + 5] = s.vy;
    d[o + 6] = s.vz;
    d[o + 7] = s.life;
    d[o + 8] = s.ax;
    d[o + 9] = s.ay;
    d[o + 10] = s.az;
    d[o + 11] = s.drag;
    d[o + 12] = s.size0;
    d[o + 13] = s.size1;
    d[o + 14] = s.rot;
    d[o + 15] = s.spin;
    d[o + 16] = s.r;
    d[o + 17] = s.g;
    d[o + 18] = s.b;
    d[o + 19] = s.opacity;
    d[o + 20] = s.frame;
    d[o + 21] = s.flags;
    d[o + 22] = s.emit;
    d[o + 23] = s.cool;
    d[o + 24] = s.grow;
    d[o + 25] = s.fadeIn;
    d[o + 26] = s.erode;
    d[o + 27] = s.aspect;
    d[o + 28] = s.fadeOut;
    d[o + 29] = s.stretch;
    d[o + 30] = s.wobble;
    d[o + 31] = s.wobbleFreq;
    this.death[idx] = s.birth + s.life;
    this.spawned++;
    return true;
  }

  /** Queue the GPU upload of the slots written this frame (call once per frame, before render). */
  flush(): void {
    if (this.frameStart < 0) return;
    const ring = this.ringSize;
    const start = this.frameStart;
    const n = Math.min(this.frameAdvance, ring);
    if (n >= ring || this.buffer.updateRanges.length > MAX_RANGES) {
      this.buffer.clearUpdateRanges();
      this.buffer.addUpdateRange(0, ring * STRIDE);
    } else if (start + n <= ring) {
      this.buffer.addUpdateRange(start * STRIDE, n * STRIDE);
    } else {
      this.buffer.addUpdateRange(start * STRIDE, (ring - start) * STRIDE);
      this.buffer.addUpdateRange(0, (start + n - ring) * STRIDE);
    }
    this.buffer.needsUpdate = true;
    this.frameStart = -1;
    this.frameAdvance = 0;
  }

  /** Count live particles (O(ring), call a few times per second). */
  census(now: number): void {
    let n = 0;
    const death = this.death;
    for (let i = 0, l = this.ringSize; i < l; i++) if (death[i] > now) n++;
    this.live = n;
    this.load = n / this.ringSize;
    this.lastCount = n;
    // idle pool: draw nothing (no vertex work) until the next spawn
    if (n === 0 && this.frameStart < 0) this.geometry.instanceCount = 0;
  }

  /** Draw (dead, degenerate) slots until the next census so renderer.compile() builds the pipeline. */
  warmup(): void {
    if (this.geometry.instanceCount === 0) this.geometry.instanceCount = 1;
  }

  /** Kill everything (reset / dispose). */
  clear(): void {
    this.death.fill(0);
    this.data.fill(0);
    this.buffer.clearUpdateRanges();
    this.buffer.addUpdateRange(0, this.ringSize * STRIDE);
    this.buffer.needsUpdate = true;
    this.live = 0;
    this.load = 0;
  }

  dispose(): void {
    this.geometry.dispose();
    this.renderer?.resources.releaseBuffer(this.buffer);
  }
}
