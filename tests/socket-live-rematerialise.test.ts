// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Browser runner: production history + real bake/loader, without Planner. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { getAssetOverrides, getAssetReference, type ComponentPatch } from '../src/core/engine/rv-asset-reference';
import type { DeferredPlacementEntry } from '../src/core/engine/rv-placement-instancer';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp, RvSceneOp, RvSetFieldOp } from '../src/core/ops/rv-unified-ops';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import {
  bootRealLoaderViewer, dataUrlOf, findByName, makeSignalInner, plainBytes, referenceNode, type Booted,
} from './helpers/nested-placement-fixture';

const OUTER = 'plc-robot';
const SOCKETS = ['nid-socket-a', 'nid-socket-b'];
const CLEAN = { unindexed: [], stale: [], wrong: [] };
type Patches = Record<string, ComponentPatch>;
let booted: Booted | null = null;
let history: RvDocument | null = null;
afterEach(() => {
  history?.dispose(); history = null;
  booted?.h.dispose(); booted = null;
  vi.restoreAllMocks(); resetProblemsForTests();
});
function viewer() { return booted!.h.viewer; }
function registry() { return viewer().registry!; }
function outer() { return registry().getNodeByAddress(OUTER)!; }
function socket(i = 0) { return registry().getNodeByAddress(SOCKETS[i], OUTER)!; }
function audit() { expect(registry().auditIdIndex()).toEqual(CLEAN); }
function counts() {
  const stats = viewer().signalStore!.stats();
  return {
    nodes: registry().size.nodes, components: registry().size.components,
    drives: viewer().drives.length,
    occurrences: registry().getRegisteredOccurrences().length,
    addresses: registry().getRegisteredAddresses().length,
    instances: viewer().bakeRegistry.stats().instances,
    signals: stats.signals, signalPaths: stats.paths, listeners: stats.listeners,
    listenerKeys: stats.listenerKeys, providers: stats.providers,
    writerInventory: stats.writerInventory,
  };
}
function setOverrides(value: Patches): RvSetFieldOp {
  return {
    id: `socket-live-${history!.opCount}`, ts: 1 + history!.opCount * 1_000_000, schemaV: 1, kind: 'setField', // far apart: no coalescing into one history entry
    nodePath: registry().getPathForNode(outer())!, componentType: 'AssetOverrides', fieldName: 'byAddress',
    value, prev: getAssetOverrides(outer())?.byAddress,
  };
}
async function edit(value: Patches) {
  await history!.applyOp(setOverrides(value));
  // applyOp itself must wait for the nested rebuild; no test rematerializer.
  expect(viewer().placements.state).toBe('idle');
  await viewer().whenSceneReady();
  audit();
}
async function setup() {
  const tool = makeSignalInner();
  const enable = new Object3D(); enable.name = 'Enable';
  // Stamp ids after assigning extras: replacing realvirtual would erase NodeId.
  enable.userData.realvirtual = { PLCOutputBool: { Name: 'Enable', Status: { Value: true } } };
  setNodeId(enable, 'nid-enable');
  tool.add(enable);
  findByName(tool, 'Slide')!.userData.realvirtual.Drive_Simple = {
    Forward: { type: 'ComponentReference', address: '#nid-enable', componentType: 'PLCOutputBool' },
  };
  // A carried root component must disappear on detach, together with its subtree.
  tool.userData.realvirtual = { WebPivot: {} };
  // Exercise innermost teardown and occurrence cleanup as well as a tool's drive/signals.
  const leaf = dataUrlOf(await objectToGlb(makeSignalInner()));
  tool.add(referenceNode('Nested', 'nid-nested', leaf, false, [0, 0, 0], 'live-leaf'));
  const toolRef = { assetId: 'live-tool', path: dataUrlOf(await objectToGlb(tool)) };
  const robot = new Group(); robot.name = 'RobotAsset';
  const link = new Object3D(); link.name = 'Link';
  link.userData.realvirtual = { Drive: { Direction: 'RotationY' } };
  setNodeId(link, 'nid-link');
  robot.add(link);
  for (const id of SOCKETS) {
    const node = new Object3D(); node.name = id;
    node.userData.realvirtual = { AssetSocket: {} };
    setNodeId(node, id); link.add(node);
  }
  const doc = new Group(); doc.name = 'SocketLive';
  doc.add(referenceNode('Robot', OUTER, dataUrlOf(await objectToGlb(robot)), true, [2, 0, 0], 'live-robot'));
  booted = await bootRealLoaderViewer();
  await viewer().loadModel('socket-live.glb', { data: await objectToGlb(doc) });
  await viewer().whenSceneReady(); audit();
  expect(registry().getNodeByAddress('nid-link', OUTER)).not.toBeNull();
  for (let i = 0; i < SOCKETS.length; i++) expect(socket(i)).not.toBeNull();
  history = new RvDocument({
    id: 'socket-live', name: 'Socket live', mode: 'scene', executor: {
      applyForward: (op: RvOp) => applyForward(op as RvSceneOp, { viewer: viewer() }),
      applyInverse: (op: RvOp) => applyInverse(op as RvSceneOp, { viewer: viewer() }),
    },
  });
  const filled: Patches = { [`#${SOCKETS[0]}`]: { AssetReference: toolRef } };
  const vacant: Patches = { [`#${SOCKETS[0]}`]: { AssetReference: {} } };
  return { filled, vacant, toolRef };
}

