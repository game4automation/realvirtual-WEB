// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2329 §9 `ext-load-isolation.test.ts` (R5/R6) — every stage of an extension load fails
 * on its own:
 *  - module evaluation throws (a real dynamic import of a throwing module): one entry, nothing
 *    of that module registered, the viewer and a later extension load still work;
 *  - a factory ("constructor") throws: the NEXT factory of the same extension still registers;
 *  - `init` throws (which `viewer.use()` swallows itself): the plugin is withdrawn — inactive,
 *    disposed, not in the registry — and the next plugin registers.
 * Plus the contract checks of the entry: factories not instances, a `plugins` array, a plugin
 * with an id, no duplicate id.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { loadCustomerExtensions, type RVExtensionModule } from '../src/core/rv-extension-loader';
import { resetModeStorage } from './helpers/core-toggle-viewer';
import { createExtensionViewer, extensionProblems, resetExtensionProblems } from './helpers/ext-test-viewer';

beforeEach(() => {
  resetModeStorage();
  resetExtensionProblems();
});

const ok = (id: string): RVViewerPlugin => ({ id });

describe('customer extension: failure isolation per stage (plan-2329 R5/R6)', () => {
  it('module evaluation throws: one module entry, nothing registered, the next load still works', async () => {
    const { viewer } = createExtensionViewer();

    const failed = await loadCustomerExtensions(viewer, () => import('./fixtures/ext-failing/module-throws'));
    expect(failed.loaded).toEqual([]);
    expect(failed.failed).toEqual([
      expect.objectContaining({ stage: 'module', name: 'entry' }),
    ]);
    expect(failed.failed[0]!.message).toContain('module evaluation failed');
    expect(viewer.getPlugins().some((p) => p.id === 'never-registered')).toBe(false);
    expect(extensionProblems().map((p) => p.id)).toEqual(['extension-load-failed:module:entry']);

    const next = await loadCustomerExtensions(viewer, async () => ({ plugins: [() => ok('example-next')] }));
    expect(next.loaded).toEqual(['example-next']);
  });

  it('a throwing factory fails alone; the next factory registers', async () => {
    const { viewer } = createExtensionViewer();
    const report = await loadCustomerExtensions(viewer, async () => ({
      plugins: [
        () => { throw new Error('example extension: constructor failed'); },
        () => ok('example-second'),
      ],
    }));
    expect(report.failed).toEqual([
      { stage: 'factory', name: 'plugins[0]', message: 'example extension: constructor failed' },
    ]);
    expect(report.loaded).toEqual(['example-second']);
    expect(viewer.getPluginOrigin('example-second')).toBe('extension');
  });

  it('a throwing init withdraws that plugin (disposed, not registered); the next one registers', async () => {
    const { viewer } = createExtensionViewer();
    const dispose = vi.fn();
    const broken: RVViewerPlugin = {
      id: 'example-init-broken',
      init() { throw new Error('example extension: init failed'); },
      dispose,
    };
    const report = await loadCustomerExtensions(viewer, async () => ({
      plugins: [() => broken, () => ok('example-after-init')],
    }));
    expect(report.failed).toEqual([
      { stage: 'init', name: 'example-init-broken', message: 'example extension: init failed' },
    ]);
    expect(report.loaded).toEqual(['example-after-init']);
    expect(viewer.getPlugins().map((p) => p.id)).toEqual(['example-after-init']);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(viewer.getPluginOrigin('example-init-broken')).toBe('unknown');
    // The loader's init observer is not left on the instance.
    expect(Object.prototype.hasOwnProperty.call(broken, 'init')).toBe(true);
    expect(() => broken.init!(viewer)).toThrow('example extension: init failed');
  });

  it('an init observer does not change a plugin whose init succeeds', async () => {
    const { viewer } = createExtensionViewer();
    class ExamplePlugin implements RVViewerPlugin {
      readonly id = 'example-proto-init';
      inits = 0;
      init(): void { this.inits++; }
    }
    const plugin = new ExamplePlugin();
    const report = await loadCustomerExtensions(viewer, async () => ({ plugins: [() => plugin] }));
    expect(report.loaded).toEqual(['example-proto-init']);
    expect(plugin.inits).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(plugin, 'init')).toBe(false);
  });

  it('refuses an instance instead of a factory, and a factory without a plugin id', async () => {
    const { viewer } = createExtensionViewer();
    const mod = { plugins: [ok('example-instance'), () => ({}), () => ok('example-good')] } as unknown as RVExtensionModule;
    const report = await loadCustomerExtensions(viewer, async () => mod);
    expect(report.failed.map((f) => [f.stage, f.name])).toEqual([
      ['factory', 'plugins[0]'],
      ['factory', 'plugins[1]'],
    ]);
    expect(report.failed[0]!.message).toContain('not a function');
    expect(report.loaded).toEqual(['example-good']);
  });

  it('refuses a plugins export that is not an array', async () => {
    const { viewer } = createExtensionViewer();
    const report = await loadCustomerExtensions(viewer, async () => ({ plugins: 'nope' } as unknown as RVExtensionModule));
    expect(report.failed).toEqual([expect.objectContaining({ stage: 'module', name: 'entry' })]);
  });

  it('refuses a duplicate plugin id and keeps the plugin already registered', async () => {
    const { viewer } = createExtensionViewer();
    const first: RVViewerPlugin = { id: 'example-dup' };
    viewer.use(first, 'core');
    const report = await loadCustomerExtensions(viewer, async () => ({ plugins: [() => ok('example-dup')] }));
    expect(report.failed).toEqual([expect.objectContaining({ stage: 'register', name: 'example-dup' })]);
    expect(viewer.getPlugin('example-dup')).toBe(first);
    expect(viewer.getPluginOrigin('example-dup')).toBe('core');
  });
});
