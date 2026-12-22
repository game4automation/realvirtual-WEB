# realvirtual MCP Tools

Browser-based 3D viewer for industrial digital twins. The `web_*` tools read and control the
running Three.js scene directly — no Unity required. Unity tools (when connected) modify the
Unity scene; both can run side by side (`drive_list` vs `web_query("drive.list", {})`).

**If a tool call answers `LICENSE_REQUIRED`:** this CONNECT gateway is not registered. The CONNECT
panel, AI window and Settings > AI show the same registration card: enter an email, press **Register free**
and confirm the email link. Registration stays in the same viewer tab. Tools start working after confirmation,
without restarting this MCP session.

`connect.openPanel` accepts an optional `section` string: omit it (or pass `null`) for ordinary panel
navigation, use `register` to scroll to the registration card and focus Email, or `license` for the existing
license settings. UI and `web_execute("connect.openPanel", {"section":"register"})` use the same command.
The optional primitive boolean `activate: true`, with `section: 'license'`, opens the existing license
activation dialog once for that request, including when reached from the registration card.

**Deep guides on demand:** `web_help(topic)` — topics: `commands` (model changes as commands via
`web_execute` / `web_batch`, reasons, recording and replaying macros; `macros` is an alias),
`kinematize` (preparing a model from raw CAD
in the asset editor; `editor` is an alias), `layout` (build conveyor lines, heights),
`robot` (rig, check and run robot paths), `simulation` (debugging), `testing` (automated commissioning tests), `plc`,
`plc-dialect` (the realvirtual JSON type in ST, not portable to CODESYS/TwinCAT), `des`, `scripting`, `operator-panel` (an operator panel window as JSON —
`WebOperatorPanel`), `solidcraft` (modelling CAD live in SolidCraft — floor at z = 0, patterns,
materials, conveyor-curve recipe), `parametric` (a parametric part family from a catalogue page —
base design, rule part, define, place with own values), `concept` (concept simulation without CAD —
primitives in mm, conveyor blocks, stations that run in continuous and DES, `StandardPallet` with
`LoadStack` content from MU data in real time), `packaging` (a packing pattern — `PackPattern`:
slot grid and slot signals for pick and place). Read the matching guide before starting a
multi-step workflow.

**User documentation** (how features work for end users, interfaces, browser support, server
deployment): read https://realvirtual.io/doc/web/llms.txt and fetch the linked pages with your web
fetch tool; prefer it over guessing. `web_help` stays the guide for agent workflows.

`web_component_schema(type)` returns field groups, `visibleWhen`, `unsetValue` and machine-readable `fieldRules`; `rules` and `notes` remain specification prose. `visibility: "code"` marks registered visibility logic that cannot be fully described as data. Cross-field rules currently apply in the Inspector; enforcement by MCP write commands will follow separately. Schema queries never activate component features.

## Tools, commands and the read door (plan-2007)

Tools cover session, navigation, meta operations and images. Every model or simulation
change goes through a registry command via `web_execute("<id>", args)` or `web_batch`:
the same rule check and, where supported, undo step and macro line as the UI.
Domain queries are read-only commands via `web_query("<id>", args)`;
`web_commands(query)` lists ids, argument schemas and the appropriate `door`.

Long commands with `timeoutMs > 120000` (120 s), including `editor.importCad` and
`mechanism.trajectoryRun`, automatically return a `jobId`. Follow it with
`web_macro_status` or request cancellation with `web_macro_cancel`; imports are
not cancellable and return `kind:"not-cancellable"` while continuing to completion.
The old per-domain tool names were removed in 6.7.1 and are now unknown tools; use
`web_execute` / `web_query` (`web_commands` lists command ids).

CONNECT classifies `web_execute` and `web_batch` by the strictest named command in
`McpCommandClassAllowlist.cs`; unparsable calls are `destructive`, and `web_query`
is `read`. `web_macro_replay` uses the strictest class of all macro-enabled commands.
An outdated CONNECT without `capabilities.commandClasses` refuses sim/signal/file
commands (and other commands stricter than edit) with `kind:'gateway-outdated'`.

## MU data documents

MU data is one JSON document per logical part, held locally in the browser. Paths use `order.items[0].id` or JSON-quoted keys (`["key.with.dots"]`); `""` addresses the root. `field` remains an input alias for `path`; if both are supplied, `path` wins. `muId` is a nonnegative engine MU ID, including 0.

| Command / door | Arguments | Result |
|---|---|---|
| `mu.data` / `web_query` | `muId`, optional `path` (or `field`) | Without path: `{muId, data, fields}`; with path: `{muId, path, value}` plus `field` for a single segment. Unset or missing nested values are JSON null; unknown bare field names throw. |
| `mu.data.set` / `web_execute` | `muId`, required `path` (or `field`), `valueJson` encoding any JSON value | `{muId, path, ok: true, value}` plus `field` for a single segment. Runtime write, without undo or macro recording; requires active continuous simulation with local ownership. |
| `mu.data.find` / `web_query` | Required `path` (or `field`), optional `equalsJson`, `limit` | `{matches: [{muId, value}], total, truncated}`. Omit `equalsJson` for path existence; supply a JSON scalar (including null) for strict equality. `limit` defaults to 100, range 1 to 1000; total counts all matches. |

**Deprecated response fields:** `fields` in the whole-document read, `field` in single-segment responses and `value` in the write response remain for compatibility and will be removed in the release after next. The `value` in a path read or find match remains supported.

```javascript
web_query("mu.data", {muId: 0, path: "order.items[0].id"})
web_execute("mu.data.set", {muId: 0, path: "order.status", valueJson: '"ready"'})
web_query("mu.data.find", {path: "order.status", equalsJson: '"ready"', limit: 100})
```

