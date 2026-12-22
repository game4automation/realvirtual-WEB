# Robot workflow

Use `web_commands(query="ik.")` for argument schemas. Commands use the same validation
and undo route as the inspector. Author in the active project or asset document.
Use an exact full node path such as `Cell/Program1/Pick1` or an address such as
`#point-id` or `placement-id#point-id` for each supplied `ik.*` node argument,
including the second reference in `ik.target.setGrip`. Replace the examples with
values from the open document. A short name or suffix fails even with one match.
On `target-ambiguous` or `target-not-found`, choose the intended candidate from the
error and retry with its full path or address. Macros record resolved addresses.

Saved references identify one occurrence. A missing or wrong-type target stays
unresolved. Web files with path-only robot references report a problem. Only a
Unity import without `idVersion` can resolve an exact stored full path.

Stop everything running on one robot with
`web_execute(command="ik.robot.stop", args={"robotPath":"Cell/Robot"})`.
It stops the robot's paths and manual session, including a paused loop or chain,
and releases their axes. It never releases a MotionGroup lock or a foreign axis
claim. Point editing resumes only after motion has ended and authority is free;
the point editor displays the blocking controller or document reason.
`web_query(command="ik.path.selectFirstProblem", args={"pathPath":"Cell/Program1"})`
selects the cached geometric problem waypoint from the last `ik.path.check` and
reports the editor's blocking reason. It performs no new check; unknown, stale
or ok cache entries return `selected:false`. Selection is
view state only, so this command has class `read` (commands-mcp rule 5); it
changes neither document data nor motion state.

## Change the robot in a socket

Use the socket address in `web_query(command="librarySelector.options", args={"node":"#socket-id"})`.
Choose an offered ID and call `web_execute(command="layout.socketReplace", args={"socketAddress":"#socket-id","catalogId":"chosen-id","providerId":"library-projects","sourceId":"prj_realvirtual_hosted_library"})`.
`web_execute(command="librarySelector.open", args={"node":"#socket-id"})` only opens the dialog for a person to choose.

## Tool on a placed robot

In the robot asset, put an `AssetSocket` with `Accepts: ["robotflange"]` on the flange snap.
Select it in **Robot IK → Tool socket** (`RobotIK.ToolSocket`). In the Commercial editor an
empty, editable field shows compatible sockets in this asset. A storage seat can also
match, so check the location. Save the robot asset and reload any open cell that uses it.

`Kinematic.Parent` has no effect across placements. Each document is baked separately.
Mount the tool in the flange socket. Use a Grip to pick up a workpiece at the TCP.

In an editable cell in planner mode, start with an empty socket. Substitute the outer
placement id from `layout.list`, the absolute socket address (`<placement>#<socket-id>`),
the RobotIK path and two distinct project tool ids from `library.catalogList`.
Here tool A is `tool` and tool B is `near`. Both have a matching flange counter-snap
aligned with the tool origin and a single `robottcp` port. The robot has its own TCP.
Run the calls in order. The comments show the relevant response fields with the
Commercial tool TCP active and macro recording off.

```js
web_execute("layout.snapAttach", {"targetId":"plc-robot-a","socketAddress":"plc-robot-a#nid-socket","catalogId":"tool"})
// {"ok":true,"command":"layout.snapAttach","status":"ok","recorded":false,"value":{"socketAddress":"plc-robot-a#nid-socket","assetId":"tool","ownSnapName":"Snap-ZP-robotflange","matchingCounterSnaps":1}}
web_query("ik.robot.state", {"path":"Cell/Robot"})
// {"ok":true,"command":"ik.robot.state","status":"ok","recorded":false,"value":{"tcpSource":"tool","toolAddress":"plc-robot-a#nid-socket"}}
web_execute("layout.socketReplace", {"socketAddress":"plc-robot-a#nid-socket","catalogId":"near"})
// {"ok":true,"command":"layout.socketReplace","status":"ok","recorded":false,"value":{"socketAddress":"plc-robot-a#nid-socket","assetId":"near"}}
web_query("ik.robot.state", {"path":"Cell/Robot"})
// {"ok":true,"command":"ik.robot.state","status":"ok","recorded":false,"value":{"tcpSource":"tool","toolAddress":"plc-robot-a#nid-socket"}}
web_execute("layout.detach", {"targetId":"plc-robot-a","socketAddress":"plc-robot-a#nid-socket"})
// {"ok":true,"command":"layout.detach","status":"ok","recorded":false,"value":{"socketAddress":"plc-robot-a#nid-socket","assetId":null}}
web_query("ik.robot.state", {"path":"Cell/Robot"})
// {"ok":true,"command":"ik.robot.state","status":"ok","recorded":false,"value":{"tcpSource":"tcp","toolAddress":null}}
```

Attach and replace can also return `value.providerId` and `value.sourceId` for a qualified
reference. Check `value.assetId` to confirm the new tool. `value.toolAddress` identifies
the hosting socket and stays the same through the swap. Only the Commercial tool TCP
reports `tcpSource: "tool"`. After detach or without that feature, the source is
`"tcp"` for the robot's own TCP or `"flange"` if it has none, with `toolAddress: null`.

For named tool TCPs, query `ik.robot.state` with the robot's `path`. Check `activeTcp` (name, address, selection), `availableTcps` (name, address, `default`), `tcpFindings`, `tcpChangeAllowed` and `tcpChangeRefusal`. A pending authored change sets `tcpChangePending` until standstill.
Use `ik.robot.selectTcp` (sim) with `{"path":"Station/Robot","tcp":"Driver"}` at standstill. For duplicate names, pass the exact address from `availableTcps` as `tcp`. The selection applies to this robot only and is lost on reset or reload.

## Robot hover menu and quick programming

RobotIK.HomeJoints is an optional web-only home position in axis chain order: degrees for rotary
drives, millimetres for linear drives. Empty means no home. It is applied once when a PLC motion
group binds the robot and takes effect on the next PLC deploy. Capture the current drive positions
with `web_execute(command="ik.robot.setHomeJoints", args={"robotPath":"Cell/Robot"})`, or pass
explicit values with `args={"robotPath":"Cell/Robot","joints":[0,10,20,0,30,0]}` (exactly one finite
number per axis). Use `args={"robotPath":"Cell/Robot","joints":[]}` to clear it. Each call is one
undo step; macro recording stores the resolved numbers.

Hover the robot for New path, Teach point, Run/Stop (with the active path name), Home, Jog, Reachability and Export program.
Hover a path marker for Move robot here or Delete (removes the point from its path; the other point actions are in the point toolbar of a selected point). This works in HMI,
the planner and the asset editor, also for nested placements. No menu is shown during a gizmo drag.
Entries that cannot run are hidden (the menu title `<robot> · <path | no path>` shows the state);
the command itself answers with the refusal. Edit entries are also hidden when the document cannot
save to its own project. One rule per command kind decides in the asset editor
(`robotCommandRefusal` in `robot-command-gates.ts`). Outside the asset editor, motion
requires an advancing simulation. In the asset editor, Jog, Home and Go to run as an
ephemeral PREVIEW without Play: the pose is never saved (save, save-as, GLB download, share and the
test run all put the robot back first), `Drive.StartPosition` only changes by an Inspector edit,
and the preview writes no undo step and no macro line. Escape or `ik.robot.stop` ends it. Moving the
TCP with `web_move_robot_tcp` and running a path (`Start the test run to run the path`) still need the
test run, which also allows motion. During the test run, Teach, path authoring and removal are refused
with `Stop the test run to teach`.

A robot that a `MotionGroup` with `Kind = Robot` drives (its `Kinematics` names this
robot occurrence) is PLC-driven, before and after Play alike. Its menu title reads
`<Robot> · Driven by PLC (<Group> / <Program>)` (`program unbound` without a
resolvable program); Run, Reachability and Export program are not offered, Stop,
Home and Jog stay. **Open ST program** opens the group's PLC program in the PLC
editor (`ui.panel.open` with `panelId:"plc-editor"` and the program's address as
`target`; not offered in the Viewer mode). Teach is refused, in the menu and through
`web_execute`, with `Driven by PLC (MotionGroup '<Group>', program '<Program>'):
points come with plan-2404` — the ST program does not read IKPath points yet.

- New path: `web_execute(command="ik.path.create", args={"robotPath":"Cell/Robot","name":"Program1"})`.
  The hover entry supplies the first unused `ProgramN` name among the destination's
  children (`Program1`, `Program2`, ...). It activates the new empty path immediately.
  Use New path again for a second program, then Teach point to append to that new
  active path. Each creation is one Undo step. Creation changes the active selection;
  it does not stop a path that is already running. New path remains available when
  several paths exist but none is active.
- Teach: `web_execute(command="ik.robot.teach", args={"robotPath":"Cell/Robot","pathPath":"Cell/Program1"})`.
  Omit `pathPath` to use this robot's active path. If there are no paths, Teach
  creates `Program1` and the current-pose point in one transaction (one Undo step
  and one recorded macro command). Failure rolls back both. On a rail the point
  stores `ExternalAxisMode=Fixed` and the current `ExternalAxisPos`.
- Move to a point: `web_execute(command="ik.robot.goTo", args={"robotPath":"Cell/Robot","targetPath":"Cell/Program1/Point1"})`.
  This replays saved joint and rail values with the existing synchronized speed,
  acceleration and jerk profile. It runs no IK solve and saves nothing. The point
  must belong to a path of the specified robot. Dynamic physics axes are refused.
