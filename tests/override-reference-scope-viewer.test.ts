// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getAssetOverrides, setAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVDrive } from '../src/core/engine/rv-drive';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { carriedRootKeysOf } from '../src/core/engine/rv-bake-registry';
import type { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, tick, toArrayBuffer, type Booted } from './helpers/nested-placement-fixture';
import { openEditorDocumentBytes, type EditorDocumentHarness } from './helpers/editor-document-harness';

const AXIS = 'nid-addressed-axis-1';
const ref = (id: string) => ({ type: 'ComponentReference', address: `#${id}`, componentType: 'PLCOutputFloat' });
let booted: Booted | null = null;
let editor: EditorDocumentHarness | null = null;
afterEach(() => { editor?.dispose(); editor = null; booted?.h.dispose(); booted = null; resetProblemsForTests(); });

function signal(name: string, id: string, generated = false): Object3D {
  const node = new Object3D(); node.name = name; setNodeId(node, id);
  node.userData.realvirtual.PLCOutputFloat = { Name: name, Status: { Value: 0 }, ...(generated ? { Generated: true } : {}) };
  return node;
}

async function cellBytes(routed: boolean, overrides = true): Promise<ArrayBuffer> {
  const robot = addressedRobotTree();
  robot.remove(robot.getObjectByName('ExistingPath')!);
  robot.getObjectByName('A1')!.userData.realvirtual.Drive_FollowPosition = { Scale: 1, Offset: 0 };
  let url = dataUrlOf(await exportAssetGlb(robot, robot.name));
  let address = `#${AXIS}`;
  if (routed) {
    const assembly = new Group(); assembly.name = 'Assembly';
    assembly.add(signal('InnerJ1', 'inner-signal', true));
    const nested = referenceNode('NestedRobot', 'nested', url, true, [0, 0, 0], 'synthetic-robot');
    setAssetOverrides(nested, { byAddress: { [address]: { Drive_FollowPosition: { Position: ref('inner-signal') } } } });
    assembly.add(nested); url = dataUrlOf(await objectToGlb(assembly)); address = `nested#${AXIS}`;
  }
  const cell = new Group(); cell.name = 'Cell';
  cell.add(signal('CellJ1A', 'cell-a'), signal('CellJ1B', 'cell-b'));
  for (const [i, id] of ['a', 'b'].entries()) {
    const placement = referenceNode(`Robot_${id}`, `robot-${id}`, url, true, [i * 3, 0, 0], routed ? 'synthetic-assembly' : 'synthetic-robot');
    if (overrides) setAssetOverrides(placement, { byAddress: { [address]: { Drive_FollowPosition: { Position: ref(`cell-${id}`) } } } });
    cell.add(placement);
  }
  return objectToGlb(cell);
}

async function load(bytes: ArrayBuffer | Uint8Array) {
  booted?.h.dispose(); booted = await bootRealLoaderViewer();
  await booted.h.viewer.loadModel('cell.glb', { data: toArrayBuffer(bytes).slice(0) });
  await booted.h.viewer.whenSceneReady(); return booted.h.viewer;
}

function assertBinding(routed: boolean, id: string, value: number) {
  const viewer = booted!.h.viewer, registry = viewer.registry!;
  const axis = registry.getNodeByAddress(AXIS, `robot-${id}${routed ? '/nested' : ''}`)!;
  expect(axis).not.toBeNull();
  const followed = registry.componentOn<RVDriveFollowPosition>(axis, 'Drive_FollowPosition')!;
  const target = registry.getNodeByAddress(`cell-${id}`);
  expect(target).not.toBeNull();
  const path = registry.getPathForNode(target!)!;
  expect(path).toBeTypeOf('string');
  expect(followed.Position).toBe(path);
  createSignalWriter(viewer.signalStore!, 'interface:scope-test', 'interface').set(`CellJ1${id.toUpperCase()}`, value);
  expect(viewer.signalStore!.getFloatByPath(path)).toBe(value);
  tick(booted!.h, 2);
  expect(registry.componentOn<RVDrive>(axis, 'Drive')!.currentPosition).toBeCloseTo(value, 6);
}

