# Packing patterns (PackPattern)

> Dotted names like `editor.setField(…)` / `sim.playPause` are registry commands: run them with
> `web_execute(command="<id>", args={…})` (or `web_batch`); read-only ones with `web_query`.
> Their old alias tools are not in tools/list.

`PackPattern` is a physical packing grid: columns x rows x layers of slots in a carton or tray.
For the slot index a controller writes, it works out the slot pose, moves a `GripTarget` there
and publishes the pose as signals, so a robot program picks to one place and places to the next
slot without hard-coded coordinates. It is a commercial, on-demand feature (`pack-pattern`,
loaded when a model holds a `PackPattern` or the editor opens). It runs in the continuous
simulation and does nothing in a discrete-event run. It updates only when `SlotIndex` or the
carrier changes, never every frame.

## Fields

Lengths are millimetres, angles degrees. Vector fields (`SlotOffset`, the three steps) are in
**Unity convention**; the viewer converts X once at the boundary, so type the same numbers a
Unity user would. The node's own scale is ignored: steps are physical distances.

| Field | Type, unit, default | Meaning |
|---|---|---|
| `Columns`, `Rows`, `Layers` | integer, 1 to 50; 4 / 3 / 1 | Grid size. Slot count = Columns x Rows x Layers. |
| `SlotOffset` | Vec3, mm; (0,0,0) | Position of slot 0 in the node's own frame. |
| `ColumnStep` | Vec3, mm; (75,0,0) | Step from one column to the next (part size plus clearance). |
| `RowStep` | Vec3, mm; (0,0,190) | Step from one row to the next. |
| `LayerStep` | Vec3, mm; (0,30,0) | Step from one layer to the next, usually the part height. |
| `SlotRotation` | number, deg, -360 to 360; 90 | Yaw of the part in every slot around the node's up axis. |
| `FillOrder` | `RowMajor` (default), `ColumnMajor`, `Serpentine` | How `SlotIndex` runs through the grid; Serpentine reverses every second row. |
| `Reference` | node reference | The node whose frame `SlotX/Y/Z/C` are given in (typically the robot base or its motion group). Required for the slot signals. |
| `ActiveSlotTarget` | reference to a `GripTarget` | Empty node without geometry that follows the active slot, so a `Grip` placing onto it puts the part in the slot. |
| `CarrierSensor` | reference to a `Sensor` | Optional sensor at the filling position; the MU it detects is the carrier and its loads are counted. |
| `ShowPreview` | boolean; true | Slot frames as a transient overlay. |

Signal slots (set them like the slots of any component; the direction is the PLC's view):

| Slot | Type | Direction | Value |
|---|---|---|---|
| `SlotIndex` | int | PLC output (read by the viewer) | Zero-based index of the active slot. |
| `SlotX`, `SlotY`, `SlotZ` | float | PLC input (written by the viewer) | Active slot position in the `Reference` frame, mm, Unity convention (same sign as a LinearX drive). |
| `SlotC` | float | PLC input | Active slot yaw in the `Reference` frame, deg, -180 to 180. |
| `SlotCount` | int | PLC input | Columns x Rows x Layers. |
| `FilledCount` | int | PLC input | Parts loaded on the carrier under `CarrierSensor`; 0 without one. |
| `Full` | bool | PLC input | `FilledCount >= SlotCount`. |

`Reference` points at the node whose frame the slot values are given in; its picker accepts any
node, not only a component. Pose maths uses the rigid world poses of the pattern node and the
reference node, so a rotated or offset reference frame is handled for you.

## Preview and problems

With `ShowPreview` on, the editor and commissioning views draw every slot frame and highlight
the active one. The ShowPreview setting is saved with the component; the overlay itself is transient and never part of the bake. Nothing
is drawn in HMI mode.

Problems (`web_query("problems.list", {"code":"pack-pattern"})`), each reported once per run:

| Code | Cause |
|---|---|
| `pack-pattern-index-out-of-range` | `SlotIndex` is below 0 or at/above `SlotCount`. Nothing is written for that index. |
| `pack-pattern-reference-missing` | `Reference` or `ActiveSlotTarget` is empty or unresolved; the slot signals are not published. |

A reset (simulation reset, pattern edit) republishes all signals and clears both problems.

## Recipe: create and check a packing pattern

1. `web_editor_open`, then an empty node for the pattern:
   `editor.createEmpty(name="CartonPattern", parentPath="Cell")` (arguments: `web_commands("editor.createEmpty")`),
   positioned at the carton's first slot with the carton's orientation.
2. `editor.addComponent(path="Cell/CartonPattern", type="PackPattern")`; read
   `web_component_schema("PackPattern")` for every field and its limits.
3. Add an empty `GripTarget` node (no geometry) where the robot places and set
   `ActiveSlotTarget` to it. Set `Reference` to the robot base or motion-group node.
4. Measure the part: `web_node_bounds` / `web_measure` give the size; then
   `editor.setField` for `Columns`, `Rows`, `Layers`, `ColumnStep`, `RowStep`, `LayerStep`
   (part size plus clearance) and `SlotRotation`. Example:
   `editor.setField(path="Cell/CartonPattern", componentType="PackPattern", fieldName="ColumnStep", valueJson="{\"x\":75,\"y\":0,\"z\":0}")`.
5. Set the signal slots (`SlotIndex`, `SlotX/Y/Z/C`, `SlotCount`, `FilledCount`, `Full`) to
   signal nodes; optionally `CarrierSensor` to the sensor at the filling position.
6. Check: `web_query("problems.list", {"code":"pack-pattern"})` must be empty, then
   `sim.playPause`, write `SlotIndex` 0, 1, 2 … with `web_execute("signal.setFloat", {"name":"<SlotIndex signal>","value":1})` and read
   `SlotX/Y/Z/C` with `web_signal_status`. Compare slot 0 and the last slot against your own
   hand calculation, and look at the preview with `web_screenshot` in editor mode.
7. `web_editor_save`.

## Limits

- One grid per `PackPattern`; mixed patterns need several components.
- The component places by pose; it does not move parts. A `Grip` with a load target, or the
  robot program, does the placing.
- It writes poses only when the index or the carrier changes. A part moved by hand is not
  re-aligned.
- It is not a conveyor tracker: parts are picked indexed, not from a moving belt.
