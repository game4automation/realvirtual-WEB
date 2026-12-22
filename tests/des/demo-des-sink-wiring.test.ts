// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * demo-des-sink-wiring.test.ts — a line built from library parts that ends in
 * pallet sinks must FLOW in DES.
 *
 * The layout a planner session saved, on the REAL viewer load path (reference
 * nodes with `AssetReference`, materialised by the `PlacementInstancer`, which
 * stamps the `LayoutObject` marker; the real library GLBs):
 *
 *   RollConveyor-3m → RollConveyor-3m_1 → Turntable → three RollConveyor-3m lanes
 *   (XN side, ZP side, XP side), one PalletSink just beyond every lane end, a
 *   loaded europallet (a self-template Source) on the first conveyor.
 *
 * The placements are the ones the planner commands produced (`layout.place` /
 * `layout.snapAttach`), including the few millimetres of snap offset on the two
 * side lanes. Asserted:
 *
 *  A. every sink has a predecessor, every lane has its sink as `next`, parts are
 *     consumed after one simulated hour and the lanes do not stand Blocked; a
 *     sink far away from every conveyor reports a Problems entry naming it;
 *  B. a pallet sink is ONE DES component (three sinks, not six) and one bind in
 *     the continuous behaviour manager;
 *  C. the turntable has three outputs (the XP-side lane leads away from it).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Box3, Group, Object3D, Vector3 } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { registerAllBehaviors } from '../../src/core/behaviors';
import { getProblems } from '../../src/core/hmi/problems-store';
import { createTestViewer, type TestViewerHandle } from '../helpers/create-test-viewer';
import type { DESRunner } from '@rv/plugins/des/des-runner';

const LIB = 'library/PalletHandling';
const CONVEYOR = `${LIB}/RollConveyor-3m.glb`;
const TURNTABLE = `${LIB}/Turntable.glb`;
const SINK = `${LIB}/PalletSink.glb`;
const PALLET = `${LIB}/EuropalletLoaded.glb`;

type V3 = [number, number, number];

/** A planner placement as the scene save writes it: a named reference node. */
function placement(name: string, path: string, pos: V3, yawDeg = 0): Object3D {
  const n = new Object3D();
  n.name = name;
  n.position.set(...pos);
  n.rotation.set(0, (yawDeg * Math.PI) / 180, 0);
  setNodeId(n, `nid-${name}`);
  setAssetReference(n, { assetId: `cat:${path.split('/').pop()}`, path });
  // Written by every scene save, even when empty: its presence marks a PLANNER placement
  // (floor-centre pivoted, like a live drop) as opposed to a hand-authored reference.
  (n.userData.realvirtual as Record<string, unknown>).PlacementMeta = {};
  return n;
}

const LANES = ['RollConveyor-3m_2', 'RollConveyor-3m_3', 'RollConveyor-3m_4'] as const;
const SINKS = ['PalletSinkglb', 'PalletSinkglb_1', 'PalletSinkglb_2'] as const;

/** The measured layout (planner placements). `extra` adds placements to it. */
function layoutDoc(extra: Object3D[] = []): Group {
  const doc = new Group();
  doc.name = 'DemoLine';
  doc.add(
    placement('RollConveyor-3m', CONVEYOR, [0, 0, 0]),
    placement('RollConveyor-3m_1', CONVEYOR, [0, 0, 3]),
    placement('Turntable', TURNTABLE, [0.01, 0.01, 5.5]),
    placement(LANES[0], CONVEYOR, [2.507, 0, 5.507], 90),
    placement(LANES[1], CONVEYOR, [0, 0, 8], 0),
    placement(LANES[2], CONVEYOR, [-2.493, 0, 5.493], -90),
    placement(SINKS[0], SINK, [4.4, 0.5, 5.507]),
    placement(SINKS[1], SINK, [0, 0.5, 9.9]),
    placement(SINKS[2], SINK, [-4.4, 0.5, 5.493]),
    placement('EuropalletLoaded', PALLET, [0, 0, 0]),
    ...extra,
  );
  return doc;
}

function find(root: Object3D, name: string): Object3D | null {
  const q: Object3D[] = [root];
  while (q.length) {
    const n = q.shift()!;
    if (n.name === name) return n;
    q.push(...n.children);
  }
  return null;
}

