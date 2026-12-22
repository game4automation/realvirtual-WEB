// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Environment scene builder (plan-792).
 *
 * Follows `VisualSettings.environment`: for an id of `public/environments/` it loads that folder's
 * GLB and draws it as a scene FIXTURE around the model — not a document, not baked, not pickable —
 * hides the viewer's checker ground and replaces the sky HDR of the image-based lighting with the
 * one rendered inside the environment, so light and reflections on the model match the building.
 *
 * The environment GLB is unlit (`KHR_materials_unlit`): its texture already holds the graded,
 * baked light. Materials are therefore drawn without tone mapping, exactly as authored.
 *
 * Everything built here is released again when the setting changes, the plugin is deactivated or
 * the viewer is disposed (plugins 4): geometry, textures, the fixture entry, the ground
 * suppression and the sky override.
 */

import { Box3, Sphere, Vector3, type Material, type Mesh, type Object3D, type Texture } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { gltfLoader } from '../core/engine/rv-glb-parse';
import { logWarn } from '../core/engine/rv-debug';
import {
  adaptWebGLReflector, createGroundReflector, type GroundReflector,
} from '../core/engine/rv-ground-reflector';
import {
  ENVIRONMENT_NONE, loadVisualSettings, subscribeVisualSettings,
} from '../core/hmi/visual-settings-store';
import {
  ENVIRONMENT_SCENE_FEATURE, environmentSceneUrl,
} from '../core/hmi/environment-scenes';
import { fetchEnvironmentSceneManifest } from '../core/hmi/environment-scene-manifest';
import { pluginActivationCurrent } from './plugin-activation-current';

/** Owner key of the ground suppression (see `RVViewer.suppressGround`). */
const GROUND_OWNER = 'environment-scene';

/** Marks the fixture root, so tools that walk the scene can tell it from model content. */
export const ENVIRONMENT_SCENE_ROOT_NAME = '__rvEnvironmentScene';

function disposeTree(root: Object3D): void {
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats as (Material & { map?: Texture | null })[]) {
      m?.map?.dispose();
      m?.dispose();
    }
  });
}

/**
 * The floor mirror of an environment scene. The viewer's own mirror lies under the translucent
 * checker; a building's floor is opaque, so this one lies a hair above it (overlay mode). Built
 * with the first use of "Reflection". WebGL only: null on the WebGPU renderer.
 */
function createFloorMirror(viewer: RVViewer, hidden: Mesh): GroundReflector | null {
  const reflector = createGroundReflector(viewer.isWebGPU, hidden, true);
  if (!reflector) return null;
  const mirror = adaptWebGLReflector(reflector);
  mirror.mesh.userData._rvGroundReflector = true;
  // 2 mm are below the depth resolution at the far end of a hall: pull the mirror towards the camera.
  const material = mirror.mesh.material as Material;
  material.polygonOffset = true;
  material.polygonOffsetFactor = -2;
  material.polygonOffsetUnits = -8;
  return mirror;
}

export class EnvironmentScenePlugin implements RVViewerPlugin {
  readonly id = ENVIRONMENT_SCENE_FEATURE;
  /** Runs in every mode: the environment is part of the look, like the ground plane. */
  readonly core = true;

  private _viewer: RVViewer | null = null;
  private _unsubscribe: (() => void) | null = null;
  /** The environment id the current scene (or the load in flight) belongs to. */
  private _id = ENVIRONMENT_NONE;
  /** Raised on every change; a load that finishes under an older value is dropped. */
  private _generation = 0;
  private _root: Object3D | null = null;
  private _mirror: GroundReflector | null = null;
  private quality?: PluginContext['renderQuality'];
  private offQuality?: () => void;
  private strength?: number;
  private blur?: number;
  private readonly _box = new Box3();
  private readonly _center = new Vector3();

  init(viewer: RVViewer, ctx?: PluginContext): void {
    this._viewer = viewer;
    this._unsubscribe ??= subscribeVisualSettings(() => this._sync());
    if (ctx) this.quality = ctx.renderQuality;
    this.offQuality ??= this.quality?.onEffectiveChange(this.syncMirror);
    viewer.sceneVisuals.syncMirror = this.syncMirror;
    this._sync();
  }

  onActivate(viewer: RVViewer): void { this.init(viewer); }

  onDeactivate(): void {
    const visuals = this._viewer?.sceneVisuals;
    if (visuals?.syncMirror === this.syncMirror) visuals.syncMirror = undefined;
    this._unsubscribe?.();
    this._unsubscribe = null;
    this.offQuality?.();
    this.offQuality = undefined;
    try { this._release(); } finally { this._id = ENVIRONMENT_NONE; }
  }

  dispose(): void {
    try { this.onDeactivate(); } finally { this._viewer = null; }
  }

  /** The environment follows the model: centre it once the scene is complete (plugins 3). */
  onModelLoaded(_result: unknown, viewer: RVViewer): void {
    const generation = this._generation;
    void viewer.whenSceneReady().then(() => { if (generation === this._generation) this._recentre(); });
  }

  onModelCleared(): void { this._recentre(); }

  /** Id of the environment that is drawn right now, `'none'` while nothing is. */
  get activeEnvironment(): string { return this._root ? this._id : ENVIRONMENT_NONE; }

  private _sync(): void {
    const id = loadVisualSettings().environment ?? ENVIRONMENT_NONE;
    if (id === this._id) { this._syncMirror(); return; }
    this._release();
    this._id = id;
    if (id !== ENVIRONMENT_NONE) void this._build(id, this._generation);
  }

