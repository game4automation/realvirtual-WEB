// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { Group, Vector3 } from 'three';
import { bindFixture, run, PLACEMENT_ID, OTHER_ID, type BindWorld } from './helpers/bind-admission-fixture';
import { getAssetReference, markDeferredPlacement, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { getProblem } from '../src/core/hmi/problems-store';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { removePlannerPlacements } from '../src/plugins/layout-planner/point-delete';
import type { RemovePlacementOp } from '../src/core/hmi/scene/rv-scene-edits';
import type { MultiSelectPivot } from '../src/plugins/layout-planner/multi-select-pivot';
import type { FloorGizmo } from '../src/plugins/layout-planner/floor-gizmo';
import type { NodeRegistry, PendingDropReason } from '../src/core/engine/rv-node-registry';
import { jsonNodes, dataUrlOf, makeInner } from './helpers/nested-placement-fixture';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RV_DRIVE_HOME_KEY, type DriveHomePose } from '../src/core/engine/rv-pre-bake-keys';

const ids = [PLACEMENT_ID, 'nid-2675-b', 'nid-2675-c', 'nid-2675-d', 'nid-2675-e'];
let pivotAssetUrl: string | null = null;
const boot = bindFixture(root => {
  if (pivotAssetUrl) setAssetReference(root.children[0], { assetId: 'cat:cell', path: pivotAssetUrl });
  root.position.set(3, 0.7, -2); root.rotation.y = Math.PI / 3;
  for (let i = 1; i < ids.length; i++) {
    const node = root.children[0].clone(true);
    node.name = `Cell2675_${i}`; setNodeId(node, ids[i]); node.position.x += i * 2;
    root.add(node);
  }
});
const options = { timeout: 180_000 };
const rootOf = (w: BindWorld, id = PLACEMENT_ID) => w.planner.getPlacedRootById(id)!;
const problemId = `undo-placement-parent-unresolved:${PLACEMENT_ID}`;

async function ready() {
  const w = await boot();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  ensurePlannerCommandsRegistered();
  return w;
}

function identity(w: BindWorld, id = PLACEMENT_ID) {
  const node = rootOf(w, id);
  return { parent: node.parent, index: node.parent!.children.indexOf(node), name: node.name,
    path: w.viewer.registry!.getPathForNode(node), address: w.viewer.registry!.getAddressForNode(node),
    id: identityIdOf(node), reference: structuredClone(getAssetReference(node)),
    position: node.position.toArray(), rotation: node.quaternion.toArray(), scale: node.scale.toArray(),
    world: node.getWorldPosition(new Vector3()).toArray() };
}

function expectIdentity(w: BindWorld, before: ReturnType<typeof identity>, id = PLACEMENT_ID) {
  const after = identity(w, id);
  const { position, rotation, scale, world, ...stable } = after;
  const { position: oldPosition, rotation: oldRotation, scale: oldScale, world: oldWorld, ...oldStable } = before;
  expect(stable).toEqual(oldStable);
  for (const [actual, expected] of [[position, oldPosition], [rotation, oldRotation], [scale, oldScale], [world, oldWorld]]) {
    actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 6));
  }
}

function lastRemove(w: BindWorld): RemovePlacementOp {
  const ops = w.store.document.ops.flatMap(op => op.kind === 'composite' ? op.ops : [op]);
  const op = ops.filter(op => op.kind === 'removePlacement').at(-1);
  expect(op?.kind).toBe('removePlacement');
  return op as RemovePlacementOp;
}

function contentWorldPose(w: BindWorld, id = PLACEMENT_ID) {
  const root = rootOf(w, id), slide = root.getObjectByName('Slide')!, snap = root.getObjectByName('Snap-XP-conv')!;
  expect(slide).toBeDefined(); expect(snap).toBeDefined();
  const home = slide.userData[RV_DRIVE_HOME_KEY] as DriveHomePose;
  expect(home?.p).toHaveLength(3);
  root.updateWorldMatrix(true, true);
  return [slide.getWorldPosition(new Vector3()).toArray(),
    slide.parent!.localToWorld(new Vector3().fromArray(home.p)).toArray(),
    snap.getWorldPosition(new Vector3()).toArray()];
}

