// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 §9 `ext-plugin-load.test.ts` — a customer extension with one plugin and one
 * component type loads through the real loader: the module is evaluated by a real dynamic
 * import (its component registers at import time), the plugin factory runs once, the plugin is
 * registered with origin `extension` and receives the model. The stub behind `@rv-ext` loads
 * nothing (F4).
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { getConsumedFieldsFromSchema, getRegisteredSchema } from '../src/core/engine/rv-component-registry';
import { loadCustomerExtensions } from '../src/core/rv-extension-loader';
import { loadResult, resetModeStorage } from './helpers/core-toggle-viewer';
import { createExtensionViewer, extensionProblems, resetExtensionProblems } from './helpers/ext-test-viewer';
// Type only: the fixture module must be evaluated FIRST by the loader's dynamic import, so the
// schema check below proves registration at import time of the extension.
import type { ExampleExtensionPlugin } from './fixtures/ext-example/index';

const EXAMPLE_COMPONENT_TYPE = 'ExampleExtensionCounter';
const EXAMPLE_PLUGIN_ID = 'example-extension';

beforeEach(() => {
  resetModeStorage();
  resetExtensionProblems();
});

describe('customer extension: plugin + component (plan-2329)', () => {
  it('registers the plugin with origin extension and the component schema at import time', async () => {
    const { viewer, modes, load } = createExtensionViewer();
    modes.setMode('hmi');
    expect(getRegisteredSchema(EXAMPLE_COMPONENT_TYPE), 'registered before the extension loaded').toBeUndefined();

    const report = await loadCustomerExtensions(viewer, () => import('./fixtures/ext-example/index'));

    expect(report.failed).toEqual([]);
    expect(report.loaded).toEqual([EXAMPLE_PLUGIN_ID]);
    expect(extensionProblems()).toEqual([]);
    expect(viewer.getPluginOrigin(EXAMPLE_PLUGIN_ID)).toBe('extension');

    const plugin = viewer.getPlugin<ExampleExtensionPlugin>(EXAMPLE_PLUGIN_ID)!;
    expect(plugin).toBeDefined();
    expect(plugin.calls.init).toBe(1);

    // The component type exists for the inspector, ADD COMPONENT and the validator's CONSUMED list.
    const schema = getRegisteredSchema(EXAMPLE_COMPONENT_TYPE);
    expect(schema?.StepLength).toMatchObject({ type: 'number', unit: 'mm', default: 10 });
    expect(schema?.Start).toMatchObject({ type: 'componentRef', signal: 'PLCOutputBool' });
    expect(getConsumedFieldsFromSchema(EXAMPLE_COMPONENT_TYPE)).toEqual(
      expect.arrayContaining(['StepLength', 'Label', 'Start']),
    );

    await load(loadResult());
    expect(plugin.calls.loaded).toBe(1);
    expect(plugin.built.has('model')).toBe(true);
  });

  it('the @rv-ext stub of this checkout loads nothing and reports nothing', async () => {
    const { viewer } = createExtensionViewer();
    const before = viewer.getPlugins().length;

    const report = await loadCustomerExtensions(viewer, () => import('@rv-ext'));

    expect(report).toEqual({ loaded: [], failed: [] });
    expect(viewer.getPlugins().length).toBe(before);
    expect(extensionProblems()).toEqual([]);
  });

  it('an entry without a plugins export is valid (components only)', async () => {
    const { viewer } = createExtensionViewer();
    const report = await loadCustomerExtensions(viewer, async () => ({}));
    expect(report).toEqual({ loaded: [], failed: [] });
  });
});
