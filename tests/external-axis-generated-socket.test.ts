// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real family assembly, loader, destructive bakes, socket commands and document save.
 * The FK oracle verifies frame/command plumbing; numerical IK accuracy belongs to the licensed solver tests. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Euler, Matrix4, Mesh, Object3D, Quaternion, Vector3 } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { getAssetOverrides, getAssetReference } from '../src/core/engine/rv-asset-reference';
import { RV_BAKE_CHUNK_KEY } from '../src/core/engine/rv-bake-registry';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { computeExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';
import { resolveRobotOrMount } from '../src/core/engine/rv-robot-mount-resolve';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import type { ExternalSolveRequest } from '../src/core/engine/rv-ik-external-types';
import type { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import type { RVDrive } from '../src/core/engine/rv-drive';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { currentRobotToolWorld } from '../src/core/engine/rv-robot-tool-pose';
import { applyLocalPose, refreshWorldMatricesDeep } from '../src/core/engine/rv-node-transform';
import { refreshWorldMatrix } from '../src/core/engine/rv-world-matrix';
import { robotJogOf } from '../src/core/engine/rv-robot-jog';
import { stepRobotManualMotions, stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { resetCodeConsent, scriptOriginConsentKey, setCodeConsent } from '../src/core/project/rv-code-consent';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { disposePortFixture } from './helpers/parametric-port-fixture';
import { fkOracleProvider } from './helpers/robot-fk-oracle';
import { executeValue } from './helpers/execute-value';
import { toArrayBuffer } from './helpers/nested-placement-fixture';
import { AXIS, mountId, movingCarriageFixture, type MovingCarriageFixture } from './helpers/moving-carriage-fixture';

let w: MovingCarriageFixture | null = null;
let openGate: (() => void) | null = null;
afterEach(() => {
  openGate?.(); openGate = null; stopAllRobotManualMotions();
  w?.dispose(); w = null; releaseAllAxes(); resetExternalAxisLinks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  resetCodeConsent(); resetProblemsForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function robotBytes(count: number) {
  const root = addressedRobotTree();
  const robot = root.children[0];
  robot.remove(robot.getObjectByName('ExistingPath')!);
  Object.assign(robot.userData.realvirtual.RobotIK, { a1: 0, a2: 0, b: 0, c1: .1, c2: .2, c3: .1, c4: .1 });
  const mate = new Object3D(); mate.name = 'Snap-ZP-robotmount'; setNodeId(mate, 'fixture-ik-mate'); root.add(mate);
  if (count > 1) {
    const second = new Object3D(); second.name = 'SecondRobot'; setNodeId(second, 'fixture-second-robot');
    second.userData.realvirtual.RobotIK = { WristType: 'NonSpherical', Axis: [] }; root.add(second);
  }
  try { return await objectToGlb(root); }
  finally { disposePortFixture(root); }
}
async function boot(count = 1) {
  w = await movingCarriageFixture(false, count ? await robotBytes(count) : undefined);
  return w;
}
function axis(f: MovingCarriageFixture, n = 1) {
  const result = f.viewer.registry!.componentOn<RVExternalAxis>(f.driveNode(n), 'ExternalAxis');
  expect(result).toBeTruthy(); return result!;
}
function resolve(f: MovingCarriageFixture, n = 1) {
  const component = axis(f, n);
  return resolveRobotOrMount(f.viewer.registry!, component.node.userData.realvirtual.ExternalAxis.Robot,
    { node: component.node, component: 'ExternalAxis', field: 'Robot' });
}
function bound(f: MovingCarriageFixture, n = 1): RVRobotIK {
  const resolution = resolve(f, n); expect(resolution.state).toBe('robot');
  if (resolution.state !== 'robot') throw new Error('Socket robot did not resolve');
  const robot = resolution.robot, link = externalAxisOf(robot);
  expect(link?.drive.node).toBe(f.driveNode(n)); expect(link?.unusable).toBeNull();
  expect(computeExternalAxisFrame(link!)).not.toBeNull();
  return robot;
}
const problems = (f: MovingCarriageFixture, n = 1) => getProblems().filter(p =>
  p.componentType === 'ExternalAxis' && p.nodePath === f.viewer.registry!.getPathForNode(f.driveNode(n)));
const reference = (n: number) => ({ type: 'ComponentReference', address: `#${mountId(n)}`, componentType: 'AssetSocket' });
const values = (f: MovingCarriageFixture) => structuredClone(getAssetOverrides(f.root())!.byAddress);
const ik = (f: MovingCarriageFixture, command: string, args: Record<string, unknown>) => executeValue(f.viewer, command, args).then(JSON.parse);

/** A fixture-only saved document edit; reload must handle the disabled value without materialising its robot. */
function disableSavedSocket(f: MovingCarriageFixture) {
  const chunks = parseGlbChunks(toArrayBuffer(f.saved()));
  const nodes = chunks.json.nodes as Array<{ extras?: { realvirtual?: { NodeId?: string; AssetOverrides?: {
    byAddress: Record<string, { AssetReference: { enabled?: boolean } }>;
  } } } }>;
  const outer = nodes.find(n => n.extras?.realvirtual?.NodeId === AXIS)!.extras!.realvirtual!;
  outer.AssetOverrides!.byAddress[`#${mountId(1)}`].AssetReference.enabled = false;
  f.project.files.set(f.project.documents()[0].path, rebuildGlbWithJson(chunks));
}

/** External solver seam only: subtract the requested Fixed rail displacement, then match a taught FK pose.
 * Auto's UnsupportedGeometry is a provider response, not a claim about numerical solver coverage. */
function solver(robot: RVRobotIK) {
  const chain = robot.getJointChain(); expect(chain).not.toBeNull();
  const oracle = fkOracleProvider(chain!);
  oracle.teach(robot.getAxisDrives().map(d => d.currentPosition));
  const solveExternal = vi.fn((request: ExternalSolveRequest) => {
    const pos = new Vector3(...request.pos).addScaledVector(new Vector3(...request.railDirection),
      -request.valueMm * (request.unitsPerMm ?? .001));
    const sample = oracle.samples.find(s => pos.distanceTo(new Vector3(...s.pos)) < 1e-6
      && new Quaternion(...request.quat).angleTo(new Quaternion(...s.quat)) < 1e-6);
    return { status: request.mode === 'Auto' ? 'UnsupportedGeometry' as const : sample ? 'Ok' as const : 'Unreachable' as const,
      externalAxisMm: request.valueMm, solutions: request.mode === 'Fixed' && sample ? [{ angles: [...sample.angles], reachable: true }] : [],
      cost: 0, probes: 1, closedForm: false };
  });
  ikSolverRegistry.register({ ...oracle, externalReady: true, solveExternal }); ikSolverRegistry.resetLiveSolveClaims();
  function target(angles: number[]) {
    const fk = oracle.teach(angles); refreshWorldMatrix(robot.node);
    return new Matrix4().compose(new Vector3(...fk.pos), new Quaternion(...fk.quat), new Vector3(1, 1, 1)).premultiply(robot.node.matrixWorld);
  }
  return { target, solveExternal };
}
function pose(world: Matrix4) {
  const p = new Vector3(), q = new Quaternion(); world.decompose(p, q, new Vector3());
  const e = new Euler().setFromQuaternion(q);
  return { positionJson: JSON.stringify(p.toArray()), rotationJson: JSON.stringify([e.x, e.y, e.z].map(v => v * 180 / Math.PI)) };
}
function atTarget(robot: RVRobotIK, target: Matrix4) {
  const actual = currentRobotToolWorld(robot)!;
  expect(new Vector3().setFromMatrixPosition(actual).distanceTo(new Vector3().setFromMatrixPosition(target))).toBeLessThan(.0001);
  expect(new Quaternion().setFromRotationMatrix(actual).angleTo(new Quaternion().setFromRotationMatrix(target))).toBeLessThan(.1 * Math.PI / 180);
}

describe('generated carriage ExternalAxis resolves its AssetSocket robot', () => {
  it('keeps one stable socket reference per carriage and binds two independent robots through the baked hierarchy', async () => {
    const f = await boot();
    expect(f.viewer.registry!.getAll('ExternalAxis')).toHaveLength(2);
    for (const n of [1, 2]) {
      expect(f.driveNode(n).userData.realvirtual.ExternalAxis).toEqual({ Robot: reference(n), Role: 'RobotBase' });
      expect(await f.attach(n)).toMatchObject({ ok: true });
      const robot = bound(f, n), registry = f.viewer.registry!;
      expect(registry.docOccurrenceOf(f.driveNode(n))).toBe(AXIS);
      expect(registry.docOccurrenceOf(robot.node)).toBe(`${AXIS}/${mountId(n)}`);
      expect(f.viewer.placements.instanceOf(f.socket(n))?.root).toBe(f.socket(n));
      for (const scale of f.socket(n).getWorldScale(new Vector3()).toArray()) expect(scale).toBeCloseTo(1, 6);
      let chunks = 0;
      f.socket(n).traverse(node => { if (node instanceof Mesh) { expect(node.userData[RV_BAKE_CHUNK_KEY]).toBe(true); chunks++; } });
      expect(chunks).toBeGreaterThan(0); expect(problems(f, n)).toEqual([]);
    }
    expect(bound(f, 1)).not.toBe(bound(f, 2));
  });

  it.each([false, true])('reports mount-robot-missing for an empty socket or loaded content without RobotIK (loaded=%s)', async loaded => {
    const f = await boot(0);
    if (loaded) expect(await f.attach(1)).toMatchObject({ ok: true });
    expect(resolve(f)).toEqual({ state: 'missing' });
    expect(problems(f)).toEqual([expect.objectContaining({ code: 'mount-robot-missing', severity: 'warning' })]);
  });

  it('keeps disabled placement values verbatim and reports mount-robot-disabled as info', async () => {
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true });
    expect(await f.store.save()).toBe('saved'); disableSavedSocket(f); await f.reload();
    const before = values(f);
    expect(resolve(f)).toEqual({ state: 'disabled' }); expect(f.viewer.registry!.getAll('RobotIK')).toHaveLength(0);
    expect(problems(f)).toEqual([expect.objectContaining({ code: 'mount-robot-disabled', severity: 'info' })]);
    expect(getAssetReference(f.socket(1))?.enabled).toBe(false);
    expect(await f.store.save()).toBe('saved'); await f.reload(); expect(values(f)).toEqual(before);
    expect(resolve(f)).toEqual({ state: 'disabled' });
  });

  it('refuses to select either of two RobotIK components in one socket', async () => {
    const f = await boot(2); expect(await f.attach(1)).toMatchObject({ ok: true });
    expect(resolve(f)).toEqual({ state: 'ambiguous', count: 2 });
    expect(problems(f)).toEqual([expect.objectContaining({ code: 'mount-robot-ambiguous', severity: 'warning' })]);
    for (const { instance } of f.viewer.registry!.getAll<RVRobotIK>('RobotIK')) expect(externalAxisOf(instance)).toBeNull();
  });

  it.each([false, true])('stays pending during socket loading, then binds or reports the failed load (failed=%s)', async failed => {
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true });
    const old = bound(f); expect(await f.store.save()).toBe('saved');
    const original = f.viewer.placements.resolveBaked.bind(f.viewer.placements);
    const gate = new Promise<void>(resolveGate => { openGate = resolveGate; });
    vi.spyOn(f.viewer.placements, 'resolveBaked').mockImplementation(async (...args) => {
      if (args[0].catalogId === 'robot') { await gate; if (failed) throw new Error('fixture robot load failed'); }
      return original(...args);
    });
    const loading = f.reload();
    try {
      await vi.waitFor(() => expect(resolve(f)).toEqual({ state: 'pending' }), { timeout: 10000 });
      axis(f).refresh(); expect(problems(f)).toEqual([]); expect(externalAxisOf(old)).toBeNull();
    } finally { openGate!(); openGate = null; await loading; }
    if (failed) {
      expect(resolve(f)).toEqual({ state: 'missing' });
      expect(problems(f)).toEqual([expect.objectContaining({ code: 'mount-robot-missing' })]);
    } else { expect(bound(f)).not.toBe(old); expect(problems(f)).toEqual([]); }
  });

  it.each(['moveTcp', 'jog'] as const)('%s reaches a world TCP target after moving the carriage and keeps its current value Fixed', async action => {
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true }); expect(await f.attach(2)).toMatchObject({ ok: true });
    ensureIkCommandsRegistered();
    const robot = bound(f), other = bound(f, 2), oracle = solver(robot), registry = f.viewer.registry!;
    const drive = registry.componentOn<RVDrive>(f.driveNode(1), 'Drive')!;
    const path = registry.getPathForNode(robot.node)!, parent = f.socket(1).parent, local = f.socket(1).matrix.toArray();
    applyLocalPose(f.root(), [2, .3, -1], new Quaternion().setFromEuler(new Euler(.2, -.4, .1)).toArray());
    refreshWorldMatricesDeep(f.root());
    const otherPose = currentRobotToolWorld(other)!.clone(), before = values(f), count = f.store.document.opCount;
    for (const mm of [310, 740]) {
      drive.applySyncData(mm);
      const target = oracle.target([20, -15, 25, 10, -20, 15]);
      if (action === 'moveTcp') {
        expect(await ik(f, 'ik.robot.moveTcp', { path, ...pose(target) })).toMatchObject({
          ok: true, reachable: true, applied: true, externalAxisMode: 'Fixed', externalAxisMm: mm,
        });
      } else {
        f.viewer.setSimulationPaused('nested-fixture', false);
        expect(await ik(f, 'ik.robot.jog', { robotPath: path, on: true })).toMatchObject({ ok: true });
        const session = robotJogOf(robot)!; expect(session).not.toBeNull();
        target.decompose(session.target.position, session.target.quaternion, session.target.scale);
        session.target.updateMatrixWorld(true); session.requestPose(); stepRobotManualMotions(.01);
        expect(session.reason).toBeUndefined();
        expect(await ik(f, 'ik.robot.jog', { robotPath: path, on: false })).toMatchObject({ ok: true });
        f.viewer.setSimulationPaused('nested-fixture', true);
      }
      expect(drive.currentPosition).toBe(mm); atTarget(robot, target); atTarget(other, otherPose);
      expect(oracle.solveExternal.mock.calls.at(-1)![0]).toMatchObject({ kind: 'cobot', mode: 'Fixed', valueMm: mm });
      expect(f.socket(1).parent).toBe(parent); expect(f.socket(1).matrix.toArray()).toEqual(local);
    }
    expect(values(f)).toEqual(before); expect(f.store.document.opCount).toBe(count);
  });

  it('solves an owned IK target for the socket robot at its fixed seventh axis value', async () => {
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true }); ensureIkCommandsRegistered();
    const robot = bound(f), oracle = solver(robot), registry = f.viewer.registry!;
    registry.componentOn<RVDrive>(f.driveNode(1), 'Drive')!.applySyncData(615);
    const target = oracle.target([-15, 20, -10, 15, 5, 20]);
    const created = await ik(f, 'ik.path.create', { robotPath: registry.getPathForNode(robot.node), name: 'CarriagePath' });
    expect(created).toMatchObject({ ok: true, persistence: 'scene' });
    const added = await ik(f, 'ik.target.add', { pathPath: created.path, ...pose(target),
      fieldsJson: JSON.stringify({ ExternalAxisMode: 'Fixed', ExternalAxisPos: 615 }) });
    expect(added).toMatchObject({ ok: true, reachable: true, externalAxisMm: 615 });
    expect(await ik(f, 'ik.target.solve', { targetPath: added.path })).toMatchObject({ ok: true, reachable: true, externalAxisMm: 615 });
    const saved = registry.getNode(added.path)!.userData.realvirtual.IKTarget;
    expect(saved).toMatchObject({ AxisPos: [-15, 20, -10, 15, 5, 20], ExternalAxisMode: 'Fixed', ExternalAxisPos: 615 });
    const live = registry.componentOn<RVIKTarget>(registry.getNode(added.path)!, 'IKTarget')!;
    expect(live.AxisPos).toEqual(saved.AxisPos);
    expect(oracle.solveExternal.mock.calls.at(-1)![0]).toMatchObject({ mode: 'Fixed', valueMm: 615 });
  });

  it('preserves UnsupportedGeometry for Auto on a non-spherical fixture robot without applying a pose', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true }); ensureIkCommandsRegistered();
    const robot = bound(f), oracle = solver(robot), before = robot.getAxisDrives().map(d => d.currentPosition);
    const result = await ik(f, 'ik.robot.moveTcp', { path: f.viewer.registry!.getPathForNode(robot.node),
      ...pose(oracle.target([20, -15, 25, 10, -20, 15])), externalAxisMode: 'Auto' });
    expect(result).toMatchObject({ reachable: false, applied: false, refusal: expect.stringContaining('UnsupportedGeometry') });
    expect(oracle.solveExternal.mock.calls.at(-1)![0]).toMatchObject({ kind: 'cobot', mode: 'Auto' });
    expect(oracle.solveExternal.mock.calls.at(-1)![0]).not.toHaveProperty('allowGeneric');
    expect(robot.getAxisDrives().map(d => d.currentPosition)).toEqual(before);
  });

  it('save/reload keeps the generated socket relation and releases the old robot link', async () => {
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true });
    const old = bound(f), before = values(f);
    expect(await f.store.save()).toBe('saved'); await f.reload();
    expect(bound(f)).not.toBe(old); expect(externalAxisOf(old)).toBeNull(); expect(values(f)).toEqual(before);
    expect(f.driveNode(1).userData.realvirtual.ExternalAxis).toEqual({ Robot: reference(1), Role: 'RobotBase' });
    expect(before[`#${mountId(1)}`]).not.toHaveProperty('ExternalAxis');
  });

  it('setParams 2 -> 3 -> 2 keeps surviving links and retains/reports the removed occupied socket', async () => {
    const f = await boot(); setCodeConsent(scriptOriginConsentKey(null), true);
    for (const n of [1, 2]) expect(await f.attach(n)).toMatchObject({ ok: true });
    const ids = [getNodeId(f.driveNode(1)), getNodeId(f.driveNode(2))], before = values(f);
    const set = async (Carriages: number) => {
      expect(await f.run('layout.setParams', { id: AXIS, values: { Carriages } })).toMatchObject({ ok: true, value: { status: 'applied' } });
      await f.viewer.whenSceneReady();
      expect(f.viewer.registry!.getAll('ExternalAxis')).toHaveLength(Carriages);
      for (const n of [1, 2]) { bound(f, n); expect(getNodeId(f.driveNode(n))).toBe(ids[n - 1]); }
    };
    await set(3); expect(await f.attach(3)).toMatchObject({ ok: true });
    const removedRobot = bound(f, 3), removed = values(f)[`#${mountId(3)}`];
    await set(2); expect(f.driveNode(3)).toBeNull(); expect(externalAxisOf(removedRobot)).toBeNull();
    expect(values(f)[`#${mountId(3)}`]).toEqual(removed);
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'override-orphaned', detail: expect.stringContaining(mountId(3)) })]));
    for (const n of [1, 2]) expect(values(f)[`#${mountId(n)}`]).toEqual(before[`#${mountId(n)}`]);
    expect(await f.store.save()).toBe('saved'); await f.reload(); bound(f, 1); bound(f, 2);
    expect(values(f)[`#${mountId(3)}`]).toEqual(removed);
    await set(3); bound(f, 3);
    expect(getProblems().filter(p => p.code === 'override-orphaned' && p.detail.includes(mountId(3)))).toEqual([]);
  });
});
