// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, type Object3D } from 'three';
import { setNodeId, parseNodeAddress } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { setAssetReference, setAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { integrateReferenceNode, integrationContextOf } from '../src/core/engine/rv-reference-integrate';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';
import { buildInverseMap } from '../src/core/engine/rv-reference-integrate-map';
import { decodeBinding, canonicalJson } from '../src/core/engine/rv-integrated-reference';
import { instantiateSubtree } from '../src/core/engine/rv-subtree-instantiate';
import { prepareIntegratedSubtreeCopy } from '../src/core/engine/rv-integrated-reference-copy';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';

const ref = (address: string) => ({ type: 'ComponentReference', address });
const rv = (node: Object3D) => node.userData.realvirtual;
function node(id: string): Group { const n = new Group(); n.name = id; setNodeId(n, id); return n; }
function fixture(recursive = false) {
  const root = node('doc'); const group = node('group'); const p = node('p'); setAssetReference(p, { assetId: 'part' });
  group.add(p, node('peer')); root.add(group, node('outside'));
  const part = node('r'); const leaf = node('x'); rv(leaf).X = { Self: ref('#x') }; part.add(leaf);
  const source: IntegrationSource = { tree: part, key: 'part', sourceSha256: 'sha-part', scope: null, sources: {}, inner: {} };
  if (recursive) {
    const b = node('b'); setAssetReference(b, { assetId: 'inner' }); part.add(b);
    const inner = node('br'); const z = node('z'); rv(z).X = { Self: ref('#z') }; inner.add(z);
    source.inner.b = { tree: inner, key: 'inner', sourceSha256: 'sha-inner', scope: null, sources: {}, inner: {} };
  }
  setAssetOverrides(p, { byAddress: { '#x': { X: { Self: ref('p#x'), Peer: ref('#peer'), Outside: ref('#outside') } } } });
  const result = integrateReferenceNode({ root, placement: p, payload: part, source, sourceSha256: source.sourceSha256,
    payloadSha256: 'payload', integratedAt: '2026-11-25', recursive });
  rv(root).IntegratedSources = result.sources;
  const registry = new NodeRegistry(); registry.registerDocument(root);
  return { root, group, p, registry, result };
}
function byId(root: Object3D, id: string): Object3D {
  let found: Object3D | undefined; root.traverse(n => { if (identityIdOf(n) === id) found = n; });
  if (!found) throw new Error(`missing ${id}`); return found;
}

describe('duplicating an integrated subtree keeps its derivation and archive', () => {
  for (const recursive of [false, true]) for (const enclosing of [false, true]) {
    it(`${recursive ? 'recursive' : 'one level'}, ${enclosing ? 'enclosing group' : 'archive root'}: derived ids, binding, replay, original and index`, () => {
      const f = fixture(recursive); const original = canonicalJson(f.root.toJSON());
      const source = enclosing ? f.group : f.p;
      const sourceBefore = canonicalJson(source.toJSON());
      const supplied = { p: 'q', ...(enclosing ? { group: 'group-copy', peer: 'peer-copy' } : {}) };
      const savedMap = { ...supplied }; const prepared = prepareIntegratedSubtreeCopy(source, supplied);
      expect(supplied).toEqual(savedMap); expect(canonicalJson(f.root.toJSON())).toBe(original);
      const copied = instantiateSubtree(source, { ids: 'fresh', ...prepared,
        attach: copy => { copy.name += '-copy'; (enclosing ? f.root : f.group).add(copy); },
        resolveTarget: (_owner, reference) => { const a = parseNodeAddress(reference.address!); return f.registry.getNodeByAddress(a.nodeId, a.occurrence); },
        register: copy => { f.registry.registerSubtreeIds(copy); },
      });
      const q = byId(copied.root, 'q'); const x = byId(q, d('q', 'x'));
      expect(rv(x).X.Self).toEqual(ref(`#${d('q', 'x')}`));
      expect(rv(x).X.Peer).toEqual(ref(enclosing ? '#peer-copy' : '#peer')); expect(rv(x).X.Outside).toEqual(ref('#outside'));
      const binding = decodeBinding(rv(q).IntegratedReference.Binding);
      expect(binding).toMatchObject({ overrides: { byAddress: { '#x': { X: {
        Self: ref('q#x'), Peer: ref(enclosing ? '#peer-copy' : '#peer'), Outside: ref('#outside'),
      } } } } });
      expect(rv(q).IntegratedReference.Baseline).toBe(rv(f.p).IntegratedReference.Baseline);
      const context = integrationContextOf(q, f.result.sources); const inverse = buildInverseMap(context);
      expect(inverse.originalOf(`#${d('q', 'x')}`).address).toBe('q#x');
      if (recursive) {
        const b = byId(q, d('q', 'b')); const z = byId(b, d(d('q', 'b'), 'z'));
        expect(rv(z).X.Self).toEqual(ref(`#${identityIdOf(z)}`));
        expect(inverse.originalOf(`#${identityIdOf(z)}`).address).toBe('q/b#z');
        expect(rv(b).IntegratedReference.Baseline).toBe(rv(byId(f.p, d('p', 'b'))).IntegratedReference.Baseline);
      }
      const ids = f.registry.getRegisteredAddresses(); expect(new Set(ids).size).toBe(ids.length);
      expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      // Replaying the returned map makes the same archive and ids, without attaching twice.
      const replay = instantiateSubtree(source, { ids: 'fresh', ...prepareIntegratedSubtreeCopy(source, copied.idMap),
        resolveTarget: (_owner, reference) => { const a = parseNodeAddress(reference.address!); return f.registry.getNodeByAddress(a.nodeId, a.occurrence); } });
      expect(replay.idMap).toEqual(copied.idMap); expect(rv(byId(replay.root, 'q')).IntegratedReference).toEqual(rv(q).IntegratedReference);
      expect(canonicalJson(source.toJSON())).toBe(sourceBefore);
    });
  }

  it('refuses absent source lists or an inconsistent replay map before attaching/registering a copy', () => {
    const f = fixture(); const before = canonicalJson(f.root.toJSON());
    expect(() => prepareIntegratedSubtreeCopy(f.p, { p: 'q' }, {})).toThrow(/source list/);
    expect(() => prepareIntegratedSubtreeCopy(f.p, { p: 'q', [d('p', 'x')]: 'wrong' })).toThrow(/saved id map/);
    expect(() => instantiateSubtree(f.p, { ids: 'fresh' })).toThrow(/prepared source identities/);
    expect(canonicalJson(f.root.toJSON())).toBe(before); expect(f.registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('re-derives an already-carried inner archive from its copied root, without deriving its old ids twice', () => {
    const root = node('doc'); const p = node('p'); setAssetReference(p, { assetId: 'outer' }); root.add(p);
    const part = node('r'); const b = node('b'); setAssetReference(b, { assetId: 'inner' }); part.add(b);
    const inner = node('br'); const z = node('z'); rv(z).X = { Target: ref('#z') }; inner.add(z);
    const first = integrateReferenceNode({ root: part, placement: b, payload: inner, sourceSha256: 'inner-sha', payloadSha256: '', integratedAt: '2026-11-25', recursive: false });
    const source: IntegrationSource = { tree: part, key: 'outer', sourceSha256: 'outer-sha', scope: null, sources: first.sources, inner: {} };
    const outer = integrateReferenceNode({ root, placement: p, payload: part, source, sourceSha256: source.sourceSha256, payloadSha256: '', integratedAt: '2026-11-25', recursive: false });
    rv(root).IntegratedSources = outer.sources;
    const registry = new NodeRegistry(); registry.registerDocument(root); const before = canonicalJson(p.toJSON());
    const copy = instantiateSubtree(p, { ids: 'fresh', ...prepareIntegratedSubtreeCopy(p, { p: 'q' }),
      attach: q => root.add(q), resolveTarget: (_n, r) => { const a = parseNodeAddress(r.address!); return registry.getNodeByAddress(a.nodeId, a.occurrence); },
      register: q => registry.registerSubtreeIds(q) });
    const innerCopy = byId(copy.root, d('q', 'b')); const leafCopy = byId(innerCopy, d(d('q', 'b'), 'z'));
    expect(rv(leafCopy).X.Target).toEqual(ref(`#${identityIdOf(leafCopy)}`));
    expect(buildInverseMap(integrationContextOf(innerCopy, outer.sources)).originalOf(`#${identityIdOf(leafCopy)}`).address).toBe(`${identityIdOf(innerCopy)}#z`);
    expect(canonicalJson(p.toJSON())).toBe(before); expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });
});
