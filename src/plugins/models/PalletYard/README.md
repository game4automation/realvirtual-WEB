# PalletYard — model plugin

Three forklift AGVs (AGV-Stacker; the count is a parameter, see *AGV count*
below) on a one-way loop serve two production outputs
(A1, A2), two shipping inputs (V1, V2), six floor slots (P1..P6) and two chargers
(L1, L2), with a wait point (W) in front of the chargers. Scene:
`scenes/PalletYard.glb`, bound through `project.json` (`scriptRef:
plugins/pallet-yard/index.ts`).

## Files

| File | Role |
|------|------|
| `layout.ts` | The one source of geometry, path graph (split zones) and `PALLET_YARD_CONFIG` — used by the generator, the plugin and the tests |
| `dispatch-policy.ts` | Configuration mapping and retrieval rules for the fleet dispatch core |
| `src/core/fleet/core/` | Shared dispatch, storage, reservations, battery, routes and takt/pause sources (plan-559 Phase 4) |
| `src/core/fleet/exec/job-runner.ts` | The fleet core's fixed forklift executor: jobs → Agv tasks, docks, fork first, stich exit, wait point, charging, wait states, task ownership (plan-559 Phase 5) |
| `src/plugins/des/fleet/` | DES kernel adapters: clock (`DesSimClock`), lift (`DesLift`), hand-over (`DesHandoverBackend`: end probe + `nextComponents` swap, `CarrierOwner` on `ForkAnchor`, `FloorSlot`, seat reconcile, owner registry) |
| `src/core/fleet/continuous/handover.ts` | Shared continuous kernel adapters (`ContinuousHandover`) |
| `continuous-bind.ts` | PalletYard scene lookup and geometry for `bindContinuousYard` |
| `parameters.ts` | Runtime configuration derived from component fields |
| `yard-fields.ts`, `yard-schema.ts` | Field schema, defaults, effects, admission and candidate validation |
| `yard-legacy-keys.ts` | Former planning keys and their component field addresses for a future importer |
| `index.ts` | The plant definition: one `definePlantPlugin` call (takts, shipping pauses, retrieval rule, lamp map, component field session) plus `plantPluginExports` with the yard binder; the generic lifecycle (bind per kernel, reset, dispose) is owned by `FleetPlugin` in the core (plan-559 Phase 8) |
| `yard-binder.ts`, `yard-runtime.ts` | The yard's scene lookup and its executor configuration (`createYardRun`, `yardSite`), the DES scene bind (`bindDesYard`: nodes + hand-over poses) and `bakeClaims` |

## Flow

1. The takt releases a pallet onto an output head (`Source` with `AutomaticGeneration:false`).
2. The pallet's arrival at the belt end is a pick order. The dispatcher picks a destination
   at assignment: a free, not paused input — otherwise the floor slot free the longest.
3. The stacker drives to the stich, backs in fork first (`AgvTask.approach: 'reverse'`), the
   dock holds it: fork to approach height, take, lift, release. Out forward, fork back to
   travel height once clear.
4. At an input it lifts above the head and puts the pallet down — during a pause or with
   the head occupied it waits in the dock until the pause end / the head frees.
5. After every stay the vehicle gets its next job, the wait point (one vehicle; the charger
   queue first) or cruises the loop (`clear()`). Below 30 % SOC it charges (task
   `serviceState: 'Charging'`), the SOC is published as `node.userData._rvStateOfCharge`
   (DES tooltip and the SOC row of the in-scene DES badge, which rides along with the
   stacker). While a stacker charges, "⚡ n %" floats above its charger
   (`charger-label.ts`, always on, redrawn at most every 500 ms wall clock and only on a
   new whole percent).

## Continuous mode (CP2)

Without a DES runner the plugin binds `ContinuousHandover` (the same executor, the same
order logic; a mode switch unbinds one backend and binds the other):

- Production: one rising edge of `GenerateMU` on the `Pallet_<output>` source per takt
  (automatic / interval generation are switched off at bind). An edge without a spawn is
  counted and reported (`pallet-yard-spawn-missing`); only spawned pallets count.
- Ready to pick: the output conveyor stops at its own end sensor; the sensor seeing the
  pallet is the pick order. A pallet waiting there is kept away from the planner's
  end-of-line vanish.
- Pick: `holdMU(…, 'grip')` on `ForkAnchor` with the world pose kept (no jump); the sensor
  stops the pallet 44 mm before the DES hand-off pose, so the held pallet glides onto the
  fork seat by at most 1 mm per tick (collider bottom `PALLET_SEAT_M` below the fork top).
- Drop: placement check while held, then `detachMU` + `placeMUOnSurface` at the pallet's own
  collider centre. A refusal after the detach restores hold and seat pose; the stacker stays in
  the dock and retries when the head frees, at the latest every second.
- Shipping pause: `<input conveyor>.Flow.Run`. Floor slots: free MUs where the fork set them down.
- Ticked through `ContinuousHandover.attach(context.simLoop)` at `TickStage.POST` (lift ends, source edges, sensors, glide, clock); allocation-free.
- The shipping conveyors hand over to `ConveyorOut_*` through their paired snaps — the
  snap-point plugin must be registered (it is in the app).

