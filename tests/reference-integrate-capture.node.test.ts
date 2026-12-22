// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2492: source acquisition before any writes; actual identity record, no viewer or network. */
import { describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { decodeIdentity, getDecodeIdentity, linkDecodeIdentity } from '../src/core/engine/rv-decode-identity';
import { carryByteOrigin } from '../src/core/engine/rv-script-trust';
import { carrySidecar } from '../src/core/engine/rv-sidecar-origin';
import type { PlacementInstancer, PlacementRef } from '../src/core/engine/rv-placement-instancer';
import { createIntegrationCapture, LIBRARY_PART_CHANGED } from '../src/core/engine/rv-reference-integrate-capture';
import type { DocumentScope } from '../src/core/library/library-origin';
import * as plan from '../src/core/engine/rv-reference-integrate-plan';

const LIB = { providerId: 'library-projects', sourceId: 'library-A' };
function tree(id: string): Group { const n = new Group(); n.name = id; setNodeId(n, id); return n; }
function digest(value: object, text: string): void {
  carryByteOrigin(value, { originClass: 'local-input', sourceUrl: `https://parts.invalid/${text}.glb`, digest: text });
}
function fixture() {
  const a = tree('a'); const b = tree('b'); const refNode = tree('inner');
  setAssetReference(refNode, { assetId: 'b' }); a.add(refNode);
  const defs = new Map([['a', a], ['b', b]]);
  const baked = new Map<string, object>();
  for (const [id, node] of defs) { digest(node, `sha-${id}`); const asset = {}; digest(asset, `sha-${id}`); baked.set(id, asset); }
  const extras = { realvirtual: { IntegratedSources: { preserved: 'j["old"]' } } };
  const decodeFreshModel = vi.fn(async (ref: PlacementRef, _opts: unknown) => defs.get(ref.catalogId)!);
  const instancer = {
    keyOf: (ref: PlacementRef, scope: DocumentScope) => `resolved:library-projects:${ref.sourceId ?? scope?.sourceId ?? 'library-A'}:${ref.catalogId}`,
    peekBaked: (ref: PlacementRef) => baked.get(ref.catalogId),
    decodeFreshModel, modelCache: { decodedFileOf: vi.fn((tree: Group) => ({ extras, identity: getDecodeIdentity(tree) })) }, documentKey: 'document-key',
  } as unknown as PlacementInstancer;
  return { a, b, defs, baked, instancer, decodeFreshModel, extras };
}

describe('capture of the effective original files', () => {
  it('retains the original identity, file extras and library scope, and reads each nested source with readOnly', async () => {
    const f = fixture();
    const identity = decodeIdentity({ scene: f.a, parser: { json: { scene: 0, scenes: [{ nodes: [] }], nodes: [] } } })!;
    expect(identity).not.toBeNull();
    linkDecodeIdentity(f.a, identity);
    const capture = createIntegrationCapture(f.instancer, true);
    const result = await capture({ catalogId: 'a', ...LIB }, null, tree('visible'));
    expect(result.identity).toBe(identity);
    expect(result.sources).toBe(f.extras.realvirtual.IntegratedSources);
    expect(result.scope).toEqual(LIB);
    expect(result.inner.inner.tree).toBe(f.b);
    expect(f.decodeFreshModel.mock.calls.map(([, opts]) => opts)).toEqual([
      { scope: null, readOnly: true }, { scope: LIB, readOnly: true },
    ]);
    expect(f.a.children[0].userData.realvirtual.AssetReference).toEqual({ assetId: 'b' });
  });

  it('reads a repeated source once but still compares every occurrence', async () => {
    const f = fixture(); const capture = createIntegrationCapture(f.instancer, false);
    await capture({ catalogId: 'a' }, null);
    f.baked.delete('a');
    const stale = tree('stale-visible'); digest(stale, 'different-bytes');
    await expect(capture({ catalogId: 'a' }, null, stale)).rejects.toThrow(LIBRARY_PART_CHANGED);
    expect(f.decodeFreshModel).toHaveBeenCalledTimes(1);
  });

  it('keeps inherited scopes separate when the same URL is used from two projects', async () => {
    const f = fixture(); f.instancer.keyOf = ref => `https://parts.invalid/${ref.catalogId}.glb`;
    const capture = createIntegrationCapture(f.instancer, false);
    const other = { ...LIB, sourceId: 'library-B' };
    const first = await capture({ catalogId: 'a' }, LIB);
    const second = await capture({ catalogId: 'a' }, other);
    expect(first.scope).toEqual(LIB); expect(second.scope).toEqual(other);
    expect(first).not.toBe(second);
    expect(f.decodeFreshModel).toHaveBeenCalledTimes(2);
  });

  it('detects a nested sidecar change before a payload or operation can be produced', async () => {
    const f = fixture(); carrySidecar(f.b, '{"revision":2}'); carrySidecar(f.baked.get('b')!, '{"revision":1}');
    await expect(createIntegrationCapture(f.instancer, true)({ catalogId: 'a' }, null)).rejects.toThrow(LIBRARY_PART_CHANGED);
  });

  it('uses the loader canonical source key to refuse a recursive cycle, rather than decoding forever', async () => {
    const f = fixture(); const back = tree('back'); setAssetReference(back, { assetId: 'a' }); f.b.add(back);
    await expect(createIntegrationCapture(f.instancer, true)({ catalogId: 'a' }, null))
      .rejects.toMatchObject({ code: 'reference-cycle' });
    expect(f.decodeFreshModel).toHaveBeenCalledTimes(2);
  });

  it('finds an inner occurrence only in its owning file when a foreign file has the same NodeId', async () => {
    const f = fixture(); const c = tree('c'); digest(c, 'sha-c'); f.defs.set('c', c);
    const direct = tree('same'); setAssetReference(direct, { assetId: 'c' }); f.a.add(direct);
    const visible = tree('visible-a'); const visibleB = tree('inner'); setAssetReference(visibleB, { assetId: 'b' });
    const foreign = tree('same'); digest(foreign, 'sha-b'); visibleB.add(foreign);
    const visibleC = tree('same'); setAssetReference(visibleC, { assetId: 'c' }); digest(visibleC, 'sha-c');
    visible.add(visibleB, visibleC);
    // C deliberately has no baked cache entry: the occurrence's own provenance must be used.
    const result = await createIntegrationCapture(f.instancer, true)({ catalogId: 'a' }, null, visible);
    expect(result.inner.same.tree).toBe(c); expect(result.inner.same.sourceSha256).toBe('sha-c');
  });

  it('builds source.inner once per file while counting repeated occurrences against the placement cap', async () => {
    const f = fixture(); const repeated = tree('second'); setAssetReference(repeated, { assetId: 'b' }); f.a.add(repeated);
    const walk = vi.spyOn(plan, 'integrationNodes');
    try {
      const result = await createIntegrationCapture(f.instancer, true)({ catalogId: 'a' }, null);
      expect(result.inner.inner).toBe(result.inner.second);
      expect(f.decodeFreshModel).toHaveBeenCalledTimes(2); expect(walk).toHaveBeenCalledTimes(2);
    } finally { walk.mockRestore(); }
    Object.defineProperty(f.instancer, 'maxPlacementsPerLoad', { value: 3 });
    const capture = createIntegrationCapture(f.instancer, true);
    await capture({ catalogId: 'a' }, null);
    await expect(capture({ catalogId: 'a' }, null)).rejects.toMatchObject({ code: 'placement-cap' });
  });

  it('rejects a diamond by its occurrence count without walking its exponentially many paths', async () => {
    const f = fixture(); f.defs.clear(); f.baked.clear();
    const levels = 13; // 8191 occurrences; only 13 different source files.
    for (let i = 0; i < levels; i++) {
      const id = `part-${i}`; const n = tree(id); digest(n, `sha-${id}`);
      if (i + 1 < levels) for (const name of ['left', 'right']) {
        const child = tree(name); setAssetReference(child, { assetId: `part-${i + 1}` }); n.add(child);
      }
      f.defs.set(id, n); const baked = {}; digest(baked, `sha-${id}`); f.baked.set(id, baked);
    }
    const walk = vi.spyOn(plan, 'integrationNodes');
    try {
      await expect(createIntegrationCapture(f.instancer, true)({ catalogId: 'part-0' }, null)).rejects.toMatchObject({ code: 'placement-cap' });
      expect(f.decodeFreshModel).toHaveBeenCalledTimes(levels); expect(walk).toHaveBeenCalledTimes(levels);
    } finally { walk.mockRestore(); }
  });
});
