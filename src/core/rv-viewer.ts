// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { DocumentOpenContext } from './engine/rv-document-open';
import type { ReceiverOpenOptions } from './share/rv-receiver-lock';
import { BootController, buildRenderer, buildCompute, buildRendererKind, buildWebGPU, buildPlannerSignalLinking, buildScene, buildHighlighter, buildFaults, buildOutlineManager, buildGizmoManager, buildLampManager, buildAxisDiagnostics, buildWebLabelManager, buildSceneButtonManager, buildEnergyChainManager, buildChainManager, buildRibbonManager, buildTextureScrollManager, buildRibbonEditorPreview, buildMachiningManager, buildDropManager, buildControls, buildLoop, finishBoot, createViewer, configureAndCreate } from './viewer/rv-viewer-boot';
import { RenderLoopController } from './viewer/rv-viewer-render-loop';
import { SimulationController } from './viewer/rv-viewer-simulation';
import { withCoreFeatures } from './rv-viewer-features';
import type { TransparencyHost } from './engine/rv-transparency-manager';
import { ModelLoadController, type LoadTicket } from './viewer/rv-viewer-model-load';
import { PluginHost, callPlugin } from './viewer/rv-viewer-plugin-host';
import { CaptureController, type CaptureState } from './viewer/rv-viewer-capture';
import { VisualSettingsController, type SceneVisuals } from './viewer/rv-viewer-visual-settings';
import { BlockageWatch } from './diagnostics/rv-blockage-watch';
import type { WaitRegistry } from './diagnostics/rv-wait-registry';
/**
 * RVViewer — Public facade for the realvirtual Web Viewer core.
 *
 * Single entry point that owns the Three.js scene, simulation loop, and all
 * core subsystems. Framework-agnostic: no React, no MUI. Custom UIs bind
 * to this class via events and direct property access.
 *
 * Usage:
 *   const viewer = new RVViewer(document.getElementById('app'));
 *   await viewer.loadModel('./models/demo.glb');
 *   viewer.signalStore?.subscribe('ConveyorStart', console.log);
 *   viewer.on('object-hover', (data) => console.log(data?.path));
 */

import type { ProgressWiring } from './diagnostics/rv-progress-wiring';
import type { BudgetResolver } from './diagnostics/rv-blockage-budget';
import type { ProgressLedger } from './diagnostics/rv-progress-ledger';
import {
  type Scene,
  type PerspectiveCamera,
  type OrthographicCamera,
  type WebGLRenderer,
  type DirectionalLight,
  Color,
  type Vector2,
  Vector3,
  Box3,
  Object3D,
  type Mesh,
  type Material,
  type Camera,
  type MeshStandardMaterial,
  type Plane,
} from 'three';
import type { Renderer } from 'three/webgpu';
import type { RendererKind } from './engine/materials/material-factory';
import type { TslPostPipeline } from './engine/materials/rv-post-processing-tsl';
import type { RenderStrategy, RenderStrategyContext, ViewportRect } from './engine/rv-render-strategy';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import type { AOMode } from './hmi/visual-settings-store';
import type { PostProcessingManager } from './rv-post-processing';
import {
  createFrameStats,
  countRenderTargets,
  type FrameStats,
} from './engine/rv-frame-stats';
import type { RVToonMaterialManager } from './rv-toon-materials';
import { RVWireframeView } from './rv-wireframe-view';
import type {
  GroundReflector,
} from './engine/rv-ground-reflector';
import type { ToneMappingType, ShadowQuality, ProjectionType } from './hmi/visual-settings-store';
import {
  loadVisualSettings,
  saveVisualSettings,
  getSourceMarkersVisible,
  setSourceMarkersVisible as setSourceMarkersVisibleStore,
  subscribeSourceMarkersVisible,
  getVanishMUs,
  setVanishMUs as setVanishMUsStore,
  subscribeVanishMUs,
  type FpsCap,
} from './hmi/visual-settings-store';
import type { CameraManager, ViewportOffset, CameraFollowOwner } from './rv-camera-manager';
import { UserActivity } from './rv-user-activity';
import type { FollowSource } from './engine/rv-follow-source';
import { invalidateNodeShadowBindings, type VisualSettingsManager } from './rv-visual-settings-manager';
import {
  getRenderMode, isRenderModeAvailable, DEFAULT_RENDER_MODE,
  type RenderMode, type RenderModeContext,
} from './rv-render-modes';
import { getRaytracedBackend, type RaytracedDeviceLimits } from './engine/rv-raytraced-hook';
import { RaytracedModeController, type RaytracedStatus } from './engine/rv-raytraced-host';
import { setRenderMode } from './hmi/render-mode-controller';
import type Stats from 'stats-gl';
import { EventEmitter } from './rv-events';
import { bumpModelCatalog } from './rv-model-catalog';
import { logInfo } from './engine/rv-debug';
import { identityIdOf } from './engine/rv-decode-identity';
import { uuidV5, RV_NODE_ID_NAMESPACE } from './engine/rv-node-id-seed.mjs';
import { computeBVHAsync, createRuntimeNode, removeRuntimeNode, disposeLoadedSubtree, type DeferredLogic, type LoadResult, type RuntimeNodeSpec } from './engine/rv-scene-loader';
import type { BaselinePlacementEdits } from './engine/rv-baseline-placement-edits';
import { createUberMaterial, type RVUberMaterial } from './engine/rv-uber-material';
import { createBVHPort, type BVHBuildPort } from './engine/rv-bvh-build-port';
import { disposeSharedPickBuildPort } from './engine/rv-pick-build-port';
import type { RVExtrasOverlay } from './engine/rv-extras-overlay-store';
import type { RvScene } from './hmi/scene/rv-scene-types';
import { notifySimStepChanged, readModelSimStepHz, reportSimStepInvalid } from './engine/rv-sim-step';
import type { SceneSettingsPatch } from './hmi/scene/rv-scene-edits';
import type { RootComponentPatch } from './hmi/scene/rv-root-component-edits';
import type { RealtimeBinding } from './engine/rv-sim-realtime';
import type { InstancePickIndex } from './engine/rv-instance-pick-index';
import type { EditorArenaManager } from './editor/rv-editor-arena';
import { PickMetrics, type PickMetricsSnapshot } from './engine/rv-pick-metrics';
import type { StateSnapshot } from './engine/rv-state-snapshot';
import type { ImportProviderRegistry } from './import/rv-import-provider';
import type { ImportObjectOptions, ImportObjectOutcome } from './import/rv-import-object';
import type { ImportResultItem } from './import/rv-import-provider';
import type { ModelPluginManager } from './rv-model-plugin-manager';
import { setSignatureUiState } from './rv-sig-store';
import type { SignatureState } from './persistence/rv-sig-verify';
import type { SimulationLoop } from './engine/rv-simulation-loop';
import type { SimClockSource } from './engine/rv-sim-clock';
import type { SimLoadSnapshot } from './engine/rv-sim-load-meter';
import type { RibbonEditorPreview } from './engine/rv-ribbon-editor-preview';
import {
  RenderBackendController,
  pushRenderBackendDriveValue,
  readDriveBridgeValue,
  type RenderBackendId,
  type RenderBackendStatus,
  type RenderBackendFactory,
  type RenderBackendDriveBridgeConfig,
} from './render-backend/rv-render-backend';
import { SimulationRuntime } from './engine/rv-simulation-runtime';
import { CoreSubsystems } from './engine/rv-core-subsystems';
import type { RVHighlightManager } from './engine/rv-highlight-manager';
import type { RVFaultIndication } from './engine/rv-fault-indication';
import { clearChunkBoundsSource } from './engine/rv-traverse-utils';
import type { RVOutlineManager } from './engine/rv-outline-manager';
import type { RaycastManager, HoverableType } from './engine/rv-raycast-manager';
import type { NavigationController } from './engine/rv-navigation-controller';
import type { ScenePressController } from './rv-scene-press-controller';
import {
  type SceneScale, computeContentBoundsInto, computeMovingBoundsInto,
  type SceneScaleSnapshot,
} from './engine/rv-scene-scale';
import { fitFloor } from './engine/rv-navigation-math';
import type { RVDrive } from './engine/rv-drive';
import type { RVTransportManager } from './engine/rv-transport-manager';
import type { SignalStore } from './engine/rv-signal-store';
import { bootSkips, bootSubsystem, createFollowerMode } from './engine/rv-follower-flag';
import type { RVDrivesPlayback } from './engine/rv-drives-playback';
import type { RVReplayRecording } from './engine/rv-replay-recording';
import type { RVLogicEngine } from './engine/rv-logic-engine';
import type { RVIKPath } from './engine/rv-ik-path';
import type { NodeRegistry, NodeSearchResult } from './engine/rv-node-registry';
import type { TankFillManager } from './engine/rv-tank-fill';
import type { PipeFlowManager } from './engine/rv-pipe-flow';
import type { GizmoOverlayManager } from './engine/rv-gizmo-manager';
import type { LampManager } from './engine/rv-lamp-manager';
import type { AxisDiagnosticsManager } from './engine/rv-axis-diagnostics';
import type { WebLabelManager } from './engine/rv-web-label-manager';
import type { SceneButtonManager } from './engine/rv-scene-button-manager';
// plan-781 F21: the manager is the on-demand `collision` feature — type only here.
import type { RVCollisionManager } from './engine/rv-collision-manager';
import { CollisionRegistrarSlot } from './engine/rv-collision-slot';
import type { RVDropManager } from './engine/rv-drop-manager';
import {
  SignalReapplyRegistry,
  setActiveSignalReapplyRegistry,
  getActiveSignalReapplyRegistry,
} from './engine/rv-signal-reapply-registry';
import { ensureStateTargets } from './material-flow/rv-state-targets';
import { StatsRegistry, ScopedStatsRegistry, setActiveStatsRegistry, getActiveStatsRegistry } from './stats/rv-stats-registry';
import type { EnergyChainManager } from './engine/rv-energy-chain-manager';
import type { ChainManager } from './engine/rv-chain-manager';
import type { RibbonManager } from './engine/rv-ribbon-manager';
import type { TextureScrollManager } from './engine/rv-texture-scroll';
import type { MachiningManager } from './engine/rv-machining-manager';
import { isOverlayVisible, subscribeOverlayVisibility } from './overlay-visibility-store';
import type { SignalBindingManager } from './engine/rv-signal-binding-manager';
// plan-386 F17 — load provenance. Re-exported below so existing importers of
// the viewer keep finding the type where they expect it.
import { TRUSTED_LOAD, type LoadTrustContext } from './rv-load-trust';
import type { LoadScriptTrust, ModelLoadSource } from './engine/rv-script-trust';
export { TRUSTED_LOAD, type LoadTrustContext } from './rv-load-trust';
// plan-423 F6 — the PERSISTENT counterpart of the load-time trust context.
import type { ModelProvenance } from './rv-model-provenance';
export { LOCAL_PROVENANCE, type ModelProvenance } from './rv-model-provenance';
import type { AuthorityRanking } from './engine/rv-slot-authority';
import type { SignalWriteGateMode } from './engine/rv-signal-store';
import { ErrorStore } from './engine/rv-error-store';
import { InstructionRuntimeStore } from './engine/rv-instruction-runtime-store';
import type { ComponentEventDispatcher } from './engine/rv-component-event-dispatcher';
import { GroupRegistry } from './engine/rv-group-registry';
import { EntityPool, type EntityPoolOptions } from './engine/rv-entity-pool';
import type { AutoFilterRegistry } from './engine/rv-auto-filter-registry';
import {
  analyzeGPU,
  type GPUInfo, type GPUAnalysis,
} from './engine/rv-gpu-info';
import { loadSearchSettings, isTypeEnabled } from './hmi/search-settings-store';
import { getTypesWhere, getCapabilities } from './engine/rv-component-registry';
import { BakeRegistry, pickMemoryStats, type PickMemoryStats } from './engine/rv-bake-registry';
import { collectDeferredPlacements, type PlacementInstancer } from './engine/rv-placement-instancer';
import type { DocumentScope } from './library/library-origin';
import { referenceForWrite } from './library/library-reference-write';
import { createViewerPlacementInstancer, disposePlacedRoot } from './engine/rv-placement-integrate';
import { getDefaultPathNetwork } from './engine/rv-path-network';
import { markDeferredPlacement, canonicalizeAssetOverridesIn } from './engine/rv-asset-reference';
import {
  generatedOwnerOf,
  type StructuralPlacementSpec,
  type ReplaceRuntimeSubtreeResult,
} from './engine/rv-structural-derived';
import type { InitContextBase, InitSubsystems } from './engine/rv-init-context';
import type { ReferenceAuditResult } from './engine/rv-reference-audit';
import { SceneLoadGate } from './engine/rv-scene-ready';
import { getProjectStore } from './project/project-store';
import { documentForModelUrl } from './project/rv-project-refs';
import { PathTopologyCheck } from './connect/path-topology-check';
import type { RVPath } from './engine/rv-path';
import type { PickBackend } from './engine/rv-pick-backend';
import type { RVViewerPlugin } from './rv-plugin';
import type { ViewerEvents } from './rv-viewer-events';
import type { ViewerHost } from './engine/rv-viewer-host';
import { UIPluginRegistry } from './rv-ui-registry';
import { LeftPanelManager } from './hmi/left-panel-manager';
import { SelectionManager } from './engine/rv-selection-manager';
import type { RVHighlightPolicy } from './engine/rv-highlight-policy';
import { ContextMenuStore } from './hmi/context-menu-store';
import { setContext } from './hmi/ui-context-store';
import { ConnectionModeController, type ConnectionStartMode } from './engine/rv-connection-mode';
import './engine/rv-web-start-layout';
import './engine/rv-showcase';
import { WebOperatorPanelLoader } from './engine/rv-web-operator-panel-loader';
import type { RecordingHmiApi } from './engine/rv-recording-hmi';
import { SignalUsageService } from './engine/rv-signal-usage-index';
import { getActiveEditTarget } from './hmi/rv-edit-target';
import { disposeAgentEyeMonitor } from './hmi/agent-eye-monitor-store';
import { ModeManager } from './rv-mode-manager';
import type { ModeId, ModeHost, ModePluginSets } from './rv-mode-manager';
import type { PluginContextImpl } from './rv-plugin-context';
import { cancelLiveAttachCodeConsent, requestCodeConsent, type LiveAttachState, type ScriptLiveController } from './project/rv-code-consent';
import type { SceneFacadeImpl } from './facades/scene-facade';
import type { CameraFacadeImpl } from './facades/camera-facade';
import type { ControlsFacadeImpl } from './facades/controls-facade';
import type { SimLoopFacadeImpl } from './facades/sim-loop-facade';
import type { TickStage } from './rv-tick-stages';
import { BehaviorManager } from './behaviors';
import { DesSnapshotBlockers } from './material-flow/des-snapshot-blockers';
import type { SimulationKernel } from './material-flow/simulation-kernel';
import { StatisticsManager, getActiveStatisticsManager, setActiveStatisticsManager } from './material-flow/rv-statistics-manager';
// Plan 194 P5 — the DES runner factory is INJECTED, never imported concretely.
// plan-652 Phase 3: not even statically any more. The on-demand DES feature
// (`features/des.body`) hands it over through `setDesRunnerFactory()`; the
// fallback `loadDesRunnerFactory()` imports `plugins/des/register-des-runner`
// dynamically (plan-680: DES is core code, the same module in every build).
import type { DesRunnerFactory } from './material-flow/simulation-kernel';
import { clearDeferredComponentHandler, type DeferredComponentHandler,
} from './engine/rv-component-types';
import { FeatureLoader, featureChunkBytes, ensureFeatureIfDeclared } from './rv-feature-loader';
import { COLLISION_FEATURE } from '../features/collision.register';
import {
  applyKinematicsSpec,
  createBindContext,
  type KinematicsSpec,
  type KinematizeReport,
  type RVBindContext,
  type BindContextHost,
} from './behavior-runtime';

export { applyNavigationSettingsToControls } from './engine/rv-orbit-controls-config';

// ─── Plugin Error Isolation ──────────────────────────────────────────────

/**
 * Call a plugin method with error isolation. If the method doesn't exist
 * or throws, the error is logged with the plugin's ID and swallowed.
 * Exported for unit testing — only used internally by RVViewer.
 */
export { callPlugin } from './viewer/rv-viewer-plugin-host';

// ─── Public Types ───────────────────────────────────────────────────────

// Re-export ViewportOffset from CameraManager (public API backward compat)
export type { ViewportOffset } from './rv-camera-manager';

// Re-export extracted subsystems for backwards compatibility (plan-177 phase 7)
export { PostProcessingManager } from './rv-post-processing';
export type { PostProcessingHost } from './rv-post-processing';
export { createGroundFade, drawCheckerPattern } from './engine/rv-ground-plane';

/** @deprecated Import from './rv-viewer-events' directly. Re-exported here for
 *  backward compatibility with existing hooks; will be removed in a future major. */
export type { ViewerEvents } from './rv-viewer-events';

// SceneSource (discriminated union of GLB vs. Layout) was retired in favour of
// the unified `RvScene` model. The viewer now only deals with `RvScene`
// records — see `src/core/hmi/scene/rv-scene-types.ts`. Translation between
// any external API shapes and `RvScene` happens in `SceneStore`.

// Re-export so embedders can type `RVViewerOptions.renderer` without reaching
// into the engine/materials folder (plan-271).
export type { RendererKind } from './engine/materials/material-factory';

/**
 * Classification of the registration site that contributed a plugin.
 * `extension` (plan-2329): a customer extension loaded through the `@rv-ext` seam. Such a
 * plugin participates installation-wide like a `core: true` plugin — a document's `rv_plugins`
 * list does not exclude it — but stays switchable through the plugin toggle.
 */
export type PluginOrigin = 'core' | 'commercial' | 'internal' | 'project' | 'extension' | 'unknown';

export interface RVViewerOptions {
  /**
   * Renderer selection (plan-271):
   *  - 'webgl'    — classic WebGLRenderer (default, production path)
   *  - 'webgpu'   — real WebGPU backend (falls back to WebGL if unavailable)
   *  - 'webgpu-gl'— WebGPURenderer({ forceWebGL: true }): TSL on a WebGL2
   *                 context (internal test path, needs NO WebGPU adapter)
   * Takes precedence over the deprecated `useWebGPU` alias.
   */
  renderer?: RendererKind;
  /** @deprecated Use `renderer: 'webgpu'` instead (`useWebGPU: true` ≙ `renderer: 'webgpu'`). */
  useWebGPU?: boolean;
  /** Show checkerboard ground plane. Default: true */
  ground?: boolean;
  /** Auto-resize on window resize. Default: true */
  autoResize?: boolean;
  /** Enable native MSAA antialiasing (constructor-only, requires page reload to change). Default: false */
  antialias?: boolean;
  /** Enable Signal Linking (bind component signal slots to live realvirtual
   *  CONNECT signals or internal model signals → live override). Despite the
   *  historical name, since plan-325 this flag gates signal linking for ALL
   *  components (inline inspector rows + badge popover), not just Planner
   *  elements. When false/unset, no SignalBindingManager is created, no badges,
   *  no guards active → identical legacy behavior. The structural decoupling of
   *  the authority service from this flag belongs to plan-320 Phase 2.
   *  Default: false */
  plannerSignalLinking?: boolean;
  /**
   * Remote-vs-force ranking (plan-320 Phase 3). 'strict' (default) lets an
   * active remote session owner override operator forces
   * (`remote > forced > bound > component`); 'legacy' restores the
   * pre-plan-320 `forced > remote` behavior as a pure rollback lever.
   */
  authorityRanking?: AuthorityRanking;
  /**
   * Slot write gate (plan-320 Phase 4). Default 'shadow': authority conflicts
   * are only recorded (`SignalStore.getWriteConflicts()`), nothing is
   * rejected. 'enforce' is prepared but not part of the plan-320 rollout.
   */
  signalWriteGate?: SignalWriteGateMode;
}

/** Success/failure contract for model loaders that surface errors without throwing. */
export type ModelLoadOutcome =
  | { ok: true }
  | { ok: false; error: string };

// ─── RVViewer ───────────────────────────────────────────────────────────

// Compile-time assertion: RVViewer must satisfy ViewerHost contract.
// Phase 2 of plan-182. If this fails, RVViewer broke the contract used by
// engine/rv-component-event-dispatcher and engine/rv-selection-manager.
type _RVViewer_satisfies_ViewerHost = RVViewer extends ViewerHost ? true : false;
const _rvViewerHostCheck: _RVViewer_satisfies_ViewerHost = true;
void _rvViewerHostCheck;  // suppress unused-warning

export type LogicRunState = 'active' | 'gated' | 'activating';

// ─── WebGPU boot limits (plan-762 F14) ─────────────────────────────────────

export { WEBGPU_REQUIRED_LIMIT_NAMES, WEBGPU_ADAPTER_OPTIONS, initWebGPURendererWithLimits, type WebGPURendererBootOptions } from './viewer/rv-viewer-boot';

export class RVViewer extends EventEmitter<ViewerEvents> {
  private _disposed = false;
  /** Expires asynchronous work as soon as teardown starts. */
  get isDisposed(): boolean { return this._disposed; }

  private readonly _bootController = new BootController(this);
  private readonly _renderLoopController = new RenderLoopController(this);
  private readonly _simulationController = new SimulationController(this);
  private _disposeModelSettingChecks: (() => void) | null = null;

  // --- Three.js context (read-only for custom UIs) ---
  /**
   * @deprecated Phase 4b of plan-182: prefer typed helpers like `viewer.eachNode(fn)`
   * or `viewer.projectToScreen(node)` over direct `viewer.scene` access. Only ~15
   * core plugins (WebXR, layout-planner, annotation, fpv, etc.) have a legitimate
   * reason to use the raw Scene — those are whitelisted in plan-182 section 2.7.2.
   */
  readonly scene: Scene;
  private perspCamera!: PerspectiveCamera;
  private _activeCamera!: PerspectiveCamera | OrthographicCamera;
  /**
   * @deprecated Phase 4b of plan-182: prefer `viewer.getCameraState()` for reads,
   * `viewer.animateCameraTo()` for navigation. Direct camera access is only for
   * plugins handling custom view modes (FPV, WebXR, multiuser sync).
   */
  get camera(): PerspectiveCamera | OrthographicCamera { return this._activeCamera; }
  /**
   * @deprecated Phase 4b of plan-182: renderer access is only for plugins needing
   * `renderer.domElement` for raycasting/event-listeners (annotation, measurement,
   * fpv). Most HMI code should not access this directly.
   */
  readonly renderer: Renderer;
  /**
   * @deprecated Phase 4b of plan-182: prefer `viewer.setControlsConfig({...})` for
   * Settings-panel writes. Direct control access is only for plugins managing
   * drag-mode conflicts (layout-planner, annotation, measurement).
   */
  readonly controls: OrbitControls;
  readonly loop: SimulationLoop;

  /**
   * Optional swappable 3D render backend (plan-256). Default `three`; an
   * internal-tier Omniverse RTX-stream backend can take over the 3D pixels
   * while HMI/SignalStore/adapters stay identical. Owns the `renderPaused`
   * flag consulted by `render()` — pausing the Three renderer NEVER touches
   * the simulation loop or the signal flush (render-pause ≠ sim-pause).
   */
  private readonly _renderBackends = new RenderBackendController();

  // Omniverse connection config (opaque bag forwarded to the private backend
  // factory) + drive-bridge push config (plan-256). Both DEV/internal only.
  private _omniverseBackendConfig: Record<string, unknown> = {};
  private _omniverseDriveBridge: RenderBackendDriveBridgeConfig = { enabled: false };

  private performanceStats!: Stats;
  private statsReady = false;
  /** Which renderer create() actually constructed (plan-271): 'webgl'
   *  (classic WebGLRenderer), 'webgpu-gl' (WebGPURenderer with forceWebGL —
   *  WebGL2 backend), or 'webgpu' (real WebGPU backend). */
  readonly rendererKind: RendererKind;
  /** True for BOTH WebGPURenderer variants ('webgpu-gl' AND 'webgpu'), i.e.
   *  "not the classic WebGLRenderer". Derived as `rendererKind !== 'webgl'`
   *  (plan-271 review finding 1) — NOT the real backend! All GLSL /
   *  onBeforeCompile / composer / XR / reflector code paths must be off when
   *  this is true. For compute()/diagnostics use `hasCompute`. */
  readonly isWebGPU: boolean;
  /** True ONLY when the real WebGPU backend is active (former _detectWebGPU()
   *  semantics) — the gate for TSL compute() and GPU diagnostics. */
  readonly hasCompute: boolean;

  /** Whether native MSAA antialiasing is active (set at renderer creation, cannot change at runtime). */
  private _antialiasActive = false;
  /** Whether native MSAA antialiasing is active on the current renderer. */
  get antialiasActive(): boolean { return this._antialiasActive; }

  // --- Delegated Managers (internal implementation detail) ---
  /** @internal Camera projection, animation, and viewport offset logic. */
  private _cameraManager!: CameraManager;
  /** @internal Lighting, tone mapping, shadows, DPR settings. */
  private _visualSettings!: VisualSettingsManager;

  // --- Highlight system (always available) ---
  readonly highlighter: RVHighlightManager;

  /**
   * Baked-placement registry (plan-753 Phase 3): planner placements are
   * instances of a `BakedAsset` — chunk meshes with shared geometry, logic
   * nodes, keep clones. The viewer only OWNS the registry and wires it into
   * the pick backend and the highlight manager; the planner drives it
   * (`instantiate` / `release`). Loaded models keep the old pipeline until
   * Phase 4 (§2.4 coexistence).
   */
  readonly bakeRegistry: BakeRegistry = new BakeRegistry();

  /**
   * THE placement primitive (plan-753 structure hardening): asset key →
   * shared `BakedAsset` → instance under a placement root. Viewer-owned so a
   * layout document loads as shared instances with or without the planner
   * plugin; owns the document-scoped `ModelCache`. Every planner entry (drop,
   * snap, duplicate, draft swap, restore, reload) goes through it.
   */
  readonly placements: PlacementInstancer = createViewerPlacementInstancer(this);

  /** @internal Loads in flight — one half of {@link whenSceneReady}. */
  readonly sceneLoadGate = new SceneLoadGate();

  /**
   * Load-time successor check of the path network (plan-633 F8): after the
   * scene is ready it compares the authored `successors` with the path ends
   * and reports `path-successor-mismatch` / `path-end-near-miss` to the
   * Problems panel. Mode-independent; installed in the constructor.
   */
  readonly pathTopologyCheck: PathTopologyCheck = new PathTopologyCheck({
    on: (event, cb) => (this.on as unknown as (e: string, c: (d: unknown) => void) => () => void).call(this, event, cb),
    whenSceneReady: () => this.whenSceneReady(),
    sceneLoadGate: this.sceneLoadGate,
    nodePathOfPath: (pathId) =>
      this.registry?.getAll<{ path?: { id: string } | null }>('Path')
        .find((e) => e.instance.path?.id === pathId)?.path ?? null,
    // One map per check run instead of a scan per finding (plan-644). First
    // entry wins, like `find()` above.
    nodePathsOfPaths: () => {
      const out = new Map<string, string>();
      for (const e of this.registry?.getAll<{ path?: { id: string } | null }>('Path') ?? []) {
        const id = e.instance.path?.id;
        if (id !== undefined && !out.has(id) && e.path) out.set(id, e.path);
      }
      return out;
    },
    // The model's own paths — the shared default network can still hold paths of
    // an earlier model (path components are not disposed on a model switch).
    scenePaths: () => {
      const out: RVPath[] = [];
      for (const e of this.registry?.getAll<{ path?: RVPath | null }>('Path') ?? []) {
        if (e.instance.path) out.push(e.instance.path);
      }
      return out;
    },
  });
  private _uninstallPathTopologyCheck: (() => void) | null = null;

  startLayoutEditorExplicit = true;
  get documentOpenId(): number { return this._modelLoadController.documentOpenId; }
  beginDocumentOpen(internalReload = false): number { return this._modelLoadController.beginDocumentOpen(internalReload); }
  whenDocumentOpened(): Promise<{ openId: number }> { return this._modelLoadController.whenDocumentOpened(); }
  markDocumentOpened(openId: number): void { return this._modelLoadController.markDocumentOpened(openId); }

  /**
   * THE join point "the scene is complete": no load in flight AND every placed
   * reference of the document materialised (`placements.state === 'idle'`).
   * `model-loaded` fires BEFORE that — the references of a layout document
   * arrive seconds later. Follows a document change; never rejects. The event
   * form is `placements-materialized` (once per load). See `rv-scene-ready.ts`.
   */
  whenSceneReady(): Promise<void> { return this._modelLoadController.whenSceneReady(); }

  /**
   * Resolves when the CURRENT document's own LogicSteps are built (plan-769
   * Phase 6, D20) — the moment `viewer.logicEngine` holds the document's roots.
   *
   * They are not built at `model-loaded` / `'model-logic-activated'` when the
   * document places references: a step resolves its targets when it is built,
   * so it waits for the placements (see `_attachMainLogic`). The promise
   * resolves at once for a document that places nothing (already built before
   * `onModelLoaded`), on this load's settle otherwise, and — for a document
   * held by the trust gate — when `activateGatedLogic()` built them. Already
   * built → resolves at once.
   *
   * Ordering: it is resolved at the very point the steps are merged, inside
   * this load's `'placements-materialized'`, so a continuation awaiting it runs
   * BEFORE any `whenSceneReady()` continuation of the same settle.
   *
   * Per load, never rejects: a load superseded by a newer one or a
   * `clearModel()` resolves the pending promise of the old load WITHOUT its
   * steps being built — callers guard with their own load generation. A gated
   * document that is never activated keeps it pending until activation or the
   * next load / clear. Before the first load it is pending as well.
   */
  whenModelLogicBuilt(): Promise<void> { return this._modelLoadController.whenModelLogicBuilt(); }

  // --- Outline system (post-process OutlinePass; OutlinePass on WebGL, TSL outline nodes on WebGPU) ---
  /** Plugin-driven OutlinePass wrapper. `available` is false on WebGPU. */
  readonly outlineManager: RVOutlineManager;