const pivotScales: [number, number, number][] = [[1, 1, 1], [2, 2, 2], [2, 1, 0.5]];
const pivotCases = pivotScales.flatMap(scale => [false, true].map(disabled => ({ scale, disabled })));
it.each(pivotCases)('2675 pivot: off-centre content, drive home and snap keep their world poses (disabled=$disabled, scale=$scale)', options, async ({ disabled, scale }) => {
  const asset = makeInner(), snap = new Group();
  snap.name = 'Snap-XP-conv'; snap.position.set(2.5, 0.4, 0.25); asset.add(snap);
  pivotAssetUrl = dataUrlOf(await objectToGlb(asset));
  try {
    const w = await ready();
    w.planner.store.updateScale(PLACEMENT_ID, scale);
    w.planner.applyTransformById(PLACEMENT_ID, [2, 1.4, -0.6], [0, 20, 0], scale);
    const record = w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!;
    // Same parent-local pose: the control is never deleted or disabled.
    w.planner.applyTransformById(ids[1], record.position, record.rotation, record.scale);
    const before = contentWorldPose(w), control = contentWorldPose(w, ids[1]);
    const expectPose = (expected: number[][]) => contentWorldPose(w).forEach((point, i) =>
      point.forEach((value, j) => expect(value).toBeCloseTo(expected[i][j], 6)));
    expectPose(control);
    const node = rootOf(w);
    if (disabled) {
      const entry = w.viewer.placements.placementEntries().find(e => e.node === node)!;
      setAssetReference(node, { ...getAssetReference(node)!, enabled: false });
      w.viewer.placements.refreshEnabledBase(node);
      await w.viewer.placements.disablePlacement(entry);
    }
    const rootBefore = identity(w), materialize = vi.spyOn(w.viewer.placements, 'materialize');
    await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
    await w.store.undo(); await w.viewer.whenSceneReady();
    expectIdentity(w, rootBefore);
    if (disabled) {
      const restored = rootOf(w);
      expect(restored.children).toHaveLength(0);
      expect(materialize).not.toHaveBeenCalled();
      const entry = w.viewer.placements.placementEntries().find(e => e.node === restored)!;
      setAssetReference(restored, { ...getAssetReference(restored)!, enabled: true });
      w.viewer.placements.refreshEnabledBase(restored);
      await w.viewer.placements.enablePlacement(entry); await w.viewer.whenSceneReady();
    }
    expectPose(before); expectPose(control);
    expect(rootOf(w).scale.toArray()).toEqual(scale);
    expect(contentWorldPose(w, ids[1])).toEqual(control);
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  } finally { pivotAssetUrl = null; }
});

it('2675 A: a normal placement restores its default parent and sibling index', options, async () => {
  const w = await ready();
  // The host's placement root need not equal the viewer's exposed model root.
  const defaultParent = new Group(); defaultParent.name = 'DefaultParent2675';
  setNodeId(defaultParent, 'nid-2675-default-parent');
  w.viewer.currentModelRoot!.add(defaultParent); w.viewer.registry!.registerSubtreeIds(defaultParent);
  vi.spyOn(w.planner as unknown as { _getModelRoot(): Group | null }, '_getModelRoot').mockReturnValue(defaultParent);
  const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
  const id = 'nid-2675-default';
  await w.planner.placeFromRecord({ ...record, id, label: 'Default2675' });
  await w.planner.placeFromRecord({ ...record, id: 'nid-2675-next', label: 'Next2675' });
  const before = identity(w, id);
  expect(before.id).toBe(id);
  expect(before.parent).toBe(w.planner.getPlacementParent());
  expect(before.parent).not.toBe(w.viewer.currentModelRoot);
  expect(before.index).toBeLessThan(before.parent!.children.length - 1);
  await run(w, 'layout.remove', { id, force: true });
  expect(lastRemove(w)).toMatchObject({ parentAddress: null, siblingIndex: before.index });
  await w.store.undo(); await w.viewer.whenSceneReady();
  expectIdentity(w, before, id);
  expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
});