See [MU data](doc-webviewer.md#mu-data---barcode--rfid-tracking-on-the-mu-plan-2328-v1-continuous) for `Data`, labels, path rules and limits (4 KB per MU, warning above 12 MiB total). Failed validation preserves the document and emits no change; each accepted write emits one synchronous notification, with `changed: false` for equal values.

Station configuration uses the existing component field commands: `MUDataWriter.Field` and `BarcodeReader.Field` now contain a nonempty MU-data path, for example `order.qty` or `order`. A writer creates missing keys; a missing reader path yields NoRead without a problem. A runtime Field assignment requires `reapplyConfig`; normal inspector/command edits use that lifecycle.

For PLC transport, bind the existing slots: integer reads publish DataInt and DataFloat, other numbers DataFloat, booleans DataBool, and text or JSON subtrees DataText. Source=Signal writes through the matching Value slot; unknown targets require exactly one bound slot. TextAs=Json parses JSON for unknown Constant/ValueText targets; known target types take precedence. Source=SimTime writes simulation seconds (also available to plugins as `PluginContext.simulationTime`). JSON text must be shorter than the effective signal MaxLength, at most 4096 units; `mu-data-subtree-too-long` refuses oversized JSON without cutting it. No dedicated MU-data ST blocks are needed. All MU data processing stays local in the browser, without a cloud service.

## Diagnosis and filtered reads

For main-pass timing over the last two seconds, read `value.render` from `web_query("sim.clockStatus", {})`
or `render.timing` from `web_status` with `detail:"render"` or `"full"`. The first read starts
measurement and returns `{ active: false }` until a valid frame arrives. Read again after about
two seconds of rendering. Percentiles stay null until that source has ten samples. Use
`web_query("sim.renderBenchmark", {"durationS":60})` for cumulative CPU/GPU timings and per-pass
draw counts (10–120 whole seconds, default 60). See `web_help("simulation")`.

A latched collision appears in `web_status.collisions`, in the problems list and in the log.
Read details with `web_query("collision.status", {})` and clear with `web_execute("collision.reset", {})`.
To test a robot pose without moving it, use `web_query("collision.checkPose", {"axes":[...]})` or
`{"targetPath":"..."}`; `ik.path.check` reports a sampled collision check of a whole path. Details: `web_help("robot")`.
The path check looks closer between two coarse samples when either collides or the moving parts could
reach an obstacle on the way: the sum of their distances at both ends is no greater than the bound on
how far the moving parts can travel in between. The check remains sampled and approximate; LIN refinement
bounds use the solved coarse poses as an approximation. `collision.segments[].minGapMovingMm` gives each
segment's minimum moving-parts distance, and `collision.minGapMovingMm` gives the minimum over checked
segments (null when no obstacle exists). `collision.closest.basis:"moving"` selects the closest sample
by that distance, with `nearest` the pair behind it (`nearestMoving` in `collision.checkPose`). `minGapMm` covers all robot parts including the fixed base; `minGapMovingMm` only the moving parts.

With Commercial automatic collision pairs active, these pose/path queries also
check derived self-collision pairs. `collision.checkPose` adds `startContact: true`
when its hit pair was captured at the current run's start. The same optional flag
is carried by `ik.path.check` and `motion.path.check` hit/first-hit records. It is
a diagnostic flag: the hit still counts as a collision. Hypothetical poses do not
consume or update the simulation's start-contact allowance, and the checks do not
move the live robot.

`web_query("collision.status", {includeBodies: true})` returns body counts by role,
checked-pair count, latched `pairs`, collision count and session-watch count;
`bodyList` includes `parts`, `segments`, `keepParts` and the deprecated `meshes`
alias. While a candidate provider is installed, `derived` additionally contains
`groups` (count), `groupsByKind: {moving, static, mu}` and `pairsByReason` (counts
for emitted reasons). Without a provider that block is absent. The query does
not activate features; an unloaded collision manager returns empty counts/lists.

`web_query("collision.derived", {reason: "adjacent", offset: 0, limit: 100})`
reads the Commercial provider's candidates. All arguments are optional: `reason`
filters pairs, `offset` defaults to 0 (nonnegative integer), and `limit` defaults
to 100 (integer 1–500). The result is
`{groups: {total, byKind: {moving, static, mu}}, pairs: [{a, b, reason}], total, offset, limit}`;
`a` and `b` are display paths, `total` counts pairs after filtering, and group
counts cover all groups. Emitted reasons are `checked`, `start-contact`,
`static-static`, `adjacent`, `intended-contact` and `gripped`. The filter also
accepts reserved reasons `same-group`, `override-ignore`, `resting-on-transport`,
which currently return no rows. Same rigid groups and Ignore subtrees are
excluded before rows are made. Without the installed Automatic provider this
command answers unavailable; reading it never loads the feature.

Configure the main document's collision preference with undoable document edits:

```js
web_execute("scene.setCollisionPairs", {value: "Automatic"}) // Commercial
web_execute("scene.setCollisionStartTolerance", {mm: 0.5, deg: 0.1})
web_execute("scene.setCollisionPairs", {value: "Marked"})
```

`scene.setCollisionPairs` accepts `Marked`, `Automatic` or `null` (remove the
field; absent means Marked). It returns `{value, previousValue, changed, message}`.
`scene.setCollisionStartTolerance` accepts `mm` and/or `deg`, finite numbers
greater than zero; `null` removes that field, omitted fields stay unchanged.
Defaults after removal are 0.5 mm and 0.1 degrees. It returns the supplied fields,
`previous`, `changed` and `message`; editing both fields is one undo step.
Preferences take effect on model reload or simulation reset, not on the write or
undo/redo itself. Committing Automatic prepares the feature in the background;
if still cold at reset, that reset retains marked-role behavior and the next
reset after activation uses Automatic. A placement's preference does not control
the scene. Community refuses an Automatic write, but preserves an Automatic
value loaded from a file and uses marked-role behavior with a Problems info.
Optional activation failure also keeps that fallback and reports
`collision-derive-unavailable`. `collision.reset` only clears collision state;
use a simulation reset or reload to apply the authored mode.

Start with `web_query("diagnose", {})`, then inspect `des.status`, `des.events`,
`fleet.status` or `problems.list` through the same command interface. Discover arguments with
`web_commands`; see `web_help("commands")` and `web_help("des")` for details and run-state meanings.

| Tool | Optional parameters | Result / behavior |
|---|---|---|
| `web_logs` | `level`: trace/debug/info/warn/error (minimum, default info); `limit`: integer (default 100); `category`: comma-separated categories; `since`: non-negative wall-clock seconds back | Filters before limiting; invalid levels/categories/time windows are errors. |
| `web_signal_list` | `filter`: case-insensitive name substring; `limit`: number (default 500) | `{signals, total, truncated}`; `total` counts all matches before limiting. |
| `web_status` | `detail`: basic (default), render or full; `cacheLast`: integer (default 20, max 128) | Basic includes connection/model/mode/counts, `sim`, `problems`, `placements`. Render/full add render, bake, cache and feature details; `cacheLast` controls cache outcomes in those details. |

Unknown tool parameters return `unknown-param:` with allowed names. Aliases: `web_logs types` →
`category`, `web_signal_list name` / `pattern` → `filter` (no wildcard matching). Pass only one
spelling; alias conflicts fail. `_`-prefixed metadata is allowed except `__proto__`.

### Collision kernel diagnostics

`web_status.collision.kernel` is read-only: it neither activates the commercial
kernel nor advances pending builds. A ready provider can still answer some pairs
through TS while parts are pending or declined; collision hits stay identical.

| Field | Meaning |
|---|---|
| `mode` | `rust` when a provider is registered and enabled for this viewer; otherwise `ts`. |
| `reason` | Readiness or the latest fallback/failure reason, e.g. `ready`, `loading`, `not-registered` or disabled by the dev flag. |
| `parts`, `bytes` | Retained ready parts and current kernel-owned allocation bytes, including shared storage and pending build allocations. |
| `budgetBytes` | Configured memory budget; default 150 MiB. |
| `usedBytes` | Booked usage including the initial instance footprint, live allocations, remaining build reservations and the shared cache, counted once. |
| `committedBytes` | WASM linear-memory size; freeing allocations does not shrink it. |
| `cacheBytes` | Allocated shared query-cache payload, already included in `bytes` and `usedBytes`. |
| `declines` | Cumulative provider acquisition declines. |
| `declinesByReason` | Counts by `budget`, `geometry`, `rate`, `oom`, `disposed` and `build`. |
| `pendingBuilds` | Active jobs plus deferred part requests awaiting admission. |
| `budgetExhausted` | Sticky allocation-failure flag; freeing memory does not clear it. A normal budget decline does not set it. |
| `longestMainThreadMs` | Largest recorded synchronous upload/build/admission time summed over a collision tick; outside ticks, each timed section stands alone. |
| `fallbacks` | Port fallback counter, including pairs answered by TS while builds are pending; not a count of all TS queries. |
| `buildMs` | Cumulative geometry/part build time in milliseconds. |
| `cachedParts`, `cachedBytes`, `evictions` | Unowned cached parts, estimated reclaimable bytes and LRU part removals. |

Without a provider, memory and provider counters report zero and
`budgetExhausted` is false. See [Collision kernel (commercial)](doc-webviewer.md#collision-kernel-commercial)
for dev flags and the shared 4 ms build budget per collision tick.

## Tool domains

Read-only domain queries run through `web_query("<id>", args)`, model/simulation changes through `web_execute`; `web_commands(query)` lists ids with their `door`.

Names follow `web_<domain>_<action>`:

| Domain | Tools | Purpose |
|--------|-------|---------|
| (root) | `web_status`, `web_logs`, `web_errors`, `web_help`, `web_describe`, `web_measure`, `web_ping` | Orientation, console logs, alarms, guides; `web_status` is lean by default (connection, model, mode, counts, `sim`, `problems`, `placements`) — `detail:"render"` adds render / bake / cache / features; `web_logs` returns info and above unless `level` asks for debug, filtered by `category` (comma list) and `since` (seconds back); `web_measure` = distances/gaps BETWEEN parts; `web_ping` is the timer-free liveness probe to reach for when other tools time out |
| (root, commands) | `web_commands`, `web_query`, `web_execute`, `web_batch` | **The reduced command interface (plan-641).** `web_commands` lists every command of the registry (id, argsSchema, readOnly, door, `macro`, available); `web_execute` runs one by id, `web_batch` several in order — the same rule, refusal and undo step as the editor button. New modelling capabilities arrive as commands here, not as new tools |
| `macro` | `web_macro_record_start/_stop/_list/_get/_annotate/_save/_import/_assert/_replay/_status/_cancel` | Record your model changes (with `_reason` / `_source` / `_confidence`) as a macro that rides inside the GLB and replays in any session; replay is a job (`jobId` → `_status`, `_cancel`). `_assert` adds a geometry assertion line (`gap` / `contact` + expectation) that every replay measures. `_import` takes a macro from the project folder or inline JSON into another document. See *Commands and macros* below and `web_help(commands)` |
| `check` | `web_check_gap`, `web_check_contact` | Mesh-exact minimum gap in mm between two nodes (not AABB), optionally in a POSE of drive positions (`{"Cell/Cylinder": 5}`) that is set and restored around the measurement without touching any drive state. Answers `gapMm`, `contact` (≤ `toleranceMm`, default 0.1), `overlap`, `contained`; a pose needs the runtime tree (`pose-requires-runtime` in the editor), couplings other than `Drive_Gear` must be posed explicitly (`pose-dependency-unsupported`), more than 200 000 triangles → `too-complex` |
| `part` | `web_query("part.lookup", {"name":"DFM-6-5"})` | The shipped part library (`knowledge/parts.json`, generic rules from public type codes): family, size and stroke from the type number, motion kind, moving / fixed sub-part name patterns (`(K)` / `(Z)`), reference-point hint and a `source` to cite as `_source`. No match = empty list — never a guess |
| `node` | `web_node_find`, `web_node_tree`, `web_node_bounds`, `web_node_shape` | Scene-graph search, structure, measurement — the source of the node paths all other tools take; `_shape` gives PCA shape class + functional (rotation) axis |
| `component` | `web_component_get`, `_get_all`, `_list`, `_schema`, `web_execute("component.setFields", args)` | Read/write component config (rv_extras); `_schema` = a type's fields + authoring rules, read it before `editor.addComponent` |
| `view` | `web_execute("view.isolate", args)`, `web_execute("view.sourceMarkers", args)`, `view.renderMode`, `web_view_sweep`, `web_view_ortho` | De-clutter, overlays, shading and the two multi-view captures; `_render_mode` switches simple (unlit — cheapest, use it for captures of heavy scenes) / default (shaded) / toon, the same switch as the toolbar pill and the Visual tab (current value: `web_status({detail:"render"}).renderMode`); `_sweep` returns ONE contact sheet of 4–8 views around a part plus a note per view — understanding an unknown assembly in a single call |
| `camera` | `web_camera_get`, `_set`, `_focus`, `_orbit`, `_projection`, `_fly` | Drive the AGENT camera — the agent's own camera body, not moved by the user navigating and never moving the user viewport unless it is attached — incl. perspective/iso switch; `_fly` moves RELATIVE (forward/right/up in metres, yaw/pitch in degrees, `ground=true` to walk) — use it to travel THROUGH a long line, where orbiting a fixed point is the wrong metaphor |
| `select` | `web_select`, `web_selection_get`, `web_select_similar` | Selection = same highlights/panels as user clicks |
| `screenshot` | `web_screenshot`, `_burst`, `_analyze` | Single frame, motion montage, 4-view shape analysis; for labelled markers use `web_eye` with channels=idmask |
| `drive`/`signal`/`sensor` | `web_query("drive.list", {})`, `drive.jog/_stop/_speed_override`, `web_signal_list/_status/_set_bool/_set_float`, `web_query("sensor.list", {})` | Runtime actuation & diagnosis |
| `connect` | `web_execute("connect.configLoad", {"document":"id"})`, `web_execute("connect.interfaceCreate", {"document":"id","interface":{"type":"MQTT","enabled":false},"destination":"project"})` | Load the model's linked CONNECT file or create an interface. An unbound model returns `destination-required` without mutation; choose `project` or `gateway` explicitly. Replacing another model's gateway-only set returns `replace-required`; re-dispatch with `replaceGatewayConfig:true` after confirmation. Omitting `interface` saves/prepares the configuration without adding an interface. These lifecycle actions do not add history or macro steps. |
| `connect` (write seat) | `web_execute("connect.writeSeatTakeover", {"projectId":"p","documentId":"d"})` (both arguments optional) | Moves CONNECT's write seat to THIS browser tab; the previous holder becomes read-only and is notified. Use only when the user asked for it. Class: `destructive`; no history or macro step. |
| `signal` (binding) | `web_query("signal.bindingsList", {})`, `web_query("signal.sourcesList", {})`, `signal.bind`, `signal.unbind`, `web_execute("signal.automapApply", {"interfaceId":"S7"})` | Wire an external PLC to the model — see *Bind a PLC to a model* below; `signal.automapApply` puts the model's own PLC signals onto a CONNECT S7 / PLCSIM Advanced interface (`web_help(plc)`) |
| `signal` (trace) / `debug` | `web_execute("signal.trace.start", {"signals":["Conv*_Run","Step"],"maxSec":60})`, `web_query("signal.trace.result", {"since":0,"limit":100})`, `signal.trace.stop`, `web_execute("debug.setCategories", {"categories":["drive"],"durationSec":120})`, `web_query("debug.categories", {})` | Observation only (plan-2467): trace chosen signals — exact names or `*` patterns (≤ 20 matches each) — and read entries `{signal, old, value, source, writer, sim, wall}` (`source`: simulation / plc-connect / forced / fault / ui / script / mcp / replay / unknown; ring of 2000, `dropped` counts the rest; `nextSince` → `since`); switch rv-debug categories (read with `web_logs`), optionally reverting after `durationSec`. No history or macro step; `start`/`stop`/`setCategories` are class `edit`, the reads `read`. An HMI pill shows a running trace; a click stops it |
| `signalConnector` | `web_query("signalConnector.list", {})`, `signalConnector.setMode`, `signalConnector.createBits` | Model connectors that couple one source signal to one target signal with a conversion (plan-2227): `list` reads every connector (address, Mode, active slots with signal name and current value, problem codes; `path` filters a subtree); `setMode` changes the Mode AND clears the slots it does not use in one undo step (`editor.setField` on `Mode` runs the same); `createBits` creates child nodes `Bit00…` with one `BitFromWord` / `BitToWord` connector each, one undo step. Both edits need the asset editor |
| `sim` | `sim.playPause`, `sim.reset`, `web_query("sim.clock.get", {})`, `web_query("transport.status", {})`, `web_query("logic.flow", {})` | Simulation control & material flow; `transport.status` answers compact rows by default (per MU `id`, `name`, `state`, `surface`, `position`, `speed`; `mus[]` cut at `limit`, default 100, rest in `musOmitted`), `{"verbose":true}` the full objects with world boxes; `sim.clock.get` reads the clock state: mode, pause, `simTime`, `fixedStepCount` and the effective `factor` from the state (speed override 0..100, DES `animated` 1 / `hybrid` multiplier / `step` 0 / `fastforward` null), in DES also the render clock, end time and the clamp report (`clampedAt`, `clampCounts`) |
| `trace` | `web_query("trace.top", {})`, `web_execute("trace.set", {})` | Congestion trace along the path network (plan-629): `trace.top` lists the N highest 2 m buckets of `view=blocked` (stands although it wants to move) or `utilization` (occupied) as a share of SIM time in `range=window` (`windowSec` 3600 = last hour, default, or 86400 = last day) or `start` (total since reset); `trace.set` switches the two Display-panel bands and the range. Deterministic: DES FastForward = Animated |
| `mu` | `mu.delete`, `mu.move` | Commissioning: take a workpiece carrier off the line or set it onto another transport surface, also while paused (id = `web_query("transport.status", {})` `mus[].id`) |
| `robot` | `web_query("ik.robot.list", {})`, `web_query("ik.robot.chain", {})`, `web_query("ik.robot.state", {})`, `web_query("ik.robot.verifyFk", {})`, `web_query("ik.robot.rigDiagnose", {"path":"Cell/Robot"})`, `ik.robot.rig`, `ik.path.create`, `web_query("ik.path.inspect", {})`, `ik.target.add`, `ik.target.set`, `ik.target.remove`, `ik.target.reorder`, `ik.target.solve` | Six-axis robot IK and four-axis SCARA. Chain/state queries inspect the live rig; `ik.robot.verifyFk` measures it against the scene (`positionErrorMm`, `orientationErrorDeg`, `toolLengthM`). `ik.robot.rigDiagnose` derives the chain without writing; `ik.robot.rig` writes the complete rig and reads it back. Six-axis wrist type and OPW geometry are measured, with per-value provenance (`measured` / `measured-zero` / `inferred`), `exact` / `seed-only` confidence and `unrepresentableOffsetMm`; SCARA reports its serial chain instead of OPW. `RobotIK` / `IKPath` / `IKTarget` are created through this workflow, not `editor.addComponent`. `ik.path.create` stores an explicit robot-address reference on a project-owned path; target commands maintain and solve its ordered waypoints. Pose and feasible axis values are written together; unreachable poses create/move nothing unless `allowUnreachable` stores an empty `AxisPos` (Problems: `robot-ik-target-no-angles`). Path/target authoring uses the planner document and refuses inside the asset editor. Use `web_execute` / `web_batch` for writes and `web_query` for reads. `ik.program.export` re-solves without modifying the path and exports vendor programs for **6R only**, through the same command as the inspector download. See *Robot rigging and project paths* below and `web_help("robot")`. |
| `collision` | `web_execute("collision.watch", args)`, `web_query("collision.status", {})`, `web_query("collision.derived", {})`, `web_execute("collision.reset", {})` | Session watches, body/latched-pair status and reset; Commercial Automatic adds derived candidates and reason counts. Watches/reset do not save model data; authored mode/tolerances use `scene.setCollisionPairs` / `scene.setCollisionStartTolerance` |
| `group` | `web_query("group.list", {})`, `web_execute("group.setVisible", args)`, `web_execute("group.setListed", args)` | The Display panel's Groups list as the panel sees it: registry rows with `kinematic` and `listed` (false = hidden by the persisted exclusion filter — the "I do not see my group" case); show/hide a group like the eye; add/remove a group from the exclusion filter |
| `mode` | `web_execute("workspace.setMode", {"mode":"planner"})` | Switch workspace: hmi / planner / des |
| `layout` | `layout.place/_move/_remove`, `web_query("layout.list", {})`, `web_query("layout.snapList", {"id":"conveyor-1"})`, `web_query("layout.snapSuggest", {"targetId":"conveyor-1"})`, `layout.snapAttach` | Build layouts (planner mode) |
| `catalog` | `web_query("library.catalogList", {})`, `web_query("library.catalogDescribe", {"catalogId":"conveyor"})` | THE one list of placeable parts (plan-655): the documents of the open project (`source: "project"`, catalogId = the documentId; an old `project:<path>` is still accepted as a lookup with a `deprecation` hint, plan-780), the documents of its direct library projects (`source: "library"` with `libraryProjectId` and `documentId`, plan-778) and entries of external catalogs (`source: "catalog"`); filter with `source` (`project`, `library`, `library-projects/<id>`, `catalog`) / `query`. Every kind goes into `layout.place` and `layout.snapAttach` |
| `library` | `web_query("library.list", {})`, `library.attach`, `library.detach`, `library.grant`, `library.locate`, `library.migrate` | The libraries of the open project — `project.json.libraries[]`, travelling with the project (plan-778). A library is another PROJECT named by its project id: `web_execute("library.attach", {"projectId":"prj_realvirtual_library"})` (the standard realvirtual library), `library.detach {projectId}` (its placements stay and show as missing until it is attached again). `library.list` returns the URL catalogs plus `libraryProjects` rows (`projectId`, `label`, `scope` direct/transitive — only direct ones are placeable —, `state` ready/pending/locked/unknown/error, `neededBy`, `hint`, `repair`). External catalogs still attach by `url` (loaded first; a 404 is reported, nothing written). The legacy URL `/library/catalog.json` is a shim: attach/detach map it to `prj_realvirtual_library`, and a manifest still listing it reads as that library. `library.grant` / `library.locate` / `library.migrate` are the Problems panel's repair clicks — folder access needs the user's click. Parts are placed with their canonical document ids (`pallethandling-rollconveyor-2m`; old `realvirtual-library-…-glb` ids still resolve as aliases) and `layout.place(…, libraryProjectId)`; see `web_help("layout")` |
| `document` | `web_document_list`, `web_document_open`, `web_document_save`, `web_execute("document.create", args)`, `web_execute("document.newDraft", {})`, `web_execute("document.rename", args)`, `web_execute("document.move", args)`, `web_execute("document.delete", args)` | **THE document family.** Asset = document = model — one concept, the GLB document of the open project; `scenes/`, `models/`, `library/` are storage places, not types — a row says `folder` (its first path segment, `""` at the root) and nothing else; the deprecated `section` alias is gone since plan-744. `_list` is the one list (every GLB the project owns with sizes, plus the read-only built-in SOURCES and, under `published`, the dev-only documents no delivered channel ships); `_open` loads any of them into the viewport; `_save`/`_new` write; `_update` deletes/renames saved custom documents. `document.newDraft` (UI: "+" below the logo and "New document" in Projects) creates an empty document in `Drafts/` of the Browser project, switching to it if another project is open, opens it in the asset editor when available (otherwise in the usual workspace mode) and returns `{documentId, projectId, path, name}` (class `file`, no history or macro step) |
| `project` | `web_project_list`, `web_project_open`, `web_project_tree`, `web_project_folder`, `web_execute("project.regenerateThumbnails", {"projectId":"prj_…"})`, `web_execute("project.regenerateDocumentThumbnails", {"projectId":"prj_…","documentIds":["…"]})` | `_list` reports each row's manifest `kind` (or null); optional `kind` (`library`, `customer`, `demo`, `internal`, or `none`) filters the list. It enumerates the LINKED PROJECTS of that browser (the dashboard's Projects section, plan-743) and says which one is open — it never raises a permission prompt, so a row whose grant lapsed is listed and only `_open` reports it. Which project the project-relative paths (`cad/`, `library/`, `knowledge/`, `models/`) resolve against; `_open` switches IN PLACE, so the bridge connection survives. `_tree` navigates the project's folder/document tree exactly as the dashboard shows it; `_folder` creates/renames/moves folders through the same tree verdicts, so document ids never change and references keep resolving. `project.regenerateThumbnails` (plan-776 #20, the project row's ⋮ "Regenerate thumbnails") re-renders the thumbnail of EVERY document of a writable project through the save path — each document opened in the viewer, placed references materialised, the one writer; it runs as a job, opens a linked folder first (a lapsed grant needs a user gesture, so from MCP open the project before), refuses a read-only project or unsaved work, and answers `{total, processed, written, failed[{documentId,name,reason}], cancelled}`. `project.regenerateDocumentThumbnails` (plan-2355; document card/tree/detail/folder/multi-selection menus) does the same for the listed manifest row ids only (class `edit`, 1..500 ids, an unknown or non-string id is refused by name before anything runs, for an unopened linked project without switching the open one); when the only id is the open, clean document outside the editor it renders in place without a reload, and an open dirty document is refused |
| `scene` | `web_scene_query` | READ-ONLY JS expression over a frozen scene snapshot — the escape hatch for geometry/material questions no dedicated tool answers. (The old `web_scene_new/_save/_export` document verbs are retired: they are `web_execute("document.create", {})/_save` and `web_query("layout.export", {})` now) |
| `editor` | `web_editor_open/close/save/descend/back/status/test_start/test_stop/verify_drive`, `web_commands("editor")`, `web_commands("mechanism")` | Asset Editor: op-logged GLB authoring — lifecycle, transforms, pivots, kinematics, materials, `_kinematize`, `_materialize`, `_verify_drive`, `_shortcut` (keyboard chords: "S>I", "K", "H", …) |
| `des`/`plc` | `web_query("des.status", {})`, `web_query("plc.status", {})`, `web_execute("des.step", args)`, `web_execute("plc.deploy", args)` | Event simulation / virtual PLC (the virtual PLC is Commercial, not internal-only) |
| `knowledge` | `knowledge.set`, `web_query("knowledge.get", {"path":"Cell/Axis"})`, `web_query("knowledge.list", {})` | Your memory of this machine, one Markdown note per node, stored inside the GLB — see *Remember what you worked out* below |
| `export` | `web_export_usd` | The open document as OpenUSD with every `realvirtual` extra 1:1 as `customData.realvirtual` in an own sublayer (plan-764). `mode=standalone` writes a `.usdz` (root → `<name>.rv.usda` → `model.usda` geometry), `mode=overlay` a bare `.rv.usda` on the prim paths of the USD the document was imported from. The file goes to `exports/` in the open project; the answer reports path, size, prim counts and `referencesWithoutGeometry` (placements stay references and are written as empty prims). Commercial — a public build answers `usd-export-unavailable` |
| `import` | `web_query("document.usdExtrasPreview", args)`, `web_execute("document.usdExtrasCommit", args)` | The open document takes the `realvirtual` extras back from a USD file in the project (`.usdz` / `.usda` / `.rv.usda`, plan-764) in two steps: `web_query("document.usdExtrasPreview", {"path":"Machine.usda"})` reads, guards and matches (`rvNodePath` → unique `NodeId` → USD prim path) and CHANGES NOTHING — it returns `previewToken`, `matched`, `unmatchedPrims`, `ambiguous`, `extrasLost` and `blocked`; `web_execute("document.usdExtrasCommit", {previewToken, acceptExtrasLoss?, confirmExtrasLost?})` replaces the document file through the replace sequence (lock, unsaved-changes check, revision, reload). `acceptExtrasLoss` overrides only `extras-wipe` (the file carries no realvirtual data at all), `confirmExtrasLost` confirms the listed losses; `ambiguous` and unsaved changes are never overridden. `reloadSkipped: document-switched` = written, but another document was opened meanwhile — open it to see the result. Commercial, like `web_export_usd` |
| `link` | `web_query("link.compose", {})` | Hand out a URL instead of just opening things: with no arguments it snapshots what is open (document/model + active mode + option) into a shareable deep link; with arguments it validates each against the live catalogues and composes one. Read-only, mints no share, and copies nothing from the current address bar — access keys never leak into a composed link |

