# Commands and macros (plan-641)

Every model change in realvirtual is a **command** of the command registry — the same rule,
refusal text and undo step as the button in the editor. You reach all of them through three tools,
and you can record what you did as a **macro** that travels inside the GLB and replays in any
session.

`web_component_schema(type)` returns field groups, `visibleWhen`, `unsetValue` and machine-readable `fieldRules`; `rules` and `notes` remain specification prose. `visibility: "code"` marks registered visibility logic that cannot be fully described as data. Cross-field rules currently apply in the Inspector; enforcement by MCP write commands will follow separately. Schema queries never activate component features.

## Integrate connected references

`web_execute("reference.integrate", {"address":"#placement-id","recursive":false})`
turns one connected placement into owned document content. A typed path is accepted as input
and resolved once; a recorded macro stores the address and explicit `recursive` value.
Set `recursive:true` to integrate nested references too.
`web_execute("document.integrateReferences", {})` integrates every connected placement,
always recursively, in one undo step. The open document stays unsaved; use the normal save command.
Integration, Undo and Redo reload the document. Long calls return a job to poll.

Refusals preserve their domain code in `details.code` and their shared explanatory text:
read-only, foreign or transient document; editor open; non-base variant; disabled, missing or
loading placement; unknown address, non-placement or already integrated target; changed or
unverifiable source; gated, unknown or lower-trust logic. No connected placements yields
`integration-nothing-to-integrate`. Follow the refusal's repair instruction before retrying.
Version 1 never increases trust: releasing scripts does not override lower-signature or online-script
restrictions, and no argument bypasses these checks. A failed collective trial changes no document content.

## Working rhythm

1. **Look up** — `web_commands(query?)` lists the commands: `id`, `label`, `argsSchema`
   (arg → type; an arg that is `null`/omitted is taken from the selection where the command allows
   it), `readOnly`, `destructive`, `macro` (recorded when run via MCP), `available` /
   `unavailableReason`.
2. **Change** — `web_execute(command, args, _reason?, _source?, _confidence?)` runs ONE command,
   `web_batch(steps)` several in order (`stopOnError` default true, `stopOnPartial` default false,
   `background=true` for a long batch → `jobId`, poll `web_macro_status`).
3. **Check** — read back what you changed (`web_component_get`, `web_node_bounds`, `web_measure`,
   `web_eye`) before you build on it.
4. **Save** — `web_editor_save` / `web_document_save`. Macros ride along in the GLB.

Every answer carries `status`: `ok` | `partial` (some targets skipped) | `noop` (accepted, nothing
changed) | `failed` (`error` + `kind`: `disabled`, `unknown` — with `similar` ids and, where the id belongs to another door, a `hint` —, `stale`, `invalid-args` (a missing or mistyped argument),
`threw`, …) | `requires-commercial` (the command exists only in the commercial editor).

**Path lists** (`paths`, `…Paths`): comma-separated, or a JSON array of strings for names
containing commas — `{"paths": "[\"Asset/LINK,PLATE\"]"}` is ONE path, `"A,B"` is two. A
string starting with `[` must be valid JSON; it is never split.

The old per-domain tool names were removed in 6.7.1 and are now unknown tools; use `web_execute` / `web_query` (`web_commands` lists ids).
Run edits through `web_execute` / `web_batch`; use `web_commands(query=…)` to find commands by id or label.

When released, `web_query("signal.ofNode", {"path":"Station/Part", "limit":200})` reads the station's signals, values, forces and usages; omit `path` to use the selection captured when the call began. The answer includes `anchor`, `selection`, `signals`, `total` and `truncated`.

For robot rigging, paths, checks, motion jobs and export, read `web_help("robot")`.

## Runtime commands

Call these with `web_execute(command="<id>", args={...})`. Each implementation validates arguments
in `run()` using shared validation helpers, so UI and MCP calls use the same checks.

- `des.fastForward {on?, untilSimTime?}` — toggle FastForward when neither is supplied; `on`
  explicitly enables/disables it. `untilSimTime` runs to a target time and takes precedence over `on`.
- `des.run {until, sampleEverySec?, signals?, components?}` — run to `until`, sampling at exact sim times; answers
  `samples[]`, the `des.stats` result, `endTime`, `runState` in one call (max 1000 samples / 50 signals / 50
  components). See `web_help("des")`.
- `des.setEnd {end?, statReset?}` — set the run end and/or statistics reset time on the DES manager.
  Times use `DD:HH:MM:SS` strings; `end` also accepts `"inf"`. The same time format applies to `untilSimTime`.
