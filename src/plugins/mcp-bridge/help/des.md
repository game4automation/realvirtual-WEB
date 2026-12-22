# DES (discrete-event simulation)

Event-driven material-flow simulation — time jumps between events instead of frame stepping.
Enter with `web_execute("workspace.setMode", {"mode":"des"})` (or `?mode=des`); DES tools hint when not active.

## Build rules (check before the first run)

1. **One part per zone.** Conveyors run zone control (ZPA): a belt holds ONE part and a releasing zone does not
   block the one behind it (block move). A zone must be at least part length plus a gap — for 1.2 m pallets use
   2 m conveyors.
2. **Sinks at the output end, by snap.** Attach a sink to the last conveyor's output snap with `layout.snapAttach`
   and `targetSnapName`. A sink without snaps (`PalletSink`) is placed exactly at the output end of the last belt —
   never in front of a sensor or onto the middle of a belt.
3. **Turntable outputs point away from the turntable.** Only the turntable's `Snap-ZN` takes a feeder; on the side
   snaps and `Snap-ZP` a conveyor leads away. Details: `web_help("layout")`, "Flow direction on a turntable".
4. **The arrival rate belongs to the Source, never to a conveyor.** Interval mode: `AutomaticGeneration=false`,
   `Interval` > 0 (s) — one MU at start, then one per interval; `ArrivalDistribution` = `Constant` (default) or
   `Exponential` (mean `Interval`, seeded):
   `web_execute("component.setFields", {"path":"Line/Source","type":"Source","props":"{\"AutomaticGeneration\":false,\"Interval\":12,\"ArrivalDistribution\":\"Exponential\"}"})`.
   The edit reaches the running DES at once. When the successor is full, at most one MU waits and the next delay
   starts at its hand-over. NEVER slow a conveyor down to model a rate: that changes transport time and blocking,
   not arrivals, and falsifies the statistics. With `AutomaticGeneration=true` (default) the Source is
   demand-driven (a part whenever the successor has room) — then the first conveyor is ~100 % Blocked, which is
   correct, not a fault.

## Workflow (one pass, few calls)

1. Place and snap (`web_help("layout")`), using the placement names from `layout.list` everywhere below.
2. `des.wiring` only on suspicion: do NOT call it as a routine check. Call it for one component when
   `problems.list` or the run points at a missing link (a component with Output 0, a sink that receives nothing) —
   see "Why is a link missing?".
3. `web_query("problems.list", {})` — must be empty for the model; fix what it names.
4. ONE `web_execute("des.run", {"until":"00:08:00:00", ...})` — runs to the time; time series and the final
   `des.stats` come back as one result (see "Waiting for a run"). No fast-forward + `des.status` loop.
5. `web_query("des.bottleneck", {})` and, when needed, `des.components {"busyOnly":true}` for the detail.
   `web_query("diagnose", {})` only when the numbers look wrong.
6. After ANY later change to the model, also one that is only about the look (materials, geometry, rebuilt
   conveyors, an editor round trip): run a short `des.run` again and compare the sink counts with the run before.
   A change that was not meant to touch the flow can still break it.

**Waiting for a run:** `des.run` with `until` is the way to run to a time and wait for it. Through `web_execute`
it answers a `jobId` at once (it is a long-running command: its time limit is above 120 s). Call
`web_macro_status` with that `jobId` until `state` is `done`; the result of the run is `report[0].value`.
Never wait with a shell sleep, and do not poll `des.status` instead.

## Reading the statistics

Per component `des.stats` gives the share of time in each state (Working, Setup, Blocked, Empty, Failure, …) and
Output/h, in material-flow order.

- **Blocked** = has a finished part but the successor cannot take it: the constraint is DOWNSTREAM.
- **Empty** (starved) = waits for a part: the constraint is UPSTREAM (or the arrival rate).
- **The bottleneck** is the component with the highest Working share; upstream of it you see Blocked, downstream
  Empty. `des.bottleneck` names it with that count.
- **Throughput** is the sinks' Output/h; it cannot exceed the bottleneck's rate.
- **Comparing variants:** same `until`, same seed (`des.seed.set` mode `fixed`), same warm-up (`des.setEnd`
  `statReset`); change ONE thing, run again, compare Output/h and the bottleneck's Working share.

## States from a PLC program (ST) or a signal

A component derives its state itself (a station holding a part is Working). A PLC program can set it explicitly,
with precedence over the component's own report — in DES and in the continuous simulation:

```
ok := SET_STATE('Line/Delta1', 'Failure');   (* component name or path, state name *)
ok := CLEAR_STATE('Line/Delta1');           (* back to the component's own state *)
```

Both are functions: assign the result (`ok : BOOL`; FALSE = unknown component or state, see Problems). The same
override comes from a component's `StateSignal` field (a text signal carrying the state name; empty = no
override). Core states: Working, Blocked, Empty, Idle, Failure, Setup, Paused, Transport, Slowed, Stopped,
Charging. A component definition may declare its own states, each mapped to a core state (e.g. Cleaning → Setup);
the comparison view adds them to that core state. An unknown name is never booked — it raises a Problems entry
`component-state-unknown`. A simulation reset clears every override; a set `StateSignal` applies again at once,
a PLC program sets it again with its next `SET_STATE`.

## ST that runs in DES

A PLC program scans on events in DES (an input change, a timer, run / deploy / reset) and repeats until its
state settles. Anything that changes on every scan — a free-running counter, a random draw per scan, a start
signal toggled while a step is active, a `WHILE` that waits — blocks the run with the Problem
`des-plc-not-event-suitable` (rule D1 or D2, with the line). Read `web_help("plc")`, section "ST that runs in
DES", BEFORE writing the program: the rules D1–D7, what to write instead and the `(* @des: allow *)` pragma.

## Run state

`web_query("des.status", {})` uses the toolbar's run-state source. Read `runState`
and `reason`, rather than inferring completion from `pending`:

- `finished` / `duration-reached`: the configured end time was reached; events beyond it can remain pending. This does not mean the model is blocked.
- `finished` / `queue-drained`: an unlimited run has no more model events.
- `stalled` / `queue-empty-before-end`: no more model events before a finite end time; investigate exhausted sources or blocked flow.
- `paused`, `running`, `idle`: paused (see `pauseReasons`), active (including FastForward), or not started. `diagnose` reports `not-des` outside DES mode.

Checkpoint events do not keep a model run alive. Non-finite times are serialized as strings
such as `"Infinity"`. Without scene DESManager settings, the end time defaults to 86400 s (24:00:00).
The **Run finished** or **No more events** toolbar chip opens statistics; its tooltip explains the state.
After "Run finished" (end time reached) **Play continues the run**: the end time grows by one more run
length (24:00:00 -> 48:00:00), the clock runs on, statistics continue. Reset starts again from 0 with the original end time.

## One call instead of fast-forward + polling: `des.run`

`web_execute("des.run", {"until":"00:08:00:00","sampleEverySec":600,"signals":["ConveyorStart"],"components":["Line/Station1","Line/Sink"]})`
runs the DES from the current sim time to `until` (`DD:HH:MM:SS` or seconds, like `untilSimTime`),
stops at exact sim times `now + k * sampleEverySec` (default: 100 samples) and answers once:

```
{ "samples": [ { "t": 600, "signals": {"ConveyorStart": true},
                 "components": {"Line/Station1": {"state":"working","fill":1,"capacity":1,"inTransit":0,"blocked":0,"totalProcessed":84},
                                "Line/Sink": {"state":"empty","totalProcessed":84}} }, ... ],
  "stats": { ...exactly what des.stats returns at the end... },
  "endTime": 28800, "runState": "paused", "reason": "paused", "processed": 5031,
  "truncated": true, "truncatedReason": "..." }   // truncated only when the run ended early
```

Caps: at most 1000 samples, 50 signals, 50 components; more is refused with `kind: "invalid-args"` (never
clipped), as are unknown signal names / component paths (the answer lists them) and an `until` that is not after
the current sim time. Component paths are resolved like any typed path; the paths of `des.stats` always work.
`fill` / `capacity` appear only where `des.components` has a unique node name. A run that ends early (end
reached, queue empty, cancelled) sets `truncated` with a reason. It advances the simulation (class `sim`, door
`web_execute`), ends user-paused like `des.fastForward`, and `web_execute` answers a `jobId` for it at once
(its time limit is above 120 s): `web_macro_status` carries the answer above, cancel with `web_macro_cancel`. `components` takes the names from `layout.list` (a placement such as `Turntable`)
as well as the paths from `des.stats`; omit `components` to get all of them. A name shared by two different
components is refused with the candidate paths (`des.wiring` resolves its `component` the same way).

## Why is a link missing?

