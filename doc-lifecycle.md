# Lifecycle — RVViewer

> **Applies to:** Community runtime and public extension APIs. Examples of commercial or optional integrations require the corresponding feature or separate product.
> **Reference baseline:** 6.3.43, documentation reviewed 2026-09-16.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

This document describes the **runtime lifecycle** of realvirtual WEB:
from construction to model load, the per-frame simulation/render loop, pause and
reset semantics, connection-state transitions, and teardown.

Use this as the single reference when wiring plugins, HMI components, or
integrations that must react to lifecycle transitions. The canonical source
remains [src/core/rv-viewer.ts](src/core/rv-viewer.ts); this document organises
what is otherwise spread across `rv-viewer.ts`, `rv-plugin.ts`,
`rv-simulation-loop.ts`, and the scene loader.

---

## 1. Lifecycle Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│  await RVViewer.create(       Viewer constructed (Three.js scene,    │
│      container, options)      renderer, controls, RUNNING loop,      │
│                               plugins, UI registry — but NO model)   │
└─────────────────────────────────────────────────────────────────────┘
                                  │
                                  ▼
                       ┌──────────────────────┐
                       │ viewer.loadModel()   │  ──→ 'model-loaded'
                       │   or loadScene()     │      'scene-loaded'
                       └──────────────────────┘
                                  │
                                  ▼
   ┌──────────────────────────────────────────────────────────────┐
   │                  RUNNING (loop already started)              │
   │   per fixed step (60 Hz):  onFixedUpdatePre → drives →       │
   │                            transport → onFixedUpdatePost     │
   │   per animation frame:     onRender                          │
   │                                                              │
   │   setSimulationPaused(reason, true/false)                    │
   │     ↑↓                                  ──→ 'simulation-     │
   │   PAUSED  (rendering continues,             pause-changed'   │
   │            fixed step skipped)                               │
   │                                                              │
   │   resetSimulation()  — restore start state (reset→start):    │
   │                        behaviors/drives reset, MUs cleared   │
   └──────────────────────────────────────────────────────────────┘
                                  │
                                  ▼
                       ┌──────────────────────┐
                       │ viewer.clearModel()  │  ──→ 'model-cleared'
                       │   (or loadModel()    │
                       │    on new URL)       │
                       └──────────────────────┘
                                  │
                                  ▼
                       ┌──────────────────────┐
                       │ viewer.dispose()     │   (final teardown)
                       └──────────────────────┘
