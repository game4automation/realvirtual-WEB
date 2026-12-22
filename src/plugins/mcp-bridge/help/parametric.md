# Parametric families: choosing a workflow

Registry writes use `web_execute(command, args)`; queries use `web_query(command, args)`.
Discover arguments with `web_commands`. The legacy commands `editor.parametric.define`,
`editor.parametric.inspect`, `editor.parametric.set` and their
`web_editor_parametric_define/inspect/set` tools remain valid.

## Decision table

| Need | Workflow |
|---|---|
| Fits, mating surfaces, standard parts, manufacturing, STEP | **SolidCraft** or CAD import |
| Box, plate, roller or placeholder for concepts | **plan-2347 primitives**, `editor.createPrimitive` |
| Catalogue families from base parts and rules (conveyors, gantries) | **plan-650 families**, plus plan-2349 in the Planner |
| Procedural scene objects (pallet, carton, illuminated pushbutton, sign, enclosure, frame) | **plan-2362 blueprint** |
| **Do not generate:** organic forms, freeform castings, anything above approximately 20,000 triangles, third-party logos | Request CAD/scan input or decline |

The approximately 20,000-triangle workflow threshold is separate from the hard allocation limits below.

## Privacy rule

- Send photos/datasheets to a cloud model **only for public catalogue parts or with customer consent**.
- **Never upload customer CAD.** Give the AI only locally measured numbers, such as bounds and mating dimensions.
- The preview mosaic is **isolated**: only the generated object on a neutral background. Use `web_eye {draftId}` for it.
- The blueprint travels in the GLB. **Foreign families are untrusted**; use the normal generator consent flow before execution.

## Creating a new family with Three rule code

Write new families as Three rule code: `function generate(values, parts, THREE, RV)`
returns `{ scene, components? }`, where `scene` is a `THREE.Group` containing named
objects, and optional `components` describes components on generated nodes. Geometry
and positions use family-local millimetres, Y up; the runner converts to metres once.
Use `RV.material(name)` for declared, unchanged material presets, `RV.snap(axis, flow,
typeId)` for snap ports, `RV.collider(sizeMm, centerMm?)` for BoxCollider nodes,
`RV.uv.box|planar|fit(geometry)` for texture coordinates (see *RV.uv* below) and
`RV.sign(name, { sizeMm })` for a safety-sign quad (see *RV.sign* below) and
`RV.decal(name, { widthMm, heightMm })` for a picture of a document image material shown once
(see *Document image materials* below).
Keep names stable and the result deterministic for the same inputs.

On a node without a ParametricComponent, `editor.parametricDraft` writes
`Runtime: 'Three'` when no runtime was supplied. Accept saves that value and records
the complete resolved definition in its macro line. Existing families retain their
runtime, including an absent field (Sandbox). Files and old complete macro definitions
without Runtime also remain Sandbox; loading never migrates them. To create a family
from the existing Sandbox recipes below, explicitly supply `Runtime: 'Sandbox'`.
The legacy `editor.parametric.define` command creates Sandbox families from build plans.

Three code runs with full access to this browser tab. Once loading (including initial
placements) is complete, a model with no unknown native code permits code supplied by
UI, agent commands or in-session macros without a dialog. This includes existing
code-free/Sandbox models and models whose native code this browser already remembers.
Saving remembers the admitted direct edits in this browser, as for a new empty model.
A model bringing unknown native code returns `consent-required` until a human allows
it; after consent, submit a fresh invocation. Don't run grants no editing permission
to that model. Later unknown code from imports, placements, codePath or loaded macros
still needs consent; rejecting it preserves an already clean opening's permission
for other direct edits. Commands, MCP and macros can never answer the dialog. Batches and
macros stop at the consent boundary: retry remaining batch steps only, or replay with
`fromStep: stoppedAtStep` (0-based) so earlier edits are not repeated.

Create a target with `editor.createEmpty`, then use its returned `address`. This
complete definition deliberately omits Runtime to exercise the new-family default.
Put the JavaScript block into `definition.Code` without changing it.

```json three-family
{
  "ApiVersion": 1,
  "Params": [{"Name":"Width","Type":"number","Unit":"mm","Min":100,"Max":1000,"Step":10,"Default":400}],
  "Values": {"Width":400},
  "Materials": [{"Name":"Steel","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"}]
}
```

```js three-family
function generate(values, parts, THREE, RV) {
  const scene = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(values.Width, 20, 200), RV.material('Steel'));
  body.name = 'Body';
  body.position.set(0, 10, 0);
  const collider = RV.collider([values.Width, 20, 200]);
  collider.name = 'Collider';
  collider.position.copy(body.position);
  const port = RV.snap('X', 'P', 'Plate');
  port.position.set(values.Width / 2, 10, 0);
  scene.add(body, collider, port);
  return { scene };
}
```

Run `web_execute("editor.parametricDraft", {address, definition})`, inspect
`web_query("parametric.draftReport", {draftId})` and `web_eye({draftId})`, then
`web_execute("editor.parametricAccept", {draftId})`. Inspect returned material bindings:
Steel resolves from the document/palette, or uses the neutral fallback hash shown above.
For a correction, draft on the same address and use the latest draft ID for Accept.

### Texture coordinates in rule code: `RV.uv`

A geometry from `THREE.BoxGeometry` and friends has no UVs that suit a tiling material.
Three helpers take only the geometry, change it in place and return the same object:

- `RV.uv.box(geometry)` projects every face along its dominant axis; UVs are in **metres**.
- `RV.uv.planar(geometry)` projects onto the face's plane; UVs are in **metres**.
- `RV.uv.fit(geometry)` maps the geometry's extent in its dominant plane to **0..1**, for an
  image that should show once on the face.

Rule code is in millimetres, but box and planar already write metres: the tile size comes
from the material (its texture scale), not from the call. Orientation is one rule for `planar` and `fit`: the image is never
mirrored when seen against the face normal (taken from the triangle winding), u follows the rectangle side closest
to world +X (else +Z, else +Y), v is the other one; a `PlaneGeometry` in XY gets exactly its own UVs. Aspect ratio
never swaps u and v. A geometry with morph targets or
skinning, or a value that is no `BufferGeometry`, is left unchanged and reported as problem
`parametric-uv-refused`; the rule keeps running. The vertex count may grow at box edges.

```js
const plate = new THREE.Mesh(new THREE.BoxGeometry(600, 400, 3), RV.material('Hazard stripes')); // preset NAME, not id
RV.uv.box(plate.geometry);   // UVs in metres; the material carries the tile size
```

### Safety signs in rule code: `RV.sign`

`RV.sign(name, { sizeMm })` returns a square `THREE.Mesh` with the picture of the catalogue sign
`name`: edge `sizeMm` (default 100, 20 to 2000 mm), centred on its origin, **+Z is the visible
side** (single-sided). Position and rotate it like any mesh. `web_query("editor.signCatalog",
{query?, category?})` lists the names.

- **Declare it.** Every sign the code uses needs the binding `Sign-<name>` in `Materials`, exactly
  like a material (`{"Name":"Sign-danger-high-voltage","ContentHash":"…"}`). Names the code only
  computes at run time are not resolved: an undeclared sign reports `parametric-sign-undeclared`
  (the message names the binding to add) and gets the neutral default.
