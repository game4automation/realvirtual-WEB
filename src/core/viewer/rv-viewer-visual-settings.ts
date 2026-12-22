// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Color, Vector3, type Mesh, type MeshStandardMaterial, type CanvasTexture, type Object3D, type Sphere } from 'three';
import type { RVViewer } from '../rv-viewer';
import { isFpsCap, fpsCapToFrameInterval, ENVIRONMENT_NONE, type FpsCap } from '../hmi/visual-settings-store';
import { ENVIRONMENT_SCENE_FEATURE, ENVIRONMENT_SCENE_TRIGGER } from '../hmi/environment-scenes';
import { getTslMaterials } from '../engine/materials/material-factory';
import { drawCheckerPattern } from '../engine/rv-ground-plane';
import { groundReflectorConstants, bookReflectionPass, type GroundReflector } from '../engine/rv-ground-reflector';
import type { SceneScaleSnapshot } from '../engine/rv-scene-scale';
import { groundSquareSize, shadowCameraFor, GROUND_SQUARE_DEFAULT, type ShadowCameraFit } from '../engine/rv-scale-constants';
import { getRenderMode, type RenderMode } from '../rv-render-modes';
import { applyNavigationSettingsToControls } from '../engine/rv-orbit-controls-config';
import type { Contribution, Entry, QualityCall, RenderQualityOverrides } from './rv-render-quality-overrides';

// Base scene-background grayscale (0x9a9a9a / 255 ≈ 0.604). Multiplied by
// backgroundBrightness so brightness=1 reproduces the original default color.
export const BG_BASE_SCALAR = 0x9a / 255;

// ─── Ground fade geometry ────────────────────────────────────────────────
// The floor is a square plane carrying a CIRCULAR alpha map: opaque disc in
// the middle, linear radial fade to transparent at the inscribed-circle edge.
//
// Both the plane SIZE and the alpha-map opaque/fade split are keyed off these
// constants (expressed as multiples of the model's half-extent in X/Z) so the
// two always stay in sync — change one number and the disc layout updates.
//   - FLOOR_FADE_START: world radius where the fade starts (opaque inside).
//   - FLOOR_FADE_END:   world radius where the fade reaches zero alpha.
// A long, gentle fade reads better than a hard cut — hence END >> START.
const FLOOR_FADE_START_RATIO = 1.5;  // × model max half-extent
const FLOOR_FADE_END_RATIO   = 6.0;  // × model max half-extent (fade length = 4.5×)

// Minimum floor full-extent (metres) for AUTHORING contexts (empty scene /
// layout planner). Keeps a freshly-emptied scene or a layout that only holds a
// few small parts from sitting on a tiny checker disc. Matches the synthesized
// empty-playground extent (see loadModel's empty-bbox branch) so an empty
// workspace and one holding a single small part read at the same scale.
// NOT applied to plain model loads — those keep an exact model fit so existing
// demo-scene framing is unchanged.
export const MIN_AUTHORING_GROUND_EXTENT = 15;

/** Scene fixture and lighting operations shared by the viewer and on-demand features. */
export type SceneVisuals = Pick<VisualSettingsController,
  'addSceneFixture' | 'removeSceneFixture' | 'environmentBounds' | 'setEnvironmentHdrOverride' | 'syncEnvironmentScene' | 'syncMirror'
>;

/** Wireframe uses the same reduction as installed plugins, even without the module. */
export class QualityEntries extends Map<symbol, Entry> {
  skip?: (flags: Entry['flags']) => boolean;

  replace(key: symbol, { ao, reflection, frameIntervalS: t }: Contribution, flags: Entry['flags'] = []) {
    if (ao !== false && reflection !== false && t === undefined) return this.delete(key);
    const prev = this.get(key);
    flags = [...new Set(flags)].sort();
    if (prev && prev.ao === ao && prev.reflection === reflection
      && prev.frameIntervalS === t && prev.flags.join() === flags.join()) return false;
    this.set(key, { ao, reflection, frameIntervalS: t, flags });
    return true;
  }

