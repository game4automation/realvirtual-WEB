// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import type { RunPreparation } from './sim-run-preparation';
import type { DocumentExportProvider } from './export/rv-export-provider';
import type { Behavior } from './behaviors';
import { handMoveFacade } from './facades/hand-move-facade';
import type { HandMoveHost } from './engine/rv-hand-move-gesture';
import type { GeneratedSignalRemoval, GeneratedSignalRemover } from './behavior-signal-lifecycle';
import { commandRegistry } from './hmi/rv-command-registry';
import { capabilitiesFor } from './rv-capability-registry';
import type { PluginCapabilitiesFacade } from './rv-capabilities';
import { installFollowerMode } from './engine/rv-follower-flag';
import type { SignalBindingReader } from './engine/rv-signal-binding-reader';

/**
 * PluginContext — Schmaler Capability-Cluster den Plugins über `BaseViewerPlugin.context`
 * statt vollem `RVViewer`-Pointer erhalten.
 *
 * Plan-182 Phase 3: nur die Type-Definitionen. Die `PluginContextImpl`-Klasse
 * und alle Sub-Facade-`Impl`-Klassen entstehen erst in Phase 4 — bis dahin
 * bleibt `BaseViewerPlugin.context` ungefüllt (Phase 4 fühlt es via `init()`).
 *
 * Open-Core-Grenze: Plugins greifen nur über dieses Capability-Bundle zu, nicht
 * mehr auf die volle `RVViewer`-Klasse.
 */

import { Group } from 'three';
import type { GizmoHandle } from './engine/rv-gizmo-manager';
import { isOverlayVisible, subscribeOverlayVisibility, registerOverlayProducer, unregisterOverlayProducer, type OverlayCategory } from './overlay-visibility-store';
import type { ModelProvenance } from './rv-model-provenance';
import type { LoadResult } from './engine/rv-scene-loader';
import type { LiveAttachState, ScriptLiveController } from './project/rv-code-consent';
import { byteOriginOf, type ByteOrigin } from './engine/rv-script-trust';
import type { Camera, Object3D } from 'three';
import type { EventEmitter } from './rv-events';
import type { ViewerEvents } from './rv-viewer-events';
import type { QualityCall } from './viewer/rv-render-quality-overrides';
import type {
  SignalStore,
  SignalWriterKind,
} from './engine/rv-signal-store';
import { createSignalWriter } from './engine/rv-signal-store';
import type { SignalOverlay } from './engine/rv-signal-overlay';
import type { NodeRegistry } from './engine/rv-node-registry';
import type { RVIKPath } from './engine/rv-ik-path';
import type { CollisionCandidateProvider, DerivedPair } from './engine/rv-collision-candidate-port';
import type { ModeId } from './rv-mode-manager';
import type { UISlotEntry } from './rv-ui-plugin';
import type { SimEventFacade } from './sim-event-facade';
import type { MUDataCapabilities } from './facades/mu-data-facade';
import type { ErrorSeverity } from './engine/rv-error-store';
import { ERROR_COLOR, WARNING_COLOR } from './engine/rv-error-visual';
import { showStatusOutline, hideStatusOutline } from './engine/rv-status-outline';
import { createBehaviorModifierCapability, type BehaviorModifierCapability } from './engine/rv-behavior-modifier-facade';

// TickStage wird in Phase 0 bereits in rv-tick-stages.ts definiert — Re-Export hier
// damit Plugin-Autoren `import { TickStage } from '@rv/core/rv-plugin-context'` nutzen können.
export { TickStage } from './rv-tick-stages';
import type {
  SceneFacade, CameraFacade, ControlsFacade, TransportFacade, ModeFacade, OverlayFacade,
  OverlayEmphasisOptions, SimLoopFacade, PluginSignalFacade, ApiBridgeFacade,
  NodeStatusFacade, PluginCommandsFacade, PluginRenderQualityFacade,
} from './rv-plugin-facades';
export type * from './rv-plugin-facades';

import type { StageRecordCapabilities } from './usd/stage-record-types';
import { getViewBootRequest, setDocumentViewRequest, type ViewBootRequest } from './rv-view-boot';
import { getViewLockPolicy, setViewLockPolicy, type ViewLockPolicy } from './rv-view-lock-policy';
// ─── Hauptinterface: PluginContext ────────────────────────────────────────

const NO_DERIVED_COLLISION_PAIRS: readonly DerivedPair[] = Object.freeze([]);

export interface CollisionCandidatesCapability {
  /** False when collision is inactive; this capability never eagerly loads its body. */
  setProvider(provider: CollisionCandidateProvider | null): boolean;
  getDerivedPairs(): readonly DerivedPair[];
  /** Queue a rebuild without recapturing start contacts or clearing latches. */
  invalidate(): void;
  /** After installing reset policy, drop run state; derive after home poses are restored. */
  resetForSimulation(): void;
}

/**
 * PluginContext — Capability-Bundle den Plugins via `BaseViewerPlugin.context`
 * erhalten. Schmaler als der volle `RVViewer`-Pointer; technisch durchsetzbar
 * via ESLint-Boundaries (Phase 6).
 *
 * WICHTIG für Plugin-Autoren:
 * - `signals` und `nodes` sind LIVE-Getter — Wert kann `null` sein vor `loadModel()`
 *   und ändert sich bei `clearModel()`/`loadModel()`. NIE in `init()` cachen.
 * - Subscriptions immer via `BaseViewerPlugin.sub(off)` registrieren, damit
 *   `flushSubs()` bei `onModelCleared` automatisch aufräumt.
 *
 * plan-2229: the optional `StageRecordCapabilities` (`stage`, `simTime`,
 * `simCapture`, `loadGeneration`) are installed by the USD
 * feature (`installStageRecordCapabilities`); undefined until it loaded.
 */
