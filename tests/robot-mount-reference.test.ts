// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real loader/bake/placement/command/history/save paths. The deterministic
 * authoring solve tests swap plumbing, not numerical IK accuracy. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import { externalAxisLinkOf } from '../src/core/engine/rv-external-axis-registry';
import { resolveRobotOrMount } from '../src/core/engine/rv-robot-mount-resolve';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { socketCommandFixture, type SocketCommandFixture } from './helpers/socket-command-fixture';
import { dataUrlOf } from './helpers/nested-placement-fixture';
import type { IkSolveOutcome } from '../src/core/engine/rv-ik-authoring';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/engine/rv-ik-authoring', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ik-authoring')>();
  return { ...actual, solveRobotToWorldPose(): IkSolveOutcome {
    const angles = [20, 21, 22, 23, 24, 25];
    return { reachable: true, angles, solutions: [angles], selectedIndex: 0, tier: 'pro', solver: 'pieper',
      solveFrame: 'unity', refusal: null, refusalCode: null, limitRejected: 0, limitRejectedAxes: [] };
  } };
});
let w: SocketCommandFixture | null = null;
let openGate: (() => void) | null = null;
afterEach(() => {
  openGate?.(); openGate = null; setActiveEditTarget(null); w?.dispose(); w = null;
  state.store = null; vi.restoreAllMocks(); resetProblemsForTests();
});
const ref = (address: string, componentType = 'AssetSocket') => ({ type: 'ComponentReference', address, componentType });
function node(id: string, components: Record<string, unknown> = {}): Object3D {
  const n = new Object3D(); n.name = id; n.userData.realvirtual = components; setNodeId(n, id); return n;
}
async function robotBytes(prefix: string, robots = 1): Promise<ArrayBuffer> {
  const root = new Group(); root.name = prefix; setNodeId(root, `${prefix}-robot`);
  root.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  root.add(node(`${prefix}-mate`)); root.children.at(-1)!.name = 'Snap-ZP-robotmount';
  if (robots) {
    root.userData.realvirtual.RobotIK = { WristType: 'Spherical', a1: 0, a2: 0, b: 0, c1: .1, c2: .2, c3: .1, c4: .1,
      Axis: Array.from({ length: 6 }, (_, i) => ref(`#${prefix}-axis-${i}`, 'Drive')) };
    let parent: Object3D = root;
    for (let i = 0; i < 6; i++) {
      const axis = node(`${prefix}-axis-${i}`, { Drive: { Direction: 'RotationZ', TargetSpeed: 180, UseAcceleration: false } });
      parent.add(axis); parent = axis;
    }
    if (robots > 1) root.add(node('second-robot', { RobotIK: { WristType: 'Spherical', Axis: [] } }));
  }
  return objectToGlb(root);
}
async function fixture(options: { direct?: boolean; outer?: boolean; content?: 'empty' | 'ambiguous' | 'disabled' | 'nested' | 'vacant' } = {}) {
  const a = await robotBytes('A'), b = await robotBytes('B');
  const empty = await robotBytes('Empty', 0), ambiguous = await robotBytes('Many', 2);
  const assembly = new Group(); setNodeId(assembly, 'assembly'); assembly.name = 'Assembly';
  // Retain the assembly root through unwrapGltfRoot: an otherwise empty root
  // with one leaf reference is peeled down to that reference before baking.
  assembly.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  assembly.add(node('inner', { AssetReference: { assetId: 'mount-A', path: dataUrlOf(a) } }));
  const entry = (id: string, bytes: ArrayBuffer) => ({ id, documentId: id, name: id, category: 'custom' as const, glbUrl: dataUrlOf(bytes) });
  w = await socketCommandFixture(store => { state.store = store; }, [entry('mount-A', a), entry('mount-B', b),
    entry('mount-empty', empty), entry('mount-many', ambiguous), entry('mount-nested', await objectToGlb(assembly))]);
  const cell = new Group(); cell.name = 'Cell'; setNodeId(cell, 'cell');
  const robotRef = options.direct ? ref('mount#A-robot', 'RobotIK') : ref('#mount');
  const rail = node('rail', { Drive: { Direction: 'LinearX', UseLimits: true, LowerLimit: 0, UpperLimit: 1000 }, ExternalAxis: { Robot: robotRef } });
  const assetId = options.content === 'empty' ? 'mount-empty' : options.content === 'ambiguous' ? 'mount-many'
    : options.content === 'nested' ? 'mount-nested' : 'mount-A';
  rail.add(node('mount', { AssetSocket: { Accepts: ['robotmount'], Flip: false },
    ...(options.content === 'vacant' ? {} : { AssetReference: { assetId, ...(options.content === 'disabled' ? { enabled: false } : {}) } }) }));
  cell.add(rail, node('path', { IKPath: { RobotIK: robotRef, Path: [ref('#target', 'IKTarget')], LoopPath: false } }),
    node('target', { IKTarget: { AxisPos: [10, 11, 12, 13, 14, 15], InterpolationToTarget: 'Joint', SpeedToTarget: 1, ExternalAxisPos: 0 } }));
  let base = await objectToGlb(cell), occurrence = '';
  if (options.outer) {
    const outer = new Group(); outer.name = 'Outer'; setNodeId(outer, 'outer');
    outer.add(node('cell-instance', { AssetReference: { assetId: 'cell', path: dataUrlOf(base) } }));
    base = await objectToGlb(outer); occurrence = 'cell-instance';
  }
  const registry = () => w!.registry();
  const byId = (id: string) => registry().getNodeByAddress(id, occurrence)!;
  const path = () => registry().componentOn<RVIKPath>(byId('path'), 'IKPath')!;
  const railComponent = () => registry().componentOn<RVExternalAxis>(byId('rail'), 'ExternalAxis')!;
  const socket = () => byId('mount');
  const resolve = () => resolveRobotOrMount(registry(), byId('path').userData.realvirtual.IKPath.RobotIK,
    { node: byId('path'), component: 'IKPath', field: 'RobotIK' });
  const boot = async () => { await w!.load(base, false); w!.history(); };
  return { base, boot, registry, byId, path, railComponent, socket, resolve, occurrence,
    args: { socketAddress: occurrence ? `${occurrence}#mount` : '#mount', catalogId: 'mount-B' } };
}
function expectBound(f: Awaited<ReturnType<typeof fixture>>, prefix = 'A') {
  const result = f.resolve(); expect(result.state).toBe('robot');
  if (result.state !== 'robot') throw new Error('Robot did not resolve');
  expect(f.path().robot).toBe(result.robot);
  expect(result.robot.externalAxisDeclared()).toBe(true);
  expect(result.robot.getAxisDrives()[0].node.userData.realvirtual.NodeId).toBe(`${prefix}-axis-0`);
  expect(externalAxisLinkOf(result.robot)?.drive.node).toBe(f.byId('rail'));
  return result.robot;
}
function replay(f: Awaited<ReturnType<typeof fixture>>, robot: RVRobotIK) {
  const expected = f.byId('target').userData.realvirtual.IKTarget.AxisPos as number[];
  f.path().startPath();
  for (let i = 0; i < 3000 && !f.path().PathIsFinished; i++) {
    f.path().fixedUpdate(1 / 60);
    for (const drive of robot.getAxisDrives()) drive.update(1 / 60);
  }
  expect(f.path().PathIsFinished).toBe(true);
  robot.getAxisDrives().forEach((drive, i) => expect(drive.currentPosition).toBeCloseTo(expected[i], 3));
}

