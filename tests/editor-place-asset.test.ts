// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Mesh, Object3D, Vector3 } from 'three';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { getAssetReference, getAssetOverrides, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { isAssetSocket } from '../src/core/engine/rv-asset-socket';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getProblems, missingReferenceProblemId } from '../src/core/hmi/problems-store';
import { isMissingReferencePlaceholder } from '../src/core/engine/rv-missing-reference-placeholder';
import { macroBookOf, macroRecorder, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { editorPlaceAssetFixture, PLACE_ORIGIN, ZONE_ID } from './helpers/editor-place-asset-fixture';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';

let r: Awaited<ReturnType<typeof editorPlaceAssetFixture>>;
const meshes = (root: import('three').Object3D) => { const out: Mesh[] = []; root.traverse(n => { if ((n as Mesh).isMesh) out.push(n as Mesh); }); return out; };
const cleanIndex = () => expect(r.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
const layoutObject = { CatalogId: 'part', Locked: false };
const layoutObjectsInDocument = () => {
  const found: Object3D[] = [];
  r.viewer.currentModelRoot?.traverse(node => {
    if (node.userData.realvirtual?.LayoutObject?.CatalogId === 'part') found.push(node);
  });
  return found;
};
function placed(result: Awaited<ReturnType<typeof r.execute>>) {
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  const value = result.value as { path: string; address: string };
  const node = r.viewer.registry!.getNodeExact(value.path)!;
  expect(node).toBeTruthy(); return { node, ...value };
}
const override = async (node: import('three').Object3D, value: string) => {
  const occurrence = r.viewer.registry!.contentOccurrenceOf(node);
  expect(occurrence).not.toBeNull();
  const inner = r.viewer.registry!.getNodeByAddress(ZONE_ID, occurrence!)!;
  expect(inner).toBeTruthy();
  await r.doc.applyOp({ ...assetOpHeader(), kind: 'setField', nodePath: r.viewer.registry!.getPathForNode(inner)!,
    componentType: 'Zone', fieldName: 'Activation', value, prev: inner.userData.realvirtual?.Zone?.Activation });
};

describe.runIf(__RV_HAS_PRIVATE__)('plan-2730 P1 reference placement', () => {
  beforeEach(async () => { await __clearDraftStoresForTests(); r = await editorPlaceAssetFixture(); }, 30_000);
  afterEach(() => { macroRecorder._resetForTest(); r?.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('T1: root and child placement use full references, indexed ids, geometry and one history step each', async () => {
    for (const parentPath of ['', r.ownPath]) {
      const count = r.doc.document.opCount;
      const p = placed(await r.execute({ parentPath, positionMm: [100, 200, 300], rotationDeg: [0, 90, 0] }));
      expect(getAssetReference(p.node)).toEqual({ assetId: 'part', ...PLACE_ORIGIN });
      expect(p.node.userData.realvirtual.LayoutObject).toEqual(layoutObject);
      expect(p.node.position.toArray()).toEqual([.1, .2, .3]);
      expect(p.address).toBe(`#${identityIdOf(p.node)}`);
      expect(r.viewer.placements.instanceOf(p.node)).not.toBeNull();
      expect(meshes(p.node).length).toBeGreaterThan(0);
      expect(r.doc.document.opCount).toBe(count + 1); cleanIndex();
    }
  });

  it('T1: web_execute records one resolved command line', async () => {
    const tools = new McpCommandTools(() => r.viewer);
    macroRecorder.start(r.doc.document, macroBookOf(r.doc.document), 'Place', { name: r.doc.name });
    const result = JSON.parse(await tools.webExecute('editor.placeAsset', JSON.stringify({ catalogId: 'part', ...PLACE_ORIGIN })));
    expect(result).toMatchObject({ ok: true, recorded: true });
    const stop = macroRecorder.stop()!;
    expect(stop.macro.steps).toHaveLength(1);
    expect(stop.macro.steps[0] as RvMacroCommandStep).toMatchObject({ command: 'editor.placeAsset', args: {
      catalogId: 'part', ...PLACE_ORIGIN, libraryProjectId: null, parentPath: '', name: 'Part', positionMm: [0, 0, 0], rotationDeg: [0, 0, 0],
    } });
    expect(r.doc.document.opCount).toBe(1);
  });

  it('T1: a macro records the actual name when a sibling occupies the default during loading', async () => {
    const resolveBaked = r.viewer.placements.resolveBaked.bind(r.viewer.placements);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const loading = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(r.viewer.placements, 'resolveBaked').mockImplementationOnce(async (...args) => {
      entered(); await gate; return resolveBaked(...args);
    });
    macroRecorder.start(r.doc.document, macroBookOf(r.doc.document), 'Place', { name: r.doc.name });
    const result = new McpCommandTools(() => r.viewer).webExecute('editor.placeAsset',
      JSON.stringify({ catalogId: 'part', ...PLACE_ORIGIN, parentPath: r.ownPath }));
    try {
      await loading;
      await r.doc.applyOp({ ...assetOpHeader(), kind: 'createNode', nodePath: `${r.ownPath}/Part`,
        transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] } });
    } finally { release(); }
    expect(JSON.parse(await result)).toMatchObject({ ok: true, recorded: true });
    const steps = macroRecorder.stop()!.macro.steps;
    expect(steps).toHaveLength(1);
    expect(steps[0] as RvMacroCommandStep).toMatchObject({ command: 'editor.placeAsset', args: {
      parentPath: r.ownPath, name: 'Part_1',
    } });
    expect(r.viewer.registry!.getNodeExact(`${r.ownPath}/Part_1`)).not.toBeNull();
    expect(r.doc.document.opCount).toBe(2); cleanIndex();
  });

  it('serializes two cold-load dispatches with unique names, NodeIds and two ops', async () => {
    const resolveBaked = r.viewer.placements.resolveBaked.bind(r.viewer.placements);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const loading = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(r.viewer.placements, 'resolveBaked').mockImplementation(async (...args) => {
      entered(); await gate; return resolveBaked(...args);
    });
    const count = r.doc.document.opCount;
    let started = 0, bothStarted!: () => void;
    const dispatching = new Promise<void>(resolve => { bothStarted = resolve; });
    const execute = () => commandRegistry.execute('editor.placeAsset', { catalogId: 'part', ...PLACE_ORIGIN, parentPath: r.ownPath }, {
      origin: 'ui', viewer: r.viewer, onRun: () => { if (++started === 2) bothStarted(); },
    });
    const first = execute(), second = execute();
    await Promise.all([loading, dispatching]);
    const countWhileLoading = r.doc.document.opCount;
    release();
    const [a, b] = (await Promise.all([first, second])).map(placed);
    expect(countWhileLoading).toBe(count);
    expect([a.node.name, b.node.name]).toEqual(['Part', 'Part_1']);
    expect(a.path).not.toBe(b.path);
    expect(identityIdOf(a.node)).toBeTruthy(); expect(identityIdOf(b.node)).toBeTruthy();
    expect(identityIdOf(a.node)).not.toBe(identityIdOf(b.node));
    expect(r.doc.document.opCount).toBe(count + 2); cleanIndex();
  });

  it('T2/T3: export and reload retain ids, reference, names, independent overrides and geometry', async () => {
    const a = placed(await r.execute()), b = placed(await r.execute());
    expect(a.node.name).toBe('Part'); expect(b.node.name).toBe('Part_1');
    await override(a.node, 'Always');
    expect(getAssetOverrides(b.node)).toBeNull();
    await override(b.node, 'Axis');
    const ids = [identityIdOf(a.node)!, identityIdOf(b.node)!];
    const references = [getAssetReference(a.node), getAssetReference(b.node)];
    const saved = await r.save();
    const savedNodes = parseGlbChunks(saved).json.nodes as Array<{ extras?: { realvirtual?: {
      NodeId?: string; LayoutObject?: Record<string, unknown>;
    } } }>;
    for (const id of ids) {
      expect(savedNodes.find(n => n.extras?.realvirtual?.NodeId === id)?.extras?.realvirtual?.LayoutObject).toEqual(layoutObject);
    }
    await r.reload(saved);
    const restored = ids.map(id => r.viewer.registry!.getNodeByAddress(id)!);
    expect(restored.map(n => n.name)).toEqual(['Part', 'Part_1']);
    expect(restored.map(getAssetReference)).toEqual(references);
    expect(getAssetOverrides(restored[0])?.byAddress[`#${ZONE_ID}`]).toMatchObject({ Zone: { Activation: 'Always' } });
    expect(getAssetOverrides(restored[1])?.byAddress[`#${ZONE_ID}`]).toMatchObject({ Zone: { Activation: 'Axis' } });
    for (const node of restored) {
      expect(node.userData.realvirtual.LayoutObject).toMatchObject(layoutObject);
      if ('Label' in node.userData.realvirtual.LayoutObject) {
        expect(node.userData.realvirtual.LayoutObject.Label).toBe(node.name);
      }
      expect(meshes(node).length).toBeGreaterThan(0); expect(r.viewer.placements.instanceOf(node)).not.toBeNull();
    }
    cleanIndex();
  });

  it('T4: undo releases content before detaching; redo and redo after save/trash flush preserve identity', async () => {
    const p = placed(await r.execute()), id = identityIdOf(p.node)!;
    const baked = r.viewer.placements.instanceOf(p.node)!.baked;
    await r.doc.undo();
    expect(r.viewer.placements.instanceOf(p.node)).toBeNull(); expect(p.node.children).toHaveLength(0);
    expect(r.viewer.registry!.getNodeByAddress(id)).toBeNull(); expect(r.viewer.registry!.getNodeExact(p.path)).toBeNull(); cleanIndex();
    await r.doc.redo();
    expect(r.viewer.registry!.getNodeByAddress(id)).toBe(p.node); expect(r.viewer.placements.instanceOf(p.node)!.baked).toBe(baked); cleanIndex();
    await r.doc.undo(); await r.save(); r.doc.executor.flushTrash(); await r.doc.redo();
    const restored = r.viewer.registry!.getNodeByAddress(id)!;
    expect(restored).toBeTruthy(); expect(meshes(restored).length).toBeGreaterThan(0);
    expect(r.viewer.placements.instanceOf(restored)!.baked).toBe(baked); cleanIndex();
  });

  it('T4: JSON draft replay preserves the minted NodeId and authored reference', async () => {
    const p = placed(await r.execute({ parentPath: r.ownPath }));
    const id = identityIdOf(p.node)!;
    const log = JSON.parse(JSON.stringify(r.doc.document.ops)) as RvAssetOp[];
    expect(log[0]).toMatchObject({ kind: 'placeReference', idMap: { node: id } });
    await r.reload(r.base);
    const replay = new RvDocument({ id: 'draft-place', name: 'Draft', mode: 'asset', executor: {
      applyForward: op => r.doc.executor.applyForward(op as RvAssetOp),
      applyInverse: op => r.doc.executor.applyInverse(op as RvAssetOp),
    } });
    try {
      await replay.replayOps(log);
      const restored = r.viewer.registry!.getNodeByAddress(id)!;
      expect(restored).toBeTruthy(); expect(restored.name).toBe('Part');
      expect(getAssetReference(restored)).toEqual({ assetId: 'part', ...PLACE_ORIGIN });
      expect(restored.userData.realvirtual.LayoutObject).toEqual(layoutObject);
      expect(meshes(restored).length).toBeGreaterThan(0); cleanIndex();
      expect(replay.opCount).toBe(1);
    } finally { replay.dispose(); }
  });

  it('T4: a materialization failure records no op and removes the new node', async () => {
    vi.spyOn(r.viewer.placements, 'reconcileSocket').mockRejectedValueOnce(new Error('late load failure'));
    expect(await r.execute()).toMatchObject({ ok: false });
    expect(r.doc.document.opCount).toBe(0); expect(r.viewer.registry!.getNodeExact(`${r.rootPath}/Part`)).toBeNull(); cleanIndex();
    expect(layoutObjectsInDocument()).toHaveLength(0);
  });

  it('T5: placed geometry uses the bake pick backend beside authoring arenas, through undo/redo; no socket UI', async () => {
    const arena = r.arena;
    if (!arena) throw new Error('editor arena missing');
    const count = arena.ops.counters.reconcile;
    const p = placed(await r.execute());
    const pick = () => r.viewer.raycastManager!.raycastRay(new Vector3(0, 0, 3), new Vector3(0, 0, -1));
    r.viewer.scene.updateMatrixWorld(true);
    expect(pick()?.path).toBe(p.path);
    expect(p.node.userData.realvirtual.LayoutObject).toEqual(layoutObject);
    expect(layoutObjectsInDocument()).toEqual([p.node]);
    expect(arena.ops.counters.reconcile).toBe(count + 1);
    // Placed content already has baked chunks; the editor only batches OWN meshes.
    for (const mesh of meshes(p.node)) expect(arena.manager.refOf(mesh)).toBeUndefined();
    expect(isAssetSocket(p.node)).toBe(false); expect(p.node.userData.realvirtual?.AssetSocket).toBeUndefined();
    await r.doc.undo(); expect(pick()).toBeNull(); cleanIndex();
    const ancestors: Object3D[] = [];
    p.node.traverseAncestors(node => ancestors.push(node));
    expect(ancestors).not.toContain(r.viewer.currentModelRoot);
    expect(layoutObjectsInDocument()).toHaveLength(0);
    await r.doc.redo(); r.viewer.scene.updateMatrixWorld(true); expect(pick()?.path).toBe(p.path); cleanIndex();
    expect(layoutObjectsInDocument()).toEqual([p.node]);
    expect(p.node.userData.realvirtual.LayoutObject).toEqual(layoutObject);
  });

  it('a filled editor socket keeps its inner pick target and receives no LayoutObject', async () => {
    const host = new Group(); host.name = 'SocketHost';
    const socketNode = new Object3D(); socketNode.name = 'Socket';
    socketNode.userData.realvirtual = { AssetSocket: {} };
    setNodeId(socketNode, 'nid-editor-filled-socket');
    setAssetReference(socketNode, { assetId: 'part', ...PLACE_ORIGIN });
    host.add(socketNode);
    await r.reload(await objectToGlb(host));

    const socket = r.viewer.registry!.getNodeByAddress('nid-editor-filled-socket')!;
    expect(socket).toBeTruthy(); expect(isAssetSocket(socket)).toBe(true);
    expect(getAssetReference(socket)).toEqual({ assetId: 'part', ...PLACE_ORIGIN });
    expect(r.viewer.placements.instanceOf(socket)).not.toBeNull();
    expect(meshes(socket).length).toBeGreaterThan(0);
    const occurrence = r.viewer.registry!.contentOccurrenceOf(socket);
    expect(occurrence).not.toBeNull();
    const inner = r.viewer.registry!.getNodeByAddress(ZONE_ID, occurrence!)!;
    expect(inner).toBeTruthy();
    const innerPath = r.viewer.registry!.getPathForNode(inner)!;
    expect(innerPath).not.toBe(r.viewer.registry!.getPathForNode(socket));
    const pick = () => r.viewer.raycastManager!.raycastRay(new Vector3(0, 0, 3), new Vector3(0, 0, -1));
    r.viewer.scene.updateMatrixWorld(true);
    const before = pick()?.path;
    // Socket references do not carry the LayoutObject marker used by rule 15a.
    expect(before).toBe(innerPath);
    expect(socket.userData.realvirtual.LayoutObject).toBeUndefined();

    const p = placed(await r.execute({ positionMm: [5000, 0, 0] }));
    expect(p.node.userData.realvirtual.LayoutObject).toEqual(layoutObject);
    r.viewer.scene.updateMatrixWorld(true);
    expect(pick()?.path).toBe(before);
    expect(socket.userData.realvirtual.LayoutObject).toBeUndefined(); cleanIndex();
  });

  it.each([
    { reload: false, parent: false }, { reload: false, parent: true },
    { reload: true, parent: false }, { reload: true, parent: true },
  ])('T13 B2: delete/undo and save release nested instances (reload=$reload, parent=$parent)', async ({ reload, parent }) => {
    const p = placed(await r.execute({ catalogId: 'assembly', parentPath: r.ownPath }));
    const id = identityIdOf(p.node)!;
    // The part is also used by a standing sibling: releasing the assembly
    // must not dispose shared chunks or strand that sibling's registrations.
    const siblingId = identityIdOf(placed(await r.execute({ positionMm: [5000, 0, 0] })).node)!;
    if (reload) await r.reload(await r.save());
    const registry = r.viewer.registry!;
    const root = registry.getNodeByAddress(id)!;
    const sibling = registry.getNodeByAddress(siblingId)!;
    const siblingInstance = r.viewer.placements.instanceOf(sibling)!;
    const roots = r.viewer.bakeRegistry.instanceRootsUnder(root);
    expect(roots).toHaveLength(2);
    const instances = roots.map(node => r.viewer.placements.instanceOf(node)!);
    const addresses: Array<{ address: string; node: Object3D }> = [];
    root.traverse(node => { const address = registry.getAddressForNode(node); if (address) addresses.push({ address, node }); });
    const forwardAddresses = roots.map(node => ({ node, occurrence: registry.contentOccurrenceOf(node)!, rootId: registry.contentRootIdOf(node)! }));
    const path = parent ? registry.getPathForNode(root.parent!)! : registry.getPathForNode(root)!;
    const remove = () => commandRegistry.execute('editor.delete', { paths: path, force: true }, { origin: 'ui', viewer: r.viewer });
    expect(await remove()).toMatchObject({ ok: true });
    for (let i = 0; i < roots.length; i++) expect(r.viewer.placements.instanceOf(roots[i])).toBe(instances[i]);
    for (const { address } of addresses) expect(registry.getNodeByAddress(address.split('#')[1], address.split('#')[0])).toBeNull();
    cleanIndex();
    await r.doc.undo();
    expect(registry.getNodeByAddress(id)).toBe(root);
    for (const { address, node } of addresses) expect(registry.getNodeByAddress(address.split('#')[1], address.split('#')[0])).toBe(node);
    for (const { node, occurrence, rootId } of forwardAddresses) expect(registry.getNodeByAddress(rootId, occurrence)).toBe(node);
    for (const node of roots) expect(meshes(node).length).toBeGreaterThan(0);
    cleanIndex();
    expect(await remove()).toMatchObject({ ok: true });
    const saved = await r.save();
    const savedNodes = parseGlbChunks(saved).json.nodes as Array<{ extras?: { realvirtual?: { NodeId?: string } } }>;
    expect(savedNodes.some(node => node.extras?.realvirtual?.NodeId === id)).toBe(false);
    r.doc.executor.flushTrash(); // the save boundary discards the parked objects
    for (const node of roots) {
      expect(r.viewer.placements.instanceOf(node)).toBeNull();
      expect(r.viewer.bakeRegistry.instanceOf(node)).toBeNull();
      expect(registry.getPathForNode(node)).toBeNull();
    }
    for (const { node } of addresses) expect(registry.getAddressForNode(node)).toBeNull();
    for (const { occurrence } of forwardAddresses) expect(registry.getRegisteredOccurrences()).not.toContain(occurrence);
    expect(r.viewer.placements.instanceOf(sibling)).toBe(siblingInstance);
    expect(instances.every(instance => instance.released)).toBe(true);
    expect(siblingInstance.released).toBe(false);
    expect(siblingInstance.baked.disposed).toBe(false);
    expect(siblingInstance.baked.instances).toBe(1);
    expect(meshes(sibling).length).toBeGreaterThan(0);
    expect(r.viewer.bakeRegistry.instanceRootsUnder(r.viewer.scene)).toEqual([sibling]);
    expect(r.doc.executor.stashStats.trash).toBe(0); cleanIndex();
    r.doc.executor.flushTrash(); // idempotent
    expect(r.viewer.placements.instanceOf(sibling)).toBe(siblingInstance);
  });

  it('T13: discarding a parent clears disabled and failed recipes, placeholders and Problems', async () => {
    const host = new Group(); host.name = 'Host'; setNodeId(host, 'nid-host');
    const own = new Group(); own.name = 'Own'; setNodeId(own, 'nid-own'); host.add(own);
    for (const [name, assetId, enabled] of [
      ['Live', 'part', true], ['Disabled', 'part', false], ['Failed', 'absent-trash-part', true],
    ] as const) {
      const node = new Object3D(); node.name = name; setNodeId(node, `nid-trash-${name}`);
      setAssetReference(node, { assetId, ...PLACE_ORIGIN, enabled }); own.add(node);
    }
    const standing = new Object3D(); standing.name = 'Standing'; setNodeId(standing, 'nid-trash-standing');
    setAssetReference(standing, { assetId: 'part', ...PLACE_ORIGIN }); host.add(standing);
    await r.reload(await objectToGlb(host));
    const registry = r.viewer.registry!;
    const parent = registry.getNodeByAddress('nid-own')!;
    const disabled = registry.getNodeByAddress('nid-trash-Disabled')!;
    const failed = registry.getNodeByAddress('nid-trash-Failed')!;
    const sibling = registry.getNodeByAddress('nid-trash-standing')!;
    const siblingInstance = r.viewer.placements.instanceOf(sibling)!;
    const subtree = new Set<Object3D>(); parent.traverse(node => subtree.add(node));
    const entries = () => r.viewer.placements.placementEntries().filter(entry => subtree.has(entry.node));
    expect(entries()).toHaveLength(3);
    expect(getAssetReference(disabled)?.enabled).toBe(false);
    expect(r.viewer.placements.instanceOf(disabled)).toBeNull();
    expect(r.viewer.placements.instanceOf(failed)).toBeNull();
    expect(failed.children.some(isMissingReferencePlaceholder)).toBe(true);
    const problemId = missingReferenceProblemId(entries().find(entry => entry.node === failed)!.occurrence);
    expect(getProblems().some(problem => problem.id === problemId)).toBe(true);
    const remove = () => commandRegistry.execute('editor.delete', { paths: registry.getPathForNode(parent)!, force: true }, { origin: 'ui', viewer: r.viewer });
    expect(await remove()).toMatchObject({ ok: true });
    expect(entries()).toHaveLength(3); // parking for undo retains recipes
    await r.doc.undo();
    expect(registry.getNodeByAddress('nid-own')).toBe(parent);
    expect(entries()).toHaveLength(3); cleanIndex();
    expect(await remove()).toMatchObject({ ok: true });
    await r.save(); r.doc.executor.flushTrash();
    expect(entries()).toEqual([]);
    expect(failed.children.some(isMissingReferencePlaceholder)).toBe(false);
    expect(getProblems().some(problem => problem.id === problemId)).toBe(false);
    expect(r.viewer.placements.placementEntries().map(entry => entry.node)).toEqual([sibling]);
    expect(r.viewer.placements.instanceOf(sibling)).toBe(siblingInstance);
    expect(siblingInstance.released).toBe(false); expect(siblingInstance.baked.disposed).toBe(false);
    expect(siblingInstance.baked.instances).toBe(1); cleanIndex();
    r.doc.executor.flushTrash(); expect(entries()).toEqual([]);
  });

  it('T14 B3: a missing inner reference rolls back the already registered outer instance completely', async () => {
    const seen: import('three').Object3D[] = [];
    const off = r.viewer.on('layout-content-added', ({ root }) => seen.push(root));
    try {
      expect(await r.execute({ catalogId: 'broken' })).toMatchObject({ ok: false });
      expect(seen.length).toBeGreaterThan(0); // proves the failure happened AFTER outer registration
      for (const node of seen) { expect(r.viewer.placements.instanceOf(node)).toBeNull(); expect(r.viewer.registry!.getPathForNode(node)).toBeNull(); }
      expect(r.viewer.bakeRegistry.instanceRootsUnder(r.viewer.currentModelRoot!)).toHaveLength(0);
      expect(r.viewer.registry!.getNodeExact(`${r.rootPath}/Broken`)).toBeNull();
      expect(r.doc.document.opCount).toBe(0); expect(r.doc.executor.stashStats.trash).toBe(0); cleanIndex();
      // A failure cannot poison the cache or the next placement's registrations.
      placed(await r.execute()); cleanIndex();
    } finally { off(); }
  });
});