export interface PluginContext extends StageRecordCapabilities, MUDataCapabilities {
  readonly followerMode: import('./engine/rv-follower-flag').FollowerMode;
  /** Install the on-demand restoration service without exposing the viewer to the plugin. */
  installFollowerMode(create: (host: import('./engine/rv-follower-mode').FollowerModeHost) => import('./engine/rv-follower-flag').FollowerMode): void;
  /** Live model services for the replication applier; no transport or session ownership. */
  readonly multiuserFollowerHost: import('./multiuser/rv-mu-follower-applier').FollowerApplierHost;
  /** Lazy anchored command surface; the feature releases its registration. */
  registerHoverMenu(id: string, entries: readonly import('./hmi/hover-menu-registry').HoverMenuEntry[]): Promise<{ dispose(): void; changed(): void }>;
  readonly handMove: HandMoveHost;
  readonly collisionCandidates: CollisionCandidatesCapability;
  /** Existing operator force path, including confirmation and restricted-view gates. */
  operatorForce(name: string, value: boolean | number): Promise<void>;
  /** Register this plugin's model-scoped UI; release it on clear/deactivation. */
  registerUISlots(slots: UISlotEntry[]): () => void;
  readonly viewBoot: import('./rv-view-boot').ViewBootRequest;
  /** Document-scoped view override, including the workspace mode lock. */
  setDocumentView(request: ViewBootRequest): () => void;
  /** Stable identity for document-scoped session capabilities; null for unsaved bytes. */
  documentIdentity(): { projectId: string; documentId: string } | null;
  setViewLockPolicy(policy: ViewLockPolicy): () => void;
  readonly modelProvenance: Readonly<ModelProvenance>;
  isModelLoadInProgress(result: LoadResult): boolean;
  readonly liveAttachState: Readonly<LiveAttachState>;
  readonly untrustedScriptsRunning: boolean;
  setLiveAttachState(kind: keyof LiveAttachState, active: boolean): void;
  requestLiveAttach(kind: keyof LiveAttachState): Promise<boolean>;
  setUntrustedScriptsRunning(running: boolean): void;
  registerScriptLiveController(controller: ScriptLiveController): () => void;
  /** The placement's own byte verdict, independent of the main document. */
  documentByteOrigin(root: Object3D): ByteOrigin;
  readonly startLayoutEditorExplicit: boolean;
  executeLayoutCommand(id: string, args: unknown, signal?: AbortSignal): Promise<import('./hmi/rv-command-registry').ExecuteResult>;
  hasCommand(id: string): boolean;
  whenSceneReady(): Promise<void>;
  panelOpenerFeatures(): string[];
  whenDocumentOpened(): Promise<{ openId: number }>;
  readonly documentOpenId: number;
  documentRoot(): Object3D | null;
  /** Source URL for read-only document diagnostics; never used as node identity. */
  readonly documentUrl?: string | null;
  /** Current load identity for reactivation; inspect content only after whenSceneReady(). */
  readonly lastLoadResult: LoadResult | null;
  ensureFeature(id: string): Promise<void>;
  resolveReference(ref: string | { address?: string }, referrer?: Object3D): Object3D | undefined;
  /** Register with automatic teardown; see RegisterRunPreparation. */
  registerRunPreparation(id: string, hook: RunPreparation): () => void;
  /** Feature-owned export provider; stale activations cannot register. Returns unregister. */
  registerExportProvider(provider: DocumentExportProvider): () => void;
  /** Commands owned by this plugin (plan-2706); see {@link PluginCommandsFacade}. */
  readonly commands: PluginCommandsFacade;
  /** Services shared by plugins in this viewer (plan-2708). */
  readonly capabilities: PluginCapabilitiesFacade;
  readonly renderQuality: PluginRenderQualityFacade;
  /**
   * Register an adapter until released or this plugin is deactivated/disposed. A workspace mode
   * switch (onModeDeactivate) keeps it only while the plugin stays enabled. A mode that disables
   * the plugin releases it through plugins-changed 'disabled'. Registrations made in
   * onModeActivate are released through the returned disposer. The optional core token
   * removes this registration's generated signals on feature release and reconciles its
   * preserved records after a successful rebind. The token is a type-level capability,
   * not a security boundary (plugins are trusted in-process code). Omitting it preserves scene/store/
   * extras on release and keeps the ordinary append behavior on rebind.
   */
  registerBehavior?(id: string, behavior: Behavior, removal?: GeneratedSignalRemoval): () => void;
  /** Reconcile one feature-owned payload through the normal behavior lifecycle. */
  bindPayloadType?(node: Object3D, type: string): boolean;
  releasePayloadType?(node: Object3D, type: string): boolean;
  readonly simEvents: SimEventFacade | null;
  /** Simulation engine mode, independent of the active workspace mode. */
  readonly simulationMode: 'continuous' | 'des';
  /** Live simulation time in seconds, from the viewer's simulation clock. */
  readonly simulationTime: number;
  /** Current DES run, or null outside a running DES simulation. */
  readonly activeSimulationRunId: string | null;
  /** Live-Getter: Subset von SignalStore. Null vor loadModel(). */
  readonly signals: PluginSignalFacade | null;
  /** Live, read-only relay topology; null without a binding manager. */
  readonly signalBindings: SignalBindingReader | null;