- **Resolution.** A material of that name already in the family or the document wins (so a saved
  family shows its signs without the catalogue); otherwise the sign comes from the catalogue with
  the same picture and values as a sign placed with `editor.placeSign`. A declared name that is not
  in the catalogue reports `parametric-sign-unknown` and stays neutral.
- **Size.** A finite `sizeMm` outside 20 to 2000 is clamped to the nearest bound; anything else
  (not a number) uses 100. Both report `parametric-sign-size`; the rule keeps running.
- **A plain mesh, not a `Sign` component.** It cannot be selected as a sign or changed in the
  Inspector. For a selectable, exchangeable sign use `editor.placeSign`.
- **Cost.** Every different sign kind costs one draw call per moving boundary; equal signs of the
  family share one material and one draw call. A rule-code sign and a placed sign of the same kind
  look the same but are saved as two images and drawn separately.
- **Images.** Rule code never brings its own picture: a material it builds (or changes) is
  replaced by the neutral default (`parametric-native-material`). Every image a declared material
  binds — document material, preset or sign — may be at most 2048 × 2048 px; a larger one reports
  `parametric-texture-too-large` and the binding stays neutral.

```js
const plate = new THREE.Mesh(new THREE.BoxGeometry(600, 400, 3), RV.material('Hazard stripes')); // preset NAME, not id
RV.uv.box(plate.geometry);                               // UVs in metres; the material carries the tile size
const warn = RV.sign('danger-high-voltage', { sizeMm: 120 }); // declared as "Sign-danger-high-voltage"; +Z is the visible side
warn.name = 'Warning';
warn.position.set(0, 0, 2);
```

### Document image materials and decals in rule code: `RV.material`, `RV.decal`

An image material of the document (made with `editor.materialDefine {name, imagePath | imageDataUrl,
tileMm?, alphaTest?}` or "Add image…" in the Materials window) is a material like any other:
`RV.material(name)` finds it through the usual order — family, document, own presets, built-in
presets — once its name is declared in `Materials`.

- **It must lie on a mesh.** An image material exists only on meshes of the document; one no mesh
  uses is gone after saving, and rule code then gets the neutral default. Keep a small sample part
  in the document that wears it, so the material stays.
- **Tiling.** On a mesh with `RV.uv.box|planar` (metres) the picture repeats every `tileMm`; without
  a tile size it spans UV 0..1 once.
- **Images.** The 2048 × 2048 px limit applies (`parametric-texture-too-large`, neutral).

`RV.decal(name, { widthMm, heightMm })` returns a flat rectangle `THREE.Mesh` (default 100 × 100 mm,
each edge at most 10000 mm; centred, **+Z is the visible side**) with the declared material `name`,
**unchanged**: the same material instance as every other mesh using that name (no second material,
no extra draw call). Its UVs are written so that the picture shows **exactly once** on the
rectangle, upright, whatever tile size the material has.

- **Declare it.** The name goes into `Materials` like any `RV.material` name; an undeclared name
  reports `parametric-material-undeclared` and gets the neutral default.
- **Size.** A missing edge is 100 mm. An edge that is not a number above 0 uses 100 mm, an edge
  above 10000 mm is clamped to 10000 mm; both report `parametric-decal-size` and the rule keeps running.
- **Fitted once.** The UVs are fitted to the material's tile size when the rule runs; a later change
  of the tile size does not update an existing decal.
- **Plain colour works.** A decal whose material has no picture is simply a coloured rectangle.
- **A plain mesh**, no component. Position and rotate it like any mesh; give it a small offset
  (e.g. 0.5 mm) in front of the face it sits on.
- **Known limit (as for signs).** A picture used on a mesh of the document and from rule code is
  saved as two images.

```js
const plate = new THREE.Mesh(new THREE.BoxGeometry(600, 400, 3), RV.material('customer-logo'));
RV.uv.box(plate.geometry);                               // the logo tiles every tileMm
const logo = RV.decal('customer-logo', { widthMm: 200, heightMm: 60 }); // the logo once, same material
logo.name = 'Logo';
logo.position.set(0, 0, 2);
```

## Existing families / Sandbox: blueprint contract v1