- Home: `web_execute(command="ik.robot.goTo", args={"robotPath":"Cell/Robot","home":true})`.
  Each drive, including the rail, returns to its `StartPosition`. Stop with
  `ik.robot.stop`; a reset, removal or ownership takeover also cancels the move.
- Keep a shared scene point: `web_execute(command="ik.target.remove", args={"pathPath":"Cell/Program1","index":0,"keepNode":true})`.
  `index` is the raw `IKPath.Path` reference index. Only that membership is
  removed; the node and other paths remain. Target-form deletion removes an
  owned asset point in the editor, or an op-created scene point in the planner. Deleting a
  shared point is refused with the names of its other paths and ST variable.
- Delete a shared point explicitly:
  `web_execute(command="ik.target.remove", args={"targetPath":"Cell/Pick","pathPath":"Cell/Program1","force":true})`.
  `pathPath` identifies the acting path when a point belongs to several paths.
  Force removes the point, every path entry referring to it, and its ST binding
  as one undo step. `editor.delete` and `layout.remove` accept `force:true` for
  the same consumer check; their UI Delete controls ask for confirmation first.
  Authored point subtrees must be deleted in the asset editor. Paths inside the
  deleted subtree are excluded from the consumer check and cleanup.

Active path is runtime state per robot: its only path; otherwise the last used
path in this session; otherwise the first `StartPath`; otherwise none, with
`Select a path of this robot first`. Select a path or one of its points in the
hierarchy, or pass `pathPath` explicitly. A point shared by paths of two robots
has no hover menu: supply `robotPath` in the command. New programs for
placed robots belong to the project beside the outermost placement. Adding nodes
to an existing path inside placed library content is refused. Teach continues an
asset-owned active path in a new project program beside the reference;
`ik.path.create` can also create an explicit project program.

Delete (ik.target.remove) uses the only path containing the point; if several contain it,
the active path must be one of them. The RobotTools port is module-global, so
simultaneous robot-tool use in two viewers or embeds is not isolated. Markers
participate in picking in all modes; clicking one can also change selection.

### Planner paths and axis references on a placed library robot

For virtual PLC motion, create a `MotionGroup` in the placing document. Set `Kind=Robot`,
`Kinematics` to the placed RobotIK or its mount, `Program` to the PLCProgram and `Variable` to
its declared `AXES_GROUP_REF`. The group always derives the joint drives and optional rail.
An `Axes` entry or `MotionAxis` child blocks deployment with `robot-legacy-form`.
Keep the library asset unchanged. Use the full address of the intended occurrence.

On `MC_GroupEnable` the group takes the current drive positions and claims the axes.
A running IKPath on those axes pauses. A local `Drive_FollowPosition` yields while the
group owns the drive. After `MC_GroupDisable` it holds the released pose until a new
accepted write to `Position`. DES snapshots include robot motion, ownership and E1.

For an external PLC, HIL or ctrlX, omit the MotionGroup. Bind each joint drive's
`Drive_FollowPosition.Position` to its PLC output. Use PLC inputs for feedback.
Store changes to placed component values as overrides on the outermost placement.

Place the library robot in a writable project document, hover it and choose **New
path**, then **Teach point** twice to capture two points. New path and each Teach
are separate Undo steps. Paths and targets are project nodes beside the outermost
placement, with targets below their path; the library file receives no edit.
Save writes the project document. Reload keeps the robot binding and target
membership by stored node addresses, including robots inside nested placements.
Undo creation before saving removes that program from the saved project. Undo
of a Teach removes that point and its membership; Redo restores the edit. Save
advances the planner history floor, so perform these Undo operations before Save.

In the planner Inspector, **RobotIK → Axis** uses the standard ordered Drive
reference picker. The field label sits on the left; reference chips, remove
crosses, up/down arrows and **+ Add** sit on the right and wrap as needed. Empty
Axis lists are allowed and show **+ Add**. Single-reference pickers use
**— none —** for an empty reference; Axis is a list, not a single-reference field.
Missing references remain visible, and ambiguous candidates are listed disabled
with their reason. Reorder or remove entries explicitly; unresolved entries are
kept until changed. A bare path string is refused with `bare string is not accepted`;
use the picker or a reference object through the command API.

For project-owned robots the row edits the project component. For placed library
robots it stores a component-value override on the **outermost placement**, even
when the robot is nested. References in that override are addressed from the
project document. The library's nodes and transforms are not edited. Revert/reset
removes the override and restores the source value; Undo restores both the value
and its override, and Redo reapplies the reset. Removing all Axis entries stores an
explicit empty list; it does not revert to the source list.

Reference controls are read-only with a visible reason in variant mode:
`Reference editing is read-only in a variant. Switch to Base to edit references.`
For a transient or non-writable project document the reason is
`The document is not saveable. Save into project to edit references.`
Without an editable target it is `No editable document is available`.
The asset editor keeps its existing picker and writes into its own document.

This planner workflow applies to RobotIK robots. Delta mechanisms have their own planner
commands; see **Delta mechanism paths in the planner** below.

## Delta mechanism paths in the planner

With Private and development gate `mechanism.plannerPaths` released, placed
Deltas support project-owned paths. A main-model Delta refuses with
`mechanism-main-model-use-editor`; choose **Edit in the asset editor**.
Without Private or gate release these commands answer `unavailable`.

Use `web_commands(query="mechanism.")` for schemas, then `web_execute`:

1. `mechanism.pathCreate`: pass `mechanismAddress` and an explicit member
   `targetLinkAddress`. Keep `pathAddress` from the result. The hover menu offers
   ONE **New path** per placed Delta: when the part has exactly one flange socket
   (`Snap-..-robotflange`) it creates the path for the nearest link above that
   socket (RL3: Platform, RL5: Tilt); without one, or with several, it opens a
   link picker (**New path for <link>** per link, **Cancel**).
   `mechanism.pathLinkPicker` (`mechanismAddress`, `on`, optional `purpose`:
   `path` or `jog`) opens/closes that picker and answers the links with their
   `targetLinkAddress`; it is view state only.
2. `mechanism.plannerJog` (Play required, like `ik.robot.jog`): pass
   `mechanismAddress`, `on: true` and an explicit `targetLinkAddress`, or
   `pathAddress` to jog that path's TargetLink (a different link is refused with
   `mechanism-jog-link-mismatch`). A move handle sits on the link; each handle
   move is solved position-only by the mechanism solver. Unreachable positions are
   refused with the Problem `mechanism-jog-unreachable` and the handle snaps back.
   `stepMm` (0 = continuous) sets the handle step; `on: false` ends the Jog. It is
   a runtime gesture: no Undo step, no macro line. It refuses while a path runs
   (`mechanism-jog-busy`); while it runs, `mechanism.pathRun`/`moveToTarget` on its
   axes are refused with `mechanism-axes-owned`, and a chained path (`StartNextPath`)
   that would start on them ends its run with a named error. It ends
   on takeover (live, forced or remote input: `mechanism-jog-taken-over`, no restart
   after the release), Reset, a document switch, removal of the mechanism and the
   switch to the asset editor. Pause holds it (no solve until Play). The hover
   menu's **Jog** uses the active path's link; only without an active path the
   flange link, else the link picker (**Jog <link>**). An active path whose
   TargetLink is unresolved or not a link of its mechanism is refused with
   `mechanism-jog-path-link-invalid`, never jogged on the flange link instead.
3. `mechanism.teach`: pass `pathAddress` to capture the link's current pose and
   append an addressed target in one Undo step. Repeat at each desired pose.
   Teach in the Jog menu passes the Jog's own path and link.
4. `mechanism.pathRun`: pass `pathAddress` and let simulation advance.
   `mechanism.pathStop` stops that run, including its chain.

`mechanism.targetCreate` creates an unlisted target. Add it with
`mechanism.pathAddWaypoint` (`pathAddress`, `waypointAddress`, optional `index`).
`mechanism.pathRemoveWaypoint` takes `index`; `mechanism.pathMoveWaypoint`
takes `from`/`to`. Indices address the stored list, including unresolved entries.
`mechanism.moveToTarget` takes `pathAddress` and `targetAddress`: **Move here**
uses the source path's interpolation/speed without dwell or target signals.
Runtime commands save nothing; authoring supports Undo/Redo and project save.
Paths and targets stay outside the placed library asset. Select paths/targets
in the hierarchy for their actions; Delta point markers are not pick targets.
PLC-driven public demos remain unchanged. Planner motion refuses conflicting
axis ownership or a wired position follower. In the asset editor use the
existing mechanism tools, including `mechanism.trajectoryRun`.

**Mounting height.** A library part whose `WebPivot` carries `MountHeight` (mm,
the height of its mounting plane above the floor; library RL3 1250, RL5 2050) is
placed hanging at that height by `layout.place` without `y`. Priority: `onto` or
a port snap, then an explicit `y` (also 0), then MountHeight, then Drop to
surface. Drag and Drop to surface keep its current height; change it with an
explicit `y` in `layout.move` or the Inspector Position Y (m). A duplicate keeps
the source's current height.

**Points follow the placement.** Moving, rotating or raising a placement
(`layout.move`, drag, Inspector, Set Position) carries the paths whose
`Mechanism` lies in it and the targets their `Path` lists, in the same Undo
step. A target shared with a path of another placement stays where it is. Old
documents load unchanged.

## Use a point in an ST program (Commercial)

