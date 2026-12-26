/**
 * Health bars: one instanced draw of screen-facing quads anchored in world space. Width follows the
 * world width (clamped to a readable pixel range), height is a fixed CSS-pixel size (~5 px at 720p,
 * converted with the live viewport so adaptive resolution keeps it stable), drawn on top of the scene
 * (no depth test, main camera only). A light "recent damage" segment holds briefly then drains toward the
 * current value; bars are matched frame-to-frame by team + nearest position (HealthBar has no id).
 *
 * The post chain tone-maps the whole HDR frame (ACES) after the scene pass, so the UI colours are
 * pre-distorted with the inverse ACES fit for the current exposure (getExposure): the final pixels show the exact
 * design colours (#2dd4bf / #f59e0b) instead of washed-out tones.
 */
import {
  AddEquation,
  BufferAttribute,
  Color,
  CustomBlending,
  DynamicDrawUsage,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix3,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  ShaderMaterial,
  Vector3,
} from '../../gpu';
import type { Camera, Renderer } from '../../gpu';
import type { HealthBar } from '../contracts';

const MAX_BARS = 512;
const STRIDE = 8;

const BARS_WGSL = /* wgsl */ `
struct BIn {
  @location(0) position: vec3f,
  @location(1) c0: vec4f, // world anchor xyz, world width
  @location(2) c1: vec4f, // frac, lag (recent damage), team, alpha
}
struct BOut {
  @builtin(position) clip: vec4f,
  @location(0) px: vec2f,     // pixel coords inside the bar (0..w, 0..h)
  @location(1) size: vec2f,   // bar size in px
  @location(2) data: vec4f,
}

@vertex fn vs(in: BIn) -> BOut {
  var o: BOut;
  let res = frame.viewport.xy;
  // device pixels per CSS pixel (follows adaptive resolution scaling)
  let pr = res.y / max(material.cssHeight, 1.0);
  let heightPx = floor(material.heightScale * clamp(material.cssHeight / 140.0, 4.0, 7.0) * pr + 0.5);
  let clip = frame.viewProj * vec4f(in.c0.xyz, 1.0);
  let camR = frame.invView[0].xyz;
  let clip2 = frame.viewProj * vec4f(in.c0.xyz + camR * in.c0.w, 1.0);
  var wPx = abs(clip2.x / clip2.w - clip.x / clip.w) * 0.5 * res.x;
  wPx = clamp(wPx, 22.0 * pr, 150.0 * pr);
  // whole-pixel size + 1 px border on each side, snapped to the pixel grid (crisp edges)
  let size = floor(vec2f(wPx, heightPx) + 0.5) + 2.0;
  let ndc = clip.xy / clip.w;
  // pixel space with y up (NDC orientation)
  let lo = floor((ndc * 0.5 + 0.5) * res - size * 0.5 + 0.5);
  let corner = lo + (in.position.xy * 0.5 + 0.5) * size;
  o.size = size;
  o.px = (in.position.xy * 0.5 + 0.5) * size;
  o.data = in.c1;
  if (clip.w <= 0.0 || in.c1.w <= 0.0) {
    o.clip = vec4f(0.0, 0.0, -2.0, 1.0);
    return o;
  }
  // drawn on top of the scene (no depth test): any depth inside the clip volume
  o.clip = vec4f((corner / res * 2.0 - 1.0) * clip.w, 0.5 * clip.w, clip.w);
  return o;
}

// rounded-rect signed distance (pixels)
fn sdRound(p: vec2f, b: vec2f, r: f32) -> f32 {
  let q = abs(p) - b + r;
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

@fragment fn fs(in: BOut) -> @location(0) vec4f {
  let c = in.px - in.size * 0.5;
  let dOuter = sdRound(c, in.size * 0.5, 2.0);
  let aOuter = clamp(0.5 - dOuter, 0.0, 1.0);
  if (aOuter <= 0.0) { discard; }
  // inner area (inside the 1 px border)
  let inner = in.size - 2.0;
  let ip = in.px - 1.0;
  let dInner = sdRound(c, inner * 0.5, 1.5);
  let aInner = clamp(0.5 - dInner, 0.0, 1.0);
  let u = ip.x / inner.x;
  let frac = in.data.x;
  let lag = in.data.y;
  let t1 = in.data.z > 0.5;
  let hi = select(material.team0, material.team1, t1);
  let lo = select(material.team0Dark, material.team1Dark, t1);
  // vertical sheen: lighter top line, darker bottom
  let v = ip.y / inner.y;
  let fill = mix(lo, hi, smoothstep(0.0, 0.75, v));
  var col = material.back;
  let edgeFill = clamp((frac - u) * inner.x + 0.5, 0.0, 1.0);
  let edgeLag = clamp((lag - u) * inner.x + 0.5, 0.0, 1.0);
  col = mix(col, material.lag, edgeLag);
  col = mix(col, fill, edgeFill);
  // quarter ticks on wide bars
  var tick = 0.0;
  if (inner.x > 46.0) {
    let q = fract(u * 4.0);
    let px = min(q, 1.0 - q) * inner.x * 0.25;
    tick = (1.0 - smoothstep(0.35, 0.9, px)) * step(0.02, u) * step(u, 0.98);
  }
  col *= 1.0 - tick * 0.35;
  let outCol = mix(material.border, col, aInner);
  let alpha = aOuter * mix(0.85, 1.0, aInner) * in.data.w;
  return vec4f(outCol * alpha, alpha);
}
`;

