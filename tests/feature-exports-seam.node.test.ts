// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { EventEmitter } from '../src/core/rv-events';
import { PluginContextImpl, type PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { exportProviderRegistry as registry, type DocumentExportProvider } from '../src/core/export/rv-export-provider';
import { sceneFileExports } from '../src/core/hmi/scene/scene-document-view';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import type { ActiveDocumentFileExport } from '../src/core/editor/active-document-view';
import { resolveFileExportPresentation } from '../src/core/hmi/scene/document-file-export-presentation';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function provider(id: string, order = 30): DocumentExportProvider {
  return {
    id, label: `Export ${id}`, order,
    modes: vi.fn(() => [{ id: 'file', label: 'File', fileName: `${id}.bin`, mime: 'application/octet-stream' }]),
    run: vi.fn(async () => ({ bytes: new Uint8Array([1]), fileName: `${id}.bin`, mime: 'application/octet-stream', stats: {} })),
  };
}

function harness() {
  const viewer = new EventEmitter<ViewerEvents>() as RVViewer;
  Object.assign(viewer, { features: new FeatureLoader(viewer) });
  viewer._pluginContext = new PluginContextImpl(viewer);
  return viewer;
}

const owners = ['fixture-a', 'fixture-b'];
function fixture(viewer: RVViewer, owner = owners[0], id = 'mesh', overrides: Partial<FeatureDefinition> = {}) {
  let unregister: () => void = () => {};
  const activate = vi.fn((_viewer: RVViewer, context?: PluginContext) => {
    unregister = context!.registerExportProvider(provider(id));
  });
  const load = vi.fn(async () => ({ activate }));
  viewer.features.define({
    id: owner, label: owner, activation: [`command:export.${id}`], origin: 'community',
    exports: [{ id, label: `Export ${id}`, order: 30 }], load, ...overrides,
  });
  return { load, activate, get unregister() { return unregister; } };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const owner of owners) registry.removeOwner(owner);
  for (const entry of registry.list()) registry.unregister(entry.id);
  vi.restoreAllMocks();
});

