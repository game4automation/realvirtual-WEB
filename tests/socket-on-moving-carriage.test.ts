// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box3, Mesh, Vector3, type Object3D } from 'three';
import { RV_BAKE_CHUNK_KEY } from '../src/core/engine/rv-bake-registry';
import { getAssetOverrides, getAssetReference } from '../src/core/engine/rv-asset-reference';
import { getNodeId } from '../src/core/engine/rv-node-id';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection, directionToGltfAxis } from '../src/core/engine/rv-coordinate-utils';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { resetCodeConsent, scriptOriginConsentKey, setCodeConsent } from '../src/core/project/rv-code-consent';
import { classifyCommandOutcome } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import type { SnapPointPlugin } from '../src/plugins/snap-point';
import { AXIS, carriageName, mountAddress, mountId, mountName,
  movingCarriageFixture, type MovingCarriageFixture } from './helpers/moving-carriage-fixture';

let w: MovingCarriageFixture | null = null;
// layout.socketReplace is the development feature 'socket.replace' (plan-2527, plan-2410 P5):
// opt in like socketCommandFixture does, keeping whatever gates the build already releases.
beforeEach(() => {
  const released = (globalThis as typeof globalThis & { __RV_RELEASED_GATES__?: readonly string[] }).__RV_RELEASED_GATES__ ?? [];
  vi.stubGlobal('__RV_RELEASED_GATES__', [...new Set([...released, 'socket.replace'])]);
});
afterEach(() => { w?.dispose(); w = null; resetCodeConsent(); resetProblemsForTests(); vi.unstubAllGlobals(); });
async function boot(legacy = false) { w = await movingCarriageFixture(legacy); return w; }

function drive(f: MovingCarriageFixture, n: number): RVDrive {
  const path = f.viewer.registry!.getPathForNode(f.driveNode(n))!;
  const found = f.viewer.registry!.getComponentsAt(path).find(([type]) => type === 'Drive')?.[1];
  expect(found, `missing live Drive on carriage ${n}`).toBeTruthy();
  return found as RVDrive;
}

/** Measure render chunk GEOMETRY in world space, not socket/node positions.
 * The real viewer's loader and PlacementInstancer always prepareAndBake. */
function renderedBounds(f: MovingCarriageFixture, n: number): Box3 {
  const socket = f.socket(n), bounds = new Box3();
  f.viewer.currentModelRoot!.updateMatrixWorld(true);
  let chunks = 0;
  socket.traverse(node => {
    if (!(node instanceof Mesh)) return;
    expect(node.userData[RV_BAKE_CHUNK_KEY]).toBe(true);
    expect(node.visible).toBe(true);
    expect(ancestors(node)).toContain(f.driveNode(n));
    node.geometry.computeBoundingBox();
    bounds.union(node.geometry.boundingBox!.clone().applyMatrix4(node.matrixWorld));
    chunks++;
  });
  expect(chunks, 'the robot must have baked render geometry').toBeGreaterThan(0);
  expect(bounds.isEmpty()).toBe(false);
  return bounds;
}
function ancestors(node: Object3D): Object3D[] {
  const out: Object3D[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) out.push(parent);
  return out;
}
function sameBounds(actual: Box3, expected: Box3) {
  expect(actual.min.distanceTo(expected.min)).toBeLessThan(.0001);
  expect(actual.max.distanceTo(expected.max)).toBeLessThan(.0001);
}
async function list(f: MovingCarriageFixture) {
  const result = await f.run('layout.snapList', { id: AXIS });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.value as { freeSnaps: Array<{ snapName: string }>; occupiedCount: number };
}
function overrides(f: MovingCarriageFixture) { return structuredClone(getAssetOverrides(f.root())!.byAddress); }

/** Capture each rebuild independently, including rebuilds after a document reload. */
function keepReference(f: MovingCarriageFixture) {
  const parent = f.root().parent, registry = f.viewer.registry!;
  const path = registry.getPathForNode(f.root())!, source = registry.getGltfLocation(path)!;
  expect(source).toBeTruthy();
  return () => {
    expect(f.root().parent).toBe(parent);
    expect(registry.getPathForNode(f.root())).toBe(path);
    expect(registry.getGltfLocation(path)).toEqual(source);
    expect(registry.getNodeAtGltfIndex(source.index, source.sourceKey)).toBe(f.root());
  };
}

