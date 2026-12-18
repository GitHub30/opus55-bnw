//! Port of surfaceNets.ts: slice-wise naive surface nets over the headland field (two corner planes and
//! two vertex-index planes in memory) and area-weighted vertex normals.
//!
//! Vertices and triangles are appended to shared output vectors, so the fine and the coarse region end up
//! merged exactly as `buildHeadland` merges them (coarse indices offset by the fine vertex count).

use crate::field::HeadlandField;
use crate::math::hypot3;
use alloc::vec::Vec;
use core::arch::wasm32::*;

/// Skip cells whose centre satisfies x0 < x < x1 && y0 < y < y1 && z > z0 (overlap with the fine region).
#[derive(Clone, Copy)]
pub struct SkipCell {
    pub x0: f64,
    pub x1: f64,
    pub y0: f64,
    pub y1: f64,
    pub z0: f64,
}

pub struct Region {
    pub x0: f64,
    pub y0: f64,
    pub z0: f64,
    /// Corner counts along each axis.
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    pub s: f64,
    pub skip_cell: Option<SkipCell>,
}

/// Plane buffers, sized for the largest region so both passes share one allocation.
pub struct Scratch {
    prev: Vec<f32>,
    cur: Vec<f32>,
    v_prev: Vec<i32>,
    v_cur: Vec<i32>,
}

impl Scratch {
    pub fn new(regions: &[&Region]) -> Self {
        let mut plane = 0;
        let mut cells = 0;
        for r in regions {
            plane = plane.max(r.nx * r.ny);
            cells = cells.max((r.nx - 1) * (r.ny - 1));
        }
        Scratch {
            prev: alloc::vec![0.0; plane],
            cur: alloc::vec![0.0; plane],
            v_prev: alloc::vec![-1; cells],
            v_cur: alloc::vec![-1; cells],
        }
    }
}

// cube corner offsets (i, j, k) and edges as corner pairs
const CORNERS: [[f64; 3]; 8] = [
    [0.0, 0.0, 0.0],
    [1.0, 0.0, 0.0],
    [0.0, 1.0, 0.0],
    [1.0, 1.0, 0.0],
    [0.0, 0.0, 1.0],
    [1.0, 0.0, 1.0],
    [0.0, 1.0, 1.0],
    [1.0, 1.0, 1.0],
];
const EDGES: [[usize; 2]; 12] = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];

#[inline(always)]
fn push_quad(idx: &mut Vec<u32>, a: i32, b: i32, c: i32, d: i32, flip: bool) {
    if a < 0 || b < 0 || c < 0 || d < 0 {
        return;
    }
    let (a, b, c, d) = (a as u32, b as u32, c as u32, d as u32);
    // counter-clockwise seen from outside (empty space)
    if flip {
        idx.extend_from_slice(&[a, b, c, a, c, d]);
    } else {
        idx.extend_from_slice(&[a, d, c, a, c, b]);
    }
}

fn fill_plane(field: &mut HeadlandField, r: &Region, walls: &[f64], k: usize, out: &mut [f32]) {
    let z = r.z0 + k as f64 * r.s;
    for i in 0..r.nx {
        let x = r.x0 + i as f64 * r.s;
        field.column(x, z);
        field.fill_column(walls, r.y0, r.s, out, i, r.nx);
    }
}

/// All-ones lanes where a[o + q] (q < 4) is negative (solid).
#[inline(always)]
fn neg4(a: &[f32], o: usize) -> v128 {
    let v = &a[o..o + 4]; // bounds-checked here; wasm loads need no alignment
    f32x4_lt(unsafe { v128_load(v.as_ptr() as *const v128) }, f32x4_splat(0.0))
}

/// True if any of the 4 edges (a[o + q], b[p + q]) crosses the surface.
#[inline(always)]
fn any_cross4(a: &[f32], o: usize, b: &[f32], p: usize) -> bool {
    v128_any_true(v128_xor(neg4(a, o), neg4(b, p)))
}

/// True if each of the 4 cells with lowest corner b0 + q (q < 4) is entirely solid or entirely empty.
#[inline(always)]
fn uniform4(prev: &[f32], cur: &[f32], b0: usize, nx: usize) -> bool {
    let r1 = b0 + nx;
    let (a0, a1, a2, a3) = (neg4(prev, b0), neg4(prev, b0 + 1), neg4(prev, r1), neg4(prev, r1 + 1));
    let (c0, c1, c2, c3) = (neg4(cur, b0), neg4(cur, b0 + 1), neg4(cur, r1), neg4(cur, r1 + 1));
    let any = v128_or(v128_or(v128_or(a0, a1), v128_or(a2, a3)), v128_or(v128_or(c0, c1), v128_or(c2, c3)));
    let all = v128_and(v128_and(v128_and(a0, a1), v128_and(a2, a3)), v128_and(v128_and(c0, c1), v128_and(c2, c3)));
    !v128_any_true(v128_xor(any, all))
}

