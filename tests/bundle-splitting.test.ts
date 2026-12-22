// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-344 Phase 4 — build-artifact assertions against `dist/`.
 *
 * This is the only test in the plan that can prove the split actually happened:
 * the functional tests show a panel loads on demand, but only the emitted chunk
 * graph shows it left the startup path.
 *
 * **This test MUST fail when `dist/` is missing.** A build artifact test that
 * quietly skips is worthless as evidence — it turns "we never checked" into a
 * green tick. Same stance as `requireGLB()` in `glb-extras.test.ts`, which throws
 * rather than skipping. Run `npm run build` before `npm run test`.
 *
 * Files are read through Vite's raw glob, so they come from the real `dist/`
 * directory on disk; the entry chunk (~2.9 MB) is loaded lazily, only in the
 * tests that need its text.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import BUDGETS from './bundle-budgets.json';
import ODT_DESCRIPTIONS from '../schema/v1/rv-odt.descriptions.json';
import connectSharedSource from '../src/core/hmi/connect-panel-shared.tsx?raw';
import connectHostSource from '../src/core/hmi/ConnectPanelHost.tsx?raw';

/** Every absolute bundle budget in this repo, with its provenance (plan-779). */
const BUDGET_PINS = BUDGETS.pins;

/** Lazy raw loaders for the emitted artifacts, keyed by path. */
const distFiles = import.meta.glob('../dist/**/*.{html,js}', {
  query: '?raw',
  import: 'default',
}) as Record<string, () => Promise<string>>;

