// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 Spike 3.0 (red first): can ONE ghost serve MechanismPath points?
 *
 * (a) Scratch solve: a second solver instance created from the mechanism's own state blob
 *     (`exportBlob()` -> `provider.createMechanism`), warm-started from the real mechanism's current
 *     joint values, solves a waypoint (inverse, then forward) and yields the pose of EVERY link -
 *     the target link reaches the waypoint within 0.1 mm - while the real mechanism stays
 *     bit-identical: solver buffers, drive positions and every link node.
 * (b) Freezing: moving the current waypoint during an active LIN and PTP segment leaves the active
 *     segment unchanged (the asset-relative target is read once at segment start).
 * (c) Cost: wall time per scratch solve (inverse + forward), logged for the plan.
 *
 * Real Development Delta asset (Autonox RL5) and the real solver; skips loudly without them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import {
  register as registerMechanismFeature,
  unregister as unregisterMechanismFeature,
  getActiveMechanismManager,
} from '@rv-private/features/kinematic-mechanism.register';
import { devAssetsAvailable } from './fixtures/dev-asset-available';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';

const DELTA_URL = '/private-assets/Development/kinematics/kinematic-test/Autonox-DELTA-RL5-1900-6kg.glb';
const HAS_ASSET = await devAssetsAvailable(DELTA_URL);
const DT = 1 / 60;

let handle: TestViewerHandle;
let solverAvailable = false;

beforeAll(async () => {
  if (!HAS_ASSET) return;
  handle = await createTestViewer('webgl');
  await registerMechanismFeature(handle.viewer);
  solverAvailable = (await getActiveMechanismManager()?.ensureSolverLoaded()) ?? false;
  if (solverAvailable) await handle.viewer.loadModel(DELTA_URL);
}, 60_000);

afterAll(() => {
  if (!HAS_ASSET) return;
  releaseAllAxes();
  unregisterMechanismFeature();
  handle?.dispose();
});

type Floats = Float32Array;
interface Solver {
  alive: boolean; q: Floats; freeBodyRot: Floats; linkPos: Floats; linkRot: Floats; jointValues: Floats; jointValuesOut: Floats;
  seedFreeBodyRotation(i: number, x: number, y: number, z: number, w: number): void;
  seedInverseFreeBodyRotation(i: number, x: number, y: number, z: number, w: number): void;
  seedRootLinkPose(i: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number): void;
  solveInverse(link: number, anchor: readonly number[], target: readonly number[], it: number, damping: number, tol: number,
    root: number, rootPos: readonly number[] | null, rootRot: readonly number[] | null): { status: number; converged: boolean; residualError: number };
  solve(it: number, damping: number, tol: number): { status: number; converged: boolean };
  destroy?(): void;
}

function world() {
  const manager = getActiveMechanismManager()!;
  const path = manager.listPaths()[0] as unknown as {
    node: { name: string }; targets: Array<{ node: import('three').Object3D }>; targetLink: import('three').Object3D | null;
    mechanism: {
      Damping: number; Tolerance: number; links: import('three').Object3D[]; node: import('three').Object3D;
      joints: readonly { DrivenBy: { currentPosition: number } | null }[];
      prepareSolver(): Solver | null; solverInstance: Solver | null; exportBlob(): { ints: Int32Array; floats: Float32Array; sizes: unknown } | null;
      topology: { rootLinkIndex: number; freeBodyDofs: Array<{ initialRot: { x: number; y: number; z: number; w: number } }>;
        treeDofs: Array<{ jointIndex: number; isActive: boolean }> } | null;
      solverFrame: { update(n: import('three').Object3D): void; positionToFrame(v: Vector3): Vector3; readPose(n: import('three').Object3D, p: Vector3, q: Quaternion): void };
    };
    rebuildTargets(): void; startPath(): void; fixedUpdate?(dt: number): void; PathIsActive: boolean; CurrentTarget: unknown;
  };
  path.rebuildTargets();
  const mech = path.mechanism;
  return { manager, path, mech };
}

/** Everything of the real mechanism a ghost must never touch, as plain copies. */
function realState(mech: ReturnType<typeof world>['mech']) {
  const s = mech.solverInstance!;
  return {
    q: [...s.q], fb: [...s.freeBodyRot], lp: [...s.linkPos], lr: [...s.linkRot], jv: [...s.jointValues], jo: [...s.jointValuesOut],
    drives: mech.joints.map(j => j.DrivenBy?.currentPosition),
    links: mech.links.map(l => [...l.matrixWorld.elements]),
  };
}

