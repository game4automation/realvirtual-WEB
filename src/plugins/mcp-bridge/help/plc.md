# Virtual PLC (IEC 61131-3 Structured Text)

Browser-side soft PLC — a COMMERCIAL feature (beta). It ships in commercial builds and
deliveries, including customer workspaces and hosted customer models; `tier-manifest.json`
places `plc` on the default `commercial` tier. Only the Community build lacks it, and there
the tools return "PLC not available in this build".

## MotionFrame and MC_TrackFrame (Cartesian and robot groups)

The commercial lazy PLC feature offers an authorable `MotionFrame`. `Source` is
a full NodeId reference (including placements); empty selects its own node.
`OffsetPos` is a finite Unity-axis vector in mm, each coordinate within ±100000;
`OffsetRot` is finite Unity Euler degrees. `Name` defaults to the normalized node
name and must be a document-unique ST identifier, case insensitive. Use the
standard inspector picker/drag target and vector/name editors, or the existing
component field commands. Stored references never fall back to names or paths.
Problems reports missing and pending-after-scene-ready sources as errors and
deactivated sources as info; findings clear on resolution. Non-rigid or mirrored
source transforms are errors.

`MotionTarget.Frame` stores an optional reference to a MotionFrame. Empty retains
WorkObject publication; edits/undo take effect at next publication. A nonempty
binding on a Cartesian or robot point publishes Source * Offset relative pose coordinates
for a PCS move using the same frame. A different active frame refuses the move.
`FRAME_REF` binds MotionFrame.Name in the program's document occurrence.

`MC_TrackFrame` is a **realvirtual dialect**, for Cartesian X/Y/Z and six-joint robot groups in
continuous simulation with the protected profile provider. Execute defines a PCS
(Busy TRUE, Active/InSync FALSE). The first PCS PTP or LIN starts SyncIn and waits
until g=1 before its relative line binds and starts. At gear-in start and g=1,
E becomes Source * Offset and the current TCP is re-expressed in that PCS without
a jump; no relative line runs at either rebase. The ramp lag becomes the initial
PCS offset; a completed line reaches Source * Offset * target. Tracking sets
Busy/Active/InSync TRUE. Falling Execute or MC_GroupStop brakes the relative
segment and ramps SyncOut (Busy/Active TRUE, InSync FALSE), then PcsInactive
(all three FALSE). Error clears those outputs and latches Error/ErrorID; use
MC_GroupReset and a new Execute. Pending sources wait Busy in PcsInactive until
resolved; pending after scene-ready is an error. Resolution alone never restarts.
An MCS move in Tracking ends coupling through SyncOut, then starts its MCS profile.
Cartesian tracking requires the drive-derived MCS origin and axes to align with
glTF world; an offset/rotated base is refused with `16#8020`
(`FRAME_CARTESIAN_ALIGNMENT`). Signal-only XYZ groups use world coordinates.

Frame-to-Frame and Frame/Belt replacements during coupling set Error and
CommandAborted on the new block while the old owner continues. PcsDefined allows
replacement. Belt-to-Belt keeps its current policy. Buffered PCS moves bind when
activated; new PCS moves during SyncOut are refused. Source and offset edits apply
to the next Execute. Dynamic frame states refuse DES and snapshots.

