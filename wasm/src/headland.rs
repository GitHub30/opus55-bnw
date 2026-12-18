//! `buildHeadland` (headland.ts) and its C ABI.
//!
//! Protocol (see src/wasm/index.ts):
//!   1. `p = alloc(8 * n)`; write the f64 parameter block (layout below) at `p`.
//!   2. `desc = headland_build(p, n)`: builds the field and the mesh. The parameter block is consumed (the
//!      heap is reset at the start of every build, which also frees the previous build) — do not free it.
//!      Returns a pointer to `DESC_LEN` f64 (layout below), or 0 for a malformed parameter block.
//!   3. Copy the output arrays out of linear memory (they stay valid until the next build / alloc).
//!   4. `headland_height_at(x, z)` / `headland_sdf(x, y, z)` query the field of the last build.
//!
//! Parameter block (f64): [version = 1, lod, seed, nFlats, nCuts,
//!   nFlats × (x, z, y, r, blend, boxed 0|1, hx, hz),
//!   nCuts × (min x, min y, min z, max x, max y, max z, r)]
//!
//! Descriptor (f64): [status (1 = ok), vertexCount, indexCount, positionPtr, normalPtr, colorPtr, rockPtr,
//!   indexPtr, msPrep, msFine, msCoarse, msAttrs, fineVertexCount, fineIndexCount, heapBytes, generation]

use crate::field::{Cut, HeadlandField, Skip};
use crate::fields::{Fields2D, Flat};
use crate::heap;
use crate::math::*;
use crate::nets::{compute_normals, surface_nets, Region, Scratch, SkipCell};
use crate::noise::Noise3;
use alloc::boxed::Box;
use alloc::vec::Vec;
use core::ptr;

#[link(wasm_import_module = "env")]
extern "C" {
    /// `performance.now()` (phase timings only).
    fn now() -> f64;
}

const PARAMS_VERSION: f64 = 1.0;
const FLAT_STRIDE: usize = 8;
const CUT_STRIDE: usize = 7;
pub const DESC_LEN: usize = 16;

struct State {
    field: HeadlandField,
}

/// Field of the last build (lives in the heap; discarded — never dropped — when the next build resets it).
static mut STATE: *mut State = ptr::null_mut();
static mut DESC: [f64; DESC_LEN] = [0.0; DESC_LEN];
static mut GENERATION: u32 = 0;

struct Params {
    lod: u32,
    seed: u32,
    flats: Vec<Flat>,
    cuts: Vec<Cut>,
}

fn parse(p: &[f64]) -> Option<Params> {
    if p.len() < 5 || p[0] != PARAMS_VERSION {
        return None;
    }
    let lod = p[1];
    if !(lod == 0.0 || lod == 1.0 || lod == 2.0) {
        return None;
    }
    let nf = p[3];
    let nc = p[4];
    if !(nf >= 0.0 && nc >= 0.0 && nf <= 65536.0 && nc <= 65536.0) {
        return None;
    }
    let (nf, nc) = (nf as usize, nc as usize);
    if p.len() != 5 + nf * FLAT_STRIDE + nc * CUT_STRIDE {
        return None;
    }
    let mut flats = Vec::with_capacity(nf);
    for i in 0..nf {
        let q = &p[5 + i * FLAT_STRIDE..5 + (i + 1) * FLAT_STRIDE];
        flats.push(Flat { x: q[0], z: q[1], y: q[2], r: q[3], blend: q[4], boxed: q[5] != 0.0, hx: q[6], hz: q[7] });
    }
    let base = 5 + nf * FLAT_STRIDE;
    let mut cuts = Vec::with_capacity(nc);
    for i in 0..nc {
        let q = &p[base + i * CUT_STRIDE..base + (i + 1) * CUT_STRIDE];
        cuts.push(Cut::new([q[0], q[1], q[2]], [q[3], q[4], q[5]], q[6]));
    }
    Some(Params { lod: lod as u32, seed: to_u32(p[2]), flats, cuts })
}

fn region_dim(span: f64, s: f64) -> usize {
    ceil(span / s) as usize + 1
}

