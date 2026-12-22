// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, type WebGLRenderer } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { TickStage } from '../src/core/rv-tick-stages';
import type { GroundReflector } from '../src/core/engine/rv-ground-reflector';
import type { EditorArenaManager } from '../src/core/editor/rv-editor-arena';
import { ThumbnailRenderer } from '../src/core/thumbnails/thumbnail-renderer';
import { setRenderingMode } from '../src/core/sim-rendering-settings-store';

let handle: TestViewerHandle;
function internals() {
  return handle.viewer as unknown as {
    render(): void;
    _renderDirty: boolean;
    _renderHolds: Set<symbol>;
    _groundReflector: GroundReflector;
    _installGroundReflector(reflector: GroundReflector): void;
  };
}

beforeEach(async () => {
  handle = await createTestViewer('webgl', { ground: true, desRunner: false });
  handle.viewer.loop.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
  handle?.dispose();
  setRenderingMode('full');
});

describe('live render hold (plan-2297 S0)', () => {
  it('Off keeps before-frame input live, refreshes matrices after the hooks, and permits captures', () => {
    const v = handle.viewer;
    const source = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    v.scene.add(source); v.scene.updateMatrixWorld();
    const gpu = vi.spyOn(v.renderer as unknown as WebGLRenderer, 'render');
    const before = vi.fn(() => { source.position.x = 9; });
    v.onBeforeFrame(before);
    setRenderingMode('off');
    v._tickOnce(1 / 60);
    internals().render();
    expect(before).toHaveBeenCalledOnce();
    expect(source.matrixWorld.elements[12]).toBe(9);
    expect(gpu).not.toHaveBeenCalled();
    expect(v.renderFrameForCapture()).toBe(true);
    expect(gpu).toHaveBeenCalled();
    expect(internals()._renderHolds.size).toBe(1);
    v.scene.remove(source); source.geometry.dispose(); source.material.dispose();
  });

  it('counts independent holders, releases once and dirties only on the last release', () => {
    const v = handle.viewer;
    const a = v.holdRendering('save');
    const b = v.holdRendering('save');
    internals()._renderDirty = false;
    a();
    a();
    expect(internals()._renderDirty).toBe(false);
    expect(internals()._renderHolds.size).toBe(1);
    b();
    expect(internals()._renderDirty).toBe(true);
    internals()._renderDirty = false;
    b();
    expect(internals()._renderDirty).toBe(false);
  });

  it('skips scene, strategy, plugin render and arena work, then catches up on release', () => {
    const v = handle.viewer;
    const render = vi.spyOn(v.renderer as unknown as WebGLRenderer, 'render');
    const strategyFrame = vi.fn();
    v.setRenderStrategy({ active: true, renderFrame: strategyFrame, onFailed: vi.fn() });
    const before = vi.fn();
    const callback = vi.fn();
    const pluginRender = vi.fn();
    v.use({ id: 'render-hold-probe', onBeforeFrame: before, onRender: pluginRender });
    v.onBeforeFrame(callback);
    const source = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    v.scene.add(source);
    const arenaFrame = vi.fn(() => expect(source.matrixWorld.elements[12]).toBe(7));
    v.editorArena = { beforeFrame: arenaFrame, dispose: () => {} } as unknown as EditorArenaManager;
    const canvasStyle = v.renderer.domElement.style.cssText;
    const release = v.holdRendering('save');
    source.position.x = 7;
    v.markRenderDirty();
    internals().render();
    expect(before).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledOnce();
    expect(render).not.toHaveBeenCalled();
    expect(strategyFrame).not.toHaveBeenCalled();
    expect(pluginRender).not.toHaveBeenCalled();
    expect(arenaFrame).not.toHaveBeenCalled();
    expect(v.renderer.domElement.style.cssText).toBe(canvasStyle);
    release();
    v.setRenderStrategy(null);
    internals().render();
    expect(render).toHaveBeenCalled();
    expect(pluginRender).toHaveBeenCalledOnce();
    expect(arenaFrame).toHaveBeenCalledOnce();
    expect(source.matrixWorld.elements[12]).toBe(7);
    v.editorArena = null;
    v.scene.remove(source);
    source.geometry.dispose();
    source.material.dispose();
  });

  it('keeps fixed updates and adapter stages running while held', () => {
    const v = handle.viewer;
    const stages: string[] = [];
    v._simLoop.onTick(TickStage.PRE, () => stages.push('input'));
    v._simLoop.onTick(TickStage.SIM, () => stages.push('sim'));
    v._simLoop.onTick(TickStage.POST, () => stages.push('flush'));
    const release = v.holdRendering('save');
    const tick = v.fixedStepCount;
    v._tickOnce(1 / 60);
    expect(v.fixedStepCount).toBe(tick + 1);
    expect(stages).toEqual(['input', 'sim', 'flush']);
    release();
  });

  it('allows explicit mono captures while live strategy frames remain held', () => {
    const v = handle.viewer;
    const render = vi.spyOn(v.renderer as unknown as WebGLRenderer, 'render');
    const strategyFrame = vi.fn();
    v.setRenderStrategy({ active: true, renderFrame: strategyFrame, onFailed: vi.fn() });
    const release = v.holdRendering('save');
    expect(v.renderFrameForCapture()).toBe(true);
    expect(render).toHaveBeenCalled();
    expect(strategyFrame).not.toHaveBeenCalled();
    render.mockClear();
    internals().render();
    expect(render).not.toHaveBeenCalled();
    release();
  });

  it('renders an offscreen thumbnail without releasing the live hold', async () => {
    const v = handle.viewer;
    const renderer = v.renderer as unknown as WebGLRenderer;
    const thumbnail = new ThumbnailRenderer(renderer, v.scene);
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    const render = vi.spyOn(renderer, 'render');
    const release = v.holdRendering('save');
    try {
      expect(await thumbnail.render(mesh, 32)).not.toBeNull();
      expect(render).toHaveBeenCalled();
      expect(internals()._renderHolds.size).toBe(1);
      render.mockClear();
      internals().render();
      expect(render).not.toHaveBeenCalled();
    } finally {
      thumbnail.dispose();
      mesh.geometry.dispose();
      mesh.material.dispose();
      release();
    }
  });

  it('clears holds on dispose and makes outstanding releases harmless', () => {
    const release = handle.viewer.holdRendering('save');
    handle.dispose();
    expect(internals()._renderHolds.size).toBe(0);
    internals()._renderDirty = false;
    expect(() => { release(); release(); }).not.toThrow();
    expect(internals()._renderDirty).toBe(false);
  });
});

