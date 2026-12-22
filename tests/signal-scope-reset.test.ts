// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { installSignalScopeFieldWriters } from '../src/core/hmi/signal-scope-field-wiring';
import { signalScopeResetWouldRename } from '../src/core/hmi/signal-scope-reset';
import { recordOverrideBase } from '../src/core/engine/rv-asset-reference';
import { setFieldReferenceContext } from '../src/core/engine/rv-reference-context';
import { head, makeRenameFixture, node, plc } from './helpers/signal-rename-fixture';

afterEach(() => { setActiveEditTarget(null); vi.unstubAllGlobals(); });

describe('P2-17 reset only refuses runtime name changes', () => {
  it('refuses a reset if its document target changes during lazy preflight', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const f = makeRenameFixture(root => node('Start', root, plc('PLCInputBool', 'Start', { Global: true })));
    const plugin = new RvExtrasEditorPlugin();
    Object.assign(plugin, { _viewer: f.viewer, _overlay: { nodes: { 'Asset/Start': { PLCInputBool: { Global: true } } } } });
    const unsetField = vi.fn();
    const target: EditTarget = { available: true, setField() {}, unsetField, inheritedFieldValue: () => false,
      async withTransaction(_label, fn) { await fn(); } };
    setActiveEditTarget(target);
    const off = installSignalScopeFieldWriters();
    try {
      const pending = plugin.resetComponent('Asset/Start', 'PLCInputBool');
      setActiveEditTarget({ ...target });
      await pending;
      expect(unsetField).not.toHaveBeenCalled();
      expect(plugin.lastRefusal).toContain('changed');
      expect(f.asset.opCount).toBe(0);
    } finally { off(); }
  });
  it('resolves an inherited PrefixNode in the base occurrence before refusing a reset', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const f = makeRenameFixture(root => {
      node('Q', root);
      const p = node('P', root, { InstanceScope: { PrefixNode: { path: 'Asset/Q', componentType: '' } }, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
    });
    const marker = f.registry.getNode('Asset/P')!, inherited = { address: '#prefix' };
    marker.userData.realvirtual.InstanceScope.PrefixNode = { address: '#prefix' };
    const context = { occurrence: 'base' };
    recordOverrideBase(marker, 'InstanceScope', 'PrefixNode', { has: true, value: inherited, context });
    setFieldReferenceContext(marker, 'InstanceScope', 'PrefixNode', { occurrence: 'outer' });
    const read = vi.spyOn(f.registry, 'readStoredRef').mockImplementation((_node, _ref, options) => ({
      status: 'resolved', node: options?.context?.occurrence === 'base' ? marker : f.registry.getNode('Asset/Q')!,
    } as ReturnType<typeof f.registry.readStoredRef>));
    expect(await signalScopeResetWouldRename(f.viewer, 'Asset/P', { InstanceScope: { PrefixNode: inherited } })).toBe(true);
    expect(read).toHaveBeenCalledWith(marker, inherited, { context });
    read.mockRestore();
  });
  for (const kind of ['component', 'node'] as const) for (const gate of [false, true]) {
    it.each([false, true])(`${kind} reset, gate=${gate}, pairs=%s`, async pairs => {
      vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
      const f = makeRenameFixture(root => {
        const parent = pairs ? node('P', root, { LayoutObject: {} }) : root;
        node('Start', parent, plc('PLCInputBool', 'Start', { Global: true, Comment: 'override' }));
      });
      const path = pairs ? 'Asset/P/Start' : 'Asset/Start';
      const plugin = new RvExtrasEditorPlugin();
      Object.assign(plugin, { _viewer: f.viewer, _overlay: { nodes: { [path]: { PLCInputBool: { Global: true, Comment: 'override' } } } } });
      let pending: Promise<unknown> = Promise.resolve();
      const target: EditTarget = {
        available: true, persistsTo: 'asset', setField() {},
        inheritedFieldValue: (_path, _type, field) => field === 'Global' ? false : 'base',
        unsetField: (nodePath, componentType, fieldName) => {
          void f.asset.applyOp({ ...head(), kind: 'setField', nodePath, componentType, fieldName,
            value: fieldName === 'Global' ? false : 'base', prev: f.assetTarget.readField(nodePath, componentType, fieldName) });
        },
        withTransaction: (label, fn) => { pending = f.asset.withTransaction(label, fn); return pending as Promise<void>; },
      };
      setActiveEditTarget(target);
      const off = installSignalScopeFieldWriters();
      // The fixture assigns _overlay without a notify; a refusal publishes the real, unchanged overlay (D14).
      const before = JSON.stringify(f.root.toJSON()), overlay = JSON.stringify((plugin as unknown as { _overlay: unknown })._overlay);
      try {
        if (kind === 'component') await plugin.resetComponent(path, 'PLCInputBool'); else await plugin.resetNode(path);
        await pending;
        if (gate && pairs) {
          expect(plugin.lastRefusal).toContain('field reset');
          expect(f.asset.opCount).toBe(0);
          expect(JSON.stringify(f.root.toJSON())).toBe(before);
          expect(JSON.stringify(plugin.getSnapshot().overlay)).toBe(overlay);
        } else {
          expect(plugin.lastRefusal).toBeNull();
          expect(f.asset.opCount).toBe(1);
          const after = JSON.stringify(f.root.toJSON());
          await f.asset.undo(); expect(JSON.stringify(f.root.toJSON())).toBe(before);
          await f.asset.redo(); expect(JSON.stringify(f.root.toJSON())).toBe(after);
        }
        expect(f.connect.calls).toEqual([]);
      } finally { off(); }
    });
  }

  for (const kind of ['component', 'node'] as const) for (const gate of [false, true]) {
    it.each([false, true])(`${kind} PrefixNode reset, gate=${gate}, pairs=%s`, async pairs => {
      vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
      const f = makeRenameFixture(root => {
        node('Q', root);
        const p = node('P', root, { InstanceScope: { PrefixNode: pairs ? { path: 'Asset/Q', componentType: '' } : null }, IntegratedReference: {} });
        node('Start', p, plc('PLCInputBool', 'Start'));
      });
      const path = 'Asset/P', prev = f.registry.getNode(path)!.userData.realvirtual.InstanceScope.PrefixNode;
      const plugin = new RvExtrasEditorPlugin();
      Object.assign(plugin, { _viewer: f.viewer, _overlay: { nodes: { [path]: { InstanceScope: { PrefixNode: prev } } } } });
      let pending: Promise<void> = Promise.resolve();
      setActiveEditTarget({ available: true, persistsTo: 'asset', setField() {}, inheritedFieldValue: () => undefined,
        unsetField: (nodePath, componentType, fieldName) => { void f.asset.applyOp({ ...head(), kind: 'unsetField', nodePath, componentType, fieldName, prev }); },
        withTransaction: (label, fn) => { pending = f.asset.withTransaction(label, fn); return pending; } });
      const off = installSignalScopeFieldWriters(), before = JSON.stringify(f.root.toJSON());
      try {
        if (kind === 'component') await plugin.resetComponent(path, 'InstanceScope'); else await plugin.resetNode(path);
        await pending;
        if (gate && pairs) {
          expect(plugin.lastRefusal).toContain('field reset');
          expect(f.asset.opCount).toBe(0);
          expect(JSON.stringify(f.root.toJSON())).toBe(before);
        } else {
          expect(plugin.lastRefusal).toBeNull();
          expect(f.asset.opCount).toBe(1);
          const after = JSON.stringify(f.root.toJSON());
          await f.asset.undo(); expect(JSON.stringify(f.root.toJSON())).toBe(before);
          await f.asset.redo(); expect(JSON.stringify(f.root.toJSON())).toBe(after);
        }
      } finally { off(); }
    });
  }
});