`drive.list` returns each drive's `name`, registry `path` and node `address`.
Pass a unique name, a registry/authored path, or an address (`#id`, `p#id`,
`p/b#id`) as `name` to `drive.jog` / `drive.stop`. An ambiguous name or partial
path is refused with `kind: "disabled"`, `details.code: "ambiguous-path"` and up
to ten sorted `details.candidates` containing `path` and `address`; choose one
of these targets. An axis held by another controller is also refused with its
owner in the reason. For IK target editing, deselect the robot before jogging.
These refusals have the same reason as the inspector's disabled action. MCP
Jog/Stop feedback follows the drive without selecting it or claiming its axes.
Nodes without registered identity have a null `address`; use their `path`.

### Robot rigging and project paths

`ik.robot.rig` accepts 6R robots and SCARA chains R,R,P,R / R,R,R,P / P,R,R,R
(R = rotary degrees, P = linear physical mm; all SCARA axes parallel).
SCARA controls position and yaw; tilt reports `orientation not controllable`.
Other four-/five-axis kinematics are refused. SCARA uses the chain solver;
`WristType` and Pieper apply to six-axis robots. Program export supports 6R only.

The OPW frame adapter is measured from the joint chain, supports any base-axis
direction and signed parameters, and is verified by FK. Inspect `opwFrame` for
`OPW frame: adapter verified ...` plus maximum errors or a rejection reason.
It supplies runtime geometry without changing stored Unity OPW fields. Legacy
`ksqr` compensation applies only at the solver boundary (core fix: plan-2309).
Every Pieper solution passes a chain FK check below **0.1 mm / 0.1 deg**, including
singular poses and legacy fallback. `RobotIK.TcpOrientationSource` defaults to
`Flange` (Unity flange orientation, `ToolOffset` in the target frame); web rigs
write `TcpNode`. This choice affects Pieper only; cobot solving always uses the
TCP node. The chain includes `Drive.Offset`; solved/stored values are drive
commands. Rotary values use the nearest feasible whole-turn representation to
the reference pose; linear values are checked directly. No feasible vector means
atomic refusal before changing drives or storing angles.