Blueprints require the commercial `parametric-blueprint` feature. Core can display saved baked
geometry without it; regeneration answers unavailable. `PartsRoot` is optional for a pure blueprint.
For the full draft → report → mosaic → correct → accept workflow, read
`web_help("geometry-loop")`. [The runnable recipes below](#tested-blueprint-recipes)
use this contract and the same loop.

The coordinate **frame is family-local, mm, Y up**, right-handed glTF axes.
Rotations are **intrinsic XYZ degrees**. The **pivot is the part origin**;
`pivotMm` subtracts a geometry-local offset before rotation, without moving the node.
Omit it for `[0,0,0]`. Place floor-supported objects with **floor y = 0**.
Primitives are centred on their origin; cylinders run along Y. Positions/rotations of
children are parent-local; root parts are family-local. Geometry converts mm to metres
exactly once. In mixed families, legacy instances retain their transformed parts-root
frame; blueprint parts still use the family frame. Do not apply the legacy Z-up conversion.

```js
function generate(values, parts) {
  // values: normalized Params; parts: imported base-part names and boundsMm, or [].
  return { blueprint: { version: 1, parts: [], ops: [], data: {} } };
}
```

`data` is optional. The outer plan may also contain legacy `instances`, `nodes`,
`components`, `children` and `messages`; omitted legacy lists default to empty.
The blueprint and every nested record accept only the keys listed here; no arbitrary
Three.js objects, code callbacks, boolean/CSG operations or undocumented fields.

| Part field | Accepted value / meaning |
|---|---|
| `name` | Required unique, stable, nonempty string |
| `positionMm` | Required finite `[x,y,z]` |
| `parent` | Optional declared blueprint part name; no cycles; at most 16 parent hops |
| `pivotMm`, `rotationDeg` | Optional finite `[x,y,z]`; default zero |
| `material` | Optional name declared in `Materials` |
| `role` | Optional `visual`, `collider` or `snap`; omit for ordinary visual geometry |
| `labels` | Optional array of `{face, kind, value, sizeMm}` |
| `lamp` | Optional `{signal: "slot label", onMaterial: "declared material name"}` |

`collider` requires geometry and emits an existing BoxCollider proxy, without a render mesh.
`snap` names follow `Snap-<AXIS><FLOW>-<TYPEID>`; any supplied geometry is discarded.
Labels and Lamp require visual geometry (role omitted or `visual`). Empty parts are allowed
as hierarchy/marker nodes. Keep names stable as values change: the node identity is
`<familyNodeId>:_Generated:<name>`. Geometry children are not reference targets.
Names cannot contain `/` or `#`, or equal `_Children`, `_Generated`, `__proto__`,
`constructor`, `prototype`. Names must not collide with legacy named nodes or array copies.

All operations execute **in order**. Targets must already exist (declared parts exist before
all ops; array copies exist after their array op). Shapes must precede their use.
Dimensions are finite, strictly positive unless stated otherwise; `segments` is an integer
from 3 to `maxSegments` (default 32 for cylinder/sphere/lathe; box accepts it but ignores it).

| Operation and exact fields | Meaning |
|---|---|
| `{op:'box', into, dimsMm:{x,y,z}, segments?}` | Centred box |
| `{op:'cylinder', into, dimsMm:{bottomDiameter,topDiameter,height}, segments?}` | Centred Y cylinder; topDiameter may be zero for a cone |
| `{op:'sphere', into, dimsMm:{diameter}, segments?}` | Centred sphere |
| `{op:'shape', id, outline, holes?}` | Named polygon; outline and each hole name a `data` array of flattened X/Z pairs, at least 3 points |
| `{op:'extrude', into, shape, depthMm, bevelMm?, chamferMm?}` | Extrude shape along +Y from y=0; bevel/chamfer nonnegative, choose at most one nonzero; bevel extends bounds |
| `{op:'lathe', into, profile, segments?, angleDeg?}` | Revolve `data[profile]` radius/Y pairs (at least 2 points, radii >=0) about Y; angle in (0,360], default 360 |
| `{op:'sweep', into, shape, path, closed?}` | Sweep along `data[path]` XYZ triples, at least 2 points (3 if closed); centripetal Catmull-Rom, 8 steps per span; closed defaults false |
| `{op:'rawMesh', into, positions, indices}` | `data` keys: XYZ positions and triangle-index triples; integer indices within the position array |
| `{op:'transform', target, positionMm?, rotationDeg?, scale?}` | Precompose a transform on the node; scale finite and nonzero on each axis; its children follow |
| `{op:'mirror', target, axis}` | Reflect existing target geometry on x/y/z, fixing triangle winding; does not copy the node or reflect children |
| `{op:'arrayLinear', target, count, stepMm}` | Retain original; add count subtree copies at steps 1..count |
| `{op:'arrayCircular', target, count, axis, angleDeg}` | Retain original; copies rotate about the parent-frame origin at angleDeg*(i+1)/count; finite angleDeg |
| `{op:'merge', into, from}` | Move source geometry into target-local space; source nodes remain empty |
| `{op:'creaseAngle', target, deg}` | Recompute normals on accumulated geometry, 0..180 degrees |

### Shape operations in development and beta builds

`parametric.shapeOps` extends the Sandbox contract for visible geometry. The names
follow ManifoldCAD. The generator returns data and needs no geometry library.
Without the gate, unchanged stored geometry remains visible. Regeneration that
uses these fields returns `blueprint-invalid` naming the gate, even on a cache hit.

| Operation | Additional operands and defaults |
|---|---|
| `shape` | `bulges?` names one number per outline vertex in data. `holeBulges?` lists one such key per hole. Omitted values are zero. `cornerRadiusMm?` defaults to 0 and must be nonnegative. |
| `{op:'offset', id, path, delta, bulges?, closed?, joinType?, endType?}` | A band around at least two X/Z pairs, usable as a shape. Half-width `delta` in mm must be positive and smaller than each arc radius. `closed` defaults to false. Joins are `round` (default), `square` or `miter` (square above 120°). Open ends are `butt` (default) or `round`. Omit endType on closed paths. |
| `extrude` | `height` in mm can replace depthMm. If both are supplied they must match. `scaleTop` is a factor or [x,z] pair in (0,4], default 1, about the sampled area centroid including holes. A non-unit scale excludes bevels and chamfers. |
| `{op:'revolve', into, profile, revolveDegrees?, circularSegments?}` | Same radius/Y data as lathe. Turn (0,360]°, default 360. Integer segments per full turn from 3 to maxSegments, default 32. Round the partial count up. A partial turn caps both cut faces with the profile and reports the resulting solid volume. |
| `sweep` | Omit `frame` on a legacy shape to preserve byte-identical Frenet output, including a repeated closing station. Explicit `frame: 'frenet'` requires `parametric.shapeOps` and removes a closing duplicate within 1e-6 mm on closed paths. Choose `up` for an XYZ polyline with local right along Y × tangent and negative profile Z upwards. Avoid vertical spans, reversals and tight bends that send a profile edge backwards. |

A bulge describes the **outgoing** edge in X/Z. Use tan(turn/4) in radians,
positive counterclockwise, so 1 is a semicircle. The final bulge of an open path
must be zero. Arcs use a 0.1 mm chord tolerance. Corner radii apply to straight
corners of the outline and holes, skipping both ends of each arc. Allow space
for both adjacent setbacks. Keep loops disjoint, with holes inside the outline.
A closed band has one hole. For these options the host removes one closing
duplicate within 0.000001 mm and its extra bulge. Legacy operations retain
their existing sampling. The height is the core height. A 1 mm chamfer on
an 18 mm extrusion extends Y from −1 to 19 mm.

The point limit applies before and after sampling, holes included. Each arc and
each sweep has a 512-step limit. Each contour shares one segment-pair budget
across the source, analytical boundaries and sampled chords. X overlap costs
one comparison even if the Z intervals are disjoint. Reuse a shape ID for copies.

Multiple geometry ops with the same `into` are combined into **one mesh** under that part.
Arrays name copies `<part>_<i>` with zero-based i, including descendant names and remapped
parents. `count` is **additional copies**, integer >=1, not the total including the original.
Circular angle 360 includes a final copy on the original; use the desired partial angle
when avoiding that overlap. Arrays containing Snap-* ports are refused because suffixes
would change the port type.

`merge.from` must be nonempty, unique and exclude `into`. **Merge is refused for either
source or destination** carrying any explicit role (even `visual`), Lamp, labels, protected
components/external children, or blueprint children. Keep functional nodes separate.
For a Lamp lens plus halo, put both geometry ops directly into the Lamp part instead of
merging functional parts. The resulting mesh is first under that node; Lamp switches the
first mesh. Its existing bake `keep` rule preserves the cap as its own node.

Labels use local bounding-box faces `+x|-x|+y|-y|+z|-z`, and kinds
`text|barcode|datamatrix`. `sizeMm` is the complete label area's height including quiet
zones; width follows the pixel aspect ratio. Labels are centred on the face, readable
from outside, offset **0.01 mm** outward (so report bounds include that offset).
There are no `widthMm` or `offsetMm` fields. Barcode is Code 128 B; barcode/DataMatrix
values must be printable ASCII. DataMatrix is small square ECC200, 10..26 modules,
ASCII encodation with digit pairs; oversized payloads refuse. Text uses built-in 5x7
glyphs and replaces every unsupported/nonprintable Unicode code point with `?`.
Textures are deterministic raw pixels, embedded through normal GLB images.
Labelled open surfaces can make the report's solid volume `null`.

`lamp.signal` names a **slot label**, not a signal connection or stored reference.
The generated component is `Lamp:{SignalLampOn:null,LampOn:false}`. Bind that empty
slot normally through Inspector/signals in each placement; stored connections use
addressed ComponentReferences. `onMaterial` selects the lens material; it is not a
Lamp property. Lamp derives emission from that material's colour.

### Declared Materials and determinism

The definition carries `Materials:[{Name,ContentHash}]`: unique nonempty names/content
hashes, at most 256 bindings. Declare every selected `material` and `lamp.onMaterial`.
Use actual resource content hashes. A missing name produces
`parametric-material-undeclared` and a default-material fallback; Draft binds that
executed fallback and returns its declaration in `acceptArgs`. Inspect it before Accept.
Before assembly, declared names resolve to materials already embedded in the document,
then to exact names in the existing Materials palette (custom presets before built-ins).
Their colour, roughness, metalness, emission and maps are used by parts and Lamp alike.
Draft returns the real ContentHash in `acceptArgs`; a supplied hash is verified/rebound
against the resolved content. A name absent from both sources uses the neutral default
and reports `parametric-material-undeclared`. Accept embeds ordinary GLB materials/images.
Embedded resources win even when a library entry changes or disappears. Corrections reuse
the preceding draft's embedded resources. To pick up library changes explicitly, run
`editor.parametricDraft {address, refreshMaterials:true}` and inspect its new bindings
before Accept. No library change silently regenerates an accepted family.
The recipes' semantic names have neutral fallback hashes; when those names are absent
from your document/palette they still work with a warning. Existing matching resources
take precedence, and Draft returns their actual bindings.

Rules are pure: **same values → same plan** for the same declared inputs. No `Math.random`,
`Date`, `fetch`, DOM, Storage, imports, host functions, network or live signals. Keep all
dimensions, names, contours and labels deterministic. InputHash includes Code/Values,
base-part and declared material hashes, executor/form-kernel versions; label families
also include glyph/Code128/DataMatrix encoder versions. Never bypass foreign-code consent.

### Designing the parameters and materials (what the user sees)

The inspector shows each parameter on one row: label and value with unit; dragging the label
changes the value. Design `Params` for that row, not for the generator.

- **Few, meaningful parameters.** Expose what a planner changes (length, width, height, pitch,
  side). Derive everything else in `generate` (leg count from length and a maximum spacing).
  Aim for 4 to 8 visible rows; put rarely changed ones behind `Advanced: true`.
- **`Label` is a short noun without the unit** (`Belt width`, not `Belt width (mm)`). The unit
  belongs in `Unit` (`mm`, `deg`). Only for a quantity `Unit` cannot express (mm/s, kg) append
  it to the label.
- **Always give `Min`, `Max` and `Step` for a number.** The bounds stop a drag at the catalogue
  limits and set its speed. Choose the catalogue range, not a safety margin, and a step the user would type
  (10 mm, not 1 mm, for a 500 to 8000 mm length). `Default` must lie on the step grid.
- **`Group` from the second topic on.** One group needs no heading; with more than about five
  rows group them (`Dimensions`, `Frame`, `Drive`). Group names are short and in the label language.
- **`Description` only when the label cannot say it** (which edge a height refers to). It is
  the row's tooltip.
- **`enum` for a closed choice, `bool` for an option, `int` for counts.** Never encode a choice
  as a number.
- **Parameters that change no geometry** (speed, signal names) are allowed when they feed a
  generated component; keep them in their own group so a geometry edit and a behaviour edit
  are told apart.
- **One language** for all labels and groups of a family: the user's.

Materials: pick names from the Materials palette (`web_query("editor.materialPresets", {})`)
instead of inventing colours, and declare each once in `Materials`. Prefer the `Textured`
category for large visible surfaces (frame profiles, belt, roller mantle) and a `Paint (RAL)`
entry for motors and housings; plain `Metal` presets suit small parts. Reuse one declared name
for every part of the same material; do not declare a material per part.

### BlueprintLimits defaults

Limits are checked before host allocations, including subtree copies, label pixels and
conservative intermediate memory, then checked after execution. Exceeding one refuses
with `blueprint-limit`, **never truncation**. The old accepted result stays available.
This table is asserted against `DEFAULT_BLUEPRINT_LIMITS` by the Core help test.

| BlueprintLimits key | Default |
|---|---:|
| maxParts | 256 |
| maxOps | 512 |
| maxDataNumbers | 200000 |
| maxContourPoints | 2048 |
| maxSegmentPairTests | 262144 |
| maxArrayCount | 256 |
| maxSegments | 512 |
| maxStringLength | 256 |
| maxVertices | 60000 |
| maxIntermediateVertices | 2000000 |
| maxMemoryBytes | 67108864 |
| maxExpandedVertices | 1000000 |
| maxLabelsPerPart | 8 |
| maxLabels | 256 |
| maxLabelValueLength | 256 |
| minLabelSizeMm | 1 |
| maxLabelSizeMm | 1000 |
| maxLabelTexturePixels | 262144 |
| maxTexturePixels | 4194304 |

`maxExpandedVertices` applies to `Runtime: Three` results only: vertices as drawn after the bake, shared geometry counted per mesh (`maxVertices` bounds the unique vertices there). `maxParts` includes array descendants; `maxDataNumbers` sums all numeric data;
`maxContourPoints` also bounds paths/profiles and the combined outline plus holes.
These budgets coexist with the legacy sandbox budgets below (16 MiB heap, 400 ticks,
200 ms emergency deadline, 2 Mi characters of serialized result).

Runtime is stored in the family definition and GLB, and is hidden in the Inspector.
Set it through commands, for example:

```json
{"command":"editor.setField","args":{"path":"Asset/Family","componentType":"ParametricComponent","fieldName":"Runtime","valueJson":"\"Three\""}}
```

For the draft/accept workflow, supply `definition.Runtime` in `editor.parametricDraft`
to select a runtime explicitly. Omitting it keeps an existing family's value (including
Sandbox when its field is absent); a new family defaults to Three as described above.
Unknown values are preserved, never executed, and reported in Problems.