  merge(reflection: boolean, ao: boolean, frameIntervalS: number, except?: symbol) {
    for (const [owner, entry] of this) {
      if (owner === except || this.skip?.(entry.flags)) continue;
      reflection &&= entry.reflection !== false;
      ao &&= entry.ao !== false;
      frameIntervalS = Math.max(frameIntervalS, entry.frameIntervalS ?? 0);
    }
    return { reflection, ao, frameIntervalS };
  }
}

const WIRE = Symbol('wireframe');

export class VisualSettingsController {
  private _groundSquareSize = GROUND_SQUARE_DEFAULT;
  private readonly _shadowFit: ShadowCameraFit = { pad: 0, near: 0, far: 0, sunDist: 0 };
  private _groundFitQueued = false;
  private _wireframeOn = false;
  private wireShadow = false;
  private _fpsCap: FpsCap = 0;
  private _groundUserEnabled = true;
  private readonly _groundSuppressors = new Set<string>();
  private _checkerCanvas: HTMLCanvasElement | null = null;
  private _checkerContrast = 1.0;
  private _backgroundBrightness = 1.0;
  private _groundBrightness = 1.0;
  private _editorReflectionSuppressed = false;
  private _reflectionEnabled = false;
  private _reflectionStrength = 0.8;
  private _reflectionBlur = 1.0;

  constructor(private readonly v: RVViewer) {}
  quality?: RenderQualityOverrides;
  loading?: Promise<void>;
  loadFailed = false;
  readonly pendingQuality = new Set<QualityCall>();
  xr?: boolean;
  readonly entries = new QualityEntries();
  captures = 0;
  private depth = 0;

  // Read live viewer state. Queued mirror reports become visible only on install.
  flags(): import('../rv-plugin-facades').RenderQualityState {
    const v = this.v, loop = v.loop, capture = this.captures > 0;
    const xr = this.xr ?? !!(v.renderer as { xr?: { isPresenting: boolean } })?.xr?.isPresenting;
    return {
      xr, capture, strategy: !capture && !xr && !!v['_renderStrategy']?.active,
      running: !loop.isPaused && v.modes.activeMode !== 'editor' && loop.renderingMode !== 'off',
      mirror: this.quality?.mirrors.size ? 'environment' : v['_groundReflector'] && !this._groundSuppressors.size ? 'ground' : 'none',
    };
  }

  effective(owner: symbol) {
    const v = this.v, post = v['_postProcessing'];
    return this.entries.merge(this.material && !this._editorReflectionSuppressed,
      post.aoMode !== 'off' && post.aoAvailable, v.loop.baseFrameInterval, owner);
  }

  private dirty() { this.v['_renderDirty'] = true; }

  endXR() {
    // Three has cleared isPresenting. Resize paints a mono frame before the viewer event.
    this.xr = false;
    this.quality?.refresh();
  }

  syncStrategy(active?: boolean): void {
    this.quality?.syncStrategy(active);
  }

  batch(run: () => void): void {
    if (this.quality) return this.quality.batch(run);
    this.v['_postProcessing'].qualityChanged = this.refreshQuality;
    this.depth++;
    try { run(); } finally { this.depth--; this.refreshQuality(); }
  }

  /** Apply the environment floor even if a nested capture defers notifications. */
  syncMirror?: () => void;
  capture(delta: 1 | -1, run?: () => void): void {
    this.quality?.assertIdle();
    this.captures += delta;
    if (this.quality) this.quality.capture(run);
    else run?.();
  }

  refreshQuality = (): void => {
    if (this.depth || this.v.isDisposed) return;
    if (this.quality) return this.quality.refresh();
    const { reflection, ao } = this.entries.merge(this.material, true, 0);
    this.applyQuality(reflection, ao);
    this.syncMirror?.();
  };

  get material(): boolean {
    return this._reflectionEnabled && getRenderMode(this.renderMode).capabilities.reflection;
  }

