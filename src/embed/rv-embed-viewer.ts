// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Lightweight production facade over the real WebViewer engine subsystems.
 *
 * The facade intentionally excludes RVViewer, plugins, React/MUI, industrial
 * interfaces, editor tooling, post-processing, WebGPU and stats. It owns one
 * scene, renderer and fixed-step pipeline and is terminal after dispose().
 *
 * Navigation (plan-515 Phase 1b) is the main viewer's: the same
 * `NavigationController` with the controller defaults (wheel zoom toward the
 * surface under the cursor, orbit about controls.target, pan in the plane
 * through it - `navigateAroundCursorPoint` stays off here -, trackpad orbit, dynamic near/far per frame), fed by this embed's OWN
 * `RaycastManager` + `PickBackend` (rebuilt per load, surface picks only - no
 * hover UI) and its OWN `SceneScale`. F / Shift+F frame the scene (the embed
 * has no selection) through a `SelectionManager` on the embed's canvas as
 * keyboard scope, so only the focused viewer on a page reacts. Perspective
 * only - the embed offers no projection switch.
 */

import type { SignalValue } from '../core/engine/rv-signal-value';
import {
  ACESFilmicToneMapping,
  AmbientLight,
  Box3,
  Color,
  DirectionalLight,
  type InstancedMesh,
  Material,
  Mesh,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Texture,
  Vector3,
  WebGLRenderer,
  NeutralToneMapping,
  PCFShadowMap,
  PlaneGeometry,
  PMREMGenerator,
  ShadowMaterial,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RVEmbedLookJobs, type RVEmbedLookJob } from './rv-embed-look-jobs';
import { importEmbedContactShadow } from './rv-embed-look-imports';
import { captureEmbedStudioState, normalizeEmbedExposure } from './rv-embed-studio-state';
import type { RVEmbedEnvironment } from './rv-embed-environment';
import type { RVEmbedContactShadow } from './rv-embed-contact-shadow';
import { classifyGPU, detectActiveGPU } from '../core/engine/rv-gpu-info';
import {
  normalizeEmbedQuality, pickEmbedQuality, RVEmbedQualityProbe,
  type RVEmbedQuality, type RVEmbedQualityAttribute, type RVEmbedQualityChangeDetail, type RVEmbedQualitySources,
} from './rv-embed-quality';
import {
  disposeComponentsInSubtree,
  loadGLB,
  type LoadResult,
} from '../core/engine/rv-scene-loader';
import { BakeRegistry } from '../core/engine/rv-bake-registry';
import { buildInitContext, type InitContextBase, type InitSubsystems } from '../core/engine/rv-init-context';
import { collectDeferredPlacements, type PlacementInstancer } from '../core/engine/rv-placement-instancer';
import type { DocumentScope } from '../core/library/library-origin';
import { createViewerPlacementInstancer, mergePlacedLogic, type PlacementHost } from '../core/engine/rv-placement-integrate';
import { createUberMaterial, type RVUberMaterial } from '../core/engine/rv-uber-material';
import type { RVLogicEngine } from '../core/engine/rv-logic-engine';
import { SimulationLoop } from '../core/engine/rv-simulation-loop';
import { allocateDocumentOpenId } from '../core/engine/rv-document-open';
import { closeNativeOpening } from '../core/project/rv-native-lifecycle-hooks';
import { wireLoadMeterVisibility } from '../core/engine/rv-sim-load-visibility';
import { createSimClock, type SimClockSource } from '../core/engine/rv-sim-clock';
import { readModelSimStepHz } from '../core/engine/rv-sim-step';
import { getSimBackgroundSettings, subscribeSimBackgroundSettings } from '../core/sim-background-settings-store';
import { CoreSubsystems } from '../core/engine/rv-core-subsystems';
import { ContinuousRunner } from '../core/material-flow/continuous-runner';
import { CameraManager, type ViewerCameraState } from '../core/rv-camera-manager';
import type { SignalStore } from '../core/engine/rv-signal-store';
import type { RVIKPath } from '../core/engine/rv-ik-path';
import { configureOrbitControls } from '../core/engine/rv-orbit-controls-config';
import { RaycastManager } from '../core/engine/rv-raycast-manager';
import { PickBackend } from '../core/engine/rv-pick-backend';
import type { RVHighlightManager } from '../core/engine/rv-highlight-manager';
import { NavigationController } from '../core/engine/rv-navigation-controller';
import { fitFloor } from '../core/engine/rv-navigation-math';
import {
  SceneScale,
  SCENE_SCALE_INVALIDATING_EVENTS,
  computeContentBoundsInto,
  computeMovingBoundsInto,
} from '../core/engine/rv-scene-scale';
import { SelectionManager } from '../core/engine/rv-selection-manager';
import type { ViewerHost } from '../core/engine/rv-viewer-host';
import { resetEmbedEngineRegistries } from './rv-embed-registry-reset';
import { embedExtensionFactories, embedComponentFeatures, type RVEmbedExtensionFactory, type RVEmbedExtension } from './rv-embed-extensions';
import {
  RVEmbedDirector,
  type RVEmbedDirectorApi,
  type RVEmbedDirectorCameraAction,
  type RVEmbedDirectorCameraPose,
  type RVEmbedDirectorEvents,
  type RVEmbedDirectorScript,
} from './rv-embed-director';

export type RVEmbedSignalValue = SignalValue;

export interface RVEmbedCameraPose {
  position: readonly [number, number, number];
  target: readonly [number, number, number];
}

export interface RVEmbedCameraFocusOptions {
  /** Extra framing multiplier. Values above 1 leave more space around the node. */
  padding?: number;
  /** Camera transition duration in milliseconds. Zero applies immediately. */
  durationMs?: number;
}

export interface RVEmbedSignalsApi {
  subscribe(name: string, callback: (value: RVEmbedSignalValue) => void): () => void;
  write(name: string, value: RVEmbedSignalValue): void;
}

export interface RVEmbedCameraApi {
  focus(nodePath: string, options?: RVEmbedCameraFocusOptions): void;
  tween(pose: RVEmbedCameraPose, durationMs: number): void;
}

export interface RVEmbedNodeTransformState {
  nodePath: string;
  position: readonly [number, number];
  transform: readonly [number, number, number];
}

/** Options of {@link RVEmbedViewer.setStudioLook}. */
export interface RVEmbedStudioOptions {
  environmentIntensity?: number;
  keyIntensity?: number;
  ambientIntensity?: number;
  /** Darkness of the ground shadow on the page, 0..1. */
  shadowOpacity?: number;
  /** Bake a static 256² contact shadow in a lazy chunk. Default true. */
  contactShadow?: boolean;
  exposure?: number;
  toneMapping?: 'neutral' | 'aces';
  /** Optional .hdr URL; loaded lazily after the RoomEnvironment frame. */
  environmentUrl?: string;
  /** Direction from the model centre towards the key light. */
  keyDirection?: [number, number, number];
}

export interface RVEmbedOptions {
  /** Device tier selection. Default auto; unknown attribute values warn and use auto. */
  quality?: string | null;
  /** Called once when auto quality steps down after its valid FPS window. */
  onQualityChange?: (detail: RVEmbedQualityChangeDetail) => void;
  /** Optional deterministic measurement sources; defaults to performance.now and this viewer's counter. */
  qualitySources?: Partial<RVEmbedQualitySources>;
  /** Called after the first frame with the final studio lighting. */
  onLookReady?: (detail: RVEmbedLookReadyDetail) => void;
  /** Canvas to render into. When omitted, a detached canvas is created. */
  canvas?: HTMLCanvasElement;
  /** Device-pixel-ratio cap. Default 1.5. */
  dprCap?: number;
  /** Background CSS color. null means transparent. Default '#1a1d21'. */
  background?: string | null;
  /** Render width when the canvas has no layout width. */
  width?: number;
  /** Render height when the canvas has no layout height. */
  height?: number;
  /** Named director script stored in the loaded GLB's rv_extras. */
  director?: string | null;
  /** Embed-element event bridge for director steps, errors and visual state. */
  directorEvents?: RVEmbedDirectorEvents;
  /** Shared embed lifecycle signal. Aborting it disposes this viewer. */
  signal?: AbortSignal;
}

export interface RVEmbedLookReadyDetail {
  /** Phase 2 selects the quality tier here. */
  quality: RVEmbedQuality;
  environment: 'hdri' | 'fallback';
}

/** Result of controlled renderer rehydration. */
export interface RehydrateResult {
  /** Milliseconds from renderer creation through the first rendered frame. */
  firstFrameMs: number;
}

interface SignalSubscription {
  name: string;
  callback: (value: RVEmbedSignalValue) => void;
  unsubscribe: (() => void) | null;
}

class RVEmbedSignals implements RVEmbedSignalsApi {
  private store: SignalStore | null = null;
  private readonly subscriptions = new Set<SignalSubscription>();
  private disposed = false;

  constructor(signal: AbortSignal) {
    signal.addEventListener('abort', () => this.dispose(), { once: true });
  }

  attach(store: SignalStore | null): void {
    if (this.store === store || this.disposed) return;
    for (const subscription of this.subscriptions) {
      subscription.unsubscribe?.();
      subscription.unsubscribe = null;
    }
    this.store = store;
    if (!store) return;
    for (const subscription of this.subscriptions) {
      subscription.unsubscribe = store.subscribe(subscription.name, subscription.callback);
    }
  }