/// Iterates i in `from..to`, skipping runs of 4 where `quiet(i)` says nothing happens there (only asked
/// for i + 4 <= to). Visits the remaining indices in increasing order, like the plain loop.
#[inline(always)]
fn scan(from: usize, to: usize, mut quiet: impl FnMut(usize) -> bool, mut body: impl FnMut(usize)) {
    let mut i = from;
    while i < to {
        if i + 4 <= to {
            if quiet(i) {
                i += 4;
                continue;
            }
            for q in i..i + 4 {
                body(q);
            }
            i += 4;
        } else {
            body(i);
            i += 1;
        }
    }
}

/// Meshes the zero level set of `field` inside `r`, appending to `pos` (xyz f32) and `idx`.
/// Same vertices and triangles in the same order as surfaceNets() in TS; the f32x4 tests only skip runs
/// of cells / edges the scalar loop would skip anyway.
pub fn surface_nets(field: &mut HeadlandField, r: &Region, sc: &mut Scratch, pos: &mut Vec<f32>, idx: &mut Vec<u32>) {
    let plane = r.nx * r.ny;
    let cell_plane = (r.nx - 1) * (r.ny - 1);
    let mut prev = &mut sc.prev[..plane];
    let mut cur = &mut sc.cur[..plane];
    let mut v_prev = &mut sc.v_prev[..cell_plane];
    let mut v_cur = &mut sc.v_cur[..cell_plane];
    v_prev.fill(-1);
    // wall(y) only depends on y: tabulate it for the region's y grid
    let walls: Vec<f64> = (0..r.ny).map(|j| field.wall_at(r.y0 + j as f64 * r.s)).collect();

    fill_plane(field, r, &walls, 0, prev);
    for k in 0..r.nz - 1 {
        fill_plane(field, r, &walls, k + 1, cur);
        emit_layer(r, k, prev, cur, v_prev, v_cur, pos, idx);
        core::mem::swap(&mut prev, &mut cur);
        core::mem::swap(&mut v_prev, &mut v_cur);
    }
}

/// Vertices of the cells in layer k (between corner planes k and k+1) and the quads of the edges that
/// are complete once layer k exists. Kept out of line: called once per layer, it gets V8's optimizing
/// tier after the first layers (wasm code only tiers up between calls).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn emit_layer(r: &Region, k: usize, pv: &[f32], cv: &[f32], vp: &[i32], v_cur: &mut [i32], pos: &mut Vec<f32>, idx: &mut Vec<u32>) {
    let (nx, s, x0, y0) = (r.nx, r.s, r.x0, r.y0);
    let cells_x = nx - 1;
    let cells_y = r.ny - 1;
    v_cur.fill(-1);
    let zc = r.z0 + k as f64 * s;
    for j in 0..cells_y {
        let cy = y0 + j as f64 * s;
        let vrow = &mut v_cur[j * cells_x..(j + 1) * cells_x];
        scan(
            0,
            cells_x,
            |i| uniform4(pv, cv, j * nx + i, nx),
            |i| {
                let b0 = j * nx + i;
                let vals = [pv[b0], pv[b0 + 1], pv[b0 + nx], pv[b0 + nx + 1], cv[b0], cv[b0 + 1], cv[b0 + nx], cv[b0 + nx + 1]];
                let mut mask = 0u32;
                for (c, v) in vals.iter().enumerate() {
                    if *v < 0.0 {
                        mask |= 1 << c;
                    }
                }
                if mask == 0 || mask == 255 {
                    return;
                }
                let cx = x0 + i as f64 * s;
                if let Some(sk) = r.skip_cell {
                    let (px, py, pz) = (cx + s * 0.5, cy + s * 0.5, zc + s * 0.5);
                    if px > sk.x0 && px < sk.x1 && py > sk.y0 && py < sk.y1 && pz > sk.z0 {
                        return;
                    }
                }
                let mut ax = 0.0f64;
                let mut ay = 0.0f64;
                let mut az = 0.0f64;
                let mut n = 0u32;
                for e in EDGES.iter() {
                    let va = vals[e[0]] as f64;
                    let vb = vals[e[1]] as f64;
                    if (va < 0.0) == (vb < 0.0) {
                        continue;
                    }
                    let t = va / (va - vb);
                    let a = &CORNERS[e[0]];
                    let b = &CORNERS[e[1]];
                    ax += a[0] + (b[0] - a[0]) * t;
                    ay += a[1] + (b[1] - a[1]) * t;
                    az += a[2] + (b[2] - a[2]) * t;
                    n += 1;
                }
                let n = n as f64;
                vrow[i] = (pos.len() / 3) as i32;
                pos.push((cx + (ax / n) * s) as f32);
                pos.push((cy + (ay / n) * s) as f32);
                pos.push((zc + (az / n) * s) as f32);
            },
        );
    }
    let vc = &*v_cur;
    // z-edges inside layer k: corner (i, j) between planes k and k+1, shared by cells (i-1..i, j-1..j)
    for j in 1..cells_y {
        scan(
            1,
            cells_x,
            |i| !any_cross4(pv, j * nx + i, cv, j * nx + i),
            |i| {
                let a = pv[j * nx + i];
                let b = cv[j * nx + i];
                if (a < 0.0) == (b < 0.0) {
                    return;
                }
                let c00 = vc[(j - 1) * cells_x + i - 1];
                let c10 = vc[(j - 1) * cells_x + i];
                let c11 = vc[j * cells_x + i];
                let c01 = vc[j * cells_x + i - 1];
                push_quad(idx, c00, c10, c11, c01, a < 0.0);
            },
        );
    }
    if k == 0 {
        return;
    }
    // x- and y-edges in corner plane k (needs layers k-1 and k)
    for j in 1..cells_y {
        // x-edge from (i, j, k) to (i+1, j, k): cells (i, j-1..j) in layers k-1..k
        scan(
            0,
            cells_x,
            |i| !any_cross4(pv, j * nx + i, pv, j * nx + i + 1),
            |i| {
                let a = pv[j * nx + i];
                let b = pv[j * nx + i + 1];
                if (a < 0.0) == (b < 0.0) {
                    return;
                }
                let p0 = vp[(j - 1) * cells_x + i];
                let p1 = vp[j * cells_x + i];
                let q1 = vc[j * cells_x + i];
                let q0 = vc[(j - 1) * cells_x + i];
                push_quad(idx, p0, p1, q1, q0, a < 0.0);
            },
        );
    }
    for j in 0..cells_y {
        // y-edge from (i, j, k) to (i, j+1, k): cells (i-1..i, j) in layers k-1..k
        scan(
            1,
            cells_x,
            |i| !any_cross4(pv, j * nx + i, pv, (j + 1) * nx + i),
            |i| {
                let a = pv[j * nx + i];
                let b = pv[(j + 1) * nx + i];
                if (a < 0.0) == (b < 0.0) {
                    return;
                }
                let p0 = vp[j * cells_x + i - 1];
                let p1 = vp[j * cells_x + i];
                let q1 = vc[j * cells_x + i];
                let q0 = vc[j * cells_x + i - 1];
                push_quad(idx, p0, q0, q1, p1, a < 0.0);
            },
        );
    }
}