describe('feature exports seam (plan-2652, 9.15 / 9.20)', () => {
  it('rolls back registrations on activation failure and retries the body on the next click', async () => {
    const viewer = harness();
    const activate = vi.fn((_viewer, context) => {
      context.registerExportProvider(provider('mesh'));
      if (activate.mock.calls.length === 1) throw new Error('activation failed');
    });
    fixture(viewer, owners[0], 'mesh', { load: async () => ({ activate }) });
    await expect(registry.resolve('mesh')).rejects.toThrow('activation failed');
    expect(registry.get('mesh')).toBeUndefined();
    await expect(registry.resolve('mesh')).resolves.toMatchObject({ id: 'mesh' });
    expect(activate).toHaveBeenCalledTimes(2);
  });

  it('a concurrent click cannot receive a provisional provider from a discarded activation', async () => {
    const viewer = harness();
    const entered = deferred(), gate = deferred();
    let current = true, delivered = false;
    fixture(viewer, owners[0], 'mesh', { load: async () => ({ activate: async (_viewer, context) => {
      context!.registerExportProvider(provider('mesh')); entered.release(); await gate.promise;
    } }) });
    const first = registry.resolve('mesh', () => current);
    const rejectedFirst = expect(first).rejects.toThrow('unavailable');
    await entered.promise;
    const second = registry.resolve('mesh', () => current).then(value => { delivered = true; return value; });
    const outcome = second.then(() => 'resolved', () => 'rejected');
    await new Promise(resolve => setTimeout(resolve, 0));
    current = false; gate.release();
    await rejectedFirst;
    expect(await outcome).toBe('rejected');
    expect(delivered).toBe(false);
    expect(registry.get('mesh')).toBeUndefined();
  });

  it('rejects a loaded provider whose owner is no longer live', async () => {
    const viewer = harness(); fixture(viewer); await registry.resolve('mesh');
    registry.owners.get(owners[0])!.current = () => false;
    await expect(registry.resolve('mesh')).rejects.toThrow('unavailable');
  });
  it('lists two features and binds menu entries without importing or activating; absent features stay absent', () => {
    const viewer = harness();
    const a = fixture(viewer);
    const b = fixture(viewer, owners[1], 'archive');
    expect(registry.list().map(e => e.id)).toEqual(['archive', 'mesh']);
    expect(registry.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'mesh', owner: owners[0], declared: true }),
    ]));
    // Building the card's menu and command discovery are reads only.
    const exports = sceneFileExports({} as SceneStore, 'Document', registry, viewer).exports!;
    expect(exports.map(e => e.id)).toEqual(['archive', 'mesh']);
    expect(viewer.features.statuses().map(e => e.state)).toEqual(['declared', 'declared']);
    expect(registry.get('mesh')).toBeUndefined();
    expect(registry.list().some(e => e.id === 'missing')).toBe(false);
    expect(a.load).not.toHaveBeenCalled();
    expect(b.load).not.toHaveBeenCalled();
    expect(a.activate).not.toHaveBeenCalled();
    expect(b.activate).not.toHaveBeenCalled();
  });

  it('two concurrent clicks share one ensure and activation; the loaded provider replaces its declaration', async () => {
    const viewer = harness();
    const a = fixture(viewer);
    const ensure = vi.spyOn(viewer.features, 'ensure');
    const exp = sceneFileExports({} as SceneStore, 'Document', registry, viewer).exports![0];
    const [first, second] = await Promise.all([exp.resolve!(), exp.resolve!()]);
    expect(first.id).toBe('mesh');
    expect(second.id).toBe('mesh');
    expect(first.modes()).toHaveLength(1);
    expect(a.load).toHaveBeenCalledTimes(1);
    expect(a.activate).toHaveBeenCalledTimes(1);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure).toHaveBeenCalledWith(owners[0], 'command:export.mesh', expect.any(Function));
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]).toMatchObject({ id: 'mesh', owner: owners[0] });
    expect(registry.list()[0]).not.toHaveProperty('declared');
  });

  it('a command dispatch and a click share feature activation; discovery does not activate', async () => {
    const viewer = harness();
    const a = fixture(viewer, owners[1], 'archive');
    const commands = new CommandRegistry();
    const impl = { enabled: () => true as const, run: async () => (await registry.resolve('archive')).id };
    commands.register({ id: 'export.archive', label: 'Export archive', scope: 'none', readOnly: true,
      available: true, unavailableReason: '', argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    expect(commands.get('export.archive')?.label).toBe('Export archive');
    expect(a.load).not.toHaveBeenCalled();
    const [result] = await Promise.all([
      commands.execute('export.archive', {}, { viewer, origin: 'ui' }),
      registry.resolve('archive'),
    ]);
    expect(result).toMatchObject({ ok: true, value: 'archive' });
    expect(a.activate).toHaveBeenCalledTimes(1);
    expect(viewer.features.statuses()[0].trigger).toBe('command:export.archive');
  });

  it('unregister falls back to declared and the next click reactivates the cached body', async () => {
    const viewer = harness();
    const a = fixture(viewer);
    await registry.resolve('mesh');
    const unregister = a.unregister;
    unregister();
    expect(registry.list()[0]).toMatchObject({ id: 'mesh', declared: true });
    await registry.resolve('mesh');
    expect(a.load).toHaveBeenCalledTimes(1);
    expect(a.activate).toHaveBeenCalledTimes(2);
    // A disposer from the previous registration cannot remove the replacement.
    unregister();
    expect(registry.list()).toHaveLength(1);
  });

  it('accepts a replacement from an active owner and ignores the earlier provider disposer', async () => {
    const viewer = harness();
    const a = fixture(viewer);
    await registry.resolve('mesh');
    const unregister = viewer._pluginContext.forPlugin(owners[0]).registerExportProvider(provider('mesh'));
    a.unregister();
    expect(registry.get('mesh')).toBeDefined();
    expect(registry.list()).toHaveLength(1);
    unregister();
    expect(registry.list()[0]).toMatchObject({ declared: true });
  });

  it.each(['disabled', 'user-disabled', 'removed'] as const)('owner %s removes declared and loaded entries', async kind => {
    const viewer = harness();
    fixture(viewer);
    fixture(viewer, owners[1], 'archive');
    await registry.resolve('mesh');
    viewer.emit('plugins-changed', { id: owners[0], kind });
    viewer.emit('plugins-changed', { id: owners[1], kind });
    expect(registry.list()).toEqual([]);
    await expect(registry.resolve('mesh')).rejects.toThrow('unavailable');
  });

  it('orders declarations and eager providers by order then id regardless of label or load state', async () => {
    const viewer = harness();
    fixture(viewer, owners[0], 'z', { exports: [{ id: 'z', label: 'A', order: 30 }] });
    fixture(viewer, owners[1], 'a', { exports: [{ id: 'a', label: 'Z', order: 30 }] });
    registry.register(provider('eager', 20));
    const ids = () => registry.list().map(e => e.id);
    expect(ids()).toEqual(['eager', 'a', 'z']);
    await registry.resolve('z');
    expect(ids()).toEqual(['eager', 'a', 'z']);
  });

  it('late definitions notify subscribers and replacement removes obsolete declarations and loaded providers', async () => {
    const viewer = harness();
    const changed = vi.fn();
    const off = registry.onChange(changed);
    try {
      fixture(viewer);
      expect(changed).toHaveBeenCalled();
      await registry.resolve('mesh');
      fixture(viewer, owners[0], 'replacement');
      expect(registry.list().map(e => e.id)).toEqual(['replacement']);
      expect(registry.get('mesh')).toBeUndefined();
      await registry.resolve('replacement');
      expect(registry.get('replacement')).toBeDefined();
    } finally { off(); }
  });

  it.each([false, true])('deactivation during import discards delivery; re-enable before settlement: %s', async early => {
    const viewer = harness();
    const gate = deferred();
    const activate = vi.fn(() => { viewer._pluginContext.forPlugin(owners[0]).registerExportProvider(provider('mesh')); });
    fixture(viewer, owners[0], 'mesh', { load: async () => { await gate.promise; return { activate }; } });
    const pending = registry.resolve('mesh');
    const rejection = expect(pending).rejects.toThrow('unavailable');
    await Promise.resolve();
    viewer.emit('plugins-changed', { id: owners[0], kind: 'disabled' });
    let restored: Promise<DocumentExportProvider> | undefined;
    if (early) {
      viewer.emit('plugins-changed', { id: owners[0], kind: 'enabled' });
      restored = registry.resolve('mesh');
    }
    gate.release();
    await rejection;
    if (restored) await restored;
    else {
      expect(activate).not.toHaveBeenCalled();
      expect(registry.list()).toEqual([]);
      viewer.emit('plugins-changed', { id: owners[0], kind: 'enabled' });
      await registry.resolve('mesh');
    }
    expect(activate).toHaveBeenCalledTimes(1);
    const loaded = registry.get('mesh');
    viewer.emit('plugins-changed', { id: owners[0], kind: 'user-enabled' });
    expect(registry.get('mesh')).toBe(loaded);
  });

  it('cleans up a provider registered before an activation is aborted', async () => {
    const viewer = harness();
    const entered = deferred(), gate = deferred();
    let current = true;
    fixture(viewer, owners[0], 'mesh', { load: async () => ({ activate: async (_viewer, context) => {
      context!.registerExportProvider(provider('mesh'));
      entered.release();
      await gate.promise;
    } }) });
    const pending = registry.resolve('mesh', () => current);
    const rejection = expect(pending).rejects.toThrow('unavailable');
    await entered.promise;
    expect(registry.get('mesh')).toBeUndefined();
    expect(registry.list()[0]).toMatchObject({ declared: true });
    current = false;
    gate.release();
    await rejection;
    expect(registry.get('mesh')).toBeUndefined();
    expect(registry.list()[0]).toMatchObject({ declared: true });
    expect(viewer.features.isActive(owners[0])).toBe(false);
  });

  it.each(['deactivate', 'abort', 'replace'] as const)('discards late context registrations after %s', async action => {
    const viewer = harness();
    const entered = deferred(), gate = deferred();
    let current = true;
    let late!: PluginContext;
    fixture(viewer, owners[0], 'mesh', { load: async () => ({ activate: async (_viewer, context) => {
      late = context!;
      entered.release();
      await gate.promise;
      late.registerExportProvider(provider('mesh'));
    } }) });
    const pending = registry.resolve('mesh', () => current);
    const rejection = expect(pending).rejects.toThrow('unavailable');
    await entered.promise;
    if (action === 'deactivate') viewer.emit('plugins-changed', { id: owners[0], kind: 'disabled' });
    if (action === 'abort') current = false;
    if (action === 'replace') fixture(viewer, owners[0], 'replacement');
    gate.release();
    await rejection;
    expect(registry.get('mesh')).toBeUndefined();
    if (action === 'deactivate') viewer.emit('plugins-changed', { id: owners[0], kind: 'enabled' });
    if (action === 'replace') await registry.resolve('replacement');
    // The old capability remains stale even after the owner has been restored.
    late.registerExportProvider(provider('mesh'));
    expect(registry.get('mesh')).toBeUndefined();
  });
});

