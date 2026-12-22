# rv-mesh-weld C ABI (version 1, algorithm version 1)

`wasm32-unknown-unknown`, raw C ABI, no wasm-bindgen, **no imports**. Only scalars and pointers
cross the boundary. Loader: `src/core/import/rv-mesh-weld-wasm.ts`.

| Export | Signature | Meaning |
|---|---|---|
| `rvmw_abi_version` | `() -> i32` | 1 |
| `rvmw_algo_version` | `() -> i32` | 1 (closed-weld algorithm; bump on ANY change of the output) |
| `rvmw_alloc` | `(len: u32) -> ptr` | 8-byte aligned buffer |
| `rvmw_free` | `(ptr, len: u32)` | free a buffer from `rvmw_alloc` (same `len`) |
| `rvmw_weld` | `(pos, vcount, idx, icount, prim_ranges, nprims, params, nparams) -> i32` | weld ONE mesh; returns the output vertex count (≥ 0) or an error (< 0) |
| `rvmw_result_positions` | `() -> *f32` | xyz per output vertex: the `vcount` input vertices (seam positions snapped), then the split vertices |
| `rvmw_result_indices` / `_indices_len` | `() -> *u32` / `() -> u32` | new indices of all primitives, concatenated, in GLOBAL vertex numbering |
| `rvmw_result_prim_ranges` | `() -> *u32` | `nprims × [ifirst, icount]` into the result indices |
| `rvmw_result_splits` / `_splits_len` | `() -> *f64` / `() -> u32` | per split vertex `[srcA, srcB, t]`: its attributes are `lerp(srcA, srcB, t)`; srcA/srcB may be earlier split vertices; the owner primitive is srcA's |
| `rvmw_result_stats` / `_stats_len` | `() -> *f64` / `() -> u32` | see below |
| `rvmw_result_release` | `()` | free the result |

Inputs of `rvmw_weld`: `pos` = `vcount × xyz` f32 of all primitives, `idx` = `icount` u32 global
vertex numbers, `prim_ranges` = `nprims × [vfirst, vcount, ifirst, icount]` (every primitive's
indices stay inside its own vertex block), `params` = `[tolerance, areaGuard]` f64 (tolerance in
position units; the TS side passes `1e-5 m / s_max`; areaGuard `0.001`).

Error codes: −1 invalid input, −2 index out of range, −3 non-finite position, −4 |coord|/tol ≥ 2^62,
−5 empty primitive (in or out), −6 area guard (after the edge-guard re-run), −7 bad params.
A trap (`unreachable`) poisons the instance; the TS client latches WASM off for the session.

Stats (f64, append-only): 0 open edges before, 1 open edges after, 2 snapped vertices,
3 chain-rejected, 4 pairing-rejected, 5 splits, 6 degenerate triangles dropped, 7 max displacement
(position units), 8 relative area change, 9 edge-guard re-run (0/1), 10 T-junction passes,
11 triangles in, 12 triangles out.

## Calling sequence

1. `rvmw_alloc` the four inputs and copy them in — **re-create `memory.buffer` views after every
   export call** (`memory.grow` detaches old views).
2. `rvmw_weld`; on ≥ 0 read every result pointer (fresh views), copy out.
3. `rvmw_result_release`, `rvmw_free` the inputs.

## Pin (`WASM_PIN.json`)

`{ wasmSha256, srcSha256, abi, algo }`. `srcSha256` = SHA-256 over the concatenation, for every file
in ordinal-sorted order of its crate-relative `/` path among `Cargo.toml` and `src/**/*.rs`, of the
UTF-8 bytes `path + "\0" + content + "\0"` with CRLF normalized to LF. `build.ps1` writes it;
`tests/rv-mesh-weld-wasm.node.test.ts` recomputes both hashes without a Rust toolchain.