Rigs never reside on the document root. A root request selects the single
suitable top node; the asset editor can group top nodes transactionally,
otherwise it refuses and asks for grouping. Editor derivation reads logical
kinematic parents from group integration / `KinematicParentEnable` without
changing the authored hierarchy.

`ik.path.create` separates binding (`robotPath`, a typed path or address) from
storage (`parentPath`, an owned project parent). Omit `robotPath` only when one
robot is unambiguous. For a placed robot the default path location is beside its
outermost placement; for an owned robot it remains under the robot node. For example:
`web_execute("ik.path.create", {"robotPath":"Cell/Robot","parentPath":"Cell/Programs","name":"Program1"})`.
The existing `Cell/Programs` node owns the path; `IKPath.RobotIK` stores a
`ComponentReference` with `address` and `componentType:"RobotIK"`, never a path
string. An explicit reference wins; only an empty field inherits an ancestor
robot. An unresolved explicit reference stays unresolved. Library-robot paths
live in the project. Creating path/target nodes inside placed content is refused
before an op is recorded (B16). Use the returned path for subsequent target calls.

`Kinematic.Parent` has no effect across placements. Each document is baked separately.
Use the flange socket declared in `RobotIK.ToolSocket` to mount a tool on a placed robot.
See **Tool on a placed robot** in `web_help("robot")` for attach, replace and detach calls.

`web_query(command="ik.robot.state", args={"path":"Cell/Robot"})` includes
`tcpSource: "tool" | "tcp" | "flange"` and `toolAddress`. For `tool`, the
address identifies the socket hosting the active tool (for example
`robot-a#socket`); otherwise it is `null`. The Commercial `robot-tool-tcp`
feature derives the TCP from the attached tool's single `robottcp` port, then
falls back to the authored `RobotIK.TCP`, then the flange. Without that feature,
the same fields report `tcp` or `flange`. The runtime tool change adds
`flangeState: "default" | "empty" | "coupled"`, `coupledToolAddress` (the
taken tool's origin socket, otherwise `null`) and `releasedTools`
(`[{toolAddress, seatAddress}]`: each tool this robot put down and the seat
it now sits in). These are runtime readouts, never stored. `RobotIK.ToolSocket` is authored as a
same-file `AssetSocket` component reference in the robot document. The active
TCP is runtime state and is never written to `RobotIK.TCP` or `AssetOverrides`.

With the development gate `robot.namedTcps` and the Commercial provider,
`ik.robot.state` also returns `activeTcp` (name, address, selection),
`availableTcps` (name, address and `default` per candidate) and `tcpFindings` (diagnostic codes).
Only the initial choice, `AssetSocket.ActiveTcp`, is stored alongside the tool assignment.

Pass the robot's `path` and check `tcpChangeAllowed` and `tcpChangeRefusal`. A pending authored change sets `tcpChangePending` until standstill.
Use `ik.robot.selectTcp` (sim) with `{"path":"Station/Robot","tcp":"Driver"}` at standstill. For duplicate names, pass the exact address from `availableTcps` as `tcp`. The selection applies to this robot only and is lost on reset or reload.

### Runtime tool changes

The Commercial `robot-tool-change` feature (released 2026-12-10) uses the
`robot.toolSocket` release gate. `ToolSeat` belongs on a storage `AssetSocket`;
its `Robot` binds the permitted robot. `IKTarget.ToolChange` (`None`, `Release`,
`Take`) and `ToolSeat` request the action at arrival, before SetSignal and
waits. Optional `ExpectedTool` names the tool's **origin socket address** and
is checked before motion, including when `ToolChange` is `None`. A parked
tool keeps this identity; `releasedTools[].seatAddress` identifies its current
seat separately. These runtime readouts are not document writes.

A refusal emits a path run event `held` with `reason` and a Problems entry;
`RVIKPath.toolChangeFailure` exposes the current hold to runtime consumers.
There is no automatic retry: correct the cause and restart the path or reset.
Seat-signal refusals report Problems and require a fresh rising edge.

| Reason | Meaning |
|---|---|
| `tool-change-unavailable` | Feature/port or release gate unavailable. |
| `tool-change-des-unsupported` | Tool change requested in DES (stage A). |
| `tool-change-flange-occupied` | Take while the flange already holds a tool. |
| `tool-change-storage-occupied` | Release into an occupied seat. |
| `tool-change-storage-empty` | Take from an empty seat, or Release with an empty flange. |
| `tool-change-in-motion` | A robot axis is running, jogging or commanded this tick. |
| `tool-change-not-at-storage` | Flange-to-seat position distance exceeds ToleranceMm. |
| `tool-change-invalid-tool` | Invalid seat/robot binding, request, tolerance or ownership; or a change point combined with Pick/Place/PickAndPlace. |
| `tool-change-unexpected-tool` | ExpectedTool mismatches or cannot be resolved; checked before axis dispatch. |
| `tool-change-no-solution` | After a tool revision, no IK solution in the taught elbow/wrist configuration or no solver. |

Subsequent PTP points after a tool revision solve the pose with the taught
`AxisPos` as configuration reference; the authored angles remain unchanged.
Changes disable blending. `ToolSeat.SignalRelease`/`SignalTake` consume
PLCOutputBool rising edges; `SignalOccupied` publishes PLCInputBool feedback
after the tick. Held values on load/reset/reconnect reapply are baselines.
If both edges arrive on one seat in a tick, Release precedes Take and only
the final occupancy is published. Stop/pause keeps coupling; Reset restores
the authored arrangement. Changes in DES/RobotHandling are unsupported in
stage A; snapshots of paths with tool-change state refuse with
`TOOL_CHANGE_SNAPSHOT_UNSUPPORTED`. Program export refuses included paths
containing change points with `EXPORT_TOOL_CHANGE_UNSUPPORTED` and no partial
instructions.

### Robot program export

Robot program export runs locally in the browser, with no cloud service.
Use `web_query(command="ik.program.export", args={"vendor":"ur-script","pathPath":"Cell/Program1","source":"path","interface":"ur-cell","frameMode":"feature","download":false})`.
`ik.program.export` is read-only; it creates no document operations, history or
macro entries. The window is available through the robot hover menu's **Export
program**, or `ui.panel.open` with `panelId:"robot-program-export"` and an explicit
IKPath occurrence address. The inspector also downloads through this command.
The window shows every registered vendor, its options, full warnings and any
refusal. `source:"path"` is the default and only offered source; recording is
unavailable. Unknown/unregistered vendors return unavailable and the current
vendor catalogue with option metadata, without loading a formatter.

| Vendor id | Edition and output | Options and frame behavior |
|---|---|---|
| `abb-rapid` | Public core, `.mod` | `snapToPredefined:true`; tooldata/wobjdata, tool0/wobj0 fallback |
| `sew-srlprg` | Public core, `.srlprg` | `kinematicNumber:1`, `motionSet:1`, `realVarBaseIndex:10`, `coordinateSystem:"Base"`; frame targets converted to base |
| `ur-script` | Commercial, `.script` | `frameMode:"feature"` uses pose_trans, `"baked"` uses equivalent base targets; `jointSpeedAt100:180` deg/s (1..360), `jointAccel:1.4` rad/s², `linSpeed:0.5` m/s, `linAccel:1.2` m/s², `blendClamp:0.5` (0..0.5). Instruction dynamics take precedence; checked tool pose supplies set_tcp |
| `kuka-krl` | Commercial, `.src` + `.dat` | `toolId:1`, `baseId:1`, `emitHomeAtStart:true`; numbered frame uses BASE_DATA[n], unnumbered uses inline `$BASE`; baseId is the no-frame fallback |
| `wandelbots-nova` | Commercial, `.py` | Base-converted targets; adapt controller/manufacturer, TCP and IO keys; waits are comments only |
| `fanuc-ls` | Commercial, `.ls` | `uFrame:0`, `uTool:1`; numbered frame uses UFRAME_NUM=n, unnumbered uses base targets, UFRAME_NUM=0 and a comment, without PR writes |

Common options: `axisBased:true` for joint PTP targets (false for Cartesian),
`includeLinkedPaths:false`, `download:false`, and `interface` as a CONNECT config
id. Multiple robot interfaces require an explicit selection; refusal lists their
ids. CONNECT resolves internal signal addresses to external names and configured
protocol numbers, never numbers from model fields: UR do0/di0 are zero-based,
KUKA out1/in1 are one-based, FANUC uses doN/diN. Missing, incomplete or unreachable
mappings produce placeholders and warnings. Inspect `files`, `warnings`,
`disclaimer` and `refusal.message`; a warning can read
`CONNECT IO configuration is absent; unresolved signals use placeholders.`

Limits: six rotary axes only; SCARA, five/seven-axis chains and rails are refused.
Frames use the shared full rigid-transform conversion. Dwells, input waits and
outputs at a target prevent blending there. FANUC CNT approximates a blend
distance in mm; J2/J3 coupling is uncorrected. KUKA, NOVA and FANUC are **ported
from Unity, parity not verified**; no controller run check exists for KUKA or
FANUC. NOVA waits are comments only. Output is a template to review and verify.
For an active attached tool (`tcpSource:"tool"`), the program's measured
`ToolPose` includes the physical flange-to-tool-TCP frame. One warning with
the prefix `EXPORT_TOOL_TCP_DERIVED` explains that the legacy `ToolOffsetMm`
comment still contains the robot's own offset and asks to check the tool frame
on the controller. If measurement cannot be verified, the warning says so.
Details and examples: `web_help("robot")`.

### Full roster

The table above says what each domain is FOR; the one below is the complete inventory, generated
from the decorators so it cannot fall behind the code. Parameters per tool: `web_help(topic)`.

<!-- BEGIN GENERATED: tool-domains — do not edit; run `npm run gen:mcp-docs` -->
_73 tools across 20 domains, generated from the @McpTool decorators — do not edit by hand. Purpose and workflow live in the prose above and in `web_help(topic)`._

| Domain | # | Tools |
|--------|---|-------|
| `(root)` | 10 | `web_batch`, `web_commands`, `web_describe`, `web_errors`, `web_execute`, `web_help`, `web_logs`, `web_measure`, `web_ping`, `web_status` |
| `camera` | 7 | `web_camera_fly`, `web_camera_focus`, `web_camera_get`, `web_camera_orbit`, `web_camera_projection`, `web_camera_set`, `web_camera_view` |
| `check` | 2 | `web_check_contact`, `web_check_gap` |
| `component` | 4 | `web_component_get`, `web_component_get_all`, `web_component_list`, `web_component_schema` |
| `document` | 3 | `web_document_list`, `web_document_open`, `web_document_save` |
| `editor` | 12 | `web_editor_back`, `web_editor_close`, `web_editor_descend`, `web_editor_open`, `web_editor_parametric_define`, `web_editor_parametric_inspect`, `web_editor_parametric_set`, `web_editor_save`, `web_editor_status`, `web_editor_test_start`, `web_editor_test_stop`, `web_editor_verify_drive` |
| `export` | 1 | `web_export_usd` |
| `eye` | 1 | `web_eye` |
| `layout` | 1 | `web_layout_timings` |
| `macro` | 11 | `web_macro_annotate`, `web_macro_assert`, `web_macro_cancel`, `web_macro_get`, `web_macro_import`, `web_macro_list`, `web_macro_record_start`, `web_macro_record_stop`, `web_macro_replay`, `web_macro_save`, `web_macro_status` |
| `node` | 4 | `web_node_bounds`, `web_node_find`, `web_node_shape`, `web_node_tree` |
| `project` | 4 | `web_project_folder`, `web_project_list`, `web_project_open`, `web_project_tree` |
| `query` | 1 | `web_query` |
| `record` | 1 | `web_record_video` |
| `scene` | 1 | `web_scene_query` |
| `screenshot` | 3 | `web_screenshot`, `web_screenshot_analyze`, `web_screenshot_burst` |
| `select` | 2 | `web_select`, `web_select_similar` |
| `selection` | 1 | `web_selection_get` |
| `signal` | 2 | `web_signal_list`, `web_signal_status` |
| `view` | 2 | `web_view_ortho`, `web_view_sweep` |
<!-- END GENERATED: tool-domains -->

## Agent eye — you have your own camera

You do not share the operator's viewport. You have a **camera body of your own**: a pose
(position, target, fov, aspect, projection) that only your tools move, drawn in the scene as a
small wireframe cone labelled "AI" so a watching human can see where you are looking. Nothing a
person does with the mouse moves it, and nothing you do takes their view away.

- **Every `web_camera_*` call moves YOUR body**, instantly. Nothing is animated, so there is
  nothing to wait for: `durationMs` is accepted and ignored. FPV, camera-follow and XR no longer
  refuse these calls — those own the operator's viewport, which you no longer touch.
- **`web_eye` is your standard look.** One pose, one call, up to three ALIGNED channels:
  `beauty` (materials), `idmask` (flat identity colours + white crease edges + a colour→path
  legend), `xray` (look INSIDE a part — the subtree alone on black, translucent, every internal
  surface and crease drawn; `xrayColorBy="group"` swaps the single hue for the idmask's
  identity colours, so internal parts become nameable through the legend, at the cost of
  muddier overlaps). The renderer
  knows identity exactly — read it off the mask instead of inferring it from a beauty render.
  The mask's white lines are the visible crease edges of the parts under them, depth-tested, so
  they tell you the SHAPE of a group without leaving the frame that tells you its identity. For
  distances in metres use `web_measure` / `web_node_bounds`. `size` is the image HEIGHT,
  1024..2048: **1024** for work, **1568** for detail.
- **`guideOverlays=true`** adds the maintenance guide's step ARROWS to the `beauty` image (a separate pass
  after the AO composite). There are no step markers, and selection and alarm highlights stay out.
  It is gated (release gate `maintenance.authoringTools`): a closed gate answers
  `guideOverlays is not released in this build`. Drive the guide with `maintenance.*` first.
