# PLC Programming (Virtual PLC)

## Node pose feedback (development)

`PoseSignals` is a public, web-only signal source for continuous simulation.
Attach it to an owned node, select a Source by node address (empty means the
owning node), then bind X/Y/Z to PLCInputFloat signals in mm, A/B/C to
PLCInputFloat signals in Euler XYZ degrees and Valid to a PLCInputBool. The
orientation convention is identical to `MC_GroupReadPosition`; no axis mirroring
is applied. Frame is World, the source's Parent, or a distinct Reference node.
The inspector groups these slots as Position, Orientation and Status.

Read these signals through `VAR_EXTERNAL` and require Valid before consuming a
pose. Inactive, pending, disabled, missing, ambiguous, non-finite or non-rigid
sources invalidate it; no pose values are written while invalid. Every local
scale in both source and frame chains must be uniform and positive. Physical
position includes uniform ancestor scaling; orientation ignores it.

The component publishes in POST after motion (order 800). Later POST consumers
see the current pose; the PRE PLC scan sees the previous tick. Values are batched
and change only by at least 0.001 mm / 0.001 degree from the last published value.
Live/forced slots are skipped individually and republished after release. Edits,
undo/redo and completed resets republish immediately. DES/FastForward publishes
Valid=false, leaves pose signals unchanged and reports pose-signals-des-unsupported.

## Named robot points in a GVL

Supply each node argument of an `ik.*` command as an exact full path (such as
`Cell/Program1/Pick`) or an address (`#point-id` or `placement-id#point-id`).
Short names and suffixes fail even with a single match. On `target-not-found`
or `target-ambiguous`, retry with a candidate's full path or address from the
error. Macros record resolved addresses.

In Commercial builds, `ik.path.generateSt {path, name?}` converts an owned IKPath
in one undo step. It replaces each IKTarget on its node with a MotionTarget, carries
the taught rail position into `Rail`, clears the path list and creates an inactive
PLCProgram and active GVLs with pose values. Undo restores the original path and
points. Use one matching Robot MotionGroup. Shared or placed targets are refused
before writing. Open the asset editor for targets inherited from the base GLB.
The result includes the program address and `requiresOwnership`. Assign the
group's Program and activate the generated program explicitly.

Each path visit gets its own move instance and Done latch. With `S=0`, every move is called once with Execute FALSE.
Only after these calls is `S := 10` set for the following scan. Keep this init scan
when editing the scaffold: it also arms moves after protected redeploy/reset. The
terminal step holds without restarting.

`plc.program.export {programPath}` can export this scaffold immediately, without
deployment, activation or group ownership. Without a published point value it
reads the unique active document GVL, verifies its LREAL array type, axis count
and complete stored initializer, and includes the GVL with source `path:line`
provenance. Valid session publications take precedence. Missing, ambiguous or
incomplete declarations produce a visible reason; no zero replacement is made.
Export reads the document without publishing values or changing it.

The inspector shows one **Robot point** card. Its Commercial **PLC name** facet
keeps Group, Frame, Variable, coordinate system, counts, pitch and **Copy ST declaration**.
With the point toolbar enabled, **Name for PLC…** opens a local draft, suggesting
`P_<point name>`. **Apply** dispatches the owner once; **Cancel** or Escape writes
nothing. A separate name label sits beside the point number and follows edits,
undo and redo. **Used in** lists the published analysis hits; each source/line
button opens that program or library at its actual line. Unverified analysis stays
visible beside any known hits. Copy and field reveal remain available read-only.
Community has no PLC facet or naming action.

