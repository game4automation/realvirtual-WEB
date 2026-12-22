// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Vector2, type Vector3, type Quaternion, type Material, type Mesh, type PerspectiveCamera, type OrthographicCamera, type WebGLRenderer } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { OutlineStyle } from '../engine/rv-outline-manager';
import { PP_SCALE } from '../rv-post-processing';
import { isOperatorPanelController, createRecordingHmiApi, type RecordingHmiApi } from '../engine/rv-recording-hmi';
import { collectStateSnapshot, type StateSnapshot } from '../engine/rv-state-snapshot';
import { liveControlledCount } from '../engine/rv-slot-authority';
import { setBlockSubstep } from '../engine/rv-simulation-loop';

/** A fat-line material whose pixel resolution a video capture pins (plan-537 F11). */
interface CaptureLineMaterial {
  mat: Material & { resolution: Vector2 };
  /** Resolution before the capture, restored by endCapture(). */
  w: number;
  h: number;
}

/**
 * State of a running video capture (plan-537) — the session lock AND the
 * snapshot of everything beginCapture() changed, restored by endCapture().
 */
export interface CaptureState {
  outputWidth: number;
  outputHeight: number;
  /**
   * plan-557 F2c: the height (px) WebLabel screen sizes are computed against; null = the
   * output height (the video contract). A viewport still passes the on-screen equivalent.
   */
  labelReferenceHeight: number | null;
  renderWidth: number;
  renderHeight: number;
  supersample: number;
  /** Render-time delta handed to render-time ticks for the current render. */
  frameDt: number;
  /** Deterministic render clock (s) — replaces performance.now() in render(). */
  clockSec: number;
  /** Set by clearModel()/dispose(): the capture must stop between frames. */
  abortReason: string | null;
  disposed: boolean;
  /** A window resize arrived during the capture — replayed by endCapture(). */
  resizePending: boolean;
  /** plan-2330 3b: fixed steps since the last capture render — the step index inside the
   *  current capture frame (one frame = one block, `setBlockSubstep`). */
  blockStep: number;
  loopWasRunning: boolean;
  dpr: number;
  composerDpr: number | null;
  cssWidth: number;
  cssHeight: number;
  perspAspect: number;
  camera: PerspectiveCamera | OrthographicCamera;
  camPos: Vector3;
  camQuat: Quaternion;
  camUp: Vector3;
  camZoom: number;
  camNear: number;
  camFar: number;
  camFov: number;
  orthoFrustum: [number, number, number, number] | null;
  controlsTarget: Vector3;
  controlsEnabled: boolean;
  controlsDamping: boolean;
  selection: string[];
  raycastEnabled: boolean | null;
  pointerEvents: string;
  /** selection, hover, chain, status, flash — in that order. */
  outlineStyles: OutlineStyle[];
  toonThickness: number;
  ppScale: number;
  shadowMapSize: number;
  shadowChanged: boolean;
  lineMats: CaptureLineMaterial[];
}

export class CaptureController {
  private _recordingHmi: RecordingHmiApi | null = null;

  constructor(/** The viewer (short name: it prefixes ~900 accesses). Private members are read with bracket access. */
    private readonly v: RVViewer) {}

  private checkCapture(): void {
    this.v['_visualSettingsController']?.quality?.assertIdle();
  }

  renderFrameForCapture(): boolean {
    const v = this.v;
    this.checkCapture();
    if (!v['_renderBackends'].shouldRenderThree()) return false;
    v['_renderDirty'] = true;
    v['_lastRenderFailed'] = false;
    // Captures stay mono (plan-2215): a render strategy is bypassed for this
    // frame, and the next live frame redraws the strategy's views.
    const previous = v['_strategyBypass'];
    const quality = v['_visualSettingsController'];
    v['_strategyBypass'] = true;
    try {
      quality?.capture(1);
      v['render'](true);
    } finally {
      v['_strategyBypass'] = previous;
      quality?.capture(-1);
      if (v['_renderStrategy']) v['_renderDirty'] = true;
    }
    return !v['_lastRenderFailed'];
  }

  // ─── Video capture hooks (plan-537) ───────────────────────────────────
  //
  // Internal API for `rv-video-capture.ts`. A capture stops the live loop,
  // owns size, DPR, camera and render-time clock, steps the simulation through
  // the production fixed tick and renders frame by frame. Everything it changes
  // is saved by beginCapture() and restored by endCapture() — callers MUST
  // pair them in try/finally.

