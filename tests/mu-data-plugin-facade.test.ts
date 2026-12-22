// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginContextImpl, type PluginContext } from '../src/core/rv-plugin-context';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import type { MUDataPlugin } from '../src/features/mu-data.body';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const off of cleanups.splice(0).reverse()) off(); setRemoteOwnershipActive(false); resetProblemsForTests(); });

function world() {
  setRemoteOwnershipActive(false);
  let runtime: MUDataPlugin | undefined;
  const events = new EventEmitter<ViewerEvents>();
  const viewer = Object.assign(events, { getPlugin: (id: string) => id === 'mu-data-runtime' ? runtime : undefined }) as unknown as RVViewer;
  const context = new PluginContextImpl(viewer).forPlugin('data-user');
  const features = new FeatureLoader(viewer);
  const load = vi.fn(async () => {
    const { MUDataPlugin } = await import('../src/features/mu-data.body');
    return { activate: () => {
      runtime = new MUDataPlugin();
      runtime.init(viewer, { events, simulationMode: 'continuous', overlay: { release() {} } } as unknown as PluginContext);
      cleanups.push(() => runtime?.dispose());
    } };
  });
  features.define({ id: 'mu-data', label: 'MU data', origin: 'core', activation: [], load });
  Object.assign(viewer, { features });
  return { context, viewer, load, runtime: () => runtime! };
}