- `des.stats.window {open, hiddenKinds?}` — open/close statistics and optionally replace the hidden
  kind list (array of strings).
- `des.badges {on}` — enable/disable in-scene statistics badges.
- `camera.flyTo {position, target, durationSec?}` — absolute flight with `[x, y, z]` vectors;
  alternatively `{node, offset?, lookAhead?, durationSec?}` follows a node-relative endpoint.
  Default offset is `[-1.6, 2.1, -4.2]`, look-ahead 1.5, duration 0.6 s. A flight exits follow and first-person view.
- `camera.fit {paths?, region?, rect?, fill?, durationSec?}` — frames the nodes (default: the whole
  model) into the user's view, keeping the view direction. `region` `free` (default) is the largest
  canvas area no floating window covers, `canvas` the whole canvas; `rect` `[x, y, w, h]` in page
  pixels overrides both. `fill` 1 fits the larger side, above 1 crops the edges (1.1 = large).
- `camera.follow {mode, path?}` — `follow`, `siton` or `off`; a supplied path is selected first,
  otherwise the current selection is used.
- `camera.setPose {position, target, projection?, fov?, orthoHeight?, duration?}` — sets the user camera
  directly. `position` and `target` are `[x, y, z]` in Unity coordinates, millimetres (they must differ).
  `projection` is `perspective` or `orthographic`, `fov` 10..120 degrees, `orthoHeight` 1..1e7 mm (visible
  height of an orthographic view, zoom included), `duration` seconds (default 0 = jump). It cancels a running
  camera flight, the start animation, follow and first-person view before it sets the pose.
- `camera.getPose {}` (read) — the user camera as `{position, target, projection, fov}` in the same units,
  plus `orthoHeight` (mm) in an orthographic view. It never changes the camera; feed it to `camera.setPose`
  to restore a view.
- `layout.apply {path?}` — apply the main document's resolved start layout now: the whole
  `SceneSettings.Start*` block when `StartEnabled` is present (even `false`), otherwise legacy
  `WebStartLayout`. Missing fields use defaults; the sources are never mixed. Disabled or absent
  layouts do nothing. Apply follows mode, windows, camera, visibility, simulation (never `sim.reset`);
  an active workspace lock wins over the start mode. Unavailable entries are skipped and reported
  in Problems as `start-layout-skipped`. Writes nothing to the file and is not macro-recorded.
- `layout.capture {path?, parts?}` — read the live windows (position, size, target), camera, mode, simulation
  state, overlays, groups, auto filters and render mode as ONE undo step. With an active legacy source,
  keep writing `WebStartLayout` through `component.setFields`; with SceneSettings or no source, write
  `SceneSettings.Start*` through one `sceneSettings.patch`. `parts` selects `camera`, `mode`, `sim`,
  `panels`, `overlays`, `groups`, `autoFilters` or `renderMode`; a partial SceneSettings capture leaves
  unselected fields unchanged, including absent values, while legacy capture writes the full parsed
  snapshot. Both layout commands accept only the main document root as `path`. Save afterwards;
  capture refuses a workspace that cannot be saved. The layout command itself is not macro-recorded.
- `sceneSettings.patch {fields}` — schema-validated patch of the main root's 16 `Start*` fields and/or
  the sharing fields `ShareLockMode`, `ShareEditLocked`, `ShareExportLocked` (booleans: receivers cannot
  change / cannot save, export or re-share the model; an application lock, not copy protection), without
  coercion; unknown fields are refused. On a receiver with `ShareEditLocked`, every model-changing command
  answers "This shared model is locked: it cannot be changed."; with `ShareExportLocked`, save/export/share
  answer "Shared models cannot be exported or saved." Example:
  `web_execute("sceneSettings.patch", {"fields":{"StartMode":"commissioning","ShareLockMode":"commissioning"}})`.
  The development gate `hmi.gameView` enables immediate root changes to `ViewerUi`
  (Always, DesktopOnly, Never) and `StartSound` (Muted, On). These never enable a layout.
  A first layout edit atomically adds `StartEnabled: true` unless explicitly supplied. Sharing-only
  edits do not enable Start. One undoable document transaction, macro-recordable; save afterwards.
  Layout values apply on the next open, or use `layout.apply` for the start layout now. Receiver sharing locks
  are in development behind `share.modeLock` and accept `none`, `viewer`, `hmi`, `commissioning`,
  `des` or `planner`; `none` supplies no model lock.
