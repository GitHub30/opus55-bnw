/**
 * WGSL for the analytic GPU particle pools (one ShaderMaterial per pool, `lit: true` for the shadow helpers).
 *
 * Every particle is one instance of a 4-vertex quad. Its whole life is described by the spawn attributes
 * (8 × vec4, see ParticlePool) and evaluated in closed form in the vertex shader:
 *   position: x(t) = x0 + (v0 − a/k)(1 − e^{−kt})/k + (a/k)·t     (linear drag k, constant accel a incl. wind·k)
 *   size:     s(t) = mix(s0, s1, 1 − (1 − t)^grow)                    (fast-then-slow expansion)
 *   rotation: r(t) = r0 + spin·(1 − e^{−kt})/k                         (spin slows with drag)
 *   emission: E(t) = E0·e^{−cool·age}                                  (fire temperature / glow intensity)
 * No CPU work per particle per frame.
 *
 * Lighting comes straight from the engine's per-view Frame uniforms (sun radiance + direction, cascaded
 * sun shadow map sampled at the particle centre, SH sky irradiance, hemisphere/ambient, every point light
 * incl. the pooled explosion flashes). Per fragment, LIT smoke uses the atlas normal with wrapped diffuse,
 * a two-tap light march through the sprite's own density toward the sun (self-shadowed billows), a
 * Henyey–Greenstein forward lobe (silver lining when back-lit) and thickness-weighted ambient occlusion;
 * envSunVisibility adds cloud shadows / underwater extinction and the UNDER pool runs envModulateLighting.
 * Fire is an HDR blackbody ramp. Soft particles fade against the opaque scene depth (sceneDepthAt).
 * envFog is applied per fragment as transmittance + in-scatter (affine decomposition), so premultiplied
 * smoke gets haze / underwater absorption and additive glows only lose energy.
 */

/** Particle flags (bit field stored in a float attribute). */
export const PF = {
  /** Velocity-aligned, stretched by speed (sparks, droplets, streaks). */
  STRETCH: 1,
  /** Lies flat in the XZ plane (rings / foam on the water). */
  HORIZONTAL: 2,
  /** Receives sun / ambient / flash lighting (normal-mapped). */
  LIT: 4,
  /** Hidden below the local water surface. */
  ABOVE: 8,
  /** Hidden above the local water surface. */
  BELOW: 16,
  /** Blackbody emission from temperature (emit = Kelvin) × atlas aux. */
  FIRE: 32,
  /** Water shading: sun glint + translucency (spray, columns, mist). */
  WATER: 64,
  /** Oriented along velocity, anchored at its base (muzzle cones). */
  ALIGN: 128,
  /** Ignores wind. */
  NOWIND: 256,
  /** Air bubble shading (rim + highlight). */
  BUBBLE: 512,
  /** Unlit emissive: colour × emit × shape (glows, sparks, rings). */
  EMISSIVE: 1024,
} as const;

/** Flash point lights in the pool (≤ 12 so the scene stays under the engine's 16 point lights). */
export const MAX_FLASH = 8;

/** Atlas grid (cells per side). */
export const ATLAS_GRID = 8;

/** Blackbody colour + HDR radiance shared by particles and sprites (prefixed: the env chunk is global). */
export const FX_BLACKBODY_WGSL = /* wgsl */ `
// blackbody chroma (linear sRGB, max channel = 1) — piecewise fit of the Planckian locus
fn fxBbChroma(T: f32) -> vec3f {
  var g: f32;
  var b: f32;
  if (T < 1200.0) { g = mix(0.012, 0.086, clamp((T - 800.0) / 400.0, 0.0, 1.0)); b = 0.0; }
  else if (T < 2000.0) { g = mix(0.086, 0.25, (T - 1200.0) / 800.0); b = mix(0.0, 0.006, (T - 1200.0) / 800.0); }
  else if (T < 3000.0) { g = mix(0.25, 0.456, (T - 2000.0) / 1000.0); b = mix(0.006, 0.147, (T - 2000.0) / 1000.0); }
  else if (T < 4000.0) { g = mix(0.456, 0.637, (T - 3000.0) / 1000.0); b = mix(0.147, 0.366, (T - 3000.0) / 1000.0); }
  else { g = mix(0.637, 0.955, clamp((T - 4000.0) / 2500.0, 0.0, 1.0)); b = mix(0.366, 0.99, clamp((T - 4000.0) / 2500.0, 0.0, 1.0)); }
  return vec3f(1.0, g, b);
}
// HDR radiance of incandescent gas: Planck-like steep growth with temperature (artistic fit in the visible band)
fn fxBlackbody(T: f32, gain: f32) -> vec3f {
  let x = max(T - 650.0, 0.0) / 850.0;
  return fxBbChroma(T) * (x * x * x) * gain;
}
`;