`web_query("des.wiring", {"component":"Line/Conveyor_3"})` (path or address, read-only, DES mode) lists the links
of one component with the stage that made each (`snap`, `distance`, `sink-output-end`, `explicit`), and the reasons
a link is absent. Lengths are in millimetres. Call it on the component that should have a neighbour and read `reasons`:

- `no-snap-pair`: no other snap within the 30 mm pairing window; `nearestComponent` / `nearestMm` name the closest one.
  Move the component until the ports coincide. `snap-unpaired-within-tolerance`: the snap is close enough but was not
  paired (type, flow or occupancy differs).
- `belt-direction`: two components are snapped, but both belts run towards the joint (`sides` gives each belt direction
  and role), so neither side is an output. Turn one belt.
- `beyond-radius`: no snap and the nearest compatible candidate is further than the distance stage reaches
  (`radiusMm`, 1000 by default). Snap the parts or move them closer. `no-compatible-candidate`: nothing of a
  compatible type is in the scene.

## Links by distance, and where to put a Storage or Station

Snapped parts are linked by their snaps. A component that still has no successor is linked to the NEAREST
compatible component within 1 m (`radiusMm` 1000 in `des.wiring`). The distance is measured from the centre
of the sending component's bounds to the bounds box of the receiving one — to its node position when it has
no geometry. A `Storage` or `Station` on an empty node therefore has to sit within 1 m of the centre of the
conveyor that feeds it, and its own position within 1 m of the conveyor it feeds: put the node at the
hand-over point, not in the middle of the rack or machine it stands for (a Storage offsets its locations with
`SlotOrigin*` instead). `des.wiring` shows the result (`distance` stage, or `beyond-radius` with `nearestMm`).

## Storage: buffer and rack locations

`Storage` is a DES-only component (it does nothing in the continuous simulation). It is linked like any other
component, by snap or by distance. A part counts as stored from the moment its predecessor hands it over: it is
in the Storage's load and the feeding conveyor is free again.

- **Release.** `Strategy` is `FIFO` (default, oldest part first), `LIFO` or `Priority` (the part with the highest
  `priority` property). With `AutoRelease=false` (default) a part leaves as soon as the successor can take it,
  so stock builds only while the successor cannot; `AutoRelease=true` keeps every part at least
  `AutoReleaseDelay` seconds. `MaxCapacity` (default 10) limits the load.
- **Locations.** `SlotColumns` > 0 sets every stored part down on a grid location instead of at the Storage
  node: `SlotColumns` x `SlotLevels` x `SlotSides` (1 or 2), spacing `SlotPitchX` along a level, `SlotPitchY`
  upwards, `SlotSideSpacing` between the two sides, first location at `SlotOriginX/Y/Z` — all in mm, relative
  to the Storage node. A location is the point the part's origin sits on. A part takes the lowest free location
  (along the bottom level first, then upwards, then the second side) and frees it when it leaves; parts beyond
  the number of locations rest at the node.
- **X is mirrored against a blueprint.** The `Slot*` values use the Unity convention like every component field
  (converted to glTF with X negated). A parametric blueprint builds its geometry in right-handed glTF axes. A
  rack whose columns run along +X of the blueprint therefore needs a NEGATIVE `SlotPitchX`, and `SlotOriginX`
  with the opposite sign of the blueprint's x.

## FastForward and clock settings

`web_execute("des.fastForward", {"untilSimTime":"00:01:00:00"})` runs to T (here, one hour).
The event loop stops before the first event after T, including system events and within a batch;
on successful completion, simulation time is T, the previous submode and multiplier are restored,
and the run ends user-paused. `web_execute("sim.playPause", {})` resumes it. An aborted or rejected
target run does not add that user pause. Without `untilSimTime`, `on: true` / `false` enables/disables
FastForward; omitting `on` toggles it.

`des.setEnd {end?, statReset?}` updates the live settings and persists them on the scene DES manager.
Both use `DD:HH:MM:SS`; `end` also accepts `"inf"`. Either setting can be supplied independently.
Like the seed they are Base settings: refused while a variant is shown in the scene, and a refused or
failed scene write leaves the live value unchanged (an error, never a silent success). Called while
the document loads (right after a load or reset), `des.setEnd` and `des.seed.set` wait for the load
(at most 30 s) instead of being refused. The settings survive `sim.reset` and an experiment batch, and
changing them does not make experiment results stale: a column has its own run length and warm-up.

## Random seed