  subscribe(name: string, callback: (value: RVEmbedSignalValue) => void): () => void {
    if (this.disposed) throw new Error('RVEmbedViewer is disposed');
    const subscription: SignalSubscription = {
      name,
      callback,
      unsubscribe: this.store?.subscribe(name, callback) ?? null,
    };
    this.subscriptions.add(subscription);
    return () => {
      if (!this.subscriptions.delete(subscription)) return;
      subscription.unsubscribe?.();
      subscription.unsubscribe = null;
    };
  }

  write(name: string, value: RVEmbedSignalValue): void {
    if (this.disposed) throw new Error('RVEmbedViewer is disposed');
    if (!this.store) throw new Error('RVEmbedViewer has no loaded signal store');
    this.store.set(name, value);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.unsubscribe?.();
    this.subscriptions.clear();
    this.store = null;
  }
}

/**
 * Stateless no-op sinks of the embed's surface picker (plan-515 Phase 1b): the
 * embed has no highlight system and no event bus, and its picker runs with
 * hover disabled, so nothing ever reaches them. Module constants are safe to
 * share between embeds - they hold no state.
 */
const NOOP_PICK_EMITTER = { emit: (): void => {} };
const NOOP_HOVER_HIGHLIGHTER = {
  highlight: (): void => {},
  highlightInstancedMU: (): void => {},
  clear: (): void => {},
} as unknown as RVHighlightManager;
const NOOP_SELECTION_HIGHLIGHTER = {
  clearSelection: (): void => {},
  highlightSelection: (): void => {},
};
const SCALE_EVENTS: ReadonlySet<string> = new Set(SCENE_SCALE_INVALIDATING_EVENTS);

export class RVEmbedViewer {
  readonly scene = new Scene();
  renderer: WebGLRenderer;
  controls: OrbitControls;
  cameraManager: CameraManager;
  loop: SimulationLoop;
  readonly signals: RVEmbedSignalsApi;
  readonly camera: RVEmbedCameraApi;
  readonly director: RVEmbedDirectorApi;
  /** Content bounds / scale of THIS embed (plan-515): near/far and zoom caps. */
  readonly sceneScale: SceneScale;
  /**
   * Scale-adaptive wheel navigation - the main viewer's controller (plan-515
   * Phase 1b). Null while the context is suspended and after dispose().
   */
  navController: NavigationController | null = null;
  /**
   * Surface picker of the current load (plan-515 Phase 1b): chunk pick
   * structures of the bake + MU pools, hover disabled. Null without a model,
   * while the context is suspended and after dispose().
   */
  raycastManager: RaycastManager | null = null;

  private readonly sceneCamera: PerspectiveCamera;
  private readonly cameraState: ViewerCameraState;
  private readonly lifecycleSignal: AbortSignal;
  private readonly ownAbortController: AbortController | null;
  private loadMeterAbort = new AbortController();
  /** Background clock of the CURRENT loop (plan-2330); replaced with the loop on context restore. */
  private simClock: SimClockSource | null = null;
  /** Unsubscribes the *Keep simulating in background* preference; run in dispose(). */
  private simBackgroundOff: (() => void) | null = null;
  private readonly signalApi: RVEmbedSignals;
  private result: LoadResult | null = null;
  /**
   * plan-754 D20: the embed's own bake registry. One per viewer instance, and
   * the only owner of its placement instances — the embed has no planner, no
   * highlight system and no picking, so it needs the registry purely to place
   * the bake's template and to release it again at teardown.
   */
  private readonly bakeRegistry = new BakeRegistry();
  /**
   * plan-757 F4: the embed's OWN init dependencies — the same `InitSubsystems`
   * bag `RVViewer.initSubsystems()` fills, fed into the loader's one
   * `buildInitContext`. The embed has no HMI shell, so it owns none of the
   * viewer-shell managers (gizmos, lamps, outlines, scene buttons, chains,
   * machining, collision): those entries stay unset and the components
   * null-check, exactly as `CoreSubsystems` below is told with `null`s.
   * Transparency is an engine-only visual manager and is available here too.
   */
  private readonly initSubsystems: InitSubsystems = { transparency: { requestRender: () => {
    if (!this.disposed && !this.contextSuspended && !this.loopRunning) this.renderOnce();
  } } };
  /**
   * plan-757 Phase 2b (F8): the embed's placement instancer — the SAME engine
   * instancer `RVViewer.placements` is, built over a {@link PlacementHost} the
   * facade assembles from its own load result (no `RVViewer`, no Problems
   * panel: `reportProblems: false`). A runtime load defers every reference
   * (D7: nothing is grafted at runtime), so a model that references other
   * assets is empty without this — every reference is a placement, here too.
   */
  private readonly placements: PlacementInstancer;
  /** ONE uber material per embed session — the loader and the placement bake must share it (plan-752 S2). */
  private uber: RVUberMaterial | null = null;
  private ikPaths: RVIKPath[] = [];
  /**
   * The LogicStep engine of the current model (plan-769 Phase 6): created by the
   * first `mergePlacedLogic` — a placement's, or the model's own once its scene
   * is complete (`loadModel`). The loader builds no logic any more.
   */
  private logicEngine: RVLogicEngine | null = null;
  /** Extensions registered through the open seam (rv-embed-extensions.ts); empty in the community build. */
  private readonly extensions = new Map<RVEmbedExtensionFactory, RVEmbedExtension>();
  private extensionsReady = false;
  private readonly extensionInstances: RVEmbedExtension[] = [];
  private readonly core: CoreSubsystems;
  private runner: ContinuousRunner | null = null;
  private dprCap: number;
  private width: number;
  private height: number;
  private background: string | null;
  private loadGeneration = 0;
  private modelAbort = new AbortController();
  private disposed = false;
  private loopRunning = false;
  private contextSuspended = false;
  private resumeAfterContextRestore = false;
  private readonly suspendedPauseReasons = new Set<string>();
  private scrollPerformanceMode = false;
  private renderFrameInterval = 0;
  private renderAccumulator = 0;
  private appliedPixelRatio = 0;
  private tickCount = 0;
  private directorName: string | null;
  private readonly directorEvents: RVEmbedDirectorEvents | undefined;
  private readonly directorController: RVEmbedDirector;
  private readonly directorProjectionPoint = new Vector3();
  private readonly dragProjectionPoint = new Vector3();
  private readonly dragLocalPoint = new Vector3();
  /** F / Shift+F on the canvas scope (plan-515 R3-2); the selection stays empty. */
  private keyboard: SelectionManager | null = null;
  /** Canvas-press focus listener (the canvas is the keyboard scope) and its canvas. */
  private focusOnPress: (() => void) | null = null;
  private focusCanvas: HTMLCanvasElement | null = null;
  private leftButtonOrbits = false;
  private ambient!: AmbientLight;
  private sun!: DirectionalLight;
  /** Studio look: environment, soft key-light shadow, shadow-only ground. */
  private studio: { ground: Mesh; options: RVEmbedStudioOptions; target: { dispose(): void }; shadows: Map<Mesh, [boolean, boolean]>; restore(): void } | null = null;
  private readonly lookJobs = new RVEmbedLookJobs();
  private studioOptions: RVEmbedStudioOptions | null = null;
  private readonly onLookReady: RVEmbedOptions['onLookReady'];
  private studioEventCanvas: HTMLCanvasElement | null = null;
  private readonly onStudioContextLost = (event: Event): void => {
    event.preventDefault();
    this.suspendContext();
  };
  private readonly onStudioContextRestored = (): void => {
    if (!this.disposed && this.contextSuspended && this.studioEventCanvas) this.resumeContext(this.studioEventCanvas);
  };
  private readonly onQualityVisibility = (): void => this.sampleQuality();
  private completedFrames = 0;
  private qualityTier: RVEmbedQuality = 'full';
  private qualityAttribute: RVEmbedQualityAttribute = 'auto';
  private qualitySelected = false;
  private fpsReduced = false;
  private qualityDecided = false;
  private qualityProbe: RVEmbedQualityProbe | null = null;
  private readonly qualitySources: RVEmbedQualitySources;
  private readonly onQualityChange: RVEmbedOptions['onQualityChange'];
  private contactShadow: RVEmbedContactShadow | null = null;

