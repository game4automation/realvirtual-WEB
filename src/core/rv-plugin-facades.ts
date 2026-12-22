// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Camera, Object3D, Vector2, Vector3, Quaternion } from 'three';
import type { isOverlayVisible, subscribeOverlayVisibility, OverlayCategory } from './overlay-visibility-store';
import type { SignalStore, SignalWriter } from './engine/rv-signal-store';
import type { CommandDescriptor } from './hmi/rv-command-registry';
import type { GizmoHandle } from './engine/rv-gizmo-manager';
import type { SignalOverlay } from './engine/rv-signal-overlay';
import type { RVDrive } from './engine/rv-drive';
import type { RVTransportSurface } from './engine/rv-transport-surface';
import type { RVMovingUnit, InstancedMovingUnit } from './engine/rv-mu';
import type { ModeId } from './rv-mode-manager';
import type { ErrorSeverity } from './engine/rv-error-store';
import type { TickStage } from './rv-tick-stages';

/** Read-only Scene-API für Plugins. */
export interface SceneFacade {
  eachNode(fn: (node: Object3D, path: string) => void): void;
  getComponents(node: Object3D): readonly object[];
  projectToScreen(node: Object3D, out?: Vector2): Vector2 | null;
  projectPoint(worldPoint: Vector3, out?: Vector2): Vector2 | null;
  highlightByPath(path: string, tracked?: boolean): void;
  clearHighlight(): void;
}

/** Camera-API für Plugins. `getCameraState` unterstützt Out-Param zur GC-Vermeidung. */
export interface CameraFacade {
  getCameraState(out?: { position: Vector3; target: Vector3 }): {
    position: Vector3;
    target: Vector3;
    quaternion: Quaternion;
  };
  animateCameraTo(pos: Vector3, target: Vector3, durationMs?: number): Promise<void>;
  fitToNodes(nodes: Object3D[], offsetFactor?: number): void;
  focusByPath(path: string, offsetFactor?: number): void;
  clearFocus(): void;
}

/** OrbitControls-Schreibzugriff für Plugins/Settings-UIs. */
export interface ControlsFacade {
  setRotateSpeed(value: number): void;
  setPanSpeed(value: number): void;
  setZoomSpeed(value: number): void;
  setDampingFactor(value: number): void;
  setEnabled(enabled: boolean): void;
  setTarget(target: Vector3): void;
  setConfig(cfg: Partial<{
    rotateSpeed: number;
    panSpeed: number;
    zoomSpeed: number;
    dampingFactor: number;
    enabled: boolean;
    /** Mouse-wheel zoom anchor: true = cursor (default), false = canvas centre. */
    wheelZoomToCursor: boolean;
    /** Orbit / pan anchor: false = fixed controls.target (default), true = surface point under the cursor. */
    navigateAroundCursorPoint: boolean;
  }>): void;
}

/** Read-only Transport-Manager-Subset für Plugins (Stats, Monitor). */
export interface TransportFacade {
  /** Live logical MUs, including passive loads; promotion preserves engine IDs. */
  forEachMU(fn: (mu: RVMovingUnit | InstancedMovingUnit) => void): void;
  forEachSurface(fn: (surface: RVTransportSurface, path: string) => void): void;
  getSurfaceByPath(path: string): RVTransportSurface | null;
}

/** Narrow workspace-mode API for plugins (plan-198). Read the active mode and
 *  request a switch; registration of modes stays a host/bootstrap concern. */
export interface ModeFacade {
  /** Active workspace mode id, or null before the first switch. */
  readonly active: ModeId | null;
  /** Switch to a mode (no-op if already active / unknown / switching). */
  set(id: ModeId): void;
}

/**
 * Overlay-layer 3D UI of one plugin (plan-2282 R2-1). `scene`: the plugin's own
 * root (children on HIGHLIGHT_OVERLAY_LAYER, never saved); `pickNode`: the one
 * picking pipeline (bake-picking 15); `emphasize`: aux emphasis per channel;
 * `release`: drops the root and every emphasis set. See doc-extending-webviewer.md.
 */
export interface OverlayFacade {
  visible: typeof isOverlayVisible;
  subscribe: typeof subscribeOverlayVisibility;
  producer(category: OverlayCategory, present: boolean): void;
  text(anchor: Object3D, text: string): GizmoHandle;
  readonly scene: Object3D;
  /** Current selection (shared selection manager). */
  readonly selectedNodes: readonly Object3D[];
  readonly hoveredNode: Object3D | null;
  /** Hovered instanced MU id. */
  readonly hoveredMUId: number | null;
  camera(): Camera;
  readonly domElement: HTMLElement | null;
  pickNode(event: { clientX: number; clientY: number }): string | null;
  /** Pick-only aux hull, resolved through the registered owner's normal pipeline. Caller releases it. */
  pickHull(mesh: Object3D, owner: Object3D): () => void;
  /**
   * Aux emphasis per channel. Targets are registry paths or nodes the caller already resolved
   * (e.g. from stored addresses, node-identity 4); `color` draws the channel in its own colour
   * (plan-2620 P3: one colour per multiuser participant). `null`/empty removes the channel.
   */
  emphasize(targets: readonly (string | Object3D)[] | null, channel?: string, opts?: OverlayEmphasisOptions): void;
  readonly pickBlocked: boolean;
  markDirty(): void;
  release(): void;
}