/// Area-weighted smooth vertex normals (f32 accumulators like the Float32Array in TS).
pub fn compute_normals(pos: &[f32], idx: &[u32], v_count: usize) -> Vec<f32> {
    let mut nor = alloc::vec![0.0f32; v_count * 3];
    // in chunks so the accumulation loop tiers up (see emit_layer); same triangle order
    const CHUNK: usize = 3 * 8192;
    let mut t = 0;
    while t < idx.len() {
        let end = if t + CHUNK < idx.len() { t + CHUNK } else { idx.len() };
        accumulate_normals(pos, &idx[t..end], &mut nor);
        t = end;
    }
    let mut v = 0;
    while v < v_count {
        let end = if v + 8192 < v_count { v + 8192 } else { v_count };
        normalize(&mut nor[v * 3..end * 3]);
        v = end;
    }
    nor
}

#[inline(never)]
fn accumulate_normals(pos: &[f32], idx: &[u32], nor: &mut [f32]) {
    for t in idx.chunks_exact(3) {
        let a = t[0] as usize * 3;
        let b = t[1] as usize * 3;
        let c = t[2] as usize * 3;
        let p = |i: usize| pos[i] as f64;
        let e1x = p(b) - p(a);
        let e1y = p(b + 1) - p(a + 1);
        let e1z = p(b + 2) - p(a + 2);
        let e2x = p(c) - p(a);
        let e2y = p(c + 1) - p(a + 1);
        let e2z = p(c + 2) - p(a + 2);
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        for v in [a, b, c] {
            nor[v] = (nor[v] as f64 + nx) as f32;
            nor[v + 1] = (nor[v + 1] as f64 + ny) as f32;
            nor[v + 2] = (nor[v + 2] as f64 + nz) as f32;
        }
    }
}

#[inline(never)]
fn normalize(nor: &mut [f32]) {
    for v in nor.chunks_exact_mut(3) {
        let (x, y, z) = (v[0] as f64, v[1] as f64, v[2] as f64);
        let l = hypot3(x, y, z);
        let l = if l == 0.0 || l.is_nan() { 1.0 } else { l };
        v[0] = (x / l) as f32;
        v[1] = (y / l) as f32;
        v[2] = (z / l) as f32;
    }
}