  constructor(options: RVEmbedOptions = {}) {
    this.dprCap = normalizeDprCap(options.dprCap);
    this.width = normalizeDimension(options.width ?? options.canvas?.width, 640);
    this.height = normalizeDimension(options.height ?? options.canvas?.height, 400);
    this.background = options.background === undefined ? '#1a1d21' : options.background;
    this.directorName = options.director ?? null;
    this.directorEvents = options.directorEvents;
    this.onLookReady = options.onLookReady;
    this.onQualityChange = options.onQualityChange;
    this.qualitySources = {
      now: options.qualitySources?.now ?? (() => performance.now()),
      renderedFrames: options.qualitySources?.renderedFrames ?? (() => this.renderedFrames),
    };
    this.ownAbortController = options.signal ? null : new AbortController();
    this.lifecycleSignal = options.signal ?? this.ownAbortController!.signal;

    this.renderer = this.createRenderer(options.canvas);
    this.sceneCamera = new PerspectiveCamera(50, this.width / this.height, 0.01, 5000);
    this.sceneCamera.position.set(3, 2, 3);
    this.controls = this.createControls();

    this.cameraState = {
      perspCamera: this.sceneCamera,
      orthoCamera: new OrthographicCamera(-1, 1, 1, -1, 0.01, 5000),
      _activeCamera: this.sceneCamera,
      controls: this.controls,
      renderer: this.renderer,
      _renderDirty: true,
      leftPanelManager: {},
      getPlugin: () => undefined,
    } as unknown as ViewerCameraState;
    this.cameraManager = new CameraManager(this.cameraState);

    const ambient = new AmbientLight(0xffffff, 0.7);
    const sun = new DirectionalLight(0xffffff, 1.4);
    sun.position.set(5, 10, 4);
    this.scene.add(ambient, sun, sun.target);
    this.ambient = ambient;
    this.sun = sun;

    if (options.quality != null) this.setQuality(options.quality);

    this.loop = this.createLoop();
    this.signalApi = new RVEmbedSignals(this.lifecycleSignal);
    this.signals = this.signalApi;
    this.camera = {
      focus: (nodePath, focusOptions) => this.focusCamera(nodePath, focusOptions),
      tween: (pose, durationMs) => this.tweenCamera(pose, durationMs),
    };
    this.directorController = new RVEmbedDirector({
      signal: this.lifecycleSignal,
      resolveNode: (path) => this.result?.registry.getNode(path) ?? null,
      resolveCamera: (action) => this.resolveDirectorCamera(action),
      getCameraPose: () => this.getDirectorCameraPose(),
      setCameraPose: (pose) => this.setDirectorCameraPose(pose),
      projectNode: (node) => this.projectDirectorNode(node),
      writeSignal: (name, value) => this.signalApi.write(name, value),
      events: this.directorEvents,
    });
    this.director = this.directorController;

    const viewer = this;
    this.core = new CoreSubsystems({
      get isConnected() { return false; },
      get playback() { return viewer.result?.playback ?? null; },
      get logicEngine() { return viewer.logicEngine; },
      get ikPaths() { return viewer.ikPaths; },
      get replayRecordings() { return viewer.result?.replayRecordings ?? []; },
      get drives() { return viewer.result?.drives ?? []; },
      get transportManager() { return viewer.result?.transportManager ?? null; },
      tankFillManager: null,
      pipeFlowManager: null,
      lampManager: null,
      get transparencyManager() { return viewer.initSubsystems.transparency?.manager; },
      sceneButtonManager: null,
      energyChainManager: null,
      // The embed runtime has no highlight system and no HMI shell, so a
      // collision report would have nowhere to go (plan-394).
      collisionManager: null,
      gizmoManager: { tick: (_elapsedMs: number) => false },
      markRenderDirty: () => {},
      markShadowsDirty: () => {},
    });

    this.placements = createViewerPlacementInstancer(this.placementHost());

    this.sceneScale = new SceneScale({
      computeContentBounds: (out) => { computeContentBoundsInto(this.scene, out); },
      computeMovingBounds: (out) => {
        const r = this.result;
        if (!r) return false;
        return computeMovingBoundsInto(
          r.drives, r.transportManager?.mus, (roots) => this.cameraManager.computeNodeBounds(roots), out,
        );
      },
    });
    this.wireInput();
    this.syncExtensions();

    this.lifecycleSignal.addEventListener('abort', () => this.dispose(), { once: true });
  }

  /**
   * The {@link PlacementHost} of this facade (plan-757 F8): every field reads
   * the CURRENT load result, so a placement that lands after `loadModel`
   * resolved joins the drives, signals and logic of the model it belongs to.
   * The embed runs everything as trusted (`allowUntrustedLogic: true`, as the
   * loader is told), keeps no problems store and has no render-mode swap.
   */
  private _documentOpenId = 0;
  get documentOpenId(): number { return this._documentOpenId; }

  private placementHost(): PlacementHost {
    const viewer = this;
    // Drives of a placement are PUSHED here; without a model there is nothing
    // to push into and the throwaway keeps the host total.
    const noDrives: LoadResult['drives'] = [];
    return {
      get documentOpenId() { return viewer.documentOpenId; },
      get scene() { return viewer.scene; },
      // plan-2227: a placed asset may carry a SignalConnector too.
      features: embedComponentFeatures,
      get registry() { return viewer.result?.registry ?? null; },
      get signalStore() { return viewer.result?.signalStore ?? null; },
      get transportManager() { return viewer.result?.transportManager ?? null; },
      get drives() { return viewer.result?.drives ?? noDrives; },
      get logicEngine(): RVLogicEngine | null { return viewer.logicEngine; },
      set logicEngine(engine: RVLogicEngine | null) { if (viewer.result) viewer.logicEngine = engine; },
      groups: null,
      get bakeRegistry() { return viewer.bakeRegistry; },
      get placementUberMaterial() { return viewer.uber; },
      isWebGPU: false,
      logicRunState: 'active',
      registerDeferredLogic: () => { /* the embed runs trusted: nothing is ever deferred */ },
      initContext: (): InitContextBase | null => {
        const r = viewer.result;
        if (!r) return null;
        return buildInitContext({
          registry: r.registry, signalStore: r.signalStore, transportManager: r.transportManager,
          scene: viewer.scene, ...viewer.initSubsystems,
        });
      },
      allowUntrustedLogic: true,
      // The loop renders every frame while it runs; a placement landing on a
      // stopped loop (manual `step()` diagnostics) is drawn once right away.
      markRenderDirty: () => { if (!viewer.loopRunning) viewer.renderOnce(); },
      // No event bus - the content events only invalidate the scene scale
      // (plan-515: a placement that lands changes the bounds).
      emit: (event: string, data?: unknown) => {
        if (event === 'layout-content-removed') viewer.initSubsystems.transparency?.manager?.releaseBelow((data as { root: Object3D }).root);
        if (SCALE_EVENTS.has(event)) viewer.sceneScale.invalidate();
      },
      reportProblems: false,
    };
  }

  /**
   * Load or replace a GLB through the production component pipeline.
   * `opts.library` (plan-780 R2): the document is library B's; absent = open project.
   */
  async loadModel(url: string, data?: ArrayBuffer, opts?: { library?: { providerId: string; sourceId: string } }): Promise<LoadResult> {
    this.assertUsable();
    const scope: DocumentScope = opts?.library ? { providerId: opts.library.providerId, sourceId: opts.library.sourceId } : null;
    this.modelAbort.abort();
    const modelAbort = this.modelAbort = new AbortController();
    const generation = ++this.loadGeneration;
    this.clearModel();
    this._documentOpenId = allocateDocumentOpenId(this._documentOpenId);
    resetEmbedEngineRegistries();
    this.syncExtensions();
    this.callExtensions('onBeforeModelLoad');
    this.uber ??= createUberMaterial(false);

    // plan-754 D20: the embed runs the FULL pipeline like the main viewer —
    // load → prepare → bake → drop → place → init. `preserveHierarchy: true` is
    // gone: it is a mesh-bake flag, and the embed is a simulating production
    // runtime with no authoring, no per-part picking and no hierarchy panel, so
    // there was never anything for the individual source meshes to serve. The
    // only entry left without a bake is the asset editor, which authors the
    // tree. The bake needs a `BakeRegistry` — one per viewer, released with the
    // model.
    const result = await loadGLB(url, this.scene, {
      documentOpenId: this.documentOpenId,
      ...this.initSubsystems,
      data,
      bakeRegistry: this.bakeRegistry,
      sharedUber: this.uber,
      allowUntrustedLogic: true,
      loadKinematicsSidecar: false,
      // plan-2227: on-demand core components (SignalConnector) — the embed has no FeatureLoader.
      features: embedComponentFeatures,
      // plan-757 Phase 2b (F8): a reference is a placement here as well — the
      // loader leaves every reference node empty and `this.placements` fills
      // them in below, through the same recipe the main viewer uses.
      deferPlacements: true,
      shouldAbort: () => (
        this.disposed
        || this.lifecycleSignal.aborted
        || generation !== this.loadGeneration
      ),
    });

    if (this.disposed || this.lifecycleSignal.aborted || generation !== this.loadGeneration) {
      this.disposeLoadResult(result);
      throw new DOMException('RVEmbedViewer load aborted', 'AbortError');
    }

    this.result = result;
    this.syncExtensions();
    // plan-2330 Phase 3a: the model's own step (main root only; placements never decide it).
    this.loop.setFixedTimeStepHz(readModelSimStepHz(result.root).hz);
    this.ikPaths = result.registry.getAll<RVIKPath>('IKPath').map((entry) => entry.instance);
    this.runner = new ContinuousRunner(
      result.transportManager,
      { tick: () => {} },
      this.core,
    );
    this.signalApi.attach(result.signalStore);
    // plan-515 Phase 1b: the surface picker of this load (the main viewer
    // builds its RaycastManager + PickBackend per load, too). The backend reads
    // the bake registry live, so the placements below pick without a rebuild.
    this.installPicker();
    // The document's references become placements: queued, sealed (one settle
    // per load) and AWAITED — `loadModel` resolves with the scene complete, the
    // embed's scene-ready contract in one line. A superseding load aborts the
    // queue through `clearModel` → `placements.clearDocument()`.
    this.placements.setDocumentKey(this.placements.keyOf({ catalogId: '', glbUrl: url }, null));
    this.placements.materializeDeferred(collectDeferredPlacements(result.root, scope));
    this.placements.sealLoad();
    await this.placements.whenMaterialized();
    if (this.disposed || this.lifecycleSignal.aborted || generation !== this.loadGeneration) {
      throw new DOMException('RVEmbedViewer load aborted', 'AbortError');
    }
    // plan-769 Phase 6 (D20): the model's own LogicSteps, built ONCE against the
    // complete scene through the function a placement uses — a step addressed
    // into a placed asset finds its target. (Placement content is skipped: each
    // placement merged its own steps at its integration.)
    mergePlacedLogic(this.placementHost(), result.root);
    // plan-516 F1 (like the main viewer at model load): the pre-placed MUs the
    // loader classified (pallets standing on the line) are simulated from the start.
    (result.transportManager as { activatePreplaced?: () => void }).activatePreplaced?.();
    this.syncExtensions();
    if (this.extensions.size > 0) {
      const isStale = (): boolean => this.disposed || this.lifecycleSignal.aborted || generation !== this.loadGeneration;
      const context = {
        scene: this.scene, root: result.root, registry: result.registry, signalStore: result.signalStore,
        logicEngine: this.logicEngine, loadResult: result, isStale, signal: modelAbort.signal,
      };
      let abortWait!: () => void;
      const aborted = new Promise<void>(resolve => { abortWait = resolve; });
      modelAbort.signal.addEventListener('abort', abortWait, { once: true });
      try {
        const pending: Promise<void>[] = [];
        for (const extension of [...this.extensions.values()]) {
          if (isStale()) break;
          try {
            pending.push(Promise.resolve(extension.onModelLoaded?.(context)).catch(error => {
              console.warn('[rv-embed] extension failed on model load:', error);
            }));
          } catch (error) { console.warn('[rv-embed] extension failed on model load:', error); }
        }
        if (isStale()) abortWait();
        await Promise.race([Promise.all(pending), aborted]);
      } finally { modelAbort.signal.removeEventListener('abort', abortWait); }
      if (isStale()) throw new DOMException('RVEmbedViewer load aborted', 'AbortError');
    }
    this.extensionsReady = true;
    this.sceneScale.invalidate();
    this.fitCamera();
    this.renderOnce();
    this.runNamedDirector();
    return result;
  }