**`Runtime: Three` requires a code grant for the document opening.** It runs
with full access to the browser tab. Grants identify the effective source text,
runtime and runner API version, independently of the file's origin or build mode.
Imports preserve component definitions and stored `_Generated` geometry.
An unapproved execution returns `consent-required` with a request id, the keys
requiring consent and the opening id. That call ends; answering a request never
resumes it. Retry only after permission has been granted in the viewer tab.
`web_batch` and `web_macro_replay` stop at the refused line even when
`stopOnError` is false. Their result (or `web_macro_status` for a job) includes
`stoppedAtStep` (0-based) and `completedSteps` (executed preceding lines,
excluding skipped lines). After consent, send only the remaining batch steps
starting at `stoppedAtStep`, or call `web_macro_replay` with
`fromStep: stoppedAtStep` (integer >= 0, default 0). No earlier line is run by
that retry. A full batch or a replay with the default offset starts at the
beginning and repeats earlier edits; the caller must supply the retry boundary.
One dialog collects the opening's unknown families: **Don't run**, **For this
session**, **Always for this model**, and an expandable **Show code** view.
Don't run keeps saved geometry; use **Settings → Security → Review native code…**
to ask again. Session permission expires when that document opening closes.
Always remembers code hashes in this browser; later unknown code loaded from
bytes asks again. Direct edits in an approved open model do not ask again.
**Settings → Security → Native code approvals** lists and revokes saved grants.
Revocation takes effect on the next opening; the current opening stays approved.
Hosted and CONNECT pages warn about access to project data and PLC signals.
Without an HMI host, unapproved code is refused and reported in Problems.

### Errors and agent actions

