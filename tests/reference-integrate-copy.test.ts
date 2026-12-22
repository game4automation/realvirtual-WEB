// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** The real editor executor must await lazy archive preparation before recording cloneNode. */
import { describe, expect, it, vi } from 'vitest';
import { Group, Scene, type Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { setAssetReference, setAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { integrateReferenceNode, integrationContextOf } from '../src/core/engine/rv-reference-integrate';
import { deriveLevelIds } from '../src/core/engine/rv-reference-integrate-map';
import { decodeBinding, canonicalJson } from '../src/core/engine/rv-integrated-reference';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const importGate = vi.hoisted(() => ({ entered: null as null | (() => void), wait: null as null | Promise<void> }));
vi.mock('../src/core/engine/rv-integrated-reference-copy', async importOriginal => {
  importGate.entered?.();
  if (importGate.wait) await importGate.wait;
  return importOriginal<typeof import('../src/core/engine/rv-integrated-reference-copy')>();
});

function node(id: string, name = id): Group { const n = new Group(); n.name = name; setNodeId(n, id); return n; }
function fixture() {
  const scene = new Scene(); const root = node('doc', 'Document'); scene.add(root);
  const group = node('group', 'Group'); const p = node('p', 'Part'); setAssetReference(p, { assetId: 'part' }); group.add(p); root.add(group);
  const part = node('r'); const leaf = node('x', 'Leaf'); leaf.userData.realvirtual.RefHolder = { Target: { type: 'ComponentReference', address: '#x' } }; part.add(leaf);
  setAssetOverrides(p, { byAddress: { '#x': { RefHolder: { Target: { type: 'ComponentReference', address: 'p#x' } } } } });
  const result = integrateReferenceNode({ root, placement: p, payload: part, sourceSha256: 'part-sha', payloadSha256: 'payload', integratedAt: '2026-11-25', recursive: false });
  root.userData.realvirtual.IntegratedSources = result.sources;
  const registry = new NodeRegistry(); root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n)); registry.registerDocument(root);
  const viewer = { scene, registry, signalStore: null, transportManager: null, currentModelRoot: root, drives: [],
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {}, getPlugin: () => undefined,
    instancePickIndex: undefined, buildMeshBvhsAsync() {}, selectionManager: { select() {} },
  } as unknown as RVViewer;
  return { root, group, p, result, registry, viewer };
}

