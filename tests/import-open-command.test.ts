// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { importProviderRegistry } from '../src/core/import/rv-import-provider';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { UnifiedImportPlugin } from '../src/plugins/unified-import';
import { UnifiedImportButton } from '../src/plugins/unified-import/UnifiedImportButton';

afterEach(() => {
  cleanup();
  importProviderRegistry.unregister('glb-file');
});

function fixture() {
  const plugin = new UnifiedImportPlugin();
  const viewer = {
    modes: { activeMode: 'editor' },
    on: () => () => {},
    getPlugin: (id: string) => id === plugin.id ? plugin : undefined,
    loadModel: vi.fn(),
  } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  Object.assign(viewer, { features });
  const activate = vi.fn();
  features.define({
    id: 'test-import', label: 'Test import', origin: 'core', activation: ['command:import.open'],
    load: async () => ({ activate }),
  });
  plugin.init(viewer);
  return { viewer, activate };
}

it.each(['before', 'after'])('requests the import dialog %s mount without editing the model', async timing => {
  const { viewer, activate } = fixture();
  const epoch = modelEditEpoch();
  const mount = () => render(createElement(UnifiedImportButton, { viewer }));
  if (timing === 'after') mount();
  expect(screen.queryByTestId('unified-import-dialog')).toBeNull();
  expect(commandRegistry.get('import.open')).toMatchObject({ readOnly: false, macro: false, argsSchema: {} });
  await act(async () => {
    expect(await commandRegistry.execute('import.open', {}, { viewer, origin: 'ui' })).toMatchObject({ ok: true });
    expect(activate).toHaveBeenCalledOnce();
  });
  if (timing === 'before') mount();
  expect(await screen.findByTestId('unified-import-dialog')).toBeTruthy();
  expect(viewer.loadModel).not.toHaveBeenCalled();
  expect(modelEditEpoch()).toBe(epoch);
});

it('refuses a viewer without the unified import plugin', async () => {
  const { viewer, activate } = fixture();
  viewer.getPlugin = () => undefined;
  expect(await commandRegistry.execute('import.open', {}, { viewer, origin: 'mcp' }))
    .toMatchObject({ ok: false, kind: 'unavailable' });
  expect(activate).not.toHaveBeenCalled();
});
