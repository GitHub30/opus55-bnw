/**
 * Base class of every material. A material describes HOW a mesh is drawn: the shader program (WGSL, built by
 * the subclass), its uniforms/textures and the fixed-function state (blending, depth, culling).
 *
 * Depth modes are semantic ("Less" = closer passes): the renderer uses reversed-Z and maps them itself.
 */
import { EventDispatcher } from '../core/EventDispatcher';
import {
  AddEquation,
  FrontSide,
  LessEqualDepth,
  NormalBlending,
  OneMinusSrcAlphaFactor,
  SrcAlphaFactor,
  type BlendEquation,
  type BlendFactor,
  type Blending,
  type DepthModes,
  type Side,
} from '../constants';

let _materialId = 0;

export class Material extends EventDispatcher {
  readonly isMaterial = true;
  readonly id = _materialId++;
  name = '';
  type = 'Material';

  /** Drawn in the transparent pass (after opaques, sorted back to front, reads the opaque scene color/depth). */
  transparent = false;
  opacity = 1;
  /** Fragments with alpha below this are discarded (also in the shadow pass). */
  alphaTest = 0;
  side: Side = FrontSide;
  /** Which faces cast shadows (null = same as `side`). */
  shadowSide: Side | null = null;
  blending: Blending = NormalBlending;
  blendSrc: BlendFactor = SrcAlphaFactor;
  blendDst: BlendFactor = OneMinusSrcAlphaFactor;
  blendEquation: BlendEquation = AddEquation;
  blendSrcAlpha: BlendFactor | null = null;
  blendDstAlpha: BlendFactor | null = null;
  blendEquationAlpha: BlendEquation | null = null;
  /** Source colors are already multiplied by alpha (NormalBlending then uses ONE, ONE_MINUS_SRC_ALPHA). */
  premultipliedAlpha = false;
  depthTest = true;
  depthWrite = true;
  depthFunc: DepthModes = LessEqualDepth;
  colorWrite = true;
  polygonOffset = false;
  polygonOffsetFactor = 0;
  polygonOffsetUnits = 0;
  visible = true;
  /** false = written to the HDR buffer as display-referred color (the renderer still tone-maps the frame). */
  toneMapped = true;
  /** Multiply albedo by the geometry's `color` attribute (vec3 or vec4). */
  vertexColors = false;
  /** Apply the environment's aerial perspective / underwater fog (envFog). */
  fog = true;
  userData: Record<string, unknown> = {};

  /** Bumped whenever something that changes the compiled pipeline/shader changes. */
  version = 0;

  set needsUpdate(v: boolean) {
    if (v) this.version++;
  }

  /** Copy the common state (not the program) from another material. */
  copy(source: Material): this {
    this.name = source.name;
    this.transparent = source.transparent;
    this.opacity = source.opacity;
    this.alphaTest = source.alphaTest;
    this.side = source.side;
    this.shadowSide = source.shadowSide;
    this.blending = source.blending;
    this.blendSrc = source.blendSrc;
    this.blendDst = source.blendDst;
    this.blendEquation = source.blendEquation;
    this.blendSrcAlpha = source.blendSrcAlpha;
    this.blendDstAlpha = source.blendDstAlpha;
    this.blendEquationAlpha = source.blendEquationAlpha;
    this.premultipliedAlpha = source.premultipliedAlpha;
    this.depthTest = source.depthTest;
    this.depthWrite = source.depthWrite;
    this.depthFunc = source.depthFunc;
    this.colorWrite = source.colorWrite;
    this.polygonOffset = source.polygonOffset;
    this.polygonOffsetFactor = source.polygonOffsetFactor;
    this.polygonOffsetUnits = source.polygonOffsetUnits;
    this.visible = source.visible;
    this.toneMapped = source.toneMapped;
    this.vertexColors = source.vertexColors;
    this.fog = source.fog;
    this.userData = JSON.parse(JSON.stringify(source.userData));
    return this;
  }

  /** Assign known properties from a parameter object (unknown keys are ignored with a dev warning). */
  setValues(values: Record<string, unknown> | undefined): void {
    if (!values) return;
    for (const key of Object.keys(values)) {
      const v = values[key];
      if (v === undefined) continue;
      if (!(key in this)) {
        if (import.meta.env?.DEV) console.warn(`[gpu] ${this.type}: unknown parameter '${key}'`);
        continue;
      }
      const cur = (this as Record<string, unknown>)[key];
      if (cur && typeof cur === 'object' && 'copy' in cur && typeof (cur as { copy: unknown }).copy === 'function' && v && typeof v === 'object' && (cur as object).constructor === (v as object).constructor) {
        (cur as { copy(v: unknown): void }).copy(v);
      } else if (cur && typeof cur === 'object' && 'set' in cur && typeof (cur as { set: unknown }).set === 'function' && (typeof v === 'number' || typeof v === 'string')) {
        (cur as { set(v: unknown): void }).set(v); // e.g. color: 0xff8800
      } else {
        (this as Record<string, unknown>)[key] = v;
      }
    }
  }

  dispose(): void {
    this.dispatchEvent({ type: 'dispose' });
  }
}
