# Automated commissioning tests

Commissioning cases apply runtime commands, wait for signals or simulation time, and
check the model's response. They do not add model behaviour or document state.

## Case format

Cases require `name`, positive `timeoutSec` (wall-clock case limit), and nonempty `steps`.
`document` is optional source metadata; open the intended document before running.
The loader is strict: an unknown field is a load error. Each step has exactly one
of `do`, `wait`, `check`, `macro`, plus optional `timeoutSec` and `note`.
Do not put the internal `kind` discriminator in input JSON.

For a model with existing `EStop` and `MotorOn` signals and logic that stops the
motor when EStop is true:

```json
{
  "name": "E-Stop stops the motor",
  "document": "DemoCell",
  "timeoutSec": 30,
  "steps": [
    { "do": "signal.force", "args": { "name": "EStop", "value": true } },
    { "wait": { "signal": "MotorOn", "op": "==", "value": false }, "timeoutSec": 10 },
    { "check": { "signal": "MotorOn", "value": false }, "note": "motor must be off" }
  ]
}
```

`do` dispatches a registry command with optional `args`. `wait` accepts
`{signal, op?, value}` or `{simSeconds}`. `check` reads immediately: use a signal
comparison or `{query, args?, path?, op?, value?, expect?}` for a read-only command.
`path` selects a dotted result field; `expect` compares an object subset.
Comparisons support `==` (default), `!=`, `>`, `>=`, `<`, `<=`.
`{macro:"name"}` replays a document macro; it needs the editor, otherwise it is skipped.

## Scope and runtime actions

For manual scoped actions, call `web_execute("test.scope.begin", {name:"E-Stop"})`,
keep its `token`, and pass it as `scope` to supporting commands. Finish with
`web_execute("test.scope.end", {token})`. The runner opens and ends a scope per case
and supplies the token to do-commands that accept `scope` when it is omitted.
`test.scope.status` reads the current scope status through `web_query`.

Ending a scope rolls back booked forces, faults and spawned MUs while preserving
changes owned by another writer. Inspect `leftovers`: these are changes that could
not be safely reverted, not a list of successful cleanup operations. A scope is
not a full simulation snapshot or document undo.

- `signal.force {name,value,scope?}` overlays a signal; `signal.unforce {name,scope?}`
  releases it. `signal.unforceAll {scope?}` limits release to owned forces when scoped.
- `test.fault.set {target,type,scope?}` accepts a signal or Sensor target.
  `StuckTrue` / `StuckFalse` are Community faults (`stuckValue` for numeric signals).
  `Frozen`, `Inverted`, `Delayed`, `Bouncing` need the commercial training feature;
  timing arguments are `delayOnMs`, `delayOffMs`, `bounceDurationMs`, `bounceIntervalMs`.
  `test.fault.clear {target?,scope?}` clears faults. Fault overlays keep the raw value.
  The signal direction decides who sees the faulty value: on a PLC input it reaches the
  controller through the normal interface output, also a real PLC behind CONNECT; on a
  PLC output only the model sees it and nothing is sent to the controller. A fault never
  uses the force channel.
- `mu.list` includes passive loads. Each entry gives `carrier` (`{id, path}` or `null`) and `loads` (IDs of the parts it directly carries).
  Use a live `__mu#<n>` path as `mu.list {path}` or the `web_node_tree` root.
- `mu.spawn {source,at,data?,scope?}` spawns from an
  existing Source; `at` has exactly one of `sensor`, `path`, `position`.
  Positions are Unity coordinates in millimetres. Spawning requires commissioning
  mode and refuses DES, multiuser and unsupported templates.
- `sim.waitFor {signal,op?,value,timeoutSec?}` and
  `sim.waitTime {simSeconds,timeoutSec?}` are read commands via `web_query`.
  Simulation time stops while paused; a wall-clock timeout still ends the wait.

## Run and report

The runner and report format are available through the commands `test.run` and `test.list`.
The result also carries `console`, a plain-text rendering of the report.
The registered invocation is
`web_execute("test.run", {cases:[...], resetBetween?, plcTests?, filter?, seed?})`:
`cases` contains INLINE case content, never a file path. `filter` matches case names.
`seed` is retained in the report. `test.list` is the read command for listing cases
(`web_query("test.list", {cases:[...]})`).

The report has `startedAt`, `simTimeStart`, `seed`, `cases`, `totals` and optional
`aborted`. Each case has name/source, kind, result, optional reason, `durationMs`,
`simSeconds`, `steps` and `leftovers`. Step rows contain index, kind, label, result,
`simTime`, and optional `expected`, `actual`, `message`. Results and totals use
`pass`, `fail`, `error`, `skipped`. A timed-out wait while paused reports
`timeout (simulation paused)`. Check failures and cleanup leftovers before continuing.

CONNECT assigns `test.run` the strictest class of its steps; a macro step makes it
destructive, and `resetBetween:true` counts as `sim.reset`. The session policy
decides whether it may execute. Cancellation uses `web_macro_cancel` for the runner
job. A second active run is refused as `run-active`.

With `plcTests:true`, the runner includes PLCTest results as cases. Without the
commercial PLC these are skipped. `PLCTest.FailMessages` maps failure IDs to text,
one `<FailId>=<Text>` per line (for example `12=Motor did not stop`). Invalid lines
produce warnings; mapped text appears in the PLC test result message.

## Allowed do-steps

A do-command must be cancellable or in `TEST_BOUNDED_COMMANDS`. The current bounded
list is `sim.playPause`, `sim.reset`, `sim.speedOverride`, `signal.force`,
`signal.unforce`, `signal.unforceAll`, `test.fault.set`, `test.fault.clear`,
`test.scope.status`, `mu.list`, `mu.spawn`, `signal.setBool`, `signal.setFloat`,
`signal.setText`. `operatorPanel.press` is not allowed in a test step.
