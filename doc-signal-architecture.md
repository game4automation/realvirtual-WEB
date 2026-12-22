# Signal Architecture — GLB Import to React UI

Write reconciliation (plan-2351) resends authorized model PLCInput levels after
connect, lease-gate opening and discovery, even when no signal edge occurred.
`SignalBindingManager.collectFeedbackLevels` reads the same active feedback authority
as normal sampling; it never writes the store or changes sampling caches. Mapped
same-channel feedback is protected against the first gateway snapshot. Legacy local
inputs qualify only without slot claims. PLCOutputs are excluded.
Automatic passes wait for applied discovery and a fresh PRE liveness evaluation,
allowing up to 2.5 seconds after the owner has applied its provider snapshot before
reconciling the live subset; permanently pending bindings contribute no levels.
The CONNECT stream checks that owner state on every readiness evaluation, including after
an internal WebSocket reconnect without a store notification. A new lease, configuration
push or gateway change invalidates the snapshot until the new list is applied (an empty
list counts). A lease change requests that reload even when the configuration is unchanged;
a routine interface GET retains the last valid snapshot, including on failure.
If the REST provider snapshot never arrives, automatic reconciliation falls
back to the live subset 30 seconds after applied discovery. Rediscovery preserves that
deadline; a connection or lease-gate change starts a new wait.
CONNECT's 30-second hold starts earlier, at lease activation: if provider loading fails,
CONNECT can release its store values before WEB sends this fallback correction.
Feedback becoming live schedules another
pass. Only `resync_end.complete: true` after that evaluation can release the gateway's
lease hold; an early explicit handshake is marked incomplete.

This transport operation is separate from signals rule 7: the existing registered-input
replay still applies levels once after synchronization. It does not broadcast the store
or generate artificial edges. Store writes retain their identified interface and relay writers.
Real PLC edges arriving during the initial handshake are treated as replay (normally milliseconds, up to the 10-second handshake timeout); the registered-input reapply restores their levels after synchronization.
An initial handshake failure still publishes the synchronization replay once, while
the write reconciliation remains pending and retries with backoff. Transport loss
counters include queued legacy writes discarded on gate changes and disconnects.
The bounded wait for feedback providers keeps writes held without blocking controller reads
or their initial replay. Same-channel model feedback is protected while pending.

The value frames and the final resync trigger are not atomic: a target can stop after
`resync_ready` and before `resync_end`. The command then fails, but values already
accepted into CONNECT's store remain there. There is no rollback or assertion that
physical inputs were written; this is an accepted limit of the handshake.

> **Applies to:** Community runtime and public extension APIs. Examples of commercial or optional integrations require the corresponding feature or separate product.
> **Reference baseline:** 6.3.43, documentation reviewed 2026-09-16.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

This document describes the complete signal data flow in realvirtual WEB: how signals are imported from GLB files, wired between components, driven by behavior models, updated by external interfaces, and bound to React UI components.

Signal references authored in Unity are stored as node paths. How those paths are written, how
they are resolved, and how Three.js name deduplication can break them is covered separately in
[doc-node-paths.md](doc-node-paths.md) — read it when a signal resolves to nothing without
raising an error.

---

## 1. Overview

### Optional signal-chain measurement (plan-2359)

CONNECT announces one diagnostic pair on `/webviewer` as
`{type:"loop_probe", state:"started"|"ended", outSignal, inSignal, probeId}`.
Only that run arms transport instrumentation. The worker stamps each changed output
value before coalescing, and carries the surviving stamp, received count and
`superseded` count with its delta. A second delta replacing an uncommitted value in
the window also counts as superseded. Repeated equal levels do not create samples.

The normal PRE commit stamps application immediately before the identified writer applies
the batch; signal authority, synchronous component responses and echo guards keep their
normal ordering. Only the chosen input with the expected value can complete that stamp.
The worker stamps a successful socket send, so its return queue is included; independent
feedback in the same batch, wrong values and failed/gated sends do not complete a sample.
Both realms use `performance.timeOrigin + performance.now()` (epoch milliseconds).

Idle paths only check a nullable hook; they create no measurement objects. Statistics are
computed on demand behind a dynamic import. Model/document changes, socket loss or the
announcement's end disarm measurement. A reconnect never resumes an old run. The last
run remains inspectable in `web_status` with `detail:"full"` and in
`connect.loopProbe.status`; a new probe id replaces it. Superseded and incomplete samples
are excluded from mean/max statistics. These are browser-stage timings, not PLC response times.

### Live signal binding and override (current state)

`SignalBindPlugin` is a core plugin and supports both Planner placements and
eligible GLB component nodes. It contributes one `button-group` UI slot —
`SignalLinkModeButton`, order 64, shown in the `hmi`, `planner`, `des` and
`editor` mode contexts — and **gates its scene-click path on that mode**: the
`object-clicked` handler returns immediately unless `isSignalLinkModeActive()`,
so outside signal linking a click never surfaces the binding popover. The mode
is active on the explicit toggle (persisted under `rv-layout-signal-link-mode`)
or for the duration of a running signal drag; see
`signal-link-mode-store.ts`.

A binding targets a schema-declared component
slot. An authored component reference resolves to a registered model signal.
An empty command slot writes through the component's command contract, while an
empty feedback slot reads through its feedback contract. Empty slots do not
create signal nodes, store entries, or component references.

Source identity is `{ interfaceId, topic?, signal }`. Discovery registers the
full provider key in `SignalStore`, so liveness is evaluated per binding rather
than inferred from a signal value. Disconnect keeps discovery metadata, applies
an 800 ms simulation-time hold per slot, then neutralises only a dead control
slot. Pending discovery and duplicate-provider conflicts are separate states.

Routing roles come from the slot's schema-declared PLC type. Authored model
signals retain that type in `SignalStore`; direct command and feedback slots
carry it in the resolver result. Synthetic `Flow.*` signals remain explicit
behavior-owned signals.
PLC outputs are control sources (interface to realvirtual); PLC inputs receive
feedback (realvirtual to interface). Feedback never activates `liveControlled` and
is never neutralised. One full provider signal key accepts only one feedback
writer.

Slot resolution is per slot, so one authored reference does not hide empty
slots on the same component. An empty PLC output slot becomes
`direct-property` when its component implements matching command and neutralize
methods; an empty PLC input slot becomes `direct-feedback` when its component
implements the feedback-source contract. Components whose command logic IS that
contract (`Drive_Simple`, `Drive_Cylinder`, `Drive_DestinationMotor`,
`Drive_FollowPosition`) keep it.

Every other component uses SlotIO (`rv-slot-io.ts`): it declares its slots at
init with `slotDeclare(instance, field, 'setter' | 'poll' | 'feedback')`, and the
resolver offers a declared field as `direct-property` / `direct-feedback`. SlotIO
keeps, per component instance, the directly commanded values and the last
feedback values outside the `SignalStore` — binding never creates a store signal
and never writes an address into the field. Components read a command slot with
`slotRead` / `slotReadBool` / `slotTryRead` (the wired signal when the field holds
an address, else the direct value, else the unbound default) and publish feedback
with `slotWrite` (into the wired signal, and into the cache whose listeners fire
on every value change, standing or moving). The wiring helpers
`wireBoolSignal` / `wireValueSignal` / `wireNumberSignal` declare a `setter` slot
when called with an empty address and a slot reference. Neutralize removes the
direct value, so the slot returns to its unbound default: a polled slot reads its
fallback (e.g. Profidrive override 100 %), a bool setter applies `false`, a
numeric setter keeps the authored value. A setter slot declared with a re-apply
registry replays its last direct value after a reset. A declared slot with
neither an own contract nor a SlotIO declaration remains visible as
`unavailable` with a diagnostic reason.

The SlotIO key is the component that owns the schema field, even when another
object does the reading or writing: a 3D button wrapper (`PushButton3D`,
`EmergencyButton3D`, `HandleSwitch3D`) owns `stateSignal` and its
`SceneButtonBase` publishes each click flank to it; a `MachiningVolume` declares
its slots and the `MachiningManager` polls and writes them. Flags that used to
follow address presence follow `slotBound()` (wired OR directly bound) and are
re-evaluated when a direct binding commands or releases the slot: Source
`unityControls` / `AutomaticGeneration`, the PushButton3D light (`autoLight`),
the Zone signal activation. A slot the component ignores in its configuration is
refused with `slotRefuse(instance, field, reason)` and stays `unavailable` with
that reason (Zone `ActivationSignal` unless `Activation = Signal`).
`LogicStep_MaintenanceProcedure` is the one schema type without a runtime
instance — its outputs are written by the maintenance plugin — so its slots are
not bindable directly.

Only the first authored `Drive_*` behavior on a drive is active. Additional
drive behaviors are reported and skipped. Attaching the same behavior again is
idempotent; changing to a different behavior requires reloading the model.

The effective command priority is remote ownership, operator force, live
binding, then internal simulation. Mid-step activation stops the internal drive
command and redispatches level signals with the effective forced value; edge
signals such as `StartDrive` are not synthesised.

### Inline signal linking (Property Inspector)

Signal linking lives inline in the Property Inspector. Every schema field of
type `componentRef` with a declared `signal` (introspected via
`getSignalSlotFields()` in `rv-component-registry.ts`) renders as a
`SignalSlotRow` inside its component section — also when the loaded GLB
carries no value for it. Slot discovery in `resolveBindableSlots()` is
generic: any registered schema type with `componentRef + signal` fields
yields slots; `SLOT_DESCRIPTORS` remains only the alias source and the
synthetic fallback for behavior slots (Conveyor `Flow.*`). Schema authors
should be aware that adding a `componentRef + signal` field to ANY registered
schema automatically creates an inspector slot row.

#### Slot scope: which subtree a bind target owns

`resolveBindableSlots()` takes a `SlotScope` deciding how far down the subtree
it collects:

- `'aggregate'` — the whole subtree belongs to the target. Used for Planner
  placements: a placement is offered as ONE bind target, so the slots of its
  inner component nodes must surface on it.
- `'own'` — the walk stops at descendants that carry bindable components of
  their own, because `findSignalBindTarget()` offers each of those as its own
  target. Nested chains (a robot's `A1/A2/…/A6`, a drive per axis) would
  otherwise repeat every axis below on every ancestor.

`findSignalBindTarget()` picks the scope (`slotScopeForTarget()`) and registers
it on the binding manager, so every later call — badge scan, row models,
`applyMappings` — resolves the element the same way. An unregistered element
defaults to `'aggregate'`.

The two-column contract of `SignalSlotRow` (`src/core/hmi/rv-signal-slot-row.tsx`)
holds on every surface: LEFT is always the slot name (prefixed with the owning
component when the same slot name repeats within the surface — see
`computeRowQualifiers()`); RIGHT is always the assignment — an internal model signal chip, a CONNECT signal chip, or
"not linked". A slot assigned to an internal signal additionally shows that
signal's own external CONNECT mapping as a chain indicator
(`slot ← internal ← CONNECT`). The word "Direct" does not appear in the UI;
command/feedback slots without a model signal explain force unavailability in
a row tooltip. The 3D badge popover (`SignalBindPopover`) renders the same
rows from the same shared row-model builder
(`src/plugins/signal-bind/slot-row-models.ts`), so both surfaces always show
identical slot sets and states. The former "Signals (CONNECT)" inspector
section was removed; Auto-assign and Unbind-all are component-section actions
(`componentActionRegistry`) with a two-click confirm.

Signal-slot keys are removed from the generic FieldRow pipeline entirely —
`SignalSlotRow` is their only render path, and slot rows never call the
field-edit/reset callbacks. Without a `SignalBindingManager` (feature flag
off), rows render the GLB wiring read-only with no link/picker/drop
affordances.

#### Provenance: two blocks, never merged

The signal-badge tooltip answers "who uses this signal?" in **two separate
blocks**, because the two answers come from unrelated mechanisms and a merged
list would imply an equivalence that does not exist:

- **Drives these slots** — manual `SignalMapping` records: an operator
  explicitly linked this signal onto those slots. Source:
  `SignalBindingManager.getLinksForSource()`, a reverse index over the persisted
  mappings. Each row reads `<componentType> · <slot label>`, with the leaf node
  name as a dim right-hand qualifier.
- **Referenced by** — GLB name coupling: a component's `componentRef` field
  resolves to this signal because the authored model says so. Source:
  `NodeRegistry.getComponentsForSignal()`. Each row reads
  `<componentType> · <short node path>`.

Unlinking a signal removes a **Drives these slots** entry and cannot touch a
**Referenced by** entry — the latter lives in the GLB and is not editable from
the viewer. The blocks also differ in gating: the driven-slots block is
structural and always rendered, `Referenced by` follows the optional
`fields.binding` tooltip setting.

**Why those two titles** (plan-353 F4). The outgoing block used to be called
just `Drives`, which is too short to read as a direction — next to `Referenced
by` it looked like a variant of the same list rather than its opposite. The
titles now name the direction, and both come from `signal-vocabulary.ts`
(`PROVENANCE_DRIVES_TITLE` / `PROVENANCE_REFERENCED_TITLE`) rather than from
string literals at the render sites.

`Referenced by` is deliberately the **same** word as the property inspector's
footer: both list reverse references to the selected object
(`getComponentsForSignal` vs. `getReferencesTo`), so one term for one relation
is the rule being followed, not a collision. What was ambiguous was the pairing
inside the tooltip, and that is what the rename fixed.

**Row text is the display pair, not the raw key.** `getLinksForSource()` returns
`componentType` and `label` alongside the identity `slot`, both taken from the
binding's already-resolved slot (`resolved.componentType` / `resolved.label`,
the label SSOT from plan-341 Phase 4) — no second lookup, no second
humanisation. Component types are printed verbatim (`Drive_DestinationMotor`,
not "Drive"). Both fields are optional: a binding without a `componentType`
renders the bare label rather than inventing a placeholder like "Component", and
a binding without a `label` falls back to the raw slot key.