  /** Live, read-only view of the viewer's IK paths (plan-2404 Phase 2c: the robot-motion runtime visits the active runs once per PRE pass). Never mutated through the context. */
  readonly ikPaths: ReadonlyArray<RVIKPath>;

  /** Live-Getter: Subset von NodeRegistry. Null vor loadModel(). */
  readonly nodes: Pick<NodeRegistry, 'getNode' | 'getPathForNode' | 'forEachNode' | 'getAddressForNode' | 'resolveRef'> | null;

  /** Typisierter Event-Emitter. RVViewer extends EventEmitter<ViewerEvents>, also kein Cast nötig. */
  readonly events: EventEmitter<ViewerEvents>;

  /** Viewer keyboard ownership for input features, including embedded scopes. */
  readonly keyboardScope: HTMLElement | null;
  readonly keyboardScopeIsPrimary: boolean;

  /** Aktueller Connection-State (Live oder Standalone). */
  readonly connectionState: 'Connected' | 'Disconnected';

  loadModel(url: string, opts?: { signalMap?: string }): Promise<void>;
  clearModel(): void;
  /** Authenticated requests through a configured CONNECT RESTAPI interface. */
  apiBridge(interfaceId: string): ApiBridgeFacade;
  readonly status: NodeStatusFacade;
  /**
   * Neutral behaviour modifiers on component instances (plan-2590 §2.4):
   * `apply(component, effective | null)` hands a component its combined modifier,
   * `prepare`/`release` reserve and finally drop a component's entry, `clearAll()`
   * removes every modifier this plugin applied. Owners and their
   * combination stay with the plugin. It releases what it applied on deactivation
   * and model clear (plugins 4).
   */
  readonly behaviorModifiers: BehaviorModifierCapability;
  /** @deprecated Use `capabilities.require('scenario.active')` or `capabilities.get('scenario.active')`. */
  readonly activeScenario: Object3D | null;

  /**
   * Emit a typed viewer event. Mirrors `EventEmitter<ViewerEvents>.emit` exactly —
   * no `any` cast required because RVViewer extends EventEmitter<ViewerEvents>.
   */
  emit: EventEmitter<ViewerEvents>['emit'];

  /** Sub-Facaden. Lazy-instantiated in Phase 4. */
  readonly scene: SceneFacade;
  readonly camera: CameraFacade;
  readonly controls: ControlsFacade;
  readonly simLoop: SimLoopFacade;
  /** Null wenn kein Model geladen ODER kein TransportManager initialisiert. */
  readonly transport: TransportFacade | null;
  /** Workspace mode (plan-198) — read active mode + request a switch. */
  readonly modes: ModeFacade;
  /** Overlay-layer 3D UI of this plugin (plan-2282). */
  readonly overlay: OverlayFacade;
}

// ─── PluginContextImpl (Phase 4a of plan-182) ────────────────────────────

import { SceneFacadeImpl } from './facades/scene-facade';
import { CameraFacadeImpl } from './facades/camera-facade';
import { ControlsFacadeImpl } from './facades/controls-facade';
import { SimLoopFacadeImpl } from './facades/sim-loop-facade';
import { TransportFacadeImpl } from './facades/transport-facade';
import type { RVViewer } from './rv-viewer';

// A document view has one owner across all per-plugin contexts of a viewer.
const documentViewLeases = new WeakMap<RVViewer, () => void>();

/**
 * Concrete PluginContext implementation. Holds eager-instantiated sub-facades
 * for scene/camera/controls/simLoop, and lazy-cached TransportFacade
 * (invalidated when the underlying TransportManager pointer changes).
 *
 * The viewer owns a root context and creates an identified context per plugin.
 *
 * Cast-free design: RVViewer extends EventEmitter<ViewerEvents>, so the
 * `events` getter returns the viewer directly with the correct type.
 */