  /** Live placement state — `viewer.placements` of the main viewer, for diagnostics/tests. */
  get placementInstancer(): PlacementInstancer {
    return this.placements;
  }

  /**
   * The embed's keyboard scope (plan-515 R3-2): its canvas — focusable,
   * focused on a press. F / Shift+F / Escape act only for key events that pass
   * through it.
   */
  get keyboardScope(): HTMLElement {
    return this.renderer.domElement;
  }

  /** Raw loaded store for diagnostics/tests. Public consumers use signals. */
  get signalStore(): SignalStore | null {
    return this.result?.signalStore ?? null;
  }

  /** Last production loader result, or null before/after a model load. */
  get loadResult(): LoadResult | null {
    return this.result;
  }

  /** Named GLB director selected by the element's director attribute. */
  get namedDirector(): string | null {
    return this.directorName;
  }

  setDirector(name: string | null): void {
    this.director.stop();
    this.directorName = name;
    this.runNamedDirector();
  }

  /** Lets the left mouse button orbit as well (web-page convention). */
  setLeftButtonOrbit(enabled: boolean): void {
    this.leftButtonOrbits = enabled;
  }

  /** Snap an active director tween and stop choreography before user control. */
  takeOver(): void {
    this.directorController.takeover();
  }

  /**
   * Frame the whole scene content - F and Shift+F in the embed (it has no
   * selection, so F without a selection = the scene, plan-515 R2-4). Same
   * bounds walk as the main viewer (`computeContentBoundsInto`, placements
   * included) and the same 1 mm framing floor (F2); the view direction is kept,
   * the distance comes from the embed's own aspect-exact fit.
   */
  frameSceneContent(animate = true): void {
    if (this.disposed || this.contextSuspended) return;
    const box = computeContentBoundsInto(this.scene, new Box3());
    if (box.isEmpty()) return;
    const size = box.getSize(new Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    const floored = fitFloor(maxDim);
    if (floored > maxDim) box.expandByScalar((floored - maxDim) / 2);
    this.applyCameraBounds(box, 1.08, animate ? 600 : 0);
  }

  /**
   * Move a loaded node in the camera plane from a screen-space pointer delta.
   * The write targets the real Object3D local transform used by the engine.
   */
  dragNodeByScreenDelta(
    nodePath: string,
    deltaX: number,
    deltaY: number,
  ): RVEmbedNodeTransformState | null {
    this.assertUsable();
    const node = this.result?.registry.getNode(nodePath);
    if (!node) return null;

    this.sceneCamera.updateMatrixWorld(true);
    node.updateWorldMatrix(true, false);
    const projected = node.getWorldPosition(this.dragProjectionPoint).project(this.sceneCamera);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const width = rect.width || this.width;
    const height = rect.height || this.height;
    projected.x += (2 * finiteDelta(deltaX)) / width;
    projected.y -= (2 * finiteDelta(deltaY)) / height;
    projected.unproject(this.sceneCamera);

    this.dragLocalPoint.copy(projected);
    if (node.parent) {
      node.parent.updateWorldMatrix(true, false);
      node.parent.worldToLocal(this.dragLocalPoint);
    }
    node.position.copy(this.dragLocalPoint);
    node.updateMatrixWorld(true);
    return this.nodeTransformState(nodePath, node);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get isPlaying(): boolean {
    return this.loopRunning && !this.loop.isPaused;
  }

  get isContextSuspended(): boolean {
    return this.contextSuspended;
  }

  /** Fixed-step count for diagnostics and lifecycle verification. */
  get fixedTickCount(): number {
    return this.tickCount;
  }

  /** Completed viewer frames, including forced renders; skipped frames and offscreen bake passes do not count. */
  get renderedFrames(): number { return this.completedFrames; }

  /** Tier currently applied; retained across context restoration. */
  get quality(): RVEmbedQuality { return this.qualityTier; }

  setQuality(attr?: string | null): void {
    this.assertUsable();
    this.clearQualityProbe();
    this.qualitySelected = true;
    this.qualityAttribute = normalizeEmbedQuality(attr);
    const tier = pickEmbedQuality({
      gpu: classifyGPU(detectActiveGPU(this.renderer, 'webgl')),
      deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      attr: this.qualityAttribute,
    });
    const next = this.qualityAttribute === 'auto' && this.fpsReduced ? 'reduced' : tier;
    this.qualityTier = next;
    if (this.contextSuspended) return;
    this.applyPixelRatio();
    if (this.studioOptions) this.setStudioLook(true, this.studioOptions);
    else if (next === 'reduced') this.disableQualityShadows();
  }

  private disableQualityShadows(): void {
    if (this.contactShadow) this.lookJobs.release(this.contactShadow);
    this.contactShadow = null;
    this.renderer.shadowMap.enabled = false;
    this.sun.castShadow = false;
    this.sun.shadow.dispose();
    this.sun.shadow.map = null;
    this.sun.shadow.mapPass = null;
    this.recompileSceneMaterials();
  }

  private sampleQuality(): void {
    this.qualityProbe?.tick(!this.disposed && !this.contextSuspended && !document.hidden
      && !this.loop.isPaused && !this.scrollPerformanceMode);
  }

  private clearQualityProbe(): void {
    this.qualityProbe = null;
    document.removeEventListener('visibilitychange', this.onQualityVisibility);
  }

  private wireStudioRendererEvents(canvas: HTMLCanvasElement): void {
    this.unwireStudioRendererEvents();
    this.studioEventCanvas = canvas;
    canvas.addEventListener('webglcontextlost', this.onStudioContextLost);
    canvas.addEventListener('webglcontextrestored', this.onStudioContextRestored);
  }

  private unwireStudioRendererEvents(): void {
    this.studioEventCanvas?.removeEventListener('webglcontextlost', this.onStudioContextLost);
    this.studioEventCanvas?.removeEventListener('webglcontextrestored', this.onStudioContextRestored);
    this.studioEventCanvas = null;
  }

  /**
   * Studio look for light page backgrounds: a neutral
   * room environment for reflections, one soft shadow-casting key light fitted
   * to the model, and a shadow-only ground so the machine stands on the page.
   * Call after loadModel; disabling restores the default lights.
   */
  setStudioLook(enabled: boolean, options: RVEmbedStudioOptions = {}): void {
    this.assertUsable();
    this.clearStudioLook();
    if (!enabled) { this.renderOnce(); return; }
    if (!this.qualitySelected) this.setQuality(this.qualityAttribute);
    this.studioOptions = { ...options, exposure: normalizeEmbedExposure(options.exposure) };
    if (this.contextSuspended) return;
    this.wireStudioRendererEvents(this.renderer.domElement);
    const job = this.lookJobs.begin();
    // 2026-11-18: A softer key reduces the cast-shadow change as the live image fades in.
    const DEFAULT_STUDIO_KEY_INTENSITY = 1.32;
    const opts: Required<RVEmbedStudioOptions> = {
      environmentIntensity: options.environmentIntensity ?? 0.9,
      keyIntensity: options.keyIntensity ?? DEFAULT_STUDIO_KEY_INTENSITY,
      ambientIntensity: options.ambientIntensity ?? 0.12,
      shadowOpacity: options.shadowOpacity ?? 0.22,
      contactShadow: this.qualityTier === 'full' && (options.contactShadow ?? true),
      exposure: this.studioOptions.exposure!,
      toneMapping: options.toneMapping ?? 'neutral',
      keyDirection: options.keyDirection ?? [0.45, 1, 0.6],
      environmentUrl: options.environmentUrl?.trim() ?? '',
    };
    const root = this.result?.root ?? this.scene;
    const box = computeContentBoundsInto(root, new Box3());
    if (box.isEmpty()) return;
    const size = box.getSize(new Vector3());
    const center = box.getCenter(new Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 0.001);

    const pmrem = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    let target: ReturnType<PMREMGenerator['fromScene']>;
    try { target = pmrem.fromScene(room, 0.04); }
    finally { room.dispose(); pmrem.dispose(); }
    const restore = captureEmbedStudioState(this.scene, this.renderer, this.ambient, this.sun);
    this.scene.environment = target.texture;
    (this.scene as Scene & { environmentIntensity?: number }).environmentIntensity = opts.environmentIntensity;

    this.ambient.intensity = opts.ambientIntensity;
    const sun = this.sun;
    sun.intensity = opts.keyIntensity;
    const dir = new Vector3(...opts.keyDirection).normalize();
    sun.position.copy(center).addScaledVector(dir, maxDim * 2.5);
    sun.target.position.copy(center);
    sun.castShadow = this.qualityTier === 'full';
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    const cam = sun.shadow.camera as OrthographicCamera;
    const half = maxDim * 0.9;
    cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
    cam.near = maxDim * 0.5; cam.far = maxDim * 5;
    cam.updateProjectionMatrix();

    const ground = new Mesh(new PlaneGeometry(maxDim * 8, maxDim * 8), new ShadowMaterial({ opacity: opts.shadowOpacity }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(center.x, box.min.y + 0.0005, center.z);
    ground.receiveShadow = this.qualityTier === 'full';
    ground.name = '__rv_embed_studio_ground';
    ground.userData._rvGroundPlane = true;
    this.scene.add(ground);

    const shadows = new Map<Mesh, [boolean, boolean]>();
    root.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      shadows.set(mesh, [mesh.castShadow, mesh.receiveShadow]);
      mesh.castShadow = this.qualityTier === 'full';
      mesh.receiveShadow = this.qualityTier === 'full';
    });
    this.renderer.shadowMap.enabled = this.qualityTier === 'full';
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = true;
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.toneMapping = opts.toneMapping === 'aces' ? ACESFilmicToneMapping : NeutralToneMapping;
    this.renderer.toneMappingExposure = opts.exposure;
    this.recompileSceneMaterials();
    this.studio = { ground, options: opts, target, shadows, restore };
    this.renderOnce();
    // Start the lazy chunk only AFTER a real fallback frame has completed.
    const environment = opts.environmentUrl ? this.loadStudioEnvironment(job, opts.environmentUrl) : 'fallback';
    if (opts.contactShadow) {
      // Keep the import inside this branch: reduced quality must load no shadow code.
      this.setPaused('studio-shadow-bake', true);
      const shadowModule = importEmbedContactShadow();
      void this.finishStudioShadow(job, box, opts.shadowOpacity, environment, shadowModule);
    } else if (typeof environment === 'string') this.reportLookReady(job, environment);
    else void environment.then(decision => {
      if (!this.lookJobs.isCurrent(job)) return;
      this.renderOnce();
      this.reportLookReady(job, decision);
    });
  }

  clearStudioLook(): void {
    if (!this.studioOptions && !this.studio) return;
    this.clearQualityProbe();
    // Suspension owns these listeners until restoration, even if studio is disabled.
    if (!this.contextSuspended) this.unwireStudioRendererEvents();
    this.contactShadow = null;
    this.studioOptions = null;
    this.lookJobs.clear();
    this.setPaused('studio-shadow-bake', false);
    const studio = this.studio;
    if (!studio) return;
    this.studio = null;
    this.scene.remove(studio.ground);
    studio.ground.geometry.dispose();
    (studio.ground.material as Material).dispose();
    studio.target.dispose();
    for (const [mesh, flags] of studio.shadows) { [mesh.castShadow, mesh.receiveShadow] = flags; }
    studio.restore();
    if (this.qualityTier === 'reduced') this.disableQualityShadows();
    this.recompileSceneMaterials();
  }

  private async loadStudioEnvironment(job: RVEmbedLookJob, url: string): Promise<RVEmbedLookReadyDetail['environment']> {
    let environment: RVEmbedEnvironment;
    try {
      const { loadEmbedEnvironment } = await import('./rv-embed-environment');
      if (!this.lookJobs.isCurrent(job)) return 'fallback';
      environment = await loadEmbedEnvironment(this.renderer, url, job.signal);
    } catch (error) {
      if (!this.lookJobs.isCurrent(job)) return 'fallback';
      console.warn('[rv-embed] environment load failed; using RoomEnvironment:', error);
      return 'fallback';
    }
    if (!this.lookJobs.adopt(job, environment)) return 'fallback';
    this.scene.environment = environment.texture;
    return 'hdri';
  }

  private async finishStudioShadow(
    job: RVEmbedLookJob, box: Box3, opacity: number,
    environment: RVEmbedLookReadyDetail['environment'] | Promise<RVEmbedLookReadyDetail['environment']>,
    shadowModule: ReturnType<typeof importEmbedContactShadow>,
  ): Promise<void> {
    try {
      const { bakeEmbedContactShadow } = await shadowModule;
      if (!this.lookJobs.isCurrent(job) || !this.studio) return;
      const shadow = await bakeEmbedContactShadow(
        this.renderer, this.scene, box, [this.studio.ground], opacity, this.sceneCamera.layers.mask, job.signal,
      );
      if (!this.lookJobs.adopt(job, shadow)) return;
      this.contactShadow = shadow;
      this.scene.add(shadow.plane);
    } catch (error) {
      if (!this.lookJobs.isCurrent(job)) return;
      console.warn('[rv-embed] contact shadow unavailable; continuing without it:', error);
    } finally {
      // Preserve the start pose until baking completes, even across chunk loading.
      // A stale generation must not release a newer generation's pause reason.
      if (this.lookJobs.isCurrent(job)) this.setPaused('studio-shadow-bake', false);
    }
    const decision = await environment;
    if (!this.lookJobs.isCurrent(job)) return;
    // This completed frame contains BOTH the shadow (when available) and final environment.
    this.renderOnce();
    this.reportLookReady(job, decision);
  }

  /** Part B can wait for the other jobs in this generation before this seam. */
  private reportLookReady(job: RVEmbedLookJob, environment: RVEmbedLookReadyDetail['environment']): void {
    if (this.lookJobs.isCurrent(job) && !this.contextSuspended && !this.disposed) {
      if (this.qualityAttribute === 'auto' && this.qualityTier === 'full' && !this.qualityDecided) {
        this.qualityProbe = new RVEmbedQualityProbe(this.qualitySources, quality => {
          this.clearQualityProbe();
          this.qualityDecided = true;
          if (quality !== 'reduced') return;
          this.fpsReduced = true;
          this.qualityTier = 'reduced';
          this.disableQualityShadows();
          this.applyPixelRatio();
          this.onQualityChange?.({ quality: 'reduced', reason: 'fps' });
        });
        document.addEventListener('visibilitychange', this.onQualityVisibility);
      }
      this.onLookReady?.({ quality: this.qualityTier, environment });
    }
  }

  private recompileSceneMaterials(): void {
    this.scene.traverse((node) => {
      const material = (node as Mesh).material as Material | Material[] | undefined;
      if (Array.isArray(material)) material.forEach((m) => { m.needsUpdate = true; });
      else if (material) material.needsUpdate = true;
    });
  }

  /** Start rendering/integration and release an explicit user pause. */
  play(): void {
    this.assertUsable();
    this.setPaused('embed-user', false);
    this.setPaused('reduced-motion', false);
    if (this.contextSuspended) {
      this.resumeAfterContextRestore = true;
      return;
    }
    this.startLoop();
  }

  /** Pause fixed-step integration while rendering remains interactive. */
  pause(): void {
    if (this.disposed) return;
    this.setPaused('embed-user', true);
  }

  /** Backward-compatible alias for AP1 consumers. */
  resume(): void {
    this.play();
  }

  /** Apply or release a stable lifecycle pause reason. */
  setPaused(reason: string, paused: boolean): void {
    if (this.disposed) return;
    this.sampleQuality();
    if (this.contextSuspended) {
      if (paused) this.suspendedPauseReasons.add(reason);
      else this.suspendedPauseReasons.delete(reason);
    }
    this.loop.setPaused(reason, paused);
    this.sampleQuality();
  }

  /**
   * Advance simulation and render manually (tests/measurements, no RAF).
   *
   * Pass `{ render: false }` to advance the simulation WITHOUT drawing a frame.
   * That matters for long headless runs: under SwiftShader a forced
   * `renderer.render()` returns in ~0.25 ms but leaves work that is only
   * settled when the context is destroyed, so `dispose()` later pays ~72 ms per
   * rendered frame — 1200 stepped frames turn into ~90 s of teardown. A test
   * that asserts on simulation state (drives, sensors, MUs) and not on pixels
   * should step render-free and draw once at the end.
   */
  step(dt: number, options?: { render?: boolean }): void {
    this.assertUsable();
    this.fixedUpdate(dt);
    if (options?.render === false) return;
    this.render(dt, true);
  }

  /** Update render size and perspective aspect. */
  resize(width: number, height: number): void {
    if (this.disposed || this.contextSuspended) return;
    this.width = normalizeDimension(width, this.width);
    this.height = normalizeDimension(height, this.height);
    this.renderer.setSize(this.width, this.height, false);
    this.sceneCamera.aspect = this.width / this.height;
    this.sceneCamera.updateProjectionMatrix();
  }

  setDprCap(cap: number): void {
    this.dprCap = normalizeDprCap(cap);
    if (!this.disposed && !this.contextSuspended) this.applyPixelRatio();
  }

  /**
   * Reduce render work while the host page scrolls. State transitions apply
   * pixel ratio once; repeated scroll events do not reset renderer state.
   */
  setScrollPerformanceMode(active: boolean): void {
    if (this.disposed || this.scrollPerformanceMode === active) return;
    this.sampleQuality();
    this.scrollPerformanceMode = active;
    this.renderFrameInterval = active ? 1 / 30 : 0;
    this.renderAccumulator = 0;
    this.sampleQuality();
    if (!this.contextSuspended) this.applyPixelRatio();
  }

  setBackground(background: string | null): void {
    this.background = background;
    if (!this.disposed && !this.contextSuspended) this.applyBackground(this.renderer);
  }

  /** Capture the currently rendered scene for the manager's suspended poster. */
  captureFrame(): string | null {
    if (this.disposed || this.contextSuspended) return null;
    try {
      this.renderOnce();
      return this.renderer.domElement.toDataURL('image/webp', 0.82);
    } catch {
      return null;
    }
  }

  /** Reset shared engine registries when simulation ownership changes. */
  resetSharedRegistries(): void {
    if (!this.disposed) resetEmbedEngineRegistries();
  }

  /**
   * Controlled renderer release primitive used by the AP2d vignette manager.
   */
  suspendContext(): void {
    if (this.disposed || this.contextSuspended) return;
    const studioOptions = this.studioOptions;
    this.clearStudioLook();
    this.studioOptions = studioOptions;
    // Keep restoration observable while the studio renderer itself is released.
    this.wireStudioRendererEvents(this.renderer.domElement);
    this.contextSuspended = true;
    this.resumeAfterContextRestore = this.loopRunning;
    this.loop.setPaused('offscreen', true);
    this.suspendedPauseReasons.clear();
    for (const reason of this.loop.pauseReasons) this.suspendedPauseReasons.add(reason);
    this.stopLoop();
    this.unwireInput();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }

  /** Recreate renderer/controls after suspendContext and render one frame. */
  resumeContext(canvas?: HTMLCanvasElement, background?: string | null): RehydrateResult {
    this.assertUsable();
    if (!this.contextSuspended) return { firstFrameMs: 0 };
    if (background !== undefined) this.background = background;
    const studioOptions = this.studioOptions;
    this.clearStudioLook();
    const startedAt = performance.now();
    const controlsEnabled = this.controls.enabled;
    this.renderer = this.createRenderer(canvas);
    this.controls = this.createControls();
    this.controls.enabled = controlsEnabled;
    this.cameraState.controls = this.controls;
    this.cameraState.renderer = this.renderer as never;
    this.loop = this.createLoop();
    for (const reason of this.suspendedPauseReasons) this.loop.setPaused(reason, true);
    this.contextSuspended = false;
    if (studioOptions) this.setStudioLook(true, studioOptions);
    // plan-515 Phase 1b: controller, keyboard scope and picker on the NEW
    // canvas / controls (the old ones were released in suspendContext).
    this.wireInput();
    this.renderOnce();
    const firstFrameMs = performance.now() - startedAt;
    this.loop.setPaused('offscreen', false);
    if (this.resumeAfterContextRestore) this.startLoop();
    this.resumeAfterContextRestore = false;
    this.suspendedPauseReasons.clear();
    return { firstFrameMs };
  }

  /** Full terminal teardown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.modelAbort.abort();
    this.loadGeneration++;
    this.ownAbortController?.abort();
    this.loadMeterAbort.abort();
    this.director.stop();
    this.stopLoop();
    this.loop.setClockSource(null);
    this.simClock?.dispose();
    this.simClock = null;
    this.simBackgroundOff?.();
    this.simBackgroundOff = null;
    this.cameraManager.cancelCameraAnimation();
    this.unwireInput();
    this.controls.dispose();
    this.clearStudioLook();
    this.unwireStudioRendererEvents();
    // Resource dispose events need the renderer's allocation records, which
    // renderer.dispose() clears. Release model resources while they still exist.
    this.clearModel();
    if (!this.contextSuspended) {
      this.renderer.dispose();
      this.renderer.forceContextLoss();
    }
    this.callExtensions('dispose');
    this.extensions.clear();
    this.extensionInstances.length = 0;
    this.scene.clear();
    resetEmbedEngineRegistries();
  }

  /**
   * plan-515 Phase 1b: attach navigation to the CURRENT canvas and controls -
   * the controller (capture-phase wheel / pointer-down on the canvas, which is
   * also the keyboard scope: focusable, focused on a press), the F handler
   * and, with a model loaded, the surface picker. Mirrored by
   * {@link unwireInput}; runs at construction and after every resumeContext().
   */
  private wireInput(): void {
    this.unwireInput();
    const canvas = this.renderer.domElement;
    if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0;
    if (!canvas.style.outline) canvas.style.outline = 'none';
    const focus = (): void => {
      try { canvas.focus({ preventScroll: true }); } catch { /* detached */ }
    };
    canvas.addEventListener('pointerdown', focus);
    this.focusOnPress = focus;
    this.focusCanvas = canvas;

    this.navController = new NavigationController({
      canvas,
      captureTarget: canvas,
      leftButtonOrbits: () => this.leftButtonOrbits,
      getCamera: () => this.sceneCamera,
      controls: this.controls,
      getPicker: () => this.raycastManager,
      camera: this.cameraManager,
      getSceneScale: () => this.sceneScale.get(),
      // The loop renders every frame while it runs (and render() ticks this).
      markDirty: () => {},
    });

    const keyboard = new SelectionManager();
    keyboard.init(this.keyboardHost(canvas));
    this.keyboard = keyboard;

    if (this.result) this.installPicker();
  }

  /** Release everything {@link wireInput} attached (idempotent). */
  private unwireInput(): void {
    this.navController?.dispose();
    this.navController = null;
    this.keyboard?.dispose();
    this.keyboard = null;
    this.raycastManager?.dispose();
    this.raycastManager = null;
    if (this.focusCanvas && this.focusOnPress) {
      this.focusCanvas.removeEventListener('pointerdown', this.focusOnPress);
    }
    this.focusCanvas = null;
    this.focusOnPress = null;
  }

  /**
   * The minimal {@link ViewerHost} the embed's F handler needs: the canvas as
   * NON-primary keyboard scope (keys outside it never reach this embed), no
   * selection, F / Shift+F = frame the scene - only while the user may
   * navigate (`controls.enabled`: an rv-embed element before takeover ignores it).
   */
  private keyboardHost(canvas: HTMLCanvasElement): ViewerHost {
    const viewer = this;
    return {
      on: () => () => {},
      emit: () => {},
      registry: null,
      highlighter: NOOP_SELECTION_HIGHLIGHTER,
      keyboardScope: canvas,
      keyboardScopeIsPrimary: false,
      frameSceneContent: (animate?: boolean) => {
        if (viewer.controls.enabled) viewer.frameSceneContent(animate);
      },
    } as unknown as ViewerHost;
  }

  /**
   * (Re)build the surface picker for the current load on the current canvas.
   * Every load of the embed bakes (it never authors), so the chunk
   * `PickBackend` is the model's only pick geometry - the main viewer's
   * instance pick index serves unbaked authoring loads only.
   */
  private installPicker(): void {
    this.raycastManager?.dispose();
    this.raycastManager = null;
    const result = this.result;
    if (!result || this.contextSuspended || this.disposed) return;
    const picker = new RaycastManager(
      this.renderer, () => this.sceneCamera, this.scene,
      result.registry, NOOP_HOVER_HIGHLIGHTER, NOOP_PICK_EMITTER,
    );
    // No hover UI in the embed: navigation picks only (`raycastSurface` does
    // not look at the hover switch).
    picker.setEnabled(false);
    // Runtime studio helpers never participate in surface, click or hover picks.
    picker.addExcludeFilter(object => !!object.userData?._rvGroundPlane);
    picker.addBackend(new PickBackend(this.bakeRegistry));
    picker.setInstancedMeshes(collectMuPools(this.scene));
    this.raycastManager = picker;
  }

  private createLoop(): SimulationLoop {
    // Context restoration replaces the loop; release listeners for the old one.
    this.loadMeterAbort.abort();
    this.loadMeterAbort = new AbortController();
    const loop = new SimulationLoop(this.renderer);
    loop.suspendMeter = () => document.hidden;
    wireLoadMeterVisibility(loop, document, this.loadMeterAbort.signal);
    loop.onFixedUpdate = (dt) => this.fixedUpdate(dt);
    loop.onRender = (frameTime) => this.render(frameTime);
    // plan-2330: the same hybrid clock as the main viewer, following the loop
    // instance (a restored context gets a new loop, so the old clock goes too).
    // The embed KEEPS its `document-hidden` pause reason (rv-embed-element.ts):
    // in a hidden tab a vignette stays paused and a clock tick only drains the
    // accumulator. What the clock adds for an embed is a covered-but-"visible"
    // window, where rAF stops while the page still counts as visible.
    this.simClock?.dispose();
    loop.onClockAdvance = () => this.scene.updateMatrixWorld();
    loop.backgroundClockEnabled = getSimBackgroundSettings().keepSimulatingInBackground;
    this.simBackgroundOff ??= subscribeSimBackgroundSettings(() => {
      this.loop.backgroundClockEnabled = getSimBackgroundSettings().keepSimulatingInBackground;
    });
    const clock = createSimClock(() => loop.tickFromClock());
    this.simClock = clock;
    loop.setClockSource(clock);
    // plan-2330 Phase 3a: a restored context keeps the loaded model's step.
    if (this.result) loop.setFixedTimeStepHz(readModelSimStepHz(this.result.root).hz);
    return loop;
  }

  private createRenderer(canvas?: HTMLCanvasElement): WebGLRenderer {
    this.unwireStudioRendererEvents();
    const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.appliedPixelRatio = this.effectivePixelRatio();
    renderer.setPixelRatio(this.appliedPixelRatio);
    renderer.setSize(this.width, this.height, false);
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = ACESFilmicToneMapping;
    this.applyBackground(renderer);
    return renderer;
  }

  private createControls(): OrbitControls {
    const controls = new OrbitControls(this.sceneCamera, this.renderer.domElement);
    configureOrbitControls(controls);
    controls.update();
    return controls;
  }

  private applyBackground(renderer: WebGLRenderer): void {
    if (this.background === null) renderer.setClearColor(0x000000, 0);
    else renderer.setClearColor(new Color(this.background), 1);
  }

  private effectivePixelRatio(): number {
    const devicePixelRatio = globalThis.devicePixelRatio ?? 1;
    const scrollCap = this.scrollPerformanceMode ? 1 : this.dprCap;
    return Math.min(devicePixelRatio, this.dprCap, scrollCap, this.qualityTier === 'reduced' ? 1 : Infinity);
  }

  private applyPixelRatio(): void {
    const pixelRatio = this.effectivePixelRatio();
    if (Math.abs(pixelRatio - this.appliedPixelRatio) < 1e-6) return;
    this.appliedPixelRatio = pixelRatio;
    this.renderer.setPixelRatio(pixelRatio);
  }

  private startLoop(): void {
    if (this.loopRunning) return;
    this.loop.start();
    this.loopRunning = true;
  }

  private stopLoop(): void {
    this.loop.stop();
    this.loopRunning = false;
  }

  private fixedUpdate(dt: number): void {
    if (this.loop.isPaused) return;
    this.tickCount++;
    // SimulationLoop normally suppresses fixed updates while paused. Keep the
    // explicit guard above for manual step() calls used by diagnostics/tests.
    this.directorController.tick(dt);
    if (!this.runner) return;
    if (!this.extensionsReady) return;
    this.runner.earlyTick(dt);
    this.callExtensions('onFixedUpdate', dt);
    this.runner.tick(dt);
    this.callExtensions('onFixedUpdateSim', dt);
    this.runner.lateTick(dt);
    this.callExtensions('onFixedUpdatePost', dt);
  }

  private render(frameTime: number, force = false): void {
    if (this.disposed || this.contextSuspended) return;
    if (!force && this.renderFrameInterval > 0) {
      this.renderAccumulator += Math.max(0, frameTime);
      if (this.renderAccumulator + Number.EPSILON < this.renderFrameInterval) return;
      this.renderAccumulator %= this.renderFrameInterval;
    } else if (force) {
      this.renderAccumulator = 0;
    }
    // plan-515: moving-content bounds while the simulation runs (throttled,
    // grow-only), then the accumulated wheel (one pick per frame) + dynamic
    // near/far - before controls.update(), exactly as in the main viewer.
    const nowMs = performance.now();
    this.sceneScale.tick(nowMs, this.loopRunning && !this.loop.isPaused && this.result !== null);
    this.navController?.tick(nowMs);
    this.controls.update();
    this.cameraManager.tickCameraAnimation(frameTime);
    this.renderer.render(this.scene, this.sceneCamera);
    this.completedFrames++;
    if (this.qualityProbe) this.sampleQuality();
  }

  private renderOnce(): void {
    this.render(0, true);
  }

  private fitCamera(): void {
    const box = this.result?.boundingBox;
    if (!box || box.isEmpty()) return;
    const startPose = this.result ? findStartCameraPose(this.result.root) : null;
    if (!startPose) {
      this.applyCameraBounds(box, 1.08, 0);
      return;
    }

    // Preserve the author-selected viewing direction and target, but derive
    // distance from the real motif bounds and current aspect. A fixed authored
    // distance cannot frame both narrow cards and wide website vignettes.
    const target = new Vector3(...startPose.target);
    const direction = new Vector3(...startPose.position).sub(target);
    this.setDirectorCameraPose(this.cameraPoseForBounds(box, 1.08, target, direction));
  }

  private focusCamera(nodePath: string, options: RVEmbedCameraFocusOptions = {}): void {
    this.assertUsable();
    const node = this.result?.registry.getNode(nodePath);
    if (!node) throw new Error(`RVEmbedViewer camera.focus: node not found: ${nodePath}`);
    const box = this.cameraManager.computeNodeBounds([node]);
    if (box.isEmpty()) throw new Error(`RVEmbedViewer camera.focus: node has no render bounds: ${nodePath}`);
    this.applyCameraBounds(
      box,
      Number.isFinite(options.padding) ? Math.max(0.1, options.padding as number) : 1.2,
      Number.isFinite(options.durationMs) ? Math.max(0, options.durationMs as number) : 600,
    );
  }

  private applyCameraBounds(box: Box3, padding: number, durationMs: number): void {
    const pose = this.cameraPoseForBounds(box, padding);
    const position = new Vector3(...pose.position);
    const center = new Vector3(...pose.target);
    if (durationMs > 0) {
      this.cameraManager.animateCameraTo(position, center, durationMs / 1000, 'easeInOut');
    } else {
      this.setDirectorCameraPose(pose);
    }
  }

  private tweenCamera(pose: RVEmbedCameraPose, durationMs: number): void {
    this.assertUsable();
    const position = new Vector3(...pose.position);
    const target = new Vector3(...pose.target);
    const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
    if (duration === 0) {
      this.sceneCamera.position.copy(position);
      this.controls.target.copy(target);
      this.controls.update();
      return;
    }
    this.cameraManager.animateCameraTo(position, target, duration / 1000, 'easeInOut');
  }

  private resolveDirectorCamera(
    action: RVEmbedDirectorCameraAction,
  ): RVEmbedDirectorCameraPose | null {
    this.cameraManager.cancelCameraAnimation();
    if (typeof action === 'string') {
      const preset = this.result
        ? findNamedDirectorValue(this.result.root, action, ['Cameras', 'cameras'])
        : null;
      const presetPose = parseDirectorCameraPose(preset);
      if (presetPose) return presetPose;
      const node = this.result?.registry.getNode(action);
      return node ? this.cameraPoseForNode(node, 1.2) : null;
    }
    if ('focus' in action) {
      const node = this.result?.registry.getNode(action.focus);
      return node
        ? this.cameraPoseForNode(
            node,
            Number.isFinite(action.padding) ? Math.max(0.1, action.padding as number) : 1.2,
          )
        : null;
    }
    return parseDirectorCameraPose(action);
  }

  private cameraPoseForNode(node: Object3D, padding: number): RVEmbedDirectorCameraPose | null {
    const box = this.cameraManager.computeNodeBounds([node]);
    return box.isEmpty() ? null : this.cameraPoseForBounds(box, padding);
  }

  private cameraPoseForBounds(
    box: Box3,
    padding: number,
    targetOverride?: Vector3,
    directionOverride?: Vector3,
  ): RVEmbedDirectorCameraPose {
    const target = targetOverride?.clone() ?? box.getCenter(new Vector3());
    const outward = directionOverride?.clone()
      ?? this.sceneCamera.position.clone().sub(this.controls.target);
    if (outward.lengthSq() < 1e-8) outward.set(0.7, 0.5, 0.7);
    outward.normalize();

    const forward = outward.clone().negate();
    const cameraUp = this.sceneCamera.up.clone().normalize();
    const right = new Vector3().crossVectors(forward, cameraUp);
    if (right.lengthSq() < 1e-8) right.crossVectors(forward, new Vector3(0, 0, 1));
    right.normalize();
    const up = new Vector3().crossVectors(right, forward).normalize();
    const tanVertical = Math.tan((this.sceneCamera.fov * Math.PI / 180) / 2);
    const tanHorizontal = tanVertical * Math.max(this.sceneCamera.aspect, 0.001);
    const margin = Math.max(0.1, padding);
    let distance = this.sceneCamera.near;

    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) {
          const relative = new Vector3(x, y, z).sub(target);
          const forwardOffset = relative.dot(forward);
          distance = Math.max(
            distance,
            Math.abs(relative.dot(right)) * margin / tanHorizontal - forwardOffset,
            Math.abs(relative.dot(up)) * margin / tanVertical - forwardOffset,
            this.sceneCamera.near - forwardOffset,
          );
        }
      }
    }

