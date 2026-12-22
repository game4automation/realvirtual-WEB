# Simulation & debugging (HMI runtime)

> Dotted names like `editor.setField(…)` / `sim.playPause` are registry commands: run them with
> `web_execute(command="<id>", args={…})` (or `web_batch`). Their old alias tools are not in tools/list.

## Simulation speed (time scale, plan-2676)

The speed (`sim.speedOverride`, toolbar Speed) is a time scale: at factor N the loop runs N times more fixed
steps per frame (fewer below x1), each of the nominal size. Every simulated second has 60 steps and 60 PLC scans at
every factor, so drives, robot paths, PLC timers and cycle times are the same as at x1 - only faster in wall time.
Above x1 the computer may not keep up: the loop caps its step work at 12 ms per frame and the reached factor drops
below the requested one (`viewer.simLoad.loopPace` = reached, `paceRatio` = reached / requested;
`loop.clockStatus.unreachedSimSeconds` counts what was not reached). Read both with `web_query("sim.clock.get", {})`
(`targetFactor` = requested, `reachedFactor` = reached, null without a fresh measurement) or in `web_status.sim`.
The span is 0.25 to 20 for every caller: `factor: 0` pauses (like `sim.playPause`) and keeps the factor, smaller
values become 0.25, larger ones 20 (`requested` in the result shows the value you sent). With a real controller
connected (PLC interface owns the model) any factor other than 1 is allowed, and the result carries a `warning`:
the factor accelerates only the model, not the real PLC. In DES the toolbar factor does not apply (the
DES sub-mode owns its tempo).

## Slow simulation with Realtime

Read `web_query("sim.clockStatus", {})`. When `renderBound` is true, the clock has been waking
at least twice as far apart as requested for five seconds while tick load stayed below 75%.
Turn off **Reflection** or choose **Fast**. Check `clockPrimary` and `executedStepsPerSecond`
again. Rising `clampedSeconds` means gaps still exceed the 100 ms integration limit.
The render-bound hint alone leaves the primary clock active. A step budget overrun or
more than 20% discarded ticks can still lead to fallback at the lowest rate.

## Adaptive quality

Use `web_query("visual.adaptiveQuality.status", {})` to check whether rendering has been
reduced during simulation. The result includes `available`, `enabled` (saved preference),
`active`, `level` (0–3), `levers` (such as `ao:off`), `trigger`, `cpuMsP95`, `budgetMs` and
`suspendedBy`. Level 0 means no reduction. A non-null `suspendedBy` explains why adjustments
are on hold.

Run `web_execute("visual.adaptiveQuality.set", {"enabled": false})` to restore the current
visual settings immediately and save the preference. Use `true` to enable it again.
While the `visual.adaptiveQuality` gate is closed, both commands return `unavailable`
with reason `development` and leave settings unchanged.

## Render timing

Read `web_query("sim.clockStatus", {}).value.render` or `web_status({detail:"render"}).render.timing`.
The first read starts measurement and returns `{ active: false }` until a valid frame arrives.
Read again after about two seconds while the viewer is rendering. Detail `"full"` works too.
Reads and the open load tooltip renew measurement for ten seconds. A benchmark keeps it running.
CPU p50 and p95 cover the main render submission. GPU p95 requires a WebGL2 timer.
Each source needs 10 valid samples in the last two seconds. Check `cpuSamples`, `gpuSamples`
and `gpuTimer` when a percentile is null.

For a longer measurement, use `web_query("sim.renderBenchmark", {"durationS":60})`.
This read-only query waits for the run (10–120 whole seconds, default 60). It reports cumulative
CPU and GPU percentiles, maxima, sample counts, invalid frames, mean draw calls and triangles
per pass, and the rendering environment. Keep the model and camera fixed. A pause, model
change or graphics context loss cancels the run. Start outside recording and XR sessions.
For a 120-second run, set `background:true` on `web_query` and poll `web_macro_status`
with the returned job ID to avoid the 120-second tool timeout.

## Drive not moving

1. `web_query("drive.list", {})` — position, targetSpeed, isRunning, jog flags, limits (at a limit?)
2. `web_signal_status filter=<drive name>` — are its control signals live or stale?
3. `signal.setBool` / `drive.jog` — actuate manually to separate signal vs mechanics
4. `web_screenshot_burst` — visual proof of motion (or none)
5. `web_logs level=error` — runtime errors

**Reading logs and status.** `web_logs` without arguments returns the newest 100 entries at
level info and above; use `level=debug` or `level=trace` for more detail. Levels are
`trace|debug|info|warn|error`; `limit` sets the entry count (default 100). Narrow with `category` (comma list,
e.g. `category="signal,drive"`, filtered before the limit) and `since` (non-negative wall-clock seconds back). An unknown
level or category answers with the valid ones. `web_signal_list filter=<substring>` answers
`{signals, total, truncated}`; matching is case-insensitive and `limit` defaults to 500.
`web_status` is lean by default (`detail="basic"`: connection, model, mode, counts,
`sim{kernelMode, simTime}`, `problems{error,warning,info}`, `placements`); `detail="render"`
adds the render / bake / cache / feature diagnostics (`detail="full"` currently returns the same fields).
Invalid detail values are errors. Any argument a tool does not declare is an
`unknown-param:` error that lists the allowed ones. Supported aliases are `web_logs types` →
`category` and `web_signal_list name` / `pattern` → `filter` (substring, not a glob).
Pass only one spelling; alias conflicts are errors. `_`-prefixed metadata is accepted except `__proto__`.

A latched collision appears in `web_status.collisions`, in the problems list and in the log.
Read details with `web_query("collision.status", {})` and clear with `web_execute("collision.reset", {})`.

