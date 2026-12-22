# Operator panel (WebOperatorPanel)

> Dotted names like `editor.setField(…)` / `sim.playPause` are registry commands: run them with
> `web_execute(command="<id>", args={…})` (or `web_batch`). Their old alias tools are not in tools/list.

An operator panel is a window of IEC control-box devices — illuminated push buttons,
two-position selector switches, emergency stops, title-bar chips and a
status line — described entirely as **JSON data** in a `WebOperatorPanel` component on
any node of the model. No code: the viewer opens one window per component (main model and
placements), buttons write PLC **inputs**, lamps show PLC **outputs**, and the panel travels
with the GLB. Behaviour stays in the PLC / logic; the panel only writes its input signals and
shows signal states.

Every panel carries one chip of its own at the top: **SIM** or **PLC**, the connection mode.
It is also the switch: a click runs `sim.setConnectionMode`, exactly like the toggle in the top
bar, while an interface is connected or the model is in PLC mode and the simulation runs.
Otherwise it is a display and its tooltip says why. Nothing in the JSON configures it.

## Build one (MCP, as an AI would)

1. `web_signal_list` — the signal NAMES the panel will read and write (inputs for buttons,
   selectors, E-stops; outputs for lamps and status rules). Every name must exist.
2. `web_editor_open` — open the document in the asset editor (`source=library`).
3. `editor.createEmpty(name="OperatorPanel")` — a dedicated node (any node works).
4. `editor.addComponent(path="OperatorPanel", type="WebOperatorPanel")`
5. `editor.setField(path="OperatorPanel", componentType="WebOperatorPanel",
   fieldName="Config", valueJson=<the config as a JSON STRING>)` — `valueJson` is parsed as
   JSON, so pass the config **string-encoded** (`"{\"version\":1,…}"`, i.e.
   `JSON.stringify(JSON.stringify(config))`). A raw object is tolerated, but the string is the
   stored form. Optional fields include `Title`, `Dock`, `StartCollapsed`, `Placement`, `Area` and `ShowOn`.
6. Check: the window appears at once; a config problem shows in the window, in the
   Problems panel and in `web_component_get(path, "WebOperatorPanel")`. Fix and set again.
7. `web_editor_save` — stored in the GLB; after a reload the window is back.
8. After saving, read back with `web_component_get(path, 'WebOperatorPanel')` and
   `web_query` for `problems.list`: `Config` must be non-empty and panel problems
   must be empty. Reload the saved asset and repeat both checks before declaring
   the panel finished; an `editor.setField` success alone does not verify persistence.

## Component fields

| Field | Type | Default | Meaning |
|---|---|---|---|
| `Title` | string | "" | Window title; empty = `title` of the config |
| `Config` | string | "" | The panel JSON below |
| `Dock` | top-left / top-right / bottom-left / bottom-right | top-left | Corner the window first appears in when the config has no `position`; panels in one corner stack |
| `StartCollapsed` | bool | false | Start collapsed to the title bar (the E-stop stays reachable) |
| `Placement` | Window / Floating | Window | Use the window or floating devices |
| `Area` | bottom-left / bottom-right / middle-left / middle-right | bottom-right | Floating controls stack by area |
| `ShowOn` | All / Desktop / Mobile | All | Other devices start no controller |

### Mobile controls

Use `editor.setField` for panel fields. Give each panel its own PLC inputs and combine
them in the controller. Change document presentation with
`sceneSettings.patch {"fields":{"ViewerUi":"DesktopOnly","StartSound":"On"}}`.
Both fields apply immediately. A user's sound choice wins and audio needs a gesture.
`Always` keeps the interface visible. `Never` hides it everywhere without an exit control.
The development gate `hmi.gameView` controls both commands for these fields. When closed,
the viewer preserves their values, shows all panels as windows and ignores document presentation.

### Zooming the window (viewer convenience)

Whoever looks at the window can zoom it: drag the bottom corner (or the left/right edge) and
the whole content - buttons, lamps, labels, counters - scales with the window width, aspect
ratio kept, between 0.8x and 2.5x (and never larger than the browser window). A double-click
on the corner resets to 1x. The zoom is remembered per viewer in browser storage under the
panel `id` and is NOT part of the document: nothing in `Config` changes, nothing is saved,
undo does not see it. `width` stays the window width at 1x. A panel with `"resizable": true`
keeps its own free resize handles instead.

