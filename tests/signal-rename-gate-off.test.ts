// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { getSignalRenameCoordinator } from '../src/core/engine/rv-signal-rename-coordinator';
import { getInspectorFieldWriter } from '../src/core/hmi/rv-inspector-field-writer-registry';
import { installSignalScopeFieldWriters } from '../src/core/hmi/signal-scope-field-wiring';
import { fieldWriteCommandOf } from '../src/core/engine/rv-component-registry';
import { makeRenameFixture, node, plc, planIn } from './helpers/signal-rename-fixture';

describe('gate-off persistence compatibility', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', []));
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the legacy placement rename path and restores identical scene bytes through undo and redo', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { LayoutObject: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      node('Generated', p, plc('PLCInputBool', 'Flow.Run', { Generated: true }));
    });
    const doc = scratchAssetDocument(f.viewer);
    const before = JSON.stringify(f.root.toJSON());
    try {
      await doc.renameNodeAwaited('Asset/P', 'Q');
      const after = JSON.stringify(f.root.toJSON());
      expect(f.store.exactNameForPath('Asset/Q/Start')).toBe('Start');
      expect(f.store.exactNameForPath('Asset/Q/Generated')).toBe('Q.Flow.Run');
      expect(getSignalRenameCoordinator(f.viewer).journal()).toEqual([]);
      await doc.undo();
      expect(JSON.stringify(f.root.toJSON())).toBe(before);
      await doc.redo();
      expect(JSON.stringify(f.root.toJSON())).toBe(after);
    } finally { doc.dispose(); }
  });

  it('keeps single rename bytes, legacy panel spelling and its original journal shape', async () => {
    const f = makeRenameFixture(root => {
      node('Signal', root, plc('PLCInputBool', 'A'));
      node('Panel', root, { WebOperatorPanel: { Config: '{"buttons":[{"signal":"A"},{"signal":"/A"}]}' } });
    });
    const before = JSON.stringify(f.root.toJSON());
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Signal', 'B'));
    expect(result.status).toBe('committed');
    expect(f.coordinator.entry(result.journalId!)?.pairs).toBeUndefined();
    expect(f.assetTarget.readField('Asset/Panel', 'WebOperatorPanel', 'Config')).toBe('{"buttons":[{"signal":"B"},{"signal":"/A"}]}');
    const after = JSON.stringify(f.root.toJSON());
    await f.asset.undo();
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
    await f.asset.redo();
    expect(JSON.stringify(f.root.toJSON())).toBe(after);
  });

  it('leaves scope fields on their ordinary writers with the gate closed', () => {
    const f = makeRenameFixture(root => node('P', root, { InstanceScope: {} }));
    const off = installSignalScopeFieldWriters();
    try {
      expect(fieldWriteCommandOf('PLCInputBool', 'Global')).toBeUndefined();
      expect(getInspectorFieldWriter('InstanceScope', 'PrefixNode', {
        viewer: f.viewer, node: f.registry.getNode('Asset/P')!, nodePath: 'Asset/P',
      })).toBeUndefined();
    } finally { off(); }
  });
});