On an owned, plain point node, use `ik.target.setPlcName` to create or rename a
`MotionTarget` binding. Supply `target` and optionally `group` and `variable`.
An empty `group` clears the group. An empty `variable` removes the binding.
The command resolves omitted choices before macro recording and creates one undo step.

`web_execute(command="ik.target.setPlcName", args={"target":"#point-id","group":"#group-id","variable":"gvl.P_Pick"})`

A node with both `IKTarget` and `MotionTarget` blocks deployment. To convert a path,
run `web_execute(command="ik.path.generateSt", args={"path":"Cell/Program1"})`.
This replaces the IKTargets with MotionTargets on their original nodes, clears the path list
and creates an inactive program and GVLs in one undo step. Shared and placed targets
are refused. See `web_help("plc")` for activation and ownership.

A named point can be a grid (pallet or rack slots): set `MotionTarget.CountX/CountY/CountZ` and `Pitch` (mm, along the
point node's local axes) with `editor.setField` - one undo step each; a product above 64 is refused with a named
reason and no history step. The variable is then a flat table `ARRAY[0..S*N-1] OF LREAL` (S = 6, or 7 with a rail);
point k = ix + CountX*(iy + CountY*iz). The program copies point k into a local position array with a FOR loop and
passes that to the move. The grid points show as small markers while the point is selected.

`web_query(command="ik.target.openStBinding", args={"target":"#point-id"})` opens
the existing binding in the inspector. This read command also works for read-only
or placed points and creates no undo step or macro line.

## Jog

`web_execute(command="ik.robot.jog", args={"robotPath":"Cell/Robot","on":true,"frame":"world"})`
starts a runtime session with the existing transform gizmo at the current TCP.
Drag an axis, the centre or a rotation ring. The next manual-motion tick solves
the target near the current joint pose and applies the complete valid joint
vector. An unreachable pose holds the last robot pose and reports its reason in
Problems (`robot-jog-unreachable`); a reachable drag clears it. On a rail, Jog
uses `Fixed` at the current rail value and never searches along the rail.

During Jog, `web_query(command="ik.robot.configurations", args={"robotPath":"Cell/Robot"})`
returns the current TCP's limit-filtered solutions, zero-based `solutionIndex`,
`solutionCount`, n/m label and an opaque `expected` snapshot token.
`ik.robot.previewConfiguration` takes `{robotPath, solutionIndex, expected}` and
returns the token of the ghost it displayed; omit `solutionIndex` to hide it.
`ik.robot.switchConfiguration` takes `{robotPath, solutionIndex, expected}` and
moves into that solution. Pass `expected` from the query or preview to both
commands: if the indexed solutions or fixed rail changed, they refuse with
"Configurations changed since the preview: query ik.robot.configurations again and pass its expected token to ik.robot.switchConfiguration". The argument is optional
for clients that query and switch immediately; UI callers must always pass it.
Switching interpolates the joints, so the TCP moves between equal endpoints;
no collision check is performed.

Use `frame:"tool"` for axes aligned with the tool. While Jog is running, the
menu offers **Jog frame: World/Tool**; changing the explicit frame updates that
session. Optional `stepMm` (0/1/10/100), `stepDeg` (0/1/5/15) and `speedPercent`
(1–100, or `null` for **Unlimited**) start or update the running session. They
write no document op, undo step or saved property. Omitted arguments keep the
session values; a new session takes its defaults from RobotIK `JogStepLinear`,
`JogStepAngular` and `JogSpeed`. The Inspector saves these defaults for the next
session. Unset defaults keep continuous, unlimited, one-tick Jog. Shift still
snaps translation to 10 mm and rotation to 90 degrees.

With a speed limit, all moving axes share one progress value and arrive together.
Their speed reference is each drive's `TargetSpeed`, scaled by `speedPercent` (the
global simulation speed adds fixed steps and is not a factor here). A missing, non-positive or non-finite `TargetSpeed` on
a moving axis holds the goal with `robot-jog-speed` in Problems; stationary axes
do not constrain it. A new drag replaces the goal, and switching to
`speedPercent:null` reaches an open goal on the next tick. A second start with no
frame or settings change is refused with the robot's name.
Only one manual session may run per robot: goTo to a point is refused during Jog
and Jog is refused during goTo. Home during Jog uses the same finite speed profile
as a configuration switch and resumes Jog when complete. A path start ends Jog
synchronously before moving.

Click Jog again, send `on:false`, press Escape or use `ik.robot.stop` to end it.
Reset, model change, robot removal and live/forced/MotionGroup takeover also end
the session before another Jog pose tick. Pause holds movement; ownership is
still checked. The point editor is hidden and locked until the manual session
ends and the existing editor gates allow it to resume.

Jog is class `sim`, `macro:false`: it creates no op, Undo step, macro line or
IKTarget/IKPath field change. Reload restores the document pose. Jog works in
transient/read-only viewer documents while simulation advances; the asset editor
uses preview motion outside the test run and runtime motion during it. It requires an available IK solver
and a resolvable rig; dynamic physics axes are refused. All commands use the
existing generic command door; no separate Jog MCP tool is needed.

## Good paths

1. Start with J1 and J4 near zero and the elbow up. Keep room on J6 for the
   whole move by choosing the tool orientation before teaching the approach.
   Rigging or creating a path can fill empty `HomeJoints` on an owned robot.
   Without a home the first point prefers front/up within the best available
   reserve tier. New points follow their predecessor. Edits keep the point's
   own arm configuration when feasible.
2. Use PTP for transfer and LIN where the TCP must follow a straight line.
   Blend through clear corners. Stop exactly for gripping or precise placement.
   Leave `StartPath` off while teaching. Enable it for automatic start on Play.
   For `LoopPath`, check the return from the last point to the first.
3. Add with `ik.target.add`, then use `web_query("ik.path.check", {"pathPath":"Cell/Program1"})`.
   Review the issues and notes before `ik.path.run`. Export solves again from
   the current drives. Compare the exported joint angles with the stored points.

<!-- robot.pathQuality -->
### Development path checks

For an intentional branch change use `ik.target.solve` with `configuration`
(for example `"FrontUpNoFlip"`). Never select a path configuration by
`solutionIndex`. A change is allowed only at PTP. If LIN would cross the
boundary, the command refuses it. Insert a PTP point before the LIN move.

The check returns `quality` with configurationChanges, turnFlips, jointTravel,
minReserve and unknown. Resolve `lin-config` errors before running. Review
`config-change`, `config-unknown`, `turn-flip`, `axis-delta-gt-180`,
`joint-travel-ratio`, `limit-margin`, `home-at-limit` and `loop-closure` in
`notes`. Axis numbers start at 1. Unknown entries explain skipped checks,
including blends, linked paths, tool changes and incomplete LIN predictions.

Optional positive thresholds work without a collision manager. Defaults are
`turnFlipDeg=270` for J4/J6 at up to `turnFlipMaxRotationDeg=90` of TCP rotation,
`axisDeltaDeg=180` for any rotary joint and `limitMargin=0.1` of joint range.
`jointTravelRatio=3` compares summed joint travel in fractions of each range
with TCP travel in metres plus rotation in half turns. Below `minTcpMotion=0.01`
the ratio is skipped.
<!-- end robot.pathQuality -->

## Reachability

The hover entry reads the active path's cached `ik.path.check` result: unknown,
ok, warn or error. An invalidated result appears as unknown. Click unknown to
check; the menu stays open with `Checking...` and state `active`. Only one check
runs per live path occurrence, including concurrent UI/MCP requests. No solver
(`reachable:null`) or no targets gives unknown. Click ok to request a fresh check.
If reachability passes but `collision.checked` is false, the label is
`Reachability: ok (collision not checked)` with the neutral `unknown` colour,
not green or a warning. The cache preserves `collisionChecked` and
`collisionReason`; warning and error diagnostics keep their existing presentation.
If reachability passes and `collision.checked` is `partial`, the label is `Reachability: ok (collision partly checked)` with the same neutral `unknown` colour, and clicking it requests a fresh check.

For an explicit read use
`web_query(command="ik.path.check", args={"pathPath":"Cell/Program1"})`.
The result includes targets, issues, notes, runtime prediction and
approximate collision sampling. The cache colour uses geometric
reachability only: an unreachable target is error; a reported joint reserve or
singularity is warn. Existing `collision.checked` hits (also partial checks)
give error (red) with reason `collision`; existing unreachable reasons remain.
Sampling is approximate and can miss a brief collision between two samples,
but a reported hit is a real collision: the narrowphase is exact. A reported hit
never gives ok. No new collision query is run by the cache. An ok state does not
certify collision freedom or replay.
Runtime fallback, missing replay angles and live-solver budget remain separate.

Click warn/error to dispatch `ik.path.selectFirstProblem`. It selects the cached
unreachable/warning point, or the destination of the first collision segment,
without recomputing. Point/path edits, rig/limit changes and placement/structure
events conservatively invalidate checked paths; document commits include
coalescing, Undo and Redo. A model change clears the cache and cancels pending
checks. Path occurrences do not share results merely because their ids/names
match. Hover reads never start calculations.

Without an active path the entry is disabled with
`Select a path of this robot first`. Both commands remain class `read`, with no
document operation, history step or macro, also in read-only documents and the
asset editor. No new command or MCP tool is added.

## Export program