| Code | Meaning and action |
|---|---|
| `blueprint-invalid` | Wrong version/keys, names, references, nonfinite values, dimensions, topology or functional merge. Fix the reported field/op; do not retry unchanged. |
| `blueprint-limit` | Geometry/data/labels/estimated allocation budget exceeded, including DataMatrix capacity. Reduce detail/copies/payload; never split to evade limits. |
| `blueprint-unavailable` | Executor/feature absent. Use saved geometry or a supported workflow; no regeneration retry until available. |
| `blueprint-execution-failed` | Host geometry execution failed. Inspect the op/message, simplify and report persistent failures. |
| `parametric-material-undeclared` | A selected material name lacks a declaration. Inspect the executed fallback and declare the actual resource before Accept. |
| `parametric-sign-undeclared` | `RV.sign(name)` without the binding `Sign-<name>` in `Materials`. Add the binding named in the message; the sign is neutral until then. |
| `parametric-sign-unknown` | The declared `Sign-<name>` is neither in the document nor in the sign catalogue (or the catalogue is not in this edition). Check the name with `editor.signCatalog`. |
| `parametric-sign-size` | `RV.sign` got a `sizeMm` outside 20 to 2000 mm or no number; the sign is clamped or 100 mm. Pass a value in range. |
| `parametric-texture-too-large` | A declared material's image is larger than 2048 × 2048 px; the binding is neutral. Use a smaller image. |
| `parametric-decal-size` | `RV.decal` got a `widthMm`/`heightMm` that is no number above 0 (100 mm used) or above 10000 mm (clamped). Pass edges in range. |
| `parametric-generator-refused` | Consent, standstill or generation gate refused. Stop simulation or use the normal consent flow; never bypass it. |
| `consent-required` | The viewer opens one native code consent dialog for the model. Stop this call and keep saved geometry. After a human allows it, submit a fresh invocation; no MCP, batch or macro resumes automatically or grants permission. Without an HMI host, see Problems. |
| `timeout` | The command deadline expired before the edit was recorded. Retry with a fresh invocation. |
| `aborted` | The request was cancelled before the edit was recorded. Retry only in the intended document opening. |
| `parametric-generation-failed` | General generation failure. Inspect the underlying error; preserve the old result. |
| `syntax-error`, `no-generate`, `runtime-error`, `invalid-plan` | Fix JavaScript, provide global generate, or correct the returned JSON plan. |
| `limit-ticks`, `limit-deadline`, `limit-memory`, `limit-size`, `limit-depth` | Sandbox work/time/heap/result/depth budget; simplify rules/output. |
| `limit-instances`, `limit-nodes`, `limit-components`, `limit-messages`, `limit-string`, `limit-stretch`, `limit-vertices`, `limit-children` | Legacy plan budget; reduce that collection/detail. |
| `invalid-name`, `unknown-parent`, `parent-cycle`, `parent-depth`, `family-no-identity`, `component-invalid` | Repair stable names/hierarchy, family identity or schema component fields; see legacy contract below. |
| `host-error` | Generator infrastructure failure; inspect/report it before retrying. |
| `correction-rounds-exceeded` | Report warning from revision four: finish or discard, max 3 correction rounds; not a refusal. |

For `layout.setParams`, `{ status: 'deferred', reason: 'rebuild-pending' }` is a
**success**: the value is recorded with one undo step; the instance rebuilds later.

Unknown/replaced/stale draft IDs are command errors: obtain a new Draft and its current
report/mosaic; do not reuse an old Accept payload. Accept with `{draftId}` alone, or pass
the latest returned `acceptArgs` unchanged. The recorded macro line still holds the complete
definition. Draft is outside document/history; Accept is one undo step, saves definition
plus generated geometry, and removes draftId from its durable macro line.

`editor.parametricDraft {address, codePath:"<project-relative file>"}` reads rule code
from a UTF-8 file in the open project (max 256 KB). Do not combine `codePath` with
`definition.Code`. The response does not echo the code; accept with `{draftId}`.

## Tested blueprint recipes

These are the **existing families / Sandbox** workflow. Each definition explicitly
selects Sandbox so it also works when creating a new family.

Each recipe has a JSON block containing its complete `definition` **except Code**, analytic
default `boundsMm` and expected `partCount`, followed by the exact JavaScript to put into
`definition.Code` as a string. Copy it whole; no edits inside the rule are needed.
`Materials` hashes below identify the neutral fallback when their semantic names are
absent from the document/palette. Draft resolves names and returns the actual hashes;
use its returned Accept arguments. Content hashes cover canonical material values and
sampled map pixels/samplers, excluding generated UUIDs and palette lookup hints.
The Chromium test extracts these very blocks and exercises the command path.

For **each** recipe, with the editor open and simulation stopped:

1. Create an empty family with `editor.createEmpty`; use the `address` returned by `editor.createEmpty`.
2. `web_execute("editor.parametricDraft", {address, definition})` with that recipe's definition
   and Code. Keep the returned `draftId` and complete `acceptArgs`.
3. `web_query("parametric.draftReport", {draftId})`: compare bounds/counts below, check problems.
4. `web_eye({draftId})`: inspect the isolated mosaic. Correct using Draft on the same address,
   e.g. `definition:{Values:{...}}`, and inspect each new ID, max 3 correction rounds.
5. `web_execute("editor.parametricAccept", {draftId})` using the latest draft ID.
   Save with `web_editor_save`. Accept is one undo step; undo restores the previous definition.

Discard with `editor.parametricDraft` and `{address,discard:true}`. The loop details and
consent/ownership rules are in `web_help("geometry-loop")`.

### Europalette (EUR-1 envelope)

Default length 1200 × width 800 × height 144 mm. X is length, Z width. Three transverse
stringers, five deck boards (three wide, two narrow), three bottom boards and nine blocks:
**20 parts**. Arrays retain their source. Layer heights: bottom 22 + blocks 78 + stringers
22 + deck 22 = 144. Default deck gaps are 41.25 mm. Length/Width resize the scene proxy;
only defaults have the EUR-1 envelope. This is not certified manufacturing geometry.
Analytic bounds: min `[0,0,0]`, max `[Length,144,Width]` mm.

```json recipe-europalette
{
  "definition": {
    "ApiVersion": 1,
    "Runtime": "Sandbox",
    "Params": [
      {"Name":"Length","Type":"number","Unit":"mm","Min":600,"Max":2400,"Default":1200},
      {"Name":"Width","Type":"number","Unit":"mm","Min":650,"Max":1200,"Default":800}
    ],
    "Values": {"Length":1200,"Width":800},
    "Materials": [{"Name":"Wood","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"}]
  },
  "boundsMm": {"min":[0,0,0],"max":[1200,144,800]},
  "partCount": 20
}
```

```js recipe-europalette
function generate(values, parts) {
  var L = values.Length, W = values.Width, dz = (W - 145) / 2;
  return {blueprint:{version:1,parts:[
    {name:'Bottom',positionMm:[L/2,11,72.5],material:'Wood'},
    {name:'BlockFront',positionMm:[72.5,61,72.5],material:'Wood'},
    {name:'BlockMiddle',positionMm:[72.5,61,W/2],material:'Wood'},
    {name:'BlockBack',positionMm:[72.5,61,W-72.5],material:'Wood'},
    {name:'Stringer',positionMm:[72.5,111,W/2],material:'Wood'},
    {name:'DeckWide',positionMm:[L/2,133,72.5],material:'Wood'},
    {name:'DeckNarrow',positionMm:[L/2,133,72.5+dz/2],material:'Wood'}
  ],ops:[
    {op:'box',into:'Bottom',dimsMm:{x:L,y:22,z:145}},
    {op:'arrayLinear',target:'Bottom',count:2,stepMm:[0,0,dz]},
    {op:'box',into:'BlockFront',dimsMm:{x:145,y:78,z:145}},
    {op:'arrayLinear',target:'BlockFront',count:2,stepMm:[(L-145)/2,0,0]},
    {op:'box',into:'BlockMiddle',dimsMm:{x:145,y:78,z:145}},
    {op:'arrayLinear',target:'BlockMiddle',count:2,stepMm:[(L-145)/2,0,0]},
    {op:'box',into:'BlockBack',dimsMm:{x:145,y:78,z:145}},
    {op:'arrayLinear',target:'BlockBack',count:2,stepMm:[(L-145)/2,0,0]},
    {op:'box',into:'Stringer',dimsMm:{x:145,y:22,z:W}},
    {op:'arrayLinear',target:'Stringer',count:2,stepMm:[(L-145)/2,0,0]},
    {op:'box',into:'DeckWide',dimsMm:{x:L,y:22,z:145}},
    {op:'arrayLinear',target:'DeckWide',count:2,stepMm:[0,0,dz]},
    {op:'box',into:'DeckNarrow',dimsMm:{x:L,y:22,z:100}},
    {op:'arrayLinear',target:'DeckNarrow',count:1,stepMm:[0,0,dz]}
  ],data:{}}};
}
```

