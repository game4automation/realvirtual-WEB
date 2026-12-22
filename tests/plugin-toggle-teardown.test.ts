// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-435 T1/T2/T3/T12/T15 — the retroactive teardown contract of
 * `setPluginUserEnabled`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCoreViewer, loadResult, resetModeStorage } from './helpers/core-toggle-viewer';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { getPlcRuntime } from '../src/core/plc-control';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { createTestViewer, type TestSignalStore } from './helpers/test-viewer';

beforeEach(() => {
  resetModeStorage();
});

describe('plugin toggle teardown', () => {
  it('releases PLC-owned GVL and AT-%M signals on disable and retains same-name model signals', async () => {
    const host = createTestViewer(), store = new SignalStore();
    host._setSignalStore(store as unknown as TestSignalStore);
    store.register('shared', 'Model/Signals/Shared', 31, 'PLCOutputInt');
    store.register('foreignMarker', 'Model/Signals/Marker', 42, 'PLCOutputInt');
    const plugin = new PlcPlugin();
    plugin.init(host as unknown as RVViewer);
    const { viewer, modes, load } = createCoreViewer();
    // Drive the real PLC clear hook through the viewer's toggle dispatcher;
    // the lightweight host supplies the PLC's simulation services.
    viewer.use({ id: 'plc', onModelLoaded: () => {},
      onModelCleared: () => plugin.onModelCleared(host as unknown as RVViewer) });
    modes.setMode('hmi');
    try {
      await load(loadResult());
      const runtime = getPlcRuntime() as RVPlcRuntime;
      await runtime.setLibraries([{ documentId: 'document', nodeId: 'globals', path: 'Cell/Globals',
        name: 'GVL_Cell', active: true, order: 0,
        code: 'VAR_GLOBAL owned : BOOL := TRUE; shared : INT := 7; END_VAR' }]);
      expect(store.get('owned')).toBe(true);
      const diagnostics = await runtime.selected.deploy('PROGRAM Main VAR ownedMarker AT %MW1 : WORD := 17; foreignMarker AT %MW2 : WORD := 9; END_VAR END_PROGRAM');
      expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(store.get('ownedMarker')).toBe(17);
      viewer.setPluginUserEnabled('plc', false);
      expect(store.get('owned')).toBeUndefined();
      expect(store.get('ownedMarker')).toBeUndefined();
      expect(store.get('foreignMarker')).toBe(42);
      expect(store.getPath('foreignMarker')).toBe('Model/Signals/Marker');
      expect(store.get('shared')).toBe(31);
      expect(store.getPath('shared')).toBe('Model/Signals/Shared');
      await runtime.setLibraries([{ documentId: 'document', nodeId: 'globals', path: 'Cell/Globals',
        name: 'GVL_Cell', active: true, order: 0, code: 'VAR_GLOBAL owned : BOOL; END_VAR' }]);
      plugin.dispose();
      expect(store.get('owned')).toBeUndefined();
    } finally { plugin.dispose(); }
  });
  // T1
  it('lets onDeactivate win over the onModelCleared fallback', async () => {
    const { viewer, modes, load } = createCoreViewer();
    const deactivate = vi.fn();
    const cleared = vi.fn();
    viewer.use({
      id: 'hooked',
      onModelLoaded: vi.fn(),
      onModelCleared: cleared,
      onDeactivate: deactivate,
    });
    modes.setMode('hmi');
    await load(loadResult());

    viewer.setPluginUserEnabled('hooked', false);
    expect(deactivate).toHaveBeenCalledOnce();
    expect(cleared).not.toHaveBeenCalled();
  });

  // T1
  it('does not throw for a plugin with neither hook nor onModelCleared', async () => {
    const { viewer, modes, load } = createCoreViewer();
    viewer.use({ id: 'bare', onModelLoaded: vi.fn() });
    modes.setMode('hmi');
    await load(loadResult());

    expect(() => viewer.setPluginUserEnabled('bare', false)).not.toThrow();
    expect(viewer.isPluginDisabled('bare')).toBe(true);
    expect(() => viewer.setPluginUserEnabled('bare', true)).not.toThrow();
    expect(viewer.isPluginDisabled('bare')).toBe(false);
  });

  // T2
  it('fires exactly one onModelCleared across disable and a later real clearModel', async () => {
    const { viewer, modes, load, clear } = createCoreViewer();
    const cleared = vi.fn();
    viewer.use({ id: 'fallback', onModelLoaded: vi.fn(), onModelCleared: cleared });
    modes.setMode('hmi');
    await load(loadResult());

    viewer.setPluginUserEnabled('fallback', false);
    expect(cleared).toHaveBeenCalledOnce();

    clear();
    expect(cleared).toHaveBeenCalledOnce();
  });

  // T2 — the hook branch KEEPS the model bookkeeping (invariant 3).
  it('still delivers onModelCleared to a hook plugin on a later real clearModel', async () => {
    const { viewer, internals, modes, load, clear } = createCoreViewer();
    const cleared = vi.fn();
    viewer.use({
      id: 'hooked',
      onModelLoaded: vi.fn(),
      onModelCleared: cleared,
      onDeactivate: vi.fn(),
    });
    modes.setMode('hmi');
    await load(loadResult());

    viewer.setPluginUserEnabled('hooked', false);
    expect(internals._modelLoadedIds.has('hooked')).toBe(true);

    clear();
    expect(cleared).toHaveBeenCalledOnce();
  });

  // T3
  it('restores through exactly one path when the model stays loaded', async () => {
    const { viewer, modes, load } = createCoreViewer();
    const fallbackLoad = vi.fn();
    const hookLoad = vi.fn();
    const activate = vi.fn();
    viewer.use({ id: 'fallback', onModelLoaded: fallbackLoad, onModelCleared: vi.fn() });
    viewer.use({
      id: 'hooked',
      onModelLoaded: hookLoad,
      onDeactivate: vi.fn(),
      onActivate: activate,
    });
    modes.setMode('hmi');
    await load(loadResult());
    expect(fallbackLoad).toHaveBeenCalledOnce();
    expect(hookLoad).toHaveBeenCalledOnce();

    viewer.setPluginUserEnabled('fallback', false);
    viewer.setPluginUserEnabled('hooked', false);
    viewer.setPluginUserEnabled('fallback', true);
    viewer.setPluginUserEnabled('hooked', true);

    // Fallback plugin: exactly one further onModelLoaded, no onActivate.
    expect(fallbackLoad).toHaveBeenCalledTimes(2);
    // Hook plugin: onActivate only, model never replayed (it never lost it).
    expect(activate).toHaveBeenCalledOnce();
    expect(hookLoad).toHaveBeenCalledOnce();
  });

  // T3
  it('replays nothing when no model was ever loaded', () => {
    const { viewer, modes } = createCoreViewer();
    const modelLoaded = vi.fn();
    const cleared = vi.fn();
    viewer.use({ id: 'idle', onModelLoaded: modelLoaded, onModelCleared: cleared });
    modes.setMode('hmi');

    viewer.setPluginUserEnabled('idle', false);
    viewer.setPluginUserEnabled('idle', true);

    expect(cleared).not.toHaveBeenCalled();
    expect(modelLoaded).not.toHaveBeenCalled();
  });

  // T12
  it('delivers a missed onModelLoaded BEFORE onActivate, each exactly once', async () => {
    const { viewer, modes, load, clear } = createCoreViewer();
    const order: string[] = [];
    viewer.use({
      id: 'hooked',
      onModelLoaded: () => order.push('onModelLoaded'),
      onModelCleared: () => order.push('onModelCleared'),
      onDeactivate: () => order.push('onDeactivate'),
      onActivate: () => order.push('onActivate'),
    });
    modes.setMode('hmi');
    await load(loadResult());
    order.length = 0;

    viewer.setPluginUserEnabled('hooked', false);
    clear();
    await load(loadResult());
    viewer.setPluginUserEnabled('hooked', true);

    expect(order).toEqual([
      'onDeactivate',
      'onModelCleared',   // the real clearModel — the plugin still owned the model
      'onModelLoaded',    // replayed from the missed-load set
      'onActivate',       // …and only then the activation
    ]);
  });

  // T15
  it('completes the toggle even when onDeactivate throws', async () => {
    const { viewer, modes, emit, load } = createCoreViewer();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Comp = () => null;
    viewer.use({
      id: 'throwing',
      slots: [{ slot: 'kpi-bar', component: Comp as never, order: 10 }],
      onModelLoaded: vi.fn(),
      onDeactivate: () => { throw new Error('boom'); },
    });
    modes.setMode('hmi');
    await load(loadResult());
    emit.mockClear();

    expect(() => viewer.setPluginUserEnabled('throwing', false)).not.toThrow();
    expect(viewer.isPluginDisabled('throwing')).toBe(true);
    expect(viewer.uiRegistry.getSlotComponents('kpi-bar')).toHaveLength(0);
    expect(emit).toHaveBeenCalledWith('plugins-changed', { kind: 'user-disabled', id: 'throwing' });
    consoleError.mockRestore();
  });
});
