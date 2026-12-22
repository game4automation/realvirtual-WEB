// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { stationWorld, equalBytes } from './mu-data-des-station-fixture';
import { MUDataDESStations, stationSnapshotSchema, type MUDataStationSnapshot } from '../../src/features/mu-data-des-stations';
import { fromSnapshotData } from '../../src/core/engine/rv-snapshot-contract';
import { slotFeedbackSource, slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { clearProblem, getProblems } from '../../src/core/hmi/problems-store';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';
import type { SignalValue } from '../../src/core/sim-event-facade';

const clone = <T>(value: T): T => structuredClone(value);
const state = (frame: DESSnapshotV4) => frame.parts.find(part => part.key === 'mu.data')!.state as unknown as MUDataStationSnapshot;
const decoded = (frame: DESSnapshotV4) => fromSnapshotData(frame.parts.find(part => part.key === 'mu.data')!.state,
  { participant: 'mu.data', ...stationSnapshotSchema }) as unknown as MUDataStationSnapshot;
type World = Awaited<ReturnType<typeof stationWorld>>;

function rejectUnchanged(w: World, bad: DESSnapshotV4, message: string): void {
  const before = JSON.stringify(w.snapshot()), writes = vi.fn(), off = w.signalStore.observeWrites(writes);
  try { expect(() => w.runner.restoreFull(bad)).toThrow(message); }
  finally { off(); }
  expect(writes).not.toHaveBeenCalled();
  equalBytes(JSON.stringify(w.snapshot()), before, 'rejected restore retains the entire frame and RNG');
}

describe('final station snapshot review', () => {
  it('reconciles retirement and overflow problems in both restore directions without slot activity', async () => {
    const w = await stationWorld({ documents: true }), reader = w.reader(); w.writer(); w.start();
    // Cut past the runner's completion edge so restoring an empty queue preserves the entire frame (LOP #591).
    w.runner.setEndTime(w.runner.endTime);
    expect(w.runner.runComplete?.reason).toBe('queue-drained');
    const clean = w.snapshot(), host = Reflect.get(reader, 'host') as MUDataDESStations;
    expect((clean.parts.find(part => part.key === 'des.manager')!.state as unknown as { completeNotified: boolean }).completeNotified).toBe(true);
    const mu = w.mu(17); w.subject.acceptMU(mu); w.subject.releaseMU(mu);
    const get = vi.spyOn(w.store, 'get').mockImplementationOnce(() => { throw new Error('retirement read failed'); });
    try { w.manager.retireMU(mu); } finally { get.mockRestore(); }
    host.onSettleOverflow('test overflow');
    const problems = () => getProblems().filter(p => p.id.startsWith('mu-data-retirement-document:') || p.code === 'mu-data-stations-overflow');
    expect(problems().map(p => p.code).sort()).toEqual(['mu-data-stations-overflow', 'mu-data-value']);
    const writes = vi.fn(), feedback = vi.fn(), off = w.signalStore.observeWrites(writes);
    const source = slotFeedbackSource(reader, 'ReadCount')!; source.addFeedbackListener(feedback);
    try {
      w.runner.restoreFull(clone(clean)); expect(problems()).toEqual([]);
      equalBytes(JSON.stringify(w.snapshot()), JSON.stringify(clean));
      host.onSettleOverflow('saved overflow'); const overflow = w.snapshot();
      clearProblem('mu-data-stations-overflow:mu.data'); expect(problems()).toEqual([]);
      w.runner.restoreFull(clone(overflow));
      expect(problems().map(p => p.code)).toEqual(['mu-data-stations-overflow']);
      equalBytes(JSON.stringify(w.snapshot()), JSON.stringify(overflow));
      w.runner.restoreFull(clone(clean)); expect(problems()).toEqual([]);
      expect(writes).not.toHaveBeenCalled(); expect(feedback).not.toHaveBeenCalled();
    } finally { off(); source.removeFeedbackListener(feedback); }
  });

  it.each<SignalValue>([2.5, NaN, Infinity, -Infinity, true, 'wrong target type'])(
    'validates its own raw ValueInt=%s and numeric Trigger snapshot and continues byte-identically', async value => {
      const make = async () => {
        const w = await stationWorld({ documents: true });
        const input = w.signal('value', typeof value === 'string' ? '' : 0, typeof value === 'string' ? 'PLCOutputText' : 'PLCOutputInt');
        const trigger = w.signal('trigger', false, 'PLCOutputBool');
        const writer = w.writer({ Source: 'Signal', ValueInt: input, Trigger: trigger });
        const reader = w.reader({ Trigger: trigger }); w.start(); return { w, writer, reader };
      };
      const a = await make(), b = await make(), immediate = await make();
      for (const r of [a, immediate]) {
        const mu = r.w.mu(17);
        r.w.signalStore.setMany({ value, trigger: 1 }, 0);
        expect(r.w.subject.acceptMU(mu)).toBe(true); r.w.flush();
        expect(r.w.store.get(mu.id, 'value')).toBe(17);
        expect(slotFeedbackValue(r.writer, 'Written')).toBe(false);
        expect(slotFeedbackValue(r.reader, 'ReadCount')).toBe(1);
      }
      const cut = a.w.snapshot(), raw = JSON.stringify(cut);
      const saved = decoded(cut);
      expect(saved.stations.find(s => s.kind === 'writer')!.inputs.ValueInt).toBe(value);
      expect(saved.stations.every(s => s.inputs.Trigger === 1 && !s.triggerLevel)).toBe(true);
      equalBytes(JSON.stringify(immediate.w.snapshot()), raw);
      for (const r of [b, immediate]) { r.w.runner.restoreFull(clone(cut)); equalBytes(JSON.stringify(r.w.snapshot()), raw); }
      for (const r of [a, b, immediate]) {
        r.w.signalStore.setMany({ value: typeof value === 'string' ? '7' : 7, trigger: true }, 0); r.w.flush(.1);
        const expected = typeof value === 'string' ? 17 : 7;
        expect(r.w.store.get(0, 'value')).toBe(expected);
        expect(slotFeedbackValue(r.reader, 'DataInt')).toBe(expected);
      }
      for (const r of [b, immediate]) equalBytes(JSON.stringify(r.w.snapshot()), JSON.stringify(a.w.snapshot()));
    });

  it('keeps the reader output checks aligned with the actual integer and float publication', async () => {
    const w = await stationWorld({ documents: true }), reader = w.reader({ Field: 'fraction' }); w.start();
    const mu = w.mu(); expect(w.store.set(mu.id, 'fraction', 2.5, 'station-test', mu.generation)).toBe(true);
    w.subject.acceptMU(mu); w.flush();
    expect(slotFeedbackValue(reader, 'DataInt')).toBe(0); expect(slotFeedbackValue(reader, 'DataFloat')).toBe(2.5);
    const cut = w.snapshot(); w.runner.restoreFull(clone(cut)); equalBytes(JSON.stringify(w.snapshot()), JSON.stringify(cut));
  });

  it.each(['occupant-after-pending', 'pending-time-backwards'] as const)('rejects %s before commit', async kind => {
    const w = await stationWorld({ documents: true }); w.reader(); w.writer({ TriggerOnEnter: false }); w.start();
    w.subject.acceptMU(w.mu()); w.flush();
    w.at(.1, () => { w.subject.acceptMU(w.mu(27)); w.subject.acceptMU(w.mu(39)); });
    expect(w.manager.processUpTo(.1, 1).processed).toBe(1);
    const bad = clone(w.snapshot()), saved = state(bad);
    expect(saved.pending).toHaveLength(4);
    if (kind === 'occupant-after-pending') {
      // A rebind may leave sequence gaps, but cannot make an evaluated occupant newer than pending work.
      saved.stations[0].rebindPending = true;
      saved.pending[2].seq++; saved.pending[3].seq++; saved.seq++;
      saved.stations[0].occupants[0].arrivalSeq = saved.pending[1].seq + 1;
    } else saved.pending[1].t = .05;
    rejectUnchanged(w, bad, kind === 'occupant-after-pending'
      ? 'occupant arrivalSeq is not before pending' : 'pending station time moved backwards');
  });

  it.each([true, false])('rejects direct/bound slot mismatch with the binding diagnostic (source bound=%s)', async sourceBound => {
    const make = async (bound: boolean) => {
      const w = await stationWorld({ documents: true });
      const value = w.signal('value', 0, 'PLCOutputInt');
      // The reader retains the same prepared read inventory in both worlds.
      w.reader({ Trigger: value }); w.writer({ Source: 'Signal', ValueInt: bound ? value : null }); w.start(); return w;
    };
    const a = await make(sourceBound), b = await make(!sourceBound), cut = a.snapshot();
    expect(state(cut).reads).toEqual(state(b.snapshot()).reads);
    rejectUnchanged(b, cut, 'station bindings differ');
  });

  it('pins the local settle decoding schema to the unexported core.settle literal', () => {
    const literal = (path: string, name: string) => {
      const source = readFileSync(resolve(__dirname, '../..', path), 'utf8');
      const found = source.match(new RegExp(`const ${name}: SnapshotSchema = (\\{\\s*codecs:\\s*\\{[\\s\\S]*?\\}\\s*\\})\\s*;`));
      expect(found, `${path}: missing ${name} literal`).not.toBeNull();
      return found![1].replace(/\s+/g, '');
    };
    expect(literal('src/features/mu-data-des-stations.ts', 'settleSnapshotSchema'))
      .toBe(literal('src/plugins/des/rv-des-settle.ts', 'schema'));
  });
});
