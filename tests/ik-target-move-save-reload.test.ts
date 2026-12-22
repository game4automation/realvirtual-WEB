// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 (verification gaps) — a path point moved in the asset editor keeps
 * its re-solved angles through draft recovery and through save -> reload, also
 * when the point comes from a legacy Unity export (no NodeId, mirror scale
 * (-1, 1, 1)). Draft recovery and reload never ask the participant (no solve).
 * Browser: the AssetDocument needs IndexedDB.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import type { Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { makeAuthoringRig, type AuthoringRig } from './helpers/collider-authoring-rig';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import type { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { ikTargetTransformParticipant, type PointMoveSolve } from '../src/core/hmi/robot-point-transform-participant';
import type { IkSolveOutcome } from '../src/core/engine/rv-ik-authoring';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RvOp } from '../src/core/ops/rv-unified-ops';

const TAUGHT = [1, 2, 3, 4, 5, 6];
const SOLVED = [11, 12, 13, 14, 15, 16];
const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); vi.restoreAllMocks(); });

/** A rig with one legacy Unity path point: no NodeId, mirror scale, taught AxisPos. */
function rigWithPoint() {
  const r: AuthoringRig = makeAuthoringRig(); cleanup.push(() => r.dispose());
  const point = r.addNode('Point', { extras: { IKTarget: { AxisPos: [...TAUGHT], ExternalAxisPos: 0, ExternalAxisMode: 'Fixed' } } });
  point.scale.set(-1, 1, 1); point.updateMatrixWorld(true);
  const path = r.pathOf(point);
  const live = new RVIKTarget(point); live.AxisPos = [...TAUGHT];
  r.registry.register('IKTarget', path, live);
  const drives = Array.from({ length: 6 }, () => ({ Direction: 'RotationZ', UseLimits: false, LowerLimit: -180, UpperLimit: 180, currentPosition: 0 }));
  const robot = { getAxisDrives: () => drives, externalAxisDeclared: () => false } as unknown as RVRobotIK;
  const robots = { componentOn: (n: Object3D, t: string) => (n === point && t === 'IKTarget' ? live : null),
    getAll: (t: string) => (t === 'IKPath' ? [{ instance: { targets: [live], robot } }] : []) } as unknown as NodeRegistry;
  const solve = vi.fn<PointMoveSolve>(() => ({ reachable: true, angles: [...SOLVED], solutions: [SOLVED], selectedIndex: 0,
    solveFrame: 'base', tier: 'full', solver: 'chain', refusal: null, refusalCode: null, limitRejected: 0 } as unknown as IkSolveOutcome));
  cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => robots, solve)));
  const axis = () => point.userData.realvirtual.IKTarget.AxisPos as number[];
  const move = () => r.doc.transformNode(path,
    { position: [0.25, 0.1, 0], quaternion: [0, 0, 0, 1], scale: [-1, 1, 1] },
    { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [-1, 1, 1] });
  return { r, point, path, solve, axis, move };
}

function find(root: Object3D, name: string): Object3D | null {
  let hit: Object3D | null = null;
  root.traverse(n => { if (!hit && n.name === name) hit = n; });
  return hit;
}

describe('plan-2516: a moved path point through draft recovery and save -> reload', () => {
  it('draft recovery replays the recorded angles onto a fresh tree without solving', async () => {
    const a = rigWithPoint();
    await a.move(); await a.r.doc.whenIdle();
    expect(a.axis()).toEqual(SOLVED);
    const draft = JSON.parse(JSON.stringify(a.r.doc.ops)) as RvOp[];
    expect(draft).toHaveLength(1);

    const b = rigWithPoint();
    await b.r.doc.replayOps(draft);
    expect(b.solve).not.toHaveBeenCalled();
    expect(b.axis()).toEqual(SOLVED);
    expect(b.point.position.toArray()).toEqual([0.25, 0.1, 0]);
    expect(b.point.scale.toArray()).toEqual([-1, 1, 1]);
    await b.r.doc.undo();
    expect(b.axis()).toEqual(TAUGHT); expect(b.point.position.x).toBe(0);
  });

  it('save -> reload of a legacy Unity point keeps pose, mirror scale and the re-solved angles', async () => {
    const a = rigWithPoint();
    expect(a.point.userData.realvirtual.NodeId).toBeUndefined(); // legacy Unity export: no id yet
    await a.move(); await a.r.doc.whenIdle();
    const glb = await exportAssetGlb(a.r.root, 'Asset');
    const solves = a.solve.mock.calls.length;
    const reloaded = (await new GLTFLoader().parseAsync(glb, '')).scene;
    const p = find(reloaded, 'Point')!;
    expect(p.userData.realvirtual.IKTarget.AxisPos).toEqual(SOLVED);
    expect(typeof p.userData.realvirtual.NodeId).toBe('string'); // the web save writes the id
    expect(p.position.x).toBeCloseTo(0.25, 6); expect(p.position.y).toBeCloseTo(0.1, 6);
    expect(p.scale.x).toBeCloseTo(-1, 6);
    expect(a.solve.mock.calls.length).toBe(solves);
  });

  it('an unreachable move saves "not taught" (AxisPos []), not the angles of the old pose', async () => {
    const a = rigWithPoint();
    a.solve.mockReturnValue({ reachable: false, angles: null, solutions: [], selectedIndex: -1, solveFrame: 'base', tier: 'full',
      solver: 'chain', refusal: 'No solution.', refusalCode: null, limitRejected: 0 } as unknown as IkSolveOutcome);
    await a.move(); await a.r.doc.whenIdle();
    const reloaded = (await new GLTFLoader().parseAsync(await exportAssetGlb(a.r.root, 'Asset'), '')).scene;
    expect(find(reloaded, 'Point')!.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
  });
});
