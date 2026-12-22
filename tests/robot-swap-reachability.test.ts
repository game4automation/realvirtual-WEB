// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Real browser loader/bake/instancer, commands and document history. Numerical
 * solves are counted doubles; path diagnostics and traffic-light presentation are real. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, type Matrix4 } from 'three';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { IkSolveOutcome } from '../src/core/engine/rv-ik-authoring';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { robotReachCacheFor } from '../src/core/engine/rv-robot-reach-cache';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotActivePaths } from '../src/core/engine/rv-robot-active-path';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { registerSwapRebinder } from '../src/core/engine/rv-swap-rebinder-registry';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { pointValues } from '../src/core/hmi/robot-point-editor-values';
import { socketCommandFixture, type SocketCommandFixture } from './helpers/socket-command-fixture';
import { dataUrlOf } from './helpers/nested-placement-fixture';

const state = vi.hoisted(() => ({ store: null as unknown, authoring: [] as string[], probes: [] as string[] }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
function outcome(robot: RVRobotIK, world: Matrix4, calls: string[]): IkSolveOutcome {
  const id = robot.getAxisDrives()[0].node.userData.realvirtual.NodeId as string;
  calls.push(`${id}:${world.elements[12].toFixed(2)}`);
  const reachable = !id.startsWith('B-') || world.elements[12] < 2;
  const angles = [0, -30, 60, 20, 45, 10];
  return { reachable, angles: reachable ? angles : null, solutions: reachable ? [angles] : [],
    selectedIndex: reachable ? 0 : -1, tier: 'pro', solver: 'cobot', solveFrame: 'chain',
    refusal: reachable ? null : 'Outside smaller robot workspace', refusalCode: null, limitRejected: 0, limitRejectedAxes: [] };
}
vi.mock('../src/core/engine/rv-ik-authoring', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ik-authoring')>();
  return { ...actual, solveRobotToWorldPose: (robot: RVRobotIK, world: Matrix4) => outcome(robot, world, state.authoring),
    solveWorldPose: (robot: RVRobotIK, world: Matrix4) => outcome(robot, world, state.probes) };
});

let fixture: SocketCommandFixture | undefined;
const offs: Array<() => void> = [];
afterEach(() => {
  offs.splice(0).reverse().forEach(off => off());
  ikEditStore.clear(); setActiveEditTarget(null); fixture?.dispose(); fixture = undefined; state.store = null;
  state.authoring = []; state.probes = []; vi.restoreAllMocks(); resetProblemsForTests();
});
const ref = (address: string, componentType: string) => ({ type: 'ComponentReference', componentType, address });
function node(name: string, id: string, components: Record<string, unknown> = {}) {
  const n = new Object3D(); n.name = name; n.userData.realvirtual = components; setNodeId(n, id); return n;
}
async function robotBytes(prefix: string) {
  const root = new Group(); root.name = `Robot${prefix}`; setNodeId(root, `${prefix}-robot`);
  root.userData.realvirtual.RobotIK = { WristType: 'NonSpherical', Axis: Array.from({ length: 6 }, (_, i) => ref(`#${prefix}-axis-${i}`, 'Drive')) };
  root.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  root.add(node('Snap-ZP-robotmount', `${prefix}-mount`));
  const positions = [[0, 0, 0], [.1, 0, .615], [0, 0, .705], [0, 0, .135], [.755, 0, 0], [.085, 0, 0]];
  const directions = ['RotationZ', 'RotationY', 'RotationY', 'RotationX', 'RotationY', 'RotationX'];
  let parent: Object3D = root;
  for (let i = 0; i < 6; i++) {
    const axis = node(`Joint${i + 1}`, `${prefix}-axis-${i}`, { Drive: { Direction: directions[i] } });
    axis.position.fromArray(positions[i]).multiplyScalar(prefix === 'B' ? .5 : 1);
    parent.add(axis); parent = axis;
  }
  return objectToGlb(root);
}
async function boot() {
  const entry = (id: string, bytes: ArrayBuffer) => ({ id, documentId: id, name: id, category: 'custom' as const, glbUrl: dataUrlOf(bytes) });
  fixture = await socketCommandFixture(store => { state.store = store; }, [entry('reach-A', await robotBytes('A')), entry('reach-B', await robotBytes('B'))]);
  const w = fixture;
  const cell = new Group(); cell.name = 'Cell'; setNodeId(cell, 'cell');
  cell.add(node('Mount', 'mount', { AssetSocket: { Accepts: ['robotmount'], Flip: false }, AssetReference: { assetId: 'reach-A' } }));
  cell.add(node('OtherMount', 'other-mount', { AssetSocket: { Accepts: ['robotmount'], Flip: false }, AssetReference: { assetId: 'reach-A' } }));
  const near = node('Near', 'near', { IKTarget: { AxisPos: [0, -30, 60, 20, 45, 10] } });
  const far = node('Far', 'far', { IKTarget: { AxisPos: [0, -30, 60, 20, 45, 10], InterpolationToTarget: 'Linear' } }); far.position.x = 3;
  const other = node('Other', 'other', { IKTarget: { AxisPos: [0, -30, 60, 20, 45, 10] } });
  cell.add(near, far, other);
  for (const [id, mount, targets] of [['path', 'mount', ['near', 'far']], ['second-path', 'mount', ['near']], ['other-path', 'other-mount', ['other']]] as const) {
    cell.add(node(id, id, { IKPath: { RobotIK: ref(`${mount}#A-robot`, 'RobotIK'), Path: targets.map(t => ref(`#${t}`, 'IKTarget')) } }));
  }
  const base = await objectToGlb(cell);
  const doc = w.history(); await w.load(base, false);
  const path = (id = 'path') => w.registry().componentOn<RVIKPath>(w.registry().getNodeByAddress(id)!, 'IKPath')!;
  const cache = () => robotReachCacheFor(w.viewer());
  const idle = async () => {
    await vi.waitFor(() => {
      for (const id of ['path', 'second-path', 'other-path']) {
        expect(cache().read(path(id)).state).not.toBe('unknown');
        expect(cache().read(path(id)).state).not.toBe('stale');
        expect(cache().isChecking(path(id))).toBe(false);
      }
    }, { timeout: 20_000 });
  };
  await idle(); state.authoring = []; state.probes = [];
  const query = vi.spyOn(McpRobotTools.prototype, 'queryCheckPath');
  const swap = (id: 'A' | 'B') => w.run('layout.socketReplace', { socketAddress: '#mount', catalogId: `reach-${id}` });
  const light = () => {
    const robot = path().robot!, contentNode = robot.node;
    robotActivePaths(w.registry()).used(path());
    const ctx = { viewer: w.viewer(), node: contentNode, contentNode, nodeType: 'RobotIK', nodePath: w.registry().getPathForNode(contentNode)!,
      pointer: { x: 0, y: 0 }, mesh: contentNode, hitPoint: null } as HoverMenuContext;
    return hoverMenuFor(w.viewer()).applicable(ctx).find(e => e.id.endsWith(':reachability'));
  };
  const settledState = async (expected: 'ok' | 'error') => {
    await vi.waitFor(() => { expect(cache().read(path()).state).toBe(expected); expect(cache().isChecking(path())).toBe(false); }, { timeout: 20_000 });
  };
  return { w, doc, base, path, cache, swap, idle, query, light, settledState };
}

describe('automatic reachability after socket robot arrivals', () => {
  it('turns red after A → smaller B, selects the first unreachable target, and returns green on A', async () => {
    const f = await boot();
    expect(f.cache().read(f.path()).state).toBe('ok');
    const execute = vi.spyOn(commandRegistry, 'execute');
    expect(await f.swap('B')).toMatchObject({ ok: true });
    const target = f.path().targets[1];
    ikEditStore.setActive({ ...pointValues(target), path: f.w.registry().getPathForNode(target.node)!, name: target.node.name,
      reachable: true, solutionCount: 0, solutionIndex: -1, poseMm: [3000, 0, 0], poseDeg: [0, 0, 0] }, {
      setProp() {}, setPose() {}, align() {}, addPoint() {}, deleteTarget() {}, cycleSolution() {}, previewSolution() {}, close() {},
    });
    const opCount = f.doc.opCount, saved = new Uint8Array(await f.w.save(f.base));
    await f.settledState('error');
    expect(f.light()).toMatchObject({ displayState: 'error', command: { id: 'ik.path.selectFirstProblem' } });
    expect(f.cache().read(f.path())).toMatchObject({ firstProblem: 1, reason: 'unreachable' });
    expect(ikEditStore.getSnapshot()?.reachable).toBe(false);
    expect(f.query).toHaveBeenCalledTimes(2); // both paths of this socket, no other occurrence
    expect(execute.mock.calls.filter(([id]) => id === 'ik.path.check')).toHaveLength(2);
    expect(f.doc.opCount).toBe(opCount); expect(new Uint8Array(await f.w.save(f.base))).toEqual(saved);
    // D31 (2685): the preferred start and the unreachable target each trigger
    // a Cobot cold retry within the existing swap transaction.
    expect(state.authoring).toEqual([
      'B-axis-0:0.00', 'B-axis-0:0.00',
      'B-axis-0:3.00', 'B-axis-0:3.00',
    ]);
    expect(state.probes).toHaveLength(2); // one diagnostic per distinct target, no LIN prediction
    expect(await commandRegistry.execute('ik.path.selectFirstProblem', { pathPath: f.w.registry().getPathForNode(f.path().node)! }, { viewer: f.w.viewer(), origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { selected: true, targetPath: f.w.registry().getPathForNode(f.w.registry().getNodeByAddress('far')!) } });
    expect(f.w.viewer().selectionManager.getSnapshot().primaryNode).toBe(f.w.registry().getNodeByAddress('far'));
    expect(await f.swap('A')).toMatchObject({ ok: true });
    await f.settledState('ok'); expect(f.light()).toMatchObject({ displayState: 'ok' });
  }, 180_000);

  it('refreshes after real undo/redo and saved reload without adding history or duplicate checks', async () => {
    const f = await boot(); expect(await f.swap('B')).toMatchObject({ ok: true }); await f.settledState('error');
    const swapped = await f.w.save(f.base);
    state.probes = []; f.query.mockClear();
    await f.doc.undo(); const undone = f.doc.opCount;
    await f.settledState('ok'); expect(f.doc.opCount).toBe(undone); expect(state.probes).toHaveLength(2);
    state.probes = []; f.query.mockClear();
    await f.doc.redo(); const redone = f.doc.opCount;
    await f.settledState('error'); expect(f.doc.opCount).toBe(redone); expect(f.query).toHaveBeenCalledTimes(2); expect(state.probes).toHaveLength(2);
    const authored = state.authoring.length;
    state.probes = []; f.query.mockClear();
    const reloadedDoc = f.w.history(); await f.w.load(swapped, false); await f.idle();
    expect(f.cache().read(f.path()).state).toBe('error'); expect(reloadedDoc.opCount).toBe(0); expect(state.authoring).toHaveLength(authored);
    expect(f.query).toHaveBeenCalledTimes(3); // both socket instances arrive on reload
  }, 180_000);

  it('coalesces duplicate placement/completion events and releases pending work on clear', async () => {
    const f = await boot(); expect(await f.swap('B')).toMatchObject({ ok: true }); await f.settledState('error');
    // Both paths share the arrival's diagnostic turn, even when the first query
    // is slow enough for a timer/poll to become due before the second query.
    expect(f.query).toHaveBeenCalledTimes(2);
    expect(f.cache().read(f.path('second-path')).state).toBe('ok');
    expect(f.cache().isChecking(f.path('second-path'))).toBe(false);
    const count = state.probes.length, queries = f.query.mock.calls.length;
    const root = f.w.registry().getNodeByAddress('mount')!;
    f.w.viewer().emit('layout-content-added', { root });
    f.w.viewer().emit('socket-swap-completed', { socketAddress: '#mount', oldRef: null, newRef: { assetId: 'reach-B' } });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(state.probes).toHaveLength(count); expect(f.query).toHaveBeenCalledTimes(queries);
    f.w.viewer().emit('layout-content-added', { root });
    f.w.viewer().emit('model-cleared', undefined);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(f.query).toHaveBeenCalledTimes(queries); expect(f.cache().size).toBe(0);
  }, 180_000);

  it('does not check speculative B in a failing transaction and refreshes restored A after rollback', async () => {
    const f = await boot(), before = new Uint8Array(await f.w.save(f.base));
    offs.push(registerSwapRebinder('reachability-rollback-test', {
      preflight() {}, prepare() {}, async apply() {
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(f.doc.busy).toBe(true); expect(state.probes).toHaveLength(0); expect(f.query).not.toHaveBeenCalled();
        throw new Error('fail after materialisation');
      },
    }));
    expect(await f.swap('B')).toMatchObject({ ok: false });
    await f.settledState('ok'); expect(f.doc.opCount).toBe(0);
    expect(new Uint8Array(await f.w.save(f.base))).toEqual(before);
    expect(state.probes).toHaveLength(2); expect(state.probes.every(id => id.startsWith('A-'))).toBe(true);
  }, 180_000);

  it('cancels a queued arrival and unsubscribes on feature deactivation', async () => {
    const f = await boot(), queries = f.query.mock.calls.length;
    const root = f.w.registry().getNodeByAddress('mount')!;
    f.w.viewer().emit('layout-content-added', { root });
    const runtime = f.w.viewer().getPlugin('robot-motion-runtime')!;
    runtime.onDeactivate?.(f.w.viewer());
    f.w.viewer().emit('socket-swap-completed', { socketAddress: '#mount', oldRef: null, newRef: { assetId: 'reach-B' } });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(f.query).toHaveBeenCalledTimes(queries); expect(f.cache().size).toBe(0);
  }, 180_000);
});