**Export program** in the robot hover menu opens the active path's program
preview. Choose any registered vendor: **ABB RAPID** or **SEW MOVI-C (.srlprg)**
in the public core; commercial registration adds **Universal Robots (URScript)**,
**KUKA KRL**, **Wandelbots NOVA (Python)** and **Fanuc TP/LS**. Inspect the generated
text and all exporter warnings, then use **Copy** beside a file. **Refresh
preview** regenerates the text. The output is a template; follow the exporter's
disclaimer and verify it for the controller. The inspector also retains its
existing download control.

Without an active path the menu entry stays visible and disabled with
`Select a path of this robot first`. Export itself is a read and is offered in
read-only documents and the asset editor. A robot on a rail remains refused;
the window shows the exporter's exact reason, as it does for any other refusal.
It does not independently decide whether a solver or a waypoint is usable.

For a direct read, use
`web_query(command="ik.program.export", args={"vendor":"abb-rapid","pathPath":"Cell/Program1","download":false})`.
Inspect `files`, `warnings`, `disclaimer` and any `refusal.message` in the result.
For the window, use the existing panel convention:
`web_execute(command="ui.panel.open", args={"panelId":"robot-program-export","target":"<IKPath occurrence address>"})`.
Get the occurrence address from the registry; do not substitute a point, robot
name or current selection. The path fixes the bound robot. `ik.program.export`
already has CONNECT class `read`; `ui.panel.open` retains its general class
`edit`. Opening, previewing and copying create no document history or macro line.

Export runs locally in the browser, with no cloud service. `ik.program.export`
is the registered command id (reached through `web_query`); `source:"path"` is
the default and only offered source. `source:"recording"` returns unavailable.
Without Private registration a commercial vendor also returns unavailable,
with the current `vendors` catalogue and option metadata; no formatter loads.

```json
{"vendor":"kuka-krl","pathPath":"Cell/Program1","source":"path","interface":"kuka-cell","toolId":2,"baseId":3,"emitHomeAtStart":false,"download":false}
```

Send this as the `args` of `web_query(command="ik.program.export", ...)`.
Common options are `axisBased` (true), `includeLinkedPaths` (false), `download`
(false) and `interface` (CONNECT id). The window previews without downloading;
the inspector's **Export** downloads the files and displays full warning text.

| Vendor id | Options (defaults) | Frame and output behavior |
|---|---|---|
| `abb-rapid` | `snapToPredefined:true` | `.mod`, work objects with `wobj0` fallback. A checked TCP matching the targets replaces `tool0` with `rv_tool`. Otherwise the exporter retains the tool name and warns you. Set the actual `loaddata` for `rv_tool` before running. |
| `sew-srlprg` | `kinematicNumber:1`, `motionSet:1`, `realVarBaseIndex:10`, `coordinateSystem:"Base"` | `.srlprg`, frame targets converted to base; verify text format in MOVISUITE |
| `ur-script` | `frameMode:"feature"` or `"baked"`, `jointSpeedAt100:180` deg/s (1..360), `jointAccel:1.4` rad/s², `linSpeed:0.5` m/s, `linAccel:1.2` m/s², `blendClamp:0.5` (0..0.5) | `.script`; feature uses pose_trans, baked uses equivalent base targets; verified tool pose for set_tcp. Instruction dynamics take precedence over fallback options |
| `kuka-krl` | `toolId:1`, `baseId:1` (both integers ≥ 1), `emitHomeAtStart:true` | `.src` + `.dat`. A numbered frame uses `BASE_DATA[n]` (n ≥ 1), an unnumbered frame uses inline `$BASE`. Without a frame, `baseId` applies. |
| `wandelbots-nova` | Common options only | `.py`; targets converted to base, waits as comments; adapt controller/manufacturer, TCP and IO keys |
| `fanuc-ls` | `uFrame:0`, `uTool:1` | `.ls`; numbered frame uses UFRAME_NUM=n, unnumbered uses base targets and UFRAME_NUM=0 with a frame comment; never writes PR[] |

KUKA starts with `PTP XHOME` by default. Check `XHOME` in `$CONFIG.DAT`.
With `emitHomeAtStart:false`, the first motion must be a PTP, including inside
a called routine. A first LIN returns `kinematics`. Enable HOME or start with a PTP point.

CONNECT supplies output numbers: internal signal address -> exact external
CONNECT name -> configured protocol address, never a model field. Select
`interface` explicitly when several robot interfaces exist; omission returns a
refusal listing their ids. UR do0/di0 are zero-based; KUKA out1/in1 are one-based;
FANUC uses doN/diN. Missing/incomplete/unreachable mappings emit placeholders and
warnings. All result warnings appear in the window as warning alerts, for example
`CONNECT IO configuration is absent; unresolved signals use placeholders.`

Export supports six rotary axes only; SCARA, five/seven-axis chains and rails
are refused. Full rigid-transform frames affect both position and orientation.
Dwells, input waits and outputs at a target force a stop instead of blending.
FANUC CNT approximates millimetre blend distance and J2/J3 coupling is uncorrected.
KUKA and FANUC are **ported from Unity, parity verified against Unity 6.3.6**:
for a reference program their text equals the Unity export apart from documented,
deliberate differences. There is no controller acceptance or run check for KUKA
or FANUC. NOVA remains **ported from Unity, parity not verified** (a known output
numbering difference in the Unity NOVA export); its waits are comments only. Reference
files establish regressions, not execution. Review every warning and template.

## Rig -> Path -> Targets -> Check -> Run -> Export

1. Rig an imported 6R or supported four-axis SCARA robot (the library CRX already ships rigged):
   `web_execute(command="ik.robot.rig", args={"path":"Cell/FanucCRX-10iA-L"})`.
   Inspect with `web_query(command="ik.robot.chain", args={"path":"Cell/FanucCRX-10iA-L"})`.
2. Create a project path: `web_execute(command="ik.path.create", args={"robotPath":"Cell/FanucCRX-10iA-L","name":"Program1"})`.
   `robotPath` selects the robot (full path or address); optional `parentPath`
   selects an existing owned project parent. For a placed robot, the default
   location is beside its outermost placement; for an owned robot, under the robot.
   `IKPath.RobotIK` stores a component reference by address. Only an empty field
   inherits an ancestor robot; an unresolved explicit reference stays unresolved.
   Node creation inside placed content is refused before recording an op (B16).
   Use the returned path for subsequent calls.
   A path runs by itself on Play (viewer simulation and the editor test) only with
   `IKPath.StartPath` = true; `LoopPath` = true repeats it. A new path has both off:
   pass `startOnPlay:true` (and `loopPath:true`) to `ik.path.create`, or set the fields
   later with `editor.setField`. Without StartPath, Play leaves the robot standing.
3. Add targets at reachable world poses (metres, XYZ Euler degrees), or omit the pose
   to capture the current TCP:
   `web_execute(command="ik.target.add", args={"pathPath":"Cell/Program1","name":"Pick1"})`.
   Repeat for the next waypoints. Inspect with
   `web_query(command="ik.path.inspect", args={"pathPath":"Cell/Program1"})`.
4. Check before motion: `web_query(command="ik.path.check", args={"pathPath":"Cell/Program1"})`.
   Review reachability, stored-angle drift, near limits, singularity and each LIN
   segment's `runtimePrediction` (fixed dt and SpeedOverride), plus a sampled `collision`
   result (see "Collision check"). Checking moves nothing
   and consumes no live-solve slot. Without a solver, reachability is null.
5. Start simulation explicitly with `web_execute(command="sim.playPause", args={})`
   if paused. Then `web_execute(command="ik.path.run", args={"pathPath":"Cell/Program1","timeoutMs":120000})`.
   This returns a jobId. Poll `web_macro_status(jobId="<jobId>")` for the final report
   (`finished`, `reachedTargets`, `skipped`, LIN fallbacks and error).
   Cancel with `web_macro_cancel(jobId="<jobId>")`, or stop immediately with
   `web_execute(command="ik.path.stop", args={"pathPath":"Cell/Program1"})`.
   Stop is idempotent. Timeout cancels motion and reports the signal being waited on.
   Loop/linked paths report the first finished pass with `continues`; stop them explicitly.
6. Export: `web_execute(command="ik.program.export", args={"pathPath":"Cell/Program1","vendor":"abb-rapid","download":false})`.
   Vendor program export supports **6R only**; SCARA export is refused.
   Review the returned copy-paste program template and warnings before controller use.

## Rig diagnostics and supported chains

SCARA supports R,R,P,R / R,R,R,P / P,R,R,R with parallel axes (R = rotary degrees,
P = linear physical mm). It uses the chain solver for position and yaw; tilt
reports `orientation not controllable`. Other four-/five-axis chains are refused.

`ik.robot.rigDiagnose` is read-only. Six-axis reports measure `WristType` and OPW
geometry. The runtime OPW frame adapter comes from the joint chain, supports any
base-axis direction and signed parameters, and is verified by FK. Inspect
`opwFrame` for `OPW frame: adapter verified ...` plus errors or a rejection reason.
Every Pieper solution, including singular poses, must pass chain FK below **0.1 mm / 0.1 deg** before selection.

`RobotIK.TcpOrientationSource` defaults to `Flange` (Unity flange orientation with
`ToolOffset` in the target frame); web rigs write `TcpNode`. It affects Pieper
only; cobot solving always uses the TCP node. `Drive.Offset` is included in the
chain; solved/stored axis values are drive commands. Rotary values use the
nearest feasible whole-turn representation to the reference pose; linear values
are checked directly. If any axis has no feasible value, the entire pose is
refused before changing drives or storing angles.

