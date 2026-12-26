/**
 * Underwater effects behind the cutaway plane:
 *  - volumetric light shafts: one quad on the cutaway plane; each pixel below the live surface ray-marches the
 *    water body from the cut to the opaque scene (scene depth copy) with interleaved-gradient-noise jitter.
 *    Every sample receives sunlight attenuated with depth (Kd), modulated by the wave-focused beams (the
 *    caustic pattern projected up the refracted sun ray, strongly blurred), the cloud shadows and the sun
 *    shadow map (one compare per step: ships and the fortresses cast shafts of shadow into the water), and is
 *    absorbed back along the view path. Phase: the water's forward-scattering lobe;
 *  - marine snow: drifting particulates (instanced camera-facing quads, one draw), brighter near the surface,
 *    wrapped around the camera, absorbed along the view path.
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  ShaderMaterial,
  Sphere,
  Vector3,
  Vector4,
} from '../../gpu';
import { rng } from './waves';

const SHAFT_WGSL = /* wgsl */ `
struct VIn { @location(0) position: vec3f }
struct VOut { @builtin(position) clip: vec4f, @location(0) world: vec3f }
@vertex fn vs(in: VIn) -> VOut {
  let cam = material.cam;
  let zf = env.waterAbsorb.w - 0.02;
  let d = max(cam.y - zf, 5.0);
  let hw = d * cam.z * 1.2 + 20.0;
  let wp = vec3f(cam.x + in.position.x * hw, mix(1.6, -48.0, in.position.y), zf);
  var o: VOut;
  o.world = wp;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  return o;
}
fn shadowOnce(p: vec3f) -> f32 {
  if (frame.sunDir.w < 0.5) { return 1.0; }
  let count = i32(frame.shadowParams.w);
  let viewDist = dot(p - frame.cameraPos.xyz, frame.cameraDir.xyz);
  var ci = -1;
  for (var i = 0; i < 4; i++) {
    if (i < count && ci < 0 && viewDist < frame.cascadeSplits[i]) { ci = i; }
  }
  if (ci < 0) { return 1.0; }
  let clip = frame.cascades[ci] * vec4f(p, 1.0);
  let ndc = clip.xyz / clip.w;
  let uv = ndcToUV(ndc.xy);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0)) || ndc.z > 1.0) { return 1.0; }
  return textureSampleCompareLevel(shadowMap, shadowSamp, uv, ci, ndc.z + frame.shadowParams.x * 4.0);
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  if (material.info.y <= 0.03) { discard; }
  let E = in.world;
  let C = frame.cameraPos.xyz;
  let etaE = envWaterHeight(E.xz);
  if (E.y >= etaE || C.z <= E.z) { discard; }
  let rd = normalize(E - C);
  // end of the march: the opaque scene behind the cut (or the far water)
  let zs = sceneDepthAt(in.clip.xy);
  var sMax = 160.0;
  if (zs > 0.0) {
    let X = worldFromDepth(in.clip.xy * frame.viewport.zw, zs);
    sMax = min(sMax, max(dot(X - E, rd), 0.0));
  }
  if (sMax <= 0.05) { discard; }
  let maxSteps = i32(material.info.x);
  if (maxSteps <= 0) { discard; }
  let steps = clamp(i32(ceil(f32(maxSteps) * clamp(sMax / 65.0, 0.35, 1.0))), min(4, maxSteps), maxSteps);
  let jit = ign(in.clip.xy + 5.588238 * f32(u32(frame.params.w) % 64u));
  let r = env.refract.xyz;
  let ph = envPhase(dot(rd, r));
  let t = envTime();
  var acc = vec3f(0.0);
  // samples denser near the cut (quadratic spacing)
  for (var i = 0; i < 24; i++) {
    if (i >= steps) { break; }
    let u0 = (f32(i) + jit) / f32(steps);
    let u1 = (f32(i) + 1.0 + jit) / f32(steps);
    let s = sMax * u0 * u0;
    let ds = sMax * (u1 * u1 - u0 * u0);
    let X = E + rd * s;
    let d = envWaterHeight(X.xz) - X.y;
    if (d <= 0.0) { continue; }
    // wave-focused beams: the caustic field at the surface point above X along the refracted sun ray
    let q = X.xz + r.xz / max(r.y, 0.25) * d;
    let uv = q * (env.waterKd.w * 0.3) + vec2f(0.007, 0.004) * t;
    let lod = 2.5 + clamp(d * 0.05, 0.0, 2.0);
    let b = textureSampleLevel(tEnvCaustics, linearRepeat, uv, lod).r;
    let beam = pow(max(b, 0.0), 3.0) * 1.6;
    let sun = shadowOnce(X) * envSunVisibility(vec3f(q.x, 0.0, q.y)).x;
    // only the focused excess: the uniform in-scatter is already in envFog (shadows thin the beams out)
    let lit = max(beam * sun - 0.8, 0.0);
    let T = exp(-env.waterAbsorb.rgb * s - env.waterKd.rgb * d);
    acc += T * (lit * ds * smoothstep(0.0, 2.0, d));
  }
  var c = material.shaftColor.rgb * acc * ph * material.info.y;
  // the air between the camera and the cut
  c = envFogTransmit(c, E);
  return vec4f(c, 1.0);
}
`;