describe('export presentation selection (9.19 core contract)', () => {
  function bound(overrides: Partial<ActiveDocumentFileExport> = {}): ActiveDocumentFileExport {
    const p = provider('custom');
    return { id: p.id, label: p.label, modes: () => p.modes({} as never), run: mode => p.run({} as never, mode), ...overrides };
  }
  it('resolves first and selects the custom dialog without probing standard modes', async () => {
    const Dialog = () => null;
    const modes = vi.fn(() => []);
    const present = vi.fn(async () => Dialog);
    const loaded = bound({ present, modes });
    const declaration = bound({ resolve: async () => loaded });
    expect(await resolveFileExportPresentation(declaration)).toEqual({ exp: loaded, Dialog, modes: [] });
    expect(present).toHaveBeenCalledTimes(1);
    expect(modes).not.toHaveBeenCalled();
  });
  it('keeps the standard dialog for providers without present', async () => {
    const exp = bound();
    const result = await resolveFileExportPresentation(exp);
    expect(result?.Dialog).toBeNull();
    expect(result?.modes).toHaveLength(1);
  });
  it('does not open a dialog when the document changes during presentation loading', async () => {
    let current = true;
    const gate = deferred();
    const exp = bound({ present: async () => { await gate.promise; return () => null; } });
    const pending = resolveFileExportPresentation(exp, () => current);
    current = false;
    gate.release();
    expect(await pending).toBeNull();
  });
});
