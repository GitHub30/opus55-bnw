# Porting render code from three.js to `src/gpu`

`src/gpu` is STEELWAKE's own WebGPU engine. Its math, geometry and scene-graph layers keep the **API of the
subset of three.js the game used** (same class names, method names, argument order, chaining and conventions:
right-handed, +Y up, column-major matrices, radians, Euler XYZ, quaternion order, `Color` in linear working
space with `setHex`/`setStyle`/`getHex` doing sRGB conversion). So most CPU code ports by changing the import.
Shaders, materials with custom GLSL, render targets and post passes are rewritten in WGSL.

There is **no WebGL fallback**: `webgpuSupported()` is checked before the game boots and unsupported
browsers get a localized message.

## 1. Imports

```ts
// before
import * as THREE from 'three';
// after — named imports from the barrel (relative path to src/gpu)
import { Vector3, Mesh, Group, StandardMaterial, InstancedMesh, BufferGeometry } from '../../gpu';
```

| three.js | src/gpu |
|---|---|
| `MeshStandardMaterial` | `StandardMaterial` (same parameters) |
| `MeshPhysicalMaterial` | `PhysicalMaterial` (clearcoat, sheen, specularIntensity/Color; no transmission/iridescence) |
| `MeshBasicMaterial` | `BasicMaterial` |
| `MeshLambertMaterial` / `MeshPhongMaterial` | `StandardMaterial` with `metalness: 0`, `roughness: 0.9…1` |
| `ShaderMaterial` / `RawShaderMaterial` (GLSL) | `ShaderMaterial` with WGSL `code` (section 4) |
| `material.onBeforeCompile` | `extension: ShaderExtension` on Standard/Physical/Basic (section 3) |
| `SpriteMaterial` + `Sprite`, `PointsMaterial` + `Points` | instanced camera-facing quads with a `ShaderMaterial` (section 4.3) |
| `BatchedMesh` | one `InstancedMesh` per (geometry, material) pair, or merged geometry + `InstancedMesh` |
| `WebGLRenderTarget` | `RenderTarget(w, h, { formats, depth, samples, mipmaps })` |
| `WebGL3DRenderTarget` / `WebGLArrayRenderTarget` | `RenderTarget(w, h, { dimension: '3d' \| '2d-array', depthOrLayers })` |
| `DepthTexture` on a target | `RenderTarget(…, { depthTexture: true })` → `target.depthTexture` |
| `renderer.setRenderTarget(t); renderer.render(quadScene, orthoCam)` | `new FullscreenPass(device, resources, {...}).render(t, { encoder })` |
| GPGPU ping-pong with fragment shaders | `ComputeKernel` (storage textures / buffers) or `FullscreenPass` |
| `renderer.readRenderTargetPixels` | `await renderer.readPixels(target, x, y, w, h)` (async, RGBA8) |
| `PMREMGenerator`, `scene.environment` | not needed: the renderer captures IBL from the environment's `envSkyRadiance` |
| `scene.fog`, `Fog`, `FogExp2` | the environment's `envFog` (applied by every material with `fog: true`) |
| `EffectComposer`, `UnrealBloomPass`, `SMAAPass`, `OutputPass` | `PostFX` (bloom, tone mapping, grade, FXAA) — owned by `Engine` |
| `renderer.compile`/`compileAsync` | `await renderer.compile(scene, camera, target)` |
| `WebGLRenderer.info` | `renderer.info` (`calls`, `triangles`, `instances`, `pipelines`) |
| `THREE.MathUtils`, `DataUtils`, `ShapeUtils`, `Earcut` | same names |

Enum constants (`DoubleSide`, `AdditiveBlending`, `RepeatWrapping`, `LinearFilter`, `FloatType`, `RGBAFormat`,
`SRGBColorSpace`, `DynamicDrawUsage`, …) keep three's names and values (`src/gpu/constants.ts`).

## 2. Renderer, frame and engine

`Engine` (src/gpu/Engine.ts) owns the device, the `Renderer`, the HDR target (rgba16float + depth32float,
4× MSAA when `quality.msaa > 0`), adaptive resolution and `PostFX`. One frame:

1. `onFrame` callbacks (simulation, `env.update`, `fx.update`, …),
2. `renderer.beginFrame()` — one command encoder for the whole frame (`renderer.encoder`),
3. `scene.updateMatrixWorld()`, `renderer.prepareShadows(scene, camera)` (cascaded sun shadows),
4. `onBeforeRender(renderer, scene, camera)` hooks — **offscreen passes go here** (ocean FFT, foam, clouds,
   reflections): record them into `renderer.encoder`,
5. main view `renderer.render(scene, camera, { target: hdr, opaqueCopy: true, ao: true })` — opaque, then a
   copy of color + depth for refraction/soft particles, screen-space AO (half resolution, from that depth;
   lit shaders read it next frame, reprojected, and apply it to indirect light only), then transparent
   (sorted back to front),
6. post (bloom, tone map, grade, FXAA) to the canvas, `renderer.endFrame()` (uploads, one submit).

Everything a module renders offscreen is recorded into the same encoder; never call `device.queue.submit`
yourself. Uniform buffers written with `device.queue.writeBuffer` before `endFrame` are visible to the
whole frame — if one buffer must hold **different values for several passes in the same frame**, use one
buffer per pass (e.g. a small pool reset each frame).

`renderer.render(scene, camera, opts)` options: `target`, `clearColor`/`clearAlpha`/`clear`, `clipPlane`
(planar reflections), `filter(o)` (skip objects, e.g. the ocean in its own reflection), `layers`,
`transparent`, `shadows`, `opaqueCopy`.

`renderer.ao` (`enabled`, `radius` world units, `intensity`, `strength` 0..1, `bias`, `maxPixels`, `debug`)
tunes ambient occlusion; the engine turns it on for 'high'/'ultra' (`quality.ao` overrides). Only the main
view should pass `ao: true` — offscreen views (reflections, thumbnails) leave it off.

### Depth and clip space

WebGPU clip space with **reversed Z**: near → depth 1, far → 0, `depth32float`, cleared to 0, compare
`greater-equal`. `material.depthFunc` stays semantic (`LessEqualDepth` still means "closer passes") and is
mapped for you. Linear view depth from a depth sample: `linearDepth(d)` (WGSL helper). Orthographic cameras
use `orthoReversed()` internally — just use `OrthographicCamera`.

### Texture orientation

* Mesh UVs keep three's convention (`v = 0` at the bottom of an image; images are uploaded with `flipY`).
* `DataTexture`: row 0 is sampled at `v = 0` (unchanged from three).
* Render targets and fullscreen passes: `uv (0,0)` is the **top-left** pixel = row 0. A texel a
  `FullscreenPass` writes at `uv` is read back at the same `uv`, so data maps (foam, heightfields, noise)
  round-trip without flips. To sample the screen at a fragment use `screenUV(fragCoord)`; from NDC use
  `ndcToUV(ndc)` (`(x·0.5+0.5, 0.5−y·0.5)`).
* The y screen derivative in three's GL orientation is `-dpdy(v)`.

## 3. Built-in materials and `ShaderExtension` (replaces `onBeforeCompile`)

`StandardMaterial` parameters match three (color, map, normalMap + normalScale, roughness(+Map .g),
metalness(+Map .b), aoMap (.r) + aoMapIntensity, emissive(+Map, Intensity), envMapIntensity, flatShading,
vertexColors, alphaTest, transparent, opacity, side, shadowSide, blending, depthWrite/Test, polygonOffset,
fog). Lighting: GGX + multi-scatter like three, cascaded shadows with soft PCF, IBL (prefiltered sky + SH9),
up to 16 point lights, hemisphere/ambient lights.

To customize, pass `extension` (do this at construction, or set it and `material.needsUpdate = true`):

```ts
const m = new StandardMaterial({
  color: 0x8a8f96, roughness: 0.6, metalness: 0.4,
  extension: {
    uniforms: { wear: { value: 0.3 }, grime: { value: grimeTex } },     // material.wear, grime + grime_s
    attributes: { seed: 'f32' },                                         // geometry attribute → in.seed
    varyings: { seed: '@interpolate(flat) f32', localPos: 'vec3f' },     // out.seed / in.seed
    functions: /* wgsl */ `fn wearMask(p: vec3f) -> f32 { return fract(sin(dot(p, vec3f(12.9, 78.2, 37.7))) * 43758.5); }`,
    vertex: /* wgsl */ `out.seed = in.seed; out.localPos = p;`,           // local space: var p, var n
    vertexWorld: /* wgsl */ `wp.y += 0.0;`,                               // world space: var wp, var wn
    fragment: /* wgsl */ `
      let g = textureSample(grime, grime_s, in.uv * 4.0).r;
      s.albedo *= mix(1.0, g, material.wear);
      s.roughness = saturate(s.roughness + 0.2 * g);`,                    // var s: Surface
    output: /* wgsl */ `color += vec3f(0.0);`,                            // var color (linear HDR), var alpha
    defines: { USE_WEAR: 1 },
  },
});
```

