// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2492 1.2b-2. Node identity 1–7/9/D10, documents-projects 4, component-model 4.
 * Each case states the behavior that distinguishes it from the pre-2b-2 core. No viewer or bake double.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Vector3, type Object3D } from 'three';
import { MAX_REFERENCE_DEPTH, getAssetReference, setAssetOverrides, setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { decodeIdentity, identityIdOf, linkDecodeIdentity } from '../src/core/engine/rv-decode-identity';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { visitReferences } from '../src/core/engine/rv-node-path-rewrite.mjs';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';
import { buildForwardMap, buildInverseMap } from '../src/core/engine/rv-reference-integrate-map';
import { integrateReferenceNode, integrationContextOf, integratedNodeFingerprint } from '../src/core/engine/rv-reference-integrate';
import { carryIntegrationSource, type IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { canonicalJson, decodeBaseline, decodeBinding, decodeSourceIds, type IntegratedSources } from '../src/core/engine/rv-integrated-reference';
import { isStrictDocumentRef, type DocumentScope } from '../src/core/library/library-origin';
import { integrateReferencesIntoTree } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';
import { materialise, type IntegrateReferenceOp } from '../src/core/hmi/scene/rv-scene-edits';
import { RV_SEEDED_NODE_ID_KEY } from '../src/core/engine/rv-authored-keys';
import { clearAllProblems, getProblems, type ProblemInput } from '../src/core/hmi/problems-store';
import { pivotToFloorCenter } from '../src/core/engine/rv-placement-pivot';
import { registerLibrarySourceProvider, type LibrarySource } from '../src/core/library/library-source-registry';

const LIB = { providerId: 'library-projects', sourceId: 'library-A' };
const AT = '2026-11-25T10:00:00.000Z';
afterEach(clearAllProblems);
const ref = (address: string) => ({ type: 'ComponentReference', address });
const rv = (n: Object3D) => n.userData.realvirtual;
function node(id: string, name = id, extras: Record<string, unknown> = {}): Group {
  const n = new Group(); n.name = name; n.userData.realvirtual = structuredClone(extras); setNodeId(n, id); return n;
}
function placement(id: string, asset = id): Group {
  const n = node(id, `Placed ${id}`); setAssetReference(n, { assetId: asset }); return n;
}
function source(tree: Object3D, inner: Record<string, IntegrationSource> = {}, scope: DocumentScope = null, sources: IntegratedSources = {}): IntegrationSource {
  const result: IntegrationSource = { tree, key: `file:${identityIdOf(tree)}`, sourceSha256: `sha:${identityIdOf(tree)}`, scope, sources, inner };
  carryIntegrationSource(result); return result;
}
function document() { const root = node('doc'); const p = placement('p', 'part'); p.name = 'Placed part'; root.add(p, node('external')); return { root, p }; }
function run(src: IntegrationSource, recursive = false, doc = document(), documentScope: DocumentScope = null) {
  const result = integrateReferenceNode({ root: doc.root, placement: doc.p, payload: src.tree, source: src,
    sourceSha256: src.sourceSha256, payloadSha256: 'payload', integratedAt: AT, recursive, documentScope });
  return { ...doc, result };
}
function byId(root: Object3D, id: string): Object3D {
  let found: Object3D | undefined; root.traverse(n => { if (identityIdOf(n) === id) found = n; });
  expect(found, `node ${id}`).toBeDefined(); return found!;
}
function addresses(root: Object3D): string[] {
  const out: string[] = []; root.traverse(n => visitReferences(rv(n), r => { if (r.form === 'address') out.push(r.address!); })); return out;
}
function treeState(root: Object3D): string {
  const rows: unknown[] = []; root.traverse(n => rows.push([n.name, identityIdOf(n), n.userData, n.children.map(identityIdOf)])); return canonicalJson(rows);
}
function recursivePart(): IntegrationSource {
  const last = node('cr'); last.add(node('z', 'Leaf', { X: { v: 1, Follow: ref('#cr') } }));
  const middle = node('br'); middle.add(placement('c', 'last'));
  const first = node('r'); first.add(placement('b', 'middle'), node('link', 'Link', { X: { Target: ref('b/c#z') } }));
  return source(first, { b: source(middle, { c: source(last) }) });
}

/** A real decode record built from raw authored names, before runtime names change. */
function unityPart(): IntegrationSource {
  const scene = new Group(); scene.name = '__root__';
  const part = new Group(); part.name = 'Part'; scene.add(part);
  const names = ['Target', 'Duplicate', 'Duplicate', 'Link'];
  const children = names.map(name => { const n = new Group(); n.name = name; part.add(n); return n; });
  const extras = { realvirtual: { Gripper: {
    Target: { type: 'ComponentReference', path: 'Part/Target', componentType: 'Drive', componentIndex: 2 },
    Missing: { type: 'ComponentReference', path: 'Wrong/Target', componentType: 'Drive' },
    Ambiguous: { type: 'ComponentReference', path: 'Part/Duplicate', componentType: 'Drive' },
    Stored: ref('#absent'),
  }, Kinematic: { Parent: 'Part/Target' } } };
  children[3]!.userData = structuredClone(extras);
  const json = { scene: 0, scenes: [{ nodes: [0] }], nodes: [
    { name: 'Part', children: [1, 2, 3, 4] },
    ...names.map((name, i) => ({ name, ...(i === 3 ? { extras } : {}) })),
  ] };
  const associations = new Map<Object3D, { nodes: number }>([[part, { nodes: 0 }]]);
  children.forEach((n, i) => associations.set(n, { nodes: i + 1 }));
  const identity = decodeIdentity({ scene, parser: { json, associations } })!;
  linkDecodeIdentity(part, identity);
  children[0]!.name = 'Renamed at runtime';
  children[1]!.name = 'Duplicate_1';
  const result = source(part); result.identity = identity; return result;
}

describe('Unity paths use the source file identity exactly once', () => {
  it('uses authored names despite runtime renames, and writes a derived address for ref and declared path fields', () => {
    const src = unityPart(); const old = treeState(src.tree);
    const target = identityIdOf(src.tree.children[0])!;
    const { p, result } = run(src);
    const link = byId(p, d('p', identityIdOf(src.tree.children[3])!));
    expect(rv(link).Gripper.Target).toEqual({ type: 'ComponentReference', address: `#${d('p', target)}`, componentType: 'Drive', componentIndex: 2 });
    expect(rv(link).Kinematic.Parent).toEqual({ address: `#${d('p', target)}` });
    expect(result.unconvertedPathReferences).toBe(0);
    expect(treeState(src.tree)).toBe(old);
  });

  it('retains missing/ambiguous paths verbatim with separate diagnostics and never repairs a stored address by name', () => {
    const src = unityPart(); src.tree.add(node('different-id', 'absent'));
    const { p, result } = run(src);
    const gripper = rv(byId(p, d('p', identityIdOf(src.tree.children[3])!))).Gripper;
    expect(gripper.Missing).toEqual({ type: 'ComponentReference', unresolvedPath: 'Wrong/Target', reason: 'missing', componentType: 'Drive' });
    expect(gripper.Ambiguous).toEqual({ type: 'ComponentReference', unresolvedPath: 'Part/Duplicate', reason: 'ambiguous', componentType: 'Drive' });
    expect(gripper.Stored).toEqual(ref('#absent'));
    expect(result.referenceFindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'reference-missing', path: 'Wrong/Target' }),
      expect.objectContaining({ code: 'reference-ambiguous', path: 'Part/Duplicate' }),
    ]));
    expect(result.unresolvedReferences).toContain('#absent');
  });

  it('without the original identity keeps a path explicitly unresolved rather than resolving it against the new tree', () => {
    const part = node('r'); part.add(node('x', 'Target'), node('link', 'Link', { X: { Target: { type: 'ComponentReference', path: 'Target' } } }));
    const { p, result } = run(source(part));
    expect(rv(byId(p, d('p', 'link'))).X.Target).toEqual({ type: 'ComponentReference', unresolvedPath: 'Target', reason: 'missing' });
    expect(result.referenceFindings).toHaveLength(1);
  });

  it('refuses a missing source address that would accidentally bind to an unrelated document node', () => {
    const part = node('r'); part.add(node('link', 'Link', { X: { Target: ref('#external') } }));
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(part), false, doc)).toThrow(expect.objectContaining({ code: 'integration-reference-collision' }));
    expect(treeState(doc.root)).toBe(before);
  });

  it('the bake bridge exposes both path verdicts as Problems and carries their original spelling', async () => {
    const src = unityPart(); const doc = document();
    await integrateReferencesIntoTree(doc.root, [{ placementId: 'p', state: 'integrate', sourceSha256: src.sourceSha256,
      payloadSha256: 'payload', integratedAt: AT, recursive: false }], () => src.tree, {});
    expect(getProblems()).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'reference-missing', detail: expect.stringContaining('Wrong/Target') }),
      expect.objectContaining({ code: 'reference-ambiguous', detail: expect.stringContaining('Part/Duplicate') }),
    ]));
  });
});