  private async _build(id: string, generation: number): Promise<void> {
    const viewer = this._viewer;
    if (!viewer) return;
    const stale = (): boolean => generation !== this._generation || this._viewer !== viewer;
    const manifest = await fetchEnvironmentSceneManifest(id);
    if (stale()) return;
    if (!manifest) {
      logWarn(`[environment] "${id}" has no valid environment.json under environments/${id}/ — drawing no environment`);
      return;
    }
    const folder = environmentSceneUrl(id);
    let root: Object3D;
    try {
      root = (await gltfLoader.loadAsync(`${folder}${manifest.glb}`)).scene;
    } catch (error) {
      if (!stale()) logWarn(`[environment] "${id}" failed to load ${manifest.glb}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (stale()) { disposeTree(root); return; }

    root.name = ENVIRONMENT_SCENE_ROOT_NAME;
    root.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      for (const m of (Array.isArray(mesh.material) ? mesh.material : [mesh.material])) m.toneMapped = false;
    });
    root.position.y = -manifest.floorY;
    this._root = root;
    this._recentre();
    viewer.sceneVisuals.addSceneFixture(root);
    viewer.suppressGround(GROUND_OWNER, true);
    void viewer.sceneVisuals.setEnvironmentHdrOverride(manifest.skyHdr ? `${folder}${manifest.skyHdr}` : null);
    this._syncMirror();
  }

  // Keep the mesh in sync during loading, settings batches and final feedback reconciliation.
  private readonly syncMirror = () => this._syncMirror();

  /** Follow the "Reflection" settings. Not in the editor: its unbaked tree must not be drawn twice. */
  private _syncMirror(): void {
    const viewer = this._viewer;
    const bounds = viewer?.sceneVisuals.environmentBounds;
    if (!viewer || !this._root || !bounds) return;
    const on = this.quality?.effectiveWithoutMe().reflection ?? false;
    if (on && !this._mirror) {
      const floor = viewer.groundMesh;
      this._mirror = floor && createFloorMirror(viewer, floor);
      if (this._mirror) viewer.sceneVisuals.addSceneFixture(this._mirror.mesh);
    }
    const mirror = this._mirror;
    if (!mirror) return;
    const wasVisible = mirror.mesh.visible;
    if (wasVisible !== on) mirror.mesh.visible = on;
    this.quality?.reportMirror(on);
    if (!on) {
      if (wasVisible) viewer.markRenderDirty();
      return;
    }
    const { reflectionStrength, reflectionBlur } = loadVisualSettings();
    if (wasVisible && this.strength === reflectionStrength && this.blur === reflectionBlur
      && mirror.mesh.position.x === bounds.center.x && mirror.mesh.position.z === bounds.center.z) return;
    if (this.strength !== reflectionStrength) {
      mirror.setStrength(reflectionStrength);
      this.strength = reflectionStrength;
    }
    if (this.blur !== reflectionBlur) {
      mirror.setBlur(reflectionBlur);
      this.blur = reflectionBlur;
    }
    this._box.setFromObject(this._root).getSize(this._center);
    mirror.mesh.scale.set(this._center.x / 200, this._center.z / 200, 1);
    mirror.mesh.position.set(bounds.center.x, 0.002, bounds.center.z);
    viewer.markRenderDirty();
  }

  /** Centre the environment on the model's footprint; the floor height is the environment's own. */
  private _recentre(): void {
    const root = this._root;
    const viewer = this._viewer;
    if (!root || !viewer) return;
    const model = viewer.currentModelRoot;
    let x = 0;
    let z = 0;
    if (model) {
      this._box.setFromObject(model);
      if (!this._box.isEmpty()) {
        this._box.getCenter(this._center);
        x = this._center.x;
        z = this._center.z;
      }
    }
    if (viewer.sceneVisuals.environmentBounds && root.position.x === x && root.position.z === z) return;
    root.position.x = x;
    root.position.z = z;
    root.updateMatrixWorld(true);
    viewer.sceneVisuals.environmentBounds = this._box.setFromObject(root).getBoundingSphere(new Sphere());
    this._syncMirror();
    viewer.markRenderDirty();
  }

  private _release(): void {
    this._generation += 1;
    const root = this._root;
    this._root = null;
    const viewer = this._viewer;
    if (!root || !viewer) return;
    viewer.sceneVisuals.removeSceneFixture(root);
    viewer.sceneVisuals.environmentBounds = null;
    const mirror = this._mirror;
    this._mirror = null;
    this.strength = this.blur = undefined;
    try {
      if (mirror) {
        viewer.sceneVisuals.removeSceneFixture(mirror.mesh);
        try { mirror.dispose(); } finally { this.quality?.reportMirror(false); }
      }
    } finally {
      try { disposeTree(root); } finally {
        try { viewer.suppressGround(GROUND_OWNER, false); } finally {
          void viewer.sceneVisuals.setEnvironmentHdrOverride(null);
        }
      }
    }
  }
}

export function activate(viewer: RVViewer): void | false {
  if (!pluginActivationCurrent(viewer, ENVIRONMENT_SCENE_FEATURE)()) return false;
  if (!viewer.getPlugin(ENVIRONMENT_SCENE_FEATURE)) viewer.use(new EnvironmentScenePlugin(), 'core');
}
