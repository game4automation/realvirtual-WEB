// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sink-delete-signal.test.ts — Unity parity of `Sink.Delete` (PLCOutputBool).
 *
 * Unity Sink.cs: when `Delete` is wired, `DeleteMus = Delete.Value`; a rising
 * edge deletes every MU in the sink, while true entering MUs are deleted at
 * once, while false MUs collect. Unwired, the authored `DeleteMus` applies.
 *
 * Loaded through the real bake pipeline from a GLB whose Sink carries the
 * `Delete` ComponentReference exactly as Unity exports it, so the schema slot,
 * the reference resolution and the wiring are all covered.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { CR, node, sceneToGlb } from './helpers/migrate-769-fixtures';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import type { RVSink } from '../src/core/engine/rv-sink';
import type { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { getSignalSlotFields, isSignalSlotField } from '../src/core/engine/rv-component-registry';
import { slotCommand, slotNeutralize } from '../src/core/engine/rv-slot-io';
import { clearAllProblems } from '../src/core/hmi/problems-store';

const DT = 1 / 60;

async function build(opts: { wired: boolean; deleteMus?: boolean }): Promise<ArrayBuffer> {
  const scene = new Scene();
  scene.name = 'Cell';
  const signals = node('Signals');
  signals.add(node('DeleteSig', { PLCOutputBool: { Name: 'DeleteSig', Status: { Value: false } } }));
  const sinkExtras: Record<string, unknown> = {};
  if (opts.deleteMus !== undefined) sinkExtras.DeleteMus = opts.deleteMus;
  if (opts.wired) sinkExtras.Delete = CR('Signals/DeleteSig', 'realvirtual.PLCOutputBool');
  // Unity exports a sink with its trigger BoxCollider (size in metres) — the AABB source.
  const sink = node('SinkBox', {
    Sink: sinkExtras,
    BoxCollider: { center: { x: 0, y: 0, z: 0 }, size: { x: 0.4, y: 0.4, z: 0.4 } },
  });
  scene.add(signals, sink);
  return sceneToGlb(scene);
}

async function load(opts: { wired: boolean; deleteMus?: boolean }) {
  const result = await loadBakedGLB('sink-delete.glb', new Scene(), {
    data: (await build(opts)).slice(0), loadKinematicsSidecar: false, expectChunks: false,
  });
  const tm = result.transportManager;
  const sink = tm.sinks.find((s) => s.node.name === 'SinkBox') as RVSink;
  const consumed: unknown[] = [];
  sink.subscribeConsumed((mu) => consumed.push(mu));
  return { result, tm, sink, consumed };
}

/** A clone MU (0.05 half size) placed at x inside / outside the sink box. */
function mu(tm: RVTransportManager, x: number): RVMovingUnit {
  const n = new Object3D();
  n.name = `mu@${x}`;
  n.position.set(x, 0, 0);
  n.updateMatrixWorld(true);
  const m = new RVMovingUnit(n, 'test-source', new Vector3(0.05, 0.05, 0.05));
  m.updateAABB();
  tm.mus.push(m);
  return m;
}

afterEach(() => clearAllProblems());

describe('Sink.Delete signal (Unity parity)', () => {
  it('declares Delete as a PLCOutputBool signal slot (inspector renders it as a slot row)', () => {
    expect(isSignalSlotField('Sink', 'Delete')).toBe(true);
    expect(getSignalSlotFields('Sink')).toEqual([
      { field: 'Delete', signal: 'PLCOutputBool', direction: 'plcOutput' },
    ]);
  });

  it('wired: MUs collect while false, a rising edge deletes them, true deletes entering MUs, false collects again', async () => {
    const { result, tm, sink, consumed } = await load({ wired: true });
    expect(sink.Delete).toMatch(/Signals\/DeleteSig$/); // resolved signal address
    expect(sink.DeleteMus).toBe(false); // follows the signal level, not the authored default

    const a = mu(tm, 0);
    const b = mu(tm, 0.1);
    const outside = mu(tm, 3);
    tm.update(DT);
    tm.update(DT);
    expect(consumed).toEqual([]);
    expect(tm.mus).toContain(a);
    expect(tm.mus).toContain(b);

    result.signalStore.set('DeleteSig', true);
    expect(sink.DeleteMus).toBe(true);
    tm.update(DT);
    expect(consumed).toEqual([a, b]);
    expect(tm.mus).not.toContain(a);
    expect(tm.mus).not.toContain(b);
    expect(tm.mus).toContain(outside);

    const c = mu(tm, -0.1); // enters while true → deleted at once
    tm.update(DT);
    expect(consumed).toEqual([a, b, c]);

    result.signalStore.set('DeleteSig', false);
    const d = mu(tm, 0);
    tm.update(DT);
    tm.update(DT);
    expect(consumed).toEqual([a, b, c]);
    expect(tm.mus).toContain(d);
  });

  it('unwired: authored DeleteMus=true deletes at once (unchanged behaviour)', async () => {
    const { tm, sink, consumed } = await load({ wired: false });
    expect(sink.Delete).toBeNull();
    expect(sink.DeleteMus).toBe(true);
    const a = mu(tm, 0);
    tm.update(DT);
    expect(consumed).toEqual([a]);
  });

  it('unwired: authored DeleteMus=false never deletes; a viewer binding drives it and neutralizes back', async () => {
    const { tm, sink, consumed } = await load({ wired: false, deleteMus: false });
    const a = mu(tm, 0);
    tm.update(DT);
    expect(consumed).toEqual([]);

    slotCommand(sink, 'Delete', true);
    expect(sink.DeleteMus).toBe(true);
    tm.update(DT);
    expect(consumed).toEqual([a]);

    slotNeutralize(sink, 'Delete');
    expect(sink.DeleteMus).toBe(false); // back to the authored value
  });
});
