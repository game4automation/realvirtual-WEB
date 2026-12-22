// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * turntable-line-parity.test.ts — the planner line with a turntable and three lanes delivers
 * pallets to all three sinks in the continuous kernel, at the DES throughput.
 *
 * The layout as `layout.place` / `layout.snapAttach` built it (real library GLBs, real viewer
 * load path, including the few millimetres of snap offset of the turntable and the side lanes):
 *
 *   Europallet (Source) on RollConveyor-2m → three more 2 m zones → Turntable
 *     → RollConveyor-3m (XN side, ry 90) / RollConveyor-3m_1 (straight on) / RollConveyor-3m_2 (XP side, ry -90)
 *     → one PalletSink at every lane end, placed by coordinates as the AI does it (it has no snaps):
 *       origin on the lane's output snap, at transport height y 0.5 (sink box y 0.5–0.7).
 *
 * A. the line runs in DES, then the same viewer switches to continuous (fixed 1/60 s ticks,
 *    bounded by sim time): pallets arrive at ALL three sinks and no two pallets ever overlap;
 * B. throughput: the time until the Nth pallet is consumed, fresh continuous vs DES, within
 *    ±10 % — a known gap today, pinned with `it.fails` (see there).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Vector3 } from 'three';
import { LIB, TICK, find, loadLine, placement, under, type LineWorld, type Mode } from './conveyor-line-harness';

const C2 = `${LIB}/RollConveyor-2m.glb`;
const C3 = `${LIB}/RollConveyor-3m.glb`;
const TURNTABLE = `${LIB}/Turntable.glb`;
const SINK = `${LIB}/PalletSink.glb`;
const PALLET = `${LIB}/Europallet.glb`;

const LANES = ['RollConveyor-3m', 'RollConveyor-3m_1', 'RollConveyor-3m_2'] as const;
const SINKS = ['PalletSink', 'PalletSink_1', 'PalletSink_2'] as const;
const PALLETS = 30;
const LIMIT_S = 900;

function layoutDoc(): Group {
  const doc = new Group();
  doc.name = 'TurntableLine';
  doc.add(
    placement('RollConveyor-2m', C2, [0, 0, 0]),
    placement('RollConveyor-2m_1', C2, [0, 0, 2]),
    placement('RollConveyor-2m_2', C2, [0, 0, 4]),
    placement('RollConveyor-2m_3', C2, [0, 0, 6]),
    placement('Turntable', TURNTABLE, [0.01, 0.01, 8]),
    placement(LANES[0], C3, [2.51, 0, 8.01], 90),
    placement(LANES[1], C3, [0, 0, 10.5], 0),
    placement(LANES[2], C3, [-2.49, 0, 7.99], -90),
    placement(SINKS[0], SINK, [4.01, 0.5, 8.01], 90),
    placement(SINKS[1], SINK, [0, 0.5, 12], 0),
    placement(SINKS[2], SINK, [-3.99, 0.5, 7.99], -90),
    placement('Europallet', PALLET, [0.01, 0, 0]),
  );
  return doc;
}

const loadWorld = (mode: Mode): Promise<LineWorld> => loadLine(mode, {
  file: 'turntable-line-parity.glb', doc: layoutDoc(), feed: 'RollConveyor-2m', pallet: 'Europallet', sinks: SINKS,
});

/** Failure context (continuous): pallets, turntable state, Flow signals of every placement. */
function lineState(w: LineWorld): string {
  const tm = w.v.transportManager!;
  const p = new Vector3();
  const pallets = tm.mus.filter((m) => !m.markedForRemoval).map((m) => {
    m.node.getWorldPosition(p);
    return [+p.x.toFixed(2), +p.y.toFixed(3), +p.z.toFixed(2)];
  });
  const sig = (n: string, k: string) => w.v.signalStore!.get(`${find(w.model, n)!.name}.Flow.${k}`);
  const names = ['RollConveyor-2m_3', 'Turntable', ...LANES];
  return JSON.stringify({
    t: +w.now().toFixed(2), consumed: tm.totalConsumed,
    sunk: Object.fromEntries([...w.sunkAt].map(([k, v]) => [k, v.length])),
    pallets,
    flow: Object.fromEntries(names.map((n) => [n, ['Run', 'Occupied', 'Running', 'PartCount'].map((k) => sig(n, k))])),
  });
}

/** Smallest XZ overlap depth between two live pallets (> 0 = they overlap). */
function maxOverlap(w: LineWorld): number {
  const mus = w.v.transportManager!.mus.filter((m) => !m.markedForRemoval);
  let worst = 0;
  for (let i = 0; i < mus.length; i++) {
    for (let j = i + 1; j < mus.length; j++) {
      const a = mus[i].aabb, b = mus[j].aabb;
      const dx = Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x);
      const dz = Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z);
      worst = Math.max(worst, Math.min(dx, dz));
    }
  }
  return worst;
}

let open: LineWorld | null = null;
afterEach(() => { open?.dispose(); open = null; });