Both are resolved **lazily, only while the tooltip is open** (`tipOpen` gate in
`SignalBadge`): the registry walk, the reverse-index lookup and the activity
derivation never run on the row or tick path, so a panel with hundreds of signal
rows pays nothing for provenance it is not showing. The only exception is the
remote-override flag behind the authority note, which is a cheap boolean read
and runs while closed so a forced chip is never silently overridden.

#### Drop affordance: base state plus hover override

`drop-target-registry.ts` runs a three-state machine per registered entry, not a
two-state one. The BASE state answers "could this row ever take the payload?",
and hover overrides it only while the pointer is on the row:

```
beginCandidates(payload)   accepts → base = 'candidate'   (registry-wide)
                           rejects → base = null          (never dimmed)
hover enter                        → 'valid' | 'invalid'
hover leave                        → back to BASE, not to null
endDrag()                          → all → null
```

The state is published as the `data-rv-drop-state` DOM attribute. A surface that
mounts mid-drag (a popover opening 250 ms in) picks the base state up in
`attach()`; unmounting the hovered entry invalidates the hover pointer first so
the `leave` transition still carries the entry's identity.

`slotRejectReason()` in `drop-accept.ts` is the ONE rule behind every verdict —
drag hover, drop, picker click and picker Enter all call it, so they cannot
drift. It reports the **first** failing cause in a fixed order, so the user sees
the most fundamental reason rather than a downstream symptom:

| Order | `DropRejectReason` | Cause |
|-------|--------------------|-------|
| 1 | `unavailable` | the slot has no runtime contract (reject-only row) |
| 2 | `no-provider` | a `connect` payload without provider identity (an `internal` model signal legitimately has none) |
| 3 | `type` | Bool↔bool, Int↔int, Float↔float, **plus an Int signal on a Float slot** (`kindFitsSlot`); a Float signal on an Int slot stays rejected, and an underivable PLC type is rejected, not waved through |
| 4 | `direction` | a PLC `output` binds only to `plcOutput`, an `input` only to `plcInput`; `unknown` is rejected |

The Int-signal-on-Float-slot pair in row 3 is not a concession, it is the policy
the two layers underneath have always run: `SignalBindingManager._slotConflict`
calls only bool↔numeric and a float source on an int slot a conflict, and the
CONNECT gateway's `SignalCoercion.IsAllowed` permits `bool↔int` and `int→float`.
Real PLCs address drive setpoints and positions as DINT (`%QD4012`), so the drop
rule refusing them was the one layer out of step — a link the UI offered could
never be refused further down, but a link it refused was perfectly runnable.

The pair is accepted on both slot directions, and only the control leg is
lossless: on a `plcOutput` slot (PLC→viewer, e.g. `Destination`, `TargetSpeed`)
the integer widens exactly; on a `plcInput` slot (viewer→PLC, e.g. a position
feedback) the float is truncated by the integer signal's consumers
(`SignalStore.getInt`, `SignalValues.Coerce` at the gateway) — which is what a
PLC holding that value in a DINT expects.

`unavailable` rows and rows disabled by element eligibility are registered as
**reject-only targets**: they take part in the registry so they can state their
reason. Previously they were absent from it, which is why the pointer simply
died on them with no explanation.

