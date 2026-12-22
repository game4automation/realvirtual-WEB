# Concept simulation with primitives

Build a running concept model **without CAD**: boxes, plates, cylinders, tubes, spheres and cones with
dimensions in mm, the normal components on them, material flow in the continuous simulation and in DES.
Served verbatim by `web_help("concept")` (plan-2347).

> Dotted names like `editor.createPrimitive` are registry commands: run them with
> `web_execute(command="<id>", args={…})` or bundle several in `web_batch`. Creating and changing
> primitives needs the asset editor (`workspace.setMode {"mode":"editor"}`); loading and simulating a
> model with primitives works in every edition.

## Which tool for which part

| You need | Use |
|---|---|
| A placeholder body, a table, a station housing, a plate, a roller, a part (MU) shape | **Primitive** — `editor.createPrimitive` |
| A conveyor that moves parts in BOTH kernels | **Primitive conveyor block** — `editor.createPrimitive {"preset":"conveyor"}` |
| A catalogue part (real conveyor, robot, gripper) | the **library** (place it in the planner) |
| A pallet with content drawn from its MU data | **StandardPallet** in the DES project library — `LoadStack` (see below) |
| A part that needs exact CAD geometry (holes, fillets, profiles) | **SolidCraft** (`web_help("solidcraft")`) |
| A catalogue part in many sizes | a **parametric family** (`web_help("parametric")`) |

## Rules

- **Units:** every dimension in mm, `position` in mm, `rotation` in degrees, node frame of the asset.
- **Axes:** Length = X extent, Width = Z extent, Height = Y extent (up). A Cylinder, Tube or Cone takes
  its axial length from the field of its `axis`: `Up` → height, `Length` → length (a roller along X),
  `Width` → width. The cross-section is always `diameter` (Tube: outer diameter, Cone: bottom).
- **Pivot:** `BottomCenter` (default) — the node origin is the middle of the underside, so `position`
  y = 0 stands the body on the floor and y = 800 puts it on top of an 800 mm table. `Center` centres it.
- **Snaps:** `snaps: "flow-x"` adds `Snap-XN-<type>` (input, −X end) and `Snap-XP-<type>` (output, +X end).
  They follow every resize. Chain blocks so that one block's XP end touches the next block's XN end.
- **Change a dimension** with `editor.setField {"path":…, "componentType":"Primitive", "fieldName":"Length",
  "valueJson":"2400"}` — the body is rebuilt in the same undo step. Never add components to `_Shape`
  (refused); put them on the primitive node. Not possible while a test run or the simulation runs, and not
  on placed content (descend into the asset).
- **Material:** `material` takes a preset id (`editor.materialPresets`) or `#rrggbb`.

## Worked example — source, two stations, sink

```
web_execute("workspace.setMode", {"mode":"editor"})
web_execute("editor.createPrimitive", {"shape":"Box","name":"SourceTable","length":600,"width":500,"height":800,"position":[-300,0,0],"material":"#7f8c8d"})
web_execute("editor.createPrimitive", {"shape":"Plate","preset":"conveyor","name":"ConveyorA","length":2000,"position":[1000,760,0]})
web_execute("editor.createPrimitive", {"shape":"Plate","preset":"conveyor","name":"Station1","length":1000,"position":[2500,760,0]})
web_execute("editor.createPrimitive", {"shape":"Plate","preset":"conveyor","name":"ConveyorB","length":2000,"position":[4000,760,0]})
web_execute("editor.createPrimitive", {"shape":"Plate","preset":"conveyor","name":"Station2","length":1000,"position":[5500,760,0]})
web_execute("editor.createPrimitive", {"shape":"Box","name":"Sink","length":600,"width":500,"height":800,"position":[6300,0,0]})
```

Each conveyor block publishes the material-flow signals `Flow.Run` (in), `Flow.Running` and
`Flow.PartCount` (out; `Flow.Occupied` is set in the continuous simulation only). Add the `Source` (with a
small Cylinder primitive as part template) on the source table and a `Sink` on the sink box with
`editor.addComponent`, then save: `web_editor_save {"name":"ConceptCell"}`.

**Stations (timed processing stop) — know the limit.** Source → conveyor blocks → Sink runs in both kernels
with the same part order. A timed stop built as logic on `Flow.Run` (switch it off for the processing time
when `Flow.PartCount` rises) holds the part in the continuous simulation, but NOT in DES: there the conveyor
hands the part on in the same event that raises `Flow.PartCount`, so the stop comes too late (measured:
same order of the first 10 parts, throughput 8/min continuous vs 14/min DES). Until a two-kernel stop exists,
model processing time for DES studies with a DES `Station`, and for the continuous view with the logic above —
and say which kernel a number comes from.

Run it: continuous — `sim.playPause`; DES — `workspace.setMode {"mode":"des"}`, then
`des.fastForward {"untilSimTime":"00:01:00:00"}` and `web_query("des.stats", {})`.