  recordVideo(
    options: import('../engine/rv-video-capture').VideoRecordOptions,
  ): Promise<import('../engine/rv-video-capture').VideoRecordResult> {
    this.checkCapture();
    return import('../engine/rv-video-capture').then(m => m.recordVideo(this.v, options));
  }

  async muxVideoFrames(
    options: import('../engine/rv-video-capture').MuxFramesOptions,
  ): Promise<import('../engine/rv-video-capture').MuxFramesResult> {
    const { muxVideoFrames } = await import('../engine/rv-video-capture');
    return muxVideoFrames(options);
  }

  captureStill(
    options: import('../engine/rv-video-capture').StillCaptureOptions,
  ): Promise<import('../engine/rv-video-capture').StillCaptureResult> {
    this.checkCapture();
    return import('../engine/rv-video-capture').then(m => m.captureStill(this.v, options));
  }

  get recordingHmi(): RecordingHmiApi {
    if (!this._recordingHmi) {
      this._recordingHmi = createRecordingHmiApi({
        leftPanelManager: this.v.leftPanelManager,
        webOperatorPanels: this.v.webOperatorPanels,
        // Operator panels registered as plugins (OperatorPanelPlugin): a controller + a window slot.
        operatorPanelPluginIds: () => this.v['_plugins']
          .filter((p) => isOperatorPanelController((p as { controller?: unknown }).controller))
          .map((p) => p.id),
      });
    }
    return this._recordingHmi;
  }

  collectStateSnapshot(): StateSnapshot {
    return collectStateSnapshot(this.v);
  }

  get isCapturing(): boolean { return this.v['_capture'] !== null; }

  get captureAbortReason(): string | null { return this.v['_capture']?.abortReason ?? null; }

  get captureRenderSize(): { width: number; height: number } | null {
    const c = this.v['_capture'];
    return c ? { width: c.renderWidth, height: c.renderHeight } : null;
  }

  getCaptureGpuLimits(): { maxTextureSize: number; maxRenderbufferSize: number; maxViewportWidth: number; maxViewportHeight: number } {
    const gl = (this.v.renderer as unknown as WebGLRenderer).getContext?.() as WebGL2RenderingContext | undefined;
    if (!gl || typeof gl.getParameter !== 'function') {
      return { maxTextureSize: 4096, maxRenderbufferSize: 4096, maxViewportWidth: 4096, maxViewportHeight: 4096 };
    }
    const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | number[] | null;
    return {
      maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096,
      maxRenderbufferSize: Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 4096,
      maxViewportWidth: vp ? Number(vp[0]) : 4096,
      maxViewportHeight: vp ? Number(vp[1]) : 4096,
    };
  }

  capturePreflight(): string | null {
    if (this.v['_capture']) return 'A video capture is already running on this viewer.';
    if (this.v.isWebGPU) return 'Video capture needs the WebGL renderer (WebGPU is not supported in v1).';
    if (!this.v['_renderBackends'].shouldRenderThree()) return 'The Three.js render path is paused (another render backend is active).';
    if ((this.v.renderer as unknown as WebGLRenderer).xr?.isPresenting) return 'Video capture is not possible during an XR session.';
    if (!this.v['currentModel']) return 'No model is loaded.';
    if (this.v.logicRunState !== 'active') return 'The model logic is not active (signature gate) — the simulation cannot run.';
    if (!this.v.runtime.isAttached) return 'The simulation runtime is detached (editor mode) — switch to a simulating mode first.';
    if (this.v['_kernel']?.mode === 'des') return 'Video capture supports the continuous simulation only (DES mode is active).';
    if (this.v.transportManager?.preplacedActivationBlocked) return 'This viewer follows a multiuser session — record on the host instead.';
    if (liveControlledCount() > 0) return 'Signals are live-controlled by an interface — video capture needs the local simulation.';
    return null;
  }