describe('live declared socket reconciliation', () => {
  it.each(['replace', 'detach then attach'] as const)('%s tool A with B, then switches the latest tool recipe', async sequence => {
    const { filled, vacant, toolRef } = await setup();
    await edit(filled);
    const root = socket();
    const occurrence = `${OUTER}/${SOCKETS[0]}`;
    // Hold the original caller entry too: switching must use rediscovery's latest
    // recipe even when a caller still holds the same socket's former A entry.
    const original: DeferredPlacementEntry = {
      node: root, id: occurrence, occurrence, label: root.name, nestedOf: OUTER,
      ref: { catalogId: toolRef.assetId, glbUrl: toolRef.path },
    };
    const toolB = makeSignalInner(); toolB.name = 'ToolB';
    toolB.userData.realvirtual = { WebPivot: {} };
    const slideB = findByName(toolB, 'Slide')!;
    slideB.name = 'SlideB'; setNodeId(slideB, 'nid-slide-b');
    const refB = { assetId: 'live-tool-b', path: dataUrlOf(await objectToGlb(toolB)) };
    if (sequence === 'detach then attach') {
      await edit(vacant);
      expect(getAssetReference(root)).toBeNull();
      expect(viewer().placements.instanceOf(root)).toBeNull();
    }
    await edit({ [`#${SOCKETS[0]}`]: { AssetReference: refB } });
    expect(socket()).toBe(root);
    const bakedB = viewer().placements.instanceOf(root)!.baked;
    const bCounts = counts();
    const driveB = viewer().drives.find(drive => drive.node === registry().getNodeByAddress('nid-slide-b', occurrence))!;
    expect(driveB).toBeTruthy();
    expect(root.userData.realvirtual.WebPivot).toEqual({});
    expect(getAssetReference(root)).toMatchObject(refB);
    expect(registry().getNodeByAddress('nid-slide', occurrence)).toBeNull();
    expect(registry().getNodeByAddress('nid-slide-b', occurrence)?.name).toBe('SlideB');
    viewer().placements.setEnabledAssignments(new Map([[occurrence, false]]));
    await viewer().placements.disablePlacement(original);
    audit();
    expect(viewer().drives).not.toContain(driveB);
    expect(root.userData.realvirtual.WebPivot).toBeUndefined();
    expect(viewer().placements.instanceOf(root)).toBeNull();
    expect(registry().getNodeByAddress('nid-slide-b', occurrence)).toBeNull();
    viewer().placements.setEnabledAssignments(new Map([[occurrence, true]]));
    await viewer().placements.enablePlacement(original);
    await viewer().whenSceneReady(); audit();
    expect(socket()).toBe(root);
    expect(getAssetReference(root)).toMatchObject(refB);
    expect(viewer().placements.instanceOf(root)!.baked).toBe(bakedB);
    expect(registry().getNodeByAddress('nid-slide', occurrence)).toBeNull();
    expect(registry().getNodeByAddress('nid-slide-b', occurrence)?.name).toBe('SlideB');
    expect(root.userData.realvirtual.WebPivot).toEqual({});
    expect(viewer().drives).not.toContain(driveB);
    expect(viewer().drives.filter(drive => drive.node === registry().getNodeByAddress('nid-slide-b', occurrence))).toHaveLength(1);
    expect(counts()).toEqual(bCounts);
    expect(viewer().placements.progress).toMatchObject({ pending: 0, missing: 0 });
  });

  it('attach/detach/undo/redo x5 releases components, signal bindings, nested instances and occurrences', async () => {
    const { filled, vacant } = await setup();
    const emptyCounts = counts();
    const robotInstance = viewer().placements.instanceOf(outer());
    const robotDrive = viewer().drives[0];
    const link = registry().getNodeByAddress('nid-link', OUTER)!;
    expect(robotInstance).not.toBeNull();
    expect(robotDrive.node).toBe(link);
    link.rotation.y = .7; link.updateMatrix(); link.updateMatrixWorld(true);
    const pose = link.matrixWorld.clone();
    const added: Object3D[] = [], removed: Object3D[] = [];
    viewer().on('layout-content-added', (event: unknown) => added.push((event as { root: Object3D }).root));
    viewer().on('layout-content-removed', (event: unknown) => removed.push((event as { root: Object3D }).root));
    await edit(filled);
    const fullCounts = counts();
    expect(fullCounts.components).toBeGreaterThan(emptyCounts.components);
    expect(fullCounts.signals).toBeGreaterThan(emptyCounts.signals);
    expect(fullCounts.listeners).toBeGreaterThan(emptyCounts.listeners);
    expect(fullCounts.occurrences).toBe(emptyCounts.occurrences + 2);
    for (let i = 0; i < 5; i++) {
      await edit(vacant);
      expect(counts()).toEqual(emptyCounts);
      expect(socket().children).toHaveLength(0);
      expect(registry().isReferenceNode(socket())).toBe(false);
      expect(socket().userData.realvirtual.WebPivot).toBeUndefined();
      await history!.undo(); audit();
      expect(counts()).toEqual(fullCounts);
      expect(registry().getNodeByAddress('nid-slide', `${OUTER}/${SOCKETS[0]}`)).not.toBeNull();
      await history!.redo(); audit();
      expect(counts()).toEqual(emptyCounts);
      await edit(filled);
      expect(counts()).toEqual(fullCounts);
      expect(viewer().placements.instanceOf(outer())).toBe(robotInstance);
      expect(viewer().drives).toContain(robotDrive);
      expect(link.matrixWorld.equals(pose)).toBe(true);
    }
    await edit(vacant);
    expect(counts()).toEqual(emptyCounts);
    expect(removed).toHaveLength(added.length);
    expect(removed.every(node => node !== outer())).toBe(true);
    // Children announce removal before their enclosing socket placement.
    for (let i = 0; i < removed.length; i += 2) {
      expect(removed[i].name).toBe('Nested');
      expect(removed[i + 1]).toBe(socket());
    }
    expect(getProblems().filter(p => /placement|reference|signal.*collision/.test(p.code))).toEqual([]);
  });

  it('keeps a second socket and its unsaved override intact when only the first changes', async () => {
    const { filled, vacant, toolRef } = await setup();
    await edit(filled);
    const both = { ...filled, [`#${SOCKETS[1]}`]: { AssetReference: toolRef } };
    await edit(both);
    const second = viewer().placements.instanceOf(socket(1));
    const secondDrive = registry().getNodeByAddress('nid-slide', `${OUTER}/${SOCKETS[1]}`);
    // Drive claims its node; an ordinary static mesh is merged into chunks.
    expect(second).not.toBeNull();
    expect(secondDrive).not.toBeNull();
    const removed: Object3D[] = [];
    const removalStates: string[] = [];
    viewer().on('layout-content-removed', (e: unknown) => {
      removed.push((e as { root: Object3D }).root);
      removalStates.push(viewer().placements.state);
    });
    const onlySecond = { ...both, ...vacant };
    await edit(onlySecond);
    expect(viewer().placements.instanceOf(socket(1))).toBe(second);
    expect(registry().getNodeByAddress('nid-slide', `${OUTER}/${SOCKETS[1]}`)).toBe(secondDrive);
    expect(removed).not.toContain(socket(1));
    expect(removalStates.length).toBeGreaterThan(0);
    expect(removalStates.every(state => state === 'materializing')).toBe(true);
    expect(getAssetOverrides(outer())!.byAddress).toEqual(onlySecond);
    await history!.undo(); audit();
    expect(viewer().placements.instanceOf(socket(1))).toBe(second);
    await history!.redo(); audit();
    expect(viewer().placements.instanceOf(socket(1))).toBe(second);
  });

  it('reports the existing load-failure code and clears it on a later detach', async () => {
    const { vacant } = await setup();
    const before = counts();
    await edit({ [`#${SOCKETS[0]}`]: { AssetReference: { assetId: 'broken-tool', path: 'data:model/gltf-binary;base64,AAAA' } } });
    expect(getProblems().some(p => p.code === 'missing-reference' && p.id === `missing-reference:${OUTER}/${SOCKETS[0]}`)).toBe(true);
    expect(viewer().placements.unresolvedCount).toBe(1);
    await edit(vacant);
    expect(getProblems().filter(p => p.code === 'missing-reference')).toEqual([]);
    expect(viewer().placements.unresolvedCount).toBe(0);
    expect(socket().children).toHaveLength(0);
    expect(counts()).toEqual(before);
  });

  it('aborts a rebuild on document switch without writing late content into either document', async () => {
    const { filled } = await setup();
    const next = await plainBytes();
    let open!: () => void;
    let started = false;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const resolveBaked = viewer().placements.resolveBaked.bind(viewer().placements);
    let lateBake: ReturnType<typeof resolveBaked> | undefined;
    vi.spyOn(viewer().placements, 'resolveBaked').mockImplementation((...args) => {
      const result = resolveBaked(...args).then(async baked => {
        if (args[0].catalogId === 'live-tool') { started = true; await gate; }
        return baked;
      });
      if (args[0].catalogId === 'live-tool') lateBake = result;
      return result;
    });
    const pending = history!.applyOp(setOverrides(filled));
    let opSettled = false;
    void pending.then(() => { opSettled = true; }, () => { opSettled = true; });
    const oldSocket = socket();
    const added: Object3D[] = [];
    viewer().on('layout-content-added', (e: unknown) => added.push((e as { root: Object3D }).root));
    try {
      // Fail locally if no tool bake starts, rather than await an unresolvable signal.
      await vi.waitFor(() => expect(started).toBe(true), { timeout: 5000 });
      expect(viewer().placements.state).toBe('materializing');
      await viewer().loadModel('next.glb', { data: next });
      // Abort must settle the op while the old bake is STILL gated.
      await vi.waitFor(() => expect(opSettled).toBe(true), { timeout: 5000 });
      await expect(pending).resolves.toBeUndefined();
    } finally {
      open();
      // Drain the old bake too: readiness only waits for the current document.
      await lateBake;
      await pending;
    }
    await viewer().whenSceneReady(); audit();
    expect(viewer().placements.state).toBe('idle');
    expect(oldSocket.children).toHaveLength(0);
    expect(added).not.toContain(oldSocket);
    expect(registry().getRegisteredOccurrences()).toEqual(['']);
    expect(registry().getRegisteredAddresses().some(address => address.startsWith(OUTER))).toBe(false);
  });
});
