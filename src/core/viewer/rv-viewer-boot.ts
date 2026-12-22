// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage } from '../rv-safe-storage';
import { BG_BASE_SCALAR } from './rv-viewer-visual-settings';
import { installRollerSpin, type RollerSpinHost } from '../engine/rv-roller-spin';
import { Scene, PerspectiveCamera, OrthographicCamera, WebGLRenderer, AmbientLight, DirectionalLight, Color, Vector3, NoToneMapping } from 'three';
import type { Renderer } from 'three/webgpu';
import { preloadTslMaterials, createMaterialContext, type RendererKind } from '../engine/materials/material-factory';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { configureOrbitControls } from '../engine/rv-orbit-controls-config';
import { PostProcessingManager, type PostProcessingHost } from '../rv-post-processing';
import { instrumentTslPasses, type RenderInfoLike } from '../engine/rv-frame-stats';
import { RVToonMaterialManager } from '../rv-toon-materials';
import { createGroundFade } from '../engine/rv-ground-plane';
import { createGroundReflector, adaptWebGLReflector } from '../engine/rv-ground-reflector';
import { loadVisualSettings } from '../hmi/visual-settings-store';
import { CameraManager, DAMPING_REFERENCE_HZ } from '../rv-camera-manager';
import { loopTimeScaleProvider } from '../engine/rv-speed-override';
import { bindViewportGestureActivity } from '../rv-user-activity';
import { VisualSettingsManager } from '../rv-visual-settings-manager';
import Stats from 'stats-gl';
import { logInfo } from '../engine/rv-debug';
import { DRAG_THRESHOLD_PX, DEFAULT_DPR_CAP, NO_AO_LAYER } from '../engine/rv-constants';
import { installInvariants } from '../engine/rv-invariants';
import { SimulationLoop } from '../engine/rv-simulation-loop';
import { wireLoadMeterVisibility } from '../engine/rv-sim-load-visibility';
import { RibbonEditorPreview } from '../engine/rv-ribbon-editor-preview';
import { RVHighlightManager } from '../engine/rv-highlight-manager';
import { RVFaultIndication } from '../engine/rv-fault-indication';
import { setChunkBoundsSource } from '../engine/rv-traverse-utils';
import { showStatusOutline, hideStatusOutline } from '../engine/rv-status-outline';
import { RVOutlineManager } from '../engine/rv-outline-manager';
import type { SurfaceHit } from '../engine/rv-raycast-manager';
import { NavigationController } from '../engine/rv-navigation-controller';
import { SceneScale, bindSceneScaleEvents, computeContentBoundsInto, type SceneScaleEventSource } from '../engine/rv-scene-scale';
import { GizmoOverlayManager } from '../engine/rv-gizmo-manager';
import { LampManager } from '../engine/rv-lamp-manager';
import { AxisDiagnosticsManager } from '../engine/rv-axis-diagnostics';
import { WebLabelManager } from '../engine/rv-web-label-manager';
import { SceneButtonManager } from '../engine/rv-scene-button-manager';
import { RVDropManager } from '../engine/rv-drop-manager';
import { setActiveSignalReapplyRegistry } from '../engine/rv-signal-reapply-registry';
import { setActiveStatsRegistry } from '../stats/rv-stats-registry';
import { setActiveStatisticsManager } from '../material-flow/rv-statistics-manager';
import { EnergyChainManager } from '../engine/rv-energy-chain-manager';
import { ChainManager } from '../engine/rv-chain-manager';
import { RibbonManager } from '../engine/rv-ribbon-manager';
import { TextureScrollManager } from '../engine/rv-texture-scroll';
import { MachiningManager } from '../engine/rv-machining-manager';
import { setAuthorityRanking } from '../engine/rv-slot-authority';
import { bindControlSlotPathEvents } from '../engine/rv-control-slot-authority';
import { HIGHLIGHT_OVERLAY_LAYER, AGENT_EYE_LAYER, GUIDE_OVERLAY_LAYER } from '../engine/rv-group-registry';
import { detectActiveGPU, enumerateOtherAdapters, isSameAsActive } from '../engine/rv-gpu-info';
import { installPlacementsRefit, installPlacementsSimHold } from '../engine/rv-scene-ready';
import { keyEventBelongsToViewer, isEditableEvent } from '../engine/rv-selection-manager';
import type { ContextMenuTarget } from '../hmi/context-menu-store';
import { isMobileDevice } from '../../hooks/use-mobile-layout';
import { installCoreSignalUsageProviders } from '../engine/rv-signal-usage-index';
import { PluginContextImpl } from '../rv-plugin-context';
import { SceneFacadeImpl } from '../facades/scene-facade';
import { CameraFacadeImpl } from '../facades/camera-facade';
import { ControlsFacadeImpl } from '../facades/controls-facade';
import { SimLoopFacadeImpl } from '../facades/sim-loop-facade';
import { TickStage } from '../rv-tick-stages';
import { onTrafficRegistriesReset } from '../engine/rv-traffic-registries';
import { resetMergeEntryCheckStats, resetAgvFleetStepDiagnostics } from '../../behaviors/Agv';
import { setDeferredComponentHandler } from '../engine/rv-component-types';
import type { BindContextHost } from '../behavior-runtime';
import type { RVViewer, RVViewerOptions } from '../rv-viewer';
import { isEscapeClaimed } from '../engine/rv-escape-claim';

/** The four device limits an internal build requests from the adapter (spike 0.f). */
export const WEBGPU_REQUIRED_LIMIT_NAMES = [
  'maxStorageBufferBindingSize',
  'maxBufferSize',
  'maxStorageBuffersPerShaderStage',
  'maxComputeWorkgroupStorageSize',
] as const;

/** The adapter options three r185 `WebGPUBackend.init` requests with (xr off at init). */
export const WEBGPU_ADAPTER_OPTIONS: GPURequestAdapterOptions & { featureLevel: string; xrCompatible: boolean } = {
  powerPreference: undefined,
  featureLevel: 'compatibility',
  xrCompatible: false,
};

export interface WebGPURendererBootOptions<R> {
  /** Request the adapter limits (private-tree build AND the real WebGPU backend). */
  internal: boolean;
  /** `navigator.gpu` (injected for tests). */
  gpu: Pick<GPU, 'requestAdapter'> | undefined;
  /** Construct a renderer; `extra.requiredLimits` is set only on the limits attempt. */
  create(extra: { requiredLimits?: Record<string, number> }): R & { init(): Promise<unknown>; dispose(): void };
  /** Defaults to `console.warn`. */
  warn?(message: string, err: unknown): void;
}

/**
 * Construct and `init()` a WebGPURenderer. In a private-tree build the four
 * {@link WEBGPU_REQUIRED_LIMIT_NAMES} are read from an adapter requested with
 * {@link WEBGPU_ADAPTER_OPTIONS} and passed as `requiredLimits`; when that
 * `init()` fails the renderer is disposed and ONE retry without limits follows
 * (visible warning). Without `internal` it is the plain construction. Throws
 * when the last attempt fails — the caller then takes its WebGL fallback.
 */
export async function initWebGPURendererWithLimits<R>(opts: WebGPURendererBootOptions<R>): Promise<R> {
  const warn = opts.warn ?? ((m: string, e: unknown) => console.warn(m, e));
  let requiredLimits: Record<string, number> | undefined;
  if (opts.internal && opts.gpu) {
    try {
      const adapter = await opts.gpu.requestAdapter(WEBGPU_ADAPTER_OPTIONS as GPURequestAdapterOptions);
      if (adapter) {
        requiredLimits = {};
        for (const name of WEBGPU_REQUIRED_LIMIT_NAMES) {
          const v = (adapter.limits as unknown as Record<string, unknown>)[name];
          if (typeof v === 'number') requiredLimits[name] = v;
        }
      }
    } catch (err) {
      warn('[RVViewer] WebGPU adapter limits unavailable — creating the renderer without requiredLimits:', err);
      requiredLimits = undefined;
    }
  }
  const first = opts.create(requiredLimits ? { requiredLimits } : {});
  try {
    await first.init();
    return first;
  } catch (err) {
    first.dispose();
    if (!requiredLimits) throw err;
    warn('[RVViewer] WebGPU init() with the adapter limits failed — retrying once without requiredLimits (the ray traced mode may not fit its buffers):', err);
  }
  const second = opts.create({});
  try {
    await second.init();
  } catch (err) {
    second.dispose();
    throw err;
  }
  return second;
}

export function buildRenderer(v: RVViewer, renderer: Renderer, options: RVViewerOptions) {

  // plan-647 D1: the Agv diagnostics belong to the traffic world but live in
  // the behaviour, which the engine must not import — register them with the
  // one reset point (a Set: several viewers register once).
  onTrafficRegistriesReset(resetMergeEntryCheckStats);
  onTrafficRegistriesReset(resetAgvFleetStepDiagnostics);

  // plan-652 Phase 3: synchronous component builds report a type of a not-yet-active
  // on-demand feature (DES) here. Module-global — the last viewer created owns it.
  v['_deferredComponentHandler'] = v.features.deferredComponentHandler();
  setDeferredComponentHandler(v['_deferredComponentHandler']);

  // plan-539 F15: the Simulation / PLC toggle next to the simulation controls
  // (Viewer + Commissioning workspaces). Loaded lazily so the engine stays
  // free of React; the slot appears once the module is in.
  void import('../hmi/ConnectionModeToggle').then(({ CONNECTION_MODE_UI }) => {
    v.uiRegistry.register(CONNECTION_MODE_UI);
  }).catch((e) => console.warn('[RVViewer] Simulation / PLC toggle unavailable:', e));

  const showGround = options.ground ?? true;
  const autoResize = options.autoResize ?? true;

  // --- Renderer (already configured by create/_configureAndCreate) ---
  return { renderer, showGround, autoResize };
}