export class PluginContextImpl implements PluginContext {
  get followerMode() { return this._viewer.followerMode; }
  installFollowerMode(create: (host: import('./engine/rv-follower-mode').FollowerModeHost) => import('./engine/rv-follower-flag').FollowerMode): void {
    installFollowerMode(this.followerMode, () => create(this._viewer));
  }
  get multiuserFollowerHost(): import('./multiuser/rv-mu-follower-applier').FollowerApplierHost { return this._viewer; }
  get muData(): PluginContext['muData'] { return null; }
  get viewBoot() { return getViewBootRequest(this._viewer); }
  setDocumentView(request: ViewBootRequest): () => void {
    documentViewLeases.get(this._viewer)?.();
    const release = setDocumentViewRequest(this._viewer, request);
    const modes = this._viewer.modes;
    const previousMode = modes?.activeMode;
    const previousLock = modes?.lockedMode;
    const previousSource = modes?.lockSource;
    const previousDocGen = modes?.lockDocGen;
    const ownsLock = request.restricted && !!modes?.has('viewer') && previousLock !== 'viewer';
    if (ownsLock) modes.lock('viewer', { source: 'restricted', documentView: 'restrict' });
    const lockRevision = modes?.lockRevision;
    if (!request.restricted && modes && !modes.lockedMode && modes.activeMode === 'viewer') {
      if (modes.has('hmi')) modes.setMode('hmi');
    }
    const dispose = () => {
      if (documentViewLeases.get(this._viewer) !== dispose) return;
      documentViewLeases.delete(this._viewer);
      release();
      if (ownsLock && modes?.lockedMode === 'viewer' && modes.lockRevision === lockRevision) {
        if (previousLock && previousSource) modes.lock(previousLock, {
          source: previousSource, ...(previousDocGen !== null ? { docGen: previousDocGen } : {}),
          documentView: 'restore',
        });
        else {
          modes.unlock();
          if (previousMode && previousMode !== 'viewer') modes.setMode(previousMode);
        }
      }
    };
    documentViewLeases.set(this._viewer, dispose);
    return dispose;
  }
  documentIdentity(): { projectId: string; documentId: string } | null {
    return this._viewer.currentDocumentIdentity ?? null;
  }
  setViewLockPolicy(policy: ViewLockPolicy): () => void { return setViewLockPolicy(policy); }
  get modelProvenance(): Readonly<ModelProvenance> { return this._viewer.modelProvenance; }
  isModelLoadInProgress(result: LoadResult): boolean { return this._viewer.isModelLoadInProgress(result); }
  get liveAttachState(): Readonly<LiveAttachState> { return this._viewer.liveAttachState; }
  get untrustedScriptsRunning(): boolean { return this._viewer.untrustedScriptsRunning; }
  setLiveAttachState(kind: keyof LiveAttachState, active: boolean): void { this._viewer.setLiveAttachState(kind, active); }
  requestLiveAttach(kind: keyof LiveAttachState): Promise<boolean> { return this._viewer.requestLiveAttach(kind); }
  setUntrustedScriptsRunning(running: boolean): void { this._viewer.untrustedScriptsRunning = running; }
  registerScriptLiveController(controller: ScriptLiveController): () => void { return this._viewer.registerScriptLiveController(controller); }
  documentByteOrigin(root: Object3D): ByteOrigin { return byteOriginOf(root); }
  get startLayoutEditorExplicit(): boolean { return this._viewer.startLayoutEditorExplicit; }
  executeLayoutCommand(id: string, args: unknown, signal?: AbortSignal) {
    const openId = this.documentOpenId;
    const root = this.documentRoot();
    return commandRegistry.execute(id, args, { viewer: this._viewer, origin: 'ui', signal,
      isCurrent: () => this.documentOpenId === openId && this.documentRoot() === root,
    });
  }
  hasCommand(id: string): boolean { return !!commandRegistry.get(id); }
  whenSceneReady(): Promise<void> { return this._viewer.whenSceneReady(); }
  get handMove(): HandMoveHost { return handMoveFacade(this._viewer); }
  panelOpenerFeatures(): string[] {
    return this._viewer.features.statuses().filter(row => row.activation.includes('command:ui.panel.open')).map(row => row.id);
  }
  whenDocumentOpened(): Promise<{ openId: number }> { return this._viewer.whenDocumentOpened(); }
  get documentOpenId(): number { return this._viewer.documentOpenId; }
  documentRoot(): Object3D | null { return this._viewer.currentModelRoot; }
  get documentUrl(): string | null { return this._viewer.currentModelUrl; }
  get lastLoadResult(): LoadResult | null { return this._viewer.lastLoadResult; }
  ensureFeature(id: string): Promise<void> { return this._viewer.features.ensure(id, `command:${this._writerId}`); }
  resolveReference(ref: string | { address?: string }, referrer?: Object3D): Object3D | undefined {
    const address = typeof ref === 'string' ? ref : ref?.address;
    if (!address?.includes('#')) return undefined;
    const result = referrer ? this._viewer.registry?.resolveRef(referrer, { address })
      : this._viewer.registry?.resolveRefInOccurrence('', { address });
    return result?.status === 'resolved' ? result.node : undefined;
  }

  /** See RegisterRunPreparation. */
  registerRunPreparation(id: string, hook: RunPreparation): () => void {
    return this._viewer.features.addRunHook(id, hook, this._writerId);
  }
  readonly registerExportProvider: PluginContext['registerExportProvider'];
  private readonly _behaviorReleases = new Set<() => void>();

  bindPayloadType(node: Object3D, type: string): boolean {
    return this._viewer.behaviors.bindPayloadType(node, type);
  }
  releasePayloadType(node: Object3D, type: string): boolean {
    return this._viewer.behaviors.releasePayloadType(node, type);
  }

  registerBehavior(id: string, behavior: Behavior, removal?: GeneratedSignalRemoval): () => void {
    const unregister = this._viewer.behaviors.register(id, behavior, { remover: removal as unknown as GeneratedSignalRemover | undefined });
    // Release owned registrations on disable/removal.
    const off = this._viewer.on('plugins-changed', event => {
      if (event.id === this._writerId && /disabled|removed/.test(event.kind)) release();
    });
    const release = (): void => {
      if (!this._behaviorReleases.delete(release)) return;
      off();
      unregister();
    };
    this._behaviorReleases.add(release);
    return release;
  }

  /**
   * Host lifecycle cleanup; this context can register again on reactivation. `final` (the
   * plugin's dispose: removePlugin, viewer end) closes all installation-wide facades.
   */
  releaseBehaviors(final = false): void {
    for (const release of [...this._behaviorReleases]) {
      try { release(); } catch (e) {
        console.error(`[RVViewer] Plugin '${this._writerId}' behavior cleanup error:`, e);
      }
    }
    // Runs on onDeactivate (user deactivation: park) and on dispose (removePlugin, viewer end: final).
    if (final) this._closed = true;
    if (this._ownerWatch) this._releaseOwned(!final && !this._viewer.isDisposed && this._viewer.isPluginUserDisabled?.(this._writerId));
  }