- **Set-of-Mark:** `labels=true` (the default) burns numbered markers into `idmask` only — `beauty`
  stays unannotated and is pixel-aligned with the mask, so a mark read off one locates the other —
  one per visible group, placed INSIDE the group's own area. The **sidecar** maps every number to
  a node path with its screen box, `coverage` (share of the frame, measured on the ID mask, so it
  is occlusion-correct) and depth range. That is how you turn a picture into paths you can act on.
- **Frames are YOUR `web_eye` image**, not the operator's canvas — read boxes off the sidecar;
  the centre of what you last rendered is the centre of that frame. Coverage in the sidecar,
  not a ray, is how you tell whether you are even looking at the part.
- **A human can ride along:** double-clicking the cone attaches their viewport to your pose
  (it follows with easing, the cone hides); their first drag, a bookmark, a preset or a focus
  double-click detaches again. That is their choice, never yours, and it changes nothing about
  what your tools do.
- **`web_screenshot` is the one exception: it is what the HUMAN sees** — their viewport, their
  canvas size, their open panels. Use it to answer "what is on the operator's screen"; use
  `web_eye` for everything else.
- **Both renderers capture.** Every capture tool (`web_eye`, `web_view_sweep`, `web_view_ortho`,
  `web_screenshot_burst/_annotated/_analyze`, `web_editor_verify_drive`) works on the classic
  WebGL renderer and on WebGPU (plan-763). Two reduced looks on WebGPU, flagged in the sidecar:
  the `beauty` channel and library thumbnails render without ambient occlusion. Video recording
  (`web_record_video`) still needs the classic renderer and says so.
- **Every image you ask for is visible to the human.** The *Agent Eye Monitor* (a badge beside
  the AI button, panel "Agent Eye") shows the last 12 captures as a filmstrip — the exact bytes
  your tool produced, idmask channels and Set-of-Mark numbers included, each cell labelled with
  the tool that made it. `web_screenshot` appears there too. A new capture opens the panel by
  itself, so assume an operator can see, and be asked about, every picture you take. A tool call
  that errors produces no cell. The panel says "produced for the agent" — it is not proof you
  received the image.

**Read-only vs write.** Looking is free; moving is gated. Read-only: `web_eye`,
`web_view_sweep`, `web_screenshot`, `web_screenshot_burst`,
`web_screenshot_analyze`, `web_camera_get`, `web_measure`, `web_node_shape`, `web_scene_query`.
Write: every `web_camera_*` that MOVES the body (a watching operator sees the cone jump),
`web_node_bounds` (it selects), `web_execute("view.isolate", {paths})` (it dims
the scene for everyone) and `web_editor_verify_drive` — that one drags the drive through its
range, which is a real change to the model, not a camera move.

## Hard rules

- **`AI_DISABLED:` means stop.** The user switched AI control off in that tab (*Settings ▸ AI*).
  Do not retry or enable it yourself; ask the user. An empty viewer tool list with CONNECT's own
  `web_status` reporting `aiEnabled: false` means the same.
- **An `unknown-param:` answer means you sent an argument the tool does not declare.** Nothing
  is dropped silently any more: the error names the allowed parameters — retry with one of
  them. `_`-prefixed meta arguments (`_reason` / `_source` / `_confidence`) are always accepted;
  the spellings `web_logs` `types` (→ `category`) and `web_signal_list` `name` / `pattern`
  (→ `filter`) are accepted as aliases.
- **Start with `web_describe`.** One read-only call gives the active mode, the open document
  (including `busy` and `nodeCount`), the selection, the runtime, which tool families are
  blocked and why, and the ONE recommended next action. Call it again whenever a result
  surprises you. It complements `web_help` — that stays the workflow guide.
- **Write results carry a `verified` block — read it.** It reports what actually changed,
  not what was requested. `noop: true` means the tool reported success and NOTHING
  observable happened: treat it as a failure the tool did not notice, not as success. For
  editor tools `changed` counts op kinds, which is how you tell "the group was named"
  (`setField×1`) from "its members actually moved" (`reparentNode×8`). `ambiguous: true`
  means another call overlapped on the same scope, so the change cannot be attributed to
  yours. A result with `error` never carries `verified`.
- **Node paths** come from `web_node_find` / `web_node_tree` — always pass full paths.
  **You pass PATHS, the file stores ADDRESSES.** Every path argument is resolved once through
  `findNodeForUser` (the runtime path, else the path as authored in the file, else the legacy
  three.js spelling; a guessed hit is warned about). What a write stores is the node's address
  (`#<NodeId>`, `<placement>#<id>` inside a placement), so a later rename or move does not break
  it. Results show the path; the signal-binding tools also carry the address next to it
  (`web_query("signal.bindingsList", {})` rows have `componentPath` AND `componentAddress`), and
  `signal.bind` accepts either. A path you got from a list tool works as input unchanged.
  Component reads show a stored reference in its stored form (`{ address }` in a web-saved file).
- **`runtime: true` / `chunk: true` mark a path you cannot write to.** The node tools report the
  literal three.js graph — the same rows the Hierarchy panel shows — so besides the document's own
  nodes you see lights, gizmos and overlays (`runtime`) and the baked geometry that carries the
  merged triangles of a boundary (`chunk`). Those have a computed path, not a registry entry:
  `web_node_bounds` measures them, nothing selects or edits them. On a baked model the individual
  CAD parts do not exist any more, so a colour/size search resolves per chunk; part-granular search
  needs the asset editor, which never bakes. A node that carried only a `Group` is gone as well
  (plan-755); the group's geometry sits under a **partition object** `<boundary>/<group key>`
  (static geometry: `<model root>/<group key>`, e.g. `…/MC01.13`, `…/A|B`), with its `chunk`
  meshes as children. That object IS a registered path — find, measure, select and isolate it —
  but it is synthetic (`userData._rvSynthetic`, rebuilt by every bake): the MCP tools do not
  flag it, so do not `web_execute("component.setFields", {path, type, props})` against it or store its path. `web_selection_get` says the same thing from the other
  side: `paths` is what the document addresses, `nodes[]` is everything that is selected.
- **`web_node_tree` starts at the MODEL ROOT** when you omit `root`, not at the raw Three.js
  scene (it falls back to the scene only when no model is loaded). Child paths are unchanged —
  `Robot/Base/Joint` is the same string either way — so only the root entry itself and the depth
  you reach per call differ from the pre-plan-715 behaviour. Pass `root` explicitly to start
  anywhere else, including runtime siblings such as the planner's `_layoutRoot`.
- **`locked: true` on a node means the model root.** It cannot be renamed, transformed, deleted,
  reparented or hidden: its name is the first segment of every node path and its pose is the
  asset origin. `editor.rename` / `editor.transform` / `editor.setVisible` answer
  with an error on it. Its components and metadata ARE editable (`web_execute("component.setFields", {path, type, props})`) — that is
  the intended way to attach asset-level data.
- **Units:** positions/sizes in meters; drive positions/limits in mm (linear) or degrees (rotary);
  rotations in degrees.
- **Mode gates:** `web_layout_*` needs planner mode (`web_execute("workspace.setMode", {mode:"planner"})`); `web_editor_*` needs the
  editor (`web_editor_open`, NOT `web_execute("workspace.setMode", {mode:"planner"})`). Tools return an actionable error otherwise.