## Layout rules (split zones, plan-595 §2.3)

- Stich dock = own capacity-1 zone `Stich_<id>`; the quarter arc (mouth) and the lane
  pieces `_In` (1.8 m) / `_Out` (0.6 m, turn point at its end) form `Merge_<junction>`.
- 1.8 m before a junction covers the stacker body on a mouth (finding #194, about 1.68 m
  needed); the scene test runs `findShortMergeEntries`.
- 1.0 m free lane after each merge piece: a vehicle at the turn point must not reach into
  the next merge zone (that claim is not released by the reverse leg).
- Every junction except W is a twin (an inside and an outside stich).

## Model parameters

Edit the `PalletYard` component on `PalletYardRoot` in the Inspector. These fields
are the only source of model parameters. Missing fields use their schema defaults;
there is no separate PalletYard planning window. The schema and effects are defined
once in `yard-fields.ts` and exposed by `yard-schema.ts`.

| Field | Type | Unit | Default | Bounds | Hand edit effect |
|---|---|---|---|---|---|
| `Size` | integer | modules | 2 | 1..16 | rebuild |
| `VehicleCount` | integer | — | size default (3 at size 2) | 1..`maxVehiclesFor(Size)` | rebuild |
| `AgvMtbf` | number | s | 0 (no breakdowns) | >= 0 | rebuild |
| `AgvMttr` | number | s | 300 | >= 1 | rebuild |
| `AgvDowntimeStochastic` | boolean | — | true | — | rebuild |
| `SlotsPerModule` | integer | — | 3 | 0..3 | reset |
| `ShippingEverySec` | number | s | 1200 | > 0 | live |
| `ShippingDurationSec` | number | s | 300 | >= 0, shorter than cycle | live |
| `BatteryThreshold` | number | % | 30 | 5..95, below target | live |
| `BatteryTarget` | number | % | 80 | 5..95 | live |
| `StationRatePerHour.<A-id>` | number | Pal/h | 40 | 0..120 | live |
| `StationActive.<A-/V-id>` | boolean | — | true | one output and one input must stay active | reset |

A live hand edit takes effect on the current run without a reset. A reset field
restarts the simulation once without rebuilding geometry. A rebuild field changes
placements and paths through a structural transaction, then resets once. Undo and
redo have the same effect. Variant and experiment applications always reset once
per application, including live fields; only rebuild fields rebuild the yard.

Station families expand for the size in effect: `StationRatePerHour.A1` through
`An`, and `StationActive.A1` through `An` plus `V1` through `Vn`. Each is a flat
key in the component object, for example `"StationRatePerHour.A1": 60`, rather
than a nested object. Values for stations outside the current size remain stored
and become effective again when that station returns.

Variants and experiment rows use `{ address: '#palletyard-root', component:
'PalletYard', field: 'StationRatePerHour.A1' }` (or any field above). Use a set
operation with the value, or unset to return to the default. The apply service
validates the complete candidate: `Size: 4` and a rate for `A3` can be applied
together. Hand edits use `component.setFields` in DES/HMI mode (or `editor.setField` in the asset editor) and document history.

## Legacy planning keys

`PALLET_YARD_LEGACY_KEYS` and `legacyPalletYardField(key)` in `yard-legacy-keys.ts`
export the following mapping. Every destination has address `#palletyard-root`
and component `PalletYard`. Station patterns also map ids outside the current size.
Unknown keys return `undefined`. No importer consumes this table yet.

| Former effective key | Field |
|---|---|
| `palletYard.size` | `Size` |
| `palletYard.vehicles` | `VehicleCount` |
| `palletYard.buffer.slotsPerModule` | `SlotsPerModule` |
| `palletYard.shipping.everySec` | `ShippingEverySec` |
| `palletYard.shipping.durationSec` | `ShippingDurationSec` |
| `palletYard.battery.threshold` | `BatteryThreshold` |
| `palletYard.battery.target` | `BatteryTarget` |
| `palletYard.production.<A-id>.ratePerHour` | `StationRatePerHour.<A-id>` |
| `palletYard.station.<A-/V-id>.active` | `StationActive.<A-/V-id>` |

The AGV downtime fields never had planning keys. Saved `palletYard.*` scenario
values remain in the document but are not applied. An info entry in Problems
counts the distinct legacy keys across all saved scenarios, including inactive
scenarios. The generic planning plugin can additionally report undeclared keys in
the active scenario as orphaned values. There is no automatic conversion to fields.

## AGV count

`VehicleCount` rebuilds through `rebuildYard()` → `composeYardWithVehicles(size, n)`
→ `materializeYard`, using normal `AssetReference` placements and one reset.