## Config schema (version 1)

```text
{
  "version": 1,                 required, always 1
  "id": "cell-panel",           required, unique per model (window id, remembered position)
  "title": "Operator panel",    required
  "width": 300,                 px, default 300
  "position": { "x": 80, "y": 100 },   optional; wins over Dock
  "columns": 3,                 grid columns, default 3
  "rows":       [ Row ],        optional; formatting of occupied device rows
  "buttons":    [ Button ],     required (may be [])
  "selectors":  [ Selector ],   required (may be [])
  "estops":     [ EStop ],      required (may be [])
  "stackLight": [],             required, use []: the panel shows no stack light any more
  "notes":      [ Note ],       optional; quiet guidance below device rows
  "chips":      [ Chip ],       optional
  "sliders":    [ Slider ],     optional; setpoint dials (write a NUMBER)
  "readouts":   [ Readout ],    optional; numeric displays (read a number)
  "density": "compact",         optional; "comfortable" (default) | "compact"
  "keyLegend": { "title": "...", "keys": [ KeyRow ], "note": "..." },   optional
  "status":     [ StatusRule ], required; the first rule whose "when" holds wins
  "restart": { "hint": "...", "steps": ["...", "..."] },   optional
  "headerEstop": 0              E-stop index kept in the collapsed title bar
}
```

Every device has a grid cell `row`, `col` (1-based, `col` <= `columns`). Devices with the
same cell stack in it (e.g. a key switch above a mode knob), separated by a hairline.

The layout is automatic — no position hints are needed or read. All columns are equally
wide; a push button and a selector have the same face footprint (lamp ring reserved, so a
lit lamp moves nothing) and a two-line legend box, and the devices of a row stand on one
line, so faces share a centre line and legends one baseline. A selector's two position
marks sit up-left / up-right of its knob. A row holding a stacked cell is centred instead.
A slider shows its caption and live value on one line above the track. Keep position
legends short (`0`/`I`, `Off`/`On`, `Hand`/`Auto`) on panels with four or more columns.

