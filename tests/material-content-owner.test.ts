// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, it, expect } from 'vitest';
import { Group, Scene, Mesh, BoxGeometry, MeshStandardMaterial } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { materialToValue } from '../src/core/editor/rv-asset-material';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

registerComponentSchema('TestContentOwner', {}, { materialIsContent: true });
registerComponentSchema('TestPlainPrimitive', {});
const value = { name: 'Paint', color: '#ff0000', metalness: 0, roughness: 1, opacity: 1, transparent: false };
function fixture() {
  const scene = new Scene(), root = new Group(); root.name = 'Asset'; scene.add(root);
  const mesh = (name: string) => { const m = new Mesh(new BoxGeometry(), new MeshStandardMaterial()); m.name = name; return m; };
  const a = mesh('a'), b = mesh('b'), owner = new Group(), child = mesh('_Shape'), unity = mesh('unity');
  owner.name = 'owner'; owner.userData.realvirtual = { TestContentOwner_2: {} }; owner.add(child);
  unity.userData.realvirtual = { TestContentOwner: {} }; b.userData.realvirtual = { TestPlainPrimitive: {} };
  root.add(a, b, owner, unity);
  const registry = new NodeRegistry(); root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = { scene, registry, currentModelRoot: root, signalStore: null, transportManager: null, drives: [],
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {}, getPlugin() {}, buildMeshBvhsAsync() {},
    selectionManager: { select() {} } };
  return { doc: scratchAssetDocument(viewer), root, a, b, owner, child, unity, path: NodeRegistry.computeNodePath };
}
describe('document material content ownership', () => {
  it('filters once for paint, undo and redo, with one undo step', async () => {
    const f = fixture(), originals = [f.a, f.b, f.child, f.unity].map(m => m.material);
    expect(f.doc.setMaterial([f.path(f.root)], value)).toMatchObject({ painted: 2, contentMeshesSkipped: 2 });
    await f.doc.whenIdle(); expect(f.doc.ops).toHaveLength(1);
    expect(f.child.material).toBe(originals[2]); expect(f.unity.material).toBe(originals[3]);
    await f.doc.undo(); expect(f.a.material).toBe(originals[0]); expect(f.b.material).toBe(originals[1]);
    await f.doc.redo(); expect(f.a.material).not.toBe(originals[0]); expect(f.b.material).not.toBe(originals[1]);
    expect(f.child.material).toBe(originals[2]); expect(f.unity.material).toBe(originals[3]);
    f.doc.dispose();
  });
  it('refuses explicit owners and descendants, including mixed lists, without queueing', async () => {
    const f = fixture();
    for (const n of [f.owner, f.child, f.unity]) {
      expect(f.doc.setMaterial([f.path(n)], value).contentRefusal).toBeTruthy();
      expect(f.doc.setMaterial([f.path(f.a), f.path(n)], value).painted).toBe(0);
    }
    await f.doc.whenIdle(); expect(f.doc.ops).toHaveLength(0);
    expect(f.doc.setMaterial([f.path(f.child)], value, { asContentOwner: true }).painted).toBe(1);
    await f.doc.whenIdle(); expect(f.child.material).not.toBe(f.a.material); f.doc.dispose();
  });
  it('reports only owners and replays an old op without enforcing the new rule', async () => {
    const f = fixture(); f.root.remove(f.a, f.b);
    expect(f.doc.setMaterial([f.path(f.root)], value)).toMatchObject({ painted: 0, contentMeshesSkipped: 2 });
    expect(f.doc.ops).toHaveLength(0);
    await f.doc.applyOp({ ...assetOpHeader(), kind: 'setMaterial', nodePaths: [f.path(f.root)], material: value,
      prev: [{ meshPath: f.path(f.child), material: materialToValue(f.child.material as MeshStandardMaterial) }] });
    expect((f.child.material as MeshStandardMaterial).color.getHexString()).toBe('ff0000'); f.doc.dispose();
  });
  it('keeps an owner below a painted mesh out of paint, redo and undo (a mesh path is not re-expanded)', async () => {
    const f = fixture(), housing = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    housing.name = 'housing'; f.root.add(housing); housing.add(f.unity);
    const reg = (f.doc as unknown as { viewer: { registry: NodeRegistry } }).viewer.registry;
    f.root.traverse(n => reg.registerNode(NodeRegistry.computeNodePath(n), n));
    const og = housing.material, ou = f.unity.material;
    expect(f.doc.setMaterial([f.path(housing)], value)).toMatchObject({ painted: 1, contentMeshesSkipped: 1 });
    await f.doc.whenIdle(); expect(housing.material).not.toBe(og); expect(f.unity.material).toBe(ou);
    await f.doc.undo(); expect(housing.material).toBe(og); expect(f.unity.material).toBe(ou);
    await f.doc.redo(); expect(housing.material).not.toBe(og); expect(f.unity.material).toBe(ou);
    f.doc.dispose();
  });
  it('a component without the capability is painted through an ancestor as before', async () => {
    const f = fixture();
    expect(f.doc.setMaterial([f.path(f.b)], value)).toMatchObject({ painted: 1, contentMeshesSkipped: 0 });
    f.doc.dispose();
  });
});