/**
 * Entry-chunk size budget in bytes — the bundle every visitor downloads before
 * the first frame.
 *
 * History, because the number moved and that should not be silent:
 *  - Before plan-344 Phase 4 the entry measured 3.0–3.1 MB in-chunk (920 kB gzip).
 *  - Splitting out the Matrix, the Layout Library and the eleven Settings tabs
 *    and dropping the react-pdf manualChunks entry brought it to ~2.89 MB, and
 *    the budget was set at 2.95 MB — just above, so any panel falling back into
 *    the entry would trip it.
 *  - By 01.08.2026 the entry had grown to 3.25 MB (967 kB gzip), i.e. past even
 *    the pre-split size: NOT a panel regression (T3/T4 stayed green) but new
 *    code landing directly in the entry. Moving jszip behind a dynamic import in
 *    aas-link-parser.ts recovered ~96 kB, leaving 3.15 MB (937 kB gzip).
 *
 * The budget was then deliberately RAISED to 3.2 MB (user decision 01.08.2026)
 * rather than chasing the remaining ~200 kB. It therefore no longer certifies
 * the plan-344 win — it guards the CURRENT size against further growth. The next
 * candidate if it needs lowering again is ConnectPanel.tsx (~89 kB), the largest
 * single own-code module in the entry and the same kind of panel as those
 * already split out.
 *  - 04.08.2026 (plan-375 phase 0): measured 3_213_424, i.e. 13 kB over. The
 *    growth is plan-372's project MODEL — `forkedFrom` and the project backends
 *    are present in the entry — not its dashboard panel, which `HMIShell.tsx`
 *    already loads through `lazy(() => import('./projects/ProjectsDashboardHost'))`
 *    and which T3/T4 confirm is out. That model resolves the active project
 *    BEFORE the SceneStore attaches (plan-372 §2.10), so it cannot be moved
 *    behind a dynamic import without reordering boot. The only other lever,
 *    ConnectPanel, is a deliberate non-target that T6 actively defends.
 *    Budget therefore re-pinned just above the measurement (+1.4 %, the same
 *    headroom as the 01.08 raise) rather than trimmed. This keeps what the
 *    assertion actually says — a ratchet against further growth — instead of
 *    trading it for a product change Phase 0 is not allowed to make.
 *  - 07.08.2026 (plan-404): measured 3_264_114, i.e. 4.1 kB over — the smallest
 *    overshoot in this history (+0.13 %). The growth is the rigid-body mechanism
 *    feature's PUBLIC half: three additive `$defs` in `schema/v1/rv-odt.json`
 *    plus `rv-kinematic-registry.ts`. The schema file is statically imported by
 *    `rv-component-registry.ts`, which every component type resolves through at
 *    load time, so it is in the entry by construction — the same reason every
 *    other `$def` is. The feature's heavy parts do NOT land here: solver, wasm,
 *    topology, blob, manager and findings are all in the private bundle, and the
 *    Mechanism panel rides the already-split KinematicsPanel chunk (T3/T4 stayed
 *    green). Re-pinned just above the measurement, same convention as 01.08 and
 *    04.08. Trimming the `$def` descriptions was considered and rejected: they
 *    are the machine-readable half of the SSOT, and 4 kB is not worth deleting
 *    documentation the format exists to carry.
 *  - 07.08.2026 (plan-405, machining): measured 3_268_604, i.e. 8.6 kB over.
 *    Two causes, both accounted for: the CSG machining registry + the two
 *    components + the per-frame manager land directly in the entry (~7.3 kB,
 *    measured by removing the two loader side-effect imports), on top of a
 *    ~1.3 kB break that already existed before machining. The entry part is
 *    deliberately Three.js- and WASM-free — kernel, worker and provider are
 *    lazy — so there is nothing left here to split out; the 117 kB `rv_csg.wasm`
 *    is a separate asset and never touches this number.
 *    Raised to 3.28 MB by USER DECISION (07.08.2026) rather than trimmed, same
 *    reasoning as the two raises above: keep the ratchet, do not buy 8 kB with a
 *    product change. ConnectPanel (~89 kB) remains the standing candidate if the
 *    budget ever has to come back down.
 *  - 08.08.2026 (merge plan-404 + plan-405): measured 3_339_078 on the merged
 *    tree — 66 kB MORE than the union of the two feature measurements above
 *    (~3_272_700). Attribution: mechanism +4.1 kB and machining +8.6 kB are
 *    accounted for; the remainder is concurrent main growth between the two
 *    branch-local measurements and this merge (several unrelated merges landed
 *    the same day). Re-pinned just above the merged measurement, same
 *    convention as every entry above. The unexplained ~66 kB is worth a
 *    follow-up look; ConnectPanel (~89 kB) remains the standing split
 *    candidate if the budget has to come back down.
 *  - 08.08.2026 (plan-411 phase 6): measured 3_368_147, i.e. 18 kB over, and
 *    the ~66 kB above is resolved. Five stands were rebuilt from scratch in
 *    throwaway `git worktree add` checkouts (public + the matching private
 *    sibling, one `npm ci` per stand — all five share the same lockfile blob)
 *    and the entry attributed per source module through its emitted source map:
 *
 *      b2d7b12 merge-base           3_247_479
 *      c1b410c plan-404 tip         3_268_634   (+21_155)
 *      120b6d7 main tip at merge    3_317_922   (+70_443)
 *      445d2d6 the merge            3_339_078   (+91_599)  ← reproduced exactly
 *      330b8e2 main at 411 base     3_364_527   (+25_449 after the merge)
 *      2fd5cc9 plan-411 head        3_368_147   (+3_620)
 *
 *    21_155 + 70_443 = 91_598 against a measured merge delta of 91_599: the
 *    merge is the exact sum of its two branch deltas, ONE character of
 *    interaction. There never was a 66 kB anomaly — the 08.08 entry above
 *    compared the two features' OVERSHOOTS OVER THE THEN-CURRENT BUDGET
 *    (4.1 kB + 8.6 kB) with an absolute merged measurement. Their real cost
 *    over a common base is 21.2 kB and 24.1 kB, and the trunk they were
 *    measured on had moved underneath both. Never add two branch-local
 *    absolute measurements again; measure both against their merge-base.
 *
 *    Where the 91_599 actually went (per-module, source-map attributed):
 *      plan-397 GLB-only storage  ~34_900   (glb-compose, asset-reference,
 *                                            scene-store, project backends,
 *                                            + 7_440 of rv-ODT $defs)
 *      plan-405 machining         ~24_100   (volume/manager/tool/registry
 *                                            + 4_964 of $defs)
 *      plan-404 mechanism         ~21_200   (10_301 MCP tools + help text,
 *                                            5_564 $defs, 4_129 INLINED demo
 *                                            GLB, 312 kinematic registry)
 *      plan-409 collision Cutter   ~2_800
 *      shared/incidental           ~8_500
 *    Two of those are worth naming. The rv-ODT schema is `JSON.parse` of an
 *    inlined 93 kB template literal with no source mappings, so it lands on the
 *    preceding segment (`rv-coordinate-utils.ts`, a 4 kB file credited with
 *    93 kB) — treat that row as "schema", not as that module. And
 *    `mechanism-scissor.glb` is 3_068 B, under Vite's 4 kB inline limit, so
 *    `import.meta.glob('/public/models/*.glb', {query:'?url', eager:true})` in
 *    main.ts base64s it INTO the entry (+4_129); its two siblings are just over
 *    the limit and cost 70 and 68 characters. A demo model in the startup
 *    bundle is an accident of one file's size, not a decision.
 *
 *    The remaining growth is NOT this plan: +25_449 landed after the merge and
 *    is plan-386's share links (22_682 of it), which never re-pinned; plan-411
 *    itself adds 3_620 (runtime drive lifecycle in the scene loader and viewer,
 *    generic registry resolve — the cylinder snap rides the KinematicsPanel
 *    chunk and is not in the entry at all).
 *
 *    SPLIT DECISION (plan-411 §2.6, documented here, deliberately NOT
 *    implemented): the standing ConnectPanel candidate is superseded. The
 *    largest own-code cluster in the entry is the MCP bridge at ~167_800 chars
 *    (plugin 53_312 + editor tools 48_428 + view/observe/analyzer + ~12_000 of
 *    embedded help markdown) — nearly twice ConnectPanel's 91_986. main.ts
 *    ALREADY loads it through `await import('./plugins/mcp-bridge-plugin')`, so
 *    it is meant to be lazy; it is dragged back into the entry by exactly one
 *    value import, `import { DEFAULT_BRIDGE_PORT } from '../plugins/
 *    mcp-bridge-plugin'` in `src/hooks/use-mcp-bridge.ts:14` — a six-character
 *    string constant. (The three other importers use `import type` and are
 *    erased.) Moving that constant into its own module should free ~5 % of the
 *    entry with no product change: the bridge is off by default and reachable
 *    only from the Settings AI tab. Second, cheaper item: raise
 *    `build.assetsInlineLimit` below 3 kB, or move the demo models out of the
 *    eager glob, to stop base64-ing whichever demo GLB happens to be small.
 *    Both are follow-up work — Phase 6's mandate was to measure and decide, and
 *    a bundle change does not belong in a plan about drive lifecycles.
 *
 *    Budget therefore re-pinned just above the measurement (+0.35 %, the same
 *    convention as 04.08, 07.08 and the merge entry) rather than bought back
 *    with a product change in the wrong plan.
 *  - 12.08.2026 (plan-707): measured 3_506_333, i.e. 126 kB over — and for once
 *    the overshoot is mostly NOT the plan being measured. Both stands were built
 *    in this worktree, minutes apart, off the same `node_modules`:
 *
 *      b55462a main (this worktree's base)   3_472_805   ← 92.8 kB over already
 *      plan-707 head                         3_506_333   (+33_528, +0.97 %)
 *
 *    So 92_805 B of the gap is trunk growth that landed since plan-411 pinned
 *    the number and never re-pinned; 33_528 B is this plan. Recording both
 *    rather than one total, because the lesson of the 08.08 entry above is that
 *    a branch measurement compared against a stale absolute number invents
 *    anomalies that were never there.
 *
 *    Where this plan's 33_528 B went — and the split is worth noticing:
 *      generated markdown  ~22_000   webviewer.mcp.md +4_737 and the five
 *                                    help/*.md +17_279, all `?raw` imports and
 *                                    therefore embedded VERBATIM, unminified
 *      TypeScript          ~11_500   rv-mcp-describe-tool + rv-mcp-delta-probes
 *                                    (41 kB of source, most of it comments)
 *
 *    Two thirds of the cost is documentation text, not code. That is the honest
 *    price of a checked-in generated reference — and it points at the obvious
 *    lever if this number has to come down: `rv-mcp-help-tool.ts` `?raw`-imports
 *    all five guides STATICALLY, so every visitor downloads the deep editor
 *    guide whether or not they ever open the asset editor. Making `web_help`
 *    resolve its topics through `import()` would return ~28 kB (the guides in
 *    full, not just this plan's share) with no product change. Deliberately not
 *    done here: a bundle change does not belong in a plan about tool
 *    self-description, and the MCP bridge cluster (~168 kB, see the plan-411
 *    entry) remains the larger standing candidate.
 *
 *    Re-pinned just above the measurement (+0.39 %), same convention as every
 *    entry above.
 *  - 17.08.2026 (plan-713 NF3): the standing candidate above was TAKEN. Both
 *    stands built in this worktree, minutes apart, off the same node_modules,
 *    differing in exactly one line — where `src/hooks/use-mcp-bridge.ts` imports
 *    `DEFAULT_BRIDGE_PORT` from:
 *
 *      from '../plugins/mcp-bridge-plugin'              3_649_550
 *      from '../plugins/mcp-bridge/rv-mcp-bridge-ports' 3_299_001   (−350_549, −9.6 %)
 *
 *    The constant moved into a leaf module of its own; nothing else about the
 *    bridge changed. `main.ts` already loaded the plugin through `await
 *    import(...)`, and with the last value import gone the whole cluster finally
 *    lands where it was always meant to: its own lazy chunk,
 *    `assets/mcp-bridge-plugin-*.js` at 342_169 B, downloaded only when someone
 *    actually turns the bridge on in the Settings AI tab.
 *
 *    Note what the first number says: trunk had ALREADY drifted 129 kB past the
 *    3_520_000 pin and nothing had caught it, because a budget is only checked
 *    when the test runs. Re-pinned DOWNWARD to just above the new measurement
 *    (+0.33 %) so the win cannot be quietly spent — the whole point of taking a
 *    documented candidate is to keep the room it freed.
 *  - 31.08.2026 (trunk maintenance, no feature): the pin was red, and measuring
 *    it properly turned up something this file has been doing silently for a
 *    year — it pins ONE BUILD FLAVOUR without ever saying which. Three stands,
 *    all built on the same machine off the same `node_modules`, hidden source
 *    maps, `git worktree add` checkouts so the canonical tree stayed clean:
 *
 *      A  6becdc2 (the 17.08 pin commit) + private sibling   3_440_229
 *      B  94331d7 main, 91 commits later + same private      3_492_403  (+52_174, +1.52 %)
 *      C  94331d7 main, PUBLIC build (no private sibling)    3_349_809  (−142_594 vs B)
 *
 *    Stand A measures 141_228 MORE than the 3_299_001 plan-713 recorded for the
 *    very same commit. That is not drift and not code: `package-lock.json` has
 *    97 changed entries since, but every one of them is an ADDITION (the
 *    react-markdown stack) — not a single package the base tree imports was
 *    upgraded. The gap is the private DES cluster, 114_931 B of it attributed
 *    directly (see the split candidate below) and the rest what it drags in.
 *    Cross-check: C − 3_299_001 = 50_808 against B − A = 52_174 — two
 *    independent deltas agreeing within 1.4 kB. So the 17.08 measurement was a
 *    PUBLIC build, and this file's history is a public-build history, while the
 *    default `npm run build` of an internal checkout (private sibling present)
 *    has always been ~142 kB larger and never once been the number written down.
 *
 *    Real trunk growth over those 91 commits is therefore +52_174, not the
 *    +182 kB the red test suggested. Source-map attributed per module group:
 *      plan-447 path network as planner objects  +16_499  (path-visualizer 8_784,
 *                                                 rv-path-edit, path-snap-source,
 *                                                 rv-path-network, Agv, rv-erratic)
 *      plan-719 unified save + scene store       +11_566  (SaveDialogs +
 *                                                 save-dialog-store new, DocumentCard
 *                                                 +3_678, rv-scene-glb-bake, scene-store)
 *      plan-716 project model + backends          +9_475  (project-store +3_492,
 *                                                 four backends, project refs/documents)
 *      CONNECT panel + store + embed              +6_650  (connect-store +5_291)
 *      core viewer / loader / misc                +5_949
 *      plan-431 node-knowledge field renderer     +5_002  (the react-markdown
 *                                                 pipeline itself stays lazy —
 *                                                 rv-markdown-lazy costs 305 B here)
 *      layout planner + snap points               +4_268
 *      node_modules + unmapped + rest             +1_805
 *      demo GLBs no longer inlined                −8_863
 *    All of it is ordinary feature weight spread over eight plans; nothing in
 *    this delta is a regression and nothing in it is worth a split of its own.
 *
 *    The −8_863 is the 08.08 entry's second follow-up closing itself, but NOT in
 *    the way that entry proposed. `assetsInlineLimit` was never lowered and
 *    main.ts still does `import.meta.glob('/public/models/*.glb', {eager:true})`
 *    — the demo models simply LEFT `public/models/` (9 GLBs at 6becdc2, 1 today,
 *    plan-716 moved documents into the projects). mechanism-scissor (4_129) and
 *    physics-zone-test (4_337) stopped being base64'd because they are gone, not
 *    because the hazard was fixed. Drop a sub-4 kB GLB in that folder and it is
 *    back, silently.
 *
 *    plan-386's share links, flagged in the 08.08 entry as "never re-pinned":
 *    settled. `src/core/share/*` + SharedViewBanner is 35_556 B in the entry and
 *    IDENTICAL in stands A and B, so it has been inside the pinned base since
 *    17.08 and owes nothing. It stays a candidate, not a debt.
 *
 *    SPLIT CANDIDATE (named, deliberately NOT implemented): the private DES
 *    cluster, ~114_931 B — by far the largest single block in an internal build's
 *    entry and, unlike ConnectPanel or layout-planner, not a defended
 *    non-target. `src/core/rv-viewer.ts:231` statically imports `createDesRunner`
 *    from `@rv-private/plugins/des/register-des-runner`, so des-runner (28_886),
 *    rv-des-component, rv-des-manager, material-flow-adapter, rv-des-snapshot and
 *    the experiment store all land in the startup path although DES is an opt-in
 *    mode nobody enters on first frame. Public builds already resolve that
 *    specifier to a `null` stub, so making the factory `await import()` on first
 *    DES activation costs public builds nothing and would give internal builds
 *    back what the mcp-bridge split gave everyone on 17.08 — a plan-713-shaped
 *    fix: one static import, one lazy chunk. Second, smaller and public: the
 *    save pipeline imports `SDK_API_VERSION` from `rv-sdk-dts` (17_756 B in the
 *    entry), a d.ts GENERATOR that only the Monaco script editor needs — the
 *    same one-constant-drags-a-module shape as `DEFAULT_BRIDGE_PORT` was.
 *
 *    Re-pinned to 3_515_000, which is +0.65 % over the INTERNAL build (B), not
 *    over the public one — deliberately, because the internal build is what
 *    `npm run build` produces in this checkout and a budget nobody's build can
 *    satisfy is a budget that gets ignored. Public builds keep ~165 kB of headroom
 *    under it; if that slack ever matters, split the number in two rather than
 *    pinning the smaller flavour and calling the larger one broken.
 *
 * D) 2026-09-05 (plan-901) — re-pinned to 3_700_000 after a fresh internal
 *    `npm run build`: 3_628_050 bytes, ~2.0 % headroom. The growth over (C) is
 *    four merged features, none of them a splitting regression:
 *      · the attribution chain          77cdd7e (rv-scene-loader.ts)
 *      · the ribbon rework    0694cd9 / 46186f1 / 84434ac (rv-viewer.ts)
 *      · the SEW Movilink drive         099fd0e (rv-signal-construction.ts)
 *    The lazy-load candidate named in (C) — `register-des-runner`, still reached
 *    statically from `rv-viewer.ts` and worth ~115 kB — remains the lever if this
 *    number is to come DOWN; it needs plugin-lifecycle work and was deliberately
 *    not attempted here. Measurement changed with this re-pin: the budget is now
 *    read in real UTF-8 bytes (see `entryByteLength`), not UTF-16 code units, so
 *    the constant finally means what its name says.
 *
 * E) 2026-09-14 — re-pinned to 3_855_000 after a fresh internal `npm run build`:
 *    3_779_416 bytes, ~2.0 % headroom, the same margin (D) left. The growth over
 *    (D) is +151_366 B across the 111 public and 54 private commits since c83a11f,
 *    and it is NOT a splitting regression: T3/T4 are green, every split panel still
 *    lives in its own chunk reached only by `import()`, and the features whose
 *    source grew most are correctly ABSENT from the entry — `rv-perf-probe`,
 *    `rv-synthetic-line`, `perf-test-plugin` and `ProjectsDashboardHost` are all in
 *    lazy chunks. What did land in the entry, source-map attributed:
 *      · rv-batched-render.ts     11_941
 *      · rv-eye-channels.ts       10_557
 *      · rv-agent-eye.ts           4_574
 *      · rv-ribbon-path.ts        28_395  (grew by ~1_331 source lines)
 *    the rest being diffuse growth spread over ~878 modules with no single block
 *    worth naming. The lever named in (C) and (D) is unchanged and still the way to
 *    bring this number DOWN rather than up: `register-des-runner`, still reached
 *    statically from `rv-viewer.ts`, is worth ~112 kB — the private DES plugin group
 *    is the third-largest block in this build after @mui/material and react-dom.
 *
 * F) 2026-09-26 — re-pinned to 4_145_000 after a fresh internal `npm run build`
 *    (web build 1075, 1d61d431): 4_065_075 bytes, ~2.0 % headroom as before. The
 *    growth over (E) is +285_659 B across 133 public and 51 private commits since
 *    2026-09-14, and it is NOT a splitting regression: T3/T4/T6/T8/T10 are green and
 *    every split panel still lives in its own `import()` chunk. Decision to raise
 *    rather than trim: Thomas, 2026-09-26 (the limit had been exceeded since before
 *    plan-499; 499 itself added 2_221 B, its phases 3-4 another 17_092 B, measured
 *    in the plan). What landed in the entry, by feature (commit-level, not
 *    source-map attributed this time):
 *      · seven ported drive behaviours       bc64714a  (rv-drive-*.ts, statically
 *        imported by the component registry — the vite build lists them)
 *      · command registry + views            353c1be4 / 4fa0eca0 (plan-499)
 *      · mechanism section commands          3f611ab9 (plan-504)
 *      · FMU component, editor, parameters   371979e8 / adccb3b3 / 4b822f31 (plan-498/502)
 *      · baked chunk rows + inspector        ba104c09 (plan-505)
 *      · placements-as-references, pick      97455a7a / c095a7c3 / f2e00e70 (plan-756/757)
 *    Levers to bring this number DOWN, still untouched: `register-des-runner`
 *    (~112 kB, see C/D/E) and lazy-loading the planner/sim command implementations
 *    (~15 kB, plan-499 report). Both need plugin-lifecycle work and were not part of
 *    this re-pin.
 *
 * G) 2026-10-05 — re-pinned to 4_425_000 after a fresh internal `npm run build`
 *    (6.3.47): 4_335_678 bytes, ~2.0 % headroom as before. The growth over (F) is
 *    +270_603 B since 2026-09-26; T3/T4/T6/T8/T10 are green, so it is not a
 *    splitting regression. Decision to raise rather than trim: Thomas, 2026-10-05.
 *    Not attributed per feature this time. The levers named in (F) are unchanged.
 *
 * H) 2026-10-22 — re-pinned to 4_866_000 for plan-652 Phase 4 (feature branch
 *    feature/plan-652-lazy-feature-plugins, checked-in `npm run build`): 4_770_820 bytes,
 *    ~2.0 % headroom as before. The growth over (G) is the main-line growth since
 *    2026-10-05 (plan-641/646/649/650 and others; the generated demo entry grew
 *    5834 -> 6068 KB on main over the same span). plan-652 itself moved the editor body
 *    and DES out of the boot set (new T4b) - the lever named in (F), `register-des-runner`,
 *    is gone from the entry. Decision to re-pin rather than trim: orchestrator / overnight
 *    mode 2026-10-22 (plan-652 Phase 4 roadmap item).
 *
 *    **This pin was already violated when it was written, and that is now on the record.**
 *    fedb6670 sits on the feature branch. The path-network planner UI was merged to main at
 *    00:48 on 22.10 (bf533461), 2 h 20 min BEFORE fedb6670 was written at 03:08, and
 *    `git merge-base --is-ancestor bf533461 fedb6670` says no — the measured tree did not
 *    contain it, so ~54 kB of entry that already sat on the trunk were missing from the
 *    measurement. The paragraph above even noticed the trunk had grown ("the generated demo
 *    entry grew 5834 -> 6068 KB on main over the same span") and pinned the branch number
 *    anyway. The lesson had been written down HERE, in this very comment block, on 08.08.2026:
 *    *"Never add two branch-local absolute measurements again; measure both against their
 *    merge-base."* Ten weeks later it was broken at the same spot, which is the proof that a
 *    documented convention is not a guard.
 *
 * I) 2026-10-25 (plan-779) — the number did NOT move. What changed is where it lives and what
 *    checks it:
 *      · the value and its provenance are a record in `tests/bundle-budgets.json`
 *        (pin `entry-chunk`): budget, the measurement it came from, the commit, the date, and
 *        whether that commit sat on the merge target;
 *      · `tests/bundle-budget-provenance.node.test.ts` asserts that record — among other things
 *        it runs `git merge-base --is-ancestor <pin commit> main`, so a pin taken on a feature
 *        branch is REFUSED by a test instead of being regretted in a comment ten weeks later.
 *        It is red today, by exactly the (H) defect above, and it clears when the entry is
 *        re-pinned from a build of main.
 *    THE CONVENTION, now enforced rather than documented: an absolute budget is pinned ONLY
 *    from a build of the merge target, and whoever changes one names the commit the number came
 *    from. The prose history stays here; the machine-readable half lives in the JSON.
 *    Not changed on purpose: the entry measures 5_180_528 B on main today, 314_528 B over this
 *    budget — re-measured for this entry on two independent paths (`stat` and `TextEncoder`,
 *    bit-identical). There is no single leak: the attribution behind that total (four eager
 *    features, +26_919 B of `rv-odt.json`, ~137_014 B of diffuse growth in existing boot
 *    modules) is the 25.10.2026 source-map analysis, not re-derived here.
 *    T5 was therefore RED (until J): whether those features belong in the
 *    boot path is Thomas's decision, and raising a guard to silence it is what (A)-(H) already
 *    did eight times.
 *
 * J) 2026-10-26 — Thomas's decision: raise. Re-pinned from an internal `npm run build` of MAIN
 *    (fd44db27, Private 2bec630): 5_262_656 bytes (stat == TextEncoder), budget 5_368_000,
 *    ~2.0 % headroom as before; `onMergeTarget: true`, so the (H) defect is cleared too. The
 *    four eager features named in (I) stay in the boot path by that decision. Growth since the
 *    25.10 measurement (+82_128 B) is the same diffuse trunk growth the eager-source ratchet saw:
 *    path-network editing, maintenance triggers (plan-522 7a), movement authority, fleet scene
 *    schemas. Levers to bring the number DOWN: lazy-load the maintenance trigger host and the
 *    path-network editing UI (see the eager-source-graph note in bundle-budgets.json).
 */
