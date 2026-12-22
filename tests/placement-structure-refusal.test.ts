// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { group } from './fixtures/bake-fixture';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { makeAddNodeOp } from '../src/core/hmi/scene/rv-scene-node-ops';
import { refuseAddInPlacedContent } from '../src/core/engine/rv-placed-content';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { McpRobotTools, ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { addressedRobotBytes, addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, makeOuter, referenceNode, type Booted } from './helpers/nested-placement-fixture';
import { executeValue } from './helpers/execute-value';

const state = vi.hoisted(() => ({ store: null as SceneStore | null }));
// importOriginal deadlocks here: singleton -> scene-document-view -> edit-target
// imports this same, still-pending mock before any test can be collected.
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => state.store,
}));

let booted: Booted | null = null;
afterEach(() => {
  state.store?.dispose();
  state.store = null;
  booted?.h.dispose();
  booted = null;
  vi.restoreAllMocks();
});

async function load(bytes: ArrayBuffer): Promise<Booted> {
  booted = await bootRealLoaderViewer();
  await booted.h.viewer.loadModel('structure-refusal.glb', { data: bytes });
  await booted.h.viewer.whenSceneReady();
  state.store = new SceneStore(booted.h.viewer);
  ensureIkCommandsRegistered();
  return booted;
}

function sceneSnapshot(h: Booted['h']): string {
  const nodes: unknown[] = [];
  h.viewer.currentModelRoot!.traverse(node => nodes.push({
    uuid: node.uuid, parent: node.parent?.uuid, name: node.name,
    position: node.position.toArray(), quaternion: node.quaternion.toArray(), scale: node.scale.toArray(),
    components: node.userData.realvirtual,
  }));
  return JSON.stringify(nodes);
}

