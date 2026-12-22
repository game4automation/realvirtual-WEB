// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document, NodeIO } from '@gltf-transform/core';
import { Scene, Vector3, type Object3D } from 'three';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { clearProblem, getProblem, getProblems } from '../src/core/hmi/problems-store';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { auditReferences } from '../src/core/engine/rv-reference-audit';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { targetEdit } from '../src/core/hmi/rv-ik-target-edit-external';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).reverse().forEach(f => f());
  clearProblem('ik-insert-point');
  ikEditStore.clear(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  releaseAllAxes(); resetSlotAuthority(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function rig() {
  // The editor names points with Date.now; successive clicks need distinct names.
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now++);
  const r = await robotQuickDocumentRig(); cleanups.push(r.dispose);
  // plan-2520: Insert/Delete in the point window dispatch ik.target.insert / ik.target.remove through
  // the registry. The rig has no uiRegistry, so register the descriptors the robot feature registers,
  // and settle on the dispatched command (its lazy impl import runs before the document queue).
  for (const d of robotPathCommandDescriptors()) if (!commandRegistry.get(d.id)) commandRegistry.register(d);
  const tools = robotTools.current!, dispatch = tools.command.bind(tools), pending: Promise<unknown>[] = [];
  tools.command = (...a: Parameters<typeof dispatch>) => { const p = dispatch(...a); pending.push(p); return p; };
  cleanups.push(() => { tools.command = dispatch; });
  const settle = async () => {
    while (pending.length) await Promise.allSettled(pending.splice(0));
    await whenDocumentSettled(r.store);
  };
  // robotEditorRig puts the original target directly under the Three.js Scene,
  // whose canonical registry path is ''. addPathpoint refuses that empty parent
  // path before it queues any edit. Match the existing external-axis-gizmo insert
  // tests: keep the authored point under its named IKPath, without creating an op
  // or marking the original point __rvAdded (Delete must retain original nodes).
  const originalAddress = r.registry.getAddressForNode(r.a.target.node);
  r.a.path.node.attach(r.a.target.node);
  r.registry.recomputePathsForSubtrees([r.a.target.node]);
  r.scene.updateMatrixWorld(true);
  r.a.path.rebuildTargets(r.registry);
  expect(r.registry.getAddressForNode(r.a.target.node)).toBe(originalAddress);
  expect(r.a.path.targets).toEqual([r.a.target]);
  expect(r.doc.opCount).toBe(0);
  const raw = () => r.a.path.node.userData.realvirtual.IKPath.Path as Array<Record<string, unknown>>;
  const addresses = () => r.a.path.targets.map(t => r.registry.getAddressForNode(t.node));
  const select = async (node: Object3D) => {
    await settle();
    const path = r.registry.getPathForNode(node)!;
    r.select(path);
    expect(ikEditStore.getController()).not.toBeNull();
    expect(ikEditStore.getSnapshot()?.path).toBe(path);
    expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
    const candidate = r.probe.candidates.find(c => c.node === node);
    expect(candidate).toBeDefined();
    expect(r.probe.mayEdit(candidate!)).toBe(true);
  };
  const insert = async (where: 'before' | 'after', node = r.a.target.node) => {
    await select(node);
    const sourceIndex = r.a.path.targets.findIndex(t => t.node === node);
    expect(sourceIndex).toBeGreaterThanOrEqual(0);
    expect(r.registry.getPathForNode(node.parent!)).toBeTruthy();
    const previous = new Set(r.registry.getAll<RVIKTarget>('IKTarget').map(t => t.instance.node));
    ikEditStore.getController()!.addPoint(where);
    // This drains the whole enqueueDocumentEdit job, including its awaited
    // target-edit adapter import, through the facade's underlying RvDocument.
    await settle();
    const added = r.registry.getAll<RVIKTarget>('IKTarget').filter(t => !previous.has(t.instance.node));
    expect(added).toHaveLength(1);
    const inserted = added[0].instance.node;
    const ref = raw()[sourceIndex + (where === 'after' ? 1 : 0)];
    // Regression boundary for every insert scenario: HEAD creates the node but
    // fails HERE on its stored { path: ... }, before later undo/delete/reload work.
    expect(ref, 'Inserted IKPath entry must not store a path').not.toHaveProperty('path');
    expect(ref).toEqual({ type: 'ComponentReference', componentType: 'IKTarget',
      address: r.registry.getAddressForNode(inserted) });
    return inserted;
  };
  const remove = async (node: Object3D) => {
    await select(node);
    await ikEditStore.getController()!.deleteTarget();
    await settle();
  };
  const clean = () => {
    expect(r.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(auditReferences(r.registry).counts.unresolved).toBe(0);
    expect(raw().map(ref => ref.address)).toEqual(addresses());
  };
  return { ...r, raw, addresses, select, insert, remove, clean, settle };
}

/** Same authored-data GLB round trip as ik-target-remove-keepnode.node.test.ts;
 * reload runs the production loader and destructive bake, including reference auditing. */
async function bytesOf(root: Object3D) {
  // Test encoder, not the production GLB save path; reload uses the production loader.
  const doc = new Document(), buffer = doc.createBuffer();
  const positions = doc.createAccessor().setType('VEC3')
    .setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0])).setBuffer(buffer);
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', positions));
  const encode = (node: Object3D): ReturnType<Document['createNode']> => {
    const extras = structuredClone(node.userData); delete extras.__rvAdded;
    const id = identityIdOf(node);
    if (id) extras.realvirtual = { ...extras.realvirtual, NodeId: id };
    const n = doc.createNode(node.name).setTranslation(node.position.toArray())
      .setRotation(node.quaternion.toArray()).setScale(node.scale.toArray()).setExtras(extras);
    if (node === root) n.setMesh(mesh);
    for (const child of node.children) n.addChild(encode(child));
    return n;
  };
  doc.createScene().addChild(encode(root));
  return (await new NodeIO().writeBinary(doc)).slice().buffer as ArrayBuffer;
}