const ENTRY_BUDGET_BYTES = BUDGET_PINS['entry-chunk'].budgetBytes;

/**
 * The entry chunk's size in BYTES, which is what the budget above is named in.
 *
 * `entryText.length` counts UTF-16 code units, and the minified bundle carries
 * enough non-ASCII (the UI's `…`, `→`, `×`) that the two numbers differ by
 * ~2 kB — small, but it made the budget mean something other than what it said.
 * `TextEncoder` measures what a server actually ships.
 */
function entryByteLength(): number {
  return new TextEncoder().encode(entryText).length;
}

/** Panels that MUST have their own chunk and be gone from the entry.
 *  `marker` is a literal that only exists in the panel's IMPLEMENTATION — the
 *  identifier alone is not proof, because the entry legitimately still names the
 *  panel in its `lazy(() => import(...))` call and Vite's dep manifest. */
const SPLIT_PANELS = [
  { name: 'ConnectPanel', marker: 'Max sub-commands (Sum Command mode)' },
  // plan-2211: the Experiment Matrix belongs to the commercial `des-experiments` feature. Its
  // chunk exists only in a build with the private sibling (none in the community build) and is
  // imported dynamically by the feature body (`backend/ui.tsx`), never by the entry.
  { name: 'DESExperimentMatrixPanel', marker: 'des-matrix-panel', importer: 'feature', privateOnly: true },
  // Was 'Edit Connection' until plan-702 removed the Edit-Connection dialog
  // along with the rest of the panel's library management. 'Generating
  // preview…' sat in ThumbnailCard until plan-776 (1616dfb6) moved thumbnail
  // generation to save time and dropped that label. 'Asset Manager not
  // available on mobile' is the panel's own mobile notice and repo-wide unique.
  { name: 'LayoutLibraryPanel', marker: 'Asset Manager not available on mobile' },
  // plan-2320 Phase 2 (124bba22): the Settings panel itself is lazy (TopBar imports it), so the
  // entry reaches the SettingsPanel chunk and THAT chunk reaches the tabs by `import()`.
  { name: 'SettingsPanel', marker: null },
  { name: 'VisualTab', marker: null, importer: 'settings' },
  { name: 'DevToolsTab', marker: null, importer: 'settings' },
  { name: 'GroupsTab', marker: null, importer: 'settings' },
] as const;