  applyQuality(material: boolean, ao: boolean): void {
    if (this.v.isDisposed) return;
    this.applyGround(material);
    const post = this.v['_postProcessing'];
    if (post) {
      post.qualityChanged ??= this.refreshQuality;
      post.applyAo(ao);
    }
  }

  get groundMesh(): Mesh | null {
    return this.v['_groundMesh'];
  }

  _updateGroundPlane(center: Vector3, fullExtent: number): void {
    if (!this.groundMesh) return;
    const groundSize = fullExtent * FLOOR_FADE_END_RATIO;
    this.groundMesh.scale.set(groundSize / 200, groundSize / 200, 1);
    this.groundMesh.position.set(center.x, 0, center.z);

    this._applyCheckerRepeat();

    // Keep the reflection mirror locked to the checker disc (same scale and
    // X/Z position; stays a hair below to avoid z-fighting).
    if (this.reflector) {
      this.reflector.mesh.scale.set(groundSize / 200, groundSize / 200, 1);
      this.reflector.mesh.position.set(center.x, -0.002, center.z);
    }

    this.dirty();
  }

  get groundSquareSize(): number { return this._groundSquareSize; }

  /** Keep checker squares at their scale-derived size as the ground grows. */
  private _applyCheckerRepeat(): void {
    if (!this.groundMesh) return;
    const TILES_PER_REPEAT = 8;  // tiles baked into the checker texture
    const metersPerRepeat = TILES_PER_REPEAT * this._groundSquareSize;
    const groundSize = this.groundMesh.scale.x * 200;
    const map = (this.groundMesh.material as MeshStandardMaterial).map;
    const repeat = groundSize / metersPerRepeat;
    map?.repeat.set(repeat, repeat);
  }

  _onSceneScaleChanged(s: SceneScaleSnapshot): void {
    const square = groundSquareSize(s);
    if (square !== this._groundSquareSize) {
      this._groundSquareSize = square;
      this._applyCheckerRepeat();
      this.dirty();
    }
    // An empty scene keeps the shadow fit loadModel gave it (15 m playground).
    if (!s.empty) this.v['_fitShadowCameraToScale'](s.center, s.maxDim);
  }

  _fitShadowCameraToScale(center: Vector3, maxDim: number): void {
    const fit = shadowCameraFor(maxDim, this._shadowFit);
    this.v['_shadowPadMax'] = fit.pad;
    this.v['dirLight'].position.set(
      center.x + 0.145 * fit.sunDist,
      center.y + 0.955 * fit.sunDist,
      center.z + -0.257 * fit.sunDist,
    );
    this.v['dirLight'].target.position.copy(center);
    this.v['dirLight'].target.updateMatrixWorld();
    const sc = this.v['dirLight'].shadow.camera;
    sc.left = -fit.pad;
    sc.right = fit.pad;
    sc.top = fit.pad;
    sc.bottom = -fit.pad;
    sc.near = fit.near;
    sc.far = fit.far;
    sc.updateProjectionMatrix();
    this.v['_shadowsDirty'] = true;
  }

  _queueGroundFit(): void {
    if (this._groundFitQueued) return;
    this._groundFitQueued = true;
    requestAnimationFrame(() => {
      this._groundFitQueued = false;
      this._fitGroundToContent();
    });
  }

  /** Layout edits can grow the floor. Model and empty-scene loads set its baseline size. */
  private _fitGroundToContent(): void {
    if (!this.groundMesh || !this.v['currentModel']) return;
    // NOT `Box3.setFromObject`: that counts BatchedMesh arenas by their raw
    // buffer bbox (see _computeContentBounds).
    const box = this.v['_computeContentBounds'](this.v['currentModel']);
    const center = new Vector3();
    let fullExtent: number;
    if (box.isEmpty()) {
      center.set(0, 0, 0);
      fullExtent = MIN_AUTHORING_GROUND_EXTENT;
    } else {
      const size = new Vector3();
      box.getCenter(center);
      box.getSize(size);
      fullExtent = Math.max(size.x, size.z, MIN_AUTHORING_GROUND_EXTENT);
    }
    // Only apply when it would actually enlarge the disc (grow-only). Compare
    // against the live scale (groundSize = scale.x × 200) with a small epsilon
    // so floating-point equality doesn't churn the texture repeat each frame.
    const currentGroundSize = this.groundMesh.scale.x * 200;
    const desiredGroundSize = fullExtent * FLOOR_FADE_END_RATIO;
    if (desiredGroundSize <= currentGroundSize * 1.001) return;
    this.v['_updateGroundPlane'](center, fullExtent);
  }

