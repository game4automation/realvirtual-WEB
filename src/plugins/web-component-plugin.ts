// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * WebComponentPlugin — wires `WebComponent` script components (plan-210,
 * JS-in-GLB) into the live viewer.
 *
 * Deliberately a PLUGIN (onModelLoaded hook), NOT a scene-loader integration:
 * rv-scene-loader.ts stays untouched; `wireWebComponents()` traverses the
 * loaded root after the fact. The optional one-line loader integration can
 * follow later.
 *
 * Responsibilities:
 *  - The constructor / `?scripts` preference enables same-origin bytes only.
 *    Foreign or unknown bytes require UI consent for their origin and load.
 *    Share-main and bundled-document exceptions retain their own boundaries.
 *  - Lazily creates ONE shared `RVScriptHost` (QuickJS WASM) when the first
 *    model with script components is wired — no bundle/runtime cost otherwise.
 *  - Builds the `SdkEnvironment` per instance from the live viewer:
 *    NodeRegistry lookups (drive/sensor), SignalStore reads/writes/
 *    subscriptions, sensor edges via the `component-event` bus (emitted by
 *    SensorMonitorPlugin — no onChanged chaining).
 *  - Drives the continuous kernel: `tickAll` on onFixedUpdatePre (scripts set
 *    drive targets BEFORE drive physics), `lateTickAll` on onFixedUpdatePost.
 *  - Hot-reload API for the phase-3 editor: `reload(nodePath, code)` →
 *    registry reload (COLD swap) → `component-reloaded` viewer event; and
 *    `reloadOrCreate(nodePath, code)` which additionally mints an instance
 *    for a node that gained its script AFTER load (editor "add script").
 *  - Phase-3 editor UI: script editor panel ('overlay' slot) + toolbar entry
 *    ('button-group' slot) + an 'Edit Script' component action in the
 *    Property Inspector (componentActionRegistry — deliberately NOT wired
 *    into the inspector files themselves, they belong to a parallel
 *    workstream). Monaco loads lazily on first panel open.
 */

