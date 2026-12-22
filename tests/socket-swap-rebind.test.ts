// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real bake, instancer, command registry, document history and GLB reload.
 * The shared authoring solver entry is a counted deterministic double: these
 * tests verify transactional plumbing, not the licensed numerical solver. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { solveRobotToWorldPose, type IkSolveOutcome } from '../src/core/engine/rv-ik-authoring';
import { configurationOfAngles } from '../src/core/engine/rv-ik-configured-solution';
import { directionToGltfAxis, DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { getAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { registerSwapRebinder } from '../src/core/engine/rv-swap-rebinder-registry';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { ikPathToProgram } from '../src/core/robot-program/rv-ik-path-to-program';
import { socketCommandFixture, type SocketCommandFixture } from './helpers/socket-command-fixture';
import { dataUrlOf } from './helpers/nested-placement-fixture';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';

const state = vi.hoisted(() => ({ store: null as unknown, calls: [] as string[], fail: false, unavailable: false,
  policy: false, forceFlip: false }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/engine/rv-ik-authoring', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ik-authoring')>();
  return { ...actual, solveRobotToWorldPose: vi.fn((robot: RVRobotIK, world: import('three').Matrix4,
    _seed: readonly number[] | null, index?: number): IkSolveOutcome => {
    const id = robot.getAxisDrives()[0].node.userData.realvirtual.NodeId as string;
    state.calls.push(id);
    if (state.fail) throw new Error('solver apply failure');
    const unreachable = world.elements[12] > 50 || state.unavailable;
    const solutions = unreachable ? [] : state.policy ? candidates(id, world, index)
      : [Array.from({ length: 6 }, (_, i) => (id.startsWith('B-') ? 20 : 10) + i)];
    return { reachable: !unreachable, angles: solutions[0] ?? null, solutions,
      selectedIndex: unreachable ? -1 : 0, tier: 'pro', solver: 'cobot', solveFrame: 'chain',
      refusal: unreachable ? 'Fixture pose outside B workspace' : null, refusalCode: null, limitRejected: 0, limitRejectedAxes: [] };
  }) };
});

let w: SocketCommandFixture | null = null;
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off());
  setActiveEditTarget(null); w?.dispose(); w = null; state.store = null;
  state.calls = []; state.fail = false; state.unavailable = false;
  state.policy = false; state.forceFlip = false; vi.mocked(solveRobotToWorldPose).mockClear();
  vi.restoreAllMocks(); resetProblemsForTests();
});
const ref = (address: string, componentType: string) => ({ type: 'ComponentReference', componentType, address });
function node(name: string, id: string, components: Record<string, unknown> = {}): Object3D {
  const n = new Object3D(); n.name = name; n.userData.realvirtual = components; setNodeId(n, id); return n;
}
// A and B have identical link lengths but opposite A4/A6 drive conventions.
// The zero shoulder offset and orthogonal forearm give a second, back-facing
// solution by reflecting A2/A3 and compensating with a half-turn on A4.
const policyLinks = [[0, 0, 0], [0, 0, .615], [0, 0, .705], [0, 0, 0], [.755, 0, 0], [.085, 0, 0]];
const directions = [DriveDirection.RotationZ, DriveDirection.RotationY, DriveDirection.RotationY,
  DriveDirection.RotationX, DriveDirection.RotationY, DriveDirection.RotationX];
const original = [-21, -19, -15, 42, 48, 50].map((a1, i) => [a1, -35, 30, 20 + i * 19, -45, -25 - i * 17]);
const poses = original.map(q => chainFk({
  axisHomePos: new Float64Array(policyLinks.flat()),
  axisHomeRot: new Float64Array(directions.flatMap(() => [0, 0, 0, 1])),
  axisDir: new Float64Array(directions.flatMap(d => directionToGltfAxis(d).toArray())),
  tcpLocalOffset: [0, 0, 0], tcpLocalRot: [0, 0, 0, 1],
}, q).tcp);
const reversedWrist = (q: number[]) => q.map((v, i) => i === 3 || i === 5 ? -v : v);

