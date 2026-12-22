// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

//! Closed-mesh weld of ONE glTF mesh (all its triangle primitives), positions only.
//!
//! Every primitive keeps its own vertices: nothing is re-indexed across primitives. The
//! weld only makes seam POSITIONS bit-identical, splits T-junctions and drops triangles that
//! became degenerate, so the mesh is closed "by position".
//!
//! Steps (plan-783 F1-F5):
//! 1. exact position ids (bit-identical f32, -0 normalised to +0), sorted, first-occurrence order;
//! 2. open edges (an edge used by exactly one triangle) over position ids;
//! 3. open-edge vertices within `tol` are clustered (grid with i64 cell keys, 27 neighbours,
//!    union-find "smaller root wins"); a member moves to the cluster representative (lowest
//!    position id) only when it lies within `tol` of it - no chaining;
//! 4. half-edge pairing check: a cluster whose merge creates an edge used by more than two
//!    triangles, or a pair of same-direction half-edges, is dissolved again;
//! 5. degenerate triangles (repeated position or exactly zero area) are dropped;
//! 6. T-junctions: an open vertex strictly inside another open edge (distance <= tol) splits the
//!    triangle owning the edge (orientation kept), at most 8 passes, deterministic order;
//! 7. area guard: surface area changed by more than `area_guard` -> re-run with the edge guard
//!    (two positions already joined by an edge never merge); still too much -> error.
//!
//! Determinism: only sorted vectors (no hash iteration order), IEEE basic ops + sqrt (no hypot,
//! no FMA), i64 grid cell keys, union-find with "smaller root wins".

/// Closed-weld algorithm version. Bump on ANY change of the output bytes.
pub const ALGO_VERSION: i32 = 1;

/// Maximum number of T-junction passes.
const MAX_TJ_PASSES: usize = 8;
/// Maximum number of pairing-check rounds.
const MAX_PAIR_ROUNDS: usize = 16;
/// |coordinate / cell| must stay below this so the i64 cell keys never overflow.
const MAX_CELL_COORD: f64 = 4.611_686_018_427_388e18; // 2^62

/// Error codes (negative return values of the ABI).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WeldError {
    InvalidInput = -1,
    IndexOutOfRange = -2,
    NonFinite = -3,
    CoordTooLarge = -4,
    EmptyPrimitive = -5,
    AreaGuard = -6,
    BadParams = -7,
}

#[derive(Debug, Clone, Copy)]
pub struct Params {
    /// Weld tolerance in the units of the positions.
    pub tol: f64,
    /// Maximum relative change of the surface area (0.001 = 0.1 %).
    pub area_guard: f64,
}

impl Default for Params {
    fn default() -> Self {
        Params { tol: 1e-5, area_guard: 1e-3 }
    }
}

/// One primitive of the input: its own vertex block and its own index block.
#[derive(Debug, Clone, Copy)]
pub struct PrimRange {
    pub vfirst: u32,
    pub vcount: u32,
    pub ifirst: u32,
    pub icount: u32,
}

#[derive(Debug, Clone, Default)]
pub struct WeldOut {
    /// xyz per vertex: the input vertices (snapped) followed by the split vertices.
    pub positions: Vec<f32>,
    /// New triangle indices of all primitives, concatenated, in GLOBAL vertex numbering.
    pub indices: Vec<u32>,
    /// [ifirst, icount] into `indices` per primitive.
    pub prim_ranges: Vec<u32>,
    /// Per split vertex (id = input vertex count + k): [srcA, srcB, t] - its attributes are
    /// lerp(srcA, srcB, t). srcA/srcB may themselves be earlier split vertices.
    pub splits: Vec<f64>,
    /// See `STAT_*`.
    pub stats: Vec<f64>,
}

pub const STAT_OPEN_BEFORE: usize = 0;
pub const STAT_OPEN_AFTER: usize = 1;
pub const STAT_SNAPPED: usize = 2;
pub const STAT_CHAIN_REJECTED: usize = 3;
pub const STAT_PAIR_REJECTED: usize = 4;
pub const STAT_SPLITS: usize = 5;
pub const STAT_DEGENERATE: usize = 6;
pub const STAT_MAX_DISP: usize = 7;
pub const STAT_AREA_REL: usize = 8;
pub const STAT_GUARD_RERUN: usize = 9;
pub const STAT_TJ_PASSES: usize = 10;
pub const STAT_TRIS_IN: usize = 11;
pub const STAT_TRIS_OUT: usize = 12;
pub const STAT_LEN: usize = 13;

