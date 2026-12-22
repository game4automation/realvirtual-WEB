// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

//! rv-mesh-weld - closed-mesh weld for tessellated CAD (plan-783).
//!
//! Built for `wasm32-unknown-unknown` with a raw C ABI (no wasm-bindgen, no imports); see
//! `ABI.md`. The algorithm lives in [`weld`].

pub mod weld;

pub use weld::{weld, Params, PrimRange, WeldError, WeldOut, ALGO_VERSION};

/// ABI version of the exported functions. Bump on any signature/layout change.
pub const ABI_VERSION: i32 = 1;

mod ffi {
    use super::*;
    use std::cell::RefCell;

    thread_local!(static RESULT: RefCell<Option<WeldOut>> = const { RefCell::new(None) });

    #[no_mangle]
    pub extern "C" fn rvmw_abi_version() -> i32 {
        ABI_VERSION
    }

    #[no_mangle]
    pub extern "C" fn rvmw_algo_version() -> i32 {
        ALGO_VERSION
    }

    /// Allocates `len` bytes (8-byte aligned); free with `rvmw_free(ptr, len)`.
    #[no_mangle]
    pub extern "C" fn rvmw_alloc(len: u32) -> *mut u8 {
        let words = (len as usize).div_ceil(8).max(1);
        let mut v: Vec<u64> = vec![0; words];
        let p = v.as_mut_ptr() as *mut u8;
        core::mem::forget(v);
        p
    }

    /// # Safety
    /// `ptr`/`len` must come from `rvmw_alloc`.
    #[no_mangle]
    pub unsafe extern "C" fn rvmw_free(ptr: *mut u8, len: u32) {
        if ptr.is_null() {
            return;
        }
        let words = (len as usize).div_ceil(8).max(1);
        drop(Vec::from_raw_parts(ptr as *mut u64, words, words));
    }

    /// Welds one mesh. `pos` = vcount xyz f32, `idx` = icount u32 (global vertex numbers),
    /// `prim_ranges` = nprims x [vfirst, vcount, ifirst, icount], `params` = [tolerance, areaGuard].
    /// Returns the output vertex count (>= 0) or a negative `WeldError` code.
    /// # Safety
    /// Pointers must reference valid buffers of the given element counts.
    #[no_mangle]
    pub unsafe extern "C" fn rvmw_weld(
        pos: *const f32,
        vcount: u32,
        idx: *const u32,
        icount: u32,
        prim_ranges: *const u32,
        nprims: u32,
        params: *const f64,
        nparams: u32,
    ) -> i32 {
        RESULT.with(|c| *c.borrow_mut() = None);
        if pos.is_null() || idx.is_null() || prim_ranges.is_null() || nprims == 0 {
            return WeldError::InvalidInput as i32;
        }
        let pos = core::slice::from_raw_parts(pos, vcount as usize * 3);
        let idx = core::slice::from_raw_parts(idx, icount as usize);
        let pr = core::slice::from_raw_parts(prim_ranges, nprims as usize * 4);
        let prims: Vec<PrimRange> = pr
            .chunks_exact(4)
            .map(|c| PrimRange { vfirst: c[0], vcount: c[1], ifirst: c[2], icount: c[3] })
            .collect();
        let mut p = Params::default();
        if !params.is_null() {
            let s = core::slice::from_raw_parts(params, nparams as usize);
            if let Some(&t) = s.first() {
                p.tol = t;
            }
            if let Some(&a) = s.get(1) {
                p.area_guard = a;
            }
        }
        match weld(pos, idx, &prims, &p) {
            Ok(out) => {
                let n = (out.positions.len() / 3) as i32;
                RESULT.with(|c| *c.borrow_mut() = Some(out));
                n
            }
            Err(e) => e as i32,
        }
    }

    fn with<T>(f: impl FnOnce(&WeldOut) -> T, none: T) -> T {
        RESULT.with(|c| c.borrow().as_ref().map_or(none, f))
    }

    #[no_mangle]
    pub extern "C" fn rvmw_result_positions() -> *const f32 {
        with(|r| r.positions.as_ptr(), core::ptr::null())
    }
    #[no_mangle]
    pub extern "C" fn rvmw_result_indices() -> *const u32 {
        with(|r| r.indices.as_ptr(), core::ptr::null())
    }
    #[no_mangle]
    pub extern "C" fn rvmw_result_indices_len() -> u32 {
        with(|r| r.indices.len() as u32, 0)
    }
    /// nprims x [ifirst, icount] into the result indices.
    #[no_mangle]
    pub extern "C" fn rvmw_result_prim_ranges() -> *const u32 {
        with(|r| r.prim_ranges.as_ptr(), core::ptr::null())
    }
    /// Split records [srcA, srcB, t] as f64 triples.
    #[no_mangle]
    pub extern "C" fn rvmw_result_splits() -> *const f64 {
        with(|r| r.splits.as_ptr(), core::ptr::null())
    }
    /// Number of f64 values in the split records (3 per split vertex).
    #[no_mangle]
    pub extern "C" fn rvmw_result_splits_len() -> u32 {
        with(|r| r.splits.len() as u32, 0)
    }
    #[no_mangle]
    pub extern "C" fn rvmw_result_stats() -> *const f64 {
        with(|r| r.stats.as_ptr(), core::ptr::null())
    }
    #[no_mangle]
    pub extern "C" fn rvmw_result_stats_len() -> u32 {
        with(|r| r.stats.len() as u32, 0)
    }
    #[no_mangle]
    pub extern "C" fn rvmw_result_release() {
        RESULT.with(|c| *c.borrow_mut() = None);
    }
}