- `selection.select {path, frame?}` — select a scene node; `frame:true` also frames it in the camera.
- `ui.panel {panelId, rect?, pos?, collapsed?}` — set panel geometry (`[x, y, width, height]`), only the
  position (`pos: [x, y]`, size stays at the default or the remembered size; `rect` and `pos` are mutually
  exclusive) and/or collapsed state; at least one is required. Geometry uses the same normalization whether
  open or closed.
- `view.overlay {category, visible}` — show or hide one overlay category (`motionTargets`, `tooltips`, `gizmos`, `colliders`,
  `status`, `signals`, `highlights`, `selection-outline`, `markers`, `connections`, `ribbon-preview`, `labels`, `mu-data-labels`, `safety-fields`,
  `trace-blocked`, `trace-utilization`); the same state and persistence as the Display menu.
- `view.autoFilter {componentType, hidden}` — hide or show every node of one component type (the auto filters
  of the Groups panel). It first clears an active group or filter isolation.
- `group.isolate {group}` — show only the named group; an empty string clears the isolation.
- `view.renderMode {mode}` — switch the render mode (`simple`, `default`, `toon`, `raytraced`).
- `ui.panel.list {}` (read, `web_query`) — every known window: `{panelId, title, open, openable, kind?, target?}`.
  `kind` is the window class: `docked` (left/right docked: `hierarchy`, `settings`, `property-inspector`,
  `annotations`, `connect`, `layout-planner`, `order-manager`, `machine-control`, `measurements`, editor
  `kinematics` / `materials` / `part-catalog`), `tool`, `context` (bound to an object) or `overlay` (`projects`,
  `welcome`). Use these ids with `ui.panel`, `ui.panel.open`, `ui.panel.close` and `ui.panel.toggle` (e.g.
  `stats-hub`, `des-event-queue`, `problems`, `multiuser`, `section-clip`, `des-experiment-matrix`,
  `des-matrix-runs`). Targets that are no node address: `connect-browse` takes the CONNECT interface id,
  `aas-link` the AAS id, `json-editor` the id of a shown JSON field, `pdf-viewer` the document — its URL or
  `aasx:<aasId>/<path in the package>`, optionally with `#page=N` (`ui.panel.open {panelId:'pdf-viewer',
  target:'docs/manual.pdf#page=22'}`). A window whose feature or plugin is off answers `kind:'unavailable'`.
- `ui.panel.open {panelId, target?}` / `ui.panel.close {panelId, target?}` — open or close a window the way its
  own button does. `target` is what a drill-down opens on (a window with several instances, such as `plc-editor`,
  `parametric-quick-edit` or `operator-panel`, takes the node address of its instance): `ui.panel.open
  {panelId:'des-matrix-runs', target:'Base'}` opens "Runs — Base"; a close with a target closes only that
  instance. A mounted window without an opener can only be closed; the experiment windows answer
  `kind:'commercial-feature'` without the experiment manager. A window that may not close answers with its
  reason and stays: an operator panel (`operator-panel`) says "Operator panels collapse instead of closing",
  the Welcome window refuses while the terms must be accepted.
- `ui.panel.toggle {panelId, target?}` — what every window toggle and every window X in the UI runs: closes the
  window (with a target: the instance for exactly that target) when it is open, opens it otherwise; another
  target retargets a one-instance window or adds an instance to a multi-instance one. On an operator panel it
  collapses / expands the panel instead (it never closes); any other window that may not close answers the
  toggle with its reason, like `ui.panel.close`.

FastForward, speed (`des.setMode`, button key `des.speed.<n>`), Follow/Sit, DES Statistics and badges
buttons bind to these commands through `data-rv-command-id` / `data-rv-button-id`; the commands
are also callable through `web_execute`. See `web_help("des")` for target-time behavior.

## Commissioning commands (plan-2337)

Tools for bringing a station up against a PLC — operate it, wait for it, look into its chains.
None of them is a history step or a macro line.

- `operatorPanel.press {button, panel?, holdMs?, position?}` (`web_execute`, class edit) — works a
  device of a `WebOperatorPanel` like an operator, through the panel's own writer, visible on the
  panel while *Show AI clicks* is on. `button` is the device's signal, label or legend (an ambiguous
  name is refused with the candidates; `panel` narrows by id or title). Push buttons are held TRUE
  for `holdMs` (default 300, max 5000) and released — also on an error, a model change or a
  simulation reset. Selector switches take `position` (`true`/`false` or the position legend).
  An E-stop latches: no `position` (or `"pressed"`) pushes it in, `position:"released"` releases it.
  A button bound to a command runs that command through the registry, like the click.
  Refused, with the reason: a target that is not a PLC input, a forced signal.
  With an external PLC the press reaches it as a PLC input through CONNECT, like a click.