- **Editor edits are op-logged:** every `web_editor_*` change is undoable (`editor.undo`)
  and shows live in the UI panels — iterate freely, verify with `web_editor_verify_drive`
  BEFORE `web_editor_save`. The log is ONE vocabulary (`RvOp`) over one document class, shared
  with scene edits, so undo/redo and the dirty state behave identically in both — a multi-step
  tool call is one `composite` op and therefore ONE undo step, never N.
- **`web_editor_save` reports what the file did to references** (plan-765): a successful save
  carries `references: { before, after, byField }` — unresolved references over the document in
  authored names (`before`) vs. over the tree exactly as written (`after`), `byField` = the
  increase per `Component.field`. `after - before > 0` means the file lost references (a
  `save-reference-loss` warning appears in the Problems panel too); the file is written either
  way. Absent on a no-op save. A save writes authored node names (`NL6:501`, never `NL6501_1`),
  and `editor.setField` on a reference field stores the authored spelling of a path that pins
  one node. A reference field (`LogicStep_DriveTo.drive`, `LogicStep_SetSignalBool.Signal`, any
  rv-ODT `ComponentReference`) takes the OBJECT form only —
  `{"type":"ComponentReference","path":"<node path>","componentType":"realvirtual.Drive"}` (or
  `address` instead of `path`), which is stored as the target's address; a bare string is refused
  with an error naming that form and no op is booked (plan-769 D22). `null` clears the field.
- **Ops queued during a base swap are dropped, not queued:** while a CAD re-import replaces the
  document's base, an edit is rejected outright — not applied and not recorded. Re-issue it
  after the import reports done rather than assuming it landed.
- **`web_editor_open` never continues the open SCENE — it opens an asset.** A human switching
  into the Editor while a saved scene is on screen keeps that scene's living document (one op
  log, one undo stack across the switch, plan-711). That path is a *transition*, and
  `web_editor_open` does not take it: it resolves an empty document or a library/project asset,
  and an explicit request always outranks what is on screen. So do not expect scene edits made
  with `web_execute("component.setFields", {path, type, props})` / `web_layout_*` to appear in the editor session you open, or editor
  edits to show up in the scene afterwards — they are two documents. Edit the scene with the
  scene tools and save it (`web_document_save`), or edit the asset in the editor and save it
  (`web_editor_save`); pick one per task rather than mixing them and assuming continuity.
- `layout.place` takes `y` as the height of the part origin (0 = ground); with `onto` it is
  ignored and the part rests on that placement's transport surface (rules: `web_help("layout")`).
- **Most write tools press the SAME button a human would.** Editor Quick Edit / Materials /
  Select ▸ / shortcuts, the Quick Edit **Mechanism** section (create, joint, anchors, axis, drive,
  bodies and mass, limits, jog, statics, fix), the planner (place, move, remove, snap-attach), the
  sim toolbar (play/pause, reset, speed) and the inspector actions (drive jog/stop, signal set)
  are views of one command each. So: an `{error}` from such a tool is word for word the tooltip the disabled
  button shows — the rule is the UI's, fix the precondition it names (select/pass the right
  object, open the planner) instead of retrying; a refusal changes nothing. On success the
  pressed button glows for ~3 s with an "AI" marker so the user sees what you touched, and the
  status pill names the action. Choose a pivot command directly, such as `web_execute("editor.pivotToObjectCenter", {path, targetPath})`.
  Keyboard actions likewise have command ids, such as `editor.hide` or `select.identical`;
  use `web_commands` to find their ids. Camera and selection gestures remain tools. Millimetre anchors use
  `web_execute("mechanism.setAnchor", …)`; paths and trajectories also use registry commands.

## Core workflows (details via web_help)

For component script authoring, declared state, timers and code checks, read `web_help("scripting")`.

- **Planner entry arrival** (plan-2321): the same result as the `?entry=planner` link: `web_project_open(project='workspace-default')` (browser project; refuses with unsaved work unless `force=true`), then `web_execute("document.create", {name, mintId:true})`, `web_mode_set('planner')`, `web_execute("library.attach", {projectId, hint})` and `web_execute("library.reveal", {projectId, documentId})`. `library.reveal` is view-only (no undo step, not recorded in macros), waits up to 15 s for the library to load and takes exact document ids only.

- **Commands and macros** (`web_help("commands")`, plan-641): `web_commands(query)` →
  `web_execute(command, args, _reason, _source, _confidence)` / `web_batch(steps)` → check →
  save. Give every model change a `_reason` and, where you have one, a `_source`
  (`parts:<id>`, `knowledge:<node>`, `customer:<who>/<date>`). To make a change round
  repeatable: `web_macro_record_start(name)` → your commands → `web_macro_record_stop()` →
  `web_editor_save` (the macro is embedded in the GLB; `web_macro_save` also writes
  `macros/<name>.macro.json`; `web_macro_import(source | json)` takes such a file — or the
  macro inline, without a project folder — into another open document, e.g. a fresh copy to
  replay on; `web_macro_list(files=true)` shows the files not yet imported). Only `macro: true` commands are recorded, with RESOLVED args
  (selection → explicit paths). Undo / redo / a manual edit / a document switch ends the
  recording in a controlled way (`recording-interrupted`). Replay: `web_macro_replay(name,
  dryRun=true)` first, then without `dryRun` → `jobId` → `web_macro_status(jobId)`; failed lines
  land in the Problems panel as `macro-step-failed`, commercial-only lines answer
  `requires-commercial`. Modelling commands beyond the aliases: `editor.clone` (deep copy,
  new name in `created`), `editor.materialDefine` (named PBR material), `editor.reorder`
  (sibling index) — via `web_execute` only.
- **Find parts by meaning** (plan-788, asset editor, needs CONNECT with the part-embedding
  models): `web_execute("editor.partCatalog", {on:true, depth})` lays the parts out →
  `web_execute("editor.partCatalogAnalyze", {})` embeds every unique part (6 views each, GPU; a
  few minutes for ~300 parts, returns a `jobId`) → `web_query("editor.partCatalogSearch",
  {text:"hinge", topK, tolerance})` or `web_query("editor.partCatalogSimilar", {path})` return
  ranked parts with `hit`, `copies` and the member node paths of every copy (the hits are packed
  into one patch on the floor and the camera flies to it). `web_execute("editor.partCatalogClusters",
  {view:"groups"|"tree"|"off", level})` groups the analysed parts by shape similarity (average
  linkage on the cosine distance; `level` 0 = near-identical only … 1 = one group, default 0.65):
  `groups` lays every group out as one coloured patch, `tree` draws the whole similarity tree on
  the floor with the parts on its outer ring and the cut as a dashed circle; the answer lists the
  groups with their label, part count and member paths. Results live in the editor session
  only; a document edit or closing the catalogue drops them.
- **Image materials** (plan-2480): `web_execute("editor.materialDefine", {name, imagePath | imageDataUrl,
  tileMm?, alphaTest?, color?, roughness?, metalness?, opacity?, paths?})` paints a named material with a
  picture on the meshes under `paths` in one undo step. PNG/JPEG/WebP, at most 2048 × 2048 px and 2 MB
  (refused otherwise, never shrunk); `tileMm` is the edge of one tile in mm (absent: the picture spans UV
  0..1 once), `alphaTest` 0..1 cuts out (0 = off). The material lives on meshes: at least one mesh is
  required, and one no mesh uses is gone after saving. Prefer `imagePath` (project-relative; the macro
  line keeps the path, a replay reads the file again); an `imageDataUrl` is stored in the line as it is
  (~2.7 MB for a 2 MB picture). Local in the browser, nothing is uploaded. Rule code finds it by name
  (`RV.material(name)`, `RV.decal(name, {widthMm, heightMm})`, `web_help("parametric")`).
- **Safety signs** (plan-2480, commercial edition): `web_query("editor.signCatalog", {query?, category?})` lists
  the catalogue (`signs: [{index, name, category}]`, `categories` with label and count; `category` is one of
  `safe_condition_signs`, `hazard_warning_signs`, `prohibition_signs`, `mandatory_signs`), then
  `web_execute("editor.placeSign", {sign, parent, positionMm?, normal?, sizeMm?})` puts one on a surface
  (parent-local mm, picture facing `normal`, 0.5 mm off the surface, default edge 100 mm; one undo step, macro).
  A placed sign embeds its picture, so the saved file shows it without the catalogue; change it later
  through the `Sign` fields (`SignName`/`SignIndex` are one choice, `SizeMm` the edge).
- **Look up → model → check → save** (plan-641 Phases 4-5): `web_query("part.lookup", {name})` for the
  stroke and the moving / fixed sub-parts of a catalogue part → model with `web_execute`
  (cite the hit as `_source: "parts:DFM-12-50"`) → verify what you assumed with
  `web_check_gap(a, b, pose?)` / `web_check_contact` (mesh-exact, in mm, optionally in a pose) →
  `web_macro_assert(name, "gap", {a, b, pose}, {gapMm: {min, max}})` so every replay re-checks it →
  `web_editor_save`.

- **Kinematize + materialize CAD** (`web_help("editor")`): `web_editor_open` → perceive
  (`web_node_tree`, `web_camera_focus`, `web_eye`, `web_node_bounds`,
  `web_select_similar`) → `web_execute("editor.kinematize", …)` → `web_editor_verify_drive` →
  `editor.materialize` → `web_editor_save`.
- **Textures need UVs** (plan-675): CAD bodies (SolidCraft, STEP, JT, STL) arrive without texture
  coordinates. `web_execute("editor.generateUVs", {paths, mode:"auto"})` (mode `auto` | `cylindrical` | `planar` |
  `box`, one undo step, macro) generates them — metres on planar/box, revolutions × metres on cylinders.
  A textured preset (category *Textured* in `web_query("editor.materialPresets", {})`) assigned with
  `editor.assignMaterial` generates the missing UVs itself (`generatedUVs` in the answer). The preset
  *Roller mantle ↻* turns rollers with their conveyor (rules: `web_help("solidcraft")`).
- **Remove duplicate triangles** (Quick Edit ▸ Mesh ▸ *Clean Up*): `web_execute("editor.cleanupMeshes", {paths})`
  removes EXACT duplicate triangles (bit-identical corner positions, same winding; a rotated corner order
  counts, a reverse-wound copy does not) from every mesh at or under `paths`. No `paths` → the selection;
  nothing selected → the whole asset (the macro line stores the resolved paths). Across materials the copy in
  the material with fewer triangles stays (tie → lower material index); a group is never emptied
  (`keptToAvoidEmptyGroup`). One undo step, macro. Answer: `meshesChanged`, `trianglesRemoved`,
  `sameMaterial`, `crossMaterial`, `verticesRemoved`, `cleaned[]` (≤ 50), `skipped[]` with reasons
  (e.g. `group-order` — groups not in material-index order, `single-group-material-array`, instanced /
  skinned / morph / interleaved meshes).