Rigs never reside on the document root: a root request uses the single suitable
top node; the asset editor can group top nodes transactionally, otherwise it
refuses and asks for grouping. Editor derivation reads logical kinematic parents
(group integration / `KinematicParentEnable`) without changing the authored tree.

## Robot on a linear rail (external axis)

**Robot on a Linear Axis carriage.** Attach the robot with `layout.snapAttach` onto
`Snap-YP-robotmount` (or `Snap-YP-robotmount_n` for another carriage). The carriage is
already the robot's 7th axis. `ik.robot.setExternalAxis` with that carriage's drive
answers `noop` with `externalAxis: {address, drive, role}`, also without an open asset
document and with `mount: true`; it creates no op or Undo step. A different drive is
refused and names the existing family axis. For a socket without a referencing axis,
create the axis in the family (rule part) or in the asset editor; an ExternalAxis is
not an override of placed content (node-identity 9/14).

Assign a rail with `web_execute(command="ik.robot.setExternalAxis", args={"robot":"Cell/Robot","drive":"Cell/Rail","mount":false})`.
`robot` must name a RobotIK node, `drive` a linear Drive; both accept a full node path or address.
`mount` defaults to `false`. The command adds (or updates) `ExternalAxis` on the drive with
`Role = RobotBase` and an addressed `Robot` reference. It ensures the `external-axis` feature
before editing. Success returns `{ok, drive, robot, mounted}` with the resolved paths.

The robot must already be a descendant of the drive. In the asset editor, on the document's
own unbaked content, `mount: true` moves the RobotIK node under the drive through the same
operation as `editor.reparent`, preserving its world pose. Mount and component assignment
are one undo step; undo/redo restore both. Baked or placed content cannot be mounted.
Plain `editor.reparent` never creates an ExternalAxis. Moving a linked robot away keeps the
component and reports `robot-not-carried` in Problems.

Clear the assignment with `web_execute(command="ik.robot.clearExternalAxis", args={"drive":"Cell/Rail"})`
or `args={"robot":"Cell/Rail/Robot"}`. Either argument suffices; when both are given they must
identify the same assignment. Removal is one undo step and leaves the hierarchy in place.
Both commands record resolved node addresses/paths (and an explicit mount boolean for set)
in macros. `web_query(command="ik.robot.state", args={"path":"Cell/Rail/Robot"})` includes
`externalAxis` with drive path, position in mm and role after assignment.

`ik.robot.chain` also reports the rail's `driveAddress`, `direction` in the robot chain
frame, `limitsMm` (`lowerMm`/`upperMm`, null without limits), and `unusable` (null when usable).
The robot's six joint axes remain in `axes`. `ik.path.check` reports each target's stored
`externalAxisMm`, `externalAxisMode` and `externalAxisWithinLimits` (inclusive bounds).
Auto targets are checked at their stored rail value.

`ik.robot.moveTcp` accepts optional `externalAxisMode` (`Fixed` or `Auto`) and
`externalAxisPos` (finite mm). The default is Fixed at the current rail position.
It solves joints and rail together and applies all seven drives; the result includes
`externalAxisMode` and `externalAxisMm`. Like every runtime jog it creates no undo step
and no macro line. Without an external axis, these arguments leave the six-axis move unchanged.

**Auto for cobots without a closed-form solution (development).** In the development stage
(release gate `ik.externalAxis.genericAuto`), cobots outside the UR geometry, such as FANUC CRX, solve
the rail and all six joints together. Auto returns the **nearest reachable rail
value, not the cheapest one**; set **Fixed** for a specific rail value. A chain
without OPW parameters and without a tool TCP is still refused as before.
Recorded `ik.target.add`, `ik.target.set` and `ik.target.solve` macros store the
solved joints and rail value for these generic Auto targets. PTP macro replay
checks limits and FK and reuses them without solving, including with the
development feature disabled. LIN playback still solves each step Fixed.
Generic Auto search uses a deterministic shared limit of 480 iterations;
exhausted searches return `SearchExhausted`.
Malformed frozen rail data is refused with `invalid-rail-frozen`; well-formed
frozen angles that fail the limits or FK check use `frozen-angles-mismatch`.
A missing or null `railFrozen` keeps the old-line behavior.

Refusal codes:

| Code | Meaning |
|---|---|
| `robot-not-found` | robot does not resolve to a RobotIK node |
| `drive-not-linear` | drive is missing, rotary or Virtual |
| `robot-not-carried` | Mount the robot under the drive (mount: true, asset editor only) or move it there in the hierarchy |
| `mount-not-allowed` | Mount requires owned, unbaked content in an asset editor document |
| `robot-already-has-external-axis` | Another drive already refers to this robot |
| `external-axis-target-required` | clear needs drive or robot |
| `external-axis-target-mismatch` | clear's drive and robot contradict each other |
| `external-axis-not-found` | clear cannot identify exactly one ExternalAxis |
| `external-axis-ambiguous` | set found multiple ExternalAxis components on the drive |
| `placed-content` | Add/remove the component in the document that owns the drive |
| `document-unavailable` / `document-locked` | Open an editable document or finish its active operation |
| `document-changed` / `external-axis-write-failed` | The document changed during the call or its op did not land |
| `robot-reference-unavailable` | The robot cannot be stored as an addressed reference |

Example (asset editor, robot initially beside the rail):

```text
web_execute(command="ik.robot.setExternalAxis", args={"robot":"Cell/Robot","drive":"Cell/Rail","mount":true})
web_query(command="ik.robot.state", args={"path":"Cell/Rail/Robot"})
web_execute(command="ik.robot.clearExternalAxis", args={"robot":"Cell/Rail/Robot"})
```

An `ExternalAxis` component on a linear rail Drive (with limits) assigns the rail to
the `RobotIK` it carries (`Robot` reference; the robot node hangs below the rail drive
node). Targets then carry `ExternalAxisMode` (`Fixed` | `Auto`) and `ExternalAxisPos` (mm)
beside the six `AxisPos` values; the rail value plays back without a solver. The solve
runs in the fixed frame F0 (the RobotIK node at rail value 0); `Auto` needs the
commercial solver, a spherical wrist or UR geometry and rail limits, and answers a named
status (`NoSolution`, `SearchExhausted`, `UnsupportedGeometry`) instead of a "closest" pose.
IKPath PTP moves joints and rail on one profile (same arrival); LIN keeps the tool tip on the
straight line in F0 while the rail travels. The program export and a DES snapshot during such
a segment are refused by name (`EXTERNAL_AXIS_PROGRAM_UNSUPPORTED`,
`EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED`). Robots without an `ExternalAxis` are unchanged.

In ST, a MotionGroup with a rail (`E1`, derived via `ExternalAxis`) uses seven values for MCS/ACS moves and
for `MC_GroupReadPosition` (`Position => ARRAY[0..6] OF LREAL`, E1 at index 6). Its PCS move
while `MC_TrackFrame` holds the frame takes six values and the constant
`ExternalAxisMode := MC_EXTERNAL_AXIS_MODE.Auto`; a six-value position in `Fixed`
returns `16#8004`. While `MC_TrackFrame` tracks, the rail is the 7th axis (projection, the standard
in every build); the `redundancy` strategy is a development switch only (gate `robot.frameRail`).
A single-axis move on E1 (`MC_MoveAbsolute`/`MC_MoveRelative` on its `AXIS_REF`) runs only while the
group stands, else `16#8021`. A group with an Axes list starts at its drives, so no start move is needed.

## Blending (LIN, PTP and mixed corners)

Set `IKTarget.EnableBlending = true` and `BlendRadius > 0` (mm) on each interior corner target.
Set its own and the next target's `InterpolationToTarget` to `Linear`, `PointToPoint` or `PointToPointUnsynced`; clear `WaitForSeconds` / `WaitForSignal` on the corner. Consecutive supported corners form a chain.
Use the optional Commercial/Private `path-blend` provider, activated with an `IKPath`, to build the chain.
In Community, expect a halt at every target, the IKTarget Inspector notice "Blending is not available in this build" and one info problem `ik-path-blend-unsupported`.

Expect tangent points at `d = R / tan(alpha/2)` on each leg (`alpha` = angle between legs at the corner; `R = BlendRadius`). If `d > 0.5 * shorter leg`, it is capped to `0.45 * shorter leg`.
The cap reports `ik-path-blend-radius-clamped` at that target. Kernel enqueue failures and
transition refusals report `ik-path-blend-rejected` for each affected corner, including
the target address, reason and ErrorID (0 means a transition refusal without a kernel fault).
Spherical robots use the same target-semantic FK convention as their Pieper IK throughout
the chain; their physical TCP node can have a different orientation convention.

For PTP-PTP and mixed corners, the requested trim uses the last TCP entry into the `BlendRadius` sphere, measured along the FK-sampled TCP arc, with the smaller travel requested on both legs. The kernel may reduce the effective trim to half a leg; inspect `ik-path-blend-ptp-limit-clamped` for the corner address. Both PTP modes use a synchronized jerk-limited joint profile in a blend chain, with independent speed, acceleration, deceleration and jerk percentages bounded by every moving drive; `SpeedToTarget > 1` is clamped and reported. Chain timing can differ from ordinary replay (`UseAcceleration` / `SmoothAcceleration` do not select the chain profile). A mixed corner stops when continuous LIN IK disagrees with the feasible developed PTP joints by more than 30 degrees (`ik-path-blend-config-mismatch`); there is no reorientation inside the zone. An FK sampling limit (`ik-path-blend-sampling-tolerance`) or planned curve outside the sphere by more than 0.5 mm (`ik-path-blend-curve-rejected`) also keeps the corner halt, with one addressed Problems entry per corner. Dynamic axes still stop at every corner; override changes still brake and resume unblended; path ends, loops and `StartNextPath` boundaries remain exact stops.
On PTP and mixed corners, the curve starts on the blend radius on the tighter side, and the other side's exit can lie inside the radius because the same corner distance is used on both sides.
Expect the path to leave the line at the tangent point and return on the next leg with continuous velocity and no jump; Unity's `IKPath.cs` jumps by `|R - d|` at the zone.
Expect target-reached events, `SetSignal` and grip on first TCP entry within `BlendRadius`. Swept detection prevents fast steps skipping the zone; targets reached while braking count once, in order.