    const position = target.clone().addScaledVector(outward, distance);
    return {
      position: [position.x, position.y, position.z],
      target: [target.x, target.y, target.z],
    };
  }

  private getDirectorCameraPose(): RVEmbedDirectorCameraPose {
    return {
      position: [
        this.sceneCamera.position.x,
        this.sceneCamera.position.y,
        this.sceneCamera.position.z,
      ],
      target: [
        this.controls.target.x,
        this.controls.target.y,
        this.controls.target.z,
      ],
    };
  }

  private setDirectorCameraPose(pose: RVEmbedDirectorCameraPose): void {
    this.cameraManager.cancelCameraAnimation();
    this.sceneCamera.position.set(...pose.position);
    this.controls.target.set(...pose.target);
    this.controls.update();
  }

  private projectDirectorNode(node: Object3D): readonly [number, number] {
    const point = node.getWorldPosition(this.directorProjectionPoint).project(this.sceneCamera);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const width = rect.width || this.width;
    const height = rect.height || this.height;
    return [
      (point.x * 0.5 + 0.5) * width,
      (-point.y * 0.5 + 0.5) * height,
    ];
  }

  private nodeTransformState(nodePath: string, node: Object3D): RVEmbedNodeTransformState {
    return {
      nodePath,
      position: this.projectDirectorNode(node),
      transform: [node.position.x, node.position.y, node.position.z],
    };
  }

  private runNamedDirector(): void {
    if (!this.result || !this.directorName || this.disposed) return;
    const script = findNamedDirectorValue(
      this.result.root,
      this.directorName,
      ['Scripts', 'scripts', 'Directors', 'directors'],
    );
    if (script) {
      this.director.run(script as RVEmbedDirectorScript);
      return;
    }
    const error = new Error(`RVEmbedDirector script not found in rv_extras: ${this.directorName}`);
    this.directorEvents?.error?.({
      error,
      message: error.message,
      recoverable: false,
      step: { loop: false },
      index: -1,
      iteration: 0,
    });
  }

  private syncExtensions(): void {
    for (const factory of embedExtensionFactories()) {
      if (this.extensions.has(factory)) continue;
      try {
        const instance = factory();
        this.extensions.set(factory, instance);
        this.extensionInstances.push(instance);
      }
      catch (error) { console.warn('[rv-embed] extension factory failed:', error); }
    }
  }

  private callExtensions(hook: 'onBeforeModelLoad' | 'onModelCleared' | 'dispose' | 'onFixedUpdate' | 'onFixedUpdateSim' | 'onFixedUpdatePost', dt = 0): void {
    for (let i = 0; i < this.extensionInstances.length; i++) {
      const extension = this.extensionInstances[i];
      try { extension[hook]?.(dt); }
      catch (error) { console.warn('[rv-embed] extension hook failed:', hook, error); }
    }
  }

  private clearModel(): void {
    closeNativeOpening(this._documentOpenId);
    const current = this.result;
    this.initSubsystems.transparency?.manager?.clear();
    this.clearStudioLook();
    this.extensionsReady = false;
    if (current) this.callExtensions('onModelCleared');
    this.signalApi?.attach(null);
    this.runner = null;
    this.ikPaths = [];
    this.raycastManager?.dispose();
    this.raycastManager = null;
    this.sceneScale?.invalidate();
    // Placement bakes are document-scoped: abandon the queue, release the
    // instances (nested first — `releaseSubtree`), retire the bakes — BEFORE
    // the load result's own teardown frees the tree they hang in.
    this.placements?.clearDocument();
    this.result = null;
    // The model's engine (its own steps and its placements') goes with it.
    try { this.logicEngine?.reset(); } catch { /* continue teardown */ }
    this.logicEngine = null;
    if (!current) return;
    this.disposeLoadResult(current);
  }

  private disposeLoadResult(loadResult: LoadResult): void {
    // plan-754 D20: the bake instance goes first — releasing it takes the chunk
    // meshes out of the tree, and retiring the asset at refcount 0 frees the
    // chunk geometries, which `disposeObjectResources` below must not race.
    if (loadResult.bakeInstance) {
      try { this.bakeRegistry.release(loadResult.bakeInstance); } catch { /* continue teardown */ }
    }
    if (loadResult.bakedAsset) {
      loadResult.bakedAsset.retired = true;
      if (loadResult.bakedAsset.instances === 0) loadResult.bakedAsset.dispose();
    }
    try { loadResult.playback?.stop(); } catch { /* continue teardown */ }
    try { loadResult.transportManager.reset(); } catch { /* continue teardown */ }
    disposeComponentsInSubtree(loadResult.registry, loadResult.root);
    loadResult.registry.clear();
    loadResult.signalStore.clear();
    loadResult.root.parent?.remove(loadResult.root);
    disposeObjectResources(loadResult.root);
  }

  private assertUsable(): void {
    if (this.disposed || this.lifecycleSignal.aborted) {
      throw new Error('RVEmbedViewer is disposed');
    }
  }
}

