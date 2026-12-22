// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * conveyor-zone-parity.test.ts — ONE zone rule for the Conveyor in both kernels.
 *
 * The rule (Conveyor `logic.zoneMayRun`): a zone runs unless a part sits at its
 * sensor AND the next zone blocks its entry; a zone that is handing its own part
 * on does not block (block move: a released head pulls the whole occupied chain
 * along in the same step, not one zone after the other).
 *
 * The same planner layout (real library GLBs on the real viewer load path) runs
 * in the continuous kernel (fixed 1/60 s ticks) and in DES (FastForward):
 *
 *   EuropalletLoaded (Source) → RollConveyor-2m ×3 → PalletSink
 *
 *  A. 20 pallets: the time until the 20th reaches the sink within ±10 %;
 *  B. block move: the line end is stopped (`Flow.Run` of the last conveyor),
 *     every zone holds a pallet at its sensor; on release ALL zones start in the
 *     same step (continuous: one tick per zone; DES: the same event time), and the
 *     following sink arrivals match within ±10 %;
 *  C. safety (continuous): the line end stops again while a pallet straddles the last
 *     two zones — it stops in the same or the next tick and no two pallets overlap.
 *
 * Bounded by sim time and events, never wall clock.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Vector3 } from 'three';
import {
  LIB, TICK, find, loadLine, placement, under,
  type LineWorld as World, type Mode,
} from './conveyor-line-harness';

const CONVEYOR = `${LIB}/RollConveyor-2m.glb`;
const SINK = `${LIB}/PalletSink.glb`;
const PALLET = `${LIB}/EuropalletLoaded.glb`;
// Placement names match the Conveyor behaviour's model pattern (`*Conveyor*`).
const ZONES = ['RollConveyor-2m', 'RollConveyor-2m_1', 'RollConveyor-2m_2'] as const;
const PALLETS = 20;
const LIMIT_S = 1200;

/** Three 2 m zones along +Z (centres 0 / 2 / 4), the sink just beyond the last end. */
function layoutDoc(): Group {
  const doc = new Group();
  doc.name = 'ZoneLine';
  doc.add(
    placement(ZONES[0], CONVEYOR, [0, 0, 0]),
    placement(ZONES[1], CONVEYOR, [0, 0, 2]),
    placement(ZONES[2], CONVEYOR, [0, 0, 4]),
    placement('Sink', SINK, [0, 0.45, 5.48]),
    placement('EuropalletLoaded', PALLET, [0, 0, 0]),
  );
  return doc;
}

// Only the sink takes pallets: the planner's end-of-line vanish would remove a pallet that
// stands at the stopped line end (a dead end) and count it as consumed (harness default: off).
const loadWorld = (mode: Mode): Promise<World> => loadLine(mode, {
  file: 'conveyor-zone-parity.glb', doc: layoutDoc(), feed: ZONES[0], pallet: 'EuropalletLoaded', sinks: ['Sink'],
});

const runName = (w: World, zone: string) => `${find(w.model, zone)!.name}.Flow.Run`;

/** DES: the parked parts of a zone; continuous: is a pallet at the zone's sensor. */
function holding(w: World, zone: string): boolean {
  const owner = find(w.model, zone)!;
  if (w.runner) {
    const inst = w.runner.liveInstances.find((i) => i.self.root === owner);
    return ((inst?.self.local as { blockedMUs?: unknown[] } | undefined)?.blockedMUs?.length ?? 0) > 0;
  }
  const sensor = w.v.transportManager!.sensors.find((s) => under(s.node, owner));
  return !!sensor?.occupiedMU;
}

/** DES: no parked part any more; continuous: the zone's belt runs. */
function started(w: World, zone: string): boolean {
  if (w.runner) return !holding(w, zone);
  return w.v.signalStore!.get(`${find(w.model, zone)!.name}.Flow.Running`) === true;
}

/** Pallet centres along the line (continuous only), ascending. */
function palletZ(w: World): number[] {
  return w.v.transportManager!.mus.filter((m) => !m.markedForRemoval)
    .map((m) => m.node.getWorldPosition(new Vector3()).z).sort((a, b) => a - b);
}

async function untilSunk(w: World, count: number): Promise<number> {
  const step = w.runner ? 5 : 1;
  while (w.sunk.length < count && w.now() < LIMIT_S) await w.advance(step);
  return w.sunk[count - 1] ?? Number.POSITIVE_INFINITY;
}