interface Loaded { h: TestViewerHandle; v: RVViewer; model: Object3D }

async function loadLayout(extra: Object3D[] = []): Promise<Loaded> {
  const h = await createTestViewer('webgl');
  const v = h.viewer;
  v.loop.setPaused('demo-sink-wiring', true);
  registerAllBehaviors(v.behaviors);
  await v.loadModel('demo-sink-wiring.glb', { data: await objectToGlb(layoutDoc(extra)) });
  await v.whenSceneReady();
  const model = (v as unknown as { currentModel: Object3D }).currentModel;
  v.scene.updateMatrixWorld(true);

  // `layout.place onto=<conveyor>`: the pallet origin rests on the roller top of the first conveyor.
  const first = find(model, 'RollConveyor-3m')!;
  const palletRef = find(model, 'EuropalletLoaded')!;
  expect(first, 'first conveyor placement').not.toBeNull();
  expect(palletRef, 'pallet placement').not.toBeNull();
  const belt = find(first, 'Transport-Z');
  expect(belt, 'RollConveyor Transport-Z').not.toBeNull();
  const top = new Box3().setFromObject(belt!).max.y;
  const source = palletRef.children.find((c) => c.name === 'EuropalletLoaded') ?? palletRef;
  const origin = source.getWorldPosition(new Vector3());
  palletRef.position.y += top - origin.y;
  v.scene.updateMatrixWorld(true);
  return { h, v, model };
}

function startDes(x: Loaded): DESRunner {
  const quiet = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    x.v.simulationKernel!.setMode('des');
  } finally {
    quiet.mockRestore();
  }
  const runner = x.v.simulationKernel!.desControl() as unknown as DESRunner;
  expect(runner, 'DES runner').toBeTruthy();
  return runner;
}

/** `des.components` as one readable line per component (the failure message). */
function dump(runner: DESRunner): string {
  return runner.componentStates()
    .map((c) => `${c.kind}:${c.type}:${c.name} prev=[${c.prev.join(',')}] next=[${c.next.join(',')}]`)
    .join('\n');
}

/** Name of the placement a component node belongs to (the node itself or its parent chain). */
function placementNameOf(node: Object3D): string {
  let cur: Object3D | null = node;
  while (cur) {
    const rv = cur.userData?.realvirtual as Record<string, unknown> | undefined;
    if (rv?.LayoutObject) return cur.name;
    cur = cur.parent;
  }
  return node.name;
}

const sinkProblems = () => getProblems().filter((p) => p.code === 'des-sink-not-connected');

let open: Loaded | null = null;
afterEach(() => {
  open?.h.dispose();
  open = null;
});

