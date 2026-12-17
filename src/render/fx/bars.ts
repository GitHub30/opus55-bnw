/**
 * Health bars: one instanced draw of screen-facing quads anchored in world space. Width follows the
 * world width (clamped to a readable pixel range), height is a fixed pixel size (~5 px), drawn on top
 * of the scene (no depth test). A light "recent damage" segment holds briefly then drains toward the
 * current value; bars are matched frame-to-frame by team + nearest position (HealthBar has no id).
 *
 * The composer tone-maps the whole HDR frame (ACES) after the scene pass, so the UI colours are
 * pre-distorted with the inverse ACES fit for the current exposure: the final pixels show the exact
 * design colours (#2dd4bf / #f59e0b) instead of washed-out tones.
 */
import * as THREE from 'three';
import type { HealthBar } from '../contracts';

const MAX_BARS = 512;
const STRIDE = 8;

const VERT = /* glsl */ `
attribute vec4 c0; // world anchor xyz, world width
attribute vec4 c1; // frac, lag (recent damage), team, alpha
uniform vec2 uRes;
uniform float uHeightPx;
uniform float uPr;
uniform float uHide;
varying vec2 vPx;      // pixel coords inside the bar (0..w, 0..h)
varying vec2 vSize;    // bar size in px
varying vec4 vData;
void main() {
  vec4 clip = projectionMatrix * viewMatrix * vec4(c0.xyz, 1.0);
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec4 clip2 = projectionMatrix * viewMatrix * vec4(c0.xyz + camR * c0.w, 1.0);
  float wPx = abs(clip2.x / clip2.w - clip.x / clip.w) * 0.5 * uRes.x;
  wPx = clamp(wPx, 22.0 * uPr, 150.0 * uPr);
  // whole-pixel size + 1 px border on each side, snapped to the pixel grid (crisp edges)
  vec2 size = floor(vec2(wPx, uHeightPx) + 0.5) + 2.0;
  vec2 ndc = clip.xy / clip.w;
  vec2 lo = floor((ndc * 0.5 + 0.5) * uRes - size * 0.5 + 0.5);
  vec2 corner = lo + (position.xy * 0.5 + 0.5) * size;
  vSize = size;
  vPx = (position.xy * 0.5 + 0.5) * size;
  vData = c1;
  float behind = clip.w <= 0.0 || uHide > 0.5 ? 1.0 : 0.0;
  gl_Position = vec4((corner / uRes * 2.0 - 1.0) * clip.w, behind > 0.5 ? 2.0 * clip.w : 0.0, clip.w);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uTeam0;
uniform vec3 uTeam1;
uniform vec3 uTeam0Dark;
uniform vec3 uTeam1Dark;
uniform vec3 uBack;
uniform vec3 uBorder;
uniform vec3 uLag;
varying vec2 vPx;
varying vec2 vSize;
varying vec4 vData;
// rounded-rect signed distance (pixels)
float sdRound(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
void main() {
  vec2 c = vPx - vSize * 0.5;
  float dOuter = sdRound(c, vSize * 0.5, 2.0);
  float aOuter = clamp(0.5 - dOuter, 0.0, 1.0);
  if (aOuter <= 0.0) discard;
  // inner area (inside the 1 px border)
  vec2 inner = vSize - 2.0;
  vec2 ip = vPx - 1.0;
  float dInner = sdRound(c, inner * 0.5, 1.5);
  float aInner = clamp(0.5 - dInner, 0.0, 1.0);
  float u = ip.x / inner.x;
  float frac = vData.x;
  float lag = vData.y;
  bool t1 = vData.z > 0.5;
  vec3 hi = t1 ? uTeam1 : uTeam0;
  vec3 lo = t1 ? uTeam1Dark : uTeam0Dark;
  // vertical sheen: lighter top line, darker bottom
  float v = ip.y / inner.y;
  vec3 fill = mix(lo, hi, smoothstep(0.0, 0.75, v));
  vec3 col = uBack;
  float edgeFill = clamp((frac - u) * inner.x + 0.5, 0.0, 1.0);
  float edgeLag = clamp((lag - u) * inner.x + 0.5, 0.0, 1.0);
  col = mix(col, uLag, edgeLag);
  col = mix(col, fill, edgeFill);
  // quarter ticks on wide bars
  float tick = 0.0;
  if (inner.x > 46.0) {
    float q = fract(u * 4.0);
    float px = min(q, 1.0 - q) * inner.x * 0.25;
    tick = (1.0 - smoothstep(0.35, 0.9, px)) * step(0.02, u) * step(u, 0.98);
  }
  col *= 1.0 - tick * 0.35;
  vec3 outCol = mix(uBorder, col, aInner);
  float alpha = aOuter * mix(0.85, 1.0, aInner) * vData.w;
  gl_FragColor = vec4(outCol * alpha, alpha);
}
`;