### Karton (open hollow carton)

Length/Width/Height/Wall in mm, defaults 400/300/250/4. Five separate panels form an
open hollow box; side panels stop at the bottom and front/back panels without overlap.
`Front` carries Code 128 B value `BOX-001` on +z, label height 12 mm, width 33 mm.
Body bounds are `[0,0,0]` to `[Length,Height,Width]`; **reported bounds** include the
0.01 mm decal offset, max `[Length,Height,Width+0.01]`. Five parts, one label.
The parameter ranges keep walls positive and the label inside the front face.

```json recipe-karton
{
  "definition": {
    "ApiVersion": 1,
    "Runtime": "Sandbox",
    "Params": [
      {"Name":"Length","Type":"number","Unit":"mm","Min":100,"Max":1200,"Default":400},
      {"Name":"Width","Type":"number","Unit":"mm","Min":100,"Max":1200,"Default":300},
      {"Name":"Height","Type":"number","Unit":"mm","Min":50,"Max":1200,"Default":250},
      {"Name":"Wall","Type":"number","Unit":"mm","Min":1,"Max":10,"Default":4}
    ],
    "Values": {"Length":400,"Width":300,"Height":250,"Wall":4},
    "Materials": [{"Name":"Cardboard","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"}]
  },
  "boundsMm": {"min":[0,0,0],"max":[400,250,300.01]},
  "partCount": 5
}
```

```js recipe-karton
function generate(values, parts) {
  var L = values.Length, W = values.Width, H = values.Height, t = values.Wall;
  return {blueprint:{version:1,parts:[
    {name:'Bottom',positionMm:[L/2,t/2,W/2],material:'Cardboard'},
    {name:'Front',positionMm:[L/2,(H+t)/2,W-t/2],material:'Cardboard',
      labels:[{face:'+z',kind:'barcode',value:'BOX-001',sizeMm:12}]},
    {name:'Back',positionMm:[L/2,(H+t)/2,t/2],material:'Cardboard'},
    {name:'Left',positionMm:[t/2,(H+t)/2,W/2],material:'Cardboard'},
    {name:'Right',positionMm:[L-t/2,(H+t)/2,W/2],material:'Cardboard'}
  ],ops:[
    {op:'box',into:'Bottom',dimsMm:{x:L,y:t,z:W}},
    {op:'box',into:'Front',dimsMm:{x:L,y:H-t,z:t}},
    {op:'box',into:'Back',dimsMm:{x:L,y:H-t,z:t}},
    {op:'box',into:'Left',dimsMm:{x:t,y:H-t,z:W-2*t}},
    {op:'box',into:'Right',dimsMm:{x:t,y:H-t,z:W-2*t}}
  ],data:{}}};
}
```

### Leuchttaster (illuminated pushbutton)

HousingHeight in mm, default 24 (12..60). Housing diameter 22, collar diameter 30 × 4,
cap diameter 24 × 6. **Cap is its own node with Lamp**, separate from Housing and Collar.
A closed lathe profile makes an annular halo (radii 13..15, height 2) in the same Cap
mesh as the lens cylinder. Two geometry ops into Cap produce one merged lit mesh;
no functional `merge` op is needed. Three parts. Empty `SignalLampOn` is ready for normal
Inspector binding; `Power` is only its blueprint slot label. Missing material names
start neutral with a warning; matching embedded/palette materials supply their appearance.
Analytic bounds: min `[-15,0,-15]`, max `[15,HousingHeight+10,15]` mm.

```json recipe-leuchttaster
{
  "definition": {
    "ApiVersion": 1,
    "Runtime": "Sandbox",
    "Params": [{"Name":"HousingHeight","Type":"number","Unit":"mm","Min":12,"Max":60,"Default":24}],
    "Values": {"HousingHeight":24},
    "Materials": [
      {"Name":"Housing","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"},
      {"Name":"Collar","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"},
      {"Name":"Lens","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"}
    ]
  },
  "boundsMm": {"min":[-15,0,-15],"max":[15,34,15]},
  "partCount": 3
}
```

```js recipe-leuchttaster
function generate(values, parts) {
  var h = values.HousingHeight;
  return {blueprint:{version:1,parts:[
    {name:'Housing',positionMm:[0,h/2,0],material:'Housing'},
    {name:'Collar',positionMm:[0,h+2,0],material:'Collar'},
    {name:'Cap',positionMm:[0,h+7,0],material:'Lens',lamp:{signal:'Power',onMaterial:'Lens'}}
  ],ops:[
    {op:'cylinder',into:'Housing',dimsMm:{bottomDiameter:22,topDiameter:22,height:h},segments:32},
    {op:'cylinder',into:'Collar',dimsMm:{bottomDiameter:30,topDiameter:30,height:4},segments:32},
    {op:'cylinder',into:'Cap',dimsMm:{bottomDiameter:24,topDiameter:24,height:6},segments:32},
    {op:'lathe',into:'Cap',profile:'halo',segments:32,angleDeg:360}
  ],data:{halo:[13,-3,15,-3,15,-1,13,-1,13,-3]}}};
}
```

### Guide rail and tapered pin (development)

The rail runs along an L-shaped centreline. A separate wooden pin tapers from
20 to 12 mm diameter. Both parts start at floor level. Change Height to 40 mm
to raise the rail without moving the pin.

```json recipe-guide
{
  "definition": {
    "ApiVersion": 1, "Runtime": "Sandbox",
    "Params": [{"Name":"Height","Type":"number","Unit":"mm","Min":20,"Max":80,"Default":30}],
    "Values": {"Height":30},
    "Materials": [{"Name":"Wood","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"}]
  },
  "boundsMm": {"min":[0,0,-3],"max":[83,30,50]},
  "partCount": 2
}
```

```js recipe-guide
function generate(values) {
  var q = Math.tan(Math.PI/8);
  return {blueprint:{version:1,parts:[
    {name:'Guide',positionMm:[0,0,0],material:'Wood'},
    {name:'Pin',positionMm:[30,0,25],material:'Wood'}
  ],data:{line:[0,0,80,0,80,50],circle:[10,0,0,10,-10,0,0,-10],quarters:[q,q,q,q]},ops:[
    {op:'offset',id:'band',path:'line',delta:3,joinType:'round',endType:'butt'},
    {op:'extrude',into:'Guide',shape:'band',height:values.Height},
    {op:'shape',id:'disc',outline:'circle',bulges:'quarters'},
    {op:'extrude',into:'Pin',shape:'disc',height:20,scaleTop:0.6}
  ]}};
}
```