function candidates(id: string, world: import('three').Matrix4, index?: number) {
  const i = poses.findIndex(p => p.pos.every((v, k) => Math.abs(world.elements[12 + k] - v) < 1e-5));
  if (i < 0) throw new Error('Unexpected swap target pose');
  const [a1, a2, a3, a4, a5, a6] = original[i];
  const back = [a1 < 0 ? a1 + 180 : a1 - 180, -a2, 180 - a3, a4 - 180, a5, a6];
  const flip = [a1, a2, a3, a4 - 180, -a5, a6 + 180];
  // Warm starts return an unwanted class. Only enumeration exposes the whole set.
  const rows = state.forceFlip && i === 1 ? [flip] : state.forceFlip && i === 2 ? [original[i]]
    : index === undefined ? [i === 0 ? back : flip] : [back, flip, original[i]];
  return id.startsWith('B-') ? rows.map(reversedWrist) : rows;
}

async function robotBytes(prefix: string, count = 6, toolSocket = true, policy = false): Promise<ArrayBuffer> {
  const root = new Group(); root.name = `Robot${prefix}`; setNodeId(root, `${prefix}-robot`);
  if (count >= 0) root.userData.realvirtual.RobotIK = { WristType: 'NonSpherical', Axis: Array.from({ length: count }, (_, i) => ref(`#${prefix}-axis-${i}`, 'Drive')),
    ...(toolSocket ? { ToolSocket: ref(`#${prefix}-socket`, 'AssetSocket') } : {}) };
  root.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  root.add(node('Snap-ZP-robotmount', `${prefix}-mount`));
  const positions = [[0, 0, 0], [.1, 0, .615], [0, 0, .705], [0, 0, .135], [.755, 0, 0], [.085, 0, 0]];
  let parent: Object3D = root;
  for (let i = 0; i < count; i++) {
    const axis = node(`Joint${i + 1}`, `${prefix}-axis-${i}`, { Drive: { Direction: directions[i],
      ...(policy ? { UseLimits: true, LowerLimit: -180, UpperLimit: 180,
        ReverseDirection: prefix === 'B' && (i === 3 || i === 5) } : {}) }, Drive_FollowPosition: { Scale: 1, Offset: 0 } });
    if (policy) axis.position.fromArray(policyLinks[i]);
    else axis.position.fromArray(positions[i]).multiplyScalar(prefix === 'B' ? .75 : 1);
    parent.add(axis); parent = axis;
  }
  if (toolSocket) parent.add(node('Flange', `${prefix}-socket`, { AssetSocket: { Accepts: ['robotflange'], Flip: false } }));
  return objectToGlb(root);
}
async function boot(nextCount = 6, nextToolSocket = true, outer = false, policy = false) {
  const a = await robotBytes('A', 6, true, policy), b = await robotBytes('B', nextCount, nextToolSocket, policy);
  const tool = new Group(); tool.name = 'Gripper'; setNodeId(tool, 'tool-root');
  tool.add(new Mesh(new BoxGeometry(.05, .05, .05), new MeshStandardMaterial()));
  tool.add(node('Snap-ZP-robotflange', 'tool-mate'));
  tool.add(node('Snap-ZP-robottcp', 'tool-tcp'));
  tool.add(node('Grip', 'tool-grip', { Grip: {}, LayoutObject: { Label: 'Source label' } }));
  const entry = (id: string, bytes: ArrayBuffer) => ({ id, documentId: id, name: id, category: 'custom' as const, glbUrl: dataUrlOf(bytes) });
  w = await socketCommandFixture(store => { state.store = store; }, [entry('swap-A', a), entry('swap-B', b), entry('swap-tool', await objectToGlb(tool))]);
  const cell = new Group(); cell.name = 'Cell'; setNodeId(cell, 'cell');
  const mount = node('Mount', 'mount', { AssetSocket: { Accepts: ['robotmount'], Flip: false }, AssetReference: { assetId: 'swap-A' },
    AssetOverrides: { byAddress: {
      ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`#A-axis-${i}`, { Drive_FollowPosition: { Position: ref(`#j${i}`, 'PLCOutputFloat') } }])),
      '#A-socket': { AssetReference: { assetId: 'swap-tool' } },
      'A-socket#tool-grip': { LayoutObject: { Label: 'Cell gripper' } },
    } }, PlacementMeta: { signalMappings: [{ componentAddress: '#A-axis-0', sourceKind: 'internal', sourceAddress: '#j0', signal: 'J1',
      componentType: 'Drive_FollowPosition', slot: 'Position', direction: 'plcOutput', enabled: true }] } });
  cell.add(mount);
  for (let i = 0; i < 6; i++) cell.add(node(`J${i + 1}`, `j${i}`, { PLCOutputFloat: { Name: `J${i + 1}`, Status: { Value: 0 } } }));
  const path = node('Program', 'path', { IKPath: { RobotIK: ref('mount#A-robot', 'RobotIK'), Path: [ref('#near', 'IKTarget'), ref('#far', 'IKTarget')], LoopPath: false } });
  const near = node('Near', 'near', { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6], gripTarget: ref('mount/A-socket#tool-grip', 'Grip') } });
  const far = node('Far', 'far', { IKTarget: { AxisPos: [6, 5, 4, 3, 2, 1] } }); far.position.x = 100;
  if (policy) {
    const points = poses.map((pose, i) => {
      const target = node(`Waypoint${i}`, `pt-${i}`, { IKTarget: { AxisPos: [...original[i]],
        InterpolationToTarget: i === 1 ? 'Linear' : 'PointToPoint' } });
      target.position.fromArray(pose.pos); target.quaternion.fromArray(pose.quat);
      return target;
    });
    path.userData.realvirtual.IKPath.Path = points.map((_, i) => ref(`#pt-${i}`, 'IKTarget'));
    cell.add(path, ...points.reverse()); // Scene traversal is the opposite of Path order.
  } else cell.add(path, near, far);
  let base = await objectToGlb(cell), socketAddress = '#mount', occurrence = 'mount';
  if (outer) {
    // The cell is an asset; store its robot bindings on the open document's
    // outermost placement, exactly as a cell instance edit does.
    const outerCell = new Group(); outerCell.name = 'Outer'; setNodeId(outerCell, 'outer');
    const saved = mount.userData.realvirtual.AssetOverrides.byAddress;
    delete mount.userData.realvirtual.AssetOverrides;
    delete mount.userData.realvirtual.PlacementMeta;
    path.userData.realvirtual.IKPath.RobotIK = null;
    // Re-author references as overrides in the OPEN document, not cell source.
    const nestedBytes = await objectToGlb(cell);
    const patch = Object.fromEntries(Object.entries(saved).map(([key, value]) => [key.startsWith('#') ? `mount${key}` : `mount/${key}`, value]));
    outerCell.add(node('CellInstance', 'cell-instance', { AssetReference: { assetId: 'cell-asset', path: dataUrlOf(nestedBytes) }, AssetOverrides: { byAddress: {
      ...patch, '#path': { IKPath: { RobotIK: ref('cell-instance/mount#A-robot', 'RobotIK') } },
      '#near': { IKTarget: { gripTarget: ref('cell-instance/mount/A-socket#tool-grip', 'Grip') } },
    } } }));
    // Joint refs in the outer store must name signals in the cell occurrence.
    const bag = outerCell.children[0].userData.realvirtual.AssetOverrides.byAddress;
    for (let i = 0; i < 6; i++) bag[`mount#A-axis-${i}`].Drive_FollowPosition.Position.address = `cell-instance#j${i}`;
    base = await objectToGlb(outerCell); socketAddress = 'cell-instance#mount'; occurrence = 'cell-instance/mount';
  }
  await w.load(base, false); const doc = w.history();
  state.calls = [];
  state.policy = policy;
  vi.mocked(solveRobotToWorldPose).mockClear();
  const socket = () => w!.registry().getNodeByAddress('mount', outer ? 'cell-instance' : '')!;
  const args = (catalogId: string) => ({ socketAddress, catalogId });
  return { w, base, doc, socket, args, occurrence, pointOccurrence: outer ? 'cell-instance' : '' };
}

