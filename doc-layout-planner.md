# Layout Planner & Library Objects — realvirtual WEB

> **Applies to:** Community layout planner. The Unity export sections require Unity Professional; commercial asset-editor workflows require the corresponding WEB module.
> **Reference baseline:** 6.3.43, documentation reviewed 2026-09-16.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

This document describes the **Layout Planner** plugin and the **library
object** pipeline that feeds it: how library objects are authored in Unity,
how they are exported to GLB, how the Planner discovers and consumes them,
and how their pivot is computed.

The Layout Planner lets a browser user assemble industrial layouts (cells,
lines, halls) by dragging reusable library objects (conveyors, robots,
fixtures, scans) onto a grid, positioning them with translate / rotate
gizmos, and snapping them to each other or to the floor. The plugin lives
under [`src/plugins/layout-planner/`](src/plugins/layout-planner/).

![Layout Planner — the library panel (realvirtual-Library) with conveyors and pallets, placing a snap-connected chain conveyor on the grid](docs/images/screenshot-layout-planner.jpg)

**Live demo:** [web.realvirtual.io/demo (Planner)](https://web.realvirtual.io/demo/?scene=published%3ADemoPlanner&mode=planner)

---

## 1. Concepts at a glance

| Term | Meaning |
|---|---|
| **Library object** | A single-root GLB authored in Unity and treated as one reusable, repositionable unit in the browser. |
| **Library catalog** | A JSON document listing library entries (`LibraryCatalog` in [`rv-layout-store.ts`](src/plugins/layout-planner/rv-layout-store.ts)). |
| **Placed component** | An instance of a library entry placed in the current scene. Stored as `PlacedComponent`: `id`, `catalogId`, `glbUrl`, `label`, `position`, `rotation`, `scale`, plus optional `splatUrl` (the placement is a Gaussian splat, not a GLB), `visible` (missing = visible) and `signalMappings` (live CONNECT signal links, serialized with the placement — see doc-persistence.md §1.5). |
| **Pivot** | The local origin of a library object. The gizmo, layout snap and rotation centre all use the pivot. |
| **WebPivot marker** | Optional Unity component that overrides the auto-pivot for a specific library object. |
| **Snap point** | Named empty Object3D inside a library object that acts as a typed connector to another asset. Authored in Unity as `Snap-<DIR>-<TYPEID>`. See §6. |
| **TypeId** | Compatibility key carried in a snap-point name. Two snaps may mate only if their typeIds match. |
| **Flow** | Direction semantics of a snap (`in` / `out` / `bidi`) encoded in the sign letter `N` / `P` / `B`. Controls which pairings are allowed. |
| **Pair / paired snap** | Bidirectional connection between two snaps, recorded as `pairedSnapId` on both ends. A paired snap is `occupied`. |
| **Chain** | The transitive closure of assets reachable through paired-snap edges. In chain mode, dragging one member rigidly moves the entire chain. |

A library object is just a GLB plus metadata. Nothing in the GLB format
itself distinguishes a "library object" from a "full scene" — what makes a
GLB a library object is how it is *authored* (single root, library-shaped
content) and how it is *consumed* (one entry in a catalog, instantiable many
times).

---

## 2. Authoring a library object in Unity

### Missing component on an older part

Standard material-flow library parts carry their component in the GLB. Their
filename no longer activates Conveyor, Turntable, ChainTransferUnit or
OverheadConveyor behavior. The **Problems** warning **Library component missing**
(`library-component-missing`) names the affected part and the required component.

Place the part again from the current library, or select its root and add the
named component through **Inspector > Add Component**. The component feature loads
on demand; the warning disappears when the component is present. Adding the
component supports Undo and Redo. Loading an older part does not rewrite it.

### 2.1 Single export

This optional workflow requires realvirtual Professional in the Unity Editor:

1. Select the GameObject that should become the library object root.
2. Open **Tools → realvirtual → Export → realvirtual WEB**.
3. Click **Export as Library Object**.
4. Choose a `.glb` destination in your project or library folder. Import it into
   your project or register it in the library catalogue. A file placed in
   `public/models/` does not automatically become selectable.

The export uses the multi-root constructor with a single transform, so the
exported scene has the GameObject itself as the top-level glTF node — no
`__root__` wrapper. The resulting GLB drops in cleanly as one entry in any
catalog.

### 2.2 Batch export

For building a whole library at once:

1. Select **multiple** GameObjects in the hierarchy.
2. Click **Export Selected as Library Objects (Batch)** in the same panel.
3. Choose a destination folder.
4. Each selected GameObject is written as its own single-root `.glb`
   named after the GameObject (sanitized).

Objects marked `IExcludeFromGLBExport` are skipped. Existing files in the
target folder are overwritten after a single aggregate confirmation. A
summary dialog at the end reports successes and failures and offers a
"Open Folder" button.

### 2.3 Optional pivot marker — `WebPivot`

By default the WebViewer computes the pivot of a library object from its
geometry (see §3). To override that with a hand-authored pivot, place an
empty child GameObject anywhere under the library root and add the
**Web Pivot** component
(`Packages/io.realvirtual.professional/Runtime/WebViewerHMI/WebPivot.cs` (optional Unity Professional source; not included in Community))
to it. The child's transform position is the pivot — move it with the
Scene-view gizmo to wherever the rotation / snap origin should sit
(typically the floor-center of the base, the centre of a mounting flange,
or the tool-flange of a robot).

The marker is a pure Unity-side metadata component (no runtime function).
It is serialized automatically by the GLB export plugin like any other
`Web*` component, so no extra wiring is needed.

**One marker per library object.** Multiple markers in the same subtree are
not supported — the first one found in depth-first order wins.

---

## 3. Pivot semantics

When a library object is loaded into the Planner the WebViewer recalculates
its pivot before it ever sits in the scene. Two paths, in order:

1. **WebPivot override.** If any descendant carries `WebPivot` in its
   `userData.realvirtual`, the marker's world position becomes the new
   origin — both XZ and Y come from the marker. Geometry is shifted by the
   inverse offset so the visual position of the model is unchanged but its
   local origin now coincides with the marker.

2. **Auto AABB bottom-center (fallback).** If no marker is found, the new
   origin is `(AABB.centre.x, AABB.min.y, AABB.centre.z)` — the centre of
   the model's full axis-aligned bounding box, projected down to the
   bounding box floor.

The implementation is `pivotToFloorCenter` in
[`src/core/engine/rv-placement-pivot.ts`](src/core/engine/rv-placement-pivot.ts),
re-exported by the planner's `model-cache.ts`.

Pivot measurement uses unit root scale and restores the placement's position, rotation and scale afterwards, so scaled placements keep the same local content offset on deferred load, activation and composition.

**Marker = placement pivot = contact point.** Floor alignment does not shift a
marked object by its bounds bottom. `layout.place` and direct placement put the
marker at the requested X/Y/Z, including elevated targets; compose uses the same
pivot, so save/reload preserves the world pose. Robot library assets mark
`Snap-YN-robotmount`. A hanging delta robot is placed by snapping this mounting
point to a frame, even though its geometry extends below the contact point.

**Mounting height — `WebPivot.MountHeight` (plan-2592).** The marker has one
web-only field, `MountHeight` in mm (default 0, 0 to 20000; registered in
`web-only-fields.ts`, Unity ignores it). It is the part's **start height**: the
height of the mounting plane above the floor. The library's autonox DELTA RL3
(1250 mm) and RL5 (2050 mm) carry it. The start height of a new placement is
decided in this order, highest first:

1. an explicit `y` in `layout.place` (also `0`) or in a direct
   `placeComponent(entry, [x, y, z])`;
2. `onto` or a port snap — the surface / snap pose wins, `MountHeight` is ignored;
3. `MountHeight` > 0 — the part hangs at that height (ghost, drop, `layout.place`
   without `y`, `placeComponent(entry, [x, null, z])`, a part link opened through
   the planner entry, which places without `y`);
4. Drop to surface / floor, as before.

Accepted deviation from this order (plan-2592, 02.12.2026): in `layout.place`,
`onto` wins over an explicit `y` — the surface height is used and the given `y`
is ignored. DES harnesses and agents call `layout.place(id, 0, 0, 0, onto=X)` and
expect the part on X's surface.

A part with `MountHeight` > 0 keeps its current height on drag, live drag and
drag end even with **Drop to surface** on, and a duplicate keeps the current
height of its source. The gizmo's Y handle is shown when every selected part is
mounted (or Drop to surface is off); in a mixed selection it stays hidden while
Drop to surface is on, and that selection is not dropped live either. The
height stays editable per placement (Y handle, Inspector **Position (m)**).
Without the field (`MountHeight` 0) every part behaves as before.
Cold cache: a drop that lands before a part's geometry has loaded commits the
placeholder, which has no marker yet, at the floor / drop height. When the real
geometry swaps in and it is a mounted part, the planner books ONE follow-up move
to `MountHeight` through the placement-transform channel (an isolated job, its own
undo step `Mount <name>`). The job decides nothing in advance: in its executing
queue slot it re-checks the condition and builds the target from the committed
state then (Y = `MountHeight`, X/Z/rotation as they are now). It books nothing when
the placement's height was changed by any job since the drop that APPLIED (also one
that ran inside a transaction the mount waited behind, or one undone since), when the
placement was removed, the model changed, or the drop was undone. A height move that
the builder or a document guard refused applied nothing and decides nothing: the
mount still follows (the mark is set only after the job's successful apply). A placeholder
never port-snaps and the drop has no explicit `y`, so nothing else can have
decided the height.

`WebPivot` is also available through the normal **Add Component** workflow in the
asset editor, with a component header and the one field `MountHeight`. The marker node's position
defines the pivot. Adding a marker to an already placed asset moves its
placements on the next compose: this is an asset-author decision. Existing
unmarked assets retain their bounds-based placement behavior. The spike
`Acceptance-Cell` is rebuilt with the marked assets during acceptance (Option A).

When hosted and bundled libraries contain the same document id, the panel shows
the hosted entry once its manifest is loaded; otherwise it shows the bundled
entry. A new `layout.place` without `libraryProjectId` tries hosted first and,
if its asset cannot be read, retries the bundled document once. The placement
stores the source actually used. Explicit library choices and saved references
remain bound to their named source, including when that source is offline.

### Why bottom-center and not contact-footprint?

The auto path uses the **full AABB centroid**, not a contact-footprint
centroid. Predictable and explicit: drop a library object onto the floor
and it lands centred on the cursor with its lowest point on the floor.
Asymmetric models (a robot with a long arm overhang, an L-shaped fixture)
get a pivot above the geometric centre of the AABB floor rectangle — which
may be over empty floor space. That is intentional. When you need the
pivot somewhere else (a robot base, a flange, a corner), use a `WebPivot`
marker.

---

### Placing a library part in the asset editor (development)

In development builds, `editor.placeAsset` creates an authored `AssetReference`
node in the open editor document, using one `placeReference` op and one undo
step. Its arguments are `catalogId`, `providerId`/`sourceId` (or
`libraryProjectId`), `parentPath`, `name`, `positionMm` and `rotationDeg`.
Pose values are parent-local. Names become unique when the command resolves;
loading preserves them.
The `placeReference` forward derives `LayoutObject: { CatalogId: reference.assetId, Locked: false }` without `Label` (the node name supplies it), so rule 15a picks the placement root consistently on creation, redo and draft/remote replay.

Dragging a library card onto the editor viewport places it under the selection
(or the document root) at the ground-plane hit. Dragging onto a hierarchy row
uses that row as parent, at its origin. Both targets dispatch the same command
and preserve the library qualifier in the HTML drag payload. A planner draft
is never started in editor mode. Parents inside referenced content and splat
entries are refused. The command and drops share the development release gate
`editor.placeAsset`.

Saving writes the reference node, its NodeId and overrides; loading and redo
materialize through the ordinary placement instancer. Undo releases the content
before detaching the node. `layout.place/move/remove/snapAttach` remain refused
in the asset editor; the refusal names `editor.placeAsset`, `editor.transform`,
`editor.delete` and `editor.rename`.

In editor mode, `layout.list` reads the open document under `currentModelRoot`
on every query. It lists each own `AssetReference` node with its live `name`
and `label`, `path`, `address`, `assetId`/`catalogId`, and optional
`providerId`/`sourceId` (`libraryProjectId` for a library-project reference).
Materialized library content and the hidden undo trash are excluded. This
works without the planner plugin: place, rename, delete and undo appear
immediately, and the planner does not adopt editor placements into its store.

In planner mode, the existing placement snapshot reads its label from the
live placement node by placement id. An old `LayoutObject.Label` is a read
fallback only when the node has no name. Planner marker writers still include
`Label` for compatibility with the existing planner paths and their tests;
editor-created reference nodes continue to author no `Label`.

`editor.delete` parks a materialized placement (also below a deleted parent)
with its instances intact for undo. Undo restores the content occurrence
addresses as well as the geometry. When save or document teardown flushes the
trash, every nested instance is released through the placement instancer;
shared baked geometry remains owned by the shared asset.

On opening an editor document, an own node with `LayoutObject.CatalogId` but
without `AssetReference` produces an `editor-inline-placement` warning in
Problems: it was “written without a library connection — place it again with
the library”. This check also runs on descend/back and editor reinitialization.
It does not inspect placed library content, change the document, or migrate
old inline placements.

## 4. Library catalogs

A catalog is a `LibraryCatalog` document (see
[`rv-layout-store.ts`](src/plugins/layout-planner/rv-layout-store.ts)) that
groups library entries into a single Planner tab. Each entry is a
`LibraryCatalogEntry` with at minimum an `id`, `name`, `category`, and
either a `glbUrl` (mesh asset) or a `splatUrl` (Gaussian splat).

Catalogs come from four sources:

| Source | How it's discovered |
|---|---|
| **Built-in catalogs** | Bundled with realvirtual WEB, listed in the Catalog tab. |
| **Local Folder** | The user picks a working folder via the File System Access API. The Planner scans `library/` for `.glb` and `splats/` for `.splat` / `.ksplat` / `.ply`. Subfolders become **collections** (filter chips); the first subfolder also maps to a **category** for `conveyor`, `robot`, `machine`, `fixture`, `des`. |
| **Remote URL** | A catalog JSON hosted at a URL added through the Catalog tab. |
| **GitHub repository** | A `github.com/<owner>/<repo>` URL (optionally `/tree/<branch>` or `/tree/<branch>/<subfolder>`). The Planner scans the repository tree via the public GitHub API for every `.glb` file, turns each into a `custom` entry whose `glbUrl` is the file's raw URL, and maps the immediate parent folder to a **collection** chip. No `catalog.json` is required. |

In the desktop Library window, the search field sits above the filter chips.
The chips take up at most three rows and scroll independently of the parts grid.
Folder chips show the last folder name, with the full path in a tooltip on hover.

### 4.1 The standard library

A standard parts library ships with every build and loads automatically on
startup from the **bundled local assets** under
[`public/library/`](public/library/) — not from any remote source.
The library is the project `prj_realvirtual_library`: its manifest is
`<BASE_URL>library/project.json`, so the same code reaches it in dev and in a
build alike, and each `documents[].path` resolves against that same base. The
manifest is generated by
[`scripts/build-local-library-catalog.mjs`](scripts/build-local-library-catalog.mjs),
which scans the folder and derives each entry's category and name from its
sub-folder and filename.

If the fetch or parse fails there is a **legacy fallback**: an
`import.meta.glob('/public/models/library/**/*.glb')` scan of the *old*
location. The shipped library moved into the DemoRealvirtual project, so that
path now only catches local scratch (`Custom/`, `imports/`) — do not treat
`public/models/library/` as the library's home.

The library appears as a catalog tab named *realvirtual Library*, and thumbnails
are rendered at runtime.

Additional catalogs are **opt-in** — they are never loaded by default. Append a
catalog-JSON URL or a GitHub repository (see below) with the `?library=<url>` URL
parameter (repeatable), or add one at runtime through the Catalog tab.

The accepted GitHub repo-scan URL forms (`isGitHubRepoScanUrl` /
`buildCatalogFromGitHub` in
[`rv-layout-store.ts`](src/plugins/layout-planner/rv-layout-store.ts)):

- `https://github.com/<owner>/<repo>`
- `https://github.com/<owner>/<repo>/tree/<branch>`
- `https://github.com/<owner>/<repo>/tree/<branch>/<subfolder>`

A URL that points directly at a `.json` file or a `/blob/` path is treated as
a catalog manifest / single file, not a repository scan.

Library previews are **never rendered by the panel** (plan-776). A catalog
entry shows the picture its catalog names — an absolute `thumbnailUrl`
(cloud, Asset Manager, SimReady), or the saved-preview pointer `thumbnail`
(`<Category>/.thumbnails/<id>.<hash8>.webp`, relative to the catalog), which
`build-local-library-catalog.mjs` derives from the category folder on every
build. A project document shows the sidecar its last save wrote (the row's
`thumbnail` pointer, read through the project backend). Everything else shows
the "No preview" type tile — there is no "Generate preview" button and no
render-on-view fallback. A planner save renders the same picture an editor save does (one
rule and one studio look for every document, placed objects included). See `doc-webviewer.md` →
*Library Thumbnails*.

`pivotToFloor` on a catalog entry gates the §3 pivot recalculation per
entry. It defaults to `true` for GLB entries and `false` for Gaussian
splats (splats don't have a meaningful AABB-floor concept). The WebPivot
marker takes precedence regardless of this flag.

### 4.2 Texture budget of library objects

A library object is downloaded, decoded and uploaded to the GPU on its first drop, so its
textures decide how long that first drop takes. Every image embedded in a GLB under
`public/library/` stays within **2048 px per side and 2 MB encoded**;
`tests/library-texture-budget.node.test.ts` fails otherwise.

Why: until 2026-11-05 `CartonBox.glb` (324 triangles) embedded a 4096×4096 PNG of 15.6 MB,
and `EuropalletLoaded.glb` carried the same image. The first carton drop spent 349 ms parsing
that PNG, and the texture took about 85 MB of GPU memory with mipmaps. Both files now embed
it as a 2048×2048 JPEG (195 KB). The material is opaque, so dropping the alpha channel does
not change the look:

| File | Before | After | GLB load (three.js, headless Chrome) |
|---|---|---|---|
| `CartonBox.glb` | 15.6 MB | 0.24 MB | 567 → 62 ms |
| `EuropalletLoaded.glb` | 17.4 MB | 2.0 MB | 863 → 97 ms |

When exporting a library object from Unity:

- Keep textures at 2048 px or less; 1024 px is enough for most parts. Barcodes and small
  print are the reason this one stays at 2048.
- Use JPEG for opaque materials. PNG only where the material really uses alpha
  (`alphaMode` `MASK` or `BLEND`).
- After replacing a GLB, run `node scripts/build-local-library-catalog.mjs`. The catalog
  stores each file's SHA-256 and size, and the browser cache verifies every download
  against them.

---

## 5. Drop, snap, gizmo

### Drop

When the user clicks an entry in the catalog the Planner instantiates the
GLB (cached by URL via `ModelCache`), runs the pivot recalculation, and
adds it to the scene at the cursor position projected onto the grid. The
placed object is registered with the viewer's node registry so other
plugins (Gaussian splats, multiuser sync, MCP) can address it by path.

### Snap

Three independent snap systems, in priority order when more than one is
enabled:

1. **Snap points** (component-level) — match named ports on each library
   object (e.g. conveyor input ↔ conveyor output). The dominant placement
   mechanism for assembled layouts. Documented in §6 below.
2. **Bbox snap** — magnetic snap to other layout objects' bounding-box
   edges/centres. See [`bbox-snap.ts`](src/plugins/layout-planner/bbox-snap.ts).
3. **Grid snap** — translation snaps to `gridSizeMm`; rotation snaps to
   `rotationSnapDeg`. Both are configurable from the Planner panel.

When a snap-point match engages during a drag, it overrides bbox and grid
snap for that frame. Bbox snap overrides grid snap.

### Drop-to-surface

When `dropToSurface` is enabled, every translation drops the moved object
onto the highest surface beneath it (raycast from the pivot's world XZ).
For multi-selection, the entire selection moves as one rigid group via the
centroid pivot built in
[`multi-select-pivot.ts`](src/plugins/layout-planner/multi-select-pivot.ts).

### Transform gizmo

A standard Three.js `TransformControls`-based gizmo, with `select` /
`translate` / `rotate` modes. The gizmo sits at the object's local origin
— which is exactly the pivot computed in §3. Choosing the right pivot at
authoring time means the gizmo is always where the user expects.

### Placements with a mechanism (plan-2434)

A placed asset that carries a kinematic mechanism (a delta robot, a linkage)
may be moved, rotated and tilted at any time, also while the simulation runs.
The mechanism solves in its **solver frame F, the innermost placement node**;
nothing captured during the build is held in world coordinates, so a placement
move is one transform change and no correction pass runs (contract
component-model rule 10). Gravity and other external loads enter at the
boundary of that frame, so a tilted placement still sees gravity pointing down.

Three cases refuse the mechanism build before any solve instead of solving
wrongly, each with a `mechanism-build-refused` entry in the Problems panel and an
error finding on the mechanism:

- the placement pose is not rigid — scale other than 1, a mirror or a shear
  (`MechanismFrameNotRigid`);
- the placed asset authors a world-space anchor
  (`WorldAnchorInPlacedAsset`) — author the anchor relative to a body instead;
- boundary nodes of the solve (root group, driven links) belong to another
  placement than the mechanism's anchor (`MechanismOwnershipSplit`).

### Programs follow their placement (plan-2592)

Robot and mechanism programs (`IKPath`, `MechanismPath`) and their points live
beside the placement in the project document, never inside placed content
(node-identity rule 9). When a placement moves, the programs bound to it move
with it in the **same op and the same undo step**. The binding is derived, never
stored: a program is bound when its robot (`IKPath`) or its `Mechanism`
(`MechanismPath`) lies in the moved placement, at any depth, so a nested
placement's programs follow an outer move too. Old documents load unchanged.

Every writer of a placement transform goes through one builder,
`buildPlacementTransformOp` in
[`placement-transform-op.ts`](src/core/hmi/placement-transform-op.ts): gizmo drag
end (written once, after the final drop), the 180° flip, multi-select drag (all
members in one op), Inspector Position/Rotation, the Set-Position dialog, the
snap flip, and `layout.move` / `web_layout_move`. The writer passes the recorded
pose from gesture start (`before`) and the final pose (`after`); the builder
returns the plain `transformPlacement` op when nothing is bound, otherwise one
composite with absolute `transformNode` edits for the carried nodes. Undo, redo
and document replay apply those stored edits and never derive the set again; an
Inspector number scrub stays one step through a keyed coalesce chain.

All writers hand their **target** pose to ONE serial placement-transform channel
per document (`PlacementChannel.queue` in `layout-planner/planner-placement-channel.ts`). Each request is a job
that runs **inside the document queue** (`applyPlanned`): it reads the before pose
of the placement (the store record, which only committed ops change) and the
point poses from the same committed state, builds, applies and confirms in one
slot; no before pose is captured outside. The live nodes are only the preview and
may run ahead while jobs wait. A refused job (builder, participant or document
guard) records nothing and puts the preview back to the last **committed** pose;
jobs queued behind it read the committed state when they run, so nothing inherits
an unconfirmed pose. Rapid edits (an Inspector scrub, several MCP moves not awaited)
never lose or double a step.

Overlapping commands (plan-2592 1b). A document transaction is one shared,
reference-counted buffer, so two concurrent callers would fold into ONE
transaction: the first caller hears "ok" while its edit still sits in the buffer,
and a refusal of the last one rolls both back. Therefore `layout.move` runs as an
**isolated** job: it opens no transaction, its edit is its own history entry
(labelled `Move <name>`), and it is recorded directly.

Since plan-2596 the planner no longer waits for a free document itself: the
document's own **transaction admission** does that (doc-webviewer.md, "Transactions:
admission, attribution, notification debt, dispose"). An isolated job takes an
`isolated` admission ticket (`PlacementChannel._runOwnTransaction`). The document
opens it in FIFO order once the transaction in front has settled, including one
whose commit or rollback is still running. The check and the reservation are one
step, so no foreign transaction collects while the job's slot plans and applies. A
stream of other transactions cannot starve the job either, because it is queued, not
polling. Its op is still recorded as its OWN entry
(`RvDocument.applyPlanned(plan, { ownEntry: true })`), so the reservation itself
commits nothing. The old wait loop is gone: before, the job waited for
`whenNoTransaction()`, then booked nothing in its slot if a transaction had opened
meanwhile, and waited again. The command answers only after its entry is in the
history, so a later refused job cannot take it back. `layout.place` (add + height
move) takes a ticket the same way, so a concurrent place or move never shares it.
Called INSIDE a caller's transaction (align, path network: several moves as one
step), both fold into that step as before. Transactions the planner opens for its
own jobs (place, Inspector scrub) never count as a caller's.
An Inspector scrub (Position/Rotation number scrub, coalesce key
`placement-transform:<ids>`, 500 ms, one undo step per scrub) goes through the same
admission, so it never nests into a waiting `layout.place` whose refused height
move would roll it back. Only further steps of the same scrub (same key) arriving
while its own transaction is still open fold into it, as one gesture.
An isolated move recorded while a foreign transaction collected gets its commit
notification (commit hooks, `onChanged`, document autosave) once that transaction
settled, also when it ends empty or aborts (the document's notification debt).
A ticket not admitted within 30 s is withdrawn (`AbortSignal`) and the job is
refused by name. A document disposed while the job waits rejects it at once with
`RvDocumentDisposedError`. Both paths clear the timer, and the job never starts
afterwards.

Known limit: a `layout.move` (or Inspector scrub) dispatched while a foreign,
non-planner transaction is collecting (`inTransaction`) is treated as part of
that caller's step and folds into it. The 30 s limit does not apply then, and a
rollback of that transaction takes the move back with it. Do not run `layout.move`
in parallel with a long-running non-planner transaction when the move must stand
on its own. The document cannot tell "called from inside that transaction" from
"called at the same time". Explicit call membership is plan 2597, together with the
other residual risks moved there: a stale `prev` of a direct setter captured before a
wait, gesture identity (one undo step per scrub), join options through `EditTarget`,
and scrub ownership (plan-2592 residual risk 1).

What moves (K2): the bound program nodes and every waypoint a bound program's
`Path` addresses. A node whose ancestor already moves is not written. A waypoint
that a program **not** bound to the same placement (or bound with another motion)
also addresses stays where it is (`layout.move` reports it under
`skipped: shared-waypoint`). Programs bound to nothing, and the waypoints only they
address, stay too. Any such node under a carried program gets a compensating local
edit so it stays fixed in world space (K10). Only nodes of the project document are
written.

A carried IK point is a rigid co-move with **every** robot whose path addresses
it: the IKTarget transform participant keeps its `AxisPos` / `ExternalAxisPos`
byte for byte, no re-solve (K11). A compensated (world-fixed) point is not a
co-move and takes the participant's ordinary rules: one robot re-solves, several
robots leave it "not taught" with a Problems entry. Every IK point whose relation
to one of its robots changes gets such an edit in the same op, also without a
transform of its own: a world-fixed point at the document root whose moving and
stationary robots now disagree gets a no-op transform the participant answers, and
a point inside the moved placed content addressed by a stationary robot is set
"not taught" as a component value (no transform into placed content). A point
moved on its own still re-solves as before.

The move is refused, nothing is recorded and the live preview and the store return
to the recorded pose (Problems entry `placement-move-refused`, `layout.move` answers
`refused`) when a bound program would have to follow a placement with a scale
other than 1 or a non-rigid motion, when a node to be written belongs to placed
content, when its new pose cannot be expressed with its local scale kept (a
rotation under a non-uniformly scaled parent), or when the document itself refuses
the step. A placement without bound programs never refuses. The snap flip runs its
move as a channel job and changes snap occupancy and pairing only after that job
committed; its (async) result is `placement-move-refused` when the job was refused.
The `MechanismPath` binding is contributed by the private mechanism-planner
feature through `registerPlacementProgramResolver`. While the gizmo drags, points
stay behind until release (the carry is part of the drag-end op).

### Align tool (plan-779)

Corner-on-corner alignment for the case the other tools leave open: bbox snap
only knows the outer hull, the gizmo rotates, snap points exist only on
conveying equipment. Align translates placement **A** so that a picked
triangle corner of A lands on a picked triangle corner of **B**. It never
rotates. Code: [`src/plugins/layout-planner/align/`](src/plugins/layout-planner/align/),
public (AGPL), no private imports.

| File | Role |
|---|---|
| `align-state.ts` | Tiny external store: `open`, armed slot, slots A/B, axes, `offsetM`, revision. Static. |
| `AlignPanelHost.tsx` | Overlay slot (order 101), renders `null` until open, then lazy-loads the panel. |
| `align-math.ts` | Pure functions with module scratch: `pickNearestCorner` (≤ `CORNER_SNAP_PX` = 12 px), `computeAlignDelta`, `translateInParentFrame`. |
| `align-pick.ts` | Runtime loaded on first open: pointer capture, hover candidate, slot rules, liveness, overlay. |
| `align-action.ts` | `evaluateAlign` (corners, target, delta, chain members, `canAlign`) and `runAlign`. |
| `align-overlay.ts` | Pink rings (screen-constant size) and the dashed line A → target, `userData._isAlignOverlay`. |
| `AlignPanel.tsx` | The window: slots, axis toggles, offset and move rows in **metres**, Align button. |

The toolbar button (`PlannerAlignButton`, `AlignCornerIcon`) sits in the
`model` tool group (order 290) and is visible only while planner authoring is
live.

**Picking.** While a slot is armed, `align-pick` installs a window-capture
listener that swallows LEFT-button `pointerdown`/`up` (and the `dblclick`
right after a pick) on the canvas. Left does not navigate in this viewer, so
the camera is untouched, and every planner canvas listener (floor gizmo,
direct drag, marquee, path handles, click-select) is shielded at once. Touch
passes through. Hover asks `RaycastManager.pickDetailed()` at most once per
animation frame and only after the pointer moved. It returns the raw triangle
(mesh, face, vertex indices), and `pickNearestCorner` projects its three
corners to screen space. Slot rules: A = the outermost record
(`recordRootOf`) of an unlocked placement; B = any visible geometry including
the main model, but not A and not inside A. A click that breaks a rule does
nothing. There are no error texts. Re-picking A re-checks B.

**Slots store the corner in the mesh's LOCAL frame.** `evaluateAlign`
therefore recomputes the world corners from the current scene each time, and
Align is idempotent: a second press with a changed offset gives the absolute
result, not an increment. A slot whose mesh left the scene or became hidden
reports *object gone* (liveness check), and Align is disabled.

**Moving.** `cornerA_world := cornerB_world + offset` on the enabled world
axes (default X and Z, Y off = keep the height); disabled axes keep A's value.
A delta below `ALIGN_EPSILON_M` (1e-6 m) books nothing. `runAlign` moves every
member through the existing `layout.move` command, inside ONE scene-store
transaction: one undo step, no new command, op or save format. Chain mode
mirrors the gizmo. On: every member of A's snap chain
(`snapPoint.chainRootsFor`) moves by the same world delta. Off: only A moves,
and `snapPoint.detachAssetConnections` releases its connections. A locked
member disables Align.

**Lifecycle and cost.** A closed window costs nothing: no listeners, no
overlay in the scene graph, and the runtime is not loaded. `alignClose()`
empties both slots, stops picking and removes the overlay. It runs on the
close button, the toolbar toggle, leaving planner mode, plugin deactivation
and `model-cleared`. Every open docks the window to the 3D view's lower-left
corner (`FloatingPanel` `persistGeometry={false}` and `edgeInsets`), so it
never remembers a position.

Tests: `tests/align-math.node.test.ts`, `tests/align-state.node.test.ts`,
`tests/layout-planner-authoring-modes.test.ts` (button only in authoring).
`pickDetailed` is the documented exception to the pick resolution pipeline,
see `doc-webviewer-interface.md` and the bake-picking contract, rule 15.

### How a committed placement renders and picks (plan-745 → plan-753)

> **Since plan-753 Phase 3 a GLB placement is an instance of a BAKED asset.**
> `viewer.placements.resolveBaked` (→ `ModelCache.getOrLoadBaked`) bakes a library
> object once per document into a few chunks (uber + textured + one per mover);
> `viewer.placements.materialize` (→ `BakeRegistry.instantiate`) hangs
> plain `Mesh`es over those shared geometries under the placement root, rebuilds
> only the LOGIC nodes (components, snap ports, movers) from the master and
> clones `keep` meshes (Lamp, Ray, fluid) with their own material. Picking runs
> through the `PickBackend` (triangle → segment → owner → instance node), the
> highlight through the `chunk-outline` strategy (whole chunk meshes or pooled
> drawRange wrapper proxies in the OutlinePass). Persistence is unchanged
> (reference + transform); the asset editor still opens the master. See
> `doc-node-paths.md` §9.
>
> **Reload of a saved layout = the same instances (plan-753, 2026-09-17):** the
> loader does NOT compose + bake a planner placement in place. It leaves every
> `AssetReference` + `PlacementMeta` root empty and marked (`deferPlacements`,
> on for every viewer load — since plan-774 the asset editor's authoring loads
> too, which keep only their OWN content unbaked), and the placement
> instancer materialises it after the load from the asset's shared
> `BakedAsset` — one bake per asset, smaller assets first, occurrences join the
> in-flight bake. A monolith without references is baked by the loader itself,
> destructively, and its template IS what gets placed (plan-754).

#### One primitive, core-owned (`viewer.placements`)

Every way a placed reference becomes an instance goes through **one** primitive,
`PlacementInstancer` in
[`src/core/engine/rv-placement-instancer.ts`](src/core/engine/rv-placement-instancer.ts).
The **viewer** owns the single instance (`viewer.placements`) together with the
document-scoped `ModelCache`
([`src/core/engine/rv-model-cache.ts`](src/core/engine/rv-model-cache.ts)) — not the
planner plugin. That is why a viewer **without** the planner (HMI deployments)
loads a layout document as shared instances too.

| Call | What it is |
|---|---|
| `resolveBaked(ref, { signal?, overrides? })` (its `forceSplitNodeIds` option was removed with `trsByNodeId`, plan-769; `overrides` pick a parametric variant) | THE bake-key derivation: a `project:` id → library registry (`resolvedCacheKey`), else `url \|\| glbUrl` with a bundled `library/…` path re-rooted onto this deploy's `BASE_URL`. One bake per (asset, document). |
| `materialize(root, baked, { id, label, catalogId, overrides?, pivot? })` | THE order, synchronous, no planner knowledge: thaw root → `LayoutObject` markers → instantiate → subtree markers → shadow flags → floor-centre pivot → `AssetOverrides` (after the pivot) → world matrices → render mode. |
| `release(root)` | gives the instance back, nested placements included (`BakeRegistry.releaseSubtree`, innermost first). |
| `materializeDeferred(entries, hooks?)` / `whenMaterialized()` | the reload queue; `whenMaterialized()` resolves when the queue of the current load is empty — and on a document change, after which orphaned materialisations write nothing. |
| `clearDocument()` / `dispose()` | document change (called by `RVViewer.clearModel`): abandon the queue, release core-owned instances, THEN retire the bakes (F11). |
| `state` / `progress` / `sealLoad()` | the **scene-ready contract**: `state` is `'materializing'` while a deferred placement is queued or baking; `progress` = `{ state, total, materialized, pending, missing }`; the viewer calls `sealLoad()` right after `model-loaded`, from where the instancer owes exactly ONE `onSettled` (→ viewer event `placements-materialized`) — also for zero references, `aborted: true` on a document change. |

**Scene-ready contract (plan-753, part 2).** A reopened layout is complete only when the queue
is empty — 5–16 s after `model-loaded` on an Arburg layout. One state, one event, one join point:
`viewer.placements.state`, the event `placements-materialized` (once per load) and
`viewer.whenSceneReady()` (no load in flight AND placements idle; `whenPlacementsMaterialized()`
on the planner is the same queue). What the core does with it: the fixed-timestep simulation is
**held** with the pause reason `placements-materializing` (a source must not feed a line whose
successor conveyor is not there yet — with *Vanish MUs* on, the snap-connectivity gate would delete
the MUs; the Sim toolbar tooltip names the reason, DevTools shows `Placements: N pending of M`),
one batched `drives-changed`, the DES re-bind, the ground-disc fit and **one camera re-fit when
the camera was not moved** since the load framed the (then empty) root. The planner itself needs no
join: each late registration re-schedules the snap pairing and refreshes the hierarchy panel. The
save path never reads the scene graph for references (`bakeIntoGlb` = source bytes + op log), so
an autosave mid-materialisation writes every reference. MCP: `web_document_open` /
`web_project_open` wait for the join point within a budget and report
`placements: { total, materialized, pending, missing }` (+ `placementsHint` while `pending > 0`);
`web_status.placements` is the live state. Plugin-side guidance:
[doc-extending-webviewer.md](doc-extending-webviewer.md) § *`model-loaded` is not "the scene is complete"*.

Entries and what stays planner-side:

| Entry | Planner code | Around the primitive |
|---|---|---|
| floor drop | `placeComponent` | `alignToFloor`, parenting, `registerPlaced`, store + op log |
| snap drop | `placeAtSnap` → `placeAtSnapPoint` | snap matrix, occupancy / pairing; a rejected drop `release()`s |
| duplicate / paste | `_clonePlacement` | offset, re-drop, store |
| draft (warm cache) | `_startGlbDraft` | preview flags, gizmo |
| draft swap (cold cache) | `_runPendingLoad` → `swapPlacedGeometry` | placeholder teardown, keep `position.y` |
| restore / undo / op replay | `placeFromRecord` → `_buildPlacementFromRecord` | saved TRS, visibility, bindings |
| reload | `adoptPlacements` → `placements.materializeDeferred(entries, hooks)` | the hooks: dead-`blob:` url fallback, `registerPlaced('full')`, visibility, marker sync, bindings, missing-reference placeholder |

`registerPlaced` (`integrateSubtree`) is called the same way by all of them; its
planner-independent middle — naming scan, `processExtras`, deferred logic,
transport topology, drives, placed behaviors, LogicSteps — is
`integratePlacedContent` in
[`src/core/engine/rv-placement-integrate.ts`](src/core/engine/rv-placement-integrate.ts),
which is also what the viewer runs for a deferred placement when no planner
claims it. Snap ports, id maps, unique names, aux raycast targets of virtual /
DES nodes, selection and undo stay in the planner.

**Rule:** never call `BakeRegistry.instantiate()` from the planner, and never
derive a bake key outside `PlacementInstancer.sourceOf`. A new entry goes into
the table of `tests/placement-instancer.test.ts`, whose source guard fails on a
direct `.instantiate(` under `src/plugins/layout-planner/`.

A placement is a **composition unit**, and it is treated as one all the way
down: in the hierarchy tree, in the render pipeline, and in the pick
geometry. Three things are worth knowing when touching this area.

**1. The tree shows units, not meshes — because that is all there is.**
Since plan-754 the hierarchy is not a projection at all: it is the three.js
scene graph. A placed asset shows as few rows because the destructive bake
built few nodes — the raw CAD parts of a baked placement do not exist. The
old `hierarchyScope: 'composition'` projection is gone with it. The asset
editor loads with `preserveHierarchy`, does not bake, and therefore still
shows every authored part. See `doc-node-paths.md` §9.

**2. Drag and commit both use the chunks.** The ghost of a dragged library item
is an instance of the same `BakedAsset` the commit will use (shared geometry,
no copy), so the preview is exact and the drop is cheap:

| Stage | What happens |
|---|---|
| drag / `registerPlaced('light')` | a bake instance under a preview root; no components, no snap ports |
| commit / `registerPlaced('full')` | components, snap ports, logic — the chunk meshes already render and pick |
| move (gizmo, undo/redo, MCP) | the node moves; its chunk meshes are children and follow by parent-matrix propagation |
| delete | `BakeRegistry.release` — the chunk meshes leave the tree; the shared geometry is freed only when the last instance of the asset is gone AND the asset was retired (document change) |

Placing the same catalog asset N times therefore shares ONE set of chunk
geometries; only the `Mesh` wrappers (a handful per placement) and the logic
nodes are per placement. A drive subtree inside the placement is its own mover
chunk, parented under its drive node so it follows the motion.

**3. Picking is per chunk, resolved through the hit segment.** The
`PickBackend` raycasts every live chunk mesh (the loaded model's and every
placement's) and resolves the hit triangle in O(1) through its segment to that
segment's owner node; the planner's ancestor
override then promotes that node to the placement root for selection. Nothing
is rebuilt on a drop or a delete — a placement appears and disappears with its
chunk meshes.

Consequences to respect when editing `scene-mutations.ts`:

- A drop, a snap-drop and a delete must **not** rebuild any scene-wide
  structure. The only non-baked placements are virtual / DES entries
  (`buildVirtualNode`), which register their meshes as aux raycast targets —
  keep that branch symmetric (add on register, remove on delete).
- Never `dispose()` a chunk geometry from the planner. `disposeSubtree` /
  `disposeModelSubtree` skip geometries registered in `chunkMetaOf`; the
  `BakedAsset` refcount (`release` / `retired`) is the only owner.

---

## 6. Snap points

Snap points are named empty Object3D nodes that act as **typed connectors**
between library objects. Where bbox snap is generic geometry magnetism,
snap points carry semantics: a conveyor's "roller output" only mates with a
"roller input" of the same type. The Planner reveals matching snaps as the
user drags, pulls the dragged asset magnetically into the matching pose,
and locks both ends into a paired connection so they move as one chain.

The implementation lives under [`src/plugins/snap-point/`](src/plugins/snap-point/).

### 6.1 Naming convention `Snap-<DIR>-<TYPEID>`

Snap points are authored in Unity as empty GameObjects whose **name** encodes
their role. The Planner discovers them at GLB-load time by parsing the name
— there is no separate metadata channel.

```
Snap-<AXIS><FLOW>-<TYPEID>

AXIS    = X | Y | Z          — cardinal axis the snap faces
FLOW    = N | P | B          — flow semantics encoded in the sign letter
            N = INPUT  (inbound port)
            P = OUTPUT (outbound port)
            B = BIDI   (either direction)
TYPEID  = arbitrary string; may contain hyphens
```

Examples:

| Name | Meaning |
|---|---|
| `Snap-ZN-convroll`   | Z-axis **input** for `convroll` (roller-conveyor input) |
| `Snap-ZP-convroll`   | Z-axis **output** for `convroll` (roller-conveyor output) |
| `Snap-ZB-convroll`   | Z-axis **bidirectional** `convroll` snap (e.g. turntable) |
| `Snap-XB-flange-1`   | X-axis bidi connector with `typeId = "flange-1"` |

Two name parts are independent:

- **AXIS** picks the *named* axis. The actual outward direction used by
  the alignment math is derived from the snap's **position** inside its
  owning asset, not from the sign letter — this makes snaps robust against
  Unity → glTF X-flip and asset rotation. See `snap-alignment.ts`.
- **FLOW** controls compatibility (see §6.2).

Parser: [`snap-name-parser.ts`](src/plugins/snap-point/snap-name-parser.ts).

### 6.2 Compatibility

Two snaps may engage iff:

1. Their **typeIds are identical** (case-sensitive string match).
2. Their **flows are compatible**:

    | A ↔ B | Compatible? |
    |---|---|
    | `in` ↔ `out`   | ✓ |
    | `in` ↔ `bidi`  | ✓ |
    | `out` ↔ `bidi` | ✓ |
    | `bidi` ↔ `bidi`| ✓ |
    | `in` ↔ `in`    | ✗ — two inputs would clash |
    | `out` ↔ `out`  | ✗ — two outputs would clash |

The axis letter is **not** a compatibility filter — outward direction
comes from snap position, so an `X` snap can mate with a `Z` snap when the
assets are rotated correctly.

A snap that is already occupied is excluded from candidate lookups. Snaps
on the same `ownerRoot` are never mated with each other.

### 6.3 Registry and discovery

At model load the snap-point plugin walks the loaded subtree, parses every
node name, and registers each match with `SnapPointRegistry`
([`rv-snap-point-registry.ts`](src/core/engine/rv-snap-point-registry.ts)).
The registry is the runtime source of truth for snap state:

- Indexed by `typeId` (compatibility lookup) and by `Object3D.uuid` (direct
  access).
- Indexed by `ownerRoot` for O(degree) per-asset lookups (chain walks).
- Tracks `occupied` and `occupiedBy` per snap so a paired snap cannot
  accept a second connection.

Each `SnapPoint` carries:

| Field | Meaning |
|---|---|
| `id`            | The Object3D `uuid` — collision-free, generated by Three.js |
| `object3D`      | The empty node in the GLB hierarchy |
| `dir`           | Parsed direction (`axis`, `sign`, `code`) |
| `typeId`        | Parsed typeId |
| `flow`          | `'in' \| 'out' \| 'bidi'` derived from the sign letter |
| `ownerRoot`     | Library asset root this snap lives under |
| `occupied`      | True iff something has been placed on this snap |
| `occupiedBy`    | Placed-component id of the connected asset |
| `pairedSnapId`  | Snap-id of the opposite half of the connection |

Snaps are wiped on `onModelCleared` and rescanned on every `onModelLoaded`.

### 6.4 Pairing and connection lifecycle

A connection is a **bidirectional, symmetric pair** between two snaps. The
registry maintains the pair through three operations:

| Operation | Effect |
|---|---|
| `pair(idA, idB)`              | Sets `pairedSnapId` on both ends; idempotent. |
| `markOccupied(id, placedId)`  | Sets `occupied = true` and `occupiedBy = placedId`. |
| `markFree(id)`                | Frees this snap **and its partner** symmetrically, clearing `occupied`, `occupiedBy`, `pairedSnapId` on both sides. |

Both ends are always managed in lock-step. Freeing one end never leaves
the partner in an "orphaned-occupied" state.

Connections are created in two places:

- **Picker placement.** When the user clicks an empty snap marker, picks a
  library entry from the popup, and confirms, `SnapPlacementService.place`
  inserts the asset snap-aligned to the target and pairs the two snaps.
- **Magnetic drag-snap.** See §6.5.

Connections are destroyed when:

- The owning asset is **deleted** from the scene (`unregisterUnder(root)`
  walks the subtree and frees every pair it touches).
- The user **ALT-drags** the asset (`_detachAssetConnections` severs every
  pair owned by that root before the drag arms).
- Chain mode is **disabled** at drag start (treated as solo-drag —
  same effect as ALT-drag).
- A drag **overstretches** an edge (the chain-break check in
  `applyChainFollow` frees the pair once the world distance between two
  paired snaps exceeds `CHAIN_BREAK_FACTOR × magnetRadius`; this only
  fires when external code moves a member out of step with the gizmo).

The `walkChain(start)` BFS returns the transitive closure of asset roots
reachable through paired-snap edges — the chain that follows a drag.

### 6.5 Magnetic drag-snap

`SnapMagneticController`
([`snap-magnetic-controller.ts`](src/plugins/snap-point/snap-magnetic-controller.ts))
turns drags into snap-aligned placements without an explicit click on a
snap marker.

**Lifecycle** (driven by `layout-drag-start / -tick / -end` viewer
events emitted by the layout planner):

| Phase | Action |
|---|---|
| `armForDrag(root, …)` | Cache the moving asset's snaps and the candidate set: every other registered, non-occupied snap that shares at least one typeId with the moving snaps. In chain mode the moving "pool" is expanded via `walkChain(root)` to every transitively connected asset; their world-relative offsets are captured for rigid follow-up. |
| `tick(root)`          | Each gizmo frame, find the moving/candidate pair with the smallest world-space distance below `radius` (default **400 mm**). If found, override the moving root's transform via `computeSnapAlignedWorldMatrix` so the pair lands snap-aligned. |
| `applyChainFollow()`  | After `tick`, set every chain member's world matrix to `movingRoot.matrixWorld × relMatrix` so its relative offset is preserved exactly. Then check for any edge that has stretched beyond `CHAIN_BREAK_FACTOR × radius` and free it. |
| `disarm(committed)`   | On drag-end, if a pair is engaged and `committed` is true, mark both ends `occupied` (cross-referenced) and call `pair(...)` to record the bidirectional link. |
| `cancel()`            | Drop arm state without committing (ESC, programmatic). |

**Modifiers and toggles**

- **Chain mode** (planner setting `chainModeEnabled`, default on) — paired
  assets follow as a rigid group. When off, each asset moves on its own
  and its existing connections are severed at arm time.
- **ALT-drag** — solo drag override regardless of chain mode. Triggers
  the same `_detachAssetConnections(root)` path as chain-off mode.
- **Snap-point magnet toggle** (planner setting `snapPointMagnetEnabled`,
  default on) — when off the controller never arms; drags use bbox/grid
  snap only.

**Visual feedback**

- `SnapChainPreview` glows every member that will move with the drag
  *before* the user has moved the cursor — hover an asset that
  participates in a chain and the whole chain lights up.
- `SnapMarkerRenderer` reveals matching empty markers as the cursor enters
  a candidate asset (proximity-based, with a short grace period so the
  user can move into the marker). The Planner toolbar's "Show All Snaps"
  toggle pins every idle marker visible regardless of hover.

### 6.6 Library-catalog integration

When the user clicks a vacant snap marker the picker popup needs to list
**every library entry that has at least one compatible snap**, not the
whole catalog. That lookup is served by
[`library-snap-index.ts`](src/plugins/snap-point/library-snap-index.ts):

- On first request for an entry, the GLB is loaded once via `GLTFLoader`,
  scanned for `Snap-*` node names, and the parsed snap list is cached.
- The cache lives in memory **and** in `localStorage` under
  `rv-snap-index-v2:<glbUrl>` so subsequent sessions skip the load. The `v2`
  bump exists because the indexed `flow` is now **normalized through
  `forcesBidiPort(glbUrl, typeId)` at index time** — a v1 entry would carry the
  un-normalized flow and answer compatibility queries differently from a fresh
  scan, so the whole keyspace was retired rather than migrated.
- `findCompatibleLibraryAssets(entries, typeId, preferOppositeDirCode?, targetFlow?)`
  walks the catalog, filters entries by `typeId === target.typeId &&
  flowsCompatible(targetFlow, snap.flow)`, and returns
  `{ entry, ownSnapName }` pairs ready for the picker.
- `preferOppositeDirCode` is informational: when an asset exposes
  multiple matches it picks the one whose named axis matches the target's
  opposite (e.g. target `ZP` prefers candidate `ZN`). Outward alignment
  itself still runs off snap position, not the name.

The picker thus stays catalog-agnostic and works with **built-in**,
**local-folder**, and **remote-URL** catalogs (§4) without any extra
authoring step beyond the snap names in the GLB.

### 6.7 Validation rules

Before a placement commits, `SnapPlacementService.canPlace` enforces:

- The target snap must not be `occupied`.
- The asset must contain the named `ownSnap`.
- The `typeId` of `ownSnap` must equal the target's `typeId`.
- The flows must be compatible (in↔out, bidi↔anything).
- The asset must have **uniform scale** (epsilon 1e-4) — `Matrix4.decompose`
  misbehaves with non-uniform scale (Three.js issue #3845), and a
  non-uniform scale would skew the rigid alignment math.

Failures surface as `{ ok: false, reason: '…' }` for the picker to show
inline.

### 6.8 Persistence of paired connections

The registry itself is rebuilt from scratch on every model load — paired
state is recovered by walking the placed-component list (see §7) and
re-running the same `pair(...)` calls that the drag/picker flow uses. No
separate connection table is serialized; the placed components plus the
GLB snap names are sufficient to reconstruct the chain graph
deterministically.

### 6.9 Component orientation flip

A placed library component with **two compatible snaps** of the same
`typeId` (for example a belt with `Inlet` + `Outlet`, both
`typeId='belt'`) can be re-oriented 180° around its connection without
deleting and re-placing it. The component is unpaired on the currently
engaged snap, rotated so the OTHER compatible snap inherits the
connection, and re-paired through the partner.

There are two ways to trigger the flip — both call the same
`flipPlacedComponent` service in
[`src/plugins/snap-point/snap-flip-service.ts`](src/plugins/snap-point/snap-flip-service.ts):

1. **Context menu** — right-click on the placed component and choose
   **Flip orientation (180°)**. The entry only shows when the
   component is currently paired through one snap and a same-typeId
   sibling snap exists on the same asset.
2. **Click icon** — while hovering or selecting a flippable component,
   a circular-arrow sprite appears just above the asset. Clicking the
   sprite flips the orientation immediately. The icon disappears
   automatically when dragging the asset with the gizmo so it doesn't
   compete with the standard transform handles.

The flip is **reversible**: flipping the same component a second time
restores the original pose (to ±1e-4 tolerance). It is blocked while the
simulation is playing — drives may be moving the hierarchy mid-tick. The
new transform is persisted via the regular `'layout-transform-update'`
event, so the layout-planner op-log, store, and multiuser replication
all pick it up automatically.

The 3D icon overlay can be turned off via the visual-settings toggle
`Show snap-flip icons` (default on). The context-menu entry is always
available. Components with three or more compatible snaps (crossings,
junctions) are out of scope for this MVP — only the binary flip case is
handled.

---

## 6.10 Locked LayoutObjects

Every placed catalog item carries `userData.realvirtual.LayoutObject` with
a `Locked` boolean. When `Locked = true`:

- Edits on any sub-path under the LayoutObject root are rejected.
  `RvExtrasEditorPlugin.updateOverlayField` returns `false` and logs a
  warning instead of writing to the userData / op log. This guards nested
  Drive / Sensor / Signal properties so a locked asset can't drift from
  the catalog defaults.
- The LayoutObject row itself remains editable. The user can flip the
  `Locked` flag back to `false` directly in the inspector without first
  unwinding nested overrides.
- The Transform / Set-Position / Delete context-menu actions skip locked
  entries (they remain hidden or disabled if every selected item is
  locked).

### Placing something locked (plan-741)

`Locked` is written by `makeLayoutObject(label, catalogId, locked)` in
`scene-mutations.ts` — the single place the marker is built, used by all seven
placement paths. It defaults to `false`, so ordinary placements are unchanged.

To place something locked, pass the intent down the import chain:

```ts
placeComponent(entry, position, { locked: true })       // planner API
importObject(viewer, items, { locked: true })           // import sink
startImportJob(viewer, provider, input, { …, locked })  // import dialog
```

The DXF tab is the first caller: a hall floor plan is a reference to build a
layout *on*, and being able to drag or delete it by accident is a bug, not a
feature. The dialog reads the tab's own `lockedReference` option out of its
input and only honours it in the planner sink — an asset in the editor has no
layout object to lock.

Deleting a LayoutObject (single or multi-selection) also purges every
overlay entry whose path falls under the deleted subtree. Re-placing a
catalog item with the same root name therefore starts from the GLB
defaults — sub-overlays from the previous instance never leak across.

---

## 7. Persistence

Planner state splits across three homes.

**1. The unified Scene model** (see [`doc-persistence.md`](doc-persistence.md))
carries the *content*:

- `catalogUrls` — list of catalog source URLs the user has loaded.
- `gridSizeMm` — grid size, in `edits.settings`.
- `placed` — list of `PlacedComponent` records, materialized from the
  `addPlacement` / `removePlacement` / `transformPlacement` ops.
  A record is read and written in the scope of the planner's document
  (`viewer.currentModelScope`, plan-780): in Edit in library an unqualified
  record is the library's document, a new placement of the library's own
  document is written unqualified, one of another project qualified (a
  placement the library cannot resolve on its own is kept and named in a
  Problems warning). The library card's "preparing" state is keyed by the
  qualified entry key, so two libraries sharing a document id never mark each
  other.

**2. localStorage** carries the *UI preferences* — they follow the browser
profile, not the scene. Fourteen keys are declared in
[`rv-layout-store.ts`](src/plugins/layout-planner/rv-layout-store.ts):

| Key | What |
|---|---|
| `rv-layout-autosave` | Legacy single-slot autosave (migrated once on boot) |
| `rv-layout-grid-enabled` | Grid snap on/off |
| `rv-layout-grid-size` | Grid size in mm (mirror of the scene value) |
| `rv-layout-rotation-snap` | Rotation snap in degrees |
| `rv-layout-drop-to-surface` | Drop-to-surface mode |
| `rv-layout-bbox-snap-enabled` | Magnetic bbox snap on/off |
| `rv-layout-bbox-snap-mid` | Include bbox centres as snap references |
| `rv-layout-bbox-snap-side` | Include bbox edges as snap references |
| `rv-layout-bbox-snap-tolerance` | Bbox snap tolerance in mm |
| `rv-layout-show-neighbor-distances` | Neighbor-distance hints on/off |
| `rv-layout-neighbor-distance-max` | Max neighbor distance in mm |
| `rv-layout-snappoint-magnet-enabled` | Snap-point magnet toggle (§6.5), default on |
| `rv-layout-chain-mode-enabled` | Chain mode (§6.5), default on |
| `rv-layout-doc-mode` | Documentation mode — component datasheets on hover/selection |

Plus, declared elsewhere: `rv-layout-library-urls` (user library
subscriptions), `rv-layout-active-tab` (last selected tab) and
`rv-layout-library-origins` (`url → LibraryOrigin` map), all in
[`src/core/library/library-types.ts`](src/core/library/library-types.ts);
`rv-layout-signal-link-mode` ([`signal-link-mode-store.ts`](src/plugins/signal-bind/signal-link-mode-store.ts)),
and the per-asset snap index `rv-snap-index-v2:<glbUrl>` (§6.6).

**3. The browser Cache API** carries the *bytes*: GLB blobs are cached by
`ModelCache` in the `rv-assets-glb-v2` bucket, keyed by URL + catalog `sha256`
(plan-508; URL alone when the catalog has no hash). The old `rv-planner-glbs`
bucket is deleted the first time the new one is opened.

---

## 8. Folder layout for a local library

The recommended on-disk layout for a Local-Folder catalog:

```
<working folder>/
├── library/
│   ├── conveyor/
│   │   ├── RollConveyor2m.glb
│   │   └── RollConveyor2m.png        # optional thumbnail
│   ├── robot/
│   │   └── ABB_IRB1200.glb
│   ├── fixture/
│   │   └── Pallet1200x800.glb
│   └── PalletHandling/               # → collection chip "PalletHandling"
│       └── PalletLift.glb
└── splats/
    └── Hall1/
        └── Scan.splat                # → category "splat", collection "Hall1"
```

The first level under `library/` is mapped to a category (`conveyor`,
`robot`, `machine`, `fixture`, `des`, otherwise `custom`). All parent
directories under the source root become collection chips in the Local-Folder
tab.

---

## 9. URL parameters & deep links

The viewer reads several query parameters at startup that are relevant to the
Layout Planner. They compose, so a published link can boot directly into a
specific authoring state.

| Parameter | Effect |
|---|---|
| `?mode=planner` | Boots a fresh empty scene and opens the Layout Planner in authoring mode. If an explicit `?scene=` or `?model=` is also given, that scene/model loads instead of the empty one and the Planner still opens on top. |
| `?doc=<doc_…>` | Boots the project document with that id — the form the viewer MINTS for anything the project owns (plan-716 §2.5). `?scene=<id>` still resolves for old links via the permanent alias map, but nothing writes it for a document any more. |
| `?scene=empty` | Boots a fresh empty scene (no base GLB). The Planner is wired but not auto-opened. |
| `?doc=new` | Reserved value: same fresh empty scene as `?scene=empty`, meant for the editor entry `?doc=new&mode=editor` — the asset editor then creates a real document in the project in view (My Workspace if that project is read-only), opens it directly without the projects dashboard and shows the CAD import dialog immediately. Never collides with a stored document (those ids carry the `doc_` prefix). |
| `?library=<url>` | Appends a catalog source on top of the standard library (§4). Repeatable: `?library=<a>&library=<b>`. Accepts catalog-JSON URLs and GitHub repo-scan URLs. |

| `?entry=planner&library=<slug>&part=<documentId>` | Planner entry link (plan-2321), used by *Open in planner* on the online library catalog. After consent it creates a NEW document `Planner - <date>` in the browser project (never overwrites; `(2)`, `(3)` if taken), attaches the hosted library if needed, opens the library panel on the part's first collection and highlights the part. `part` is an exact document id, never a name. Unknown library or part: a toast, the planner stays usable. The URL becomes `?doc=<id>&mode=planner` right after the document exists, so a reload reopens it. Agents: `document.create` then `library.attach` then `library.reveal` (`{projectId, documentId?}`, view-only, no undo step). |
A shareable "start planning" link is simply:

```
https://<your-deploy>/?mode=planner
```

The `?mode=planner` deep-link is handled in
[`main.ts`](src/main.ts) (scene routing) and opens the panel via
`LayoutPlannerPlugin.openPlanner()`.

---

## 6.11 Tool sockets (robot flange, plan-2308)

A snap node that carries the component `AssetSocket` is a **socket**: it takes a tool as a component value, not as a placed object.

`Kinematic.Parent` has no effect across placements. The viewer bakes the robot and cell separately.
Use the flange socket declared in `RobotIK.ToolSocket` to mount a tool on a placed robot.
Save the robot asset and reload any open cell after changing the declaration.

- **Declare:** put `AssetSocket` on a `Snap-*` node of the carrier (for example the robot flange). `Accepts` lists the counter-snap type ids it takes (default `robotflange`; an empty list takes nothing), so `layout.snapSuggest` at a socket never offers another robot. `Flip` is reserved until tool seating is implemented.
- **Attach:** `layout.snapAttach` on a socket writes the tool as an `AssetReference` into `AssetOverrides.byAddress` of the outermost placement (one history step, qualified with `providerId`/`sourceId` when the tool lives in another project). The viewer materialises it as a nested placement under the socket; the tool moves with the flange.
- **Detach:** `layout.detach` saves an **empty override** (`AssetReference: {}`). The file keeps this harmless empty entry; it is not removed.
- **Seat:** the tool origin sits on the socket frame. A tool whose matching counter-snap is not at its origin is refused at attach (and shown in Problems if such a value is stored): put the counter-snap at the tool origin.
- **Empty socket** is valid: no Problems entry.
- **Declare the robot's tool socket:** `RobotIK.ToolSocket` is a same-file `ComponentReference` to an `AssetSocket` (`{ type: 'ComponentReference', componentType: 'AssetSocket', address: '#<socket-id>' }`, default `null`). Author it in the robot document; it cannot be overridden in a placed instance.
- **Active TCP (Commercial feature `robot-tool-tcp`):** the single `robottcp` snap port in the attached tool's document occurrence takes precedence, then the robot's authored `RobotIK.TCP`, then the flange (with the legacy `ToolOffset` semantics). An empty socket falls back normally; a missing or ambiguous tool port reports a Problem and uses the robot's fallback. Nested tool occurrences do not contribute ports to the outer tool. Community keeps the authored TCP/flange behavior.
- **Named TCPs** (`robot.namedTcps`, stable since 2026-12-18) Put a `ToolTcp` on each selectable robottcp snap. Give each a distinct name. The socket's `ActiveTcp` stores a component address in the document that supplies the tool. A valid selection takes priority over the tool default and then the sole candidate. An unresolved choice stays in the file. A tool with ambiguous ports remains mounted.
- At standstill, the Inspector can select a runtime tip for this robot. Reset or reload restores the start selection. During motion the Inspector shows a pending authored change until the robot stops. When replacing the tool with `layout.socketReplace`, pass `clearActiveTcp: true` to clear the start selection in the same undo step. Omitting it preserves the selection.
- **Never stored:** attaching a tool changes the socket relation only. The active TCP is derived at runtime; no `RobotIK.TCP` value or `AssetOverrides` key `TCP` is written for it. A reusable robot/tool combination is an assembly document that holds the socket value.
- **Inspect/export:** `web_query('ik.robot.state', { path })` adds `tcpSource: 'tool' | 'tcp' | 'flange'` and `toolAddress` (the hosting socket's occurrence address for `tool`, otherwise `null`). Program export measures the physical flange-to-active-TCP `ToolPose`, including the attached tool. With source `tool`, one `EXPORT_TOOL_TCP_DERIVED` warning identifies the attached tool as the source and asks you to check the tool frame on the controller. If the physical pose cannot be verified, the export reports that limitation.

## 6.12 Runtime robot tool changes (plan-2461, stage A)

The Commercial `robot-tool-change` feature (stable since 2026-12-10, release gate
`robot.toolSocket`) activates on `component:ToolSeat`. Put `ToolSeat` on each
storage `AssetSocket` node, with `Robot` referencing the allowed `RobotIK`.
`SignalRelease` and `SignalTake` are PLCOutputBool control slots;
`SignalOccupied` is PLCInputBool feedback. `ToleranceMm` defaults to 5, is
greater than 0 and at most 100, and checks flange-to-seat position distance.
The flange must be stationary; Take requires an empty flange and occupied
seat, Release a tool on the flange and an empty seat.

On `IKTarget`, `ToolChange` is `None` (default), `Release` or `Take`, with a
`ToolSeat` component reference. Optional `ExpectedTool` references the tool's
origin `AssetSocket`, not its current parking seat; it is checked before the
move, also for `None`. At arrival: emit target-reached (cancellation discards
the pending action), change the tool, then run ordinary point actions such as
SetSignal and waits. Pick/Place/PickAndPlace cannot share a change point.
Changes wait for stopped drives and forbid blending; a refusal holds the path
without per-tick retries. Correct the cause and restart or reset.

After an effective tool revision since path start, subsequent PTP targets are
solved for the new TCP with the unchanged taught `AxisPos` as elbow/wrist
configuration reference. This also covers seat-signal changes, linked paths
and switching back to the original tool. Missing solver or matching solution
holds with `tool-change-no-solution`; stale joint replay is refused.

Seat commands consume rising edges. Load/reset/reconnect reapply establishes
the held level as baseline; a fresh false-to-true edge is needed. In PRE,
Release precedes Take when both rise on one seat. Occupied publishes the final
state in POST, only when changed. No signal command approaches the rack.

This is a runtime coupling over the authored socket relation: no re-parenting,
document op or undo entry. The active TCP follows the coupled tool; a parked
default tool stays a station obstacle. Coupled tools use the flange collision
group while retaining checks against the environment; collision bodies are
invalidated on coupling changes. Stop/pause keeps state. Reset restores the
authored socket poses, occupancy and default/empty flange. Planner saves and
embedded exports retain authored poses without moving the live scene.

`ik.robot.state` exposes `flangeState`, `coupledToolAddress`, and `releasedTools`
with separate tool-origin and parking-seat addresses, alongside `tcpSource`
and `toolAddress`. See [webviewer.mcp.md](webviewer.mcp.md#runtime-tool-changes)
for the refusal codes. Stage A refuses changes in DES/RobotHandling
(`tool-change-des-unsupported`); snapshots of IK paths carrying tool-change
state are refused with `TOOL_CHANGE_SNAPSHOT_UNSUPPORTED`. Program export
refuses included paths containing change points with
`EXPORT_TOOL_CHANGE_UNSUPPORTED` and no partial instructions. DES event-time
refresh, snapshot participation and RobotHandling integration belong to plan-2547.

## 10. See also

- [`doc-webviewer.md`](doc-webviewer.md) — overall architecture and the
  scene loading pipeline.
- [`doc-persistence.md`](doc-persistence.md) — how Planner state is stored
  in the document model.
- [`doc-extending-webviewer.md`](doc-extending-webviewer.md) — plugin
  system and how layout-planner integrates as a plugin.
- [`src/core/engine/rv-placement-instancer.ts`](src/core/engine/rv-placement-instancer.ts) —
  `PlacementInstancer` (`viewer.placements`): `resolveBaked` + `materialize`, the one
  placement primitive; [`rv-model-cache.ts`](src/core/engine/rv-model-cache.ts) — `ModelCache`;
  [`rv-placement-integrate.ts`](src/core/engine/rv-placement-integrate.ts) — planner-independent registration.
- [`src/plugins/layout-planner/model-cache.ts`](src/plugins/layout-planner/model-cache.ts) —
  `alignToFloor`, `dropToSurface` (+ re-exports of `ModelCache`, `pivotToFloorCenter`).
- [`src/core/engine/rv-gltf-unwrap.ts`](src/core/engine/rv-gltf-unwrap.ts) —
  `unwrapGltfRoot`. It moved out of `model-cache.ts` because the asset editor
  needs it too; `model-cache.ts` re-exports it, so existing imports still work.
- [`src/plugins/layout-planner/rv-layout-store.ts`](src/plugins/layout-planner/rv-layout-store.ts) —
  catalog/placement state, Local-Folder discovery, persistence wiring.
- [`src/plugins/snap-point/`](src/plugins/snap-point/) — snap-point plugin
  (name parser, registry, picker, marker renderer, magnetic controller,
  chain preview, placement service, library snap index).
- [`src/core/engine/rv-snap-point-registry.ts`](src/core/engine/rv-snap-point-registry.ts) —
  runtime registry, pairing, occupancy, chain walk.
- `Packages/io.realvirtual.professional/Editor/WebViewer/WebViewerToolbar.cs` (optional Unity Professional source; not included in Community) —
  Unity-side export entry points.
- `Packages/io.realvirtual.professional/Runtime/WebViewerHMI/WebPivot.cs` (optional Unity Professional source; not included in Community) —
  pivot marker component.
