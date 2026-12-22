// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { disposeComponentOnce } from '../engine/rv-dispose-component';
import type { DocumentOpenContext } from '../engine/rv-document-open';
import { assertViewerOpen, ownsViewerOpen, compileAsyncTolerant } from './rv-viewer-open-guard';
import type { ReceiverOpenOptions } from '../share/rv-receiver-lock';
import { nativeLifecycleHooks, nativeOpeningReady, completeNativeLoad } from '../project/rv-native-lifecycle-hooks';
import { handMoveCursor } from '../engine/rv-hand-move-cursor';
import { mayEditNative } from '../ops/rv-native-op-probe';
import { isFollowerBoot, followerWriteGate } from '../engine/rv-follower-flag';
import { MIN_AUTHORING_GROUND_EXTENT } from './rv-viewer-visual-settings';
import { clearPluginStatus } from './rv-viewer-plugin-host';
import { clearBlockageProblems, clearCollisionDeriveProblems, reportProblem } from '../hmi/problems-store';
import { getDefaultMovementAuthority } from '../engine/rv-movement-authority';
import { ProgressWiring } from '../diagnostics/rv-progress-wiring';
import { behaviorWaitSource, clearBehaviorWaitSources } from '../diagnostics/rv-behavior-wait-sources';
import { BudgetResolver } from '../diagnostics/rv-blockage-budget';
import { getDefaultAgvFleet } from '../engine/rv-agv-fleet';
import { resetLayerNames } from '../engine/rv-layers';
import { type WebGLRenderer, Vector3, type Object3D, type Material, type Texture } from 'three';
import { getRenderMode, isRenderModeAvailable, DEFAULT_RENDER_MODE, type RenderMode } from '../rv-render-modes';
import { debug, logInfo } from '../engine/rv-debug';
import { countModelRoots, modelRootsOnScene } from './rv-model-roots';
import { createLoadProfiler } from '../engine/rv-load-profiler';
import { newNodeId } from '../engine/rv-node-id';
import { loadModelSettingsConfig } from '../hmi/rv-settings-bundle';
import { loadGLB, computeBVHAsync, removeAuthoredSubtree, LoadAbortedError, type LoadResult } from '../engine/rv-scene-loader';
import { disposeModelSubtree } from '../engine/rv-dispose-subtree';
import { collectDecodedMaps, managedByBake } from '../engine/rv-bake-materials';
import { applyBaselinePlacementEdits, isEmptyBaselinePlacementEdits, type BaselinePlacementEdits } from '../engine/rv-baseline-placement-edits';
import { createBVHPort } from '../engine/rv-bvh-build-port';
import type { RVExtrasOverlay } from '../engine/rv-extras-overlay-store';
import type { RvScene } from '../hmi/scene/rv-scene-types';
import type { PlacementsSnapshot } from '../rv-shared-types';
import { InstancePickIndex } from '../engine/rv-instance-pick-index';
import { loadModelJsonConfig, extractGlbPluginConfig, mergeModelConfig, type ModelConfig } from '../engine/rv-model-config';
import { importProviderRegistry, type ImportProviderRegistry } from '../import/rv-import-provider';
import { importObject as importObjectSink, type ImportObjectOptions, type ImportObjectOutcome } from '../import/rv-import-object';
import type { ImportResultItem } from '../import/rv-import-provider';
import { resolveModelName } from '../rv-model-plugin-manager';
import { isSignatureUnlocked, resetSignatureUiState } from '../rv-sig-store';
import { RaycastManager } from '../engine/rv-raycast-manager';
import { resetSmoothMotionDegradation } from '../engine/rv-smooth-motion-port';
import { disposeModelSwitchComponents, clearModelSwitchManagers } from './rv-model-switch-dispose';
import { TankFillManager } from '../engine/rv-tank-fill';
import { PipeFlowManager } from '../engine/rv-pipe-flow';
import { clearMjcfProblems } from '../engine/rv-mjcf-problems';
import { registerOverlayProducer, resetOverlayProducers } from '../overlay-visibility-store';
import { withLoadTrust, type LoadTrustContext } from '../rv-load-trust';
import { markLocalInputBytes } from '../engine/rv-script-trust';
import type { LoadScriptTrust, ModelLoadSource } from '../engine/rv-script-trust';
import { LOCAL_PROVENANCE, resolveModelProvenance, setModelProvenance, type ModelProvenance } from '../rv-model-provenance';
import { resetSlotAuthority, setRemoteOwnershipActive } from '../engine/rv-slot-authority';
import type { SignalWriteGateMode } from '../engine/rv-signal-store';
import { ComponentEventDispatcher } from '../engine/rv-component-event-dispatcher';
import { AutoFilterRegistry } from '../engine/rv-auto-filter-registry';
import { registerFilterSubscriber } from '../hmi/search-settings-store';
import { getPickableTypes, getRegisteredCapabilities } from '../engine/rv-component-registry';
import { addPatchTypes } from '../engine/rv-component-types';
import { collectDeferredPlacements, type ExclusiveReferenceSource } from '../engine/rv-placement-instancer';
import type { DocumentScope } from '../library/library-origin';
import { clearGeometryRecipeProblems } from '../editor/rv-geometry-recipe';
import { clearPlannerFrameProblems } from '../engine/rv-rigid-frame-problems';
import { clearBakeFailedProblems, clearEditorTestRestoreProblems, clearLogicGatedProblems, clearNestedReferenceProblems, clearOverrideOrphanedProblems, clearPluginClaimProblems, clearReferenceAuditProblems, reportReferenceAudit, setProblemsDocument, reportKinematicMembersInPlacedContent, clearReferenceMigrationProblems, clearIkProblems, clearMotionConfigurationProblems, clearProblemsOfCode, clearSignalNameCollisionProblems, clearInstanceSignalCollisionProblems, clearUnresolvedInstructionTargetProblems } from '../hmi/problems-store';
import { resetPathIdCollisions } from '../engine/rv-path';
import { auditKinematicGroupsInPlacedContent, auditReferences, fieldHoldsReference, type ReferenceAuditResult } from '../engine/rv-reference-audit';
import { ensureReferenceStoreAddressCommandsRegistered } from '../hmi/reference-store-address-commands';
import { whenSceneReady } from '../engine/rv-scene-ready';
import { PickBackend } from '../engine/rv-pick-backend';
import type { RVViewerPlugin } from '../rv-plugin';
import { activateContext, deactivateContext, isContextActive, RECEIVER_CONTEXT, resetDynamicContexts } from '../hmi/ui-context-store';
import { modeContext, pluginParticipatesInMode } from '../rv-mode-manager';
import { getAppConfig } from '../rv-app-config';
import { cancelScriptCodeConsent } from '../project/rv-code-consent';
import { resetTrafficRegistries } from '../engine/rv-traffic-registries';
import { completeDocumentOpen, allocateDocumentOpenId, currentOpenIntent } from '../engine/rv-document-open';
import { clearUndoRecomposeProblems } from '../hmi/problems-store';
import { clearSimStepProblems } from '../engine/rv-sim-step';
import { getSceneSettings, writeSceneSettingField } from '../engine/rv-asset-reference';
import { resolveSuppressGround } from '../engine/rv-scene-settings-fields';
import type { SceneSettingsPatch } from '../hmi/scene/rv-scene-edits';
import type { RootComponentPatch } from '../hmi/scene/rv-root-component-edits';
import { clearStartLayoutProblems, clearTextureScrollProblems, clearWebSoundEventProblems, clearProblemsWhere } from '../hmi/problems-store';
import type { RVViewer, ModelLoadOutcome } from '../rv-viewer';

import { closeNativeOpening } from '../project/rv-native-lifecycle-hooks';
import { SchemaValueAuditController } from '../hmi/schema-value-audit-controller';
import { clearSelectionOutlineLoadDefault, SelectionOutlineLoadPolicy } from './selection-outline-load-policy';
import { activateReceiverLock, isReceiverDocument } from '../share/rv-receiver-lock';
import {
  clearReceiverRestrictions, isReceiverEditLocked, isReceiverExportLocked, provisionReceiverRestrictions,
  receiverRestrictionsOf, RECEIVER_EDIT_LOCKED_MODES, settleReceiverRestrictions,
} from '../share/rv-receiver-restrictions';
import { isReleased } from '../rv-release-gate';

/** The open intent is realm-global, opening ids are per viewer: the intent counts only for the viewer that
 *  claimed it (allocated or adopted it), and a newer, not yet adopted intent only for the last claimant.
 *  Another viewer, or one created after the claimant, keeps its own id (grants, receiver trust). */
