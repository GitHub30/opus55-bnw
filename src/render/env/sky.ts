/**
 * Sky dome: a camera-attached full-screen triangle drawn at the far plane (reversed-Z depth 0) after the opaque
 * scene, so only uncovered pixels are shaded. Composites the atmosphere sky-view LUT, the HDR sun disc (limb
 * darkened, reddened by the atmosphere), the moon (phase, maria, glow), stable procedural stars, the volumetric
 * cloud buffer (tent-filtered upsample; or the 2D layer when volumetric clouds are off), and lightning.
 */
import { BufferAttribute, BufferGeometry, LessEqualDepth, Mesh, ShaderMaterial, Vector4, type Texture } from '../../gpu';
import { cloudWGSL, type CloudUniforms } from './clouds';

const SKY_WGSL = /* wgsl */ `
struct VIn { @location(0) position: vec3f }
struct VOut { @builtin(position) clip: vec4f, @location(0) dir: vec3f }

@vertex fn vs(in: VIn) -> VOut {
  var o: VOut;
  let ndc = in.position.xy;
  let vp = frame.invProj * vec4f(ndc, 0.5, 1.0);
  let vd = vp.xyz / vp.w;
  o.dir = (frame.invView * vec4f(vd, 0.0)).xyz;
  o.clip = vec4f(ndc, 0.0, 1.0);
  return o;
}

${cloudWGSL('material')}

fn h13(q: vec3f) -> f32 {
  var p = fract(q * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  var f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  let a = h13(vec3f(i, 1.0));
  let b = h13(vec3f(i + vec2f(1.0, 0.0), 1.0));
  let c = h13(vec3f(i + vec2f(0.0, 1.0), 1.0));
  let d = h13(vec3f(i + vec2f(1.0, 1.0), 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
fn starField(dir: vec3f, px: f32) -> vec3f {
  var col = vec3f(0.0);
  for (var layer = 0; layer < 2; layer++) {
    let density = select(340.0, 170.0, layer == 0);
    let cell = floor(dir * density);
    let h = h13(cell + f32(layer) * 17.0);
    let thr = select(0.86, 0.93, layer == 0);
    if (h > thr) {
      let sp = cell + vec3f(h13(cell + 1.7), h13(cell + 3.1), h13(cell + 5.3)) * 0.8 + 0.1;
      let sd = normalize(sp);
      let ang = length(dir - sd);
      let sigma = max(px * 0.75, 1e-5);
      let m = pow((h - thr) / (1.0 - thr), select(5.0, 3.0, layer == 0));
      let b = exp(-ang * ang / (sigma * sigma)) * m * select(0.6, 1.6, layer == 0);
      let tw = 0.85 + 0.15 * sin(envTime() * (2.0 + h * 7.0) + h * 40.0);
      let tint = mix(vec3f(0.75, 0.83, 1.0), vec3f(1.0, 0.86, 0.68), h13(cell + 9.1));
      col += tint * b * tw;
    }
  }
  return col;
}

@fragment fn fs(in: VOut) -> @location(0) vec4f {
  let dir = normalize(in.dir);
  var col = envSkyColor(dir) * envHorizonTint(dir);
  // angular size of a pixel
  let px = 2.0 / (frame.proj[1][1] * frame.viewport.y);
  var night = vec3f(0.0);
  if (material.skyInfo.x > 0.0 && dir.y > 0.0) {
    night += starField(dir, px) * material.skyInfo.x * smoothstep(0.0, 0.18, dir.y) * 0.08;
  }
  // sun / moon disc
  var disc = vec3f(0.0);
  let sd = env.sunDir.xyz;
  let ang = length(dir - sd);
  let R = material.sunDisc.x;
  if (material.sunDisc.y > 0.5) {
    let r = ang / R;
    let aa = max(px / R, 0.02) * 1.2;
    let inside = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
    if (material.sunDisc.z < 0.5) {
      let mu = sqrt(max(0.0, 1.0 - min(r * r, 1.0)));
      // limb darkening (Neckel & Labs-like, mild wavelength dependence: the rim reddens)
      let limb = vec3f(1.0) - vec3f(0.5, 0.56, 0.62) * (1.0 - mu) - vec3f(0.14, 0.15, 0.17) * (1.0 - mu * mu);
      disc = material.sunDiscColor.rgb * limb * inside;
      disc += material.sunDiscColor.rgb * 0.012 * exp(-max(r - 1.0, 0.0) * 1.6) * (1.0 - inside);
    } else {
      let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(sd.y) < 0.99);
      let tx = normalize(cross(up, sd));
      let ty = cross(sd, tx);
      let q = vec2f(dot(dir - sd, tx), dot(dir - sd, ty)) / R;
      let rr = dot(q, q);
      if (rr < 1.0) {
        let n = vec3f(q, sqrt(1.0 - rr));
        let lightDir = normalize(vec3f(-0.62, 0.22, 0.75));
        let lam = clamp(dot(n, lightDir) * 1.1 + 0.05, 0.0, 1.0);
        let mar = vnoise(q * 2.3 + 4.1) * 0.6 + vnoise(q * 5.1 + 1.3) * 0.3 + vnoise(q * 11.0) * 0.1;
        let albedo = mix(0.62, 1.0, smoothstep(0.38, 0.62, mar));
        let crater = smoothstep(0.75, 0.95, vnoise(q * 17.0 + 7.0)) * 0.15;
        disc = material.sunDiscColor.rgb * lam * (albedo - crater) * inside;
      }
      let glow = exp(-ang / (R * 2.2)) * 0.06 + exp(-ang / (R * 9.0)) * 0.012;
      disc += material.sunDiscColor.rgb * glow;
    }
  }
  // clouds
  var cl: vec4f;
  if (material.skyInfo.y > 0.5) {
    let uv = in.clip.xy * frame.viewport.zw;
    let ts = 0.75 / vec2f(textureDimensions(tClouds));
    cl = 0.25 * (textureSampleLevel(tClouds, tClouds_s, uv + ts, 0.0) + textureSampleLevel(tClouds, tClouds_s, uv - ts, 0.0)
      + textureSampleLevel(tClouds, tClouds_s, uv + vec2f(ts.x, -ts.y), 0.0) + textureSampleLevel(tClouds, tClouds_s, uv + vec2f(-ts.x, ts.y), 0.0));
  } else {
    cl = cloud2D(dir, 0.0);
  }
  col = (col + night + disc) * cl.a + cl.rgb;
  // lightning: whole-sky flicker + glow around the bolt
  let fl = env.hazeTint.w;
  if (fl > 0.0) {
    let g = pow(max(dot(dir, normalize(material.cloudFlash.xyz)), 0.0), 18.0);
    col += fl * vec3f(0.6, 0.66, 0.85) * (0.35 + 2.5 * g * (1.0 - cl.a * 0.6));
  }
  return vec4f(col, 1.0);
}
`;

export class SkyDome {
  readonly mesh: Mesh;
  readonly material: ShaderMaterial;
  readonly sunDisc = { value: new Vector4(0.006, 1, 0, 0) };
  readonly sunDiscColor = { value: new Vector4(50, 45, 40, 0) };
  /** x: stars, y: 1 = volumetric cloud buffer */
  readonly skyInfo = { value: new Vector4(0, 0, 0, 0) };
  readonly clouds: { value: Texture | null; type: 'texture_2d' } = { value: null, type: 'texture_2d' };

  constructor(cloud: CloudUniforms, weather: Texture) {
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.material = new ShaderMaterial({
      name: 'env.sky',
      code: SKY_WGSL,
      uniforms: {
        ...cloud,
        sunDisc: this.sunDisc,
        sunDiscColor: this.sunDiscColor,
        skyInfo: this.skyInfo,
        tWeather: { value: weather },
        tClouds: this.clouds,
      },
      depthWrite: false,
      depthTest: true,
      depthFunc: LessEqualDepth,
      fog: false,
    });
    this.mesh = new Mesh(geo, this.material);
    this.mesh.name = 'env.sky';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1_000_000;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