  beginCapture(opts: {
    width: number;
    height: number;
    supersample?: number;
    frameDt: number;
    fullResPost?: boolean;
    shadowMapSize?: number | null;
    /** plan-557 F2c: WebLabel reference height (px); absent / null = the output height. */
    labelReferenceHeight?: number | null;
  }): void {
    this.checkCapture();
    const reason = this.v.capturePreflight();
    if (reason) throw new Error(reason);
    const quality = this.v['_visualSettingsController'];
    try {
      quality.capture(1, () => this.prepare(opts));
    } catch (error) {
      if (this.v['_capture']) this.endCapture();
      else quality.capture(-1);
      throw error;
    }
  }

  private prepare(opts: Parameters<CaptureController['beginCapture']>[0]): void {
    const v = this.v;
    const ss = Math.max(1, Math.floor(opts.supersample ?? 1));
    const rw = opts.width * ss;
    const rh = opts.height * ss;
    const gl = v.renderer as unknown as WebGLRenderer;
    const canvas = gl.domElement;
    const size = gl.getSize(new Vector2());
    const cam = v['_activeCamera'];
    const persp = cam as PerspectiveCamera;
    const ortho = cam as OrthographicCamera;
    const composer = v['_postProcessing'].composer as unknown as { _pixelRatio?: number; setPixelRatio?(r: number): void } | null;

    const outline = v.outlineManager;
    const outlineStyles: OutlineStyle[] = [
      { ...outline.getStyle() }, { ...outline.getHoverStyle() }, { ...outline.getChainStyle() },
      { ...outline.getStatusStyle() }, { ...outline.getFlashStyle() },
    ];
    const toon = v['_toon'];
    const lineMats: CaptureLineMaterial[] = [];
    v.scene.traverse((o) => {
      const mat = (o as Mesh).material as Material | Material[] | undefined;
      if (!mat) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        const lm = m as Material & { isLineMaterial?: boolean; resolution?: Vector2 };
        if (lm.isLineMaterial && lm.resolution && !lineMats.some((e) => e.mat === lm)) {
          lineMats.push({ mat: lm as CaptureLineMaterial['mat'], w: lm.resolution.x, h: lm.resolution.y });
        }
      }
    });

    const state: CaptureState = {
      outputWidth: opts.width,
      outputHeight: opts.height,
      labelReferenceHeight: typeof opts.labelReferenceHeight === 'number' && opts.labelReferenceHeight > 0 ? opts.labelReferenceHeight : null,
      renderWidth: rw,
      renderHeight: rh,
      supersample: ss,
      frameDt: opts.frameDt,
      clockSec: 0,
      abortReason: null,
      disposed: false,
      resizePending: false,
      loopWasRunning: v.loop.isRunning,
      dpr: gl.getPixelRatio(),
      composerDpr: composer?._pixelRatio ?? null,
      cssWidth: size.x,
      cssHeight: size.y,
      perspAspect: v['perspCamera'].aspect,
      camera: cam,
      camPos: cam.position.clone(),
      camQuat: cam.quaternion.clone(),
      camUp: cam.up.clone(),
      blockStep: 0,
      camZoom: cam.zoom,
      camNear: cam.near,
      camFar: cam.far,
      camFov: persp.isPerspectiveCamera ? persp.fov : 0,
      orthoFrustum: ortho.isOrthographicCamera ? [ortho.left, ortho.right, ortho.top, ortho.bottom] : null,
      controlsTarget: v.controls.target.clone(),
      controlsEnabled: v.controls.enabled,
      controlsDamping: v.controls.enableDamping,
      selection: [...v.selectionManager.selectedPaths],
      raycastEnabled: v.raycastManager?.enabled ?? null,
      pointerEvents: canvas.style.pointerEvents,
      outlineStyles,
      toonThickness: toon.outlineThickness,
      ppScale: v['_postProcessing'].bufferScale,
      shadowMapSize: v['dirLight'].shadow.mapSize.x,
      shadowChanged: false,
      lineMats,
    };
    v['_capture'] = state;

    // Loop + clock: the capture drives every frame from here on (F9 — no rAF).
    v.loop.stop();
    v['lastRenderTime'] = 0;
    // Scene-scale bounds tick starts fresh on the capture clock (determinism).
    v.sceneScale.tick(0, false);

    // Suspend wall-clock effects (F1): selection + hover + ping/flash cleared,
    // pulsing outlines frozen, input off.
    if (state.selection.length > 0) v.selectionManager.clear();
    v.highlighter.clear();
    v.highlighter.clearPing();
    v.highlighter.clearFlash();
    v.raycastManager?.setEnabled(false);
    canvas.style.pointerEvents = 'none';
    v.controls.enabled = false;
    v.controls.enableDamping = false;
    v['_dampingSecondsRemaining'] = 0;

