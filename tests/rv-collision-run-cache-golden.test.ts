// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The per-call run cache of the narrowphase must change nothing but the time.
 *
 * Golden test on the reference robot cell (UR10e chocolate packing): 1000 poses
 * of the six robot axes from a fixed LCG stream, every part pair whose boxes
 * overlap is tested with the run cache ON and OFF (two independent witness
 * sets), and the per-pair result, the per-pose collided / free classification
 * and the work counters must be identical. The cell lives in the private
 * Development sibling only, so a public checkout reports the test as skipped.
 *
 * The robot is posed through the drives' own `computePoseTransform` into
 * private world matrices (the parts are never moved), so nothing here touches
 * the scene or the pick data.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Box3, Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import {
  createNarrowCounters, createNarrowWitness, partsOverlap, setRunCacheEnabled,
  getRunCacheStats, resetRunCacheStats,
  type NarrowCounters, type NarrowWitness,
} from '../src/core/engine/rv-collision-narrowphase';
import { touchEpsFor } from '../src/core/engine/rv-collision-tri-tri';
import type { BodyPart } from '../src/core/engine/rv-collision-bodies';
import type { CollisionBody } from '../src/core/engine/rv-collision-manager';
import { collisionWatch } from '../src/core/hmi/session-overlay-commands';
import type { RVViewer } from '../src/core/rv-viewer';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { devAssetAvailable } from './fixtures/dev-asset-available';

const CELL_GLB = '/private-assets/UR10e-Workcell/UR10e-ChocolatePacking.glb';
const AVAILABLE = await devAssetAvailable(CELL_GLB);
const POSES = 1000;
const AXES = ['shoulder_pan', 'shoulder_lift', 'elbow', 'wrist_1', 'wrist_2', 'wrist_3'];

interface Shell { part: BodyPart; view: BodyPart; world: Float64Array; box: Box3; chain: number[]; body: CollisionBody }

let booted: Booted | null = null;
afterEach(() => {
  setRunCacheEnabled(true);
  booted?.h.dispose();
  booted = null;
});

/** Seeded stream of the plan's measurement spike: uniform in the drive limits, clamped to +-180 degrees. */
function poses(n: number, limits: Array<[number, number]>): number[][] {
  let s = 12345;
  return Array.from({ length: n }, () => limits.map(([lo, hi]) => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return lo + (s / 4294967296) * (hi - lo);
  }));
}