export function buildCompute(v: RVViewer, renderer: Renderer) {
  // Kind is derived from the renderer instance itself (single source of
  // truth — also covers the init()-failure fallback path in create()):
  // classic WebGLRenderer → 'webgl'; WebGPURenderer with a real WebGPU
  // backend → 'webgpu'; WebGPURenderer with forceWebGL → 'webgpu-gl'.
  return v['_detectWebGPU'](renderer);
}

export function buildRendererKind(v: RVViewer, renderer: Renderer) {
  return ('isWebGPURenderer' in renderer)
    ? (v.hasCompute ? 'webgpu' : 'webgpu-gl')
    : 'webgl';
}

export function buildWebGPU(v: RVViewer) {
  // Semantics change (plan-271 review finding 1): isWebGPU means "any
  // WebGPURenderer" — under 'webgpu-gl' it MUST be true so all GLSL-only
  // consumers (composer/outline/AO, XR, splats, reflector, ground fade,
  // scene-loader fixes) keep skipping their WebGL-only paths.
  return v.rendererKind !== 'webgl';
}

export function buildPlannerSignalLinking(v: RVViewer, options: RVViewerOptions) {
  v['_antialiasActive'] = options.antialias ?? false;
  return options.plannerSignalLinking ?? false;
}

export function buildScene(v: RVViewer, renderer: Renderer, options: RVViewerOptions) {
  // plan-320: authority ranking is module-level service config (survives
  // model switches); the write-gate mode is applied per-model store in
  // loadModel() (each load creates a fresh SignalStore).
  setAuthorityRanking(options.authorityRanking ?? 'strict');
  v['_modelLoadController']['_signalWriteGate'] = options.signalWriteGate ?? 'shadow';

  // --- GPU diagnostics ---
  // Sync detection first so `getGPUInfo()` returns a usable object
  // immediately (UI doesn't have to wait for the async probe). Then
  // kick off the optional adapter enumeration in the background;
  // when it resolves, merge non-duplicate entries onto _gpuInfo so
  // the next DevToolsTab poll picks them up.
  // Diagnostics follow the REAL backend (hasCompute), not the isWebGPU
  // derivation: under 'webgpu-gl' the pixels come from a WebGL2 context.
  v['_gpuInfo'] = {
    backend: v.hasCompute ? 'webgpu' : 'webgl',
    active: detectActiveGPU(renderer, v.hasCompute ? 'webgpu' : 'webgl'),
  };
  void enumerateOtherAdapters().then((adapters) => {
    if (!v['_gpuInfo']) return;
    const active = v['_gpuInfo'].active;
    const highPerf = !isSameAsActive(adapters.highPerf, active) ? adapters.highPerf : undefined;
    const lowPower = !isSameAsActive(adapters.lowPower, active) ? adapters.lowPower : undefined;
    // Skip lowPower if it's identical to highPerf — single useful entry.
    const lowDiffersFromHigh = lowPower && highPerf
      && (lowPower.device.toLowerCase() !== highPerf.device.toLowerCase());
    v['_gpuInfo'] = {
      ...v['_gpuInfo'],
      highPerf,
      lowPower: lowDiffersFromHigh ? lowPower : undefined,
    };
  });

  // --- Scene ---
  return new Scene();
}

export function buildHighlighter(v: RVViewer) {
  // Default background = 0x9a9a9a gray (scalar 0.604) scaled by backgroundBrightness.
  v.scene.background = new Color().setScalar(BG_BASE_SCALAR * v['_visualSettingsController']['_backgroundBrightness']);
  return new RVHighlightManager(v.scene);
}

export function buildFaults(v: RVViewer) {
  return new RVFaultIndication(v.highlighter, v.errorStore);
}

export function buildOutlineManager(v: RVViewer) {
  v.highlighter.setMetrics(v['_pickMetrics']);
  v.highlighter.setChunkSource(v.bakeRegistry);
  // plan-756 F6: the same registry answers BOUNDS for a node whose triangles
  // were merged into an ancestor's chunk (camera focus, isolate, node bounds,
  // selection gizmos) — without it such a node reports a 0.1 m cube.
  setChunkBoundsSource(v.bakeRegistry);
  return new RVOutlineManager(v);
}

export function buildGizmoManager(v: RVViewer) {
  // --- Post-processing manager (constructed early so the OutlineManager,
  // which talks to `_composer` / `_ensureComposer()` via the host, sees a
  // backing manager whenever it eventually calls in). The host shape is
  // satisfied by `this` via the proxy getters below.
  const ppSelf = v;
  const ppHost: PostProcessingHost = {
    get renderer() { return ppSelf.renderer; },
    get scene() { return ppSelf.scene; },
    get camera() { return ppSelf.camera; },
    get isWebGPU() { return ppSelf.isWebGPU; },
    get antialiasActive() { return ppSelf['_antialiasActive']; },
    get outlineHasOutlines() { return ppSelf.outlineManager.hasOutlines; },
    get toonPassActive() { return ppSelf['_toon']?.passActive ?? false; },
    markRenderDirty() { ppSelf['_renderDirty'] = true; },
    // plan-763 Phase 4: wrap the TSL pipeline's pass nodes for the per-pass
    // frame stats at the end of every graph build.
    onTslPassesBuilt(passes) {
      instrumentTslPasses(passes, ppSelf.renderer.info as unknown as RenderInfoLike, ppSelf['_frame']);
    },
  };
  v['_postProcessing'] = new PostProcessingManager(ppHost);
  // Toon material/outline manager. Shares the composer + render-dirty plumbing
  // with the outline manager (same host shape), so its Sobel pass slots into
  // the composer the same way OutlinePass does.
  v['_toon'] = new RVToonMaterialManager({
    get scene() { return ppSelf.scene; },
    get camera() { return ppSelf.camera; },
    get renderer() { return ppSelf.renderer; },
    get isWebGPU() { return ppSelf.isWebGPU; },
    get sceneFixtures() { return ppSelf['sceneFixtures']; },
    get groundMesh() { return ppSelf['_groundMesh']; },
    get antialiasActive() { return ppSelf['_antialiasActive']; },
    _ensureComposer() { ppSelf._ensureComposer(); },
    get _composer() { return ppSelf._composer; },
    _ensureTslPost() { return ppSelf['_postProcessing'].ensureTslPost(); },
    markRenderDirty() { ppSelf['_renderDirty'] = true; },
  });
  // Ray traced render mode lifecycle (plan-762 F7). The backend is built on a
  // complete scene only: `model-cleared` drops it (the mode stays), the next
  // `placements-materialized` — not `model-loaded`, which fires while the
  // placements still arrive — builds it again.
  v['_raytraced'] = v['_createRaytracedController']();
  v.on('model-cleared', () => v['_raytraced'].onModelCleared());
  v.on('placements-materialized', () => v['_raytraced'].onSceneReady());
  // A model loaded while toon mode is already active must be converted (its
  // materials swapped to the banded toon material) once it is fully built.
  v.on('model-loaded', () => {
    if (v['_toon'].isActive && v['currentModel']) v['_toon'].convert(v['currentModel']);
  });
  // plan-543: operator panels carried by the model (WebOperatorPanel).
  v.on('model-loaded', () => v.webOperatorPanels.reset());
  v.on('layout-content-added', () => v.webOperatorPanels.requestRescan());
  v.on('layout-content-removed', () => v.webOperatorPanels.requestRescan());
  v.on('component-field-changed', (e) => {
    if (e.componentType.startsWith('WebOperatorPanel')) v.webOperatorPanels.requestRescan();
  });
  v.webOperatorPanels.subscribe(() => {
    if (v.webOperatorPanels.entries.length > 0) v['_ensureOperatorPanelUi']();
  });
  // plan-566: the signal usage index is invalidated (never rebuilt) by every
  // structural change; the next reader rebuilds it once.
  installCoreSignalUsageProviders(v.signalUsage, v);
  // plan-675 Phase 3: animated roller mantles — bound per placement / main model,
  // released with the bake registry instance.
  installRollerSpin(v as unknown as RollerSpinHost);
  const invalidateUsages = (): void => v.signalUsage.invalidate();
  v.on('model-loaded', invalidateUsages);
  v.on('placements-materialized', invalidateUsages);
  v.on('layout-content-added', invalidateUsages);
  v.on('layout-content-removed', invalidateUsages);
  // plan-769 F13 / §2.3 rule 3: `occurrence-registered` — a placement's content
  // (ids registered before its init, components built) is announced; references
  // waiting for it resolve now. The orphan verdict falls once no placement is
  // pending any more (`placements-materialized` with pending 0).
  v.on('layout-content-added', () => {
    v.registry?.flushPendingRefs();
    // Restored content can bring back an addressed signal source.
    v.signalBindingManager?.recheckSources();
  });
  v.on('placements-materialized', (info) => {
    if (v.placements.progress.pending === 0) v.registry?.settlePendingRefs();
    // plan-769 Phase 6: a non-aborted settle belongs to the current load.
    if (!info.aborted) v['_simulationController']['_placementsSettledLoad'] = v['_loadGeneration'];
  });
  v.on('editor-structure-changed', invalidateUsages);
  bindControlSlotPathEvents(v);
  v.on('component-field-changed', invalidateUsages);
  v.on('component-field-changed', (e) => {
    if (/^(RobotIK|Drive|Kinematic)(?:_\d+)?$/.test(e.componentType)) {
      v.registry?.invalidateRobotKinematics();
    }
  });
  v.on('component-reloaded', () => v.registry?.invalidateRobotKinematics());
  v.on('editor-structure-changed', () => v.registry?.invalidateRobotKinematics());
  v.on('layout-content-added', () => v.registry?.invalidateRobotKinematics());
  v.on('layout-content-removed', () => v.registry?.invalidateRobotKinematics());
  v.on('component-reloaded', invalidateUsages);
  v.on('model-cleared', () => v.signalUsage.clear());
  v.on('model-cleared', () => v.faults.clearAll());
  v.webOperatorPanels.subscribe(invalidateUsages);
  // plan-610 F9: stored node references → Problems (unresolved / rescued).
  v['_installReferenceAudit']();
  // plan-774 F6: a written document is no longer what the cache baked from it
  // — its decoded master and bakes (kept ones included) are retired, so a
  // Back after a descend-save, or the next placement, bakes the new bytes.
  v.on('document-saved', ({ documentId, relPath }) => {
    v.placements.invalidateDocument({ documentId, relPath });
  });
  // plan-633 F8: path successors vs. path ends → Problems, after whenSceneReady().
  v['_uninstallPathTopologyCheck'] = v.pathTopologyCheck.install();
  // Grow the checker floor to keep placed / dragged layout content on a
  // visible disc. Both events parent their objects under the model root, so
  // a re-fit (grow-only, coalesced to one per frame) tracks the live bounds.
  v.on('layout-transform-update', ({ path }) => {
    v['_queueGroundFit']();
    // plan-791: a placement whose root is a pre-placed MU — the pose just
    // committed is its home (what a reset restores). A no-op for every other node.
    const tm = v.transportManager;
    if (tm && tm.preplacedMUs.length > 0) {
      const node = v.registry?.getNode(path);
      if (node) tm.setPreplacedHome(node);
    }
  });
  v.on('layout-drag-end', () => v['_queueGroundFit']());
  // Reloaded references arrive after `model-loaded` (plan-753): grow the disc
  // to the complete layout and re-frame it when the camera was left alone.
  // The drives of those references joined the tick list one placement at a
  // time, unannounced — ONE `drives-changed` now re-sorts Gear/CAM order,
  // re-seeds the recorder and refreshes the React drive list.
  v.on('placements-materialized', (info) => {
    if (info.materialized === 0) return;
    v['_queueGroundFit']();
    v['_onDrivesChanged'](null, null);
  });
  installPlacementsRefit(v);
  installPlacementsSimHold(v, logInfo);
  // Route standard hover/selection through the OutlinePass so they render
  // as a true silhouette (matching the layout planner look). Each channel
  // (hover / selection) keeps its own color, derived from the active
  // HighlightStyle's edgeColor — preserving the existing orange/cyan
  // palette while replacing the per-mesh overlay+edge meshes.
  v.highlighter.setOutlineManager(v.outlineManager);
  // Lazy getter for raycastManager: it's created later (loadGLB time), so a closure
  // is needed instead of passing the value directly. Once available, every gizmo
  // automatically participates in raycasting (hover/click resolves to owner node).
  return new GizmoOverlayManager(v.scene, () => v.raycastManager);
}