// ─── helpers ───────────────────────────────────────────────────────────────

#[inline]
fn canon(v: f32) -> f32 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

#[inline]
fn key(a: u32, b: u32) -> u64 {
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    ((lo as u64) << 32) | hi as u64
}

#[inline]
fn dist2(p: &[f64], a: u32, b: u32) -> f64 {
    let (a, b) = (a as usize * 3, b as usize * 3);
    let dx = p[b] - p[a];
    let dy = p[b + 1] - p[a + 1];
    let dz = p[b + 2] - p[a + 2];
    dx * dx + dy * dy + dz * dz
}

/// Triangle area (half the cross-product length).
#[inline]
fn tri_area(p: &[f64], a: u32, b: u32, c: u32) -> f64 {
    let (a, b, c) = (a as usize * 3, b as usize * 3, c as usize * 3);
    let ux = p[b] - p[a];
    let uy = p[b + 1] - p[a + 1];
    let uz = p[b + 2] - p[a + 2];
    let vx = p[c] - p[a];
    let vy = p[c + 1] - p[a + 1];
    let vz = p[c + 2] - p[a + 2];
    let cx = uy * vz - uz * vy;
    let cy = uz * vx - ux * vz;
    let cz = ux * vy - uy * vx;
    0.5 * (cx * cx + cy * cy + cz * cz).sqrt()
}

#[inline]
fn degenerate(p: &[f64], t: &[u32; 3]) -> bool {
    t[0] == t[1] || t[1] == t[2] || t[0] == t[2] || tri_area(p, t[0], t[1], t[2]) == 0.0
}

struct Uf(Vec<u32>);
impl Uf {
    fn new(n: usize) -> Self {
        Uf((0..n as u32).collect())
    }
    fn find(&mut self, mut x: u32) -> u32 {
        while self.0[x as usize] != x {
            let p = self.0[self.0[x as usize] as usize];
            self.0[x as usize] = p;
            x = p;
        }
        x
    }
    fn union(&mut self, a: u32, b: u32) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra == rb {
            return;
        }
        // smaller root wins -> the root of a cluster is always its lowest position id
        if ra < rb {
            self.0[rb as usize] = ra;
        } else {
            self.0[ra as usize] = rb;
        }
    }
}

type Cell = (i64, i64, i64);