  private _services?: ReturnType<typeof capabilitiesFor>;
  get capabilities(): PluginCapabilitiesFacade {
    return (this._services ??= capabilitiesFor(this._viewer, this._writerId, () => this._refusal())).facade;
  }

  private _quality?: PluginRenderQualityFacade;
  private detachQuality?: () => void;

  get renderQuality(): PluginRenderQualityFacade {
    if (this._quality) return this._quality;
    const v = this._viewer, core = v['_visualSettingsController'];
    const check = () => {
      const reason = this._refusal();
      if (reason) throw new Error('Render quality owner is ' + reason);
    };
    const owner = Symbol();
    // Keep calls independent of any one fetch attempt. A Set preserves insertion
    // order and lets a cancellation remove just its own registration.
    const submit = (call: QualityCall) => {
      if (core.quality) return core.quality.accept(call);
      core.pendingQuality.add(call);
      core.loading ??= import('./viewer/rv-render-quality-overrides')
        .then(m => m.install(v), error => {
          core.loading = undefined;
          if (!v.isDisposed && !core.loadFailed) console.error('[render-quality] load failed', error);
          core.loadFailed = true;
        });
    };
    this.detachQuality = () => {
      if (core.quality) return core.quality.detach(owner);
      for (const call of core.pendingQuality) if (call.owner === owner) core.pendingQuality.delete(call);
    };
    const subscribe = (fn: () => void, state = false) => {
      check();
      const listener = { owner, fn, state };
      submit(listener);
      return () => {
        core.pendingQuality.delete(listener);
        core.quality?.listeners.delete(listener);
      };
    };
    return this._quality = {
      set: (value, options) => {
        check();
        const { ao, reflection, frameIntervalS: t } = value;
        if (t !== undefined && (!Number.isFinite(t) || t < 0)) throw new RangeError('frameIntervalS');
        // Copy caller-owned arguments now so a later mutation cannot change replay.
        submit({ owner, value: { ao, reflection, frameIntervalS: t }, flags: options?.suspendDuring?.slice() });
      },
      release: () => { if (!this._refusal()) submit({ owner, value: {} }); },
      supports: () => true,
      effectiveWithoutMe: () => core.effective(owner),
      onEffectiveChange: fn => subscribe(fn),
      state: {
        current: () => core.quality?.snapshot ?? core.flags(),
        onChange: fn => subscribe(fn, true),
      },
      reportMirror: present => {
        if (present) check();
        else if (this._refusal()) return;
        submit({ owner, present });
      },
      readSamples: seq => core.quality?.samples(v, seq) ?? { available: false },
      renderBound: () => v.loop.clockStatus.renderBound,
    };
  }

  /** Shared plan-2706 gate. A mode switch alone never counts as user deactivation. */
  private _refusal() {
    if (this._closed || this._viewer.isDisposed) return 'released';
    if (this._viewer.isPluginUserDisabled?.(this._writerId) && this._viewer.isPluginDisabled?.(this._writerId)) return 'switched off';
    this._ownerWatch ??= this._viewer.on('plugins-changed', e => {
      if (e.id !== this._writerId || e.pending) return;
      if (e.kind === 'user-disabled') this._releaseOwned(true);
      else if (e.kind === 'removed') { this._closed = true; this._releaseOwned(false); }
    });
    return null;
  }

  readonly commands: PluginCommandsFacade = {
    register: (desc) => {
      // plan-2706 B.1 #1: an async continuation holding this context must not bring a released
      // command back. Closed for good after the final release; refused while switched off until
      // re-enable (the host clears the user-off state before onActivate, so onActivate registers).
      const refused = this._refusal();
      if (refused) {
        if (!this._commandsRefusalWarned) {
          this._commandsRefusalWarned = true;
          console.warn(`[RVViewer] Plugin '${this._writerId}' is ${refused}: commands.register('${desc.id}') ignored (and further ones).`);
        }
        return () => {};
      }
      this._ownsCommands = true;
      return commandRegistry.register(desc, { owner: this._writerId });
    },
  };
  private _ownerWatch?: () => void;
  private _closed = false;
  private _ownsCommands = false;
  private _commandsRefusalWarned = false;

  /** Owner release (plan-2706 D6/D8/D10): park on user deactivation, final on removal and dispose. */
  private _releaseOwned(park: boolean): void {
    if (!park) { this._ownerWatch?.(); this._ownerWatch = undefined; }
    if (this._ownsCommands) commandRegistry.releaseOwner(this._writerId, { park });
    this._services?.release();
    this.detachQuality?.();
  }
  get simEvents(): SimEventFacade | null {
    const kernel = this._viewer.simulationKernel;
    return kernel?.mode === 'des' ? kernel.activeExecutor.simEvents ?? null : null;
  }
  get simulationMode(): 'continuous' | 'des' {
    return this._viewer.simulationKernel?.mode ?? 'continuous';
  }
  get simulationTime(): number { return this._viewer.simTime; }
  get activeSimulationRunId(): string | null {
    const json = this._viewer.simulationKernel?.desControl()?.activeRunInfoJson?.();
    if (!json) return null;
    const run: unknown = JSON.parse(json);
    return run && typeof run === 'object' && 'runId' in run && typeof run.runId === 'string' ? run.runId : null;
  }
  readonly scene: SceneFacade;
  readonly camera: CameraFacade;
  readonly controls: ControlsFacade;
  readonly simLoop: SimLoopFacade;
  readonly status: NodeStatusFacade = {
    set: (key, node, status) => {
      const id = `${this._writerId}:${key}`;
      const previous = this._statuses.get(key);
      this._statuses.set(key, { node, severity: status.severity });
      this._viewer.errorStore.setActive(id, true, status.text, status.severity, node);
      if (!previous || previous.node !== node || previous.severity !== status.severity) {
        updatePluginStatusOutline(this._viewer, this._statuses);
      }
    },
    clear: (key) => {
      if (!this._statuses.delete(key)) return;
      const id = `${this._writerId}:${key}`;
      this._viewer.errorStore.remove(id);
      updatePluginStatusOutline(this._viewer, this._statuses);
    },
  };
  private readonly _statuses = new Map<string, { node: Object3D; severity: ErrorSeverity }>();
  private _behaviorModifiers: BehaviorModifierCapability | null = null;
  get behaviorModifiers(): BehaviorModifierCapability {
    return this._behaviorModifiers ??= createBehaviorModifierCapability();
  }
  readonly collisionCandidates: CollisionCandidatesCapability = {
    setProvider: (provider) => {
      const manager = this._viewer.collisionManager;
      if (!manager) return false;
      manager.setCandidateProvider(provider);
      return true;
    },
    getDerivedPairs: () => this._viewer.collisionManager?.getDerivedPairs() ?? NO_DERIVED_COLLISION_PAIRS,
    invalidate: () => { this._viewer.collisionManager?.invalidate(); },
    resetForSimulation: () => { this._viewer.collisionManager?.resetCandidateRun(); },
  };