What follows from the count, derived, never stored twice: the `vehicles[]` name
list (`Stapler_1..n`), the `Agv` placements with their `PathId`/`StartPosition`,
and `battery.startSoc` (90 % down to 50 % spread over the fleet; a surplus value
is simply not produced). `production.phaseSec` and `shippingPauses.offsetSec`
belong to outputs and inputs, not to vehicles, and are untouched.

The stored `VehicleCount` applies when it fits the selected size; otherwise the
size's default applies without deleting the authored count. Raising
the count appends AGVs; the ones already there keep their start path.

A run includes only vehicles with `Agv.Active` enabled (missing means enabled), sampled when the run is bound at start/reset. Use `VehicleCount` for structural changes. Use `Agv.Active` in the Inspector to take a single vehicle out of service at the next reset. At least one vehicle must be active.

## AGV breakdowns and the Experiments example

Three more scalars on `PalletYard` (same rebuild path as `VehicleCount`, so they
are variant / experiment properties too):

- **`AgvMtbf`** (s, default 0 = no breakdowns): mean time between failures per AGV.
- **`AgvMttr`** (s, default 300, min 1): mean time to repair.
- **`AgvDowntimeStochastic`** (default true): exponential draws from the seeded RNG
  instead of fixed times.

With `AgvMtbf > 0` the composition places one `Downtime` node per vehicle
(`Downtime_Stapler_k`, `TargetComponentPath` = the vehicle's DES path
`PalletYard/PalletYardRoot/Stapler_k`), so any AGV count gets exactly its own
breakdowns. A breakdown freezes the AGV where it stands, and it keeps the zones it
holds, so on the one-way loop the vehicles behind it wait too. The document's own breakdown
nodes are never re-created by a rebuild. They are updated in place (re-parameterised,
or `Enabled: false` when their vehicle is gone or `AgvMtbf` is 0). Only a vehicle the
document has no node for gets a runtime node. A re-created node would get a
new runtime identity and change the DES base key.

**The demo document is an experiment.** Base = 3 AGVs, MTBF 3600 s, MTTR 600 s
(86 % availability, about 7 breakdowns per AGV per 8 h shift). The scene extras carry
four variants: **2 AGVs**, **4 AGVs**, **Higher load**, **No downtime**. Higher load
sets both production outputs (`StationRatePerHour.A1` and `.A2`) to 50 instead of
40 Pal/h, with the same three AGVs and breakdowns. Its results have not been measured.
The column settings ship in
`public/demo-realvirtual/experiments/doc_palletyard_hzmdb6.rvexp.ndjson`: 8 h, 5 runs
per column, matching seeds, and `VehicleCount` / `AgvMtbf` / `AgvMttr` pinned as rows.
Its row in `project.json` declares the file (`"experiments"`): the deployed demo fetches
only declared archives, so keep the declaration in step with the file.
A fresh browser profile imports these when the document opens. Open **Experiments**
and press **Run all**. Typical result (5 runs): No downtime ≈ 52 /h; Base ≈ 41 /h;
2 AGVs ≈ 35 /h; 4 AGVs ≈ 37 /h. The AGVs are the bottleneck (production takt is
80 /h), and a broken AGV also holds up the others. More vehicles do not raise
throughput here because they block each other on the one-way loop.

## Regenerate the scene

```bash
node tools/des-examples/pallet-yard.mjs
```

Saved variants win over the generated demo variants. To replace them with the
current demo list (including Higher load), run:

```bash
node tools/des-examples/pallet-yard.mjs --reset-variants
```

This keeps legacy `PlanningScenarios` blocks; PalletYard no longer applies them.

Idempotent: the GLB is written only when its bytes change; the `project.json` row is
inserted when missing and re-stamped only after a write. Library assets are embedded —
re-run after a library update.

## Asset provenance (plan-680 Phase 3)

The scene's library models are realvirtual's own, not third-party/Asset-Store imports:
`EuropalletLoaded`/`Europallet` (`Assets/realvirtual-Library/PalletHandling/`, checked in
2025-10-07 on branch `feature-DESSimulation`) and the pallet scanner geometry behind the web
`PalletScanner.glb` (`PalletizingScanner.fbx`, `Assets/realvirtual-Library/PalettConveyors/Models/`,
checked in 2026-06-30/07-01 on branch `Release63/dev-scannercell`) — both committed directly by
realvirtual team members into the in-house `realvirtual-Library` package, the same provenance
pattern already confirmed for the AGV family (plan-680 E22).

## Status

- DES runtime: done (CP1). Continuous backend and DES ↔ continuous parity: CP2. Soak: CP3.
- DES snapshots are supported (plan-2059): the yard, its fleet jobs, orders, zones and AGVs are
  saved and continue bit-exactly in a fresh scene, verified by the continuation matrix. A snapshot
  matches the identical model only; see `doc-persistence.md`.
- plan-559: the yard runs on the fleet core — dispatch since Phase 4, the job execution and
  the DES adapters since Phase 5 (wait reports `fleet-wait-timeout:<vehicle>:fork|exit`), the
  plugin lifecycle since Phase 8 (`definePlantPlugin`, see `doc-extending-webviewer.md`).