describe('plan-2305 B16 — refuse structure in placed content before an op', () => {
  it('ik.path.create refuses an explicit empty socket parent through UI and MCP before any op', async () => {
    const tree = addressedRobotTree(), socket = group('Socket');
    socket.userData.realvirtual = { AssetSocket: {} }; tree.add(socket);
    const { h } = await load(await objectToGlb(tree));
    const registry = h.viewer.registry!;
    const robotPath = registry.getPathForNode(registry.getAll<RVRobotIK>('RobotIK')[0].instance.node)!;
    const liveSocket = h.viewer.currentModelRoot!.getObjectByName('Socket')!;
    const parentPath = registry.getPathForNode(liveSocket)!;
    const reason = `Cannot add a child under AssetSocket "${parentPath}"; the socket node must be a leaf.`;
    const before = sceneSnapshot(h), documentBefore = state.store!.getSnapshot();
    const apply = vi.spyOn(state.store!, 'applyOp');
    const create = vi.spyOn(h.viewer, 'createComponentNode');
    const args = { robotPath, parentPath, name: 'Path' };
    expect(commandRegistry.enabled('ik.path.create', args, h.viewer)).toEqual({ reason });
    expect(await commandRegistry.execute('ik.path.create', args, { viewer: h.viewer, origin: 'ui' }))
      .toMatchObject({ ok: false, reason });
    expect(JSON.parse(await executeValue(h.viewer, 'ik.path.create', args))).toMatchObject({ error: reason });
    expect(JSON.parse(await new McpRobotTools(() => h.viewer).createPath(robotPath, 'Path', false, 1, parentPath)))
      .toMatchObject({ error: reason });
    expect(apply).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    expect(state.store!.document.ops).toEqual([]); expect(state.store!.document.canUndo()).toBe(false);
    expect(state.store!.getSnapshot()).toEqual(documentBefore); expect(sceneSnapshot(h)).toBe(before);
  });

  it.each([
    { planner: true, nested: false },
    { planner: false, nested: false },
    { planner: true, nested: true },
  ])('explicit insertion into placed content stays refused ($planner / nested $nested)', async ({ planner, nested }) => {
    let url = dataUrlOf(await addressedRobotBytes());
    if (nested) {
      // Keep an actual outer asset (frame mesh + nested placement), using the
      // established nested-placement fixture rather than a sole reference wrapper.
      const outer = makeOuter('Outer', [{
        name: 'InnerRobot', id: 'nid-inner-robot', url, planner: true, pos: [0, 0, 0], assetId: 'cat:robot',
      }]);
      url = dataUrlOf(await objectToGlb(outer));
    }
    const layout = group('Layout');
    layout.add(referenceNode('RobotPlacement', 'nid-robot-placement', url, planner, [10, 0, 0], 'cat:outer'));
    const bytes = await objectToGlb(layout);
    const bytesBefore = bytes.slice(0);
    const { h } = await load(bytes);
    // The existing placement fixture exercises the real loader, ModelCache
    // and PlacementInstancer, including their destructive baked instances.
    expect(h.viewer.bakeRegistry.stats().instances).toBe(nested ? 2 : 1);
    const registry = h.viewer.registry!;
    const robots = registry.getAll<RVRobotIK>('RobotIK');
    expect(robots).toHaveLength(1);
    const robot = robots[0].instance;
    const robotPath = registry.getPathForNode(robot.node)!;
    const placement = h.viewer.currentModelRoot!.getObjectByName('RobotPlacement');
    expect(placement).toBeDefined();
    const ownerPath = registry.getPathForNode(placement!)!;
    expect(ownerPath).toBeTruthy();
    if (nested) {
      const inner = placement!.getObjectByName('InnerRobot');
      expect(inner).toBeDefined();
      expect(registry.isReferenceNode(inner!)).toBe(true);
      expect(h.viewer.bakeRegistry.instanceOf(inner!)).not.toBeNull();
    }
    const reason = `Cannot add nodes inside placed content (${ownerPath}). Create it in the project instead.`;
    const store = state.store!;
    const before = sceneSnapshot(h);
    const documentBefore = store.getSnapshot();
    const apply = vi.spyOn(store, 'applyOp');
    const transaction = vi.spyOn(store, 'withTransaction');
    const create = vi.spyOn(h.viewer, 'createComponentNode');
    const tools = new McpRobotTools(() => h.viewer);

    expect(commandRegistry.enabled('ik.path.create', { robotPath, parentPath: robotPath }, h.viewer)).toEqual({ reason });
    const ui = await commandRegistry.execute('ik.path.create', { robotPath, parentPath: robotPath }, { origin: 'ui', viewer: h.viewer });
    expect(ui).toMatchObject({ ok: false, reason });
    expect(JSON.parse(await executeValue(h.viewer, 'ik.path.create', { robotPath, parentPath: robotPath }))).toMatchObject({ error: reason });
    expect(JSON.parse(await tools.createPath(robotPath, undefined, undefined, undefined, robotPath))).toMatchObject({ error: reason });

    const paths = robot.getPaths();
    expect(paths).toHaveLength(1);
    const pathPath = registry.getPathForNode(paths[0].node)!;
    expect(commandRegistry.enabled('ik.target.add', { pathPath }, h.viewer)).toEqual({ reason });
    expect(JSON.parse(await executeValue(h.viewer, 'ik.target.add', { pathPath }))).toMatchObject({ error: reason });
    expect(JSON.parse(await tools.addTarget(pathPath))).toMatchObject({ error: reason });
    expect(refuseAddInPlacedContent(registry, pathPath)).toBe(reason);
    expect(refuseAddInPlacedContent(registry, `${pathPath}/PlannedParent`)).toBe(reason);

    expect(apply).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(store.document.ops).toEqual([]);
    expect(store.getSnapshot()).toEqual(documentBefore);
    expect(sceneSnapshot(h)).toBe(before);
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array(bytesBefore));
  });

  it('the same command still creates one undoable path in the main model', async () => {
    const { h } = await load(await addressedRobotBytes());
    const registry = h.viewer.registry!;
    const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
    const robotPath = registry.getPathForNode(robot.node)!;
    expect(commandRegistry.enabled('ik.path.create', { robotPath }, h.viewer)).toBe(true);
    const answer = JSON.parse(await executeValue(h.viewer, 'ik.path.create', { robotPath, name: 'ProjectPath' }));
    expect(answer).toMatchObject({ ok: true, path: `${robotPath}/ProjectPath`, persistence: 'scene' });
    expect(registry.getNode(answer.path)).not.toBeNull();
    expect(robot.getPaths()).toHaveLength(2);
    expect(state.store!.document.ops).toHaveLength(1);
  });

  it('the shared addNode factory refuses a generic child of a placement root', async () => {
    const layout = group('Layout');
    layout.add(referenceNode('RobotPlacement', 'nid-robot-placement', dataUrlOf(await addressedRobotBytes()), true, [0, 0, 0]));
    const { h } = await load(await objectToGlb(layout));
    const registry = h.viewer.registry!;
    const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
    const parentPath = registry.getPathForNode(robot.node)!;
    const spec = {
      parentPath, name: 'GenericNode', position: [0, 0, 0] as [number, number, number],
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      scale: [1, 1, 1] as [number, number, number], components: {},
    };
    const reason = refuseAddInPlacedContent(registry, parentPath)!;
    expect(() => makeAddNodeOp(registry, spec)).toThrow(reason);
    // A direct document caller gets the same floor guard before execution.
    await expect(state.store!.document.applyOp({
      id: 'direct-add', ts: 1, schemaV: 1, kind: 'addNode', nodePath: `${parentPath}/GenericNode`, spec,
    })).rejects.toThrow(reason);
    expect(state.store!.document.ops).toEqual([]);
    expect(registry.getNode(`${parentPath}/GenericNode`)).toBeNull();
  });
});