## Parts missing / jammed / not spawning

1. `web_query("transport.status", {})` — spawned/consumed/active/blocked MU counts, per-source stats.
   The answer is compact: per MU `{id, name, state, surface, position, speed}` — `state` is `moving`,
   `stopped`, `blocked` (jammed behind another MU), `gripped`, `held-<zone|connection|user|pusher>` or
   `physics`; `surface` is the path of the transport surface driving it, `null` = none; `position` is
   the world position in metres, `speed` in mm/s. Sources `{name, path, address, enabled, created}`,
   sinks `{name, path, address, enabled}`, stoppers `{name, enabled}`, zones `{name, active, occupied,
   held, effects}`. `mus[]` lists at most `limit` rows (default 100) and names the rest as
   `musOmitted`; the counters always cover every MU. `{"verbose":true}` returns every property of
   each MU / Source / Sink plus world boxes — large, only when a field is missing from the compact rows
2. `web_execute("view.sourceMarkers", {visible:true})` + `web_screenshot` — locate spawn points
3. `web_query("sensor.list", {})` — which sensors block the flow
4. `sim.reset` — clear MUs and logic states; `sim.speedOverride` — slow everything down to watch

## Take a carrier off the line / put it elsewhere (Commissioning, plan-567)

`mu.delete id=<mus[].id>` removes a carrier with everything riding on it; `mu.move id x y z
[surface]` sets it onto a transport surface (collider bottom on the surface top, rotation kept,
refused when occupied). Both work while paused (sensors and signals update at once), only in the
Commissioning workspace, never on pooled (instanced), physics-owned or held carriers. An authored
carrier comes back on `sim.reset`. The ids come from `web_query("transport.status", {})` (`mus[].id`).

## Find the bottleneck on an AGV path network (congestion trace, plan-629)

1. `web_execute("trace.set", {"blocked":true,"utilization":true,"range":"window"})` - show both bands (Display panel >
   Overlays); `windowSec` (60-3600) sets the sliding window, `range=start` counts since start
2. Run the simulation (DES FastForward is fine - the trace is measured in SIM time, FastForward and
   Animated give identical numbers)
3. `web_query("trace.top", {"view":"blocked","n":5})` - the buckets where vehicles stand although they want to move,
   `value` = share of the sim time (0-1), `pos` = bucket centre in world coordinates
4. `web_query("trace.top", {"view":"utilization"})` - how busy the same stretch is; high utilization without
   blocking is a busy but flowing road
5. `web_camera_focus` on a `pos` + `web_screenshot` for the picture

No cause is listed on purpose - the place tells it (zone entry, junction, dock). `samples = 0` means
nothing was measured yet (no vehicle, or a reset / path change just happened).

## Compare Unity vs browser

Run the Unity tool and its `web_*` sibling side by side (e.g. `drive_list` vs `web_query("drive.list", {})`);
positions should match when playback is synced.

## Placed assets and nested placements (plan-757)

A reference node (`AssetReference`) is a placement — a planner placement, a hand-authored
reference and a reference INSIDE a placed asset alike; `web_status.placements.total` counts
all of them (a layout that places a layout twice reports the inner placements too).
`signal.setBool` / `signal.setFloat` with `asset` fan out to EVERY instance of that
asset, nested ones included: address a signal of the inner asset by the inner asset; addressed
by the outer asset the fan-out does not reach into its nested placements (they are instances of
their own asset) and reports them as `missing`.

## Trace specific signals (plan-2467)

When you need to know WHEN and BY WHOM a few signals change, trace them instead of switching
on the `signal` debug category (that logs every signal of the model):

1. `web_execute("signal.trace.start", {signals: ["Conv1_Run", "Sensor*"], maxSec: 60})` — exact
   names or `*` patterns (≤ 20 matches each), at most 600 s; the HMI shows a *Signal trace* pill.
2. Let it run (`sim.waitFor` for a condition instead of polling).
3. `web_query("signal.trace.result", {limit: 100})` — entries `{signal, old, value, source, writer,
   sim, wall}`; `source` tells `simulation` from `plc-connect`, `forced`, `ui`, `mcp`, `script`.
   Pass `nextSince` back as `since` to read only what is new.
4. `web_execute("signal.trace.stop", {})` — or let `maxSec` / a model change end it.

Other areas: `web_execute("debug.setCategories", {categories: ["drive"], durationSec: 120})`, then
`web_logs {level: "trace", category: "drive"}`. Details: `web_help("commands")`.

## Waiting

Wait with the tools, never with a shell sleep. Continuous simulation: `web_query("sim.waitFor", …)` waits for a
signal condition. DES: `web_execute("des.run", {"until": …})` answers a `jobId`; call `web_macro_status` until
`state` is `done` (`web_help("des")`, "Waiting for a run").

## Logic sequences

`web_query("logic.flow", {})` — the LogicStep hierarchy with per-step state/progress; find the stuck step,
then check the signal or sensor it waits on.

## Tool reference

<!-- BEGIN GENERATED: tool-reference simulation — do not edit; run `npm run gen:mcp-docs` -->
_2 tools in this family, generated from the @McpTool decorators — do not edit by hand._

| Tool | Access | Parameters | Summary |
|------|--------|------------|---------|
| `web_signal_list` | read | `filter` string, `limit` number | List PLC signals with values as {signals:[{name,value,type}], total, truncated}. |
| `web_signal_status` | read | `filter` string, `activeOnly` boolean, `limit` number | List PLC signal values, type, direction, force and activity. |
<!-- END GENERATED: tool-reference simulation -->