describe('library line ending in pallet sinks (DES)', () => {
  it('A: every sink is wired to the lane at whose output end it sits, and the line flows for one hour', async () => {
    const x = (open = await loadLayout());
    const runner = startDes(x);
    const sinks = runner.liveInstances.filter((i) => i.def.kind === 'sink');
    expect(sinks.length, dump(runner)).toBeGreaterThanOrEqual(3);

    // One predecessor end per sink, one sink per lane end.
    const sinkOfLane = new Map<string, string[]>();
    for (const lane of LANES) sinkOfLane.set(lane, []);
    for (const placementName of SINKS) {
      const mine = sinks.filter((i) => placementNameOf(i.self.root) === placementName);
      const prev = mine.flatMap((i) => i.adapter.previousComponents.map((c) => placementNameOf(c.node!)));
      expect(prev, `${placementName} predecessors\n${dump(runner)}`).toHaveLength(1);
      sinkOfLane.get(prev[0])?.push(placementName);
    }
    expect(Object.fromEntries(sinkOfLane), dump(runner)).toEqual({
      [LANES[0]]: [SINKS[0]], [LANES[1]]: [SINKS[1]], [LANES[2]]: [SINKS[2]],
    });
    for (const lane of LANES) {
      const inst = runner.liveInstances.find((i) => i.self.root.name === lane)!;
      const next = inst.adapter.nextComponents.map((c) => placementNameOf(c.node!));
      expect(next, `${lane} next\n${dump(runner)}`).toEqual(sinkOfLane.get(lane));
    }
    expect(sinkProblems(), 'every sink is connected').toHaveLength(0);

    const quiet = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      expect(await runner.runFastForward({ untilSimTime: 3600 }), `fast forward: ${String(runner.lastFfError)}`).toBe(true);
    } finally {
      quiet.mockRestore();
    }
    const stats = runner.statistics();
    const line = stats.components.map((c) => `${c.kind}:${c.name} processed=${c.totalProcessed} blocked=${c.blocked}% state=${c.currentState}`).join('\n');
    const consumed = stats.components.filter((c) => c.kind === 'sink').reduce((n, c) => n + c.totalProcessed, 0);
    expect(consumed, `parts consumed by the sinks after one hour\n${line}`).toBeGreaterThan(0);
    expect(stats.throughputPerHour, line).toBeGreaterThan(0);
    // A lane hands straight into its sink and is never back-pressured. The feed conveyors are not
    // judged by their Blocked share: with an unlimited source and conveyors that hold several
    // pallets (conveyor capacity on the demo branch) the first one always has a pallet waiting and
    // reports ~100 % Blocked while it delivers every pallet. A dead line is caught by the counts:
    // every lane and its sink carry pallets.
    for (const c of stats.components) {
      if (c.kind === 'conveyor' && (LANES as readonly string[]).includes(c.name)) {
        expect(c.blocked, `${c.name} Blocked share\n${line}`).toBeLessThan(5);
        expect(c.totalProcessed, `${c.name} processed\n${line}`).toBeGreaterThan(50);
      }
      if (c.kind === 'sink') expect(c.totalProcessed, `${c.name} consumed\n${line}`).toBeGreaterThan(50);
    }
  }, 180_000);

  // The demo branch does NOT warn about a sink without a topology predecessor: the pallet yard's
  // shipping sinks are fed by vehicles and showed the warning wrongly (found in the real viewer).
  // The warning belongs to plan-2437, with a rule that knows about non-topology feeders.
  it('A: a sink no conveyor ends at is left unconnected without a false warning', async () => {
    const x = (open = await loadLayout([placement('PalletSinkglb_9', SINK, [20, 0.5, 20])]));
    const runner = startDes(x);
    expect(sinkProblems().map((p) => p.detail), dump(runner)).toEqual([]);
    expect(dump(runner)).toContain('sink:Sink:PalletSinkglb_9 prev=[] next=[]');
  }, 180_000);

  it('B: a pallet sink is ONE component — three in DES, three binds in the continuous behaviour manager', async () => {
    const x = (open = await loadLayout());
    const continuous = x.v.behaviors.getActiveBinds().filter((b) => b.behaviorId === 'Sink');
    expect(continuous.map((b) => b.nodePath), 'continuous Sink binds').toHaveLength(3);
    const runner = startDes(x);
    const sinks = runner.componentStates().filter((c) => c.kind === 'sink');
    expect(sinks.map((c) => c.name), dump(runner)).toHaveLength(3);
    // Name-only parts keep binding exactly as before.
    const kinds = runner.componentStates().map((c) => `${c.type}:${c.name}`).sort();
    expect(kinds.filter((k) => k.startsWith('Conveyor:')), dump(runner)).toHaveLength(5);
    expect(kinds.filter((k) => k.startsWith('Turntable:')), dump(runner)).toEqual(['Turntable:Turntable']);
    expect(kinds.filter((k) => k.startsWith('Source:')), dump(runner)).toHaveLength(1);
  }, 180_000);

  it('C: the turntable has three outputs — the XP-side lane leads away from it', async () => {
    const x = (open = await loadLayout());
    const runner = startDes(x);
    const table = runner.componentStates().find((c) => c.type === 'Turntable')!;
    expect(table, dump(runner)).toBeDefined();
    expect([...table.next].sort(), dump(runner)).toEqual([...LANES]);
    expect(table.prev, dump(runner)).toEqual(['RollConveyor-3m_1']);
    const lane = runner.componentStates().find((c) => c.name === LANES[2])!;
    expect(lane.next, dump(runner)).not.toContain('Turntable');
  }, 180_000);
});