describe('MU data PluginContext facade (plan-2396)', () => {
  it('exposes live dependency activity through a retained facade across disable and reactivation', async () => {
    const h = world(); await h.context.ensureFeature('mu-data');
    const facade = h.context.muData!;
    expect(facade.active).toBe(true);
    expect(facade.get(404, '')).toBeUndefined(); // a missing document is not an undeclared scalar
    h.runtime().onDeactivate(); expect(facade.active).toBe(false);
    h.runtime().onActivate(); expect(facade.active).toBe(true);
    h.runtime().dispose(); expect(facade.active).toBe(false);
  });

  it.each(['disabled', 'user-disabled', 'removed'] as const)('releases only its runtime declarations on owner %s', async kind => {
    const h = world(); await h.context.ensureFeature('mu-data');
    const facade = h.context.muData!, store = h.runtime().handle.store;
    store.initialize(0, { Fields: [] });
    expect(facade.declareField('Code', 'Text', 'A')).toBe(true);
    expect(store.get(0, 'Code')).toBe('A');
    h.viewer.emit('plugins-changed', { id: 'unrelated', kind });
    expect(store.get(0, 'Code')).toBe('A');
    h.viewer.emit('plugins-changed', { id: 'data-user', kind });
    expect(store.fields(0)).toEqual([]); expect(store.get(0, ['Code'])).toBeUndefined();
    expect(facade.declareField('Code', 'Int', 2)).toBe(true);
    expect(store.get(0, 'Code')).toBe(2);
    facade.releaseDeclarations(); facade.releaseDeclarations();
    expect(store.fields(0)).toEqual([]);
  });

  it('shares identical declarations between plugin owners until the last release, preserving authored fields', async () => {
    const h = world(); await h.context.ensureFeature('mu-data');
    const first = h.context.muData!;
    const second = new PluginContextImpl(h.viewer).forPlugin('other-data-user').muData!;
    const store = h.runtime().handle.store;
    store.initialize(0, { Fields: [] });
    store.initialize(1, { Fields: [{ Name: 'Code', Type: 'Text', Default: 'authored', ShowOnLabel: false }] });
    expect(first.declareField('Code', 'Text', 'A')).toBe(true);
    expect(second.declareField('Code', 'Text', 'A')).toBe(true);
    expect(second.declareField('Code', 'Int', 1)).toBe(false);
    expect(second.declareField('Code', 'Text', 'conflicting')).toBe(false);
    first.set(0, 'Code', 'written');
    first.releaseDeclarations(); first.releaseDeclarations();
    expect(store.fields(0).map(field => field.Name)).toEqual(['Code']);
    expect(first.get(0, 'Code')).toBe('written');
    expect(second.get(1, 'Code')).toBe('authored');
    store.initialize(2, { Fields: [] });
    expect(second.get(2, 'Code')).toBe('A');
    second.releaseDeclarations();
    expect(store.fields(0)).toEqual([]); expect(store.get(0, ['Code'])).toBeUndefined();
    expect(store.fields(2)).toEqual([]); expect(store.get(2, ['Code'])).toBeUndefined();
    expect(store.fields(1).map(field => field.Name)).toEqual(['Code']);
    expect(store.get(1, 'Code')).toBe('authored');
  });

  it('releases all declaration origins on model teardown and feature disposal, retaining them on reset', async () => {
    const h = world(); await h.context.ensureFeature('mu-data');
    const runtime = h.runtime(), store = runtime.handle.store, facade = h.context.muData!;
    expect(facade.declareField('Code', 'Text', 'A')).toBe(true);
    store.clear(); store.initialize(0, { Fields: [] });
    expect(store.get(0, 'Code')).toBe('A');
    store.declareField('Other', 'Text', 'old', 'external owner');
    runtime.onModelCleared();
    expect(facade.declareField('Code', 'Int', 7)).toBe(true);
    expect(store.declareField('Other', 'Bool', false, 'new owner')).toBe(true);
    store.initialize(0, { Fields: [] }); expect(store.get(0, 'Code')).toBe(7);
    runtime.dispose();
    expect(store.declareField('Code', 'Bool', false, 'after disposal')).toBe(true);
    store.initialize(1, { Fields: [] }); expect(store.get(1, 'Code')).toBe(false);
    expect(store.get(1, ['Other'])).toBeUndefined();
  });

  it('is null until ensureFeature and delegates paths, copies, queries and every accepted write', async () => {
    const h = world();
    expect(h.context.muData).toBeNull(); expect(h.load).not.toHaveBeenCalled();
    await h.context.ensureFeature('mu-data');
    const facade = h.context.muData!;
    expect(facade).not.toBeNull(); expect(h.context.muData).toBe(facade);
    const store = h.runtime().handle.store;
    store.initialize(0, { Fields: [], Data: '{"order":{"items":[]}}' });
    const callback = vi.fn(); const off = facade.onChange(callback); cleanups.push(off);
    const input = { id: 7, tags: ['new'] };
    facade.set(0, 'order.items[0]', input); input.tags.push('outside');
    const output = facade.get(0, 'order.items[0]') as typeof input; output.tags.push('outside');
    expect(facade.get(0, 'order.items[0]')).toEqual({ id: 7, tags: ['new'] });
    facade.set(0, 'order.items[0].id', 7);
    expect(callback.mock.calls.map(([change]) => change)).toEqual([
      { id: 0, path: ['order', 'items', 0], changed: true, writer: 'plugin:data-user' },
      { id: 0, path: ['order', 'items', 0, 'id'], changed: false, writer: 'plugin:data-user' },
    ]);
    expect(facade.find('order.items[0].id', 7)).toEqual({ matches: [{ muId: 0, value: 7 }], total: 1, truncated: false });
    expect(facade.find('order.items')).toMatchObject({ total: 1 });
    const results = facade.find('order.items');
    (results.matches[0].value as unknown[]).push('outside');
    expect(facade.get(0, 'order.items')).toEqual([{ id: 7, tags: ['new'] }]);
    expect(() => facade.set(0, 'order.items[3]', null)).toThrow();
    expect(callback).toHaveBeenCalledTimes(2);
    off(); off(); facade.set(0, 'order.items[0].id', 8);
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it.each(['disabled', 'user-disabled', 'removed'] as const)('releases consumer subscriptions on %s', async kind => {
    const h = world(); await h.context.ensureFeature('mu-data');
    const store = h.runtime().handle.store; store.initialize(0, { Fields: [], Data: '{"x":0}' });
    const callback = vi.fn(); const off = h.context.muData!.onChange(callback);
    h.viewer.emit('plugins-changed', { id: 'another-plugin', kind });
    store.set(0, 'x', 1); expect(callback).toHaveBeenCalledTimes(1);
    h.viewer.emit('plugins-changed', { id: 'data-user', kind });
    store.set(0, 'x', 2); expect(callback).toHaveBeenCalledTimes(1); off();
    const next = vi.fn(); cleanups.push(h.context.muData!.onChange(next));
    store.set(0, 'x', 3); expect(next).toHaveBeenCalledTimes(1);
  });

  it('releases model and direct feature-disposal subscriptions without stale callbacks on reload', async () => {
    const h = world(); await h.context.ensureFeature('mu-data');
    const runtime = h.runtime(), store = runtime.handle.store, facade = h.context.muData!;
    store.initialize(0, { Fields: [], Data: '{"x":0}' });
    const first = vi.fn(); const off = facade.onChange(first);
    h.viewer.emit('model-cleared');
    store.set(0, 'x', 1); expect(first).not.toHaveBeenCalled(); off();
    const second = vi.fn(); facade.onChange(second);
    runtime.onModelCleared(); store.initialize(0, { Fields: [], Data: '{"x":0}' });
    store.set(0, 'x', 1); expect(second).not.toHaveBeenCalled();
    const third = vi.fn(); facade.onChange(third);
    runtime.dispose(); store.initialize(0, { Fields: [], Data: '{"x":0}' });
    store.set(0, 'x', 1); expect(third).not.toHaveBeenCalled();
  });
});