const SNOW_WGSL = /* wgsl */ `
struct VIn { @location(0) position: vec3f, @location(1) seed: vec4f }
struct VOut { @builtin(position) clip: vec4f, @location(0) world: vec3f, @location(1) local: vec2f, @location(2) a: f32 }
@vertex fn vs(in: VIn) -> VOut {
  let t = envTime();
  let cam = material.cam;
  let z = env.waterAbsorb.w - 0.6 - in.seed.z * 46.0;
  let d = max(cam.y - z, 5.0);
  let W = d * cam.z * 2.3 + 30.0;
  var x = cam.x + (fract(in.seed.x + t * 0.0021 * (0.5 + in.seed.w) - cam.x / W) - 0.5) * W;
  let y = -0.6 - fract(in.seed.y + t * 0.0025 * (0.6 + in.seed.w)) * 44.0;
  x += sin(t * 0.3 + in.seed.w * 30.0) * 0.4;
  let c = vec3f(x, y, z);
  let dist = max(distance(c, frame.cameraPos.xyz), 1.0);
  // 1–4 px discs
  let px = clamp(material.cam.w * (0.07 + 0.09 * in.seed.w) / dist, 1.0, 4.0);
  let size = px * dist / max(material.cam.w, 1.0) * 0.5;
  let R = frame.invView[0].xyz;
  let U = frame.invView[1].xyz;
  let wp = c + (R * in.position.x + U * in.position.y) * size;
  var o: VOut;
  o.world = c;
  o.local = in.position.xy;
  o.a = 0.35 + 0.65 * in.seed.w;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let r = dot(in.local, in.local);
  if (r > 1.0) { discard; }
  let depth = envWaterHeight(in.world.xz) - in.world.y;
  if (depth <= 0.2) { discard; }
  let a = (1.0 - r) * in.a * exp(-depth * 0.05);
  return vec4f(envFogTransmit(material.snowColor.rgb * a, in.world), 1.0);
}
`;

export class Underwater {
  readonly group = new Group();
  readonly shaftMaterial: ShaderMaterial;
  readonly snowMaterial: ShaderMaterial;
  private readonly snowGeo: InstancedBufferGeometry;
  private readonly shaftGeo: BufferGeometry;
  /** camera x, z, halfTan, pixels per unit at distance 1 */
  readonly cam = { value: new Vector4(0, 100, 0.3, 600) };
  readonly shaftColor = { value: new Vector4(0.1, 0.2, 0.22, 0) };
  /** x: march steps, y: beam (caustic) strength */
  readonly shaftInfo = { value: new Vector4(16, 1, 0, 0) };
  readonly snowColor = { value: new Vector4(0.3, 0.4, 0.42, 0) };
  private readonly maxSnow: number;

  constructor(snowCount: number) {
    this.group.name = 'env.underwater';
    this.shaftGeo = new BufferGeometry();
    this.shaftGeo.setAttribute('position', new BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0]), 3));
    this.shaftGeo.setIndex(new BufferAttribute(new Uint16Array([0, 2, 1, 1, 2, 3]), 1));
    this.shaftGeo.boundingSphere = new Sphere(new Vector3(), 1e9);
    this.shaftMaterial = new ShaderMaterial({
      name: 'env.shafts',
      code: SHAFT_WGSL,
      uniforms: { cam: this.cam, shaftColor: this.shaftColor, info: this.shaftInfo },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: AdditiveBlending,
      premultipliedAlpha: true,
      side: 2,
      fog: false,
    });
    const shafts = new Mesh(this.shaftGeo, this.shaftMaterial);
    shafts.name = 'env.shafts';
    shafts.frustumCulled = false;
    shafts.renderOrder = 5;
    this.group.add(shafts);

    // marine snow
    this.maxSnow = snowCount;
    this.snowGeo = new InstancedBufferGeometry();
    this.snowGeo.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    this.snowGeo.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
    const r = rng(777);
    const seeds = new Float32Array(snowCount * 4);
    for (let i = 0; i < snowCount * 4; i++) seeds[i] = r();
    this.snowGeo.setAttribute('seed', new InstancedBufferAttribute(seeds, 4));
    this.snowGeo.instanceCount = snowCount;
    this.snowGeo.boundingSphere = new Sphere(new Vector3(), 1e9);
    this.snowMaterial = new ShaderMaterial({
      name: 'env.snow',
      code: SNOW_WGSL,
      uniforms: { cam: this.cam, snowColor: this.snowColor },
      attributes: ['position', 'seed'],
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      premultipliedAlpha: true,
      side: 2,
      fog: false,
    });
    const snow = new Mesh(this.snowGeo, this.snowMaterial);
    snow.name = 'env.snow';
    snow.frustumCulled = false;
    snow.renderOrder = 6;
    this.group.add(snow);
  }

  setSnowCount(n: number): void {
    this.snowGeo.instanceCount = Math.max(1, Math.min(n, this.maxSnow));
  }

  dispose(): void {
    this.shaftGeo.dispose();
    this.snowGeo.dispose();
    this.shaftMaterial.dispose();
    this.snowMaterial.dispose();
  }
}
