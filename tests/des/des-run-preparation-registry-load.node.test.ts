// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { clearAllProblems, getProblem } from '../../src/core/hmi/problems-store';

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../../src/core/rv-run-preparation-registry.ts?rv-retry=1');
  clearAllProblems();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), { features: null as unknown as FeatureLoader });
  const features = viewer.features = new FeatureLoader(viewer as never);
  const context = new PluginContextImpl(viewer as never).forPlugin('probe');
  // Control only transport, retaining the real adoption, readiness and teardown.
  const chunk = Reflect.get(features, '_runRegistry') as {
    def: { load(): Promise<typeof import('../../src/core/rv-run-preparation-registry')> };
  };
  const load = vi.spyOn(chunk.def, 'load');
  return { viewer, features, context, load };
}

describe('deferred run-preparation registry', () => {
  it('adopts an owner registered while the registry import is pending and shares its preload', async () => {
    const { features, context, load } = setup();
    const importing = deferred(), entered = deferred(), loading = deferred(), preloadEntered = deferred();
    load.mockImplementation(async () => {
      entered.resolve(); await importing.promise;
      return import('../../src/core/rv-run-preparation-registry');
    });
    const early = vi.fn(async () => {});
    context.registerRunPreparation('early', { preload: early, prepare() {} });
    expect(() => context.registerRunPreparation('early', { prepare() {} })).toThrow('Duplicate run preparation');
    expect(features.runHooks.registry).toBeNull(); expect(features.runCodeReady).toBe(false);
    const first = features.preloadAll(), second = features.preloadAll();
    await entered.promise;
    const late = vi.fn(() => { preloadEntered.resolve(); return loading.promise; });
    context.registerRunPreparation('late', { preload: late, prepare() {} });
    expect(features.runHooks.registry).toBeNull(); expect(features.runCodeReady).toBe(false);
    importing.resolve(); await preloadEntered.promise;
    expect(features.runCodeReady).toBe(false);
    loading.resolve(); await Promise.all([first, second]);
    expect(features.runHooks.registry!.snapshot().map(([id]) => id)).toEqual(['early', 'late']);
    expect(early).toHaveBeenCalledOnce(); expect(late).toHaveBeenCalledOnce();
    expect(features.runCodeReady).toBe(true);
  });

  it.each(['handle', 'disabled', 'user-disabled', 'removed'] as const)
    ('does not resurrect an owner removed by %s before import completes', async kind => {
      const { viewer, features, context, load } = setup();
      const importing = deferred(), entered = deferred();
      load.mockImplementation(async () => {
        entered.resolve(); await importing.promise;
        return import('../../src/core/rv-run-preparation-registry');
      });
      const stale = vi.fn(async () => {});
      const off = context.registerRunPreparation('owner', { preload: stale, prepare() {} });
      const pending = features.preloadAll(); await entered.promise;
      if (kind === 'handle') off();
      else viewer.emit('plugins-changed', { id: 'probe', kind });
      expect(features.runHooks.registry).toBeNull();
      expect(features.runHooks.pending.size).toBe(0); expect(features.runCodeReady).toBe(true);
      importing.resolve(); await pending;
      expect(features.runHooks.registry!.get('owner')).toBeUndefined();
      expect(stale).not.toHaveBeenCalled();
      const replacement = vi.fn(async () => {});
      context.registerRunPreparation('owner', { preload: replacement, prepare() {} });
      off(); await features.preloadAll();
      expect(features.runHooks.registry!.get('owner')!.hook.preload).toBe(replacement);
      expect(replacement).toHaveBeenCalledOnce();
    });

  it('reports a failed registry import and retries on the next call', async () => {
    const { features, context, load } = setup();
    load.mockRejectedValueOnce(new Error('registry transport failed'));
    const preload = vi.fn(async () => {});
    context.registerRunPreparation('owner', { preload, prepare() {} });
    await features.preloadAll();
    expect(getProblem('run-preload:registry')?.detail).toContain('registry transport failed');
    expect(features.runHooks.registry).toBeNull(); expect(features.runCodeReady).toBe(false);
    expect(preload).not.toHaveBeenCalled();
    await features.preloadAll();
    expect(load).toHaveBeenCalledTimes(2); expect(preload).toHaveBeenCalledOnce();
    expect(features.runCodeReady).toBe(true); expect(getProblem('run-preload:registry')).toBeUndefined();
  });

  it('retries a browser-reported failed chunk through the existing URL cache-bust path', async () => {
    const { features, context, load } = setup();
    const retry = vi.fn(() => vi.importActual<typeof import('../../src/core/rv-run-preparation-registry')>(
      '../../src/core/rv-run-preparation-registry'));
    vi.doMock('../../src/core/rv-run-preparation-registry.ts?rv-retry=1', retry);
    load.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: ./rv-run-preparation-registry.ts'));
    const preload = vi.fn(async () => {});
    context.registerRunPreparation('owner', { preload, prepare() {} });
    await features.preloadAll();
    expect(features.runCodeReady).toBe(false); expect(getProblem('run-preload:registry')).toBeDefined();
    await features.preloadAll();
    expect(retry).toHaveBeenCalledOnce(); expect(load).toHaveBeenCalledOnce();
    expect(preload).toHaveBeenCalledOnce(); expect(features.runCodeReady).toBe(true);
    expect(getProblem('run-preload:registry')).toBeUndefined();
    await features.preloadAll();
    expect(retry).toHaveBeenCalledOnce(); expect(preload).toHaveBeenCalledOnce();
  });
});