describe('wrapped placements sharing one source', () => {
  const sha = '0123456789abcdef';
  function wrapped(seeded: boolean): IntegrationSource {
    const wrapper = new Group();
    if (seeded) wrapper.userData[RV_SEEDED_NODE_ID_KEY] = 'scene';
    const part = node('part'); part.position.x = 2; part.add(node('leaf')); wrapper.add(part);
    const src = source(wrapper); src.sourceSha256 = sha;
    return src;
  }
  function edits(...ids: string[]) {
    return materialise(ids.map((id, ts): IntegrateReferenceOp => ({
      id, ts, schemaV: 1, kind: 'integrateReference', integratedAt: AT, recursive: false,
      references: [{ address: `#${id}`, sourceSha256: sha, payloadSha256: id }],
    }))).integratedReferences!;
  }
  function checkRestoration(p: Object3D, sources: IntegratedSources, seeded: boolean) {
    const id = identityIdOf(p)!;
    const ctx = integrationContextOf(p, sources);
    expect(ctx.content.rootMergesWithPlacement).toBe(seeded);
    expect(ctx.content.sourceIds).toEqual(seeded ? ['scene', 'part', 'leaf'] : ['part', 'leaf']);
    const inverse = buildInverseMap(ctx);
    expect(inverse.originalOf(`#${id}`)).toEqual({ address: `#${id}` });
    expect(p.children).toHaveLength(1);
    const part = p.children[0]!;
    expect(part.position.x).toBe(2);
    expect(part.children).toHaveLength(1);
    for (const [n, sid] of [[part, 'part'], [part.children[0]!, 'leaf']] as const) {
      expect(identityIdOf(n)).toBe(d(id, sid));
      expect(inverse.originalOf(`#${identityIdOf(n)}`)).toEqual({ address: `${id}#${sid}` });
    }
    expect(buildForwardMap(ctx).map(`${id}#scene`)).toEqual(seeded
      ? { address: `#${id}` } : { address: `${id}#scene`, unresolved: 'unknown-source-id' });
  }

  it('upgrades the saved list and restores both placements with their original ids', async () => {
    const { root, p, result } = run(wrapped(false));
    expect(decodeSourceIds(result.sources[sha])).toEqual(['part', 'leaf']);
    const before = treeState(p);
    const q = placement('q', 'part'); root.add(q);
    const extras = { realvirtual: { IntegratedSources: result.sources } };
    await integrateReferencesIntoTree(root, edits('q'), () => wrapped(true).tree, extras);
    const sources = extras.realvirtual.IntegratedSources;
    expect(decodeSourceIds(sources[sha])).toEqual(['scene', 'part', 'leaf']);
    expect(treeState(p)).toBe(before);
    checkRestoration(p, sources, false);
    checkRestoration(q, sources, true);
  });

  it('keeps the saved merged root when replaying an older payload', async () => {
    const { root, p, result } = run(wrapped(true));
    const q = placement('q', 'part'); root.add(q);
    const extras = { realvirtual: { IntegratedSources: result.sources } };
    await integrateReferencesIntoTree(root, edits('q'), () => wrapped(false).tree, extras);
    expect(extras.realvirtual.IntegratedSources).toEqual(result.sources);
    checkRestoration(p, extras.realvirtual.IntegratedSources, true);
    checkRestoration(q, extras.realvirtual.IntegratedSources, false);
  });

  it('replays old and new payloads in either order', async () => {
    for (const order of [['p', 'q'], ['q', 'p']]) {
      const { root, p } = document(); const q = placement('q', 'part'); root.add(q);
      const extras = { realvirtual: { IntegratedSources: {} as IntegratedSources } };
      await integrateReferencesIntoTree(root, edits(...order), entry => wrapped(entry.payloadSha256 === 'q').tree, extras);
      checkRestoration(p, extras.realvirtual.IntegratedSources, false);
      checkRestoration(q, extras.realvirtual.IntegratedSources, true);
    }
  });

  it('reconciles nested payloads by their own source and root', () => {
    const outer = node('outer'); outer.add(placement('a', 'part'), placement('b', 'part'));
    const { p, result } = run(source(outer, { a: wrapped(false), b: wrapped(true) }), true);
    checkRestoration(byId(p, d('p', 'a')), result.sources, false);
    checkRestoration(byId(p, d('p', 'b')), result.sources, true);
  });

  it('does not use the outer root to excuse an extra child id', () => {
    const outer = node('outer'); outer.add(placement('a', 'part'), placement('b', 'part'));
    const changed = wrapped(false); changed.tree.children[0]!.add(node('outer'));
    expect(() => run(source(outer, { a: wrapped(false), b: changed }), true))
      .toThrow(expect.objectContaining({ code: 'integration-source-list-conflict' }));
  });

  it('refuses a different extra id and explains how to recover', async () => {
    const extras = { realvirtual: { IntegratedSources: { [sha]: 'j["other","part","leaf"]' } } };
    await expect(integrateReferencesIntoTree(document().root, edits('p'), () => wrapped(true).tree, extras))
      .rejects.toMatchObject({ code: 'integration-source-list-conflict',
        message: expect.stringMatching(/earlier.*01234567.*node ids.*restore.*reopen/i) });
  });
});

