// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { VisualTab } from '../../src/core/hmi/settings/VisualTab';
import { getDefaultVisualSettings, saveVisualSettings } from '../../src/core/hmi/visual-settings-store';
import { setAppConfig } from '../../src/core/rv-app-config';
import { setRenderingMode } from '../../src/core/sim-rendering-settings-store';
import type { PluginRenderQualityFacade } from '../../src/core/rv-plugin-facades';
import type { RVViewer } from '../../src/core/rv-viewer';
import { createTestViewer, type TestViewerHandle } from './create-test-viewer';

export function qualityViewer(kind: 'webgl' | 'webgpu-gl' = 'webgl', autoResize = false) {
  let handle: TestViewerHandle;
  let v: RVViewer;
  let owner: PluginRenderQualityFacade;
  function install(id: string) {
    let quality!: PluginRenderQualityFacade;
    v.use({ id, init(_, context) { quality = context!.renderQuality; } });
    return quality;
  }
  beforeEach(async () => {
    localStorage.clear();
    setAppConfig({});
    setRenderingMode('full');
    handle = await createTestViewer(kind, { autoResize, ground: true, desRunner: false, width: 240, height: 160 });
    v = handle.viewer;
    v.loop.stop();
    const settings = getDefaultVisualSettings();
    Object.assign(settings, {
      renderMode: 'default', reflectionEnabled: true, reflectionStrength: 0.5,
      aoMode: 'gtao', bloomEnabled: false, fpsCap: 0,
    });
    saveVisualSettings(settings);
    v.applyVisualSettings(settings);
    if (kind === 'webgl') v._ensureComposer();
    owner = install('test-quality');
    // These cases exercise synchronous delivery after activation. Cold use has its own tests.
    owner.set({ frameIntervalS: 0 });
    await v['_visualSettingsController'].loading;
    owner.release();
    expect(v['_visualSettingsController'].quality).toBeDefined();
  }, 90_000);
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    handle?.dispose();
    setRenderingMode('full');
    localStorage.clear();
    setAppConfig({});
  });
  return () => ({ v, owner, install, post: v['_postProcessing'] });
}

/** Use the same native input as visual-tab-render-mode-sync.test.tsx. */
export function chooseN8AO(v: RVViewer) {
  render(createElement(RVViewerProvider, { value: v }, createElement(VisualTab)));
  const input = screen.getByTestId('visual-ao-mode-select').querySelector('input')!;
  fireEvent.change(input, { target: { value: 'n8ao' } });
  expect(v.aoMode).toBe('n8ao');
}

export async function afterReadback() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
}
