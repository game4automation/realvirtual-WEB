# UI Visibility — Which Axis Decides What

> **Applies to:** Community runtime and public extension APIs. Examples of commercial or optional integrations require the corresponding feature or separate product.
> **Reference baseline:** 6.3.43, documentation reviewed 2026-09-16.
> See the [edition comparison](README.md#community-edition-vs-commercial) and [getting started](doc-getting-started.md).

Runtime participation and UI visibility are independent. In particular:

> **`core: true` + `modes: [...]` means the runtime runs in every mode,
> while its UI appears only in the listed modes.**

Use the runtime flags for execution and the UI visibility rules for presentation.

Related: [doc-extending-webviewer.md](doc-extending-webviewer.md) (plugin authoring, UI slots),
[doc-webviewer.md](doc-webviewer.md) (architecture).

---

## 1. The two axes

|  | **Axis A — Runtime** | **Axis B — Presentation** |
|---|---|---|
| **Question** | Is this plugin running right now? | Is this UI element rendered? |
| **Declared in** | `modes` / `core` on `RVViewerPlugin` (`rv-plugin.ts`) | `visibilityRule` + `visibilityId` on a `UISlotEntry`, or a `useUIVisible(id, rule)` call |
| **Evaluated by** | `pluginParticipatesInMode()` (`rv-mode-manager.ts`) | `evaluateVisibilityRule()` / `useUIVisible()` (`ui-context-store.ts`) |
| **Effect when false** | No fixed-update / render callbacks, no model or connection hooks | The element is not rendered; the plugin keeps running |

**The bridge between them** is one function: `UIPluginRegistry.register()`
(`rv-ui-registry.ts`). It compiles `plugin.modes` into a `shownOnlyInAny` rule on every one
of that plugin's slot entries — **without ever looking at `core`**.

That single omission is the whole rule. `core` buys participation and nothing else.

### The registered modes

Five workspace modes are registered in `main.ts`; the sixth, `editor`, is registered by the asset-editor feature adapter (private builds only — a community build has no Editor mode). All six, in `order`. A mode's UI context id is
`mode:<id>` (`modeContext(id)`), which is what `modes` compiles into:

| `ModeId` | Label | `order` | Runtime |
|---|---|---|---|
| `viewer` | Viewer | 5 | `simulation` (default) — kinematics run; the pure spectator workspace (plan-387) |
| `hmi` | HMI | 10 | `simulation` |
| `des` | DES | 20 | `simulation` |
| `planner` | Planner | 30 | `simulation` |
| `commissioning` | Commissioning | 35 | `simulation` (default) — the virtual-commissioning workspace (plan-423) |
| `editor` | Editor | 40 | **`detached`** — the SimulationRuntime performs no time integration (asset authoring) |

**`commissioning` vs `viewer`** — the pair is worth understanding together, because they are
built from the same two axes and differ only in which elements carry the string:

| | `viewer` | `commissioning` |
|---|---|---|
| KPI bar, message stack, views slot, AI activity overlay | hidden | hidden |
| Inspector, Hierarchy, CONNECT panel + opener, AI-bridge entry, context menu, search | hidden | **visible** |
| ButtonPanel container | hidden | **visible** |
| `button-group` tools | — | Signal Link, Test Axes, Measure, Section/Clip |

Both were built the same way: the mode is registered, and `'mode:<id>'` is APPENDED to the
`hiddenIn` array of every element that goes away. No rule is rewritten and no element is removed,
which is what keeps the HMI workspace element-identical (pinned by
`tests/hmi-mode-regression.test.tsx`).

The `button-group` row is the one that reads backwards, and it caught the plan-423 review. In a
focused mode ButtonPanel hides every entry WITHOUT a rule (see the host table in §2), so the
operator buttons disappear from `commissioning` by themselves — while the TOOLS had to opt IN:
`SignalBindPlugin` extends its `shownOnlyInAny` list, `TestAxesPlugin` gained a `hiddenIn` naming
the four modes where the auto-hide used to do the job (a positive list would have removed it from
the no-mode CONNECT embed), and Measure/Clip already carried rules that admit the new mode.

Registration happens *after* all plugins are registered, so the dropdown reflects the full set;
the active mode is applied only after the model loads. That ordering is exactly why a positive
`shownOnlyInAny` gate fails closed before mode boot — see §2.

---

## 2. The three cases

### Case 1 — A plugin's own UI slot

Declare `modes` on the plugin; the registry gates the slots for you. You do not write a
`visibilityRule` by hand.

```typescript
class LayoutPlannerPlugin implements RVViewerPlugin {
  readonly id = 'layout-planner';
  readonly modes: ModeId[] = ['planner'];       // runtime AND UI limited to planner
  readonly slots: UISlotEntry[] = [
    { slot: 'button-group', component: PlannerButtons },
  ];
}
```

`register()` rewrites that slot entry to carry `shownOnlyInAny: ['mode:planner']` and assigns a
`visibilityId` if none is set (HMIShell only applies a rule when a `visibilityId` exists).

> **Hosts do not all filter alike.** The same rule means different things depending on who
> evaluates it, which is why "I set a rule and nothing happened" is a recurring surprise:
>
> | Host | A slot entry with NO rule |
> |---|---|
> | `SlotRenderer` (`HMIShell.tsx`) | visible — and a rule is applied **only** when `visibilityId` is set |
> | `ButtonPanel` | visible only when the active mode is `hmi` or none |
> | `ActivityBar`, `MessagePanel` | always visible |
> | `PluginSettingsTabs` | always visible (filters since plan-387; before that it ignored rules entirely) |
> | `KpiBar` | always visible — **it does not filter at all**; gate the whole bar instead |
>
> Consequence for `button-group`: a ruleless entry is already hidden outside `hmi`. Declaring
> `modes` on such a plugin *un*-hides it in DES/Planner/Editor. Leave it alone.

**`hiddenIn` vs `modes`.** `modes` compiles to `shownOnlyInAny`, a POSITIVE list: it fails
**closed** whenever no `mode:*` context is active — before the mode-boot block (it runs only
after the model loads) and in the CONNECT embed path, which skips mode boot entirely. For
"available everywhere except one workspace", write `hiddenIn: [modeContext('x')]` on the entry,
which fails **open**. Use `modes` when you also want the plugin's runtime off in that mode.

To keep the runtime alive everywhere while showing the UI in one mode only, add `core`:

```typescript
readonly core = true;                            // participates in every mode
readonly modes: ModeId[] = ['hmi'];              // slots visible only in hmi
```

This is the combination worth remembering — see §4 for why it is deliberate.

### Case 2 — A chrome element (not owned by a plugin)

Elements that belong to the shell itself (`TopBar`, `ActivityBar`, help entry points, …) are not
slot entries, so no plugin compiles a rule for them. They register their own rule through the
hook:

```typescript
const visible = useUIVisible('help', { hiddenIn: ['kiosk'] });
if (!visible) return null;
```

The rule passed to `useUIVisible` is a **code-declared default**. It is registered once, on first
call, and a deployment override wins over it (§3).

### Case 3 — Runtime only, no UI

A data-only plugin has no `slots`. Axis B never applies; only `modes`/`core` matter.

---

## 3. Rule evaluation and deployment overrides

A `UIVisibilityRule` combines its keys with AND at evaluation time. `evaluateVisibilityRule()`
(`ui-context-store.ts`) checks them in this order — `shownOnlyInAny` **first**, which matters
because that is the key `plugin.modes` compiles into: a mode gate rejects before any hand-written
`shownOnlyIn` or `hiddenIn` is even looked at.

| # | Key | Semantics |
|---|---|---|
| 1 | `shownOnlyInAny` | Visible only when **AT LEAST ONE** listed context is active (OR) |
| 2 | `shownOnlyIn` | Visible only when **ALL** listed contexts are active |
| 3 | `hiddenIn` | Hidden when any listed context is active |

An empty rule is always visible. Mode contexts are namespaced as `mode:<id>` (`modeContext()`),
which is what keeps them from colliding with free-form contexts like `'fpv'` or `'kiosk'`.

The `hosted` context is set in `boot-viewer.ts` before visibility overrides, only when
`appConfig.hostedDeploy === true` (the deploy-owned settings.json marker, never `?projectUrl=`).
`hosted` and `embedded` are boot contexts (`setBootContext`): they say where the app runs and survive
every model load, while `resetDynamicContexts` clears the contexts a model or a session added.
It suppresses welcome auto-open; `ui.visibilityOverrides['welcome-auto-open']` can override the rule.

**Deployment overrides.** A deployment can override any registered element by `visibilityId`
through `ui.visibilityOverrides` in its settings (`rv-app-config.ts`, applied in `main.ts`):

```json
{
  "ui": {
    "visibilityOverrides": {
      "help": { "hiddenIn": ["kiosk"] }
    }
  }
}
```

Config overrides beat the code-declared defaults from `useUIVisible` — because `useUIVisible`
registers its rule only if the id is not already known, while `main.ts` applies the overrides at
startup.

> **`registerUIElement` itself overwrites UNCONDITIONALLY** (it only short-circuits when handed the
> *identical rule object*, to avoid a render loop). Two callers use it for compiled slot rules —
> `SlotRenderer` (`HMIShell.tsx`) and `PluginSettingsTabs` — and both re-register on **every
> render**. So for an id that belongs to a slot entry, the compiled `modes` rule wins over
> `ui.visibilityOverrides`: the deployment override is written once at startup and then
> overwritten on the next render. A deployment can only reliably override ids registered through
> `useUIVisible` (chrome elements) — for a plugin's slot entry, change the plugin's `modes` or
> hand-write a `hiddenIn` on the entry instead.

### Shared links

The `receiver` context belongs to a logical share-link open, including encrypted links and
own URLs opened by the share loader. Internal reloads retain it. Opening another document
clears it. A hosted deployment alone keeps its normal workspace.

The `workspace-chrome` rule hides the commissioning banner and automatic share details,
uses the compact activity menu and keeps room for the authored operator panel on phones.
The simulation and view controls stay mounted. A failed link still displays its error.
This rule changes presentation only. Trust, edit and export restrictions, mode locks and
plugin participation keep their existing rules.

### Checking a delivery's view on the dev server (plan-615)

Overrides are applied **once, at boot** — and they cannot be taken back at runtime: the store has
no "unregister", and the code default of an overridden id was never registered (see above). That
is why the dev toolbar's **View** switch (`doc-web-debugging.md` § 4g) does not toggle overrides
live; it **reloads** the page with a different config:

- **Delivered** — the loaded config with its view keys applied (`mode.lock`, `lockSettings`,
  `lockedTabs`, `ui.initialContexts`, `ui.visibilityOverrides`); when the loaded config has none,
  the HMI-only profile `{ mode: { lock: "hmi" }, lockSettings: true }`.
- **Dev** — the loaded config with those keys removed: every mode, every panel.

The choice lives in sessionStorage (`rv-view-profile`) or, for one boot, in `?view=`; without
either the boot applies the loaded config unchanged. `src/core/rv-view-profile.ts` holds the rule;
`main.ts` applies it before `setAppConfig()` and before the mode lock, dev server only. The dev
entry is the activity bar's last entry in both views, so it is also the way back from the delivered
view. Only when no activity bar is mounted (e.g. the delivered config hides it) does a small handle
at the bottom-left edge (`data-testid="dev-handle"`) take its place.

### The one non-obvious rule: `shownOnlyInAny` is replaced, not merged

`register()` writes the compiled mode rule with a spread (`rv-ui-registry.ts`):

```typescript
entry.visibilityRule = { ...entry.visibilityRule, shownOnlyInAny: modeAny };
```

Consequently:

- **Other keys survive.** A `shownOnlyIn` or `hiddenIn` you set on the slot entry is preserved and
  AND-combines with the mode gate.
- **A pre-existing `shownOnlyInAny` is overwritten.** The plugin's `modes` win outright; the
  entry's own OR-list is silently discarded.

Do not hand-write a `shownOnlyInAny` on a slot entry of a plugin that declares `modes` — it will
not survive. This behaviour is pinned by `registry_ShownOnlyInAny_IsOverwritten` and
`registry_OtherRuleKeys_Preserved` in `tests/rv-mode-visibility.test.ts`. It is documented, not
endorsed; changing it is a separate decision (see plan-388).

---

## 4. Why two axes — deliberately separate

The obvious "cleanup" is to collapse the axes: if a plugin is not visible in a mode, why run it?
That refactor would break working behaviour, and the reason is concrete.

**A camera plugin whose button is invisible must still run.** `camera-startpos` restores a
stored camera position on model load and keeps it in sync. Its toolbar button belongs in one mode
only — an operator HMI has no business exposing a camera-authoring control — but its *runtime*
must participate in every mode, or a mode switch would silently drop camera state. Recorders,
physics and drive-sorting plugins have exactly the same shape: essential infrastructure, optional
or mode-specific chrome.

Merging the axes forces a false choice between "runs and is visible" and "neither". The split is
what lets `core: true` + `modes: ['hmi']` express the case that actually occurs. Keep them
separate.

If a future change does merge them, it must first answer what happens to every `core` plugin that
carries a `modes` list — that is the set this document exists to protect.

---

## 4.5 A third reason a slot can be missing: the user switched the plugin off

The two axes above explain a slot that is *hidden*. Since plan-435 there is a third cause, and it
is different in kind: the slot is not hidden, it is **not registered at all**.

`setPluginUserEnabled(id, false)` calls `uiRegistry.unregister(id)`, so every slot entry of that
plugin leaves the registry. Switching the plugin back on calls `register(plugin)` again, which is
idempotent (it unregisters first) and restores the original position, because the registry keeps a
stable per-plugin sequence number and sorts by `(order, seq, declaration index)`.

Two consequences worth knowing:

- **The override survives a reload** (persisted per project under `rv-plugin-overrides/<scope>`),
  so "the button was there yesterday" is a real possibility. Check the Features tab in Settings, or
  boot with `?resetPlugins=1`.
- **`register()` no longer mutates the plugin's own slot objects.** It normalises a shallow copy,
  so registering twice always starts from the plugin's pristine declaration and the `modes` gate
  cannot be applied cumulatively. Anything reading `plugin.slots[i].pluginId` or `.visibilityId`
  after registration was reading a side effect that no longer happens — read the registry instead.

---

## 5. The other visibility axes (named, not covered here)

Visibility in realvirtual WEB is decided in more places than the two above. These are out of
scope for this document and are listed only so nobody assumes the taxonomy here is complete:

| Store | Governs |
|---|---|
| `src/core/overlay-visibility-store.ts` | 3D-overlay categories drawn over/inside the scene |
| `src/core/hmi/group-visibility-store.ts` | Hidden / isolated scene groups (persisted) |
| `src/core/hmi/hmi-visibility-store.ts` | The HMI overlay as a whole (on/off, persisted) |

The full taxonomy across all of these is plan-388; this document covers only the plugin/mode axis
and the UI-context axis.

---

## 6. Other consumers of the same semantics

`core`/`modes` is read in more than one place. When the semantics change, these change with it:

- `computeModePluginSets()` (`rv-mode-manager.ts`) — enable/disable and hook sets per transition
- `RVViewer.pluginsForMode()`, `.use()`, `.setPluginUserEnabled()`,
  `._notifyPluginsModelLoaded()` (`rv-viewer.ts`)
- **The feature matrix in the private repo** (`build-feature-matrix.ts`,
  `feature-matrix-plugin.tsx`) — it projects the same `core`/`modes` semantics into a
  user-visible table, so a change here shows up there as wrong rows

---

## 6.5 Authoring tools: the `planner` context is "authoring is live"

The layout planner runs in TWO workspace modes, `planner` and `des` (`AUTHORING_MODES`,
`layout-planner/authoring-modes.ts`), because DES is where material-flow layouts are built. Its
`setActive` sets the legacy UI context `'planner'` in **both** — so that context means
*"layout authoring is live"*, **not** *"Planner mode is selected"* (that is `mode:planner`). A
toolbar entry with the bare rule `{ shownOnlyIn: ['planner'] }` therefore shows in DES too, which
reads like a bug and is not one.

Authoring tools say what they mean with the named rule:

```typescript
import { AUTHORING_TOOL_RULE, AUTHORING_LIVE_CONTEXT } from '../layout-planner/authoring-modes';

{ slot: 'button-group', component: SnapFlyout, group: 'model',
  visibilityRule: { ...AUTHORING_TOOL_RULE } }   // authoring live AND mode planner|des
```

`AUTHORING_TOOL_RULE` = `shownOnlyIn: [AUTHORING_LIVE_CONTEXT]` + `shownOnlyInAny: ['mode:planner', 'mode:des']`.
The context string is not renamed (snap-point's mode handling, the magnetic arming and the chain
preview read it).

**Signal linking in DES (plan-2010).** The two signal toolbar buttons (link-mode toggle, bindings
overview) use `SIGNAL_LINK_TOOLBAR_CONTEXTS` — the link-mode list **without** `des`
(`signal-link-gate.ts`). Linking itself stays available in DES (inspector slot rows,
drag-linking, the "Link signal…" context entry follow `SIGNAL_LINK_MODES`). Because the switch is
not on screen there, a link mode that was left on **rests** in DES: `SignalBindPlugin` follows
`mode-changed` and calls `setSignalLinkModeSuspended(true)`, so `active` is false (no badges,
normal object tooltips) while the stored switch (`explicit`, localStorage) is untouched; it
applies again as soon as the mode changes. A running inspector drag-link still counts.

---

## 6.6 CONNECT panel: lazy chunk, eager boot effects (plan-2035)

`ConnectPanel` (the CONNECT left window) is a lazy chunk. `App.tsx` renders the small eager
`ConnectPanelHost` at all three places (full shell, CONNECT embed shell, recording shell); the
panel body loads on first need and then stays mounted (`hasLoaded || wanted`, the plan-344 pattern),
so dialogs and expanded interfaces survive close/reopen.

- **Wanted** = the panel is open, or an Edit request is pending (`snap.editInterfaceId`). The panel
  consumes the request exactly once when it mounts.
- **Preload** (chunk fetch only, nothing rendered): hover/focus of the CONNECT toolbar button
  (`ConnectToolbarButton`) and once the gateway is `connected`.
- **Closed-panel behaviour is unchanged.** What used to run inside the always-mounted panel now
  lives in `useConnectPanelBootEffects` (host, eager): `ensureInterfaceTypes()` and the bridge-cache
  load on `connected` (single owner; the panel only reads the cache). The status poll stays with
  `ConnectStatusPoll` in `connect-plugin.tsx`.
- **Failure**: `LazyPanelBoundary` (`visible={open}`) shows loading/error only while the panel is
  open; reopening after a failed import retries with a fresh `lazy()` instance (`attempt` + boundary `key`).
- **Recording**: `connect-panel-readiness.ts` (`pending` → `committed` / `failed`). `captureHmiSettle`
  waits for the panel's first commit (10 s timeout, import failure and abort reject with the cause);
  `enterRecordingHmi` marks it pending synchronously when it opens `connect`.
- **Shared pieces** (`ConnectDownloadLinks`, `interfaceEndpointLabel`, `interfaceTypeLabel`) live in
  `connect-panel-shared.tsx`, which must never import `ConnectPanel.tsx`; `ConnectPanel.tsx` re-exports them.


### Path-network controller (plan-2036)

`path-network-interaction.ts` (the planner's pointer/keyboard controller for path networks) is a lazy
chunk too. `PathNetworkUiPlugin.init()` starts `import('./path-network-interaction')` at boot and creates
`PathNetworkInteraction` when it lands; `interaction` is `null` until then. `whenInteractionReady()`
resolves with the controller (or `null` after dispose / import failure) and `subscribeInteraction(cb)`
feeds `useSyncExternalStore` in `PathNetworkToolbar` and `SnapPointPickerPopup`. After loading,
`syncLibrary()` runs again so the path-block catalog and the marquee provider also appear when an
authoring mode was entered before the import finished. `onRender` / `onModelCleared` are no-ops until
loaded. Constants the toolbar needs (`PATH_BLOCK_DRAG_TYPE`) live in `path-network-shared.ts`.
Tests replace the loader through `setPathNetworkInteractionLoaderForTests`.

### Layout planner chunk (plan-2037)

`plugins/layout-planner` is no longer in the demo entry: `init()` in `main.ts` starts
`import('./plugins/layout-planner')` right after `initFragmentSecret()` (still the first statement) and
awaits it just before `RVViewer.create`. Consent, password gate and published presets run while the
chunk downloads; nothing is lazy-on-demand, the boot still waits for it. The plugin chain is unchanged:
`.use(new LayoutPlannerPlugin(), 'core')` keeps its position. The rejection is handled immediately (no
unhandled rejection while a dialog is open); if the await fails, `init()` shows `showLoadingError`, wires
both splash buttons to `location.reload()` and returns without a viewer. `LayoutLibraryPanelHost` lives in
that chunk, so its lazy `LayoutLibraryPanel` import is emitted there. Guards:
`tests/bundle-splitting.test.ts` (plan-2037 block, T3) and `tests/planner-chunk-boot.node.test.ts`.

## 7. Checklist before you change any of this

- Changing a plugin's `modes` or `core`? Check both axes — participation *and* the compiled slot
  rule. They are not the same switch.
- Adding a slot entry to a plugin that declares `modes`? Do not set `shownOnlyInAny` yourself.
- Adding a toolbar tool for layout authoring? Use `AUTHORING_TOOL_RULE`, not the bare `shownOnlyIn: ['planner']` (§6.5), and give it a `group`.
- Gating a chrome element? Use `useUIVisible(id, rule)` with a stable `id`, so a deployment can
  override it.
- Changing `register()`'s compile step? `tests/rv-mode-visibility.test.ts` is the specification —
  if those tests still pass after a semantic change, the change was not covered.

### HMI overlay switch

Press **H** or use the eye button to toggle the entire HMI overlay. The choice is
stored in `localStorage['rv-hmi-visible']`. Open a link with `?hmi=0` to start
with the overlay hidden, or `?hmi=1` to force it visible. This URL override takes
precedence over the stored choice without writing to localStorage. Unknown values
are ignored. H continues to toggle visibility and persist the choice as usual.


## Panel ownership and restricted views

The open `rv-view-lock-policy` registry lets a plugin restrict panels, force interactions, component presentation and variant commands. With no owner, existing visibility and command rules remain unchanged. An explicit panel permission removes only the `mode:viewer` context for that panel; other visibility rules still apply. A denial always closes the gate. The boot request is captured once before React mounts. Plugins translate document properties into policy after scene readiness, and return to their default restrictions on model clear. The signal list is the CONNECT panel; its panel and activity entry use the same permission.

Long-form lifecycle notes live here rather than on the eager source graph.

### left-panel-visibility.ts

The pairings of "UI visibility gate" ↔ "leftPanelManager slot" for every
left-docked panel a workspace can hide.

They live together, away from the panels themselves, because TWO places have
to agree on each pairing and repeatedly did not:

- the **mount site** (`App.tsx`, `TopBar.tsx`) renders the panel behind the
  gate — plan-387 added those gates for the viewer workspace;
- **TopBar's reconciliation** (`orphanedLeftSlot`) must drop the panel's lpm
  slot whenever the gate is shut.

Miss the second half and the slot outlives the panel: `useLeftWindowWidth`
keeps reporting its width, so the canvas inset and the floating toolbars go on
reserving space for something that renders nothing — the empty grey strip.
plan-387 shipped that for the Hierarchy browser, the Annotations panel, the
CONNECT panel, the Order panel and the Machine Control panel alike; they are
one defect, not five.

**Adding a gated left panel? Add its pairing HERE** rather than writing the id
and rule as literals at the mount site. That is what keeps the two halves from
drifting, and it is the list TopBar reconciles against.

Not listed on purpose:
- `settings` — the viewer keeps it, so it is never gated.
- `measurements`, `clipping` — deliberately ungated (they are what the viewer
  is for, see App.tsx).
- `layout-planner`, `kinematics`, `materials` — right-side slots owned by
  mode-scoped plugins that close them in their own `onModeDeactivate`. A slot
  that appears WITHOUT a switch out of the owning mode (the boot
  `restore()`, a late plugin restore, an MCP tool) is reclaimed by
  `attachModeOwnedPanelReconciler` (`mode-owned-panels.ts`) instead.
- `scene` — the window was deleted (plan-372 Phase 13); `orphanedLeftSlot`
  treats a persisted slot as unconditionally orphaned instead.

### TopBar.tsx

Detect a left-panel slot that is "open" in the leftPanelManager but whose
renderer is not actually present, so the panel never renders into the space
the canvas inset + floating toolbar reserve for it (the empty grey strip).

Two independent things can keep a panel from mounting:

1. **State desync**, per panel — `renderer`. The lpm slot (`activePanel`)
   persists in localStorage and is restored on boot, but the gates that
   actually mount each panel do not all persist the same way:
   - `settings` / `hierarchy` render off the editor plugin's `settingsOpen` /
     `panelOpen` flags; `settingsOpen` is NOT persisted, so after a reload the
     lpm can claim settings is open while the flag is false.
   - `scene` (Models) renders only once the SceneStore singleton exists; if the
     slot is restored before the store is built the panel can't mount yet.
2. **Mode visibility (plan-387)**, uniform across panels — `hiddenSlots`. The
   viewer workspace hides five left panels through `useUIVisible` but leaves
   their lpm slot — and the width it reserves — untouched, so switching INTO
   the viewer with any of them open produces the same empty grey strip. The
   caller passes the slots whose gate is shut (`hiddenLeftPanelSlots`) and they
   are reclaimed through the machinery that already existed for case 1, rather
   than through five copies of the same check.

Returns the orphaned slot id to close, or null when slot and renderer agree.
(A panel whose backing PLUGIN is absent is a third case, handled by the panel
itself — see `useDropOrphanedPanelSlot`.)

The cluster's overflow segment (plan-578 F13/F14): everything a viewer uses
now and then — VR/AR, First-Person, and whatever a plugin contributes through
the `view-overflow` slot (Record video) — behind ONE upward dropdown instead
of permanent segments.

The mobile gates are OPTIONS and land in the entry LIST, and the slot counts
as content too — so "nothing to offer" is no segment at all, never an empty
menu. `VRModal` itself is untouched; only its opener moved in here.

Project context — one level ABOVE the model selection: it scopes the
            Models panel, it does not replace it (§4.5). Rendered inline rather
            than through a slot because the slots are the plugin surface and
            `toolbar-button-leading` additionally lives and dies with the sim
            controls. Hidden in a mode-locked kiosk, like the mode switcher, and
            self-hides where File System Access is unavailable.

Floating BOTTOM-right view cluster — ONE glass strip, one instrument
          with sections instead of a row of separate pills:

            [Follow · Sit-On] ┃ [Render ▾] ┃ [1 · 2 · +] ┃ [Eye · Display · ⋯]

          Follow / Sit-On exist only while something followable is selected and
          sit at the OUTER (left) end, so their arrival moves nothing the hand
          already knows — the strip is right-anchored. Everything occasional
          (Record video, VR/AR, First-Person) lives behind ⋯.

          Shifts left of an open right-docked window so it stays visible. Below
          the mobile breakpoint the tool row docks along the bottom edge and the
          search button floats above it at the right, so the strip rises above
          the dock and steps left of that button instead of hiding under them.

### TopBar visibility and reconciliation

plan-387: the TopBar itself stays mounted in the Viewer workspace — it hosts
Settings, the camera cluster and the Groups button, which are exactly what
the viewer keeps. Its AUTHORING children are gated one by one instead.
The leading slot carries plugin toolbars (Play/Pause, DES, the Editor test
run) and deliberately has NO mode rule here: each entry's own slot rule
decides (SimControllerToolbar is hidden in des / hmi / editor, the DES and
Editor toolbars are auto-gated to their mode by `modes`). The Viewer keeps
Play/Pause/Reset/speed (2026-09-26, Thomas) — a blanket 'mode:viewer' here
used to override that. The id stays as the user visibility setting.

leftPanelManager is the single source of truth for which left window is
open (the activity bar buttons drive it). The Hierarchy plugin and Settings
keep their own open flags, so reconcile them here whenever the active left
panel changes — closing any plugin-tracked panel that lost the slot.

Sits BELOW the visibility gates on purpose: a mode switch changes those
gates without touching `activePanel`, so they are part of the reconciliation
input and of the dependency list. Without them the effect never re-runs on a
workspace switch and the slot keeps its reserved width (the grey strip).

Reverse direction: drop a slot the lpm claims is open but whose renderer is
absent (after a reload, or because the active workspace hides it — see
orphanedLeftSlot) so the canvas inset and floating toolbar don't reserve
width for a panel that never renders.

Dropping 'hierarchy' here only reclaims the lpm width; the hierarchy's own
width comes from the plugin's `panelOpen` (useLeftWindowWidth). Closing the
slot makes `activePanel` null, which brings the branch above around on the
next pass and clears that flag too.


## Restricted variant activation (plan-2353)

The student policy permits `variant.activate({ id: 'base' })` and the exact variant
IDs referenced by released scenarios. Base is permitted from boot onward, even
with no active or released scenario. Every other `variant.*` command remains
refused with `student-mode`; the rule is independent of the dispatch origin.
Returning to base does not enable variant management or remove the student policy.

Student-mode limitation, chosen in the Phase 2 fix: deactivating a scenario returns
to base. A non-base variant saved as active in the document is not restored in
student mode, even if it is itself released. No temporary permission for a teacher
variant is granted. The saved document metadata stays unchanged. Normal mode
continues to restore the previously active variant through `variant.activate`.
Scenario switches first perform the same reset before applying the next variant
and enabling its faults.

## Eager module reference

Module descriptions live here to keep the eager source graph small; code files link to this section.

### src/core/hmi/rv-command-registry.ts

rv-command-registry — ONE definition per user action (plan-499).

A command is the single source of truth for label, availability, the
"why not" reason and the execution of an action. Buttons, context-menu items,
keyboard handlers and MCP tool bodies are VIEWS: they all go through
`CommandRegistry.execute`, so the reason a button shows as tooltip is by
construction the reason an agent receives as `{error}`.

Descriptor / implementation split: the descriptor (id, label, capability,
args shape, MCP mirror, lazy `impl` loader) is eager and lives in the open
core; the implementation (`enabled` + `run`) may live in the private asset
editor and is loaded on first use. The community build's stub answers
`impls = {}`, and the descriptor's eager `available` flag turns that into
its declared unavailable reason BEFORE any mode guard runs.

Dispatch order (plan-499 §2.4): unknown → available → context/guard (with
the caller's early identity capture) → lazy impl → identity recheck →
visible → enabled → identity recheck → run → onExecuted.

The registry is origin-agnostic: it never knows "AI". The MCP bridge listens
to `CommandRegistry.onExecuted` and turns `origin: 'mcp'` into the
afterglow; buttons and keys pass `'ui'` / `'shortcut'`.


### src/core/hmi/ActivityBar.tsx

ActivityBar — the VSCode-style left vertical icon strip that owns the buttons
which OPEN a left-docked window. Core windows (Models, Hierarchy, Annotations,
Settings) render directly; plugins contribute via the `activity-bar` slot
(e.g. Connect, Order Manager). All open/close state lives in leftPanelManager
/ the editor plugin (single source of truth); the docked windows render
edge-to-edge to the bar's right (see LeftPanel.buildPanelSx).

NOT to be confused with the floating ButtonPanel, which hosts contextual
mode TOOLS (planner delete/grid/snap, measurement, …) as a floating toolbar.

Desktop: flush vertical bar (width ACTIVITY_BAR_WIDTH). Mobile: a "⋮"
overflow menu pinned to the top-right corner (NOT a bottom strip — the
ButtonPanel owns the bottom edge there).


### src/core/hmi/SignalListItem.tsx

SignalListItem — the standard extended signal row for the WebViewer HMI.

Two-line entry: the signal name on top, a muted monospace subtitle
(`address · dataType · comment`, each optional) below, and the standard
SignalBadge status chip trailing. Reused everywhere a signal is listed —
the ConnectPanel signal list, the signal-binding search overlay, and any
future signal picker — so the presentation stays consistent.

`raw` is optional: omit it and the trailing SignalBadge self-tracks the live
value (viewer + name). Callers that already poll can pass `raw` through.

Listbox ARIA, set when this row is an OPTION of a combobox-controlled list
(SignalSearchOverlay, plan-341 §2.8 d). They belong on the element that
carries `role="option"` — `aria-activedescendant` resolves against `id`,
and a screen reader reads position from THIS element, not from an ancestor.
`ariaSetSize`/`ariaPosInSet` count items only: the virtualized list mixes
group headers into the same index space, so the raw index would announce a
total nobody can see.


### src/core/hmi/rv-signal-badge.tsx

rv-signal-badge.tsx — Central signal rendering for the WebViewer HMI.

Provides:

- SignalBadge: Chip-style signal badge (OutBool ●, InBool ○) used by
  hierarchy browser, tooltip, and property inspector
- useSignalForce: Hook for forcing (pinning) a signal — click-to-force everywhere
- useSignalValues: Hook for live signal polling with direction/type info
- Utility functions for signal direction, color, and label resolution

Character cap for signal names in NON-DOM contexts (plan-422 F4).

The DOM chip no longer uses it. A fixed character count is a guess about
width, and it was guessing against a popover column wide enough for the whole
name — which is how "PLC_ExitConveyorRun" reached the user as
"PLC_ExitCon…". CSS knows the real width; the chip now ellipsises there and
carries the full name in its `title`.

Kept, and exported, for surfaces where CSS cannot help: anything measured in
characters rather than pixels. The 3D badges are NOT such a surface — they
are icon sprites (`port-marker-texture.ts`) and have never drawn the signal
name at all, so there is no canvas limit here to raise.


### src/plugins/variants/index.ts

Eager loader of variants (plan-2013 §2.7, Concept D). The switch is the inspector's ⋮
menu entry "Variant management", remembered per user and per DOCUMENT
(`rv-variant-ui-mode.ts`): a document WITH variants opens with it on, a document without
looks exactly like today, and a user decision survives a reload. With the mode off
nothing is loaded, shown or written — also not for a document WITH a block (U1): it opens
in Base and a save copies the block untouched. Tiny on purpose (9.3 budget); the runtime,
its UI and the command bodies come with `import()`.


### src/main.ts

realvirtual Web Viewer — Entry Point

Thin orchestrator that creates an RVViewer, handles model selection
(URL params, localStorage, Firebase demo mode), and initializes the HMI.

All 3D, simulation, and data logic lives in RVViewer (core/rv-viewer.ts)
and the engine subsystems (core/engine/).
All UI lives in core/hmi/ (layout) and custom/ (content).