  // --- Generic gizmo overlay system (always available) ---
  /** Central 3D-overlay/gizmo system. Used by WebSensor and other components. */
  readonly gizmoManager: GizmoOverlayManager;
  /** Viewer-owned registry for Lamp lifecycle and fixed-update flashing. */
  readonly lampManager: LampManager;
  /** Following-error / overload diagnostics of the dynamic axes and grip loads
   *  (plan-673 Phase 4). Ticked at the end of the drive stage; publishes its
   *  signals as ONE `setMany` batch per fixed step. */
  readonly axisDiagnostics: AxisDiagnosticsManager;
  /** Viewer-owned registry for WebLabel components (plan-529): screen size,
   *  distance fade and the `labels` overlay toggle — ticked in the RENDER path,
   *  independent of the simulation — plus the label link clicks. */
  readonly webLabelManager: WebLabelManager;
  /** Viewer-owned registry for the 3D scene-button family (plan-417): press /
   *  turn animation, momentary release timers and the component lifecycle. */
  readonly sceneButtonManager: SceneButtonManager;
  /** Prevents the DES executor from repeating the viewer's owner resets. */
  inViewerReset = false;
  /** Viewer-owned registry for EnergyChain rigs and their per-frame bone update. */
  readonly energyChainManager: EnergyChainManager;
  /** Viewer-owned registry for Chain components and their per-tick element poses
   *  (plan-733). Ticked from CoreSubsystems.visuals() AFTER the drive stage and
   *  re-posed from resetSimulation() AFTER the drive resets. */
  readonly chainManager: ChainManager;
  /** Viewer-owned registry for RibbonPath components and their per-tick web
   *  advance (plan-459). Ticked from CoreSubsystems.visuals() AFTER the drive
   *  stage — which is also what makes the winder-master speed source a plain
   *  read rather than a drive behaviour — and reset from resetSimulation()
   *  AFTER the drive resets. */
  readonly ribbonManager: RibbonManager;
  /** Viewer-owned registry of DriveTextureScrolling components (plan-2333). Ticked
   *  from CoreSubsystems.visuals() AFTER the drive stage, reset from
   *  resetSimulation() AFTER the drive resets, cleared on every model switch. */
  readonly textureScrollManager: TextureScrollManager;
  readonly transparency: TransparencyHost = { requestRender: () => this.markRenderDirty() };
  readonly ribbonEditorPreview: RibbonEditorPreview;
  /** Viewer-owned registry for CSG machining volumes and their per-tick cut +
   *  chunk-mesh apply (plan-405). Survives model loads; `clear()` on every
   *  model switch destroys the worker-side grids and the chunk geometries,
   *  `dispose()` terminates the worker. */
  readonly machiningManager: MachiningManager;
  /** Viewer-owned collision registry + per-tick check (plan-394). `null` until the
   *  on-demand feature `collision` is active (plan-781 F21: a model with a
   *  `CollisionRole`, a Source handing roles to its MUs, or `collision.watch`).
   *  Survives model loads; `clear()` on every model switch drops registry,
   *  highlight, signals and the published cards. */
  get collisionManager(): RVCollisionManager | null { return this._collisionManager; }
  private _collisionManager: RVCollisionManager | null = null;
  /** What components and the MU spawn hook register with — buffers until the
   *  feature installs the manager, then forwards (plan-781 F21). */
  private readonly _collisionSlot = new CollisionRegistrarSlot(() => {
    ensureFeatureIfDeclared(this, COLLISION_FEATURE, 'component:CollisionRole')
      .catch(() => { /* the loader reported it (Problems entry with Retry) */ });
  });
  /** Viewer-owned unsupported-part detection (plan-2022). Survives model loads;
   *  `clear()` on every model switch drops the registry, the outline, the
   *  signals and every published card. Detection uses schema defaults without an
   *  authored component; Settings can disable it (plan-2022 E5). */
  readonly dropManager: RVDropManager;

  /**
   * Viewer-owned registry of wired component input slots (plan-427).
   *
   * The SignalStore is edge-driven, a PLC is level-based. After
   * `resetSimulation()` — which deliberately leaves signals untouched — and
   * after a (re)connect, `reapplyAll()` drives every registered slot once with
   * the value CURRENTLY in the store, so a level held `true` across the reset
   * takes effect again. Survives model loads; `clear()` on every model switch.
   */
  readonly signalReapply = new SignalReapplyRegistry();
  /** Statistics sections contributed by this viewer's features and components. */
  readonly stats = new StatsRegistry();
  /** Sections contributed through ComponentContext.statsRegistry, emptied by clearModel. */
  readonly componentStats = new ScopedStatsRegistry(this.stats);

  // --- Planner Signal Linking (gated by RVViewerOptions.plannerSignalLinking) ---
  /** Binding/override engine that links placed Planner elements to live CONNECT
   *  signals. `null` when the feature flag is off (no manager, no guards).
   *  (Re)built per model load once signalStore + registry exist. */
  signalBindingManager: SignalBindingManager | null = null;
  /** Cached feature-flag from RVViewerOptions. */
  private readonly _plannerSignalLinking: boolean = false;

  // --- Load trust (plan-386 F17) ---
  /** Trust context of the load currently in flight. See {@link loadTrust}. */
  private _loadTrust: LoadTrustContext = TRUSTED_LOAD;
  isModelLoadInProgress(result: LoadResult): boolean { return this._modelLoadController.isModelLoadInProgress(result); }
  /** Includes an in-flight attach reservation, before any asynchronous work. */
  readonly liveAttachState: LiveAttachState = { interfaceActive: false, connectStream: false };
  untrustedScriptsRunning = false;
  private _scriptLiveController: ScriptLiveController | null = null;
  private _attachConsentScope: object = {};
  private _attachAttempts = { interfaceActive: 0, connectStream: 0 };

  registerScriptLiveController(controller: ScriptLiveController): () => void {
    this._scriptLiveController = controller;
    return () => {
      if (this._scriptLiveController === controller) {
        this._scriptLiveController = null;
        this.untrustedScriptsRunning = false;
      }
    };
  }

  setLiveAttachState(kind: keyof LiveAttachState, active: boolean): void {
    this._attachAttempts[kind]++;
    this.liveAttachState[kind] = active;
    if (!active) cancelLiveAttachCodeConsent(this._attachConsentScope, kind);
  }

  async requestLiveAttach(kind: keyof LiveAttachState): Promise<boolean> {
    const attempt = ++this._attachAttempts[kind];
    const previous = this.liveAttachState[kind];
    this.liveAttachState[kind] = true;
    const scope = this._attachConsentScope;
    const asks = this.untrustedScriptsRunning;
    const answer = asks
      ? await requestCodeConsent({ kind: 'live-attach', key: `live-attach:${kind}`, scope }) : true;
    if (attempt !== this._attachAttempts[kind]) return false;
    if (scope !== this._attachConsentScope || answer === false) {
      this.liveAttachState[kind] = previous;
      return false;
    }
    if (answer === 'stop') this._scriptLiveController?.stop();
    else if (asks) this._scriptLiveController?.allowLive();
    return true;
  }

  // --- Error/alarm registry (always available) ---
  /** Central error registry — single source of truth for active errors.
   *  Singleton that survives model loads; emptied on model switch by the
   *  web-error plugin's onModelCleared hook. Used by WebError + error panel. */
  readonly errorStore: ErrorStore = new ErrorStore();
  /** Standard failure silhouettes and error cards shared by all fault sources. */
  readonly faults: RVFaultIndication;

  // --- Runtime-instruction registry (always available) ---
  /** Central runtime-instruction registry — single source of truth for active
   *  CustomRuntimeInstruction cards. Singleton that survives model loads; emptied
   *  on model switch by the instruction panel plugin's onModelCleared hook. */
  readonly instructionStore: InstructionRuntimeStore = new InstructionRuntimeStore();

  // --- Component event dispatcher (routes viewer events → per-component callbacks) ---
  /** Dispatches object-hover/clicked/selection-changed to RVComponent.onHover/onClick/onSelect. */
  componentEventDispatcher: ComponentEventDispatcher | null = null;

  /** Single source of truth for whether model-authored logic may execute. */
  logicRunState: LogicRunState = 'active';
  private _signatureState: SignatureState = 'none';
  private _signatureModelName = '';
  private _signatureSignerOrganization: string | undefined;
  private _deferredLogic: DeferredLogic[] = [];
  /**
   * Placement roots whose LogicSteps the trust gate holds back (plan-757 F6):
   * their components sit in `_deferredLogic`, their logic subtree is merged
   * only if the user releases the gate (`activateGatedLogic`).
   */
  private readonly _heldPlacementLogicRoots: Object3D[] = [];

  // --- Simulation Runtime + Connection State ---
  /**
   * Unified simulation-runtime facade — the single owner of "is simulation
   * time integrating at all, and under which execution mode". Fronts the
   * loop's pause reasons, the kernel's continuous/discrete executor mode, and
   * the global connection state. Workspace modes registered with
   * `runtime: 'detached'` (e.g. the asset editor) fully detach time
   * integration (see `'runtime-attach-changed'`); the viewer wires that
   * transition on `'mode-changed'` in the constructor.
   */
  readonly runtime: SimulationRuntime = new SimulationRuntime({
    getLoop: () => this.loop,
    getKernel: () => this._getKernel(),
    emit: (event, data) => { this.emit(event, data); },
    runCodeReady: () => {
      this.features.runHooks.registry?.assertIdle();
      return this.features.runCodeReady;
    },
    ensureDiscrete: async () => {
      await ensureFeatureIfDeclared(this, 'des', 'command:sim.discrete');
      if (!this._getKernel()?.hasDesRunner()) await this.loadDesRunnerFactory();
      if (!this.features.runCodeReady) await this.features.preloadAll();
    },
  });

  /** Current connection state ('Connected' or 'Disconnected'). */
  get connectionState(): 'Connected' | 'Disconnected' { return this.runtime.connectionState; }

  /**
   * Set the global connection state. Notifies all plugins and emits
   * 'connection-state-changed' event. Subsystems are guarded in fixedUpdate().
   * State lives on the SimulationRuntime; orchestration stays here.
   */
  setConnectionState(state: 'Connected' | 'Disconnected'): void {
    const previous = this.runtime.connectionState;
    if (!this.runtime._setConnectionState(state)) return;

    // Notify plugins (skip disabled)
    for (const p of this._plugins) {
      if (this._disabledIds.has(p.id)) continue;
      callPlugin(p, 'onConnectionStateChanged', state, this);
    }

    this.emit('connection-state-changed', { state, previous });
  }

  // ─── Render Backend (plan-256) ───────────────────────────────────────
  //
  // Optional swappable 3D render backend. `three` (default) uses the Three.js
  // pipeline below unchanged; a non-Three backend (Omniverse RTX stream,
  // internal tier) provides the 3D pixels while HMI/SignalStore/adapters stay
  // identical. CRITICAL: pausing the Three renderer must NOT stop the sim loop
  // or the WS signal-flush — see rv-render-backend.ts header.

  /** Currently active 3D render backend (`three` | `omniverse`). */
  get renderBackend(): RenderBackendId { return this._renderBackends.backend; }

  /** Status of the active non-Three backend (`idle` while Three is active). */
  get renderBackendStatus(): RenderBackendStatus { return this._renderBackends.status; }

  /** Human-readable detail for the current render-backend status (progress/error line). */
  get renderBackendStatusDetail(): string { return this._renderBackends.statusDetail; }

  /**
   * Pause ONLY the Three renderer: `render()` skips its `renderer.render(...)`
   * calls and the WebGL canvas is hidden. The simulation loop, `fixedUpdate`,
   * SignalStore and all adapters keep running unchanged — this is deliberately
   * separate from the sim-pause mechanisms (`isSimulationPaused()` etc.).
   */
  pauseRendering(): void { return this._renderLoopController.pauseRendering(); }

  /** Resume the Three renderer previously paused by {@link pauseRendering}. */
  resumeRendering(): void { return this._renderLoopController.resumeRendering(); }

  private readonly _renderHolds = new Set<symbol>();

  /**
   * Hold live scene rendering without hiding the last frame. Simulation and
   * before-frame input hooks keep running; explicit captures bypass the hold.
   * Each holder releases independently, and releasing twice is harmless.
   */
  holdRendering(reason: string): () => void { return this._renderLoopController.holdRendering(reason); }

  /**
   * Register a factory for a non-Three render backend. Called from the private
   * internal tier (internal-plugins.ts) behind `__RV_INTERNAL__`; the public
   * build has no factories, so `setRenderBackend('omniverse')` rejects.
   */
  registerRenderBackendFactory(id: RenderBackendId, factory: RenderBackendFactory): void {
    this._renderBackends.registerFactory(id, factory);
  }

  /** Whether a backend is available (`three` always; others once registered). */
  hasRenderBackend(id: RenderBackendId): boolean {
    return this._renderBackends.hasBackend(id);
  }

  /**
   * Switch the active 3D render backend. Switching to a non-Three backend
   * pauses the Three renderer (canvas hidden, GPU render skipped), mounts the
   * backend overlay into the viewer container, and neutralises the interactive
   * 3D plugins (central `onRender`-skip + canvas hide, plus the explicit
   * `onRenderBackendChanged` plugin hook). The simulation keeps running.
   */
  async setRenderBackend(id: RenderBackendId): Promise<void> {
    const domEl = this.renderer.domElement as HTMLElement;
    const container = (domEl.parentElement ?? domEl) as HTMLElement;
    await this._renderBackends.setBackend(id, container);
    this._syncCanvasVisibility();
    this._renderDirty = true;

    // Explicit per-plugin signal on top of the central neutralisation.
    for (const p of this._plugins) {
      if (this._disabledIds.has(p.id)) continue;
      callPlugin(p, 'onRenderBackendChanged', id, this);
    }

    // "Weg A" (plan-256): switching to a streamed backend exports the CURRENTLY
    // loaded scene to it — the GLB stays SSOT, the backend projects it (Kit:
    // GLB→USD via asset_converter). Fire-and-forget; status is surfaced via the
    // render-backend status/detail.
    if (id === 'omniverse') void this._exportCurrentSceneToBackend();
  }

  /** Send the current model's GLB URL to the active backend's `loadGlb` (if any). */
  private async _exportCurrentSceneToBackend(): Promise<void> {
    const backend = this._renderBackends.active;
    if (!backend?.loadGlb) return;
    const url = this._currentModelUrl;
    if (!url) return;
    // The render side fetches the GLB by URL, so it must be an absolute http(s)
    // URL — a blob:/data: URL is browser-only and cannot be exported (yet).
    let abs: string;
    try { abs = new URL(url, window.location.href).href; } catch { return; }
    if (abs.startsWith('blob:') || abs.startsWith('data:')) {
      console.warn('[rv-viewer] current model is a local blob/data URL — cannot export to Omniverse (needs a fetchable http URL)');
      return;
    }
    try {
      await backend.loadGlb(abs, { addLights: true });
    } catch (e) {
      console.warn('[rv-viewer] Omniverse scene export failed:', e);
    }
  }

  /** Subscribe to render-backend switches. Returns an unsubscribe function. */
  onRenderBackendChange(cb: (b: RenderBackendId) => void): () => void {
    return this._renderBackends.onBackendChange(cb);
  }

  /** Subscribe to render-backend status changes. Returns an unsubscribe function. */
  onRenderBackendStatusChange(cb: (s: RenderBackendStatus) => void): () => void {
    return this._renderBackends.onStatusChange(cb);
  }

  /** Show/hide the WebGL canvas to match the current render-pause state. */
  private _syncCanvasVisibility(): void {
    const canvas = this.renderer.domElement as HTMLElement;
    canvas.style.display = this._renderBackends.shouldRenderThree() ? 'block' : 'none';
  }

  /**
   * Opaque connection config forwarded to the (private) Omniverse backend
   * factory at construction time (signalingPort, mediaServer, resolution, drive
   * defaults, …). Edits apply on the NEXT `setRenderBackend('omniverse')`.
   * Internal tier only; ignored when no omniverse factory is registered.
   */
  get omniverseBackendConfig(): Record<string, unknown> { return this._omniverseBackendConfig; }

  /** Merge fields into the Omniverse backend connection config. */
  setOmniverseBackendConfig(cfg: Record<string, unknown>): void {
    this._omniverseBackendConfig = { ...this._omniverseBackendConfig, ...cfg };
  }

  /** Per-tick WEB→backend drive-bridge config (plan-256). */
  get omniverseDriveBridge(): RenderBackendDriveBridgeConfig { return this._omniverseDriveBridge; }

  /** Merge fields into the drive-bridge config (source signal/drive, payload opts). */
  setOmniverseDriveBridge(cfg: Partial<RenderBackendDriveBridgeConfig>): void {
    this._omniverseDriveBridge = { ...this._omniverseDriveBridge, ...cfg };
  }

  /**
   * Additive per-tick push (plan-256): while a non-Three backend is active,
   * mirror one local value (first Drive's `currentPosition`, or a configured
   * signal) to the streamed 3D prim via the backend's `sendDriveValue`. The
   * Three path and the signal flush are untouched; the backend dirty-guards.
   */
  private _pushRenderBackendDriveValue(): void {
    // Fast-path: nothing to do while Three is active (avoids per-tick work).
    if (this._renderBackends.backend === 'three') return;
    const cfg = this._omniverseDriveBridge;
    pushRenderBackendDriveValue(
      this._renderBackends,
      cfg,
      () => readDriveBridgeValue(cfg, this.drives, this.signalStore),
    );
  }

  // --- Simulation state (populated after loadModel) ---
  signalStore: SignalStore | null = null;
  readonly followerMode = createFollowerMode();
  registry: NodeRegistry | null = null;
  drives: RVDrive[] = [];
  /** Robot IK paths (replay engine) — ticked before the drive loop each fixed step. */
  ikPaths: RVIKPath[] = [];
  /** Unified raycast manager (replaces the old driveHover). */
  raycastManager: RaycastManager | null = null;
  /**
   * Scale-adaptive navigation (plan-515): the ONLY mouse / wheel / touch path —
   * zoom toward the surface under the cursor (canvas centre with
   * `wheelZoomToCursor = false`), orbit about controls.target (the surface point
   * under the cursor with `navigateAroundCursorPoint`), trackpad orbit, dynamic near/far.
   * Null only after `dispose()`.
   */
  navController: NavigationController | null = null;
  /** Content bounds / scale of the scene (plan-515 §2.3) — near/far, zoom caps. */
  sceneScale!: SceneScale;
  /**
   * The viewer container as keyboard scope (plan-515 R3-2): F / Shift+F /
   * Escape of the SelectionManager are handled for key events inside it.
   */
  keyboardScope: HTMLElement | null = null;
  /** The main viewer also takes keys from outside every viewer (HMI, body). */
  readonly keyboardScopeIsPrimary = true;
  private _sceneScaleOff: (() => void) | null = null;
  /** Document capture listener: Escape exits a selection isolate (scoped, R3-2). */
  private _isolateEscapeHandler: ((e: KeyboardEvent) => void) | null = null;
  /**
   * When the user last used THIS viewer's viewport (plan-520) — fed only by real
   * input (controls gesture, canvas pointerdown / wheel, keys in the viewer's
   * keyboard scope). The MCP "Follow agent" feedback moves the camera only while
   * it reports idle.
   */
  readonly userActivity = new UserActivity();
  /** Unbinds the controls-'start' → userActivity wiring (plan-520). */
  private _gestureActivityOff: (() => void) | null = null;
  /** Document capture listener: a key in the viewer's scope counts as user input (plan-520). */
  private _activityKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  /** Document `visibilitychange` listener (long-press cancel); removed in dispose(). */
  private _visibilityHandler: (() => void) | null = null;
  /** Aborts every canvas listener (their closures capture the viewer); run in dispose(). */
  private readonly _domAbort = new AbortController();
  /** Press-and-hold pipeline of the 3D scene buttons (plan-2376); installed by the boot controller. */
  private _press: ScenePressController | null = null;
  /** Background simulation clock (plan-2330); disposed in dispose(). */
  private _simClock: SimClockSource | null = null;
  private _simRealtime: RealtimeBinding | null = null;
  /** Releases simulation preference subscriptions, XR listeners and the Off hold on dispose. */
  private _simBackgroundOff: (() => void) | null = null;
  /** Removes the XR session listeners (they capture the viewer); run in dispose(). */
  private _xrOff: (() => void) | null = null;
  /** Per-mesh two-level pick backend — installed on every load that did NOT
   *  bake (authoring loads; a document that draws nothing). Membership is
   *  maintained by the asset-op executors via {@link instancePickIndex}. */
  private _instancePickIndex: InstancePickIndex | null = null;
  /**
   * The asset editor's batched display (plan-766 Phase 2): BatchedMesh arenas
   * that draw the authored meshes while the sources stay in the tree with
   * `layers.mask = 0`. Installed and disposed by the asset-editor plugin;
   * `null` everywhere else, and every viewer seam is an optional call on it,
   * so without a manager the viewer behaves exactly as before.
   */
  editorArena: EditorArenaManager | null = null;
  /** The baked-chunk backend of the current load (plan-756); reports its mode. */
  private _pickBackend: PickBackend | null = null;

  /** The editor instance pick index (null outside authoring loads). */
  get instancePickIndex(): InstancePickIndex | null {
    return this._instancePickIndex;
  }
  transportManager: RVTransportManager | null = null;
  private _progressWiring: ProgressWiring | null = null;
  blockageBudgets: BudgetResolver | null = null;
  /** Subsystems without a DES snapshot participant register here; this viewer's DES runner refuses to snapshot while one is active (plan-2059 O7). */
  readonly snapshotBlockers = new DesSnapshotBlockers();
  readonly blockageWatch = new BlockageWatch(() => {
    const ledger = this.progressLedger, registry = this.waitRegistry, budgets = this.blockageBudgets;
    return ledger && registry && budgets ? { ledger, registry, budgets, now: this.simTime } : null;
  });
  /** Model progress accounting for diagnostics; owned and reset by the viewer. */
  get waitRegistry(): WaitRegistry | null { return this._progressWiring?.waitRegistry ?? null; }
  get progressWiring(): ProgressWiring | null { return this._progressWiring; }
  get progressLedger(): ProgressLedger | null { return this._progressWiring?.ledger ?? null; }

  /**
   * Load-generation guard (plan-240 F9). Incremented at the START of every
   * `loadModel()` and in `clearModel()`. The asynchronous BVH build captures
   * the value at kickoff and aborts its WHOLE remaining sequence — discarding
   * any in-flight result — as soon as the generation moves on, so it never
   * writes a `boundsTree` onto a disposed/stale geometry.
   */
  private _loadGeneration = 0;
  /** Moves on with every model load and clear: a caller that pinned a value sees a newer load (read-only). */
  get loadGeneration(): number { return this._modelLoadController.loadGeneration; }

/** The `_loadGeneration` whose own LogicSteps `_attachMainLogic` built ({@link whenModelLogicBuilt}). */
  private _mainLogicBuiltLoad = -1;
  /** The pending {@link whenModelLogicBuilt} promise of one load generation, or null. */
  private _mainLogicWaiter: { load: number; promise: Promise<void>; resolve: () => void } | null = null;
  /** Reused async BVH build port (ONE worker across model loads, plan-240).
   *  Created lazily on the first build; disposed only in `dispose()` —
   *  clearModel() keeps it alive for the next load. */
  private _bvhPort: BVHBuildPort | null = null;

  /**
   * Plan 201 — shared per-component statistics registry. Components register
   * their `StateStatistics` here (keyed by node path); the DES + continuous paths
   * feed the SAME registry so a single source backs all stats UI. Always present;
   * `clear()`ed on model unload, `resetAll()`ed on `resetSimulation()`.
   */
  readonly statisticsManager = new StatisticsManager(() => this.simTime, (n) => this.registry?.getPathForNode?.(n) ?? n.name, () => ensureStateTargets(this));
  logicEngine: RVLogicEngine | null = null;
  tankFillManager: TankFillManager | null = null;
  pipeFlowManager: PipeFlowManager | null = null;
  playback: RVDrivesPlayback | null = null;
  groups: GroupRegistry | null = null;
  autoFilters: AutoFilterRegistry | null = null;

  /** True while a selection-driven isolate (context menu) owns the external isolate channel. */
  private _selectionIsolateActive = false;
  /** Prior `.visible` state of the isolated roots, restored on exit. */
  private _selectionIsolatePriorVis: { node: Object3D; visible: boolean }[] = [];

  /**
   * @deprecated Use `viewer.raycastManager` instead. This getter returns
   * an adapter that delegates to RaycastManager for backward compatibility.
   */
  get driveHover(): {
    enabled: boolean;
    hoveredDrive: RVDrive | null;
    pointerClientX: number;
    pointerClientY: number;
    lastRayOrigin: Vector3 | null;
    lastRayDirection: Vector3 | null;
    setDriveTargets(drives: RVDrive[]): void;
    updateFromXRController(origin: Vector3, direction: Vector3): void;
    dispose(): void;
  } | null {
    if (!this.raycastManager) return null;
    const rm = this.raycastManager;
    const self = this;
    return {
      get enabled() { return rm.enabled; },
      set enabled(v: boolean) { rm.setEnabled(v); },
      get hoveredDrive() {
        if (!rm.hoveredNode || rm.hoveredNodeType !== 'Drive') return null;
        return self.registry?.findInParent<RVDrive>(rm.hoveredNode, 'Drive') ?? null;
      },
      get pointerClientX() { return rm.pointerClientX; },
      get pointerClientY() { return rm.pointerClientY; },
      get lastRayOrigin() { return rm.lastRayOrigin; },
      get lastRayDirection() { return rm.lastRayDirection; },
      setDriveTargets(_drives: RVDrive[]) {
        // No-op: grouped BVH raycast geometry replaces per-target registration
      },
      updateFromXRController(origin: Vector3, direction: Vector3) {
        rm.updateFromXRController(origin, direction);
      },
      dispose() {
        rm.dispose();
      },
    };
  }

  // --- Plugin System ---

  private readonly _pluginHost = new PluginHost(this, callPlugin);
  private readonly _captureController = new CaptureController(this);
  private readonly _visualSettingsController = new VisualSettingsController(this);

  /** All registered core plugins. */
  private _plugins: RVViewerPlugin[] = [];
  /** Cached: only plugins with onRender, sorted by order. */
  private _renderPlugins: RVViewerPlugin[] = [];
  /** Cached: only plugins with onBeforeFrame, sorted by order. */
  private _beforeFramePlugins: RVViewerPlugin[] = [];

  /** Flag: a plugin handles transport (kinematic transportManager.update is skipped). */
  private _physicsPluginActive = false;

  /**
   * Plan 194 P1 — unified SimulationKernel. Built lazily on first tick after a
   * model loads; null before that (the viewer then drives the CoreSubsystems
   * pipeline directly). The kernel reuses the viewer's EXISTING
   * transportManager + behaviors — it does NOT relocate ownership or
   * re-instantiate them. The legacy `VITE_UNIFIED_SIM` opt-out was removed in
   * the runtime unification (Phase B): the kernel path is now the only path.
   */
  private _kernel: SimulationKernel | null = null;

  /**
   * Phase B (runtime unification) — the per-tick core subsystem pipeline
   * (playback/logic/IK/replay, drive loop + dirty flags, texture/tank/gizmo/
   * pipe visuals) extracted from fixedUpdate. Driven by the SimulationExecutors
   * via `earlyTick`/`tick`; every host field is read lazily so model-load
   * reassignments of the underlying managers/arrays are always visible.
   */
  private readonly _coreSubsystems: CoreSubsystems = ((viewer: RVViewer) =>
    new CoreSubsystems({
      get simulationMode() { return viewer.simulationKernel?.mode ?? 'continuous'; },
      get snapshotBlockers() { return viewer.snapshotBlockers; },
      get isConnected() { return viewer.runtime.connectionState === 'Connected'; },
      get playback() { return viewer.playback; },
      get logicEngine() { return viewer.logicEngine; },
      get ikPaths() { return viewer.ikPaths; },
      get replayRecordings() { return viewer.replayRecordings; },
      get drives() { return viewer.drives; },
      get transportManager() { return viewer.transportManager; },
      get tankFillManager() { return viewer.tankFillManager; },
      get pipeFlowManager() { return viewer.pipeFlowManager; },
      get gizmoManager() { return viewer.gizmoManager; },
      get lampManager() { return viewer.lampManager; },
      get axisDiagnostics() { return viewer.axisDiagnostics; },
      get sceneButtonManager() { return viewer.sceneButtonManager; },
      get signalReapply() { return viewer.signalReapply; },
      get energyChainManager() { return viewer.energyChainManager; },
      get chainManager() { return viewer.chainManager; },
      get ribbonManager() { return viewer.ribbonManager; },
      get textureScrollManager() { return viewer.textureScrollManager; },
      get transparencyManager() { return viewer.transparency.manager; },
      get machiningManager() { return viewer.machiningManager; },
      get collisionManager() { return viewer.collisionManager; },
      // No dropManager here on purpose: unlike the collision check it has no
      // update step of its own — it rides inside the transport manager's MU
      // pass (plan-2022), so CoreSubsystems has nothing to call.
      markRenderDirty: () => viewer.markRenderDirty(),
      markShadowsDirty: () => viewer.markShadowsDirty(),
    }))(this);
  /** IDs of plugins that have been disabled via disablePlugin(). */
  private _disabledIds = new Set<string>();
  /**
   * IDs of plugins that were disabled when a model loaded and therefore MISSED
   * their `onModelLoaded` call. `enablePlugin()` replays `_lastLoadResult` to
   * them exactly once, then clears the entry. See plan-198 (mode system).
   */
  private _missedModelLoad = new Set<string>();
  /** Plugins that actually received onModelLoaded for the current model. */
  private _modelLoadedIds = new Set<string>();
  /** Last successful load result (for retroactive onModelLoaded). */
  private _lastLoadResult: LoadResult | null = null;
  /** Main document byte-ledger key (never a placement URL) — also for a document that draws nothing (a pure layout). */
  get mainDocumentKey(): string | null { return this._modelLoadController.mainDocumentKey; }

/** This viewer's safety-net handler (plan-652), cleared on dispose. */
  private _deferredComponentHandler: DeferredComponentHandler | null = null;
  private readonly _modelLoadController = new ModelLoadController(this);
  readonly features: FeatureLoader = withCoreFeatures(new FeatureLoader(this, {
    showHint: (message) => { void import('./hmi/info-overlay-store').then((m) => m.showInfoOverlay(message, { showSpinner: true })); },
    hideHint: () => { void import('./hmi/info-overlay-store').then((m) => m.hideInfoOverlay()); },
    bytesOf: (id) => featureChunkBytes(id),
  }));
  /** URL of the currently loaded model (for reloadModel). */
  private _currentModelUrl: string | null = null;
  /** Original model URL set by main.ts before loadModel (survives blob URL override). */
  pendingModelUrl: string | null = null;
  /** True while OrbitControls is actively rotating/panning/pinching. */
  private _isOrbiting = false;

  /** Available model entries for the model selector UI. */
  availableModels: Array<{ url: string; label: string }> = [];

  /**
   * Replace the model catalogue and tell everything that renders it (plan-365).
   *
   * Assigning `availableModels` directly is not enough once the list can change
   * after boot: `SceneStore` *copies* it and only re-reads on `refreshGlbList()`,
   * and the login gate's picker memoises on the stable viewer reference, so
   * neither of them would ever see the new entry. Everything that changes the
   * catalogue at runtime goes through here.
   */
  setAvailableModels(models: Array<{ url: string; label: string }>): void {
    this.availableModels = models;
    bumpModelCatalog();
    // Typed through the declared event rather than as a bare literal: `emit` has
    // an untyped `(event: string, data?: unknown)` overload that would otherwise
    // swallow a mistyped payload silently. Annotating it here keeps the check at
    // the emit site without touching the shared EventEmitter signatures.
    const payload: ViewerEvents['models-changed'] = { models };
    this.emit('models-changed', payload);
  }

  /*
   * `availablePublishedScenes` used to sit here (removed in plan-731 2.3).
   *
   * It carried the `scenes/index.json` catalogue from boot to the SceneStore
   * constructor, and by naming a `PublishedSceneEntry` on the viewer facade it
   * declared the second document identity space as part of the public API.
   * Examples are `documents[]` rows now, read from the project store where
   * every other document is read.
   */

  /** UI plugin registry for React slot rendering. */
  readonly uiRegistry = new UIPluginRegistry();