#[cfg(test)]
mod tests {
    use super::weld::*;

    const TOL: f64 = 1e-5;

    fn params() -> Params {
        Params { tol: TOL, area_guard: 1e-3 }
    }

    /// Mesh builder: primitives with their own vertex blocks; indices local to the primitive.
    fn mesh(prims: &[(&[[f32; 3]], &[u32])]) -> (Vec<f32>, Vec<u32>, Vec<PrimRange>) {
        let (mut pos, mut idx, mut pr) = (Vec::new(), Vec::new(), Vec::new());
        for (verts, ind) in prims {
            let vfirst = (pos.len() / 3) as u32;
            let ifirst = idx.len() as u32;
            for v in *verts {
                pos.extend_from_slice(v);
            }
            idx.extend(ind.iter().map(|i| i + vfirst));
            pr.push(PrimRange { vfirst, vcount: verts.len() as u32, ifirst, icount: ind.len() as u32 });
        }
        (pos, idx, pr)
    }

    /// Unit cube: prim 0 = five faces, prim 1 = top face lifted by `d`.
    fn cube(d: f32) -> (Vec<f32>, Vec<u32>, Vec<PrimRange>) {
        let v: [[f32; 3]; 8] = [
            [0., 0., 0.], [1., 0., 0.], [1., 1., 0.], [0., 1., 0.],
            [0., 0., 1.], [1., 0., 1.], [1., 1., 1.], [0., 1., 1.],
        ];
        let five: [u32; 30] = [
            0, 2, 1, 0, 3, 2, // bottom (-z)
            0, 1, 5, 0, 5, 4, // front (-y)
            1, 2, 6, 1, 6, 5, // right (+x)
            2, 3, 7, 2, 7, 6, // back (+y)
            3, 0, 4, 3, 4, 7, // left (-x)
        ];
        let top: [[f32; 3]; 4] = [
            [0., 0., 1.0 + d], [1., 0., 1.0 + d], [1., 1., 1.0 + d], [0., 1., 1.0 + d],
        ];
        let top_idx: [u32; 6] = [0, 1, 2, 0, 2, 3];
        mesh(&[(&v, &five), (&top, &top_idx)])
    }

    #[test]
    fn two_primitive_hole_closes() {
        let (pos, idx, pr) = cube(3e-6);
        let o = weld(&pos, &idx, &pr, &params()).unwrap();
        assert_eq!(o.stats[STAT_OPEN_BEFORE], 8.0);
        assert_eq!(o.stats[STAT_OPEN_AFTER], 0.0);
        assert_eq!(o.stats[STAT_SNAPPED], 4.0);
        assert!(o.stats[STAT_MAX_DISP] <= TOL);
        // top corners now carry the exact cube positions
        assert_eq!(&o.positions[8 * 3..8 * 3 + 3], &[0.0, 0.0, 1.0]);
        assert_eq!(o.prim_ranges, vec![0, 30, 30, 6]);
        // interior/representative vertices never move
        assert_eq!(&o.positions[..24], &pos[..24]);
    }

    #[test]
    fn beyond_tolerance_stays_open() {
        let (pos, idx, pr) = cube(3e-5);
        let o = weld(&pos, &idx, &pr, &params()).unwrap();
        assert_eq!(o.stats[STAT_OPEN_AFTER], 8.0);
        assert_eq!(o.positions, pos);
    }

    #[test]
    fn no_chaining() {
        // three lone triangles; their first corners lie 0.6 tol apart on a line
        let s = 6e-6f32;
        let t = |x: f32, off: f32| -> Vec<[f32; 3]> { vec![[x, 0., 0.], [1. + off, 5., 0.], [2. + off, 5., 1.]] };
        let (a, b, c) = (t(0.0, 0.0), t(s, 10.0), t(2.0 * s, 20.0));
        let ind: [u32; 3] = [0, 1, 2];
        let (pos, idx, pr) = mesh(&[(&a, &ind), (&b, &ind), (&c, &ind)]);
        let o = weld(&pos, &idx, &pr, &params()).unwrap();
        assert_eq!(o.positions[9], 0.0, "second corner snaps to the representative");
        assert_eq!(o.positions[18], 2.0 * s, "third corner is 1.2 tol from the representative: kept");
        assert!(o.stats[STAT_CHAIN_REJECTED] >= 1.0);
    }

