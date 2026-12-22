// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document, NodeIO } from '@gltf-transform/core';
import { Scene, Object3D } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { decideSaveVerb } from '../src/core/editor/rv-save-document';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { loadBakedGLB } from './helpers/load-baked-glb';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { pointConsumers, pointDeletePlan } from '../src/core/engine/rv-point-consumers';
import { registerIKPointBindingProvider } from '../src/core/engine/rv-ik-point-binding';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { auditReferences } from '../src/core/engine/rv-reference-audit';
import { bakeIntoGlb } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { deleteConfirmSnapshot, closeDeleteConfirm } from '../src/core/hmi/delete-confirm-store';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikPointDeleteRefusal, resolveIKPointDeleteArgs } from '../src/core/hmi/ik-point-delete';
import { robotPointDocumentRefusal } from '../src/core/hmi/robot-point-document-gate';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { robotDocumentWriter } from '../src/core/hmi/robot-document-writer';
import { deleteAssetNodes } from '../src/core/editor/rv-asset-point-delete';
import { COMMAND_LOADING_REASON, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { executePointDelete } from '../src/core/hmi/point-delete-view';

// plan-2527: these tests exercise the robotics functions themselves (development stage), i.e. the dev/beta audience.
Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: ['robot.pointBinding'], configurable: true, writable: true });

const cleanup: (() => void)[] = [];
afterEach(() => { closeDeleteConfirm(); ikEditStore.clear(); cleanup.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function rig(added = true, shared = true) {
  const r = await robotQuickDocumentRig(); cleanup.push(r.dispose);
  const pathPath = r.registry.getPathForNode(r.a.path.node)!;
  const node = added ? r.create({ parentPath: pathPath, name: 'Pick', position: [0, .5, 0], quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1], components: { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6] } } }, 'pick')! : r.a.target.node;
  const ref = { type: 'ComponentReference', componentType: 'IKTarget', address: r.registry.getAddressForNode(node)! };
  r.a.path.node.userData.realvirtual.IKPath.Path = [ref]; r.a.path.rebuildTargets(r.registry);
  const otherNode = r.create({ parentPath: r.registry.getPathForNode(r.scene)!, name: 'Program2', position: [0, 0, 0],
    quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { IKPath: {
      RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: r.registry.getAddressForNode(r.a.robot.node)! },
      Path: shared ? [ref, ref] : [],
    } } }, 'program2')!;
  const other = r.registry.componentOn<RVIKPath>(otherNode, 'IKPath')!;
  const args = { targetPath: r.registry.getPathForNode(node)!, pathPath };
  return { ...r, node, ref, other, args,
    execute: (force = false, origin: 'ui' | 'mcp' = 'mcp') => r.commands.execute('ik.target.remove', { ...args, force }, { viewer: r.viewer, origin }),
  };
}

/** Fixture bytes only; deletion is persisted by the production materialiser/baker and reloaded by the production loader. */
async function sourceOf(root: Object3D) {
  const doc = new Document(), buffer = doc.createBuffer(), indices = new Map<string, number>();
  const position = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0])).setBuffer(buffer);
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', position));
  const encode = (node: Object3D): ReturnType<Document['createNode']> => {
    const extras = structuredClone(node.userData); delete extras.__rvAdded;
    extras.realvirtual = { ...extras.realvirtual, NodeId: identityIdOf(node) };
    const n = doc.createNode(node.name).setTranslation(node.position.toArray()).setRotation(node.quaternion.toArray())
      .setScale(node.scale.toArray()).setExtras(extras);
    const path = NodeRegistry.computeNodePath(node);
    indices.set(path, doc.getRoot().listNodes().indexOf(n));
    if (node === root) n.setMesh(mesh);
    for (const child of node.children) n.addChild(encode(child));
    return n;
  };
  doc.createScene().addChild(encode(root));
  return { bytes: await new NodeIO().writeBinary(doc), indices };
}