    // Pixel-based sizes scale with the supersample factor (Phase 1 audit list).
    outline.setStyle({ pulsePeriod: 0, edgeThickness: outlineStyles[0].edgeThickness * ss });
    outline.setHoverStyle({ pulsePeriod: 0, edgeThickness: outlineStyles[1].edgeThickness * ss });
    outline.setChainStyle({ pulsePeriod: 0, edgeThickness: outlineStyles[2].edgeThickness * ss });
    outline.setStatusStyle({ pulsePeriod: 0, edgeThickness: outlineStyles[3].edgeThickness * ss });
    outline.setFlashStyle({ pulsePeriod: 0, edgeThickness: outlineStyles[4].edgeThickness * ss });
    if (ss !== 1) {
      toon.setOutline(toon.outlineAmount, state.toonThickness * ss, toon.outlineThreshold, toon.outlineColorHex, toon.outlineDistance);
    }

    // Size (F2c): DPR 1, every target at the render size, camera aspect.
    gl.setPixelRatio(1);
    composer?.setPixelRatio?.(1);
    v['_applyCaptureSize'](rw, rh, opts.width / opts.height);
    if (opts.fullResPost) v['_postProcessing'].applyHalfRes(1);
    const shadowSize = opts.shadowMapSize ?? 0;
    if (shadowSize > 0 && v['dirLight'].castShadow && shadowSize !== state.shadowMapSize) {
      v['_setShadowMapSize'](shadowSize);
      state.shadowChanged = true;
    }
    v['_shadowsDirty'] = true;
    v['_renderDirty'] = true;
  }

  captureStep(steps: number, fixedDt = this.v.loop.fixedTimeStep): void {
    const c = this.v['_capture'];
    if (!c) throw new Error('captureStep() outside a capture');
    // One capture frame = one block (plan-2330 3b): the first step after a capture render
    // sees that render's matrices, the following ones (also over several captureStep(1)
    // calls, motion blur) first walk the scene like the live loop's onStepBoundary, so every
    // step reads the previous step's pose (plan-2676 F8, rv-world-matrix).
    try {
      for (let k = 0; k < steps; k++) {
        const index = c.blockStep++;
        if (index > 0) this.v.scene.updateMatrixWorld();
        setBlockSubstep(index, index > 0);
        this.v['fixedUpdate'](fixedDt);
        if ((k + 1) % this.v.loop.maxSubSteps === 0 || k + 1 >= steps) {
          if (this.v.collisionManager?.flushDue()) this.v.markRenderDirty();
        }
      }
    } finally {
      setBlockSubstep(0);
    }
  }

  setCaptureCameraPose(position: Vector3, target: Vector3, fov?: number | null): void {
    const c = this.v['_capture'];
    if (!c) throw new Error('setCaptureCameraPose() outside a capture');
    const cam = this.v['_activeCamera'];
    cam.position.copy(position);
    cam.up.copy(c.camUp);
    this.v.controls.target.copy(target);
    cam.lookAt(target);
    const persp = cam as PerspectiveCamera;
    if (persp.isPerspectiveCamera && fov != null && Number.isFinite(fov) && fov > 0 && persp.fov !== fov) {
      persp.fov = fov;
      persp.updateProjectionMatrix();
    }
    cam.updateMatrixWorld(true);
    // The camera moved: a view-fitted shadow camera must re-fit (same rule as
    // the OrbitControls 'change' handler).
    if (!this.v['_hasStaticCaster']()) this.v['_shadowsDirty'] = true;
    this.v['_renderDirty'] = true;
  }

  captureRenderFrame(timeSec: number, frameDt: number, jitterX = 0, jitterY = 0): boolean {
    this.checkCapture();
    const c = this.v['_capture'];
    if (!c) throw new Error('captureRenderFrame() outside a capture');
    c.blockStep = 0; // the render walks the scene: the next step starts a new block
    c.clockSec = timeSec;
    c.frameDt = frameDt;
    // Fat lines: `linewidth` is in pixels of `resolution`. Pinning resolution
    // to the OUTPUT size keeps their width identical after the downscale (a
    // plugin may have reset it from the canvas CSS size meanwhile).
    for (let i = 0; i < c.lineMats.length; i++) c.lineMats[i].mat.resolution.set(c.outputWidth, c.outputHeight);
    const cam = this.v['_activeCamera'];
    const jittered = jitterX !== 0 || jitterY !== 0;
    if (jittered) cam.setViewOffset(c.renderWidth, c.renderHeight, jitterX, jitterY, c.renderWidth, c.renderHeight);
    try {
      return this.v.renderFrameForCapture();
    } finally {
      if (jittered) cam.clearViewOffset();
    }
  }

  endCapture(): void {
    this.checkCapture();
    const c = this.v['_capture'];
    if (!c) return;
    this.v['_capture'] = null;
    this.v['_visualSettingsController'].capture(-1, () => this.restore(c));
  }

  private restore(c: CaptureState): void {
    const v = this.v;
    if (c.disposed) return; // a disposed viewer only releases the lock
    const gl = v.renderer as unknown as WebGLRenderer;
    const canvas = gl.domElement;

    // Pixel sizes, post scale, shadow map.
    const outline = v.outlineManager;
    outline.setStyle(c.outlineStyles[0]);
    outline.setHoverStyle(c.outlineStyles[1]);
    outline.setChainStyle(c.outlineStyles[2]);
    outline.setStatusStyle(c.outlineStyles[3]);
    outline.setFlashStyle(c.outlineStyles[4]);
    const toon = v['_toon'];
    if (toon.outlineThickness !== c.toonThickness) {
      toon.setOutline(toon.outlineAmount, c.toonThickness, toon.outlineThreshold, toon.outlineColorHex, toon.outlineDistance);
    }
    for (const e of c.lineMats) e.mat.resolution.set(e.w, e.h);
    v['_postProcessing'].applyHalfRes(c.ppScale > 0 ? c.ppScale : PP_SCALE);
    if (c.shadowChanged) v['_setShadowMapSize'](c.shadowMapSize);

    // Camera.
    const cam = c.camera;
    cam.clearViewOffset();
    cam.position.copy(c.camPos);
    cam.quaternion.copy(c.camQuat);
    cam.up.copy(c.camUp);
    cam.zoom = c.camZoom;
    cam.near = c.camNear;
    cam.far = c.camFar;
    const persp = cam as PerspectiveCamera;
    if (persp.isPerspectiveCamera) persp.fov = c.camFov;
    v.controls.target.copy(c.controlsTarget);
    v.controls.enableDamping = c.controlsDamping;
    v.controls.enabled = c.controlsEnabled;

    // Size + DPR (F2c): a resize queued during the capture is replayed through
    // the regular handler; otherwise the saved size comes back.
    gl.setPixelRatio(c.dpr);
    const composer = v['_postProcessing'].composer as unknown as { setPixelRatio?(r: number): void } | null;
    composer?.setPixelRatio?.(c.composerDpr ?? c.dpr);
    v['_applyCaptureSize'](c.cssWidth, c.cssHeight, c.perspAspect);
    const ortho = cam as OrthographicCamera;
    if (ortho.isOrthographicCamera && c.orthoFrustum) {
      [ortho.left, ortho.right, ortho.top, ortho.bottom] = c.orthoFrustum;
    }
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);

    // Input + selection.
    canvas.style.pointerEvents = c.pointerEvents;
    if (c.raycastEnabled !== null) v.raycastManager?.setEnabled(c.raycastEnabled);
    if (c.selection.length > 0) v.selectionManager.selectPaths(c.selection);

    v['lastRenderTime'] = 0;
    v['_shadowsDirty'] = true;
    v['_renderDirty'] = true;
    if (c.resizePending && v['resizeHandler']) v['resizeHandler']();
    if (c.loopWasRunning) v.loop.start();
  }

  applyCaptureSize(w: number, h: number, aspect: number): void {
    this.v['perspCamera'].aspect = aspect;
    this.v['perspCamera'].updateProjectionMatrix();
    this.v['_cameraManager'].syncOrthoFrustum();
    this.v.renderer.setSize(w, h, false);
    this.v['_postProcessing'].setSize(w, h);
    this.v.outlineManager.setSize(w, h);
    this.v['_toon'].setSize(w, h);
  }
}
