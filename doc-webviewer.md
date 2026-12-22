# realvirtual WEB

> **Applies to:** Community runtime and public extension APIs. Examples of commercial or optional integrations require the corresponding feature or separate product.
> **Reference baseline:** 6.3.43, documentation reviewed 2026-09-16.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

**The open standard for browser-based 3D-HMI and Digital Twins in manufacturing.**

realvirtual WEB brings industrial 3D visualization to the browser — load realvirtual GLB exports and run transport simulation, sensor collision, LogicStep sequencing, and drive animation with no installation required. WebGL, WebGPU, and WebXR (VR/AR) supported out of the box.

**One link. Any device. Live Digital Twin.** Share an interactive 3D model of your machine or production line with anyone — customers, operators, service technicians — across desktop, tablet, and VR/AR headsets.

### Library selector (development)

Add `LibrarySelector` to the same node as an `AssetSocket`. In its inspector,
choose a Collection and enter Search text to filter part names and tags. Source
defaults to `https://library.realvirtual.io/realvirtual/project.json`; v1 supports
only that URL. The URL field validates HTTPS project manifests and suggests known
hosted libraries. Other sources show `library-selector-source-unsupported`; a
selector without a socket shows `library-selector-no-socket` in Problems.

The thumbnail list marks the socket's current part. Use Tab or Up/Down/Home/End
to focus a part and Enter or Space to choose it. Choosing runs
`layout.socketReplace`, including socket compatibility, access checks, rebinding
and one Undo step. Read-only documents cannot change the socket. Selection is
derived from the socket after edits, Undo and Redo; it is never stored on the
selector. `librarySelector.options` with a `node` address or exact node path
returns the filtered parts, thumbnail URLs, source state and collections without
requiring the planner plugin.

The source is the existing app-wide online library. Enable its browsing offer in
Settings > Model > Libraries; an offline or hidden source shows unavailable.
Reading and choosing parts never attaches a library or changes `project.json`.
The component and its inspector load on demand. Both `library.selector` and
`socket.replace` are development release gates; withheld commands answer
unavailable with reason development.

**Built for manufacturing:**
- **3D HMI / operator dashboards** — Web-based HMI connected to real PLCs via WebSocket or MQTT. Live signal visualization, KPI overlays, drive monitoring — replacing desktop HMI applications.
- **Sales & presales** — Interactive 3D models that let prospects explore machines live in the browser. More convincing than slides, more accessible than installed software.
- **Maintenance & service** — Technicians open a link on their tablet, interact with 3D components, check sensor states and drive positions — on-site or remote.
- **Training & onboarding** — Operators learn machine behavior interactively before touching the real system.
- **Remote acceptance** — Share virtual commissioning models with customers for review and sign-off — worldwide, instantly.

> For building custom plugins and extending the viewer, see **[doc-extending-webviewer.md](doc-extending-webviewer.md)**.
> For how scenes, drafts, and edits are stored and resumed across reloads, see **[doc-persistence.md](doc-persistence.md)**.
> For attaching custom JavaScript/TypeScript behavior directly to a node inside the GLB (sandboxed, hot-reloaded, no separate build), see **[doc-scripting.md](doc-scripting.md)**.
> For how component and signal references are written as node paths and resolved by the `NodeRegistry` — the three naming layers, alias mechanics, resolution order — see **[doc-node-paths.md](doc-node-paths.md)**. Read it before changing anything that stores or resolves a path.

## Live signal binding

Signal linking is INLINE in the Property Inspector: every schema signal slot of
a selected component (`componentRef + signal` fields) always appears as a
two-column row in its component section — LEFT the slot name, RIGHT the
assigned signal (an internal model signal or a CONNECT signal) or "not linked".
Empty slots are shown too (e.g. `Drive_Simple` always shows Forward AND
Backward). Each row is a drop target for dragged signal chips and opens a
combined picker with two groups: **CONNECT (live)** signals and **Model
signals** (internal SignalStore entries; a slot never offers its own target
signal). A slot assigned to an internal signal shows that signal's external
CONNECT mapping as a chain indicator on the chip. Auto-assign and Unbind-all
are component-section actions with a two-click confirm.

Each persisted mapping is a Slot → Signal assignment keyed by component path,
slot kind, and slot name. `sourceKind: 'connect' | 'internal'` determines
whether `signal` resolves through a CONNECT provider or the model's
SignalStore; mappings without `sourceKind` are legacy CONNECT mappings.
Internal assignments relay through the binding manager and do not rewrite the
authored `componentRef` or mutate the GLB.

Enable **Signal link mode** from the icon bar to keep bindable component badges
visible, or Shift-drag a discovered CONNECT signal for a temporary linking
gesture. Shift-drag activates only after the pointer crosses the drag threshold
and never changes the persisted icon-bar setting. While a signal-link mode is
active (`isSignalLinkModeActive()` — the icon-bar toggle or a running signal
drag), clicking or tapping a badge without holding Shift opens the binding
popover — the in-scene quick path, rendering the SAME two-column slot rows as
the inspector. Outside an active link mode a scene click never surfaces the
popover. The popover separates **Control ·
PLC → Viewer** from **Feedback · Viewer → PLC** and validates type and
direction.

### Signal units and unit-aware bindings (plan-512)

A signal transports the RAW value of its source, in the source's unit — the
SignalStore, the transports (CONNECT, WebSocket, MQTT), the FMU master and the
behavior formulas never convert anything. What changed is that the unit is now
KNOWN and the binding uses it:

- **`SignalMeta.unit` / `unitDef`** (`rv-signal-store.ts`, merged additively like
  `address`/`comment`/`source`; read through `getSignalMeta(name)`). v1 source:
  FMU variables — `Fmu.init` sets `unit` from `FmuVariables[].unit` and `unitDef`
  from the package's own `FmuUnits` (its `UnitDefinitions`, written by
  `attach-fmu`), so two FMUs that spell a unit alike but define it differently
  never collide. CONNECT / OPC UA / Unity units are follow-up plans; a signal
  without a unit binds exactly as before.
- **Unit kernel** `src/core/engine/rv-units.ts` — the FMI 2.0 `BaseUnit` model (SI
  exponents incl. the pseudo base `rad`, plus factor/offset), a built-in table
  (length, angle, speed, acceleration, time, `1`, and `K`/`degC` so an offset is
  refused rather than reported unknown), `normalizeUnitName` (`mm/s²`→`mm/s2`,
  `°`→`deg`, `rpm`→`1/min`, `Cel`→`degC`), `conversion(from, to, { fromDef })`
  (source definition before the table) and `resolveSignalUnit` for quantity
  tokens. Not to be confused with `rv-drive-units.ts`.
- **Slot units in the schema** (rv-ODT keywords, see `doc-extending-webviewer.md`):
  a signal slot declares `signalUnit` (its unit on the component side, often a
  token like `@drive-position` = `mm` or `deg` by `Drive.Direction`) and
  `scaleField` (the sibling number field that scales it).
- **One factor rule** for command AND feedback slots:
  `scaleField = conversion(signal unit → slot unit).factor` (command
  `target = signal × S`, feedback `signal = target / S`). Binding `Ball.h` [m] to
  `Drive_FollowPosition.Position` writes `Scale = 1000`.
- **Where it is written.** The inspector slots, the planner popover and MCP
  `web_signal_bind` all call `bindWithUnitScale()` (`plugins/signal-bind/unit-scale.ts`).
  It runs ONE document transaction per action, serialised per document (a bind
  queue — `RvDocument` transactions share one depth counter), in the order
  *remove the slot's old mapping → set the factor → add the new mapping*, so the
  factor only ever changes while the slot is unbound: forward, undo and redo
  publish the first feedback with the factor then in force. Activation is the
  SignalLinks executor's job (no optimistic `applyMappings`). Success is VERIFIED
  from the resulting state (document extras, live component, manager binding)
  inside the transaction; a mismatch throws and rolls everything back
  (`persisted: false`).
- **Never over the user (write rule).** The factor is written when the field is
  not overridden (scene overlay ∪ reference overrides — `isFieldOverridden`, the
  same union as the inspector's override dot), or when the replaced mapping
  recorded an APPLIED factor (`SignalMapping.unitScale`, present only after a
  real write) that the field still holds. A value the user typed — even `1` —
  stays.
- **Shared scale fields** (`Drive_Simple.ScaleSpeed`, `Drive_FollowPosition.Scale`
  for `Position` + `CurrentPosition`, …): the first binding sets the field; a
  later one with a DIFFERENT factor does not write and reports `conflict`.
- **Status** — one evaluator (`evaluateUnitBinding`) for badge, Problems and the
  bind decision, always from the current state: `auto` (field = factor),
  `manual` (field ≠ factor; the badge click is `resetScaleToAuto`, the same
  bracket that writes the factor AND the provenance), `conflict`, `mismatch`
  (incompatible / offset), `unknown`, `not-effective` (the feedback formula would
  ignore the field: `ScaleFeedbackPosition = false`, or
  `Drive_FollowPosition.CurrentPositionScale ≠ 1`), `not-applied` (no document, or
  a planner placement).
- **Problems** `unit-mismatch`, `unit-unknown`, `unit-scale-conflict`,
  `unit-scale-not-effective` (warnings) and, for placements, `unit-scale-not-applied`
  (info, carries the factor to enter by hand), id `unit:<targetId>:<componentPath>:<slot>`.
  They are re-derived by `reconcileUnitProblems` on the manager's
  `addBindingsChangedListener` (fired after every `applyMappings` AND every
  `unbindAll`) — so load, bind, unbind, bulk actions, undo/redo, repair and the
  planner need no path of their own — plus when an FMU registers its signals
  late, and cleared on a model switch. The load pass writes no field.
- **UI.** The scale field shows a badge after its label (link = auto, link-off =
  manual, warning otherwise; tooltip = the Problems sentence) next to the
  override dot; the signal tooltip shows `Unit · m`; the picker shows the unit
  chip after the name.
- **v1 boundary.** Only main-model node targets get the automatic write; a
  placement's mapping write is not a document op, so it gets `not-applied` and
  the Problems hint. An edit of `Drive.Direction` is picked up by the badge at
  render time and by the Problems at the next apply/reload.

### Internal PLC signals as link targets

A raw `PLCInput*` / `PLCOutput*` node is itself a link target: the node IS the
signal, so it offers exactly ONE slot named **Value**, whose value type and
direction come straight from the signal type (`PLCOutput…` = the PLC writes it,
`PLCInput…` = the viewer writes it). This is how an integrator points an
external CONNECT tag at a model's own signals and drives the whole scene from
the outside.

All three surfaces work the same way as for component slots: the badge and drop
target in signal link mode, the **Value** row in the node's Property Inspector
section, and **Link signal…** in the hierarchy-tree context menu (right-click or
long-press on a row in the *Signals* filter).

> **Inspector row and node paths (plan-422 F3).** The inspector row locates
> itself by subtracting the bind-target root path from the selected node's path,
> and that subtraction is only sound when both are spelled the same way. A node
> is reachable under several registry keys (see `doc-node-paths.md`), and
> `selectNode()` stores whatever string its caller had — a viewport pick, a deep
> link, an MCP call, a value restored from `localStorage`. Reached through an
> ALIAS the subtraction produced the whole path instead of `.`, no row matched
> the slot, and the inspector fell through to "not offered as a link target" on
> a perfectly bindable signal. `InlineSignalSlots` now canonicalises the path
> through the registry first (`canonicalNodePath`), which is what the resolver
> does on the other side of the comparison. The menu item names the exact node
it will bind — it never falls back to an ancestor, and it disappears entirely
when the node is not bindable. The reason then stays readable on the inspector
row, which is the only surface that shows it:

| Reason | What it means |
|--------|---------------|
| *not registered in the loaded model* | The extras declare a signal the loader never registered (older GLBs) — there is nothing to write into. |
| *another node registers the same signal name* | Two nodes share one signal name. Everything below binds BY NAME, so linking one would silently drive the other; both are refused until the model is fixed. |

A bound signal is **name-keyed live-controlled**: the built-in `SetSignal*`
LogicSteps and `ConnectSignal` relays targeting it stay silent while the
external source owns it, and take over again the moment it is unlinked — a
`ConnectSignal` immediately re-copies its current source value rather than
waiting for the next source change. Custom SDK behaviors are NOT gated
automatically; a script that writes a signal must check `self.isWired` itself.

Signal nodes inside a Planner placement are not separate targets: the placement
is one aggregate element, so their **Value** slots appear in the placement's
popover and persist with the placement (`placed.signalMappings`). A free signal
node persists as a `SignalLinks` scene overlay on the node — never inside the
shared GLB.

Bindings are available for Planner placements and regular GLB component nodes.
An explicitly wired component keeps its existing **Mapped** SignalStore path.
A drive whose standard control signals were created automatically by the WEB
loader instead exposes rows that call the component's normal command methods
directly (no model signal; the row tooltip explains why forcing is
unavailable). This decision is made per component instance from loader
provenance, not from signal metadata. Direct v1 support is limited to
`Drive_Simple` (including Speed, Accelaration, and ScaleSpeed),
`Drive_Cylinder`, and `Drive_DestinationMotor`; `Drive_Speed` and
`Drive_FollowPosition` remain mapped only.

Green badges mean live, Instrument Blue means pending while CONNECT discovery or
ownership is not ready, amber means a previously known provider is disconnected,
red means a provider/type/fan-in conflict, and grey means unbound. Direct rows
always require a registered CONNECT provider; a same-named standalone signal
does not make them live. Live controls suppress only the affected component
instance. Feedback stays owned by the model and writes back through the
connected interface. See [doc-signal-architecture.md](doc-signal-architecture.md)
for the provider, priority, and liveness contracts.

During a Shift-drag, every compatible 3D target is shown proactively with a
constant-screen-size connector marker. The 50 targets nearest the camera also
receive a subtle Instrument Blue box outline. The compatible port nearest the
pointer is emphasized by swapping its marker for a larger white *active* sprite
— picked by a screen-space magnet radius (`NEAREST_MAGNET_RADIUS_PX = 42` in
`drop-target-overlay.ts`) around the cursor, with a full NDC frustum test so
off-screen ports never win. Screen distance alone let the magnet reach THROUGH
geometry (a conveyor badge behind a machine winning on pixels), so since
plan-422 the overlay depth-tests the winner: a ray from the camera to the
candidate's world position against the merged pick meshes
(`raycastManager.raycastGeometry` → `staticGroup.mesh` + the `kinematicGroups`
meshes). An occluded winner yields to the nearest UNOCCLUDED candidate in the
radius; if every candidate is occluded the screen-nearest is kept, so a drag is
never left without a target. The check runs only when the raw screen winner
CHANGES — never per frame — and `nearestCompatibleTarget()` itself stays a pure
screen-space function; no `rv-raycast-*` file is touched. **No connector line is drawn** between the drag chip
and the port. Compatibility uses the same slot type, direction, eligibility, and
binding resolution as the popover; targets that cannot accept the signal stay
unmarked. The existing scene-hover behavior continues to auto-open the binding
popover so the signal can still be dropped directly onto a slot row. All
markers disappear immediately after a drop, cancellation, model clear, or
switch away from the Three.js rendering backend.

## Quick Start

Start in the standalone Community repository root (the folder containing `package.json`):

```bash
npm install
npm run dev
```

Follow [Getting started](doc-getting-started.md) for the complete public-only walkthrough,
[Projects and saving](doc-projects.md) for your own documents, and
[Project plugin example](doc-project-plugin-example.md) for custom code.

The demo is declared by `public/demo-realvirtual/project.json`; its document files live
beside that manifest. The shared component library is in `public/library/` and is
subscribed to through `libraries[]`. Dropping a GLB into `public/models/` does not
register a document. Import it through the app or add it to your project's manifest.
A private sibling repository is not required for Community development.

```bash
npm run build        # Local production output in dist/
npm run preview      # Serve that output over HTTP
npx tsc --noEmit     # Community type check
npm test            # Browser tests; install Playwright Chromium first
npm run test:node   # Node tests
npm run lint
```

**Test naming convention:** Files matching `tests/*.node.test.ts` run in Node
environment (use `vitest.node.config.ts`). Files matching `tests/*.test.ts` run in the
browser environment. Use the Node config for tests that require `fs`, glob imports,
or the ESLint instance itself.

## Move a Movable by hand (development)

With release gate `movable.handMove` enabled, a free `Movable` can be dragged in HMI
while simulation runs or is paused. Dragging uses the parent's XZ plane; a single
enabled axis uses that axis. `Enabled`, `Axes` and `SnapMm` control the operation.
Remote-owned, driven, transported and physics-owned nodes are refused in Problems.
Escape, pointer cancellation, reset, removal, disabling or a mode change cancels
an active drag and restores its starting pose.

`movable.move {path, positionMm:[x,y,z], frame?:'parent'|'world'}` sets the absolute
node origin in glTF right-handed coordinates, in millimetres. The default is the
parent frame. Locked-axis changes are refused; the result contains the actual
snapped position in the requested frame. `movable.reset {path}` restores the full
authored local position and rotation, including with `ResetOnStop:false`.
These are simulation actions: they save no pose, create no Undo step and record
no macro line. A committed move with `ResetOnStop:false` survives a pause or PLC
redeploy. Automatic reset-on-stop support belongs to a later phase.

## Workspace Modes

### Ribbon definition preview

Editor mode automatically performs a side-effect-free, one-shot Ribbon solve after a
definition or transform change. It shows routing order and tangent markers, resolved
roller wrap sides, dancer travel/strand information, and winder envelopes without
starting simulation or changing PLC outputs. The preview disappears on mode and model
changes. `RibbonWinder.SpeedControl` is WebViewer-native and therefore reads `None` on
Unity imports until explicitly authored in the WebViewer.

realvirtual WEB is organized into **workspace modes** — switch them from the mode
dropdown in the top-left toolbar. Exactly one mode is active at a time; switching a
mode swaps both the active plugin set and the UI (each plugin declares its mode
membership via `plugin.modes`). The same asset stays open across a switch.

**A mode selects verbs, not documents.** There is one content type — an
**asset**, which is a GLB — and every asset can be opened in every mode. What
the mode changes is which class of operation is on offer over the one op log
(see [doc-persistence.md](doc-persistence.md) §2.1a):

| Op class | What it does | Where it is offered | Reaches inside a referenced asset? |
|---|---|---|---|
| **Content** | The file's own substance: mesh, material, hierarchy, kinematics, components | Editor | **No** |
| **Composition** | Arranging *other* assets inside this one: place, transform and remove references, snap, connect | Planner | The reference nodes themselves: yes |
| **Override** | Patching values *inside* a reference — always badged, always revertible | Every mode except Viewer | Yes, and only this class |

A part simply has no references to arrange and a plant has little loose mesh to
merge, which is why the modes still feel specialised — but nothing stops you
opening either in either. A referenced asset is entered by double-clicking it:
that pushes a document frame, shows the child on its own, and **Back** returns to
the parent with its op log intact (§2.1b there).

| Mode | Purpose | What it adds |
|---|---|---|
| **Viewer** | Just look at the machine. The asset, the running kinematics, and nothing else to operate — for shared links, embedded showcases and "show the machine" deliveries, where an engineering IDE would only confuse. | Nothing. It *removes*: no authoring, no signals, no panels, no Play/Pause — the one mode where even override ops are off. What remains is Settings, the camera / view controls and the grouping overlay. Kinematics run exactly as in HMI (`runtime: 'simulation'`). |
| **HMI** (default) | Operate and monitor a running asset — the delivery / 3D-HMI view. | Live PLC signals (WebSocket / MQTT / REST), KPI overlays, message panel, drive & sensor tooltips, camera presets, measurement. |
| **DES** | Discrete-event material-flow simulation for throughput and utilization analysis: event-driven runs, FastForward, live statistics, snapshot files and per-run KPI recording (KPI definitions in `src/plugins/sim-controller/des-kpi-defs.ts`; the run identity `src/plugins/des/rv-des-run-identity.ts` records the published sources with `KpiTracker` from `src/plugins/des/des-kpi-track.ts` and returns them with `kpiTrack()`; `registerKpiSourceProvider` lets a module supply a model's sources). See the [DES snapshot developer contract](doc-des-snapshot.md) and [DES randomness](doc-des-randomness.md). The experiment manager (matrix, replications with confidence intervals, batch, comparison and export/import) is a commercial module (realvirtual Commercial); without it the **Experiments** button opens a short notice (`CommercialFeatureNotice`) with links to the public demo and the editions page. It is documented in the private repository / at [des/experiments](https://doc.realvirtual.io/web/des/experiments/). |
| **Planner** | The composition verbs: place other assets inside the open one (conveyors, robots, fixtures) on a grid, snap and position them with gizmos. Authoring, not operation — and it works on *any* asset, not only on a "layout". | Library panel, grid + snap toolbar, translate / rotate gizmos, snap-point connections. See [doc-layout-planner.md](doc-layout-planner.md). |
| **Commissioning** | Put a machine into operation — usually one that arrived through a shared link. The lean surface of the Viewer, *minus* the operator HMI and *plus* the integrator's instruments. Override ops are on here, content and composition are not. | Property Inspector, Hierarchy, the CONNECT panel and its opener, the AI-bridge entry (MCP), and the tools: Signal Link mode, Test Axes, Measure, Section/Clip. It *removes* the operator chrome: KPI cards, message stack, views slot, AI activity overlay. Kinematics run (`runtime: 'simulation'`). |
| **Editor** *(commercial)* | The content verbs on the open asset's own substance: import CAD, restructure the hierarchy, split and merge meshes, assign materials, add components. The only mode registered with `runtime: 'detached'` — the `SimulationRuntime` performs **no** time integration here, because this is authoring, not simulation. | Op log with undo, Materials window, Mesh Separator / Mesh Merge, unified CAD import, `preserveHierarchy` loading (no uber bake, every node keeps its own material). |

**The six modes in one line:** Viewer *only shows* an asset, HMI *runs and shows* it,
DES *analyses material flow through* it, Planner *composes other assets into* it,
Commissioning *connects it to your plant*, Editor *authors its own content*.

Switch modes via the dropdown or the `?mode=viewer|hmi|des|planner|commissioning|editor` URL parameter, so a
shared link can boot directly into a workspace (e.g. `?doc=<documentId>&mode=planner`).
The editor entry is `?doc=new&mode=editor`: `main.ts` mints a fresh document in the project in
view (falling back to My Workspace when that project is read-only), hands it to the editor as a
pending explicit open — which skips the resume chain below — and, once the mode is set, calls
`requestUnifiedImportOpen()` so the CAD import dialog is up before the user clicks anything.
A locked-down deployment can pin a single mode (the dropdown then hides).

Inside an **iframe** the mode switcher additionally disappears: embedding a viewer in a foreign
page should not offer a way out into the full app. This is driven by the `embedded` UI context
(set at boot from `window.self !== window.top`), so a deployment can re-enable the switcher
through `ui.visibilityOverrides` for the `mode-switcher` element.

### Editor continuity — what opens, and testing without leaving

Switching into the Editor should feel like picking up a tool, not like starting
an app. Three behaviours make that true (plan-410):

**It opens what you were looking at.** Select a placed object in the Planner and
switch to the Editor: it opens the library asset that object was placed from.
The selection is read at the *start* of the switch, before the Planner clears
it — so this works from the dropdown, no separate "Edit asset" click needed.
Objects without a local library origin (cloud/provider assets, splats, DES
gizmos, plain scene nodes) fall through to the next step.

**It remembers where you left off.** With nothing selected, the Editor re-opens
the asset you last worked on — across a browser restart. The full order is:
an explicit *Edit asset* request, then a recovered draft, then any draft you set
aside earlier, then the last edited asset, and only then a blank *Untitled*.

**Drafts are never lost.** If you have unsaved work and then ask to edit a
different asset, the Editor asks: continue the draft, discard it, or open the
requested asset. Choosing the last one **sets the draft aside** rather than
dropping it — it is offered again the next time you enter the Editor with
nothing specific to open, and only an explicit discard deletes it.

**The scene you are looking at stays the document you are editing.** When the
Editor opens the very scene the Planner/HMI/DES side is already showing, the two
do not run two copies any more — they are two *projections of one document*
(plan-711). One change made in either is there in the other, **one Undo stack**
reaches across the switch (undo an editor change from the Planner, or a Planner
placement from the Editor), the unsaved dot means the same thing on both sides,
and Save writes the same scene from either. The card does not flash a "handed
over between modes" state any more, because nothing is handed over.

What the switch does under the hood is a *recompose*, not a second load: the
tree is rebuilt for the projection you are entering and the log is put back on
top of it — so the switch costs what it always cost (the scene reloads either
way) and nothing about your history is rebuilt from a file. Two details are
worth knowing as a user:

- **Discard, while the Editor holds a shared scene, really discards.** It rolls
  back exactly the changes made since you entered the Editor; the Planner never
  sees them.
- **Editing a *different* document is unchanged.** The Editor opens it beside
  the scene exactly as before, the scene is restored on the way back, and the
  two documents keep their own histories.

**Test the asset where you are authoring it.** The **▶ Test** button sits top
left, in the same action group the Planner and DES put their sim controls in. It
materialises the current state exactly the way saving would, and runs it: drives
move, signals switch, LogicSteps sequence. Authoring stays locked while it lasts
— what you see is a running copy, not the document, and the authoring buttons
say so by going grey (their tooltips name the reason).

While a run is live the group grows into the Planner's controls, the same ones:
**⏸ Pause**, **↺ Reset**, the speed factor and the elapsed sim clock. They sit
next to a **■ Stop**, and the two are not the same verb — Pause holds *time*
inside the run, Stop ends the *run*. Only Stop gives the authoring tools back,
and it puts the authoring state back precisely: node transforms, the unsaved
marker, and both the undo *and* redo history are exactly as before. Switching
modes during a run stops it first, then switches.

Each of these transitions reloads the scene, which is why a short *"Preparing
test run…"* / *"Leaving editor…"* overlay appears instead of a blank viewport.
Big assets take a moment on both edges of a test run — that is the export and
re-import that guarantee the test behaves like the saved asset.

### Editor display — batched arenas and the transform tool

The Editor keeps every CAD part as its own node (it never bakes), but it no
longer asks the GPU to draw them one by one (plan-766). When a document opens,
the parts are gathered into a few **BatchedMesh arenas** — one for all plain
materials, whose colour, roughness and metalness are stored per part, plus one
per textured material that is used 16 times or more — and the tree's own meshes
are only masked out of the renderer. Transparent parts, `keep` components and
multi-material meshes are drawn on their own as before. Measured on the
acceptance CAD-import showcase model FA-11 (Chrome, 2026-10-19): 12 730 → 70 draw calls and
94–142 → 5–6 ms render time per frame; on the large CAD line stress model ~140 000 →
~250 calls and 830–930 → 75–141 ms. Building the arenas takes 0.1 s (a CAD-import showcase model) and
0.6–0.7 s (the large CAD line) when a document opens.

Nothing about authoring changes: hover, selection, the hierarchy eye, groups,
Undo, Save and the exported GLB all work on the tree exactly as before (the
arenas live outside the document and are never saved). Moving, hiding, deleting
and re-colouring a part update its arena instance in the same frame; the
**▶ Test** run, a document switch and leaving the Editor take the arenas down
and build them again when the authoring tree comes back. The **Stats** window
shows both views — the authored figures and an *Editor display* block with
arenas, instances, standalone meshes and the real draw-call count.

**The transform gizmo is a tool you switch on.** Selecting a part no longer
attaches the move/rotate gizmo by itself: the **Move** button in the editor
toolbar (or **T**, or `web_editor_shortcut "T"`) turns the transform tool on and
off. It starts OFF every time you enter the Editor and is not persisted;
selection, hover and the hierarchy behave the same either way. Hover and
selection are a yellow fill without crease edges.

### Recent documents

The dashboard opens with **Recently opened** above the project list: the ten
documents you last worked on, across *all* your projects. One click restores the
project, the document **and** the workspace mode you were using it in — an HMI
demo comes back in HMI, a layout in Planner, a CAD part in the Editor.

Each row carries the document's **project-relative path** under its name, so two
documents called *Line 3* in different folders are told apart at a glance. When
the row is too narrow the folder part gives way first, then the project name; the
file name is the last thing to shrink, and hovering shows the whole path. There is
no OS path — a browser is never told where on disk a linked folder lives.

The same list is a keystroke away from anywhere: **Ctrl/Cmd+Shift+F** opens a
Quick-Open popover over the viewport. Arrow keys and Home/End move, Enter opens,
Escape dismisses and gives the focus back. It is not offered in Viewer mode —
that workspace has no project screen at all.

| | |
|---|---|
| **Size** | 10 entries, shared by every project |
| **Identity** | a row is a *(project, document)* pair, so the same document id in two projects is two rows |
| **Order** | most recently opened first. Deliberately no timestamps and no "2 hours ago" — the order already says it |
| **Stored in** | `localStorage`, key `rv-project/recent-documents`, schema version 2, on this device only |

**The path is recorded, not looked up.** It is written when the document opens,
because most rows point at projects that are *closed* — reading their manifest at
render time would raise the browser's folder-permission prompt that the dashboard
deliberately defers until you click. Renaming or moving a document inside the app
re-points its row; a change made outside the app (in Explorer, say) is only noticed
the next time you open it.

**Upgrading to schema 2 empties the list once.** The path became a mandatory field,
and entries written by an older build have none, so they are discarded rather than
shown half-complete. The list refills itself as you work; nothing else is lost.

**What "the mode" means.** It is the mode the document was last *used* in, not
the mode it was loaded in — opening a document in the Editor passes through a
transitional Viewer state, and that state belongs to nobody. Switching mode
while a document is open re-stamps that document's entry, so the list keeps up
with you without your having to reopen anything.

**The mode is restored on a recents click, and nowhere else.** Picking a
different document in the project tree stays mode-neutral, exactly as before
(the workspace mode belongs to the session, not to the file). The recents click
is the one explicit "put me back where I was" gesture.

**When a click cannot do all of it:**

- *Unsaved changes* in the open scene are asked about first, and Cancel leaves
  everything exactly as it was — nothing opens, nothing switches.
- The **Editor's own exit guard** is asked before anything moves. Vetoing it
  cancels the whole open rather than half of it.
- A **project whose folder access lapsed** shows a lock icon; the browser asks
  for access on the click, which is the gesture allowed to pay for it.
- A **document that has since been deleted** is dropped from the list, with a
  message saying so.
- A **demo project** is listed and opens normally, but its mode is not restored.
- **Unlinking or deleting a project** removes its recents with it.

**Kiosk deployments record nothing.** With `mode.lock` set (or a project plugin
locking the workspace), there is no section, no shortcut and no ring — a
single-purpose 3D-HMI has nowhere else to go.

Recents are per-device and per-browser, and a second tab's changes appear in the
first without a reload. Firefox and Safari have no File System Access API, so
only bundled projects and *My Workspace* documents can appear there.

### Finding a model

Two searches, one rule: every word you type must appear somewhere (in any order,
case-insensitive), and a word that starts a name segment — at the beginning or
after `/ _ - .` or a space — ranks above one found mid-word. `line demo` finds
`demo-line.glb`; `line` lists `line3.glb` above `pipeline.glb`. On a tie the
list keeps its own order. There is no fuzzy matching and no prefix syntax.

**Quick-Open type-ahead.** The **Ctrl/Cmd+Shift+F** popover has a search field on
top that holds the focus while you type. The recently opened list narrows and
re-ranks live over the document name, the project name and the path; matched
letters are highlighted in the name. Arrow keys and Home/End move through the
narrowed list, Enter opens the highlighted entry (never while an IME is still
composing), Escape closes. Changing the term puts the highlight back on the best
match; *Nothing matches* is said out loud instead of showing an empty list. Every
open starts with an empty field. Opened by hovering the Projects icon, the popover
does not take the focus — click into the field to search, and it stays open while
you type even after the mouse has left.

**Project search.** With a project open, the dashboard's search field (*Search
this project…*) searches the **whole** project — every subfolder and every
attached library — not just the folder in view. As soon as a term is typed, the
folder's cards give way to one flat list of matching documents, files and
folders, grouped by project and library in tree order. Each row names the folders
it sits in (the middle folds into `…` past four levels; hover for the full path).
Click selects the row and shows its details; Enter or double-click opens a
document, and navigates to a folder (the search clears and the folder's cards
appear). Attachments, CONNECT configurations, knowledge files and scripts are
selected, never opened. Arrow keys and Home/End only move the keyboard focus
through the list, so on a phone they do not keep raising the detail sheet; on a
touch screen a chevron on the right of each openable row opens it. The
classification chips and the tag still narrow document hits (folder hits stay),
and their counts describe the search result. The list shows at most 200 rows and
says how many more matched. An empty field is the familiar card view, unchanged.

**`/` and Ctrl/Cmd+K.** While the dashboard is open on a project, both keys focus
the dashboard's search field (with its text selected) instead of the scene search
behind it. Everywhere else — dashboard closed, or open on the project list — they
reach the scene search exactly as before, and neither ever fires while you are
typing in a field.

### Pending placements (Planner)

Dragging a library asset must not wait for its GLB — a large CAD asset can take
ten seconds to fetch and decode. A **pending placement** is a fully committed
placement whose root node temporarily carries *placeholder* geometry. It is not a
draft and not a special store state: `PlacedComponent` carries its `glbUrl` from
the first frame, so in the layout store a pending placement is indistinguishable
from a finished one, and it can be moved, snapped, selected, deleted and undone
while its geometry is still decoding.

The drag sequence (all files in `src/plugins/layout-planner/`):

| Step | What happens |
|---|---|
| **Hover** a library card | After an 80 ms intent delay (`PREFETCH_INTENT_MS`, `LayoutLibraryPanel.tsx`) the card warms its geometry — `ModelCache.prefetch(url)` for a catalog entry, `prefetchEntry` → `prefetchResolved(cacheKey, …)` for a project document. `pointerdown` fires it immediately — touch has no hover. Virtual/DES and splat entries are skipped: they never take this path. |
| **`dragstart`** | `_startGlbDraft` builds a catalog-sized wireframe box with an optional thumbnail billboard (`placeholder-node.ts`, well under a millisecond) and registers it as a real placement in **`light`** mode. `_moveDraft` therefore works from the very first pointer frame. |
| **`drop`** | `_commitDraft` records the store entry and the `addPlacement` undo op immediately. The gesture never blocks, and the user can start the next drag. |
| **decode lands** | `swapPlacedGeometry` (`scene-mutations.ts`) replaces the placeholder's **children** under the same root and re-registers the placement in **`full`** mode. |

Entry-kind routing happens first (`_startDraft`): only GLB assets get a
placeholder. Virtual/DES entries are detected by the `virtual` **flag** (their
`glbUrl` is the empty string, not `undefined`) and keep the existing synchronous
ghost path; splats are still placed via `placeComponent`.

**`light` vs `full` registration.** Both modes clear the preview flags, run
`resolveUniqueName`, fill `objectMap`/`idByObject`, register the root in the
`NodeRegistry`, add raycast aux targets and dirty the shadow map — so a
placeholder is addressable by path and hittable like any placement.
`full` additionally runs the naming-convention scan, `processExtras`
(signals / drives / components), behavior dispatch, LogicStep merge, snap-port
registration, the grouped-BVH rebuild and the `layout-content-added` event. A
placeholder has no `userData.realvirtual` to process, and running `processExtras`
twice would duplicate or orphan its registrations. `mode` defaults to `'full'`
everywhere — exactly one call site passes `'light'`.

While a placement is pending, **snap-point mating is skipped** (the box has no
real ports); grid snap, magnetic bbox snap and drop-to-surface work purely on the
AABB and stay active. Real ports become available for the *next* drag once the
swap has landed — a dropped object never re-snaps itself.

**Two cache layers, two kinds of de-duplication** (`core/engine/rv-model-cache.ts`
— owned by the viewer's placement instancer `viewer.placements`, not by the
planner plugin — and `core/engine/rv-asset-blob-cache.ts`): the blob cache de-duplicates in-flight
*fetches* per URL + catalog hash and persists verified bytes in the Cache API bucket `rv-assets-glb-v3`
(plan-508/2346; legacy `rv-planner-glbs` and `rv-assets-glb-v2` buckets are deleted on first open);
`ModelCache._inflight` de-duplicates in-flight *decodes*, which is what makes the
hover prefetch pay off — the drag's own `getOrLoad` joins the prefetch's promise
instead of decoding the same GLB a second time. Every caller still receives its
own `.clone()`; only the decode is shared. `getOrLoad(url, { signal })` detaches
*this* consumer on abort and deliberately lets the shared work finish, so
deleting one placement cannot tear down an unrelated second placement of the
same asset.

**Feedback and failure.** A pending placeholder pulses at 1.5 Hz through the
shared `GizmoOverlayManager` (`pending-pulse.ts`; `prefers-reduced-motion: reduce`
switches the pulse **off** rather than damping it), and a status tile in the
`'messages'` slot names each loading asset (`PendingLoadMessage.tsx`, no progress
bar — `LoadingManager.onProgress` is unreliable for GLTF). A failed load leaves
the placement in place and marks it red **and** dashed **and** badged, with
**Wiederholen** / **Entfernen** on the status tile. Retry bumps the load's
generation without creating a new undo entry — the placement itself was never
rolled back.

See [doc-lifecycle.md](doc-lifecycle.md) §3.4 for the swap order and the
cancellation paths, and [doc-layout-planner.md](doc-layout-planner.md) for
pivot, snap and library semantics.

### The Planner's Library window

The dropdown is fed from the **library source registry**
(`core/library/library-source-registry.ts`) — the same list the Projects
dashboard reads — and not from `LibraryStore.catalogUrls`. That is what puts the
**active project first, and makes it the default selection**: a project *is* a
library, and since plan-716 every document it owns (`scenes/`, `models/`,
`library/`) is one placeable kind, filtered by the existing folder chips rather
than by which folder it sits in.

| Source | Where the tab comes from | Tab id |
|---|---|---|
| Active project (or a bundled deploy) | registry provider `project` | `project:<projectId>` |
| Subscribed catalogs (URL / GitHub / bundled) | registry provider `global`, itself a bridge over `LibraryStore` | `global:<url>` |
| Asset Manager connections | `plugin.cloudStore` — the registry's `unity-asset-manager` provider is filtered OUT so each connection appears once | `am:<connId>` |

Three rules are easy to get wrong and are therefore pure, exported and tested
(`buildLibraryTabs`, `resolveDefaultTab`, `storeTabUrlOf` in
`LayoutLibraryPanel.tsx`; `tests/layout-library-panel-registry.test.ts`):

- **Selection persistence is split.** A `global:` pick still writes
  `LibraryStore.setActiveTab(url)` — a catalog can stay the default. A
  `project:` or `am:` pick cannot: `setActiveTab` ignores anything that is not a
  known catalog URL, so those go to the panel key `rv-planner-active-library`,
  which is also read first and can express every tab. A legacy bare-URL value is
  re-prefixed on read.
- **Deploy dedup, project wins.** A deployed standard catalog and the project's
  own `library/` list the same files. `crossSourceKeyOf`
  (`core/hmi/projects/assets-library-groups.ts`) is the canonical identity — the
  path below the last `library/` segment — and colliding entries are hidden from
  the *catalog* tab. A tab left with nothing disappears from the dropdown.
  Entries with no `library/` segment have no identity and are never deduped.
- **Dedup waits for `loaded: true`.** Deduplicating against a half-filled
  project source would make catalog cards blink out and back in during the async
  listing.

**Placing a project document.** Its catalog entry carries `glbUrl: ''`, because
`LibrarySource.resolveAsset()` mints a fresh, volatile `blob:` URL per call.
Every placement path — drag, click, snap, duplicate, restore, preview — goes
through the single `LayoutPlannerPlugin.loadEntryModel(entry)`, which finds the
owning source by asset id (`findRegistryOrigin`) and loads through
`ModelCache.getOrLoadResolved(cacheKey, resolve)`. The cache key is the asset's
stable identity, `resolved:<providerId>:<sourceId>:<entryId>` — never the URL,
which would guarantee a cache miss every time — and the cache owns the
`revokeUrl` obligation in the success, failure *and* abort paths. Saving the
document in the editor evicts that key (`document-saved`), so the next placement
re-reads the new bytes.

### Public material-flow kernel contracts

DES uses one engine: `DESRunner` with material-flow behaviours. `DESPlugin` and the
native `DESSource`, `DESSink`, `DESStation`, `DESStorage`, `DESConveyor` and
`DESDowntime` components are removed. When a loaded file carries one of these
types, binding in DES mode reports Problems code `des-legacy-component` with the
node path and replacement type: `Source`, `Sink`, `Station`, `Storage`,
`Conveyor` or `Downtime`, respectively. Replace the component; there is no import alias.

`Storage` with `AutoRelease=false` releases as soon as its successor can accept.
With `AutoRelease=true`, `AutoReleaseDelay` is a minimum dwell time per MU.
Warmup resets statistics at the exact configured simulation time, before model
events at that time. An explicit batch/API seed takes precedence over the scene's
`MasterSeed`. Batch Cancel interrupts the current replication; only completed
replications contribute to batch KPI aggregates. How the seed feeds per-component
RNGs, stochastic `Downtime` and the stochastic fleet takt: see
[Seeded RNG and stochastic timing](doc-path-fleet-control.md#seeded-rng-and-stochastic-timing-plan-2051-plan-2060).

**AGV mid-run fault (plan-2053).** `Downtime` can also target an `Agv` instance mid-run — point
`TargetComponentPath` at the vehicle's DES path, same as targeting any other material-flow
component. No new signal or component is needed: the existing `DESComponent.setFailure()` /
`Agv.des.onFreeze` / `onResume` contract already freezes the vehicle with a real deceleration
profile (no teleport stop) and resumes the same task at the same traveler position, including its
remaining service time, when the repair ends. The vehicle keeps every zone it already held across
the fault — there is no automatic release of lookahead reservations while frozen (that extension is
a separate, later follow-up). Covered by `tests/des/agv-downtime-fault.node.test.ts` (freeze/resume
timing + zone-holding) and `tests/des/pallet-yard-fault-determinism.node.test.ts` (seed determinism
on a real PalletYard scene, opt-in via `RV_FAULT_DETERMINISM=1`).

The public material-flow API describes event-safe state without importing the
Community DES core plugin (`src/plugins/des/`). `MaterialFlowSelf` exposes the MUs currently held by a
component through `self.mus`, together with `currentLoad`, `reservedLoad`,
`downstreamFreeCapacity()`, `reserveDownstream()`, and `reservation()`. A
`ReservationRecord` is JSON data for one active capacity promise; it identifies
holder, target, optional port, quantity, and optional carrier slots by stable
`MuRef`. The runtime `ReservationHandle` commits a batch atomically or rolls the
record back.

`FrozenDescriptor` is the JSON-only representation of scheduled work paused by
a component failure. It stores the named action, optional MU reference, payload,
remaining time, and position/path tween data. No live event or tween handle is
part of this contract, so the DES runner can resolve actions and paths again
after snapshot restore.

`self.pathTween()` creates a data-only path tween for a duration event. Persisted
events use a stable `pathRef` plus arc-length addresses in metres; FastForward
does not write transforms and settles the MU at the exact path position when a
visual is available again. The same `self` surface also provides convention-based
node access (`find()`/`findAll()` for single or multiple transport axes), typed
signals, ports, scheduling, statistics, MU transfer/spawn, and the snapshot-safe
`self.prop` state bag.

`self.axesTween(anchorRef, phases, ease)` creates a JSON-safe multi-axis spec.
Each phase uses normalized `at0`/`at1` event-window fractions and stable drive
paths, so one duration event can stage several robot poses. The public
`TweenRegistry.addDrive()` options expose `ease: 'linear' | 'scurve'` and
`writePolicy: 'always' | 'finalOnly'`. `finalOnly` suppresses intermediate axis
writes while FastForward is active; reasoned `settle()` calls distinguish normal
event-time settling from the final FastForward-exit pose.

## Shared asset links (`?glb=`)

One URL, one parameter, and whoever opens it stands in front of the running
machine — no login, no install (plan-386).

```
https://web.realvirtual.io/?glb=s:<id>                       # hosted by us
https://web.realvirtual.io/?glb=https://host/pick-cell.glb   # hosted by you
```

**There is no content type in the link.** A component, an assembly and a whole
plant are all a GLB and all land in the same viewer. What the thing *is* lives
in the file (`rv_share.level`) and only matters at the moment of escalation.

| Form | Meaning |
|---|---|
| `?glb=s:<id>` | a share **we** host. Opaque: the link carries no storage address and is resolved at runtime to a short-lived signed URL. Buys revocation, a reason code on `410`, and access counts. A hurdle, **not DRM** — the browser has to load the bytes eventually. |
| `?glb=<absolute http(s) url>` | your own host (GitHub raw, a CDN, your server). Nothing is uploaded and no sign-in is needed. |

### Security and trust

The Share dialog offers three transports for a single GLB or a package when
`share.receiverChoice` is enabled (development). It defaults to **Link + password**
on every opening. The transport determines provenance. `rv_share.level` and
the package's `shareMeta.level` still classify the document.

| Selection | Uploaded bytes and provenance | Link, reload and bookmarks | Automatic live access |
|---|---|---|---|
| Link + password | RVE1, KDF 0, `share-encrypted` | Copy the `#k=` link and send the password separately. **Copy link with password** includes `&pw=`. Both secrets are removed on opening. Reopen the original link after a reload. | Yes, for this opening |
| Link with key | RVE1, KDF 1, `share-link-key` | Anyone with the link can open it. The viewer captures and removes `#k=` early and restores it only after every chunk authenticates. Reload and bookmarks work without a hosted key store. | No |
| Open link | Readable GLB, `share-open` | No fragment. Anyone with the link can download the file, including when export controls are hidden. Reload and bookmarks work. | No |

All three allow the main document's sandboxed code under `share-main`. A fully
validated package extends this permission to its documents for this opening.
Encrypted input requires verified, authenticated decryption. Opening a link
with a key alone or an open link never authorizes an existing live connection.

With the gate closed the original password dialog and combined link remain.
KDF 1 and plaintext packages are refused. Plain single files and existing
password links, including links containing `&pw=`, remain readable. The
commercial decryptor is required for either encrypted transport. Packages
also require `share.placements`. With both the choice and mode gates enabled,
authors can select any receiver workspace or leave **Normal** selected.

The independent `share.largeEnvelope` development gate raises the limit from
250 to 700 MiB including encryption overhead, subject to the server limit.
Browser uploads use Blob parts, incremental SHA-256 and 4 MiB RVE1 frames.
An exact Content-Length lets the commercial receiver authenticate frames
directly into one plaintext buffer, including 16 MiB CLI frames and legacy
single-frame files. Mobile recipients see a desktop recommendation and
**Open anyway** for declared sizes of 250 MiB or more. Without a usable length,
desktop and mobile clients buffer the file up to the smaller of the download
budget and 250 MiB.
The gate also covers plaintext GLBs and packages.

### Boot order

Precedence on boot: `?doc=` > `?scene=` (a permanent alias, redirected to `?doc=`) >
`?glb=` > `?model=` > the last open document > `defaultModel`. `&mode=` selects
an initial workspace subject to the [receiver workspace lock](#receiver-workspace-locks-beta).

### The demo is a project

Since plan-726 there is no channel that opens "the demo model". `public/demo-realvirtual/project.json`
is an authored, checked-in manifest — `id: prj_sample`, slug `demorealvirtual` — and it
is the single source of truth for what the demo contains and what it starts with. All
four delivery channels boot through it:

| Channel | What happens |
|---|---|
| Hosted demo (`web.realvirtual.io`) | `/` opens the project and loads its start document straight into 3D. No dashboard in between. |
| Community download (CONNECT embed) | The gate's "Start the demo" opens the same project and the same start document out of the bundled manifest. |
| Dev checkout | Identical, because the manifest is in `public/demo-realvirtual/` and is served in dev too. |
| Share / embed links | `?doc=<id>` addresses a document of that project; `?project=demorealvirtual` selects the project by slug. |
| Planner entry link | `?entry=planner&library=<slug>&part=<documentId>` (plan-2321): consent first, then a NEW `Planner - <date>` document in the browser project, hosted library attached, `library.reveal` highlights the part. `?doc=<id>` of a document that only the browser project lists is looked up by exact id there (strict manifest read) and opens in the requested mode; otherwise the named missing-document error. |

Three rules follow from it, and each of them is load-bearing:

- **The document ids are derived, never invented.** They are
  `stableDocumentId(path)` — the same function that produces the ids
  `openDocument()` writes into the address bar. A hand-written id would break
  every `?doc=` link the app itself has already handed out.
- **The demo is read-only.** `BundledBackend` is HTTP; there is nothing to write
  to. Saving goes through the existing "Save into project as…" path and lands in
  the writable *My Workspace* project.
- **A missing or invalid manifest does not create a synthetic project.** Check the
  manifest request in the browser Network panel and the logged load error. Repair
  the path, JSON or hosting configuration before expecting its documents to appear.

The start-document reference is matched leniently by `findStartDocument()`: exact
path, then id, then a *unique* file name. That last branch exists because five
delivered customer manifests carry a bare filename against a `models/`-prefixed
path; an ambiguous name is refused rather than guessed.

A directory is storage, not a catalogue: only documents declared in the project's
manifest appear as project documents. See [Projects and saving](doc-projects.md).

### Demo gallery and "Try this" (Showcase, plan-2709)

The Welcome window lists the demos as cards grouped by topic, and a demo opens with a small
**Try this** card bottom left. Both read one root component, **`Showcase`**, at the document root
(`scenes[0].extras.realvirtual.Showcase`, next to `SceneSettings` and `WebStartLayout`). It is
web-only UI metadata without runtime behaviour and travels with the GLB (copy, library, share link).

| Field | Type | Meaning |
|---|---|---|
| `Category` | one of the fixed ids in `src/core/project/rv-showcase.ts` | `robotics`, `packaging-material-flow`, `layout-planning`, `virtual-commissioning`, `process-industry`, `discrete-event-simulation`, `3d-hmi-maintenance` (label *Machine information system & 3D HMI*), `cad-import-engineering`, `simulation-physics` (label *Simulation & physics*). Empty = no card |
| `Order` | int 0-9999, default 100 | sort key within an area (featured cards first, then `Order`, then name) |
| `Featured` | bool | the card leads its area |
| `TryThis` | up to 3 texts, 1-120 characters | the steps on the Try this card; English for the public demo |

The welcome gallery groups categories into areas defined by `SHOWCASE_GALLERY_AREAS` in `rv-showcase.ts`.
The demo shows *Machine information system & 3D HMI*, *Virtual commissioning (PLC)*, *Layout planning &
discrete event simulation* (Layout Planner and Pallet Yard share one area), *Robotics*, and *Simulation & physics*
last.

**Where it is edited.** Inspector, root node, *Model settings ▸ Showcase* in the asset editor: *Add Showcase*
is `editor.addComponent {path: <root>, type: 'Showcase'}`, each field a `component.setFields` (undo step,
macro line). There is no planner/viewer route that creates the component: `editor.addComponent` answers
"Not in editor mode" there.

**The row cache.** The gallery never opens GLBs. Each manifest row carries `documents[].showcase` as a cache of
the block (documents-projects 3: the bytes are the truth). Folder and browser projects refresh it in the
extras scan (`EXTRAS_SCAN_GENERATION` 3). Bundled and hosted projects are never scanned, so their checked-in
`project.json` must carry the cache: the Private guard `tests/project-manifest-document-info.node.test.ts`
(*demo Showcase cache*) compares every GLB row of every `kind: demo` project (plus
`public/demo-realvirtual`, Festo excluded) with its bytes. After a change refresh the rows with
`node scripts/lib/library-document-info-check.mjs --refresh-showcase <project-folder> --write` (Private),
together with `sha256`/`sizeBytes` and the reference-baseline row of the changed GLB.

**How the demo content is maintained** (plan-2709 P4, script `<WS>/rv-tmp/2709/set-showcases.mjs`):

- Editor-saved demos (Laser Welding, its Motion variant, Palletizing Cell): the real command through
  Private `scripts/glb-command-run.mjs apply --project <folder> --doc <documentId>`. `--doc` boots that row
  instead of the start document, so the asset editor saves it under its own name and id; `--web-public
  <folder>` does the same for a WEB `public/<folder>` project. The output is checked before it replaces the
  file: only `Showcase` and the recorded macro may change.
- Generated demos: the generator owns the block (files-models 3). `tools/des-examples/pallet-yard.mjs`
  writes `DEMO_SHOWCASE` into the size-2 demo.
- Not yet set (plan-2709 P4 report): `DemoRealvirtualWeb.glb` (Draco; an editor re-export would decompress
  it), `DemoPlanner.glb` (a planner document), `fmu-demo.glb` (an app save rewrites its FMU signal references
  to unresolved and drops `SceneCamera`), and the generated `DeltaSortingLine.glb` and
  `MuJoCoWalker.glb` (their generators no longer reproduce the checked-in bytes, or need procured payloads).

**Try this.** The feature `try-this` activates on `component:Showcase` and reads `TryThis` from the root of the
loaded model (not from the row), so it also works for a shared GLB without a project row and follows undo/redo.
It shows once per document (key `rv-try-this-seen:<projectId>:<docId>`, for a share
`rv-try-this-seen:share:<identity>`), never under a startup modal, in `mode=viewer`, first-person or XR, and
reopens from *⋯ ▸ Try this* in the view group.

### Game View

When a build includes a bundled demo with a readable manifest, Game View shows a **Back to demos**
Home button in the upper left. It links to the viewer's start page with `?welcome=open`, dropping
the current document link. The page reloads, opens the Welcome gallery once and removes `welcome`
from the address. A link that also specifies `doc`, `project`, `projectUrl`, `scene` or `model` keeps
its destination without opening the gallery. The full HMI and recordings omit the Home button.

### Receiver workspace locks (beta)

Gate `share.modeLock` (`beta` in `release-gates.json`) controls the Model settings >
Sharing group, the Share dialog's **Opens as** choice and application of link/model locks.
Start-layout coexistence is ungated. New models use `SceneSettings.Start*`;
`WebStartLayout` is deprecated for new models, while existing models continue to show and edit
it in Model settings > Start. Presence of `SceneSettings.StartEnabled`, even `false`, selects
the entire SceneSettings start block; otherwise an existing `WebStartLayout` remains the source.

The Share dialog defaults to **Normal — model settings decide**, which omits `rv_share.mode`.
With `share.receiverChoice`, authors can choose `viewer`, `hmi`, `commissioning`, `des`
or `planner` independently of the current workspace. Otherwise **In this workspace**
offers only the active receiver mode. The choice is stamped in `rv_share.mode` or
`shareMeta.mode` before upload. The URL and the source model's `SceneSettings.ShareLockMode`
stay unchanged.

The first valid mode registered in this build wins:

| Priority | Source | Lock source id |
|---|---|---|
| 1 | Deployment `settings.json` `mode.lock` | `deployment` |
| 2 | Share-link metadata `rv_share.mode` | `share-link` |
| 3 | Main model `SceneSettings.ShareLockMode` | `model` |
| 4 | Demo-tier viewer fallback | `demo` |

Link/model locks accept the five receiver modes above. Invalid, unknown or unregistered
values fall through to the next source. `ShareLockMode: "none"` supplies no model lock;
it does not cancel a link/deployment lock or the demo fallback. Deployment locks apply
independently of receiver detection; link, model and demo policy use the current document's
load origin:

| Current document origin | Receiver? |
|---|---|
| Share boot with provenance `share`, `share-encrypted`, `share-link-key`, `share-open` or `own-url` | Yes |
| A document delivered by the deployment with `appConfig.hostedDeploy === true` | Yes |
| Locally linked project, including one with `kind: 'customer'` | No |
| Project deep link without hosted delivery | No |

Project kind or URL parameters alone never establish receiver status, so opening one's own
model locally does not apply its model lock. Start and sharing fields in placements do not
set the parent document's policy.

`ModeManager.lock` records the source and, for receiver locks, the logical document generation
(`docGen`). A new document/project open releases link, model and demo locks and reevaluates
the origin. Internal reloads retain the logical open's origin and policy. Deployment locks
survive document changes; stale loads cannot install a lock on a newer document. The load
awaits the locked mode's activation before the start layout applies, so `SceneSettings.StartMode`
or legacy `WebStartLayout.Mode`, a restored workspace or `?mode=` cannot override the lock.

Every lock hides the workspace selector and refuses switches to another mode. TopBar hides
the simulation controls/status only for source `deployment`. Under `share-link`, `model` or
`demo`, the clock, Play/Pause, Reset and speed controls remain available, subject to the normal
slot and visibility rules. A locked Commissioning workspace still allows its Hierarchy,
Inspector and PLC editor, including editing and compiling PLC code (read-only when the model
also sets `ShareEditLocked`, see below). A workspace lock grants
no save/export permission: demo shares remain transient and their export/save restrictions
still apply.

#### Model and export locks for receivers (plan-2563 F10/F11)

Model settings > Sharing also carries two switches of the main model's `SceneSettings`. They
apply to the same receivers as the workspace lock (table above), behind the same gate, for the
current logical document open (`rv-receiver-restrictions.ts`); the author's own project is never
restricted. A receiver load is fully locked from before its root, bytes or plugin callbacks are
published until the model's own switches are read; later loads of the same open (internal
reloads, also without share provenance, or after a switch was edited) can only add, never relax.

| Field | Label | Receiver cannot |
|---|---|---|
| `ShareEditLocked` | Lock model | change the model at all: every non-read-only command with a scope or macro line is refused by the registry gate (`componentMutationRefusal`, UI and `web_execute` alike), the inspector and Model/Document settings are read-only (`readOnlyInspector` overlay), `RvDocument.applyOp` refuses model ops (camera and DES run configuration stay), variant authoring (create, rename, describe, edit, delete) is refused in the variant store and its commands while switching to an existing variant stays, `document.usdExtrasCommit` is refused, the Editor and Planner workspaces stay closed (a link/model lock naming Planner falls through to the next source; only a deployment `mode.lock` keeps Planner, a combination whose drag gestures are not covered), the PLC editor is read-only and `plc.deploy` (panel and MCP alike) accepts only the program's authored code. Viewing, simulating, operating and running the PLC remain. |
| `ShareExportLocked` | Block saving and export | save or save as (`web_document_save` included), export GLB/USD/PLC source, share again (`share.open`, also a share dialog left open), open the share in the full app, or copy/duplicate documents into a project or library during that session. `isSharedModelExportLocked()` answers for this case as for demo shares. |

**Not copy protection.** Both are locks of the application and its commands, in every
combination. The receiver's browser holds the model bytes; someone with browser developer
tools can still read them. The Share dialog states what the chosen combination does and that it
is no copy protection. `ShareEditLocked` alone still lets a receiver save an unchanged copy into
an own project, where the receiver is the author; `ShareExportLocked` alone lets a receiver
change the model for the session without keeping the result.

### Script trust

An HTTP(S) origin consists of scheme, host and effective port. The origin
check requires verified bytes from the viewer's origin. On the shared
origin `https://web.realvirtual.io`, sandboxed WebComponent scripts and
parametric Sandbox rules can qualify across deployments when the CONNECT
restrictions below do not apply.

On the shared origin `https://web.realvirtual.io`, runtime JavaScript siblings
and external plugins use the remembered per-project decision even for the
project in `settings.json`. A known origin lets the browser remember that
decision without granting automatic trust. The viewer checks for a matching
bundled module before requesting consent. A match can run automatically only
with evidence under the viewer's own deployment directory. For a viewer at
`/demo/`, this includes `/demo/projects/` and excludes `/examples/`.
Neither the configured project nor a query parameter changes this directory.

For HTTP(S) projects, runtime JavaScript and external plugins share the key
`project:<manifest directory URL>:<encoded project ID>`. The directory comes
from the verified `project.json` response URL and includes its trailing slash.
The same ID under `/demo/` and `/b/p/` gets separate decisions. Old ID-only
grants cannot authorize HTTP projects. Local and OPFS projects keep their
local identities, and CONNECT folders keep their canonical folder identities.

Only the exact page origin `https://web.realvirtual.io` can bypass the CONNECT
allowlist. A `rv_connect_origin=1` cookie or an error reading cookies enforces
it there too. All other origins, including loopback, use the allowlist even
with `hostedDeploy: true` and no cookie.

The allowlist covers `/` and `/index.html` exactly, files under `/assets/` and
`/p/`, and the same-origin project directory below the root configured by
`projectUrl` in `settings.json`. `?projectUrl=` cannot expand the list. The
check rejects encoded separators and encoded percent signs. `/project-folders`
remains excluded everywhere.

Vite emits the viewer entry and its chunks under `<deploy>/assets/`. The
viewer derives its deployment directory from the executing module's
`import.meta.url`. Navigation, SPA fallback routes and HTML `<base>` have
no effect on this check. A build under `/app/6.11.3/assets/` includes the
`/app/6.11.3/` subtree even on a deep link and excludes `/app/other/`.
Only same-origin builds below the root qualify. Loopback hosts, a CONNECT
marker cookie, blocked cookie access and Vite dev source paths add no
deployment directory. For code consent, relative `projectUrl` settings resolve
against the eligible build directory or, when none qualifies, the origin root.
Opening CONNECT at `/api-bridge/` cannot add that route to the allowlist.

Vite indexes the GLBs it ships under `demo-realvirtual/` and `library/` by
build-relative path and SHA-256. A separate index covers project manifests.
The viewer checks the indexes against hashes in the build and verifies each
document at the parser, including library placements. Vite dev derives the
same lists from its public directory on demand. A match can authorize
sandboxed scripts and matching build modules on CONNECT and loopback.
Runtime siblings, external plugins and live connections keep their own checks.
If consent is required before the UI mounts, the startup request waits for
the dialog host. A missing host at the end of startup denies execution.

Each manifest, document, placement ancestor and executed module needs
evidence. A redirect, a URL string or a decryption key alone cannot supply it.
Encrypted bytes need a verified key and successful authentication of the
complete envelope. A plain glTF document (binary or JSON) on an encrypted
deployment opens with unknown code origin regardless of its filename.

Browser edits, overrides, sidecars, saved drafts and authoring loads keep the
original document's origin. A drop, an imported file or a foreign part does
not inherit the surrounding project's permission. Serve only operator-controlled
files on the viewer origin. Share downloads must use a separate origin from
both the viewer and `https://web.realvirtual.io`.

**Trusted code sources** (plan-2559) is a browser setting under **Settings > Security**,
initially `https://library.realvirtual.io`. Explicit `[]` stays empty; storage write failures
are shown and do not pretend to remove a source. Entries are exact HTTPS origins (HTTP only
on loopback), without paths, credentials or wildcards. The setting is not model/project data
and cannot be supplied by a sidecar, overlay or URL option.

The content rule inventories exact `nativeConsentKey(runtime, code)` keys for `WebComponent`
and `Sandbox` in verified, directly fetched GLB bytes, before parsing/overrides/sidecars.
Redirects and constructed responses supply no proof. Contained child GLBs are read recursively
through `unpackChildFamilies()` from BIN bufferViews; `DocHash` and `Path` are never resolved
as substitute content. Runtime names and text are not normalized. Native `Three` generators
and project `scriptRef` retain their separate consent rules.

Keys and their source origins live only in this tab. Exact known code can run without a prompt,
including inside a foreign outer document or a later foreign document. Changed
Online Library code or missing evidence can trigger a prompt. When the content
rule applies, a mix of recognized and unknown scripts prompts for the whole
document. Every running instance participates in Live decisions, including text passed
directly to reload. Sandbox execution uses the checked immutable `(runtime, code)` snapshot;
a family changed during the gate or input resolution is refused.

Removing a source revokes its evidence for subsequent loads (keys also proven by another listed
source remain). An intake overlapping a policy generation change contributes nothing. A warm
cache can rebuild evidence only with its existing verified byte-origin metadata. Limits are
2,048 keys, 4 Mi source characters, 4 concurrent hashes/intakes, 8 child levels, 256 GLB
documents, 64 MiB of unpacked child bytes, and 4,096 key/source links. Exhausted budgets leave
the ordinary consent path. Unknown text is not memoized and no explicit grant is written.

`web_query({command: "codeConsent.trustedSources"})` and `web_status.codeConsent.trustedSources`
report origins, generation, evidence counts and source-specific matched keys. Matching at a
consent gate is not proof of a successful script run. Intake and first matches are logged.
There is no dedicated command/tool to write this setting. The existing `web_scene_query` page
JavaScript can still write browser storage; this accepted residual risk remains for plan-2560.
The trusted-code-source setting covers **all paths** on a listed origin,
including uploads and proxies. Control of the Bunny library zone or its DNS/TLS
can supply trusted code. Content recognition provides no publisher signature
or guarantee about code that interprets parameters as executable text.

Live trust still follows the original load classification. A foreign part
can run recognized sandboxed scripts while its Live classification stays
foreign. Foreign `?model=` sources stay transient. Use **Save into project as…**
to keep an edited copy.

Local input, browser projects (OPFS) and CONNECT project folders keep the
existing `?scripts` and `allowScripts` rules. Even on the viewer origin,
CONNECT folder routes are excluded from automatic code permission. If the
remote origin or manifest directory cannot be verified, **Allow for this project**
covers only this opening. Closing either prompt or pressing Escape declines.
Automatic decisions create no stored grants.

`runSceneQuery` (`new Function` in `rv-mcp-observe-tools.ts`) can write localStorage consent; this is an accepted, documented residual risk (decision 2026-11-12): whoever drives the AI tool already has access to the page. A follow-up plan will move the query out of the page context.
For foreign or unknown scripts without a trusted-code match the viewer asks **Run scripts?**, showing the
script count and origin. **Run** starts them; **Don't run** leaves them off,
with **Ask again** in the Script panel. The dialog also appears in Viewer mode,
where the Script panel is hidden. It has no default action; Escape declines.
DES material start waits for script consent to finish. Answer the open dialog
before the DES run can start producing material.

For a known HTTP(S) origin with no controller connected, **Always for &lt;origin&gt;** remembers permission
for that origin. Review and remove these permissions in **Settings > Security >
Script consent**; the next load asks again. If browser storage is blocked, the
choice remains in memory for the session. Without a dialog host, scripts that
need consent stay off. Permission to run scripts does not enable interface
auto-connect, CONNECT streaming or live signal binding.

The live gate asks separately. Starting untrusted scripts with an industrial
interface or CONNECT stream already attached shows **Scripts can write signals
to the machine**, with **Run** and **Don't run**. Declining keeps the connection
open and the scripts off. Connecting while untrusted scripts are running offers
**Connect and keep scripts running**, **Connect and stop scripts**, or **Cancel**.
Stopping disposes the scripts and prevents hot reload or plugin toggling from
restarting them until the next document load. Stored **Always** permission does
not answer a live question; live consent applies to the current document and
session, with no **Always** option.

Share links (`?glb=`) keep their existing loading behavior: the main document's
scripts run without this initial question. A later manual live connection still
asks about running untrusted scripts. Consent answers are user decisions with
no registered command or MCP answer path; `web_status` exposes only whether a
consent question is open (`consentOpen`) and the trusted-source evidence described above.

CONNECT's per-interface `AllowWebToPlc` switch is the final brake against writes
from foreign links and is **off by default** (`false`). Even sandboxed scripts
can write model signals; with live feedback enabled those values can reach PLC
inputs. Approving scripts or live connections in the viewer does not open this
gateway switch. Enable it only for the intended interface and model.

### Trusting a shared model with your own plant

Only opening a share with a key and password automatically enables external
signal bindings, interface auto-connect and the CONNECT stream. Local signals
and simulation work independently. In the full Commissioning workspace the
banner reports session access for a password link. **Link with key** and
**Open link** require confirmation for live access. **Allow for this load**
replays the current bytes without saving a grant. All three transports leave
the trust store untouched. The compact receiver layout hides this banner.

Legacy plain links and foreign URL loads retain their existing controls.

- **What is remembered:** the share id (or the normalised own URL) **plus a SHA-256 digest of the
  bytes that were loaded**, under the single localStorage key `rv-share-trust`. Foreign `?model=`
  loads read the own-URL record: both URL and digest must match. Different bytes behind the same
  URL fall back to untrusted and ask again. Share boot (`?glb=`) keeps its existing behavior and
  does not read these records to grant live trust on a later visit.
- **How it takes effect:** by reloading. All four gates are decided *during* the load, so the
  page re-enters the one path that is exercised on every visit rather than re-deriving the
  binding manager in a running viewer. The confirmation says so, including that unsaved changes
  to the shared model are lost — a shared link keeps no draft.
  If storage is blocked or the digest is unavailable, **Allow for this load** replays the current
  bytes with live permission for this load only; the next load asks again.
- **Withdrawing it:** the same banner offers *Revoke live connections* while a model is trusted;
  it deletes exactly that one record and reloads. Decisions about other shared models are
  untouched.
- **This is not a signature unlock.** plan-397's chain is a separate brake with its own key
  (`rv-sig-unlock:<model>`): an `invalid` or `unverifiable` signature stays gated after the trust
  decision until *Activate logic* is clicked on the signature banner. Trusting a model never
  writes, reads or bypasses that.
- **Writing stays CONNECT's decision.** Forcing, binding and MCP writes go through exactly the
  same functions as in the HMI workspace; whether they reach a PLC is decided by the CONNECT
  gateway's write access, not by the viewer.

### Share packages: models with placements (plan-2810, gate `share.placements`, beta)

A document with placements is shared as a **package**: one container GLB (`asset.generator =
realvirtual-share-bundle`, no scene) whose BIN chunk holds the saved main document and every document
it references, recursively, each UNCHANGED and once per distinct bytes (sha256). The manifest
(`asset.extras.realvirtual.shareBundle`, V1, closed schema) lists files, logical documents (id, scope,
origin `project`/`library`, licence and attribution from the library catalog — a library part without
a licence id refuses the share), the edges `{from, ref, to}` with a discriminated `ref`
(`doc`/`path`/`url`), the placement count and `shareMeta` (name, receiver mode, level). The share stamp
lives in `shareMeta`, never in the main document, so a signed main document stays valid.

- **Author** (`rv-share-package-author.ts`, `rv-share-bundle-collect.ts`, lazy): only the share dialog
  builds packages (`prepareShareBytes(..., { allowPackage })`); Multiuser stays blocked. References are
  resolved with the instancer's own `sourceOf` in the scope of the document that writes them; placed
  content takes `placedContentScope` (the same rule the instancer uses). A socket value is looked up
  from the document that owns the socket (today's loader rule; plan-2813 changes loader and writer
  together). Missing, ambiguous or unlicensed parts are Problems entries of the producer
  `share-package` (stable ids, cleared by the next successful build and on a document change); the
  dialog only shows the refusal. P1 writes one contiguous container; the size line uses today's budget.
- **Receiver** (`rv-share-boot.ts` → `rv-share-package-receive.ts`, lazy): the container is checked
  completely before anything loads (every hash recomputed, edges equal the real references, no
  embedded/runtime markers or external uris, ≤ 5000 placements, licences present, depth and cycles).
  The main document loads from `bytes(root)` under the opaque base `rvpkg:` with the package as the
  exclusive reference source (`referenceSource`, plan-2812): no catalog, project or network request.
  Gate closed → the visitor sees a clear sentence. A plain single-file share is unchanged.
- **Lock and trust**: save, copy, export and re-share are locked for the open from the load's first
  byte (`receiver.exportLocked`, provisional before the model is published, kept by every reload and
  by the live-consent replay of the open). Reload and replay stay in the same open and keep source,
  provenance and `share-main`. The package documents' code runs without asking only for the
  WebComponent code texts read from the checked package bytes, only in the main document and in
  placement instances of the package source, and only until the first model edit or a hot reload of
  other code; a reload never brings a revoked consent back (contract-plugins 5a amendment, D23).
  This applies to every transport. Live access follows the security table above.

### What a shared link may and may not do

- **No trace at the receiver.** A shared link writes no scene draft, no
  active-scene pointer and no last-model entry — not even after editing (F7).
  The one exception is "Add to my library", which is the visitor explicitly
  asking. See doc-persistence.md § *Transient workspaces*.
- **Live connections** require the password transport or an explicit decision
  for this load. The local simulation can run with all external connections off.
- **Byte budget.** The download is streamed with a running byte count and an
  `AbortController`; `Content-Length` is treated as a hint, never as a limit.
- **`http(s)` only.** `data:`, `blob:`, `file:` and `javascript:` are refused
  before anything touches the network.

### Metadata travels inside the GLB

There is no sidecar. `rv_share` sits in the scene's `extras` and is written by
`exportAssetGlb(root, name, shareMeta)`:

```ts
interface RvShareMeta {
  v: 1;
  name?: string; author?: string; license?: string;   // SPDX short form
  level?: 'component' | 'assembly' | 'model';
  category?: string; footprintMm?: [number, number]; tags?: string[]; homepage?: string;
  expiresAt?: string;        // ISO 8601 — only when a deadline was chosen
  allowDownload?: boolean;   // false hides the receiver's download button
  mode?: 'viewer' | 'hmi' | 'commissioning' | 'des' | 'planner'; // share.modeLock (development)
}
```

Everything is optional: a GLB that was never stamped still opens, and the card
falls back to the filename plus the origin host. On re-export the block is
**replaced, never merged** — and dropped entirely when no `shareMeta` is
supplied, so a re-published file cannot keep claiming the previous author.

### Retention

Links **stay** by default: one in an offer or a piece of documentation should
still work in six months. The sender may choose a deadline (7 / 30 / 90 days)
when sharing, and can delete any share immediately from *My shared links*.
After either, the link answers `410` — with a reason code where the server
supplies one, so the viewer can distinguish "expired" from "deleted by its
owner" instead of guessing.

Uploading to us requires a sign-in (magic link, passwordless): we host the file
indefinitely, so it has to be attributable and the sender needs a way to clean
up. Sharing your **own** URL needs no sign-in — we host nothing.

### Where the code lives

| File | Role |
|---|---|
| `src/core/share/rv-share-target.ts` | the two `?glb=` forms; link builder and parser |
| `src/core/share/rv-share-fetch.ts` | streamed GET, byte budget, scheme whitelist, error classification |
| `src/core/share/rv-share-boot.ts` | the boot branch; calls `RVViewer.loadModel()` directly |
| `src/core/share/rv-share-meta.ts` | `rv_share` parsing and fallbacks |
| `src/core/share/rv-share-session.ts` | magic-link session, dialog draft |
| `src/core/share/rv-share-upload.ts` | signed upload client, my-shares, opaque-id resolver |
| `src/core/share/rv-share-escalate.ts` | "Open in realvirtual WEB" |
| `src/core/share/shared-asset-bookmarks.ts` | "Add to my library" |
| `src/core/share/rv-share-backend-contract.md` | the HTTP contract the server must implement |

## Architecture

```
src/
├── main.ts                              # Entry: viewer creation, plugin registration, HMI init
├── rv-test-runner.ts                    # Dev-only in-browser test runner
├── core/
│   ├── rv-viewer.ts                     # RVViewer facade (scene, sim loop, plugins, events)
│   ├── rv-camera-manager.ts             # Camera (projection, animation, viewport offset)
│   ├── rv-visual-settings-manager.ts    # Lighting, shadows, tone mapping
│   ├── rv-app-config.ts                 # App config singleton (settings.json, lock mode)
│   ├── rv-plugin.ts                     # RVViewerPlugin interface (lifecycle + optional UI slots)
│   ├── rv-behavior.ts                   # RVBehavior abstract base class (MonoBehaviour-like)
│   ├── rv-events.ts                     # Typed EventEmitter<TEvents>
│   ├── rv-model-plugin-manager.ts       # Per-model dynamic plugin loading/unloading
│   ├── rv-ui-plugin.ts                  # UISlot types, UISlotEntry
│   ├── rv-ui-registry.ts                # UIPluginRegistry (slot component lookup)
│   ├── maintenance-parser.ts            # MaintenancePanel content parser
│   ├── types/plugin-types.ts            # Shared plugin API types (decouples core↔plugins)
│   ├── engine/                          # Simulation engine subsystems
│   │   ├── rv-scene-loader.ts           # GLB loading, two-phase component construction
│   │   ├── rv-node-registry.ts          # Object discovery (path, type, hierarchy)
│   │   ├── rv-component-registry.ts     # Schema-based auto-mapping (C# → TS) + capability registry
│   │   ├── rv-model-config.ts           # Per-model plugin config (modelname.json + GLB extras)
│   │   ├── rv-plugin-loader.ts          # Dynamic ESM plugin loading
│   │   ├── rv-simulation-loop.ts        # Fixed 60 Hz accumulator (XR-compatible); speed factor = time scale (plan-2676)
│   │   ├── rv-debug.ts                  # Structured category-based debug logging + ring buffer
│   │   ├── rv-constants.ts              # Shared numeric constants (MM_TO_METERS, etc.)
│   │   ├── rv-coordinate-utils.ts       # Unity ↔ glTF coord conversions
│   │   ├── rv-active-only.ts            # Active-only sub-tree marker
│   │   │
│   │   │── # Components (ports of Unity C#) ───────────────────────────────
│   │   ├── rv-drive.ts                  # RVDrive (Drive.cs)
│   │   ├── rv-drive-simple.ts           # Drive_Simple
│   │   ├── rv-drive-cylinder.ts         # Drive_Cylinder
│   │   ├── rv-drives-playback.ts        # DrivesRecorder playback
│   │   ├── rv-drive-recorder.ts         # Drive data recording
│   │   ├── rv-replay-recording.ts       # ReplayRecording component
│   │   ├── rv-erratic.ts                # Drive_ErraticPosition
│   │   ├── rv-drive-sew-movilink.ts     # Drive_SEWMovilink (SEW MOVI-C control/status word)
│   │   ├── rv-drive-profidrive-speed.ts # Drive_ProfidriveSpeed (PROFIdrive telegram 1)
│   │   ├── rv-drive-profidrive-pos.ts   # Drive_ProfidrivePos (PROFIdrive telegram 111 / EPOS)
│   │   ├── rv-drive-festo-fhpp.ts       # Drive_FestoFHPP (Festo FHPP, Record Select + Direct mode)
│   │   ├── rv-drive-unidrive-motor.ts   # Drive_UniDriveMotor (control/status bits + int setpoints)
│   │   ├── rv-drive-proportional-valve.ts # Drive_ProportionalValve (dead band, hysteresis, spool)
│   │   ├── rv-drive-continous-destination.ts # Drive_ContinousDestination (destination change = start)
│   │   ├── rv-drive-pulse-encoder.ts    # DrivePulseEncoder (toggling pulse signal on a Drive)
│   │   ├── rv-mu.ts                     # MovingUnit (incl. instanced MU pool)
│   │   ├── rv-source.ts                 # MU spawner
│   │   ├── rv-sink.ts                   # MU consumer
│   │   ├── rv-sensor.ts                 # AABB sensor
│   │   ├── rv-sound.ts                  # Sound (Sound.cs) — procedural drive sound, eager part
│   │   ├── rv-sensor-recorder.ts        # Sensor history sampler
│   │   ├── rv-transport-surface.ts      # Conveyor surface
│   │   ├── rv-transport-manager.ts      # Sources → surfaces → sensors → sinks
│   │   ├── rv-path.ts                   # RVPath substrate (line/arc segments, rv_extras.Path schema)
│   │   ├── rv-path-network.ts           # Path graph (successors, routing hooks, project router)
│   │   ├── rv-path-traveler.ts          # Arc-length movement scalar along the path graph
│   │   ├── rv-spacing-controller.ts     # 1D arc-length headway (car following, raycast-free)
│   │   ├── rv-zone-registry.ts          # Zone reservation (control-point model, claim/release)
│   │   ├── rv-grip.ts / rv-grip-target.ts  # Gripping
│   │   ├── rv-signal-store.ts           # PLC signal pub/sub
│   │   ├── rv-signal-wiring.ts          # Signal routing (ConnectSignal)
│   │   ├── rv-connect-signal.ts         # Signal connection component
│   │   ├── rv-logic-step.ts             # LogicStep base + step types
│   │   ├── rv-logic-engine.ts           # LogicStep tree builder
│   │   ├── rv-pipe-flow.ts              # Process pipe flow propagation
│   │   ├── rv-tank-fill.ts              # Tank fill visualization
│   │   ├── rv-safety-door.ts            # Safety door / hazard zone halo
│   │   ├── rv-machining-registry.ts     # MachiningProvider seam (open, Three.js-free) + kill-switch
│   │   ├── rv-machining-volume.ts       # RVMachiningVolume (MachiningVolume.cs) — SDF grid + chunk meshes
│   │   ├── rv-machining-tool.ts         # RVMachiningTool (MachiningTool.cs) — cutter geometry (data-only)
│   │   ├── rv-machining-manager.ts      # Per-tick driver: sweep, segment coalescing, reset, signals
│   │   │
│   │   │── # Rendering, raycast, optimization ────────────────────────────
│   │   ├── rv-raycast-manager.ts        # Unified hover/click/XR raycaster
│   │   ├── rv-pick-utils.ts             # Shared pick predicates (isPickableMesh, findContentAncestor, isAuthoredHidden)
│   │   ├── rv-pick-backend.ts           # RaycastBackend over the baked chunks (triangle → segment → owner node) + the .raycast override
│   │   ├── rv-pick-structure.ts         # Own CPU pick structure: segments / clusters / SAH tree + ray traversal
│   │   ├── rv-pick-build.ts             # Pure build (Morton + radix sort + SAH), worker and inline share it
│   │   ├── rv-pick-build-port.ts        # Shared worker pool, epoch abort, inline fallback
│   │   ├── rv-pick-build-worker.ts      # Module worker wrapper around the build
│   │   ├── rv-instance-pick-index.ts    # RaycastBackend over real meshes (authoring loads / non-baked loads)
│   │   ├── rv-highlight-manager.ts      # Highlight overlays + edge glow
│   │   ├── rv-selection-manager.ts      # Selection state + events
│   │   ├── rv-gizmo-manager.ts          # Generic 3D gizmo overlays (sensors, etc.)
│   │   ├── rv-bake-pipeline.ts          # bake(): model → few chunks (uber + textured + per mover) — the ONE batching path (planner placements + loaded model, plan-753)
│   │   ├── rv-bake-registry.ts          # BakedAsset instances (cloned planner placements + the identity placement of the loaded model), chunk pick resolution
│   │   ├── rv-placement-instancer.ts    # THE placement primitive (viewer.placements): resolveBaked (one bake key) + materialize (one order) + deferred reload queue / whenMaterialized — viewer-owned, works without the planner
│   │   ├── rv-placement-integrate.ts    # Planner-independent registration of a placed subtree (naming scan, processExtras, drives, behaviors, LogicSteps) + the no-planner defaults
│   │   ├── rv-model-cache.ts            # ModelCache: decode + bake cache of placeable GLBs, document-scoped (moved from plugins/layout-planner/model-cache.ts, which re-exports it)
│   │   ├── rv-uber-material.ts          # Uber-material (PBR atlas-shared)
│   │   ├── rv-material-dedup.ts         # Material deduplication
│   │   │
│   │   │── # Plumbing ────────────────────────────────────────────────────
│   │   ├── rv-aabb.ts                   # AABB primitive
│   │   ├── rv-ring-buffer.ts            # Generic RingBuffer
│   │   ├── rv-group-registry.ts         # Group definitions and visibility
│   │   ├── rv-xr-manager.ts             # WebXR session management
│   │   ├── rv-xr-hit-test.ts            # AR hit-test reticle
│   │   ├── rv-avatar-manager.ts         # Multiuser 3D avatar rendering
│   │   ├── rv-mcp-tools.ts              # @McpTool / @McpParam decorators
│   │   ├── rv-component-event-dispatcher.ts # Per-component onHover/onClick/onSelect routing
│   │   ├── rv-auto-filter-registry.ts   # Type-based auto filter registration
│   │   └── rv-extras-validator.ts       # Dev-mode GLB extras parity checker
│   ├── audio/                           # Drive sounds — LAZY, loaded on first activation (plan-2019)
│   │   ├── rv-audio-engine.ts           # Page AudioContext (refcount), master per viewer, voice pool, panners
│   │   ├── rv-sound-sampler.ts          # Render-frame sampler: visible speed, edges, sim-time envelopes
│   │   ├── rv-synth-motor.ts            # Electric motor parameters (Large / Medium / Small)
│   │   └── rv-synth-pneumatic.ts        # Cylinder / hydraulic parameters + one-shots
│   └── hmi/                             # React HMI layout components (MUI-based)
│       ├── rv-app-config.ts             # DEPRECATED re-export barrel → import from core/rv-app-config.ts
│       ├── ui-context-store.ts          # Context-aware UI visibility (activateContext, useUIVisible)
│       ├── context-menu-store.ts        # Plugin-extensible right-click context menus
│       ├── visual-settings-store.ts     # Visual settings (shadows, light, cameras)
│       ├── search-settings-store.ts     # Search/filter settings
│       ├── rv-storage-keys.ts           # Central localStorage key registry
│       ├── App.tsx                      # Root layout (minimal public shell)
│       ├── HMIShell.tsx                 # SlotRenderer for plugin UI
│       ├── KpiBar.tsx                   # Top KPI card container (slot: kpi-bar)
│       ├── ButtonPanel.tsx              # Left sidebar with nav buttons (slot: button-group)
│       ├── MessagePanel.tsx             # Right message panel (slot: messages)
│       ├── settings/                    # Settings panel tabs (extracted from TopBar)
│       │   ├── ModelTab.tsx             # Model/renderer selection
│       │   ├── VisualTab.tsx            # Lighting, shadows, tone mapping
│       │   ├── InterfacesTab.tsx        # WebSocket/MQTT/ctrlX config
│       │   ├── DevToolsTab.tsx          # FPS, benchmarks, debug
│       │   └── TestsTab.tsx             # Feature test runner
│       ├── TopBar.tsx, BottomBar.tsx     # Top/bottom bars
│       ├── KpiCard.tsx, TileCard.tsx     # Reusable card components
│       ├── LeftPanel.tsx                # Standardized docked left panel
│       ├── MachineControlPanel.tsx      # Machine start/stop/mode control
│       ├── MaintenancePanel.tsx         # Maintenance step guides
│       ├── GroupsOverlay.tsx            # Group visibility toggles
│       ├── left-panel-manager.ts        # LeftPanel mutual exclusion coordinator
│       ├── layout-constants.ts          # Shared positioning constants
│       ├── shared-sx.ts                 # Reusable MUI sx style fragments
│       ├── chunk-row-labels.ts          # Chunk row labels "kind + size" + fold-row label (plan-505)
│       ├── rv-baked-geometry-section.tsx # Inspector section "Baked geometry" for a selected chunk (plan-505)
│       ├── chart-theme.ts              # Shared ECharts theme constants
│       ├── chart-constants.ts           # Chart color/size constants
│       ├── group-visibility-store.ts    # Group visibility state
│       └── tooltip/                       # Generic tooltip system
│           ├── tooltip-store.ts           # TooltipStore (useSyncExternalStore, priority resolution)
│           ├── tooltip-registry.ts        # TooltipContentRegistry (content-type → React, data resolvers, search resolvers)
│           ├── tooltip-utils.ts           # 3D→screen projection, viewport clamping
│           ├── TooltipLayer.tsx           # Tooltip renderer (glassmorphism, cursor/world/fixed)
│           ├── GenericTooltipController.tsx # Single headless controller — reads rv_extras + _rvPdfLinks, calls resolvers
│           ├── DriveTooltipContent.tsx    # Drive content provider + data resolver
│           ├── MetadataTooltipContent.tsx # RuntimeMetadata content provider
│           ├── PipeTooltipContent.tsx     # Pipe/flow content provider
│           ├── PumpTooltipContent.tsx     # Pump content provider
│           ├── TankTooltipContent.tsx     # Tank content provider
│           ├── ProcessingUnitTooltipContent.tsx
│           ├── PdfTooltipSection.tsx      # Generic PDF links section (auto-stacked)
│           └── index.ts                   # Barrel export
├── private-stubs/                       # No-op fallbacks when private folder absent
│   ├── private-plugins.ts              # export function registerPrivatePlugins() {} // no-op
│   └── custom/
│       └── hmi-entry.tsx               # HMI entry (React root) — mounts core/hmi/App.tsx.
│                                       #   Imported as `@rv-private/custom/hmi-entry`;
│                                       #   the private build overrides it.
├── interfaces/                          # Industrial interface plugins
│   ├── interface-manager.ts             # Interface coordinator (mutex, auto-connect) — core: true
│   ├── interface-settings-store.ts      # Interface settings (WS, MQTT, ctrlX)
│   ├── base-industrial-interface.ts     # Abstract interface base class
│   ├── signal-transport-core.ts         # Shared transport/framing core
│   ├── signal-transport.worker.ts       # Off-main-thread signal transport worker
│   ├── reconnect-policy.ts              # Shared backoff/reconnect policy
│   ├── websocket-realtime-interface.ts  # WebSocket Realtime protocol
│   ├── mqtt-interface.ts                # MQTT protocol
│   ├── twincat-hmi-interface.ts         # Beckhoff TwinCAT HMI protocol
│   └── ctrlx-interface.ts              # Bosch Rexroth ctrlX protocol
├── plugins/                             # Plugin implementations
│   │  # Core (`core: true` — always loaded, survive model switches) ───
│   ├── sensor-monitor-plugin.ts         # Event-based sensor monitoring
│   ├── transport-stats-plugin.ts        # 10 Hz RingBuffer transport stats
│   ├── sound-system-plugin.ts           # Drive sounds of one viewer (Sound list, settings, lazy engine)
│   ├── camera-events-plugin.ts          # Camera animation done events
│   ├── drive-order-plugin.ts            # Topological CAM/Gear drive sort
│   ├── camera-startpos-plugin.tsx       # Per-model camera start position
│   ├── connection-system-plugin.ts      # Typed connections (edges, StopOnExit)
│   ├── kiosk-plugin.tsx                 # Kiosk / idle-tour mode
│   ├── signal-bind/                     # Signal-link mode, popover, drop targets
│   │  # Dev-only (NOT core) ────────────────────────────────────────────
│   ├── debug-endpoint-plugin.ts         # /__api/debug HTTP endpoint (dev)
│   ├── mcp-bridge-plugin.ts             # Claude MCP WebSocket bridge (dev)
│   │  # Optional / model-specific ─────────────────────────────────────
│   ├── layout-planner/                  # Planner mode: library panel, gizmos, placements
│   │   └── LayoutLibraryPanel.tsx       # Layout planner library panel (multi-tab)
│   ├── multiuser-plugin.ts              # Multi-user presence + avatars + relay
│   ├── webxr-plugin.ts                  # WebXR VR/AR support
│   ├── fpv-plugin.tsx                   # First-person WASD navigation
│   ├── annotation-plugin.ts             # 3D markers, labels, drawing
│   ├── rv-annotation-renderer.ts        # Annotation render helpers
│   ├── aas-link-plugin.tsx              # AAS / AASX linking + tooltip
│   ├── aas-link-parser.ts               # AAS detail per shell (nameplate, technical data, PDFs)
│   ├── docs-browser-plugin.tsx          # PDF / docs browser panel
│   ├── blueprint-plugin.ts              # Blueprint / 2D plan view
│   ├── drive-recorder-plugin.ts         # Drive recording (runtime)
│   ├── sensor-recorder-plugin.ts        # Sensor history recording
│   ├── order-manager-plugin.tsx         # Production order manager
│   │  # Demo model plugins (loaded per-model) ─────────────────────────
│   ├── demo/
│   │   ├── index.ts                     # Barrel exports
│   │   ├── kpi-demo-plugin.ts           # OEE/Parts/CycleTime demo data
│   │   ├── demo-hmi-plugin.tsx          # Demo KPI cards, buttons, messages
│   │   ├── robot-alarm/                 # FANUC CRX "Ask AI" alarm assistant
│   │   ├── machine-control-plugin.ts    # Machine start/stop panel
│   │   ├── maintenance-plugin.ts        # Maintenance checklists
│   │   ├── test-axes-plugin.tsx         # Manual axis control slider
│   │   ├── perf-test-plugin.ts          # Performance benchmark (?perf)
│   │   ├── DriveChartOverlay.tsx, SensorChartOverlay.tsx  # draggable chart overlays
│   │   └── OeeChart.tsx, PartsChart.tsx, CycleTimeChart.tsx, EnergyChart.tsx
│   └── models/                          # Per-model plugin entry points
│       └── DemoRealvirtualWeb/index.ts  # Registers demo model plugins
├── hooks/                               # React hooks (see hook table in extending guide)
└── ...
```

**Tests** live in [tests/](tests/) (Vitest browser-mode) and [e2e/](e2e/) (Playwright). For the current inventory run `ls tests/*.test.*`; for a particular suite, run `npx vitest run -t '<name>'`.

> **Note:** The `~` suffix in `realvirtual-WebViewer~` prevents Unity from importing `node_modules/`.

### Viewer controllers (plan-2364)

`RVViewer` stays the one public class: every member keeps its name, signature and place in the API (pinned by `tests/rv-viewer-api-surface.node.test.ts`; the plugin side — `PluginContext`, its facades and the registration methods of the listed seams — is pinned separately and versioned in `tests/fixtures/seam-surface.json`, see `doc-extending-webviewer.md` § *Seams: profile, contract test and surface version*). Its implementation is being moved, block by block, into internal controllers under `src/core/viewer/`; the public methods become one-line delegations. The controllers are not API and not part of `PluginContext` (plugins 1): they are constructed with the viewer itself (`new PluginHost(this, callPlugin)`) and read its private members with bracket access (`this.v['_lastLoadResult']`), so nothing becomes public and no getter objects are built. Per-load references (`_lastLoadResult`, `_currentModelUrl`, `_kernel` ...) are read from the viewer on every use, never cached. `src/core/viewer/**` counts as the viewer for the engine boundary (the engine imports nothing from it).

- `rv-viewer-plugin-host.ts` - plugin registry: `use`, overrides, enable/disable, lazy resolution, bake claims, tick snapshots.
- `rv-viewer-capture.ts` - video and still capture: preflight, `beginCapture` / `endCapture`, recording HMI.

A guard that reads `rv-viewer.ts` as text must read these files too (`tests/source-text-guard-inventory.node.test.ts`).

The line ratchet allows files over 2000 lines only to shrink (20-line tolerance), fails new files above 2000 lines, and keeps baselines in `tests/fixtures/file-size-ratchet.json` in WEB and the Private repo, lowered with `node scripts/file-size-ratchet.mjs --write`.

## Data Flow

```
Unity GLB Export (UnityGLTF + GLBComponentSerializer)
  → GLB with node.extras.realvirtual.{Drive, TransportSurface, Sensor, Source, Sink, ...}
  → Three.js GLTFLoader → node.userData.realvirtual.*
  → rv-scene-loader.ts: Two-phase construction (register nodes, then build typed instances)
  → LoadResult { drives[], transportManager, signalStore, registry, playback }
  → viewer: LogicSteps built once the scene is complete (placements materialised) → viewer.logicEngine
  → viewer.use(plugin) — Register plugins
  → SimulationLoop (60Hz fixedUpdate):
      1. LogicEngine         — LogicStep sequencing
      2. Playback            — Recording playback
      3. Plugins Pre         — Set drive targets (ErraticDriver, ReplayRecording, etc.)
      4. Drive physics       — Sorted: master before slave (DriveOrderPlugin)
      5. Transport           — Sources → Surfaces → Sensors → Sinks
      6. Plugins Post        — Sample data (SensorMonitor, TransportStats, DriveRecorder)
      7. Plugins Render      — Camera events, visual overlays
```

## Plugin System

All extensions use the `RVViewerPlugin` interface. `viewer.use(plugin)` calls `plugin.init?(viewer, context)`, giving each plugin a `PluginContext` — a narrower facade over scene, camera, controls, simLoop, and the signal/node/transport live-getters.

For convenience, extend `BaseViewerPlugin` (context-aware) or `RVBehavior` (MonoBehaviour-like, also context-aware) instead of implementing `RVViewerPlugin` directly:

```typescript
// Raw interface (for minimal plugins)
interface RVViewerPlugin {
  readonly id: string;
  readonly order?: number;              // Execution order (lower = earlier)
  readonly handlesTransport?: boolean;  // true = replaces kinematic transport
  readonly core?: boolean;              // true = always active, even in selective mode
  readonly slots?: UISlotEntry[];       // Optional React components for HMI layout

  onModelLoaded?(result, viewer): void;
  onFixedUpdatePre?(dt): void;          // Before drive physics (60Hz)
  onFixedUpdatePost?(dt): void;         // After drive physics + transport (60Hz)
  onRender?(frameDt): void;
  dispose?(): void;
}

// Base class (recommended for most plugins)
abstract class RVBehavior implements RVViewerPlugin {
  abstract readonly id: string;
  protected viewer: RVViewer | null;    // Auto-managed
  protected get drives(): RVDrive[];
  protected get sensors(): RVSensor[];
  protected get signals(): SignalStore | null;
  // Signal access by name (primary)
  protected getSignalBool(name: string): boolean;
  protected setSignal(name: string, value: boolean | number): void;
  protected onSignalChanged(name: string, cb): void;  // Auto-cleanup
  // Generic component discovery (like GetComponent<T>)
  protected find<T>(type, path): T | null;
  protected findAll<T>(type): { path, instance: T }[];
  // Lifecycle hooks
  protected onStart?(result): void;     // Like MonoBehaviour.Start()
  protected onDestroy?(): void;         // Like MonoBehaviour.OnDestroy()
  protected onPreFixedUpdate?(dt): void;  // Before drive physics
  protected onLateFixedUpdate?(dt): void; // After drive physics
  protected onFrame?(frameDt): void;    // Per render frame
}
```

### Registration

Plugins are registered via `viewer.use()` (eager) or `viewer.registerLazy()` (code-split):

```typescript
// Eager registration — plugin is always bundled
viewer
  .use(new DriveOrderPlugin())
  .use(new SensorMonitorPlugin());

// Lazy registration — Vite code-splits into a separate chunk
viewer.registerLazy('maintenance', () => import('./plugins/maintenance-plugin'));
viewer.registerLazy('multiuser', () => import('./plugins/multiuser-plugin'));
```

Lazy plugins are only loaded when a model requests them (via `rv_plugins` or `modelname.json`). This keeps the initial bundle small.

### Plugin Resolution

When a model requests a plugin by ID, the viewer resolves it through a three-level chain:

```
1. Already registered (via use())        → return existing
2. Lazy built-in (via registerLazy())    → import chunk, instantiate, use()
3. External plugin (models/plugins/{id}.js) → dynamic import(), use()
4. Not found                             → null (no crash)
```

External plugins are pre-built `.js` files placed in `models/plugins/`. They must export a default class or instance implementing `RVViewerPlugin`.

### Activation Modes

Plugin activation depends on whether the model declares an `rv_plugins` list:

| Mode | Condition | Behavior |
|------|-----------|----------|
| **ALL-MODE** | No `rv_plugins` declared anywhere | All registered plugins receive `onModelLoaded` |
| **SELECTIVE-MODE** | `rv_plugins` declared in modelname.json, GLB extras, or settings.json | Only declared plugins + `core: true` plugins activate |

In selective mode, core plugins (drive sorting, sensor monitoring) always activate regardless of the `rv_plugins` list. This ensures essential infrastructure is never accidentally disabled.

See [Extending WEB](doc-extending-webviewer.md) for how to declare `rv_plugins`.

Plugins with `slots` automatically register React components into the named HMI layout slots of the `UISlot` union (`src/core/rv-ui-plugin.ts`), for example `kpi-bar`, `activity-bar`, `button-group`, `messages`, `views`, `settings-tab`, the `toolbar-*` positions, `view-overflow` and `overlay`. See **[doc-extending-webviewer.md § 5](doc-extending-webviewer.md)** for the full slot reference (including the two declared slots without a host) and **§ 5c** for every other UI surface (hover menu, context menu, inspector registries, search actions, tooltips, popover, statistics, gizmos).

### Plugin Tiers

| Tier | Loaded when | Can be removed | Examples |
|------|------------|----------------|----------|
| **Core** (`core: true`) | Always — survive model switches | No (`removePlugin()` blocked); `disablePlugin()` works on any plugin | `drive-order`, `sensor-monitor`, `transport-stats`, `camera-events`, `camera-startpos`, `rv-extras-editor`, `signal-bind`, `connection-system`, `kiosk`, `interface-manager`, `maintenance` (guided maintenance, plan-522 Phase 6), DES (`src/plugins/des/`), `layout-planner` |
| **Global Private** | Always when private folder present | Yes | `asset-editor` |
| **Model-Specific** | Only when matching GLB is loaded | Yes (auto-removed on model switch) | `kpi-demo`, `demo-hmi`, `webxr`, `multiuser`, `fpv`, `annotations`, `aas-link`, `docs-browser`, `blueprint`, `drive-recorder`, `sensor-recorder`, `order-manager`, `machine-control` |

`debug-endpoint` and `mcp-bridge` are registered unconditionally in dev builds but are **not**
`core: true` — a project may remove them.

Project plugins are bound explicitly by `documents[].scriptRef`. Use a direct module under the project’s `plugins/` folder, with paired registration/unregistration exports. See the [public project example](doc-project-plugin-example.md). Built-in source-tree packs remain a separate build-time integration mechanism.

See **[doc-extending-webviewer.md](doc-extending-webviewer.md)** for detailed plugin development guide, UI slot system, event bus, hooks reference, and examples.

## Simulation Features

### Transport

**Surface settle.** Kinematic clone and instanced MUs captured within `surfaceVerticalReach` descend onto horizontal linear transport surfaces with `RVTransportManager.settleGravity = 9.81` m/s². A gap above `settleMinGap = 0.0005` m starts the descent; each tick integrates downward velocity and clamps travel to the remaining gap. Landing, changing/leaving the surface, holding (including Zone Hold), loading or physics ownership resets the velocity. `settleEnabled = false` (default `true`) restores the previous floating transport for A/B comparisons. Tilted local XZ planes, non-horizontal transport directions, CAD Z-up surfaces, radial surfaces and custom transport paths (including `TransportGuided`) are conservatively excluded: their bounding-box maximum is not a reliable local support height.
Non-physics AABB-based transport. Sources spawn MUs, transport surfaces move them, sensors detect overlap, sinks consume.

**Sensor timing.** `Sensor.PreciseTiming` (boolean, default `false`, no unit) enables detection between transport ticks, including fast parts that cross a light barrier completely within one tick. Such a crossing holds the occupied signal for one tick. The sensor exposes `lastEntryTime` and `lastExitTime` in simulation seconds for observation; PLC signals retain their normal cycle timing. Physics-owned, gripped and other non-transported MUs keep tick detection. The swept calculation interpolates translation linearly in the tick's detection-box orientation.

#### MU accumulation (gap clamp)
MUs on conveyors do not penetrate each other: each moving MU clamps its per-tick advance to the free distance up to the next MU in its actual (signed) move direction — a jam builds up behind a stopped part and releases automatically when the leader moves on. This is a pure 1D projection along the transport direction over the existing spatial grid (no physics engine, no continuous collision detection), so it also works with forced signals, reversed belts, rotated conveyors and across surface seams. Pre-existing overlaps are ignored (only new penetration is prevented), gripped MUs never block, and Sources hold a spawn while the spawn spot is occupied. Radial (turntable) surfaces are excluded.

Configuration: per TransportSurface via **Accumulate** (boolean, default `true`) and **MinGap** (mm, default `0`) in the GLB/scene extras; deployment-wide off-switch via settings.json `simulation.accumulateDefault: false`. Diagnostics: `state: "blocked"` per MU (`blocked` with `{"verbose":true}`) and `blockedMuCount` in the `web_query("transport.status", {})` MCP tool.

#### Pre-placed MUs and loads (plan-516)
An MU authored in the scene is **live**, exactly as in Unity — it no longer has to come out of a Source. The classification is implicit (no schema field, no export change): an MU node is a **Source template** when a Source references it — as the Source node itself, as its resolved `ThisObjectAsMU` template, or through an ancestor of either — and **pre-placed** otherwise. Templates stay hidden as before; pre-placed MUs stay visible.

- **Lifecycle.** The loader classifies the MUs of the main model (`classifyPreplacedMUs`, `rv-scene-loader.ts`) after the Sources resolved their templates; a logic-gated (signature) load keeps every MU hidden and classifies at the gate release. At **sim start** (model load with active logic, `resetSimulation()`, the switch back into continuous mode) `RVTransportManager.activatePreplaced()` registers them: each free MU is attached — world pose kept — to its transform-neutral spawn parent (`resolveSpawnParent`, the Sources' rule) and joins `mus`. Every reset restores the authored parent, pose and visibility from a snapshot (`restorePreplaced(activate)`): `resetSimulation()` re-activates, `clearModel()`, a mode switch and an executor dispose never do. A Sink only detaches a pre-placed MU; the reset brings it back.
- **Loads by collider.** An MU whose collider bottom rests on another MU's collider top (±5 mm, `LOAD_TOLERANCE_MM`) and whose collider centre lies inside that MU's XZ footprint is its **load** — hierarchy and "topmost" play no role. A carrier holds any number of loads (a tray with four parts); stacks resolve to the nearest MU below. Loads are **passive**: children of the carrier's node, not in `mus`, never ticked (no transport, accumulation, vanish, physics or sensor pass) — 14 pallets with three parts each are 14 simulated MUs. The collider box comes from the MU's own solid colliders (`rv-mu-collider-bounds.ts`: Box and Mesh colliders, rotated boxes as world AABB of the oriented box, child MUs excluded, no Rigidbody needed); only an MU without any collider falls back to its mesh bounds. Resolution runs once per activation, O(n log n) over the collider tops.
- **Grip.** Candidates are the active MUs **and** their load trees, each judged by its own collider — a part is found even when only it (not its pallet) is in the grip range or the `PartToGrip` volume; the smallest collider-to-grip-point distance wins. Picking a load unloads it. `place()` in Auto mode: free GripTarget → the MU right below the part (same collider rule, the part becomes its load and rides along) → scene root. This is web semantics; it does not mirror Unity's grip cascade.
- **Seats (plan-577, Web only so far).** A carrier may declare `MU.LoadSeatDepth` (mm, default 0): a load whose collider bottom lies up to that depth BELOW the carrier's collider top still rests on it — a part standing in a jig, a cap over a valve end. The depth belongs to the carrier and applies to every load on it (cap on valve = the seat depth of the valve). Guards: the depth is limited to 80 % of the carrier's collider height, a load's bottom never lies below the carrier's bottom, and the centre/footprint rules stay. `resolveLoads` widens its height window only by the largest seat depth present and judges every candidate with its own depth — scenes without a seat depth resolve exactly as before. The value is read at load, for every Source clone from its template (the clone loses its extras), and again at every activation — an inspector edit takes effect at the next reset, never live. The inspector shows `LoadSeatDepth` on every `MU` (and `LoadOnCarrier` on every `GripTarget`) with its default even when the stored extras lack the key. The Unity component has no such field yet (separate plan).
- **Place on a carrier (plan-577, Web only so far).** A `GripTarget` with `LoadOnCarrier` is a drop POSE, not a holder: a Grip in `PlaceMode` `Auto` aligns the part — with everything it carries — at the target (`AlignPosition` / `AlignRotation` as before) while still holding it, then decides in one step (`decideCarrierPlacement`, `rv-mu-load.ts`): every foreign MU (active roots and their load trees, MUs held by another grip or zone, physics-owned and instanced ones) is checked against the moving tree with the 1 mm overlap inset; an MU the part rests on (seat window above) may overlap the PART as its seat. Exactly one such seat and nothing else in the way → the part becomes that MU's passive load and the target stays free. Any other overlap — also only by a carried load — or two seats at once (ambiguous) → the place is refused: the part stays in the grip with its pose, and the Problems panel gets one warning per grip + target (`grip-seat-occupied`, "Grip could not place part — seat occupied"); the next successful place of that grip and every simulation reset clear it. No MU below and nothing in the way → the classic placement on the target (target occupied). Zones ignore `LoadOnCarrier`. Picking a part nested in another one's box (a cap over a valve end) needs a `PartToGrip` sensor with a part filter (`LimitSensorToTag`) — the plain nearest-box search takes the enclosing valve. Picking a valve with a cap on it takes the cap along (it stays the valve's load).
- **Source copies with child MUs (plan-2714).** A Source clone of a template that contains child MUs keeps the template's structure: each child becomes its own MU and a passive load of its carrier. Pairing is recorded right after `template.clone()` (`pairCloneWithTemplate`, WeakMap, `rv-runtime-clone.ts`); `cloneTemplateOf(node)`, `componentExtrasOf(node)` (own `userData.realvirtual`, else the template's) and `isRuntimeClone(node)` read it. Loading never reparents a load that already lies under the root of its load tree (a stacked carton stays under `Pallet/Cartons`; the stack is logical via `loadedOn`/`loadedMus`); unloading or gripping an MU attaches its logical loads to it with the world pose kept (`rv-mu-load.ts`, `rv-mu-hold.ts`, `rv-grip.ts`). `RVMovingUnit.loadedOn` is an accessor: an MU is **dormant** while loaded, and `onDormantChange(cb)` reports every change on any path (load/unload, reset, physics zone, bag forming). Replicas (`runtimeClone: 'replicate'`, today `TransportStopper`) are built per MU while it is awake and disposed while it is dormant; the builder stops at child-MU nodes, so a carton's replica never belongs to the pallet. Inspector and hierarchy read a copy through `componentExtrasOf`; `inspectorWritePath` returns null for a runtime clone, so every write path (fields, reset, picker, Add Component, connections) is closed and the panel shows *Runtime copy · not saved*. Copies never write model signals. Not covered: chain elements, DES visuals and multiuser mirrors keep their own clone paths.
- **Sensors / Sinks.** The sensor tick sees active MUs only; a sensor with `LimitSensorToTag` also checks the load trees on demand, so a tag-limited sensor finds a part on a pallet. A Sink consuming a carrier takes its loads with it.
- **Limits (plan-519).** Planner placements keep the template semantics (an MU inside a placement stays hidden); in DES mode and in a multiuser **client** session pre-placed MUs are visible but static (the multiuser plugin sets `preplacedActivationBlocked`); MUs spawned by a Source never become loads automatically. An MU under a non-uniformly scaled parent is not simulated (one console warning). Older GLBs whose free MUs were previously invisible now show them — intended (Unity parity). The activation thaws a pre-placed MU node the loader froze (`matrixAutoUpdate` false — a mesh-node MU such as the cap in the separately bundled Laser Welding project (plan-2331)), and the restore recomposes the local matrix: before plan-577 such a node kept the stale matrix of the carrier it was last placed on and came back from a reset at a wrong pose as a free MU.

#### Zones — Detect / Block / Hold (plan-521)
A `Zone` (`rv-zone.ts`, spec §7a.66) is a box (`Center`/`Size`, local mm) on any node; it moves with that node's axis and carries any combination of three effects on MUs. It is the preferred way to author stoppers, singulators, sensor boxes, clamps, index lifts and simple grippers — the editor's *Add Component* list offers it first. `Sensor`, `TransportStopper` and `Grip` stay unchanged next to it (no migration); a Unity counterpart follows in a later plan, a Unity round trip keeps the extras.

- **Detect** — `occupied` while a live MU overlaps the box (with `Block`: the box grown by 1 mm per side, so a part arrested in front of it stays occupied even after the belt stops) or while the zone holds an MU; optional `SignalOccupied`, written on change only. `LogicStep_WaitForZone` waits for occupied / free.
- **Block** — kinematically transported, not held MUs stop at contact: the same swept-AABB kernel as `TransportStopper` (`rv-swept-aabb.ts`), including its rule that a part already inside a lowered box may move out.
- **SingleRelease** (plan-530, opt-in, needs `Block`, ignored with `Hold`) — a Block zone on a stopper releases exactly ONE MU per lowering, so pallets may accumulate touching (belt `MinGap` 0) like on a real pallet transfer line. The zone keeps a fixed **home box** from its init pose (the stopper must start raised; reset, field edits and an owner change recompute it from that pose, only a reload takes a new one). Lowered = inactive or the box moved more than 1 mm off home. On the lowering the MU whose leading face waits at the entry face of the home box gets the release token (direction from its surface; nearest first, tie-break smallest MU id; nobody waiting → the first arrival gets it one tick after touching). The token MU still stops at the actual box while that is in its path; every other eligible MU is caught at the home face — one that already overlaps the home box only continues when its leading face is past the exit face. A disposed token MU does not free a second pass: the next MU waits for the next lowering. While released, Detect also reports an MU waiting at the home face, so `LogicStep_WaitForZone` and `SignalOccupied` keep working while the stopper is down. A released zone blocks even while inactive. Eligible = clone MU, not physics-owned, not held, not loaded, not being removed; all other MUs see plain Block. Not gated: lift / carrier motion of an MU, `TransportStopper`, DES. A box moved permanently during a run (layout drag) stays released until the zone is initialised again (reload / placement re-init).
- **Hold** — contained MUs (fully inside, 1 mm tolerance) are attached to the zone node (owner tag `heldBy = 'zone'`, shared hold kernel `rv-mu-hold.ts` — the same attach/detach code `Grip` uses); passive loads ride along. `HoldAcquire` `OnActivate` takes the MUs inside at the switch-on, `WhileActive` also later ones; `HoldCount` `One` caps the zone at one held MU in total (nearest the centre). On deactivation an MU goes back onto a transport surface below it (lowered onto its top), else onto the nearest free GripTarget within `GripTargetSearchRadius`, else it stays where it is. A zone never takes an MU a Grip or a connection holds, and `ConnectionHoldController.hold()` never takes one a zone holds.
- **Activation** — `Always`; `Signal` (bool, `InvertSignal`); `Axis`: the `ActivationDrive` stands still (not running, not jogging, no behaviour motion, position unchanged since the last tick) inside `AxisFrom`..`AxisTo`. A moving box with `Always` blocks as soon as it crosses the path.
- **Tick** — in the transport manager: box, activation and Hold release/acquire *before* the MU loop (an MU contained at the switch-on cannot ride out first), Block inside it, Detect after the MU AABB/grid update. MUs that arrived since the last tick are indexed first, so a zone sees them in their arrival tick. 100 zones × 500 MUs cost about 0.07 ms per tick in the measurement of `zone-core.test.ts`.
- **Authority** — DES never runs the transport manager; a multiuser follower sets `zone.isOwner = false` (box and gizmo only, held MUs let go in place) and back when the session is left.

#### Pushing stoppers — `TransportStopper.Push` (plan-2325)
`TransportStopper` is a moving box collider (`Center`/`Size`, local mm) that stops kinematically transported MUs at contact on accumulating belts. With **`Push`** (bool, default false) the box becomes a kinematic pusher — a chain dog, a pusher plate: it moves free MUs it moves into instead of only stopping them (`rv-stopper-push.ts`).

- **Loading** — the push step (`rv-stopper-push.ts`) and the runtime-clone replica builder (`rv-runtime-clone-replicas-build.ts`) are lazy modules, but their load is **init work** (`rv-init-work.ts`): the first stopper with `Push` reports `loadStopperPush()` from its `init`, an owner (Chain, Source) whose template carries a replicating component reports the builder load (and the replica rebuild it triggers) on registration. Every load path waits for it before the first tick: `loadGLB` (main model) resolves only after it, a placement stays `materializing` (sim hold `placements-materializing`) until it settled, the logic-gate release awaits it while still `activating`, and `whenSceneReady()` includes it. So a loaded model pushes from its first contact tick, bit-identical to a load with the modules resident (DES runs, snapshots, measurements stay reproducible). A model without `Push` and without a replicating template loads neither module. **Live change** (Push switched on in the inspector, a pushing stopper added by an editor op while the simulation runs): nothing holds the running simulation — ticks before the arrival run without push, the first tick after it pushes with that tick's motion, nothing is caught up; a chain built outside a load gets its replicas when the builder arrives.

- **Tick** — every stopper refreshes its box once per transport tick (the previous box is its push history, `prevBounds`). **Push pass A** runs after the new MUs are indexed and Zones part 1 (activation, Hold), before the MU loop, for every pushing stopper that does NOT ride an MU; **push pass B** runs after the MU loop for stoppers riding an MU (a replica on a Source MU) — box recomputed after the carrier moved, MU boxes AND grid cells refreshed first (the MU loop moved the parts, so a fast part would otherwise sit in a stale grid cell).
- **Push** — the horizontal displacement of the box centre (y = 0) since the last tick, swept with `sweptPushDepth` (`rv-stopper-push.ts`, same slab interval `sweepInterval` as `sweptClamp` in `rv-swept-aabb.ts`): no tunnelling, an overlap at the start counts, a part whose centre is behind the box is left alone. The part moves to the front face plus 0.1 mm (`PUSH_CONTACT_EPS`; clone MUs through their parent frame, instanced MUs in world space) and is re-indexed. Vertical overlap is tested at the end pose, so a dog diving below the part's underside lets go.
- **Contact chain and cascade** — the parts hit by one pusher are moved in the order of their start position along the push direction (MU id as tie-breaker, independent of the broad-phase order); each also clears the swept path of the parts of its group moved before it, so one long sweep over several parts lines them up instead of stacking them on the front face. Every moved part then becomes a swept pusher itself (its box before → after the move): one breadth-first pass, a part that started behind a pusher is never pushed by it, scratch reused across ticks.
- **Never pushed** — gripped / held, physics-owned, passive (`loadedOn`) and marked MUs, and the stopper's own carrier MU with what it carries (`isOwnCarrier`) — the carrier is also excluded from the stopper's contact clamp in the belt transport.
- **Obstacle** — a pushed part runs into a fixed obstacle (a stopper without Push, an active Block zone): the pusher is kinematic and is not held, the part overlaps, and the stopper reports `transport-stopper-push-blocked` (warning) once; cleared by the stopper's dispose and by every transport reset.
- **Belts** — linear surfaces clamp against the pushing stoppers also with `Accumulate = false` (`clampPushStopperTravel`), so a belt never drives a pushed part back into its dog.
- **PreciseTiming** — a pushed part opens its sensor sweep before it moves, also without a surface, so a part pushed through a `PreciseTiming` sensor within one tick raises the edge.
- **History** — push needs a continuous pose: `markDiscontinuity()` drops it for one tick on a transport reset, `notifyTopologyChanged()`, a `layout-transform-update` event, an authority switch, a jump of a drive or chain above the stopper (`discontinuityRev`), a live `Center` / `Size` edit (`reapplyConfig`, replicas included) and a pose jump reported through `notifyPoseDiscontinuity(root)` (`rv-component-registry.ts`; components implement `onPoseDiscontinuity()`): every `transformNode` op in the asset and the scene executor (forward, undo, redo) and the path wrap of an element of an OPEN chain (end → start, per element, only while replicas exist). No path-length heuristic: a long regular travel pushes, a teleport never does.
- **Authority** — a multiuser follower sets `transportManager.stopperPushEnabled = false` (also covers stoppers created later) and back when the session is left; DES never runs the transport manager.
- **Runtime clones** — `TransportStopper` declares `runtimeClone: 'replicate'`, so a stopper on a chain-element or MU template rides on every runtime clone (see *Chain* below and `doc-extending-webviewer.md`).
- **Gizmo / handles** — box edges plus translucent faces in the effect colour (Hold violet > Block orange > Detect green), faint while inactive, denser faces while occupied; visible in the editor and the test run, never exported. In the asset editor a selected zone gets six face handles (resize, opposite face fixed) and a centre handle (move); one drag is one undo step, Escape cancels, Shift snaps to 5 mm. `web_query("transport.status", {})` lists every zone with its state.

#### Source markers (floor ring + label)
`Source.HideVisuals` (boolean, default `false`, web-only, no unit) hides one source's ghost and floor marker in runtime viewer views; generated parts stay visible. Toggle **Hide visuals** in the Source inspector or use the normal `component.setFields` property command for an immediate change. The global marker switch still applies, and the asset editor keeps the source visible and selectable.

`Source.RandomLateral` and `Source.RandomRotation` optionally vary each generated part's position and orientation. Set `LateralRange` in mm and `RotationRange` in degrees (0?180). `RandomSeed` is an integer; 0 derives a reproducible seed from the source node identity. Both options default to off.

By default, every Source carries a visible **floor marker** — a thin semi-transparent ring on the ground plus a camera-oriented label sprite showing the source's node name. The marker is visible in **Play, Pause, AR and Layout-Planner modes** so spawn locations stay identifiable even before the first MU appears. Each source's ring/label color is derived deterministically from its name (golden-ratio hue hash), giving consistent visual separation across sessions.

Markers are children of the source node, so they follow Layout-Planner drags automatically. They are excluded from raycast hits via the central `RaycastManager.excludeFilters` (the same filter also catches the pause-ghost overlay), so clicking through the marker selects the underlying layout object instead.

Toggle globally via **Settings → Visual → Show source markers** (default ON) or programmatically via `viewer.setSourceMarkersVisible(false)` / the MCP tool `web_execute("view.sourceMarkers", {visible:true})`. The choice persists to `localStorage['rv-source-markers-visible']`.

### Physics Zones (optional)

Opt-in rigid-body physics for free 3D material behavior — MUs falling off conveyor ends, sliding down chutes, tipping and stacking in bins. Kinematic transport (including the accumulation gap clamp above) stays the default and is unchanged; physics only takes over per MU at natural handover points.

- **Activation (plan-525)**: physics is ON for a model when the model itself asks for it — an authored, enabled `WebPhysicsZone` switches physics on for that model, without any Browser setting, so a delivered link works in a fresh browser profile. The effective state is computed centrally (`computeEffectivePhysics` in `rv-physics-registry.ts`) from four inputs, in this order:

  | settings.json `simulation.physicsEnabled` (kill-switch) | enabled authored zone in the model | `SceneSettings.physicsEnabled` | Browser preference `rv.physics` | Physics |
  |---|---|---|---|---|
  | `false` | any | any | any | **off** |
  | not `false` | yes | any | any | **on** |
  | not `false` | no (or only disabled zones) | `true` / `false` | any | the flag |
  | not `false` | no | absent | on / off | the preference |

  The Browser preference is Settings → Simulation → **Physics (whole scene)** (default OFF, `localStorage['rv.physics']`). It is only a preference: while a zone model is loaded, switching it off keeps that model's physics on; the preference applies after the next model switch. When a model switched physics on by itself, Settings → Simulation says so ("Physics enabled by this model"). Without explicit physics zones in the model, the preference treats the whole scene as one zone with default parameters (friction 0.8, restitution 0) — the plugin's synthetic zone never counts as a model zone, and a model that carries zone extras (even only disabled or broken ones) never gets the synthetic whole-scene zone.
- **Full physics (Beta)**: a second switch, **Full physics — all conveyors** (`localStorage['rv.physics.full']`, only effective while the main switch is on — a zone model never switches it on by itself, and an authored `SceneSettings` flag switches it off). Every non-radial transport surface then runs as a physical belt and MUs become dynamic bodies the moment they enter a surface — accumulation pressure is computed by the physics engine instead of the gap clamp. Radial (turntable) surfaces stay kinematic (v1 exclusion).
- **`WebPhysicsZone` extras contract**: zones are box volumes authored as `WebPhysicsZone` rv_extras in the GLB (schema `schema/v1/rv-odt.json`, spec section 7a): `ZoneEnabled`, `WholeScene`, `Friction`, `Restitution`, `SoftCcdPrediction`, `RemoveBelowY`, `ShowGizmo`, `StaticColliders` (node paths of additional fixed collision geometry). The volume is the `BoxCollider` (center/size) of the SAME node — since plan-525 that box wins over the node's mesh bounds. Overlapping zones: the first registered zone wins, configs are never mixed.
- **Authoring in the asset editor (plan-525)**: Quick Edit → Components → **Box Collider** / **Physics Zone**, the inspector's Add Component menu and `web_editor_add_component` share one rule path:
  - a node carries **one** box collider (a "collider node"); a second one is refused. Several boxes = several collider nodes;
  - "Add Box Collider" on a node that draws geometry creates an empty child **`Collider`** (identity transform) and puts the box there, in one undo step — only an empty collider node survives the destructive bake on its own;
  - a new box is stored explicitly as `center {0,0,0}`, `size {0.1,0.1,0.1}` m;
  - "Add Physics Zone" adds a missing 1 × 1 × 1 m `BoxCollider` to the same node in the same undo step (an existing box is kept), `WholeScene` false.

  The inspector shows `center` / `size` in **mm** (stored in metres, Unity convention: `center.x` is negated on read) and warns below **3 mm** thickness — thin walls let fast parts tunnel. `web_editor_set_field` writes metres. Box colliders get a yellow wireframe while authoring (asset editor and its test run), never in a delivered viewer, never pickable, never exported. With the commercial asset editor the box of a selected Zone, Box Collider or Physics Zone can also be dragged in the viewport (centre + six face handles, Shift = 5 mm raster, Escape cancels, one undo step); the zone volume and its wireframe follow the drag live, the physics world is rebuilt on the next load / test start.
- **Recipe — a chute**: build a thin or concave static shape from several collider nodes: one tilted `Collider` for the floor, one per side wall (each ≥ 3 mm thick), a `BoxCollider` on the catch plate, and one `WebPhysicsZone` whose box covers the whole station. Keep `Friction` below tan(tilt) so parts slide (tan 30° ≈ 0.58). A `Grip` with `PlaceMode: Physics` releases the part into the zone with the gripper's own velocity; outside a zone (or with physics off) it places like `Static`, with one console warning per grip.
- **Handover at the conveyor end**: a belt is never cut by a zone boundary — a surface is either fully kinematic or fully physics-managed. An MU that runs off a conveyor end inside a zone becomes a dynamic body with the belt's exit velocity (also at v=0); a settled, upright MU (25° tolerance) resting over a kinematic surface returns to the kinematic pipeline with its exact pose. Tipped-over MUs stay physics-owned and rest where they fell.
- **`PhysicsMode` on surfaces and sensors**: per-instance boolean extras flag. A `PhysicsMode` surface fully inside a zone becomes a friction-driven physical belt; a `PhysicsMode` sensor inside a zone detects via physics collider events or a physics raycast (`onChanged` fires exactly as in the kinematic path). Physics-managed sensors only see physics-owned MUs — leave `PhysicsMode` off for sensors that must see both.
- **Implicit static geometry + guards**: a BoxCollider node inside a zone that carries no simulation component becomes fixed collision geometry automatically (bins, chutes, frames). Since plan-525 the box is registered **oriented** — centre through the node's world matrix, half extents × world scale, the node's world rotation — exactly like the explicit `StaticColliders` path; its world AABB only decides zone membership and the oversize guard. **Behaviour change for existing models:** a *rotated* Unity BoxCollider used to become its world AABB with no rotation (a solid block that filled a tilted chute); it now keeps its tilt. Axis-parallel, unscaled boxes produce bit-identical bodies, and the number of static bodies is unchanged. Four guards protect the world against broken model data — each of them silently skips the node, except the last: a node deactivated in Unity (`activeSelf: false` on it or on any ancestor), an invisible node (its own or an ancestor's `visible = false`), a degenerate box definition (NaN/Infinity component, size ≤ 0 in any axis — checked for the legacy `BoxCollider` key *and* every `colliders[]` entry, the first valid entry wins), and a box that spans ≥ 90 % of the scene extent in at least two axes. The last case is almost always a broken CAD collider scale: the box swallows the cell, every MU spawns inside it and gets shot out by the solver's depenetration. It is discarded with one console warning per node:
  ```
  [physics-zone] implicit static box "Turbine-cut" (38.2×38.5×16.0 m) spans the scene — skipped (broken collider scale?)
  ```
  Scenes with empty or planar bounds have fewer than two comparable axes; there the guard deliberately fails open. Collision geometry that is meant to be invisible (invisible walls) must be authored explicitly through the zone's `StaticColliders` node paths — those are registered regardless of visibility.
- **Tunnelling guard for dynamic MUs (plan-2219)**: every MU that becomes a dynamic body gets Rapier soft CCD with the zone's `SoftCcdPrediction` look-ahead (metres, default **0.03**, inspector range 0 to 0.2, `0` = off; the synthetic WholeScene zone uses the default). Rapier 0.20 does not sweep a small, slow-falling part against a fixed thin floor: a 26 mm part dropped at ~1.1 m/s onto a 15 mm floor tunnelled in 20 of 300 drops without it, 0 of 300 with 0.03. The value is set once when the body is created (no per-step cost); hard CCD on the MU (plan-467) and the per-tick soft CCD of moving machine parts are unchanged. A Unity export without the field gets the default.
- **Automatic floor plate**: the synthetic WholeScene zone (the convenience default when the toggle is on and the model has no authored zone) gets an invisible static plate `floor:synthetic`, so MUs that fall stay visible instead of dropping into the `RemoveBelowY` guard. Its top face is flush with `boundingBox.min.y` and it spans the scene footprint plus a margin. Note the fallback semantics: `boundingBox.min.y` is the underside of *all* render geometry, not necessarily the visible hall floor — with pits or basements in the model the plate sits under that geometry (it is never placed above `min.y`, so it can never cut visible geometry). For an exact floor height author an explicit zone with `StaticColliders`. Authored zones never get a plate.
- **Kill switches**: settings.json `simulation.physicsEnabled: false` disables physics deployment-wide (wins over the user toggle AND over authored zones); `simulation.physicsSurfaceDefault: false` keeps every surface kinematic (wins over `PhysicsMode` and full physics).
- **Exclusions**: physics runs only in the continuous simulation kernel — switching to DES tears the physics world down; an active multiuser/live connection (Unity is the pose authority) disables physics entirely.
- **Diagnostics**: read-only line in Settings → Simulation ("N zones / M bodies (K kinematic) / X ms step" — the parenthesis appears only while moving machine parts are registered) and `physicsOwnedCount` / `physicsBodies` / `physicsKinematicBodies` in the `web_query("transport.status", {})` MCP tool.

The physics engine itself is a **private provider** (Rapier, Rust → WASM) behind the public `PhysicsProvider` registry — open-source builds without a registered provider are a strict no-op and load zero physics bytes. See [doc-extending-webviewer.md](doc-extending-webviewer.md) for the provider contract.

#### 2D interaction zones (WebPhysicsZone2D)

`WebPhysicsZone2D` adds four kinds of conveyor interaction: `Jam`, `BufferTable`, `Diverter` and `Merge`. Its box volume comes from the node's `BoxCollider`. Box2D v3 simulates footprints and yaw in a top-down plane at fixed height; Rapier remains the 3D engine for falling, sliding and tipping. Touching zones share one world per contact region, normally in a Web Worker. `Surface` identifies the discharge surface, `Guides` supplies static guide boxes, and `KinematicDrives` supplies moving bodies. `Damping`, `SleepThreshold`, `ForceReturnAfter` and `ShowGizmo` complete the authored settings. Diverters and merges follow local belt directions and moving platforms; routing decisions stay in behaviors.

Each MU has one pose owner: `transport`, `rapier` or `box2d`. Entry through `zone2dHook` either claims the MU or makes it wait for space, backing up the kinematic infeed. Rapier/Box2D handover creates or queues the destination body, confirms ownership, then removes the source body; a refused transfer rolls back the destination. Rapier entry requires a settled, upright MU. Holding remains separate (`heldBy`) and takes precedence.

TODO-SCREENSHOT: diagram transport -> Box2D -> transport handover

Normal exit is downstream only, with a footprint-sized hysteresis margin before returning to transport or handing over to Rapier. A jam tail pushed across the entry stays in Box2D; straight worlds also return bodies that escape beyond the 0.5 m end bands. `ForceReturnAfter` (default 0, disabled) corrects a persistent faulty pose near a straight-zone exit, never a legitimate standing jam; junctions do not use this forced-return rule. Jam pressure is bounded by relaxing stopped bodies, freezing them into a static plug and releasing them from the front.

WASM/worker failure after boot fallback is exhausted, or a runtime failure/watchdog timeout, fails off: every MU returns to transport at its last known pose, the affected world stops and a `physics2d-fail-off` Problem is recorded. DES mode and an active multiuser connection tear worlds down; returning to continuous, disconnected operation rebuilds them.

The acceptance envelope is **10,000 bottles total, at most 7,000 awake**; Phase 6 performance measurements are pending, so this is not a measured production guarantee. The current default capacity is **8,192 body slots per world**, configurable by the plugin. `compat` (no SIMD or threads) is the default WASM flavour. Optional `deluxe` combines SIMD and pthreads and requires `crossOriginIsolated`; the loader selects the flavour explicitly and falls back to compat. Worker boot can fall back to the same simulation inline.

**Status:** `Physics2DZonePlugin` is registered through Private `internal-plugins.ts`, order **21** (after Rapier at 20). Commercial/beta promotion is pending. Public builds carry the component and provider contract only; without a provider, transport stays kinematic. See [doc-extending-webviewer.md](doc-extending-webviewer.md#21b-physics-provider-registry-optional-physics-zones) for extension points.

#### Moving machine parts and payload feedback (plan-467)

While physics is on, machine parts that MOVE also collide: a pusher pushes, a lift table lifts, a gripper pad carries. And what they carry flows back into the force analysis — the drive torque in Quick Edit → Mechanism → Forces is the loaded machine, not the empty one.

**Which parts become moving colliders.** A node qualifies when it carries **authored collider extras** and is moved by something the viewer knows: it sits under a **Drive** node, or a **mechanism link owns it** (the link's subtree *and* its kinematic-group followers). Two hard rules follow from that sentence:

- **Collider extras are mandatory — there is no mesh-AABB fallback for moving parts.** Implicit static geometry still falls back to the render bounds; a moving part does not, because a bounding box that is silently wrong on a gripper finger is worse than a gripper that visibly does nothing. Author a `BoxCollider` or a `MeshCollider` in Unity.
- **Two shapes only.** `BoxCollider` → a cuboid, with the authored `center` offset and the node's world scale honoured. `MeshCollider` → a **convex hull** of the node's render primitives (multi-material nodes included), decimated to at most `PHYSICS_HULL_MAX_POINTS` = 512 vertices. A concave `MeshCollider` is hulled with a console warning rather than refused; a degenerate mesh whose hull fails is skipped, and physics keeps running. No triangle mesh — a trimesh on a kinematic body lets parts fall through it on interpenetration.
- `enabled: false` and `isTrigger: true` colliders are excluded, as everywhere else. A part in the moving set is never *also* registered as an implicit static box, so nothing is left behind at its start position.
- Zone membership is decided **once, at zone build time**, by overlapping the collider's own AABB with the zone. The default WholeScene zone covers everything; with explicit zones, a part that only later drives *into* a zone stays invisible there (v1 limitation). A zone can opt out entirely with `movingColliders: false` in its config.

**The tick contract** (asserted by `tests/rv-physics-order.test.ts` — this order is a contract, not an accident):

```
kernel.tick(dt)                    Drives write node transforms
TickStage.SIM, order 200           mechanism forward solve → writeBackTick
                                   → solveDynamics(dt, gravity, link_wrench of tick N−1)
physics plugin, order 20 (post)    conveyor velocities
                                   → pushPoses()       setNextKinematicTranslation/Rotation
                                   → provider.step(dt)
                                   → forEachContactLoad() → setExternalLinkLoad per link
                                   → syncPoses()       MU poses back into the scene
                                   → sensors
```

Poses are pushed **before** `step()` with `setNextKinematicTranslation/Rotation`, never with `setTranslation`: only the "next" form gives Rapier a contact velocity, and a teleported body pushes nothing. The push also wakes MUs resting on a part that starts moving — no manual `wakeUp()` is needed (Rapier ≥ 0.19.2).

**Contact loads.** After the solve, every reporting link body is asked for its contact manifolds. The **normal** share is taken exactly per contact pair from the manifold (`−normal · contactImpulse · N/((N+1)·dt)`, with `N` = the solver's iteration count read at runtime), which is what makes a stack of two parts report both their weights and a part lying half on static geometry report only its half. The **friction** share comes from the touching MU's own momentum balance, `m·(g − a)` projected into the contact tangent plane and split across that MU's partners by their share of its normal impulse. Force and moment are expressed in **world axes, SI, with the moment about the WORLD ORIGIN** — the same reference point the solver's `inward_pass` accumulates about, so loads from several bodies of one link simply add. The registry sums them per mechanism link and hands them to `rvk_solve_dynamics` as the ABI-v4 `link_wrench` parameter, where they are subtracted after the inertia term (RNEA `f = I·a − f_ext`). An MU's mass is part of the contract: `PhysicsZoneConfig.muMassKg` (default `PHYSICS_DEFAULT_MU_MASS_KG` = 1 kg), overridable per MU with a `PhysicsMassKg` extras field — Rapier's default density would give a 0.2 m cube 8 g and make every payload meaningless.

**What v1 does not do** — stated plainly, because a drive is sized against these numbers:

- **Stacked friction is not passed down.** The *weight* of a part stacked on another part reaches the link correctly; the *friction* it exerts on the part below does not travel through it. Sliding stacks under-report the tangential load.
- **The MU's angular acceleration is ignored.** A tipping part contributes its contact forces and their lever arms, but not its rotational inertia term.
- **One tick of latency.** The physics step runs after the mechanism stage, so tick N's contact loads reach the dynamics of tick N+1 — the same accepted latency as the belt-velocity hand-off.
- **Build-time zone membership** (see above) and **no CCD between kinematic and dynamic bodies** — Rapier does not do that pair, so CCD is enabled on the MUs instead, which catches a fast gripper tunnelling through a thin part.
- The mechanism stays **position-driven**: contact loads are analysis input only, never a cause of motion. The same drive motion without any MU produces bit-identical poses.

**Cost.** In `tests/rv-physics-perf.test.ts` (50 kinematic bodies against 50 MUs, 600 ticks) a tick averages **~1.0 ms** with the contact channel, against **0.211 ms** for the same scene with moving colliders but no load reporting. That is a stress case — a real cell has single-digit reporting link bodies; the channel's cost is roughly per reporting-body × touching-MU pair.

**Testing.** Rapier is installed out-of-band, so the physics suites skip themselves when it is missing. In the private acceptance run that skip is a failure: set **`RV_PHYSICS_REQUIRE_WASM=1`** and the core cases (`rv-physics-contact-loads`, `mechanism-contact-e2e`, `physics-spike-*`) fail loudly instead of passing quietly.

### Machining (CSG material removal)

A **MachiningVolume** is a workpiece whose material is a voxel SDF (signed distance field) grid instead of a fixed mesh. One or more **MachiningTool** cutters listed on it subtract material every fixed tick as they sweep through the grid (milling, drilling) — the changed 16³ voxel chunks are re-tessellated (Marching Cubes or Dual Contouring) into per-chunk `BufferGeometry` meshes that replace the authored workpiece mesh. This is the browser port of the Unity `MachiningVolume`/`MachiningTool` components (`Packages/io.realvirtual.professional/Runtime/CSG/`).

The compute kernel is `rv_csg.wasm` — the same Rust crate (`rv-csg`) that builds the Unity `rv_csg.dll`, additionally compiled for `wasm32-unknown-unknown` with SIMD128, running single-threaded (no `SharedArrayBuffer`/COOP-COEP needed) inside a dedicated Web Worker. Like physics and IK, this is a **private provider** behind a public, Three.js-free registry (`src/core/engine/rv-machining-registry.ts`) — an open-source build without a registered provider leaves every workpiece in its authored, unmachined state and logs one console warning; nothing crashes and nothing is loaded. See [doc-extending-webviewer.md § 21c](doc-extending-webviewer.md#21c-machining-provider-registry-csg-material-removal) for the provider contract, job/ack protocol and backpressure design.

**MachiningVolume** (the workpiece) — key `rv_extras` fields:

| Field | Meaning |
| --- | --- |
| `gridResolution` | Voxel lattice resolution (incl. one padding voxel per side); 4–256 per axis |
| `workpieceSize` | Stock size in mm |
| `Shape` | `Box`, `Cylinder`, or `Mesh` (Mesh uses the node's own render geometry — WYSIWYG) |
| `Tools` | Ordered list of `MachiningTool` references — subtraction order matters |
| `ToolGroup` | Optional group name; tools carrying it are discovered in addition to `Tools` |
| `SweepToolMotion` / `MaxSweepSubsteps` | Whether the tool's motion between ticks is swept (not just sampled at the end pose) |
| `Meshing` | `MarchingCubes` or `DualContouring` |
| `CreaseAngle` | Hard-edge threshold in degrees for the tessellator |
| `StatisticsInterval` | Seconds between `MaterialRemainingPercent` refreshes |

**MachiningTool** (the cutter) is a pure data component — `Shape` (`Sphere`, `Cylinder`, `BallNose`, `Torus`, `ConicalEnd`), `ToolDiameter`, `ToolLength`, `CornerRadius`, `TaperAngleDeg`. Its node's `matrixWorld` is read once per tick by the manager, which builds the swept segments.

**Signals** (read/write follows the usual PLC convention):

| Signal | Direction | Meaning |
| --- | --- | --- |
| `SignalSpindleOn` | read (PLC output) | Subtraction only runs while true |
| `SignalReset` | read (PLC output) | Rising edge re-initializes the grid to its full, unmachined state |
| `SignalMachiningActive` | write (PLC input) | True while the worker still has jobs or chunks pending — a momentary state, not a latch |

**Demo model:** `DemoCSGMachining.glb` — two stations (a Box and a Cylinder stock) driven by `MillingSequence` LogicSteps. It is an **internal** model as of 2026-08-30: it lives in `../realvirtual-WebViewer-Private~/projects/Development/models/` and is not in the public model selector. Tests reach it through `DEV_GLB.csgMachining`.

**Performance:** a 64³ grid is the recommended operating point — milling stays fluid at 60 fps. 128³ works but a demanding sweep can fall behind the worker's per-tick budget; the queue backpressure and segment coalescing (see the extending guide) keep this correct but visibly laggy rather than dropping material or crashing. `rv_csg.wasm` itself is loaded lazily — only when a model actually contains a `MachiningVolume` — so it adds nothing to the entry bundle.

### Path Simulation (AGV / Overhead Conveyor)

> Fleet control, tasks (destination + service time + callbacks), docks
> (path↔station adapter), destination routing and the DES queueing parity are
> documented in depth in **[doc-path-fleet-control.md](doc-path-fleet-control.md)** (plan-921).

Objects can ride **paths** (lines and arcs, arc-length parametrized) instead of flat transport surfaces. The substrate is `RVPath` (`rv-path.ts`), reconstructed from the WebViewer-native `rv_extras.Path` schema — segments (`line`/`arc`), `closed`, `successors` graph links, optional `zone`/`zoneCapacity` attributes. Paths register into the shared `RVPathNetwork`; the graph resolves successor/predecessor links by id.

Two library components ride this substrate (in `src/behaviors/`, built with `defineLibraryComponent` — see [doc-behavior-modelling.md](doc-behavior-modelling.md)):

- **`Agv`** — an autonomous path-following vehicle with the distance control of real AGVs (plan-558). Every vehicle drives ONE closed-form motion plan (`rv-motion-profile.ts`): trapezoid / triangle speed profile with `Acceleration` / `Deceleration` (mm/s²), braking exactly into its stop, curve limit `v ≤ √(LateralAcceleration·R)` in every arc, docking crawl (`DockingSpeed` over the last `DockingDistance` before a service stop). Traffic is a raycast-free **trajectory-based moving block** (`rv-movement-authority.ts`, VDA-5050 terms: the plan's stop is the *movement authority*): a follower plans against the **planned trajectory** of the vehicle ahead on its own route and keeps `SafetyGap` between its front and the leader's rear at every instant (bodies from `VehicleLength` / `VehicleWidth`, 0 = mesh bounds, the root may sit anywhere on the body). Merges are **zones** (`zone` / `zoneCapacity`, `rv-zone-registry.ts`): claimed before the front enters, released when the rear has left, a release wakes the waiters (FIFO). Optional **scanner fields** (`ScannerFields`, `ScannerReactionTime`, `ProtectiveMargin`, `WarningMargin`): protective field `v·t_r + v²/2b + ProtectiveMargin`, warning field + `WarningMargin`, evaluated at planning time against the leader's planned trajectory — warning caps the speed at `max(DockingSpeed, v_leader)`, protective stops (restart 0.5 s after the exit). Signals: `Agv.Run`, `Agv.Moving`, `Agv.Position` (mm), `Agv.AtNode` (pulse), `Agv.Blocked` (stopped by traffic), `Agv.Speed` (mm/s), `Agv.Slowed`, `Agv.FieldWarning`, `Agv.FieldProtective`. Statistics: Transport / Working / **Slowed** / **Stopped** (free time) / Empty / Failure. `UseAcceleration = false` keeps the legacy jump semantics (continuous: the old car-following step mode with `SafetyDistance`/`MinGap`/`LookAhead`/`HeadwayGain`). The overlay category **Safety fields** (default off) draws the fields on the floor (`agv-scanner-field-plugin.ts`).
- **`OverheadConveyor`** — a circulating chain on a closed path: one chain phase scalar, N carriers at fixed pitch (`(s_chain + i·pitch) mod L`), gravity-oriented carrier pose.

**Routing is project logic, not built in.** Vehicles follow `successors[0]` by default; junction decisions, arrival tracking, and dispatch come from id-based hooks (`selectNextPath(candidateIds, ctx) → id`, `onArrive(pathId, travelerId)`, `requestDispatch(travelerId)`) that a project script (JS-in-GLB) fills via its `routing.*` handlers — see [doc-scripting.md](doc-scripting.md). Only plain JSON crosses the script boundary; the path graph is queryable by id via `self.paths`.

**Both kernels run the same planner (plan-558).** In the event kernel a vehicle schedules ONE leg event per PLAN (not per path piece); the `path` tween samples the profile position over time (accelerating / braking vehicles render exactly), re-plans happen only at triggers (leg end, task / service, a changed leader plan, a zone release, a horizon extension at its braking point, a scanner field transition) and are coalesced into one deterministic flush per sim instant (leaders first, then vehicle id; at most four per vehicle and instant, then an immediately *safe* hold plan). **Routing is decided at planning time** and kept by later re-plans until the task changes; with a project router installed every piece end is announced (`router.onArrive`) at its exact arrival time — without one, `traveler.path` / `Agv.Position` are synced lazily at the vehicle's own events. The continuous kernel evaluates the SAME plan `x(t)` per tick and runs the plan events on its own exact-time clock, so conflict-free trajectories are identical in both kernels (≤ 1 mm, several piece ends per tick included), and contended runs keep the same order and end state. DES snapshots of scenes with AGVs are an explicit non-goal: taking one throws (the checkpoint autosave catches and logs it, plan-2058), restoring refuses cleanly.

### LogicStep Engine
Port of Unity's LogicStep sequencing — roughly 25 step types are built in `rv-logic-engine.ts`:
containers (SerialContainer, ParallelContainer), timing (Delay, Pause), signals (SetSignalBool,
WaitForSignalBool, SetSignalFloat, WaitForSignalFloat, JumpOnSignal), sensors (WaitForSensor),
drives (DriveToPosition / DriveTo, StartDriveTo, SetDriveSpeed, StartDriveSpeed,
WaitForDrivesAtTarget), gripping (GripPick, GripPlace), robots (IKPath), scene control
(Enable, SetActiveOnly, CinemachineCamera) and statistics (StatStartCycle, StatEndCycle,
StatState, StatOutput).

### Node pose feedback (PoseSignals, development)

`PoseSignals` publishes a node pose through PLC input slots: X/Y/Z in physical
mm, A/B/C in Euler XYZ degrees (the `MC_GroupReadPosition` convention), and Valid.
The component sits on an owned node; Source is a NodeId address, including nested
placements, or empty for its own node. Frame selects World, the source's Parent,
or a distinct Reference node. Standard inspector editors group the signal slots
as Position, Orientation and Status. Source and Reference survive the bake as
merge targets, without adding moving boundaries.

The lazy `pose-signals` feature is in development behind `poseSignals.publish`.
Publishing runs at POST order 800 after motion; later POST consumers read the
current pose, while PRE consumers read the preceding tick. Each sample uses one
identified signal batch, with 0.001 mm / 0.001 degree change thresholds. Live and
forced targets win per slot; release, authored edits, undo/redo and completed
resets republish the current values. Uniform positive scale is allowed throughout
both ancestor chains; other scales, non-finite transforms and unresolved targets
invalidate the pose and report a Problems finding. DES/FastForward publishes
Valid=false and leaves pose channels untouched.

### Signal Store
Central pub/sub for PLC signals (bool/int/float) with two lookup tables:
- **By name** (primary) — Signal.Name if set, otherwise node name (GameObject name). Used by plugins and HMI.
- **By path** (secondary) — Full hierarchy path. Used by GLB object references (ComponentRef) and internal bindings.

Change-only notification. Batch semantics for `setMany()`.

#### Level semantics: signal re-apply after reset and reconnect

The store notifies on **change**, a PLC works on **levels** (IEC 61131 scan
cycle). Two moments would otherwise swallow a level that never changes:

- **`resetSimulation()`** deliberately leaves signals alone but resets the
  components reading them. A `Start = true` that was already standing before the
  reset never fires again — the conveyor stays off for the rest of the session.
- **A reconnect** leaves the store holding pre-disconnect values while the
  components were never told they went stale.

Both are covered by the viewer-owned `SignalReapplyRegistry`
(`rv-signal-reapply-registry.ts`). Every component input wired through the
helpers in `rv-signal-wiring.ts` registers a slot there:

```typescript
// Bool level. Initial read always fires (false on an unresolved path).
wireBoolSignal(ctx.signalStore, this.Forward, (v) => this.commandForward(v),
               'Drive_Simple: Forward', ctx.reapply);

// Numeric level. NO initial read, and no replay until the PLC has actually
// written the signal — the authored TargetSpeed must not be zeroed by a
// registered-but-unwritten value. Never Number(undefined) = NaN.
wireNumberSignal(ctx.signalStore, this.Speed, (v) => this.commandSpeed(v),
                 undefined, ctx.reapply);

// Raw pass-through (bool AND number). Initial read fires when the path
// resolves; that is what the display components did by hand before.
wireValueSignal(ctx.signalStore, addr, (v) => this.apply(v), undefined, ctx.reapply);
```

| helper | initial read | replay |
|---|---|---|
| `wireBoolSignal` | always (`false` when unresolved) | always |
| `wireValueSignal` | only when the path resolves | once a value has been delivered |
| `wireNumberSignal` | never | once a value has been delivered |

`reapplyAll()` then re-reads the **current** store value for each slot and calls
the setter again with `(value, { replay: true })`. Rules worth knowing:

- Only registered COMPONENT inputs are re-applied — this is not a store
  broadcast, so historian, charts, statistics and LogicStep edge detectors never
  see a phantom event.
- The value is PULLED at replay time; nothing cached at wire time is replayed.
- A re-apply restores the level a component **had**. A slot that never delivered
  one (see the table above) is skipped rather than seeded with the store's
  registration value.
- The `replay` flag lets an edge-detecting consumer tell a resync from a real
  change. `RVIKPath.SignalStart` is the one slot that uses it, to re-sync its
  edge baseline instead of starting the robot path.
- `WireResult.unsubscribe` drops the store subscription and the registry slot
  together — always keep the handle and call it from `dispose()`.
- New components should use the helpers rather than `subscribeByPath` directly;
  a direct subscription silently opts out of the level semantics.

Lifecycle and trigger details: [doc-lifecycle.md](doc-lifecycle.md) §6.2 and §7.

### Virtual PLC (Structured Text)
Internal dev builds include a browser-side IEC 61131-3 soft PLC: write Structured Text in a Monaco editor (opened from the Planner), compile it in the browser, and run it as a 60 Hz scan cycle in a QuickJS sandbox against the SignalStore — sensors in, drives out, no Unity and no PLC hardware required. See **[doc-plc-programming.md](doc-plc-programming.md)**.

### Drive Physics
Ported from Drive.cs — acceleration/deceleration, position limits, rotation and linear movement. CAM/Gear master-slave dependencies resolved via topological sort.

### FMU (Functional Mock-up Units, plan-498)

`Fmu` (`src/core/engine/rv-fmu.ts`) attaches an **FMI 2.0 Co-Simulation** unit to a
node. It is authored in the web asset editor only — context menu **FMU anhängen…** /
**FMU entfernen** (`src/core/hmi/FmuAttachAction.tsx`), running as the ops `attach-fmu` /
`detach-fmu` on the document op protocol (`src/core/ops/rv-fmu-ops.ts`), so undo/redo,
dirty state and draft recovery come for free. Unity neither exports nor imports these
FMUs. The browser never executes an FMU: **realvirtual CONNECT** runs it (Windows x64,
in-process, `doc-connect-interfaces.md` § FMI).

- **Attach and replay.** Selecting an FMU first copies it to a free `fmu/` path in the
  open project, then runs `fmu.attach {path, relPath}`. The project must be writable.
  Macros replay from this project file. Switching documents or projects during
  import cancels attachment; a copy already completed stays in its original project.
  Saving the document continues to embed the package in the GLB.
- **In the file.** The extras carry `StepSize`, `Tolerance`, `AllowViewerToFmu`,
  `RestartOnReset`, `FmuEmbed` (file name, SHA-256, GUID, model name, byte length,
  `bufferView`), `FmuVariables` (per variable also `initial`, `min`, `max`,
  `declaredType`, `enumItems` since plan-502 — older files have none, no clamp then) and
  `FmuStartOverrides`; since plan-512 `FmuUnits` (the package's `UnitDefinitions`,
  written by `attach-fmu`; see § Signal units). The package bytes are a plain glTF `bufferView` in the BIN chunk,
  written by the asset writer (`rv-asset-glb-export.ts`, one view per SHA; index list in
  `asset.extras.realvirtual.fmuBufferViews`). Loading puts them into the binary resource
  store (`rv-binary-resources.ts`) — see [doc-extending-webviewer.md](doc-extending-webviewer.md).
- **Signals.** The viewer creates one signal child per supported variable on every
  load and every attach: path `<node>/Signals/<variable>`, wire name
  `<node>.<variable>` (inside a placement prefixed with the placement, like every
  signal). The children are runtime products and are never saved. Direction follows the
  PLC convention: output / calculated parameter → `PLCOutput*` (read), input / tunable
  parameter → `PLCInput*` (written by the viewer when `AllowViewerToFmu`).
  Real → Float, Integer/Enumeration → Int, Boolean → Bool. **String variables get no
  signal** (inspector "not supported", Problems `fmu-variable-unsupported`). Each child
  carries the variable's unit as `SignalMeta.unit` (+ `unitDef` from `FmuUnits`), so a
  binding writes the unit factor itself (plan-512, § Signal units). Any other
  component binds to these children like to any PLC signal — the demo model drives a
  `Drive` through `Drive_FollowPosition.Position = Ball/Signals/h`.
- **States.** `unsupported` (no package / bytes missing) · `standalone` (no CONNECT
  transport — children show start values) · `idle` · `uploading` · `needs-trust` ·
  `starting` · `running` · `error`. Hierarchy badge and inspector block use the state
  colour; the inspector offers **Vertrauen & starten**, **Stop**, **Re-provision**.
- **Modes.** *Standalone*: nothing runs. *CONNECT*: the core plugin
  `FmuProvisioningPlugin` (`src/plugins/fmu-provisioning-plugin.ts`) acts only while
  the live transport is the CONNECT gateway (same origin as the gateway URL): `GET
  /fmu/{sha}` → upload once per SHA → consent → `POST /fmu/instances` with the
  registered wire names → `running`. *Unity-Live*: the plugin provisions nothing (Unity
  does not know web-authored FMUs).
- **Consent.** First contact with a package, or a changed SHA, opens the blocking
  `FmuTrustDialog` (model, GUID, generator, file, SHA). The FMU runs as native code
  inside the gateway, so trust is granted per SHA and per CONNECT installation, from the
  browser; there is no "trust everything". Once trusted, later loads start automatically.
- **Instances and leases.** Every `Fmu` node in every document/placement context is its
  own CONNECT interface (instance key `<documentId>#<path>`, placements with their
  layout ids). A tab holds a lease (TTL 60 s, renewed every 20 s); CONNECT stops an
  interface without leases. The viewer never deletes interfaces itself.
- **Known limits (v1).** No FMU↔FMU coupling; an FMU that allows only one instance per
  process refuses the second one ("restart required"); only win64 binaries run.

#### Parameters, start-value overrides and restarts (plan-502)

The Inspector renders `Fmu.FmuVariables` as the section **Inputs & Parameter**
(`src/core/hmi/rv-fmu-parameters-field-renderer.tsx`, registered in `App.tsx`): one row per
variable that may carry an override, grouped *Parameter* / *Inputs*, label
`description ?? name`, unit suffix, tooltip with vr/causality/variability. Editor by type:
number with the `min`/`max` clamp and a range hint (`NumberEditor` `min`/`max`), checkbox,
enum dropdown (names shown, the integer written).

- **Rules** (`rv-fmu.ts`, mirrored by CONNECT): `fmuOverrideAllowed` — `causality` ∈
  {`parameter`, `input`} and not `constant` (no `calculatedParameter`, no output/local);
  `fmuLiveWritable` — `input` or `parameter` + `tunable`; `fmuRestartRequired` — the rest
  of the allowed ones, i.e. `parameter` + `fixed` (BouncingBall: `e` live, `g` restart,
  `v_min` not at all). String variables get no row (as they get no signal).
- **Live rows** write the signal on every editor commit (`createSignalWriter`, no force
  pin); **Als Startwert übernehmen** stores the value, **Zurück auf Start** removes the
  override and writes the model-description start live. Markers: *changed* (live ≠ start)
  and *Override* (stored), independently. With `AllowViewerToFmu = false` the live editors
  are locked with a hint; storing a start value still works. Without CONNECT the rows stay
  editable with the hint that live values need CONNECT.
- **Fixed parameters** edit a local draft (no live write, no op per keystroke), hint
  *fest · wirkt nach Neustart*; the button writes ONE op and the instance restarts.
- **Overrides** live in `FmuStartOverrides { <variable>: <string> }` (the original `start`
  stays in `FmuVariables[]`), written by `setFmuStartOverride` / `clearFmuStartOverride`
  (`rv-fmu-ops.ts`, one `setField`, the last removal an `unsetField`) — undo, dirty state and
  drafts come for free. `RVFmu.reapplyConfig()` (schema reapply of both executors) is the one
  change path: it re-reads the map, seeds the children with `override ?? start` while the
  instance is not running, and reports `overrides-changed { restartRequired, live }`.
  Re-attaching an FMU keeps valid overrides; one whose name is gone or changed type stays
  in the map as a conflict row (Problems `fmu-override-orphaned`, info).
- **CONNECT sets start values, never the viewer.** Every `POST /fmu/instances` carries the
  complete allowed map as `startOverrides`; CONNECT validates it (`422
  fmu-override-invalid` → state `error`, Problems `fmu-error` naming variable and reason),
  applies it natively before the FMU leaves initialization (rv-fmi ABI v2) and decides:
  only live-writable overrides changed → persisted in place, no restart; a fixed one
  changed → exactly one restart. The plugin sends the map again on every
  `overrides-changed` (a generation counter drops older in-flight answers) and waits for
  `startGeneration + 1` after a restart-requiring change.
- **Restart evidence.** `/status` reports `startGeneration` and `simTime` per FMI
  interface; the Inspector's status block shows `start #<n> · t = <s> s`.
- **`RestartOnReset`** (default `true`): `simulation-reset` (Reset / Shift+R /
  `web_sim_reset`) restarts a running instance — the model starts again from its start
  values (the ball falls from h = 1 again).
- **`Restart` control signal.** Every `Fmu` gets a viewer-owned child
  `<node>/Signals/Restart` (`PLCInputBool`, wire `<node>.Restart`, stamped
  `_rvFmuControl`, never announced to CONNECT and never saved). A rising edge restarts the
  instance; the plugin puts it back to `false`. Any LogicStep can therefore restart an FMU:
  `LogicStep_SetSignalBool { Signal: <node>/Signals/Restart, SetToTrue: true }` followed by
  `LogicStep_Delay` in a top-level `LogicStep_SerialContainer` (top-level containers loop —
  there is no `Loop` field). **Storm guard:** edges while a restart is under way and during
  the first second after `running` are ignored.
- **Restart mechanics.** `requestRestart()` releases this tab's lease (awaited) and
  provisions again — CONNECT drops the interface and recreates it under the same id. If
  another tab still holds a lease, the interface keeps running and the restart is dropped
  with a warning (CONNECT has no explicit restart endpoint).
- **LogicStep edits apply live.** An Inspector edit of `LogicStep_Delay.Duration` or
  `LogicStep_SetSignalBool.SetToTrue` reaches the running step
  (`RVLogicEngine.reapplyStepFields`, called from `reapplySchemaForComponent`) — a shorter
  `Duration` ends the current wait at once. Other LogicStep fields apply after a reload.
  Reset (Shift+R / `resetSimulation()`) restarts the LogicSteps from their first step,
  exactly as after a load, so a looping sequence keeps running. Its first
  `SetSignalBool Restart` usually lands in the storm guard of the restart `RestartOnReset`
  just triggered and is ignored; the sequence restarts the FMU again after its first
  `Delay`.

Demo: document **FMU Demo (BouncingBall)** of the DemoRealvirtual project
(`public/demo-realvirtual/fmu-demo.glb`, BouncingBall from the Reference FMUs v0.0.40,
BSD-2, `fmu-demo.LICENSE.txt`): `Ball` (Fmu + `Drive` + `Drive_FollowPosition` on
`Ball/Signals/h`, stored start value `e` = 0.95 so the ball keeps bouncing) and `Sequence`
(`RestartBall` → `Wait` 12 s, looping), which restarts the ball every 12 s. Rebuilt by `RV_BUILD_FMU_DEMO=1 npx vitest run
tests/fmu-demo-model.build.test.ts` (recipe `tests/helpers/fmu-demo-scene.ts`); live
acceptance `tests/fmu-parameters-live.e2e.test.tsx` (skipped without `RV_CONNECT_URL`).

### SignalDisplay (Commercial, stable)

Each `SignalDisplay` adds one read-only row to its node. The open schema defines two
observational signal references (`Value` and optional `Reference`), a label, sort order,
format, state rules and layout in mm. The private feature loads on editor entry or
component use. It groups up to 12 rows, reports syntax errors in Problems and updates
the camera-facing panel on signal changes. After a disconnect, the last values
may remain visible. Check the viewer's connection status.
See [the row format and state rules](schema/v1/specification.md#7a101b-signaldisplay).

### WebSensor (3D-HMI status indicator)
Pure UI marker authored in Unity (`Packages/io.realvirtual.professional/Runtime/WebViewerHMI/WebSensor.cs`) and rendered exclusively by realvirtual WEB (`rv-web-sensor.ts`). Four visual states — **Low / High / Warning / Error** plus an **Unbound** fallback — driven by either:

- a **PLCOutputBool** (`SignalBool`) → `false=Low`, `true=High`, OR
- a **PLCOutputInt** (`SignalInt`) → mapped via flexible `IntStateMap` string (default `0=Low, 1=High, 2=Warning, 3=Error`)

ISA-101-aligned colors (grey / blue / amber / red), with amber blinking at 1 Hz and red at 2 Hz. The visualization is delegated to the generic `GizmoOverlayManager` and supports six shapes (box / transparent-shell / mesh-overlay / sphere / sprite / text). When `Label` is set, an additional camera-facing text gizmo renders the label above the node. See `Sensor isolation` below for the end-user control. For developer-side customization (corporate-design overrides, custom int-mapping defaults), see [doc-extending-webviewer.md § 19](./doc-extending-webviewer.md#19-websensor--initwebsensor-configuration-api).

### WebLink (clickable links in the 3D scene, plan-2455)

The web-only **WebLink** component makes a node a direct link. `Url` (string, default
empty) accepts an absolute http(s) URL, a file path in the open project or a documentation
slug. `Label` (string, default empty) adds a hover label. The standard `_enabled` switch
controls the component. There is no Unity component or export-plugin change.

A click opens synchronously, without selection, metadata popup or tooltip pin, even with
simulation logic gated. Project PDFs open in the built-in viewer; other files and web or
documentation links open in a new tab with `noopener,noreferrer`. Relative paths resolve to
a project file first, else a documentation page at `https://doc.realvirtual.io/`. For bundled
projects, existence is checked with one HEAD request (same origin only, 3 s limit) when the model loads or `Url` changes,
not at click time. The schema accepts empty, http(s) and relative
project targets; it rejects other schemes, network paths, leading whitespace and line
terminators. The standard Inspector editor and commands validate before committing with
"Enter an http(s) link or a relative project path". Invalid stored values load unchanged
and appear as `schema-value-invalid` Problems warnings. Runtime refuses unsafe or malformed
targets and logs the refusal. Empty or rejected targets show **No valid link** on hover.

Editor clicks, disabled components, camera drags and touch long presses do not open a link.
A double click opens once. Select action nodes through the hierarchy or search for editing.
The `web-link` feature loads on `component:WebLink`; the embed host supports the same type.
The full viewer keeps its built-in project PDF viewer and labelled hover tooltip; both embed editions use secure new tabs for http(s) links and project files, including PDFs, and keep the same documentation-slug fallback.
A WebLink alongside Metadata takes the action click and shows its tooltip section first
(priority 9). Alongside another click handler, the dispatcher's first handler wins.

HTTP device pages must be reachable from the operator's network. Browsers may block tabs
from XR/flystick clicks without browser user activation. The deployed runtime must include
plan-2455 before authored WebLinks work.

### WebLabel (text in the 3D scene, plan-529)
A WEB-only component (`rv-web-label.ts`, no Unity counterpart, not part of rv-ODT v1) that puts authored text on a node. It travels with the model in the GLB `rv_extras` and is added in the asset editor (**Add Component → Web Label**) or with `web_editor_add_component`.

- **Mode `Billboard`** — camera-facing sign with a constant on-screen size, always readable, drawn on the overlay layer (built through `rv-label-sprite.ts`).
- **Mode `Plate`** — flat sign in the node's local XY plane facing local **+Z**, depth-tested and hidden by geometry in front of it, 2 mm in front of the node plane. Rotate the node (or put the label on a child empty) to aim it.

| Field | Meaning |
|-------|---------|
| `Text` | Plain text, `\n` starts a new line (max 500 characters). Multi-line editor in the Property Inspector. |
| `Url` | Optional link; a click on the label opens it in a new tab. Only absolute `http`/`https` links open — anything else is ignored with one console warning. |
| `FontSize` | Billboard: on-screen size in CSS px (0 = 14). Plate: text height in mm (0 = 20). |
| `TextColor`, `BackgroundColor` | Unity colour `{r,g,b,a}` (0…1); background alpha < 1 makes a see-through sign. |
| `PlateWidth`, `PlateHeight` | Plate size in mm; 0 = from the text. An explicit size shrinks the text to fit. |
| `Offset` | Label position in mm, node-local. |
| `MaxDistance` | m, 0 = always. Beyond 80 % the label fades, beyond 100 % it is hidden and not clickable. |

All labels can be switched off with **Display → Overlays → Labels** (overlay category `labels`). Screen size, fade and the toggle are evaluated every frame in the render path by the viewer-owned `WebLabelManager`, so they work with the simulation stopped, paused and in the editor.

**Links:** a click opens the link when the pointer is released without dragging; a Billboard link wins even over geometry in front of it (it is drawn on top), a Plate link only when no opaque part is closer. Label clicks do not depend on the simulation running and never select the node. **Limitation:** in WebXR (VR/AR) labels are visible but **not clickable** — the AR tap path does not know labels (desktop and touch only, plan-529 decision).

Example: the Laser Welding Assembly Station demo carries a `WebLabel_Credit` plate on the front of its lower frame ("Model courtesy of Villette Oh (GrabCAD)").

### Primitive (concept bodies, plan-2347)
A WEB-only component (`src/core/engine/rv-primitive.ts`, no Unity counterpart, not part of rv-ODT v1) for
concept models without CAD: Box, Plate, Cylinder, Tube, Sphere and Cone with dimensions in mm. The geometry
is a **real, saved mesh** in the fixed child `_Shape`; the component only carries its recipe. A model with
primitives therefore loads, bakes, picks and simulates (continuous and DES) exactly like a CAD model — the
`_Shape` mesh merges into the chunk of its boundary, the `Primitive` node survives the bake and owns the pick.

- **Loading is Community:** the component loads on demand (feature `primitive`, trigger `component:Primitive`);
  it has no runtime behaviour, no pre-bake hook and is no planning parameter.
- **Creating and regenerating is the commercial editor's job:** the generator, the CAD-GLB cache converter
  `'primitive'` and its replay provider live in the private repository (`src/geometry/`). A recipe field
  (`geometryRecipeOf('Primitive')`) is never edited outside the asset editor.
- **Axes:** Length = X extent, Width = Z extent, Height = Y extent of the node frame. Cylinder, Tube and Cone
  take their axial length from the field of their `Axis` (Up → Height, Length → Length, Width → Width).
  Pivot `BottomCenter` (default) stands the body on y = 0, `Center` centres it.
- `GeometryHash` (read-only) is a sha256 over the recipe fields and the generator version `prim-v1`.

### AI-generated geometry (parametric blueprint)

The existing `ParametricComponent` can generate a named parts tree from a data-only
`blueprint` returned by `generate(values, parts)`. Its JavaScript rule runs in the
existing QuickJS sandbox; the host builds boxes, cylinders, spheres, extrusions with
holes/bevels, lathes, sweeps and raw meshes, with transforms, arrays and merges.
Use it for scene proxies such as pallets, cartons, buttons, signs and frames. Use
Primitive for a single concept body and SolidCraft/CAD for manufacturing geometry.

- **Tiers:** Core owns the schema, validation, hashes and optional executor seams.
  The development gate `parametric.shapeOps` adds ManifoldCAD-style operands
  for visible geometry in Sandbox rules. Use `shape` with `bulges`, `holeBulges`
  and `cornerRadiusMm`, `offset` for bands, `extrude` with `height` and `scaleTop`,
  `revolve` for turns and `sweep` with `frame: 'up'` for rising tracks.
  The [blueprint specification](schema/v1/specification.md) gives the defaults
  and limits. The [parametric help](src/plugins/mcp-bridge/help/parametric.md)
  includes runnable guide rail and track recipes. The on-demand numeric contour service
  validates intersections and supplies the same samples to preflight and execution.
  Each contour is limited to 2048 points including holes and 262144 segment-pair
  checks. The provider converts mm at the host boundary. A partial `revolve`
  caps both cut faces and reports the enclosed volume. Open surfaces have no
  solid volume even when welding closes a seam.
  Existing rules retain their vertex buffers and executor version. With the gate
  closed, unchanged saved geometry remains visible. A cached blueprint can be
  reused if its input hash is known to have passed without gated operands.
  Otherwise the host regenerates the variant and checks the operands before installation.
  A rule using gated operands fails with `blueprint-invalid` naming the gate
  and leaves the prior geometry in place.
  Execution, reports, mosaics and labels require the on-demand Private feature
  `parametric-blueprint`. Community keeps the saved generated mesh visible; attempts
  to regenerate without the feature produce a Problems hint (`blueprint-unavailable`).
- **Loop:** with simulation stopped in the asset editor, call
  `editor.parametricDraft`, read `parametric.draftReport` through `web_query`, inspect
  the isolated six-view mosaic with `web_eye` or `web_screenshot` and its `draftId`,
  correct, then `editor.parametricAccept`. Aim for max 3 rounds; revision four adds
  `correction-rounds-exceeded` as a warning, not a refusal. The report measures the
  executed parts, bounds/pivots in mm, triangles, area, closed-mesh volume and label
  pixels. Floating/disconnected analysis is skipped; open decals can make volume null.
- **State and undo:** a draft is transient, outside the document, undo and macros.
  Replacement, discard (`editor.parametricDraft` with `address, discard:true`),
  context changes and Accept release it. Stale IDs are refused. Accept uses the
  returned complete `acceptArgs`: family ADDRESS, definition (including Code,
  Params, Values and Materials) and expected generated IDs. It writes one undo step.
  The macro removes the live draftId and replays the durable payload without a draft.
  Saved GLBs contain ordinary generated geometry plus the rule and parameters;
  synthetic preview/bake chunks are never saved in the authoring document.
- **Frame:** family-local millimetres, Y up, intrinsic XYZ rotations in degrees;
  one conversion to glTF metres. Mixed families retain the transformed `_Parts`
  frame for their base-part instances. Stable unique part names determine generated
  identities. Edit values in the existing Inspector parameter controls; **Rule code**
  is a collapsed read-only view with a short hash, line count and full-source Copy.
- **Labels and Lamp:** centred labels select a part-local bounding-box face and
  height in mm. Text uses a built-in 5×7 ASCII font (`?` for other code points);
  Code 128 set B and small square ECC200 DataMatrix accept printable ASCII.
  Deterministic pixel textures are embedded through normal GLB export. A Lamp part
  has one merged lit mesh and the existing Lamp component with an empty bindable
  `SignalLampOn` slot; `lamp.signal` only labels the slot. Bind it normally in each
  placement. `onMaterial` selects the lens material, not a new Lamp property.
- **Materials and reproducibility:** `Materials:[{Name, ContentHash}]` declares and
  hashes resources. Before assembly, embedded document materials win over exact
  names in the existing Materials palette (custom before built-in presets). Parts
  and Lamp use their actual colour/PBR/emission/maps; Draft binds real content
  hashes and Accept embeds normal GLB materials/images. Unknown or undeclared
  names use the neutral default with `parametric-material-undeclared`. Embedded
  resources survive library changes and cold-cache regeneration; successive
  corrections reuse the draft's GLB resources. Explicit
  `editor.parametricDraft {address, refreshMaterials:true}` resolves the current
  library again and returns new bindings for review before Accept.
  InputHash includes API version, actual CodeHash, normalized Values, base-part hash,
  family identity and declared child-family hashes, plus blueprint executor/factory
  versions and sorted Materials. Only label-using blueprints add glyph/fallback,
  Code 128 and DataMatrix encoder versions; legacy/no-label hashes keep their prior form.
- **Limits and ownership:** complete blueprint preflight bounds parts, operations,
  contours, arrays, vertices, intermediate allocations, memory and label pixels.
  Defaults include 256 parts, 512 ops, 60,000 vertices, 64 MiB estimated memory,
  8 labels per part/256 total, 262,144 pixels per label/4,194,304 total. Excess is
  `blueprint-limit`, never truncation. Resource leases own generated geometry,
  materials and textures through preview, replacement, failure and disposal.
  The preview's separate GLB parse has its own idempotent material/texture/image
  lease, retired with its baked asset after the final instance; BakedAsset alone
  disposes chunk geometry.
- **Consent and privacy:** the existing script-provenance flow (plan-2346) applies
  before execution, including cold placement regeneration; foreign families require
  consent. Cloud input is limited to public catalogue photos/data sheets or material
  explicitly approved by its owner. Never upload customer CAD; use local dimensions.
  Inspect only the isolated draft mosaic when sharing a generated object's image.

Agent details and executable recipes: `web_help("parametric")` and
`web_help("geometry-loop")`. Persisted fields: schema specification § 7a.67.

### Lamp (signal-light material)

`Lamp` is the browser counterpart of Unity's `Lamp.cs`. It changes the
emissive color and intensity of the first eligible mesh on the component node
or below it; helper meshes whose names start with `_` are skipped. The runtime
clones every material slot so a lamp never changes another mesh that shared the
authored material. Lamp meshes stay outside material deduplication, uber
material conversion, and the bake (they are `keep` meshes) so signal changes remain visible
and the normal hover/selection path continues to work.

The component reads `SignalLampOn` and the Unity-compatible
`SingalLampFlashing` field (`SignalLampFlashing` is accepted as an alias).
Without a signal, `LampOn` remains the authored state. `OnColor` is read
directly from the object-valued GLB extras; `Intensity` controls HDR emission,
`Flashing` enables blinking, and `Period` is the full on-plus-off cycle in
seconds. The viewer-owned `LampManager` uses a symmetric 50% duty cycle,
including the first cycle. `Period <= 0` produces steady light.

This symmetric blink differs intentionally from the asymmetric coroutine in
Unity's current `Lamp.cs`. Blink phase is deterministic per local viewer but is
not synchronized to a shared multiuser epoch, so clients joining at different
times can be phase-shifted. Emission works on WebGL and WebGPU; visible bloom
still depends on the renderer's active post-processing path and luminance
threshold. The asset editor includes red, amber, green, blue, and white
**Lamp / Signal** presets, with stronger blue and white emission to compensate
for luminance-based bloom.

### Sound (procedural drive sounds, plan-2019)

`Sound` (`src/core/engine/rv-sound.ts`) is the browser counterpart of Unity's `Sound.cs`. Attached to a node that carries a `Drive`, it makes that drive audible. It has three properties: **Kind** (`Auto` / `Drive` / `Cylinder` / `Hydraulic`), **Variant** (shown as **Type**: `Large` / `Medium` / `Small` for a motor, `Hard` / `Cushioned` for a cylinder, `Auto` only for hydraulics) and **Volume** (0..1). `Auto` resolves to `Cylinder` when the node carries a `Drive_Cylinder`, else to `Drive`; `Hydraulic` is only used when set. Speed, stroke times and end positions come from the Drive / Drive_Cylinder. The Unity fields `SoundType` / `Mode` are read only when the GLB carries neither `Kind` nor `Variant` (`Robot1/2` → Drive/Medium, `SmallElectric1/2` → Drive/Small, `AirPressure` → Cylinder/Cushioned). A variant that does not fit its kind plays as `Auto` and is listed in Problems (`sound-variant-mismatch`); a Sound without a Drive stays silent (`sound-without-drive`). The component claims nothing in the bake (`bake: 'merge'` — the Drive is the boundary) and is authorable, so it is added in the asset editor or with `web_editor_add_component` and edited with the generic component commands.

**What it sounds like.** A motor hums with a fundamental and inverter whine that follow the drive's visible speed relative to its configured `TargetSpeed` (clamped at 2×). A pneumatic cylinder ticks its valve when it starts, slides quietly and hits its end position once (Hard: with bounces; Cushioned: a throttled exhaust before the end, no bounce); a stop mid-stroke is silent. A hydraulic axis sounds only while it moves or relieves pressure (the pump does not idle at standstill), with a valve "tock" at start and stop, flow noise that follows the speed and — when it stops in an end position (cylinder) or at its positioning target (plain Drive) — the hiss of the pressure-relief valve for 2.4 s. A plain Drive (no `Drive_Cylinder`) as a pneumatic axis slides while it moves and knocks once when the move ends at its positioning target; a motor gets a subtle start and brake transient. The continuous voices are trimmed in favour of these events, and every Sound carries a fixed small spread (pitch ±7 %, level ±10 %, seeded from the node id) so identical axes do not sound identical. A simulation reset suppresses edges until each drive has come to rest, and a seek or teleport is recognised as a jump (no sound, no clack).

**Speed and pause.** Everything follows the simulation speed (`rv-speed-override.ts`): pitch from the visible speed, the long envelopes (slide, relief hold) advanced in simulation time, short one-shots compressed but not pitched up. A pause or speed 0 fades all voices out in 80 ms and freezes the envelopes; above 4× at most 10 one-shots per second sound.

**Audio engine** (`src/core/audio/`, loaded only on the first activation). One `AudioContext` per page (reference-counted over the viewers, closed with the last one) and one master gain per viewer (`rv-audio-engine.ts`). Six continuous voices (constructor argument `voiceCount`) are built once and re-assigned four times a second to the sources nearest to the listener (score = Volume / distance squared); nothing is re-created while running. Every voice and one-shot goes through an HRTF `PannerNode` (fallback equalpower, inverse distance, 2 m reference, rolloff factor 2) at the drive node's world position; the listener follows the active camera, in an XR session the headset pose (`renderer.xr.getCamera()`). The render-frame sampler (`rv-sound-sampler.ts`) reads only `currentPosition`, so live, playback and follower drives sound the same; synthesis parameters are in `rv-synth-motor.ts` and `rv-synth-pneumatic.ts`.

**Switching it on.** Sound is off by default. When the scene contains a `Sound`, the view cluster bottom right shows a speaker segment: click toggles it (command `view.sound`), the icon button is the only on / off toggle; hovering opens a volume slider (`view.soundVolume`, no separate switch); both persist in the browser (`rv-sound-enabled`, `rv-sound-volume`). The `SoundSystem` plugin (`src/plugins/sound-system-plugin.ts`) owns this per viewer. Before the first activation no audio code is loaded and no context exists; switched off afterwards, the context is suspended and the voice pool kept. Browsers start audio only after a user gesture, so an "on" set by MCP or restored from the last session starts sounding with the next click or key press. On iPhone, setting the Ring/Silent switch to Silent mutes web audio. The inspector's **Preview** button plays one run-up or stroke even with sound switched off.

### Scene buttons (PushButton3D, EmergencyButton3D, HandleSwitch3D)

The 3D control panel of a machine — the buttons an operator actually presses.
Five components mirror the Unity classes one-to-one
(`Packages/io.realvirtual.starter/Runtime/Modules/SceneButtons/`):

| GLB extras key | TypeScript | Role |
|---|---|---|
| `PushButton3D` | `RVPushButton3D` | Momentary (`timer`) or latching (`toggle`) push button, optional `lightSignal` |
| `EmergencyButton3D` | `RVEmergencyButton3D` | Latching mushroom head |
| `HandleSwitch3D` | `RVHandleSwitch3D` | Latching lever |
| `SceneButtonBase` | `RVSceneButtonBase` | Click/hover state machine — the actual pick target |
| `SceneButtonMoveable` | `RVSceneButtonMoveable` | Animated cap plus the button light |

A wrapper only configures the `SceneButtonBase` below it, exactly like Unity's
`Start()`; the base is what the pointer hits, because in Unity it is the node
that carries the collider and `OnMouseDown`. Its fields keep the Unity
camelCase spelling (`stateSignal`, `lightSignal`, `autoLight`, `isToggle`,
`simpleClickTime`, `axis`, `moveSpeed`, `hoverOffset`, `activeOffset`,
`mirrorHoverOffset`, `angularMovement`).

**Signals.** A click writes the `stateSignal` (`PLCInputBool`) as an OPERATOR
write, so it passes a `bound` slot authority and reaches the PLC in live mode.
A momentary button is held: `true` on pointer-down, `false` on release, but
never before `timer` / `simpleClickTime` seconds have passed (minimum pulse) —
both flanks through the same writer. A momentary press does not select the node.
Programmatic, ray and auto clicks stay one timed pulse. The base also SUBSCRIBES to its own
`stateSignal`, so a force, a reconnect or a remote echo resynchronizes the
optics instead of leaving the button visually stuck. `liveControlled` blocks
only autonomous state changes (an `activeOnStart` self-click), never the
operator's own click. The light follows `lightSignal` (`PLCOutputBool`) when
one is wired, otherwise the button's own state (`autoLight`).

**Light.** Unity swaps two material assets; the GLB carries only the "on"
material, so the WebViewer synthesizes the pair at bind time — one clone with
emissive, one without — and swaps between them. Equal `baseMaterial` /
`activeMaterial` names mean the button has no light at all and its authored
material is left untouched.

**Rendering.** The cap mesh is flagged `_rvSceneButtonMesh` and therefore stays
out of material deduplication, uber-material baking and the bake chunks
— it moves and changes material at runtime. The static button base stays
baked. Press/turn animation and the momentary release timers run in the
viewer-owned `SceneButtonManager` (`viewer.sceneButtonManager`), ticked in
`CoreSubsystems.visuals(dt)`.

**Press and hold.** `ScenePressController` (`src/core/rv-scene-press-controller.ts`)
turns pointer input into one press and one release of a momentary button. The
release happens on pointer-up or cancel, on leaving the button, on leaving the
canvas, on window blur, a hidden tab and a mode change, each after the minimum
pulse; on a model change or dispose the signal goes `false` immediately. A press
on a button starts no camera gesture, also not by touch. While the runtime is
detached (editor mode) the pulse timer keeps running on wall-clock time.

**Remaining deviation from Unity:** Toggle, `EmergencyButton3D` and
`HandleSwitch3D` switch on click (pointer-up), where Unity switches on mouse-down.

### EnergyChain (cable carrier)

`EnergyChain` turns a rigid CAD energy chain (drag chain, cable carrier) into
one that moves with its linear axis. Attaching the component to the CAD node is
the entire user action: drive axis, bend radius, link height, chain length and
the position of the bend are **measured** from the rest pose, and every numeric
field left at `0` keeps auto-calibrating. `Anchor` and `Follower` are node
references (Unity `Transform` fields, wire `componentType`
`UnityEngine.Transform`); they are shown read-only in the inspector and
corrected through `web_editor_set_field`, which the component resolves live —
no reload.

With `Follower` left empty the moving end is derived from the scene context
(`rv-energy-chain-assign.ts`): first from a **drive** whose travel direction is
parallel to the measured chain axis, otherwise from a **`Kinematic` node**. In
both cases the chain end that lies inside — or nearest to — that node's moved
subtree becomes the moving one. The automatic stages refuse to answer rather
than guess: a candidate that cannot tell the two ends apart (they sit only `2R`
apart, so the nearer one has to win by at least `R`), or one further away than
the chain is long, is skipped, and the chain degrades to its rest pose. An
explicit reference always overrides both stages; clearing it falls back to them
without rebuilding the rig, because assignment is path configuration, not
structure.

The motion is a closed formula, not a solver: straight strand → half-circle bend
→ straight strand, with the bend at `c = (L − πR + a + m) / 2`, i.e. travelling
at exactly **half** the follower speed while the chain length stays constant.
It is therefore deterministic, timestep-independent and allocation-free per
frame.

Rendering uses `SkinnedMesh`: **one skinned mesh per source mesh, all bound to a
single shared `Skeleton`**, because a CAD chain is regularly split across
several meshes with their own transforms (the reference part keeps both strands
in one mesh and the bend in another). The originals stay in the tree, hidden.
Bones are concentrated on the bend — the two strands are antiparallel, which is
the degenerate case for linear blend skinning — and the count is clamped up to
the minimum derived from a 15° per-joint limit (21), reported in the status line.

All geometry lives in the **chain-local bind frame**, so a chain under a moving
kinematic parent, a planner-relocated asset or a multiuser transform moves as a
whole without deforming. Chains are excluded from material dedup, uber-material
baking and the bake chunks; picking runs through an invisible envelope hull
registered as an auxiliary raycast target, since a `SkinnedMesh` never enters
the pick BVH. GLB export restores the original meshes and prunes the rig — the
rig is rebuilt deterministically on load. If calibration or the follower
assignment fails, the chain simply holds its CAD rest pose and says why in its
status line; it is never worse than an unrigged part.

### Chain (chain conveyors, bucket elevators)

`Chain` is the other chain, and it has nothing to do with `EnergyChain` above:
N identical elements — links, buckets, carriers, pallet fixtures — riding a
spline, all moved by ONE `Drive`. It is the browser counterpart of Unity's
`realvirtual.Chain` + `ChainElement`, and Unity remains the single source of
truth for both the curve and its frames.

The curve is **baked at export time**. `Chain.Spline` carries an arc-length
equidistant table of position, tangent and up vector (flat
`[px,py,pz, tx,ty,tz, ux,uy,uz]` per sample, metres, in the chain node's LOCAL
frame) plus `closed` and the true `length`. The viewer only interpolates it:
no spline mathematics is duplicated in TypeScript, and the up vectors come from
Unity's `SplineContainer.EvaluateUpVector` rather than from a browser-side
parallel transport, so there is no frame-flip class of bug to fix.

The elements are **built, not loaded**. On load the component clones the
`ChainElement` template `NumberOfElements` times, after dropping any child that
follows Unity's generated-element convention `<NameChainElement>_<n>` (tolerating
the glTF `_N` de-dup and the Unity `(N)` suffix) — a scene exported with Unity's
edit-mode preview would otherwise deliver a second, stale set. Every clone gets
its inherited rv_extras stripped (the `rv-source.ts` MU rule: `Object3D.clone()`
JSON-round-trips `userData`) and carries `_rvChainElement`, which
`pruneRuntimeHelpers()` drops before an editor save. In an **authoring load**
nothing is cloned at all, so the asset editor saves the template only.

Per tick the element position is `drivePosition + start + OffsetToDrivePosition`
in millimetres, converted to an arc-length fraction over
`ScaledOnFixedLength ? FixedLength : Length`. The wrap is Unity's, verbatim: a
modulo on OPEN and closed splines alike (no clamping), with the negative branch
`1 - |p| / length`. The tick hangs at the END of `CoreSubsystems.drives()` — after
the drive loop and BEFORE transport (plan-2325) — so an element never lags its own
drive by a frame and a stopper on an element sees this tick's pose in the
transport step. Every runner (continuous, DES, the viewer fallback) calls
`drives()` once per tick, and
`resetSimulation()` calls `chainManager.resetAll()` AFTER the `drive.reset()`
loop — deliberately not from the `simulation-reset` event, which fires before
the drives are reset.

**Replicated components (plan-2325).** A component on the template that declares
`runtimeClone: 'replicate'` — a `TransportStopper` with `Push`, i.e. a chain dog —
gets a live replica on every element after parenting
(`rv-runtime-clone-replicas.ts`): the clone strip keeps a plain-data note
(`_rvCloneReplicas`), the chain turns it into create → applySchema →
setComponentInstance → init, without NodeRegistry entry or identity, never
saved. The template's own instance goes inert (`setRuntimeTemplate`). A field
edit on the template component reaches every replica (`reapplyConfig`); adding,
removing or restoring it on the template (editor op, undo, redo) rebuilds the
replicas of all elements. Replicas are disposed before their element leaves the
scene. A `Source` does the same for its clone MUs (a template with a replicating
component forces the clone path; the replica knows its carrier MU).

Chain subtrees are keep meshes of the bake (they move every tick) and
kept matrix-dynamic by the static-freeze pass. Degrading is quiet and total: a
missing or under-sampled `Spline`, or an unresolvable template, makes the chain
inert with a warning; an unresolvable `ConnectedDrive` places the elements and
never moves them — matching Unity, which logs and keeps running.

### Web handling (fabric, paper, film, foil, coil)

`RibbonRoller`, `RibbonWinder`, `RibbonDancer` and `RibbonPath` bring **endless
material** to the viewer.
Everything else that moves in realvirtual WEB is a discrete part on a conveyor or
a chain; a web is a single continuous strip that runs over rollers, is paid out
by one roll and taken up by another, and gets shorter on one end exactly as fast
as it gets longer on the other.

**`RibbonRoller`** is a roller: a contact radius (`RadiusMm`, or `0` to measure it
from the mesh), a local `Axis`, and the side the web lies on.

A roller is **driven** when a ROTATIONAL `Drive` sits on the SAME node with an axis
parallel (or antiparallel) to `Axis`. Its surface speed

```
v = omega · π/180 · r · dot(driveAxis, rollerAxis)
```

is the web speed of its section, and that is the **only** speed source a web has.
`omega` comes from the drive POSITION difference of the tick, not from
`currentSpeed` — which is a magnitude in `DriveTo` reverse travel and under
`positionOverwrite`, and would run a web forward while its drive turns back.
Every other roller is a **follower** the path turns at `omega = v / r`, so a small
idler visibly spins faster than a large one. A LINEAR drive, or one whose axis is
not parallel to the roller axis, warns once and leaves the roller a follower;
`RotationDirection` is presentation only and never enters the web speed.

The drive is looked up in the node registry on **every** read, so adding or
removing one in the editor takes effect on the next tick.

`SpinMode: Texture` (followers only) is the cheap way to show a spinning roller:
the node stays still and its MANTLE material scrolls by `v / (2πr)·dt` instead.
Such a roller costs no per-tick transform and is frozen as static geometry (it
stays out of the bake chunks all the same — a chunk shares one material
and has no per-instance UV offset). `MantleMesh` names the mesh that scrolls;
left empty it is the roller node itself, or the largest mapped mesh child outside
a `Faces` node, so the end discs stay put. The effective mode is decided per tick:
a roller that gains a drive goes back to turning immediately, and one that loses it
returns to its authored pose and resumes scrolling.

**`RibbonWinder`** is a roller whose radius follows the wound length,
`R(L) = sqrt(CoreRadiusMm² + L·RibbonThicknessMm/π)` — the standard
integration-technology roll build-up, written in radii. **Length is the state and
the radius is derived from it**, never the other way round: that keeps the roll
exactly reversible, so a rewinder run backwards returns to its authored diameter
instead of drifting. The roll is shown by scaling a node radially, so a CAD reel
needs no remodelling and no geometry is rebuilt per tick.

That node is **the winder node itself** whenever it carries geometry: the roll IS
the mesh, and its core is a `_Core` SIBLING, never a child — a child would scale
with the paper and the core would visibly grow. `RollMesh` is for the two cases
that structure does not cover: an empty parent node with mesh children, and a
separately modelled CAD roll.

A winder must be the FIRST or the LAST entry of its path's `Rollers`; it feeds
`DiameterMm`, `WoundLengthMm`, `Empty` and `Full` back as PLC input signals. A
winder with a rotational drive is a driven roller like any other, with `R(t)` for
its radius — so its surface speed rises as its roll grows.

`WrapDeg` (degrees, default `0`) is how far the web is **shown wrapping the roll**
before it reaches the running tangent, on an unwinder, or after it leaves it, on a
rewinder. An open path starts and ends at a tangent POINT, which is geometrically
right and looks wrong: the strip appears out of thin air beside the reel. A
`WrapDeg` of 270 prepends an arc at roller 0 and appends one at roller `n-1`, so
the band visibly comes off the parent roll and is taken up on the reel — which is
what the `DemoRibbonSlitter` does on all three of its winders.

The arc rides on the same circle as the rest of that roller, so it follows `R(t)`
through the ordinary dirty-gate rebuild with no extra code, and `0` — the default —
reproduces the plan-459/460 geometry bit for bit. Unlike an inner wrap, whose
sweep is derived from two tangent points and folded into `[0, 2π)`, this sweep is
given directly and is **not** normalised: `WrapDeg: 450` really is a lap and a
quarter. The field is read only when the winder is the first or last entry of a
path — which, since a winder may not sit anywhere else, is everywhere it is legal.

**`RibbonDancer`** is a roller that also **travels** and thereby stores web. It is
what lets two drives of one machine run at slightly different surface speeds
without the web going slack or tearing. It splits its path into an upstream and a
downstream section at its own departure tangent point and integrates the
difference:

```
L = L + (v_up − v_down)·dt        position = HomeMm + L / Strands
```

It is an **integrator with anti-windup**, not a spring: at a stop, `L` is
recomputed from the clamped position, so a reversal takes effect at once instead
of first running out a length the machine never held.

The limits are **directional and never stop a drive**. At `TravelMaxMm` only
further filling is prevented (`v_up` is held at `v_down`), at `TravelMinMm` only
further emptying. The web keeps running at the slower side and the opposite delta
always frees the carriage — a symmetric stop would deadlock at zero. (Winder
`Empty` / `Full`, by contrast, still stop every section of the group.) The PLC
regulates on `PositionMm`, `AtMin` and `AtMax`.

One dancer per path is supported; a second, or one at either end of `Rollers`, is
ignored with a warning. A dancer shared by several strips is only legal when both
of its neighbouring sections resolve to the same driven roller for every strip —
in practice, when it sits before the slit; otherwise it is held at `HomeMm` for
the whole group.

**`RibbonPath`** is the web itself: an ordered, **open** chain of rollers and a
band mesh built along the arc length. The tangents and wrap arcs are computed
from the roller poses and radii — nothing about the path geometry is exported,
and a rebuild only happens when a winder radius or a roller transform actually
changed (a moving dancer is such a change, so its path rebuilds per tick). Plain
motion costs one texture offset per section and N roller rotations.

Each dancer splits the path into **sections**. A section runs at the surface speed
of its **last** driven roller in running direction (the pulling one); several
driven rollers in one section that differ by more than 1 % warn once, because slip
is not simulated. A section without a driven roller takes the next driven section
in running direction, and a trailing one the previous; a path with no driven roller
at all stands still with a warning. Each section is a `geometry.addGroup` range on
the one band mesh with its own cloned material, so the two sides of a dancer
visibly run at different speeds — the clones share `map.image`, so N sections cost
one texture upload and N draw calls.

> `RibbonPath.ConnectedDrive` and `SpeedSource` are **deprecated and ignored**
> since plan-460. They remain in the v1 schema so a plan-459 document still
> validates; loading one that sets them logs a single warning naming the fix (put
> a rotational `Drive` on the driving roller).

Sides matter: two neighbouring rollers with the SAME `RibbonSide` are joined by an
outer tangent, two with DIFFERENT sides by a crossed one. That is how an S-wrap
is authored, and alternating sides along a zig-zag is what keeps every wrap a
short arc.

A **slitter** is N `RibbonPath`s sharing one unwinder. Paths that share a roller
form one **group**, so an empty or full roll anywhere in the group stops every
strip in the same tick and each winder's length is integrated exactly once. The
strips do NOT have to run at the same speed: each section reads its own driven
roller, and two rewinders pulling at different rates is exactly what the dancers
in between are for.

The mathematics lives in three modules that import nothing at all — not even
`three`: `engine/ribbon/ribbon-geometry.ts` (tangents, arcs, arc-length sampling),
`engine/ribbon/ribbon-winder-math.ts` (roll build-up) and
`engine/ribbon/ribbon-dancer-math.ts` (the store balance and its anti-windup). Everything is **millimetres**
up to and including the sample table; `RVRibbonBandMesh.write()` is the single
mm → m boundary. The later Unity port is a transcription of those two files.

`RibbonSide` defaults to **Auto**: an inner roller is wrapped on the face that looks at
the chord between its neighbours, which is the wrap under 180° — the only one a real web
can take (an explicit side on the far face makes the strands cross). A slitter's strips
name the cutter as `SlitAtRoller` with the web's `FullWidthMm`: before it the path draws
the full web centred on the first roller, after it the strip in its own lane at the last
roller's axial offset, and of all strips slit at one roller only the first (by node path)
draws the shared part. Paths that share ANY roller form one group with one speed.

The cut is at the **arrival** tangent point of the slit roller — where the web
meets it, which is where the blade sits — and not at the departure point. Two
strips cut at one roller leave it at DIFFERENT angles (their next rollers
differ), so cutting on departure made the pre-slit owner draw full-width web over
an arc its sibling was already drawing in its own lane, and the two z-fought on
the roller. On arrival every strip reports the same slit sample and draws only
itself from there on.

That identity rests on the sampling grid being **absolute**: `sampleArcLength`
puts sample `i` at `i * 1000 / SamplesPerMeter` mm and the last sample on the
path end, so the only non-uniform interval is the last one. The earlier
`total / (count - 1)` spacing made every sample position depend on the TOTAL
length, and two strips ending at different rewinders then rounded the same
physical point to indices up to a sample apart — the shared web stopping short of
the blade, or running past it. `RVRibbonBandMesh.setTextureLength` absorbs the
short last interval as a uniform, sub-per-mille scale rather than a visible
stretch at the winder; see its doc comment.

Up to the cut the strips are one web, so their resolved wrap SIDE at each shared
roller must agree; `RibbonManager` compares them and warns once per document when
`RibbonSide: Auto` resolves two strips differently (it keeps drawing — the repair
is a modelling one). The comparison is re-run whenever a path reports a changed
`sidesVersion`, not only when the groups are built: `Auto` is re-resolved on every
solve, so a travelling dancer can flip a shared side in the middle of a run.

Web subtrees are keep meshes of the bake and kept matrix-dynamic by the
static-freeze pass, exactly like `Chain`. Degrading is quiet and total: an
unresolvable roller, a winder in the middle of the list, a roller axis off by
more than 2°, or two circles that admit no tangent make the path inert with a
named warning, and the rollers simply stand still. Demo document:
`../realvirtual-WebViewer-Private~/projects/Development/models/DemoRibbonSlitter.glb`
— one unwinder, four idlers, a driven nip, a dancer per strip and two driven
rewinders, on 3 mm material so the roll diameters visibly migrate within minutes.
The rewinders turn at a constant angular speed, so they start slower than the nip,
fill their dancers to `AtMax`, and overtake it as their rolls grow — the whole
point of a dancer, on screen. `Idler_02` runs in `SpinMode: Texture`.

It is **internal**, not in the public demo project; tests reach it through
`DEV_GLB.ribbonSlitter`. Generated by the private
`scripts/build-demo-ribbon-slitter.mjs`.

#### Web tension (plan-471)

By default the web is **taut** and carries no force. Setting
`RibbonPath.TensileStiffnessNPerMmWidth > 0` makes tension a state of the model:
the path is partitioned into **zones** between consecutive BOUNDARY rollers — the
two ends, every driven roller, and the dancer — and each zone carries one signed
strain `eps`, integrated from the standard span model of web handling,

```
L * d(eps)/dt = (v_B - v_A) + eps_in * v_A - eps * v_B      ->   T = K * w * eps
```

with `L` the **mechanical** length of the zone: its free spans plus the wrap arcs
of the idlers inside it, never the arcs at its own boundaries (there the web lies
on the roller and cannot stretch), and taken from the analytic segment lengths,
never from sample indices. The step is **implicit** Euler, which is
unconditionally stable for `v_B >= 0`; the explicit form blows up as soon as
`dt * v_B / L > 2`, which a 60 Hz tick over a 200 mm span at 1 m/s already does.

The stiffness is a **secant stiffness per unit width** (N/mm of width at 100 %
strain), read off the strip tensile curve of EDANA/INDA NWSP 110.4. `E*A` is
deliberately not the input: the caliper of a nonwoven is compressible and not
uniquely defined, and there is no Hookean region at all — which is also why
`MaxStrainPercent` is mandatory rather than decorative.

Three signs, one rule:

| `eps` | | |
|---|---|---|
| `> 0` | taut | `T = K * w * eps`, exactly today's geometry |
| `= 0` | the limit | exactly today's geometry |
| `< 0` | slack | `T = 0` — a rope does not push — and the excess `\|eps\| * L` **sags** |

The sag is a quartic bump `f(s) = 16 d s^2 (1-s)^2` on the free spans only,
distributed in proportion to their length, in the direction of gravity projected
perpendicular to the chord and expressed in the PATH's own local frame (so a web
under a rotated parent still hangs downwards in the world). `f'(0) = f'(1) = 0`
is the whole reason it is a quartic: the sagging line leaves both contact points
ALONG the chord, where a parabola would put a visible kink exactly at the roller.
Depth from excess is `d = sqrt(D * L / (256/105))`, capped at `L/2`; past
`d/L = 0.17` the closed form is more than 5 % out on the excess and the readout
marks the zone `~`. Only EXISTING samples are displaced — count, step and indices
are untouched — and the line tangents come from `f'(s)` analytically, never from
a central difference, which would reach across the line/arc corner.

A driven boundary contributes its OWN surface speed even where its section is led
by a roller further downstream — that difference is the only thing that ever
builds tension. An end roller WITHOUT a drive is dragged by the nearest driven
roller in the direction the web reaches it from: the first one downstream for a
free unwinder, the first one upstream for a free rewinder, falling back to the
section speed when that side has none.

**A loaded dancer is a tension setter.** `RibbonDancer.LoadN > 0` imposes
`T = LoadN / Strands` on both neighbouring zones immediately and algebraically,
while the carriage POSITION keeps following the speed difference alone — so
changing the load at equal speeds changes the tension and moves nothing. `0` (the
default) is the purely kinematic dancer.

**Colour is a dead band, not a gradient.** Inside `ToleranceBandPercent` around
`TargetTensionNPerM` the web is not tinted at all — the customer's material is
left alone — and outside it the saturation grows continuously from a visible step
at the band edge to full at the alarm threshold: blue below, orange above, and
fully saturated cyan (`SLACK`) / magenta (`OVER`, `BROKEN`) pulsing at the two
alarms. Cold/warm rather than red/green, and a hard Yes/No edge rather than a
shade to estimate. The two alarms additionally set an **emissive** term, because
`.color` multiplies the map and would be invisible on a dark film.

A render group is the intersection `(section, zone)`: the scroll lives at the
section, the tint at the zone, and neither partition refines the other. The group
COUNT is topology-only (`sections + zones - 1`, coincident boundaries becoming
zero-width groups), so a travelling dancer updates group RANGES in place and the
warm tick allocates nothing.

Thresholds **alarm, they do not clamp**. The single latching rule of the whole
feature is `BreakForceNPer50mm`: reaching the strain it implies freezes that
zone until a simulation reset. Signals: `TensionN`, `SpecificTensionNPerM` and
`StrainPercent` measure the LAST zone; `IsSlack`, `IsOverstretched` and
`IsBroken` are an OR over all of them. `ShowTensionLabels` adds the readout
overlay (`rv-ribbon-tension-overlay.ts`): a label per zone with N/m, PLI, strain
and a trend arrow, plus a force and travel-bar gizmo on a loaded dancer.

**The fallback is hard.** At `TensileStiffnessNPerMmWidth <= 0` the partition is
never built and no new code path is entered, so a document without tension
produces a bit-identical sample buffer and group list — which
`tests/ribbon-tension-render.test.ts` pins with `toStrictEqual`. Not modelled in
this revision, each for a stated reason: slit paths (the strips share a web
before the cut and would have to share a strain — reported once, then run taut),
reverse running (the zone direction would have to flip — frozen, warned once),
more than one dancer per path, UV stretch, necking, and brake torque / taper.

The mathematics lives in two more import-free modules,
`engine/ribbon/ribbon-tension-math.ts` and `engine/ribbon/ribbon-sag-math.ts`.
Demo document:
`../realvirtual-WebViewer-Private~/projects/Development/models/DemoRibbonTension.glb`
— a driven unwinder, three nips, a dancer loaded to 100 N and a surface rewinder,
with an 800 mm demo span between `Nip_1` and `Nip_2`. Slow `Nip_2` to 784 mm/s
and that zone sags and turns cyan; raise it to 816 and it turns magenta without
changing shape. Generated by the private
`scripts/build-demo-ribbon-tension.mjs`; tests reach it through
`DEV_GLB.ribbonTension`.

### Robot IK (serial chains)

For a six-axis path, start with the elbow up and leave room for J6 to turn.
Rigging and path creation can prefill empty `HomeJoints` on an owned robot.
Without home, the first point prefers front/up within the reserve tier.
Adding a point follows its predecessor, while editing preserves its own
configuration when possible. Check the path before running and before repeating
the last-to-first move. In development, `robot.pathQuality` enables explicit
configuration selection at PTP points and joint travel and reserve diagnostics
in `ik.path.check`. A LIN configuration change is an error. See `web_help robot`
under “Good paths” for the workflow and thresholds.

`RobotIK` drives six-revolute-axis robots and four-axis SCARA chains through
`IKPath` / `IKTarget`. SCARA supports R,R,P,R, R,R,R,P and P,R,R,R, with parallel
joint axes (R = rotary, degrees; P = linear, physical mm). It controls position
and yaw about the common axis; a tilted target reports `orientation not controllable`.
Other four-/five-axis kinematics are refused. SCARA uses the serial-chain solver,
not Pieper; vendor program export (`ik.program.export`) supports **6R only**.

For spherical six-axis wrists, the runtime OPW frame adapter is measured from
the joint chain: arbitrary base-axis direction, signed geometric parameters and
per-joint sign/zero mapping. FK verifies the adapter before use; the rig/diagnostic
report includes `OPW frame: adapter verified ...` with maximum position/orientation
errors, or a rejection reason. Stored Unity OPW fields keep their meaning; the
verified adapter supplies runtime geometry. Legacy-core `ksqr` compensation is
applied only at the solver boundary (the core fix is tracked separately in
plan-2309). **Every Pieper solution**, including the legacy fallback, must pass
chain FK with errors below **0.1 mm / 0.1 deg** before selection. This guard also
applies at singular wrist poses, where the f32 core can leave small residuals.

`RobotIK.TcpOrientationSource` selects Pieper target-orientation semantics:
`Flange` (default) preserves Unity's flange orientation, with `ToolOffset` applied
in the target frame; `TcpNode` uses the TCP node's orientation and is written by
web rigging. The field affects Pieper only; the cobot solver always uses the TCP
node. `Drive.Offset` is included in the IK chain's command-zero pose, so solved
and stored axis values remain drive command values. Rotational solutions use the
nearest feasible whole-turn representation relative to the reference pose; linear
values are checked directly. Stored `AxisPos` and applied values use that same
representation. If any axis has no feasible value, the complete pose is refused
before any drive changes.

`ik.robot.rig` never writes a rig on the document root. A document-root request
uses the single suitable top node; the asset editor can group multiple top nodes
transactionally under a robot node, otherwise the command refuses and asks for
grouping. Editor derivation reads logical kinematic parents (group integration and
`KinematicParentEnable`), without re-parenting the authored tree; physical
re-parenting remains in bake preparation.

Paths for placed library robots live in the **project**, with
`IKPath.RobotIK` stored as a component reference by **address**. An explicit
reference wins; only an empty field falls back to an ancestor robot. With
`ik.path.create`, `robotPath` selects the robot and `parentPath` selects an owned
project parent. By default a placed robot's path is created beside its outermost
placement; an owned robot's path can still live below the robot. Creating nodes
inside placed content is refused before recording an op (B16), including waypoint
creation in a path inside a placement. See [the MCP workflow](webviewer.mcp.md#robot-rigging-and-project-paths).

Coordinated motion is programmed in Structured Text (ST); IKPath coupling is legacy.
The Inspector hides an unconfigured coordinated-motion group and shows existing values in a
collapsed, read-only **Legacy coordinated motion – use ST** group. The development gate
`robot.coordinatedMotionUi` retains the existing editors; runtime coupling and stored fields are unchanged.

Robot motion has one read-only authority query, `motionAuthorityOf(robot)`. It
observes the enabled MotionGroup's existing robot lock, live and forced control
slots (including `Drive_FollowPosition` inputs), and identified axis claims.
Feedback slots do not control motion. A declared external axis that cannot be
resolved refuses editing instead of treating the robot as a six-axis robot.
Occurrences of the same library robot have independent editor sessions.

The point editor shows the refusal reason and leaves the robot pose untouched
while a controller owns it. Starting a path or enabling a MotionGroup hands off
the editor's axes synchronously. The editor stays locked during movement,
waiting, pause, path loops and chained paths; a loop or chain requires Stop or
Reset before editing resumes. Point transforms, numeric poses, solution previews
and point changes require a document that can save to its own project. Shared or
read-only documents show no point gizmo. During feature activation the refusal is
`Robot tools are loading`. The coordination loads on demand with `component:RobotIK`.

`ik.robot.stop {robotPath}` stops that robot's paths and manual session and
releases their axes. It does not release a MotionGroup's lock or another axis
owner. Manual-session infrastructure stops on reset, model/component removal or
authority takeover and holds during pause; goTo uses the existing synchronized motion profile.
`ik.path.selectFirstProblem {pathPath}` checks a path and selects its first
unreachable point or point without replay angles. Selection remains available
while the editor is locked and returns the blocking reason without posing axes.

### Robot hover menu

Hover any part below a `RobotIK` to see **Teach point**, **Run / Stop**, **Home**, **Jog**, **Rotate**, **Reachability** and **Export program**.
The same menu works in HMI and the planner, including nested placements. Path
markers are hoverable even when the target node has no geometry; hover a marker
for **Move robot here** and **Remove from path**. Labels are not pick targets,
opaque geometry still blocks a marker, and no menu appears during a gizmo drag.

The bottom context toolbar shares the floating tool strip's glass surface and
control sizes. With the point toolbar enabled, point actions are grouped as
Teach (MyLocation), insert before/after (pins with up/down arrows), move up/down
(double arrows), the PTP/LIN text switch, and one configuration stepper with a
single solution counter. Teach uses MyLocation in the robot and Jog menus too.

Click the counter between the configuration arrows to open **Solutions** in either
toolbar placement. Each reachable solution marks **Current** from the point's saved
`AxisPos` and **Closest to live pose** from the robot's current drive values; these
can be different. The live comparison is sampled when the menu opens and at each
hover-menu registry revision, rather than on every animation frame. Near-limit
warnings use the actual drive limits, including the rail, without wrapping angles.
Hovering a row previews the whole arm and coupled tool at that solution and its rail
value. Leaving the row or closing the menu restores any still-active Jog or point
preview. Hover writes neither drive values nor document/undo state. Clicking a row
runs `ik.target.solve {targetPath, solutionIndex}`; the arrows keep stepping directly.
The shared popover flips to the available side, stays in the toolbar's hold zone,
and closes with Close, Escape, an outside click or a change of point.

Configuration labels (Front/Back, Elbow up/down, Wrist flip/no flip, or independently
Undetermined at a singularity) appear only with `robot.armConfiguration` released.
The solution list, closest marker, warnings and ghost do not require that gate.
`ik.target.toggleSolutions {targetPath, on?}` controls only the menu's session state.
`web_query("ik.target.solutions", {targetPath})` reads the same `pointConfigurations`
port without requiring an active point editor. It returns `selectedIndex`,
`closestIndex`, limit rejection diagnostics, and solution rows with zero-based
`solutionIndex`, `angles`, optional `labels`, `nearLimit` distances and `railMm`.
The numeric port keeps `solutions` as joint arrays and carries row metadata in the
parallel `details` array for existing consumers.

The lazy `robot-quick-program` body owns the `ik-solutions` content registration and
one reusable `SolutionPreviewController` per robot. Its runtime updates previews
per frame and releases them on robot removal, model clear, deactivation and dispose.
Popover registrations return a generation-safe disposer and accept an owner; closing
an owner's active popover precedes unmounting its content. React owns no scene objects.

Selecting a path point prepares its gizmo and values with the parameter panel
closed. **Edit parameters** (Tune) in the point toolbar toggles the existing
position, rotation and motion fields in a glass panel attached directly below
the button; it flips above when space is limited. The button shows its open
state. A second click, Close, Escape or deselection closes the panel; selecting
another point starts closed. Escape in a numeric draft keeps the standard field
behaviour. Insert before/after, Teach and configuration actions stay in the
toolbar. `ik.target.toggleParameters {targetPath, on?}` controls only this UI
state (`on` omitted toggles), with no document edit, undo step, macro or stored
preference. Closing parameters leaves the selected point and its gizmo active.

The Move gizmo for a robot path, its WorkObject and a point starts with translation
handles only. **Rotate** in the robot menu or point toolbar adds the rotation rings.
`ik.robot.toggleRotation {on?}` sets the same state (`on` omitted toggles). This is
view state for the current browser tab: closing a point or changing documents keeps
it, while a new tab starts with rotation off. It writes no document field, local
storage, undo step or macro line. The toggle is available with a read-only document;
the move itself still uses its existing authoring gates. Turning rotation off during
a ring drag cancels that gesture and restores its starting pose.

The active path is session state per robot occurrence: its only path, otherwise
the last path used (started, selected, or its point edited), otherwise its first
`StartPath`. With several paths and no history or `StartPath`, Teach and Run
refuse with `Select a path of this robot first`. Select the intended path in the
hierarchy; Run and Teach then name it. The hovered robot always supplies the
robot identity. A point shared by paths of two robots has no hover menu; pass an
explicit `robotPath` in a command.

`ik.robot.teach {robotPath, pathPath?}` captures the current tool pose and joint
positions. Without a path it creates `Program1`; path, point and membership are
one document transaction, one Undo step and one macro line. A point failure rolls
the path back. A rail is captured as `ExternalAxisMode=Fixed` with its current
`ExternalAxisPos`. New programs for placed robots live beside the outermost
placement in the project document. An existing path inside a library placement
cannot accept new nodes; create a project path with `ik.path.create` instead.

**Moving a path point (plan-2516).** Every way of moving an `IKTarget` — the point
editor's gizmo (the shared `TransformGizmo`), `editor.transform`, the numeric pose,
the asset editor's gizmo and MCP — is ONE history step that holds the transform AND
the re-solved `AxisPos` (and `ExternalAxisPos` on a rail). The IKTarget's
transform-commit participant (`src/core/hmi/robot-point-transform-participant.ts`)
solves the pose the point will have, seeded with its stored angles; an unreachable
pose stores `AxisPos []` ("not taught"), joint limits or an unavailable rail refuse
the move. **Undo, redo, draft recovery and reload never call the solver** — they
play the stored document values back. While dragging, the robot follows live
(at most one solve per frame), the handles turn red when unreachable, Escape returns
the point to where the drag started, and a refused commit puts it back as well. The
participant loads with the robot tools (`component:IKTarget`); until then a move is
refused with "Robot tools are loading". Moving a parent or a WorkObject does not
re-solve its points.

**Macros for point moves.** A recorded point transform is one `editor.transform`
command line with the complete target pose (all local position, rotation and scale
values resolved). Single-point Zero position, Rotate 90° and To ground actions
record their resulting target pose as well. The line contains no `AxisPos`,
`ExternalAxisPos`, participant writes or participant replay groups. On replay the
normal command and transform participant solve IK again, using the current point
angles as their seed. The target pose stays the same regardless of the selection;
a different starting configuration can select another IK solution.

When available, the line also carries diagnostic arm-configuration metadata. The
current analytical Pieper solver exposes its original solution slot (before filtering);
that slot is recorded without inventing shoulder/elbow/wrist flags or turn counts.
Numerical solvers and ambiguous slots have no stable configuration label, so their
metadata is omitted. A changed available configuration reports the warning
`macro-replay-ik-configuration-changed` in Problems, naming the point and both
configurations, and replay continues. This warning clears on a matching replay or
when the model is cleared. Document Undo/Redo still restore the committed joint
values without solving again.

`ik.robot.goTo {robotPath, targetPath}` replays the saved `AxisPos` and
`ExternalAxisPos` as a synchronized point-to-point move; `{robotPath, home:true}`
returns every joint and the rail to its `StartPosition`. It uses the existing
profile with drive speed, acceleration and jerk settings and the point's
`SpeedToTarget`. It neither solves IK nor writes a document. Dynamic physics axes
are refused. Stop, reset, removal or an authority takeover ends the manual move;
the point editor hands its axes off before motion and resumes after it ends.

Runtime actions work in HMI and the planner while simulation advances. The asset
editor has its own rules, see *Robots in the asset editor* below. Edit actions
disappear for documents that cannot save to their own project; an action that
cannot run is hidden from the pill (the title `<robot> · <path | no path>` carries
the state), and the command gives the same refusal reason as MCP. **Remove from path** dispatches `ik.target.remove` with
`keepNode:true`: it removes the only containing path's reference, or the active
path's reference when several paths contain the point, while retaining the scene
point and its other path memberships, including after save/reload. Omitting
`keepNode` keeps the command's historical deletion behaviour.

#### Jog

Click **Jog** to attach the existing transform gizmo to the current tool tip.
Drag an axis, the centre or a rotation ring to move the robot by IK. The solver
chooses a valid solution near the current joints. An unreachable pose leaves
the robot where it was and shows the reason in Problems; a reachable pose or
ending Jog clears the finding. **Jog frame: World/Tool** switches the gizmo axes.
On a rail the current rail value stays fixed throughout Jog.

`ik.robot.jog` takes `robotPath`, boolean `on` and optional `frame` (`world` or
`tool`, initially `world`). A different explicit frame updates an active
session; a duplicate start is refused with the robot name. goTo/Home and Jog
exclude each other. Starting a path ends Jog synchronously. Click Jog again,
press Escape, send `on:false` or use `ik.robot.stop` to end it. Reset, model
change, robot removal and controller takeover also release it before another
Jog pose tick. Pause holds the pose while authority checks continue.

The point gizmo is hidden and point writes are locked during Jog; the editor
resumes through its existing ownership and document gates afterward. Jog works
in every viewer mode, including transient documents, while simulation advances;
the asset editor disables it with a reason. An available IK solver and valid
rig are required; dynamic physics axes are refused. Jog changes runtime axes
only: no op, history step, macro line or IKTarget/IKPath field is written, and
reloading returns to the document pose. The command is `sim`, `macro:false`.
The Jog body stays behind the on-demand `robot-quick-program` feature.

#### Reachability

**Reachability** shows the active path's last geometric check: **unknown** (grey),
**ok** (green), **warn** (yellow) or **error** (red). The label also names the state
and problem reason. Click unknown to run `ik.path.check`; the entry stays visible
as **Checking...** while the check runs. Repeated requests for that path share one
check. Without a solver, or with no targets, the state remains unknown. An ok
entry can be clicked to check again.

A joint-reserve or singularity diagnostic already reported by the check gives
warn; an unreachable target gives error. Existing `collision.checked` hits (also
partial checks) give **error** (red) with reason **collision**; existing
unreachable reasons remain. A reported hit never gives ok: the narrowphase is
exact, so a hit is a real collision. Collision sampling is approximate and can
miss a brief collision between two samples. It does not reproduce PTP ramps or
LIN fallback. Green describes
geometric reachability, not a collision-free or executable robot program.
Runtime LIN fallback, speed, timestep, missing replay angles and live-solver
budget do not determine this colour; inspect the full check result for them.

Click warn or error to select its cached problem waypoint through
`ik.path.selectFirstProblem`; no second check is run. A collision selects the
destination waypoint of its first reported segment. Moving a point or placement,
editing path membership, rig or limits, or changing scene structure invalidates
the cached result. Invalidated entries appear as unknown until checked again;
geometry edits conservatively invalidate checked paths across the scene.
Each live path occurrence has its own entry, including nested placed copies.
Changing models clears the cache and cancels pending checks.

Reachability is a read action in HMI, the planner, read-only documents and the
asset editor. Without an active path it is disabled with
`Select a path of this robot first`. Checks and problem selection create no
document operation, Undo step or macro. The cache loads with the RobotIK feature;
hovering only reads it and never starts a solver or collision calculation.

#### Export program

Click **Export robot program…** below the inspector's waypoint list, or
**Export program** in the path or robot hover menu, to open the export window.
The path action targets that path occurrence; the robot action uses its active path.
Press the action again to close the same window. The vendor choices come
from the registered vendor catalogue: **ABB RAPID** and **SEW MOVI-C (.srlprg)**
in the public core, plus **Universal Robots (URScript)**, **KUKA KRL**,
**Wandelbots NOVA (Python)** and **Fanuc TP/LS** when the commercial feature is enabled;
changing vendor regenerates the preview through `ik.program.export` with
`download:false`. Each generated file has a read-only text preview and **Copy**
button. Exporter warnings and the template disclaimer appear beside the output.
**Refresh preview** requests the current path again; **Export** downloads the files
through the same command with `download:true`. The inspector contains only the
window action; export choices are local window state, never component fields.

Export runs locally in the browser; no cloud service is used. The source is always
the selected IKPath (`source:"path"`, the command default); there is no Source picker.
**I/O numbers from** defaults to **Automatic** and appears only if the path uses
signals and more than one robot interface is configured. Linked-path signals count
when **Include linked paths** is enabled; unrelated PLC interfaces do not count.
Automatic selects the sole robot interface. A program with signals and multiple
robot interfaces requires an explicit choice; otherwise the command refuses with
their ids and points to **I/O numbers from** (the `interface` command argument).
A program without signals needs no I/O map and exports without an interface choice.
Internal signal addresses are resolved to
CONNECT names and then protocol addresses: UR `do0`/`di0` are zero-based, KUKA
`out1`/`in1` are one-based, FANUC uses `doN`/`diN`. Output numbers never come from
model fields. Missing, incomplete or unreachable mappings produce placeholders
and warnings, including the affected signal address.

**Axis-based joint moves** defaults on; disable it for Cartesian PTP output.
**Include linked paths** defaults off. All common and vendor options live in this
window; changing an option regenerates the preview.
Numeric inputs use the shared NumberEditor and keep incomplete drafts until commit.

| Vendor | Options and frames | Files and limits |
|---|---|---|
| ABB RAPID | Snap linear speed to predefined speeds (on); `tooldata` / `wobjdata`, with tool0 / wobj0 fallback | `.mod` |
| SEW MOVI-C | Kinematic number 1, Motion set 1, first REALVAR slot 10, Coordinate system Base; frame targets converted to base | `.srlprg`; verify the observed text format in MOVISUITE |
| Universal Robots | Frame mode Feature uses `pose_trans`; Baked converts to base, with equivalent targets. Joint speed at 100% 180 deg/s (1..360), joint acceleration 1.4 rad/s², fallback linear speed 0.5 m/s, linear acceleration 1.2 m/s², blend distance fraction 0.5 (0..0.5). Instruction dynamics take precedence. Checked tool pose supplies `set_tcp` | `.script`; checked controller-frame adapter and tool pose required for Cartesian moves |
| KUKA KRL | Tool ID 1, Base ID 1, initial HOME move on. Program frame with ControllerNumber selects BASE_DATA[n]; without it emits an inline `$BASE` frame. Base ID is the fallback without a program frame | `.src` and `.dat`; ported from Unity, parity verified against Unity 6.3.6 (plan-2408 Schritt U) for the reference program text with named, deliberate differences accounted for; no controller acceptance or run check |
| Wandelbots NOVA | Targets converted to base; adapt controller, manufacturer, TCP and IO keys in the Python template | `.py`; waits are comments only; ported from Unity, parity not verified (Unity `digital_out[0]` defect, LOP #636) |
| FANUC LS | User frame number 0 and tool number 1. Numbered program frames select UFRAME_NUM; unnumbered frames convert to base with UFRAME_NUM=0 and a frame comment, without PR writes | `.ls`; CNT approximates blend distance in mm, J2/J3 coupling is uncorrected; ported from Unity, parity verified against Unity 6.3.6 (plan-2408 Schritt U) for the reference program text with named, deliberate differences accounted for; no controller acceptance or run check |

Only six rotary axes are supported: SCARA, five/seven axes and external rails
are refused. Work-object frames use the shared rigid-transform conversion for
position and orientation. Stops, dwells, input waits and outputs at a target
prevent blending across that target; exporters report adjustments as warnings.
All warnings remain visible, for example a yellow warning alert:
`CONNECT IO configuration is absent; unresolved signals use placeholders.`
KUKA, NOVA and FANUC reference files are regressions, not evidence of controller
execution or verified Unity parity. Programs are templates requiring review.

Export remains visible in read-only documents and the asset editor. Without an
active path the hover-menu entry is hidden; select a path or one of its points
in the hierarchy. The command refuses with `Select a path of this robot first`
when no active path is available. Export refusal reasons are displayed verbatim
from the command, including the existing refusal for robots on a rail. The window adds
no solver, reachability or licence rules of its own. The output remains a
copy-paste template to verify for the controller, rather than a ready-to-run program.

The registered panel is `robot-program-export`. It uses the existing panel
convention: `ui.panel.open {panelId:'robot-program-export', target:'<IKPath occurrence address>'}`.
The explicit path determines its bound robot; later selection changes cannot
redirect the preview. The overlay host arrives with the RobotIK feature; its
window body and vendor catalogue load only on opening. Model/document change,
target removal or feature deactivation closes the window. Preview and clipboard
copy write no document ops, history steps or macros. CONNECT already classifies
`ik.program.export` as `read`; the general `ui.panel.open` command keeps its
existing `edit` classification (UI state, scope `none`). No new command is added.

Known limits: the RobotTools port is module-global; simultaneous robot-tool use
in two viewers or embeds is not isolated. Path markers participate in picking in
all modes, so clicking a marker can affect selection as well as hovering it.

#### Robots in the asset editor (plan-2520)

- **One refusal rule per command kind.** `robotCommandRefusal(kind, viewer, robot?)`
  in `core/hmi/robot-command-gates.ts` is the only place that decides for the asset
  editor; hover menu, commands and MCP all call it. `kind` is `motion`, `tcp-motion`,
  `path-run`, `teach`, `author` or `remove`. Outside the asset editor it returns
  `null`; the command's own checks (Play, ownership, limits) still apply.
  The editor test run is recognised by `lockOwner.kind === 'test-run'` **and**
  `runtime.isEditorTestActive` (`isEditorTestRun`), without importing Private code.
- **In the test run:** `motion`, `tcp-motion` and `path-run` are allowed (the scene is
  a disposable copy); `teach`, `author` and `remove` answer `Stop the test run to teach`.
- **Outside the test run:** `motion` is allowed only when a preview provider is
  installed and available for the robot, else `Start the test run to move the robot`;
  `tcp-motion` answers `Start the test run to move the robot`; `path-run` answers
  `Start the test run to run the path`; `teach`, `author` and `remove` are allowed.
- **Editor preview.** Jog, Home and goTo outside the test run go through the
  `RobotPreviewPort` (`core/engine/rv-robot-preview-port.ts`), installed by the asset
  editor (`editor-robot-preview.ts`, Private repo); the public commands never import
  Private code. The provider sets joints directly (goTo and Home are an instant
  jump), writes no op, history step or macro line, never writes `Drive.StartPosition`,
  and restores the pre-preview pose on stop, Escape, document switch and every
  `asset-editor-pre-export` source (save, save as, GLB download, share, test-run
  start, projection save and return).
- **Home on save.** The saved asset always holds the robot in its home pose; Teach
  takes the target from the preview pose and stores only the target.
- **Teach in the document.** `robot-document-writer.ts` writes Teach, `ik.path.create`,
  `ik.target.add` and `ik.target.remove` to the active document: the asset in the
  editor, the project otherwise. One transaction, one Undo step, one macro line,
  rollback on failure. A placed robot whose active path lives in the asset continues
  in a new project program beside the reference.
- **Create via and Make MU.** `RobotIK`, `IKPath` and `IKTarget` are not
  `authorable`; **Add Component** offers them as *Rig robot*, *Create IK path* and
  *Add IK waypoint*, which run `ik.robot.rig`, `ik.path.create` and `ik.target.add`
  (`core/hmi/rv-component-create-via.ts`). `editor.addComponent {type:'MU'}` refuses a
  node under a Source template and a node below a non-uniformly scaled parent
  (`core/engine/rv-mu-authoring-rules.ts`); panel, inspector and MCP show the same text.

User documentation: *Robots in the Editor* in the web docs.

### Robot on a linear rail (external axis, plan-2397)

A six-axis robot can stand on a linear rail (a 7th axis). The component
`ExternalAxis` sits on the node of the **rail Drive** (a linear Drive with limits)
and points with `Robot` at the `RobotIK` that the rail carries (the robot node
must hang below the rail drive node). `Role` is `RobotBase`; direction, limits and
dynamics come from that same Drive. The feature `external-axis` loads on demand
(`component:ExternalAxis`); the engine reads it through the small interface in
`rv-external-axis-link.ts` and never imports the feature. A robot **without** an
`ExternalAxis` behaves bit for bit as before.

- **Frame.** The fixed frame **F0** is the RobotIK node at rail value 0 (drive
  position 0). Poses of the external-axis solve are in F0; the base at rail value
  `e` is `F0 * Trans(direction * e)`. F0 and the rail direction are computed
  analytically from the static ancestors of the rail drive (never from the moving
  robot's world matrix), also under a scaled parent chain.
- **Targets.** `IKTarget.ExternalAxisMode` (`Fixed` / `Auto`) and
  `IKTarget.ExternalAxisPos` (mm) hold the rail value; `AxisPos` stays six joint
  values. The inspector shows the two fields only for a robot with an ExternalAxis;
  switching Fixed to Auto does not solve immediately (use target solve or the gizmo).
  Existing targets default to 0 mm, so review them when adding a rail.
  The rail value is **played back without a solver** (Community). Solving
  (`Fixed`/`Auto`) needs the commercial solver; without it the stored values play back.
- **Auto for cobots without a closed-form solution (development).** Available in the
  development stage (release gate `ik.externalAxis.genericAuto`). For cobots outside the UR geometry, such as
  FANUC CRX, Auto solves the rail and all six joints together and returns the
  **nearest reachable rail value, not the cheapest one**. Choose **Fixed** for a
  specific rail value. A chain without OPW parameters and without a tool TCP is
  still refused as before. Recorded target add/set/solve macros store the solved
  joints as well as the rail value for these generic Auto targets. PTP macro
  replay checks limits and FK and reuses those values without solving, even when
  the development feature is disabled. LIN playback continues to solve each
  step at its fixed rail value.
  Generic Auto search uses a deterministic shared limit of 480 iterations;
  exhausted searches return `SearchExhausted`.
  Malformed frozen rail data is refused with `invalid-rail-frozen`; well-formed
  frozen angles that fail limits or FK use `frozen-angles-mismatch`. Missing or
  null `railFrozen` keeps the old-line behavior.
- **Auto weights.** `RobotIK.ExternalAxisTravelWeight` (1/m) penalizes travel from
  the previous rail value; `ExternalAxisJointReserveWeight` (unitless) penalizes
  joints near their limits; `ExternalAxisOffsetWeight` (1/m) penalizes deviation
  from `ExternalAxisPreferredOffset` (mm), the preferred base offset along the rail
  relative to the target (0 = level with the target). The inspector normally shows
  them only with an external axis; invalid stored weights remain visible for repair.
  The PLC copies the values at deploy; edits take effect on the next PLC deploy.
- **Commands.** `ik.robot.setExternalAxis` takes `robot` and `drive` paths or
  addresses, adds/updates the assignment and defaults to `mount: false` (robot
  already below the drive). `mount: true` reparents the robot while preserving its
  world pose, only for owned, unbaked content in the asset editor; mount and assignment
  form one undo step. Placed content cannot be edited by this command.
  `ik.robot.clearExternalAxis` accepts `drive` or `robot` and removes the assignment
  without reparenting. Both commands record in macros; plain `editor.reparent`
  never creates an ExternalAxis implicitly.
- **IKPath PTP.** One profile runs the six joints and the rail on one path
  parameter (all arrive in the same step; every channel respects its own drive
  limits; the path owns the rail drive). Jerk limiting uses the smooth-motion port
  when a provider is loaded, otherwise the trapezoid runs and one hint per path appears
  in the Problems panel (`ik-path-external-axis-hint`).
- **IKPath LIN.** The tool tip runs the straight line in F0 while the rail runs from the
  previous to this target's value on the same parameter (a pure rail move at the same
  pose is allowed). The profile obeys the tool path limits and the rail limits.
- **PLCopen.** A Robot MotionGroup uses rotary J1..J6 plus `E1` in mm, below the
  rail Drive. PTP and LIN accept seven-value positions with Fixed or MCS Auto;
  position readers return the pose/joints plus E1. Rail dynamics come from the Drive.
- **Not yet.** The robot program export refuses such a path (`EXTERNAL_AXIS_PROGRAM_UNSUPPORTED`);
  a DES snapshot taken while such a segment moves is refused
  (`EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED`). PLC groups with E1 blend their corners
  (the rail as the seventh channel of the corner, continuous in position and speed) and
  refuse DES snapshots with `plc-motion-external-axis`. IKPath blending on a rail robot is
  not available yet (`ik-path-blend-unsupported`).

### Path and target drawing (plan-2585, gate `path.visual`)

One drawing block draws the points of every path: IKPath (eager `ik-path-visualizer-plugin.ts`),
MechanismPath waypoints (Private, eager `rv-mechanism-trajectory-visualizer.ts`) and the PLC
MotionTarget overlay (Private, on demand).

```
IKPath visualizer (eager) ──┐                                   rv-path-colors.ts   one colour/state table,
MechanismPath (eager) ──────┼── PathVisualSource ──► PathVisual  render-free, the only static import of
MotionTarget overlay ───────┘   (data only)          (on demand) the eager consumers
                                                     slot robotTools.pathVisual
```

- `rv-path-colors.ts` - `PATH_INTERP_RGB`, `PATH_REACH_COLOR`, ring/error/done constants. No logic, no types
  (the path types live in the type-only `rv-robot-tools-types.ts`).
- `rv-path-visual.ts` - `PathVisual`: fat-line polyline (segment colour = interpolation INTO its end point),
  one `PoseTriad` batch for the points, a faded batch for `done`, a ring batch (`next`/`selected` solid,
  `pending` dashed; `inlineRings` puts them into the triad batch - the Motion look), dots and labels of the
  owner placed on the drawn pose. Numbers are centred inside Instrument Blue (`#4fc3f7`) bubbles,
  with white text and a 1.25 CSS pixel dark navy (`#081824`) contour (18.00:1 against white,
  8.99:1 against the blue bubble). `PATH_POINT_BUBBLE_PX` sets the visible diameter to 19 CSS pixels;
  `PATH_POINT_BUBBLE_LABEL_PX` caps glyphs at 10 pixels, fitting longer numbers inside the bubble
  while retaining the contour thickness. Selected/next bubbles are amber, hovered bubbles light blue;
  error labels retain `PATH_ERROR_LABEL_COLOR`. Only the existing marker handles pick:
  `PATH_POINT_PICK_MIN_PX` requires a hit diameter of at least 24 pixels and
  `PATH_POINT_PICK_RADIUS_PX` preserves their independent 44 pixel radius.
  `sync()` dirty-checks 16 floats per point plus state/interpolation and
  allocates nothing; a state change only rewrites the ring batch. `frame()` is the screen-constant rewrite.
  Everything is `_highlightOverlay`, on `HIGHLIGHT_OVERLAY_LAYER`, raycast-free (bake-picking 13/15/18).
- Rule V `pathVisible(input)`: own paths follow the category; placed content only while robot, path or a
  point is selected (LOP #661); an inactive sample never; DrawPath = line, DrawTargets = points and labels;
  the ring of a running path stays. `PathVisual.setVisibility` is the only `.visible` writer of its objects
  (`RobotPointMarkers.syncPaths` only keeps the gate-off polylines).
- Loading: the robot tools feature, the PLC feature and the mechanism planner install
  `robotTools.pathVisual` (idempotent). Eager code never imports the block; without the slot (or without
  the gate) the IK and mechanism visualizers draw as before.
- IK adapter `rv-robot-point-triads.ts` (`RobotPointTriadsPort.add(..., path)`): `CurrentTarget` of a running
  path = `next`; a selected point of an idle path = `selected`. A running coupled path (WorkObject) is drawn
  at `CoupledPathPort.displayFrame(path) · P` (B9, read-only, nothing stored); marker picks project the drawn
  pose (`drawnRobotPoints` entry `at`, F10); reach is checked at the drawn pose and at
  `CoupledPathPort.displayRail` (`ExternalAxisHooks.reach(robot, target, display, railMm)`).
- `IKPath.Role` (`Program` | `Sample`, web-only): `rv-robot-own-program.ts` derives the sample state
  (`robotHasOwnProgram`: own IKPath with Role Program and >= 1 point, or a registered provider - the PLC
  feature registers MotionGroups); cached, invalidated by structure/field/placement events and provider
  changes. `autoStartAllowed(path)` (`rv-ik-path.ts`) is the one release of self starts for the plain and
  the coupled run; the start cause (`autoStarted`) survives loop restarts and the rail wait; a self-started
  sample that becomes inactive is cancelled (`watchSampleDisplacement`). Session switch:
  `ik.path.setSampleActive` (class `sim`, no undo, no macro) + IKPath component action. `Role` is refused in
  placed content by the field candidate check `rv-ikpath-role-rule.ts` and read-only in the Inspector.
- Ghost (P3): `rv-pose-ghost.ts` - `RVPoseGhost.showPoses(GhostPoseSource)` clones the bodies a source names
  and poses them from `pose(i, out)`; `RVRobotGhost` extends it (FK, tool, rail). `rv-path-point-ghost-session.ts`
  - `PathPointGhostSession`, one per scene on the slot `robotTools.pointGhost` (installed by robot tools and the
  mechanism planner): point kinds register a `PointGhostAdapter` (`owns`, `isBusy`, `solve`, `commit`,
  `moveFree`); a selected busy point shows the ghost, `frame()` hands the point back when the run ends.
  Registered today: the Delta adapter (Private `rv-mechanism-point-ghost.ts`, solving on a scratch copy of
  the mechanism, `MechanismGhostSource`; commit = `mechanism.targetSetPose`, class `edit`, address only).
  The IK busy ghost still runs through `RobotBusyPointHost`; the gizmo drag on the Delta ghost is not wired.

### IKPath blending (LIN-LIN chains)

Plan-2389 rounds consecutive LIN-LIN corners into a chain. On each interior `IKTarget`,
set `EnableBlending = true` and `BlendRadius > 0` (mm); its own and the next target's
`InterpolationToTarget` must be `Linear`, with no `WaitForSeconds` / `WaitForSignal` on the corner target.
The optional Commercial/Private `path-blend` provider activates with an `IKPath` and builds the chain.
Community has no provider: the path halts at every target; the IKTarget Inspector shows
"Blending is not available in this build" and Problems reports one info `ik-path-blend-unsupported`.

- **Geometry.** Tangent points lie at `d = R / tan(alpha/2)` from the corner on each leg,
  where `alpha` is the angle between the legs at the corner and `R = BlendRadius`.
  If `d > 0.5 * shorter leg`, cap it to `0.45 * shorter leg`. The path leaves the line
  at the tangent point and returns on the next leg with continuous velocity and no jump;
  Unity's `IKPath.cs` instead jumps by `|R - d|` at the zone. LIN-PTP / PTP-PTP corners await plan-2502.
- **Actions.** Target-reached events, `SetSignal` and grip fire on first TCP entry within
  `BlendRadius`; a swept test prevents fast steps skipping the zone. Targets reached while
  braking count once, in order. If a command completes without entry, actions run at completion
  with warning `ik-blend-action-zone-missed`. The pre-check refuses curves that never enter the zone.
- **Halts.** Problems codes are `ik-path-blend-<reason>`, info except `rejected` (warning):

  | Reason | Why the corner halts |
  |---|---|
  | `collinear` / `reversal` | Corner angle 180 deg / 0 deg |
  | `action-zone-not-entered` | The curve would never enter the action zone |
  | `dynamic-axes` | Dynamic/external axes |
  | `drive-live-or-forced` | A drive is live controlled or has a bound signal slot |
  | `override` / `invalid-limits` | Path speed override is not 1 at chain start (the global simulation speed is more fixed steps, plan-2676, and never blocks blending) / LIN speed or acceleration is not finite and positive |
  | `unsupported` / `rejected` | Unsupported corner type/robot / kernel fused a corner to a halt |

- **Override during a chain.** The kernel brakes within limits without a jump, then the current target is driven unblended from the TCP's stopped position with the new override. The rest of that run stays unblended, even after returning to 1; info `ik-blend-chain-halted-override` appears once per run.
- **Live control.** A path drive going live aborts immediately: the live value wins at once (warning `ik-blend-chain-aborted-live`), then the path continues unblended. This is separate from the controlled override halt.
- **Ownership and DES.** Another planner's axis ownership pause cancels the chain; on resume the leg restarts from the previous target (LOP #521) until fixed. A live abort or an override halt resumes from the current TCP. DES snapshots refuse a running chain (`ik-blend-chain-active`); paths without a running chain snapshot as before.
- **Execution.** A private headless kernel executes the IKPath's own drives with the same robot lock/planner exemption as PLC motion; its signals never join the model bus.
- **Open points.** A slot bound/forced mid-chain is not detected. LogicStep/ST drive commands are covered by axis ownership and the robot lock. Blending claims are per robot: a second live-solve claimer for the same robot is released and re-claimed.

### Mechanisms (rigid-body kinematics)

`KinematicMechanism` + `KinematicJoint` (+ `KinematicTarget` for inverse mode)
solve a **joint graph**: closed loops and links no parent chain can reach.

Do not confuse this with the `Kinematic` component or the "Kinematics" panel.
Those are the older **axis-group** system — one drive moves one group, and the
hierarchy carries the motion. A mechanism is for parts that constrain *each
other*: four-bar linkages, scissor lifts, Delta platforms. Everything belonging
to it is spelled *Mechanism* (files under `mechanism/`, ops
`web_editor_mechanism_*`, the quick-edit section "Mechanism (Rigid-Body)").

The solver is **not** TypeScript. The same Rust crate Unity uses natively
(`realvirtualReleaseDLLs/rv-kinematic-solver`) is compiled to `wasm32` and
shipped in the private bundle; the TS side ports only the *layout* half —
spanning-tree discovery, free bodies, loop residuals — and serializes it into
the ABI-v2 state blob the core deserializes. That split is the whole point:
there is exactly one implementation of the mathematics, so Unity and the web
cannot drift. There is deliberately **no fallback solver**; a missing,
unreachable, corrupt or version-mismatched artifact disables mechanisms with a
message rather than half-running.

Per tick the manager runs Prepare → Solve → WriteBack on `TickStage.SIM`, i.e.
after the drives — the web equivalent of Unity's `IPostFixedUpdate`, so a
mechanism always sees the current drive positions and downstream sensors always
see the solved pose. Driven joints (`DrivenBy`) are boundary conditions; every
other generalized coordinate is solved by a bounded damped Newton-Raphson
iteration. `KinematicTarget` runs on `TickStage.PRE` instead, writing drive
values that the drive phase then applies normally.

`mechanism.addJoint` accepts optional `drivePath` to assign `DrivenBy` during
joint creation; `mechanism.assignDrive` changes or clears that binding later.

#### Cartesian paths: `MechanismPath` + `MechanismTarget` (plan-729)

A mechanism that can be solved inversely (a Delta above all) drives defined
Cartesian paths with two more components. A **`MechanismTarget`** is a
waypoint: its node's world position IS the target, so it is authored by moving
the node. A **`MechanismPath`** names the mechanism, the `TargetLink` whose
origin follows the path (a Delta: the platform) and the ordered waypoint list.
Per waypoint the motion is **Linear** — a straight line with a trapezoid (or,
on a short segment, triangle) profile from `computeRampedSpeed()` and one
warm-started inverse solve per tick — or **PointToPoint** — the waypoint is
solved once at segment start, then every driving Drive moves with its own
physics, speeds scaled so the axes arrive together (an approximation: the
jerk-limited smooth core shifts arrival by a few ticks).

Paths tick in the same manager, on `TickStage.PRE` order 20 — before the
`KinematicTarget`s (40), the drives, and the forward solve on `TickStage.SIM`.
A running path **claims its Drives** through the axis ownership
(`rv-axis-ownership.ts`); a `KinematicTarget` on the same mechanism suspends its
solve while its Drives are owned by someone else, and a path does not start
while another owner (DES, the IK-target editor) holds them — it starts on the
first tick after the release. An unreachable waypoint, a solve that fails for
three ticks in a row, or a joint jump above `RVMechanismPath.maxJointJumpPerTick`
(a solution-branch flip) **stops the path hard**: `Reachable=false`,
`SignalEnded` stays low, `LastError` says why. It is never clamped silently onto
the nearest reachable pose.

Starting: `SignalStart` (rising edge; a replayed level only re-synchronises the
edge baseline), `LoopPath`, `StartNextPath`, or `LogicStep_MechanismPath` —
which the public logic engine builds through the plugin step registry
(`rv-logic-step-registry.ts`), because the step type is private. Authoring: the
quick-edit section's *Paths & Targets* rows and the `web_editor_mechanism_*`
path tools (`add_target`, `path_create`, `path_add_waypoint`,
`path_remove_waypoint`, `path_move_waypoint`, `path_inspect`).

#### A placed Delta in the Planner: New path, Jog, mounting height (plan-2570, plan-2592)

A Delta **placed** from the library (not one in the main model) gets project-owned
paths in the Planner, behind the development gate `mechanism.plannerPaths` and the
Private `mechanism-planner` feature. Paths and targets are project nodes beside
the placement (node-identity 9); the library file is never edited. The user page is
`Documentation/web/src/content/docs/robotics/delta-mechanism-paths.md`, the agent
guide `web_help("robot")`.

- **One New path** per placed mechanism (`rv-mechanism-hover-provider.ts`). The
  followed link is derived, never stored (node-identity 14): the nearest link of
  this mechanism above the part's single `Snap-..-robotflange` socket (RL3
  Platform, RL5 Tilt). One socket -> `mechanism.pathCreate` for that link; none or
  several -> the view-only `mechanism.pathLinkPicker` pins a picker with one
  explicit entry per link (`rv-mechanism-planner-link-picker.ts`).
- **Jog** = `mechanism.plannerJog` (runtime, scope `none`, `macro:false`, class
  `sim`; `rv-mechanism-planner-jog.ts`). A `TransformGizmo` on an unattached runtime
  target (bake-picking 13, host `jog-gizmo-host.ts`) queues handle positions; the
  Jog's command session solves position-only in the kinematic manager's late PRE
  tick, after the binding relay, and writes only a converged solve inside the axis
  limits. A refused solve reports `mechanism-jog-unreachable`, snaps the handle
  back and restores the solver's inverse warm start. The Jog claims its axes; the
  planner authority runs before the start and before every write: a
  live/forced/remote takeover ends it (`mechanism-jog-taken-over`, no restart), as
  do Reset, a document switch, removal of the mechanism and the asset editor.
  Pause holds it. While it runs, `pathRun`/`moveToTarget` on its axes are refused
  (`mechanism-axes-owned`) and a chained path start onto them ends that run.
  Link context (K6): an active path's `TargetLink`, else the
  derived flange link, else the picker; an active path with an unresolved or
  foreign `TargetLink` is refused (`mechanism-jog-path-link-invalid`), never jogged
  on the flange link. The pinned Jog menu (`rv-mechanism-planner-jog-menu.ts`)
  holds Linear step, Teach point (same path/link context) and End jog.
- **Mounting height and points follow** are layout-planner behaviour:
  `WebPivot.MountHeight` and the carried programs are described in
  `doc-layout-planner.md` (*Mounting height*, *Programs follow their placement*).

#### Drive sizing from a sampled trajectory: `MechanismTrajectory` (plan-501)

A **`MechanismTrajectory`** is one drive-sizing case as asset parameters: a
sampled Cartesian path (`Samples`, flat `[x, y, z, …]` millimetres, uniform
raster `SampleIntervalMs`, `Frame` `z-up` or `y-up`), the `TargetLink` and the
point on it the samples describe (`TcpOffsetMm`, link-local), and a payload
(`PayloadMassKg` at `PayloadOffsetMm`, a point mass merged into the target
link's mass record with the parallel-axis theorem). The sample frame is the
`KinematicMechanism` node's world pose (position + rotation, never its scale).
A CSV (`time;X;Y;Z`, `;` / `,` / Tab, decimal point or comma, s or ms; velocity
and acceleration columns are ignored) fills it from the panel or
`web_execute("mechanism.trajectoryImport", {path, relPath, mechanismPath, targetLinkPath})`. One validator
(`validateTrajectoryConfig`) judges EVERY input path — import, GLB load,
`setField`, run, playback: 2…20000 finite triples, positive raster, output
raster a whole multiple of it.

**Run sizing** pushes every sample through inverse solve → forward solve →
anchor check (≤ 0.5 mm, otherwise one retry from the previous sample's state,
then the run is invalid) → inverse dynamics, on a SECOND solver instance created
from the mechanism's blob with the payload merged into block 7 — the live
mechanism, the 10 Hz force recorder and the viewer are never touched. It runs in
the trajectory's own raster (not the 60 Hz tick), after 8 rest samples that fill
the kernel's derivative history, time-sliced so no main-thread block exceeds
25 ms. Joint values are converted to rad / m BEFORE the central differences;
torque is the kernel's `driveForce` (N·m at the joint = gearbox output). A sample
counts only when every stage reports OK; the preroll tolerates only "history
short". One run per mechanism at a time; a model switch aborts it. The result
carries a `configRevision`, and **Export axes** (panel) /
`web_query("mechanism.trajectoryExport", {path})` (MCP) refuse a run that is stale,
incomplete, aborted or failed. The export is one SERVOsoft text per driven axis
(`<Name>_<Joint>.txt`: Tab, CRLF, decimal comma, C `%.20e` with round-half-even,
columns Time / Velocity / Acceleration / Payload / Thrust / Torque, Payload and
Thrust zero). A `MechanismPath` with `Trajectory` set plays the samples back on
the simulation clock instead of its waypoint list.

**Seeing the path (plan-511).** Select a mechanism — its node, a link, one of its
trajectories, paths or waypoints — and the viewer draws what it is asked to drive,
in every mode including HMI: each valid `MechanismTrajectory` as a 3 px line in
its sample frame, coloured by path speed (light blue slow → green → orange → red
fast, the ramp of the force arrows; the scale is 0 … the fastest sample of that
trajectory), with a green start and a red end marker; and each `MechanismPath`
WITHOUT a trajectory as its waypoint polyline (segment colour = the interpolation
into its end target: Linear light blue, PointToPoint magenta) with a numbered
marker per target. While a path plays a trajectory a white point runs along it —
exactly the setpoint handed to the inverse solve, TCP offset included — and the
line stays in the frame frozen at the start even if the mechanism moves; after
the end it follows the mechanism's live pose again. **`ShowPath`** (Quick Edit
checkbox *Show path* on the trajectory and the path row, or any field tool)
draws a component permanently without selection; it is per component — a path
with `ShowPath` shows the trajectory it plays, not its siblings. Invalid
trajectories draw nothing (their findings stay in the panel). The drawing is an
overlay (`MechanismTrajectoryVisualizerPlugin`, private, toggleable like every
plugin): no depth test, never a pick or raycast target, no effect on bake, export
or screenshots beyond the visible line.

`MechanismBody.InertiaOverrideLocalKgMm2` (`[Ixx, Iyy, Izz, Ixy, Ixz, Iyz]`
about the COM, link-local, kg·mm²) replaces the computed tensor after the mass
override scaled it. An unusable value is a hard `InertiaOverrideInvalid`
finding: the link is withheld from the force analysis and sizing runs refuse —
there is never a silent fallback onto the computed tensor.

Two data rules are worth knowing because they are easy to get wrong:

- **An ABSENT `BodyA` means "anchored to world"**, not "missing". Unity's
  serializer omits null fields entirely, so the absence *is* the authored world
  anchor. A `BodyA` that is present but unresolvable is an error instead.
- **Anchors are millimetres in the respective body's local frame** and should
  coincide in world space; a gap beyond 0.01 mm raises the auto-fixable
  `AnchorsApart` finding.

Authoring in the Quick Edit produces no bespoke ops: every change is a composite
of the generic `addComponent`/`setField`/`unsetField` primitives inside one
transaction, so undo/redo, atomic rollback and GLB persistence come for free.
Validation and jog are transient and create no undo entries — the jog reports the
solver's real convergence and residual, never a decorative check mark.

#### Authoring in 3D: snap picks, the axis gizmo, and beacons

Typing anchor coordinates is possible but is not how a joint gets authored. Each
joint row has **Anchor A**, **Anchor B** and **Axis**:

- **Anchor A / B** arm a *snap pick*. Hovering the model offers explicit
  candidates — the nearest **vertex**, the nearest **edge midpoint**, the
  **centre of the coplanar face**, and the **centre of any circular boundary
  loop** of that face. The candidate a click would take is drawn as a marker
  (a circle candidate also draws its circle) and named in the panel, so the
  anchor is verified *before* it is committed, not after. A pure cursor
  heuristic was rejected deliberately: a revolute joint is only right when its
  anchor is on the bore axis, which is almost never where the ray happened to
  land. Clicking also assigns that side's **body**, because "this part, at this
  point" is one act and belongs in one undo step.
- **A bore is snapped through its rim, not its wall.** Hover the flat face the
  hole passes through and you get the hole's centre and axis; hovering the
  cylindrical wall itself yields nothing, because the wall is coplanar with
  nothing. This is a known and deliberate limit — no cylinder fit exists.
- **Axis** picks the joint axis from a snap normal (a bore's axis, typically)
  and turns on a **custom axis gizmo** for fine adjustment. It is deliberately
  not a 6-DOF transform gizmo: a joint axis is a direction, and five and a half
  of a 6-DOF gizmo's handles are meaningless here while one of them would move
  geometry instead of editing a field. Dragging only previews; release commits,
  and the direction snaps to a principal axis when it comes within 5°.
- **Findings get beacons.** Joints carrying a finding are marked in the 3D view
  in the finding's colour, errors blinking — a findings list answers *what* is
  wrong, a beacon answers *which of these forty joints*. They register under the
  `status` overlay category and are excluded from raycasting, so a beacon can
  never steal a click from the geometry being authored.
- **Opening the section draws every joint at once** (`mechanism-joint-overview-gizmo.ts`,
  plan-405). Each joint gets an anchor marker at its origin and a dimmed accent
  axis through it, screen-constant under perspective *and* orthographic cameras
  (via `rv-screen-space-scale.ts`, not a fourth copy of the distance formula).
  This is the map, not the instrument: hovering names the joint in a
  world-anchored tooltip (priority 10, so the generic node-hover pipeline at 5
  cannot displace it), clicking selects it and scrolls its row into view, and
  nothing here edits anything. There is no toggle — the section being open *is*
  the trigger, and closing it disposes the overlay.

  Three details are load-bearing. The joint whose per-row axis gizmo is on is
  **hidden** from the overview, so two identically coloured glyphs never stack
  and the drag handle's click cannot be stolen (the section lifts that state out
  of `JointRow` through `onGizmoToggle`); the overview additionally goes passive
  while any pick is armed. The targets **reference** the bridge's world arrays
  instead of copying them into `Vector3`s, because the refresh runs on every jog
  slider tick, not only on the 500 ms poll. And `markRenderDirty()` is
  change-gated, so an unchanged poll over an open section does not force a
  render twice a second on a parked camera.

  This is also what made `Section` (`panel-primitives.tsx`) accept an optional
  controlled `open`/`onOpenChange` pair; every other call site stays
  uncontrolled and unchanged.

The 3D interaction reuses the existing pipelines rather than paralleling them
(see [public picking and cleanup contract](doc-extending-webviewer.md#picking-and-cleanup)): the gated hit comes from
`RaycastManager.raycastForRVNodeDetailed()`, exactly like the `pivot-pick`
eyedropper, and only the geometric refinement — *which triangle* — is a local
raycast against the already-resolved node. Every commit path ends in the same
generic composites the typed fields produce.

The maths is where this can be silently wrong, so it is pure and unit-tested
(`tests/mechanism-interaction.test.ts`): the snap candidates in
`mechanism-snap.ts`, and the frame/unit conversion in `mechanism-frames.ts`.
The latter is the WRITE-side mirror of the read path's single conversion site,
including the rule that trips people up — an anchor is a *position* and takes
the `(-x,y,z)` mirror, while a rotation axis takes `(x,-y,-z)`, because a mirror
is not a rotation. Getting that wrong runs the mechanism backwards, which is
precisely the defect the read path already had once.

#### Force analysis and drive sizing (plan-412)

The same solver handle answers a second question: given the motion it just
produced, **what does it take to produce it?** An actuator force or torque per
driven dof (drive sizing) and a reaction wrench per joint (bearing loads). The
kinematics is untouched — nothing on this path can move a link.

**Masses come first.** Each link needs a `MechanismBody`: a density preset plus
optional mass and centre-of-mass overrides. The mass is *computed* from the
geometry that link owns (Mirtich volume integrals over its subtree minus every
other link's subtree) and is deliberately not stored in the document, so the Body
row is the only place it is visible — and it says how it was obtained. A
bounding-box estimate is labelled as one, because a drive sized against a silent
guess is a purchase order. A link with no usable mass switches the analysis off
for the **whole** mechanism (`massKg = -1` sentinel on the wire) and raises a
finding; it never degrades to a plausible number. Pinning a mass by hand clears
that state — that is what the override is for, and it is the only way a
geometry-less transform rig can be analysed at all.

**The data path, end to end:**

```
rv-kinematic-mechanism.ts::executeTick(dt)
  └─ solver.solve()                     ← pose, as before
  └─ solver.solveDynamics(dt, gravity)  ← ONCE per fixed step, never per sub-step
       └─ wasm: RNEA + own SI constraint Jacobian + loop-closure λ
  → MechanismUiBridge.forcesSnapshot()  ← the CURRENT tick, no solve of its own
       ├─ MechanismForceRecorderPlugin  ← ring buffers @10 Hz → chart + figures
       └─ mechanism-force-gizmo.ts      ← 3D arrows @frame rate
```

**Why a recorder and not the panel poll.** The Mechanism section polls the bridge
every 500 ms for structure. Routing the *series* through that same poll would
lose four samples out of five, and a peak between two polls is a peak the user
never sees — in a feature whose whole purpose is the peak. So
`MechanismForceRecorderPlugin` (public, lazily installed on first use through
`ensureForceRecorder`, exactly like `SensorRecorderPlugin`) owns a `RingBuffer`
per series plus one shared
simulation-time buffer, sampled in `onFixedUpdatePost`. The bridge is asked only
for the values the last tick already computed; reading them never triggers a
solve, so the numbers cannot depend on who is looking.

**Bridge surface** (`rv-kinematic-registry.ts`, plain data only):
`setForceAnalysis(path, on)` arms it (off by default — a mechanism nobody
analyses must not pay for the RNEA), `forcesSnapshot(path)` returns this tick's
channels plus each joint's world wrench and anchor, `solveStatics(path)` answers
the holding question with q̇ = q̈ = 0 and no history, and `resetForces(path)`
drops the pose history. Only `dynamicsValid` (the crate's status `0`) makes the
numbers real; every other status is shown as a sentence, never as a plausible
figure.

**Sizing figures.** Peak is `max |τ|`. RMS is **time-weighted** —
`sqrt(Σ τᵢ²·Δtᵢ / Σ Δtᵢ)` — because a dropped frame or a mid-run validity gap
would otherwise let whichever samples happened to be dense outvote the rest, and
for a duty-cycle figure that is the difference between a motor that fits and one
that overheats. Holding torque comes **only** from the statics export: a dynamic
zero crossing of the velocity is not a machine standing still. Pause freezes both
the samples and the clock, so a break never becomes one enormous Δt.

**Reset semantics** (`§2.4.3`): rebuild and model switch reset by destroying the
handle; play start/stop go through `resetForces`; a detected teleport (the jump
detection sub-stepping a tick) resets inside `executeTick`, because two samples
across a jump do not describe one continuous motion.

**Arrows.** Length is capped at a fraction of the camera distance and magnitude
is carried by colour — a linearly scaled arrow puts the loaded joint off screen
and collapses every other one into its own cone. The overlay is panel-owned like
the axis gizmo, so leaving the editor mode unmounts the section and disposes
every scene object, material and listener with it.

Tests: `tests/test-mechanism-force-recorder.test.ts` (sampling, time-weighted
figures against a hand-computed uneven-Δt sequence, pause, namespaces),
`tests/test-mechanism-force-chart-options.test.ts`,
`tests/test-mechanism-force-gizmo.test.ts`,
`e2e/mechanism-force-analysis.spec.ts` (real wasm, real fixed update),
`e2e/mechanism-force-benchmark.spec.ts` (§9.8 budget).

#### The whole cycle is drivable by an agent (plan-706)

Everything above — reading a mechanism, anchoring it, weighing it, running it and
sizing its drives — is reachable through `web_editor_mechanism_*` and
`web_editor_test_start` / `_stop`, without a panel and without a screenshot loop.
Three things made that possible, and each was a defect or a gap rather than a
feature:

- **Writes now rebuild.** Every writing mechanism tool goes through one
  `_mechCommit` helper that runs the composite and then calls
  `MechanismUiBridge.rebuild()` — which the panel's commit path always did and
  the MCP tools never did, so an anchor an agent set took effect only when a
  human next touched the panel. The mechanism to rebuild is derived in three
  stages (ancestor walk over the `KinematicMechanism` extras → a `bridge.list()`
  reference search → rebuild everything); the ancestor walk is FIRST because a
  freshly added body appears in no `links[]` yet.
- **Snapping is mouse-independent.** `mechanism-snap-query.ts` holds the whole
  pipeline (gated hit → triangle refinement → candidates → ranking → world lift)
  behind a canvas coordinate. `mechanism-pick.ts` is now only the modal
  interaction and takes the `recommended` candidate from the same call, so a
  click and `web_query("mechanism.snapList", {x:0.5, y:0.5})` cannot answer differently at the
  same bore. The tool is `readOnly` and still requires editor mode: the gate is
  the PICK PATH, which is invalid wherever a `BatchTable` exists.
- **Recording follows the session, not the panel.** The
  `running` → `start()` coupling moved out of `MechanismForceChart.tsx` — a
  component that lives inside the expanded Mechanism row — into
  `MechanismForceRecorderPlugin.init`. A test session started from the toolbar
  with the panel closed, or by an agent, previously recorded nothing at all. The
  panel keeps its manual toggle and otherwise mirrors `recorder.recording`; users
  who expand the row mid-run now see the curve from the START of the session.

Only 16 of the 18 tools require the private bundle. `web_editor_test_start` and
`_stop` deliberately do not — the in-place test session has nothing to do with
the solver — and report `forceRecording: false` instead of an error in a public
build.

Tests: `tests/mechanism-mcp-inspect.test.ts` (read-through, the three-stage path
derivation, and that no tool writes without a bridge),
`tests/mechanism-snap-query.test.ts`, `tests/mechanism-authoring.test.ts`
(composite atomicity), `tests/mechanism-force-recorder-session.test.ts` (the
session coupling with NO React rendered),
`tests/mechanism-force-downsample.test.ts`.

#### Drive check (DriveSizing, plan-2348)

With `LiveForces` on, the force-carrying joints report their axial force and each `DriveTrain`
turns it into motor torque, speed and gearbox output torque. `DriveTrain` carries six
datasheet limits (`MaxMotorSpeed`, `RatedMotorSpeed`, `GearRatedTorque`, `GearPeakTorque`,
`GearMaxInputSpeed`, `MaxInertiaRatio`; 0 = not specified). A sampler owned by the live-force
evaluator collects the worst case of the session and the RMS of every complete cycle
(`DriveSizing.CycleSignal` marks the cycles); `DriveSizing` (on the mechanism node) holds
`SafetyFactor`, `Window`, `CycleSignal`, `MinValidSampleRatio` and the read-only `Verdict`,
`WorstAxis`, `WorstMargin`, `ValidCycles`. The read-only command `mechanism.sizing
{mechanismPath}` and the Axis forces panel (columns Required, Rated, Margin, Verdict; Overall
line) show the result. Per drive train `dataBasis` is `verified` (`Verified` plus `DataSource`),
`assumed` (a `DataSource` without `Verified`, by convention `Assumption: …`) or `missing`;
assumed data is judged normally and labelled "based on assumed data", missing data keeps the
verdict `incomplete`. Feature `mechanism-live-forces` (commercial, on demand, activated by
the component `DriveSizing`); the types live in `rv-live-forces-types.ts`, the maths in
Private. Details for agents: `web_help("robot")`.

### Collision detection (CollisionRole)

In the default **Marked roles** mode, give a node a **Collision Role** in the inspector and the viewer checks it against
every other body of a *different* role while the simulation runs. There is one
role dropdown — no group names or exclusion matrix:

`None` · `Tool` · `Workpiece` · `Machine` · `Robot` · `Environment` · `Cutter` (default `None`).

- **What a body is.** The role covers the node's whole subtree, down to the next
  descendant carrying a role of its own. A robot marked `Robot` with a gripper
  marked `Tool` is therefore *two* bodies — "the robot counts up to the gripper".
  Since plan-781 a body is resolved on the **pick structure** of the baked model:
  the node's segment ranges in every chunk (through `BakeRegistry.visitChunkGeometry`,
  the same walk highlight and bounds use) plus the kept meshes of its subtree. A
  role on a *static* node — a fence or a machine frame whose triangles the bake
  merged into the asset's root chunk — therefore collides like any other. Hidden
  nodes (`.visible` along the parents) take no part.
- **What is checked.** Different roles always, identical roles never, `None`
  never, and a body is never checked against a body nested inside it (a robot
  against its own gripper would report the design-inherent flange contact on
  tick one). A pair is re-tested only when one of its bodies **moved** (the
  part poses are compared every tick); then the world boxes, then an exact
  triangle-against-triangle walk over the chunks' own cluster trees
  (`rv-collision-narrowphase.ts`, `rv-collision-tri-tri.ts`). Collision builds
  no structure of its own in the TypeScript path — it only reads `ChunkPickData` and the keep meshes'
  `KeepPick` (contract bake-picking rule 15). Spawned MUs are checked against
  node bodies through the transport's MU grid.
Collision is evaluated once at the end of each simulation block, using the last
substep's pose. The maximum sampling gap is the block length (currently up to
100 ms = maxSubSteps × fixed step). Contacts or separations entirely within a
block are not observed; a baseline pair therefore arms only after a separation
sampled at a block end. Operand swapping is limited to uniform relative scaling
without shear.

- **Touching is not a collision.** Only real penetration counts: faces resting
  flush on each other (a box on a conveyor), parts whose boxes only abut and
  contacts within 0.01 mm (scaled up for coordinates far from the origin) raise
  nothing.
- **Start overlaps.** A pair that already overlaps at its first check (after a
  load, a rebuild or a simulation reset) is a **start baseline**: quiet until it
  has been apart once, then armed. Two bodies that cannot move and overlap are
  never an alarm. Both kinds are listed once, as quiet info entries in the
  **Problems** panel (`collision-authored-overlap`, `collision-start-overlap`).
- **What happens on a hit.** The involved nodes get the pulsing severity
  outline (the same OutlinePass status silhouette the error-message system
  uses) and one **collision card per pair** appears in the right-side messages
  panel — no modal. Card and outline **latch**: they stay after the geometry
  separates, so a brief brush is never missed. Clicking a card frames the
  camera on the collided objects and flashes them. Each card carries two
  buttons: **OK** acknowledges exactly this pair (while the geometry still
  intersects it is re-detected on the next tick), and **Ignore** suppresses
  that collision *type* (the role pair, e.g. Tool ↔ Workpiece) for the rest
  of the current run — the ignore is dropped on the next model load. **The
  simulation never stops** — this is a notice, not a safety halt.
- **Signals.** `CollisionActive` (bool) and `CollisionCount` (int) mirror the
  latched state for the PLC; a rising edge on `ResetCollisions` clears the
  reported state (still-intersecting, non-ignored pairs are re-detected on
  the next tick). A pair in its start baseline counts towards neither.
- **Spawned parts.** A Source has its own **Collision Role For MUs** field —
  every MU it spawns joins the check with that role and leaves it at the sink.
  Clone and instanced MUs are both checked with their exact triangles (an
  instance through its pool slot pose).
- **`collision.status`** (`web_query`) with `includeBodies` lists `parts`,
  `segments` and `keepParts` per body; `meshes` is a deprecated alias of `parts`
  for one release, `aabbOnly` is gone.
- **`collision.checkPose`** (`web_query`) answers whether the robot collides with
  any part that has a role when its axes stand at `axes` (drive order) or at
  `targetPath`; exactly one of the two. It is read-only, reports `collided`,
  `pair`, `minGapMm` (all robot parts, a box lower bound) and `minGapMovingMm`
  (moving parts only, `nearestMoving`), and refuses with `kind:"no-role"` or
  `kind:"not-ready"` and a hint. `ik.path.check` samples each segment
  (`sampleDeg` 2, `sampleMm` 10, `maxSamples` 200) and reports `collision.checked`
  as `true`, `'partial'` or `false` with `hits`; it is approximate, and it looks closer between
  two samples only where the moving arm could reach an obstacle (`collision.minGapMovingMm`,
  `closest.basis:"moving"`). Guide:
  `web_help("robot")`.
- **`motion.path.check`** (Commercial, read-only via `web_query`) checks a deployed
  Robot MotionGroup without moving it, including while it is running. Pass
  `groupPath`, optional `startAxes` in MotionAxis order (degrees, default: current
  drive values), and `moves: [{type: "ptp" | "lin", pose: [X,Y,Z,Rx,Ry,Rz]}]`.
  Each move requires exactly one of `pose` or `point: "P_Pick"`, a declared
  `MotionTarget.Variable` whose Group resolves to this MotionGroup (case-insensitive,
  with the same qualified/unqualified name comparison as PLC point publication).
  Points use the group's WorkObject PCS, converted to MCS without the running
  PLC's `MC_SetCoordinateTransform` offset. Their rows echo `point`, the resolved
  six-value MCS `pose` and `pointFrame: "pcs-without-plc-transform"`.
  Missing/duplicate points report `point-not-found`/`point-ambiguous`; pending
  references report `point-pending`, invalid frame scale `point-frame-scale`,
  and an unresolved authored WorkObject `point-frame-unresolved`. These leave
  the remaining moves unchecked and the result non-comparable.
  Poses are MCS millimetres and Euler XYZ degrees. Each move accepts `velocity`,
  `acceleration`, `deceleration`, `jerk`: PTP percentages (0..100), LIN mm/s,
  mm/s² and mm/s³; omitted or zero values use deployed group dynamics.
  `configSource: "deployed"` means property edits take effect after a new deploy.
  Sampling defaults are `sampleDeg: 2`, `sampleMm: 10`, `maxSamples: 200` per move;
  for candidate screening use 5 degrees / 25 mm and check finalists more finely.
  PTP follows a joint-space line; LIN follows the kernel's Cartesian rule.
  LIN reachability is checked on the kernel grid and solved again at finer samples, so a finer `sampleMm` can be stricter (conservative).
  The result includes each move's reachability, end axes, actual sample spacing,
  first hit and estimated duration, plus `hits`, gap diagnostics and total duration.
  Duration uses the registered motion provider (`durationKind: "provider"`), or
  a marked `"trapezoid-fallback"`. It is a prediction from rest to rest, not a
  measured cycle time. `approximate: true` excludes corner blending and swept tests.
  Only complete, collision-free candidates may be compared: `status: "complete"`,
  `comparable: true`, `collisionFree: true`. Missing roles, a dirty/missing collision
  manager, unreachable moves or a sample cap make the result partial/unchecked
  and non-comparable; unknown durations are null. An unreachable move leaves the
  remaining moves unchecked. `minGapMm` remains the box lower bound over all robot
  parts, including the fixed base. `moves[].minGapMovingMm` is the minimum sampled
  lower bound over moving robot and tool parts per move (null when no distance is
  available, including unchecked moves). `minGapMovingMm` is the minimum over all
  checked samples, ignoring null gaps, and is null if none is available.
  `minGapMovingKind` describes the sample producing
  that minimum: `"box-lower-bound"`, `"triangle-box-lower-bound"` or `"no-obstacles"`
  for a null gap. A collision sets the moving-parts gap to 0. `closest` uses this
  moving-parts minimum with `basis: "moving"`, `segment` (move index), `t`, `axes`
  and `nearest` from that sample's `nearestMoving` pair; it is absent for a null
  gap. These distances remain sampled lower bounds, not swept clearance guarantees.
  Other robots are skipped and counted. External axes are refused (`external-axis-unsupported`);
  `point:` references are not supported in this phase. Without the PLC feature,
  the command answers unavailable with a reason.
- **On demand (plan-781 F21).** The detector is the on-demand feature
  `collision` (`src/features/collision.register.ts` + `collision.body.ts`, see
  [doc-extending-webviewer.md](doc-extending-webviewer.md#on-demand-features--the-featureloader-plan-652)).
  It loads with the first model that carries a `CollisionRole` or a Source whose
  **Collision Role For MUs** is not `None` — the load prescan activates it before
  anything is built — or with `collision.watch`. A model without either never
  downloads it in Marked mode: `viewer.collisionManager` stays `null`, the three signals are not
  registered, and `collision.status` / `collision.reset` answer with the empty
  result without loading anything. Startup keeps only the `CollisionRole` marker,
  the registrar slot (`rv-collision-slot.ts` — what components and the MU spawn
  hook register with; it buffers until the feature installs the manager, so a
  role added later in the editor or a Source role edited at runtime still loads
  and joins it) and the card UI.
- **Automatic pairs (Commercial, plan-2522).** Set the main document root's
  `SceneSettings.collisionPairs` to `Automatic`; absent or `Marked` keeps the
  role-based behavior above (F0). A placement's own SceneSettings does not select
  the mode: the main document controls the whole scene, including placements.
  Drives and robot axes define moving groups, including an external rail axis;
  static assemblies form separate groups. Authored roles are inherited; without
  one, moving groups use `Machine`, static groups `Environment`. A gripped MU is
  a separate body associated with its gripper's motion; free MUs still use the
  existing marked-role path. Automatic support for free MUs and their supporting
  conveyor surface is not implemented in this stage.
  `CollisionRole.Override` defaults to `None`; `Ignore` removes a subtree,
  `ProtectionZone` includes hidden geometry, and `IntendedContact` excludes
  pairs involving that group. These overrides affect the Automatic policy.
- **Candidate-provider seam.** The open `rv-collision-candidate-port.ts` holds
  types only. Private `src/collision-derive/` supplies a
  `CollisionCandidateProvider` through `PluginContext.collisionCandidates`.
  `RVCollisionManager.setCandidateProvider` selects policy; each full rebuild
  calls `derive` once. WEB retains body identity, geometry resolution, overlap
  tests, latches and signals. Only `checked` and `start-contact` candidates are
  evaluated. Additional mesh exclusions run inside the shared body builder;
  `ProtectionZone` can include hidden geometry. Derivation builds no BVH or pick
  structure and never writes chunk geometry. The optional Commercial kernel is
  a separate overlap backend, with its own contract amendment for triangle copies.
- **Provider lifecycle.** The Commercial adapter declares optional feature
  `collision-derive` and the field trigger
  `SceneSettings.collisionPairs = Automatic` → `component:CollisionDeriveActivation`.
  The main-model and placement prescans await activation before prepare/bake;
  activation ensures the shared `collision` feature. The plugin reads the main
  document after `whenSceneReady()`, installs policy on load, and invalidates
  candidates for added/removed placements. It releases policy, listeners and the
  inspector section on model clear, deactivation and disposal; generation and
  document checks discard stale readiness callbacks. Switching the preference
  and undo/redo edit document data only; runtime policy changes on reload or
  simulation reset. Committing `Automatic` prepares code in the background.
  If the feature is still cold at reset, that reset uses F0 and reports pending
  activation; after activation completes, the next reset installs the provider.
  Loading the feature midway through a run does not install policy retroactively.
- **Start contacts in Automatic.** Penetrating checked pairs are captured at
  the run boundary (start/reset), never recaptured by an ordinary rebuild.
  Penetration remains allowed only while relative translation stays within
  `collisionStartToleranceMm` (default 0.5 mm), rotation within
  `collisionStartToleranceDeg` (default 0.1 degrees), and angle × the larger
  body's half diagonal within the length tolerance. A sampled separation ends
  the allowance for that run. An out-of-tolerance penetration becomes a hit
  even without a prior separation. Problems records the initial contact
  and warns with `collision-start-contact-moved` when its relative pose changes.
  Pose queries (`collision.checkPose`, `ik.path.check`, `motion.path.check`)
  include derived self-collision candidates, but do not apply the live allowance:
  a captured pair's hit remains a collision, tagged `startContact: true`.
- **Reasons and transparency.** The top-node/group inspector's **Collision
  (derived)** section shows groups, start contacts and ignored pairs. The
  current reasons are `checked` (evaluate), `start-contact` (captured, still
  evaluated), `static-static` (both fixed), `adjacent` (kinematic neighbors),
  `intended-contact` (an endpoint has that override) and `gripped` (MU versus
  gripper motion group). Same rigid-motion pairs are omitted; `Ignore` cuts
  subtrees out before pair generation. The port also reserves `same-group`,
  `override-ignore` and `resting-on-transport`, but this stage emits no such
  rows. `collision.derived` returns paginated pairs with display paths and
  reasons; `collision.status.derived` adds group and reason counts only while a
  provider is installed. These are runtime readouts, never saved in the GLB.
- **Community and failures (F0).** Community ships no derivation implementation.
  Loading a saved `Automatic` preference preserves it for round trips, emits a
  one-time Problems info, and uses the unchanged marked-role collision path,
  including its filters, baseline and pose checks. Setting `Automatic` through
  the command is refused without the Commercial declaration. Optional feature
  activation failure also falls back to F0 with `collision-derive-unavailable`;
  `collision.derived` remains discoverable and answers unavailable without
  loading private code. The frozen legacy golden tests guard this fallback.
- **Known limits.** Geometry that is deformed or rewritten at runtime — skinned
  meshes, morph targets, energy chains, ribbon bands — is excluded and reported
  once per model load in the console. A machining workpiece is NOT: its authored
  mesh is a brute-force keep part (only the runtime CSG chunks are left out), and
  while a grid is attached that mesh is hidden and the stock box stands in. A part that is fast enough to pass completely
  through a thin body between two ticks (at 60 Hz) is not seen; there is no
  swept test. A crossing whose triangles meet the other part's plane only
  exactly at a vertex row (within the tolerance) counts as touching there. Two
  parts whose lateral faces are ALL exactly coplanar (equal boxes pushed into each
  other end-on) are missed even with deep overlap — every crossing is a flush
  face; an inside test is a follow-up plan (plan-781 review #2).

### Collision kernel (commercial)

`src/core/engine/rv-collision-kernel-port.ts` defines the public provider interface,
`collisionKernelRegistry`, scope ownership and dispatch. The commercial
`collision-kernel` feature registers a Rust/WASM provider on explicit collision
demand, outside the model load path. Community builds and unavailable, pending,
budget-declined or failed parts use the TS fallback with identical collision hits.
Roles, groups and candidate ordering stay in TS.

```text
Public port -> provider registry -> commercial Rust/WASM kernel
     |                              | unavailable / part not ready
     +------------------------------+-> TS fallback (same hits)
```

The automatic memory budget follows reported device memory: **1536 MiB** for
16 GiB or more, **400 MiB** for 8 GiB or more, **250 MiB** for 4 GiB or more,
and **150 MiB** for smaller or unknown devices. With the commercial feature
loaded, Settings > Simulation > **Collision kernel** offers **Automatic** and
150 / 250 / 400 / 800 / 1024 / 1536 MiB. It shows current usage and the automatic
value. Changes **apply on the next model load** with a fresh provider.
If the replacement provider's WASM fetch fails during a budget change, the old provider has already been retired and the kernel stays failed for that session, using the TS fallback.

The browser preference is `rv.collision.budgetSetting`; Automatic removes it.
The developer budget flag takes priority over the preference, then automatic
selection. The developer flag accepts finite values of at least 150 MiB whose byte count
is a safe integer, including 1537 and 2048 MiB. The setting accepts only
the offered choices, up to 1536 MiB. Invalid, legacy or inaccessible preferences fall back to
automatic with one warning at provider construction. Explicit provider budgetBytes
options are separate: any positive finite integer byte count is used unchanged;
invalid code options throw RangeError.

The provider reserves uploads, build scratch and the shared query cache before
allocation; parts that cannot fit use TS with reason `budget`. Sliced queries
collect demand before reserving anything and admit smallest estimated requests
first at tick end in bounded estimated batches (at most 64 requests per sort),
without waiting for a growing backlog to finish estimation. Capacity-gated demand
is retried after the capacity epoch changes. Priority is bytes / (1 + waiting ticks);
a request waiting 120 ticks fences capacity against younger reservations until it
can be admitted, provided it can fit beside resident handles after transient builds drain;
otherwise it declines with reason `budget` and retries after capacity changes. Isolated small parts may build
inline when they fit without eviction, pending demand or running jobs. Running jobs retain their
oldest-job share. Estimation, sorting, uploads and builds share **4 ms per collision
tick** for every collision query, including manager/pose/gap queries whose pairs
are rejected at the boxes and queries while paused. A query-free epoch permits a
total **10 ms** idle allowance only with an explicit paused or idle signal. The
existing rendered-frame callback starts these idle epochs while paused, since
fixed simulation steps stop. It dispatches through the import-free generic slot
`core/rv-render-idle-hooks.ts`; the collision port installs its callback when loaded
with the on-demand collision manager, keeping collision implementations outside startup.
XR presentation, capture and render-cap suppression skip
this work. All paused viewers share at most one idle epoch per animation frame;
without pending admission/uploads/builds, no epoch, resident scan or tick ageing runs.
The provider option
`idleBuildMs` or developer flag below sets that total; 0 restores the original
4 ms scheduling. The oldest-job share at tick start stays unchanged.
`longestMainThreadMs` includes the full idle work; indivisible operations can
overrun either allowance. Gap and contact queries
acquire parts synchronously under the same memory budget.

Dev flags in localStorage are read when the provider starts:

| Flag | Effect |
|---|---|
| `rv.collision.budgetMB` | Overrides the memory budget in MiB (at least 150, including values above the menu maximum). |
| `rv.collision.syncBuild=1` | Builds synchronously for reference parity; unbounded by default unless a valid stored or explicit code budget is supplied. |
| `rv.collision.idleBuildMs` | Total build allowance in a query-free epoch explicitly signalled paused or idle, in milliseconds; default 10, 0 disables the extension. |
| `rv.collision.cacheMB` | Sets the shared query-cache capacity in MiB; default 4 MiB. |

`web_status.collision.kernel` reports `mode`, `reason`, `parts`, `bytes`,
`buildMs`, `budgetBytes`, `budgetSource` (`auto` / `setting` / `dev-flag` / `code` for explicit budgetBytes),
`deviceMemoryGB` (or `null`), `usedBytes`, `committedBytes`, `cacheBytes`,
`cachedParts`, `cachedBytes`, `evictions`, `declines`, `declinesByReason`,
`pendingBuilds`, `budgetExhausted`, `longestMainThreadMs` and `fallbacks`.
`usedBytes` includes reservations; `committedBytes` measures WASM linear memory,
which does not shrink when allocations are freed. Reading status never activates
the feature or advances builds. Field meanings are in
[the MCP guide](webviewer.mcp.md#collision-kernel-diagnostics).

### Unsupported-part detection (DropDetection)

A part that nothing holds and that has nothing beneath it does **not** fall: the
kinematic engine has no gravity, so it stands where the transport let it go and
the model builder never learns that the handover missed. **Drop detection is on
by default**, even without a component, using the defaults in `rv-odt.json`.
Such a part becomes a visible finding instead. Disable it immediately in
**Settings > Simulation > Unsupported-part detection**. This browser preference
persists in localStorage (`rv-drop-detection-settings`) across model changes
and reloads; unavailable storage falls back to on.

An optional **DropDetection** component on any one node (conventionally the
scene root) tunes the scene-wide parameters and signal slots. `Enabled=false`
on that component disables detection for the scene. Options off always wins,
even with `Enabled=true`. Without a component, or after removing it, schema
defaults apply. Disabling stops detection and optional deletion; existing cards
and their signals remain latched until acknowledged or reset.

It is a diagnostic and plausibility tool for the model builder, not a safety
mechanism — **the simulation never stops**. The component is optional; its parameters travel with the model.

- **What is checked, stage 1 (every tick, free).** A part is a *candidate* while
  nothing holds it (`heldBy`: grip, typed connection, Hold zone, commissioning
  drag), no transport surface *plausibly* carries it, it seats on no GripTarget
  and it rests on no carrier part. "Plausibly" is the point: asking whether a
  surface is merely *assigned* is not enough — a part can carry a stale surface
  reference pointing at a conveyor half a metre below itself. The check uses the
  same two comparisons and the same tolerance the transport itself uses to
  decide whether a surface may take a part over (`surfaceVerticalReach`): if the
  transport would not pick that surface up for this part, the part is not
  supported by it.
- **What is checked, stage 2 (event-driven, not per tick).** A candidate that
  outlasts **Grace Time** gets one downward ray from the top of its collider,
  skipping own meshes to see flush seats and bosses inside hollow parts,
  with distance measured from the underside.
  Any hit within **Support Probe Distance** counts as support —
  *including* opaque geometry that carries no component at all, which is exactly
  the table, chute or shelf-plate case. In doubt everything supports: a false
  alarm costs more than a missed case. Only when there is demonstrably nothing
  below is the part reported. The ray runs at most every **Support Recheck
  Interval** per part and at most eight times per tick in the whole scene.
  **Support Mode: StateOnly** switches the ray off entirely (then a part lying
  on anything that is not a transport surface *is* reported).
- **What is never reported.** A part owned by a physics engine
  (`WebPhysicsZone`, Rapier or Box2D) — there falling is the wanted behaviour
  and `RemoveBelowY` already cleans up. Likewise a part mid end-of-line vanish
  (it is already recognised as the end of the line) and a part marked for
  removal.
- **What happens on a finding.** The part gets the pulsing severity outline (the
  same OutlinePass status silhouette as a collision, in the same warning orange
  — the two are unioned, not traded) and one card appears in the right-side
  messages panel, directly below the collision cards. Card and outline
  **latch**: they stay after the part is supported again, because the finding is
  the point. Clicking a card frames the camera on the part and flashes it. **OK**
  acknowledges exactly this part (still unsupported, it returns next tick);
  **Ignore `<Source>`** mutes every part of that source for the rest of the run.
- **Signals.** `DropActive` (bool) and `DropCount` (int) mirror the latched state
  for the PLC; a rising edge on `ResetDrops` clears every card and silhouette
  (still-unsupported parts are reported again on the next tick).
- **Optional deletion.** **Delete Unsupported** is **off** by default on
  purpose: deleting the part destroys exactly the evidence the report is about.
  Switch it on for long runs in which the part count would otherwise grow
  without bound — the card stays and names the deleted part together with the
  position it stood at.
- **Testing it on purpose.** `diag.unsupportPart` (web_execute / web_commands)
  releases a named part from its support so the detection, the card and the
  silhouette can be exercised without waiting for a real defect. It does not
  fake a report: it only changes hold and carry state, so what appears is the
  real detector answering. `diag.dropStatus` reads the configuration and the
  current findings, `diag.dropReset` clears them.
- **Known limits.** An **instanced** part has no node of its own (its slot lives
  in a pooled `InstancedMesh`), so it gets a card but **no silhouette** and the
  card has no click target — the same limit the collision cards have. A **clone
  part used as a carrier** without `loadedOn` set is not a raycast target, so
  the ray passes through it and the part on top is reported: set `heldBy` /
  `loadedOn` correctly (the load path does). The OutlinePass status channel has
  no mirror on the WebGPU/TSL pipeline, so there the card appears without the
  silhouette — inherited from the collision feature, not new here.

### Packing pattern (PackPattern, plan-2348)

`PackPattern` is a commercial, on-demand feature (`pack-pattern`, activated by the component
or the editor). A grid of `Columns` x `Rows` x `Layers` slots (steps in mm, Unity convention)
turns the zero-based `SlotIndex` signal into a slot pose: the `ActiveSlotTarget` (`GripTarget`)
follows it and `SlotX/Y/Z/C` are published in the frame of `Reference`; `FilledCount` and `Full`
follow the carrier under `CarrierSensor`. A transient overlay shows the slots in the editor and
commissioning views (never saved). Problems `pack-pattern-index-out-of-range` and
`pack-pattern-reference-missing`. The component runs in the continuous simulation only.
Details for agents: `web_help("packaging")`.

### Signal-triggered simulation reset (SimulationReset, plan-2319)

A **SimulationReset** component puts the running simulation back into its start
state when a boolean PLC output rises - the same `sim.reset` command as the Sim
toolbar Reset button, Shift+R and `web_sim_reset`. A PLC, an ST program or an
MQTT source can therefore restart the scene itself. Engine marker:
`src/core/engine/rv-simulation-reset.ts` (schema, slots, the identified Done
writer, an instance hub; no behaviour, no viewer import). Runtime:
`src/features/simulation-reset-runtime.ts`, loaded on demand through the
core feature `simulation-reset` (activation `component:SimulationReset`, one
runtime per viewer, disposed with it).

| Field | Type | Default | Meaning |
|---|---|---|---|
| `SignalReset` | ComponentReference (PLCOutputBool) | - | The PLC writes it; the rising edge resets once. Unbound: does nothing. |
| `SignalResetDone` | ComponentReference (PLCInputBool) | - | The viewer writes it true for `DonePulseTime` after a reset this component requested. Empty: writes nothing. |
| `MinInterval` | number, s | 1 (min 0) | Wall-clock minimum between two signal-triggered resets (a loop guard; sim time jumps to 0 on reset and stands in pause). |
| `DonePulseTime` | number, s | 0.2 (min 0.01) | Length of the Done pulse in simulation seconds. |

Behaviour:

- **Edge.** Every delivery first moves the baseline. It only triggers when it is
  no initial read, no replay (`ctx.replay`, signals 7), comes from a synchronised
  source (`isSignalSourceSynchronized`) and arrives outside a reset. A rising edge
  on an armed instance past `MinInterval` sets `pending` and requests a reset.
- **Microtask deferral.** A request plans ONE microtask job (identity,
  `loadGeneration`, participants), so a reset never runs inside a tick; several
  requests of one tick are one reset. The job dispatches `sim.reset` through the
  command registry with origin `signal`. It is dropped when another reset consumed
  it, its participants are gone, the model changed or the viewer was disposed. A
  refused command clears the request and warns; no Done pulse.
- **Lockout.** After every reset - whatever triggered it - an instance is armed
  again only if its level was low when the reset started, no `true` arrived during
  it and it is low now. A request held through a reset therefore does not
  retrigger until it was observed low.
- **Done pulse.** Started at `simulation-reset-complete` for the instances whose
  request that reset fulfilled; ended after `DonePulseTime` on the simulation
  clock (event participant `core.simulation-reset`, order 20, behind
  `core.logic`, in DES; a POST tick callback in continuous). Pause = no progress.
  While a pulse is open, DES refuses snapshots
  (`des-snapshot-reset-pulse-pending`).
- **Modes.** Works in Simulation and PLC mode. Control slot = PLCOutputBool,
  feedback slot = PLCInputBool (signals 1); the Done writer is identified
  (`component:SimulationReset:<path>`, signals 6).
- **On-demand feature.** Catalog id `simulation-reset` (`features.catalog.json`,
  community edition).

User page: `Documentation/web/src/content/docs/components/simulation-reset.md`.
Spec: `schema/v1/specification.md` § 7a.38c. Lifecycle: `doc-lifecycle.md` § 6.2.

### Sensor isolation (toolbar button)
A single **Isolate Sensors** toolbar button (in the `button-group` slot, registered via `web-sensor-plugin.tsx`) toggles sensor isolation mode. When active, non-sensor meshes are dimmed (opacity `0.55`) and desaturated so only the sensors stand out, and sensor labels are shown for identification. Click the button again to restore the normal view.

The isolation state persists in `localStorage` under key `rv-group-visibility` (field `isolatedAutoFilter`).

### Generic Gizmo Overlay System
The `GizmoOverlayManager` (`viewer.gizmoManager`) is a reusable infrastructure for any component that needs to render a visual overlay over its node. WebSensor is the first consumer; future Drive direction arrows, Grip volumes, Station zones, etc. can all use the same API. Material sharing keyed by `(color, opacity, depthTest, blinkHz)` keeps memory low; one central `tick()` loop modulates all blinking gizmos in sync. Gizmos are tagged onto the on-top overlay layer by default so they never contaminate SSAO (bloom/glow gizmos stay in the composer via `keepInComposer`); see [doc-extending-webviewer.md § 17 — "Keeping 3D UI out of SSAO"](./doc-extending-webviewer.md#17-gizmo-overlay-system-viewergizmomanager).

### Drive Axis Gizmo
Selecting a node with a `Drive` component shows a passive orange overlay visualizing the drive's motion axis (`drive-axis-gizmo-plugin.ts`): linear drives get a **double arrow** along the axis (solid tip = positive direction, dimmed tip = negative), rotary drives get a **dashed centreline plus a rotation ring** with a tangential arrow indicating the positive direction and a dot marking the current angle. With **UseLimits**, linear drives show end-stop disks at the travel limits (the gizmo centre is the current position) and the rotary ring arc is clamped to the limit range; while a drive is running its gizmo subtly pulses. The axis is derived from `Direction` + `ReverseDirection` (via `RVDrive.getAxis()`) and composed into world space including parent and home rotations; `Virtual` drives show nothing. When the selected node itself has no Drive, a subtree search applies — a gizmo appears only if **exactly one** drive is found below it (selecting a robot root shows nothing; select the individual axis node instead). The overlay lives on the highlight overlay layer (no SSAO/toon artifacts), is not pickable, scales with the object size clamped by camera distance, and supports multi-select (one gizmo per drive). Toggle: **Settings ▸ Visual ▸ Display ▸ Drive axis gizmo** (persisted, default on).

### Component Event Dispatcher
Per-component event callbacks for `onHover` / `onClick` / `onSelect` are routed centrally via `viewer.componentEventDispatcher` — components implement optional methods on the `RVComponent` interface and the dispatcher resolves which component matches each viewer-level event (via `node.userData._rvComponentInstance` + parent-chain walk). Exception-isolated and listener-leak-safe. See [doc-extending-webviewer.md § 18](./doc-extending-webviewer.md#18-component-event-dispatcher-viewercomponenteventdispatcher).

### Agent Eye Monitor (what the AI is looking at)
A filmstrip of the last 12 images the MCP bridge produced **for the agent** — reachable from a small badge beside the AI button in the ActivityBar, shown in a floating "Agent Eye" panel (`AgentEyeMonitorPanel.tsx`, `AgentEyeMonitorBadge.tsx`, `agent-eye-monitor-store.ts`). Where the cyan cone shows the agent camera's *body*, this shows its *pictures*. The images are tapped at the two encoders every image answer already passes through (`canvasToRvImage` / `canvasesToRvImages`), so there is no extra render pass and no second encode: the strip holds exactly the bytes that went out, idmask channels and Set-of-Mark numbers included. One tool call is one cell however many channels it carried; click a cell for the full image with a channel switch. The ring buffer is capped twice — 12 captures **and** 12 MB of decoded blob bytes — and holds nothing across a reload. A new capture opens the panel if it was closed, without ever taking focus. The badge is always present while the HMI is visible, including with no bridge and an empty history, because it is the only way to reach the panel's empty state. The panel says *"produced for the agent"* and means it: it is not a live view, and it is not proof of receipt. Absent in the embed viewer (no bridge, no React HMI); local to your own tab in a multiuser session. See [doc-ai-integration.md § *Agent Eye Monitor*](./doc-ai-integration.md).

### AI Alarm Assistant (demo)
The standard demo ships a FANUC CRX alarm tile (`src/plugins/demo/robot-alarm/`) for **SYST-320 — Contact Force Exceeds Limit**. The card offers a prominent **Ask AI** button and a **History** icon button (badge = note count). Ask AI shows a short "analyzing" spinner, then types out a structured answer: diagnosis, recommended steps, a **live excerpt pulled from the bundled FANUC PDF** with a page deep-link, a summary of what previous operators did, and a **Sources** block whose entries open the manual at the cited page. The History dialog lists the operator notes and lets a visitor add their own (stored in `localStorage`); a new note is considered in the next answer. The assistant answer is generated client-side via an `AlarmAssistantProvider` seam — no backend — while the PDF excerpt and page links are real.

### WebDiagnostics (AI error diagnosis, signal-driven)

The productive counterpart of the alarm-assistant demo. A `WebDiagnostics` rv_extras marker (`rv-web-diagnostics.ts`, rv-ODT §7a.32) binds a PLC error signal to the AI diagnosis:

- **SignalBool** — rising edge triggers a diagnosis for the node, falling edge clears it.
- **SignalInt** — any change to a non-zero error code triggers; `0` clears.
- **DocFilter / ErrorId / Label / AutoOpen** — backend metadata filter, stable comment-store key, display label, and automatic dialog opening.

The marker only emits a typed `diagnose-request` viewer event (leading-edge debounced, 1 s window; unchanged values never re-fire). The diagnosis itself runs in the `WebDiagnosticsPlugin` (private tier): it calls the CONNECT `/diagnose` endpoint (`RemoteDiagnoseProvider`, BFF pattern — no LLM key, vector index or PDF full text in the browser), shows a messages-slot card plus a result dialog (cause / remedy / PDF sources with page deep-links), and offers a shared comment history backed by `GET/POST {notesUrl}/comments`.

Everything is **config-gated via `settings.json`**: `diagnostics.diagnoseUrl` enables the diagnosis backend, `diagnostics.notesUrl` switches the operator notes from `localStorage` to the shared CONNECT comment store. Without these URLs (demo / public builds) the marker events are ignored and the offline demo above stays exactly as it is. Model switches and falling edges abort in-flight requests plugin-side (`onModelCleared`), so no stale answer ever reaches the UI.

### Raycast System

Unified raycast pipeline (`rv-raycast-manager.ts`) consolidates hover, scene click, and XR controller raycasting into a single Three.js `Raycaster`. Hover is throttled at 50 ms.

**Pick geometry = the bake** (plan-753/756). The loaded model and every planner placement are `BakedAsset` instances of the viewer's `BakeRegistry` (`rv-bake-pipeline.ts`, `rv-bake-registry.ts`): a few chunk meshes (one static, one per textured material, one per mover, each split by group partition), and each chunk carries realvirtual's own CPU **pick structure** — *segments* (one triangle run per surviving node, with the node that a click on it selects), Morton-sorted *clusters* with one box each, and a binned-SAH tree over those boxes (`rv-pick-structure.ts`). The `PickBackend` (`rv-pick-backend.ts`) raycasts those chunk meshes and resolves the hit triangle through its segment to the owner node in O(1) — no binary search, no ancestor walk-up at runtime. An unowned segment of an **opaque** chunk blocks the ray (nothing is selected, and nothing behind it either); a transparent chunk lets the ray pass, and hidden nodes are skipped during the traversal. A plain `THREE.Raycaster` gets the same structure through an instance `.raycast` override that returns an ordinary `Intersection`. Authoring loads (`preserveHierarchy`) and documents that draw nothing (they never run the bake recipe) pick real meshes through the `InstancePickIndex` backend instead. `InstancedMesh` MU pools and aux targets (gizmos, energy-chain hulls) are the manager's own targets on every load.

**Raycast readiness:** a baked chunk is never raycast without its structure — `bake()` builds it in a worker pool and resolves only when every chunk has it, so the first hover after scene entry is as fast as the thousandth. The remaining pick surfaces (collision, transport, instance pick) use per-mesh three-mesh-bvh trees built asynchronously after `model-loaded` by one reused background worker, with a time-sliced inline fallback where no `Worker` exists; until such a tree lands, those raycasts use the native three.js fallback. The `'raycast-ready'` viewer event signals full completion.

**Hoverability is capability-driven**: `getCapabilities(type).pick` (from [rv-component-registry.ts](src/core/engine/rv-component-registry.ts)) decides whether a component type takes part in hover/click. There is no separate Three.js layer per type; the raycaster runs `layers.enableAll()`.

**Key features:**
- **Pointer hover**: Throttled at 50 ms, resolves the hit triangle to its node via the chunk's segment table.
- **XR controller ray**: `updateFromXRController(origin, direction)` for VR/AR controller raycasting.
- **AR tap selection**: 9-point sampling (`arTapRaycast()`) for touch tolerance on mobile AR.
- **Click detection**: `raycastForRVNode(e)` for scene click without altering hover state.
- **Exclude filters**: Skip highlight overlays, sensor viz meshes, and custom exclusions.
- **Visibility gate**: Runtime-hidden subtrees (WebVisibility signal, Groups panel) are not hoverable/clickable — the ray falls through to what's behind.
- **Highlight integration**: Instrument-Blue hover/selection highlight via `RVHighlightManager` (OutlinePass silhouette on chunk-window proxies in the planner, chunk-overlay fill in HMI/DES, overlay pairs on keep meshes).
- **Metrics**: pick-path timings (raycast split, resolve, highlight apply, strategy) live in Settings → Dev Tools → "Picking & Highlight".

**Highlight Manager** (`rv-highlight-manager.ts`):
- Two independent channels: hover (light blue `0x4aa3ff`) and selection (deep blue `0x1e88ff`)
- Strategy per apply: chunk-outline / chunk-overlay for baked roots (pooled drawRange wrapper proxies over the chunk geometry, no `EdgesGeometry`) → OutlinePass silhouette → overlay fill + `EdgesGeometry` (keep meshes, editor) → bounding-box fallback (dense subtrees)
- Cached `EdgesGeometry` (WeakMap) for GC-free repeated highlights
- Two modes: static snapshot (brief hover) and tracked (overlays follow moving meshes)

**Architecture + hard invariants** (bake chunks, pick geometry, layer/AO contracts, do-not-touch rules) are documented in the internal render/picking design note, which is not part of this repository. The canonical source is `src/core/engine/rv-bake-pipeline.ts`, `rv-bake-registry.ts`, `rv-pick-backend.ts` and `rv-pick-structure.ts`.

`object-hover` fires when the hovered node changes, even with a stationary pointer: the hover ray resolves one frame after `pointermove`. Otherwise it fires only after more than 4 px of pointer movement.

**Events emitted:**
- `object-hover` — `{ node, nodeType, nodePath, pointer, hitPoint, mesh }`
- `object-unhover` — `{ node, nodeType }`
- `object-click` — `{ node, nodeType, nodePath, pointer }`

### Tooltip System

Generic, extensible tooltip system (`core/hmi/tooltip/`) with **a single headless controller**, a content-type registry, and per-component **data resolvers**. New tooltip types are added by registering a content provider + a data resolver — no per-type controllers.

**Architecture:**

```
GenericTooltipController (single, headless)
    ├─ reads node.userData.realvirtual (rv_extras keys)
    ├─ for each key → getCapabilities(key).tooltipType
    ├─ tooltipRegistry.getDataResolver(tooltipType) → data
    └─ tooltipStore.show({ id, data, mode, cursorPos, priority })
                ↓
         TooltipLayer (renderer)
                ↓
         tooltipRegistry.getProvider(contentType)  →  Content Provider (React)
```

The same controller also auto-attaches a **PDF links section** (`PdfTooltipSection`) at the bottom whenever `node.userData._rvPdfLinks` is non-empty.

**Three positioning modes:**
- **cursor** — Follows mouse pointer (ref-based updates, no React re-render on move)
- **world** — Projects a 3D `Object3D` to screen coordinates (for focused/selected objects)
- **fixed** — Uses a fixed screen position

**Key design decisions:**
- **One controller for all types**: `GenericTooltipController` replaced the previous per-type controllers (Drive/Pipeline/Metadata/AAS).
- **Capability-driven dispatch**: which `rv_extras` keys produce a tooltip is decided by `getCapabilities(type).tooltipType` in [rv-component-registry.ts](src/core/engine/rv-component-registry.ts). No controller code per type.
- **Data-only store**: Holds typed data objects, not ReactNodes (avoids re-render storms)
- **Shallow-compare guard**: `show()` only notifies React when data fields actually change
- **Cursor position is ref-based**: Updated via `getCursorPos()`, polled at 100 ms — not in React state
- **Priority resolution**: several bubbles can be visible at once (one per `targetPath`; entries sharing a `targetPath` merge into one bubble with stacked sections). Hover tooltips are the exception — at most one at a time, and the entry with the **highest** `priority` number wins (default `0`)
- **useSyncExternalStore**: React 18+ pattern for efficient subscription without cascading renders

**Built-ins**: Drive, RuntimeMetadata, Pipe, Pump, Tank, ProcessingUnit, Lamp, WebSensor, AASLink. Each ships a content provider + a data resolver.

**Adding a new tooltip type** (e.g., Sensor):

```typescript
// 1. Declare the capability — in rv-component-registry registration:
registerComponent({
  type: 'Sensor',
  // ... other fields ...
  capabilities: { hoverable: true, tooltipType: 'sensor' /* matches step 2 */ },
});

// 2. Register a content provider AND a data resolver — self-registers at module import
import { tooltipRegistry, type TooltipContentProps } from './core/hmi/tooltip/tooltip-registry';

function SensorTooltipContent({ data }: TooltipContentProps) {
  return <Typography>{data.sensorName}: {data.occupied ? 'Occupied' : 'Free'}</Typography>;
}

tooltipRegistry.register({ contentType: 'sensor', component: SensorTooltipContent });

tooltipRegistry.registerDataResolver('sensor', (node, viewer) => {
  // node has rv_extras.Sensor — derive what to display
  const path = viewer.registry.pathFor(node) ?? node.name;
  const sensor = viewer.sensors.find(s => s.path === path);
  if (!sensor) return null;
  return { type: 'sensor', sensorName: node.name, occupied: sensor.occupied };
});

// 3. Side-effect-import the content module so registration runs (in App.tsx)
import './core/hmi/tooltip/SensorTooltipContent';
```

That's it — the single `GenericTooltipController` will now show the sensor tooltip on hover and on selection (pinned). No controller code to write.

**React hook:**
```typescript
import { useTooltipState } from './hooks/use-tooltip';
const { visible } = useTooltipState();  // VisibleTooltip[] — all currently visible bubbles
```

### Hierarchy Panel

**The Hierarchy Panel IS the scene graph** (plan-754 D1). Since Phase 2 a row is
an `Object3D`: the root is `viewer.scene`, `children` is the whole answer, and
everything a row shows — label, badges, path, eye state — is read off the object
(`src/core/hmi/hierarchy-rows.ts`). Nothing is filtered out by kind, so the floor,
the lights, gizmos, chunk meshes and hover overlays all get a row. What the panel
used to render was a *projection*: a tree rebuilt from the path strings of the
nodes that happened to carry `rv_extras`, with raw Three.js children grafted back
in lazily for LayoutObject / CADLink, a synthetic `Geometry` type for bare meshes
and a separate composition view for the planner. All four are deleted.

Two badges carry what the projection used to imply:

| Badge | Means |
|-------|-------|
| `runtime` | The `NodeRegistry` does not know this node and it is not a chunk mesh: a light, the floor, a gizmo, an overlay, a pooled MU. Read-only, not addressable by path. Hidden **by default**; the chip *Show runtime objects* in the panel's search-and-filter section brings them back, the footer says how many are hidden (`… · 5 runtime hidden`, click to show), and a search always finds them regardless of the toggle. |
| `chunk` | A mesh the bake produced — the merged triangles of one boundary × partition × material (partition = the `Group` combination, plan-755). Also unregistered, but it IS the document's geometry, so it is never `runtime`. Labelled "kind + size" (`Merged · 84.2k tris` for an uber chunk, `Brushed Steel · 12k tris` for a textured one, prefixed `MC01.13 · ` when partitioned; plan-505); that is a DISPLAY label — never a boundary or file name — and `Mesh.name` stays the chunk key and the pick identity. |
| `baked` | The **fold row** `Geometry · N chunks · M tris` (plan-505): a boundary's direct chunk meshes are listed behind ONE display-only row after its real children. It is the only row that is not an `Object3D` — no path, not selectable, no context menu, not an MCP target; a click (or Enter/Space) opens it, its expand key is `<boundary uuid>::baked`. |

**Baked geometry is hidden by default** (plan-505). The chip *Show baked geometry*
next to *Show runtime objects* (persisted as `rv-hierarchy-show-baked`) brings the
fold rows and chunk rows back; the footer says how many chunks are hidden
(`… · 26 baked chunks hidden`, click to show). A search ignores the toggle and opens
the fold of a matching chunk. A chunk that is SELECTED — picked in 3D, via MCP
`web_select`, or in the tree — stays visible despite the toggle, dimmed, with the
tooltip *Shown despite filter (selected)*; a path-less selection is revealed by
object (`RvExtrasEditorPlugin.selectObject` → `revealObject`). The eye of fold and
chunk rows is disabled: baked geometry is hidden through its boundary or the Groups
panel. Selecting a chunk shows the inspector section **Baked geometry** (boundary
link, partition, material (with an sRGB swatch for untextured colour materials), triangles, vertices, pick segments,
chunk key) above the generic Mesh section.

The **eye** is enabled exactly when the row's subtree contains something drawable.
A node whose triangles were merged into an ancestor's chunk cannot be hidden on
its own (D8), so its eye is disabled with a "merged into &lt;boundary&gt;" tooltip
rather than doing nothing silently. A `Group`'s geometry is the exception
(plan-755): the bake gives every group combination inside a boundary its own
chunks under a synthetic **partition object** (`<boundary>/<key>`, e.g.
`MC01.13` or `CNCCase|CNCDoor`; read-only in the inspector), and the eye of
that row — like the Groups panel — hides exactly that geometry. The nodes that
carried only the `Group` are gone from the tree. Row keys are `Object3D.uuid`, not paths —
paths change on rename/reparent and do not exist for unregistered nodes.

Two view modes:

- **All** — virtualised tree with expand/collapse, flattened on demand for the
  EXPANDED part only, so a 70k-node model costs as many rows as the user opened.
  Structural change is picked up through `childadded` / `childremoved` listeners
  on expanded objects only, coalesced to one re-flatten per frame.
- **Drives / Sensors / Signals / Logic** — flat, virtualised view filtered by component family, built from a scene walk over `userData.realvirtual`. Logic mode preserves container indentation.

The same graph and the same two badges are what `web_node_tree`, `web_node_find`
and `web_node_bounds` report, so the agent and the panel never disagree.

#### The model root row

The **All** tree's top row is the loaded GLB's own root (`viewer.currentModelRoot`), expanded by
default. Before plan-715 `buildStructureTree` folded it away as a wrapper; it is a real,
registered node — the asset's identity and the anchor for asset-level metadata — so it is now
shown, selectable and inspectable.

It is also the one row that is **structurally frozen**:

| Verb | Root | Children |
|------|------|----------|
| Select, expand/collapse, edit components & metadata | yes | yes |
| Rename, delete, reparent, transform, hide | **no** | yes |
| Drag as a source | **no** | yes |
| Drop *onto* (move a node back to the top level) | yes | yes |

Three details are load-bearing:

- **The label is the DOCUMENT name**, not `Object3D.name` — document name → GLB file name
  without extension → the node's own name. Renaming the node would rewrite the first segment of
  every stored node path, so the name is never touched (see
  [doc-node-paths.md](doc-node-paths.md) §1a).
- **The lock is central, not cosmetic.** `isModelRoot()` (`src/core/engine/rv-model-root.ts`) is
  the single predicate, and the refusals live in `AssetDocument.renameNode` / `transformNode` /
  `setNodeVisible`, so the UI, the MCP editor tools and any future caller inherit them. The
  Property Inspector shows the root's Transform section permanently locked (no unlock toggle);
  its components and metadata stay fully editable.
- **The flat type-filter views deliberately have no root row.** They are filtered *component*
  lists, not trees, and the root carries no component types.

`web_node_tree` starts at the same node by default and marks it `locked: true`. Child paths are
identical either way — only the root entry and the reachable depth per call differ.

#### LayoutObject expand behavior

Placed catalog items (LayoutObjects from the Layout Planner) expand like any
other node, because they are any other node: their children are their real
children. There is no lazy injection any more (it was deleted with the projection
in plan-754 Phase 2) and expanding a row has **no** `NodeRegistry` side effect —
opening a row is UI state and must not change the set of addressable paths.

What is under a placement is what the bake left there: its logic nodes and its
chunk meshes. The library file's CAD hierarchy is not rebuilt under the placement
(plan-753), so there are no bare CAD rows to inject — see
[doc-node-paths.md](doc-node-paths.md) §9. A chunk row is inspectable read-only
(Transform + the Mesh section) and carries the `chunk` badge.

Selection sources differentiate intent:

- 3D-viewport picks resolve up to the LayoutObject root (so the whole placed object highlights and lifts together).
- Tree clicks keep the explicit node, exposing nested drive properties to the inspector.

When the LayoutObject's `Locked` flag is set, edits on any sub-path are rejected (`updateOverlayField` returns `false` and logs a warning). The root row itself stays editable so the user can unlock it without first reverting nested changes. Deleting a LayoutObject purges every overlay entry whose path falls under that subtree, so re-placing a catalog item with the same root name starts from defaults.

### Bottom-right view cluster (plan-578)

The floating cluster at the lower right edge of the viewport (`TopBar.tsx`) carries the
view controls. It used to be five pills with 13 segments and ~460 px wide — a third of a
1280 px laptop, competing with the right-docked window. It is now **one glass strip of
~130 px of square cells** (`data-testid="view-cluster"`, `role="toolbar"`), with no function removed;
everything moved into a dropdown, behind a condition, or behind `⋯`:

```
[Follow · Sit-On] ┃ [Render ▾] ┃ [1 · 2 · +] ┃ [Eye · Display · ⋯ ▾]
```

| Group | Contents | Rule |
|-------|----------|------|
| Follow / Sit-On | follow and ride-along camera | rendered **only** while a followable part is selected — the `CameraFollowPlugin` leaves the mode itself on deselection. Sits at the strip's **outer (left) end**: the strip is right-anchored, so their arrival moves nothing else; they fade in (120 ms) |
| Render mode | **one** segment showing the active mode's icon, opening Unlit / Shaded / Toon (+ Ray traced where its backend gate is open, see *Render modes*; + Wireframe in the Editor workspace), then the two quality rows **Max Quality** / **Fast** (plan-591) | absent when the Visual settings are locked (`lockSettings` / `lockedTabs: ['visual']`) — the quality rows included. The trigger icon keeps showing the MODE: quality is a second axis and is deliberately not represented there |
| Camera | only the **occupied** bookmark slots (as numbers), then one `+` segment that saves the current view into the first free slot | the `+` disappears when all three slots are taken. Click / Enter restores, long-press / Shift+Enter overwrites (green flash). Global **1 / 2 / 3** restore, **Shift+1/2/3** save — not while typing, not in the asset editor (`cameraBookmarkKey`) |
| View | the eye (toggle HMI, **H**), the Display panel (only with groups or overlay categories), the overflow `⋯` | `⋯` holds VR / AR, First-Person View (**F**) and every row a plugin contributes through the **`view-overflow`** slot — Record video lives there. `⋯` disappears only when it has nothing at all to offer |

Below the mobile breakpoint (900 px) the tool row docks along the bottom edge and the search
button floats above it at the right; the strip then rises above the dock and steps left of
that button (`MOBILE_DOCK_CLEARANCE` / `MOBILE_SEARCH_CLEARANCE` in `TopBar.tsx`) — it used to
sit underneath both, invisible and unclickable. On a coarse pointer (tablet, panel PC) the
pill and every segment grow to the 44 px hit target.

**A plugin row in `⋯`:** register `{ slot: 'view-overflow', component, label }`; the component
renders an `ActionMenuRow` (exported from `action-group.tsx`) **directly**, without a wrapper
element — `MenuList` walks the DOM for the arrow keys. The row closes the menu itself
(`useActionDropdownClose`), so it behaves exactly like a built-in row. `label` names the row
in the `⋯` tooltip. `toolbar-button-trailing` still renders a legacy pill beside the strip.

Three building blocks make this work, all in `action-group.tsx`:

- **`ActionDropdownSegment`** — a segment that opens a menu **upwards** (the cluster sits at
  the lower edge). It is a non-modal `Popper` + `MenuList`, deliberately not a MUI `Menu`:
  `Menu` is a `Modal` and would cover its own trigger, which makes a shared trigger+paper
  hover zone impossible. Mouse hover opens after 150 ms and closes 250 ms after the pointer
  left **both** trigger and paper; click, Enter and Space do the same without hover (touch
  and keyboard have no hover at all). A click on a menu the hover dwell already opened
  **pins** it (and focuses the active row) instead of toggling it shut — the natural "rest,
  then click" used to close the menu the user had just watched appear. `Escape` is the only
  closing key inside the menu — the arrow keys belong to `MenuList` — and the focus only
  returns to the trigger after an `Escape`, never after a hover timeout or a click-away. The
  paper is the theme's Glass Floating tier with its blur (nothing overridden), carries no
  `box-shadow` (DESIGN.md §4), fades in over 100 ms and leaves at once, and applies
  `useUIZoom` itself, because portal content does not inherit the HMIShell scale.
- **`ActionMenuRow`** — one cell of the open menu. The menu is an **icon tower**: square
  cells exactly as large as the trigger it grows out of (`--rv-dropdown-cell`), no text in
  the cell. Name, shortcut key chip (mono) and — while a command refuses — its reason live
  in ONE tooltip to the left (`DropdownTipContext`: the mouse takes it over, keyboard focus
  claims it only when the focus is visible, so a click-open shows none). A refusing cell
  is `aria-disabled`, not MUI-`disabled`: that would set `pointer-events: none` and the
  reason tooltip could never appear; the click is refused in the handler. The reason is
  also announced via `aria-description`, never a native `title=`. `kind` sets the role:
  `radio` (render modes), `checkbox` (VR, FPV), `action` (Record video). Built-in rows wrap
  a command view (`useCommandView`), so enabled state, reason text and MCP afterglow come
  from the command layer exactly as for a flat segment.
- **Square segments.** An icon-only segment is a square (`aspect-ratio: 1`, 14px icon);
  a dropdown trigger stays square too and marks itself with a small corner wedge
  (`data-rv-caret`) instead of a caret next to the icon. Segments with text (the sim speed)
  keep their padding.
- **`withDividers(segments)`** — divider interpolation over an **already filtered** array.
  The segment producers (`useCameraSegments()`, `useFollowSegments()`) return flat arrays of
  only what is visible, so a conditional segment cannot leave a leading, doubled or missing
  divider behind. This is not a `children` walk on purpose: a component that returns `null`
  is still a truthy child, and a Fragment collapses its segments into one.
  **`withGroupDividers(groups)`** does the same one level up: hairlines inside a group, a
  brighter, inset `ActionGroupDivider` between groups, empty groups vanish with their seam.
  That is why the render mode and the overflow are hooks too (`useRenderModeSegment()`,
  `useViewOverflowSegment()`) — a component returning `null` would leave a seam behind.

**The trap worth remembering:** a collapsed dropdown has no rows in the DOM, and the MCP
choreography finds its buttons *by DOM selector*. Both the pre-choreography
(`prepareCommandChoreography` → `simulateButtonClick`, which scrolls, hovers and presses) and
the afterglow would silently fall away for an agent-driven mode switch. The collapsed trigger
therefore carries `data-rv-button-proxy="<key> <key> …"` for the keys it stands in for, and
the lookup in `button-sim-store.ts` asks for the original **first** and the proxy only as a
fallback — a single `querySelector('A, B')` would answer in document order, where the portaled
Popper stands after the toolbar and the trigger would win even with the menu open.
Whoever collapses UI has to check who SEARCHES for those elements.

### WebXR (VR/AR)
VR on Quest, Vision Pro, PCVR. AR with hit-test surface detection and model placement. Uses `setAnimationLoop` for XR frame callback. The VR/AR entry point now lives in the view cluster's overflow dropdown (see above), not as its own toolbar segment.

### Simulation Control (Play / Pause / Reset)

The TopBar SimController plugin exposes two buttons next to the existing tools:

- **Play / Pause toggle** — toggles the `'user'` pause reason via `viewer.setSimulationPaused('user', …)`. Pausing freezes every `onFixedUpdate` consumer (drives, transport, sources, sinks, LogicSteps). `onRender` keeps running so the scene stays interactive (camera, selection, gizmos).
- **Reset** — calls `viewer.resetSimulation()`, which clears all MUs, restarts the LogicSteps from their first step (reset to `Idle`, then started again like after a load) **and snaps every drive back to its authored `StartPosition`** (`RVDrive.reset()`). Only **signals** are intentionally left alone — blanket-resetting them would fight Live mode, so each component re-establishes the signals it owns in its `onReset` / `onStart` handler. See [doc-lifecycle.md](doc-lifecycle.md) §6.2.

Keyboard shortcuts (enabled by default, suppressed inside text inputs):

| Key       | Action                          |
|-----------|---------------------------------|
| `Space`   | Toggle Play / Pause             |
| `Shift+R` | Reset MUs + drives, restart LogicSteps |

#### Pause is a multi-reason set

Pause is a **set** of `string` reasons (not a counter): adding the same reason twice is one entry, and one release removes it. Multiple subsystems can hold different reasons simultaneously, and the simulation only resumes once the set is empty:

| Reason          | Holder                                       |
|-----------------|----------------------------------------------|
| `'user'`        | SimController Play/Pause button (+ shortcut) |
| `'layout-edit'` | Layout-Planner while the planner is active   |
| `'ar-placement'`| WebXR plugin while placing the model in AR   |

The Pause-Badge in the TopBar shows the active reasons live (`paused: user, layout-edit`) so it's easy to debug why the simulation is frozen.

#### Live mode

In Live mode, the WebSocket / MQTT / REST interface listeners **continue to write** into the `SignalStore` while the simulation is paused. Drives and components do not consume those values until the simulation resumes — the next `onFixedUpdate` tick picks up the **current** signal values, which means drives may visibly snap to a new target ("live snap") rather than gradually interpolating. This is intentional: it prevents the viewer from running on stale data after a long pause.

#### Dev-tools escape

If a plugin crashes mid-execution and leaks a pause reason, `viewer.clearPauseReasons(reason?)` is a manual override. Logs a `[SimControl]` warning. Use sparingly — the plugin's own `dispose()` should normally clean up its own reason.

#### MCP tools

When the MCP bridge is connected, the following tools are exposed:

| Tool                  | Purpose                                                    |
|-----------------------|------------------------------------------------------------|
| `web_sim_play_pause`  | Toggle or explicitly set the `'user'` reason                |
| `web_sim_reset`       | Clear MUs, restart LogicSteps, reset drives (`resetSimulation()`) |

## MU data - barcode / RFID tracking on the MU (plan-2328, V1 continuous)

Each logical MU carries its own JSON document, initialized from `MUData.Data` (JSON object text, default `"{}"`) on its template or pre-placed MU. Legacy `Fields` still define typed scalars (`Text`, `Int`, `Float`, `Bool`) and override matching top-level Data keys, reporting duplicates; loading never rewrites the authored text. Data stays on the user's computer in the local browser.

**Paths and APIs.** Paths use `order.items[0].id`, identifiers separated by dots, nonnegative array indices, and JSON-quoted keys such as `["key.with.dots"]`; the empty path addresses the whole document. Wildcards and the keys `__proto__`, `constructor`, `prototype` are forbidden. Scripts use `mu.data.get(path)`, `set(path, value)`, `has(path)` and `delete(path)` on an MU handle; values can be JSON scalars, objects or arrays. Reads return copies. A declared unset field reads as `undefined`; an unknown bare field name throws, while a missing nested path reads as `undefined`. MCP uses `mu.data`, `mu.data.set` and `mu.data.find` (see [MCP guide](webviewer.mcp.md#mu-data-documents)); plugins use [PluginContext.muData](doc-extending-webviewer.md#mu-data-facade).

**Storage.** Each document holds either canonical JSON text (sorted object keys, no whitespace) or its parsed value; reads and writes parse on demand and discard the text. A store snapshot serializes only documents in value form and discards the value, while store restore accepts trusted snapshot texts without parsing; this does not provide DES continuation.

**Limits and values.** The hard limits are 4096 canonical UTF-8 bytes per MU, depth 8, 256 array entries and 256 UTF-16 code units per string. Above 12 MiB of canonical text across all MUs, `mu-data-limit` warns and writes remain enabled. General value-shape errors use `mu-data-value`; legacy Fields keep their type checks.

**Changes and runtime declarations.** Each accepted write synchronously emits exactly one document notification `{id, path, changed, writer}`, including equal-value writes (`changed: false`); rejected writes preserve the document and emit nothing. The notification path is a segment array; deleting an array element reports its parent array path because following indices shift. Lazy engine integrations can call `declareMUDataField(handle, name, type, defaultValue, origin)` from `rv-mu-data-doc-access.ts` for runtime scalar fields without an MUData component: declarations apply to existing and future MUs, survive reset, count against the 32-field limit and the document byte limit, and identical declarations are idempotent; conflicting declarations are rejected with a problem. Import `rv-mu-data-doc-access.ts` only from code loaded on demand; startup code uses the existing `rv-mu-data-access.ts` seam and type-only imports.

**Display and stations.** `LabelPaths` (default `[]`) selects up to six ordered label paths in addition to legacy `ShowOnLabel` fields. Values use a short form: objects `{N keys}`, arrays `[N]`, missing values an em dash; path values longer than 24 Unicode characters are shortened with an ellipsis. The Inspector offers field and JSON views for `Data` and a list editor for `LabelPaths`; JSON editing uses the shared `RvJsonEditor` with Monaco loaded on demand and a text fallback, while live clone data is read-only. In the Data Fields view, non-empty lists of scalar-valued objects show a compact table with **Add row** and row removal. New rows copy the last row's keys with empty values of the same type; empty lists show a read-only summary for editing in JSON view; all changes stay in the draft until **Apply Data**. `MUDataWriter.Field` and `BarcodeReader.Field` accept nonempty paths such as `order.qty`, `order.items[0].id` or `order`. The inspector offers legacy Fields names and Data paths, while allowing validated free input. These components run locally in the browser, without a cloud service; MU data stays with the user.

**Station types and sources.** The lazy runtime helper `resolveWriteKind` (`rv-mu-data-write-kind.ts`) is shared with the inspector: legacy Fields type, then the existing value (Bool, Text, Json for objects/lists, Float for numbers), otherwise unknown. Scene templates must agree for the inspector to infer a type. For `Source = Signal`, the writer uses `ValueInt`, `ValueFloat`, `ValueBool` or `ValueText`; Json also uses `ValueText`. A Float kind inferred from an existing number reads `ValueInt` if it is bound and `ValueFloat` is not; both bound uses `ValueFloat`. A legacy Float field still requires `ValueFloat`. Unknown targets require exactly one bound Value slot, otherwise `mu-data-writer-ambiguous` refuses the write. `TextAs` (Text by default, or Json) interprets an unknown Constant or ValueText target; a known target type wins. Constant uses the same parser and type-specific editor as runtime, including the shared JSON editor. Counter writes whole numbers, or decimal text to Text targets; Pattern substitutes `{counter}`; SimTime writes simulation seconds at the trigger. `PluginContext.simulationTime` exposes that same clock, never wall time. Counter and Pattern advance only after success.

**Reader outputs and JSON transport.** A numeric value publishes DataFloat; an integer also publishes DataInt. Bool uses DataBool, text uses DataText, and objects/lists use DataText as canonical JSON with sorted keys and no whitespace. A successful read resets every other Data slot to its neutral value (DataText empty, DataInt/DataFloat zero, DataBool false) only when the previous successful read used the same configured path; only changed data outputs are written. Reapply clears the remembered path and text while preserving numeric/Bool outputs, so reading a different Field retains the other typed results. Reset clears the remembered path and all outputs; dispose runs that reset too. On NoRead, DataText is empty and numeric/Bool outputs retain their previous values; the last successful path remains remembered. Missing or null paths produce NoRead without a configuration problem. The inspector shows matching unbound slots and always preserves bound slots: legacy Fields declared Float shows DataFloat only; declared Int and numbers inferred only from a value show both DataInt and DataFloat. Unknown writer targets show all slots with "Bind exactly one value signal". JSON carried by ValueText or DataText must be strictly shorter than the effective signal MaxLength (default/hard upper bound 4096 UTF-16 units). A value at or above that boundary is rejected with `mu-data-subtree-too-long`; a reader reports NoRead and publishes no partial JSON. This protects against an upstream signal already truncating JSON. Plain scalar text keeps the existing 256-unit MU limit and signal truncation rules. In ST, bind a STRING of sufficient length to the text signal; no special MU-data ST blocks are required.

**Missing paths and configuration edits.** A writer creates missing keys and intermediate containers, with list append but no gaps. This changes the previous `mu-data-unknown-field` behaviour of the writer; the legacy single-field script API remains strict. Failed writes preserve the document. Paths are parsed in `reapplyConfig`, never each tick: runtime code changing Field must call reapplyConfig before the new path takes effect. Inspector edits, Undo and Redo use the normal reapply lifecycle.

**Sensor boundary.** A station (`BarcodeReader`, `MUDataWriter`, and the `MUSwitcher`) takes its sensor only from the same node or from an explicit `Sensor` reference, never as logic across station boundaries (signals 4; node-identity 4, 8). `findSameNodeSensor` / `resolveStationSensor` (`rv-same-node-sensor.ts`) decide in three cases: empty authored reference = the sensor on the own node; set and resolved = that sensor; set but unresolved (missing, ambiguous, pending placement) = no sensor and the problem `mu-data-no-sensor`, never the sensor on the own node. The authored value is read from `node.userData.realvirtual.<Type>.Sensor`, because the resolver writes `null` into the instance in both the empty and the unresolved case. A late sensor or a late-resolving reference binds through `reapplyConfig` / `onSceneReady`. `muData.clearSelfSensorReferences` (document edit, one undo step, macro line) clears references that point at the sensor on the own node.
`BarcodeReader.ReaderKind` labels the reader as `Barcode` (default), `DataMatrix` or `RFID`; it changes no other fields or runtime behaviour.

**MU data in DES.** Documents participate in DES snapshots as `mu.data` v1; Reader/Writer station execution remains behind the test switch. A snapshot stores pending material, presences, evaluated inputs, reader/writer state and RNG ownership; pulse-round buffers are transient and close the snapshot gate until evaluation finishes. A settle overflow discards buffered signal batches but retains material in sequence order for the next wake, including across restore.

Unbound direct slots are restored silently from their last evaluated values, without applying a setter or notifying listeners. Direct changes are not ordered against material events or signal batches; values changed after the last evaluation are outside that saved history (LOP #576).

DES station snapshots require the same prepared read inventory as the target world. A rebind with pending batches can retain previous signal names, so restoring that snapshot into a world with a different inventory is rejected explicitly as a fail-safe; the running simulation loses no batches.

**Architecture.** The core knows only `src/core/engine/rv-mu-lifecycle-hooks.ts` (`emitLogicalSpawn` / `emitLogicalConsume` / `emitSimReset`; no-op without installed hooks). It is called from `RVSource.spawn/spawnMU/despawnMU` and `RVTransportManager.registerPreplaced/removeMU/vanish removal/reset` and carries a per-MU consume latch, so a promotion (instanced to clone, same engine MU id) or a pool release never consumes. The feature `mu-data` (`src/features/mu-data.register.ts`, activated by `component:MUData`, `component:MUDataWriter`, `component:BarcodeReader`, `command:mu.data*`) loads `mu-data.body.ts` on demand: `MUDataStore` (keyed by engine MU id), the components, the label pool and the inspector section. The pure type rules live in `rv-mu-data-types.ts` (shared with the struct editor); `bundle-eager-imports.node.test.ts` proves the store and the body are unreachable from startup.

**State machine.** Writer: trigger = `TriggerOnEnter` with the MU of the enter event (not `occupiedMU`) or a rising edge of `Trigger` (reapply after reset/reconnect is not an edge) with the sensor's occupant; writes immediately, the counter advances only on success, `Written` pulses one tick. Reader: `Idle` -> `Reading` (`Busy`=1 for `ReadTime` of simulation time, the no-read draw is taken at the trigger from the seeded `noread` RNG stream, triggers are ignored) -> `ReadOK` or `NoRead` (target left the sensor, field missing, or draw hit); results stay until the next trigger.

**DES limits.** MU data documents participate in DES runs; product readers and writers remain inactive and report `mu-data-des-stations-unsupported`. The internal test switch enables their DES host without adding a command, setting or UI. Stations bind through `arrivalComponentKeyFor`, which shares the nearest-component lookup with `componentKeyFor` but returns null for `des.arrivalAt: 'none'`. A test-enabled station whose own node or explicitly referenced sensor has no DES component with an arrival point reports `mu-data-des-no-component` (warning, attached to the station). An unresolved authored sensor reports `mu-data-no-sensor` instead; neither case falls back to another station. The DES host retires its finding on reset, successful rebind and run/model/feature teardown. Station snapshot continuation follows separately. There is no multiuser data sync (a follower runs no writer or reader); the inspector supports clone MUs and instanced MUs show the label.

## Report a problem

Click the bug icon at the bottom of the ActivityBar, or **Report a problem or suggest an improvement** in the mobile
**⋮** menu. A dot indicates new diagnostic errors since the diagnostics dialog was last opened.
CONNECT's tray entry can open the same dialog through `?report-problem=1`.

With a CONNECT version advertising `capabilities.diagSend: true`, choose the last **5, 15, 30 or
60 minutes** and describe the problem in up to **2000 characters**. CONNECT prepares an immutable
snapshot containing the note. The preview shows the filtered log's scope: browser tabs,
time window, lines and dropped lines. Preview, **Save file** and sending refer to that snapshot.
Changing the note or time window creates a new preview and clears consent. A snapshot expires
after 15 minutes; use **Refresh preview** and give consent again.

With `capabilities.diagSuggest: true`, the same dialog offers **Report a problem** and
**Suggest an improvement**. The title and note label follow this choice: **What happened?**
or **What would you like to see improved?** A suggestion requires a non-empty note; both types
require a valid e-mail address and explicit consent. Suggestions do not include a log by default.
The **Include diagnostic log** checkbox starts checked for a problem and unchecked for a
suggestion; changing the type resets it to that default. It can be changed for either type.
Changing the type or checkbox discards the snapshot and consent, aborts any pending snapshot
request and ignores late responses. Without `diagSuggest`, the dialog and snapshot request
remain compatible with older CONNECT versions: no type selector, log checkbox or new fields.

With a log included, before preparing the snapshot, the viewer waits up to five seconds for CONNECT to acknowledge
the queued browser entries. If this does not complete, the scope warns that the newest browser
entries may be missing. Snapshot and file requests time out after 20 seconds; consent and send
requests each time out after 60 seconds. The controls become usable again, any existing preview
is kept, and another attempt requires a user action.

With a log, the report contains node and signal names, warning/error messages and state
snapshots with model names and counts, no geometry. Isolated numbers in error messages may
remain. The optional prefilled licence ID is included. Stored by realvirtual for 90 days, then deleted.
Without a log, only the note, e-mail address and version numbers are sent: `log.ndjson` and the
preview are empty, the scope counts are zero, and machine details and model data are omitted.
The licence field is hidden and no licence ID is sent. The time-window controls are disabled;
the browser flush and its missing-entries warning are skipped. The content and consent text
describe the selected contents. The viewer runs locally, only the report itself is sent to realvirtual.

Consent starts unchecked. After reviewing the preview, check the consent box and click
**Send to realvirtual support**. Only this click requests CONNECT's short-lived, single-use
consent nonce and sends the report. Nothing sends automatically or through an agent, command,
MCP tool or macro, and failed uploads are never retried automatically. On success, copy the
ticket number for support. A rate-limit message states when to try again; a missing licence or
community registration token requires activation or registration in CONNECT. **Save file**
remains available when the portal cannot accept a report.
If an older support server cannot accept suggestions, the dialog says
**Suggestions are not available yet on this server**; problem reports remain available.

Older CONNECT versions and hosted viewers without same-origin CONNECT offer **Save file** and
the instruction **Send the file to professional@realvirtual.io**. **Save file** remains visible
for both types and saves the frozen ZIP, including a suggestion's note and version without a log.
A failed snapshot download keeps the same preview for a manual retry. With a log included,
the existing fallback creates a local diagnostics export when no valid snapshot is available
(for example, after expiry or with an invalid e-mail address). Without a log, **Save file**
never creates a local log export: it requests a fresh snapshot and saves that ZIP, or shows
the request error. An expired preview can also be renewed with **Refresh preview** and new consent.
The existing **Settings → Help & diagnostics → Save diagnostics…** route
continues to provide the save-only dialog.

## Context-Sensitive Help

One help button sits at the bottom of the ActivityBar (plus <kbd>F1</kbd>). It opens the
documentation page that matches the current application state in a **new browser tab**. There
is no in-app documentation viewer and no iframe.

### How the target is derived

The context is **derived at call time, never mirrored**. The signals that decide it are already
reactive and already owned by someone, so there is no second store to keep in sync and nothing
that can be left behind:

| Rank | Source | Read from |
|------|--------|-----------|
| 40 | Plugin contribution | `help-topic-registry.ts` |
| 30 | Most recently opened window | `viewer.leftPanelManager` → `snapshot.lastOpenedSide` |
| 20 | Active workspace mode | `viewer.modes.activeMode` |
| 0 | Fallback | documentation root |

`deriveHelpTopic(input)` is a pure function; `readHelpContextInput(viewer)` collects the triple
from the viewer. Both are in `src/core/hmi/help-context.ts`.

Because left and right panels can be open simultaneously, "the active panel" does not exist.
`LeftPanelManager` therefore carries `lastOpenedSide` in its snapshot — the side whose window
was opened last, re-derived on close and on restore, and deliberately **not persisted**
(session state, not a setting).

Nothing is ever a dead end: an unknown panel id or mode falls through to the next rank and
finally to the documentation root.

### Files

| File | Contents |
|------|----------|
| `src/core/hmi/help-topics.ts` | Topic tables (panel → slug, mode → slug), labels, and `KNOWN_DOC_SLUGS` — an offline sitemap snapshot the tests check every slug against |
| `src/core/hmi/help-context.ts` | `deriveHelpTopic`, `readHelpContextInput`, `openCurrentHelp`, `useHelpTopic`, `useHelpShortcut` |
| `src/core/hmi/help-url.ts` | `buildHelpUrl` (slash normalisation, anchor, scheme validation through the engine helper) |
| `src/core/engine/rv-external-url.ts` | Shared `isSafeExternalUrl` / `isSafeHttpUrl` validation and synchronous `openExternal` |
| `src/core/hmi/help-topic-registry.ts` | Plugin contributions — see `doc-extending-webviewer.md` |

`openCurrentHelp(viewer)` is the single entry point: the click handler and the <kbd>F1</kbd>
listener both call exactly it, so they cannot diverge and a configured base URL cannot apply to
only one of them. It is **strictly synchronous** all the way to `window.open(url, '_blank',
'noopener,noreferrer')` — an `await` in that path would let popup blockers swallow the tab.

> Not to be confused with `DOC_BASE_URL` in `tooltip/MetadataTooltipContent.tsx`. That constant
> resolves relative links out of Unity `RuntimeMetadata` (customer content on
> `doc.realvirtual.io`) and is a separate concern.

### Keyboard and visibility

<kbd>F1</kbd> is registered on the app shell, not on the button, so it keeps working in FPV
where the ActivityBar is hidden. It obeys the same `help` visibility rule as the button —
in a kiosk deployment both are gone, and the key does **not** call `preventDefault()` there, so
the browser's own F1 handling stays untouched. The same applies while the caret is in an input,
textarea or contenteditable.

Default rule: `{ hiddenIn: ['kiosk'] }`, overridable per deployment through
`ui.visibilityOverrides['help']` (see *Context Visibility Overrides*). The base URL is
configured separately via `docs.baseUrl` (see `doc-deploy.md`).

On mobile the entry appears in the "⋮" overflow menu instead of the bar. In the CONNECT embed
shell it is part of the activity-bar allowlist.

## Signal Chips & Interaction Model

`SignalBadge` (`src/core/hmi/rv-signal-badge.tsx`) is the single signal chip component used everywhere a signal appears — the hierarchy browser, the property inspector, the CONNECT panel, the signal-bind popover and the signal search overlay.

### Display variants

Three normalized variants control how much a chip shows:

| Variant    | Renders                                | Example                    |
|------------|----------------------------------------|----------------------------|
| `full`     | Name (dot notation) + type + value     | `Conveyor.Start OutBool ●` |
| `standard` | Name + value                           | `Conveyor.Start ●`         |
| `minimal`  | I/O direction letter + value           | `O ●`                      |

The global default lives in the persisted signal-display store (Settings ▸ Interfaces ▸ Signal chips). Any `SignalBadge` usage may override it with the optional `variant` prop — the prop wins over the global setting. The label itself is built by the pure `buildChipLabel(variant, parts)` helper.

**Chip width (plan-422).** Names are no longer cut to a character count. `buildChipLabelParts()` splits the label into an elidable `name` and a fixed `tail` (type + value); the chip lets the name shrink with a CSS ellipsis against the real column width while the reading keeps its size, and the whole label sits in the chip's `title`. A 24-character cap in a popover column wide enough for the full name was how "PLC_ExitConveyorRun" reached users as "PLC_ExitCon…". `SIGNAL_CHIP_NAME_MAX` is still exported for surfaces measured in characters rather than pixels — the 3D badges are not one of them, they are icon sprites and never drew the name.

### Interaction model

The chip interactions are strictly separated:

| Gesture                  | Effect |
|--------------------------|--------|
| **Hover**                | Interactive tooltip: full name, direction · type · value, address · source, originating CONNECT interface (resolved via signal membership in the CONNECT snapshot), comment, and **all** component bindings (max 8 rows + "+N more"). Every binding row is clickable and navigates to the bound component; clicking the tooltip title navigates to the signal node itself. |
| **Click**                | Force (pin) the signal — bool chips toggle, numeric chips open the force-value popover. Gated by the force confirmation. |
| **Drag** (no modifier)   | Start a signal drag to create a link. A ghost chip follows the cursor; `Esc` or releasing without a target cancels. |
| **Shift+Drag**           | The same drag, kept as an explicit gesture. |
| **Touch: long press**    | Arms the drag (500 ms). Moving before it elapses stays a scroll; a tap is a normal click. |

**Shift is no longer required (plan-422 F6).** The state machine already told a press from a drag by MOVEMENT, so a plain pointerdown arms too and the release decides: under the 4 px threshold it is the ordinary force click, past it a drag. The one thing that had to change is the trailing click — a Shift+Click has never forced and is still swallowed, while a plain press must reach the chip. That is `armSignalDrag(..., { clickOnRelease: true })`. A completed drag always suppresses the click, so a drag never forces the signal it started from.

While a drag is in progress all signal tooltips are suppressed globally.

### 3D link badges — hover card

Hovering a 3D link badge (the plug sprites shown in signal link mode) opens a card naming **which element** the plug belongs to plus one line per slot with its binding state (`SignalBadgeTooltipContent`, driven by `BadgeTooltipController`). Badges are auxiliary raycast targets owned by the node they sit on, so a hover reports that owner; the badge is recognised through the hit mesh (`badgeRootOf`), which is why this is a separate controller from `GenericTooltipController` — otherwise a badge hover would show the drive/lamp card of the object behind it. The card is suppressed during a drag, where the drop overlay already names the candidate.

### Drag & drop signal linking

The drag state machine lives in `src/core/hmi/signal-drag-store.ts` (`idle → armed → dragging → drop/cancel`); the `SignalDragPayload` carries `name`, `direction`, `plcType`, `address`, `comment`, `source`, the provider identity (`interfaceId`, and `topic` for MQTT) and a **required** `origin: 'connect' | 'internal'`, so drop targets validate without a store roundtrip. `origin` is what tells an internal model signal (which deliberately has no `interfaceId`) apart from a CONNECT signal that lost its provider. Drag sources are every signal chip and the whole signal rows of the CONNECT panel list. Drop targets register their DOM elements in `src/core/hmi/signal-drop-target.ts`; the drop is resolved centrally at pointerup with `elementFromPoint` plus a rect-union fallback per target (a slot row spanning several grid cells accepts drops across its whole band — portals and MUI popovers cannot swallow the hit). Hovering a target shows green (accepted) or red (type/direction mismatch — the drop is ignored) feedback.

Drop targets:

- **Signal slot rows** — the inline Property-Inspector rows AND the signal-bind popover rows (both `SignalSlotRow`): dropping a CONNECT signal onto a slot row creates the mapping through the same code path as the picker (type/direction validated by `slotAcceptsSignal` in `src/plugins/signal-bind/drop-accept.ts`).
- **3D scene** — dragging over a placed element with bindable slots auto-opens its signal-bind popover (debounced ~250 ms, `src/plugins/signal-bind/scene-drag-open.ts`), so the drop can land directly on a slot row. Leaving the element without dropping closes the auto-opened popover again. Requires the planner signal-linking feature (`signalBindingManager`).

### Inspector object references (plan-2712 P1)

Schema-targeted object references use the shared chip editor. Each chip shows its
component type and target name. Click the name to select and reveal the target;
hover highlights it in 3D after 80 ms. Targets inside placements include a breadcrumb.
The unlink button removes one reference. An empty field offers reference search;
the search combobox supports arrows, Home/End, Enter and Escape. A sole candidate
is offered as **Use <name>** and is written only when activated. Ambiguous choices
remain visible with their refusal reason. **All nodes…** is offered only for node targets.

Chips distinguish **resolved**, **pending**, **disabled** (a switched-off placement)
and **missing**. Non-resolved states have an icon and text; displaying them never
changes the stored reference. Ordered lists retain ordinals and Up/Down buttons;
Alt+Up/Down reorders the focused chip and announces its new position. Missing
entries remain in their authored order until explicitly moved or removed.

Each inspector action runs the existing `component.setFields` command, or
`editor.setField` in the asset editor, with one undo step. A refused edit leaves
the value unchanged and shows the reason at the field. Read-only and variant
restrictions apply to search, unlink and keyboard edits. Search belongs to the
opening document, node, component and field and closes when that origin changes.
The exploded-view dialog keeps these edits in its local draft until confirmation.

This applies to fields already routed through `ReferencePickerRow`, including
observational signal references, arrays and reference subfields in struct lists.
Signal slots, references without declared targets, and custom list renderers keep
their established routes. Hierarchy drag, the 3D pipette and new reverse references
are deferred to later phases.

### Signal cross-reference — "Used by" (plan-566)

Every signal can say where it is used. `viewer.signalUsage` (`src/core/engine/rv-signal-usage-index.ts`) indexes six kinds of usage, grouped in this order: **Components** (a schema signal slot, a reference field whose rv-ODT target is a signal, a `ComponentReference` whose wire type names a PLC signal, or the fixed string fields `WebSensor.SignalBool` / `SignalInt` and `ConnectSignal`), **Logic steps**, **PLC** (ST program lines with `declaration` / `read` / `write` / `read-write`, read from the current `PLCProgram.Code` of every program through the public `PlcRuntime.getSignalUsages()` seam), **Operator panel** (each element of a `WebOperatorPanel` config), **Bindings** (the binding inventory, orphaned links included) and **CONNECT bridges** (1:1 mappings by source and destination, mirror rules by pattern). References resolve in the scope of the node that carries them, exactly like the runtime (`NodeRegistry.resolveSignalReference`), so placements never see each other's signals; an unresolved reference stays in the list, marked.

Where it shows: a **Used by (N)** block in the Property Inspector of a selected signal node; a small count chip on every signal row of the Hierarchy and of the CONNECT signal list that opens the same list in a popover (also for process-image signals without a scene node); a "Used by N" line in the signal chip's tooltip; and the MCP tool `web_query("signal.usage", {name})`. A click jumps to the place: the node (hierarchy + inspector), the PLC editor at the line (only while the PLC plugin registers its `PlcNavigation`), or the CONNECT panel at the bridge row. A name two signal nodes share is flagged and grouped by signal path.

The index is built lazily by the first reader and only invalidated — never rebuilt — by model load / clear, placements, editor structure and field changes, every committed SceneStore op (undo / redo included), binding changes, operator panels, CONNECT bridge changes and the PLC editor's dirty flag; nothing runs per frame.

## Remove and move workpiece carriers in Commissioning (plan-567)

In the **Commissioning** workspace a carrier (MU) can be taken off the line or set somewhere else by hand, while the simulation runs or is paused (`src/plugins/mu-interaction-plugin.ts`, engine `src/core/engine/rv-mu-manipulation.ts`):

- **Remove** — select a carrier and press **Delete**, or right-click it › **Remove workpiece carrier**. The carrier goes together with every part riding on it (a click on a part addresses its carrier); several selected carriers ask for a confirmation. Connection holds (StopOnExit, belt-stop refcount included) are released, script-station ledgers forget the carrier, and sensors and zones are re-evaluated at once — a paused line shows the freed sensor and writes its signal immediately (`RVTransportManager.refreshDetection()`). There is no undo: an authored (pre-placed) carrier comes back on the next simulation reset, workspace switch or model reload.
- **Move** — drag a carrier: it follows the pointer over the tops of the transport surfaces, the outline is green where it can be dropped and red where the spot is occupied or there is no surface; release drops it (collider bottom on the surface top, rotation kept), **Esc** cancels and restores pose, parent, surface state and a GripTarget it sat on. While dragged the carrier is held with owner `'user'`.
- **Not available** for pooled (instanced) carriers, physics-owned carriers, carriers held by a gripper, a zone or a station (move only), in the DES kernel and in a multiuser client session — the context menu and the drag hint name the reason.
- **MCP**: `web_mu_delete(id)` and `web_mu_move(id, x, y, z, surface?)` are views of the same commands (`mu.delete` / `mu.move`); the ids come from `web_query("transport.status", {})` (`mus[].id`).
- **Ray drag** (plan-2215 Phase 7): `startDragFromRay(mu, origin, direction)` / `updateDragFromRay(origin, direction)` take the carrier with a world-space ray (the flystick bridge); `finishDrag()` / `abortDrag()` end it. The pointer variants turn the screen position into a ray and run the same drag step, so both inputs behave identically. Only one drag runs at a time; pointer events never end a ray drag.

## Operator Panel Config Editor (plan-555)

In the Property Inspector, `WebOperatorPanel` › **Config** is a JSON editor on mouse and
keyboard devices (Monaco, the same editor as the script and PLC editors, loaded on first use):

- **Apply** with **Ctrl+Enter** (Cmd+Enter on macOS) or by clicking outside the field. Text
  that is not JSON is never applied — the list under the field says why ("Not applied — fix
  the JSON first."). One apply is one undo step.
- **Completion**: property names and the allowed values (`capColor`, lamp `color`,
  `variant`, `tone`, `icon`) from the panel schema; inside any `"signal": "…"` — also in
  `flashWhen`, `when`, `all`, `any`, `not` — the signals of the loaded model. Hovering a
  signal shows its value, address and comment (and its type when the model knows it).
- **Snippets** at an element position of `buttons`, `selectors`, `estops`, `stackLight`,
  `status` and `chips` (Ctrl+Space).
- **Problems** are underlined where they are (e.g. `buttons[0].signal 'BT9' not found in
  model`); the list under the field stays.
- **Expand editor** (icon at the right) opens a large movable window on the same text.
- If the stored config changes while you are editing (undo, an MCP write), your text stays
  and a hint offers **Ctrl+Enter** (overwrite) or **Escape** (reload the stored config).
- Text that was not applied when you select another node is kept and comes back as
  **Unapplied draft restored** when you return (for the session).
- On **touch devices** the field stays the plain text field; the dev flag
  `rv-webviewer-json-editor` = `0` forces it everywhere (`doc-web-debugging.md`).

## Typed Connections

Typed, directed connections link two components logically — persisted in the rv-ODT `Connections` block (`connections` edge list + `connectionTypes` signatures, `schema/v1/rv-odt.json` section 7g), so a GLB is self-describing. A connection is a named **bidirectional call**: the source invokes the target with request parameters; the target answers — usually deferred through a reply handle — with response parameters. Edges are 1:n capable (several edges may share a source or a target).

Two type categories share one storage / drag / inspector / cable mechanism:

| | Built-in (engine-semantic) | User-defined |
|---|---|---|
| Example | `StopOnExit` | `QualityCheck`, … |
| Signature | in code (`registerBuiltinConnectionType`) | data in `connectionTypes` (request/response parameter schemas) |
| Receive | `onArrival(mu)` | `onRequest(topic, params, reply)` |
| Answer | `mu.release()` | `reply(response)` (deferred, exactly once) |

**StopOnExit** builds a work station without code on the conveyor side: connect a sensor (source) to a station script (target). An MU reaching the sensor is stopped — the **transport surface decides how** via its `Accumulate` flag: on an accumulating surface the single MU is held (owner tag `heldBy: 'connection'`, the belt keeps running, following MUs accumulate); on a non-accumulating surface — or for instanced MUs (`useInstancing`), which have no per-instance hold — the surface's **drive is stopped** (note: a drive shared across several surfaces halts the whole line). The station script receives `onArrival(mu)`, processes (`self.in(ProcessTime, 'done', mu)`) and frees the MU with `mu.release()`.

Runtime pieces:

- `src/core/engine/rv-connection-registry.ts` — edge/type model, adjacency index, request/reply dispatch (re-entrancy-guarded), parameter validation.
- `src/core/engine/rv-connection-hold.ts` — the MU hold controller (single-MU hold vs. belt stop, per-drive refcount).
- `src/plugins/connection-system-plugin.ts` — loads the `Connections` extras block, applies edit-op edges on `scene-loaded`, dispatches StopOnExit from sensor `component-event`s and couples holds/reply handles to `simulation-reset`.
- `src/plugins/connection-gizmo-plugin.ts` — optional cable layer: one `link-line` gizmo per resolvable edge, colored by type, endpoints tracked per frame without geometry rebuilds. Toggleable via the Display panel's `Connections` overlay category.

Editing: the Property Inspector's **Connections** section lists in/out edges as chips (click navigates to the other end), offers typed per-edge config fields, an add form, a drag handle (drag onto another node in the 3D scene to connect) and the connection-type editor. All edits are ops (`addConnection` / `removeConnection` / `setConnectionType`) — undoable and draft-autosaved. GLBs without a `Connections` block load unchanged.

## USD Button and Live Link to Isaac Sim (plan-637)

The **USD** button in the left tool bar (also in the editor and the planner) groups
*Export USD…*, *Import USD…* (both need the commercial USD providers of plan-764 and are
disabled without them) and **Sync to Isaac Sim**: the running simulation is transferred
into NVIDIA Isaac Sim with one click, after which every axis and every workpiece moves
there live (default 30 Hz, 10–60 Hz adjustable). Display happens only in Isaac Sim; nothing
streams back. The viewer connects directly to the Kit extension `realvirtual.livesync` on
`ws://127.0.0.1:8775` (default since extension 0.2.1; was 8765. Same PC, token from the extension's panel) — no CONNECT, no Nucleus.
Another program on the port is detected (plain-HTTP probe `GET /realvirtual-livesync`) and stops the retries with a clear message;
change the port on both sides (USD ▸ ⚙ and `/exts/realvirtual.livesync/port`).
A pill next to the simulation controls shows the state and the effective rate. Setup:
`integrations/omniverse-kit/README.md`; architecture and protocol:
`doc-extending-webviewer.md` § *USD live link to Isaac Sim*.

## Unified CAD Import

The Commercial feature `simready-editor-import` (stable since 2026-12-12) adds an Editor-only SimReady tab
behind `simready.editorImport`. Its separate picker uses the core library cards,
search and vendor filters; double-click, Enter and the Import button all dispatch
`editor.importSimReady {dataset, commit, asset}`. The command validates the pinned
40-character commit and CC-BY-4.0 index entry, reuses `importSimReadyAsset()` for the
project copy and attribution, then imports those bytes into the current document
as one undo step. The picker displays progress and cancellation without using the
Unified Import job store. Long-running MCP calls use the existing registry job
mechanism (`timeoutMs: 600000`, `cancellable: true`).
UI and MCP submit identical pinned arguments. Per the main agent's clarification
(2026-12-04), only MCP calls are recorded by the existing macro recorder; UI
recording is outside plan-2632.

The `simready` CAD provider reads the project copy first, including offline. Only
a missing copy allows CONNECT conversion. Its versioned op origin includes the
converter build; a different build is refused before caching or attaching geometry.
The private `asset-attribution` feature activates on `component:AssetAttribution`
and supplies read-only fields. Community retains the raw extras; LICENSE.md and
DocumentInfo keep the attribution as readable text too.

`AssetDocument.importCad()` constructs `rv_extras` components immediately (plan-2632),
using the same subtree initialization as restored editor content: await component
features, register nodes and IDs, initialize components and references, then rebuild
LogicSteps. Undo/redo and draft replay retain the import's ID map. Simulation remains
gated in authoring mode. `AssetAttribution` is a read-only metadata component whose
credit, license, source, revision and change notice survive save/reload and copying.

Import providers may publish a selection with `ctx.setInput()` and call `ctx.submit()`.
The dialog's Import button and `submit()` dispatch a provider's optional
`command(input)` through the command registry; providers without it use the existing
import job. An optional versioned `EditorImportCadOptions.origin` is persisted in the
import op and passed as the third `retessellate(cadlink, context, origin)` argument on
a cache miss. Older ops omit it and retain their existing rebuild path.

All geometry sources are imported through one entry point: the **Import** button (left tool toolbar, available in every workspace mode) opens the Unified Import Dialog. The deep link `?doc=new&mode=editor` opens the same dialog automatically on top of a freshly minted document (see *Workspace modes* above). Its tabs come dynamically from the import provider registry (`viewer.importProviders`):

| Provider | Source | Build |
|----------|--------|-------|
| GLB File | local `.glb` file(s) | core (public) |
| STEP | local `.step`/`.stp` via occt WASM (browser-local, no upload) | private |
| SolidWorks / Parasolid / NX | local `.sldprt`, `.sldasm` (+ part files or a ZIP), `.x_t`, `.x_b`, NX `.prt` — rv-xt (compiled wasm, `rv_xt_sw.wasm` / `rv_xt_nx.wasm`) writes STEP, which goes to the STEP provider through the registry (`route: 'browser'`); or `POST /cad/xt-to-glb` on CONNECT (plan-2629) | private, **beta** (`xt-import`, loads with the Editor mode) |
| DXF | local `.dxf` (ASCII, R12–R2018) — AutoCAD drawings, clean-room parser | private |
| Asset Manager | Unity Cloud Asset Manager (shared connections with the Library panel) | private |
| Onshape | Onshape cloud (registry entry point reserved) | private |
| AutomationML | local `.aml` **folder** (or a single `.amlx`) — CAEX topology + referenced COLLADA | private, **internal only** |

The dialog makes the target explicit ("Import as"):

- **Add to current scene** (default) — additive: the result is placed as a layout component through `viewer.importObject()`. The placement is recorded in the scene op log (undo/redo, autosave) and the imported geometry is written into the active project's `library/imports/` as a regular library asset, so it reloads like any catalog item. Without a writable project open the import still works but a warning marks it as non-persistent. The "Auto-align to floor" checkbox controls the AABB pivot/floor alignment — uncheck it for multi-part CAD assemblies that must keep their CAD origin.
- **Open as new scene** — replace: loads the result as a new model (clears the current scene), identical to opening a model from the selector.

Providers report availability reactively (`ready` / `needs-setup` / `connecting`); a provider that needs a login or credentials shows a setup hint instead of its form. Errors and partial results (e.g. 3 of 5 files converted) are listed in the dialog — nothing fails silently. See `doc-extending-webviewer.md` §21 for writing your own provider.

**No Draco at import (2026-11-06).** No import path writes `KHR_draco_mesh_compression`: the STEP
route through CONNECT passes `--no-draco` to `rv-step-convert` (whose own default is still Draco on),
JT and SimReady/USD converters have no Draco output, and the browser routes build plain geometry.
Draco quantises positions on each primitive's own bounding box, so the primitives of one part (split
by face colour) land on different grids and their shared seams crack (measured up to 0.019 mm on a
330 mm part, growing with part size). That loss is saved into the project, while the size gain ends
at the loopback hop — saved documents carry no Draco anyway — and `weldImportedGlb` skips Draco
primitives. Compression belongs to delivery/export (meshopt, or one shared quantisation grid), never
to import. Reading Draco GLBs (`DRACOLoader` in `rv-glb-parse.ts`) stays supported. Details and the
measurement: `realvirtual-Connect~/doc-connect.md` § *Why no Draco*.

**Closed-mesh weld at import (plan-783).** Tessellated CAD arrives as open meshes: the converter
writes one vertex block per face or colour, so a part whose faces carry a second colour is one glTF
mesh with several primitives whose seams do not share positions. **Exact B-Rep imports in the asset editor only** (a .stp/.step source, or an import item that declares `closedWeld` — SolidWorks / Parasolid / NX, plan-2629 D16, and IGES, plan-2636; File-tab option
**Close meshes** per format, or the fallback dialog checkbox **Close meshes**, default on and remembered in `rv.import.closeMeshes`; the STEP canvas drop
follows the same value; `editor.importCad` argument `closeMeshes`, which welds every source whose `CadImportResult` declares
`closedWeld` — STEP, IGES, SolidWorks / Parasolid / NX, plan-2636 F4) run a closed-mesh weld after the lossless one: per glTF mesh (meshes that
draw the same accessors are welded once), open-edge positions of all primitives within 0.01 mm in
world space are made bit-identical, T-junctions are split (attributes interpolated) and degenerate
triangles dropped. Interior vertices never move; primitive count, order, materials, attribute sets,
nodes and names stay. The kernel is the public AGPL Rust crate `native/rv-mesh-weld`, checked in as
`src/core/import/rv_mesh_weld.wasm` and run in a worker (`rv-mesh-weld-client.ts`, loaded on demand).

- **One decision point:** `weldCadImport` (`rv-import-weld.ts`). `CADLink.CloseMeshes` is the request
  on the way in (> 0) and the outcome on the way out: the algorithm version applied, or **0** when the
  weld fell back. Every non-STEP import (GLB, FBX, USD, JT, DXF, the object sink in the HMI, `editor.importGlb`),
  parametric, SolidCraft and AML imports pass no request and stay lossless.
- **Cache token:** closed bytes are cached under `<quality>[.<converter>][.yup].closed<n>`; 3-argument cache
  calls address the legacy key unchanged. `.yup` (plan-2636) marks a B-Rep CAD source imported Y-up
  (`cadCacheYUp(cadlink)`: `ZIsUpVector === false`, extension in a fixed list, not a live/generated converter),
  so both axes of one file never share an entry; `replaceNodeGeometry` keeps its key space without it.
  The rebuild after a cache miss uses `CADLink.ZIsUpVector` (STEP and IGES, browser and CONNECT) and
  `loadOrRebuildCadGlb` alone writes the rebuilt bytes — the provider never caches. Fallback bytes are never stored under a `.closed` token. A
  replay cache miss of a closed import re-tessellates and re-welds in the public executor; without the
  kernel (or a different algorithm version) it is a recoverable `CadGeometryUnavailableError`.
- **Fallback:** kernel missing, kill-switch `localStorage['rv.weld.wasm'] = 'off'`, trap or ABI
  mismatch (both latch off for the session), worker watchdog (60 s without heartbeat) → the lossless
  weld, one console warning per session, `CloseMeshes: 0`. An import never fails because of the weld.
- **Reimport** keeps the original setting: a legacy root (no field) stays unwelded.
- **One mesh per multi-material node (every load):** the parse wrapper merges the primitives of each
  glTF mesh into ONE multi-material three.js mesh (`rv-merge-primitives`) for every GLB — main model,
  placements, subtree parse, editor. The loader's `<name>_1/_2` children are not authored nodes and
  no longer appear; skinned, morphed, instanced and attribute-mismatched meshes stay as loaded.
- **Memory:** peak ≈ 3 × file size (input copy, output, per-mesh kernel heap), all in the worker.
- **Rollback:** an older build misses the `.closed` token on replay and re-tessellates losslessly —
  not byte-identical for documents imported with the weld.
- **Console:** `[import] "<file>": closed-weld v1 — meshes welded A/B (skipped C), open edges X → Y, …`.

### DXF (plan-741)

The DXF tab exists for one job above all others: putting a **factory hall floor plan** on the
planner floor as a locked reference to build a layout on top of. Extruding closed contours into
rough walls and importing a 3D DXF as a mesh asset are by-products of the same pipeline.

Everything runs in the browser with a clean-room ASCII parser — no npm parser, no upload, no
CONNECT. Binary DXF and DWG are **not** supported and are refused with a message that says so;
re-save as ASCII DXF in the CAD tool.

**What arrives.** LINE, LWPOLYLINE, POLYLINE, CIRCLE, ARC, ELLIPSE, SPLINE, INSERT (nested
blocks, rotation, mirroring, rectangular arrays), HATCH boundaries, 3DFACE/SOLID, and — as an
option — TEXT/MTEXT. Lines become flat **ribbon meshes**, not `THREE.Line`: picking, the batched
renderer and five gates in the scene loader are all mesh-only, so line primitives would be
invisible to selection, isolate and thumbnails, and WebGL draws them one pixel wide regardless.
One mesh per DXF **layer**, colours from the ACI palette as vertex colours.

**Options** (`DxfImportOptions`):

| Option | Default | Effect |
|--------|---------|--------|
| Units | Auto | `$INSUNITS`, sanity-checked against the real extent — see below |
| Line width | 20 mm | Drawn ribbon width in world millimetres |
| Include frozen / off layers | off | Also import hidden layers and `Defpoints` |
| Extrude closed contours | off | Closed outlines become `ExtrudeGeometry` walls of the given height; their ribbons are dropped |
| Render text | off | TEXT/MTEXT as canvas sprites (a hall plan carries thousands) |
| Place as locked reference | on | Planner sink only — see `doc-layout-planner.md` §6.10 |

**Units are the trap.** `$INSUNITS` is very often 0 ("unitless") or simply wrong, and a hall read
as metres instead of millimetres arrives 1000× too large. The pre-import summary therefore checks
the declared unit against the extent of the actual geometry (a building is between 1 m and 2 km
across), recommends a better one when it does not fit, and the tab lets you override it outright.
The extent comes from the entities, never from `$EXTMIN`/`$EXTMAX` — those carry AutoCAD's ±1e20
placeholder in any drawing that was never zoomed.

**The root is pivot-correct by construction.** The planner's reload path re-pivots every placement
unconditionally, so the drawing is centred on its own AABB and the Z-up→Y-up rotation sits on an
inner `DxfContent` wrapper rather than the root. `pivotToFloorCenter` is then a genuine no-op and
a placed plan does not drift on reload. The drawing floats 0.5 mm above the floor to avoid
z-fighting with the grid.

**Performance.** A synthetic 100 000-entity drawing (7 MB, 2.4 M triangles) measures ~1.10 s of
parse + geometry + ribbon, so drawings over 1 MB run in a Web Worker
(`dxf-import-worker.ts`), with an automatic inline fallback if a worker cannot be created.
Before the GLB is encoded, a triangle guard refuses above 2 M and warns above 1 M — `objectToGlb`
materialises the binary chunk twice and dies well below any glTF limit.

**Not in v1:** binary DXF, DWG, DIMENSION geometry, line types (everything is solid), hatch
pattern fills, paper space, XREFs, block instancing in the GLB, DXF export.

Modules: `../realvirtual-WebViewer-Private~/src/plugins/dxf-import/` (`dxf-parse`,
`dxf-analyze`, `dxf-geometry`, `dxf-ribbon`, `dxf-colors`, `dxf-to-three`,
`dxf-import-worker`) plus the tab in `import-providers/dxf-import-provider.tsx`. Everything up to
and including `dxf-ribbon` is Three.js-free on purpose — that is what makes the worker a shell.

### AutomationML (plan-420, internal preview)

The AML tab is the one provider that picks a **folder**, not a file. An AutomationML package is a `.aml`
document plus a sibling geometry folder referenced as `./dae_lib/X.dae`, and a browser cannot resolve
that relative path from a lone `<input type="file">` — so the tab uses `webkitdirectory` and resolves
every reference against `webkitRelativePath`. A single `.amlx` (ZIP) is accepted as a convenience road
and is size/ratio/path-checked from the ZIP central directory before anything is decompressed.

What it reads today, and what it deliberately does not:

| Read | Not read (later phases) |
|------|-------------------------|
| `InstanceHierarchy` → one editable node per CAEX element | Kinematics (this format carries it inside COLLADA, not CAEX) |
| `Frame` (x/y/z/rx/ry/rz) → node transforms | Signals and PLCopen logic |
| CAEX `Attribute`s → one `AutomationMLAttributes` component per node | AML **export** |
| All referenced COLLADA geometry, complete | |

Three properties are worth knowing when reading the code:

- **The whole package becomes exactly ONE GLB.** The editor sink loops over the resolved items and
  notifies the document after each one; with more than one item, the semantics waiting to be applied
  would fire at a half-loaded model. So every COLLADA resource is composed into one transient root and
  serialized once.
- **three's `ColladaLoader` is not enough on its own** and a text pre-stage
  (`aml-collada-prepare.ts`) sits in front of it: `<tristrips>`/`<trifans>` are triangulated (84 % of
  the reference library's triangles live there and the loader drops them without an error), and
  cross-file `<instance_node url="Other.dae#id">` links are cut into placeholders and re-stitched over
  a cycle-safe file graph (the loader throws a `TypeError` on them). The parse itself cannot move into
  a Worker — `ColladaLoader` needs `DOMParser`, which Workers do not have — so it yields between files
  and shares one built subtree per repeated reference instead.
- **The Z-up→Y-up conversion happens exactly once**, on the import root, and the provider stamps
  `ZIsUpVector: false` / `ImportScaleFactor: 1` so the sink does not apply it a second time. That is
  also what makes a CAEX `Frame` directly usable: everything below the root is plain package space.

Registered from `internal-plugins.ts` only. Console entry: `await rvAml.dryRun(files)` /
`await rvAml.import(files)`. "Re-import…" is not supported for AutomationML.

### CAD metadata (`JTData`)

JT files carry more than geometry: part name, mass, source units, layer and a stable per-body
uid. The JT reader writes a curated subset of those into each node as
`extras.realvirtual.JTData`, and the viewer registers it as a read-only component so the values
show up in the property panel.

| Field | Meaning |
|-------|---------|
| `ContractVersion` | Version of the metadata contract this block was written with |
| `PartName` | Part name from the CAD system |
| `Mass` | Mass of the part — **the unit is not recorded in JT files**, so it is reported as unknown rather than guessed |
| `MassSource` | `asserted` (user-set, assembly level) or `cad` (computed, part level). These describe **different objects** and must not be summed |
| `SourceUnits` | Length unit of the source model, raw — before the mm→m conversion the reader applies |
| `Layer` | CAD layer |
| `BodyUid` | Stable per-body uid, suitable for matching a part across CAD revisions |

Three properties are worth knowing:

- **Every field is optional.** The reader omits what the source file does not provide instead of
  writing `0` or `null`, so a block carrying only `ContractVersion` and `Layer` is normal. A GLB
  with no `JTData` at all is equally normal — not every exporter fills these properties.
- **It is provenance, not user state.** `JTData` describes the imported geometry. On CAD
  re-import it is therefore *not* carried over from the previous revision: the freshly imported
  values win, while your own components (drives, sensors, …) survive as usual.
- **Read-only, and not addable by hand.** The importer writes it; the inspector shows it.

## Materials Window (Editor mode)

> **Commercial feature.** The Editor UI (`plugins/asset-editor`) is licensed, not AGPL, and
> is not part of the community edition. The *document model* it drives — `AssetDocument`, the
> op log and its executors under `src/core/editor/` — IS core and stays AGPL: the community
> build keeps it and simply has no Editor mode to author with.

Imported CAD arrives with whatever appearance the source file carried — usually a sea of flat greys. The **Materials** window (palette button in the left tool toolbar, Editor mode only) applies material presets to the selection and reports the material/texture health of the asset.

It docks on the right and shares that slot with the Quick Edit window — opening one closes the other.

**Sections**

- **Asset** — material and texture counts, plus actionable warnings: duplicate materials (distinct instances that render identically), oversized (≥2048px) and non-power-of-two textures, and transparency flags with no visual effect. Clicking a warning selects the parts it refers to. Deliberately no triangle/draw-call stats — those live in Settings → Dev Tools.
- **Presets** — a swatch library grouped into Metal, Plastic, Rubber & Glass and Paint (RAL). Click applies to every mesh under the selection. Custom presets appear in their own group.
- **Edit** — free PBR editing (base color, metalness, roughness, opacity) seeded from the primary selection, saveable as a custom preset. Custom presets persist in `localStorage` under `rv-editor-material-presets`.

**How it persists.** Each apply is a `setMaterial` op on the AssetDocument, so it is undoable and lands in the GLB on save as a real glTF material — there is no `rv_extras` override layer for appearance. Dragging a slider coalesces into a single undo step.

**Two invariants worth knowing** (`src/core/editor/rv-asset-material.ts`):

- **Clone-on-write.** The loader's dedup pass means one material instance routinely backs hundreds of parts, so applying a preset *assigns* a different instance and never mutates the attached one. Painting a subassembly cannot change parts elsewhere that happened to share its material.
- **One instance per distinct value.** Painting 400 parts "Steel" yields a single shared material, so the exported GLB does not carry 400 identical definitions. Undo re-attaches the exact original instances, preserving whatever sharing existed before.

**Editor mode only, by design.** Editor mode loads with `preserveHierarchy: true`, which skips the uber bake and the chunk bake, so every node keeps its own real material. In baked modes the same assignment would have nothing to act on: a merged part has no mesh and no material of its own any more — its triangles and their baked appearance live in the chunk (plan-754). The plugin's `modes: ['editor']` gate is what keeps the window out of those modes.

## Asset Editor Op Log — Bulk Edits and Failure

> **Commercial feature.** The Editor UI (`plugins/asset-editor`) is licensed, not AGPL, and
> is not part of the community edition. The *document model* it drives — `AssetDocument`, the
> op log and its executors under `src/core/editor/` — IS core and stays AGPL: the community
> build keeps it and simply has no Editor mode to author with.

The asset editor records every edit as an `RvOp` on the `AssetDocument`
(`src/core/editor/rv-asset-document.ts`), applies it through
`AssetExecutorContext` (`rv-asset-executors.ts`) and folds multi-step actions into
one `composite` undo unit via `withTransaction`. Two properties of that machinery
are load-bearing once an edit touches hundreds of nodes at once.

**`AssetDocument` and `SceneStore` are behaviour layers, not documents**
(plan-710). Both hold one [`RvDocument`](src/core/ops/rv-document.ts) — the one
class that owns the op log, the single-flight queue, transactions, coalescing,
undo/redo, the history cap and dirty derivation — and neither carries a copy of
that machinery any more. What is genuinely theirs remains theirs: op
CONSTRUCTION, the base/workspace lifecycle, and their own save orchestration.
Three consequences worth knowing when reading either file:

- **One vocabulary.** Ops are built as `RvOp` at the source. The old parallel
  type names and the up-/downcast layer between them are deleted, so an apply no
  longer converts and reading the op log is no longer an O(n) downcast of the
  whole array.
- **A shared snapshot core.** `dirty`, `busy`, `canUndo` and `canRedo` are
  derived once, in `RvDocumentCore`, and spread into whatever shape a layer
  needs around them. `SceneSnapshot` keeps its eleven scene-specific fields (the
  materialised `RvScene`, the catalogue, the published list) — forcing one shape
  over both was an earlier draft's mistake.
- **Guards are parameters, not copies.** The scene's "no ops during a load" gate
  and the asset lineage's "no ops during a CAD base swap" gate are the same
  `canApply` callback; `hasUnpersistedWork` is another such callback
  (see doc-persistence.md §3.5c).

### One top-level op per bulk move (`reparentNodesBatch`)

`AssetExecutorContext._afterApply` runs **once per top-level op** — and each run
emits `editor-structure-changed` (which costs the hierarchy panel a full
`scene.traverse`) plus one grouped-BVH classification. So an API that emits one op
per node makes both of those scale with the node count.

- `reparentNodes(paths, target)` — interactive moves (drag & drop, a handful of
  nodes). Since plan-610 it, too, is planned before the first mutation and applied
  as **one composite** (one undo step), but it keeps sequential semantics: node *i*
  moves after node *i-1*, so its collision name, `prevIndex` and source path see
  the earlier moves.
- `reparentNodesBatch(paths, target)` — the whole block resolved against **one**
  pre-move state and applied as **one composite**: one structure event, one BVH
  classification, one world-matrix flush, one undo step. Use it for anything bulk
  (`groupIntoEmpty`, the PLMXML kinematics import).

Both — and `renameNode` — are **reference-safe** (plan-610): a reference stored as an
ADDRESS (every web save, plan-769) needs no rewrite at all; for the PATH-form ones a file
still carries, the composite also carries the `setField` steps that rewrite every stored path into the renamed or
moved subtrees (ComponentReferences at any depth, the declared path fields, unique
name fields), in the spelling they were written in; a collision auto-rename is
followed by the rewrite onto the final name. The `…Detailed` forms
(`renameNodeAwaited`, `reparentNodesDetailed`, `reparentNodesBatchDetailed`)
return `referencesRewritten`, `nameFieldsRewritten` and `warnings[]`
(`auto-renamed`, references left unchanged, ambiguous name fields), and reject with
`RenameRefusedError` — nothing mutated — for a `/` in a name, the model root,
referenced content, or a signal node whose signal name follows its node name. The
MCP tools `web_editor_rename` / `web_editor_reparent` pass those fields through
(plus a `note` that only the open document was searched) and turn a refusal into
an error naming the way out (`web_editor_signal_rename` for a signal node). Rules,
limits and the load audit: [doc-node-paths.md](doc-node-paths.md) § 10.

Measured on a synthetic 4493-node assembly moving 434 nodes with the hierarchy
panel open: **178 ms → 21 ms**, structure events 773 → 8, forced
`updateMatrixWorld` walks 1306 → 16. 73% of the original cost was the panel
re-scanning the scene once per node.

The batch is deliberately **not** a new persisted op kind — it composes the
existing `renameNode`/`reparentNode` primitives, so undo, redo, draft replay and
the op-log schema are unchanged. Two details it owns: all paths and collision
renames are resolved up front (a later lookup can never be invalidated by an
earlier move), and `prevIndex` is recorded against the parent's children **minus
the batch's earlier members**, because the inverse restores them in reverse order
into a list that grows back one node at a time — snapshotting raw indices
scrambles sibling order on undo.

The matrix batching that goes with it is applied **only** to a composite made
of moves and renames, optionally followed by the reference rewrite's
`setField` / `unsetField` steps (`isPureMoveComposite`): those apply a transform
resolved before the batch opened, so nothing inside reads `matrixWorld`. A
composite that also constructs components keeps the eager per-op refresh, and the
flush itself is unconditional — the editor pick backend reads `matrixWorld` raw.

### Failure contract

An op **either applies or rejects**; a transaction is **all-or-nothing**.

- `applyOp()` rejects when the executor failed, and the op is then not recorded.
- A `composite` that fails part-way rolls its already-applied primitives back
  before re-throwing (`_forwardAny`/`_inverseAny`).
- `withTransaction()` rolls back everything it applied, records nothing, and
  re-throws the original error — including failures from the `void`-returning
  mutators (`setField`, `addComponent`, …). Those are tracked detached work
  (`trackDetached`): the failing op writes its error into the record of the
  transaction it was QUEUED in (`RvTxnRecord.error`, plan-2596), from inside its
  own queue slot, so the commit slot queued behind it sees the failure before it
  decides. There is no single `_txnError` field any more.
- A failed inverse during a rollback is logged, not raised: the rollback goes on
  with the remaining inverses (unchanged by plan-2596; a lock for that case is
  planned separately).
- `undo()`/`redo()` move their stacks only **after** the apply succeeded, so a
  failed undo stays retryable.
- The op queue tail never rejects, so one failed op cannot poison later ones.

The single documented exception is `CadGeometryUnavailableError`: it stays a
collected, user-recoverable condition (`takeMissingCadGeometry`) so replaying a
draft whose GLB cache was evicted still restores everything else.

### Transactions: admission, attribution, notification debt, dispose (plan-2596)

`RvDocument` (`src/core/ops/rv-document.ts`, vocabulary in
`rv-document-admission.ts`) holds **at most one transaction record** at a time
(`RvTxnRecord`: label, ops, error, meta, rollback hooks, publications, coalesce).
Before plan-2596 the transaction state lived in single fields that a second
top-level `beginTransaction` simply replaced, which lost history (the first
transaction's ops stayed applied but never reached the log) or let two callers
that both passed `whenNoTransaction()` nest into one transaction.

- **FIFO admission.** A top-level `withTransaction` (depth 0) opens at once
  when the document is free: no transaction collecting, none settling (its
  commit or rollback slot still queued or running), nobody waiting. Otherwise it
  takes an admission ticket in a FIFO queue that lives outside the op queue. The
  document itself opens the head ticket's transaction once the previous one has
  settled, and only then resolves the waiting caller, so the check and the
  reservation are one step. `opts.isolated` never folds in and always takes a
  ticket. `opts.signal` withdraws a waiting ticket (the planner's 30 s limit).
  A nested `withTransaction` / `beginTransaction` at depth > 0 still folds into
  the outer transaction, exactly as before. Call membership is not tracked; that
  is plan 2597.
- **Loud synchronous overlap.** A synchronous `beginTransaction` at depth 0
  while the document is held (a transaction settling, or tickets waiting) throws
  `RvTransactionOverlapError`, which names both labels. So does `beginTransition`
  (descend/back) while tickets wait. A ticket that comes up during a transition
  is rejected by name. `withTransaction` never throws this error, because it waits
  instead. `transactionOpen` is true while a transaction collects, settles or a
  ticket waits; `inTransaction` stays "collecting" only. Gates that must refuse
  while anything holds the document read `transactionOpen`, and op guards that ask
  "will this op fold into a transaction" read `foldsIntoTransaction`.
- **Attribution at enqueue time.** An op belongs to the transaction that was
  collecting when it was QUEUED, never to the one that happens to run when its
  slot executes. "No transaction" is an attribution too, so a transaction opened
  later (for example by a busy subscriber) is never poisoned by an earlier op.
  Once a transaction's commit or rollback slot is queued it takes no further ops,
  and a late op becomes its own history entry. Detached failures follow the same
  rule: `trackDetached(p)` marks the op's slot, and the failing slot writes the
  error into ITS record before any later commit decides. A promise derived from a
  queued op (`.then`, an async wrapper) keeps that attribution through
  `keepAttribution(source, derived)` (`applyPlanned`, `renameNode`). Awaited
  callers are not tracked, because they observe the error themselves.
  **Known limit (plan-2634):** a detached `setField` / `unsetField` on a geometry
  recipe field is not attributed. `AssetDocument._writeGeometryRecipe` queues the
  write behind `_recipeWriteTail` and the registered recipe writer queues its ops
  later, so `trackDetached` on the returned promise marks no op slot. A failing
  recipe write therefore does not fail the transaction it was started in; its
  error arrives after that transaction committed. Several recipe writes in one
  transaction share the same limit.
- **Notification debt.** A history change made while notifications are
  suppressed (inside a transaction, or an own entry recorded while a foreign
  transaction collects) sets a debt. That debt is paid once, after the transaction
  settled, also when it ended empty or aborted: one `onChanged`, the commit hooks
  and the document autosave run for it.
- **Dispose** rejects every waiting ticket and every `whenNoTransaction` waiter
  with `RvDocumentDisposedError`, which names the document, and drops pending
  publications. Nothing opens on a disposed document. `withTransaction` checks
  again right before the body, so a body never runs after a dispose from a busy
  subscriber.
- **Publications.** `afterTransactionCommit(fn)` attaches `fn` to the
  transaction that is COLLECTING at that moment. It runs once after that
  transaction settled with a commit, including an empty one. Call it inside the
  transaction's `fn`, or bind it to your own commit. Never call it after
  `withTransaction` has resolved: with admission, the next transaction in line is
  already open by then and belongs to someone else, and its abort would drop your
  publication. Example: `socket.replace` (`socket-replace-command.ts`) registers
  its publication inside its transaction. It publishes only a swap the document
  actually recorded (the `onRecorded` option of `applyOp`, passed through
  `writeSocketValue`). A write the document dropped (`canApply`, a load or
  replace took it meanwhile) is refused by name, and nothing is published.
- **Rule (A5): a transaction `fn` never waits on the bind queue without holding
  it.** Writers that hold the per-document bind queue (`rv-bind-queue.ts`) and
  then start a top-level `withTransaction` are fine: the ticket is admitted after
  the transaction in front settles. The reverse order is a deadlock. If a running
  transaction's `fn` awaited a bind-queue job that itself waits for admission,
  each would wait for the other. No caller does that today. Keep it that way.

### Busy state during a transaction

A transaction suppresses intermediate store notifications (868 synchronous
`useSyncExternalStore` snapshot changes for 434 moves used to abort the apply with
React's "Maximum update depth exceeded"). Because that also swallowed the `busy`
transition, the transaction publishes busy **once** when it opens and drops it on
commit or rollback. The observable sequence for a bulk edit is therefore exactly
three states: `busy` → `busy, dirty, undoable` → `idle, dirty, undoable`.

### Mesh Separator — splitting one mesh into its parts

A CAD import often arrives as a *single* mesh holding several physically separate
parts. Such a mesh is one unit for selection, material assignment, visibility and
kinematics. **Separate** cuts it apart, after which the existing per-mesh paths
apply unchanged — no special case in `setMaterial`, picking or the GLB export.

Right-click a single selected mesh → **Separate ▸**

- **Into parts** — connected components, found by union-find over
  position-quantized vertices.
- **By material group** — one part per `geometry.groups` entry, each carrying
  the material of its own slot. Offered only when the mesh has ≥ 2 groups.

The click splits the mesh at once — no preview, no confirmation; the op is
undoable. A dialog appears only when nothing was split, to say why.

**Weld and output are separate roles.** The weld (`weldVertexIds`) quantizes the
**position only**, and exists only to build the connectivity graph; the output
geometry is rebuilt from the **original** vertex indices, so normals, UVs and hard
edges survive. Hashing all attributes instead — what `BufferGeometryUtils.mergeVertices()`
does — reports six islands for a single hard-edged cube, because each face has its
own normal at every shared corner. `weldThreshold` (default `0.0001`, an API
parameter, no UI setting) is therefore a **quantization resolution, not a distance
tolerance**: two points closer than the resolution can still land in adjacent grid
cells and stay separate.

**Where the work runs.** Weld, union-find and the attribute copy run on the main
thread, in one step, inside `AssetDocument.separateMesh()` — the same path the
context menu and the MCP tool `web_editor_separate` take. Measured on a
workstation that costs 63–380 ms from ~200k vertices upward. An earlier version
ran it in a Web Worker in two phases behind a preview dialog; that was removed
because a worker that never answered left the dialog busy forever.

**What the op does** (`separateMesh`, `rv-asset-executors.ts`). The source mesh is
replaced by a **same-named `Group`**, so its path stays valid:

- The Group's local transform comes from the **baked `matrixWorld`**
  (`inverse(parent.matrixWorld) · source.matrixWorld`), decomposed to TRS, with
  both auto-update flags copied from the source — editor loads run
  `freezeStaticMatrices()`, after which the local TRS is not authoritative.
- `userData` is **deep-copied**, existing child nodes are moved across, and the
  components of the whole subtree are torn down (`disposeComponentsInSubtree`,
  **before** the registry unregister — afterwards nothing resolves) and rebuilt via
  `processExtras`.
- Undo parks the Group in the trash and brings the original back; redo is *not* the
  `importCad` trash short-circuit, because after an undo the original is live *with
  its children* while the Group sits in the trash.
- The op is parameter-only. `childNames` is resolved **once** at op creation and
  applied verbatim — a collision on replay is a logged no-op, never a silent
  rename, so a live run and a draft replay cannot drift apart.

**Not eligible:** instanced, skinned, morph-target and interleaved geometry (they
cannot be copied attribute by attribute), a mesh that is already a single island,
and — in island mode only — a multi-material mesh, which is routed to the group
mode instead. The reason is reported in a dialog.

**Draw calls.** Editor mode does not bake, so each part is its own draw call.
Loading the result in a baked mode stages the parts
into the static chunk like any other geometry (`rv-bake-pipeline.ts`), so the
draw-call count of the editor is not what a runtime load pays.
(`buildMergeBatches()` in `rv-mesh-merge-batch.ts` *would* concatenate candidates
into one arena, but it has no caller in this tree — `meshMergeRegistry` is an
unwired seam.)

### Mesh Merge — collapsing a subtree back into one mesh

**Merge** is the inverse of Separate and lives in the same context menu. Where
Separate turns one mesh into a same-named `Group` of island children, Merge turns
the subtree of any node into a same-named **`Mesh`** — one mesh **per material and
per Group**. A deeply nested CAD import becomes a flat, HMI-ready object without
losing its function.

Right-click any node with children → **Merge into one mesh…**. The label is static
(the classification walks the whole subtree and must not run while the menu opens),
and the entry reads the **clicked target**, not the selection — a right-click on a
hierarchy row highlights it but does not select it. The dialog reports how many
parts become how many meshes and how many nodes are kept, and nothing is applied
until it is confirmed.

**What is merged, and what survives.** `classifySubtree()` in `rv-mesh-merge.ts`
sorts every node of the subtree into three categories, checked in this order:

| Category | Detected by | Effect |
|---|---|---|
| **Protected** | any non-passive rv_extras key, **or** a naming-convention name (`Drive-Rot-Y`, `Transport-Z`, `Sensor`, `Carrier-1`, `Snap-ZP-…`) | node **and its whole subtree** are untouched and become children of the result |
| **Anchor** | `Kinematic`, `Drive`, `CADLink`, `JTData` | the node survives, but its extras-free geometry still merges — into an output that stays **its own child** |
| **Mergeable** | a single-material `Mesh` with no active extras and no guard hit | goes into a bucket |

Boilerplate the Unity exporter stamps on nearly every node (`layer`, `tag`,
`activeSelf`, `renderer`, `rigidbody`, `colliders`) is **passive** and does not
protect anything — without that rule nothing would ever merge. `Group*` is passive
too, but for a different reason: group membership rides along on the output mesh
instead (see below). The naming-convention check uses the same parsers the library
loader uses, so a merge over a conveyor asset cannot dissolve it into a static mesh.

**Owner zones.** Nothing merges across an anchor boundary. Each anchor opens its
own zone, and the output built from its geometry stays a **child of that anchor** —
otherwise a `Drive` would stop moving its own geometry, an asset that looks correct
and is broken. The subtree root is a zone too; exactly one output carries
`role: 'root'` and *replaces* the root at its path (a root zone without geometry
still gets it, as an empty carrier), and every further root-zone output becomes its
child.

**Bucket key** = `ownerPath | sorted group names | materialKey`, deliberately
**without** an attribute signature. `materialKey` is a *semantic* fingerprint —
name, colour, metalness, roughness, map name, side, transparent, opacity — not
`material.uuid`, which three.js re-mints in every `Material` constructor and which
would therefore diverge on a plain GLB reload.

**Geometry.** Every source is baked into its owner's space with **exactly one**
`applyMatrix4()`, which already transforms `normal` **and** `tangent`; a second,
manual normal-matrix pass would transform normals twice. At a negative determinant
the triangle winding is flipped and the tangent handedness `w` inverted — the
renderer compensates mirroring per mesh via `gl.FrontFace`, and once mirrored and
unmirrored parts share one geometry that compensation is gone. The index type is
left to three.js (`setIndex()` picks `Uint32` from the actual index values).

`mergeGeometries()` returns `null` **silently** on incompatible attribute sets, so
the bucket is normalised first, along a whitelist: `normal` (via
`computeVertexNormals()`), `color` (white/opaque) and `uv`/`uv1`/`uv2` (zeros) can
be reconstructed; `tangent`, `skinIndex`, `skinWeight` and any custom attribute
**cannot**, and a mismatch there refuses the merge with a diagnostic rather than
inventing values — and never produces a second mesh for the same (material, Group)
pair. The return value is always checked.

**Where the work runs.** The bake and the merge run in a Web Worker
(`rv-mesh-merge-worker.ts`) behind `RVMeshMergeClient`; classification, traversal
and the attribute copy stay synchronous. Request buffers are tight copies made by
the `serialize*` helpers and are therefore handed over on the **transfer list** —
that detaches nothing live, because the copy is already independent. Measured on a
workstation: a main-thread merge costs ~41 ms at 200k and ~142 ms at 1M vertices,
against ~2.5 ms / ~12.4 ms of main-thread submit cost through the worker; peak live
buffer memory is 2.0× the source buffers at both sizes (the worker bakes its own
copies **in place**, so there is no third copy).

**What the op does** (`mergeMesh`, `rv-asset-executors.ts`). The whole partition —
sources, buckets, output names, owner zones and surviving nodes — is resolved
**once** at op creation (`planMergeMesh()`) and applied verbatim. That is stricter
than `separateMesh`, because bucketing depends on the material: an executor that
re-classified on replay would produce a different split as soon as a `setMaterial`
op ran in between. Every source therefore carries a replay signature
(`materialKey`, vertex and triangle count), and a divergence is reported as a
**collected, user-recoverable failure** (`takeUnappliedMerges()`), never as a
silent no-op and never as a throw — a throw would make the replay caller replace
the partially restored document with an empty one.

Undo is bit-exact: every node that changes parent is recorded with its original
parent object, sibling index, depth and local matrix, captured in one pass **before**
the first detachment, and restored shallowest-first at ascending sibling index.
Children authored under an output *after* the merge are recognised (they are not in
`generated`) and re-homed to the zone's origin owner instead of vanishing into the
trash. Output geometries carry `MERGER_GEOMETRY_MARK` so the trash flush disposes
only what the merge built — the parked originals may be shared and come back alive
on undo, and `disposeBoundsTree()` always runs before `dispose()`.

The replacement node takes the root's local and world matrix, both auto-update
flags, `visible`, `layers`, `castShadow`/`receiveShadow`, `renderOrder`,
`frustumCulled` and a **deep copy** of its `userData`; each output additionally
gets `Group`/`Group_N` extras for its resolved group names, because
`rv-group-sync.ts` derives membership exclusively from those.

**Not eligible:** fewer than two mergeable meshes, a subtree that is only carriers,
a multi-material source (split it with *Separate ▸ By material group* first), and
instanced/skinned/morph/interleaved geometry. The reason is reported in the dialog
and no op is created.

**The cost.** After a merge the parts share one bounding box, so culling is coarser
and a click hits the merged mesh instead of the individual part. That is the point
of the operation, and Separate is the way back.

## Invariant — an authoring load never mutates the GLB hierarchy (plan-727)

**Rule: a load that the asset editor performs must leave the node tree exactly as
the GLB describes it.** The editor's live tree IS the CAD hierarchy at every
moment, so save → reopen → save is a fixpoint and a later CAD re-import still
finds every node where it was authored.

The rule exists because it was broken. `applyKinematicParenting()` (Phase 8b of
`loadGLB`, deleted with plan-757 Phase 3 commit B) re-parented kinematic group
members under their `Kinematic` node at init time — correct for a runtime load,
mirroring `Kinematic.Awake()` in Unity. It was the only structure-mutating load
phase without a gate (10b, 10c/10d and 13b all had one). So every editor reopen
restructured the live tree, the next save exported that restructuring, and
`relativePathMap()` in `rv-cadlink-reimport.ts` — which builds its match keys by
walking `children` down from the CAD root — no longer traversed the moved nodes
at all. They vanished from the re-import **silently**: not matched, not even
reported as unmatched, components and all.

**Since plan-757 Phase 3 commit B the guard is structural.** The init
(`initSubtree`) has no re-parent pass left in any mode, and no home-pose window
(`'bracket'` / `'defer'`) to protect one: re-parenting happens exactly once, in
`prepare` of the recipe — the `Kinematic` pre-bake hook, on the throwaway tree
of a BAKED load, before any component exists — and the `Drive` hook stamps the
authored home the init reads. A runtime load therefore still moves the members
(their geometry rides the axis' mover chunk), while every load that does not
bake (the asset editor, its test session, a load without a bake registry, a
document that draws nothing) sees the authored tree. The init only resolves the
group NAMES (`resolveKinematicGroupNames`) so `isKinematic()` and the editor's
group-assignment menu answer identically everywhere (plan-727 F9).

### Two flags, deliberately not one

| Flag | Means | Set by |
|------|-------|--------|
| `preserveHierarchy` | skip the bake entirely; every node stays in the tree, visible and individually pickable — and, because the recipe is the only re-parent mechanism, the tree stays authored | asset editor |
| `preserveAuthoringHierarchy` | this init runs in the editor: components that materialise runtime geometry must not build it (`ComponentContext.authoring`); until commit B it also gated the init's re-parent pass, which is gone | asset editor (`loadModel`, `_rebuildComponents()`) |

They must not be merged, and neither is "the editor flag" by accident: they mean
different things and one caller could legitimately want only the first.

**`RVEmbedViewer` no longer sets `preserveHierarchy`** (plan-754 D20). It is a
*simulating production runtime*, so it now runs the full pipeline
(`load → prepare → bake → drop → place → init`) through `ModelCache` with its own
`BakeRegistry` and chunk pick backend — the same performance and the same pick
model as the main viewer, instead of an unbatched tree kept only for pickability.
The historic reason it set the flag (pickability) is gone: after the bake the
chunk windows ARE the pick surface. The kinematic re-parenting it always needed
still runs — it is an `onPreBake` hook now, so gating it on `preserveHierarchy`
was never a question. The Layout Planner's placement init calls likewise stay
ungated.

The only entry that does NOT bake is therefore the **asset editor** (it authors
the tree; it draws that tree through BatchedMesh arenas instead — see *Editor
display* above and `contract-bake-picking.md` §2.5). There is **no runtime rollback of the bake** (plan-757 Phase 3,
2026-09-22): the Visual-tab switch went with commit A, the localStorage override
`rv-webviewer-static-merge` and its module `rv-static-merge-flag.ts` were
deleted with commit B (a stored value is ignored), and the only rollback is a
deploy revert. A bake that FAILS is a load error: `loadGLB` rejects with
`BakeFailedError` and the Problems panel carries a `bake-failed` entry; no
unbaked tree is loaded in its place. The pick structure has a rollback of its
own inside `PickBackend` (dev flag `rv-webviewer-pick-structure` = `0`, the
linear segment walk — `contract-bake-picking.md` §1.1).

Guarded by `tests/rv-authoring-hierarchy-invariant.test.ts` (a baked runtime
load moves the members into the axis' chunk; every non-baking load, flag or no
flag, keeps the authored tree) and `tests/rv-kinematic-save-reload-cycle.test.ts`
(the save/reload fixpoint over a full structure + transform signature). Any
future load-time hierarchy mutation belongs in a pre-bake hook, or those tests
go red.

### Why members still move when nothing is re-parented

`processMeshes()` freezes a mesh with `matrixAutoUpdate = false` when no drive is
in its **physical** parent chain — and a group member carries only `Group`, so in
an authoring load the axis is not an ancestor. Frozen means three.js never
rebuilds the matrix from the quaternion a drive writes, i.e. the drive reports
running and the geometry stands still. `reclassifyKinematicGroupsDynamic()`
(Phase 8a-bis) therefore asks the semantic question — *is this mesh moved by a
drive?* rather than *does it hang under one?* — and re-marks every resolved
kinematic group's members dynamic. It runs in **all** modes (on a baked template
the members already sit under the axis, so it is a no-op there; the runtime
re-parent pass it used to be idempotent to is deleted) and is monotone: it only
ever sets `matrixAutoUpdate` to `true`.

### Known limitation

Overlays whose `onSceneReady()` expects the post-re-parent shape are wrong or
empty in the editor: `RVSafetyDoor`'s outline/halo, the `RVWebError` badge size,
`RVEnergyChain` rigging and the related gizmo AABBs. This is presentation
comfort, not data loss, and is accepted for now — making those consumers
group-aware is tracked as a follow-up plan. Assets whose restructuring was
already baked in before this fix are **not** migrated; only newly saved assets
are correct.

## Renderer Support

- **WebGL** (default): Stable, all browsers
- **WebGPU**: Three.js r185 `WebGPURenderer` with WebGL2 fallback. Opt-in with feature parity
  since plan-763: ambient occlusion, bloom, selection / hover / status outlines (pulse included),
  toon edge lines and the floor reflection run as TSL nodes of one `RenderPipeline`
  (`rv-post-processing-tsl.ts`, `rv-ground-reflector-tsl.ts`); every capture tool, library
  thumbnails and the per-pass frame stats work on both renderers. Known differences on WebGPU:
  the agent-eye `beauty` channel and saved document thumbnails render without AO and contact shadow,
  toon edges also trace gizmos / ghosts and glass, MSAA gives way to FXAA on the tone-mapped frame while edges or AO are on (both read the scene depth, which WGSL cannot sample multisampled), the
  `shadow` stats bucket stays empty, video recording still needs WebGL, and WebXR, Gaussian
  splats and the private virtual camera stay WebGL-only.
  **The one rule** behind all of it: on WebGPU nothing may call `renderer.render()` or
  `clear()` to the canvas after `RenderPipeline.render()` — three routes such a call through
  its frame-buffer target and blits that over the finished frame (the grey screen of
  2026-10-13). Helper renders are graph nodes (`updateBefore`) or render into a target.

Selection persists via URL parameter (`?renderer=webgpu`) or localStorage.

### Render strategy seam (plan-2215)

`viewer.setRenderStrategy(strategy | null)` lets ONE owner replace the main scene pass with
N views into canvas rectangles (`engine/rv-render-strategy.ts`: `RenderStrategy`,
`RenderStrategyContext`, `ViewportRect` in CSS pixels, WebGL origin bottom left). The commercial
stereo plugin (SBS for 3D TVs, Private) and display wall plugin use this seam. Rules:

- **No strategy = the unchanged mono path** — the branch is not entered, the render calls are
  identical. A second owner is refused (`setRenderStrategy` returns `false`).
- `viewer.camera` stays the only navigation camera (controls, picking, capture, multiuser, MCP).
  A strategy derives its view cameras from it every rendered frame and never writes back.
- `ctx.renderViewport(rect, camera)` = scissored scene pass + overlay-layer pass with that camera
  (`_renderOverlayLayers(camera)`). The shadow map updates with the first view only; scissor and
  viewport are reset after the frame. Isolate, EffectComposer and TSL post are skipped.
- Render on demand stays: whoever changes a view parameter calls `markRenderDirty()`.
- A throw from `renderFrame` removes the strategy, restores the render target bound at entry,
  renders the frame mono, then `onFailed(err)` runs exactly once — also when the mono fallback
  throws (that throw reaches the render recovery). XR presenting always wins;
  `renderFrameForCapture` and video capture stay mono.
- While a strategy draws, `viewer.pointerPickBlocked` is true. It is the ONE question every
  pointer handler that raycasts with `viewer.camera` from client coordinates asks: clicks,
  double-clicks, context menu, long press, hover (`RaycastManager.pickBlocked`), the pointer pick
  APIs (`raycastForRVNodeDetailed`, `pickDetailed`) and the plugin gizmos / tools find nothing, and
  a running drag is aborted or ended. Navigation keeps working. Per-view picking is a later phase.
- `viewer.strategyFrame` says whether the back buffer holds a strategy frame. Plugins that draw
  over the back buffer in `onRender` skip their pass exactly then — today only `gaussian-splat`
  (splats are not visible in stereo; mono screenshots and video captures keep them).
- `web_status` carries a `stereo` block when the stereo plugin is registered.
- The optional wall strategy reports `web_status.wall` and `wall.status` / `wall.viewports` queries;
  `wall.start` / `wall.stop` execute through the command registry. Its view cameras share one
  navigation rig snapshot per frame. Tracking is polled before the render decision, also while paused
  (paused: the last pose is held, status `paused`). Viewports and Flysticks are `WallViewport` /
  `WallFlystick` child components whose tracking values are signal slots (plan-2233);
  `web_status.wall.viewports[]` carries `tracking` (`slots` / `sweet-spot` / `unavailable`) and
  `frameSlot`. `wall.fillFromBody { node, pose, frame, select?, grab?, nav?, joyX?, joyY?, clearMissing? }`
  binds them in one undo step through the batch form of `signal.bind { bindings: [...] }`.
- `viewer.clickFromHit(hit, { shiftKey?, clientX?, clientY? })` is the click logic of the canvas
  `pointerup` (chart filter, `pick:'action'`, select / shift-toggle, empty space clears) with an
  already resolved hit. The mouse calls it with the `raycastForRVNodeDetailed` hit, the private
  flystick bridge with `raycastManager.raycastRay` from the wall's rig snapshot (`applyPointer(rig)`,
  registered through `WallRenderStrategy.addRigConsumer`); a ray click has no screen position, so
  no WebLabel framing.
- `npm run gen:mcp-docs -- --node` regenerates the same marked documentation and CONNECT class
  allowlists through Node tests when a browser cannot be started.

### Render modes

The render mode is the master rendering preset (`viewer.renderMode`, the pill segment, the Visual
tab, `view.renderMode`, MCP `web_view_render_mode`). The registry `src/core/rv-render-modes.ts` is
the single source of truth: each mode is a descriptor whose capability flags gate both the Visual-tab
controls and the pipeline features.

| Mode (label) | Id | Look | Available |
|---|---|---|---|
| Unlit | `simple` | flat ambient light, no environment, no tone mapping, no post-processing | always |
| Shaded | `default` | HDRI environment + key light, shadow map, AO, bloom, floor reflection | always |
| Toon | `toon` | cel bands + edge lines, flat ambient fill | always |
| Ray traced (WebGPU, commercial beta) | `raytraced` | Shaded's primary hit (raster), but the lighting is traced per pixel in compute passes and accumulated over frames: diffuse (environment, 1–3 bounces, emissive) and GGX specular reflections, lit by the HDRI environment only (no key light); transparent materials attenuate the rays; no shadow map, no AO pass | real WebGPU backend **and** a registered backend (commercial builds and the public demo since plan-767; not in the community build) |

**Backend gate (plan-762).** `raytraced` declares `requires: 'compute'`. Whether it is offered is
decided only by `availableRenderModes(ctx)` / `resolveRenderMode(id, ctx)` with
`ctx = viewer.renderModeContext` (`{ hasCompute, backendRegistered }`, read live). On `webgl`, on
`webgpu-gl` (no compute) and in every build without a registered backend (community, customer,
public demo) the mode is not listed anywhere, `web_view_render_mode raytraced` answers
`{ ok: false, reason }`, and a persisted / app-config `renderMode: 'raytraced'` falls back to
`default` at load (and the stored value is corrected). On a WebGPU viewer whose backend registers
only after boot (private plugins register after `RVViewer.create`), the persisted mode stays
pending — the viewer renders Shaded — until `main.ts` calls `viewer.resolvePendingRenderMode()`.
The backend registers through the hook `src/core/engine/rv-raytraced-hook.ts`
(`registerRaytracedBackend` / `getRaytracedBackend`); its lifecycle (epoch token, scene wait,
fatal fallback to `default`) lives in `src/core/engine/rv-raytraced-host.ts`. Builds with the private tree (`__RV_HAS_PRIVATE__`) also
request the adapter's storage-buffer limits when creating the WebGPU device (one retry without
them, then the usual WebGL fallback).

**How the mode renders (hybrid).** The raster still draws the primary hit: the TSL scene pass
writes a single-sampled G-buffer (MRT: lit colour, diffuse albedo `baseColor × (1 − metalness)`,
world normal, a specular attachment, depth) and records the pass camera. The backend traces a
separate **copy** of the scene — never the baked chunks themselves — in two compute dispatches per
frame:

- **Trace** (the budget rows only, default 1/4 of the rows per frame): per pixel one sample of the
  **diffuse irradiance** — environment (importance-sampled), 1–3 diffuse bounces with emissive —
  and one **GGX specular** sample (VNDF-sampled reflection ray). The reflected ray is shaded at its
  hit with emission, one environment sample and an environment reflection; a miss returns the
  environment. The mode has **no key light**: the directional light leaves the scene while it is
  active (capability `directionalLight: false`, like Unlit), so the trace is lit by the HDRI and
  emissive surfaces only and the raster fallback of pixels without history matches it. The specular
  sample is stored divided by the analytic environment BRDF of the pixel (F0, roughness, N·V), so
  its history stays smooth; the composite multiplies the same term back.
- **Resolve** (every pixel): reprojects the per-pixel histories (diffuse and specular, each with its
  own history length N) from the previous frame's G-buffer with the camera matrices — the same
  pixel at rest, four validated bilinear taps under motion (plane distance + normal test; a failed
  test is a disocclusion and restarts that pixel only) — and blends the new samples in.

**Transparency.** Transparent materials (`transparent` with `opacity < 1`, or `transmission > 0`)
are attenuating occluders in the trace: a shadow, bounce or reflection ray that hits one multiplies
its throughput by `t × material colour` (`t = transmission`, else `1 − opacity`) and continues
(up to four transparent hits, then the hit counts as opaque). Glass guards therefore tint and
attenuate the shadow and light behind them instead of casting a black shadow or none. The glass
pixel itself is drawn by the raster and blended with the traced result by its opacity.

**Sliding window instead of restarts.** Only mode entry, resize, model change and environment
edits reset the history. A camera move keeps it (reprojection) and shortens the window
globally — diffuse to `capCameraMotionFrames` (default 32 frames), specular to
`capSpecularMotionFrames` (default 8; view-dependent); with the optional **dirty
regions** (`dirtyRegions`, **off by default** since 2026-10-20 — **Shift+D** toggles them, stored in
localStorage `rv-raytraced-dirty-regions`), parts moved by the simulation shorten it **locally**:
their world boxes (plus `dirtyMargin` 0.1 m) become up to 32 dirty regions, inside which the window
is `capMotionFrames` (16 frames) for the diffuse and twice that for the specular history; everything
else stays uncapped. Without them only the reprojection test reacts to moving parts (it restarts
the pixels of the part itself); the light a moving part takes from or adds to its static
surroundings then blends in with the progressive mean. A YCoCg variance clip against the freshly traced neighbours limits ghosting
where something moves (diffuse: in dirty regions only; specular: also under camera motion).
Windows are counted in frames, so at a pixel budget of 1/4 a 16-frame window holds 4 samples.
Render-on-demand stops when `samplesSinceMotion` (dispatches since the last motion × budget)
reaches `targetSamples` (default 256). A running simulation neither repacks the trace scene
(spawned parts bind to hidden spare copies) nor resets the history; transforms are refitted after
every render in which something moved (a few ms on the 2.3-million-triangle station).

**Diagnostics.** `web_status.raytraced` reports phase, `bvhBuildMs`, `lastUpdateMs`, `kernelMs`,
triangles, `historyFrames`, `samplesSinceMotion`, `targetSamples`, `pixelBudget`, `bounces`, `cap`,
`refitMs` / `refitMsMax`, `stallMsMax`, the newest `events` (reset / repack / refit / stall /
kernel rebuild / TLAS rebuild) with `counters`, and free-form `diagnostics` (temporal windows and dirty regions,
traced specular on / active, disocclusions, trace-scene counts incl. transparent meshes, repack
reasons). The `rv:raytraced-bvh|update|kernel|refit` performance measures appear in the layout
timings. An on-screen HUD (frame-time graph, window, motion state, last events) toggles with
**Shift+R** (stored in localStorage `rv-raytraced-hud`); it shows the dirty-region switch (**Shift+D**). Backend options (settable on the backend
instance, reflected in `diagnostics`): `bounces`, `pixelBudget`, `targetSamples`, `tracedSpecular`
(default on; off = raster specular), `capCameraMotionFrames`, `capSpecularMotionFrames`,
`capMotionFrames`, `dirtyRegions`, `dirtyMargin`, `clipGamma`, `specularClipGamma`, `fireflyK`,
`topologyDebounceMs`, `hud`, `tlasRebuild` (default on), `tlasRebuildRatio` (default 1.25), `tlasStrategy`.

**Trace structure under a running simulation (plan-767 run 4).** Moving parts are refitted in place,
which slowly loosens the top level of the trace structure (on the station the trace cost grew ×5
within a minute). When the measured kernel time exceeds `tlasRebuildRatio` × its value right after
the last build, the top level is rebuilt in a Web Worker over the existing clusters and swapped in
between two frames (a few ms on the main thread); nothing is repacked and the history is kept.
`diagnostics.tlas` reports the baseline, rebuild count and timings.

Known limits: building the ray tracing structure blocks the main thread once on entry (about 8 s
for the 2.3-million-triangle station); under camera motion the image is visibly grainier (a few
samples per pixel) and re-converges within ~17 s at rest; specular reflections of moving parts and
very smooth mirrors smear briefly under motion (reprojection follows the surface, not the
reflection); refraction is not simulated (glass attenuates, it does not bend light); gizmos are
shaded like scene geometry; between two TLAS rebuilds the trace cost of a running simulation
drifts up by up to the rebuild ratio. Leaving the mode restores Shaded / Toon shadows unchanged: on
WebGPU shadows are switched by `renderer.shadowMap.enabled` alone (the Shaded / Toon key light
keeps `castShadow`; Ray traced takes it out of the scene and Shaded puts it back), the shadow map type stays PCF (Toon's hard edge = shadow radius 0) and a shadow map
resize re-creates the cached render objects. Visual acceptance runs in real Chrome via the private bench script
`scripts/raytraced-bench.mjs`.

### Environment scenes (plan-792)

An environment scene is a building the model stands in, for example the *Factory Hall*. It is data,
not code: one folder per environment under `public/environments/`.

| File | Content |
|---|---|
| `index.json` | the list of choices: `[{ "id": "factory-hall", "label": "Factory Hall" }]` |
| `<id>/environment.json` | `id`, `label`, `schemaVersion: 1`, `glb`, `skyHdr` (or omitted), `floorY` (floor height in the GLB, metres) |
| `<id>/hall.glb` | the geometry with its light baked in; materials are `KHR_materials_unlit`, so scene lights do not act on it |
| `<id>/sky.hdr` | an equirect panorama rendered inside the same building; it lights the model and shows up in its reflections |

**Selecting one.** The setting is `VisualSettings.environment` (`'none'` by default). The Visual tab,
the command `view.environment { id }` and a visual preset all write this one field. A preset without
the field means `'none'`, so switching to *Default* removes the hall. The preset *Factory Hall* sets
the environment, turns the directional light, shadows and tone mapping off, and ambient occlusion and
bloom on.

**Drawing it.** The scene builder is the on-demand feature `environment-scene`; nothing of an
environment is requested before one is selected. The builder adds the GLB as a scene fixture (not
part of the model: no picking, no bake, not saved), hides the viewer's ground, puts `floorY` on
Y = 0, centres the building on the model's footprint and replaces the environment HDR with
`skyHdr`. Selecting `'none'` gives all of it back. The building has a fixed size; a model larger
than the building sticks out of it.

**Adding one.** Create the folder, add the row to `index.json`, and bake the GLB and the HDR with the
same exposure. The centre of the HDR image must look along the GLB's +X axis, otherwise the
reflections do not match the building.

### Automatic Quality Selection

Weak devices automatically get the published **"Fast"** visual preset (Unlit render mode, no shadows, no antialias, no bloom, DPR capped at 1.0 — since 2026-10-19; it was 1.5, which on a 1.5× display rendered 2.25× the pixels the preset was meant to save) instead of "Default" (`src/core/hmi/auto-quality.ts`):

- **Boot seed** — on a fresh install (no persisted visual settings), a standalone WebGL probe classifies the GPU tier; mobile devices and integrated/software GPUs seed "Fast", everything else "Default".
- **FPS watchdog** — after each model load (5 s grace period), `viewer.currentFps` is sampled (15 valid samples, hidden-tab samples skipped); a median below 20 fps switches to "Fast" at runtime.

Both stages show a one-time modal ("Performance mode enabled", dismissed with OK) and act **at most once per device** — the localStorage flag `rv-auto-quality-applied` guarantees a manual preset choice is never overridden afterwards.

**Memory budget (`memory-budget` problem).** Quality presets cannot save a load that does not fit into the renderer process: a 242 MB CAD line (the large CAD line, 7.5 M triangles) peaks at 1.7–1.8 GB of JavaScript heap during the bake and keeps 1.4 GB, and a browser that cannot give that dies mid-bake (`RangeError: Array buffer allocation failed`, then "Aw, Snap") without a word. Since 2026-10-19 the loader asks first (`src/core/engine/rv-load-memory-budget.ts`): for a GLB of 100 MB or more the estimated peak (7.5× the file size) is compared with `performance.memory.jsHeapSizeLimit` and `navigator.deviceMemory` (both Chromium-only; absent → silent), and a shortfall is filed as ONE Problems warning naming the file, the numbers and the three things that help — a 64-bit browser (on Windows on ARM the installed Chrome may be the 32-bit x86 build running under emulation, with a 1.1 GB heap limit; the ARM64 build or Edge gives 4 GB), fewer 3D tabs, a reduced export. Under WebGL the loader also no longer zero-fills a `uv` attribute into chunks that have none (92 MiB on the same model); that fill is WebGPU-only.

The preset can be changed anytime under **Settings → Visual → Preset** — and since plan-591
straight from the viewport: the render-mode menu in the bottom-right cluster ends in two
action rows, **Max Quality** (the shipped "Default" look: shadows, reflections, native
resolution) and **Fast** (the way back). That matters because a Fast-seeded device could not
reach full quality from the viewer at all before, and not at all under
`lockedTabs: ['visual']` — where the rows stay hidden too, by design.

Antialiasing is the one dial a preset cannot change live: it is a renderer *constructor*
parameter, so switching it raises a non-blocking hint with a **Reload now** button instead of
reloading behind your back. On **touch devices** that hint is suppressed: the boot path vetoes
antialias there regardless of the stored preset, so a reload could not resolve the difference
(lifted by plan-592). `web_status` reports `visualPreset` and `antialiasActive`.

## Library Thumbnails

**Thumbnails are written when a document is saved, and only read everywhere else (plan-776).**
Nothing renders a card picture on view: the project dashboard, the detail pane and the planner
library window read the pointer a save wrote, and a document without one shows its type
placeholder ("No preview" tile). Nothing ever loads a GLB to draw a card.

```
SAVE (the only writer)                              READ (never renders)
editor save ─┐                                      project.json row.thumbnail ─┐
planner save─┼─► renderThumbnailImage ─► sidecar     catalog.json entry.thumbnail ┼─► resolveThumbnailUrl
mcp replace ─┘   (512 px, webp|png)      .thumbnails/<id>.<hash8>.<ext>         │   (backend.readDocumentUrl)
                        └─► ProjectStore.setDocumentThumbnail (merging write)    ▼
                            + delete the previous sidecar                   URL store ─► <img lazy> | type tile
copy / duplicate ─► copy the sidecar bytes        delete / retire ─► delete the sidecar
```

**Where it lives.** A sidecar file next to the documents:
`.thumbnails/<encodeThumbnailId(id)>.<hash8>.<webp|png>` at the project root; a library catalog
keeps its own per category folder (`library/<Category>/.thumbnails/…`), because a delivery copies
whole category folders. The document row (`documents[].thumbnail`) holds the exact relative file
name; a catalog entry holds it as `thumbnail`, relative to the catalog, and the catalog reader turns
it into `thumbnailUrl`. `hash8` is the first 8 hex characters of the image's SHA-256
(`revisionOfBytes`): a changed picture is a changed file name, so every cache on the way — browser,
Bunny CDN (which ignores query strings) — sees a new key, and the pointer alone is the cache key.
`.thumbnails/` is a dot folder, so every project listing and the dashboard tree hide it.

**Which writes render** (`src/core/thumbnails/rv-thumbnail-write.ts`, the one writer, loaded on
demand so the renderer stays out of the startup chunk):

| Write | Thumbnail |
|---|---|
| Editor save (`saveDocument`) | rendered (the one document render, see below) |
| Planner save — in place, first save, *Save as*, *Save settings into model* (`SceneStore`) | rendered — the same render |
| MCP `document replace` of the loaded document | rendered again; of a document that is not loaded: pointer removed, sidecar deleted |
| Duplicate, cross-source copy / move | sidecar bytes copied under the new id; a failed copy leaves the row without a pointer |
| Delete / retire | sidecar deleted after the row |
| Rename, move | nothing — the sidecar is keyed by the id |
| Classification / info / planning / variants | nothing — the row keeps its pointer |
| Imports (STEP, Onshape, SimReady, GLB) | nothing — placeholder until the first save |
| **Regenerate thumbnails** (project row ⋮, project tree, project header, folder; plan-776 #20, plan-2355) | every document of the project rendered again — the one explicit exception, see below |
| **Regenerate thumbnail(s)** (document card, tree node, detail pane, multi-selection; plan-2355) | the chosen documents only — registry command `project.regenerateDocumentThumbnails {projectId, documentIds}` |

The save order: the GLB is written first (the only step that can fail the save), then the image is
rendered, written, and the row pointed at it with `await ProjectStore.setDocumentThumbnail(id, path)`
— one merging manifest write (CAS on a folder project, the stored manifest on a browser project),
awaited before the save's `rescanDocuments()`. Then the row's previous sidecar and a legacy
hash-less `<id>.png` of the same id are deleted. **Any failure after the GLB removes the pointer**
— the card shows the placeholder, never a stale picture — and the save still reports success. A
read-only backend or a document without a manifest row writes nothing.

**Where the verb lives (plan-2355).** Two registry commands share one rule, one loop and one dialog: `project.regenerateThumbnails {projectId}` (whole project) and `project.regenerateDocumentThumbnails {projectId, documentIds}` (class `edit`, a job for long runs, at most 500 ids, unknown ids refused by name before anything runs). Views only resolve what they act on to ids (a folder node -> every document below it, a multi-selection -> its ids) and pass them; the pure menu rules are in `src/core/hmi/projects/regenerate-thumbnail-menu.ts`. Every menu item is disabled with the command's refusal as tooltip, never hidden. The planner library panel does not offer it.

**In-place rule.** When the only target is the open, clean document outside the editor mode, the picture is rendered from the live view through the one writer: no reload, no dialog (silent run; failures reach the dashboard message line). The run captures project, document and `viewer.loadGeneration` first and the writer re-checks them before the capture and before the pointer commit, so a switch during the render writes nothing. An open dirty document is refused (save first). Every other run swaps the workspace and re-opens the previous project, document and mode at the end, also after Cancel or an error.

**Validity check.** No image is written for empty or non-finite bounds, a lost WebGL context, or an
image without a single visible pixel.

**Delete safety.** Every delete goes through `deleteThumbnailSidecar`, which removes only a
project-root sidecar of exactly that document id (`.thumbnails/<enc(id)>.<hash8>.<ext>` or the legacy
`<enc(id)>.png`) in the backend that owns the document. A pointer a manifest names by hand — a URL,
an absolute path, `../models/x.glb`, another id's file — is never deleted.

**Output**: 512×512, rendered internally at 1024² and downscaled in one `drawImage` step,
transparent background. WebP at quality 0.85 with alpha; where the browser cannot encode WebP
(Safari) the encoder's actual result decides and a PNG is written under `.png` — never PNG bytes under
`.webp`. Supersampling rather than MSAA, because MSAA is resolved away by the first composer
intermediate (three.js #23300).

**Camera**: one fixed 3/4 view (front-right, slightly above, direction `(1, 0.75, 1)`) fitted to the
bounding sphere of the complete content (`r / sin(fov/2) × 1.15`). There is no per-document camera.

**One rule for every document** (plan-716: asset = document = model). Whoever saves — the editor,
the planner, an MCP replace — the same function renders the same thing: the viewer's document
content (`documentContentRoots`: the model root plus the planner's layout root), cloned by
`captureDocument` (`src/core/thumbnails/thumbnail-content.ts`) into the renderer's private studio
scene, each content root at its live world transform. The live scene is never rendered and never
changed; the clone shares geometry and materials with it and frees only what it owns.

**What is in the picture**: what the file contains, under ONE predicate
(`isThumbnailExcludedNode`). A **placed reference is file content**: the PlacementInstancer
materialises it as `_rvBakeChunk` meshes and keep meshes under the reference node, and the capture
keeps them — although the GLB export drops chunks (the file stores the reference node; the load
rebuilds the chunks). Left out, with their subtrees: spawned MUs, gizmos, ghosts, highlight
overlays, raycast BVH helpers, the planner floor and guides (`_layoutFloor`, `_floorGizmo*`,
`_layoutSnapGuide`, `_layoutNeighborGuide`, `_layoutNeighborDistance`, `_layoutSelectionPivot`),
three.js helpers (grid), every other runtime helper of the export table (`isRuntimeHelperNode`), and
the editor's BatchedMesh arenas — the clone is taken in arena capture mode, so their source meshes
are cloned instead and an arena would draw them twice. Nodes hidden only in the view are shown;
`rv.Hidden` and authored-inactive nodes stay out with everything below them. Drives stay where they
are. Only layer-0 drawables count for the framing and reach the picture, so overlay layers never do.
The save waits (at most 5 s, `SCENE_READY_WAIT_MS`) for `viewer.whenSceneReady()` — every placement
materialised — so the framing is computed over the complete content.

**Look**: one hard-coded snapshot of the "Default" visual preset for every document
(`THUMBNAIL_LOOK` in `thumbnail-renderer.ts`) — GTAO ambient occlusion (intensity 1, radius 0.1), one
fixed directional key light, no ambient fill, no tone mapping, **no bloom** (`UnrealBloomPass` clamps
alpha to 1 and would fill the transparent background, three.js #14104) — plus a contact shadow. Only
the environment (HDRI IBL) is mirrored from the live scene. The first save of a document compiles
the studio-light variant of its materials once (three caches programs per material, so the live
view switches back without a recompile). On a WebGPU viewer the picture is the plain lit model
without GTAO and contact shadow (plan-763).

**Contact shadow**: `thumbnail-contact-shadow.ts` bakes a silhouette-true soft shadow — an
orthographic camera on the floor renders the document capture with a modified `MeshDepthMaterial` into an
alpha mask, blurred in two passes and mapped onto a plane placed just below `bounds.min.y`. The
plane is always a **sibling** of the capture and is baked **after** the framing bounds are taken, so
the framing stays about the document.

**Reading.** `resolveThumbnailUrl(backend, pointer)` (`src/core/library/resolve-document-thumbnail.ts`)
passes a pointer with a URL scheme or a leading `/` through unchanged (a value a delivered manifest
or another provider states), reads a relative pointer that names a `.thumbnails/` file
(`.thumbnails/x` or `<Category>/.thumbnails/x`, no `..`) through `backend.readDocumentUrl` — a blob
URL for a folder or browser project, a plain or (encrypted deploy) decrypted blob URL for a bundled
one — and answers `null` for anything else or on a read/decrypt error. It never probes a
conventional path. At most 4 reads run at once. The session URL store
(`rv-thumbnail-url-store.ts`) shares one URL per `backend + pointer` between all cards, refcounts it,
releases idle entries oldest first past 500, and releases everything on a project switch and on
viewer dispose. Cards render `<img loading="lazy" decoding="async" width height>`; a missing pointer
or a load error shows the type tile.

**Regenerate thumbnails (plan-776 #20).** The one explicit exception to "only a save renders": the
project row's ⋮ menu on the dashboard's project list offers *Regenerate thumbnails*, which re-renders
the thumbnail of EVERY document of that project. It is ONE registry command,
`project.regenerateThumbnails` (`{ projectId }`; MCP: `web_execute`, runs as a job), and it renders
through exactly the save path: each document is opened in the viewer through the open funnel
(`SceneStore.openDocument(id, { background: true })` — no recents entry, URL or resume pair), the run
waits for `whenSceneReady()` (every placed reference materialised, at most 120 s per document), and
`writeDocumentThumbnail` renders, validates, writes the hashed sidecar, cleans up the old one and
points the row. **Not offscreen**, deliberately: a document's nested placements are materialised by
the viewer's `PlacementInstancer` into the viewer's `NodeRegistry` and scene-ready gate, so a private
`ModelCache` bake would render the document without its placed references. At the end the previous
document (or bundled model / empty workspace) and the mode are opened again; the editor is parked in
the first non-editor mode during the run. The rule (`regenerateThumbnailsEnabled` — the menu item's
tooltip and the tool's refusal): disabled for a read-only project (bundled, hosted,
`!backend.writable`), while there is unsaved work, and while a run is in progress. A linked folder
that is not open is opened first, like *Open* does (a lapsed grant is asked for again; refused access
aborts the run with a message). A dialog shows `3 / 12` and the current document; *Cancel* stops
after the current document (written thumbnails stay); the result names every failure by document
(open failed, recovered autosave draft — not rendered, or nothing renderable). Modules:
`rv-thumbnail-regenerate-commands.ts` (descriptor, rule, project-open step — light, the dashboard
imports it), `rv-thumbnail-regenerate.ts` (the loop, loaded lazily on the first run; guard 9.5 forbids
it on the read side), `rv-thumbnail-regenerate-progress.ts` (the progress + Cancel store the
dashboard's `RegenerateThumbnailsDialog` reads). Browsing still never loads a GLB.

**Not migrated.** Existing projects, Unity exports and fresh imports show placeholders until a
document is saved (or, in a writable project, *Regenerate thumbnails* is run); the old hash-less `.thumbnails/<id>.png` files are ignored by the reader and
deleted by the next save of that id. The Cache API buckets of the former render-on-view cache
(`rv-thumbnails-v4/v3/v2`, `rv-planner-thumbnails`) are deleted once per page by the URL store.
Built-in library assets have no save-in-place yet: their catalog carries the `thumbnail` field and
the reader, and they show placeholders until a sidecar exists in their category folder
(`build-local-library-catalog.mjs` derives the field from it on every build).

## Deployment Configuration (settings.json)

Place a `settings.json` in `public/` (or next to `index.html` in production) to configure the viewer at deployment level. The file is fetched with cache-busting before React mounts, so settings apply immediately without flicker.

A documented example is provided in `public/settings.example.json` — copy it to `public/settings.json` and edit as needed.

### Model sharing

`share.allowed: false` in `settings.json` locks model sharing off, regardless of the browser's
saved choice, and disables the **Enable model sharing** switch in Settings > Sharing.
`share.default: true` starts sharing enabled until the user switches it off; demo publishes
(`/demo`, `/demo-beta`, `/dev` with `--demo`) inject this default. With neither key, sharing is
allowed and initially off. The per-browser choice is stored as `rv-share-enabled` (`1` / `0`).
The Share button and document menu dispatch `share.open`, which requests the human dialog;
each upload still requires an e-mail address and acceptance of the terms.

### Model signature and provenance

Deploys can embed an Ed25519 provenance signature in the default scene extras:
`scenes[scene ?? 0].extras.rv_sig`. The signature covers the complete finished
GLB byte stream. The signer temporarily substitutes a fixed 88-character
standard-Base64 placeholder, so verification does not reserialize JSON or
depend on property order.

At runtime the loader verifies every GLB before `GLTFLoader.parseAsync()`.
Unsigned models keep the existing behavior. A valid signature enables model
logic immediately. An invalid signature, or a browser that cannot verify
Ed25519, still loads geometry and HMI but gates simulation ticks, component
events, behaviors, and runtime component initialization. The provenance banner
lets the user explicitly activate logic; that decision is stored per model as
`rv-sig-unlock:<modelName>`. Local files use their filename as the stable model
identity instead of their temporary `blob:` URL.

Signed models are self-contained: if `rv_sig` exists, the loader never applies
a neighboring `.kin.json` sidecar, regardless of whether verification succeeds.

Deployment signing is Node-only:

```bash
# PKCS#8 Ed25519 private key, either PEM text or Base64-encoded PEM.
# Never expose this as a VITE_ variable.
set RV_SIGN_PRIVATE_KEY=<private-key>
npm run deploy
```

Public deploys sign retained GLBs after model pruning. Private deploys sign each
plaintext project GLB before optional RVE1 encryption. When signing is enabled,
all GLBs are uploaded even if the remote file has the same size, because a new
valid signature can change bytes without changing length.

Commercial customer keys use a root-certified `rv_key` object. The customer
keeps its Ed25519 private key and receives a certificate for its raw public key:

```bash
node scripts/rv-issue-customer-key.mjs \
  --pub <44-character-padded-public-key> \
  --org "Customer Organization" \
  --out customer-cert.json

set RV_SIGN_PRIVATE_KEY=<customer-private-key>
set RV_SIGN_CUSTOMER_CERT=C:\secure\customer-cert.json
npm run deploy:private
```

The deploy fails if the customer certificate is not root-certified or its
public key does not match `RV_SIGN_PRIVATE_KEY`. Verify a generated artifact
without deploying it:

```bash
node scripts/rv-sign-glb.mjs --verify dist/models/machine.glb
```

### Published models (CONNECT `model_changed`)

A model pushed to a running CONNECT gateway (`POST /model`) reaches the viewer over the WebSocket as
`model_changed`, carrying the model name, the URL it is actually served under and a **revision**
counter. Two rules govern what happens next, and both exist because the previous behaviour — a blanket
`window.location.reload()` — violated them.

**The user's selection is never overridden. Only the contents of their selection are refreshed.**

| Situation | Behaviour |
|-----------|-----------|
| the published model is new | it appears in the model selection; nothing is disturbed |
| the published model is the one currently open | its geometry reloads in place |
| another model is open | nothing happens |
| the open model, but there is unsaved work | a hint offering the choice, never an automatic load |
| no model is open | only the catalogue is updated — an empty scene is a decision, not an invitation |

Who does what:

- `signal-transport-core.ts` forwards the announcement out of the worker instead of discarding it.
- `websocket-realtime-interface.ts` checks that the gateway is the page's own origin
  (`isSameOriginWsTarget`, scheme + host + port including implicit ones) and emits a typed event.
  It performs no action of its own — a page can hold three of these clients (InterfaceManager,
  the per-model one in `ConnectPlugin`, and the inheriting `CtrlXInterface`).
- `rv-model-update-coordinator.ts` is the single actor. It deduplicates by canonical URL **and**
  revision, discards announcements carrying an older revision, and decides per the table above.
- `rv-model-catalog.ts` owns model identity: the **canonical URL** (catalogue key, `localStorage`
  entry, scene-draft key — never rewritten) versus the **fetch URL** (`?v=<revision>`, used at the
  download and nowhere else), plus the catalogue signal that reaches both `SceneStore` and the login
  gate's picker.
- `rv-view-state.ts` captures and restores the complete view — projection, position, quaternion,
  controls target and zoom — because both `loadModel()` and `loadScene()` re-fit the camera. FPV and
  Follow are left alone; they drive the camera every frame.

A model published while the browser was closed or the socket was down is picked up on the next load
from `GET /model/manifest`, laid **additively** over the catalogue the viewer resolved for itself
(`models.json` stays authoritative where it exists). There is no polling.

### CONNECT embedded demo gate

CONNECT's `-PublicDemo` bundle injects `ui.initialContexts: ["connect-embed"]` and an empty
`defaultModel`. The viewer then starts with the CONNECT panel and a minimal CTA shell instead of
restoring a model, scene, or workspace mode. Starting the bundled demo unlocks the regular HMI.
The bundle also carries the AGPL license and an exact corresponding-source link.

In this context the **Models** panel shows exactly one row — the bundled demo. Clicking it starts
the demo, and the **×** on the active row closes it, returning to the non-persisted gate with the
panel still open. Both paths run through `connect-embed-actions.ts`, never through
`SceneStore.openBuiltin` (which would persist a draft the embed context does not want). There is
no demo chip and no close button over the viewport.

### AAS resolution contract

An AAS surface only appears when the link can actually be resolved. The resolvability is decided
against the ONE active AAS source (`getActiveAasSource()`, see *Project AASX* below) and written to
`node.userData._rvAasResolution`; tooltip, detail panel, inspector button, doc-mode click, sidebar
counter and "Add to Cart" all read that one marking.

| State | Meaning | UI |
|-------|---------|----|
| `resolved` | `aasx/index.json` available, id known | shown |
| `unknown-id` | index available, id not in it | **hidden** |
| `index-missing` | index not shipped (404 / SPA fallback) | **hidden** |
| `index-error` | network failure, 5xx, broken JSON | visible error |
| `pending` | not determined yet | renders nothing |

A deployment without an AASX payload (the CONNECT embed strips the whole `aasx/` folder) therefore
shows no AAS UI at all instead of a red error on every motor hover. A *broken* index keeps its
visible error on purpose — hiding it would mask a broken deployment.

AAS links come **only from authored data** — an `AASLink` in the GLB's rv_extras, an rv-extras
overlay, or a model plugin that remaps an authored link (`remapAasLink`). A node's name never
attaches one: the former name rule (`/motor|antrieb/i`, `/^drive/i` → the SEW KA47 demo shell)
was removed because it put the demo datasheet on customer motors. Every authored link is marked
`pending` synchronously and classified by `resolveAasSubtree()`, which is driven from the viewer's
`model-loaded` and `layout-content-added` events so it also runs in modes where `AasLinkPlugin`
is not loaded. Every change of a source's index (scan, import, project switch) re-classifies the
scene: the source `revision` is part of the pass key, and a pass whose revision moved on while it
read the index drops its result.

### Project AASX (plan-596)

A **Projekt-AASX** is an `.aasx` file directly in `<project>/aasx/` (flat — subfolders are not
scanned). An `AASLink` references it by its **AAS id** (`AASLink.AASId`, unchanged — no new field,
no export change); the project index maps the id to the file.

**Sources** (`src/core/aas/rv-aas-source.ts`). Every AAS surface — tooltip, detail panel, PDF
viewer, order manager, layout planner, resolution pass — reads `getActiveAasSource()`:

| Source | Reads | Notes |
|--------|-------|-------|
| `ProjectAasSource` | the open project's `aasx/` through its `ProjectBackend` | folder: lazy `File`, ranged reads; bundled: decrypted by the backend; browser: OPFS |
| `UrlAasSource` | a deployed `aasx/` directory (`public/aasx`, or the model's explicit `pluginConfig['aas-link'].assetsBasePath` + `aasx/`) | through the decrypt seam; HTTP range reads on unencrypted deploys |
| `MergedAasSource` | project over deploy | **the project wins per AAS id**; the deploy-wide index stays the fallback for ids a project does not ship |

`lookupAas(source, id)` returns the entry **with the source that listed it**, and the archive is
opened from exactly that source — a file name present in both never mixes up two archives.

**Index** (`src/core/aas/rv-aasx-project-index.ts`). When a project is adopted, after an import and
on `rescanProjectAasx()`, a `folder` or `browser` project scans `aasx/*.aasx`: stat (size +
`lastModified`) against the stored index, parse only what changed (4 in parallel, a broken file is
recorded and the scan goes on), drop removed files, resolve a duplicate id to the alphabetically
first file (Problems entry `aasx-duplicate-id`; unreadable files → `aasx-unreadable`). The result is
written as `aasx/index.json` only when it changed **and** the backend is writable and still the open
project; a read-only folder keeps it in memory. Runs are serialised per backend: a request during a
run folds into ONE follow-up run, and only the last run writes. A `bundled` (hosted) project never
scans — its `listAllFiles` is a manifest listing without AASX — it reads the delivered
`aasx/index.json` only.

`aasx/index.json` (project format; the reader also accepts the flat deploy-wide format):

```json
{
  "version": 1,
  "generator": "realvirtual-web",
  "entries": { "<aas id>": { "file": "24_Festo.aasx", "idShort": "…", "productName": "Servo motor", "manufacturer": "Festo SE & Co. KG", "globalAssetId": "…" } },
  "files": { "24_Festo.aasx": { "size": 953121, "lastModified": 1754235960000, "aasIds": ["<aas id>"], "shells": [ … ] } },
  "duplicates": { "<aas id>": ["a.aasx", "b.aasx"] }
}
```

**Reading archives** (`src/core/aas/rv-aasx-package.ts`, zip.js, dynamically imported). Only the
ZIP directory, `[Content_Types].xml`, the OPC relationships (`_rels/.rels` → `aasx-origin` →
`aas-spec`, with or without `www.`) and the AAS spec part are read — a 127 MB AASX costs about
70 KB at scan time. XML (V1/V2/V3) and JSON are normalised into one model; nameplate values are
found by IRDI (`0173-1#02-AAW338` product designation, `0173-1#02-AAO677` manufacturer) with the
`idShort` as fallback. The detail of an id shows **that shell** and only its referenced submodels;
PDF types come from `mimeType` (V2) or `contentType` (V3).

**On demand.** A model start reads the index only (search text = product name, manufacturer,
idShort); an archive is opened when a tooltip, the detail panel or a PDF asks for it — at most 2
opens at a time, at most 3 packages kept open (LRU: the reader is closed and its object URLs are
revoked), and a project switch releases every package of the previous project. AAS-generated
`_rvPdfLinks` are written when a detail is loaded and **replaced** (never appended) on reload;
links of other origins stay.

**Inspector.** `AASLink.AASId` has its own renderer (`rv-aaslink-aasid-field-renderer.tsx`): a
dropdown of the active index (`<product name | idShort> — <file>`), *Other ID…* for free text, a
visible "AAS ID not found in project" for a value the index does not know, and — in a writable
project — **Import AASX…**, which copies the picked file to `aasx/` under a free name (`-2`, `-3`),
rescans and sets the id (with a second dropdown when the file holds several shells). Every write is
the inspector's undoable `setField` op.

Hosted and password-protected deploys carry `aasx/` like any other project content; see
`doc-deploy.md` § *Password protection* for the encryption of AASX files.

### Mirrored external AAS documents

A type AAS often links its manuals on the manufacturer's site (a File value `https://…`) instead
of shipping them. Such sites send no CORS headers, so the overlay reader cannot fetch them and the
link opens in a **new browser tab** — the default, unchanged.

To open them **inline** instead, mirror them into the project (opt-in, per project):

```bash
node scripts/mirror-aas-documents.mjs --project <project dir>
#   [--max-total-mb 500] [--max-file-mb 100] [--exclude-manufacturer <regex>] [--refresh] [--dry-run]
```

The tool reads every `aasx/**/*.aasx` of the project, downloads each external PDF once into
`docs/aas/<url-hash>-<file>.pdf` and writes `docs/aas/mirror.json`
(`documents: { url → { path, sha256, size, fetchedAt, etag?, lastModified?, sources } }`).
Identical bytes behind several addresses (one per language) are stored once. A re-run revalidates
with ETag / Last-Modified and skips unchanged files; failures (not a PDF, too large, HTTP errors)
are listed, never fatal (exit code 1 when any failed).

**The presence of `docs/aas/mirror.json` is the opt-in** — there is no project.json flag. When the
open project has one (`src/core/aas/rv-aas-document-mirror.ts`, loaded on model load and before a
maintenance document button is enabled), `openPdfViewer()` resolves a `{ type: 'external' }`
source it lists to the project copy, read through the project backend (same-origin on a hosted
deploy, decrypted on an encrypted one), and opens it in the overlay — `#page=N` of the address
becomes the initial page, so a maintenance step's *"Betriebsanleitung, S. 18"* lands on page 18.
An address the mapping does not list, or a project without the file, still opens a new tab.
Entries whose path is not a plain relative path under `docs/` are ignored. In a customer repo the
PDFs belong in Git LFS (`*.pdf`).

### Settings Priority

```
URL Params  >  settings.json  >  localStorage  >  Code DEFAULTS
```

Each settings store (`visual`, `search`, `interface`) follows this 3-layer merge:
1. **DEFAULTS** — Hardcoded in each store module
2. **localStorage** — User's persisted preferences (overrides DEFAULTS)
3. **settings.json** — Deployment config (overrides localStorage per-field via `??`)

### Example settings.json

```json
{
  "lockSettings": true,
  "hideWelcomeModal": true,
  "defaultModel": "models/customer-line.glb",
  "visual": {
    "shadows": true,
    "shadowStrength": 0.5,
    "lightIntensity": 1.0
  },
  "interface": {
    "activeType": "websocket-realtime",
    "autoConnect": true,
    "wsAddress": "192.168.1.100",
    "wsPort": 7000
  }
}
```

### Lock Mode

- **Workspace `mode.lock`** — Deployment lock, highest priority across document changes.
  Link/model receiver locks have a document lifetime and keep simulation controls visible;
  see [receiver workspace locks](#receiver-workspace-locks-beta).
- **`lockSettings: true`** — Hides the Settings gear button entirely. All `save*()` functions become no-ops (lock guard). End users see only the 3D scene and HMI overlay.
- **`lockedTabs: ["interfaces", "devtools"]`** — Hides only specific tabs in the Settings dialog. The gear button remains visible for unlocked tabs.
- **`hideWelcomeModal: true`** — Suppresses the welcome/about dialog on first visit.
- **`defaultModel: "models/demo.glb"`** — Pre-selects a model on load (can be a filename or full URL).

`lockSettings` is an admin override — it only comes from `settings.json` or the `?lockSettings` URL param, never from localStorage.

### Context Visibility Overrides

Control which HMI elements are visible or hidden based on active "contexts" (e.g. `fpv`, `planner`, `maintenance`, `xr`, `kiosk`). Rules are declared per UI element with `hiddenIn` and `shownOnlyIn`:

The rules live under the `ui` key as `visibilityOverrides` (`UIContextConfig` in
`src/core/rv-app-config.ts`):

```json
{
  "ui": {
    "initialContexts": ["kiosk"],
    "visibilityOverrides": {
      "kpi-bar":      { "hiddenIn": ["fpv", "xr"] },
      "bottom-bar":   { "hiddenIn": ["fpv", "xr", "planner"] },
      "button-panel": { "hiddenIn": ["xr"] },
      "top-bar":      { "hiddenIn": ["xr"] },
      "messages":     { "hiddenIn": ["fpv", "planner"] },
      "views":        { "hiddenIn": ["fpv", "planner"] },
      "kiosk-overlay": { "shownOnlyIn": ["kiosk"] }
    }
  }
}
```

**Rule semantics:**
- `hiddenIn: ["fpv", "xr"]` — element is hidden when ANY of these contexts is active
- `shownOnlyIn: ["kiosk"]` — element is visible ONLY when ALL listed contexts are active
- No rule → always visible (default)
- Rules compose with the existing `H` key HMI toggle via AND logic

**Built-in contexts:** `fpv` (first-person view), `planner` (layout planner), `maintenance`, `xr` (VR/AR), `kiosk`

Plugins activate/deactivate contexts programmatically:

```typescript
import { activateContext, deactivateContext, setContext } from './core/hmi/ui-context-store';

activateContext('fpv');     // Hides elements with hiddenIn: ['fpv']
deactivateContext('fpv');   // Restores visibility
setContext('kiosk', true);  // Convenience toggle
```

React components subscribe via the `useUIVisible()` hook:

```typescript
import { useUIVisible } from './core/hmi/ui-context-store';

function KpiBar() {
  const visible = useUIVisible('kpi-bar', { hiddenIn: ['fpv', 'xr'] });
  if (!visible) return null;
  // ...
}
```

### URL Parameter Overrides

| Parameter | Effect |
|-----------|--------|
| `?lockSettings` | Locks settings (highest priority) |
| `?lockSettings=false` | Explicitly unlocks |
| `?model=models/demo.glb` | Load specific model |
| `?mode=<id>` | Boot into a workspace mode (`viewer`, `hmi`, `des`, `planner`, `commissioning`, `editor`) |
| `?doc=new&mode=editor` | Editor entry: mint a new document, open the editor and the CAD import dialog |
| `?renderer=webgpu` | Use WebGPU renderer |
| `?option=<id>` | Load a **model variant** (see below) |
| `?recording=1` | Recording mode for the tutorial recorder (plan-2240, set by `scripts/tutorial/run.mjs`): no toolbar tooltips (MUI hover/focus/touch listeners off, controlled action-group tooltips and native `title`s of the toolbars suppressed, `aria-label` stays), the Problems panel does not open by itself and stores no acknowledgements, no startup dialog opens by itself (welcome, Projects dashboard incl. the missing-document and hosted-start openings, news, opener, demo-welcome, autoquality). Manual opening, problem reports and domain tooltips (3D hover cards, chart tooltips) stay. Also installs the `window.__rvRecording` seam. Without the flag nothing changes |
| `?recordingWelcome=1` | With `?recording=1` only: the welcome dialog may still open itself (the recorder adds it for storyboards with `welcome: "show"`) |

#### `?option=` — deep-link model variants

A model folder may declare variants of the SAME GLB in `models/<name>/model-options.ts` —
different supplier data on identical geometry, applied by that model's `applyModelOption`.
Two lists exist:

- **`modelOptions`** — variants offered as extra rows in the model selector.
- **`deepLinkOptions`** — variants reachable ONLY by URL, never listed in the UI.

`DemoRealvirtualWeb` uses the second list for its `bosch` and `sew` AAS mappings: three
near-identical rows in the model list confused more than they helped, so the variants are
deep-link-only. `?option=bosch` and `?option=sew` still work, survive a reload, and are
shareable:

```
/?option=bosch
/?scene=builtin:DemoRealvirtualWeb.glb&option=sew
```

`ModelOptionPlugin` **always** runs the model's apply callback on `onModelLoaded` — with
`optionId = null` when no option is active. A model uses that call to normalize the GLB back
to its default variant (e.g. nodes hard-wired to a non-default supplier in the export), so
switching away from an option does not leave the previous variant applied.

`option` is a **top-level** query parameter and is deliberately not folded into the
`scene=builtin:` value — the boot matcher compares that value against a filename. It is kept
across scene-URL rewrites for the base model it belongs to, and removed when switching to a
model that does not declare it (otherwise a stale `option` would keep applying).

### API (for plugins/custom code)

```typescript
import { getAppConfig, isSettingsLocked, isTabLocked } from './core/hmi/rv-app-config';

// Read config values
const config = getAppConfig();
if (config.interface?.autoConnect) { /* ... */ }

// Check lock state
if (isSettingsLocked()) { /* hide settings UI */ }
if (isTabLocked('interfaces')) { /* hide interfaces tab */ }
```

### How Stores Use Config

Each settings store internally calls `getAppConfig()` — no signature changes needed at call sites:

```typescript
// In loadVisualSettings():
const fromStorage = loadFromLocalStorage();           // Layer 1+2
const override = getAppConfig().visual;                // Layer 3
if (!override) return fromStorage;
return {
  shadows: override.shadows ?? fromStorage.shadows,    // config wins if set
  lightIntensity: override.lightIntensity ?? fromStorage.lightIntensity,
  // ...
};

// In saveVisualSettings():
if (isSettingsLocked()) return;  // Lock guard — no-op when locked
localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
```

## News

An opt-in, fail-silent feed of product announcements (`src/core/news-store.ts`,
`src/core/hmi/NewsDialog.tsx`). Two independent queues feed the same dialog: the public
WEB queue fetched directly from the portal, and the CONNECT queue proxied by a connected
gateway. The dialog joins the startup chain via `startup-modal-coordinator.ts`, so it
never collides with the welcome or auto-quality modals.

### Deployment gating

The WEB queue is fail-closed. `fetchUnseenNews()` issues a request only when
`settings.json` carries both fields:

```json
{
  "news": {
    "enabled": true,
    "apiUrl": "https://download.realvirtual.io/news/api/v1"
  }
}
```

`enabled` must be exactly `true`, and `apiUrl` must be an absolute HTTP(S) URL **without
query or fragment** — the store appends `?target=web` itself. Anything else resolves to
`null` and no request happens. Private, customer and self-hosted deployments omit the
block entirely and therefore make zero external requests.

Two further gates are evaluated before `fetch` is referenced at all:

| Gate | Effect |
|------|--------|
| Already fetched this session | At most one WEB request per page load |
| Running inside a CONNECT embed | WEB fetch suppressed — news arrive through the gateway instead, so no duplicate dialog appears |

### Contract v1

```json
{ "contract": 1, "items": [ { "id": "…", "title": "…", "body": "…", "link": null,
  "validFrom": "…", "validTo": null, "updatedAt": "…" } ] }
```

Validation is all-or-nothing: a wrong `contract` value, a malformed item, or a `link`
that is not `http:`/`https:` discards the entire response. Duplicate ids are dropped and
the list is capped at 20 items. The request aborts after 5 s (`NEWS_FETCH_TIMEOUT_MS`).
Every failure path — offline, timeout, non-2xx, structural error — yields an empty queue
with no banner and without blocking startup. Item bodies are rendered through
`SafeMarkdown`, never as raw HTML.

### Seen state

| Queue | Storage | Acknowledgement |
|-------|---------|-----------------|
| WEB | `localStorage['rv-news-seen']` | `markNewsSeen(id)` — local only |
| CONNECT | Gateway-side `news-seen.json` | `markConnectNewsSeen(id)` — drops the item locally, then `POST /news/seen`; the gateway stays the source of truth |

## Publishing

### Public Demo

The standard publish workflow deploys to `https://web.realvirtual.io/{demoName}/`:

1. **Unity:** Tools → realvirtual → Export → WebViewer Tools → Publish tab
2. Select provider (Bunny CDN), enter demo name, export scene, click Publish
3. The viewer app + GLB are uploaded to the CDN

Or via Claude: `/deploy-web`

### Private Projects

Private projects publish to **unguessable URLs** at `https://web.realvirtual.io/{code}/` where `{code}` is a 32-character hex string (128-bit entropy). Each project is fully self-contained — its own GLB models, plugins, and settings.

**Local project structure:**

```
Assets/realvirtual-WebViewer-Private~/projects/
  acme3dhmi/                          # Project folder
    project.json                      # Metadata: name, code, settings
    index.ts                          # Project-level plugins (optional)
    models/
      CL Digital Twin V100.glb        # Customer-specific GLBs
    models/CL Digital Twin V100/
      index.ts                        # Model-specific plugins (optional)
    plugins/
      customer-hmi.ts                 # Plugin source files
```

**project.json format:**

```json
{
  "name": "Acme 3D HMI",
  "code": "a9d6c728c2a7006e52e55c03a174efbf",
  "created": "2026-04-03",
  "lastPublished": "",
  "settings": {
    "defaultModel": "CL Digital Twin V100.glb"
  }
}
```

**Unity workflow:**

1. Open the **Private** tab in WebViewer Tools
2. Click **New Project** (or create the folder structure manually)
3. Open your customer scene, click **Export Scene** on the project card
4. Optionally write an `index.ts` for project-specific plugins
5. Click **Publish** — stages, compiles plugins, uploads to CDN
6. Share the URL: `https://web.realvirtual.io/{code}/`

Or via Claude: `/deploy-web-private`

**How it works:**

- The shared app bundle (`index.html`, `assets/`) is copied from `dist/` — no separate Vite build per project
- Project `index.ts` is compiled to `project-plugin.js` via esbuild (<1s)
- Model-specific `index.ts` compiled to `model-plugin.js` in the model's subfolder
- At runtime, the viewer loads `project-plugin.js` and `model-plugin.js` via dynamic `import()` and calls `setup(viewer)`
- Customer GLBs never touch `public/models/` — they stay in the private project folder

### Project-Specific Plugins (index.ts)

Project plugins control which plugins are active and can disable standard plugins. The viewer instance is injected — no direct imports from the app source needed.

**Project-level** (applies to all models in the project):

```ts
import type { RVViewer } from 'realvirtual-webviewer';
import { CustomerHmiPlugin } from './plugins/customer-hmi';

export default function setup(viewer: RVViewer): void {
  viewer.use(new CustomerHmiPlugin());
  viewer.disablePlugin('kpi-demo');      // Disable standard plugins
  viewer.disablePlugin('test-axes');
}
```

**Model-level** (applies only to a specific model):

```ts
import type { RVViewer } from 'realvirtual-webviewer';

export default function setup(viewer: RVViewer): void {
  viewer.disablePlugin('sensor-monitor');  // Not needed for this model
}
```

**`disablePlugin(id)` API:**

- Removes the plugin from all tick callbacks (`onFixedUpdatePre/Post`, `onRender`)
- Skips the plugin in lifecycle callbacks (`onModelLoaded`, `onModelCleared`, `onConnectionStateChanged`)
- Works on **any** plugin, core ones included — only `removePlugin()` refuses `core: true`
- `dispose()` is still called for disabled plugins (prevents memory leaks)

### CDN Structure

```
https://web.realvirtual.io/
  demo/                              # Public demo
    index.html, assets/*, models/demo.glb
  a9d6c728c2a7006e52e55c03a174efbf/  # Private project (root-level)
    index.html                       # Same app bundle
    assets/                          # Same JS/CSS
    project-plugin.js                # Compiled from project index.ts
    models/
      CL Digital Twin V100.glb       # Customer-specific
    settings.json                    # Project-specific config
```

Security is based on URL unguessability (128-bit entropy, same principle as Google Docs share links). HTTPS is enforced by Bunny CDN.

## GLB Extras Format

The GLB export stores component data in `node.extras.realvirtual`:

```json
{
  "extras": {
    "realvirtual": {
      "Drive": { "Direction": "LinearX", "TargetSpeed": 500.0, "Acceleration": 100.0 },
      "TransportSurface": { "SurfaceSpeed": 500.0, "BoxCollider": { "center": [0,0.5,0], "size": [2,0.1,0.5] } },
      "Sensor": { "BoxCollider": { "center": [0,0,0], "size": [0.1,0.2,0.5] } }
    }
  }
}
```

Enums as strings, component references as `{ type: "ComponentReference", path: "...", componentType: "..." }`.

## Documents — one content type (plan-413)

A project used to have three kinds of thing: a **model** you opened, a **scene**
you edited, a **library asset** you referenced. Since plan-397 they are the same
bytes — a GLB — so the distinction had stopped describing anything. plan-413
collapsed them into one: a **document**.

| Term | Meaning |
|---|---|
| **Document** | The one content type: a GLB with an `id`, a classification and a revision. |
| **Scene** / **Asset** | **Roles**, not types. A "scene" is a document you open, an "asset" is one you reference — the same file can be both. |
| **Level** | What a document says it *is*: **Part**, **Assembly**, **Plant** or **Scene**. Optional; a document without one shows as *Unclassified*. |
| **Tags** | Free-form labels beside the level. The tag input autocompletes from the tags already used in the project — enough governance to stop a synonym thicket, not enough to be a taxonomy. |

**The classification lives inside the GLB**, in the default scene's extras — not
in a manifest. That is the whole point: a share link is one URL, a copy between
libraries is a byte copy, an export is a download, and none of them has a
sidecar on the other end. `project.json` caches it for listing; when the two
disagree, **the file wins**. The same vocabulary drives the share dialog
(`rv_share`), so a shared assembly arrives as an assembly.

### Picking a project: Add and New (plan-743)

The dashboard's first screen is a flat list in two sections — **Bundled** (the
shipped demo) and **Projects** — with two verbs in the Projects header:

- **Add** links a folder you already have. One picker, one directory listing,
  and the listing decides what it was: a folder with its own `project.json` is
  linked and opened; a folder that merely *contains* project folders has each
  child linked and **nothing written to it**; a folder with no manifest anywhere
  is offered as a project — a recursive, uncapped `.glb` scan with a live
  counter and Cancel writes `project.json` when it finishes. Cancel leaves the
  folder exactly as it was found, because the manifest is the last step.
  Dragging an OS folder onto the dashboard does the same thing.
- **New** asks for a name and a location (the parent folder is remembered), and
  shows the canonical folder name live before it creates anything.

There is **no workspace root** any more, and no "Switch workspace". Every
project carries its own folder handle, so permission is asked for when a project
is opened and never when the list is drawn: a project whose grant lapsed shows a
quiet lock icon, a refused grant says so on its row, and a folder that moved
keeps its place with **Locate…** and **Remove from list** (which forgets the
link and touches no file). The implicit browser project is the last row, named
*Browser project* — "lives in this browser".

Upgrading from an older build deletes the workspace keys rather than migrating
them (see doc-persistence.md § *Retired by plan-743*); pointing **Add** at the
old workspace root once restores the whole list.

**Where you see it.** Inside a project the dashboard has **no tabs**. It shows
**one tree** (`ProjectTree.tsx`, model in
[`rv-project-tree.ts`](src/core/project/rv-project-tree.ts)): root 1 is the
project folder, roots 2..n are the attached catalogs — URL, GitHub or Asset
Manager — marked as such and restructurable only where they are writable. (A
folder on this machine is not a catalog kind any more: it is a project, opened
from Projects — plan-709 §2.6.) No catalog is another project, so there is no cross-project
reference problem to solve.

Inside the project root the folders `models` / `library` / `scenes` / `splats`
carry **no special meaning** any more; the folder path is simply the category,
and the tree is freely rearrangeable by drag or inline rename. What stays
reserved is machinery — `settings`, `connect`, `rag`, `thumbnails`, `.trash` —
grouped under one collapsed **System** node and not restructurable. Nothing is
moved on disk by *building* the tree; only an actual move writes.

**A move never breaks a reference.** Moving a GLB rewrites the manifest row's
`path` and nothing else — the document `id` every reference hangs off is
untouched. A **rename** is the same route: the row's name and the file name
follow, the id does not. Moving a non-GLB rewrites `docs-index.json`, and only
rows that already exist there.

**Every document is registered** (plan-717). There used to be two ways a
document came into being — scenes were *declared* (row written on create, id
minted once), library and models files were *discovered* (row and id re-derived
from the path on every scan). The second is why renaming a library asset used to
break references silently. Now a writable project registers everything: a file
dropped into `library/` from outside gets an authored row on the next scan
(explicitly, by the **adopt verb**, which logs what it did — the scan itself
still writes nothing), and from then on its identity is the row's, not its
path's. Read-only projects — bundled, HTTP, a folder whose write grant was
declined — are never adopted and keep showing transient scan-derived rows, which
is why they cannot rename or re-file anything.

**Collections are a row field**, shown in the catalog alongside the folder chips
a document's location produces (the folder is a place, the collection is a
choice). They used to live in a `library/library.json` sidecar that nothing ever
read back; that file is now ingested once and deleted. The one-time diff this
writes into an existing project folder, and what an OS-level file copy costs,
are in [`doc-persistence.md`](doc-persistence.md) §3.6b.

Classification chips (with counts) and a tag filter sit above the tree; the
detail pane carries the editor that writes a level and tags **into the GLB** and
then updates the manifest cache. A level nobody uses gets no chip, unless it is
the one currently selected. A reference that cannot be resolved is never
discarded: it renders as a labelled wireframe placeholder and gets an entry in
the **Problems** panel naming what was searched for (both the asset id and the
path).

**The projects dashboard on phones** (plan-458). Below the compact breakpoint
(`MOBILE_BREAKPOINT = 900`, `src/hooks/use-mobile-layout.ts`) the three columns
do not fit, so the window becomes one: the shell drops the activity-bar offset
and fills the viewport, the **tree column is not rendered at all**, and the grid
IS the screen. Navigation is a drill-down — a single tap on a folder tile goes
in, the breadcrumb goes back up, and past three levels its middle folds behind
an ellipsis menu (`collapseCrumbs`, `mobile-folder-view.ts`). The attached
libraries, whose entrance is the tree column on the desktop, appear at the
project root as tiles in their own **Libraries** section, and *Add library…*
moves into the project menu.

A tap on a document **selects** it and raises the detail pane as a bottom sheet
(55 dvh, 72 dvh ceiling — the same measures as `MobileSelectionSheet`); opening
is a second tap on **Open** inside it, so a mistyped tap never loads a large
model. Closing the sheet leaves the selection standing. **Long-press** replaces
the right-click on cards, tiles and the blank grid; it consumes its own trailing
click, so the menu never opens with a navigation behind it. The hero band
shrinks to a 44px row (`DocumentCard variant="compact"`).

Two axes decide this, not one: `useMobileLayout()` is about WIDTH (columns,
sheet, drill-down) and `useTouchDevice()` about the POINTER (long-press, 16px
inputs so iOS does not zoom on focus). A narrow desktop window is compact but
keeps its right-click; a wide touch tablet keeps three columns and gains the
long-press. Not offered on the compact layout: touch drag-and-drop — moving a
document stays a desktop verb, because the tree that is its only drop target is
not there. Desktop measures are unchanged (tree 280, detail 260, search 200).

**The tree shows the whole folder** (plan-445). It used to show four curated
listings — manifest documents, `docs-index.json` targets, `*.connect.json`,
`*.knowledge.md` — and a file in none of them was simply not there, which is why
people could not find their own drawings, scripts and notes. Now one backend
walk lists everything except viewer machinery (dot-paths — the saved previews in
`.thumbnails/` among them —, `project.json`, `docs-index.json`, an old undotted
`thumbnails/` cache), and the old distinction shows up as
**verbs** instead of as presence: a file with no reference model behind it
renders as an *inert* row — visible, selectable, no context menu, no F2, no
drag, and refused as a move/rename source by the tree rules themselves, so the
MCP write path obeys it too. `web_project_tree` is built from the same listing
call, so an agent and the screen see one tree.

**There is no *Built-in demos* root any more (plan-737).** The models a build
ships used to appear under a read-only catalog root of that name. It was removed
outright, because the demo stopped being a deploy artefact and became an ordinary
project: `public/demo-realvirtual/` in this checkout, a writable
`projects/demo-realvirtual/` in a customer workspace, and the open project itself
on the hosted demo. The root had two problems the move ends rather than
mitigates — in a customer delivery it listed the *customer's* machines under the
heading "Built-in demos", and on the demo deploy it duplicated the open project's
own rows. The demo's documents are normal project rows now, with a real path, a
real *used by*, and the verbs of a project that can actually be written to.

**Markdown has a preview and an editor.** Selecting a `*.knowledge.md` — or any
other `.md` the full view now lists — gives the detail pane *Preview | Edit*
tabs. Preview goes through the same lazy `react-markdown` chunk the node
knowledge field uses; Edit is a plain textarea (no new dependency) and is
offered only where the project is writable, saving through the ordinary
`writeDocument` seam.

**New document is a button.** The single most-used verb on the screen was a 16px
plus among three other icon buttons; it is now a contained Instrument-Blue
button in the folder header. The plus stays for anyone who learned it.

**Copy and move between sources.** A document's context menu offers *Copy to…*
and *Move to…*, listing only writable targets — a read-only project is absent
rather than greyed out. **Copy** creates a new document (new `id`, with
`copiedFrom` recording where it came from); **Move** keeps the `id` and retires
the original into the source's `.trash/`, which is what makes an existing
placement or `AssetReference` still resolve afterwards. The classification
travels because it is in the bytes. Drag-and-drop between sources is
deliberately out of scope.

**The two CONNECT bridges** (plan-446). The project browser is the one screen that shows a project
as *files*, so it carries the two verbs that lead out of the browser:

- **Show in Explorer** — in a tree row's context menu, for anything inside the open project. The
  browser cannot open a file-manager window and no web API can, so CONNECT does it:
  `POST /project/reveal` with the project-relative path (see
  `Assets/realvirtual-Connect~/doc-connect.md`, *"Show in Explorer"*). The entry
  appears only when **both** hold: the gateway advertises `revealSupported` on `/health`, **and**
  this page is local — `location.hostname` is `localhost`/`127.0.0.1`, or the gateway origin *is*
  the page origin. The second condition is not redundant: a viewer opened on a tablet through a
  forwarded port still looks like a loopback peer to CONNECT, and the window would open on the
  machine in the plant. Any refusal (403/404/409) silently retires the verb until the next
  `/health` — a convenience that fails costs its own menu entry and nothing else, so there is no
  dialog. The rule is `canRevealInExplorer` in
  [`connect-store.ts`](src/core/hmi/connect-store.ts).
- **Open in CONNECT** — on a `*.connect.json` row's detail pane, beside a **Used by** list of the
  documents whose `connectRef` names that file (0, 1 or several — the N:1 case of plan-718 made
  visible; a chip selects that document). The list is a query over the loaded manifest, never a
  stored back-reference: the manifest has one author and one direction, and a second copy of the
  fact is the one that goes stale. The verb opens `ConnectOptionsWindow` with `initialProfile` set
  to that path; the window names the profile the gateway loaded from that file and offers an
  explicit *Activate* — it never switches on open, because a profile switch restarts workers.
  **CONNECT stays the one place a configuration is written**; the browser is read-only about it by
  decision (there is deliberately no second JSON editor beside CONNECT's live working set).

**The three reference slots on the document hero card** (plan-718, plan-479). A selected document's
hero card carries the references that belong to it, as Unity-style reference fields: **CONNECT**
(`connectRef` → a `*.connect.json`), **PLUGIN** (`scriptRef` → a `.ts`/`.tsx` under the project's
`plugins/`) and **KNOWLEDGE** (`knowledgeRef` → a `*.knowledge.md` or `.md`). All three behave the
same way: drag the file's card onto the slot to bind it, the chip then shows the file name, a click
on it reveals the file in the tree, the **×** clears the binding — and each is equally reachable
without a mouse through the card's *Bind CONNECT configuration… / Bind plugin… / Bind knowledge
file…* menu entries, which open a keyboard-driven picker listing only the project's valid
candidates. A drop the slot cannot accept says why, in the card's own notice box, instead of failing
quietly. `project.json` is never edited by hand for any of this, and `web_execute("document.bind", {document, field, ref})` is the same
write over MCP.

The PLUGIN slot has one thing the other two do not: a **runtime state**. Its chip reports not only
that a file is bound but what happened to it on the last model load — *loaded* (from this build or
from the project at run time), *missing* (the file is not in the project), *no exports* (the file
carries no `registerModelPlugins`/`unregisterModelPlugins` pair, found by reading the source, never
by running it), or *failed* (the import or the registration threw), each with the detail on hover.
That diagnosis used to exist only as a `debugWarn` in the browser console. Because a document names
its module directly, the module may be the plugin file itself — a collecting `plugins/index.ts` is
no longer needed. Authoring rules: [`doc-scripting.md`](doc-scripting.md), *Project code*.

Details: [`doc-persistence.md`](doc-persistence.md) §2.0-0, §3.6a, §3.6b, §3.7, §3.10.

## Document Storage — everything the user owns IS a GLB (plan-397, plan-716)

A saved scene used to be a base-GLB URL plus an operation log in localStorage.
Since plan-397 it is **a GLB file**, and GLBs may reference each other. Since
plan-716 there is no second kind of owned content at all: **one document model**,
one list (`documents[]`), one identity (`documentId`). What is saved and opened
is a **document**, in every mode (plan-777): "scene" means the 3D scene graph
only (the Three.js scene in the viewport, glTF `scenes[]`), "asset" a library
catalog entry only. `SceneStore` and `AssetDocument` keep their historical class
names; they are the planner's and the editor's **session** on a document, not two
document kinds. Every save — planner or editor — ends in the same post-save step
(thumbnail → `document-saved` → background rescan, `doc-persistence.md` §2.0a-3).

**Storage.** Bodies are files in the project: `scenes/<name>.glb` in a folder
project, the same path over OPFS in the implicit browser project *My Workspace*.
The `rv-scenes/*` catalogue that used to hold them is a **legacy keyspace being
read** — the eager migration converts its rows into documents on first boot and
retires the originals under `rv-scenes-retired/`, and old `?scene=scn_…` links
keep resolving through a permanent alias map. A record still carrying the op-log
shape (`schemaVersion: 2`) raises a spoken error naming the version that can
convert it, rather than dropping quietly out of the list. Every write carries a
content-hash revision, so a concurrent write is a visible conflict rather than a
silent overwrite.

**Nothing reads or writes JSON scenes any more.** `.scene.json` bodies, the two
localStorage draft slots, the op-log→GLB migrator and the manifest's three
legacy artefact arrays are gone; `documents[]` is the only artefact list a
manifest has. A project or a scene that missed the conversion window is refused
with one sentence that names the release which can still convert it — never
skipped, never half-loaded. See
[`doc-persistence.md`](doc-persistence.md) §2.0-0.

**Editing.** The op log is unchanged as the edit mechanism — apply, undo, redo,
transactions, coalescing — but it lives only in memory. A reload therefore
starts with an empty history: the ops are folded into the file. The debounced
autosave bakes the *whole* log onto the *same* base bytes each time, so repeated
saves are deterministic rather than cumulative.

**References.** A node carrying `AssetReference` does not contain its subtree —
it names another asset. **A reference is a placement, always (plan-757 Phase 2):**
on a runtime load (`viewer.loadModel`, the embed) the loader leaves every
non-`embedded` reference node empty and the viewer's `PlacementInstancer`
materialises it after the bake through the same `ModelCache` recipe as a planner
placement, recursively for references inside placed assets — nothing is grafted
at runtime, the main model is the placement at the origin that is not cloned.
History: until plan-757 composition used to resolve and graft references into the
tree right after the parse, which kept every referencing document on the unbaked
path, and until plan-774 the asset editor still grafted. **Since plan-774 the
editor follows the nested-prefab model:** the open document's own content stays
unbaked and authorable, its references are the same baked placements the HMI
shows:

```
editor open / undo-by-recompose / Back / test-run stop
  loadAuthoringModel(viewer, url, { identity, keepBaked, holdKept })
    viewer.loadModel(preserveHierarchy + preserveAuthoringHierarchy)
      clearModel: release instances, KEEP baked assets for this load
      loadGLB: own content unbaked; every non-embedded reference node
               left EMPTY + deferred (legacy stored children detached)
      placements.materializeDeferred → ModelCache (bake once, share) → instances
    join: whenSceneReady() raced against 60 s → identity check
      superseded        → nothing replayed
      ready             → arena.rebuild (owned meshes only), replay ops
      budget expired    → Problems placements-still-loading; ops on placed
                          content wait for the late settle (draft tail kept)
    settle: retireKept() — kept assets nobody claimed are retired
```

Inside placed content only component values are editable: the edit is an
instance override in `AssetOverrides.byAddress` of the outermost reference
(written by the op itself, undoable, Revert = back to the asset's value);
structure, transforms and mechanisms are authored by descending into the asset,
which opens it unbaked. Details and problem codes: `doc-node-paths.md` §9. The referencing file carries an
`AssetOverrides` layer; the referenced file is never modified. Trust is per
subtree and per chain: a signed root does not lend its signature to unsigned
content, and a containing asset's weaker verdict gates the assets inside it.
See `doc-node-paths.md` §9 for the paths, markers and save rules of nested
content.

**Flat export.** "Embed references" writes the composed tree with every
reference marked `embedded: true` and its origin (`assetId` + `sha256`) kept, so
the file runs standalone and still records what it was built from —
and `unflattenReferences()` takes it apart again. Ten occurrences of one
assembly cost ~1.02x a single export, because clones share geometry and the
exporter deduplicates it.

Details: [`doc-persistence.md`](doc-persistence.md) §2–§3,
[`schema/v1/specification.md`](schema/v1/specification.md) §5b and §7d.8–7d.12.

## Testing

Tests run in real Chromium via Vitest + Playwright:

```bash
npm test              # Browser suite (Vitest + Playwright), headless — NOT the node tests
npm run test:node     # Node suite (*.node.test.ts, vitest.node.config.ts)
npm run test:all      # All suites in sequence (scripts/run-all-tests.mjs)
npm run test:watch    # Watch mode
npm run typecheck     # Full type check (tsconfig.full.json — includes private-dependent tests)
npx tsc --noEmit      # Community type check — the public tsconfig, excludes private-dependent tests
```

Test GLB: export from the Unity demo scene to
`../realvirtual-WebViewer-Private~/projects/Development/fixtures/tests.glb`. It
and every other internal fixture are reached through `DEV_GLB`
(`tests/fixtures/glb-paths.mjs`), never by a hand-written URL, and every suite
that loads one must pair it with the skip probe - see *Testing Plugins* in
`doc-extending-webviewer.md`.

Test files live in [tests/](tests/) (Vitest, browser-mode) and [e2e/](e2e/) (Playwright). Run `ls tests/*.test.*` for the current inventory — counts move every release, so no totals are kept here.

## Debug Logging

- [Blockage checker](doc-web-debugging.md#blockage-checker): deadlocks, missing expected progress, coverage and legitimate-wait budgets.

Category-based structured logging via `rv-debug.ts`. Zero overhead in production.

```
?debug=all              # URL parameter
?debug=playback,loader  # Specific categories
```

The on-screen console is enabled separately with `?eruda=1` (pinned eruda 3.4.1
from jsDelivr). `?debug=` only selects logging categories; it does not load eruda.
See [debugging tools](doc-web-debugging.md#enabling-console-output).

The 15 categories enabled by `?debug=all`: `loader`, `playback`, `drive`, `transport`, `sensor`,
`logic`, `signal`, `erratic`, `grip`, `parity`, `config`, `multiuser`, `interface`, `render`,
`perf`. A 16th category, `plugins` (model plugin loading/unloading), exists but must be named
explicitly (`?debug=plugins`).

## Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| three | 0.185.1 (pinned, no `^`) | 3D rendering (WebGL + WebGPU + WebXR) |
| react + react-dom | ^19 | HMI overlay |
| @mui/material | ^7 | UI components |
| echarts | ^6.0.0 | Charts |
| vite | ^6.1.0 | Build tool + dev server |
| vitest | ^4 | Test runner |
| typescript | ^5.7 | Compiler |

## Camera Controls

- **Right mouse drag**: orbit around the focus point (`controls.target`), as before plan-515 (default); with the **Orbit around point under cursor** setting (Settings → Mouse & Touch, `visual.navigateAroundCursorPoint`) around the surface point under the cursor at the press (empty background keeps the previous orbit point)
- **Middle mouse drag**: pan — the cursor's point on the plane through the focus point stays under the cursor (default); with **Orbit around point under cursor** the grabbed surface point stays under the cursor (Shift / Ctrl swap the two buttons)
- **Scroll**: zoom toward the surface under the cursor (default, **Zoom to mouse cursor** on); with that setting off (`visual.wheelZoomToCursor = false`) toward the surface in the middle of the view (plan-515)
- **Trackpad pinch (ctrl+wheel)**: zoom toward the surface under the fingers, in both settings
- **Trackpad two-finger drag**: orbit
- **Touch**: one finger orbits around the focus point (around the touched point with **Orbit around point under cursor**), pinch zooms toward the surface under the pinch midpoint, two fingers pan and keep that point under the fingers
- **F**: frame the selection (the whole scene when nothing is selected); **Shift+F**: frame the whole scene
- Damping enabled (default factor 0.2, `DEFAULT_ORBIT_NAVIGATION_SETTINGS` in `rv-orbit-controls-config.ts`; user-configurable together with rotate/pan/zoom speed)
- Auto-fit to model bounding box after load

**Scale-adaptive navigation (plan-515).** The wheel belongs to the
`NavigationController` (`src/core/engine/rv-navigation-controller.ts`) — the only
wheel path: a capture-phase listener on the viewer container takes wheel events
whose target is the canvas (HMI panels in the container keep scrolling), so
OrbitControls never sees them (since Phase 2 it gets no DOM input at all). Per frame at
most one `RaycastManager.raycastSurface()` (the selection gates without the
hover-type gate; a blocked, unselectable surface still counts). The anchor of a mouse-wheel
notch is the cursor by default (`NavigationController.wheelZoomToCursor = true`,
the pre-515 `zoomToCursor` feel) and the canvas centre when it is off (persisted
setting `wheelZoomToCursor`, applied by `applyVisualSettings` and live through
`setControlsConfig({ wheelZoomToCursor })`); a trackpad pinch always anchors under
the fingers. A notch moves the
camera along the picked ray by the fraction `s` = 0.2 × Zoom speed of the distance
to the surface — never through it, never closer than 0.5 mm, the view direction
unchanged; `controls.target` is put back on the view axis, so `controls.update()`
cannot swing the view. Zoom-out is clamped at 20 scene radii. Ortho zooms
`camera.zoom` about the same anchor (visible height 1 mm … 40 radii); a projection
switch folds the ortho zoom into distance, so the extent survives persp ↔ ortho.
Any navigation input completes a running projection tween first. Near/far are set
per frame on both cameras from `SceneScale` (`rv-scene-scale.ts`, the one source
of content bounds; recomputed on `model-loaded`, `layout-content-added`,
`layout-transform-update`, `layout-drag-end`, `model-cleared`, and — while the
simulation runs — grow-only for drive subtrees and MUs every 500 ms): far is never
capped, near = max(focus/200, far/1e7, 10 µm). F / Shift+F / Escape are handled on
the viewer container (focusable; the main viewer also takes keys from outside every
viewer, e.g. the hierarchy). The framing floor of F, `fitToNodes`, `focusByPath`
and `frameSceneContent` is 1 mm (was 10 cm). The former "Adaptive Nav" setting is
gone; a stored value is ignored. The Escape-exits-isolate capture listener is scoped
the same way (only keys that belong to this viewer).

**Orbit, pan and touch (plan-515 Phase 2).** The controller is the only mouse,
wheel and touch path: OrbitControls stays the camera state holder (`target`,
`update()`, damping/speed settings, `enabled` as the take-over switch) but its
mouse/touch mapping is off and its DOM listeners are disconnected while a
controller is attached. **Defaults = the pre-515 OrbitControls feel** (decision
2026-09-29 — only the scale fixes of plan-515 stay: the surface dolly, the
zoom-out cap, dynamic near/far, scale-derived constants): right-drag and one
finger orbit around the **fixed `controls.target`** (no pick at the press), and
middle-drag pans on the plane through `controls.target` ⟂ view direction, keeping
the cursor's point on that plane under the cursor (pan ∝ target distance). The
option `NavigationController.navigateAroundCursorPoint` (persisted setting
`navigateAroundCursorPoint`, default off, Settings → Mouse & Touch → **Orbit around
point under cursor**, live through `setControlsConfig({ navigateAroundCursorPoint })`)
switches to a **pivot kept separately from `controls.target`**: a press over a
surface sets it to the surface point under the cursor, a press over empty
background keeps the same world point; a pan then grabs the surface point under
the cursor, one finger orbits around the touched point. Yaw turns about world Y,
pitch about the camera's right axis (clamped 0.01 rad from the poles); position
and orientation rotate together (`orbitAboutPivot` in `rv-navigation-math.ts`),
so the view never jumps and the pivot keeps its pixel. Middle-drag pans on the
plane through the grabbed point ⟂ view direction (`panKeepPoint`: ray-plane only,
no pick during the drag). Touch: two fingers pinch toward the surface under their
midpoint (the wheel's dolly / ortho zoom with the finger-distance ratio — in both
modes) and pan. After every action `controls.target` is back on the view axis.
Own inertia after a release (`velocity × (1 − dampingFactor)` per frame);
`pointercancel` / `lostpointercapture` end a gesture without residual motion, any
new input stops the inertia. The pivot resets to `controls.target` whenever
someone else moves the camera — `CameraManager.cameraEpoch` (camera flights:
fitToNodes / F / focus / bookmarks, projection switches, Follow / Sit-On) or a
changed `controls.target` (view-state restore, multiuser take-over, annotations).
Guards: `controls.enabled === false` (FPV, XR, Sit-On, shared view, gizmo drags) →
no gesture; a camera flight cancels a drag and its inertia. While orbit-Follow
runs, orbit (right-drag, one finger, inertia) turns about the CARRIED follow target
(also with the surface-pivot option) — the follow keeps the new offset, no snap
back — a pinch dollies toward it, the wheel zooms, and a middle-drag pan is an inert
gesture (the follow always pulled a pan back to the part). The gesture's `'start'`
goes out first, so an agent-eye follow still lets go and the drag becomes an
ordinary one. `'start'` / `'end'` go out once per gesture
on the controls (tooltips, agent eye, damping render budget). A pivot grab without
movement changes nothing a multiuser broadcast carries. Per drag tick the
controller and the math allocate nothing (measured, `navigation-allocations`).

**Embed parity (plan-515 Phase 1b).** `RVEmbedViewer` runs the same controller with
its own `RaycastManager` + `PickBackend` (rebuilt per load, hover off — surface
picks only), its own `SceneScale` (bounds walk shared with the main viewer:
`computeContentBoundsInto` / `computeMovingBoundsInto`) and near/far per rendered
frame; perspective only. Its canvas is the keyboard scope (focusable, non-primary):
F / Shift+F frame the scene through a `SelectionManager` without selection.
`suspendContext()` releases controller, picker and key listener, `resumeContext()`
re-wires them to the new canvas, `dispose()` leaves no DOM listener. Scope checks
use `composedPath()`, so a key inside an embed's shadow root never reaches the main
viewer.

**Scale-derived constants (plan-515 Phase 3).** Four former metre constants follow
`SceneScale` (pure functions in `src/core/engine/rv-scale-constants.ts`, re-applied on
`SceneScale.onChange`, so placements and moving content update them too):
- **Orientation gizmo** axis click: the old minimum distance (`2 · (model root → target)`
  when that is > 0.5 m, else a floor) with the fixed 5 m floor replaced by
  `min(5 m, 2 · scene radius)`, at least 1 mm — large scenes behave as before (a
  zoomed-in user stays close), a 0.33 m model no longer jumps to ≥ 5 m; an empty scene
  keeps the old 5 m.
- **Ground checker** square (`viewer.groundSquareSize`): 1-2-5 value nearest to
  `min(0.5 m, maxDim / 10)`, at least 1 mm — every model with maxDim ≥ 5 m keeps 0.5 m
  (10 m machine, 500 m hall), only smaller ones get finer squares (0.33 m model → 5 cm);
  an empty scene keeps 0.5 m. Independent of the disc size, so the 15 m authoring floor keeps its extent
  while the checker still scales.
- **FPV** for models < 3 m: eye height `0.5 · maxDim`, walk speed crosses the model in
  3 s, sprint 2× (0.33 m → 0.165 m, 0.11 m/s); larger models keep 1.7 m / 2.5 m/s /
  5 m/s. A value the user changed in the settings (anything but the store default) wins;
  the derived values are never persisted, so the store's ranges are unchanged.
- **Shadow camera**: pad `max(1.2 · maxDim, 5 cm)`, near `max(maxDim / 1000, 0.1 mm)`,
  far `max(4 · maxDim, 0.5 m)`, sun `2 · maxDim` from the content centre — set at load
  and refitted whenever the scale changes (was pad ≥ 5 m, near 0.1 m, far ≥ 50 m, which
  clipped the shadows of sub-metre models).

Acceptance: `tests/browser/scale-extremes.browser.test.ts` (500 m ground + 5 mm cube:
initial fit, wheel to < 5 cm with rendered pixels, F, near + far at once, transform and
simulation-moved content, pick p95, the constants for 500 m, 10 m and 0.33 m).

## Known Limitations

- `controllerScale` hardcoded to 1000 (mm→m)
- Materials may differ from Unity URP (PBR mapping differences)
- OnSignal spawn mode not implemented for Sources

Ported DriveBehaviours: `Drive_Simple`, `Drive_Cylinder`, `Drive_DestinationMotor`,
`Drive_Speed`, `Drive_FollowPosition`, `Drive_Gear`, `Drive_PositionSwitch`,
`Drive_ErraticPosition`, `Drive_SEWMovilink` (`RVDriveSEWMovilink`,
`rv-drive-sew-movilink.ts` — MOVILINK control word 1 / status word 1 with both
speed encodings), `Drive_ProfidriveSpeed` and `Drive_ProfidrivePos` (PROFIdrive
telegram 1 / 111 with the PROFIdrive state machine), `Drive_FestoFHPP`,
`Drive_UniDriveMotor`, `Drive_ProportionalValve`, `Drive_ContinousDestination`
and the add-on `DrivePulseEncoder`. Not ported: `Drive_Sequence`,
`Drive_MeasureSpeedPosition`, `ForceDrive`, `StartDriveOnCondition`,
`LogicStopDriveOnSensor`. The full mapping table is in `doc-unity-to-web.md`.

`Drive_Cylinder.Mode` (plan-570, Web only so far — the Unity component has no such
field yet) selects the valve behaviour. `Legacy` (default) latches `Out` / `In` as
before (`OneBitCylinder` / `InvertOutputLogic` apply). The level-based modes ignore
both flags and latch nothing: `DoubleActing` (5/3 valve, closed centre) moves only
while exactly one of `Out` / `In` is true and holds where it stands when both are
false or both true; `SingleActingPositive` moves to `MaxPos` while `Out` is true and
springs back to `MinPos`; `SingleActingNegative` is the mirror image. `Enable` true,
a simulation reset and a re-apply evaluate the levels present at that moment.
Contract: `schema/v1/specification.md` § Drive_Cylinder.

A SEW station is connected through CONNECT's MQTT **Json** topic mode: the
Connect panel imports a SEW symbol table (`Name;Typ;Richtung`,
`src/core/import/sew-symbol-table.ts`) and creates the two Json topics
`SEW/SimOUT` (receive, encoding `Auto`) and `SEW/SimIN` (publish, encoding
`WString`, 100 ms) from it — no addresses, the signal name is the JSON key.

## Multiuser

realvirtual WEB supports real-time multiuser sessions where multiple users see each other as avatars in the same 3D scene. Each user's camera position is shared and rendered as a colored sphere with a name label.

### Quick Start

1. Add the `MultiplayerWEB` component to any GameObject in your Unity scene
2. Press Play — the WebSocket server starts on Port 7000
3. Open realvirtual WEB, click the Multiuser button in the top bar
4. Enter the server URL (e.g., `ws://192.168.1.5:7000`) and your name
5. Click Connect — you will see other connected users as avatars

### Features

- **VR/AR Avatars**: VR users show head + controller positions
- **Roles**: Operator (can control signals and drives) vs Observer (watch only)
- **Late Join**: New users receive the complete simulation state (all signal values, drive positions, and current avatars)
- **Cursor Rays**: See where other users are pointing in the 3D scene
- **URL Join**: Share `?server=ws://host:7000&name=User` links for instant session entry
- **Rate limiting**: Max 100 messages/second per client on the Unity side; outgoing avatar updates capped at 20 Hz on the browser side
- **Auto-reconnect**: The browser client reconnects automatically after a 2 s delay

### Web-only Mode (No Unity)

For sessions without a running Unity instance, point realvirtual WEB at a standalone relay server. The relay source lives in a separate repository; realvirtual WEB ships with a default hosted relay (`wss://download.realvirtual.io/relay`) configured in [multiuser-settings-store.ts](src/core/hmi/multiuser-settings-store.ts). Switch a session into relay mode via the Multiuser settings tab or by passing `?server=wss://...&joinCode=...` on the URL.

### Microsoft Teams Integration

realvirtual WEB runs natively inside Microsoft Teams as an interactive app — no screen sharing needed. Share 3D digital twins directly in meetings, channels, and chats.

**What it does:**
- **Meeting stage sharing** — Share the 3D viewer to the meeting stage. All participants can orbit, pan, and zoom the model independently — including external guests who are not in your organization.
- **Personal tab** — Pin the viewer in your Teams sidebar for quick access.
- **Channel tab** — Add the viewer to any channel. Configure which model to display per channel via the config page.

**Setup:**

The Teams app package lives in the private repository `realvirtual-WebViewer-Private~`, under `teams-app/` (same folder name). Community users create their own manifest following Microsoft Teams requirements.

1. From your app package directory, ZIP `manifest.json`, `color.png` (192x192), and `outline.png` (32x32).

2. Install in Teams:
   - **Personal**: Teams → Apps → Manage your apps → Upload a custom app → select the zip
   - **Organization-wide**: Teams Admin Center → Manage apps → Upload new app

3. Share in a meeting:
   - Click **Share** in the meeting toolbar
   - Select **realvirtual WEB** from the app list
   - The 3D viewer opens on the meeting stage for all participants

**Key points:**
- Only the person sharing needs the app installed — guests see it automatically on the meeting stage
- External participants (outside your org) can interact with the shared 3D viewer
- The app loads from `https://web.realvirtual.io/demo/` — public URL, no VPN required
- Teams SDK initialization is automatic when `?teams=1` is in the URL
- The private repository `realvirtual-WebViewer-Private~` contains the reference package in `teams-app/`.

**Configurable tabs** allow per-channel model selection. The config page (`teams-config.html`) lets users set a custom model URL when adding the tab to a channel.

## Shared Constants

Centralized numeric constants in `rv-constants.ts` replace magic numbers across the codebase:

| Constant | Value | Purpose |
|----------|-------|---------|
| `MM_TO_METERS` | `1000` | Unity mm → Three.js meters conversion factor |
| `DRAG_THRESHOLD_PX` | `8` | Min pixel distance before pointerdown→move is treated as drag |
| `DEFAULT_DPR_CAP` | `1.5` | Device pixel ratio cap to limit GPU load on HiDPI screens |
| `lastPathSegment(path)` | — | Extracts last segment from hierarchy path (`"Root/Child/Leaf"` → `"Leaf"`) |

## Context Menus

Plugin-extensible right-click context menus on 3D objects and hierarchy rows. Plugins register menu items on the viewer's store `viewer.contextMenu` (a `ContextMenuStore`); items are filtered by condition callbacks at open time, labels can be dynamic functions, and errors in conditions are caught and treated as `false`. The module export `contextMenuStore` is a separate instance that the viewer never opens; do not register there (doc-extending-webviewer.md § 14; every UI surface: § 5c).

```typescript
// Register items from a plugin
viewer.contextMenu.register({
  pluginId: 'my-plugin',
  items: [
    {
      id: 'focus',
      label: 'Focus Camera',
      action: (target) => viewer.focusByPath(target.path),
      order: 10,
    },
    {
      id: 'inspect',
      label: (target) => `Inspect ${target.path.split('/').pop()}`,
      condition: (target) => target.types.includes('Drive'),
      action: (target) => openInspector(target.path),
      order: 20,
    },
  ],
});

// Unregister on plugin dispose
viewer.contextMenu.unregister('my-plugin');
```

The context menu opens on right-click (with drag-distance guard) and touch long-press (500ms). It renders via MUI `<Menu>` in `ContextMenuLayer.tsx`.

## Extending

For wiring drives, sensors, transports, signals and AAS links onto a GLB
without touching the engine, use **Component Behaviors** —
see **[doc-behaviors.md](doc-behaviors.md)** (one TypeScript file per GLB
in `src/behaviors/`, auto-discovered, with a naming convention
(`Drive-Lin-Y`, `Transport-X`, …) and sidecar JSON as alternative wiring
paths — no Unity marker required).

See **[doc-extending-webviewer.md](doc-extending-webviewer.md)** for:
- Plugin development (lifecycle callbacks, UI slots, events)
- React hooks reference
- UI slot system and layout
- Chart panel integration
- Testing patterns
- Existing plugins reference

Plugins can read deployment config via `getAppConfig()` from `rv-app-config.ts` to adjust behavior based on `settings.json` values. Custom tooltips can be added via `tooltipRegistry.register()` — see [Tooltip System](#tooltip-system) above.


### SpaceMousePlugin (plan-2215 P1, core since Phase 8)

The AGPL `SpaceMousePlugin` (`spacemouse`) is a core plugin, registered in
`src/main.ts` (dynamic import, `core: true`) for every build, community included. `/?spacemouse` opens Settings > SpaceMouse. Chrome/Edge
WebHID connects a permitted 3Dconnexion device after clicking **Connect SpaceMouse**;
already permitted devices reconnect automatically. The connection status is
`not-connected | connecting | connected | unavailable | failed`; if opening fails,
another application such as 3DxWare may hold the device.
Orbit uses the navigation pivot and never rolls; Fly supports horizon locking (roll
only with Lock Horizon off) and optional Walk ground snapping. Settings include per-axis inversion, dead zone, smoothing,
sensitivity, dominant axis, eye height in mm and two configurable station buttons.
Preferences use `SPACEMOUSE_SETTINGS_KEY` (`rv-spacemouse-settings`).

`SpaceMousePluginAPI` exposes connection status, device name, last axes and
`navInput: SixDofNavInput`. Feed normalized `SixDofSample` axes (`tx,ty,tz,rx,ry,rz`)
with `feed(sample, 'spacemouse' | 'external')`; samples remain held until replaced,
so external producers must feed zero when released. Sources smooth independently
and their sum is clamped. `mode` selects `Orbit` or `Fly`. Input runs in
`onBeforeFrame`, including paused simulation and an empty viewer, and calls
`markRenderDirty()` on movement. Capture, FPV/XR ownership, focus loss, disconnect
and deactivation discard input and smoothing to prevent delayed movement.

### Boot phases

`src/main.ts` awaits viewer creation and settings in `src/boot/boot-viewer.ts`,
then core registration in `src/boot/boot-core-plugins.ts`. Private registration,
the dynamic customer extension and the smooth-motion gate stay in main.
`src/boot/boot-start-model.ts` builds the catalog; `src/boot/boot-load-model.ts`
wires the loader, share and libraries; start-model decide/apply then opens the
first document. After the HMI is up, start-model apply runs the entry arrival:
`src/boot/rv-entry-view-preset.ts` flies to a `?view=` preset, and only when the URL
hash carries `#cam=px,py,pz,tx,ty,tz` does `src/boot/rv-viewer-cam-fragment.ts` load
and set that camera after the start layout and arrival (plan-2456); both load lazily.
`src/boot/boot-dev.ts` installs development tools before the tail
in main. `src/boot/boot-context.ts` carries the shared phase bindings.
`src/boot/boot-viewer-service.ts` attests a CONNECT headless-mode start (`?service=`)
before the start gates (plan-2335); it is inert in every other browser.
`src/boot/boot-document-link.ts` opens a `?doc=` deep link once project routing has resolved
and inventories that document's editor drafts; start-model loads it lazily (plan-2640).
`src/boot/boot-mode-apply.ts` enters the boot mode: the loading overlay covers the wait for the
mode's on-demand feature (for example the Editor), and when the boot switch does not take (refused
terms, a refusing enter guard, a lost deferred switch) it falls back to the restriction's mode, else
HMI, else Viewer, so the workspace never stays without a mode; start-model loads it lazily (release
fix 6.11.0).
`src/boot/rv-connect-register-arrival.ts` handles `?connect=register` after the HMI is up: once the scene is ready and usage is granted it opens the CONNECT panel at the registration card (`connect.openPanel`, section `register`) and removes the parameter; it does nothing in the embed build.
### PLC tests

`PLCTest` stores an isolated ST test, optional Target, MaxScans and ScanTime.
Use `web_query("plc.testRun", {"all":true})` or a single test `path`; results are
pass/fail/error with failId, scans and asserts. Edit Code in the standard ST editor;
tests never deploy into the scene runtime. See the MCP PLC help topic for the
T_Done/T_Fail/T_FailId/T_Asserts convention and examples.

Movable hand movement requires explicit HMI mode and a running or paused simulation. A null mode, including an embed without a mode registry, refuses movement (M-E1). Reported command positions use 1e-6 mm resolution at the output boundary; internal poses retain their precision.