/// Builds the headland; see the module docs for the parameter / descriptor layouts.
#[no_mangle]
pub unsafe extern "C" fn headland_build(params: *const f64, len: usize) -> *const f64 {
    let t0 = now();
    // Drop the previous build wholesale: forget its state (its memory is about to be reused) and move the
    // parameter block to the bottom of the heap so it survives the reset.
    STATE = ptr::null_mut();
    GENERATION = GENERATION.wrapping_add(1);
    DESC = [0.0; DESC_LEN];
    DESC[15] = GENERATION as f64;
    let base = (heap::heap_base() + 7) & !7;
    let bytes = len * 8;
    heap::reset_to(base);
    let dst = heap::alloc_bytes(bytes, 8) as *mut f64;
    if dst.is_null() {
        return ptr::null();
    }
    ptr::copy(params, dst, len); // memmove: the block may overlap its new place
    let p = match parse(core::slice::from_raw_parts(dst, len)) {
        Some(p) => p,
        None => return ptr::null(),
    };

    let lod = p.lod;
    let noise = Noise3::new(p.seed);
    let f2 = Fields2D::new(if lod == 2 { 2.2 } else { 1.5 }, &noise, &p.flats);
    let mut field = HeadlandField::new(f2, noise, p.cuts);

    let fine_s = if lod == 0 { 0.55 } else if lod == 1 { 0.92 } else { 1.6 };
    let coarse_s = if lod == 0 { 1.4 } else if lod == 1 { 2.2 } else { 3.4 };
    // fine box: the faces the game camera can see
    const FX0: f64 = -436.0;
    const FX1: f64 = -292.0;
    const FY0: f64 = -18.0;
    const FY1: f64 = 50.0;
    const FZ0: f64 = -32.0;
    const FZ1: f64 = 11.8;
    let fine = Region {
        x0: FX0,
        y0: FY0,
        z0: FZ0,
        nx: region_dim(FX1 - FX0, fine_s),
        ny: region_dim(FY1 - FY0, fine_s),
        nz: region_dim(FZ1 - FZ0, fine_s),
        s: fine_s,
        skip_cell: None,
    };
    // coarse box: everything else (skipping the fine region minus a small overlap)
    let ov = coarse_s * 0.75;
    const CX0: f64 = -660.0;
    const CZ0: f64 = -150.0;
    let coarse = Region {
        x0: CX0,
        y0: -22.0,
        z0: CZ0,
        nx: region_dim(FX1 - CX0, coarse_s),
        ny: region_dim(66.0 + 22.0, coarse_s),
        nz: region_dim(FZ1 - CZ0, coarse_s),
        s: coarse_s,
        skip_cell: Some(SkipCell { x0: FX0 + ov, x1: FX1, y0: FY0 + ov, y1: FY1 - ov, z0: FZ0 + ov }),
    };

    // Plane buffers first, then the two growing outputs (the index buffer, the larger one, on top so it
    // can grow in place). Capacity guesses: ~2.5 vertices per (x, z) column of each region.
    let mut sc = Scratch::new(&[&fine, &coarse]);
    let est_v = (fine.nx * fine.nz + coarse.nx * coarse.nz) * 5 / 2;
    let mut pos: Vec<f32> = Vec::with_capacity(est_v * 3);
    let mut idx: Vec<u32> = Vec::with_capacity(est_v * 6);

    let t_a = now();
    surface_nets(&mut field, &fine, &mut sc, &mut pos, &mut idx);
    let fine_v = pos.len() / 3;
    let fine_i = idx.len();
    let t_b = now();
    // corners deeper than one coarse cell inside the skipped box only feed skipped cells
    field.skip = Some(Skip {
        x0: FX0 + ov + coarse_s * 1.5,
        x1: FX1 + 10.0,
        y0: FY0 + ov + coarse_s * 1.5,
        y1: FY1 - ov - coarse_s * 1.5,
        z0: FZ0 + ov + coarse_s * 1.5,
    });
    surface_nets(&mut field, &coarse, &mut sc, &mut pos, &mut idx);
    field.skip = None;
    let t_c = now();

    let v_count = pos.len() / 3;
    let nor = compute_normals(&pos, &idx, v_count);
    let (col, rock) = shade(&mut field, lod, &pos, &nor);
    let t_d = now();

    DESC[0] = 1.0;
    DESC[1] = v_count as f64;
    DESC[2] = idx.len() as f64;
    DESC[3] = pos.as_ptr() as usize as f64;
    DESC[4] = nor.as_ptr() as usize as f64;
    DESC[5] = col.as_ptr() as usize as f64;
    DESC[6] = rock.as_ptr() as usize as f64;
    DESC[7] = idx.as_ptr() as usize as f64;
    DESC[8] = t_a - t0;
    DESC[9] = t_b - t_a;
    DESC[10] = t_c - t_b;
    DESC[11] = t_d - t_c;
    DESC[12] = fine_v as f64;
    DESC[13] = fine_i as f64;
    DESC[14] = heap::used() as f64;
    // the outputs stay in the heap until the next build resets it
    core::mem::forget(pos);
    core::mem::forget(idx);
    core::mem::forget(nor);
    core::mem::forget(col);
    core::mem::forget(rock);
    core::mem::forget(sc);
    STATE = Box::into_raw(Box::new(State { field }));
    ptr::addr_of!(DESC) as *const f64
}