- **Manage groups in the asset editor** (plan-760): the four `web_editor_group_*` verbs are the
  Quick Edit **Groups** section headless, one undo step each. Every `name` is the **resolved**
  group name — the string `web_query("group.list", {})` prints, prefix included (a `Group` with
  `GroupNamePrefix` resolves to `<prefix node name><GroupName>` with no separator). `paths?` on
  `editor.groupAssign` / `editor.groupRemove` falls back to the current selection; an empty selection is refused.
  `web_execute("editor.groupAssign", {name, paths})` adds a plain `Group` component per node (a name the
  registry does not know yet is created by the first assign); `editor.groupRemove` strips
  every `Group` key on the node whose resolved name matches, skipping non-members;
  `editor.groupRename` rewrites `GroupName` on every member key AND on the owning
  `Kinematic*` in one transaction — per key: an unprefixed key gets `newName` verbatim, a key
  with prefix `P` gets `newName` minus `P` when `newName` starts with `P`, and a `newName` that
  would drop a key's prefix is **refused before any write** ("edit that Group component
  instead"); same name = no-op, empty / whitespace / `/` / a collision with an existing,
  pending or kinematic name = refused. `editor.groupDissolve` removes the matching `Group` keys and
  blanks the owning `Kinematic.GroupName` — it **never deletes geometry**, and `editor.undo`
  restores the registry and the kinematic link (not an eye state). `web_query("group.list", {}).kinematic`
  is `true` when the group was marked kinematic at load time (baked HMI models) OR when a live
  scan finds a `Kinematic*` with that resolved `GroupName` right now — so it stays correct after
  a rename in this session. Eye / isolate from the editor lists are session-only; the Display
  panel's close does not persist them while the editor is open (`web_execute("group.setVisible", {name, visible})` writes
  the profile as before).
- **Build a rigid-body mechanism** (`web_help("editor")`): `mechanism.create` →
  `mechanism.addJoint` (omit `bodyAPath` for a world anchor; optional `drivePath`
  assigns `DrivenBy` during creation) → `mechanism.assignDrive` (for later changes) →
  `web_query("mechanism.validate", {})` →
  `mechanism.jog`. Use this for closed loops (four-bar, scissor, Delta) —
  NOT for a single hinge or carriage, which is a kinematic axis (`web_execute("editor.kinematize", …)`).
  `mechanism.validate`, `mechanism.jog` and `mechanism.statics` are transient: no ops, no undo entries (statics replaces the
  holding figures). The mechanism writes are the Mechanism section's buttons (plan-504): a refusal
  is the button's tooltip word for word (`Needs a joint component on this node`, `Lower limit must
  be below the upper limit`, `Add a body to every link first`, …), the addressed ROW glows — with
  two joints on one node pass `componentType` (`KinematicJoint_1`) and only that row is touched.
  Snap ids are `snap<gen>-<i>`: valid only for the LATEST `web_query("mechanism.snapList", {})` and the
  document it was taken on, so list again after a reload or a document switch. Mechanism authoring
  works on owned content only: a `mechanism.snapList` point on a placed (baked) reference is refused —
  open that asset with `web_editor_descend` to author its mechanism (plan-774).
  `mechanism.setAnchorSnap` takes exactly ONE source — `candidateId`, or `pickJson`
  (`{"nodePath":..,"worldPosition":[x,y,z],"worldNormal":[x,y,z]}`, world space, what the panel's
  pick sends); `candidateId` is optional there and on `mechanism.setAxis` (which takes `axisWorldJson`
  instead). Set explicit millimetre anchors with `web_execute("mechanism.setAnchor", …)`.
- **Pack parts into a carton** (`web_help("packaging")`): `editor.addComponent(type="PackPattern")` on an
  empty node → `ActiveSlotTarget` (a `GripTarget` node), `Reference` (the robot's frame), grid and steps in
  mm → slot signals → `web_query("problems.list", {"code":"pack-pattern"})` must be empty → step
  `SlotIndex` and compare `SlotX/Y/Z/C` with your own calculation. Commercial feature `pack-pattern`.
- **Check a drive** (`web_help("robot")`, *Drive check*): `LiveForces` on, `DriveTrain` per joint with the
  datasheet limits (`MaxMotorSpeed`, `RatedMotorSpeed`, `GearRatedTorque`, `GearPeakTorque`,
  `GearMaxInputSpeed`, `MaxInertiaRatio`) and `DataSource` / `Verified` → run complete cycles →
  `web_query("mechanism.sizing", {"mechanismPath":…})`. `verdict` is `pass | fail | incomplete | none`;
  `dataBasis: "assumed"` means "based on assumed data", not a verified pass.
- **Ask where a machine balances:** `web_query("mechanism.inspect", {})` carries a `cog` block per
  mechanism — `cogWorldMm` (world millimetres, `null` when nothing contributed), `totalMassKg`,
  and the counting half that makes the figure judgeable: `contributingLinks` of `totalLinks`,
  `skippedLinks` with a reason each, `estimated` when a bounding box is underneath it, and
  `ambiguousOwnership` when a link belongs to two mechanisms. Per LINK the same call gives
  `comLocalMm`, the centre of mass in that link's own frame. Both are computed from the CURRENT
  pose on every call, so jog first (`mechanism.jog`) and then ask. Give the links a
  mass first (`mechanism.addBody` / `mechanism.setMass`) — a centre of gravity from three of
  nine links is the right answer for a different machine, which is exactly why the count is
  reported next to it.
- **Understand an unknown assembly:** `web_view_sweep(paths)` — ONE contact sheet of 4–8 views
  plus a note per view (visible top nodes with `coverage` and `ownerPath`, background share,
  camera position) → pick the interesting cell → `web_camera_set(<its cameraPosition>)` →
  `web_eye`. Replaces the orbit → screenshot → orbit loop. Every cell is rendered offscreen from
  your camera, so nothing moves and nothing waits; `coverage` is measured on the ID mask of that
  very frame, which makes it occlusion-correct rather than a ray sample.
- **Travel through a long line:** `web_camera_fly(forward, right, up, yawDeg, pitchDeg)` moves
  RELATIVE to where the camera is, and `ground=true` walks at eye height over the surface
  below. `web_camera_orbit` circles a fixed point and is the wrong tool for an 80 m line.
- **Model a stopper, singulator, clamp, lift or simple gripper:** one `Zone` on the moving node
  (plan-521) — `web_component_schema("Zone")` → `editor.addComponent(path, type="Zone",
  propsJson='{"Block":true,"Detect":true,"Activation":"Axis","ActivationDrive":{"type":"ComponentReference","path":"<drive node>","componentType":"realvirtual.Drive"},"AxisFrom":-15,"AxisTo":-15,"Size":{"x":10,"y":295,"z":150}}')`.
  `Detect` reports occupancy, `Block` stops parts at contact, `Hold` carries them with the node;
  `Activation: "Axis"` acts only while the drive stands inside `AxisFrom`..`AxisTo`. Sequence on it
  with `editor.addLogicStep(stepType="LogicStep_WaitForZone")` (field `Zone` = reference to the
  zone node, `WaitForOccupied`). In a test run `web_query("transport.status", {}).zones` shows `active`,
  `occupied` and the held MUs per zone.
- **Make parts fall, slide and stack (physics, plan-525):** `editor.addComponent(path,
  type="WebPhysicsZone")` on an empty node over the station — it adds a 1 m `BoxCollider` there
  (the zone volume) and switches physics on for this model, no Browser setting needed. Size the
  volume with `editor.setField(path, "BoxCollider", "size", '{"x":1.5,"y":1,"z":0.8}')`
  (metres, Unity convention). Static geometry = one `BoxCollider` per node:
  `editor.addComponent(<mesh node>, type="BoxCollider")` puts it on a new child `Collider`
  (the returned `path`); set its `center`/`size` in metres, rotate that node for a tilted chute
  floor, keep walls >= 3 mm thick. A `Grip` with `PlaceMode: "Physics"` drops the part into the
  zone with the gripper's velocity.
- **Build a layout** (`web_help("layout")`): `web_execute("workspace.setMode", {mode:"planner"})` → (`library.attach` once per project for library parts) → `web_query("library.catalogList", {})` →
  `layout.place` → `layout.snapAttach` chain → `web_execute("component.setFields", {path, type, props})` →
  `sim.playPause` → `web_document_save`.
- **Model CAD live in SolidCraft** (`web_help("solidcraft")`): `web_editor_open` →
  `solidcraft.connect` → model with the floor at z = 0 → `solidcraft.resync`
  (mesh count must equal SolidCraft's body count; pattern copies need their own colours) →
  colours via SolidCraft `appearance.assign` or `editor.assignMaterial` → `web_editor_save`.
- **Debug motion/flow** (`web_help("simulation")`): `web_query("drive.list", {})` → `web_signal_status` →
  actuate (`drive.jog` / `web_signal_set_*`) → `web_screenshot_burst`.
- **Build an operator panel** (`web_help("operator-panel")`): `web_signal_list` → `web_editor_open` →
  `editor.createEmpty` → `editor.addComponent(type="WebOperatorPanel")` →
  `editor.setField(fieldName="Config", valueJson=<config JSON as a JSON string>)` → the window
  appears at once (problems in the window and the Problems panel) → `web_editor_save`. Pure data:
  buttons write PLC inputs, lamps show PLC outputs, no code.
- **Couple two signals (SignalConnector, plan-2227):** `web_editor_open` →
  `editor.addComponent(path, type="SignalConnector")` → `web_execute("signalConnector.setMode",
  {path, mode:"BitFromWord"})` → `editor.setField(path, "SignalConnector", "SourceInt",
  '"Cell/Signals/RobotMode"')` and the target slot the same way (a signal node path; it is stored
  as `#<NodeId>` on save) → options with `editor.setField` (`Bit`, `Width`, …). The Mode decides
  which two of the six slots (`SourceBool|Int|Float`, `TargetBool|Int|Float`) are used; each slot's
  description in `web_component_schema("SignalConnector")` names its Modes.
  A whole word in one step: `web_execute("signalConnector.createBits", {path, mode:"BitFromWord",
  word:"Cell/Signals/StatusWord", bits:"0-15", signals:[<16 BOOL signal paths or "">]})`.
  Check with `web_query("signalConnector.list", {})`; `signal-connector-*` codes in
  `web_query("problems.list", {})` say why a connector does not write (fan-in also counts the
  CONNECT 1:1 mappings while CONNECT is connected) → `web_editor_save`.
- **Bind a PLC to a model:** `web_query("signal.bindingsList", {})` (what slots exist, what is on them) →
  `web_query("signal.sourcesList", {})` (what the PLC offers) → `signal.bind` per pair.
  This is the autobinding path: match by NAME and COMMENT — both lists carry the comment
  authored in Unity, which is usually the only place a tag's meaning is written down.
  - **Address a slot by `targetId` + `componentPath` + `slot`.** A Planner placement
    aggregates its subtree, so one target can carry the same slot name on several
    components; `targetId + slot` alone is refused rather than guessed.
  - **`signal.bind` validates exactly like a manual drag** (type, direction, provider
    identity) and returns the same sentence a user would see on the same refusal.
  - **`persisted: true` in the answer means it will survive a reload.** The tool checks it
    CAN save before it changes anything, so a bind either sticks or does not happen.
  - Broken links ride along in the `orphans` section of `web_query("signal.bindingsList", {})`, with a
    `candidateComponentPath` where the component merely moved. Repairing is deliberately NOT
    a tool: it stays a human click in the bindings overview panel, because a repair that
    picked the wrong component would silently rewire a machine.
  - Both mutating tools need CONNECT's write switch (*Details ▸ MCP server ▸ Allow write
    access*); without it they are not offered and calling them by name is refused.
- **Put the model's PLC signals on a PLC interface:** `web_query("signal.automapCheck", {interfaceId})`
  previews matches; `web_execute("signal.automapApply", {interfaceId})` applies them.
  Both match every `PLCInput*`/`PLCOutput*` signal of the model against a
  CONNECT S7 or PLCSIM Advanced interface — the address is the comment prefix `<address> · <text>`
  (see `web_help(plc)`). `check` reports counts and names per category; `apply` adds/updates the
  mappable signals (name = model name) and never removes one or touches `allowWebToPlc`.