describe('plan-2459 A1/A2: point-window insertion stores identity', () => {
  it.each(['before', 'after'] as const)('insert %s without a solution at the new pose is born on the source pose with its replay angles (tutorial 11.12.)', async where => {
    const r = await rig(), source = r.a.target.node;
    // The new pose has no solution (unreachable, or no live solver claim): HEAD stored AxisPos: [] and Run skipped the point.
    vi.spyOn(targetEdit, 'insert').mockReturnValue({ AxisPos: [] });
    const sourceAngles = [...(source.userData.realvirtual.IKTarget.AxisPos as number[])];
    expect(sourceAngles).toHaveLength(6);
    const inserted = await r.insert(where);
    expect(inserted.userData.realvirtual.IKTarget.AxisPos).toEqual(sourceAngles);
    const target = r.a.path.targets.find(t => t.node === inserted)!;
    expect(target.hasReplayAngles(6)).toBe(true);
    r.scene.updateMatrixWorld(true);
    const a = new Vector3().setFromMatrixPosition(source.matrixWorld), b = new Vector3().setFromMatrixPosition(inserted.matrixWorld);
    expect(b.distanceTo(a)).toBeLessThan(1e-9);
    r.clean();
  });

  it('undo of a pose edit re-seeds the robot preview of the active point, like a reselect (tutorial 11.12.)', async () => {
    const r = await rig(), node = r.a.target.node;
    await r.select(node);
    const drives = r.a.robot.getAxisDrives(), shown = drives.map(d => d.currentPosition);
    const x = ikEditStore.getSnapshot()!.poseMm[0];
    await ikEditStore.getController()!.setPose('x', x + 50);
    await r.settle();
    expect(r.doc.canUndo()).toBe(true);
    // The preview pose the edit left behind (the robot showing the moved point).
    for (const d of drives) { d.currentPosition = 42; d.applyToNode(); }
    await r.doc.undo();
    await r.settle(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(ikEditStore.getSnapshot()!.poseMm[0]).toBeCloseTo(x, 1);
    expect(drives.map(d => d.currentPosition)).toEqual(shown);
  });

  it('failed insert rolls back the new node without growing undo history, reports the reason and resets edit state', async () => {
    const r = await rig(), node = r.a.target.node;
    await r.select(node);
    const prev = structuredClone(r.raw()), nodes = r.registry.getAll<RVIKTarget>('IKTarget').map(t => t.instance.node);
    const children = [...node.parent!.children], ops = [...r.doc.ops], count = r.doc.opCount;
    const canUndo = r.doc.canUndo(), canRedo = r.doc.canRedo();
    const activePath = r.registry.getPathForNode(node)!;
    expect(ikEditStore.getSnapshot()?.reachable).toBe(true);
    const getAddress = r.registry.getAddressForNode.bind(r.registry);
    let refusedNode: Object3D | undefined;
    const addressSpy = vi.spyOn(r.registry, 'getAddressForNode').mockImplementation(target => {
      if (!nodes.includes(target) && target.userData.__rvAdded) { refusedNode = target; return null; }
      return getAddress(target);
    });
    ikEditStore.getController()!.addPoint('after');
    // Let the queue reject normally; Vitest must report any unhandled rejection.
    await r.settle();
    addressSpy.mockRestore();
    expect(refusedNode).toBeDefined();
    expect(refusedNode!.parent).toBeNull();
    expect(node.parent!.children).toEqual(children);
    expect(r.registry.getAll<RVIKTarget>('IKTarget').map(t => t.instance.node)).toEqual(nodes);
    expect(r.doc.opCount).toBe(count); expect(r.doc.ops).toEqual(ops);
    expect(r.doc.canUndo()).toBe(canUndo); expect(r.doc.canRedo()).toBe(canRedo);
    expect(r.raw()).toEqual(prev); expect(r.a.path.targets).toEqual([r.a.target]); r.clean();
    expect(ikEditStore.getSnapshot()).toMatchObject({ path: activePath, reachable: false });
    expect(ikEditStore.getController()).not.toBeNull();
    expect(getProblem('ik-insert-point')).toMatchObject({ code: 'ik-insert-point-create', severity: 'error',
      detail: 'The inserted path point could not be created' });
  });

  it.each(['before', 'after'] as const)('insert %s stores an address and keeps order through a second insert and undo/redo', async where => {
    const r = await rig(), original = r.registry.getAddressForNode(r.a.target.node)!;
    const first = await r.insert(where), firstAddress = r.registry.getAddressForNode(first)!;
    const index = where === 'before' ? 0 : 1;
    expect(firstAddress).toMatch(/^#[^#]+$/);
    expect(r.raw()[index]).toEqual({ type: 'ComponentReference', componentType: 'IKTarget', address: firstAddress });
    expect(r.raw()[index]).not.toHaveProperty('path');
    expect(r.addresses()).toEqual(where === 'before' ? [firstAddress, original] : [original, firstAddress]);
    r.clean();
    const second = await r.insert(where, first), secondAddress = r.registry.getAddressForNode(second)!;
    const expected = where === 'before' ? [secondAddress, firstAddress, original] : [original, firstAddress, secondAddress];
    expect(r.addresses()).toEqual(expected); r.clean();
    await r.doc.undo();
    expect(r.registry.getPathForNode(second)).toBeNull();
    expect(r.addresses()).toEqual(where === 'before' ? [firstAddress, original] : [original, firstAddress]); r.clean();
    await r.doc.redo(); expect(r.addresses()).toEqual(expected); r.clean();
  });

  it.each(['before', 'after'] as const)('insert %s is one undo step for both node and path entry', async where => {
    const r = await rig(), prev = structuredClone(r.raw());
    const node = await r.insert(where), path = r.registry.getPathForNode(node)!;
    const address = r.registry.getAddressForNode(node)!;
    expect(r.doc.opCount).toBe(1);
    expect(r.doc.ops[0]).toMatchObject({ kind: 'composite', ops: [{ kind: 'addNode' }, { kind: 'setField' }] });
    await r.doc.undo();
    expect(r.registry.getNode(path)).toBeNull(); expect(r.raw()).toEqual(prev); r.clean();
    await r.doc.redo();
    const restored = r.registry.getNode(path)!;
    expect(restored).not.toBeNull(); expect(r.registry.getAddressForNode(restored)).toBe(address);
    expect(r.a.path.targets[where === 'before' ? 0 : 1].node).toBe(restored);
    expect(r.doc.opCount).toBe(1); r.clean();
  });

  it('insert after -> Delete -> undo restores the node and the same path index without dangling entries', async () => {
    const r = await rig(), node = await r.insert('after');
    const path = r.registry.getPathForNode(node)!, address = r.registry.getAddressForNode(node)!;
    const prev = structuredClone(r.raw());
    await r.remove(node);
    expect(r.doc.opCount).toBe(2);
    expect(r.registry.getNode(path)).toBeNull();
    expect(r.raw()).toHaveLength(1); expect(r.raw().some(ref => ref.address === address)).toBe(false); r.clean();
    await r.doc.undo();
    const restored = r.registry.getNode(path)!;
    expect(restored).not.toBeNull(); expect(r.registry.getAddressForNode(restored)).toBe(address);
    expect(r.raw()).toEqual(prev); expect(r.a.path.targets[1].node).toBe(restored); r.clean();
    await r.doc.redo();
    expect(r.registry.getNode(path)).toBeNull(); expect(r.raw()).toHaveLength(1); r.clean();
  });

  it('Delete on an original point retains its node and undoes/redoes path membership', async () => {
    const r = await rig(), node = r.a.target.node, path = r.registry.getPathForNode(node)!;
    await r.remove(node);
    expect(r.registry.getNode(path)).toBe(node); expect(r.raw()).toEqual([]); r.clean();
    await r.doc.undo(); expect(r.a.path.targets[0].node).toBe(node); r.clean();
    await r.doc.redo(); expect(r.registry.getNode(path)).toBe(node); expect(r.raw()).toEqual([]); r.clean();
  });

  it('rejects path-form membership and restores the repaired address on undo after Delete', async () => {
    const r = await rig(), node = r.a.target.node, path = r.registry.getPathForNode(node)!;
    const addressed = structuredClone(r.raw());
    const legacy = [{ type: 'ComponentReference', path }];
    r.a.path.node.userData.realvirtual.IKPath.Path = structuredClone(legacy);
    r.a.path.rebuildTargets(r.registry);
    expect(node.userData.__rvAdded).toBeUndefined();
    expect(r.a.path.targets).toEqual([]);
    const problem = getProblems().find(p => p.code === 'robot-reference-path' && p.detail?.includes(path));
    expect(problem).toMatchObject({ severity: 'error' });
    expect(r.raw()).toEqual(legacy);
    r.a.path.node.userData.realvirtual.IKPath.Path = structuredClone(addressed);
    r.a.path.rebuildTargets(r.registry);
    expect(getProblems().some(p => p.id === problem!.id)).toBe(false);
    expect(r.a.path.targets).toEqual([r.a.target]);
    expect(r.registry.storedNode(r.a.path.node, r.raw()[0])).toBe(node);
    expect(auditReferences(r.registry).counts.unresolved).toBe(0);
    await r.remove(node);
    expect(r.registry.getNode(path)).toBe(node);
    expect(r.raw()).toEqual([]); expect(r.a.path.targets).toEqual([]);
    expect(r.doc.opCount).toBe(1); r.clean();
    await r.doc.undo();
    expect(r.registry.getNode(path)).toBe(node);
    expect(r.raw()).toEqual(addressed); expect(r.a.path.targets).toEqual([r.a.target]);
    expect(auditReferences(r.registry).counts.unresolved).toBe(0);
    expect(r.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    await r.doc.redo();
    expect(r.registry.getNode(path)).toBe(node);
    expect(r.raw()).toEqual([]); expect(r.a.path.targets).toEqual([]); r.clean();
  });

  it('GLB save/reload keeps inserted identities and order after undo/redo without I4 unresolved references', async () => {
    const r = await rig(), first = await r.insert('before');
    await r.insert('after', first);
    await r.doc.undo(); await r.doc.redo(); r.clean();
    const expected = r.addresses(), refs = structuredClone(r.raw());
    const loaded = await loadBakedGLB('insert-identity.glb', new Scene(), { data: await bytesOf(r.scene) });
    cleanups.push(() => {
      for (const type of ['IKPath', 'RobotIK']) {
        for (const { instance } of loaded.registry.getAll<{ dispose(): void }>(type)) instance.dispose();
      }
    });
    const path = loaded.registry.getAll<RVIKPath>('IKPath').find(p => p.instance.node.name === r.a.path.node.name)!.instance;
    expect(path.node.userData.realvirtual.IKPath.Path).toEqual(refs);
    expect(path.targets.map(t => loaded.registry.getAddressForNode(t.node))).toEqual(expected);
    expect(auditReferences(loaded.registry).counts.unresolved).toBe(0);
    expect(loaded.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    for (const ref of path.node.userData.realvirtual.IKPath.Path) expect(ref).not.toHaveProperty('path');
  });
});