- `sim.waitFor {signal, op?, value, timeoutSec?}` (`web_query`) — waits until `signal op value`
  holds (`op` one of `== != > >= < <=`, default `==`; numbers within 1e-6). Wall-clock timeout,
  default 20 s, capped at 60 s; ask again for longer. Answer `{met, value, simTime, waitedMs, reason}`,
  `reason` one of `met | timeout | model-changed | sim-reset | signal-missing`. Never poll in a loop.
- `plc.testRun {path?, all?, maxScans?}` (`web_query`) — run isolated PLCTest components; returns pass/fail/error and scan/assertion counts.
- `plc.chainStatus {program?}` (`web_query`) — per ST program the active step of each
  `CASE <step> OF` chain, its dwell time and the transitions it waits on with the current value of
  every operand. See `web_help("plc")`.
- `signal.trace.start {signals[], maxSec?}` / `signal.trace.stop {id}` (`web_execute`, class edit)
  and `signal.trace.list {}` / `signal.trace.compare {a, b, tol?}` (`web_query`) — record the value
  changes of up to 64 signals in this tab (max 600 s, 200 000 events, 4 recordings; a model change
  drops them; nothing is stored). `compare` matches the value SEQUENCES signal by signal, start
  value included, floats within `tol` (default 1e-3), and reports the first differing index per
  signal; a run that only happens later or slower is equal, its time shift is info (`timing`).
  Typical use: trace one cycle with the virtual PLC, one with the external PLC, compare.
- **Trace specific signals** (plan-2467): `signals` also takes `*` patterns (`"Conv*_Run"`, at most
  20 matches per pattern, more is refused — narrow it). `signal.trace.result {id?, since?, limit?, signal?}`
  (`web_query`) returns the trace summary (`state`, `remainingSec`, `entries`, `dropped`) and the
  entries `{seq, signal, old, value, source, writer?, sim, wall}` — `source` is `simulation`,
  `plc-connect`, `forced`, `fault`, `ui`, `script`, `mcp`, `replay` or `unknown`; pass the returned
  `nextSince` as `since` to read only newer entries. Each recording keeps the newest 2000 entries
  (`dropped` counts the rest); every entry also lands in `web_logs` (level `trace`, category `signal`).
  `signal.trace.stop {}` without `id` stops every running trace. While one runs, the HMI shows a
  *Signal trace* pill; clicking it stops the trace. Prefer this over `debug.setCategories ['signal']`,
  which logs every signal of the model.
- `debug.setCategories {categories, verbose?, durationSec?}` (`web_execute`, class edit) and
  `debug.categories {}` (`web_query`) — switch the rv-debug categories (`loader`, `playback`, `drive`,
  `transport`, `sensor`, `logic`, `signal`, `erratic`, `grip`, `parity`, `config`, `multiuser`,
  `interface`, `render`, `perf`, `plugins`; or `"all"` / `"none"`) and the `verbose` modifier for this
  tab; nothing is stored. `durationSec` (max 3600) puts the previous state back. Read the output with
  `web_logs {level:"trace", category:"drive"}`.
- `signal.reconcile {interfaceId?}` (`web_query`) — besides the CONNECT interface reports it carries
  a `direction` preflight, also without a gateway: `static` findings known before the first write
  (`model-writes-plc-output` from a component feedback slot or always-active plant logic,
  `virtual-plc-writes-plc-input` from an ST program; the virtual PLC writing its own outputs is no
  finding) and `observed` writes of local writers on PLC outputs from the writer inventory.


### Signal rename and scope refactoring (development preview)

With `signals.placementLocal` active, a placement/marker rename, `PrefixNode` edit
or `Global` toggle is one compensated edit and one undo step across all runtime
name pairs, documents, CONNECT and historian selection. Local signal `Name` fields
and moving local ST declarations stay local. `@signal: Name` in ST and `/Name` in
panels/scripts explicitly address a global runtime key. A Global toggle changes
local access to explicit global access, or back within the same placement.

Use the field's owner command for a scope field, before starting another transaction:
`signal.scopeField.set {nodePath, componentType, field, change:{value}}`.
For an individual reset pass `change:{value:<inherited value>, reset:true}`; the
command removes the override in the same refactoring. Inspect `web_commands` for
availability and arguments. Generic multi-field commands must redirect or refuse
before their transaction or optimistic mutation; retrying a refused raw field
write is not a scope refactoring.