describe('asset editor ground reflection (plan-2297 S0)', () => {
  async function mode(editor: boolean) {
    const v = handle.viewer;
    const id = editor ? 'editor' : 'hmi';
    if (!v.modes.has(id)) v.modes.register({ id, label: id, order: 1, runtime: editor ? 'detached' : 'simulation' });
    expect(await v.modes.setModeAsync(id)).toBe(true);
  }

  it.each([false, true])('restores reflection enabled=%s after editor close without changing settings', async (enabled) => {
    const v = handle.viewer;
    v.reflectionEnabled = enabled;
    v.reflectionStrength = 0.7;
    v.reflectionBlur = 0.3;
    const mesh = internals()._groundReflector.mesh;
    const settings = [v.reflectionEnabled, v.reflectionStrength, v.reflectionBlur];
    const visible = mesh.visible;
    await mode(true);
    expect(mesh.visible).toBe(false);
    expect(v.groundVisible).toBe(true);
    expect([v.reflectionEnabled, v.reflectionStrength, v.reflectionBlur]).toEqual(settings);
    await mode(false);
    expect(mesh.visible).toBe(visible);
    expect([v.reflectionEnabled, v.reflectionStrength, v.reflectionBlur]).toEqual(settings);
  });

  it('respects other ground suppressors and settings reapplied while editing', async () => {
    const v = handle.viewer;
    v.reflectionEnabled = true;
    v.suppressGround('model-floor', true);
    await mode(true);
    v.reflectionEnabled = false;
    v.reflectionEnabled = true;
    v.suppressGround('model-floor', false);
    expect(internals()._groundReflector.mesh.visible).toBe(false);
    v.suppressGround('model-floor', true);
    await mode(false);
    expect(internals()._groundReflector.mesh.visible).toBe(false);
    v.suppressGround('model-floor', false);
    expect(internals()._groundReflector.mesh.visible).toBe(true);
  });

  it('applies editor suppression to a reflector installed after editor open', async () => {
    const v = handle.viewer;
    v.reflectionEnabled = true;
    await mode(true);
    const reflector = internals()._groundReflector;
    const mesh = reflector.mesh;
    // Reinstall with the factory's default visibility, as on late TSL creation.
    mesh.visible = true;
    internals()._installGroundReflector(reflector);
    expect(mesh.visible).toBe(false);
    await mode(false);
    expect(mesh.visible).toBe(true);
  });
});
