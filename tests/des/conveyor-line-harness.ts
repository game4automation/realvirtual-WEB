// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * conveyor-line-harness.ts — one planner layout (real library GLBs on the real viewer load
 * path) run in the continuous kernel (fixed 1/60 s ticks) or in DES (FastForward), with the
 * sim times at which every sink consumed a part. Bounded by sim time, never wall clock.
 *
 * Shared by `conveyor-zone-parity.test.ts` and `turntable-line-parity.test.ts`.
 */

import { vi } from 'vitest';
import { Box3, Object3D, Vector3, type Group } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { registerAllBehaviors } from '../../src/core/behaviors';
import { SnapPointPlugin } from '../../src/plugins/snap-point';
import { createTestViewer, type TestViewerHandle } from '../helpers/create-test-viewer';
import { clearShared } from '../helpers/agv-harness';
import type { DESRunner } from '@rv/plugins/des/des-runner';

export const LIB = 'library/PalletHandling';
export const TICK = 1 / 60;

export type Mode = 'continuous' | 'des';
export type V3 = [number, number, number];

/** A planner placement as the scene save writes it: a named reference node. */
export function placement(name: string, path: string, pos: V3, yawDeg = 0): Object3D {
  const n = new Object3D();
  n.name = name;
  n.position.set(...pos);
  n.rotation.set(0, (yawDeg * Math.PI) / 180, 0);
  setNodeId(n, `nid-${name}`);
  setAssetReference(n, { assetId: `cat:${path.split('/').pop()}`, path });
  // Present on every planner save: marks a floor-centre pivoted PLANNER placement.
  (n.userData.realvirtual as Record<string, unknown>).PlacementMeta = {};
  return n;
}

/** Breadth first: the placement wins over a same-named node inside its asset. */
export function find(root: Object3D, name: string): Object3D | null {
  const q: Object3D[] = [root];
  while (q.length) {
    const n = q.shift()!;
    if (n.name === name) return n;
    q.push(...n.children);
  }
  return null;
}
export const under = (child: Object3D, parent: Object3D): boolean => {
  for (let n: Object3D | null = child; n; n = n.parent) if (n === parent) return true;
  return false;
};

export interface LineSpec {
  /** File name of the composed document. */
  file: string;
  doc: Group;
  /** Placement the pallet source stands on (`layout.place onto=`). */
  feed: string;
  /** Placement of the pallet source. */
  pallet: string;
  /** Placements of the sinks. */
  sinks: readonly string[];
  /** The planner's end-of-line vanish (default off: only a sink takes pallets). */
  vanish?: boolean;
}

export interface LineWorld {
  h: TestViewerHandle;
  v: RVViewer;
  model: Object3D;
  mode: Mode;
  runner: DESRunner | null;
  now(): number;
  /** Sim times at which any sink consumed a pallet, in order. */
  sunk: number[];
  /** Sim times per sink placement. */
  sunkAt: Map<string, number[]>;
  /** Continuous: n ticks. DES: FastForward to now + n seconds. */
  advance(seconds: number, sample?: () => void): void | Promise<void>;
  dispose(): void;
}

export async function loadLine(mode: Mode, spec: LineSpec): Promise<LineWorld> {
  clearShared();
  const h = await createTestViewer('webgl');
  const v = h.viewer;
  v.loop.setPaused('conveyor-line-harness', true);
  registerAllBehaviors(v.behaviors);
  (v as unknown as { use(p: unknown, o?: string): void }).use(new SnapPointPlugin(), 'core');
  await v.loadModel(spec.file, { data: await objectToGlb(spec.doc) });
  await v.whenSceneReady();
  const model = (v as unknown as { currentModel: Object3D }).currentModel;
  v.scene.updateMatrixWorld(true);
  // The pallet origin rests on the roller top of the feed conveyor (`layout.place onto=`).
  const belt = find(find(model, spec.feed)!, 'Transport-Z')!;
  const top = new Box3().setFromObject(belt).max.y;
  const palletRef = find(model, spec.pallet)!;
  const source = palletRef.children.find((c) => c.name === spec.pallet) ?? palletRef.children[0] ?? palletRef;
  palletRef.position.y += top - source.getWorldPosition(new Vector3()).y;
  v.scene.updateMatrixWorld(true);

  let runner: DESRunner | null = null;
  const quiet = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    if (mode === 'des') {
      v.simulationKernel!.setMode('des');
      await Promise.resolve();
      runner = v.simulationKernel!.desControl() as unknown as DESRunner;
    }
    v.resetSimulation();
    v.transportManager!.vanishMUsAtEndOfLine = spec.vanish ?? false;
    if (runner) { await runner.whenCycleOwnersReady(); await runner.kpiSourcesReady(); }
  } finally { quiet.mockRestore(); }

  const now = (): number => runner ? runner.getManager().currentTime : v.simTime;
  const sunk: number[] = [];
  const sunkAt = new Map<string, number[]>(spec.sinks.map((s) => [s, []]));
  const off: Array<() => void> = [];
  for (const name of spec.sinks) {
    const node = find(model, name)!;
    const times = sunkAt.get(name)!;
    if (runner) {
      const sink = runner.liveInstances.find((i) => i.def.kind === 'sink' && under(i.self.root, node));
      if (!sink) throw new Error(`DES: no sink under ${name}`);
      off.push(sink.adapter.addConsumedListener(() => { times.push(now()); }, 'line-harness'));
    } else {
      const sinks = v.transportManager!.sinks.filter((s) => under(s.node, node));
      if (!sinks.length) throw new Error(`continuous: no sink under ${name}`);
      for (const s of sinks) off.push(s.subscribeConsumed(() => { times.push(now()); }));
    }
  }
  return {
    h, v, model, mode, runner, now, sunk, sunkAt,
    advance(seconds: number, sample?: () => void) {
      if (runner) {
        const m = runner.getManager();
        const prev = m.onEventConsumed;
        m.onEventConsumed = (id) => { prev?.(id); sample?.(); };
        const end = m.currentTime + seconds;
        return runner.runFastForward({ untilSimTime: end }).then((ok) => {
          m.onEventConsumed = prev;
          if (!ok) throw new Error(`FastForward failed: ${String(runner!.lastFfError)}`);
          syncSunk();
        });
      }
      const vv = v as unknown as { _tickOnce(dt: number): void };
      for (let i = 0, n = Math.round(seconds / TICK); i < n; i++) {
        tuneSources(v);
        vv._tickOnce(TICK); v.scene.updateMatrixWorld();
        // The transport manager counts every consumed pallet (one or several sinks).
        while (sunk.length < v.transportManager!.totalConsumed) sunk.push(now());
        sample?.();
      }
    },
    dispose() { for (const f of off.reverse()) f(); h.dispose(); clearShared(); },
  };
  function syncSunk(): void {
    const all = [...sunkAt.values()].flat().sort((a, b) => a - b);
    sunk.length = 0;
    sunk.push(...all);
  }
}

const tuned = new WeakSet<object>();
/**
 * Continuous: the source must never be the bottleneck — it spawns the next pallet once the last
 * one is a pallet length (+55 mm) away (DES pulls one into the first zone as soon as it is free).
 */
function tuneSources(v: RVViewer): void {
  for (const src of v.transportManager!.sources) {
    if (tuned.has(src)) continue;
    tuned.add(src);
    // The library pallet source uses the Unity distance rule (`GenerateIfDistance`).
    const cfg = src as unknown as { GenerateIfDistance: number; nextDistance: number };
    cfg.GenerateIfDistance = 1300;
    cfg.nextDistance = 1300;
  }
}
