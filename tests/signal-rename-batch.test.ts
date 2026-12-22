// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planSignalRenameBatch } from '../src/core/engine/rv-signal-rename-batch';
import { field, makeRenameFixture, node, plc, planIn } from './helpers/signal-rename-fixture';

function build() {
  const f = makeRenameFixture(root => {
    node('A', root, plc('PLCInputBool', 'A'));
    node('B', root, plc('PLCInputBool', 'B'));
    node('SensorA', root, { WebSensor: { SignalBool: 'A' } });
    node('SensorB', root, { WebSensor: { SignalBool: 'B' } });
  }, { connectNames: ['A', 'B'] });
  f.store.set('A', true);
  f.store.forceSignal('A', true);
  return f;
}

async function batch(f: ReturnType<typeof build>) {
  return { pairs: [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')] };
}

describe('signal rename batch — one journal and history entry', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']));
  afterEach(() => vi.unstubAllGlobals());

  it('moves two pairs, chains CONNECT revisions and undoes/redoes everything once', async () => {
    const f = build();
    const result = await f.coordinator.renameBatch(await batch(f));
    expect(result.status).toBe('committed');
    expect(f.coordinator.journal()).toHaveLength(1);
    expect(f.coordinator.entry(result.journalId!)!.pairs!.map(p => [p.oldName, p.newName]))
      .toEqual([['A', 'X'], ['B', 'Y']]);
    expect(f.asset.opCount).toBe(1);
    expect(field(f, 'Asset/SensorA', 'WebSensor', 'SignalBool')).toBe('X');
    expect(field(f, 'Asset/SensorB', 'WebSensor', 'SignalBool')).toBe('Y');
    expect(f.connect.calls.filter(c => !c.preview).map(c => c.revision)).toEqual(['r1', 'r2']);
    expect(f.store.get('X')).toBe(true);
    expect(f.store.isForced('X')).toBe(true);
    await f.asset.undo();
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
    expect(f.store.isForced('A')).toBe(true);
    expect(field(f, 'Asset/B', 'PLCInputBool', 'Name')).toBe('B');
    await f.asset.redo();
    expect([...f.connect.names].sort()).toEqual(['X', 'Y']);
    expect(f.store.hasPendingRename).toBe(false);
    expect(f.asset.opCount).toBe(1);
  });

  it('replays the trigger document last on undo and first on redo', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      node('Links', root, { SignalLinks: { Mappings: [{ signal: 'P.Start', sourceKind: 'internal' }] } });
    });
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P/Start',
      componentType: 'PLCInputBool', field: 'Global', prev: undefined, value: true }, f.env);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    const model = vi.spyOn(f.asset, 'replayHistory'), overlay = vi.spyOn(f.sceneDoc, 'replayHistory');
    await f.asset.undo();
    expect(overlay.mock.invocationCallOrder[0]).toBeLessThan(model.mock.invocationCallOrder[0]);
    await f.asset.redo();
    expect(model.mock.invocationCallOrder[1]).toBeLessThan(overlay.mock.invocationCallOrder[1]);
  });

  it('refuses a Global toggle whose runtime name another node already owns (plan-2794 rule in the batch)', async () => {
    const f = makeRenameFixture(root => {
      const p = node('P', root, { InstanceScope: {}, IntegratedReference: {} });
      node('Start', p, plc('PLCInputBool', 'Start'));
      node('Start', root, plc('PLCInputBool', 'Start'));
    });
    const plan = await planSignalRenameBatch(f.viewer, { kind: 'set-field', nodePath: 'Asset/P/Start',
      componentType: 'PLCInputBool', field: 'Global', prev: undefined, value: true }, f.env);
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('refused');
    expect(result.reason).toContain('already exists');
    expect(f.asset.opCount).toBe(0);
    expect(f.coordinator.journal()).toEqual([]);
  });

  it('uses the same pairs journal for apply of a single rename', async () => {
    const f = build();
    const result = await f.coordinator.apply(await planIn(f, 'Asset/A', 'X'));
    expect(result.status).toBe('committed');
    expect(f.coordinator.entry(result.journalId!)!.pairs).toHaveLength(1);
    await f.asset.undo();
    expect(f.store.get('A')).toBe(true);
    await f.asset.redo();
    expect(f.store.isForced('X')).toBe(true);
  });

  it('compensates both pairs when a dependent field fails', async () => {
    const f = build();
    const heads = [f.asset.historyHead(), f.sceneDoc.historyHead()];
    f.assetTarget.failField = 'SignalBool';
    const result = await f.coordinator.renameBatch(await batch(f));
    expect(result.status).toBe('aborted');
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
    expect([f.asset.historyHead(), f.sceneDoc.historyHead()]).toEqual(heads);
    expect(f.store.isForced('A')).toBe(true);
    expect(f.store.hasPendingRename).toBe(false);
  });

  it('refuses batch execution with the gate off before changing anything', async () => {
    const f = build();
    const plan = await batch(f);
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('refused');
    expect(f.coordinator.journal()).toEqual([]);
    expect(f.connect.calls.filter(c => !c.preview)).toEqual([]);
    expect(f.asset.opCount).toBe(0);
  });
});

describe('single rename compatibility with the placement gate off', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('preserves the complete document bytes and process image through undo/redo', async () => {
    const snapshot = async (gate: boolean) => {
      vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
      const f = build();
      const states: string[] = [];
      const capture = () => states.push(JSON.stringify({
        tree: f.root.toJSON(), signals: [...f.store.getAll()],
        names: [...f.connect.names].sort(), heads: [f.asset.historyHead(), f.sceneDoc.historyHead()],
        forced: ['A', 'X'].map(n => f.store.isForced(n)),
      }, (key, value) => {
        // History lengths and head presence must match; fresh operation ids cannot.
        if (key === 'topId' || key === 'redoTopId') return value === undefined ? undefined : Boolean(value);
        return ['uuid', 'id', 'ts'].includes(key) ? undefined : value;
      }));
      capture();
      await f.coordinator.apply(await planIn(f, 'Asset/A', 'X')); capture();
      await f.asset.undo(); capture();
      await f.asset.redo(); capture();
      return states;
    };
    expect(await snapshot(true)).toEqual(await snapshot(false));
  });
});
