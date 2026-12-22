// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 §9 `ext-load-failure.test.ts` — a throwing extension plugin becomes ONE Problems
 * entry naming the plugin, and the viewer keeps running: other plugins stay registered and
 * still receive the model.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { EXTENSION_LOAD_FAILED_CODE, loadCustomerExtensions } from '../src/core/rv-extension-loader';
import { loadResult, resetModeStorage } from './helpers/core-toggle-viewer';
import { createExtensionViewer, extensionProblems, resetExtensionProblems } from './helpers/ext-test-viewer';

beforeEach(() => {
  resetModeStorage();
  resetExtensionProblems();
});

describe('customer extension: a throwing plugin (plan-2329)', () => {
  it('reports a Problems entry with the plugin name and leaves the viewer running', async () => {
    const { viewer, modes, load } = createExtensionViewer();
    modes.setMode('hmi');
    const coreLoads: string[] = [];
    viewer.use({ id: 'example-core', onModelLoaded: () => { coreLoads.push('loaded'); } }, 'core');

    const report = await loadCustomerExtensions(viewer, async () => ({
      plugins: [
        () => ({
          id: 'example-broken-extension',
          init() { throw new Error('example extension: init failed'); },
        } satisfies RVViewerPlugin),
      ],
    }));

    expect(report.loaded).toEqual([]);
    expect(report.failed).toEqual([
      { stage: 'init', name: 'example-broken-extension', message: 'example extension: init failed' },
    ]);
    const problems = extensionProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      id: `${EXTENSION_LOAD_FAILED_CODE}:init:example-broken-extension`,
      severity: 'error',
      code: EXTENSION_LOAD_FAILED_CODE,
    });
    expect(problems[0]!.title).toContain('example-broken-extension');
    expect(problems[0]!.detail).toContain('example extension: init failed');

    // The broken plugin is not left half-registered; the viewer runs on.
    expect(viewer.getPlugins().map((p) => p.id)).toEqual(['example-core']);
    await load(loadResult());
    expect(coreLoads).toEqual(['loaded']);
  });

  it('a model load after the failure does not retire the entry (app-start problem, not document)', async () => {
    const { viewer, load, clear } = createExtensionViewer();
    await loadCustomerExtensions(viewer, async () => ({
      plugins: [() => { throw new Error('example extension: constructor failed'); }],
    }));
    expect(extensionProblems()).toHaveLength(1);
    await load(loadResult());
    clear();
    await load(loadResult());
    expect(extensionProblems()).toHaveLength(1);
  });
});