An invalid target is **never red**. Since the colour rule below, saturated red
means "PLC input is TRUE", so a rejection is carried by icon (`LinkOff` in the
row's existing 14 px gutter), a struck-through assignment cell and the reason
text — never by hue. The generic `DROP_TARGET_SX` (green/red) remains for the
node-link domain, which has no signal values on screen.

#### Registry contract

`createDropTargetRegistry<T, R>()` mints one isolated registry per drag domain;
`T` is the payload, `R` the domain-specific rejection reason. The module never
inspects `R`.

- `DropTargetInput<T, R>` is a union: the current `DropTargetV2`
  (`reject` / `describe` / `onDrop`) and the legacy `DropTargetLegacy`
  (`accepts` / `onDrop`), which the node-link domain still uses. A legacy
  rejection normalizes onto a module-private `unique symbol` that is never
  emitted, so `R` stays sound without a cast — a legacy target has no
  `describe()` and therefore takes part in no transition at all, while still
  receiving its `data-rv-drop-state`.
- `DropTransition<R>` is the stream shape: `enter` (with `rect: DOMRect` and
  `reason: R | null`), `leave`, and exactly one `outcome`
  (`accepted` / `rejected` / `none`) per drag. `rect` is present on both `enter`
  variants and is never null, so emission does not depend on layout being
  measurable. It currently has **no consumer**: the panel leader line it was
  added for is gone, and nothing else in `src/` reads it. Keep that in mind
  before treating it as load-bearing.
- Lifecycle: `beginCandidates(payload)` sets every base state,
  `refreshEntry(handle)` re-evaluates one entry after its availability changed
  mid-drag, `endDrag()` is the user-side end and emits `outcome: 'none'` unless
  an outcome already went out, `disposeDrag()` is the teardown path (plugin
  unload, model switch) and emits **nothing** by contract. `subscribe(cb)`
  returns the unsubscribe.
- **`dropAt()` ordering — a registry guarantee, not a consumer's job**
  (plan-341 §2.3 invariants 2+3, completed by plan-353 F1). The drop first
  EVALUATES the target (the outcome must carry an identity that clearing the
  hover would erase), then CLEARS the hover, and only then emits. The observable
  contract for any subscriber: when `outcome` arrives, no element carries a
  hover value in `data-rv-drop-state` — a still-registered target shows its drag
  BASE state (`candidate`, or no attribute for a non-candidate), because
  `clearHover()` restores the base rather than blanking it. The emitted order on
  a hovered drop is therefore `enter → leave → outcome`. Previously the emit
  came first and the announcer's `settled` latch papered over the trailing
  `leave`; that latch is still there but is now redundant by design (see below).
- Performance: `reject()` is called at most once per hover **transition**, never
  per `pointermove`. `__rvDropDiag.rejectCalls` counts the calls for the
  benchmark assertion.

#### Screen-reader announcer

One `aria-live="polite"` region for the whole shell (`drag-announcer.ts`,
mounted ref-counted so React StrictMode cannot leave two behind), never one per
row — a live region must exist before its text changes.

Five moments are spoken: **grabbed**, **over a valid target**, **over an invalid
target**, **linked**, **cancelled**. Four of them come from the registry
transition stream; `grabbed` cannot, because the registry emits nothing at
`beginCandidates()` and never sees the payload's name, so it is read from the
drag store's `armed → dragging` promotion instead.

A 100 ms debounce covers a pointer sweeping across rows on its way elsewhere; a
`leave` DROPS the pending sentence rather than replacing it, and identical
consecutive sentences are not repeated. The first `outcome` of a drag latches the
listener shut.

That latch used to be load-bearing: `dropAt()` emitted the outcome and cleared
the hover afterwards, so the trailing `leave` would swallow the success sentence
inside the debounce window. Since plan-353 F1 the registry clears first and the
`leave` arrives BEFORE the outcome, so the sentence survives on ordering alone.
The latch is kept as a **redundant-by-design** second line of defence — it costs
one boolean and still mutes a `leave` from a foreign emitter (a target
unmounting, an overlay tearing down) after the drag has been decided. Do not
read its presence as evidence that the registry still misbehaves.

Rejection sentences quote `dropRejectText()` **verbatim**, so the row tooltip,
the picker's `aria-disabled` option and the announcer say literally the same
words. There is no `aria-grabbed` / `aria-dropeffect`: both are deprecated since
ARIA 1.1 and mis-announced by current readers; the live region plus the keyboard
path in `SignalSearchOverlay` replaces them.

#### Colour rule and its boundary

Two axes, never mixed (`signal-colors.ts`): **hue carries direction** (green =
PLCOutput, red = PLCInput), **intensity carries state** (`weak` = FALSE/zero,
`strong` = TRUE/non-zero). Every stage is a literal measured colour rather than
an opacity derivation, so the contrast does not float with whatever 3D pixels sit
behind the glass.

The bar is **WCAG 2.1 SC 1.4.11 Non-text Contrast (3:1)** against the worst-case
backdrop `#505050`, not the 4.5:1 text bar: a value chip is a state indicator
next to a label that already names the state in words. Prose — labels,
descriptions, reasons — keeps the stricter 4.5:1 requirement (WCAG 2.1 SC
1.4.3).

The consequence is binding: because saturated red means "PLC input is TRUE", red
may not additionally mean fault or invalid drop target. Faults and rejections are
carried by icon plus label. The four warning-level slot status tokens therefore
share ONE amber (`#ffa726`) and are told apart by icon and label alone.

The boundary to the 3D layer is deliberate. `SIGNAL_BADGE_STATE_COLOR` and
`port-marker-texture` show the **binding state of a whole element** and the drop
affordance — not a signal value — and keep their own palette and semantics. The
2D `STATE_COLOR` in `SignalBindPopover` is the same taxonomy in the panel
palette: the two records hold different values for the same states on purpose,
tuned against the scene and against the panel background respectively. Their
LABELS, by contrast, are one shared record (see the vocabulary section below).

#### The drag stack (what replaced the leader line)

Dragging a signal chip onto a slot is carried by four modules, not by a drawn
connector line — the panel leader line was removed and nothing in `src/`
references it any more:

- **`src/core/hmi/signal-drag-store.ts`** — the module-level state machine
  `idle → armed → dragging`. Shift+pointerdown on a chip arms;
  `SIGNAL_DRAG_THRESHOLD_PX = 4` promotes armed to dragging (so a Shift+click
  stays a click and neither forces nor drags); ESC cancels via
  `cancelSignalDrag()`; the lifecycle path `disposeSignalDrag()` tears down
  silently and emits no outcome. While dragging it adds
  `body.rv-signal-dragging`, suppresses hover tooltips, and pushes positions to
  `subscribeSignalDragPos()` subscribers only.
- **`src/core/hmi/SignalDragGhost.tsx`** — the cursor-following ghost. It
  writes a DOM transform directly from the position subscription, so a
  pointermove costs no React re-render.
- **`src/plugins/signal-bind/scene-drag-open.ts`** — auto-opens the bind
  popover for the element under the pointer after
  `AUTO_OPEN_DEBOUNCE_MS = 250` ms, so the drop can land straight on a slot
  row. Raycasts are throttled to `RAYCAST_THROTTLE_MS = 50`, and the drop
  overlay's magnet target is consulted **first** — the raycast only serves
  geometry hits outside the magnet radius. A cancelled drag closes an
  auto-opened popover again; a successful drop keeps it open.
- **`src/plugins/signal-bind/drop-target-overlay.ts`** — the in-scene marker
  layer, capped at `MAX_HIGHLIGHTS = 50` targets nearest to the camera, with
  `NEAREST_MAGNET_RADIUS_PX = 42` as the magnet radius for the active marker.

#### During a drag the scene shows only compatible plugs

While a signal drag runs, `SignalBadgeController` deactivates itself and removes
its badges, leaving the payload-filtered `drop-target-overlay` as the only marker
layer in the scene. `enumerateAllBindableTargets()` takes no payload and cannot
filter, so leaving both layers up made every bindable plug light up for a signal
only a few of them could accept.

The controller subscribes to the **drag phase** (`subscribeSignalDrag`), not to
the link mode's `active` flag: with signal linking explicitly switched on,
`active` stays true across drag start and end, so a link-mode subscription would
never learn that a drag is running.

### Vocabulary: which word means what

Four taxonomies describe "is this connected, and who writes it?". They coexist
because each has a different SUBJECT; the shared wordings live in
`src/core/hmi/signal-vocabulary.ts`.

| Term | Taxonomy | Subject | Where it appears |
|------|----------|---------|------------------|
| `Not linked` | `ElementBindingState.unbound` | one element | 3D badge label (`userData.rvSignalBadgeLabel`), popover header, announcer sentence start |
| `– not linked` | same lexeme, value register | one slot | slot-row assignment cell |
| `Live controlled` | `ElementBindingState.live` | one element (aggregate) | 3D badge label (`userData.rvSignalBadgeLabel`), popover header |
| `Pending — waiting for CONNECT` | `ElementBindingState.pending` | one element | 3D badge label (`userData.rvSignalBadgeLabel`), popover header |
| `Source disconnected` | `ElementBindingState.disconnected` | one element | 3D badge label (`userData.rvSignalBadgeLabel`), popover header |
| `Conflict` | `ElementBindingState.conflict` | one element | 3D badge label (`userData.rvSignalBadgeLabel`), popover header |
| `live`, `live · hold`, `live · local` | `SlotLiveness` + authority | one slot's binding | slot-row status token (level 6/7) |
| `pending`, `disconnected`, `conflict` | `SlotLiveness` | one slot's binding | slot-row status token (level 5/4/1) |
| `bound` | slot authority | one slot | slot-row status token (level 8, the fallback) |
| `forced`, `remote` | slot authority / remote layer | one slot's write lock | slot-row status token (level 3/2) |
| `live`, `supplied`, `local`, `stale`, `no source` | `SignalActivity` | one signal's supply | `activityLabel()`; `activityStatusHint()` renders `stale` / `no data` in the CONNECT signal list |

Reading the overlaps:

- **`Live controlled` (element) vs. `live` (slot)** can be on screen together —
  the popover header states the element is live-controlled while its rows carry a
  per-slot `live` token. That is a level distinction, not a duplicate: the header
  aggregates, the token is per binding. The registers are kept apart on purpose
  (sentence-case status label vs. lowercase chip token).
- **`SignalActivity.live` (signal) vs. the two above** is a third level, upstream
  of any binding: it says the signal is supplied at all. It keeps its own
  lowercase compact wording; folding it into `Live controlled` would erase
  exactly that distinction.
- **`Not linked` vs. `– not linked`** is one lexeme in two sentence positions. A
  standalone status label and a sentence start are capitalised, a value cell after
  a dash is not. Both constants live in `signal-vocabulary.ts`, so the casing is
  one decision rather than three literals.
- **Element-state labels are ONE record.** `BINDING_STATE_LABEL` backs both the
  3D badge sprite (`SIGNAL_BADGE_STATE_LABEL`) and the popover header
  (`STATE_LABEL`) by alias, so a badge and the popover it opens cannot word the
  same element differently.
- **Authority sentences are ONE set, at two lengths.** `AUTHORITY_SENTENCE`
  states the bare fact; the roomier slot-row tooltip appends the consequence
  clause from `AUTHORITY_CONSEQUENCE` (`authorityExplanation()`), the compact
  signal-tooltip note does not. The note is therefore a prefix of the tooltip,
  never a rewording of it. None of the sentences names CONNECT: an `internal`
  mapping relaying a model signal claims `bound` just the same.

### Internal signal sources (`sourceKind`)

A `SignalMapping` carries an optional `sourceKind: 'connect' | 'internal'`.
Mappings persisted before this field exist without it and are interpreted as
`'connect'` at every read site through `mappingSourceKind()`
(`rv-layout-store.ts`). An `'internal'` mapping relays FROM a SignalStore model
signal INTO the slot — the raw `componentRef` field in the GLB extras is never
rewritten. Internal bindings are their own provider: they are live as soon as
the source signal exists in the store, also during an active CONNECT session,
and they receive the same simulation-time hold when the source vanishes
(model switch). The picker offers both groups — "CONNECT (live)" from the
connect store and "Model signals" from the SignalStore (provider-less
entries), excluding the slot's own target signal.

The persisted Slot → Signal record is identified by its component — in memory
`componentPath`, persisted as `componentAddress` since plan-769 (doc-persistence §1.5) —
`kind`, and `slot`; its `signal` field names the assigned source and `sourceKind`
defines how that name is resolved. For a `mapped-signal` row, `targetName`
continues to identify the authored model-side destination. Assigning another
internal signal therefore adds a runtime relay instead of replacing the
authored destination or mutating the GLB.

The relay flush (`_flushWrites`) is a drain loop: the pending-write object is
swapped against a fresh one before each `setMany`, so writes queued by a chain
binding during the synchronous notify still land in the same tick. A cycle cap
(`MAX_FLUSH_DRAIN_CYCLES`) bounds pathological relay cycles with a dev
warning.

Node-target persistence (`SignalLinks.Mappings` + `persistFieldOp`) keys its
runtime adapter by `Object3D` identity (WeakMap). A model reload creates new
node objects, so runtime state never leaks across reloads — the new adapter
re-seeds from the node's `SignalLinks.Mappings` rv_extras on first read.

### Recorded-drive handoff

Recording playback yields as one unit when any drive in its recording becomes
live-controlled. The scheduler checks this every simulation tick, even while
playback is paused or excluded by `ActiveOnly`, then stops playback and clears
`positionOverwrite` on every bound recording drive. The current frame and time
accumulator are preserved so the recording remains resumable after the live
binding is removed.

While any recorded drive remains live-controlled, both normal playback starts
and named replay sequences are rejected. `ReplayRecording` therefore reports
`IsReplaying=false` for a rejected trigger. Feedback-only bindings do not take
control and do not stop playback.

### First-link notice

`first-link-notice.ts` exists because the handoff above is invisible to a user
who has just linked their first signal: claiming a slot raises `liveControlled`,
the model's internal control stops driving it, and in the demo model that halts
the single LogicStep sequence plus the drives replay
(`rv-drives-playback.ts` bails out as soon as ONE recorded drive is live
controlled). Read without explanation, the stopped model looks like a defect.

`noteSignalMappingsWritten(prev, next)` fires the one-time overlay on the
`0 → n` transition, once per page load. It is wired only to mappings written
through the UI — restoring persisted mappings on model load goes through
`syncNodeSignalBindingPersistence`, never `write()`, so loading a prepared scene
stays silent.

```
 GLB (rv_extras)              CONNECT / Interface (WS/MQTT/TcHmi)
      │                                    │
      │ PLCOutputBool, PLCInputFloat...    │ import_answer / data messages
      │ ConnectSignal refs                 │ bufferIncoming()
      ▼                                    ▼
┌──────────────────────────────────────────────────────────────┐
│                       SIGNALSTORE                            │
│  byName:    Map<signalName, boolean | number>                │
│  pathToName: Map<hierarchyPath, signalName>                  │
│  subscribe(name, cb) → unsubscribe                           │
│  set(name, value) — equality check, then notify              │
│  setMany(batch) — atomic: all values first, then listeners   │
│  version — monotonic counter for polling optimization        │
└─────┬──────────┬──────────┬──────────┬───────────────────────┘
      │          │          │          │
   WIRING    DRIVES     SENSORS    LOGICSTEPS
   Connect   Behaviors  AABB/Ray   WaitFor/Set
   Signal    read/write collision  signal conditions
      │          │          │          │
      └──────────┴──────────┴──────────┘
                     │
              ┌──────┴──────┐
              │ REACT HOOKS │
              │ useSignal   │  ← event-driven (per-change)
              │ useSignalTick│ ← polling (200ms, version check)
              │ useDrives   │  ← model-loaded event
              │ useSensorSt │  ← sensor-changed event
              └─────────────┘
                     │
                     ▼
              React Components
              (re-render on change)
```

---

## 2. GLB Import — rv_extras to SignalStore

### 2.1 Signal Types in rv_extras

The Unity GLB exporter embeds signal definitions in each node's `userData.realvirtual`:

```json
{
  "PLCOutputBool": {
    "Status": { "Value": false },
    "Name": "ConveyorStart"
  },
  "PLCInputFloat": {
    "Status": { "Value": 100.0 },
    "Name": "DriveSpeed"
  }
}
```

**Six signal types** are recognized:

| rv_extras Key | SignalType | Direction | Meaning |
|---------------|-----------|-----------|---------|
| `PLCOutputBool` | bool | output (PLC writes) | Viewer reads this signal |
| `PLCInputBool` | bool | input (Viewer writes) | Viewer writes this signal |
| `PLCOutputFloat` | float | output | Numeric output from PLC |
| `PLCInputFloat` | float | input | Numeric input to PLC |
| `PLCOutputInt` | int | output | Integer output from PLC |
| `PLCInputInt` | int | input | Integer input to PLC |

**Direction convention** (from PLC perspective, identical to Unity C#):
- **Output** = PLC writes → Viewer reads (e.g., sensor state, encoder position)
- **Input** = Viewer writes → PLC reads (e.g., start button, speed setpoint)

### 2.2 Two-Phase Loading (Awake/Start)

The scene loader (`rv-scene-loader.ts`) processes components in two phases, mirroring Unity's `Awake()`/`Start()` lifecycle:

**Phase 1 — Awake (Construct + Register):**

```
traverseAndRegister(root):
  for each node with userData.realvirtual:
    1. Parse signal types → signalStore.register(name, path, initialValue)
    2. Construct component via registered factory (ComponentRegistry)
    3. Apply schema: map rv_extras fields → TypeScript instance properties
    4. Add to pending[] for Phase 2
```

**Phase 2 — Start (Initialize + Wire):**

```
initializeComponents(pending):
  for each pending component:
    1. Resolve ComponentRefs → signal addresses, sensor/drive instances
    2. Call component.init(context) → components wire their signals
```

**Why two phases?** ComponentRefs (e.g., Drive referencing a Sensor) can only be resolved after ALL nodes are constructed. Phase 2 runs after the full tree is built, so forward references work.

### 2.3 Signal Name Resolution

When registering a signal, the name is determined by priority:

1. Explicit `Name` field in rv_extras (highest priority)
2. Node alias (handles Three.js name deduplication like `Sensor_1`, `Sensor_2`)
3. Node name (fallback)

**Step 2 uses the RAW glTF name** — the spelling the file authored, before Three.js sanitized
it. That is the spelling the live interface (MQTT / realvirtual CONNECT) addresses, so a
Siemens symbol `MC04.01I00W` on a node Three.js had to deduplicate registers as `MC04.01I00W`
and not `MC0401I00W`.

> **Behaviour change (plan-734, was a bug).** Before this, step 2 handed over the *sanitized*
> spelling, so a deduplicated signal node with an empty `Name` field registered under a name the
> PLC could never write to. A signal is affected only if all three hold: no explicit `Name`
> field, its node name collides file-globally after sanitization, **and** the raw name contains
> whitespace or one of `[ ] . : /`. Measured across all 25 private project GLBs: **zero**
> signals change name.
>
> If such a signal did exist, one thing would not follow it: a layout-planner binding saved
> *before* the fix stores the SignalStore **name** (`SignalMapping.signal`,
> `carrierSignalName`), and the store has a path alias but no *name* alias. The binding would be
> reported as orphaned — fail-closed, no data loss, no crash — and has to be re-bound once. The
> raw name is the correct one; the old binding pointed at a name that never worked.

### 2.4 The symbol IS the key — local name vs. runtime name

> **Development preview (plan-2713 P1).** Placement-local naming applies only with
> `isReleased('signals.placementLocal')`; the gate stays at stage `development`.
> With the gate closed, existing names (including authored leading `/`), bindings and
> Problems remain unchanged. `Global` and `@local` are read and saved losslessly in either
> case; their new semantics apply only with the gate open.

A PLC signal is identified by its **symbol name** (`DB_FG01.Conveyor.Start`). That name is the
primary key for the user, for the HMI, for the logic and for the coupling to an interface. The
**communication address** (an S7 `DB10.DBX4.1`, a Modbus `HR40001`, an MQTT process-image `%IW13`,
an OPC-UA NodeId) is **not** part of the model: it lives in CONNECT as
`SignalConfig.ProtocolAddress` and is never written into a GLB.

There are two spellings of a signal's name, and keeping them apart is what makes a placed asset
behave:

| | What it is | Where it lives |
|---|---|---|
| **local name** | the asset-local symbol, exactly as authored | persisted in `rv_extras.<PLC*>.Name` |
| **runtime name** | the SignalStore key, what CONNECT couples to | computed at registration |

One function computes both — `resolveSignalName(node, sigData, override)` in
`rv-signal-construction.ts`, used by the loader (`registerSignal`), by `addSignal()`, by
`registerBehaviorSignals()` and by the editor sync, so a name is scoped **exactly once** no matter
where the node came from:

```typescript
resolveSignalName(node, sigData, override)
  → { local: string; runtime: string; generated: boolean }

local    = sigData.Name || override || node.name
generated = sigData.Generated === true
runtime  = generated ? scopeSignalName(instanceScope(node), local)
         : !isReleased('signals.placementLocal') ? local
         : sigData.Global === true ? scopeSignalName('', local)
         : resolveSignalAccessName(node, local)
```

- **Authored signals are local in placements with the gate open.** A signal named `Start`
  registers as `Station1.Start` or `Station2.Start` in two placements of the same part.
  `Global: true` (boolean, default `false`, on all eight `PLC*` types) or a leading `/`
  selects a global runtime key. The local name stays unchanged in the file. Outside placements,
  ordinary authored names stay raw. This deliberately replaces plan-589's compatibility promise
  for authored names inside placements (plan-2713 D3); with the gate closed that promise remains.
- **Generated signals are scoped once.** Signals the runtime creates — `addSignal()`, behavior
  signals — are instance-scoped (`Cell.Flow.Run`), so two placed copies of the same asset never
  collide on a name nobody typed. They persist the **local** name plus `Generated: true`, so a
  reload re-derives the same runtime name instead of scoping an already-scoped one.

**Signal metadata** (plans 2793 and 2794). The model owns the node name, symbol,
`Comment`, display `Unit` and reserved `Format`. The latter two fields are optional.
CONNECT owns the interface, `protocolAddress` and PLC comment. Read the selected
PLC source through the index. Resolve ambiguous sources explicitly for edits.
An FMU supplies its own description, physical unit and variable metadata.

In `src/core/engine/rv-signal-meta-view.ts`, `signalMetaView` takes the first
nonblank comment from the model and then the PLC, omitting the field if both
are blank. Its physical unit pair stays with the source. For display, `labelOf`
tries those comments, the FMU description, node name and finally the symbol.
`unitOf` takes the model unit, then the FMU unit. Neither changes conversion.
Refreshing CONNECT leaves the authored model description intact.
Badges, pickers, slot assignments, metadata rows, search results and Collect
displays use the label unless an explicit caption takes priority. Signal search
also matches both comments and the controller address. `web_signal_status`
returns `label` and includes nonblank `modelComment` and `plcComment` separately.

**`Generated` is provenance, and it is persistent.** The flag sits in `rv_extras.<PLC*>` next to
`Comment` and `OriginDataType` (`rv-extras-validator.ts`) and survives the GLB export; absent =
authored. Legacy assets carry no flag: the loader initially uses the authored naming rule above, the generator runs again
on load and writes name plus flag, and `register()` moves the path's ownership so the initial
registration is released — the "ghost registration after reload" that behaviour used to leave behind is gone.

**Name matrix (plan-2713 F16).** `P` is the placement's effective `instanceScope(node)`,
including nested scopes. Registration and access must compute the same runtime key:

| Declaration or access | Gate open | Gate closed |
|---|---|---|
| Authored `Name` in placement `P`, no Global | `P.Name` | `Name` |
| Authored `Name` with `Global: true` | `Name` | `Name` |
| Authored `/Name` | `Name` (slash removed) | `/Name` verbatim |
| Generated `Name` in placement `P` | `P.Name` | `P.Name` |
| Ordinary authored `Name` outside a placement | `Name` | `Name` |
| ST `@signal: X` | `X`, explicit global target | Existing raw `X` binding |
| ST `@local: A.B` in `P` | Only `P.A.B` | Pragma preserved; no placement-local semantics |
| Plain ST external `X` in `P` | Only `P.X` | Existing raw `X` binding |
| Script/panel `"X"` in `P` | Only `P.X` | `X` verbatim |
| Script/panel `"/X"` | `X` | `/X` verbatim |

Generated signals outside placements retain their existing `instanceScope` rule, including
explicit markers. A leading slash is removed by `scopeSignalName` on that existing path too.
`Global` changes registration; it does not make an unqualified access inside a placement
global. Use ST `@signal` or script/panel `/X` to access the global key explicitly.

The shared Core helpers live in `rv-signal-placement-scope.ts`:
`signalPlacementScopeNode(node)` classifies placements, including integrated ones, and
`resolveSignalAccessName(node, name)` resolves script/panel names. Neither probes the store
for an alternative name. ST binding belongs to the Private PLC feature
(`plc-bound-name.ts`), not Core; see [PLC Signal Binding](doc-plc-programming.md#signal-binding).
Plain externals inside a placement and explicit `@local` bind only locally. A missing local
target produces `plc-bind-local-missing`, never fallback to a global namesake. The runner's
automatically created outputs use scoped names and `Generated: true`. System inputs, GVL
signals (including arrays) and internal `%M` retain the exceptions in binding table F3a.
Bindings are resolved once when binding, then reused for scans, DES read sets and the
signal-usage index.

**Collisions.** With the gate closed, identical authored placements still share the raw name
and produce the existing `signal-name-collision` warning. With the gate open, local names in
different scopes are distinct. If a collision remains and its runtime key is an `@signal`
target, carries `Global`, or is supplied by CONNECT, Problems reports an error; otherwise
it remains a warning (F7). The CONNECT condition is checked again when an interface connects.

**Embedded copies: the `InstanceScope` marker (plan-559 Phase 2a).** Copies of an asset that are
part of the document itself — not placements — have no placement root, so their generated signals
are not scoped and every copy registers the same name (eight embedded AGVs, one `Agv.Run`). An
`InstanceScope` component on the root of each copy opens the same kind of scope a placement root
does: `instanceScope()` (`rv-instance-scope.ts`) adds the NAME of the marker's `PrefixNode` — the
marker node itself when the field is empty — as one more link of the scope chain, so generated names
become `<prefix>.<name>`. `PrefixNode` is resolved without a registry (signals are named during the
load traversal): as written or root-inclusive, relative to the marker node and then each ancestor,
innermost hit first, `_N`-deduplicated names accepted; unresolved falls back to the node's own name
with a console warning. Authored names stay raw here too, and without a marker nothing changes. Two
report-only warnings come with it (they never rename or refuse anything): **`instance-signal-collision`**
— one Problems entry per name that several nodes OUTSIDE any placement register, with every node
path (raised in `registerSignal` and in `registerBehaviorSignals`, at load / bind time only, behind
the same allocation-free `ownerPathCount < 2` early-out); and **`path-id-collision`** — two path
nodes registering the same path id (raised in `RVPathComponent.init` / `reapplyConfig` right before
`register()`; ids stay global, the last registration keeps winning). Both entries are dropped when
another document starts loading; a path's entry also when the path leaves the scene. Inside a
placement the collision severity follows the gated rule above.

**Integrated placements (F14).** A node with both `InstanceScope` and
`IntegratedReference` counts as a placement for authored signals, ST, scripts and panels.
`P.Start` stays `P.Start` through integration, save/load and restoring the reference. A plain
`InstanceScope` marker without `IntegratedReference` still scopes generated signals only;
it does not localise authored signals. Renaming after integration needs the P2 refactoring.

**Migration and scope changes.** If CONNECT carries a former raw name that the model no longer
registers because it is now scoped, `placement-signal-scoped` shows old and new names (F8).
Check the CONNECT mapping or mark a real plant interface Global. In P1 a Global edit changes
the stored field only; the registered runtime name changes after reload. Problems immediately
reports `signal-scope-changed` with the old and next runtime name
("Signal name changes on reload — check bindings"). This applies to Inspector edits, commands
and Undo/Redo; it is not a live rename. Check bindings before reload.

> **The name is not a plain field.** `editor.signalSetField` still refuses `Name`: the store
> registration, every by-name reference and every CONNECT entry couple by it. A rename is a
> refactoring with preview, journal and undo — `editor.signalRename` (§2.6, plan-590).

### 2.5 Editor edits reach the store — the editor sync

The loader registers signals once. Editor mutations — add/remove a `PLC*` component, delete or
restore a parent subtree, rename, reparent, edit a field, and every undo/redo branch of those —
used to leave the store untouched, so a signal created in the editor did not exist for the HMI, the
behaviors or a live interface until the next reload.

`rv-signal-editor-sync.ts` closes that gap, and its identity is the **node object**, not the path:

- `registerSignal` records a snapshot per node (`trackedSignalOf` / `setTrackedSignal`, a `WeakMap`
  per store) holding `{type, name, path, override?, comment?, originDataType?}`.
- After a mutation the executor calls `syncSignalSubtree(host, root)` on the subtree it touched.
  The desired state is derived from what is true **now** — the node is live (the NodeRegistry has a
  path for it), it carries a `PLC*` record, and its runtime name is `resolveSignalName(…)` — and
  diffed against the snapshot. The snapshot holds the **old** path, which is exactly why rename and
  delete need no pre-mutation hook: the old path can no longer be computed, but it was recorded.
  A trashed subtree is unregistered, so it is never re-registered by the sync.
- New identity first, old one released second, so a pure path move (renaming or reparenting an
  ancestor) keeps value, force pin and subscribers.
- `syncSignalSubtree` is idempotent, and `setSignalEditorSyncEnabled(false)` is the kill switch.

**Ownership rule — a name outlives its path.** Removal is the store's job,
`SignalStore.unregisterPath(path, expectedName?)` → `'none' | 'path' | 'name'`, backed by the index
`pathsByName: Map<name, Set<canonical path>>`:

- The **name** (value, type, meta, force pin, timestamps, writer telemetry) is dropped only when no
  owner is left — no other model path (two `/`-global declarations are two owners) and no interface
  (a provider entry, or the placeholder path `__iface__/<name>`).
- An interface-owned name that loses its last model path falls back to `__iface__/<name>`, which is
  precisely the state an interface-only symbol has. So deleting a bound model node does not delete
  the PLC's signal.
- **Listener sets are never removed.** They belong to the subscribers — a drive, an HMI widget, an
  interface's outgoing subscription — and keeping them is what makes undo symmetric: a restored
  node re-registers the name and every existing subscriber is live again without re-binding.
- `register()` **moves** path ownership: registering a path under a different name takes that owner
  away from the old name.
- There is deliberately no public `unregister(name)`.

**One event per edit.** `applyForward` / `applyInverse` wrap each op in
`beginSignalSyncWave` / `endSignalSyncWave`, so a composite op that touches a hundred nodes emits
**one** `SignalStore.onCatalogChanged(change)` carrying four lists:

```typescript
interface SignalCatalogChange {
  registered: string[];   // (re-)registered at a new or changed path
  released:   string[];   // lost one model path, still owned
  removed:    string[];   // no owner left, gone from the store
  metaChanged: string[];  // Comment / OriginDataType / Unit / Format set, unset, undone or redone
}
```

`metaChanged` exists because a descriptive change leaves the catalog identical but the reconcile
report (§6.5) different. Live interfaces listen to the same event: they rebuild their descriptors
and subscriptions and purge `pendingIncoming` / `dirtyOutgoing` for names that are gone, rather than
moving listeners around.

### 2.6 Renaming a signal — planner, coordinator, journal (plan-590)

**Placement-local preview (plan-2713 P1, gate `signals.placementLocal`).** The single-signal
rename workflow below remains the existing refactoring. Changing `Global` in P1 saves the
field, including Undo/Redo, but keeps the active runtime name until reload. It emits
`signal-scope-changed` with the current and next names; it does not run the rename coordinator
or rewrite implicit ST bindings into `@signal`. After reload, `placement-signal-scoped`
identifies former raw CONNECT names no longer registered by the model (§2.4).

**P2, not part of this preview:** scope-changing renames of placements (including nested and
integrated placements), `InstanceScope`/`PrefixNode`, and live Global changes need a batch
refactoring over all affected runtime names. That refactoring must journal documents, CONNECT,
ST pragmas, placed mappings, Store and historian together, compensate failures and expose one
Undo step. Local `PLC*.Name` values and implicit local ST declarations must remain local;
Global changes must also rewrite the affected ST declarations. P1 does not provide those
guarantees for scope-changing renames. The gate remains development-only until P2 is complete;
a stage change additionally requires Thomas or Vincent's instruction (F11, D9).

A rename changes `rv_extras.<PLC*>.Name` of ONE signal node and carries every reference that
couples **by name** along. The node is never renamed, so every reference **by path**
(`ComponentReference`: WebVisibility, ConnectSignal, Zone, Lamp, LogicStep, Drive, recordings)
stays valid by construction and is only counted in the preview.

**Where it starts.** The inspector's **Signal** section: the name row is no inline editor — a click
on the name (or its rename button) opens `SignalRenameDialog`, a view of the command
`editor.signalRename {path, newName, dryRun?, confirmWireChange?}`. The MCP tool
`web_editor_signal_rename` is the other view of the same command. The command has scope `none`:
it runs in the asset editor (the `AssetDocument` is the model document, there is no overlay) and in
the scene (the `SceneStore` is model and overlay document) — `signalRenameEnvironmentFor`
(`src/core/hmi/signal-rename-wiring.ts`) decides per call. A signal inside a placement is renamed in
the asset that defines it, never in the placement.

**1 — Plan (side-effect free).** `planSignalRename(viewer, path, newName, env)`
(`src/core/engine/rv-signal-rename.ts`) produces `SignalRenamePlan {oldName, newName, steps,
wireChanges, warnings, blockers, renameRevision, owners, scope, connect, counts,
requiresWireConfirmation, ok}`. The only call out is the CONNECT dry run. One step per write,
grouped by kind (the dialog shows one row per kind with its count; `dryRun` returns the same
preview without the step payloads, `summarizeSignalRenamePlan`):

| Step kind | What is rewritten | Undone through |
|---|---|---|
| `signal-name` | `rv_extras.<PLC*>.Name` of the node | the document entry |
| `string-field` | legacy by-name fields (`WebSensor`, `ConnectSignal`) whose value IS the old name | the document entry |
| `operator-panel` | the signal fields of `WebOperatorPanel.Config`, format kept | the document entry |
| `metadata` | `<signal>` tags in `RuntimeMetadata.content` | the document entry |
| `plc-program` | the ST declaration's pragma `(* @signal: … *)` — replaced or appended; identifiers in the body stay (private PLC seam, compiled and checked before the write) | the document entry |
| `signal-link` | overlay `SignalLinks.Mappings` (`signal`, `carrierSignalName`) | the overlay entry |
| `placed-mapping` | planner placements' `signalMappings` | the journal |
| `historian` | the trend selection (a NEW series under the new name — no data migration) | the journal |
| `connect` | every interface / topic signal list and both sides of `Mappings[]` in CONNECT | the journal (inverse rename) |
| `path-reference` | nothing — informational count | — |

**Blockers** (fail closed; any blocker locks the dialog's Rename button and refuses the command):
an empty / white-space / control-character name, the current name, a name that is taken, a
generated signal (`Generated: true` — behaviors, material flow), an FMU signal, a signal inside a
placement, more than one model owner of the old name (raw authored names can still collide with
the gate closed or for explicit globals — the dialog lists the paths), a rename already pending, an operator panel whose config cannot be
parsed, ST that would not compile or is ambiguous, CONNECT unreachable, an old CONNECT without the
endpoint whose configuration uses the name, a CONNECT name collision.

**Wire changes** — a name that travels on the wire: an MQTT `Json` key, the name used as address on
PLCSIM Advanced / SHM / WebSocket Realtime / ABB / WINMOD / PVI when the address is empty, a mirror
topic, mirror membership entered or left — come from the CONNECT dry run and need
`confirmWireChange` (the dialog's mandatory "I understand").

**Completeness scope** — stated in every preview: the open document, its scene overlay, planner
bindings, the historian selection and the active CONNECT configuration. Assets that are not loaded,
other scenes, other projects and inactive CONNECT profiles are not searched (an inactive profile
that still uses the name produces a warning).

**2 — Apply (the coordinator).** `SignalRenameCoordinator`
(`src/core/engine/rv-signal-rename-coordinator.ts`, one per viewer via
`signalRenameCoordinatorFor`) runs a plan in this order:

1. journal entry `{state:'started', before:{history heads, redo branches, placements, historian}}`
   — BEFORE the first side effect;
2. `signalStore.beginRename(old, new)` — the rename/sync contract below;
3. CONNECT `POST /config/signals/rename` with the plan's `renameRevision` and a fresh
   `operationId`. 409 → nothing changed, journal `aborted`. No answer → `GET
   /config/signals/rename/{operationId}` until the outcome is known; if it stays unknown the
   journal is `unknown`, further renames are locked and a Problems error with **Re-check**
   (`editor.signalRenameRecheck`) appears;
4. per document ONE transaction tagged `meta.journalId` containing every persisted change of that
   document (the name first — the editor sync moves the store with it — then fields, panels,
   metadata, ST code via the private PLC seam's `writePlcCode`, overlay mappings);
5. placements and historian selection (journal only); `endRename(commit)`, journal `committed`.

A failure after step 3 runs the **reverse phase**: `beginRename(new, old)` first (so the editor
sync migrates back instead of releasing and re-registering — value, force, listeners and writers
stay), every committed document entry is replayed backwards (`RvDocument.replayHistory`, no new
history) and its redo branch restored from the journal, placements and historian come back from
`before`, and CONNECT gets the inverse rename with a NEW operation id. A reverse step that fails
leaves the entry `inconsistent` with a Problems error `signal-rename-inconsistent` and **Repair**
(`editor.signalRenameRepair`), which retries what is still pending (CONNECT, placements,
historian).

**Rename/sync contract.** `SignalStore.renameSignal(old, new)` migrates every name-keyed map
(value, type, meta, listeners, forces, timestamps, providers, writer inventory, conflicts) and
fires `onCatalogChanged`; it is idempotent and throws on a taken name. While a rename is announced
(`beginRename`), the editor sync turns "snapshot `old`, desired `new`" into `renameSignal` instead
of register + release, interface rediscovery skips both names (`isRenamePending`), and a gateway
`catalog_changed` arriving in the middle is applied after `endRename`. `endRename('abort')` restores
nothing by itself — taking a rename back is always the reverse phase.

**3 — Undo / redo.** The coordinator is the **history interceptor** of every document it writes to
(`RvDocument.setHistoryInterceptor`). `installSignalRenameWiring(viewer)` (called once in
`main.ts`) also attaches it to the planner's document and to every document the editor OPENS, so
a tagged entry from a reloaded session — whose journal is gone — is **refused** instead of being
undone model-only. Undoing a tagged entry from any of its documents runs the reverse phase as a
whole (CONNECT, all documents, placements, historian) after checking that every involved document
still has the rename on top with the journal's head; the stacks of all documents move exactly once
on success. A refused undo / redo leaves every stack as it was and is said as a toast, read from
`RvDocument.lastHistoryInterception` (`{journalId, direction, verdict}`). Redo is the forward phase
over `replayHistory(…, 'redo')`.

**4 — Save / reload.** The rename is ordinary document state: the new `Name`, the rewritten by-name
fields and the untouched path references are exported with the GLB and register the new name at the
same node path on the next load (`tests/signal-rename-save-reload.test.ts`). The journal itself is
session state and is not persisted — which is exactly why an orphaned tagged entry is refused.

Tests: `signal-rename-plan`, `-owners`, `-plan.perf` (planner); `signal-store-rename.node`,
`signal-rename-sync.node`, `signal-rename-live` (store, interfaces); `signal-rename-coordinator`,
`-rollback`, `-history`, `-wiring` (coordinator, journal, undo); `browser/signal-rename-dialog`
(dialog); `../realvirtual-WebViewer-Private~/tests/signal-rename-commands` and `plc-signal-rename`
(commands, ST seam). CONNECT side: `doc-connect-interfaces.md` § *Signal rename*.

---

### Batch rename execution (development preview, plan-2713 P2)

<!-- draft: true -->

With `signals.placementLocal` active, placement/marker renames, `PrefixNode` changes
and `Global` toggles produce one batch of runtime name pairs. The coordinator owns
one journal and one transaction per affected document; undo/redo compensates the
whole edit across documents, CONNECT, the store, panels and historian selection.
Local `PLC*.Name` fields and moving local ST declarations stay unchanged. Explicit
ST globals (`@signal: P.Start`) follow the runtime rename; `/P.Start` in a panel is
resolved with that panel's owner context and becomes `/Q.Start`. A Global toggle
converts local access to explicit global access, or back within the same placement.

`SignalRenameCoordinator.planBatch(trigger)` previews the scope edit;
`renameBatch(plan, options)` executes it, applying the trigger first. Dependent
writes retain captured node objects across changed paths, including same-named PLC
programs. A single `apply(plan)` uses the same body with one pair when gated. With
the gate closed, it retains the legacy single-rename path and batches refuse.

Preview every pair before applying any. Chains, swaps, cycles, duplicate targets,
shared source owners (including foreign owners outside the placement), changed
owner sets, stale fields and open document transactions are refused before mutation.
Component/node and reference-override resets refuse only when their combined
candidate produces a runtime name pair; otherwise they keep their normal undo step.
Individual scope field reset runs through `signal.scopeField.set` with `reset:true`.
Old unjournaled scope-changing history entries are guarded before replay.

CONNECT calls chain the preceding revision. Each pair journals its own forward and
backward state, operation id and before/after revision before the call. Rejection
compensates earlier pairs; failed-after-persist also compensates the current pair.
An unknown forward or inverse call locks the whole batch. Re-check resolves that
pair and resumes reverse-order compensation; successful inverse calls are not
repeated. Documents are restored after unknown calls have been resolved. A failed
inverse live update stays inconsistent and needs repair. Force pins survive moves,
history replay and compensation. Batch history/recheck/repair makes no CONNECT call
while the gate is closed; an unknown operation keeps its lock.

Fields fold by document, captured object, component and field. The PLC seam is
`planBatchRename(scene, pairs, {keepLocal, scopeRoot})`, returning one edit per program
and its original `prevCode`. Scope moves pass `keepLocal:true`; Global toggles pass
`false` and the enclosing placement as `scopeRoot`. Writes receive
`writePlcCode(target, currentPath, nextCode, {prevCode}, capturedProgramNode)`;
ordinary single renames retain `{signal, absent}` expectations. The adapter must
check original code and compile the result before mutation, resolving bindings with
the program object rather than its display name. Core has no ST parser. Private
8ee047834 already accepts the fifth program argument; its expectation check must
be extended to accept `{prevCode}` in the next Private round.

Planning lives in `src/features/signal-rename-plan.body.ts`; batch execution and
scope-field/history wiring load through dynamic imports. Boot awaits gated wiring
before model editing is available. The gate remains at development pending Private
integration and remote acceptance. No eager budget pin is raised.

### Placement-local naming API (development preview, plan-2713 A1)

`signals.placementLocal` remains at stage `development`. With the gate closed,
existing authored names (including a leading `/`), bindings and collision
problems are unchanged; `Global` is still preserved in the file.

Registration uses `resolveSignalName(node, data, originalName?)` in
`src/core/engine/rv-signal-construction.ts`. With the gate open, authored `X`
inside a placement registers as `Scope.X`; `Global: true` or a leading `/`
selects the global key `X`. Generated signals keep their existing naming rule.
A standalone `InstanceScope` marker alone does not localise authored signals.
An integrated placement has both `InstanceScope` and `IntegratedReference` and
retains its scope through integration and reload.

The shared Core access API is `resolveSignalAccessName(node, name)` in
`src/core/engine/rv-signal-placement-scope.ts`. With the gate open it maps `/X`
to `X`, and `X` to `Scope.X` inside a placement (including an integrated one),
otherwise to `X`. With the gate closed it returns the input verbatim. It does
not inspect the store or fall back to a global name. Call it when binding and
reuse the resolved key for reads, writes and subscriptions. A global authored
signal must be accessed explicitly with `/X` from within a placement.
`signalPlacementScopeNode(node)` exposes the same placement classification to
feature code; callers gate any new behaviour. ST-specific binding stays in the
Private PLC feature. Script/panel adapters and their integration tests follow
in A2/B; A1 supplies and tests the shared API only.

The editor sync uses the same registration rule. A pending P2 Global batch moves
the live registration and suppresses `signal-scope-changed`. A raw P1 field edit
without a pending batch retains its registration snapshot until reload. Scope
owners must redirect or refuse before any generic transaction or optimistic write.

## 3. SignalStore — Central Signal Bus

### 3.1 Data Structure

Simplified — the real class carries more fields (provider provenance, writer
identity, shadow telemetry); this is the shape that explains the dual-key
lookup:

```typescript
class SignalStore {
  private byName = new Map<string, boolean | number>();    // PRIMARY lookup
  private pathToName = new Map<string, string>();           // path → name mapping
  private listeners = new Map<string, Set<Callback>>();     // per-signal subscribers
  private _version = 0;                                     // monotonic change counter
}
```

**Dual-key design:**
- **byName**: Primary access — all reads/writes use signal name
- **pathToName**: Secondary — maps hierarchy paths to signal names (built by `buildIndex()` after load)

### 3.2 Core API

**Reading:**

```typescript
get(name: string): boolean | number | undefined
getBool(name: string): boolean           // coerced
getFloat(name: string): number           // coerced
getByPath(path: string): ...             // resolves path → name → value
```

**Writing:**

```typescript
set(name: string, value: boolean | number): void
  // 1. Equality check — skip if value unchanged
  // 2. Update byName map
  // 3. Increment version counter
  // 4. Notify all listeners for this signal

setMany(updates: Record<string, boolean | number>): void
  // ATOMIC batch: all values written first, then ALL listeners notified
  // Used by interfaces to flush incoming buffer in one shot
```

**Subscribing:**

```typescript
subscribe(name: string, cb: (value) => void): () => void
  // Returns unsubscribe function
  // Callback fires ONLY on actual value change (equality check in set())

subscribeByPath(path: string, cb): () => void
  // Resolves path to name, then subscribes by name
```

### 3.3 Writer identity and shadow telemetry

Production writers use `SignalStore.createWriter(writerId, writerKind)` instead
of retaining the raw `set`, `setByPath`, or `setMany` methods. The writer handle
keeps the existing write semantics and carries a stable identity such as an
interface id, plugin id, component path, behavior scope, or SDK component path.
Built-in writer kinds are `hmi`, `plugin`, `behavior`, `component`, `remote`,
`replay`, `sdk`, `mcp`, `debug`, and `interface`.

This is observation only. Phase 0 does not assign authority, rank writers, or
reject writes. `getWriterInventory()` returns one runtime row per
`(signal, writerId)` pair with a write count and optional slot context;
`resetWriterInventory()` clears only that inventory. Repeated writes reuse the
existing row, so the steady-state write path does not allocate telemetry
objects. A raw compatibility write is reported as writer `unknown`; development
builds attach a one-time stack hint for that pair.

### 3.4 Slot authority — slot level above the channel level

`src/core/engine/rv-slot-authority.ts` names WHO writes a slot. It works on
two distinct levels that must not be conflated:

- **Channel level** (`SignalChannelId` = the SignalStore signal name): values,
  forces, and provider provenance live here. The SignalBindingManager's
  feedback-writer claim (`_claimFeedbackWriter`) also stays on this level —
  exactly one writer per full interface signal key; a second direct-feedback
  binding onto the same key becomes a `conflict`.
- **Slot level** (`SlotId`): write authority lives here. A `SlotId` is the
  NUL-separated 4-tuple `elementId`, `componentPath`, `componentType`, `slot`
  (`makeSlotId()`; NUL because Unity node names regularly contain spaces).
  The `componentType` segment is derived from the active registry instance on
  bind — it is folded into the key only and never persisted; stored
  `SignalMapping`s keep their `componentPath` + `slot` shape, and legacy
  mappings without `kind`/`componentPath` normalize onto the same canonical
  id through the `bind()` backfill path.

A bidirectional index links the levels: `SlotId → SignalChannelId` plus an
incrementally maintained reverse index `SignalChannelId → SlotId[]`. Two slots
bound onto one channel are two authority entries sharing that channel
(fan-out is explicit).

Authority is the union `none | component | bound | forced` (pure derivation in
`deriveSlotAuthority()`); `component` is the claimless default. Claims form a
latent stack: a live binding claims `bound` (released on unbind/disconnect),
an operator force overlays `forced` without displacing the bound claim, and
releasing the force restores `bound` and redispatches the live source value
(the binding manager's `wasForced` edge). Remote ownership (multiuser) is a
separate upstream layer, not a fifth authority value.

SlotIds are allocated only on bind/unbind/claim and cached on the binding —
never in the 60 Hz tick. Per-tick readers of the live-control gate keep a
cached boolean `liveControlled` instance field maintained by the service
(`setInstanceLiveControlled()`); `rv-live-control.ts` remains as a thin
re-export adapter. The viewer owns the lifecycle: `RVViewer.clearModel()`
calls `resetSlotAuthority()` unconditionally on every model switch.

#### Remote ownership and authority ranking

Remote ownership (multiuser) is the upstream layer above the slot authority
union. The full ranking is `remote > forced > bound > component`. The
`MultiuserPlugin` raises the layer via `setRemoteOwnershipActive(true)`
BEFORE the first snapshot signal dispatch (atomic snapshot: any listener
fired by a snapshot value already observes remote-owned drives), keeps it
raised across transport drops (reconnect resumes the same authority), clears
it on `leaveSession()`, and `resetSlotAuthority()` clears it on every model
switch so a new model never inherits foreign ownership.

The remote-vs-force ranking is configured per viewer
(`RVViewerOptions.authorityRanking`):

- `strict` (default) — `remote > forced`: while a remote owner is active, a
  remote write passes THROUGH an operator force (`SignalStore` updates both
  the value and the force pin). The ranking check runs only in the
  already-forced branch of the write path — ordinary writes never pay for it.
- `legacy` — the previous behavior (`forced > remote`) as a pure rollback
  lever without a code revert.

Only the session owner publishes feedback: the `SignalBindingManager` checks
`isOwner` on both the component instance and the drive before any
feedback/write-back to a source — non-owner multiuser clients stay silent.

**Version-skew rollout note:** mixed client versions inside one multiuser
session apply DIFFERENT force rankings (old clients keep `forced > remote`).
Update all clients of a session together when rolling out a viewer version
that changes the ranking or its default.

#### Write gate — shadow first, enforce prepared

Every classified local-simulation write (`component`/`behavior`/`sdk` writer
kinds, excluding the binding relay itself) is checked against the slot
authority using the reverse index `SignalChannelId → SlotId[]`. Conflicts are
recorded deduplicated as `(SlotId, writer, reason)` in the same telemetry
infrastructure as the writer inventory (`SignalStore.getWriteConflicts()`,
cleared by `resetWriterInventory()`); repeated conflicting writes only bump a
counter — the steady-state write path allocates nothing and creates no new
entries. Writes to a forced channel are recorded with reason
`authority-forced`; writes hitting a bound slot claim with reason
`authority-bound`.

The gate mode is `RVViewerOptions.signalWriteGate` / the per-model
`SignalStore.signalWriteGate` property:

- `shadow` (default) — conflicts are recorded, **nothing is rejected**.
- `enforce` — prepared but still not part of any rollout: classified
  writers whose write contradicts the slot authority are dropped. `unknown`
  writers (raw legacy `set`/`setMany` calls) are NEVER rejected, only
  recorded — the raw store API stays legacy-compatible.

Two different things hide behind that last sentence, and they take effect at
different lines:

- a **raw** legacy write uses the `UNKNOWN_WRITER` fallback, whose kind is
  `plugin`. It is not a local-simulation kind, so it leaves the gate on the very
  first check and is never even recorded;
- a **classified** writer that happens to carry the id `unknown` (kind
  `component`) does reach the gate, IS recorded as a conflict, and is still not
  rejected. That exception is what keeps a legacy path from disappearing
  silently once `enforce` goes hot — while leaving it visible in the conflict
  log, which is how such a path gets found and fixed.

#### Slot write roles — command authority vs. feedback authority

A bound slot does not automatically mean "the component must keep its hands
off". Two kinds of slot are bound for opposite reasons:

- a **control** slot is commanded by the PLC (`PLCOutput…` → drive, conveyor),
  so a local write really would fight the binding;
- a **feedback** slot reports model state back (`PLCInput…` ← sensor, position).
  The component is the *producer* of that value; the binding only forwards it.
  Rejecting the component here would empty the very signal being mirrored.

The role is derived in exactly one place, `SignalBindingManager._deriveSlotRole()`
(four stages: direct slot kind → providerless legacy mode → registered store
type → descriptor fallback; otherwise `unknown`). Since plan-353 it is
**mirrored** into the authority service — `registerSlotWriteRole()` on bind and
on every role change, `clearSlotWriteRole()` on unbind, and the whole map is
dropped by `resetSlotAuthority()` on a model switch. The mirror is a
publication, never a second derivation.

`getSlotWriteRole()` defaults to **`control`** for anything unregistered, which
is the conservative direction: a forgotten mirror can only ever be too strict
(the pre-plan-353 behaviour), never grant a right by accident. `unknown` behaves
like `control` for the same reason.

**Fan-out conflict rule (channel-wide, order-independent):** a channel write is
ranked over ALL slots indexed against the channel in a single pass — there is no
early return, because returning at the first claimed slot let a `bound` slot
registered earlier hide a `forced` slot registered later, and mislabelled the
conflict as `authority-bound` either way. The rule:

1. any `forced` slot — or a channel-level operator force — decides
   `authority-forced`, whatever the roles are;
2. otherwise, with at least one `bound` slot and a local-sim writer: every
   `control`/`unknown` bound slot rejects. The write is allowed only when **all**
   bound slots on the channel are `feedback`;
3. otherwise nothing claims the channel → `ok`.

The recorded conflict names the slot of the **deciding** authority, not the
first one seen. The all-feedback case is not logged at all: it is permitted
behaviour, and filling the shadow log with it would bury the conflicts the log
exists to surface.

`SignalStore.canWriteSlot(slotId, writer)` is the synchronous UI companion. Both
it and the write path go through **one** internal decider that returns a scalar
reason code; the `{ allowed, reason }` object is allocated only in
`canWriteSlot()`, at the UI boundary, so the hot path stays allocation-free and
the answer the operator reads cannot drift from the one the store acts on.
`allowed` states whether a write by this writer reaches the store now and
`reason` names the dominating authority —
`authority-forced`, `authority-bound`, `authority-remote`, or `ok`. These
reasons are deliberately distinct from the plan-317 slot-availability reasons
("no model signal"). Three surfaces render them: the inline signal-slot rows of
the property inspector and the 3D badge popover — both through the shared row
builder `slot-row-models.ts`, so they never diverge — plus the signal badge
tooltip (`buildAuthorityNote()`, including the "Force overridden by remote
owner" hint).

**Authority on unbound slots.** A SlotId, its claim entry and its channel-index
entry exist only while a binding is live, so neither `getSlotAuthority()` nor
`canWriteSlot()` can answer for a slot without one. The row builder derives that
case from raw state through the pure `deriveSlotAuthority()`: no claim means
`component`, unless the operator forces the slot's own model signal — a force
needs no binding and would otherwise stay invisible on every unbound slot. The
claimless `component` label is shown only where the row carries an actual
assignment (a model signal or a mapping); on an unlinked row it would merely
restate "– not linked".

### 3.5 Path Resolution (Suffix Matching)

After `buildIndex()`, paths support suffix matching:

```typescript
// Full path: "DemoCell/Signals/ConveyorStart"
// All of these resolve to the same signal:
store.getByPath("DemoCell/Signals/ConveyorStart")  // exact match
store.getByPath("Signals/ConveyorStart")            // suffix match
store.getByPath("ConveyorStart")                    // shortest suffix
```

This allows components to reference signals by short names without knowing the full hierarchy.

---

## 4. Signal Wiring — ConnectSignal

### 4.1 Purpose

`ConnectSignal` (`rv-connect-signal.ts`) creates a one-way signal bridge: when the source signal changes, the value is copied to the target signal (this node's own signal path).

This mirrors Unity's `ConnectSignal` component which wires signals across the hierarchy.

### 4.2 rv_extras Format

```json
{
  "ConnectSignal": {
    "ConnectedSignal": {
      "type": "ComponentReference",
      "path": "Signals/SourceSignal",
      "componentType": "PLCOutputBool"
    }
  }
}
```

### 4.3 Wiring Flow

```typescript
// In init() (Phase 2 — Start):
init(context) {
  const sourceAddr = resolvedRef.signalAddress;  // resolved from ComponentRef
  const thisPath = this.node.userData.rvPath;

  // 1. Subscribe to source signal
  this._unsub = store.subscribeByPath(sourceAddr, (value) => {
  writer.setByPath(thisPath, value);  // copy to self
  });

  // 2. Sync initial value immediately
  const initial = store.getByPath(sourceAddr);
if (initial !== undefined) writer.setByPath(thisPath, initial);
}
```

### 4.4 Wiring Helpers

`rv-signal-wiring.ts` provides shorthand functions that eliminate repetitive subscription boilerplate:

```typescript
// Subscribe a boolean signal to a setter function
wireBoolSignal(store, signalAddress, setter, debugLabel)

// Resolve ComponentRef first, then wire
wireRefBoolSignal(registry, store, componentRef, setter, debugLabel)
```

Used by sensors, safety doors, and other components that need to bind PLC signals to internal state.

---

## 5. Behavior Models — Components Using Signals

### 5.1 Drive

**File:** `rv-drive.ts`

Drives don't directly subscribe to signals. Instead, **DriveBehaviors** read signals and control the drive:

```
DriveBehavior (e.g., Drive_Simple, Drive_Cylinder)
  │
  │ init(): wire signals (JogForward, JogBackward, TargetSpeed, etc.)
  │
  │ update(dt):
  │   read wired signals
  │   set drive.jogForward / drive.targetSpeed / etc.
  │
  ▼
RVDrive
  │
  │ update(dt):
  │   [1] call behaviors[].update(dt)     // behaviors set targets
  │   [2] apply physics (acceleration, limits)
  │   [3] applyToNode()                    // write to Three.js transform
  │   [4] onAfterUpdate?.()               // feedback signals
```

**Signal pattern:**
- **Input signals** (PLC → Drive): JogForward, JogBackward, TargetSpeed, DriveTo
- **Output signals** (Drive → PLC): CurrentPosition, CurrentSpeed, AtTarget, IsAtLimit

### 5.2 Sensor

**File:** `rv-sensor.ts`

Sensors detect MU (Moving Unit) presence via AABB intersection or raycast.

```
init():
  store.register(sensorName, sensorPath, false)
  wireBoolSignal(store, SignalOccupied, setter)

update(dt):
  occupied = checkCollision(MUs)    // AABB or raycast
  store.set(sensorName, occupied)   // → listeners notified → PLC reads this
```

### 5.3 LogicStep

**File:** `rv-logic-step.ts`

LogicSteps form a sequencer (SerialContainer/ParallelContainer):

```
State machine: Idle → Active → Waiting → Finished

Subclasses:
  LogicStep_SetSignalBool:   store.set(signalName, value)    on activate
  LogicStep_WaitForSignalBool: poll store.get(signalName)     each tick
  LogicStep_WaitForSensor:    poll store.get(sensorSignal)    each tick
```

LogicSteps read signals via `store.get()` in their tick function (polling, not subscription) because they need to check conditions synchronously within the simulation loop.

### 5.4 Source / Sink

- **Source**: Subscribes to a start signal → spawns MU when signal goes true
- **Sink**: Destroys MUs that enter its AABB zone

### 5.5 TransportSurface

- Reads a boolean start signal to enable/disable conveyor motion
- Speed comes from a linked Drive's current speed

---

## 6. External Interfaces — CONNECT / Live Mode

### 6.1 Buffer-Flush Pattern

All external interfaces (WebSocket Realtime, MQTT, TwinCAT HMI, CONNECT) use the same pattern defined in `base-industrial-interface.ts`:

```
┌─────────────────────────────────────────────────────────┐
│  Async Protocol Callbacks                                │
│  (WebSocket.onmessage, MQTT.on('message'), etc.)         │
│                                                          │
│  → bufferIncoming({ signalName: value, ... })            │
│    writes to pendingIncoming Map (dedup, last-wins)      │
└──────────────────────┬──────────────────────────────────┘
                       │
  ─── 60 Hz Simulation Loop ───────────────────────────────
                       │
  onFixedUpdatePre(dt):│  ← BEFORE drive physics
    flush pendingIncoming → signalStore.setMany(batch)
    pendingIncoming.clear()
                       │
  [Drive Physics, Sensor Updates, LogicStep Ticks]
                       │
  onFixedUpdatePost(dt):│ ← AFTER drive physics
    drain dirtyOutgoing → sendSignals(outgoing)
    dirtyOutgoing.clear()
                       │
  ─────────────────────────────────────────────────────────
```

**Why buffered?** Async protocol callbacks arrive on the event loop at arbitrary times. The buffer ensures all signal updates are applied atomically at a consistent point in the simulation frame — synchronized with drive physics.

### 6.2 Signal Registration

Registration is **conditional**, not unconditional
(`registerDiscoveredSignals()` in `base-industrial-interface.ts`). A
discovered name that already resolves to a path in the store — most importantly
a GLB **model** signal carrying its real scene path — is skipped:

```typescript
// base-industrial-interface.ts (simplified)
for (const sig of signals) {
  // A model signal already owns this name and its scene path — leave it alone.
  if (this.signalStore.getPath(sig.name) !== undefined) continue;
  signalStore.register(sig.name, `__iface__/${sig.name}`, sig.initialValue, plcType);
}
```

`register()` overwrites `nameToPath`, so re-registering a model signal under the
synthetic `__iface__/` placeholder would clobber `getPath()` and path resolution
for it. The interface only needs the *value* in the store, which the model
signal already provides; live values still flow through `set()`. A pure
interface-only symbol has no path yet and keeps the `__iface__/` placeholder as
before. When both a GLB value and an interface value exist for one name, the
interface value overwrites it on every flush (live-mode override).

Independently of that, every discovered signal is registered for **provenance**
via `signalStore.registerSignalProvider({ interfaceId, topic?, signal }, isConnected)`,
so liveness is evaluated per provider key rather than inferred from a value.

### 6.3 Outgoing Signal Tracking (realvirtual → PLC)

The method is `subscribeToOutgoingSignals()`, and it filters on
`direction === 'input'` — PLC **inputs** are the signals the PLC reads and
realvirtual writes:

```typescript
// simplified
subscribeToOutgoingSignals(signals) {
  for (const sig of signals) {
    if (sig.direction !== 'input') continue;   // only what realvirtual writes
    store.subscribe(sig.name, (value) => {
      // Don't echo back values we just received from the PLC
      if (this.pendingIncoming.has(sig.name)) return;
      this.dirtyOutgoing.set(sig.name, value);
    });
  }
}
```

### 6.4 CONNECT Integration

CONNECT uses the **existing WebSocket Realtime v2 protocol** — from realvirtual WEB's perspective, it's identical to connecting to Unity. realvirtual WEB doesn't know (or care) whether signals come from Unity or CONNECT:

```
Unity + PLC:     PLC → Unity → WebSocket v2 → realvirtual WEB
CONNECT + PLC:   PLC → CONNECT → WebSocket v2 → realvirtual WEB
```

Same protocol, same SignalStore, same React hooks, same behavior models.

### 6.5 Model ↔ gateway reconcile report

The model knows symbols, the gateway knows symbols **and** addresses. The reconcile report
(`src/core/import/rv-signal-reconcile.ts`) answers one question per signal place of one interface
and per model signal: is this coupled, and if not, what is in the way. It is pure — no React, no
store, no fetch — and it **never writes**, not the model and not CONNECT. Every repair is a separate
action the user clicks.

An interface does not hold one flat signal list, so the unit it works on is a **signal place**:

```typescript
interface IfaceSignalSlot {      // rv-iface-signal-slots.ts
  interfaceId: string;
  topic?: string;                // absent = the interface-level `signals` container
  mode?: 'Single' | 'Json' | 'ProcessImage';   // the topic's payload mode
  name: string; type: string; dataType?: string; protocolAddress?: string;
}
```

`collectInterfaceSlots(iface)` yields the flat container first, then one block per topic, and
deliberately does **not** de-duplicate by name: the same name in two MQTT topics is two distinct
places, and collapsing them is the bug the type exists to prevent. The same slot is what the signal
dialog and the inspector read and write, which is how `topics[].signals` became editable at all.

The categories:

| Category | Meaning |
|----------|---------|
| `mapped` | identical name on both sides, type compatible, address where one is required |
| `name-variant` | only a quoting variant matches (`"DB".Member` against `DB.Member`) — never a coupling, carries the other spelling as a suggestion |
| `missing-in-plc` | a model signal no place of this interface carries |
| `plc-only` | a place of this interface no model signal claims |
| `type-mismatch` | same name, incompatible direction, value kind or data type |
| `no-address` | same name, but the gateway requires an address this place has not got |

Two rules make the report trustworthy:

- **`mapped` is exact equality only.** The model signal's runtime name equals `SignalConfig.Name`
  character for character. Nothing is ever matched through a normalisation — the gateway couples by
  that exact string, so a normalised "match" would claim a data flow that does not exist. That is
  what `name-variant` is for.
- **The gateway decides about addresses.** `no-address` is raised only where
  `addressRuleFor(slot, schema) === 'required'` and the place carries no address. The rule comes
  from `GET /interface-types` (`addressRule`, per container and per MQTT topic mode:
  `required` | `name-fallback` | `container-topic` | `none`). **An absent rule — any older gateway —
  means "never said": no requirement, no warning.** It is not a synonym for `none`, which is a
  stated fact about an MQTT Json topic.

`signalTypeCompat` answers `ok` | `mismatch` | `unknown`. It compares direction and value kind, and
the data type **only when both sides state one**, through its own equivalence table (`DINT`/`UDINT`/
`WORD` → Int, `REAL`/`LREAL` → Float, `BOOL` → Bool, `STRING`/`WSTRING` → Text) — a model `DINT`
against a CONNECT `Int` is the normal case and must not warn. A missing type is never a mismatch.

Triggers live in `connect-plugin.tsx` and are debounced by `RECONCILE_DEBOUNCE_MS = 250`, running
only over the interfaces that actually changed: model loaded, `layout-content-added` (placements
bypass the model-loaded hooks), connect-store changes (interface list, signals, topics) and
`SignalStore.onCatalogChanged`. Results land in `connect-store.reconcileReports` keyed by interface
id, as a badge on the interface card, and in the Problems panel under the code `signal-reconcile` —
**one entry per (interface, category)** with the count and the list in its detail, not one entry per
signal. An entry may carry an `action`, which the panel executes as a normal command.

Repairs are explicit commands, each with its MCP tool:

| Command | MCP tool | What it does |
|---------|----------|--------------|
| `editor.signalSetField` | `web_editor_signal_set_field` | `Comment`, `Unit`, `Format`, `OriginDataType`, `Global` and type. Use rename for `Name` |
| `editor.signalSetBinding` | `web_editor_signal_set_binding` | set, change or remove the address/dataType of one slot, written into that slot's own container |
| `editor.signalsCreateFromInterface` | `web_editor_signals_create_from_interface` | creates model signals for `plc-only` rows, taking the CONNECT name **verbatim** as an authored signal, so the result is exactly `mapped`. A CONNECT Text/String place the model cannot register is marked `unsupported type` and not created |
| — | `web_query("signal.reconcile", {})` | read-only: the report itself, per interface or for all of them |
| "Adopt legacy addresses" (`applyAutoMap`) | `web_execute("signal.automapApply", {interfaceId})` (`mode: apply`) | the legacy behaviour as an explicit, merge-only action: addresses proposed from a `Comment` prefix (`"<address> · <text>"`) or the Unity `Metadata`, never overwriting an existing CONNECT entry, offered only on the interface types where it applies (`legacyAdoptProtocolOf`: S7, PLCSIM). Since plan-2025 ONE batch of `signal.upsert{fillEmpty}` (plus the PLCSIM data block filter as `interface.patch`) |
| "Fill addresses from controller" (plan-2025 F11) | — (CONNECT MCP: `interface_signals_apply`) | browses the controller and couples each model signal whose runtime name is **exactly** a discovered `symbolKey`; writes the discovery's `protocolAddress` with `fillEmpty`. Quoting / case variants are only suggested (`name-variant`), a different configured address is `kept`. Offered by capability (`supportsDiscovery`), not by protocol. Pure part: `src/core/import/rv-fill-addresses.ts` |
| "Import address table" (plan-2025 F12) | — (CONNECT MCP: `interface_signals_apply`) | CSV / TSV `name;address[;dataType[;topic]]` for every interface; container per row (topic column) or one for the whole import; unknown, missing or ambiguous containers, address-rule violations, protocol-invalid addresses (`/signals/validate`, ProcessImage locally), disallowed data types and unknown directions are rejected per row in the preview; accepted rows go as ONE batch. Pure part: `src/core/import/rv-address-table-import.ts` |

### K1, K2 and K3: three separate couplings

| Coupling | Identity and persistence | Configuration path |
|---|---|---|
| K1: model signal ↔ interface signal | Exact model runtime name = CONNECT signal `name`; the controller address lives only in CONNECT `protocolAddress` | Browser signal edits, fill and import → `/config/ops`; automation uses CONNECT `interface_signal_list` / `interface_signals_apply` |
| K2: interface ↔ interface | Mirror rule `id`, or mapping `(sourceSignal, destSignal)` pair; stored in CONNECT | Browser bridge editor → `/config/ops`; automation uses CONNECT `bridge_list` / `bridges_apply` |
| K3: component slot ↔ signal | `targetId`, `componentPath`, `slot`; persisted through the viewer binding path | Viewer binding UI or `web_execute` with `signal.bind`; unchanged by the CONNECT write core |
| K3, model connector: model signal → model signal (plan-2227) | A `SignalConnector` (or the older `ConnectSignal`) is a component with two slots: one source (`SourceBool`/`SourceInt`/`SourceFloat`, a PLC output) and one target (`TargetBool`/`TargetInt`/`TargetFloat`, a PLC input), stored as `ComponentReference` addresses in `rv_extras`; writer `component:SignalConnector:<occurrence>#<NodeId>`, a word built from bits by `component:SignalConnector.word:<target address>` | Inspector / `editor.addComponent` + `editor.setField` / `signal.bind` on the slots. Runs in the model (Unity, WEB standalone, WEB with CONNECT), not in the gateway. Which controller is behind each signal stays K1 |

K1 configures where a named signal gets its values; K3 assigns that signal to a component slot.
A model connector is K3, not K2: it couples two **model** signals inside the model and works
without CONNECT; K2 couples two interfaces inside the gateway and works without a model.
Conversion semantics (signed 32-bit INT storage, float32 REAL targets, rounding, the bit
aggregator) and the problem codes live in `src/core/engine/rv-signal-conversion.ts` and
`src/core/engine/rv-signal-connector.ts`; the shared vectors are
`tests/fixtures/signal-conversion-vectors.json`. Since plan-2227 the WEB `ConnectSignal`
follows the Unity rule (INT → BOOL is `> 0`, BOOL → INT is 1/0, everything else raw).
Neither K1 nor K2 stores controller addresses in the model or in comments. Discovery uses
`symbolKey` for exact matching, `displayName` for presentation and `protocolAddress` for the
address. A name variant is only a suggestion. Fill never replaces a non-empty address; table
import can overwrite it when explicitly selected. The dialogs require the ops endpoint; their
actions are not exposed as `signal.fillAddresses` or `signal.importAddressTable` commands.

### 6.w Browser writes through the CONNECT write core (plan-2025 F10)

Signal and bridge edits covered here go through `POST /config/ops` (CONNECT's atomic write
core) instead of replacing whole interfaces: the inspector binding (`applySignalBinding`), the signal
dialog, the record switch, bulk delete, tag-table imports (`container.replace`), the interface form and
the Enabled switch (`interface.patch` with only the fields that differ from the shown snapshot —
`interfacePatchOf`), auto-map / legacy adopt, and the mirror / mapping editor (`mirror.*` by rule id,
`mapping.*` by `(source, dest)` pair, diffed against the shown list by `mirrorOpsFor` /
`mappingOpsFor`).

- **Revision.** Every `GET /config*` answer carries `X-Config-Revision` / `X-Config-Instance`; the store
  keeps the revision of the interface list and of the bridges it SHOWS (also while an open edit holds a
  push) and sends it as `expectedRevision` / `expectedInstance`. `409 revision-conflict` reloads
  interfaces and bridges and throws `ConnectConfigConflictError` with an operator sentence; nothing was
  written. `400 ops-rejected` throws `ConnectConfigOpsRejectedError` with the gateway's per-op errors.
- **Feature detection.** The first write to a gateway probes `/config/ops`. Only a gateway whose write
  core was never seen is taken for an older CONNECT (`getConnectOpsSupport() === false`, until the
  target changes): a 404 / 405, or a 200 that is unmistakably something else (an HTML page, JSON
  without `outcome`, and no `X-Config-Revision` header). Each write then takes its pre-ops route (PUT
  of the merged interface, PUT of the whole bridge list). Once one valid ops answer was seen, no answer
  takes that back. An answer that breaks off after the status line (or a 5xx / unreadable answer of a
  known write core) is an UNKNOWN outcome: the store reloads and throws
  `ConnectConfigOutcomeUnknownError` ("Result unknown — check") and never retries or falls back to the
  PUT. Fill and table import need the write core and say so. This fallback applies to the
  configuration edits listed here; profile activation, the dedicated write-gate endpoint and
  the rename protocol retain their own contracts.
- **Size limits** (`connect-ops-limits.ts`): CONNECT's `MaxOps` (10000), `MaxSignalsPerOp` (20000) and
  `MaxBodyBytes` (4 MiB UTF-8) are checked before a batch is sent (`ConnectConfigLimitError`, nothing
  sent, never split) on the batch actually built. The table import only has an input guard on raw rows
  (`CONNECT_IMPORT_MAX_RAW_ROWS`, 200000) before the per-row check, and checks only rows that would write.
  Discovery (`startDiscovery`, fill from controller) is bound to the gateway + epoch it started on; a late answer
  of another gateway is dropped (`ConnectConfigPlanStaleError` for plans).
- **Plans** (fill / table import) carry `base` = interface-list revision + instance + gateway
  (`getConnectConfigPlanBase`). Apply sends exactly that revision; a plan whose base is no longer the
  shown one (`isConnectConfigPlanCurrent`) is refused with `ConnectConfigPlanStaleError` before
  sending, and the dialogs require a new preview after a 409, a reload or a gateway change. The table
  dialog also keys its preview to the input version (text, separator, columns, container, mode,
  direction): Apply stays locked until the matching check is done.
- **Multi-Tab import** (`importMultiTabTagTable`) is one batch on the held revision
  (`multiTabImportOps`: `interface.add` or `interface.patch` + one `container.replace` per topic, same
  replacing topic semantics as the old PUT); the PUT is only the fallback for an older CONNECT.
- **Signal dialog rename** is a resumable two-step (`saveSignalFromDialog`): `/config/signals/rename`
  (preview + operation id), then `signal.upsert` under the new name on the rename's `storeRevision`.
  A failing second step answers "Renamed to X — other changes not saved", keeps the draft and turns
  Save into Retry, which repeats only the upsert (idempotent). A lost rename answer is recovered by
  operation id: `GET /config/signals/rename/{operationId}` for the status, then the SAME apply again
  (same id and `renameRevision`), which CONNECT answers with the remembered outcome including the
  commit's `storeRevision` — step 2 is based on that, never on the current revision of a GET. When
  CONNECT no longer has the result, step 2 is not run (`rename-unverified`: reloaded, the user checks).
- **OPC UA acquisition fields** (`subscribeValue`, `pollValue`, `pollCycleMs`) are part of
  `ConnectInterfaceSignal` and travel unchanged through every edit.
- **Discovery** in `mapDiscoveredSignal` separates the exact Fill key (`symbolKey`)
  from the wire target (`protocolAddress`). Sparkplug B uses the full metric path
  for both. S7 keeps the tag name, absolute address and comment separate.
  Browse preserves a bound name at the same address and topic. For new binds,
  `suggestedName` defaults to the exact key. Mitsubishi can suggest the device
  comment while Fill still uses the normalized address. An empty suggestion
  disables selection. Assign the address explicitly. Browse passes through
  the PLC comment and CONNECT preserves an existing non-empty comment.

### 6.x Configuration live (plan-2024)

CONNECT pushes `{type:'config', instance, revision}` over the `/webviewer` channel after every
configuration change (REST, tray, profile switch, rename; see `doc-connect.md`, *Live configuration
push*). `McpBridgePlugin` hands the frame to `handleConnectConfigPush()` in `connect-store.ts`. The
push is only an invalidation: the tab re-reads interfaces, mirrors and mappings through the normal
REST endpoints.

**`refreshConfig` protocol** (`_runConfigRefresh`):

- A push for an already applied revision of the known instance, a malformed frame, or a push while the
  store is not `connected`, is ignored.
- One refresh runs at a time. Pushes that arrive meanwhile are merged into exactly one follow-up round
  (the newest demand wins; a different `instance` replaces the older demand).
- A round loads interfaces and bridges together and is all-or-nothing. The applied revision
  (`getConnectConfigAppliedRevision()`) moves only after a successful load.
- A transient failure keeps the last valid cache and retries after 1 s, 2 s, then 5 s. After that the
  tab logs a warning and waits for the next push.
- A new `instance` (gateway restart) means a push demand like any other, so the tab reloads.
- A bridge-channel reconnect calls `requestConnectConfigRefresh()` once (not on the first connect):
  pushes sent while the channel was down are lost, so the tab reloads without waiting for a push.
- `_configEpoch` is bumped by reset, disconnect and every gateway URL change. The running round is
  aborted through its `AbortController`, the retry timer is cleared, and anything still in flight for
  the old target writes nothing.

**Result loaders.** `fetchInterfacesResult()` and `fetchBridgesResult()` return a
`ConfigLoadResult`: `ok`, `transient-error` or `unsupported` (only a 404 of the endpoint). They write
nothing to the store.

**One write counter.** The push refresh, the explicit loaders (`fetchInterfaces()`,
`reloadConnectBridges()`) and local mutations (POST / PUT) draw a sequence number from one counter when
they start. A part is written only when its number is newer than the last one written for that
part, so an older answer never overwrites a newer one. If a refresh answer turns out to be older than
the cache, the round runs once more.

**Holds.** While an edit surface is open (`holdConnectConfigEditing()`, used by the `ConnectPanel`
dialogs through `useConfigEditHold` and by `SignalEditDialog`), a loaded snapshot is held instead of
written. Only the newest snapshot is kept, and it is dropped when it equals the cache. The panel shows
"Configuration changed outside" with a **Reload** button (`applyHeldConnectConfig()`); the
`SignalEditDialog` shows "Configuration changed outside. Your input is kept; the change loads when this
dialog closes." Releasing the last hold applies the held snapshot. Explicit loads are not held.

---

## 7. React UI Binding — SignalStore to Components

### 7.1 useSignal — Event-Driven Binding

**File:** `hooks/use-signal.ts`

The primary hook for binding a React component to a single signal. The three
listings in §7.1–7.3 are **simplified** — they show the mechanism, not the
shipped source (which adds store-swap handling on model load/clear, type
narrowing and diagnostics):

```typescript
function useSignal(addr: string): boolean | number | undefined {
  const viewer = useViewer();
  const [value, setValue] = useState(() => viewer.signalStore?.get(addr));

  useEffect(() => {
    const store = viewer.signalStore;
    if (!store) { setValue(undefined); return; }

    setValue(store.get(addr));                    // sync initial
    return store.subscribe(addr, setValue);       // re-render on change
  }, [viewer, addr]);

  return value;
}
```

**Characteristics:**
- Re-renders **immediately** on every signal change
- Unsubscribes on unmount or addr change
- Re-subscribes on `model-loaded` / `model-cleared`

**Use case:** Control panels, status indicators, real-time displays

### 7.2 useSignalWrite — Write-Only Binding

```typescript
function useSignalWrite(addr: string): (v: boolean | number) => void {
  const viewer = useViewer();
  return useCallback(
    (v) => writerForCurrentStore().set(addr, v),
    [viewer]
  );
}
```

**Use case:** Buttons, sliders, input fields that write to PLC signals

### 7.3 useSignalTick — Polling Binding

**File:** `hooks/use-signal-tick.ts`

For UI that doesn't need instant updates (dashboards, badges):

```typescript
function useSignalTick(store: SignalStore, intervalMs = 200): number {
  const [tick, setTick] = useState(0);
  const lastVersion = useRef(-1);

  useEffect(() => {
    const id = setInterval(() => {
      if (store.version !== lastVersion.current) {
        lastVersion.current = store.version;
        setTick(t => t + 1);  // force re-render
      }
    }, intervalMs);
    return () => clearInterval(id);
  }, [store, intervalMs]);

  return tick;
}
```

**Characteristics:**
- Polls every 200ms (configurable)
- Skips re-render if no signals changed (version counter optimization)
- Lower CPU cost than per-signal subscriptions for many signals

**Use case:** Property Inspector

### 7.4 Component-Specific Hooks

| Hook | Data Source | Trigger | Use Case |
|------|-----------|---------|----------|
| `useDrives()` | `viewer.drives` | `model-loaded` event | Drive list in TopBar |
| `useSensorState(path)` | Viewer event | `sensor-changed` event | Sensor status indicator |
| `useInterfaceStatus(id)` | Viewer events | `interface-connected/disconnected` | Connection badge |
| `useDriveChartOpen()` | Viewer event | `drive-chart-toggle` | Drive chart overlay open/close state |
| `useSensorChartOpen()` | Viewer event | `sensor-chart-toggle` | Sensor chart overlay open/close state |
| `useKpiData()` | SignalStore + timer | Periodic polling | KPI dashboard cards |

### 7.5 Pattern Selection Guide

| Scenario | Hook | Why |
|----------|------|-----|
| Single signal, instant update | `useSignal` | Event-driven, minimal latency |
| Write a signal from UI | `useSignalWrite` | Stable callback ref, no re-render |
| Dashboard with many values | `useSignalTick` | Polling avoids per-signal subscription overhead |
| Drive/Sensor list | `useDrives` / `useSensorState` | Event-based, not signal-based |
| Drive/Sensor chart overlay state | `useDriveChartOpen` / `useSensorChartOpen` | Toggle chart panel visibility |

The actual chart data sampling / ring-buffer lives inside `DriveRecorderPlugin` / `SensorRecorderPlugin`, not in these hooks. `useDriveChartOpen()` / `useSensorChartOpen()` only return whether the chart overlay is open.

---

## 8. Component Registry — Auto-Mapping C# to TypeScript

### 8.1 Schema-Based Mapping

The ComponentRegistry (`rv-component-registry.ts`) maps C# component types to TypeScript implementations:

```typescript
registry.register('Drive', {
  factory: (node, extras) => new RVDrive(node, extras),
  schema: {
    TargetSpeed:   { type: 'number', default: 100 },
    Acceleration:  { type: 'number', default: 200 },
    Direction:     { type: 'enum', enumMap: DriveDirectionMap, default: 0 },
    JogForward:    { type: 'componentRef' },  // resolved in Phase 2
    JogBackward:   { type: 'componentRef' },
  }
});
```

### 8.2 Schema Types

| Schema Type | rv_extras Value | TypeScript Result |
|-------------|----------------|-------------------|
| `number` | `42.5` | `Number(42.5)` |
| `boolean` | `true` | `Boolean(true)` |
| `string` | `"hello"` | `String("hello")` |
| `vector3` | `{x, y, z}` | `new Vector3()` (with coord transform) |
| `componentRef` | `{type, path, componentType}` | Resolved to signal address or component instance in Phase 2 |
| `componentRefArray` | `[{...}, {...}]` | Array of resolved refs |
| `enum` | `1` | Looked up via `enumMap` |

### 8.3 ComponentRef Resolution

In Phase 2, ComponentRefs are resolved based on their `componentType`:

```
PLCOutputBool/Float/Int → resolves to signal address (string)
PLCInputBool/Float/Int  → resolves to signal address (string)
Sensor                  → resolves to RVSensor instance
Drive                   → resolves to RVDrive instance
IKPath/IKTarget         → resolves to component instance
Other                   → resolves to node path (string)
```

---

## 9. Signal Lifecycle — Complete Example

A conveyor start button pressed in the realvirtual WEB React UI:

```
1. User clicks button in React HMI
   └─ useSignalWrite("ConveyorStart") → store.set("ConveyorStart", true)

2. SignalStore.set()
   └─ equality check (was false, now true) → update + notify
   └─ version++ (for polling hooks)
   └─ notify listeners:
       ├─ Interface subscriber → dirtyOutgoing.set("ConveyorStart", true)
       ├─ ConnectSignal subscriber → copies to linked signals
       └─ React useSignal subscriber → setValue(true) → re-render

3. onFixedUpdatePost (60Hz, after physics)
   └─ Interface.sendSignals({ "ConveyorStart": true })
   └─ WebSocket/MQTT/TcHmi → PLC receives the signal

4. PLC sets ConveyorSpeed = 500mm/s (output signal)

5. Interface receives PLC response
   └─ bufferIncoming({ "ConveyorSpeed": 500 })

6. onFixedUpdatePre (next frame, before physics)
   └─ signalStore.setMany({ "ConveyorSpeed": 500 })
   └─ Drive_Simple behavior reads ConveyorSpeed → sets drive.targetSpeed
   └─ TransportSurface starts moving MUs

7. React hooks update
   └─ useSignal("ConveyorSpeed") → re-renders speed display
   └─ useSignalTick → version changed → Inspector badge updates
```

---

## 10. Key Design Principles

### Signal-Agnostic Components

Drives, sensors, and LogicSteps read/write signals by name. They don't know whether the signal comes from:
- GLB defaults (standalone simulation)
- Unity via WebSocket (live mode)
- CONNECT via WebSocket (direct PLC)
- MQTT broker (IoT mode)
- TwinCAT HMI server (Beckhoff direct)

This makes adding new signal sources trivial — implement `BaseIndustrialInterface`, connect to SignalStore, done.

### Accessing SignalStore from Plugins

Plugins that extend `BaseViewerPlugin` can access signals via the
`PluginContext` live-getter:

```typescript
// ctx.signals is a live getter — returns null before model load.
// Prefer this in init() callbacks and onTick() handlers:
const signals = this.context.signals;
if (signals) {
  signals.setMany({ ConveyorStart: true, Speed: 500 });
}
```

The context preserves the existing `get`, `set`, `setMany`, and `subscribe`
surface, but its write methods are a per-plugin writer handle automatically
bound to the plugin id. The getter stays live across model reloads and returns
`null` before a model is loaded.

### Subscription vs Polling

| Pattern | When to Use | Cost |
|---------|------------|------|
| `subscribe()` | Single signal, instant response needed | 1 callback per change per listener |
| `version` polling | Many signals, periodic UI refresh | 1 interval timer, 1 integer compare |
| Direct `get()` | Synchronous read in simulation loop | Zero overhead (Map.get) |

### Atomic Batch Updates

`setMany()` ensures all interface signals are applied in one shot before any listener fires. This prevents intermediate states where some signals are updated but others aren't — critical for coordinated PLC logic.

### No Signal Validation

Type coercion happens on read (`getBool`, `getFloat`), not on write. Any value can be set for any signal. This matches Unity's behavior where signals are dynamically typed.


## Write seats

CONNECT limits writes towards the PLC to the licensed write seats. Additional tabs on the
same document still receive live controller values and replay registered component inputs
locally after reset or reconnect; they send no PLC writes, start values or write resync.
Tabs showing a different document remain isolated from that document's live values.
The CONNECT panel identifies the holder and offers **Take over write seat** with a
confirmation. The displaced session becomes read-only and is notified. The license section
shows write seats in use. A failed takeover rollback disables writing for every session.