it.each([false, true])('2675 A: an unaddressable parent keeps reference and index, reports fallback and preserves the stored parent (disabled=%s)', options, async disabled => {
  const w = await ready(), parent = new Group();
  const node = rootOf(w), authoredParentName = node.parent!.name;
  if (disabled) {
    const entry = w.viewer.placements.placementEntries().find(e => e.node === node)!;
    setAssetReference(node, { ...getAssetReference(node)!, enabled: false });
    w.viewer.placements.refreshEnabledBase(node);
    await w.viewer.placements.disablePlacement(entry);
  }
  parent.name = 'Unaddressable2675';
  w.planner.getPlacementParent().add(parent); parent.add(new Group(), node, new Group());
  expect(w.viewer.registry!.getAddressForNode(parent)).toBeNull();
  const before = identity(w), record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID));
  const materialize = vi.spyOn(w.viewer.placements, 'materialize');
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  const op = lastRemove(w), snapshot = structuredClone(op);
  expect(op).not.toHaveProperty('parentAddress');
  expect(op.siblingIndex).toBe(before.index);
  expect(op.liveAssetReference).toEqual(before.reference);
  expect(op.liveAssetReference).not.toBe(node.userData.realvirtual.AssetReference);
  await w.store.undo(); await w.viewer.whenSceneReady();
  const restored = rootOf(w), unaddressableProblem = `undo-placement-parent-unaddressable:${PLACEMENT_ID}`;
  expect(restored.parent).toBe(w.planner.getPlacementParent());
  expect(restored.parent!.children.indexOf(restored)).toBe(before.index);
  expect(identityIdOf(restored)).toBe(before.id);
  expect(getAssetReference(restored)).toEqual(before.reference);
  expect(restored.userData.realvirtual.AssetReference).not.toBe(op.liveAssetReference);
  expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
  expect(getProblem(unaddressableProblem)).toMatchObject({ code: 'undo-placement-parent-unaddressable',
    detail: expect.stringContaining(before.name) });
  expect(getProblem(problemId)).toBeUndefined();
  if (disabled) {
    expect(restored.children).toHaveLength(0);
    expect(materialize).not.toHaveBeenCalled();
    expect(w.viewer.registry!.getRegisteredAddresses().some(a => a.startsWith(`${PLACEMENT_ID}#`))).toBe(false);
  } else expect(restored.getObjectByName('Slide')).toBeDefined();
  expect(op).toEqual(snapshot);
  expect(await w.store.save()).toBe('saved');
  const nodes = jsonNodes(w.project.files.get('Layout2650.glb')!);
  const placement = nodes.findIndex(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === PLACEMENT_ID);
  expect(nodes.find(n => n.name === authoredParentName)?.children).toContain(placement);
  expect(op).toEqual(snapshot);
  expect(getProblem(unaddressableProblem)).toBeDefined();
  await w.store.openDocument(OTHER_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
  expect(getProblem(unaddressableProblem)).toBeUndefined();
});

it('2675 9.3: resolves a moved parent by address and saves its original hierarchy', options, async () => {
  const w = await ready(), before = identity(w), parent = before.parent!;
  const parentAddress = w.viewer.registry!.getAddressForNode(parent);
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  const group = new Group(); group.name = 'Moved2675'; setNodeId(group, 'nid-2675-moved');
  w.viewer.currentModelRoot!.add(group); group.add(parent);
  w.viewer.registry!.registerSubtreeIds(group);
  expect(w.viewer.registry!.getAddressForNode(parent)).toBe(parentAddress);
  await w.store.undo(); await w.viewer.whenSceneReady();
  const after = identity(w);
  expect(after.parent).toBe(parent);
  expect(after.address).toBe(before.address);
  expect(after.path).not.toBe(before.path);
  expect(after.position).toEqual(before.position);
  // Use the ordinary baseline parent for the round-trip: the unlogged test
  // move above deliberately changes only the live scene.
  group.parent!.add(parent); group.removeFromParent(); w.viewer.registry!.unregisterSubtree(group);
  expect(await w.store.save()).toBe('saved');
  const nodes = jsonNodes(w.project.files.get('Layout2650.glb')!);
  const placement = nodes.findIndex(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === PLACEMENT_ID);
  expect(nodes.find(n => n.name === parent.name)?.children).toContain(placement);
});