export function buildLampManager() {
  return new LampManager();
}

export function buildAxisDiagnostics(v: RVViewer) {
  return new AxisDiagnosticsManager(() => v.signalStore);
}

export function buildWebLabelManager() {
  return new WebLabelManager();
}

export function buildSceneButtonManager(v: RVViewer) {
  {
    // plan-529 SOL R2-2: a Plate link is occluded by the first OPAQUE surface
    // under the pointer — a stateless query on raycastSurface (the normal pick
    // yields no distance and null for an owner-less opaque chunk).
    const surfaceHit: SurfaceHit = { point: new Vector3(), distance: 0, blocked: false, path: null };
    const labelViewer = v;
    const LABEL_PIN_DOWN = new Vector3(0, -1, 0);
    const pinHit = { point: new Vector3(), distance: 0 };
    v.webLabelManager.bindHost({
      getCamera: () => labelViewer.camera,
      getCanvas: () => labelViewer.renderer.domElement as HTMLCanvasElement,
      occlusion: (x, y) => {
        const rm = labelViewer.raycastManager;
        if (!rm) return Infinity;
        return rm.raycastSurface(x, y, surfaceHit) ? surfaceHit.distance : Infinity;
      },
      // Labels are pick targets of their node: hover = hover the object,
      // click = select it (the RaycastManager is created later; resolve lazily).
      pick: {
        addAuxRaycastTarget: (mesh, owner, opts) => labelViewer.raycastManager?.addAuxRaycastTarget(mesh, owner, opts),
        removeAuxRaycastTarget: (mesh) => labelViewer.raycastManager?.removeAuxRaycastTarget(mesh),
      },
      // Hover / selection feedback on the label: border + pin in the
      // highlight channel's colour. The pin cast asks the same surface query
      // the navigation uses, straight down, and accepts only a hit on the
      // label's own node (self or descendant).
      emphasis: {
        getHoveredNode: () => labelViewer.raycastManager?.hoveredNode ?? null,
        isSelected: (node) => labelViewer.selectionManager.isNodeSelected(node),
        colors: () => ({
          hover: labelViewer.highlighter.getHoverStyle().edgeColor,
          selection: labelViewer.highlighter.getSelectionStyle().edgeColor,
        }),
        castDown: (origin, node, out) => {
          const rm = labelViewer.raycastManager;
          if (!rm) return false;
          // ANY hit on the node along the way counts, not only the first
          // surface — the pin reaches the object past whatever is in between.
          if (!rm.raycastNodeAlong(origin, LABEL_PIN_DOWN, node, pinHit)) return false;
          out.copy(pinHit.point);
          return true;
        },
        getScene: () => labelViewer.scene,
      },
    });
  }
  return new SceneButtonManager();
}

export function buildEnergyChainManager() {
  return new EnergyChainManager();
}

export function buildChainManager() {
  return new ChainManager();
}

export function buildRibbonManager(v: RVViewer) {
  return new RibbonManager(v.errorStore);
}

export function buildTextureScrollManager() {
  return new TextureScrollManager();
}

export function buildRibbonEditorPreview(v: RVViewer) {
  const thisViewer = v;
  return new RibbonEditorPreview({
    ribbonManager: v.ribbonManager,
    get activeMode() { return thisViewer.modes.activeMode; },
    get camera() { return thisViewer.camera; },
    markRenderDirty: () => v.markRenderDirty(),
    markShadowsDirty: () => v.markShadowsDirty(),
  });
}

export function buildMachiningManager(v: RVViewer) {
  // plan-459 F8: winder feedback (diameter, wound length, empty, full) goes
  // through ONE viewer-owned writer identity, like every other component that
  // drives PLC inputs.
  v.ribbonManager.setSignalWriter((address, value) => {
    v.signalStore?.setByPath(address, value);
  });
  v.on('mode-changed', (event) => v.ribbonEditorPreview.onModeChanged(event));
  v.on('component-field-changed', () => v.ribbonEditorPreview.notifyDefinitionChanged());
  v.on('layout-drag-tick', () => v.ribbonEditorPreview.notifyDefinitionChanged());
  v.on('editor-structure-changed', () => v.ribbonEditorPreview.notifyDefinitionChanged(true));
  return new MachiningManager();
}

export function buildDropManager() {
  // plan-394 / plan-781 F21: the collision manager (status outline, geometry
  // source, machining bridge) is created by the on-demand `collision` feature
  // (`features/collision.body.ts`) through `installCollisionManager`.
  // plan-2022: an unsupported part gets the SAME warning-orange status
  // silhouette as a collision — it is the same statement to the user ("look
  // here, something is wrong") and the card says which. Same style means the
  // claim register unions the two instead of one erasing the other (Phase 0).
  return new RVDropManager();
}