  // Lazy-cached transport facade, invalidated when transportManager changes.
  private _transportCache: TransportFacade | null = null;
  private _transportCacheKey: object | null = null;
  private _signalFacadeCache: PluginSignalFacade | null = null;
  private _signalFacadeCacheKey: SignalStore | null = null;
  private _signalFacadeCacheUnsub: (() => void) | null = null;

  constructor(
    private readonly _viewer: RVViewer,
    private readonly _writerId = 'plugin-context',
    private readonly _writerKind: SignalWriterKind = 'plugin',
  ) {
    this.scene    = new SceneFacadeImpl(_viewer);
    this.camera   = new CameraFacadeImpl(_viewer);
    this.controls = new ControlsFacadeImpl(_viewer);
    // Share the viewer's own sim loop: fixedUpdate() only runs the ticks of
    // `viewer._simLoop`, so a private facade here (one per forPlugin() context)
    // would accept onTick() subscriptions that never fire.
    this.simLoop  = _viewer._simLoop ?? new SimLoopFacadeImpl(_viewer);
    this.registerExportProvider = _viewer.features?.exportRegistration?.(_writerId) ?? (() => () => {});
  }

  // ── Live getters: null vor loadModel(), neuer Pointer nach clearModel/loadModel ──

  get signalBindings(): SignalBindingReader | null {
    return this._viewer.signalBindingManager?.reader ?? null;
  }

  private clearSignalFacadeCache(): void {
    this._signalFacadeCache = null;
    this._signalFacadeCacheKey = null;
    this._signalFacadeCacheUnsub?.();
    this._signalFacadeCacheUnsub = null;
  }

  get signals(): PluginSignalFacade | null {
    const store = this._viewer.signalStore;
    if (!store) {
      this.clearSignalFacadeCache();
      return null;
    }
    if (this._signalFacadeCacheKey !== store) {
      const createWriter = store.createWriter?.bind(store);
      const writer = createWriter
        ? createWriter(this._writerId, this._writerKind)
        : store;
      this._signalFacadeCache = {
        createWriter: (writerId, writerKind, options) => createSignalWriter(store, writerId, writerKind, options),
        get: store.get.bind(store),
        getRaw: store.getRaw.bind(store),
        subscribeRaw: store.subscribeRaw.bind(store),
        getType: store.getType.bind(store),
        exactNameForPath: store.exactNameForPath.bind(store),
        subscribeForce: store.subscribeForce.bind(store),
        onScenarioFaultsChanged: store.onScenarioFaultsChanged.bind(store),
        onCatalogChanged: store.onCatalogChanged.bind(store),
        set: writer.set.bind(writer),
        setMany: writer.setMany.bind(writer),
        subscribe: store.subscribe.bind(store),
        ...((this._writerId === 'scenario:fault' || this._writerId === 'test:fault') ? { scenarioFaults: {
          set: (name: string, entry: SignalOverlay) => {
            const writerId = entry.writer?.writerId;
            if (this._writerId === 'test:fault' ? writerId !== 'test:fault'
              : writerId !== undefined && writerId !== 'scenario:fault') {
              throw new Error(`Fault writer does not match context ${this._writerId}.`);
            }
            store.setScenarioFault(name, entry);
          },
          clear: store.clearScenarioFault.bind(store),
          getRaw: store.getRaw.bind(store),
          isFaulted: store.isScenarioFaulted.bind(store),
          getAll: store.getScenarioFaults.bind(store),
        } } : {}),
        // plan-2235: signal discovery by name; SignalStore.getAll() returns a copy.
        getAll: store.getAll.bind(store),
      };
      this._signalFacadeCacheKey = store;
      // An idle context must release its store even if signals is never read
      // again. Subscribe only while cached and unsubscribe on clear, so repeated
      // forPlugin() calls cannot leave permanent context listeners behind.
      this._signalFacadeCacheUnsub ??= this._viewer.on?.('model-cleared', () => this.clearSignalFacadeCache()) ?? null;
    }
    return this._signalFacadeCache;
  }

  /** Create the capability bundle passed to one registered plugin. */
  forPlugin(pluginId: string): PluginContextImpl {
    return new PluginContextImpl(this._viewer, pluginId, pluginSignalWriterKind(pluginId));
  }