function normalizeDprCap(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0 ? value as number : 1.5;
}

function normalizeDimension(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value as number) > 0 ? Math.round(value as number) : fallback;
}

/** The MU pool meshes (the main viewer's `_collectInstancedMeshes`). */
function collectMuPools(root: Object3D): InstancedMesh[] {
  const pools: InstancedMesh[] = [];
  root.traverse((node) => {
    if (node.userData?._muPool && (node as InstancedMesh).isInstancedMesh) pools.push(node as InstancedMesh);
  });
  return pools;
}

function finiteDelta(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function disposeObjectResources(root: LoadResult['root']): void {
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const meshMaterials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of meshMaterials) {
      if (!material) continue;
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value);
      }
    }
  });
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();
}

function findNamedDirectorValue(
  root: Object3D,
  name: string,
  collectionKeys: readonly string[],
): unknown {
  let found: unknown;
  root.traverse((node) => {
    if (found !== undefined) return;
    const rv = node.userData?.realvirtual;
    if (!isRecord(rv)) return;
    for (const directorKey of ['Director', 'director', 'DirectorScripts', 'directorScripts']) {
      const director = rv[directorKey];
      if (!isRecord(director)) continue;
      for (const collectionKey of collectionKeys) {
        const collection = director[collectionKey];
        const value = findNamedValue(collection, name);
        if (value !== undefined) {
          found = value;
          return;
        }
      }
      const direct = findNamedValue(director, name);
      if (direct !== undefined) {
        found = direct;
        return;
      }
    }
  });
  return found;
}