  get groundEnabled(): boolean {
    return this.groundMesh ? this._groundUserEnabled : false;
  }

  set groundEnabled(v: boolean) {
    if (!this.groundMesh) return;
    this._groundUserEnabled = v;
    this.v['_syncGroundVisibility']();
  }

  get groundVisible(): boolean {
    return this.groundMesh?.visible ?? false;
  }

  /** World bounds for the camera far plane, or null when no environment is drawn. */
  environmentBounds: Sphere | null = null;

  /** Fixtures survive model clears and skip toon and wireframe. The owner handles disposal. */
  addSceneFixture(obj: Object3D): void {
    this.v.scene.add(obj);
    this.v['sceneFixtures'].add(obj);
    this.v.markRenderDirty();
  }

  removeSceneFixture(obj: Object3D): void {
    if (!this.v['sceneFixtures'].delete(obj)) return;
    this.v.scene.remove(obj);
    this.v.markRenderDirty();
  }

  /** A null override restores the default sky. */
  setEnvironmentHdrOverride(url: string | null): Promise<void> {
    return this.v['_visualSettings'].setEnvironmentHdrOverride(url);
  }

  /**
   * plan-792: an environment scene is selected → load its builder (the on-demand feature
   * `environment-scene`, plugins 10). Nothing else happens here: once active, the builder follows
   * the persisted setting itself. `'none'` never loads code.
   */
  syncEnvironmentScene(id: string): void {
    if (!id || id === ENVIRONMENT_NONE) return;
    const features = this.v.features;
    if (!features.isDeclared(ENVIRONMENT_SCENE_FEATURE)) return;
    features.ensure(ENVIRONMENT_SCENE_FEATURE, ENVIRONMENT_SCENE_TRIGGER).catch(() => { /* status row + Problems entry by the loader */ });
  }

  suppressGround(owner: string, on: boolean): void {
    if (on) this._groundSuppressors.add(owner);
    else this._groundSuppressors.delete(owner);
    this.v['_syncGroundVisibility']();
  }

  _syncGroundVisibility(): void {
    this.refreshQuality();
  }

  private get reflector() { return this.v['_groundReflector']; }
  private strength?: number;
  private blur?: number;
  private applyGround(material: boolean): void {
    const suppressed = this._groundSuppressors.size > 0;
    let changed = false;
    if (this.groundMesh) {
      const v = this._groundUserEnabled && !suppressed;
      if (this.groundMesh.visible !== v) { this.groundMesh.visible = v; changed = true; }
    }
    const mirror = this.reflector;
    if (mirror) {
      const visible = material && !suppressed && !this._editorReflectionSuppressed;
      if (mirror.mesh.visible !== visible) { mirror.mesh.visible = visible; changed = true; }
      if (material && this.strength !== this._reflectionStrength) {
        mirror.setStrength(this._reflectionStrength);
        this.strength = this._reflectionStrength;
        changed = true;
      }
      if (material && this.blur !== this._reflectionBlur) {
        mirror.setBlur(this._reflectionBlur);
        this.blur = this._reflectionBlur;
        changed = true;
      }
    }
    this.applyReflectionBlend(material);
    if (changed) this.dirty();
  }

  get groundBrightness(): number {
    return this._groundBrightness;
  }

  set groundBrightness(v: number) {
    v = Math.max(0, Math.min(2, v));
    if (this._groundBrightness === v) return;
    this._groundBrightness = v;
    this.applyGroundTint();
  }

  get groundColor(): string {
    return '#' + this.v['_groundColor'].getHexString();
  }

