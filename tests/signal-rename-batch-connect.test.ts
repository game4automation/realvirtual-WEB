// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRenameFixture, node, plc, planIn } from './helpers/signal-rename-fixture';
import { moveSignalRenamePair } from '../src/core/engine/rv-signal-rename-batch-connect';

async function setup() {
  const f = makeRenameFixture(root => {
    node('A', root, plc('PLCInputBool', 'A'));
    node('B', root, plc('PLCInputBool', 'B'));
  }, { connectNames: ['A', 'B'] });
  const plan = { pairs: [await planIn(f, 'Asset/A', 'X'), await planIn(f, 'Asset/B', 'Y')] };
  return { f, plan };
}

describe('batch CONNECT pair state machine', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']));
  afterEach(() => vi.unstubAllGlobals());

  it('chains exact revisions and journals inverse calls before sending them', async () => {
    const { f, plan } = await setup();
    f.store.forceSignal('A', true);
    f.store.forceSignal('B', false);
    f.connect.onApply = () => {
      const call = f.connect.calls.at(-1)!;
      const pairs = f.coordinator.journal()[0].pairs!;
      const pair = pairs.find(p => p.oldName === call.from || p.newName === call.from)!;
      const leg = pair.oldName === call.from ? pair.forward : pair.backward;
      expect(leg).toMatchObject({ state: 'open', operationId: call.operationId, revisionBefore: call.revision });
    };
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(f.connect.calls.filter(c => !c.preview).map(c => c.revision)).toEqual(['r1', 'r2']);
    expect(f.store.getForcedValue('X')).toBe(true);
    expect(f.store.getForcedValue('Y')).toBe(false);
    await f.asset.undo();
    expect(f.store.getForcedValue('A')).toBe(true);
    expect(f.store.getForcedValue('B')).toBe(false);
    await f.asset.redo();
    expect(f.store.getForcedValue('X')).toBe(true);
    expect(f.store.getForcedValue('Y')).toBe(false);
  });

  it('does not call CONNECT from the pair primitive or batch history with the gate off', async () => {
    const { f, plan } = await setup();
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    const before = f.asset.historyHead();
    f.connect.calls.length = 0;
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(await moveSignalRenamePair(f.env, { oldName: 'A', newName: 'X', forward: { state: 'open' }, backward: { state: 'open' } }, false, null, 'off')).toMatchObject({ kind: 'rejected' });
    await f.asset.undo();
    expect(f.asset.historyHead()).toEqual(before);
    expect(f.connect.calls).toEqual([]);
  });

  it('leaves an unknown operation locked while its gate is closed', async () => {
    const { f, plan } = await setup();
    f.connect.failNext = [undefined as never, 'lost-pending'];
    const result = await f.coordinator.renameBatch(plan);
    const entry = f.coordinator.entry(result.journalId!)!;
    f.connect.statuses.set(entry.pairs![1].forward.operationId!, 'committed');
    f.connect.calls.length = 0;
    const poll = vi.spyOn(f.connect, 'fetchStatus');
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(await f.coordinator.recheck(entry.id)).toBe('unknown');
    expect(poll).not.toHaveBeenCalled();
    expect(f.connect.calls).toEqual([]);
    expect(f.coordinator.lockedBy).toBe(entry.id);
  });

  it.each(['mismatch', 'failed-after-persist', 'lost-committed'] as const)('preserves both force pins after pair 2 %s', async failure => {
    const { f, plan } = await setup();
    f.store.forceSignal('A', true); f.store.forceSignal('B', false);
    f.connect.failNext = [undefined as never, failure];
    const result = await f.coordinator.renameBatch(plan);
    if (failure === 'lost-committed') {
      expect(result.status).toBe('committed');
      await f.asset.undo();
    } else expect(result.status).toBe('aborted');
    expect(f.store.getForcedValue('A')).toBe(true);
    expect(f.store.getForcedValue('B')).toBe(false);
    expect(f.store.hasPendingRename).toBe(false);
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
  });

  it.each(['mismatch', 'failed-after-persist'] as const)('compensates pair 2 %s in reverse order', async failure => {
    const { f, plan } = await setup();
    f.connect.failNext = [undefined as never, failure];
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('aborted');
    const moves = f.connect.calls.filter(c => !c.preview).map(c => `${c.from}>${c.to}`);
    expect(moves).toEqual(failure === 'mismatch'
      ? ['A>X', 'B>Y', 'X>A'] : ['A>X', 'B>Y', 'Y>B', 'X>A']);
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
    expect(f.asset.opCount).toBe(0);
    expect(new Set(f.connect.calls.filter(c => !c.preview).map(c => c.operationId)).size).toBe(moves.length);
  });

  it('journals each pair operation before sending it', async () => {
    const { f, plan } = await setup();
    f.connect.onApply = () => {
      const call = f.connect.calls.at(-1)!;
      const pair = f.coordinator.journal()[0].pairs!.find(p => p.oldName === call.from)!;
      expect(pair.forward).toMatchObject({ operationId: call.operationId, revisionBefore: call.revision, state: 'open' });
    };
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    expect(f.coordinator.journal()[0].pairs!.map(p => p.forward.state)).toEqual(['applied', 'applied']);
  });

  it('rechecks unknown pair 2, compensates it and pair 1, and holds the whole lock', async () => {
    const { f, plan } = await setup();
    f.store.forceSignal('A', true); f.store.forceSignal('B', false);
    f.connect.failNext = [undefined as never, 'lost-pending'];
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('unknown');
    expect(f.coordinator.lockedBy).toBe(result.journalId);
    expect(f.asset.opCount).toBe(0);
    expect([...f.connect.names].sort()).toEqual(['B', 'X']);
    expect((await f.coordinator.renameBatch(plan)).status).toBe('refused');
    const entry = f.coordinator.entry(result.journalId!)!;
    f.connect.names.delete('B'); f.connect.names.add('Y'); f.connect.revision++;
    f.connect.statuses.set(entry.pairs![1].forward.operationId!, 'committed');
    expect(await f.coordinator.recheck(entry.id)).toBe('aborted');
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
    expect(f.coordinator.lockedBy).toBeNull();
    expect(f.problems.entries.size).toBe(0);
    expect(f.store.getForcedValue('A')).toBe(true);
    expect(f.store.getForcedValue('B')).toBe(false);
  });

  it('keeps an unknown inverse locked and resumes the remaining inverse pairs after recheck', async () => {
    const { f, plan } = await setup();
    f.store.forceSignal('A', true); f.store.forceSignal('B', false);
    f.assetTarget.failField = 'Name';
    f.connect.failNext = [undefined as never, undefined as never, 'lost-pending'];
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('unknown');
    const entry = f.coordinator.entry(result.journalId!)!;
    expect(entry.pairs![1].backward.state).toBe('unknown');
    f.connect.names.delete('Y'); f.connect.names.add('B'); f.connect.revision++;
    f.connect.statuses.set(entry.pairs![1].backward.operationId!, 'committed');
    expect(await f.coordinator.recheck(entry.id)).toBe('aborted');
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
    expect(f.store.hasPendingRename).toBe(false);
    expect(f.store.getForcedValue('A')).toBe(true);
    expect(f.store.getForcedValue('B')).toBe(false);
  });

  it('does not repair an inconsistent CONNECT operation while the gate is closed', async () => {
    const { f, plan } = await setup();
    f.assetTarget.failField = 'Name';
    f.connect.failNext = [undefined as never, undefined as never, undefined as never, 'mismatch'];
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('inconsistent');
    f.connect.calls.length = 0;
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(await f.coordinator.repair(result.journalId!)).toBe('inconsistent');
    expect(f.connect.calls).toEqual([]);
  });

  it('repairs a rejected compensation without repeating a successful inverse', async () => {
    const { f, plan } = await setup();
    f.assetTarget.failField = 'Name';
    f.connect.failNext = [undefined as never, undefined as never, undefined as never, 'mismatch'];
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('inconsistent');
    expect(await f.coordinator.repair(result.journalId!)).toBe('aborted');
    expect(f.connect.calls.filter(c => !c.preview && c.from === 'Y')).toHaveLength(1);
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
  });

  it('compensates a rejected second undo pair and leaves both history heads unchanged', async () => {
    const { f, plan } = await setup();
    expect((await f.coordinator.renameBatch(plan)).status).toBe('committed');
    const heads = [f.asset.historyHead(), f.sceneDoc.historyHead()];
    f.connect.failNext = [undefined as never, 'mismatch'];
    await f.asset.undo();
    expect(f.asset.lastHistoryInterception?.verdict).toBe('refused');
    expect([f.asset.historyHead(), f.sceneDoc.historyHead()]).toEqual(heads);
    expect([...f.connect.names].sort()).toEqual(['X', 'Y']);
    await f.asset.undo();
    expect([...f.connect.names].sort()).toEqual(['A', 'B']);
  });

  it('keeps an inverse failed-after-persist inconsistent rather than claiming successful repair', async () => {
    const { f, plan } = await setup();
    f.assetTarget.failField = 'Name';
    f.connect.failNext = [undefined as never, undefined as never, 'failed-after-persist'];
    const result = await f.coordinator.renameBatch(plan);
    expect(result.status).toBe('inconsistent');
    expect(await f.coordinator.repair(result.journalId!)).toBe('inconsistent');
    expect(f.coordinator.entry(result.journalId!)!.error).toContain('live state needs repair');
  });
});