Use a plain node pose for a MotionTarget. A node with both IKTarget and MotionTarget
loses its publication and blocks deployment. Configuration (Auto plus eight shoulder,
elbow and wrist combinations) travels beside the Position array through compiler provenance, array/grid copies,
runtime admission and DES snapshots. All possible sources must agree; conflicting choices or an unknown source
alongside a non-Auto requirement give 16#8025. Unknown sources with Auto points retain legacy behavior (D24).
PTP selects the requested branch, Auto the closest solution. LIN retains its start branch (16#8026 for a
change); PTP in an active MotionFrame does too (16#8027). Unsupported geometry, singularity and no solution return
16#8022/8023/8024. The schema enum always shows all choices and retains stored values.

Rail is optional mm: null is Automatic, solved per grid point at publication, cached per revision (at most 64 points).
Configured rail search filters candidates at every sample before choosing the rail position (cold TS fallback,
at most 32 samples). Failure produces Problems at the point and publishes no table. Arrays remain 6/7 values.
Point-0 triads and grid markers are synthetic, non-pickable overlays for the selected point/group and are never exported.
Reach checks and coordinate systems are stable (plan-2711 D16).

`ik.target.setPlcName` owns `MotionTarget.Variable`. Pass the point as `target`
and the ST name as `variable`. The command trims input, adds a binding on a
plain node or renames an existing binding. An empty name removes the entire
MotionTarget. Each change takes one undo step. An unchanged name or clearing
an absent binding adds no history. Renaming leaves ST source unchanged.
The Commercial Variable editor and field reset use the same command.

Use a simple IEC identifier or `GVL.Name`. Keywords and elementary types,
underscore-only names, doubled underscores and index syntax are refused.
Names are unique across MotionTargets, ignoring case and GVL qualification.
Omitting `group` preserves an existing reference, even if unresolved; creation
derives only a unique matching Robot MotionGroup. An explicit `group` must be a
full MotionGroup path, address or `""` to clear it. Writes require an editable, saveable
owned document node; placed content and an active run lease refuse edits.

Generic `component.setFields` refuses every patch containing `Variable` before
changing any field. Reset the Variable row through its owner to restore the
inherited name; an inherited empty name removes MotionTarget with all fields
retained for undo. A component reset touching Variable refuses atomically and
points to the field reset.
Removal also obeys document provenance: a component already in a scene's base
GLB must be removed in the asset editor; the scene guard refuses that removal.

The read-only `ik.target.stUsages` query supplies the data for **used in**:
source kind (program or library), authored source name and path, POU, line,
column and read/write/readwrite access. It analyzes stored code from every
program, including inactive programs, against the active ordered library
closure. Qualified aliases resolve to the same global symbol; local variables,
comments, strings and declarations alone do not count as point usages. Library
locations retain their own source path for the existing PLC editor navigation.
Shared library locations appear once across programs. The UI reads the last
published snapshot; rendering never compiles or re-reads the library closure.

Results include `status: verified | unverified` and diagnostics. Syntax or
semantic errors, unsaved program or active-library drafts, missing source
mapping and analysis failures make the result unverified. Valid programs can
still contribute positive hits; an incomplete analysis never proves a point
unused. Compiler warnings alone do not block verification. Indexed FB output
targets remain a compiler error; supported scalar output targets count as writes.

Problems reports `unknown-name` warnings for resolved global Position arrays
used by `MC_MoveDirectAbsolute` or `MC_MoveLinearAbsolute` without a matching
point, including the global source of a recognized complete GridCopy loop.
Local Position arrays and unrelated arrays or scalars do not warn. `unused`
is a quiet info entry (`quiet: true`) only while all stored sources are verified.
Editing a point or source, library changes and undo/redo refresh the cached
results; model clear and PLC deactivation/dispose remove their Problems entries.
Analysis runs on source changes, with no compilation per render or PLC scan.

**Copy ST declaration** copies:

```iecst
VAR_GLOBAL
  P_Pick : ARRAY[0..5] OF LREAL;
END_VAR
```

Create this declaration in a PLCLibrary GVL. With a rail use `[0..6]`; element 6 is
the point's fixed or automatically calculated `Rail` position in mm. The first six values are mm and Euler XYZ
degrees relative to the group's WorkObject. Without WorkObject they use MCS
(fixed rail frame F0). Use `MC_MoveLinearAbsolute(Position := P_Pick, CoordSystem := 3)`
with WorkObject, or MCS without one. `MC_SetCoordinateTransform` adds its offset
to the command. A point at X=100 with a translation of X=50 commands X=150.
The authored point stays at X=100.

Point edits, undo/redo and binding edits publish immediately for the next scan;
reset/deploy replays the point before the first scan. Point elements appear as
`P_Pick[0]` etc. under `PLC/GVL/` and are ordinary signals. There is **no exclusivity**:
the program or another identified writer may write them; the last writer wins,
and the next point change publishes again. Cartesian MotionTargets require a MotionFrame.
Problems reports invalid or duplicate bindings with the relevant names.

Development gate `plc.motion.coordSystems` (plan-2459 Phase 4b; stable promotion per plan-2711 D16 follows separately): `MotionTarget.CoordSystem`
(`MCS` | `WCS` | `PCS`, default `PCS`) selects the system the point is published in: MCS (robot
base, rail F0), WCS (`MotionGroup.WorldFrame`, empty = MCS) or PCS (WorkObject as above). The
numbers follow the group's `PoseConvention` (see *Coordinate systems WCS and pose convention*).
Without the gate, and for files without the field, the point publishes in PCS and `YUpEulerXYZ`
exactly as described above.

Points publish against the frames of the running deployment, the ones the motion uses: the
deployed WorkObject node (its live transform) and, with the gate, the deployed `PoseConvention` and
`WorldFrame`. Reassigning them takes effect with the next deploy, for points and motion together;
the deploy commit republishes after the new configuration is accepted. With the gate, a point
waits for the committed configuration (first deploy, robot swap) and is then written once.

> **Applies to:** Commercial virtual PLC feature; unavailable in Community.
> **Implementation reviewed:** 2026-11-09, including integer widths, enums, global signals and name-bound AT declarations.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

realvirtual WEB includes a **virtual PLC**: write IEC 61131-3 Structured Text (ST) in a
VS-Code-style editor (Monaco) directly in the browser, deploy it, and run it as a cyclic
scan program against the live scene. PLC inputs and outputs map straight onto the
SignalStore — sensors are read, drives and actuators are written — so complete plant
logic can be programmed and tested without Unity and without PLC hardware.

The ST source is compiled to JavaScript in the browser and executed inside a
QuickJS-WASM sandbox: cyclic scans in continuous simulation, event-driven scans in DES.

> **Availability:** the editor, compiler, runtime, libraries and motion task belong to
> the commercial PLC feature. It loads on demand for `PLCProgram`, `PLCLibrary`,
> `MotionGroup`, `MotionAxis` or editor mode. The public PLC control API alone does not
> provide a runtime. See the [edition comparison](README.md#community-edition-vs-commercial).

The following steps require a build with the virtual PLC feature enabled.

## Getting Started

1. Switch to **Planner** mode and click the **PLC** toolbar button (or use the
   *Edit PLC Program* action on a node that carries a `PLCProgram` component).
2. On first open of a scene without a program, a `PLC` node with a `PLCProgram` component is created in the
   scene, pre-filled with a template program:

```iecst
PROGRAM Main
VAR_EXTERNAL
  SensorInFeed : BOOL;  (* signal name = VAR_EXTERNAL name *)
  ConveyorStart : BOOL;
END_VAR
VAR
  tDelay : TON;
END_VAR
  tDelay(IN := SensorInFeed, PT := T#2s);
  ConveyorStart := tDelay.Q;
END_PROGRAM
```

3. Edit the program — syntax errors appear as live markers (debounced 300 ms).
   Signal-name autocomplete is fed from the SignalStore.
4. **Deploy** compiles and loads the program (COLD: fresh function-block states and
   memory). Compile errors and signal-binding warnings appear as editor markers.
5. **Run** starts cyclic scanning; **Stop** halts it (WARM — states are kept);
   **Step** executes exactly one scan (useful while the simulation is paused);
   **Reset** performs a COLD reset.
6. The **Watch** panel below the editor shows live values of scalar `VAR_EXTERNAL` and `VAR`
   variables and function-block outputs (e.g. `tDelay.Q`, `tDelay.ET`), refreshed at 5 Hz.

### Online view in the code

While the PLC runs, the editor shows the program state directly in the code:

- **Values** — each declaration line ends with its current value (`Step : INT;  ⟵ 30`,
  `tMeasure : TON;  ⟵ Q=FALSE ET=0.4s`). Hovering a variable anywhere in the code shows
  its type and value.
- **Active branches** — the IF / ELSIF / ELSE branches and CASE arms that ran in the last
  scan get a blue bar in the gutter; the innermost one is tinted. Branches that did not run
  are dimmed.

The branch view needs the editor text to be the deployed program: as soon as you edit, it
disappears, and it returns after the next **Deploy** (or when you undo back to the deployed
text).

The editor panel is a floating window that survives workspace-mode switches: like a real
controller, the PLC keeps running while you watch the plant in 3D or HMI mode.

## ST Language Scope

The compiler implements a deliberate subset of IEC 61131-3 ST, extended with functions,
user function blocks and opaque motion handles.
Keywords are case-insensitive; comments are `(* ... *)` (not nestable) and `// ...`.
Unsupported constructs produce diagnostics with line and column. Sources with several
PROGRAM declarations produce a warning and no runnable program; they never run as one program.

### Supported

| Area | Supported | Example |
|------|-----------|---------|
| Program structure | One runnable `PROGRAM ... END_PROGRAM` per `PLCProgram`; the source may also declare `FUNCTION` and `FUNCTION_BLOCK` POUs | `PROGRAM Main VAR n : INT; END_VAR n := n + 1; END_PROGRAM` |
| Declarations | One or several names per declaration; `BOOL`, `SINT`, `USINT`, `INT`, `UINT`, `DINT`, `UDINT`, `LINT`, `ULINT`, `BYTE`, `WORD`, `DWORD`, `LWORD`, `REAL`, `LREAL`, `TIME`, `STRING[(n)]` / `WSTRING[(n)]` (default length 80, 1..65535), standard/user FBs; `AXIS_REF` / `AXES_GROUP_REF` only in PROGRAM VAR. Leading `_` allowed; `__` and names made only of `_` are rejected | `a, b : INT := 3;` |
| Temporary variables | Elementary `VAR_TEMP`, reinitialized on every scan/POU call; excluded from persistent memory, snapshots and DES journal; cannot bind signals | `VAR_TEMP scratch : INT := 1; END_VAR` |
| Retention qualifiers | `VAR RETAIN` / `VAR PERSISTENT` accepted with an info diagnostic; ordinary VAR lifetime, no remanence simulation | `VAR RETAIN count : INT; END_VAR` |
| Pragmas | Enum attributes `qualified_only` and `strict`, and GVL `qualified_only`, are evaluated; other attributes, regions and unknown pragmas are ignored. `{error '...'}` is a compile error; conditional compilation pragmas are rejected | `{attribute 'qualified_only'}` |
| Enumerations | TYPE blocks before PROGRAM or in PLCLibrary; optional integer/bit-string base and default, qualified members and optional bare names | `TYPE E_State : (Idle := 0, Run, Fault := 10) UINT; END_TYPE` |
| Global variables | `VAR_GLOBAL [CONSTANT\|RETAIN\|PERSISTENT]` in a PLCLibrary or before PROGRAM; shared variables use internal signals | `GVL_Cell.count := 7;` |
| AT declarations | `%I` read-only input, `%Q` output, `%M` internal signal; addresses are syntax and direction only, binding uses the name or `@signal` | `sensor AT %IX0.0 : BOOL;` |
| Start values | Constant expressions: literals, earlier constants, unary minus, `+ - * / MOD **`, pure built-in function calls. Applied on every COLD start; non-finite results rejected | `x : INT := REAL_TO_INT(SQRT(25));` |
| Constants | `VAR CONSTANT` with a mandatory start value, elementary types. Folded at compile time: usable in expressions, initializers, `CASE` labels and `FOR` bounds; not writable | `VAR CONSTANT MAXP : INT := 10; END_VAR` |
| FB start inputs | Start values for FB inputs (formal, inputs only, type-checked) | `tDelay : TON := (PT := T#2s);` `cnt : CTU := (PV := 10);` |
| Literals | Integer, real (`1.5`, `1.5E2`), binary/octal/hex with `_` separators; typed literals for every elementary type; `TRUE` / `FALSE`; time `T#2s` / `TIME#2s` (milliseconds) | `2#1010_0101`, `8#17`, `16#CA_FE`, `INT#5`, `LREAL#1.5` |
| Assignment | `:=` with implicit integer widening by width/signedness and widening to REAL/LREAL; REAL and LREAL are mutually assignable | `d := i;` |
| Branches | `IF / ELSIF / ELSE`; `CASE` over integer/bit-string types with labels, comma lists, named integer constants, inclusive ranges and `ELSE`. Overlapping/reversed ranges are errors | `CASE s OF 1..5, 10: x := 1; ELSE x := 0; END_CASE` |
| Loops | `FOR ... TO ... BY ... DO`, `WHILE`, `REPEAT ... UNTIL` | `FOR i := 1 TO 10 BY 2 DO ... END_FOR` |
| Loop / program exit | `EXIT` leaves the innermost loop (also from inside an `IF` / `CASE` in it); `RETURN` ends the scan, outputs are still written | `IF x > 5 THEN EXIT; END_IF;` `RETURN;` |
| Continue | `CONTINUE` advances the innermost FOR/WHILE/REPEAT loop to its next iteration; invalid outside a loop | `IF i = 3 THEN CONTINUE; END_IF;` |
| FB calls | Formal parameters only: inputs with `:=`, outputs with `=>` into a variable or `VAR_EXTERNAL` (assigned after the call, in source order) | `tDelay(IN := a, PT := T#1s, Q => done, ET => el);` |
| Member reads | Inputs and outputs of an FB instance | `tDelay.Q`, `cnt.CV` |
| Member input writes | Assign an input without evaluating the host/user FB; the next call uses retained inputs. Output member writes are rejected | `tDelay.IN := enabled; tDelay.PT := T#1s; tDelay();` |
| Arithmetic | `+ - * /`, `MOD`, unary `-`; right-associative `**` (REAL/LREAL result, above multiplication); `TIME +/- TIME`, TIME × number in either order and TIME / number (whole ms, truncated); TIME / TIME rejected | `r := 2.0 ** 3;` `t := T#1s / 4;` |
| Comparisons | `= <> < <= > >=` on numbers; `= <>` also on `BOOL` / `TIME`; `< <= > >=` also on `TIME` | `IF t.ET >= T#1s THEN` |
| Logic and bits | `AND OR XOR NOT`: logical on `BOOL`, bitwise on all integer/bit-string types (never mixed with BOOL) | `m := flags AND 16#00FF;` |
| Bit access | Zero-based literal/constant bit index on integer/bit-string variables; reads BOOL, writes one bit | `ready := w.3; w.0 := TRUE;` |
| Shifts / rotations | Built-in `SHL`, `SHR`, `ROL`, `ROR` — positional or formal (`IN`, `N`); result has the type of `IN` | `x := SHL(1, 3);` `y := ROR(IN := d, N := 2);` |
| Functions and function blocks | Built-in functions, user FUNCTIONs, user FBs, 10 standard FBs and 21 MC FBs (reference below) | `r := SQRT(9);` `cell : CellControl;` |
| Pure helper functions | `TO_<T>` infers the source conversion, `MOVE` returns its input unchanged, `MUL_TIME` / `DIV_TIME` scale durations | `n := TO_INT(2.5);` `t := MUL_TIME(T#1s, 2);` |
| System variables | `RV_SimulationMode`, `RV_FirstScan` via `VAR_EXTERNAL`, read-only | `IF RV_FirstScan THEN ... END_IF;` |
| Signal names | `(* @signal: <store name> *)` on a `VAR_EXTERNAL` line binds a short identifier to any signal name | `Probe : BOOL; (* @signal: FG04_Y_AxisZ_WorkPos *)` |

### Not supported

| Not supported | What the compiler does | Instead |
|---------------|------------------------|---------|
| Arrays of `STRING` / `WSTRING` | Compile error: array element must be a non-text elementary type or enum | Separate `STRING` variables |
| Structs and non-enum `TYPE` declarations | Compile diagnostic | Separate variables |
| Other types: `DATE`, `TOD`, `LTIME` ... | Error: unknown type; `LT#` rejected | `TIME` for durations |
| `ACTION`, `METHOD`, classes, interfaces, POINTER/REF | Compile diagnostic | FUNCTION / FUNCTION_BLOCK and scalar parameters |
| Several runnable `PROGRAM` blocks in one source | Front end types them, but emits no runnable program and reports a warning | One `PLCProgram` node each |
| Conditional compilation pragmas (`{IF ...}`, `{define ...}`) | Error: conditional compilation pragmas are not supported | Select source before compiling |
| Positional FB arguments (`t(TRUE, T#1s)`) | Error: expected `)` | Formal: `t(IN := TRUE, PT := T#1s)` |
| Writing an FB output member (`t.Q := ...`) | Compile diagnostic | Let the FB compute its outputs; read them or copy with `=>` |
| FB instance as `VAR_EXTERNAL`, FBs inside FUNCTION, MC FBs inside user FBs | Compile diagnostic | Declare FBs in VAR; MC instances at PROGRAM level |
| Initial value that is not constant (`b : INT := a;`, `NOT`, comparisons, `AND` / `OR`), or on `VAR_EXTERNAL` | Error: initializer must be a constant expression | Assign under `IF RV_FirstScan THEN` |
| `MOD` on `REAL` / `LREAL`, `GOTO` / `JMP`, nested comments | Error | Rewrite with arithmetic and structured control flow |
| Mixed `BOOL` / `INT` in `AND OR XOR NOT`, bit operations on `REAL` / `TIME` | Error: operands must both be BOOL or integer/bit-string types | Compare first: `(n <> 0) AND b` |
| Narrowing assignment (`DINT -> INT`, `REAL -> INT`, `BOOL -> INT`) | Error: type mismatch | Explicit conversion, e.g. `REAL_TO_INT(x)` |

Warning, not error: a `VAR_EXTERNAL` that the program never uses.
Info, not warning/error: RETAIN/PERSISTENT is accepted but not simulated; variables behave like VAR.
Use one name per `@signal` declaration; a shared declaration with a signal pragma is rejected.
`LREAL` uses the same JavaScript double representation as `REAL`, with a distinct type name.

### Arrays

Declare a one-dimensional array of elementary values or enums and index it with an integer:

```iecst
PROGRAM Samples
VAR
  values : ARRAY[1..4] OF INT;
  i : INT;
  last : INT;
END_VAR
FOR i := 1 TO 4 DO
  values[i] := i * 10;
END_FOR;
last := values[4];
END_PROGRAM
```

Bounds are integer literals (also negative) or named constants, with upper bound at
least the lower bound and at most 1024 elements. Index accesses are checked; a constant
out-of-range index is a compile error and a runtime violation reports the POU, line,
index and bounds. PROGRAM/FB arrays retain values; FUNCTION and VAR_TEMP arrays start
fresh on each invocation. User-FB/FUNCTION array inputs are copied by value.
Arrays cannot bind signals or use VAR_GLOBAL, VAR_EXTERNAL, AT, VAR_IN_OUT or host-FB
ports. Multidimensional arrays, array literals, whole-array assignment and comparison
are unsupported, and so are arrays of `STRING`/`WSTRING`. Programs with arrays run in
continuous simulation and in DES: an array counts as one variable for settling, and an element
write such as `a[i] := a[i] + 1` without an edge, timer or step guard is D1 like a scalar.
Array values are not shown in the online watch.

### Enumerations

`TYPE E_State : (Idle := 0, Run, Fault := 10) UINT := Idle; END_TYPE` declares numeric
states before the PROGRAM or in a PLCLibrary. A TYPE block may contain several enums.
The base defaults to INT; all integer/bit-string bases are supported. Omitted member
values start at 0 or increment the preceding member. Duplicate names/values and values
outside the base range are compile errors.

Declare `state : E_State;` and use `state := E_State.Run;` or `CASE state OF E_State.Idle: ...`.
Members are always qualified as `E_State.Run`; bare `Run` is available without
`{attribute 'qualified_only'}`. A bare name shared by two enums is ambiguous on use;
collision with a variable is a declaration error. Attributes immediately before TYPE
or an enum declaration apply to that enum.

`{attribute 'strict'}` forbids arithmetic, use as a FOR counter and integer assignment
to the enum. Comparisons and CASE remain valid. Without strict, integer-to-enum
assignments warn; enum-to-integer assignments are allowed. Stores normalize to the enum
base width. A variable initializer wins over the enum's explicit default, otherwise
the member valued 0 wins, otherwise the first member. Enum externals use existing Int
signals; input normalization never changes the model signal type/direction.

Convert an enum to an integer through its base type, for example `TO_DINT(eMode)`
or `E_State_TO_INT(state)`. No number-to-enum conversion function is provided;
the strict/non-strict assignment rules above still apply.

Watch, inline values and hover show `E_State.Run` or `E_State#17` for an unknown value.
Snapshots continue to store numbers. Shared library enums keep the same type name in
every program; duplicate enum names from different libraries report both sources.

### Global variable lists and AT

A PLCLibrary with `VAR_GLOBAL` is a GVL. Its Name must be a non-empty IEC identifier;
GVL names are case-insensitive and duplicates are errors. The compiler keeps this
namespace separate from the source's diagnostic label. Without `qualified_only`, both
`count` and `GVL_Cell.count` refer to the internal signal `count`. With
`{attribute 'qualified_only'}`, only `GVL_Cell.count` is available, and that is the
signal name. Unqualified variable names shared by two GVLs are compile errors.
`VAR_GLOBAL CONSTANT` is folded at compile time and creates no signal.
Qualified GVL scalars can be passed to `VAR_IN_OUT` parameters under the same
type and write-access rules as other externals. Reserved ST keywords are invalid
GVL names. VAR_GLOBAL before PROGRAM uses the PROGRAM name as its namespace.
Globals must be scalar declarations without AT; AT is supported on scalar PROGRAM variables.

Globals are registered under `PLC/GVL/<signalName>`, including globals only read or
not yet used by any program. BOOL uses bool values, integer/bit-string/enum types use
int values, and REAL/LREAL/TIME use float values; there is no new signal type or
PLCInput/PLCOutput direction on these internal signals. Integer stores wrap before
the output batch, just like local variables. Programs exchange globals through the
SignalStore; a later Order sees an earlier program's write in the same tick. Multiple
writers use the existing conflict warning. Reset restores each declaration's initial
value once. A changed library initializer takes effect at the next Reset; deploying
another reader or writer does not replace it. Library removal, model clear and plugin
deactivation release runtime-owned paths and retain model-owned signals.

`value AT %IX0.0 : BOOL;` binds by `value`, or its `(* @signal: ... *)` pragma, like
VAR_EXTERNAL. The address is never a signal name, binding key, signal metadata or
CONNECT address. The compiler reports exactly
`AT address %IX0.0 is not used for binding; the variable binds by name` as information.
`%I` is read-only (writes are compile errors), `%Q` is an output even when not assigned,
and `%M` is internal. `%I*` and `%Q*` are accepted. Address widths X/B/W/D/L mean
1/8/16/32/64 bits; a mismatch with the declared type produces a warning.

### Numbers

Based literals (`2#`, `8#`, `16#`) are bit patterns: if they fit unsigned into the target or promoted context width, signed types interpret them in two's complement (for example `DINT := 16#80000001` gives -2147483647); wider patterns are compile errors, decimal literals keep their numeric range checks, and typed literals use the named type's width.

- **Widths and signedness.** SINT/USINT/BYTE use 8 bits, INT/UINT/WORD 16, DINT/UDINT/DWORD 32 and LINT/ULINT/LWORD 64. SINT, INT, DINT and LINT are signed; the others are unsigned. Bit strings display as padded hexadecimal, for example WORD `16#00A5`, with a binary tooltip; integer types display in decimal. All watch values are read-only.
- **Integer storage wraps.** Every finite 8/16/32-bit integer or bit-string assignment wraps to the target width, including FB input/output copies and FOR counters. This changes earlier INT/DINT behavior: `x : INT := 32767; x := x + 1;` now gives `-32768`; USINT 255 + 1 gives 0. The same rule applies when storing folded initializers. Typed literals outside their declared range are compile errors.
- **Intermediate calculations.** Integer `+`, `-`, unary minus and `*` through 32-bit types use 32-bit registers, with exact low-word multiplication (`Math.imul`): DINT 2147483647 * 2147483647 gives 1. Storage then narrows to the declared width. Unsuffixed integer literals take the target/other operand type when they fit. Mixed operands promote to the wider type; equal-width signed/unsigned operands promote to the next wider signed type (64-bit combinations use LINT). Narrowing between named variables still needs an explicit conversion.
- **64-bit limit.** LINT, ULINT and LWORD use JavaScript numbers; finite values are limited to exact integers with magnitude at most `2^53 - 1` (9007199254740991); unsigned types cannot store finite negative values. An unsafe 64-bit intermediate or stored result raises a RangeError and stops the PLC with **error**, even if a later operation would reduce it. Invalid literal/constant values are compile errors. Full 64-bit precision and BigInt are not provided.
- **NaN and Infinity.** At runtime, NaN and ±Infinity pass through integer/bit-string conversions, storage and external normalization unchanged, including 64-bit types. Only finite values wrap or undergo the exact-integer/range check. REAL/LREAL-to-integer conversions keep their existing rounding (halves away from zero); other numeric-to-integer conversions truncate toward zero. Non-finite constant/start values are compile errors.
- **Bit access.** Read or write `w.3` on any integer/bit-string variable, including externals. Index 0 is the least significant bit; the index must be an integer literal or constant within the type width. A read returns BOOL; `w.0 := TRUE` changes only that bit. REAL/LREAL/TIME bit access is rejected.
- **Bit operations and shifts.** AND/OR/XOR/NOT use the operand width and signedness; BOOL keeps logical semantics. SHL/SHR/ROL/ROR use the width of IN. SHR sign-extends signed integers and zero-fills unsigned/bit-string types. SHL/SHR by the full width or more return 0; rotations use N modulo the width. A negative/invalid count is a runtime error. At 64 bits a result outside the exact range also raises a runtime error.
- **Division and real values.** Integer division and MOD truncate toward zero; division by zero is a runtime error (a compile error in constants/start values). REAL and LREAL both use double precision; LREAL keeps a distinct type name. Their watch values show three decimal places; TIME keeps its seconds display.

All integer/bit-string externals bind to existing Int signals; REAL/LREAL bind to Float signals. Input values are normalized to the declared ST width without changing the model signal's type or direction. The local browser SignalStore preserves 4294967295 and 2^40 as JavaScript numbers. Int signals carry 32 bits (signed) through CONNECT. Values above the signed 32-bit range therefore cannot be transported unchanged through CONNECT, even when they fit a local ST type.

### Continuous simulation and DES

The same language constructs run in both modes. Continuous simulation scans each tick;
DES scans on events and repeats at the same simulated time until persistent state settles.

| Construct | Continuous simulation | DES |
| --- | --- | --- |
| Multiple names (`a, b : INT`) | Independent variables with the same declared start value | Same variables; persistent changes participate in settling |
| Pragmas | Enum `qualified_only`/`strict` and GVL `qualified_only` are evaluated; other attributes/regions/unknown pragmas are ignored; `{error ...}` and conditional compilation produce errors | Same compilation; no events scheduled |
| Leading `_` in names | Accepted; `__` and underscore-only names rejected | Same name rules |
| LREAL | Same double precision as REAL, distinct type name | Same values and calculations |
| Based literals (`2#`, `8#`, `16#`) | Width-checked bit patterns, signed two's-complement interpretation; wider patterns are errors | Same constants and width checks |
| Typed literals (`INT#5`, `WORD#16#8000`) | The named type determines range/width | Analysed as the same typed constants |
| CASE ranges | Inclusive intervals; overlaps/reversed ranges are errors | Ranges participate in step-change guards and repeating-step checks |
| FB input assignment (`fb.IN := x; fb();`) | Assignment stores the input; the call evaluates the block | Host/user FB input changes participate in settling; assignment alone does not evaluate the block |
| TIME multiplication/division by a number | Whole-ms TIME result; TIME / TIME rejected; zero divisor errors | Same result; constant timer presets feed D4 |
| MUL_TIME | Scales TIME, truncated to whole ms | Same calculation; constant presets feed D4 |
| DIV_TIME | Divides TIME, truncated to whole ms; zero divisor errors | Same calculation and errors; constant presets feed D4 |
| VAR_TEMP | Reinitialized on every scan/invocation | Excluded from the persistent journal, snapshots and D1 candidates |
| RETAIN / PERSISTENT | Accepted with info; ordinary VAR lifetime | Same lifetime; persistent VAR changes still participate in settling |
| CONTINUE | Next iteration of the innermost FOR/WHILE/REPEAT | Same flow; D2 ignores condition updates unreachable after unconditional CONTINUE |
| `TO_<T>` | Infers the source conversion; existing rounding | Same calculations and input dependencies |
| MOVE | Returns its argument unchanged, including its type | Same value; persistent self-dependencies still count for D1 |
| Power operator (`**`) | Right-associative REAL/LREAL result, above multiplication | Same calculation and constant folding |
| Integer/bit-string types and wrap | Finite 8/16/32-bit stores wrap, including INT/DINT; 32-bit register intermediates | Same arithmetic/folding; wrapping back to the current step is not a step change |
| LINT / ULINT / LWORD | Finite values limited to exact integers within magnitude 2^53 - 1; unsafe intermediate/store stops the PLC | Same exact range and runtime errors |
| Bit access (`w.3`) | Read BOOL or update one bit within the declared width | Per-bit dependencies: setting TRUE is idempotent; unguarded toggling triggers D1 |
| Bitwise AND / OR / XOR / NOT | Integer/bit-string width and signedness; BOOL stays logical | Same values and bit dependencies |
| SHL / SHR / ROL / ROR | Operate in IN's width; signed SHR sign-extends, unsigned SHR zero-fills | Same values, widths and errors |
| NaN / ±Infinity conversion/storage | Pass through every integer type unchanged; only finite values wrap/check | Same policy in process-image normalization and folding; non-finite constants rejected |
| Integer/bit-string externals | Existing Int signals, normalized to the ST width; CONNECT transports signed 32-bit Int | Same normalization in the process image; input changes wake readers |
| TYPE / ENUM in programs/libraries | Numeric states with enum defaults and base-width stores; watch shows names or `E_State#17` | Same values/defaults; enum CASE transitions protect state only when they leave the active step |
| Enum externals | Existing Int signals; reads normalize to the enum base | Same normalization and signal wakeups |
| VAR_GLOBAL / GVL | Internal signals under `PLC/GVL/`; later programs see earlier writes in Order | Changes wake programs that read the GVL signal |
| GVL initialization/reset | Restore declaration values once per signal; library initializer edits apply on next Reset | Same values, independent of runner deployment order |
| AT declarations | Address is syntax/direction only: `%I` read-only, `%Q` output, `%M` internal; bind by name/pragma, with info | Same direction/normalization; input changes wake readers |
| Identified output writers | One writer per program occurrence for all outputs | Same writer identity; committed signal changes wake readers |
| D6 analysis finding | ST still compiles and can run continuously | Unanalysed construct or incomplete analysis makes the program not DES-ready |
| Arrays | Element values retained per program/FB; copied by value into user POUs | Same values; one variable for settling, D1 for a self-dependent element write without a guard |
| PLCopen MC blocks | Motion advances once per fixed step, right after the scan | Motion advances on a fixed DES motion cycle; a command is first integrated at the following cycle point, and the program is scanned again when a command status or `InVelocity` changes |

## Built-in Functions

Functions accept positional arguments or entirely named arguments; do not mix the two.
Names and formal parameter names are case-insensitive. `ANY_NUM` includes all integer/bit-string types, REAL and LREAL.
A generic numeric result promotes by width/signedness as described above, with LREAL above REAL above integers. Selection inputs
must either all be numeric, all BOOL or all TIME. Angles are radians; TIME is milliseconds.

**Every argument is evaluated eagerly**, including unselected SEL/MUX arguments. The
function itself never throws for a math domain/range error: it returns IEEE NaN/Infinity.
An argument expression can still throw, for example division by zero in
`SEL(FALSE, 1.0, 1.0 / 0.0)`. In the table, **IEEE** means NaN/Infinity are allowed,
including after integer conversion/storage. Finite integer stores wrap; finite 64-bit operations/stores enforce the exact range. Wrong arity or types are compile errors.

| Function | Parameters (named form) | Result type | Evaluation / result | Error behaviour |
| --- | --- | --- | --- | --- |
| SIN | IN: ANY_NUM | REAL | Eager; sine | IEEE |
| COS | IN: ANY_NUM | REAL | Eager; cosine | IEEE |
| TAN | IN: ANY_NUM | REAL | Eager; tangent | IEEE |
| ASIN | IN: ANY_NUM | REAL | Eager; inverse sine | Outside [-1, 1] → NaN |
| ACOS | IN: ANY_NUM | REAL | Eager; inverse cosine | Outside [-1, 1] → NaN |
| ATAN | IN: ANY_NUM | REAL | Eager; inverse tangent | IEEE |
| ATAN2 | IN1: ANY_NUM, IN2: ANY_NUM | REAL | Eager; atan2(IN1, IN2), y then x | IEEE |
| SQRT | IN: ANY_NUM | REAL | Eager; square root | Negative input → NaN |
| ABS | IN: ANY_NUM | Same numeric type | Eager; absolute value | IEEE |
| EXP | IN: ANY_NUM | REAL | Eager; e raised to IN | Overflow → Infinity |
| LN | IN: ANY_NUM | REAL | Eager; natural logarithm | Negative → NaN; zero → -Infinity |
| LOG | IN: ANY_NUM | REAL | Eager; base-10 logarithm | Negative → NaN; zero → -Infinity |
| EXPT | IN1: ANY_NUM, IN2: ANY_NUM | Widest numeric type | Eager; IN1 raised to IN2 | IEEE; integer-typed result is not truncated |
| MIN | IN1, IN2, …: ANY_NUM (at least two) | Widest numeric type | Eager; smallest input | Any NaN propagates |
| MAX | IN1, IN2, …: ANY_NUM (at least two) | Widest numeric type | Eager; largest input | Any NaN propagates |
| LIMIT | MN, IN, MX: ANY_NUM | Widest numeric type | Eager; min(max(IN, MN), MX) | NaN propagates; reversed bounds are not diagnosed |
| SEL | G: BOOL, IN0, IN1: elementary | Selected common/widest type | Eager; FALSE → IN0, TRUE → IN1 | Unselected NaN does not propagate; selected NaN/Infinity preserved |
| MUX | K: INT, IN0, IN1, …: elementary (at least two values) | Common/widest value type | Eager; zero-based selection | Out-of-range K → NaN; unselected NaN does not propagate. K must be INT, not DINT |
| TRUNC | IN: REAL (numeric widening accepted) | DINT | Eager; truncate toward zero | IEEE |
| `<S>_TO_<T>` | IN: exactly S | T | Eager; conversion rules below | Helper rounding/truncation followed by target-width wrap at storage; 64-bit range checked; NaN → TRUE for BOOL |
| `TO_<T>` | IN: elementary; source inferred | T | Eager; resolves to `<S>_TO_<T>` | Same conversion and error policy |
| MOVE | IN: elementary | Type of IN | Eager; identity | Preserves NaN/Infinity; target storage still normalizes |
| MUL_TIME | IN1: TIME, IN2: ANY_NUM | TIME | Eager; product truncated to whole ms | IEEE |
| DIV_TIME | IN1: TIME, IN2: ANY_NUM | TIME | Eager; quotient truncated to whole ms | Zero divisor throws |
| SHL, SHR | IN: integer/bit-string, N: integer | Type of IN | Eager; shift in IN width; SHR sign-extends signed types, zero-fills unsigned types; N >= width gives 0 | Negative N throws a runtime error |
| ROL, ROR | IN: integer/bit-string, N: integer | Type of IN | Eager; rotation by N modulo IN width | Negative N throws a runtime error |
| LEN | IN: STRING/WSTRING | INT | Eager; length in UTF-16 code units | None |
| LEFT, RIGHT | IN: text, L: DINT | Type of IN | Eager; first/last L characters | Negative L gives an empty string; L beyond the length clamps |
| MID | IN: text, L: DINT, P: DINT | Type of IN | Eager; L characters from 1-based position P | Positions and lengths clamp to the input range |
| CONCAT | IN1, IN2, …: text (at least two) | Type of IN | Eager; concatenation | Result truncated to the target length at store |
| INSERT | IN1, IN2: text, P: DINT | Type of IN1 | Eager; IN2 inserted after P characters of IN1 (P = 0 inserts at the start) | P clamps to the input range |
| DELETE | IN: text, L: DINT, P: DINT | Type of IN | Eager; removes L characters from 1-based position P | Clamps to the input range |
| REPLACE | IN1, IN2: text, L: DINT, P: DINT | Type of IN1 | Eager; replaces L characters of IN1 from 1-based position P by IN2 | Clamps to the input range |
| FIND | IN1, IN2: text | INT | Eager; 1-based position of the first IN2 in IN1 | 0 if absent |
| TO_STRING, `<T>_TO_STRING` | IN: elementary | STRING | Eager; BOOL as `TRUE`/`FALSE`, numbers as decimal text | None |
| `STRING_TO_<T>`, `WSTRING_TO_<T>` | IN: STRING / WSTRING | T | Eager; parses BOOL (`TRUE`/`1`), integers, REAL/LREAL | Invalid text returns 0/FALSE and warns once per call site |
| STRING_TO_WSTRING, WSTRING_TO_STRING | IN: STRING / WSTRING | WSTRING / STRING | Eager; narrow/wide conversion, narrow and wide never mix implicitly | None |

Conversion functions exist for **every pair**, including identity conversions, among
all 16 elementary types (256 names), including every integer/bit-string type, BOOL, REAL, LREAL and TIME.
The source argument must match exactly: use `REAL_TO_INT(1.0)`, not `REAL_TO_INT(1)`.

- REAL/LREAL to integer/bit-string targets round halves away from zero: 2.5 → 3, -2.5 → -3.
- A BOOL target is FALSE for zero and TRUE for every nonzero value, including NaN.
- A BOOL source converts to 0 or 1. A REAL target uses the numeric value.
- Other conversions to integer/bit-string targets or TIME truncate toward zero; TIME conversions use ms.
  Helpers preserve identity values, including fractional TIME; finite integer storage applies the target width and 64-bit range check. NaN and ±Infinity pass through conversions and integer storage unchanged.
- Constant/start-value evaluation uses these same helpers, but rejects a final NaN or
  Infinity. At runtime those values can exist; snapshot codecs preserve them.

```iecst
PROGRAM ScaleInput
VAR_EXTERNAL Raw : REAL; Demand : REAL; END_VAR
  Demand := LIMIT(MN := 0.0, IN := ABS(Raw), MX := 1200.0);
END_PROGRAM
```

## User Functions and Function Blocks

A `PLCProgram` source can contain one PROGRAM plus several FUNCTION/FUNCTION_BLOCK
declarations in any order. Alternatively put reusable POUs in a PLCLibrary. Each POU has
its own scope; PROGRAM variables and signals are not implicitly visible inside it.

### FUNCTION

FUNCTION has an elementary or enum result type, VAR_INPUT parameters, VAR/VAR_TEMP locals
and optional VAR CONSTANT declarations. All inputs are required on every call, even with declared
start values. Locals and the result start fresh on each invocation. Assign to the function
name to set its result; `RETURN;` returns that current value (it takes no expression).
Without a result assignment, the type default is returned. A FUNCTION cannot instantiate
FBs, use VAR_EXTERNAL, VAR_OUTPUT or VAR_IN_OUT.

```iecst
FUNCTION ClampSpeed : REAL
VAR_INPUT value : REAL; END_VAR
VAR bounded : REAL; END_VAR
  bounded := LIMIT(0.0, value, 1200.0);
  ClampSpeed := bounded;
  RETURN;
END_FUNCTION

PROGRAM Main
VAR speed : REAL; END_VAR
  speed := ClampSpeed(value := 1500.0);  (* positional ClampSpeed(1500.0) also works *)
END_PROGRAM
```

### FUNCTION_BLOCK

FBs declare elementary VAR_INPUT, VAR_OUTPUT and VAR_IN_OUT parameters, plus VAR state
and VAR CONSTANT declarations; scalar VAR_TEMP values start fresh on every call. Declare instances in PROGRAM VAR or in another FB's VAR.
Each instance retains its inputs, outputs and local state between calls and scans.
Omitted inputs keep their previous values; before the first call they use the declared
start value or FALSE/0. An instance initializer can override input defaults.

Calls use named inputs/IN_OUT with `:=` and output copies with `=>`. Output copies occur
after the call in source order. Read inputs and outputs using `inst.member`; private VAR
state is not public. Assign an input with `inst.Enable := TRUE;`, then call the block
with `inst();`; assignment stores the input without evaluating the block. Output/private
member writes are rejected, and every IN_OUT must still be supplied on each call.
`RETURN;` exits just the current FB invocation.

```iecst
FUNCTION_BLOCK Accumulate
VAR_INPUT Enable : BOOL := TRUE; END_VAR
VAR_IN_OUT total : DINT; END_VAR
VAR_OUTPUT Last : DINT; END_VAR
VAR calls : DINT; END_VAR
  IF NOT Enable THEN RETURN; END_IF;
  calls := calls + 1;
  total := total + 1;
  Last := total;
END_FUNCTION_BLOCK

PROGRAM Main
VAR total : DINT; cell : Accumulate := (Enable := TRUE); result : DINT; END_VAR
  cell(total := total, Last => result);
  result := cell.Last;
END_PROGRAM
```

**IN_OUT rules (R1-10/R2-5):** supply every IN_OUT on every call; references are never
retained and cannot be bound in an initializer. The actual must have exactly the declared
type (no widening). In PROGRAM, use a VAR or VAR_EXTERNAL scalar, including a qualified
GVL scalar or writable AT variable. Inside an FB, use its
own VAR, VAR_OUTPUT or VAR_IN_OUT scalar, including pass-through to a nested FB. Inputs,
constants, expressions, literals and FB member expressions are rejected. Qualified GVL
members resolve as external variables; they follow the same exact-type/write rules. Passing the
same variable to two IN_OUT parameters of one call is rejected case-insensitively.
Transitive reads/writes reach the PROGRAM's external read/write sets, output batching,
system-variable protection, conflict detection and DES dependencies.

Direct recursion, indirect call cycles and recursive FB instantiation are compile errors,
even for uncalled declared instances. User POU names cannot collide with built-in
functions, standard FBs or types. MC FBs are restricted to PROGRAM level; standard FBs
such as TON can be nested inside user FBs. Nested instances have independent state
(e.g. `left.timer` and `right.timer`), including reset and snapshot state.

## PLCLibrary Component

Add PLCLibrary to a model node and open **Edit** in its inspector to use the same ST
editor as a program. A library contains TYPE enum, VAR_GLOBAL and FUNCTION/FUNCTION_BLOCK declarations,
with no PROGRAM and no independent scan/run state.

| Property | Type | Default | Purpose / editor |
| --- | --- | --- | --- |
| Name | string | empty | Display label; required IEC namespace for VAR_GLOBAL; standard string editor |
| Code | ST source string | empty | Shared PLC editor, code preview, autosave and undo/redo |
| Active | BOOL | TRUE | Include source in the model-wide library closure; standard Boolean editor |
| Order | number, unitless | 0 | Compile inventory order; standard number editor |

All programs compile against **all active model libraries**, including placed content.
Runtime ordering is ascending Order, then source key, then scene path; declarations are
collected before bodies are checked, so cross-library forward references work. Order
does not permit shadowing. Errors appear at the library's own source line in its editor
and in Problems, even when there are no programs.

Editing, adding, removing or activating a source recompiles the active closure. Every
deployed program depends on that closure: a change triggers a **COLD redeploy**, resets
program/FB memory and shows a redeploy hint. Run intent is preserved; an invalid library
leaves affected programs in error, and a corrected edit retries them. Label-only/path-only
changes do not change POU type identity or reset programs. When a library contains
VAR_GLOBAL, its Name is also the GVL namespace: changing it recompiles/redeploys programs
and changes snapshot compatibility. Save the document to keep the code.

A library FB's TYPE identity is its **defining document identity + PLCLibrary NodeId +
case-insensitive POU name**. The implemented key is
`encodeURIComponent(documentId)#encodeURIComponent(nodeId)::NAME_IN_UPPERCASE`.
For example, `document-a#library-node::COUNTER`. Placement and display names are not
part of the type key. Repeated placements of the same defining source are deduplicated;
two different sources defining the same FB name produce a compile error, even with
identical source text. Keys distinguish types for state validation; they are not an ST
namespace syntax. Unsaved nodes use temporary session identities until authored identity
is available.

User FB snapshots preserve scalar inputs, outputs, locals, nested user instances and
nested standard FB state. Restore requires matching code, library sources and instance
type keys; it does not turn a COLD redeploy into a retained-memory update. Programs
declaring MC FBs are snapshotted through the separate motion participant; see the motion section below.

## Standard Function Blocks

All function blocks are implemented host-side in TypeScript and injected into the
sandbox. Their **time base is the simulation time** (not wallclock) — pausing the
simulation pauses running timers.

| FB | Signature | Semantics |
|----|-----------|-----------|
| `TON` | `IN, PT → Q, ET` | On-delay timer: `Q` rises once `IN` has been continuously TRUE for `PT` |
| `TOF` | `IN, PT → Q, ET` | Off-delay timer: `Q` follows `IN` on rise, falls `PT` after `IN` falls |
| `TP` | `IN, PT → Q, ET` | Pulse timer: a rising edge of `IN` emits a `Q` pulse of length `PT` (not retriggerable while active) |
| `CTU` | `CU, R, PV → Q, CV` | Up-counter: `CV` increments on a rising edge of `CU`; `R` (dominant) resets; `Q = CV >= PV` |
| `CTD` | `CD, LD, PV → Q, CV` | Down-counter: `LD` loads `PV`, `CV` decrements on a rising edge of `CD`; `Q = CV <= 0` |
| `CTUD` | `CU, CD, R, LD, PV → QU, QD, CV` | Up/down counter: `R` (dominant) resets, `LD` loads `PV`; `QU = CV >= PV`, `QD = CV <= 0` |
| `R_TRIG` | `CLK → Q` | Rising-edge detector: `Q` TRUE for exactly the one call where `CLK` went FALSE → TRUE |
| `F_TRIG` | `CLK → Q` | Falling-edge detector: `Q` TRUE for exactly the one call where `CLK` went TRUE → FALSE |
| `RS` | `S, R1 → Q, Q1` | Reset-dominant bistable: `Q1 := NOT R1 AND (S OR Q1)` |
| `SR` | `S1, R → Q, Q1` | Set-dominant bistable: `Q1 := S1 OR (NOT R AND Q1)` |

IEC semantics apply: FB inputs are instance variables — parameters omitted in a call
keep their previous value.

## PLCopen Motion

The virtual PLC implements a subset of PLCopen Motion Control Part 1 v2.0 (single axis)
and Part 4 (Cartesian and robot groups). MC function blocks command the motion task of
a MotionGroup. Cartesian axes use setpoint signals. Robot groups derive their axes
from RobotIK and control the drives through internal setpoints while they own them.

**Position type: the array is an interim stage (Thomas, 2026-12-10).** Every pose input and
output is `ARRAY[0..5] OF LREAL` (seven elements with a rail), which matches Part 4 v1.0.
Part 4 v2.0 (May 2026) leaves `MC_POS_REF` vendor-specific. The next step adds a Part 4
v2.0 compatible position type with named fields, modelled on CODESYS `SMC_POS_REF`
(`.c.X/.Y/.Z/.A/.B/.C` for the Cartesian pose, `.a` for the joints), together with the
matching orientation convention (CODESYS `MC_COORD_REF`: intrinsic Z-Y'-Z'' in degrees).
The array form stays accepted.

### Components and binding

| MotionGroup property | Type; unit; default | Meaning / inspector editor |
| --- | --- | --- |
| Kind | enum Cartesian / Robot; Cartesian | Cartesian translation, or `Robot` for a `RobotIK` with rotary axes (see *Robot groups* below); standard select. Takes effect on the next deploy |
| Program | ComponentReference → PLCProgram; no default | Required owner, selected with the reference picker and stored by address |
| Variable | string; empty | Owner's handle variable name; standard string editor |
| Axes | struct list; empty; at most 16 entries | Cartesian only. Alternative to child MotionAxis nodes. Standard list editor with unique Name, Drive picker, Setpoint/Feedback slot rows, reorder and Connect follower. Takes effect on the next PLC deploy |
| Velocity | number; mm/s; 500 | Default path speed; standard number editor with unit |
| Acceleration | number; mm/s²; 5000 | Default path acceleration; number with unit |
| Deceleration | number; mm/s²; 5000 | Default path deceleration; number with unit |
| Jerk | number; mm/s³; 100000 | Default path jerk; number with unit |
| Kinematics | ComponentReference to RobotIK or AssetSocket, empty | Required for Robot groups. Select the robot or its mount and redeploy. |
| WorkObject | ComponentReference → node; null | Optional PCS frame; standard reference picker. Reference edits take effect on the next deploy; node transforms are read live |
| WorldFrame | ComponentReference → node; null | Robot-only optional WCS frame (`CoordSystem` 2); standard reference picker. Empty = WCS equals MCS. Same rules as WorkObject; no runtime transform. Development gate plc.motion.coordSystems; takes effect on the next deploy |
| PoseConvention | enum YUpEulerXYZ / ZUpEulerZYX; YUpEulerXYZ | Robot-only convention of every ST pose of the group; standard select. Development gate plc.motion.coordSystems; takes effect on the next deploy |
| RequireReachableTargets | boolean; false | Robot-only; standard boolean switch. Development gate plc.motion.reachCheck. GroupEnable and new moves stay Busy while checking; a failed or unavailable check returns 16#8014. Running motion continues. Takes effect on the next deploy. |
| IgnoreJointDynamicsOnLin | boolean; false | Robot-only. Idealized LIN: plain LIN moves use only the TCP limits and ignore the per-axis limits from the robot drives. Off by default. Takes effect on the next PLC deploy. |
| AngularVelocity | number; deg/s; 180 | Limit of the tool rotation during linear moves; number with unit |

Robot joint limits come from each drive: TargetSpeed (deg/s), Acceleration (deg/s2) and Jerk (deg/s3). Acceleration and Jerk always apply, independently of UseAcceleration and SmoothAcceleration. Robot PTP timing uses the minimum limit/travel ratio across all moving axes, so every axis stays within its own limits and arrives together. Non-finite or non-positive joint drive values refuse PLC deploy and name the drive. Edits take effect on the next PLC deploy; active and buffered moves retain their limits.

All four profile defaults must be finite and strictly positive. Robot groups always derive
their axes (see *Robot groups*). The list and child configuration below applies to Cartesian
groups only. Use either a non-empty `MotionGroup.Axes` list or child `MotionAxis` components.
Combining them blocks deployment. Collection stops at nested MotionGroups. A MotionAxis
without an ancestor group produces a Problem.

Each list entry has a unique `Name` (X, Y or Z), a `Drive` reference, required `Setpoint`
(PLCOutputFloat), optional `Feedback` (PLCInputFloat), `Sign` (1 or -1, default 1),
`Unit` (mm), `Min`/`Max` (mm, defaults -1000000/1000000) and `Offset` (mm, default 0).
The list has no per-axis Variable or ReadOnly setting; read-only tracking axes use
child MotionAxis components.

For an entry whose drive already has a follower, use **Connect follower**, or
`web_execute({"command":"motion.connectFollower","args":{"group":"<group address or path>","index":0}})`.
The zero-based index is the stored list index. The command sets the resolved drive's
existing `Drive_FollowPosition.Position` to the entry's setpoint, as one undoable
document edit with macro support. A missing drive, follower or setpoint is refused
with a reason. Placed drives receive a component-value override on the outermost
placement; the source asset is unchanged. The command does not create a follower
or change its Scale/Sign/Offset. An existing follower must have a bound, matching
1:1 mapping at deploy; an unbound, mismatched or transformed follower blocks deployment.
With the development gate `plc.motion.runtimeFollower` released, an entry without
`Drive_FollowPosition` uses an in-memory **runtime follower** instead; the row shows
that hint and no follower component or placement override is created. Without the
gate, a missing follower still blocks deployment. Dynamic axes and drives with other
behaviours are refused. The hierarchy mode retains its existing follower warnings.
Redeploy after list edits.

At `MC_GroupEnable`, Cartesian runtime followers claim their drives. The Drive inspector shows
**controlled by** and the group/axis owner label. A running IKPath on those axes pauses
with the same label in Problems and a yellow inspector line. Jog and teach refuse
while the axes are claimed. `MC_GroupDisable` or stop releases the claim after braking
to standstill and the path continues; reset or undeploy also releases it. Runtime
followers support continuous simulation only: a DES snapshot while one is active is
refused with a named Problems entry and DES message.

| MotionAxis property | Type; unit; default | Meaning / inspector editor |
| --- | --- | --- |
| Name | string; empty | Unique Cartesian coordinate X, Y or Z |
| Setpoint | ComponentReference signal slot → PLCOutputFloat; axis unit; unbound | Required; standard signal slot row |
| Feedback | ComponentReference signal slot → PLCInputFloat; axis unit; unbound | Optional actual position; standard signal slot row; no Drive reference |
| Min | number; mm; -1000000 | Logical lower bound; number with unit |
| Max | number; mm; 1000000 | Logical upper bound; number with unit; finite Min < Max |
| Offset | number; mm; 0 | Signal mapping offset; number with unit |
| Sign | enum 1 / -1; 1 | Mapping direction; standard select |
| Variable | string; empty | Optional `AXIS_REF` handle of the program that addresses this axis of the group; takes effect on the next deploy |
| Unit | enum mm / deg; mm | Cartesian axes require `mm`. A wrong unit blocks deployment with `axis-unit`. |

`setpoint = Offset + Sign × logicalPosition`; feedback uses the inverse mapping.
Bounds apply to logical coordinates. An absent Feedback uses the simulated set-position;
a bound missing/non-finite feedback errors rather than silently falling back.
Configuration is authored through standard component fields; runtime position, state and
command outputs are not writable configuration. Redeploy after motion configuration
changes to create a task with the new configuration after the old task stops. The newer
fields (`Kind`, `Kinematics`, the joint dynamics, `MotionAxis.Variable`, `Unit`) are copied
at deploy: a change is marked "Takes effect on the next PLC deploy" and never touches a
running move.

Declare an opaque handle in **PROGRAM VAR**: AXIS_REF for a group with exactly one axis,
or AXES_GROUP_REF for a Cartesian group. Set MotionGroup.Program to that program and
Variable to the handle name (case-insensitive). Supply Axis or AxesGroup at every MC
call. Many FB instances may share a handle; one handle must bind exactly one group.
Missing, dangling, duplicate or incompatible bindings refuse deployment. A reference
into a loading placement remains pending; retry deployment when the scene is ready.

A group whose axes carry a `Variable` handle (`AXIS_REF`) needs `MC_AddAxisToGroup` for each of them, and every such axis powered by `MC_Power`, before `MC_GroupEnable` succeeds.
Single-axis motion blocks on a group axis return `16#8001`, except on the rail `E1` of a Robot group
(plan-2669 P3c): there `MC_MoveAbsolute`, `MC_MoveRelative`, `MC_Halt` and `MC_Stop` run while the group
stands (mm units, 0 = rail drive values, mcAborting only), as a PTP of the group's own profile with the joints
held (one set-point writer). While the group moves, stops or tracks they return `16#8021`; while E1 moves on
its own command, a group motion start returns `16#8021`, while `MC_GroupStop`/`MC_GroupHalt`/`MC_GroupDisable`
still brake it. A group with an Axes list starts each entry at its drive (deploy: `Drive.StartPosition`;
`MC_GroupEnable`: the current drive position), so nothing jumps to a set-point default (plan-2669 P3d).
Handles have no initializer or numeric value. Assignment, arithmetic, comparison,
conversion, VAR_EXTERNAL mapping, user-POU parameters and returns are forbidden.
The binding is **Program + Variable**, with no MotionBindings list or FB-instance binding.

```iecst
PROGRAM Positioning
VAR
  motion : AXES_GROUP_REF;
  enable : MC_GroupEnable;
  move : MC_MoveLinearAbsolute;
END_VAR
VAR_EXTERNAL Start : BOOL; END_VAR
  enable(AxesGroup := motion, Execute := TRUE);
  move(AxesGroup := motion, Execute := enable.Done AND Start,
       PositionX := 100.0, PositionY := 50.0, PositionZ := 0.0,
       Velocity := 500.0, Acceleration := 5000.0,
       Deceleration := 5000.0, Jerk := 100000.0, BufferMode := mcAborting);
END_PROGRAM
```

Bind the group's Variable to `motion` and its Program to this PLCProgram. Hold Start until
the move completes; release and raise it again to request another move. Enable completion
and motion completion are observed on subsequent scans.

### MC function block reference

Every name below is an actual port. All BOOL inputs/outputs initially equal FALSE;
all REAL inputs/outputs and ErrorID initially equal 0. Direction defaults to
mcPositiveDirection (1), BufferMode to mcAborting (0). Handles are required, with no
default. Omitted **scalar** inputs retain their previous values.

Table abbreviations (expand to individual ports):

- **Profile** = Velocity: REAL mm/s, Acceleration and Deceleration: REAL mm/s²,
  Jerk: REAL mm/s³. Zero selects the respective MotionGroup default; resolved values
  must be finite and positive. MoveVelocity's zero Velocity therefore does **not** stop.
- **Rundown** = Deceleration: REAL mm/s², Jerk: REAL mm/s³, both initially zero → defaults.
- **E** = Error: BOOL, ErrorID: DINT. **Done set** = Done, Busy: BOOL plus E.
  **Move set** = Done, Busy, Active, CommandAborted: BOOL plus E.
  **Read set** = Valid, Busy: BOOL plus E.
- Execute and Enable are BOOL; BufferMode and Direction are INT. Position, Distance,
  PositionX/Y/Z are REAL mm.

| FB | Inputs | Outputs | Behaviour |
| --- | --- | --- | --- |
| MC_Power | Axis: AXIS_REF, Enable | Status, Valid: BOOL; E | Logical axis enable; level-sensitive. Valid can be TRUE with Status FALSE |
| MC_Reset | Axis: AXIS_REF, Execute | Done set | Reset a cleared fault at standstill; preserve disabled/enabled state |
| MC_ReadActualPosition | Axis: AXIS_REF, Enable | Read set; Position | Sample logical position while enabled, in any state |
| MC_MoveAbsolute | Axis: AXIS_REF, Execute, Position, Profile, Direction, BufferMode | Move set | Move to absolute logical position at rest |
| MC_MoveRelative | Axis: AXIS_REF, Execute, Distance, Profile, BufferMode | Move set | Signed distance from position at activation, after any required braking |
| MC_MoveVelocity | Axis: AXIS_REF, Execute, Profile, Direction, BufferMode | InVelocity, Busy, Active, CommandAborted: BOOL; E | Continuous speed; InVelocity signals reached speed, with no Done output |
| MC_Halt | Axis: AXIS_REF, Execute, Rundown, BufferMode | Move set | Controlled, interruptible stop; no held-Execute lock |
| MC_Stop | Axis: AXIS_REF, Execute, Rundown | Done, Busy, CommandAborted: BOOL; E | Controlled stop with interlock; no Active or BufferMode port |
| MC_GroupEnable | AxesGroup: AXES_GROUP_REF, Execute | Done set | Enable group coordination; no hardware power switching |
| MC_GroupDisable | AxesGroup: AXES_GROUP_REF, Execute | Done set | Cancel active/queued motion and hold immediately; no braking profile |
| MC_GroupReset | AxesGroup: AXES_GROUP_REF, Execute | Done set | Reset a cleared group fault at standstill; leave a disabled group disabled |
| MC_SetToolTcp | AxesGroup: AXES_GROUP_REF, Execute, TcpName: STRING | Done set | Select a mounted tip at standstill (development) |
| MC_ReadToolTcp | AxesGroup: AXES_GROUP_REF, Enable | Valid, TcpName: STRING, Error, ErrorID | Read the active named tip (development) |
| MC_SetCoordinateTransform | AxesGroup: AXES_GROUP_REF, Execute, Transform: ARRAY[0..5] OF LREAL (mm, degrees) | Done set | Replace the local PCS offset; accepted and buffered moves keep their targets |
| MC_MoveLinearAbsolute | AxesGroup: AXES_GROUP_REF, Execute, Position: ARRAY[0..5] OF LREAL **or** PositionX, PositionY, PositionZ, Profile, BufferMode, CoordSystem, OrientationMode: INT, TransitionVelocity, TransitionMode: INT, TransitionParameter: ARRAY[0..3] OF LREAL | Move set | Straight path to the endpoint, at rest. Robot group: array form only, pose with orientation (`mcLinear` = 0 only) |
| MC_MoveDirectAbsolute | AxesGroup: AXES_GROUP_REF, Execute, Position: ARRAY[0..5] OF LREAL, Velocity, Acceleration, Deceleration, Jerk: REAL **in percent**, CoordSystem, BufferMode, TransitionVelocity, TransitionMode: INT, TransitionParameter: ARRAY[0..3] OF LREAL | Move set | Point-to-point: all axes arrive together; `ACS` (axis targets), `MCS` or `PCS` (pose of a Robot group) |
| MC_GroupHalt | AxesGroup: AXES_GROUP_REF, Execute, Rundown, BufferMode | Move set | Controlled stop along the path that locks nothing (unlike MC_GroupStop); `GroupMoving` while braking |
| MC_AddAxisToGroup | AxesGroup: AXES_GROUP_REF, Axis: AXIS_REF, Execute, IdentInGroup: INT | Done set | Adds one axis handle to the group before `MC_GroupEnable` |
| MC_GroupStop | AxesGroup: AXES_GROUP_REF, Execute, Rundown, BufferMode | Move set | Controlled stop/interlock; only mcAborting accepted |
| MC_GroupReadActualPosition (alias MC_GroupReadPosition) | AxesGroup: AXES_GROUP_REF, Enable, CoordSystem, Source: INT | Read set; Position: ARRAY[0..5] OF LREAL, PositionX, PositionY, PositionZ | Logical coordinates (Robot group: pose or joints) while enabled; `PositionX/Y/Z` always mirror `Position[0..2]` |
| MC_TrackConveyorBelt | AxesGroup: AXES_GROUP_REF, ConveyorBelt: AXIS_REF, Execute, ConveyorBeltOrigin, InitialObjectPosition: ARRAY[0..5] OF LREAL, CoordSystem (default `PCS`), BufferMode | Move set | PLCopen Part 4, 6.6: defines the moving `PCS` of a Cartesian X/Y/Z group that follows the belt axis; starts no motion. Done at once; `Active` stays TRUE after Execute falls until the transformation ends; `CommandAborted` when a newer block replaces it. Continuous simulation only |
| MC_TrackFrame | AxesGroup: AXES_GROUP_REF, Frame: FRAME_REF, Execute, MaxLinVelocity/Acceleration/Jerk, MaxAngVelocity/Acceleration/Jerk, PosTolerance, RotTolerance | Busy, Active, InSync, CommandAborted, Error, ErrorID: WORD | realvirtual dialect: Cartesian X/Y/Z or six-joint robot dynamic PCS, continuous simulation; first PCS move gears in, falling Execute gears out |

The realvirtual dialect adds these two tool blocks under `robot.namedTcps`. A rising edge on `MC_SetToolTcp.Execute` requests a unique name or a TCP address. The kernel checks the request at scan commit after motion requests. Wait for Done before commanding motion. Reset restores the authored choice. With Enable true, read TcpName only while Valid is true.

| ErrorID | Meaning |
| --- | --- |
| 16#8028 | TCP_CHANGE_IN_MOTION. Wait for standstill and retry. |
| 16#8029 | TCP_UNKNOWN. Check the name or address. |
| 16#802A | TCP_NAME_AMBIGUOUS. Use the address. |
| 16#802B | TCP_NO_TOOL. Check the mounted tool and its TCP. |

`CoordSystem` (INT or the enum `MC_COORD_SYSTEM`) accepts `ACS` 0 and `MCS` 1 (default). `PCS` 3 is one frame per group: an active `MC_TrackFrame` supplies the dynamic PCS for Cartesian or six-joint robot groups (PTP and LIN). Otherwise a Robot group uses its WorkObject times the `MC_SetCoordinateTransform` transform; a Cartesian group may use `MC_TrackConveyorBelt` (LIN). See the frame tracking section. `WCS` 2 is accepted for Robot groups only with the development gate `plc.motion.coordSystems` (see *Coordinate systems WCS and pose convention*); otherwise `WCS`, `FCS`, `TCS` and PCS where the group has no such frame give `16#8010`.
`BufferMode` accepts the INT constants `mcAborting`/`mcBuffered` and the enum `MC_BUFFER_MODE` (qualified,
for example `MC_BUFFER_MODE.mcBuffered`; the obsolete `mcBlending*` members exist but give `16#8007`). Both forms may be used in one program.
The position form of `MC_MoveLinearAbsolute` is decided per instance at compile time: any use of `Position` selects the array,
any use of `PositionX/Y/Z` the scalar form, both is the compile error `use either Position or PositionX/Y/Z`.
`MC_MoveDirectAbsolute` takes `Velocity`, `Acceleration`, `Deceleration` and `Jerk` in percent of the nominal dynamics of
the group (0 = 100 %, values outside (0, 100] give `16#8004`).

**Transition blending.** `MC_MoveLinearAbsolute` and `MC_MoveDirectAbsolute` take `TransitionVelocity`
(enum `MC_TRANSITION_VELOCITY`: `mcTVZero` 0 = stop at the corner, `mcTVLow` 1, `mcTVPrevious` 2, `mcTVNext` 3,
`mcTVHigh` 4), `TransitionMode` (enum `MC_TRANSITION_MODE`: `mcTMNone` 0, `mcTMStartVelocity` 1,
`mcTMConstantVelocity` 2, `mcTMCornerDistance` 3, `mcTMMaxCornerDeviation` 4) and `TransitionParameter`
(`ARRAY[0..3] OF LREAL`). The inputs belong to the **successor** and describe the transition from its predecessor
into it. A transition needs `BufferMode = mcBuffered` and a successor commanded while the predecessor still moves.

- Only `mcTMNone` (0) and `mcTMCornerDistance` (3) execute. `mcTMStartVelocity`, `mcTMConstantVelocity` and
  `mcTMMaxCornerDeviation`, a `TransitionVelocity` outside 0..4, a corner distance of zero or less and a nonzero
  `TransitionParameter[1..3]` return `16#8004`. Without `mcBuffered`, or with `TransitionVelocity` or `TransitionMode`
  at 0, the inputs are ignored and the predecessor stops at the corner as before.
- LIN-LIN, point-to-point (PTP-PTP) and mixed pairs are blended, on Robot groups and on Cartesian groups. The curve
  keeps velocity and acceleration continuous over both seams; one path profile drives the whole composite path.
- `TransitionParameter[0]` is the corner distance d: mm on a linear move, degrees of the leading joint on a
  point-to-point move, mm on the linear move of a mixed pair. d is capped to half the length of the shorter
  segment (info `motion-blend-distance-capped` in the Problems panel).
- `TransitionVelocity` picks the target speed in the curve: 1 the lower of both segment velocities, 2 that of the
  predecessor, 3 that of the successor, 4 the higher. The speed driven is capped by the joint limits along the curve,
  `AngularVelocity` and the reachable end of the successor.
- No transition arises (the group stops at the corner as without blending, info `motion-blend-rejected` with the
  reason, reported at the end of the scan) when the successor is commanded too late, the curve is not drivable, the
  check budget is used up, the successor path is unreachable, the group is already braking, the pair has no curve,
  or the following transition is slower than the one before it and cannot be matched (reason `chain-speed`).
  The successor is checked over its stopping distance at acceptance and step by step ahead of the motion; if
  that fails before the curve is entered the transition is dropped (the successor then gets `16#800F` at its
  activation), after entering the curve the group stops with `16#800F`, braking inside the checked part.
- Stop, Halt, Aborting commands and faults inside a curve brake along the path.
- Limits: a segment longer than 20 m (more than 2000 samples) gets no transition. Linear segments limit only the tool
  dynamics, so the joint limits hold at a transition in the sense "not worse than without one"; near a
  singularity the jerk can lie slightly above its limit.

```pascal
PROGRAM Corner
VAR
  arm : AXES_GROUP_REF;
  enable : MC_GroupEnable;
  first, second : MC_MoveLinearAbsolute;
  corner : ARRAY[0..3] OF LREAL;
END_VAR
VAR_EXTERNAL Start : BOOL; END_VAR
  first.Position[0] := 300.0;  first.Position[1] := -250.0;  first.Position[2] := 400.0;
  first.Position[3] := 180.0;  first.Position[4] := 0.0;     first.Position[5] := 90.0;
  second.Position[0] := 500.0; second.Position[1] := -250.0; second.Position[2] := 400.0;
  second.Position[3] := 180.0; second.Position[4] := 0.0;    second.Position[5] := 90.0;
  corner[0] := 40.0;
  enable(AxesGroup := arm, Execute := TRUE);
  first(AxesGroup := arm, Execute := enable.Done AND Start);
  second(AxesGroup := arm, Execute := enable.Done AND Start,
         BufferMode := MC_BUFFER_MODE.mcBuffered,
         TransitionVelocity := MC_TRANSITION_VELOCITY.mcTVLow,
         TransitionMode := MC_TRANSITION_MODE.mcTMCornerDistance,
         TransitionParameter := corner);
END_PROGRAM
```

Execute commands sample parameters on a rising edge. Holding TRUE does not retrigger;
falling FALSE does not cancel motion. Call active instances cyclically to observe their
outputs. Busy includes buffered waiting; Active means controlling the trajectory.
Done/Error/CommandAborted remain visible until Execute falls, with at least one scan of
visibility if it already fell. An aborted command never reports Done. Re-triggering
the same busy instance replaces its own request without terminal feedback for that old
request; use separate instances to observe CommandAborted.

Readers clear outputs when disabled and report Busy and Valid together while sampling.
Error excludes Valid. **Only the first call of an MC instance per scan reaches the host**;
later calls, including loop iterations, return cached inputs/outputs and ignore new input
values. Use separate instances for scan-order arbitration.

### Conveyor tracking (MC_TrackConveyorBelt)

`MC_TrackConveyorBelt` follows PLCopen Part 4 V1.0, 6.6 without own inputs. It is administrative: it defines the
product coordinate system `PCS` (the one PCS of a group, `MC_COORD_SYSTEM.PCS`) of a Cartesian group with the axes X,
Y and Z, and starts no motion:

`PCS(t) = ConveyorBeltOrigin ∘ T_x(belt(t) - belt(start)) ∘ InitialObjectPosition`

Both arrays are X, Y, Z, A, B, C (mm, degrees); only a rotation about C is supported (A or B other than 0 give
`16#8004`). The X axis of the belt frame points in the running direction. `belt(start)` is the belt position of the
scan in which the block starts; the program converts a detected pose to that moment itself
(`InitialObjectPosition[0] := detectedAlong + beltNow - beltAtDetection`).

- **Belt axis.** `ConveyorBelt` is an AXIS_REF on a read-only axis: a `MotionGroup` of its own with one
  `MotionAxis` `ReadOnly = TRUE`, `Feedback` = the belt position signal (mm), optional `Velocity` slot (mm/s) and
  `MaxVelocity` (mm/s, default 1000), no `Setpoint`. It claims no writer, so every program can bind its own
  read-only axis on the same signal. It is not checked against `Min`/`Max`; `MC_ReadActualPosition` returns the
  belt position; `MC_Power`, moves, `MC_Stop`, `MC_Halt` and `MC_Reset` give `16#8004`. A belt drive with
  `UseLimits` and `JumpToLowerLimitOnUpperLimit` gets a Problems warning: tracking does not follow the jump.
- **Moving in PCS.** `MC_MoveLinearAbsolute` with `CoordSystem := MC_COORD_SYSTEM.PCS` (3) first ramps the
  coupling to the belt up (SyncIn, jerk-limited with the move's acceleration and jerk, sized for
  max(belt velocity, `MaxVelocity`)) and then runs the line in PCS from rest. After Done the group holds its PCS pose
  and keeps following the belt (Tracking), also through belt stops and starts. A further PCS move starts from there
  without a ramp. A move in MCS (or `ACS`) ramps the coupling down (SyncOut) and then runs its line from rest.
- **End of tracking (own definition; the norm leaves it open).** The transformation lives beyond Execute: `Active`
  stays TRUE and is updated every call. It ends with a newer `MC_TrackConveyorBelt` on the group (the old block shows
  `CommandAborted`), `MC_GroupDisable`, `MC_GroupReset` (accepted at standstill) or a cold start. A PLC stop, a
  run-time error or removing the program brakes a tracking group in MCS to standstill and then ends the
  transformation; until then the group counts as moving and its task is not removed. `MC_GroupStop` and
  `MC_GroupHalt` ramp the coupling down with their deceleration and keep the transformation.
- **Limits.** The axis limits are checked on the absolute set-point every step. When the moving target would leave
  them, the commands end with `16#8003` and the group brakes in MCS (`GroupErrorStop`).
- **Belt position.** The kernel reads the belt one step ahead (position + velocity × step, the velocity from the
  `Velocity` slot or from the last two positions), because the motion step runs before the belt drive.
- **Refused.** Robot groups and groups other than X, Y, Z (`16#8004`); `BufferMode` other than `mcAborting`, and a
  transition (blending) on a PCS move or on any move while the group is coupled (`16#8007`); a new block while the
  group ramps or runs a PCS line (`16#8008`); PCS without a transformation (`16#8010`); DES runs (`16#8008` and the
  Problems entry `motion-track-des`: tracking runs in continuous simulation only).

```iecst
PROGRAM PickFromBelt
VAR
  delta : AXES_GROUP_REF; belt : AXIS_REF;
  en : MC_GroupEnable; track : MC_TrackConveyorBelt; pick : MC_MoveLinearAbsolute;
  origin : ARRAY[0..5] OF LREAL; obj : ARRAY[0..5] OF LREAL; approach : ARRAY[0..5] OF LREAL;
  go : BOOL;
END_VAR
origin[1] := -100.0;
obj[0] := 250.0; obj[1] := 40.0; obj[5] := 30.0;
approach[2] := 20.0;
en(AxesGroup := delta, Execute := TRUE);
track(AxesGroup := delta, ConveyorBelt := belt, Execute := go AND en.Done, ConveyorBeltOrigin := origin,
  InitialObjectPosition := obj, CoordSystem := MC_COORD_SYSTEM.PCS, BufferMode := MC_BUFFER_MODE.mcAborting);
pick(AxesGroup := delta, Execute := track.Active, Position := approach, CoordSystem := MC_COORD_SYSTEM.PCS);
END_PROGRAM
```

### States, ordering and errors

Single-axis states: Disabled → Standby on MC_Power; positional motion/Halt use
DiscreteMotion, velocity uses ContinuousMotion, Stop uses Stopping. Group states:
GroupDisabled → GroupStandby on GroupEnable, then GroupMoving / GroupStopping.
Completed positional motion returns to standby. Faults latch ErrorStop / GroupErrorStop.
Standby is this implementation's name for Part 1 Standstill.

- Stop/GroupStop keep the stopping interlock after Done while Execute remains TRUE;
  new moves are rejected. If Execute falls early, braking still finishes before release.
  Halt can be replaced by another accepted Aborting request.
- mcAborting (0) clears queued moves and aborts the displaced command. The implementation
  brakes along the old direction to rest **for every replacement**, including collinear
  moves, then starts the new path. mcBuffered (1) queues FIFO until standstill, except for a transition
  (see Transition blending). A buffered successor to continuous velocity requests rundown first.
  The obsolete `mcBlending*` buffer modes are not supported.
- Direction constants: mcPositiveDirection=1, mcShortestWay=2, mcNegativeDirection=3,
  mcCurrentDirection=4. On linear absolute moves a valid Direction is accepted but does
  not change the path; Relative uses signed Distance. Velocity accepts positive,
  negative and current (initially positive), but rejects shortest-way.
- One scalar path profile supplies all coordinates. The protected smooth-motion core uses
  `min(Acceleration, Deceleration)`; braking never raises the active profile's limits.
  A missing core uses a trapezoid fallback with one degradation warning per model and
  **no jerk guarantee**. The backend is not switched during a task.
- Target, activation and braking bounds are checked without clamping. Continuous velocity
  faults before a sample would exceed the configured bounds. Parameter rejection leaves
  healthy motion running; kernel faults terminate affected active/queued requests.

ErrorID values are **realvirtual-specific**, not portable PLCopen error numbers. They use
positive DINT in the current MC signatures; WORD is also a supported ST type. Hex literals `16#...` can be used in ST.

| ErrorID (hex / decimal) | Meaning |
| --- | --- |
| 0 / 0 | No error |
| 16#8001 / 32769 | Missing, invalid or incompatible binding |
| 16#8002 / 32770 | Axis/group disabled |
| 16#8003 / 32771 | Target, activation or braking path exceeds axis limits |
| 16#8004 / 32772 | Invalid/non-finite parameter or profile limit |
| 16#8005 / 32773 | Ownership or set-point writer conflict; deploy refusal |
| 16#8006 / 32774 | Forced/external authority; local motion suspended |
| 16#8007 / 32775 | Unsupported BufferMode or Direction |
| 16#8008 / 32776 | Invalid state or Stop interlock |
| 16#8009 / 32777 | Configured feedback unavailable or non-finite |
| 16#800A / 32778 | Motion provider failure |
| 16#800B / 32779 | `MC_AddAxisToGroup` with an axis of another group |
| 16#800C / 32780 | Axis or ident added twice; `MC_GroupEnable` before all handle axes were added and powered |
| 16#800D / 32781 | Robot kinematics unavailable: `Kinematics` unresolved or removed, solver not loaded, no solver budget |
| 16#800E / 32782 | PTP target has no inverse-kinematics solution within the axis limits |
| 16#800F / 32783 | Linear path not solvable, leaves axis limits, changes configuration, longer than 20 m, or jumps more than 30° per step at run time |
| 16#8010 / 32784 | `CoordSystem` not supported, or unavailable PCS or WCS frame (missing, non-uniform scale, removed or detached) |
| 16#8011 / 32785 | EXTERNAL_AXIS_LIMIT: rail value outside the rail drive limits at the target or a path point |
| 16#8012 / 32786 | EXTERNAL_AXIS_NO_SOLUTION: Auto finds no rail value |
| 16#8013 / 32787 | REBINDING: the mounted robot is waiting for committed replacement content. Existing moves end with CommandAborted, without Error; new requests and enabled readers cannot use a kernel until rebinding finishes. A new group enable edge is then required. |
| 16#8014 / 32788 | REACHABILITY: RequireReachableTargets is on and the current target check failed or is unavailable. While checking, GroupEnable and new moves stay Busy; running motion continues. |
| 16#8021 / 32801 | AXIS_GROUP_CONFLICT: single-axis command on E1 while its Robot group moves, stops or tracks, or a group motion start while E1 moves on its own single-axis command |
| 16#8022 / 32802 | CONFIGURATION_GEOMETRY_UNSUPPORTED: the robot geometry cannot determine the requested arm configuration |
| 16#8023 / 32803 | CONFIGURATION_SINGULAR: a singular pose prevents determining the requested arm configuration |
| 16#8024 / 32804 | CONFIGURATION_NO_SOLUTION: no joint solution satisfies the requested arm configuration |
| 16#8025 / 32805 | CONFIGURATION_SOURCE: Position sources have conflicting configurations, or an unknown source accompanies a non-Auto requirement |
| 16#8026 / 32806 | CONFIGURATION_CHANGE_LIN: a linear move would change the starting arm configuration |
| 16#8027 / 32807 | CONFIGURATION_CHANGE_FRAME: a PTP move in an active MotionFrame would change the starting arm configuration |

### Ownership, live control, reset and limits

Exactly one PLCProgram occurrence owns each group. No command, MCP operation, script or
HMI directly writes its runtime position/state; external operation/jog reaches the program
through signals. Set-point writes use `component:MotionGroup:<occurrence-address>`
(placement chain + NodeId), so two placements have separate tasks. A program and group,
or two groups, writing one set-point channel cause a deploy error and visible refusal.

The task steps once per fixed simulation step, **after PLC scans and before drive
consumers**. Successful scans commit MC requests in scan order; failed scans discard
uncommitted requests. The motion task keeps stepping when a runner stops so braking
can finish.

| Event | Motion behaviour |
| --- | --- |
| Runner Stop, scan error, COLD redeploy, group removal during simulation | Cancel queue, brake under local authority and hold the final stopped set-point; require a new command edge. Scan errors also latch a fault |
| Simulation/PLC Reset, including while paused | Immediate hard reset with PLC memory reset, before viewer drive reset; clear profile/queue, become disabled and resynchronise registered inputs after reset; no braking |
| Force/external authority | Suspend whole group, clear trajectory/queue, latch 16#8006; never brake against the authority; reset after authority returns |
| Live controller binding | Controller values override local values; kernel writes nothing. Reconnect replay resynchronises inputs once; no command replay or automatic motion restart |
| Power off / GroupDisable | Immediate cancel/hold, disabled; a fault remains latched until Reset |
| Model clear/deactivation | Release profiles and subscriptions |

Motion runs in continuous simulation and in DES, including Cartesian groups and robot groups
(`MC_MoveDirectAbsolute`, `MC_MoveLinearAbsolute`). In DES a fixed motion cycle advances the
profiles; a command issued by a scan is integrated at the following cycle point, so a move starts up to
one cycle later than in continuous simulation. A program is scanned again when a command's status or
`InVelocity` changes, and the position reader blocks wake it while an axis moves. No MC block
produces a static DES finding. The remaining **DES D5** is a run-time refusal for a motion program in a DES run
without the motion cycle; `@des: allow` cannot suppress it. As in continuous simulation, a robot group
pauses a running `IKPath` on the drives it claims. DES snapshots include joint and rail motion.

### Work-object frame (PCS)

The PCS frame is the node referenced by `MotionGroup.WorkObject`, independently of the
group's parent. Position uses mm and Euler XYZ angles in degrees, as for MCS. For
`CoordSystem := MC_COORD_SYSTEM.PCS` (3), PTP and array-form LIN convert the target
at command acceptance:
`Pose_MCS = inverse(World(MCS)) * Rigid(World(WorkObject)) * Transform * Pose_PCS`.
Without a rail MCS is the RobotIK node; with E1 it remains the fixed frame F0 at
rail value zero. Reads convert the FK pose back through the current PCS frame;
Source still selects set-point or feedback. E1 remains in Position[6] in mm.

`Rigid(World(WorkObject))` retains the world origin and rotation and discards
uniform positive scale, as for MotionGroup.Frame: node scale is ignored. PCS
positions and transform offsets remain physical mm. Non-uniform or non-positive
scale on WorkObject or any ancestor refuses PCS moves and reads with `16#8010`
and the named Problems diagnostic `motion-work-object-non-uniform-scale`.
A WorkObject removed or detached at runtime also refuses PCS with `16#8010`
and `motion-work-object-removed`; a set transform does not mask an invalid
authored WorkObject. The table below assumes a valid, attached WorkObject.

| WorkObject | Transform set | PCS frame | PCS accepted |
| --- | --- | --- | --- |
| Empty | No | None | No, `16#8010` |
| Empty | Yes | `MCS * Transform` | Yes |
| Set | No | `Rigid(World(WorkObject))` | Yes |
| Set | Yes | `Rigid(World(WorkObject)) * Transform` | Yes |

`MC_SetCoordinateTransform(AxesGroup, Execute, Transform)` takes exactly
`ARRAY[0..5] OF LREAL`: XYZ in mm and Euler XYZ in degrees. A rising Execute
replaces the previous offset; finite values are required. Outputs are Done, Busy,
Error and ErrorID. The offset is local to WorkObject, or to MCS when WorkObject is
empty. A zero offset still establishes PCS. The block is allowed while a move is
active or buffered. It changes commands accepted after Done; already accepted
targets, including buffered targets and blend geometry, retain their MCS poses.
Commands use acceptance in call order within the scan. A transform call before a
move in the same scan supplies the new offset to that move; a move called before
the transform keeps the previous offset. The FB observes Done on the next call.
The offset is cleared on PLC deploy and PLC reset, and preserved by
MC_GroupDisable and MC_GroupReset. A normal PLC stop preserves it. DES snapshots
retain the offset. WorkObject reference edits take effect on the next deploy;
moving the referenced node or robot base affects the next accepted target and
subsequent reads. WorkObject is optional; existing MCS programs keep their behaviour.

After setting the group's WorkObject with the reference picker, a program can
command and read the same PCS array:

```iecst
PROGRAM Main
VAR
    arm : AXES_GROUP_REF;
    en : MC_GroupEnable;
    tf : MC_SetCoordinateTransform;
    move : MC_MoveLinearAbsolute;
    read : MC_GroupReadPosition;
    offset, target : ARRAY[0..5] OF LREAL;
END_VAR
VAR_EXTERNAL Enable, SetOffset, Start : BOOL; END_VAR
en(AxesGroup := arm, Execute := Enable);
tf(AxesGroup := arm, Execute := SetOffset, Transform := offset);
move(AxesGroup := arm, Execute := en.Done AND tf.Done AND Start,
     Position := target, CoordSystem := MC_COORD_SYSTEM.PCS);
read(AxesGroup := arm, Enable := TRUE, CoordSystem := MC_COORD_SYSTEM.PCS);
END_PROGRAM
```

Bind MotionGroup.Variable to `arm`; set `target` to the desired work-object pose
and `offset` to the process offset. Hold SetOffset until tf.Done, then raise Start.
Without a tracking frame, Cartesian groups accept ACS/MCS only: PCS moves and reads return `16#8010`,
and MC_SetCoordinateTransform returns `16#8004`. WorkObject and this FB apply to
Robot groups.

### Coordinate systems WCS and pose convention

Development gate `plc.motion.coordSystems` (plan-2459 Phase 4b). Without the gate the
three fields behave like their defaults: `WCS` answers `16#8010`, every pose is
`YUpEulerXYZ` and MotionTarget publishes in PCS.

**WCS (Robot groups only).** `CoordSystem := MC_COORD_SYSTEM.WCS` (2) is accepted by
`MC_MoveLinearAbsolute`, `MC_MoveDirectAbsolute` and both group position reads:
`Pose_MCS = inverse(World(MCS)) * Rigid(World(WorldFrame)) * Pose_WCS`. With
`WorldFrame` empty, WCS equals MCS and there is no error. The frame follows the
WorkObject rules: the rigid part of the world pose is read at command acceptance,
non-uniform or non-positive scale on the node or an ancestor and a removed or
detached frame answer `16#8010` with a Problems entry
(`motion-world-frame-non-uniform-scale`, `motion-world-frame-removed`). There is no
runtime transform for WCS (`MC_SetCoordinateTransform` applies to PCS only).
Cartesian groups, `FCS` and `TCS` keep `16#8010`. With a rail, MCS is F0 and the
rail value (index 6, mm) is never converted.

**PoseConvention.** Every Cartesian ST pose of a Robot group (move inputs,
`MC_SetCoordinateTransform.Transform`, `MC_GroupReadPosition` /
`MC_GroupReadActualPosition` outputs and MotionTarget publication) uses the group's
convention, in every system (MCS, WCS, PCS):

| Value | Numbers | Frame |
| --- | --- | --- |
| `YUpEulerXYZ` (default) | X, Y, Z mm; Euler X, Y, Z degrees, R = Rx·Ry·Rz | robot-local glTF frame, Y up (as before) |
| `ZUpEulerZYX` | X, Y, Z mm; A, B, C degrees, R = Rz(A)·Ry(B)·Rx(C) | axes of the robot program export (plan-2408): t' = M t, R' = M R M, M = diag(-1, -1, 1) |

A point in `ZUpEulerZYX` carries the same numbers as the same point in the exported
KUKA program (the common export pose of every vendor). At B = ±90° (gimbal) the
conversion sets C = 0 and A carries the rotation about Z. ACS joint values are never
converted. The conversion lives in exactly one module,
`src/core/engine/rv-robot-pose-convention.ts`, and is applied at the program boundary
(`rv-plc-motion-fbs.ts`, MotionTarget publication); the motion kernel itself always
computes in MCS with the `YUpEulerXYZ` pose.

### MotionFrame and MC_TrackFrame (Cartesian and robot groups)

`MotionFrame` is an authorable component in the lazy commercial PLC feature. Its
`Source` is a node reference by full NodeId address, including nested placements;
empty means its own node. Names and paths never substitute for a missing address.
`OffsetPos` is a local Unity-axis vector in physical mm (finite, each coordinate
within ±100000); `OffsetRot` is a finite Unity Euler vector in degrees. The schema
converts these once to runtime axes and a quaternion. Uniform positive scale is
ignored for the frame's orientation and offset; mirrors, anisotropy and shear
refuse the source. Placement transforms are sampled when the frame is read.

`Name` identifies the frame handle. Empty derives the normalized node name without
writing the document. An explicit name must be an ST identifier, unique across the
document, case insensitive. The inspector validates it while typing. The Source
picker supports node drag and shows the resolution state. Pending placement loads
wait in the registry's pending queue (node-identity 8): a pending source becomes a
Problems error only with the registry's orphan verdict (no placement pending any more,
or its placement failed), never at the component's `onSceneReady`, which is the
loader's late-init pass and runs before the placements materialise. Missing sources
appear as errors, deactivated sources as info. Findings clear when the source resolves
again. The loader initialises a model outside the rendered scene and adds it
afterwards, so "source outside the scene" is only checked for a frame that is itself
in the scene (plan-2669 P5b, LOP #849: no I4 `motion-frame-source-missing` at load).
The resolver never starts tracking automatically.

`MotionTarget.Frame` optionally references a MotionFrame. Empty preserves existing
WorkObject publication. The field persists through save/reopen; edits and undo
are evaluated at the next publication. A Cartesian or robot point with a Frame binding
publishes six values relative to Source * Offset, exactly once. Use that array
with `CoordSystem := PCS` and the same active frame. A different active frame
refuses the command; buffered commands validate their frame again at activation.
Whole-array and standard grid element copies retain the declared point origin.
Use separate move FB instances for arrays bound to different frames; ambiguous
origins are refused. After a Source/offset edit, newly published point coordinates
are refused until a new Execute accepts that frame configuration.

`FRAME_REF` binds MotionFrame.Name in the program's document occurrence.
`MC_TrackFrame` is a **realvirtual dialect**, for Cartesian X/Y/Z and six-joint robot groups in
continuous simulation with the protected profile provider. For example:

```iecst
PROGRAM FrameContract
VAR
  group : AXES_GROUP_REF;
  bar : FRAME_REF;
  track : MC_TrackFrame;
  move : MC_MoveLinearAbsolute;
  target : ARRAY[0..5] OF LREAL;
  follow : BOOL := TRUE;
END_VAR
track(AxesGroup := group, Frame := bar, Execute := follow);
move(AxesGroup := group, Execute := track.Busy, Position := target,
     CoordSystem := MC_COORD_SYSTEM.PCS, Velocity := 100);
END_PROGRAM
```

Defining a frame starts no motion. The first PCS PTP or LIN move starts gear-in;
the PCS move waits through SyncIn and binds its line only at full coupling (g=1).
At gear-in start and at g=1 the effective frame becomes Source * Offset, while
the current TCP is expressed again in that PCS. Both rebases preserve the TCP;
no relative line runs at either instant. The ramp lag becomes the initial PCS
offset. The subsequent line ends at Source * Offset * target and is transformed
each motion tick. Coupling uses source velocity, rotation and the TCP lever arm.
Falling Execute or GroupStop
brakes the PCS segment and ramps the coupling out; the group then stands in MCS.
An MCS move issued during Tracking also ends the coupling through SyncOut; its
ordinary MCS profile starts after gear-out completes.
For robots, the shared frame track transforms the PCS pose each tick and solves
IK from the last commanded joints. Joint limits, singularity proximity and
configuration jumps are checked before output. Each joint's V/A/J remains bounded
even when IgnoreJointDynamicsOnLin is enabled.

**Rail as the 7th axis while tracking (plan-2669 P3).** A Robot group with a rail (E1)
tracks a frame with the rail as its seventh axis, in every build and without a switch.
The standard strategy is `projection`: E1 goes to the projection of the required TCP
onto the rail (relative to the arm posture at Execute), limited by the rail V/A/J, and
the six joints solve the rest. The alternative `redundancy` (E1 chosen per tick inside
the V/A/J-reachable window by a cost function: braking-aware tracking of that
projection, hard stroke with a soft end margin, rail jerk, arm joint velocity) is a
development switch only: in a Vite development session with the release gate
`robot.frameRail` (stage `development`) set
`localStorage.setItem('robot.frameRail', 'redundancy')` before the rising Execute; the
value is read once per Execute and kept by the running track. Any other value, a closed
gate or a production build select projection. Both keep all seven axes inside the shared
joint V/A/J, IK residual, following and stopping reserve checks. Rail tracking is
defined at standstill (`16#8008` during a group profile, `16#8021` while E1 moves on its
own single-axis command). A rail group's first PCS move takes six values with the
constant `ExternalAxisMode := MC_EXTERNAL_AXIS_MODE.Auto`; `MC_GroupReadPosition` binds a
seven-value array.

Cartesian tracking requires the drive-derived MCS origin and axes to coincide
with glTF world. An offset or rotated base is refused with `16#8020`
(`FRAME_CARTESIAN_ALIGNMENT`). The check uses the axis position consumers,
including MotionAxis Sign/Offset, follower Scale/Offset and drive home geometry.
Each physical drive chain is checked at its last controlled node; signal-only
axes use world coordinates. A separate Cartesian group base frame is deferred
to a follow-up.

| Parameter | Type / unit | Default |
| --- | --- | --- |
| Execute | BOOL | FALSE |
| AxesGroup / Frame | AXES_GROUP_REF / FRAME_REF | required handles |
| MaxLinVelocity / MaxLinAcceleration / MaxLinJerk | LREAL mm/s, mm/s², mm/s³ | 1000 / 2000 / 20000 |
| MaxAngVelocity / MaxAngAcceleration / MaxAngJerk | LREAL deg/s, deg/s², deg/s³ | 180 / 720 / 7200 |
| PosTolerance / RotTolerance | LREAL mm / deg | 1 / 0.5 |

All limits must be finite and greater than zero; constant expressions are checked
by the compiler and variable values are validated at runtime.
The motion tick must also satisfy `4 * MaxAngVelocity * dt < 90` degrees
(`dt` in seconds). An incompatible limit is refused on the motion tick with
`16#8004`; choose a lower angular limit or a shorter motion period.
Outputs are BOOL `Busy`, `Active`, `InSync`, `CommandAborted`, `Error`, and WORD
`ErrorID` (default 0).

| State | Busy | Active | InSync |
| --- | --- | --- | --- |
| PcsInactive | FALSE | FALSE | FALSE |
| PcsDefined | TRUE | FALSE | FALSE |
| SyncIn | TRUE | TRUE | FALSE |
| Tracking | TRUE | TRUE | TRUE |
| SyncOut | TRUE | TRUE | FALSE |
| Error | FALSE | FALSE | FALSE |

A pending source waits Busy in PcsInactive. Pending after scene-ready, missing,
disabled, non-rigid or jumping sources latch Error; recovery requires GroupReset
and a new Execute edge. A later source resolution never starts motion by itself.
Frame replacement and Frame/Belt replacement during SyncIn/Tracking/SyncOut set
Error and CommandAborted on the new block; the old owner continues. PcsDefined
allows replacement. Belt-to-Belt replacement retains its existing policy.
New PCS moves during SyncOut are refused. Only one dynamic PCS exists per group.
Authored Source/offset edits are sampled by the next Execute; a running binding
keeps its accepted configuration. Measured sources receive one tick of twist
extrapolation; same-runtime group sources use setpoints published in the current
tick under local authority, with leaders before followers. Robot prediction also
requires the leader's robot claim and a valid six-joint FK, including for a gripped
MU. If no prediction can be applied (including a seven-axis leader), measured
pose plus one-tick extrapolation remains active.
The source is sampled once per motion tick and shared by ordering, prediction and tracking.
Dependency cycles are errors. No double extrapolation occurs.

Every candidate TCP pose is checked for linear/angular V/A/J and stopping room
before publication. Error braking retains the last valid position, velocity and
acceleration. Tracking additionally checks PosTolerance/RotTolerance against the
commanded Cartesian pose (orientation is virtual for an XYZ group). For a robot,
the measurement is independent FK of the commanded joints, in physical mm and
degrees. Gear-in/out omit following tolerances; numerical IK residuals are checked
in every phase with fixed tolerances of 0.001 mm and 0.001 degrees, independent
of PosTolerance/RotTolerance. Joint stopping reserve is verified before
publication; a fault brakes from the last valid joints with their velocity and
acceleration. Dynamic, pending and faulted frame states refuse DES
snapshots; scan rollback independently discards uncommitted frame requests.

| ErrorID | MC_TrackFrame meaning |
| --- | --- |
| 16#8003 | Insufficient axis/joint stopping reserve |
| 16#8004 | Invalid limit, including an angular sampling threshold of 90 degrees or more |
| 16#8015 | Source missing |
| 16#8016 | Source deactivated |
| 16#8017 | Source still pending after scene-ready |
| 16#8018 | Source jump (twist exceeds 4 times MaxLin/AngVelocity) |
| 16#8019 | Commanded TCP or joint V/A/J exceeded |
| 16#801A | Following tolerance exceeded |
| 16#801B | Frame replacement or target/frame compatibility refused |
| 16#801C | Source dependency cycle |
| 16#801D | Tracking IK unsolvable, joint limit, singularity proximity or configuration jump (FRAME_IK_LIMIT) |
| 16#801E | Source matrix or configuration is not usable as a rigid frame |
| 16#801F | PCS motion received during SyncOut |
| 16#8020 | Cartesian drive-derived MCS origin or axes are not aligned with glTF world (FRAME_CARTESIAN_ALIGNMENT) |

**Portability (A8).** CODESYS `MC_SetDynCoordTransform` is the corresponding
dynamic-coordinate-transform concept; Beckhoff `MC_TrackConveyorBelt` supplies
the conveyor tracking concept. MC_TrackFrame's name, parameters and lifecycle
are realvirtual extensions, so translate them using the target controller's
coordinate and synchronisation functions. With a linear encoder and a latched
object detection, the portable position formula is
`P_world = T_belt_origin * Tx(encoder_now - encoder_latched) * T_object * P_pcs`.
The encoder and latch must use the same physical mm convention and timestamp;
use the controller's synchronisation ramp when coupling in or out.

### Robot groups

For the virtual PLC set `Kind = Robot`, choose the owning `Program` and its `AXES_GROUP_REF`
under `Variable`, and bind `Kinematics` to the `RobotIK` or its mount. The group always derives
`J1`..`Jn` in `RobotIK.Axis` order and adds `E1` for a linked `ExternalAxis`. The joint chain
must be rotary. Problems confirms the result with `axes-derived`. Declare matching `AXIS_REF`
variables (`j1`..`jn`, `e1`, case insensitive) only for handles the program needs.

**Fixing `robot-legacy-form`.** Any `Axes` entry or `MotionAxis` child blocks deployment.
Remove those entries and children. Set the intended initial joint angles on each drive's
`StartPosition` and the dynamics on the drives. For a 1:1 signal mapping, copy the starting
setpoint directly. Keep followers and signals needed for external writes. Redeploy the PLC.

At `MC_GroupEnable` the group takes the actual drive positions and claims the axes. A running
`IKPath` on these drives pauses. A conflicting owner prevents enable (`16#8005`). The group
uses internal setpoints. DES snapshots support PTP, LIN, braking and the optional rail.
A joint's `Drive_FollowPosition` suspends local writes during ownership. After `MC_GroupDisable`
it holds the actual pose until a new accepted `Position` write, even if the value is unchanged.
Other conflicting drive behaviours and physics-owned drives block deployment.

**External PLC, HIL or ctrlX.** Omit the MotionGroup. Bind each joint's
`Drive_FollowPosition.Position` to a PLCOutputFloat and route feedback to PLC inputs.

```iecst
PROGRAM Pick
VAR
  arm : AXES_GROUP_REF;
  enable : MC_GroupEnable;
  toPick : MC_MoveDirectAbsolute;
  lift : MC_MoveLinearAbsolute;
END_VAR
VAR_EXTERNAL Start : BOOL; END_VAR
  (* Pose = X, Y, Z in mm, then Euler X, Y, Z in degrees (see below). *)
  toPick.Position[0] := 300.0;  toPick.Position[1] := -250.0; toPick.Position[2] := 400.0;
  toPick.Position[3] := 180.0;  toPick.Position[4] := 0.0;    toPick.Position[5] := 90.0;
  lift.Position[0] := 300.0;    lift.Position[1] := -250.0;   lift.Position[2] := 500.0;
  lift.Position[3] := 180.0;    lift.Position[4] := 0.0;      lift.Position[5] := 90.0;
  enable(AxesGroup := arm, Execute := TRUE);
  toPick(AxesGroup := arm, Execute := enable.Done AND Start, CoordSystem := MC_COORD_SYSTEM.MCS);
  lift(AxesGroup := arm, Execute := toPick.Done);
END_PROGRAM
```

**Pose contract (`MCS`).** `Position[0..2]` is the local position X, Y, Z in **mm** and `Position[3..5]` the
local rotation as Euler angles X, Y, Z in **degrees** (order XYZ) that a node directly below the
`RobotIK` node would show in the inspector when it sits on the tool point (the inspector shows
metres; multiply by 1000). The reference is the `RobotIK` node, so moving, turning or uniformly
scaling the robot base does not change the numbers. `ACS` takes the joint values J1..Jn in degrees.
For `MC_MoveLinearAbsolute` with `ACS` the joint target is converted to a pose by forward
kinematics and then approached on a straight line.

Limits: the solution **nearest to the current joint position** is always used (no configuration
or turn data); rotary axes only; `OrientationMode` only `mcLinear` (0, shortest rotation, linear
in the path); transitions only as described in "Transition blending". A linear move is checked on activation in samples at most 10 mm and
2° apart (at most 2000, so at most 20 m); an unsolvable sample gives `16#800F` without moving, and
a joint jump of more than 30° per step at run time stops with `16#800F` and `GroupErrorStop`
(recover with `MC_GroupReset`). The tool rotation is limited by `AngularVelocity`.

A DES snapshot of a running motion continues the move bit-identically after the restore,
robot moves included (the IK solver must be loaded when a robot group holds its robot). It
is refused with a named reason while a task still brakes after its program or group was removed,
when a profile was planned before the DES run started observing it, when a robot lock cannot be restored
(`plc-motion-robot-claim`; with a limited IK solver budget a scene that has a PLC robot group and an IK path is refused as `plc-motion-robot-claim-mixed`) and when the snapshot was taken with the other profile path
(smooth-motion core against trapezoid fallback). Other limits: no homing, synchronisation
FBs, ContinuousUpdate, direction-specific power permits, `CommandAccepted`/`CommandID`, other
coordinate systems than `ACS`/`MCS`/`PCS`; transitions only with `mcTMCornerDistance`. Done means profile completion at the
terminal set-point, with no hardware settling/following-error monitor.

Maintainers with access to the private repository can also consult the full per-port
PLCopen binding table in `realvirtual-WebViewer-Private~/doc-virtual-plc.md`.

#### External axis (robot on a rail)

Link the rail drive to the group's `RobotIK` with `ExternalAxis`. The group derives `E1`
in millimetres after the joints. For external control, bind the rail drive's
`Drive_FollowPosition.Position` to its setpoint signal without a group.
The six robot joints remain rotary. Use `Position : ARRAY[0..6] OF LREAL` for
`MC_MoveDirectAbsolute` and `MC_MoveLinearAbsolute`: indices 0..5 hold the pose in MCS
or joint angles in ACS; index 6 is the rail value in mm. With E1, the MCS pose is in
the fixed frame of the robot base at rail value 0, including while the rail moves.

Both move blocks take `ExternalAxisMode : MC_EXTERNAL_AXIS_MODE`:
`MC_EXTERNAL_AXIS_MODE.Fixed` (0, default) uses the supplied rail value;
`MC_EXTERNAL_AXIS_MODE.Auto` (1) chooses the target rail value once when the command
becomes active. Auto requires MCS and spherical wrist or UR geometry. A six-value
position is accepted only when the mode is statically bound to the constant Auto;
a variable mode requires seven values. A seven-value position or Auto without E1,
Auto in ACS, or a six-value position in Fixed returns `16#8004`.

Limits apply separately in each channel's unit: joint angles in degrees and E1 in mm.
E1 uses the rail drive's `LowerLimit` and `UpperLimit`, and its `TargetSpeed` must be
positive. Rail acceleration is limited by `Acceleration` only with `UseAcceleration`;
jerk is limited by `Jerk` only with `UseAcceleration`, `SmoothAcceleration` and `Jerk > 0`.
These drive settings are copied on deploy. An out-of-range rail target or path point
returns `16#8011`; Auto finding no rail value returns `16#8012`.

`MC_GroupReadPosition` (alias `MC_GroupReadActualPosition`) returns seven values for
this group. Bind `Position` to `ARRAY[0..6] OF LREAL`; index 6 is E1 in mm in both ACS
and MCS. Transition blending (`mcTMCornerDistance`) works with E1 like on a six-axis
group, for LIN-LIN, LIN-PTP, PTP-LIN and PTP-PTP corners: the rail is the seventh
channel of the corner. On a LIN-LIN corner it runs on the same curve parameter as the
TCP curve in F0, so the rail position and speed pass through the zone without a step;
on a mixed or PTP corner it is a channel of the joint curve (in mm, like a joint). The
rail keeps its own speed, acceleration and jerk inside the zone. A single E1 move and a
refused corner keep the unblended profile. A pure rotation or a pure rail LIN has no
corner. DES snapshots include the rail position and active rail motion.

Bind the group's Program to this PLCProgram and Variable to `group`. The target
must be reachable with the configured robot and rail limits. Raise `Start` after enabling
and hold it until completion; release it before requesting another move.

```iecst
PROGRAM RailPositioning
VAR
  group : AXES_GROUP_REF;
  enable : MC_GroupEnable;
  move : MC_MoveDirectAbsolute;
  Position : ARRAY[0..6] OF LREAL;
END_VAR
VAR_EXTERNAL Start : BOOL; END_VAR
Position[0] := 300.0;
Position[1] := -250.0;
Position[2] := 400.0;
Position[3] := 180.0;
Position[4] := 0.0;
Position[5] := 90.0;
Position[6] := 500.0;
enable(AxesGroup := group, Execute := TRUE);
move(AxesGroup := group, Execute := enable.Done AND Start,
     Position := Position, CoordSystem := MC_COORD_SYSTEM.MCS,
     ExternalAxisMode := MC_EXTERNAL_AXIS_MODE.Fixed);
END_PROGRAM
```


## Signal Binding

The rules immediately below describe the existing raw-name binding. With the development gate
`signals.placementLocal` active, use the placement rules in
[Placement-local binding](#placement-local-binding-development-preview-plan-2713) for ordinary
externals inside a placed library part.

`VAR_EXTERNAL` declarations bind program variables to SignalStore signals **by name** —
the variable name is the signal name:

```iecst
VAR_EXTERNAL
  SensorInFeed : BOOL;   (* reads the signal "SensorInFeed" *)
  ConveyorStart : BOOL;  (* writes the signal "ConveyorStart" *)
END_VAR
```

Binding is checked at deploy time:

- **Inputs** (externals the program only reads) without a matching signal produce a
  **warning diagnostic** and read `FALSE` / `0` during scans — the most common cause is
  a typo in the variable name.
- **Outputs** (externals the program writes) without a matching signal are
  **auto-registered** under the path `PLC/<name>` — the PLC never writes into the void.

### Placement-local binding (development preview, plan-2713)

This behaviour applies only with `isReleased('signals.placementLocal')`; the release gate is
at stage `development`. With it inactive, names, bindings and Problems keep their existing
behaviour. The `Global` field and `@local` pragma are always read and saved losslessly, but
their placement-local semantics apply only with the gate active.

Put a PLC program and its authored signal `Start` inside a library part. When the part is
placed as Station1 and Station2, the same source binds `Start` to `Station1.Start` and
`Station2.Start` respectively. A shared plant interface must be explicit:

```iecst
VAR_EXTERNAL
  Start  : BOOL;
  NotAus : BOOL; (* @signal: Linie.NotAus *)
  Flow_Run : BOOL; (* @local: Flow.Run *)
END_VAR
```

In Station1 the bindings are `Station1.Start`, `Linie.NotAus` and `Station1.Flow.Run`.
In Station2 only the local bindings change to `Station2.Start` and `Station2.Flow.Run`.
The source does not contain the placement prefix.

**Binding order (F3/F3a).** The Private PLC feature resolves each binding once, using the
program node's placement context, and reuses the runtime key at every read, write and
registration. Core supplies the generic placement classification and naming helpers; no
ST-specific resolver belongs in Core.

| First applicable case | Runtime key / handling |
|---|---|
| System input: `RV_FirstScan`, `RV_SimulationMode`, or any key in `systemInputs` | Always raw system key; never placement-prefixed |
| GVL / `VAR_GLOBAL`, including arrays (`origin === 'global'`, `PLC/GVL/`) | Existing plant-wide raw key; registration and access match |
| `AT %M` internal memory | Existing internal, per-program handling; not placement-scoped |
| Ordinary external with `@signal: X` | Explicit global runtime key `X`, as written |
| Ordinary external with `@local: A.B` | Local target only; in scope `P`, `P.A.B`, with no global fallback |
| Ordinary external without a pragma inside placement `P` | Local `P.Name` only, with no global fallback |
| Ordinary external without a pragma outside a placement | Raw `Name`, as before |

`AT %I` and `AT %Q` follow the ordinary external rows, including pragmas. Their written
addresses remain syntax/direction metadata and never become binding keys or CONNECT
addresses. The exceptions for system inputs, GVL and `%M` apply before ordinary external
scoping; a placement prefix must not leak into their registration or access.

**`@local` for names containing dots.** `Flow_Run` is a valid ST identifier;
`(* @local: Flow.Run *)` binds it to the full local name `Flow.Run` within its placement.
It is not the global `@signal: Flow.Run` binding. Use one variable per pragma declaration.
`@local` and `@signal` on the same declaration are rejected, and `@local` is not allowed
on `VAR_TEMP`. A missing local target never falls back to either a raw global name or a
normalized ST identifier.

**Binding failures.** A missing local signal is a named binding error
`plc-bind-local-missing`. For example, a read of `Start` in Station2 requires
`Station2.Start`, even if a global `Start` exists. Create the local signal, correct the
declaration, or explicitly select the intended plant interface with `@signal`. This replaces
the raw-name missing-input warning for those local bindings. Outputs the runner creates
automatically inside a placement use the scoped runtime name and `Generated: true`.
`plc.status` shows each variable's resolved name and binding kind; use the program node
address when its name is ambiguous.

**Registration versus access.** An authored signal's `Global` field (boolean, default
`false`) exempts its registration from the placement prefix. It does not make an unqualified
ST external bind globally: use `@signal` at the declaration. An authored leading `/`
also selects a global runtime key without the slash. Scripts and operator panels use
`/X` for global access and `X` for their own placement's signal.
See the complete [name matrix](doc-signal-architecture.md#24-the-symbol-is-the-key--local-name-vs-runtime-name).

**P1 scope changes and Problems.** Changing `Global` via Inspector, command or Undo/Redo
changes the saved field, while the registered runtime name stays until reload.
`signal-scope-changed` warns immediately with the current and next names
("Signal name changes on reload — check bindings"). There is no live rename or automatic
ST rewrite in P1. Check ST bindings and CONNECT mappings before reloading.
`placement-signal-scoped` shows the old and new names when CONNECT still carries a raw name
that the model now registers only with a placement prefix.

An integrated placement (`InstanceScope` together with `IntegratedReference`) retains the
same local binding names through integration, saving/loading and restoring the reference.
A plain `InstanceScope` marker alone does not localise authored signals. Refactoring
scope-changing renames, including renaming after integration, belongs to P2.

The same binding keys are used in continuous simulation and DES. `desReadSet()` uses
resolved names and changes its revision when bindings change. Signal usages, including
unsaved ST source, are indexed by the resolved runtime name and program node, so a global
namesake does not gain a local signal's uses. LogicStep-to-ST conversion uses an implicit
local declaration for a valid local ST name, `@local` for a dotted local name, and
`@signal` for foreign or global targets while this gate is active.

### System variables and the connection mode

A few names are **system variables**: they bind like any `VAR_EXTERNAL`, but the value
comes from the viewer instead of a signal, and they are read-only — a program that writes
one fails to deploy.

| Name | Type | Value |
|------|------|-------|
| `RV_SimulationMode` | `BOOL` | `TRUE` while the model is in **Simulation** mode (no PLC connected); `FALSE` in **PLC** mode — set by the Simulation / PLC toggle or when a live interface takes over the model outputs |
| `RV_FirstScan` | `BOOL` | `TRUE` in exactly one scan after every COLD start (Deploy, simulation reset, restart after an error), `FALSE` in all other scans. **Not** `TRUE` after Stop -> Run (WARM). Not a signal: it is never registered in the SignalStore and has no address |

The virtual PLC does not step aside on its own: it scans in both modes. A program that
replaces plant control should read `RV_SimulationMode` and assign nothing while it is
`FALSE`, so it never overwrites what a real PLC writes. An output the program does not assign
during a scan is written back with the value read at scan start, so a real PLC's value stays
in place. This is the ST counterpart of `Active: Disconnected` on a LogicStep root:

```iecst
IF NOT RV_SimulationMode THEN
  Step := 0;           (* PLC mode: the real PLC owns the outputs; restart on return *)
ELSE
  CASE Step OF ... END_CASE;
END_IF;
```

A model **without** a `ConnectionMode` component starts in **Simulation**, so
`RV_SimulationMode` reads `TRUE` there and the programs run. `rv-connection-mode.ts`
resolves `component ? stateFor(parseStartMode(component.StartMode)) : 'Disconnected'`,
`Disconnected` is the Simulation state, and the virtual PLC maps that state to
`RV_SimulationMode = TRUE`. A real PLC still takes over on its first write.

> **Corrected 2026-10-15.** This paragraph previously said the opposite ("starts in PLC
> mode, so `RV_SimulationMode` reads `FALSE`"). That described the behaviour **before**
> plan-539 F15/F15b, when the viewer default was `Connected` for Unity parity and a
> virtual PLC consequently never ran in a plain viewer. Adding a `ConnectionMode` with
> `StartMode: 'Simulation'` is still worth doing — it pins the intent and survives the
> next default change — but it is a documentation argument, not a prerequisite for the
> programs to run.

## Scan Cycle Semantics

One scan per 60 Hz simulation tick, executed in the PRE stage after the interface
adapters have flushed live signal values and before drive physics — outputs take effect
in the same tick. Each scan follows classic PLC process-image semantics:

1. **Input snapshot** — all `VAR_EXTERNAL` values are copied from the SignalStore.
   Signal changes during the scan are invisible to the program.
2. **Scan** — the compiled program runs once, synchronously, from top to bottom.
3. **Output batch** — all written externals are committed through one identified writer
   per program occurrence (`plc:<occurrence address>`). Repeated placements remain separate writers.

Outputs only change at scan boundaries, which makes the execution deterministic.

### COLD and WARM start, start values, first scan

| Event | Start | Program memory (`VAR`) | FB instances | `RV_FirstScan` |
|-------|-------|------------------------|--------------|----------------|
| **Deploy** | COLD | rebuilt, **start values applied** | fresh, FB start inputs applied | `TRUE` in the first scan |
| **Reset** / simulation reset | COLD | rebuilt, start values applied again | back to FB start inputs | `TRUE` in the first scan after it |
| **Run** after an `error` | COLD | fresh sandbox, start values applied | fresh | `TRUE` in the first scan |
| **Stop** -> **Run** | WARM | kept (a changed value stays changed) | kept | stays `FALSE` |

- A variable without a start value begins at `FALSE` / `0`; enums use their explicit
  type default, member valued 0 or first member. Start values apply at a COLD start;
  RETAIN/PERSISTENT are accepted with info and do not preserve values across it.
  VAR_TEMP starts fresh on every scan or invocation.
- `RV_FirstScan` is consumed by the first scan that runs, whether it comes from **Run**,
  **Step** or the simulation tick. A program that binds it runs initialization code exactly
  once per COLD start:

```iecst
PROGRAM Main
VAR_EXTERNAL RV_FirstScan : BOOL; Feed : BOOL; END_VAR
VAR CONSTANT MAXP : INT := 10; END_VAR
VAR
  parts  : INT := 0;               (* start value, applied at every COLD start *)
  starts : INT;                    (* counts COLD starts *)
  tDelay : TON := (PT := T#2s);    (* FB start input *)
  delayEdge : R_TRIG;
END_VAR
  IF RV_FirstScan THEN starts := starts + 1; END_IF;
  tDelay(IN := Feed);              (* PT keeps the start value *)
  delayEdge(CLK := tDelay.Q);
  IF delayEdge.Q AND parts < MAXP THEN parts := parts + 1; END_IF;
END_PROGRAM
```

- FB start inputs are the values of the instance inputs before the first call and again
  after every COLD start. A call that passes `PT` replaces it; later calls without `PT`
  keep the new value (IEC semantics). The watch shows FB inputs as well as outputs, so
  `tDelay.PT` reads `2000` (ms) right after a COLD start.
- `RV_FirstScan` is also listed in the watch while bound. Writing to it is a deploy error
  (`read-only system variable`), like `RV_SimulationMode`.

Run states are `stopped`, `running`, and `error`:

- A scan that exceeds its sandbox deadline, hits the memory limit, or throws a runtime
  error (e.g. division by zero) stops scanning and puts the PLC into the **error**
  state; the message is available as `lastError` and in the editor status chip.
- After an error the sandbox heap is considered poisoned: the next **Run** performs a
  **COLD restart** — the sandbox is disposed and rebuilt with fresh FB states.
- A simulation reset (`simulation-reset`) also COLD-resets the PLC: FB states back to
  initial values, program memory rebuilt, PLC time back to 0.
- **Stop** is WARM: memory and FB states are kept, ordinary external outputs keep their
  last values. Motion tasks brake to standstill as described in the motion lifecycle table.

### What the editor reports

The editor counts compiler errors, warnings and infos separately. RETAIN/PERSISTENT and AT infos do not block deployment. DES findings are separate information markers with a `DES: ` prefix: D1/D2/D5/D6 block DES suitability, D3/D4/D7 are hints. D6 never blocks ordinary ST compilation. The compiler info rows below have no DES prefix.

| Kind / rule | Message |
| --- | --- |
| **Info — RETAIN/PERSISTENT** | `RETAIN/PERSISTENT is accepted but not simulated yet — the variable behaves like VAR (no warm/cold start retention)` |
| **Info — AT** | `AT address %IX0.0 is not used for binding; the variable binds by name` (uses the written address) |
| **D1 — state changes on every scan** | `'<v>' changes on every scan without an edge, timer or step change — never settles in DES. Use R_TRIG, CTU or a timer.` |
| **D2 — waiting inside a scan** | `<WHILE\|REPEAT> loop condition never changes inside the loop — it waits within one scan and never ends in DES. Use a step chain instead.` |
| **D3 — elapsed-time read** | `'<inst>.ET' is only current at event times in DES — compare against a second timer instead.` |
| **D4 — short timer polling** | `timer '<inst>' (PT <n> ms) restarts in a step chain without an input condition — costs about <round(1000/n)> events per second in DES. Wait for a signal level instead.` |
| **D5 — continuous-only block** | `FB '<inst>' (<type>) needs continuous simulation and is not available in DES.` (no built-in block today); for motion without the DES cycle: `D5: PLC motion in DES needs the fixed motion cycle (Core.Cycle), which is not available in this run.` |
| **D6 — analysis incomplete** | `construct not analysed by the DES check (<construct>)` or `DES analysis incomplete (<reason>)` |
| **D7 — MU data without a wake signal** | `<MU_fn> reads MU data, but no signal this program reads can wake it in DES (a change of MU data does not start a scan) - read the MU id or a trigger from a signal.` (one hint per program, at its first `MU_*` call; plan-2476) |

`(* @des: allow *)` suppresses D1/D2 on that statement only; it cannot suppress D3–D7 or runtime limits.

For DES, follow [Writing ST for DES](https://realvirtual.io/doc/web/components/virtual-plc/#writing-st-for-des):
change persistent state only on an edge, timer completion or step change; use timer FBs
for time, wait between scans and hold commands until feedback arrives. A timer's `Q` is
a level; the example above counts its rising edge once. `(* @des: allow *)` on a
statement's line suppresses D1/D2 only when you know it settles. Here, "batch" means
a `setMany` write is seen as its end state. The editor already reports these findings;
DES programs scan on input changes, timer deadlines and settling wakes. User-FB persistent
state participates in settling; FUNCTION locals do not. MC FBs run on the DES motion cycle
(see *PLCopen Motion*).
The DES check covers D1–D7: D1/D2/D5/D6 block suitability; D3/D4/D7 are hints.
D6 reports an unanalysed construct or incomplete analysis (budget/expansion/walker failure)
without preventing ordinary ST compilation. VAR_TEMP is excluded from persistent settling;
FB input member writes are tracked, CASE ranges are step guards, and D2 ignores condition
updates made unreachable by an unconditional CONTINUE.
The DES checker uses the same integer register arithmetic and storage normalization as continuous scans, including constant folding and step guards: an INT step expression that wraps back to its current step is not a step change. Each bit is tracked separately: `w.3 := TRUE` is idempotent, while `w.3 := NOT w.3` triggers D1 without a guard. Whole-word reads include bit dependencies. Both modes use the same normalized external values and 64-bit runtime errors.

See [Continuous simulation and DES](#continuous-simulation-and-des) for the complete construct comparison.

## Persistence

The program lives in the scene as a `PLCProgram` component (fields `Active`,
`Language`, `Name`, `Code`, `Order`) on its node:

- Edits persist as scene ops (debounced), so program changes are **undo/redo-capable**
  and autosaved with the scene draft.

## Several programs

A scene can hold several `PLCProgram` nodes — one program per functional unit, like
the blocks a real PLC calls one after another in its main cycle:

- every program has its own memory, function blocks, run state and error; stopping or
  breaking one leaves the others running;
- all running programs scan in the **same tick**, in ascending `Order` (ties by node
  path), so a later program sees what an earlier one wrote in that tick;
- programs exchange data only through signals. An output written by more than one
  program is reported (console, `web_query("plc.status", {}).conflicts`) — on a real PLC the last
  writer would win silently;
- the editor works on one program at a time: the list button in its header shows all
  programs in scan order with state and scan time and switches between them. Deploy,
  Run, Stop, Step, Reset and the online view act on the program shown;
- the PLC commands take an optional `program` (name or path); without it they address the
  program shown in the editor. `web_query("plc.status", {})` also lists all programs.

## Converting LogicStep sequences

LogicStep sequences that only exchange PLC signals can be converted into ST — one program per
sequence
(`convertLogicStepsToSt`, private `src/plc/logicstep-to-st.ts`):

- every `SerialContainer` becomes a step chain — a `CASE` over an `INT` step counter, one
  entry per original step with the step name as a comment; a `ParallelContainer` that is
  the only child of a sequence becomes one chain per branch;
- `SetSignalBool` → assignment, `WaitForSignalBool` → `IF` (rising / falling edges sample
  the signal when the step starts), `Delay` → one `TON` per step, `JumpOnSignal` → a jump
  of the step counter;
- per scan a chain passes every step that finishes immediately until one has to wait, and
  restarts at step 0 after its last step — the same order of events as the LogicStep
  engine (timing within a tick; a delay can end one 60 Hz tick earlier or later);
- every chain obeys `RV_SimulationMode` (writes nothing in PLC mode, restarts on return);
- signal names that are no ST identifiers (TIA tags like `FG01_P_Camera.bTrigger`) are
  bound through the `@signal` pragma;
- `DriveTo` needs a mapping to a command signal plus a feedback signal — a PLC moves a
  drive through a valve or a drive interface, never directly. Other step types are
  reported, never guessed.

The Laser Welding Assembly Station V1
(`projects/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation.glb` in Private,
deployed under `projects/laser-welding/`) was converted this way once (the private converter is archived;
the committed GLB is the source and is edited in the editor or via MCP since): 11 sequences became 11 programs
(Modes with its 11 parallel chains, Transport, both lifts, buffer, entry, five stations; 57 to
551 lines each), and a whole-station scan takes well under 1 ms.

## Security

Programs execute inside a QuickJS-WASM sandbox, never in the host JavaScript context:

- **Whitelist host bridge** — the sandbox can only exchange signal values and call the
  host-side function blocks. There is no `fetch`, no DOM, no timers, no host globals.
- **Execution deadlines** — every evaluation has a hard interrupt deadline (200 ms per
  scan, 500 ms for program load; runner defaults), so endless loops cannot freeze the viewer. The deadline
  is wall-clock time, so it leaves room for a browser pause during a scan; a whole station
  program typically scans in under 1 ms.
- **Memory limit** — the guest heap is capped (32 MB default); allocation bombs abort
  the scan.
- After a deadline or memory abort the sandbox is disposed and rebuilt — a poisoned
  heap is never reused.
- An `Active` program in a loaded model starts automatically (see Persistence above).
  It runs inside the same sandbox limits; plant control crosses signals, while MC calls
  remain inside the owning PLC's motion task.

## MCP commands

With the MCP bridge connected, these `plc.*` commands author, inspect and control the PLC (see
[webviewer.mcp.md](webviewer.mcp.md)):

| Command call | Purpose |
|------|---------|
| `web_execute("plc.ensureProgram", {code, name?})` | Create the first PLCProgram with its source in one undo step; opening/loading writes nothing |
| `web_query("plc.status", {})` | Run state, scan time (ms), last error, and online watch values |
| `web_execute("plc.deploy", {code, program})` | Compile + COLD-load an ST program (`code`), returns diagnostics |
| `web_execute("plc.run", {program})` | Start cyclic scanning (COLD restart after an error state) |
| `web_execute("plc.stop", {program})` | Stop scanning (WARM — memory and FB states kept) |

In builds without the PLC runtime, runtime commands return `"PLC not available in this build"`; `plc.ensureProgram` returns `unavailable`.

Opening the PLC editor and loading a model do not change the document. A new program stays in the editor buffer until the first source save or deploy persistence creates its PLCProgram node, including the source, in one undo step. Pending source saves are bound to their original document.