- **Button** — `label` (accessible name), `legend` (plate text, default label), `signal`
  (input: true while held, false on release), `capColor`, optional `lamp`, optional
  `separated: true` (hairline on the cell's left edge, e.g. an immediate stop).
  **Command button**: give `command` (a registered command id, e.g. `"sim.reset"`) INSTEAD of
  `signal` — exactly one of the two. It runs the command once per press (no hold, no signal
  written, works while the panel's signals are missing) and is greyed out with the command's
  reason when the command is not executable. An unknown command id is only a warning.
  `{ "label": "Reset", "command": "sim.reset", "capColor": "white", "row": 2, "col": 2 }`
- **Link** (array `links`) — `label`, `panel` (a panel id of `ui.panel.list`, e.g. `plc-editor`,
  `rv-live-forces`, `stats-hub`), optional `target` (the ADDRESS of a node, `#<NodeId>`, never a
  path — e.g. the PLCProgram the editor opens on), optional `span`. A flat application button
  that opens a window of the viewer; it writes no signal and is drawn unlike a push button, so
  nobody takes it for a machine control. Use it for "show me the program / the forces", never for
  anything the machine does.
  `{ "label": "PLC program", "panel": "plc-editor", "target": "#3c7d…", "row": 5, "col": 1, "span": 2 }`
- **Selector** — `label`, `caption` (default label), `variant`: `knob` | `key`, `signal`
  (latched), `positions`: exactly two `{ "legend": "Hand", "value": false }` (left, right),
  optional `lamp`.
- **EStop** — `label`, `signal`, `normallyClosed` (default true: pressed writes **false**,
  released writes true; releasing needs a short hold), optional `lamp`.
- **Lamp** — `{ "signal": <output>, "color": <lamp colour>, "simDriven": false?, "flashWhen": Condition? }`.
  `simDriven: false` = the simulation never writes this lamp (drawn "not driven" in
  Simulation mode). `flashWhen` flashes it (2 Hz) while the condition holds.
- **Segment** (stack light) — no longer displayed. Old panels may still carry `name`, `signal`,
  `color`, optional `simDriven`; write `"stackLight": []` in a new panel and put the state into
  `status` rules (the status strip says it in words).
- **Slider** (analog input) — `label`, `caption` (default label), `signal` (a float input it
  writes live while dragged), `min`, `max`, optional `step` (default 1), `unit`, `decimals`,
  `span` (columns, default 1).
- **Readout** (analog output) — `label`, and either `signal` or `signals` (2 to 4, shown as
  one vector instrument, with optional `componentLabels`), optional `unit`, `decimals`,
  `scale` (raw × scale, m → mm: 1000), `span`, `smoothingMs` (display low-pass time constant in
  ms, 0 = off; the shown figure calms down, the signal stays raw).
- **Chip** — `label`, `text`, `when`: Condition, `tone`: `warn` (default) | `neutral`.
- **KeyRow** (`keyLegend.keys`) — `key` (e.g. `"W / S"`; a `/` draws each key as its own
  cap), `text` (what they do). The legend is the printed card of the plate: text only, no
  signals, drawn under the devices. Give it to a panel that is ALSO driven by keys — a key
  binding is the one thing a plate of devices cannot show by itself — and omit it on a panel
  operated by pointer alone.
- **StatusRule** — `kind` (stable id, e.g. `fault-estop`), `tone`: `ok` | `neutral` |
  `action` | `fault`, `text`, optional `icon` (`check`, `hourglass`, `play`, `error`,
  `warning`, `info`; default by tone), optional `step` (1-based index into `restart.steps`,
  shown as the step counter), optional `when`. A rule without `when` always holds — put it last.

### Row formatting

Add `rows` to a panel with devices in rows 1, 2 and 3:

```json
{
  "rows": [
    { "row": 1, "align": "center" },
    { "row": 2, "align": "center", "divider": "above" },
    { "row": 3, "divider": "above", "title": "Readouts" }
  ]
}
```

Each **Row** has a unique, 1-based `row` that must hold a device. Optional `align`
is `start`, `center` or `spread` and controls horizontal alignment only. `start` keeps
the column grid, `center` centres the occupied cells (including spans), and `spread`
distributes them across the width. Omit `align` to keep the row's automatic alignment.

Optional `valign` is `bottom` or `center` and sets the vertical alignment of the row's
devices. `bottom` keeps a shared legend baseline. `center` puts the device faces (button
ring, E-stop, knob, slider track, readout window) on one centre line and keeps the same inset
to the row's dividers, so a knob with marks sits level with a slider next to it. Omit it for automatic:
`bottom`, or `center` in a row with a stacked cell.

`divider` is `none` (default), `above` or `below`. A divider belongs to a boundary:
`above` row n and `below` row n−1 merge into one full-width line. Each boundary may
have only one `title`; a second title is a validation error. A title is at most 40
characters and sits in the divider, or above the row when there is no divider;
with `below`, it sits below the row. Panels without `rows` are unchanged.

### Conditions (status rules, chips, flashWhen)

```text
{ "signal": "i_SS_ESTOP1", "is": false }        equality on a boolean signal
{ "all": [ Condition, ... ] }                   AND (non-empty)
{ "any": [ Condition, ... ] }                   OR (non-empty)
{ "not": Condition }                            NOT
```

## IEC colour rules (IEC 60204-1 §10.2 / §10.3)

Cap colours (`capColor`): `red`, `yellow`, `green`, `blue`, `white`, `black`.

| Function | Cap |
|---|---|
| Emergency / immediate stop | `red` (E-stops are drawn red on yellow automatically) |
| Start / on | `white` (preferred), `green`, `black`; never `red` |
| Stop / off | `black` (preferred), `white`; `red` only away from emergency devices |
| Reset / acknowledge (mandatory action) | `blue` |
| Intervention in an abnormal condition | `yellow` |

Lamp colours (`lamp.color`): `red` emergency / fault, `yellow` abnormal /
warning, `blue` mandatory action, `green` normal / running, `white` neutral information.
The lamp ring shows the colour of the OUTPUT it is wired to — a black "Auto stop" cap may
carry a blue lamp.

## Minimal example

```json
{
  "version": 1, "id": "cell-panel", "title": "Cell",
  "buttons": [
    { "label": "Start", "signal": "S_Start", "capColor": "green", "lamp": { "signal": "L_Run", "color": "green" }, "row": 1, "col": 1 },
    { "label": "Stop", "signal": "S_Stop", "capColor": "black", "row": 1, "col": 2 }
  ],
  "selectors": [], "estops": [], "stackLight": [],
  "status": [
    { "kind": "running", "tone": "ok", "text": "RUNNING", "when": { "signal": "L_Run", "is": true } },
    { "kind": "idle", "tone": "neutral", "text": "READY" }
  ]
}
```

## Full example (Laser Welding Assembly Station demo)

Six illuminated buttons, a key switch and a mode knob stacked in one cell, two E-stops, a
HAND chip, a fault-first status list and a three-step restart:

```json
{
  "version": 1,
  "id": "laserwelding-operator-panel",
  "title": "Operator panel",
  "width": 300,
  "position": { "x": 80, "y": 100 },
  "columns": 3,
  "buttons": [
    { "label": "Auto start", "signal": "BT4_AutoStart", "capColor": "green", "lamp": { "signal": "BT4_AutoLight", "color": "green" }, "row": 1, "col": 1 },
    { "label": "Auto stop", "signal": "BT5_AutoStop", "capColor": "black", "lamp": { "signal": "BT5_AutoStopLight", "color": "blue" }, "row": 1, "col": 2 },
    { "label": "Immediate stop", "signal": "BT8_ImmediateStop", "capColor": "red", "lamp": { "signal": "BT8_ImmediateStopLight", "color": "red" }, "row": 1, "col": 3, "separated": true },
    { "label": "Single step", "signal": "BT3_SingleStep", "capColor": "white", "lamp": { "signal": "BT3_SingleStepLight", "color": "green", "simDriven": false }, "row": 2, "col": 1 },
    {
      "label": "Acknowledge", "legend": "Ack", "signal": "BT6_Ack", "capColor": "blue",
      "lamp": {
        "signal": "BT6_ErrFltLight", "color": "red",
        "flashWhen": { "all": [
          { "any": [ { "signal": "SignalTower_Red", "is": true }, { "signal": "BT6_ErrFltLight", "is": true } ] },
          { "signal": "i_SS_ESTOP1", "is": true },
          { "signal": "i_SS_ESTOP2", "is": true }
        ] }
      },
      "row": 2, "col": 2
    },
    { "label": "Home position", "legend": "Home", "signal": "BT7_Reset", "capColor": "white", "lamp": { "signal": "BT7_HomingLight", "color": "green", "simDriven": false }, "row": 2, "col": 3 }
  ],
  "selectors": [
    {
      "label": "Control", "variant": "key", "signal": "BT1_ControlOnOff",
      "positions": [ { "legend": "0", "value": false }, { "legend": "I", "value": true } ],
      "lamp": { "signal": "BT1_ControlLight", "color": "green" },
      "row": 3, "col": 2
    },
    {
      "label": "Mode", "variant": "knob", "signal": "BT2_OpMode",
      "positions": [ { "legend": "Hand", "value": false }, { "legend": "Auto", "value": true } ],
      "row": 3, "col": 2
    }
  ],
  "estops": [
    { "label": "E-stop 1", "signal": "i_SS_ESTOP1", "lamp": { "signal": "q_SS_ESTOP1", "color": "yellow" }, "row": 3, "col": 1 },
    { "label": "E-stop 2", "signal": "i_SS_ESTOP2", "lamp": { "signal": "q_SS_ESTOP2", "color": "yellow" }, "row": 3, "col": 3 }
  ],
  "stackLight": [],
  "chips": [
    { "label": "Operating mode: Hand", "text": "HAND", "when": { "signal": "BT2_OpMode", "is": false }, "tone": "warn" }
  ],
  "status": [
    { "kind": "fault-estop", "tone": "fault", "text": "FAULT: release E-stops 1 + 2", "step": 1,
      "when": { "all": [ { "signal": "i_SS_ESTOP1", "is": false }, { "signal": "i_SS_ESTOP2", "is": false } ] } },
    { "kind": "fault-estop", "tone": "fault", "text": "FAULT: release E-stop 1", "step": 1, "when": { "signal": "i_SS_ESTOP1", "is": false } },
    { "kind": "fault-estop", "tone": "fault", "text": "FAULT: release E-stop 2", "step": 1, "when": { "signal": "i_SS_ESTOP2", "is": false } },
    { "kind": "fault-ack", "tone": "fault", "text": "FAULT: press ACK", "step": 2,
      "when": { "any": [ { "signal": "SignalTower_Red", "is": true }, { "signal": "BT6_ErrFltLight", "is": true } ] } },
    { "kind": "stopping", "tone": "neutral", "text": "STOPPING…", "when": { "signal": "SignalTower_Blue", "is": true } },
    { "kind": "auto", "tone": "ok", "text": "AUTO", "when": { "signal": "SignalTower_Green", "is": true } },
    { "kind": "start", "tone": "action", "text": "STOPPED: press AUTO START", "step": 3 }
  ],
  "restart": {
    "hint": "After a stop: 1 Release the E-stops · 2 Acknowledge · 3 Auto start",
    "steps": ["Release the E-stops", "Acknowledge", "Auto start"]
  },
  "headerEstop": 0
}
```

## Operate it as an agent

`web_execute("operatorPanel.press", {"button":"Acknowledge"})` presses a push button for 300 ms
(`holdMs` up to 5000) through the panel's own writer, exactly like a click, and shows it on the
panel while *Show AI clicks* is on. A selector switch takes `position` (`true`/`false` or the
legend: `{"button":"Mode","position":"AUTO"}`). Name the device by signal, label or legend; pass
`panel` when several panels carry the same name. An E-stop latches: `{"button":"E-stop 1"}`
pushes it in, `{"button":"E-stop 1","position":"released"}` releases it; acknowledge afterwards
with the acknowledge button of the panel. A button with `command` runs that command, exactly like
the click (its own rule, undo step and macro line apply). Never pressed: a device whose signal is a
PLC output or forced. Wait for the effect with `web_query("sim.waitFor", …)`, not a sleep loop.

## Common mistakes

- **Signal not found** — every name (also inside conditions) must exist; the message names
  the JSON path, e.g. `buttons[3].signal 'BT9' not found in model`. Use `web_signal_list`.
- **Config set as an object instead of a string** — tolerated, but store the string form
  (string-encode `valueJson`).
- **Not JSON** (trailing commas, comments, single quotes) — the inspector field never applies
  it; an MCP write shows `Config is not valid JSON: ...` in the window.
- **Missing required arrays** — `buttons`, `selectors`, `estops`, `stackLight`, `status` must
  be present (use `[]`).
- **`version` not 1, `col` > `columns`, `row`/`col` < 1, unknown colour / tone / icon names.**
- **A catch-all status rule first** — the first rule that holds wins; faults first, the rule
  without `when` last.
- **E-stop logic inverted** — E-stops are normally closed: the PLC sees **false** while pressed.
- **Duplicate `id`** across panels of one model — give every panel its own `id`.
- **Writing `Config` while someone edits it in the Inspector** — the Inspector JSON editor keeps
  the user's unapplied text and shows "The stored config changed while you were editing";
  the user decides (Ctrl+Enter overwrites your write, Escape loads it). Read the value back
  with `web_component_get` before assuming your write is what stays.


## Standalone notes

`notes[]` adds quiet, full-width guidance below the device rows and before the key
legend. It wraps across lines, has no frame and is not an alarm. Both comfortable
and compact density are supported. Omit `notes` (or use `[]`) for no guidance.

Each Note requires non-blank `text` (string, at most 200 characters). `tone` is
`info` (default) or `caution`; optional `icon` is `info` or `warning`. When omitted,
the icon follows the tone: info uses info, caution uses warning. Caution colours
only the small icon amber; the guidance text stays secondary.

```json
"notes": [
  { "text": "Select a mode before starting." },
  { "text": "Keep the work area clear.", "tone": "caution" }
]
```

The inspector edits this configuration through the shared schema-aware JSON editor.
Only invalid JSON syntax blocks saving; other findings remain visible warnings.


## Signal scope refactoring (development preview)

With `signals.placementLocal` active, `Start` binds inside the panel's own placement;
`/Start` explicitly addresses the global runtime key. A placement rename preserves
moving local bindings and rewrites `/P.Start` to `/Q.Start`. A Global toggle changes
`Start` to `/Start`, or back in the same placement, as part of one compensated edit
and one undo step with ST, CONNECT and the other affected documents. Local signal
`Name` fields and moving ST declarations stay unchanged. Chains, swaps, shared or
foreign owners outside the placement, stale edits and open transactions refuse the
whole operation. See `web_help("commands")`, Signal rename and scope refactoring.