Chains, swaps, duplicate targets, shared source owners, foreign owners outside the
placement, stale targets and open transactions refuse the whole operation before
mutation. Component/node and reference-override resets without name pairs keep their
normal single undo step; pair-bearing resets require the individual field reset.
An unknown CONNECT result keeps the operation locked; Re-check resolves the pending
pair and compensates applied pairs in reverse order. See `web_help("plc")` for ST
binding examples. This preview requires the folded Private PLC adapter.

Read-only commands, called with `web_execute(command="<id>", args={...})`:

- `diagnose {}` — start here: summary, run state, top 10 problems, faulted components/vehicles, fleet counts and statistics sanity checks.

  A latched collision appears in `web_status.collisions`, in the problems list and in the log.
  Read details with `web_query("collision.status", {})` and clear with `web_execute("collision.reset", {})`.
- `des.status {}` — run state and reason, simulation/end time, progress, event counts and pause reasons (DES mode only).
- `des.events {limit?, component?, action?}` — next events in dispatch order; default 20, maximum 200 (DES mode only).
- `des.wiring {component}` — why a link of one component exists or is missing: stage of each link and the reasons (no snap pair within 30 mm, belt direction, beyond the 1 m distance radius); see `web_help("des")` (DES mode only).
- `fleet.status {vehicle?, state?}` — vehicle state, fault reason, job, position, waiting and battery; vehicle substring and state filters.
- `problems.list {severity?, code?, node?, limit?}` — problems including quiet entries; severity, code prefix and node substring filters; default 100, maximum 500.
- `problems.ack {id?, code?}` (**write**) — acknowledge problems like closing the Problems panel: they no longer reopen it until they change. Without arguments all (and the panel closes); `id` exact, `code` prefix; the panel closes when nothing unacknowledged is left. Returns `{acknowledged, closed}`.

- `diag.blockage {}` (readOnly) — on-demand `{findings, coverage, atSec, exempt}`. Each deadlock/stall includes its chain, idle time, budget source and checks. No Problems or signal writes; `exempt` counts excluded subtrees.
- `diag.waitGraph {}` (readOnly) — `{edges, sources}`; edges include `analysed` and, where analysis is unsupported, `notAnalysedReason`. Such edges are not proof of a deadlock.
- `diag.blockageWatchStatus {}` (readOnly) — `{on, sampleEverySec, since}`; `since` is simulation seconds when enabled, or null while off.
- `diag.blockageWatch {on: boolean}` (**write**) — enables/disables continuous checking at ledger samples (normally every 1 simulation second). Defaults off after load. Publishes Problems and `SignalBlockageFound`; resolved findings disappear, and disabling clears entries and output signals.

Coverage compares the expected population with registered observers: `expected`, `registered`, `armed`, `complete`, `inactive`, counts `bySource`, plus IDs in `missing` and `unknown`. Zero findings with missing observers does not mean the model is healthy. Only the watch publishes coverage gaps as informational Problems. `web_status.blockage` contains counters only; its `coverage.missing` is a count.

See `web_help("des")` for finished versus stalled. `diagnose` reports statistics issues without changing results or adding Problems entries.

## Planning commands

- `planning.param.list {owner?}` — parameters, KPIs, change log and scenario state.
- `planning.param.set {values}` — atomic key/value update; `values` is a JSON object string.
- `planning.param.apply {}` — commit pending values and reset the run.
- `planning.reset {owner}` — restore defaults (live immediately, reset-class pending).
- `planning.scenario.save {name}` — save and activate; reports `persistedTo: glb | session`.
- `planning.scenario.switch {name}` — load saved values; apply pending reset-class values next.

Planning writes have no undo step and are not recorded as macros. While an experiment batch runs, every planning write answers `experiment-running`.

## Variant commands

- `variant.list {}` — opt-in state, active variant, save state and compact variant summaries.
- `variant.diff {variants?}` — differing fields with paths, units, Base values and per-variant values.
- `variant.create {name}` — create an empty variant, enable variants and show it in the scene.
- `variant.activate {id}` — show a variant; use `id: "base"` to return to Base.
- `variant.set {id, address?|path?, component, field, value}` — set an override; `null` removes it. Typed paths are resolved to stable node addresses.
- `variant.rename {id, name}`, `variant.duplicate {id, name}`, `variant.delete {id}` — manage variants. Duplicate does not activate the copy.
- `variant.save {}` — save the Variants block, reporting `persistedTo: glb | session` and its revision.