export function buildControls(v: RVViewer, renderer: Renderer, container: HTMLElement, showGround: boolean) {
  v.dropManager.setHighlightHost({
    showDrops: (roots) => showStatusOutline(v, roots, 0xffa726,
      { ownerKey: 'drop', pulsePeriod: 0.6 }),
    hideDrops: () => hideStatusOutline(v, 'drop'),
  });
  // plan-427: publish the re-apply registry for the ComponentContext
  // producers that are called positionally from outside the viewer
  // (`processExtras` — Layout Planner, asset editor). Same module-slot
  // rationale as `setKinematicManager`; cleared in dispose().
  setActiveSignalReapplyRegistry(v.signalReapply);
  setActiveStatsRegistry(v.componentStats);
  setActiveStatisticsManager(v.statisticsManager);
  // Second re-apply trigger (the first is `resetSimulation()`): once an
  // interface has COMMITTED its first incoming snapshot after a (re)connect,
  // push those levels onto the components. Anchored on the commit and not on
  // `'connection-state-changed'` — that fires before signal discovery, so a
  // re-apply there would write pre-disconnect values back onto the plant.
  v.on('interface-signals-synced', () => { v.signalReapply.reapplyAll(); });
  // Ping pulses render as mesh-glow-hull gizmos (same visual as the
  // CustomRuntimeInstruction highlight).
  v.highlighter.setGizmoManager(v.gizmoManager);

  // --- Camera ---
  const w = container.clientWidth || window.innerWidth;
  const h = container.clientHeight || window.innerHeight;
  const aspect = w / h;
  v['perspCamera'] = new PerspectiveCamera(45, aspect, 0.01, 1000);
  v['perspCamera'].position.set(3, 2.5, 4);
  v['perspCamera'].lookAt(0, 0.5, 0);
  // Enable highlight-overlay layer so hover/select wireframes render in
  // normal mode. The 3-pass isolate renderer manages this layer per-pass.
  v['perspCamera'].layers.enable(HIGHLIGHT_OVERLAY_LAYER);
  // Enable NO_AO so the RenderPass draws NO_AO-tagged UI (ghost, grid, glow
  // gizmos) normally. The AO clone camera turns this layer back OFF so those
  // objects never enter the GTAO/N8AO gbuffer.
  v['perspCamera'].layers.enable(NO_AO_LAYER);
  // The AI agent's camera-body gizmo (plan-740 D-A4). Only the two VIEWPORT
  // cameras enable it — the AO clone, the analyzer and the agent's own
  // offscreen camera all drop it again through disableOverlayLayers, so the
  // agent never photographs its own eye.
  v['perspCamera'].layers.enable(AGENT_EYE_LAYER);
  // Maintenance guide arrows (plan-2572 P5): an overlay layer exactly like
  // HIGHLIGHT_OVERLAY_LAYER for the viewport (incl. the XR path, which renders
  // with the camera mask); only web_eye guideOverlays treats it separately.
  v['perspCamera'].layers.enable(GUIDE_OVERLAY_LAYER);

  const frustumHalf = 5;
  v['_bootController']['orthoCamera'] = new OrthographicCamera(
    -frustumHalf * aspect, frustumHalf * aspect, frustumHalf, -frustumHalf, 0.01, 1000,
  );
  v['_bootController']['orthoCamera'].position.set(3, 2.5, 4);
  v['_bootController']['orthoCamera'].lookAt(0, 0.5, 0);
  v['_bootController']['orthoCamera'].layers.enable(HIGHLIGHT_OVERLAY_LAYER);
  v['_bootController']['orthoCamera'].layers.enable(NO_AO_LAYER);
  v['_bootController']['orthoCamera'].layers.enable(AGENT_EYE_LAYER);
  v['_bootController']['orthoCamera'].layers.enable(GUIDE_OVERLAY_LAYER);

  v['_activeCamera'] = v['perspCamera'];

  // --- Lighting ---
  v['_bootController']['ambientLight'] = new AmbientLight(0xffffff, 1.8);
  v.scene.add(v['_bootController']['ambientLight']);
  v['sceneFixtures'].add(v['_bootController']['ambientLight']);

  v['dirLight'] = new DirectionalLight(0xffffff, 1.5);
  // Match Unity realvirtual Sun prefab: euler (72.82, -150.577, -106.188)
  // Light FROM direction in Three.js: (0.145, 0.955, -0.257)
  v['dirLight'].position.set(1.45, 9.55, -2.57);
  v['dirLight'].castShadow = false;
  v['dirLight'].shadow.mapSize.set(1024, 1024);
  v['dirLight'].shadow.camera.near = 0.1;
  v['dirLight'].shadow.camera.far = 50;
  v['dirLight'].shadow.camera.left = -15;
  v['dirLight'].shadow.camera.right = 15;
  v['dirLight'].shadow.camera.top = 15;
  v['dirLight'].shadow.camera.bottom = -15;
  v['dirLight'].shadow.bias = -0.0005;
  v['dirLight'].shadow.normalBias = 0.02;
  v['dirLight'].shadow.intensity = 0.5;
  v['dirLight'].shadow.radius = 2;

  // --- Delegated Managers ---
  // VisualSettingsManager reads/writes shared state on `this` (the facade).
  // We pass a thin object whose property accessors proxy back to the viewer.
  const self = v;
  v['_visualSettings'] = new VisualSettingsManager({
    scene: v.scene,
    renderer: v.renderer,
    get isWebGPU() { return self.isWebGPU; },
    ambientLight: v['_bootController']['ambientLight'],
    dirLight: v['dirLight'],
    sceneFixtures: v['sceneFixtures'],
    get _shadowsDirty() { return self['_shadowsDirty']; },
    set _shadowsDirty(v: boolean) { self['_shadowsDirty'] = v; },
    get _renderDirty() { return self['_renderDirty']; },
    set _renderDirty(v: boolean) { self['_renderDirty'] = v; },
    // Lets the env-map (IBL) load participate in loadModel's idle-drain
    // so the scene isn't revealed unlit.
    trackLoadingWork: (p) => self.trackLoadingWork(p),
  });

  // --- Ground ---
  if (showGround) {
    const { mesh: ground, canvas } = createGroundFade(v['_visualSettingsController']['_checkerContrast'], v.isWebGPU);
    ground.visible = true;
    ground.userData._rvGroundPlane = true;
    v.scene.add(ground);
    v['sceneFixtures'].add(ground);
    v['_groundMesh'] = ground;
    v['_visualSettingsController']['_checkerCanvas'] = canvas;

    // Optional floor reflection. On WebGL a Reflector mirror sits just
    // beneath the checker plane; it stays hidden until reflectionEnabled is
    // set. Sized/positioned in lockstep with the checker in loadModel(). On
    // the WebGPURenderer paths the TSL mirror is created lazily by
    // `_ensureGroundReflectorTsl()` once the TSL module is loaded (plan-763).
    const reflector = createGroundReflector(v.isWebGPU, ground);
    if (reflector) v['_installGroundReflector'](adaptWebGLReflector(reflector));
  }

  // --- Renderer-dependent init ---
  renderer.domElement.style.touchAction = 'none';
  // The canvas always fills its container via CSS (100%/100%); the drawing-buffer
  // resolution is updated separately by setSize(w, h, false) on resize. Letting CSS
  // own the display size means the canvas element keeps covering the full viewport
  // during a resize even before the buffer catches up — so the grey page background
  // (body { background:#9a9a9a }) can never show through a one-frame size gap.
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  container.appendChild(renderer.domElement);

  // --- WebGL context loss (mobile robustness) ---
  // Mobile GPUs drop the drawing context under memory pressure or when the tab
  // sits backgrounded. Without preventDefault the canvas stays permanently
  // blank (an "empty scene" with no error). Calling preventDefault lets the
  // browser attempt to restore the context; the emitted events let the UI show
  // a message and offer a reload.
  renderer.domElement.addEventListener(
    'webglcontextlost',
    (e) => {
      e.preventDefault();
      console.error('[RVViewer] WebGL context lost');
      v.emit('renderer-context-lost', undefined);
    },
    { signal: v['_domAbort'].signal },
  );
  renderer.domElement.addEventListener(
    'webglcontextrestored',
    () => {
      console.warn('[RVViewer] WebGL context restored');
      v['_renderDirty'] = true;
      v['_shadowsDirty'] = true;
      v.emit('renderer-context-restored', undefined);
    },
    { signal: v['_domAbort'].signal },
  );
  // --- WebGPU device loss (plan-762 F7) — the real device only (webgpu-gl has none).
  if (v.hasCompute) {
    const device = (renderer as unknown as { backend?: { device?: GPUDevice } }).backend?.device;
    device?.lost.then((info) => v['_onWebGPUDeviceLost'](info)).catch(() => {});
  }

  // --- Controls ---
  return new OrbitControls(v['_activeCamera'], renderer.domElement);
}