/**
 * plan-652: the on-demand feature bodies. Their chunk is named after the body module
 * (`features/<id>.body.ts`) and reached only from the feature's stub, never from the
 * entry. `marker` is a literal of the implementation (editor plugin / DES runner).
 * `core: true` (plan-680: DES) — the feature is part of the AGPL core, so EVERY build
 * must carry its body chunk; a missing chunk fails instead of being skipped. A private
 * feature is skipped when its stub chunk is absent (community build).
 */
const FEATURE_BODIES = [
  { name: 'asset-editor.body', marker: 'editor arena build failed', core: false },
  // Was 'DES snapshots of scenes with AGVs' until plan-2058 F07 reworded the runner's error
  // (that text now survives only in a source comment, which the minifier strips). The new
  // literal is the thrown message in des-runner.ts snapshot(); des-runner is reached only
  // via the lazy register-des-runner chunk that des.body imports.
  // plan-2059 phase 3a replaced that throw with _snapshotFailure(); its Problems-panel title is the
  // new literal that lives only in des-runner.ts (reached via register-des-runner).
  // plan-2061 P4 x snapshot-messages: the Problems titles moved to core/sdk/rv-des-snapshot-messages (entry);
  // the thrown id-missing message is now a literal that lives only in des-runner.ts.
  { name: 'des.body', marker: 'des-rng-id-missing: Script', core: true },
  // plan-2211: the commercial experiment manager body (registers the window opener whose
  // error text lives only in its `backend/ui.tsx`); absent in a community build.
  { name: 'des-experiments.body', marker: 'Experiment Matrix could not be loaded. Click to retry.', core: false },
] as const;