### Rising track with a separate spacer (development)

The track has level ends and climbs along +Z. Its 10 × 4 mm section stays upright.
The spacer is a full revolution around local Y. Set Rise to 30 mm for a 34 mm total height.

```json recipe-track
{
  "definition": {
    "ApiVersion": 1, "Runtime": "Sandbox",
    "Params": [{"Name":"Rise","Type":"number","Unit":"mm","Min":10,"Max":40,"Default":20}],
    "Values": {"Rise":20},
    "Materials": [{"Name":"Wood","ContentHash":"fb1f40ffdee85300a78b7d7b44085bd3edcb90ccfd086670fe18feb984ba5005"}]
  },
  "boundsMm": {"min":[-5,0,0],"max":[25,24,100]},
  "partCount": 2
}
```

```js recipe-track
function generate(values) {
  var h = values.Rise;
  return {blueprint:{version:1,parts:[
    {name:'Track',positionMm:[0,0,0],material:'Wood'},
    {name:'Spacer',positionMm:[20,0,50],material:'Wood'}
  ],data:{section:[-5,0,5,0,5,-4,-5,-4],path:[0,0,0,0,0,20,0,h,80,0,h,100],
          sleeve:[2,0,5,0,5,h,2,h,2,0]},ops:[
    {op:'shape',id:'rail',outline:'section',cornerRadiusMm:1},
    {op:'sweep',into:'Track',shape:'rail',path:'path',frame:'up'},
    {op:'revolve',into:'Spacer',profile:'sleeve',circularSegments:32}
  ]}};
}
```

## Legacy catalogue family workflow (base parts + rules)

For blueprint drafts, reports, isolated mosaics (`web_eye {draftId}`), correction rounds and Accept, read `web_help("geometry-loop")`.

Single source of truth for turning a manufacturer's catalogue page into a **part family**: one
GLB that carries the base parts, a parameter schema and a small JavaScript rule part, so a
receiver can make new variants without SolidCraft, CONNECT or a viewer build. Served verbatim by
`web_help("parametric")`. Written for plan-650 Phase 6 (pilots Interroll RM 8110 straight and
RM 8120 curve); the reference rules are `examples/parametric/rm8110.js`, `rm8120.js` and
`aluprofile.js`. A rule appears here only when no tool can enforce it.

> Dotted names like `editor.createEmpty` / `layout.setParams` are registry commands: run them with
> `web_execute(command="<id>", args={…})` (or `web_batch`).

## The idea in four lines

- SolidCraft builds the **base design once**: every distinct part exactly once (profile, roller,
  guide, strip, …). After that SolidCraft is not needed any more.
- The legacy rule part `generate(values, parts)` maps the parameters onto four base-part operations:
  **duplicate**, **stretch** (plane-cut shift), **bend** (straight → arc) and **set** (position,
  rotation). It also emits the simulation parts: snap ports, `Drive`, `TransportSurface`.
- The rule part runs in a sandbox as a pure function with hard budgets; the result is baked.
- Values live per placement; equal values share one baked variant.

## Step 0 — The tools must be in the session

You need the realvirtual CONNECT tools (`web_*`) and, for Step 2, the SolidCraft MCP tools
(`batch`, `run_script`, `call_command`, `measure`, …). If either is missing, **stop and tell the user** — do not
improvise another transport. Without SolidCraft you can still do Steps 4–7 on an existing base
design.

## Step 1 — Read the catalogue page and write the numbers down

Render the page (dimension drawing **and** product photo) and extract the values before modelling.
Write them into the family's knowledge note (`web_query("editor.projectInfo", {})` → `knowledgeRelPath`) with
the page as `_source`. The pilots:

| Module | Parameters (schema) | Fixed values |
|--------|---------------------|--------------|
| RM 8110 straight (p. 14–15) | BF ∈ {420, 620, 840}, P ∈ {60, 90, 120, 150}, ML 500–4320, HSG 35–80 | roller Ø, profile section, guide section |
| RM 8120 curve (p. 16–17) | Angle ∈ {30, 45, 60, 90}°, BF ∈ {420, 620, 840}, HSG 35–80 | r_i 825 mm, P_i ≈ 72 mm, P_a ≈ 0.087 · BF + P_i |
| Aluminium profile | L 60–6000 | section 40 × 40 |

## Step 2 — The base design in SolidCraft

One design per family. Rules the rule part relies on (the example headers repeat them):

1. **Each part exactly once, named exactly** as the rule part expects (`Profile`, `Roller`,
   `Guide`, `Strip`, optional `Holder`; the curve uses `Roller420` / `Roller620` / `Roller840`).
   The bodies must be **direct children** of the sync root — no SolidCraft components around them
   here (each direct child of the parts root is one part).
2. **Axes: X = conveying direction, Y = across, Z = up, millimetres.** Feet / lowest point on
   z = 0 — the rule part keeps every height as authored and only moves parts in X/Y (guides follow
   HSG).
3. **Straight parts run along +X and start at x = 0.** Rollers run along +Y from y = 0 (a conical
   roller has its small end at y = 0). The rule part positions every part from its bounds, so the
   X/Y location in the design does not matter.
4. **Stretch contract:** a stretched part is cut by a plane in its middle. Every face that crosses
   that plane must contain the stretch axis (a prismatic profile does; a hole, a chamfer or a
   thread across the middle does not → `stretch-plane-invalid`). Keep end features in the end
   regions. Shortening stops before the nearest vertex beyond the plane, so the shortest length is
   half the base length plus the end region.
5. **Curve parts shorter than the shortest arc.** Profiles, guides and the strip of the curve are
   stretched to the arc length and then bent; the inner profile at 30° is ≈ 430 mm, so build them
   300 mm long. Straight parts of RM 8110 are 1000 mm (ML ≥ 500).
6. **The strip** is a thin plate (1–2 mm) on top of the rollers, 420 mm wide. It carries `Drive`
   and `TransportSurface` in the variant; do not name it `Transport-X/Y/Z` or `Sensor*` (those
   names trigger WEB naming conventions).
7. Colours per body (`appearance.assign`); pattern copies are not needed — the rule part duplicates.

Check with `measure` / `inspect_design` before going on. `web_help("solidcraft")` has the sync
rules (floor, axes, colours).

## Step 3 — Bring the base design into the asset editor

1. `web_editor_open(source="new")` → `solidcraft.connect` → `solidcraft.resync`.
2. The body count of the resync must equal SolidCraft's (`inspect_design`). Fewer → read
   `web_errors`.
3. `web_node_tree(depth=3, includeBounds=true)`: one node per base part directly below
   `SolidCraft_<design>`, min height 0.

## Step 4 — Define the family

1. `editor.createEmpty` a family node (e.g. `RM8110`) at the document root and `editor.reparent`
   the sync root `SolidCraft_<design>` under it. The family node is what layouts place; the sync
   root keeps its SolidCraft ids, so a later resync replaces the base parts.
