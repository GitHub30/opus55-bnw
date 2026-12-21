/**
 * STEELWAKE in-house WebGPU engine.
 *
 *   core/       device init, uniform layout/packing, WGSL preprocessor, WebGPU flag constants
 *   math/       vectors, matrices, quaternions, colors, bounds, frustum (reversed-Z WebGPU projections)
 *   geometry/   buffer attributes/geometries, primitive generators, merge utilities
 *   scene/      object graph, meshes (instanced, skinned), cameras, lights, raycaster
 *   textures/   textures (data, canvas, 3D, array), render targets
 *   materials/  Standard/Physical/Basic PBR materials (+ WGSL extension hooks), custom ShaderMaterial
 *   renderer/   scene renderer (instancing, cascaded shadows, IBL, scene color/depth copies)
 *   post/       bloom, tone mapping, grading, FXAA; fullscreen pass & compute helpers
 */
export * from './constants';
export * from './core/flags';
export { EventDispatcher } from './core/EventDispatcher';
export { initGPU, webgpuSupported, probeAdapter, type GPUContext, type GPUCaps, type GPUContextInfo } from './core/device';
export { UniformLayout, UniformBuffer, inferUniformType, type UniformType } from './core/uniforms';
export { preprocess, hashString, type Defines } from './core/preprocess';
export * from './math';
export * from './geometry';
export * from './scene';
export { Texture, DataTexture, Data3DTexture, DataArrayTexture, CanvasTexture, ExternalTexture, Source, type DataImage } from './textures/Texture';
export { RenderTarget, RenderTargetTexture, type RenderTargetOptions } from './textures/RenderTarget';
export { Material } from './materials/Material';
export { StandardMaterial, PhysicalMaterial, BasicMaterial, SurfaceMaterial, type ShaderExtension, type StandardMaterialParameters, type PhysicalMaterialParameters, type BasicMaterialParameters } from './materials/StandardMaterial';
export { ShaderMaterial, cloneUniforms, type ShaderMaterialParameters } from './materials/ShaderMaterial';
export type { UniformValue, UniformValue as IUniform, TextureBindingType, ProgramSource, ProgramVariant } from './materials/program';
export { Renderer, orthoReversed, type EnvironmentShader, type ShadowSettings, type RenderOptions, type RenderInfo } from './renderer/Renderer';
export { Resources } from './renderer/resources';
export { FullscreenPass, ComputeKernel, makeUniformBuffer, FULLSCREEN_VS_WGSL, type FullscreenPassOptions } from './post/fullscreen';
export { PostFX, type PostSettings, type ToneMapping } from './post/postfx';
export { DEFAULT_ENV_WGSL, MAX_POINT_LIGHTS, MAX_CASCADES } from './shaders/frame';
export { createEngine, isDeviceLostError, type Engine, type EngineOptions, type EngineQuality } from './Engine';