describe('a socket robot rides its generated carriage through the baked hierarchy', () => {
  it('attaches by name under the Drive; rendered chunks move within 0.1 mm, the other carriage stays, reset restores home', async () => {
    const f = await boot();
    expect(await f.attach(1)).toMatchObject({ ok: true });
    expect(await f.attach(2)).toMatchObject({ ok: true });
    expect(await list(f)).toEqual(expect.objectContaining({ occupiedCount: 2, freeSnaps: [] }));
    for (const n of [1, 2]) {
      const socket = f.socket(n);
      expect(socket.parent).toBe(f.driveNode(n));
      expect(socket.parent!.name).toBe(carriageName(n));
      expect(ancestors(socket).some(node => node.name === '_Generated')).toBe(true);
      // The existing socket is the nested root; no top-level robot record is created.
      expect(f.viewer.placements.instanceOf(socket)?.root).toBe(socket);
      expect(socket.userData._layoutNestedOf).toBe(AXIS);
      expect(socket.userData._layoutId).toBeUndefined();
      expect(f.viewer.getPlugin<SnapPointPlugin>('snap-point')!.getRegistry()!.getById(socket.uuid)?.ownerRoot).toBe(f.root());
      for (const scale of socket.getWorldScale(new Vector3()).toArray()) expect(scale).toBeCloseTo(1, 6);
    }
    const home = [renderedBounds(f, 1), renderedBounds(f, 2)];
    const root = f.socket(1), parent = root.parent, pose = root.matrix.toArray();
    const savedRelations = overrides(f), ops = f.store.document.opCount;
    drive(f, 1).applySyncData(740);
    // Drive positions are mm; LinearX maps to glTF -X through the shared table.
    sameBounds(renderedBounds(f, 1), home[0].clone().translate(directionToGltfAxis(DriveDirection.LinearX).multiplyScalar(740 / 1000)));
    sameBounds(renderedBounds(f, 2), home[1]);
    expect(root.parent).toBe(parent); expect(root.matrix.toArray()).toEqual(pose);
    expect(overrides(f)).toEqual(savedRelations); expect(f.store.document.opCount).toBe(ops);
    f.viewer.resetSimulation();
    sameBounds(renderedBounds(f, 1), home[0]); sameBounds(renderedBounds(f, 2), home[1]);
  });

  it('attach and detach each undo/redo in one step; a real save/reload preserves both nested robots and their motion', async () => {
    const f = await boot(), doc = f.store.document;
    expect(await f.attach(1)).toMatchObject({ ok: true }); expect(doc.opCount).toBe(1);
    await f.store.undo(); expect(doc.canUndo()).toBe(false);
    expect(getAssetReference(f.socket(1))).toBeNull();
    expect(f.viewer.placements.instanceOf(f.socket(1))).toBeNull();
    await f.store.redo(); expect(doc.canRedo()).toBe(false);
    expect(getAssetReference(f.socket(1))?.assetId).toBe('robot');
    expect(await f.attach(2)).toMatchObject({ ok: true });
    const before = [renderedBounds(f, 1), renderedBounds(f, 2)], values = overrides(f);
    expect(await f.store.save()).toBe('saved'); expect(f.saved().length).toBeGreaterThan(0);
    await f.reload();
    expect(overrides(f)).toEqual(values);
    sameBounds(renderedBounds(f, 1), before[0]); sameBounds(renderedBounds(f, 2), before[1]);
    drive(f, 1).applySyncData(123);
    sameBounds(renderedBounds(f, 1), before[0].clone().translate(directionToGltfAxis(DriveDirection.LinearX).multiplyScalar(123 / 1000)));
    sameBounds(renderedBounds(f, 2), before[1]); f.viewer.resetSimulation();
    const count = f.store.document.opCount;
    expect(await f.run('layout.detach', { targetId: AXIS, socketAddress: mountAddress(1) })).toMatchObject({ ok: true });
    expect(f.store.document.opCount).toBe(count + 1);
    expect(getAssetReference(f.socket(1))).toBeNull();
    expect(await list(f)).toMatchObject({ occupiedCount: 1, freeSnaps: [{ snapName: mountName(1) }] });
    const snaps = f.viewer.getPlugin<SnapPointPlugin>('snap-point')!.getRegistry()!;
    expect(snaps.getByOwnerRoot(f.socket(1))).toEqual([]);
    expect(snaps.getById(f.socket(1).uuid)?.ownerRoot).toBe(f.root());
    await f.store.undo(); expect(getAssetReference(f.socket(1))?.assetId).toBe('robot');
    sameBounds(renderedBounds(f, 1), before[0]);
    await f.store.redo(); expect(getAssetReference(f.socket(1))).toBeNull();
    expect(f.viewer.placements.instanceOf(f.socket(1))).toBeNull();
  });

  it('reports socket occupancy from its value and never infers it from a coincident legacy placement', async () => {
    const f = await boot(true);
    expect(getProblems().some(p => p.code === 'placement-frame-scaled')).toBe(true);
    expect(await list(f)).toMatchObject({ occupiedCount: 0 });
    expect((await list(f)).freeSnaps.map(s => s.snapName).sort()).toEqual([mountName(1), mountName(2)].sort());
    const legacy = f.planner.getPlacedRootById('fixture-legacy')!;
    expect(legacy.getWorldPosition(new Vector3()).distanceTo(f.socket(1).getWorldPosition(new Vector3()))).toBeLessThan(.0001);
    const pose = legacy.matrix.toArray();
    expect(getAssetReference(f.socket(1))).toBeNull();
    expect(await f.attach(1)).toMatchObject({ ok: true });
    expect(await list(f)).toMatchObject({ occupiedCount: 1, freeSnaps: [{ snapName: mountName(2) }] });
    expect(legacy.matrix.toArray()).toEqual(pose);
  });

  it('socketReplace admits a rigid target, keeps the carriage parent, and undo/redo restores the socket value', async () => {
    const f = await boot(); expect(await f.attach(1)).toMatchObject({ ok: true });
    const parent = f.socket(1).parent, before = renderedBounds(f, 1), count = f.store.document.opCount;
    expect(await f.run('layout.socketReplace', { socketAddress: mountAddress(1), catalogId: 'robot-replacement' })).toMatchObject({ ok: true });
    expect(f.store.document.opCount).toBe(count + 1); expect(f.socket(1).parent).toBe(parent);
    expect(getAssetReference(f.socket(1))?.assetId).toBe('robot-replacement'); sameBounds(renderedBounds(f, 1), before);
    await f.store.undo(); expect(getAssetReference(f.socket(1))?.assetId).toBe('robot');
    await f.store.redo(); expect(getAssetReference(f.socket(1))?.assetId).toBe('robot-replacement');
  });

  it.each(['layout.snapAttach', 'layout.socketReplace'])('%s refuses scaled outer placement before any content or history changes', async command => {
    const f = await boot();
    if (command === 'layout.socketReplace') expect(await f.attach(1)).toMatchObject({ ok: true });
    const socket = f.socket(1), instance = f.viewer.placements.instanceOf(socket);
    const count = f.store.document.opCount, values = JSON.stringify(f.root().userData.realvirtual), children = [...socket.children];
    f.root().scale.setScalar(2); f.root().updateMatrixWorld(true);
    for (const origin of ['ui', 'mcp'] as const) {
      const result = await f.run(command, { targetId: AXIS, socketAddress: mountAddress(1), catalogId: 'robot-replacement' }, origin);
      expect(result).toMatchObject({ ok: false, kind: 'refused', details: { code: 'snap-target-scaled' } });
      expect(classifyCommandOutcome(result, null)).toMatchObject({ status: 'failed', kind: 'refused' });
      expect(getProblems().filter(p => p.code === 'snap-target-scaled')).toMatchObject([{ severity: 'error' }]);
      expect(f.store.document.opCount).toBe(count); expect(socket.children).toEqual(children);
      expect(f.viewer.placements.instanceOf(socket)).toBe(instance);
      expect(JSON.stringify(f.root().userData.realvirtual)).toBe(values);
    }
    // Even a scaled carrier must let the user clear an existing socket value.
    if (command === 'layout.socketReplace') {
      expect(await f.run('layout.detach', { targetId: AXIS, socketAddress: mountAddress(1) })).toMatchObject({ ok: true });
      expect(f.store.document.opCount).toBe(count + 1); expect(getAssetReference(socket)).toBeNull();
    }
  });

  it('setParams 2 -> 3 -> 2 retains stable socket addresses and preserves/reports a removed occupied mount through save/reload', async () => {
    const f = await boot();
    setCodeConsent(scriptOriginConsentKey(null), true);
    expect(await f.attach(1)).toMatchObject({ ok: true }); expect(await f.attach(2)).toMatchObject({ ok: true });
    const ids = [getNodeId(f.socket(1)), getNodeId(f.socket(2))], values = overrides(f);
    const setCarriages = async (Carriages: number) => {
      const count = f.store.document.opCount, sameReference = keepReference(f);
      expect(await f.run('layout.setParams', { id: AXIS, values: { Carriages } })).toMatchObject({ ok: true, value: { status: 'applied' } });
      await f.viewer.whenSceneReady(); expect(f.store.document.opCount).toBe(count + 1);
      sameReference();
    };
    await setCarriages(3);
    expect([getNodeId(f.socket(1)), getNodeId(f.socket(2))]).toEqual(ids);
    for (const n of [1, 2]) {
      expect(overrides(f)[`#${mountId(n)}`]).toEqual(values[`#${mountId(n)}`]); renderedBounds(f, n);
    }
    expect(getAssetReference(f.socket(3))).toBeNull(); expect(await f.attach(3)).toMatchObject({ ok: true });
    const removed = overrides(f)[`#${mountId(3)}`];
    await setCarriages(2);
    expect(f.socket(3)).toBeNull(); expect(overrides(f)[`#${mountId(3)}`]).toEqual(removed);
    const missing = () => getProblems().filter(p => p.code === 'override-orphaned' && p.detail.includes(mountId(3)));
    expect(missing().length).toBeGreaterThan(0);
    for (const n of [1, 2]) { expect(getNodeId(f.socket(n))).toBe(ids[n - 1]); renderedBounds(f, n); }
    expect(await f.store.save()).toBe('saved'); await f.reload();
    expect(overrides(f)[`#${mountId(3)}`]).toEqual(removed); expect(missing().length).toBeGreaterThan(0);
    await setCarriages(3);
    expect(getAssetReference(f.socket(3))?.assetId).toBe('robot'); renderedBounds(f, 3);
    expect(missing()).toEqual([]);
  });

  it('setParams undo/redo preserves the authored reference parent and file location through save/reload', async () => {
    const f = await boot();
    setCodeConsent(scriptOriginConsentKey(null), true);
    expect(await f.attach(1)).toMatchObject({ ok: true }); expect(await f.attach(2)).toMatchObject({ ok: true });
    const home = [renderedBounds(f, 1), renderedBounds(f, 2)], values = overrides(f);
    const sameReference = keepReference(f), count = f.store.document.opCount;
    expect(await f.run('layout.setParams', { id: AXIS, values: { Carriages: 3 } })).toMatchObject({ ok: true, value: { status: 'applied' } });
    await f.viewer.whenSceneReady(); expect(f.store.document.opCount).toBe(count + 1); sameReference();
    await f.store.undo();
    await expect.poll(() => Boolean(f.root()) && Boolean(f.socket(1)) && f.socket(3) === null).toBe(true);
    await f.viewer.whenSceneReady(); sameReference();
    expect(f.socket(3)).toBeNull();
    for (const n of [1, 2]) sameBounds(renderedBounds(f, n), home[n - 1]);
    await f.store.redo(); await expect.poll(() => f.socket(3)).toBeTruthy();
    await f.viewer.whenSceneReady(); sameReference();
    expect(f.socket(3)).toBeTruthy();
    for (const n of [1, 2]) renderedBounds(f, n);
    expect(await f.store.save()).toBe('saved'); await f.reload();
    for (const n of [1, 2]) {
      expect(getAssetReference(f.socket(n))?.assetId).toBe('robot'); renderedBounds(f, n);
      expect(overrides(f)[`#${mountId(n)}`]).toEqual(values[`#${mountId(n)}`]);
    }
    const before = [renderedBounds(f, 1), renderedBounds(f, 2)];
    drive(f, 1).applySyncData(123);
    sameBounds(renderedBounds(f, 1), before[0].clone().translate(directionToGltfAxis(DriveDirection.LinearX).multiplyScalar(123 / 1000)));
    sameBounds(renderedBounds(f, 2), before[1]); f.viewer.resetSimulation();
    sameBounds(renderedBounds(f, 1), before[0]); sameBounds(renderedBounds(f, 2), before[1]);
  });
});
