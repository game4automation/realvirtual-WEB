// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installSignalScopeFieldWriters } from '../src/core/hmi/signal-scope-field-wiring';
import { fieldWriteCommandOf } from '../src/core/engine/rv-component-registry';
import { getInspectorFieldWriter } from '../src/core/hmi/rv-inspector-field-writer-registry';
import { applySignalScopeField } from '../src/core/engine/rv-signal-rename-entry';
import { head, makeRenameFixture, node, plc } from './helpers/signal-rename-fixture';

afterEach(() => vi.unstubAllGlobals());
describe('scope field ownership and refusal before mutation (P2-9, P2-17)', () => {
  it('registers Global and PrefixNode writers behind the gate and releases them', () => {
    const off = installSignalScopeFieldWriters();
    try {
      vi.stubGlobal('__RV_RELEASED_GATES__', []);
      expect(fieldWriteCommandOf('PLCInputBool', 'Global')).toBeUndefined();
      vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
      const f = makeRenameFixture(root => node('P', root, { InstanceScope: {} }));
      const context = { viewer: f.viewer, node: f.registry.getNode('Asset/P')!, nodePath: 'Asset/P' };
      expect(fieldWriteCommandOf('PLCInputBool', 'Global')).toBe('signal.scopeField.set');
      expect(getInspectorFieldWriter('InstanceScope', 'PrefixNode', context)?.args?.('Asset/Q'))
        .toEqual({ nodePath: 'Asset/P', componentType: 'InstanceScope', field: 'PrefixNode', change: { value: 'Asset/Q' } });
    } finally { off(); }
    expect(fieldWriteCommandOf('PLCInputBool', 'Global')).toBeUndefined();
  });

  it('a refused Global field edit never falls back to a plain field write', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const f = makeRenameFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCInputBool', 'Start')));
    f.store.register('Start', 'Asset/Outside', false, 'PLCInputBool');
    await expect(applySignalScopeField(f.viewer, f.coordinator, f.env, {
      nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global', value: true,
    })).rejects.toThrow('already exists');
    expect(f.registry.getNode('Asset/P/Start')!.userData.realvirtual.PLCInputBool.Global).toBeUndefined();
    expect(f.asset.opCount).toBe(0);
  });

  it('resets through an unset trigger and restores the authored field on undo', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const f = makeRenameFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCInputBool', 'Start', { Global: true })));
    f.assetTarget.unsetField = async (nodePath, componentType, fieldName, prev) => {
      await f.asset.applyOp({ ...head(), kind: 'unsetField', nodePath, componentType, fieldName, prev });
    };
    await applySignalScopeField(f.viewer, f.coordinator, f.env, {
      nodePath: 'Asset/P/Start', componentType: 'PLCInputBool', field: 'Global', value: false, reset: true,
    });
    expect(f.registry.getNode('Asset/P/Start')!.userData.realvirtual.PLCInputBool.Global).toBeUndefined();
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
    expect(f.asset.opCount).toBe(1);
    await f.asset.undo();
    expect(f.registry.getNode('Asset/P/Start')!.userData.realvirtual.PLCInputBool.Global).toBe(true);
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Start');
    await f.asset.redo();
    expect(f.registry.getNode('Asset/P/Start')!.userData.realvirtual.PLCInputBool.Global).toBeUndefined();
  });
});