describe('scope before folding document overrides', () => {
  it('qualifies source placements and source override values, preserves document values, and leaves the document-scope counterexample unqualified', () => {
    for (const scope of [LIB, null]) {
      const part = node('r'); const b = placement('b', 'inner');
      setAssetOverrides(b, { byAddress: { '#z': { AssetReference: { assetId: 'source-tool' }, X: { Tool: { assetId: 'ordinary-data' }, Target: ref('#x') } } } });
      part.add(node('x', 'X', { X: { Tool: { assetId: 'authored-tool' } } }), b);
      const doc = document(); setAssetOverrides(doc.p, { byAddress: { '#x': { X: { Tool: { assetId: 'document-tool' }, Target: ref('#external') } } } });
      const before = treeState(part);
      const { p } = run(source(part, {}, scope), false, doc);
      const inner = byId(p, d('p', 'b'));
      expect(getAssetReference(inner)).toEqual({ assetId: 'inner', ...(scope ?? {}) });
      expect(rv(inner).AssetOverrides.byAddress['#z'].AssetReference).toEqual({ assetId: 'source-tool', ...(scope ?? {}) });
      expect(rv(inner).AssetOverrides.byAddress['#z'].X.Tool).toEqual({ assetId: 'ordinary-data' });
      expect(rv(inner).AssetOverrides.byAddress['#z'].X.Target).toEqual(ref(`#${d('p', 'x')}`));
      expect(rv(byId(p, d('p', 'x'))).X).toMatchObject({ Tool: { assetId: 'document-tool' }, Target: ref('#external') });
      expect(treeState(part)).toBe(before);
    }
  });

  it('preserves a legacy resolver hint and qualifies only declared document sites from A to B', () => {
    const part = node('r'); const b = placement('b', 'tool');
    rv(b).AssetReference.path = 'legacy/tool.glb';
    const hinted = placement('hinted', 'old-tool');
    Object.assign(rv(hinted).AssetReference, { providerId: 'global', sourceId: 'https://catalog.invalid', path: 'old/tool.glb' });
    part.add(b, hinted, node('data', 'Data', { X: { assetId: 'ordinary-data', Nested: { assetId: 'also-data' } } }));
    const { p } = run(source(part, {}, LIB), false, document(), { ...LIB, sourceId: 'library-B' });
    expect(rv(byId(p, d('p', 'b'))).AssetReference).toEqual({ assetId: 'tool', path: 'legacy/tool.glb', ...LIB });
    expect(rv(byId(p, d('p', 'hinted'))).AssetReference).toEqual(rv(hinted).AssetReference);
    expect(rv(byId(p, d('p', 'data'))).X).toEqual(rv(part.children[2]).X);
    const unscoped = node('r'); unscoped.add(hinted.clone());
    const moved = run(source(unscoped), false, document(), LIB);
    const value = getAssetReference(byId(moved.p, d('p', 'hinted')))!;
    expect(value).toEqual(getAssetReference(hinted));
    expect(isStrictDocumentRef({ catalogId: value.assetId, ...value }, LIB)).toBe(false);
    const ambiguous = node('r'); const raw = placement('b', 'tool'); rv(raw).AssetReference.path = 'old/tool.glb'; ambiguous.add(raw);
    expect(() => run(source(ambiguous), false, document(), LIB)).toThrow(expect.objectContaining({ code: 'integration-source-hint-ambiguous' }));
  });

  it('resolves the open-project origin or refuses to invent one when moving a source without scope to B', () => {
    const part = node('r'); part.add(placement('b', 'not-a-registered-document'));
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(part), false, doc, LIB)).toThrow(expect.objectContaining({ code: 'integration-source-scope-missing' }));
    expect(treeState(doc.root)).toBe(before);
    const entry = { id: 'open-project-tool', name: 'Tool', category: 'custom' as const, glbUrl: '' };
    const project: LibrarySource = { id: 'open-project-A', label: 'A', kind: 'project', writable: true, loaded: true,
      listEntries: () => [entry], getEntry: id => id === entry.id ? entry : null,
      resolveAsset: async () => ({ url: 'https://parts.invalid/tool.glb' }) };
    const unregister = registerLibrarySourceProvider({ id: 'project', listSources: () => [project], subscribe: () => () => {} });
    try {
      const known = node('r'); known.add(placement('b', entry.id));
      const result = run(source(known), false, document(), LIB);
      expect(getAssetReference(byId(result.p, d('p', 'b')))).toEqual({ assetId: entry.id, providerId: 'library-projects', sourceId: project.id });
    } finally { unregister(); }
  });

  it('does not migrate old paths in idVersion files or paths added after the file decode', () => {
    for (const versioned of [true, false]) {
      const scene = new Group(); const part = node('r'); const x = node('x', 'Target');
      const link = node('link', 'Link', versioned ? { X: { Target: { type: 'ComponentReference', path: 'Part/Target' } } } : {});
      part.name = 'Part'; part.add(x, link); scene.add(part);
      const json = { scene: 0, scenes: [{ nodes: [0], ...(versioned ? { extras: { realvirtual: { idVersion: 1 } } } : {}) }], nodes: [
        { name: 'Part', children: [1, 2] }, { name: 'Target' }, { name: 'Link', extras: structuredClone(link.userData) },
      ] };
      const identity = decodeIdentity({ scene, parser: { json, associations: new Map([[part, { nodes: 0 }], [x, { nodes: 1 }], [link, { nodes: 2 }]]) } })!;
      rv(link).X = { Target: { type: 'ComponentReference', path: 'Part/Target' } };
      const migrate = vi.spyOn(identity, 'migratePath'); const src = source(part); src.identity = identity;
      const { p, result } = run(src);
      expect(rv(byId(p, d('p', 'link'))).X.Target).toEqual({ type: 'ComponentReference', unresolvedPath: 'Part/Target', reason: 'missing' });
      expect(migrate).not.toHaveBeenCalled(); expect(result.referenceFindings).toHaveLength(1);
    }
  });

  it('refuses an incomplete qualifier instead of turning a source-scoped reference into a global lookup', () => {
    const part = node('r'); const b = placement('b'); rv(b).AssetReference.providerId = 'library-projects'; part.add(b);
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(part, {}, LIB), false, doc)).toThrow(expect.objectContaining({ code: 'integration-source-scope-incomplete' }));
    expect(treeState(doc.root)).toBe(before);
  });
});

