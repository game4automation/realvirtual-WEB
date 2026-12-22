// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { registerPlcSnapshots } from '@rv-private/plc/rv-plc-snapshot';
import { stationWorld, equalBytes } from './mu-data-des-station-fixture';
import { slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { getProblems } from '../../src/core/hmi/problems-store';
import { fromSnapshotData } from '../../src/core/engine/rv-snapshot-contract';
import type { SignalValue } from '../../src/core/sim-event-facade';
import type { MUDataDESStations } from '../../src/features/mu-data-des-stations';

async function textWorld(json = false, ReadTime = 0, limit = 128) {
  const w = await stationWorld({ documents: true });
  const scan = w.signal('scan', '', 'PLCInputText'), ok = w.signal('ok', false, 'PLCInputBool');
  const output = w.signal('output', '', 'PLCOutputText'), fire = w.signal('fire', false, 'PLCOutputBool');
  w.signalStore.setTextLimit('scan', limit); w.signalStore.setTextLimit('output', limit);
  const reader = w.reader({ Field: 'source', DataText: scan, ReadOK: ok, ReadTime });
  const writer = w.writer({ Field: 'destination', Source: 'Signal', ValueText: output,
    TextAs: json ? 'Json' : 'Text', TriggerOnEnter: false, Trigger: fire });
  w.start();
  // Use the real compiler/guest/DES scan and production PLC snapshot provider, as in plc-des-scheduler tests.
  const runtime = new RVPlcRuntime(w.signalStore), plc = runtime.ensure('#Other', 'Main', 0);
  w.own(() => runtime.dispose());
  const code = `PROGRAM Main
    VAR_EXTERNAL input : STRING(128); (* @signal: scan *)
      ready : BOOL; (* @signal: ok *)
      output : STRING(128); (* @signal: output *)
      fire : BOOL; (* @signal: fire *) END_VAR
    IF ready THEN output := ${json ? 'input' : "CONCAT(input, '-PLC')"}; END_IF;
    fire := ready;
    END_PROGRAM`;
  expect((await plc.deploy(code)).filter(d => d.severity === 'error')).toEqual([]);
  await plc.run(); plc.rebaseSimTime(0);
  let muPasses = 0;
  const order: string[] = [];
  const scans: Array<{ input: SignalValue | undefined; muPasses: number }> = [];
  const host = Reflect.get(reader, 'host') as MUDataDESStations;
  const settle = host.settle.bind(host);
  const spy = vi.spyOn(host, 'settle').mockImplementation((...args) => { order.push('mu.data'); muPasses++; return settle(...args); });
  w.own(() => spy.mockRestore());
  w.own(w.runner.simEvents.registerEventParticipant('core.logic', 10, {
    readSet: () => plc.desReadSet(), dueTime: t => plc.desDueTime(t), holdsRun: () => true,
    settle: (t, image) => {
      order.push('core.logic');
      scans.push({ input: image.get('scan'), muPasses });
      const changed = plc.scanAt(t, image); return changed.memChanged || changed.fbChanged;
    },
  }));
  w.own(registerPlcSnapshots(w.runner.simEvents, { runtime, addressOf: path => path,
    modelCode: () => code, isActive: () => true, autoStarted: () => true }));
  const writes: unknown[] = [];
  w.own(w.store.onDocumentChange(change => {
    if (change.path.length === 1 && change.path[0] === 'destination' && change.writer !== 'station-test')
      writes.push(w.store.get(change.id, 'destination'));
  }));
  const signals: Array<[string, SignalValue]> = [];
  w.own(w.signalStore.observeWrites(batch => {
    for (const [name, value] of batch) if (['scan', 'output', 'fire'].includes(name)) signals.push([name, value]);
  }));
  const resetTrace = () => { scans.length = 0; signals.length = 0; order.length = 0; muPasses = 0; };
  w.flush(); resetTrace();
  function arrive(source: string | Record<string, string>) {
    const mu = w.mu(); expect(w.store.set(mu.id, 'source', source, 'station-test', mu.generation)).toBe(true);
    // A known JSON target ensures TextAs cannot accidentally select a scalar slot.
    w.store.set(mu.id, 'destination', json ? {} : '', 'station-test', mu.generation);
    expect(w.subject.acceptMU(mu)).toBe(true); return mu;
  }
  return { ...w, plc, reader, writer, scans, signals, writes, arrive, order, resetTrace };
}

describe('real ST STRING scans and MU-data DES stations', () => {
  it('passes Reader text through a real STRING program and writes the transformed value once', async () => {
    const w = await textWorld(), mu = w.arrive('part-17'); w.flush();
    expect(w.store.get(mu.id, 'destination')).toBe('part-17-PLC');
    expect(slotFeedbackValue(w.reader, 'ReadCount')).toBe(1); expect(w.writes).toHaveLength(1);
    expect(w.signals).toEqual([['scan', 'part-17'], ['output', 'part-17-PLC'], ['fire', true]]);
  });

  it('sees Reader output in the following round and consumes the PLC trigger with its own batch value', async () => {
    const w = await textWorld();
    w.runner.simEvents.wake('core.logic'); const mu = w.arrive('first'); w.flush();
    expect(w.scans[0]).toEqual({ input: '', muPasses: 0 });
    expect(w.scans.find(scan => scan.input === 'first')).toEqual({ input: 'first', muPasses: 1 });
    expect(w.store.get(mu.id, 'destination')).toBe('first-PLC');
    // A later value-only batch must not leak backwards into the preceding trigger batch.
    w.signalStore.setMany({ fire: false, output: 'second' }, 0);
    w.signalStore.setMany({ fire: true, output: 'same-batch' }, 0);
    w.signalStore.set('output', 'later', 0); w.flush();
    expect(w.store.get(mu.id, 'destination')).toBe('same-batch');
    expect(w.writes).toEqual(['first-PLC', 'same-batch']);
  });

  it('runs the PLC before mu.data in the same round and sees Reader text completed before that round', async () => {
    const w = await textWorld(false, .2), mu = w.arrive('same-round'); w.flush(0); w.resetTrace();
    // A material-priority completion queues text before Core.Settle; both participants run in its first round.
    w.at(.2, () => w.reader.hostDue(.2)); w.flush(.2);
    expect(w.order.slice(0, 2)).toEqual(['core.logic', 'mu.data']);
    expect(w.scans[0]).toEqual({ input: 'same-round', muPasses: 0 });
    expect(w.store.get(mu.id, 'destination')).toBe('same-round-PLC');
    expect(w.writes).toEqual(['same-round-PLC']); expect(slotFeedbackValue(w.reader, 'ReadCount')).toBe(1);
    expect(w.signals).toEqual([['scan', 'same-round'], ['output', 'same-round-PLC'], ['fire', true]]);
  });

  it.each([31, 32])('round-trips JSON through STRING at encoded length %s with signal limit 32', async length => {
    const w = await textWorld(true, 0, 32), value = { a: 'x'.repeat(length - 8) };
    expect(JSON.stringify(value)).toHaveLength(length);
    const mu = w.arrive(value); w.flush();
    expect(slotFeedbackValue(w.reader, 'ReadCount')).toBe(1);
    expect(slotFeedbackValue(w.reader, 'ReadOK')).toBe(length === 31);
    expect(w.store.get(mu.id, 'destination')).toEqual(length === 31 ? value : {});
    expect(w.writes).toHaveLength(length === 31 ? 1 : 0);
    expect(getProblems().filter(p => p.code === 'mu-data-subtree-too-long')).toHaveLength(length === 32 ? 1 : 0);
  });

  it('continues text in the process image and a waiting batch byte-identically in A, B and B-immediate', async () => {
    const a = await textWorld(false, .2), b = await textWorld(false, .2), immediate = await textWorld(false, .2);
    for (const w of [a, immediate]) {
      w.signalStore.set('scan', 'baseline', 0); w.flush(0);
      // The real deadline runs in an earlier-priority material action; capture after it returns, before Core.Settle.
      w.at(.2, () => w.reader.hostDue(.2)); w.arrive('pending'); w.flush(0);
      expect(w.manager.processUpTo(.2, 1).processed).toBe(1);
    }
    const cut = a.snapshot(), raw = JSON.stringify(cut);
    const core = fromSnapshotData(cut.parts.find(p => p.key === 'core.settle')!.state, { participant: 'core.settle', codecs: {
      dues: 'map', image: 'map', 'image[][1]': 'map', 'image[][1][][1]': 'number-tags',
      batches: 'map', 'batches[][1][]': 'map', 'batches[][1][][][1]': 'number-tags',
    } }) as { image: Map<string, Map<string, SignalValue>>; batches: Map<string, Map<string, SignalValue>[]> };
    expect(core.image.get('core.logic')!.get('scan')).toBe('baseline');
    expect(core.batches.get('core.logic')!.some(batch => batch.get('scan') === 'pending')).toBe(true);
    equalBytes(JSON.stringify(immediate.snapshot()), raw, 'B-immediate before text restore');
    for (const w of [b, immediate]) { w.runner.restoreFull(JSON.parse(raw)); equalBytes(JSON.stringify(w.snapshot()), raw, 'text after restore'); }
    for (const w of [a, b, immediate]) {
      w.flush(.2); expect(w.store.get(0, 'destination')).toBe('pending-PLC');
      expect(slotFeedbackValue(w.reader, 'ReadCount')).toBe(1); expect(w.writes).toHaveLength(1);
    }
    equalBytes(JSON.stringify(b.snapshot()), JSON.stringify(a.snapshot()), 'B text continuation');
    equalBytes(JSON.stringify(immediate.snapshot()), JSON.stringify(a.snapshot()), 'B-immediate text continuation');
  });
});
