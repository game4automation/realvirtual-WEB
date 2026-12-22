// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planSignalRenameBatch } from '../src/core/engine/rv-signal-rename-batch';
import { field, makeRenameFixture, node, plc, planIn } from './helpers/signal-rename-fixture';

function build() {
  return makeRenameFixture(root => {
    node('A', root, plc('PLCInputBool', 'A'));
    node('B', root, plc('PLCInputBool', 'B'));
    node('Panel', root, { WebOperatorPanel: { Config: '{"buttons":[{"signal":"A"},{"signal":"B"}]}' } });
    node('Metadata', root, { RuntimeMetadata: { content: '<signal>A</signal><signal>B</signal>' } });
    node('Links', root, { SignalLinks: { Mappings: [{ signal: 'A', sourceKind: 'internal' }, { signal: 'B', sourceKind: 'internal' }] } });
  }, { connectNames: ['A', 'B'] });
}

describe('batch preflight and folded fields', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']));
  afterEach(() => vi.unstubAllGlobals());

  it.each([['B', 'C'], ['B', 'A'], ['X', 'X']] as const)('rejects overlapping or duplicate targets %s / %s before mutation', async (a, b) => {
    const f = build();
    const pairs = [await planIn(f, 'Asset/A', a), await planIn(f, 'Asset/B', b)];
    // Exercise batch validation independently of the single-rename blockers.
    for (const p of pairs) { p.ok = true; p.blockers = []; }
    expect((await f.coordinator.renameBatch({ pairs })).status).toBe('refused');
    expect(f.asset.opCount).toBe(0);
    expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
    expect(f.coordinator.journal()).toEqual([]);
  });

  it('refuses when another owner appeared after planning and names that owner', async () => {
    const f = build();
    const pair = await planIn(f, 'Asset/A', 'X');
    f.store.register('A', 'Asset/Outside', false, 'PLCInputBool');
    const result = await f.coordinator.renameBatch({ pairs: [pair] });
    expect(result.status).toBe('refused');
    expect(result.reason).toContain('Asset/Outside');
    expect(f.asset.opCount).toBe(0);
  });

  it('writes each panel, metadata, mapping and historian once with both pairs folded', async () => {
    const f = build();
    f.placed.placements = [{ id: 'p1', signalMappings: [{ signal: 'A', sourceKind: 'internal' }, { signal: 'B', sourceKind: 'internal' }] }];
    f.historian.selection = ['A', 'B'];
    const pairs = [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')];
    expect((await f.coordinator.renameBatch({ pairs })).status).toBe('committed');
    expect(field(f, 'Asset/Panel', 'WebOperatorPanel', 'Config')).toBe('{"buttons":[{"signal":"X"},{"signal":"Y"}]}');
    expect(field(f, 'Asset/Metadata', 'RuntimeMetadata', 'content')).toBe('<signal>X</signal><signal>Y</signal>');
    expect(field(f, 'Asset/Links', 'SignalLinks', 'Mappings')).toEqual([{ signal: 'X', sourceKind: 'internal' }, { signal: 'Y', sourceKind: 'internal' }]);
    expect(f.historian.selection).toEqual(['X', 'Y']);
    expect(f.placed.placements[0].signalMappings!.map(m => m.signal)).toEqual(['X', 'Y']);
    const writes = f.asset.ops[0];
    expect(writes.kind === 'composite' && writes.ops.filter(o => o.kind === 'setField' && o.fieldName === 'Config')).toHaveLength(1);
    await f.asset.undo();
    expect(f.historian.selection).toEqual(['A', 'B']);
    expect(f.placed.placements[0].signalMappings!.map(m => m.signal)).toEqual(['A', 'B']);
    expect(field(f, 'Asset/Panel', 'WebOperatorPanel', 'Config')).toContain('"B"');
  });

  it('folds resolved explicit-global panel edits without losing the second pair', async () => {
    const f = makeRenameFixture(root => {
      node('A', root, plc('PLCInputBool', 'A'));
      node('B', root, plc('PLCInputBool', 'B'));
      node('Panel', root, { WebOperatorPanel: { Config: '{"buttons":[{"signal":"/A"},{"signal":"/B"}]}' } });
    });
    const pairs = [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')];
    expect((await f.coordinator.renameBatch({ pairs })).status).toBe('committed');
    expect(field(f, 'Asset/Panel', 'WebOperatorPanel', 'Config')).toBe('{"buttons":[{"signal":"/X"},{"signal":"/Y"}]}');
    await f.asset.undo();
    expect(field(f, 'Asset/Panel', 'WebOperatorPanel', 'Config')).toContain('/B');
    await f.asset.redo();
    expect(field(f, 'Asset/Panel', 'WebOperatorPanel', 'Config')).toContain('/Y');
  });

  it('blocks the whole scope rename once when PLC programs are present without an adapter', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('A', p, plc('PLCInputBool', 'A'));
      node('B', p, plc('PLCInputBool', 'B'));
      node('PLC', root, { PLCProgram: { Name: 'Main', Code: 'PROGRAM Main\nEND_PROGRAM' } });
    });
    delete f.env.plc;
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'rename-node', nodePath: 'Asset/P', prev: 'P', value: 'Q' }, f.env);
    expect(plan.pairs.map(p => p.blockers)).toEqual([[], []]);
    expect(plan.blockers).toEqual(['PLC programs are present but the PLC feature is not loaded; open the PLC feature and retry the rename.']);
  });

  it('refuses overlapping ST edits until the Private adapter can provide a folded program', async () => {
    const f = makeRenameFixture(root => {
      node('A', root, plc('PLCInputBool', 'A'));
      node('B', root, plc('PLCInputBool', 'B'));
      node('PLC', root, { PLCProgram: { Name: 'Main', Code: 'PROGRAM Main\nVAR_EXTERNAL\n A : BOOL;\n B : BOOL;\nEND_VAR\nEND_PROGRAM' } });
    }, { connectNames: ['A', 'B'], plc: true });
    const pairs = [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')];
    const result = await f.coordinator.renameBatch({ pairs });
    expect(result.status).toBe('refused');
    expect(result.reason).toContain('folded edit');
    expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
    expect(f.asset.opCount).toBe(0);
  });

  it('rejects a stale field preview before CONNECT changes', async () => {
    const f = build();
    const pair = await planIn(f, 'Asset/A', 'X');
    f.registry.getNode('Asset/Panel')!.userData.realvirtual.WebOperatorPanel.Config = '{}';
    expect((await f.coordinator.renameBatch({ pairs: [pair] })).status).toBe('refused');
    expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
  });

  it('finds a dependent target by its object after a path change while awaiting CONNECT', async () => {
    const f = build();
    const panel = f.registry.getNode('Asset/Panel')!;
    const pair = await planIn(f, 'Asset/A', 'X');
    f.connect.onApply = () => {
      panel.name = 'MovedPanel';
      f.registry.recomputePathsForSubtrees([panel]);
    };
    expect((await f.coordinator.renameBatch({ pairs: [pair] })).status).toBe('committed');
    expect(field(f, 'Asset/MovedPanel', 'WebOperatorPanel', 'Config')).toContain('"X"');
    await f.asset.undo();
    expect(field(f, 'Asset/MovedPanel', 'WebOperatorPanel', 'Config')).toContain('"A"');
    await f.asset.redo();
    expect(field(f, 'Asset/MovedPanel', 'WebOperatorPanel', 'Config')).toContain('"X"');
  });

  it('compensates if a new model owner appears while awaiting CONNECT', async () => {
    const f = build();
    const pair = await planIn(f, 'Asset/A', 'X');
    let injected = false;
    f.connect.onApply = () => {
      if (!injected) { f.store.register('A', 'Asset/Outside', false, 'PLCInputBool'); injected = true; }
    };
    expect((await f.coordinator.renameBatch({ pairs: [pair] })).status).toBe('aborted');
    expect(f.asset.opCount).toBe(0);
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
  });

  it('compensates if the same environment object is redirected to a different document during CONNECT', async () => {
    const f = build();
    const pair = await planIn(f, 'Asset/A', 'X');
    f.connect.onApply = () => { f.env.docs.model = f.sceneTarget; };
    expect((await f.coordinator.renameBatch({ pairs: [pair] })).status).toBe('aborted');
    expect(f.asset.opCount).toBe(0);
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
  });

  it('refuses inside an outer transaction and preserves that transaction', async () => {
    const f = build();
    const pairs = [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')];
    const heads = f.asset.historyHead();
    await f.asset.withTransaction('outer', async () => {
      expect((await f.coordinator.renameBatch({ pairs })).status).toBe('refused');
      expect(f.asset.transactionOpen).toBe(true);
      expect(f.asset.historyHead()).toEqual(heads);
      expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
    });
  });

  it('compensates a transaction close failure and restores the original redo branch', async () => {
    const f = build();
    await f.assetTarget.setField('Asset/A', 'PLCInputBool', 'Comment', 'one', undefined);
    await f.assetTarget.setField('Asset/A', 'PLCInputBool', 'Comment', 'two', 'one');
    await f.asset.undo();
    const heads = f.asset.historyHead(), redo = f.asset.redoBranch();
    const pairs = [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')];
    vi.spyOn(f.asset, 'endTransaction').mockImplementationOnce(async token => {
      await f.asset.abortTransaction(token);
      throw new Error('transaction close failed');
    });
    expect((await f.coordinator.renameBatch({ pairs })).status).toBe('aborted');
    expect(f.asset.historyHead()).toEqual(heads);
    expect(f.asset.redoBranch()).toEqual(redo);
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
  });
});