/** Options of {@link OverlayFacade.emphasize}. */
export interface OverlayEmphasisOptions {
  /** 0xRRGGBB: the channel draws in this colour instead of the mode's selection style. */
  color?: number;
}

/** Simulation-Loop-API: Pause + Tick-Subscription. */
export interface SimLoopFacade {
  setPaused(reason: string, paused: boolean): void;
  clearPauseReasons(reason?: string): void;
  isPaused(): boolean;
  /**
   * Tick-Callback in einer bestimmten Stage registrieren.
   * Reihenfolge innerhalb einer Stage: aufsteigend nach `order` (default 100).
   * Stabile Sortierung — bei gleichem `order` gilt Registrierungs-Reihenfolge.
   * Returns ein Disposer.
   */
  onTick(stage: TickStage, callback: (dt: number) => void, order?: number): () => void;
  /** Iteration über aktive Drives — ersetzt direkten `viewer.drives`-Zugriff. */
  eachDrive(fn: (drive: RVDrive, index: number) => void): void;
  /** Read-only Drive-Count für HMI/Inspector. */
  readonly driveCount: number;
}

export type PluginSignalFacade =
  Pick<SignalStore, 'get' | 'getRaw' | 'getType' | 'exactNameForPath' | 'subscribe' | 'getAll' | 'subscribeRaw' | 'subscribeForce' | 'onScenarioFaultsChanged' | 'onCatalogChanged' | 'createWriter'>
  & Pick<SignalWriter, 'set' | 'setMany'> & {
    /** Only the contexts identified as scenario:fault or test:fault receive this capability. */
    readonly scenarioFaults?: {
      set(name: string, entry: SignalOverlay): void;
      clear(name: string): void;
      getRaw(name: string): boolean | number | undefined;
      isFaulted(name: string): boolean;
      /** Runtime identity lookup for rename-safe component teardown. */
      getAll(): ReadonlyMap<string, SignalOverlay>;
    };
  };

export interface ApiBridgeFacade {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  json<T>(path: string, init?: RequestInit): Promise<T>;
}

export interface NodeStatusFacade {
  set(key: string, node: Object3D, status: { severity: ErrorSeverity; text: string }): void;
  clear(key: string): void;
}

/**
 * The app-wide command registry uses the plugin id as owner (plan-2706, one viewer per process
 * assumed). Register in `init` and call the same helper in `onActivate`. Plugins with `modes` also
 * call it in `onModeActivate` because re-enabling outside their modes skips `onActivate`.
 *
 * Commands survive mode and model changes. Switching off hides them from `get` and `list` but
 * keeps their places in `list()`. Calling a registration's disposer while parked drops its place.
 * Removal or viewer disposal releases commands for good. While switched off or after final release,
 * `register` ignores calls, warns once per context in the console and returns a no-op disposer.
 *
 * Do not register the same id through both `context.commands` and an ownerless
 * `ensure…Registered` helper. The last registration wins. If the plugin wins, releasing its
 * commands deletes the id without restoring the ownerless registration.
 */
export interface PluginCommandsFacade {
  /** Register (or replace) a descriptor owned by this plugin; returns its disposer. */
  register<A, R>(desc: CommandDescriptor<A, R>): () => void;
}

export interface RenderQualityState {
  running: boolean;
  capture: boolean;
  xr: boolean;
  strategy: boolean;
  mirror: 'ground' | 'environment' | 'none';
}

export type RenderSamplesResult =
  | { available: false }
  | { available: true; samples: { seq: number; tMs: number; cpuMs: number; gpuMs: number | null }[];
      lastSeq: number; lastSampleMs: number | null; overrun: boolean };

/** Temporary, viewer-local reductions. Each installation owns one replaceable contribution. */
export interface PluginRenderQualityFacade {
  set(contribution: { reflection?: false; ao?: false; frameIntervalS?: number },
    opts?: { suspendDuring?: ('capture' | 'xr' | 'strategy')[] }): void;
  release(): void;
  supports(lever: 'reflection' | 'ao' | 'frameIntervalS'): boolean;
  effectiveWithoutMe(): { reflection: boolean; ao: boolean; frameIntervalS: number };
  onEffectiveChange(cb: () => void): () => void;
  reportMirror(present: boolean): void;
  readonly state: {
    current(): RenderQualityState;
    onChange(cb: () => void): () => void;
  };
  readSamples(sinceSeq: number): RenderSamplesResult;
  renderBound(): boolean | null;
}