## Continuous simulation and DES

| | Continuous simulation | DES (event-driven) |
| --- | --- | --- |
| Primitive body | real mesh, picked and collided like CAD | same body, no runtime work |
| Conveyor block | belt moves parts, exit sensor stops them | part arrives after length / speed |
| Bare Transport Surface + Drive | moves parts | does **not** move parts — use the conveyor block |
| `RVSensor` / `WaitForSensor` | fed by overlap | not fed — wait on `Flow.PartCount` instead |
| `Station` / `Processing` components | inert | DES only — not for a two-kernel model |
| Timed stop via logic on `Flow.Run` | holds the part at the exit sensor | too late: the part is already handed on |
| Dimensions | edited in the asset editor only | same; never an experiment parameter |

## Loaded pallets: content as data

Use **`StandardPallet`**, `library/StandardPallet.glb` in the DiscreteEventSimulation (DES) project
library, as the standard load unit for pallets with content. It is our loaded Euro pallet: `LoadStack`
draws its textured cartons from the pallet's MU data. Its default is four cartons, with a maximum of
12 (three layers of two rows by two columns).

Single article: `{ "sku": "A", "qty": 4 }`.
Mixed pallet: `{ "sku": "MIX", "items": [ { "sku": "A", "qty": 3 }, { "sku": "B", "qty": 1 } ] }`.
Set a mixed load by adding `items` to `MUData.Data`; the prepared start document contains only `sku` and `qty`.
An `items` list, even an empty one, takes precedence over the top-level `qty`/`sku`. List order is
stacking order: bottom layer first, row by row. Quantities above `MaxCount` are truncated. Missing or
invalid quantities draw nothing; an empty pallet is valid. An unknown or missing article key uses
`DefaultColor`.
Quantities must be finite numbers; text such as `"4"` draws no cartons and is never converted to a number.

Configure the `LoadStack` component on the MU template:

| Field | Meaning |
|---|---|
| `CountPath`, `ItemsPath`, `KeyPath` | MU data paths, normally `qty`, `items`, `sku`; count and key paths also apply inside each list entry |
| `CartonSize` | Stored x/y/z = length/width/height in mm; local X/Z/Y (up). Size extents (`sizeExtents: "length-width-height"`), without a handedness flip. |
| `Rows`, `Columns` | Cartons per layer in a regular grid |
| `Gap`, `LayerGap` | Space between cartons and between layers, in mm |
| `Offset` | Centre of the bottom face of the first layer, a local position in mm (Y up) |
| `MaxCount` | Maximum number of drawn cartons; `Capacity` is a read-only derived value |
| `CartonMesh` | Reference to the source mesh inside the load unit |
| `Colors`, `DefaultColor` | Article key to colour mapping (`{ Key, Color }` rows), and fallback colour |

Instance colour tints the carton texture; white preserves its original appearance. The `CartonMesh`
must be a mesh **inside the load unit**, centred at the load unit's origin and saved hidden. A
Primitive's body `_Shape/ShapeMesh` can serve as this source inside the load unit; the Primitive
node itself is not a mesh. Changing dimensions or running `editor.regeneratePrimitive` replaces
the generated body without preserving its identity, so the reference is lost. Prefer ordinary
mesh geometry for a stable source (remove the `Primitive` component before assigning it).
A source that is not a mesh reports `load-stack-carton-source-not-mesh`.

For live data edits, obtain the engine `muId` with `mu.data.find` (for example, query `path: "sku"`),
then use the existing `mu.data.set` command. `valueJson` is a string encoding a JSON value:

```
web_execute("mu.data.set", {"muId":42,"path":"qty","valueJson":"4"})
web_execute("mu.data.set", {"muId":42,"path":"items","valueJson":"[{\"sku\":\"A\",\"qty\":3},{\"sku\":\"B\",\"qty\":1}]"})
```

Replace 42 with the live pallet's engine ID. Read back with `web_query("mu.data", {"muId":42})`.
These runtime edits require active continuous simulation with local ownership and have no undo or
macro recording; the drawing updates on the next frame,
also while paused. If `items` is a list, editing only `qty` will not override it; update the list.

The drawn cartons are not separate MUs. For unloading or depalletizing individual carton MUs, use
**`EuropalletLoaded`**. Data-driven content works in real time, **not in a DES run yet**, even though
`StandardPallet` lives in the DES project's library. Rendering is verified with `webgl`;
`webgpu` / `webgpu-gl` are untested. USD export omits the cartons, and Dissolve does not include
their shadow. A rough measured guideline is around 800 pallets with shadows at 8 ms per frame;
this is not a guaranteed viewer frame time.

## Replacing a primitive with CAD later

Keep the node (components, references and signals point to it): `editor.removeComponent
{"path":"Station1","componentType":"Primitive"}` (the `_Shape` mesh stays as ordinary geometry), delete
`_Shape`, then import or place the CAD part below the node. A single replace command does not exist yet.