export function buildLoop(v: RVViewer, renderer: Renderer, container: HTMLElement) {
  const self = v;
  // Dolly toward the cursor instead of the static orbit target. Without this,
  // OrbitControls' wheel-dolly scales distance to `target` by a fixed factor
  // per notch — asymptotic to the target, so close-up zoom in large scenes
  // (e.g. Gaussian Splat showrooms) feels frozen.
  v.controls.target.set(0, 0.5, 0);
  // Apply navigation-sensitivity settings (rotate/pan/zoom/damping) from store.
  const navSettings = loadVisualSettings();
  configureOrbitControls(v.controls, navSettings);
  v.controls.update();

  // Track orbit/pan/pinch gesture state to suppress selection & hover highlighting
  v.controls.addEventListener('start', () => {
    v['_isOrbiting'] = true;
    if (v.raycastManager) v.raycastManager.setEnabled(false);
    v.cancelLongPress();
  });
  v.controls.addEventListener('end', () => {
    v['_isOrbiting'] = false;
    if (v.raycastManager) v.raycastManager.setEnabled(true);
    // Keep rendering long enough for damping decay to fall below 1% velocity.
    // Budget adapts to current dampingFactor (defined per 60 Hz frame) and is
    // held in SECONDS (plan-568), capped at 5 s — identical at any frame rate.
    v['_dampingSecondsRemaining'] = Math.min(
      Math.ceil(Math.log(0.01) / Math.log(1 - v.controls.dampingFactor)),
      300,
    ) / DAMPING_REFERENCE_HZ;
  });
  // Mark render dirty on any controls change (orbit, pan, zoom). Shadow
  // dirty is more nuanced: in the legacy tight-fit mode the shadow camera
  // adapts to the view frustum so every camera change needs a re-fit, but
  // once the uber-merge creates a static shadow caster we switch to a
  // full-scene shadow camera (see `_fitShadowToView`). That camera is
  // fixed at scene center with `_shadowPadMax` bounds and is completely
  // independent of where the user is currently looking, so rotation /
  // pan / zoom produce an identical shadow map — re-rendering it every
  // frame during interaction would literally double triangle throughput.
  v.controls.addEventListener('change', () => {
    v['_renderDirty'] = true;
    if (!v['_hasStaticCaster']()) {
      v['_shadowsDirty'] = true;
    }
  });

  // Engine components (WebVisibility, …) announce runtime `.visible`
  // mutations on model nodes here — sync batch instances + shadow map.
  v.on('node-visibility-changed', () => v.markShadowsDirty());

  // CameraManager — uses proxy state to read/write shared fields on the facade.
  v['_cameraManager'] = new CameraManager({
    perspCamera: v['perspCamera'],
    orthoCamera: v['_bootController']['orthoCamera'],
    get _activeCamera() { return self['_activeCamera']; },
    set _activeCamera(v) { self['_activeCamera'] = v; },
    controls: v.controls,
    renderer: v.renderer,
    get _renderDirty() { return self['_renderDirty']; },
    set _renderDirty(v: boolean) { self['_renderDirty'] = v; },
    leftPanelManager: v.leftPanelManager,
    getPlugin: <T>(id: string) => v.getPlugin(id) as T | undefined,
  });
  v['_cameraManager'].onFollowModeChanged = (mode) => {
    v.emit('camera-mode-changed', { mode: mode === 'off' ? null : mode });
  };

  // plan-520: a real gesture marks user activity and cancels a running
  // MCP "Follow agent" flight (only that one — bookmarks keep flying).
  v['_gestureActivityOff'] = bindViewportGestureActivity(v.controls, v['_cameraManager'], v.userActivity);

  // --- Canvas events ---
  v['_bindCanvasEvents'](renderer.domElement);

  // --- Scale-adaptive navigation (plan-515) ---
  // SceneScale: the one source of the content bounds. A full walk only after
  // one of the content events (or a stop/reset of the simulation); while the
  // simulation runs, a throttled grow-only recompute of the moving subtrees.
  v.sceneScale = new SceneScale({
    computeContentBounds: (out) => { computeContentBoundsInto(v.scene, out); },
    computeMovingBounds: (out) => v['_computeMovingBounds'](out),
  });
  const scaleEvents: SceneScaleEventSource = {
    on: (event, cb) => v.on(event as 'model-loaded', cb as () => void),
  };
  const offScale = bindSceneScaleEvents(v.sceneScale, scaleEvents);
  const offReset = v.on('simulation-reset', () => v.sceneScale.invalidate());
  // Scale-derived constants (plan-515 F10): ground checker + shadow camera.
  const offDerived = v.sceneScale.onChange((snap) => v['_onSceneScaleChanged'](snap));
  v['_sceneScaleOff'] = () => { offScale(); offReset(); offDerived(); };
  v.navController = new NavigationController({
    canvas: renderer.domElement,
    captureTarget: container,
    getCamera: () => v['_activeCamera'],
    controls: v.controls,
    getPicker: () => v.raycastManager,
    camera: v['_cameraManager'],
    getSceneScale: () => v.sceneScale.get(),
    markDirty: () => { v['_renderDirty'] = true; },
    onUserInput: () => v.userActivity.markUserInput(),
    // Far plane must reach the floor disc's rim, or zooming in clips it to a hard line.
    getMinFar: (cam) => {
      const env = v.sceneVisuals.environmentBounds;
      if (env) return (cam.distanceTo(env.center) + env.radius) * 1.05;
      const g = v['_groundMesh'];
      if (!g || !g.visible) return 0;
      const dx = cam.x - g.position.x, dz = cam.z - g.position.z;
      return (Math.sqrt(dx * dx + dz * dz + cam.y * cam.y) + g.scale.x * 100) * 1.05;
    },
    isPointerClaimed: (e) => v['_press']?.tryBegin(e) ?? false,
  });
  // plan-2376: the press controller is NOT in the entry chunk. The first registered
  // scene-button member loads it; until it is there the old click path applies
  // (every `_press?.` call is a no-op while it is null).
  let pressLoading = false;
  v.sceneButtonManager.onRegister = () => {
    if (pressLoading || v['_press']) return;
    pressLoading = true;
    void import('../rv-scene-press-controller').then(({ installScenePress }) => {
      if (v['_domAbort'].signal.aborted || v['_press']) return;
      v['_press'] = installScenePress(v, renderer.domElement);
    }).catch((err) => { pressLoading = false; console.error('[viewer] scene press controller failed to load:', err); });
  };

  // Keyboard scope (plan-515 R3-2): the container is focusable, takes focus
  // on a canvas press and after every load (unless the user is typing
  // somewhere), so F / Escape reach this viewer exactly as before.
  v.keyboardScope = container;
  if (!container.hasAttribute('tabindex')) container.tabIndex = 0;
  if (!container.style.outline) container.style.outline = 'none';
  renderer.domElement.addEventListener('pointerdown', () => {
    try { container.focus({ preventScroll: true }); } catch { /* detached */ }
  }, { signal: v['_domAbort'].signal });
  v.on('model-loaded', () => {
    const active = document.activeElement;
    if (active && active !== document.body && active !== container && !container.contains(active)) return;
    try { container.focus({ preventScroll: true }); } catch { /* detached */ }
  });

  // --- XR (only for WebGL backend) ---
  v['_setupXR'](renderer, container);

  // --- Stats-gl ---
  v['_setupStats'](renderer);

  // --- Simulation Loop ---
  return new SimulationLoop(renderer);
}