describe('cloneNode of integrated content through the editor document', () => {
  it('refuses a document replaced while its first lazy copy import is pending', async () => {
    const f = fixture(); const doc = scratchAssetDocument(f.viewer);
    let release!: () => void; let entered!: () => void;
    importGate.wait = new Promise<void>(resolve => { release = resolve; });
    const importing = new Promise<void>(resolve => { entered = resolve; }); importGate.entered = entered;
    const before = canonicalJson(f.group.toJSON());
    try {
      const copying = doc.cloneNode('Document/Group');
      const refused = expect(copying).rejects.toThrow('The document changed while preparing the copy');
      await importing;
      const replacement = node('replacement', 'Replacement');
      f.root.removeFromParent(); f.viewer.scene.add(replacement);
      const registry = new NodeRegistry(); registry.registerNode('Replacement', replacement); registry.registerDocument(replacement);
      Object.assign(f.viewer, { currentModelRoot: replacement, registry });
      release(); await refused;
      expect(doc.document.ops).toEqual([]); expect(canonicalJson(f.group.toJSON())).toBe(before);
      expect(replacement.children).toEqual([]);
      expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    } finally { release(); importGate.entered = null; importGate.wait = null; doc.dispose(); }
  });

  it('copies twice, undoes the second copy, then copies a copy with two neighboring archives and clean indexes throughout', async () => {
    const f = fixture();
    const other = node('p2', 'OtherPart'); setAssetReference(other, { assetId: 'other' }); f.group.add(other);
    const part = node('r2'); part.add(node('y', 'OtherLeaf'));
    const second = integrateReferenceNode({ root: f.root, placement: other, payload: part, sourceSha256: 'other-sha', payloadSha256: '', integratedAt: '2026-11-25', recursive: false });
    Object.assign(f.root.userData.realvirtual.IntegratedSources, second.sources);
    other.traverse(n => f.registry.registerNode(NodeRegistry.computeNodePath(n), n)); f.registry.registerSubtreeIds(other);
    const clean = () => expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    const validate = (path: string) => {
      const copy = f.registry.getNode(path)!; let archives = 0;
      copy.traverse(n => {
        if (!n.userData.realvirtual?.IntegratedReference) return;
        archives++;
        const context = integrationContextOf(n, f.root.userData.realvirtual.IntegratedSources);
        const expected = new Set(deriveLevelIds(identityIdOf(n)!, context.content).values());
        n.traverse(child => expect(expected.has(identityIdOf(child)!)).toBe(true));
      });
      expect(archives).toBe(2); clean();
    };
    const doc = scratchAssetDocument(f.viewer);
    try {
      clean(); const one = await doc.cloneNode('Document/Group'); validate(one);
      const two = await doc.cloneNode('Document/Group'); validate(two);
      const firstRoot = f.registry.getNode(one); const secondRoot = f.registry.getNode(two);
      expect(identityIdOf(firstRoot!)).not.toBe(identityIdOf(secondRoot!));
      await doc.undo(); expect(f.registry.getNode(two)).toBeNull(); expect(f.registry.getNode(one)).toBe(firstRoot); clean();
      await doc.redo(); expect(f.registry.getNode(two)).toBe(secondRoot); clean();
      const third = await doc.cloneNode(one); validate(third);
      expect(identityIdOf(f.registry.getNode(third)!)).not.toBe(identityIdOf(firstRoot!));
      const addresses = f.registry.getRegisteredAddresses(); expect(addresses.length).toBe(new Set(addresses).size);
    } finally { doc.dispose(); }
  });

  for (const removed of [true, false]) it(`refuses an archive with a subsequently ${removed ? 'removed' : 'added'} node before a copy op or index change`, async () => {
    const f = fixture(); const leaf = f.p.getObjectByName('Leaf')!;
    if (removed) { f.registry.unregisterSubtree(leaf); leaf.removeFromParent(); }
    else {
      const extra = node('added', 'Added'); f.p.add(extra);
      f.registry.registerNode(NodeRegistry.computeNodePath(extra), extra); f.registry.registerSubtreeIds(extra);
    }
    const before = canonicalJson(f.root.toJSON()); const addresses = f.registry.getRegisteredAddresses().sort();
    const doc = scratchAssetDocument(f.viewer);
    try {
      expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      await expect(doc.cloneNode('Document/Group')).rejects.toThrow(removed ? /missing node/ : /added node/);
      expect(doc.document.ops).toEqual([]); expect(canonicalJson(f.root.toJSON())).toBe(before);
      expect(f.registry.getRegisteredAddresses().sort()).toEqual(addresses);
      expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    } finally { doc.dispose(); }
  });

  it('copies an enclosing group, records derived ids, and retains the same archive across undo/redo and fresh replay', async () => {
    const f = fixture(); const original = canonicalJson(f.group.toJSON()); const doc = scratchAssetDocument(f.viewer);
    let replayDoc: ReturnType<typeof scratchAssetDocument> | undefined;
    try {
      const path = await doc.cloneNode('Document/Group'); const copy = f.registry.getNode(path)!;
      const copiedPart = copy.getObjectByName('Part')!; const q = identityIdOf(copiedPart)!;
      const derived = deriveLevelIds(q, integrationContextOf(copiedPart, f.result.sources).content);
      const leaf = copiedPart.getObjectByName('Leaf')!;
      expect(identityIdOf(leaf)).toBe(derived.get('x'));
      expect(leaf.userData.realvirtual.RefHolder.Target.address).toBe(`#${derived.get('x')}`);
      expect(decodeBinding(copiedPart.userData.realvirtual.IntegratedReference.Binding)).toMatchObject({
        overrides: { byAddress: { '#x': { RefHolder: { Target: { address: `${q}#x` } } } } },
      });
      const archive = canonicalJson(copiedPart.userData.realvirtual.IntegratedReference);
      const recorded = structuredClone(doc.document.ops.find(op => op.kind === 'cloneNode')!);
      expect(canonicalJson(f.group.toJSON())).toBe(original);
      expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      await doc.undo(); expect(f.registry.getNode(path)).toBeNull();
      expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      await doc.redo(); expect(f.registry.getNode(path)).toBe(copy);
      expect(canonicalJson(copiedPart.userData.realvirtual.IntegratedReference)).toBe(archive);
      expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      const fresh = fixture(); replayDoc = scratchAssetDocument(fresh.viewer); await replayDoc.applyOp(recorded);
      const replay = fresh.registry.getNode(path)!.getObjectByName('Part')!;
      expect(identityIdOf(replay)).toBe(q); expect(canonicalJson(replay.userData.realvirtual.IntegratedReference)).toBe(archive);
      expect(identityIdOf(replay.getObjectByName('Leaf') as Object3D)).toBe(derived.get('x'));
      expect(fresh.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    } finally { replayDoc?.dispose(); doc.dispose(); }
  });
});