describe('override references through real loading, baking and placements', () => {
  // 30 s (about 3x the slowest isolated run), not the 15 s default: real loading, baking and placements: 2.9-4.4 s isolated; a loaded browser shard (4 workers) ran it past 15 s (2729 Z16 / nightly 15.12.).
  it.each([false, true])('carried RobotIK Axis references keep outer override precedence (routed=%s)', { timeout: 30_000 }, async routed => {
    // Use the existing browser fixture/exporter, with the RobotIK on the asset
    // root so the real bake must carry it to the placement node.
    const document = addressedRobotTree();
    const robotRoot = document.children[0];
    robotRoot.remove(robotRoot.getObjectByName('ExistingPath')!);
    const robotUrl = dataUrlOf(await exportAssetGlb(robotRoot, robotRoot.name));
    const axes = Array.from({ length: 6 }, (_, i) => `nid-addressed-axis-${i + 1}`);
    const axisRefs = axes.map(id => ({ type: 'ComponentReference', componentType: 'Drive', address: `#${id}` }));
    const addAxes = (parent: Group) => {
      for (const [i, id] of axes.entries()) {
        const node = new Object3D(); node.name = `OverrideAxis${i}`; setNodeId(node, id);
        node.userData.realvirtual.Drive = { Direction: 'RotationZ' }; parent.add(node);
      }
    };
    let url = robotUrl, address = '#nid-addressed-robot';
    if (routed) {
      const assembly = new Group(); assembly.name = 'Assembly'; addAxes(assembly);
      const nested = referenceNode('NestedRobot', 'nested', robotUrl, true, [0, 0, 0], 'carried-robot');
      setAssetOverrides(nested, { byAddress: { [address]: { RobotIK: { Axis: axisRefs } } } });
      assembly.add(nested); url = dataUrlOf(await objectToGlb(assembly)); address = `nested${address}`;
    }
    const cell = new Group(); cell.name = 'Cell'; addAxes(cell);
    const placement = referenceNode('RobotPlacement', 'robot', url, true, [0, 0, 0], routed ? 'carried-assembly' : 'carried-robot');
    setAssetOverrides(placement, { byAddress: { [address]: { RobotIK: { Axis: axisRefs } } } }); cell.add(placement);
    const viewer = await load(await objectToGlb(cell)), registry = viewer.registry!;
    const rig = registry.componentOn<RVRobotIK>(registry.getNodeByAddress(routed ? 'nested' : 'robot', routed ? 'robot' : '')!, 'RobotIK')!;
    expect(rig).not.toBeNull(); expect(carriedRootKeysOf(rig.node)).toContain('RobotIK');
    // Unchanged expectation: an override's storing document wins over BOTH
    // carried content and a nested override, even with identical inner ids.
    expect(rig.getAxisDrives()).toHaveLength(6);
    rig.getAxisDrives().forEach((drive, i) => expect(drive.node).toBe(registry.getNodeByAddress(axes[i], '')));
    rig.reapplyConfig();
    rig.getAxisDrives().forEach((drive, i) => expect(drive.node).toBe(registry.getNodeByAddress(axes[i], '')));
  });

  it.each([false, true])('two robot occurrences follow different cell signals across save/reload (routed=%s)', async routed => {
    const bytes = await cellBytes(routed);
    const original = new Uint8Array(bytes.slice(0));
    const viewer = await load(bytes);
    assertBinding(routed, 'a', 17); assertBinding(routed, 'b', -29);
    const registry = viewer.registry!;
    const owner = registry.getNodeByAddress('robot-a')!;
    const stored = JSON.stringify(getAssetOverrides(owner));
    const axis = registry.getNodeByAddress(AXIS, `robot-a${routed ? '/nested' : ''}`)!;
    const op = { id: 'scope-save', ts: Date.now(), schemaV: 1, kind: 'setField',
      nodePath: registry.getPathForNode(axis)!, componentType: 'Drive_FollowPosition', fieldName: 'Position',
      value: ref('cell-a'), prev: ref('cell-a') } as RvOp;
    const saved = await bakeIntoGlb(bytes.slice(0), materialise([op]), makeRegistryBakeResolver(registry), {
      expectedNames: registry.getGltfNodeNames(),
    });
    expect(new Uint8Array(bytes)).toEqual(original);
    expect(JSON.stringify(getAssetOverrides(owner))).toBe(stored);
    const json = JSON.stringify(parseGlbChunks(saved.glb).json);
    expect(json).toContain('"address":"#cell-a"');
    expect(json).not.toMatch(/ReferenceResolutionContext|"context"|_rvReferenceContext/);
    await load(saved.glb);
    assertBinding(routed, 'a', 51); assertBinding(routed, 'b', -42);
    expect(getProblems().filter(p => /duplicate-signal-name|signal-name-collision|reference-unresolved/.test(p.code))).toEqual([]);
  });

  it('an inner override reads its assembly document when there is no outer override', async () => {
    const viewer = await load(await cellBytes(true, false));
    const registry = viewer.registry!;
    const writer = createSignalWriter(viewer.signalStore!, 'interface:inner-scope-test', 'interface');
    const names = new Set<string>();
    for (const [i, id] of ['a', 'b'].entries()) {
      const axis = registry.getNodeByAddress(AXIS, `robot-${id}/nested`)!;
      const target = registry.getNodeByAddress('inner-signal', `robot-${id}`)!;
      expect(target).not.toBeNull();
      const path = registry.getPathForNode(target)!;
      expect(path).toBeTypeOf('string');
      expect(registry.componentOn<RVDriveFollowPosition>(axis, 'Drive_FollowPosition')!.Position).toBe(path);
      names.add(viewer.signalStore!.nameForPath(path)!);
      writer.setByPath(path, 23 + i); tick(booted!.h, 2);
      expect(registry.componentOn<RVDrive>(axis, 'Drive')!.currentPosition).toBeCloseTo(23 + i, 6);
    }
    expect(names.size).toBe(2);
  });

  it('a placed-content field edit, undo/redo and revert retain the reference context', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(true, false), { mode: 'deferred' });
    const registry = editor.viewer.registry!;
    const axis = registry.getNodeByAddress(AXIS, 'robot-a/nested')!;
    const path = editor.pathOf(axis);
    const field = () => axis.userData.realvirtual.Drive_FollowPosition.Position;
    const resolved = () => registry.componentOn<RVDriveFollowPosition>(axis, 'Drive_FollowPosition')!.Position;
    const targetPath = registry.getPathForNode(registry.getNodeByAddress('cell-a')!)!;
    const innerPath = registry.getPathForNode(registry.getNodeByAddress('inner-signal', 'robot-a')!)!;
    const previous = field();
    expect(targetPath).toBeTypeOf('string'); expect(innerPath).toBeTypeOf('string');
    expect(resolved()).toBe(innerPath);
    await editor.doc.setFieldAwaited(path, 'Drive_FollowPosition', 'Position', {
      type: 'ComponentReference', componentType: 'PLCOutputFloat', path: targetPath,
    }, previous);
    expect(field()).toEqual(ref('cell-a')); expect(resolved()).toBe(targetPath);
    expect(getAssetOverrides(registry.getNodeByAddress('robot-a')!)?.byAddress[`nested#${AXIS}`]?.Drive_FollowPosition?.Position).toEqual(ref('cell-a'));
    await editor.doc.undo(); expect(resolved()).toBe(innerPath);
    await editor.doc.redo(); expect(field()).toEqual(ref('cell-a')); expect(resolved()).toBe(targetPath);
    editor.doc.unsetField(path, 'Drive_FollowPosition', 'Position', field());
    await editor.doc.whenIdle(); expect(resolved()).toBe(innerPath);
    await editor.doc.undo(); expect(resolved()).toBe(targetPath);
    await editor.doc.redo(); expect(resolved()).toBe(innerPath);
  });
});
