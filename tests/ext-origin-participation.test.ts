// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 §9 `ext-origin-participation.test.ts` (B5) — extension plugins carry origin
 * `extension` and participate installation-wide like `core: true`: a document with an explicit
 * `rv_plugins` list that does not name them still hands them the model, also after a project
 * switch. Unlike `core`, they stay switchable through the plugin toggle and the switch-off is
 * persisted (plugins 6: participation only — their own `modes` still decide per mode).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { loadCustomerExtensions } from '../src/core/rv-extension-loader';
import { loadResult, resetModeStorage } from './helpers/core-toggle-viewer';
import { createExtensionViewer, registerDocumentPlugins, resetExtensionProblems } from './helpers/ext-test-viewer';

beforeEach(() => {
  resetModeStorage();
  resetExtensionProblems();
});

function counting(id: string, extra: Partial<RVViewerPlugin> = {}) {
  const loads: number[] = [];
  const plugin: RVViewerPlugin = { id, onModelLoaded: () => { loads.push(1); }, ...extra };
  return { plugin, loads };
}

describe('customer extension: origin and participation (plan-2329 B5)', () => {
  it('a document rv_plugins list does not exclude an extension plugin, across a project switch', async () => {
    const { viewer, modes, load, clear } = createExtensionViewer();
    modes.setMode('hmi');
    const ext = counting('example-ext');
    const project = counting('example-project-plugin');
    viewer.use(project.plugin, 'project');
    registerDocumentPlugins(viewer, 'some-other-plugin', 'another-plugin');
    await loadCustomerExtensions(viewer, async () => ({ plugins: [() => ext.plugin] }));

    expect(viewer.getPluginOrigin('example-ext')).toBe('extension');

    await load(loadResult(['some-other-plugin']));
    expect(ext.loads).toHaveLength(1);
    expect(project.loads, 'a non-core project plugin stays selective').toHaveLength(0);

    // Project switch: a second document with its own, different list.
    clear();
    await load(loadResult(['another-plugin']));
    expect(ext.loads).toHaveLength(2);

    // And a document without any list.
    clear();
    await load(loadResult());
    expect(ext.loads).toHaveLength(3);
  });

  it('a late-registered extension plugin receives the already loaded model despite the list', async () => {
    const { viewer, modes, load } = createExtensionViewer();
    modes.setMode('hmi');
    registerDocumentPlugins(viewer, 'some-other-plugin');
    await load(loadResult(['some-other-plugin']));
    const ext = counting('example-late-ext');
    await loadCustomerExtensions(viewer, async () => ({ plugins: [() => ext.plugin] }));
    expect(ext.loads).toHaveLength(1);
  });

  it('stays switchable through the plugin toggle, and the switch-off is persisted (unlike core)', async () => {
    const { viewer, modes, load } = createExtensionViewer();
    modes.setMode('hmi');
    const ext = counting('example-toggle-ext');
    registerDocumentPlugins(viewer, 'some-other-plugin');
    await loadCustomerExtensions(viewer, async () => ({ plugins: [() => ext.plugin] }));
    await load(loadResult(['some-other-plugin']));

    viewer.setPluginUserEnabled('example-toggle-ext', false);
    expect(viewer.isPluginUserDisabled('example-toggle-ext')).toBe(true);
    expect(viewer.getPersistedPluginOverrideIds()).toContain('example-toggle-ext');

    viewer.setPluginUserEnabled('example-toggle-ext', true);
    expect(viewer.isPluginUserDisabled('example-toggle-ext')).toBe(false);
    expect(viewer.getPersistedPluginOverrideIds()).not.toContain('example-toggle-ext');
  });

  it('its own modes still decide per mode (participation is not display)', async () => {
    const { viewer, modes, load } = createExtensionViewer();
    const ext = counting('example-planner-ext', { modes: ['planner'] });
    registerDocumentPlugins(viewer, 'some-other-plugin');
    await loadCustomerExtensions(viewer, async () => ({ plugins: [() => ext.plugin] }));
    // Registered at boot (null mode), then the workspace mode is applied — as in main.ts.
    modes.setMode('hmi');
    await load(loadResult(['some-other-plugin']));
    expect(ext.loads, 'outside its mode').toHaveLength(0);
    modes.setMode('planner');
    expect(ext.loads, 'replayed when its mode is entered').toHaveLength(1);
  });
});
