# realvirtual Open Digital Twin Format (rv-ODT) — Specification v1.0

**Status:** Released
**Format version:** 1.0
**Canonical machine-readable schema:** [`rv-odt.json`](./rv-odt.json) (`$id: https://realvirtual.io/schema/odt/v1/rv-odt.json`)
**License:** This specification and the accompanying `rv-odt.json` are licensed under [Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/) — see [`../LICENSE`](../LICENSE). The reference implementation (realvirtual) is separately licensed under AGPL-3.0-only.

> **Normative precedence:** Where this document and `rv-odt.json` disagree on field
> names, types, defaults, units, or enum values, **the JSON schema is normative**.
> The prose tables in Section 7 are non-normative and provided for human readability.

---

## 1. Title and Status

This document specifies version 1.0 of the **realvirtual Open Digital Twin Format
(rv-ODT)**: a convention for embedding industrial digital-twin component data —
drives, sensors, transport surfaces, material sources and sinks, grippers, robot
kinematics, PLC signal wiring, and 3D-HMI markers — inside standard
[glTF 2.0 / GLB](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) files.

A single self-describing GLB file carries both the geometry and the complete
behavioral/HMI configuration of a machine or plant. No side-car files, no external
schema registry, no vendor runtime is required to read it.

URL stability commitment: the canonical schema URL
`https://realvirtual.io/schema/odt/v1/rv-odt.json` serves the latest compatible 1.x
schema and changes only through the documented additive release process. Every minor
release is also published under `/schema/odt/v1.N/` as a byte-immutable snapshot.
The canonical and snapshot URLs are committed to remain reachable until at least
2037, in line with the documentation-availability requirements of EU Machinery
Regulation 2023/1230.

## 2. Motivation

Industrial machine documentation and 3D visualization are typically locked into
vendor tools. rv-ODT makes the delivered digital twin an **open artifact**:

- **One file** — geometry plus component semantics in a single GLB.
- **Tool independence** — any glTF-capable tool can read the geometry; any JSON-capable
  tool can read the component data and validate it against `rv-odt.json`.
- **Longevity** — glTF 2.0 is an ISO/IEC 12113 standard; the component layer is plain
  JSON under the standardized `extras` mechanism.
- **Ecosystem** — authoring tools (Unity exporter, Blender add-on, CAD importers) and
  consumers (web viewers, CI validators, documentation generators) can interoperate
  against one published contract.

## 3. Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD",
"SHOULD NOT", "RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be
interpreted as described in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

- A **writer** is a tool that produces rv-ODT GLB files (e.g. the realvirtual Unity exporter).
- A **reader** is a tool that consumes rv-ODT GLB files (e.g. realvirtual).
- A **component** is a named block of key/value configuration attached to a glTF node.

## 4. Format Overview

rv-ODT data lives in the standard glTF `extras` object of each node, under the
reserved key `realvirtual`:

```json
{
  "nodes": [
    {
      "name": "ConveyorDrive",
      "extras": {
        "realvirtual": {
          "Drive": {
            "Direction": "LinearX",
            "TargetSpeed": 200
          },
          "TransportSurface": {
            "TransportDirection": { "x": 1, "y": 0, "z": 0 },
            "DriveReference": {
              "type": "ComponentReference",
              "path": "Cell/ConveyorDrive",
              "componentType": "Drive"
            }
          }
        }
      }
    }
  ]
}
```

Rules:

- A node MAY carry zero, one, or several components under `extras.realvirtual`.
- Each key of `extras.realvirtual` that matches a component name in the
  `components` index of `rv-odt.json` MUST validate against that component's `$def`.
- Readers MUST ignore unknown keys (forward compatibility). Writers SHOULD NOT emit
  keys that are not defined in this specification or in a documented extension.
- Fields omitted by the writer take the `default` declared in `rv-odt.json`.
- glTF interoperability is unaffected: `extras` is ignored by standard glTF loaders.

## 5. glTF Binding

- **Container:** glTF 2.0, typically binary (`.glb`). JSON `.gltf` is equally valid.
- **Attachment point:** `node.extras.realvirtual` (object). rv-ODT v1 does not define
  a glTF extension (`extensionsUsed`); it uses only the `extras` mechanism.
- **Node identity:** a node is identified by its `NodeId` (Section 5a). A
  **scene path** — the slash-joined chain of node names from the scene root to the
  node (e.g. `"Cell/Conveyor1/Drive"`) — is the input form and the stored form of
  files without `idVersion`; a file with `idVersion` 1 stores ADDRESSES
  (`#<NodeId>`, Section 5a). Writers MUST produce unique node names within a parent
  so paths are unambiguous.
- **Coordinate systems:** glTF is right-handed (+Y up, +Z forward); Unity is
  left-handed. Scalar positions/speeds are in Unity component conventions
  (millimeters, mm/s) regardless of the glTF unit (meters). Vector-valued fields
  marked with the `unityCoords` keyword are serialized in **Unity** coordinates and
  readers MUST negate the X component when applying them in glTF space (Section 8).
- **Format version:** writers SHOULD stamp `_formatVersion: "1.0"` at the root of
  `extras.realvirtual`. Readers MUST report an incompatibility when the major
  version is greater than the version they implement.
- **Reserved key `NodeId`:** a **string** (not a component object) directly under
  `extras.realvirtual`, carrying a stable identity for the node it sits on. See
  Section 5a.

### 5a. Stable node identity (`NodeId`) and addresses

Scene paths (above) identify a node by the chain of names leading to it. That is
enough inside one file, and not enough over time: renaming or moving a node
silently invalidates every reference written against its path. `NodeId` is the
stable identity, and since **`idVersion` 1** a writer stores references as
ADDRESSES built from it; paths remain the input form and the form every producer
without ids (Unity) writes.

```json
{ "extras": { "realvirtual": { "NodeId": "9b2f6c1e-3a4d-5e6f-8a7b-0c1d2e3f4a5b", "Drive": { "TargetSpeed": 100 } } } }
```

**Identity rules.**

- `NodeId` is a **string**, unique **within its own file**. It is deliberately NOT
  globally unique: a file that is referenced ten times contributes ten nodes
  carrying the same `NodeId`, and telling those ten apart is the job of the
  *occurrence address* (Section 5b), not of the id.
- A writer that owns a file SHOULD stamp a `NodeId` on every node it writes and
  MUST carry an existing `NodeId` through unchanged on re-save. Regenerating ids on
  save orphans every reference and override written against that file. A
  duplicated id in the input MUST be re-minted on every node but the first, and
  the re-mint MUST be deterministic (the same input yields the same ids).
- A consumer reading a file that carries **no** `NodeId` (every glTF written by a
  producer without ids) MUST NOT invent a random one: such a file may be read-only,
  so a generated id could never be written back and would differ on the next load.
  It MUST instead **seed** the id deterministically from the node's canonical
  AUTHORED path in that file (the names as written, Section 5 rules), so the same
  file yields the same ids independent of node order:

  ```
  NodeId = UUIDv5( 7ca1fd38-357d-572c-ae1e-dc902c5ea089, <canonical authored path> )
  ```

  The namespace is `UUIDv5(NAMESPACE_URL, "https://realvirtual.io/rv-odt/node-id")`.
  The **canonical authored path** is built from `nodes[].name` of the scene
  `scene ?? 0` (its root nodes are the first segments). Per segment: a backslash
  becomes two backslashes, `/` becomes backslash + `/`, `[` becomes backslash + `[`,
  and a LEADING `#` becomes backslash + `#`; the k-th (k ≥ 1, glTF child order) of
  several siblings with the same raw name gets `[k]` appended; an empty or missing
  name is `#<index in the parent's child list>`. Seeding runs in two passes: first
  every `NodeId` the file carries is reserved, then the nodes without one take their
  seed in ascending glTF node index — or, when it is taken, the seed of the path
  followed by U+0000 and `n`, for the smallest free n ≥ 1. The reference
  implementation is `src/core/engine/rv-node-id-seed.mjs`.

  Seeds are a consumer's runtime state; a writer that saves the file adopts them as
  its `NodeId`s, so the ids a file had when it was loaded are the ids it has after
  the save. (rv-ODT drafts before `idVersion` 1 derived ids from the file's
  SHA-256 and the glTF node index; that derivation is withdrawn — it changed with
  every byte of the file.)
- `NodeId` MUST NOT be written with a leading underscore. Consumers commonly
  strip `_`-prefixed keys on export as runtime bookkeeping; `NodeId` is authored
  data and must survive an export/import round-trip unchanged.

**Addresses.** An address names a node relative to the **document that holds the
reference**:

| Address | Target |
|---|---|
| `#<id>` | a node of the same file |
| `<p>#<id>` | a node inside the placement (reference node) whose `NodeId` is `p` |
| `<p>/<b>#<id>` | a node inside the nested reference `b` of that placement, and so on per level |

An address is split at its **last** `#`. `AssetOverrides` keys use the same form
relative to the referenced asset (Section 5b, 7d.9).

**`idVersion`.** A writer that stores addresses stamps
`scenes[0].extras.realvirtual.idVersion = 1`. In such a file:

- a `ComponentReference` is `{ "type", "address", "componentType", "componentIndex"? }`,
  or — when the writer could not resolve its target — `{ "type", "unresolvedPath",
  "reason", "componentType" }` with `reason` one of `missing`, `ambiguous`,
  `synthetic-target` (the path kept verbatim, never guessed);
- a declared path-string field and a NAME field (`$defs/StoredPathValue`) is
  `{ "address" }` or `{ "unresolvedPath", "reason" }`;
- `AssetOverrides` carries `byAddress` only.

A file **without** `idVersion` stores paths. A consumer MUST read all forms. It
MUST migrate a stored path ONCE, on load, through the file's own authored index —
the path as written, relative to the content root, root-stripped — and MUST NOT
resolve a stored path by a guessing stage (suffix, sanitised spelling, name in
scope); a path that names two nodes is `ambiguous` and stays unresolved. A
consumer that meets `idVersion` greater than it implements SHOULD warn and read
the references unchanged.

**Interoperability.** A producer that reads paths only (the realvirtual Unity
importer) cannot read a file with `idVersion` 1. Files flow from such a producer
to an address-writing consumer, not back.

### 5b. Composition: references, overrides and strength ordering

A node carrying an `AssetReference` (Section 7d.8) does not contain its subtree —
it names another asset that does. Resolving those references and grafting the
resulting subtrees into one tree is called **composition**. A consumer MUST
complete composition **before** it interprets the tree in any other way, so that
a referenced subtree is subject to exactly the same processing as the root file's
own nodes.

**Occurrence address.** Because `NodeId` is only file-unique, the full address of
a node in a composed tree is a pair: the chain of `NodeId`s of the reference nodes
traversed from the root, and then the node's own `NodeId`.

```
occurrence address = NodeId(ref₁) "/" NodeId(ref₂) "/" …      (empty for the root file)
full address       = <occurrence address> "#" <NodeId>

example:  a1b2c3/d4e5f6#7890ab
          └ reference node "Press_02" in the plant
                   └ reference node "Gripper" in the press
                            └ target node "Motor" in the gripper
```

Each reference node lives in exactly one file, where its own `NodeId` is unique —
so the chain is globally unique without any file needing to know where it is
installed. The occurrence address is computed during composition and is **never
written into a file**.

**Overrides.** A referencing file changes component VALUES in a referenced subtree
through `AssetOverrides` (Section 7d.9) on the reference node. The referenced file
is never modified. Keys are addresses relative to the referenced asset — `#<id>`
for its own nodes, `<b>#<id>` for content of its nested reference `b`, at any
depth — so they are unambiguous by construction. An override is stored on the
OUTERMOST reference node the writing file holds. Transforms are not overridable:
a part inside referenced content keeps the transform its asset gives it, and a
writer MUST refuse to save a move of such a part rather than drop it. (`byNodeId`
and `byPath` of earlier drafts are read, `trsByNodeId` is withdrawn — 7d.9.)

**Strength ordering.** When more than one layer sets the same field, the
following order applies, **weakest first**:

1. the value in the referenced file itself;
2. `AssetOverrides` of the inner referencing file;
3. `AssetOverrides` of the outer referencing file;
4. the running session's own edits.

In short: **the outer file always wins.**

**Orphaned overrides.** An override whose target node no longer exists in the
resolved asset MUST be reported to the user and MUST NOT be dropped silently. An
override (or a reference) aimed into a nested occurrence that is resolved later
waits for it; it is orphaned only once nothing is pending any more, or when that
occurrence fails to resolve.
An occurrence disabled by `AssetReference.enabled` is neither pending nor
missing: overrides aimed into it stay verbatim and create no orphan report.

**Trust is transitive and per subtree.** Where a consumer gates behaviour on a
file's signature, the gate MUST be evaluated **per referenced file**, and the
status of a subtree is the **weakest** status along its resolution path. A signed
root file MUST NOT cause the logic of an unsigned referenced file to run as
trusted — that would make a reference a privilege escalation. The same rule
applies to any sidecar data a consumer applies next to a file: it is governed by
the signature status of the file it belongs to, not of the root.

## 6. Data Types

Component fields use the following types. The machine-readable definition in
`rv-odt.json` is normative.

| rv-ODT type | JSON representation | Notes |
|---|---|---|
| number | JSON number | Unit per field via the `unit` keyword (UCUM code), where applicable. |
| boolean | JSON boolean | |
| string | JSON string | |
| enum | JSON string | See "Enum wire format" below. |
| Vector3 | `{ "x": n, "y": n, "z": n }` | `$ref: #/$defs/Vector3`. May carry `unityCoords`, `unityEuler` or `sizeExtents`. |
| Vector2 | `{ "x": n, "y": n }` | `$ref: #/$defs/Vector2`. A value pair without a coordinate convention (UV tiling, UV offset); a `minimum` / `maximum` on the property bounds both components. |
| Quaternion | `{ "x": n, "y": n, "z": n, "w": n }` | `$ref: #/$defs/Quaternion`. Reserved for future component fields. |
| ComponentReference | object | `$ref: #/$defs/ComponentReference`, see below. |
| ComponentReference[] | JSON array of ComponentReference | |

### ComponentReference

EXACTLY ONE of three stored forms (Section 5a):

```json
{ "type": "ComponentReference", "address": "#9b2f6c1e-3a4d-5e6f-8a7b-0c1d2e3f4a5b", "componentType": "PLCOutputBool", "componentIndex": 0 }
{ "type": "ComponentReference", "unresolvedPath": "Cell/PLC/Gone", "reason": "missing", "componentType": "PLCOutputBool" }
{ "type": "ComponentReference", "path": "Cell/PLC/StartSignal", "componentType": "PLCOutputBool" }
```

- `address` — the target's address relative to the document holding the
  reference (Section 5a). Written by files with `idVersion` 1.
- `unresolvedPath` + `reason` — a path the writer could not resolve, kept verbatim.
- `path` — scene path of the referenced node (Section 5). Written by producers
  without ids and by every file without `idVersion`; migrated on load.
- `componentType` — the component (or PLC signal type) expected at that node.
  PLC signal types follow the Unity/PLC convention: `PLCOutputBool|Int|Float` are
  written by the PLC and read by the twin; `PLCInputBool|Int|Float` are written by
  the twin and read by the PLC.
- `componentIndex` — disambiguates multiple components of the same type on one node
  (OPTIONAL, default 0).

### Enum wire format

Enum fields are serialized as **strings**. Writers MUST emit one of the values
listed in the field's `enum` array in `rv-odt.json` (the canonical wire values —
the C# enum member names). Conforming readers MUST accept any string listed in the
`enum` array. The order of values in the `enum` array is documentary only and
carries **no semantics**.

Some enum fields additionally declare an `enumMap` keyword (Section 8): a complete
map of accepted wire strings — including legacy integer indices serialized as
strings (e.g. `"0"`) — to the reader-internal value. Where present, readers SHOULD
accept all `enumMap` keys; writers MUST still emit only canonical `enum` values.

> Reminder (normative precedence): where a prose table below disagrees with
> `rv-odt.json` on names, types, defaults, units, or enum values, the JSON schema
> is normative.

## 7. Component Reference

rv-ODT v1 defines the complete `extras.realvirtual` surface in five groups,
mirroring the index groups in `rv-odt.json`:

| Group | Index key | Contents |
|---|---|---|
| 7a Components | `components` | 34 instantiable simulation/HMI components |
| 7b Logic Steps | `logicSteps` | 26 sequential-logic step types |
| 7c PLC Signals | `signals` | 8 PLC signal types |
| 7d Scene & Structure | `structure` | Groups, kinematic re-parenting, MU, colliders, layout, splats, AAS links |
| 7e Recording | `recording` | Drive recording and replay |

Each subsection gives the field table (non-normative; `rv-odt.json` is normative)
and, for components, a minimal example of the node `extras.realvirtual` payload.
The Default column shows the JSON default value; `-` means the field has no
default. The Description column mirrors the `description` texts maintained in
`rv-odt.json` (informative). Fields listed in a second "Raw field" table are
consumed by the reference implementation outside the schema mapper (custom
`rawFields` keyword, Section 8).

String properties may declare `minLength` and `maxLength` (Unicode codepoints) and
`pattern` (ECMA-262 search with Unicode semantics, without added anchors). Every
checked pattern supplies `patternHint`, an English explanation without a final period.
These constraints also apply to scalar fields inside schema-defined struct lists.
`MUData.Fields[].Name` uses the hint "Starts with a letter or underscore, then letters, digits or underscores".

Signal slots of the drive behaviors declare their component-side unit and the
field that scales them (`signalUnit` / `scaleField`, Section 8; plan-512). The
tables do not repeat these keywords; `rv-odt.json` carries them on
`Drive_FollowPosition` (`Position`, `CurrentPosition` → `Scale`), `Drive_Simple`
(`Speed`, `Accelaration`, `IsAtSpeed` → `ScaleSpeed`; `IsAtPosition` →
`CurrentPositionScale`), `Drive_Speed` (`SignalCurrentPosition`),
`Drive_DestinationMotor` (`Destination`, `IsAtPosition`) and
`Drive_ContinousDestination` (`SignalDestination`, `SignalIsAtPosition`) → each
`CurrentPositionScale`, `Drive_UniDriveMotor` (`SetPosition`, `ActualPosition` →
`PositionScale`; `SetSpeed`, `ActualSpeed` → `SpeedScale`; `SetAcceleration`,
`SetDeceleration` → `AccelerationScale`), `Drive_ProfidrivePos`
(`MdiTargetPosition`, `PositionActual` → `PositionScale`; `MdiVelocity` →
`VelocityScale`) and `Drive_FestoFHPP` (`TargetPosition`, `PositionActual` →
`PositionScale`).

Common serialization metadata emitted by some writers on any component —
`Name`, `Active` (where not explicitly listed), `_fullTypeName`, `_version`,
`_enabled` — is NOT part of the format; readers MUST ignore it (exception:
`_enabled: false` on a `Group` entry disables that group entry).

Some subsections carry usage annotations between their introduction and the
field table, in two clearly separated blocks:

- **Authoring rules:** — normative constraints a writer MUST respect for the
  component to be meaningful (e.g. a drive behavior needs a `Drive` on the same
  node). They add no fields and never contradict `rv-odt.json`.
- **Reference implementation notes (informative):** — how realvirtual, the
  reference implementation, applies the data (coordinate mapping, fallbacks,
  load-time behavior). Informative only; other readers MAY behave differently.

Both blocks are bullet lists; tools (e.g. the realvirtual MCP tool
`web_component_schema`) serve them verbatim to authoring agents.

### 7a. Components

#### 7a.0 Showcase

Web-only root metadata, stored in the default scene extras. An empty category produces no gallery card.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `Category` | enum(, robotics, packaging-material-flow, layout-planning, virtual-commissioning, process-industry, discrete-event-simulation, 3d-hmi-maintenance, cad-import-engineering, simulation-physics) | "" | Gallery category. |
| `Order` | integer | 100 | Sort order, 0 to 9999. |
| `Featured` | boolean | false | Feature the document. |
| `TryThis` | string[] | [] | Up to three trimmed texts, each 1 to 120 characters. |
| `HideDemoNotice` | boolean | false | Hide the public-demo notice while this document is open; no effect outside the demo build. |

#### 7a.0 ExternalAxis

Web-only linear rail link.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `Robot` | ComponentReference | null | Robot whose base this axis moves. |
| `Role` | enum(RobotBase) | "RobotBase" | Role of the axis; reserved for a later Workpiece. |

`Robot` accepts `refType: ["RobotIK", "AssetSocket"]`. A mount resolves to the one RobotIK in its materialised content, including nested placements. Loading content is pending; empty content is missing, multiple robots are ambiguous, and disabled placements remain disabled. The stored mount reference stays unchanged on replacement (plan-2410 P3).

#### 7a.1 Drive

Linear or rotational motion control along a local axis. The base motion component.

**Authoring rules:**
- `Direction` MUST be set: it names the motion axis in the node's local frame in Unity (left-handed) coordinates; `Virtual` moves no transform.
- Position values (`Offset`, `StartPosition`, `LowerLimit`, `UpperLimit`, `TargetPosition`) are millimeters for the `LinearX`/`LinearY`/`LinearZ` directions and degrees for the rotational directions.
- A node carries at most one `Drive`; drive behaviors (`Drive_Cylinder`, `Drive_Simple`, `Drive_Gear`, …) are added to the SAME node and control this drive.
- The drive moves its node together with the whole subtree; parts that must move with the axis belong below the drive node (or are collected there by a `Kinematic`).

**Reference implementation notes (informative):**
- realvirtual works in glTF (right-handed) space: `LinearX` moves along three.js −X, `LinearY` and `LinearZ` along +Y and +Z; `RotationX` turns about +X, `RotationY` and `RotationZ` about −Y and −Z (Unity convention, mirrored).
- The drive's rest pose is the authored node transform; positions are applied relative to it along the axis above.
- The inspector shows `LowerLimit`, `UpperLimit` and `JumpToLowerLimitOnUpperLimit` when `UseLimits` is true, matching Unity's ShowIf attribute. Absent values display their schema defaults without writing them; invalid authored values stay visible even with limits off.

| Field | Type | Default | Description |
|---|---|---|---|
| `Direction` | enum(LinearX, LinearY, LinearZ, RotationX, RotationY, RotationZ, Virtual) | - | Motion axis of the drive in Unity local coordinates; 'Virtual' drives no transform. |
| `ReverseDirection` | boolean | false | Set to true if the direction needs to be inverted. |
| `Offset` | number | 0 | Start offset of the drive from zero position in millimeters or degrees. |
| `StartPosition` | number | 0 | Start position of the drive in millimeters or degrees. |
| `TargetSpeed` | number | 100 | The target speed of the drive in millimeters per second (degrees per second for rotational drives). |
| `Acceleration` | number | 100 | The acceleration in millimeters per second squared. |
| `UseAcceleration` | boolean | false | If set to true the drive uses the acceleration. |
| `SmoothAcceleration` | boolean | false | If set to true the drive uses a jerk-limited S-curve instead of the trapezoidal ramp; requires UseAcceleration. |
| `Jerk` | number | 1000 | The jerk in millimeters per second cubed (degrees per second cubed for rotational drives); only used with SmoothAcceleration. |
| `SpeedOverride` | number | 1 | Speed override factor for this drive, multiplied with the global speed override. |
| `JumpToLowerLimitOnUpperLimit` | boolean | false | If set to true the drive wraps around at its limits instead of stopping: passing the upper limit continues at the lower limit and vice versa. |
| `UseLimits` | boolean | false | If set to true the drive motion is limited to the range between LowerLimit and UpperLimit. |
| `LowerLimit` | number | -180 | Lower drive limit in millimeters or degrees. |
| `UpperLimit` | number | 180 | Upper drive limit in millimeters or degrees. |
| `JogForward` | boolean | false | Jog the drive continuously forward at TargetSpeed. |
| `JogBackward` | boolean | false | Jog the drive continuously backward at TargetSpeed. |
| `TargetPosition` | number | 0 | The destination position of the drive in millimeters or degrees. |

```json
{ "Drive": { "Direction": "RotationZ", "TargetSpeed": 90, "UseLimits": true, "LowerLimit": -180, "UpperLimit": 180 } }
```

#### 7a.2 Drive_Simple

Drive behavior: jog control with speed and directional bits plus feedback signals.

**Authoring rules:**
- A `Drive` component MUST exist on the same node; `Drive_Simple` controls that drive.
- `Forward`, `Backward`, `Speed` and the feedback slots are signal references: a `ComponentReference` whose `path` names a PLC signal node and whose `componentType` is its signal type (e.g. `PLCOutputBool`).
- `Speed` and `Accelaration` values are multiplied by `ScaleSpeed` before they reach the drive.
- `Enable` is optional. While it is false the drive stops immediately and ignores `Forward` / `Backward`; when it turns true again the drive follows the current `Forward` / `Backward` levels. Without `Enable` the drive is always enabled.

**Reference implementation notes (informative):**
- Without a `Drive` on the same node the behavior stays inert (logged, no error).

| Field | Type | Default | Description |
|---|---|---|---|
| `Speed` | ComponentReference | - | PLC output for the speed of the drive in millimeters per second; can be scaled by ScaleSpeed. |
| `Accelaration` | ComponentReference | - | PLC output for the acceleration of the drive in millimeters per second squared; field name keeps the original C# spelling. |
| `Forward` | ComponentReference | - | Signal to move the drive forward. |
| `Backward` | ComponentReference | - | Signal to move the drive backward. |
| `IsAtPosition` | ComponentReference | - | Signal for the current position of the drive in millimeters. |
| `IsAtSpeed` | ComponentReference | - | Signal for the current speed of the drive in millimeters per second. |
| `IsDriving` | ComponentReference | - | Signal is true while the drive is driving. |
| `Enable` | ComponentReference | - | Optional motion enable. False stops the drive immediately and ignores Forward/Backward; true follows the current Forward/Backward levels again. Unset means always enabled. |
| `ScaleSpeed` | number | 1 | Scale factor for the input and output speed and acceleration. |
| `CurrentPositionScale` | number | 1 | Scale factor for the current position feedback. |
| `CurrentPositionOffset` | number | 0 | Offset applied to the position feedback in millimeters. |
| `ScaleFeedbackPosition` | boolean | true | If true, applies scale and offset to the position feedback. |

```json
{ "Drive_Simple": { "Forward": { "type": "ComponentReference", "path": "PLC/ConveyorStart", "componentType": "PLCOutputBool" } } }
```

#### 7a.3 Drive_Cylinder

Drive behavior: two-position cylinder with in/out command and end-position feedback.

**Authoring rules:**
- A `Drive` component MUST exist on the same node; the cylinder moves that drive between `MinPos` and `MaxPos`.
- `MinPos` and `MaxPos` are drive positions in millimeters along `Drive.Direction`; `TimeOut` and `TimeIn` are the stroke times in seconds.
- With `OneBitCylinder` only `Out` is evaluated: true moves to `MaxPos`, false moves to `MinPos`; `In` is ignored. `InvertOutputLogic` inverts the command.
- `Out`, `In` and the feedback slots (`IsOut`, `IsIn`, `IsMax`, `IsMin`, …) are signal references (`ComponentReference` to a PLC signal node).
- `Enable` is optional. While it is false the cylinder stops and holds its position; `Out` / `In` commands are latched and executed when `Enable` turns true again (one-bit: the current `Out` level). Without `Enable` the cylinder is always enabled.
- `Mode` selects the valve behaviour (plan-570). `Legacy` (default) is the behaviour described above. `DoubleActing` (5/3 valve, closed centre) moves only while exactly one of `Out` / `In` is true and holds where it stands when both are false or both are true. `SingleActingPositive`: `Out` true moves to `MaxPos`, false returns to `MinPos`. `SingleActingNegative`: `Out` true moves to `MinPos`, false returns to `MaxPos`. The three new modes evaluate the current signal levels (nothing is latched; `Enable` true re-evaluates them) and ignore `OneBitCylinder` and `InvertOutputLogic`.

**Reference implementation notes (informative):**
- At start the drive is placed at `MinPos` — or at `MaxPos` when `Drive.StartPosition` equals `MaxPos`; without a `Drive` on the same node the behavior stays inert.
- The feedback slots (`IsIn`, `IsOut`, `IsMin`, `IsMax`) are written from the actual position right at load, before any logic starts, and again after a simulation reset — not only when the position changes.

| Field | Type | Default | Description |
|---|---|---|---|
| `MinPos` | number | 0 | Minimum position of the cylinder in millimeters. |
| `MaxPos` | number | 100 | Maximum position of the cylinder in millimeters. |
| `TimeOut` | number | 1 | Time for moving out from minimum to maximum position in seconds. |
| `TimeIn` | number | 1 | Time for moving in from maximum to minimum position in seconds. |
| `OneBitCylinder` | boolean | false | If set to true only one bit controls the cylinder; when Out is false the cylinder moves in. |
| `InvertOutputLogic` | boolean | false | When true, inverts the Out/In signal logic (Out=false extends, Out=true retracts). |
| `Mode` | enum(Legacy, DoubleActing, SingleActingPositive, SingleActingNegative) | "Legacy" | Valve mode; see the authoring rules above. |
| `Out` | ComponentReference | - | Signal for moving the cylinder out. |
| `In` | ComponentReference | - | Signal for moving the cylinder in. |
| `IsOut` | ComponentReference | - | Signal is true when the cylinder is out or stopped by the Max sensor. |
| `IsIn` | ComponentReference | - | Signal is true when the cylinder is in or stopped by the Min sensor. |
| `IsMax` | ComponentReference | - | Signal is true when the cylinder is at the maximum position. |
| `IsMin` | ComponentReference | - | Signal is true when the cylinder is at the minimum position. |
| `IsMovingOut` | ComponentReference | - | Signal is true while the cylinder is moving out. |
| `IsMovingIn` | ComponentReference | - | Signal is true while the cylinder is moving in. |
| `Enable` | ComponentReference | - | Optional motion enable. False stops and holds the cylinder; Out/In commands are latched and executed when it turns true again. Unset means always enabled. |

```json
{ "Drive_Cylinder": { "MinPos": 0, "MaxPos": 250, "TimeOut": 0.8, "TimeIn": 0.8 } }
```

#### 7a.4 Drive_Speed

Drive behavior: speed-controlled motion via PLC target-speed signal with feedback.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalTargetSpeed` | ComponentReference | - | Target (maximum) speed of the drive in millimeters per second. |
| `SignalAcceleration` | ComponentReference | - | Acceleration of the drive in millimeters per second squared. |
| `SignalCurrentSpeed` | ComponentReference | - | Signal for the current drive speed in millimeters per second. |
| `SignalCurrentPosition` | ComponentReference | - | Signal for the current drive position in millimeters. |
| `SignalIsDriving` | ComponentReference | - | Signal is true while the drive is driving. |
| `TargetSpeed` | number | 100 | Default target speed in millimeters per second when no signal is wired. |
| `Acceleration` | number | 100 | Default acceleration in millimeters per second squared when no signal is wired. |
| `CurrentPositionScale` | number | 1 | Scale factor for the current position feedback. |
| `CurrentPositionOffset` | number | 0 | Offset applied to the position feedback in millimeters. |
| `ScaleFeedbackPosition` | boolean | true | If true, applies scale and offset to the position feedback. |

```json
{ "Drive_Speed": { "TargetSpeed": 500 } }
```

#### 7a.52 Drive_SEWMovilink

Drive behavior: SEW-EURODRIVE MOVILINK unit profile. The PLC writes control word 1 and a speed setpoint, the drive returns status word 1 and the actual speed. Note the inverted low-byte bits — bit 0 is the controller inhibit and bits 1/2 are active low, so the enable byte is `0x06`, not `0x07`.

| Field | Type | Default | Description |
|---|---|---|---|
| `ControlWord1` | ComponentReference | - | MOVILINK control word 1 (PO1). Bit 0 is the inverted controller inhibit, bits 1 and 2 are active low, bit 6 is the fault reset. |
| `SpeedSetpoint` | ComponentReference | - | MOVILINK speed setpoint (PO2), encoded as selected by Encoding. |
| `StatusWord1` | ComponentReference | - | MOVILINK status word 1 (PI1) written back to the PLC every tick. |
| `SpeedActual` | ComponentReference | - | MOVILINK actual speed (PI2) written back to the PLC every tick. |
| `MaxSpeed` | number | 100 | Drive speed in millimeters per second (or degrees per second) at 100 percent of the maximum speed. |
| `Encoding` | enum(PercentNmax, Rpm) | "PercentNmax" | Speed setpoint encoding: SPEED[%] with 0x4000 = 100 percent, or SPEED with 0.2 rpm per bit. |
| `MaxSpeedRpm` | number | 3000 | Maximum speed in rpm, used to convert the 0.2 rpm per bit encoding to a fraction. |
| `Acceleration` | number | 1000 | Drive acceleration in millimeters per second squared (or degrees per second squared). |
| `SimulateFault` | boolean | false | If true the drive reports a fault in status word bit 5 until the PLC acknowledges with control word bit 6. |
| `FaultCode` | number | 6 | Fault code reported in the status word high byte while a fault is active. |

```json
{ "Drive_SEWMovilink": { "MaxSpeed": 500, "Encoding": "Rpm", "MaxSpeedRpm": 3000 } }
```

#### 7a.59 Drive_ProfidriveSpeed

Drive behavior: PROFIdrive speed-controlled drive (SINAMICS) on standard telegram 1. The PLC writes control word STW1 and the normalized speed setpoint NSOLL_A; the drive runs the PROFIdrive state machine (switching-on inhibited → ready for switching on → ready to operate → operation, driven by STW1.0 ON/OFF1, STW1.1 OFF2, STW1.2 OFF3 and STW1.3 enable operation) and moves only in operation with STW1.4/5/6 set. A fault (`SimulateFault`) is sticky until a rising edge of STW1.7. Status word ZSW1 and the actual speed NIST_A go back.

| Field | Type | Default | Description |
|---|---|---|---|
| `ReferenceSpeed` | number | 100 | Drive speed in mm/s (or °/s) at the full-scale setpoint (100 %), the reference speed p2000. |
| `SetpointScale` | number | 16384 | Raw setpoint value that equals 100 %. PROFIdrive NSOLL_A = 16384 (0x4000); ABB Drives profile REF1 = 20000. |
| `Acceleration` | number | 1000 | Drive acceleration in mm/s² (or °/s²). |
| `SimulateFault` | boolean | false | Reports a fault (ZSW1.3) until the PLC acknowledges with a rising edge of STW1.7. |
| `SimulateWarning` | boolean | false | Reports a warning (ZSW1.7). |
| `ControlWord` | ComponentReference | - | STW1 (PLCOutputInt). |
| `SpeedSetpoint` | ComponentReference | - | NSOLL_A (PLCOutputInt); negative reverses, STW1.11 inverts. |
| `StatusWord` | ComponentReference | - | ZSW1 (PLCInputInt), written every tick. |
| `SpeedActual` | ComponentReference | - | NIST_A (PLCInputInt), same scale as the setpoint. |

```json
{ "Drive_ProfidriveSpeed": { "ReferenceSpeed": 1500, "SetpointScale": 16384 } }
```

#### 7a.60 Drive_ProfidrivePos

Drive behavior: PROFIdrive positioning drive (SINAMICS EPOS) on telegram 111. Same state machine as `Drive_ProfidriveSpeed`; in operation the EPOS cascade applies in this order: reject task (STW1.4 = 0), intermediate stop (STW1.5 = 0), set reference point (POS_STW2.1 rising), homing (STW1.11), jog 1 / jog 2 (STW1.8 / STW1.9 at `JogSpeed`), MDI mode (POS_STW1.15) with setup travel (POS_STW1.14) or positioning on a rising edge of STW1.6 (or continuously with POS_STW1.12), absolute (POS_STW1.8) or relative. Speeds are MDI_VELOCITY · `VelocityScale` · OVERRIDE / 0x4000.

| Field | Type | Default | Description |
|---|---|---|---|
| `PositionScale` | number | 1 | Drive mm (or degrees) per length unit (LU) for MDI_TARPOS and XIST_A. |
| `PositionOffset` | number | 0 | Offset in mm (or degrees) applied to the position command and feedback. |
| `VelocityScale` | number | 1 | Drive speed in mm/s per MDI_VELOCITY unit (1000 LU/min). |
| `ReferenceSpeed` | number | 100 | Drive speed in mm/s at NIST_B = 0x40000000 (100 %). |
| `JogSpeed` | number | 50 | Jog speed in mm/s for jog 1 / jog 2. |
| `Acceleration` | number | 1000 | Drive acceleration in mm/s² at 100 % override. |
| `SimulateFault` | boolean | false | Reports a fault (ZSW1.3) until a rising edge of STW1.7. |
| `SimulateWarning` | boolean | false | Reports a warning (ZSW1.7). |
| `ControlWord` | ComponentReference | - | STW1 (PZD1, PLCOutputInt). |
| `PosControlWord1` | ComponentReference | - | POS_STW1 (PZD2, PLCOutputInt). |
| `PosControlWord2` | ComponentReference | - | POS_STW2 (PZD3, PLCOutputInt). |
| `Override` | ComponentReference | - | OVERRIDE (PZD5, PLCOutputInt), 0x4000 = 100 %. |
| `MdiTargetPosition` | ComponentReference | - | MDI_TARPOS in LU (PZD6+7, PLCOutputInt). |
| `MdiVelocity` | ComponentReference | - | MDI_VELOCITY in 1000 LU/min (PZD8+9, PLCOutputInt). |
| `StatusWord` | ComponentReference | - | ZSW1 (PZD1, PLCInputInt) incl. standstill / accelerates / decelerates bits. |
| `PosStatusWord1` | ComponentReference | - | POS_ZSW1 (PZD2, PLCInputInt); mirrors ZSW1. |
| `PosStatusWord2` | ComponentReference | - | POS_ZSW2 (PZD3, PLCInputInt): traverses forwards / backwards, command active. |
| `PositionActual` | ComponentReference | - | XIST_A in LU (PZD6+7, PLCInputInt). |
| `SpeedActual` | ComponentReference | - | NIST_B (PZD8+9, PLCInputInt), 0x40000000 = 100 %. |

```json
{ "Drive_ProfidrivePos": { "PositionScale": 0.001, "VelocityScale": 16.667, "JogSpeed": 20 } }
```

#### 7a.61 Drive_FestoFHPP

Drive behavior: Festo Handling and Positioning Profile (CMMT / CMMO / CMMP). The PLC writes the 8-byte FHPP output image — CCON (byte 0: ENABLE, STOP active low, RESET, OPM), CPOS (byte 1: HALT active low, START, HOM, JOGP, JOGN), byte 2 (record number in Record Select, CDIR in Direct mode), byte 3 (velocity 0..100 % of `BaseVelocity`) and bytes 4–7 (target position in increments). SCON, SPOS, the byte 2 echo and the actual position go back. Homing sets the position to `PositionOffset`.

| Field | Type | Default | Description |
|---|---|---|---|
| `PositionScale` | number | 1 | Drive mm (or degrees) per position increment. |
| `PositionOffset` | number | 0 | Offset in mm (or degrees) applied to the position command and feedback. |
| `BaseVelocity` | number | 100 | Drive speed in mm/s at 100 % velocity (Direct mode). |
| `JogSpeed` | number | 50 | Jog speed in mm/s for JOGP / JOGN. |
| `Acceleration` | number | 1000 | Drive acceleration in mm/s². |
| `Records` | object[] | [] | Record Select table: `[{ "Position": 0, "Velocity": 100, "Relative": false }, …]`, indexed by byte 2. |
| `SimulateFault` | boolean | false | Reports SCON.FAULT until a rising edge of CCON.RESET. |
| `SimulateWarning` | boolean | false | Reports SCON.WARN. |
| `Ccon` | ComponentReference | - | FHPP control byte CCON (byte 0): ENABLE, STOP, RESET, OPM. (PLCOutputInt) |
| `Cpos` | ComponentReference | - | FHPP control byte CPOS (byte 1): HALT, START, HOM, JOGP, JOGN. (PLCOutputInt) |
| `RecordOrCdir` | ComponentReference | - | Byte 2 - record number (Record Select) or CDIR (Direct mode). (PLCOutputInt) |
| `VelocityPercent` | ComponentReference | - | Byte 3 - velocity 0..100 percent of BaseVelocity (Direct mode). (PLCOutputInt) |
| `TargetPosition` | ComponentReference | - | Bytes 4-7 - target position in increments (Direct mode, 32-bit signed). (PLCOutputInt) |
| `Scon` | ComponentReference | - | FHPP status byte SCON (byte 0) written back to the PLC every tick. (PLCInputInt) |
| `Spos` | ComponentReference | - | FHPP status byte SPOS (byte 1) written back to the PLC every tick. (PLCInputInt) |
| `RecordOrSdir` | ComponentReference | - | Byte 2 - active record number echo (Record Select) or SDIR (Direct mode). (PLCInputInt) |
| `PositionActual` | ComponentReference | - | Bytes 4-7 - actual position in increments (32-bit signed). (PLCInputInt) |

```json
{ "Drive_FestoFHPP": { "BaseVelocity": 250, "Records": [ { "Position": 0, "Velocity": 100, "Relative": false }, { "Position": 400, "Velocity": 200, "Relative": false } ] } }
```

#### 7a.62 Drive_UniDriveMotor

Drive behavior: UniDrive-style positioning controller. `Run` gates all motion (low = held stopped); `JogPlus` / `JogMinus` jog at `SetupSpeed` or, with `SpeedSelection`, at `SetSpeed · SpeedScale`; a rising edge of `StartPositioning` moves to `SetPosition · PositionScale + PositionOffset` at `SetSpeed · SpeedScale` with the ramp `SetAcceleration · AccelerationScale` (the drive brakes symmetrically, `SetDeceleration` is informational). Feedback: `IsReady`, `IsReferenced` (from the two settings), `IsAtPosition1` (at target and not jogging), integer `ActualPosition` and `ActualSpeed`.

| Field | Type | Default | Description |
|---|---|---|---|
| `PositionScale` | number | 1 | Scale between integer position units and drive mm (or degrees). |
| `PositionOffset` | number | 0 | Offset applied to the position command and feedback. |
| `SpeedScale` | number | 1 | Scale between integer speed units and mm/s. |
| `AccelerationScale` | number | 1 | Scale between integer ramp units and mm/s². |
| `SetupSpeed` | number | 50 | Jog speed in mm/s while `SpeedSelection` is false. |
| `Ready` | boolean | true | Drive reports ready; false simulates a not-ready drive. |
| `Referenced` | boolean | true | Drive reports the encoder as referenced. |
| `Run` | ComponentReference | - | General release of the drive - while false the drive is held stopped. (PLCOutputBool) |
| `JogPlus` | ComponentReference | - | Manual jog forward. (PLCOutputBool) |
| `JogMinus` | ComponentReference | - | Manual jog backward. (PLCOutputBool) |
| `StartCalibration` | ComponentReference | - | Start encoder calibration - interface completeness only, no effect in simulation. (PLCOutputBool) |
| `SpeedSelection` | ComponentReference | - | Jog speed selection: false uses SetupSpeed, true uses the commanded SetSpeed. (PLCOutputBool) |
| `StartPositioning` | ComponentReference | - | Start positioning to SetPosition - a rising edge triggers the move. (PLCOutputBool) |
| `ResetFault` | ComponentReference | - | Fault acknowledge - interface completeness only, no effect in simulation. (PLCOutputBool) |
| `SetPosition` | ComponentReference | - | Target position setpoint in integer units, scaled by PositionScale and PositionOffset. (PLCOutputInt) |
| `SetSpeed` | ComponentReference | - | Target speed setpoint in integer units, scaled by SpeedScale. (PLCOutputInt) |
| `SetAcceleration` | ComponentReference | - | Acceleration ramp setpoint in integer units, scaled by AccelerationScale. (PLCOutputInt) |
| `SetDeceleration` | ComponentReference | - | Deceleration ramp setpoint - read for transparency, the drive brakes with the symmetric acceleration ramp. (PLCOutputInt) |
| `IsReady` | ComponentReference | - | Feedback that the drive is ready, driven by the Ready setting. (PLCInputBool) |
| `IsReferenced` | ComponentReference | - | Feedback that the encoder is referenced, driven by the Referenced setting. (PLCInputBool) |
| `IsAtPosition1` | ComponentReference | - | Feedback that the commanded position has been reached (not while jogging). (PLCInputBool) |
| `ActualPosition` | ComponentReference | - | Actual drive position in integer units, scaled from the current position. (PLCInputInt) |
| `ActualSpeed` | ComponentReference | - | Actual drive speed in integer units, scaled from the current speed. (PLCInputInt) |

```json
{ "Drive_UniDriveMotor": { "PositionScale": 0.01, "SpeedScale": 0.1, "SetupSpeed": 20 } }
```

#### 7a.63 Drive_ProportionalValve

Drive behavior: hydraulic (or electric) proportional directional valve. The analog setpoint is scaled to a −1..1 command (`SetpointZero` → 0, `SetpointFull` → 1), passed through the dead band (`Deadband`, rescaled so flow starts smoothly above it), optional hysteresis, the spool response time (full stroke in `ResponseTime` seconds) and the flow characteristic `|spool| ^ FlowExponent`, and applied as a signed drive speed `Flow · MaxSpeed`. `FlowExponent` replaces the Unity `FlowCurve` (an AnimationCurve, which the GLB does not carry): 1 = linear, > 1 = progressive.

| Field | Type | Default | Description |
|---|---|---|---|
| `Setpoint` | number | 0 | Raw analog setpoint when no signal is wired. |
| `SetpointZero` | number | 0 | Raw value for zero flow (e.g. 0 for ±10 V, 12 for 4–20 mA). |
| `SetpointFull` | number | 10 | Raw value for 100 % forward flow (10 for ±10 V, 20 for 4–20 mA, 100 for percent). |
| `Deadband` | number | 0.05 | Dead band as a fraction (0..0.9) of the command. |
| `EnableHysteresis` | boolean | false | Ignore command changes smaller than `Hysteresis`. |
| `Hysteresis` | number | 0.02 | Hysteresis band as a fraction (0..0.5). |
| `FlowExponent` | number | 1 | Flow characteristic exponent (1 linear, > 1 progressive, < 1 degressive). |
| `ResponseTime` | number | 0.1 | Spool travel time in seconds from neutral to full deflection; 0 = instant. |
| `MaxSpeed` | number | 100 | Drive speed in mm/s (or °/s) at 100 % flow. |
| `Acceleration` | number | 1000 | Drive acceleration in mm/s². |
| `SignalSetpoint` | ComponentReference | - | Analog setpoint from the PLC (PLCOutputFloat). |
| `SignalSpoolPosition` | ComponentReference | - | Spool position −1..1 (PLCInputFloat). |
| `SignalCurrentSpeed` | ComponentReference | - | Current drive speed (PLCInputFloat). |
| `SignalCurrentPosition` | ComponentReference | - | Current drive position (PLCInputFloat). |

```json
{ "Drive_ProportionalValve": { "SetpointZero": 12, "SetpointFull": 20, "Deadband": 0.1, "MaxSpeed": 300 } }
```

#### 7a.64 Drive_ContinousDestination

Drive behavior: intelligent positioning drive without a start bit — every change of the destination value starts a move to it; speed and acceleration are forwarded every tick. The spelling "Continous" is the Unity class name.

| Field | Type | Default | Description |
|---|---|---|---|
| `Destination` | number | 0 | Destination in mm when no signal is wired. |
| `Acceleration` | number | 100 | Acceleration in mm/s² when no signal is wired. |
| `TargetSpeed` | number | 100 | Maximum speed in mm/s when no signal is wired. |
| `CurrentPositionScale` | number | 1 | Scale applied to the destination command and the position feedback. |
| `CurrentPositionOffset` | number | 0 | Offset applied to the destination command and the position feedback. |
| `ScaleFeedbackPosition` | boolean | true | Apply scale and offset to the position feedback. |
| `SignalDestination` | ComponentReference | - | Destination position of the drive in millimeters; a value change starts the move. (PLCOutputFloat) |
| `SignalAcceleration` | ComponentReference | - | Acceleration of the drive in millimeters per second squared. (PLCOutputFloat) |
| `SignalTargetSpeed` | ComponentReference | - | Target (maximum) speed of the drive in millimeters per second. (PLCOutputFloat) |
| `SignalIsAtPosition` | ComponentReference | - | Signal for the current position of the drive in millimeters. (PLCInputFloat) |
| `SignalIsAtSpeed` | ComponentReference | - | Signal for the current drive speed in millimeters per second. (PLCInputFloat) |
| `SignalIsAtDestination` | ComponentReference | - | Signal is true when the drive is at the destination. (PLCInputBool) |
| `SignalIsDriving` | ComponentReference | - | Signal is true while the drive is currently driving. (PLCInputBool) |

```json
{ "Drive_ContinousDestination": { "TargetSpeed": 400, "Acceleration": 800 } }
```

#### 7a.65 DrivePulseEncoder

Drive add-on (NOT a `Drive_*` behavior — it sits on the drive node next to the one active behavior): an incremental pulse encoder that toggles a bool signal every time the drive position passes another `PulseIntervall`, starting at `Offset`. A `PulseIntervall` of 0 disables the encoder.

| Field | Type | Default | Description |
|---|---|---|---|
| `PulseIntervall` | number | 0 | Distance in mm (or degrees) between two pulses; 0 disables. Unset value: `0`. |
| `Offset` | number | 0 | Position of the first pulse. |
| `PulseEncoderSignal` | ComponentReference | - | Toggled signal (PLCInputBool). |

```json
{ "DrivePulseEncoder": { "PulseIntervall": 10, "Offset": 5 } }
```

#### 7a.5 Drive_Gear

Drive behavior: slaves this node's Drive to a master Drive with gear ratio and offset.

**Authoring rules:**
- A `Drive` component MUST exist on the same node (the slave); `MasterDrive` references ANOTHER node's `Drive` (`componentType` `Drive`).
- The slave position is master position × `GearFactor` + `Offset`; `Offset` is in the slave drive's unit (millimeters or degrees).

**Reference implementation notes (informative):**
- The slave's own speed and limits are not used while the gear is active; an unresolvable `MasterDrive` leaves the behavior inert.

| Field | Type | Default | Description |
|---|---|---|---|
| `MasterDrive` | ComponentReference | - | Master drive which defines the position of this drive. |
| `GearFactor` | number | 1 | Gear factor between master and slave position. |
| `Offset` | number | 0 | Offset of the gear in millimeters. |

```json
{ "Drive_Gear": { "MasterDrive": { "type": "ComponentReference", "path": "Cell/MainAxis", "componentType": "Drive" }, "GearFactor": 2 } }
```

#### 7a.6 Drive_FollowPosition

Drive behavior: directly follows a PLC position signal (no ramping).

| Field | Type | Default | Description |
|---|---|---|---|
| `HomePosition` | number | 0 | Home end position in drive units (millimeters for linear drives, degrees for rotary drives). |
| `WorkPosition` | number | 0 | Work end position in drive units (millimeters for linear drives, degrees for rotary drives). |
| `PositionTolerance` | number | 0.5 | Strictly positive end-position tolerance in drive units (millimeters or degrees); window borders are inclusive. |
| `InHome` | ComponentReference | null | Optional home-position feedback. True when the actual drive position is within PositionTolerance of HomePosition. Empty means unused. |
| `InWork` | ComponentReference | null | Optional work-position feedback. True when the actual drive position is within PositionTolerance of WorkPosition. Empty means unused. |
| `Enable` | ComponentReference | null | Optional motion enable. False holds the actual position even with live or forced setpoints; empty means always enabled. |
| `Position` | ComponentReference | - | Signal (PLC output) for the commanded position of the drive. |
| `CurrentPosition` | ComponentReference | - | PLC input for the current position of the drive (without offset and scaling). |
| `Offset` | number | 0 | Offset in millimeters added to the position signal. |
| `Scale` | number | 1 | Scale factor applied to the position value. |
| `CurrentPositionScale` | number | 1 | Scale factor for the current position feedback. |
| `ScaleFeedbackPosition` | boolean | true | If true, applies scale and offset to the position feedback. |

```json
{ "Drive_FollowPosition": { "Scale": 1000 } }
```

#### 7a.7 Drive_DestinationMotor

Drive behavior: point-to-point positioning motor with destination command and feedback.

| Field | Type | Default | Description |
|---|---|---|---|
| `StartDrive` | ComponentReference | - | Start-to-drive signal; a value change starts motion towards Destination. |
| `Destination` | ComponentReference | - | Destination position of the drive in millimeters. |
| `TargetSpeed` | ComponentReference | - | Target (maximum) speed of the drive in millimeters per second. |
| `Acceleration` | ComponentReference | - | Acceleration of the drive in millimeters per second squared. |
| `IsAtPosition` | ComponentReference | - | Signal for the current position of the drive in millimeters. |
| `IsAtSpeed` | ComponentReference | - | Signal for the current drive speed in millimeters per second. |
| `IsAtDestination` | ComponentReference | - | Signal is true when the drive is at the destination. |
| `IsDriving` | ComponentReference | - | Signal is true while the drive is currently driving. |
| `CurrentPositionScale` | number | 1 | Scale factor for the current position feedback. |
| `CurrentPositionOffset` | number | 0 | Offset applied to the position command and feedback in millimeters. |
| `ScaleFeedbackPosition` | boolean | true | If true, applies scale and offset to the position feedback. |

```json
{ "Drive_DestinationMotor": { "CurrentPositionScale": 1 } }
```

#### 7a.8 Drive_PositionSwitch

Drive behavior: boolean output true while the drive position is inside configured areas.

| Field | Type | Default | Description |
|---|---|---|---|
| `OutputSignal` | ComponentReference | - | Output signal to the PLC; true when the drive position is inside any configured area (inverted when InvertAreas is true). |
| `InvertAreas` | boolean | false | If true, areas define false zones instead of true zones (inverts the output). |
| `PositionOffset` | number | 0 | Global offset in millimeters or degrees applied to the drive position before area checking. |

```json
{ "Drive_PositionSwitch": { "InvertAreas": false } }
```

#### 7a.9 Drive_ErraticPosition

Drive behavior: moves the drive to random (or alternating min/max) positions.

| Field | Type | Default | Description |
|---|---|---|---|
| `MinPos` | number | 0 | Minimum position of the range where the drive is allowed to move to, in millimeters. |
| `MaxPos` | number | 100 | Maximum position of the range where the drive is allowed to move to, in millimeters. |
| `Speed` | number | 100 | Speed of the drive in millimeters per second. |
| `IterateBetweenMaxAndMin` | boolean | false | If true the drive only iterates between MinPos and MaxPos; if false it moves to random positions. |
| `SignalEnable` | ComponentReference | - | While this signal is true the drive moves to erratic positions; when unwired it is always enabled. |

```json
{ "Drive_ErraticPosition": { "MinPos": 0, "MaxPos": 500, "Speed": 250 } }
```

#### 7a.10 Sensor

Presence sensor: AABB overlap (collision mode) or raycast mode.

**Authoring rules:**
- In collision mode (`UseRaycast` false) the detection volume is the node's geometry; a node without geometry needs a `BoxCollider` entry.
- In raycast mode `RayCastDirection` is given in Unity local coordinates and `RayCastLength` in millimeters.
- `AdditionalRayCastLayers` names Unity layers. A node's layer is the index stored as extras.realvirtual.layer; the index-to-name table is the realvirtual standard (Unity built-in 0-5, rvMUSensor = 13 up to rvCollissionCheck = 23) plus the file's own table scenes[0].extras.realvirtual.layerNames (array of up to 32 names, index = layer, empty string = unused) for project-specific layers. A part without a layer is never filtered out.
- `SensorOccupied` / `SensorNotOccupied` are signal references (`ComponentReference` to a `PLCInputBool` node) that the sensor writes.

**Reference implementation notes (informative):**
- realvirtual takes the mesh bounds of the node and its subtree as the collision volume and falls back to `BoxCollider` only when the node draws nothing.
- Only MUs (spawned by a `Source`) are detected; `LimitSensorToTag` narrows that to one tag or name.
- Raycast mode follows one Unity `Physics.Raycast`: the nearest collider on a layer in the mask wins and blocks everything behind it, MU or not (an MU's colliders as oriented boxes, a MeshCollider as the box of its mesh). A collider that contains the ray origin is not hit. A non-MU collider occupies the sensor (no MU enter) unless its node carries a `Sensor` or `LimitSensorToTag` is set; an MU that `LimitSensorToTag` rejects blocks without occupying. When the beam moves to another collider of the same MU, the MU enters again.
- `SensorOccupied` / `SensorNotOccupied` are written on every change and once at the first detection after load or reset.

| Field | Type | Default | Description |
|---|---|---|---|
| `UseRaycast` | boolean | false | If true the sensor uses raycast mode instead of collider (AABB overlap) mode. |
| `PreciseTiming` | boolean | false | Web-only, additive: tests the linear transport interval between ticks. `lastEntryTime` / `lastExitTime` on the running sensor observe sub-tick simulation seconds; signals retain their ordinary cycle semantics. A complete pass-through holds a pulse for one tick. Physics-owned, gripped and other non-transported MUs keep tick detection. No unit. |
| `RayCastDirection` | Vector3 | - | Raycast direction vector in Unity local coordinates (readers negate X in glTF space). |
| `RayCastLength` | number | 1000 | Raycast length in millimeters. |
| `AdditionalRayCastLayers` | string[] | [] | Layer names the raycast hits (Unity layers); the sensor's own layer is added. Empty, or no known name, hits every layer. Only the nearest hit counts. Collision mode ignores it. |
| `SensorOccupied` | ComponentReference | - | Boolean PLC input for the sensor signal; true when the sensor is occupied. |
| `SensorNotOccupied` | ComponentReference | - | Boolean PLC input for the sensor; true when the sensor is NOT occupied. |
| `AutoRay` | boolean | false | Derives the ray beam from the node bounding box (naming-convention sensors). |
| `PhysicsMode` | boolean | false | If true and the sensor overlaps a physics zone, the sensor is physics-managed: collision mode uses a physics sensor collider (enter/leave events), raycast mode a physics raycast. Physics-managed sensors detect only physics-owned MUs; sensors that must detect kinematic MUs keep the default false. |
| `LimitSensorToTag` | string | "" | Detects only MUs with this tag or name. Empty detects all MUs. Unset value: `""`. |
| `ShowGizmo` | boolean | true | Displays the sensor detection volume in the web viewer. Detection stays active when hidden. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `Mode` | string | Legacy 'Raycast'/'Collision'; readers SHOULD convert to `UseRaycast` when `UseRaycast` is absent |

```json
{ "Sensor": { "UseRaycast": true, "RayCastDirection": { "x": 0, "y": -1, "z": 0 }, "RayCastLength": 500 } }
```

#### 7a.77 MUSwitcher

Switches the visible variant of an MU when the MU enters the `Sensor` on the same node.

**Authoring rules:**
- The node carries a `Sensor`; the switch happens once per MU entry (also for an MU that enters right after another one without a free state in between). Leaving the sensor does nothing.
- Inside the entering MU (its root included), every node with a `Group` named `SwitchToGroup` becomes visible and every node with any other `Group` becomes hidden; nodes without a `Group` are left alone. A node with several `Group` entries follows the last one.
- Variant nodes that are hidden at first are authored with activeSelf false; readers load such a node hidden.

**Reference implementation notes (informative):**
- realvirtual keeps the group names of a spawned MU clone after its extras are stripped, so a switch works on every spawned MU; an instanced MU has no node subtree and is not switched.
- A `MUSwitcher` without a `Sensor` on its node is reported as a muswitcher-no-sensor problem.

| Field | Type | Default | Description |
|---|---|---|---|
| `SwitchToGroup` | string | "" | Name of the group to show in an MU entering the sensor; all other groups of that MU are hidden. |

```json
{ "Sensor": { "UseRaycast": false }, "MUSwitcher": { "SwitchToGroup": "Tube" } }
```

#### 7a.77a MUData

JSON data an MU carries: barcode, serial number, variant, test result. Put it on the MU template (or on a pre-placed MU); every logical MU created from it gets its own copy of the start document.

**Authoring rules:**
- `Data` is JSON object text (default "{}"). It is read first, then legacy `Fields` overrides its top-level keys; duplicate keys report a problem. Invalid JSON reports mu-data-path and starts with an empty Data object. A limit violation reports mu-data-limit and rejects the invalid start document. Authored text is never rewritten on load. Limits are 4096 canonical UTF-8 bytes per MU, depth 8, lists 256 and text 256; above 12 MiB across MUs, a warning is reported and writes remain enabled.
- `LabelPaths` is an ordered list of at most 6 JSON paths (default []), using order.items[0].id or ["key"] syntax. Invalid paths report mu-data-path; prototype keys are forbidden. These paths render alongside legacy ShowOnLabel fields; objects use {N keys}, arrays [N], missing values an em dash, and values longer than 24 Unicode characters are shortened with an ellipsis.
- `Fields` is an ordered list (at most 32). Each entry has a unique Name (letters, digits, underscore; not starting with a digit), a Type (Text, Int, Float, Bool), an optional Default and ShowOnLabel. Null or absent Default means unset. Explicit defaults (including 0, empty text and false) keep their meaning. Text is at most 256 characters, Int must be a whole number (no rounding), Float must be finite.
- New entries start unset. The Default editor offers Unset or Value. Changing Type preserves unset; for set values it resets Default to the new type's primitive default, except Int to Float keeps the value.
- Simulation reset restores the start values; a changed template applies to the next spawn or reset.

**Reference implementation notes (informative):**
- Data belongs to the logical MU: it survives the switch from an instanced to a clone representation and ends when the MU is consumed (sink, removal, vanish).
- Version 1 covers the continuous simulation. In a DES run `MUData`, `MUDataWriter` and `BarcodeReader` are inactive and the Problems panel says so (mu-data-des-unsupported). There is no data sync between multiuser peers; a follower runs no writer or reader.
- The store and script reads return undefined for a declared unset field; MCP returns JSON null. Reading an unknown bare field name through script/MCP still throws; missing nested paths read undefined (MCP null). Script, plugin and MCP writes accept JSON values validated against document limits and legacy field types; general value-shape errors report mu-data-value. Station writers resolve their kind from legacy Fields or the existing value.
- A label beside the MU shows set fields with ShowOnLabel and the configured LabelPaths; MUs with neither set label fields nor LabelPaths have no label. The labels are a persisted viewer overlay ("MU data labels", category mu-data-labels) that defaults off; the toolbar button and the Display panel switch it through the one view.overlay command. Selected and hovered MUs still show their labels while off; instance hover uses the logical MU ID from the shared pick pipeline. The obsolete viewer preference rv-show-mu-data-labels is ignored. The inspector shows unset as an em dash; instanced MUs show data on the label only.

| Field | Type | Default | Description |
|---|---|---|---|
| `Data` | string | "{}" | JSON start object; Fields overrides top-level keys, reporting duplicates. Invalid text stays authored and starts with an empty Data object. |
| `LabelPaths` | string[] | [] | Ordered label paths (at most 6), validated using the MU data path grammar. |
| `Fields` | object[] | [] | Ordered field definitions (at most 32): `Name` (unique), `Type` (`Text`, `Int`, `Float`, `Bool`), `Default` (start value typed by `Type`), `ShowOnLabel` (show on the 3D label, default true). |

```json
{ "MUData": { "Fields": [ { "Name": "Barcode", "Type": "Text", "Default": "", "ShowOnLabel": true }, { "Name": "Variant", "Type": "Int", "Default": 0, "ShowOnLabel": true } ] } }
```

#### 7a.77d LoadStack

Authored load display on an MU template or preplaced MU. Loads on component demand and
requires the mu-data feature; if unavailable, draws nothing and reports load-stack-needs-mu-data.
Each spawned MU uses a cloned node so its load can follow it. CartonMesh stores a node
address with an empty componentType; its merge reference claim preserves the MU ancestor's keep role.
The shared struct-list editor adds, removes and reorders up to 32 Colors entries.
Its Color subfield and DefaultColor declare `format: "hex-color"`: both use the shared
color picker with a readable and editable #RRGGBB value. Opening the editor writes nothing;
a committed picker choice or valid hex edit writes through the inspector row callback.
Both colour strings require exactly six hexadecimal digits after #; rejected text explains
"Enter an sRGB color as #RRGGBB" (`patternHint`).
The drawing runtime is delivered by the subsequent implementation steps.

| Field | Type | Default | Description |
|---|---|---|---|
| `CountPath` | string | "qty" | MU data path for the carton count; must be a valid MU data path. |
| `ItemsPath` | string | "items" | MU data path for the ordered item list; empty disables list lookup. Nonempty values must be valid MU data paths. |
| `KeyPath` | string | "sku" | MU data path for the article key; must be a valid MU data path. |
| `CartonSize` | Vector3 | {"x":400,"y":300,"z":250} | Local carton extents stored as (length, width, height) in mm: x = length along local X, y = width along local Z, z = height along local Y (up). `sizeExtents: "length-width-height"` maps to glTF local (x, z, y) without a handedness flip. Range: 10-2000. |
| `Rows` | integer | 2 | Rows per layer. Range: 1-20. |
| `Columns` | integer | 4 | Columns per layer. Range: 1-20. |
| `Gap` | number | 5 | Horizontal gap between cartons in mm. Range: 0-200. |
| `LayerGap` | number | 0 | Vertical gap between layers in mm. Range: 0-200. |
| `Offset` | Vector3 | {"x":0,"y":144,"z":0} | Local position of the bottom-face centre of the first layer, in Unity coordinates and mm. Each coordinate is bounded to +/-5000; converted once at the runtime boundary. Range: -5000 to 5000. |
| `MaxCount` | integer | 24 | Maximum number of cartons; the last layer may be partial. Range: 1-500. |
| `Capacity` | integer | - | Derived drawable carton capacity, equal to MaxCount. No authored default; the layer count is ceil(Capacity / (Rows * Columns)). |
| `CartonMesh` | ComponentReference | null | Nullable node reference within the MU template, with componentType empty. Empty uses a box. Supplies carton geometry and material; the MU ancestor keeps the mesh through baking. |
| `Colors` | object[] | [{"Key":"A","Color":"#4fc3f7"},{"Key":"B","Color":"#e94078"},{"Key":"C","Color":"#66bb6a"}] | Ordered article-key to sRGB color mapping, at most 32 entries. |
| `DefaultColor` | string | "#b5895a" | sRGB color as #RRGGBB. |

#### 7a.77b MUDataWriter

Writes one `MUData` path of an MU at a station.

**Authoring rules:**
- `Sensor` is optional: empty means the `Sensor` component on the same node; a reference selects another sensor. A reference that is set but does not resolve binds nothing (never the sensor on this node) and reports the problem mu-data-no-sensor. `Field` is a path such as order.items[0].id. Missing keys and containers are created; lists allow append without gaps. A previously undeclared single-segment key is also created. Legacy `MUData.Fields` remain strictly typed. Invalid paths report mu-data-path on reapply.
- The shared resolveWriteKind(target) chooses the type in order: legacy `MUData.Fields`, then the existing value (numbers mean Float), otherwise unknown. For a Float kind inferred from an existing number only, Signal uses `ValueInt` when it is bound and `ValueFloat` is not; both bound uses `ValueFloat`. A legacy Float field still requires `ValueFloat`. Signal otherwise uses the matching `ValueInt` / `ValueFloat` / `ValueBool` / `ValueText`; Json uses `ValueText` as JSON. With an unknown type, exactly one bound value slot determines the type (`ValueText` uses `TextAs`); zero or multiple bindings report mu-data-writer-ambiguous and write nothing.
- `Constant` parses by the known type, or by `TextAs` when unknown. `Counter` writes an integer, or decimal text for a Text target; Bool and Json targets report mu-data-type-mismatch and keep the counter. `Pattern` writes text with every {counter} replaced. `SimTime` writes simulation seconds as a number, using the engine's fixed simulation clock. Counter and Pattern advance and `Written` pulses only after an accepted store write; value, depth and 4096-byte rejections change neither the document nor the counter.
- Invalid JSON reports mu-data-invalid-json and writes nothing. JSON from `ValueText` must be **shorter** than the effective signal MaxLength (default/hard cap 4096 UTF-16 units); equality or excess reports mu-data-subtree-too-long and writes nothing. Ordinary Signal text retains the 256-unit clamp with mu-data-text-truncated. Constant JSON is subject to document limits, without a signal-length check.
- With `TriggerOnEnter` (default on) the MU that enters the sensor is written - the entering MU, not another one that still stands inside. A rising edge of the `Trigger` signal writes the MU that occupies the sensor at that moment.
- `Written` pulses for one tick after each write. A reset restores the counter to `CounterStart`.

| Field | Type | Default | Description |
|---|---|---|---|
| `Sensor` | ComponentReference | null | Station sensor; empty = the Sensor on this node. |
| `Field` | string | "" | Target path; missing paths are created. |
| `Source` | enum(Constant, Signal, Counter, Pattern, SimTime) | "Constant" | Value source. |
| `TextAs` | enum(Text, Json) | "Text" | Interpretation of Constant / ValueText when the target type is unknown. |
| `Constant` | string | "" | Value for `Constant`. |
| `Pattern` | string | "SN-{counter}" | Text pattern; `{counter}` is required. |
| `CounterStart` | integer | 1 | First counter value (at least 0). |
| `TriggerOnEnter` | boolean | true | Write when an MU enters the sensor. |
| `Trigger` | ComponentReference | null | PLC output; a rising edge writes the MU in the sensor. |
| `ValueText` | ComponentReference | null | Text signal slot (PLCOutputText). |
| `ValueInt` | ComponentReference | null | PLC output; value for an `Int` field with `Source` `Signal`. |
| `ValueFloat` | ComponentReference | null | PLC output; value for a `Float` field with `Source` `Signal`. |
| `ValueBool` | ComponentReference | null | PLC output; value for a `Bool` field with `Source` `Signal`. |
| `Written` | ComponentReference | null | PLC input; one-tick pulse. |

#### 7a.77c BarcodeReader

Reads one `MUData` path of an MU at a station and reports it to the PLC, with a read time and a no-read rate.

**Authoring rules:**
- `Sensor` is optional: empty means the `Sensor` component on the same node; a reference selects another sensor. A reference that is set but does not resolve binds nothing (never the sensor on this node) and reports the problem mu-data-no-sensor.
- `ReaderKind` only labels the identification kind; it changes no other fields or read behaviour.
- A trigger (rising edge of `Trigger`, or an entering MU with `TriggerOnEnter`, default off) starts a read: `Busy` is 1, `ReadOK` and `NoRead` are 0 for `ReadTime` seconds of simulation time. A trigger while busy is ignored.
- After `ReadTime`, if the MU is still in the sensor, the path exists with a non-null value and the random no-read draw (`NoReadRate` percent, decided at the trigger, reproducible with the simulation seed) did not hit, the value determines the slots: a number publishes DataFloat, an integer also DataInt, a boolean DataBool, and text DataText. Objects and lists publish canonical JSON text with sorted keys and no whitespace. `ReadOK` is 1 on success; otherwise `NoRead` is 1. `ReadCount` counts finished reads.
- A missing or null path produces NoRead without a configuration problem. Numeric and boolean feedback retain their previous values; DataText is cleared on NoRead, reset and reapply. Invalid paths report mu-data-path on reapply. JSON is checked before publication: its length must be **shorter** than the effective DataText signal MaxLength (default/hard cap 4096); equality or excess produces NoRead and mu-data-subtree-too-long, with no truncated JSON publication. Ordinary text retains the existing signal clamp.

| Field | Type | Default | Description |
|---|---|---|---|
| `Sensor` | ComponentReference | null | Station sensor. |
| `Field` | string | "" | Path to read. |
| `ReaderKind` | enum(Barcode, DataMatrix, RFID) | "Barcode" | Kind of identification the reader stands for: Barcode, DataMatrix or RFID. Label only; the read mechanism is the same. |
| `ReadTime` | number | 0.2 | Duration of a read in seconds. |
| `NoReadRate` | number | 0 | Share of reads that fail in percent, 0..100. |
| `TriggerOnEnter` | boolean | false | Start a read when an MU enters. |
| `Trigger` | ComponentReference | null | PLC output; starts a read. |
| `Busy` | ComponentReference | null | PLC input; 1 while a read runs. |
| `ReadOK` | ComponentReference | null | PLC input; 1 after a successful read. |
| `NoRead` | ComponentReference | null | PLC input; 1 after a failed read. |
| `DataText` | ComponentReference | null | Text signal slot (PLCInputText). |
| `DataInt` | ComponentReference | null | PLC input; integer value (also published on DataFloat). |
| `DataFloat` | ComponentReference | null | PLC input; numeric value, including integers. |
| `DataBool` | ComponentReference | null | PLC input; boolean value. |
| `ReadCount` | ComponentReference | null | PLC input; number of finished reads. |

#### 7a.78 MUPusher

Pushes the MU standing in a station out in front of the MU a grip carries in — position-based, without contact detection or physics.

**Authoring rules:**
- `Drive` is the axis of the push, `Pusher` the grip that carries the pushing MU, `Sensor` reports the standing MU (empty = the `Sensor` on the same node). Several pushers may share one drive and grip (one per station); only the one whose MU lies in the path of the carried MU acts.
- A move of `Drive` to `ReleasePosition` arms the push when the grip holds an MU and the sensor reports a free MU whose box overlaps the carried MU's box across the push direction. An empty sensor means nothing is pushed.
- The couple position is computed at that moment: world travel of the grip per drive mm (the drive plus every `Drive_Gear` slave of it on the grip's parent chain) and the gap between the front of the carried MU and the back of the standing MU along the push. Passing it attaches the standing MU at the exact contact pose to the grip; reaching `ReleasePosition` (or a new target of the drive) releases it at its world pose, where the transport surface below takes it over.

**Reference implementation notes (informative):**
- realvirtual logs the computed couple position once per pusher and shows it in the live state as CouplePosition; a release beside `ReleaseSurface` is warned about once.

| Field | Type | Default | Description |
|---|---|---|---|
| `Drive` | ComponentReference | - | Axis whose position decides coupling and release. |
| `Pusher` | ComponentReference | - | Grip that carries the pushing MU. |
| `Sensor` | ComponentReference | - | Sensor reporting the MU to be pushed (empty = Sensor on the same node). |
| `ReleasePosition` | number | 0 | Drive position at which the pushed MU is released; a move to it arms the push. |
| `ReleaseSurface` | ComponentReference | - | Optional surface that should take the released MU over. |

```json
{ "Sensor": { "UseRaycast": false }, "MUPusher": { "Drive": { "type": "ComponentReference", "address": "#<axis>", "componentType": "realvirtual.Drive" }, "Pusher": { "type": "ComponentReference", "address": "#<gripper>", "componentType": "realvirtual.Grip" }, "ReleasePosition": 358 } }
```

#### 7a.11 TransportSurface

Conveyor surface that moves MUs along a direction at the referenced Drive's speed.

**Authoring rules:**
- The surface's extent is the geometry of its node (including the subtree); MUs are carried on top of it.
- `TransportDirection` is a vector in Unity local coordinates of the surface node (X negated relative to glTF).
- The belt speed comes from a `Drive`: either the one named by `DriveReference` (`componentType` `Drive`) or, when that is empty, the nearest `Drive` on the surface node or one of its ancestors.
- Set `DriveReference` whenever the surface sits below a positioning axis (lift, turntable): otherwise the axis drive is taken as the belt drive.

**Reference implementation notes (informative):**
- realvirtual uses the mesh AABB of the surface subtree as the transport footprint, tracks it with the node's current rotation, and resolves the drive as `DriveReference` first, then a `findInParent` walk up the hierarchy.
- The drive that feeds a surface is marked as a belt drive and no longer moves its own node — a lift axis wrongly picked up by the parent walk stops lifting.

| Field | Type | Default | Description |
|---|---|---|---|
| `TransportDirection` | Vector3 | - | Transport direction in Unity local coordinates, set by the Drive component at export (readers negate X in glTF space). |
| `Radial` | boolean | false | If true the surface transports radially around the drive axis (turntables). |
| `TextureScale` | number | 1 | Texture animation speed multiplier in texture units per meter. |
| `HeightOffsetOverride` | number | 0 | Manual override for the transport height offset in millimeters. |
| `AnimateSurface` | boolean | true | Enables texture animation to visualize surface movement. |
| `DriveReference` | ComponentReference | - | Optional drive reference for special cases; normally empty to use the auto-detected parent drive. |
| `Accumulate` | boolean | true | If true MUs on this surface accumulate: each MU clamps its advance to the free distance up to the next MU in move direction (no penetration). Ignored on Radial surfaces. |
| `MinGap` | number | 0 | Minimum front gap in millimeters kept between accumulated MUs. |
| `VerticalReach` | number | 0 | How far above its top the surface still takes over an MU, in millimeters; 0 = the transport default (100 mm). A part hanging higher - let go by a gripper in mid-air - is not caught, stays where it is and is reported by a DropDetection, which uses the same value to decide whether the surface carries a part. Unset value: `0`. |
| `PhysicsMode` | boolean | false | If true and the surface lies fully inside a physics zone, the surface runs in physics mode: a kinematic conveyor body carries MUs via friction and jams/stacking are simulated physically. Ignored on Radial surfaces (v1 exclusion) and when the deployment switch simulation.physicsSurfaceDefault is false. |
| `TextureScrollAxis` | enum(Auto, U, V) | "Auto" | Texture coordinate the print scrolls along. Auto derives it from the transport direction (local X scrolls U, Z scrolls V, a Y-only direction scrolls U); U or V forces the axis. |
| `TextureTilingU` | number | 1 | Repeat multiplier of the scrolled textures along U, on top of the authored repeat (Unity texture zoom x). |
| `TextureTilingV` | number | 1 | Repeat multiplier of the scrolled textures along V, on top of the authored repeat (Unity texture zoom y). |
| `TextureOffsetU` | number | 0 | Offset in texture units added to the authored offset along U; the sum is the state a reset returns to. |
| `TextureOffsetV` | number | 0 | Offset in texture units added to the authored offset along V; the sum is the state a reset returns to. |
| `ScrollMaterialName` | string | "" | Only material slots with exactly this material name scroll; empty = every textured slot below the surface. |
| `StaticFaceAxis` | enum(None, X, Y, Z) | "None" | Faces whose normal is parallel to this local axis (Unity convention) keep a still print, e.g. the end faces of a foil roll whose axis that is. None = every face scrolls. |

```json
{ "TransportSurface": { "TransportDirection": { "x": 1, "y": 0, "z": 0 }, "DriveReference": { "type": "ComponentReference", "path": "Cell/Conveyor1", "componentType": "Drive" } } }
```

#### 7a.11b TransportGuided

Guided conveyor that leads MUs along a straight line or a circular arc at the linear speed of the `Drive` on the same node.

**Authoring rules:**
- The path starts at the node origin along local +X (Unity convention). An arc bends around the centre `-forward * sign(Angle) * Radius`.
- The belt speed comes from the `Drive` on the same node.
- `Length` applies to a straight guide (`Circular` false); `Radius` and `Angle` apply to an arc (`Circular` true).

| Field | Type | Default | Description |
|---|---|---|---|
| `Circular` | boolean | false | If true the MUs follow a circular arc (Radius, Angle); otherwise a straight line of Length. |
| `Length` | number | 1 | Length of the straight guide in meters (only when Circular is off). |
| `Radius` | number | 1 | Radius of the arc in meters (only when Circular is on). |
| `Angle` | number | 90 | Arc angle in degrees; positive bends counter-clockwise, negative clockwise (Unity convention). 0 disables the arc. Unset value: `0`. |
| `Height` | number | 0.5 | Height of the contact box below the transport plane in meters. |
| `Width` | number | 0.5 | Width of the contact box of a straight guide in meters. |
| `ColliderBorderX` | number | 0.2 | Additional contact-box border along X of an arc in meters. |
| `ColliderBorderZ` | number | 0.2 | Additional contact-box border along Z of an arc in meters. |
| `DistanceCollider` | number | 0.005 | Offset of the straight guide's contact box below the transport plane in meters. |

```json
{ "TransportGuided": { "Circular": true, "Radius": 1.2, "Angle": 90 } }
```

#### 7a.11c DriveTextureScrolling

Purely visual: scrolls the colour maps of the meshes below its node with the position of a `Drive`. Unlike a `TransportSurface` it carries no MUs.

**Authoring rules:**
- Put the component on the node above the meshes whose print runs (a film web, a foil roll, a belt); `drive` names the `Drive` whose position moves the print.
- The offset is absolute: `correction` plus the drive position times (`scrollSpeedX`, `scrollSpeedY`), added to the authored texture offset and wrapped. A stopped drive stops the print; a simulation reset returns it together with the drive.
- All values are stored in Unity UV convention. A glTF export mirrors V (v = 1 - v_unity), so `scrollSpeedY` and `correction` carry the schema keyword unityUv "v": a reader negates their V part once, where the stored value becomes a runtime value, and never writes it back. With the tiling, the glTF V offset is: authored V offset + authored V repeat * (1 - `zoom`.y) - `correction`.y - position * `scrollSpeedY`; the U part is used as written.
- `scrollSpeedX` and `scrollSpeedY` are UV units per drive unit: per millimetre on a linear drive, per degree on a rotational drive.
- `zoom` multiplies the authored texture repeat; `StaticFaceAxis` keeps the faces parallel to that local axis (Unity convention) on their still print, `ScrollMaterialName` limits the scroll to one material slot. Both are web-only fields.

**Reference implementation notes (informative):**
- realvirtual keeps every textured mesh below the node an individual mesh through the bake (one draw call each) and gives each instance its own material and map clone, so two placements of one asset scroll independently; merged chunk geometry is never touched.
- An unresolved `drive` leaves the component inert and shows a problem; a drive inside a placement that is still loading is waited for.

| Field | Type | Default | Description |
|---|---|---|---|
| `drive` | ComponentReference | - | Drive whose position scrolls the print. Without a resolved drive the component does nothing and reports a problem. |
| `zoom` | Vector2 | {"x":1,"y":1} | UV tiling factor (x = U, y = V), multiplied onto the authored texture repeat; each component at least 0.001. |
| `correction` | Vector2 | {"x":0,"y":0} | UV base offset (x = U, y = V), added to the authored texture offset; the print at drive position 0. |
| `scrollSpeedX` | number | 0 | U offset per drive unit (UV per mm on a linear drive, per degree on a rotational drive). |
| `scrollSpeedY` | number | 0 | V offset per drive unit (UV per mm on a linear drive, per degree on a rotational drive). |
| `StaticFaceAxis` | enum(None, X, Y, Z) | "None" | Faces whose normal is parallel to this local axis (Unity convention) keep a still print. None = every face scrolls. Web-only field. |
| `ScrollMaterialName` | string | "" | Only material slots with exactly this material name scroll; empty = every textured slot below the node. Web-only field. Unset value: `""`. |

```json
{ "DriveTextureScrolling": { "drive": { "type": "ComponentReference", "path": "Machine/FoilDrive", "componentType": "realvirtual.Drive" }, "zoom": { "x": 1, "y": 1.25 }, "correction": { "x": 0, "y": 0 }, "scrollSpeedX": 0, "scrollSpeedY": -0.0075, "StaticFaceAxis": "Z" } }
```

#### 7a.11d Sign

Safety sign: a square pictogram on a surface. The picture is the material of the sign quad, so a saved sign shows without any sign catalogue.

**Authoring rules:**
- The edge length is `SizeMm` in millimetres. `SizeMm` is a web-only field that carries the Unity field `Size` in a new unit (contract exception, plan-2480).
- A writer that knows `SizeMm` writes `SizeMm` and never `Size`.

**Reference implementation notes (informative):**
- Unity export: the quad mesh sits on the node itself and its uniform node scale is `Size` x 0.5 (in metres). On load, realvirtual reads `SizeMm` when it is present; otherwise it sets `SizeMm` = `Size` x 500; without both the default applies. It never derives the size from the node scale. When `Size` x 500 and the uniform node scale (in millimetres) of such a sign differ by more than 1 mm, the Problems panel lists the sign as sign-size-mismatch.
- The loaded file itself is never modified; a sign saved by realvirtual WEB carries `SizeMm` and no `Size`.
- A sign created in realvirtual WEB keeps its quad in a generated child node named _Shape (the recipe pattern of the Primitive component); a Unity sign keeps its mesh on the node and no such child is ever created for it.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignIndex` | integer | 0 | Index of the sign in the sign catalogue (0 to 255). |
| `SignName` | string | "" | Catalogue name of the sign, e.g. danger-high-voltage. Empty = no sign chosen. |
| `SizeMm` | number | 500 | Web-only: edge length of the square sign in millimetres (20 to 2000). Carries the Unity field Size in millimetres: a file with Size and without SizeMm is read as SizeMm = Size x 500. |
| `Size` | number | - | Legacy Unity size factor (0.1 to 1; 1 = 500 mm edge length). Read on load, migrated to SizeMm, not written by realvirtual WEB. |

```json
{ "Sign": { "SignIndex": 78, "SignName": "danger-high-voltage", "SizeMm": 150 } }
```

#### 7a.12 Source

Spawns new MU (Movable Unit) instances at intervals or by distance.

**Authoring rules:**
- `ThisObjectAsMU` is a node NAME or scene path string (not a `ComponentReference`) of the MU prototype; empty, or the source node's own name, makes the source node itself the prototype.
- A separate prototype node should carry an `MU` marker; it is a template, not a part of the running scene.
- `SourceGenerate` and `SourceGenerateOnDistance` are signal references (`ComponentReference` to a `PLCOutputBool` node).
- `Destination` is a scene path string (Unity form, relative to the asset root) or, in a web-saved file, the address record of the target node (rv-ODT §5a); empty spawns new MUs at the scene root.

**Reference implementation notes (informative):**
- A separate prototype is looked up in the source's own asset subtree first, then globally, and is hidden at load; the source shows a ghost preview of it.
- With `PlaceOnTransportSurface` new MUs are dropped onto the `TransportSurface` below the source.

| Field | Type | Default | Description |
|---|---|---|---|
| `ArrivalDistribution` | enum(Constant, Exponential) | "Constant" | Web-only: DES inter-arrival distribution of the interval mode (AutomaticGeneration off, Interval above 0): Constant releases one MU every Interval seconds, Exponential draws the delays from a seeded stream with mean Interval. The first MU is generated at start; after back-pressure the next delay starts when the held MU is handed over. Continuous generation is unchanged. |
| `AutomaticGeneration` | boolean | true | Automatic generation of MUs when the last MU is farther than GenerateIfDistance from the source. |
| `HideVisuals` | boolean | false | Web-only, additive, no unit: hides this source's ghost and floor marker in runtime viewer views; generated parts stay visible. The asset editor ignores this field so the source remains findable and selectable. The global marker switch still applies. |
| `RandomLateral` | boolean | false | Web-only, additive, randomizes the spawn position along the source's local X axis (range in `LateralRange`). The author orients the source; the axis is fixed to it. |
| `LateralRange` | number | 0 | Web-only, additive, uniform offset in [-LateralRange, +LateralRange] mm along the source's local X axis. |
| `RandomRotation` | boolean | false | Web-only, additive, enable random spawn rotation about the source local vertical axis (viewer Y). |
| `RotationRange` | number | 0 | Web-only, additive, uniform rotation in [-RotationRange, +RotationRange] degrees. |
| `RandomSeed` | integer | 0 | Web-only, additive, integer random seed; 0 derives the seed from the source node identity. |
| `Interval` | number | 0 | Interval in seconds between the generation of MUs; 0 disables interval generation. Unset value: `0`. |
| `GenerateIfDistance` | number | 300 | Distance in millimeters from the source at which new MUs are generated. |
| `PlaceOnTransportSurface` | boolean | true | If true newly spawned MUs are placed onto the transport surface below the source. |
| `ThisObjectAsMU` | string | "" | Name of the GameObject used as the MU prototype; defaults to this node when empty. Unset value: `""`. |
| `Destination` | string | "" | Scene path of the node new MUs are parented to; they start at the source pose and then move with it. Empty = scene root. Unset value: `""`. |
| `CollisionRoleForMUs` | enum(None, Tool, Workpiece, Machine, Robot, Environment, Cutter) | "None" | Collision role assigned to every MU spawned by this source; `None` keeps spawned MUs out of every collision check. |
| `Enabled` | boolean | true | Enables MU generation. |
| `GenerateMU` | boolean | true | Generates one MU on a false-to-true transition, including an initial true value. |
| `DeleteAllMU` | boolean | false | Deletes this source's MUs on a false-to-true transition. |
| `StartInterval` | number | 0 | Delay before the first interval generation. |
| `RandomDistance` | boolean | false | Randomizes the distance threshold after automatic generation. |
| `RangeDistance` | number | 300 | Plus/minus random distance range. |
| `LimitNumber` | boolean | false | Limits the total number generated by this source. |
| `MaxNumberMUs` | number | 1 | Maximum lifetime generated count when LimitNumber is enabled. |
| `Mass` | number | 1 | Mass of each generated MU. |
| `SourceGenerate` | ComponentReference | - | PLCOutputBool: generates one MU on a rising edge and disables automatic distance generation at startup. |
| `SourceGenerateOnDistance` | ComponentReference | - | PLCOutputBool: controls AutomaticGeneration by signal level. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `Spawn` | string | Legacy spawn-mode hint |

```json
{ "Source": { "AutomaticGeneration": true, "Interval": 5 } }
```

#### 7a.13 Sink

Destroys MUs that touch it. The presence of a `Sink` object on a node marks the node
as a sink; an empty object deletes every MU. A wired `Delete` signal (Unity parity) drives
`DeleteMus`: while it is false MUs collect in the sink, a rising edge deletes every MU in
the sink, and while it is true each entering MU is deleted at once.

| Field | Type | Default | Description |
|---|---|---|---|
| `DeleteMus` | boolean | true | Enables MU deletion. |
| `DeleteOnlyTag` | string | "" | Only deletes MUs with this tag; empty accepts all tags. Unset value: `""`. |
| `Dissolve` | boolean | false | Dissolves a consumed MU visibly instead of removing it at once. The MU is counted and leaves transport, sensors and picking immediately; only its picture burns away over DestroyFadeTime. |
| `DestroyFadeTime` | number | 0.6 | Duration of the dissolve effect in seconds. Only used when Dissolve is true; 0 removes the MU at once. |
| `Delete` | ComponentReference | - | Boolean PLC output that controls deletion; when wired, `DeleteMus` follows it. |

```json
{ "Sink": {} }
{ "Sink": { "Delete": { "type": "ComponentReference", "address": "#a1b2", "componentType": "realvirtual.PLCOutputBool" } } }
```

#### 7a.14 Grip

Gripper for pick-and-place operations.

**Authoring rules:**
- The `Grip` node is the gripping point: picked MUs are attached to it and move with it (put it below the drive or kinematic that carries the gripper).
- `PartToGrip` references a `Sensor` (`componentType` `Sensor`) whose occupying MU is picked; when empty, the nearest MU within `GripRange` millimeters is picked. This existing path is preserved with `MaxPickCount` at its default of 1.
- With `MaxPickCount` above 1, each pick selects up to that many free parts from the active MUs, their recursive loads and the sensor's occupying MU, deduplicated by identity. Candidates must overlap the sensor volume and pass its tag filter, or lie within `GripRange` when no sensor is assigned. Removed, held and physics-owned parts are excluded. Collider-to-grip-point distance determines order, with the sensor's occupying MU first on a tie, followed by stable MU identity. Only selected instances are promoted; a failed promotion is skipped with a warning. `DirectlyGrip` ignores this limit. Placement continues to process every held MU individually with its existing fallbacks.
- `SignalPick` / `SignalPlace` are signal references (`ComponentReference` to a PLC signal node); with `OneBitControl` only `SignalPick` is used (rising edge picks, falling edge places).
- With `DirectlyGrip` every MU entering the `PartToGrip` sensor is gripped at once, without a pick signal, even when another grip or a `Source.Destination` still carries it; placing stays with `SignalPlace`.
- `PickAlignWithObject` is a scene path string (Unity form, relative to the asset root) or, in a web-saved file, the address record of the target node (rv-ODT §5a); a picked MU takes over its world position, and with `AlignRotation` its world rotation.

**Reference implementation notes (informative):**
- The realvirtual asset editor refuses to add a `Grip` below a `TransportSurface`.

| Field | Type | Default | Description |
|---|---|---|---|
| `GripRange` | number | 50 | Search radius in millimeters for automatic MU detection when no sensor is assigned. |
| `MaxPickCount` | integer | 1 | Maximum number of parts one pick takes (1..64, pcs); 1 = the nearest part only. Ignored by Directly Grip. |
| `OneBitControl` | boolean | true | If true a single signal controls the gripper (rising edge picks, falling edge places). |
| `PlaceMode` | enum(Auto, Static, Physics) | "Auto" | Controls how MUs are released on place: Auto (context-dependent), Static (stays kinematic) or Physics (falls onto surface). |
| `GripTargetSearchRadius` | number | 500 | Search radius in millimeters for finding the nearest GripTarget on place. |
| `SignalPick` | ComponentReference | - | Signal that triggers picking. |
| `SignalPlace` | ComponentReference | - | Signal that triggers placing. |
| `PartToGrip` | ComponentReference | - | Sensor identifying the MU to be gripped; when empty, auto-detection uses GripRange. |
| `DirectlyGrip` | boolean | false | If true every MU entering PartToGrip is gripped immediately, without a pick signal, also when another grip holds it. |
| `PickAlignWithObject` | string | "" | Scene path of the node a picked MU is aligned to (world position, and rotation when AlignRotation is set). Empty = no alignment. Unset value: `""`. |
| `AlignRotation` | boolean | true | If true a pick with PickAlignWithObject also takes over the node's world rotation. |

```json
{ "Grip": { "PlaceMode": "Auto", "GripRange": 80 } }
```

#### 7a.15 GripTarget

Placement marker for precise MU positioning during Grip auto-place.

**Authoring rules:**
- With `LoadOnCarrier` a `Grip` in `PlaceMode` `Auto` aligns the part (with everything it carries) at the target pose and then decides: exactly one `MU` the part rests on (see `LoadSeatDepth`) and no other `MU` in the way → the part becomes that MU's load and the target stays free; an overlap with any other `MU`, or with two MUs it could rest on → the place is refused and the part stays in the `Grip`; nothing below and nothing in the way → the part is placed on the target as without `LoadOnCarrier`.
- A `Zone` releasing onto a target ignores `LoadOnCarrier`.

| Field | Type | Default | Description |
|---|---|---|---|
| `AlignPosition` | boolean | true | If true the MU position is snapped to the GripTarget position when placed. |
| `AlignRotation` | boolean | true | If true the MU rotation is aligned to the GripTarget rotation when placed. |
| `LoadOnCarrier` | boolean | false | If true a Grip places the part at this pose as a load of the MU below it instead of on the target; the target stays free. |

```json
{ "GripTarget": { "AlignPosition": true, "AlignRotation": true } }
```

#### 7a.16 ConnectSignal

One-way signal bridge: copies the referenced source signal onto this node's own signal.

| Field | Type | Default | Description |
|---|---|---|---|
| `ConnectedSignal` | ComponentReference | - | Source signal whose value is copied onto this node's own signal on every change. |

```json
{ "ConnectSignal": { "ConnectedSignal": { "type": "ComponentReference", "path": "PLC/MotorOn", "componentType": "PLCOutputBool" } } }
```

#### 7a.16b SignalConnector

Couples one source signal (a PLC output) to one target signal (a PLC input) with an explicit conversion (plan-2227). Exactly one source and one target slot are active per `Mode`; a set inactive slot is reported as `signal-connector-slot-mismatch` (warning). INT values are signed 32 bit; a REAL target has float32 semantics. `BitToWord` connectors writing the same target form one word (bits nobody writes are 0). Problem codes: `signal-connector-unresolved`, `signal-connector-slot-mismatch`, `signal-connector-direction`, `signal-connector-fan-in`, `signal-connector-cycle`, `signal-connector-width`, `signal-connector-nonfinite`.

| Field | Type | Default | Description |
|---|---|---|---|
| `Mode` | enum(Copy, IntToBool, BoolToInt, BitFromWord, BitToWord, Scale) | "Copy" | Conversion; selects the active source/target slot pair. |
| `Enabled` | boolean | true | When false the connector writes nothing and takes part in no check. |
| `SourceBool` | ComponentReference | - | BOOL source (PLCOutputBool): Copy BOOL, BoolToInt, BitToWord. |
| `SourceInt` | ComponentReference | - | INT source (PLCOutputInt): Copy INT and INT to REAL, IntToBool, BitFromWord, Scale. |
| `SourceFloat` | ComponentReference | - | REAL source (PLCOutputFloat): Copy REAL, Scale. |
| `TargetBool` | ComponentReference | - | BOOL target (PLCInputBool): Copy BOOL, IntToBool, BitFromWord. |
| `TargetInt` | ComponentReference | - | INT target (PLCInputInt): Copy INT, BoolToInt, BitToWord, Scale. |
| `TargetFloat` | ComponentReference | - | REAL target (PLCInputFloat): Copy INT to REAL and REAL, Scale. |
| `Condition` | enum(NotZero, Equals, GreaterOrEqual) | "NotZero" | IntToBool: not 0 (negative counts), equal to CompareValue, or at least CompareValue. |
| `CompareValue` | integer | 0 | IntToBool: comparison value for Equals and GreaterOrEqual. |
| `TrueValue` | integer | 1 | BoolToInt: INT written for true. |
| `FalseValue` | integer | 0 | BoolToInt: INT written for false. |
| `Bit` | integer | 0 | BitFromWord / BitToWord: bit number 0..31, below the Width. |
| `Width` | enum(Byte, Word, DWord) | "Word" | INT width: range of Bit, how Scale reads an INT source, clamp range of an INT target. |
| `Signed` | boolean | true | Interpret and clamp the INT as signed at Width. |
| `Factor` | number | 1 | Scale: multiplier (dimensionless). |
| `Offset` | number | 0 | Scale: added after the multiplication (dimensionless). |
| `Rounding` | enum(Round, Truncate) | "Round" | Scale to INT: half away from zero, or towards zero. |
| `Invert` | boolean | false | Inverts the BOOL result (Copy BOOL, IntToBool, BitFromWord) or the contributed bit (BitToWord). |

```json
{ "SignalConnector": { "Mode": "BitFromWord", "Bit": 5, "Width": "Word", "SourceInt": { "type": "ComponentReference", "address": "#a1b2" }, "TargetBool": { "type": "ComponentReference", "address": "#c3d4" } } }
```

#### 7a.17 Lamp

Signal lamp: drives the emissive color of its first eligible mesh from PLC signals or a static state. `OnColor` is a raw Unity color object and is therefore shown in the JSON example rather than the schema-backed field table.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalLampOn` | ComponentReference | - | Boolean PLC output signal that drives the on state. |
| `SingalLampFlashing` | ComponentReference | - | Boolean PLC output signal that drives flashing; the field name preserves the Unity spelling. |
| `Intensity` | number | 2 | HDR emission intensity multiplier applied to OnColor. |
| `Flashing` | boolean | false | If true, the lamp flashes instead of remaining steadily lit. |
| `Period` | number | 1 | Flashing period in seconds, split evenly between on and off. |
| `LampOn` | boolean | false | Static on state used when no signal is bound. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `OnColor` | object | Unity Color `{r,g,b,a}` with floating-point channels from 0 to 1. |

```json
{ "Lamp": { "OnColor": { "r": 1, "g": 0.1, "b": 0, "a": 1 }, "Intensity": 2, "LampOn": true, "SignalLampOn": { "type": "ComponentReference", "path": "PLC/BeaconOn", "componentType": "PLCOutputBool" } } }
```

#### 7a.79 Sound

Drive sound: makes the `Drive` on the same node audible as an electric motor, a pneumatic cylinder or a hydraulic axis. The component selects only the kind, the type, the volume and how the sound is produced; speed, stroke times and end positions come from the `Drive` / `Drive_Cylinder` on the node.

**Authoring rules:**
- A `Drive` component MUST exist on the same node; without it the sound stays inert.
- `Kind` `Auto` resolves to `Cylinder` when the node carries a `Drive_Cylinder`, otherwise to `Drive`. `Hydraulic` is never derived; it applies to a `Drive_Cylinder` and to a plain `Drive` alike.
- `Variant` must fit the resolved kind: `Large` / `Medium` / `Small` for `Drive`, `Hard` / `Cushioned` for `Cylinder`, `Auto` only for `Hydraulic`. `Auto` resolves to `Medium` (Drive) or `Cushioned` (Cylinder).
- `SoundType` and `Mode` are the fields of the historic Unity component. Readers use them only when BOTH `Kind` and `Variant` are absent: `Robot1` / `Robot2` → Drive/Medium, `SmallElectric1` / `SmallElectric2` → Drive/Small, `AirPressure` → Cylinder/Cushioned. `Mode` `Pick` is ignored.

**Reference implementation notes (informative):**
- realvirtual plays the sound with Web Audio at the node's world position; the pitch follows the speed that is visible on screen, including the simulation speed factor. With `Render` `Auto` it uses recorded clips (a running-motor loop whose playback rate and level follow the speed, plus start, stop, end-stop and valve clips) when the viewer carries a clip library for the kind and type, and synthesizes the sound otherwise; `Synth` always synthesizes. The cylinder slide and the hydraulic flow, relief and tock sounds are always synthesized.
- Sound is globally off by default; the viewer's sound switch in the view cluster turns it on. A variant that does not fit its kind falls back to `Auto` and is listed in the Problems panel as sound-variant-mismatch; a `Sound` without a `Drive` is listed as sound-without-drive.

| Field | Type | Default | Description |
|---|---|---|---|
| `Kind` | enum(Auto, Drive, Cylinder, Hydraulic) | "Auto" | What the sound models; Auto derives Cylinder or Drive from the node. |
| `Variant` | enum(Auto, Large, Medium, Small, Hard, Cushioned) | "Auto" | Type of the sound: motor size or end-stop style. |
| `Volume` | number | 1 | Relative volume of this sound from 0 to 1. |
| `Render` | enum(Auto, Synth) | "Auto" | Recorded clips when available (Auto) or always synthesized (Synth). An absent field is Auto. |
| `CoastDown` | enum(Auto, Full, Off) | "Auto" | Motor brake sound: Auto bounds the brake clip to half the move duration (minimum 0.1 s, simulation time); Full plays the whole clip with the usual simulation time compression; Off disables the motor brake one-shot, recorded or synthesized. An absent field is Auto. In every mode, braking ends the running motor start sound. |
| `SoundType` | enum(Robot1, Robot2, SmallElectric1, SmallElectric2, AirPressure) | - | Legacy Unity sound clip, read only when Kind and Variant are absent. |
| `Mode` | enum(Drive, Pick) | - | Legacy Unity playback mode, read for compatibility only. |

```json
{ "Sound": { "Kind": "Cylinder", "Variant": "Hard", "Volume": 0.8 } }
```

#### 7a.79b WebSoundEvent

One positioned one-shot at the component's node for each matching signal edge within
the one-shot budget. `Signal` is a read-only `PLCOutputBool` control slot. Unity path
references migrate in memory on load; web saves store address-form references only.
Only edges reaching the signal store can be observed. `MinInterval` uses simulation time.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `Signal` | ComponentReference | - | Boolean PLC output to observe; unbound stays silent. |
| `Edge` | enum(Rising, Falling, Both) | "Rising" | Edge that triggers a sound. |
| `Sound` | enum(Cut, Click, Clack, Valve, Beep, Custom) | "Cut" | Custom uses the embedded clip regardless of Render. |
| `Clip` | string | "" | Inline audio data URI (MP3, Ogg or WAV, at most 1 MiB before encoding). Use `editor.importSoundClip` with `path` and `audioPath` or `audioDataUrl`. Missing or undecodable custom audio is silent. |
| `Volume` | number | 1 | Relative volume, 0..1 (dimensionless). |
| `MinInterval` | number | 0.05 | Minimum interval in simulation seconds (s), at least 0. |
| `Render` | enum(Auto, Synth) | "Auto" | For built-in sounds, Auto prefers recorded clips and Synth uses synthesis. Custom always uses Clip. |

#### 7a.18c StateStatistics

Marker on a node that is not a material-flow component (for example a PLC-driven robot): it opens
one row for the node in the statistics window ("Components"), with the state shares Working, Idle,
Blocked, Failure and the other core states. The state itself is booked by the component state
override (ST `SET_STATE` / `CLEAR_STATE`, the `StateSignal` slot or a command); the marker only
provides the row. A `SET_STATE` on a node without a row is refused with the Problems entry
`component-state-unknown`. There is no behaviour of its own: no signals, no motion.

| Field | Type | Default | Description |
|---|---|---|---|
| `Kind` | string | "Component" | Label shown behind the row in the statistics window, e.g. Robot, Conveyor or Component. |

`_enabled` is the standard component switch; there is no additional `Enabled` field. The row is
removed again when the component is disabled, removed or the model is cleared. The lazy
`state-statistics` feature activates through `component:StateStatistics`.

```json
{ "StateStatistics": { "_fullTypeName": "realvirtual.StateStatistics", "_version": 1, "_enabled": true, "Kind": "Robot" } }
```

#### 7a.18b WebLink

Web-only 3D-HMI action on the node. A click opens synchronously without selection,
popup or pin, also while simulation logic is gated. Editor clicks, disabled components,
empty/rejected URLs, camera drags and touch long presses do not navigate.

| Field | Type | Default | Description |
|---|---|---|---|
| `Url` | string | "" | Absolute http(s) URL, project-relative file path or documentation slug. Relative paths resolve to a project file first, else a documentation page. For bundled projects, existence is checked with one HEAD request (same origin only, 3 s limit) when the model loads or `Url` changes, not at click time. Empty disables navigation; other URL schemes, network paths and colons anywhere in relative paths are rejected. Runtime URL parsing also refuses malformed hosts or ports such as `http://[` and `https://x:bad` that the schema pattern accepts. |
| `Label` | string | "" | Optional hover label; empty shows only the address. |

`_enabled` is the standard component switch; there is no additional `Enabled` field.
`Url.pattern` accepts an empty string, case-insensitive http(s):// followed by a host
character (not `/`, `?`, `#` or a backslash) and further non-space characters, or a relative
project path starting with a non-space character, without any colon or two leading
slashes/backslashes. Control characters (U+0000 to U+001F, U+007F) and line terminators,
including a trailing newline and U+2028/U+2029, are rejected anywhere. `patternHint` is "Enter an http(s) link or a relative project path".
The Inspector and commands enforce the schema constraint; invalid stored values load
unchanged and appear as `schema-value-invalid` Problems warnings. Runtime rejects unsafe
or malformed targets and logs the refusal. Project PDFs open in the built-in viewer;
other project files and documentation fallbacks open in a new tab. Before opening a
resolved project target from a relative WebLink, runtime requires same-origin http(s)
or a backend-issued blob URL for this origin; other resolved targets are refused and logged.
The lazy `web-link` feature activates through `component:WebLink`, including embed hosts.
The component claims its node with the default merge bake role and uses action picking.

```json
{ "WebLink": { "_fullTypeName": "realvirtual.WebLink", "_version": 1, "_enabled": true, "Url": "docs/manual.pdf", "Label": "Machine manual" } }
```

#### 7a.18 WebSensor

3D-HMI marker: visualizes a bool or int signal as Low/High/Warning/Error states.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalBool` | ComponentReference | - | Binary input: false = Low, true = High; use for 2-state sensors. |
| `SignalInt` | ComponentReference | - | Integer input: value mapped to a state via IntStateMap; use for sensors with more states. |
| `IntStateMap` | string | "" | Mapping of integer signal values to visual states, e.g. '0=Low;1=High;2=Warning;3=Error'. |
| `Label` | string | "" | Optional label shown in the tooltip and sensor list. |

```json
{ "WebSensor": { "Label": "Light barrier B4", "SignalBool": { "type": "ComponentReference", "path": "PLC/B4", "componentType": "PLCInputBool" } } }
```

#### 7a.19 WebSafetyDoor

3D-HMI marker: safety-door overlay with hazard-zone halo and label.

| Field | Type | Default | Description |
|---|---|---|---|
| `HazardZoneRadius` | number | 1500 | Hazard-zone halo radius in millimeters. |
| `LabelHeight` | number | 200 | Label position above the floor in millimeters. |

```json
{ "WebSafetyDoor": { "HazardZoneRadius": 2000 } }
```

#### 7a.20 WebError

3D-HMI marker: semantic error state bound to a bool signal.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalError` | ComponentReference | - | Error signal: true = error active, false = OK; leave empty for a static hint marker. |
| `ErrorText` | string | "" | Human-readable error message shown as 3D badge and in the message panel. |
| `HighlightStyle` | enum(Auto, FlashObject, Circle) | "Auto" | How the faulty part is highlighted: Auto (by part size), FlashObject or Circle. Writers MUST emit the named string; readers additionally accept the legacy integer index per the enumMap. |

```json
{ "WebError": { "ErrorText": "Motor overtemperature", "SignalError": { "type": "ComponentReference", "path": "PLC/MotorFault", "componentType": "PLCOutputBool" } } }
```

#### 7a.21 WebVisibility

3D-HMI marker: shows/hides the node (and additional targets) from a bool signal;
optionally carries an error state.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalVisible` | ComponentReference | - | Visibility signal: true = visible, false = hidden; leave empty to use DefaultVisible. |
| `InvertSignal` | boolean | false | If true the visibility signal logic is inverted (signal false = visible). |
| `DefaultVisible` | boolean | true | Visibility used when no visibility signal is bound. |
| `AdditionalTargets` | ComponentReference[] | [] | Optional additional objects (node references) that are shown/hidden together with this object. |
| `SignalError` | ComponentReference | - | Error signal: true = error active (red, flashing), false = OK; leave empty for no error state. |
| `ErrorText` | string | "" | Human-readable error message shown as 3D badge and in the message panel. |
| `HighlightStyle` | enum(Auto, FlashObject, Circle) | "Auto" | How the faulty part is highlighted: Auto (by part size), FlashObject or Circle. Writers MUST emit the named string; readers additionally accept the legacy integer index per the enumMap. |
| `BlinkSpeed` | number | 2 | Blink speed of the error highlight in Hz; higher is faster. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `ErrorColor` | object | Unity Color {r,g,b,a}, floats 0..1 |

```json
{ "WebVisibility": { "DefaultVisible": false, "SignalVisible": { "type": "ComponentReference", "path": "PLC/ShowGuard", "componentType": "PLCOutputBool" } } }
```

#### 7a.22 CustomRuntimeInstruction

3D-HMI marker: operator instruction bound to an activation signal.

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | enum(Info, Maintenance, Warning, Error, Success) | "Info" | Instruction category (Info, Maintenance, Warning, Error, Success). Writers MUST emit the C# enum name; readers map it to the lowercase internal value and additionally accept the legacy integer index per the enumMap. |
| `dismissible` | boolean | true | If true the operator can dismiss the instruction via an OK/close button (offered on the last step only); once dismissed it reappears only on the next rising signal edge. |
| `Isolate` | boolean | false | realvirtual only: when the operator clicks the message, the step's target objects are additionally isolated (rest of the scene dimmed) on top of the camera focus and highlight. |
| `signal` | ComponentReference | - | Activation signal; the instruction is shown while the signal is true. |
| `BlinkSpeed` | number | 2 | Blink speed of the attention highlight in Hz. 0 = no blinking, the part is only highlighted; higher = faster. Unset value: `0`. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `steps` | array | Array of { instruction, targetObject (node path), url } |
| `UseCustomErrorColor` | boolean | Enables `ErrorColor` |
| `ErrorColor` | object | Unity Color {r,g,b,a}, floats 0..1 |

```json
{ "CustomRuntimeInstruction": { "type": "Maintenance", "dismissible": true } }
```

#### 7a.23 RuntimeMetadata

Tooltip/annotation content for an object.

| Field | Type | Default | Description |
|---|---|---|---|
| `content` | string | "" | XML-like annotation markup shown as tooltip content for the object. |

```json
{ "RuntimeMetadata": { "content": "<b>SEW motor</b> KA77 DRN90L4" } }
```

#### 7a.24 IKPath

Robot inverse-kinematics path: ordered IKTarget references with start/end signals.

| Field | Type | Default | Description |
|---|---|---|---|
| `SpeedOverride` | number | 1 | Speed override factor for this path. |
| `SetNewTCP` | boolean | false | Sets a new TCP (tool center point) for this path. |
| `DrawPath` | boolean | true | Draws the path in the scene view. |
| `DrawTargets` | boolean | true | Draws the targets in the scene view. |
| `DebugPath` | boolean | false | Debugs the path by drawing points. |
| `DebugBlending` | boolean | false | Logs detailed blending state transitions for debugging. |
| `StartPath` | boolean | false | Starts the path on simulation start. |
| `LoopPath` | boolean | false | Loops the path after it has ended. |
| `SignalStart` | ComponentReference | - | Signal to start the path. |
| `SignalIsStarted` | ComponentReference | - | Signal that the path is started. |
| `SignalEnded` | ComponentReference | - | Signal that the path has ended. |
| `Path` | ComponentReference[] | [] | Ordered list of IKTarget references forming the path. |
| `RobotIK` | ComponentReference | - | RobotIK or AssetSocket mount bound to this path (refType: ["RobotIK", "AssetSocket"]). Empty uses the parent robot; an unresolved reference keeps the path inactive. |
| `StartNextPath` | ComponentReference | - | Path to start after this path ends; empty ends the program. |
| `SignalHold` | ComponentReference | null | TRUE holds every own axis, path phase and wait timer. FALSE continues without a time jump. SignalStart edges during hold are ignored and never latched. A level-type StartPath auto start applies as soon as Hold is released. Live or forced axis commands take precedence over local Hold. Empty preserves ordinary replay. |
| `WorkObjectX` | ComponentReference | null | WorkObject world pose X, physical mm, right-handed glTF convention. Control input supplied by the PLC. Runtime coupling is activated separately. |
| `WorkObjectY` | ComponentReference | null | WorkObject world pose Y, physical mm, right-handed glTF convention. Control input supplied by the PLC. Runtime coupling is activated separately. |
| `WorkObjectZ` | ComponentReference | null | WorkObject world pose Z, physical mm, right-handed glTF convention. Control input supplied by the PLC. Runtime coupling is activated separately. |
| `WorkObjectA` | ComponentReference | null | WorkObject world pose A, Euler XYZ degrees, as PoseSignals Frame=World. Control input supplied by the PLC. Runtime coupling is activated separately. |
| `WorkObjectB` | ComponentReference | null | WorkObject world pose B, Euler XYZ degrees, as PoseSignals Frame=World. Control input supplied by the PLC. Runtime coupling is activated separately. |
| `WorkObjectC` | ComponentReference | null | WorkObject world pose C, Euler XYZ degrees, as PoseSignals Frame=World. Control input supplied by the PLC. Runtime coupling is activated separately. |
| `WorkObjectValid` | ComponentReference | null | PLC validity of the seven WorkObject world-pose inputs. All seven slots must be bound for coordinated motion. |
| `WorkObjectHomePos` | Vector3 | {"x":0,"y":0,"z":0} | Home position relative to this IKPath, Unity left-handed mm. Shared boundary conversion mirrors X; runtime length remains mm. |
| `WorkObjectHomeRot` | Vector3 | {"x":0,"y":0,"z":0} | Home orientation relative to this IKPath, Unity left-handed Euler degrees (Z then X then Y). The shared boundary converts to a glTF quaternion; authored angles remain lossless on save. |
| `TrackJumpLimit` | number | 50 | Maximum translation between two samples, in mm per tick. |
| `TrackJumpLimitRot` | number | 10 | Maximum quaternion rotation angle between two samples, in degrees per tick. |
| `InSyncTolerance` | number | 1 | TCP translation tolerance for InSync. |
| `InSyncToleranceRot` | number | 0.5 | TCP orientation tolerance for InSync. |
| `CarriageFollowMode` | enum(Off, Ratio, External) | "Off" | External carriage following. Off uses target ExternalAxisPos; Ratio follows the projected WorkObject target displacement; External reads the actual rail position and commands only the arm. Only with an ExternalAxis. |
| `CarriageFollowRatio` | number | 0.6 | Signed share (-1 to 1) of target translation projected onto the external rail; negative values move in the opposite direction. Only used with an ExternalAxis and Ratio mode. |
| `CarriageLag` | number | 0 | First-order carriage reference filter time constant, in s (0..10), only in Ratio mode. Zero bypasses the filter. Edits and coupling resets prime the next committed reference. |
| `CarriageReserve` | boolean | false | In Ratio mode, retry unreachable carriage requests toward Ratio 1 at error factors 1/2, 1/4 and 0 (at most three additional solves per tick); recover one rung after 15 consecutive successful probes. |
| `TrackFault` | ComponentReference | null | Coordinated-motion fault feedback to the PLC. Runtime writer and fault latch are supplied by the coordinated-motion runtime. |
| `InSync` | ComponentReference | null | Coordinated-motion synchronization feedback to the PLC. Runtime writer is supplied by the coordinated-motion runtime. |
| `Role` | enum(Program, Sample) | "Program" | Web-only (plan-2585). Program = a path of this document (Unity behaviour). Sample = the example path of a library robot: it runs by itself and is drawn only while the robot has no program of its own in the document (an IKPath with Role Program and at least one point, or a MotionGroup). Editable only in the document that owns the path; read-only in placed content. |

```json
{ "IKPath": { "LoopPath": true, "Path": [ { "type": "ComponentReference", "address": "#pick", "componentType": "IKTarget" } ] } }
```

#### 7a.25 IKTarget

Robot inverse-kinematics target: pose, interpolation, blending and pick/place settings.

| Field | Type | Default | Description |
|---|---|---|---|
| ToolChange | enum(None, Release, Take) | "None" | Change the tool at this point before SetSignal. Web-only field (plan-2461). |
| ToolSeat | ComponentReference | null | Storage seat used for Release or Take. Web-only field (plan-2461). |
| ExpectedTool | ComponentReference | null | Optional expected current tool socket, checked before motion. Web-only field (plan-2461). |
| ExternalAxisMode | enum(Fixed, Auto) | "Fixed" | External axis positioning mode. Web-only field. |
| ExternalAxisPos | number | 0 | Fixed external axis position in millimetres. Web-only field. |
| FollowInEditMode | boolean | true | If true the target follows the robot in edit mode. |
| SpeedToTarget | number | 1 | Speed to target as a factor of the axis speeds. |
| LinearAcceleration | number | 100 | Linear acceleration in millimeters per second squared. |
| InterpolationToTarget | enum(PointToPoint, PointToPointUnsynced, Linear) | "PointToPoint" | Interpolation to the target: PointToPoint, PointToPointUnsynced or Linear. |
| LinearSpeedToTarget | number | 500 | Linear speed to the target in millimeters per second. |
| TurnCorrection | boolean | false | If true the robot applies the 180-degree turn correction of axes 4 and 6. |
| AxisPos | number[] | [] | Authored replay positions in chain order: degrees for rotary drives, millimetres for linear drives. |
| SetSignalDuration | number | 0.5 | Duration of the set signal in seconds. |
| WaitForSeconds | number | 0 | Wait time in seconds after the target is reached. |
| PickAndPlace | boolean | false | Enables pick/place handling at this target. |
| Pick | boolean | false | Picks with the assigned grip when the target is reached. |
| Place | boolean | false | Places with the assigned grip when the target is reached. |
| gripTarget | ComponentReference | - | Grip used for pick and place actions. |
| EnableBlending | boolean | false | Enables zone blending: the robot transitions to the next target at BlendRadius distance instead of stopping exactly at this target. |
| BlendRadius | number | 25 | Radius in millimeters of the blending zone around this target. |
| SetSignal | ComponentReference | - | Signal set when the target is reached. |
| WaitForSignal | ComponentReference | - | Signal to wait for after the target is reached. |

```json
{ "IKTarget": { "InterpolationToTarget": "Linear", "LinearSpeedToTarget": 300, "EnableBlending": true, "BlendRadius": 50 } }
```

#### 7a.25b ToolTcp

A tool centre point takes its pose from a robottcp snap in the tool document.

| Field | Type | Default | Description |
|---|---|---|---|
| Name | string | "" | Name of this tool centre point. Use a unique name within the tool. |
| Default | boolean | false | Use this TCP when the socket has no valid selection. |

#### 7a.25a ToolSeat

| Field | Type | Default | Description |
|---|---|---|---|
| Robot | ComponentReference | null | Robot allowed to change its tool at this seat; empty selects none. |
| SignalRelease | ComponentReference | null | Release on a rising edge. A replayed held level never triggers. |
| SignalTake | ComponentReference | null | Take on a rising edge. A replayed held level never triggers. |
| SignalOccupied | ComponentReference | null | Seat occupancy feedback. |
| ToleranceMm | number | 5 | Maximum flange-to-seat distance for a tool change. |

#### 7a.26 RobotIK

Robot inverse-kinematics solver configuration on the robot root node.

| Field | Type | Default | Description |
|---|---|---|---|
| `JogSpeed` | number | 0 | Web-only default for new Jog sessions: speed as a percentage of each moving drive's TargetSpeed, 1-100. Unset/0 = Unlimited: the legacy one-tick pose update. |
| `JogStepAngular` | number | 0 | Web-only default for new Jog sessions: rotation step about the active World/Tool axis; 0 = continuous (legacy behaviour). |
| `JogStepLinear` | number | 0 | Web-only default for new Jog sessions: translation step in the active World/Tool frame; 0 = continuous (legacy behaviour). |
| `Axis` | ComponentReference[] | [] | Ordered drives forming the robot chain. |
| `HomeJoints` | number[] | [] | Web-only home position, one value per robot axis in chain order: degrees for rotary drives, millimetres for linear drives. Empty = no home. Applied once when a PLC motion group binds the robot; takes effect on the next PLC deploy. |
| `TCP` | ComponentReference | - | Authored tool centre point node. |
| `ToolOffset` | Vector3 | {"x":0,"y":0,"z":0} | Unity TCP-local displacement in metres; editable without changing its stored convention or unit. |
| `a1` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `a2` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `b` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `c1` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `c2` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `c3` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `c4` | number | - | Derived rig geometry in metres; read-only in the Advanced section. |
| `ToolSocket` | ComponentReference | null | Same-file AssetSocket whose current tool supplies the active robottcp port. Empty preserves the authored TCP or flange. Web-only field (plan-2439). |
| `ExternalAxisTravelWeight` | number | 1 | Travel cost in 1/m, minimum 0; visible only with an external axis. Web-only field. |
| `ExternalAxisJointReserveWeight` | number | 2 | Joint limit reserve weight, minimum 0; visible only with an external axis. Web-only field. |
| `ExternalAxisOffsetWeight` | number | 0.5 | Preferred-offset cost in 1/m, minimum 0; visible only with an external axis. Web-only field. |
| `ExternalAxisPreferredOffset` | number | 0 | Preferred offset in mm, without a lower bound; visible only with an external axis. Web-only field. |
| `WristType` | enum(Spherical, NonSpherical) | "Spherical" | Wrist topology: Spherical (standard industrial robot, analytical solution) or NonSpherical (cobot with wrist offsets). |
| `ElbowInUnityX` | boolean | false | If true the elbow axis is oriented along Unity X. |
| `DrawGizmos` | boolean | true | Draws IK debug gizmos. |
| `ToolOffsetConvention` | enum(, tcp-local) | "" | Web-only authoring provenance: tcp-local marks ToolOffset written by the corrected web rig builder. Empty means unmarked; units, coordinate interpretation and Unity behaviour are unchanged. |
| `TcpOrientationSource` | enum(Flange, TcpNode) | "Flange" | Which frame a Pieper (spherical-wrist) target orientation means: Flange = flange orientation plus ToolOffset, as in Unity; TcpNode = the TCP node's full pose. Web-only field. |

```json
{ "RobotIK": { "WristType": "Spherical" } }
```

The four external-axis fields appear under **External axis** only with a usable linked rail.
The three weights reject negative input; the preferred offset remains signed. A read-only
**External axis** row selects the rail drive and reports an unusable link's reason.

`ToolOffset` stores the displacement from axis 6 to the TCP in TCP-local orientation,
Unity coordinates and metres. Web rig authoring converts the home displacement once
and marks `ToolOffsetConvention` as `tcp-local`. Loading leaves stored values unchanged.
Program export uses the measured flange-to-TCP `ToolPose`, including rotation.

Web-saved robot references use addresses. Only the addressed occurrence and component
type can satisfy a reference. A missing target, a type mismatch or a path-only reference
in a web file stays unresolved and appears in Problems. Unity imports without `idVersion`
can resolve exact full paths. Name and suffix matches never repair stored references.

#### 7a.27 CADLink

Pure metadata on an imported CAD root: original file reference plus import parameters.

| Field | Type | Default | Description |
|---|---|---|---|
| `SourcePath` | string | "" | Project-relative CAD source provenance. Never used to resolve or reload a file. |
| `File` | string | "" | Original CAD file name this subtree was imported from. |
| `Sha256` | string | "" | Content hash of the original CAD file. |
| `Quality` | string | "standard" | Tessellation quality preset used at import. |
| `ImportScaleFactor` | number | 0.001 | Scale factor applied at import (CAD units to meters). |
| `ZIsUpVector` | boolean | true | If true the CAD source used Z-up orientation. |
| `Converter` | enum(connect, browser, solidcraft) | - | Optional. What produced the geometry; absent means `browser`. Unknown values are ignored. |
| `CloseMeshes` | number | - | Optional. Closed-mesh weld algorithm version applied at import (whole number; 0 or absent means not welded). Requested by default for exact B-Rep imports (STEP, IGES, SolidWorks, Parasolid, NX) in the asset editor. |
| `SolidCraft` | object | - | Optional. Identity of a node mirrored live from a SolidCraft design: `Role` (`root`, `occurrence`, `body`, `joint`) plus `DesignPath`/`DesignName` (root), `OccurrenceId` (occurrence, body), `BodyKey`/`BodyName` (body), `JointId` (joint). Matched by id only. |

```json
{ "CADLink": { "File": "gripper-v3.step", "Sha256": "9f2c...", "Quality": "standard" } }
```

```json
{ "CADLink": { "File": "Arm.3mf", "Sha256": "4be1...", "Quality": "source", "Converter": "solidcraft",
  "SolidCraft": { "Role": "body", "OccurrenceId": 7, "BodyKey": "2", "BodyName": "Arm" } } }
```

#### 7a.36 JTData

CAD metadata read from a JT file by the rv-jt reader. Pure import provenance: read-only, never
hand-edited, and replaced (not merged) on CAD re-import. Every field is optional — the reader
omits what the source file does not provide rather than emitting `0` or `null`, so a block
carrying only `ContractVersion` and `Layer` is normal.

| Field | Type | Default | Description |
|---|---|---|---|
| `ContractVersion` | number | - | Version of the JTData contract this block was written with. |
| `PartName` | string | - | Part name from the CAD system (CAD_PARTNAME). |
| `Mass` | number | - | Mass of the part. The unit is not recorded in JT files and is therefore unknown. |
| `MassSource` | string | - | Where the mass came from: 'asserted' (user-set, assembly level) or 'cad' (computed, part level). These describe different objects and must not be summed. |
| `SourceUnits` | string | - | Length unit of the source model, raw - before the mm to m conversion the reader applies. |
| `Layer` | string | - | CAD layer of the part. |
| `BodyUid` | string | - | Stable per-body CAD uid, suitable for matching a part across revisions. |

```json
{ "JTData": { "ContractVersion": 1, "PartName": "3-linear unit", "Mass": 210.944769, "MassSource": "cad", "SourceUnits": "millimeters", "Layer": "1" } }
```

#### 7a.28 Pipe

Process-industry pipe segment for the 3D-HMI tooltip and fluid-network topology.

| Field | Type | Default | Description |
|---|---|---|---|
| `resourceName` | string | "" | Name of the fluid/resource flowing through the pipe. |
| `flowRate` | number | 0 | Current flow rate through the pipe. |
| `flowSignal` | ComponentReference | - | Opt-in: PLC output that drives the displayed flow. While it is bound, its value replaces flowRate for the flow rings (0 = no flow, sign = direction). Empty keeps the static flowRate. Signal type `PLCOutputFloat`. |
| `source` | ComponentReference | - | Reference to the upstream component (tank, pump or pipe). |
| `destination` | ComponentReference | - | Reference to the downstream component (tank, pump or pipe). |
| `uvDirection` | number | 1 | Texture flow-animation direction (+1/-1). |
| `circuitId` | number | -1 | Fluid-circuit grouping id; -1 = unassigned. Unset value: `-1`. |
| `pressure` | number | 0 | Gauge pressure in bar. |
| `temperatureC` | number | 0 | Fluid temperature in degrees Celsius. |
| `velocityMs` | number | 0 | Flow velocity in meters per second. |
| `dnSize` | number | 0 | Nominal pipe diameter (DN), e.g. 50, 100, 200. |
| `flowAlongAxis` | boolean | false | Opt-in: flow rings run along the longest scaled local axis instead of the mesh UVs (straight primitive or CAD pipes without path UVs). Off keeps the mesh UVs. |
| `ringColorFromResource` | boolean | false | Opt-in: flow rings take the product colour of resourceName (liquid preset). Off keeps the default ring colour. |

```json
{ "Pipe": { "resourceName": "Cooling water", "flowRate": 12.5, "dnSize": 50 } }
```

#### 7a.29 Pump

Process-industry pump with instrumentation values for the 3D-HMI tooltip.

| Field | Type | Default | Description |
|---|---|---|---|
| `flowRate` | number | 0 | Current flow rate delivered by the pump. |
| `pipe` | ComponentReference | - | Reference to the connected pipe. |
| `circuitId` | number | -1 | Fluid-circuit grouping id; -1 = unassigned. Unset value: `-1`. |
| `resourceName` | string | "" | Medium currently flowing through the pump. |
| `state` | string | "ok" | Pump state: 'ok', 'warning' or 'fault'. |
| `suctionPressure` | number | 0 | Suction-side gauge pressure in bar. |
| `dischargePressure` | number | 0 | Discharge-side gauge pressure in bar. |
| `speedRpm` | number | 0 | Motor speed in revolutions per minute. |
| `speedPercent` | number | 0 | VFD speed command in percent (0..100). |
| `powerKw` | number | 0 | Shaft power in kilowatts. |
| `currentA` | number | 0 | Motor current in amperes. |
| `bearingTempC` | number | 0 | Bearing temperature in degrees Celsius. |
| `motorTempC` | number | 0 | Motor temperature in degrees Celsius. |
| `vibrationMmS` | number | 0 | Vibration velocity in mm/s RMS (ISO 10816). |
| `npshAvailable` | number | 0 | Net positive suction head available in meters. |
| `npshRequired` | number | 0 | Net positive suction head required in meters. |
| `runHours` | number | 0 | Total operating hours. |

```json
{ "Pump": { "state": "ok", "speedRpm": 1450, "powerKw": 7.5 } }
```

#### 7a.30 ResourceTank

Process-industry tank with fill level and instrumentation values.

| Field | Type | Default | Description |
|---|---|---|---|
| `resourceName` | string | "" | Name of the stored fluid/resource. |
| `capacity` | number | 0 | Tank capacity. |
| `amount` | number | 0 | Current fill amount. |
| `pressure` | number | 0 | Gauge pressure in bar. |
| `temperature` | number | 0 | Fluid temperature in degrees Celsius. |
| `density` | number | 0 | Fluid density in kilograms per cubic meter. |
| `ph` | number | 0 | pH value; 0 = not measured. Unset value: `0`. |
| `agitatorOn` | boolean | false | True while the mixer/agitator is running. |
| `heatingOn` | boolean | false | True while the jacket heater is on. |
| `tempHighLimit` | number | 0 | High temperature alarm limit in degrees Celsius; 0 = no alarm. Unset value: `0`. |
| `tempLowLimit` | number | 0 | Low temperature alarm limit in degrees Celsius; 0 = no alarm. Unset value: `0`. |
| `pressureHighLimit` | number | 0 | High pressure alarm limit in bar; 0 = no alarm. Unset value: `0`. |
| `vesselOpacity` | number | 1 | Opacity of the vessel hull (1 = opaque); below 1 the fill level stays visible through the wall. |
| `fillDataPath` | string | "" | Opt-in for tanks on an MU template: MU data path whose number is the fill amount of each spawned copy (same unit as amount). Empty = off; copies keep the template amount. |

```json
{ "ResourceTank": { "resourceName": "Base resin", "capacity": 5000, "amount": 3250 } }
```

#### 7a.31 ProcessingUnit

Production machine/station with OEE and production telemetry.

| Field | Type | Default | Description |
|---|---|---|---|
| `connections` | ComponentReference[] | - | References to connected upstream/downstream components. |
| `state` | string | "idle" | Machine state: 'running', 'idle', 'down', 'setup' or 'maintenance'. |
| `availability` | number | 0 | OEE availability factor (0..1). |
| `performance` | number | 0 | OEE performance factor (0..1). |
| `quality` | number | 0 | OEE quality factor (0..1). |
| `cycleTimeS` | number | 0 | Current actual cycle time in seconds. |
| `cycleTargetS` | number | 0 | Target (ideal) cycle time in seconds. |
| `throughputPerHour` | number | 0 | Throughput in units per hour. |
| `goodCount` | number | 0 | Good units produced shift-to-date. |
| `scrapCount` | number | 0 | Scrap units produced shift-to-date. |
| `mtbfHours` | number | 0 | Mean time between failures in hours. |
| `mttrMinutes` | number | 0 | Mean time to repair in minutes. |
| `runHours` | number | 0 | Run time in hours this period. |
| `downHours` | number | 0 | Down time in hours this period. |
| `lastFault` | string | "" | Description of the last fault. |

```json
{ "ProcessingUnit": { "state": "running", "availability": 0.92, "performance": 0.88, "quality": 0.99 } }
```

#### 7a.32 WebComponent

JavaScript behavior component stored in the GLB: sandboxed script following the
global `setup(self)` contract, executed by the viewer's QuickJS runtime. Script
execution is gated per model (trust gate): a conforming viewer MUST NOT execute
`Code` from an untrusted file without explicit user consent. An empty `Code`
creates no VM; the component stays inactive but remains editable.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | boolean | true | If false the component is parsed but never executed. |
| `ApiVersion` | number | 1 | Component-SDK contract version the code was written against. |
| `Language` | string | "js" | Source language of Code; stored code is always conservative JavaScript. |
| `DesSafe` | boolean | false | Author claim that the script uses only event-driven primitives (checked by the DES lint). |
| `TypeId` | string | "" | Library/type identity for reuse, inspector display and statistics. |
| `Code` | string | "" | JavaScript source following the global setup(self) contract; empty means no VM is created. Unset value: `""`. |

```json
{ "WebComponent": { "Active": true, "ApiVersion": 1, "TypeId": "Gate", "Code": "function setup(self){ return { continuous: {} }; }" } }
```

#### 7a.67 ParametricComponent

WEB-only parametric part family. The family node carries optional base parts in a
hidden child (`PartsRoot`, default `_Parts`), a parameter schema (`Params`) and a
JavaScript rule (`Code`, defining `generate(values, parts)`). The rule assembles
base parts and/or returns a data-only blueprint, and runs as a pure function
without scene or signal access. The variant for `Values` is stored as ordinary
generated geometry under `GeneratedRoot` (default
`_Generated`), so loading with the stored values runs no code. A viewer without
support shows that baked variant and MUST NOT show `_Parts` (it is hidden).
Parameters can never be bound to signals.

| Field | Type | Default | Description |
|---|---|---|---|
| `ApiVersion` | number | 1 | Contract version of the rule API; only 1 is defined. |
| `Runtime` | enum(Sandbox, Three) | "Sandbox" | Where the rule code runs. `Sandbox`: isolated, returns data only. `Three`: `generate(v, parts, THREE, RV)` with the real three.js and full access to the browser tab; code from another origin runs only after the user agrees, and the consent is never stored in the file. Absent means `Sandbox`; an unknown value is not run and the stored variant is kept. |
| `Params` | object[] | [] | Parameter schema (one entry per parameter, see below). |
| `Values` | object | {} | Parameter values of the baked variant (name to number, boolean or string). |
| `Code` | string | "" | JavaScript source defining `generate(values, parts)`. |
| `CodeHash` | string | "" | SHA-256 of `Code` (hex); shown in the inspector, part of the variant cache key. |
| `PartsRoot` | string | "_Parts" | Name of the hidden child holding the base parts. Optional: a family whose rule returns a `blueprint` needs no base parts. |
| `GeneratedRoot` | string | "_Generated" | Name of the child holding the baked variant. |
| `BakedInputHash` | string | - | SHA-256 input fingerprint of the stored generated variant; inputs are specified below. |
| `DesignResource` | string | - | SHA-256 of the embedded SolidCraft design of the base parts (optional). |
| `Materials` | object[] | [] | At most 256 `{ Name, ContentHash }` pairs with unique non-empty names and non-empty content-hash strings, declared before the rule runs. Hashed for blueprint families only. Before assembly, resolve exact names from embedded document materials first, then the existing Materials palette (custom presets before built-ins). Parts and Lamp use their actual colour/PBR/emission/maps; Draft returns verified/rebound content hashes. Unknown or undeclared names use the neutral default with Problems `parametric-material-undeclared`. Accept embeds ordinary GLB materials/images. |

Each `Params` entry:

| Key | Type | Required | Description |
|---|---|---|---|
| `Name` | string | yes | Unique parameter name; key in `Values`. |
| `Label` | string | no | Display label. |
| `Type` | enum(number, int, bool, enum) | yes | Value type; any signal-bound type is rejected. |
| `Unit` | enum(mm, deg, "") | no | Display unit of number/int parameters. |
| `Min` / `Max` | number | no | Bounds of number/int parameters; `Min` ≤ `Max`. |
| `Step` | number | no | Grid step of number/int parameters, measured from `Min` (or 0); > 0. |
| `Enum` | (number \| string)[] | enum only | Allowed values; non-empty. |
| `Default` | number \| boolean \| string | yes | Inside `Min`/`Max` on the `Step` grid, or one of `Enum`. |

**Blueprint.** Besides `instances`/`nodes`/`components`/`children` the
rule may return `blueprint: { version: 1, parts[], ops[], data{} }` — data only; the host
builds the geometry with three.js, the rule never touches it. The frame is the family node's
local frame in millimetres (glTF axes, Y up, intrinsic XYZ degrees; converted to metres once
by the host). `parts` are named nodes (`name`, `parent`, `positionMm`, `rotationDeg`,
`pivotMm`, `material`, `role`: visual / collider / snap). `ops` (stage 1): `box`,
`cylinder`, `sphere`, `shape` (outline + holes from `data`), `extrude` (bevel/chamfer),
`lathe`, `sweep`, `rawMesh`, `transform`, `mirror`, `arrayLinear`, `arrayCircular`
(copies named `<part>_<i>`), `merge` and `creaseAngle`. Every generated node has a fixed
unique name; `components` may target only such names. Limits (parts, ops, data size, contour
points, segments, array counts, vertices, memory) are checked before any allocation; exceeding
one is `blueprint-limit`, never a silent cut. A viewer without the blueprint feature shows the
baked `_Generated` result and reports `blueprint-unavailable` when it would have to regenerate.

**Development gate `parametric.shapeOps` (Sandbox, blueprint v1).** These
ManifoldCAD-style generator operands are available in development and beta
builds. All numbers must be finite. Lengths use family-local millimetres.
User-adjustable values remain in `ParametricComponent.Params` and `Values`.

- `shape.bulges` names a data array of outgoing tan(turn/4) values in X/Z
  (positive CCW), one per vertex. `holeBulges` lists one key per hole. Omitted bulges
  default to zero. A bulge of 1 is a semicircle. Nonnegative `cornerRadiusMm`
  defaults to 0 and rounds straight corners on all loops except at the ends
  of arcs. Both setbacks must fit each edge. The radius must be nonnegative.
- `offset` defines a shape `id` from a `path` key (at least two X/Z pairs), optional `bulges` and
  positive half-width `delta` below each arc radius. `joinType` is round
  (default), square or miter (square above 120°). `closed` defaults to false. Only open
  paths accept `endType` (butt by default, or round) and require a zero final bulge.
- `extrude.height` aliases positive `depthMm`. Both must agree if present.
  This is the core height. A 1 mm chamfer extends an 18 mm core to Y = −1…19 mm.
  `scaleTop` is a scalar or [x,z] in (0,4], default 1, applied about the signed
  area centroid of the sampled polygon including holes. Only unit scale permits
  bevels or chamfers.
- `revolve` takes `into` and a `profile` key with at least two radius/Y pairs
  (radius ≥ 0), as for `lathe`. `revolveDegrees` defaults to
  360 in (0,360]. `circularSegments` defaults to 32 per full turn, integer 3…512.
  The step count is `max(1, ceil(circularSegments * revolveDegrees / 360))`.
  A partial turn sweeps the filled profile and triangulates both flat cut faces
  with outward normals. The report measures the enclosed mesh volume. The
  profile closes back to its first point. For a two-point generator, the axis
  closes the section. To include holes, repeat the first point of the outer
  ring and append each closed inner ring in the same array.
  A full turn seals only profiles with coincident endpoints or both endpoints
  on the axis.
- `sweep.frame` defaults to Frenet. Omit `frame` on a legacy shape to preserve
  byte-identical Frenet output, including a repeated closing station.
  Explicit `frame: 'frenet'` requires `parametric.shapeOps` and removes a
  closing duplicate within 1e-6 mm on closed paths. With `frame: 'up'` the
  sweep follows a polyline with Y as the up reference and negative profile Z
  upwards. The upright frame coalesces consecutive stations
  within 1e-6 mm. It requires two stations on an open path or three on a closed
  path. Unit spans and tangents need a horizontal component greater than 1e-6.
  Reversals and local folds fail.

New operations and options remove a closing duplicate within 1e-6 mm on
outlines, holes and closed offset or sweep paths, including any extra bulge.
Legacy operations preserve their original vertices. Arc sagitta is at most
0.1 mm. Limits are 512 steps per arc or sweep, 2048 points per contour with
holes before and after sampling, and 262144 segment pairs per contour across
validation passes. Each X overlap counts before the Z check. The blueprint
allows 60000 final vertices, 2000000 cumulative vertices including copies and
intermediates, and 64 MiB. Exceeding any budget yields `blueprint-limit`.
When the gate is closed, saved geometry with unchanged inputs stays visible.
Regeneration using a gated operand returns `blueprint-invalid` naming the gate,
including on a variant cache hit.

A part may additionally declare:

| Key | Format | Stored result |
|---|---|---|
| `labels` | Array of `{ face, kind, value, sizeMm }`. `face`: `+x`, `-x`, `+y`, `-y`, `+z`, `-z`; `kind`: `text`, `barcode`, `datamatrix`. | Centred decal planes 0.01 mm outside the part-local bounding box, with textures embedded as ordinary GLB images/materials. `sizeMm` is the entire label-area height, including quiet zones; width follows the raster aspect ratio. No width/offset fields are defined. |
| `lamp` | `{ signal: string, onMaterial: string }` with non-empty strings; `onMaterial` names a declared Materials entry. | Existing `Lamp` extras `{ SignalLampOn: null, LampOn: false }` on the part node, with its body/lens/halo combined into one first mesh. `signal` is only a blueprint slot label, never a stored signal reference. Later bindings use normal addressed ComponentReferences or direct signal bindings. There is no Lamp `onMaterial` field; the mesh material supplies its emission colour. |

Label text uses printable ASCII in the bundled 5×7 glyph set; each other Unicode
code point becomes `?`. Barcode is Code 128 set B (printable ASCII, modulo-103
checksum, ten-module horizontal quiet zones). DataMatrix is ASCII-encoded square
ECC200, sizes 10..26 in steps of two (at most 44 data codewords), without GS1/ECI
or extended-ASCII modes. Defaults limit labels to 8 per part, 256 total (including
array descendants), values to 256 UTF-16 units, height to 1..1000 mm, pixels to
262,144 per label and 4,194,304 total. Pixel budgets are checked before texture
allocation; excess is `blueprint-limit` without truncation. Label pixels travel in
the standard GLB texture embedding, not a separate label format. Parts carrying
Lamp cannot be merged across functional part boundaries.

**Reproducibility.** `BakedInputHash` hashes canonical JSON of `ApiVersion`,
SHA-256 of the exact stored `Code`, normalized `Values` and `PartsHash`. The latter
hashes base-part names, local matrices, geometry hashes and material keys, sorted
by name. `FamilyId` participates when present; non-empty `Uses` contributes sorted
`[Family, DocHash]` pairs. Blueprint families additionally hash a `Blueprint` object
with `ExecutorVersion`, `GeometryFactoryVersion` and `Materials` sorted by Name
(each Name and ContentHash). Only blueprints using labels add
`Labels: { GlyphSet, Code128, DataMatrix }`; current versions are
`bitmap-5x7-ascii-v1` (including `?` fallback), `code128-b-v1` and
`ecc200-ascii-square-10-26-v1`. Families without blueprints omit `Blueprint`;
blueprints without labels omit `Labels`, preserving their existing hash forms.
Generated-root extras `rvParametricBlueprintCodeHash` and `rvParametricLabelCodeHash` carry the
CodeHash for the corresponding result classification; they are valid only for that
source hash. The rule output itself and transient drafts/reports are not additional
ParametricComponent fields. The saved definition and ordinary generated tree,
including embedded material maps and label textures, remain the file representation.
Material ContentHash covers canonical material values and sampled map pixels/samplers,
excluding generated UUIDs and palette lookup hints; normal-map sign conventions and
ORM channel repacking are normalized across GLB round trips. Embedded content wins
over changed/missing palette entries. `editor.parametricDraft {address, refreshMaterials:true}`
explicitly resolves the current palette and rebinds hashes for review before Accept;
ordinary corrections retain the preceding draft's embedded resources. No component
schema fields or separate resource format are added.

Values are normalized before the rule runs: a missing value takes `Default`,
`int` values are rounded, number/int values snap to the `Step` grid and are
clamped to `Min`/`Max`; an `enum` value outside `Enum` is an error, never clamped.

```json
{ "ParametricComponent": { "ApiVersion": 1, "Params": [ { "Name": "BF", "Type": "enum", "Unit": "mm", "Enum": [420, 620, 840], "Default": 420 }, { "Name": "ML", "Type": "number", "Unit": "mm", "Min": 0, "Max": 4320, "Step": 10, "Default": 2160 } ], "Values": { "BF": 420, "ML": 2160 }, "Code": "function generate(values, parts){ return { instances: [] }; }", "CodeHash": "3f9a1c…" } }
```

#### 7a.33 WebDiagnostics

3D-HMI marker: couples a PLC error signal to the AI error diagnosis. A rising
edge of `SignalBool` (or a change of `SignalInt` to a non-zero value) raises a
diagnose request for this node; the falling edge (or `SignalInt` returning to
0) clears it. Without a bound signal the marker is inactive.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalBool` | ComponentReference | - | Error signal: rising edge (false to true) triggers the diagnosis; falling edge clears it. |
| `SignalInt` | ComponentReference | - | Error-code signal: any change to a non-zero value triggers the diagnosis with that code; 0 clears it. |
| `DocFilter` | string | "" | Metadata filter passed to the diagnosis backend (machine, component or error-code range). |
| `ErrorId` | string | "" | Stable error ID used as the key for the shared operator comment store; defaults to the node path. |
| `Label` | string | "" | Optional human-readable label shown on the diagnosis card. |
| `AutoOpen` | boolean | true | If true the diagnosis dialog opens automatically on a rising edge; if false only the card is shown. |

```json
{ "WebDiagnostics": { "Label": "Axis 2 overload", "ErrorId": "SYST-320", "DocFilter": "crx-manual", "SignalInt": { "type": "ComponentReference", "path": "PLC/ErrorCode", "componentType": "PLCOutputInt" } } }
```

#### 7a.34 Path

WebViewer-native arc-length-parametrised path (plan-268) for path-based
movement (AGV/FTS, overhead conveyors): an ordered chain of line/arc segments
plus id-based graph chaining. Detection is coupled to this payload (`type`
`"Path"` or absent), never to node names. The structured fields are parsed by
`parsePathExtras()` in `src/core/engine/rv-path.ts` — that module is the
executable TS-SSOT for the segment grammar; the JSON spec lists the scalar
fields and documents the structure here.

| Field | Type | Default | Description |
|---|---|---|---|
| `version` | number | 1 | Path schema version (migration anchor). Unknown versions parse best-effort with a warning. |
| `id` | string | - | Stable path id for graph edges (`successors`) and `Agv.PathId`. Empty or absent = the carrying node's name. Unset value: `""`. |
| `segments` | array | [] | Ordered segment chain in world meters; the segment grammar is detailed below. Unknown kinds are skipped with a warning. |
| `closed` | boolean | false | Circulating path (loop): arc-length addresses wrap modulo length. |
| `successors` | array | [] | Path ids this path continues into (graph edges / switches). Dangling ids are tolerated until the referenced path loads. |
| `align` | array | [0,1,0] | Up vector for the traveler pose, applied as `lookRotation(tangent, align)`. |
| `zone` | string | - | Control-point zone id for mutual exclusion at crossings. Empty or absent = unzoned. Unset value: `""`. |
| `zoneCapacity` | number | - | Explicit zone capacity (>= 0; 0 = never enterable). Absent = the default capacity of 1. |
| `connectCheck` | boolean | true | Takes part in the load-time successor check. `false` marks a deliberate crossing or bridge whose ends touch other paths without being connected; no `path-successor-mismatch` / `path-end-near-miss` is reported for it. |

Structured field shapes — the fields above whose value is a structured JSON
payload, plus the `type` discriminator, which is not a `$def` property. The
shapes are parsed by the TS-SSOT `parsePathExtras()`, not by the JSON schema:

| Structured field | Shape | Default | Description |
|---|---|---|---|
| `type` | string | "Path" | Payload discriminator; a foreign value rejects the payload. |
| `id` | string | node name | Stable path id used by `successors` graph edges. |
| `segments` | array | [] | Segment chain: `{ "kind": "line", "from": [x,y,z], "to": [x,y,z] }` or `{ "kind": "arc", "center": [x,y,z], "radius": r, "startAngle": deg, "degrees": deg, "clockwise": bool?, "plane": "XZ"\|"XY"\|"YZ"? }`. Unknown kinds are skipped; unknown planes fall back to `"XZ"`. |
| `successors` | string[] | [] | Ids of successor paths (junction candidates); dangling ids are tolerated. |
| `align` | [x,y,z] | [0,1,0] | Up vector for the carrier pose (`lookRotation(tangent, align)`). |

```json
{ "Path": { "type": "Path", "version": 1, "segments": [ { "kind": "line", "from": [0,0,0], "to": [0,0,5] }, { "kind": "arc", "center": [-2,0,5], "radius": 2, "startAngle": 0, "degrees": 90, "plane": "XZ" } ], "closed": false, "successors": ["Route-B"], "align": [0,1,0] } }
```

#### 7a.35 WebPhysicsZone

Physics zone: 3D box volume inside which MUs are simulated as free dynamic
rigid bodies (falling, sliding, tipping, stacking in bins). Strictly opt-in —
without this component no physics engine is loaded. The zone volume comes from
the node's `BoxCollider` extras (Section 7d.4); with `WholeScene` the scene
bounding box is used instead. Not to be confused with AGV path zones
(`Path.zone`, routing capacity) — a physics zone is a spatial 3D volume.

| Field | Type | Default | Description |
|---|---|---|---|
| `ZoneEnabled` | boolean | true | Enables physics simulation inside this zone. |
| `WholeScene` | boolean | false | If true the box volume is ignored and the whole scene bounding box becomes the physics zone. |
| `Friction` | number | 0.8 | Default friction coefficient for MUs inside the zone. |
| `Restitution` | number | 0 | Bounciness of MUs inside the zone (0 = none). |
| `SoftCcdPrediction` | number | 0.03 | Look-ahead distance in meters (0 to 0.2) against tunnelling through thin floors; 0 = off. Applies to every MU that becomes a dynamic body in the zone. Unset value: `0`. |
| `RemoveBelowY` | number | -10 | MUs falling below this world Y (meters) are removed. |
| `ShowGizmo` | boolean | true | Shows the zone as a wireframe box in the viewer. |
| `LimitToLayers` | string[] | [] | MU filter by Unity layer name: only MUs whose layer (extras `layer` of the MU root, resolved through the layer table of `Sensor.AdditionalRayCastLayers`) is listed become rigid bodies; every other MU passes the zone kinematically. An MU without a layer does not match a set filter. Empty, or no known name, = every MU. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `StaticColliders` | array | Node paths (strings) of additional static collision geometry (chutes, bins, machine frames); resolved via the node registry, read raw |

```json
{ "WebPhysicsZone": { "ZoneEnabled": true, "Friction": 0.8, "StaticColliders": ["Container/WallLeft"] }, "BoxCollider": { "center": { "x": 0, "y": 0, "z": 0 }, "size": { "x": 1.5, "y": 1.5, "z": 2.5 } } }
```

#### 7a.69 WebPhysicsZone2D

2D interaction zone (plan-661): box volume on a conveyor line inside which MUs
are simulated in the plane by Box2D — accumulation fronts (`Jam`), free buffer
tables (`BufferTable`), diverters and merges with moving switch bodies. Unlike
`WebPhysicsZone` an MU never falls or tips here; it keeps its height and only
moves in x/z and rotates about the vertical axis. The zone volume comes from
the node's `BoxCollider` extras (Section 7d.4). Each MU has exactly one owner
(transport, Rapier or Box2D); the zone takes MUs over at its edge and hands
them back to `Surface`.

| Field | Type | Default | Description |
|---|---|---|---|
| `Kind` | enum(Jam, BufferTable, Diverter, Merge) | "Jam" | What the zone simulates: Jam (accumulation front), BufferTable (free table with run-out), Diverter or Merge (moving switch bodies). |
| `Surface` | ComponentReference | - | Destination / discharge transport surface the MUs return to when they leave the zone. |
| `KinematicDrives` | ComponentReference[] | [] | Diverter / merge: drives whose pose the zone follows as moving 2D bodies. |
| `Damping` | number | 0 | Linear damping of MUs inside the zone (buffer-table run-out); 0 = none. |
| `SleepThreshold` | number | 0.05 | Speed below which a resting MU may fall asleep. |
| `ForceReturnAfter` | number | 0 | Returns an MU to transport after this time ONLY for a detected faulty pose (tipped / outside the guides) at an allowed exit; never dissolves a standing jam. 0 = never. Unset value: `0`. |
| `ShowGizmo` | boolean | true | Shows the zone as a wireframe box in the viewer. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `Guides` | array | Node references (ComponentReference array) of guide rails; their BoxCollider extras become static Box2D shapes; read raw |

```json
{ "WebPhysicsZone2D": { "Kind": "Jam", "Surface": { "type": "ComponentReference", "path": "Line/Outfeed", "componentType": "realvirtual.TransportSurface" }, "Guides": [{ "type": "ComponentReference", "path": "Line/GuideLeft" }] }, "BoxCollider": { "center": { "x": 0, "y": 0.05, "z": 0 }, "size": { "x": 0.4, "y": 0.1, "z": 2 } } }
```

#### 7a.70 WebMuJoCoRegion

Detail-physics region (plan-673): the subtree below this node is simulated by
MuJoCo instead of the standard engine — soft regulated contacts
(`solref`/`solimp`), separate slide / torsional / rolling friction (`friction`
plus `condim`) and force-limited actuators, which is what gives a dynamic axis
an honest following error. The region volume (where MUs change engine) is the
node's own `BoxCollider` extras (Section 7d.4), the same rule as
`WebPhysicsZone`. The WASM locations are deliberately not model content: they
are resolved at runtime, because a delivered GLB that points into
`node_modules` is wrong after every bundler or deploy change.

| Field | Type | Default | Description |
|---|---|---|---|
| `RegionEnabled` | boolean | true | Switches the region off without removing it; a disabled region loads no MuJoCo runtime. |
| `TimestepS` | number | 0.002 | MuJoCo integration step; must match the training timestep of any policy in the region. |
| `ExitBandM` | number | 0.5 | Hysteresis band outside the volume an MU must clear before it is handed back. |
| `LoadTreeMode` | enum(composite, separate) | "composite" | Carrier and load enter as one rigid body or as separate bodies. |
| `MjcfSource` | string | "" | Project-relative path of a hand-maintained MJCF that wins over the generated model; empty = generate. Unset value: `""`. |
| `MeshBase` | string | "" | Base folder the MJCF resolves its meshes against; only with `MjcfSource`. |
| `Contract` | string | "" | Project-relative path of the contract document carrying the trained numbers. |
| `TrunkBody` | string | "" | MJCF name of the floating base body — a name, never an index. |
| `TrunkFreeJoint` | string | "" | MJCF name of the free joint of `TrunkBody`. |
| `GyroSensor` | string | "" | MJCF name of the gyro sensor that feeds the `base_ang_vel` observation segment. |
| `ShowGizmo` | boolean | true | Shows the region volume as a wireframe box. |

```json
{ "WebMuJoCoRegion": { "RegionEnabled": true, "TimestepS": 0.002, "LoadTreeMode": "composite" }, "BoxCollider": { "center": { "x": 0, "y": 0.5, "z": 0 }, "size": { "x": 2, "y": 1, "z": 2 } } }
```

#### 7a.71 DynamicAxis

Marks the `Drive` on this node as dynamic (plan-673): its setpoint becomes the
`ctrl` of a force-limited MuJoCo actuator, the solver moves the body, and the
resulting joint position is written back as the drive's actual position. A
kinematic axis has structurally no following error; a dynamic one has, and on a
real machine that error is the overload signal. `ctrlrange` is not a field — it
follows from `Drive.LowerLimit` / `Drive.UpperLimit`.

| Field | Type | Default | Description |
|---|---|---|---|
| `SetpointSource` | enum(planner, signal, operator, policy) | "planner" | Who writes the setpoint, and therefore whether the axis is claimed. |
| `ActuatorKind` | enum(position, velocity, motor) | "position" | MuJoCo actuator type. |
| `Kp` | number | 80000 | Proportional gain of the position servo. |
| `Kv` | number | 0 | Derivative gain of the servo. |
| `ForceRangeMin` | number | 0 | Lower force / torque limit; min = max = 0 means unlimited. |
| `ForceRangeMax` | number | 0 | Upper force / torque limit. |
| `Gear` | number | 1 | Transmission ratio between actuator and joint. |
| `Armature` | number | 0.1 | Reflected rotor inertia added to the joint — a declared starting assumption. |
| `Damping` | number | 0 | Viscous joint damping. |
| `FrictionLoss` | number | 0 | Constant friction torque to overcome before the joint moves. |
| `BaseFollowingError` | number | 0 | Declared structural share of the following error (the P+D gravity sag torque/Kp) that an overload model must subtract — in the drive's own unit, i.e. **degrees** for a rotary axis. |
| `FollowingErrorLimit` | number | 0 | Window on the **net** error (raw minus base); 0 = monitoring off. Unset value: `0`. |
| `FollowingErrorTimeMs` | number | 200 | How long the net error must stay outside the window before the axis is reported. |
| `ArrivalTolerance` | number | 0 | Arrival tolerance for LogicStep / IK path waits; 0 = derived from base + window, never below 0.01. |

The unit of `BaseFollowingError` is the drive's own (millimetres for a linear
axis, **degrees** for a rotary one — the `Drive.LowerLimit` convention). The
Phase-1 gate measured 1.07 deg of axis sag at the Menagerie stock gain, which is
14.9 mm at the tool, against 0.10 deg (0.92 mm) at `Kp` 80000. Declaring the
millimetre figure on a rotary axis would subtract 14.9 degrees and mask every
real overload.

```json
{ "DynamicAxis": { "SetpointSource": "planner", "Kp": 80000, "Armature": 0.1, "ForceRangeMin": -370, "ForceRangeMax": 370, "BaseFollowingError": 0.1, "FollowingErrorLimit": 0.5, "FollowingErrorTimeMs": 200 } }
```

#### 7a.71b GripLoad

Declares how the `Grip` on this node holds a part, and measures whether it still
does (plan-673 Phase 4, F7). The Phase-1 gate measured that a jam becomes
visible **at the gripper**, not at the axes: in two of three failure cases the
axis following error was 0.07–0.08 deg, identical to the successful run, while
the part slid 17–20 mm between the jaws. An overload model that knows only
following error and torque shows nothing in two of three failure cases.

| Field | Type | Default | Description |
|---|---|---|---|
| `Mode` | enum(formfit, forcefit) | "formfit" | `formfit` = the Grip parents the part (no slip by construction); `forcefit` = the physics contact holds it and the Grip only reports. |
| `GripForce` | number | 0 | Declared clamping force per jaw in N; 0 = not declared, only the measured actuator force is shown. |
| `SlipLimit` | number | 0 | Travel of the part inside the jaws (mm) before it counts as slipping; 0 = off. Unset value: `0`. |
| `SlipTimeMs` | number | 200 | How long the slip must stay above the limit before it is reported. |

```json
{ "GripLoad": { "Mode": "forcefit", "GripForce": 100, "SlipLimit": 3, "SlipTimeMs": 200 } }
```

#### 7a.72 ContactProfile

Contact role of the collision geometry on this node (plan-673): a named profile
from the project profile library rather than a loose set of numbers. MuJoCo
maximises `friction` element-wise between two geoms and averages
`solref`/`solimp` weighted by `solmix`, so a pairing table built from per-geom
profiles is not representable — the rougher side always wins and one grippy pad
pulls every other pairing up with it. The expressible form is `Priority` on the
side that sets the tone, which is why `Priority` is a field here.

| Field | Type | Default | Description |
|---|---|---|---|
| `Profile` | enum(Pallet, Workpiece, BeltSurface, StopperFace, GripperJaw, MachineFrame, FixtureBore, Custom) | "Workpiece" | Role this surface plays; every role but `Custom` takes its numbers from the profile library. |
| `Priority` | integer | 0 | Geom priority: the higher-priority side supplies friction and compliance for the whole pairing. |
| `Solmix` | number | 1 | Weight when `solref`/`solimp` are averaged; no effect on friction. |
| `FrictionSlide` | number | 1 | Sliding friction coefficient; read only with `Profile` `Custom`. |
| `FrictionSpin` | number | 0.005 | Torsional friction coefficient; needs `CondDim` `SlidingTorsional` or above. |
| `FrictionRoll` | number | 0.0001 | Rolling friction coefficient; needs `CondDim` `Full`. |
| `CondDim` | enum(Frictionless, Sliding, SlidingTorsional, Full) | "SlidingTorsional" | Contact dimensionality (MuJoCo `condim` 1/3/4/6); deliberately not MuJoCo's own default. |
| `SolrefTimeConst` | number | 0.02 | Time constant of the contact reference spring-damper. |
| `SolrefDampRatio` | number | 1 | Damping ratio of the contact reference spring-damper. |

```json
{ "ContactProfile": { "Profile": "GripperJaw", "Priority": 1, "FrictionSlide": 0.7, "CondDim": "SlidingTorsional" } }
```

#### 7a.73 CollisionShapeSet

Collision geometry of this node as an arrangement of convex primitives
(plan-673). MuJoCo convexifies every collision mesh, so any concave shape whose
behaviour relies on its concavity is silently ineffective — a part with a hole
and the board it should pass through are both concave. The decomposition is
authored content, not something a solver derives: a convexified part is a
construction error, not a numerical problem. `Shapes[].Size` is read
type-dependently and as half extents, unlike the full metre sizes of the
`colliders[]` extras (Section 7d.4).

| Field | Type | Default | Description |
|---|---|---|---|
| `Shapes` | object[] | [] | The convex primitives in author order; each entry has `Kind`, `Center` (mm), `Size` (mm, type-dependent half extents) and `Rotation` (deg). |
| `ReplacesMesh` | boolean | false | true = the visual mesh does not collide and the primitives are the only collision geometry. |

```json
{ "CollisionShapeSet": { "Shapes": [{ "Kind": "box", "Center": { "x": 0, "y": 0, "z": 25 }, "Size": { "x": 10, "y": 17.5, "z": 25 }, "Rotation": { "x": 0, "y": 0, "z": 0 } }], "ReplacesMesh": false } }
```

#### 7a.74 FreeBody

This node is a free rigid body in a detail-physics region (plan-673): a block, a
pallet, an obstacle — something the simulation moves rather than a mechanism. It
fills the gap in `KinematicJointType`, which knows `Revolute`, `Prismatic`,
`Spherical` and `Universal` but no free joint. The physical quantities of such a
body are properties with a unit and a default on the object itself, not entries
in a central list inside a generator: a list entry is neither clickable in the
viewer, nor addressable over MCP, nor movable by the user.

| Field | Type | Default | Description |
|---|---|---|---|
| `Enabled` | boolean | true | Switches the free body off without removing it. |
| `MassKg` | number | 0 | Mass of the body; 0 = derive it from the node's `MechanismBody`. Unset value: `0`. |
| `CondDim` | enum(Frictionless, Sliding, SlidingTorsional, Full) | "SlidingTorsional" | Contact dimensionality; deliberately not MuJoCo's own default, which has no spin friction. |
| `FrictionSlide` | number | 1 | Sliding friction coefficient; a `ContactProfile` on the same node wins. |
| `LinearDamping` | number | 0 | Linear velocity damping. |
| `AngularDamping` | number | 0 | Angular velocity damping. |
| `Restitution` | number | 0 | Bounciness, 0 = fully damped; expressed through the contact solver reference. |

```json
{ "FreeBody": { "Enabled": true, "MassKg": 1.77, "CondDim": "SlidingTorsional", "FrictionSlide": 0.25 } }
```

#### 7a.75 Movable

This node may be grabbed and moved by the user in the viewer (plan-673). It is
the honest replacement for the `Drive` with `Direction` `Virtual` that obstacles
used to carry only so the destructive bake would keep their node: a `Movable`
claims its own node, and an obstacle is not a drive. `Movable` describes who may
move the node by hand, `FreeBody` whether the physics moves it; both may sit on
the same node.

| Field | Type | Default | Description |
|---|---|---|---|
| `Enabled` | boolean | true | Switches the move mode off without removing it. |
| `Axes` | enum(XZ, XYZ, X, Y, Z) | "XZ" | Which directions the user may drag the node along; `XZ` is the floor plane. |
| `SnapMm` | number | 0 | Grid the drag snaps to; 0 = free movement. Unset value: `0`. |
| `Rotate` | enum(none, Y, XYZ) | "none" | Allowed rotation about parent axes; Y preserves tilt with a parent-Y twist. Rotation only acts on non-physics Movables. |
| `SnapDeg` | number | 0 | Angular grid in degrees (deg), minimum 0; Y snaps absolute parent-Y twist relative to authored home (yaw zero), XYZ rings snap their drag angle and XYZ commands snap absolute parent Euler angles; 0 = free rotation. Only acts on non-physics Movables. Unset value: `0`. |
| `ResetOnStop` | boolean | false | true = the node returns to its authored position when the simulation stops. |

```json
{ "Movable": { "Enabled": true, "Axes": "XZ", "SnapMm": 10, "ResetOnStop": true } }
```

#### 7a.76 LocomotionPolicy

A trained locomotion policy on the root node of a legged robot (plan-673): the
counterpart of `RobotIK` one level deeper in the physics — `RobotIK` computes a
pose from geometry, `LocomotionPolicy` computes joint setpoints from a state.
The observation layout is data, not code: a named profile here, the ordered
segment list in the contract document, and no third place. The point of the
component is that the robot needs no script of its own.

| Field | Type | Default | Description |
|---|---|---|---|
| `Enabled` | boolean | true | Switches the policy off without removing it. |
| `Policy` | string | "" | Project-relative path of the trained policy document. |
| `FallbackPolicy` | string | "" | Project-relative path of the policy that takes over after a fall. Unset value: `""`. |
| `Observation` | string | "" | Name of the expected observation profile, checked against the contract on load. |
| `Contract` | string | "" | Project-relative contract document; empty = the one of the enclosing region. Unset value: `""`. |
| `Decimation` | integer | 4 | Physics steps per policy step; with the region timestep it determines the policy rate. |
| `ActionScale` | number | 1 | Factor applied to the policy output before it becomes a joint setpoint. |
| `Axes` | ComponentReference[] | [] | The driven drives in policy order — `Axes[i]` is the drive of the i-th policy actuator; the order is the contract. |

```json
{ "LocomotionPolicy": { "Policy": "policies/walking.onnx", "Observation": "microduck_61", "Decimation": 4, "ActionScale": 1, "Axes": [{ "type": "ComponentReference", "path": "Robot/LeftHipYaw", "componentType": "realvirtual.Drive" }] } }
```

#### 7a.37 EnergyChain

Energy chain (cable carrier / drag chain): turns a rigid CAD chain mesh into an
animated one — straight strand, half-circle bend, straight strand, with the bend
travelling at exactly half the follower speed and the chain length constant.
Drive axis, bend radius, link height and chain length are MEASURED from the CAD
rest pose; every numeric field left at `0` keeps auto-calibrating. `Anchor` and
`Follower` are node references: Unity `public Transform` fields, so their wire
`componentType` is `UnityEngine.Transform` (a missing/empty `componentType` is
accepted for legacy exports; any other non-empty value stays unresolved).
If calibration or the follower assignment fails, the chain holds its rest pose
and reports the reason — it is never worse than an unrigged part.

| Field | Type | Default | Description |
|---|---|---|---|
| `Anchor` | ComponentReference | - | Node the fixed chain end is attached to; empty = auto. Read-only in the inspector, corrected via the command `editor.setField`. |
| `Follower` | ComponentReference | - | Node the moving chain end (the carrier) is attached to; empty = auto. Same correction path as `Anchor`. |
| `BendRadius` | number | 0 | Centerline bend radius in millimeters; 0 measures it from the rest pose. Unset value: `0`. |
| `ChainLength` | number | 0 | Total centerline length in millimeters; 0 measures it from the rest pose. Unset value: `0`. |
| `Axis` | enum(Auto, X, Y, Z) | "Auto" | Travel axis in the chain-local frame; Auto takes the longest AABB extent. |
| `BendUp` | boolean | true | Moving strand runs above the fixed one; flip when the measured assignment is upside down. |
| `Bones` | number | 24 | Bone count of the runtime rig, clamped up to the minimum derived from the 15 degree per-joint linear-blend-skinning limit (21). |
| `Enabled` | boolean | true | Animates the chain; off leaves it in the CAD rest pose. |

```json
{ "EnergyChain": { "Follower": { "type": "ComponentReference", "path": "Portal/AxisLeft_Z", "componentType": "UnityEngine.Transform" }, "BendRadius": 0, "ChainLength": 0, "Axis": "Auto", "Bones": 24 } }
```

#### 7a.38 CollisionRole

Assigns a collision role to a node. The role covers the node's whole subtree
down to the next descendant that carries a role of its own (a robot's role ends
at its gripper). While the simulation runs, bodies of **different** roles are
checked against each other — first by their per-tick world AABB, then exactly
triangle against triangle. Identical roles never collide, `None` takes part in
no check at all, and a body is never checked against a body nested inside it.

| Field | Type | Default | Description |
|---|---|---|---|
| `CollisionRole` | enum(None, Tool, Workpiece, Machine, Robot, Environment, Cutter) | "None" | Collision role of this node's subtree; `None` excludes the node from every collision check. `Cutter` marks a cutting tool — its contact with a workpiece that a `MachiningVolume` is machining with it is suppressed while the spindle runs. |
| `Override` | enum(None, Ignore, ProtectionZone, IntendedContact) | "None" | Optional collision override; takes effect only when the model's collision pairs are derived automatically (Commercial). `None` preserves the existing role behavior. |

```json
{ "CollisionRole": { "CollisionRole": "Robot" } }
```

#### 7a.38b DropDetection

Switches on the scene-wide detection of **unsupported parts**. Authored on any
single node (conventionally the scene root); the effect is scene-wide, and if
several are present the first registered one wins while the others raise a
`drop-detection-duplicate` problem.

A part is a candidate while nothing holds it, no transport surface *plausibly*
carries it (one that could actually reach it from below — a surface assigned
half a metre lower does not count), it seats on no `GripTarget` and it rests on
no carrier part. A candidate that outlasts `GraceTime` gets one short ray cast
straight down from its centre: any hit within `SupportProbeDistance` counts as
support, including opaque geometry that carries no component at all. When the
centre ray finds nothing, rays follow the two centre lines of the part every
`SupportSampleSpacing`; support on both sides of the centre on one line (a
pallet across two rack beams without a shelf plate) counts as support, support
on one side only (more than half over an edge) does not. Only when there is
demonstrably nothing below it is the part reported. Parts owned by a physics
engine are never reported — there, falling is the intended behaviour.

| Field | Type | Default | Description |
|---|---|---|---|
| `Enabled` | boolean | true | Runs the detection. Off keeps the component authored but reports nothing. |
| `GraceTime` | number | 0.5 | How long a part must be unsupported before it is reported. Bridges the handover moment in which a part belongs to neither of two belts. |
| `SupportProbeDistance` | number | 50 | How far below the part the support ray looks for geometry. A hit within this distance counts as support - including opaque geometry without any component (a table, a chute, a shelf plate). |
| `SupportMode` | enum(GeometryBelow, StateOnly) | "GeometryBelow" | GeometryBelow casts the support ray; StateOnly reports on the state conditions alone (no rays) and therefore also reports a part lying on geometry that is not a transport surface. |
| `SupportRecheckInterval` | number | 0.5 | Shortest interval between two support rays for the same part. Keeps the ray off the per-tick path. |
| `SupportSampleSpacing` | number | 25 | Spacing of the footprint rays. Only when the centre ray finds nothing, rays are cast along the two centre lines of the part at this spacing; support on both sides of the centre on one line (a pallet across two rack beams) counts as support. |
| `DeleteUnsupported` | boolean | false | Deletes a reported part after DeleteDelay. Off by default, because deleting destroys the very evidence the report is about; switch it on for long runs in which the part count would otherwise grow without bound. The card stays and names the deleted part. |
| `DeleteDelay` | number | 1 | Delay between the report and the deletion. Only read while DeleteUnsupported is on. |
| `SignalDropActive` | ComponentReference | - | Bool signal written true while at least one report is latched. |
| `SignalDropCount` | ComponentReference | - | Int signal written with the number of latched reports. |
| `SignalResetDrops` | ComponentReference | - | Bool signal whose rising edge clears every card and silhouette. A part that is still unsupported is reported again on the next tick. |

```json
{ "DropDetection": { "Enabled": true, "GraceTime": 0.5, "SupportProbeDistance": 50, "SupportMode": "GeometryBelow", "DeleteUnsupported": false } }
```

#### 7a.38c SimulationReset

Resets the running simulation to its start state - the same reset as the Reset
button (`sim.reset`) - when the boolean PLC output `SignalReset` rises. The reset
runs after the current simulation tick; several requests in one tick are one
reset. Only a genuine edge counts: the level read when the slot is wired, a
re-applied level after a reset or reconnect, and the first value of an interface
that is not synchronised again move the edge base without triggering. After every
reset - whatever triggered it - the signal must have been observed low before the
next rising edge counts, and `MinInterval` (wall clock) must have passed. Works in
every connection mode. `SignalResetDone` pulses true for `DonePulseTime` simulation
seconds after every completed reset in this viewer, whatever triggered it and
whether this component requested it. Every instance registered at completion
pulses, including instances in placed assets and those added during the reset;
removed instances do not. An open pulse restarts. It means "the viewer
reset ran", not that a controller restarted.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalReset` | ComponentReference | - | Bool signal whose rising edge resets the simulation once. No default; an unbound slot never requests a reset. |
| `SignalResetDone` | ComponentReference | - | Bool signal written true for DonePulseTime after every completed reset in this viewer, whatever triggered it. No default; empty writes nothing. |
| `MinInterval` | number | 1 | Minimum wall-clock time between two signal-triggered resets, in seconds. Guards against a reset loop. |
| `DonePulseTime` | number | 0.2 | Length of the SignalResetDone pulse in simulation seconds. |

```json
{ "SimulationReset": { "SignalReset": { "type": "ComponentReference", "address": "#a1", "componentType": "PLCOutputBool" }, "SignalResetDone": { "type": "ComponentReference", "address": "#a2", "componentType": "PLCInputBool" }, "MinInterval": 1, "DonePulseTime": 0.2 } }
```

#### 7a.39 MachiningVolume

Workpiece with real-time CSG material removal. The material is an SDF voxel grid
(never the display mesh); every listed `MachiningTool` subtracts its swept volume
from that grid once per tick (`result = max(workpiece, -sweptTool)`), and the
changed 16^3 chunks are re-tessellated into per-chunk meshes. Tools are applied
**in list order** — the order is part of the result. Requires the machining
provider (the `rv_csg` WASM kernel); without it the authored mesh stays untouched
and nothing is machined.

| Field | Type | Default | Description |
|---|---|---|---|
| `gridResolution` | Vector3 | {"x":64,"y":64,"z":64} | Voxel lattice resolution including one padding voxel per side; clamped to 4..256 per axis. |
| `workpieceSize` | Vector3 | {"x":200,"y":100,"z":200} | Stock dimensions in millimeters (an extent, so no coordinate flip). Ignored for `Shape: Mesh`. |
| `Shape` | enum(Box, Cylinder, Mesh) | "Box" | Starting stock shape. `Mesh` voxelizes the node's own render geometry (WYSIWYG). |
| `CylinderAxis` | enum(X, Y, Z) | "X" | Axis a cylinder workpiece lies along (X or Z lying, Y upright). |
| `Tools` | ComponentReference[] | [] | MachiningTool references cutting this volume, in subtraction order. |
| `ToolGroup` | string | "" | Optional group name; every MachiningTool carrying it is registered in addition to `Tools`. Unset value: `""`. |
| `SweepToolMotion` | boolean | true | Subtract the swept volume between two ticks so fast feed cuts a continuous groove. |
| `MaxSweepSubsteps` | number | 16 | Upper bound of tool poses sampled per tick along the motion path, per tool. |
| `Meshing` | enum(MarchingCubes, DualContouring) | "MarchingCubes" | Surface extraction algorithm. |
| `CreaseAngle` | number | 35 | Hard-edge threshold in degrees; 0 disables crease splitting. Unset value: `0`. |
| `GenerateUVs` | boolean | true | Generate triplanar UV coordinates for the machined chunk meshes. |
| `StatisticsInterval` | number | 0.25 | Seconds between material-remaining refreshes. |
| `UpdateCollider` | boolean | false | Unity-only; a web runtime does not rebuild physics colliders for machined chunks. |
| `SignalSpindleOn` | ComponentReference | - | Spindle running; material is only removed while true. Unbound = always cutting. |
| `SignalReset` | ComponentReference | - | Rising edge resets the workpiece to its original state and discards queued cuts. |
| `SignalMachiningActive` | ComponentReference | - | Written by the runtime: true while cuts or mesh rebuilds are outstanding (momentary, not latched). |

```json
{
  "MachiningVolume": {
    "gridResolution": { "x": 64, "y": 64, "z": 64 },
    "workpieceSize": { "x": 200, "y": 100, "z": 200 },
    "Shape": "Box",
    "Tools": [{ "path": "CNC/Spindle/Mill" }],
    "SignalSpindleOn": { "path": "CNC/Signals/SpindleOn" }
  }
}
```

#### 7a.40 MachiningTool

Cutter geometry for CSG material removal, evaluated as an analytic signed
distance function. Pure data: the node's world pose per tick decides where it
cuts, and a `MachiningVolume` must list it (or its group) for it to have any
effect at all.

| Field | Type | Default | Description |
|---|---|---|---|
| `Shape` | enum(Sphere, Cylinder, BallNose, Torus, ConicalEnd) | "Cylinder" | Cutter shape. |
| `ToolDiameter` | number | 10 | Cutter diameter in millimeters. |
| `ToolLength` | number | 50 | Cutter length/height in millimeters (cylindrical shapes). |
| `CornerRadius` | number | 2 | Corner radius in millimeters, used by BallNose and Torus. |
| `TaperAngleDeg` | number | 15 | Taper half-angle in degrees, used by ConicalEnd. |

```json
{ "MachiningTool": { "Shape": "BallNose", "ToolDiameter": 6, "ToolLength": 40 } }
```

#### 7a.41 KinematicMechanism

Container and constraint solver for a closed or open **rigid-body** kinematic
chain built from `KinematicJoint` components. Note the naming carefully: this is
NOT the `Kinematic` component of Section 7d, which is a hierarchy
re-structuring directive for the older axis-group system. A *mechanism* solves a
joint GRAPH — a spanning tree of one-DOF joints plus loop-closure constraints
plus free bodies for links the tree cannot reach.

The mechanism collects every `KinematicJoint` in its own subtree. Joints with a
`DrivenBy` Drive are boundary conditions; every remaining generalized coordinate
is solved once per fixed update by a bounded damped Newton-Raphson iteration.
`Converged`, `ResidualError` and `SolveTimeMs` are written BY the solver and are
diagnosis outputs, never inputs.

| Field | Type | Default | Description |
|---|---|---|---|
| `SolverIterations` | number | 4 | Fixed number of damped Newton-Raphson iterations per tick; constant for determinism. |
| `Damping` | number | 0.01 | Damped-least-squares factor guarding against Jacobian singularities. |
| `Tolerance` | number | 0.001 | Normalized constraint residual tolerance in millimeters for the `Converged` flag. |
| `SignalConverged` | ComponentReference | - | Optional `PLCOutputBool` mirroring `Converged`. |
| `LiveForces` | boolean | false | Live axis forces (plan-2281): the inverse dynamics runs every fixed step in normal operation, the force-reporting joints publish their axial force to `ForceSignal`, `DriveTrain`s their motor torque, and the left bar shows the *Axis forces* panel. Off = nothing is computed and no icon appears. |
| `ForceWindow` | number | 30 | Rolling window of the *Axis forces* panel in seconds (5 to 600); peak and RMS refer to it. |
| `ForceSampleRate` | number | 20 | Evaluations per second of the live axis forces and of the force signal writes, in Hz (1 to 60). |
| `Converged` | boolean | true | Read-only: true when the last solve met `Tolerance`. |
| `ResidualError` | number | 0 | Read-only: max normalized constraint residual of the last solve, in millimeters. |
| `SolveTimeMs` | number | 0 | Read-only: wall-clock duration of the last solve. |

```json
{ "KinematicMechanism": { "SolverIterations": 4, "Damping": 0.01, "Tolerance": 0.001 } }
```

#### 7a.42 KinematicJoint

One declarative constraint edge of a `KinematicMechanism`. Purely kinematic — it
never applies forces. Body A and Body B are explicit node references rather than
a parent relation, which is what makes closed loops expressible at all: a
four-bar coupler satisfies two joints simultaneously and cannot be a hierarchy
child of both.

**`BodyA` carries a normative absence rule.** A MISSING `BodyA` key means the
joint is anchored against world/static space — that is the authored world
anchor, and it is exactly how a null reference serializes (null fields are
omitted entirely). A `BodyA` key that IS present but does not resolve is an
error, never a world anchor. Consumers MUST keep the two cases apart.

Only `Revolute` and `Prismatic` have a single scalar value, so only they can be
spanning-tree edges and only they support limits; `Spherical` and `Universal`
are always loop-closure constraints.

| Field | Type | Default | Description |
|---|---|---|---|
| `JointType` | enum(Revolute, Prismatic, Spherical, Universal) | "Revolute" | Constraint kind enforced between the two links. |
| `BodyA` | ComponentReference | - | First link. ABSENT = anchored against world/static space (see the rule above). |
| `BodyB` | ComponentReference | - | Second link. Required — a joint always needs a moving link on this side. |
| `AnchorA` | Vector3 | - | Anchor point in Body A local space, in millimeters. |
| `AnchorB` | Vector3 | - | Anchor point in Body B local space, in millimeters; should coincide with `AnchorA` in world space. |
| `AxisA` | Vector3 | - | Joint axis in Body A local space (Revolute, Prismatic, Universal); unused by Spherical. |
| `SecondaryAxisB` | Vector3 | - | Second joint axis in Body B local space (Universal / cardan only). |
| `UseLimits` | boolean | false | Clamp the joint value between `LowerLimit` and `UpperLimit`. |
| `LowerLimit` | number | -180 | Lower limit in degrees (Revolute) or millimeters (Prismatic). |
| `UpperLimit` | number | 180 | Upper limit in degrees (Revolute) or millimeters (Prismatic). |
| `DrivenBy` | ComponentReference | - | Drive that actively controls this joint value; ABSENT = passive joint solved by the mechanism. |
| `CurrentValue` | number | 0 | Read-only: current joint value in degrees or millimeters, written by the solver. |
| `FromNodeTransform` | boolean | false | Anchors and axes come from the joint node's own world transform on every load (node position = anchor, node +Z = primary axis, node +X = the Universal's secondary axis); set by the mechanism authoring when no anchors are given. |
| `ForceRole` | enum(Auto, ForceCarrying, None) | "Auto" | Live axis forces (plan-2281). `Auto`: a driven joint reports its own drive force. `ForceCarrying`: the joint reports the axial force (Prismatic, N) or torque (Revolute, N·m) it carries, mapped from the driven joints by virtual work — only Prismatic and Revolute, and the mechanism needs exactly as many force-carrying joints as driven ones. `None`: never reported. |
| `ForceSignal` | ComponentReference | - | Optional `PLCInputFloat` receiving the live axial force (N) or torque (N·m) while the mechanism's `LiveForces` is on. |

```json
{ "KinematicJoint": { "JointType": "Revolute", "BodyB": { "type": "ComponentReference", "path": "Machine/Arm", "componentType": "UnityEngine.Transform" }, "AnchorA": { "x": 0, "y": 0, "z": 0 }, "AxisA": { "x": 0, "y": 0, "z": 1 } } }
```

#### 7a.43 KinematicTarget

Inverse-mode companion of `KinematicMechanism`: drives the mechanism's actively
driven joints so that `TargetLink` follows this node's own Cartesian world
position.

Position only, deliberately no orientation constraint — the parallel platforms
this primarily serves (Delta above all) have no independent orientation degree
of freedom, so an orientation residual would over-constrain a solve that
position alone already determines.

| Field | Type | Default | Description |
|---|---|---|---|
| `Mechanism` | ComponentReference | - | The `KinematicMechanism` whose driven joints are solved for this target. |
| `TargetLink` | ComponentReference | - | The mechanism's own link (e.g. a Delta platform) that should track this node. |
| `TrackingActive` | boolean | false | While true an inverse solve runs each tick and takes over the mechanism's Drives. |
| `Reachable` | boolean | true | Read-only: false when the target lies outside the workspace or a limit was hit; the mechanism still moves to the closest achievable pose. |

```json
{ "KinematicTarget": { "TrackingActive": true } }
```

#### 7a.44 MechanismBody

Rigid-body mass properties of ONE link of a `KinematicMechanism`, consumed by the
inverse-dynamics force analysis (drive sizing and joint reaction loads). Place it
on a link node.

Mass, centre of mass and the inertia tensor are computed from the geometry the
link **owns** — its own subtree minus the subtree of any other link of the same
mechanism, because links need not be nested and "everything below me" would
otherwise count a child link's mass twice. The computed values are not stored in
the document: a cached number goes stale the moment the geometry changes, and a
stale mass is a wrong drive size with no warning attached. Only the density and
the optional overrides are authored.

A link **without** this component switches the force analysis off for its whole
mechanism (with a warning naming the link). The kinematic solve is unaffected —
a missing mass is an analysis gap, not a broken mechanism.

Distinct from `JTData.Mass`, which is read-only CAD provenance whose unit is not
recorded in the file; it is offered as a suggestion in the editor and never
applied automatically.

| Field | Type | Default | Description |
|---|---|---|---|
| `DensityPreset` | enum(steel, stainless, aluminum, pa, pom, custom) | "steel" | Material preset the density comes from. Choose `custom` to enter `DensityKgM3` directly. |
| `DensityKgM3` | number | 7850 | Effective density in kilograms per cubic metre, applied to the computed volume. Follows `DensityPreset` unless that is `custom`. |
| `MassOverrideKg` | number | - | Optional: replaces the computed mass, in kilograms. The inertia tensor is scaled with it, so the part keeps its shape and only its density is corrected. |
| `ComOverrideLocalMm` | Vector3 | - | Optional: replaces the computed centre of mass, in the link's local space, in millimeters. |
| `InertiaOverrideLocalKgMm2` | number[] | - | Optional (plan-501): `[Ixx, Iyy, Izz, Ixy, Ixz, Iyz]` about the centre of mass, link-local axes, kg·mm². Replaces the computed tensor after the mass override scaled it. An invalid value (not 6 finite numbers, not positive definite) is a hard finding — the link is withheld from the force analysis, never silently replaced by the computed tensor. |
| `MassSource` | string | "mesh" | Read-only diagnosis: `mesh`, `convex-hull`, `bounds`, `override` or `none`. |

```json
{ "MechanismBody": { "DensityPreset": "aluminum", "DensityKgM3": 2700 } }
```

A `MassOverrideKg` of exactly `0` pins a massless link (a virtual axis link): it is a valid mass for
the force analysis, unlike a missing or degraded computed mass (plan-2281).

#### 7a.44b DriveTrain

Datasheet values of the motor and transmission behind ONE force-reporting `KinematicJoint`
(plan-2281). Place it on the joint's node. With the mechanism's `LiveForces` on, the joint's axial
force `F` (or torque `τ`) becomes the motor torque:

- Prismatic (`FeedPerRevolution` = p > 0): `M = F·p/(2π·i·η)` while motoring (`F·v ≥ 0`),
  `F·p·η/(2π·i)` while braking; motor acceleration `α = a·2π·i/p`.
- Revolute (`FeedPerRevolution` = 0): `M = τ/(i·η)` motoring, `τ·η/i` braking; `α = α_joint·i`.

Plus `(MotorInertia + GearInertia)·α`. A Prismatic joint with feed 0, a Revolute joint with a feed,
or a `DriveTrain` on a joint that reports no force is a finding and yields no motor torque.

| Field | Type | Default | Description |
|---|---|---|---|
| `FeedPerRevolution` | number | 0 | Travel per revolution of the gearbox output in millimeters (belt: pulley circumference, screw: lead); 0 = rotary joint. |
| `GearRatio` | number | 1 | Gear ratio i = motor speed / output speed. |
| `Efficiency` | number | 0.9 | Overall transmission efficiency, 0.1 to 1. |
| `MotorInertia` | number | 0 | Rotor inertia in kg·mm² (datasheet kg·cm² × 100). |
| `GearInertia` | number | 0 | Gearbox/transmission inertia referred to the motor shaft, kg·mm². |
| `RatedTorque` | number | 0 | Rated motor torque in N·m (reference line in the panel); 0 = not given. Unset value: `0`. |
| `PeakTorque` | number | 0 | Peak motor torque in N·m (reference line in the panel); 0 = not given. Unset value: `0`. |
| `MotorTorqueSignal` | ComponentReference | - | Optional `PLCInputFloat` receiving the live motor torque in N·m. |
| `DataSource` | string | "" | Where the values come from (datasheet, page). Empty = no source. Unset value: `""`. |
| `Verified` | boolean | false | Values checked against `DataSource`; can only be set with a `DataSource`. Unverified motor torques are flagged in the panel. |
| `MaxMotorSpeed` | number | 0 | Maximum permitted motor speed in rpm; 0 = not specified (criterion unknown). Unset value: `0`. |
| `RatedMotorSpeed` | number | 0 | Rated motor speed in rpm, reference only, not a sizing criterion; 0 = not specified. Unset value: `0`. |
| `GearRatedTorque` | number | 0 | Continuous gearbox output torque in N·m; 0 = not specified (criterion unknown). Unset value: `0`. |
| `GearPeakTorque` | number | 0 | Peak gearbox output torque in N·m; 0 = not specified (criterion unknown). Unset value: `0`. |
| `GearMaxInputSpeed` | number | 0 | Maximum gearbox input speed in rpm; 0 = not specified (criterion unknown). Unset value: `0`. |
| `MaxInertiaRatio` | number | 0 | Maximum permitted load to motor inertia ratio (dimensionless), advisory only; 0 = not specified. Unset value: `0`. |

```json
{ "DriveTrain": { "FeedPerRevolution": 66, "GearRatio": 1, "Efficiency": 0.9, "MotorInertia": 10, "RatedTorque": 0.5, "PeakTorque": 1.9, "DataSource": "", "Verified": false } }
```

#### 7a.44c DriveSizing

Sizing verdict over all `DriveTrain`s of one mechanism: the required motor and gearbox torques
(multiplied by `SafetyFactor`) are compared with the datasheet limits of each `DriveTrain`. A
criterion whose limit is 0 is unknown and yields no verdict for that criterion. Place it next to
the mechanism's other analysis components. `Verdict`, `WorstAxis`, `WorstMargin` and `ValidCycles`
are read only results.

| Field | Type | Default | Description |
|---|---|---|---|
| `SafetyFactor` | number | 1.2 | Safety factor on the required torques, 1 to 3. |
| `Window` | enum(Session, LastCycle) | "Session" | Which figures the Axis forces panel shows: worst case of the session or of the last cycle. |
| `CycleSignal` | ComponentReference | - | Signal slot, PLC output: a rising edge marks the boundary of one machine cycle. |
| `MinValidSampleRatio` | number | 0.99 | Minimum share of valid samples per drive, 0.5 to 1; below it the verdict stays incomplete. |
| `Verdict` | enum(pass, fail, incomplete, none) | "none" | Overall verdict, read only: pass, fail, incomplete or none. |
| `WorstAxis` | string | "" | Name of the drive with the smallest margin, read only. |
| `WorstMargin` | number | 0 | Smallest margin of any criterion in percent, read only; negative = limit exceeded. |
| `ValidCycles` | integer | 0 | Number of complete valid cycles measured in the session, read only. |

```json
{ "DriveSizing": { "SafetyFactor": 1.2, "Window": "Session", "MinValidSampleRatio": 0.99 } }
```

#### 7a.44d PackPattern

A grid of part slots (columns x rows x layers) for palletizing and packing. A PLC walks the
slots with `SlotIndex` and reads the active slot pose from `SlotX`/`SlotY`/`SlotZ`/`SlotC`. All
lengths are in mm and all vectors use the Unity convention (X is negated once when read into the
viewer, see Section 3).

| Field | Type | Default | Description |
|---|---|---|---|
| `Columns` | integer | 4 | Number of columns per row, integer 1 to 50. |
| `Rows` | integer | 3 | Number of rows per layer, integer 1 to 50. |
| `Layers` | integer | 1 | Number of layers, integer 1 to 50. |
| `SlotOffset` | Vector3 | {"x":0,"y":0,"z":0} | Position of slot 0 in the node's own frame in mm. |
| `ColumnStep` | Vector3 | {"x":75,"y":0,"z":0} | Step from one column to the next in mm (part size plus clearance). |
| `RowStep` | Vector3 | {"x":0,"y":0,"z":190} | Step from one row to the next in mm (part size plus clearance). |
| `LayerStep` | Vector3 | {"x":0,"y":30,"z":0} | Step from one layer to the next in mm, usually the part height. |
| `SlotRotation` | number | 90 | Yaw of the part in every slot in degrees around the node's up axis. |
| `FillOrder` | enum(RowMajor, ColumnMajor, Serpentine) | "RowMajor" | How SlotIndex runs through the grid. |
| `Reference` | ComponentReference | null | Node whose frame the SlotX/SlotY/SlotZ/SlotC values are expressed in. |
| `ActiveSlotTarget` | ComponentReference | null | GripTarget node moved to the active slot pose. |
| `CarrierSensor` | ComponentReference | null | Optional Sensor at the filling position; the MU it detects is the carrier. |
| `SlotIndex` | ComponentReference | - | Signal slot, PLC output: zero-based index of the active slot. |
| `SlotX` | ComponentReference | - | Signal slot, PLC input: X of the active slot in the Reference frame in mm. |
| `SlotY` | ComponentReference | - | Signal slot, PLC input: Y of the active slot in the Reference frame in mm. |
| `SlotZ` | ComponentReference | - | Signal slot, PLC input: Z of the active slot in the Reference frame in mm. |
| `SlotC` | ComponentReference | - | Signal slot, PLC input: yaw of the active slot in the Reference frame in degrees, -180 to 180. |
| `SlotCount` | ComponentReference | - | Signal slot, PLC input: number of slots, Columns x Rows x Layers. |
| `FilledCount` | ComponentReference | - | Signal slot, PLC input: number of parts loaded on the carrier, 0 without a carrier. |
| `Full` | ComponentReference | - | Signal slot, PLC input: true when FilledCount has reached SlotCount. |
| `ShowPreview` | boolean | true | Shows the slot frames as a transient overlay; never saved into the file. |

```json
{ "PackPattern": { "Columns": 4, "Rows": 3, "Layers": 1, "FillOrder": "RowMajor", "ShowPreview": true } }
```

#### 7a.44e PLCTest

An isolated Structured Text test with its own signal store, virtual motion and clock. The
optional `Target` references a PLCProgram. `T_Done` and `T_Fail` must be BOOL;
`T_FailId` and `T_Asserts` must be integer types. A pass requires at least one assertion.
Result fields are transient, read-only runtime values.
`FailMessages` supplies optional failure texts by non-negative integer `T_FailId`; for example, `12=Axis did not reach its target` associates a message with failure 12.

| Field | Type | Default | Description |
|---|---|---|---|
| `Code` | string | "" | Test source; editable, no bounds or unit. |
| `Target` | ComponentReference | - | Optional PLCProgram reference; editable, no bounds or unit. |
| `MaxScans` | integer | 10000 | Scan count limit, floored and clamped to 1 to 1000000; editable, unit: scans. |
| `ScanTime` | number | 10 | Virtual time per scan, 1 to 1000 ms; editable. |
| `FailMessages` | string | "" | Optional failure texts, one line per failure id as <FailId>=<Text>; blank lines and lines starting with # are ignored; editable, no unit. |
| `LastResult` | enum(none, pass, fail, error) | "none" | Last verdict; read only, no unit. |
| `LastFailId` | integer | 0 | Last failure identifier; read only, no bounds or unit. |
| `LastScans` | integer | 0 | Last executed scan count; read only, unit: scans, at most MaxScans. |

#### 7a.45 SceneButtonBase

Click/hover state machine of a 3D scene button. It sits on the node that carries
the collider (in Unity the node whose `OnMouseDown` fires) and drives the
`SceneButtonMoveable` cap referenced by `moveable`. A wrapper component
(`PushButton3D`, `EmergencyButton3D`, `HandleSwitch3D`) supplies the PLC signal
and, for push buttons, overrides `isToggle` / `simpleClickTime` / `autoLight`.
The field names keep the Unity camelCase spelling.

| Field | Type | Default | Description |
|---|---|---|---|
| `moveable` | ComponentReference | null | The `SceneButtonMoveable` cap this state machine animates and lights. |
| `autoLight` | boolean | true | Light follows the button's own active state; a wrapper clears it when a `lightSignal` drives the light instead. |
| `isToggle` | boolean | false | Button latches on click instead of releasing after `simpleClickTime`. |
| `simpleClickTime` | number | 0.5 | Hold time in seconds of a momentary click before the button releases again. |

```json
{ "SceneButtonBase": { "moveable": { "type": "ComponentReference", "path": "Cell/Button/Cap", "componentType": "SceneButtonMoveable" }, "autoLight": true, "isToggle": false, "simpleClickTime": 0.3 } }
```

#### 7a.46 SceneButtonMoveable

Animated cap of a 3D scene button: the pressed / rotated offset along `axis`
plus the lit and unlit material state. Consumers animate the cap towards its
offset target with an exponential approach at `moveSpeed` per second, and must
keep the cap mesh out of static batching — it moves and swaps material at
runtime. `baseMaterial` / `activeMaterial` are Unity material DESCRIPTORS, not
material data: equal names mean the button has no light, only movement.

| Field | Type | Default | Description |
|---|---|---|---|
| `axis` | Vector3 | {"x":0,"y":0,"z":1} | Local movement axis of the cap: translation direction, or rotation axis when `angularMovement` is set. |
| `moveSpeed` | number | 30 | Exponential approach rate of the cap towards its offset target, per second. |
| `hoverOffset` | number | 0.1 | Extra offset while the pointer hovers the button, in metres, or degrees when `angularMovement` is set. |
| `activeOffset` | number | 0.05 | Offset the cap holds while the button is active, in metres, or degrees when `angularMovement` is set. |
| `mirrorHoverOffset` | boolean | false | Invert the hover offset while the button is active, for handle switches that flip the other way. |
| `angularMovement` | boolean | false | Rotate the cap around `axis` by the offset in degrees instead of translating it. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `baseMaterial` | object | Unity material descriptor `{name, assetPath, shader}` of the unlit state; only `name` is interpreted. |
| `activeMaterial` | object | Unity material descriptor `{name, assetPath, shader}` of the lit state; only `name` is interpreted. |
| `renderer` | object | Unity `MeshRenderer` reference of the cap; consumers find the mesh by traversing the node instead. |
| `currentOffset` | number | Unity runtime state; consumers keep their own animation state. |

```json
{ "SceneButtonMoveable": { "axis": { "x": 0, "y": 0, "z": 1 }, "moveSpeed": 30, "hoverOffset": 0.002, "activeOffset": -0.007, "mirrorHoverOffset": false, "angularMovement": false } }
```

#### 7a.47 PushButton3D

Add `PushButton3D` on a cap in the WEB editor to create the base and moveable on that node in one edit. The base references the cap and the moveable owns its travel and material. Optional `buttonPropsJson` on `editor.addComponent` supplies settings for the generated `SceneButtonMoveable` and `SceneButtonBase`. The cap starts with 3 mm travel along negative local Z and zero hover offset. Caps without Unity descriptors derive the lit state from the mesh colour.

3D push button. A click writes `stateSignal` (a PLC INPUT — the operator drives
it) either momentarily for `timer` seconds or latching when `toggle` is set. The
cap light follows `lightSignal` when one is wired, otherwise the button's own
state.

| Field | Type | Default | Description |
|---|---|---|---|
| `stateSignal` | ComponentReference | null | Boolean PLC input signal written by the operator click. |
| `lightSignal` | ComponentReference | null | Boolean PLC output signal driving the button light; unset means the light follows the button state. |
| `label` | string | "" | Button caption. Rendered where the model carries a text mesh, otherwise informational. |
| `timer` | number | 0.5 | Hold time in seconds of a momentary click; ignored when `toggle` is set. |
| `toggle` | boolean | false | Button latches on click instead of releasing after `timer`. |
| `activeOnStart` | boolean | false | Button clicks itself once when the scene is ready. |

```json
{ "PushButton3D": { "stateSignal": { "type": "ComponentReference", "path": "PLC/StartButton", "componentType": "PLCInputBool" }, "label": "Start", "timer": 0.3, "toggle": false, "activeOnStart": false } }
```

#### 7a.48 EmergencyButton3D

3D emergency-stop button: a latching mushroom head writing `stateSignal`. A
virtual emergency stop is a comfort trigger and a status display — never a
substitute for a hard-wired safety function.

| Field | Type | Default | Description |
|---|---|---|---|
| `stateSignal` | ComponentReference | - | Boolean PLC input signal written by the operator click. |
| `activeOnStart` | boolean | false | Button clicks itself once when the scene is ready. |
| `NormallyClosed` | boolean | false | If true the signal is true while the button is released (OK) and false while it is pressed, like a normally-closed emergency-stop contact. |

With `NormallyClosed` the released (OK) value is written when the scene starts,
so a PLC sees "no emergency stop" without a first click; the pressed / released
visuals are unchanged.

```json
{ "EmergencyButton3D": { "stateSignal": { "type": "ComponentReference", "path": "PLC/Emergency", "componentType": "PLCInputBool" }, "activeOnStart": false } }
```

#### 7a.49 HandleSwitch3D

3D handle switch: a latching lever writing `stateSignal`.

| Field | Type | Default | Description |
|---|---|---|---|
| `stateSignal` | ComponentReference | - | Boolean PLC input signal written by the operator click. |
| `activeOnStart` | boolean | false | Switch clicks itself once when the scene is ready. |

```json
{ "HandleSwitch3D": { "stateSignal": { "type": "ComponentReference", "path": "PLC/OnSwitch", "componentType": "PLCInputBool" }, "activeOnStart": true } }
```

#### 7a.50 Chain

Continuous chain transport — N identical elements riding a spline, all moved by
one `Drive` (chain conveyors, bucket elevators, overhead power-and-free lines).
The curve is **baked at export time**: `Spline.samples` is an arc-length
equidistant table of position, tangent and up vector, so a reader interpolates
instead of re-implementing Unity's spline mathematics, and the frames come from
Unity rather than from a reader-side parallel transport.

The reader builds the elements itself: it clones the `ChainElement` template
`NumberOfElements` times and drops any pre-existing child named
`<NameChainElement>_<n>` first, so a scene exported with Unity's edit-mode
preview does not deliver a second, stale set. Element `i` sits at
`StartPosition + i * delta`, where `delta` is `Length / NumberOfElements` while
`CalculatedDeltaPosition` is set and `DeltaPosition` otherwise.

Positions and lengths are **millimetres**; `Spline.length` and `Spline.samples`
are **metres in the chain node's local frame** (glTF convention). The position
of an element is `drivePosition + start + OffsetToDrivePosition`, converted to an
arc-length fraction over `ScaledOnFixedLength ? FixedLength : Length` — wrapping
by modulo on OPEN and closed splines alike, with the negative branch
`1 - |p| / length` (Unity `ChainElement.SetPosition()`, reproduced verbatim).
A missing `Spline` block, fewer than two samples, or an unresolvable
`ChainElement` makes the component inert with a warning; an unresolvable
`ConnectedDrive` places the elements but never moves them.

| Field | Type | Default | Description |
|---|---|---|---|
| `ConnectedDrive` | ComponentReference | - | Drive that moves the whole chain; unresolvable places the elements at their start positions without motion. |
| `chainOrientation` | enum(Horizontal, Vertical) | "Horizontal" | Vertical applies Unity's tangent-side flip of the element up vector. |
| `NumberOfElements` | number | 0 | Number of elements built from the template; 0 builds nothing. |
| `StartPosition` | number | 0 | Position of the first element along the chain, in millimeters. |
| `CalculatedDeltaPosition` | boolean | true | Derive the spacing from chain length divided by `NumberOfElements` instead of using `DeltaPosition`. |
| `DeltaPosition` | number | 0 | Manual spacing between two elements in millimeters; ignored while `CalculatedDeltaPosition` is set. |
| `ScaledOnFixedLength` | boolean | false | Scale the position fraction over `FixedLength` while the sample table stays tied to the real arc length. |
| `FixedLength` | number | 1500 | The length in millimeters the fraction is scaled over while `ScaledOnFixedLength` is set. |
| `ChainElement` | ComponentReference | - | The element template node (wire `componentType` `UnityEngine.Transform`); unresolvable makes the chain inert. |
| `NameChainElement` | string | "" | Base name of the generated elements; empty falls back to the template's node name. Unset value: `""`. |
| `Spline` | object | - | Baked curve `{ closed, length, samples }` — `samples` flat `[px,py,pz, tx,ty,tz, ux,uy,uz]` per sample, arc-length equidistant, chain-node local, metres. |

```json
{ "Chain": { "ConnectedDrive": { "type": "ComponentReference", "path": "Line/ChainDrive", "componentType": "realvirtual.Drive" }, "NumberOfElements": 24, "CalculatedDeltaPosition": true, "ChainElement": { "type": "ComponentReference", "path": "Line/Chain/Carrier", "componentType": "UnityEngine.Transform" }, "NameChainElement": "Carrier", "Spline": { "closed": true, "length": 6.4, "samples": [0, 0, 0, 0, 0, 1, 0, 1, 0] } } }
```

#### 7a.51 ChainElement

Per-element configuration of a `Chain`, authored on the element **template**
node. It carries no behaviour of its own in a reader: the owning `Chain` reads
these fields and poses every clone, mirroring Unity's batch update
(`UseBatchUpdate`, which disables the per-element drive subscription).

| Field | Type | Default | Description |
|---|---|---|---|
| `AlignWithChain` | boolean | true | Align the element with the chain tangent; off writes only the position and leaves the template rotation. |
| `AlignVector` | Vector3 | - | Additional up reference in Unity local coordinates; unused on the Unity-spline path, where the baked up vectors are authoritative. |
| `InitialPosition` | number | 0 | Initial position of the element along the chain in millimeters; set by the `Chain` for generated elements. |
| `OffsetToDrivePosition` | number | 0 | Position offset of every element relative to the drive position, in millimeters. |

```json
{ "ChainElement": { "AlignWithChain": true, "OffsetToDrivePosition": 0 } }
```

#### 7a.53 RibbonRoller

A roller an endless web runs over — paper, film, foil, textile, sheet coil. It is
purely geometric: a contact radius, a rotation axis and the side the web lies on.
The reader turns it at `omega = v / r`, so a small idler visibly spins faster than
a large one, which is the cheapest and most convincing motion cue a converting
machine has.

Every roller of one `RibbonPath` must have a **parallel axis** (2 deg tolerance).
That is what makes the path a planar two-circle tangent problem rather than a
3D spline fit, and it is the reason turn bars and angled web guides are out of
scope for this component. `RadiusMm = 0` measures the radius from the mesh bounds
in the plane perpendicular to `Axis`, in the node's OWN local frame, so a scaled
parent cannot distort it.

`RibbonSide` is the wrap orientation seen along `+Axis`: `Left` wraps
counter-clockwise, `Right` clockwise. Two neighbouring rollers with the SAME side
are joined by an outer tangent, two with DIFFERENT sides by a crossed one — which
is precisely how an S-wrap is authored.

| Field | Type | Default | Description |
|---|---|---|---|
| `RadiusMm` | number | 0 | Contact radius in millimeters; 0 measures it from the mesh bounds perpendicular to `Axis` in the node's own local frame. Unset value: `0`. |
| `Axis` | enum(X, Y, Z) | "X" | Local rotation axis of the roller and the common axis of the web path. |
| `RibbonSide` | enum(Auto, Left, Right) | "Auto" | Which side of the roller the web runs on. Leave it on `Auto`: for every normal machine `Auto` picks the short wrap, the only one a real web can take (on an end roller it means `Left`). Set `Left` or `Right` by hand only for an S-wrap or a wrap of more than 180 degrees. `Left` and `Right` are the turning sense seen along `+Axis` — `Left` counter-clockwise, `Right` clockwise. |
| `RotationDirection` | number | 1 | Deprecated and ignored. The resolved wrap and roller axis determine rotation automatically. |
| `SpinMode` | enum(Transform, Texture) | "Transform" | How the roller shows that it is turning. `Transform` turns the roller object. `Texture` leaves it standing still and scrolls the pattern on its barrel instead — the same at a glance, and free of per-frame work, which is worth having on a machine with many idlers. Only effective on a roller WITHOUT a drive. |
| `MantleMesh` | ComponentReference | - | Which part scrolls in `SpinMode: Texture` — normally the barrel. Leave it empty: the roller's own mesh is used, or the largest textured part under it outside a `Faces` node, so the end discs stay still. Wire `componentType` `UnityEngine.Transform` (the schema convention for a node reference). |
| `MantleMaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. Applied to the barrel only while `OverrideMaterials` is true. Unset value: `""`. |
| `FaceMaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. Applied to every renderer under a child named `Faces`, only while `OverrideMaterials` is true. Unset value: `""`. |
| `OverrideMaterials` | boolean | false | Overrides the CAD materials of `MantleMesh` (`MantleMaterialName`) and of every renderer under a `Faces` child (`FaceMaterialName`) at simulation start; restored at stop. An empty name leaves that part unchanged. |

**Driven or follower.** A roller is **driven** when a ROTATIONAL `Drive` sits on
the SAME node with an axis parallel or antiparallel to `Axis`. Its surface speed
`v = omega * pi / 180 * r * dot(driveAxis, rollerAxis) * contactSign` — with `omega` taken from
the drive POSITION difference of the tick, so it is signed for jog, `DriveTo`,
playback and `positionOverwrite` alike — is the web speed of its section. Every
other roller is a **follower** the path turns at `v / r * contactSign`. A linear drive, or one
whose axis is not parallel to the roller axis, warns once and leaves the roller a
follower. `contactSign` combines the resolved wrap side (including Auto) with the orientation of the roller axis relative to the path axis. The driven shaft remains controlled by its Drive; the winder controller uses the inverse of the same conversion. `RotationDirection` is ignored. Existing development models must have their shaft commands aligned with their contact direction; there is no version switch.

```json
{ "RibbonRoller": { "RadiusMm": 60, "Axis": "X", "RibbonSide": "Left", "SpinMode": "Transform" } }
```

#### 7a.54 RibbonWinder

An unwinder or rewinder at one END of a `RibbonPath`. It is a `RibbonRoller` whose
radius follows the wound length,

```
R(L) = sqrt(CoreRadiusMm^2 + L * RibbonThicknessMm / pi)
```

the standard integration-technology roll build-up written in radii. The length is
integrated and the radius derived from it (never the other way round), so a
rewinder run backwards returns exactly to its authored radius instead of drifting.

A `RibbonWinder` must be the **first or the last** entry of the path's `Rollers` list;
in the middle the path is inert with a warning. The growing roll is shown by
scaling the roll node radially in the two axes perpendicular to `Axis` — a CAD roll
needs no remodelling and no geometry is rebuilt per tick. The authored scale of
that node is remembered and restored on export, so a non-unit CAD scale survives a
round trip.

The roll node is **the winder node itself** whenever it carries geometry: the roll
IS the mesh, and its core is a `_Core` SIBLING, never a child — a child would scale
with the roll and the core would visibly grow. `RollMesh` exists for the two cases
that structure does not cover: an empty parent node with mesh children (the
plan-459 shape) and a separately modelled CAD roll. A winder with no geometry at
all gets a procedural cylinder, so it is never invisible.

`CoreRadiusMm` and `RibbonThicknessMm` must both be `> 0`; otherwise the winder is
inert with a warning and nothing in the scene ever sees a NaN. An empty unwinder
or a full rewinder stops every section and drive of the connected line and reports
an error. Brake faults and torn fabric use the same latched stop. Repair alone
never restarts the drives; simulation Reset clears the stop and restores the authored
roll supply. An initially empty rewinder can still collect fabric normally.

| Field | Type | Default | Description |
|---|---|---|---|
| `SpeedControl` | enum(None, LineSpeed, Dancer) | "None" | Hold web speed at the changing roll radius; Dancer adds position feedback. |
| `DancerGainPerMm` | number | 2 | Surface-speed trim in mm/s per millimeter of dancer error. |
| `MaxTrimPercent` | number | 20 | Maximum dancer trim as a percentage of line speed. |
| `RadiusMm` | number | 0 | Measured outer radius of the authored roll in millimeters; 0 measures it from the mesh bounds. Unset value: `0`. |
| `Axis` | enum(X, Y, Z) | "X" | Local winding axis; must be parallel to every other roller axis of the path. |
| `RibbonSide` | enum(Auto, Left, Right) | "Left" | Side the web leaves or enters the roll on, as the wrap orientation seen along `+Axis`. |
| `WrapDeg` | number | 0 | How far the web is shown wrapping the roll in degrees, BEFORE it reaches the running tangent on an unwinder and AFTER it leaves it on a rewinder, so the band starts and ends visibly on the roll surface instead of at the tangent point in mid-air. 0 = the plan-459/460 geometry, unchanged. The sweep is used as given and is NOT folded into `[0, 2pi)`, so a value above 360 really is more than one lap. Read only on a winder that is the first or last entry of a path. |
| `RotationDirection` | number | 1 | Deprecated and ignored. The resolved wrap and roller axis determine rotation automatically. |
| `SpinMode` | enum(Transform, Texture) | "Transform" | How the winder shows that it is turning; see `RibbonRoller.SpinMode`. A winder that carries a drive is always turned by it, so `Texture` only applies to a dragged reel. |
| `MantleMesh` | ComponentReference | - | Which part scrolls in `SpinMode: Texture`; see `RibbonRoller.MantleMesh`. Leave it empty to use the winder's own mesh. Wire `componentType` `UnityEngine.Transform` (the schema convention for a node reference). |
| `MantleMaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. Applied to the barrel only while `OverrideMaterials` is true. Unset value: `""`. |
| `FaceMaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. Applied to every renderer under a child named `Faces`, only while `OverrideMaterials` is true. Unset value: `""`. |
| `OverrideMaterials` | boolean | false | Overrides the CAD materials of `MantleMesh` (`MantleMaterialName`) and of every renderer under a `Faces` child (`FaceMaterialName`) at simulation start; restored at stop. An empty name leaves that part unchanged. |
| `CoreRadiusMm` | number | 76.2 | Radius of the bare core in millimeters; must be `> 0`. The default is the 3 inch core of the converting industry. |
| `RibbonThicknessMm` | number | 0.1 | Thickness of one wound layer in millimeters (the caliper). With the core radius it decides how fast the roll grows and shrinks. Must be the SAME value as `RibbonPath.RibbonThicknessMm` — it is the same material — and `> 0`. |
| `InitialWoundLengthMm` | number | -1 | How much material is on the roll at load and after a reset. `-1` = a full roll exactly as modelled (derived from the modelled outer radius), `0` = an empty core, any other value = that many millimeters on the roll. Unset value: `-1`. |
| `MaxDiameterMm` | number | 0 | Diameter in millimeters at which the roll counts as full and the group stops; 0 = no limit. Unset value: `0`. |
| `RollMesh` | ComponentReference | - | Which part grows and shrinks with the roll. Leave it empty: the winder object IS the roll and is scaled directly. Model the core as a SIBLING, never a child. Set it only for a separately modelled roll or a winder object without geometry of its own (which then gets a plain cylinder). Wire `componentType` `UnityEngine.Transform` (the schema convention for a node reference). |
| `DiameterMm` | ComponentReference | - | Signal carrying the current roll diameter in millimeters; written only on a change of more than 0.1 mm. |
| `WoundLengthMm` | ComponentReference | - | Signal carrying the currently wound web length in millimeters. |
| `Empty` | ComponentReference | - | Signal is true while the roll is down to its bare core; an empty winder stops its whole path group. |
| `Full` | ComponentReference | - | Signal is true once `MaxDiameterMm` is reached; a full winder stops its whole path group. |

```json
{ "RibbonWinder": { "CoreRadiusMm": 76.2, "RibbonThicknessMm": 0.1, "InitialWoundLengthMm": -1, "MaxDiameterMm": 800, "RollMesh": { "type": "ComponentReference", "path": "Slitter/Unwinder/Roll", "componentType": "UnityEngine.Transform" } } }
```

#### 7a.55 RibbonPath

One taut web running over an ordered, **OPEN** chain of rollers — from the first
entry of `Rollers` to the last, both usually winders. Nothing about the path
geometry is exported: the reader computes the tangents and wrap arcs from the
roller poses and radii itself, and rebuilds them only when a winder radius or a
roller transform actually changed. Plain motion costs a texture offset and one
rotation per roller.

By default the web is **taut**: the path is exactly the tangents plus the wrap
arcs. Lengths, radii and thicknesses are **millimeters**, speeds **millimeters
per second**; the only conversion to glTF metres happens where the band mesh is
written.

**Tension.** Setting `TensileStiffnessNPerMmWidth > 0` turns the taut web into a
strained one. The path is then partitioned into **zones** between consecutive
BOUNDARY rollers — the first roller, the last roller, every driven roller and the
dancer — and each zone carries one signed strain `eps`, integrated from the
standard span model of web handling,

```
L * d(eps)/dt = (v_B - v_A) + eps_in * v_A - eps * v_B
```

with `L` the mechanical length of the zone (its line segments plus the wrap arcs
of the idlers inside it, never the arcs at its own boundaries). A driven boundary
contributes its OWN surface speed, even where its section is led by a roller
further downstream — that difference is the only thing that ever builds tension.
An end roller WITHOUT a drive is dragged by the nearest driven roller in the
direction the web reaches it from (the first one downstream for the unwinder, the
first one upstream for the rewinder), and falls back to its section speed when
that side has none. Tension follows
from the strain as `T = K * w * eps`, and a slack zone (`eps < 0`) carries none —
its excess length `|eps| * L` visibly sags instead. `eps = 0` reproduces the taut
geometry exactly, and a stiffness of `0` never builds the partition at all, so a
document without tension is bit-identical to a pre-tension reader.

A dancer with `LoadN > 0` is a tension SETTER: it imposes `T = LoadN / Strands`
on both of its neighbouring zones algebraically and immediately, while its
carriage keeps following the speed difference alone. Tension is not supported on
slit paths (`SlitAtRoller` / `FullWidthMm`) in this revision — the strips share a
web before the cut and would have to share a strain; such a path reports it once
and runs untensioned.

A slitter is modelled as N `RibbonPath`s that share one unwinder (and the rollers up to the cutter, which is their `SlitAtRoller`). Paths sharing a
roller form ONE group, so an empty or full roll anywhere in the group stops every
strip in the same tick, and each winder's length is integrated exactly once.

**Where the cut is.** The slit sits at the **arrival** tangent point of
`SlitAtRoller` — where the web first touches the cutting roller, which is where
the blade sits. It is deliberately not the departure point: two strips cut at one
roller LEAVE it at different angles, because their next rollers differ, so a cut
at the departure point made the strip that draws the shared full-width web cover
an arc its sibling was already drawing in its own lane, and the two z-fought on
the roller. Cutting on arrival gives every strip the same slit sample, and each
of them draws only itself from there on.

That only holds because the band's samples sit on an **absolute** arc-length
grid: sample `i` at `i * 1000 / SamplesPerMeter` mm, with the last sample on the
path end and therefore a shorter final interval. A grid derived from the total
length instead would put the same physical point at different arc positions for
two strips that end at different rewinders, and the cut would drift by up to one
sample between them. Strips slit at one roller must share `SamplesPerMeter`.

Up to the cut the strips are ONE web, so their wrap **side** at every shared
roller must agree. With `RibbonSide: Auto` the side is resolved per PATH, and two
strips that leave the cutter in different directions can resolve a shared roller
differently — which would put the shared part on two different tangent lines. The
reader reports that once per document and keeps drawing; the fix is to move the
offending roller or to pin `RibbonSide` on the shared rollers.

**Sections.** Each `RibbonDancer` in `Rollers` splits the path into sections at its
own departure tangent point. A section runs at the surface speed of its **last**
driven roller in running direction (the pulling one); several driven rollers in one
section that differ by more than 1 % warn once, because slip is not simulated. A
section without a driven roller takes the next driven section in running direction,
and a trailing one the previous; a path with no driven roller at all stands still
with a warning. Each section scrolls its own band material, so the two sides of a
dancer visibly run at different speeds.

An unresolvable roller, a winder in the middle of the list, a roller axis
deviating by more than 2 deg, or two rollers whose circles admit no tangent all
make the path inert with a named warning; the rollers then simply stand still.

| Field | Type | Default | Description |
|---|---|---|---|
| `Rollers` | ComponentReference[] | - | Rollers in running order; first and last entry are the ends of the open path and are usually winders. |
| `ConnectedDrive` | ComponentReference | - | **Deprecated and ignored** since plan-460; kept so a plan-459 document still validates (`deprecated: true`, so the inspector hides the row while it is empty). The web is moved by rotational drives on the rollers instead. Loading a document that still sets it logs one warning. |
| `SpeedSource` | enum(Drive, RibbonWinder) | "Drive" | **Deprecated and ignored** since plan-460 (`deprecated: true`); see `ConnectedDrive`. The speed source is always the driven rollers of the path. |
| `RibbonWidthMm` | number | 500 | Width of the web in millimeters, extruded along the common roller axis. |
| `RibbonThicknessMm` | number | 0.1 | Thickness of the material in millimeters; half of it lifts the web off the roller surface so the two do not intersect. Must be the SAME value as `RibbonWinder.RibbonThicknessMm` on the winders of this path. |
| `TextureLengthMm` | number | 1000 | How much web one repetition of the surface pattern covers, in millimeters. It is what makes a running web look like it is running; a larger value gives a coarser pattern that appears to move more slowly. |
| `SamplesPerMeter` | number | 64 | How finely the web strip is subdivided, in points per meter of path. Raise it when a tight wrap looks angular, lower it on a very long run. Samples sit on an ABSOLUTE grid of one point every `1000 / SamplesPerMeter` mm, so strips slit at one roller must share the value to be cut at the same place. A path that outgrows its sample buffer has its density reduced automatically (with a console message); it is then on a coarser grid than its siblings and its cut moves by a fraction of a sample, which the reader reports naming both webs. |
| `Material` | ComponentReference | - | Optional LEGACY node reference. A NODE whose material the web copies — a printed pattern, a coloured film. It points at an object in the scene, not at a material asset; the web takes the first textured material found on it, copies ALL of its maps (colour, normal, roughness, …) and owns the copies, so scaling and scrolling the web never touches the donor part. `MaterialName` takes PRECEDENCE over it. Both empty = a plain paper-white surface with a pattern. Wire `componentType` `UnityEngine.Transform`. |
| `MaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. It takes precedence over `Material`. Unset value: `""`. |
| `SlitAtRoller` | ComponentReference | - | Optional inner roller (the cutter) at which the full web is slit into this strip. The cut sits where the web MEETS that roller (its **arrival** tangent point), which is where the blade is: full web (`FullWidthMm`, centred on the first roller) before it, this strip (`RibbonWidthMm`) in its own lane at the last roller's axial offset from it on. Every strip cut at the same roller therefore reports the same slit point. Only the first strip (by node path) of those slit at one roller draws the shared part. |
| `FullWidthMm` | number | 0 | Width of the full web before `SlitAtRoller`; 0 = not a slit strip. Unset value: `0`. |
| `BasisWeightGsm` | number | 20 | Basis weight in grams per square metre. It normalises the tension into a specific tenacity (N*m/kg) so two webs of different grammage become comparable. Display only — it changes no force. |
| `TensileStiffnessNPerMmWidth` | number | 0 | Secant tensile stiffness in MD, newtons per millimetre of width at 100 % strain, read off the strip tensile curve (EDANA/INDA NWSP 110.4) as a secant at the working point. **This is the switch for the whole tension model**: `0` (the default) means no tension, no strain, no sag, no colouring, and the web behaves exactly as it did before. `E*A` is deliberately not the input — the caliper of a nonwoven is compressible and not uniquely defined. |
| `MinStrainPercent` | number | 0 | Strain below which the web counts as SLACK, in percent. Raises an alarm and colours the web cyan; clamps nothing. |
| `MaxStrainPercent` | number | 2 | Strain above which the web counts as OVERSTRETCHED, in percent. Raises an alarm and colours the web magenta; clamps nothing. A working limit, not the breaking point. |
| `BreakForceNPer50mm` | number | 35 | MD strip tensile force at break, newtons per 50 mm of width — the number on the data sheet. Reaching the strain it implies sets `IsBroken` and FREEZES that zone's strain until a reset; it is the only threshold that clamps anything. `0` disables breaking. Unset value: `0`. |
| `TargetTensionNPerM` | number | 100 | Set-point tension per unit width in newtons per metre: the entry strain the unwinder pays out at, the start and reset value of every zone, and the centre of the tolerance band. 0.3 to 3.0 PLI covers 80 % of all webs (1 PLI = 175.1 N/m). |
| `ToleranceBandPercent` | number | 10 | Half-width of the good band around `TargetTensionNPerM`, in percent of it. Inside the band the web is not tinted at all, with a hard edge at the limit. |
| `EnableSag` | boolean | true | Whether a slack web visibly hangs through. Off leaves the geometry taut while strain, signals and colouring keep reporting the slackness. |
| `TensionColoring` | boolean | true | Whether the band is tinted by its tension state. Off leaves the material untouched and reports through signals and readout only. |
| `TintStrength` | number | 0.7 | How strongly the tint is mixed into the band material, 0 to 1. The good band is never tinted whatever this is. |
| `DeformationScale` | number | 1 | Visual exaggeration of the sag DEPTH only. At realistic strains the sag is a fraction of a millimetre; raising this makes it visible for a demonstration without touching tension, strain, signals or the band. |
| `ShowTensionLabels` | boolean | false | Whether the tension overlay is drawn: a readout per zone (N/m, PLI, strain, trend arrow) and, on a loaded dancer, a force arrow with the carriage travel bar. |
| `TensionN` | ComponentReference | - | Signal carrying the web tension of the LAST zone in newtons; written only on a real change. |
| `SpecificTensionNPerM` | ComponentReference | - | Signal carrying the tension of the LAST zone per unit width in newtons per metre — the regulated variable; written only on a change of more than 0.5 N/m. |
| `StrainPercent` | ComponentReference | - | Signal carrying the strain of the LAST zone in percent; written only on a change of more than 0.01 %. |
| `IsSlack` | ComponentReference | - | Signal is true while ANY zone is below `MinStrainPercent`. |
| `IsOverstretched` | ComponentReference | - | Signal is true while ANY zone is above `MaxStrainPercent`. |
| `IsBroken` | ComponentReference | - | Signal is true once ANY zone reached the break strain. That zone's strain is frozen from then on; only a simulation reset clears it. |

```json
{ "RibbonPath": { "Rollers": [ { "type": "ComponentReference", "path": "Slitter/Unwinder", "componentType": "UnityEngine.Transform" }, { "type": "ComponentReference", "path": "Slitter/Idler_01", "componentType": "UnityEngine.Transform" }, { "type": "ComponentReference", "path": "Slitter/Rewinder_A", "componentType": "UnityEngine.Transform" } ], "RibbonWidthMm": 500, "TextureLengthMm": 1000 } }
```

#### 7a.56 RibbonDancer

A dancer roller: a `RibbonRoller` that also **travels** along an axis and thereby
stores web. It is the component that lets two drives of one machine run at slightly
different surface speeds without the web going slack or tearing — the store takes
up the difference, and the PLC regulates on the carriage position.

The dancer splits its `RibbonPath` into an upstream and a downstream section at its
own departure tangent point, and integrates the difference of the two section
speeds:

```
L = L + (v_up - v_down) * dt          position = HomeMm + L / Strands
```

It is an **integrator with anti-windup**, not a spring: when the carriage is
clamped at a stop, `L` is recomputed from the clamped position, so a reversal takes
effect immediately instead of first running out a length the machine never had.

The limits are **directional and never stop a drive**. At `TravelMaxMm` only further
filling is prevented (`v_up` is held at `v_down`); at `TravelMinMm` only further
emptying (`v_down` is held at `v_up`). The web keeps running at the slower side and
the opposite delta always frees the carriage again — a symmetric stop would deadlock
at zero. Winder `Empty` / `Full`, by contrast, still stop every section of the group.

A jammed carriage stores no fabric and no longer imposes load-balanced tension.
Its roller can still rotate, but both contacts use one transport speed; a speed
mismatch therefore changes the span strain. A jam at matching speeds need not
tear the fabric. If the fabric does tear, the connected-line stop latches.

Exactly **one** dancer per path is supported; a second is ignored with a warning, and
so is a dancer at the first or last position of `Rollers` (it would have no section on
one side). A dancer shared by several strips is only legal when both of its
neighbouring sections resolve to the same driven roller for every strip — in practice,
when it sits before the slit; otherwise it is held at `HomeMm` for the whole group with
one warning.

| Field | Type | Default | Description |
|---|---|---|---|
| `ShowTravel` | boolean | false | Show carriage track, stops and position marker. |
| `ShowValues` | boolean | false | Show dancer force, tension and position readouts. |
| `RadiusMm` | number | 0 | Contact radius in millimeters; 0 measures it from the mesh bounds perpendicular to `Axis`. Unset value: `0`. |
| `Axis` | enum(X, Y, Z) | "X" | Local rotation axis; must be parallel to every other roller axis of the path. |
| `RibbonSide` | enum(Auto, Left, Right) | "Auto" | Which side of the dancer roller the web runs on. Leave it on `Auto`: the carriage moves, and `Auto` follows it by always picking the short wrap. `Left` / `Right` (the turning sense along `+Axis`) only for an S-wrap or a wrap over 180 degrees. |
| `RotationDirection` | number | 1 | Deprecated and ignored. The resolved wrap and roller axis determine rotation automatically. |
| `SpinMode` | enum(Transform, Texture) | "Transform" | How the dancer roller shows its rotation; see `RibbonRoller.SpinMode`. |
| `MantleMesh` | ComponentReference | - | Mesh scrolled in `SpinMode: Texture`; see `RibbonRoller.MantleMesh`. |
| `MantleMaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. Applied to the barrel only while `OverrideMaterials` is true. Unset value: `""`. |
| `FaceMaterialName` | string | "" | Name of a material of the ribbon material library (Unity: `Resources/realvirtual/RibbonMaterialLibrary`). In the browser the name is resolved against the materials of the LOADED document — exactly, then ignoring case, first match wins. Unity writes the library material into the exported GLB under exactly this name, so a document exported from Unity always resolves. Empty = not used. Applied to every renderer under a child named `Faces`, only while `OverrideMaterials` is true. Unset value: `""`. |
| `OverrideMaterials` | boolean | false | Overrides the CAD materials of `MantleMesh` (`MantleMaterialName`) and of every renderer under a `Faces` child (`FaceMaterialName`) at simulation start; restored at stop. An empty name leaves that part unchanged. |
| `TravelAxis` | enum(X, Y, Z) | "Y" | The direction the carriage runs in, in the frame of the object the dancer hangs under — the same axis letters as `RibbonRoller.Axis`. Place the dancer so that moving along the POSITIVE axis lengthens the web path. |
| `TravelMinMm` | number | -200 | Lower stop in millimeters relative to `HomeMm`; must be `<= 0`. Reaching it sets `AtMin`. |
| `TravelMaxMm` | number | 200 | Upper stop in millimeters relative to `HomeMm`; must be `>= 0`. Reaching it sets `AtMax`. |
| `HomeMm` | number | 0 | Rest position in millimeters along `TravelAxis`, relative to the authored node position; 0 starts and resets exactly where it was modelled. |
| `Strands` | number | 2 | How many runs of web pass through the carriage. `1` = a single pass over the roller, `2` (default) = the usual loop down to the carriage and back up. 1 mm of travel then stores `Strands` mm of web; must be at least 1. |
| `PositionMm` | ComponentReference | - | Signal carrying the carriage position in millimeters; written only on a change of more than 0.1 mm. This is the variable a tension controller regulates. |
| `AtMin` | ComponentReference | - | Signal is true while the carriage sits at `TravelMinMm` (the store is empty). |
| `AtMax` | ComponentReference | - | Signal is true while the carriage sits at `TravelMaxMm` (the store is full). |
| `LoadN` | number | 0 | Force the loaded carriage presses into the web, in newtons. The dancer as a tension SETTER: the force balance at the carriage gives `T = LoadN / Strands`, which becomes the tension of both neighbouring zones immediately and algebraically. The carriage POSITION keeps following the speed difference alone, so changing the load at equal speeds moves nothing. `0` is the purely kinematic dancer. Needs `RibbonPath.TensileStiffnessNPerMmWidth > 0` to have any effect. |
| `TensionN` | ComponentReference | - | Signal carrying the tension this dancer imposes, in newtons (`LoadN / Strands`); written only on a real change. |

```json
{ "RibbonDancer": { "Axis": "Z", "TravelAxis": "Y", "TravelMinMm": -150, "TravelMaxMm": 150, "Strands": 2, "PositionMm": { "type": "ComponentReference", "path": "Slitter/Signals/DancerPos", "componentType": "realvirtual.PLCInputFloat" } } }
```

#### 7a.57 TransportStopper

Box collider for contact stopping on accumulating linear transport surfaces. The collider follows its node and axis; lifting it clear releases the MU while the belt may continue running. Applies to kinematic transport, not physics-owned MUs or radial surfaces. Rotated colliders use conservative world-axis bounds.

| Field | Type | Default | Description |
|---|---|---|---|
| `Enabled` | boolean | true | Enables contact blocking. |
| `Center` | Vector3 | {"x":0,"y":0,"z":0} | Local glTF collider center in mm. |
| `Size` | Vector3 | {"x":100,"y":100,"z":100} | Positive local collider dimensions in mm. |
| `Push` | boolean | false | If set to true, the stopper pushes free MUs it moves into along its horizontal motion (swept, with a cascade onto touching MUs ahead) instead of only stopping them. Contact ends when the box drops below the MU (no vertical overlap). Gripped, physics-owned, passive and marked MUs are never pushed, nor the stopper's own carrier MU. Declares `runtimeClone: 'replicate'`, so every runtime clone of its node (chain element, Source MU) carries a live copy. |

#### 7a.66 Zone

Web-authored effect box on a node (plan-521). The box (`Center`/`Size`, local glTF millimetres) moves with its node and carries any combination of three effects on MUs: **Detect** (occupied/free), **Block** (stop kinematically transported MUs at contact, same contact rule as `TransportStopper`) and **Hold** (take MUs off the transport and carry them with the node). An activation switches the effects on and off: `Always`, a bool signal (`Signal`) or a drive standing inside a position window (`Axis`). A Unity counterpart is not defined yet; a Unity round trip keeps the extras unchanged.

**Authoring rules:**
- Set at least one of `Detect`, `Block`, `Hold`; a zone without an effect does nothing and is reported by the reader.
- `Activation` `Signal` needs `ActivationSignal` (a bool signal reference); `InvertSignal` makes the zone active while that signal is false.
- `Activation` `Axis` needs `ActivationDrive` (`componentType` `Drive`). The zone is active only while the drive position lies inside `AxisFrom`..`AxisTo` (inclusive, in the drive's millimetres or degrees) AND the drive stands still — any motion (running, jogging, behaviour-driven) deactivates it.
- Put the zone on the node that carries the effect: a stopper plate, a lift, a clamp. The box follows that node's axis; with `Always` a moving box blocks as soon as it crosses the path.
- `Hold` attaches contained MUs to the zone node. `HoldAcquire` `OnActivate` takes the MUs inside the box at the moment the zone becomes active, `WhileActive` also takes MUs that enter later; `HoldCount` `One` holds at most one MU in total (the one nearest the box center).
- `SingleRelease` (plan-530) needs `Block` and is meant for zones on stoppers: each lowering releases exactly one MU — the one waiting at the stopper face, or, if none waits, the first one that arrives — and every following MU is caught at the face of the raised (home) box, even when it touches the released one (belt MinGap 0 on the `TransportSurface`). The stopper must START raised: the home box is the box at load time. Lowered means the box left the home box by more than 1 mm (a geometric departure only); a zone on a carrier that moves for other reasons (a lift) would release on every move. A zone made inactive by its activation (`Signal` / `Axis` false) is completely off: it blocks nothing — also not at the home face —, detects nothing, drops its release token and is armed again for the next activation (plan-539). It is ignored while `Hold` is on; the reader reports `SingleRelease` without `Block` and with `Hold`.

**Reference implementation notes (informative):**
- Detect with `Block` tests against the box grown by 1 mm on each side, so a part stopped in front of the box stays reported as occupied.
- On deactivation a held MU is put back onto a transport surface below it (lowered onto its top), otherwise onto the nearest free `GripTarget` within `GripTargetSearchRadius`, otherwise it stays where it is.
- An MU held by a `Grip` or a connection hold is never taken by a zone, and a zone never releases an MU it does not hold.

| Field | Type | Default | Description |
|---|---|---|---|
| `Center` | Vector3 | {"x":0,"y":0,"z":0} | Box center in local glTF coordinates, in millimetres. |
| `Size` | Vector3 | {"x":100,"y":100,"z":100} | Positive box dimensions along the local axes, in millimetres. |
| `Detect` | boolean | true | Reports whether an MU occupies the box (or is held by it) while the zone is active. |
| `DetectMode` | enum(Overlap, AtStop) | "Overlap" | Overlap reports box occupancy. With Block and without Hold, AtStop detects eligible MU leading faces at the fixed home entry face, within DetectWindow. |
| `DetectWindow` | number | 20 | With AtStop: how far the MU leading face may have passed the home entry face and still be detected, in millimetres (≥ 0). |
| `Block` | boolean | false | Stops kinematically transported MUs at contact with the box while the zone is active. |
| `Hold` | boolean | false | Takes MUs inside the box off the transport and carries them with the node while the zone is active. |
| `Activation` | enum(Always, Signal, Axis) | "Always" | When the effects act. |
| `ActivationSignal` | ComponentReference | - | Bool signal that activates the zone when `Activation` is `Signal`. |
| `InvertSignal` | boolean | false | If true the zone is active while `ActivationSignal` is false. |
| `ActivationDrive` | ComponentReference | - | Drive whose position activates the zone when `Activation` is `Axis`. |
| `AxisFrom` | number | 0 | Lower end of the activation window (drive millimetres or degrees, inclusive). |
| `AxisTo` | number | 0 | Upper end of the activation window (drive millimetres or degrees, inclusive). |
| `SignalOccupied` | ComponentReference | - | Optional bool signal written with the Detect result on every change. |
| `HoldAcquire` | enum(OnActivate, WhileActive) | "OnActivate" | When contained MUs are taken. |
| `HoldCount` | enum(All, One) | "All" | All contained MUs, or at most one in total. |
| `GripTargetSearchRadius` | number | 500 | Search radius in millimetres for a free GripTarget on release. |
| `ShowGizmo` | boolean | true | Shows the box in the editor and during a test run. |
| `SingleRelease` | boolean | false | With `Block` on a stopper: one MU per lowering, the follower is caught at the raised face. |

```json
{ "Zone": { "Center": { "x": 0, "y": -97.5, "z": 0 }, "Size": { "x": 10, "y": 295, "z": 150 }, "Detect": true, "Block": true, "Activation": "Axis", "ActivationDrive": { "type": "ComponentReference", "path": "Station/Stopper05", "componentType": "realvirtual.Drive" }, "AxisFrom": -15, "AxisTo": -15 } }
```

#### 7a.58 Fmu

FMI 2.0 Co-Simulation unit attached to a node in the web asset editor. The `.fmu` package is embedded in the same GLB as a standard glTF `bufferView` (one per SHA-256); the file-level list of those views is `asset.extras.realvirtual.fmuBufferViews`. A reader creates one signal child per supported variable (`<node>/Signals/<variable>`, signal name `<node>.<variable>`) — these children are never stored. v1 maps Real → Float, Integer/Enumeration → Int, Boolean → Bool; String variables have no signal. The FMU runs only in realvirtual CONNECT.

| Field | Type | Default | Description |
|---|---|---|---|
| `StepSize` | number | 0.01 | Communication step size in seconds. |
| `Tolerance` | number | 0.000001 | Relative tolerance handed to the FMU solver. |
| `AllowViewerToFmu` | boolean | true | If true the viewer may write the FMU inputs (CONNECT AllowWebToPlc). |
| `FmuEmbed` | object | {} | Package metadata (fileName, sha256, guid, modelName, fmiVersion, generationTool, generationDateAndTime, byteLength) and the `bufferView` holding the bytes; -1 = saved without bytes. |
| `FmuVariables` | object[] | [] | Model variables from modelDescription.xml: name, valueReference, causality, variability, type, start, unit, description; since plan-502 optionally initial, min, max, declaredType and enumItems (`[{name, value}]`). |
| `FmuStartOverrides` | object | {} | Start-value overrides by variable name, value as string (`{"e": "0.95"}`). Allowed for inputs and non-constant parameters; applied by CONNECT when the instance starts. A name that matches no allowed variable is kept but not applied. |
| `RestartOnReset` | boolean | true | If true a simulation reset (Play/Reset) restarts the running FMU instance. |
| `FmuUnits` | object | {} | `UnitDefinitions` of modelDescription.xml: unit name → FMI `BaseUnit` (`{"m": 1, "s": -1, "factor": 1, "offset": 0}`; exponents m, s, rad, kg, K, A, mol, cd). A reader resolves the unit of each FMU signal through it before its own table (plan-512); absent in packages attached before that. |

```json
{ "Fmu": { "StepSize": 0.01, "AllowViewerToFmu": true, "FmuEmbed": { "fileName": "Feedthrough.fmu", "sha256": "9c1e…", "guid": "{37B954F1-…}", "modelName": "Feedthrough", "fmiVersion": "2.0", "byteLength": 194352, "bufferView": 12 }, "FmuVariables": [ { "name": "Float64_continuous_input", "valueReference": 7, "causality": "input", "variability": "continuous", "type": "Real", "start": "0" } ] } }
```

#### 7a.59 MechanismTarget

Waypoint of a `MechanismPath`: the node's own world position is the position the
path's `TargetLink` origin moves to (the `IKTarget` / `KinematicTarget`
convention — authored by moving the node, there is no position field).

| Field | Type | Default | Description |
|---|---|---|---|
| `Mechanism` | ComponentReference | - | Optional `KinematicMechanism` this waypoint belongs to; absent = inherited from the path. |
| `InterpolationToTarget` | enum(Linear, PointToPoint) | "Linear" | Linear = straight Cartesian line with a trapezoid profile; PointToPoint = joint space with synchronised arrival of all driving Drives. |
| `SpeedToTarget` | number | - | Optional override. Linear: path speed in mm/s. PointToPoint: factor on the Drives' own speeds. Absent = path default. |
| `WaitForSeconds` | number | 0 | Dwell time in seconds after the waypoint is reached. |
| `SetSignal` | ComponentReference | - | Bool signal set when the waypoint is reached and reset when the path leaves it. |
| `WaitForSignal` | ComponentReference | - | Bool signal the path waits for (true) after the waypoint is reached. |

```json
{ "MechanismTarget": { "InterpolationToTarget": "PointToPoint", "WaitForSeconds": 0.2 } }
```

#### 7a.60 MechanismPath

Cartesian path for a `KinematicMechanism` (Delta and any other inversely
solvable mechanism): moves the `TargetLink` origin through an ordered list of
`MechanismTarget` waypoints using the mechanism's inverse solve. A waypoint that
cannot be reached stops the path — `SignalEnded` stays low; the path is never
silently clamped onto the closest reachable pose.

| Field | Type | Default | Description |
|---|---|---|---|
| `Mechanism` | ComponentReference | - | The `KinematicMechanism` whose driving Drives the path moves. |
| `TargetLink` | ComponentReference | - | The mechanism's own link (e.g. a Delta platform) whose origin follows the path. |
| `Path` | ComponentReference[] | - | Ordered list of MechanismTarget references forming the path. |
| `SignalStart` | ComponentReference | - | Bool signal whose rising edge starts the path. |
| `SignalIsStarted` | ComponentReference | - | Bool signal that is true while the path runs. |
| `SignalEnded` | ComponentReference | - | Bool signal set when the path ended regularly. |
| `LoopPath` | boolean | false | Restarts the path after it has ended. |
| `SpeedOverride` | number | 1 | Speed factor for the whole path. |
| `LinearSpeedToTarget` | number | 500 | Linear path speed in millimeters per second. |
| `LinearAcceleration` | number | 1000 | Linear path acceleration and deceleration in millimeters per second squared. |
| `Trajectory` | ComponentReference | - | Optional `MechanismTrajectory` (plan-501). Set = the path plays the trajectory's samples back on the simulation clock instead of its waypoint list. |
| `ShowPath` | boolean | false | Always draws the path in the viewer, not only while the mechanism is selected (plan-511): the waypoints, or the trajectory the path plays. |

Raw fields (`rawFields`):

| Raw field | Type | Notes |
|---|---|---|
| `StartNextPath` | object | ComponentReference to the MechanismPath started when this path ends |

```json
{ "MechanismPath": { "LoopPath": true, "TargetLink": { "type": "ComponentReference", "path": "Delta/Platform", "componentType": "UnityEngine.Transform" }, "Path": [ { "type": "ComponentReference", "path": "Delta/Paths/WP_Pick", "componentType": "MechanismTarget" } ] } }
```

#### 7a.61 MechanismTrajectory

A sampled Cartesian TCP path of a `KinematicMechanism` plus a payload — one
drive-sizing case (plan-501). A sizing run pushes every sample through the
inverse solve, the forward solve and the inverse dynamics in the trajectory's
own raster (not the 60 Hz simulation tick) and exports velocity, acceleration
and drive torque per driven axis. `Samples` is validated on every input path
(CSV import, GLB load, field edit, run, playback): 2 to 20000 finite triples,
positive raster, output raster a whole multiple of it — a violation marks the
component invalid and refuses run and playback.

| Field | Type | Default | Description |
|---|---|---|---|
| `Mechanism` | ComponentReference | - | The `KinematicMechanism` the trajectory is sized for. Required. |
| `TargetLink` | ComponentReference | - | The mechanism link carrying the TCP (a Delta: the platform). Required. |
| `Name` | string | "trajectory" | Name of the sizing case; prefix of the exported axis files. |
| `Samples` | number[] | - | Flat `[x0, y0, z0, x1, …]` TCP positions in millimeters in the mechanism root frame, uniform raster. |
| `SampleIntervalMs` | number | 2 | Raster of the samples in milliseconds. |
| `Frame` | enum(z-up, y-up) | "z-up" | Axis convention of the samples. `z-up` is converted to the viewer's y-up as `(x, z, −y)`. |
| `TcpOffsetMm` | Vector3 | - | TCP relative to the `TargetLink` origin, link-local millimeters — the point the samples describe. |
| `PayloadMassKg` | number | 0 | Payload carried by the `TargetLink`, modelled as a point mass, in kilograms. |
| `PayloadOffsetMm` | Vector3 | - | Payload centre of mass in the `TargetLink`'s local frame, millimeters. |
| `OutputIntervalMs` | number | 4 | Row raster of the exported axis files in milliseconds; a whole multiple of `SampleIntervalMs`. |
| `ShowPath` | boolean | false | Always draws the path in the viewer, not only while the mechanism is selected (plan-511). |

```json
{ "MechanismTrajectory": { "Name": "cycle_404_260", "Samples": [-190, 0, -280, -190, 0, -280], "SampleIntervalMs": 2, "Frame": "z-up", "TcpOffsetMm": { "x": 0, "y": 0, "z": -19 }, "PayloadMassKg": 0.26, "OutputIntervalMs": 4 } }
```

#### 7a.68 PathBlock

WEB-only path-network building block (plan-628): an empty node `PN_Block_<n>`
under the ordering node `PathNetwork` whose child `Path` nodes (Section 7a.34)
form one straight, curve, diverge, merge or stub. The block pose is data — the
node transform stays the identity, and moving the block rewrites the absolute
segments of its paths. Unity has no counterpart and ignores the entry; the
paths underneath stay valid. `parsePathBlockExtras()` in
`src/core/engine/rv-path-block.ts` is the executable TS-SSOT.

| Field | Type | Default | Description |
|---|---|---|---|
| `version` | number | 1 | PathBlock schema version (migration anchor). |
| `kind` | enum(straight, curve, diverge, merge, stub) | "straight" | Block kind; diverge, merge and stub are junction blocks set onto a host path. |
| `params` | object | {} | Block parameters `{ lengthM?, radiusM?, degrees?, side?, stubStraightM?, twin? }` in meters / degrees; absent fields take the catalog defaults. |
| `pose` | array | [0,0,0] | `[x, z, headingDeg]` of the block origin (input port, or the node on the host for junctions). |
| `y` | number | 0 | Elevation of the block in meters. |
| `host` | string | - | Junction block: node name of the host block; empty = a block-free host path. Unset value: `""`. |
| `hostPathId` | string | - | Junction block: id of the host piece after the node (keeps the original path id). |
| `frontPathId` | string | - | Junction block: id of the host piece before the node (the new front fragment). |

```json
{ "PathBlock": { "type": "PathBlock", "version": 1, "kind": "curve", "params": { "radiusM": 1.5, "degrees": 90, "side": "left" }, "pose": [2, 0, 0] } }
```

#### 7a.99 BlockageBudget

Missing fields inherit from the nearest applicable ancestor, then document defaults. MaxIdleSec must be at least MaxWaitSec. Null explicitly requests inheritance. Numeric fields can be cleared in the inspector to inherit.

The component's declarative `rules` compare effective candidate values: `budget-wait`
requires `MaxWaitSec <= MaxIdleSec` ("Max Wait must not exceed Max Idle."); `budget-idle`
requires the inverse comparison ("Max Idle must be at least Max Wait."). Both are errors.
The inspector prefers the message whose left operand is the edited field. Clearing an
own value resolves inheritance without falling back to that replaced value.

| Field | Type | Default | Description |
|---|---|---|---|
| MaxWaitSec | number or null | - | Wait age considered overdue. Inherited default: 60 s. |
| MaxIdleSec | number or null | - | Minimum time without progress; at least MaxWaitSec. Inherited default: 120 s. |
| WarmupSec | number or null | - | Run warmup before findings. Inherited default: 30 s. |
| ExpectedWaits | string[] | - | Expected wait kinds; inherited default: charge, setup, failure, empty. |
| Exempt | boolean | - | Exclude this subtree from checking. |
| Scope | enum(node, subtree) | "subtree" | Controls the scope of this declaration. |
| ExpectFlow | boolean | - | Require sinks in this subtree to consume during an active run. |
| Severity | enum(error, warning, info) | - | Finding severity; inherited default: warning. |
| SignalSuppress | ComponentReference | - | True means expected waiting throughout this subtree. |
| SignalBlockageFound | ComponentReference | - | Reports a finding in the declared scope at a checker sample. |

#### 7a.100 SignalFault

Web-authored signal fault configuration. The optional commercial runtime applies
the fault only while its nearest Scenario ancestor is active. The component draws
no geometry, claims its node for the bake and has no pointer interaction.

| Field | Type | Default | Description |
|---|---|---|---|
| `FaultType` | enum(StuckFalse, StuckTrue, Frozen, Inverted, Delayed, Bouncing) | "StuckFalse" | Fault transformation. Analog inversion reverses the sign; both analog stuck modes use StuckValue. Delayed transports every changed bool or analog level at its own deadline. |
| `StuckValue` | number | 0 | Constant analog value in the target signal's unit, used by StuckFalse and StuckTrue. Boolean targets ignore it. |
| `DelayOn` | number | 500 | Transport delay for each nonzero or true level, in simulation milliseconds. Short pulses and analog ramps are retained. |
| `DelayOff` | number | 0 | Transport delay for each zero or false level, in simulation milliseconds. Deliveries may overtake when On and Off differ. |
| `BounceDuration` | number | 200 | Duration of alternating new and previous levels, in simulation milliseconds. |
| `BounceInterval` | number | 20 | Interval between bounce transitions, in simulation milliseconds; at least 1 ms. |
| `Enabled` | boolean | true | Enable this fault while its nearest Scenario ancestor is active. |
| `Target` | ComponentReference | - | Observational reference to any PLC signal type. Stored as an object-form NodeId address; no control or feedback slot authority. No default. |

**Authoring rules:**
- `Target` is an observational `ComponentReference` accepting all six PLC boolean, integer and float signal types; it has no control or feedback slot authority.
- All numeric properties are nonnegative; `BounceInterval` is at least 1 ms.
- Show `StuckValue` for `StuckFalse` and `StuckTrue`, `DelayOn` and `DelayOff` for `Delayed`, and `BounceDuration` and `BounceInterval` for `Bouncing`.
- Only the nearest Scenario ancestor decides activation; without one the fault is inactive and reported as an informational problem. The first active, enabled fault in document order wins a target conflict.

**Reference implementation notes (informative):**
- The runtime preserves raw values and installs a transformation on the target channel; operator forcing retains precedence. Authored time parameters use milliseconds; the simulation clock uses seconds.
- `Delayed` is transport delay: each changed input is queued at sample time plus `DelayOn` (true/nonzero) or `DelayOff` (false/zero). Equal deadlines retain input order; different delays can overtake. The preallocated ring holds 1024 pending deliveries. On overflow it discards the earliest due delivery (FIFO on ties), counts the loss and reports signal-fault-delay-overflow once per installation. Snapshot/restore includes the complete ring; deactivation, replacement and model clear release it and retire the problem.
- `Bouncing` advances an integer step at each stored simulation deadline, including at large absolute simulation times. Snapshots retain the step as well as the next deadline.
- The scenario runtime supplies the active nearest-ancestor verdict; without an active scenario every fault remains inactive.
- Field edits, removal and undo/redo replace or release the installed transformation. Removing a fault restores the raw value immediately unless an operator force holds the channel.

#### 7a.100b ComponentFault

Web-authored physical fault on one link of a `Drive_Cylinder`'s functional chain
(coil, valve, end switch, stroke speed). The optional commercial runtime applies it
only while its nearest Scenario ancestor is active; the PLC program and the signal
mapping stay unchanged. The component draws no geometry, claims its node for the
bake and has no pointer interaction.

| Field | Type | Default | Description |
|---|---|---|---|
| `Target` | ComponentReference | - | Observational reference to the faulty Drive_Cylinder; required, level modes only. No default. |
| `FaultKind` | enum(CoilLineOpen, ValveStuck, SensorOffset, SensorLineOpen, SlowStroke) | "SlowStroke" | Faulty link of the chain. |
| `Coil` | enum(Out, In) | "Out" | Coil whose line is open (CoilLineOpen); In only on DoubleActing. |
| `Slot` | enum(IsMax, IsMin, IsOut, IsIn) | "IsMin" | End-position slot whose switch or line is faulty (SensorOffset, SensorLineOpen). |
| `SwitchOffset` | number | -1000 | Switch point shift in mm; positive switches earlier, -1000 never switches (SensorOffset). |
| `Direction` | enum(Out, In, Both) | "Both" | Slowed stroke direction (SlowStroke). |
| `SpeedFactor` | number | 0.3 | Factor on the stroke speed, 0.05 to 1 (SlowStroke). |
| `Enabled` | boolean | true | Enable this fault while its nearest Scenario ancestor is active. |
| `Activation` | enum(Start, AfterCycles, Intermittent, Progressive) | "Start" | When the fault acts after the scenario activation. |
| `CycleSignal` | ComponentReference | null | Observational PLC bool signal; one rising edge is one cycle. Empty uses the target's Out signal. |
| `AfterCycles` | integer | 5 | Cycles before the fault acts, counted per activation. |
| `IntermittentOnMs` | number | 2000 | Active time per period in simulation milliseconds. |
| `IntermittentOffMs` | number | 8000 | Rest time per period in simulation milliseconds. |
| `IntermittentSeed` | integer | 1 | Seed of the deterministic phase. |
| `ProgressCycles` | integer | 50 | Cycles over which a progressive fault reaches its full value. |

**Authoring rules:**
- `Target` is an observational `ComponentReference` to a `Drive_Cylinder`; `CycleSignal` an observational reference to a PLC bool signal. Neither has control or feedback slot authority.
- Show `Coil` for CoilLineOpen, `Slot` for SensorOffset and SensorLineOpen, `SwitchOffset` for SensorOffset, `Direction` and `SpeedFactor` for SlowStroke; show `CycleSignal` for AfterCycles and Progressive, `AfterCycles`, the intermittent fields and `ProgressCycles` for their activation.
- Only the nearest Scenario ancestor decides activation; without one the fault is inactive and reported as an informational problem. A Legacy cylinder and `Coil` = `In` on a single-acting cylinder are reported in Problems and stay inactive.

**Reference implementation notes (informative):**
- The runtime installs a neutral behaviour modifier on the target cylinder; several faults on one cylinder combine deterministically (speed factors multiply, gates and the valve freeze are OR-ed, the switch offset with the largest magnitude wins).
- Each end-position slot has a local switch state (for an LED) and an electrical state (after an open line); the feedback writer and direct bindings both read the electrical state, alias pairs separately.
- A simulation reset keeps the fault. Deactivation, scenario switch, removal, undo, model clear and plugin teardown remove it; without an active fault the cylinder behaves exactly as without the component.
- A fault without a trace is reported in Problems: `SlowStroke` needs a `WebInstrument` of kind `StrokeTimer` on its target; `CoilLineOpen` needs an LED on its coil or on its coil's side of the valve, or a `TerminalPoint` on its coil; `ValveStuck` needs an LED on a coil or a side of the valve, or a `TerminalPoint` on a coil; `SensorOffset` needs an LED on its slot; `SensorLineOpen` an LED or a `TerminalPoint` on its slot.

#### 7a.100c WebInstrument

Web-authored local indicator of one `Drive_Cylinder`'s functional chain for training.
UI-only marker: the optional commercial runtime draws the reading as an overlay next to
the node; the overlay is never saved and never written to a document. The component
claims its node for the bake, and a click on the reading selects that node.

| Field | Type | Default | Description |
|---|---|---|---|
| `Kind` | enum(Led, Pressure, StrokeTimer, TerminalPoint) | "Led" | LED, pressure gauge, stroke-time stopwatch or terminal measuring point. |
| `Source` | ComponentReference | - | Observational reference to the read Drive_Cylinder; required. No default. |
| `Link` | enum(CoilOut, CoilIn, ValveOut, ValveIn, IsMax, IsMin, IsOut, IsIn) | "CoilOut" | Chain link read by an LED or a terminal point. |
| `Label` | string | "" | Short text shown with the reading, at most 40 characters. |
| `LedColor` | enum(Green, Yellow, Red) | "Yellow" | Colour of the lit LED. |
| `PressureUnit` | enum(bar, psi) | "bar" | Display unit of the gauge; the pressure fields are stored in bar. |
| `NominalPressure` | number | 6 | Working pressure in bar while the chain is healthy. |
| `PressureRangeMax` | number | 10 | Full scale of the gauge in bar. |
| `NominalStrokeTime` | number | 0 | Expected stroke time in s; 0 uses the source's TimeOut and TimeIn. |
| `StrokeTimeRangeMax` | number | 5 | Full scale of the stopwatch in s. |
| `NominalVoltage` | number | 24 | Terminal voltage in V while the line carries current. |
| `VoltageRangeMax` | number | 30 | Full scale of the measuring point in V. |

**Authoring rules:**
- `Source` is an observational `ComponentReference` to a `Drive_Cylinder`; the instrument writes no signal and has no control or feedback slot authority.
- Show `Link` for `Led` and `TerminalPoint`, `LedColor` for `Led`, the pressure fields for `Pressure`, the stroke fields for `StrokeTimer` and the voltage fields for `TerminalPoint`.
- `CoilIn` and `ValveIn` exist only on a DoubleActing source, `ValveOut`/`ValveIn` only for an LED, and every coil, valve and pressure reading needs a level-mode source; otherwise the instrument is reported in Problems and shows no reading.
- `Label` has at most 40 characters; every full scale is greater than 0.

**Reference implementation notes (informative):**
- `Led` shows the local state of its link: a coil after its line, one side of the valve spool (lit while the spool is in that position, held while stuck, so both stuck positions are distinguishable) or the end switch of its slot (independent of an open line to the controller).
- `TerminalPoint` measures at the end of the line: `NominalVoltage` at the coil while the coil carries current, else 0 V; at the controller input of an end switch while the controller sees the switch closed, else 0 V.
- `Pressure` is a functional model, not a flow calculation: `NominalPressure` while every commanded coil reaches its valve, 0 bar while a commanded coil gets no current (its stroke stays unpressurised).
- `StrokeTimer` measures each completed stroke per direction from the start of the motion until the end position is reached; a motion that stops before its end position is no stroke, and a simulation reset clears the stopwatch. The nominal per direction is `NominalStrokeTime`, or the source's `Drive_Cylinder.TimeOut` (towards MaxPos) and `Drive_Cylinder.TimeIn`.
- Readings are sampled once per fixed step without allocation; the overlay text changes only when the shown value changes.

#### 7a.101 Scenario

Web-authored training scenario. The optional commercial runtime activates exactly
one scenario per document. This component claims its node for the bake, draws no
geometry and has no pointer interaction.

| Field | Type | Default | Description |
|---|---|---|---|
| `ScenarioName` | string | "" | Name; empty uses the node name. Unset value: `""`. |
| `Description` | string | "" | Scenario description. (multiline string) |
| `VisibleToStudents` | boolean | false | Display the name in student view. |
| `ReleasedToStudents` | boolean | true | Allow student activation. |
| `Variant` | string | "" | Variant id from this document, or empty. |
| `ShowOpener` | boolean | false | Open the task window on activation. |
| `OpenerTitle` | string | "" | Task window title. |
| `OpenerText` | string | "" | Task text. (multiline string) |
| `ShowInspector` | boolean | false | Student view: show Inspector. |
| `ShowHierarchy` | boolean | false | Student view: show Hierarchy. |
| `ShowSignalList` | boolean | false | Student view: show Signal List. |
| `ShowProblems` | boolean | false | Student view: show Problems. |

**Authoring rules:**
- `Variant` is a variant id, never a node reference or a free-text path; offer only variants of the current document.
- `Description` and `OpenerText` accept line breaks. Show `OpenerTitle` and `OpenerText` when `ShowOpener` is enabled.
- Put `ShowInspector`, `ShowHierarchy`, `ShowSignalList` and `ShowProblems` in the Student view group.
- `SignalFault` descendants belong to their nearest `Scenario` ancestor. A duplicate `ScenarioName` is reported; the first scenario in document order wins name resolution.

**Reference implementation notes (informative):**
- Activate the referenced variant through the registered command before enabling child faults. A failed variant activation leaves the base active. A missing variant or unavailable variant command is reported and allows the scenario to run without field changes.
- Deactivation restores the variant that was active before the scenario. Model clear removes all faults and subscriptions.
- DES snapshots include the active signal overlay set and authored configuration. Restore refuses a different set before mutating simulation state; older captures without that fingerprint remain compatible.

#### 7a.101b SignalDisplay

New displays use `Collect`. One display on a station lists the PLC signal nodes in
its subtree in hierarchy order, skipping `WebError.SignalError` targets and `Exclude`.
Each row shows the model Comment (otherwise the signal name with underscores replaced
by spaces), value (On/Off for Bool) and Unit. There are no state markers.
The signal's reserved Format has no effect.

Missing Mode loads as `Single`. Each Single component defines one read-only row.
Sort by increasing Order, retaining component order for ties. The first row sets
the offset, line style, distances and critical-filter exemption. The editor offers
conversion through Problems. Preview with `editor.previewSignalDisplayConversion`
and apply with `editor.convertSignalDisplays` in one undo step. Both accept
`stations` (full node addresses, omitted for all legacy stations) and
`keepComments` (preview decision IDs for rows that should retain their model
comments). By default a nonempty label replaces the primary comment. The
preview lists old and new comments and units, including reference signals
and signals outside their former station. Conversion never moves a signal.

Both modes use the node name as title and scroll after twelve rows. The optional
runtime is Commercial. Exclude is Collect-only. Label through InHeader below are
Single-only. Offset through MaxDistance apply in both modes.

| Field | Type | Default | Description |
|---|---|---|---|
| `Mode` | enum(Single, Collect) | "Single" | New components start in Collect. |
| `Exclude` | ComponentReference[] | [] | Omit PLC input or output signal nodes (Bool, Int, Float or Text). |
| `Label` | string | "" | Row caption. |
| `Order` | integer | 0 | Sort order within this node. |
| `Value` | ComponentReference | null | Observed PLC input or output (Bool, Int, Float or Text). |
| `Reference` | ComponentReference | null | Optional second signal of any of the same kinds. |
| `Format` | string | "" | Row template, equivalent to `{value}` when empty. |
| `States` | string | "" | Ordered rules for the unrounded primary value and, with `{reftext}`, the reference. |
| `InHeader` | boolean | false | Include this row's formatted value in the compact header. |
| `Offset` | Vector3 | {"x":0,"y":0,"z":0} | Node-local offset in Unity coordinates, in mm. |
| `Anchor` | ComponentReference | null | Optional node address in Collect or on the first Single row with `Order` 0. A missing target is reported in Problems and falls back to the display node. |
| `LineStyle` | enum(Vertical, Direct) | "Vertical" | `Vertical` ends at a dot on the visible surface. `Direct` connects to the geometry centre without a dot. |
| `DetailDistance` | number | 15000 | Non-negative distance in mm to show all rows. Zero keeps all rows expanded. |
| `AlwaysVisibleInCritical` | boolean | false | The first sorted row exempts the panel only from Critical only filtering. Labels, owner visibility and distance gates still apply. |
| `MaxDistance` | number | 60000 | Non-negative distance in mm, zero for unlimited. |

Use the visible geometry of the anchor subtree, or the display subtree by default.
Its centre is the world bounding box centre, or the node origin without geometry.
For `Vertical`, cast along world Y through the panel position, or through the
referenced part's centre when set. Take the first visible surface from above
for a higher panel and from below for a lower one. On a miss use the centre height.
Align the facing panel edge with the dot on screen as the camera moves.
With a zero offset the panel has no line or dot.

Beyond `DetailDistance`, show only the title, highest state across all displayed rows
and up to two values. Use the first two rows marked `InHeader` in display order.
If none are marked, use the first row on narrow panels or the first two on wide panels.
Apply 5% hysteresis in each direction when switching. A nonzero `MaxDistance` takes
precedence and hides the entire display, including the header.

`{value}` and `{ref}` use the effective signal values, including initial zero and false.
An empty or unresolved slot yields —. An absent primary value has state `none`.
Known limitation: even if the address resolves, the slot also shows — when the signal
is missing from the store at subscription time. As with Lamp, `subscribeByPath` does
not subscribe to signals registered later.
Text values keep their spelling, including leading zeros and empty strings.
Both the full row and the compact header shorten long values with an ellipsis
to fit the available width. A number format on a text signal reports a problem
at that placeholder and displays the text unchanged.
Numbers default to at most two fractional digits without trailing zeros. Append
`:0` for integers, `:0.0` with one or more zeros for fixed precision or `:#,##0`
for grouped integers.

`{text}` inserts the primary rule's optional text. With `{reftext}`, apply the same
rules independently to the reference, insert its matching text and use the worse
of the two states for the row marker. A missing reference contributes `none`
and displays —. A present value without a matching rule contributes no text.
For example, `{text} / {reftext}` with `true:high:Ready; false:warning:Not ready`
shows “Ready / Not ready” and a warning when only the primary value is true.
Using `{ref}` alone leaves the marker under primary control.

Separate rules with `;`. Each rule has the form `condition:state[:text]`.
For Text, use only a double-quoted string for exact, case-sensitive equality
or `else`, for example `"Running":high:Active; else:low:Idle`. Other conditions
on text report a problem. For other values, conditions accept a number, `true`,
`false`, a comparison (`<`, `<=`, `>`, `>=`), an inclusive range or `else`.
The first match wins, for example
`-0.5..0.5:low:Stopped; else:high:Running`. Text may contain up to 24 characters
and excludes colons and semicolons. The display takes the highest row state
in the order `none`, `low`, `high`, `warning`, `error`. Both strings remain editable
even with syntax errors. Report the position in Problems and skip invalid rules.

#### 7a.102 WebIOModule

Web-authored IO module UI marker with an optional commercial implementation.
It claims its node, merges geometry and has no 3D picking interaction.

| Field | Type | Default | Description |
|---|---|---|---|
| `Label` | string | "" | Module label. |
| `Kind` | enum(DI, DO, AI, AO) | "DI" | DI, DO, AI or AO, following PLC direction. |
| `Slot` | integer | 0 | Non-negative slot; cards sort in ascending order. |
| `Style` | enum(ET200SP, BeckhoffEL, Neutral) | "Neutral" | ET200SP, BeckhoffEL or Neutral card appearance. |
| `Channels` | object[] | [] | Signal reference, channel label, LED colour and analog range per row. (struct list) |

**Authoring rules:**
- Each row of `Channels` has Source (observational signal reference, no default), ChannelLabel (string, empty), LedColor (Green, Yellow, Red or Blue; default Green), RangeMin (number, default 0) and RangeMax (number, default 100).
- The Source picker accepts PLCInputBool for DI, PLCOutputBool for DO, PLCInputFloat or PLCInputInt for AI, and PLCOutputFloat or PLCOutputInt for AO. Show a stored mismatch at the input; never convert it silently.
- RangeMin and RangeMax are displayed only for AI and AO, in the source signal's unit.
- Controller addresses are read live from CONNECT. Never author an address on this component. An unmapped signal shows its zero-based channel number; an empty or unresolved Source shows a dash.

**Reference implementation notes (informative):**
- The IO modules floating window shows LEDs and analog bars. Inputs show effective values; outputs show raw controller values beneath scenario faults.
- LED clicks use operator force for DI and DO, with no action or pointer cursor in student mode.
- Generate from signals groups the document signals by DI, DO, AI and AO, eight or sixteen channels per card, with ascending slots and one undo step. Undo and redo use document history.
- The window opens by default for students. Model clear and plugin deactivation release the window and every subscription.

#### 7a.103 TrainingLock

An optional commercial client-side lock authored on the document root. The lock
is a component value, never a project-manifest field.

| Field | Type | Default | Description |
|---|---|---|---|
| `Locked` | boolean | false | Force student mode without valid teacher proof. |
| `StartScenario` | ComponentReference | null | Released scenario to start; empty opens the student picker. (Scenario reference) |
| `TeacherKeyHash` | string | "" | PBKDF2-SHA256 teacher-link hash. (string, read-only) |
| `TeacherPasswordHash` | string | "" | PBKDF2-SHA256 password hash. (string, read-only) |
| `HashSalt` | string | "" | Per-document random salt, base64url. (string, read-only) |
| `HashIterations` | integer | 600000 | PBKDF2 iterations, 1 through 1000000. (integer, read-only) |

**Authoring rules:**
- Keep a single TrainingLock on the document root. StartScenario is an observing reference to a Scenario, stored as a NodeId address; only released scenarios can start for students.
- lock-needs-secret is an error rule: when `Locked` is true, anySet requires `TeacherPasswordHash` or `TeacherKeyHash`. The Inspector refuses locking without a credential with "Set a teacher password or link before locking." Hidden credential fields remain rule operands.
- Hashes, salt and work factor are hidden from the Inspector and declared read-only. Credential commands write hashes and salt through ordinary document operations, with one undo step and the normal save/CAS path.
- Show the inspector note: "Client-side lock, not real security: the GLB still contains the scenario data."
- Without verified teacher proof, Locked overrides URL modes. A base link opens StartScenario or the released-scenario picker; it never exposes teacher chrome.
- Credentials use WebCrypto PBKDF2-SHA256 and constant-time digest comparison. Never save or log plaintext credentials. A teacher link contains 32 random bytes in the tk fragment parameter, alongside the hosted k fragment parameter when present; scrub opening secrets before other URL consumers.
- Session proof is bound to project id, document id and current credential version. Credential rotation and navigation invalidate pending verification; stale results never unlock the next document.

#### 7a.104 MotionGroup

Commercial PLC motion group. Its runtime schema is loaded from the MotionGroup
`$def`; the type is not listed in the public component index. Field order below
matches the schema. Robot-only fields use the UI condition
`visibleWhen: { field: "Kind", eq: "Robot" }`; Frame is Cartesian-only.
Visibility does not change stored references or runtime participation.

| Field | Type | Default | Description |
|---|---|---|---|
| Kind | enum(Cartesian, Robot) | "Cartesian" | Cartesian uses configured axes. Robot derives its axes from the selected kinematics. Takes effect on the next PLC deploy. |
| Axes | object[] | [] | Cartesian only. Up to 16 axes by reference: Name (unique X, Y or Z), Drive (ComponentReference, refType Drive), Setpoint (PLCOutputFloat slot), optional Feedback (PLCInputFloat slot), Min (-1000000 mm), Max (1000000 mm), Sign (integer 1 or -1, default 1), Offset (0 mm), Unit (mm or deg, default mm). Takes effect on the next PLC deploy. |
| Frame | ComponentReference | null | Optional display frame of a Cartesian group; ignored for Robot. Takes effect immediately. |
| Velocity | number | 500 | Cartesian path velocity in mm/s. |
| Acceleration | number | 5000 | Cartesian path acceleration in mm/s2. |
| Deceleration | number | 5000 | Cartesian path deceleration in mm/s2. |
| Jerk | number | 100000 | Cartesian path jerk in mm/s3. |
| Program | ComponentReference | - | Required owning PLCProgram, stored as an object-form node address. |
| Variable | string | "" | Owning program's AXES_GROUP_REF variable, or AXIS_REF for a single axis. |
| Kinematics | ComponentReference | - | Required RobotIK or AssetSocket mount resolving to one robot (refType: ["RobotIK", "AssetSocket"]); ignored for Cartesian. Takes effect on the next PLC deploy. |
| WorkObject | ComponentReference | null | Optional node reference defining the PCS frame of a Robot group. Takes effect on the next PLC deploy; node pose is read at command acceptance. Without it, PCS requires MC_SetCoordinateTransform relative to MCS. Only the rigid world pose is used; uniform positive scale is ignored, PCS lengths stay physical mm, and non-uniform or non-positive node/ancestor scale refuses PCS with 16#8010 and a named Problems diagnostic. |
| WorldFrame | ComponentReference | null | Robot-only optional node reference defining the WCS frame (CoordSystem 2) for MC_MoveLinearAbsolute, MC_MoveDirectAbsolute and the group position reads. Empty means WCS equals MCS. Same rigid-frame and refusal rules as WorkObject (16#8010 for non-uniform or non-positive scale and for a removed frame); no runtime transform. Takes effect on the next PLC deploy. Development feature (gate plc.motion.coordSystems). |
| PoseConvention | enum(YUpEulerXYZ, ZUpEulerZYX) | "YUpEulerXYZ" | Robot-only convention of every ST pose of the group in every Cartesian system (motion inputs, MC_SetCoordinateTransform, reads, MotionTarget publication). ZUpEulerZYX uses the axes of the robot program export (t' = M t, R' = M R M, M = diag(-1, -1, 1)) with [X, Y, Z mm, A, B, C deg], R = Rz(A) Ry(B) Rx(C); at B = +-90 deg C is 0. ACS joints and the rail value (index 6, mm) are unchanged. Takes effect on the next PLC deploy. Development feature (gate plc.motion.coordSystems). |
| IgnoreJointDynamicsOnLin | boolean | false | Robot-only. Idealized LIN: plain LIN moves use only the TCP limits and ignore the per-axis limits from the robot drives. Off by default. Takes effect on the next PLC deploy. |
| RequireReachableTargets | boolean | false | Robot-only; standard boolean switch. Require a current passing MotionTarget reachability check for GroupEnable and new moves. Busy while checking; 16#8014 on failed or unavailable checks. Running motion continues. Development feature; takes effect on the next deploy. |
| AngularVelocity | number | 180 | Robot-only tool rotation limit during linear moves in deg/s. Takes effect on the next PLC deploy. |

**Robot groups.** For the virtual PLC, set `Kind` to `Robot` and supply `Kinematics`,
`Program` and `Variable`. The group derives J1..Jn in `RobotIK.Axis` order and adds
E1 in mm for a linked `ExternalAxis`. The joint chain must be rotary. Leave `Axes`
empty and omit child `MotionAxis` components. Either authored form blocks deployment
with `robot-legacy-form`. Set each drive's `StartPosition` before redeploying.

Each joint drive supplies positive finite `TargetSpeed` (deg/s), `Acceleration` (deg/s²)
and `Jerk` (deg/s³). These limits apply even with `UseAcceleration` or `SmoothAcceleration`
off. PTP synchronizes the moving axes within their individual limits. Invalid values
block deployment and identify the drive. Redeploy after edits.

At enable the group takes the current drive positions and claims the axes. A local
`Drive_FollowPosition` yields during ownership and holds the released pose until a
fresh `Position` write. DES snapshots include internal setpoints, claims and rail motion.

**External PLC, HIL or ctrlX.** Omit the MotionGroup. Bind each joint drive's
`Drive_FollowPosition.Position` to its PLC output. Send feedback through PLC inputs.

**Cartesian groups.** Use either a nonempty `Axes` list or child `MotionAxis` components.
Combining them blocks deployment. Addresses resolve in the storing document, including
outer list overrides. Pending placements wait. Disabled targets keep their addresses
and prevent deployment until enabled. Missing or wrong drives, duplicate drives or
duplicate Setpoint channels block list deployment. A configured follower must read the
entry's Setpoint with `Scale × Sign = 1` and `Offset = 0`. With `plc.motion.runtimeFollower`
a missing follower uses an in-memory runtime follower. Child axes retain their warnings.

For Robot groups, PCS uses the referenced WorkObject frame with any
`MC_SetCoordinateTransform` offset applied in that frame. WCS uses WorldFrame.
The motion core computes in MCS and converts PoseConvention at the program boundary.
Cartesian groups require an active tracking frame for PCS.

#### 7a.104b MotionFrame

Commercial PLC component, defined alongside MotionGroup outside the public component
index. MC_TrackFrame (realvirtual dialect) provides dynamic PCS tracking for Cartesian
X/Y/Z groups in continuous simulation. Source/offset edits apply at the next Execute;
a running track retains its accepted binding.

| Field | Type | Default | Description |
|---|---|---|---|
| Source | ComponentReference | null | NodeId address including placements; empty uses the component's own node. No name/path fallback. Pending waits until scene-ready; deactivated is info; missing, still pending after readiness and non-rigid matrices are errors. |
| OffsetPos | Vector3 | {"x":0,"y":0,"z":0} | Finite local Unity position in physical mm, each coordinate within +/-100000. Converted once at the schema boundary. |
| OffsetRot | Vector3 | {"x":0,"y":0,"z":0} | Finite Unity Euler angles in degrees, converted once to the runtime quaternion. |
| Name | string | "" | Empty derives the normalized node name without a document write. Otherwise a valid ST identifier, unique in the document (case insensitive). |

#### 7a.104c MotionTarget

Commercial PLC point binding. The node supplies the pose. Putting `IKTarget` and
`MotionTarget` on one node prevents publication and blocks deployment.
`ik.path.generateSt` replaces path targets with MotionTargets on their original
nodes and clears the path list in one undo step. Configuration is robot-only.
Rail applies only to groups with a linked rail.

| Field | Type | Default | Description |
|---|---|---|---|
| Group | ComponentReference | null | MotionGroup by full node address. Cartesian groups require Frame; Robot groups retain WorkObject publication. |
| Frame | ComponentReference | null | Optional MotionFrame by full node address. Empty keeps WorkObject behaviour. Cartesian points publish relative to Source * Offset exactly once, with CoordSystem PCS and the same active frame at motion activation. Save/reopen retains the binding; edit/undo takes effect at next publication. |
| Variable | string | "" | ST global ARRAY OF LREAL binding. |
| Configuration | enum(Auto, FrontUpFlip, FrontUpNoFlip, FrontDownFlip, FrontDownNoFlip, BackUpFlip, BackUpNoFlip, BackDownFlip, BackDownNoFlip) | "Auto" | PTP branch; Auto chooses the closest solution. LIN and active-frame PTP retain the start branch and refuse a different choice. All nine values stay visible. |
| Rail | number or null | null | Physical mm. Null = Automatic per point at cold publication (maximum 64 points, cached per revision). A failed solve refuses the whole table. The standard nullable number editor retains null and displays Automatic. |
| CoordSystem | enum(MCS, WCS, PCS) | "PCS" | Stable publication system (plc.motion.coordSystems). |
| CountX | integer | 1 | Grid count along local X, 1..64; product of all counts at most 64. |
| CountY | integer | 1 | Grid count along local Y, 1..64. |
| CountZ | integer | 1 | Grid count along local Z, 1..64. |
| Pitch | Vector3 | {"x":0,"y":0,"z":0} | Grid spacing in physical mm, Unity axes, each coordinate within +/-10000. |

#### 7a.105 PoseSignals

Web-only development component (release gate poseSignals.publish). Standard
schema editors provide the Active checkbox, Frame enum, node pickers and PLC
input slot rows, grouped in order as Frame (Source, Frame, Reference), Position
(X, Y, Z), Orientation (A, B, C) and Status (Active, Valid).

| Field | Type | Default | Description |
|---|---|---|---|
| Source | ComponentReference | null | NodeId address, including nested occurrences; empty means the component's own node. |
| Frame | enum(World, Parent, Node) | "World" | World, parent of Source, or Reference. |
| Reference | ComponentReference | null | Required for Node; visible only in Node mode and must differ from Source. |
| X | ComponentReference | null | PLCInputFloat feedback, physical mm; Position group. |
| Y | ComponentReference | null | PLCInputFloat feedback, physical mm; Position group. |
| Z | ComponentReference | null | PLCInputFloat feedback, physical mm; Position group. |
| A | ComponentReference | null | PLCInputFloat feedback, Euler X degrees, XYZ order; Orientation group. |
| B | ComponentReference | null | PLCInputFloat feedback, Euler Y degrees, XYZ order; Orientation group. |
| C | ComponentReference | null | PLCInputFloat feedback, Euler Z degrees, XYZ order; Orientation group. |
| Active | boolean | true | Publish feedback; false publishes invalid status only. Status group. |
| Valid | ComponentReference | null | PLCInputBool feedback; Status group. |

**Authoring rules:**
- `Source` and `Reference` hold node addresses, never names or paths. Empty `Source` means the owning node. In `Frame` = `Node`, `Reference` must differ from `Source`.
- `Parent` means the parent of `Source`, independently of where the component sits.
- `X`, `Y`, `Z` use physical millimetres; `A`, `B`, `C` use right-handed glTF Euler XYZ degrees, matching the PLC robot pose convention.
- These six feedback slots publish fixed mm/degree values without a configurable scale factor. Their units are documented in the schema descriptions; the paired signal-unit and scaling-field annotations from Section 8 apply only to slots with a sibling scaling field and are omitted here.
- Only uniform positive local scale is supported throughout the source and frame ancestor chains. Invalid references, non-rigid or non-finite transforms, inactive operation and DES set `Valid` to false without publishing pose values.

Publishing runs at POST order 800, after drives, transport and legacy POST hooks.
Consumers after this slot see the current tick; PRE consumers, including the PLC
scan, see the preceding tick. Live bindings and force take precedence per slot.
Changes are batched with 0.001 mm / 0.001 degree thresholds against the last
published values. Edits, undo/redo, authority release and completed resets
republish the current pose, including validity.

#### 7a.106 LibrarySelector

Web-only authoring component on the same node as an AssetSocket, loaded on demand
through `component:LibrarySelector` (development gate `library.selector`). No units
or signal slots. Source is a URL string, not a component or asset reference.

| Field | Type | Default | Description |
|---|---|---|---|
| Source | string | "https://library.realvirtual.io/realvirtual/project.json" | HTTPS project.json URL; v1 supports only this standard hosted library. |
| Collection | string | "" | Source collection filter; empty includes all collections. |
| Search | string | "" | Case-insensitive filter on names and tags. |

The inspector provides a validated URL field with hosted-library suggestions, a
collection picker, text search and a shared keyboard-operable thumbnail list.
The current part is derived from the socket's qualified AssetReference, never
stored a second time. Choosing a part dispatches `layout.socketReplace` and uses
the existing socket transaction, undo and rebinding. `librarySelector.options`
is a read command with a `node` argument and needs no planner plugin.

The plan-2535 loader supplies the source on demand and respects its browsing
setting. Reading options or replacing a socket never attaches a library or writes
the open project's manifest. Built-in and alternative URLs are outside v1:
`library-selector-source-unsupported` reports them; a selector without a socket
reports `library-selector-no-socket`. Both retire when repaired or disposed.

#### 7a.150a StorageLocations

| Field | Type | Default | Description |
|---|---|---|---|
| `Layout` | enum(Grid, Nodes) | "Grid" | Place layout. Takes effect after reset. |
| `Aisles` | integer | 1 | Takes effect after reset. |
| `Columns` | integer | 10 | Takes effect after reset. |
| `Levels` | integer | 6 | Takes effect after reset. |
| `AislePitch` | number | 4000 | Takes effect after reset. |
| `ColumnPitch` | number | 1900 | Takes effect after reset. |
| `LevelPitch` | number | 1600 | Takes effect after reset. |
| `FirstColumnOffset` | number | 1900 | Takes effect after reset. |
| `FirstLevelOffset` | number | 0 | Takes effect after reset. |
| `SideDepth` | number | 1200 | Takes effect after reset. |
| `Sides` | enum(One, Two) | "Two" | Number of rack sides. Takes effect after reset. |
| `Capacity` | integer | - | Derived number of places. No authored default. |
| `StorageStrategy` | enum(NearestFree, Random) | "NearestFree" | Free-place selection. Takes effect immediately. |
| `RetrievalStrategy` | enum(Fifo, Random) | "Fifo" | Retrieval selection. Takes effect immediately. |
| `KeyPath` | string | "" | MUData key path to index. Empty disables the key index. Takes effect after reset. |
| `InitialFill` | number | 0 | Initial occupancy percentage. No fill without FillFromSource. Takes effect after reset. |
| `FillFromSource` | ComponentReference | null | Source template used for initial occupancy. Empty means no initial fill. Takes effect after reset. |

#### 7a.150b StorageLocation

| Field | Type | Default | Description |
|---|---|---|---|
| `Group` | integer | 0 | Place group. Takes effect after reset. |
| `Zone` | string | "" | Place zone. Takes effect immediately. |
| `Enabled` | boolean | true | Include this place. Takes effect after reset. |

#### 7a.150c StorageTransfer

A lazily registered, authorable material-flow behaviour for one storage group (`kind: storage`). DES capacity is the number of places in that group plus three (infeed, carry, outfeed). References store addresses; empty signal slots are allowed.

| Field | Type | Default | Description |
|---|---|---|---|
| `Storage` | ComponentReference | null | Storage; always visible; Takes effect after reset. |
| `Group` | integer | 0 | Storage; bounds 0..999; always visible; Takes effect after reset. |
| `Mode` | enum(Timed, External) | "Timed" | Operation; always visible; Transfer operating mode. Takes effect after reset. Timed has no effect in continuous simulation: requests only book places; the gripper moves the load units. |
| `InitialFill` | number | 0 | Operation; %; bounds 0..100; always visible; Takes effect after reset. |
| `RetrievalInterval` | number | 0 | Operation; s; bounds 0..86400; always visible; Retrieval interval in either mode; 0 disables periodic retrieval. Takes effect immediately. |
| `InfeedSensor` | ComponentReference | null | Operation; always visible; Takes effect after reset. |
| `OutfeedSensor` | ComponentReference | null | Operation; always visible; Takes effect after reset. |
| `SignalStoreRequest` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalRetrieveRequest` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalTakeRequest` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalDropRequest` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalStoreSlot` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalRetrieveSlot` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalStoreReservation` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalRetrieveReservation` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC output (read by the viewer). Takes effect after reset. |
| `SignalInfeedOccupied` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalOutfeedFree` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalStoreAck` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalRetrieveAck` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalTakeAck` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalDropAck` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalStock` | ComponentReference | null | Signals; always visible; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalFault` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). Takes effect after reset. |
| `SignalInfeedMu` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). MU id; -1 = none. Takes effect after reset. |
| `SignalCarryMu` | ComponentReference | null | Signals; visible in External; Optional signal slot, PLC input (written by the viewer). MU id; -1 = none. Takes effect after reset. |
| `TravelSpeed` | number | 3000 | Timed; mm/s; bounds > 0; visible in Timed; Takes effect immediately. |
| `LiftSpeed` | number | 1000 | Timed; mm/s; bounds > 0; visible in Timed; Takes effect immediately. |
| `TravelAcceleration` | number | 500 | Timed; mm/s²; bounds > 0; visible in Timed; Takes effect immediately. |
| `LiftAcceleration` | number | 500 | Timed; mm/s²; bounds > 0; visible in Timed; Takes effect immediately. |
| `ForkTime` | number | 8 | Timed; s; bounds 0..600; visible in Timed; Takes effect immediately. |
| `DoubleCycle` | boolean | true | Timed; visible in Timed; Takes effect immediately. |
| `MaxPendingRetrievals` | integer | 10 | Timed; bounds 0..10000; visible in Timed; Takes effect immediately. |
| `DriveTravel` | ComponentReference | null | Drives; visible in Timed; Takes effect after reset. |
| `TravelHome` | number | 0 | Drives; mm; bounds -1000000..1000000; visible in Timed; Takes effect after reset. |
| `DriveLift` | ComponentReference | null | Drives; visible in Timed; Takes effect after reset. |
| `LiftHome` | number | 0 | Drives; mm; bounds -1000000..1000000; visible in Timed; Takes effect after reset. |
| `DriveFork` | ComponentReference | null | Drives; visible in Timed; Takes effect after reset. |
| `ForkHome` | number | 0 | Drives; mm; bounds -1000000..1000000; visible in Timed; Takes effect after reset. |
| `ForkLift` | number | 50 | Drives; mm; bounds 0..500; visible in Timed; Takes effect immediately. |

`FillFromSource` belongs to `StorageLocations`. `MirrorFields` is deferred: the shared struct-list reference editor does not provide a per-row signal-slot editor. Acceptance, holding and release are step 3.3; invoking the DES skeleton reports an explicit not-implemented error.

#### 7a.107 AssetAttribution

Web-only, read-only credit at the root of an imported asset. It travels with the
node through save, reload and duplicate/copy operations. Keep its license and
change notice when redistributing the asset.

| Field | Type | Default | Description |
|---|---|---|---|
| `Creator` | string | "" | Creator or vendor credited by the source. |
| `License` | string | "" | SPDX license identifier. |
| `LicenseUrl` | string | "" | License terms URL. |
| `SourceUrl` | string | "" | Original asset source URL. |
| `Package` | string | "" | Source package identifier. |
| `Revision` | string | "" | Pinned source revision. |
| `Changes` | string | "" | Notice of conversion and other changes. |

#### 7a.108 Kicker

Kicks a dynamic MuJoCo body on contact. The Pinball example uses the default normal direction.

| Field | Type | Default | Description |
|---|---|---|---|
| Enabled | boolean | true | Enables contact kicks and feedback. |
| KickSpeed | number | 4000 | Kick speed in mm/s, 0..10000. |
| MinIntervalMs | number | 80 | Contact debounce in ms, 0..1000. |
| Direction | enum(Normal, Axis) | "Normal" | Reflect and add speed along the contact normal or set the velocity along a local axis. |
| Axis | Vector3 | {"x":0,"y":0,"z":1} | Unitless local direction in Unity coordinates. Visible only for Axis. A zero vector falls back to Normal. |
| HitSignal | ComponentReference | null | PLCInputBool feedback pulse. |

**Authoring rules:**
- Bind the feedback slot through a signal reference; no signal is created implicitly.
- Contact geometry comes from CollisionShapeSet and ContactProfile on the same node.

**Reference implementation notes (informative):**
- Normal preserves tangential velocity. Axis uses the normalized direction in the current node frame and sets linear speed to KickSpeed. Translation has no effect.
- The runtime reports accepted hits and clears each pulse before the following simulation tick. Reset clears debounce and feedback.

#### 7a.109 ResetZone

Returns a dynamic MuJoCo body to a target after it enters the local zone and the delay expires.

| Field | Type | Default | Description |
|---|---|---|---|
| Enabled | boolean | true | Enables zone detection and reset requests. |
| ZoneSize | Vector3 | {"x":200,"y":60,"z":60} | Nonnegative length, width and height in mm (sizeExtents). |
| ZoneCenter | Vector3 | {"x":0,"y":0,"z":0} | Local center in Unity coordinates (mm), converted once at the component boundary. |
| ResetTarget | ComponentReference | null | Reset pose node; empty disables automatic relocation. |
| DelayMs | number | 800 | Delay in ms from zone entry until reset, 0..10000. |
| DrainedSignal | ComponentReference | null | PLCInputBool feedback while awaiting reset. |
| ResetSignal | ComponentReference | null | Optional PLCOutputBool rising-edge reset control. |

**Authoring rules:**
- Store the reset target as a node reference, never a path string.
- Zone dimensions are length, width, height in millimetres. Zone center and target follow the containing asset; no world pose is stored.

**Reference implementation notes (informative):**
- Initial and replayed control levels establish the edge baseline; only a new rising edge requests reset. The detail-physics runtime restores the body pose and velocity.

#### 7a.110 KeyBinding

Web-only keyboard feedback scoped to the viewer that owns the component.

| Field | Type | Default | Description |
|---|---|---|---|
| Enabled | boolean | true | Enables keyboard feedback. |
| Keys | string[] | ["KeyZ","ArrowLeft"] | 1..3 distinct physical KeyboardEvent.code values, including Space. |
| Mode | enum(Momentary, Toggle) | "Momentary" | Shared hold state or latch. |
| Signal | ComponentReference | null | PLCInputBool feedback; identified hmi writer. |

**Authoring rules:**
- Choose keys from the schema enum. KeyF, KeyR and Escape are reserved. Browser shortcut chords and editable targets do not start a binding.
- An active binding takes precedence over viewer shortcuts for its physical key. Space controls Play/Pause again when no binding claims it.
- Feedback feeds a controller program; a PLC output driving another component remains controller-owned.

**Reference implementation notes (informative):**
- Momentary remains true until the last held key is released. Toggle ignores repeats. Blur, a hidden document, deactivation and disposal release feedback and held keys.

### 7b. Logic Steps

Logic steps describe sequential control logic. A node carrying a `LogicStep_*`
component is one step; **hierarchy order defines execution order** inside a
container. The top-level `LogicStep_SerialContainer` loops automatically; a
`LogicStep_SerialContainer` nested in a Serial or Parallel container runs once
per start and then finishes, so its parent continues (as in Unity). The
`Active` field on every step is an `ActiveOnly` gate (Section 7c table footnote):
`enum(Always, Connected, Disconnected, Never, DontChange)`, default `"Always"`.

`Active` is evaluated on every **top-level** logic root (a step node whose parent
is no step node — also inside a placed asset), each root on its own; `DontChange`
counts as `Always`. A root runs only while it is active for the current
connection state: it does not start (and writes nothing) while inactive — also
when the connection already exists before the model loads. On a change of the
connection state all deactivations complete before any activation starts. A
deactivated root cancels its running steps, stops the motion its steps started
and still command, and writes the output signals its set-signal steps write back
to their start value — except signals another active root writes and signals
that are bound, forced or remote-owned. A reactivated root starts again at its
first step. A simulation reset resets the outputs of the active roots the same
way, re-initialises component feedback from the plant state and then starts the
roots that are active for the current state. A runtime warns at load when an
output or a drive is shared between roots with different `Active`.

Steps marked "MAY be a no-op" have Unity-only semantics; a web runtime is
conforming when it treats them as zero-duration steps.

#### 7b.1 LogicStep_SerialContainer

Sequential container — children execute one after another.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.2 LogicStep_ParallelContainer

Parallel container — children execute concurrently; ends when all children ended.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.3 LogicStep_SetSignalBool

| Field | Type | Default | Description |
|---|---|---|---|
| `Signal` | ComponentReference | - | Bool signal to set. |
| `SetToTrue` | boolean | true | Value written to the signal. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.4 LogicStep_WaitForSignalBool

| Field | Type | Default | Description |
|---|---|---|---|
| `Signal` | ComponentReference | - | Bool signal to wait for. |
| `WaitForTrue` | boolean | true | Expected signal value. |
| `Edge` | enum(Level, Rising, Falling) | "Level" | Level waits for the expected value; Rising/Falling wait for the first false-to-true/true-to-false change after the step started (WaitForTrue is then ignored). |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

With `Edge` = `Rising` / `Falling` the signal value is sampled when the step
starts; a level that is already high (low) does not finish the step.

#### 7b.5 LogicStep_WaitForSensor

| Field | Type | Default | Description |
|---|---|---|---|
| `Sensor` | ComponentReference | - | Sensor to wait for. |
| `WaitForOccupied` | boolean | true | If true waits for occupied, otherwise for not occupied. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |
| `WaitForStopped` | boolean | false | Also requires the detected MU to be blocked by accumulation or a transport stopper. Ignored when waiting for the sensor to clear. |


#### 7b.29 LogicStep_WaitForZone

Waits until a `Zone` reports occupied (or free). The zone's Detect result is read; a zone without the Detect effect never reports occupied.

| Field | Type | Default | Description |
|---|---|---|---|
| `Zone` | ComponentReference | - | Zone to wait for. |
| `WaitForOccupied` | boolean | true | If true waits for occupied, otherwise for free. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.6 LogicStep_Delay

| Field | Type | Default | Description |
|---|---|---|---|
| `Duration` | number | 1 | Wait duration in seconds. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.7 LogicStep_DriveToPosition

Drives a Drive to a destination and waits for arrival.

| Field | Type | Default | Description |
|---|---|---|---|
| `drive` | ComponentReference | - | Drive to move. |
| `Destination` | number | 0 | Destination position in millimeters or degrees. |
| `Relative` | boolean | false | If true Destination is relative to the current position. |
| `Direction` | string | - | Reserved; consumed for parity, not evaluated by the v1 reference implementation. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.8 LogicStep_DriveTo

Same semantics as LogicStep_DriveToPosition, plus an optional destination signal: if `DestinationFromPLCOutput`
holds a value other than 0 when the logic is built, the step drives to the signal value and follows the
signal; a change during a running move takes effect on the next start.

| Field | Type | Default | Description |
|---|---|---|---|
| `drive` | ComponentReference | - | Drive to move. |
| `Destination` | number | 0 | Destination position in millimeters or degrees. |
| `DestinationFromPLCOutput` | ComponentReference | - | Optional PLCOutputFloat (Unity: *Get Position from Signal*). Not 0 at build → destination source; 0 → `Destination` is used. |
| `Relative` | boolean | false | If true Destination is relative to the current position. |
| `Direction` | string | - | Reserved; consumed for parity, not evaluated by the v1 reference implementation. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.9 LogicStep_StartDriveTo

Starts the motion without waiting for arrival.

| Field | Type | Default | Description |
|---|---|---|---|
| `drive` | ComponentReference | - | Drive to start. |
| `Destination` | number | 0 | Destination position in millimeters or degrees. |
| `Relative` | boolean | false | If true Destination is relative to the current position. |
| `Direction` | string | - | Reserved; consumed for parity, not evaluated by the v1 reference implementation. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.10 LogicStep_SetDriveSpeed

| Field | Type | Default | Description |
|---|---|---|---|
| `drive` | ComponentReference | - | Drive whose target speed is set. |
| `Speed` | number | 100 | Target speed in millimeters per second. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.11 LogicStep_StartDriveSpeed

| Field | Type | Default | Description |
|---|---|---|---|
| `drive` | ComponentReference | - | Drive to start. |
| `Speed` | number | 100 | Target speed in millimeters per second. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.12 LogicStep_WaitForDrivesAtTarget

| Field | Type | Default | Description |
|---|---|---|---|
| `Drives` | ComponentReference[] | - | Drives that must all reach their targets. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.13 LogicStep_Enable

Shows/hides a target object.

| Field | Type | Default | Description |
|---|---|---|---|
| `Target` | string | "" | Scene path of the object to enable/disable. |
| `Enable` | boolean | true | If true the target is enabled (shown), otherwise disabled (hidden). |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.14 LogicStep_Pause

Debugging breakpoint. MAY be a no-op.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.15 LogicStep_SetSignalFloat

| Field | Type | Default | Description |
|---|---|---|---|
| `Signal` | ComponentReference | - | Float signal to set. |
| `Value` | number | 0 | Value written to the signal. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.16 LogicStep_WaitForSignalFloat

| Field | Type | Default | Description |
|---|---|---|---|
| `Signal` | ComponentReference | - | Float signal to wait for. |
| `Comparison` | string | "Equals" | Comparison operator name (e.g. Equals, Greater, Smaller). |
| `Value` | number | 0 | Comparison value. |
| `Tolerance` | number | 0.0001 | Tolerance for the Equals comparison. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.17 LogicStep_GripPick

| Field | Type | Default | Description |
|---|---|---|---|
| `Grip` | ComponentReference | - | Grip that picks. |
| `Blocking` | boolean | false | If true the step waits until the pick completed. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.18 LogicStep_GripPlace

| Field | Type | Default | Description |
|---|---|---|---|
| `Grip` | ComponentReference | - | Grip that places. |
| `Blocking` | boolean | false | If true the step waits until the place completed. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.19 LogicStep_JumpOnSignal

Jumps to a named step in the parent container when the signal matches.

| Field | Type | Default | Description |
|---|---|---|---|
| `Signal` | ComponentReference | - | Bool signal evaluated for the jump. |
| `JumpOn` | boolean | true | Signal value that triggers the jump. |
| `JumpToStep` | string | "" | Step (node) name inside the parent container to jump to. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.20 LogicStep_IKPath

Starts an IKPath and waits until it ended.

| Field | Type | Default | Description |
|---|---|---|---|
| `IKPath` | ComponentReference | - | IKPath to start; the step waits until the path ended. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.21 LogicStep_SetActiveOnly

MAY be a no-op in web runtimes.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.22 LogicStep_CinemachineCamera

Unity-only camera activation. MAY be a no-op.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.23 LogicStep_StatStartCycle

Statistics cycle start. MAY be a no-op.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.24 LogicStep_StatEndCycle

Statistics cycle end. MAY be a no-op.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.25 LogicStep_StatState

Statistics state set. MAY be a no-op.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.26 LogicStep_StatOutput

Statistics output increment. MAY be a no-op.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.27 LogicStep_MechanismPath

Starts a MechanismPath and waits until it ended. A path stopped on an
unreachable waypoint does not end, so the step keeps waiting.

| Field | Type | Default | Description |
|---|---|---|---|
| `MechanismPath` | ComponentReference | - | MechanismPath to start; the step waits until the path ended. |
| `Active` | ActiveOnly | - | Connection-state gate: whether this step participates depending on the live-connection state. |

#### 7b.28 LogicStep_JavaScript

Web-only sequence step. A `WebComponent` script on the node completes it with
`self.logicStep(self.path).complete()`.

| Field | Type | Default | Description |
|---|---|---|---|
| `Active` | boolean | true | If false the step is skipped. |

### 7c. PLC Signals

Signal nodes carry exactly one of the eight PLC signal types. The signal's identity
is its scene path; `Name` (when non-empty) is the display/logical name. All eight
types share the common fields below; text signals also have `MaxLength`. Signal direction follows the PLC convention:
`PLCOutput*` is written by the PLC and read by the twin, `PLCInput*` is written by
the twin and read by the PLC.

`ActiveOnly` (the type of every `Active` field in this specification) is
`enum(Always, Connected, Disconnected, Never, DontChange)` with default `"Always"`
— see `#/$defs/ActiveOnly`.

#### 7c.1 PLCOutputBool

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type of the signal (e.g. BOOL, DINT, REAL). |
| `Settings` | object | - | Writer-specific signal settings object (e.g. { Active, Override }). |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Runtime status object; Status.Value seeds the initial signal value. |

#### 7c.2 PLCInputBool

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type of the signal (e.g. BOOL, DINT, REAL). |
| `Settings` | object | - | Writer-specific signal settings object (e.g. { Active, Override }). |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Runtime status object; Status.Value seeds the initial signal value. |

#### 7c.3 PLCOutputFloat

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type of the signal (e.g. BOOL, DINT, REAL). |
| `Settings` | object | - | Writer-specific signal settings object (e.g. { Active, Override }). |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Runtime status object; Status.Value seeds the initial signal value. |

#### 7c.4 PLCInputFloat

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type of the signal (e.g. BOOL, DINT, REAL). |
| `Settings` | object | - | Writer-specific signal settings object (e.g. { Active, Override }). |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Runtime status object; Status.Value seeds the initial signal value. |

#### 7c.5 PLCOutputInt

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type of the signal (e.g. BOOL, DINT, REAL). |
| `Settings` | object | - | Writer-specific signal settings object (e.g. { Active, Override }). |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Runtime status object; Status.Value seeds the initial signal value. |

#### 7c.6 PLCInputInt

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type of the signal (e.g. BOOL, DINT, REAL). |
| `Settings` | object | - | Writer-specific signal settings object (e.g. { Active, Override }). |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Runtime status object; Status.Value seeds the initial signal value. |

#### 7c.7 PLCOutputText

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type (e.g. STRING(40), WSTRING(80)). |
| `Settings` | object | - | Writer-specific signal settings object. |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Read-only runtime status; Status.Value seeds a string. |
| `MaxLength` | integer | 0 | Maximum length in UTF-16 code units; 0 = no signal-specific limit. Web-only; range 0..4096, effective immediately on edit, undo and redo. Unset value: `0`. |

#### 7c.8 PLCInputText

| Field | Type | Default | Description |
|---|---|---|---|
| `Global` | boolean | false | Plant interface: keep authored signal names global instead of placement-local. Web-only; naming changes require reload and signals.placementLocal. |
| `Name` | string | "" | Signal name; falls back to the node name when empty. Unset value: `""`. |
| `Comment` | string | "" | Human-readable comment shown in signal tooltips. |
| `Unit` | string | "" | Optional web-only display unit. Does not affect source units or binding scale. |
| `Format` | string | "" | Reserved web-only display format. Stored without interpretation. |
| `OriginDataType` | string | "" | Original PLC data type (e.g. STRING(40), WSTRING(80)). |
| `Settings` | object | - | Writer-specific signal settings object. |
| `Metadata` | object | - | Free-form protocol metadata object. |
| `Active` | ActiveOnly | - | Connection-state gate for the signal. |
| `Status` | object | - | Read-only runtime status; Status.Value seeds a string. |
| `MaxLength` | integer | 0 | Maximum length in UTF-16 code units; 0 = no signal-specific limit. Web-only; range 0..4096, effective immediately on edit, undo and redo. Unset value: `0`. |

### 7d. Scene & Structure

#### 7d.1 Group

Named group membership. A node MAY belong to several groups; writers serialize
additional memberships under the keys `Group_1`, `Group_2`, ... with the same shape.

**Authoring rules:**
- The first membership is the key `Group`; every further membership of the same node uses `Group_N` (`Group_1`, `Group_2`, …) with the same fields. Keys without the underscore (`Group1`) are not group memberships.
- A `Kinematic` with `IntegrateGroupEnable` collects every node whose `GroupName` matches its own `GroupName`; to put a node on an axis, give it a `Group` with that axis' group name.
- A group entry whose `_enabled` is false is ignored; the node's other entries stay valid.

**Reference implementation notes (informative):**
- Group-only nodes carry no geometry of their own after the realvirtual bake: their meshes become a partition of the enclosing chunk, which the Groups panel hides and isolates by group name.

| Field | Type | Default | Description |
|---|---|---|---|
| `GroupName` | string | "Group" | Name of the group this node belongs to. |
| `GroupNamePrefix` | string | - | Scene path of a node whose name prefixes GroupName (resolved group name = prefixNode.name + GroupName). Shown when present in the GLB, never stamped on newly authored components. |

#### 7d.2 Kinematic

Post-load re-structuring directive from the Unity Kinematic tool.

**Authoring rules:**
- With `IntegrateGroupEnable` the top-level nodes of the group `GroupName` (nodes carrying a `Group` or `Group_N` entry with that name) are re-parented under this node, keeping their world pose; a member below another member moves with its parent.
- With `KinematicParentEnable`, `Parent` identifies the new parent of this node. It follows `StoredPathValue` and the idVersion rule in Section 5a. Unity exports and other files without idVersion carry a scene-path string. A Web save with idVersion 1 stores a resolved target as an address object (address "#node-id") or preserves an unresolved path verbatim as an unresolvedPath object with a reason (for example "Arm/Axis", reason "missing").
- `Kinematic.Parent` applies only within the document being baked. It has no effect across placements. Use the flange socket for a tool on a placed robot.
- Axes nest in one of two ways: give the child axis node a `Group` whose `GroupName` is the parent axis' `GroupName` (it becomes a member of the parent), or set `KinematicParentEnable` and `Parent` on the child axis.
- The motion itself comes from a `Drive` on the same node; `Kinematic` only builds the hierarchy.

**Reference implementation notes (informative):**
- realvirtual applies the re-parenting once, before the bake (group integration first, then `KinematicParentEnable`); cycles are skipped.
- `Kinematic` is not added with `editor.addComponent`: create it with `editor.kinematize` or `editor.createKinematic` and assign parts with `editor.assignToKinematic` (registry commands, run via `web_execute`).

| Field | Type | Default | Description |
|---|---|---|---|
| `IntegrateGroupEnable` | boolean | false | If true, top-level members of the named group are re-parented under this node after load. |
| `GroupName` | string | "" | Group whose members are re-parented under this node. |
| `GroupNamePrefix` | string | "" | Scene path of a prefix node (resolved group name = prefixNode.name + GroupName). |
| `SimplifyHierarchy` | boolean | false | If true only mesh nodes of the group are re-parented. |
| `KinematicParentEnable` | boolean | false | If true this node is re-parented under Parent after load. |
| `Parent` | string | "" | New parent within the document being baked. See `StoredPathValue` and `idVersion` in Section 5a. Has no effect across placements. |

#### 7d.3 MU

Movable Unit marker: the marked node is the template that `Source`
components clone, or a pre-placed part that is live from simulation start.

**Authoring rules:**
- An `MU` node that a `Source` refers to (by name through `ThisObjectAsMU`, or the `Source` node itself) is a prototype: the `Source` spawns copies of it.
- An `MU` node no `Source` refers to is a pre-placed part: it is live in the running scene from simulation start.
- An `MU` whose collider rests on top of another `MU` is that MU's load and moves with it; one carrier can hold several loads.
- `LoadSeatDepth` is set on the carrier: a load whose collider bottom lies up to this depth below the carrier's collider top still rests on it (a part in a jig, a cap over a valve end). The load's bottom must not lie below the carrier's bottom, and its collider centre must lie inside the carrier's footprint. 0 keeps the plain contact rule.

**Reference implementation notes (informative):**
- realvirtual hides `MU` template nodes at load; only the spawned copies (and the source's ghost preview) are visible.
- Pre-placed MUs stay visible, are registered at simulation start and restored to their authored pose on reset. Loads are passive (no per-tick cost) until a `Grip` takes them off.
- realvirtual limits `LoadSeatDepth` to 80 % of the carrier's collider height and reads it at load and at every simulation reset (Web only so far; the Unity component has no such field).

| Field | Type | Default | Description |
|---|---|---|---|
| `LoadSeatDepth` | number | 0 | How deep a load may sit below this MU's collider top and still be its load, in millimetres. |

#### 7d.4 BoxCollider

Axis-aligned collider volume in node-local space (sensors, transport surfaces,
sources, sinks).

| Field | Type | Default | Description |
|---|---|---|---|
| `center` | Vector3 | - | Collider center in Unity node-local coordinates (readers negate X in glTF space). |
| `size` | Vector3 | - | Absolute box dimensions in node-local units (no coordinate flip). |

#### 7d.5 LayoutObject

Layout-planner marker on a placed library object.

| Field | Type | Default | Description |
|---|---|---|---|
| `Label` | string | "" | Display label of the placed object. |
| `CatalogId` | string | "" | Library catalog id the object was placed from. |
| `Locked` | boolean | false | If true the object is locked against layout edits. |
| `Visible` | boolean | true | Visibility of the placed object. |

#### 7d.6 Splat

Gaussian-splat placement settings.

| Field | Type | Default | Description |
|---|---|---|---|
| `InvertX` | boolean | false | Inverts the splat along X. |
| `InvertY` | boolean | false | Inverts the splat along Y. |
| `InvertZ` | boolean | false | Inverts the splat along Z. |
| `CropMinX` | number | -1000 | Local-frame crop box minimum X; splats outside the box are culled. |
| `CropMaxX` | number | 1000 | Local-frame crop box maximum X. |
| `CropMinY` | number | -1000 | Local-frame crop box minimum Y (raise to hide floor noise). |
| `CropMaxY` | number | 1000 | Local-frame crop box maximum Y (lower to hide ceilings). |
| `CropMinZ` | number | -1000 | Local-frame crop box minimum Z. |
| `CropMaxZ` | number | 1000 | Local-frame crop box maximum Z. |

#### 7d.7 AASLink

Asset Administration Shell link.

| Field | Type | Default | Description |
|---|---|---|---|
| `AASId` | string | "" | AAS identifier (e.g. 'http://smart.festo.com/aas/9992020...'). |
| `Description` | string | "" | Optional description shown in the tooltip header. |
| `ServerUrl` | string | "" | Optional AAS server URL; when empty the AASX is loaded from the local aasx/ folder. Unset value: `""`. |

#### 7d.8 AssetReference

Marks the node as a **reference node**: its subtree lives in another asset and is
grafted in during composition (Section 5b). `assetId` is the resolution key,
`path` the fallback — resolved relative to the file the reference is written in,
never relative to the root of the composition. `sha256` only detects that the
referenced asset changed; it is never a resolution key, because a corrected
library asset must reach every file referencing it.

| Field | Type | Default | Description |
|---|---|---|---|
| `assetId` | string | "" | Primary, location-independent identity of the referenced asset. Survives moving and renaming the file. |
| `providerId` | string | "" | Optional id of the provider/resolver the assetId belongs to (library, project, catalog). |
| `sourceId` | string | "" | Optional id of the source within the provider (a specific library source). |
| `path` | string | "" | Fallback locator, relative to the file this reference is written in. Used only when assetId does not resolve. |
| `sha256` | string | "" | Hex SHA-256 of the referenced bytes as of the last save. Change detection only, never a resolution key. |
| `embedded` | boolean | false | True when a flat export inlined the referenced subtree into this file; the reference is then provenance only and MUST NOT be resolved again. |
| `enabled` | boolean | true | False: the reference is kept but its content is not built. |

Writers omit `enabled` unless it is `false`. Embedded references are provenance
notes and cannot be switched (`placement-embedded-not-switchable`).
An override aimed into a disabled occurrence is retained silently; it is not an
orphaned target and applies when that occurrence is built again.

#### 7d.9 AssetOverrides

Sits on the same node as an `AssetReference` and carries what **this** file
changes in the referenced subtree — the referenced file itself is never modified.
Each patch is an RFC 7396 JSON Merge Patch over the target node's
`extras.realvirtual` (`null` deletes a field). Strength ordering and orphan
reporting are specified in Section 5b.

| Field | Type | Default | Description |
|---|---|---|---|
| `byAddress` | object | - | Address relative to the referenced asset (`#<NodeId>`, `<b>#<NodeId>`, …) → merge patch over that node's extras.realvirtual. The only map a writer produces. |
| `byNodeId` | object | - | LEGACY, read only: NodeId → merge patch, read as `byAddress['#<NodeId>']` (a `byAddress` entry wins field by field). Never written. |
| `byPath` | object | - | LEGACY, read only: node path relative to the reference node → the same merge-patch shape; resolved when applied and written back as its address, an unresolved path is kept and reported. |
| `trsByNodeId` | object | - | REMOVED: earlier drafts' part moves (local TRS by NodeId). Readers MUST NOT apply them and SHOULD report how many a file carried; writers MUST NOT write the key. |

#### 7d.10 SceneCamera

Authored camera start preset, written on the scene root node. Field-identical to
the per-model camera preset a viewer keeps outside the file, so moving a preset
into the file (or back out) is lossless.

| Field | Type | Default | Description |
|---|---|---|---|
| `px` | number | - | Camera position X. |
| `py` | number | - | Camera position Y. |
| `pz` | number | - | Camera position Z. |
| `tx` | number | - | Orbit target X. |
| `ty` | number | - | Orbit target Y. |
| `tz` | number | - | Orbit target Z. |
| `duration` | number | 1 | Tween duration when moving to the preset, in seconds; consumers clamp to [0.05, 60]. |
| `savedAt` | number | - | Wall-clock timestamp (milliseconds since the Unix epoch) the preset was saved, for display only. |
| `source` | enum(user, author) | "author" | Origin of the preset: 'author' when it came with the file, 'user' when a viewer user saved it. |

#### 7d.11 PlacementMeta

Marks the node as a **layout placement** and carries the placement data an
`AssetReference` cannot express. Its *presence* is normative: a node carrying
`PlacementMeta` is a placement of the containing scene, and a reference node
without it is not — that is how a placement is told apart from a reference an
author wrote by hand. A placement node also carries the reserved `NodeId` key as
its stable identity, and a writer re-saving the scene MUST update the node with
the matching `NodeId` in place rather than append a second one.

A Gaussian-splat placement carries **no** `AssetReference` at all — a reference
points at a glTF asset by definition — and puts its catalog identity in
`catalogId` instead. `visible` lives here because glTF has no visibility flag, so
a hidden placement would otherwise come back visible on the next load.

| Field | Type | Default | Description |
|---|---|---|---|
| `catalogId` | string | "" | Catalog entry id of the placed asset. Written only when the node carries no AssetReference to hold it (the splat case). |
| `splatUrl` | string | "" | Source of the Gaussian splat this placement renders. When set, the placement has no glTF asset. |
| `visible` | boolean | true | False when the user hid the placement. Absent means visible. |
| `signalMappings` | object[] | - | Live-signal bindings of this placement, stored verbatim; unknown members of an entry MUST round-trip unchanged. |

#### 7d.11b IntegratedReference

WEB-native provenance of a reference integrated into owned document content. This
data-only component is created by the integration operation, never by Add Component;
all inspector fields are read-only. It claims its node and declares a chunk boundary,
so the integrated part remains movable and hideable as one unit (E8).

**Authoring rules:**
- `Binding` and `Baseline` are archive text, not active references; generic reference visitors MUST NOT parse or rewrite them.
- `SourceSha256` selects the source ID list in the default scene's IntegratedSources dictionary; source IDs and fingerprints retain their original order.
- A duplicate derives its owned IDs from the new archive root and remaps its own saved binding; the original `Baseline` is retained.

**Reference implementation notes (informative):**
- A carried inner archive may acquire different external address values or scope qualifiers during an outer integration. The retained fingerprint cannot undo that rebase from the current archive fields alone; comparison handles this known limitation separately.

| Field | Type | Default | Description |
|---|---|---|---|
| `Binding` | string | - | Original reference, overrides and placement metadata as canonical JSON text. |
| `SourceSha256` | string | - | Digest of the original part bytes and key of its source ID list. |
| `PayloadSha256` | string | - | Digest of the effective captured payload. |
| `IntegratedAt` | string | - | ISO 8601 timestamp of the integration. |
| `Recursive` | boolean | - | Inner placements were integrated in the same operation. |
| `IdRule` | integer | - | Frozen ID derivation rule; the supported value is 1. |
| `RootMerges` | boolean | - | The content root coincides with the former reference node. |
| `Baseline` | string | - | Eight lowercase hex fingerprint digits per source ID. |

#### 7d.12 SceneSettings

Workspace settings of a scene, written on the scene root node. These belong to
the scene as a whole rather than to any node: the library catalogues its
placements are drawn from, the layout grid it was laid out on and the fixed
simulation step it runs with, plus its authored start layout and receiver
workspace lock (web-only). A consumer
that finds no `SceneSettings` block falls back to its own defaults; an **absent**
field means "the file has no opinion" and MUST NOT be confused with a field
carrying the default value. Normally only the former may be overridden by a user
preference. An explicit browser sound choice always takes priority over `StartSound`.

| Field | Type | Default | Description |
|---|---|---|---|
| `catalogUrls` | string[] | - | Library catalogue URLs the scene draws its placements from. |
| `gridSizeMm` | number | 500 | Layout grid and translation snap step, in millimetres; must be greater than 0. Absent leaves the viewer preference unchanged. Authored through `planner.setGridSize`, with undo/redo and immediate grid/snap updates. |
| `physicsEnabled` | boolean | - | Opts this scene into zone physics in an internal viewer; absent keeps the viewer preference. Takes effect when the model is loaded again. |
| `fixedTimeStepHz` | number | 60 | Fixed simulation step rate of the scene, in steps per second (hertz): one of 60, 100, 250, 500, 1000. Every component integrates with the step 1/fixedTimeStepHz. Only the main model decides; a placed model's value is ignored. Absent keeps the viewer default of 60 Hz. A change takes effect at the next simulation reset or load. |
| `collisionPairs` | enum(Marked, Automatic) | "Marked" | Collision pair selection: `Marked` uses the existing authored roles; `Automatic` derives pairs from the model's kinematics (Commercial). Absent means no opinion and falls back to `Marked`. Only the main model decides; a placed model's value is ignored. A change takes effect at the next simulation reset or load. |
| `collisionStartToleranceMm` | number | 0.5 | Allowed relative translation of a start contact in mm; must be greater than 0. Visible only when `collisionPairs` is `Automatic` (Commercial). Absent means no opinion and falls back to 0.5 mm. Only the main model decides; a placed model's value is ignored. A change takes effect at the next simulation reset or load. |
| `collisionStartToleranceDeg` | number | 0.1 | Allowed relative rotation of a start contact in degrees; must be greater than 0. The angle times half the body diagonal must also stay within `collisionStartToleranceMm`. Visible only when `collisionPairs` is `Automatic` (Commercial). Absent means no opinion and falls back to 0.1 degrees. Only the main model decides; a placed model's value is ignored. A change takes effect at the next simulation reset or load. |
| `ViewerUi` | enum(Always, DesktopOnly, Never) | "Always" | Show the viewer interface on all devices, on desktop only or nowhere. Applies immediately. |
| `StartSound` | enum(Muted, On) | "Muted" | Document sound fallback. Applies immediately. Playback needs a user gesture. |
| `StartEnabled` | boolean | true | Presence selects the entire SceneSettings start block; false disables it without falling back to WebStartLayout. |
| `StartMode` | enum(keep, hmi, commissioning, des, planner) | "keep" | Workspace mode; keep leaves the current mode. |
| `StartSimState` | enum(keep, play, pause) | "keep" | Simulation state; play resumes without resetting. |
| `StartSpeedFactor` | number | 0 | Simulation speed multiplier (x); 0 keeps the current speed, otherwise 0.01 to 100. Unset value: `0`. |
| `StartUseCamera` | boolean | false | Use the authored camera pose. |
| `StartCameraPosition` | Vector3 | {"x":0,"y":0,"z":0} | Camera position in Unity coordinates, mm. |
| `StartCameraTarget` | Vector3 | {"x":0,"y":0,"z":0} | Camera look target in Unity coordinates, mm. |
| `StartCameraProjection` | enum(keep, perspective, orthographic) | "keep" | Camera projection; keep leaves the current projection. |
| `StartCameraFov` | number | 0 | Vertical field of view in deg; 0 keeps the current value, otherwise 10 to 120. Unset value: `0`. |
| `StartCameraOrthoHeight` | number | 0 | Visible orthographic height in mm; 0 keeps the current value, otherwise 1 to 10000000. Unset value: `0`. |
| `StartGroupIsolation` | string | "" | Isolated group name; empty clears isolation. Unset value: `""`. |
| `StartAutoFilters` | object[] | [] | Component visibility filters: ComponentType (string, empty by default) and Hidden (boolean, false). |
| `StartPanels` | object[] | [] | Panel opener kind, target reference, open state, CSS-px position and size, and collapsed state. |
| `StartOverlays` | object[] | [] | Overlay category and Visible (boolean, true); Category defaults to tooltips and uses the schema enum. |
| `StartGroups` | object[] | [] | Group (string, empty by default) and Visible (boolean, true). |
| `StartRenderMode` | enum(keep, simple, default, toon, raytraced) | "keep" | Render mode; keep leaves the current mode. |
| `ShareLockMode` | enum(none, viewer, hmi, commissioning, des, planner) | "none" | Workspace lock for receivers; none supplies no model lock. Deployment and share-link locks take precedence; the demo viewer lock is the fallback. Applies on the next receiver open, behind development gate share.modeLock. |
| `ShareEditLocked` | boolean | false | Receivers cannot change the model: every model edit is refused, the editor and planner workspaces stay closed and the PLC code is read-only; viewing, simulating and operating remain. Applies on the next receiver open, behind development gate share.modeLock. |
| `ShareExportLocked` | boolean | false | Receivers cannot save, save as, export (GLB, USD, PLC source), share again or copy the model into a project or library, also not through AI tools. Not copy protection: the model data reaches the receiver's browser. Applies on the next receiver open, behind development gate share.modeLock. |
| `SuppressGround` | boolean | false | Hides the viewer floor and its mirror for models with their own floor. Takes effect the next time the document is opened. An explicit `true` or `false` overrides the legacy root hint `realvirtual.SuppressGround`. If omitted, the hint still applies. |

**Document presentation.** `ViewerUi` and `StartSound` are independent root fields
edited through `sceneSettings.patch` even with a legacy layout. Neither enables the layout.
A hidden interface leaves the viewport, operator controls, required notices and consent dialogs.
There is no exit button. The document author must provide any required navigation.

**Start layout source.** The 16 layout fields from `StartEnabled` to `StartRenderMode` are the current authoring format.
If the main root's `SceneSettings` has an own `StartEnabled` field, its start
block wins **as a whole**, including when `StartEnabled` is `false`. Missing
start fields use their schema defaults; fields are never mixed with
`WebStartLayout`. Without `StartEnabled`, the legacy `WebStartLayout` block
(§7d.14b) remains the source, if present. Reading or saving a legacy model does
not migrate it. Start and sharing fields from placements are ignored and do
not carry into the parent model.

Start fields retain the legacy types, units and defaults: camera vectors use
Unity coordinates in mm, panel geometry uses CSS px, and `0` for speed, FOV or
orthographic height means keep the current value. The nested list entries are:

- `StartPanels`: `Kind` (string, default `""`), `Target` (ComponentReference,
  default `null`, object-form NodeId address), `Open` (boolean, default `true`),
  `X`, `Y`, `W`, `H` (numbers in CSS px, minimum and default `0`), and
  `Collapsed` (boolean, default `false`). A zero width or height uses the panel's
  standard size while retaining its position.
- `StartAutoFilters`: `ComponentType` (string, default `""`) and `Hidden`
  (boolean, default `false`).
- `StartOverlays`: `Category` (schema overlay-category enum, default `tooltips`)
  and `Visible` (boolean, default `true`).
- `StartGroups`: `Group` (string, default `""`) and `Visible` (boolean,
  default `true`).

**Authoring and application.** `sceneSettings.patch` accepts a `fields` object
containing only `ViewerUi`, the `Start*` fields above, `SuppressGround` and the three
`Share*` fields. It validates against
the schema without coercion and records one undoable document transaction. The
first layout edit atomically adds `StartEnabled: true` unless explicitly supplied,
and edits limited to presentation, ground or sharing never enable the start block. Model settings > Start authors
this format for new models. With `WebStartLayout` active, it continues to show
and edit that component through `component.setFields`, with the same document
history and undo behavior as existing models.

`layout.capture` writes one `sceneSettings.patch` for a SceneSettings source or
when neither source exists; with the legacy source active it continues writing
`WebStartLayout`. Save the document to persist the edit. Authored start and
sharing changes apply on the next document open; `layout.apply` also applies
the selected start block immediately without writing the file. Application
follows mode, windows, camera, visibility and simulation; it never resets the
simulation. An explicitly requested editor skips the start layout. Receiver
locks are activated before layout application, so `StartMode` cannot override
them. Missing panel openers or targets are reported and skipped.

**Receiver lock (development).** Gate `share.modeLock` controls the Sharing
group, the Share dialog's workspace choice and link/model lock application;
start-layout coexistence is ungated. The first valid, registered
mode wins: deployment `settings.json` `mode.lock` > share metadata
`rv_share.mode` > `SceneSettings.ShareLockMode` > demo viewer lock. Link/model
locks accept `viewer`, `hmi`, `commissioning`, `des` or `planner`, never `editor`;
invalid or unavailable modes fall through to the next source. `none` does not
cancel a higher-priority lock or the demo fallback.

A receiver is a document opened by share boot (provenance `share`,
`share-encrypted` or `own-url`), or a document delivered by the deployment while
`hostedDeploy` is true. A locally linked project, including a `customer` project,
or a project deep link without hosted delivery does not qualify. Link, model
and demo locks belong to the current logical document open; a document/project
switch releases them and reevaluates the new origin. Internal reloads retain
the open's origin and policy. Deployment locks persist across document changes;
stale loads cannot install a lock for a newer open. See
[receiver workspace locks](../../doc-webviewer.md#receiver-workspace-locks-development)
for TopBar and transient-edit behavior.

**Receiver restrictions (development).** For the same receivers and behind the
same gate, `ShareEditLocked` and `ShareExportLocked` of the main model's
`SceneSettings` apply for the current logical document open and are released by
a document/project switch. They never apply to the author's own project. They
are a lock of the application and its commands (UI and AI tools alike), not copy
protection: a receiver's browser holds the model bytes. `ShareEditLocked`
without `ShareExportLocked` still lets a receiver save an unchanged copy into an
own project, where it is editable.

#### 7d.13 ConnectionMode

Simulation / PLC start mode of a model, on a dedicated node (one per model). It
decides the connection state the viewer starts in, which gates every logic root
with `Active: Connected` / `Disconnected`: `Simulation` starts **disconnected**,
so a virtual PLC (roots with `Active: Disconnected`) runs; `PLC` starts
**connected**, so a real PLC owns the outputs.

**Authoring rules:**
- At most one `ConnectionMode` per model; a reader uses the first one it finds.
- Without the component the viewer starts in Simulation; takeover defaults to `Model`.

**Reference implementation notes (informative):**
- The viewer applies `StartMode` at load, before the logic starts. A Simulation / PLC toggle next to the simulation controls switches the state and writes `StartMode` back into the document, so the next save keeps it.
- With `Takeover` set to Model, the first interface write to a model output switches to PLC (shown as "PLC (interface)"); on disconnect the viewer holds PLC until the user switches. The user may override takeover with the toggle.
- With `Takeover` set to Signal, an enabled, connected interface owns only the model outputs it announces, before its first value. Inputs and the SIM_ helper signals are excluded. The connection state stays unchanged and the toggle stays available; each owner is released 800 ms after disconnect or withdrawal. Two owners on one output produce an external-output-conflict problem. Switching to Signal while the model runs is a controlled stop: axes driven by newly claimed signals stop (one info problem names them), level commands such as a jog or a cylinder Out resume from their stored level, and positioning or edge-triggered commands need a new start (a component that only follows a destination value needs a changed destination).

| Field | Type | Default | Description |
|---|---|---|---|
| `StartMode` | enum(Simulation, PLC) | "Simulation" | Mode at load: Simulation = connection state Disconnected (virtual PLC runs), PLC = Connected (a real PLC owns the outputs). |
| `Takeover` | enum(Model, Signal) | "Model" | Model: the first interface write takes over the whole model. Signal: an interface drives only the outputs it announces; everything else stays simulated. Switching to Signal at runtime is a controlled stop: axes of newly claimed signals stop, jog and cylinder levels resume, positioning needs a new start (a component that only follows a destination value needs a changed destination). |

#### 7d.14 WebOperatorPanel

A `WebOperatorPanel` in the main model or a placement presents a JSON configuration as
a window or floating controls with
IEC control-box devices: illuminated push buttons, two-position selector
switches, emergency stops, setpoint sliders, numeric readouts, a stack light,
title-bar chips and a status line.
Buttons, selectors and E-stops write PLC inputs; lamps show PLC outputs. The
whole panel is the `Config` string — no code. Pure UI metadata, no Unity
runtime function.

Two devices are analog (format version 1, added for policy-driven machines
whose command is a value and not a bit): a `sliders` entry WRITES a number to
its signal, live while dragged, and a `readouts` entry READS a signal and
shows its value with a unit. Every other device is boolean, as a control box
is. Both lists are optional and a panel without them behaves exactly as
before.

The `Config` JSON (format version 1) carries `version`, `id`, `title`, optional
`width` / `position` / `columns`, the optional window keys `resizable` and
`height`, the device lists `buttons`, `selectors`,
`estops`, `stackLight`, the optional analog lists `sliders` and `readouts`,
optional `chips`, the ordered `status` rules and an
optional `restart` sequence. Devices sit on a grid (1-based `row` / `col`);
devices sharing a cell stack, and a device may widen itself across columns
with `span`. Conditions are data:
`{ "signal": "S", "is": true }`, `{ "all": [ ... ] }`, `{ "any": [ ... ] }`,
`{ "not": { ... } }`. The full field list, the IEC colour rules and examples
are served by the MCP guide `web_help("operator-panel")`.

**Authoring rules:**
- `Config` must parse as JSON and validate; a reader reports each problem with its JSON path (for example buttons[3].signal 'BT9' not found in model) and renders the window disabled with the messages instead of working controls.
- Every signal `Config` names must exist in the model; a button writes true while held and false on release, a selector writes the value of its position, an E-stop is normally closed (pressed writes false).
- A `sliders` entry needs `min` and `max` with `max` greater than `min`, an optional `step` greater than 0, and writes the dial's value to its signal as a number; a non-finite value is never written. A `readouts` entry writes nothing — it shows `signal * scale` with `decimals` digits, and `--` while the panel is not connected or the value is not finite.
- A `readouts` entry names EITHER `signal` (one value) OR `signals` (a vector of 2 to 4, shown as one instrument with one legend and an optional `componentLabels` caption per component) — never both and never neither. There is no readout that shows an image; a camera view is not expressible in a panel today.
- Several panels can share an area. `Dock` places windows when `Config` has no position.
- With development gate hmi.gameView closed, the viewer ignores all five presentation fields and preserves them on save. All panels run as windows. The viewer interface stays available and only the browser sound preference applies. Both presentation writes are refused.

**Reference implementation notes (informative):**
- Authoring by MCP: the commands `editor.addComponent` (adds the component) and `editor.setField` (sets `Config` valueJson = the JSON as a JSON string) run via `web_execute`, `web_editor_save` stores it in the GLB; a field edit re-renders the window without a reload.
- The inspector edits `Config` as a monospace JSON field, validated on blur; text that is not JSON is never applied. An unusable panel is also listed in the Problems panel.

| Field | Type | Default | Description |
|---|---|---|---|
| `Title` | string | "" | Window title; empty uses the title in Config. Unset value: `""`. |
| `Config` | string | "" | The operator panel as a JSON string (version, id, title, buttons, selectors, estops, sliders, readouts, stackLight, chips, status, restart). Must parse and validate; every signal it names must exist in the model. |
| `Dock` | enum(top-left, top-right, bottom-left, bottom-right) | "top-left" | Screen corner the window first appears in when Config has no position; several panels in one corner stack. |
| `Placement` | enum(Window, Floating) | "Window" | Window or controls directly over the viewport. |
| `Area` | enum(bottom-left, bottom-right, middle-left, middle-right) | "bottom-right" | Screen area for floating controls. |
| `ShowOn` | enum(All, Desktop, Mobile) | "All" | Only matching devices start a panel controller. |
| `StartCollapsed` | boolean | false | If true the window starts collapsed to its title bar (chips, stack light and the E-stop stay reachable). |

```json
{ "WebOperatorPanel": { "Title": "Operator panel", "Dock": "top-left", "StartCollapsed": false, "Config": "{\"version\":1,\"id\":\"cell-panel\",\"title\":\"Cell\",\"buttons\":[{\"label\":\"Start\",\"signal\":\"S_Start\",\"capColor\":\"green\",\"row\":1,\"col\":1}],\"selectors\":[],\"estops\":[],\"stackLight\":[],\"status\":[{\"kind\":\"idle\",\"tone\":\"neutral\",\"text\":\"READY\"}]}" } }
```

#### 7d.14c AssetSocket

Authorable socket declaration on a snap node, without a runtime class or a bake
boundary. The component claims its node. It has no units and no signal slots.
The socket is a leaf in its own document: no authored children and no own mesh.
Editor commands refuse child creation, cloning, import and reparenting under a
socket, and refuse adding the declaration to a node with children or a mesh.
Fields of an existing declaration remain editable while the socket is filled.
A legacy violation is reported on load as one `socket-not-empty` error per socket;
materialisation remains unchanged. These authored children are treated as tool
content and are lost on save, so they must be moved out of the socket.
`socketContentRoot(socket)` returns the socket itself only while tool content is
materialised and registered, otherwise null. `socketContentRevision(socket)`
increments once per successful registration and once per removal; empty, pending
and failed registration do not increment it. Reading either helper creates no state.

| Field | Type | Default | Description |
|---|---|---|---|
| `Accepts` | string[] | ["robotflange"] | Accepted counter-snap type ids. Empty accepts nothing. |
| `ActiveTcp` | ComponentReference | null | Initial TCP in the mounted tool. Stored with the effective tool reference. |
| `Flip` | boolean | false | Reserved until the seat is implemented; currently has no effect. |

The Accepts field uses the standard string-list editor, offering standard snap
types (convroll, convchain, robotmount, robotflange, robottcp) and custom types
declared by snap nodes in the loaded document. Unknown input is refused. Flip
uses the standard boolean editor. Displaying defaults never writes the file.

Until seating is supported, the tool origin lies on the socket frame. The first
Accepts-matching counter-snap in document order must be at that origin (within
0.1 mm and 0.01 rad of identity), with its +Z pointing into the tool. An offset
or rotated counter-snap refuses attachment without an edit or history step.
If already stored, it produces the document-scoped `socket-counter-snap-offset`
Problem. A socket on another carrier is an output, never a tool counter-snap.
Socket matching uses Accepts and the declared frame, independently of static
snap flow letters and outward-by-position alignment.

The optional tool value is the socket node's AssetReference. An empty socket is
valid and creates no reference Problem. A placed socket stores its value under
AssetOverrides.byAddress on the outermost placement. Attach and detach use the
existing setField on that placement's complete byAddress value, preserving other
overrides. Detach retains AssetReference: {} in the patch; it does not remove the
entry. No transform override
is written. Live socket rebuilding and seating are separate instancer work.

Save inventories and cycle checks include AssetReference values inside override
patches at any depth, for all documents and component types. Empty references
contribute no dependency. SHA and bounds stamping remain separate.

#### 7d.14a WebPivot

Unity marker. Its node position is the placement pivot and contact point,
overriding the bounds bottom-center. The normal Add Component workflow can
author it; no runtime component is constructed. `MountHeight` is a web-only
field (component-model rule 9); Unity does not know it, and its default 0 keeps
the Unity behaviour.

| Field | Type | Default | Description |
|---|---|---|---|
| `MountHeight` | number | 0 | Web-only: height of the mounting plane (the pivot) above the floor in mm (0 to 20000) when the part is placed in the layout planner. 0 = placed on the floor or dropped to the surface below. Above 0 the part hangs at this height; Drop to surface does not pull it down. |

#### 7d.14b WebStartLayout

**Deprecated: use `SceneSettings.Start*` fields (§7d.12) for new models.**
Existing models continue to work unchanged: their blocks remain readable, writable
and saved as `WebStartLayout`.
When `SceneSettings.StartEnabled` is present (even `false`), the SceneSettings
start block wins as a whole; missing values use schema defaults rather than
legacy fields. Otherwise `WebStartLayout` remains the source for Apply, Capture
and the Start inspector, which edits it through `component.setFields`.

Authored start layout of the main document. Applied after the document opens,
including its mode and UI restore; ignored in placements and when the editor
was explicitly requested. Missing panel openers or unresolved targets are
reported and skipped. Applying changes runtime presentation only; **Capture
current layout** records the current values as one undoable component edit.

| Field | Type | Default | Description |
|---|---|---|---|
| `Enabled` | boolean | true | Apply this layout when the document opens. |
| `Mode` | enum(keep, hmi, commissioning, des, planner) | "keep" | Workspace mode; keep leaves the current mode. |
| `SimState` | enum(keep, play, pause) | "keep" | Simulation state; play resumes without resetting. |
| `SpeedFactor` | number | 0 | Simulation speed multiplier (x); 0 keeps the current speed, otherwise 0.01 to 100. Unset value: `0`. |
| `UseCamera` | boolean | false | Use the authored camera pose. |
| `CameraPosition` | Vector3 | {"x":0,"y":0,"z":0} | Camera position in Unity coordinates, mm. |
| `CameraTarget` | Vector3 | {"x":0,"y":0,"z":0} | Camera look target in Unity coordinates, mm. |
| `CameraProjection` | enum(keep, perspective, orthographic) | "keep" | Camera projection; keep leaves the current projection. |
| `CameraFov` | number | 0 | Vertical field of view in deg; 0 keeps the current value, otherwise 10 to 120. Unset value: `0`. |
| `CameraOrthoHeight` | number | 0 | Visible orthographic height in mm; 0 keeps the current value, otherwise 1 to 10000000. Unset value: `0`. |
| `GroupIsolation` | string | "" | Isolated group name; empty clears isolation. Unset value: `""`. |
| `AutoFilters` | object[] | [] | Component visibility filters: ComponentType (string, empty by default) and Hidden (boolean, false). |
| `Panels` | object[] | [] | Panel opener kind, target reference, open state, CSS-px position and size, and collapsed state. |
| `Overlays` | object[] | [] | Overlay category and Visible (boolean, true); Category defaults to tooltips and uses the schema enum. |
| `Groups` | object[] | [] | Group (string, empty by default) and Visible (boolean, true). |
| `RenderMode` | enum(keep, simple, default, toon, raytraced) | "keep" | Render mode; keep leaves the current mode. |

Each `Panels` entry has `Kind` (string, default `""`), `Target`
(ComponentReference, default `null`, stored as an object-form NodeId address),
`Open` (boolean, default `true`), `X`, `Y`, `W`, `H` (numbers in CSS px,
minimum and default `0`), and `Collapsed` (boolean, default `false`). A zero
width or height uses the panel's standard size while retaining its position.

#### 7d.14d Transparency

Web-authored visual behaviour (no Unity counterpart). A true PLC output multiplies
all individual subtree mesh materials by `Opacity`; false restores their original
identities. Materials and textures shared with neighbours remain untouched. MU and
Source subtrees and merged chunk meshes are excluded. The component declares
`bake:keep`, `ownsMaterial`, `authorable` and `pick:none`; a chunk descendant keeps
its own role and is reported as `TRANSPARENCY_CHUNK_SKIPPED`.

| Field | Type | Default | Description |
|---|---|---|---|
| `SignalTransparent` | ComponentReference | - | PLCOutputBool slot selecting transparency; unbound = opaque. |
| `Opacity` | number | 0.35 | Dimensionless authored-opacity multiplier, clamped to 0.05..1; editor step 0.05. |

The visual state is first applied after scene readiness, re-applied after reset and
corrected after another material owner replaces a slot. Authoring loads are inert;
both asset and scene exports write authored materials. A keep boundary can increase
draw calls: measure the keep-mesh delta at each intended installation before use.

```json
{ "Transparency": { "SignalTransparent": { "type": "ComponentReference", "address": "#signal-id", "componentType": "realvirtual.PLCOutputBool" }, "Opacity": 0.35 } }
```

#### 7d.15 InstanceScope

Signal scope of an embedded copy. Two copies of the same asset that are part
of one document (not placements) would share every signal the runtime
generates for them (behavior and material-flow signals, a sensor's occupied
signal), because those names are scoped only by a placement root. An
`InstanceScope` on the root of each copy gives it its own scope: generated
signal names below it become `<prefix>.<name>`, where the prefix is the NAME
of the node `PrefixNode` points at, or of the node carrying the component when
`PrefixNode` is empty. Authored signal names stay unchanged, exactly as inside
a placement.

**Authoring rules:**
- Put one `InstanceScope` on the root node of each embedded copy; inside a placement it adds one more link to the scope chain (placement name, then prefix, then signal name).
- `PrefixNode` is resolved like `Group.GroupNamePrefix`: its node's name is used, so the prefixes of two copies must differ for their signals to separate.
- Without the component nothing changes: every signal name stays as it was.

**Reference implementation notes (informative):**
- Two embedded copies without the component that claim the same signal name are listed in the Problems panel as instance-signal-collision (one entry per name, with every claiming node path). It is a warning only; the copies keep sharing the signal.
- Two path nodes with the same path id are listed as path-id-collision; path ids stay global and routing is unchanged.

| Field | Type | Default | Description |
|---|---|---|---|
| `PrefixNode` | ComponentReference | - | Node whose name is the signal prefix; empty uses the node carrying the component. |

```json
{ "InstanceScope": { "PrefixNode": { "type": "ComponentReference", "path": "Agv_2/Label" } } }
```

### 7e. Recording

#### 7e.1 DrivesRecorder

Playback settings for a recorded drive sequence.

| Field | Type | Default | Description |
|---|---|---|---|
| `PlayOnStart` | boolean | true | If true playback starts automatically on simulation start. |
| `ReplayStartFrame` | number | 0 | First frame of the replay range. |
| `ReplayEndFrame` | number | 0 | Last frame of the replay range; 0 = to end. Unset value: `0`. |
| `Loop` | boolean | false | If true the replay loops. |
| `DrivesRecording` | object | - | Inline recording data (Unity ScriptableObject serialization). |
| `Active` | ActiveOnly | - | Connection-state gate: controls playback in connected/disconnected mode. |

#### 7e.2 DrivesRecording_compact

Compact drive recording: `positions[frame * driveCount + driveIndex]`.

| Field | Type | Default | Description |
|---|---|---|---|
| `fixedDeltaTime` | number | 0.02 | Fixed timestep of the recording in seconds. |
| `numberFrames` | number | 0 | Number of recorded frames. |
| `driveCount` | number | 0 | Number of recorded drives. |
| `drives` | object[] | - | Array of { id, path } drive descriptors. |
| `sequences` | object[] | - | Optional array of { name, startFrame, endFrame } named sequences. |
| `positions` | number[] | - | Flat drive positions array indexed as positions[frame * driveCount + driveIndex]. |

#### 7e.3 ReplayRecording

Signal-triggered replay of a named sequence.

| Field | Type | Default | Description |
|---|---|---|---|
| `Sequence` | string | "" | Name of the sequence inside the recording to replay. |
| `StartOnSignal` | ComponentReference | - | Bool signal that starts the replay on a rising edge. |
| `IsReplayingSignal` | ComponentReference | - | Bool signal set true while the replay is running. |
| `Active` | ActiveOnly | - | Connection-state gate: controls replay in connected/disconnected mode. |

### 7f. Reserved

- **`Drive_CAM`** — present in Unity exports; not yet consumed by the reference
  implementation. Reserved for a future minor version; readers MUST ignore it.

### 7g. Connections

Typed, directed connections between components. A connection is a named
**bidirectional call**: the source invokes the target with request parameters,
the target answers — usually deferred through a reply handle — with response
parameters. Edges are stored as a flat list (serialization truth); readers
build any adjacency index at runtime. Readers MUST ignore a missing
`Connections` block (older assets load unchanged) and MUST treat edges whose
`source`/`target` paths do not resolve as inactive.

Built-in, engine-semantic types (currently `StopOnExit`) are registered in
reader code and need no `connectionTypes` entry. `StopOnExit` links a sensor
(source) to a station (target): an MU reaching the sensor is stopped — on an
accumulating transport surface as a single-MU hold (the belt keeps running),
otherwise (or for instanced MUs) by stopping the surface's drive — handed to
the station as a reference (`onArrival(mu)`) and released with `mu.release()`.

Note: the top-level `Connections` block is distinct from the
`ProcessingUnit.connections` component property (pipe network fan-in/out) —
the names collide, the data does not.

#### 7g.1 Connections

Scene-level container, typically carried on the root node.

| Field | Type | Default | Description |
|---|---|---|---|
| `connections` | array | - | Flat edge list (RvConnection records). 1:n fan-out/fan-in via repeated source/target paths. |
| `connectionTypes` | array | - | User-defined connection type signatures (ConnectionType records). |

#### 7g.2 RvConnection

One directed connection edge.

| Field | Type | Default | Description |
|---|---|---|---|
| `id` | string | - | Stable edge id, unique within the scene. |
| `source` | string | - | Slash-separated node path of the source (caller) end. |
| `target` | string | - | Slash-separated node path of the target (callee) end. |
| `type` | string | - | Connection type name — built-in (StopOnExit) or user-defined via connectionTypes. |
| `config` | object | - | Type-specific per-edge configuration, e.g. `{ "ProcessTime": 3.0 }` for StopOnExit. |

#### 7g.3 ConnectionType

User-defined connection type signature — makes a GLB self-describing: the
viewer renders typed inspector fields and validates call parameters without
any code. Parameter wire types are `bool`, `int`, `float`, `string`.

| Field | Type | Default | Description |
|---|---|---|---|
| `type` | string | - | Type name referenced by RvConnection.type. |
| `request` | object | - | Request parameter schema: parameter name to wire type (bool, int, float, string). |
| `response` | object | - | Response parameter schema: parameter name to wire type (bool, int, float, string). |

## 8. Vocabulary (Custom Keywords)

`rv-odt.json` uses the following custom keywords beyond JSON Schema 2020-12.
Generic JSON Schema validators MUST ignore unknown keywords, so rv-odt.json remains
a valid 2020-12 schema.

Property `description` texts are **informative**: they are maintained in
`rv-odt.json` (the single source for inspector tooltips, add-ons and third-party
tools) and mirrored into the Section-7 tables of this document.

- **`enumGates`** *(object, OPTIONAL, on enum properties)* —
  Maps enum values to release gate IDs. Readers MUST accept every declared value.
  Tools MAY offer or write a gated value only when its gate is open. Published
  tables omit values whose gates are closed.
- **`authoringDefault`** *(OPTIONAL, same type as the property)* —
  Supplies the initial value when adding a component. If its release gate is
  closed, tools use `default` instead. When loading a component, readers MUST
  use only `default` for missing properties.
- **`patternHint`** *(string, required on checked string properties with `pattern`)* —
  English explanation used as the pattern rejection message, without a final period.
  It is structural validation metadata and is available without loading UI annotations.
- **`refSignalTypes`** *(array of strings, OPTIONAL, on ComponentReference properties or lists without `signal`)* —
  Declares an observational reference accepting any listed PLC signal type. It uses
  the standard reference picker and confers no control or feedback slot authority.
  The list names the signal family (Bool/Float/Int). For newly annotated fields, it includes only the direction the field reads (Output) or writes (Input), and both directions only for a pure observer. Legacy fields (the logic steps, Grip.SignalPick/SignalPlace, Drive_ErraticPosition.SignalEnable, SignalFault.Target, and the WebIOModule channel source) retain both directions.
- **`unit`** *(string, OPTIONAL, on number properties)* — [UCUM](https://ucum.org/)-conformant
  unit code (e.g. `mm`, `mm/s`, `s`, `Hz`, `bar`, `Cel`). Validators MUST ignore it.
  Readers MUST NOT convert the stored VALUE based on it; interactive tools MAY show it
  as the field's unit (the reference implementation's inspector suffix reads it first).
- **`signalUnit`** *(string, OPTIONAL, on ComponentReference properties with `signal`)* —
  Unit of the slot's value on the COMPONENT side: a unit code (`mm`) or a quantity token
  resolved through `Drive.Direction` of the carrying node — `@drive-position` (`mm` | `deg`),
  `@drive-speed` (`mm/s` | `deg/s`), `@drive-acceleration` (`mm/s2` | `deg/s2`); a token
  without a drive (or on a `Virtual` drive) resolves to nothing. Always paired with `scaleField`.
- **`scaleField`** *(string, OPTIONAL, on ComponentReference properties with `signal`)* — Name
  of the sibling number field that scales this slot (`Drive_FollowPosition.Position` →
  `Scale`). When a signal whose source declares a unit is bound, an interactive tool MAY write
  `factor(signal unit → signalUnit)` into that field as an ordinary, undoable field value —
  one rule for command and feedback slots (command `target = signal × S`, feedback
  `signal = target / S`). Several slots may share one `scaleField`; the stored value is never
  converted at read time (plan-512).
- **`unityCoords`** *(boolean, OPTIONAL, on properties with `$ref: "#/$defs/Vector3"`)* —
  When `true`, the vector is serialized in Unity left-handed coordinates and a
  conforming reader operating in glTF right-handed space MUST negate the X
  component when applying the value.
- **`unityEuler`** *("deg", OPTIONAL, on properties with `$ref: "#/$defs/Vector3"`)* —
  Unity left-handed Euler degrees, using Quaternion.Euler order: Z, then X, then Y
  about the parent axes (ZXY extrinsic / YXZ intrinsic). Mutually exclusive with
  `unityCoords` and `sizeExtents`. The shared boundary converts to a glTF-frame
  quaternion through `mirrorQuaternionGltfUnity`; the inverse returns canonical
  Unity angles in [0, 360). At gimbal lock it chooses Z = 0. Authored Euler values
  remain separate from the runtime quaternion, so unchanged inspector/save cycles
  preserve the exact stored triplet, including equivalent rotations and gimbal poses.
  `WorkObjectHomePos/Rot` are relative to the IKPath node, in mm/degrees.
- **`sizeExtents`** *("length-width-height", OPTIONAL, on properties with `$ref: "#/$defs/Vector3"`)* —
  A size/extents field, stored as `(length, width, height)` in millimetres, not a
  position vector; mutually exclusive with `unityCoords`. Shared boundary utilities
  expose named dimensions or glTF local extents `(x, z, y)` in mm, without a
  handedness flip. The stored value remains unchanged for inspector editing and
  saving; the inverse boundary conversion restores the same stored order.
- **`aliases`** *(object, OPTIONAL, top-level on a component `$def`)* — Maps a primary
  field name to an array of legacy field names. When the primary field is absent in
  the data but a legacy alias is present, a conforming reader SHOULD read the value
  from the alias. Writers MUST emit only the primary field name.
- **`enumMap`** *(object, OPTIONAL, on enum properties)* — Complete map of accepted
  wire strings to reader-internal values, including legacy integer indices
  serialized as strings. When absent, the mapping is the identity over the `enum`
  array. Writers MUST emit only canonical `enum` values.
- **`signal`** *(string, OPTIONAL, on ComponentReference properties)* — Declares the
  slot as a standard PLC signal of the given type (`PLCOutputBool`, `PLCInputFloat`,
  ...). A conforming runtime SHOULD auto-provision an unwired slot as a signal named
  `<node>/Signals/<slot>`.
- **`refType`** *(string or non-empty array of strings, OPTIONAL, on ComponentReference properties without `signal`)* —
  Names the allowed component types (an array is an OR, not an intersection).
  A single string retains the same meaning. Every member MUST name another `$def`
  or an explicitly documented external type, e.g.
  `TransportSurface.DriveReference` → `Drive`, `Drive_Gear.MasterDrive` → `Drive`,
  `Grip.PartToGrip` → `Sensor`. A writer SHOULD emit the chosen type as the reference's
  `componentType`. Documentation metadata for authoring tools; validators MUST ignore
  it and readers MUST NOT reject a reference because of it. Plain string node paths
  (e.g. `Kinematic.Parent`, `Source.ThisObjectAsMU`) never carry it.
  `PLCProgram`, targeted by `MotionGroup.Program` and `PLCTest.Target`, is a Commercial component type outside rv-ODT and has no `$def`.
- **`refTarget`** *(string, OPTIONAL, value `node`, on ComponentReference properties without `signal`)* —
  The reference targets any named node of the asset, not a component (e.g. `PackPattern.Reference`,
  the coordinate frame of the slot values). A writer SHOULD emit an empty `componentType`.
  Documentation metadata for authoring tools; validators and readers MUST ignore it.
- **`readonly`** *(boolean, OPTIONAL)* — The field is informational; interactive
  tools SHOULD display it but MUST NOT offer editing.
- **`rawFields`** *(object, OPTIONAL, top-level on a component `$def`)* — Documents
  fields that the reference implementation consumes OUTSIDE the schema mapper
  (e.g. nested object lists, colors, pre-computed solver arrays, legacy hints).
  They are part of the wire format but carry no `default`/coercion semantics;
  readers MAY consume them and MUST tolerate their absence. Documentation-only for
  validators.
- **`deprecated`** *(object, OPTIONAL, on properties)* — `{ "since": "<semver>",
  "replacedBy": "<fieldName>" }`. Documentation-only; for actual field migration use
  `aliases`. (No field is deprecated in v1.0.)
- **Field limits** — `minimum`, `maximum` and `exclusiveMinimum` bound numeric values.
  `type: "integer"` requires a whole number. `options` lists the allowed numbers. Vector2
  limits apply to each component. `step` sets the editor increment only. A `"null"` entry
  in the `type` array allows `null`. String limits are `minLength`, `maxLength` and `pattern`.
  The Inspector, `component.setFields` and `editor.setField` check new values for type,
  finite numbers, limits, enum choices, nullability and reference shape. Loading preserves
  existing values outside the limits.
- **`group`** *(string, OPTIONAL, on properties including signal slots)* — A heading for
  related fields (see [*UI metadata*](#ui-metadata)).
- **`advanced`** *(boolean `true`, OPTIONAL, on properties without `group`)* — Marks a field
  for rare tuning or debugging (see [*UI metadata*](#ui-metadata)).
- **`visibleWhen`** *(condition, OPTIONAL, on properties)* — Controls row visibility.
  Commands can still write a hidden field. The Inspector keeps a bound signal slot, a row
  being edited or a stored value that violates field limits visible.

  ```
  Condition := { field, eq: Scalar } | { field, ne: Scalar } | { field, in: Scalar[] }
             | { field, stored: boolean }
             | { all: Condition[] } | { any: Condition[] } | { not: Condition }
  Scalar    := string | number | boolean | null
  ```

  `field` names a property of the same component, without dots or indexes. Value tests
  compare strictly. The Inspector reads the candidate's own non-null value, then an
  inherited value, then the registered default, then the schema default. An undefined
  value fails every value test, including `ne`. `not` inverts the result. An empty `all`
  is true and an empty `any` is false. Value dependencies must be acyclic.

  `stored` tests presence before defaults. It checks the own key if present, otherwise
  the inherited value. Missing, `null` and empty text count as absent. A presence test
  may refer to the field itself.
  Visibility that depends on the scene, not on the component's own fields, uses
  registered field predicates.
- **`rules`** *(array, OPTIONAL, on a component definition in `$defs`)* — Cross-field
  checks on effective values. Each rule has a unique `id`, a `rule` operator, a `message`
  and a `severity`. An optional `when` uses the condition grammar above except for
  `stored`. A false condition skips the rule.
  - `lessThan`, `lessOrEqual`, `greaterThan`, `greaterOrEqual` and `notEqual` compare
    `left` and `right`. Numeric operands are field names, finite numbers,
    `{ "mul": [a, b] }` or `{ "add": [a, b] }`. An unavailable numeric operand skips
    the comparison. For two reference fields, `notEqual` compares resolved nodes in
    the scene. Without a scene resolver it can compare stored addresses.
  - `anySet` requires at least one entry in `fields` whose effective value is neither
    `undefined`, `null` nor an empty string. Both `0` and `false` count as set.
    The evaluator ignores `unsetValue`.

  The generator marks every property used in `left`, `right`, `fields` or `when` with
  `hasRules` in the eager structure. The Inspector waits for the rules before committing
  an edit to any of those fields. An `error` blocks the commit. A `warning` displays the
  message and allows the commit. Resetting a field to its base value, `component.setFields`
  and `editor.setField` bypass these cross-field checks. `web_component_schema` returns
  the rules in `fieldRules`.
- **`unsetValue`** *(scalar, OPTIONAL, on properties)* — Declares an existing sentinel
  (see [*Unset values*](#unset-values)).

### UI metadata

The Inspector loads `rv-odt.ui.json` lazily. Fields sharing a group form one block.
Groups follow the order of first appearance. Fields with neither annotation stay
ungrouped. All `advanced: true` fields form one **Advanced** block at the end of their
section. It starts collapsed. `web_component_schema` reports `advanced: true` on each
such field. Grouping leaves stored values unchanged.

The generator rejects `advanced` values other than `true`, a simultaneous `group` and
`advanced`, and the reserved group name `Advanced` in any letter case. If conflicting
annotations reach the UI loader, it reports a metadata error and leaves that field
ungrouped.

### Unset values

An absent key or `null` means unset. New fields use only these forms. An empty reference
is absent or `null`. The object `{}` is not a reference.

Existing fields keep their documented sentinels (`0`, `-1` or an empty string) in files.
Declare them with `unsetValue`. No field changes meaning and no migration is needed.
For a numeric sentinel outside the ordinary range, use a `const` branch of `anyOf`
for the sentinel and put the actual bounds in the other branch.

Once UI metadata loads, standard editors show `none` for `-1` and empty text, and `off`
for other numeric sentinels. Type the sentinel to set it. Opening and leaving an
unchanged editor writes nothing. Resetting an override restores the base value.

**TrainingLock example.** When `Locked` is true, the `lock-needs-secret` rule requires
either `TeacherPasswordHash` or `TeacherKeyHash` to be set under the `anySet` definition
above. Its severity is `error`.

## 9. Conformance

### 9.1 Conforming writer

A conforming writer:

1. MUST emit component data only under `node.extras.realvirtual`.
2. MUST emit field values that validate against the component `$def` in `rv-odt.json`.
3. MUST emit enum values as canonical strings from the `enum` array.
4. MUST emit primary field names (never aliases).
5. SHOULD stamp `_formatVersion: "1.0"` at the root of `extras.realvirtual`.
6. SHOULD omit fields whose value equals the declared default.

### 9.2 Conforming reader

A conforming reader:

1. MUST apply declared defaults for absent fields.
2. MUST ignore unknown components and unknown fields.
3. MUST accept every canonical enum value; SHOULD accept all `enumMap` keys.
4. SHOULD read legacy aliases when the primary field is absent.
5. MUST negate the X component of `unityCoords` vectors when operating in glTF space.
6. MUST report an incompatibility when `_formatVersion` has a greater major version
   than the reader implements.

### 9.3 Conformance suite

The directory [`conformance/`](./conformance/) contains test GLB files with
`*.expected.json` fixtures describing the exact component state a conforming reader
must produce after loading (defaults applied, aliases resolved, enums mapped).
realvirtual is the reference implementation and runs this suite in CI
(`tests/conformance.test.ts`).

## 10. Versioning

- The format uses semantic versioning; this document specifies **1.0**.
- **Minor versions** (1.x) are additive only: new components, new OPTIONAL fields,
  new enum values. A 1.0 reader remains conforming when reading 1.x data (unknown
  keys are ignored).
- **Major versions** change or remove existing semantics and get a new URL prefix
  (`/schema/odt/v2/`). `/v1/rv-odt.json` serves the latest compatible 1.x schema;
  each `/v1.N/rv-odt.json` release snapshot is byte-immutable.
- Component schema changes require a matching update of the reference
  implementation's frozen baseline test in the same change set (drift protection).

## 11. Governance

- The specification is maintained by **realvirtual GmbH** in the realvirtual WEB
  repository (`schema/` subtree).
- Proposals for new components or fields are accepted via issues/pull requests on
  the public repository. Acceptance criteria: implementable by at least the
  reference implementation, no breaking change within a major version, complete
  field documentation (type, default, unit).
- The spec text and `rv-odt.json` are CC BY 4.0; anyone may implement readers and
  writers, commercially or otherwise, with attribution.
- Out of scope for v1 (explicitly): DES (discrete-event simulation) plugin
  components (`DES*`) and dynamically registered library behavior schemas
  (`ConveyorBehavior`, `TurntableBehavior`, `SourceBehavior`, `SinkBehavior`,
  `ChainTransferBehavior`, and the material-flow types `Conveyor`, `Turntable`,
  `ChainTransfer`). These are realvirtual runtime concerns, not part of the
  interchange format. `Drive_CAM` is reserved (Section 7f).

## 12. References

- glTF 2.0 Specification — https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html
- JSON Schema 2020-12 — https://json-schema.org/specification
- RFC 2119, Key words for use in RFCs — https://www.rfc-editor.org/rfc/rfc2119
- UCUM, Unified Code for Units of Measure — https://ucum.org/
- EU Machinery Regulation 2023/1230 — https://eur-lex.europa.eu/eli/reg/2023/1230/oj
- realvirtual (reference implementation) — https://github.com/game4automation/realvirtual-WEB
- realvirtual documentation — https://doc.realvirtual.io