  set groundColor(hex: string) {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
    const next = new Color(hex);
    if (this.v['_groundColor'].equals(next)) return;
    this.v['_groundColor'].copy(next);
    this.applyGroundTint();
  }

  private applyGroundTint(): void {
    if (!this.groundMesh) return;
    const mat = this.groundMesh.material as MeshStandardMaterial;
    if (!mat.color) return;
    mat.color
      .copy(this.v['_groundColor'])
      .multiplyScalar(this._groundBrightness);
    this.dirty();
  }

  get backgroundBrightness(): number {
    return this._backgroundBrightness;
  }

  set backgroundBrightness(v: number) {
    v = Math.max(0, Math.min(2, v));
    if (this._backgroundBrightness === v) return;
    this._backgroundBrightness = v;
    const bg = this.v.scene.background;
    if (bg && (bg as Color).isColor) {
      (bg as Color).setScalar(Math.min(1, BG_BASE_SCALAR * v));
      this.dirty();
    }
  }

  get checkerContrast(): number {
    return this._checkerContrast;
  }

  set checkerContrast(v: number) {
    v = Math.max(0, Math.min(2, v));
    if (this._checkerContrast === v) return;
    this._checkerContrast = v;
    if (!this.groundMesh || !this._checkerCanvas) return;
    drawCheckerPattern(this._checkerCanvas, v);
    const mat = this.groundMesh.material as MeshStandardMaterial;
    if (mat.map) {
      (mat.map as CanvasTexture).needsUpdate = true;
      this.dirty();
    }
  }

  get reflectionEnabled(): boolean {
    return this._reflectionEnabled;
  }

  set reflectionEnabled(v: boolean) {
    if (this._reflectionEnabled === v) return;
    // Remembered even before a mirror exists: on the WebGPURenderer paths the
    // TSL mirror arrives after the settings were applied (plan-763).
    this._reflectionEnabled = v;
    this._syncGroundVisibility();
  }

  _installGroundReflector(reflector: GroundReflector): void {
    const mesh = reflector.mesh;
    mesh.position.y = -0.002; // a hair below the checker to avoid z-fighting
    mesh.userData._rvGroundReflector = true;
    if (this.groundMesh) {
      mesh.scale.copy(this.groundMesh.scale);
      mesh.position.set(this.groundMesh.position.x, -0.002, this.groundMesh.position.z);
    }
    this.v.scene.add(mesh);
    this.v['sceneFixtures'].add(mesh);
    this.v['_groundReflector'] = reflector;
    this.strength = this.blur = undefined;
    this._syncGroundVisibility();
  }

  _ensureGroundReflectorTsl(): void {
    if (this.reflector || !this.v.isWebGPU || !this.groundMesh) return;
    const tsl = getTslMaterials();
    if (!tsl) return;
    const info = this.v.renderer as unknown as { info: unknown };
    this.v['_installGroundReflector'](tsl.createGroundReflectorTsl(this.groundMesh, groundReflectorConstants(), {
      wrapPass: (run) => bookReflectionPass(info, run),
    }));
  }

  get reflectionStrength(): number {
    return this._reflectionStrength;
  }

  set reflectionStrength(v: number) {
    v = Math.max(0, Math.min(1, v));
    if (this._reflectionStrength === v) return;
    this._reflectionStrength = v;
    this._syncGroundVisibility();
  }

  get reflectionBlur(): number {
    return this._reflectionBlur;
  }

  set reflectionBlur(v: number) {
    v = Math.max(0, Math.min(1, v));
    if (this._reflectionBlur === v) return;
    this._reflectionBlur = v;
    this._syncGroundVisibility();
  }

  private applyReflectionBlend(material: boolean): void {
    if (!this.groundMesh) return;
    const mat = this.groundMesh.material as MeshStandardMaterial;
    const opacity = material ? Math.max(0.4, 1 - 0.6 * this._reflectionStrength) : 1;
    if (mat.opacity === opacity) return;
    mat.opacity = opacity;
    this.dirty();
  }

  get renderMode(): RenderMode { return this.v['_visualSettings'].lightingMode; }

