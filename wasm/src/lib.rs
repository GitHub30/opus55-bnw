//! STEELWAKE procedural generation for WebAssembly (`wasm32-unknown-unknown`, `#![no_std]`, no crates).
//!
//! Currently: the "Azure Headland" terrain of src/render/fortress/headland.ts (2D base fields, 3D SDF,
//! fine + coarse surface nets, normals, per-vertex AO / strata colour / grass weight), ported operation by
//! operation so the mesh matches the TypeScript generator. The JS side is src/wasm/index.ts.
//!
//! C ABI (all exports):
//!   memory                                   linear memory (re-create JS views after any call: it can grow)
//!   alloc(bytes) -> ptr, free(ptr, bytes)    8-byte aligned scratch for parameter blocks
//!   headland_build(params, n) -> desc        see headland.rs for both layouts
//!   headland_height_at(x, z) -> f64          queries on the last built field
//!   headland_sdf(x, y, z) -> f64
//!   headland_generation() -> u32
//! Imports: env.now() -> f64 (performance.now, phase timings only).
//!
//! Build: `npm run wasm` (cargo inside wasm/, so wasm/.cargo/config.toml enables simd128).

#![no_std]
// The port mirrors the TypeScript operation by operation (same comparisons, same NaN behaviour, the
// literal constants of fdlibm), so some idiomatic rewrites clippy suggests would change semantics.
#![allow(
    clippy::manual_range_contains,
    clippy::manual_clamp,
    clippy::excessive_precision,
    clippy::needless_range_loop,
    clippy::approx_constant,
    clippy::eq_op
)]

#[cfg(not(target_feature = "simd128"))]
compile_error!("build with wasm SIMD: run cargo inside wasm/ (wasm/.cargo/config.toml) or use `npm run wasm`");

extern crate alloc;

mod field;
mod fields;
mod headland;
mod heap;
mod math;
mod nets;
mod noise;

#[global_allocator]
static ALLOCATOR: heap::Bump = heap::Bump;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    // Never formats anything (keeps core::fmt out of the binary); JS sees a RuntimeError ("unreachable").
    core::arch::wasm32::unreachable()
}

/// Allocates `bytes` (8-byte aligned) for JS, e.g. a parameter block. Returns 0 when out of memory.
#[export_name = "alloc"]
pub extern "C" fn wasm_alloc(bytes: usize) -> *mut u8 {
    heap::alloc_bytes(bytes, 8)
}

/// Releases a block from `alloc` (only reclaimed if it is the most recent allocation).
#[export_name = "free"]
pub extern "C" fn wasm_free(ptr: *mut u8, bytes: usize) {
    heap::free_bytes(ptr, bytes)
}
