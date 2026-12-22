// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2646 P1 §9.1: absent destinations must be judged by their existing anchors. */
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { outermostReference } from '../src/core/engine/rv-reference-scope';
import { guardReferenceOp, opTargetPaths } from '../src/core/ops/rv-reference-guard';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { OP_FIXTURES } from './helpers/rv-op-fixtures';

function fixture() {
  const nodes = new Map<string, Object3D>();
  const add = (path: string, reference?: 'placed' | 'embedded') => {
    const node = new Object3D(); node.name = path.split('/').at(-1)!;
    nodes.get(path.slice(0, path.lastIndexOf('/')))?.add(node);
    if (reference) setAssetReference(node, { assetId: 'synthetic-part', ...(reference === 'embedded' ? { embedded: true } : {}) });
    nodes.set(path, node); return node;
  };
  const root = add('Doc');
  add('Doc/Own'); add('Doc/Own/Source');
  const placed = add('Doc/Placed', 'placed'); add('Doc/Placed/Inner');
  add('Doc/Placed/Nested', 'placed'); add('Doc/Placed/Nested/Leaf');
  add('Doc/Placed/Embedded', 'embedded'); add('Doc/Placed/Embedded/Leaf');
  add('Doc/Embedded', 'embedded'); add('Doc/Embedded/Inner');
  // Integrated content has no live placement marker.
  add('Doc/Integrated'); add('Doc/Integrated/Inner');
  const locate = (path: string) => {
    const node = nodes.get(path);
    return node ? { reference: outermostReference(node, root) } : null;
  };
  return { root, nodes, placed, locate };
}

// Persisted, unnormalised logs can contain recursive composites even though
// RvCompositeOp only permits primitive children. Deliberately cross that type
// boundary here to exercise the guard's defensive recursion.
function recursiveComposite(label: string, ops: RvOp[]): RvOp {
  return { ...assetOpHeader(), kind: 'composite', label, ops } as unknown as RvOp;
}

function creation(kind: 'createNode' | 'cloneNode' | 'importCad', path: string): RvOp {
  const sample = structuredClone(OP_FIXTURES[kind]);
  switch (sample.kind) {
    case 'createNode': return { ...sample, ...assetOpHeader(), nodePath: path };
    case 'cloneNode': return { ...sample, ...assetOpHeader(), nodePath: path, sourcePath: 'Doc/Own/Source' };
    case 'importCad': return { ...sample, ...assetOpHeader(), rootPath: path };
    default: throw new Error('Expected a creation fixture');
  }
}

describe('plan-2646 §9.1 creation anchors', () => {
  for (const kind of ['createNode', 'cloneNode', 'importCad'] as const) {
    it.each([
      ['Doc/Placed', 'Doc/Placed'],
      ['Doc/Placed/Inner', 'Doc/Placed/Inner'],
      ['Doc/Placed/Planned/AlsoPlanned', 'Doc/Placed'],
      ['Doc/Placed/Nested/Leaf', 'Doc/Placed/Nested/Leaf'],
      ['Doc/Placed/Embedded/Leaf', 'Doc/Placed/Embedded/Leaf'],
    ])(`${kind} refuses an absent child under %s using anchor %s`, (parent, anchor) => {
      const r = fixture(), path = `${parent}/New`;
      expect(r.locate(path)).toBeNull();
      const verdict = guardReferenceOp(creation(kind, path), r.locate);
      expect(verdict).toMatchObject({ ok: false, reason: 'structural-in-reference', nodePath: anchor });
      if (!verdict.ok) {
        expect(verdict.referenceNode).toBe(r.placed);
        expect(verdict.message).toContain('referenced asset');
      }
    });

    it.each(['Doc/Own', 'Doc/Own/Planned', 'Doc/Integrated/Inner', 'Doc/Embedded/Inner', 'Doc', ''])
      (`${kind} allows owned, integrated, embedded and document-root anchors (%s)`, parent => {
        const r = fixture();
        expect(guardReferenceOp(creation(kind, parent ? `${parent}/New` : 'New'), r.locate))
          .toEqual({ ok: true, scope: 'own-content' });
      });
  }

  it('retains the clone source check even when its destination is owned', () => {
    const r = fixture();
    const op: RvOp = { ...assetOpHeader(), kind: 'cloneNode', sourcePath: 'Doc/Placed/Inner', nodePath: 'Doc/Own/Copy' };
    expect(guardReferenceOp(op, r.locate)).toMatchObject({ ok: false,
      reason: 'structural-in-reference', nodePath: 'Doc/Placed/Inner' });
    expect(opTargetPaths(op)).toEqual(['Doc/Placed/Inner', 'Doc/Own/Copy']);
  });

  it('recurses through composites and reports the structural leaf anchor after a legal override', () => {
    const r = fixture();
    const op = recursiveComposite('Nested create', [
      { ...assetOpHeader(), kind: 'setField', nodePath: 'Doc/Placed/Inner', componentType: 'Drive', fieldName: 'TargetSpeed', value: 2, prev: 1 },
      recursiveComposite('Inner', [
        creation('createNode', 'Doc/Own/Legal'),
        recursiveComposite('Deep', [creation('cloneNode', 'Doc/Placed/Planned/Copy')]),
      ]),
    ]);
    expect(guardReferenceOp(op, r.locate)).toMatchObject({ ok: false,
      reason: 'structural-in-reference', nodePath: 'Doc/Placed' });
  });

  it('stops ownership lookup at the open document boundary', () => {
    const r = fixture(), outside = new Object3D();
    setAssetReference(outside, { assetId: 'outer-document' }); outside.add(r.root);
    expect(guardReferenceOp(creation('createNode', 'Doc/Own/New'), r.locate)).toEqual({ ok: true, scope: 'own-content' });
  });
});