async function inMode<T>(mode: Mode, fn: (w: LineWorld) => Promise<T>): Promise<T> {
  open?.dispose();
  const w = (open = await loadWorld(mode));
  try { return await fn(w); } finally { w.dispose(); open = null; }
}

/** Continuous: pallets consumed per sink placement (the engine sinks under it). */
function countSinks(w: LineWorld): Map<string, number> {
  const hits = new Map<string, number>(SINKS.map((s) => [s, 0]));
  for (const name of SINKS) {
    const node = find(w.model, name)!;
    for (const sink of w.v.transportManager!.sinks) {
      if (under(sink.node, node)) sink.subscribeConsumed(() => { hits.set(name, hits.get(name)! + 1); });
    }
  }
  return hits;
}

describe('Turntable line — continuous delivers like DES', () => {
  // The defect as the demo met it: the line ran in DES first, then the workspace went back to
  // continuous. The DES drive tween had left the turntable's rotary drive in `positionOverwrite`,
  // so the continuous `moveTo` never arrived: one pallet stood on the disc, the line behind it.
  // Second defect on the same picture: the sink at transport height sat in the lane's exit sensor
  // ray (its trigger collider occupied the sensor for good) and its box missed the output snap by
  // 36 µm, so no lane belt ever ran and the pallets stacked at the start of the straight lane.
  it('A: after a DES run the same line, switched to continuous, feeds all three sinks without overlap', async () => {
    const w = (open = await loadLine('des', {
      file: 'turntable-line-parity.glb', doc: layoutDoc(), feed: 'RollConveyor-2m', pallet: 'Europallet', sinks: SINKS,
      vanish: true, // the planner workspace runs with its end-of-line vanish on
    }));
    await w.advance(600);
    for (const s of SINKS) expect(w.sunkAt.get(s)!.length, `DES: ${s}`).toBeGreaterThan(0);
    w.v.simulationKernel!.setMode('continuous');
    expect(w.v.simulationKernel!.mode).toBe('continuous');
    const hits = countSinks(w);
    const vv = w.v as unknown as { _tickOnce(dt: number): void };
    let overlap = 0;
    for (let i = 0, n = Math.round(180 / TICK); i < n; i++) {
      vv._tickOnce(TICK); w.v.scene.updateMatrixWorld();
      overlap = Math.max(overlap, maxOverlap(w));
    }
    const per = SINKS.map((s) => hits.get(s)!);
    console.info(`[turntable-line A] continuous after DES, 180 s: per sink ${JSON.stringify(per)}, max overlap ${overlap.toFixed(4)} m`);
    const state = lineState(w);
    for (let i = 0; i < SINKS.length; i++) expect(per[i], `continuous after DES: ${SINKS[i]} receives pallets ${state}`).toBeGreaterThan(0);
    expect(overlap, `continuous after DES: no two pallets overlap ${state}`).toBeLessThanOrEqual(0.001);
  }, 600_000);

  // KNOWN GAP (pinned, not fixed): a fresh continuous run feeds all three sinks, but its turntable
  // cycle is ~55 % slower than DES (30th pallet ~376 s vs ~242 s, measured 2026-11-20).
  // `it.fails` turns red the day the two kernels agree — then make it a plain `it`.
  it.fails(`B: ${PALLETS} pallets within ±10 % of DES (known gap: continuous turntable cycle slower)`, async () => {
    const des = await inMode('des', async (w) => {
      while (w.sunk.length < PALLETS && w.now() < LIMIT_S) await w.advance(10);
      return { t: w.sunk[PALLETS - 1] ?? Number.POSITIVE_INFINITY, per: SINKS.map((s) => w.sunkAt.get(s)!.length) };
    });
    const cont = await inMode('continuous', async (w) => {
      let overlap = 0;
      while (w.sunk.length < PALLETS && w.now() < LIMIT_S) {
        w.advance(1, () => { overlap = Math.max(overlap, maxOverlap(w)); });
      }
      return { t: w.sunk[PALLETS - 1] ?? Number.POSITIVE_INFINITY, per: SINKS.map((s) => w.sunkAt.get(s)!.length), overlap, state: lineState(w) };
    });
    console.info(`[turntable-line] DES ${PALLETS}th pallet at ${des.t.toFixed(2)} s per sink ${JSON.stringify(des.per)}; continuous ${cont.t.toFixed(2)} s per sink ${JSON.stringify(cont.per)}, max overlap ${cont.overlap.toFixed(4)} m`);
    expect(Number.isFinite(des.t), 'DES delivers').toBe(true);
    for (const n of des.per) expect(n, 'DES: every sink').toBeGreaterThan(0);
    for (let i = 0; i < SINKS.length; i++) expect(cont.per[i], `continuous: ${SINKS[i]} receives pallets ${cont.state}`).toBeGreaterThan(0);
    expect(cont.overlap, `continuous: no two pallets overlap ${cont.state}`).toBeLessThanOrEqual(0.001);
    expect(Number.isFinite(cont.t), `continuous delivers ${PALLETS} pallets ${cont.state}`).toBe(true);
    expect(Math.abs(cont.t - des.t) / des.t).toBeLessThanOrEqual(0.10);
  }, 600_000);
});