On a returning PTP leg the terminal action zone is measured by the remaining sampled TCP arc length, so an early near pass does not fire the target action. After the predecessor hands over to a blend curve, swept TCP entry triggers the action as on a LIN curve.
If a command completes without zone entry, expect actions at completion and warning `ik-blend-action-zone-missed`; the pre-check refuses curves that would never enter the zone (`action-zone-not-entered`).

Inspect Problems for halt reasons (info unless marked warning):

| Code | Meaning |
|---|---|
| `ik-path-blend-collinear` / `ik-path-blend-reversal` | Corner angle 180 deg / 0 deg |
| `ik-path-blend-action-zone-not-entered` | The curve would never enter the action zone |
| `ik-path-blend-dynamic-axes` | Dynamic axes |
| `ik-path-blend-drive-live-or-forced` | A drive is live controlled or has a bound signal slot |
| `ik-path-blend-override` | Path speed override is not 1 at chain start (the global simulation speed never blocks blending) |
| `ik-path-blend-invalid-limits` | LIN speed/acceleration must be finite and positive |
| `ik-path-blend-unsupported` / `ik-path-blend-rejected` | Unsupported corner type/robot / kernel fused a corner to a halt (warning for `rejected`) |

After a path speed override change during a chain, expect kernel braking within limits without a jump, then motion to the current target from the stopped TCP position, unblended with the new override. Expect info `ik-blend-chain-halted-override` once per run; the rest of the run stays unblended even if the override returns to 1.
If a path drive goes live during a chain, expect an immediate abort, warning `ik-blend-chain-aborted-live` and the live value winning at once; the path then continues unblended. Distinguish this from the controlled override halt.
A robot on a rail blends too: the rail is one more channel of the chain and moves continuously through the zone. Corner geometry and action spheres are measured in F0 (the robot frame at rail value 0) from each target's AxisPos and ExternalAxisPos, in physical mm also on a scaled rail node. On a PTP corner the trim counts in the unit of the leading channel, the one with the longest move time: rail mm when the rail leads, degrees when a joint leads. Blending reads the rail drive's TargetSpeed, Acceleration and Jerk whatever UseAcceleration says (all three must be positive), and a rail without UseLimits counts as +-1e9 mm. A chain target whose ExternalAxisPos is outside the rail limits, or a rail drive that is live or has a bound slot, stops at the corner as for a joint drive. A LIN-LIN corner on a non-uniformly scaled rail node stops with info `ik-path-blend-curve-rejected` ("the rail frame is not uniformly scaled"); uniform scale blends. Changing a limit, speed, acceleration, jerk or direction of the rail or a joint, or a chain target's speed, rail value or BlendRadius, during the chain cancels the path with warning `ik-path-external-axis-config-changed`, as for a rail segment. DES snapshots refuse a running rail chain with the external-axis reason until rail snapshots exist.
Expect another planner's axis ownership pause to cancel the chain; the resumed leg restarts from the previous target (LOP #521) until fixed. Take DES snapshots without a running chain; running chains refuse with `ik-blend-chain-active`, otherwise snapshot behavior is unchanged.
Expect the provider's private headless kernel to execute the IKPath's own drives under the same robot lock/planner exemption as PLC motion; its signals never join the model bus.

## TCP and grips

Jog live without creating a waypoint:
`web_execute(command="ik.robot.moveTcp", args={"path":"Cell/FanucCRX-10iA-L","deltaJson":"{\"position\":[0,0,0.05]}","frame":"world"})`.
`frame:"tool"` uses TCP axes; delta rotation is in degrees. Absolute moves use
positionJson (metres) and rotationJson (degrees), both in world coordinates. Use one
form at a time. An active path must be stopped first. Unreachable moves leave axes alone.

Set a waypoint's Grip reference:
`web_execute(command="ik.target.setGrip", args={"targetPath":"Cell/Program1/Pick1","gripPath":"Cell/Tool/Grip"})`.
Use a Grip in the target's scope; a refusal lists candidates. `gripPath:null` clears it.
Enable the action with `web_execute(command="ik.target.set", args={"targetPath":"Cell/Program1/Pick1","fieldsJson":"{\"PickAndPlace\":true,\"Pick\":true}"})`.
`ik.target.setGrip` writes `gripTarget` and records both resolved addresses in a macro.
The edit is undoable. Run, stop and moveTcp are transient simulation actions.
A Grip picked by signal (or `PartToGrip`) also takes an MU of an instanced Source: the instance within `GripRange` is turned into a real node on the pick and held.
Remove uses either `{targetPath}` or `{pathPath,index}` (raw IKPath.Path index,
including unresolved references); never combine the forms.

### Gripping one load off a loaded pallet

Tag the loads you want to pick and leave the pallet untagged. Set a Sensor's
`LimitSensorToTag` to that tag, cover the loads with its volume and assign the
Sensor to the Grip's `PartToGrip`. With two matching loads, `MaxPickCount = 1`
picks the nearer one and `MaxPickCount = 2` picks both. Without a sensor, a
single pick takes the whole loaded pallet when its collider encloses the grip
point and the loads are farther away.

To confirm the pick, read `web_query("mu.list")`: a gripped load is listed
under the Grip node, the pallet keeps its pose and the other loads stay on it.

Known limit: `web_check_gap` cannot measure a gripped part today. It does not
resolve runtime MU paths from `mu.list` (`node-not-found`), and an MU's short
name resolves to its source template, not to the held part, so the `gapMm` it
returns is for the wrong node. Do not use it for a jaw check on a held part.

## Robot by PLC program (PLCopen motion)

A `PLCProgram` can drive a rigged robot with `MC_*` blocks instead of an `IKPath`. See `web_help("plc")`.

1. Add a `MotionGroup` with `Kind = Robot`, `Program`/`Variable` for the program's `AXES_GROUP_REF`
   and `Kinematics` = the `RobotIK` (component reference). Rotary axes only; a chain with a linear axis is refused.
2. Leave `Axes` empty and remove any `MotionAxis` children. An entry or child blocks deployment
   with `robot-legacy-form`. The group derives J1..Jn in `RobotIK.Axis` order and E1 from a linked
   `ExternalAxis`. Declare matching `AXIS_REF` handles (`j1`..`jn`, `e1`) only as needed.
   Set each drive's `StartPosition` to the intended starting position. A joint follower may stay
   wired. Other conflicting behaviours or physics ownership prevent deployment.
   Joint limits come from each robot drive: `TargetSpeed`, `Acceleration` and `Jerk`
   (deg/s, deg/s2, deg/s3) are its 100 % PTP values. Acceleration/Jerk always apply, even with `UseAcceleration` off.
   The slowest moving axis relative to its own limits sets synchronized PTP timing. Invalid joint limits refuse deploy and name the drive.
   Edits take effect on the next PLC deploy; active and buffered moves retain their limits. `AngularVelocity` limits tool rotation on LIN.
   `IgnoreJointDynamicsOnLin` (Robot-only, default `false`) makes plain LIN moves use only TCP limits and ignore joint dynamics when enabled; it takes effect on the next PLC deploy.
3. In ST: `MC_GroupEnable`, then `MC_MoveDirectAbsolute` (point to point) and `MC_MoveLinearAbsolute` (straight line,
   array form only). `MC_GroupHalt` brakes without a lock, `MC_GroupStop` locks until Execute falls.

**Pose contract** (`CoordSystem = MCS`, the default): `Position[0..2]` = local X, Y, Z in **mm**, `Position[3..5]` = local
Euler X, Y, Z in **degrees** (order XYZ) of a node directly below the `RobotIK` node that sits on the tool
point, exactly the numbers of the inspector (which shows metres, times 1000). The base of the robot may be
moved, turned or uniformly scaled without changing them. `CoordSystem = ACS` takes the joints J1..Jn in degrees.
`MC_MoveLinearAbsolute` with `ACS` converts the joint target by forward kinematics to a pose and moves on a
straight line. Read the current pose with `MC_GroupReadPosition` or the line "Pose in robot frame" at the `RobotIK`.

Auto selects the nearest valid joint solution. MotionTargets can specify an arm configuration.
Blending uses `TransitionVelocity` +
`TransitionMode = mcTMCornerDistance` + `TransitionParameter[0]` (d) on the successor with `mcBuffered` (see
`web_help("plc")`; LIN-LIN, PTP-PTP and mixed; near a singularity the joint jerk can be slightly above the
limit in the curve); `OrientationMode` only
`mcLinear` (0); a linear path is checked on activation (samples at most 10 mm / 2°, at most 2000) and a joint
jump of more than 30° per step stops the group. Errors: `16#800D` kinematics (solver or robot missing, no solver
budget), `16#800E` unreachable, `16#800F` path, `16#8010` coordinate system, `16#8005` an `IKPath` or other owner uses the
robot. Edits of the new group fields apply at the next PLC deploy. DES does not run MC blocks.