// ── AgX Punchy (postfx.ts default) inverse for UI colours
const AGX_INSET = new Matrix3().set(
  0.856627153315983, 0.0951212405381588, 0.0482516061458583,
  0.137318972929847, 0.761241990602591, 0.101439036467562,
  0.11189821299995, 0.0767994186031903, 0.811302368396859,
);
const AGX_OUTSET = new Matrix3().set(
  1.1271005818144368, -0.11060664309660323, -0.016493938717834573,
  -0.1413297634984383, 1.157823702216272, -0.016493938717834257,
  -0.14132976349843826, -0.11060664309660294, 1.2519364065950405,
);
const AGX_INSET_INV = AGX_INSET.clone().invert();
const AGX_OUTSET_INV = AGX_OUTSET.clone().invert();
const AGX_MIN_EV = -12.47393;
const AGX_MAX_EV = 4.026069;

function agxContrastEval(x: number): number {
  const x2 = x * x;
  const x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

function agxContrastInv(y: number): number {
  const target = Math.min(Math.max(y, 0.0005), 0.995);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 20; i++) {
    const mid = 0.5 * (lo + hi);
    if (agxContrastEval(mid) < target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const _c = new Color();
/** HDR scene-linear value that the post chain's AgX Punchy tone mapping turns into the given sRGB colour. */
export function inverseTonemap(hex: number, exposure: number, out: Vector3): Vector3 {
  const c = _c.setHex(hex); // linear (ColorManagement)
  const invGamma = 1 / 2.2;
  out.set(
    Math.pow(Math.min(Math.max(c.r, 0), 0.995), invGamma),
    Math.pow(Math.min(Math.max(c.g, 0), 0.995), invGamma),
    Math.pow(Math.min(Math.max(c.b, 0), 0.995), invGamma),
  );
  out.applyMatrix3(AGX_OUTSET_INV);
  // Invert AgX Punchy look: c5 = mix(l, c3^1.12, 1.14) where l = dot(c3, luma)
  const c5r = out.x;
  const c5g = out.y;
  const c5b = out.z;
  const invPow = 1 / 1.12;
  let l = Math.min(Math.max(0.2126 * c5r + 0.7152 * c5g + 0.0722 * c5b, 0.0005), 0.995);
  let r3 = l;
  let g3 = l;
  let b3 = l;
  for (let i = 0; i < 8; i++) {
    r3 = Math.pow(Math.max((c5r - l) / 1.14 + l, 1e-6), invPow);
    g3 = Math.pow(Math.max((c5g - l) / 1.14 + l, 1e-6), invPow);
    b3 = Math.pow(Math.max((c5b - l) / 1.14 + l, 1e-6), invPow);
    l = 0.2126 * r3 + 0.7152 * g3 + 0.0722 * b3;
  }
  const span = AGX_MAX_EV - AGX_MIN_EV;
  out.set(
    Math.pow(2, agxContrastInv(r3) * span + AGX_MIN_EV),
    Math.pow(2, agxContrastInv(g3) * span + AGX_MIN_EV),
    Math.pow(2, agxContrastInv(b3) * span + AGX_MIN_EV),
  );
  out.applyMatrix3(AGX_INSET_INV);
  out.multiplyScalar(1 / (1.23 * Math.max(exposure, 1e-3)));
  out.set(Math.max(0, out.x), Math.max(0, out.y), Math.max(0, out.z));
  return out;
}

const PALETTE = {
  team0: 0x2dd4bf,
  team0Dark: 0x169a8b,
  team1: 0xf59e0b,
  team1Dark: 0xb86e06,
  back: 0x0b1116,
  border: 0x020406,
  lag: 0xf3ece0,
};

interface Track {
  x: number;
  y: number;
  z: number;
  team: number;
  frac: number;
  lag: number;
  hold: number;
  used: boolean;
}

export class HealthBars {
  readonly mesh: Mesh;
  private geometry: InstancedBufferGeometry;
  private buffer: InstancedInterleavedBuffer;
  private data = new Float32Array(MAX_BARS * STRIDE);
  private material: ShaderMaterial;
  private tracks: Track[] = [];
  private next: Track[] = [];
  private spare: Track[] = [];
  private exposure = -1;
  private readonly u = {
    cssHeight: { value: 720 },
    heightScale: { value: 1 },
    team0: { value: new Vector3() },
    team1: { value: new Vector3() },
    team0Dark: { value: new Vector3() },
    team1Dark: { value: new Vector3() },
    back: { value: new Vector3() },
    border: { value: new Vector3() },
    lag: { value: new Vector3() },
  };
  /** CSS height of the canvas (default: the window): device px per CSS px = viewport height / this. */
  cssHeight = 0;
  /** Exposure of the post chain (the bar colours are pre-distorted by its inverse ACES curve); ≤ 0 = no tone mapping. */
  getExposure: () => number = () => 1;

  constructor(
    private readonly renderer: Renderer,
    private readonly mainCamera: Camera,
  ) {
    this.geometry = new InstancedBufferGeometry();
    this.geometry.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.geometry.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
    this.buffer = new InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(DynamicDrawUsage);
    this.geometry.setAttribute('c0', new InterleavedBufferAttribute(this.buffer, 4, 0));
    this.geometry.setAttribute('c1', new InterleavedBufferAttribute(this.buffer, 4, 4));
    // one transparent (alpha 0) bar until the first render(), so renderer.compile() builds the pipeline
    this.geometry.instanceCount = 1;
    this.material = new ShaderMaterial({
      name: 'fx.healthBars',
      code: BARS_WGSL,
      attributes: ['position', 'c0', 'c1'],
      uniforms: this.u,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: CustomBlending,
      blendEquation: AddEquation,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
      blendSrcAlpha: OneFactor,
      blendDstAlpha: OneMinusSrcAlphaFactor,
    });
    this.mesh = new Mesh(this.geometry, this.material);
    this.mesh.name = 'fx.healthBars';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 1000;
    // never draw into auxiliary views (planar reflection, thumbnails): only the main camera. The hook runs
    // per view right before the draw list is built, and the renderer skips invisible materials.
    this.mesh.onBeforeRender = (_r: unknown, _s: unknown, camera: Camera) => {
      this.material.visible = camera === this.mainCamera;
    };
    for (let i = 0; i < 64; i++) this.spare.push(this.newTrack());
  }

  private newTrack(): Track {
    return { x: 0, y: 0, z: 0, team: 0, frac: 1, lag: 1, hold: 0, used: false };
  }

  private updatePalette(): void {
    const ex = this.getExposure();
    const e = ex > 0 ? ex : -2;
    if (e === this.exposure) return;
    this.exposure = e;
    const u = this.u;
    const set = (v: Vector3, hex: number) => {
      if (e === -2) {
        _c.setHex(hex);
        v.set(_c.r, _c.g, _c.b);
      } else inverseTonemap(hex, e, v);
    };
    set(u.team0.value, PALETTE.team0);
    set(u.team1.value, PALETTE.team1);
    set(u.team0Dark.value, PALETTE.team0Dark);
    set(u.team1Dark.value, PALETTE.team1Dark);
    set(u.back.value, PALETTE.back);
    set(u.border.value, PALETTE.border);
    set(u.lag.value, PALETTE.lag);
  }

  /** Height multiplier (1 = ≈5 CSS px at 720p). */
  setHeightScale(k: number): void {
    this.u.heightScale.value = Math.max(0.5, Math.min(3, k));
  }

  render(bars: readonly HealthBar[], dt: number): void {
    this.updatePalette();
    // bar height in CSS px scales gently with the viewport (≈5 px at 720p); the shader converts to device px
    const css = this.cssHeight > 0 ? this.cssHeight : typeof window !== 'undefined' ? window.innerHeight : 720;
    this.u.cssHeight.value = Math.max(1, css);
    const n = Math.min(bars.length, MAX_BARS);
    const old = this.tracks;
    for (const t of old) t.used = false;
    const next = this.next;
    next.length = 0;
    const d = this.data;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const frac = Math.max(0, Math.min(1, Number.isFinite(b.frac) ? b.frac : 0));
      // match with last frame's bar: same team, nearest within reach
      let best: Track | null = null;
      let bestD = 36;
      for (let j = 0; j < old.length; j++) {
        const t = old[j];
        if (t.used || t.team !== b.team) continue;
        const dx = t.x - b.x;
        const dy = t.y - b.y;
        const dz = t.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestD) {
          bestD = d2;
          best = t;
        }
      }
      let t: Track;
      if (best) {
        t = best;
        t.used = true;
        if (frac < t.frac - 1e-4) {
          // new damage: keep the lag where it was (or at the previous value) and hold briefly
          t.lag = Math.max(t.lag, t.frac);
          t.hold = 0.45;
        }
        if (t.hold > 0) t.hold -= dt;
        else t.lag = Math.max(frac, t.lag - dt * (0.25 + (t.lag - frac) * 1.6));
        if (frac > t.lag) t.lag = frac;
      } else {
        t = this.spare.pop() ?? this.newTrack();
        t.used = true;
        t.lag = frac;
        t.hold = 0;
      }
      t.x = b.x;
      t.y = b.y;
      t.z = b.z;
      t.team = b.team;
      t.frac = frac;
      next.push(t);
      const o = i * STRIDE;
      d[o] = b.x;
      d[o + 1] = b.y;
      d[o + 2] = b.z;
      d[o + 3] = b.width;
      d[o + 4] = frac;
      d[o + 5] = t.lag;
      d[o + 6] = b.team;
      d[o + 7] = 1;
    }
    for (const t of old) if (!t.used) this.spare.push(t);
    this.next = old;
    this.tracks = next;
    this.geometry.instanceCount = n;
    if (n > 0) {
      this.buffer.clearUpdateRanges();
      this.buffer.addUpdateRange(0, n * STRIDE);
      this.buffer.needsUpdate = true;
    }
  }

  /** One transparent bar until the next render() (pipeline warm-up via renderer.compile). */
  warmup(): void {
    if (this.geometry.instanceCount > 0) return;
    this.data.fill(0, 0, STRIDE);
    this.buffer.clearUpdateRanges();
    this.buffer.addUpdateRange(0, STRIDE);
    this.buffer.needsUpdate = true;
    this.geometry.instanceCount = 1;
  }

  materials(): ShaderMaterial[] {
    return [this.material];
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.renderer.resources.releaseBuffer(this.buffer);
  }
}