describe.skipIf(!AVAILABLE)('narrowphase run cache, golden poses on the UR10e cell', () => {
  it('cache on and off agree on every pair of 1000 poses (collided / free, counters, witness)', async () => {
    booted = await bootRealLoaderViewer();
    const viewer: RVViewer = booted.h.viewer;
    const bytes = await (await fetch(CELL_GLB)).arrayBuffer();
    await viewer.loadModel('UR10e-ChocolatePacking.glb', { data: bytes });
    await viewer.whenSceneReady();

    const nodes: Object3D[] = [];
    viewer.scene.traverse((n) => nodes.push(n));
    const one = (name: string, suffix = false): Object3D => {
      const hits = nodes.filter((n) => (suffix ? n.name.endsWith(name) : n.name === name));
      expect(hits.length, `node ${name}`).toBe(1);
      return hits[0];
    };
    const roots = [one('Cell'), one('UR10e'), one('Gripper', true), one('DisplayCarton')];
    const roles = ['Environment', 'Robot', 'Tool', 'Machine'];
    const assignments = roots.map((node, i) => ({ path: viewer.registry!.getPathForNode(node)!, role: roles[i] }));
    for (const a of assignments) expect(a.path).toBeTruthy();
    const watched = await collisionWatch.run({ viewer } as never, { assignmentsJson: JSON.stringify(assignments) }) as
      { missing?: unknown[]; invalid?: unknown[]; registered?: unknown[] };
    expect(watched.missing?.length ?? 0).toBe(0);
    expect(watched.invalid?.length ?? 0).toBe(0);
    expect(watched.registered?.length).toBe(4);
    const manager = viewer.collisionManager!;
    for (let i = 0; i < 3 && (manager.isDirty || manager.bodies.length === 0); i++) manager.update(1 / 60);
    expect(manager.bodies.length).toBeGreaterThan(0);
    for (const role of roles) expect(manager.bodies.some((b) => b.role === role), `role ${role}`).toBe(true);

    // The six axis drives of the UR10e.
    const robot = roots[1];
    const underRobot = (n: Object3D) => { for (let p: Object3D | null = n; p; p = p.parent) if (p === robot) return true; return false; };
    const axisDrives = AXES.map((name) => {
      const found = viewer.drives.filter((d) => d.node.name.includes(name) && underRobot(d.node));
      expect(found.length, `drive ${name}`).toBe(1);
      return found[0];
    });
    const axisNodes = axisDrives.map((d) => d.node);
    const limits = axisDrives.map((d): [number, number] => [
      Math.max(-180, Number.isFinite(d.LowerLimit) ? d.LowerLimit : -180),
      Math.min(180, Number.isFinite(d.UpperLimit) ? d.UpperLimit : 180),
    ]);

    // ── private world matrices for movers (Robot, Tool) and counters (paired bodies) ──
    const bodies = manager.bodies;
    const moverBodies = bodies.filter((b) => b.role === 'Robot' || b.role === 'Tool');
    const nodeIndex = new Map<Object3D, number>();
    const chainNodes: Object3D[] = [];
    const parentIdx: number[] = [];
    const axisOfNode: number[] = [];
    const chainOf = (mesh: Object3D): number[] => {
      const path: Object3D[] = [];
      for (let o: Object3D | null = mesh; o; o = o.parent) path.push(o);
      path.reverse();
      return path.map((o, d) => {
        let idx = nodeIndex.get(o);
        if (idx === undefined) {
          idx = chainNodes.length; nodeIndex.set(o, idx); chainNodes.push(o);
          parentIdx.push(d === 0 ? -1 : nodeIndex.get(path[d - 1])!);
          axisOfNode.push(axisNodes.indexOf(o));
        }
        return idx;
      });
    };
    const shellOf = (part: BodyPart, body: CollisionBody): Shell => {
      const world = new Float64Array(16);
      const view = Object.create(part) as BodyPart;
      Object.defineProperty(view, 'world', { value: world, writable: true });
      return { part, view, world, box: new Box3(), chain: chainOf(part.mesh), body };
    };
    const movers: Shell[] = [];
    for (const b of moverBodies) for (const part of b.parts) {
      const sh = shellOf(part, b);
      if (sh.chain.some((i) => axisOfNode[i] >= 0)) movers.push(sh);
    }
    const moverSet = new Set(moverBodies);
    const counterBodies = new Set<CollisionBody>();
    const allowed = new Set<string>();
    for (const p of manager.pairs) {
      const a = bodies[p.i], b = bodies[p.j];
      if (moverSet.has(a) && !moverSet.has(b)) { counterBodies.add(b); allowed.add(p.i + '|' + p.j); }
      else if (moverSet.has(b) && !moverSet.has(a)) { counterBodies.add(a); allowed.add(p.j + '|' + p.i); }
    }
    const counters: Shell[] = [];
    for (const b of counterBodies) for (const part of b.parts) counters.push(shellOf(part, b));
    const bodyIdx = new Map(bodies.map((b, i) => [b, i]));
    expect(movers.length).toBeGreaterThan(0);
    expect(counters.length).toBeGreaterThan(0);

    const worlds = chainNodes.map(() => new Matrix4());
    const m = new Matrix4(), pos = new Vector3(), quat = new Quaternion();
    const compose = (angles: readonly number[]): void => {
      for (let i = 0; i < chainNodes.length; i++) {
        const n = chainNodes[i];
        const ax = axisOfNode[i];
        if (ax >= 0) { axisDrives[ax].computePoseTransform(angles[ax], pos, quat); m.compose(pos, quat, n.scale); }
        else if (n.matrixAutoUpdate) m.compose(n.position, n.quaternion, n.scale);
        else m.copy(n.matrix);
        const pi = parentIdx[i];
        if (pi < 0 || n.matrixWorldAutoUpdate === false) {
          if (pi >= 0) worlds[i].copy(n.matrixWorld); else worlds[i].copy(m);
        } else worlds[i].multiplyMatrices(worlds[pi], m);
      }
    };
    const fill = (sh: Shell): void => {
      const w = worlds[sh.chain[sh.chain.length - 1]].elements;
      for (let k = 0; k < 16; k++) sh.world[k] = w[k];
      const b = sh.part.localBox, e = sh.world;
      const cx = (b[0] + b[3]) * 0.5, cy = (b[1] + b[4]) * 0.5, cz = (b[2] + b[5]) * 0.5;
      const hx = (b[3] - b[0]) * 0.5, hy = (b[4] - b[1]) * 0.5, hz = (b[5] - b[2]) * 0.5;
      const wx = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
      const wy = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
      const wz = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
      const ex = Math.abs(e[0]) * hx + Math.abs(e[4]) * hy + Math.abs(e[8]) * hz;
      const ey = Math.abs(e[1]) * hx + Math.abs(e[5]) * hy + Math.abs(e[9]) * hz;
      const ez = Math.abs(e[2]) * hx + Math.abs(e[6]) * hy + Math.abs(e[10]) * hz;
      sh.box.min.set(wx - ex, wy - ey, wz - ez);
      sh.box.max.set(wx + ex, wy + ey, wz + ez);
    };
    const maxAbs = (a: Box3, b: Box3): number => Math.max(
      Math.abs(a.min.x), Math.abs(a.min.y), Math.abs(a.min.z), Math.abs(a.max.x), Math.abs(a.max.y), Math.abs(a.max.z),
      Math.abs(b.min.x), Math.abs(b.min.y), Math.abs(b.min.z), Math.abs(b.max.x), Math.abs(b.max.y), Math.abs(b.max.z));
    const touching = (a: Box3, b: Box3): boolean => a.min.x <= b.max.x && b.min.x <= a.max.x
      && a.min.y <= b.max.y && b.min.y <= a.max.y && a.min.z <= b.max.z && b.min.z <= a.max.z;

    // Two witness sets: one per cache mode, so the witness path is exercised in both and never shared.
    const witnessOn = new Map<number, NarrowWitness>(), witnessOff = new Map<number, NarrowWitness>();
    const witnessOf = (store: Map<number, NarrowWitness>, key: number): NarrowWitness => {
      let w = store.get(key);
      if (!w) { w = createNarrowWitness(); store.set(key, w); }
      return w;
    };
    const keys: Array<keyof NarrowCounters> = ['partPairs', 'boxesTested', 'runPairs', 'flatRejected', 'abutRejected', 'trianglesTested'];

    let collided = 0, free = 0, compared = 0;
    const mismatches: string[] = [];
    resetRunCacheStats();
    for (const [poseIndex, angles] of poses(POSES, limits).entries()) {
      compose(angles);
      for (const s of movers) fill(s);
      for (const s of counters) fill(s);
      let anyHit = false, anyHitOff = false;
      for (let mi = 0; mi < movers.length; mi++) for (let ci = 0; ci < counters.length; ci++) {
        const mv = movers[mi], ct = counters[ci];
        if (!allowed.has(bodyIdx.get(mv.body)! + '|' + bodyIdx.get(ct.body)!)) continue;
        if (!mv.part.visible || !ct.part.visible) continue;
        if (!touching(mv.box, ct.box)) continue;
        const eps = touchEpsFor(maxAbs(mv.box, ct.box));
        const key = mi * 4096 + ci;
        const cOn = createNarrowCounters(), cOff = createNarrowCounters();
        setRunCacheEnabled(true);
        const on = partsOverlap(mv.view, ct.view, 0, eps, cOn, witnessOf(witnessOn, key));
        setRunCacheEnabled(false);
        const off = partsOverlap(mv.view, ct.view, 0, eps, cOff, witnessOf(witnessOff, key));
        setRunCacheEnabled(true);
        compared++;
        if (on) anyHit = true;
        if (off) anyHitOff = true;
        const sameCounters = keys.every((k) => cOn[k] === cOff[k]);
        const wOn = witnessOn.get(key)!, wOff = witnessOff.get(key)!;
        const sameWitness = wOn.valid === wOff.valid && wOn.aStart === wOff.aStart && wOn.aEnd === wOff.aEnd
          && wOn.bStart === wOff.bStart && wOn.bEnd === wOff.bEnd;
        if (on !== off || !sameCounters || !sameWitness) {
          if (mismatches.length < 5) mismatches.push(`pose ${poseIndex} pair ${mi}x${ci}: on=${on} off=${off} counters=${sameCounters} witness=${sameWitness}`);
        }
      }
      if (anyHit !== anyHitOff) mismatches.push(`pose ${poseIndex}: classification differs`);
      if (anyHitOff) collided++; else free++;
    }
    console.log(`[run-cache golden] poses=${POSES} collided=${collided} free=${free} pairsCompared=${compared}`);
    expect(mismatches).toEqual([]);
    expect(getRunCacheStats().bHits).toBeGreaterThan(0);
    expect(collided + free).toBe(POSES);
    // Both classes occur, otherwise the comparison proves nothing about hits or misses.
    expect(collided).toBeGreaterThan(0);
    expect(free).toBeGreaterThan(0);
  }, 1_200_000);
});