describe('RobotIK socket replacement', () => {
  it('re-solves a six-point path in order across reversed A4/A6 and restores A on the round trip', async () => {
    const f = await boot(6, true, false, true);
    const read = (): number[][] => original.map((_, i) =>
      [...f.w.registry().getNodeByAddress(`pt-${i}`)!.userData.realvirtual.IKTarget.AxisPos]);
    const span = (q: number[][]) => Math.max(...q.map(a => a[0])) - Math.min(...q.map(a => a[0]));
    const spy = vi.mocked(solveRobotToWorldPose);
    function expectSeeds(angles: number[][]) {
      const expected = angles.flatMap((_, i) => {
        const seed = i ? angles[i - 1] : [0, 0, 0, 0, 0, 0];
        return [[seed, undefined], [seed, 0]];
      });
      expect(spy.mock.calls.map(([, , seed, index]) => [seed, index])).toEqual(expected);
    }
    const before = read();
    expect(before).toEqual(original);
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: true });
    const after = read();
    expect(after).toEqual(original.map(reversedWrist));
    expectSeeds(after);
    const chain = f.w.registry().componentOn<RVRobotIK>(f.socket(), 'RobotIK')!.getJointChain();
    const classes = after.map(q => configurationOfAngles(chain, q).configuration);
    expect(classes[0]).toMatch(/^FrontUp/);
    expect(new Set(classes).size).toBe(1);
    expect(after.every(q => Math.abs(q[0]) < 90)).toBe(true);
    expect(span(after)).toBeLessThanOrEqual(span(before));
    expect(getProblems().filter(p => p.code === 'lin-config' || p.code === 'config-change')).toEqual([]);
    await f.doc.undo();
    expect(read()).toEqual(before);
    await f.doc.redo();
    expect(read()).toEqual(after);
    expectSeeds(after); // Both history operations replay the one swap without IK.
    spy.mockClear();
    expect(await f.w.run('layout.socketReplace', f.args('swap-A'))).toMatchObject({ ok: true });
    const returned = read();
    expectSeeds(returned);
    returned.forEach((q, i) => {
      expect(q).toHaveLength(6);
      q.forEach((v, j) => expect(Math.abs(v - before[i][j])).toBeLessThanOrEqual(.5));
    });
  });

  it('reports a forced LIN class change as an error and a PTP change as a note until the next clean swap', async () => {
    const f = await boot(6, true, false, true);
    state.forceFlip = true;
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: true });
    const findings = () => getProblems().filter(p => p.code === 'lin-config' || p.code === 'config-change');
    expect(findings()).toHaveLength(2);
    expect(findings()).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'lin-config', severity: 'error', detail: expect.stringMatching(/#pt-1.*PTP/) }),
      expect.objectContaining({ code: 'config-change', severity: 'warning', detail: expect.stringMatching(/#pt-2.*FrontUp.* to FrontUp/) }),
    ]));
    expect(getProblems().some(p => p.code === 'robot-swap-target-unreachable')).toBe(false);
    state.forceFlip = false;
    expect(await f.w.run('layout.socketReplace', f.args('swap-A'))).toMatchObject({ ok: true });
    expect(findings()).toEqual([]);
  });

  it('commits with one addressed Problems entry per unreachable target and clears both AxisPos values', async () => {
    const f = await boot();
    state.unavailable = true;
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: true });
    const problems = getProblems().filter(p => p.code === 'robot-swap-target-unreachable');
    expect(problems).toHaveLength(2);
    for (const id of ['near', 'far']) {
      const target = f.w.registry().getNodeByAddress(id)!;
      expect(target.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
      expect(problems).toContainEqual(expect.objectContaining({ id: `robot-swap-target-unreachable:#${id}`,
        nodePath: f.w.registry().getPathForNode(target), detail: expect.stringContaining(`#${id}`) }));
    }
  });

  it.each([false, true])('A → B → A preserves joint bindings, tool and document history (outer=%s)', async outer => {
    const f = await boot(6, true, outer), { w, base, doc } = f;
    const before = new Uint8Array(await w.save(base));
    const completed: string[] = []; cleanup.push(w.viewer().on('socket-swap-completed', () => completed.push('completed')));
    const swapped = await w.run('layout.socketReplace', f.args('swap-B'));
    expect(swapped).toMatchObject({ ok: true, value: { robotSwap: { joints: expect.arrayContaining([
      { joint: 1, from: `${f.occurrence}#A-axis-0`, to: `${f.occurrence}#B-axis-0` },
    ]) } } });
    // The preferred start and the unreachable point each require a Cobot cold retry (2685).
    expect(completed).toHaveLength(1); expect(state.calls).toEqual(Array(4).fill('B-axis-0'));
    const registry = w.registry(), robot = registry.componentOn<RVRobotIK>(f.socket(), 'RobotIK')!;
    const writer = createSignalWriter(w.viewer().signalStore!, 'interface:robot-swap-test', 'interface');
    for (let i = 0; i < 6; i++) {
      writer.set(`J${i + 1}`, 30 + i);
      const drive = robot.getAxisDrives()[i];
      registry.componentOn<{ update(dt: number): void }>(drive.node, 'Drive_FollowPosition')!.update(.02);
      expect(drive.currentPosition).toBeCloseTo(30 + i);
    }
    const flange = registry.getNodeByAddress('B-socket', f.occurrence)!;
    const grip = registry.getNodeByAddress('tool-grip', `${f.occurrence}/B-socket`)!;
    expect(grip).not.toBeNull(); expect(flange.getObjectByProperty('uuid', grip.uuid)).toBe(grip);
    expect(grip.userData.realvirtual.LayoutObject.Label).toBe('Cell gripper');
    const near = registry.getNodeByAddress('near', f.pointOccurrence)!, far = registry.getNodeByAddress('far', f.pointOccurrence)!;
    expect(near.userData.realvirtual.IKTarget.AxisPos).toEqual([20, 21, 22, 23, 24, 25]);
    expect(far.userData.realvirtual.IKTarget.AxisPos).toEqual([]);
    expect(registry.componentOn<RVIKTarget>(near, 'IKTarget')!.gripTarget?.node).toBe(grip);
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'robot-swap-target-unreachable', nodePath: registry.getPathForNode(far) })]));
    expect(getProblems().some(p => p.code === 'override-orphaned')).toBe(false);
    const after = new Uint8Array(await w.save(base));
    await doc.undo();
    expect(new Uint8Array(await w.save(base))).toEqual(before); // mandatory byte-identical serialization
    expect(getProblems().some(p => p.code === 'override-orphaned')).toBe(false);
    expect(state.calls).toHaveLength(4); // undo/redo never solve
    await doc.redo();
    expect(new Uint8Array(await w.save(base))).toEqual(after); expect(state.calls).toHaveLength(4);
    expect(getProblems().some(p => p.code === 'override-orphaned')).toBe(false);
    expect(await w.run('layout.socketReplace', f.args('swap-A'))).toMatchObject({ ok: true });
    expect(w.registry().getNodeByAddress('tool-grip', `${f.occurrence}/A-socket`)).not.toBeNull();
    const storingNode = outer ? w.registry().getNodeByAddress('cell-instance')! : f.socket();
    const keys = Object.keys(getAssetOverrides(storingNode)!.byAddress);
    expect(keys).toContain(outer ? 'mount#A-axis-0' : '#A-axis-0');
    expect(keys.some(key => key.includes('#B-axis-') || key.includes('B-socket#'))).toBe(false);
    expect(w.registry().getNodeByAddress('near', f.pointOccurrence)!.userData.realvirtual.IKTarget.AxisPos).toEqual([10, 11, 12, 13, 14, 15]);
    expect(getProblems().some(p => p.code === 'override-orphaned')).toBe(false); w.expectIndex();
  });

  it('stores mapping keys and new angles in GLB, reloads without solving, and export fallback cannot use A angles', async () => {
    const f = await boot();
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: true });
    expect(f.socket().userData.realvirtual.PlacementMeta.signalMappings[0].componentAddress).toBe('#B-axis-0');
    const saved = await f.w.save(f.base), count = state.calls.length;
    expect(getProblems().some(p => p.code === 'robot-swap-target-unreachable')).toBe(true);
    await f.w.load(saved, false);
    expect(state.calls).toHaveLength(count);
    expect(getProblems().filter(p => p.code === 'robot-swap-target-unreachable')).toEqual([]);
    expect(f.socket().userData.realvirtual.PlacementMeta.signalMappings[0].componentAddress).toBe('#B-axis-0');
    expect(getAssetOverrides(f.socket())!.byAddress['#B-axis-0']).toBeDefined();
    expect(f.w.registry().getNodeByAddress('tool-grip', 'mount/B-socket')).not.toBeNull();
    state.unavailable = true;
    // Admit the existing export gate, as the program regression fixtures do.
    // Its attempted solve still returns no solution, exercising saved fallback.
    const config = getAppConfig();
    cleanup.push(() => { ikSolverRegistry.register(null); setAppConfig(config); });
    ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: true, solvePieper: () => [], solveCobot: () => [] });
    setAppConfig({ ...config, hostedDeploy: true });
    const path = f.w.registry().getAll<RVIKPath>('IKPath')[0].instance;
    const program = ikPathToProgram(path);
    expect(JSON.stringify(program)).toContain('baked');
    expect(JSON.stringify(program)).toContain('20,21,22,23,24,25');
    expect(JSON.stringify(program)).not.toContain('1,2,3,4,5,6');
    f.w.expectIndex();
  });

  it('refuses axis-count mismatch before teardown with byte-identical document', async () => {
    const f = await boot(5), before = new Uint8Array(await f.w.save(f.base));
    const remove = vi.spyOn(f.w.viewer().placements, 'removeSocketContent');
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: false, reason: expect.stringContaining('robot-swap-axis-count') });
    expect(remove).not.toHaveBeenCalled(); expect(f.doc.opCount).toBe(0);
    expect(new Uint8Array(await f.w.save(f.base))).toEqual(before);
  });

  it('refuses a replacement without RobotIK without changing the document', async () => {
    const f = await boot(-1), before = new Uint8Array(await f.w.save(f.base));
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: false, reason: expect.stringContaining('RobotIK') });
    expect(new Uint8Array(await f.w.save(f.base))).toEqual(before); expect(f.doc.opCount).toBe(0);
  });

  it('keeps the tool at its old key when B declares no ToolSocket; never writes a declaration or TCP override', async () => {
    const f = await boot(6, false);
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: true });
    const overrides = getAssetOverrides(f.socket())!.byAddress;
    expect(overrides['#A-socket']).toMatchObject({ AssetReference: { assetId: 'swap-tool' } });
    expect(overrides['A-socket#tool-grip']).toBeDefined();
    expect(getProblems().some(p => p.code === 'robot-swap-tool-socket-missing')).toBe(true);
    const saved = parseGlbChunks(await f.w.save(f.base)).json;
    const json = JSON.stringify(saved);
    expect(json).not.toMatch(/"RobotIK":\{[^}]*"(?:ToolSocket|TCP)"/);
  });

  it.each(['prepare', 'apply', 'solver', 'field'] as const)('rolls the complete swap back on %s failure', async phase => {
    const f = await boot(), before = new Uint8Array(await f.w.save(f.base));
    let completed = 0; cleanup.push(f.w.viewer().on('socket-swap-completed', () => completed++));
    if (phase === 'solver') state.fail = true;
    else if (phase === 'field') {
      const target = f.w.registry().componentOn<RVIKTarget>(f.w.registry().getNodeByAddress('near')!, 'IKTarget')!;
      vi.spyOn(target, 'reapplyConfig').mockImplementationOnce(() => { throw new Error('field apply failed'); });
    }
    else cleanup.push(registerSwapRebinder('test-failure', {
      preflight() {}, prepare() { if (phase === 'prepare') throw new Error('prepare failed'); },
      apply() { if (phase === 'apply') throw new Error('apply failed'); },
    }));
    expect(await f.w.run('layout.socketReplace', f.args('swap-B'))).toMatchObject({ ok: false });
    expect(completed).toBe(0); expect(f.doc.opCount).toBe(0);
    expect(new Uint8Array(await f.w.save(f.base))).toEqual(before);
    expect(f.w.registry().getNodeByAddress('tool-grip', 'mount/A-socket')).not.toBeNull();
    expect(getProblems().some(p => p.code === 'robot-swap-target-unreachable')).toBe(false);
    f.w.expectIndex();
  });
});
