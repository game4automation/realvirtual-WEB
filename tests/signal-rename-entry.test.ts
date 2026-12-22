// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSignalRenameCoordinator, signalRenameDocTargetForAsset } from '../src/core/engine/rv-signal-rename-coordinator';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { makeRenameFixture, node, plc } from './helpers/signal-rename-fixture';

describe('AssetDocument scope redirect before queueing (P2-9)', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']));
  afterEach(() => vi.unstubAllGlobals());

  it('terminates a direct call, executes the trigger once and records one history entry', async () => {
    const f = makeRenameFixture(root => node('Start', node('P', root, { InstanceScope: {}, IntegratedReference: {} }), plc('PLCInputBool', 'Start')));
    const doc = scratchAssetDocument(f.viewer);
    f.env.docs = { model: signalRenameDocTargetForAsset(f.viewer, doc), overlay: null };
    const coordinator = getSignalRenameCoordinator(f.viewer, () => f.env);
    const trigger = vi.spyOn(doc, 'renameNodeForSignalBatch');
    try {
      const result = await doc.renameNodeAwaited('Asset/P', 'Q');
      expect(result.path).toBe('Asset/Q');
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(doc.ops).toHaveLength(1);
      expect(coordinator.journal()).toHaveLength(1);
      expect(f.store.exactNameForPath('Asset/Q/Start')).toBe('Q.Start');
      await doc.undo();
      expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
      await doc.redo();
      expect(f.store.exactNameForPath('Asset/Q/Start')).toBe('Q.Start');
    } finally { coordinator.dispose(); doc.dispose(); }
  });

  it('refuses a dependent PrefixNode target rename outside its marker subtree', async () => {
    const f = makeRenameFixture(root => {
      node('Prefix', root);
      node('Signal', node('Marker', root, { InstanceScope: { PrefixNode: 'Asset/Prefix' } }), plc('PLCInputBool', 'Run', { Generated: true }));
    });
    const doc = scratchAssetDocument(f.viewer);
    try {
      await expect(doc.renameNodeAwaited('Asset/Prefix', 'Changed')).rejects.toThrow('PrefixNode');
      expect(f.registry.getNode('Asset/Prefix')).toBeDefined();
      expect(doc.ops).toHaveLength(0);
    } finally { doc.dispose(); }
  });

  it('refuses before queueing inside an outer transaction', async () => {
    const f = makeRenameFixture(root => node('Start', node('P', root, { LayoutObject: {} }), plc('PLCInputBool', 'Start')));
    const doc = scratchAssetDocument(f.viewer);
    f.env.docs = { model: signalRenameDocTargetForAsset(f.viewer, doc), overlay: null };
    getSignalRenameCoordinator(f.viewer, () => f.env);
    try {
      await doc.withTransaction('outer', async () => {
        await expect(doc.renameNodeAwaited('Asset/P', 'Q')).rejects.toThrow('separate step');
        expect(doc.document.transactionOpen).toBe(true);
        expect(f.registry.getNode('Asset/P')).toBeDefined();
      });
      expect(doc.ops).toHaveLength(0);
    } finally { doc.dispose(); }
  });
});
