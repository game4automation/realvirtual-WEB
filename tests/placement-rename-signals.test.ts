// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planSignalRenameBatch } from '../src/core/engine/rv-signal-rename-batch';
import { instanceScope } from '../src/core/engine/rv-instance-scope';
import type { SignalRenameCodeTarget } from '../src/core/engine/rv-signal-rename';
import { getSignalRenameCoordinator, signalRenameDocTargetForAsset } from '../src/core/engine/rv-signal-rename-coordinator';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { head, makeRenameFixture, node, plc } from './helpers/signal-rename-fixture';

describe('trigger execution and identity (P2-2, P2-14, P2-15)', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']));
  afterEach(() => vi.unstubAllGlobals());

  it('runs the trigger first, writes same-named programs by identity and records one undo entry', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      node('PLC', p, { PLCProgram: { Code: 'inside', Name: 'Main' } });
      node('PLC', root, { PLCProgram: { Code: 'outside', Name: 'Main' } });
    });
    f.assetTarget.renameNode = async (path, name) => {
      const n = f.registry.getNode(path)!;
      await f.asset.applyOp({ ...head(), kind: 'renameNode', nodePath: path, name, prevName: n.name });
    };
    f.env.plc = {
      planRename: () => ({ edits: [], blockers: [] }),
      planBatchRename: () => ({ blockers: [], edits: ['Asset/P/PLC', 'Asset/PLC'].map((nodePath, i) => ({
        nodePath, programName: 'Main', prevCode: i ? 'outside' : 'inside', nextCode: i ? 'outside Q.Start' : 'inside kept',
        change: 'pragma-replaced' as const, lines: [1],
      })) }),
      writePlcCode: async (target, path, code, expectation, programNode) => {
        expect(f.registry.getNode('Asset/Q')).toBeDefined();
        expect(programNode).toBe(f.registry.getNode(path));
        expect(expectation).toEqual({ prevCode: path === 'Asset/PLC' ? 'outside' : 'inside' });
        await target.setField(path, 'PLCProgram', 'Code', code, target.readField(path, 'PLCProgram', 'Code'));
      },
    };
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/P', prev: 'P', value: 'Q' }, f.env);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(f.asset.opCount).toBe(1);
    expect(f.assetTarget.readField('Asset/Q/PLC', 'PLCProgram', 'Code')).toBe('inside kept');
    expect(f.assetTarget.readField('Asset/PLC', 'PLCProgram', 'Code')).toBe('outside Q.Start');
    await f.asset.undo();
    expect(f.registry.getNode('Asset/P')).toBeDefined();
    expect(f.assetTarget.readField('Asset/P/PLC', 'PLCProgram', 'Code')).toBe('inside');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
    await f.asset.redo();
    expect(f.store.exactNameForPath('Asset/Q/Start')).toBe('Q.Start');
  });

  it.each([false, true])('invalidates PrefixNode cache before apply, undo and redo (warm=%s)', async warm => {
    const f = makeRenameFixture(root => {
      node('Q', root);
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
    });
    const signal = f.registry.getNode('Asset/P/Start')!;
    if (warm) expect(instanceScope(signal)).toBe('P');
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P', componentType: 'InstanceScope', field: 'PrefixNode', prev: undefined, value: { path: 'Asset/Q', componentType: '' } }, f.env);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(instanceScope(signal)).toBe('Q');
    await f.asset.undo();
    expect(instanceScope(signal)).toBe('P');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
    await f.asset.redo();
    expect(instanceScope(signal)).toBe('Q');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Q.Start');
  });

  it('uses the registry for an address-form PrefixNode on apply and history replay', async () => {
    const f = makeRenameFixture(root => {
      node('Q', root, { NodeId: 'target' });
      const p = node('P', root, { NodeId: 'marker', InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, { NodeId: 'signal', ...plc('PLCInputBool', 'Start') });
    });
    f.root.userData.realvirtual = { NodeId: 'root' };
    f.registry.registerDocument(f.root);
    const signal = f.registry.getNode('Asset/P/Start')!;
    expect(instanceScope(signal)).toBe('P');
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P', componentType: 'InstanceScope', field: 'PrefixNode', prev: undefined,
      value: { address: '#target', componentType: '' } }, f.env);
    expect(plan.pairs.map(p => p.newName)).toEqual(['Q.Start']);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(instanceScope(signal)).toBe('Q');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Q.Start');
    await f.asset.undo();
    expect(instanceScope(signal)).toBe('P');
    await f.asset.redo();
    expect(instanceScope(signal)).toBe('Q');
  });

  it('passes all pairs to the optional adapter once and writes each folded program once', async () => {
    const f = makeRenameFixture(root => {
      node('Q', root);
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('A', p, plc('PLCInputBool', 'A'));
      node('B', p, plc('PLCInputBool', 'B'));
      node('PLC', root, { PLCProgram: { Code: 'original', Name: 'Main' } });
    });
    const planBatchRename = vi.fn(() => ({ blockers: [], edits: [{ nodePath: 'Asset/PLC', programName: 'Main',
      prevCode: 'original', nextCode: 'folded Q.A and Q.B', change: 'pragma-replaced' as const, lines: [1, 2] }] }));
    const write = vi.fn(async (target: SignalRenameCodeTarget, path: string, code: string) => {
      await target.setField(path, 'PLCProgram', 'Code', code, target.readField(path, 'PLCProgram', 'Code'));
    });
    f.env.plc = { planRename: () => { throw new Error('single-pair planner must not run'); }, planBatchRename, writePlcCode: write };
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P', componentType: 'InstanceScope', field: 'PrefixNode', prev: undefined,
      value: { path: 'Asset/Q', componentType: '' } }, f.env);
    expect(planBatchRename).toHaveBeenCalledTimes(1);
    expect(planBatchRename.mock.calls[0]).toEqual([f.scene, expect.arrayContaining([
      expect.objectContaining({ oldName: 'P.A', newName: 'Q.A' }), expect.objectContaining({ oldName: 'P.B', newName: 'Q.B' }),
    ]), { keepLocal: true, scopeRoot: f.registry.getNode('Asset/P') }]);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]).toEqual([f.assetTarget, 'Asset/PLC', 'folded Q.A and Q.B',
      { prevCode: 'original' }, f.registry.getNode('Asset/PLC')]);
    expect(f.asset.opCount).toBe(1);
    await f.asset.undo();
    expect(f.assetTarget.readField('Asset/PLC', 'PLCProgram', 'Code')).toBe('original');
    await f.asset.redo();
    expect(f.assetTarget.readField('Asset/PLC', 'PLCProgram', 'Code')).toBe('folded Q.A and Q.B');
  });

  it.each([{ path: 'Asset/P/Target', componentType: '' }, 'Asset/P/Target'])('plans legacy PrefixNode rewrites inside the batch (%j)', async reference => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Target', p);
      node('Run', node('Marker', p, { InstanceScope: { PrefixNode: reference } }), plc('PLCInputBool', 'Run'));
    });
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/P', prev: 'P', value: 'Q' }, f.env);
    expect(plan.blockers).toEqual([]);
    expect(plan.pairs[0].steps).toContainEqual(expect.objectContaining({ nodePath: 'Asset/P/Marker', componentType: 'InstanceScope', field: 'PrefixNode', prev: reference,
      value: expect.objectContaining({ path: 'Asset/Q/Target' }) }));
  });

  it('preserves a forced signal while the trigger rewrites a descendant marker prefix path', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Target', p);
      node('Run', node('Marker', p, { InstanceScope: { PrefixNode: { path: 'Asset/P/Target', componentType: '' } } }), plc('PLCInputBool', 'Run'));
    });
    const doc = scratchAssetDocument(f.viewer);
    f.env.docs = { model: signalRenameDocTargetForAsset(f.viewer, doc), overlay: null };
    const coordinator = getSignalRenameCoordinator(f.viewer, () => f.env);
    f.store.forceSignal('P.Target.Run', true);
    try {
      await doc.renameNodeAwaited('Asset/P', 'Q');
      expect(f.store.getForcedValue('Q.Target.Run')).toBe(true);
      expect(f.store.get('Q.Marker.Run')).toBeUndefined();
      await doc.undo();
      expect(f.store.getForcedValue('P.Target.Run')).toBe(true);
      await doc.redo();
      expect(f.store.getForcedValue('Q.Target.Run')).toBe(true);
    } finally { coordinator.dispose(); doc.dispose(); }
  });
});