describe('plan-2410 P3 mount consumers', () => {
  it.each([true, false])('IKPath and ExternalAxis bind and replay (direct=%s)', async direct => {
    const f = await fixture({ direct }); await f.boot(); replay(f, expectBound(f)); w!.expectIndex();
  });
  it.each([false, true])('swap keeps the mount relation and drives B through undo/redo and save/reload (outer=%s)', async outer => {
    const f = await fixture({ outer }); await f.boot(); expectBound(f);
    const doc = w!.history(), before = new Uint8Array(await w!.save(f.base));
    const written = JSON.stringify([f.byId('path').userData.realvirtual.IKPath.RobotIK, f.byId('rail').userData.realvirtual.ExternalAxis.Robot]);
    const old = f.path().robot!;
    expect(await w!.run('layout.socketReplace', f.args)).toMatchObject({ ok: true });
    const robot = expectBound(f, 'B'); expect(robot).not.toBe(old);
    expect(JSON.stringify([f.byId('path').userData.realvirtual.IKPath.RobotIK, f.byId('rail').userData.realvirtual.ExternalAxis.Robot])).toBe(written);
    expect(externalAxisLinkOf(old)).toBeNull(); replay(f, robot);
    const saved = await w!.save(f.base);
    await doc.undo(); expectBound(f); expect(new Uint8Array(await w!.save(f.base))).toEqual(before);
    await doc.redo(); expectBound(f, 'B'); w!.expectIndex();
    await w!.load(saved, false); expectBound(f, 'B');
    expect(JSON.stringify([f.byId('path').userData.realvirtual.IKPath.RobotIK, f.byId('rail').userData.realvirtual.ExternalAxis.Robot])).toBe(written);
    w!.expectIndex();
  });
  it.each(['vacant', 'empty', 'ambiguous', 'disabled'] as const)('keeps both consumers unbound for %s content with the named verdict', async content => {
    const f = await fixture({ content }); await f.boot();
    expect(f.path().robot).toBeNull();
    const state = content === 'ambiguous' ? 'ambiguous' : content === 'disabled' ? 'disabled' : 'missing';
    expect(f.resolve()).toMatchObject({ state });
    const code = state === 'ambiguous' ? 'mount-robot-ambiguous' : state === 'disabled' ? 'mount-robot-disabled' : 'mount-robot-missing';
    for (const componentType of ['IKPath', 'ExternalAxis']) expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({ code, componentType })]));
    f.path().startPath(); expect(f.path().PathIsActive).toBe(false);
  });
  it('resolves a robot through nested materialised placements', async () => {
    const f = await fixture({ outer: true, content: 'nested' }); await f.boot();
    const inner = f.registry().getNodeByAddress('inner', 'cell-instance/mount')!;
    expect(inner.userData.realvirtual.AssetReference.assetId).toBe('mount-A');
    expect(f.registry().hasOccurrence('cell-instance/mount/inner')).toBe(true);
    const robot = expectBound(f); expect(f.registry().docOccurrenceOf(robot.node)).toBe('cell-instance/mount');
    expect(f.registry().contentOccurrenceOf(robot.node)).toBe('cell-instance/mount/inner'); w!.expectIndex();
  });
  it('waits silently for late content, then binds both consumers; disposal releases listeners and links', async () => {
    const f = await fixture(); const empty = new Group(); empty.name = 'Initial'; setNodeId(empty, 'initial');
    await w!.load(await objectToGlb(empty), false);
    const viewer = w!.viewer(), original = viewer.placements.resolveBaked.bind(viewer.placements);
    const gate = new Promise<void>(resolve => { openGate = resolve; });
    vi.spyOn(viewer.placements, 'resolveBaked').mockImplementation(async (...args) => { await gate; return original(...args); });
    const loading = viewer.loadModel('late-mount.glb', { data: f.base });
    await vi.waitFor(() => expect(f.path()).toBeTruthy(), { timeout: 10000 });
    expect(f.resolve()).toEqual({ state: 'pending' }); expect(f.path().robot).toBeNull();
    expect(getProblems().some(p => p.code.startsWith('mount-robot-'))).toBe(false);
    openGate!(); openGate = null; await loading; await viewer.whenSceneReady();
    const robot = expectBound(f);
    f.path().dispose(); f.railComponent().dispose();
    viewer.emit('socket-swap-completed', { socketAddress: '#mount', oldRef: { assetId: 'mount-A' }, newRef: { assetId: 'mount-A' } });
    expect(f.path().robot).toBeNull(); expect(externalAxisLinkOf(robot)).toBeNull();
  });
});