2. `web_editor_parametric_define(path="RM8110", paramsJson=<PARAMS of the example>,
   code=<the whole example file>, partsRoot="SolidCraft_<design>")`. The example's `PARAMS` array
   is the schema; the file is the code (top-level constants are fine). This writes the component
   and builds the first variant under `_Generated` as one undo step.
3. A new family: copy the closest example and change only the rules. Keep to the contract below.

## Step 5 — Verify every catalogue corner

1. `web_editor_parametric_inspect(path)` — no error, `upToDate: true`, the parts list shows every
   base part with plausible `boundsMm`.
2. `web_editor_parametric_set(path, valuesJson)` through the corners (smallest/largest BF, ML, P;
   every curve angle). Each call is one undo step; an error leaves the old variant in place and
   names the cause.
3. Check the variant: `web_node_bounds` of `_Generated/Profile_L` (length = ML), roller count,
   snap positions (`Snap-XP-convroll` at x = ML, 0.1 mm), and look at it (`web_screenshot`).
   Select nothing before the screenshot.
4. Reset to the catalogue default before saving — the default variant is what loads without
   running any code.

## Step 6 — Save into the project library

`web_editor_save`. The GLB is the family: base parts, schema, rules and the baked default variant
in one file. Hand it on as that one file (share export bundles child families, plan-650 Phase 5b).

## Step 7 — Use it in a second project

1. Open another project, `layout.place` the family twice.
2. `layout.setParams` on one placement (e.g. `{"BF":620,"ML":3240,"P":120}`) — one undo step;
   equal values on two placements share one baked variant.
3. Connect modules with `web_query("layout.snapSuggest", {"targetId":"conveyor-1"})` / `layout.snapAttach` (RM 8110 → RM 8120 90° →
   RM 8110 makes a line with a 90° turn).
4. Run the simulation with a library MU (e.g. `CartonBox`) and watch it cross the modules
   (`web_query("transport.status", {})`). Parameters cannot change while the simulation runs — a change is
   applied at the next stop.

## The legacy rule part contract

```js
var PARAMS = [{ Name, Label?, Type: 'number'|'int'|'bool'|'enum', Unit?: 'mm'|'deg'|'', Min?, Max?, Step?, Enum?, Default }];
function generate(values, parts) {         // values normalized; parts = [{ name, boundsMm: { min, max } }]
  return {
    instances: [{ part, name?, parent?, positionMm: [x,y,z], rotationDeg?: [x,y,z],
                  stretch?: [{ axis, atMm, byMm }],                   // in part-local mm, applied in order
                  bend?: { axis, radiusMm, centerSide: '+'|'-', pivot?: 'start'|'center' } }],
    nodes?: [{ name, parent?, positionMm, rotationDeg? }],                // empty nodes: Snap-*, markers
    components?: [{ node, type, fields }],                              // on instance or node names
    children?: [{ family, values, positionMm, rotationDeg? }],          // nested families (declared in Uses)
    messages?: [{ level: 'info'|'warning', text }],
  };
}
```

- **Pure:** no `Date`, no `Math.random`, no host functions, no signals. Same values → same plan.
- **Budgets:** 400 interrupt ticks, 16 MB, 5000 instances, 2000 nodes, 500 components, 2 M
  generated vertices, 16 stretches per instance. Exceeding one is a visible error, the old variant
  stays.
- **Positions** are in the frame of the parts root (SolidCraft axes, mm); the family converts
  once (−90° about X, 0.001).
- **Hierarchy with `parent`:** an instance or node may name another **explicitly named**
  instance/node (`name` is required on the target; default names `<part>_<n>` are no target) as
  its `parent`. With `parent`, `positionMm`/`rotationDeg` are **local to the parent** (like
  Three.js/Unity: parent matrix times local), without `parent` they stay in the parts-root
  frame. Plan order does not matter. Errors: `unknown-parent`, `parent-cycle`, `parent-depth`
  (more than 16 hops); the old variant stays. A mesh instance can be a parent too.
  Axis chain example (a drive moves its node, children follow):
  ```js
  nodes: [{ name: 'AxisX', positionMm: [0, 0, 2000] },
          { name: 'AxisY', parent: 'AxisX', positionMm: [0, 0, 0] },
          { name: 'AxisZ', parent: 'AxisY', positionMm: [0, 0, 0] }],
  instances: [{ part: 'Gripper', name: 'Gripper', parent: 'AxisZ', positionMm: [0, 0, -300] }],
  components: [{ node: 'AxisX', type: 'Drive', fields: { Direction: 'LinearX', UseLimits: true } }]
  ```
- **Names and node ids:** every explicitly named instance/node gets the fixed NodeId
  `<familyNodeId>:_Generated:<name>` (stable across regenerations, so overrides on it survive).
  Names must not contain `/` or `#` and must not be `_Children` (`invalid-name`); the family node
  needs a NodeId (`family-no-identity` otherwise).
- **References to generated nodes:** a component field of type ComponentReference (e.g.
  `Grip.PartToGrip`) takes the **name** of an explicitly named node (`PartToGrip: 'GripSensor'`);
  the assembly stores it as `{ type:'ComponentReference', address:'#<fam>:_Generated:GripSensor', componentType }`.
  An unknown name or any other raw string is `component-invalid`.
- **Bend:** the bend plane is `axis` plus a fixed transverse axis (x → y, y → x, z → x); stretch
  runs before bend. `pivot: 'center'` puts the arc centre at the instance origin — needed for a
  `Radial` `TransportSurface`, which turns about its node origin.
- **Legacy components** are validated against the schema: unknown types or fields, signal slots and a
  nested `ParametricComponent` are refused. `TransportDirection` is in Unity coordinates (X
  negated): `{x:-1,y:0,z:0}` = local +X. A vertical rotation on these nodes is `RotationZ`.
- **Snaps** are `Snap-<AXIS><FLOW>-<TYPEID>` (`convroll` for roller conveyors). The outward
  direction is cardinal: the axis letter picks the axis (viewer frame: SolidCraft Y is viewer Z),
  the sign comes from the position relative to the family origin, and from the flow letter when
  that coordinate is 0. Put the input at the origin side (`XN` at x = 0).

## Reading the parameters from a PLC program

Never copy family values into PLC code: read them with `GET_PARAM(component, name)` (REAL, effective value incl.
`Default`, read on every scan). Move the geometry of a high-bay warehouse from `VAR CONSTANT` into `VAR`:

```
VAR ROWS : INT; COLS : INT; LOC_W : REAL; LOC_H : REAL; ZRACK : REAL; END_VAR
ROWS  := REAL_TO_INT(GET_PARAM('Warehouse', 'Rows'));
COLS  := REAL_TO_INT(GET_PARAM('Warehouse', 'Columns'));
LOC_W := GET_PARAM('Warehouse', 'LocWidth');
LOC_H := GET_PARAM('Warehouse', 'LocHeight');
ZRACK := GET_PARAM('Warehouse', 'AisleWidth') / 2.0 + GET_PARAM('Warehouse', 'LocDepth') / 2.0;
```

One change of the family is then enough. A failing call returns 0.0 and shows as `plc-param` in Problems.

## Known limits

- Curve angles 30/45/60°: the exit snap can only point along a cardinal axis, so snapping a
  straight module to it is approximate. 90° is exact.
- The SolidCraft design is not embedded in the family yet (`DesignResource` is open); keep the
  `.solidcraft` file next to the project to change the base parts later.