const FLAGS_WGSL = /* wgsl */ `
const PF_STRETCH: u32 = 1u;
const PF_HORIZONTAL: u32 = 2u;
const PF_LIT: u32 = 4u;
const PF_ABOVE: u32 = 8u;
const PF_BELOW: u32 = 16u;
const PF_FIRE: u32 = 32u;
const PF_WATER: u32 = 64u;
const PF_ALIGN: u32 = 128u;
const PF_NOWIND: u32 = 256u;
const PF_BUBBLE: u32 = 512u;
const PF_EMISSIVE: u32 = 1024u;
const FX_GRID: f32 = ${ATLAS_GRID}.0;
`;

/**
 * Particle material code. Material uniforms: time, fireGain, softness, wind (vec3f); texture fxAtlas.
 * Defines: ADDITIVE (glow pool: emission only, additive blend), UNDER (underwater pool).
 */
export const PARTICLE_WGSL = /* wgsl */ `
${FLAGS_WGSL}
${FX_BLACKBODY_WGSL}

struct PIn {
  @location(0) position: vec3f,
  @location(1) a0: vec4f, // pos.xyz, birth
  @location(2) a1: vec4f, // vel.xyz, life
  @location(3) a2: vec4f, // acc.xyz, drag
  @location(4) a3: vec4f, // size0, size1, rot0, spin
  @location(5) a4: vec4f, // rgb, opacity
  @location(6) a5: vec4f, // frame, flags, emit, cool
  @location(7) a6: vec4f, // grow, fadeIn, erode, aspect
  @location(8) a7: vec4f, // fadeOut, stretch, wobble, wobbleFreq
}

struct POut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec4f,          // atlas uv, local corner (-1..1)
  @location(1) wp: vec3f,
  @location(2) color: vec4f,       // rgb, alpha multiplier
  @location(3) misc: vec4f,        // emission (K or intensity), erosion threshold, life fraction, soft distance
  @location(4) @interpolate(flat) flags: u32,
  @location(5) sunCol: vec3f,      // sun radiance × shadow-map visibility at the particle
  @location(6) sunS: vec3f,        // sun direction in sprite space
  @location(7) upS: vec3f,         // world up in sprite space
  @location(8) ambUp: vec3f,       // ambient radiance from above (sky SH + hemisphere + point lights)
  @location(9) ambDn: vec3f,       // ambient radiance from below
}

fn fxHidden() -> POut {
  var o: POut;
  o.clip = vec4f(0.0, 0.0, -2.0, 1.0);
  return o;
}

@vertex fn vs(in: PIn) -> POut {
  let age = material.time - in.a0.w;
  let life = in.a1.w;
  let t = age / max(life, 1e-4);
  if (t < 0.0 || t >= 1.0 || life <= 0.0) { return fxHidden(); }
  var o: POut;
  let fl = u32(in.a5.y + 0.5);
  o.flags = fl;
  let k = in.a2.w;
  var acc = in.a2.xyz;
  if ((fl & PF_NOWIND) == 0u) { acc += material.wind * k; }
  var pos: vec3f;
  var vel: vec3f;
  var g: f32;
  if (k > 1e-3) {
    let e = exp(-k * age);
    g = (1.0 - e) / k;
    let term = acc / k;
    pos = in.a0.xyz + (in.a1.xyz - term) * g + term * age;
    vel = (in.a1.xyz - term) * e + term;
  } else {
    g = age;
    pos = in.a0.xyz + in.a1.xyz * age + 0.5 * acc * age * age;
    vel = in.a1.xyz + acc * age;
  }
  // wobble (bubbles, embers): sideways oscillation
  if (in.a7.z > 0.0) {
    let ph = age * in.a7.w + in.a3.z * 7.0;
    pos.x += in.a7.z * sin(ph);
    pos.z += in.a7.z * 0.6 * cos(ph * 1.3);
  }
  let size = mix(in.a3.x, in.a3.y, 1.0 - pow(max(1.0 - t, 0.0), in.a6.x));
  let rot = in.a3.z + in.a3.w * g;

  // fades: fade-in fraction, fade-out from a7.x to the end, erosion grows with life
  var fin = 1.0;
  if (in.a6.y > 0.0) { fin = smoothstep(0.0, in.a6.y, t); }
  let fout = 1.0 - smoothstep(in.a7.x, 1.0, t);
  let erodeT = in.a6.z * smoothstep(0.0, 1.0, t);

  let camR = frame.invView[0].xyz;
  let camU = frame.invView[1].xyz;
  let camB = frame.invView[2].xyz;
  var X: vec3f;
  var Y: vec3f;
  var Z: vec3f;
  var ext = vec2f(size, size * in.a6.w);
  var center = pos;
  if ((fl & (PF_STRETCH | PF_ALIGN)) != 0u) {
    let vv = (frame.view * vec4f(vel, 0.0)).xyz;
    let l2 = length(vv.xy);
    var dir = vec2f(1.0, 0.0);
    if (l2 > 1e-5) { dir = vv.xy / l2; }
    X = camR * dir.x + camU * dir.y;
    Y = -camR * dir.y + camU * dir.x;
    Z = camB;
    if ((fl & PF_STRETCH) != 0u) {
      // motion blur: the streak covers the distance travelled during the exposure (stretch seconds)
      let halfLen = size + 0.5 * l2 * in.a7.y;
      ext = vec2f(halfLen, size * in.a6.w);
      center = pos - X * (halfLen - size);
    } else {
      center = pos + X * size * 0.85;
    }
  } else if ((fl & PF_HORIZONTAL) != 0u) {
    let cr = cos(rot);
    let sr = sin(rot);
    X = vec3f(cr, 0.0, sr);
    Y = vec3f(sr, 0.0, -cr);
    Z = vec3f(0.0, 1.0, 0.0);
  } else {
    let cr = cos(rot);
    let sr = sin(rot);
    X = camR * cr + camU * sr;
    Y = -camR * sr + camU * cr;
    Z = camB;
  }
  let wp = center + X * (in.position.x * ext.x) + Y * (in.position.y * ext.y);
  o.wp = wp;
  o.clip = frame.viewProj * vec4f(wp, 1.0);

  let fr = in.a5.x;
  let cell = vec2f(fr - FX_GRID * floor(fr / FX_GRID), floor(fr / FX_GRID));
  // atlas row 0 is the top of the generated texture (render-target convention): flip the quad's v
  let cuv = vec2f(in.position.x * 0.5 + 0.5, 0.5 - in.position.y * 0.5);
  o.uv = vec4f((cell + cuv) / FX_GRID, in.position.xy);
  o.color = vec4f(in.a4.rgb, in.a4.a * fin * fout);
  let emit = in.a5.z * exp(-in.a5.w * age);
  // soft-particle distance: a fraction of the sprite size (flat sprites lie on surfaces: no fade)
  var soft = clamp(size * 0.5, 0.15, 4.0) * material.softness;
  if ((fl & (PF_HORIZONTAL | PF_STRETCH)) != 0u) { soft = 0.0; }
  o.misc = vec4f(emit, erodeT, t, soft);

  o.sunS = vec3f(0.0, 0.0, 1.0);
  o.upS = vec3f(0.0, 1.0, 0.0);
  if ((fl & (PF_LIT | PF_WATER | PF_BUBBLE)) != 0u) {
    let L = frame.sunDir.xyz;
    o.sunS = vec3f(dot(L, X), dot(L, Y), dot(L, Z));
    o.upS = vec3f(X.y, Y.y, Z.y);
    // direct sun through the shadow map at the particle centre (ships / fortresses shade smoke)
    var vis = 1.0;
    if (frame.sunDir.w > 0.5) { vis = fxShadowOnce(pos); }
    o.sunCol = frame.sunColor.rgb * vis;
    // ambient: SH sky irradiance (IBL) + hemisphere/ambient lights, from above and below
    let iblI = frame.ambientSky.w;
    let up = shIrradiance(vec3f(0.0, 1.0, 0.0)) * iblI + frame.ambientSky.rgb * RECIPROCAL_PI;
    let dn = shIrradiance(vec3f(0.0, -1.0, 0.0)) * iblI + frame.ambientGround.rgb * RECIPROCAL_PI;
    // point lights (explosion flashes, lamps): isotropic in-scatter at the particle
    var fsum = vec3f(0.0);
    let np = i32(frame.pointInfo.x);
    for (var i = 0; i < ${16}; i++) {
      if (i >= np) { break; }
      let pl = frame.points[i];
      let toL = pl.posRange.xyz - pos;
      let d2 = dot(toL, toL);
      let range = pl.posRange.w;
      if (range > 0.0 && d2 > range * range) { continue; }
      // a cloud is a volume: soften the inverse square by the particle's own radius
      let d = max(sqrt(d2), size * 0.6);
      fsum += pl.color.rgb * pointAttenuation(d, range, pl.color.w);
    }
    fsum *= 0.55 * RECIPROCAL_PI;
    o.ambUp = up + fsum;
    o.ambDn = dn + fsum;
  }
  return o;
}

fn fxShadowOnce(p: vec3f) -> f32 {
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
  return textureSampleCompareLevel(shadowMap, shadowSamp, uv, ci, ndc.z + frame.shadowParams.x * 2.0);
}

fn fxCellUV(uv: vec2f, local: vec2f, p: vec2f) -> vec2f {
  // atlas uv of local coordinate p (-1..1) inside the same cell as (uv, local)
  let q = clamp(p, vec2f(-0.97), vec2f(0.97));
  let d = vec2f(q.x - local.x, -(q.y - local.y)) * (0.5 / FX_GRID);
  return uv + d;
}

fn fxHG(mu: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5));
}

@fragment fn fs(in: POut) -> @location(0) vec4f {
  // uniform control flow: gradients first, then branch-free fetches with explicit gradients
  let ddx = dpdx(in.uv.xy);
  let ddy = dpdy(in.uv.xy);
  let tex = textureSampleGrad(fxAtlas, fxAtlas_s, in.uv.xy, ddx, ddy);
  let fl = in.flags;
  let cov = tex.b;
  let aux = tex.a;
  let er = in.misc.y;
  var a = clamp((cov - er) / max(1.0 - er, 0.05), 0.0, 1.0) * in.color.a;

  // soft particles against the opaque scene (depth copy of the main view)
  if (in.misc.w > 0.0) {
    let sceneLin = linearDepth(sceneDepthAt(in.clip.xy));
    let fragLin = linearDepth(in.clip.z);
    a *= smoothstep(0.0, 1.0, (sceneLin - fragLin) / in.misc.w);
  }
  let uw = envUnderwater(in.wp);
  if ((fl & PF_ABOVE) != 0u && uw > 0.5) { a = 0.0; }
  if ((fl & PF_BELOW) != 0u && uw < 0.5) { a = 0.0; }
  if (a < 0.002) { discard; }

  var lit = vec3f(0.0);
  var em = vec3f(0.0);
  var occ = a;

  if ((fl & (PF_LIT | PF_WATER | PF_BUBBLE)) != 0u) {
    var n = vec3f(tex.rg * 2.0 - 1.0, 0.0);
    n.z = sqrt(max(1.0 - dot(n.xy, n.xy), 0.0));
    let sunS = in.sunS;
    let ndl = dot(n, sunS);
    let ny = dot(n, in.upS);
    let amb = mix(in.ambDn, in.ambUp, clamp(ny * 0.5 + 0.5, 0.0, 1.0));
    let sunCol = in.sunCol * envSunVisibility(in.wp);
    // view-space phase: mu = cos(angle between the view ray and the light) → forward scattering toward a low sun
    let V = normalize(in.wp - frame.cameraPos.xyz);
    let mu = dot(V, frame.sunDir.xyz);
    var direct = vec3f(0.0);
    var indirect = vec3f(0.0);
    var spec = vec3f(0.0);
    if ((fl & PF_BUBBLE) != 0u) {
      // air bubble: bright rim (total internal reflection) + sun / sky highlight
      let h = normalize(sunS + vec3f(0.0, 0.0, 1.0));
      let s = pow(max(dot(n, h), 0.0), 60.0);
      direct = sunCol * (0.15 + s * 3.0) * RECIPROCAL_PI;
      indirect = amb * 2.2;
      spec = sunCol * aux * 0.12;
    } else if ((fl & PF_WATER) != 0u) {
      let wrap = 0.6;
      let diff = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
      // translucent sheets glow when the sun is behind them (forward lobe through thin water)
      let trans = fxHG(mu, 0.7) * 4.0 * (1.0 - cov * 0.6) * 0.9;
      let h = normalize(sunS + vec3f(0.0, 0.0, 1.0));
      let s = pow(max(dot(n, h), 0.0), 48.0) * (0.05 + aux * 0.6);
      direct = sunCol * (diff * 0.8 + trans) * RECIPROCAL_PI;
      indirect = amb * 1.1;
      spec = sunCol * s * 0.35;
    } else {
      let th = aux;
      // self-shadowing: march two taps through the puff's own density toward the sun (sprite space)
      let sd = sunS.xy;
      let c1 = textureSampleGrad(fxAtlas, fxAtlas_s, fxCellUV(in.uv.xy, in.uv.zw, in.uv.zw + sd * 0.16), ddx, ddy).b;
      let c2 = textureSampleGrad(fxAtlas, fxAtlas_s, fxCellUV(in.uv.xy, in.uv.zw, in.uv.zw + sd * 0.42), ddx, ddy).b;
      let tau = (c1 * 0.55 + c2 * 0.45) * th * 2.6 * (0.35 + 0.65 * length(sd));
      let selfShadow = exp(-tau) * exp(-th * 1.6 * clamp(0.6 - ndl, 0.0, 1.6));
      let wrap = 0.55;
      let diff = clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0);
      // forward scattering through thin edges when the sun is behind the smoke (silver lining)
      let fwd = fxHG(mu, 0.6) * 4.0 * (1.0 - th) * 1.4;
      let ao = 1.0 - 0.42 * th;
      direct = sunCol * (diff * selfShadow + fwd * (0.4 + 0.6 * selfShadow)) * RECIPROCAL_PI;
      indirect = amb * ao;
    }
#ifdef UNDER
    var terms: LightingTerms;
    terms.directDiffuse = direct;
    terms.directSpecular = spec;
    terms.indirectDiffuse = indirect;
    terms.indirectSpecular = vec3f(0.0);
    envModulateLighting(in.wp, vec3f(0.0, 1.0, 0.0), &terms);
    lit = in.color.rgb * (terms.directDiffuse + terms.indirectDiffuse) + terms.directSpecular + terms.indirectSpecular;
#else
    lit = in.color.rgb * (direct + indirect) + spec;
#endif
  }
  if ((fl & PF_FIRE) != 0u) {
    let T = in.misc.x * (0.42 + 0.78 * aux);
    em = fxBlackbody(T, material.fireGain) * (0.35 + 0.65 * cov);
    if ((fl & PF_LIT) == 0u) {
      // flames: pure emission, a little occlusion from soot at the cool fringe
      occ = a * 0.25 * (1.0 - aux);
    }
  } else if ((fl & PF_EMISSIVE) != 0u) {
    em = mix(in.color.rgb, vec3f(1.0), aux * 0.7) * in.misc.x * (cov + aux * 1.5);
    occ = 0.0;
  }

  // envFog is affine in the colour: fog(c) = c·T + S. Premultiplied output = fog(lit)·occ + em·T·a.
#ifdef ADDITIVE
  return vec4f(envFogTransmit(em * a, in.wp), 0.0);
#else
  let fg = envFogParts(in.wp);
  return vec4f((lit * occ + em * a) * fg.T + fg.S * occ, occ);
#endif
}
`;