function findNamedValue(container: unknown, name: string): unknown {
  if (isRecord(container) && name in container) return container[name];
  if (!Array.isArray(container)) return undefined;
  const entry = container.find((candidate) => (
    isRecord(candidate)
    && (candidate.name === name || candidate.Name === name)
  ));
  if (!isRecord(entry)) return undefined;
  return entry.steps ?? entry.Steps ?? entry.script ?? entry.Script;
}

function parseDirectorCameraPose(value: unknown): RVEmbedDirectorCameraPose | null {
  if (!isRecord(value)) return null;
  const position = parseDirectorVector3(value.position ?? value.Position);
  const target = parseDirectorVector3(value.target ?? value.Target);
  return position && target ? { position, target } : null;
}

function findStartCameraPose(root: Object3D): RVEmbedDirectorCameraPose | null {
  let found: RVEmbedDirectorCameraPose | null = null;
  root.traverse((node) => {
    if (found) return;
    const rv = node.userData?.realvirtual;
    if (!isRecord(rv)) return;
    const component = rv.StartCameraPosition;
    if (!isRecord(component) || component._enabled === false) return;
    found = parseDirectorCameraPose(component);
  });
  return found;
}

function parseDirectorVector3(value: unknown): readonly [number, number, number] | null {
  if (
    Array.isArray(value)
    && value.length === 3
    && value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  ) {
    return [value[0], value[1], value[2]];
  }
  if (
    isRecord(value)
    && [value.x, value.y, value.z].every((entry) => (
      typeof entry === 'number' && Number.isFinite(entry)
    ))
  ) {
    return [value.x as number, value.y as number, value.z as number];
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
