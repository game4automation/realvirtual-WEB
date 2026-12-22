// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Material } from 'three';
import { setRenderMode } from '../src/core/hmi/render-mode-controller';
import { applyVisualPreset, captureCurrentPreset } from '../src/core/hmi/visual-presets';
import {
  getDefaultVisualSettings, saveVisualSettings, type AOMode,
} from '../src/core/hmi/visual-settings-store';
import { setAppConfig } from '../src/core/rv-app-config';
import type { RVViewer } from '../src/core/rv-viewer';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

// plan-2792 F5. Drive the normal WebGL render path one frame at a time.
describe('editor wireframe environment suppression', () => {
  let handle: TestViewerHandle;
  let viewer: RVViewer;

  beforeAll(async () => {
    localStorage.clear();
    setAppConfig({});
    handle = await createTestViewer('webgl', {
      ground: true, desRunner: false, width: 320, height: 240,
    });
    viewer = handle.viewer;
    viewer.loop.stop();
    viewer.modes.register({ id: 'viewer', label: 'Viewer' });
    viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  }, 120_000);

  beforeEach(async () => {
    viewer.wireframe = false;
    expect(await viewer.modes.setModeAsync('editor')).toBe(true);
    const settings = getDefaultVisualSettings();
    settings.renderMode = 'default';
    settings.aoMode = 'gtao';
    settings.reflectionEnabled = true;
    settings.reflectionStrength = 0.5;
    settings.modeSettings.default.dirLightEnabled = true;
    settings.modeSettings.default.shadowEnabled = true;
    saveVisualSettings(settings);
    viewer.applyVisualSettings(settings);
    viewer._ensureComposer();
    expectEditorSettings({ reflection: true, ao: 'gtao' });
    expect(viewer.shadowEnabled).toBe(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    setAppConfig({});
  });
  afterAll(() => handle?.dispose());

  function renderFrame() {
    viewer.markRenderDirty();
    viewer['render']();
    expect(viewer['_lastRenderFailed']).toBe(false);
  }

  // During wireframe sample the actual material and passes. The settings
  // getters are also read by the UI and need not describe the rendered frame.
  function appliedQuality() {
    const post = viewer['_postProcessing'];
    return {
      opacity: (viewer.groundMesh!.material as Material).opacity,
      mirror: viewer['_groundReflector']!.mesh.visible,
      gtao: post.gtaoPass?.enabled,
      n8ao: post.n8aoPass?.enabled ?? false,
      shadows: viewer.shadowEnabled,
    };
  }

  function expectEditorSettings({ reflection, ao }: { reflection: boolean; ao: AOMode }) {
    expect(viewer.wireframeActive).toBe(false);
    expect(viewer.reflectionEnabled).toBe(reflection);
    expect(viewer.aoMode).toBe(ao);
    // At strength 0.5 the checker blends to 0.7 even though the editor hides the mirror.
    expect(appliedQuality()).toMatchObject({
      opacity: reflection ? 0.7 : 1, mirror: false, gtao: ao === 'gtao', n8ao: ao === 'n8ao',
    });
  }

  const suppressed = { opacity: 1, mirror: false, gtao: false, n8ao: false, shadows: false };

  function enterAndRender() {
    viewer.wireframe = true;
    expect(viewer.wireframeActive).toBe(true);
    renderFrame();
    expect(appliedQuality()).toEqual(suppressed);
  }

  it('can enter and leave before any frame runs', () => {
    viewer.wireframe = true;
    expect(viewer.wireframeActive).toBe(true);
    expect(viewer.reflectionEnabled).toBe(true);
    expect(viewer.aoMode).toBe('gtao');
    expect(viewer.shadowEnabled).toBe(true);
    viewer.wireframe = false;
    expectEditorSettings({ reflection: true, ao: 'gtao' });
    renderFrame();
    expectEditorSettings({ reflection: true, ao: 'gtao' });
    expect(viewer.shadowEnabled).toBe(true);
  });

  it('suppresses effects by the first scene pass and restores the floor blend on exit', () => {
    let firstPass: ReturnType<typeof appliedQuality> | undefined;
    vi.spyOn(viewer.scene, 'onBeforeRender').mockImplementationOnce(() => {
      firstPass = appliedQuality();
    });
    enterAndRender();
    expect(firstPass).toEqual(suppressed);
    viewer.wireframe = false;
    expectEditorSettings({ reflection: true, ao: 'gtao' });
    expect(viewer.groundVisible).toBe(true);
    expect(viewer.shadowEnabled).toBe(true);
  });

  it('keeps reflection and AO enabled on exit when switched on during wireframe', () => {
    viewer.reflectionEnabled = false;
    viewer.aoMode = 'off';
    expectEditorSettings({ reflection: false, ao: 'off' });
    enterAndRender();
    viewer.reflectionEnabled = true;
    viewer.aoMode = 'gtao';
    renderFrame();
    expect(appliedQuality()).toEqual(suppressed);
    viewer.wireframe = false;
    expectEditorSettings({ reflection: true, ao: 'gtao' });
  });

  it('leaves after the user switches reflection and AO off during wireframe', () => {
    enterAndRender();
    viewer.reflectionEnabled = false;
    viewer.aoMode = 'off';
    renderFrame();
    expect(appliedQuality()).toEqual(suppressed);
    viewer.wireframe = false;
    // D-W (plan-2792 D8): old: true/gtao, new: false/off. Explicitly switching off wins on exit.
    expectEditorSettings({ reflection: false, ao: 'off' });
  });

  it('leaves immediately after switching from GTAO to N8AO', async () => {
    // Finish the lazy import first so the switch and exit below are synchronous.
    viewer.aoMode = 'n8ao';
    await vi.waitFor(() => {
      expect(viewer['_postProcessing'].n8aoPass?.enabled).toBe(true);
    }, { timeout: 10_000 });
    viewer.aoMode = 'gtao';
    expectEditorSettings({ reflection: true, ao: 'gtao' });
    enterAndRender();
    viewer.aoMode = 'n8ao';
    expect(viewer.aoMode).toBe('n8ao');
    viewer.wireframe = false;
    // D-W (plan-2792 D8): old: gtao, new: n8ao. Keep the last mode even without another frame.
    expectEditorSettings({ reflection: true, ao: 'n8ao' });
  }, 20_000);

  it('keeps the toggle latent outside the editor and reapplies it on return', async () => {
    enterAndRender();
    expect(await viewer.modes.setModeAsync('viewer')).toBe(true);
    expect(viewer.wireframe).toBe(true);
    expect(viewer.wireframeActive).toBe(false);
    renderFrame();
    expect(appliedQuality()).toEqual({
      opacity: 0.7, mirror: true, gtao: true, n8ao: false, shadows: true,
    });
    expect(await viewer.modes.setModeAsync('editor')).toBe(true);
    expect(viewer.wireframeActive).toBe(true);
    renderFrame();
    expect(appliedQuality()).toEqual(suppressed);
    viewer.wireframe = false;
    expectEditorSettings({ reflection: true, ao: 'gtao' });
  });

  it('leaves wireframe for a preset and keeps its effects on the next frame', () => {
    const preset = captureCurrentPreset('Shaded with reflection');
    viewer.reflectionEnabled = false;
    viewer.aoMode = 'off';
    viewer.shadowEnabled = false;
    enterAndRender();
    applyVisualPreset(viewer, preset);
    expect(viewer.wireframe).toBe(false);
    renderFrame();
    expectEditorSettings({ reflection: true, ao: 'gtao' });
    expect(viewer.shadowEnabled).toBe(true);
  });

  it('leaves wireframe for simple shading, which allows reflection but disables AO and shadows', () => {
    enterAndRender();
    setRenderMode(viewer, 'simple');
    expect(viewer.wireframe).toBe(false);
    expect(viewer.renderMode).toBe('simple');
    renderFrame();
    expectEditorSettings({ reflection: true, ao: 'off' });
    expect(viewer.shadowEnabled).toBe(false);
  });

  it('still banks shadows per frame and restores them even after an explicit off', () => {
    // Shadows stay outside the reflection/AO changes in plan-2792.
    viewer.shadowEnabled = false;
    enterAndRender();
    viewer.shadowEnabled = true;
    expect(viewer.shadowEnabled).toBe(true);
    renderFrame();
    expect(viewer.shadowEnabled).toBe(false);
    viewer.shadowEnabled = false;
    viewer.wireframe = false;
    expect(viewer.shadowEnabled).toBe(true);
  });
});