// ── ACES (three.js ACESFilmicToneMapping) inverse for UI colours
const IN = new THREE.Matrix3().set(0.59719, 0.35458, 0.04823, 0.076, 0.90834, 0.01566, 0.0284, 0.13383, 0.83777);
const OUT = new THREE.Matrix3().set(1.60475, -0.53108, -0.07367, -0.10208, 1.10813, -0.00605, -0.00327, -0.07276, 1.07602);
const IN_INV = IN.clone().invert();
const OUT_INV = OUT.clone().invert();

function rrtInv(y: number): number {
  // solve (v² + 0.0245786 v − 0.000090537) / (0.983729 v² + 0.432951 v + 0.238081) = y for v ≥ 0
  y = Math.min(Math.max(y, 0), 0.99);
  const a = 1 - 0.983729 * y;
  const b = 0.0245786 - 0.432951 * y;
  const c = -0.000090537 - 0.238081 * y;
  return (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a);
}

/** HDR scene-linear value that the composer's ACES tone mapping turns into the given sRGB colour. */
export function inverseTonemap(hex: number, exposure: number, out: THREE.Vector3): THREE.Vector3 {
  const c = new THREE.Color(hex); // linear (ColorManagement)
  out.set(c.r, c.g, c.b).applyMatrix3(OUT_INV);
  out.set(rrtInv(out.x), rrtInv(out.y), rrtInv(out.z)).applyMatrix3(IN_INV);
  out.multiplyScalar(0.6 / Math.max(exposure, 1e-3));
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
  readonly mesh: THREE.Mesh;
  private geometry: THREE.InstancedBufferGeometry;
  private buffer: THREE.InstancedInterleavedBuffer;
  private data = new Float32Array(MAX_BARS * STRIDE);
  private material: THREE.ShaderMaterial;
  private tracks: Track[] = [];
  private next: Track[] = [];
  private spare: Track[] = [];
  private exposure = -1;
  private res = new THREE.Vector2(1, 1);

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly mainCamera: THREE.Camera,
  ) {
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.buffer = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('c0', new THREE.InterleavedBufferAttribute(this.buffer, 4, 0));
    this.geometry.setAttribute('c1', new THREE.InterleavedBufferAttribute(this.buffer, 4, 4));
    this.geometry.instanceCount = 0;
    this.material = new THREE.ShaderMaterial({
      name: 'fx.healthBars',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uRes: { value: this.res },
        uHeightPx: { value: 5 },
        uPr: { value: 1 },
        uHide: { value: 0 },
        uTeam0: { value: new THREE.Vector3() },
        uTeam1: { value: new THREE.Vector3() },
        uTeam0Dark: { value: new THREE.Vector3() },
        uTeam1Dark: { value: new THREE.Vector3() },
        uBack: { value: new THREE.Vector3() },
        uBorder: { value: new THREE.Vector3() },
        uLag: { value: new THREE.Vector3() },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'fx.healthBars';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 1000;
    // never draw into auxiliary passes (planar reflection, thumbnails): only the main camera
    this.mesh.onBeforeRender = (_r, _s, camera) => {
      const hide = camera === this.mainCamera ? 0 : 1;
      const u = this.material.uniforms.uHide;
      if (u.value !== hide) {
        u.value = hide;
        this.material.uniformsNeedUpdate = true;
      }
    };
    for (let i = 0; i < 64; i++) this.spare.push(this.newTrack());
  }

  private newTrack(): Track {
    return { x: 0, y: 0, z: 0, team: 0, frac: 1, lag: 1, hold: 0, used: false };
  }

  private updatePalette(): void {
    const e = this.renderer.toneMapping === THREE.NoToneMapping ? -2 : this.renderer.toneMappingExposure;
    if (e === this.exposure) return;
    this.exposure = e;
    const u = this.material.uniforms;
    const set = (key: string, hex: number) => {
      const v = u[key].value as THREE.Vector3;
      if (e === -2) {
        const c = new THREE.Color(hex);
        v.set(c.r, c.g, c.b);
      } else inverseTonemap(hex, e, v);
    };
    set('uTeam0', PALETTE.team0);
    set('uTeam1', PALETTE.team1);
    set('uTeam0Dark', PALETTE.team0Dark);
    set('uTeam1Dark', PALETTE.team1Dark);
    set('uBack', PALETTE.back);
    set('uBorder', PALETTE.border);
    set('uLag', PALETTE.lag);
  }

  private heightScale = 1;
  /** Height multiplier (1 = ≈5 CSS px at 720p). */
  setHeightScale(k: number): void {
    this.heightScale = Math.max(0.5, Math.min(3, k));
  }

  render(bars: readonly HealthBar[], dt: number): void {
    this.updatePalette();
    this.renderer.getDrawingBufferSize(this.res);
    // bar height in CSS px scales gently with the viewport (≈5 px at 720p), converted to device px
    const pr = Math.max(0.5, this.renderer.getPixelRatio());
    const css = this.res.y / pr;
    this.material.uniforms.uPr.value = pr;
    this.material.uniforms.uHeightPx.value = Math.round(this.heightScale * Math.max(4, Math.min(7, css / 140)) * pr);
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

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