Variant writes are session commands and are not recorded as macros. Activating, editing, or deleting the variant in the scene may reset the simulation.

## Give a reason

Every model-changing call accepts three optional meta arguments. They never reach the command;
they are stored with the macro line:

- `_reason` — why, in one sentence: `"DFM-6-5 has 5 mm stroke"`.
- `_source` — where that comes from: `parts:DFM-6-5`, `knowledge:<node path>`,
  `customer:festo/2026-10-19`.
- `_confidence` — `observed` (measured / read), `inferred` (concluded), `unverified` (assumed).

## Record a macro

```
web_macro_record_start(name="festo-round-2")
web_execute(command="editor.setField", args={"path":"Cell/Slide","componentType":"Drive",
            "fieldName":"UpperLimit","valueJson":"5"}, _reason="DFM-6-5 has 5 mm stroke",
            _source="parts:DFM-6-5", _confidence="observed")
web_batch(steps=[{...}, {...}])
web_macro_record_stop()
```

- Only commands with `macro: true` become lines (editor model changes). Signals, simulation,
  camera and view commands are never recorded.
- Recording needs a document open in the **editor**: the macro book belongs to it. Commands that
  write into the planner's document instead (`ik.*` robot programs, `signal.bind` outside the editor) carry
  `macro: true` but are not recorded today — `web_macro_record_start` answers "No document is
  open" in that mode.
- Each line stores the **resolved** args: a target taken from the selection is written as the
  explicit path, so a replay does the same thing whatever is selected then.
- Recorded steps run strictly one after the other.
- Undo, redo, a manual edit in the editor or a document switch **ends** the recording in a
  controlled way (`recording-interrupted`, reason kept on the macro, nothing lost). Start again
  with the same name to continue the macro.
- `web_macro_list` / `web_macro_get(name)` show the lines with their notes,
  `web_macro_annotate(name, step, reason, source?, confidence?)` adds a reason afterwards.
- `web_macro_save(name, stripNotes?)` additionally writes `macros/<name>.macro.json` into a
  writable project folder (`stripNotes=true` removes reasons and sources — customer quotes).

## Import a macro into another document

```
web_macro_list(files=true)                              # + macros/*.macro.json not yet in the book
web_macro_import(source="festo-round-2")                # name → macros/festo-round-2.macro.json
web_macro_import(source="archive/round-1.macro.json")   # or a project-relative path
web_macro_import(json="{\"name\":\"round-3\",\"steps\":[...]}")   # inline — no project folder needed
```

- The book of a document is filled from its own GLB; `macros/*.macro.json` is read only by
  `web_macro_import`. Import into a fresh copy or a frozen base, then replay it there.
- Pass exactly one of `source` or `json`. Without a project folder (public demo) only `json` works.
- A macro of the same name is refused unless `overwrite=true`. A macro recorded on another
  document is imported with a `warnings` entry — check the paths with `dryRun` first.
- The next document save embeds the imported macro in the GLB.

## Modelling commands without their own tool

Reached through `web_execute` / `web_batch` only (all `macro: true`, recorded with resolved args):