it('2675 9.5: parent, index, name, NodeId, local pose, world pose and independent reference survive redo/undo', options, async () => {
  const w = await ready();
  setAssetReference(rootOf(w), { ...getAssetReference(rootOf(w))!, bounds: { min: [0, 0, 0], max: [1, 2, 3] } });
  const before = identity(w), reference = rootOf(w).userData.realvirtual.AssetReference;
  const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID));
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  const op = lastRemove(w), snapshot = structuredClone(op);
  expect(op).toMatchObject({ parentAddress: w.viewer.registry!.getAddressForNode(before.parent!),
    siblingIndex: before.index, liveAssetReference: before.reference });
  expect(op.liveAssetReference).not.toBe(reference);
  reference.bounds.min[0] = -100;
  expect(op.liveAssetReference?.bounds?.min).toEqual([0, 0, 0]);
  for (let i = 0; i < 3; i++) {
    await w.store.undo(); await w.viewer.whenSceneReady();
    expectIdentity(w, before);
    const restoredReference = rootOf(w).userData.realvirtual.AssetReference;
    expect(restoredReference).not.toBe(op.liveAssetReference);
    expect(restoredReference.bounds.min).not.toBe(op.liveAssetReference?.bounds?.min);
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)).toEqual(record);
    if (i < 2) await w.store.redo();
  }
  expect(op).toEqual(snapshot);
});

it.each([[ids[1], ids[3]], [ids[3], ids[1]]])(
  '2675 9.5: restores non-adjacent siblings removed in selection order %j', options, async (first, second) => {
    const w = await ready(), parent = rootOf(w).parent!;
    const order = parent.children.map(n => n.name), count = w.store.document.opCount;
    const selected = [first, second];
    await removePlannerPlacements(w.viewer, w.planner.store, selected, selected.map(id => rootOf(w, id)),
      id => w.planner.removePlacementById(id), () => {}, true);
    expect(w.store.document.opCount).toBe(count + 1);
    await w.store.undo(); await w.viewer.whenSceneReady();
    expect(parent.children.map(n => n.name)).toEqual(order);
    expect(w.store.document.opCount).toBe(count);
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  },
);

for (const refused of [false, true]) {
  it(`2675 9.5: delete during multi-drag waits for the real delayed PlacementChannel (${refused ? 'refused' : 'committed'})`, options, async () => {
    const w = await ready(), selected = ids.slice(0, 2);
    const before = selected.map(id => identity(w, id));
    const records = selected.map(id => structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === id)!));
    const planner = w.planner as unknown as { _multiSelectPivot: MultiSelectPivot; _transformControls: FloorGizmo };
    w.viewer.selectionManager.selectPaths(selected.map(id => w.viewer.registry!.getPathForNode(rootOf(w, id))!));
    const pivot = planner._multiSelectPivot, gizmo = planner._transformControls;
    expect(pivot.isActive).toBe(true);
    pivot.parkMembers();
    const target = gizmo.target!;
    target.position.x += 1.25; target.updateMatrixWorld(true);
    const world = selected.map(id => rootOf(w, id).getWorldPosition(new Vector3()));
    const local = world.map(p => before[0].parent!.worldToLocal(p.clone()).toArray());
    vi.spyOn(gizmo, 'isDragging', 'get').mockReturnValue(true);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const apply = w.store.applyPlanned.bind(w.store);
    const delayed = vi.spyOn(w.store, 'applyPlanned').mockImplementation(async (...args) => {
      entered(); await gate;
      if (refused) throw new Error('2675 pose commit refused');
      return apply(...args);
    });
    const removing = removePlannerPlacements(w.viewer, w.planner.store, selected, selected.map(id => rootOf(w, id)),
      id => w.planner.removePlacementById(id), () => {}, true);
    await started;
    expect(selected.every(id => rootOf(w, id))).toBe(true);
    expect(w.store.document.ops.some(op => op.kind === 'removePlacement')).toBe(false);
    release();
    if (refused) {
      await expect(removing).rejects.toThrow('2675 pose commit refused');
      expect(selected.map(id => identity(w, id).position)).toEqual(records.map(r => r.position));
      expect(selected.every(id => rootOf(w, id))).toBe(true);
    } else {
      await removing;
      await w.store.undo(); await w.viewer.whenSceneReady();
      selected.forEach((id, i) => {
        const node = rootOf(w, id);
        expect(node.parent).toBe(before[i].parent);
        expect(node.position.distanceTo(new Vector3().fromArray(local[i]))).toBeLessThan(1e-6);
        expect(node.getWorldPosition(new Vector3()).distanceTo(world[i])).toBeLessThan(1e-6);
        expect(w.planner.store.getSnapshot().placed.find(p => p.id === id)!.position)
          .toEqual(node.position.toArray());
      });
    }
    delayed.mockRestore();
  });
}