  private releaseUISlots?: () => void;
  async operatorForce(name: string, value: boolean | number): Promise<void> {
    const store = this._viewer.signalStore;
    const root = this._viewer.currentModelRoot;
    const openId = this._viewer.documentOpenId;
    if (!store || getViewLockPolicy().disableForce) return;
    const { requestForceConfirm } = await import('./hmi/force-confirm-store');
    if (!(await requestForceConfirm()) || store !== this._viewer.signalStore || root !== this._viewer.currentModelRoot
      || openId !== this._viewer.documentOpenId || getViewLockPolicy().disableForce) return;
    store.forceSignal(name, value);
  }
  registerUISlots(slots: UISlotEntry[]): () => void {
    this.releaseUISlots?.();
    const id = `${this._writerId}:ui`;
    this._viewer.uiRegistry.register({ id, slots });
    const release = () => {
      if (this.releaseUISlots !== release) return;
      this.releaseUISlots = undefined;
      this._viewer.uiRegistry.unregister(id);
    };
    this.releaseUISlots = release;
    return release;
  }
  async registerHoverMenu(id: string, entries: readonly import('./hmi/hover-menu-registry').HoverMenuEntry[]): Promise<{ dispose(): void; changed(): void }> {
    const [{ registerHoverMenu }, { hoverMenuFor }] = await Promise.all([
      import('./hmi/register-hover-menu'), import('./hmi/hover-menu-registry'),
    ]);
    const dispose = registerHoverMenu(this._viewer, `${this._writerId}:${id}`, entries);
    return { dispose, changed: hoverMenuFor(this._viewer).changed };
  }

  /** Host lifecycle cleanup; contexts remain usable after model changes or reactivation. */
  clearStatus(): void {
    for (const key of this._statuses.keys()) this.status.clear(key);
  }

  apiBridge(interfaceId: string): ApiBridgeFacade {
    // The request path lives in its own module, loaded on the first request (plan-2235):
    // it keeps the CONNECT REST helpers off the eager startup graph.
    const fetch = async (path: string, init?: RequestInit): Promise<Response> => {
      const { apiBridgeFetch } = await import('./hmi/plugin-api-bridge');
      return apiBridgeFetch(interfaceId, path, init);
    };
    return {
      fetch,
      json: async <T>(path: string, init?: RequestInit): Promise<T> => (await fetch(path, init)).json() as Promise<T>,
    };
  }

  get ikPaths(): ReadonlyArray<RVIKPath> { return this._viewer.ikPaths; }

  get nodes(): PluginContext['nodes'] {
    return this._viewer.registry;
  }

  get transport(): TransportFacade | null {
    const mgr = this._viewer.transportManager;
    if (!mgr) {
      this._transportCache = null;
      this._transportCacheKey = null;
      return null;
    }
    if (this._transportCacheKey !== mgr) {
      // Pass registry for path resolution (surfaces array → path via getPathForNode)
      this._transportCache = new TransportFacadeImpl(mgr, this._viewer.registry,
        () => this._viewer.simulationKernel?.desControl() ?? null);
      this._transportCacheKey = mgr;
    }
    return this._transportCache;
  }

  get keyboardScope(): HTMLElement | null { return this._viewer.keyboardScope; }
  get keyboardScopeIsPrimary(): boolean { return this._viewer.keyboardScopeIsPrimary; }

  get events(): EventEmitter<ViewerEvents> {
    // RVViewer extends EventEmitter<ViewerEvents> — return-as-is, kein Cast nötig.
    return this._viewer;
  }

  get connectionState(): 'Connected' | 'Disconnected' {
    return this._viewer.connectionState;
  }

  private _overlay: OverlayFacadeImpl | null = null;

  get overlay(): OverlayFacade {
    if (!this._overlay) this._overlay = new OverlayFacadeImpl(this._viewer, this._writerId);
    return this._overlay;
  }

  get modes(): ModeFacade {
    const mgr = this._viewer.modes;
    return {
      get active() { return mgr.activeMode; },
      set: (id: ModeId) => mgr.setMode(id),
    };
  }

  loadModel = (url: string, opts?: { signalMap?: string }): Promise<void> => {
    // RVViewer.loadModel returns Promise<LoadResult>; we discard the result (void contract).
    // The PluginContext.loadModel opts ({ signalMap? }) differ from RVViewer's ({ overlay? });
    // for Phase 4a we forward URL only — overlay support can be added in Phase 4b if needed.
    return this._viewer.loadModel(url).then(() => undefined);
  };

  clearModel = (): void => {
    this._viewer.clearModel();
  };

  get activeScenario(): Object3D | null {
    const service = this.capabilities.get('scenario.active');
    return service ? service.current() : scenarioActivations.get(this._viewer) ?? null;
  }

  emit: PluginContext['emit'] = (event: string, data?: unknown) => {
    // plan-2590: latch the verdict before the listeners run, so a feature loaded
    // later (lazy load, late placement) can read the state it missed.
    if (event === 'scenario-activation-changed') {
      scenarioActivations.set(this._viewer, (data as ViewerEvents['scenario-activation-changed'] | undefined)?.active ?? null);
    }
    // RVViewer.emit has full EventEmitter<ViewerEvents> signature — forward via cast.
    // PluginContext['emit'] is EventEmitter<ViewerEvents>['emit'] which is an overloaded
    // function; the cast routes through the untyped overload.
    (this._viewer.emit as (event: string, data?: unknown) => void)(event, data);
  };
}