Limits are positive mm/s, mm/s2, mm/s3 and deg/s, deg/s2, deg/s3.
Require `4 * MaxAngVelocity * dt < 90` degrees (`dt` in seconds); incompatible
limits are refused on the motion tick with `16#8004`.
TCP V/A/J,
including rotational lever arm, and stopping reserve are checked before output;
fault braking starts from the last valid pose, velocity and acceleration. Robots
solve IK each tick and check joint V/A/J, joint limits, singularity proximity and
braking reserve before publishing. Error braking retains the last valid joint
position, velocity and acceleration. PosTolerance/RotTolerance apply in Tracking,
against independent FK of commanded joints for robots. Numerical IK residuals
are checked in every phase against fixed 0.001 mm / 0.001 degree tolerances.
The source is sampled once per tick for ordering, prediction and tracking. Same-runtime sources use
the leader's locally published current-tick setpoint, including a robot TCP or an
MU gripped below it. Robot prediction requires the leader to hold its robot and
have valid six-joint FK. When no prediction is applied, measured pose plus one
tick of measured-twist extrapolation remains active, including seven-axis leaders. A robot group
with a rail (E1) tracks with the rail as its 7th axis: projection is the standard in every build;
`redundancy` only in a development session (gate `robot.frameRail`, localStorage value `redundancy`).
ErrorIDs 16#8015..16#8020 cover missing/deactivated/pending sources, source jump,
dynamics (TCP or joints), following error, refused replacement, cycle, IK/joint
limit/singularity (16#801D, FRAME_IK_LIMIT), non-rigid
source, SyncOut refusal and Cartesian alignment. See `doc-plc-programming.md` for the full table.
Insufficient axis/joint braking reserve uses 16#8003.

For controller portability, map the dynamic frame concept to CODESYS
MC_SetDynCoordTransform or conveyor motion to Beckhoff MC_TrackConveyorBelt.
With encoder + latch:
`P_world = T_belt_origin * Tx(encoder_now - encoder_latched) * T_object * P_pcs`.
Translate the dialect parameters and coupling ramps to the target controller.

## PoseSignals (development, continuous simulation)

Add the public `PoseSignals` component to an owned document node. `Source` is a
node address (also into nested placements); empty selects the component's own
node. Choose `Frame`: World, Parent of Source, or Node with a distinct Reference.
Bind X/Y/Z (mm), A/B/C (Euler XYZ degrees, exactly the `MC_GroupReadPosition`
convention) and Valid to PLC input signals. Guard consumers with Valid: inactive,
pending, disabled, missing, ambiguous or non-rigid sources publish false. Only
uniform positive scale is supported throughout both ancestor chains.

Publishing runs after drives/transport at POST order 800. Later POST consumers
see this tick; the PLC's PRE scan sees the preceding tick. Live/force wins per
slot; release, edits and completed resets republish. In DES, including
FastForward, Valid is false, pose channels are untouched and Problems reports
`pose-signals-des-unsupported`.

## Named robot points

The Commercial **PLC name** facet keeps all MotionTarget editors and Copy.
With the point toolbar enabled, **Name for PLC…** suggests `P_<point name>`;
Apply calls `ik.target.setPlcName` once, while Cancel/Escape writes nothing.
The name label beside the point number follows rename/remove and undo/redo.
Community has no PLC facet or naming action. Copy and field reveal remain
available in read-only views. The form opener `ik.target.nameForPlc {target}`
is a read-only UI command; the authored edit remains `ik.target.setPlcName`.

Use `web_execute("ik.target.setPlcName", {"target":"#point-id","variable":"P_Home"})`
to add or rename a point binding; `"variable":""` removes its entire MotionTarget.
Use a plain owned node. A node with both IKTarget and MotionTarget blocks deployment.
Each change takes one undo step. Renaming leaves ST source unchanged.

For `ik.*` node arguments, including `target` and `group`, supply an exact full path
or an address (`#id` or `placement#id`). Short names and suffixes fail even with a
single match. On `target-ambiguous` or `target-not-found`, retry using a candidate's
full path or address from the error. Macros store resolved addresses.
Names are trimmed, then checked as a strict IEC name
or `GVL.Name`: no keywords/types, doubled/only underscores or indices. Duplicate
names ignore case and GVL qualification. Omitted `group` preserves an existing
reference; on creation it derives only a unique matching Robot MotionGroup.
Pass a full MotionGroup path or address explicitly, or `"group":""` for no group.

`MotionTarget.Variable` belongs to `ik.target.setPlcName`. Generic
`component.setFields` refuses any patch containing it atomically, including
empty values and mixed patches. The Variable field reset uses the same owner
with the inherited name; an empty inherited name removes the component and undo
restores all fields. A component reset touching Variable refuses and asks for
the field reset. Document, placement, read-only, bake and run-lease guards apply
in the UI and MCP. `web_query("ik.target.stUsages", {"target":"#point-id"})` is a
read-only, read-class, non-macro command returning `{status, usages, diagnostics}`.
A MotionTarget from the scene's base GLB requires asset-editor removal; clearing
its name in a scene returns the document guard's reason without changes.

The usage query supplies **used in** source locations: `sourceId`, `sourceKind`
(`program` or `library`), `sourceName`, `sourcePath`, `pouName`, `line`, `column`
and `access` (`read`, `write`, `readwrite`). Hits retain the point's Variable
spelling. It reads all stored programs, including inactive ones, and their active
ordered libraries. Shared library locations are deduplicated; use the actual
`sourcePath` and line with the existing PLC editor navigation. The inspector's
**Robot point > PLC name > Used in** buttons use these mapped locations from the
published P1 snapshot, without compilation on render.

`unverified` means a source has syntax/semantic errors, unsaved program or active
library edits, missing source mapping, or an analysis failure. Check diagnostics
before drawing conclusions from an empty list. Positive hits from valid sources
may remain visible. Warning-only compilation can still be `verified`.
Indexed FB output targets remain unsupported compiler errors; valid scalar
output bindings are visited as writes, without becoming point-array hits.

Problems reports `unknown-name` infos (an authoring hint, visible in the list and badge; it does not open
the panel - an unbound position that really moves fails at runtime with a motion ErrorID) for resolved global/external Move
Position arrays lacking a point (`MC_MoveDirectAbsolute`/`MC_MoveLinearAbsolute`),
or the global source of a recognized full GridCopy loop. Local Position arrays,
strings/comments and unrelated arrays/scalars are not reported. `unused` is info
with `quiet: true` and appears only if every stored source is verified.
Source, library and point edits plus undo/redo refresh caches; model clear and
PLC disposal remove derived results and Problems. No ST is rewritten and no
compiler runs per render or simulation scan.

## Workflow

1. `web_signal_list` — discover the signal names to bind via `VAR_EXTERNAL`
2. `web_execute("plc.deploy", {"code":"PROGRAM Main\nEND_PROGRAM","program":"Main"})` (`code` = `PROGRAM ... END_PROGRAM`) — compile + COLD load. Error
   diagnostics block loading; binding warnings mean a `VAR_EXTERNAL` matched no signal.
3. `web_execute("plc.run", {"program":"Main"})` — start cyclic scanning (one scan per 60 Hz sim tick: input snapshot →
   program pass → output batch write). After an error state this COLD-restarts.
4. `web_query("plc.status", {})` — confirm `state=running`, scan time, watch values (VAR_EXTERNAL +
   function-block outputs like `tDelay.Q`)
5. `web_execute("plc.stop", {"program":"Main"})` — WARM stop (program memory and FB states kept, outputs keep last values)

Deploying never starts scanning — always `web_execute("plc.run", {"program":"Main"})` afterwards. A `PLCProgram` included in the
model with `Active: true` is deployed and run automatically on model load.

**Several programs:** a scene can hold several `PLCProgram` nodes (one per unit). They scan in
ascending `Order` in the same tick. Every `plc.*` command takes an optional `program` (name or
path; default: the program shown in the editor); `web_query("plc.status", {})` lists all programs and outputs
written by more than one. `plc.deploy` loads code into an existing program and never creates one. A new
program is a `PLCProgram` component on a node:
`web_execute("editor.createEmpty", {"name":"Lift"})`, then
`web_execute("editor.addComponent", {"path":"Lift","type":"PLCProgram","propsJson":"{\"Name\":\"Lift\"}"})`
(use the path `editor.createEmpty` returns), then `plc.deploy` with `"program":"Lift"`.

**Bind a component slot to a signal:** `web_query("signal.bindingsList", {"filter":"Conveyor1"})` lists every slot
with its `targetId` (the path of the node that carries the component, or a planner placement id),
`componentPath` (`.` = the target node itself) and `slot`. Pass those three unchanged:
`web_execute("signal.bind", {"targetId":"Cell/Conveyor1","componentPath":".","slot":"Forward","signal":"Conveyor1_Forward"})`.
Several at once: `{"bindings":[{"targetId":…,"componentPath":…,"slot":…,"signal":…}, …]}` — every entry carries
its own `targetId`; `"signal": null` clears a slot. `web_query("signal.sourcesList", {})` lists the signals.

**Connection mode:** the PLC scans in both modes. Bind the read-only system variable
`RV_SimulationMode : BOOL` (TRUE = Simulation, FALSE = PLC mode) and assign no outputs while it is
FALSE, so a real PLC's writes are never overwritten.
Full language reference: `doc-plc-programming.md`.

## Placement-local signals (development preview, plan-2713)

<!-- draft: true -->

These rules apply only when the development gate `signals.placementLocal` is active.
A program inside a placement binds an ordinary `VAR_EXTERNAL Start : BOOL;` to
that placement's runtime signal, for example `Station1.Start`. The authored signal's
`Name` remains `Start`. Nested placements include the full scope chain, and an
integrated placement keeps its scope.

Use `Go : BOOL; (* @local: Start *)` for a local alias, and
`Stop : BOOL; (* @signal: Plant.Stop *)` for an explicit global binding. A missing
local name reports a binding error; it never falls back to a global name. In scripts
and operator panels, `/Plant.Stop` selects the global signal. `Global: true` on an
authored signal also makes its runtime key global; access it explicitly from a
placement. With the gate closed, existing naming and binding behaviour is unchanged.

A placement or marker rename, a `PrefixNode` edit, or a `Global` toggle is one
compensated scope refactoring with one undo step. It moves the affected runtime
names, CONNECT mappings, explicit ST bindings, panels and historian selections
together. Local `Name` fields and declarations that move with their placement stay
local. An explicit `@signal: P.Start` follows the move to `Q.Start`; panel/script
syntax `/Name` always denotes a global runtime key.

Turning `Global` on changes `P.Start` to `Start` immediately through that workflow.
Affected ST declarations use `@signal: Start`; local panel access becomes `/Start`.
Turning it off restores local access in the same placement, retaining `@local`
for aliases; programs outside the placement keep explicit global bindings to
`P.Start`. The folded PLC adapter must be installed; an unavailable adapter refuses
the scope edit before mutation. The development gate remains closed in deliveries.

Chains, swaps, duplicate targets, shared source owners (including foreign owners
outside the placement), stale edits and already-open document transactions refuse
the complete operation. Change a scope field in its own step. Component/node and
reference-override resets refuse only when they would change a runtime name; use
the individual field reset for such a refactoring. An unknown CONNECT outcome locks
the edit until Re-check resolves it and completes compensation. A half success is
never reported as success.

Do not manually prefix local `Name` fields or local ST declarations.
Use `web_signal_list` and `plc.status` to inspect the resolved runtime names.

## ST that runs in DES — read before writing the program

In DES a program does not scan cyclically. It scans when one of its inputs changes, on run / deploy / reset
and when one of its timers elapses, and it repeats at the same simulated time until its memory and outputs
stop changing (at most 64 rounds, then an error). A program that changes something on every scan never
settles: the editor marks the line (`DES:`), and in DES mode `web_query("problems.list", {})` reports
`des-plc-not-event-suitable` with program, line and rule.

| Rule | Blocks DES | Raised by | Write instead |
|------|-----------|-----------|---------------|
| D1 | yes | a variable or output that changes on every scan without an edge, timer or step change: `n := n + 1;`, `q := NOT q;`, a random-number state advanced per scan | `CTU` / `R_TRIG`, a timer, or the assignment inside a step transition |
| D2 | yes | `WHILE` / `REPEAT` whose condition nothing inside the loop changes (waiting within one scan) | a step chain (`CASE`) |
| D3 | hint | reading `<timer>.ET` — only current at event times | compare against a second timer |
| D4 | hint | a short `TON` / `TP` restarted in a step loop without an input condition (polling) | wait for a signal level |
| D5 | yes | a function block that needs continuous simulation (no built-in block today) | — |
| D6 | yes | a construct the check cannot analyse | a simpler statement |
| D7 | hint | `MU_*` in a program that reads no signal: a change of MU data never starts a scan | read the MU id (or a trigger) from a signal |

- **Start pulses belong to the step change.** Set a start signal in the transition that enters a step and clear
  it in the transition that leaves it. Never toggle it while the step is active, and never re-trigger it per scan.
- **No free-running counters, no random draw per scan.** Advance a counter or a random-number state only where
  a decision is taken (inside a transition), never once per scan.
- Guards the check accepts for D1: an edge (`R_TRIG` / `F_TRIG` or a hand-written edge), a timer `Q`,
  `RV_FirstScan`, and an assignment that definitely changes the step variable.
- **Pragma:** `(* @des: allow *)` on the statement's own line suppresses D1 and D2 for that statement only,
  never D3–D7: `IF Fill < 3 THEN Fill := Fill + 1; (* @des: allow *) END_IF;`. It hides the finding, not the behaviour:
  a statement that really changes on every scan still does not settle. Use it only where the statement stops
  changing by itself and the check cannot see why.

## Chain status — where is the sequence waiting?

`web_query("plc.chainStatus", {"program":"Station03"})` reads every `CASE <step> OF` chain of the
deployed program from its syntax tree: the active `step`, `dwellSec` and `waitingFor` — each
transition out of the step with its target, its condition as written (the enclosing IF branches,
an ELSIF carries the negation of the branches before it) and the current value of every operand.
Look here before reading ST source when a station stands still.

- Supported chain form: `CASE <stepVar> OF` with transitions as assignments `<stepVar> := <n>;`.
  Other forms are listed in `unsupported` with their line (`unsupported-chain-form`), never guessed.
- Internal PLC: the step and the time it was entered are recorded with every scan, editor open or
  not, so `dwellSec` counts from the real entry (`dwellSince: "entry"`). `staleSource` is true when
  the last requested source did not deploy; `sourceHash` identifies the deployed one.
- External PLC (an interface took over the outputs): values come only from signals coupled to the
  controller. A step variable that is not a coupled signal gives `step: "unknown"` with
  `step-variable-not-coupled`; uncoupled operands (local timers, FB states) are `unknown` — a local
  value is never shown as the controller's. The dwell counts from the first observation
  (`dwellSince: "observation"`) and `sourceVerified` is always false: the controller's program
  cannot be checked against the twin.
- Without the virtual PLC (Community build) the command answers `kind:"unavailable"`.

Commissioning loop: `operatorPanel.press` → `sim.waitFor` → `plc.chainStatus`; compare an internal
and an external run with `signal.trace.*` (see `web_help("commands")`).

## Language (v1.2) — write only what compiles

Types `BOOL INT DINT REAL TIME` and the 10 standard FBs (`TON TOF TP CTU CTD CTUD R_TRIG F_TRIG RS SR`).
One `PROGRAM` per `PLCProgram`; declare variables one per line (`a, b : INT;` is an error).

- **Built-in functions:** `ABS MIN MAX LIMIT SEL MUX SQRT EXP LN LOG EXPT SIN COS TAN ASIN ACOS ATAN ATAN2
  TRUNC` and all `<S>_TO_<T>` conversions between `BOOL INT DINT REAL TIME`; positional or all-named arguments.
- **Own `FUNCTION` / `FUNCTION_BLOCK`** live in a `PLCLibrary` component (fields `Name`, `Code`, `Active`, `Order`);
  every program of the model sees all active libraries. FBs take `VAR_INPUT`, `VAR_OUTPUT`, `VAR_IN_OUT`, `VAR`;
  calls are named. No recursion. A `FUNCTION` has only inputs and locals.
- **PLCopen motion (21 MC blocks):** `MC_Power MC_Reset MC_ReadActualPosition MC_MoveAbsolute MC_MoveRelative
  MC_MoveVelocity MC_Halt MC_Stop` (axis) and `MC_GroupEnable MC_GroupDisable MC_GroupReset MC_SetCoordinateTransform MC_AddAxisToGroup
  MC_MoveLinearAbsolute MC_MoveDirectAbsolute MC_GroupHalt MC_GroupStop MC_GroupReadActualPosition
  MC_GroupReadPosition MC_TrackConveyorBelt MC_TrackFrame` (group). `MC_GroupReadActualPosition` and
  `MC_GroupReadPosition` are the same block. Set `MotionGroup.Program` to the owning
  `PLCProgram` and `Variable` to its handle.
  - **Virtual PLC robot** uses `Kind=Robot` and `Kinematics` pointing at a RobotIK or its mount.
    Use an `AXES_GROUP_REF`. The group derives J1..Jn in `RobotIK.Axis` order and E1 from a linked
    `ExternalAxis`. Remove every `Axes` entry and `MotionAxis` child to fix `robot-legacy-form`.
    Set drive `StartPosition`, `TargetSpeed`, `Acceleration` and `Jerk`. Declare matching
    `AXIS_REF` handles `j1`..`jn` or `e1` as needed. `axes-derived` confirms the axis order.
    At `MC_GroupEnable` the group adopts actual positions and claims the drives. A running
    IKPath pauses on those axes. Joint followers suspend local writes and hold the actual
    pose after `MC_GroupDisable` until a new accepted `Position` write. Other conflicting
    drive behaviours and physics-owned drives block deployment. DES snapshots support
    PTP, LIN, braking and rail motion.
  - **External PLC, HIL or ctrlX** uses no MotionGroup. Wire each joint drive's
    `Drive_FollowPosition.Position` to a PLCOutputFloat and send feedback through PLC inputs.
  - **Cartesian group** uses a non-empty `Axes` list or child `MotionAxis` nodes. Combining them
    blocks deployment. List entries use `Name` (X/Y/Z), `Drive`, `Setpoint` (PLCOutputFloat),
    optional `Feedback` (PLCInputFloat), `Sign` (1/-1), `Unit` (mm), `Min`, `Max` and `Offset`.
    For an existing follower, run `web_execute({"command":"motion.connectFollower",
    "args":{"group":"<group address or path>","index":0}})` for each stored list index, then deploy.
    This uses an existing Drive_FollowPosition, writes its Position as one undoable edit, and stores
    placed-content edits as field overrides on the outermost placement. Missing drive/follower/setpoint
    refuses with a reason; the command does not change follower Scale/Sign/Offset. An existing follower
    requires a matching 1:1 mapping at deploy. With development gate `plc.motion.runtimeFollower`
    released, an entry without Drive_FollowPosition uses an in-memory runtime follower; its row shows
    "runtime follower" instead of Connect follower. No component or placement override is created.
    Without the gate, a missing follower blocks deploy. Dynamic axes and drives with other behaviours
    are refused. Hierarchy mode keeps its warnings. List edits take effect on the next deploy;
    deployed references veto disabling or replacing their placements.
    Cartesian runtime followers claim axes at MC_GroupEnable. The Drive inspector shows "controlled by" with
    the owner label; a running IKPath pauses visibly in Problems and its inspector. Jog/teach refuse
    with that label. MC_GroupDisable or stop releases after standstill and the path continues;
    reset/undeploy also releases. Runtime followers support continuous simulation only; an active
    follower refuses a DES snapshot with a named Problems entry and DES message.

  A Cartesian `MotionGroup` has an optional `Frame` (node reference): the node whose own axes the X, Y, Z set-points
  are measured along (mm, right-handed, no mirroring, scale ignored). Only the Motion targets overlay uses it
  (details in `web_help("robot")`); it takes effect at once, no redeploy.
  `MC_` instances only at PROGRAM level; `MC_` blocks run in continuous simulation and in DES (a fixed DES motion cycle
  integrates them; a command is first integrated at the following cycle point) and are snapshotted by the
  participant `plc.motion`. A snapshot is refused by name while a task still brakes after its program was removed
  or when a robot lock cannot be restored (`plc-motion-robot-claim`). With a limited IK solver budget, PLC robot motion and IK paths cannot be snapshotted together (`plc-motion-robot-claim-mixed`). The only D5 left is a motion program in a DES run
  without the motion cycle.
  - **Positions:** `Position : ARRAY[0..5] OF LREAL` (set `fb.Position[i] := ..;` per element) on
    `MC_MoveLinearAbsolute` (or the older `PositionX/Y/Z`, never both on one instance), `MC_MoveDirectAbsolute`
    and as output of `MC_GroupReadActualPosition`. Enums `MC_BUFFER_MODE` and `MC_COORD_SYSTEM` are written
    qualified (`MC_COORD_SYSTEM.MCS`); the bare INT constants `mcAborting`/`mcBuffered` stay valid.
  - **Transitions (blending):** `MC_MoveLinearAbsolute` / `MC_MoveDirectAbsolute` take `TransitionVelocity`
    (`MC_TRANSITION_VELOCITY`: `mcTVZero` 0 = stop at the corner, `mcTVLow` 1, `mcTVPrevious` 2, `mcTVNext` 3,
    `mcTVHigh` 4), `TransitionMode` (`MC_TRANSITION_MODE`: `mcTMNone` 0, `mcTMStartVelocity` 1, `mcTMConstantVelocity` 2,
    `mcTMCornerDistance` 3, `mcTMMaxCornerDeviation` 4; only 0 and 3 execute, the others give `16#8004`) and `TransitionParameter : ARRAY[0..3] OF LREAL` (`[0]` = corner distance d: mm on LIN, degrees of the
    leading joint on PTP, mm on the LIN move of a mixed pair; `[1..3]` = 0). Set them on the SUCCESSOR with
    `BufferMode := MC_BUFFER_MODE.mcBuffered`, commanded while the predecessor still moves. d is capped to half the
    shorter segment. Where no transition arises the group stops at the corner as before; the Problems panel says why
    (`motion-blend-distance-capped`, `motion-blend-rejected`). Segments over 20 m are not blended.
    `CoordSystem` supports `ACS` (0) and `MCS` (1, default); `PCS` (3) on `MC_MoveLinearAbsolute` after `MC_TrackConveyorBelt`. `MC_MoveDirectAbsolute` takes its
    Velocity/Acceleration/Deceleration/Jerk in percent of the nominal dynamics (0 = 100 %).
  - **Robot group** requires a rotary joint chain. See `web_help("robot")` for pose conventions and limits.
    Gate `plc.motion.coordSystems` (released 2026-12-10): `WCS` (2) relative to `MotionGroup.WorldFrame` (empty = MCS;
    scaled or deleted frame = `16#8010`), `MotionGroup.PoseConvention` `ZUpEulerZYX` (X, Y, Z mm, A, B, C deg as in
    the robot program export) for every ST pose of the group, `MotionTarget.CoordSystem` MCS/WCS/PCS (default PCS).
  - **External axis (robot on a rail)**
    Link the rail drive to `RobotIK` with `ExternalAxis`. The group derives E1 in mm.
    Declare `e1 : AXIS_REF` for single-axis commands. An external controller uses the rail drive's follower.
    `MC_MoveDirectAbsolute` / `MC_MoveLinearAbsolute`: `Position : ARRAY[0..6] OF LREAL`, index 6 = rail mm.
    MCS uses the fixed frame of the robot base at rail value 0; ACS uses joint degrees plus rail mm.
    `ExternalAxisMode` uses `MC_EXTERNAL_AXIS_MODE.Fixed` (0, default, supplied rail value) or
    `MC_EXTERNAL_AXIS_MODE.Auto` (1, MCS only, target rail value chosen once at activation, spherical wrist or UR geometry).
    Six values require statically constant Auto; a variable mode requires seven. Invalid forms give `16#8004`.
    Channel limits use their own units. Rail limits: drive `LowerLimit`/`UpperLimit`, positive `TargetSpeed`,
    `Acceleration` only with `UseAcceleration`, `Jerk` only with `UseAcceleration`, `SmoothAcceleration` and `Jerk > 0`.
    `MC_GroupReadPosition` / `MC_GroupReadActualPosition` return seven values; bind `ARRAY[0..6] OF LREAL`.
    Transition blending works with E1 (LIN-LIN, mixed and PTP-PTP corners): the rail runs through the zone as the seventh channel, without a step in position or speed. DES snapshots include the rail motion.
    `16#8011` EXTERNAL_AXIS_LIMIT: rail target/path point outside drive limits; `16#8012` EXTERNAL_AXIS_NO_SOLUTION: Auto finds no rail value.
    Single-axis blocks on the E1 `AXIS_REF` (`MC_MoveAbsolute`, `MC_MoveRelative`, `MC_Halt`, `MC_Stop`; mm, 0 = rail drive values,
    mcAborting) run only while the group stands; while it moves or tracks they return `16#8021` AXIS_GROUP_CONFLICT, and a group
    move started while E1 moves alone returns `16#8021` too. J1..J6 single-axis blocks stay `16#8001`.
    A group with an Axes list starts at its drives (deploy: Drive.StartPosition; GroupEnable: current drive position), no jump.
  - **Target reachability (development):** `MotionGroup.RequireReachableTargets` defaults to false.
    With it on, GroupEnable and new moves stay Busy while checking; `16#8014` REACHABILITY means
    the check failed or no solver is available. Running motion continues. Query `motion.group.checkTargets`
    with `groupPath` for the revision and per-target results. The gate is `plc.motion.reachCheck`.
  - **Conveyor tracking (`MC_TrackConveyorBelt`, PLCopen Part 4, Cartesian X/Y/Z groups, continuous simulation only):**
    the belt is a read-only axis: a `MotionGroup` of its own with one `MotionAxis` `ReadOnly = TRUE`, `Feedback` =
    the belt position (e.g. `Drive_Simple.IsAtPosition`, belt drive without `UseLimits`), optional `Velocity` slot
    (mm/s) and `MaxVelocity` (mm/s), no `Setpoint`; each program binds its own read-only axis (AXIS_REF) on the same
    signal. Write commands on it give `16#8004`; `MC_ReadActualPosition` returns the belt position. The block defines
    `PCS` (`ConveyorBeltOrigin`, `InitialObjectPosition` = X, Y, Z, A, B, C in mm/deg; only C may rotate; X = belt
    running direction) relative to the belt position of the scan it starts in, and starts no motion.
    `MC_MoveLinearAbsolute` with `CoordSystem := MC_COORD_SYSTEM.PCS` gears onto the belt and moves to the target in
    PCS; after `Done` the group keeps following the belt until a move in `MCS` gears it off (or Stop/Halt brakes it).
    `Active` stays TRUE after `Execute` falls; a newer `MC_TrackConveyorBelt` on the group sets `CommandAborted` and,
    on a coupled group, couples out of the old PCS and into the new one (no velocity jump); Disable, Reset (a coupled
    group first brakes to standstill) or a PLC stop end it. Convert the detected pose to the call time yourself (InitialObjectPosition X =
    detected X + belt position now - belt position at detection). Refused: Robot groups, A/B rotation (`16#8004`),
    BufferMode other than mcAborting and transitions while coupled (`16#8007`), DES (`16#8008` + Problems entry).
    ```
    track(AxesGroup := delta, ConveyorBelt := belt, Execute := go, ConveyorBeltOrigin := origin,
          InitialObjectPosition := obj, CoordSystem := MC_COORD_SYSTEM.PCS);
    pick(AxesGroup := delta, Execute := track.Active AND go, Position := approach, CoordSystem := MC_COORD_SYSTEM.PCS);
    ```
  - **ErrorID** `16#800B..16#8010` (new): FOREIGN_AXIS, MEMBERSHIP, KINEMATICS, UNREACHABLE, PATH, COORD_SYSTEM.
    The full table is in the programming reference.

**Supported**

- Start values: `x : INT := 5;`, `t : TIME := T#2s;`, FB start inputs `tDelay : TON := (PT := T#2s);`.
  Only constant expressions (literals, constants, `-`, `+ - * / MOD`); never on `VAR_EXTERNAL`.
- `VAR CONSTANT K : INT := 4; END_VAR` — start value required, not writable, usable in expressions, `CASE`
  labels and `FOR` bounds.
- `RV_FirstScan : BOOL` (`VAR_EXTERNAL`, read-only): `TRUE` for exactly one scan after a COLD start (Deploy,
  Reset / simulation reset, Run after an error); not after Stop -> Run. Start values apply on the same COLD starts.
- `EXIT` (innermost loop), `RETURN` (ends the scan, outputs are still written), FB output arguments
  `tDelay(IN := a, PT := T#1s, Q => done)` (formal parameters only, no positional arguments).
- `AND OR XOR NOT` are bitwise on `INT` (16 bit) / `DINT` (32 bit) and logical on `BOOL`, never mixed.
  `SHL(x, n)`, `SHR(x, n)` (logical), `ROL`, `ROR` — result type = type of `x`; `n >= width` gives 0 for
  `SHL`/`SHR`, rotations are modulo the width, `n < 0` is a runtime error (state `error`).
- `CASE` over `INT`/`DINT`: single labels, comma lists, named integer constants, `ELSE`.

- **Strings:** `STRING` / `WSTRING` with optional length (`s : STRING(20);`, default 80, 1..65535),
  literals `'..'` / `".."` with `$` escapes; text signals bind via `VAR_EXTERNAL`/`AT`; narrow and wide
  are never mixed implicitly (`STRING_TO_WSTRING`, `WSTRING_TO_STRING`); values are truncated to the length.
  Functions (positions 1-based, `L` = length, `P` = position; narrow and wide not mixed): `LEN(IN)`, `LEFT(IN, L)`,
  `RIGHT(IN, L)`, `MID(IN, L, P)`, `CONCAT(IN1, IN2, ..)`, `FIND(IN1, IN2)` (0 if absent), `INSERT(IN1, IN2, P)` (P = characters
  before the insertion, 0 = at the start), `DELETE(IN, L, P)`, `REPLACE(IN1, IN2, L, P)`, `TO_STRING(x)` / `<T>_TO_STRING(x)`,
  `STRING_TO_<T>(s)` / `WSTRING_TO_<T>(s)` (invalid text gives 0/FALSE plus one warning per call site).
- **Arrays:** `a : ARRAY[1..4] OF INT;`, read/write `a[i]`; one dimension,
  elementary (not STRING/WSTRING) or enum elements, integer literal/named-constant bounds (negative allowed),
  upper >= lower, at most 1024 elements. Index checks report POU, line, index and bounds;
  constant out-of-range indices fail compilation. User-FB/FUNCTION inputs copy arrays
  by value; FUNCTION/VAR_TEMP arrays start fresh each invocation. No arrays in
  VAR_GLOBAL/VAR_EXTERNAL/AT/signals/VAR_IN_OUT or host-FB ports (except `Position : ARRAY[0..5] OF LREAL` of the MC blocks, set per element `fb.Position[2] := 5.0;`); no whole-array
  assignment, literals or comparison. Programs with arrays run in continuous simulation and in DES (an array
  counts as one variable; `a[i] := a[i] + 1` without a guard is D1); arrays are omitted from online watch.
- **GVL start values:** a writable `VAR_GLOBAL` array (`ARRAY[0..n] OF LREAL`, n <= 447 - one shared limit of 448 values for
  `VAR_GLOBAL` and `VAR_GLOBAL CONSTANT`) takes a literal start value like
  `VAR_GLOBAL CONSTANT` does (`P_Pick : ARRAY[0..5] OF LREAL := [100, 200, 300, 0, 90, 0];`); a MotionTarget binding overwrites it.
- **Point tables (MotionTarget grid):** `MotionTarget.CountX/CountY/CountZ` (1..64 each, product <= 64, refused before
  commit) and `Pitch` (mm, the point node's local axes, Unity convention) make one MotionTarget a grid of N points. Its
  `Variable` is then a flat table `ARRAY[0..S*N-1] OF LREAL` (S = 6, 7 with a rail): point k = ix + CountX*(iy + CountY*iz)
  at elements `S*k .. S*k+S-1`. The `Position` port stays `ARRAY[0..5|6]`: copy point k into a local array first -
  `FOR i := 0 TO S-1 DO pos[i] := P_Slots[S * k + i]; END_FOR;` then `Position := pos`. N = 1 is a single point as before.
  "Copy ST declaration" in the Inspector writes the table declaration with this loop as a comment.
- **NAMESPACE (realvirtual dialect, not strict IEC 61131-3):** `NAMESPACE GVL_Cell ... END_NAMESPACE` around one or more
  `VAR_GLOBAL` / `VAR_GLOBAL CONSTANT` blocks gives their globals the namespace `GVL_Cell`, exactly like a PLCLibrary with
  that GVL name: `GVL_Cell.x`, `{attribute 'qualified_only'}` (in front of NAMESPACE it covers every block inside, in
  front of a VAR_GLOBAL only that block), same signal names and start values. Several NAMESPACE blocks with one name
  merge; they must agree on a `qualified_only` in front of NAMESPACE (a GVL has one setting). Refused with line/column: nested NAMESPACE, PROGRAM/FUNCTION/FUNCTION_BLOCK/TYPE inside, an empty NAMESPACE,
  NAMESPACE inside a PLCLibrary, and a name equal to a PLCLibrary GVL name, the program's GVL name or a POU/type name.
  `NAMESPACE`/`END_NAMESPACE` are keywords now (not usable as identifiers).
- **Enums:** user TYPE enums support `TO_DINT(eMode)` / `E_Mode_TO_INT(eMode)`;
  no number-to-enum conversion function.

- **Parametric family values:** `v := GET_PARAM('Warehouse', 'Rows');` (`GET_PARAM(COMPONENT, NAME) : REAL`) reads the
  EFFECTIVE parameter of a parametric family (`Values`, else the `Default`; bool = 1.0/0.0, numeric enum = its number)
  on every scan, so a change of the family takes effect at the next scan. `COMPONENT` is the family node or a
  placement root with exactly one family below it. Read-only, never constant-folded. A failure (unknown component,
  no or several families, unknown or non-numeric parameter) answers 0.0 and shows in Problems as `plc-param`
  (cleared when the call succeeds again). See `web_help('parametric')`.

- **MU data (`MU_*`, standard ST, no switch):** read and write the data document of a load unit (MU) by its id
  (`DINT`, e.g. from a reader's or transfer place's int signal) and a path in the MU data path syntax
  (`sku`, `items[0].qty`, `["text key"]`; lists 0-based). `MU_EXISTS(MU) : BOOL`, `MU_HAS(MU, PATH) : BOOL`,
  `MU_LEN(MU, PATH) : INT` (-1 where no list stands), `MU_GET_INT`, `MU_GET_REAL`, `MU_GET_BOOL`,
  `MU_GET_STRING` `(MU, PATH, DEFAULT)` and `MU_SET_INT`, `MU_SET_REAL`, `MU_SET_BOOL`, `MU_SET_STRING`
  `(MU, PATH, VALUE) : BOOL`. Integers are `DINT`, reals `LREAL`. An unknown MU, a missing path or a value of
  another type reads the DEFAULT; a write goes through the MU data rules (schema, limits) and answers FALSE when
  refused, with one Problems entry per call site (`plc-mu-data`). A literal PATH is checked when compiling, a
  computed one (`CONCAT(...)`) at run time. Call `MU_SET_*` as an expression (`ok := MU_SET_INT(...);`).
  - **DES:** `MU_*` work in DES on the MU data of the run (also in snapshots). The id names the MU living now: a
    retired MU reads defaults, a later MU with the same id is a new MU. A change of MU data does NOT wake the
    program: it scans when a signal it reads changes (the id signal), so read the id from a signal; a program that
    reads no signal gets the hint D7.
  - Whole documents as a JSON value (`MU_READ` / `MU_WRITE`) and dynamic data in variables: the realvirtual JSON
    type, `web_help("plc-dialect")` - not portable to CODESYS/TwinCAT; use it only when the user asks for it or
    the task needs dynamic data.

```iecst
PROGRAM CheckPart
VAR_EXTERNAL
  PartId : DINT;
  Slot : INT;
  Sku : STRING(40);
  Lines : INT;
  Qty : DINT;
  Checked : BOOL;
END_VAR
IF MU_EXISTS(PartId) THEN
  Sku := MU_GET_STRING(PartId, 'sku', '');
  Lines := MU_LEN(PartId, 'items');
  Qty := MU_GET_INT(PartId, CONCAT(CONCAT('items[', INT_TO_STRING(Slot)), '].qty'), 0);
  Checked := MU_SET_BOOL(PartId, 'checked', TRUE);
END_IF;
END_PROGRAM
```

**Not supported (compile diagnostic with line/column)** — arrays of `STRING`/`WSTRING`, multidimensional arrays, structs and
non-enum `TYPE` declarations, date and time-of-day types (`DATE`, `TOD`, `LTIME`), several runnable `PROGRAM`s in one source,
`ACTION`/`METHOD`, recursion, `VAR_INPUT`/`VAR_OUTPUT`/`VAR_IN_OUT` in a `PROGRAM`, conditional compilation pragmas,
positional FB arguments, writing an FB output member (`t.Q := ..`; input members such as `t.PT := ..` can be written),
nested comments. Supported: bit-string types (`BYTE`/`WORD`/`DWORD`/`LWORD`), `CASE` ranges (`1..5`), `VAR_GLOBAL`,
typed and based literals (`INT#5`, `2#1010`, `16#FF`); `RETAIN`/`PERSISTENT` are accepted with an info diagnostic and
behave like `VAR`. Finite integer stores wrap at the target width (8/16/32 bit, signed and unsigned: `x : INT := 32767; x := x + 1;`
gives `-32768`); 64-bit types are range-checked and an unsafe result (beyond 2^53 - 1) stops the PLC.

## PLC symbols and CONNECT addresses

Use the model signal's **runtime symbol** as the CONNECT signal name. For automatic
matching, copy the controller's unique `symbolKey` exactly, including case, slashes,
dots and quotes. For example, an S7 output can have symbol `Band1_Ein`, model
`Comment` of `Run belt` and CONNECT `protocolAddress` of `Q0.0`. Store the address
only in CONNECT. Leave the node name free for the hierarchy.

- Use **Fill from controller** for an existing model. Check the preview. Fill creates
  missing entries, fills empty addresses and aligns CONNECT types with the model.
  It preserves a configured address. A spelling variant is a suggestion only.
- If the symbol is a domain name or the controller supplies no unique key, map the
  model name explicitly to the verified address in CONNECT. Preserve existing mappings.
- Read `label` from `web_signal_status` for display. Inspect `modelComment` and
  `plcComment` separately when present. Optional `comment` prefers model text.
  Signal search matches either comment and the controller address.
- For Sparkplug B, use the complete `Group/Edge/Device/Metric` path for both
  `symbolKey` and `protocolAddress`. Keep any slashes in the metric name.

### Legacy projects

Run `web_execute("signal.automapCheck", {"interfaceId":"S7"})` before considering
`signal.automapApply`. S7 Automap recognizes only a valid legacy `address · text`
in a comment. A bare address, pipe or hyphen does not qualify. Unity metadata is
a separate legacy source. PLCSIM Advanced Automap matches tags and can extend
the data block filter. These import paths are separate from exact symbol matching.

For cleanup, preview `editor.signalMigrateAddressesCheck` with the S7 interface
and full model node addresses, or `editor.signalAdoptPlcCommentsCheck` to copy
PLC text into empty model comments. Review edits, skips and conflicts. On approval
use the corresponding command without `Check`, the reviewed targets and the
preview's `expectedRevision` and `expectedInstance`. Re-preview on change.
Use `editor.signalRename` with `dryRun: true` before changing any symbol.

## Signals other components publish for a PLC

Two Private features hand a controller their results through ordinary signal slots, so the
ST program only needs a matching `VAR_EXTERNAL`:

- `PackPattern` (`web_help("packaging")`): the program writes the slot number into the
  `SlotIndex` signal (PLC output) and reads `SlotX`, `SlotY`, `SlotZ`, `SlotC` (mm, deg in
  the `Reference` frame), `SlotCount`, `FilledCount` and `Full`.
- `DriveSizing` (`web_help("robot")`, section *Drive check*): the program sets its
  `CycleSignal` (PLC output BOOL) once per machine cycle; a rising edge ends a cycle.
  Without it the drive check stays `incomplete`.

A conveyor publishes four signals for a controller: `Flow.Run` (the program writes it: TRUE lets the zone run,
FALSE holds its part), `Flow.Occupied`, `Flow.Running` and `Flow.PartCount` (the program reads them). The name
carries the scope of the conveyor in front: a planner placement uses its placement name
(`RollConveyor2m_1.Flow.Run`); a conveyor built inside the document needs an `InstanceScope` component on its
root (`editor.addComponent`, type `InstanceScope`), then the prefix is that node's name
(`Einlauf_3.Flow.PartCount`). Without it every such conveyor shares the bare `Flow.Run` and Problems reports
`instance-signal-collision`; the names change with the next load of the document. A name with dots is not an
ST identifier — bind it with the `@signal` pragma on the declaration, one name per declaration:

```iecst
VAR_EXTERNAL
  Run3   : BOOL; (* @signal: Einlauf_3.Flow.Run *)
  Count3 : INT;  (* @signal: Einlauf_3.Flow.PartCount *)
END_VAR
```

Find the names with `web_signal_list`.

## Authored motion target reachability

Use `web_query("motion.group.checkTargets", {"groupPath":"Cell/Motion"})` to read the
current reachability check of a deployed Robot group. The response is
`{ revision, state, targets }`; state is `valid`, `failed`, `checking` or `unavailable`.
Each target reports its occurrence `address`, `name`, ST `variable`, `reachable`,
`code` (`joint-limits`, `unreachable`, `rail-limits`, `configuration-geometry-unsupported`,
`configuration-singular`, `configuration-no-solution` or null), `refusal`, `singularity`
and `nearLimit`. Only valid MotionTarget bindings are checked; invalid bindings keep
their own Problems and are never classified as unreachable. With a rail, the target's
stored seventh value is checked against rail limits and solved in Fixed mode.
A grid MotionTarget is checked per grid point: each row adds `point: { k, ix, iy, iz }`, and its `address` (and
Problems id) is the point's occurrence address + `#k`.
The query is read-only (class `read`): it writes no signals, claims no live solve slot
and moves nothing. Checks start automatically after deployment and changes to targets,
robot/tool/rail geometry, committed transforms or MC_SetCoordinateTransform, in frame slices
outside the PLC scan. A changed revision discards the interrupted result.

`MotionGroup.RequireReachableTargets` is a Robot-only boolean, false by default,
using the standard inspector switch and taking effect on the next deploy. With it on,
MC_GroupEnable and new moves stay Busy while checking, pass after a valid check, and
return `16#8014` REACHABILITY when the check fails or is unavailable. Running motion
continues. `motion-target-unreachable` includes the target, robot and reason, as an
error with the field on or a warning otherwise; `motion-target-check-stale` is info
while a required command waits. Problems clear after repair and on teardown.
The gate `plc.motion.reachCheck` (released 2026-12-10) controls the check, command and interlock;
without it or the commercial PLC, the query returns state `unavailable`. With the
gate off, RequireReachableTargets has no effect.

## ST program export (beta)

Generate a scaffold with `web_execute("ik.path.generateSt", {"path":"#<IKPath-node-id>","name":"Cell_ST"})`
(`name` is optional). Gate `robot.pointBinding` and the Commercial PLC are required.
Supply the IKPath's exact full path or address. The command replaces each IKTarget
with a MotionTarget on its node, transfers taught E1 to `Rail`, clears the path list
and creates an inactive program and active document GVLs with pose values in one
undo step. Shared or placed targets are refused before writing. For points inherited
from a base GLB, open the asset editor. Undo restores the original path and targets.
The result includes `programAddress`, `createdLibraries`, `createdBindings` and
`requiresOwnership`. Assign the group's Program and activate it explicitly.

Generated ST calls every move once with Execute FALSE during `S=0`, then sets
`S := 10` for the following scan. Retain that init scan after edits so protected
program/library redeploy and reset can arm every move. Each visit uses its own
move instance and Done latch; the terminal step holds.

`web_query("plc.program.export", {"programPath":"Cell/PLC"})` returns `{ fileName, text, warnings }`:
one IEC 61131-3 `.st` file with a header comment, the program's own `Code`, then every PLCLibrary GVL that
declares an exported point (its text unchanged but the start values, its `VAR_GLOBAL` blocks wrapped in
`NAMESPACE <GVL name> ... END_NAMESPACE`, `qualified_only` as the library declares it), then `RV_WORLD_FRAME` /
`RV_WORK_OBJECT` as `VAR_GLOBAL CONSTANT` (program namespace, only when set). The whole text compiles as one
source with the realvirtual ST compiler (NAMESPACE is realvirtual dialect, not strict IEC 61131-3). For
CODESYS / TwinCAT tell the user to split it into the project's objects: the program into a program object,
each NAMESPACE body into a GVL object of that name, the frame block into a GVL (it is data). Code is never
rewritten: only the start values of bound points change (the published pose in the group's PoseConvention,
mm/deg, seven values with a rail). Read `warnings` before handing the file on (unbound points, `RV_*`/
realvirtual blocks with line, also in carried libraries (line local to the library), rail E1, runtime MC_SetCoordinateTransform, replaced start values, a file that
does not compile on its own, e.g. a library POU the export does not carry).
Read-only (class `read`); gate `plc.program.export`, otherwise `unavailable`.
The inspector action "Export ST" downloads the same file.

Deployment, activation and group ownership are not prerequisites for exporting a
generated scaffold. If a point has no valid session publication, export reads its
unique active document GVL by full symbol name, verifies LREAL type, axis count
and complete stored start values, and includes it with the declaration's source
`path:line`. A valid session publication takes precedence. Missing, ambiguous or
incomplete stored declarations give a visible reason, never zero-filled values.
This fallback publishes nothing and does not change the document or runtime.

## Tool reference

<!-- BEGIN GENERATED: tool-reference plc — do not edit; run `npm run gen:mcp-docs` -->
_0 tools in this family, generated from the @McpTool decorators — do not edit by hand._

| Tool | Access | Parameters | Summary |
|------|--------|------------|---------|
| _none_ | | | |
<!-- END GENERATED: tool-reference plc -->

## PLC tests

Create one `PLCTest` component per test. Its `Code` uses the same ST editor as
PLCProgram.Code; save with Ctrl+S or on focus loss. It is never deployed as a scene
program. `Target` optionally references a PLCProgram via the standard picker.
`MaxScans` is 1..1,000,000 (default 10,000), `ScanTime` is 1..1,000 ms (default 10).

Name the program `PROGRAM T_<Name>` and declare `T_Done`, `T_Fail` (BOOL),
`T_FailId`, `T_Asserts` (INT). Increment T_Asserts for every checked assertion;
set T_Fail and a distinct T_FailId on failure, and T_Done when finished. Example:

```iecst
PROGRAM T_Check
VAR
  T_Done : BOOL; T_Fail : BOOL;
  T_FailId : INT; T_Asserts : INT;
  Actual : INT := 7;
END_VAR
T_Asserts := T_Asserts + 1;
IF Actual <> 7 THEN
  T_Fail := TRUE;
  T_FailId := 101;
END_IF;
T_Done := TRUE;
END_PROGRAM
```

Run `web_query("plc.testRun", {"all":true})` or supply `{"path":"Cell/Test"}`
for one test. Optional `maxScans` overrides each component's scan limit.
The result is `{tests:[{path,result,failId,scans,asserts,message?}]}`, sorted by path.
`pass` requires T_Done and at least one assertion; T_Fail yields `fail` with
T_FailId. Compilation/runtime errors, missing convention variables, an unresolved
Target, zero assertions at completion, or reaching the scan limit yield `error`.
LastResult, LastFailId and LastScans are transient inspector readouts.

Tests run in an isolated runtime with a private signal table and virtual clock.
They never access the scene SignalStore or scene runners. The test scans before
the optional target, using the target's active model libraries and virtual axes.
PLC tests require the commercial virtual PLC and use the read-only web_query door.

## Triggering a Source from the PLC

Source on a signal: bind `SourceGenerate`; one MU per rising edge in continuous and DES (for example a retrieval
command that triggers the outfeed of a high-bay). Details: `web_help("des")`, section "Source on a signal".


MotionTarget is a plain point: pose from the node, Configuration = Auto or one of eight shoulder/elbow/wrist
combinations, Rail = fixed mm or null (Automatic per grid point at cold publication). Arrays stay 6/7 values;
no solution refuses the complete table with Problems. Configuration follows Position provenance and array/grid
copies; all possible sources must agree (16#8025 otherwise). LIN and active-frame PTP keep their start branch
(16#8026 / 16#8027 for a change). Geometry unsupported, singular and no solution are 16#8022/8023/8024.
An IKTarget on the same node prevents publication and blocks deployment.

## Editing a MotionTarget

The commercial PLC feature supplies the shared robot point editor for plain MotionTargets in Robot groups.
`motion.target.set` edits a full NodeId target: world `positionJson` (mm), `rotationJson` (degrees), canonical
`configuration`, fixed `rail` (mm) or `automaticRail`. It is one undoable command and can be recorded in a macro.
The descriptor is public; execution requires the commercial feature (gate `robot.pointGizmo`, stable since 6.11).

The pose popover's “PLC sees” row reads the published GVL values in PCS/WCS/MCS and the deployed PoseConvention,
including MotionFrame Source and Offset. Its states are published, pending (including changes awaiting redeploy),
invalid with a reason, or no deployment. An authored frame/convention change does not silently reinterpret the running PLC.
Automatic rail publication solves the entire revision in the background. Until all points succeed, no partial new
table is published and new moves from that unresolved source are refused. A failed or timed-out solve names its reason.
Editing a target while its group runs previews a ghost; it does not overwrite the running axes.