## Collision check

`motion.path.check` is a read-only `web_query` command for checking reachability, sampled collisions and estimated duration of deployed Robot MotionGroup PTP/LIN paths; see `doc-webviewer.md`, section `motion.path.check`.
Each move takes exactly one of `pose: [X,Y,Z,Rx,Ry,Rz]` (MCS mm/degrees) or `point: "P_Pick"` (declared `MotionTarget.Variable` in that group); point rows echo the resolved MCS `pose` and `pointFrame: "pcs-without-plc-transform"` because the running PLC coordinate transform is excluded.
It reports `moves[].minGapMovingMm` per move and `minGapMovingMm` as the minimum over all checked
samples of the moving robot and tool parts (fixed base excluded): null when unavailable, 0 on collision.
`minGapMovingKind` is the winning sample's `"box-lower-bound"` or `"triangle-box-lower-bound"`,
or `"no-obstacles"` for a null gap. `closest` identifies that sample with `basis: "moving"`,
`segment` (move index), `t`, `axes` and `nearest` from its `nearestMoving` pair; it is absent
for a null gap. `minGapMm` remains the all-parts box lower bound. The check stays sampled and approximate.

Prerequisite: the parts carry collision roles (`Robot`, `Tool`, `Environment`, `Machine`, ...), one role per
subtree; same roles never collide with each other. Set them for this session with `collision.watch`
(`assignmentsJson`, `[{"path":"<robot>","role":"Robot"}]`). A housing or enclosure that should not be checked
gets no role. Other robots in the scene are left out of both checks,
because their pose at that moment is unknown; the running simulation still reports robot against robot. Let the simulation tick once so the collision bodies exist.

- `web_query("collision.checkPose", {"axes":[...]})` or `{"targetPath":"Cell/Program1/Pick1"}` (exactly one of the two;
  `robotPath` is optional with one robot) asks: does the robot collide with anything that has a role in this
  pose? `axes` are the drive values in drive order (degrees, mm). It is read-only and moves nothing. The answer has
  `collided`, `pair` (both parts and roles of the first contact), `minGapMm` (smallest distance, a box lower
  bound: the real gap is at least this, over all robot parts including the fixed base; `minGapKind:"no-obstacles"` when nothing is there to hit), `nearest`,
  `minGapMovingMm` (the same lower bound over the moving robot and tool parts only; the fixed base does not count),
  `nearestMoving` (the pair behind it),
  `axes` and `ms` (about 5 ms median, under 25 ms at p95 on the reference cell). A refusal with
  `kind:"no-role"` means set roles first; `kind:"not-ready"` means start the simulation, let it run briefly and ask
  again. An unreachable `targetPath` is refused with the solver's reason.
- `ik.path.check` reports the path in `collision`: `checked` is `true`, `'partial'` (a segment has an unreachable
  end or pose, see its `reason`) or `false` (no roles or not ready; `reason`, `kind`). `hits` lists the first hit
  per segment with `segment`, `t` (0 to 1 along it), `axes` and `pair`; `samples`, `samplesCoarse`,
  `samplesRefined` and `segments[].samples` complete the counts. `segments[].minGapMovingMm` is the smallest
  moving-parts distance in each segment; `collision.minGapMovingMm` is the minimum over the checked segments
  (null when there is no obstacle). `closest.basis:"moving"` identifies the closest sample by the moving
  parts' distance, and its `nearest` is the body pair behind `minGapMovingMm`. It is **sampled and
  approximate** (`approximate:true`): PTP ramps and the LIN fallback are not reproduced, LIN refinement
  bounds use the solved coarse poses as an approximation, and a thin obstacle
  between two samples can be missed. A reported hit is a real collision because the narrowphase is exact.
  Between two coarse samples the check looks closer whenever a sample collides or the moving parts could
  reach an obstacle on the way: the sum of the distances at both ends is no greater than the bound on how
  far the moving parts can travel in between. Fine samples are not subdivided further.
  For segments with large axis travel near obstacles use a smaller
  `sampleDeg` / `sampleMm`.
  Tune with `sampleDeg` (default 2), `sampleMm` (default 10) and `maxSamples`
  per segment (default 200; a capped segment says `capped`). Cost: a pose inside a closed housing with a
  role still takes about 7 ms, but intermediate poses are only checked where the arm could reach something:
  about 1.0 to 1.2 s instead of 1.6 to 1.8 s for the six-target path on the reference cell. Coarser steps
  (`sampleDeg:5`, `sampleMm:25`) still help. In an open cell most samples are skipped and a path takes milliseconds.
- On a hit: move the target or add a via point away from the obstacle, run `collision.checkPose` with the new
  `targetPath`, then `ik.path.check` again. Repeat until `hits` is empty.

## Tier and limits

Every answer reports tier. Cobot live solving requires **pro**; stored-angle replay
works at every tier. Without a solver, authoring cannot invent angles. Read the refusal
and use the required tier rather than silently accepting an unreachable waypoint.

The collision part of the check is sampled (see "Collision check"). It cannot
certify a collision-free trajectory. Unity's `AxisCorrection` is ignored by realvirtual
(replay and program export alike); a non-zero value only produces a one-time console warning on export.

## Drive check (sizing) of a mechanism

A drive check judges whether the motors and gearboxes of a mechanism (delta, scissor, any
`KinematicMechanism` with force-reporting joints) are large enough for the motion that was
actually run. It is a commercial feature (`mechanism-live-forces`) and uses the live axis
forces, so the mechanism needs `LiveForces` on, a body with a usable mass on every link and
a `DriveTrain` component on each force-reporting joint.

1. Enter the datasheet values on each `DriveTrain` (`editor.setField`, schema:
   `web_component_schema("DriveTrain")`). Besides the existing `GearRatio`, `Efficiency`,
   inertias, `RatedTorque` and `PeakTorque` these fields hold the limits: `MaxMotorSpeed`
   (rpm), `RatedMotorSpeed` (rpm, reference only), `GearRatedTorque` and `GearPeakTorque`
   (N·m at the gearbox output), `GearMaxInputSpeed` (rpm) and `MaxInertiaRatio`
   (load to motor inertia, advisory). `0` = not specified, and that criterion stays `unknown`.
2. Say where the values come from: `DataSource` (file and page) and tick `Verified` only for
   values read from that source. Values you assume instead: leave `Verified` off and start
   `DataSource` with `Assumption:` plus the derivation.
3. Optionally add a `DriveSizing` component on the mechanism node: `SafetyFactor` (1 to 3,
   default 1.2, applied to torques only), `Window` (`Session` default or `LastCycle`; display
   only), `CycleSignal` (PLC output whose rising edge ends one machine cycle) and
   `MinValidSampleRatio` (0.5 to 1, default 0.99).
4. Run the machine for at least one complete cycle, then
   `web_query(command="mechanism.sizing", args={"mechanismPath":"<mechanism node path>"})`
   (read-only; `mechanismPath` may be omitted when exactly one mechanism has `LiveForces`).
   It answers with an error naming what is missing (`Set LiveForces on the mechanism`,
   `Add a Drive Train component to the force-reporting joints`) or `{ok:true, …}`.

Answer fields: `verdict` (`pass`, `fail`, `incomplete`, `none`), `incompleteReasons`,
`dataBasis` (`verified`, or `assumed` as soon as one drive train rests on assumed data),
`assumedDriveTrains` (`name`, `jointPath`, `dataSource`), `safetyFactor`, `validCycles`,
`worstAxis`, `worstMargin` (percent, negative = limit exceeded) and `channels`, one per
drive train: `dataBasis` (`verified`, `assumed`, `missing`), `validSamples`/`invalidSamples`,
`verdict` and `criteria[]` with `id` (`motorPeak`, `motorRms`, `motorSpeed`, `gearPeak`,
`gearRms`, `gearInputSpeed`, `inertiaRatio`), `required`, `rated`, `margin` and a criterion
verdict (`pass` from 10 % margin, `warn` from 0 to 10 %, `fail` below 0, `unknown` without data).

- The verdict is always the worst case of the whole session. `pass` needs every criterion
  known and within limits, at least one complete valid cycle and enough valid samples.
- `dataBasis` `missing` (no `DataSource`, or an invalid value) makes the verdict
  `incomplete`; `verified` and `assumed` are judged normally. An assumed basis is shown as
  "based on assumed data": the Axis forces panel's Overall line reads
  `PASS — based on assumed data` and the drive's row says `(assumed)`. Report that qualifier
  with every result; it is not a verified pass.
- The inertia ratio is `unknown (not computed)` and never changes the verdict.
- Speed limits are hard limits; only torques get the safety factor.
- The check reports what was run. A passing cycle does not prove a faster one passes: repeat
  the check at the speed you intend to use.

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

## Runtime motion targets

Use `web_query("motion.group.targets", {})` (no arguments) to inspect collected
targets of robot MotionGroups and of Cartesian MotionGroups that have a `Frame`
(single-axis Cartesian groups included; a missing coordinate counts as 0). A Cartesian
group without `Frame` is not listed; the Problems panel shows an info entry
(`motion-target-frame-missing`) while the overlay is on, for groups with at least two axes.
Without a declared PLC feature the command returns `unavailable`; otherwise it
ensures the feature is loaded.