  applyRenderModeToSubtree(root: Object3D): void {
    if (this.toon.isActive) this.toon.convert(root); // idempotent (rv-toon-materials.ts:606)
    this.v['_visualSettings'].recompileMaterials(root); // scoped material shader recompile
    this.dirty();
  }

  _applyToonForMode(mode: RenderMode): void {
    const wantToon = getRenderMode(mode).capabilities.toon;
    if (wantToon && !this.toon.isActive) this.toon.enable(this.v['currentModel']);
    else if (!wantToon && this.toon.isActive) this.toon.disable(this.v['currentModel']);
  }

  get wireframe(): boolean { return this._wireframeOn; }

  set wireframe(on: boolean) {
    if (this._wireframeOn === on) return;
    this._wireframeOn = on;
    this.v['_syncWireframe']();
    this.v.emit('wireframe-changed', { on });
  }

  get wireframeActive(): boolean { return this.v['_wireframeApplied']; }

  _syncWireframe(): void {
    const apply = this._wireframeOn && this.v.modes.activeMode === 'editor';
    if (apply === this.v['_wireframeApplied']) return;
    this.v['_wireframeApplied'] = apply;
    this.toon.setSuppressed(apply);
    // Hover / selection highlight the wires themselves instead of fill + edges.
    this.v.highlighter.setWireframeMode(apply);
    this.v.selectionManager.refreshHighlight();
    // ...and picking follows the wires, not the (undrawn) front surface.
    this.v.raycastManager?.setWirePickMode(apply);
    if (apply) this.entries.replace(WIRE, { reflection: false, ao: false });
    else this.entries.delete(WIRE);
    if (!apply && this.wireShadow) {
      this.v.shadowEnabled = true;
      this.wireShadow = false;
    }
    this.refreshQuality();
    this.v.markShadowsDirty();
    this.dirty();
  }

  _suppressWireframeShadows(): void {
    if (this.v.shadowEnabled) {
      this.wireShadow = true;
      this.v.shadowEnabled = false;
    }
  }

  private get toon() { return this.v['_toon']; }

  get toonBands(): number { return this.toon.bands; }

  set toonBands(n: number) { this.toon.setGradient(n, this.toon.coolShadows); }

  get toonCoolShadows(): boolean { return this.toon.coolShadows; }

  set toonCoolShadows(v: boolean) { this.toon.setGradient(this.toon.bands, v); }

  get toonMetallic(): number { return this.toon.metallic; }

  set toonMetallic(v: number) { this.toon.setMetallic(v); }

  get toonMetallicColor(): string { return this.toon.metallicColorHex; }

  set toonMetallicColor(v: string) { this.toon.setMetallicColor(v); }

  get toonAlbedoMinBrightness(): number { return this.toon.albedoMinBrightness; }

  set toonAlbedoMinBrightness(v: number) {
    this.toon.setAlbedo(v, this.toon.albedoMaxBrightness, this.toon.albedoSaturation);
  }

  get toonAlbedoMaxBrightness(): number { return this.toon.albedoMaxBrightness; }

  set toonAlbedoMaxBrightness(v: number) {
    this.toon.setAlbedo(this.toon.albedoMinBrightness, v, this.toon.albedoSaturation);
  }

  get toonAlbedoSaturation(): number { return this.toon.albedoSaturation; }

  set toonAlbedoSaturation(v: number) {
    this.toon.setAlbedo(this.toon.albedoMinBrightness, this.toon.albedoMaxBrightness, v);
  }

  get toonOutlineAmount(): number { return this.toon.outlineAmount; }

  set toonOutlineAmount(v: number) {
    this.toon.setOutline(v, this.toon.outlineThickness, this.toon.outlineThreshold, this.toon.outlineColorHex);
  }

  get toonOutlineThickness(): number { return this.toon.outlineThickness; }

  set toonOutlineThickness(v: number) {
    this.toon.setOutline(this.toon.outlineAmount, v, this.toon.outlineThreshold, this.toon.outlineColorHex);
  }