/// Sorted cell list: deterministic spatial grid without hashing.
struct Grid {
    cell: f64,
    items: Vec<(Cell, u32)>,
}
impl Grid {
    fn cell_of(cell: f64, x: f64, y: f64, z: f64) -> Result<Cell, WeldError> {
        let (fx, fy, fz) = (x / cell, y / cell, z / cell);
        if fx.abs() >= MAX_CELL_COORD || fy.abs() >= MAX_CELL_COORD || fz.abs() >= MAX_CELL_COORD {
            return Err(WeldError::CoordTooLarge);
        }
        Ok((fx.floor() as i64, fy.floor() as i64, fz.floor() as i64))
    }
    fn build(cell: f64, p: &[f64], ids: &[u32]) -> Result<Grid, WeldError> {
        let mut items = Vec::with_capacity(ids.len());
        for &id in ids {
            let o = id as usize * 3;
            items.push((Self::cell_of(cell, p[o], p[o + 1], p[o + 2])?, id));
        }
        items.sort_unstable();
        Ok(Grid { cell, items })
    }
    /// Calls `f(id)` for every entry in the 27 cells around (x,y,z), cells in ascending order.
    fn query(&self, x: f64, y: f64, z: f64, mut f: impl FnMut(u32)) -> Result<(), WeldError> {
        let c = Self::cell_of(self.cell, x, y, z)?;
        for dx in -1..=1i64 {
            for dy in -1..=1i64 {
                for dz in -1..=1i64 {
                    let k = (c.0 + dx, c.1 + dy, c.2 + dz);
                    let lo = self.items.partition_point(|e| e.0 < k);
                    let mut i = lo;
                    while i < self.items.len() && self.items[i].0 == k {
                        f(self.items[i].1);
                        i += 1;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Edge entry: (undirected key, triangle, corner) - sorted, so every edge is a contiguous run.
#[derive(Clone, Copy)]
struct EdgeUse {
    key: u64,
    tri: u32,
    corner: u8,
}

/// Every edge use of the non-degenerate triangles, sorted by (key, tri, corner).
fn edge_uses(tp: &[[u32; 3]], alive: &[bool]) -> Vec<EdgeUse> {
    let mut v = Vec::with_capacity(tp.len() * 3);
    for (t, tri) in tp.iter().enumerate() {
        if !alive[t] {
            continue;
        }
        for e in 0..3 {
            let (a, b) = (tri[e], tri[(e + 1) % 3]);
            if a == b {
                continue;
            }
            v.push(EdgeUse { key: key(a, b), tri: t as u32, corner: e as u8 });
        }
    }
    v.sort_unstable_by_key(|u| (u.key, u.tri, u.corner));
    v
}

/// Runs of equal keys as (start, end) ranges.
fn runs(uses: &[EdgeUse]) -> Vec<(usize, usize)> {
    let mut r = Vec::new();
    let mut i = 0;
    while i < uses.len() {
        let mut j = i + 1;
        while j < uses.len() && uses[j].key == uses[i].key {
            j += 1;
        }
        r.push((i, j));
        i = j;
    }
    r
}

fn count_open(tp: &[[u32; 3]], alive: &[bool]) -> usize {
    let uses = edge_uses(tp, alive);
    runs(&uses).iter().filter(|(s, e)| e - s == 1).count()
}

fn total_area(p: &[f64], tp: &[[u32; 3]], alive: &[bool]) -> f64 {
    let mut a = 0.0;
    for (t, tri) in tp.iter().enumerate() {
        if alive[t] && tri[0] != tri[1] && tri[1] != tri[2] && tri[0] != tri[2] {
            a += tri_area(p, tri[0], tri[1], tri[2]);
        }
    }
    a
}

// ─── the weld ──────────────────────────────────────────────────────────────

/// Welds one mesh. `pos` = xyz per vertex of all primitives, `idx` = GLOBAL vertex indices,
/// every primitive's indices must stay inside its own vertex block.
pub fn weld(pos: &[f32], idx: &[u32], prims: &[PrimRange], params: &Params) -> Result<WeldOut, WeldError> {
    if !(params.tol.is_finite() && params.tol > 0.0) || !(params.area_guard.is_finite() && params.area_guard >= 0.0) {
        return Err(WeldError::BadParams);
    }
    if pos.len() % 3 != 0 || prims.is_empty() {
        return Err(WeldError::InvalidInput);
    }
    let nv = pos.len() / 3;
    for pr in prims {
        let vend = pr.vfirst as u64 + pr.vcount as u64;
        let iend = pr.ifirst as u64 + pr.icount as u64;
        if pr.vcount == 0 || pr.icount == 0 {
            return Err(WeldError::EmptyPrimitive);
        }
        if pr.icount % 3 != 0 || vend > nv as u64 || iend > idx.len() as u64 {
            return Err(WeldError::InvalidInput);
        }
        for &i in &idx[pr.ifirst as usize..iend as usize] {
            if i < pr.vfirst || i as u64 >= vend {
                return Err(WeldError::IndexOutOfRange);
            }
        }
    }
    if pos.iter().any(|v| !v.is_finite()) {
        return Err(WeldError::NonFinite);
    }
    if pos.iter().any(|&v| (v as f64 / params.tol).abs() >= MAX_CELL_COORD) {
        return Err(WeldError::CoordTooLarge);
    }
    match run(pos, idx, prims, params, false) {
        Err(WeldError::AreaGuard) => {
            let mut out = run(pos, idx, prims, params, true)?;
            out.stats[STAT_GUARD_RERUN] = 1.0;
            Ok(out)
        }
        r => r,
    }
}

fn run(pos: &[f32], idx: &[u32], prims: &[PrimRange], params: &Params, guard: bool) -> Result<WeldOut, WeldError> {
    let tol = params.tol;
    let tol2 = tol * tol;
    let nv = pos.len() / 3;

    // 1) exact position ids, numbered in first-occurrence (lowest vertex) order
    let bits = |v: usize, k: usize| canon(pos[v * 3 + k]).to_bits();
    let mut order: Vec<u32> = (0..nv as u32).collect();
    order.sort_unstable_by_key(|&v| (bits(v as usize, 0), bits(v as usize, 1), bits(v as usize, 2), v));
    let mut group_of = vec![0u32; nv];
    let mut group_min: Vec<u32> = Vec::new();
    for (i, &v) in order.iter().enumerate() {
        let same = i > 0 && {
            let u = order[i - 1] as usize;
            (0..3).all(|k| bits(u, k) == bits(v as usize, k))
        };
        if !same {
            group_min.push(v);
        }
        group_of[v as usize] = group_min.len() as u32 - 1;
    }
    let mut rank: Vec<u32> = (0..group_min.len() as u32).collect();
    rank.sort_unstable_by_key(|&g| group_min[g as usize]);
    let mut pid_of_group = vec![0u32; group_min.len()];
    for (pid, &g) in rank.iter().enumerate() {
        pid_of_group[g as usize] = pid as u32;
    }
    let np = group_min.len();
    let mut vpid: Vec<u32> = (0..nv).map(|v| pid_of_group[group_of[v] as usize]).collect();
    // f32 canonical + f64 working positions per pid
    let mut ppos32 = vec![0f32; np * 3];
    let mut ppos = vec![0f64; np * 3];
    for (g, &v) in group_min.iter().enumerate() {
        let pid = pid_of_group[g] as usize;
        for k in 0..3 {
            let c = canon(pos[v as usize * 3 + k]);
            ppos32[pid * 3 + k] = c;
            ppos[pid * 3 + k] = c as f64;
        }
    }

    // triangles: vertex corners, owning primitive
    let mut tv: Vec<[u32; 3]> = Vec::new();
    let mut tprim: Vec<u32> = Vec::new();
    for (pi, pr) in prims.iter().enumerate() {
        let s = &idx[pr.ifirst as usize..(pr.ifirst + pr.icount) as usize];
        for c in s.chunks_exact(3) {
            tv.push([c[0], c[1], c[2]]);
            tprim.push(pi as u32);
        }
    }
    let nt0 = tv.len();
    let tp0: Vec<[u32; 3]> = tv.iter().map(|t| [vpid[t[0] as usize], vpid[t[1] as usize], vpid[t[2] as usize]]).collect();
    let all_alive = vec![true; nt0];
    let open_before = count_open(&tp0, &all_alive);
    let area_in = total_area(&ppos, &tp0, &all_alive);

    let mut st = vec![0f64; STAT_LEN];
    st[STAT_OPEN_BEFORE] = open_before as f64;
    st[STAT_TRIS_IN] = nt0 as f64;

    // 2) open vertices
    let uses0 = edge_uses(&tp0, &all_alive);
    let runs0 = runs(&uses0);
    let mut is_open = vec![false; np];
    for &(s, e) in &runs0 {
        if e - s == 1 {
            let k = uses0[s].key;
            is_open[(k >> 32) as usize] = true;
            is_open[(k & 0xffff_ffff) as usize] = true;
        }
    }
    let ov: Vec<u32> = (0..np as u32).filter(|&p| is_open[p as usize]).collect();
    // edges of the input (for the edge guard), sorted
    let guard_keys: Vec<u64> = if guard { runs0.iter().map(|&(s, _)| uses0[s].key).collect() } else { Vec::new() };

    // 3) cluster open vertices within tol; representative = lowest pid; no chaining
    let mut snap: Vec<u32> = (0..np as u32).collect();
    if !ov.is_empty() {
        let grid = Grid::build(tol, &ppos, &ov)?;
        let mut uf = Uf::new(np);
        for &p in &ov {
            let o = p as usize * 3;
            grid.query(ppos[o], ppos[o + 1], ppos[o + 2], |q| {
                if q <= p || dist2(&ppos, p, q) > tol2 {
                    return;
                }
                if guard && guard_keys.binary_search(&key(p, q)).is_ok() {
                    return;
                }
                uf.union(p, q);
            })?;
        }
        for &p in &ov {
            let r = uf.find(p);
            if r == p {
                continue;
            }
            if dist2(&ppos, p, r) > tol2 {
                st[STAT_CHAIN_REJECTED] += 1.0;
                continue;
            }
            snap[p as usize] = r;
        }
    }

    // 4) pairing check: dissolve clusters that create non-manifold or same-direction edges
    for _ in 0..MAX_PAIR_ROUNDS {
        let tps: Vec<[u32; 3]> = tp0.iter().map(|t| [snap[t[0] as usize], snap[t[1] as usize], snap[t[2] as usize]]).collect();
        let alive: Vec<bool> = tps.iter().map(|t| t[0] != t[1] && t[1] != t[2] && t[0] != t[2]).collect();
        let uses = edge_uses(&tps, &alive);
        let mut bad: Vec<u32> = Vec::new();
        for (s, e) in runs(&uses) {
            let n = e - s;
            let wrong = if n > 2 {
                true
            } else if n == 2 {
                let dir = |u: &EdgeUse| {
                    let t = tps[u.tri as usize];
                    t[u.corner as usize] < t[(u.corner as usize + 1) % 3]
                };
                dir(&uses[s]) == dir(&uses[s + 1])
            } else {
                false
            };
            if !wrong {
                continue;
            }
            // created by the snap? (some use whose pre-snap edge differs from the snapped one)
            let created = uses[s..e].iter().any(|u| {
                let t0 = tp0[u.tri as usize];
                let c = u.corner as usize;
                key(t0[c], t0[(c + 1) % 3]) != u.key
            });
            if created {
                bad.push((uses[s].key >> 32) as u32);
                bad.push((uses[s].key & 0xffff_ffff) as u32);
            }
        }
        if bad.is_empty() {
            break;
        }
        bad.sort_unstable();
        bad.dedup();
        let mut dissolved = false;
        for p in 0..np {
            let r = snap[p];
            if r != p as u32 && bad.binary_search(&r).is_ok() {
                snap[p] = p as u32;
                st[STAT_PAIR_REJECTED] += 1.0;
                dissolved = true;
            }
        }
        if !dissolved {
            break;
        }
    }
    for &p in &ov {
        let r = snap[p as usize];
        if r != p {
            st[STAT_SNAPPED] += 1.0;
            let d = dist2(&ppos, p, r).sqrt();
            if d > st[STAT_MAX_DISP] {
                st[STAT_MAX_DISP] = d;
            }
        }
    }
    for v in vpid.iter_mut() {
        *v = snap[*v as usize];
    }

    // 5) apply + drop degenerates
    let mut tp: Vec<[u32; 3]> = Vec::with_capacity(nt0);
    let mut tv2: Vec<[u32; 3]> = Vec::with_capacity(nt0);
    let mut tprim2: Vec<u32> = Vec::with_capacity(nt0);
    for t in 0..nt0 {
        let s = [snap[tp0[t][0] as usize], snap[tp0[t][1] as usize], snap[tp0[t][2] as usize]];
        if degenerate(&ppos, &s) {
            st[STAT_DEGENERATE] += 1.0;
            continue;
        }
        tp.push(s);
        tv2.push(tv[t]);
        tprim2.push(tprim[t]);
    }
    let mut tv = tv2;
    let mut tprim = tprim2;

    // 6) T-junctions
    let mut splits: Vec<f64> = Vec::new();
    let mut next_vertex = nv as u32;
    for pass in 0..MAX_TJ_PASSES {
        let alive = vec![true; tp.len()];
        let uses = edge_uses(&tp, &alive);
        let open: Vec<EdgeUse> = runs(&uses).into_iter().filter(|(s, e)| e - s == 1).map(|(s, _)| uses[s]).collect();
        if open.is_empty() {
            break;
        }
        let mut lens: Vec<f64> = open
            .iter()
            .map(|u| dist2(&ppos, (u.key >> 32) as u32, (u.key & 0xffff_ffff) as u32).sqrt())
            .collect();
        lens.sort_unstable_by(|a, b| a.total_cmp(b));
        let h = lens[lens.len() / 2].max(4.0 * tol);
        let mut ov2: Vec<u32> = open.iter().flat_map(|u| [(u.key >> 32) as u32, (u.key & 0xffff_ffff) as u32]).collect();
        ov2.sort_unstable();
        ov2.dedup();
        let grid = Grid::build(h, &ppos, &ov2)?;
        // triangle -> (corner, [(t, pid)]) ; at most one split edge per triangle per pass
        let mut split_of: Vec<(u32, u8, Vec<(f64, u32)>)> = Vec::new();
        let mut has_split = vec![false; tp.len()];
        let mut cand: Vec<u32> = Vec::new();
        for u in &open {
            let t = u.tri as usize;
            if has_split[t] {
                continue;
            }
            let c = u.corner as usize;
            let (a, b) = (tp[t][c], tp[t][(c + 1) % 3]);
            let (ao, bo) = (a as usize * 3, b as usize * 3);
            let (ax, ay, az) = (ppos[ao], ppos[ao + 1], ppos[ao + 2]);
            let (ex, ey, ez) = (ppos[bo] - ax, ppos[bo + 1] - ay, ppos[bo + 2] - az);
            let l2 = ex * ex + ey * ey + ez * ez;
            let l = l2.sqrt();
            if l <= 2.0 * tol {
                continue;
            }
            cand.clear();
            let ns = (l / h).ceil() as usize + 1;
            for s in 0..=ns {
                let f = s as f64 / ns as f64;
                grid.query(ax + f * ex, ay + f * ey, az + f * ez, |q| cand.push(q))?;
            }
            cand.sort_unstable();
            cand.dedup();
            let mut pts: Vec<(f64, u32)> = Vec::new();
            for &v in &cand {
                if v == a || v == b {
                    continue;
                }
                let vo = v as usize * 3;
                let (vx, vy, vz) = (ppos[vo] - ax, ppos[vo + 1] - ay, ppos[vo + 2] - az);
                let tt = (vx * ex + vy * ey + vz * ez) / l2;
                if tt * l <= tol || (1.0 - tt) * l <= tol {
                    continue;
                }
                let (dx, dy, dz) = (vx - tt * ex, vy - tt * ey, vz - tt * ez);
                if dx * dx + dy * dy + dz * dz <= tol2 {
                    pts.push((tt, v));
                }
            }
            if !pts.is_empty() {
                pts.sort_unstable_by(|p, q| p.0.total_cmp(&q.0).then(p.1.cmp(&q.1)));
                has_split[t] = true;
                split_of.push((t as u32, c as u8, pts));
            }
        }
        if split_of.is_empty() {
            break;
        }
        st[STAT_TJ_PASSES] = (pass + 1) as f64;
        split_of.sort_unstable_by_key(|s| s.0);
        let mut ntp = Vec::with_capacity(tp.len() + split_of.len() * 2);
        let mut ntv = Vec::with_capacity(ntp.capacity());
        let mut nprim = Vec::with_capacity(ntp.capacity());
        let mut si = 0;
        for t in 0..tp.len() {
            if si < split_of.len() && split_of[si].0 as usize == t {
                let (_, c, ref pts) = split_of[si];
                si += 1;
                let c = c as usize;
                let (ia, ib, ic) = (c, (c + 1) % 3, (c + 2) % 3);
                let (va, vb, vc) = (tv[t][ia], tv[t][ib], tv[t][ic]);
                let (pa, pb, pc) = (tp[t][ia], tp[t][ib], tp[t][ic]);
                let mut chain_v = vec![va];
                let mut chain_p = vec![pa];
                for &(tt, v) in pts {
                    splits.push(va as f64);
                    splits.push(vb as f64);
                    splits.push(tt);
                    chain_v.push(next_vertex);
                    chain_p.push(v);
                    vpid.push(v);
                    next_vertex += 1;
                    st[STAT_SPLITS] += 1.0;
                }
                chain_v.push(vb);
                chain_p.push(pb);
                for i in 0..chain_v.len() - 1 {
                    let np3 = [chain_p[i], chain_p[i + 1], pc];
                    // a sub-triangle that became degenerate (collinear T-vertex) is dropped
                    if degenerate(&ppos, &np3) {
                        st[STAT_DEGENERATE] += 1.0;
                        continue;
                    }
                    ntp.push(np3);
                    ntv.push([chain_v[i], chain_v[i + 1], vc]);
                    nprim.push(tprim[t]);
                }
            } else {
                ntp.push(tp[t]);
                ntv.push(tv[t]);
                nprim.push(tprim[t]);
            }
        }
        tp = ntp;
        tv = ntv;
        tprim = nprim;
    }

    // 7) area guard, empty primitives
    let alive = vec![true; tp.len()];
    let area_out = total_area(&ppos, &tp, &alive);
    let rel = if area_in > 0.0 { (area_out - area_in).abs() / area_in } else { 0.0 };
    st[STAT_AREA_REL] = rel;
    if rel > params.area_guard {
        return Err(WeldError::AreaGuard);
    }
    st[STAT_OPEN_AFTER] = count_open(&tp, &alive) as f64;
    st[STAT_TRIS_OUT] = tp.len() as f64;

    let mut out = WeldOut { positions: Vec::with_capacity(vpid.len() * 3), ..Default::default() };
    for &p in &vpid {
        let o = p as usize * 3;
        out.positions.extend_from_slice(&ppos32[o..o + 3]);
    }
    let mut per_prim: Vec<Vec<u32>> = vec![Vec::new(); prims.len()];
    for (t, tri) in tv.iter().enumerate() {
        per_prim[tprim[t] as usize].extend_from_slice(tri);
    }
    for list in &per_prim {
        let first = out.indices.len() as u32;
        out.indices.extend_from_slice(list);
        let count = out.indices.len() as u32 - first;
        if count == 0 {
            return Err(WeldError::EmptyPrimitive);
        }
        out.prim_ranges.push(first);
        out.prim_ranges.push(count);
    }
    out.splits = splits;
    out.stats = st;
    Ok(out)
}
