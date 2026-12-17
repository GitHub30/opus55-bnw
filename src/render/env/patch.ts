/**
 * Injects the environment optics into built-in materials (MeshStandard / Physical / Lambert / Phong /
 * Basic) via onBeforeCompile:
 *  - lit materials: submerged surfaces get depth-attenuated sun light (with caustics) and the sky IBL
 *    replaced by a blue-green underwater ambient (smooth across the waterline);
 *  - all materials: final colour goes through envFog (Beer–Lambert absorption + analytic in-scatter
 *    along the view path inside the cutaway water body, then height haze along the air path).
 * World position is computed with the batching / instancing matrices, so Mesh, InstancedMesh and
 * BatchedMesh all work. Shadow/depth programs are untouched. Uniforms are the shared objects, and the
 * program cache key is constant (prefix of any previous key + a fixed tag), so patching never causes
 * per-material program duplication or runtime recompiles.
 */
import type * as THREE from 'three';
import { Material } from 'three';
import { ENV_COMMON_GLSL, type SharedUniforms } from './shared';
import { TERRAIN_FRAG_GLSL, TERRAIN_PARS_GLSL } from './terrain';

const KEY = 'steelwake-env-1';

const VERT_PARS = /* glsl */ `
varying vec3 vEnvWorldPos;
`;
const VERT_MAIN = /* glsl */ `
{
  vec4 envWp = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    envWp = batchingMatrix * envWp;
  #endif
  #ifdef USE_INSTANCING
    envWp = instanceMatrix * envWp;
  #endif
  vEnvWorldPos = (modelMatrix * envWp).xyz;
}
`;
const FRAG_PARS = /* glsl */ `
varying vec3 vEnvWorldPos;
${ENV_COMMON_GLSL}
`;
const FRAG_LIGHTS = /* glsl */ `
{
  float envEta = envWaterHeight(vEnvWorldPos.xz);
  float envDepth = envEta - vEnvWorldPos.y;
  if (envDepth > -0.05 && vEnvWorldPos.z < uEnvZFront && uEnvReflPass < 0.5) {
    float envW = smoothstep(-0.05, 0.5, envDepth);
    float envD = max(envDepth, 0.0);
    vec3 envKd = exp(-uEnvWaterKd * envD);
    vec3 envNw = inverseTransformDirection(normal, viewMatrix);
    float envC = envCaustics(vEnvWorldPos, envNw, envD);
    reflectedLight.directDiffuse *= mix(vec3(1.0), envKd * envC, envW);
    reflectedLight.directSpecular *= mix(vec3(1.0), envKd * 0.35, envW);
    reflectedLight.indirectDiffuse *= mix(vec3(1.0), envKd * uEnvWaterAmbient, envW);
    reflectedLight.indirectSpecular *= mix(vec3(1.0), envKd * uEnvWaterAmbient * 0.3, envW);
  }
}
`;
const FRAG_FOG = /* glsl */ `
gl_FragColor.rgb = envFog(gl_FragColor.rgb, vEnvWorldPos);
`;

/** Materials that get the procedural distant-terrain detail (opt-in flag, or the scenery landmass material). */
function isTerrain(m: THREE.Material): boolean {
  const ud = m.userData as { envTerrain?: boolean };
  if (ud.envTerrain !== undefined) return ud.envTerrain;
  return m.name === 'scenery.land' && (m as THREE.MeshStandardMaterial).isMeshStandardMaterial === true;
}

/**
 * @param onTerrainDraw called (from the material's onBeforeRender) with every object drawn with a terrain
 *        material, so the environment can refine its geometry / bake its skyline outside the render.
 */
export function createPatcher(shared: SharedUniforms, onTerrainDraw?: (object: THREE.Object3D) => void) {
  const uniforms = shared as unknown as Record<string, THREE.IUniform>;
  function patch<T extends THREE.Material>(m: T): T {
    const ud = m.userData as { envPatched?: boolean };
    if (ud.envPatched) return m;
    ud.envPatched = true;
    const terrain = isTerrain(m);
    const prevCompile = m.onBeforeCompile;
    const prevKey = m.customProgramCacheKey;
    m.onBeforeCompile = function (shader, renderer) {
      prevCompile.call(this, shader, renderer);
      for (const k in uniforms) shader.uniforms[k] = uniforms[k];
      let vs = shader.vertexShader;
      let fs = shader.fragmentShader;
      vs = vs.replace('#include <common>', '#include <common>\n' + VERT_PARS);
      if (vs.includes('#include <fog_vertex>')) vs = vs.replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
      else vs = vs.replace(/}\s*$/, VERT_MAIN + '\n}');
      fs = fs.replace('#include <common>', '#include <common>\n' + FRAG_PARS + (terrain ? TERRAIN_PARS_GLSL : ''));
      if (terrain && fs.includes('#include <normal_fragment_maps>')) {
        fs = fs.replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + TERRAIN_FRAG_GLSL);
      }
      if (fs.includes('#include <lights_fragment_end>')) {
        fs = fs.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + FRAG_LIGHTS);
      }
      if (fs.includes('#include <tonemapping_fragment>')) fs = fs.replace('#include <tonemapping_fragment>', FRAG_FOG + '\n#include <tonemapping_fragment>');
      else fs = fs.replace(/}\s*$/, FRAG_FOG + '\n}');
      shader.vertexShader = vs;
      shader.fragmentShader = fs;
    };
    // three's default key is onBeforeCompile.toString(): keep what the material would have keyed on
    // before patching (a custom key, or the source of a previous onBeforeCompile hook), plus a fixed tag
    const defaultKey = prevKey === Material.prototype.customProgramCacheKey;
    const prevSrc = prevCompile === Material.prototype.onBeforeCompile ? '' : prevCompile.toString();
    m.customProgramCacheKey = function (this: THREE.Material) {
      return (defaultKey ? prevSrc : prevKey.call(this)) + '|' + KEY + (terrain ? '|terrain' : '');
    };
    if (terrain && onTerrainDraw) {
      const prevDraw = m.onBeforeRender;
      m.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
        prevDraw.call(this, renderer, scene, camera, geometry, object, group);
        onTerrainDraw(object);
      };
    }
    m.needsUpdate = true;
    return m;
  }
  return patch;
}

/** GLSL for custom ShaderMaterials (fogShader.glsl). */
export const FOG_SHADER_GLSL = ENV_COMMON_GLSL;