/// Per-vertex shading data: colour (strata tint, streaks) and aRock (grass weight, baked SDF AO).
fn shade(field: &mut HeadlandField, lod: u32, pos: &[f32], nor: &[f32]) -> (Vec<f32>, Vec<f32>) {
    let v_count = pos.len() / 3;
    let mut col: Vec<f32> = alloc::vec![0.0; v_count * 3];
    let mut rock: Vec<f32> = alloc::vec![0.0; v_count * 2];
    // in chunks: wasm code only tiers up between calls (see nets::emit_layer)
    const CHUNK: usize = 2048;
    let mut v = 0;
    while v < v_count {
        let end = if v + CHUNK < v_count { v + CHUNK } else { v_count };
        shade_range(field, lod, pos, nor, &mut col, &mut rock, v, end);
        v = end;
    }
    (col, rock)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn shade_range(field: &mut HeadlandField, lod: u32, pos: &[f32], nor: &[f32], col: &mut [f32], rock: &mut [f32], v0: usize, v1: usize) {
    let (ao_d, ao_w) = if lod == 0 { ([0.8, 2.2, 5.5], [0.38, 0.34, 0.28]) } else { ([1.0, 2.6, 6.0], [0.36, 0.36, 0.28]) };
    for v in v0..v1 {
        let x = pos[v * 3] as f64;
        let y = pos[v * 3 + 1] as f64;
        let z = pos[v * 3 + 2] as f64;
        let nx = nor[v * 3] as f64;
        let ny = nor[v * 3 + 1] as f64;
        let nz = nor[v * 3 + 2] as f64;
        // ambient occlusion along the normal
        let mut occ = 0.0;
        for s in 0..3 {
            let d = ao_d[s];
            let fv = field.at(x + nx * d, y + ny * d, z + nz * d);
            occ += ao_w[s] * clamp01((d - fv) / d);
        }
        let ao = clamp01(1.0 - occ * 1.35);
        // strata colour bands (same layering as the geometry)
        let w = field.f2.sample(x, z)[4];
        let yl0 = y + x * 0.045 - z * 0.03 + w;
        let yl = yl0 + 1.2 * sin(yl0 * 0.37 + 1.3) + 0.6 * sin(yl0 * 0.83);
        let li = floor(yl / 2.3);
        let mut h = (to_i32(li) as u32).wrapping_mul(668265263) ^ 0x51ed27;
        h = (h ^ (h >> 15)).wrapping_mul(2246822519);
        let r1 = (h ^ (h >> 13)) as f64 / 4294967296.0;
        let noise = &field.n;
        let band = noise.noise(x * 0.03, yl * 0.9, z * 0.03) * 0.5 + 0.5;
        // palette: dark shale / grey siltstone / warm sandstone
        let (mut cr, mut cg, mut cb) = if r1 < 0.42 {
            (0.105, 0.1, 0.092)
        } else if r1 < 0.78 {
            (0.17, 0.158, 0.138)
        } else {
            (0.255, 0.21, 0.155)
        };
        let var_k = 0.82 + band * 0.36;
        cr *= var_k;
        cg *= var_k;
        cb *= var_k;
        // vertical run-off streaks on steep faces (dark) + pale salt / guano streaks high on the cliff
        let steep = 1.0 - abs(ny);
        let st = noise.noise(x * 0.42 + 3.3, y * 0.035, z * 0.42 - 8.1);
        let dark = smoothstep(0.15, 0.55, st) * steep * 0.45;
        let pale = smoothstep(0.42, 0.7, -st) * steep * smoothstep(6.0, 18.0, y) * 0.35;
        cr = cr * (1.0 - dark) + pale * 0.22;
        cg = cg * (1.0 - dark) + pale * 0.21;
        cb = cb * (1.0 - dark) + pale * 0.19;
        // sun-bleached tops, iron staining near the base
        let iron = smoothstep(6.0, 1.5, y) * smoothstep(-1.0, 1.0, y) * 0.35 * steep;
        cr *= 1.0 + iron * 0.5;
        cg *= 1.0 + iron * 0.15;
        // grass weight: gentle slopes above the splash zone, not under overhangs
        let flat = smoothstep(0.5, 0.82, ny);
        let g_n = noise.noise(x * 0.09 + 1.1, y * 0.09, z * 0.09 + 7.3) * 0.5 + 0.5;
        let grass = flat * smoothstep(2.8, 6.5, y) * smoothstep(0.35, 0.7, ao) * (0.55 + g_n * 0.6);
        col[v * 3] = cr as f32;
        col[v * 3 + 1] = cg as f32;
        col[v * 3 + 2] = cb as f32;
        rock[v * 2] = clamp01(grass) as f32;
        rock[v * 2 + 1] = (0.25 + 0.75 * ao) as f32;
        let _ = nz;
    }
}

#[inline]
unsafe fn state() -> Option<&'static mut State> {
    STATE.as_mut()
}

/// Ground height of the smooth base surface (pads / flats exact) of the last build; NaN before any build.
#[no_mangle]
pub unsafe extern "C" fn headland_height_at(x: f64, z: f64) -> f64 {
    match state() {
        Some(s) => s.field.f2.sample(x, z)[0],
        None => f64::NAN,
    }
}

/// Signed distance (approx.) of the last built field, negative inside rock; NaN before any build.
#[no_mangle]
pub unsafe extern "C" fn headland_sdf(x: f64, y: f64, z: f64) -> f64 {
    match state() {
        Some(s) => s.field.at(x, y, z),
        None => f64::NAN,
    }
}

/// Generation counter of the last build (lets JS detect queries against a replaced field).
#[no_mangle]
pub unsafe extern "C" fn headland_generation() -> u32 {
    GENERATION
}