describe('recursive sources, one operation', () => {
  it('refuses a nested parametric family explicitly before its generated ids can invalidate the archive', () => {
    const part = node('r'); const family = node('family', 'Nested family', { ParametricComponent: { Values: {} } });
    family.add(node('family:_Generated:mesh')); part.add(family);
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(part), false, doc)).toThrow(expect.objectContaining({ code: 'integration-parametric-content', message: expect.stringContaining('regeneration') }));
    expect(treeState(doc.root)).toBe(before);
  });
  it('matches the instancer pivot: empty inner placements are shifted, their geometry is not included in the outer AABB', () => {
    const outer = node('r'); const own = new Mesh(new BoxGeometry(2, 1, 2), new MeshBasicMaterial());
    own.name = 'Own geometry'; own.position.set(2, .5, 0); setNodeId(own, 'own');
    const b = placement('b'); b.position.set(30, 4, 3); setPlacementMeta(b, {}); outer.add(own, b);
    const inner = node('br'); const mesh = new Mesh(new BoxGeometry(10, 3, 6), new MeshBasicMaterial());
    mesh.name = 'Inner geometry'; mesh.position.set(7, 1.5, 0); setNodeId(mesh, 'leaf'); inner.add(mesh);
    const doc = document(); setPlacementMeta(doc.p, {}); doc.p.position.set(11, 2, -9); doc.p.rotation.y = .4;
    doc.root.position.set(-3, 0, 5); doc.root.rotation.y = -.2;
    const expectedRoot = doc.root.clone(false); const expected = doc.p.clone(false); expectedRoot.add(expected);
    const ownContent = outer.clone(true); pivotToFloorCenter(ownContent);
    const innerContent = inner.clone(true); pivotToFloorCenter(innerContent);
    const expectedB = ownContent.children[1]; for (const child of [...innerContent.children]) expectedB.add(child);
    for (const child of [...ownContent.children]) expected.add(child);
    expectedRoot.updateMatrixWorld(true);
    const expectedBox = new Box3().setFromObject(expected);
    const { p } = run(source(outer, { b: source(inner) }), true, doc); doc.root.updateMatrixWorld(true);
    const actualBox = new Box3().setFromObject(p);
    for (const name of ['Own geometry', 'Inner geometry']) {
      const want = expected.getObjectByName(name)!.getWorldPosition(new Vector3());
      const got = p.getObjectByName(name)!.getWorldPosition(new Vector3());
      expect(got.distanceTo(want)).toBeLessThan(1e-8);
    }
    expect(actualBox.min.distanceTo(expectedBox.min)).toBeLessThan(1e-8);
    expect(actualBox.max.distanceTo(expectedBox.max)).toBeLessThan(1e-8);
  });

  it('retains a stale document override p#gone and reports it as orphaned instead of a foreign-node collision', async () => {
    const part = node('r'); part.add(node('x', 'X', { X: {} })); const src = source(part);
    const doc = document(); setAssetOverrides(doc.p, { byAddress: { '#x': { X: { Target: ref('p#gone') } } } });
    const { p, result } = run(src, false, doc);
    expect(rv(byId(p, d('p', 'x'))).X.Target).toEqual(ref('p#gone'));
    expect(result.unresolvedSourceReferences).toEqual([]); expect(result.unresolvedOverrideReferences).toEqual(['p#gone']);
    const again = document(); setAssetOverrides(again.p, { byAddress: { '#x': { X: { Target: ref('p#gone') } } } });
    await integrateReferencesIntoTree(again.root, [{ placementId: 'p', state: 'integrate', sourceSha256: src.sourceSha256,
      payloadSha256: 'payload', integratedAt: AT, recursive: false }], () => part, {});
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'override-orphaned', detail: expect.stringContaining('p#gone') }));
  });
  for (const useSink of [false, true]) it(`reports one stale override warning on bridge success, transaction sink=${useSink}`, async () => {
    const part = node('r'); part.add(node('x', 'X', { X: {} })); const src = source(part);
    const doc = document(); setAssetOverrides(doc.p, { byAddress: { '#x': { X: { Target: ref('p#gone') } } } });
    const pending: ProblemInput[] = [];
    await integrateReferencesIntoTree(doc.root, [{ placementId: 'p', state: 'integrate', sourceSha256: src.sourceSha256,
      payloadSha256: 'payload', integratedAt: AT, recursive: false }], () => part, {}, null, undefined, useSink ? pending : undefined);
    const warnings = (useSink ? pending : getProblems()).filter(p => p.severity === 'warning' && p.detail?.includes('p#gone'));
    expect(warnings).toHaveLength(1); expect(warnings[0].code).toBe('override-orphaned');
    if (useSink) expect(getProblems()).toEqual([]);
  });

  it('without Recursive keeps the inner placement as a qualified reference leaf', () => {
    const src = recursivePart(); src.scope = LIB;
    const { p } = run(src);
    const b = byId(p, d('p', 'b'));
    expect(getAssetReference(b)).toEqual({ assetId: 'middle', ...LIB });
    expect(b.children).toHaveLength(0);
    expect(rv(p).IntegratedReference.Recursive).toBe(false);
  });

  it('integrates two inner levels with nearest-root ids, folds the outer override last and reconstructs the inverse from archives', () => {
    const src = recursivePart(); const doc = document();
    setAssetOverrides(doc.p, { byAddress: { 'b/c#z': { X: { v: 9, Target: ref('#external') } } } });
    const { p, result } = run(src, true, doc);
    const b = d('p', 'b'); const c = d(b, 'c'); const z = d(c, 'z');
    expect(getAssetReference(byId(p, b))).toBeNull(); expect(getAssetReference(byId(p, c))).toBeNull();
    expect(rv(byId(p, z)).X).toMatchObject({ v: 9, Target: ref('#external') });
    expect(rv(byId(p, d('p', 'link'))).X.Target).toEqual(ref(`#${z}`));
    expect(rv(byId(p, z)).X.Follow).toEqual(ref(`#${c}`));
    expect(result.orphanedOverrides).toEqual([]);
    expect(Object.keys(result.sources).sort()).toEqual(['sha:br', 'sha:cr', 'sha:r']);
    const context = integrationContextOf(p, result.sources);
    expect(buildForwardMap(context).map('p/b/c#z')).toEqual({ address: `#${z}` });
    expect(buildInverseMap(context).originalOf(`#${z}`)).toEqual({ address: 'p/b/c#z' });
    expect(rv(byId(p, c)).IntegratedReference.Recursive).toBe(true);
    // The outer override must be part of the inner archive's FINAL baseline too.
    const leaf = byId(p, z);
    const inverse = buildInverseMap(integrationContextOf(byId(p, c), result.sources));
    const fingerprint = integratedNodeFingerprint(leaf, 'cr', false, address => {
      const back = inverse.originalOf(address);
      if (!back.unresolved && back.address === `#${c}`) return '#cr';
      return !back.unresolved && back.address.startsWith(`${c}#`) ? back.address.slice(c.length) : address;
    });
    expect(decodeBaseline(rv(byId(p, c)).IntegratedReference.Baseline)[1]).toBe(fingerprint);
  });

  it('rejects a source cycle with reference-cycle before touching the placement', () => {
    const a = node('ar'); a.add(placement('b'));
    const b = node('br'); b.add(placement('a'));
    const sa = source(a); const sb = source(b); sa.inner.b = sb; sb.inner.a = sa;
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(sa, true, doc)).toThrow(expect.objectContaining({ code: 'reference-cycle' }));
    expect(treeState(doc.root)).toBe(before);
  });

  it('accepts the loading depth boundary and visibly refuses the next level without partial integration', () => {
    const chain = (count: number): IntegrationSource => {
      const all = Array.from({ length: count }, (_, i) => { const root = node(`root-${i}`); root.add(node(`leaf-${i}`)); return source(root); });
      all.forEach((src, i) => { if (all[i + 1]) { src.tree.add(placement('next')); src.inner.next = all[i + 1]!; } });
      return all[0]!;
    };
    const allowed = run(chain(MAX_REFERENCE_DEPTH + 1), true);
    expect(allowed.result.referenceFindings).toEqual([]);
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(chain(MAX_REFERENCE_DEPTH + 2), true, doc)).toThrow(expect.objectContaining({ code: 'reference-depth' }));
    expect(treeState(doc.root)).toBe(before);
  });

  it('makes an incomplete recursive payload a visible refusal, never a half-integrated subtree', () => {
    const src = recursivePart(); delete src.inner.b!.inner.c;
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(src, true, doc)).toThrow(/recursive payload.*Placed c/i);
    expect(treeState(doc.root)).toBe(before);
  });

  it('conservatively refuses a root-only inner source whose old occurrence cannot be reconstructed from the v1 archive', () => {
    const part = node('r'); part.add(placement('b'));
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(part, { b: source(node('empty-root')) }), true, doc))
      .toThrow(expect.objectContaining({ code: 'integration-root-only-inner-source' }));
    expect(treeState(doc.root)).toBe(before);
  });

  it('does not silently copy plain-string signal mappings before the complete reference visitor exists', () => {
    const part = node('r'); const b = placement('b'); part.add(b);
    rv(b).PlacementMeta = { signalMappings: [{ componentAddress: '#x', sourceAddress: '#r' }] };
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(part), false, doc)).toThrow(expect.objectContaining({ code: 'integration-stored-reference-site-unsupported' }));
    expect(treeState(doc.root)).toBe(before);
  });

  it('keeps a disabled inner reference at one level and refuses to turn it into active owned content recursively', () => {
    const src = recursivePart(); rv(src.tree.children[0]).AssetReference.enabled = false;
    const one = run(src);
    expect(getAssetReference(byId(one.p, d('p', 'b')))?.enabled).toBe(false);
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(src, true, doc)).toThrow(expect.objectContaining({ code: 'integration-disabled-reference' }));
    expect(treeState(doc.root)).toBe(before);
  });

  it('is deterministic and every active address in the integrated tree names an existing owned node', () => {
    const src = recursivePart(); const one = run(src, true); const two = run(src, true);
    expect(treeState(one.p)).toBe(treeState(two.p));
    expect(one.result.sources).toEqual(two.result.sources);
    const ids: string[] = []; one.root.traverse(n => { const id = identityIdOf(n); if (id) ids.push(id); });
    expect(new Set(ids).size).toBe(ids.length);
    const registry = new NodeRegistry(); registry.registerDocument(one.root);
    expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(registry.getRegisteredAddresses().sort()).toEqual(ids.map(id => `#${id}`).sort());
    for (const address of addresses(one.p)) {
      expect(address.startsWith('#')).toBe(true); expect(ids).toContain(address.slice(1));
      expect(registry.getNodeByAddress(address.slice(1))).not.toBeNull();
    }
    const bytes = (n: Object3D) => { const out: string[] = []; n.traverse(child => { if (rv(child)?.IntegratedReference) out.push(canonicalJson(rv(child).IntegratedReference)); }); return out; };
    expect(bytes(one.p)).toEqual(bytes(two.p));
  });
});