/**
 * Deliberate NON-targets, fixed here so a future "optimisation" that lazies them
 * has to argue with a test instead of slipping through:
 * ConnectPanel is lazy since plan-2035; hasLoaded || wanted preserves its state.
 * Layout Planner loads as its own chunk BEFORE the viewer since plan-2037,
 * preserving its position in the plugin chain.
 *  - rv-extras-editor is a plugin entry point in `main.ts`, not a panel —
 *    lazying it would reorder plugin boot.
 */
const NON_TARGETS = ['rv-extras-editor'] as const;

it('CONNECT shared helpers and host do not statically import the lazy implementation', () => {
  for (const source of [connectSharedSource, connectHostSource]) {
    expect(source).not.toMatch(/\bfrom\s*['"]\.\/ConnectPanel['"]/);
    expect(source).not.toMatch(/\bimport\s*['"]\.\/ConnectPanel['"]/);
  }
  expect(connectSharedSource).not.toMatch(/import\s*\(\s*['"]\.\/ConnectPanel['"]/);
  expect(connectHostSource).toContain("import('./ConnectPanel')");
});

let indexHtml = '';
let entryPath = '';
let entryText = '';
let assetNames: string[] = [];

function distKey(suffix: string): string | undefined {
  return Object.keys(distFiles).find((k) => k.endsWith(suffix));
}

beforeAll(async () => {
  const htmlKey = distKey('/dist/index.html');
  if (!htmlKey) {
    throw new Error(
      'dist/index.html not found. This artifact test cannot be evaluated without a build — '
      + 'run `npm run build` before `npm run test`.',
    );
  }
  indexHtml = await distFiles[htmlKey]();

  const m = /<script[^>]+type="module"[^>]+src="\.\/assets\/([^"]+\.js)"/.exec(indexHtml);
  if (!m) throw new Error(`No module entry <script> in dist/index.html:\n${indexHtml.slice(0, 500)}`);
  entryPath = m[1];

  const entryKey = distKey(`/dist/assets/${entryPath}`);
  if (!entryKey) throw new Error(`Entry chunk ${entryPath} referenced by index.html is not in dist/assets`);
  entryText = await distFiles[entryKey]();

  assetNames = Object.keys(distFiles)
    .filter((k) => k.includes('/dist/assets/') && k.endsWith('.js'))
    .map((k) => k.slice(k.lastIndexOf('/') + 1));
  expect(assetNames.length).toBeGreaterThan(5);
});

describe('bundle splitting — react-pdf', () => {
  it('T1 index.html does not modulepreload a react-pdf / pdfjs chunk', () => {
    const preloaded = [...indexHtml.matchAll(/rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    for (const href of preloaded) {
      expect(href.toLowerCase()).not.toMatch(/pdf/);
    }
  });

  it('T2 the entry chunk has no STATIC import of the pdf renderer', () => {
    // Static imports are emitted as `from"./<chunk>.js"` / `import"./<chunk>.js"`.
    const staticImports = [
      ...entryText.matchAll(/(?:from|import)\s*"(\.\/[^"]+\.js)"/g),
    ].map((m) => m[1]);
    for (const dep of staticImports) {
      expect(dep.toLowerCase()).not.toMatch(/pdf/);
    }
    // …and react-pdf may only be reached through a dynamic import, which is what
    // DocViewerOverlay does. Its presence as a *dynamic* dep is fine and expected.
    expect(entryText).toMatch(/import\("\.\/[^"]*\.js"\)/);
  });
});

describe('bundle splitting — panel chunks', () => {
  it('T3 each split panel has its own emitted chunk, reached only by dynamic import', async () => {
    // plan-2037: LayoutLibraryPanelHost lives in the layout-planner chunk now, so the
    // lazy import() of LayoutLibraryPanel is emitted there instead of in the entry.
    let plannerText = '';
    for (const name of assetNames) {
      if (name === entryPath) continue;
      const text = await distFiles[distKey(`/dist/assets/${name}`)!]();
      if (text.includes('[LayoutPlanner] _loadCatalogs failed:')) plannerText = text;
    }
    for (const panel of SPLIT_PANELS) {
      const { name } = panel;
      const chunk = assetNames.find((n) => n.startsWith(`${name}-`));
      if (!chunk && 'privateOnly' in panel && !assetNames.some((n) => n.startsWith('des-experiments.register-'))) continue;
      expect(chunk, `expected a dedicated chunk for ${name}, got: ${assetNames.join(', ')}`).toBeTruthy();
      if ('importer' in panel && panel.importer === 'feature') {
        // A feature chunk (not the entry) reaches it through `import("./<chunk>")`.
        let reached = false;
        for (const asset of assetNames) {
          if (asset === entryPath || asset === chunk) continue;
          const text = await distFiles[distKey(`/dist/assets/${asset}`)!]();
          expect(text, `${asset} imports ${chunk} statically`).not.toContain(`from"./${chunk}"`);
          if (text.includes(`import("./${chunk}")`)) reached = true;
        }
        expect(reached, `no chunk imports ${chunk} dynamically`).toBe(true);
        expect(entryText).not.toContain(`import("./${chunk}")`);
        expect(entryText).not.toContain(`from"./${chunk}"`);
        continue;
      }
      // The importer must reach it through `import("./<chunk>")`, never `from"..."`.
      // plan-2320: the settings tabs are imported by the lazy SettingsPanel chunk.
      let importerText = name === 'LayoutLibraryPanel' ? plannerText : entryText;
      if ('importer' in panel && panel.importer === 'settings') {
        const settingsChunk = assetNames.find((n) => n.startsWith('SettingsPanel-'));
        expect(settingsChunk, `expected a SettingsPanel chunk importing ${name}`).toBeTruthy();
        expect(entryText).toContain(`import("./${settingsChunk}")`);
        importerText = await distFiles[distKey(`/dist/assets/${settingsChunk}`)!]();
      }
      expect(importerText).toContain(`import("./${chunk}")`);
      expect(importerText).not.toContain(`from"./${chunk}"`);
      expect(entryText).not.toContain(`from"./${chunk}"`);
    }
  }, 120_000);

  it('T4 the split panels\' implementations are gone from the entry chunk', async () => {
    for (const panel of SPLIT_PANELS) {
      const { name, marker } = panel;
      if (!marker) continue;
      if ('privateOnly' in panel && !assetNames.some((n) => n.startsWith(`${name}-`))
        && !assetNames.some((n) => n.startsWith('des-experiments.register-'))) continue; // community build
      const chunkName = assetNames.find((n) => n.startsWith(`${name}-`))!;
      const chunkText = await distFiles[distKey(`/dist/assets/${chunkName}`)!]();
      // The marker proves WHERE the implementation ended up — present in the
      // panel's own chunk, absent from the entry.
      expect(chunkText, `${marker} not found in ${chunkName}`).toContain(marker);
      expect(entryText, `${name}'s implementation is still in the entry`).not.toContain(marker);
    }
  });

  it('T4b the on-demand feature bodies (plan-652) are own chunks, never imported by the entry', async () => {
    for (const { name, marker, core } of FEATURE_BODIES) {
      // A community build ships no private features: no stub chunk, nothing to check.
      // A core feature (DES, plan-680) has no skip: its body chunk must always exist.
      const stub = name.replace(/\.body$/, '.register');
      if (!core && !assetNames.some((n) => n.startsWith(`${stub}-`))) continue;
      const chunk = assetNames.find((n) => n.startsWith(`${name}-`));
      expect(chunk, `expected a dedicated chunk for ${name}, got: ${assetNames.join(', ')}`).toBeTruthy();
      // STATIC import only: since plan-680 the DES stub is core code inlined into the entry,
      // so the entry legitimately names the body chunk in its dynamic import() / mapDeps.
      const staticRefs = [...entryText.matchAll(/(?:\bfrom\s*|\bimport\s*)"\.\/([^"]+\.js)"/g)].map((m) => m[1]);
      expect(staticRefs, `the entry imports ${chunk} statically`).not.toContain(chunk);
      expect(entryText, `${name}'s implementation is in the entry`).not.toContain(marker);
      let found = false;
      for (const asset of assetNames) {
        if (asset === entryPath) continue;
        if ((await distFiles[distKey(`/dist/assets/${asset}`)!]()).includes(marker)) { found = true; break; }
      }
      expect(found, `marker of ${name} not found in any chunk — stale marker?`).toBe(true);
    }
  });

  it('T5 the entry chunk stays inside its size budget', () => {
    expect(entryByteLength()).toBeLessThan(ENTRY_BUDGET_BYTES);
  });

  /**
   * T5b (release 6.6.0) — the FULL rv-odt.json (structure + every `description`) must not be
   * eager. 5be8c9e3 split it: the entry carries `rv-odt.structure.json`, the descriptions are
   * the lazy `rv-odt.descriptions.json` chunk (`ensureDescriptions()`). c1f2392e broke that with
   * one `import rvOdt from '.../rv-odt.json'` (DropDetection defaults), +222_511 B in the entry,
   * and only T5's size number noticed. This names the cause: no description string may be in
   * the entry. Markers come from the generated descriptions map itself (so they never go
   * stale): every description long enough to be unambiguous and spelled in characters the
   * minifier emits verbatim (no quotes, backslashes or non-ASCII that could be re-escaped).
   */
  it('T5b no rv-odt description string is in the entry (the full rv-odt.json stays lazy)', () => {
    const markers = Object.values(ODT_DESCRIPTIONS as Record<string, unknown>).filter(
      (v): v is string => typeof v === 'string' && v.length >= 80 && /^[A-Za-z0-9 .,()\-:;/]+$/.test(v),
    );
    expect(markers.length, 'too few description markers — did rv-odt.descriptions.json change shape?')
      .toBeGreaterThan(50);
    const inEntry = markers.filter((m) => entryText.includes(m));
    expect(inEntry.length, `rv-odt descriptions in the entry, e.g. "${inEntry[0]?.slice(0, 80)}…" — `
      + 'something imports schema/v1/rv-odt.json eagerly; import rv-odt.structure.json instead')
      .toBe(0);
  });

  it('T6 the deliberate non-targets are still in the entry', () => {
    for (const name of NON_TARGETS) {
      expect(entryText.includes(name), `${name} unexpectedly left the entry chunk`).toBe(true);
      expect(assetNames.some((n) => n.startsWith(`${name}-`))).toBe(false);
    }
  });
});

/**
 * plan-707 NF4 — the self-describing MCP tooling must not grow the startup path.
 *
 * One honest correction to the plan's assumption, made here rather than in a
 * comment nobody reads: the MCP bridge was NOT lazy when plan-707 landed.
 * `main.ts` loaded it through `await import(...)`, but a single value import in
 * `src/hooks/use-mcp-bridge.ts` (`DEFAULT_BRIDGE_PORT`) dragged the whole
 * cluster back into the entry. So "the delta probes are not in the entry" was
 * not an assertion that could be true while the bridge itself was there, and
 * pretending otherwise would have been a green tick over a false statement.
 *
 * plan-713 NF3 fixed it — the constant lives in `rv-mcp-bridge-ports.ts` now and
 * the bridge finally has its own lazy chunk (see the 17.08.2026 entry in the
 * ENTRY_BUDGET_BYTES history). The assertions below were written to be true
 * either way and are left exactly as they were.
 *
 * What IS assertable, and what NF4 actually cares about:
 *   1. The documentation renderer is test-only and reaches NO shipped chunk.
 *   2. The probes stay small and self-contained — they must not be the thing
 *      that pulls the asset-editor plugin into the startup path.
 *   3. (Was "the entry budget still holds". That was T5's assertion copied under a
 *      second name; deleted 25.10.2026, see the note at the end of this block.)
 */
describe('bundle cost — plan-707 self-describing MCP tooling', () => {
  /**
   * A literal that exists only in the doc renderer's implementation.
   *
   * NOT the marker hint text: that string is also inside `webviewer.mcp.md`,
   * which the bridge `?raw`-imports as the server instruction — so it ships,
   * and testing for it would have "detected" the renderer in a chunk the
   * renderer never reaches.
   */
  const RENDERER_MARKER = 'never appends to a file it does not recognise';
  /** A literal that exists only in the delta probes' implementation. */
  const PROBE_MARKER = 'wrote the same scope — changes not attributable';

  // Reading every emitted chunk takes ~8 s on its own and more under a loaded
  // suite, so both scanning cases get an explicit, generous timeout. Without it
  // they fail on the default 5 s — a red tick that says nothing about bundling.
  const SCAN_TIMEOUT_MS = 120_000;

  it('T7 the documentation renderer reaches no shipped chunk at all', async () => {
    // It is imported by the drift test and by nothing under src/ — a generator
    // has no business in a product bundle.
    expect(entryText).not.toContain(RENDERER_MARKER);
    for (const name of assetNames) {
      const text = await distFiles[distKey(`/dist/assets/${name}`)!]();
      expect(text, `the doc renderer ended up in ${name}`).not.toContain(RENDERER_MARKER);
    }
  }, SCAN_TIMEOUT_MS);

  it('T8 the delta probes ship with the bridge and drag nothing else in', async () => {
    // Wherever the bridge lives, the probes live — they are a few hundred lines
    // of pure comparison. What must NOT happen is the asset-editor plugin
    // following them: the probes reach the open document through the core-side
    // `active-asset-store` pointer, never through the plugin.
    const probeChunk = entryText.includes(PROBE_MARKER)
      ? entryText
      : await (async () => {
          for (const name of assetNames) {
            const text = await distFiles[distKey(`/dist/assets/${name}`)!]();
            if (text.includes(PROBE_MARKER)) return text;
          }
          return null;
        })();
    expect(probeChunk, 'the delta probes are in no emitted chunk — is the bridge still shipped?')
      .not.toBeNull();

    // `editor.main-*` is the asset-editor plugin's own chunk (~3.8 MB). If the
    // probes had reached for the plugin instead of the core-side pointer, it
    // would no longer be split out.
    expect(
      assetNames.some((n) => n.startsWith('editor.main-')),
      'the asset editor lost its own chunk — something now pulls it in eagerly',
    ).toBe(true);
    // plan-2346: the script editor panel is lazy now, so the editor chunk is referenced
    // through that panel's chunk; the entry must still reach it, either directly or via
    // the lazy panel.
    if (!entryText.includes('editor.main-')) {
      const panelName = assetNames.find(n => n.startsWith('ScriptEditorPanel-') && entryText.includes(n));
      expect(panelName, 'the entry no longer references the lazy script editor panel').toBeDefined();
      const panelText = await distFiles[distKey(`/dist/assets/${panelName}`)!]();
      expect(panelText, 'the lazy script editor panel no longer references the editor chunk')
        .toContain('editor.main-');
    }
  }, SCAN_TIMEOUT_MS);

  // T9 WAS "the entry budget still holds with the feature in" and was deleted on 25.10.2026
  // (plan-779 D4). It asserted `entryByteLength() < ENTRY_BUDGET_BYTES` — character for
  // character what T5 asserts, and nothing about this feature: its name claimed a
  // feature-specific bound, its body had no feature in it. The effect was an amplifier, not a
  // signal: one entry over budget produced three red ticks (T5, T9, T11), which reads like
  // three problems and hides that there is one. The budget is T5's, once. Anything a feature
  // owes beyond it has to be asserted about the FEATURE (T7/T8 do that here) — do not
  // re-add a bare budget check under a feature's name.
});

/**
 * plan-498 — the FMU model-description reader (`fflate` + `fast-xml-parser`)
 * is an EDITOR-only lazy chunk. It must never reach the entry: loading a model
 * with FMUs needs neither library (the load path only slices bytes).
 *
 * Marker: an error literal that exists only in `rv-fmu-model-description.ts`
 * and survives minification because it is a thrown message.
 *
 * Two legitimate shapes, one forbidden one:
 *  - full build (private sibling present): the attach action is reachable, the
 *    reader is emitted as its OWN chunk and reached only by `import()`;
 *  - community build (no private sibling): the asset editor that opens a
 *    document — the only caller of `setActiveAssetContext` — does not exist, so
 *    Rollup proves `runAttachFmu` dead and emits NO reader chunk at all
 *    (measured 2026-09-26 in the plan-498 worktree). That is correct, not a
 *    regression — the entry still carries none of it;
 *  - FORBIDDEN in both: the reader inside the entry, or a static import of it.
 */
describe('bundle splitting — plan-498 FMU model-description reader', () => {
  const FMU_PARSER_MARKER = 'Not a readable FMU (zip) archive';
  const SCAN_TIMEOUT_MS = 120_000;

  it('T10 the reader is never in the entry; where emitted, it is its own chunk reached only by dynamic import', async () => {
    expect(entryText, 'the FMU reader landed in the entry chunk').not.toContain(FMU_PARSER_MARKER);
    let home: string | null = null;
    for (const name of assetNames) {
      if (name === entryPath) continue;
      const text = await distFiles[distKey(`/dist/assets/${name}`)!]();
      if (text.includes(FMU_PARSER_MARKER)) { home = name; break; }
    }
    if (home === null) {
      // Community build: the attach path is dead code. Then the entry must not
      // reference the parser at all (neither statically nor dynamically).
      expect(entryText).not.toContain('fmiModelDescription');
      return;
    }
    expect(entryText).not.toContain(`from"./${home}"`);
    expect(entryText).not.toContain(`import"./${home}"`);
  }, SCAN_TIMEOUT_MS);

  // T11 ("the entry budget still holds with the Fmu component in") was deleted on 25.10.2026
  // for the same reason as T9 — see the note at the end of the plan-707 block. It was the
  // third copy of T5's assertion; what this plan actually needs guarded about the FMU reader
  // is T10, which names the reader.
});

/**
 * plan-517 — `web_component_schema` serves the authoring rules from
 * `schema/v1/specification.md` (~180 kB). The spec must be its OWN chunk,
 * reached only through the tool's `import()` on the first detail call:
 *  - not inside the entry, and not inside any other chunk (it is not inlined
 *    into the MCP-bridge chunk either — that one is downloaded whenever the
 *    bridge is switched on, a list call must not pay for the spec);
 *  - no chunk imports it statically, index.html does not modulepreload it;
 *  - some chunk reaches it through `import("./<chunk>")`.
 * Holds for both build flavours: the tool is public (AGPL) code, so the
 * community build (no private sibling) and the internal build emit the same
 * chunk. Measured on a community build in the plan-517 worktree.
 *
 * Marker: the spec's title line — present only in specification.md.
 */
describe('bundle splitting — plan-517 component-schema specification chunk', () => {
  const SPEC_MARKER = 'realvirtual Open Digital Twin Format (rv-ODT) — Specification v1.0';
  const SCAN_TIMEOUT_MS = 120_000;

  it('T12 the specification is its own dynamic chunk, never static, never preloaded', async () => {
    expect(entryText, 'the specification landed in the entry chunk').not.toContain(SPEC_MARKER);
    const homes: string[] = [];
    const texts = new Map<string, string>();
    for (const name of assetNames) {
      const text = await distFiles[distKey(`/dist/assets/${name}`)!]();
      texts.set(name, text);
      if (text.includes(SPEC_MARKER)) homes.push(name);
    }
    expect(homes, 'the specification must live in exactly one emitted chunk').toHaveLength(1);
    const home = homes[0];
    expect(home).not.toBe(entryPath);
    // Its own chunk: the tool implementation is NOT in it.
    expect(texts.get(home)!).not.toContain('List authorable component types');

    let dynamicImporters = 0;
    for (const [name, text] of texts) {
      if (name === home) continue;
      expect(text, `${name} imports the specification statically`).not.toContain(`from"./${home}"`);
      expect(text, `${name} imports the specification statically`).not.toContain(`import"./${home}"`);
      if (text.includes(`import("./${home}")`)) dynamicImporters++;
    }
    expect(dynamicImporters, 'no chunk reaches the specification through import()').toBeGreaterThan(0);

    const preloaded = [...indexHtml.matchAll(/rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    for (const href of preloaded) expect(href).not.toContain(home);
  }, SCAN_TIMEOUT_MS);
});

/**
 * plan-764 "Lazy-Apply-Dialog" (2026-10-16) — the two dialogs of a non-GLB
 * export provider (export-mode choice, "Apply … extras" preview) live in
 * `DocumentFileExportDialogs.tsx`, which the document card reaches only
 * through `import()` when one of them is about to open. Their text must not
 * be in the entry, and nothing may import the module statically or preload it.
 *
 * Markers: result / preview literals that exist only in that module.
 */
describe('bundle splitting — plan-764 document file-export dialogs', () => {
  const MARKERS = ['lose their realvirtual data', 'open the document to see it', 'exported without geometry'];

  it('T13 the dialogs are their own chunk, reached only by dynamic import, never in the entry', async () => {
    for (const marker of MARKERS) {
      expect(entryText, `"${marker}" landed in the entry chunk`).not.toContain(marker);
    }
    const chunk = assetNames.find((n) => n.startsWith('DocumentFileExportDialogs-'));
    expect(chunk, `expected a dedicated DocumentFileExportDialogs chunk, got: ${assetNames.join(', ')}`).toBeTruthy();
    const chunkText = await distFiles[distKey(`/dist/assets/${chunk}`)!]();
    for (const marker of MARKERS) expect(chunkText, `${marker} not in ${chunk}`).toContain(marker);
    expect(entryText).not.toContain(`from"./${chunk}"`);
    expect(entryText).not.toContain(`import"./${chunk}"`);
    const preloaded = [...indexHtml.matchAll(/rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    for (const href of preloaded) expect(href).not.toContain(chunk!);
  });
});


describe('bundle splitting - plan-2037 layout planner', () => {
  it('keeps the planner index in its own dynamically imported chunk outside the entry', async () => {
    // Unique to plugins/layout-planner/index.ts; survives minification.
    const marker = '[LayoutPlanner] _loadCatalogs failed:';
    expect(entryText).not.toContain(marker);
    const homes: string[] = [];
    for (const name of assetNames) {
      if (name === entryPath) continue;
      const text = await distFiles[distKey(`/dist/assets/${name}`)!]();
      if (text.includes(marker)) homes.push(name);
    }
    expect(homes, 'expected exactly one chunk containing the planner index').toHaveLength(1);
    const chunk = homes[0];
    expect(entryText).toContain(`import("./${chunk}")`);
    expect(entryText).not.toContain(`from"./${chunk}"`);
    expect(entryText).not.toContain(`import"./${chunk}"`);
  }, 120_000);
});

describe('bundle splitting - plan-2036 path network interaction', () => {
  it('keeps the interaction implementation in a dynamic chunk outside the entry', async () => {
    const chunk = assetNames.find(name => name.startsWith('path-network-interaction-'));
    expect(chunk, 'expected a dedicated path-network-interaction chunk').toBeTruthy();
    const marker = 'click layout: the block was not placed';
    const chunkText = await distFiles[distKey(`/dist/assets/${chunk}`)!]();
    expect(chunkText).toContain(marker);
    expect(entryText).not.toContain(marker);
    expect(entryText).toContain(`import("./${chunk}")`);
    expect(entryText).not.toContain(`from"./${chunk}"`);
    expect(entryText).not.toContain(`import"./${chunk}"`);
    const preloaded = [...indexHtml.matchAll(/rel="modulepreload"[^>]*href="([^"]+)"/g)].map(m => m[1]);
    for (const href of preloaded) expect(href).not.toContain(chunk!);
  });
});