it('2675 9.4: immediately unresolved parent completes undo and a following edit; save retains the authored parent', options, async () => {
  const w = await ready(), original = identity(w);
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  const op = lastRemove(w);
  op.parentAddress = '#nid-2675-missing';
  const log = structuredClone([...w.store.document.ops]);
  await w.store.undo(); await w.viewer.whenSceneReady();
  expect(rootOf(w).parent).toBe(w.planner.getPlacementParent());
  expect(getProblem(problemId)).toMatchObject({ detail: expect.stringContaining(op.parentAddress) });
  expect(getProblem(problemId)?.detail).toContain(original.name);
  expect(op).toEqual(log.flatMap(o => o.kind === 'composite' ? o.ops : [o]).find(o => o.kind === 'removePlacement'));
  await run(w, 'layout.move', { id: ids[1], x: 1, y: 0, z: 0 });
  expect(await w.store.save()).toBe('saved');
  const nodes = jsonNodes(w.project.files.get('Layout2650.glb')!);
  const parent = nodes.find(n => n.name === original.parent!.name)!;
  const placement = nodes.findIndex(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === PLACEMENT_ID);
  expect(parent.children).toContain(placement);
  expect(getProblem(problemId)).toBeDefined();
  await w.store.openDocument(OTHER_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
  expect(getProblem(problemId)).toBeUndefined();
});

it('2675 9.7: disabled undo restores only a reference; activation materializes through the Enabled lifecycle', options, async () => {
  const w = await ready(), node = rootOf(w);
  const entry = w.viewer.placements.placementEntries().find(e => e.node === node)!;
  setAssetReference(node, { ...getAssetReference(node)!, enabled: false });
  w.viewer.placements.refreshEnabledBase(node);
  await w.viewer.placements.disablePlacement(entry);
  const before = identity(w);
  const materialize = vi.spyOn(w.viewer.placements, 'materialize');
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  await w.store.undo(); await w.viewer.whenSceneReady();
  const restored = rootOf(w);
  expectIdentity(w, before);
  expect(restored.children).toHaveLength(0);
  expect(materialize).not.toHaveBeenCalled();
  expect(w.viewer.registry!.getRegisteredAddresses().some(a => a.startsWith(`${PLACEMENT_ID}#`))).toBe(false);
  const restoredEntry = w.viewer.placements.placementEntries().find(e => e.node === restored)!;
  expect(restoredEntry).toBeDefined();
  setAssetReference(restored, { ...getAssetReference(restored)!, enabled: true });
  w.viewer.placements.refreshEnabledBase(restored);
  await w.viewer.placements.enablePlacement(restoredEntry);
  await w.viewer.whenSceneReady();
  expect(restored.getObjectByName('Slide')).toBeDefined();
  expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
});

for (const outcome of ['resolved', 'placement-missing', 'missing', 'placement-cap', 'unloaded'] as const) {
  it(`2675 9.8: pending parent ${outcome} settles without publishing into another document`, options, async () => {
    const w = await ready();
    await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
    const registry = w.viewer.registry!, model = w.viewer.currentModelRoot!;
    const loading = new Group(); loading.name = 'Loading2675'; setNodeId(loading, 'nid-2675-loading');
    setAssetReference(loading, { assetId: 'loading2675' });
    markDeferredPlacement(loading, 'nid-2675-loading'); model.add(loading); registry.registerSubtreeIds(loading);
    lastRemove(w).parentAddress = 'nid-2675-loading#nid-2675-parent';
    let lateDrop: (() => void) | undefined;
    if (outcome === 'unloaded') {
      const whenResolved = registry.whenResolved.bind(registry);
      // Exercise a callback delivered after the next document is fully live.
      vi.spyOn(registry, 'whenResolved').mockImplementation((...args: Parameters<NodeRegistry['whenResolved']>) => {
        const [referrer, ref, onResolved, onDropped, opts] = args;
        return whenResolved(referrer, ref, onResolved, (reason: PendingDropReason) => {
          lateDrop = () => onDropped?.(reason);
        }, opts);
      });
    }
    const undo = w.store.undo();
    const outcomeOfUndo = undo.then(() => null, (error: unknown) => error);
    await vi.waitFor(() => expect(registry.pendingRefCount()).toBeGreaterThan(0));
    expect(rootOf(w)).toBeNull();
    if (outcome === 'resolved') {
      const parent = new Group(); parent.name = 'LateParent2675'; setNodeId(parent, 'nid-2675-parent');
      loading.add(parent); registry.registerOccurrence(loading, 'nid-2675-loading'); registry.flushPendingRefs();
      await undo; await w.viewer.whenSceneReady();
      expect(rootOf(w).parent).toBe(parent);
      expect(registry.getAddressForNode(rootOf(w))).toBe(`nid-2675-loading#${PLACEMENT_ID}`);
      expect(registry.getAddressForNode(rootOf(w).getObjectByName('Slide')!)).toBe(`nid-2675-loading/${PLACEMENT_ID}#nid-slide`);
      expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      expect(getProblem(problemId)).toBeUndefined();
    } else if (outcome === 'unloaded') {
      // Real teardown drops waiters; loading the next document must not inherit
      // the cancelled undo's root, record, registry entries or problem.
      w.viewer.clearModel();
      await w.store.openDocument(OTHER_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
      const next = rootOf(w), records = structuredClone(w.planner.store.getSnapshot().placed);
      const addresses = w.viewer.registry!.getRegisteredAddresses();
      const history = w.store.document.captureHistory();
      expect(lateDrop).toBeTypeOf('function');
      lateDrop!();
      expect(await outcomeOfUndo).toMatchObject({ name: 'AbortError' });
      expect(rootOf(w)).toBe(next);
      expect(w.planner.store.getSnapshot().placed).toEqual(records);
      expect(w.viewer.registry!.getRegisteredAddresses()).toEqual(addresses);
      expect(w.store.document.opCount).toBe(0);
      expect(w.store.document.captureHistory()).toEqual(history);
      expect(getProblem(problemId)).toBeUndefined();
    } else {
      registry.dropPendingRefs(outcome); await undo; await w.viewer.whenSceneReady();
      expect(rootOf(w).parent).toBe(w.planner.getPlacementParent());
      expect(getProblem(problemId)?.detail).toContain('nid-2675-loading#nid-2675-parent');
    }
  });
}

it('2675 9.8: a document switch during asset preparation cannot publish or change the next history', options, async () => {
  const w = await ready();
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resolveBaked = w.viewer.placements.resolveBaked.bind(w.viewer.placements);
  vi.spyOn(w.viewer.placements, 'resolveBaked').mockImplementationOnce(async (...args) => {
    const baked = await resolveBaked(...args);
    entered(); await gate; return baked;
  });
  const materialize = vi.spyOn(w.viewer.placements, 'materialize');
  const undo = w.store.undo().then(() => null, (error: unknown) => error);
  await started;
  await w.store.openDocument(OTHER_ID, { updateUrl: false }); await w.viewer.whenSceneReady();
  const next = rootOf(w), records = structuredClone(w.planner.store.getSnapshot().placed);
  const registry = w.viewer.registry!, addresses = registry.getRegisteredAddresses();
  const history = w.store.document.captureHistory(), calls = materialize.mock.calls.length;
  release();
  expect(await undo).toMatchObject({ name: 'AbortError' });
  expect(rootOf(w)).toBe(next);
  expect(w.planner.store.getSnapshot().placed).toEqual(records);
  expect(registry.getRegisteredAddresses()).toEqual(addresses);
  expect(w.store.document.captureHistory()).toEqual(history);
  expect(materialize).toHaveBeenCalledTimes(calls);
  expect(getProblem(problemId)).toBeUndefined();
});

it('2675 9.6: old log without restore fields and record-only layout restore retain model-root behavior', options, async () => {
  const w = await ready();
  expect(rootOf(w).parent?.name).toBe('Layout2650');
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  const op = lastRemove(w);
  delete op.parentAddress; delete op.siblingIndex; delete op.liveAssetReference;
  await w.store.undo(); await w.viewer.whenSceneReady();
  expect(rootOf(w).parent).toBe(w.planner.getPlacementParent());
  expect(getAssetReference(rootOf(w))).toBeNull();
  const record = structuredClone(w.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENT_ID)!);
  w.planner.removePlacementById(PLACEMENT_ID); await w.planner.placeFromRecord(record);
  expect(rootOf(w).parent).toBe(w.planner.getPlacementParent());
  expect(getAssetReference(rootOf(w))).toBeNull();
});