describe('P4-5 shared point deletion', () => {
  it('refuses tree deletion during an experiment before reading the viewer or touching the document', async () => {
    const applyOp = vi.fn(), withTransaction = vi.fn();
    const lease = acquireRunLease('robot-doc', 'des-batch')!; cleanup.push(() => lease.release());
    for (const force of [false, true]) await expect(deleteAssetNodes({ applyOp, withTransaction }, undefined as never, ['Point'], { force }))
      .rejects.toThrow('experiment-running');
    expect(applyOp).not.toHaveBeenCalled(); expect(withTransaction).not.toHaveBeenCalled();
  });

  it('refuses normal and forced deletes during an experiment before reading the viewer or changing consumers', async () => {
    const r = await rig(), refs = structuredClone(r.other.node.userData.realvirtual.IKPath.Path);
    const lease = acquireRunLease('robot-doc', 'des-batch')!; cleanup.push(() => lease.release());
    for (const force of [false, true]) {
      expect(ikPointDeleteRefusal(undefined as never, { ...r.args, force })).toBe('experiment-running');
      expect(r.commands.enabled('ik.target.remove', { ...r.args, force }, r.viewer)).toEqual({ reason: 'experiment-running' });
      for (const origin of ['ui', 'mcp'] as const) expect(await r.execute(force, origin))
        .toMatchObject({ ok: false, reason: 'experiment-running' });
    }
    expect(r.registry.getNode(r.args.targetPath)).toBe(r.node);
    expect(r.other.node.userData.realvirtual.IKPath.Path).toEqual(refs);
    expect(r.doc.opCount).toBe(0);
    lease.release();
    expect(await r.execute(true)).toMatchObject({ ok: true, value: { nodeDeleted: true } });
  });

  it('rechecks the run lease when a captured robot writer enters its transaction', async () => {
    const r = await rig(), writer = robotDocumentWriter(r.viewer)!;
    const edit = vi.fn(async () => {});
    const pending = writer.withTransaction('Delete point', edit);
    const lease = acquireRunLease('robot-doc', 'des-batch')!; cleanup.push(() => lease.release());
    await expect(pending).rejects.toThrow('experiment-running');
    await expect(writer.setField(r.args.pathPath, 'IKPath', 'Path', [], r.a.path.node.userData.realvirtual.IKPath.Path))
      .rejects.toThrow('experiment-running');
    expect(edit).not.toHaveBeenCalled(); expect(r.doc.opCount).toBe(0);
    expect(r.registry.getNode(r.args.targetPath)).toBe(r.node);
  });

  it('excludes paths inside the deleted subtree from both refusal and cleanup', async () => {
    const r = await rig();
    r.a.path.node.add(r.other.node);
    r.registry.recomputePathsForSubtrees([r.other.node]);
    const plan = pointDeletePlan(r.registry, [r.a.path.node]);
    expect(plan.reason).toBeUndefined(); expect(plan.edits).toEqual([]);
  });

  it('refuses UI and MCP with exactly the enabled reason naming the other path, without changing anything', async () => {
    const r = await rig(), refs = structuredClone(r.a.path.node.userData.realvirtual.IKPath.Path);
    const enabled = r.commands.enabled('ik.target.remove', r.args, r.viewer);
    if (enabled === true) throw new Error('Expected the shared point delete gate');
    expect(enabled).toMatchObject({ reason: expect.stringContaining("path 'Program2'") });
    expect(enabled).not.toMatchObject({ reason: expect.stringContaining("path 'Path0'") });
    for (const origin of ['ui', 'mcp'] as const) expect(await r.execute(false, origin)).toMatchObject({ ok: false, ...enabled });
    expect(r.registry.getNode(r.args.targetPath)).toBe(r.node);
    expect(r.a.path.node.userData.realvirtual.IKPath.Path).toEqual(refs); expect(r.other.targets).toHaveLength(2);
    expect(r.doc.opCount).toBe(0); expect(deleteConfirmSnapshot()).toBeNull();
  });

  it.each([false, true])('force deletes an authored/op-created point (%s), all repeated references, and undoes as one step', async added => {
    const r = await rig(added), address = r.registry.getAddressForNode(r.node);
    expect(await r.execute(true)).toMatchObject({ ok: true, value: { nodeDeleted: true } });
    expect(r.registry.getNode(r.args.targetPath)).toBeNull();
    expect(r.a.path.targets).toEqual([]); expect(r.other.targets).toEqual([]); expect(r.doc.opCount).toBe(1);
    await r.doc.undo();
    const restored = r.registry.getNode(r.args.targetPath)!;
    expect(r.registry.getAddressForNode(restored)).toBe(address);
    expect(r.a.path.targets[0].node).toBe(restored); expect(r.other.targets.map(t => t.node)).toEqual([restored, restored]);
    for (const path of [r.a.path, r.other]) for (const ref of path.node.userData.realvirtual.IKPath.Path) {
      expect(ref.address).toBe(address); expect(ref).not.toHaveProperty('path');
    }
    expect(r.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(auditReferences(r.registry).counts.unresolved).toBe(0);
    await r.doc.redo(); expect(r.registry.getNode(r.args.targetPath)).toBeNull(); expect(r.other.targets).toEqual([]);
  });

  it('persists force deletion through the production GLB baker and reload', async () => {
    // The full production writer uses browser FileReader; supply only that API in Node.
    class Reader {
      result: ArrayBuffer | null = null;
      onloadend: (() => void) | null = null;
      readAsArrayBuffer(blob: Blob) { void blob.arrayBuffer().then(value => { this.result = value; this.onloadend?.(); }); }
    }
    vi.stubGlobal('FileReader', Reader);
    const r = await rig(false), source = await sourceOf(r.scene), address = r.registry.getAddressForNode(r.node)!;
    await r.execute(true); await r.doc.undo(); await r.doc.redo();
    const baked = await bakeIntoGlb(source.bytes, materialise(r.doc.ops), { locate: path => {
      const index = source.indices.get(path); return index === undefined ? null : { kind: 'root', index };
    } });
    expect(baked.removedNodes).toBe(1);
    const loaded = await loadBakedGLB('deleted-point.glb', new Scene(), { data: baked.glb.slice().buffer as ArrayBuffer });
    expect(loaded.registry.getNodeByAddress(address.slice(1))).toBeNull();
    for (const { instance } of loaded.registry.getAll<RVIKPath>('IKPath')) {
      expect(instance.targets).toEqual([]); expect(instance.node.userData.realvirtual.IKPath.Path).toEqual([]);
    }
    expect(auditReferences(loaded.registry).counts.unresolved).toBe(0);
  });

  it('Quick-Edit Delete leaves the scene unchanged until confirmation, then dispatches force', async () => {
    const r = await rig(); r.select(r.args.targetPath);
    expect(ikEditStore.getController()).not.toBeNull();
    await ikEditStore.getController()!.deleteTarget();
    const confirm = deleteConfirmSnapshot();
    expect(confirm?.message).toContain("path 'Program2'"); expect(r.doc.opCount).toBe(0);
    expect(r.registry.getNode(r.args.targetPath)).toBe(r.node);
    await confirm!.onConfirm(); closeDeleteConfirm();
    expect(r.registry.getNode(r.args.targetPath)).toBeNull(); expect(r.doc.opCount).toBe(1);
  });

  it('dispatches a lazy point delete synchronously, then confirms its consumer refusal and dispatches force once', async () => {
    const r = await rig(), id = 'test.point-delete.lazy';
    const descriptor = commandRegistry.get('ik.target.remove')!;
    let release!: () => void;
    const loading = new Promise<void>(resolve => { release = resolve; });
    cleanup.push(commandRegistry.register({ ...descriptor, id, eagerImpl: undefined,
      impl: async () => { await loading; return descriptor.eagerImpl!; } }));
    const execute = vi.spyOn(commandRegistry, 'execute'), preload = vi.spyOn(commandRegistry, 'preload');
    const reason = pointDeletePlan(r.registry, [r.node], { actingPath: r.a.path.node }).reason!;
    expect(reason).toContain("path 'Program2'");
    expect(commandRegistry.enabled(id, r.args, r.viewer)).toEqual({ reason: COMMAND_LOADING_REASON });

    const pending = executePointDelete(r.viewer, id, r.args, 'shortcut');
    expect(execute).toHaveBeenCalledExactlyOnceWith(id, r.args, { viewer: r.viewer, origin: 'shortcut' });
    expect(preload).not.toHaveBeenCalled(); expect(deleteConfirmSnapshot()).toBeNull();
    release(); await pending;

    expect(await execute.mock.results[0].value).toEqual({ ok: false, kind: 'disabled', reason });
    const confirm = deleteConfirmSnapshot()!;
    expect(confirm.message).toContain(reason);
    expect(r.registry.getNode(r.args.targetPath)).toBe(r.node); expect(r.doc.opCount).toBe(0);
    await confirm.onConfirm();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith(id, { ...r.args, force: true }, { viewer: r.viewer, origin: 'shortcut' });
    expect(r.registry.getNode(r.args.targetPath)).toBeNull(); expect(r.doc.opCount).toBe(1);
  });

  it('deletes an unshared added point without a dialog and retains keepNode semantics even with force', async () => {
    const r = await rig(true, false);
    expect(await r.execute()).toMatchObject({ ok: true, value: { nodeDeleted: true } }); expect(deleteConfirmSnapshot()).toBeNull();
    await r.doc.undo();
    expect(await r.commands.execute('ik.target.remove', { pathPath: r.args.pathPath, index: 0, keepNode: true, force: true },
      { viewer: r.viewer, origin: 'mcp' })).toMatchObject({ ok: true, value: { nodeDeleted: false } });
    expect(r.registry.getNode(r.args.targetPath)).not.toBeNull();
  });

  it('cancel and a replaced point while confirmation is open make no edit', async () => {
    const r = await rig(); r.select(r.args.targetPath);
    await ikEditStore.getController()!.deleteTarget(); closeDeleteConfirm();
    expect(r.registry.getNode(r.args.targetPath)).toBe(r.node); expect(r.doc.opCount).toBe(0);
    await ikEditStore.getController()!.deleteTarget();
    const confirm = deleteConfirmSnapshot()!;
    r.registry.unregisterSubtree(r.node); r.node.removeFromParent();
    const replacement = r.create({ parentPath: r.args.pathPath, name: 'Pick', position: [0, 0, 0], quaternion: [0, 0, 0, 1],
      scale: [1, 1, 1], components: { IKTarget: { AxisPos: [0, 0, 0, 0, 0, 0] } } }, 'replacement')!;
    await confirm.onConfirm();
    expect(r.registry.getNode(r.args.targetPath)).toBe(replacement); expect(r.doc.opCount).toBe(0);
  });

  it('finds consumers by address despite duplicate display names, ignoring an unresolved stored address', async () => {
    const r = await rig();
    r.other.node.name = 'Renamed'; r.node.name = r.a.robot.node.name;
    expect(pointConsumers(r.registry, r.node, r.a.path.node).paths).toEqual([r.other]);
    r.other.node.userData.realvirtual.IKPath.Path = [{ type: 'ComponentReference', address: '#missing', path: r.args.targetPath }];
    expect(pointConsumers(r.registry, r.node, r.a.path.node).paths).toEqual([]);
  });

  it('queries optional binding consumers without importing Private and includes undeployed bindings', async () => {
    const r = await rig(true, false);
    cleanup.push(registerIKPointBindingProvider({ robot: () => null, consumers: (_registry, node) => node === r.node ? ['P_Pick'] : [] }));
    expect(pointDeletePlan(r.registry, [r.node], { actingPath: r.a.path.node }).reason).toContain("ST variable 'P_Pick'");
    expect(pointDeletePlan(r.registry, [r.node], { force: true }).reason).toBeUndefined();
  });

  it('resolves target-only force macros to an explicit acting path and keeps the force value', async () => {
    const r = await rig();
    expect(resolveIKPointDeleteArgs(r.registry, { targetPath: r.args.targetPath, force: true }))
      .toEqual({ targetPath: r.registry.getAddressForNode(r.node), pathPath: r.registry.getAddressForNode(r.a.path.node), force: true });
  });

  it.each([true, false])('deletes a writable point independently of point-editor activation (loaded: %s)', async loaded => {
    const r = await rig(true, false);
    if (!loaded) {
      const provider = robotTools.current; robotTools.current = undefined;
      cleanup.push(() => { robotTools.current = provider; });
      vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue('The document is not saveable');
    }
    expect(r.commands.enabled('ik.target.remove', r.args, r.viewer)).toBe(true);
    expect(await r.execute()).toMatchObject({ ok: true, value: { nodeDeleted: true } });
    expect(r.doc.opCount).toBe(1);
  });

  it.each(['read-only', 'transient', 'save-lock', 'test-run-lock'] as const)(
    '%s refuses normal and forced UI/MCP deletion with the original Save reason, before and after feature activation', async kind => {
      const r = await rig(true, false), refs = structuredClone(r.a.path.node.userData.realvirtual.IKPath.Path);
      const reasons = {
        'read-only': 'The open project is read-only.',
        transient: decideSaveVerb({ lineage: 'planner', open: true, transient: true }).reason!,
        'save-lock': 'The document is locked',
        'test-run-lock': 'Stop the test run to teach',
      };
      if (kind === 'read-only') r.backend.writable = false;
      if (kind === 'transient') vi.spyOn(r.store, 'isTransient').mockReturnValue(true);
      if (kind.endsWith('-lock')) {
        const assetDocument = { lockOwner: { kind: kind === 'save-lock' ? 'save' : 'test-run' } };
        setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument } as unknown as EditTarget);
        cleanup.push(() => setActiveEditTarget(null));
      }
      const reason = reasons[kind], provider = robotTools.current;
      cleanup.push(() => { robotTools.current = provider; });
      const tools = new McpRobotTools(() => r.viewer, { registerCommands: false });
      for (const loaded of [true, false]) {
        robotTools.current = loaded ? provider : undefined;
        vi.spyOn(pointEditorDocument, 'refusal').mockImplementation(loaded
          ? robotPointDocumentRefusal : () => 'The document is not saveable');
        // The loaded feature's original authority query defines the existing user text.
        expect(robotPointDocumentRefusal()).toBe(reason);
        for (const force of [false, true]) {
          expect(r.commands.enabled('ik.target.remove', { ...r.args, force }, r.viewer)).toEqual({ reason });
          for (const origin of ['ui', 'mcp'] as const) expect(await r.execute(force, origin))
            .toMatchObject({ ok: false, reason });
          expect(JSON.parse(await tools.removeTarget(r.args.targetPath, r.args.pathPath, undefined, false, force)))
            .toMatchObject({ error: reason });
        }
      }
      expect(r.registry.getNode(r.args.targetPath)).toBe(r.node);
      expect(r.a.path.node.userData.realvirtual.IKPath.Path).toEqual(refs);
      expect(r.doc.opCount).toBe(0);
    });

  it('keeps two placed occurrences with the same file ids and display names separate', () => {
    const registry = new NodeRegistry(), scene = new Scene(); setNodeId(scene, 'root');
    const occurrences = ['left', 'right'].map(id => {
      const placement = new Object3D(); placement.name = id; setNodeId(placement, id);
      placement.userData.realvirtual.AssetReference = {}; scene.add(placement);
      const point = new Object3D(); point.name = 'Pick'; setNodeId(point, 'shared-point-id');
      point.userData.realvirtual.IKTarget = {}; placement.add(point);
      const node = new Object3D(); node.name = 'Program'; setNodeId(node, 'shared-path-id'); placement.add(node);
      node.userData.realvirtual.IKPath = { Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#shared-point-id' }] };
      return { placement, point, path: { node } as RVIKPath };
    });
    registry.registerDocument(scene);
    for (const row of occurrences) registry.registerOccurrence(row.placement, row.placement.name);
    scene.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    for (const row of occurrences) {
      registry.register('IKTarget', NodeRegistry.computeNodePath(row.point), { node: row.point });
      registry.register('IKPath', NodeRegistry.computeNodePath(row.path.node), row.path);
    }
    expect(registry.getAddressForNode(occurrences[0].point)).not.toBe(registry.getAddressForNode(occurrences[1].point));
    expect(pointConsumers(registry, occurrences[0].point).paths).toEqual([occurrences[0].path]);
    expect(pointDeletePlan(registry, [occurrences[0].point], { force: true }).edits.map(edit => edit.node))
      .toEqual([occurrences[0].path.node]);
  });
});
