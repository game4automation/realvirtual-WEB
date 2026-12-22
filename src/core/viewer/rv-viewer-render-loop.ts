// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { type Scene, type PerspectiveCamera, type OrthographicCamera, type WebGLRenderer, type Color, Vector2, type Object3D, type Mesh, type Camera, type Plane } from 'three';
import type { RenderStrategy, ViewportRect } from '../engine/rv-render-strategy';
import type { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import type { Pass } from 'three/addons/postprocessing/Pass.js';
import { resetFrameStats, addDelta, finalizeFrameStats, drawCallsOf, instrumentComposerPasses, instrumentShadowMap, withActiveBucket, setActiveFrameStats, type RenderInfoLike, type ShadowMapLike } from '../engine/rv-frame-stats';
import { timeScaledDampingFactor } from '../rv-camera-manager';
import { debug } from '../engine/rv-debug';
import { invariantsOnRenderedFrame } from '../engine/rv-invariants';
import type { RVDrive } from '../engine/rv-drive';
import { ISOLATE_FOCUS_LAYER, disableOverlayLayers, setOverlayLayersOnly } from '../engine/rv-group-registry';
import type { RVViewer } from '../rv-viewer';
import { callPlugin } from './rv-viewer-plugin-host';
import { runRenderIdleHook } from '../rv-render-idle-hooks';

export class RenderLoopController {
  private readonly _beforeFrameCallbacks: Array<(dtSeconds: number, nowMs: number) => void> = [];
  private _auxMatricesFresh = false;
  private fpsFrameCount = 0;
  private fpsAccumTime = 0;
  private rendererInfoFrameCount = 0;
  private _lastGeoCount = 0;
  private _lastTexCount = 0;
  private lastHoveredDrive: RVDrive | null = null;
  private lastEmittedContentNode: Object3D | null = null;
  private lastEmittedHoverNode: import('three').Object3D | null = null;
  private lastHoverClientX = 0;
  private lastHoverClientY = 0;
  private _strategyShadowDone = false;
  private _strategyFrame = false;
  private _dprBeforeStrategy: number | null = null;
  private _sizeBeforeStrategy: Vector2 | null = null;
  private readonly _strategySize = new Vector2();
  private _renderFailStreak = 0;
  private _matrixStep = 0;
  private static readonly _NO_CLIPPING_PLANES: Plane[] = [];
  constructor(private readonly v: RVViewer) {}
  pauseRendering(): void {
    this.v['_renderBackends'].pauseRendering();
    this.v['_syncCanvasVisibility']();
  }
  resumeRendering(): void {
    this.v['_renderBackends'].resumeRendering();
    this.v['_syncCanvasVisibility']();
    this.v['_renderDirty'] = true;
  }
  holdRendering(reason: string): () => void {
    const token = Symbol(reason);
    this.v['_renderHolds'].add(token);
    return () => {
      if (this.v['_renderHolds'].delete(token) && this.v['_renderHolds'].size === 0) {
        this.v['_renderDirty'] = true;
      }
    };
  }
  markShadowsDirty(): void {
    this.v['_shadowsDirty'] = true;
    this.v['_renderDirty'] = true;
  }
  markRenderDirty(): void {
    this.v['_renderDirty'] = true;
  }
  setRenderStrategy(strategy: RenderStrategy | null): boolean {
    const v = this.v;
    v['_visualSettingsController']?.quality?.assertIdle();
    if (strategy === v['_renderStrategy']) return true;
    if (!strategy) {
      v['_removeRenderStrategy']();
      return true;
    }
    if (v['_renderStrategy']) return false;
    v['_renderStrategy'] = strategy;
    if (strategy.canvasSize) this._sizeBeforeStrategy = (v.renderer as unknown as WebGLRenderer).getSize(new Vector2());
    v['_applyStrategyPixelRatio'](strategy);
    // Resize also renders. Let the owner finish activation before that callback can fail.
    if (strategy.canvasSize) queueMicrotask(() => {
      if (v['_renderStrategy'] === strategy) v['resizeHandler']?.();
    });
    v['_renderDirty'] = true;
    v['_visualSettingsController']?.syncStrategy();
    return true;
  }
  _applyStrategyPixelRatio(strategy: RenderStrategy): void {
    const size = strategy.canvasSize;
    if (size) this.v.renderer.setSize(size.width, size.height, false);
    const dpr = strategy.pixelRatio;
    if (dpr === undefined) return;
    const gl = this.v.renderer;
    const current = gl.getPixelRatio();
    if (current === dpr) {
      if (this._dprBeforeStrategy === null) this._dprBeforeStrategy = current;
      return;
    }
    this._dprBeforeStrategy = current;
    // setPixelRatio resizes the drawing buffer at the unchanged CSS size.
    gl.setPixelRatio(dpr);
  }
  _removeRenderStrategy(inRender = false): void {
    const v = this.v, gl = v.renderer;
    v['_renderStrategy'] = null;
    const dpr = this._dprBeforeStrategy;
    const size = this._sizeBeforeStrategy;
    this._sizeBeforeStrategy = null;
    this._dprBeforeStrategy = null;
    const dprChanged = dpr !== null && gl.getPixelRatio() !== dpr;
    if (dprChanged) gl.setPixelRatio(dpr!);
    if (size) gl.setSize(size.x, size.y, false);
    // The regular resize path re-sizes everything that follows the drawing buffer.
    v['_renderDirty'] = true;
    v['_visualSettingsController']?.syncStrategy();
    if ((!dprChanged && !size) || !v['resizeHandler']) return;
    if (inRender) queueMicrotask(() => v['resizeHandler']?.());
    else v['resizeHandler']();
  }
  get renderStrategy(): RenderStrategy | null { return this.v['_renderStrategy']; }
  get renderStrategyActive(): boolean {
    return this.v['_renderStrategy'] !== null && this.v['_renderStrategy'].active;
  }
  get pointerPickBlocked(): boolean {
    return this.v.renderStrategyActive;
  }
  get strategyFrame(): boolean {
    return this._strategyFrame;
  }
  renderAuxiliaryPass(fn: (renderer: WebGLRenderer, scene: Scene) => void): boolean {
    if (this.v['_capture'] || this.v.isWebGPU) return false;
    const renderer = this.v.renderer as unknown as WebGLRenderer;
    if (!renderer || typeof renderer.setRenderTarget !== 'function') return false;
    const scene = this.v.scene;
    const reflector = this.v['_groundReflector']?.mesh ?? null;
    const prevReflectorVisible = reflector ? reflector.visible : false;
    const prevClippingPlanes = renderer.clippingPlanes;
    const prevLocalClipping = renderer.localClippingEnabled;
    const xr = renderer.xr as { enabled: boolean } | undefined;
    const prevXr = xr ? xr.enabled : false;
    const prevMatrixAuto = scene.matrixWorldAutoUpdate;
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    try {
      // One walk per frame: only when the main pass did not do it this frame.
      if (!this._auxMatricesFresh) {
        scene.updateMatrixWorld();
        this._auxMatricesFresh = true;
      }
      if (reflector) reflector.visible = false;
      renderer.clippingPlanes = RenderLoopController._NO_CLIPPING_PLANES;
      if (xr) xr.enabled = false;
      scene.matrixWorldAutoUpdate = false;
      fn(renderer, scene);
    } finally {
      if (reflector) reflector.visible = prevReflectorVisible;
      renderer.clippingPlanes = prevClippingPlanes;
      renderer.localClippingEnabled = prevLocalClipping;
      if (xr) xr.enabled = prevXr;
      scene.matrixWorldAutoUpdate = prevMatrixAuto;
      renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAutoClear;
    }
    return true;
  }
  /** Both WebGL paths bind the real camera to the scene and the filtered clone to AO. */
  private renderComposer(info: RenderInfoLike, main: boolean): void {
    const post = this.v['_postProcessing'], camera = this.v.camera;
    const composer = post.composer!, scene = composer.passes[0] as RenderPass;
    if (scene) scene.camera = camera;
    const ao = post.syncAoCamera(camera);
    const n8 = post.n8aoPass as (Pass & { camera?: typeof camera }) | null;
    if (post.gtaoPass) post.gtaoPass.camera = ao;
    if (n8) n8.camera = ao;
    // The main toon prepass shares the AO mask and is counted in "other".
    if (main && this.v['_toon'].outlineActive) this.v['_toon'].renderPrepass(ao);
    instrumentComposerPasses(composer.passes, info, this.v['_frame'], [post.gtaoPass, n8]);
    composer.render();
  }

  _renderIsolateMode(): void {
    this.v['_postProcessing'].ensureIsolateOverlay();
    // Re-tag isolated subtrees so dynamically added descendants (spawned MUs,
    // gripper pickups, async-loaded geometry, etc.) inherit ISOLATE_FOCUS_LAYER
    // and render in pass 3 instead of being washed by the dim overlay.
    this.v.groups?.refreshIsolateLayer();
    this.v.autoFilters?.refreshIsolateLayer();
    const camera = this.v.camera;
    // Cast to WebGLRenderer for autoClear / clearDepth typings. The running
    // instance is actually three/webgpu Renderer in forceWebGL mode — see
    // Background.js in the three/webgpu source for the clear gate.
    const gl = this.v.renderer as unknown as WebGLRenderer;

    // Check if desaturation is requested by any active isolate caller.
    const desaturate =
      this.v.autoFilters?.dimDesaturate ||
      !!(this.v.groups as { dimDesaturate?: boolean } | null)?.dimDesaturate;

    // Restrict shadow map to focus-layer objects only so dimmed objects
    // don't cast shadows onto the ground plane.
    const savedShadowLayers = this.v['dirLight'].shadow.camera.layers.mask;
    this.v['dirLight'].shadow.camera.layers.set(ISOLATE_FOCUS_LAYER);

    // Per-pass accounting (rv-frame-stats.ts): the dim backdrop (pass 1) is
    // `scene`, the overlay quad + focus + overlay-layers passes are `post`.
    // The composer passes are wrapped when the backdrop goes through the
    // composer, so pass 1 is measured as a delta around the whole branch and
    // the wrapped passes' own deltas are undone by that delta being the sum.
    const frameInfo = this.v.renderer.info as unknown as RenderInfoLike;
    const frame = this.v['_frame'];
    const isoC0 = drawCallsOf(frameInfo), isoT0 = frameInfo.render.triangles;

    // ── Pass 1: Dim backdrop ──
    // enableAll + disable focus = "everything but focus", mutation-safe for
    // dynamically spawned nodes (MUs, tank fills, pipe-flow rings) which
    // default to layer 0 only. Also exclude overlay layers (highlight wires
    // and measurement markers/labels) so they don't render dim here — both
    // are re-rendered crisply in pass 4 above the AO/composer output.
    // Excluding MEASUREMENT_LAYER also prevents the label sprite from
    // contaminating the GTAO/N8AO depth sample → halo artifacts.
    camera.layers.enableAll();
    camera.layers.disable(ISOLATE_FOCUS_LAYER);
    disableOverlayLayers(camera);

    if (desaturate && this.v.isWebGPU) {
      // TSL desaturation blit (plan-271 Phase 3): the classic path's raw
      // ShaderMaterial below cannot run under WebGPURenderer — the shared
      // Rec601 saturation node grades the backdrop instead. Same three-step
      // dance: render backdrop to RT, blit desaturated, focus group on top.
      const blit = this.v['_postProcessing'].ensureDesatBlitTsl();
      if (blit) {
        blit.setSize(gl.domElement.width, gl.domElement.height);

        // Remove environment map during backdrop render (see WebGL branch).
        const savedEnv = this.v.scene.environment;
        this.v.scene.environment = null;

        // Custom-shim Renderer types setRenderTarget(target: unknown) — no
        // WebGLRenderTarget cast needed for the WebGPU RenderTarget.
        this.v.renderer.setRenderTarget(blit.renderTarget);
        gl.clear(true, true, false);
        gl.render(this.v.scene, camera);
        this.v.renderer.setRenderTarget(null);

        this.v.scene.environment = savedEnv;

        // saturation=0 → full grayscale (parity with the WebGL blit).
        blit.saturation.value = 0.0;
        gl.clear(true, true, false);
        blit.blit(this.v.renderer);
      } else {
        // TSL module pre-warm failed — dim backdrop without desaturation.
        gl.render(this.v.scene, camera);
      }
    } else if (desaturate) {
      // Render backdrop to offscreen RT, then blit desaturated to screen.
      this.v['_postProcessing'].ensureDesatPass();
      const rt = this.v['_postProcessing'].desatRT!;
      const w = gl.domElement.width;
      const h = gl.domElement.height;
      if (rt.width !== w || rt.height !== h) rt.setSize(w, h);

      // Remove environment map during backdrop render so metallic surfaces
      // don't show specular reflections (they'd appear as bright white spots
      // even after desaturation). Restored before Pass 3 (focus group).
      const savedEnv = this.v.scene.environment;
      this.v.scene.environment = null;

      // Render the full-color backdrop (everything except focus layer) into the RT.
      gl.setRenderTarget(rt);
      gl.clear(true, true, false);
      gl.render(this.v.scene, camera);
      gl.setRenderTarget(null);

      // Restore environment map for the focus group render (Pass 3).
      this.v.scene.environment = savedEnv;

      // Blit the RT to the default framebuffer through a desaturation shader.
      // saturation=0 → full grayscale; the focus group (Pass 3) renders in
      // full color on top afterwards.
      const desatMat = this.v['_postProcessing'].desatMat!;
      desatMat.uniforms.tDiffuse.value = rt.texture;
      desatMat.uniforms.saturation.value = 0.0;
      gl.clear(true, true, false);
      gl.render(this.v['_postProcessing'].desatScene!, this.v['_postProcessing'].desatCam!);
    } else if (this.v['_useComposer']) {
      // AO clone excludes NO_AO_LAYER (mirrors pass-1's reduced mask); RenderPass
      // keeps the real camera so NO_AO UI still draws in the dim backdrop.
      this.renderComposer(frameInfo, false);
    } else {
      gl.render(this.v.scene, camera);
    }
    // Pass 1 done. In the composer branch the wrapped passes already booked
    // their share (scene / ao / outline / post); in the direct branches the
    // whole delta is the scene render.
    if (!this.v['_useComposer'] || desaturate) addDelta(frame.scene, frameInfo, isoC0, isoT0);
    const isoC1 = drawCallsOf(frameInfo), isoT1 = frameInfo.render.triangles;

    // CRITICAL: three/webgpu Background.js:44 sets `forceClear = true` when
    // `scene.background` is a Color, which BYPASSES `autoClear` and wipes
    // the framebuffer on every render call. For the remaining passes we
    // must disable both autoClear AND temporarily null the scene background,
    // then restore both afterwards.
    gl.autoClear = false;
    const savedBackground = this.v.scene.background;
    this.v.scene.background = null;
    // Sync overlay tint to the scene background color (Color → use as-is,
    // Texture/CubeTexture/null → fall back to the renderer clear color so
    // the fade still matches the visible sky).
    const overlayMat = this.v['_postProcessing'].isolateOverlayMat;
    if (overlayMat) {
      const dimColor = this.v.autoFilters?.isIsolateActive ? null : this.v.groups?.dimColor ?? null;
      if (dimColor !== null) {
        overlayMat.color.setHex(dimColor);
      } else if (savedBackground && (savedBackground as Color).isColor) {
        overlayMat.color.copy(savedBackground as Color);
      } else {
        gl.getClearColor(overlayMat.color);
      }
      // Allow the active isolate caller to override the dim-opacity.
      // autoFilters takes precedence over groups; both fall back to the default 0.9.
      const override =
        this.v.autoFilters?.dimOpacity ??
        (this.v.groups as { dimOpacity?: number | null } | null)?.dimOpacity ??
        null;
      overlayMat.opacity = override ?? 0.9;
    }
    try {
      // ── Pass 2: Semi-transparent fullscreen overlay ──
      // Direct render — do NOT route through composer, the composer already
      // wrote its final color to the default framebuffer.
      gl.clearDepth();
      gl.render(this.v['_postProcessing'].isolateOverlayScene!, this.v['_postProcessing'].isolateOverlayCam!);

      // ── Pass 3: Focus group on top ──
      gl.clearDepth();
      camera.layers.set(ISOLATE_FOCUS_LAYER);
      gl.render(this.v.scene, camera);

      // ── Pass 4: Overlays on top of everything ──
      // Hover/select wireframes (HIGHLIGHT_OVERLAY_LAYER) and measurement
      // markers/lines/labels (MEASUREMENT_LAYER) — both have depthTest:false
      // and renderOrder>=11. Combined into a single overlay pass: the depth
      // clear keeps them visible regardless of pass-3 z-state, and rendering
      // here (after composer/desat) ensures AO never sees their depth and
      // never darkens their color.
      gl.clearDepth();
      setOverlayLayersOnly(camera);
      gl.render(this.v.scene, camera);
    } finally {
      this.v.scene.background = savedBackground;
      this.v['dirLight'].shadow.camera.layers.mask = savedShadowLayers;
      addDelta(frame.post, frameInfo, isoC1, isoT1);
    }
  }
  onBeforeFrame(callback: (dtSeconds: number, nowMs: number) => void): () => void {
    this._beforeFrameCallbacks.push(callback);
    return () => {
      const index = this._beforeFrameCallbacks.indexOf(callback);
      if (index >= 0) this._beforeFrameCallbacks.splice(index, 1);
    };
  }
  _hasStaticCaster(): boolean {
    return (this.v['_lastLoadResult']?.bakedAsset?.chunks.length ?? 0) > 0;
  }
  _fitShadowToView(): void {
    if (!this.v['dirLight'].parent || !this.v.renderer.shadowMap.enabled) return;

    if (this.v['_hasStaticCaster']()) {
      // Full-scene mode: shadow camera was set up once in loadModel and
      // never needs to move. Don't touch `dirLight.target` here — doing so
      // would shift the shadow frustum when the orbit target moves, and
      // the shadow map would need a rebuild on every pan. Just flag the
      // map dirty (the caller only invokes us when _shadowsDirty was set,
      // i.e. on load / drive movement / MU spawn / shadow toggle).
      (this.v.renderer.shadowMap as unknown as { needsUpdate: boolean }).needsUpdate = true;
      return;
    }

    // Legacy tight-fit path: clip to the visible area at orbit distance
    const cam = this.v['_activeCamera'];
    const target = this.v.controls.target;
    const dist = cam.position.distanceTo(target);
    let visibleRadius: number;
    if ((cam as PerspectiveCamera).isPerspectiveCamera) {
      const fov = (cam as PerspectiveCamera).fov * Math.PI / 180;
      const halfH = dist * Math.tan(fov / 2);
      const aspect = (cam as PerspectiveCamera).aspect;
      visibleRadius = Math.sqrt(halfH * halfH + (halfH * aspect) * (halfH * aspect));
    } else {
      const oc = cam as OrthographicCamera;
      visibleRadius = Math.sqrt(
        Math.max(Math.abs(oc.left), Math.abs(oc.right)) ** 2 +
        Math.max(Math.abs(oc.top), Math.abs(oc.bottom)) ** 2,
      );
    }
    const pad = Math.min(visibleRadius * 1.3, this.v['_shadowPadMax']);

    const sc = this.v['dirLight'].shadow.camera;
    sc.left = -pad;
    sc.right = pad;
    sc.top = pad;
    sc.bottom = -pad;

    // Re-center shadow camera target on orbit target
    this.v['dirLight'].target.position.copy(target);
    this.v['dirLight'].target.updateMatrixWorld();
    sc.updateProjectionMatrix();

    // Force shadow map re-render
    (this.v.renderer.shadowMap as unknown as { needsUpdate: boolean }).needsUpdate = true;
  }
  _renderOverlayLayers(camera: Camera = this.v.camera): void {
    const gl = this.v.renderer as unknown as WebGLRenderer;
    const prevAutoClear = gl.autoClear;
    const prevLayerMask = camera.layers.mask;
    gl.autoClear = false;
    const savedBg = this.v.scene.background;
    this.v.scene.background = null;
    try {
      setOverlayLayersOnly(camera);
      gl.clearDepth();
      gl.render(this.v.scene, camera);
    } finally {
      this.v.scene.background = savedBg;
      camera.layers.mask = prevLayerMask;
      gl.autoClear = prevAutoClear;
    }
  }
  _renderStrategyViewport(rect: Readonly<ViewportRect>, camera: Camera): void {
    const gl = this.v.renderer as unknown as WebGLRenderer;
    gl.setViewport(rect.x, rect.y, rect.w, rect.h);
    gl.setScissor(rect.x, rect.y, rect.w, rect.h);
    gl.setScissorTest(true);
    // Shadows once per frame: only the first view of the frame may update the map.
    if (this._strategyShadowDone) (gl.shadowMap as unknown as { needsUpdate: boolean }).needsUpdate = false;
    const prevMask = camera.layers.mask;
    disableOverlayLayers(camera);
    try {
      gl.render(this.v.scene, camera);
    } finally {
      camera.layers.mask = prevMask;
      this._strategyShadowDone = true;
    }
    this.v['_renderOverlayLayers'](camera);
  }
  _renderWithStrategy(strategy: RenderStrategy, frameDt: number): boolean {
    const gl = this.v.renderer as unknown as WebGLRenderer;
    gl.getSize(this._strategySize);
    // The render-resolution setting may have changed the DPR meanwhile — the strategy's wins.
    if ((strategy.pixelRatio !== undefined && gl.getPixelRatio() !== strategy.pixelRatio)
      || (strategy.canvasSize && (this._strategySize.x !== strategy.canvasSize.width
        || this._strategySize.y !== strategy.canvasSize.height))) {
      this.v['_applyStrategyPixelRatio'](strategy);
      gl.getSize(this._strategySize);
    }
    let ctx = this.v['_strategyContext'];
    if (!ctx) {
      ctx = {
        renderer: gl,
        scene: this.v.scene,
        monoCamera: this.v.camera,
        canvasWidth: 0,
        canvasHeight: 0,
        frameDt: 0,
        renderViewport: (rect, camera) => this.v['_renderStrategyViewport'](rect, camera),
        renderOverlayLayers: (camera) => this.v['_renderOverlayLayers'](camera),
      };
      this.v['_strategyContext'] = ctx;
    }
    ctx.renderer = gl;
    ctx.scene = this.v.scene;
    ctx.monoCamera = this.v.camera;
    ctx.canvasWidth = this._strategySize.x;
    ctx.canvasHeight = this._strategySize.y;
    ctx.frameDt = frameDt;
    this._strategyShadowDone = false;
    // The target the frame started on (the back buffer, or whatever the caller bound):
    // a strategy that binds its own target and throws must not leave it bound.
    const prevTarget = gl.getRenderTarget();
    const prevCubeFace = gl.getActiveCubeFace();
    const prevMipLevel = gl.getActiveMipmapLevel();
    let failure: unknown = null;
    let failed = false;
    try {
      strategy.renderFrame(ctx);
    } catch (err) {
      failed = true;
      failure = err;
    } finally {
      // Target first: setRenderTarget re-applies the stored viewport, which is reset right after.
      if (gl.getRenderTarget() !== prevTarget || gl.getActiveCubeFace() !== prevCubeFace
        || gl.getActiveMipmapLevel() !== prevMipLevel) {
        gl.setRenderTarget(prevTarget, prevCubeFace, prevMipLevel);
      }
      gl.setScissorTest(false);
      gl.setScissor(0, 0, this._strategySize.x, this._strategySize.y);
      gl.setViewport(0, 0, this._strategySize.x, this._strategySize.y);
    }
    if (!failed) return true;
    console.error('[RVViewer] render strategy failed — removed, rendering mono:', failure);
    if (this.v['_renderStrategy'] === strategy) this.v['_removeRenderStrategy'](true);
    try {
      // The mono frame: the plain path (the generic overlay pass follows in render()).
      // A throw here propagates to render()'s recovery — onFailed still runs exactly once.
      disableOverlayLayers(this.v.camera);
      this.v.renderer.render(this.v.scene, this.v.camera);
    } finally {
      try {
        strategy.onFailed(failure);
      } catch (err) {
        console.error('[RVViewer] render strategy onFailed threw:', err);
      }
    }
    return false;
  }
  _recoverFromRenderException(err: unknown): boolean {
    this._renderFailStreak++;
    const msg = String((err as Error | undefined)?.message ?? err);
    const isClippingUniformCrash = msg.includes('toArray is not a function');
    if (this._renderFailStreak <= 3 || this._renderFailStreak % 300 === 0) {
      console.error(
        `[RVViewer] render pass failed (streak ${this._renderFailStreak})`
        + (isClippingUniformCrash ? ' — clipping-uniform corruption, self-healing' : ''),
        err,
      );
    }
    // The frame aborted mid-pass: bound program / blend / depth state can be
    // stale. Reset three's GL state cache so the next frame starts clean.
    (this.v.renderer as unknown as WebGLRenderer).state?.reset?.();

    if (isClippingUniformCrash) {
      const strip = this._renderFailStreak >= 3;
      this.v.scene.traverse((o) => {
        const mat = (o as Mesh).material as
          | { clippingPlanes?: Plane[] | null; needsUpdate: boolean }
          | { clippingPlanes?: Plane[] | null; needsUpdate: boolean }[]
          | undefined;
        if (!mat) return;
        for (const m of Array.isArray(mat) ? mat : [mat]) {
          if (m.clippingPlanes && m.clippingPlanes.length > 0) {
            if (strip) m.clippingPlanes = null;
            m.needsUpdate = true; // rebuild program, re-wire the clipping uniform
          }
        }
      });
      // Aux gbuffer / outline / AO override materials mirror the planes.
      if (strip) this.v.setSectionClippingPlanes(null);
      return this._renderFailStreak <= 6; // a few healed retries, then give up
    }
    // Unknown crash: retry once (transient), then wait for the next
    // invalidation instead of burning a crash loop.
    return this._renderFailStreak <= 1;
  }
  _updateControlsTimeBased(frameDt: number): void {
    const c = this.v.controls;
    if (!c.enableDamping) { c.update(); return; }
    const base = c.dampingFactor;
    c.dampingFactor = timeScaledDampingFactor(base, frameDt);
    try { c.update(); } finally { c.dampingFactor = base; }
  }
  render(forCapture = false): void {
    // Render-pause / non-Three backend (plan-256): skip ALL Three GPU work and
    // the per-frame plugin `onRender` dispatch below. This is the render-loop
    // side of the backend switch — `fixedUpdate` (drives, sensors, logic) and
    // the WS signal-flush run in the SEPARATE `onFixedUpdate` loop callback and
    // are unaffected, so live HMI values keep updating over the Omniverse
    // stream. Also centrally neutralises the interactive 3D plugins.
    if (!this.v['_renderBackends'].shouldRenderThree()) return;
    // Shader pre-compile in flight: skip the frame, `_renderDirty` stays set so the
    // first frame after the compile draws.
    if (this.v['_compileRenderHold'] > 0) return;

    // Paused simulations have no fixed-step collision ticks. Keep idle work out
    // of XR/capture and cap-suppressed frames, which need their full frame budget.
    if (!forCapture && !this.v['_capture'] && !this.v.loop?.renderCapSuppressed
      && !(this.v.renderer as unknown as WebGLRenderer).xr?.isPresenting) {
      // Document timeline time is shared by all viewers within an animation frame.
      const frameStamp = typeof document === 'undefined' ? undefined : document.timeline?.currentTime;
      runRenderIdleHook(this.v, typeof frameStamp === 'number' ? frameStamp : undefined);
    }

    // A new frame: world matrices are stale until the main pass (or the first
    // auxiliary pass, see renderAuxiliaryPass) walks them.
    this._auxMatricesFresh = false;
    const heldAtFrameStart = this.v['_renderHolds'].size > 0 && !forCapture;
    if (this.v['statsReady'] && !heldAtFrameStart) this.v['performanceStats'].begin();
    // plan-537 F1: ONE source for the render-time clock. Live = wall clock;
    // during a video capture = the deterministic capture clock (sim time since
    // the capture began, advanced by exactly 1/fps per encoded frame).
    const capture = this.v['_capture'];
    let now: number;
    let frameDt: number;
    if (capture) {
      now = capture.clockSec;
      frameDt = capture.frameDt;
    } else {
      now = performance.now() / 1000;
      frameDt = this.v['lastRenderTime'] > 0 ? Math.min(now - this.v['lastRenderTime'], 0.1) : 0.016;
    }
    this.v['lastRenderTime'] = now;
    if (!heldAtFrameStart) this.v.ribbonEditorPreview.onRender(frameDt);

    // FPS counter (updated every 500ms)
    this.fpsFrameCount++;
    this.fpsAccumTime += frameDt;
    if (this.fpsAccumTime >= 0.5) {
      this.v.currentFps = Math.round(this.fpsFrameCount / this.fpsAccumTime);
      this.v.currentFrameTime = +(this.fpsAccumTime / this.fpsFrameCount * 1000).toFixed(1);
      this.fpsFrameCount = 0;
      this.fpsAccumTime = 0;
    }

    const nowMs = now * 1000;
    for (const plugin of this.v['_beforeFramePlugins']) {
      try { plugin.onBeforeFrame!(frameDt, nowMs); } catch (error) {
        console.error(`[RVViewer] Plugin '${plugin.id}' onBeforeFrame error:`, error);
      }
    }
    for (const callback of this._beforeFrameCallbacks) {
      try { callback(frameDt, nowMs); } catch (error) {
        console.error('[RVViewer] onBeforeFrame callback error:', error);
      }
    }
    // Input collection (display wall, flystick, preview cancellation) above
    // stays live. Everything below only prepares or draws the picture, including
    // editorArena.beforeFrame: it catches up against fresh matrices on release
    // (bake-picking 19). Offscreen thumbnails render independently of this path.
    if (this.v['_renderHolds'].size > 0 && !forCapture) {
      // Bake/picking 22: input hooks above run before refreshing a held frame.
      if (this._matrixStep !== this.v.fixedStepCount) {
        this.v.scene.updateMatrixWorld();
        this._matrixStep = this.v.fixedStepCount;
      }
      // A hook may have acquired the hold after frame accounting began.
      if (this.v['statsReady'] && !heldAtFrameStart) this.v['performanceStats'].end();
      return;
    }
    if (heldAtFrameStart) {
      // The last holder may also release from a before-frame hook.
      if (this.v['statsReady']) this.v['performanceStats'].begin();
      this.v.ribbonEditorPreview.onRender(frameDt);
    }
    if (capture) {
      // plan-537 F5b: the capture owns the camera — camera / projection
      // animations, follow, navigation inertia, damping and OrbitControls are
      // SUSPENDED (not re-timed) and resume where they were after the capture.
      // The scene-scale bounds tick runs on the capture clock with the
      // simulation counted as advancing (the capture steps it).
      this.v.sceneScale.tick(nowMs, true);
    } else {
      this.v['_cameraManager'].tickCameraAnimation(frameDt);
      // Camera animation keeps render dirty
      if (this.v['_cameraManager'].isCameraAnimating) this.v['_renderDirty'] = true;
      // plan-515: moving-content bounds while the simulation runs (throttled,
      // grow-only), then the accumulated wheel (one pick per frame) + dynamic
      // near/far, BEFORE the projection animation reads its endpoint matrices.
      this.v.sceneScale.tick(nowMs, this.v['_isSimulationAdvancing']());
      this.v.navController?.tick(nowMs);
      // Projection animation: lerps the active camera's projection matrix in
      // place, so the renderer needs to redraw every frame for the duration.
      this.v['_cameraManager'].tickProjectionAnimation(frameDt);
      if (this.v['_cameraManager'].isProjectionAnimating) this.v['_renderDirty'] = true;
      // Follow / Sit-On tracking — MUST run before controls.update() so the
      // carried orbit target / camera pose isn't overwritten (sets _renderDirty
      // while a mode is active).
      this.v['_cameraManager'].tickFollow(frameDt);
      // Damping: keep rendering for the decay window after last user input
      // (seconds of render time, plan-568 — independent of the frame rate).
      if (this.v['_dampingSecondsRemaining'] > 0) {
        this.v['_dampingSecondsRemaining'] -= frameDt;
        this.v['_renderDirty'] = true;
      }
      if (this.v.controls.enabled) this.v['_updateControlsTimeBased'](frameDt);
    }
    // Highlight tracked mode needs rendering when overlays move; a running
    // ping/flash pulse animates opacities and needs per-frame renders too.
    // Aux emphasis pairs are always tracked (planner ghost follows cursor).
    if (
      this.v.highlighter.isActive
      || this.v.highlighter.isSelectionActive
      || this.v.highlighter.isPingActive
      || this.v.highlighter.isAuxActive
      || this.v.highlighter.isFlashActive
    ) this.v['_renderDirty'] = true;
    // A pulsing OutlinePass outline (severity pulse / instruction status
    // outline) animates from the wall clock — it only advances when frames
    // render, so keep rendering while one is active.
    if (this.v.outlineManager.hasPulsingOutlines) this.v['_renderDirty'] = true;
    this.v.highlighter.update();
    // plan-529 SOL R2-1: WebLabel screen size / fade / toggle run HERE — in the
    // render path, after the camera update and before the render-dirty
    // evaluation — every frame, whether the simulation runs, is paused or the
    // editor is open. A change marks the frame dirty.
    // plan-537 F2c: during a capture the label screen size is relative to the
    // OUTPUT height (the canvas CSS height is the window's, not the video's).
    if (capture) {
      if (this.v.webLabelManager.update(this.v.camera, capture.labelReferenceHeight ?? capture.outputHeight)) this.v['_renderDirty'] = true;
    } else if (this.v.webLabelManager.tick()) this.v['_renderDirty'] = true;

    // A pending shadow-dirty flag MUST trigger a render, otherwise the
    // flag would be consumed below without the shadow map ever being
    // regenerated (shadowMap.render only runs inside renderer.render).
    if (this.v['_shadowsDirty']) this.v['_renderDirty'] = true;

    // XR sessions MUST render every frame — the compositor needs a submitted
    // frame each animation tick or the passthrough/scene will freeze.
    const glXR = (this.v.renderer as unknown as WebGLRenderer).xr;
    if (glXR?.isPresenting) this.v['_renderDirty'] = true;

    if (this.v['_wireframeApplied']) this.v['_suppressWireframeShadows']();

    if (!this.v['_renderDirty']) this.v['_visualSettingsController']?.syncStrategy();
    // Render-on-demand: skip expensive GPU render when scene is static
    const didMainRender = this.v['_renderDirty'];
    const isXRPresentingNow = (this.v.renderer as unknown as WebGLRenderer).xr?.isPresenting;
    const isolateActiveNow = this.v.groups?.isIsolateActive || this.v.autoFilters?.isIsolateActive;
    // Set by the TSL post branch: the pipeline composited the overlay layers
    // in-graph, so the post-plugin overlay pass below must NOT run. Under the
    // WebGPURenderer a `renderer.render()` after `RenderPipeline.render()`
    // goes through three's frame-buffer target and its output blit replaces
    // the finished frame with that target's stale content (grey screen).
    let overlayComposited = false;
    // plan-2215: a render strategy drew the frame (its overlay passes included).
    let strategyRendered = false;
    if (this.v['_renderDirty']) {
      // Shadow dirty flag handling lives INSIDE the render block so a
      // pending shadow update isn't silently cleared on a skipped frame.
      if (this.v['_shadowsDirty']) {
        this.v['_fitShadowToView']();
      }
      (this.v.renderer.shadowMap as unknown as { needsUpdate: boolean }).needsUpdate = this.v['_shadowsDirty'];
      this.v['_shadowsDirty'] = false;

      // Manually reset per-frame counters (autoReset was disabled during
      // renderer setup) so the per-pass deltas below (rv-frame-stats.ts)
      // measure THIS frame only.
      (this.v.renderer.info as unknown as { reset(): void }).reset();
      const frameInfo = this.v.renderer.info as unknown as RenderInfoLike;
      const frame = this.v['_frame'];
      resetFrameStats(frame);
      // The ground reflector's onBeforeRender books its mirror renders into
      // whichever frame is active here (it cannot reach the viewer).
      setActiveFrameStats(frame);
      // Idempotent (marker on the shadow-map object): the shadow pass is a
      // nested render — booked to `shadow`, taken out of the running pass.
      instrumentShadowMap((this.v.renderer as unknown as { shadowMap?: ShadowMapLike }).shadowMap, frameInfo, frame);
      // Save and restore camera layer mask / autoClear across the render
      // branch so an exception in any pass can't corrupt global renderer
      // state for subsequent frames. autoClear is WebGL-specific, so cast
      // for the getter/setter.
      const prevLayerMask = this.v.camera.layers.mask;
      const glForClearState = this.v.renderer as unknown as WebGLRenderer;
      const prevAutoClear = glForClearState.autoClear;
      let renderFailed = false;
      let retryRender = false;
      const prevSceneMatrixAuto = this.v.scene.matrixWorldAutoUpdate;
      let wireGround: Object3D | null = null;
      const timing = this.v.loop?.renderTiming?.beginMainPass(this.v);
      const __frameT0 = performance.now();
      try {
        if (typeof __RV_INTERNAL__ !== 'undefined' && __RV_INTERNAL__) {
          const ms = (globalThis as { __rvAdaptiveQualityTest?: { loadMs?: number } }).__rvAdaptiveQualityTest?.loadMs;
          if (ms !== undefined && Number.isFinite(ms) && ms > 0) {
            const start = performance.now();
            while (performance.now() - start < ms) { /* Synthetic main-pass load (plan-2791). */ }
          }
        }
        // ONE world-matrix walk per frame. `renderer.render` walks
        // `scene.updateMatrixWorld()` on every call — scene pass, AO gbuffer, both
        // reflector mirrors, shadow — and nothing moves between the passes of one
        // frame. On a large model that walk was the frame (profile 2026-09-17).
        this.v.scene.updateMatrixWorld();
        this._auxMatricesFresh = true;
        this.v.scene.matrixWorldAutoUpdate = false;
        // plan-766 §2.1 pre-frame seam: editor arenas sync instance matrices and
        // visibility against the fresh world matrices, once per frame, BEFORE the
        // first pass (plugin onRender runs after the main render — too late).
        this.v.editorArena?.beforeFrame();
        // Reconcile before hiding the floor for this pass. A quality change can update its visibility.
        const strategyActive = !!this.v['_renderStrategy']?.active;
        this.v['_visualSettingsController']?.syncStrategy(strategyActive);
        // Wireframe view: line material on for exactly this frame's passes (the
        // overlay pass below runs after the restore, with its own materials).
        // The floor is hidden for the same passes — per frame, so the persisted
        // ground setting (`groundEnabled`) never sees the wireframe view.
        wireGround = this.v['_wireframeApplied'] && this.v['_groundMesh']?.visible ? this.v['_groundMesh'] : null;
        if (wireGround) wireGround.visible = false;
        // plan-766 F10: the wireframe draws the SOURCE meshes — editor arenas go
        // into capture mode for exactly this frame (swapOut leaves it).
        if (this.v['_wireframeApplied']) {
          this.v['_wireframeView'].swapIn(this.v['currentModel'], this.v['_isSceneFixture'], this.v.editorArena);
        }
        // XR sessions must always go through the direct renderer path —
        // EffectComposer renders to its own offscreen render targets, and
        // the multi-pass isolate mode clears/overlays in ways that break
        // the XR compositor. Passthrough camera would still show, but no
        // 3D content lands in the XR framebuffer → invisible scene.
        const xrPresenting = (this.v.renderer as unknown as WebGLRenderer).xr?.isPresenting;
        if (xrPresenting) {
          const c0 = drawCallsOf(frameInfo), t0 = frameInfo.render.triangles;
          this.v.renderer.render(this.v.scene, this.v.camera);
          addDelta(frame.scene, frameInfo, c0, t0);
        } else if (
          this.v['_renderStrategy'] !== null && !capture && !this.v['_strategyBypass'] && strategyActive
        ) {
          // plan-2215 render strategy (stereo, wall): N views into canvas
          // rectangles, each with its own camera and overlay pass. Isolate,
          // composer and TSL post are skipped; captures stay mono.
          const c0 = drawCallsOf(frameInfo), t0 = frameInfo.render.triangles;
          strategyRendered = this.v['_renderWithStrategy'](this.v['_renderStrategy'], frameDt);
          if (!strategyRendered) timing?.invalidate();
          addDelta(frame.scene, frameInfo, c0, t0);
        } else if (this.v.groups?.isIsolateActive || this.v.autoFilters?.isIsolateActive) {
          this.v['_renderIsolateMode']();
        } else if (this.v['_useComposer']) {
          // OutlinePass also caches a camera reference at construction —
          // re-bind to the live active camera so outlines stay aligned
          // with their objects after a projection swap.
          this.v.outlineManager.syncCamera();

          // Pull overlay layers OUT of the composer's main pass:
          //  (a) any depth accidentally written by a highlight wireframe or a
          //      measurement label sprite (SpriteMaterial defaults depthWrite=true
          //      even when transparent=true) would contaminate the GTAO/N8AO
          //      depth sample → halo artifacts around the overlay;
          //  (b) GTAO darkens the entire color buffer post-AO, so an overlay
          //      drawn over a cavity edge in pass 1 would visibly DIM. Rendering
          //      overlays AFTER the composer fixes both issues — same pattern
          //      as the isolation-mode pass 4.
          //  HIGHLIGHT_OVERLAY_LAYER (hover/select wireframes) and
          //  MEASUREMENT_LAYER (markers, lines, distance labels) are both
          //  semantically overlay (depthTest:false, renderOrder>=11) and share
          //  the same exclusion.
          //
          //  Overlay pass itself runs AFTER the plugin onRender loop below —
          //  otherwise the gaussian-splat plugin's render call (which alpha-
          //  blends splats over whatever is in the back buffer) would
          //  overwrite measurement lines / distance labels with splat pixels.
          disableOverlayLayers(this.v.camera);
          // AO passes render their own gbuffer with a CLONE of the camera that
          // additionally excludes NO_AO_LAYER, so NO_AO-tagged in-scene UI
          // (ghost, grid, glow gizmos) casts no ambient-occlusion halos. The
          // clone is synced AFTER disableOverlayLayers so it inherits the
          // already-reduced mask (overlay layers stay out of AO too). The
          // RenderPass keeps the real camera so all that UI still renders with
          // correct depth-occlusion and bloom.
          this.renderComposer(frameInfo, true);
        } else if (this.v['_postProcessing'].useTslPost) {
          // TSL node post-processing (plan-271 Phase 3) — WebGPURenderer
          // paths. RenderPipeline.render() REPLACES renderer.render(): the
          // scene pass + effect graph (AO / outlines / saturation) render
          // internally and the final quad lands in the default framebuffer.
          // Overlay layers stay excluded here and render in the post-plugin
          // overlay pass below — same contract as the composer branch.
          disableOverlayLayers(this.v.camera);
          // The pipeline's pass nodes are instrumented at build time
          // (`instrumentTslPasses` via the host hook) and book themselves into
          // scene / ao / outline / post / overlay, subtracting from the host
          // bucket — so the whole pipeline is booked as `post` here and what
          // stays in `post` is the output quad plus bloom.
          this.v['_ensureGroundReflectorTsl']();
          // Ray traced mode (plan-762 F17): the kernel runs exactly when this
          // branch renders, BEFORE the scene pass (it reads the previous
          // pass's G-buffer + matrices, spike 0.c). Isolate / XR never get
          // here; wireframe and video capture show the raster output through
          // the composite (mix 0, no rebuild) and pause the kernel — the
          // history is kept.
          this.v['_syncRaytracedGroundDepth'](this.v['_raytraced'].ready);
          let rtDispatched = false;
          if (this.v['_raytraced'].ready) {
            const paused = this.v['_wireframeApplied'] || this.v['_capture'] !== null;
            this.v['_postProcessing'].tslPost?.setRaytracedMix(paused ? 0 : 1);
            if (!paused) {
              this.v['_rtInFrame'] = true;
              try {
                this.v['_raytraced'].frame();
                rtDispatched = true;
              } finally {
                this.v['_rtInFrame'] = false;
              }
            }
          }
          const c0 = drawCallsOf(frameInfo), t0 = frameInfo.render.triangles;
          overlayComposited = withActiveBucket('post', () =>
            this.v['_postProcessing'].renderTslPost(this.v.scene, this.v.camera));
          addDelta(frame.post, frameInfo, c0, t0);
          // plan-767 F3 / M3: sync the trace transforms + BVH to the state just
          // drawn, so BVH(t) pairs with G-buffer(t) at the next dispatch.
          if (rtDispatched) {
            this.v['_rtInFrame'] = true;
            try {
              this.v['_raytraced'].afterRender();
            } finally {
              this.v['_rtInFrame'] = false;
            }
          }
        } else {
          // Non-composer path — render scene without overlay layers so the
          // post-plugin overlay pass below can draw them on top of the
          // splat plugin's output (same reason as the composer branch).
          disableOverlayLayers(this.v.camera);
          const c0 = drawCallsOf(frameInfo), t0 = frameInfo.render.triangles;
          this.v.renderer.render(this.v.scene, this.v.camera);
          addDelta(frame.scene, frameInfo, c0, t0);
        }
      } catch (err) {
        // three re-arms setAnimationLoop only AFTER the callback returns —
        // an uncaught exception here would kill the loop for good (frozen
        // or blank viewport). Recover instead of rethrowing.
        renderFailed = true;
        // plan-537 F2d: renderFrameForCapture() reports this frame as failed.
        this.v['_lastRenderFailed'] = true;
        retryRender = this.v['_recoverFromRenderException'](err);
      } finally {
        timing?.end(__frameT0, performance.now(), !renderFailed, frame);
        this.v['_wireframeView'].swapOut();
        if (wireGround) wireGround.visible = true;
        this.v.scene.matrixWorldAutoUpdate = prevSceneMatrixAuto;
        this.v.camera.layers.mask = prevLayerMask;
        glForClearState.autoClear = prevAutoClear;
        // A failed render leaves no complete frame to book into — detach
        // now so nothing that renders during recovery lands in the stats.
        if (renderFailed) setActiveFrameStats(null);
      }
      {
        // Slow-frame ring (measurement aid): every GPU-submit frame that took
        // more than 100 ms of main-thread time, with the draw-call count
        // submitted so far (all passes up to here).
        const __ms = performance.now() - __frameT0;
        if (__ms > 100) {
          const self = this.v as unknown as { __rvSlowFrames?: Array<{ start: number; ms: number; drawCalls: number; triangles: number }> };
          (self.__rvSlowFrames ??= []).push({ start: Math.round(__frameT0), ms: Math.round(__ms), drawCalls: drawCallsOf(frameInfo), triangles: frameInfo.render.triangles });
          if (self.__rvSlowFrames.length > 64) self.__rvSlowFrames.shift();
        }
      }
      this.v['_renderDirty'] = renderFailed ? retryRender : false;
      if (!renderFailed) this._renderFailStreak = 0;
      // The ray traced backend asked for another frame while converging
      // (F11) — its request came before the flag was cleared above.
      if (this.v['_rtRenderAgain']) {
        this.v['_rtRenderAgain'] = false;
        this.v['_renderDirty'] = true;
      }
    }

    // plan-2215: what the back buffer holds for the plugin passes below — a strategy
    // frame, or a mono frame (plain path, capture, strategy failure). Kept on a tick
    // without a main render: the buffer still shows the last frame.
    if (didMainRender) this._strategyFrame = strategyRendered;

    // ── Plugins Render ──
    // Plugin renders are attributed to the frame only when a main render
    // happened this tick — otherwise the counters belong to a frame that was
    // already closed and the last complete frame stays untouched.
    const pluginInfo = this.v.renderer.info as unknown as RenderInfoLike;
    const pluginC0 = drawCallsOf(pluginInfo), pluginT0 = pluginInfo.render.triangles;
    for (const p of this.v['_renderPlugins']) {
      callPlugin(p, 'onRender', frameDt);
    }
    if (didMainRender) addDelta(this.v['_frame'].plugins, pluginInfo, pluginC0, pluginT0);

    // ── Overlay layers (post-plugins) ──
    //
    // Highlights + measurement markers/lines/labels render LAST, after any
    // plugin onRender has touched the back buffer. This is what guarantees
    // they survive the gaussian-splat plugin's render call (which alpha-
    // blends splats and would otherwise overwrite measurement pixels even
    // though the overlay materials use depthTest=false).
    //
    // Skipped while: nothing was rendered this frame (`!didMainRender` →
    // overlay would draw against a stale buffer); isolate mode (it manages
    // overlay rendering itself); XR (compositor needs the submitted frame
    // untouched); the TSL post pipeline already composited the overlays
    // (`overlayComposited` — a render here would wipe the WebGPU canvas).
    if (didMainRender && !isolateActiveNow && !isXRPresentingNow && !overlayComposited && !strategyRendered) {
      const c0 = drawCallsOf(pluginInfo), t0 = pluginInfo.render.triangles;
      this.v['_renderOverlayLayers']();
      addDelta(this.v['_frame'].overlay, pluginInfo, c0, t0);
    }
    // Close the frame's per-pass accounting: total, scene − shadow, remainder.
    // Then DETACH: renders outside the loop (web_status' drawTest probe,
    // thumbnail / agent-eye offscreen captures, web_screenshot) fire the
    // reflector's onBeforeRender and the shadow-map wrapper too; with the
    // frame still active they would book into the last closed frame and
    // subtract from `scene` (reflection > total, negative scene).
    if (didMainRender) {
      finalizeFrameStats(this.v['_frame'], pluginInfo);
      setActiveFrameStats(null);
    }

    // Emit object-hover + backward-compatible drive-hover events
    if (this.v.raycastManager) {
      const rm = this.v.raycastManager;
      const hoveredNode = rm.hoveredNode;
      const hoveredType = rm.hoveredNodeType;
      const hoveredPath = rm.hoveredNodePath;
      const cx = rm.pointerClientX;
      const cy = rm.pointerClientY;

      // Track changes to throttle 'object-hover' to relevant transitions.
      const hoveredDrive = (hoveredNode && hoveredType === 'Drive')
        ? this.v.registry?.findInParent<RVDrive>(hoveredNode, 'Drive') ?? null
        : null;
      const driveChanged = hoveredDrive !== this.lastHoveredDrive;
      const dx = cx - this.lastHoverClientX;
      const dy = cy - this.lastHoverClientY;
      const movedEnough = dx * dx + dy * dy > 16; // 4px threshold squared
      // The frame-paced ray (plan-756 F7) resolves a frame AFTER the pointermove, so a hover can
      // change while the pointer is already still: without the node check it was never announced
      // (tooltips stayed empty until the next >4px move, plan-2030 F1).
      const nodeChanged = hoveredNode !== this.lastEmittedHoverNode || rm.hoveredContentNode !== this.lastEmittedContentNode;
      if (driveChanged || movedEnough || nodeChanged) {
        this.lastEmittedHoverNode = hoveredNode;
        this.lastEmittedContentNode = rm.hoveredContentNode;
        this.lastHoveredDrive = hoveredDrive;
        this.lastHoverClientX = cx;
        this.lastHoverClientY = cy;

        if (hoveredNode && hoveredType && hoveredPath) {
          this.v.emit('object-hover', {
            node: hoveredNode,
            contentNode: rm.hoveredContentNode ?? hoveredNode,
            nodeType: hoveredType,
            nodePath: hoveredPath,
            pointer: { x: cx, y: cy },
            hitPoint: rm.hoveredHitPoint,
            mesh: hoveredNode,
          });
        } else {
          this.v.emit('object-hover', null);
        }
      }
    }

    if (this.v['statsReady']) { this.v['performanceStats'].end(); this.v['performanceStats'].update(); }

    // --- Renderer.info periodic logging (every 5s at 60fps) ---
    if (this.v.rendererInfoLogging) {
      this.rendererInfoFrameCount++;
      if (this.rendererInfoFrameCount >= 300) {
        this.rendererInfoFrameCount = 0;
        const info = this.v.renderer.info;
        const mem = info.memory;
        const rnd = info.render;
        if (!mem || !rnd) return;
        const dedup = this.v['_lastLoadResult']?.dedupResult;
        debug('render',
          `DC: ${rnd.calls ?? 0} | Tris: ${rnd.triangles ?? 0} | ` +
          `Geo: ${mem.geometries ?? 0} | Tex: ${mem.textures ?? 0}` +
          (dedup ? ` | Mat: ${dedup.uniqueCount}/${dedup.originalCount}` : '')
        );
        if (this._lastGeoCount > 0 && (mem.geometries ?? 0) > this._lastGeoCount + 10) {
          console.warn(`[Perf] Geometry count growing: ${this._lastGeoCount} → ${mem.geometries}`);
        }
        if (this._lastTexCount > 0 && (mem.textures ?? 0) > this._lastTexCount + 5) {
          console.warn(`[Perf] Texture count growing: ${this._lastTexCount} → ${mem.textures}`);
        }
        this._lastGeoCount = mem.geometries ?? 0;
        this._lastTexCount = mem.textures ?? 0;
      }
    }

    // plan-600: DEV-only invariant drain. This is the END of a frame that was
    // ACTUALLY rendered (every skip path above returned early), which is the
    // join point the deferred invariants I3/I5 are contractually executed at
    // (plan 2.6). It is not a checking frame hook: with no reservation filed it
    // is one array-length test and allocates nothing.
    if (import.meta.env.DEV) invariantsOnRenderedFrame();
  }
}