export function finishBoot(v: RVViewer, container: HTMLElement, autoResize: boolean) {
  // plan-2676: the speed factor scales the loop's accumulator (more steps, never longer
  // ones). D6: while DES is active its own multiplier rules - the loop stays at x1.
  // Reads the EXISTING kernel: the `simulationKernel` getter would create one.
  v.loop.speedProvider = loopTimeScaleProvider(() => v['_kernel']?.desControl() != null);
  wireLoadMeterVisibility(v.loop, document, v['_domAbort'].signal);
  v.loop.onFixedUpdate = (dt: number) => v['fixedUpdate'](dt);
  v.loop.onBlockEnd = () => {
    if (v.collisionManager?.flushDue()) v.markRenderDirty();
  };
  v.loop.onRender = () => v['render']();
  // plan-568: the frame-rate cap never applies while an XR session presents
  // (the compositor needs every frame) or while a video capture runs.
  v.loop.shouldThrottle = () =>
    !v['_capture'] && !(v.renderer as unknown as WebGLRenderer).xr?.isPresenting;
  // Non-rendered simulation blocks still need current sensor/surface world poses.
  v.loop.onClockAdvance = () => v.scene.updateMatrixWorld();
  // plan-2676 F8: same walk before steps 1..N of a block - every step reads the previous step's pose.
  v.loop.onStepBoundary = () => v.scene.updateMatrixWorld();
  v.loop.start();
  // plan-2330 Phase 3a: a placed model's own step is ignored - re-checked once
  // every placement of the load is there (finding 3, plan B2).
  v.on('placements-materialized', () => v['_reportPlacementSimSteps']());

  // plan-2523: no eager scene audit/import; the owner starts after the first load.
  let checks: import('../engine/rv-model-setting-placement').ModelSettingPlacementOwner | null = null;
  let checksDisposed = false;
  const offChecks = v.on('model-loaded', () => {
    if (checks) return;
    void import('../engine/rv-model-setting-placement').then(({ ModelSettingPlacementOwner }) => {
      if (checksDisposed || checks) return;
      checks = new ModelSettingPlacementOwner(v);
      checks.refresh();
    }).catch(error => console.warn('[model-settings] could not load placement checks:', error));
  });
  v['_disposeModelSettingChecks'] = () => { checksDisposed = true; offChecks(); checks?.dispose(); checks = null; };

  // Runtime attachment follows the workspace mode: modes registered with
  // `runtime: 'detached'` (e.g. the asset editor) switch time integration
  // fully off. Subscribed AFTER the ModeManager commit ('mode-changed'), so
  // plugin onModeDeactivate hooks still ran with a live runtime.
  v.on('mode-changed', ({ to }) => {
    // The unbaked editor tree must not be walked a second time by the mirror.
    // This is display suppression only; the user's reflection settings survive.
    v['_visualSettingsController']['_editorReflectionSuppressed'] = to === 'editor';
    v['_syncGroundVisibility']();
    // Safety net, NOT the normal path (plan-410 F6): an editor test run is
    // ended by the editor's async exit guard before the switch is allowed to
    // proceed. Guard-free switches (boot, lock(), programmatic setMode) skip
    // that, and a still-attached test owner would make the descriptor
    // derivation below a no-op. Attach hygiene only — the scene/document
    // restore belongs to the editor's own deactivate path.
    if (v.runtime.isEditorTestActive) {
      console.warn('[RVViewer] mode change with an active editor test run — ending it');
      v.runtime.endEditorTest();
    }
    v.runtime._setAttached(v.modes.descriptor(to)?.runtime !== 'detached');
    // The wireframe view is editor-only: it stops drawing on the way out and
    // comes back with the toggle's state on the way in.
    v['_syncWireframe']();
    // A mode switch rebuilds the visuals — re-push the collision status
    // outline so an active collision keeps its emphasis across the switch
    // (plan-394 F15).
    v['_collisionManager']?.reapplyHighlight();
    v.dropManager.reapplyHighlight();
  });

  // --- Resize (ResizeObserver on container — handles soft keyboard, orientation) ---
  if (autoResize) {
    v['resizeHandler'] = () => {
      // plan-537 F2c: a video capture owns the drawing-buffer size. A window
      // resize meanwhile is queued and replayed by endCapture().
      if (v['_capture']) { v['_capture'].resizePending = true; return; }
      const w = v['_renderStrategy']?.canvasSize?.width ?? (container.clientWidth || window.innerWidth);
      const h = v['_renderStrategy']?.canvasSize?.height ?? (container.clientHeight || window.innerHeight);
      const aspect = w / h;
      v['perspCamera'].aspect = aspect;
      v['perspCamera'].updateProjectionMatrix();
      // Keep ortho frustum in sync (canonical math lives in the CameraManager;
      // it reads perspCamera.aspect, which was just updated above).
      v['_cameraManager'].syncOrthoFrustum();
      // updateStyle:false — CSS owns the display size (100%/100%), we only
      // resize the drawing buffer. This keeps the canvas covering the viewport
      // during the resize and avoids fighting the CSS with inline px.
      v.renderer.setSize(w, h, false);
      v['_postProcessing'].setSize(w, h);
      // OutlinePass renders at full resolution — keep it in sync with the canvas.
      v.outlineManager.setSize(w, h);
      // Toon Sobel outline gbuffer also renders at full resolution.
      v['_toon'].setSize(w, h);
      // Ray traced history follows the drawing buffer (plan-762; 0×0 ignored).
      const pr = v.renderer.getPixelRatio();
      v['_raytraced'].resize(Math.floor(w * pr), Math.floor(h * pr));
      // plan-2215: the render strategy follows the canvas (its views are derived per frame).
      if (v['_renderStrategy']?.onResize) {
        try { v['_renderStrategy'].onResize(w, h); } catch (err) {
          console.error('[RVViewer] render strategy onResize threw:', err);
        }
      }
      // Render-on-demand: setSize reallocates (and clears) the drawing buffer
      // and the composer's render targets. Without an immediate redraw the
      // cleared buffer reaches the screen for a frame (grey flash) — or persists
      // until the next dirty event if the scene is static ("rendered grey").
      // Repaint synchronously, in this same frame, before the browser composites.
      v['_renderDirty'] = true;
      v['render']();
    };
    // Run synchronously in the ResizeObserver delivery (after layout, before
    // paint) rather than deferring a frame — the buffer then tracks the
    // container in the same frame it changes, with no one-frame grey gap.
    // Safe from the "ResizeObserver loop" warning: we resize the canvas (a
    // child) and the composer, never the observed `container` itself.
    v['resizeObserver'] = new ResizeObserver(() => v['resizeHandler']!());
    v['resizeObserver'].observe(container);
    // Fallback for browsers without ResizeObserver on window events
    window.addEventListener('resize', v['resizeHandler']);
  }

  logInfo(`realvirtual — Ready (${v.hasCompute ? 'WebGPU' : v.isWebGPU ? 'WebGPU (GL backend)' : 'WebGL'})`);

  // ─── Sub-Facaden (Phase 4a of plan-182) ────────────────────────────
  // Initialized last: all managers (controls, camera, scene) are ready.
  // Plugins reach these via this._pluginContext — not via direct field access.
  v._scene    = new SceneFacadeImpl(v);
  v._camera   = new CameraFacadeImpl(v);
  v._controls = new ControlsFacadeImpl(v);
  v._simLoop  = new SimLoopFacadeImpl(v);
  v['_coreSubsystems'].installCoupledTick(v._simLoop);
  v._pluginContext = new PluginContextImpl(v);

  // Planner Signal Linking: resolve live bindings in TickStage.PRE — AFTER the
  // interface WS flush (legacy onFixedUpdatePre plugins run before PRE-tick
  // callbacks) and BEFORE drive physics (TickStage.SIM). order 50 keeps it
  // early within PRE. No-op when the feature flag is off (manager stays null).
  if (v['_plannerSignalLinking']) {
    v._simLoop.onTick(TickStage.PRE, (dt) => v.signalBindingManager?.tick(dt), 50);
  }

  // ─── Behavior auto-discovery hook ───────────────────────────────────
  // Attach the BehaviorManager so it listens for model-loaded /
  // model-cleared and dispatches all matching behaviors registered via
  // `registerAllBehaviors(viewer.behaviors)`. Per-context cleanup is
  // centrally guaranteed on model-cleared.
  v['_bootController']['_behaviorsDetach'] = v.behaviors.attach(
    v as unknown as BindContextHost,
    () => v['currentModel'],
    () => v['_currentModelUrl'],
  );

  // plan-600: the DEV-only invariant layer, wired to its FOUR checkpoints
  // (model-loaded, mode-changing, mode-changed, model-cleared) plus
  // `placements-materialized` for the load-bound I3/I5 baseline. The guard is
  // what makes the layer tree-shakable: a production build drops this call,
  // and with it the only reference to the module.
  if (import.meta.env.DEV) installInvariants(v);
}

export async function createViewer(container: HTMLElement, options: RVViewerOptions | undefined, configureAndCreate: (renderer: Renderer, container: HTMLElement, isTouchDevice: boolean, options?: RVViewerOptions) => RVViewer): Promise<RVViewer> {
    const { installSimulationSettings } = await import('./rv-viewer-simulation-settings');
    const isTouchDevice = isMobileDevice();

    let kind: RendererKind = options?.renderer ?? (options?.useWebGPU ? 'webgpu' : 'webgl');
    if (kind === 'webgpu' && !navigator.gpu) {
      console.warn('[RVViewer] WebGPU not available, falling back to WebGL');
      kind = 'webgl';
    }

    let renderer: Renderer | undefined;

    if (kind === 'webgpu' || kind === 'webgpu-gl') {
      // WebGPURenderer (real backend or forceWebGL) — needs async init()
      const { WebGPURenderer } = await import('three/webgpu');
      const forceWebGL = kind === 'webgpu-gl';
      try {
        // plan-762 F14 / plan-767: private-tree builds request the adapter's storage
        // limits (ray traced buffers exceed 128 MiB); community: define-dead branch.
        renderer = await initWebGPURendererWithLimits({
          internal: kind === 'webgpu' && __RV_HAS_PRIVATE__,
          gpu: typeof navigator !== 'undefined' ? navigator.gpu : undefined,
          create: (extra) => new WebGPURenderer({
            antialias: options?.antialias ?? false,
            alpha: true,
            stencil: true,
            forceWebGL,
            ...extra,
          } as any) as unknown as Renderer,
        });
      } catch (err) {
        console.warn(`[RVViewer] WebGPURenderer init() failed (${kind}), falling back to classic WebGL:`, err);
        kind = 'webgl';
        // fall through to classic WebGL path below
      }
    }

    if (!renderer) {
      // Standard WebGL: use the proven WebGLRenderer (no init needed)
      renderer = new WebGLRenderer({ antialias: options?.antialias ?? false, alpha: true, stencil: true, powerPreference: 'high-performance' }) as unknown as Renderer;
    }

    const viewer = configureAndCreate(renderer, container, isTouchDevice, options);
    installSimulationSettings(viewer);

    // TSL pre-warm (plan-271 review finding 2): the material factory stays
    // synchronous, so the TSL modules must be cached BEFORE the first
    // loadModel() traverses the GLB. No-op under classic WebGL; never throws
    // (a failed preload leaves the F4 guard fallbacks active).
    if (viewer.isWebGPU) {
      await preloadTslMaterials(createMaterialContext(viewer.rendererKind, viewer.hasCompute));
    }

    return viewer;
  }