  /**
   * plan-539 F15 — Simulation / PLC mode of the loaded model (`ConnectionMode`
   * component). Applied at load before the logic starts; switched by the
   * toggle next to the simulation controls and `web_sim_mode`; a live
   * interface connection overrides it. `StartMode` changes are written into
   * the active document so the next save keeps them.
   */
  readonly connectionMode: ConnectionModeController = new ConnectionModeController(
    ((viewer: RVViewer) => ({
      get connectionState() { return viewer.connectionState; },
      setConnectionState: (s: 'Connected' | 'Disconnected') => viewer.setConnectionState(s),
      // plan-539 F15b: an interface takeover switches the logic at once, so the
      // virtual PLC's deactivation runs BEFORE the interface's batch lands.
      syncLogicConnection: () => bootSubsystem('logic-engine', () => viewer.logicEngine?.setConnected(viewer.connectionState === 'Connected')),
      reapplySignals: (names: ReadonlySet<string>) => viewer.signalReapply.reapplySignals(names, a => viewer.signalStore?.nameForPath(a)), // plan-2406 3C
      afterNextStep: (cb: () => void) => { const off = viewer._simLoop.onTick(2 as TickStage /* POST */, () => { off(); cb(); }); return off; },
    }))(this),
    (nodePath: string, value: ConnectionStartMode, prev: ConnectionStartMode): boolean => {
      const target = getActiveEditTarget();
      if (!target.available) return false;
      target.setField(nodePath, 'ConnectionMode', 'StartMode', value, prev);
      return target.persistsTo !== 'none';
    },
  );

  /**
   * Operator panels carried by the model (plan-543): one window per
   * `WebOperatorPanel` component of the main model and its placements. Rebuilt
   * on model load, reconciled when placements come or go and when a component
   * is added, edited or removed (editor / MCP). Controllers, validation/Problems
   * and the overlay load asynchronously with the first panel. Consumers needing
   * the initial verdict after model load await webOperatorPanels.whenReady().
   */
  readonly webOperatorPanels = new WebOperatorPanelLoader(
    ((viewer: RVViewer) => ({
      get registry() { return viewer.registry; },
      get signalStore() { return viewer.signalStore; },
      get connectionMode() { return viewer.connectionMode; },
      // plan-673: whether code that could still register signals is on its
      // way. A panel whose config names a lazy feature's signals is
      // "starting up" while this is true and only misconfigured once it is
      // false — the one thing that tells the two apart without a clock.
      featureActivity: {
        get pending() { return viewer.features.hasActivationsInFlight(); },
        subscribe: (cb: () => void) => viewer.features.subscribe(cb),
      },
    }))(this),
  );
  private _operatorPanelUi: Promise<void> | null = null;

  /**
   * Signal cross-reference list (plan-566): where each signal is used —
   * component fields, logic steps, ST programs, operator panels, bindings and
   * CONNECT bridges. Built lazily by the first reader after an invalidation;
   * the events wired in the constructor only mark it stale, never rebuild it.
   */
  readonly signalUsage: SignalUsageService = new SignalUsageService();

  /**
   * Workspace mode manager (plan-198) — Blender-style HMI / DES / Planner modes.
   * Switching a mode enables/disables the participating plugins and swaps the
   * `mode:<id>` UI context. The host adapter wires the manager to this viewer's
   * plugin system; all calls are lazy so constructing it here (before plugins
   * register) is safe.
   */
  readonly modes: ModeManager = new ModeManager({
    viewer: this,
    pluginsForMode: (from, to) => this.pluginsForMode(from, to),
    enablePlugin: (id) => this.enablePlugin(id),
    disablePlugin: (id) => this.disablePlugin(id),
    callPlugin: (p, method, ...args) => callPlugin(p, method, ...args),
    setContext: (ctx, active) => setContext(ctx, active),
    emit: (event, data) => { this.emit(event, data); },
  } satisfies ModeHost);

  /** Centralized left-panel coordination (mutual exclusion, ButtonPanel offset). */
  readonly leftPanelManager = new LeftPanelManager();

  /** Central selection state (multi-select, Escape-to-deselect, selection highlights). */
  readonly selectionManager = new SelectionManager();

  /** Mode-driven highlight profile policy (constructed in main.ts after mode
   *  registration; null in headless/embedded hosts that skip it). */
  highlightPolicy: RVHighlightPolicy | null = null;

  /**
   * Register an async task that must complete before the next `loadModel`
   * or `loadScene` resolves to its caller. The task's resolution value is
   * ignored and rejections are swallowed (`Promise.allSettled`), so a slow
   * HDRI failing won't deadlock the loading overlay.
   *
   * Safe to call at any time:
   *   - viewer construction (env-map starts loading there);
   *   - inside `onModelLoaded` (plugins doing post-load async work);
   *   - inside another already-tracked task (cascades are awaited too —
   *     `whenLoadingIdle` drains in batches until the queue is empty).
   *
   * When no `loadModel`/`loadScene` is in flight, resolved tasks just sit
   * in the queue harmlessly until the next drain.
   */
  trackLoadingWork(p: Promise<unknown>): void { return this._modelLoadController.trackLoadingWork(p); }

  /**
   * Resolve when every currently-registered loading task has settled. Drains
   * in batches so tasks queued by other tasks (cascades) are awaited too.
   * Idempotent when the queue is empty.
   */
  async whenLoadingIdle(): Promise<void> { return this._modelLoadController.whenLoadingIdle(); }

  /** Plugin-extensible context menu (right-click / long-press). */
  readonly contextMenu = new ContextMenuStore();

  /**
   * BehaviorManager — owns all auto-discovered `src/behaviors/*.ts` modules.
   * On every `model-loaded` event, matching behaviors are invoked with a
   * fresh RVBindContext; on `model-cleared` all hooks/subscriptions made
   * during the bind are disposed.
   */
  readonly behaviors = new BehaviorManager();

  /**
   * Register a plugin. Sorted into cached lifecycle lists.
   * If the plugin has `slots`, its UI entries are auto-registered into the HMI.
   * Duplicate IDs are rejected with a warning. Chainable.
   */
  use(plugin: RVViewerPlugin, origin?: PluginOrigin): this { this._pluginHost.use(plugin, origin); return this; }

  /**
   * Run synchronous delegated registration with a fallback origin. Explicit
   * origins passed to {@link use} always win; nested scopes restore correctly.
   */
  withDefaultOrigin<T>(origin: PluginOrigin, fn: () => T): T { return this._pluginHost.withDefaultOrigin(origin, fn); }

  /** Defensive read-only snapshot of the current plugin registry. */
  getPlugins(): readonly RVViewerPlugin[] { return this._pluginHost.getPlugins(); }

  /** Registration-site origin, or `unknown` for untagged/unknown IDs. */
  getPluginOrigin(id: string): PluginOrigin { return this._pluginHost.getPluginOrigin(id); }

  /** Whether a plugin ID is currently disabled. */
  isPluginDisabled(id: string): boolean { return this._pluginHost.isPluginDisabled(id); }

  /** Whether the user switched off this id, including plugins not installed yet. */
  isPluginUserDisabled(id: string): boolean { return this._pluginHost.isPluginUserDisabled(id); }

  /** Defensive snapshot of user overrides, including pending plugin ids. */
  getPluginUserDisabledIds(): ReadonlySet<string> { return this._pluginHost.getPluginUserDisabledIds(); }

  /**
   * Does a plugin take part in the CURRENT workspace mode? Thin wrapper around
   * `pluginParticipatesInMode` — which already handles the boot null-mode
   * correctly: `core` and shared (`modes === undefined`) plugins participate,
   * mode-scoped ones do not (rv-mode-manager.ts). Deliberately NOT guarded by
   * an extra `activeMode !== null`: that guard is what used to strand a
   * shared/core plugin in `_disabledIds` forever when it was toggled during
   * boot, because `computeModePluginSets` never lists shared/core plugins and
   * therefore never heals them (plan-435 §2.3).
   */
  private _shouldParticipate(plugin: RVViewerPlugin): boolean { return this._pluginHost.shouldParticipate(plugin); }

  /**
   * Apply a user override for a plugin, with a real retroactive teardown
   * (plan-435). Switching OFF removes what the plugin has already built;
   * switching ON restores it symmetrically, including its UI slot positions.
   *
   * The teardown lives HERE and nowhere else. `disablePlugin()` /
   * `enablePlugin()` stay untouched on purpose — they are also the mode
   * system's reconcile path, and anchoring a teardown there would fire it on
   * every workspace mode switch (plan-435 §2.2).
   *
   * OFF: mode-deactivate hook → `onDeactivate` (or, as a fallback, a single
   * `onModelCleared` when the plugin actually holds the current model) →
   * disable → unregister UI slots → event.
   *
   * ON: re-register UI slots → (only when the plugin participates in the
   * active mode) enable, which replays a missed `onModelLoaded` by itself →
   * `onActivate`, or as a fallback a replay of the current model → mode
   * activate hook → event.
   *
   * The plugin instance itself is never disposed and keeps its own state.
   * An uninstalled id records intent and emits a pending change; use() applies it later.
   */
  setPluginUserEnabled(id: string, enabled: boolean): void { return this._pluginHost.setPluginUserEnabled(id, enabled); }

  /** Clear all session-scoped user overrides and restore mode-driven state. */
  clearPluginUserOverrides(): void { return this._pluginHost.clearPluginUserOverrides(); }

  /**
   * Apply persisted user overrides (plan-435 §2.9). Call once at boot, after
   * the last `use()` and BEFORE `loadModel()` — then a switched-off plugin
   * never receives an `onModelLoaded` it would only have to undo.
   *
   * Two safety nets, applied here as well as when saving: `core: true` plugins
   * and protected IDs are skipped even if the storage claims otherwise, so a
   * hand-edited or stale record cannot lock the user out of their own viewer.
   *
   * IDs that are not registered yet are remembered, not dropped — {@link use}
   * applies them the moment the plugin appears.
   */
  applyPersistedPluginOverrides(ids: Iterable<string>): void { return this._pluginHost.applyPersistedPluginOverrides(ids); }

  /**
   * The IDs to persist: the current user overrides minus everything that must
   * never survive a reload (`core: true`, protected). Counterpart to
   * {@link applyPersistedPluginOverrides}.
   */
  getPersistedPluginOverrideIds(): string[] { return this._pluginHost.getPersistedPluginOverrideIds(); }

  /** Type-safe plugin lookup by ID. */
  getPlugin<T extends RVViewerPlugin>(id: string): T | undefined { return this._pluginHost.getPlugin<T>(id); }

  /**
   * plan-754 D17: every registered plugin's `bakeClaims()`, collected right
   * before the model bake. Disabled plugins count too — a claim only keeps a
   * node, and the plugin may be enabled later without a reload. Isolated per
   * plugin like every other callback; malformed entries are dropped.
   *
   * `complete` is what stops a silent D17 hole: model plugins are registered
   * DEFERRED while the layout planner is active, so in that state nothing here
   * can be asked and the honest answer is "not checked", not "zero unresolved"
   * (plan-754 Phase 1c). It rides on to the removal report rather than forcing
   * an early registration, which would re-introduce the register→unregister
   * flash of the model HMI that the deferral exists to avoid.
   */
  private _collectBakeClaims(): {
    claims: Array<{ path: string; role: 'merge' | 'chunk'; pluginId: string }>;
    complete: boolean;
  } { return this._pluginHost.collectBakeClaims(); }

  /** The claims collected for the CURRENT document's bake (plan-757 §2.6 reads them per placement). */
  private _lastBakeClaims: ReadonlyArray<{ path: string; role: 'merge' | 'chunk'; pluginId: string }> = [];

  /**
   * plan-757 §2.6 / D5: the plugin bake claims collected for the document
   * being shown. A claim is a MAIN-MODEL input; `integratePlacedContent` reads
   * this list to report a claim that lies inside a placement as
   * `plugin-claim-not-applicable` instead of silently keeping nothing.
   */
  get collectedBakeClaims(): ReadonlyArray<{ path: string; role: 'merge' | 'chunk'; pluginId: string }> {
    return this._lastBakeClaims;
  }

  /**
   * Disable a plugin by ID. The plugin is removed from the cached pre/post/render
   * arrays and skipped in onModelLoaded and onConnectionStateChanged. A plugin
   * that received the current model still receives onModelCleared for cleanup.
   * The plugin remains in _plugins so dispose() still runs (prevents memory leaks).
   */
  disablePlugin(id: string): void { return this._pluginHost.disablePlugin(id); }

  /**
   * Re-enable a plugin previously disabled via {@link disablePlugin}. Symmetric
   * counterpart to disablePlugin: re-inserts the plugin into the cached
   * pre/post/render lists (sorted by order), restores the physics flag, and
   * removes it from the disabled set.
   *
   * If the plugin MISSED an `onModelLoaded` while it was disabled (a model
   * loaded during that window), its `onModelLoaded` is replayed exactly once
   * with the current `_lastLoadResult` — so a plugin enabled by a mode switch
   * after the model is already loaded initializes correctly. No-op if the
   * plugin is not currently disabled. See plan-198 (mode system).
   */
  enablePlugin(id: string): void { return this._pluginHost.enablePlugin(id); }

  /**
   * @internal — Compute the plugin sets for a `from → to` mode transition.
   * Driven by the {@link ModeManager} host adapter. `enable`/`disable` reconcile
   * the actual active state (`_disabledIds`) against the target mode;
   * `activateHooks`/`deactivateHooks` fire on the participation transition.
   * Shared (`modes` undefined) and `core` plugins participate in every mode, so
   * they never appear in any set — the backward-compat guarantee.
   */
  pluginsForMode(from: ModeId | null, to: ModeId): ModePluginSets { return this._pluginHost.pluginsForMode(from, to); }

  /**
   * Fully remove a non-core plugin: dispose, remove from all arrays,
   * unregister UI slots and context menu entries.
   * Core plugins (core: true) cannot be removed — use disablePlugin() instead.
   */
  removePlugin(id: string): boolean { return this._pluginHost.removePlugin(id); }

  private _recomputePhysicsPluginActive(): void { return this._pluginHost.recomputePhysicsPluginActive(); }

  private _isPluginEligibleForCurrentModel(plugin: RVViewerPlugin): boolean { return this._pluginHost.isPluginEligibleForCurrentModel(plugin); }

  /**
   * Participates regardless of a document's `rv_plugins` list: `core: true` plugins and
   * customer extensions (origin `extension`, plan-2329 B5). Participation only — unlike
   * `core`, an extension is NOT protected from the plugin toggle or from removal.
   */
  private _isInstallationWide(plugin: RVViewerPlugin): boolean { return this._pluginHost.isInstallationWide(plugin); }

  private _deliverModelLoaded(plugin: RVViewerPlugin, result: LoadResult): void { return this._modelLoadController._deliverModelLoaded(plugin, result); }

  private async _notifyPluginsModelLoaded(result: LoadResult): Promise<void> { return this._modelLoadController._notifyPluginsModelLoaded(result); }

  private _notifyPluginsModelCleared(): void { return this._modelLoadController._notifyPluginsModelCleared(); }

  /** Model plugin manager — handles per-model plugin loading/unloading. */
  modelPluginManager: ModelPluginManager | null = null;

  // ─── Sub-Facaden (Phase 4a of plan-182) ────────────────────────────────
  // Instanziiert am Ende des Constructors, niemals null während Viewer-Lifetime.
  // Plugins greifen über this._pluginContext.scene/.camera/etc. zu (NICHT direkt!).
  /** @internal */ _scene!: SceneFacadeImpl;
  /** @internal */ _camera!: CameraFacadeImpl;
  /** @internal */ _controls!: ControlsFacadeImpl;
  /** @internal */ _simLoop!: SimLoopFacadeImpl;
  // _transport ist lazy in PluginContextImpl gecacht — kein Feld auf RVViewer.

  // PluginContext-Instanz — wird in use() an Plugins via init?() durchgereicht.
  /** @internal */ _pluginContext!: PluginContextImpl;

  /**
   * Register a lazy plugin factory. The factory is only called when a model
   * actually requests the plugin (via rv_plugins / modelname.json).
   * Vite automatically code-splits lazy factories into separate chunks.
   */
  registerLazy(id: string, factory: () => Promise<{ default: unknown }>): this { this._pluginHost.registerLazy(id, factory); return this; }

  /**
   * Resolve a plugin by ID through the three-level resolution chain:
   *   1. Already registered (via `use()`)  → return existing
   *   2. Lazy built-in (via `registerLazy()`) → import chunk, instantiate, register
   *   3. External plugin (`models/plugins/{id}.js`) → dynamic import, register
   *   4. Not found → return null (no crash)
   */
  async resolvePlugin(id: string): Promise<RVViewerPlugin | null> { return this._pluginHost.resolvePlugin(id); }

  // ─── Exclusive Hover Mode ──────────────────────────────────────────

  /** The currently active exclusive hover mode (only this type is hoverable). null = all types. */
  private _exclusiveHoverMode: HoverableType | null = null;
  get exclusiveHoverMode(): HoverableType | null { return this._exclusiveHoverMode; }

  /**
   * Set an exclusive hover mode — only the specified type will be hoverable.
   * Pass null to restore default behavior (all registered types hoverable).
   * Any existing exclusive mode is automatically deactivated.
   */
  setExclusiveHoverMode(mode: HoverableType | null): void {
    if (mode === this._exclusiveHoverMode) return;
    this._exclusiveHoverMode = mode;

    if (!this.raycastManager) return;
    // The exclusive group is every pickable type with a filter label (plan-753
    // §2.3: the old `exclusiveHoverGroup` flag is gone, `ui.filter` is the
    // membership test) — the same set the filter dropdown and the visibility
    // auto-filters show, so "hover only Drives" and "isolate Drives" agree.
    const group = getTypesWhere((c) => c.pick !== 'none' && c.ui.filter !== null);
    if (mode) {
      // Enable only the requested type, disable all others in the exclusive group
      for (const type of group) {
        this.raycastManager.enableHoverType(type, type === mode);
      }
    } else {
      // Default: all exclusive-group types hoverable
      for (const type of group) {
        this.raycastManager.enableHoverType(type, true);
      }
    }
    this.emit('exclusive-hover-mode', { mode });
  }

  // ─── Chart overlays (mutually exclusive) ──────────────────────────
  //
  // ONE field encodes which exclusive chart overlay is open — the toggles
  // below can never leave two "exclusive" overlays open at once, and adding a
  // third chart means adding a value, not editing every existing toggle.

  /** Which exclusive chart overlay is open (null = none). */
  private _activeChart: 'drive' | 'sensor' | null = null;

  /** Whether the drive chart overlay is open. */
  get driveChartOpen(): boolean { return this._activeChart === 'drive'; }

  /** Whether the sensor chart overlay is open. */
  get sensorChartOpen(): boolean { return this._activeChart === 'sensor'; }

  /** Toggle the drive chart overlay. Exclusive with other chart modes. */
  toggleDriveChart(forceOpen?: boolean): void {
    const open = forceOpen ?? this._activeChart !== 'drive';
    if (open) {
      // Close other exclusive modes
      if (this._activeChart === 'sensor') {
        this.emit('sensor-chart-toggle', { open: false });
      }
      this._activeChart = 'drive';
      this.setExclusiveHoverMode('Drive');
      // Isolate drives — dims non-drive geometry
      this.autoFilters?.isolate('Drive', { dimOpacity: 0.55, dimDesaturate: true });
      this.markShadowsDirty();
    } else {
      if (this._activeChart === 'drive') this._activeChart = null;
      this.setExclusiveHoverMode(null);
      this.autoFilters?.showAll();
      this.markShadowsDirty();
    }
    this.emit('drive-chart-toggle', { open: this._activeChart === 'drive' });
  }

  /** Toggle the sensor chart overlay. Exclusive with other chart modes. */
  toggleSensorChart(forceOpen?: boolean): void {
    const open = forceOpen ?? this._activeChart !== 'sensor';
    if (open) {
      // Close other exclusive modes
      if (this._activeChart === 'drive') {
        this.emit('drive-chart-toggle', { open: false });
      }
      this._activeChart = 'sensor';
      this.setExclusiveHoverMode('Sensor');
      const sensors = this.transportManager?.sensors ?? [];
      const nodes = sensors.map((s) => s.node);
      if (nodes.length > 0) {
        this.highlighter.highlightMultiple(nodes, { includeSensorViz: true });
        this.fitToNodes(nodes);
      }
    } else {
      if (this._activeChart === 'sensor') this._activeChart = null;
      this.setExclusiveHoverMode(null);
      this.highlighter.clear();
    }
    this.emit('sensor-chart-toggle', { open: this._activeChart === 'sensor' });
  }

  /** Whether the groups overlay is open. */
  private _groupsOverlayOpen = false;
  get groupsOverlayOpen(): boolean { return this._groupsOverlayOpen; }

  /** Toggle the groups overlay panel. */
  toggleGroupsOverlay(forceOpen?: boolean): void {
    this._groupsOverlayOpen = forceOpen ?? !this._groupsOverlayOpen;
    this.emit('groups-overlay-toggle', { open: this._groupsOverlayOpen });
  }

  /**
   * Mark shadows as dirty — call after visibility changes (e.g. group toggle)
   * so the shadow map is re-rendered on the next frame.
   */
  markShadowsDirty(): void { return this._renderLoopController.markShadowsDirty(); }

  /**
   * The session's ONE shared uber material (plan-752 S2).
   *
   * Every bake site collapses onto this reference: the document load
   * (`applyUberMaterial` in `loadGLB`) and the layout planner's ModelCache,
   * which bakes an asset's master tree once at decode so that every placement
   * of it lands in the SAME uber arena the reload path builds.
   *
   * Deliberately a session singleton, not a per-model one: it carries an
   * `onBeforeCompile` patch, and two textually identical patches on two
   * material instances confuse the three.js program cache (three.js#19377).
   * It is marked `userData._rvShared`, so `clearModel()` leaves it alone.
   */
  ensureUberMaterial(): RVUberMaterial {
    if (!this._uberMaterial) this._uberMaterial = createUberMaterial(this.isWebGPU);
    return this._uberMaterial;
  }

  /**
   * The uber material a PLACEMENT may bake onto, or null when this session's
   * model does not use the uber path at all.
   *
   * plan-774 F2: an editor / STEP-inspection load (`preserveHierarchy`) keeps
   * raw per-part materials on its OWN content, but its references are
   * placements baked exactly like in the HMI — onto this same material, so the
   * chunks (and the `BakedAsset`) are the HMI's. The load answers it with
   * `placementUberAllowed`; older results fall back to the main model's mode.
   */
  get placementUberMaterial(): RVUberMaterial | null {
    // The load's MODE answers (`placementBakeAllowed`), never the in-place
    // bake: a deferred layout (plan-753) has no mesh of its own, so its
    // `bakedAsset` is null — yet its placements must bake onto this material
    // or each becomes `tex:<uuid>` chunks. Before the first load the bake is
    // the only runtime there is (plan-757 Phase 3 commit B), so the answer is
    // the session material.
    if (this._lastLoadResult) {
      const r = this._lastLoadResult;
      return (r.placementUberAllowed ?? r.placementBakeAllowed ?? !!r.bakedAsset) ? this.ensureUberMaterial() : null;
    }
    return this.ensureUberMaterial();
  }

  /**
   * Mark the render pass as dirty so the next frame renders.
   * Call from plugins that need continuous rendering (e.g. FPV movement).
   */
  markRenderDirty(): void { return this._renderLoopController.markRenderDirty(); }

  /**
   * Install (or remove with `null`) the render strategy that replaces the main
   * scene pass with N views into canvas rectangles (plan-2215, see
   * `engine/rv-render-strategy.ts`). Exactly one owner: installing a second
   * strategy while another one is set returns false and changes nothing.
   * Removing is idempotent. Without a strategy the render path is unchanged.
   */
  setRenderStrategy(strategy: RenderStrategy | null): boolean { return this._renderLoopController.setRenderStrategy(strategy); }

  /**
   * Hold the strategy's fixed pixel ratio (`RenderStrategy.pixelRatio`). The DPR
   * in effect before is remembered once; a DPR someone else set meanwhile (the
   * render-resolution setting) becomes the one restored on removal.
   */
  private _applyStrategyPixelRatio(strategy: RenderStrategy): void { return this._renderLoopController._applyStrategyPixelRatio(strategy); }

  /**
   * Remove the installed strategy and give back the pixel ratio it held. Inside
   * `render()` (`inRender`, the failure path) the resize pass that follows is
   * deferred — the resize handler renders itself.
   */
  private _removeRenderStrategy(inRender = false): void { return this._renderLoopController._removeRenderStrategy(inRender); }

  /** The installed render strategy, or null. */
  get renderStrategy(): RenderStrategy | null { return this._renderLoopController.renderStrategy; }

  /**
   * True while a render strategy draws the frames. Plugins that draw into the
   * back buffer themselves (`onRender`) ask {@link strategyFrame} instead — it
   * also knows the mono capture frames.
   */
  get renderStrategyActive(): boolean { return this._renderLoopController.renderStrategyActive; }

  /**
   * True while a pointer pick from screen coordinates is invalid: a render
   * strategy draws views whose cameras differ from `viewer.camera`, so a ray
   * from `viewer.camera` through the pointer would hit the wrong object. Every
   * pointer handler that raycasts with `viewer.camera` from client coordinates
   * asks THIS getter, skips its pick and aborts a running gesture (plan-2215 2.6).
   * Captures do not change it (they bypass the strategy for one frame only).
   */
  get pointerPickBlocked(): boolean { return this._renderLoopController.pointerPickBlocked; }

  /**
   * True while the back buffer holds a frame a render strategy drew — the
   * current frame, or the last rendered one on a tick without a main render.
   * False for every mono frame, including screenshots and video captures,
   * which bypass the strategy. Plugins that draw into the back buffer with the
   * navigation camera (`onRender`) skip their pass exactly then (plan-2215).
   */
  get strategyFrame(): boolean { return this._renderLoopController.strategyFrame; }

  /**
   * Run an extra off-screen render outside the main pass (e.g. from a plugin's
   * `onRender`). For the duration of `fn` the ground reflector is hidden (its
   * `onBeforeRender` would re-render the whole scene), the global section
   * clipping (`renderer.clippingPlanes`) and XR are disabled, and
   * `scene.matrixWorldAutoUpdate` stays off — the world matrices are walked at
   * most once per frame (the main pass already did it when it ran). Everything,
   * including the active render target and `autoClear`, is restored in a
   * `finally`, also when `fn` throws (the error propagates).
   *
   * Returns `false` without running `fn` while a video capture is running
   * (the capture owns the frame) and under a WebGPURenderer (`fn` receives a
   * classic `WebGLRenderer`). The draw calls of the pass are booked in the
   * frame stats of the calling context (`plugins` for `onRender`).
   */
  renderAuxiliaryPass(fn: (renderer: WebGLRenderer, scene: Scene) => void): boolean { return this._renderLoopController.renderAuxiliaryPass(fn); }

/** Create a component node at runtime (op-log `addNode`). Returns false if the
   *  scene isn't loaded or the parent is missing. */
  createComponentNode(spec: RuntimeNodeSpec, nodeId?: string): boolean {
    return this._createRuntimeNode(spec, nodeId) !== null;
  }

  /** {@link createComponentNode} returning the node itself (plan-681 `replaceRuntimeSubtree`). */
  private _createRuntimeNode(spec: RuntimeNodeSpec, nodeId?: string): Object3D | null {
    if (!this.registry || !this.signalStore || !this.transportManager) return null;
    // plan-2695: a component type of an inactive feature starts it; construction never waits.
    this.features?.startForComponentTypes?.(Object.keys(spec.components));
    // plan-769 Phase 2: `nodeId` = the node's runtime identity from its op's id map.
    return createRuntimeNode({
      registry: this.registry, signalStore: this.signalStore, scene: this.scene,
      transportManager: this.transportManager, gizmoManager: this.gizmoManager,
      lampManager: this.lampManager, sceneButtonManager: this.sceneButtonManager,
      webLabelManager: this.webLabelManager,
      energyChainManager: this.energyChainManager,
      chainManager: this.chainManager,
      ribbonManager: this.ribbonManager,
      textureScrollManager: this.textureScrollManager,
      transparency: this.transparency,
      machiningManager: this.machiningManager,
      collisionManager: this._collisionSlot,
      dropManager: this.dropManager,
      errorStore: this.errorStore,
      instructionStore: this.instructionStore, outlineManager: this.outlineManager,
      highlighter: this.highlighter,
      reapply: this.signalReapply,
      events: this,
    }, spec, nodeId);
  }

  /** Remove an op-created node (op-log `removeNode` / inverse of addNode). */
  removeComponentNode(nodePath: string): void {
    if (this.registry) removeRuntimeNode(this.registry, nodePath);
  }

  /** Re-resolve every IKPath's target list — call after op-created target nodes
   *  are added/removed so the runtime path picks them up (they don't exist when
   *  the IKPath first init()s during loadGLB). */
  rebuildIKPaths(): void {
    const reg = this.registry;
    if (!reg) return;
    // Runtime-created project paths need the same simulation membership as
    // loaded paths; derive it from the registry after each structural edit.
    this.ikPaths = reg.getAll<RVIKPath>('IKPath').map(({ instance }) => instance);
    const paths: RVIKPath[] = [];
    for (const instance of this.ikPaths) {
      if (instance.rebuildTargets(reg, null)) paths.push(instance);
      instance.reapplyConfig('RobotIK');
    }
    if (paths.length) this.emit('ik-paths-rebuilt', { paths, reason: 'structure' });
  }

  /** The ground plane mesh, or null if ground was disabled. */
  get groundMesh(): Mesh | null { return this._visualSettingsController.groundMesh; }

  /**
   * Resize + reposition the checker floor disc (and its reflection mirror) to a
   * given centre and full extent. The 200×200 fade plane is scaled so its
   * inscribed-circle radius equals FLOOR_FADE_END_RATIO × half-extent, the
   * checker `repeat` keeps one square = `_groundSquareSize` (scale-derived,
   * plan-515 F10: 1-2-5 series ≈ min(0.5 m, maxDim / 10), 0.5 m without
   * content — independent of the authoring floor extent), and the reflector
   * tracks the same scale/position. Single source of truth for floor sizing —
   * called from loadModel (exact model fit), loadEmptyScene (playground), and
   * the layout-content grow pass.
   *
   * @param center World-space centre; only X/Z are used (floor stays at y=0).
   * @param fullExtent Floor full extent in metres (max of width/depth).
   */
  private _updateGroundPlane(center: Vector3, fullExtent: number): void { return this._visualSettingsController._updateGroundPlane(center, fullExtent); }

  /** Metres per ground checker square — derived from the scene scale (plan-515 F10). */
  get groundSquareSize(): number { return this._visualSettingsController.groundSquareSize; }

  /**
   * Scene scale changed (plan-515 F10): new checker square and — for content —
   * a shadow camera fitted to the new bounds. Runs inside `SceneScale.get()`
   * (frame loop), so only cheap writes + dirty flags.
   */
  private _onSceneScaleChanged(s: SceneScaleSnapshot): void { return this._visualSettingsController._onSceneScaleChanged(s); }

  /**
   * Fit the directional light's shadow camera to content of `maxDim` around
   * `center` (plan-515 F10): pad = max(1.2·maxDim, 0.05), near =
   * max(maxDim/1000, 1e-4), far = max(4·maxDim, 0.5), sun 2·maxDim away.
   * Light direction matches the Unity realvirtual Sun prefab: euler
   * (72.82, -150.577, -106.188) → FROM direction (0.145, 0.955, -0.257).
   */
  private _fitShadowCameraToScale(center: Vector3, maxDim: number): void { return this._visualSettingsController._fitShadowCameraToScale(center, maxDim); }