/**
 * plan-2590 — last `scenario-activation-changed` verdict per viewer, as emitted
 * through any PluginContext. Read through `PluginContext.activeScenario`; the
 * core knows no scenario runtime, it only remembers what was announced.
 */
const scenarioActivations = new WeakMap<object, Object3D | null>();

/** Prefix of the aux-emphasis sets of plugin overlays (never clobbers the planner ghost). */
export const OVERLAY_EMPHASIS_PREFIX = 'plugin-overlay:';

/** {@link OverlayFacade} of one plugin context: reaches the viewer so the plugin need not. */
export class OverlayFacadeImpl implements OverlayFacade {
  visible = isOverlayVisible;
  subscribe = subscribeOverlayVisibility;
  producer(category: OverlayCategory, present: boolean): void {
    (present ? registerOverlayProducer : unregisterOverlayProducer)(category);
  }
  text(anchor: Object3D, text: string): GizmoHandle {
    const handle = this._v.gizmoManager.create(anchor, { shape: 'text', text, color: 0xffffff, opacity: 1, size: 0.3, excludeFromRaycast: true, depthTest: false });
    this.scene.add(handle.root);
    return handle;
  }
  private _root: Group | null = null;
  private readonly _channels = new Set<string>();

  constructor(private readonly _v: RVViewer, private readonly _id: string) {}

  get scene(): Object3D {
    if (!this._root) {
      this._root = new Group();
      this._root.name = `__rvPluginOverlay:${this._id}`;
    }
    if (this._root.parent !== this._v.scene) this._v.scene.add(this._root); // re-attach after a scene rebuild
    return this._root;
  }

  camera(): Camera { return this._v.camera; }
  get selectedNodes(): readonly Object3D[] { return this._v.selectionManager.getSnapshot().nodes; }
  get hoveredNode(): Object3D | null { return this._v.raycastManager?.hoveredNode ?? null; }
  get hoveredMUId(): number | null { return this._v.raycastManager?.hoveredMUId ?? null; }
  get domElement(): HTMLElement | null { return this._v.renderer?.domElement ?? null; }
  get pickBlocked(): boolean { return this._v.pointerPickBlocked === true; }

  pickNode(e: { clientX: number; clientY: number }): string | null {
    return this.pickBlocked ? null : this._v.raycastManager?.raycastForRVNodeDetailed(e)?.path ?? null;
  }

  pickHull(mesh: Object3D, owner: Object3D): () => void {
    const manager = this._v.raycastManager;
    manager?.addAuxRaycastTarget(mesh, owner, { pickOnly: true });
    return () => manager?.removeAuxRaycastTarget(mesh);
  }

  emphasize(targets: readonly (string | Object3D)[] | null, channel = 'default', opts?: OverlayEmphasisOptions): void {
    const nodes = (targets ?? []).map((t) => typeof t === 'string' ? this._v.registry?.getNode(t) : t).filter((n): n is Object3D => !!n);
    if (nodes.length) this._channels.add(channel); else this._channels.delete(channel);
    this._v.highlighter?.setAuxEmphasis(`${OVERLAY_EMPHASIS_PREFIX}${this._id}:${channel}`, nodes.length ? nodes : null, opts);
    this.markDirty();
  }

  markDirty(): void { this._v.markRenderDirty?.(); }

  release(): void {
    for (const c of [...this._channels]) this.emphasize(null, c);
    this._root?.removeFromParent();
    this._root = null;
    this.markDirty();
  }
}

type ActiveNodeStatus = { node: Object3D; severity: ErrorSeverity };
type StatusMap = ReadonlyMap<string, ActiveNodeStatus>;
const pluginStatusMaps = new WeakMap<RVViewer, Set<StatusMap>>();
const PLUGIN_STATUS_OUTLINE_OWNER = 'plugin-context-status';

/**
 * The status channel carries one style. All plugin contexts of this viewer
 * share ONE persistent claim: errors suppress warning outlines, while message
 * cards retain every status. Updating the claim preserves its age, so the
 * channel's other owners and transient interrupts keep their ownership rules.
 * Empty maps leave the register on clear/teardown; no context is retained idle.
 */
function updatePluginStatusOutline(viewer: RVViewer, statuses: StatusMap): void {
  let maps = pluginStatusMaps.get(viewer);
  if (!maps) pluginStatusMaps.set(viewer, maps = new Set());
  if (statuses.size) maps.add(statuses);
  else maps.delete(statuses);
  const errors = new Set<Object3D>();
  const warnings = new Set<Object3D>();
  for (const map of maps) {
    for (const status of map.values()) {
      (status.severity === 'error' ? errors : warnings).add(status.node);
    }
  }
  const nodes = errors.size ? errors : warnings;
  if (nodes.size) {
    showStatusOutline(viewer, [...nodes], errors.size ? ERROR_COLOR : WARNING_COLOR, {
      ownerKey: PLUGIN_STATUS_OUTLINE_OWNER, pulsePeriod: 0.6,
    });
  } else {
    hideStatusOutline(viewer, PLUGIN_STATUS_OUTLINE_OWNER);
    pluginStatusMaps.delete(viewer);
  }
}

/** Taxonomy overrides for built-in plugins with a more specific write origin. */
export function pluginSignalWriterKind(pluginId: string): SignalWriterKind {
  if (pluginId === 'multiuser' || pluginId === 'replication:multiuser') return 'remote';
  if (pluginId === 'mcp-bridge') return 'mcp';
  if (pluginId === 'debug-endpoint') return 'debug';
  return 'plugin';
}