export function configureAndCreate(renderer: Renderer, container: HTMLElement, _isTouchDevice: boolean, options: RVViewerOptions | undefined, create: (container: HTMLElement, renderer: Renderer, options: RVViewerOptions) => RVViewer): RVViewer {
    renderer.setSize(
      container.clientWidth || window.innerWidth,
      container.clientHeight || window.innerHeight,
    );
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, DEFAULT_DPR_CAP));
    renderer.shadowMap.enabled = false;
    (renderer.shadowMap as unknown as { autoUpdate: boolean }).autoUpdate = false;
    renderer.toneMapping = NoToneMapping;
    // Disable the auto-reset of renderer.info.render so we can accumulate
    // stats across multiple passes in a single frame (composer passes,
    // shadow map, etc.). Without this, the stats we read in getRendererInfo()
    // reflect only the LAST pass — typically a 1-triangle fullscreen
    // post-processing blit — and look completely wrong.
    (renderer.info as unknown as { autoReset: boolean }).autoReset = false;

    return create(container, renderer, options ?? {});
  }

export class BootController {
  private orthoCamera!: OrthographicCamera;

  private _pointerDownPos: { x: number; y: number } | null = null;

  private _pointerDownTime = 0;
  private _pointerClickCount = 0;
  private _touchMenuOpened = false;
  /** plan-2738 P5: the last pointer-down was claimed by a held scene button (no dblclick focus). */
  private _pressOwnedDown = false;

  private _rightDownPos: { x: number; y: number } | null = null;

  private _longPressTimer: ReturnType<typeof setTimeout> | null = null;

  private _longPressPos: { x: number; y: number } | null = null;

  private _behaviorsDetach: (() => void) | null = null;

  private _savedBackground: Color | null = null;

  private _savedShadowState = true;

  private ambientLight!: AmbientLight;

  _detectWebGPU(renderer: Renderer): boolean {
    if (!('isWebGPURenderer' in renderer)) return false;
    const backend = (renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;
    return !!backend?.isWebGPUBackend;
  }

  _muComputeRenderer(): unknown {
    if (!this.v.hasCompute) return undefined;
    try {
      if (typeof window === 'undefined') return undefined;
      const byQuery = new URLSearchParams(window.location.search).get('mucompute') === '1';
      const byStorage = readLocalStorage('rv-mu-compute') === '1';
      return byQuery || byStorage ? this.v.renderer : undefined;
    } catch {
      return undefined;
    }
  }

  _bindCanvasEvents(canvas: HTMLCanvasElement): void {
    // Wheel, trackpad (two-finger orbit, ctrl+wheel pinch), right-drag orbit,
    // middle-drag pan and touch belong to the NavigationController (plan-515) —
    // the ONLY navigation input path; see the constructor.

    // #region CanvasInput
    //
    // Canvas pointer / context-menu / long-press input handling. Marked as a
    // region instead of extracted to a separate class because the handlers
    // touch 22+ `this` members across multiple subsystems (raycastManager,
    // registry, drives, highlighter, selectionManager, controls, plus the
    // private long-press and pointer-down tracking fields above). See plan-
    // 177 section 2.4 (DESCOPED CanvasInputHandler) for the rationale.

    // Canvas click: record pointer start, then select on pointerup only if
    // the pointer didn't move (drag threshold).
    const DRAG_THRESHOLD = DRAG_THRESHOLD_PX;
    /** Touch long-press delay (the context-menu timer below uses the same 500 ms). */
    const LONG_PRESS_MS = 500;
    // MouseEvent.detail carries the browser/OS double-click count. PointerEvent.detail
    // is zero in browsers, so retain the intervening mousedown for pointerup consumers.
    canvas.addEventListener('mousedown', (e) => { this._pointerClickCount = e.detail; }, { signal: this.v['_domAbort'].signal });
    canvas.addEventListener('pointerdown', (e) => {
      this._pointerClickCount = 0;
      this._touchMenuOpened = false;
      // plan-520: a press on the canvas is viewport use (HMI panels are not).
      this.v.userActivity.markUserInput();
      this._pressOwnedDown = this.v['_press']?.tryBegin(e) ?? false;
      if (this._pressOwnedDown) return; // plan-2376: held scene button owns the pointer
      // Left button: track for click selection
      if (e.button === 0) {
        this._pointerDownPos = { x: e.clientX, y: e.clientY };
        this._pointerDownTime = performance.now();
      }
      // Right button: track for context menu drag guard
      if (e.button === 2) {
        this._rightDownPos = { x: e.clientX, y: e.clientY };
      }
      // Touch long-press: start timer for context menu
      if (e.pointerType !== 'mouse' && e.button === 0) {
        this.v.cancelLongPress();
        this._longPressPos = { x: e.clientX, y: e.clientY };
        this._longPressTimer = setTimeout(() => this.v['_handleLongPress'](e), LONG_PRESS_MS);
      }
    }, { signal: this.v['_domAbort'].signal });
    canvas.addEventListener('pointerup', (e) => {
      if (this.v['_press']?.endIfOwned(e)) { this._pointerDownPos = null; return; } // plan-2376
      if (e.button !== 0 || !this._pointerDownPos) return;
      const dx = e.clientX - this._pointerDownPos.x;
      const dy = e.clientY - this._pointerDownPos.y;
      this._pointerDownPos = null;
      if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) return;
      // plan-2215: a render strategy draws views the navigation camera does not
      // match — a pointer pick would hit the wrong object. Clicks pick nothing then.
      if (this.v.pointerPickBlocked) return;
      // plan-529: a linked WebLabel under the pointer takes the click FIRST —
      // after the drag threshold, and after the transform gizmo / marquee had
      // their chance to consume the gesture (both stop propagation before this
      // bubble-phase listener). Opens synchronously (popup blockers) and never
      // depends on logicRunState. A long press (touch context menu) never opens.
      const heldMs = performance.now() - this._pointerDownTime;
      const isLongPress = e.pointerType !== 'mouse' && heldMs >= LONG_PRESS_MS;
      if (!isLongPress && this.v.webLabelManager.tryOpenLink(e.clientX, e.clientY)) return;
      // Note: _isOrbiting is NOT checked here — the NavigationController
      // dispatches 'start' on a right / middle / touch pointerdown (setting
      // _isOrbiting=true) and its 'end' only on pointerup. The drag-threshold
      // check above is sufficient to distinguish taps from orbits.

      // plan-2215 Phase 7: the click logic itself is `clickFromHit` — the SAME
      // code a flystick ray calls. The chart modes are asked first, exactly as
      // before the extract, so a chart-filter click casts no pick ray.
      if (this.v['_clickChartMode']()) return;

      // Resolve via the SAME pipeline hover uses (raycastForRVNodeDetailed →
      // _resolveHit → findContentAncestor owner), so what you hover is exactly
      // what you select — no per-type special-case (e.g. the old Drive walk-up).
      const detailed = this.v.raycastManager?.raycastForRVNodeDetailed(e);
      const hitPath = detailed?.path ?? this.v['_raycastForRVNode'](e);
      this.v.clickFromHit(hitPath ? { path: hitPath, hitPoint: detailed?.hitPoint } : null,
        { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, clientX: e.clientX, clientY: e.clientY, longPress: isLongPress, clickCount: this._pointerClickCount });
    }, { signal: this.v['_domAbort'].signal });

    // Double-click: emit object-focus for camera zoom
    canvas.addEventListener('dblclick', (e) => {
      if (this.v.pointerPickBlocked) return;
      // plan-2738 P5: fast clicks on a scene button (flippers) never zoom the camera.
      if (this._pressOwnedDown) return;
      const hitPath = this.v.raycastManager?.raycastForRVNode(e) ?? this.v['_raycastForRVNode'](e);
      if (hitPath && this.v.registry) {
        const node = this.v.registry.getNode(hitPath);
        if (node) {
          this.v.emit('object-focus', { path: hitPath, node });
          // On the compact (mobile) layout a double-click only opens the inspector
          // sheet — no camera zoom. Width gate kept in sync with MOBILE_BREAKPOINT
          // (use-mobile-layout.ts) without importing the React/MUI hook into core.
          if (window.innerWidth >= 900) this.v.fitToNodes([node]);
        }
      }
    }, { signal: this.v['_domAbort'].signal });

    // Escape: exit a selection isolate first (before the SelectionManager's
    // bubble-phase Escape handler on the keyboard scope would clear the
    // selection). Registered on `document` in the CAPTURE phase (so it runs
    // first) and stops propagation only while isolate is active, so a plain
    // Escape without isolate still clears the selection. Scoped like F
    // (plan-515 R3-2, Phase 1b): only key events that belong to THIS viewer —
    // inside its keyboard scope, or outside every viewer scope for the
    // primary viewer; an Escape inside an embed never reaches it.
    this.v['_isolateEscapeHandler'] = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isEscapeClaimed(e)) return;
      if (!this.v['_selectionIsolateActive']) return;
      if (!keyEventBelongsToViewer(e, this.v.keyboardScope, this.v.keyboardScopeIsPrimary)) return;
      if (isEditableEvent(e)) return;
      this.v.exitIsolate();
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener('keydown', this.v['_isolateEscapeHandler'], true);