The clock window's **Random seed** setting as commands: `web_query("des.seed.get", {})` returns
`{seed, mode}`; `web_execute("des.seed.set", {"seed":1234, "mode":"fixed"})` sets it. `mode` is
`fixed` (every reset repeats the same run) or `auto` (a new seed is rolled before every new run);
`seed` is an integer from 1 to 2147483647, stored on the scene DES manager like the clock window
does, and is refused in `auto` mode and while a variant is shown in the scene (the seed is a Base
setting). The scene write comes first; a refused or failed write leaves the live seed unchanged.
Either argument can be given alone. Blocked while an experiment batch runs.

## Statistics and hover

`web_execute("des.stats.window", {"open":true})` opens statistics (`false` closes it).
Optional `hiddenKinds` replaces the hidden statistics kinds in the shared window store.
`web_execute("des.badges", {"on":true})` enables in-scene statistics badges (`false` disables them).

`MaterialFlowDefinition.statsKind` sets the statistics kind. AGV/forklift vehicles (`Agv`)
report `'vehicle'` in statistics output and the statistics window chip.
In DES mode, hovering a DES component or a child part under it shows state, load,
utilization and Output/h through the `des-component` tooltip resolver.
Clicking a statistics window bar selects the component via `selectionManager`;
closing the window only clears a selection the window made itself.

## Model parameters and performance test

Edit model parameters as component fields in the Inspector, variants or experiment
rows. PalletYard uses the `PalletYard` component on `#palletyard-root`: for example,
`StationRatePerHour.A1` (Pal/h), `StationActive.V2`, `SlotsPerModule`,
`ShippingEverySec` and `BatteryThreshold`. Hand edits use `component.setFields` through
`web_execute`; live fields update the running model, reset fields restart it,
and `Size`, `VehicleCount` and AGV downtime fields rebuild it. A variant or
experiment application resets once per application.

PalletYard has no separate planning window. Former `palletYard.*` planning values
and saved scenarios are retained but do not affect the run; Problems reports them.
In DES or HMI mode, for example: `component.setFields({path: "PalletYard/PalletYardRoot", type: "PalletYard", props: "{\"StationRatePerHour.A1\":60}"})`.

The generic `planning.*` commands still serve integrations with declared legacy
parameters and selected component properties.

For a performance test, set the component fields or activate the variant, then use
`web_execute("des.setMode", {"subMode":"fastforward"})`. Read `des.status` through
`web_query` and check `runState` and its reason. Read statistics with `des.stats`
and fleet state with `fleet.status` through `web_query`.

## Experiments

The experiment manager (matrix, replications, batch runs, comparison, export/import and
`experiment.*` commands) is a commercial module (realvirtual Commercial).
`web_help("experiments")` is available when it is installed. Without it, `experiment.*` answers
with error kind `commercial-feature`, and the **Experiments** button shows a notice instead of the
matrix. KPI definitions and the KPI recording of a single run belong to the DES core.

## Snapshots

Snapshots use schema v5; v4 snapshots cannot be loaded (start a new run).

Use **Save snapshot** / **Load snapshot...** in the DES side toolbar. Checkpoint autosave of a live
run (`des.checkpoints.set`, `des.checkpoint.list`, `des.checkpoint.load`) belongs to the experiment
manager; without it these answer with error kind `commercial-feature`. Snapshots require the same model and RNG version. Pending script timers and declared state are restored; see `web_help("scripting")`.


## Randomness

Ordinary Play defaults to RNG v1. RNG v2 derives named streams from the master seed,
component identity and purpose. Snapshots preserve the RNG version and state.


## Tool reference

<!-- BEGIN GENERATED: tool-reference des — do not edit; run `npm run gen:mcp-docs` -->
_0 tools in this family, generated from the @McpTool decorators — do not edit by hand._

| Tool | Access | Parameters | Summary |
|------|--------|------------|---------|
| _none_ | | | |
<!-- END GENERATED: tool-reference des -->

## Source on a signal

Source on a signal: bind `SourceGenerate` (a PLC output the model reads); one MU per rising edge in
continuous and DES. A bound slot replaces automatic and interval generation, a level that stays true
creates nothing more (a signal already true at start counts as one edge, as in continuous), and `LimitNumber` is respected. In DES an edge while the successor is full is not
lost: the held unit goes out first, further requests are served in order as the successor frees.
Control via ST/PLC: signal `SourceGenerate`; logic in a TS script: API call `self.source(path).spawn()`
(one request, the same path as an edge). Typical use: a PLC retrieval command triggers the outfeed of a high-bay.