| Command | Args | Effect |
|---------|------|--------|
| `editor.clone` | `path`, `name?`, `parentPath?` | Deep copy of a subtree (own nodes, geometry, materials, components); next to the source unless `parentPath` (`""` = the asset root); the new path comes back in `created` |
| `editor.materialDefine` | `name`, `color` (hex; optional with an image, default white), `roughness?`, `metalness?`, `opacity?`, `paths?`, image: `imagePath?` or `imageDataUrl?` (exactly one), `tileMm?` (mm, > 0), `alphaTest?` (0..1, 0 = off) | A named PBR material applied to every mesh under `paths` (default: the selection), one undo step. With an image it is an **image material** of the document: PNG, JPEG or WebP, at most 2048 × 2048 px and 2 MB — a larger or other image is refused, never shrunk. `tileMm` = edge of one picture tile (absent: the picture spans the UVs 0..1 once); a mesh without UVs gets them generated in the same step. An image material lives on meshes: it needs at least one mesh under `paths`, and one that no mesh uses any more is gone after saving. **Agents: prefer `imagePath`** (a project-relative file; the macro line keeps the path and a replay reads the file again — a changed file gives the new picture, a missing one refuses). `imageDataUrl` is stored in the macro line as it is (a 2 MB picture makes a ~2.7 MB line). Everything stays local in the browser; nothing is uploaded. Defining a name that already exists repaints only the meshes under `paths`; other meshes keep their material |
| `editor.reorder` | `path`, `index` | Put the node at sibling slot `index` (0 = first) under its parent |
| `editor.createPrimitive` | `shape` (Box/Plate/Cylinder/Tube/Sphere/Cone), `length? width? height? diameter? topDiameter? wallThickness? segments?` (mm), `axis?` (Up/Length/Width), `pivot?`, `parentPath?`, `name?`, `position?` [x,y,z] mm, `rotation?` [x,y,z] deg, `material?` (preset id or `#rrggbb`), `snaps?` (`none`/`flow-x`), `snapTypeId?`, `preset?` (`none`/`conveyor`) | A concept body with the `Primitive` component and its generated `_Shape` mesh in one undo step; `preset: "conveyor"` adds a working material-flow conveyor. Returns `{path, created, geometryHash}`. Guide: `web_help("concept")` |
| `editor.regeneratePrimitive` | `paths?` (default: the selection) | Rebuild the `_Shape` of primitives from their recipe (the Problems action for "shape out of date") |
| `editor.placeSign` | `sign` (catalogue name or index), `parent`, `positionMm?` [x,y,z] mm (parent-local, default origin), `normal?` [x,y,z] (parent-local, default [0,0,1]), `sizeMm?` (edge, 20..2000, default 100), `name?` | A safety sign on a surface: a child of `parent` with the `Sign` component and its generated `_Shape` quad, picture facing `normal`, 0.5 mm off the surface, in one undo step. The macro line stores the sign by name. Commercial edition (the sign catalogue). The placed sign embeds its picture, so the saved file shows it without the catalogue. Returns `{path, created, address?, sign, signIndex, sizeMm}`. Find names with `web_query("editor.signCatalog", {query, category})` |

## Look up → model → check → save

```
web_query("part.lookup", {"name":"DFM-12-50-P-A-GF (K)"})          # stroke 50, moving "(K)", fixed "(Z)", source parts:DFM-12-50
web_execute(command="editor.setField", args={...}, _reason="DFM-12-50 has 50 mm stroke", _source="parts:DFM-12-50")
web_check_gap(a="Cell/Rod", b="Cell/Plate", pose={"Cell/Cylinder": 50})   # mesh-exact, mm
web_macro_assert(name="round-2", check="contact", args={"a":"Cell/Rod","b":"Cell/Plate","pose":{"Cell/Cylinder":50}}, expect={"contact":true})
web_editor_save()
```

- `web_check_gap` / `web_check_contact` answer `gapMm`, `contact` (≤ `toleranceMm`, default 0.1),
  `overlap` (surfaces intersect — `gapMm` 0) and `contained` (one inside the other).
- A pose (`{drive path or unique name: mm | deg}`) is set only for the measurement and restored;
  no drive state changes. It needs the runtime tree (`pose-requires-runtime` in the editor tree).
  `Drive_Gear` slaves follow their master; any other coupling must be posed explicitly
  (`pose-dependency-unsupported`). Above 200 000 triangles together: `too-complex`.
- An assertion line (`web_macro_assert`, checks `gap` | `contact`, expect `{gapMm:{min,max}}` and/or
  `{contact}`) is measured when you add it and on every replay; a failing one is `failed` in the
  report and `macro-step-failed` in the Problems panel.

## Replay a macro

```
web_macro_replay(name="festo-round-2", dryRun=true)   # list what would run, change nothing
web_macro_replay(name="festo-round-2")                # → { jobId }
web_macro_status(jobId)                                # progress + per-line report
web_macro_cancel(jobId)                                # stops between two lines
```

- A replay is a JOB: it answers at once; the per-line report comes from `web_macro_status`.
- Lines recorded as `failed` or `noop` are skipped; `ok` / `partial` lines run again and are
  classified again. A failed line is also listed in the Problems panel (`macro-step-failed`).
- One job per document. Switching the document aborts the job (`document-changed`); edits by
  somebody else in between are reported as `concurrentEdit`, not refused.
- A replay is never recorded. Names that do not exist any more fail with the command's own
  error — nothing is guessed.

`ioModule.*`: `ioModule.generateFromSignals` (edit, commercial) creates IO module cards from the open editor document signals. Optional `channelsPerModule` is 8 (default) or 16. Groups DI/DO/AI/AO, assigns ascending slots, records as one macro command and one undo step. Community builds answer unavailable.

