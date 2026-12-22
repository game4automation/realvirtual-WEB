# rv-mesh-weld

Closed-mesh weld for tessellated CAD imports in realvirtual WEB (plan-783). AGPL-3.0-only, zero
dependencies. Per glTF mesh, the open-edge positions of all its primitives are welded so every open
edge with a partner within 0.01 mm closes: boundary-only spatial grid, union-find with a
representative distance check (no chaining), half-edge pairing check, T-junction split, degenerate
drop, area guard. Interior vertices never move; every primitive keeps its own vertex streams.

The built kernel is checked in at `src/core/import/rv_mesh_weld.wasm`, so `npm install/build/test`
need no Rust. ABI and pin recipe: [ABI.md](ABI.md). Algorithm: `src/weld.rs`.

## Rebuild

```powershell
rustup toolchain install 1.99.1 --target wasm32-unknown-unknown   # once (rust-toolchain.toml pins it)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File native/rv-mesh-weld/build.ps1 -Test
```

`build.ps1` runs `cargo test` (with `-Test`), builds the wasm release, checks the exports, copies it
to `src/core/import/rv_mesh_weld.wasm` and rewrites `WASM_PIN.json`.

**Rule:** a source change, the rebuilt `.wasm` and the new pin go into the SAME commit. The node test
`tests/rv-mesh-weld-wasm.node.test.ts` fails when the source no longer matches the pin; that the
binary was really built from that source is a review rule (rebuild and compare `wasmSha256`).

Any change of the output bytes bumps `ALGO_VERSION` (`src/weld.rs`) and
`CLOSED_WELD_ALGO_VERSION` (`src/core/import/rv-glb-closed-weld.ts`): the version is stored in
`CADLink.CloseMeshes` and the cache token `.closed<n>`, so old documents never replay new bytes.

## Determinism

Output is a pure function of (input, algorithm version): sorted vectors only (no hash-map iteration
order), i64 grid cell keys, IEEE basic operations and `sqrt` (no `hypot`, no FMA), −0 normalized to
+0, union-find "smaller root wins", pinned toolchain.