    #[test]
    fn same_direction_pair_rejected() {
        let a: [[f32; 3]; 3] = [[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]];
        // same edge a->b in the same direction, on a second primitive, nudged inside tol
        let b: [[f32; 3]; 3] = [[3e-6, 0., 0.], [1., 3e-6, 0.], [0.5, -1., 0.]];
        let ind: [u32; 3] = [0, 1, 2];
        let (pos, idx, pr) = mesh(&[(&a, &ind), (&b, &ind)]);
        let o = weld(&pos, &idx, &pr, &params()).unwrap();
        assert!(o.stats[STAT_PAIR_REJECTED] >= 2.0);
        assert_eq!(o.stats[STAT_SNAPPED], 0.0);
        assert_eq!(o.positions, pos);
    }

    #[test]
    fn t_junction_split_keeps_orientation() {
        let a: [[f32; 3]; 4] = [[0., 0., 0.], [1., 0., 0.], [1., 1., 0.], [0., 1., 0.]];
        let ai: [u32; 6] = [0, 1, 2, 0, 2, 3];
        let b: [[f32; 3]; 5] = [[0., -1., 0.], [1., -1., 0.], [1., 0., 0.], [0.5, 0., 0.], [0., 0., 0.]];
        let bi: [u32; 9] = [0, 1, 2, 0, 2, 3, 0, 3, 4];
        let (pos, idx, pr) = mesh(&[(&a, &ai), (&b, &bi)]);
        let o = weld(&pos, &idx, &pr, &params()).unwrap();
        assert_eq!(o.stats[STAT_OPEN_BEFORE], 9.0);
        assert_eq!(o.stats[STAT_SPLITS], 1.0);
        assert_eq!(o.stats[STAT_OPEN_AFTER], 6.0);
        assert_eq!(o.splits, vec![0.0, 1.0, 0.5]);
        assert_eq!(&o.positions[9 * 3..], &[0.5, 0.0, 0.0]);
        // every output triangle still faces +z
        for tri in o.indices.chunks_exact(3) {
            let p = |i: u32| &o.positions[i as usize * 3..i as usize * 3 + 3];
            let (p0, p1, p2) = (p(tri[0]), p(tri[1]), p(tri[2]));
            let cz = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
            assert!(cz > 0.0);
        }
        assert_eq!(o.prim_ranges, vec![0, 9, 9, 9]);
    }

    #[test]
    fn invalid_input_errors() {
        let (mut pos, idx, pr) = cube(0.0);
        pos[4] = f32::NAN;
        assert_eq!(weld(&pos, &idx, &pr, &params()).unwrap_err(), WeldError::NonFinite);
        let (pos, idx, mut pr) = cube(0.0);
        pr[1].icount = 0;
        assert_eq!(weld(&pos, &idx, &pr, &params()).unwrap_err(), WeldError::EmptyPrimitive);
        let (pos, mut idx, pr) = cube(0.0);
        idx[0] = 9; // vertex of primitive 1 used by primitive 0
        assert_eq!(weld(&pos, &idx, &pr, &params()).unwrap_err(), WeldError::IndexOutOfRange);
        let (pos, idx, pr) = cube(0.0);
        assert_eq!(weld(&pos, &idx, &pr, &Params { tol: 0.0, area_guard: 1e-3 }).unwrap_err(), WeldError::BadParams);
        let (mut pos, idx, pr) = cube(0.0);
        pos[0] = 1e30;
        assert_eq!(weld(&pos, &idx, &pr, &params()).unwrap_err(), WeldError::CoordTooLarge);
    }

    #[test]
    fn primitive_that_would_become_empty_is_an_error() {
        // primitive 1 is one sliver whose corners all lie within tol of primitive 0's open corners
        let a: [[f32; 3]; 3] = [[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]];
        let b: [[f32; 3]; 3] = [[2e-6, 0., 0.], [1., 2e-6, 0.], [1., 4e-6, 0.]];
        let ind: [u32; 3] = [0, 1, 2];
        let (pos, idx, pr) = mesh(&[(&a, &ind), (&b, &ind)]);
        assert!(weld(&pos, &idx, &pr, &params()).is_err());
    }

    #[test]
    fn deterministic() {
        let (pos, idx, pr) = cube(3e-6);
        let a = weld(&pos, &idx, &pr, &params()).unwrap();
        let b = weld(&pos, &idx, &pr, &params()).unwrap();
        assert_eq!(a.positions.iter().map(|v| v.to_bits()).collect::<Vec<_>>(), b.positions.iter().map(|v| v.to_bits()).collect::<Vec<_>>());
        assert_eq!(a.indices, b.indices);
        assert_eq!(a.stats.iter().map(|v| v.to_bits()).collect::<Vec<_>>(), b.stats.iter().map(|v| v.to_bits()).collect::<Vec<_>>());
    }
}