`Surface` fields: `albedo, alpha, roughness, metalness, ao, normal, geomNormal, emissive, specularIntensity,
specularColor, clearcoat, clearcoatRoughness, sheenColor, sheenRoughness, envIntensity, lightScale`.
In the fragment hook `in` is the varyings (`in.worldPos`, `in.uv`, `in.uv1`, `in.color`, `in.instColor`, …)
and `front` tells the face. Extension uniforms with the same names and types across materials keep
programs shared; the program key includes the extension's code, so do not build per-instance code strings.

Instance colors (`InstancedMesh.setColorAt`) multiply the albedo (`in.instColor`).

## 4. `ShaderMaterial` (WGSL)

The renderer prepends: `const` defines, `Frame`/`Instance` structs and group-0/2 bindings, the environment
chunk, helpers, the lighting library when `lit: true`, and the material's group-1 struct + textures:

```wgsl
struct MaterialUniforms { /* members in declaration order */ }
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(1) @binding(1) var <tex>: texture_2d<f32>;  @group(1) @binding(2) var <tex>_s: sampler; …
```

Uniform types are inferred from the JS value (`number` → f32, `Vector2/3/4`, `Color` → vec3f, `Matrix3/4`,
`Texture`, arrays of `Vector4`/`Matrix4`); give `{ value, type: 'vec4f' }` to force one. Keep uniform
objects stable and mutate `.value` — they are re-read every draw.

```ts
const mat = new ShaderMaterial({
  uniforms: { tint: { value: new Color(1, 0.5, 0.2) }, strength: { value: 1 } },
  attributes: ['position', 'uv', { name: 'seed', optional: true }],   // @location(0), (1), (2)
  transparent: true, depthWrite: false, blending: AdditiveBlending,
  code: /* wgsl */ `
struct VIn { @builtin(instance_index) inst: u32, @location(0) position: vec3f, @location(1) uv: vec2f, @location(2) seed: f32 }
struct VOut { @builtin(position) clip: vec4f, @location(0) uv: vec2f, @location(1) wp: vec3f }
@vertex fn vs(in: VIn) -> VOut {
  var o: VOut;
  let wp = (instances[in.inst].model * vec4f(in.position, 1.0)).xyz;
  o.clip = frame.viewProj * vec4f(wp, 1.0);
  o.uv = in.uv; o.wp = wp;
  return o;
}
@fragment fn fs(in: VOut) -> @location(0) vec4f {
  if (clipDiscard(in.wp)) { discard; }
  var c = material.tint * material.strength;
  c = envFog(c, in.wp);
  return vec4f(c, 1.0);
}`,
});
```

* Output linear HDR color; tone mapping happens in post. Blending follows three (`NormalBlending` blends only
  when `transparent`; `premultipliedAlpha: true` expects premultiplied output).
* Instancing: for any `Mesh`, `instances[instance_index]` holds the world matrix (`.model`) and color
  (`.color`); for `InstancedMesh` one entry per instance (world × instanceMatrix). Use `instanceModel(i)`.
  For `InstancedBufferGeometry` drawn by a plain `Mesh`, use `instances[0]` and your instanced attributes.
* To cast shadows: `shadow: { vertexEntry: 'vsShadow', fragmentEntry?: 'fsShadow' }` (fragment entry
  returns nothing; omit it for depth-only). `SHADOW_PASS` is defined in that variant.
* `lit: true` makes `Surface`, `defaultSurface()`, `shadeSurface(s, worldPos, fragCoord)`, `sunShadow`,
  `envRadiance` available — a custom vertex stage with full standard lighting.
* Soft particles / refraction (transparent materials, main view): `sceneDepthAt(fragCoord)` /
  `linearDepth(d)` and `textureSampleLevel(sceneColor, linearClamp, screenUV(fragCoord), 0)`.