  /**
   * Registers the operator-window overlay (plan-543) once, the first time a
   * model carries a `WebOperatorPanel`. Dynamic import: the viewer core stays
   * React-free, a model without a panel never loads it.
   */
  private _ensureOperatorPanelUi(): void {
    if (this._operatorPanelUi) return;
    this._operatorPanelUi = import('./hmi/operator-devices/WebOperatorPanelHost')
      .then((m) => { this.uiRegistry.register(m.WEB_OPERATOR_PANEL_UI); })
      .catch((e) => {
        this._operatorPanelUi = null;
        console.warn('[RVViewer] operator panel overlay failed to load:', e);
      });
  }

  /** Queue a floor re-fit on the next animation frame (debounces drag bursts). */
  private _queueGroundFit(): void { return this._visualSettingsController._queueGroundFit(); }

  /**
   * The USER's ground setting (Visual tab, stored visual settings). No-op if ground was disabled
   * at construction. Whether the floor is actually drawn also depends on {@link suppressGround} —
   * see {@link groundVisible}.
   */
  get groundEnabled(): boolean { return this._visualSettingsController.groundEnabled; }
  set groundEnabled(v: boolean) { this._visualSettingsController.groundEnabled = v; }

  /** Whether the ground plane is drawn right now: user setting AND no plugin suppressing it. */
  get groundVisible(): boolean { return this._visualSettingsController.groundVisible; }

  /**
   * Hide the viewer's ground plane (and its mirror) on behalf of `owner`, independent of the
   * user's setting — for a model that brings its own floor (an aerial plate, a hall floor) where
   * the viewer's plane only z-fights with it. Re-applying the visual settings cannot undo it, the
   * user's setting is left untouched, and the floor returns once every owner has released it.
   * Owners are counted by name, so a plugin calls `suppressGround(name, false)` on dispose.
   */
  suppressGround(owner: string, on: boolean): void { return this._visualSettingsController.suppressGround(owner, on); }

  /** Scene fixtures and environment lighting for on-demand features. */
  get sceneVisuals(): SceneVisuals { return this._visualSettingsController; }

  /** The one place ground + mirror visibility is decided (user setting, reflections, suppressors). */
  private _syncGroundVisibility(): void { return this._visualSettingsController._syncGroundVisibility(); }

  /** Whether the drive axis gizmo overlay is shown on selected Drive nodes
   *  (plan-249). Read per frame by DriveAxisGizmoPlugin, which rebuilds/clears
   *  the current selection's gizmos on change. */
  private _showDriveAxisGizmo = true;
  get showDriveAxisGizmo(): boolean {
    return this._showDriveAxisGizmo;
  }
  set showDriveAxisGizmo(v: boolean) {
    if (this._showDriveAxisGizmo === v) return;
    this._showDriveAxisGizmo = v;
    this._renderDirty = true;
  }

  /**
   * Floor brightness multiplier (0 = black, 1 = default, 2 = double).
   * Combined with `groundColor` in the material tint:
   *     mat.color = groundColor × groundBrightness   (component-wise)
   * so a white ground at brightness 1 reproduces the original look, and a
   * green ground at brightness 1 reads as the green hue at full intensity.
   */
  get groundBrightness(): number { return this._visualSettingsController.groundBrightness; }
  set groundBrightness(v: number) { this._visualSettingsController.groundBrightness = v; }

  /**
   * Floor base color as `#rrggbb` hex. Combined with `groundBrightness` in the
   * material tint (color × brightness). Default '#ffffff' (white) so brightness
   * acts as a uniform gray scaler exactly as before.
   */
  get groundColor(): string { return this._visualSettingsController.groundColor; }
  set groundColor(hex: string) { this._visualSettingsController.groundColor = hex; }

  /**
   * Scene background brightness multiplier (0 = black, 1 = default gray, 2 = white).
   * Scales the base 0x9a9a9a gray uniformly so brightness=1 reproduces the original look.
   */
  get backgroundBrightness(): number { return this._visualSettingsController.backgroundBrightness; }
  set backgroundBrightness(v: number) { this._visualSettingsController.backgroundBrightness = v; }

  /**
   * Floor checker pattern contrast multiplier (0 = flat midgray, 1 = default, 2 = doubled spread).
   * Regenerates the checker CanvasTexture in place.
   */
  get checkerContrast(): number { return this._visualSettingsController.checkerContrast; }
  set checkerContrast(v: number) { this._visualSettingsController.checkerContrast = v; }

  /**
   * Whether the optional floor reflection is active. No-op when there is no
   * reflector (WebGPU backend or ground disabled at construction). When on, the
   * checker floor is made partly transparent so the mirror beneath reads
   * through.
   */
  get reflectionEnabled(): boolean { return this._visualSettingsController.reflectionEnabled; }
  set reflectionEnabled(v: boolean) { this._visualSettingsController.reflectionEnabled = v; }

  /** Register a mirror (either implementation) under the checker plane. */
  private _installGroundReflector(reflector: GroundReflector): void { return this._visualSettingsController._installGroundReflector(reflector); }

  /**
   * WebGPURenderer paths: create the TSL floor mirror once the TSL module is
   * loaded (the pre-warm runs after `create()`), then never again. Called from
   * the render loop; a no-op on WebGL, without a ground plane, or once done.
   */
  private _ensureGroundReflectorTsl(): void { return this._visualSettingsController._ensureGroundReflectorTsl(); }

  /**
   * Floor reflection strength (0 = none, 1 = full mirror). Drives both the
   * mirror's reflection brightness and how transparent the checker floor
   * becomes, so the two move together with no muddy dark-mirror artifact.
   */
  get reflectionStrength(): number { return this._visualSettingsController.reflectionStrength; }
  set reflectionStrength(v: number) { this._visualSettingsController.reflectionStrength = v; }

  /**
   * Floor reflection blur / gloss (0 = sharp mirror, 1 = soft frosted gloss).
   * Softens the reflection with a separable Gaussian; 0 skips the blur passes.
   */
  get reflectionBlur(): number { return this._visualSettingsController.reflectionBlur; }
  set reflectionBlur(v: number) { this._visualSettingsController.reflectionBlur = v; }

  /**
   * Cancel any in-progress camera animation immediately.
   * Used by FPV to prevent the animation overwriting the camera position.
   */
  cancelCameraAnimation(tag?: string): void {
    // No tag = cancel any animation (historical); a tag cancels only its own flight (plan-520).
    this._cameraManager.cancelCameraAnimation(tag);
  }

  // ─── Shared View Mode ────────────────────────────────────────────

  /** Whether shared view mode is active (camera controlled by remote operator). */
  private _sharedViewActive = false;
  get sharedViewActive(): boolean { return this._sharedViewActive; }

  /**
   * Enable or disable shared view mode — used by multiuser shared view.
   * When active: controls disabled, raycast disabled, _isOrbiting cleared.
   * When inactive: controls and raycast re-enabled.
   *
   * Rejects toggle if FPV or XR is active (returns false).
   * ALWAYS use this method instead of writing controls.enabled directly.
   *
   * @returns true if the toggle was applied, false if rejected.
   */
  setSharedViewMode(active: boolean): boolean {
    // Check FPV conflict
    const fpv = this.getPlugin<{ id: string; toggle(): void }>('fpv');
    if (active && fpv && (this as unknown as { _fpvActive?: boolean })._fpvActive) return false;

    // Check XR conflict
    const xr = this.getPlugin('webxr') as { isPresenting?: boolean } | undefined;
    if (active && xr?.isPresenting) return false;

    this._sharedViewActive = active;
    this.controls.enabled = !active;
    this._isOrbiting = false;
    this.raycastManager?.setEnabled(!active);
    this.controls.update();
    this._renderDirty = true;
    return true;
  }

  // ─── Simulation Pause ────────────────────────────────────────────

  /**
   * Pause or resume the fixed-timestep simulation with a named reason.
   *
   * Multiple reasons can hold a pause simultaneously (AR placement, layout edit,
   * shared-view session, user-initiated pause button, layout-planner drag, etc.).
   * The simulation resumes only after every reason has released its hold.
   *
   * Rendering is unaffected — onRender still fires each frame, so the 3D view,
   * highlights, gizmos, and camera passthrough stay live. Only `onFixedUpdate`
   * is skipped, which freezes drives, transport surfaces, sensors, logic steps,
   * physics, sources, and sinks.
   *
   * Plugins can subscribe to `'simulation-pause-changed'` to react to transitions
   * (e.g. disconnect WebSocket commands, stop signal polling, dim the scene).
   *
   * @param reason  Short, stable identifier per caller — e.g. `'ar-placement'`,
   *                `'layout-edit'`, `'user'`, `'shared-view'`. Same reason can be
   *                set/cleared multiple times; only the set state matters.
   * @param paused  `true` to request pause, `false` to release this reason.
   */
  setSimulationPaused(reason: string, paused: boolean): void { return this._simulationController.setSimulationPaused(reason, paused); }

  // ─── Source Floor-Marker Visibility (plan-181) ─────────────────────
  //
  // Toggles the always-visible floor ring + label sprite under each
  // `RVSource`. Visibility-only (no rebuild) so the toggle is cheap and
  // safe to flip from the settings UI on every interaction.

  /** Unsubscribe handle for the source-markers reactive store. */
  private _sourceMarkersUnsub: (() => void) | null = null;

  /** Unsubscribe handle for the vanish-MUs reactive store. */
  private _vanishMUsUnsub: (() => void) | null = null;

  /**
   * Show or hide the floor markers under every Source in the current
   * scene. Persists the choice to localStorage via the
   * `'rv-source-markers-visible'` key.
   *
   * Idempotent — calling with the same value as already stored is a no-op
   * from the user's perspective (the reactive subscriber would not fire).
   * For consistency this method always re-applies the visibility to every
   * source's marker, even when the persisted value didn't change, so a
   * just-loaded scene picks up the current state immediately.
   */
  setSourceMarkersVisible(visible: boolean): void {
    setSourceMarkersVisibleStore(visible);
    this._applySourceMarkersVisible(visible);
  }

  /** Walk every source in the current transport manager and apply the flag.
   *  AND-gated with the 'markers' overlay category (plan-250): the user's
   *  source-marker setting is the fine control, the category is the overriding
   *  master switch. */
  private _applySourceMarkersVisible(visible: boolean): void {
    const tm = this.transportManager;
    if (!tm) return;
    const eff = visible && isOverlayVisible('markers');
    for (const source of tm.sources) {
      source.setMarkerVisible?.(eff);
    }
  }

  /**
   * Wire the reactive `'rv-source-markers-visible'` store to the loaded
   * scene's Sources. Called once after the scene loads so the initial
   * value is applied AND subsequent settings-panel changes propagate
   * without callers having to wire it themselves.
   *
   * Safe to call multiple times — re-subscribing replaces the prior
   * handle.
   */
  private _installSourceMarkersBinding(): void {
    this._sourceMarkersUnsub?.();
    // Apply current value once so freshly-loaded sources reflect the
    // persisted setting.
    this._applySourceMarkersVisible(getSourceMarkersVisible());
    this._sourceMarkersUnsub = subscribeSourceMarkersVisible(() => {
      this._applySourceMarkersVisible(getSourceMarkersVisible());
    });
    // Re-apply when the 'markers' overlay category is toggled (plan-250).
    const offOverlay = subscribeOverlayVisibility(() => {
      this._applySourceMarkersVisible(getSourceMarkersVisible());
    });
    const prevUnsub = this._sourceMarkersUnsub;
    this._sourceMarkersUnsub = () => { prevUnsub(); offOverlay(); };
  }

  // ─── Vanish MUs at end of line ─────────────────────────────────────
  //
  // When ON, an MU that leaves all transport surfaces (ran off the end of the
  // line, no successor belt) is deleted after a short delay. Toggled from the
  // Layout-Planner toolbar; the flag lives on the transport manager.

  /**
   * Enable/disable end-of-line MU vanishing. Persists to localStorage and
   * pushes the flag onto the live transport manager.
   */
  setVanishMUs(enabled: boolean): void {
    setVanishMUsStore(enabled);
    this._applyVanishMUs(enabled);
  }

  /** Push the vanish flag onto the current transport manager (no-op if none). */
  private _applyVanishMUs(enabled: boolean): void {
    if (this.transportManager) this.transportManager.vanishMUsAtEndOfLine = enabled;
  }

  /**
   * Wire the reactive vanish-MUs store to the loaded scene's transport manager.
   * Called once after a model loads so the persisted value is applied to the
   * fresh manager and later toggles propagate without callers wiring it.
   * Safe to call multiple times — re-subscribing replaces the prior handle.
   */
  private _installVanishMUsBinding(): void {
    this._vanishMUsUnsub?.();
    this._applyVanishMUs(getVanishMUs());
    this._vanishMUsUnsub = subscribeVanishMUs(() => {
      this._applyVanishMUs(getVanishMUs());
    });
  }

  /**
   * Force-clear pause reasons. Intended as a last-resort dev/debug escape
   * when a plugin leaked its pause-reason (e.g. crashed before `dispose()`
   * could release it). Logs a warning so leaks are observable in production.
   *
   * @param reason  If provided, only that reason is removed. If omitted,
   *                ALL active pause reasons are cleared.
   */
  clearPauseReasons(reason?: string): void { return this._simulationController.clearPauseReasons(reason); }

  private _emitPauseChanged(reason: string): void { return this._simulationController._emitPauseChanged(reason); }

  /** True if any reason is currently holding the simulation paused. */
  get isSimulationPaused(): boolean { return this._simulationController.isSimulationPaused; }

  /** Snapshot of active pause reasons (for diagnostics / UI badges). */
  get simulationPauseReasons(): readonly string[] { return this._simulationController.simulationPauseReasons; }

  /**
   * Reset the running model to its freshly-loaded "start" state — like a reload,
   * but without re-fetching/re-parsing the GLB. Every component restores its
   * internal variables and state to the start.
   *
   * Three phases, surfaced as events so components (and plugins) can react:
   *
   * 1. **`'simulation-reset'`** — components restore their internal state to the
   *    start: behaviors (Conveyor / Turntable / ChainTransfer) reset their FSM,
   *    part counters, timers and routing bookkeeping; drives snap back to their
   *    authored `StartPosition` (`RVDrive.reset()`); conveyor belt textures
   *    rewind. Then the engine-level state is cleared: live MUs, sensor
   *    occupancy, sources, grips and counters (`transportManager.reset()`),
   *    LogicSteps to `Idle` (`logicEngine.reset()`), and the active DES executor.
   * 2. **`'simulation-resetstat'`** — statistics accumulators are cleared
   *    (registrations persist). Also fired standalone for DES stat-only resets.
   * 3. **`'simulation-start'`** — components (re)start from the clean state
   *    (e.g. conveyors re-assert `Run = true`). Then the LogicSteps restart
   *    (`logicEngine.start()`, every root from its first step — the same as
   *    after a load), so a sequence keeps running after the reset.
   *
   * Intentionally leaves untouched:
   * - **Signals** are NOT blanket-reset: that would fight Live mode (Unity / PLC
   *   stream) where the next tick overwrites them anyway. Instead each component
   *   re-establishes only the signals it OWNS in its `onReset` / `onStart`
   *   handler (e.g. a conveyor zeroes `PartCount`, re-asserts `Run`).
   * - **Pause state**: untouched. Reset can be invoked while paused or running.
   *
   * plan-538 F6 — the I/O contract, in this order:
   * 1. the outputs owned by the logic roots that are active for the current
   *    connection state go back to their GLB start value
   *    (`logicEngine.resetOwnedOutputs()`);
   * 2. component feedback is re-initialised from the plant state — sensors and
   *    zones right after the pre-placed MUs are back ({@link refreshPlantFeedback}),
   *    cylinders in their `simulation-start` handler;
   * 3. externally controlled signals (bound, forced, remote-owned) are never
   *    written by any of this;
   * 4. then the roots start, each only when active for the connection state.
   */
  resetSimulation(): void { return this._simulationController.resetSimulation(); }

  /**
   * plan-2319: true from just before `simulation-reset` until just before
   * `simulation-reset-complete` of a reset that really runs (read-only).
   */
  get simulationResetInProgress(): boolean { return this._simulationController.simulationResetInProgress; }
  /** plan-2319: counts the resets that really ran (raised with {@link simulationResetInProgress}). */
  get simulationResetSeq(): number { return this._simulationController.simulationResetSeq; }

  /**
   * plan-2330 Phase 3a - apply the MAIN model's fixed step (`SceneSettings.fixedTimeStepHz`
   * on its root; absent -> 60 Hz) to the loop and refresh the step problems. Runs at model
   * load (before `onModelLoaded`) and at the top of every simulation reset - never mid-run,
   * so a step edited while the simulation runs waits for the next reset (inspector-editors 6).
   * Defensive like {@link resetSimulation}: narrow fake viewers carry no loop.
   */
  private _applyModelSimStep(): void {
    const loop = this.loop as SimulationLoop | undefined;
    if (!loop || typeof loop.setFixedTimeStepHz !== 'function') return;
    const step = readModelSimStepHz(this.currentModel ?? null);
    if (this._simRealtime) this._simRealtime.applyModelHz(step.hz);
    else loop.setFixedTimeStepHz(step.hz);
    reportSimStepInvalid(step);
    RVViewer.prototype._reportPlacementSimSteps.call(this);
    notifySimStepChanged();
  }

  /**
   * plan-2330 Phase 3a: re-check placed models' own steps (they are ignored, finding 3).
   * The check is imported on use (start-path budget); a result for a model that is no
   * longer on screen is dropped.
   */
  private _reportPlacementSimSteps(): void {
    const loop = this.loop as SimulationLoop | undefined;
    if (!loop) return;
    const root = this.currentModel ?? null;
    void import('./engine/rv-sim-step-placement').then((m) => {
      if ((this.currentModel ?? null) !== root) return;
      const step = readModelSimStepHz(root);
      const hz = this._simRealtime?.modelHz ?? loop.fixedTimeStepHz;
      m.reportSimStepProblems({ ...step, hz }, m.findPlacementStepConflicts(root, hz));
    }).catch((e) => console.warn('[sim-step] placement check failed:', e));
  }

  /** The phases of {@link resetSimulation} between the hold check and the complete event. */
  private _runSimulationResetPhases(): void { return this._simulationController._runSimulationResetPhases(); }

  /**
   * Plan 194 P6 — public accessor for the unified SimulationKernel.
   *
   * Returns the active kernel, building it on demand once a model is loaded
   * (so the Sim mode-toggle UI can read mode / `hasDesRunner()` even before
   * the first fixed tick). Returns `null` when no model is loaded yet — the
   * toggle then renders nothing. The UI imports only this + the public kernel
   * facade (never the private `DESRunner`, Plan 194 V7).
   */
  get simulationKernel(): SimulationKernel | null { return this._simulationController.simulationKernel; }

  /**
   * Plan 201 (E2) — the single authoritative simulation clock in seconds.
   * Continuous path: accumulated `dt` per fixed step. Unified DES mode: the DES
   * executor's event time (so time jumps are reflected). This is the clock every
   * component's `StateStatistics` reads (`clockFn = () => viewer.simTime`).
   */
  get simTime(): number { return this._simulationController.simTime; }

  /** Live continuous-loop performance snapshot, reused by the load meter. */
  get simLoad(): SimLoadSnapshot { return this._simulationController.simLoad; }

  /**
   * Plan 632 — monotonic count of fixed steps (incremented once per
   * `fixedUpdate`, catch-up steps of one render frame included; never reset).
   * The continuous Agv fleet keys its shared per-step clock advance on it
   * (`BindContextHost.fixedStepCount`).
   */
  get fixedStepCount(): number { return this._simulationController.fixedStepCount; }

  /**
   * Plan 194 P1 — lazily build (or return) the unified SimulationKernel,
   * reusing the viewer's EXISTING transportManager + behaviors. Returns null
   * when no transportManager/model is loaded yet.
   */
  /**
   * plan-516 sim start of the pre-placed MUs: register them (and resolve their
   * collider loads) with the transport manager — only with the logic active,
   * only in continuous mode (DES activation is plan-519) and never in a
   * multiuser client session (the plugin sets `preplacedActivationBlocked`).
   * Idempotent — the manager ignores a second call while they are active.
   */
  private _activatePreplacedMUs(): void { return this._simulationController._activatePreplacedMUs(); }
  /** plan-791 (`PlacementHost`): false in an authoring document — a placement's authored MUs are shown there, never simulated. */
  get simulatesPreplacedMUs(): boolean { return this._lastLoadResult?.preplacedClassification?.enabled !== false; }

  /**
   * Hands the DES runner factory to the simulation (plan-652 Phase 3). Called by the
   * on-demand DES feature's body; a kernel that already exists gets it at once, a
   * later one is built with it. Idempotent.
   */
  setDesRunnerFactory(factory: DesRunnerFactory): void { return this._simulationController.setDesRunnerFactory(factory); }

  /**
   * Installs the collision manager (plan-781 F21). Called by the on-demand
   * `collision` feature's body; replays what the registrar slot buffered and wires
   * the model that is already loaded (late activation). Idempotent.
   */
  installCollisionManager(manager: RVCollisionManager): void {
    if (this._collisionManager) return;
    this._collisionManager = manager;
    this._collisionSlot.install(manager);
    if (this.signalStore) this._wireCollisionModel(this.signalStore, this.transportManager);
  }

  /** (Re)wires the collision manager to one model — its signals, events and MU grid. */
  private _wireCollisionModel(signalStore: SignalStore, transportManager: RVTransportManager | null): void {
    const manager = this._collisionManager;
    if (!manager) return;
    manager.attachSignals(signalStore);
    // plan-781: the events the bodies follow — `simulation-reset` retakes the
    // start baseline, a visibility change re-splits hidden owners, placements
    // (and the registry's release) change which chunks exist. Dropped again by
    // `collisionManager.clear()` on the next model change.
    manager.attachEvents((event, cb) => this.on(event, cb));
    manager.invalidate();
    manager.setMUQuery(transportManager);
  }

  /**
   * Imports the DES runner module and registers its factory; resolves `true` when a
   * runner is available. A lazy fallback for callers that need a runner without
   * the feature activation (test viewers); the on-demand DES feature does not
   * need it. Dynamic on purpose: no DES code in the entry chunk (plan-652).
   */
  loadDesRunnerFactory(): Promise<boolean> { return this._simulationController.loadDesRunnerFactory(); }

  private _getKernel(): SimulationKernel | null { return this._simulationController._getKernel(); }

  // ─── DES scene generation (plan-645 L4 / L5) ──────────────────────
  private _sceneGeneration = 0;

/**
   * plan-687 → plan-681: true while a structural transaction withholds rebinds.
   * Constant `false` until plan-681 Phase 3 replaces the body with its depth
   * counter — ONE predicate for all three origins of a rebind, so 681 does not
   * have to find them again.
   */
  private _desRebindHeld(): boolean { return this._simulationController._desRebindHeld(); }

  /**
   * True while a structural transaction is open ON THE CURRENT DOCUMENT. A
   * transaction left open on a replaced document (its owner still awaiting)
   * holds nothing of the new one — neither its rebinds nor its resets (Codex
   * review #2).
   */
  private _structuralEditHolds(): boolean { return this._simulationController._structuralEditHolds(); }

  /**
   * plan-687 → plan-681: read-and-clear the owed rebind, cancelling a waiting
   * job (which the caller then owns). Nothing in plan-687 calls this but the
   * tests; plan-681 calls it when opening and when closing the outermost
   * `structuralEdit` and settles it against its own "rebind due" so the
   * transaction performs EXACTLY one.
   */
  private _takeDesRebindDue(): boolean { return this._simulationController._takeDesRebindDue(); }

  /** Scene generation of the material-flow content (plan-645 L4; diagnostics / tests). */
  get sceneGeneration(): number { return this._sceneGeneration; }

  // ─── Structural transaction (plan-681 §2.3) ───────────────────────
  //
  // A plant that changes its STRUCTURE (the PalletYard size) does it in one
  // transaction: placements are added and removed, the generated path graph is
  // replaced, and only when everything is in place does the simulation restart
  // ONCE. While the transaction is open it withholds every automatic restart:
  // the plan-645 auto-rebind (all three origins funnel through
  // `_desRebindHeld()`), and `resetSimulation()` itself — which is where the
  // path-verb resets end up too. Closing the outermost transaction performs
  // exactly one `resetSimulation()` (with a raised scene generation when content
  // or paths changed, so the DES runner rebinds exactly once). Spike 2026-10-25
  // (plan-681 §Spike-Ergebnis): S2/S4 — one rebind, no `bound` before the close.

  /** Depth of open {@link structuralEdit} calls (nestable). */
  private _seDepth = 0;
  /** A rebind is owed when the outermost transaction closes. */
  private _seRebindOwed = false;
  /** A `resetSimulation()` was withheld. */
  private _seResetOwed = false;
  /** The document the outermost transaction was opened on — no flush onto another one. */
  private _seDocument: { load: number; model: Object3D | null; generation: number } | null = null;
  /** The path objects at the opening — register/unregister of the network notify nobody. */
  private _sePathsAtOpen: readonly RVPath[] | null = null;
  /** Diagnostics: what transactions withheld and flushed (tests, `web_status`). */
  readonly structuralEditStats = { opened: 0, heldResets: 0, flushes: 0, flushedRebinds: 0, droppedOnDocumentChange: 0 };

  /** True while a {@link structuralEdit} transaction is open. */
  get inStructuralEdit(): boolean { return this._seDepth > 0; }