import { createElement, lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { bootSkips } from '../core/engine/rv-follower-flag';
import { getScriptStatsCollector } from '../core/stats/script-stats-collector';
import { Code } from '@mui/icons-material';
import type { Object3D } from 'three';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { PluginContext } from '../core/rv-plugin-context';
import type { UISlotEntry, UISlotProps } from '../core/rv-ui-plugin';
import { modeContext } from '../core/rv-mode-manager';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import type { RVDrive } from '../core/engine/rv-drive';
import type { RVSensor } from '../core/engine/rv-sensor';
import type { RVSource } from '../core/engine/rv-source';
import type { RVSink } from '../core/engine/rv-sink';
import type { RVGrip } from '../core/engine/rv-grip';
import { RVJavaScriptStep } from '../core/engine/rv-logic-step';
import { createSceneScriptAccess } from '../core/sdk/rv-sdk-scene';
import { createSignalWriter, type SignalStore } from '../core/engine/rv-signal-store';
import { resolveSignalAccessName } from '../core/engine/rv-signal-placement-scope';
import { RVScriptHost } from '../core/engine/rv-script-host';
import { contentCodeTrust, allowsSameOriginScripts, byteOriginOf, UNKNOWN_BYTE_ORIGIN, type ByteOrigin, documentScriptTrust, trustedCodeOrigin, codeOpeningOf, codeSourceOf, localCodeInput } from '../core/engine/rv-script-trust';
import { cancelScriptCodeConsent, completeConnectedScriptConsent, requestScriptCodeConsent, type ScriptBoot } from '../core/project/rv-code-consent';
import { getBootDocumentOutcome, whenBootDocumentOutcomeSettled } from '../core/hmi/projects/boot-document-outcome';
import { getAssetReference } from '../core/engine/rv-asset-reference';
import { RV_IN_ASSET_REFERENCE_KEY } from '../core/engine/rv-authored-keys';
import { ownExtrasOf, ownValue } from '../core/engine/rv-safe-keys';
import {
  DES_SCRIPTS_UNAVAILABLE_CODE,
  RVWebComponentRegistry,
  computeWebComponentNodePath,
  parseWebComponent,
  wireWebComponents,
  type WebComponentDesBinding,
  type WebComponentDesSinkRef,
  type WebComponentEnvFactory,
  type WebComponentInstance,
} from '../core/engine/rv-web-component-registry';
import type { SdkBeltTarget, SdkSensorTarget, SdkTransportTarget } from '../core/sdk/rv-sdk-self';
import { createSnapGraphPortsBackend } from '../core/sdk/rv-sdk-ports';
import { createLocalFlowBackend, trackFlowLedger } from '../core/sdk/rv-sdk-flow';
import { getMUDataAccess } from '../core/engine/rv-mu-data-access';
import {
  createPathNetworkPathsBackend,
  createPathNetworkRoutingBackend,
} from '../core/sdk/rv-sdk-paths';
import { getConnectionSystem, type ConnectionReplyFn } from '../core/engine/rv-connection-registry';
import { getConnectionHolds } from '../core/engine/rv-connection-hold';
import { RV_ARRIVAL_HOOK, RV_CONN_REQ_HOOK } from '../core/sdk/rv-script-hook';
import type { RVMovingUnit } from '../core/engine/rv-mu';
import type { RVTransportSurface } from '../core/engine/rv-transport-surface';
import { isSurfaceOccupied } from '../behaviors/_shared/surface-occupancy';
import { StateStatistics } from '../core/material-flow/rv-state-statistics';
import { componentActionRegistry } from '../core/hmi/rv-component-action-registry';
import { WEB_COMPONENT_TYPE } from '../core/hmi/scene/rv-scene-edits';
import { ScriptToolbarButton } from '../core/hmi/script/ScriptToolbarButton';
import { getScriptEditorState, resetScriptEditorStore, subscribeScriptEditor } from '../core/hmi/script/script-editor-store';
import { registerScriptEditorWindow, SCRIPT_EDITOR_WINDOW } from '../core/hmi/script/script-editor-window';
import { toggleWindow } from '../core/hmi/register-window';
import { clearProblem, clearProblemsOfCode, reportProblem } from '../core/hmi/problems-store';

const ScriptEditorPanel = lazy(() => import('../core/hmi/script/ScriptEditorPanel')
  .then(m => ({ default: m.ScriptEditorPanel })));

/** Keep the editor, save pipeline and SDK declarations out of startup. */
function ScriptEditorSlot({ viewer }: UISlotProps) {
  const state = useSyncExternalStore(subscribeScriptEditor, getScriptEditorState);
  const opened = useRef(false);
  // The old eager panel remembered selection changes even while closed. Keep
  // that small subscription here, including while the editor chunk is loading.
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  useEffect(() => viewer.on('selection-changed', snap => setSelectedPath(snap.primaryPath)), [viewer]);
  if (state.open) opened.current = true;
  if (!opened.current) return null;
  // Once opened, keep the panel mounted on close so its local draft state has
  // the same lifetime as before this import became lazy.
  return createElement(Suspense, { fallback: null },
    createElement(ScriptEditorPanel, { viewer, initialSelectedPath: selectedPath }));
}

/** plan-2212 Phase 2: a script's `self.sink(path)` names no sink of the DES run. */
export const DES_SCRIPT_SINK_UNRESOLVED_CODE = 'des-script-sink-unresolved';
/** plan-2212 Phase 2: a script subscribes / unsubscribes a DES sink outside setup(). */
export const DES_SCRIPT_SINK_RUNTIME_CODE = 'des-script-sink-runtime';

export interface WebComponentPluginOptions {
  /** Enable verified same-origin scripts. Foreign bytes still require consent. Default: false. */
  allowScripts?: boolean;
  /** Per host→VM call deadline in ms (default: script-host default, 5 ms). */
  callDeadlineMs?: number;
  /** QuickJS host factory (default: `RVScriptHost.create`). Tests inject a cold / failing host here. */
  createHost?: () => Promise<RVScriptHost>;
}

/** Guard: the component-action registry accumulates — register once per session. */
let actionRegistered = false;

/** Node-address source of DES ids: a headless host's `desAddresses`, else the viewer's NodeRegistry. */
function desAddressSource(viewer: RVViewer): { getAddressForNode(node: Object3D): string | null } | null {
  const host = viewer as unknown as { desAddresses?: { getAddressForNode(node: Object3D): string | null } | null };
  return host.desAddresses ?? viewer.registry ?? null;
}

/** Register the SDK-visible script error output with an explicit PLC type. */
export function ensureWebComponentErrorSignal(
  signals: SignalStore,
  nodeName: string,
  nodePath: string,
): string {
  const errorSignal = `${nodeName}.Error`;
  if (signals.getPath(errorSignal) === undefined) {
    signals.register(errorSignal, `${nodePath}/Error`, false, 'PLCInputBool');
  }
  return errorSignal;
}

/** True when `node` sits inside a placement (planner placement or nested reference content) below `root`. */
function isInPlacedContent(node: Object3D, root: Object3D): boolean {
  for (let cur: Object3D | null = node; cur && cur !== root; cur = cur.parent) {
    const ud = cur.userData as { _layoutId?: unknown; _layoutNestedOf?: unknown } | undefined;
    if (typeof ud?._layoutId === 'string' || typeof ud?._layoutNestedOf === 'string') return true;
  }
  return false;
}

/**
 * plan-2327 §2.6 — the boundary of a shared link's MAIN document: `node` is
 * neither placed content ({@link isInPlacedContent}) nor, itself or through
 * any ancestor below `root`, an `AssetReference` node. Embedded references
 * count too: a flat export inlines a foreign asset under its (embedded)
 * reference node and removes the layout marker, so only the reference
 * identifies the subtree as someone else's content — and the share boot
 * accepts embedded references (`rv-share-boot.ts`).
 *
 * The runtime hierarchy alone is not enough (post-impl review B1): the
 * `Kinematic` pre-bake hook may re-parent a node out of a reference subtree
 * under a main-model node. The recipe's `prepare` therefore stamps the
 * AUTHORED provenance before any hook runs ({@link RV_IN_ASSET_REFERENCE_KEY},
 * `stampAssetReferenceProvenance`), and a stamped node or ancestor is refused
 * here as well.
 */
function isInShareMainDocument(node: Object3D, root: Object3D): boolean {
  for (let cur: Object3D | null = node; cur && cur !== root; cur = cur.parent) {
    const ud = cur.userData as { _layoutId?: unknown; _layoutNestedOf?: unknown } & Record<string, unknown> | undefined;
    if (typeof ud?._layoutId === 'string' || typeof ud?._layoutNestedOf === 'string') return false;
    if (ud?.[RV_IN_ASSET_REFERENCE_KEY] === true) return false;
    if (getAssetReference(cur)) return false;
  }
  return true;
}

export class WebComponentPlugin implements RVViewerPlugin {
  readonly id = 'web-component';

  /**
   * Editor UI: lazy Monaco panel (always registered as an overlay so the
   * 'Edit Script' component action can open it), plus a toolbar entry that is
   * only shown when scripting is enabled (`allowScripts` / `?scripts`). With
   * scripting off — the default for loaded models — the HMI shows no script
   * button.
   */
  readonly slots: UISlotEntry[];

  private viewer: RVViewer | null = null;
  private context?: PluginContext;
  private registry: RVWebComponentRegistry | null = null;
  private host: RVScriptHost | null = null;
  private hostPromise: Promise<RVScriptHost> | null = null;
  private allowScripts: boolean;
  private readonly callDeadlineMs?: number;
  private readonly unsubs: Array<() => void> = [];
  /** Live per-instance flow ledgers (reset on `simulation-reset`, plan-259). */
  private readonly liveFlows = new Set<{ reset(): void }>();
  /** Guards async wiring against a newer load/clear racing the WASM load. */
  private wireToken = 0;
  private lastLoad: { result: LoadResult; viewer: RVViewer } | null = null;
  private readonly approvedChains = new WeakMap<Object3D, () => boolean>();
  private consentScope: object = {};
  private manuallyStopped = false;
  /** A connection's Stop decision cannot be undone by an editor or hot reload. */
  private liveStopped = false;
  private liveStoppedLoad: LoadResult | null = null;
  private readonly connectedPermissions = new Map<Object3D, Promise<boolean>>();
  private readonly connectedAllowed = new Set<Object3D>();
  private readonly documentPermissions = new Map<Object3D, { allowed: boolean | null; promise?: Promise<boolean> }>();
  private readonly originPermissions = new Map<string, { allowed: boolean | null; promise: Promise<boolean>; boot?: ScriptBoot }>();
  private readonly permissionListeners = new Set<() => void>();
  /** Placements may be announced by an earlier plugin's model-loaded hook. */
  private readonly announcedPlacements = new Set<Object3D>();
  readonly subscribeScriptPermissions = (cb: () => void): (() => void) => {
    this.permissionListeners.add(cb);
    return () => { this.permissionListeners.delete(cb); };
  };
  private permissionsChanged(): void { for (const cb of this.permissionListeners) cb(); }
  private invalidateConsent(): void {
    cancelScriptCodeConsent(this.consentScope);
    this.consentScope = {};
    this.documentPermissions.clear();
    this.originPermissions.clear();
    this.connectedPermissions.clear();
    this.connectedAllowed.clear();
    this.wireToken++;
  }
  /** Wiring in flight (`wire` / `wirePlaced`) — what {@link whenWired} joins on. */
  private readonly pendingWires = new Set<Promise<void>>();
  private readonly createHost: () => Promise<RVScriptHost>;
  /**
   * Active DES binding (plan-2212), applied to the current registry AND to a
   * registry created later (QuickJS loaded after the run started, trust
   * release) — every instance minted while it is set runs on the DES clock.
   */
  private desBinding: WebComponentDesBinding | null = null;
  /** Why the last wiring could not create script instances (QuickJS load failure); null when fine. */
  private lastWireError: string | null = null;

  constructor(opts: WebComponentPluginOptions = {}) {
    this.allowScripts = opts.allowScripts === true;
    this.callDeadlineMs = opts.callDeadlineMs;
    this.createHost = opts.createHost ?? (() => RVScriptHost.create());
    // The Monaco script editor is authoring — gone in the Viewer (plan-387 F4).
    // Gated per-entry rather than with a `modes` declaration on the plugin, for
    // two independent reasons:
    //  1. The script RUNTIME must keep working in the Viewer; this plugin is not
    //     `core`, so `modes` would disable it outright and stop user scripts.
    //  2. The `button-group` entry below carries a `visibilityId` but NO rule,
    //     so ButtonPanel currently hides it outside hmi for free. `modes` would
    //     compile a rule onto it and make it appear in DES/Planner/Editor —
    //     the F6 regression described in plan-387 §2.2a/B2.
    // SlotRenderer only applies a rule when a `visibilityId` is present, hence
    // the explicit id.
    this.slots = [{
      slot: 'overlay', component: ScriptEditorSlot, order: 97,
      visibilityId: 'script-editor-panel',
      visibilityRule: { hiddenIn: [modeContext('viewer')] },
    }];
    if (this.allowScripts) {
      this.slots.unshift({
        slot: 'button-group',
        component: ScriptToolbarButton,
        order: 62,
        visibilityId: 'script-editor',
      });
    }
  }

  init(viewer: RVViewer, context?: PluginContext): void {
    this.viewer = viewer;
    this.context = context;
    if (bootSkips('behavior-scripts')) return;
    // The Script Editor window in the panel registry (plan-2578 P4): released on
    // deactivation and dispose, restored on activation (plugins 4, ui-surfaces 6).
    this.registerScriptWindow(viewer);
    if (context) this.unsubs.push(context.registerScriptLiveController({
      stop: () => {
        this.liveStopped = true;
        this.liveStoppedLoad = this.lastLoad?.result ?? null;
        this.invalidateConsent();
        this.registry?.dispose();
        this.registry = null;
        this.updateUntrustedRunning();
        this.permissionsChanged();
      },
      allowLive: () => {
        const main = this.lastLoad?.result.root;
        if (main) for (const inst of this.instances) this.connectedAllowed.add(this.documentRoot(inst.node, main));
        completeConnectedScriptConsent(this.consentScope, new Set([...this.connectedAllowed].map(root => `script-live:${root.uuid}`)));
        if (this.lastLoad) {
          this.track(this.wire(this.lastLoad.result, this.lastLoad.viewer));
          for (const root of this.announcedPlacements) this.track(this.wirePlaced(root, this.lastLoad.viewer));
        }
      },
    }));
    this.unsubs.push(
      viewer.on('simulation-reset', () => {
        // plan-2212: DES-bound instances are rebuilt by the DES runner's reset
        // (fresh VM, run seed) — an `onReset` here would run on the outgoing
        // VM BEFORE the run is archived and schedule onto the old queue.
        if (!this.registry?.desBound) this.registry?.resetAll();
        // Flow-ledger reset coupling (plan-259 §5.2): a restarted sim must not
        // see ghost MUs parked in a script component's ledger. The engine-side
        // holds/reply handles are reset by the ConnectionSystemPlugin.
        for (const flow of this.liveFlows) flow.reset();
      }),
      // Each late/recursive placement is checked with its containing documents.
      viewer.on('layout-content-added', (data: unknown) => {
        const root = (data as { root?: Object3D } | undefined)?.root;
        if (root) {
          this.announcedPlacements.add(root);
          this.track(this.wirePlaced(root, viewer));
        }
      }),
      viewer.on('layout-content-removed', (data: unknown) => {
        const root = (data as { root?: Object3D } | undefined)?.root;
        if (root) {
          for (const placed of this.announcedPlacements) {
            if (this.isUnderDocument(placed, root)) this.announcedPlacements.delete(placed);
          }
          this.unwirePlaced(root);
        }
      }),
    );
    this.registerEditScriptAction();
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  onModelLoaded(result: LoadResult, viewer: RVViewer): void {
    if (bootSkips('behavior-scripts')) return;
    // plan-2212: a refusal of the previous document's DES run is not this one's.
    clearProblem(DES_SCRIPTS_UNAVAILABLE_CODE);
    clearProblemsOfCode(DES_SCRIPT_SINK_UNRESOLVED_CODE);
    clearProblemsOfCode(DES_SCRIPT_SINK_RUNTIME_CODE);
    this.invalidateConsent();
    this.manuallyStopped = false;
    this.liveStopped = this.liveStoppedLoad === result;
    if (!this.liveStopped) this.liveStoppedLoad = null;
    this.registry?.dispose();
    this.registry = null;
    this.updateUntrustedRunning();
    this.lastLoad = { result, viewer };
    this.track(this.wire(result, viewer));
    // Consume only roots delivered by the placement event, never a snap scan
    // of a scene that may still be loading (plugins 3).
    for (const root of this.announcedPlacements) {
      if (this.isUnderDocument(root, result.root)) this.track(this.wirePlaced(root, viewer));
      else this.announcedPlacements.delete(root);
    }
    this.permissionsChanged();
  }

  onModelCleared(): void {
    this.invalidateConsent();        // cancels consent and an in-flight async wire
    this.lastLoad = null;
    this.suspendedLoad = null;       // a model cleared while switched off is not restored
    this.announcedPlacements.clear();
    this.lastWireError = null;
    // plan-2212: the DES run's "scripts unavailable" belongs to the document that goes.
    clearProblem(DES_SCRIPTS_UNAVAILABLE_CODE);
    clearProblemsOfCode(DES_SCRIPT_SINK_UNRESOLVED_CODE);
    clearProblemsOfCode(DES_SCRIPT_SINK_RUNTIME_CODE);
    this.registry?.dispose();
    this.registry = null;
    this.updateUntrustedRunning();
    resetScriptEditorStore();
    this.permissionsChanged();
  }

  onFixedUpdatePre(dt: number): void {
    this.registry?.tickAll(dt);
  }

  onFixedUpdatePost(dt: number): void {
    this.registry?.lateTickAll(dt);
  }

  /** Release of the Script Editor window opener (plan-2578 P4). */
  private offScriptWindow: (() => void) | null = null;
  /** The model this plugin held when the user switched it off, for {@link onActivate}. */
  private suspendedLoad: { result: LoadResult; viewer: RVViewer } | null = null;

  private registerScriptWindow(viewer: RVViewer): void {
    this.offScriptWindow?.();
    this.offScriptWindow = registerScriptEditorWindow(viewer);
  }

  /**
   * Switched off by the user: the Script Editor window leaves `ui.panel.*`
   * (plugins 4, ui-surfaces 6) and the scripts stop. The script teardown is
   * exactly what the viewer's fallback did before this hook existed (one
   * `onModelCleared` for the model it holds); `onModelCleared` is idempotent,
   * so a later real model clear running it again is safe (rv-plugin invariant 3).
   */
  onDeactivate(): void {
    this.offScriptWindow?.();
    this.offScriptWindow = null;
    const held = this.lastLoad;
    if (held) this.onModelCleared();
    this.suspendedLoad = held;
  }

  /**
   * Switched back on: the window returns and the held model is wired again —
   * the replay the viewer's fallback did — unless the model changed meanwhile
   * (a missed load is replayed by the viewer before this hook; a cleared model
   * dropped the held one in {@link onModelCleared}).
   */
  onActivate(viewer: RVViewer): void {
    this.registerScriptWindow(viewer);
    const held = this.suspendedLoad;
    this.suspendedLoad = null;
    if (held && !this.lastLoad && viewer.lastLoadResult === held.result) this.onModelLoaded(held.result, held.viewer);
  }

  dispose(): void {
    this.offScriptWindow?.();
    this.offScriptWindow = null;
    this.suspendedLoad = null;
    this.onModelCleared();
    for (const unsub of this.unsubs) unsub();
    this.unsubs.length = 0;
    this.host?.dispose();
    this.host = null;
    this.hostPromise = null;
  }

  // ── Public API (phase-3 editor / MCP) ──────────────────────────────────

  /** Same-origin preference only; foreign-document permission is separate. */
  get scriptsAllowed(): boolean {
    return this.allowScripts;
  }

  /** The editor can select a foreign placement inside an allowed main document. */
  scriptsAllowedFor(nodePath: string | null): boolean {
    const main = this.lastLoad?.result.root;
    if (!main) return this.allowScripts;
    if (!nodePath) return this.scriptsAllowedForRoot(main);
    let target: Object3D | null = null;
    main.traverse(n => { if (computeWebComponentNodePath(n) === nodePath) target = n; });
    if (!target) return false;
    const root = this.documentRoot(target, main);
    return this.includesDocumentNode(root, target) && this.scriptsAllowedForRoot(root);
  }

  /** Enabling retries refused questions; it never grants a foreign origin. */
  async setAllowScripts(allow: boolean): Promise<void> {
    this.allowScripts = allow;
    this.manuallyStopped = !allow;
    if (!allow) {
      this.invalidateConsent();
      this.registry?.dispose();
      this.registry = null;
      this.updateUntrustedRunning();
    } else if (this.lastLoad && !this.liveStopped) {
      for (const [root, state] of this.documentPermissions) if (state.allowed === false) this.documentPermissions.delete(root);
      for (const [origin, state] of this.originPermissions) if (state.allowed === false) this.originPermissions.delete(origin);
      this.connectedPermissions.clear();
      const { result, viewer } = this.lastLoad;
      this.track(this.wire(result, viewer));
      for (const root of this.announcedPlacements) this.track(this.wirePlaced(root, viewer));
    }
    this.permissionsChanged();
    await this.whenWired();
  }

  /** Live script instances (empty while the trust gate is closed). */
  get instances(): WebComponentInstance[] {
    return this.registry?.list() ?? [];
  }

  /**
   * Resolves once every wiring in flight has settled — the main model's
   * (`onModelLoaded`), every placement's announced so far
   * (`layout-content-added`) and a trust-gate flip's. Wiring is asynchronous
   * because the QuickJS host loads lazily on the first scripted model, so a
   * caller that reads {@link instances} right after `whenSceneReady()` may
   * see the count BEFORE the scripts exist. This is the join for that; a
   * caller with nothing in flight resolves immediately. Never rejects — a
   * failed wire has already warned.
   */
  async whenWired(): Promise<void> {
    while (this.pendingWires.size > 0) await Promise.all([...this.pendingWires]);
  }

  /** Register an in-flight wire for {@link whenWired}; errors are swallowed here, the wire itself reports. */
  private track(wire: Promise<void>): void {
    const settled: Promise<void> = wire
      .catch((err: unknown) => { console.warn('[web-component] wiring failed:', err); })
      .finally(() => { this.pendingWires.delete(settled); });
    this.pendingWires.add(settled);
  }

  // ── DES binding (plan-2212) — called structurally by the DES runner ─────

  /**
   * Bind every script component to the DES run: each instance is rebuilt on
   * the DES event clock with its run seed fixed before `setup()`. The binding
   * stays active until {@link unbindDes}, so instances created later (a cold
   * QuickJS host, a placement, a trust release, an editor reload) are built
   * the same way. Called again for every replication.
   */
  bindDes(binding: WebComponentDesBinding): void {
    this.desBinding = binding;
    this.registry?.bindDes(binding);
  }

  /** Back to the frame clock: every instance is rebuilt continuous (fresh state). */
  unbindDes(): void {
    if (!this.desBinding) return;
    this.desBinding = null;
    this.registry?.unbindDes();
  }

  /** True while a DES binding is active. */
  get desBound(): boolean {
    return this.desBinding !== null;
  }

  /** True while a wiring is in flight — the scripts of the current scene do not all exist yet. */
  get wiringPending(): boolean {
    return this.pendingWires.size > 0;
  }

  /** Why the last wiring created no script instances (QuickJS load failure), else null. */
  wiringError(): string | null {
    return this.lastWireError;
  }

  /**
   * Live script components + kernel adapters for the DES snapshot pipeline
   * (plan-261 B4). Resolved by the (private) DES runner via
   * `host.getPlugin('web-component')` — structural, public types only.
   */
  listScriptComponents(): ReturnType<RVWebComponentRegistry['listScriptComponents']> {
    return this.registry?.listScriptComponents() ?? [];
  }

  /** Hot-reload one component (§4.4): COLD swap, `component-reloaded` event. */
  reload(nodePath: string, jsCode: string): void {
    if (this.liveStopped) return;
    if (!this.registry) {
      console.warn('[web-component] reload ignored — scripting disabled or no model loaded');
      return;
    }
    const main = this.lastLoad?.result.root;
    const inst = this.registry.get(nodePath);
    const root = main && inst && this.documentRoot(inst.node, main);
    if (root) contentCodeTrust.reload?.(root, jsCode, inst?.node);
    if (root && this.scriptsAllowedForRoot(root)) {
      this.registry.reload(nodePath, jsCode);
      this.updateUntrustedRunning();
    } else this.track(this.reloadOrCreate(nodePath, jsCode).then(() => {}));
  }

  /**
   * Editor save sink (phase 3): reloads an existing instance, or MINTS one
   * for a node that gained its `WebComponent` after load (the editor's
   * "add script" path — `wireWebComponents` only ran at model load). Builds
   * the registry lazily when the model carried no scripts at load time.
   * Returns false when nothing could run (trust gate closed / no model /
   * node not found) — persistence via the setCode op is unaffected then.
   */
  async reloadOrCreate(nodePath: string, jsCode: string): Promise<boolean> {
    if (!this.lastLoad || this.manuallyStopped || this.liveStopped) return false;
    const { result, viewer } = this.lastLoad;
    // Newly scripted node: resolve it with the SAME path convention the
    // wiring uses, parse the materialised WebComponent entry (the setCode op
    // has already written Code into userData) and mint an instance.
    let node: (typeof result.root) | null = null;
    result.root.traverse((n) => {
      if (!node && computeWebComponentNodePath(n) === nodePath) node = n;
    });
    if (!node) {
      console.warn(`[web-component] reloadOrCreate('${nodePath}'): node not found in the loaded scene`);
      return false;
    }
    const root = this.documentRoot(node, result.root);
    if (!this.includesDocumentNode(root, node)) return false;
    contentCodeTrust.reload?.(root, jsCode, node);
    const scope = this.consentScope;
    if (!await this.authorizeDocument(root, Math.max(1, this.documentScriptCount(root)))) return false;
    if (scope !== this.consentScope) return false;
    const registry = this.registry ?? await this.ensureRegistry(result, viewer);
    if (!registry || scope !== this.consentScope) return false;
    do {
      if (!await this.authorizeLiveStart(root, Math.max(1, this.documentScriptCount(root)))) return false;
      if (scope !== this.consentScope) return false;
    } while (this.needsLiveConsent(root));
    if (!this.scriptsAllowedForRoot(root) || !this.isUnderDocument(root, result.root)) return false;
    if (registry.get(nodePath)) {
      registry.reload(nodePath, jsCode);
      this.updateUntrustedRunning();
      return true;
    }
    const raw = ownValue(ownExtrasOf((node as { userData?: unknown }).userData), WEB_COMPONENT_TYPE);
    const meta = parseWebComponent(raw) ?? parseWebComponent({})!;
    if (this.isUntrustedDocument(root)) this.context?.setUntrustedScriptsRunning(true);
    registry.create(nodePath, node, { ...meta, code: jsCode });
    this.updateUntrustedRunning();
    viewer.emit('component-reloaded', { nodePath });
    return true;
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private isDocumentBoundary(node: Object3D): boolean {
    return typeof node.userData?._layoutId === 'string' || typeof node.userData?._layoutNestedOf === 'string';
  }

  private isUnderDocument(node: Object3D, root: Object3D): boolean {
    for (let cur: Object3D | null = node; cur; cur = cur.parent) if (cur === root) return true;
    return false;
  }

  private documentRoot(node: Object3D, main: Object3D): Object3D {
    for (let cur: Object3D | null = node; cur && cur !== main; cur = cur.parent) {
      if (this.isDocumentBoundary(cur)) return cur;
    }
    return main;
  }

  private includesDocumentNode(root: Object3D, node: Object3D): boolean {
    if (node !== root && isInPlacedContent(node, root)) return false;
    // Share-main is the established exception, excluding even embedded refs.
    return root !== this.lastLoad?.result.root || this.lastLoad.result.scriptTrust !== 'share-main'
      || isInShareMainDocument(node, root);
  }

  private documentScriptCount(root: Object3D): number {
    let found = 0;
    root.traverse(node => {
      if (this.includesDocumentNode(root, node)
        && ownValue(ownExtrasOf(node.userData), WEB_COMPONENT_TYPE) !== undefined) found++;
    });
    return found;
  }

  /**
   * Outermost first: a reference node's own blocks and AssetOverrides belong to
   * the containing file, not to the asset instantiated beneath it. Conservatively
   * gate the whole placement on the chain, including recursive/routed overrides,
   * rather than letting same-origin asset bytes launder foreign-authored code.
   * Keep the asset's own byte metadata intact (it is also used by shared bakes).
   */
  private documentOriginChain(root: Object3D): Array<{ root: Object3D; origin: ByteOrigin }> {
    const load = this.lastLoad;
    if (!load) return [{ root, origin: UNKNOWN_BYTE_ORIGIN }];
    const chain: Array<{ root: Object3D; origin: ByteOrigin }> = [];
    for (let cur: Object3D | null = root; cur; cur = cur.parent) {
      if (cur === load.result.root) {
        chain.push({ root: cur, origin: load.result.byteOrigin ?? UNKNOWN_BYTE_ORIGIN });
        break;
      }
      if (cur === root || this.isDocumentBoundary(cur)) chain.push({ root: cur, origin: byteOriginOf(cur) });
    }
    return chain.reverse();
  }

  private documentOrigin(root: Object3D): ByteOrigin {
    const chain = this.documentOriginChain(root);
    // Trust never improves by nesting. Retain ALL foreign origins for consent,
    // so an approval for an outer origin cannot also approve a different asset.
    return (chain.find(entry => entry.origin.originClass === 'foreign-or-unknown')
      ?? chain[chain.length - 1])!.origin;
  }

  /** Reparenting or closure voids consent (plugins 5a, D-5a). */
  private captureChain(root: Object3D): () => boolean {
    const chain = this.documentOriginChain(root);
    return () => {
      const now = this.documentOriginChain(root);
      return chain.length === now.length && chain.every(({ root, origin }, i) =>
        now[i].root === root && now[i].origin === origin && !codeOpeningOf(origin)?.closed);
    };
  }

  private implicitlyAllowed(root: Object3D): boolean {
    if (this.manuallyStopped || this.liveStopped) return false;
    const load = this.lastLoad;
    // plan-2810 A4: a revoked package open grants nothing implicitly, `share-main` included.
    if (!load || this.documentPermissions.get(root)?.allowed === false || contentCodeTrust.denies?.(root)) return false;
    if (this.contentAllows(root)) return true;
    if (root === load.result.root && load.result.scriptTrust === 'share-main') {
      return documentScriptTrust(load.viewer.currentModelSource ?? null, load.result.scriptTrust).trusted;
    }
    const chain = this.documentOriginChain(root);
    if (chain[0]?.root !== load.result.root) return false;
    if (load.viewer.currentModelSource?.shareLoad || load.result.scriptTrust === 'share-main') {
      return allowsSameOriginScripts(this.documentOrigin(root), this.allowScripts);
    }
    return chain.every(({ origin }) => trustedCodeOrigin(origin)
      || (this.allowScripts && localCodeInput(origin)));
  }

  private scriptsAllowedForRoot(root: Object3D): boolean {
    return !this.manuallyStopped && !this.liveStopped
      && (!this.isLiveConnected() || !this.isUntrustedDocument(root) || this.connectedAllowed.has(root))
      && (this.implicitlyAllowed(root) || (this.documentPermissions.get(root)?.allowed === true
        && this.approvedChains.get(root)?.() === true));
  }

  private isLiveConnected(): boolean {
    const live = this.context?.liveAttachState;
    return live?.interfaceActive === true || live?.connectStream === true;
  }

  private needsLiveConsent(root: Object3D): boolean {
    return this.isLiveConnected() && this.isUntrustedDocument(root) && !this.connectedAllowed.has(root);
  }

  /** Trusted-content rule (plan-2559): only this document's nodes and running
   * instances count; another document's instance never decides for this one. */
  private contentAllows(root: Object3D): boolean {
    return contentCodeTrust.allows?.(root,
      n => this.isUnderDocument(n, root) && this.includesDocumentNode(root, n), this.instances) === true;
  }

  private isUntrustedDocument(root: Object3D): boolean {
    const load = this.lastLoad;
    // Package code approval alone never authorizes an active connection.
    if (load?.result.scriptTrust === 'share-main') {
      const src = load.viewer.currentModelSource;
      return !src?.encryptedShare || src.untrusted || !!contentCodeTrust.denies?.(root)
        || !(root === load.result.root ? documentScriptTrust(src, 'share-main').trusted : this.contentAllows(root));
    }
    return !this.contentAllows(root) && this.documentOrigin(root).originClass === 'foreign-or-unknown';
  }

  private updateUntrustedRunning(): void {
    const main = this.lastLoad?.result.root;
    this.context?.setUntrustedScriptsRunning(!!main && this.instances.some(inst =>
      inst.ok && this.isUntrustedDocument(this.documentRoot(inst.node, main))));
  }

  /** Called again after the WASM wait, immediately before creating/reloading instances. */
  private authorizeLiveStart(root: Object3D, count: number): Promise<boolean> {
    if (this.liveStopped || this.manuallyStopped || !this.lastLoad) return Promise.resolve(false);
    if (!this.isLiveConnected() || !this.isUntrustedDocument(root)) return Promise.resolve(true);
    if (this.connectedAllowed.has(root)) return Promise.resolve(true);
    const existing = this.connectedPermissions.get(root);
    if (existing) return existing;
    const scope = this.consentScope;
    const current = this.captureChain(root);
    const promise = requestScriptCodeConsent(this.documentOrigin(root).sourceOrigin ?? null, count, scope, true, `script-live:${root.uuid}`)
      .then(allowed => {
        if (scope !== this.consentScope || this.liveStopped || !current()) return false;
        this.approvedChains.set(root, current);
        if (allowed) {
          this.connectedAllowed.add(root);
          this.documentPermissions.set(root, { allowed: true });
        } else this.documentPermissions.set(root, { allowed: false });
        this.permissionsChanged();
        return allowed;
      });
    this.connectedPermissions.set(root, promise);
    return promise;
  }

  private authorizeDocument(root: Object3D, count: number): Promise<boolean> {
    if (this.manuallyStopped || this.liveStopped || !this.lastLoad) return Promise.resolve(false);
    if (this.isLiveConnected() && this.isUntrustedDocument(root)) return this.authorizeLiveStart(root, count);
    if (this.implicitlyAllowed(root)) return Promise.resolve(true);
    const previous = this.documentPermissions.get(root);
    if (previous) return previous.promise ?? Promise.resolve(previous.allowed === true);
    const chain = this.documentOriginChain(root);
    const share = this.lastLoad.result.scriptTrust === 'share-main' || this.lastLoad.viewer.currentModelSource?.shareLoad;
    // Local scripts still need opt-in. A local parent must not suppress a foreign placement's prompt (5a).
    if (!this.allowScripts && (share || localCodeInput(chain[chain.length - 1].origin))) {
      return Promise.resolve(false);
    }
    const current = this.captureChain(root);
    const scope = this.consentScope;
    const seen = new Set<string>();
    const requests = chain.flatMap(entry => {
      const { origin } = entry;
      if (share) return origin.originClass === 'foreign-or-unknown' ? [entry] : [];
      if (trustedCodeOrigin(origin) || localCodeInput(origin)) return [];
      const opening = codeOpeningOf(origin);
      if (opening && !trustedCodeOrigin(opening.manifest)) {
        return [{ root: entry.root, origin: opening.manifest }, entry];
      }
      return [entry];
    }).flatMap(entry => {
      const domain = share ? entry.origin.sourceOrigin : codeSourceOf(entry.origin);
      const key = domain ?? `script-document:${entry.root.uuid}`;
      if (seen.has(key)) return [];
      seen.add(key);
      let decision = this.originPermissions.get(key);
      if (decision?.allowed == null) {
        // Late joins keep the original owner (plugins 5a, D-bootq-per-viewer).
        const boot = decision ? decision.boot : getBootDocumentOutcome() === 'pending'
          ? { owner: this.viewer, settled: whenBootDocumentOutcomeSettled() } : undefined;
        const promise = requestScriptCodeConsent(domain ?? null, count, scope, false,
          domain === undefined ? key : undefined, undefined, boot);
        if (!decision) {
          decision = { allowed: null, promise, boot };
          this.originPermissions.set(key, decision);
          const pending = decision;
          void promise.then(allowed => { if (scope === this.consentScope) pending.allowed = allowed; });
        }
      }
      return [decision.promise];
    });
    if (!requests.length) return Promise.resolve(false);
    const state: { allowed: boolean | null; promise?: Promise<boolean> } = { allowed: null };
    const promise = Promise.all(requests).then(answers => {
      if (scope !== this.consentScope || !current()) return false;
      this.approvedChains.set(root, current);
      const allowed = answers.every(Boolean);
      state.allowed = allowed;
      this.permissionsChanged();
      return allowed;
    });
    state.promise = promise;
    this.documentPermissions.set(root, state);
    this.permissionsChanged();
    return promise;
  }

  private async wire(result: LoadResult, viewer: RVViewer): Promise<void> {
    const found = this.documentScriptCount(result.root);
    if (found === 0) return;
    const trust = documentScriptTrust(viewer.currentModelSource ?? null, result.scriptTrust);
    if (!this.allowScripts && this.implicitlyAllowed(result.root) && trust.trusted) {
      console.info(`[web-component] ${found} script component(s) in this model — execution enabled: ${trust.reason} (trust gate, plan-210 §10).`);
    }
    await this.wireDocument(result.root, found, result, viewer);
  }

  /** Per-placement work is delivered only by layout-content-added. */
  private async wirePlaced(root: Object3D, viewer: RVViewer): Promise<void> {
    const load = this.lastLoad;
    if (!load || !this.isUnderDocument(root, load.result.root)) return;
    const found = this.documentScriptCount(root);
    if (found === 0) return;
    await this.wireDocument(root, found, load.result, viewer);
  }

  private async wireDocument(root: Object3D, count: number, result: LoadResult, viewer: RVViewer): Promise<void> {
    const scope = this.consentScope;
    const current = this.captureChain(root);
    if (!await this.authorizeDocument(root, count)) {
      const trust = documentScriptTrust(viewer.currentModelSource ?? null, result.scriptTrust);
      const reason = this.documentOrigin(root).originClass === 'foreign-or-unknown'
        ? 'foreign or unknown origin' : trust.reason;
      console.info(`[web-component] ${count} script component(s) — execution disabled (trust gate, plan-210 §10; ${reason}). Ask again in the Script Editor.`);
      return;
    }
    if (scope !== this.consentScope) return;
    const registry = this.registry ?? await this.ensureRegistry(result, viewer);
    if (!registry || scope !== this.consentScope || !current()) return;
    do {
      if (!await this.authorizeLiveStart(root, count)) return;
      if (scope !== this.consentScope) return;
    } while (this.needsLiveConsent(root));
    if (!this.scriptsAllowedForRoot(root)) return;
    if (!this.isUnderDocument(root, result.root)) return;
    const wired = wireWebComponents(root, registry, {
      allowScripts: true,
      include: node => {
        if (!current() || !this.scriptsAllowedForRoot(root) || !this.includesDocumentNode(root, node)
          || registry.get(computeWebComponentNodePath(node))) return false;
        // setup() can synchronously emit events, including a connection request.
        if (this.isUntrustedDocument(root)) this.context?.setUntrustedScriptsRunning(true);
        return true;
      },
    });
    if (wired.malformed > 0) console.warn(`[web-component] ${wired.malformed} malformed script component(s) skipped`);
    this.updateUntrustedRunning();
  }

  /** The reverse of {@link wirePlaced}: dispose every instance whose node is under `root`. */
  private unwirePlaced(root: Object3D): void {
    const registry = this.registry;
    if (!registry) return;
    for (const inst of registry.list()) {
      let under = false;
      for (let cur: Object3D | null = inst.node; cur; cur = cur.parent) if (cur === root) { under = true; break; }
      if (under) registry.disposeInstance(inst.nodePath);
    }
    this.updateUntrustedRunning();
  }

  /**
   * Builds (or returns) the instance registry for the current load — shared
   * by the load-time wire and the editor's reloadOrCreate. Loads the QuickJS
   * WASM host lazily; a newer load/clear supersedes the async wait.
   */
  private async ensureRegistry(result: LoadResult, viewer: RVViewer): Promise<RVWebComponentRegistry | null> {
    if (this.registry) return this.registry;
    const token = this.wireToken;
    let host: RVScriptHost;
    try {
      host = await this.ensureHost();
    } catch (err) {
      console.warn('[web-component] QuickJS host failed to load — script components stay inactive:', err);
      this.lastWireError = `QuickJS script host failed to load: ${err instanceof Error ? err.message : String(err)}`;
      return null;
    }
    this.lastWireError = null;
    // plan-2212: the host is there - an earlier "scripts unavailable" refusal is resolved.
    clearProblem(DES_SCRIPTS_UNAVAILABLE_CODE);
    if (token !== this.wireToken) return null;   // superseded by newer load/clear
    if (this.registry) return this.registry;     // a concurrent caller won

    const registry = new RVWebComponentRegistry({
      // plan-2212 Phase 3: the SAME address source the DES runner keys components
      // by (`desAddresses ?? registry`), so a script's desId and the snapshot's
      // component ids come from one registration.
      getAddressForNode: (node) => desAddressSource(viewer)?.getAddressForNode(node) ?? null,
      host,
      buildEnv: this.makeEnvFactory(result, viewer),
      callDeadlineMs: this.callDeadlineMs,
      emit: (event, data) => viewer.emit(event, data),
      onInstanceDisabled: (nodePath, reason) => {
        console.warn(`[web-component:${nodePath}] disabled: ${reason}`);
        this.updateUntrustedRunning();
      },
    });
    this.registry = registry;
    if (this.desBinding) registry.bindDes(this.desBinding);
    return registry;
  }

  /** 'Edit Script' action on WebComponent sections (Property Inspector) —
   *  non-invasive inspector entry via the componentActionRegistry. */
  private registerEditScriptAction(): void {
    if (actionRegistered) return;
    actionRegistered = true;
    componentActionRegistry.register(WEB_COMPONENT_TYPE, [
      {
        id: 'edit-script',
        label: 'Edit Script',
        icon: Code,
        tooltip: 'Open this component script in the editor',
        // The Script Editor's toggle for this node (plan-2578 P4, W3): `ui.panel.toggle`.
        onClick: (ctx) => {
          const address = (ctx.node && ctx.viewer.registry?.getAddressForNode(ctx.node)) || undefined;
          // No direct path (commands-mcp 2); without an address the opener opens the editor untargeted.
          void toggleWindow(SCRIPT_EDITOR_WINDOW, address, ctx.viewer);
        },
      },
    ]);
  }

  private ensureHost(): Promise<RVScriptHost> {
    if (this.host) return Promise.resolve(this.host);
    this.hostPromise ??= this.createHost().then((host) => {
      this.host = host;
      return host;
    }, (err: unknown) => {
      this.hostPromise = null;   // a later wiring may retry
      throw err;
    });
    return this.hostPromise;
  }

  /** Live-viewer environment: NodeRegistry lookups + SignalStore + events. */
  private makeEnvFactory(result: LoadResult, viewer: RVViewer): WebComponentEnvFactory {
    const registry = result.registry;
    const signals = result.signalStore;

    /** Sensor edges arrive on the `component-event` bus (SensorMonitorPlugin
     *  emits `{componentType:'sensor', kind:'changed', path}` with the path
     *  expression below) — subscribing there avoids onChanged chaining. */
    const sensorEventPath = (s: RVSensor): string =>
      ((s.node.userData?.rv as Record<string, unknown> | undefined)?.['path'] as string)
        ?? s.node.name;

    const makeSensorTarget = (s: RVSensor): SdkSensorTarget => {
      const eventPath = sensorEventPath(s);
      return {
        get occupied() { return s.occupied; },
        subscribe: (cb) => viewer.on('component-event', (e) => {
          if (e.componentType === 'sensor' && e.kind === 'changed' && e.path === eventPath) {
            // Second arg: the occupying MU value-ref (plan-259 sensor→MU
            // bridge) — additive, callbacks ignoring it are unaffected.
            const payload = e.payload as { occupied: boolean; mu?: { id: number; generation?: number; type?: string } | null };
            cb(payload.occupied, payload.mu ?? null);
          }
        }),
        node: s.node,
      };
    };

    /** Belt = the Drive on a transport node (attachBelt convention) plus the
     *  shared surface-occupancy read. */
    const makeBeltTarget = (p: string): SdkBeltTarget | null => {
      const drive = registry.getByPath<RVDrive>('Drive', p);
      if (!drive) return null;
      const beltNode = registry.getNode(p) ?? drive.node;
      return {
        run(forward: boolean) {
          drive.jogForward = forward;
          drive.jogBackward = false;
        },
        get occupied() { return beltNode ? isSurfaceOccupied(viewer, beltNode) : false; },
        get speed() { return drive.currentSpeed; },
        node: beltNode,
      };
    };

    const makeTransportTarget = (p: string): SdkTransportTarget | null => {
      const surface = registry.getByPath<RVTransportSurface>('TransportSurface', p);
      if (!surface) return null;
      return {
        get direction() {
          const d = surface.getWorldDirection();
          return { x: d.x, y: d.y, z: d.z };
        },
        get speed() { return surface.speed; },
        node: surface.node,
      };
    };

    return ({ nodePath, nodeName, node, props, scheduler, addTeardown, des, phase }) => {
      const sourceTarget = (p: string) => {
        const s = registry.getByPath<RVSource>('Source', p);
        return s ? {
          node: s.node,
          spawn: () => {
            // DES: the call is one generation request of the DES source (the same a SourceGenerate edge makes).
            if (des?.sources) return des.sources.find(p, s.node)?.request() ?? null;
            const mu = viewer.transportManager?.spawnFromSource(s);
            return mu ? { id: mu.id, generation: 0 } : null;
          },
          get automatic() { return s.AutomaticGeneration; },
          set automatic(v: boolean) { s.AutomaticGeneration = v; s.reapplyConfig(); },
          get interval() { return s.Interval; },
          set interval(v: number) {
            if (!Number.isFinite(v) || v < 0) throw new Error('Source interval must be nonnegative seconds');
            s.Interval = v;
            s.reapplyConfig();
          },
        } : null;
      };
      type SinkCb = Parameters<WebComponentDesSinkRef['subscribe']>[0];
      // plan-2212 Phase 2: in DES the arrivals happen at the DES sink (material-flow
      // adapter), not at the frame-clock RVSink. The listener is ordered by THIS
      // script's node path among all scripts on that sink.
      //  - Subscriptions are DECLARED in setup(): a DES snapshot does not carry
      //    them (the VM's setup() re-creates them), so `.on()` or an unsubscribe
      //    while the run is going is refused visibly (problem + error).
      //  - Every subscription is also released by the instance teardown (unbindDes,
      //    each replication rebuild, rebindScene, a single reload) - no leak, even
      //    when the guest dropped its token.
      //  - A sink the run does not have is a visible problem, never a silent
      //    fall-back to the frame-clock sink (whose KPIs would stay at zero).
      const desSinks = des?.sinks ?? null;
      const sinkProblemId = (kind: 'unresolved' | 'runtime') => `${kind === 'unresolved'
        ? DES_SCRIPT_SINK_UNRESOLVED_CODE : DES_SCRIPT_SINK_RUNTIME_CODE}:${nodePath}`;
      if (desSinks) {
        addTeardown(() => {
          clearProblem(sinkProblemId('unresolved'));
          clearProblem(sinkProblemId('runtime'));
        });
      }
      const refuseRuntime = (what: string, sinkPath: string): void => {
        reportProblem({
          id: sinkProblemId('runtime'), code: DES_SCRIPT_SINK_RUNTIME_CODE, severity: 'warning',
          title: 'Script changes a sink subscription during a DES run',
          detail: `Script ${nodePath}: ${what} on sink '${sinkPath}' while the DES run is going. In DES, `
            + 'self.sink(...).on() and its unsubscribe belong in setup() - a snapshot restores them from there. '
            + 'Subscribe in setup() and filter inside the callback instead.',
          nodePath,
        });
      };
      const desSinkTarget = (ref: WebComponentDesSinkRef, sinkPath: string) => ({
        node: ref.node,
        subscribe: (cb: SinkCb) => {
          if (phase && phase() !== 'setup') {
            refuseRuntime('subscribe (.on)', sinkPath);
            throw new Error(`des-sink-subscribe-outside-setup: ${nodePath} -> ${sinkPath}`);
          }
          const release = ref.subscribe(cb, nodePath);
          addTeardown(release);
          return () => {
            if (phase && phase() === 'running') {
              refuseRuntime('unsubscribe', sinkPath);
              throw Object.assign(new Error(`des-sink-unsubscribe-outside-setup: ${nodePath} -> ${sinkPath}`), { refused: true });
            }
            release();
          };
        },
      });
      const sinkTarget = (p: string) => {
        const s = registry.getByPath<RVSink>('Sink', p);
        if (desSinks) {
          let at: Object3D | null = s?.node ?? null;
          if (!at) { try { at = registry.getNode(p); } catch { at = null; } }
          const ref = desSinks.find(p, at);
          if (ref) return desSinkTarget(ref, p);
          reportProblem({
            id: sinkProblemId('unresolved'), code: DES_SCRIPT_SINK_UNRESOLVED_CODE, severity: 'warning',
            title: 'Script sink not found in the DES run',
            detail: `Script ${nodePath} listens to sink '${p}', but the DES run has no sink there - `
              + 'its sink callbacks never fire and KPIs built on them stay at zero. Check the path.',
            nodePath,
          });
          return null;
        }
        return s ? { node: s.node, subscribe: (cb: SinkCb) =>
          s.subscribeConsumed(mu => cb({ id: mu.id, generation: 0 })) } : null;
      };
      const gripTarget = (p: string) => {
        const g = registry.getByPath<RVGrip>('Grip', p);
        return g ? {
          node: g.node, pick: () => g.pick(), place: () => g.place(),
          get gripped() { return g.grippedMUs.map(mu => ({ id: mu.id, generation: 0 })); },
          get range() { return g.GripRange; },
        } : null;
      };
      const logicTarget = (p: string) => {
        const step = viewer.logicEngine?.stepByPath.get(p);
        return step ? {
          node: registry.getNode(p) ?? undefined,
          get state() { return step.state; }, get progress() { return step.progress; },
          get runId() { return step instanceof RVJavaScriptStep ? step.runId : 0; },
          start: () => step.start(), reset: () => step.reset(),
          complete: step instanceof RVJavaScriptStep ? () => step.complete() : undefined,
        } : null;
      };
      const errorSignal = ensureWebComponentErrorSignal(signals, nodeName, nodePath);
      const signalWriter = createSignalWriter(
        signals,
        `sdk:web-component:${nodePath}`,
        'sdk',
        { slotContext: nodePath },
      );
      // Bind each script-supplied name once; self.signal uses this same backend.
      const signalNames = new Map<string, string>();
      const signalName = (name: string): string => {
        let runtime = signalNames.get(name);
        if (runtime === undefined) {
          runtime = resolveSignalAccessName(node, name);
          signalNames.set(name, runtime);
        }
        return runtime;
      };

      // ── Flow backend (plan-259 / plan-210 gap 1): a per-instance MU ledger
      // whose park/release seams drive the REAL transport hold — the same
      // owner-tagged mechanism StopOnExit uses (single-MU hold on
      // accumulating surfaces, belt stop otherwise).
      const holds = getConnectionHolds();
      const tmLookup = { muById: (id: number) => viewer.transportManager?.muById(id) ?? null };
      const flow = createLocalFlowBackend({
        onPark: (mu) => { holds.hold(mu.id, tmLookup); },
        onRelease: (mu) => { holds.release(mu.id); },
        nodeOf: (mu) => {
          const m = viewer.transportManager?.muById(mu.id);
          return m && !m.isInstanced ? (m as RVMovingUnit).node : null;
        },
      });

      // ── Connection endpoint (plan-259): this component is a TARGET.
      // Deliveries are scheduled on the instance's OWN event list (time = now,
      // FIFO) — deterministic, never re-entrant into the caller's tick.
      const connSystem = getConnectionSystem();
      const replyFns = new Map<number, ConnectionReplyFn>();
      let nextReplyId = 1;
      addTeardown(connSystem.registerEndpoint(nodePath, {
        onArrival: (mu) => {
          const ledger = flow.accept(mu);
          flow.park(ledger.id);   // idempotent — the engine hold is already in place
          scheduler.in(0, RV_ARRIVAL_HOOK, ledger, null);
        },
        onRequest: (topic, params, reply) => {
          const replyId = nextReplyId++;
          replyFns.set(replyId, reply);
          scheduler.in(0, RV_CONN_REQ_HOOK, null, { topic, params, replyId });
        },
      }));
      addTeardown(() => replyFns.clear());
      this.liveFlows.add(flow);
      addTeardown(() => this.liveFlows.delete(flow));
      // plan-567: a carrier deleted or moved by hand in Commissioning is struck
      // from this ledger (forgetMuInFlowLedgers) — no ghost MU stays parked.
      addTeardown(trackFlowLedger(flow));

      // Per-instance statistics sink (plan-201 pattern of the library factory):
      // registered under the node path, unregistered on dispose.
      const mgr = viewer.statisticsManager;
      let stats: { output(n: number): void; cycleStart(): void; cycleEnd(): void; state(name: string): void } | undefined;
      if (mgr) {
        // plan-2212 review #4: the instance's OWN clock (frame clock continuous,
        // DES event clock when DES-bound). `viewer.simTime` still belongs to the
        // outgoing mode while a mode switch rebuilds the scripts (negative durations).
        const s = new StateStatistics(() => scheduler.now);
        mgr.register(nodePath, s);
        addTeardown(() => mgr.unregister(nodePath));
        stats = {
          output: (n) => s.output(n),
          cycleStart: () => s.cycleStart(),
          cycleEnd: () => s.cycleEnd(),
          state: (name) => s.setState(name),
        };
      }

      return {
        name: nodeName,
        path: nodePath,
        node,
        props,
        resolveNode: (p) => registry.getNode(p),
        scene: createSceneScriptAccess(registry, result.root),
        components: {
          source: sourceTarget,
          sink: sinkTarget,
          grip: gripTarget,
          logicStep: logicTarget,
          drive: (p) => registry.getByPath<RVDrive>('Drive', p),
          sensor: (p) => {
            const s = registry.getByPath<RVSensor>('Sensor', p);
            return s ? makeSensorTarget(s) : null;
          },
          belt: makeBeltTarget,
          transport: makeTransportTarget,
        },
        componentsAll: {
          source: () => registry.getAll('Source').map(e => sourceTarget(e.path)!),
          sink: () => desSinks
            ? desSinks.all().map(ref => desSinkTarget(ref, ref.node.name))
            : registry.getAll('Sink').map(e => sinkTarget(e.path)!),
          grip: () => registry.getAll('Grip').map(e => gripTarget(e.path)!),
          logicStep: () => [...(viewer.logicEngine?.stepByPath.keys() ?? [])].map(p => logicTarget(p)!),
          drive: () => registry.getAll<RVDrive>('Drive').map((e) => e.instance),
          sensor: () => registry.getAll<RVSensor>('Sensor').map((e) => makeSensorTarget(e.instance)),
        },
        // Topology ports (phase 1b): same snap-graph source the TS behaviors
        // use; interlock reads/writes via the global signal store.
        ports: createSnapGraphPortsBackend({
          viewer,
          root: node,
          signals: {
            get: (n) => signals.get(n),
            set: (n, v) => signalWriter.set(n, v),
          },
        }),
        // Path graph by id + routing hooks (plan-268 Phase 6): same shared
        // network/zone registry the Agv traffic control rides.
        paths: createPathNetworkPathsBackend(),
        routing: createPathNetworkRoutingBackend(nodePath),
        flow,
        muData: () => getMUDataAccess(viewer),
        connections: {
          call: (type, params, onReply) => connSystem.call(nodePath, type, params, onReply),
          reply: (replyId, response) => {
            const fn = replyFns.get(replyId);
            if (!fn) {
              console.warn(`[web-component:${nodePath}] reply(${replyId}) ignored — unknown or already-answered handle`);
              return;
            }
            replyFns.delete(replyId);
            fn(response);
          },
        },
        stats,
        statRows: getScriptStatsCollector(viewer.stats).forOwner(nodePath),
        occupied: (n) => isSurfaceOccupied(viewer, n),
        signals: {
          get: (n) => signals.get(signalName(n)),
          set: (n, v) => signalWriter.set(signalName(n), v),
          subscribe: (n, cb) => signals.subscribe(signalName(n), cb),
        },
        scheduler,
        log: (...args: unknown[]) => console.log(`[WebComponent:${nodePath}]`, ...args),
        warn: (...args: unknown[]) => console.warn(`[WebComponent:${nodePath}]`, ...args),
        error: (...args: unknown[]) => console.error(`[WebComponent:${nodePath}]`, ...args),
      };
    };
  }
}