`trainingLock.*` (commercial): add TrainingLock to the document root, then use
`web_execute("trainingLock.setTeacherPassword", {password})` or
`web_execute("trainingLock.createTeacherLink", {})` (edit, one undo step).
The latter returns a teacher link once, containing `#tk=` alongside a hosted
`#k=` when present. Save the document normally to persist credential hashes.
`web_query("trainingLock.unlock", {password})` verifies a password (read class);
opening links consume their scrubbed teacher token through the same command.
Passwords are redacted from command events and are never macro-recorded.
Session proof is scoped to this project, document and current credentials.
Client-side lock, not real security: the GLB still contains the scenario data.

String fields enforce schema `minLength`, `maxLength` (Unicode code points) and `pattern`, with `patternHint` as the rejection reason. Use `web_component_schema` to inspect these constraints, including `itemFields` on struct lists. Every write to a struct list validates the entire candidate list. If several stored entries are invalid, repair all of them together by passing the complete corrected list in one `component.setFields` call; editing a single entry while another remains invalid is rejected with its field path. Other fields remain writable.


## Movable runtime movement

`movable.move {path, positionMm?:[x,y,z], rotationDeg?:[x,y,z], yawDeg?:number, frame?:"parent"|"world"}`
sets the absolute node-origin pose; provide position and/or rotation. Positions are mm;
rotations are absolute XYZ Euler degrees. The default frame is the parent. World inputs
convert once to the parent frame, where Axes/Rotate locks and snapping apply.
`Rotate:'Y'` allows only `Ry_parent(theta) * currentQuaternion`, preserving the current
tilt. A requested relative swing over 1e-6 radians returns `movable-rotation-locked`
and names the locked X or Z rotation and `yawDeg` as the way to set yaw.
With `Rotate:'Y'`, optional `yawDeg` sets `Ry_parent(yawDeg) * authoredHomeQuaternion`,
preserving authored tilt. It is always home-relative parent-Y twist, even with
`frame:'world'`. Giving both `yawDeg` and `rotationDeg` returns `movable-rotation-conflict`;
non-finite yaw returns `movable-invalid-rotation`. Other Rotate modes refuse `yawDeg`
with `movable-rotation-locked`. `Rotate:'none'` refuses any orientation change.
For Y, SnapDeg snaps the absolute parent-Y twist of `q * inverse(authoredHomeQuaternion)`;
home is yaw zero. The twist is the normalized quaternion projection `(0, q.y, 0, q.w)`;
at its 180-degree swing singularity the twist is defined as zero. Y responses include
this home-relative `yawDeg` in [0,360), even for `frame:'world'`.
The Y snap grid starts at zero in [0,360); an overshooting final cell wraps to zero.
For XYZ, rings compose `R_parentAxis(theta) * dragStartQuaternion` and snap theta;
commands snap the absolute parent-frame XYZ Euler input branch. SnapDeg zero disables snapping.
World Euler inputs convert to the equivalent parent Euler branch nearest the request before snapping.
The response contains the actual `positionMm`, `rotationDeg` and `frame`.
Snapped parent-frame XYZ commands report their snapped input branch. Other
`rotationDeg` results use the equivalent XYZ Euler branch minimizing `abs(X)+abs(Z)` (the
three.js primary branch wins ties); pure parent Y=120 reports `[0,120,0]`.
These Euler results remain absolute inputs in the reported frame, including authored tilt;
feed `rotationDeg` and `frame` back to `movable.move` to reproduce a Y pose.
Feeding a result back at the current XYZ pose is a no-op, including ring results whose
composed pose need not lie on the absolute Euler grid. Y `yawDeg` results also round-trip.
A locked position returns `movable-axis-locked`.
Rotation is supported only on free, non-physics Movables.

`movable.reset {path}` restores the full authored position and rotation, independent of
ResetOnStop and axis locks. `movable.gizmo {path, on:true|false}` shows or hides the same
runtime gizmo offered by the Move hover action (class sim, macro:false). It is a write
command because hiding it may cancel a drag and restore its runtime start pose.
These commands require the movable.handMove release gate and HMI mode with running or
paused simulation; remote or other pose ownership refuses. They ensure the Movable feature
on first use. Movement never changes the saved document, history or macro recording.

## Reporting problems and suggestions

`diagnostics.report` opens the CONNECT report dialog by default, prefilled with `kind`, `note`, `images` (up to five data URLs, screenshot tool `__rvImage: {data, mimeType}` envelopes, or project-relative `savedPath` references), and `minutes`. It runs as a job and returns a ticket or `{cancelled:true}`. Send directly only after the user's explicit yes: set `send:true` and quote the user's literal confirmation in `userConfirmation` (3–500 characters). Direct reports are marked as sent by an AI agent. Without CONNECT, use Save file.