let intentClaim: { id: number; owner: object } | undefined;
/** The live-consent replay is recognised by identity; the open context copy keeps the link to the caller's options. */
const consentReplayOrigin = new WeakMap<object, object>();
export class ModelLoadController {
  private readonly schemaAudit: SchemaValueAuditController;
  _scheduleSchemaValueAudit(componentType?: string): void { this.schemaAudit.schedule(componentType); }
  private _documentOpenId = 0;
  private _documentOpenedId = 0;
  private _documentOpenWaiters: Array<(value: { openId: number }) => void> = [];
  private readonly _trustSlot = {
    get: (): LoadTrustContext => this.v['_loadTrust'],
    set: (next: LoadTrustContext): void => { this.v['_loadTrust'] = next; },
  };
  private _modelProvenance: ModelProvenance = LOCAL_PROVENANCE;
  private _publishingModelResult: LoadResult | null = null;
  private _liveConsentReplay: Parameters<RVViewer['loadModel']>[1] | null = null;
  private _signalWriteGate: SignalWriteGateMode = 'shadow';
  private _bvhBuildRun: Promise<void> | null = null;
  private _mainDocumentLoadUrl: string | null = null;
  private _currentModelScope: DocumentScope = null;
  private _currentModelSource: ModelLoadSource | null = null;
  private _loadingTasks: Promise<unknown>[] = [];
  private _referenceAuditTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastReferenceAudit: ReferenceAuditResult | null = null;
  private _currentScene: RvScene | null = null;
  private _projectAssetsPath: string | null = null;
  private readonly _compileReleases = new Set<() => void>();
  constructor(private readonly v: RVViewer) { this.schemaAudit = new SchemaValueAuditController(v); }
  get documentOpenId(): number {
    const intent = currentOpenIntent();
    if (!intent || (intentClaim && intentClaim.id <= intent.id && intentClaim.owner !== this)) return this._documentOpenId;
    return intent.id;
  }
  beginDocumentOpen(internalReload = false): number {
    const previous = this._documentOpenId;
    if (!internalReload || previous !== this.documentOpenId) {
      closeNativeOpening(previous);
      clearReceiverRestrictions();
      deactivateContext(RECEIVER_CONTEXT);
    }
    this._documentOpenId = internalReload ? this.documentOpenId : allocateDocumentOpenId(previous);
    if (this._documentOpenId === currentOpenIntent()?.id) intentClaim = { id: this._documentOpenId, owner: this };
    this.v.modes.beginDocument(this.documentOpenId);
    nativeOpeningReady.set(this.documentOpenId, () => this.whenSceneReady());
    return this.documentOpenId;
  }
  whenDocumentOpened(): Promise<{ openId: number }> {
    if (this.documentOpenId > 0 && this._documentOpenedId === this.documentOpenId) return Promise.resolve({ openId: this.documentOpenId });
    return new Promise(resolve => this._documentOpenWaiters.push(resolve));
  }
  markDocumentOpened(openId: number): void {
    this._documentOpenedId = completeDocumentOpen(openId, this.documentOpenId, this._documentOpenedId, event => {
      const waiters = this._documentOpenWaiters.splice(0);
      for (const resolve of waiters) resolve(event);
      this.v.emit('document-opened', event);
    });
  }
  whenSceneReady(): Promise<void> {
    const openId = this.documentOpenId, generation = this.loadGeneration, root = this.v.currentModelRoot;
    const failed = this.v.sceneLoadGate.failedLoads;
    return whenSceneReady(this.v, () => {
      if (openId === this.documentOpenId && generation === this.loadGeneration && root === this.v.currentModelRoot
          && root && failed === this.v.sceneLoadGate.failedLoads) completeNativeLoad(openId);
    });
  }
  whenModelLogicBuilt(): Promise<void> {
    if (this.v['_mainLogicBuiltLoad'] === this.v['_loadGeneration']) return Promise.resolve();
    const waiter = this.v['_mainLogicWaiter'];
    if (waiter && waiter.load === this.v['_loadGeneration']) return waiter.promise;
    // Defensive: a waiter of an older generation is released (clearModel normally did).
    waiter?.resolve();
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    this.v['_mainLogicWaiter'] = { load: this.v['_loadGeneration'], promise, resolve };
    return promise;
  }
  isModelLoadInProgress(result: LoadResult): boolean { return this._publishingModelResult === result; }
  get loadGeneration(): number { return this.v['_loadGeneration']; }
  get mainDocumentKey(): string | null { return this.v['_lastLoadResult']?.bakedAsset?.assetId ?? this._mainDocumentLoadUrl; }
  trackLoadingWork(p: Promise<unknown>): void {
    this._loadingTasks.push(p);
  }
  async whenLoadingIdle(): Promise<void> {
    while (this._loadingTasks.length > 0) {
      const batch = this._loadingTasks.splice(0);
      await Promise.allSettled(batch);
    }
  }
  _deliverModelLoaded(plugin: RVViewerPlugin, result: LoadResult): void {
    if (!plugin.onModelLoaded || this.v['_modelLoadedIds'].has(plugin.id)) return;
    this.v['_pluginHost']['callPlugin'](plugin, 'onModelLoaded', result, this.v);
    this.v['_modelLoadedIds'].add(plugin.id);
  }
  async _notifyPluginsModelLoaded(result: LoadResult): Promise<void> {
    // URL joins load the multiuser feature; the check itself is session code, not boot code.
    await (await import('../../features/multiuser-url')).ensureMultiuserFromUrl(this.v);
    const declared = result.modelConfig.plugins;
    const outsideMode = (plugin: RVViewerPlugin): boolean =>
      !pluginParticipatesInMode(plugin, this.v.modes.activeMode);

    // Mode entry replays missed loads only for disabled plugins, including at boot.
    if (declared === undefined) {
      for (const plugin of this.v['_plugins']) {
        if (this.v['_disabledIds'].has(plugin.id) || outsideMode(plugin)) {
          this.v['_missedModelLoad'].add(plugin.id);
          if (outsideMode(plugin)) this.v.disablePlugin(plugin.id);
          continue;
        }
        this.v['_deliverModelLoaded'](plugin, result);
      }
      return;
    }

    for (const plugin of this.v['_plugins']) {
      const eligible = this.v['_isInstallationWide'](plugin) || declared.includes(plugin.id);
      if (!eligible) continue;
      if (this.v['_disabledIds'].has(plugin.id) || outsideMode(plugin)) {
        this.v['_missedModelLoad'].add(plugin.id);
        if (outsideMode(plugin)) this.v.disablePlugin(plugin.id);
        continue;
      }
      this.v['_deliverModelLoaded'](plugin, result);
    }

    for (const id of declared) {
      if (this.v['_plugins'].some((plugin) => plugin.id === id)) continue;
      const plugin = await this.v.resolvePlugin(id);
      if (plugin && (this.v['_disabledIds'].has(plugin.id) || outsideMode(plugin))) {
        this.v['_missedModelLoad'].add(plugin.id);
        continue;
      }
      if (plugin) this.v['_deliverModelLoaded'](plugin, result);
    }
  }
  _notifyPluginsModelCleared(): void {
    for (const plugin of this.v['_plugins']) {
      clearPluginStatus(plugin);
      if (!this.v['_modelLoadedIds'].has(plugin.id)) continue;
      this.v['_pluginHost']['callPlugin'](plugin, 'onModelCleared', this.v);
    }
    this.v['_modelLoadedIds'].clear();
  }
  async _precompileModelShaders(): Promise<void> {
    if (!('compileAsync' in this.v.renderer)) return;
    const gl = this.v.renderer as unknown as WebGLRenderer;
    const offscreen = this.v['_useComposer'] ? this.v['_postProcessing'].composer?.readBuffer ?? null : null;
    this.v['_compileRenderHold']++;
    // plan-774: three's own readiness poll (`compileAsync` → `checkMaterialsReady`)
    // reads `currentProgram.isReady()` of every material it compiled. Once a
    // superseding `clearModel()` disposed one — the raw per-part materials of an
    // authoring load; a runtime load only shares the never-disposed uber
    // material — that throws inside its `setTimeout` (an uncaught TypeError) and
    // the promise NEVER settles: the overtaken load never reached its abort
    // check and kept `sceneLoadGate` "loading" forever, so every later
    // `whenSceneReady()` (the editor's authoring join included) hung. On WebGL
    // the poll is therefore ours (a disposed material counts as done, a document
    // change ends it); any other renderer keeps `compileAsync`, and the clear
    // releases its wait.
    const generation = this.v['_loadGeneration'];
    const compile = (): Promise<unknown> => (typeof gl.compile === 'function' && 'properties' in gl && 'extensions' in gl)
      ? compileAsyncTolerant(gl, this.v.scene, this.v.camera, () => this.v['_loadGeneration'] !== generation)
      : this.v.renderer.compileAsync(this.v.scene, this.v.camera, this.v.scene);
    try {
      let pending: Promise<unknown>;
      if (offscreen && typeof gl.getRenderTarget === 'function') {
        // compile() creates the programs synchronously; the target only has to
        // be bound for that call, the readiness poll is target-free.
        const prevTarget = gl.getRenderTarget();
        gl.setRenderTarget(offscreen);
        try {
          pending = compile();
        } finally {
          gl.setRenderTarget(prevTarget);
        }
      } else {
        pending = compile();
      }
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      this._compileReleases.add(release);
      try {
        await Promise.race([pending, released]);
      } finally {
        this._compileReleases.delete(release);
      }
    } catch { /* non-critical — the first frame compiles whatever is missing */ } finally {
      this.v['_compileRenderHold']--;
      this.v['_renderDirty'] = true;
    }
  }
  get loadTrust(): LoadTrustContext {
    return this.v['_loadTrust'];
  }
  get modelProvenance(): ModelProvenance {
    return this._modelProvenance;
  }
  async allowCurrentModelLiveConnections(): Promise<void> {
    const bytes = this.v['_lastLoadResult']?.sourceGlb;
    const url = this.v.currentModelUrl;
    if (!bytes || !url) throw new Error('The current model bytes are no longer available. Reopen the model and try again.');
    const provenance = this._modelProvenance;
    const rs = this.v.placements.referenceSource ?? undefined;
    const options: NonNullable<Parameters<RVViewer['loadModel']>[1]> = {
      data: bytes, identityUrl: url, selfContained: true,
      trust: { trusted: true }, provenance,
      scriptTrust: this.v['_lastLoadResult']?.scriptTrust,
      ...(this._currentModelScope ? { library: { ...this._currentModelScope } } : {}),
      // plan-2812 F4 / plan-2810 A2: the replay re-arms the open's exclusive source in the SAME open (locks, session).
      referenceSource: rs, preserveDocumentOpen: !!rs,
    };
    this._liveConsentReplay = options;
    try { await this.v.loadModel(url, options); }
    finally {
      const pending = this._liveConsentReplay;
      if (pending === options || (pending && consentReplayOrigin.get(pending) === options)) this._liveConsentReplay = null;
    }
  }
  _setModelProvenance(next: ModelProvenance): void {
    if (this._modelProvenance === next) return;
    this._modelProvenance = next;
    setModelProvenance(next);
    this.v.emit('model-provenance-changed', { provenance: next });
  }
  async loadModel(url: string, options?: {
    selfContained?: boolean;
    overlay?: RVExtrasOverlay;
    data?: ArrayBuffer;
    preserveHierarchy?: boolean;
    preserveAuthoringHierarchy?: boolean;
    modelName?: string;
    trust?: LoadTrustContext;
    editedScene?: boolean;
    scriptTrust?: LoadScriptTrust;
    provenance?: ModelProvenance;
    receiver?: ReceiverOpenOptions;
    identityUrl?: string;
    preserveDocumentOpen?: boolean;
    openContext?: DocumentOpenContext;
    keepBaked?: boolean;
    holdKept?: boolean;
    library?: { providerId: string; sourceId: string };
    /** plan-2812: exclusive, open-bound source of every reference (`rv-reference-source.ts`). */
    referenceSource?: ExclusiveReferenceSource;
    baselinePlacements?: BaselinePlacementEdits;
    /** plan-2330 Phase 3a-fix-2: scene settings the replayed op log changed (present key = touched, `null` = removed). */
    sceneSettings?: SceneSettingsPatch;
    rootComponents?: RootComponentPatch;
  }): Promise<LoadResult> {
    // Tracked for `whenSceneReady()`; byte trust is resolved inside the loader.
    const load = this.v.sceneLoadGate.track(() => this.v['_loadModelTrusted'](url, options));
    void load.then(result => {
      const generation = this.v['_loadGeneration'], openId = options?.openContext?.openId ?? this.documentOpenId;
      const current = () => openId === this.documentOpenId && generation === this.v['_loadGeneration'] && this.v['_lastLoadResult'] === result;
      // Observe readiness without adding work to either gate. Count in a later
      // task so load/scene-ready callers and placement completion observers run first.
      void whenSceneReady(this.v)
        .then(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
        .then(() => {
          if (!current()) return;
          new SelectionOutlineLoadPolicy().apply(result.root);
          this.v.markRenderDirty();
        }).catch(error => debug('loader', 'Selection outline load policy failed', error));
    }, () => { /* Failed/superseded loads have no outline default to apply. */ });
    return load;
  }
  async _loadModelTrusted(url: string, options?: Parameters<RVViewer['loadModel']>[1]): Promise<LoadResult> {
    // The generation THIS load runs under, written by `_loadModelInner` right
    // after its `clearModel` (-1 = it failed before getting that far).
    if (!options?.openContext && !options?.preserveDocumentOpen) this.beginDocumentOpen();
    assertViewerOpen(options?.openContext);
    // A committed open handed to this viewer is its own, even if another viewer claimed the last intent.
    // Never take over an id another viewer already claimed: two viewers must not share an opening (grants, tokens).
    if (options?.openContext && options.openContext.openId === currentOpenIntent()?.id
      && !(intentClaim?.id === options.openContext.openId && intentClaim.owner !== this)) intentClaim = { id: options.openContext.openId, owner: this };
    if (this._documentOpenId !== this.documentOpenId) this.beginDocumentOpen(true);
    const docGen = this.documentOpenId;
    const requested = options;
    options = { ...options, openContext: options?.openContext ?? { openId: docGen } };
    if (requested && this._liveConsentReplay === requested) { this._liveConsentReplay = options; consentReplayOrigin.set(options, requested); }
    if (options?.openContext && options.openContext.openId !== docGen) throw new LoadAbortedError(url);
    const ticket: LoadTicket = { generation: -1, trust: { trusted: false } };
    const origin = options?.receiver ?? options?.openContext?.receiver;
    // Only the share boot's supplied provenance counts; generic foreign URL
    // provenance is not evidence that the document was opened as a share.
    const receiver = isReceiverDocument({
      shareBootSource: options?.provenance?.source,
      hostedDeploy: getAppConfig().hostedDeploy,
      deliveredByDeployment: origin?.deliveredByDeployment,
    });
    // A logical open keeps its presentation even on a reload without provenance.
    // A hosted delivery alone is a policy receiver, but has no share-link UI.
    if (receiver && options?.provenance) activateContext(RECEIVER_CONTEXT);
    const enabled = isReleased('share.modeLock');
    // plan-2810 A3: a share package locks export for its open from the first byte on (D10, not gated by modeLock).
    const pkgLock = receiver && !!origin?.exportLocked;
    // plan-2563 F10/F11: a receiver's model is fully locked from before its root,
    // bytes or plugin callbacks are published until its own settings are known.
    if (receiver && (enabled || pkgLock)) provisionReceiverRestrictions(docGen);
    try {
      const result = await withLoadTrust(this._trustSlot, ticket.trust, () => this.v['_loadModelInner'](url, options, ticket));
      if (docGen !== this.documentOpenId || ticket.generation !== this.loadGeneration) throw new LoadAbortedError(url);
      clearProblemsOfCode('receiver-mode-activation');
      // The restrictions of THIS open; a later load of the same open never relaxes them.
      const own = receiverRestrictionsOf({ receiver, released: enabled, settings: getSceneSettings(result.root) });
      const restrictions = settleReceiverRestrictions(docGen, pkgLock ? { ...own, export: true } : own, receiver && (enabled || pkgLock));
      // Authoring workspaces close BEFORE the receiver lock resolves, so a link/model
      // lock naming Planner falls through to the next source (planner gestures mutate
      // before their op is recorded; an edit-locked receiver must never reach them).
      // Fail closed: a workspace that cannot leave Editor/Planner fails the load.
      if (restrictions.edit && !await this.v.modes.lockAuthoring(docGen, RECEIVER_EDIT_LOCKED_MODES)
        && docGen === this.documentOpenId) {
        throw new Error('This shared model is locked, but the workspace could not leave the editor or planner.');
      }
      if (docGen !== this.documentOpenId || ticket.generation !== this.loadGeneration) throw new LoadAbortedError(url);
      const ready = this.v.modes.lockSource === 'deployment' || this.v.modes.lockSource === 'restricted'
        || await activateReceiverLock(this.v.modes, docGen, {
        receiver,
        linkMode: enabled ? origin?.linkMode : undefined,
        modelMode: enabled ? getSceneSettings(result.root)?.ShareLockMode : undefined,
        demoViewer: origin?.demoViewer,
      });
      if (docGen !== this.documentOpenId || ticket.generation !== this.loadGeneration) throw new LoadAbortedError(url);
      if (!ready) reportProblem({
        id: 'receiver-mode-activation', code: 'receiver-mode-activation', severity: 'warning',
        title: 'The receiver workspace mode could not be activated.',
        detail: this.v.modes.lastRefusal ?? 'Mode entry was refused. The model remains loaded in the current workspace.',
      });
      return result;
    } catch (e) {
      if (docGen === this.documentOpenId && ticket.generation === this.v['_loadGeneration']) this._publishingModelResult = null;
      // A load that failed (not one that was overtaken) leaves no app profile behind.
      if (!(e instanceof LoadAbortedError) && docGen === this.documentOpenId && ticket.generation === this.v['_loadGeneration']) this.v.modelPluginManager?.releaseAppProfile();
      // plan-780 R2: a failed load restores URL + scope together (a superseded one leaves them to the newer load).
      if (!(e instanceof LoadAbortedError) && docGen === this.documentOpenId && ticket.generation === this.v['_loadGeneration'] && ticket.previous) {
        this.v['_currentModelUrl'] = ticket.previous.url;
        this._currentModelScope = ticket.previous.scope;
      }
      // plan-774 review fix E7: a load that FAILS (bad bytes, a bake error) never
      // seals, so the kept window its `clearModel` opened would keep the
      // previous document's bakes in memory until some later load settled. It
      // ends here — only while this load is still the latest one: a superseded
      // load (`LoadAbortedError`, or a newer load already running) must not
      // close the window the NEWER load's clear opened.
      if (!(e instanceof LoadAbortedError) && docGen === this.documentOpenId && ticket.generation === this.v['_loadGeneration']) {
        this.v.placements.endKeptWindow();
      }
      throw e;
    }
  }
  async _loadModelInner(url: string, options?: {
    selfContained?: boolean;
    overlay?: RVExtrasOverlay;
    data?: ArrayBuffer;
    preserveHierarchy?: boolean;
    preserveAuthoringHierarchy?: boolean;
    modelName?: string;
    trust?: LoadTrustContext;
    provenance?: ModelProvenance;
    receiver?: ReceiverOpenOptions;
    identityUrl?: string;
    editedScene?: boolean;
    scriptTrust?: LoadScriptTrust;
    preserveDocumentOpen?: boolean;
    openContext?: DocumentOpenContext;
    keepBaked?: boolean;
    holdKept?: boolean;
    library?: { providerId: string; sourceId: string };
    /** plan-2812: exclusive, open-bound source of every reference (`rv-reference-source.ts`). */
    referenceSource?: ExclusiveReferenceSource;
    baselinePlacements?: BaselinePlacementEdits;
    sceneSettings?: SceneSettingsPatch;
    rootComponents?: RootComponentPatch;
  }, ticket?: LoadTicket): Promise<LoadResult> {
    // No trust carried over from the previous load — whatever happens below,
    // the source facts are this load's or none (rv-script-trust.ts).
    assertViewerOpen(options?.openContext);
    this._currentModelSource = null;
    // Load-generation guard (plan-240 F9) — any BVH build still running for a
    // previous model aborts on its next generation check. The async merge
    // phases of loadGLB (plan-274 B3/F7) capture the same snapshot via
    // `shouldAbort` below: a newer load/clear makes the stale loadGLB dispose
    // its constructed chunks + root and reject with LoadAbortedError.
    this.v['_loadGeneration']++;
    // plan-774 F6 (Phase 3 deviation, measured): every load keeps the previous
    // document's bakes for ITSELF — a planner ↔ editor switch, an undo, a
    // re-open of the same document re-instantiate instead of re-baking; what
    // this load does not claim is retired when its placements settle.
    this.v.clearModel({ keepBaked: options?.keepBaked ?? true, holdKept: options?.holdKept === true });
    assertViewerOpen(options?.openContext);
    // Snapshot AFTER clearModel() — it bumps the generation once more; the
    // snapshot must reflect the generation THIS load runs under.
    const loadGeneration = this.v['_loadGeneration'];
    const documentGeneration = this.documentOpenId;
    if (ticket) ticket.generation = loadGeneration;
    /**
     * Latest-wins guard (plan-442 F1/F3). Called after EVERY `await` in this
     * method, so a run that has been overtaken cannot write another viewer-
     * global, register another pick structure or emit another event.
     *
     * It throws the load path's EXISTING cancellation contract rather than
     * returning a sentinel: `loadGLB`'s own `shouldAbort` path already rejects
     * stale runs with `LoadAbortedError`, and callers already have to treat
     * that as a cancellation rather than a failure.
     *
     * An integer compare — free in the non-overlapping case, which is every
     * ordinary model switch.
     */
    const abortIfSuperseded = (): void => {
      if (this.v['_loadGeneration'] !== loadGeneration || this.documentOpenId !== documentGeneration) throw new LoadAbortedError(url);
    };
    // `url` is where the bytes come from; `identityUrl` is what they ARE. They
    // differ exactly when a scene resumes from a stored body — see the option's
    // docs. Only `loadGLB` below gets the raw `url`.
    const identity = options?.identityUrl ?? url;
    // plan-780 R2: URL and scope are set at ONE point; no `library` option = the open project.
    if (ticket) ticket.previous = { url: this.v['_currentModelUrl'], scope: this._currentModelScope };
    this.v['_currentModelUrl'] = identity;
    this._currentModelScope = options?.library ? { providerId: options.library.providerId, sourceId: options.library.sourceId } : null;
    const refSource = options?.referenceSource ?? null;
    this.v.placements.setReferenceSource(refSource);
    if (refSource && !options?.data) options = { ...options, data: refSource.bytes(refSource.rootDocumentId), selfContained: true };
    if (refSource) this._currentModelScope = { ...refSource.scopeFor(refSource.rootDocumentId) };
    // WebComponent trust uses only the fetch token on the exact buffer loadGLB
    // parsed, including after signature recovery. Until then sourceUrl stays null.
    this._currentModelSource = Object.freeze({
      sourceUrl: null,
      identityUrl: identity,
      hasOverlay: !!options?.overlay && Object.keys(options.overlay.nodes ?? {}).length > 0,
      hasPlacementEdits: options?.editedScene === true
        || (!!options?.baselinePlacements && !isEmptyBaselinePlacementEdits(options.baselinePlacements)),
      authoring: options?.preserveHierarchy === true || options?.preserveAuthoringHierarchy === true,
      preserveAuthoringHierarchy: options?.preserveAuthoringHierarchy === true,
      untrusted: options?.trust?.trusted === false,
      hasSidecar: false,
    });
    setProblemsDocument(identity);
    // plan-757 Phase 2 (F13): the document is the first link of every nesting
    // chain — a placed asset that references the document it sits in is a
    // cycle, not an infinite descent. Spelled in the instancer's ONE key
    // derivation, so it matches a nested reference's key whatever its form.
    this.v.placements.setDocumentKey(refSource ? refSource.keyFor(refSource.rootDocumentId) : this.v.placements.keyOf({ catalogId: '', glbUrl: identity }, null));
    this.v['_signatureModelName'] = resolveModelName(options?.modelName ?? identity);

    // Register model plugins only after the actual parser input is known,
    // still before GLTF parsing, capability discovery and bake.
    const current = () => this.v['_loadGeneration'] === loadGeneration && this._documentOpenId === documentGeneration;
    // Wait for any load gate (e.g. login) before heavy GLB parsing
    if (this.v.loadGate) {
      await this.v.loadGate;
      abortIfSuperseded();
    }

    const collect = () => this.v['_collectBakeClaims']();
    let bakeClaimSet: ReturnType<typeof collect>;
    let provenance = LOCAL_PROVENANCE;

    // A recovered op tail can introduce StartEnabled before it exists in the
    // base bytes. Its main-root field triggers must also be awaited before bake;
    // the authored patch itself is applied below, before plugins read the root.
    if (options?.rootComponents) {
      const { removeEmpty: _removeEmpty, ...fields } = options.rootComponents;
      const types = addPatchTypes(new Set<string>(), { root: fields }, { mainRoot: true });
      await this.v.features.ensureForComponentTypes(types);
      abortIfSuperseded();
    }
    this._mainDocumentLoadUrl = url;
    const result = await loadGLB(url, this.v.scene, {
      documentOpenId: this.documentOpenId,
      onByteOrigin: async (origin) => {
        abortIfSuperseded();
        provenance = resolveModelProvenance(origin, identity, options?.trust, options?.provenance, options?.scriptTrust === 'share-main');
        if (options && this._liveConsentReplay === options) {
          provenance = { ...provenance, trusted: true };
          this._liveConsentReplay = null;
        }
        // Mutate THIS scope's context, never whichever overlapping scope is newest.
        if (ticket) Object.assign(ticket.trust, { trusted: provenance.trusted, sourceOrigin: provenance.sourceOrigin });
        const shareLoad = options?.scriptTrust === 'share-main' || provenance.source.startsWith('share');
        const { assertServedDocument } = await import('../engine/rv-script-trust');
        abortIfSuperseded();
        if (!shareLoad) assertServedDocument(origin, getAppConfig().encryption?.enabled === true);
        if (!__RV_EMBED__ && !shareLoad) {
          const body = await import('../hmi/scene/rv-scene-draft-origin'); abortIfSuperseded();
          body.bindDraftSource(origin, () => current() && this.v.lastLoadResult?.byteOrigin === origin);
        }
        if (getAppConfig().externalPlugins && !shareLoad) {
          const { preloadExternalPlugins } = await import('../rv-script-runtime-loader');
          await preloadExternalPlugins(identity, origin, this.v, current, this.v.modelPluginManager?.externalPluginGate());
          abortIfSuperseded();
        }
        await this.v.modelPluginManager?.onModelLoading(identity, this.v, origin, current, shareLoad);
        abortIfSuperseded();
        if (this.v.loadGate) await this.v.loadGate;
        abortIfSuperseded();
        bakeClaimSet = collect();
        if (this._currentModelSource) this._currentModelSource = Object.freeze({
          codeOrigin: origin, shareLoad,
          ...this._currentModelSource, originClass: origin.originClass,
          untrusted: !provenance.trusted,
          encryptedShare: provenance.source === 'share-encrypted',
        });
      },
      isWebGPU: this.v.isWebGPU,
      // plan-780 R1: composition resolves this document's references in its own project.
      documentScope: this._currentModelScope,
      // ONE uber material per session, owned here (plan-752 S2): the loader
      // and the layout planner's ModelCache must bake onto the same reference
      // or a dropped asset and a reloaded one land in different arenas.
      sharedUber: this.v.ensureUberMaterial(),
      muComputeRenderer: this.v['_muComputeRenderer'](),
      // plan-757 F4: the ONE subsystem bag — the same one `initContext()`
      // hands to every placement and editor-rebuilt subtree.
      ...this.v.initSubsystems(),
      overlay: options?.overlay,
      // plan-652 Phase 3: DES (and any `component:` feature) is active before the build.
      features: this.v.features,
      data: options?.data,
      // plan-2812: the geometry refetch after a signature-worker failure reads the source, never the url.
      ...(refSource ? { refetchData: async () => refSource.bytes(refSource.rootDocumentId) } : {}),
      loadKinematicsSidecar: options?.selfContained ? false : undefined,
      preserveHierarchy: options?.preserveHierarchy,
      preserveAuthoringHierarchy: options?.preserveAuthoringHierarchy,
      allowUntrustedLogic: isSignatureUnlocked(this.v['_signatureModelName']),
      // Async batch phases — stale-load abort (plan-274 pattern).
      shouldAbort: () => this.v['_loadGeneration'] !== loadGeneration || this.documentOpenId !== documentGeneration,
      // Loader bake (plan-753 Phase 4a): the model is instantiated in place
      // through the session registry — same pick backend as the placements.
      bakeRegistry: this.v.bakeRegistry,
      // plan-754 D17: nodes the (already pre-loaded) plugins need at runtime,
      // plus whether they could be asked at all (deferred model plugins).
      get bakeClaims() { return bakeClaimSet.claims; },
      get bakeClaimsComplete() { return bakeClaimSet.complete; },
      // Reload = shared instances (plan-753): saved placements are NOT composed
      // + baked in place — `this.placements` instantiates each from the asset's
      // shared BakedAsset after the load, with or without the planner plugin.
      // plan-774 F2: editor / authoring loads too — the open document stays
      // unbaked (`preserveHierarchy`), its references are placements like in
      // the HMI; the editor joins them through `loadAuthoringModel`.
      deferPlacements: true,
    });

    /**
     * The duplicate-root guard for the window between `loadGLB` returning and
     * the root being adopted (plan-442 F1).
     *
     * In that window the root is parented but NOT yet tagged `_rvModelRoot` and
     * NOT yet `currentModel`, so a newer load's `clearModel()` sweep cannot see
     * it — this run has to take it out itself. Detaching comes first and
     * disposal second on purpose: while the subtree is still parented, ANY
     * other run's `renderer.compileAsync(this.scene, …)` walks it, and one with
     * freed buffers takes the renderer down with it.
     */
    const abortIfSupersededBeforeAdoption = (): void => {
      if (this.v['_loadGeneration'] === loadGeneration && this.documentOpenId === documentGeneration) return;
      this.v.transparency.manager?.releaseBelow(result.root);
      this.detachFromScene(result.root);
      // The loser's in-place bake is this result's own (it never became
      // `_lastLoadResult`): release the instance (chunk meshes leave, sources
      // unmask) and retire the asset so its chunk geometries are freed HERE —
      // the subtree dispose below skips them by the `chunkMetaOf` guard.
      if (result.bakeInstance) this.v.bakeRegistry.release(result.bakeInstance);
      if (result.bakedAsset) {
        result.bakedAsset.retired = true;
        if (result.bakedAsset.instances === 0) result.bakedAsset.dispose();
      }
      disposeModelSubtree(result.root);
      throw new LoadAbortedError(url);
    };
    // Checked BEFORE the compile below, not only before the adoption: compiling
    // is minutes of pointless GPU work for a load nobody will see, and it is
    // exactly what would drag a concurrently-disposed sibling subtree into the
    // renderer.
    abortIfSupersededBeforeAdoption();
    // The final source facts (rv-script-trust.ts): the token of the bytes the
    // loader parsed, and whether a `.kin.json` sidecar changed the document.
    if (this._currentModelSource) {
      this._currentModelSource = Object.freeze({
        ...this._currentModelSource,
        sourceUrl: result.modelSourceUrl ?? null,
        hasSidecar: result.sidecarModified === true,
      });
    }

    // Profile the expensive post-loadGLB steps separately (gated on ?debug=perf).
    const prof = createLoadProfiler('loadModel');
    prof.mark('loadGLB');

    await this.v['_precompileModelShaders']();
    prof.mark('compileAsync');
    const rootComponentLive = options?.rootComponents
      ? await import('../hmi/scene/rv-root-component-live') : null;

    // The last moment the root is still nobody's: overtaken DURING the compile
    // above, and the two lines below would hand the scene a second model that
    // draws on top of the one the user is actually looking at. That is what put
    // 87 meshes into the scene twice, with parts of the machine invisible.
    abortIfSupersededBeforeAdoption();
    // GLB root is reported deterministically by loadGLB (LoadResult.root) —
    // no diffing scene.children. The `_rvModelRoot` userData tag stays as
    // defence-in-depth so clearModel's tag-sweep can recover from any
    // historic stray that might still be tagged from prior buggy sessions.
    this.v['currentModel'] = result.root;
    this.v['currentModel'].userData._rvModelRoot = true;
    // plan-769 Phase 7 (D23): a replayed tail's moves / removals of placements
    // this file holds — on the still-empty reference nodes, before any plugin
    // (planner adoption) or the core instancer sees them.
    if (options?.baselinePlacements && !isEmptyBaselinePlacementEdits(options.baselinePlacements)) {
      applyBaselinePlacementEdits(result.root, result.registry, options.baselinePlacements);
    }
    // plan-2330 Phase 3a-fix-2 (re-review R2, node-identity 12): the replayed log's
    // scene settings on the main root - before `_applyModelSimStep` initialises the
    // running step from it, and before any plugin reads it.
    if (options?.sceneSettings) {
      for (const [field, value] of Object.entries(options.sceneSettings)) {
        if (value !== undefined) writeSceneSettingField(result.root, field, value);
      }
    }
    if (rootComponentLive && options?.rootComponents) {
      rootComponentLive.applyRootComponentPatchLive(result.root, result.registry, options.rootComponents);
    }
    this.v['_signatureState'] = result.signatureState;
    this.v['_signatureSignerOrganization'] = result.signerOrganization;
    this.v.logicRunState = result.logicGated ? 'gated' : 'active';
    this.v['_deferredLogic'] = result.deferredLogic ? [result.deferredLogic] : [];
    this.v.drives = [];
    // Keep the manager available for geometry/HMI inspection. The central tick
    // gate prevents it from executing until _attachLogicSystems().
    this.v.transportManager = result.transportManager;
    // Bridge end-of-line vanish to snap connectivity: a connected outgoing snap
    // (e.g. a conveyor → rotated turntable) must never let its MUs vanish even
    // when geometry no longer overlaps. Structural snap-registry access keeps the
    // engine free of any snap-plugin dependency; queried lazily so it always sees
    // the current pairings. The asset root is the topmost `_layoutObject`
    // ancestor — exactly the registry `ownerRoot` set at placement time.
    if (this.v.transportManager) {
      type SnapLike = { flow?: string; pairedSnapId?: string; ownerRoot: Object3D };
      type SnapRegLike = {
        getByOwnerRoot(r: Object3D): readonly SnapLike[];
        getById(id: string): SnapLike | undefined;
      };
      this.v.transportManager.isOutputConnected = (surface) => {
        const reg = this.v.getPlugin<RVViewerPlugin & { getRegistry?(): SnapRegLike | undefined }>(
          'snap-point')?.getRegistry?.();
        if (!reg) return false;
        let root: Object3D | null = null;
        for (let cur: Object3D | null = surface.node; cur; cur = cur.parent) {
          if (cur.userData?._layoutObject === true) root = cur;
        }
        if (!root) return false;
        for (const sp of reg.getByOwnerRoot(root)) {
          if (sp.flow !== 'out' || !sp.pairedSnapId) continue;
          const partner = reg.getById(sp.pairedSnapId);
          if (partner && partner.ownerRoot !== root) return true;
        }
        return false;
      };
    }
    this.v['_simTime'] = 0; // Plan 201 (E2): fresh sim clock for the new model
    this.v.blockageBudgets = new BudgetResolver({
      nodeForUnit: id => getDefaultAgvFleet().get(id)?.node
        ?? result.registry.getNode(id.replace(/^des:/, '').replace(/:(surface|sink)$/, '')),
      budgetNodes: () => {
        const nodes: Object3D[] = [];
        this.v.scene.traverse(node => { if (node.userData.realvirtual?.BlockageBudget) nodes.push(node); });
        return nodes;
      },
      readSignal: (ref, node) => {
        const resolved = result.registry.resolve(ref as Parameters<typeof result.registry.resolve>[0], undefined, node as Object3D);
        return resolved?.signalAddress ? result.signalStore.getBoolByPath(resolved.signalAddress) : false;
      },
      writeSignal: (ref, node, value, now) => {
        const resolved = result.registry.resolve(ref as Parameters<typeof result.registry.resolve>[0], undefined, node as Object3D);
        if (resolved?.signalAddress) result.signalStore.setByPath(resolved.signalAddress, value, now,
          { writerId: 'diagnostics:blockage', writerKind: 'component' });
      },
    });
    this.v['_progressWiring'] = new ProgressWiring({
      onSample: () => this.v.blockageWatch.sample(),
      expectFlow: this.v.blockageBudgets.expectFlow,
      authority: () => getDefaultMovementAuthority(this.v['_kernel']?.mode === 'des' ? 'des' : 'continuous'),
      clock: { now: () => this.v.simTime },
      fleet: { all: () => getDefaultAgvFleet().all() },
      transport: result.transportManager,
      running: () => this.v.logicRunState === 'active',
    });
    this.v['_progressWiring'].waitRegistry.addSource(behaviorWaitSource(this.v, () => this.v['_kernel']?.mode ?? 'continuous'));
    this.v.statisticsManager.clear(); // Plan 201: drop prior model's registrations (components re-register on bind)
    // Plan 194 P1: invalidate the unified kernel so it rebuilds against the new
    // transportManager on the next tick.
    this.v['_kernel'] = null;
    this.v.signalStore = result.signalStore;
    if (isFollowerBoot()) {
      this.v.signalStore.setWriteGate(followerWriteGate);
    }
    this.v.followerMode?.reassert();
    // DES temporarily leases the clock and restores this continuous domain on release.
    this.v.signalStore.useScenarioFaultClock(() => this.v['_simTime']);
    // MachiningVolume reads SignalSpindleOn/SignalReset and writes
    // SignalMachiningActive through this host (plan-405 §2.5).
    this.v.machiningManager.setSignalHost(result.signalStore);
    this.v.signalStore.signalWriteGate = this._signalWriteGate;
    // plan-394: (re)wire the collision manager to THIS model — its signals and
    // its MU spawn/remove stream. Reporting goes through the live card store;
    // there is no modal round-trip anymore. plan-781 F21: the MU stream always
    // goes through the slot (it buffers role-carrying MUs and activates the
    // feature); the rest only when the feature is active — a later activation
    // wires the model in `installCollisionManager`.
    if (result.transportManager) result.transportManager.muLifecycleHook = this.v['_collisionSlot'];
    this.v['_wireCollisionModel'](this.v.signalStore, result.transportManager ?? null);
    // plan-2022: (re)wire the drop detection to THIS model. The transport
    // manager is both the tick host and the source of the two facts the stage
    // needs — the vertical reach a surface may bridge, and the GripTargets.
    this.v.dropManager.attachSignals(this.v.signalStore);
    // The support-ray host is wired below, right after `raycastManager` is created: it is
    // still null (or the previous model's, already disposed) at this point.
    if (result.transportManager) {
      this.v.dropManager.setTransportHost(result.transportManager);
      result.transportManager.dropHook = this.v.dropManager;
    }
    this.v.playback = null;
    this.v['replayRecordings'] = [];
    this.v.logicEngine = null;
    this.v.registry = result.registry;
    // Collect robot IK paths (replay engine) from the registry for per-frame ticking.
    this.v.ikPaths = [];
    this.v.groups = result.groups;
    this.v.suppressGround('model', resolveSuppressGround(
      { SuppressGround: getSceneSettings(result.root)?.SuppressGround }, result.renderHints?.suppressGround === true,
    ));
    if (this.v.logicRunState === 'active') {
      this.v['_attachLogicSystems'](result);
      // plan-516: sim start of the pre-placed MUs the loader classified.
      this.v['_activatePreplacedMUs']();
    }

    // Wire the source-floor-marker visibility flag (plan-181) — applies the
    // persisted value to all freshly-loaded Sources AND subscribes to future
    // settings-panel toggles. Idempotent across re-loads.
    this.v['_installSourceMarkersBinding']();

    // Wire the end-of-line vanish-MUs flag onto the fresh transport manager
    // (applies the persisted value + subscribes to toolbar toggles).
    this.v['_installVanishMUsBinding']();

    // Component event dispatcher — routes viewer events (object-hover, object-clicked,
    // selection-changed) to per-component onHover/onClick/onSelect callbacks.
    // Must be created after registry is available.
    if (this.v.componentEventDispatcher) {
      this.v.componentEventDispatcher.dispose();
    }
    this.v.componentEventDispatcher = new ComponentEventDispatcher(this.v, result.registry);

    // Build auto-filter groups from component capabilities
    this.v.autoFilters = new AutoFilterRegistry();
    this.v.autoFilters.build(result.registry);

    // Selection manager — init after registry is available
    this.v.selectionManager.init(this.v);

    // Register core "Focus" + "Isolate" context menu items (available for all nodes)
    this.v.contextMenu.register({
      pluginId: '_core',
      items: [
        {
          id: '_core.focus',
          label: 'Focus',
          order: 1,
          shortcut: 'F',
          action: (target) => {
            this.v.fitToNodes([target.node]);
            this.v.selectionManager.select(target.path);
          },
        },
        {
          id: '_core.isolate',
          label: () => (this.v['_selectionIsolateActive'] ? 'Exit Isolate' : 'Isolate'),
          order: 2,
          // Editor mode has its own selection-centric menu — hide Isolate there
          condition: () => this.v.modes.activeMode !== 'editor',
          action: (target) => {
            if (this.v['_selectionIsolateActive']) {
              this.v.exitIsolate();
              return;
            }
            // If the right-clicked node is part of the current selection, isolate
            // the whole selection; otherwise isolate just that node (and select it).
            const snap = this.v.selectionManager.getSnapshot();
            let roots: Object3D[] = [];
            if (snap.selectedPaths.includes(target.path) && this.v.registry) {
              for (const p of snap.selectedPaths) {
                const n = this.v.registry.getNode(p);
                if (n) roots.push(n);
              }
            } else {
              roots = [target.node];
              this.v.selectionManager.select(target.path);
            }
            this.v.isolateNodes(roots);
          },
        },
      ],
    });

    // Register filter subscribers from capabilities registry
    for (const [type, caps] of getRegisteredCapabilities()) {
      if (caps.ui.filter) {
        registerFilterSubscriber({ id: type, label: caps.ui.filter, componentType: type });
      }
    }

    // Unified raycast manager with grouped BVH. Pass a getter (not the
    // current camera reference) so the raycaster always uses the active
    // camera even after a perspective ↔ orthographic swap. A captured
    // reference would go stale at the moment of the swap and produce
    // wrong rays in the new projection mode.
    this.v.raycastManager = new RaycastManager(
      this.v.renderer, () => this.v.camera, this.v.scene,
      result.registry, this.v.highlighter, this.v,
    );
    this.v['_pickMetrics'].reset();
    this.v.raycastManager.setMetrics(this.v['_pickMetrics']);
    // The manager is rebuilt per model load — carry the wireframe pick rule over.
    this.v.raycastManager.setWirePickMode(this.v['_wireframeApplied']);
    // plan-529: the linked-label pointer cursor survives a part un-hover.
    this.v.raycastManager.cursorOverride = () => handMoveCursor(this.v.renderer.domElement, this.v.webLabelManager.hoveringLink ? 'pointer' : null);
    // plan-2215 2.6: no hover / pointer pick while a render strategy draws other cameras.
    this.v.raycastManager.pickBlocked = () => this.v.pointerPickBlocked;
    // Baked placements and the baked model pick through their chunk meshes, with
    // realvirtual's own pick structure as the narrow phase (plan-756). Coexists
    // with the editor instance backend: it answers only for registry meshes and
    // passes everything else through.
    this.v['_pickBackend'] = new PickBackend(this.v.bakeRegistry);
    this.v.raycastManager.addBackend(this.v['_pickBackend']);
    // plan-2022: the unsupported-part detection casts its support ray through this manager.
    this.v.dropManager.setProbeHost(this.v.raycastManager);
    if (!this.v['_pickBackend'].usesStructure) {
      console.warn('[RVViewer] pick structure OFF (rv-webviewer-pick-structure = 0): baked chunks are picked by the linear segment walk');
    }
    // EnergyChain rigs are excluded from the pick BVH by contract (a SkinnedMesh
    // never enters it), so their invisible envelope hulls are the ONLY way they
    // become clickable. The raycast manager only exists from here on.
    this.v.energyChainManager.setRaycastHost(this.v.raycastManager);

    // Install central isolation gate — single invariant across all isolate
    // providers (GroupRegistry, AutoFilterRegistry, external/plugin isolates).
    // Stacks atop any plugin-specific allow filter.
    this.v.raycastManager.setIsolationGate((node) => {
      if (this.v.groups?.isIsolateActive && this.v.groups.restrictsPicking && !this.v.groups.isInIsolatedSubtree(node)) return false;
      if (this.v.autoFilters?.isIsolateActive && !this.v.autoFilters.isInIsolatedSubtree(node)) return false;
      return true;
    });

    // Pick geometry (plan-753 Phase 4): MU pools are the manager's own
    // instanced targets on every load; the model itself picks either through
    // the chunk pick structures of the bake (PickBackend above) or — when the
    // load did not bake — through the per-mesh instance pick index.
    this.v.raycastManager.setInstancedMeshes(this.v['_collectInstancedMeshes']());
    if (result.bakedAsset) {
      // Baked load: a node's segment interval highlights through `chunk-outline` /
      // `chunk-overlay`; keep meshes run on the source meshes.
      this.v['_instancePickIndex'] = null;
      debug('loader', `[LoaderBake] ${result.bakedAsset.chunks.length} chunks, ${result.bakedAsset.keep.length} keep, `
        + `${result.bakedAsset.triangles} triangles`);
    } else {
      // Authoring load (preserveHierarchy) or a document that draws nothing —
      // there is no other unbaked load (plan-757 Phase 3; a failed bake is a
      // load error): install the two-level instance pick backend. Real meshes ARE
      // the pick geometry (per-mesh local BVHs from the async build below are
      // the narrow phase); membership is maintained incrementally by the
      // asset-op executors, so NO full rebuild exists. Highlights run on real
      // meshes (OutlinePass / overlay pairs).
      const index = new InstancePickIndex(result.registry);
      index.addSubtree(result.root);
      this.v['_instancePickIndex'] = index;
      this.v.raycastManager.setBackend(index);
      debug('loader', `[InstancePickIndex] editor pick backend: ${index.size} meshes`);
    }

    // Gizmos created during loadGLB (e.g. WebSensor outlines) were instantiated
    // before raycastManager existed. Register them AFTER the target list is
    // installed so they survive the rebuild `setInstancedMeshes` triggers.
    this.v.gizmoManager.refreshAuxRaycastTargets();
    // Same for the WebLabel visuals (pick targets of their node): their
    // registration ran against the PREVIOUS raycast manager, or none at all.
    this.v.webLabelManager.refreshPickTargets();

    // Async BVH build (plan-240): loadGLB deferred the per-mesh BVH
    // construction of Phase 13. Baked chunks are NOT part of it — they carry
    // their own pick structure and are skipped (plan-756). Kick off ONE
    // sequential background build;
    // `model-loaded` below does NOT wait for it — until completion, per-mesh
    // raycasts (collision, transport, instance pick) run through the native
    // three.js fallback.
    this.v['_startAsyncBvhBuild'](result);

    // Enable hover for EVERY pickable type (plan-753 §2.3): `pick:'select'` /
    // `pick:'action'` IS the declaration that the type is hoverable, so the
    // old separate `hoverEnabledByDefault` opt-in — which silently rejected
    // hits on types that forgot to set it — no longer exists. The gate is
    // snapshotted here, at model load; `setExclusiveHoverMode` narrows it.
    for (const type of getPickableTypes()) {
      this.v.raycastManager.enableHoverType(type, true);
    }
    const pl = result.pipelineNodes;

    // Tank fill visualization (3D liquid level)
    if (pl.tanks.length > 0) {
      this.v.tankFillManager = new TankFillManager(pl.tanks, this.v.renderer as unknown as { localClippingEnabled?: boolean });
      // QUICKFIX demo 2026-12-18: spawned MU copies of a vessel get their own fill (MU data `fill`).
      this.v.tankFillManager.attachMuLifecycle(result.transportManager?.muLifecycleScope, this.v);
      if (this.v.tankFillManager.update()) {
        this.v['_renderDirty'] = true;
      }
    }

    // Pipe flow visualization (animated rings)
    if (pl.pipes.length > 0) {
      this.v.pipeFlowManager = new PipeFlowManager(pl.pipes, this.v.isWebGPU);
      this.v.pipeFlowManager.setFlowSignalSource(result.signalStore, result.registry); // QUICKFIX demo 2026-12-18 (opt-in flowSignal)
    }

    // Resize ground plane to fit model bounds + margin
    const center = new Vector3();
    const size = new Vector3();
    if (result.boundingBox.isEmpty()) {
      // Empty / mesh-less GLB (e.g. the synthesized empty scene from
      // empty-glb.ts). Box3.getCenter/getSize on an empty box returns
      // ±Infinity, which would put the camera + orbit target at infinity
      // and lock OrbitControls. Synthesize a 15 m playground bbox so the
      // ground fade and camera framing land at a workable scale for an
      // empty workspace (drives the ground size below via FLOOR_FADE_*
      // and the initial camera distance further down).
      center.set(0, 0, 0);
      size.set(15, 1, 15);
    } else {
      result.boundingBox.getCenter(center);
      result.boundingBox.getSize(size);
    }

    // Plain model load: fit the floor exactly to the model footprint (no
    // authoring minimum) so existing demo-scene framing is unchanged.
    this.v['_updateGroundPlane'](center, Math.max(size.x, size.z));

    // Fit camera to model

    const maxDim = Math.max(size.x, size.y, size.z);
    // For an empty base (synthesized 15 m playground bbox above) the user
    // is authoring at workspace scale — frame the camera close to a 5 m
    // working area so the initial view matches what the user is about to
    // build, not the full 15 m ground extent. Shadow / sun fit below still
    // uses `maxDim` so coverage extends across the whole ground.
    const cameraFitDim = result.boundingBox.isEmpty() ? 5 : maxDim;
    const dist = this.v['_cameraManager'].fitDistance(cameraFitDim, 1.5);

    this.v.camera.position.set(center.x + dist * 0.7, center.y + dist * 0.5, center.z + dist * 0.7);
    this.v.controls.target.copy(center);
    this.v.controls.update();

    // Fit directional light shadow camera to model (scale-derived, plan-515
    // F10; refitted on every later SceneScale change — placements, moving
    // content — through _onSceneScaleChanged).
    this.v['_fitShadowCameraToScale'](center, maxDim);

    // --- Auto-load model sidecar settings (first visit only) ---
    // --- Load and merge model-specific plugin configuration ---
    const [modelJsonConfig, glbConfig] = await Promise.all([
      options?.selfContained ? Promise.resolve({} as ModelConfig) : loadModelJsonConfig(url).catch(() => ({} as ModelConfig)),
      Promise.resolve(extractGlbPluginConfig(this.v.scene)),
      options?.selfContained ? Promise.resolve({}) : loadModelSettingsConfig(url),
    ]);
    // From here on the root IS tagged, so a newer load's clearModel sweep has
    // already taken it away — nothing left to dispose, only writes to stop.
    abortIfSuperseded();
    const settingsConfig: ModelConfig = {};
    const appConfig = getAppConfig();
    if (appConfig.plugins) settingsConfig.plugins = appConfig.plugins;
    if (appConfig.pluginConfig) settingsConfig.pluginConfig = appConfig.pluginConfig;

    result.modelConfig = mergeModelConfig(modelJsonConfig, glbConfig, settingsConfig);

    // Note: Project/model plugin loading (tryPreloadPlugin, modelPluginManager.onModelLoading)
    // was moved to the pre-load phase BEFORE loadGLB() so plugins can register capabilities
    // before BVH construction. See top of loadModel().

    // plan-2327 F6: the load's script trust travels on the result the plugins
    // receive — set here, BEFORE onModelLoaded (provenance is adopted only
    // after it). Written on every load, so nothing carries over.
    if (options?.scriptTrust === 'share-main') result.scriptTrust = 'share-main';
    else delete result.scriptTrust;

    // Plugin lifecycle: onModelLoaded (before event, with error isolation)
    // Activation mode depends on whether rv_plugins is declared anywhere.
    this.v['_lastLoadResult'] = result;
    this._publishingModelResult = result;

    // Mode-scoped plugins outside the active mode (including the null "no mode"
    // boot window BEFORE main.ts applies the workspace mode) must not receive
    // onModelLoaded. Selective rv_plugins eligibility is enforced before a
    // plugin is recorded as having missed the lifecycle callback.
    // plan-2330 Phase 3a: the main model's step, before any plugin sees the model
    // (onModelLoaded may read `loop.fixedTimeStep`). Placements never decide it.
    this.v['_applyModelSimStep']();
    await this.v['_notifyPluginsModelLoaded'](result);
    abortIfSuperseded();
    // Deferred placements nobody claimed in `onModelLoaded` (no planner):
    // the core materialises them — one bake per asset, smaller assets first.
    // Fire-and-forget; `placements.whenMaterialized()` is the join point.
    // plan-780 R2: every entry captures THIS document's scope at queue time.
    this.v.placements.materializeDeferred(collectDeferredPlacements(result.root, this._currentModelScope));

    // Re-evaluate _physicsPluginActive — plugins may have changed handlesTransport in onModelLoaded
    this.v['_recomputePhysicsPluginActive']();
    prof.mark('onModelLoaded-plugins');

    // Ensure first frame renders fully (shadows + scene)
    this.v['_shadowsDirty'] = true;
    this.v['_renderDirty'] = true;

    // reverse-ref index is built lazily on first PropertyInspector access
    // (NodeRegistry.getReferencesTo), keeping it off the model-load critical path.

    logInfo(`Model loaded: ${this.v.drives.length} drives, ${this.v.signalStore?.size ?? 0} signals`);
    // Overlay-visibility (plan-250): mark categories present based on scene
    // content so the Display panel only lists what actually exists. Cleared
    // centrally in clearModel via reset. GizmoManager-backed categories
    // (status/signals/…) register themselves per handle; these are the
    // own-geometry producers that don't go through the GizmoManager.
    registerOverlayProducer('highlights'); // hover/selection highlight — any model
    this.v.highlighter?.resyncOverlayProducers?.(); // its 'selection-outline' (HMI/DES profiles)
    if (this.v.drives.length > 0) registerOverlayProducer('gizmos'); // drive-axis gizmo
    if ((this.v.transportManager?.sources.length ?? 0) > 0) registerOverlayProducer('markers'); // source markers
    // plan-423 F6: adopt the load's provenance now that it has actually
    // arrived. Generation-guarded — a load overtaken by a newer one must not
    // publish its own origin over the model the user is now looking at.
    abortIfSuperseded();
    if (this.v['_loadGeneration'] === loadGeneration && this.documentOpenId === documentGeneration) {
      this.v['_setModelProvenance'](provenance);
      this._publishingModelResult = null;
    }
    abortIfSuperseded();
    this.v.emit('model-loaded', { result });
    abortIfSuperseded();
    // Every deferred placement of this load is queued by now (planner in
    // `onModelLoaded`, the core right above): the instancer owes exactly one
    // `placements-materialized` from here — at once for a document without any.
    this.v.placements.sealLoad();
    this.v['_publishSignatureUiState']();
    this.v.emit('signature-state-changed', {
      signatureState: this.v['_signatureState'],
      logicRunState: this.v.logicRunState,
    });
    if (this.v.logicRunState === 'active') {
      this.v.emit('model-logic-activated', { result });
    }
    // Plugins and model-loaded listeners re-bind model materials after the first
    // pre-compile (section clipping planes, toon conversion) — each such binding is
    // a new program variant. Link those in parallel as well, before the model's first
    // frame draws; programs that are already linked are reused, not rebuilt.
    await this.v['_precompileModelShaders']();
    prof.mark('compileAfterPlugins');
    // Wait for any deferred async loading work registered by subsystems
    // and plugins (env-map IBL, deferred asset prefetch, …) so the caller's
    // `await viewer.loadModel(...)` only resolves once the scene is fully
    // ready to be revealed.
    await this.v.whenLoadingIdle();
    // Last window: a load started during the drain owns the scene now, so this
    // result no longer describes what is on screen — do not hand it back as if
    // it did (plan-442 F3).
    abortIfSuperseded();
    prof.mark('whenLoadingIdle');
    prof.report();
    return result;
  }
  _startAsyncBvhBuild(result: LoadResult): void {
    const generation = this.v['_loadGeneration'];
    const root = result.root;
    // Recreated from the hierarchy flags on every load (including Descend,
    // Back and reopen). Capture before the frame wait: authored buffers must
    // stay attached for editing and saving throughout the initial build too.
    const authoring = this._currentModelSource?.authoring === true;
    // Instance-pick loads raycast the per-mesh geometries through the native
    // O(triangles) fallback until the async build lands — surface that window
    // in DevTools as the pending count (upper bound — shared geometries dedup
    // inside computeBVHAsync). A baked load has nothing pending: its chunk pick
    // structures existed before the scene was shown (plan-756 F1).
    this.v['_pickMetrics'].setBvhPending(this.v['_instancePickIndex'] ? this.v['_instancePickIndex'].size : 0);

    const run = (async () => {
      try {
        // Two rAFs ≈ one rendered frame with the new model — visible meshes
        // have their attribute buffers on the GPU before any worker transfer.
        if (typeof requestAnimationFrame !== 'undefined') {
          await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        }
        if (this.v['_loadGeneration'] !== generation) return;

        this.v['_bvhPort'] ??= createBVHPort();
        const completed = await computeBVHAsync(root, this.v['_bvhPort'], {
          shouldAbort: () => this.v['_loadGeneration'] !== generation,
          transferable: authoring ? false : undefined,
        });
        if (!completed || this.v['_loadGeneration'] !== generation) return;

        this.v['_pickMetrics'].setBvhPending(0);
        // plan-781: collision no longer waits for these trees — its bodies read
        // the pick structure the bake already built, so nothing is invalidated here.
        this.v['_renderDirty'] = true;
        this.v.emit('raycast-ready', undefined);
      } catch (e) {
        console.warn('[viewer] async BVH build failed:', e);
      }
    })();
    this._bvhBuildRun = run;
    void run.finally(() => { if (this._bvhBuildRun === run) this._bvhBuildRun = null; });
  }
  async whenBvhIdle(timeoutMs = 30_000): Promise<void> {
    const idle = (async () => {
      if (this._bvhBuildRun) await this._bvhBuildRun;
      await this.v['_bvhPort']?.whenIdle?.();
    })();
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([idle, new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); })]);
    if (timer) clearTimeout(timer);
  }
  checkSingleModelRoot(context: string): number {
    return countModelRoots(this.v.scene, context);
  }
  auditReferences(): ReferenceAuditResult | null {
    this.schemaAudit.schedule();
    this.v['_cancelReferenceAudit']();
    if (!this.v.registry || !this.v['currentModel']) {
      this._lastReferenceAudit = null;
      clearReferenceAuditProblems();
      return null;
    }
    let result: ReferenceAuditResult;
    try {
      result = auditReferences(this.v.registry);
    } catch (e) {
      // An audit must never take a load or an edit down with it.
      console.warn('[viewer] reference audit failed:', e);
      return null;
    }
    this._lastReferenceAudit = result;
    ensureReferenceStoreAddressCommandsRegistered();
    reportReferenceAudit(result.findings);
    // plan-774 F7: a Kinematic of the open document whose group reaches into
    // placed content (the placements merge their groups in by name) — same
    // triggers as the reference audit: load, every placement settle, structural edits.
    try {
      reportKinematicMembersInPlacedContent(auditKinematicGroupsInPlacedContent(this.v.registry, this.v.groups));
    } catch (e) {
      console.warn('[viewer] kinematic placed-content audit failed:', e);
    }
    return result;
  }
  get lastReferenceAudit(): ReferenceAuditResult | null {
    return this._lastReferenceAudit;
  }
  flushReferenceAudit(): ReferenceAuditResult | null {
    return this._referenceAuditTimer !== null ? this.v.auditReferences() : null;
  }
  _scheduleReferenceAudit(): void {
    this.schemaAudit.schedule();
    if (this._referenceAuditTimer !== null) return;
    this._referenceAuditTimer = setTimeout(() => {
      this._referenceAuditTimer = null;
      this.v.auditReferences();
    }, 0);
  }
  _cancelReferenceAudit(): void {
    if (this._referenceAuditTimer === null) return;
    clearTimeout(this._referenceAuditTimer);
    this._referenceAuditTimer = null;
  }
  _installReferenceAudit(): void {
    this.v.on('model-loaded', () => { this.v.auditReferences(); });
    this.v.on('placements-materialized', (info) => {
      if (!info.aborted) this.v.auditReferences();
    });
    const onLayoutContent = (): void => {
      this.schemaAudit.schedule();
      if (this.v.placements.state === 'materializing') return;
      this.v['_scheduleReferenceAudit']();
    };
    this.v.on('layout-content-added', onLayoutContent);
    this.v.on('layout-content-removed', onLayoutContent);
    this.v.on('editor-structure-changed', () => this.v['_scheduleReferenceAudit']());
    this.v.on('component-field-changed', (e) => {
      this.schemaAudit.schedule(e.componentType);
      const node = this.v.registry?.getNode(e.nodePath);
      const extras = node?.userData?.realvirtual as Record<string, unknown> | undefined;
      // Also when the field held a FINDING before (a path cleared to empty is no
      // reference any more, and its entry must still go).
      const hadFinding = this._lastReferenceAudit?.findings.some(
        (f) => f.referrerPath === e.nodePath && f.componentType === e.componentType && f.field === e.fieldName,
      ) ?? false;
      if (hadFinding || fieldHoldsReference(extras, e.componentType, e.fieldName)) this.v['_scheduleReferenceAudit']();
    });
    this.v.on('model-cleared', () => {
      this.schemaAudit.clear();
      this.v['_cancelReferenceAudit']();
      this._lastReferenceAudit = null;
    });
  }
  _modelRootsOnScene(): Set<Object3D> {
    return modelRootsOnScene(this.v.scene, this.v['currentModel']);
  }
  /**
   * Take a model root out of the scene wherever it hangs. The root is a direct child of the scene, except
   * while an AR session holds the scene content in its placement group (webxr plugin): `scene.remove` would
   * then do nothing and a disposed root would stay in the graph.
   */
  private detachFromScene(root: Object3D): void {
    if (root.parent === this.v.scene || !root.parent) this.v.scene.remove(root);
    else root.removeFromParent();
  }
  clearModel(opts?: { keepBaked?: boolean; holdKept?: boolean }): void {
    this.v.followerMode?.clearModel();
    if (!opts && this.v.modes.lockSource !== 'deployment') this.v.modes.unlock();
    // A real close (no load follows): the document's app profile ends. A load's own clear passes opts.
    if (!opts) this.v.modelPluginManager?.releaseAppProfile();
    if (!opts) closeNativeOpening(this.documentOpenId);
    this.schemaAudit.clear();
    this._publishingModelResult = null;
    cancelScriptCodeConsent(this.v['_attachConsentScope']);
    cancelScriptCodeConsent(this.v);
    this.v['_attachConsentScope'] = {};
    clearBehaviorWaitSources(this.v);
    this.v.blockageWatch.reset();
    clearBlockageProblems();
    clearCollisionDeriveProblems();
    clearWebSoundEventProblems();
    clearTextureScrollProblems();
    clearStartLayoutProblems();
    clearSimStepProblems();
    // Placement adoption can report frames without an onModelLoaded delivery;
    // model teardown must clear them even when that plugin's hook is skipped.
    clearPlannerFrameProblems();
    clearProblemsWhere((p) => /^(consent-required$|signal-comment-address$|signal-scope-changed$|placement-signal-scoped$|blueprint|parametric-(gen|mat|native|port-|runtime-unknown$)|sim-realtime-|external-axis|ik-path-external-axis)/.test(p.code));
    this.v.suppressGround('model', false);
    this.v['_progressWiring']?.dispose();
    this.v['_progressWiring'] = null;
    this.v.blockageBudgets = null;
    // plan-537 F2b: a model change ends a running video capture (the engine
    // checks this reason between frames and restores the viewer).
    if (this.v['_capture'] && !this.v['_capture'].abortReason) this.v['_capture'].abortReason = 'the model was changed during the capture';
    this.v.ribbonEditorPreview.onModelCleared();
    // Load-generation guard (plan-240 F9) — abort any BVH build still running
    // against the model being torn down (its geometries get disposed below).
    this.v['_loadGeneration']++;
    // plan-774: an overtaken load waiting on its shader precompile must reach
    // its abort check — the compile can never finish once its materials go.
    if (this._compileReleases.size > 0) {
      const releases = [...this._compileReleases];
      this._compileReleases.clear();
      for (const r of releases) r();
    }
    // plan-769 Phase 6: the old load's `whenModelLogicBuilt()` must not dangle —
    // released without its steps (callers guard with their own generation).
    const logicWaiter = this.v['_mainLogicWaiter'];
    this.v['_mainLogicWaiter'] = null;
    logicWaiter?.resolve();
    this.v.logicRunState = 'active';
    this.v['_signatureState'] = 'none';
    this.v['_signatureModelName'] = '';
    this.v['_signatureSignerOrganization'] = undefined;
    this.v['_deferredLogic'].length = 0;
    this.v['_heldPlacementLogicRoots'].length = 0;
    clearLogicGatedProblems();
    // plan-757 F9 / §2.6: per-document, like the gated-logic entries.
    clearOverrideOrphanedProblems();
    clearPluginClaimProblems();
    // plan-2016 Codex review: the Unity layer table belongs to the scene — the
    // next model registers its own (rv-layers.ts), masks rebuild by revision.
    resetLayerNames();
    // plan-757 Phase 2: refused nested references, the placement cap and
    // failed placement registrations are per-document as well.
    clearNestedReferenceProblems();
    clearProblemsOfCode('parametric-variant-budget'); // refused parametric variants (rv-variant-budget-problems)
    // plan-757 Phase 3 commit A: a failed bake is a load error of the document
    // that failed; the next load starts with a clean slate.
    clearBakeFailedProblems();
    // A test copy the editor could not leave is replaced by whatever loads next.
    clearEditorTestRestoreProblems();
    clearUndoRecomposeProblems();
    // plan-610 F9: the reference audit is about the document being dropped.
    this.v['_cancelReferenceAudit']();
    clearReferenceAuditProblems();
    // plan-769 Phase 0a (F16): instruction targets are checked per model — the
    // previous model's misses must not survive the switch.
    clearUnresolvedInstructionTargetProblems();
    // plan-769 Phase 1a (F4): the migration findings belong to the dropped document,
    // and a reference still waiting for one of its placements never resolves (F13).
    clearReferenceMigrationProblems();
    // The robot-IK diagnosis describes the rigs of the document being dropped —
    // a robot of the previous model must not keep an entry next to the next one.
    clearIkProblems();
    clearMotionConfigurationProblems();
    clearGeometryRecipeProblems();
    clearProblemsOfCode('macro-replay-ik-configuration-changed');
    clearProblemsOfCode('signal-text-truncated');
    clearProblemsOfCode('signal-text-invalid-seed');
    // plan-673 Phase 4: the physics document's findings, the axis-role audit
    // and the live overload / slip reports all describe the model being
    // dropped - and the next load has to re-audit, not inherit.
    this.v.axisDiagnostics.clear();
    clearMjcfProblems();
    this.v.registry?.dropPendingRefs('unloaded');
    this.v['_lastBakeClaims'] = [];
    resetSignatureUiState();
    // plan-423 F6: nothing foreign is on screen once the model is gone. Doing
    // it HERE covers the failure path too — every load calls clearModel() first
    // and only republishes at the end, so a load that throws cannot leave the
    // previous model's trust record advertised for a scene that is no longer there.
    this.v['_setModelProvenance'](LOCAL_PROVENANCE);

    // plan-516 F4: hand every pre-placed MU (a sink may have detached it, a grip
    // may hold it, it may ride on a spawned carrier) back to the model tree on
    // its authored pose BEFORE anything is released — the model sweep below
    // must find and free it, and nothing may activate it again.
    this.v.transportManager?.restorePreplaced(false);

    // plan-2212 review #2: the open DES run is archived while every plugin
    // still holds its state (Model-Scripts and their KPI rows) - the kernel
    // dispose below would archive it only after the plugins cleared them.
    this.v['_kernel']?.archiveActiveRun();
    // contract-plugins rule 4: close the menu and end selection while the model
    // is intact. Synchronous listeners must run before plugins release their
    // resources, so nothing rebuilds for the dropped model after onModelCleared.
    this.v.contextMenu.close();
    this.v.selectionManager.clear();
    // Plugin lifecycle: clear exactly the plugins that received this model,
    // including plugins disabled since their onModelLoaded delivery.
    this.v['_notifyPluginsModelCleared']();
    const seen = new Set<unknown>();
    // Sweeping every model root on the scene (not only currentModel) ensures
    // we never end up with two scenes drawing simultaneously.

    // Toon mode swaps every mesh's material to a MeshToonMaterial. Restore the
    // original PBR materials BEFORE disposal so the MeshStandardMaterial-typed
    // teardown below frees them + their textures. Keeps toon active — the next
    // load re-converts via the `model-loaded` subscription.

    const modelRootsToClear = this.v['_modelRootsOnScene']();
    this.v['_press']?.teardown(); // E19: release held buttons while their writers exist.
    if (this.v['_toon'].isActive) this.v['_toon'].onModelClearing(modelRootsToClear);
    disposeModelSwitchComponents(this.v.registry, modelRootsToClear, seen);
    // Placement bakes are DOCUMENT-scoped (plan-752 S1 / plan-753 F11): abandon
    // the materialisation queue, release core-owned instances, retire the bakes
    // — or keep them for the next load (plan-774 F6, the authoring join).
    // Every instance placed in the dropped model roots is released by this
    // call, host-registered ones (the planner's records) included: keep means
    // the ASSETS, never the instances of the previous document.
    this.v.transparency.manager?.clear();
    this.v.placements.clearDocument({
      keepBaked: opts?.keepBaked === true,
      holdKept: opts?.holdKept === true,
      documentRoots: modelRootsToClear,
    });

    // Safety net: clear all dynamic UI contexts, preserve initial ones from
    // config. The active workspace-mode context (plan-198) is app-level state
    // that MUST survive a model switch — otherwise the mode-gated UI (planner
    // panel/tools, DES panel) disappears when loading another scene. Keep it.
    const initialCtxs = getAppConfig().ui?.initialContexts;
    const keepCtxs = Array.isArray(initialCtxs) ? [...initialCtxs] : [];
    if (this.v.modes.activeMode) keepCtxs.push(modeContext(this.v.modes.activeMode));
    if (isContextActive(RECEIVER_CONTEXT)) keepCtxs.push(RECEIVER_CONTEXT);
    resetDynamicContexts(keepCtxs);

    // Release the main instance now. Retire its bake after component owners
    // restore their original materials and the subtree skips shared keep geometry.
    const bakeInstance = this.v['_lastLoadResult']?.bakeInstance;
    if (bakeInstance) this.v.bakeRegistry.release(bakeInstance);
    const bakedAsset = this.v['_lastLoadResult']?.bakedAsset;
    this.v['_lastLoadResult'] = null;
    this._mainDocumentLoadUrl = null;
    this.v['_missedModelLoad'].clear();

    this.v.selectionManager.dispose();

    if (this.v.raycastManager) {
      this.v.energyChainManager.setRaycastHost(null);
      this.v.dropManager.setProbeHost(null);
      this.v.raycastManager.dispose();
      this.v.raycastManager = null;
    }
    this.v['_instancePickIndex']?.clear();
    this.v['_instancePickIndex'] = null;
    // plan-766 F9: the editor arenas die with the model (source layers back,
    // arena-owned GPU resources freed, scene sink released).
    this.v.editorArena?.dispose();
    this.v.editorArena = null;

    // Drop the source-markers subscription before nulling out the transport
    // manager — otherwise future settings-store toggles would try to iterate
    // a stale source list.
    this.v['_sourceMarkersUnsub']?.();
    this.v['_sourceMarkersUnsub'] = null;
    this.v['_vanishMUsUnsub']?.();
    this.v['_vanishMUsUnsub'] = null;

    // plan-647 R3-1: tear the kernel down FIRST — a running DES FastForward
    // drain continues after its `yieldToBrowser()` and would keep driving the
    // old model (its own DES-manager queue is not part of the traffic
    // registries). `dispose()` cancels it synchronously, before anything below
    // tears the scene apart. The behaviour teardown that `model-cleared`
    // triggers later is no double teardown: the runners' dispose does not
    // unbind behaviours.
    this.v['_kernel']?.dispose();

    // IMPORTANT: Reset transport manager BEFORE scene traverse to remove
    // active MU nodes from scene tree. MU clones share geometry by reference
    // with templates — disposing geometry during traverse would corrupt shared buffers.
    // Model unload also disposes Sources: release their viewer subscriptions
    // and ghost/edge overlays before the generic geometry teardown below.
    if (this.v.transportManager) {
      this.v.transportManager.reset(true, seen);
      this.v.transportManager = null;
    }
    this.v.statisticsManager.clear(); // Plan 201: drop all component stats registrations
    // Plan 194 P1: drop the unified kernel with the model it was built against.
    this.v['_kernel'] = null;

    // plan-394 F12: drop the collision registry, highlight, signals and any
    // published cards BEFORE the geometry teardown (and what the slot buffered).
    this.v['_collisionManager']?.clear();
    this.v['_collisionSlot'].clear();
    // plan-2022: same timing and the same reason for the drop detection.
    this.v.dropManager.clear();
    // plan-427: drop every re-apply slot BEFORE the components behind them are
    // torn down, so a later reset/reconnect can never call a setter that closes
    // over a disposed instance.
    this.v.signalReapply.clear();
    clearModelSwitchManagers(this.v, seen);
    for (const drive of this.v.drives) disposeComponentOnce(drive, seen);

    // QUICKFIX demo 2026-12-18 (M-04): the fill/flow managers restore hull materials and dispose
    // their own overlays BEFORE the subtree disposal, so nothing is disposed twice or restored late.
    if (this.v.tankFillManager) {
      this.v.tankFillManager.dispose();
      this.v.tankFillManager = null;
    }
    if (this.v.pipeFlowManager) {
      this.v.pipeFlowManager.dispose();
      this.v.pipeFlowManager = null;
    }

    // The bake owns decoded maps, even when a runtime material borrows one.
    // Only the unbaked authoring path still needs the viewer's map cleanup.
    const disposedMaterials = new Set<Material>();
    const unbakedMaps = new Set<Texture>();
    for (const root of modelRootsToClear) {
      this.detachFromScene(root);
      disposeModelSubtree(root, {
        disposedMaterials,
        onMaterial: bakedAsset ? undefined : material => collectDecodedMaps(material, unbakedMaps),
      });
    }
    if (bakedAsset) {
      bakedAsset.retired = true;
      if (bakedAsset.instances === 0) bakedAsset.dispose();
    }
    for (const map of unbakedMaps) {
      if (!map.userData._rvShared && !managedByBake(map)) map.dispose();
    }
    this.v['currentModel'] = null;
    // plan-281 F12 / Finding #3: a smooth drive holds a context in the solver's
    // WASM linear memory. Dropping the JavaScript reference does NOT free it, so
    // every model switch would leak one context per smooth drive. clearModel()
    // is the only place that sees the whole population, so it is the place that
    // frees them. `dispose()` is idempotent and a no-op for non-smooth drives.
    this.v.drives = [];
    // Re-arm the once-per-model smooth-motion degradation warning.
    resetSmoothMotionDegradation();
    this.v.ikPaths = [];
    if (this.v.playback) {
      this.v.playback.stop();
      this.v.playback = null;
    }
    this.v['replayRecordings'] = [];
    if (this.v.logicEngine) {
      this.v.logicEngine.reset();
      this.v.logicEngine = null;
    }
    // Dispose gizmo entries & dispatcher before registry is cleared
    this.v.gizmoManager.dispose();
    if (this.v.componentEventDispatcher) {
      this.v.componentEventDispatcher.dispose();
      this.v.componentEventDispatcher = null;
    }
    // Tear down Planner Signal Linking bindings before the store/registry go.
    if (this.v.signalBindingManager) {
      this.v.signalBindingManager.dispose();
      this.v.signalBindingManager = null;
    }
    // Slot-authority service reset (plan-320 Phase 2) — UNCONDITIONAL and
    // independent of the plannerSignalLinking/logicRunState gating above: the
    // viewer is the state owner and every model switch (clearModel runs at the
    // head of loadModel too) must drop claims, slot↔channel indexes, the
    // live-control gate and raised liveControlled instance flags. Do NOT move
    // this behind a feature flag (review finding: the template registries'
    // resets were never called from src/ at all).
    this.v.connectionMode?.clearSignalTakeover();
    resetSlotAuthority();
    // Session authority survives a model switch; no old scene references do.
    if (this.v.followerMode?.active) setRemoteOwnershipActive(true);
    this.v.signalStore = null;
    this.v.registry = null;
    // Clear any active selection isolate before tearing down the group registry.
    this.v.exitIsolate();
    if (this.v.groups) {
      this.v.groups.clear();
      this.v.groups = null;
    }
    if (this.v.autoFilters) {
      this.v.autoFilters.clear();
      this.v.autoFilters = null;
    }
    // Reset dirty flags for next model load
    this.v['_shadowsDirty'] = true;
    this.v['_renderDirty'] = true;
    // Overlay-visibility (plan-250): zero all producer refcounts before the
    // next model's producers register. Safety net so a producer that misses
    // its unregister cannot leave a "ghost" category in the Display panel.
    resetOverlayProducers();
    clearSelectionOutlineLoadDefault();
    this.v.emit('model-cleared');
    // plan-647 D1 (LOP #214): empty the AGV traffic registries — LAST, after
    // `model-cleared`. The emit runs the behaviour teardowns synchronously
    // (Agv: fleet unregister, authority unregister, zone releaseAll, spacing)
    // against still-filled registries; this reset then drops what no teardown
    // owned (paths — there is no general component dispose here — zones with
    // their declarations, docks, waiters, the clock). Fleet subscribers stay.
    resetTrafficRegistries();
    // plan-559 2b: the collision warnings are per model, not only per document
    // KEY — a reload of the SAME document (no key change) must not keep the old
    // model's entries once the collision is gone. Path ids also drop their
    // claimant bookkeeping (path components get no dispose here). After the
    // emit, so nothing in the teardown can re-report.
    clearSignalNameCollisionProblems();
    clearInstanceSignalCollisionProblems();
    resetPathIdCollisions();
  }
  get currentModelRoot(): Object3D | null {
    return this.v['currentModel'];
  }
  get currentModelUrl(): string | null {
    return this.v['_currentModelUrl'];
  }
  get currentModelScope(): DocumentScope {
    return this._currentModelScope;
  }
  get currentModelSource(): ModelLoadSource | null {
    return this._currentModelSource;
  }
  get lastLoadResult(): LoadResult | null {
    return this.v['_lastLoadResult'];
  }
  set currentModelUrl(url: string | null) {
    this.v['_currentModelUrl'] = url;
  }
  get importProviders(): ImportProviderRegistry {
    return importProviderRegistry;
  }
  importObject(
    items: ImportResultItem | ImportResultItem[],
    options?: ImportObjectOptions,
  ): Promise<ImportObjectOutcome> {
    return importObjectSink(this.v, items, options);
  }
  get currentScene(): RvScene | null {
    return this._currentScene;
  }
  set currentScene(s: RvScene | null) {
    this._currentScene = s;
  }
  async loadScene(
    scene: RvScene,
    trust?: LoadTrustContext,
    opts?: { identityUrl?: string; data?: ArrayBuffer; preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext; newEmptyModel?: boolean },
  ): Promise<void> {
    // Tracked for `whenSceneReady()`; the trust rule stays the one line below.
    return this.v.sceneLoadGate.track(this.v['_loadSceneTrusted'](scene, trust, opts));
  }
  _loadSceneTrusted(
    scene: RvScene,
    trust?: LoadTrustContext,
    opts?: { identityUrl?: string; data?: ArrayBuffer; preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext; newEmptyModel?: boolean },
  ): Promise<void> {
    if (!opts?.openContext && !opts?.preserveDocumentOpen) opts = { ...opts, openContext: { openId: this.beginDocumentOpen() } };
    return withLoadTrust(this._trustSlot, trust, () => this.v['_loadSceneInner'](scene, trust, opts));
  }
  async _loadSceneInner(
    scene: RvScene,
    trust?: LoadTrustContext,
    opts?: { identityUrl?: string; data?: ArrayBuffer; preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext; newEmptyModel?: boolean },
  ): Promise<void> {
    // Phase 0 — materialise edits (ops → overlay + placements + cameraStart).
    // The op log is the canonical store; existing engine subsystems
    // (rv-scene-loader.loadGLB, planner.applyPlacements, camera-startpos)
    // still consume their familiar shapes — materialise() bridges between
    // the two.
    const openContext = opts?.openContext ?? { openId: this.documentOpenId };
    const checkOpen = () => assertViewerOpen(openContext);
    checkOpen();
    const matMod = await import('../hmi/scene/rv-scene-edits');
    checkOpen();
    const materialised = matMod.materialise(scene.edits.ops);

    // Phase 1 — resolve base URL
    const newEmpty = scene.base.kind === 'empty' && !opts?.data && scene.edits.ops.length === 0 && opts?.newEmptyModel !== false;
    let url: string;
    if (scene.base.kind === 'empty') {
      const emptyGlb = await import('../hmi/scene/empty-glb');
      checkOpen();
      url = emptyGlb.getEmptyGlbUrl();
      // Generated locally by this viewer, never inferred from the blob: scheme.
      if (!opts?.data) opts = { ...opts, data: markLocalInputBytes(await (await fetch(url)).arrayBuffer()) };
    } else if (scene.base.kind === 'scene-glb') {
      // Never reached in normal operation, and deliberately loud rather than
      // guessed. A `scene-glb` base names a scene ID, not a URL: resolving it
      // means asking the storage layer for bytes, which depends on whether a
      // project is open. `SceneStore._loadIntoWorkspace` does that and hands
      // this method a scene whose base is already a resolvable `builtin`.
      // Inventing a URL here would put the knowledge of where scene bodies
      // live into the viewer, which is exactly what phase 6 kept out of it.
      throw new Error(
        'loadScene received an unresolved scene-glb base — resolve it through SceneStore first.',
      );
    } else {
      url = scene.base.url;
    }

    // Stash the active scene BEFORE loadModel so plugin onModelLoaded handlers
    // (e.g. the camera-startpos plugin) can prefer per-scene presets over the
    // per-base/legacy localStorage default. clearModel fires onModelCleared
    // first; that path doesn't read currentScene so the early stash is safe.
    checkOpen();
    this._currentScene = scene;

    // Phase 2 — clear previous planner placements + sweep any orphans
    // (defensive — see planner.sweepOrphanLayoutObjects).
    const planner = this.v.getPlugin<RVViewerPlugin & {
      clearLayout?: () => void;
      applyPlacements?: (snap: PlacementsSnapshot, current?: () => boolean) => Promise<void>;
      ensureAttached?: (viewer: RVViewer) => void;
      sweepOrphanLayoutObjects?: () => void;
      setLayoutFloorVisible?: (visible: boolean) => void;
    }>('layout-planner');
    planner?.clearLayout?.();
    planner?.sweepOrphanLayoutObjects?.();

    // Phase 3 — loadGLB. Overlay is applied during traversal so component
    // constructors see overridden field values directly (no race window).
    const overlay = Object.keys(materialised.overlay.nodes).length > 0
      ? materialised.overlay
      : undefined;
    // An untrusted scene load bypasses the main.ts progress hull on purpose:
    // that hull writes LS_KEY_MODEL and calls sceneStore.markGlbActive(), both
    // of which are exactly the receiver-side side effects F7 forbids.
    // `opts.identityUrl` is set when SceneStore resolved the body from storage
    // and `url` above is the resulting blob: — the workspace still knows which
    // model this is, and that knowledge must not stop here (see loadModel).
    // `opts.data` is set when SceneStore already holds the bytes and `url` is
    // only the name of the thing they ARE (plan-709 §2.5) — a self-contained
    // project asset, whose sentinel `rvproject:` URL is not fetchable and must
    // not be fetched. Handing the bytes down is what makes the object URL that
    // used to stand in for them unnecessary.
    const identityUrl = opts?.identityUrl;
    const data = opts?.data;
    // Any edit in the op log (added/moved/removed placements, nodes, overrides,
    // camera…) makes this a modified document for the script trust rule.
    const editedScene = scene.edits.ops.length > 0;
    // plan-769 Phase 7 (D23): moves / removals of placements the base file
    // holds (no `addPlacement` in the tail) — applied INSIDE the load, before
    // the planner adopts the placements (see `loadModel`).
    const baseline: BaselinePlacementEdits = {
      transforms: materialised.baselinePlacementTransforms,
      removed: materialised.removedPlacementIds,
    };
    const baselinePlacements = isEmptyBaselinePlacementEdits(baseline) ? undefined : baseline;
    // plan-2330 Phase 3a-fix-2 (re-review R2): the log's scene settings (a recovered
    // draft tail over a body, or a full log over the base) reach the main root.
    const sceneSettings = materialised.sceneSettings && Object.keys(materialised.sceneSettings).length > 0
      ? materialised.sceneSettings
      : undefined;
    const rootComponents = Object.keys(materialised.rootComponents ?? {}).length > 0 ? materialised.rootComponents : undefined;
    checkOpen();
    if (this.v.loadModelWithProgress && (trust?.trusted ?? true)) {
      await this.v.loadModelWithProgress(url, {
        preserveDocumentOpen: true,
        openContext: opts?.openContext,
        overlay,
        ...(identityUrl ? { identityUrl } : {}),
        ...(data ? { data } : {}),
        ...(editedScene ? { editedScene } : {}),
        ...(baselinePlacements ? { baselinePlacements } : {}),
        ...(sceneSettings ? { sceneSettings } : {}),
        ...(rootComponents ? { rootComponents } : {}),
      });
    } else {
      await this.v.loadModel(url, {
        preserveDocumentOpen: true,
        openContext: opts?.openContext,
        overlay,
        ...(identityUrl ? { identityUrl } : {}),
        ...(data ? { data } : {}),
        ...(editedScene ? { editedScene } : {}),
        ...(trust ? { trust } : {}),
        ...(baselinePlacements ? { baselinePlacements } : {}),
        ...(sceneSettings ? { sceneSettings } : {}),
        ...(rootComponents ? { rootComponents } : {}),
      });
    }

    // Latest-wins for the phases BELOW (plan-442 F3). The `await` above only
    // covers overtaking up to its own resolution; everything from here on is
    // scene mutation that a newer load must not see. Capturing the generation
    // AFTER the load is what makes this run's own bump irrelevant — only a
    // LATER load moves it again.
    checkOpen();
    const sceneGeneration = this.v['_loadGeneration'];
    const abortIfSuperseded = (): void => {
      checkOpen();
      if (this.v['_loadGeneration'] !== sceneGeneration) throw new LoadAbortedError(url);
    };

    // Phase 4 — planner placements
    if (materialised.placements.length > 0) {
      if (!planner?.applyPlacements) {
        throw new Error('Scene has placements but Layout Planner plugin is not registered');
      }
      planner.ensureAttached?.(this.v);
      try {
        await planner.applyPlacements({
          placements: materialised.placements,
          catalogUrls: scene.edits.settings.catalogUrls ?? [],
          gridSizeMm: this.v.currentModelRoot ? getSceneSettings(this.v.currentModelRoot)?.gridSizeMm : undefined,
        }, () => ownsViewerOpen(openContext) && this.v['_loadGeneration'] === sceneGeneration);
      } finally { if (ownsViewerOpen(openContext)) planner.setLayoutFloorVisible?.(false); } // also on a thrown or superseded restore
      abortIfSuperseded();
    }

    // Phase 4b — keep the planner's authoring floor (`_layoutFloor`) hidden.
    // Both built-in and empty bases already render a floor: built-ins use
    // their own GLB ground, and empty bases use the viewer's `_groundMesh`
    // (the checker fade, deliberately sized to a 30 m playground when the
    // bbox is empty — see resize logic above loadModel). Showing the planner
    // floor on top would double up with either, producing the "duplicate
    // floor on reload" / "extra floor on empty scenes" symptoms.
    //
    // For empty bases we still call ensureAttached so the planner is wired
    // (raycast targets, ghost root) before any subsequent placement op runs.
    if (scene.base.kind === 'empty') {
      planner?.ensureAttached?.(this.v);
    }
    // The visibility tracks intent, never placement count: a visible authoring
    // floor ends in a hard horizon line under the checker fade.
    planner?.setLayoutFloorVisible?.(false);

    // Phase 4b-removals (plan-628 8.7) — authored nodes removed persistently,
    // BEFORE the added nodes (an added node may reuse a removed name).
    if (this.v.registry && (materialised.removedNodes?.length ?? 0) > 0) {
      for (const p of materialised.removedNodes!) removeAuthoredSubtree(this.v.registry, p);
    }

    // Phase 4c — op-created nodes (e.g. inserted IK waypoints). Create them, then
    // re-resolve IK paths so their target lists pick up the new nodes (they didn't
    // exist when IKPath.init() ran during loadGLB).
    if (materialised.addedNodes.length > 0) {
      // plan-769 Phase 2: the id its `addNode` op minted (an op recorded before
      // plan-769 carries none — that node gets a fresh one for this session).
      for (const added of materialised.addedNodes) this.v.createComponentNode(added.spec, added.idMap?.node ?? newNodeId());
      this.v.rebuildIKPaths();
    }

    // Phase 4d — persisted node transforms (dragged IK waypoints on base-GLB
    // nodes; op-created nodes already carry theirs in the spec). Frozen-safe:
    // applyLocalPose rebuilds the local TRS from the baked matrices first.
    if (materialised.nodeTransforms.length > 0) {
      const { applyLocalPose } = await import('../engine/rv-node-transform');
      abortIfSuperseded();
      for (const t of materialised.nodeTransforms) {
        const node = this.v.registry?.getNode(t.nodePath);
        if (node) applyLocalPose(node, t.position, t.quaternion);
      }
    }

    // Phase 5 — drain again. loadModel already awaited whenLoadingIdle, but
    // applyPlacements above and any onModelLoaded handlers may have queued
    // additional cascading work after that point. Cheap when the queue is
    // empty; ensures `scene-loaded` only fires once the scene is fully ready.
    await this.v.whenLoadingIdle();
    abortIfSuperseded();

    // Camera: the camera-startpos plugin already applied any preset during
    // onModelLoaded (per-scene op → user override → GLB author default). When
    // there is NO preset, loadModel's inline fit only saw the base GLB bounds —
    // for planner/published scenes the placements were added in Phase 4 above,
    // so frame the full assembled content now. Skipped when a preset positioned
    // the camera, or when FPV owns it.
    const camStart = this.v.getPlugin<RVViewerPlugin & { resolvePreset?: (v: RVViewer) => unknown }>('camera-startpos');
    const hasCameraPreset = !!camStart?.resolvePreset?.(this.v);
    const fpv = this.v.getPlugin<RVViewerPlugin & { isActive?: boolean }>('fpv');
    if (!hasCameraPreset && fpv?.isActive !== true) {
      this.v.frameSceneContent();
    }

    if (scene.edits.ops.some(op => mayEditNative(this.v, op))) {
      const openId = this.v.documentOpenId, root = this.v.currentModelRoot;
      const replay = await import('../ops/rv-native-byte-replay');
      abortIfSuperseded();
      const current = () => this.v.documentOpenId === openId && this.v.currentModelRoot === root;
      if (!current()) return;
      const pending = replay.replayNativeByteFields(this.v, scene.edits.ops, () => { abortIfSuperseded(); return current(); });
      if (pending) await pending;
      if (!current()) return;
    }
    abortIfSuperseded();
    if (newEmpty && opts?.openContext?.openId === this.documentOpenId) {
      const openId = this.documentOpenId, root = this.v.currentModelRoot, actions = nativeLifecycleHooks.document;
      if (root && openId === this.documentOpenId && root === this.v.currentModelRoot) actions?.completeGeneratedEmptyOpening(openId);
    }
    this.v.emit('scene-loaded', { scene });
  }
  async loadEmptyScene(): Promise<void> {
    if (this._documentOpenId !== this.documentOpenId) this.beginDocumentOpen(true);
    this.v.clearModel();
    this.v['_currentModelUrl'] = null;
    this._currentModelScope = null;
    this._currentModelSource = null;
    this._currentScene = null;
    // Reset the checker floor to the standard authoring playground. clearModel
    // does NOT touch the ground — it is sized only in loadModel — so without
    // this the floor would keep the previous model's (often small) size and
    // look "too small" for the now-empty scene.
    this.v['_updateGroundPlane'](new Vector3(0, 0, 0), MIN_AUTHORING_GROUND_EXTENT);
    this.v.markRenderDirty();
  }
  get projectAssetsPath(): string {
    if (this._projectAssetsPath) return this._projectAssetsPath;
    const cfg = getAppConfig().projectAssetsPath;
    if (!cfg) return import.meta.env.BASE_URL;
    // Relative paths resolve against BASE_URL
    if (!cfg.startsWith('http') && !cfg.startsWith('/'))
      return `${import.meta.env.BASE_URL}${cfg}`;
    return cfg;
  }
  set projectAssetsPath(path: string | null) {
    this._projectAssetsPath = path;
  }
  async reloadModel(): Promise<LoadResult | null> {
    if (!this.v['_currentModelUrl']) return null;
    const url = this.v['_currentModelUrl'];
    // plan-780 R2: the reload keeps the document's scope.
    const scope = this._currentModelScope;
    // plan-2563 F10/F11: reloading a receiver's locked model stays the same logical open,
    // so its restrictions (and document-bound locks) survive the reload.
    const receiverOpen = isReceiverEditLocked() || isReceiverExportLocked();
    // plan-2812 F4: a document with an exclusive source reloads from it (main bytes too), in the same open.
    const refSource = this.v.placements.referenceSource;
    const options = refSource
      ? { referenceSource: refSource, data: refSource.bytes(refSource.rootDocumentId), selfContained: true, preserveDocumentOpen: true, scriptTrust: this.v['_lastLoadResult']?.scriptTrust, trust: this.loadTrust, provenance: this._modelProvenance } // A5
      : { ...(scope ? { library: { ...scope } } : {}), ...(receiverOpen ? { preserveDocumentOpen: true } : {}) };
    return this.v.loadModel(url, Object.keys(options).length ? options : undefined);
  }
  _resolveLoadRenderMode(requested: RenderMode): RenderMode {
    const ctx = this.v.renderModeContext;
    if (isRenderModeAvailable(requested, ctx)) {
      this.v['_pendingRenderMode'] = null;
      return requested;
    }
    if (getRenderMode(requested).requires === 'compute' && ctx.hasCompute && !ctx.backendRegistered) {
      this.v['_pendingRenderMode'] = requested;
      return DEFAULT_RENDER_MODE;
    }
    this.v['_pendingRenderMode'] = null;
    this.v['_correctPersistedRenderMode'](requested);
    return DEFAULT_RENDER_MODE;
  }
}

export interface LoadTicket {
  trust: LoadTrustContext;
  generation: number;
  previous?: { url: string | null; scope: DocumentScope };
}