Set `Frame` on the Cartesian `MotionGroup` with the inspector node picker; it takes effect at
once, no redeploy. The group's X, Y and Z are the frame node's own axes: right-handed, in mm,
no mirroring, the node's scale ignored. This is explicitly NOT the `PackPattern.Reference`
convention (which mirrors X). Known limit: the frame must not live in a placement that can be
switched on and off; such a switch is refused. For a Cartesian group `pose` is `[x, y, z, 0, 0, 0]`
in the frame.

The response is `{ enabled: true, groups: [{ name, poses: [...] }] }`.
Each pose contains `id`, `pose` (MCS `[X,Y,Z,Rx,Ry,Rz]`, mm and XYZ degrees),
`worldPosition` (glTF world `[x,y,z]`, metres), `commands` (`commandId`, `label`,
`motion` as `ptp|lin`, `acs`, `status`), aggregate `status`, `rank`, `hits` and
`lastSimTime`. Status is `active`, `pending`, `done`, `aborted` or `error`;
rank is 4 for active, 3 for pending, 2 for error/aborted and 1 for done.

Without collection the response is
`{ enabled: false, hint: 'Switch on the "Motion targets" overlay category first.' }`.
The command never switches on the category itself.

Rail macro replay: `ik.target.add`, `ik.target.set` and `ik.target.solve` resolve a `railFrozen` command argument for robots with an external axis. It contains the chosen rail position in mm (`mm`), the joint reference (`reference`), the starting rail value (`startMm`) and the authoring `mode`. Replay solves at the chosen value using that reference, including angle normalization; stored `Auto` remains `Auto`. This is a resolved macro argument, not an MCP wire parameter. Robots without a rail keep their existing command lines.

## Robot authoring in the asset editor

Outside a test run, `ik.robot.teach`, `ik.path.create`, `ik.target.add` and
`ik.target.remove` write to the active asset document. Teach captures the current
preview TCP pose and joint angles as a target; it does not change saved home
joint values. Each command is one undo step in that document and one macro line
while recording. `IKPath.Path` and robot bindings store addresses.

Point dragging, numeric pose edits, configuration changes and popover fields
also write to the asset document. Insert/delete in the popover dispatch
`ik.target.insert` / `ik.target.remove`, with one undo step and macro line each.
`ik.target.insert` takes `pathPath`, `targetPath` and `where:"before"|"after"`;
its resolved macro arguments freeze the inserted node spec and raw membership index.
Undo/redo uses the asset history; save/reload retains the authored targets.

During an editor test run, all these writes refuse with
`Stop the test run to teach`, before changing the point. Stopping the test run
allows editing again. Jog/Home/GoTo use the preview outside the test run;
moveTcp (`Start the test run to move the robot`) and path run
(`Start the test run to run the path`) require the test run. In the test run
Run, Jog, Home, goTo, moveTcp and path run are allowed; they act on the
disposable runtime copy, and stopping the test run restores the asset.
The saved asset always holds the robot in its home pose.

Rigging in the editor: `RobotIK`, `IKPath` and `IKTarget` are created by commands,
not by adding the bare component. **Add Component** offers them as *Rig robot*
(`ik.robot.rig`), *Create IK path* (`ik.path.create`) and *Add IK waypoint*
(`ik.target.add`). `editor.addComponent {type:"MU"}` makes a CAD part an MU in one
undo step; it is refused for a node under a Source template and for a node below a
non-uniformly scaled parent, with the same text in the panel, the inspector and MCP.

In the planner these writes use the project scene history. If a placed robot's
active program belongs to its asset, Teach creates and activates a new project
program beside the outermost reference. It never adds nodes inside placed
content. Explicit `ik.target.add` into a placed program remains refused.

## Coordinated motion: a path in a moving WorkObject

Bind all seven `IKPath.WorkObjectX/Y/Z/A/B/C/Valid` control slots to PLC outputs.
The pose is World mm and XYZ Euler degrees, using the same convention as
`PoseSignals`. Local pose sources publish PLC inputs; the cell PLC copies them
to the follower's PLC outputs. Externally supplied poses work without a local
PoseSignals component. No bound WorkObject slots preserves ordinary path replay;
partial or unresolved bindings refuse a coupled start.

Teach targets with the source at home. `WorkObjectHomePos/Rot` stores that home
relative to the IKPath node, through the shared Unity field conversion. A moving
Drive/Kinematic parent refuses the run. Home edits on placed content are refused
until the override command is available; edit the owning IKPath document.

The home number fields edit the stored values through the normal field command.
**Use current pose** beside them samples the seven current inputs, computes
`H = F^-1 * W(t)` with the runtime's pose conversion, and dispatches
`ikPath.setWorkObjectHome` with explicit values. All seven inputs must be bound,
`WorkObjectValid` must be TRUE, and the Inspector and document must allow edits;
otherwise the button is disabled with an English explanation.

Use the write door for an explicit home:

```text
web_execute("ikPath.setWorkObjectHome", {"path":"#path-id","pos":[100,0,200],"rot":[0,30,0]})
```

`path` is the IKPath address (including its occurrence chain where applicable).
`pos` is Unity component-field mm and `rot` is Unity component-field Euler degrees,
both relative to the IKPath frame F, exactly like WorkObjectHomePos/Rot. Both arrays
must contain exactly three finite numbers; rotation is within -360..360 degrees.
This is one history transaction for both fields, with one-step undo/redo. Macros
record exactly these explicit values; replay never re-samples a changed source.
`web_query` refuses this edit. UI and MCP share validation and write locks, including
`ikpath-workobject-home-placed-unsupported` for placed content.

At start, static provenance analysis traces PoseSignals sources and their output
signals through direct assignments `Out := In` in the successfully deployed ST
program into WorkObject slots. It includes signal-table bindings and source
ancestors. A source moved by a coupled IKPath, a chain A -> B -> C, or a cycle
A <-> B refuses the start with `ikpath-workobject-chain-unsupported`; A -> B is
allowed when A is uncoupled. This check uses the public PLC control surface and
deployed external-variable aliases; it never imports the Private ST runner.
There is no runtime watchdog. **RR1:** computed ST expressions, untraceable
intermediate logic and real PLC programs cannot be proven safe by this analysis.
Keep those signal paths free of coupled chains and cycles, and start again after
changing the deployed wiring so it is checked again.

Coupled paths enter with LIN, run LIN segments, follow the frame during waits,
and hold the last relative point at the end. LoopPath returns with LIN. PTP,
blending, tool changes, path chaining and pure orientation segments are refused
with named problems. CarriageFollowMode overrides target ExternalAxisMode:
Off interpolates authored rail positions; Ratio projects frame displacement on
the rail, with the rail drive's stroke, speed and acceleration limits. There is
one solve per motion tick and no fallback to authored joint angles.

`TrackFault` and `InSync` are PLC inputs. A fault holds phase and latches until
its cause is gone and SignalHold falls, or simulation reset. SignalHold pauses
the follower; release performs a bounded LIN re-entry before phase advances.
A direct start under Hold creates a held run. A SignalStart edge under Hold is
consumed. The cell PLC can hold the leader with
`Leader.SignalHold := Follower.TrackFault OR NOT Follower.InSync` while following.

The follower runs once in POST 810, after pose publication. One-tick pose
prediction removes constant-velocity PLC scan lag; the first sample after a gap
has no extrapolation. Axis diagnostics deliberately observe the preceding POST
commit, once per tick. Coupled state is continuous-only; DES snapshots refuse it
with `IKPATH_WORKOBJECT_SNAPSHOT_UNSUPPORTED`.


A MotionTarget needs no IKTarget or IKPath. Set Configuration (Auto plus eight arm combinations) and optional Rail
(mm; null = Automatic). Automatic solves each grid point at publication, caches each revision
and refuses the complete table if any point fails; the array still has 6/7 values per point. Configuration is carried
by Position provenance through array/grid copies. All sources must agree (16#8025 on conflict/uncertainty).
LIN retains its start configuration (16#8026 on a change); active-frame PTP does too (16#8027). Unsupported geometry,
singularity and no solution have distinct IDs 16#8022/8023/8024. Select through hierarchy/Inspector and move with the
normal node gizmo. Use separate nodes for IKTargets and MotionTargets.

## MotionTarget pose editor

In commercial builds, select a MotionTarget whose Group resolves to a Robot
MotionGroup. It can live outside the robot hierarchy. Its point gizmo and pose popover edit world position (mm)
and rotation (degrees), with one undo step per gesture. Configuration stays Auto until explicitly changed; the
stepper selects one of the eight canonical arm configurations. The optional point toolbar uses the same stepper.
Rail supports Automatic or a fixed value inside the drive limits. While the group owns the robot, edits preview
on a ghost and leave the real joints and rail unchanged. Path insertion, interpolation and replay fields do not apply.

Use `web_commands(query="motion.target.set")` and
`web_execute(command="motion.target.set", args={"target":"<full NodeId address>","configuration":"Auto"})`.
The command also accepts `positionJson` and `rotationJson` (JSON triples), `rail` (mm), and `automaticRail`.
Arguments use the full occurrence address, never a display path. UI, MCP and macros share validation and undo.
Without the commercial feature, the command stays discoverable and execution returns unavailable.

“PLC sees” reads the actual published GVL pose, including deployed frames and convention; pending edits require
redeployment where indicated. Background grid checks cover up to 64 points; an unreachable cross and gizmo turn red.
A timed-out or unavailable background solve stays unknown. Releasing the gizmo does not wait for the grid solver.
Labels show the PLC Variable, falling back to the node name, without path ordinals.