### 4.1 `Frame` uniforms (`frame.`)

`view, proj, viewProj, invView, invProj, invViewProj, prevViewProj` (mat4), `cameraPos` (xyz, w = time s),
`cameraDir` (xyz, w = near), `viewport` (w, h, 1/w, 1/h), `params` (far, exposure, dt, frame),
`sunDir` (to the sun, w = shadows on), `sunColor` (radiance rgb, w = sun on), `ambientSky` (w = IBL
intensity), `ambientGround` (w = 1 when orthographic), `clipPlane`, cascades, point lights.

### 4.2 Fullscreen and compute passes

```ts
const pass = new FullscreenPass(renderer.device, renderer.resources, {
  name: 'foam-decay',
  uniforms: { prev: { value: rtA.texture }, dt: { value: 0 } },     // u.dt, prev + prev_s
  fragment: /* wgsl */ `
@fragment fn fs(in: FSIn) -> @location(0) vec4f {
  return textureSampleLevel(prev, prev_s, in.uv, 0.0) * exp(-u.dt * 0.4);
}`,
});
pass.uniforms.dt.value = dt;
pass.render(rtB, { encoder: renderer.encoder });  // mip / layer / clear / viewport options
```

`ComputeKernel(device, code, entry)` uses an `'auto'` layout: `kernel.bindGroup([...entries])`,
`kernel.dispatch(encoder, bindGroup, [x, y, z])`. Use it for FFT ocean, noise volumes, particle simulation.

### 4.3 Sprites, particles, points

Draw camera-facing quads with an `InstancedMesh` (or `InstancedBufferGeometry` + `Mesh`) of a unit quad and
a `ShaderMaterial` that expands corners in view space (`frame.view`/`frame.invView` give the camera basis).
Per-particle data goes in instanced attributes (`InstancedBufferAttribute`, `setUsage(DynamicDrawUsage)`,
update `.addUpdateRange` + `needsUpdate`) or in a storage buffer updated by a `ComputeKernel`.

## 5. Environment interface (replaces `patchMaterial`, `fogShader`, `envMap`, `scene.fog`)

The environment module provides one WGSL chunk that is compiled into **every** shader:

```wgsl
fn envSkyRadiance(dir: vec3f) -> vec3f                                   // IBL capture + sky
fn envSunVisibility(worldPos: vec3f) -> vec3f                            // cloud shadows on direct sun
fn envModulateLighting(worldPos: vec3f, N: vec3f, t: ptr<function, LightingTerms>)
                                                                          // underwater extinction, caustics…
fn envFog(color: vec3f, worldPos: vec3f) -> vec3f                        // aerial perspective / underwater fog
fn envUnderwater(worldPos: vec3f) -> f32                                 // 1 below the local water surface
```

`LightingTerms` = `directDiffuse, directSpecular, indirectDiffuse, indirectSpecular`. The chunk reads its
uniforms as `env.<name>` and its textures by name, with samplers `linearClamp` / `linearRepeat`. Install it
once with `renderer.setEnvironment({ functions, uniforms, textures })`; afterwards update uniform `.value`s
every frame, and call `renderer.updateEnvironmentLighting()` when the sky changes (preset, time of day) to
re-capture IBL. Every lit material gets underwater attenuation and caustics automatically; custom
`ShaderMaterial`s just call `envFog`/`envUnderwater`.

## 6. Performance rules

* No allocations per frame in hot paths (reuse vectors/matrices; module-level scratch objects).
* Prefer few draw calls: `InstancedMesh` for repeated parts, merged static geometry, shared materials.
  Every `Object3D` writes its matrices once per frame into a shared instance buffer; draws are sorted by
  pipeline and material.
* Geometry: keep attribute sets uniform per material (position, normal, uv), use `Uint16`/`Uint32` indices,
  `Float32` positions. Dynamic attributes: `setUsage(DynamicDrawUsage)` and `addUpdateRange`.
* Textures: generate procedurally once (prefer compute/fullscreen passes on the GPU over CPU canvases), with
  mipmaps and anisotropy for surfaces seen at grazing angles.
* Pipelines compile on first use; call `await renderer.compile(scene, camera, target)` behind the loading
  screen so the first frames do not stutter.