    // plan-520: a key that belongs to this viewer's keyboard scope is viewport
    // use. Typing into an HMI field (Inspector, Settings) is not — the user may
    // edit there while the camera follows the AI agent.
    this.v['_activityKeyHandler'] = (e: KeyboardEvent) => {
      if (!keyEventBelongsToViewer(e, this.v.keyboardScope, this.v.keyboardScopeIsPrimary)) return;
      const t = e.target as HTMLElement | null;
      if (isEditableEvent(e)) return;
      // The primary viewer also owns keys outside every viewer scope — count only
      // those with no focused HMI element (body), not keys inside a panel.
      const scope = this.v.keyboardScope;
      if (scope && t && t !== document.body && t !== document.documentElement && !scope.contains(t)) return;
      this.v.userActivity.markUserInput();
    };
    document.addEventListener('keydown', this.v['_activityKeyHandler'], true);

    // F / Shift+F (frame selection / whole scene) and Escape are owned by the
    // SelectionManager on this viewer's keyboard scope (plan-515 F1, R3-2) —
    // exactly one handler; the kinematic-group expansion lives there too.

    // ── Context Menu (right-click) ───────────────────────────────────
    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault(); // Always suppress browser context menu on canvas
      // plan-2738 P5: a long touch hold on a scene button is play, not a context menu —
      // also when the native contextmenu arrives after the pointer-up (next down resets it).
      if (this.v['_press']?.claimed || (this._pressOwnedDown && (e as PointerEvent).pointerType === 'touch')) return;

      // Drag-distance guard: if user right-dragged (orbit rotation), skip
      if (this._rightDownPos) {
        const dx = e.clientX - this._rightDownPos.x;
        const dy = e.clientY - this._rightDownPos.y;
        if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) {
          this._rightDownPos = null;
          return;
        }
      }
      this._rightDownPos = null;
      // plan-2215: no pick (and no context menu on a picked node) while a strategy draws.
      if (this.v.pointerPickBlocked) return;

      // FPV guard: don't open context menu when FPV plugin is active
      const fpvPlugin = this.v.getPlugin('fpv') as { active?: boolean } | undefined;
      if (fpvPlugin?.active) return;

      this.v['_openContextMenuFromEvent'](e);
    }, { signal: this.v['_domAbort'].signal });

    // plan-529 SOL R2-4: pointer cursor over a LINKED WebLabel. It takes
    // priority over the raycast manager's cursor (see `cursorOverride` there);
    // otherwise the raycast manager keeps control. No work without links.
    canvas.addEventListener('pointermove', (e) => {
      const labels = this.v.webLabelManager;
      if (e.pointerType !== 'mouse' || e.buttons !== 0) return;
      if (labels.linkedCount === 0 && !labels.hoveringLink) return;
      if (this.v.pointerPickBlocked) return;
      const over = labels.isLinkAt(e.clientX, e.clientY);
      if (over) {
        labels.hoveringLink = true;
        canvas.style.cursor = 'pointer';
      } else if (labels.hoveringLink) {
        labels.hoveringLink = false;
        canvas.style.cursor = this.v.raycastManager?.hoveredNode ? 'pointer' : '';
      }
    }, { signal: this.v['_domAbort'].signal });

    // ── Long-press cancellation ──────────────────────────────────────
    canvas.addEventListener('pointermove', (e) => {
      if (this._longPressTimer && this._longPressPos) {
        const dx = e.clientX - this._longPressPos.x;
        const dy = e.clientY - this._longPressPos.y;
        if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) {
          this.v.cancelLongPress();
        }
      }
    }, { signal: this.v['_domAbort'].signal });
    canvas.addEventListener('pointerup', () => {
      this.v.cancelLongPress();
    }, { signal: this.v['_domAbort'].signal });
    canvas.addEventListener('pointercancel', () => {
      this.v.cancelLongPress();
    }, { signal: this.v['_domAbort'].signal });
    canvas.addEventListener('touchcancel', () => {
      this.v.cancelLongPress();
    }, { signal: this.v['_domAbort'].signal });
    // Named + removed in dispose(): an anonymous document listener holds the whole viewer
    // (bake registry, geometry buffers) for the life of the page after every model switch.
    this.v['_visibilityHandler'] = () => {
      if (document.hidden) this.v.cancelLongPress();
    };
    document.addEventListener('visibilitychange', this.v['_visibilityHandler']);
  }

  _cancelLongPress(): void {
    if (this._longPressTimer) {
      clearTimeout(this._longPressTimer);
      this._longPressTimer = null;
    }
    this._longPressPos = null;
  }

  _handleLongPress(e: PointerEvent): void {
    this._longPressTimer = null;
    if (this.v.pointerPickBlocked) return;
    // _isOrbiting not checked: long-press timer is already cancelled by
    // pointermove beyond drag threshold (see listener above).

    // FPV guard
    const fpvPlugin = this.v.getPlugin('fpv') as { active?: boolean } | undefined;
    if (fpvPlugin?.active) return;

    // Use stored position for the raycast (finger may have moved slightly)
    const pos = this._longPressPos;
    if (!pos) return;

    if (!this._openCanvasMenu({ clientX: pos.x, clientY: pos.y } as MouseEvent, true)) return;
    navigator.vibrate?.(50);
  }

  _openContextMenuFromEvent(e: MouseEvent): void {
    this._openCanvasMenu(e, false);
  }

  private _openCanvasMenu(e: MouseEvent, longPress: boolean): boolean {
    if (this._touchMenuOpened) return false; // Native contextmenu can follow the timer, even after pointerup.
    const { contextMenu, raycastManager } = this.v;
    const pos = { x: e.clientX, y: e.clientY };
    const detailed = raycastManager?.raycastForRVNodeDetailed(e);
    const path = detailed?.path ?? this.v['_raycastForRVNode'](e);
    const node = path ? this.v.registry?.getNode(path) : undefined;
    const pickCandidates = contextMenu.wantsPickCandidates ? raycastManager?.pickAll(e, []) : undefined;
    if (!path || !node) {
      if (!pickCandidates?.length || !contextMenu.openCandidates(pos, pickCandidates)) return false;
    } else {
      const target: ContextMenuTarget = {
        path, node, types: this.v.registry!.getComponentTypes(path),
        extras: (node.userData?.realvirtual ?? {}) as Record<string, unknown>,
        hitPoint: detailed?.hitPoint, hitNormal: detailed?.hitNormal,
        ...(pickCandidates && { pickCandidates }),
      };
      if (!contextMenu.open(pos, target)) return false;
      if (raycastManager) {
        raycastManager.holdHover = true;
        this.v.highlighter.highlight(node, false, { includeChildDrives: !!target.extras.LayoutObject });
      }
      if (!longPress) this.v.emit('context-menu-request', { pos, path, node });
    }
    this._touchMenuOpened = this._longPressPos !== null;
    this._cancelLongPress();
    this._pointerDownPos = null;
    return true;
  }

  _setupXR(renderer: Renderer, container: HTMLElement): void {
    const v = this.v;
    if (v.isWebGPU) return;
    const xr = (renderer as unknown as WebGLRenderer).xr;
    if (typeof xr?.addEventListener !== 'function') return;
    xr.enabled = true;
    const onSessionStart = () => {
      this._savedBackground = v.scene.background as Color | null;
      this._savedShadowState = v.renderer.shadowMap.enabled;
      v.renderer.shadowMap.enabled = false;
      v.controls.enabled = false;
      if (v['resizeHandler']) window.removeEventListener('resize', v['resizeHandler']);
      v['resizeObserver']?.disconnect();
      v.emit('xr-session-start', undefined as void);
    };
    const onSessionEnd = () => {
      v['_visualSettingsController'].endXR();
      v.scene.background = this._savedBackground;
      v.renderer.shadowMap.enabled = this._savedShadowState;
      v.controls.reset();
      v.controls.enabled = true;
      if (v['resizeHandler']) {
        window.addEventListener('resize', v['resizeHandler']);
        v['resizeHandler']();
      }
      v['resizeObserver']?.observe(container);
      v.emit('xr-session-end', undefined as void);
    };
    xr.addEventListener('sessionstart', onSessionStart);
    xr.addEventListener('sessionend', onSessionEnd);
    // Three keeps the renderer alive through every shared material's 'dispose' listener, so
    // these closures (which capture the viewer) must be unhooked in dispose().
    v['_xrOff'] = () => {
      xr.removeEventListener('sessionstart', onSessionStart);
      xr.removeEventListener('sessionend', onSessionEnd);
    };
  }

  _setupStats(renderer: Renderer): void {
    this.v['performanceStats'] = new Stats({
      trackGPU: true,
      trackHz: true,
      trackCPT: false,
      logsPerSecond: 4,
      graphsPerSecond: 30,
      samplesLog: 40,
      samplesGraph: 10,
      precision: 2,
      minimal: false,
      horizontal: true,
    });
    this.v['performanceStats'].dom.style.position = 'absolute';
    this.v['performanceStats'].dom.style.bottom = '12px';
    this.v['performanceStats'].dom.style.left = '12px';
    this.v['performanceStats'].dom.style.display = 'none';
    document.body.appendChild(this.v['performanceStats'].dom);
    try {
      this.v['performanceStats'].init(renderer as unknown as WebGLRenderer);
      this.v['statsReady'] = true;
    } catch {
      console.warn('[RVViewer] stats-gl init failed — GPU profiling disabled');
      this.v['statsReady'] = false;
    }
  }

  constructor(private readonly v: RVViewer) {}
}