- **Remember what you worked out:** `web_query("knowledge.list", {})` at the START of a session (what did
  earlier sessions establish?) → `web_query("knowledge.get", {"path":"Cell/Axis"})` on the nodes that matter →
  `knowledge.set` when you have learned something durable.
  - **One overwritable note per node.** `set` replaces the whole note; it does not append.
    Read first if you mean to extend.
  - **Write facts, not state.** "Axis 3 is a hydraulic clamp despite the name; upper limit is
    mechanical" is worth a note. "Currently jogging forward" is not — it will be wrong in a
    minute and nothing will correct it.
  - **`confidence` is not decoration.** `observed` means you measured or saw it; `inferred` and
    `unverified` mark a guess. A guess written as fact is how a later session inherits a wrong
    belief with no way to spot it. `updatedAt` is written for you and is the only staleness
    signal a reader gets.
  - **Check `persistedTo` in the answer.** `asset` = in the document open in the editor, call
    `web_editor_save`. `scene` = optimistic; the debounced scene autosave carries it, and a
    model switch CANCELS that timer rather than flushing it. `none` = the workspace persists
    nothing (a transient Example or shared link) and the note dies on reload — do not keep
    writing notes into it.
  - **Over 4000 characters is an error, not a shortening.** Truncated knowledge reads as
    complete knowledge, so the tool refuses and stores nothing. The count is UTF-16 code
    units, so astral emoji cost two each.
  - The note lives in `rv_extras` on the glTF node and travels with the GLB. It is deliberately
    invisible to `web_component_get` (no live instance is created for it) — read it with
    `web_query("knowledge.get", {"path":"Cell/Axis"})`. A Unity re-export of the model DROPS notes; see `doc-ai-integration.md`.
  - `knowledge.set` needs CONNECT's write switch; `_get` and `_list` do not.
- **Check a model before it ships** (offline — no viewer, no MCP, no three.js):
  `npm run audit:instruction-targets -- <model.glb> [--json]` resolves every
  `CustomRuntimeInstruction` step target straight from the GLB's JSON chunk and reports each as
  `resolvable`, `unresolvable` or `path not in GLB`. It counts twice — under the pre-plan-734
  alias rule and under the current one — so a single run shows before and after. Exit 0 = clean,
  1 = unresolvable targets, 2 = the file is missing or not a GLB. Run it before a customer
  delivery; details in `doc-node-paths.md` § *Checking a GLB before it ships*.
- **A library asset is stale or "could not be loaded":** `web_status({ detail: "render", cacheLast: 50 })` →
  `cache.outcomes` (per request: `hit` / `revalidated` / `replaced` / `miss` / `evicted` /
  `rejected` / `hash-mismatch` / `offline-hit`, with url, bytes, ms, detail), `cache.counts`,
  `cache.storage` (usage/quota), `cache.persisted`. A `hash-mismatch` means the catalog's
  `sha256` does not describe the file the server sends — re-stamp the catalog
  (`npm run build:library`) or redeploy; details in `doc-web-debugging.md` § *the asset cache*.

## Connection

Every tool runs **in the browser**; this server only proxies. The viewer tab connects out to
whichever bridge is hosting it — realvirtual CONNECT (`/webviewer` on the gateway port, the
default) or the standalone Node bridge — and the tool surface is identical either way.

- **"WebViewer not connected"** = no viewer tab is attached (tab closed, not loaded, or still
  reconnecting). It reconnects on its own with backoff; retry the call.
- **`running: true`** = still executing after its timeout. Do NOT resend; poll `web_call_pending {callId}`.
- **`AI_DISABLED:`** = the user switched AI control off in that tab (*Settings ▸ AI*). Do not
  retry; ask the user. An empty viewer tool list with CONNECT's own `web_status` reporting
  `{connected: true, aiEnabled: false, hint}` means the same: the channel is up, AI control is off.
- **Several tabs can be connected (up to 8).** `web_tab_list` shows each with its id (`t-…`), project,
  document, mode, AI switch and write seat. Every `web_*` tool takes an optional `tab`; without it a call
  goes to your own session's tab, else the default tab (announced AI-on tabs first; rank is
  `2 * claimed + visible`, a tie keeps the current one). A tab id changes when its page reloads: on
  `TAB_GONE:` read `web_tab_list` again. `TAB_NOT_FOUND:`, `TAB_NOT_CALLABLE:` and
  `TAB_CATALOG_CHANGED:` (re-read the tool list) name the other refusals. `AI_DISABLED:` is per tab.
- **Data is fresh on every call** — nothing is cached or polled.
- **Tools appear and disappear with the tab.** The list is whatever the attached viewer announces,
  so it changes with the viewer's mode, build and AI switch. CONNECT-served pages keep their
  channel with AI off; other pages open it for AI control or an explicit connection action.

## Files: everything is project-relative

There is ONE store, the **open project**, and every path a tool takes or reports is relative to it.
A folder project keeps those files on disk, a browser project in OPFS; the paths are the same
either way, and no tool takes an absolute path (the browser cannot supply one).

- **Reading:** `web_execute("editor.importGlb", …)` / `web_execute("editor.importCad", …)` (a job — poll `web_macro_status`) take a project-relative `relPath`
  (e.g. `library/imports/part.glb`). `editor.importCad` tessellates STEP/JT with `quality`; a mesh
  format with no tessellation (FBX, USD/USDZ/USDA, DXF) goes through the import-dialog provider that
  declares its extension, ignores `quality` (with a warning) and answers `provider` in the result.
  `editor.importCad` takes `closeMeshes` (boolean, plan-783), which acts on STEP files (.stp/.step) only:
  absent = **on** for a live call — open CAD seams within 0.01 mm are welded closed (`CADLink.CloseMeshes`
  records the algorithm version actually applied, 0 = the closed weld was unavailable and only the
  lossless weld ran). Other formats and `editor.importGlb` (no `closeMeshes` argument) get the lossless
  weld only. Every multi-material glTF node loads as ONE multi-material mesh on any load.
  A recorded macro line carries the resolved value; a line recorded before plan-783 (no `closeMeshes`) replays **off**.
- **Writing:** `web_eye`, `web_view_sweep` and `web_view_ortho` take `savePath`. A bare name lands in
  `captures/`; a path that names its own folders is taken as given (`knowledge/<Asset>/views/x.png`).
- **Recording:** `web_record_video` writes `recordings/<name>.mp4` (a writable project) or lets the
  browser download it — the MP4 never travels over the bridge, the result carries path, frames and
  size. It is not cancellable; a job estimated above the 600 s tool limit is refused (use
  `npm run record` for long or 4K videos).
- **Locating:** `web_query("editor.projectInfo", {})` reports the open project, whether it is writable, the
  asset's `library/`-relative path and the conventional `knowledge/<Asset>` and `captures` paths.

With no writable project open these tools return an error rather than writing anywhere else. Put
files INTO a project through the app (import, drag-and-drop), not through the OS file manager: a
browser project has no folder on disk to drop into.

## Result sizes

Image tools (`web_screenshot`, `_burst`, `_annotated`, `_analyze`) are budgeted before they are
sent: an over-large frame is downscaled and re-encoded, and one that still does not fit returns
`{ error, imageBudgetExceeded: { bytes, budgetBytes, width, height } }` instead of a picture. If
you see it, ask for less — a tighter `path`/crop, fewer `paths`, a smaller `tileSize`. The same
applies to text results: a reply that would exceed the frame budget is replaced by an error naming
the size, so narrow the query rather than retrying it unchanged.

<!--
Maintainers: this file is the MCP server's `instructions` string. Node reads it from disk at
startup, CONNECT embeds it at build time (Connect.csproj → EmbeddedResource
`realvirtual.Connect.webviewer.mcp.md`) — so a change here only reaches CONNECT clients after
realvirtual-Connect.exe is rebuilt. Keep it transport-neutral: it is served by both bridges.
-->
<!-- plan-2215: optional display wall strategy owner -->
When the display wall plugin is present, `web_status.wall` reports its state and viewport tracking.
Use `web_query` with `wall.status` or `wall.viewports`; use `web_execute` with `wall.start`
(`preview: true` for monitor preview, optional node `path`) or `wall.stop`. Fullscreen start
requires browser permission and a user gesture; a refusal is returned as a command error.
Viewports and Flysticks are `WallViewport` / `WallFlystick` child nodes of the wall with signal
slots. Connect one in one undo step with `web_execute("wall.fillFromBody", {"node": "<child path>",
"pose": "dtrack.body1", "frame": "dtrack.frame"})` — the eight pose signals come from `pose`
(`.x .y .z .qx .qy .qz .qw .valid`); a Flystick also takes full names in `select`, `grab`, `nav`,
`joyX`, `joyY`. Signals that do not exist are returned in `missing` (`clearMissing: true` clears
those slots).

### Mesh export (Commercial, beta)

`web_execute("export.mesh", {"format":"stl", "scope":"document", "target":"project"})`
exports authored geometry into `exports/<fileName>`. Formats: `glb`, `obj`,
binary `stl`, binary little-endian `ply`, Core `3mf` and `usdz`. Scope is `document` (default), `selection`
(captured at dispatch), or `node` with a NodeId `address`, including its children.
References resolve recursively; instances expand; hidden/disabled content and
runtime helpers are omitted. Results contain `fileName`, `path`, `sizeBytes` and
`stats` (meshes, triangles, bounds in mm and omitted counts).

Arguments: `format`, `scope`, `address?`, `unit?`, `upAxis?`, `decimate?`,
`includeExtras?`, `fileName?`, `target?`. GLB/USDZ require `unit:"m", upAxis:"y"`;
OBJ/STL/PLY/3MF require `unit:"mm", upAxis:"z"` (defaults follow the format).
`includeExtras:true` writes realvirtual extras for GLB only; default is neutral.
Resolved occurrences receive unique exported identities and mapped component references;
placement transport and integration archives are omitted from this mesh snapshot.
`target:"download"` triggers a browser download; `target:"project"` is the default.
Names cannot contain folders. Terms, shared-model restrictions and online-library
copy policy apply to every scope and origin. Abort or a document/selection change
while loading stops the export. Community returns structured `unavailable`.
`decimate:{maxErrorMm:0.1}` enables worker simplification in world-space metres
before output conversion; the shared dialog/command limits are 0.01–10 mm.
Omit it or use `null` to keep geometry unchanged. `stats.decimation` reports
`reduced`, `skipped`, `trianglesBefore` and `trianglesAfter` for expanded export
parts. Source vertex colours, multiple materials and other unsupported attributes
are skipped and retained; material and instance colours survive simplification.
Abort stops worker work and releases its resources. 3MF is a deterministic Core
package with welded vertices, base materials and parent components, without slicer
project settings. 3MF and USDZ material colours use each triangle's linear vertex
colour mean, quantized to 8-bit sRGB. The document-card dialog dispatches the same
command without requiring an MCP connection.
Run exports on a scene document; a standalone asset-editor document is refused.

### PLC tests

`PLCTest` stores an isolated ST test, optional Target, MaxScans and ScanTime.
Use `web_query("plc.testRun", {"all":true})` or a single test `path`; results are
pass/fail/error with failId, scans and asserts. Edit Code in the standard ST editor;
tests never deploy into the scene runtime. See the MCP PLC help topic for the
T_Done/T_Fail/T_FailId/T_Asserts convention and examples.