  get toonOutlineThreshold(): number { return this.toon.outlineThreshold; }

  set toonOutlineThreshold(v: number) {
    this.toon.setOutline(this.toon.outlineAmount, this.toon.outlineThickness, v, this.toon.outlineColorHex);
  }

  get toonOutlineDistance(): number { return this.toon.outlineDistance; }

  set toonOutlineDistance(v: number) {
    this.toon.setOutline(
      this.toon.outlineAmount,
      this.toon.outlineThickness,
      this.toon.outlineThreshold,
      this.toon.outlineColorHex,
      v,
    );
  }

  get toonOutlineSupersample(): boolean { return this.toon.outlineSupersample; }

  set toonOutlineSupersample(v: boolean) { this.toon.setSupersample(v); }

  get toonOutlineColor(): string { return this.toon.outlineColorHex; }

  set toonOutlineColor(v: string) {
    this.toon.setOutline(this.toon.outlineAmount, this.toon.outlineThickness, this.toon.outlineThreshold, v);
  }

  applyVisualSettings(requestedSettings: import('../hmi/visual-settings-store').VisualSettings): void {
    this.batch(() => this.applySettings(requestedSettings));
  }

  private applySettings(requestedSettings: import('../hmi/visual-settings-store').VisualSettings): void {
    // plan-762 F3: the registry gate for a load-time / URL / preset mode. A
    // gated mode the viewer cannot offer renders as the default mode (and is
    // either corrected in the store or left pending for its backend).
    const v = this.v;
    const effectiveMode = v['_resolveLoadRenderMode'](requestedSettings.renderMode);
    const s = effectiveMode === requestedSettings.renderMode
      ? requestedSettings
      : { ...requestedSettings, renderMode: effectiveMode };
    const ms = s.modeSettings[s.renderMode];
    // Capability gating — features the active render mode doesn't support are
    // forced off so the first frame (e.g. in 'simple') is already minimal.
    const caps = getRenderMode(s.renderMode).capabilities;

    // 1. Direct properties
    v.toneMappingExposure = ms.toneMappingExposure;
    v.ambientColor = ms.ambientColor;
    v.dirLightColor = ms.dirLightColor;
    v.dirLightIntensity = ms.dirLightIntensity;
    v.shadowIntensity = ms.shadowIntensity;
    v.shadowRadius = s.shadowRadius ?? 2;

    // 2. Shadow map size (before enabling shadows)
    v.shadowMapSize = s.shadowMapSize ?? 1024;

    // 3. DirLight on/off (before shadows, since shadowEnabled checks dirLight.parent)
    v.dirLightEnabled = caps.directionalLight && ms.dirLightEnabled;

    // 4. Shadows
    v.shadowEnabled = caps.shadows && ms.shadowEnabled;

    // 5. Tone mapping + render mode (sets lighting/environment via the manager)
    v.toneMapping = ms.toneMapping;
    // Seed unlit-reflection config so the imminent lightingMode switch's
    // applyLightingMode assigns scene.environment when Unlit + reflections on.
    v['_visualSettings'].configureUnlitReflections(
      s.envReflectionsEnabled ?? false,
      s.envReflectionsIntensity ?? 0.3,
    );
    v['_visualSettings'].lightingMode = s.renderMode;

    // 5b. Toon (cel) params. Configure gradient + metallic + outline first,
    //     then enter/leave toon so `enable` builds with the right values.
    v['_toon'].setGradient(s.toonBands, s.toonCoolShadows);
    v['_toon'].setMetallic(s.toonMetallic);
    v['_toon'].setMetallicColor(s.toonMetallicColor);
    v['_toon'].setAlbedo(
      s.toonAlbedoMinBrightness,
      s.toonAlbedoMaxBrightness,
      s.toonAlbedoSaturation,
    );
    v['_toon'].setOutline(
      s.toonOutlineAmount,
      s.toonOutlineThickness,
      s.toonOutlineThreshold,
      s.toonOutlineColor,
      s.toonOutlineDistance,
    );
    v['_toon'].setSupersample(s.toonOutlineSupersample);
    v['_applyToonForMode'](s.renderMode);
    v.emit('render-mode-changed', { mode: s.renderMode });

    // 6. Light intensity (depends on render mode being set)
    v.lightIntensity = ms.lightIntensity;

    // 7. Camera
    v.fov = s.fov;
    v.projection = s.projection;

    // 7b. Render resolution (plan-591 F2/F11). `maxDpr` used to be missing from
    //     this batch, so a preset switch left the resolution at whatever the
    //     previous one had set — only the boot path and the Visual tab's slider
    //     ever applied it, and "Max Quality" would have stayed soft. The
    //     renderer's pixel ratio is also the one input of the composer's
    //     buffers, and a composer that already exists keeps its own ratio: so
    //     the post manager has to follow, or the beauty pass turns sharp while
    //     the AO/bloom buffers stay coarse. `syncPixelRatio` creates no
    //     composer and is a no-op on WebGPU (which never has one).
    v.maxDpr = s.maxDpr ?? 1.5;
    v['_postProcessing'].syncPixelRatio();

    // 8. SSAO — only when the mode supports it
    v.aoMode = caps.ambientOcclusion ? (s.aoMode ?? 'gtao') : 'off';
    v.ssaoIntensity = s.ssaoIntensity ?? 1.0;
    v.ssaoRadius = s.ssaoRadius ?? 0.15;

    // 9. Bloom — only when the mode supports it
    v.bloomEnabled = caps.bloom ? (s.bloomEnabled ?? true) : false;
    v.bloomIntensity = s.bloomIntensity ?? 0.2;
    v.bloomThreshold = s.bloomThreshold ?? 0.85;
    v.bloomRadius = s.bloomRadius ?? 0.4;

    // 10. Ground / Floor
    v.groundEnabled = s.groundEnabled ?? true;
    // Apply color BEFORE brightness so the brightness setter's combine math
    // sees the user's chosen base color instead of recomputing twice.
    v.groundColor = s.groundColor ?? '#ffffff';
    v.groundBrightness = s.groundBrightness ?? 1.0;
    v.backgroundBrightness = s.backgroundBrightness ?? 1.0;
    v.checkerContrast = s.checkerContrast ?? 1.0;
    // Strength/blur before enabled so the checker blend + mirror are configured
    // once with the right values when reflection is switched on.
    v.reflectionStrength = s.reflectionStrength ?? 0.8;
    v.reflectionBlur = s.reflectionBlur ?? 1.0;
    // Reflection only in modes that support it (off in toon).
    v.reflectionEnabled = caps.reflection ? (s.reflectionEnabled ?? false) : false;

    // 10b. Environment scene (plan-792) — only asks for the builder; see syncEnvironmentScene.
    this.syncEnvironmentScene(s.environment ?? ENVIRONMENT_NONE);

    // 11. Navigation sensitivity (OrbitControls)
    if (v.controls) {
      applyNavigationSettingsToControls(v.controls, s);
    }
    // Mouse-wheel zoom anchor: cursor (default) or canvas centre; orbit / pan
    // anchor: controls.target (default) or the surface point under the cursor.
    if (v.navController) {
      v.navController.wheelZoomToCursor = s.wheelZoomToCursor ?? true;
      v.navController.navigateAroundCursorPoint = s.navigateAroundCursorPoint ?? false;
    }

    // 12. Drive axis gizmo overlay (plan-249)
    v.showDriveAxisGizmo = s.showDriveAxisGizmo ?? true;

    // 13. Render frame-rate limit (plan-568) — not a preset field, so a preset
    //     switch re-applies the user's stored value unchanged.
    v.fpsCap = s.fpsCap ?? 0;
  }

  get fpsCap(): FpsCap { return this._fpsCap; }

  set fpsCap(cap: FpsCap) {
    const v: FpsCap = isFpsCap(cap) ? cap : 0;
    this._fpsCap = v;
    this.v.loop.minFrameInterval = fpsCapToFrameInterval(v);
    this.refreshQuality();
  }
}