function alreadyIntegrated(scope: DocumentScope = null): IntegrationSource {
  const part = node('r', 'Part'); const b = placement('b', 'original-inner'); b.name = 'Inner';
  part.add(node('other'), b);
  setAssetOverrides(b, { byAddress: { '#x': { X: {
    Self: ref('b#x'), Peer: ref('#other'), Tool: { assetId: 'original-tool' },
  }, AssetReference: { assetId: 'original-tool' } } } });
  const inner = node('ir'); inner.add(node('x', 'X', { X: { v: 1 }, AssetSocket: { Accepts: [] } }));
  const innerSource = source(inner, {}, scope);
  const result = integrateReferenceNode({ root: part, placement: b, payload: inner, source: innerSource,
    sourceSha256: innerSource.sourceSha256, payloadSha256: 'old-payload', integratedAt: AT, recursive: false, documentScope: scope });
  return source(part, {}, scope, result.sources);
}

describe('already integrated content is an ordinary part of the file', () => {
  it('re-derives from the inner root, remaps Binding node values and preserves source lists, RootMerges and Baseline', () => {
    const src = alreadyIntegrated(); const oldArchive = structuredClone(rv(byId(src.tree, 'b')).IntegratedReference);
    const before = treeState(src.tree); const { p, result } = run(src);
    const b = d('p', 'b'); const x = d(b, 'x');
    expect(identityIdOf(byId(p, x))).not.toBe(d('p', d('b', 'x')));
    expect(rv(byId(p, x)).X).toMatchObject({ Self: ref(`#${x}`), Peer: ref(`#${d('p', 'other')}`) });
    const archive = rv(byId(p, b)).IntegratedReference;
    const binding = decodeBinding(archive.Binding) as { overrides: { byAddress: Record<string, { X: unknown }> } };
    expect(binding.overrides.byAddress['#x'].X).toMatchObject({ Self: ref(`${b}#x`), Peer: ref(`#${d('p', 'other')}`) });
    expect(archive.Baseline).toBe(oldArchive.Baseline); expect(archive.RootMerges).toBe(oldArchive.RootMerges);
    expect(result.sources['sha:ir']).toBe(src.sources['sha:ir']);
    expect(buildInverseMap(integrationContextOf(p, result.sources)).originalOf(`#${x}`)).toEqual({ address: `p#${d('b', 'x')}` });
    expect(treeState(src.tree)).toBe(before);
  });

  it('qualifies archived part references and values, while the current document override stays unqualified', () => {
    const src = alreadyIntegrated(LIB); const doc = document();
    setAssetOverrides(doc.p, { byAddress: { [`#${d('b', 'x')}`]: { AssetReference: { assetId: 'document-tool' } } } });
    const { p } = run(src, false, doc);
    const binding = JSON.parse(rv(byId(p, d('p', 'b'))).IntegratedReference.Binding);
    expect(binding.reference).toEqual({ assetId: 'original-inner', ...LIB });
    expect(binding.overrides.byAddress['#x'].AssetReference).toEqual({ assetId: 'original-tool', ...LIB });
    expect(binding.overrides.byAddress['#x'].X.Tool).toEqual({ assetId: 'original-tool' });
    expect(rv(byId(p, d(d('p', 'b'), 'x'))).AssetReference).toEqual({ assetId: 'document-tool' });
  });

  for (const carried of [false, true]) it(`keeps the same document override literal ${carried ? 'inside a carried archive' : 'outside carried archives'}, while qualifying the part value`, () => {
    const value = { assetId: 'original-tool' };
    const src = alreadyIntegrated(LIB);
    src.tree.add(node('socket', 'Socket', { AssetSocket: { Accepts: [] }, AssetReference: value }));
    const sourceId = carried ? d('b', 'x') : 'socket';
    const targetId = carried ? d(d('p', 'b'), 'x') : d('p', 'socket');
    const before = treeState(src.tree);
    const own = run(src);
    expect(rv(byId(own.p, targetId)).AssetReference).toEqual({ ...value, ...LIB });
    const doc = document();
    const overrides = { byAddress: { [`#${sourceId}`]: { AssetReference: structuredClone(value) } } };
    setAssetOverrides(doc.p, overrides);
    const patched = run(src, false, doc);
    expect(rv(byId(patched.p, targetId)).AssetReference).toEqual(value);
    const outerBinding = decodeBinding(rv(patched.p).IntegratedReference.Binding);
    expect(outerBinding.overrides).toEqual(overrides);
    const archive = rv(byId(patched.p, d('p', 'b'))).IntegratedReference;
    expect(archive.Binding).toBe(rv(byId(own.p, d('p', 'b'))).IntegratedReference.Binding);
    expect(decodeBinding(archive.Binding)).toMatchObject({ overrides: { byAddress: { '#x': { AssetReference: { ...value, ...LIB } } } } });
    expect(treeState(src.tree)).toBe(before); expect(overrides.byAddress[`#${sourceId}`].AssetReference).toEqual(value);
  });

  it('replaces a forwarded document reference value without retaining the source override qualifiers, but preserves identity for enabled-only overrides', () => {
    const part = node('r'); const b = placement('b', 'inner'); part.add(b);
    setAssetOverrides(b, { byAddress: { '#socket': { AssetReference: { assetId: 'original-tool' } } } });
    const src = source(part, {}, LIB);
    const doc = document(); setAssetOverrides(doc.p, { byAddress: { 'b#socket': { AssetReference: { assetId: 'original-tool' } } } });
    const { p } = run(src, false, doc);
    expect(rv(byId(p, d('p', 'b'))).AssetOverrides.byAddress['#socket'].AssetReference).toEqual({ assetId: 'original-tool' });
    const partial = document(); setAssetOverrides(partial.p, { byAddress: {
      [`#${d('b', 'x')}`]: { AssetReference: { enabled: false } },
    } });
    const patched = run(alreadyIntegrated(LIB), false, partial);
    expect(rv(byId(patched.p, d(d('p', 'b'), 'x'))).AssetReference).toEqual({ assetId: 'original-tool', ...LIB, enabled: false });
    const partialNested = document(); setAssetOverrides(partialNested.p, { byAddress: { 'b#socket': { AssetReference: { enabled: false } } } });
    const nested = run(src, false, partialNested);
    expect(rv(byId(nested.p, d('p', 'b'))).AssetOverrides.byAddress['#socket'].AssetReference).toEqual({ assetId: 'original-tool', ...LIB, enabled: false });
  });

  it('keeps two pre-integrated archive levels consistent instead of deriving their ids twice', () => {
    const inner = alreadyIntegrated(); const holder = node('holder'); const q = placement('q'); holder.add(q);
    const first = integrateReferenceNode({ root: holder, placement: q, payload: inner.tree, source: inner,
      sourceSha256: inner.sourceSha256, payloadSha256: 'first', integratedAt: AT, recursive: false });
    const src = source(holder, {}, null, first.sources); const { p, result } = run(src);
    const newQ = d('p', 'q'); const newB = d(newQ, 'b'); const x = d(newB, 'x');
    expect(rv(byId(p, newQ)).IntegratedReference).toBeDefined(); expect(rv(byId(p, newB)).IntegratedReference).toBeDefined();
    expect(byId(p, x)).toBeDefined();
    expect(buildInverseMap(integrationContextOf(p, result.sources)).originalOf(`#${x}`)).toEqual({ address: `p#${d(d('q', 'b'), 'x')}` });
  });

  it('refuses an integrated content root with its own reason, naming placement and part, before changing anything', () => {
    const inner = alreadyIntegrated(); const root = byId(inner.tree, 'b');
    const doc = document(); const before = treeState(doc.root);
    expect(() => run(source(root, {}, null, inner.sources), false, doc)).toThrow(expect.objectContaining({ code: 'integrated-content-root' }));
    expect(() => run(source(root, {}, null, inner.sources), false, doc)).toThrow(/Placed part.*Inner.*content root/);
    expect(treeState(doc.root)).toBe(before);
  });

  const defects = {
    'missing-node': ['integrated-archive-node-missing', 'names missing node'],
    'missing-source-list': ['integrated-archive-source-list-missing', 'source list'],
    'bad-baseline': ['integrated-archive-baseline-invalid', 'fingerprint'],
    'dangling-binding': ['integrated-archive-binding-unmapped', 'cannot map address'],
    'added-node': ['integrated-archive-added-node', 'added node'],
    'duplicate-node': ['integrated-archive-duplicate-node', 'duplicate node id'],
    'legacy-binding-path': ['integrated-archive-legacy-path', 'old path'],
    'archived-signal-mapping': ['integrated-archive-signal-mapping', 'signal mappings'],
  } as const;
  for (const defect of Object.keys(defects) as Array<keyof typeof defects>) {
    it(`refuses ${defect} with an archive diagnostic and leaves the destination unchanged`, () => {
      const src = alreadyIntegrated(); const b = byId(src.tree, 'b');
      if (defect === 'missing-node') byId(b, d('b', 'x')).removeFromParent();
      if (defect === 'missing-source-list') delete src.sources['sha:ir'];
      if (defect === 'bad-baseline') rv(b).IntegratedReference.Baseline = 'broken';
      if (defect === 'added-node') b.add(node('added-later'));
      if (defect === 'duplicate-node') b.add(byId(b, d('b', 'x')).clone());
      if (defect === 'archived-signal-mapping') {
        const binding = JSON.parse(rv(b).IntegratedReference.Binding);
        binding.placement = { signalMappings: [{ componentAddress: '#x', sourceAddress: '#other' }] };
        rv(b).IntegratedReference.Binding = canonicalJson(binding);
      }
      if (defect === 'legacy-binding-path') {
        const binding = JSON.parse(rv(b).IntegratedReference.Binding);
        binding.overrides.byAddress['#x'].X.Peer = { type: 'ComponentReference', path: 'Other' };
        rv(b).IntegratedReference.Binding = canonicalJson(binding);
      }
      if (defect === 'dangling-binding') {
        const binding = JSON.parse(rv(b).IntegratedReference.Binding); binding.overrides.byAddress['#x'].X.Peer = ref('#absent');
        rv(b).IntegratedReference.Binding = canonicalJson(binding);
      }
      const doc = document(); const before = treeState(doc.root);
      expect(() => run(src, false, doc)).toThrow(expect.objectContaining({ code: defects[defect][0], message: expect.stringContaining(defects[defect][1]) }));
      expect(treeState(doc.root)).toBe(before);
    });
  }

  it('propagates an unexpected TypeError unchanged instead of labelling it as a corrupt archive', () => {
    const src = source(node('r', 'Part', { X: {} })); const doc = document(); const error = new TypeError('unexpected implementation fault');
    const before = treeState(doc.root);
    expect(() => integrateReferenceNode({ root: doc.root, placement: doc.p, payload: src.tree, source: src,
      sourceSha256: src.sourceSha256, payloadSha256: '', integratedAt: AT, recursive: false,
      carriesToRoot: () => { throw error; } })).toThrow(error);
    expect(treeState(doc.root)).toBe(before);
  });
});