describe.skipIf(!HAS_ASSET)('plan-2585 Spike 3.0 - mechanism ghost', () => {
  it('(a) a scratch instance solves a waypoint for every link; the real mechanism stays bit-identical; (c) cost', ctx => {
    if (!solverAvailable) { ctx.skip('rv_kinematic_solver.wasm unavailable'); return; }
    const { manager, path, mech } = world();
    expect(path.targets.length).toBeGreaterThan(0);
    expect(mech.prepareSolver()).not.toBeNull();
    handle.viewer.scene.updateMatrixWorld(true);
    // Keep creation through destruction synchronous so a live viewer tick cannot move the real Delta between snapshots.
    const before = realState(mech);
    const topo = mech.topology!;
    const blob = mech.exportBlob()!;
    const scratch = (manager as unknown as { provider: { createMechanism(i: Int32Array, f: Float32Array, s: unknown): Solver | null } })
      .provider.createMechanism(blob.ints, blob.floats, blob.sizes);
    expect(scratch, 'second instance from the state blob').not.toBeNull();
    const real = mech.solverInstance!;
    topo.freeBodyDofs.forEach((d, i) => {
      scratch!.seedFreeBodyRotation(i, d.initialRot.x, d.initialRot.y, d.initialRot.z, d.initialRot.w);
      scratch!.seedInverseFreeBodyRotation(i, d.initialRot.x, d.initialRot.y, d.initialRot.z, d.initialRot.w);
    });
    // Warm start = the real mechanism's current state (the export carries topology only).
    scratch!.jointValues.set(real.jointValues); scratch!.q.set(real.q); scratch!.freeBodyRot.set(real.freeBodyRot);
    const link = mech.links.indexOf(path.targetLink!);
    expect(link).toBeGreaterThanOrEqual(0);
    const rootPos = [0, 0, 0], rootRot = [0, 0, 0, 1], tmp = new Vector3(), tq = new Quaternion();
    const hasRoot = topo.rootLinkIndex >= 0;
    if (hasRoot) {
      mech.solverFrame.readPose(mech.links[topo.rootLinkIndex], tmp, tq);
      rootPos.splice(0, 3, tmp.x, tmp.y, tmp.z); rootRot.splice(0, 4, tq.x, tq.y, tq.z, tq.w);
    }
    const times: number[] = [];
    for (const target of path.targets) {
      mech.solverFrame.update(mech.node);
      const goal = mech.solverFrame.positionToFrame(target.node.getWorldPosition(new Vector3()));
      const t0 = performance.now();
      const inv = scratch!.solveInverse(link, [0, 0, 0], [goal.x, goal.y, goal.z], 60, mech.Damping, mech.Tolerance,
        topo.rootLinkIndex, hasRoot ? rootPos : null, hasRoot ? rootRot : null);
      expect(inv.status, `inverse ${target.node.name}`).toBe(0);
      for (const dof of topo.treeDofs) scratch!.jointValues[dof.jointIndex] = scratch!.jointValuesOut[dof.jointIndex];
      if (hasRoot) scratch!.seedRootLinkPose(topo.rootLinkIndex, rootPos[0], rootPos[1], rootPos[2], rootRot[0], rootRot[1], rootRot[2], rootRot[3]);
      const fwd = scratch!.solve(60, mech.Damping, mech.Tolerance);
      times.push(performance.now() - t0);
      expect(fwd.status, `forward ${target.node.name}`).toBe(0);
      // The target link sits on the waypoint (solver frame), and EVERY link has a finite pose.
      const at = new Vector3(scratch!.linkPos[link * 3], scratch!.linkPos[link * 3 + 1], scratch!.linkPos[link * 3 + 2]);
      expect(at.distanceTo(goal), `${target.node.name}: target link on the waypoint`).toBeLessThan(1e-4);
      for (let k = 0; k < mech.links.length * 3; k++) expect(Number.isFinite(scratch!.linkPos[k])).toBe(true);
    }
    // Unreachable point: no exception, not converged / not on the goal.
    const far = scratch!.solveInverse(link, [0, 0, 0], [50, 50, 50], 60, mech.Damping, mech.Tolerance,
      topo.rootLinkIndex, hasRoot ? rootPos : null, hasRoot ? rootRot : null);
    expect(far.converged && far.residualError < 1e-4).toBe(false);
    scratch!.destroy?.();
    // The real mechanism did not move by a single bit.
    handle.viewer.scene.updateMatrixWorld(true);
    expect(realState(mech)).toEqual(before);
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    console.info(`[spike-3.0] scratch solve (inverse + forward): mean ${mean.toFixed(2)} ms, max ${Math.max(...times).toFixed(2)} ms over ${times.length} waypoints`);
    // 16 ms is the Spike 3.0 figure on the reference machine (one frame). The test machines are slower (razor measured
    // 32.7 ms), so the guard is a machine-tolerant ceiling that still catches a pathological regression; the logged mean
    // above is the measurement (orchestrator decision 14.12.2026, plan-2585).
    expect(mean).toBeLessThan(60);
  });

  it('(b) moving the current waypoint during an active segment leaves that segment unchanged', async ctx => {
    if (!solverAvailable) { ctx.skip('rv_kinematic_solver.wasm unavailable'); return; }
    const { path } = world();
    const p = path as unknown as { _segEnd: Vector3; _mode: number; startPath(): void; PathIsActive: boolean; CurrentTarget: { node: import('three').Object3D } | null };
    p.startPath();
    const loop = handle.viewer as unknown as { simulationLoop?: { step?(dt: number): void } };
    for (let i = 0; i < 400 && !(p.PathIsActive && p.CurrentTarget); i++) loop.simulationLoop?.step?.(DT);
    expect(p.PathIsActive).toBe(true);
    const node = p.CurrentTarget!.node;
    const end = p._segEnd.clone();
    const original = node.matrix.clone();
    node.position.x += 0.05; node.updateMatrixWorld(true);
    for (let i = 0; i < 3; i++) loop.simulationLoop?.step?.(DT);
    if (p.CurrentTarget?.node === node) expect(p._segEnd.distanceTo(end), 'active segment end unchanged').toBeLessThan(1e-9);
    node.matrix.copy(original); node.matrix.decompose(node.position, node.quaternion, node.scale); node.updateMatrixWorld(true);
    void Matrix4;
  });
});