```

---

## 2. Viewer Construction

```typescript
const viewer = await RVViewer.create(container, options);
```

`static async create(container: HTMLElement, options?: RVViewerOptions)` is the **only**
entry point. The constructor is `private` — the renderer (`webgl` / `webgpu` /
`webgpu-gl`, with fallbacks) must be created and `init()`-ed asynchronously before the
instance exists, which a constructor cannot do. Note the argument is the **container
element**, not a canvas: the viewer creates and appends its own canvas and observes the
container for resizes.

`create()` builds the static infrastructure:

- Three.js `Scene`, `WebGLRenderer` (or WebGPU), camera, `OrbitControls`
- `SimulationLoop` — constructed **and started** right there (`loop.start()`, see §4).
  It runs from construction until `dispose()`; there is no separate start call.
- `GizmoManager`, `SelectionManager`, `HighlightManager`
- Plugin registry (no plugins active yet — use `viewer.use(plugin)`)
- UI slot registry (HMI mounts can read this)

What is **not** present after construction:

- `currentModel`, `drives`, `signalStore`, `transportManager`, `logicEngine`,
  `registry`, `groups`, `playback`, `raycastManager` — all `null` / empty
- No sources, sinks, sensors

Plugins registered before the first `loadModel()` receive `onModelLoaded`
when the model finally loads. Plugins registered **after** a model is
already loaded receive `onModelLoaded` **retroactively** with the last
`LoadResult`.

---

## 3. Model Load Pipeline

`viewer.loadModel(url, options?)` is the single entry point for replacing the
loaded GLB. `viewer.loadScene(scene)` wraps it for the Scene/Op-Log workflow.

### 3.1 Phases of `loadModel()`

| # | Phase | What happens | Hooks fired |
|---|-------|--------------|-------------|
| 1 | **Pre-clear** | `clearModel()` is called — see §6 | `onModelCleared`, `'model-cleared'` |
| 2 | **Track URL** | `_currentModelUrl` updated | — |
| 3 | **External plugins** (opt-in via `appConfig.externalPlugins`) | Probes `./project-plugin.js` + `./models/<name>/model-plugin.js`; runs default export with `this` | — |
| 4 | **ModelPluginManager** | Loads Vite-bundled per-model plugins (`plugins/models/*`) | `onModelLoading(url, viewer)` |
| 5 | **Load gate** | `await this.loadGate` (set by e.g. login flow) | — |
| 6 | **GLB parse + bake** | `loadGLB(url, scene, { overlay, … })` — the six-step pipeline below | — |
| 7 | **Shader pre-compile** | `renderer.compileAsync()` against the render target the frame draws into (the composer's offscreen target when post-processing is on — a program variant is keyed on it). No frame renders until the programs are linked. | — |
| 8 | **State assignment** | `currentModel`, `drives`, `transportManager`, `signalStore`, `playback`, `replayRecordings`, `registry`, `groups` are set; the model's LogicSteps join `logicEngine` here when the document places nothing — otherwise on this load's `placements-materialized` (see the note below) | — |
| 9 | **Wire subsystems** | Source-markers binding, `ComponentEventDispatcher`, `AutoFilterRegistry`, `SelectionManager.init()`, `RaycastManager`, isolation gate, core context-menu items | — |
| 9b | **Async BVH kickoff** | The three-mesh-bvh build for the remaining raycast geometry (collision, transport, instance pick — NOT baked chunks, which got their pick structure inside the bake) starts in the background (one reused worker across loads; time-sliced inline fallback when no `Worker` is available). The load does NOT wait for it | — |
| 10 | **Plugin notification** | Every enabled plugin gets `onModelLoaded(result, viewer)` | `onModelLoaded` |
| 11 | **Re-evaluate physics** | `_physicsPluginActive` updated (plugins may have flipped `handlesTransport` in step 10) | — |
| 12 | **Emit event** | `'model-loaded'` event fires | `'model-loaded'` |
| 12b | **Shader pre-compile, second pass** | Same as step 7 for the variants plugins and listeners introduced (e.g. toon materials); already-linked programs are reused. Per-material clipping cannot be pre-compiled by three, so the Section tool binds its planes on first use, not at load. | — |
| 13 | **Drain async** | `await whenLoadingIdle()` — env-map IBL, deferred prefetch, etc. | — |
| 14 | **Resolve** | `loadModel` promise resolves with `LoadResult` | — |

> **When the main model's LogicSteps are built (plan-769 Phase 6).** `loadGLB` builds
> no logic and `LoadResult` carries no engine. A step resolves its targets once, when
> it is built, and a step of the main document may address content of a placed asset
> (`<p>#<id>`, `<p>/<b>#<id>`) that does not exist before the placements have
> materialised. So the viewer builds the document's steps ONCE against the complete
> scene, through the function a placement uses (`mergePlacedLogic`: engine created
> lazily, started with the current connection state, then `addSubtree`):
>
> - a document without deferred references → in step 8, as always (before
>   `onModelLoaded` and `'model-loaded'`, the engine is there when `loadModel` resolves);
> - a document with placements → on this load's `placements-materialized`, which fires
>   before any `whenSceneReady()` continuation. Until then the simulation is held anyway
>   (`installPlacementsSimHold`), so only the moment of resolution moved.
>
> That moment has one name: `viewer.whenModelLogicBuilt()` — per load, resolved right where
> the document's steps are merged (at once when already built, at the settle, or at
> `activateGatedLogic()`), so its continuation runs before any `whenSceneReady()`
> continuation of the same settle. A superseded load or `clearModel` releases it without
> a build (callers guard with their own load generation). `'model-logic-activated'` only
> means the component logic is bound — code that needs the document's steps (e.g. the PLC
> plugin suppressing a replaced root) awaits `whenModelLogicBuilt()`.
>
> The trust gate is unchanged: a gated model builds its steps at `activateGatedLogic()`
> (at once when its placements already settled, else at the settle). A load overtaken by
> a newer load or `clearModel` builds nothing. Placement content is never part of this
> merge — every placement brings its own steps (merged at its integration, or held by the
> gate), and `RVLogicEngine.addSubtree` skips placement roots below the subtree root.
> Removing or replacing a placement later does not rebuild the main model's steps: a step
> that addressed it points nowhere until the next load (D21). The embed facade does the
> same after its awaited materialisation.

#### Step 6 in detail — `load → prepare → bake → drop → place → init` (plan-754)

| # | Step | What happens |
|---|------|--------------|
| 1 | **load** | GLB → a throwaway `tmp` graph. `GLTFLoader` only: no registry, no components. |
| 2 | **prepare** | Structural work on `tmp`, driven by extras alone and with no instance in existence: naming scan, reference tags + plugin `bakeClaims()` → `computeSurvival`, `capabilities.onPreBake` per component TYPE (Kinematic re-parenting, Drive home pose, Sensor beam, …), material dedup + uber. |
| 3 | **bake** | `tmp` → a fresh **template**: survivors as plain nodes, chunk meshes per boundary × material, keep meshes MOVED over. Everything nobody claimed is simply not built — the prune. Each chunk's **pick structure** is built in a worker pool inside this step and awaited before `bake()` resolves (phase `pick`, plan-756). |
| 4 | **drop** | `tmp` is released: every geometry/material/texture it holds that the template does not reference is disposed, `ImageBitmap`s closed, `gltf.parser` dropped. `bakeDropStats` records it. |
| 5 | **place** | Template → scene. For the main model the template IS the instance (`BakeRegistry.instantiateTemplate`, no clone); a library asset is cloned per placement with shared geometry and the template kept detached in `ModelCache`. Aliases + path recompute run here. |
| 6 | **init** | Registry built from the FINAL graph, components constructed and initialised, late init, drive position restore, `freezeStaticMatrices`, bounds, and the async BVH kickoff for the non-baked pick surfaces (collision, transport, instance pick). |

The consequence worth internalising: **the scene graph is complete.** What is in
`children` is what is drawn, what the registry addresses and what the hierarchy
panel shows — nothing is masked out of rendering and nothing is spliced out of
`children`. The hierarchy panel IS `viewer.scene`; a row the registry does not
know is simply flagged `runtime` (or `chunk` for baked geometry).

Steps 2–4 are a **pure function** of the GLB, the component capability table and
the plugin claims — no viewer state — which is what lets `ModelCache` run them
once per asset and share the result across every placement.

**Who does not bake:** the asset editor (it authors the tree, so the authored
hierarchy must survive verbatim — `assertBakeAllowed` / `preserveHierarchy`) and
a document that draws nothing. Those run steps 1 → 5 → 6 on the authored tree —
step 6 never re-parents and never drives an axis to home (the runtime re-parent
pass and the `'bracket'` / `'defer'` home-pose modes went with plan-757 Phase 3
commit B; the `Kinematic` and `Drive` hooks of step 2 are the only place that
happens). There is no runtime override any more: the localStorage
`rv-webviewer-static-merge` value is ignored since commit B (2026-09-22), the
only rollback of the bake is a deploy revert. A bake that FAILS is a load error:
`loadGLB` rejects with `BakeFailedError` and the Problems panel carries a
`bake-failed` entry — no unbaked tree. Everything else bakes,
**including the embed facade** (`src/embed/rv-embed-viewer.ts`, the website's
`<rv-embed>`, `npm run build:embed`), which owns its own `BakeRegistry` and chunk
pick backend and goes through `ModelCache` like the main viewer.

> **Two-phase component construction** in step 6 mirrors Unity's
> `Awake()`/`Start()` lifecycle: all node registry entries are created first
> (Awake), then typed component instances are built and can resolve
> cross-references (Start). See [doc-signal-architecture.md](doc-signal-architecture.md) §2.

> **`model-loaded` timing and `raycast-ready`:** a **baked** load DOES wait for
> its pick acceleration. `bake()` resolves only once every chunk carries its own
> pick structure (plan-756): the staged buffers go to a worker pool inside the
> bake and the `BufferGeometry` is built from what comes back, so there is no
> later readiness flag and no window in which a ray is brute-forced over a whole
> chunk. `model-loaded` therefore fires later than it used to, by the duration of
> the new bake phase `pick` (`web_layout_timings`); `whenSceneReady()` needs no
> change, because it already joins on loads and placements. Failure path: a worker
> that dies, errors or misses its watchdog is retired, that one chunk is re-staged
> and built inline; if the inline build throws too, the chunk is published
> **segment-only** with a warning and picked by `PickBackend`'s linear segment
> walk (plan-757 Phase 3 commit B; `web_status.bake.segmentOnlyChunks`) — the
> load still succeeds and nothing is published half-ready. The same walk is the
> pick structure's rollback (`rv-webviewer-pick-structure` = `0`).
>
> The **unbaked** path is unchanged and does NOT wait: authoring loads
> (`preserveHierarchy`, the editor) pick
> real meshes through `InstancePickIndex` with per-mesh three-mesh-bvh trees, and
> so do collision and transport geometries on every load. Those trees are built
> asynchronously by one sequential background worker (time-sliced inline fallback
> without `Worker`); until a tree lands, `acceleratedRaycast` falls back to the
> native three.js raycast — fully functional, just slower on large models. Once
> every eligible geometry carries its tree, the viewer emits `'raycast-ready'` and
> flags a re-render. A new `loadModel()` or a `clearModel()` during a running build
> aborts the whole remaining sequence and discards in-flight results;
> `'raycast-ready'` is not emitted for an aborted load.

### 3.2 `loadScene()` extension

`loadScene(scene)` adds these phases around `loadModel()`:

```
Phase 0 — materialise edits (ops → overlay + placements + cameraStart)
Phase 1 — resolve base URL ('empty' or scene.base.url)
Phase 2 — clear planner placements + sweep orphans
        ── stash _currentScene BEFORE loadModel so plugin onModelLoaded
           handlers (camera-startpos) can read it ──
Phase 3 — loadModel(url, { overlay })          ← emits 'model-loaded'
Phase 4 — planner.applyPlacements(...)
Phase 4b — keep planner authoring floor hidden
Phase 4b-removals — authored nodes removed persistently (before added nodes)
Phase 4c — op-created nodes (e.g. inserted IK waypoints), then IK paths re-resolved
Phase 4d — persisted node transforms (dragged IK waypoints on base-GLB nodes)
Phase 5 — whenLoadingIdle() again              ← in case step 4 queued work
        emit 'scene-loaded'
```

**Two events fire per scene load**, in this order:

1. `'model-loaded'` — base GLB is parsed, components built, plugins notified
2. `'scene-loaded'` — overlay edits applied and placement records handed over

`'scene-loaded'` does **not** mean every placement is drawn: since plan-757 the
`PlacementInstancer` materialises placed references asynchronously, often after
this event. Code that needs the **final** placed-out world awaits
`viewer.whenSceneReady()` (no load in flight AND `placements.state === 'idle'`;
event form `placements-materialized`). Per-scene settings that only need the
scene record (e.g. camera presets) can keep listening to `'scene-loaded'`.
Subscribers that only need the GLB and its `rv_extras` (e.g. raw signal
wiring, drive lists) can use `'model-loaded'`.

### 3.3 Error handling — known gap

Today there is **no** `'model-load-error'` event and no `'model-loading'`
event. If `loadGLB` throws, the promise from `loadModel` rejects but the
scene is in a half-cleared state (step 1 ran, steps 8–12 did not). Callers
must catch the rejection and decide on UX — there is no event-driven path
for plugins to observe load failures.

> If your plugin needs to gate UI on "load is in progress", subscribe to
> `'model-cleared'` and treat the first `'model-loaded'` after it as the
> load-complete signal. A dedicated pair of events is on the roadmap.

### 3.4 Placement lifecycle — placeholder → swap

A Layout-Planner placement has a **second, per-object load pipeline** that runs
long after `'model-loaded'`. It is asynchronous by design: dragging a library
asset registers a placeholder synchronously and swaps the decoded geometry in
underneath the same root later, so the drag gesture and the drop never wait for
the GLB.

```
dragstart  → buildPlaceholderNode(entry)        wireframe box, < 1 ms
             addPlacedToScene(node, id, { mode: 'light' })
                 · unique name, objectMap, root in NodeRegistry,
                   raycast aux targets, markShadowsDirty
                 · NO processExtras, NO drives/signals, NO snap ports
             pending.begin(id, entry) → generation token
             void modelCache.getOrLoad(url, { signal })     ── async ──┐
                                                                      │
drop       → _commitDraft()   store entry + `addPlacement` undo op     │
             (commits immediately — the load is NOT awaited)           │
                                                                      │
decode lands ─────────────────────────────────────────────────────────┘
           → pending.isCurrent(id, gen)?   no → discard the result
           → swapPlacedGeometry(deps, id, realSource):
                1. root = objectMap.get(id)          (false if gone)
                2. keepY = root.position.y
                3. unregister the placeholder subtree
                4. detach children + disposePlaceholderNode(root)
                5. adopt realSource's children,
                   prepPlacedVisual({ skipAutoAlign: true }) + pivotToFloorCenter
                6. root.position.y = keepY
                7. registerPlaced(…, 'full')
                     · processExtras → signals, drives, components
                     · behaviors, LogicSteps, snap ports
                     · raycast aux targets, grouped-BVH rebuild
                     · markShadowsDirty, 'layout-content-added'
```

**The root object is never replaced — only its children are.** That is what lets
`objectMap`, the FloorGizmo's target, MultiSelectPivot members, the path-based
selection and the armed bbox-snap state survive the swap untouched. `alignToFloor`
is deliberately not re-run (it would rewrite `position.y` to 0 and drop every
placement parked on an elevated surface), which is why step 5 re-applies the
pivot by hand and step 6 re-asserts the height.

**The generation token is the guard against a resurrected node.** Every load
carries a monotonically increasing generation per placement id
(`pending-geometry.ts`), and `isCurrent(id, gen)` validates **both** the token
**and** that the placement still exists in the planner's object map — the second
half covers removal paths that never learned about the registry at all. A result
that fails either check is dropped without touching the scene.

Cancellation is centralised rather than wired per call site:

| Trigger | Where | Effect |
|---|---|---|
| Delete, undo, drag cancel, scene reload, <kbd>Del</kbd> key, hierarchy context menu | `LayoutPlannerPlugin._removePlacedFromScene` — the single choke point every removal path funnels through | `pending.cancel(id)` + pulse released; the resource dispose sits one level down in `scene-mutations.removePlacedFromScene` |
| `onModelCleared` (§6.1) | Plugin hook | `pending.cancelAll()` + `pulse.stopAll()` — placements are parented under `viewer.currentModel`, so a late swap would land under a parent that is being disposed |
| `dispose()` (§9) | Plugin teardown | `pending.cancelAll()` + `pulse.dispose()` before the object map is emptied |

> ⛔ A placeholder must **never** be torn down with `disposeSubtree`: that helper
> duck-types on `.geometry`/`.material` without an `isMesh` check, and the
> billboard is a `Sprite` whose geometry is a three.js **module singleton**.
> Use `disposePlaceholderNode` — the teardown loop in the planner's `dispose()`
> branches on `isPlaceholderNode` for exactly this reason.

Two further lifecycle notes:

- **The swap takes no pause reason.** `'layout-edit'` (§5.1) is held by the drag
  gesture, not by the load; a swap that landed after the user moved on would
  otherwise keep the simulation frozen.
- **Aborting is consumer-side only.** `getOrLoad(url, { signal })` detaches the
  cancelled consumer and lets the shared fetch/decode run to completion — both
  cache layers de-duplicate URL-wide, so a real abort would tear down an
  unrelated second placement of the same asset.

Nothing about this state is persisted; see [doc-persistence.md](doc-persistence.md)
§7.3. Feature overview: [doc-webviewer.md](doc-webviewer.md) → *Pending
placements (Planner)*.

### 3.4b Pre-placed MUs — main model and placements (plan-516, plan-791)

An MU node no Source references is a **pre-placed MU**: visible, registered with
the transport manager, simulated from sim start, restored on reset. The same rule
holds for the main model and for every placement.

| Step | Main model | Placement |
|---|---|---|
| Classification | `classifyPreplacedMUs(root)` after the load's init; the walk stops at every placement root | `classifyPlacedPreplacedMUs(placementRoot)` in `integratePlacedContent`, right after `processExtras`; a nested placement classifies its own |
| Gated logic | at the gate release (`activateGatedLogic`) | at the same release, per placement root; until then nothing is classified |
| Authoring document | `revealAuthoredMUs` — shown, never simulated | the same (`PlacementHost.simulatesPreplacedMUs === false`) |
| Sim start | `activatePreplaced()` — continuous mode, logic active, no multiuser client | the same call; a placement that materialises **after** sim start joins at the transport manager's next `update()`, with the pose it has by then |
| Reset / mode switch / unload | `restorePreplaced(activate)` — authored parent and pose from the snapshot | the same list, the same call |
| Removal | n/a | `unregisterPreplacedOf(root)` is the first statement of `disposePlacedRoot`: the MUs of the placement and of every placement nested in it come home, wherever they travelled, and leave the scene with the subtree |

Rules that follow from this:

- **Late activation is tick-bound, not registration-bound.** The planner applies a
  placement's pose after its integration; an MU attached to the spawn parent at
  registration would keep the wrong world pose.
- **A placed asset whose root is an MU is the live MU itself.** `MU` carries to
  the placement root (`carriesToPlacementRoot`). Its home is the pose the
  placement has at activation; a later planner move updates it
  (`setPreplacedHome`, on `layout-transform-update`). A save reads the planner
  record, never the simulated pose (bake-picking rule 8, clarification 2026-12-09).
- **A pre-placed MU never vanishes at an end of line.** The planner's
  *vanish MUs at end of line* rule sheds spawned parts only; a pallet a station
  holds at its stopper is authored content.
- **Belt centring measures the collider box.** A belt of a placed asset eases
  its MUs towards the centre line from the MU's collider-box centre, not from
  its node origin — a CAD-authored MU keeps its origin far from its geometry.
- **Not covered:** dragging a placement while its MUs already run does not take
  the MUs below its root along; a reset puts them back.

Guards: `tests/mu-preplaced-placement.test.ts`, `tests/mu-preplaced.test.ts`,
`tests/transport-surface-centering.test.ts`, `tests/rv-transport.test.ts`.

### 3.5 On-demand features in the load and mode paths (plan-652)

The Editor and DES are declared at startup and activated on first use
(full description: [doc-extending-webviewer.md](doc-extending-webviewer.md#on-demand-features--the-featureloader-plan-652)).
Three places in the lifecycle know about it:

- **Load.** Right after the naming scan, `loadGLB` collects the component types
  of the document (extras, overlay nodes) and awaits every feature with a
  matching `component:` trigger — before any component is constructed. The
  placement instancer does the same for each library asset (template types
  ∪ override types; a cache hit asks again, which is free once active). An
  abort during the scan rejects with `LoadAbortedError` as usual; a failed
  activation discards the load (root and composition disposed, the scene stays
  as it was) and leaves a `feature-load-failed:<id>` Problems entry with Retry.
- **Plugin registration during a load.** A feature activated mid-load
  registers its plugins with `viewer.use()` while the load runs.
  `clearModel()` has already dropped the previous load result, so there is no
  retroactive `onModelLoaded` with the OLD model — the new plugin receives the
  regular `onModelLoaded` of the model being loaded, exactly once.
- **Mode switch.** A switch into a lazy mode passes the mode's enter guard,
  which loads the feature first; the `mode-changing` / `mode-changed` events
  and `onModeActivate` fire only after the feature is active, once, with the
  correct `from` / `to`. A failed load emits no mode event — the old mode
  stays. Exit guards run before enter guards; a vetoed exit loads nothing.

---

## 4. The Run Loop (`SimulationLoop`)

[src/core/engine/rv-simulation-loop.ts](src/core/engine/rv-simulation-loop.ts)
runs an **accumulator-based fixed-timestep** loop (60 Hz by default; the main model
may set 100 / 250 / 500 / 1000 Hz via `SceneSettings.fixedTimeStepHz`, see 4.1c). The loop is started in viewer construction and stopped only on
`dispose()` — `clearModel()` does **not** stop the loop.

In CONNECT **Realtime**, a worker block integrates at the effective rate and a rendered
frame only draws. The order inside each fixed update stays the same (see 4.1c).

**Simulation speed = time scale (plan-2676).** The speed factor N (toolbar *Simulation speed*,
`sim.speedOverride`; `SimulationLoop.speedProvider`, N = 1 while DES is active) multiplies the clamped
wall frame time before it enters the accumulator — Unity `FixedUpdate` with `timeScale`. The fixed step
stays `fixedTimeStep` sim seconds at every factor: N× more (or fewer) steps per frame, never longer
ones, so every sim second has the same number of steps and PLC scans. No consumer multiplies by the
factor (drives, paths, jog, playback, sim clock, Source, LogicStep, PLC timers and motion all read the
nominal `dt`). Above x1 the sub-step ceiling grows to `ceil(maxSubSteps × N)` and an acceleration budget
of `SIM_STEP_BUDGET_MS` (12 ms of step work per frame/hybrid block) caps the work; the discarded sim
remainder r is booked as `unreachedSimSeconds` (sim s) and, like every drop, as r / N wall seconds in
`droppedBacklogSeconds`. Above x1, primary clock blocks also keep the 12 ms budget. The load
meter reports the reached factor (`loopPace` = `realtimeFactor`) and judges health by reached ÷
requested (`paceRatio`).

**Command, display and edge readers (plan-2676 P2).** `sim.speedOverride` holds the one rule for
every caller (toolbar, MCP, WebStartLayout): span [0.25, 20] (`SPEED_MIN`/`SPEED_MAX`), old values
mapped (`0` pauses through the user pause reason and keeps the factor, smaller values become 0.25,
larger ones 20, `requested` in the result names the sent value, negative values are refused); with a
real controller driving the model (`speedLiveControlled`: interface takeover, or a connected
interface in PLC mode not held in Simulation) any factor other than 1 is allowed and the result
carries `warning` (T1). `sim.clock.get` and `web_status.sim` report `targetFactor` (requested) and
`reachedFactor` (fresh `loopPace`, else null). The toolbar segment shows `requested → reached`
(`speedReadout`, amber below `PACE_WARN` of the request) and a live icon; its levels
0.25/0.5/1/2/5/10/20, the live note and the DES warning load lazily (`SpeedMenu.tsx`). Multiuser:
`RunState.reachedSpeed` (optional) is published by the leader on a change above 5 %, at most every
500 ms, also without a command; followers only display it (toolbar, sound). Video capture scales
the cumulative step count by the loop's time scale before rounding (`captureStepsBeforeFrame(k, hz,
fps, speed)`, raster and cinematic path). Sound uses the reached factor; the CONNECT no-data window
divides sim time by the reached factor (`SimRunningClock`, fed `simLoad.loopPace`, else the request).

### 4.1 Per-frame order

```
requestAnimationFrame / renderer.setAnimationLoop tick
│
├── If isPaused → accumulator = 0, skip fixed step
│   else        → accumulator += min(frameDt, 0.1) × N, while ≥ fixedTimeStep:
│                   onFixedUpdate(fixedTimeStep)  ───┐
│                                                   │
└── onRender(frameDt)                               │
                                                    │
       ┌────────────────────────────────────────────┘
       ▼  RVViewer.fixedUpdate(dt):
       │
       │  ── Setup (runs before TickStages) ─────────────────────────────
       │  1. playback.update(dt)             (DrivesRecorder playback, Active-gated)
       │  2. logicEngine.fixedUpdate(dt)     (LogicSteps, Active-gated)
       │  3. ikPaths[].fixedUpdate(dt)       (robot IK path replay; after
       │                                      LogicStep, before the drive loop)
       │  4. for each replayRecording:       (ReplayRecording, Active-gated)
       │       rr.fixedUpdate(dt)
       │
       │  ── TickStage.PRE ──────────────────────────────────────────────
       │  5. _prePlugins[].onFixedUpdatePre(dt)      ← legacy plugin callbacks
       │       (ErraticDriver, replay, CAM, interface-write — set drive targets)
       │     + onTick(PRE) callbacks
       │
       │  ── TickStage.SIM ──────────────────────────────────────────────
       │  6. drives[].update(dt)             ← drive physics (motion + behaviors)
       │
       │  7. transportManager.update(dt)     (kinematic transport; skipped when
       │                                      a physics plugin handles transport)
       │
       │  8. CoreSubsystems.visuals(dt)      ← always runs, even when a physics
       │     transportManager.updateTextureAnimations(dt)   plugin or the DES
       │     tankFillManager.update()                       queue owns transport
       │     gizmoManager.tick(dt * 1000)
       │     lampManager.update(dt)
       │     energyChainManager.update(dt)   (after the drive stage, so the
       │                                      follower pose of this frame is set)
       │     pipeFlowManager.update(dt)
       │     collisionManager?.update(dt)    ← deliberately LAST: drives,
       │                                      kinematics, transport and the
       │                                      energy-chain rig of THIS tick are
       │                                      all applied. A hit highlights and
       │                                      raises the modal in the same tick;
       │                                      the simulation is never stopped.
       │     + onTick(SIM) callbacks
       │
       │  9. behaviors.tick(dt)              (discrete material-flow / DES
       │                                      components; skipped when the unified
       │                                      simulation kernel is active)
       │
       │  ── TickStage.POST ─────────────────────────────────────────────
       │ 10. _postPlugins[].onFixedUpdatePost(dt)    ← legacy plugin callbacks
       │       (DriveRecorder, SensorMonitor, interface-read,
       │        chart sampling, event emission)
       │     + onTick(POST) callbacks
       │
       └─ Back to render
```

**Rules of thumb:**

- **Set drive targets** in `onFixedUpdatePre` or `onTick(TickStage.PRE)` —
  they will be honoured in the same tick.
- **Read drive results** in `onFixedUpdatePost` or `onTick(TickStage.POST)` —
  drives have already moved.
- **Plugins sort by `order` (lower = earlier).** Default `100`. Use
  `PLUGIN_ORDER` constants from `rv-plugin-order.ts` instead of magic numbers.
- A plugin with `handlesTransport: true` takes over kinematic transport;
  the core `transportManager.update(dt)` is skipped.
- `onRender(frameDt)` runs every animation frame regardless of pause state —
  the viewer stays interactive while paused.
- **Defensive iteration:** the pre/post plugin arrays are snapshotted before
  iteration. A plugin that removes itself during a tick does not corrupt the
  loop.

### 4.1b TickStage and simLoop.onTick()

As an alternative to `onFixedUpdatePre` / `onFixedUpdatePost` plugin callbacks,
use the `SimLoopFacade` accessible via `PluginContext`:

```typescript
import { TickStage } from './rv-tick-stages';
import { PLUGIN_ORDER } from './rv-plugin-order';

// In BaseViewerPlugin.init():
this.context.simLoop.onTick(TickStage.PRE, (dt) => {
  // Before drive physics — flush incoming signals here
}, PLUGIN_ORDER.INTERFACE_ADAPTER);  // optional order

this.context.simLoop.onTick(TickStage.POST, (dt) => {
  // After drive physics — sample data, emit events
});
```

`onFixedUpdatePre` / `onFixedUpdatePost` and `onTick()` coexist and run in
their declared order within each stage. Legacy plugins require no changes.

### 4.1c The clock: rAF and the background worker (plan-2330)

Two sources can wake the loop. Both end in the same `advanceAccumulator()`, so
the fixed-step logic above is identical whichever one fires.

<figure>
<svg class="rv-d" viewBox="0 0 760 250" role="img" aria-labelledby="clk-title clk-desc">
<title id="clk-title">rAF vs worker take-over</title>
<desc id="clk-desc">Timeline. While the tab is visible, requestAnimationFrame frames drive the simulation. When no frame arrives for 100 ms, the worker wake-ups every 16 ms take over and integrate without rendering. The next rendered frame hands the clock back.</desc>
<style>
.rv-d text { font-family: system-ui, sans-serif; fill: #1f2937; font-size: 13px; }
.rv-d .t-title { font-weight: 600; font-size: 14px; }
.rv-d .t-small { font-size: 12px; fill: #4b5563; }
.rv-d .axis { fill: none; stroke: #6b7280; stroke-width: 1.5; }
.rv-d .raf { fill: none; stroke: #2563eb; stroke-width: 2; }
.rv-d .wrk { fill: none; stroke: #b45309; stroke-width: 2; }
.rv-d .zone { fill: #f3f4f6; stroke: #9ca3af; stroke-width: 1; stroke-dasharray: 4 4; }
.rv-d .head { fill: #6b7280; }
@media (prefers-color-scheme: dark) {
  .rv-d text { fill: #f3f4f6; }
  .rv-d .t-small { fill: #d1d5db; }
  .rv-d .axis { stroke: #9ca3af; }
  .rv-d .raf { stroke: #60a5fa; }
  .rv-d .wrk { stroke: #fbbf24; }
  .rv-d .zone { fill: #1f2937; stroke: #6b7280; }
  .rv-d .head { fill: #9ca3af; }
}
</style>
<rect class="zone" x="250" y="34" width="330" height="176" rx="6"/>
<text class="t-title" x="262" y="54">Stall: no frame for more than 100 ms</text>
<text class="t-title" x="20" y="90">rAF (rendered frame)</text>
<path class="raf" d="M20 106 V126 M60 106 V126 M100 106 V126 M140 106 V126 M180 106 V126 M220 106 V126 M620 106 V126 M660 106 V126 M700 106 V126 M740 106 V126"/>
<text class="t-small" x="20" y="146">frames drive the loop and render</text>
<text class="t-title" x="20" y="176">Worker (wake every 16 ms)</text>
<path class="wrk" d="M350 192 V212 M366 192 V212 M382 192 V212 M398 192 V212 M414 192 V212 M430 192 V212 M446 192 V212 M462 192 V212 M478 192 V212 M494 192 V212 M510 192 V212 M526 192 V212 M542 192 V212 M558 192 V212"/>
<text class="t-small" x="262" y="232">integrates only, never renders; one matrix walk per block</text>
<text class="t-small" x="262" y="76">hand-over after 100 ms</text>
<text class="t-small" x="600" y="146">next frame hands back</text>
<line class="axis" x1="20" y1="240" x2="740" y2="240"/>
<polygon class="head" points="740,236 750,240 740,244"/>
<text class="t-small" x="680" y="22">wall time</text>
</svg>
<figcaption>Hybrid clock: rAF drives while frames arrive; the worker integrates through a stall.</figcaption>
</figure>

**Sources.** Rendered frames (`tick` / `tickFromRenderer`) drive the loop as before.
A dedicated worker ([`rv-sim-clock-worker.ts`](src/core/engine/rv-sim-clock-worker.ts), host side
[`rv-sim-clock.ts`](src/core/engine/rv-sim-clock.ts)) wakes the main thread every
16 ms (`SIM_CLOCK_WAKE_MS`). The wake-up calls `SimulationLoop.tickFromClock()`.

**Stall rule.** `tickFromClock()` integrates only if no rendered frame arrived for more than
`SIM_CLOCK_STALL_SECONDS` (0.1 s) and the setting *Keep simulating in background*
(`backgroundClockEnabled`) is on. Otherwise it returns without effect, so a visible tab
never runs two clocks. The first frame after a stall hands the clock back
(`_clockDriving = false`).

**Realtime (plan-2360).** The CONNECT Performance choice adds Realtime beside Low and
High. While a model stream is connected and `connectModelValuesAllowed()` is true,
the worker integrates on every wake, requesting 4 ms; rendered frames only draw.
The rate is `max(250, modelHz)`. Keep simulating in background is independent:
visible pages use the worker with either setting; hidden pages pause when it is off.

In a controlling Realtime tab, a gateway advertising `capabilities.clockTick: true`
on `/health` supplies a second hub source, `connect-tick`. The existing signal socket
receives `{"type":"clock","intervalMs":4}` and returns `{"type":"tick","seq":<uint>}`
every 4 ms. Only opted-in hub subscribers follow it; the worker timer is stopped or
retuned to the remaining embed/Hybrid subscribers, so it never adds a second wake
to the Realtime loop. After 12 ms without a fresh tick, the worker timer takes over;
recovery switches back. Neither transition resets the accumulator or changes rates.
Leaving Realtime or losing model access sends `{"type":"clock","intervalMs":0}`.

The transport forwards ticks outside signal coalescing. It keeps one tick in flight
to the host and overwrites a single pending slot with the newest sequence and worker
receipt timestamp. Host acknowledgement releases that latest slot; it never replays
a queue of clock blocks. Sequence gaps and uint wrap are valid. Receipt timestamps
discard old host-queue messages using the same age filter as worker wakes; integration
still reads the main thread's clock and uses the same step budget and overload ladder.
The transport worker also reports tick silence, so fallback does not depend solely on
a background-throttled main-thread watchdog. Without the capability or a live stream,
the worker remains the clock. Embeds and Hybrid do not opt into gateway ticks.

<figure>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 112" role="img" aria-labelledby="realtime-clock-title realtime-clock-desc">
<title id="realtime-clock-title">Hybrid and Realtime integration</title>
<desc id="realtime-clock-desc">Hybrid rendered frames integrate and draw; the worker covers frame stalls. In Realtime the worker integrates every 4 milliseconds, and rendered frames only draw.</desc>
<g fill="none" stroke="#777"><rect x="1" y="1" width="698" height="48" rx="4"/><rect x="1" y="62" width="698" height="48" rx="4"/></g>
<g fill="currentColor" font-family="sans-serif" font-size="14">
<text x="14" y="30">Hybrid: frame → integrate + draw; worker → integrate after a 100 ms stall</text>
<text x="14" y="91">Realtime: worker (4 ms) → integrate; frame → draw</text>
</g></svg>
<figcaption>One integration path per block; drawing never adds a second step.</figcaption>
</figure>

[`rv-sim-realtime.ts`](src/core/engine/rv-sim-realtime.ts) owns the 250 → 100 → 60 Hz
ladder. Reached speed below 95% of the request for 3 s after warm-up lowers one rung and raises
`sim-realtime-downgraded`. The model rate is a hard lower limit; overload there raises
`sim-realtime-model-overload`. Decisions run at clock-block end, at most every 250 ms.
More than 20% stale ticks in the last second, or an exhausted step budget in that
window, also counts as overload and shortens the hold to 1.5 s. Measurement gaps
do not clear sustained overload. The detail names discarded ticks or the step budget.
A model load or a new performance level resets the
ladder; recovery and reconnect do not raise it. All live rate changes preserve the
accumulator remainder and never re-apply signal inputs.

A failed worker falls back to frame integration at the model rate (at least 60 Hz).
At the last rung, a pace ratio below 0.8 for 5 s triggers `sim-realtime-fallback`.
A fresh, positive step measurement covering at least 1 s with tick load below 75%
breaks that hold if the last second saw at most 20% discarded ticks and no exhausted
step budget. The floor warning still applies. Fallback preserves the remainder,
uses `max(60, modelHz)` and lasts until a model load or a new performance level.
Frames take over after more than 100 ms of silence measured from the **end** of the
last primary block, including its final callbacks. The next wake still measures
elapsed time from the previous integration timestamp. A browser missing the 4 ms
cadence keeps the step rate but raises `sim-realtime-clock-cadence` with measured
wakes/s. Realtime findings clear on model load/clear, level change and
disposal. The full selection, ladder and reason are available through the lazy
`sim.clockStatus` command; see [clock status](doc-web-debugging.md#simulation-clock-status).

**Time contract.** The tick carries a generation and a worker timestamp
(`performance.timeOrigin + performance.now()`). The host discards ticks older than
2.5 worker intervals (at least 10 ms), counting `staleTicksDropped`, before calling
the loop. A reused two-number array avoids application allocations per tick;
`postMessage` clones it on delivery. The stamp is only an age filter: integration
still reads the main thread's own `performance.now()`. `lastTime` is shared by both paths and
never moves backwards; a second call at the same instant therefore integrates nothing (no
double steps). The block time is clamped to 0.1 s (`FRAME_TIME_CLAMP_SECONDS`; the excess is
`clampedSeconds`). If the sub-step ceiling is hit, the remaining accumulator is dropped
(`droppedBacklogSeconds`) instead of snowballing. The ceiling follows the step, so one block
always fits the 0.1 s window: `maxSubSteps` = 6 / 10 / 25 / 50 / 100 at 60 / 100 / 250 / 500 / 1000 Hz
(`maxSubStepsForStep`).
Primary-clock blocks check elapsed step work after each whole step. The default
budget is 12 ms. At x1 or below, active CONNECT Realtime opts into the greater of
12 ms and 75% of the clamped wall gap (at most 75 ms). A step already in progress
finishes. This leaves the DES slice bank unchanged. On budget exhaustion the remaining
accumulator, including a partial step, is booked as `droppedBacklogSeconds` and is
never caught up. Hybrid and frame blocks retain their existing ceiling.

**Worker lifecycle.** One `SimClockHub` per page owns one worker and fans its wake-ups out to
every subscribed source (the viewer and each embed share it). The worker is created on the
first subscription and terminated when the last source leaves; every (re)start carries a new
generation, and ticks of an older generation are discarded. A worker that cannot be created
(CSP, no Worker support) reports the Problems entry `sim-clock-worker-unavailable` once and the
loop falls back to rAF only.
Each source requests its own interval: the hub uses the smallest requested interval
and dispatches slower subscribers only on their own cadence. A Realtime viewer
therefore does not speed up an embed's default 16 ms wakes.

**Per block.** A clock block never calls `onRender`. After it executed fixed steps the viewer
runs one `scene.updateMatrixWorld()` through `loop.onClockAdvance`, the equivalent of the
render's matrix walk, because dynamic sensors, surfaces and zones have
`matrixAutoUpdate = false`. Inside a block, code that needs a current world pose on every
step calls `updateWorldMatrixForStep(node)` ([`rv-world-matrix.ts`](src/core/engine/rv-world-matrix.ts));
work whose budget belongs to wall time (the DES FastForward slice) runs on step 0 only
(`currentBlockSubstep()`). Fleet and path-trace business work runs in `onFixedUpdatePost`, not
per render.
Under the primary clock, DES FastForward spends a wall-time budget shared across
blocks. Animated/Hybrid DES event work receives a share of its 2000-event budget per
1/60 s, with fractional credit preserved across rate changes, rather than 2000 events
on every 4 ms step. Stage recording pins its step at session start, so changes of
the live rate cannot mix recording time grids; a new session reads the new rate.

**Freeze and discard reporting.** A browser that freezes or throttles a tab (energy saver)
cannot be prevented. A large gap at a hand-over or a `freeze` event is reported as the Problems
entry `sim-browser-paused` (lost simulation time, remedy: exempt the site in
`chrome://settings/performance`); a page restored after discard raises `sim-browser-discarded`
([`rv-sim-load-visibility.ts`](src/core/engine/rv-sim-load-visibility.ts)). Read-only status:
`web_query("sim.clockStatus")` and `web_status.sim.clock` (target Hz, executed steps/s,
real-time factor, lost sim time, source `raf` / `worker` / `connect-tick` / `none`, worker state).
The command and the load tooltip flag `renderBound` when wakes take at least twice as
long as requested for 5 s while measured tick load stays below 75%.

**Embeds.** An embedded viewer uses the same clock but keeps its `document-hidden` pause reason,
so it stays paused in a hidden tab; the clock only covers a window that is "visible" yet not
rendered.

**The step (`fixedTimeStepHz`).** The step is a property of the main model
(`SceneSettings.fixedTimeStepHz`, 60 / 100 / 250 / 500 / 1000 Hz, absent = 60). The viewer
applies it through `_applyModelSimStep()` at model load and at the top of every
`resetSimulation()` ([`rv-sim-step.ts`](src/core/engine/rv-sim-step.ts)), never mid-run:
a step changed while running takes effect at the next reset or reload. Placed models never
decide the step (Problems note `sim-step-placement-ignored`). Realtime overlays that
authored rate without editing it. Capture (`captureStep`) defaults to `loop.fixedTimeStep`;
stage recording passes its session's pinned step. The DES `CycleTime` stays the DES time base.

### 4.2 Pause semantics

When paused, the loop **drains the accumulator** (`accumulator = 0`). This
is deliberate: on resume, the simulation does not catch up by replaying
seconds of skipped ticks. Drives, sensors, and LogicSteps therefore "freeze
in place" rather than "fast-forward on resume".

---

## 4.3 Runtime attachment — and the editor test run

Attachment ("does time integrate at all") is owned by `SimulationRuntime`
([`rv-simulation-runtime.ts`](src/core/engine/rv-simulation-runtime.ts)). Its
baseline is driven by **workspace modes only**: `RVViewer`'s `'mode-changed'`
listener calls the internal `_setAttached()` with
`descriptor.runtime !== 'detached'`. The asset editor registers
`runtime: 'detached'`, so authoring integrates no time at all — stronger than a
pause reason, and not resumable by `clearPauseReasons()`.

**Plan-410 adds exactly one sanctioned exception**, the in-place test run:

```ts
runtime.beginEditorTest();   // attach INSIDE a detached workspace
runtime.endEditorTest();     // restore the attachment the descriptor implied
runtime.isEditorTestActive;  // true while a run owns the attachment
```

This names the exception rather than weakening the invariant:

- `_setAttached` stays **internal**. Nothing outside the mode listener and this
  pair drives attachment.
- **One owner.** A second `beginEditorTest()` warns and is ignored; the single
  `endEditorTest()` that follows still restores correctly.
- `endEditorTest()` restores the **pre-test** value — it does not blindly
  detach. Starting a test in an already-attached workspace is therefore a no-op
  round trip.
- Pause reasons are untouched by both edges.

### Who ends a test run (ownership)

| Exit path | Ends the run | Restores the scene |
|-----------|--------------|--------------------|
| `requestMode()` (mode dropdown, deep links — the user-facing path) | the editor's **async exit guard**, which `await`s `session.stop()` before the switch proceeds | `stop()` — blob re-load + `restoreFromSnapshot` |
| `setMode()` / `lock()` / boot / `dispose()` (guard-free) | `session.abortSync()` from `_deactivate` — synchronous detach, no scene work | `_deactivate` → `_restorePreviousScene`, its sole owner |
| anything that still slips through | the `'mode-changed'` **safety net** in `rv-viewer.ts`: `endEditorTest()` before the descriptor derivation | nobody — attach hygiene only |

There is deliberately **one restore owner per path**: the guard awaits `stop()`
*before* the switch, so `_deactivate` never runs in parallel with a restore.

### The test run itself

`InPlaceTestSession` (`in-place-test-session.ts` in the commercial asset-editor plugin — not part of the AGPL core since plan-434)
is a state machine `idle → preparing → running → restoring → idle` (plus
`failed`):

1. `await doc.whenIdle()` — drain the single-flight op queue.
2. `await showNowAndPaint(…)` — the overlay is on screen *before* anything
   destructive (§4.4 below).
3. `doc.suspendAutosave()` — the draft slot keeps describing the **pre-test**
   authoring state for the whole run.
4. `viewer.emit('asset-editor-pre-export', { source: 'test-session' })`, then
   `exportAssetGlb()`. The export function does **not** emit that event — every
   caller must, or a drive-drag/jog preview pose bakes into the result.
5. The exported blob is the test input **and** the restore snapshot.
6. `loadModel(blob)` with default options → real drives, signals, LogicSteps.
7. `joinScenePlacements(viewer, …)` ([`rv-authoring-load.ts`](src/core/editor/rv-authoring-load.ts),
   plan-769 Phase 7) — the export keeps the reference nodes EMPTY, so the placed
   assets materialise after `loadModel` and their drives, signals and logic
   arrive with them. The start waits for them with the same join (time budget,
   `placements-still-loading` entry, supersede verdict) the restore uses. A
   budget that runs out is reported and the run starts anyway; a document
   switch during the join aborts the start (`idle`, lock released, nothing
   attached). The blob URL is revoked after the join.
8. `runtime.beginEditorTest()`, then `running`.

MCP `web_editor_test_start` answers with the state reached, `ok` only for
`running`, the drive count and the placement progress (`total` / `pending` /
`missing`) — placements still loading or missing are reported, not a failure.

`stop()` reverses it: `endEditorTest()`, overlay, `loadModel(blob, {
preserveHierarchy: true })` with the same join (`loadAuthoringModel`), then `doc.restoreFromSnapshot(state)` — which sets
op log, redo stack, baseline ids and the rename flag **without replaying
anything**. Replay would re-apply ops that `markSaved` already baked into the
base and turn a clean document dirty.

Every `await` is followed by a generation check. `abortSync()` bumps the
generation, so a slow export or a slow load coming back after a forced exit
loads nothing, attaches nothing and changes no UI.

Known limitation: the executor's undo trash (detached subtrees of
`deleteNode` ops) references objects of the pre-test scene. Undoing a delete
*across* a test round trip is therefore not guaranteed; the op log itself and
every non-structural undo survive intact.

## 4.4 Scene-transition overlay

`loadModel()` clears the scene before it parses the next one, so a mode entry,
a mode exit and each test edge would show an empty canvas.
[`scene-transition-store.ts`](src/core/hmi/scene-transition-store.ts) masks that:

- `await showNowAndPaint(label)` — resolves only after the overlay has been
  committed by React **and** painted (double `requestAnimationFrame`). Use it
  before every destructive transition. A synchronous store write is not enough:
  React would commit *after* `clearModel`.
- `showDelayed(label)` — ~200 ms delay, for non-destructive waits where valid
  content is still on screen.
- Token/refcount based (transitions nest), with a ~400 ms minimum display.

`SceneTransitionOverlay` is rendered by the **always-mounted `HMIShell`**, never
by a plugin slot: the editor's exit overlay must outlive the editor plugin,
which is disabled while `_restorePreviousScene` is still running.

---

## 5. Pause API

`RVViewer.setSimulationPaused(reason: string, paused: boolean)` is the
**only** supported way to pause/resume the fixed step.

### 5.1 Multi-reason pause set

`SimulationLoop` holds a `Set<string>` of active pause reasons. The
simulation runs **only when the set is empty**. Any caller can add a reason;
the loop resumes only after **every** reason has been released.

Conventions for `reason` strings:

| Reason | Constant | Owner |
|--------|----------|-------|
| `'user'` | `USER_PAUSE_REASON` (`core/engine/rv-constants.ts`) | UI pause button, Property Inspector edits, Set-Position dialog |
| `'layout-edit'` | `LAYOUT_EDIT_PAUSE_REASON` (same file) | Layout Planner edit mode — deliberately DISTINCT from `'user'` so the planner can auto-resume without clobbering a user pause |
| `'ar-placement'` | — (literal) | WebXR placement mode |
| `'layout-drag'`, `'layout-placement'` | — (literals) | Legacy Layout-Planner reasons; the planner only *releases* them today (defensive cleanup) |

Always use the constants for `'user'` and `'layout-edit'` rather than the string
literals — a typo there produces a pause reason nobody can release.

> **Best practice:** one plugin = one stable reason string. Same reason
> set/cleared multiple times is idempotent — only the set state matters.
> A plugin that owns a reason **must** release it in `dispose()` to avoid
> "stuck paused" after teardown.

### 5.2 Event: `'simulation-pause-changed'`

```typescript
viewer.on('simulation-pause-changed', ({ paused, reasons, reason }) => {
  // paused : new overall pause state (boolean)
  // reasons: snapshot of all active reasons (readonly string[])
  // reason : the specific reason that triggered THIS transition
});
```

**Fires only on the `idle ↔ paused` transition.** Adding or removing a
reason while the simulation is already paused does **not** emit. Re-entrant
calls from inside a handler (calling `setSimulationPaused` synchronously
from the listener) are suppressed for the nested emission — the set update
still happens.

### 5.3 Diagnostics

```typescript
viewer.isSimulationPaused              // boolean
viewer.simulationPauseReasons          // readonly string[]
viewer.clearPauseReasons()             // force-clear ALL (leak escape; logs warning)
viewer.clearPauseReasons('layout-edit')// force-clear a single leaked reason
```

`clearPauseReasons` is a **last-resort dev/debug escape** when a plugin
crashed before releasing its reason. Logs a warning so leaks are observable
in production.

---

## 6. Clear & Reset

The two operations are **not interchangeable**.

### 6.1 `clearModel()` — full teardown of the loaded scene

Steps in order:

1. Bump the load generation (aborts a running BVH build), reset the signature /
   logic-run state
2. `onModelCleared(viewer)` on every plugin that received this model
3. Close context menu
4. Reset dynamic UI contexts (preserving config-initial ones **and** the active
   workspace-mode context — a mode must survive a model switch)
5. `batchTable.dispose()` — the batched arenas hold geometry and indirect
   textures the generic traverse-dispose below would miss
6. `selectionManager.clear()` + `dispose()`
7. `raycastManager.dispose()`, drop the instance pick index and the highlight
   proxy provider
8. Drop source-markers / vanishing-MU subscriptions
9. `simulationKernel.dispose()` FIRST (plan-647 R3-1: cancels a running DES
   FastForward synchronously — its drain loop would otherwise keep driving the
   old model after its next yield), then `transportManager.reset()` and null it
   **before** scene traverse (MUs share geometry with templates by reference);
   `statisticsManager.clear()`; drop the simulation kernel
10. `collisionManager.clear()`, `lampManager.clear()`, `energyChainManager.clear()`
    — these restore material clones / original meshes **before** the geometry teardown
11. Sweep all `_rvModelRoot`-tagged children from the scene; dispose
    geometries and materials (skipping `_rvShared` material singletons)
12. Null out `currentModel`, `drives`, `ikPaths`, `playback`, `replayRecordings`,
    `logicEngine`, `tankFillManager`, `pipeFlowManager`, `signalStore`,
    `registry`, `groups`, `autoFilters`, `componentEventDispatcher`,
    `signalBindingManager`
13. Dispose `gizmoManager`; `resetSlotAuthority()` (unconditional — drops slot
    claims, slot↔channel indexes and the live-control gate); reset overlay producers
14. Emit `'model-cleared'`
15. `resetTrafficRegistries()` (plan-647, `core/engine/rv-traffic-registries.ts`) —
    empties the AGV traffic world: path network, zones (with declarations and
    claims), spacing controller, dock registry, both movement authorities (with
    the continuous event clock) and the fleet HANDLES; fleet subscribers and
    all other listeners stay.

**Why the traffic reset is the LAST step.** The traffic registries are
module-wide singletons, not owned by the model, and `clearModel()` has no
general component dispose — without step 15 the next model routed over the
paths of the previous one (LOP #214). The order matters: the `'model-cleared'`
emit runs the behaviour teardowns synchronously (Agv: fleet unregister,
authority unregister, zone `releaseAll`, spacing), and they release their own
entries against still-filled registries. Only afterwards does the reset drop
what no teardown owned (paths, zone declarations, plugin docks, waiters, the
clock). `loadModel()` continues only after `clearModel()` returned, so the next
model always starts on empty registries. The embed's
`resetEmbedEngineRegistries()` and the test helper `clearShared()` call the same
function; `resetSimulation()` does not (the model and its paths stay).

The `SimulationLoop` keeps running. `onFixedUpdate` is still called but has
no drives/transport to advance.

### 6.2 `resetSimulation()` — "new demo run" without unload

Restores the running model to its freshly-loaded **start** state — like a
reload, but without re-fetching/re-parsing the GLB. Runs in three phases, each
surfaced as an event so components react:

1. **`'simulation-reset'`** — components restore their internal state to the
   start: behaviors (Conveyor / Turntable / ChainTransfer) reset their FSM, part
   counters, timers and routing bookkeeping; drives snap back to their authored
   `StartPosition` (`RVDrive.reset()`); conveyor belt textures rewind. Then the
   engine clears live MUs + transport counters (`transportManager.reset()`),
   resets LogicSteps to `Idle` (`logicEngine.reset()`), and resets the active
   DES executor.
2. **`'simulation-resetstat'`** — statistics accumulators are cleared
   (registrations persist). Also fired standalone for DES stat-only resets.
3. **`'simulation-start'`** — components (re)start from the clean state (e.g. a
   conveyor re-asserts `Run = true`). Then the LogicSteps restart
   (`logicEngine.start()` — every root from its first step, as after a load;
   only for an engine that already ran, so a signature-gated model stays held).
4. **Signal level re-apply** — `viewer.signalReapply.reapplyAll()` drives every
   wired component INPUT slot once with the value currently in the SignalStore.

Intentionally **untouched**:

- **Signals** are NOT blanket-reset — that would fight Live mode (Unity / PLC
  stream), where the next tick overwrites them anyway. Instead each component
  re-establishes only the signals it OWNS in its `onReset` / `onStart` handler
  (e.g. a conveyor zeroes `PartCount`, re-asserts `Run`).
- **Pause state** — reset can be invoked while paused or running.

#### The signal level re-apply (step 4, plan-427)

A PLC is **level-based** (IEC 61131 scan cycle); the SignalStore is
**edge-driven** (`subscribeByPath` fires only on a value CHANGE). Because the
reset deliberately leaves signals alone but *does* reset the components reading
them, a level that was already `true` before the reset would never be delivered
again: `drive.reset()` clears `jogForward`, `EntryConveyorStart` stays `true` and
never fires — the belt is dead for the rest of the session, and the source stops
spawning.

Step 4 closes that gap. Every `wireBoolSignal` / `wireNumberSignal` /
`wireValueSignal` call registers its slot in the viewer-owned
`SignalReapplyRegistry`; `reapplyAll()` re-reads the CURRENT store value (never a
value cached at wire time) and calls the setter again.

- **Position:** LAST, after all `'simulation-start'` subscribers. A behavior that
  re-asserts its own level in `start()` runs first and the live PLC level wins
  where the two overlap — consistent with "live signals always override local
  behavior".
- **Scope:** only registered component inputs. This is not a store broadcast, so
  historian, charts, statistics and LogicStep edge detectors see nothing.
- **Replay marker:** the setter receives `(value, { replay: true })`. Almost
  every slot ignores it (idempotent or edge-guarded anyway); `RVIKPath.SignalStart`
  uses it to re-sync its edge baseline instead of starting the path, since
  `reset()` cleared that baseline and a held `true` would otherwise look like a
  fresh rising edge.
- **Feedback signals** (viewer → PLC, `IsAtPosition`, `IsDriving`, …) are NOT
  touched — the next tick writes them from the reset state anyway.
- **Only levels a component actually had** are restored. A numeric slot the PLC
  has never written (`wireNumberSignal`) is skipped rather than seeded with the
  store's registration value — otherwise every reset would zero the authored
  `TargetSpeed` of a drive whose speed signal is bound but idle. See the helper
  table in [doc-webviewer.md](doc-webviewer.md) § Signal Store.
- **Lifecycle:** `WireResult.unsubscribe` drops the store subscription and the
  registry slot together, so a component's `dispose()` leaves nothing behind;
  `clearModel()` calls `signalReapply.clear()` before the geometry teardown.

The second trigger is the reconnect path — see §7.

Components subscribe via the bind-context hooks `onReset` / `onStart` /
`onResetStat` (a material-flow definition adds top-level `reset` / `start` /
`resetStat` blocks), or directly via `viewer.on('simulation-reset', …)`.

**Simulation runs.** When a DES run is in flight, the reset also ends the
run: the DES manager's reset hook archives it (seed, reached sim time,
statistics aggregate) into the experiment store and emits
`'simulation-run-ending'` — this happens DURING phase 1 (the executor reset
triggers the manager reset), so the archived statistics are the pre-reset
values. A subsequent engine start emits `'simulation-run-started'` with a
fresh run id. The archive hook lives in the DES manager itself (not only in
`resetSimulation()`), so native-DES resets that bypass the viewer are covered
too. Non-DES scenes never produce run events.

#### Who triggers a reset, and when it is complete (plan-2319)

Three paths end in the same `sim.reset` command and `resetSimulation()`:

1. **UI, shortcut, MCP** - Sim toolbar Reset, Shift+R, `web_sim_reset`.
2. **Operator panel command button** - a panel button with `command: "sim.reset"`
   runs the command once per press (origin `ui`, through `useCommandView`); see
   the operator panel guide.
3. **`SimulationReset` signal** - a rising edge of its `SignalReset` plans one
   microtask that dispatches the command with origin `signal`
   (`src/features/simulation-reset-runtime.ts`).

Two additions on the viewer serve the third path and any listener that must tell a
reset's own writes from external ones:

- **`viewer.simulationResetInProgress`** (read-only; `simulationResetSeq` counts
  the resets that really ran) is raised BEFORE the first `'simulation-reset'`
  listener runs and lowered right before the complete event, independent of
  listener order. A reset withheld inside a structural transaction raises it only
  when it really runs.
- **`'simulation-reset-complete'`** (`void`) is the LAST line of
  `resetSimulation()`, after the signal re-apply of step 4 - also for a reset
  that was withheld and later ran. Listeners re-baseline on the final levels here.

Why writes during a reset never trigger: a reset handler may write signals (the
PLC plugin writes its start values) and step 4 replays levels. `SimulationReset`
treats every delivery inside the flag as part of the reset - it moves the
baseline and withdraws a re-arm, never triggers. Replays (`ctx.replay`, signals 7)
only move the baseline too. A request held `true` through a reset stays locked
until it was observed low; a request low throughout a Panel/MCP reset stays armed.

`sim.reset` in DES pauses the run at time 0 until Play, so a Done pulse that
starts at the complete event stays open (no progress) until the run continues;
DES snapshots are refused meanwhile (`des-snapshot-reset-pulse-pending`).

### 6.3 Side-by-side

| | drives | signals | MUs | LogicSteps | pause | camera | listeners |
|---|---|---|---|---|---|---|---|
| `resetSimulation()` | reset to StartPosition, then current PLC levels re-applied | component-owned only | cleared | reset | kept | kept | kept |
| `clearModel()` | gone | gone | gone | gone | kept | kept | kept |
| `loadModel(newUrl)` | replaced | replaced | replaced | replaced | kept | kept | kept |
| `dispose()` | gone | gone | gone | gone | gone | gone | gone |

### 6.4 Kernel switch continuous ↔ DES (plan-648)

`SimulationKernel.setMode(m)` is Reset-on-Switch, and it hands the vehicle ids
over explicitly (doc-path-fleet-control.md §11):

1. `old.clearMUs()` — the outgoing MUs go;
2. `old.suspend()` — the outgoing executor releases every vehicle id its
   instances own and drops its planner state (DES: FastForward stopped first,
   the queue cleared last, after the releases);
3. `setActiveTrafficKernel(m)`;
4. `incoming.start()` — its vehicle instances restart from the start pose and
   acquire their ids;
5. `_active` / `_mode` committed, then `onModeChanged` →
   `'simulation-mode-changed'`.

**Failure:** when step 4 throws, the half-started incoming executor is
suspended, the active traffic kernel is restored in a `finally` (a throwing
suspend cannot skip it), and the old executor is started again. The old mode is
then functional from its start state — it does not continue where it was (its
MUs and, for DES, its queue were already cleared in step 1).

While DES is the active kernel, `resetSimulation()` does not touch the
continuous Agv bindings (they are muted), and the DES runner resets its own
instances; the reverse holds in continuous mode. `clearModel()` resets the
active traffic kernel to `null`; the next kernel built for the new model sets
`'continuous'`.

### 6.5 DES lifecycle service and callback scheduler (plan-645)

A plugin that binds to a DES run listens to the **kernel**, not to a guess
built from viewer events: `viewer.simulationKernel.onDesLifecycle(fn, { replay: true })`.
Every event is `{ type, generation, runnerId }`; the generation is the runner's
own counter (+1 per event — never an entity id, those keep growing per reset).

| Outer path | Events, in order |
|---|---|
| first start (`start`, `setMode('des')`) | `bound` |
| `reset()`, `rebindScene()` | `reset` → `bound` |
| `clearMUs()` from bound | `reset` |
| kernel switch out (`clearMUs` → `suspend` → `clearMUs`) | `reset` (once) |
| `restoreFull`, full `restoreJson`, checkpoint restore | `restored` (no state change) |
| restore that throws before any change (missing snapshot, AGV guard, legacy manager-only `restoreJson` — refused since plan-2058) | — |
| `dispose()` | `reset` (if bound) → `disposed`; a second dispose is silent |

Delivery rules (L1 / R2-1): **ending** events (`reset`, `disposed`) arrive
synchronously **before** the runner tears its instances down, also inside
`setMode` — tear your runtime down there and do not call `desControl()` (the
event carries what you need). **Activating** events (`bound`) are held back
during `setMode` until `_active` / `_mode` committed, so a `bound` listener sees
the new mode and `desControl() !== null`; a failed switch drops them. `replay`
delivers the current `bound` to a late subscriber (in DES mode only). Dispatch is
synchronous over a copy of the listener list; a throwing listener is logged and
does not stop the others. A runner without the service (older private build)
never emits — `kernel.hasDesLifecycle()` tells, keep the fallback then (S9).

`desControl().scheduleCallback(t, fn)` runs `fn` once at sim time `t` as a
`DES.Callback` queue event (exact order with the model events, FastForward too);
`cancelCallback(h)` drops it, a handle of an older generation is ignored.
Callbacks are **not persistable**: snapshots never contain them (nor the legacy
`PalletYard.Clock` events), and every lifecycle event drops the pending ones —
after `restored`, plan again.

#### When the runner re-binds (plan-645 L4/L5, plan-687)

A DES run is bound to a **scene generation**: `viewer.sceneGeneration` counts
every piece of material-flow layout content that was placed or removed, and
`rebindScene()` drops the scene-discovered instances and discovers the scene
anew. A rebind restarts the run at t = 0 (same semantics as the path verbs of
plan-453) — it is never incremental. These are the triggers, and there are no
others:

| What changed | When the runner re-binds |
|---|---|
| the references of a load | at `placements-materialized` — ONCE per load, and only while the runner has not served the current generation (a repeated event rebinds once, an aborted load not at all) |
| a planner drop / delete while the instancer is idle | after the synchronous burst, as ONE coalesced rebind (microtask — works while the sim is paused) |
| a runtime placement after the load (`materializeDeferred` via MCP, a plugin, a `PlanningRegistry` structural reset), or the nested references of a dropped asset | at the instancer's transition back to `idle` — everything that landed before that idle shares ONE rebind |
| content added in continuous mode | not at all; the generation moves on and the next `setMode('des')` binds instead of reusing the stale instance set |
| a document change / abort mid-materialisation | not at all — the debt lapses (`total === 0` at the idle, plus `model-cleared`) |

There is **no time debouncing**: two removals 20 ms apart are two rebinds. That
is correct, only redundant; bundling changes over time is what plan-681's
`structuralEdit` transaction is for. Internally all of this runs through ONE
funnel (`_scheduleDesRebind` in `rv-viewer.ts`), and what is skipped while the
instancer materialises — or while a transaction withholds rebinds — is recorded
as a single owed rebind that the next idle (or the transaction's close) redeems.
Every delivery re-checks the kernel identity, the mode, `isDesRestoring()` and
`served >= target`, so no trigger can bind twice or bind a scene that is gone.

Diagnostics: `trafficListenerStats().zoneListeners` (`rv-traffic-registries.ts`)
counts the zone registry's availability subscribers, which survive
`resetTrafficRegistries()` by design — a runtime that was never disposed shows up
as a growing count between runs (plan-645 N3, the cause of plan-648 §9.3b).

---

## 7. Connection State

`viewer.connectionState` (a getter over the `SimulationRuntime`) reports the overall
Live/Direct connection. When it flips, `'connection-state-changed'` fires and every
enabled plugin receives `onConnectionStateChanged(state, viewer)`.

```typescript
viewer.on('connection-state-changed', ({ state, previous }) => {
  // state, previous: 'Connected' | 'Disconnected'
});
```

This is the **viewer-wide** connection. Industrial-interface plugins
additionally emit `'interface-connected'` / `'interface-disconnected'` /
`'interface-error'` per-interface — see [doc-webviewer-interface.md](doc-webviewer-interface.md).

### `'interface-signals-synced'` — the second re-apply trigger

`BaseIndustrialInterface` emits `'interface-signals-synced'` once per
(re)connect, and the viewer answers it with `signalReapply.reapplyAll()` — the
same level re-apply §6.2 step 4 describes. A reconnect is the second moment at
which a held level would otherwise be lost: the store carries pre-disconnect
values, the components were never told they went stale.

Why this event and not `'connection-state-changed'`:

| moment | store contents | safe to re-apply? |
|---|---|---|
| `setConnectionState('connected')` | pre-disconnect values | **no** — discovery has not even started |
| end of the discovery block | still pre-disconnect | **no** — incoming values sit in `pendingIncoming` |
| first `pendingIncoming` flush | current remote state | **yes** → the event fires here |

Re-applying earlier would actively write a stale level back onto the plant. The
window is armed after a successful discovery (`_awaitingInitialSync`) and closed
by the first flush; a 2 s timeout covers an endpoint that sends nothing at all
(the store is then unchanged, so the re-apply is a harmless idempotent pass). A
FAILED discovery arms nothing — no sync, no replay, exactly as before the
feature. A disconnect closes an open window.

Drives, LogicSteps, ReplayRecordings, and the playback subsystem have an
`activeOnly` flag (`'EditorAndPlay'` / `'PlayMode'` / `'EditorOnly'`). The
fixed-update gate `isActiveForState(activeOnly, isConnected)` decides
whether they tick in the current connection state.

---

## 8. Plugin Lifecycle Hooks

The full plugin interface lives in [src/core/rv-plugin.ts](src/core/rv-plugin.ts).

| Hook | When |
|------|------|
| `init?(viewer, context?)` | Called synchronously inside `viewer.use()`, **before** any model load. Receives the `PluginContext` facade. `BaseViewerPlugin.init()` stores the context in `this.context`. |
| `onModelLoaded(result, viewer)` | After step 8 of §3.1 (state assigned), **before** `'model-loaded'` emits. Also called retroactively for plugins registered after a model is already loaded. |
| `onModelCleared(viewer)` | First step of `clearModel()`, **before** state is reset. |
| `onConnectionStateChanged(state, viewer)` | When viewer-wide connection flips. |
| `onModeActivate(mode, viewer)` | The plugin's workspace mode becomes active. Build mode-scoped resources here. The plugin instance itself persists across mode switches. |
| `onModeDeactivate(from, viewer)` | The plugin's mode is left (`from` is `null` only for the initial boot). Tear down whatever `onModeActivate` created. |
| `onDeactivate(viewer)` | The **user** switched the plugin off (`setPluginUserEnabled(id, false)`). Never fires on a mode switch or a `clearModel()`. See §8.1. |
| `onActivate(viewer)` | The **user** switched the plugin back on, after re-enable + slot re-registration + any missed `onModelLoaded`, before `onModeActivate`. See §8.1. |
| `onRenderBackendChanged(backend, viewer)` | The render backend flips between `'three'` and `'omniverse'`. |
| `onFixedUpdatePre(dt)` | 60 Hz, before drive physics (TickStage.PRE). Use to set drive targets. |
| `onFixedUpdatePost(dt)` | 60 Hz, after drive physics + transport (TickStage.POST). Use to read results / sample data / emit events. |
| `onRender(frameDt)` | Per animation frame, after `renderer.render()`. |
| `dispose()` | Viewer teardown. **Must release any held pause reasons here.** |

A plugin declares its mode membership with the optional `modes?: ModeId[]` field
(omitted = active in every mode). `core: true` is orthogonal to it: the runtime hooks
of a core plugin run everywhere, while `modes` still gates its UI slots.

For stage-based tick registration without subclassing, use `this.context.simLoop.onTick(stage, callback)` from inside `init()`. See §4.1b above.

Every callback is isolated with try/catch — a faulty plugin cannot freeze
the simulation. Disabled plugins (via UI or `_disabledIds`) are skipped for
all lifecycle callbacks except (current behaviour) `dispose`.

`order` controls invocation order in pre/post/render lists. Lower is
earlier. Default `100`. `core: true` plugins always activate even in
selective mode (`rv_plugins` declared on the GLB).

### 8.1 The user toggle — `onDeactivate` / `onActivate` (plan-435)

The feature-matrix switch is the only caller. Both sequences live in
`RVViewer.setPluginUserEnabled`; `disablePlugin()` / `enablePlugin()` are **not** involved in the
teardown, because they are also the mode reconcile path.

```
OFF  setPluginUserEnabled(id, false)
  1. onModeDeactivate           (only when the plugin participates in the active mode)
  2. onDeactivate(viewer)       — OR, without that hook and only if the plugin holds the
                                  current model: onModelCleared(viewer)
  3. disablePlugin(id)
  4. uiRegistry.unregister(id)  (only when the plugin declares slots)
  5. emit 'plugins-changed' { kind: 'user-disabled' }

ON   setPluginUserEnabled(id, true)
  1. uiRegistry.register(plugin)   — idempotent, keeps the original slot position
  2. only when the plugin participates in the active mode:
       enablePlugin(id)            — replays a missed onModelLoaded by itself
       onActivate(viewer)          — OR, without that hook, a replay of the current model
       onModeActivate
  3. emit 'plugins-changed' { kind: 'user-enabled' }
```

**Three invariants** (they are also in the Doxygen on `RVViewerPlugin.onDeactivate`):

1. `onActivate` and the fallback model replay **exclude each other** — a plugin never gets both
   for one switch-on.
2. An `onModelLoaded` replayed from the missed-load set may legitimately **precede** `onActivate`.
   It means "you missed a model", not "you are being switched on". The order is guaranteed: model
   first, activation second, so `onActivate` may assume `viewer.scene` matches the current model.
3. `onDeactivate` releases **no** model-owned resources that `onModelCleared` owns — only what the
   plugin holds beyond them (overlays, listeners, timers, sessions). The plugin therefore stays in
   the model bookkeeping and still gets its `onModelCleared` on a later real `clearModel()`. A
   plugin that bundles both into one private `teardown()` must make it idempotent
   (`if (this._down) return;`).

Both hooks are **synchronous** by contract — the switch hangs on a React `onChange`. Any async
initialisation must therefore be abortable: bump a `_generation` counter in `onDeactivate` and have
every async continuation bail with `if (gen !== this._generation) return;` before its first side
effect. `webxr`, `aas-link` and `perf-test` do exactly that.

A plugin that implements neither hook still works: the `onModelCleared` fallback covers it. The
drift guard `tests/plugin-teardown-drift.node.test.ts` fails when a new plugin has an
`onModelLoaded` but no teardown path at all.

---

## 9. Final Teardown — `dispose()`

```
viewer.dispose():
  1. for each plugin: callPlugin(p, 'dispose')
  2. loop.stop()
  3. clearModel()                ← emits 'model-cleared'
  4. window.removeEventListener('resize', …)
  5. resizeObserver.disconnect()
  6. controls.dispose()
  7. renderer.dispose()
  8. stats.dispose() (if active)
  9. removeAllListeners()
```

After `dispose()` the viewer instance is unusable. Plugin `dispose` runs
**first**, so plugins still have a live `viewer` reference while cleaning
up. After `removeAllListeners()`, any deferred async work that later tries
to emit will silently no-op.

---

## 10. Lifecycle Event Reference

Snapshot of the lifecycle-relevant events from `ViewerEvents` in
[src/core/rv-viewer-events.ts](src/core/rv-viewer-events.ts).
For the complete list (hover, selection, charts, XR, FPV, layout, etc.) see
the generated [ViewerEvents catalog](doc-events-and-hooks.md#event-catalog).

| Event | Payload | Fires when | Typical subscriber |
|-------|---------|-----------|--------------------|
| `'model-loaded'` | `{ result: LoadResult }` | After `loadModel()` step 12 | HMI tiles, KPI cards, MCP bridge, chart subscribers |
| `'model-logic-activated'` | `{ result: LoadResult }` | Executable model logic is bound — immediately for `none`/`valid` signatures, or after an explicit late activation for `invalid`/unverifiable ones. Geometry/HMI lifecycle stays on `'model-loaded'` | Anything that must not run untrusted model logic before it is cleared |
| `'signature-state-changed'` | `{ signatureState, logicRunState }` | Model-signature verification result or the `active`/`gated`/`activating` run gate changes | Signature banner, logic activation UX |
| `'raycast-ready'` | `void` | Background three-mesh-bvh build completed for every eligible NON-baked geometry — collision, transport, instance pick (not emitted for aborted loads); a baked model's own pick structure already exists when `model-loaded` fires | Plugins wanting accelerated raycasts on those geometries from the first query |
| `'model-cleared'` | `void` | First step of `clearModel()` | HMI reset, listener cleanup |
| `'scene-loaded'` | `{ scene: RvScene }` | After `loadScene()` Phase 5 | camera-startpos plugin, scene-aware overlays |
| `'simulation-pause-changed'` | `{ paused, reasons, reason }` | On `idle ↔ paused` transition only | External PLC I/O, animations, recorders |
| `'simulation-reset'` | `void` | `resetSimulation()` phase 1 | Behaviors / drives restoring start state (bind-context `onReset`) |
| `'simulation-resetstat'` | `void` | `resetSimulation()` phase 2 (or DES stat-only reset) | Statistics accumulators (bind-context `onResetStat`) |
| `'simulation-reset-complete'` | `void` | Last line of `resetSimulation()`, after the signal re-apply; also for a withheld reset that later runs | `SimulationReset` (re-baseline, Done pulse) |
| `'simulation-start'` | `void` | `resetSimulation()` phase 3 | Behaviors (re)starting from the clean state (bind-context `onStart`) |
| `'simulation-run-started'` | `{ runId, seed }` | DES engine (re)start with live material-flow components | Run-history panel, external run trackers |
| `'simulation-run-ending'` | `{ runId, seed, simTime, status, reason }` | DES run archived — on reset (`aborted`) or sim end reached (`completed`), during reset phase 1 | Run-history panel, KPI exporters |
| `'mode-changing'` | `{ from, to }` | BEFORE a workspace-mode switch begins (plugins deactivate/activate, UI swaps). Distinct from the kernel's `'simulation-mode-changed'` | Anything that must save state before the UI swaps |
| `'mode-changed'` | `{ from, to }` | AFTER a workspace-mode switch has fully applied. The viewer itself listens to re-attach/detach the runtime and re-apply the collision highlight | Highlight policy, mode-gated overlays |
| `'connection-state-changed'` | `{ state, previous }` | Viewer-wide Live/Direct flip | Status badges, reconnection UX |
| `'interface-connected'` | `{ interfaceId, type }` | Industrial interface attaches | Connection status per interface |
| `'interface-disconnected'` | `{ interfaceId, reason? }` | Industrial interface drops | Reconnect UX, alarm raising |
| `'interface-error'` | `{ interfaceId, error }` | Interface reports an error | Log panel, alarm system |
| `'component-event'` | `{ componentType, kind, path, payload? }` | Generic component lifecycle event: `mu/spawned`, `mu/consumed`, `sensor/changed`, … | OEE / parts counters, sensor monitor, plugin charts |

### Known gaps (events that do **not** exist yet)

- `'model-loading'` — would let plugins show a spinner during step 3 of §3.1
- `'model-load-error'` — see §3.3

If you need one of these today, the workaround is documented inline above.

---

## 11. Cross-References

- [doc-extending-webviewer.md](doc-extending-webviewer.md) — full plugin API,
  `ViewerEvents` reference, UI slot registration
- [doc-webviewer.md](doc-webviewer.md) — architecture overview, MCP control,
  reset semantics
- [doc-signal-architecture.md](doc-signal-architecture.md) — signal lifecycle,
  two-phase component construction
- [doc-persistence.md](doc-persistence.md) — when `scene-loaded` is the right
  hook for storage operations
- [doc-webviewer-interface.md](doc-webviewer-interface.md) — connection
  lifecycle for industrial interfaces (per-interface, separate from
  viewer-wide `'connection-state-changed'`)
- [src/core/rv-viewer.ts](src/core/rv-viewer.ts) — canonical source
- [src/core/rv-plugin.ts](src/core/rv-plugin.ts) — plugin interface
- [src/core/engine/rv-simulation-loop.ts](src/core/engine/rv-simulation-loop.ts)
  — fixed-step accumulator
