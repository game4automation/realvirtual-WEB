// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 §9 `ext-lifecycle.test.ts` (B4, plugins 3 and 4) — the example extension plugin,
 * loaded through the real loader, follows the load and releases what it built:
 *  - `init` inspects no model content (plugins 3): nothing is built before a model arrives;
 *  - model change: the per-model marker and the per-placement entries go on clear, come back
 *    with the next model;
 *  - late placements (`layout-content-added` after `model-loaded`) are built per placement;
 *  - disable/enable through the plugin toggle: released on deactivation (plugins 4), the model
 *    marker restored on activation, placements arriving while it is off are not built;
 *  - removal disposes the subscription.
 */

import { Object3D } from 'three';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadCustomerExtensions } from '../src/core/rv-extension-loader';
import { loadResult, resetModeStorage } from './helpers/core-toggle-viewer';
import { createExtensionViewer, registerDocumentPlugins, resetExtensionProblems } from './helpers/ext-test-viewer';
import type { ExampleExtensionPlugin } from './fixtures/ext-example/index';

const ID = 'example-extension';

beforeEach(() => {
  resetModeStorage();
  resetExtensionProblems();
});

async function setup() {
  const harness = createExtensionViewer();
  harness.modes.setMode('hmi');
  const report = await loadCustomerExtensions(harness.viewer, () => import('./fixtures/ext-example/index'));
  expect(report.loaded).toEqual([ID]);
  const plugin = harness.viewer.getPlugin<ExampleExtensionPlugin>(ID)!;
  const place = () => {
    const root = new Object3D();
    harness.events.emit('layout-content-added', { root });
    return `placement:${root.uuid}`;
  };
  return { ...harness, plugin, place };
}

describe('customer extension: lifecycle of the example plugin (plan-2329 B4)', () => {
  it('builds nothing in init (plugins 3)', async () => {
    const { plugin } = await setup();
    expect(plugin.calls.init).toBe(1);
    expect([...plugin.built]).toEqual([]);
  });

  it('releases model and late placements on model change, rebuilds with the next model (plugins 4)', async () => {
    const { viewer, plugin, load, clear, place } = await setup();
    registerDocumentPlugins(viewer, 'some-other-plugin');
    await load(loadResult());
    const late = place();
    expect(plugin.built).toEqual(new Set(['model', late]));

    clear();
    expect([...plugin.built]).toEqual([]);
    expect(plugin.calls.cleared).toBe(1);

    await load(loadResult(['some-other-plugin']));
    expect([...plugin.built]).toEqual(['model']);
    const second = place();
    expect(plugin.built.has(second)).toBe(true);
    expect(plugin.built.has(late)).toBe(false);
  });

  it('releases on deactivation through the toggle and restores on activation', async () => {
    const { viewer, plugin, load, place } = await setup();
    await load(loadResult());
    place();

    viewer.setPluginUserEnabled(ID, false);
    expect(plugin.calls.deactivated).toBe(1);
    expect([...plugin.built]).toEqual([]);
    place();
    expect([...plugin.built], 'a placement while switched off builds nothing').toEqual([]);

    viewer.setPluginUserEnabled(ID, true);
    expect(plugin.calls.activated).toBe(1);
    expect([...plugin.built]).toEqual(['model']);
    const after = place();
    expect(plugin.built.has(after)).toBe(true);
  });

  it('removal disposes the placement subscription', async () => {
    const { viewer, plugin, load, place } = await setup();
    await load(loadResult());
    expect(viewer.removePlugin(ID)).toBe(true);
    const before = plugin.calls.placements;
    place();
    expect(plugin.calls.placements).toBe(before);
    expect([...plugin.built]).toEqual([]);
  });
});