  /**
   * Run `fn` as ONE structural change (plan-681 §2.3). Nestable; only the
   * outermost close flushes. Withholds the plan-645 auto-rebind and every
   * `resetSimulation()` while open; on the close of the outermost transaction —
   * also when `fn` throws — follows at most ONE `resetSimulation()`, preceded by
   * a raised scene generation when placements or paths changed. Bound to the
   * document it was opened on: when that document was replaced meanwhile,
   * nothing is flushed (the new load binds itself). A withholding mechanism,
   * not an undo — a thrown `fn` leaves whatever it already changed (the owner
   * restores its previous structure INSIDE the transaction, plan-681 A3).
   */
  async structuralEdit<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this._seDepth === 0) {
      // Rebind race (Gate-R1 #3): a rebind already scheduled or owed before the
      // opening is taken over here and performed by the close.
      this._seRebindOwed = this._takeDesRebindDue();
      this._seResetOwed = false;
      this._seDocument = { load: this._loadGeneration, model: this.currentModel, generation: this._sceneGeneration };
      this._sePathsAtOpen = getDefaultPathNetwork().all().slice();
      this.structuralEditStats.opened++;
    }
    this._seDepth++;
    try {
      return await fn();
    } finally {
      this._seDepth--;
      if (this._seDepth === 0) this._closeStructuralEdit();
    }
  }

  /** The close of the outermost transaction: settle the debts, then at most one reset. */
  private _closeStructuralEdit(): void {
    const doc = this._seDocument;
    const before = this._sePathsAtOpen;
    this._seDocument = null;
    this._sePathsAtOpen = null;
    const reset = this._seResetOwed;
    const owed = this._seRebindOwed;
    this._seRebindOwed = false;
    this._seResetOwed = false;
    const sameDocument = !!doc && doc.load === this._loadGeneration && doc.model === this.currentModel;
    // Another document: its own load binds itself, and a rebind debt that arose
    // meanwhile is THAT document's — left standing, never consumed here (Codex
    // review #2: the old close must not swallow the new document's rebind).
    if (!sameDocument) { this.structuralEditStats.droppedOnDocumentChange++; return; }
    // Content placed / removed in the transaction moved the generation — in any
    // kernel mode (Codex review #4: `_scheduleDesRebind` records no debt outside DES).
    let rebind = this._takeDesRebindDue() || owed || this._sceneGeneration !== doc.generation;
    if (!rebind && before) {
      const now = getDefaultPathNetwork().all();
      if (now.length !== before.length || now.some((p, i) => p !== before[i])) rebind = true;
    }
    if (!rebind && !reset) return;
    this.structuralEditStats.flushes++;
    if (rebind) {
      // The DES runner's start() sees a generation it has not served → exactly
      // one rebindScene (one `reset` + one `bound`). Continuous: one reset.
      this._sceneGeneration++;
      this.structuralEditStats.flushedRebinds++;
    }
    // Structural materialisation still completes in a follower; only its local reset is withheld.
    if (this.followerMode.active) this.followerMode.reassert();
    else this.resetSimulation();
  }

  /**
   * Replace the nodes marked `Generated.owner === owner` (plan-681 §2.2 step 2,
   * A2) by runtime nodes built from `specs`, in order (a spec's `parentPath` may
   * name a node an earlier spec created). Only inside {@link structuralEdit} —
   * outside it throws `structural-edit-required`. No op log, no undo, never
   * saved: the document keeps its source nodes.
   *
   * - `under` scopes the search (default: the whole model); unmarked nodes —
   *   blocks an author placed next to the generated ones — stay where they are.
   * - Every created node carries `Generated: { owner }`, so the next call finds it.
   * - A marked subtree with an UNMARKED authored descendant (an author's node
   *   hung below a generated one) is refused BEFORE anything is removed
   *   (`structural-unmarked-descendant: <path>`) — never silently deleted.
   * - Removal goes through the one primitive `disposeLoadedSubtree` (shared with
   *   plan-628 8.7); the path graph is resolved again afterwards.
   */
  replaceRuntimeSubtree(owner: string, specs: readonly RuntimeNodeSpec[], opts?: { under?: string }): ReplaceRuntimeSubtreeResult {
    if (!this._structuralEditHolds()) throw new Error('structural-edit-required');
    const registry = this.registry;
    const model = this.currentModel;
    if (!registry || !model) throw new Error('structural-no-scene');
    const scope = opts?.under ? registry.getNode(opts.under) : model;
    if (!scope) throw new Error(`structural-scope-missing: ${opts?.under}`);
    const tops: Object3D[] = [];
    const walk = (n: Object3D): void => {
      for (const c of n.children) {
        if (generatedOwnerOf(c) === owner) tops.push(c); else walk(c);
      }
    };
    walk(scope);
    for (const top of tops) {
      top.traverse((d) => {
        if (d === top || generatedOwnerOf(d) === owner) return;
        const rv = d.userData?.realvirtual as Record<string, unknown> | undefined;
        if (rv && typeof rv === 'object' && Object.keys(rv).length > 0) {
          throw new Error(`structural-unmarked-descendant: ${registry.getPathForNode(d) ?? d.name}`);
        }
      });
    }
    for (const top of tops) disposeLoadedSubtree(registry, top);
    const created: Object3D[] = [];
    const failed: string[] = [];
    // Rebuilt components need stable identities (including their DES RNG streams).
    // Keep runtime seeds separate from authored paths and reserve surviving ids.
    const usedIds = new Set<string>();
    model.traverse(n => { const id = identityIdOf(n); if (id) usedIds.add(id); });
    const runtimeNamespace = uuidV5(RV_NODE_ID_NAMESPACE, 'runtime-subtree');
    for (const spec of specs) {
      const key = JSON.stringify([owner, spec.parentPath, spec.name]);
      // An explicit spec.nodeId (e.g. PalletYard 'palletyard-downtime-<name>') wins; otherwise a
      // deterministic uuidV5 seed of owner/parent/name. Both are stable across rebuilds.
      let id = spec.nodeId ?? '';
      if (!id) {
        let suffix = 0;
        id = uuidV5(runtimeNamespace, key);
        while (usedIds.has(id)) id = uuidV5(runtimeNamespace, JSON.stringify([key, ++suffix]));
      }
      usedIds.add(id);
      const node = this._createRuntimeNode({
        ...spec,
        components: { ...spec.components, Generated: { owner } },
      }, id);
      if (node) created.push(node); else failed.push(`${spec.parentPath}/${spec.name}`);
    }
    getDefaultPathNetwork().resolveGraph();
    if (tops.length > 0 || created.length > 0) this._seRebindOwed = true;
    this.markRenderDirty();
    return { removed: tops.length, created: created.length, failed, nodes: created };
  }

  /**
   * Placements inside a structural transaction (plan-681 §2.2 step 3, §2.3):
   * `place` puts an empty reference node under `parentPath` and materialises it
   * through the viewer's instancer (the same path a loaded reference takes),
   * resolving with the node once the instancer is idle — success is checked by
   * the OWNER per id (`placements.instanceOf(node)`), never from the counters
   * (A1). `removePlacement` is the core clean-up of a placement root
   * ({@link disposePlacedRoot}) — no planner needed. Both only inside
   * {@link structuralEdit} (else `structural-edit-required`).
   */
  readonly structural = {
    place: (spec: StructuralPlacementSpec): Promise<Object3D> => {
      if (!this._structuralEditHolds()) return Promise.reject(new Error('structural-edit-required'));
      const parent = this.registry?.getNode(spec.parentPath) ?? null;
      if (!parent) return Promise.reject(new Error(`structural-parent-missing: ${spec.parentPath}`));
      const node = new Object3D();
      node.name = spec.name;
      node.position.fromArray(spec.position);
      node.quaternion.fromArray(spec.quaternion);
      if (spec.scale) node.scale.fromArray(spec.scale);
      const rv: Record<string, unknown> = {
        ...(spec.extras ? JSON.parse(JSON.stringify(spec.extras)) as Record<string, unknown> : {}),
        NodeId: spec.nodeId,
        // plan-780 R4: the ONE writer rule (a project document by id, no path).
        AssetReference: referenceForWrite({ catalogId: spec.assetRef.assetId, glbUrl: spec.assetRef.path }, this._modelLoadController['_currentModelScope']),
      };
      canonicalizeAssetOverridesIn(rv);
      node.userData.realvirtual = rv;
      parent.add(node);
      node.updateMatrixWorld(true);
      markDeferredPlacement(node, spec.nodeId, spec.assetRef.path);
      this.placements.materializeDeferred(collectDeferredPlacements(node, this.currentModelScope));
      return this.placements.whenMaterialized().then(() => node);
    },
    removePlacement: (root: Object3D): void => {
      if (!this._structuralEditHolds()) throw new Error('structural-edit-required');
      disposePlacedRoot(this, root);
      this.markRenderDirty();
    },
  };

  /**
   * Coalesce layout changes in DES into ONE rebind (plan-645 L5). Flushed after
   * the synchronous burst (microtask — works while the sim is paused, too). At
   * the flush the job is dropped unless: same kernel, mode `des`, the runner has
   * not served the target generation yet, and no snapshot restore runs.
   * Semantics like an explicit `rebindScene()`: FastForward stops, the run
   * restarts at t = 0 (same as the path verbs of plan-453).
   */
  private _scheduleDesRebind(): void { return this._simulationController._scheduleDesRebind(); }

  private _cancelDesRebind(): void { return this._simulationController._cancelDesRebind(); }

  // #region NodeFilter
  // ─── Unified Node Filter ──────────────────────────────────────────
  //
  // Marked as a region rather than extracted to a separate service because
  // `filterNodes()` calls `this.emit()` which requires a circular reference
  // back to the viewer. See plan-177 section 2.4 (DESCOPED NodeFilterService)
  // for the rationale.

  private static readonly MAX_HIGHLIGHT_RESULTS = 20;

  /** Current drive search filter string (derived from node filter). */
  private _driveFilter = '';
  get driveFilter(): string { return this._driveFilter; }

  /** Drives matching the current filter (all drives if filter is empty). */
  private _filteredDrives: RVDrive[] = [];
  get filteredDrives(): RVDrive[] { return this._filteredDrives.length > 0 || this._driveFilter ? this._filteredDrives : this.drives; }

  /** Current node search filter string. */
  private _nodeFilter = '';
  get nodeFilter(): string { return this._nodeFilter; }

  /** Nodes matching the current filter. */
  private _filteredNodes: NodeSearchResult[] = [];
  get filteredNodes(): NodeSearchResult[] { return this._filteredNodes; }

  /** Unified search: filters ALL registered nodes. Subscribers extract their subset via events. */
  filterNodes(term: string): void {
    this._nodeFilter = term;
    this._driveFilter = term;

    if (!term.trim()) {
      this._filteredNodes = [];
      this._filteredDrives = [];
      // Restore chart-specific highlights if chart is open
      if (this.driveChartOpen) {
        const nodes = this.drives.map((d) => d.node);
        if (nodes.length > 0) this.highlighter.highlightMultiple(nodes);
      } else if (this.sensorChartOpen) {
        const sensors = this.transportManager?.sensors ?? [];
        const nodes = sensors.map((s) => s.node);
        if (nodes.length > 0) this.highlighter.highlightMultiple(nodes, { includeSensorViz: true });
      } else {
        this.highlighter.clear();
      }
      this.emit('node-filter', { filter: '', filteredNodes: [], tooMany: false });
      this.emit('drive-filter', { filter: '', filteredDrives: [] });
      return;
    }

    const allResults = this.registry?.search(term) ?? [];
    // Apply subscriber type filter from settings
    const settings = loadSearchSettings();
    const results = allResults.filter(r => isTypeEnabled(settings, r.types));
    this._filteredNodes = results;
    const tooMany = results.length >= RVViewer.MAX_HIGHLIGHT_RESULTS;

    // Highlight matching nodes (only if below threshold and highlight enabled)
    if (settings.highlightEnabled && !tooMany && results.length > 0) {
      const nodes = results.map(r => r.node);
      this.highlighter.highlightMultiple(nodes);
    } else {
      this.highlighter.clear();
    }

    // Derive drive-filter from node-filter (backwards compat)
    this._filteredDrives = this.drives.filter((d) =>
      results.some((r) => r.node === d.node)
    );

    this.emit('node-filter', { filter: term, filteredNodes: results, tooMany });
    this.emit('drive-filter', { filter: term, filteredDrives: this._filteredDrives });
  }

  /** Backwards-compatible wrapper. Delegates to filterNodes(). */
  filterDrives(term: string): void {
    this.filterNodes(term);
  }
  // #endregion NodeFilter

  // #region DriveLifecycle
  // ─── Drive lifecycle primitive (plan-411 Phase 1) ─────────────────────────
  //
  // `drives` is the SIM-LOOP tick list (CoreSubsystems.drives iterates it every
  // fixed step). A drive created at runtime — the asset editor's `addComponent
  // Drive` — is useless until it is IN this array, and a removed one must leave
  // it again or it keeps ticking as a ghost (and reappears twice on redo).
  //
  // Membership therefore has exactly ONE mutation point for the runtime path:
  // these two methods. They keep the registry-independent derived state
  // (`filteredDrives`) consistent and announce the change, so the consumers
  // that hold their own view of the collection can re-derive it. The BULK model
  // load stays as it is (`this.drives = result.drives` + `model-loaded`) — it
  // replaces the whole array once and every consumer already handles that event.

  /** Add a drive to the sim-loop tick list. Idempotent: a drive already in the
   *  list is not added twice (redo after undo must not duplicate it).
   *  @returns true when the collection actually changed. */
  addDrive(drive: RVDrive): boolean {
    if (this.drives.includes(drive)) return false;
    this.drives.push(drive);
    this._onDrivesChanged(drive, null);
    return true;
  }

  /** Remove a drive from the sim-loop tick list. No-op when it is not a member.
   *  @returns true when the collection actually changed. */
  removeDrive(drive: RVDrive): boolean {
    const index = this.drives.indexOf(drive);
    if (index < 0) return false;
    this.drives.splice(index, 1);
    // Editor delete / undo of an add: the drive leaves the scene here and
    // clearModel() will never see it again, so its solver context is freed now.
    drive.dispose();
    if (this.focusedDrive === drive) this.clearFocus();
    this._onDrivesChanged(null, drive);
    return true;
  }

  /** Re-derive the filtered subset and announce the collection change. */
  private _onDrivesChanged(added: RVDrive | null, removed: RVDrive | null): void {
    // `filteredDrives` is derived from `drives`; a removed drive must not stay
    // in it (it would keep a disposed instance alive in the drive chart).
    if (this._filteredDrives.length > 0) {
      this._filteredDrives = this._filteredDrives.filter((d) => this.drives.includes(d));
    }
    this.emit('drives-changed', { drives: this.drives, added, removed });
    this.markRenderDirty();
  }
  // #endregion DriveLifecycle

  /** Drive pinned by a card click (shown in tooltip until cleared). */
  focusedDrive: RVDrive | null = null;
  focusedNode: Object3D | null = null;

  // --- Dev Tools stats (polled by React DevToolsTab) ---
  /** Current FPS (updated every 500ms). */
  currentFps = 0;
  /** Current frame time in ms (updated every 500ms). */
  currentFrameTime = 0;
  /** Info from the last GLB load. */
  lastLoadInfo: { glbSize: string; loadTime: string } | null = null;

  /** Pick-path timing sink (raycast/resolve/highlight), polled by DevTools. */
  private readonly _pickMetrics = new PickMetrics();

  /** Load model with progress overlay (set by main.ts bootstrap).
   *  The optional `options.overlay` is forwarded to `loadModel` so the
   *  rv-extras overlay is applied during traversal (no race window).
   */
  /** Typed result returned by the host's progress-aware model loader. */
  loadModelWithProgress: ((url: string, options?: {
    preserveDocumentOpen?: boolean;
    openContext?: DocumentOpenContext;
    overlay?: RVExtrasOverlay;
    /** Stable identity of the model these bytes ARE — see {@link loadModel}. */
    identityUrl?: string;
    /** Bytes the caller already holds; `url` is then only their name. */
    data?: ArrayBuffer;
    /** The scene carries edits — see {@link loadModel}. */
    editedScene?: boolean;
    /** plan-769 Phase 7 — see {@link loadModel}. */
    baselinePlacements?: BaselinePlacementEdits;
    /** plan-2330 Phase 3a-fix-2 — see {@link loadModel}. */
    sceneSettings?: SceneSettingsPatch;
    rootComponents?: RootComponentPatch;
  }) => Promise<ModelLoadOutcome>) | null = null;

  /**
   * Optional gate promise that must resolve before model loading begins.
   * Set by plugins like LoginGatePlugin to defer heavy loading until the
   * user has authenticated — avoids main-thread contention that causes
   * laggy login UI.
   */
  loadGate: Promise<void> | null = null;

  // --- Internal ---
  private replayRecordings: RVReplayRecording[] = [];
  private currentModel: Object3D | null = null;
  private sceneFixtures = new Set<Object3D>();
  private resizeHandler: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;

  /**
   * Plan 201 (E2) — single authoritative simulation clock in seconds. Advanced
   * by `dt` each fixed step in the continuous path; in unified DES mode the
   * `simTime` getter returns the DES executor's event time instead. Reset to 0
   * on model load / clear / resetSimulation. Injected into every component's
   * `StateStatistics` (`clockFn = () => viewer.simTime`).
   */
  private _simTime = 0;
  private dirLight!: DirectionalLight;

  // --- Post-processing (composer on WebGL, TSL pipeline on WebGPU) ---
  // All composer / GTAO / N8AO / Bloom / desat / isolate-overlay state now
  // lives in `_postProcessing` (see PostProcessingManager). The viewer keeps
  // proxy getters/setters below so the 71 external consumers of RVViewer
  // continue to work unchanged. `_composer` and `_ensureComposer` stay as
  // accessors here too because RVOutlineManager talks to them directly
  // (matches the OutlineHostViewer interface contract).
  private _postProcessing!: PostProcessingManager;
  /** @internal — exposed to RVOutlineManager so it can insert OutlinePass. */
  get _composer(): EffectComposer | null { return this._postProcessing.composer; }

  // --- Toon (cel) render mode ---
  // Owns the Std→Toon material swap and the screen-space Sobel outline. Inert
  // unless the active render mode is 'toon'. See RVToonMaterialManager.
  private _toon!: RVToonMaterialManager;

  // --- Wireframe view (asset editor) ---
  // An in-memory view toggle, never persisted and never part of the render
  // mode. It draws only while editor mode is active. See RVWireframeView.
  private readonly _wireframeView = new RVWireframeView();
  /** True while the toggle is on AND editor mode is active (what the frame reads). */
  private _wireframeApplied = false;
  private readonly _isSceneFixture = (node: Object3D): boolean => this.sceneFixtures.has(node);

  /** Diagnostic GPU info — populated synchronously at construction with the
   *  active adapter, then asynchronously merged with high-perf / low-power
   *  probes a tick later (best-effort, see rv-gpu-info.ts). Read via
   *  `getGPUInfo()`; consumers poll. */
  private _gpuInfo: GPUInfo | null = null;

  private constructor(
    container: HTMLElement,
    renderer: Renderer,
    options: RVViewerOptions = {},
  ) {
    super();
    const built = buildRenderer(this, renderer, options);
    this.renderer = built.renderer;
    this.hasCompute = buildCompute(this, renderer);
    this.rendererKind = buildRendererKind(this, renderer);
    this.isWebGPU = buildWebGPU(this);
    this._plannerSignalLinking = buildPlannerSignalLinking(this, options);
    this.scene = buildScene(this, renderer, options);
    this.highlighter = buildHighlighter(this);
    this.faults = buildFaults(this);
    this.outlineManager = buildOutlineManager(this);
    this.gizmoManager = buildGizmoManager(this);
    this.lampManager = buildLampManager();
    this.axisDiagnostics = buildAxisDiagnostics(this);
    this.webLabelManager = buildWebLabelManager();
    this.sceneButtonManager = buildSceneButtonManager(this);
    this.energyChainManager = buildEnergyChainManager();
    this.chainManager = buildChainManager();
    this.ribbonManager = buildRibbonManager(this);
    this.textureScrollManager = buildTextureScrollManager();
    this.ribbonEditorPreview = buildRibbonEditorPreview(this);
    this.machiningManager = buildMachiningManager(this);
    this.dropManager = buildDropManager();
    this.controls = buildControls(this, renderer, container, built.showGround);
    this.loop = buildLoop(this, renderer, container);
    finishBoot(this, container, built.autoResize);
  }

  // ─── Post-Processing Pipeline (composer on WebGL, TSL pipeline on WebGPU) ─────────────────────────
  // The composer + GTAO/N8AO/Bloom/desat/isolate-overlay resources are
  // owned by `_postProcessing` (see PostProcessingManager). The methods
  // and getters below are thin delegations preserved for backwards
  // compatibility with RVOutlineManager and the viewer's own render path.

  /** Whether any post-processing effect is active (determines composer vs
   *  direct render). Always false while a WebXR session is presenting and
   *  always false on WebGPU — see {@link PostProcessingManager.useComposer}. */
  private get _useComposer(): boolean { return this._postProcessing.useComposer; }

  /**
   * Pre-compiles every scene material in parallel (KHR_parallel_shader_compile) and
   * resolves once all programs are linked, so the first frame of a new model does
   * not stall on synchronous program links.
   *
   * Two things make the pre-compile actually count:
   * - It compiles against the render target the frame will draw into. Three keys a
   *   program on the bound target (screen = output colour space + tone mapping,
   *   any offscreen target = linear, no tone mapping — WebGLPrograms.getParameters).
   *   With the composer active the scene pass and the ground mirror both draw into
   *   offscreen targets, so a compile against the screen built variants no frame used.
   * - No frame renders while the programs link (`_compileRenderHold`); one frame in
   *   that window would wait on every pending link synchronously.
   */
  private async _precompileModelShaders(): Promise<void> { return this._modelLoadController._precompileModelShaders(); }

  /**
   * Lazily create the EffectComposer with all post-processing passes.
   * @internal — also called by RVOutlineManager when outlines turn on.
   */
  _ensureComposer(): void { return this._postProcessing.ensureComposer(); }

  /**
   * Mirrors the Section tool's stable plane array to WebGL post-processing
   * override materials. The beauty pass receives the planes per model
   * material; GTAO and outline passes need this explicit companion binding.
   */
  setSectionClippingPlanes(planes: Plane[] | null): void {
    this._postProcessing.setClippingPlanes(planes);
    this._toon.setClippingPlanes(planes);
    this._wireframeView.setClippingPlanes(planes);
    this.outlineManager.setClippingPlanes(planes);
  }

  /**
   * Lazily create the TSL node-post pipeline (WebGPURenderer paths only —
   * plan-271 Phase 3). Mirrors `_ensureComposer()` for the TSL stack.
   * @internal — also called by RVOutlineManager / the toon manager via their
   * host interfaces. Returns null on classic WebGL or when the TSL module
   * pre-warm has not completed.
   */
  _ensureTslPost(): TslPostPipeline | null { return this._postProcessing.ensureTslPost(); }

  /**
   * Three-pass render used when GroupRegistry.isIsolateActive is true:
   *   1. Dim backdrop — everything except the focus layer, through composer if enabled.
   *   2. Semi-transparent white overlay drawn over the dim frame.
   *   3. Focus group drawn crisply on top of the overlay.
   *
   * Caller (render()) saves and restores camera.layers.mask / renderer.autoClear
   * in a try/finally so exceptions can't corrupt global state. The composer,
   * desat, and isolate-overlay resources are all owned by _postProcessing.
   */
  private _renderIsolateMode(): void { return this._renderLoopController._renderIsolateMode(); }

  // ─── Static Factory ──────────────────────────────────────────────────

  /**
   * Create a viewer instance. Always use this instead of `new RVViewer()`.
   * Three renderer paths (plan-271), default is the classic WebGLRenderer:
   *  - 'webgl' (default): classic WebGLRenderer — the proven production path.
   *  - 'webgpu': real WebGPU backend; requires `navigator.gpu`, falls back to
   *    classic WebGL when unavailable or when `init()` fails.
   *  - 'webgpu-gl': WebGPURenderer({ forceWebGL: true }) — TSL/NodeMaterial on
   *    a WebGL2 context (internal test path). Deliberately NO `navigator.gpu`
   *    check here: forceWebGL needs no WebGPU adapter (review finding 4).
   *    Falls back to the classic WebGLRenderer when `init()` fails.
   * `options.useWebGPU: true` is kept as a deprecated alias for
   * `renderer: 'webgpu'`.
   */
  static async create(
    container: HTMLElement,
    options?: RVViewerOptions,
  ): Promise<RVViewer> { return createViewer(container, options, (renderer, container, isTouchDevice, options) => RVViewer._configureAndCreate(renderer, container, isTouchDevice, options)); }

  /** Shared renderer config — called by create() and fallback path. */
  private static _configureAndCreate(
    renderer: Renderer,
    container: HTMLElement,
    _isTouchDevice: boolean,
    options?: RVViewerOptions,
  ): RVViewer { return configureAndCreate(renderer, container, _isTouchDevice, options, (container, renderer, options) => new RVViewer(container, renderer, options)); }

  // ─── Behaviors / Kinematics low-level binding ─────────────────────────

  /**
   * Apply a KinematicsSpec or a bind-callback to the given root subtree.
   *
   * Two forms:
   *   1. `viewer.bind(root, spec)` — applies the spec directly via
   *      {@link applyKinematicsSpec}.
   *   2. `viewer.bind(root, (rv) => { ... })` — runs the callback against a
   *      fresh RVBindContext, accumulates a spec from the calls, and
   *      applies it. Subscriptions (`onFixedUpdate`, `signals.on`,
   *      contextMenu) are NOT auto-disposed in this low-level entry; the
   *      caller may dispose them by listening to `model-cleared`. For
   *      Behavior-files use the BehaviorManager — it disposes for you.
   */
  bind(
    root: Object3D,
    specOrCb: KinematicsSpec | ((rv: RVBindContext) => void),
    opts?: { strict?: boolean; overwrite?: boolean },
  ): KinematizeReport {
    if (typeof specOrCb === 'function') {
      if (bootSkips('behavior-scripts')) return applyKinematicsSpec(root, { strict: opts?.strict, overwrite: opts?.overwrite });
      const accum: KinematicsSpec = {};
      const { ctx } = createBindContext(root, this as unknown as BindContextHost, accum);
      specOrCb(ctx);
      const merged: KinematicsSpec = {
        ...accum,
        strict: opts?.strict ?? accum.strict,
        overwrite: opts?.overwrite ?? accum.overwrite,
      };
      return applyKinematicsSpec(root, merged);
    }
    const merged: KinematicsSpec = {
      ...specOrCb,
      strict: opts?.strict ?? specOrCb.strict,
      overwrite: opts?.overwrite ?? specOrCb.overwrite,
    };
    return applyKinematicsSpec(root, merged);
  }

  // ─── Model Management ─────────────────────────────────────────────────

  /** Current raw rv_sig verification result for the loaded model. */
  getSignatureState(): SignatureState {
    return this._signatureState;
  }

  /** Append components created while a signed model remains gated. */
  registerDeferredLogic(deferred: DeferredLogic): void { return this._simulationController.registerDeferredLogic(deferred); }

  /**
   * Hold the logic of a placement whose OWN signature gates it (plan-757 F6,
   * D8) — whatever the document's state: the components are constructed but
   * neither `init()` nor `onSceneReady()` ran, and the LogicStep subtree is
   * not in the engine. Released together with the document's deferred logic
   * by {@link activateGatedLogic}; dropped with the model otherwise.
   */
  holdPlacementLogic(deferred: DeferredLogic, root: Object3D): void { return this._simulationController.holdPlacementLogic(deferred, root); }

  /**
   * The user's persisted release for THIS model (`isSignatureUnlocked`) — what
   * the loader is told as `allowUntrustedLogic`, exposed so a placement's trust
   * gate weighs the same decision (plan-757 F6).
   */
  get allowUntrustedLogic(): boolean { return this._simulationController.allowUntrustedLogic; }

  /**
   * The viewer-owned subsystems components register with — ONE bag, spread
   * into the loader options and into {@link initContext} (plan-757 F4). A new
   * subsystem is one field in `InitSubsystems` and one line here.
   */
  initSubsystems(): InitSubsystems { return this._simulationController.initSubsystems(); }

  /**
   * The init context of THIS session (plan-757 F4): the free `buildInitContext`
   * over the loaded runtime systems and {@link initSubsystems}. `null` before a
   * model is loaded. Every runtime init of a subtree — a placement, an
   * editor-rebuilt subtree — starts from it and adds only per-source data.
   */
  initContext(): InitContextBase | null { return this._simulationController.initContext(); }

  /**
   * One-shot late Start/onSceneReady transition for invalid or unverifiable
   * signed models. Parallel callers are rejected by the activating CAS state.
   */
  async activateGatedLogic(): Promise<boolean> { return this._simulationController.activateGatedLogic(); }

  private _attachLogicSystems(result: LoadResult): void { return this._simulationController._attachLogicSystems(result); }

  /**
   * plan-769 Phase 6 (D20): the document's OWN LogicSteps, built ONCE against
   * the complete scene, through the function a placement uses
   * (`mergePlacedLogic` — engine created lazily, started with the current
   * connection state, roots added after the start run at once).
   *
   * A step resolves its targets when it is built, so it must not be built
   * before the content it names exists: a `LogicStep_DriveTo` addressed
   * `<p>#<id>` into a placed asset found nothing at `loadGLB` time and ran with
   * `drive = null`. Hence the moment:
   *  - the document places nothing → now (still before `onModelLoaded` and
   *    `'model-loaded'`, exactly where the engine always appeared);
   *  - it does → on THIS load's `'placements-materialized'` (emitted before
   *    any `whenMaterialized()` / `whenSceneReady()` continuation runs, so a
   *    caller awaiting the scene sees the steps). Until then the simulation is
   *    held anyway (`installPlacementsSimHold`) — only resolution moved.
   * A late activation (`activateGatedLogic`) takes the same rule: at once
   * when this load's placements already settled, else on the settle. An
   * overtaken load (newer load, `clearModel`) attaches nothing. Placement
   * content is not part of this merge — each placement brings its own logic
   * (merged or held by the trust gate, `RVLogicEngine.addSubtree` skips
   * placement roots). No rebuild on later layout changes (D21). The moment
   * is public as {@link whenModelLogicBuilt}, released right after the merge.
   */
  private _attachMainLogic(result: LoadResult): void { return this._simulationController._attachMainLogic(result); }

  private _publishSignatureUiState(): void {
    setSignatureUiState({
      signatureState: this._signatureState,
      logicRunState: this.logicRunState,
      modelName: this._signatureModelName,
      signerOrganization: this._signatureSignerOrganization,
      viewer: this,
    });
  }

  /**
   * Trust context of the load currently in flight (plan-386 F17).
   *
   * Valid from the first line of `loadModel`/`loadScene` up to and including
   * plugin `onModelLoaded` dispatch, then restored in a `finally` — on the
   * error path too, so a failed foreign load cannot leave the viewer marked
   * untrusted for the next, legitimate one (§9.2 `trust_ContextResetAfterFailure`,
   * `trust_NormalLoadAfterShareIsTrusted`).
   *
   * Reads `{ trusted: true }` whenever no load is running, which is what makes
   * every existing caller and every explicit user action behave exactly as
   * before.
   */
  get loadTrust(): LoadTrustContext { return this._modelLoadController.loadTrust; }

  /**
   * Provenance of the model currently on screen (plan-423 F6).
   *
   * Unlike {@link loadTrust}, which is a LOAD-TIME context and reads
   * `{ trusted: true }` again the moment the load returns, this survives until
   * the next load. It is what the commissioning trust banner and its revocation
   * read — and the only thing they may read, because a banner asking about a
   * load that has already finished cannot use a value that has already been
   * restored (review finding SOL-R1 F1).
   *
   * Lifecycle: `clearModel()` resets it to {@link LOCAL_PROVENANCE} — which
   * every load runs first, so a FAILED load leaves "no foreign model on screen"
   * rather than the previous model's record. A successful load publishes the
   * parser-byte verdict at the very end, guarded by the load generation so a
   * superseded load cannot publish over its successor.
   */
  get modelProvenance(): ModelProvenance { return this._modelLoadController.modelProvenance; }

  /** Explicit UI consent, replaying the exact current bytes through the normal load. */
  async allowCurrentModelLiveConnections(): Promise<void> { return this._modelLoadController.allowCurrentModelLiveConnections(); }

  /** Publish provenance to the field, the React store and the event bus at once. */
  private _setModelProvenance(next: ModelProvenance): void { return this._modelLoadController._setModelProvenance(next); }

  /**
   * Load a GLB model and start all simulation systems.
   *
   * @param url      GLB URL (file, blob:, or empty-glb URL)
   * @param options  Optional load options (e.g. an rv-extras overlay applied during traversal).
   *
   * `options.trust` supplies intent (plan-386 F17, plan-2346); the loader
   * resolves actual provenance before parsing. This wrapper restores the context
   * around the real load — putting the `try`/`finally` here rather than around
   * the 400-line body keeps the reset impossible to fall out of.
   */
  async loadModel(url: string, options?: {
    /** Shared bytes are self-contained: do not probe adjacent configuration files. */
    selfContained?: boolean;
    overlay?: RVExtrasOverlay;
    data?: ArrayBuffer;
    preserveHierarchy?: boolean;
    /**
     * plan-727 — AUTHORING load: never mutate the GLB node hierarchy (skips
     * kinematic re-parenting). See LoadGLBOptions.preserveAuthoringHierarchy.
     * Deliberately separate from `preserveHierarchy`, the MESH-BAKE flag
     * (editor / STEP-inspection loads keep every source mesh). The embed
     * facade (`rv-embed-viewer.ts`) sets neither: it is a simulating
     * production runtime on the same recipe as this viewer (plan-757).
     */
    preserveAuthoringHierarchy?: boolean;
    /** Stable local filename or URL-derived identity for signature unlock persistence. */
    modelName?: string;
    /** Caller intent only. The loader resolves actual byte trust before parsing. */
    trust?: LoadTrustContext;
    /**
     * The scene this load materialises carries edits (`loadScene`: any op —
     * placements added/moved/removed, nodes, overrides). Can only REMOVE script
     * trust (`rv-script-trust.ts`), never grant it.
     */
    editedScene?: boolean;
    /**
     * plan-2327 F6 — per-load script trust (`rv-script-trust.ts`). Copied into
     * `LoadResult.scriptTrust` BEFORE plugin `onModelLoaded`, so the
     * WebComponent gate decides on THIS load's fact — not on
     * {@link modelProvenance}, which is published only after the plugins ran.
     * Only the `?glb=` share boot passes `'share-main'`; it opens the main
     * document's scripts only, never `allowScripts`, placed content or live
     * binding. A load without it carries no script trust.
     */
    scriptTrust?: LoadScriptTrust;
    /**
     * Identity + trust state to publish as {@link modelProvenance} once the
     * load succeeds (plan-423 F6). Share boot supplies its existing identity;
     * ordinary loads derive provenance from the selected parser bytes.
     *
     * A load OPTION rather than a setter the caller pokes before/after: only
     * the share boot knows the identity, and only the load knows whether it was
     * superseded. Passing it through means the two facts meet at the one place
     * that can honour both.
     */
    provenance?: ModelProvenance;
    receiver?: ReceiverOpenOptions;
    /**
     * The URL these bytes are the model OF, when `url` is only where they came
     * from. A resumed scene body is a `blob:` object URL with a random UUID —
     * a source of bytes, never an identity. Everything keyed by "which model is
     * this" (model plugins, camera presets, the model selector, `?option=`)
     * keys off this instead, or a drafted scene reloads as an unknown model and
     * loses its whole plugin pack.
     */
    identityUrl?: string;
    /**
     * plan-774 F6 — release the previous document with its baked placement
     * assets KEPT for this load (`clearModel({ keepBaked })`); what this load
     * does not claim is retired once its placements settled (an empty
     * document therefore ends the window at once). Default TRUE — any load →
     * the next load of the session; `false` retires every bake at the clear,
     * as a direct `clearModel()` does.
     */
    preserveDocumentOpen?: boolean;
    openContext?: DocumentOpenContext;
    keepBaked?: boolean;
    /** plan-774 F6 — INTERNAL, with `keepBaked`: a descend; see `PlacementInstancer.clearDocument`. */
    holdKept?: boolean;
    /** plan-778 / plan-780 R2: the document is library B's; its references resolve in B ({@link currentModelScope}). */
    library?: { providerId: string; sourceId: string };
    /** plan-2812: exclusive, open-bound source of every reference (`rv-reference-source.ts`). */ referenceSource?: import('./engine/rv-reference-source').ExclusiveReferenceSource;
    /**
     * plan-769 Phase 7 (D23) — moves / removals of placements THIS file holds,
     * by placement id (`materialise().baselinePlacementTransforms` /
     * `removedPlacementIds`). Applied to the loaded tree before any plugin's
     * `onModelLoaded`, so the planner adopts the moved state and never the
     * removed one. `loadScene` passes it for a replayed draft tail.
     */
    baselinePlacements?: BaselinePlacementEdits;
    /**
     * plan-2330 Phase 3a-fix-2 (re-review R2) - the scene settings the replayed op
     * log changed (`materialise().sceneSettings`: present key = touched, `null` =
     * removed). Written onto the main root before the model's fixed step is applied
     * and before any plugin's `onModelLoaded`.
     */
    sceneSettings?: SceneSettingsPatch;
    rootComponents?: RootComponentPatch;
  }): Promise<LoadResult> { return this._modelLoadController.loadModel(url, options); }

  private async _loadModelTrusted(url: string, options?: Parameters<RVViewer['loadModel']>[1]): Promise<LoadResult> { return this._modelLoadController._loadModelTrusted(url, options); }

  private async _loadModelInner(url: string, options?: {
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
    /** plan-2812: exclusive, open-bound source of every reference (`rv-reference-source.ts`). */ referenceSource?: import('./engine/rv-reference-source').ExclusiveReferenceSource;
    baselinePlacements?: BaselinePlacementEdits;
    sceneSettings?: SceneSettingsPatch;
    rootComponents?: RootComponentPatch;
  }, ticket?: LoadTicket): Promise<LoadResult> { return this._modelLoadController._loadModelInner(url, options, ticket); }

  /**
   * Start the asynchronous BVH build for a freshly loaded model (plan-240).
   * Fire-and-forget: never throws into the load path. The build
   *   1. waits two animation frames so the renderer uploads the fresh vertex
   *      buffers BEFORE the worker path transfers (temporarily detaches) them,
   *   2. builds the merged raycast geometries (indirect mode) first, then the
   *      per-mesh BVHs — all sequentially through ONE reused port/worker,
   *   3. aborts silently when the load generation moves on (new load / clear),
   *   4. emits 'raycast-ready' + flags a re-render on completion.
   */
  private _startAsyncBvhBuild(result: LoadResult): void { return this._modelLoadController._startAsyncBvhBuild(result); }

  /**
   * Resolves when no asynchronous BVH build is pending or running (plan-550).
   * During a worker build a mesh's position/index buffers are transferred and
   * therefore unreadable; a consumer that copies CPU geometry (the cinematic
   * scene copy) waits for this first. Bounded by `timeoutMs` — a hidden tab
   * may never fire the two animation frames the build starts after.
   */
  async whenBvhIdle(timeoutMs = 30_000): Promise<void> { return this._modelLoadController.whenBvhIdle(timeoutMs); }

  /**
   * Count the model roots parented to the scene, and warn in dev when there is
   * more than one (plan-442 F4).
   *
   * A second `_rvModelRoot` child is never legitimate: it means a superseded
   * load left its subtree behind, and the symptom the user sees is doubled
   * geometry with parts of it z-fighting itself into invisibility. Cheap
   * enough to call at the end of a mode activation — it walks
   * `scene.children`, not the model — and deliberately NOT wired into the
   * frame loop.
   *
   * @param context Where the check ran, for the log line.
   * @returns the number of model roots currently in the scene.
   */
  checkSingleModelRoot(context: string): number { return this._modelLoadController.checkSingleModelRoot(context); }

  /**
   * Audit every stored node reference of the open document NOW and replace the
   * `reference-unresolved` / `reference-rescued` Problems entries with what it
   * found (plan-610 F9). One registry walk, quiet resolution, no frame-loop work.
   * Cancels a pending coalesced run. Returns `null` without a model.
   */
  auditReferences(): ReferenceAuditResult | null { return this._modelLoadController.auditReferences(); }

  /** The result of the most recent {@link auditReferences} run (`null` = none for this document). */
  get lastReferenceAudit(): ReferenceAuditResult | null { return this._modelLoadController.lastReferenceAudit; }

  /**
   * Run a pending coalesced audit at once (tests, MCP). Returns its result, or
   * `null` when nothing was pending.
   */
  flushReferenceAudit(): ReferenceAuditResult | null { return this._modelLoadController.flushReferenceAudit(); }

  /** Schedules the string-constraint load audit (plan-2454). */
  _scheduleSchemaValueAudit(componentType?: string): void { this._modelLoadController._scheduleSchemaValueAudit(componentType); }
  /**
   * Coalesce edits into ONE audit: everything that happens within the current
   * macrotask (a composite and its notifications, an undo, a whole history
   * replay chained through microtasks) is audited once, right after.
   */
  private _scheduleReferenceAudit(): void { return this._modelLoadController._scheduleReferenceAudit(); }

  private _cancelReferenceAudit(): void { return this._modelLoadController._cancelReferenceAudit(); }

  /**
   * When the audit runs:
   *  - the main model is complete (`model-loaded` — viewer, asset-editor open and
   *    recompose all load through `loadModel`);
   *  - the placements of the load settled (`placements-materialized` — a placement
   *    never passes `model-loaded`, it arrives later);
   *  - layout content came or went OUTSIDE a load (planner drop / delete): while the
   *    instancer still materialises, the settle above covers it — no walk per placement;
   *  - after every structural asset-editor op, forward or inverse (undo / redo /
   *    draft replay all emit `editor-structure-changed`), coalesced;
   *  - after a field edit that holds a reference (fixing a path in the Inspector).
   */
  private _installReferenceAudit(): void { return this._modelLoadController._installReferenceAudit(); }

  /**
   * Every model root currently parented to the scene. Normally this is just
   * `this.currentModel`, but a `_rvModelRoot`-tagged orphan can remain if a
   * previous switch tracked the wrong child as currentModel (see snapshot logic
   * in loadModel) — `clearModel` sweeps all of them.
   */
  private _modelRootsOnScene(): Set<Object3D> { return this._modelLoadController._modelRootsOnScene(); }

  /**
   * Remove the current model and reset all simulation state.
   *
   * `opts.keepBaked` (plan-774 F6 — `loadModel` passes it, true unless told
   * otherwise): the placement instances are released as always, but their
   * BAKED assets stay in the cache for the next load (`PlacementInstancer
   * .clearDocument`). A direct call without it retires every bake.
   */
  clearModel(opts?: { keepBaked?: boolean; holdKept?: boolean }): void { return this._modelLoadController.clearModel(opts); }

  /** Root Object3D of the currently loaded model (null if none). The asset
   *  editor treats this as the asset root it authors into. */
  get currentModelRoot(): Object3D | null { return this._modelLoadController.currentModelRoot; }

  /** URL of the currently loaded model (null if no model loaded). */
  get currentModelUrl(): string | null { return this._modelLoadController.currentModelUrl; }

  /** Load-owned identity, valid before scene-ready consumers (editor handles may still name the previous document). */
  get currentDocumentIdentity(): { projectId: string; documentId: string } | null {
    const url = this._currentModelUrl;
    if (!url || /^(?:blob:|data:)/i.test(url)) return null;
    const project = getProjectStore().getProject();
    const projectId = this.currentModelScope?.sourceId ?? project?.id ?? 'standalone';
    const ownProject = !this.currentModelScope || this.currentModelScope.sourceId === project?.id;
    const document = ownProject ? documentForModelUrl(project, url) : null;
    return { projectId, documentId: document?.id ?? url };
  }

  /**
   * plan-780 R2: the current model's project (library B, or null = open project);
   * its unqualified references resolve there (contract documents-projects 4).
   */
  get currentModelScope(): DocumentScope { return this._modelLoadController.currentModelScope; }

  /** Source facts of the current (or loading) model — input of the script trust rule.
   *  Frozen: a consumer cannot rewrite what the trust rule reads. */
  get currentModelSource(): ModelLoadSource | null { return this._modelLoadController.currentModelSource; }

  /**
   * Result of the last successful model load, or null.
   *
   * Read-only exposure of what the viewer already keeps for retroactive
   * `onModelLoaded` delivery. The scene write path needs one thing out of it —
   * the composition frames, which are the only record of which reference node
   * owns which grafted subtree, and therefore the only way a bake can route an
   * override to the right file (plan-397 §2.6).
   */
  get lastLoadResult(): LoadResult | null { return this._modelLoadController.lastLoadResult; }

  /** Override the stored model URL (e.g. to replace blob: URL with original for display). */
  set currentModelUrl(url: string | null) { this._modelLoadController.currentModelUrl = url; }

  // ─── Unified CAD import facade (plan-238) ─────────────────────────────

  /**
   * The global import provider registry (GLB file, STEP, Asset Manager,
   * Onshape …). Providers register themselves from core or `@rv-private`.
   */
  get importProviders(): ImportProviderRegistry { return this._modelLoadController.importProviders; }

  /**
   * ADDITIVE import sink (plan-238 §2.2): place resolved import items into
   * the CURRENT scene via the layout planner (op log, undo/redo, autosave).
   * Never calls `loadModel`/`clearModel`. There is no replace sink — editor mode
   * imports into its document, and "open a GLB as the scene" is the model
   * picker's job.
   */
  importObject(
    items: ImportResultItem | ImportResultItem[],
    options?: ImportObjectOptions,
  ): Promise<ImportObjectOutcome> { return this._modelLoadController.importObject(items, options); }

  /** Read the currently loaded scene record, or null if none. */
  get currentScene(): RvScene | null { return this._modelLoadController.currentScene; }

  /** Override the active scene record (used by main.ts after a side-channel
   *  load and by SceneStore once a save bumps modifiedAt). */
  set currentScene(s: RvScene | null) { this._modelLoadController.currentScene = s; }

  /**
   * Load a unified Scene record — base GLB plus optional overlay, planner
   * placements, and camera preset.
   *
   * Apply order (deterministic):
   *   1. Resolve base URL (built-in / empty)
   *   2. Clear any planner placements from the previous scene
   *   3. loadGLB with `overlay` applied during traversal
   *   4. apply planner placements (if any)
   *   5. emit('scene-loaded')
   *
   * The camera preset (scene.cameraStart) is consumed by the camera-startpos
   * plugin, which subscribes to `scene-loaded`.
   * The BVH rebuild (after placements) is wired in PR 4.
   */
  async loadScene(
    scene: RvScene,
    trust?: LoadTrustContext,
    opts?: { identityUrl?: string; data?: ArrayBuffer; preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext; newEmptyModel?: boolean },
  ): Promise<void> { return this._modelLoadController.loadScene(scene, trust, opts); }

  private _loadSceneTrusted(
    scene: RvScene,
    trust?: LoadTrustContext,
    opts?: { identityUrl?: string; data?: ArrayBuffer; preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext; newEmptyModel?: boolean },
  ): Promise<void> { return this._modelLoadController._loadSceneTrusted(scene, trust, opts); }

  private async _loadSceneInner(
    scene: RvScene,
    trust?: LoadTrustContext,
    opts?: { identityUrl?: string; data?: ArrayBuffer; preserveDocumentOpen?: boolean; openContext?: DocumentOpenContext; newEmptyModel?: boolean },
  ): Promise<void> { return this._modelLoadController._loadSceneInner(scene, trust, opts); }

  /**
   * Tear down the current scene without loading a new one. Used when the
   * Scene window deletes the active scene and no fallback exists.
   */
  async loadEmptyScene(): Promise<void> { return this._modelLoadController.loadEmptyScene(); }

  /** Base URL for project-specific assets (docs, AASX, logos, branding). Ends with '/'.
   *  Priority: explicit override > settings.json `projectAssetsPath` > BASE_URL. */
  get projectAssetsPath(): string { return this._modelLoadController.projectAssetsPath; }

  set projectAssetsPath(path: string | null) { this._modelLoadController.projectAssetsPath = path; }

  /**
   * Reload the current model. Useful when physics settings change and
   * the world needs to be rebuilt from scratch.
   * Returns the LoadResult, or null if no model was loaded.
   */
  async reloadModel(): Promise<LoadResult | null> { return this._modelLoadController.reloadModel(); }

  /** Clean up all resources. */
  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._visualSettingsController?.pendingQuality?.clear();
    this._visualSettings?.dispose();
    this.followerMode.dispose();
    this._renderHolds.clear();
    this._coreSubsystems.dispose();
    if (this._deferredComponentHandler) {
      clearDeferredComponentHandler(this._deferredComponentHandler);
      this._deferredComponentHandler = null;
    }
    // plan-537 F2b: a running video capture must not restart the loop on a
    // disposed viewer — mark it so endCapture() only releases the lock.
    if (this._capture) {
      this._capture.disposed = true;
      this._capture.abortReason ??= 'the viewer was disposed during the capture';
    }
    // plan-2212 review #2: archive the open DES run while the plugins still
    // hold what it reads (script KPI rows) - they are disposed right below.
    this._kernel?.archiveActiveRun();
    // Plugin lifecycle: dispose (before everything else)
    for (const p of this._plugins) callPlugin(p, 'dispose');
    this.loop.stop();
    // plan-2330: release the background clock (the last subscriber terminates the worker).
    this._simRealtime?.dispose();
    this._simRealtime = null;
    this.loop.setClockSource(null);
    this._simClock?.dispose();
    this._simClock = null;
    this._simBackgroundOff?.();
    this._simBackgroundOff = null;
    // Ray traced backend (plan-762 F7) before the pipeline and the renderer go.
    this._raytraced.dispose();
    // Tear down any active non-Three render backend (closes the WebRTC
    // PeerConnection / streaming instance) before the rest of teardown.
    this._renderBackends.dispose();
    this._press?.dispose(); // plan-2376
    this._disposeModelSettingChecks?.();
    this.clearModel();
    this.modelPluginManager?.dispose();
    this._uninstallPathTopologyCheck?.();
    this._uninstallPathTopologyCheck = null;
    this.webOperatorPanels.dispose();
    this.signalUsage.dispose();
    // After the plugins released their placements (plan-753 F11).
    this.placements.dispose();
    // The highlighter subscribes to the module-level overlay-visibility store; without this
    // its closure (and through it the whole bake registry and every geometry buffer) outlived
    // the viewer in that store's listener set (plan-2059 O5: ~300 MB of ArrayBuffers per AGVDemo cycle).
    this.highlighter.dispose();
    // Final overlay-visibility teardown (plan-250): drop the GizmoManager's
    // store subscription (per-model dispose deliberately keeps it alive).
    this.gizmoManager.destroy();
    this._collisionManager?.dispose();
    this.dropManager.dispose();
    // plan-427: release the module slot so a disposed viewer's registry can
    // never be handed to a later `processExtras` call. clearModel() above
    // already emptied it.
    if (getActiveSignalReapplyRegistry() === this.signalReapply) setActiveSignalReapplyRegistry(null);
    if (getActiveStatsRegistry() === this.componentStats) { setActiveStatsRegistry(null); }
    if (getActiveStatisticsManager() === this.statisticsManager) setActiveStatisticsManager(null);
    // Terminates the machining worker + frees the WASM instance. clearModel()
    // above already dropped the grids; this is the final teardown.
    this.machiningManager.dispose();
    // BVH build port lives across model loads (one reused worker) — only the
    // final viewer teardown terminates it.
    this._bvhPort?.dispose();
    this._bvhPort = null;
    // Same rule for the shared pick-build pool (plan-756 P3): it lives across
    // model loads and belongs to the session, so only the final teardown
    // terminates its workers.
    disposeSharedPickBuildPort();
    // Release the session's thumbnail object URLs (plan-776 F8). Lazy: the
    // store is only in memory if a card ever showed a saved preview.
    void import('./thumbnails/rv-thumbnail-url-store')
      .then((m) => m.clearThumbnailUrls())
      .catch(() => { /* nothing was ever resolved */ });
    // Free toon gradient / gbuffer RT / normal + Sobel materials. clearModel
    // (above) has already restored originals onto any meshes.
    this._toon.dispose();
    this._wireframeView.dispose();
    // Composer RTs + TSL post pipeline / desat blit (plan-271 Phase 3).
    this._postProcessing.dispose();
    if (this.resizeHandler) {
      window.removeEventListener('resize', this.resizeHandler);
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.navController?.dispose();
    this._renderStrategy = null;
    this._strategyContext = null;
    this.navController = null;
    this._sceneScaleOff?.();
    this._sceneScaleOff = null;
    this._gestureActivityOff?.();
    this._gestureActivityOff = null;
    if (this._activityKeyHandler) {
      document.removeEventListener('keydown', this._activityKeyHandler, true);
      this._activityKeyHandler = null;
    }
    if (this._isolateEscapeHandler) {
      document.removeEventListener('keydown', this._isolateEscapeHandler, true);
      this._isolateEscapeHandler = null;
    }
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
    this._xrOff?.();
    this._xrOff = null;
    this._domAbort.abort();
    // The module-level chunk-bounds source points at this viewer's bake registry.
    clearChunkBoundsSource(this.bakeRegistry);
    this.controls.dispose();
    this.renderer.dispose();
    // WebGPURenderer.dispose() already loses its GL backend context / destroys its own GPU device.
    try {
      (this.renderer as unknown as WebGLRenderer).forceContextLoss?.();
    } catch (err) {
      console.warn('[RVViewer] forceContextLoss() threw during teardown:', err);
    }
    // Agent Eye Monitor (plan-481 D-A10): kill the pending macrotask, invalidate
    // every capture still queued and revoke every live object URL. Owned here and
    // NOT by the panel, which unmounts long before the viewer does.
    disposeAgentEyeMonitor();
    if (this.statsReady) {
      this.performanceStats.dispose();
      this.performanceStats.dom.remove();
    }
    this.removeAllListeners();
  }

  // ─── Highlight & Focus ───────────────────────────────────────────────

  /**
   * Highlight a component by its hierarchy path (orange overlay).
   * @param tracked  If true, overlays follow moving parts each frame.
   */
  highlightByPath(path: string, tracked = false): void {
    const node = this.registry?.getNode(path);
    if (!node) return;
    // Detect if target is a sensor (include sensor viz in highlight)
    const isSensor = !!(node.userData?.realvirtual as Record<string, unknown> | undefined)?.['Sensor'];
    this.highlighter.highlight(node, tracked, { includeSensorViz: isSensor });
  }

  /** Remove the current highlight. */
  clearHighlight(): void {
    this.highlighter.clear();
  }

  /**
   * Scale factor applied to the camera distance so a centered object still
   * clears side panels (left/right) and top/bottom bars without moving the
   * orbit pivot. We pull the camera back symmetrically instead of shifting the
   * orbit target, which keeps the rotation pivot exactly on the bounding-box
   * center while leaving the framed object fully inside the visible viewport.
   */
  private _panelFitScale(offset?: ViewportOffset): number {
    if (!offset) return 1;
    const canvas = this.renderer.domElement;
    const canvasW = canvas.clientWidth || 1;
    const canvasH = canvas.clientHeight || 1;
    const lr = Math.max(offset.left ?? 0, offset.right ?? 0);
    const tb = Math.max(offset.top ?? 0, offset.bottom ?? 0);
    const wScale = canvasW / Math.max(canvasW - 2 * lr, 1);
    const hScale = canvasH / Math.max(canvasH - 2 * tb, 1);
    return Math.max(wScale, hScale, 1);
  }

  /** Smoothly orbit camera to focus on a component by hierarchy path. Also pins the drive tooltip if the target is a drive.
   *  @param offset  Optional pixel offsets for panels obscuring the viewport (the camera is pulled back to keep the
   *                 object clear of the panels; the orbit pivot stays on the bounding-box center). */
  focusByPath(path: string, offset?: ViewportOffset): void {
    const node = this.registry?.getNode(path);
    if (!node) return;

    // Pin drive tooltip if the focused node is (or belongs to) a drive
    const drive = this.registry!.findInParent<RVDrive>(node, 'Drive')
      ?? (this.registry!.getByPath<RVDrive>('Drive', path) || null);
    this.focusedDrive = drive;
    this.focusedNode = node;
    this.emit('object-focus', { path, node });

    const box = this._cameraManager.computeNodeBounds([node]);
    if (box.isEmpty()) return;

    const center = new Vector3();
    const size = new Vector3();
    box.getCenter(center);
    box.getSize(size);

    // plan-515 F2: 1 mm floor (was 10 cm) — a 5 mm part fills the view.
    const maxDim = fitFloor(Math.max(size.x, size.y, size.z));
    const effectiveOffset = offset ?? this.getCurrentViewportOffset();
    // Pull back symmetrically to clear panels — never shift the orbit pivot.
    const dist = this._cameraManager.fitDistance(maxDim, 2.5 * this._panelFitScale(effectiveOffset));

    // Keep current viewing direction — just move along it to frame the target.
    // The orbit target is the true bounding-box center, so rotation always
    // pivots around the geometric center of the selection.
    const dir = new Vector3().subVectors(this.camera.position, this.controls.target).normalize();
    const endPos = center.clone().add(dir.multiplyScalar(dist));
    this.animateCameraTo(endPos, center);
  }

  /** Smoothly animate camera to frame all given nodes.
   *  @param offset  Optional pixel offsets for panels obscuring the viewport (shifts orbit target).
   *  @param opts    `minDistance` (scene units) floors the computed fit distance —
   *                 use it when framing potentially tiny objects so the camera
   *                 does not dive into the geometry (editor auto-assign focus). */
  fitToNodes(nodes: Object3D[], offset?: ViewportOffset, opts?: { minDistance?: number; easing?: import('./rv-camera-manager').CameraEasing; duration?: number; tag?: string }): void {
    if (nodes.length === 0) return;
    const box = this._cameraManager.computeNodeBounds(nodes);
    if (box.isEmpty()) return;

    const center = new Vector3();
    const size = new Vector3();
    box.getCenter(center);
    box.getSize(size);

    const effectiveOffset = offset ?? this.getCurrentViewportOffset();

    // Compute distance so the bounding box fits in the viewport, then pull back
    // symmetrically to clear any panels. The orbit pivot stays on the true
    // bounding-box center so rotation always pivots around the selection center.
    // plan-515 F2: 1 mm floor (was 10 cm). Opt-in `minDistance` callers keep theirs.
    const maxDim = fitFloor(Math.max(size.x, size.y, size.z));
    // Breathing room on top of the exact fit. Panels are cleared separately by
    // `_panelFitScale`, so this is purely framing padding — keep it modest so
    // "frame selected" (F / double-click) lands close, not far away.
    const margin = 1.25;
    // Fit vertically AND horizontally (aspect-corrected) — canonical math in
    // the CameraManager.
    const fitDist = this._cameraManager.fitDistanceBothAxes(maxDim, margin * this._panelFitScale(effectiveOffset));
    const dist = Math.max(fitDist, opts?.minDistance ?? 0);

    const dir = new Vector3().subVectors(this.camera.position, this.controls.target).normalize();
    const endPos = center.clone().add(dir.multiplyScalar(dist));
    this.animateCameraTo(endPos, center, opts?.duration ?? 0.6, opts?.easing ?? 'easeOut', opts?.tag);
  }

  /** World bounds of the given nodes (baked nodes resolve through their chunk segments). */
  computeNodeBounds(nodes: Object3D[]): Box3 {
    return this._cameraManager.computeNodeBounds(nodes);
  }

  /** True while a selection-driven isolate (context menu) is active. */
  get isSelectionIsolateActive(): boolean {
    return this._selectionIsolateActive;
  }

  /**
   * Isolate the given roots (and their whole subtree): only these stay bright,
   * everything else is dimmed and non-interactive. Uses the shared external
   * isolate channel of the GroupRegistry, so the renderer's 3-pass isolate
   * composition and the raycast isolation gate apply automatically. Frozen —
   * exit explicitly via {@link exitIsolate}. Children are covered implicitly
   * because the isolate tags entire subtrees.
   */
  isolateNodes(nodes: Object3D[], frame = true): void {
    if (!this.groups || nodes.length === 0) return;
    // Take over any prior isolate cleanly (docs browser, group/type isolate, or
    // a previous selection isolate) before installing the new roots.
    this.exitIsolate();
    this._selectionIsolatePriorVis = [];
    for (const n of nodes) {
      this._selectionIsolatePriorVis.push({ node: n, visible: n.visible });
      n.visible = true; // force-visible so a hidden root can still be isolated
    }
    this.groups.setExternalIsolated(nodes);
    this._selectionIsolateActive = true;
    // plan-766 F11: `.visible` written without an op.
    this.editorArena?.bumpVisibility();
    // `frame=false` keeps the DIMMING (shared document state, plan-740 D-U3)
    // but leaves the viewport where it is — the agent frames its own camera
    // instead, so `web_view_isolate` no longer drags a watching human's view.
    if (frame) this.fitToNodes(nodes);
    this.markShadowsDirty();
    this.markRenderDirty();
  }

  /** Exit a selection-driven isolate and restore the roots' prior visibility. */
  exitIsolate(): void {
    if (!this._selectionIsolateActive) return;
    this.groups?.setExternalIsolated(null);
    for (const { node, visible } of this._selectionIsolatePriorVis) node.visible = visible;
    this._selectionIsolatePriorVis = [];
    this._selectionIsolateActive = false;
    this.editorArena?.bumpVisibility();
    // markShadowsDirty: restored `.visible` must re-sync batch instances.
    this.markShadowsDirty();
  }

  /**
   * Frame the camera so the whole assembled scene content fits the viewport —
   * base model plus any planner placements. `loadModel`'s inline fit only sees
   * the base GLB bounds; for planner/published scenes the placements are added
   * afterwards (loadScene Phase 4), so without this the camera would frame the
   * (often empty) base, not the finished layout.
   *
   * Snaps instantly by default (used right after a scene loads, matching
   * loadModel's default iso framing); pass `animate=true` to tween instead.
   */
  frameSceneContent(animate = false): void {
    const box = this._computeContentBounds();
    if (box.isEmpty()) return;

    const center = new Vector3();
    const size = new Vector3();
    box.getCenter(center);
    box.getSize(size);

    const maxDim = fitFloor(Math.max(size.x, size.y, size.z)); // plan-515 F2: 1 mm floor
    const dist = this._cameraManager.fitDistance(maxDim, 1.5);

    if (animate) {
      const dir = new Vector3().subVectors(this.camera.position, this.controls.target).normalize();
      const endPos = center.clone().add(dir.multiplyScalar(dist));
      this.animateCameraTo(endPos, center);
      return;
    }

    // Same iso angle as loadModel's initial fit so the framing feels identical.
    this.camera.position.set(center.x + dist * 0.7, center.y + dist * 0.5, center.z + dist * 0.7);
    this.controls.target.copy(center);
    // Instant set: keep the ortho view scale in step with the new distance.
    this._cameraManager.syncOrthoFrustum();
    this.controls.update();
    this.markRenderDirty();
  }

  /**
   * Bounding box over visible scene content, excluding non-content scenery:
   * the ground fade disc, the reflection mirror, and the planner authoring
   * floor. Cameras and lights are skipped naturally (not meshes).
   *
   * `root` narrows the walk to one subtree (the model root, for the ground
   * fit); it defaults to the whole scene. Everything else stays in this ONE
   * place (`computeContentBoundsInto`, shared with the embed), because a second
   * hand-rolled `Box3.setFromObject` is exactly how the ground disc and the
   * camera framing drifted apart: on a CAD import whose sources are scaled
   * 0.001, an arena's raw buffer bbox reads ~1000x too large, which grew the
   * floor to kilometres and threw the fit camera far outside the machine.
   */
  private _computeContentBounds(root?: Object3D): Box3 {
    // plan-515 Phase 1b: the walk itself is shared with the embed facade.
    return computeContentBoundsInto(root ?? this.scene, new Box3());
  }

  /**
   * Bounds of the content that moves while the simulation runs (plan-515
   * R3-1): the subtrees of the outermost drives (nested drives are inside
   * them) and every MU. Throttled by SceneScale (<= every 500 ms), so this may
   * allocate. Returns false when nothing moves.
   */
  private _computeMovingBounds(out: Box3): boolean {
    return computeMovingBoundsInto(
      this.drives, this.transportManager?.mus, (roots) => this._cameraManager.computeNodeBounds(roots), out,
    );
  }

  /** True while the simulation advances (runtime attached, not paused, a model loaded). */
  private _isSimulationAdvancing(): boolean { return this._simulationController._isSimulationAdvancing(); }

  /** Clear pinned drive focus (e.g., user clicked canvas). */
  clearFocus(): void {
    if (this.focusedDrive || this.focusedNode) {
      this.focusedDrive = null;
      this.focusedNode = null;
      this.emit('object-blur', undefined);
    }
  }

  // ─── Scene Click → Hierarchy Selection ────────────────────────────────

  /**
   * Raycast from a mouse/pointer event using the grouped BVH system.
   * Returns the registry path or null.
   */
  private _raycastForRVNode(e: MouseEvent): string | null {
    return this.raycastManager?.raycastForRVNode(e) ?? null;
  }

  /**
   * Build local-space BVHs for freshly added editor meshes (CAD import into
   * the instance pick backend) — async through the shared worker port,
   * deduped by shared geometry, load-generation guarded. Until a tree lands,
   * the backend's narrow phase uses the native three.js fallback.
   *
   * `isAlive` is the PER-SUBTREE half of the abort condition, and it is not
   * optional bookkeeping: `_loadGeneration` only changes on a model load, so an
   * editor undo or a trash flush — which can dispose the very geometries this
   * build is about to write into — would otherwise go unnoticed and
   * `computeBVHAsync` would assign a `boundsTree` to a disposed geometry. The
   * predicate is re-checked before every assignment. Callers that hand out
   * geometry they do not own (e.g. a CAD import) can omit it.
   */
  buildMeshBvhsAsync(root: Object3D, isAlive?: () => boolean): void {
    const generation = this._loadGeneration;
    this._bvhPort ??= createBVHPort();
    void computeBVHAsync(root, this._bvhPort, {
      shouldAbort: () => this._loadGeneration !== generation || isAlive?.() === false,
      // This entry point adds meshes into a LIVE, rendering scene. The worker
      // route detaches position/index buffers during a build; a first GPU
      // upload inside that window leaves the mesh permanently invisible
      // ("Insufficient buffer size" GL spam). Inline builds never detach.
      transferable: false,
    }).then((completed) => {
      if (completed && this._loadGeneration === generation) this.markRenderDirty();
    }).catch((e) => {
      console.warn('[viewer] async BVH build for imported subtree failed:', e);
    });
  }

  /**
   * Collect all InstancedMesh objects that serve as MU pools.
   * These are included in the raycast target list alongside the BVH meshes.
   */
  /**
   * Re-collect the MU instance pools as pick targets.
   *
   * The list is built once per model load. A plugin that creates MU pools later — or whose pool
   * swaps its `InstancedMesh` when it grows — calls this afterwards, or its instances can neither
   * be hovered nor selected (a customer SPI vehicle project, 2026-10-31).
   */
  refreshInstancedPickTargets(): void {
    this.raycastManager?.setInstancedMeshes(this._collectInstancedMeshes());
  }

  /** Returns the group registry, creating it when the loaded scene has no authored groups. */
  ensureGroups(): GroupRegistry {
    return this.groups ??= new GroupRegistry();
  }

  /** Creates an instanced pool for externally posed entities. */
  createEntityPool(options: EntityPoolOptions): EntityPool {
    return new EntityPool(this, options);
  }

  /** Registers a callback that runs before each frame's render decision. */
  onBeforeFrame(callback: (dtSeconds: number, nowMs: number) => void): () => void { return this._renderLoopController.onBeforeFrame(callback); }

  private _collectInstancedMeshes(): import('three').InstancedMesh[] {
    const result: import('three').InstancedMesh[] = [];
    this.scene.traverse((node) => {
      if (node.userData?._muPool && (node as import('three').InstancedMesh).isInstancedMesh) {
        result.push(node as import('three').InstancedMesh);
      }
    });
    return result;
  }

  /**
   * The AI agent's own camera body (plan-740), or undefined when the
   * `agent-eye` plugin is not loaded — which is the case in the embed viewer,
   * since it loads no plugins at all.
   *
   * Resolved through the plugin rather than owned here: the viewer knows
   * nothing about the agent's pose, and every mutation of it goes through the
   * MCP tools or the plugin's attach handling.
   */
  get agentEye(): import('./engine/rv-agent-eye').AgentEye | undefined {
    return this.getPlugin<{ id: string; eye?: import('./engine/rv-agent-eye').AgentEye }>('agent-eye')?.eye;
  }

  // ─── Camera Settings (delegated to CameraManager) ───────────────────

  /** Field of view in degrees (perspective camera). */
  get fov(): number { return this._cameraManager.fov; }
  set fov(v: number) { this._cameraManager.fov = v; }

  /** Camera projection type. */
  get projection(): ProjectionType { return this._cameraManager.projection; }
  set projection(v: ProjectionType) { this._cameraManager.projection = v; }

  // ─── Visual Settings (delegated to VisualSettingsManager) ────────────

  /**
   * Fit the directional light shadow camera.
   *
   * Two modes:
   *   - **Tight-fit** (legacy): clip the shadow camera to the currently
   *     visible area around the orbit target for the best shadow map
   *     resolution. Safe only when every shadow caster is a moving drive
   *     child near the orbit target. Re-runs on every camera change.
   *   - **Full-scene** (used whenever a static uber-merged caster exists):
   *     the shadow camera was already set up at load time in `loadModel`
   *     — centered at the scene bbox center, with `_shadowPadMax` bounds
   *     big enough to cover the whole scene from any orbit target the
   *     user can reach. Rotation/pan/zoom do NOT change it, so this
   *     function is a no-op in full-scene mode. The controls-change
   *     handler skips `_shadowsDirty = true` for the same reason.
   */
  /**
   * True when the loaded model has a static shadow caster that covers the
   * whole scene at once — a baked chunk (plan-753) — which switches the
   * shadow camera to full-scene mode.
   */
  private _hasStaticCaster(): boolean { return this._renderLoopController._hasStaticCaster(); }

  private _fitShadowToView(): void { return this._renderLoopController._fitShadowToView(); }

  // ─── Visual Settings (pure-delegation proxies) ─────────────────────────
  //
  // The proxies below forward 1:1 to `_visualSettings` with no extra
  // side-effects. They are marked `@deprecated` to nudge new code toward
  // `viewer.visualSettings.*`; removal is planned for v2.0.

  /**
   * Active render mode ('simple' | 'default' | …) — the master rendering preset.
   *
   * Setting it applies the mode's lighting / environment / tone-mapping (via
   * VisualSettingsManager) AND gates the post-processing pipeline (ambient
   * occlusion, bloom, shadows) by the mode's capabilities. A mode that doesn't
   * support a feature forces it off, so e.g. 'simple' tears the composer down
   * entirely (direct render, zero post-processing cost). Switching to a mode
   * that supports those features restores the user's persisted global values.
   */
  get renderMode(): RenderMode { return this._visualSettingsController.renderMode; }
  set renderMode(mode: RenderMode) {
    this._visualSettingsController.batch(() => this._applyRenderMode(mode));
  }

  private _applyRenderMode(mode: RenderMode): void {
    // An explicit mode write supersedes a gated mode still waiting for its
    // backend registration (plan-762 F3).
    this._pendingRenderMode = null;
    const prevMode = this._visualSettings.lightingMode;
    // 0. Ray traced lifecycle (plan-762 F7): leaving drops the backend (epoch
    //    bump — a pending setup is discarded) BEFORE the new lighting applies.
    if (prevMode === 'raytraced' && mode !== 'raytraced') {
      this._raytraced.exit();
      this._syncRaytracedGroundDepth(false);
    }
    // 1. Lighting / environment / tone-mapping.
    this._visualSettings.lightingMode = mode;
    // 2. Capability-gated post-processing + shadows. Read persisted globals so
    //    a mode that supports the feature comes back with the user's values.
    const caps = getRenderMode(mode).capabilities;
    const s = loadVisualSettings();
    this.aoMode = caps.ambientOcclusion ? s.aoMode : 'off';
    this.bloomEnabled = caps.bloom ? s.bloomEnabled : false;
    if (!caps.shadows) this.shadowEnabled = false;
    // Floor reflection: off in modes that don't support it (toon); restore the
    // user's persisted preference when switching to a mode that does.
    this.reflectionEnabled = caps.reflection ? s.reflectionEnabled : false;
    // 3. Toon material swap + outline (entering / leaving toon). Runs AFTER the
    //    lighting mode is set so the toon materials compile against toon lights.
    this._applyToonForMode(mode);
    // 4. Entering ray traced starts the (async) backend build. Until it is
    //    ready the frame is the Shaded path without shadows / AO (F7).
    if (mode === 'raytraced') void this._raytraced.enter();
    this.emit('render-mode-changed', { mode });
  }

  // ─── Ray traced render mode (plan-762) ───────────────────────────────

  /** Viewer-side lifecycle of the ray traced mode (backend, epoch, host). */
  private _raytraced!: RaytracedModeController;
  /** True while the ray traced backend's `frame()` runs inside the render loop. */
  private _rtInFrame = false;
  /** A `requestRender()` from inside `frame()` — re-armed after the loop clears the dirty flag (F11). */
  private _rtRenderAgain = false;
  /** Status text of the ray traced mode while its structure builds (null = none). */
  private _raytracedStatusText: string | null = null;

  /** `web_status.raytraced` (F12): backend stats + phase; `active: false` without a backend. */
  get raytracedStats(): RaytracedStatus { return this._raytraced.stats(); }

  /**
   * plan-762 (Phase 3 live check): the ground fade disc is transparent with depthWrite off, so it
   * never reached the G-buffer depth, read as sky and received no traced shadow / AO. While the
   * ray traced composite runs it writes depth (the composite fades it back out by the MRT diffuse
   * alpha = the fade); otherwise the default (off) is restored.
   */
  private _syncRaytracedGroundDepth(on: boolean): void {
    const m = this._groundMesh?.material as Material | undefined;
    if (!m || m.depthWrite === on) return;
    m.depthWrite = on;
    m.needsUpdate = true;
  }

  /** The ray traced status line ("Building ray tracing structure…") or null. */
  get raytracedStatusText(): string | null { return this._raytracedStatusText; }

  /** Device limits of the real WebGPU device (null on webgl / webgpu-gl). */
  get webgpuDeviceLimits(): RaytracedDeviceLimits | null {
    const device = (this.renderer as unknown as { backend?: { device?: { limits?: GPUSupportedLimits } } }).backend?.device;
    const l = device?.limits;
    if (!this.hasCompute || !l) return null;
    return {
      maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
      maxBufferSize: l.maxBufferSize,
      maxStorageBuffersPerShaderStage: l.maxStorageBuffersPerShaderStage,
      maxComputeWorkgroupStorageSize: l.maxComputeWorkgroupStorageSize,
    };
  }

  private _createRaytracedController(): RaytracedModeController {
    return new RaytracedModeController({
      factory: () => getRaytracedBackend(),
      ensurePipeline: () => this._postProcessing.ensureTslPost(),
      pipeline: () => this._postProcessing.tslPost,
      isModeActive: () => this.renderMode === 'raytraced',
      sceneReady: () => this.currentModel !== null && !this.sceneLoadGate.loading && this.placements.state === 'idle',
      whenSceneReady: () => this.whenSceneReady(),
      fallbackToDefault: () => setRenderMode(this, 'default'),
      requestRender: () => {
        this._renderDirty = true;
        if (this._rtInFrame) this._rtRenderAgain = true;
      },
      status: (text) => {
        this._raytracedStatusText = text;
        if (text) logInfo(text);
      },
      subscribe: (event, cb) => {
        if (event === 'topology') {
          // Placed content arriving / leaving. The backend additionally polls
          // its own cheap per-frame signals (pool counts, plan-762 F8).
          const offAdded = this.on('layout-content-added', () => cb());
          const offGroups = this.on('groups-changed', (e) => { if (e.source === 'placement') cb(); });
          return () => { offAdded(); offGroups(); };
        }
        if (event === 'model-cleared') return this.on('model-cleared', () => cb());
        if (event === 'placements-materialized') return this.on('placements-materialized', () => cb());
        return () => {};
      },
      scene: {
        renderer: this.renderer,
        scene: this.scene,
        camera: () => this.camera,
        modelRoot: () => this.currentModel,
        environment: () => ({
          hdrUrl: this._visualSettings.environmentHdrUrl,
          rotation: this.scene.environmentRotation,
          intensity: this.scene.environment ? this.scene.environmentIntensity : 0,
        }),
        groundPlane: () => {
          const g = this._groundMesh;
          if (!g || !g.visible) return null;
          const mat = g.material as MeshStandardMaterial;
          return {
            x: g.position.x, y: g.position.y, z: g.position.z,
            // The fade disc is a 200 × 200 plane scaled per model (_updateGroundPlane).
            extent: g.scale.x * 200,
            color: mat.color ?? this._groundColor,
          };
        },
        deviceLimits: () => this.webgpuDeviceLimits,
      },
    });
  }

  /**
   * WebGPU `device.lost` (plan-762 F7): a `destroyed` loss is our own
   * `renderer.dispose()`; anything else means the shared renderer is dead —
   * emit the context-lost event (reload hint, like `webglcontextlost`) and
   * drop the ray traced backend quietly.
   */
  private _onWebGPUDeviceLost(info: { reason?: string | null; message?: string }): void {
    if (info.reason === 'destroyed') return;
    console.error('[RVViewer] WebGPU device lost:', info.message ?? info.reason ?? 'unknown reason');
    this._raytraced.onDeviceLost();
    this.emit('renderer-context-lost', undefined);
  }

  /**
   * The render-mode gate context of this viewer (plan-762 F2/F18). Read LIVE on
   * every access — `hasCompute` from the instance (a test may override it with
   * `Object.defineProperty`), `backendRegistered` from the ray traced hook. The
   * UI, `view.renderMode` and the MCP tools resolve modes only through
   * `availableRenderModes` / `resolveRenderMode` with this context.
   */
  get renderModeContext(): RenderModeContext {
    return { hasCompute: this.hasCompute === true, backendRegistered: getRaytracedBackend() !== null };
  }

  /**
   * A gated mode requested at load time (persisted / URL) on a WebGPU viewer
   * before the private plugins registered its backend — rendered as the default
   * mode until {@link resolvePendingRenderMode} decides. `null` = nothing pending.
   */
  private _pendingRenderMode: RenderMode | null = null;

  /**
   * Resolve a gated render mode left pending by {@link applyVisualSettings}
   * (plan-762 F3). `main.ts` calls this once, right after
   * `registerPrivatePlugins`: when the mode's backend is registered now, the
   * mode is entered; otherwise the viewer stays on the default mode and the
   * persisted value is corrected. No-op when nothing is pending.
   */
  resolvePendingRenderMode(): void {
    const pending = this._pendingRenderMode;
    if (!pending) return;
    this._pendingRenderMode = null;
    if (isRenderModeAvailable(pending, this.renderModeContext)) {
      setRenderMode(this, pending);
      return;
    }
    this._correctPersistedRenderMode(pending);
  }

  /**
   * Map a requested mode through the registry gate for a load-time apply
   * (plan-762 F3). Available → itself. Gated, compute present but no backend
   * registered yet → pending (default rendered, store untouched). Otherwise →
   * the default mode, and the persisted value is corrected at once.
   */
  private _resolveLoadRenderMode(requested: RenderMode): RenderMode { return this._modelLoadController._resolveLoadRenderMode(requested); }

  /** Rewrite a persisted unavailable `renderMode` to the default (only if it is still the stored value). */
  private _correctPersistedRenderMode(unavailable: RenderMode): void {
    const stored = loadVisualSettings();
    if (stored.renderMode !== unavailable) return;
    saveVisualSettings({ ...stored, renderMode: DEFAULT_RENDER_MODE });
  }

  /**
   * Apply the active render mode to a subtree added AFTER the initial model load
   * (e.g. a library component dropped via the layout planner). Converts toon
   * materials when toon mode is active and recompiles the subtree's materials for
   * the current lighting mode, so the new geometry matches the rest of the scene
   * without requiring a manual render-mode toggle. Mirrors the `model-loaded`
   * toon hook used for full GLB loads. Idempotent (safe to call during load too).
   */
  applyRenderModeToSubtree(root: Object3D): void { return this._visualSettingsController.applyRenderModeToSubtree(root); }

  /**
   * Enter or leave toon mode to match `mode`. Idempotent — only acts on an
   * actual transition. Toon swaps materials to a banded MeshToonMaterial, so it
   * needs the model root; `currentModel` may be null (mode chosen before a model
   * loads), in which case the `model-loaded` subscription converts on arrival.
   */
  private _applyToonForMode(mode: RenderMode): void { return this._visualSettingsController._applyToonForMode(mode); }

  // ─── Wireframe view (asset editor) ─────────────────────────────────────

  /**
   * The editor's wireframe view toggle: the document's meshes are drawn as
   * uniform unlit lines, on top of whatever render mode is active. In-memory
   * only (off after a reload) and effective only in editor mode — see
   * {@link wireframeActive}.
   */
  get wireframe(): boolean { return this._visualSettingsController.wireframe; }
  set wireframe(on: boolean) { this._visualSettingsController.wireframe = on; }

  /** True while the wireframe view is actually drawn (toggle on + editor mode). */
  get wireframeActive(): boolean { return this._visualSettingsController.wireframeActive; }

  /** Bring the applied state in line with toggle + mode. Idempotent. */
  private _syncWireframe(): void { return this._visualSettingsController._syncWireframe(); }

  /** Shadows still use the per-frame save/restore path. */
  private _suppressWireframeShadows(): void { this._visualSettingsController._suppressWireframeShadows(); }

  // ─── Toon (cel) render-mode settings ───────────────────────────────────

  /** Number of discrete diffuse bands (2–6). */
  get toonBands(): number { return this._visualSettingsController.toonBands; }
  set toonBands(n: number) { this._visualSettingsController.toonBands = n; }

  /** Tint the dark bands slightly cool (blue) instead of just darker. */
  get toonCoolShadows(): boolean { return this._visualSettingsController.toonCoolShadows; }
  set toonCoolShadows(v: boolean) { this._visualSettingsController.toonCoolShadows = v; }

  /** Metallic look strength (0 = off, 1 = fully recoloured metal surfaces). */
  get toonMetallic(): number { return this._visualSettingsController.toonMetallic; }
  set toonMetallic(v: number) { this._visualSettingsController.toonMetallic = v; }

  /** Metallic tint colour as #rrggbb hex (applied to metal surfaces, cel-banded). */
  get toonMetallicColor(): string { return this._visualSettingsController.toonMetallicColor; }
  set toonMetallicColor(v: string) { this._visualSettingsController.toonMetallicColor = v; }

  /** Albedo grade minimum brightness (0–1, remapped linearly). */
  get toonAlbedoMinBrightness(): number { return this._visualSettingsController.toonAlbedoMinBrightness; }
  set toonAlbedoMinBrightness(v: number) { this._visualSettingsController.toonAlbedoMinBrightness = v; }

  /** Albedo grade maximum brightness (0–1, remapped linearly). */
  get toonAlbedoMaxBrightness(): number { return this._visualSettingsController.toonAlbedoMaxBrightness; }
  set toonAlbedoMaxBrightness(v: number) { this._visualSettingsController.toonAlbedoMaxBrightness = v; }

  /** Albedo saturation (0 = greyscale, 1 = unchanged, 2 = boosted). */
  get toonAlbedoSaturation(): number { return this._visualSettingsController.toonAlbedoSaturation; }
  set toonAlbedoSaturation(v: number) { this._visualSettingsController.toonAlbedoSaturation = v; }

  /** Toon outline (edge) strength / opacity (0 = off, 1 = full). */
  get toonOutlineAmount(): number { return this._visualSettingsController.toonOutlineAmount; }
  set toonOutlineAmount(v: number) { this._visualSettingsController.toonOutlineAmount = v; }

  /** Toon outline thickness in pixels. */
  get toonOutlineThickness(): number { return this._visualSettingsController.toonOutlineThickness; }
  set toonOutlineThickness(v: number) { this._visualSettingsController.toonOutlineThickness = v; }

  /** Toon outline edge threshold (0 = sensitive, 1 = only strong edges). */
  get toonOutlineThreshold(): number { return this._visualSettingsController.toonOutlineThreshold; }
  set toonOutlineThreshold(v: number) { this._visualSettingsController.toonOutlineThreshold = v; }

  /** Toon outline max view distance in meters (0–100); edges fade out beyond it. */
  get toonOutlineDistance(): number { return this._visualSettingsController.toonOutlineDistance; }
  set toonOutlineDistance(v: number) { this._visualSettingsController.toonOutlineDistance = v; }

  /** Toon outline: 2× supersample the depth/normal gbuffer (higher quality, heavier). */
  get toonOutlineSupersample(): boolean { return this._visualSettingsController.toonOutlineSupersample; }
  set toonOutlineSupersample(v: boolean) { this._visualSettingsController.toonOutlineSupersample = v; }

  /** Toon outline color as #rrggbb hex. */
  get toonOutlineColor(): string { return this._visualSettingsController.toonOutlineColor; }
  set toonOutlineColor(v: string) { this._visualSettingsController.toonOutlineColor = v; }

  /** @deprecated Use `viewer.renderMode` instead. Will be removed in v2.0. */
  get lightingMode(): RenderMode { return this.renderMode; }
  /** @deprecated Use `viewer.renderMode` instead. Will be removed in v2.0. */
  set lightingMode(mode: RenderMode) { this.renderMode = mode; }

  /** @deprecated Use `viewer.visualSettings.toneMapping` instead. Will be removed in v2.0. */
  get toneMapping(): ToneMappingType { return this._visualSettings.toneMapping; }
  /** @deprecated Use `viewer.visualSettings.toneMapping` instead. Will be removed in v2.0. */
  set toneMapping(v: ToneMappingType) { this._visualSettings.toneMapping = v; }

  /** @deprecated Use `viewer.visualSettings.toneMappingExposure` instead. Will be removed in v2.0. */
  get toneMappingExposure(): number { return this._visualSettings.toneMappingExposure; }
  /** @deprecated Use `viewer.visualSettings.toneMappingExposure` instead. Will be removed in v2.0. */
  set toneMappingExposure(v: number) { this._visualSettings.toneMappingExposure = v; }

  /** @deprecated Use `viewer.visualSettings.ambientColor` instead. Will be removed in v2.0. */
  get ambientColor(): string { return this._visualSettings.ambientColor; }
  /** @deprecated Use `viewer.visualSettings.ambientColor` instead. Will be removed in v2.0. */
  set ambientColor(hex: string) { this._visualSettings.ambientColor = hex; }

  /** @deprecated Use `viewer.visualSettings.ambientIntensity` instead. Will be removed in v2.0. */
  get ambientIntensity(): number { return this._visualSettings.ambientIntensity; }
  /** @deprecated Use `viewer.visualSettings.ambientIntensity` instead. Will be removed in v2.0. */
  set ambientIntensity(v: number) { this._visualSettings.ambientIntensity = v; }

  /** @deprecated Use `viewer.visualSettings.dirLightEnabled` instead. Will be removed in v2.0. */
  get dirLightEnabled(): boolean { return this._visualSettings.dirLightEnabled; }
  /** @deprecated Use `viewer.visualSettings.dirLightEnabled` instead. Will be removed in v2.0. */
  set dirLightEnabled(v: boolean) { this._visualSettings.dirLightEnabled = v; }

  /** @deprecated Use `viewer.visualSettings.dirLightColor` instead. Will be removed in v2.0. */
  get dirLightColor(): string { return this._visualSettings.dirLightColor; }
  /** @deprecated Use `viewer.visualSettings.dirLightColor` instead. Will be removed in v2.0. */
  set dirLightColor(hex: string) { this._visualSettings.dirLightColor = hex; }

  /** @deprecated Use `viewer.visualSettings.dirLightIntensity` instead. Will be removed in v2.0. */
  get dirLightIntensity(): number { return this._visualSettings.dirLightIntensity; }
  /** @deprecated Use `viewer.visualSettings.dirLightIntensity` instead. Will be removed in v2.0. */
  set dirLightIntensity(v: number) { this._visualSettings.dirLightIntensity = v; }

  /** @deprecated Use `viewer.visualSettings.shadowEnabled` instead. Will be removed in v2.0. */
  get shadowEnabled(): boolean { return this._visualSettings.shadowEnabled; }
  /** @deprecated Use `viewer.visualSettings.shadowEnabled` instead. Will be removed in v2.0. */
  set shadowEnabled(v: boolean) { this._visualSettings.shadowEnabled = v; }

  /** @deprecated Use `viewer.visualSettings.shadowIntensity` instead. Will be removed in v2.0. */
  get shadowIntensity(): number { return this._visualSettings.shadowIntensity; }
  /** @deprecated Use `viewer.visualSettings.shadowIntensity` instead. Will be removed in v2.0. */
  set shadowIntensity(v: number) { this._visualSettings.shadowIntensity = v; }

  /** @deprecated Use `viewer.visualSettings.shadowQuality` instead. Will be removed in v2.0. */
  get shadowQuality(): ShadowQuality { return this._visualSettings.shadowQuality; }
  /** @deprecated Use `viewer.visualSettings.shadowQuality` instead. Will be removed in v2.0. */
  set shadowQuality(v: ShadowQuality) { this._visualSettings.shadowQuality = v; }

  /** @deprecated Use `viewer.visualSettings.lightIntensity` instead. Will be removed in v2.0. */
  get lightIntensity(): number { return this._visualSettings.lightIntensity; }
  /** @deprecated Use `viewer.visualSettings.lightIntensity` instead. Will be removed in v2.0. */
  set lightIntensity(v: number) { this._visualSettings.lightIntensity = v; }

  /** Unlit-only HDRI reflections: assign the env map for metallic/glossy
   *  reflections while keeping the flat ambient look. No effect outside Unlit. */
  get unlitReflectionsEnabled(): boolean { return this._visualSettings.unlitReflectionsEnabled; }
  set unlitReflectionsEnabled(v: boolean) { this._visualSettings.unlitReflectionsEnabled = v; }
  /** Unlit reflection strength → scene.environmentIntensity (0–2). */
  get unlitReflectionsIntensity(): number { return this._visualSettings.unlitReflectionsIntensity; }
  set unlitReflectionsIntensity(v: number) { this._visualSettings.unlitReflectionsIntensity = v; }

  // ─── Individual Rendering Settings (delegated to VisualSettingsManager) ──

  /**
   * Apply a full set of visual settings in one batch.
   * Delegates to individual setters on VisualSettingsManager.
   */
  applyVisualSettings(requestedSettings: import('./hmi/visual-settings-store').VisualSettings): void { return this._visualSettingsController.applyVisualSettings(requestedSettings); }

  // ─── Individual Rendering Settings (pure-delegation proxies) ───────────

  /** @deprecated Use `viewer.visualSettings.effectiveDpr` instead. Will be removed in v2.0. */
  get effectiveDpr(): number { return this._visualSettings.effectiveDpr; }

  /** @deprecated Use `viewer.visualSettings.maxDpr` instead. Will be removed in v2.0. */
  set maxDpr(cap: number) { this._visualSettings.maxDpr = cap; }

  /**
   * Render frame-rate limit (plan-568): 0 = Off, 30 or 60 frames per second.
   * Only the render dispatch is limited — the simulation integrates every
   * frame unchanged. Never applied while an XR session presents or a video
   * capture runs, and suppressed during perf measurements. An unsupported
   * value falls back to Off.
   */
  get fpsCap(): FpsCap { return this._visualSettingsController.fpsCap; }
  set fpsCap(cap: FpsCap) { this._visualSettingsController.fpsCap = cap; }

  /** @deprecated Use `viewer.visualSettings.shadowMapSize` instead. Will be removed in v2.0. */
  set shadowMapSize(size: number) { this._visualSettings.shadowMapSize = size; }

  /** @deprecated Use `viewer.visualSettings.shadowRadius` instead. Will be removed in v2.0. */
  set shadowRadius(radius: number) { this._visualSettings.shadowRadius = radius; }

  // #region VisualSettingsProxies — post-processing side-effect setters
  //
  // The proxies below delegate to PostProcessingManager — the source of
  // truth for all composer-related state since plan-177 phase 7b. They
  // retain the same names as the original RVViewer setters so the 71
  // external consumers continue to work unchanged. The side-effects
  // (composer lazily ensured, `_renderDirty` flag set, AO pass lazy-
  // imported) all happen inside the manager now, not here.
  //
  // NOTE: These are NOT pure delegations — they trigger composer creation
  // and other side-effects, so they are intentionally NOT marked
  // `@deprecated`. They remain the official API surface for these
  // properties until / unless a future refactor exposes
  // `viewer.postProcessing` directly.

  /**
   * Ambient-occlusion backend: 'off' | 'gtao' | 'n8ao'. Composer passes on WebGL, the TSL GTAO node
   * on WebGPU. Switching to 'n8ao' triggers a dynamic import of the `n8ao`
   * package; if the module isn't installed or fails to load, the mode
   * silently reverts to 'gtao' with a console warning so the UI stays honest.
   */
  get aoMode(): AOMode { return this._postProcessing.aoMode; }
  set aoMode(mode: AOMode) { this._postProcessing.aoMode = mode; }

  /**
   * Legacy back-compat: boolean toggle mapping onto `aoMode`.
   *   true  → aoMode = 'gtao' (current default)
   *   false → aoMode = 'off'
   * Prefer `aoMode` directly in new code.
   */
  get ssaoEnabled(): boolean { return this._postProcessing.ssaoEnabled; }
  set ssaoEnabled(v: boolean) { this._postProcessing.ssaoEnabled = v; }

  /** AO blend intensity (0 = invisible, 1 = full). Writes to whichever backend
   *  is currently active; non-active backend picks it up on next activation. */
  get ssaoIntensity(): number { return this._postProcessing.ssaoIntensity; }
  set ssaoIntensity(v: number) { this._postProcessing.ssaoIntensity = v; }

  /** AO sampling radius in world units (GTAO scale; N8AO radius is derived). */
  get ssaoRadius(): number { return this._postProcessing.ssaoRadius; }
  set ssaoRadius(v: number) { this._postProcessing.ssaoRadius = v; }

  /** Whether bloom (glow on bright areas) is enabled — both renderers (plan-763). */
  get bloomEnabled(): boolean { return this._postProcessing.bloomEnabled; }
  set bloomEnabled(v: boolean) { this._postProcessing.bloomEnabled = v; }

  /** Bloom glow intensity (0–2). */
  get bloomIntensity(): number { return this._postProcessing.bloomIntensity; }
  set bloomIntensity(v: number) { this._postProcessing.bloomIntensity = v; }

  /** Brightness threshold for bloom (0–1). */
  get bloomThreshold(): number { return this._postProcessing.bloomThreshold; }
  set bloomThreshold(v: number) { this._postProcessing.bloomThreshold = v; }

  /** Bloom spread radius (0–1). */
  get bloomRadius(): number { return this._postProcessing.bloomRadius; }
  set bloomRadius(v: number) { this._postProcessing.bloomRadius = v; }

  // #endregion VisualSettingsProxies

  // ─── Profiler Overlay ────────────────────────────────────────────────

  /** Show/hide the stats-gl FPS/CPU/GPU overlay. */
  get showStats(): boolean { return this.statsReady && this.performanceStats.dom.style.display !== 'none'; }
  set showStats(v: boolean) { if (this.statsReady) this.performanceStats.dom.style.display = v ? '' : 'none'; }

  /** Enable/disable periodic renderer.info console logging. */
  rendererInfoLogging = false;

  // ─── Renderer Info (for dev tools) ────────────────────────────────────

  /** Diagnostic GPU info for the DevTools panel. Returns the active GPU
   *  immediately and merges in optional high-perf / low-power adapter
   *  data once the async probe resolves (typically <1 frame). */
  getGPUInfo(): GPUInfo | null {
    return this._gpuInfo;
  }

  /** Performance-tier diagnosis derived from the active GPU and any
   *  available adapter probes. Recomputed each call so it reflects the
   *  latest probe result without needing an event subscription. */
  getGPUAnalysis(): GPUAnalysis | null {
    return this._gpuInfo ? analyzeGPU(this._gpuInfo) : null;
  }

  /** Pick-path timing snapshot (raycast split, hit resolve, highlight apply).
   *  Polled by the DevTools "Picking & Highlight" section. */
  getPickMetrics(): PickMetricsSnapshot {
    return this._pickMetrics.snapshot();
  }

  /**
   * plan-756 memory gate for the MAIN MODEL (`web_status.bake`): pick-structure
   * bytes, CSR node-table bytes / rows, segments, clusters, the geometry bytes
   * they accelerate and the resulting percentage. `null` when nothing is baked.
   *
   * Deliberately the loaded model's own `BakedAsset`, not the registry: the
   * registry's `stats()` also counts planner placements (they share the
   * viewer's registry), and the 5 % gate is read per model.
   */
  getMainModelPickStats(): (PickMemoryStats & { pickMode: 'structure' | 'linear' }) | null {
    const baked = this._lastLoadResult?.bakedAsset ?? null;
    if (!baked) return null;
    // `pickMode` (plan-757 Phase 3 commit B): `linear` = the structure-free
    // walk is on for every chunk (`rv-webviewer-pick-structure` = 0).
    const pickMode = this._pickBackend?.usesStructure === false ? 'linear' : 'structure';
    return { ...pickMemoryStats([baked]), pickMode };
  }

  /** Load-time metadata/interaction stats of the current model (or null). */
  getMetadataLoadStats(): { metadataNodes: number; aabbCount: number; aabbBuildMs: number; hoverableFaceRanges: number } | null {
    return this._lastLoadResult?.metadataStats ?? null;
  }

  /**
   * Get renderer performance info (triangles, draw calls, etc.).
   *
   * `drawCalls` / `triangles` are the main SCENE pass of the last rendered
   * frame — what "draw calls" means to anyone reading the number. The full
   * per-pass split (shadow, AO, outline, post, overlay, plugins, total) is
   * `frame`, which is the viewer's live accounting object (reference-stable,
   * mutated in place each rendered frame — copy it if you need to keep it).
   */
  getRendererInfo(): {
    /** Scene-pass triangles of the last rendered frame (NOT the load-time model count — see `lastLoadResult.triangleCount`). */
    triangles: number;
    /** Scene-pass draw calls of the last rendered frame. */
    drawCalls: number;
    /** Per-pass accounting of the last rendered frame (rv-frame-stats.ts). */
    frame: FrameStats;
    /** GPU-resident BufferGeometry objects (`info.memory.geometries`). */
    geometries: number;
    /** GPU-resident textures INCLUDING render-target textures (`info.memory.textures`). */
    textures: number;
    /** Render targets owned by the composer, its passes and the shadow map — explains part of `textures`. */
    renderTargets: number;
    programs: number;
    /** Mesh nodes of the loaded model (counted at load, 0 when nothing is loaded). */
    meshCount: number;
    /** Live baked instances of the viewer's registry (plan-753 Phase 3): the
     *  in-place baked model AND the planner placements, which share this
     *  registry. Carries the plan-756 memory-gate numbers (pick structure +
     *  CSR node table against the chunk geometry bytes). */
    bake: ReturnType<BakeRegistry['stats']>;
    /** Materials before dedup (from GLB) */
    materialsOriginal: number;
    /** Materials after dedup + uber-material pass (unique references still on meshes) */
    materialsUnique: number;
    /** Meshes baked onto the RVUberMaterial singleton (0 if uber pass was a no-op) */
    uberBakedMeshCount: number;
    /** Meshes that shared an already-baked BufferGeometry instead of cloning (plan-153) */
    uberSharedGeometryReuses: number;
    /** Meshes that had to clone their geometry because of a material conflict (plan-153) */
    uberClonedGeometryCount: number;
    /** Orphaned source BufferGeometries that Pass 3 disposed (plan-153) */
    uberDisposedSourceGeometries: number;
    /** Loader bake of the current model (plan-753 Phase 4): chunks / keep
     *  meshes / triangles of the in-place `BakedAsset`, 0 when not baked. */
    loaderBake: { chunks: number; keep: number; triangles: number; sources: number };
  } {
    const info = this.renderer.info;
    const dedup = this._lastLoadResult?.dedupResult;
    const uber = this._lastLoadResult?.uberResult;
    const baked = this._lastLoadResult?.bakedAsset ?? null;
    const composer = this._postProcessing.composer;
    return {
      // triangles / drawCalls are the SCENE pass of the last complete frame
      // (see _frame). Reading info.render directly would give the sum over
      // every pass — shadow, AO, outline, bloom, overlay, plugins.
      triangles: this._frame.scene.triangles,
      drawCalls: this._frame.scene.calls,
      frame: this._frame,
      geometries: (info as unknown as { memory?: { geometries?: number } }).memory?.geometries ?? 0,
      textures: (info as unknown as { memory?: { textures?: number } }).memory?.textures ?? 0,
      renderTargets: countRenderTargets(composer, this.dirLight?.shadow?.map ?? null, this._groundReflector?.renderTargets() ?? []),
      programs: (info as unknown as { programs?: unknown[] }).programs?.length ?? 0,
      meshCount: this._lastLoadResult?.meshCount ?? 0,
      bake: this.bakeRegistry.stats(),
      materialsOriginal: dedup?.originalCount ?? 0,
      materialsUnique: dedup?.uniqueCount ?? 0,
      uberBakedMeshCount: uber?.bakedMeshCount ?? 0,
      uberSharedGeometryReuses: uber?.sharedGeometryReuses ?? 0,
      uberClonedGeometryCount: uber?.clonedGeometryCount ?? 0,
      uberDisposedSourceGeometries: uber?.disposedSourceGeometries ?? 0,
      loaderBake: {
        chunks: baked?.chunks.length ?? 0,
        keep: baked?.keep.length ?? 0,
        triangles: baked?.triangles ?? 0,
        sources: baked ? baked.chunks.reduce((n, c) => n + c.pick.segmentCount, 0) : 0,
      },
    };
  }

  /**
   * Run a quick GPU benchmark: render N frames in a tight loop (no vsync),
   * return uncapped FPS and average frame time.
   */
  async runBenchmark(frames = 120): Promise<{ uncappedFps: number; avgFrameMs: number; headroom: number }> {
    // Force a GPU flush before starting
    this.renderer.render(this.scene, this.camera);
    const ctx = this.renderer.getContext();
    const isWebGL = 'finish' in ctx;
    if (isWebGL) (ctx as WebGL2RenderingContext).finish();

    const start = performance.now();
    for (let i = 0; i < frames; i++) {
      this.renderer.render(this.scene, this.camera);
    }
    if (isWebGL) (ctx as WebGL2RenderingContext).finish();
    const elapsed = performance.now() - start;

    const avgFrameMs = elapsed / frames;
    const uncappedFps = Math.round(1000 / avgFrameMs);
    // Headroom: how much faster than 60fps are we? e.g., 180fps = 3x headroom
    const headroom = Math.round((1000 / avgFrameMs) / 60 * 100);

    return { uncappedFps, avgFrameMs: +avgFrameMs.toFixed(2), headroom };
  }

  // ─── Viewport Offset (delegated to CameraManager) ──────────────────

  /** Compute current viewport offset from open panels (hierarchy, inspector, left panels).
   *  Returns undefined when no panels obscure the viewport.
   *  NOTE: Uses INSPECTOR_PANEL_WIDTH from layout-constants internally. */
  getCurrentViewportOffset(): ViewportOffset | undefined {
    return this._cameraManager.getCurrentViewportOffset();
  }

  // ─── Camera Animation (delegated to CameraManager) ─────────────────

  /**
   * Smoothly animate the camera to a new position and orbit target.
   * @param position  Target camera position.
   * @param target    Target orbit center.
   * @param duration  Animation duration in seconds (default 0.6).
   * @param easing    'easeOut' (default, snappy click response) or 'easeInOut'
   *                  (smooth start AND stop — scripted/agent flights).
   * @param tag       Optional owner tag; `cancelCameraAnimation(tag)` cancels only this flight.
   * @param updateEndpoint Refresh a moving destination on each animation tick.
   */
  animateCameraTo(position: Vector3, target: Vector3, duration = 0.6, easing: import('./rv-camera-manager').CameraEasing = 'easeOut', tag?: string, updateEndpoint?: (position: Vector3, target: Vector3) => void): void {
    this._cameraManager.animateCameraTo(position, target, duration, easing, tag, updateEndpoint);
  }

  /** Literal runtime pose; command boundary owns Unity/mm conversion. */
  setCameraPose(position: Vector3, target: Vector3, options: { projection?: ProjectionType; fov?: number; orthoHeight?: number; duration?: number }): void {
    this._cameraManager.setCameraPose(position, target, options);
    this.markRenderDirty();
  }

  /** Whether a camera animation is currently in progress. */
  get isCameraAnimating(): boolean { return this._cameraManager.isCameraAnimating; }

  /**
   * Smoothly animate between perspective and orthographic projection.
   * Element-wise lerps between the two cameras' projection matrices, then
   * commits the actual camera swap at the end of the tween.
   */
  animateProjectionTo(v: ProjectionType, duration = 0.4): void {
    this._cameraManager.animateProjectionTo(v, duration);
  }

  /** Whether a projection animation is currently in progress. */
  get isProjectionAnimating(): boolean { return this._cameraManager.isProjectionAnimating; }

  // ─── Camera Follow / Sit-On (delegated to CameraManager) ───────────
  //
  // CameraManager is an internal implementation detail (no public getter); the
  // Follow/Sit-On modes are exposed through these facade methods, consistent
  // with animateCameraTo(). Each kicks markRenderDirty() so the first follow
  // tick runs even under render-on-demand (avoids a render-on-demand chicken/egg).

  /**
   * Start orbit-follow of a moving target (keeps relative offset). Orbit stays
   * live: a right-drag / one-finger drag of the NavigationController turns
   * about the carried target (plan-515 Phase 2), the wheel and pinch zoom, a
   * pan is inert. A drag 'start' still lets an agent-eye follow let go first.
   */
  startCameraFollow(src: FollowSource, owner: CameraFollowOwner = 'selection'): void {
    this._cameraManager.startFollow(src, owner);
    this.markRenderDirty();
  }

  /** Start sit-on: ride the target's pose with free mouse look (perspective only). */
  startCameraSitOn(src: FollowSource, seat?: Vector3, owner: CameraFollowOwner = 'selection'): void {
    this._cameraManager.startSitOn(src, seat, owner);
    this.markRenderDirty();
  }

  /** Leave follow/sit-on; `restore` animates back to the entry view. */
  stopCameraFollow(restore = true): void {
    this._cameraManager.stopFollowMode(restore);
    this.markRenderDirty();
  }

  /** Apply a Sit-On mouse-look delta (pixels). No-op outside Sit-On. */
  applyCameraLookDelta(dx: number, dy: number): void {
    this._cameraManager.applyLookDelta(dx, dy);
  }

  /** Current camera follow mode ('off' | 'follow' | 'siton'). */
  get cameraFollowMode(): 'off' | 'follow' | 'siton' { return this._cameraManager.followMode; }

  /** Owner and source of the active follow, or null when inactive. */
  get cameraFollowOwner(): CameraFollowOwner | null { return this._cameraManager.followOwner; }
  get cameraFollowSource(): FollowSource | null { return this._cameraManager.followSource; }

  // ──── Helper Methods für HMI/Plugin-Konsumenten (Phase 4b of plan-182) ────
  //
  // Diese Methoden delegieren an die Sub-Facaden (_scene/_camera/_controls)
  // und sind die EMPFOHLENE API für HMI-Komponenten + neue Plugins.
  // Direkte Zugriffe wie `viewer.scene.traverse(...)` sind `@deprecated`.

  /** Iterate over all nodes in the loaded model. Delegates to SceneFacade. */
  eachNode(fn: (node: Object3D, path: string) => void): void {
    this._scene.eachNode(fn);
  }

  /** Project a node's world position to screen pixels. Returns null if camera/renderer
   *  absent or node behind camera. */
  projectToScreen(node: Object3D, out?: Vector2): Vector2 | null {
    return this._scene.projectToScreen(node, out);
  }

  /** Project an arbitrary world point to screen pixels. */
  projectPoint(point: Vector3, out?: Vector2): Vector2 | null {
    return this._scene.projectPoint(point, out);
  }

  /** Snapshot of current camera state (position, OrbitControls target, quaternion).
   *  Optional `out` parameter for GC-free hot paths in HMI useFrame hooks. */
  getCameraState(out?: { position: Vector3; target: Vector3 }) {
    return this._camera.getCameraState(out);
  }

  /** Apply a partial OrbitControls configuration. Used by Settings panels.
   *  Wraps multiple property writes that previously went directly to `viewer.controls.X = val`.
   *  `wheelZoomToCursor` switches the mouse-wheel zoom anchor of the NavigationController
   *  (true = cursor, the default; false = canvas centre); `navigateAroundCursorPoint`
   *  switches the orbit / pan anchor (false = controls.target, the default; true = the
   *  surface point under the cursor). */
  setControlsConfig(cfg: Partial<{ rotateSpeed: number; panSpeed: number; zoomSpeed: number; dampingFactor: number; enabled: boolean; wheelZoomToCursor: boolean; navigateAroundCursorPoint: boolean }>): void {
    this._controls.setConfig(cfg);
  }

  /** Toggle verbose renderer-info logging. Used by DevTools panel.
   *  Replaces direct `viewer.rendererInfoLogging = v` writes. */
  setDebugLogging(enabled: boolean): void {
    this.rendererInfoLogging = enabled;
  }

  // ─── Private ──────────────────────────────────────────────────────────

  private lastRenderTime = 0;
  /** Shadow map dirty flag — when false, shadow pass is skipped entirely. */
  private _shadowsDirty = true;
  /** The session's shared uber material — see {@link ensureUberMaterial}.
   *  Survives `clearModel()` on purpose (plan-752 S2). */
  private _uberMaterial: RVUberMaterial | null = null;
  /** Max shadow padding from model load (scene-wide coverage). */
  private _shadowPadMax = 100;
  /** Render dirty flag — when false, renderer.render() is skipped (Phase 4: render-on-demand). */
  private _renderDirty = true;
  /** The installed render strategy (plan-2215) — null = the unchanged mono path. */
  private _renderStrategy: RenderStrategy | null = null;
  /** Set by renderFrameForCapture(): this frame renders mono even with a strategy. */
  private _strategyBypass = false;