/**
 * Stop the line end like a station does: `Flow.Run` = false in the moment the first pallet
 * reaches the last zone's sensor (`Flow.PartCount` rises), so it stands AT the sensor.
 * The PalletSink's volume reaches over the last zone's end (its AABB must hold the output
 * snap): in continuous it would take the standing pallet, so it stops taking pallets too.
 */
function stopEndAtSensor(w: World): void {
  const store = w.v.signalStore!;
  const off = store.subscribe(`${find(w.model, ZONES[2])!.name}.Flow.PartCount`, (count) => {
    if (!(Number(count) > 0)) return; // a reset write (0), not an arrival
    off();
    setEnd(w, false);
  });
}

/** Line end: run (sink takes pallets) or stopped. */
function setEnd(w: World, run: boolean): void {
  if (!w.runner) for (const sink of w.v.transportManager!.sinks) sink.DeleteMus = run;
  w.v.signalStore!.set(runName(w, ZONES[2]), run);
}

/** Failure context: holding per zone, pallet centres, Run/Running/PartCount per zone. */
function lineState(w: World): string {
  const sig = (z: string, k: string) => w.v.signalStore!.get(`${find(w.model, z)!.name}.Flow.${k}`);
  return JSON.stringify({ t: +w.now().toFixed(3), holding: ZONES.map((z) => holding(w, z)),
    pallets: w.runner ? null : palletZ(w).map((z) => +z.toFixed(3)),
    zones: ZONES.map((z) => [sig(z, 'Run'), sig(z, 'Running'), sig(z, 'PartCount')]) });
}

/** Stop the line end, let the queue fill every zone, then release it. */
async function blockMove(w: World): Promise<{ starts: number[]; arrivals: number[] }> {
  stopEndAtSensor(w);
  const step = w.runner ? 5 : 1;
  while (!ZONES.every((z) => holding(w, z)) && w.now() < LIMIT_S) await w.advance(step);
  expect(ZONES.every((z) => holding(w, z)), `${w.mode}: every zone holds a pallet at its sensor ${lineState(w)}`).toBe(true);
  await w.advance(4); // settle: the queue stands
  const t0 = w.now();
  const before = w.sunk.length;
  const starts: number[] = ZONES.map(() => Number.NaN);
  const sample = (): void => {
    ZONES.forEach((z, i) => { if (Number.isNaN(starts[i]) && started(w, z)) starts[i] = w.now() - t0; });
  };
  setEnd(w, true);
  sample();
  while (w.sunk.length < before + 3 && w.now() < t0 + 120) await w.advance(w.runner ? 1 : TICK * 6, sample);
  return { starts, arrivals: w.sunk.slice(before, before + 3).map((t) => t - t0) };
}

let open: World | null = null;
afterEach(() => { open?.dispose(); open = null; });

async function inMode<T>(mode: Mode, fn: (w: World) => Promise<T>): Promise<T> {
  open?.dispose();
  const w = (open = await loadWorld(mode));
  try { return await fn(w); } finally { w.dispose(); open = null; }
}