/** The reused strategy context (fields refreshed per frame). */
  private _strategyContext: { -readonly [K in keyof RenderStrategyContext]: RenderStrategyContext[K] } | null = null;
  /** Open shader pre-compiles ({@link _precompileModelShaders}). While > 0, `render()` draws
   *  nothing — a frame drawn mid-compile would link every pending program synchronously. */
  private _compileRenderHold = 0;

/** The last render()'s main pass threw (plan-537 F2d, read by renderFrameForCapture). */
  private _lastRenderFailed = false;
  /** Running video capture (plan-537) — null when live. See beginCapture(). */
  private _capture: CaptureState | null = null;
  /**
   * Per-pass draw-call / triangle accounting of the most recent rendered
   * frame (rv-frame-stats.ts). Mutated in place during `render()` — never
   * reallocated, so `getRendererInfo().frame` is reference-stable — and left
   * untouched on frames the render-on-demand gate skips, so the 200ms
   * DevTools poll always sees the last COMPLETE frame.
   */
  private readonly _frame: FrameStats = createFrameStats();
  /** Seconds of render time remaining for damping decay after the last user
   *  input (Phase 4). Time-based (plan-568) so the decay window is the same at
   *  30, 60 or 144 rendered frames per second. */
  private _dampingSecondsRemaining = 0;
  /** Reference to the ground plane mesh (if created). */
  private _groundMesh: Mesh | null = null;
  /** Floor base color (default white). */
  private _groundColor = new Color(0xffffff);
  /** Optional floor reflection mirror — the WebGL `Reflector` adapter, or the
   *  TSL mirror created lazily once the TSL module is loaded (plan-763). Null
   *  without a ground plane. */
  private _groundReflector: GroundReflector | null = null;

  // Isolate-overlay and desaturation pass state now live in PostProcessingManager.

  private fixedUpdate(dt: number): void { return this._simulationController.fixedUpdate(dt); }

  // ─── Defensive Plugin Iteration (Phase 5 of plan-182) ────────────────────

  /** @internal */
  _snapshotPrePlugins(): readonly RVViewerPlugin[] { return this._pluginHost.snapshotPrePlugins(); }

  /** @internal */
  _snapshotPostPlugins(): readonly RVViewerPlugin[] { return this._pluginHost.snapshotPostPlugins(); }

  /** Drop cached plugin snapshots after any pre/post list mutation. */
  private _invalidatePluginSnapshots(): void { return this._pluginHost.invalidatePluginSnapshots(); }

  // ─── _runTickCallbacks — per-stage SimLoopFacade tick (Phase 5 of plan-182) ─

  /** Run all onTick callbacks for a given stage, with defensive snapshot.
   *  Each callback is wrapped in try/catch — one failing callback does not stop the others.
   *  @internal */
  private _runTickCallbacks(stage: TickStage, dt: number): void { return this._simulationController._runTickCallbacks(stage, dt); }

  // ─── _tickOnce — Synchronous tick for tests (Phase 5 of plan-182) ────────
  //
  // Calls the EXACT same code path as the production fixedUpdate(), so tests
  // can step the simulation deterministically without spinning up a real
  // SimulationLoop / requestAnimationFrame chain.
  //
  // Usage in tests: `(viewer as any)._tickOnce(0.016)`

  /** @internal */
  _tickOnce(dt: number): void { return this._simulationController._tickOnce(dt); }

  /**
   * Render the overlay-only layers (highlights + measurement markers, lines,
   * distance labels) on top of whatever is currently in the back buffer.
   *
   * Called AFTER the main scene render AND after `plugin.onRender` so the
   * gaussian-splat plugin's library render (which alpha-blends splat pixels
   * with `depthTest=true / depthWrite=false`) cannot overwrite overlays —
   * those visually disappeared into the splat backdrop otherwise even
   * though their materials use depthTest=false.
   *
   * Background-nulling guards three.js' Background.js which would call
   * `forceClear=true` and wipe the back buffer when scene.background is a
   * Color (mirrors the same dance _renderIsolateMode performs).
   *
   * `camera` defaults to the navigation camera; a render strategy passes the
   * camera of each of its views (plan-2215), so overlays sit where that view
   * draws the scene. Under an active scissor only that rectangle's depth clears.
   */
  private _renderOverlayLayers(camera: Camera = this.camera): void { return this._renderLoopController._renderOverlayLayers(camera); }

  /** `RenderStrategyContext.renderViewport` — scene pass + overlay pass into one rectangle. */
  private _renderStrategyViewport(rect: Readonly<ViewportRect>, camera: Camera): void { return this._renderLoopController._renderStrategyViewport(rect, camera); }

  /**
   * The strategy branch of `render()`. Returns true when the strategy drew the
   * frame (its overlay passes included). On a throw the strategy is removed,
   * the frame renders mono, then `onFailed` runs exactly once (also when the
   * mono fallback throws — that throw reaches render()'s recovery) — returns
   * false, so the generic overlay pass completes the mono frame. The render
   * target bound at entry is restored before viewport and scissor.
   */
  private _renderWithStrategy(strategy: RenderStrategy, frameDt: number): boolean { return this._renderLoopController._renderWithStrategy(strategy, frameDt); }

  /**
   * Render one full frame synchronously through the SAME path as the live
   * render loop — isolate 3-pass composite, EffectComposer/TSL post, plugin
   * onRender and the overlay pass all included.
   *
   * Used by the MCP screenshot capture (rv-frame-capture.ts): a raw
   * `renderer.render(scene, camera)` bypasses the isolate composition and
   * post-processing, so captures would not match what the user sees in the
   * viewport (e.g. an active isolate showed no dimming in screenshots).
   * The renderer has no preserveDrawingBuffer, so callers must read the
   * drawing buffer in the same tick after this returns.
   *
   * Returns false when the frame's main render pass threw (the viewer's
   * self-healing recovery ran, but the drawing buffer holds a broken frame) or
   * when the Three render path is paused — plan-537 F2d: a video capture
   * aborts instead of encoding it.
   */
  renderFrameForCapture(): boolean { return this._captureController.renderFrameForCapture(); }

  // ─── Video capture hooks (plan-537) ───────────────────────────────────

  /**
   * Record a deterministic MP4 of the loaded model (plan-537) — the entry the
   * CLI (`npm run record`) drives through `page.evaluate`. Lazy-imports the
   * capture engine and the muxer, so neither costs the normal viewer anything.
   */
  recordVideo(
    options: import('./engine/rv-video-capture').VideoRecordOptions,
  ): Promise<import('./engine/rv-video-capture').VideoRecordResult> { return this._captureController.recordVideo(options); }

  /**
   * Encode a sequence of image frames into an MP4 in the browser (plan-550) —
   * the CLI muxes the PNG frames of a cinematic recording through this.
   * Lazy-imports the capture engine and the muxer like {@link recordVideo}.
   */
  async muxVideoFrames(
    options: import('./engine/rv-video-capture').MuxFramesOptions,
  ): Promise<import('./engine/rv-video-capture').MuxFramesResult> { return this._captureController.muxVideoFrames(options); }

  /**
   * One image of the 3D scene (plan-557 `captureStill`) — the entry the CLI's `--still` drives
   * (plan-556 F5b: with `resetSimulation` + `steps` the image shows a defined sim state, so the
   * lazy import cannot change it). The dialog calls `captureStill` directly (no await before the
   * take-over).
   */
  captureStill(
    options: import('./engine/rv-video-capture').StillCaptureOptions,
  ): Promise<import('./engine/rv-video-capture').StillCaptureResult> { return this._captureController.captureStill(options); }

  /**
   * The recording HMI (plan-556): recording UI context, HMI settle per frame, the 3D underlay and
   * the layer mode — driven by the CLI (`npm run record -- --hmi …`) and the record dialog's tab
   * capture. See `engine/rv-recording-hmi.ts`.
   */
  get recordingHmi(): RecordingHmiApi { return this._captureController.recordingHmi; }

  /**
   * The comparable state of this viewer (plan-600 F5). THE one collector, so a
   * golden pulled from Playwright (`page.evaluate`) and one pulled from a
   * vitest test are the same projection — see `rv-state-snapshot.ts`.
   */
  collectStateSnapshot(): StateSnapshot { return this._captureController.collectStateSnapshot(); }

  /** True while a video capture owns the viewer (the session lock, F2b). */
  get isCapturing(): boolean { return this._captureController.isCapturing; }

  /** Why the running capture must stop (model change, dispose), else null. */
  get captureAbortReason(): string | null { return this._captureController.captureAbortReason; }

  /** Sizes of the render pass during the running capture (output × supersample). */
  get captureRenderSize(): { width: number; height: number } | null { return this._captureController.captureRenderSize; }

  /** GPU limits the capture caps its supersampled render size against (F11). */
  getCaptureGpuLimits(): { maxTextureSize: number; maxRenderbufferSize: number; maxViewportWidth: number; maxViewportHeight: number } { return this._captureController.getCaptureGpuLimits(); }

  /**
   * Preflight of the supported capture states (plan-537 F1b). Returns the
   * reason a capture cannot start, or null. Never changes the viewer.
   */
  capturePreflight(): string | null { return this._captureController.capturePreflight(); }

  /**
   * Take over the viewer for a video capture (plan-537 F2/F2b/F2c/F5b/F11):
   * stop the live loop, force DPR 1, size every target to `width × height ×
   * supersample`, suspend wall-clock effects (selection, hover, ping/flash,
   * pulsing outlines), take the camera, scale pixel-based sizes by the
   * supersample factor and optionally raise AO/bloom and shadow resolution.
   * Throws if the preflight fails; everything is restored by {@link endCapture}.
   */
  beginCapture(opts: {
    width: number;
    height: number;
    supersample?: number;
    frameDt: number;
    fullResPost?: boolean;
    shadowMapSize?: number | null;
    /** plan-557 F2c: WebLabel reference height (px); absent / null = the output height. */
    labelReferenceHeight?: number | null;
  }): void { return this._captureController.beginCapture(opts); }

  /** The loop's fixed simulation step rate in Hz (plan-2330: `loop.fixedTimeStepHz`, the
   *  default 60 Hz unless engine code changed it) — what a capture steps the model with. */
  get simStepHz(): number { return this._simulationController.simStepHz; }

  /** Advance the simulation by `steps` production fixed ticks of `fixedDt` seconds — by default
   *  the loop's step (plan-2330 3b: 1/60 by default, 1/250 with the loop at 250 Hz) (F2e). */
  captureStep(steps: number, fixedDt = this.loop.fixedTimeStep): void { return this._captureController.captureStep(steps, fixedDt); }

  /**
   * Place the capture camera (F5b): position, look-at target, optional fov
   * (perspective). Matrices are updated here; no controls / damping involved.
   */
  setCaptureCameraPose(position: Vector3, target: Vector3, fov?: number | null): void { return this._captureController.setCaptureCameraPose(position, target, fov); }

  /**
   * Render one capture frame at capture time `timeSec` (F1/F2d). `frameDt` is
   * the render-time delta handed to render-time ticks (1/fps for the first
   * sub-render of a frame, 0 for further jittered sub-renders). `jitterX/Y`
   * shift the projection by a sub-pixel offset of the RENDER grid (F11 `max`).
   * Returns false when the frame failed — the caller aborts.
   */
  captureRenderFrame(timeSec: number, frameDt: number, jitterX = 0, jitterY = 0): boolean { return this._captureController.captureRenderFrame(timeSec, frameDt, jitterX, jitterY); }

  /**
   * Hand the viewer back after a capture — ALWAYS called (finally), also after
   * an error or abort. Restores everything {@link beginCapture} saved and
   * restarts the loop only if it was running before (F2b).
   */
  endCapture(): void { return this._captureController.endCapture(); }

  /** Size renderer, post-processing, outline and toon targets together, set aspect. */
  private _applyCaptureSize(w: number, h: number, aspect: number): void { return this._captureController.applyCaptureSize(w, h, aspect); }

  /** Change the directional shadow-map resolution (old map disposed, re-rendered). */
  private _setShadowMapSize(size: number): void {
    const shadow = this.dirLight.shadow;
    if (this.isWebGPU) invalidateNodeShadowBindings(this.renderer, this.dirLight, size); // plan-767 run 4
    shadow.mapSize.set(size, size);
    // WebGL re-creates a nulled map on the next shadow pass. The WebGPURenderer
    // OWNS `shadow.map` (its ShadowNode sets it once and resizes it on a
    // mapSize change, ShadowNode.js:585/704); disposing it there destroys a
    // texture the node keeps binding — every later submit is rejected and the
    // canvas stays grey (plan-763).
    if (shadow.map && !this.isWebGPU) {
      shadow.map.dispose();
      shadow.map = null as unknown as typeof shadow.map;
    }
    shadow.camera.updateProjectionMatrix();
    this._shadowsDirty = true;
    this._renderDirty = true;
  }

  /**
   * Keep the viewer alive when a render pass throws mid-frame. The aborted
   * frame stops at the crashing object, so everything sorted after it is
   * missing from the presented image — repeated crashes look like "parts of
   * the model disappeared" and, once the loop dies, a frozen/blank viewport.
   *
   * Known signature: `… toArray is not a function` from three's
   * PureArrayUniform.setValueV4fArray — a material's `clippingPlanes`
   * uniform received the raw Plane[] instead of the projected Float32Array
   * (race between the Section tool's plane attach and the material's
   * program/uniform rebuild; seen on GLB assets whose materials carry
   * section planes at load, delta-robot bug #10). Self-heal: force a
   * program + clipping-uniform rebuild on every material that carries
   * section planes; if the crash persists, strip the planes entirely —
   * losing the section cut beats a dead viewport.
   *
   * Returns true when the frame is worth retrying on the next tick.
   */
  private _recoverFromRenderException(err: unknown): boolean { return this._renderLoopController._recoverFromRenderException(err); }

  /**
   * `controls.update()` with a frame-time-scaled damping factor (plan-568):
   * OrbitControls applies its `dampingFactor` once per call, so at 30 rendered
   * frames per second the glide would last twice as long. The configured
   * factor is restored right after the update.
   */
  private _updateControlsTimeBased(frameDt: number): void { return this._renderLoopController._updateControlsTimeBased(frameDt); }

  private render(forCapture = false): void { return this._renderLoopController.render(forCapture); }

  // ─── Extracted Helper Methods ────────────────────────────────────────

  /** Detect whether the real WebGPU backend is active (not forceWebGL). */
  private _detectWebGPU(renderer: Renderer): boolean { return this._bootController._detectWebGPU(renderer); }

  /** plan-271 Phase 4 SPIKE opt-in: GPU compute for MU instance transforms.
   *  Hard AND — requires the REAL WebGPU backend (`hasCompute`) AND an
   *  explicit flag (`?mucompute=1` or localStorage 'rv-mu-compute' = '1').
   *  The compute path is NEVER on by default. Returns the renderer to route
   *  into `LoadGLBOptions.muComputeRenderer`, or undefined for the CPU path. */
  private _muComputeRenderer(): unknown { return this._bootController._muComputeRenderer(); }

  /**
   * The click of the viewer, given an already resolved pick (plan-2215 Phase 7).
   *
   * Extracted unchanged from the canvas `pointerup` handler, which calls it with
   * the hit of `raycastForRVNodeDetailed`; the flystick bridge calls it with the
   * hit of `raycastManager.raycastRay`. In this order: an open drive / sensor
   * chart filters on the HOVERED node; a `pick:'action'` component fires its
   * click (`object-clicked`) and is never selected; otherwise the node is
   * selected (`shiftKey`, `ctrlKey` or `metaKey` toggles, as in the hierarchy) and
   * `object-clicked` is emitted; `null` clears the selection and the focus. `clientX/clientY` are the screen position of a
   * pointer click — a WebLabel there also frames the node; a ray click has none.
   */
  clickFromHit(
    hit: { path: string; hitPoint?: [number, number, number] } | null,
    modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; clientX?: number; clientY?: number; longPress?: boolean; clickCount?: number } = {},
  ): void {
    // Normal selection: route through SelectionManager.
    const hitPath = hit?.path ?? null;
    const hitPoint = hit?.hitPoint;
    const hitNode: Object3D | null = hitPath && this.registry ? this.registry.getNode(hitPath) ?? null : null;

    // Chart filter from the hit: a ray click never sets hoveredNode.
    if (this._clickChartMode(hitPath && hitNode ? { node: hitNode, path: hitPath } : null)) return;

    if (hitPath && hitNode) {
      // `pick:'action'` (plan-753 Decision 7): the click fires the
      // component (`object-clicked` → ComponentEventDispatcher → onClick)
      // and never selects the node.
      const isAction = (this.registry?.getComponentTypes(hitPath) ?? [])
        .some((t) => getCapabilities(t).pick === 'action');
      if (isAction) {
        this.emit('object-clicked', { path: hitPath, node: hitNode, hitPoint, longPress: modifiers.longPress, clickCount: modifiers.clickCount });
        return;
      }
      // Shift, Ctrl or Cmd toggles the node, exactly like a modifier click in the
      // hierarchy; the planner leaves modifier clicks to this pipeline too.
      if (modifiers.shiftKey || modifiers.ctrlKey || modifiers.metaKey) {
        this.selectionManager.toggle(hitPath, hitPoint);
      } else {
        this.selectionManager.select(hitPath, hitPoint);
        // A click on a WebLabel selects AND frames the object it names (the
        // label is an aux pick target of its node, so the hit resolved to it).
        if (modifiers.clientX !== undefined && modifiers.clientY !== undefined
          && this.webLabelManager.labelAt(modifiers.clientX, modifiers.clientY)) this.fitToNodes([hitNode]);
      }
      // Backward compat: emit object-clicked for existing listeners.
      // hitPoint lets click consumers tell WHERE on the object the click
      // landed (e.g. the snap-flip icon overlay distinguishes a click on its
      // sprite from a click on the object's geometry — both resolve to the
      // same placed root via the aux-target / ancestor-override resolution).
      this.emit('object-clicked', { path: hitPath, node: hitNode, hitPoint, longPress: modifiers.longPress, clickCount: modifiers.clickCount });
    } else {
      // Clicked empty space
      this.selectionManager.clear();
      this.clearFocus();
    }
  }

  /** Chart filter click on the HOVERED node; true = the click was consumed. */
  private _clickChartMode(target?: { node: Object3D; path: string } | null): boolean {
    // undefined = canvas hover; else the given hit (null = none).
    const rm = this.raycastManager;
    const t = target ? this.registry?.getComponentTypes(target.path) ?? [] : [];
    const hoveredNode = target === undefined ? rm?.hoveredNode ?? null : target?.node ?? null;
    const hoveredType = target === undefined ? rm?.hoveredNodeType ?? null
      : t.includes('Drive') ? 'Drive' : t.includes('Sensor') ? 'Sensor' : null;
    const hoveredDrive = (hoveredNode && hoveredType === 'Drive')
      ? this.registry?.findInParent<RVDrive>(hoveredNode, 'Drive') ?? null
      : null;

    // Drive chart special mode: filter drives on click
    if (hoveredDrive && this.driveChartOpen) {
      this.filterDrives(hoveredDrive.name);
      return true;
    }

    // Sensor chart special mode: filter sensors on click
    if (hoveredNode && hoveredType === 'Sensor' && this.sensorChartOpen) {
      const path = this.registry?.getPathForNode(hoveredNode);
      if (path) {
        this.filterNodes(hoveredNode.name);
        this.emit('object-clicked', { path, node: hoveredNode });
      }
      return true;
    }
    return false;
  }

  /** Bind all canvas event listeners. Called ONCE in the constructor. */
  private _bindCanvasEvents(canvas: HTMLCanvasElement): void { return this._bootController._bindCanvasEvents(canvas); }

  // ─── Context Menu Helpers ───────────────────────────────────────────

  /** Cancel the long-press timer (touch context menu). */
  cancelLongPress(): void { return this._bootController._cancelLongPress(); }

  /** Handle long-press firing: raycast and open context menu. */
  private _handleLongPress(e: PointerEvent): void { return this._bootController._handleLongPress(e); }

  /**
   * Raycast from a mouse event and open the context menu on the hit node.
   * Shared by the `contextmenu` event handler and long-press handler.
   */
  private _openContextMenuFromEvent(e: MouseEvent): void { return this._bootController._openContextMenuFromEvent(e); }
  // #endregion CanvasInput

  /** Set up XR if available (WebGPU real backend has no XR support). */
  private _setupXR(renderer: Renderer, container: HTMLElement): void { return this._bootController._setupXR(renderer, container); }

  /** Initialize stats-gl with fallback for WebGPU incompatibility. */
  private _setupStats(renderer: Renderer): void { return this._bootController._setupStats(renderer); }

  // Ground plane factory (createGroundFade) and the checker pattern helper
  // (drawCheckerPattern) now live in `engine/rv-ground-plane.ts`. The
  // floor sizing constants now live in `viewer/rv-viewer-visual-settings.ts`.
}