describe('Conveyor zone rule — continuous and DES (block move)', () => {
  it('A: 20 pallets reach the sink in the same time (±10 %)', async () => {
    const des = await inMode('des', (w) => untilSunk(w, PALLETS));
    const cont = await inMode('continuous', (w) => untilSunk(w, PALLETS));
    const dev = Math.abs(cont - des) / des;
    console.info(`[zone-parity A] 20th pallet at the sink: DES ${des.toFixed(2)} s, continuous ${cont.toFixed(2)} s, deviation ${(dev * 100).toFixed(1)} %`);
    expect(Number.isFinite(des), 'DES delivers 20 pallets').toBe(true);
    expect(Number.isFinite(cont), 'continuous delivers 20 pallets').toBe(true);
    expect(dev).toBeLessThanOrEqual(0.10);
  }, 300_000);

  it('B: a released queue moves as one block in both kernels', async () => {
    const des = await inMode('des', blockMove);
    const cont = await inMode('continuous', blockMove);
    console.info(`[zone-parity B] DES starts ${JSON.stringify(des.starts)} arrivals ${JSON.stringify(des.arrivals)}`);
    console.info(`[zone-parity B] continuous starts ${JSON.stringify(cont.starts.map((s) => +s.toFixed(4)))} arrivals ${JSON.stringify(cont.arrivals.map((s) => +s.toFixed(3)))}`);
    // DES: every zone hands on in the release event.
    for (const s of des.starts) expect(s).toBe(0);
    // Continuous: the head zone starts in the first tick after the release, and every zone
    // follows its successor within one tick (the successor's entry signal is read in the next
    // tick when the upstream zone is evaluated first). Three zones: 1, 2, 3 ticks.
    expect(cont.starts[ZONES.length - 1]).toBeLessThanOrEqual(TICK + 1e-9);
    for (let i = 0; i < ZONES.length - 1; i++) {
      expect(cont.starts[i] - cont.starts[i + 1], `${ZONES[i]} follows ${ZONES[i + 1]}`).toBeLessThanOrEqual(TICK + 1e-9);
    }
    expect(des.arrivals).toHaveLength(3);
    expect(cont.arrivals).toHaveLength(3);
    // The following pallets reach the sink at the same pace (interval after the head).
    for (let i = 1; i < 3; i++) {
      const d = des.arrivals[i] - des.arrivals[0];
      const c = cont.arrivals[i] - cont.arrivals[0];
      expect(Math.abs(c - d) / d, `pallet ${i + 1} after the head: DES ${d.toFixed(3)} s, continuous ${c.toFixed(3)} s`).toBeLessThanOrEqual(0.10);
    }
  }, 300_000);

  it('C: the line end stops during the block move — the straddling pallet stops at once, no pallets overlap', async () => {
    await inMode('continuous', async (w) => {
      stopEndAtSensor(w);
      while (!ZONES.every((z) => holding(w, z)) && w.now() < LIMIT_S) w.advance(1);
      expect(ZONES.every((z) => holding(w, z)), `every zone holds a pallet at its sensor ${lineState(w)}`).toBe(true);
      w.advance(4);
      // The pallets of the queue (a pallet the source spawns afterwards is not part of the move).
      const queue = w.v.transportManager!.mus.filter((m) => !m.markedForRemoval);
      expect(queue).toHaveLength(ZONES.length);
      const gaps = (): number => {
        const zs = queue.filter((m) => !m.markedForRemoval && w.v.transportManager!.mus.includes(m))
          .map((m) => m.node.getWorldPosition(new Vector3()).z).sort((a, b) => a - b);
        let g = Infinity;
        for (let i = 1; i < zs.length; i++) g = Math.min(g, zs[i] - zs[i - 1]);
        return g;
      };
      const gapAtStart = gaps();
      setEnd(w, true);
      // Stop the end again while the block moves: the moment the pallet from the middle zone
      // is handed to the last zone (its owner surface changes), it straddles the two zones.
      const lastBelt = w.v.transportManager!.surfaces.find((x) => under(x.node, find(w.model, ZONES[2])!))!;
      const middle = queue.slice().sort((a, b) => a.node.getWorldPosition(new Vector3()).z - b.node.getWorldPosition(new Vector3()).z)[1];
      const owner = (m: typeof middle) => (m as unknown as { currentSurface?: unknown }).currentSurface;
      while (owner(middle) !== lastBelt && w.now() < LIMIT_S) w.advance(TICK);
      expect(owner(middle), 'the middle pallet reached the last zone').toBe(lastBelt);
      setEnd(w, false);
      const stopAt = w.now();
      const length = middle.aabb.max.z - middle.aabb.min.z; // pallet length along the line
      let lastZ = middle.node.getWorldPosition(new Vector3()).z;
      let stood = Number.NaN;
      let minGap = gaps();
      w.advance(20, () => {
        minGap = Math.min(minGap, gaps());
        const z = middle.node.getWorldPosition(new Vector3()).z;
        if (Number.isNaN(stood) && Math.abs(z - lastZ) < 1e-6) stood = w.now() - stopAt;
        lastZ = z;
      });
      console.info(`[zone-parity C] gap at start ${gapAtStart.toFixed(4)} m; straddling pallet stands ${stood.toFixed(4)} s after the stop; min centre distance ${minGap.toFixed(4)} m, pallet length ${length.toFixed(4)} m`);
      // The straddling pallet stops with the line end in the same or the next tick.
      expect(stood).toBeLessThanOrEqual(2 * TICK + 1e-9);
      // The pallet behind closes up to its zone's sensor (ZPA) but never runs into it.
      expect(minGap).toBeGreaterThanOrEqual(length - 0.001);
      // The pallet behind the stopped end stands at its sensor again.
      for (const z of [ZONES[1], ZONES[2]]) expect(w.v.signalStore!.get(`${find(w.model, z)!.name}.Flow.Running`), z).toBe(false);
    });
  }, 300_000);
});
