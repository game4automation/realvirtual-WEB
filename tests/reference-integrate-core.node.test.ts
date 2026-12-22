// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 1 step 1 — the pure core: the frozen id derivation and the
 * archive format (`Binding`, `IntegratedSources`, `Baseline`).
 *
 * Contract rules touched: node-identity 3 (deterministic ids), 4 (nothing is guessed),
 * 5 (no shared ids between two placements), 6 (copy / integrate = duplicate),
 * 9 (the archive is text, no visitor reads into it).
 */
import { describe, it, expect } from 'vitest';
import { seedNodeId } from '../src/core/engine/rv-node-id-seed.mjs';
import { integratedNodeId } from '../src/core/engine/rv-reference-integrate-ids';
import { integratedNodeId as provisionalIntegratedNodeId } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';
import {
  baselineFingerprint, decodeBaseline, decodeBinding, decodeSourceIds, encodeBaseline,
  encodeBinding, encodeSourceIds, reconcileSourceIdLists,
} from '../src/core/engine/rv-integrated-reference';
import { deriveLevelIds } from '../src/core/engine/rv-reference-integrate-map';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

describe('integratedNodeId (frozen derivation, plan-2492 2.3)', () => {
  // FROZEN: these literals were computed once from UUIDv5(rv namespace, "\0integrate\0<root>\0<source>").
  // If one of them ever changes, the rule changed and every saved integrated file is orphaned.
  const VECTORS: Array<[string, string, string]> = [
    [P1, 'nid-slide', '49fd93ec-c823-5206-8f32-b5dc6d2803f7'],
    [P2, 'nid-slide', '49a837b1-43cb-5339-ab6c-b99a9d4dc46e'],
    [P1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '38a9d567-0079-561c-9d5c-32931e0cac1c'],
    ['cell-a', 'x-1', 'c8cebbe0-f66e-5bd7-9650-5f2feb744c12'],
    ['cell-a', 'x-2', 'f2a2936f-1721-5d57-9855-4f9e019ea70b'],
  ];

  it('1a matches the frozen vectors', () => {
    for (const [root, src, want] of VECTORS) expect(integratedNodeId(root, src)).toBe(want);
  });

  it('1b equals the seed rule spelled out and the provisional step-1 function', () => {
    for (const [root, src] of VECTORS) {
      expect(integratedNodeId(root, src)).toBe(seedNodeId(`\u0000integrate\u0000${root}\u0000${src}`));
      expect(integratedNodeId(root, src)).toBe(provisionalIntegratedNodeId(root, src));
    }
  });

  it('1c different root ids give different ids; no "/" and no "#" in any id', () => {
    expect(integratedNodeId(P1, 'x')).not.toBe(integratedNodeId(P2, 'x'));
    for (const [root, src] of VECTORS) expect(integratedNodeId(root, src)).not.toMatch(/[/#]/);
  });
});

describe('rule 10: the id is derived from the NEAREST integrated root', () => {
  // The part carries an already integrated inner subtree: root b_src with content d(b_src, x).
  const B = 'inner-root';
  const X = ['ix-1', 'ix-2', 'ix-3'];
  const oldInner = X.map((x) => integratedNodeId(B, x));
  const partIds = ['part-root', 'part-n1', B, ...oldInner];

  it('2 inner ids are d(newInnerRoot, source), not d(p, oldDerived)', () => {
    const map = deriveLevelIds(P1, {
      contentRootSourceId: 'part-root', rootMergesWithPlacement: true, sourceIds: partIds,
      integratedInner: [{ rootSourceId: B, innerSourceIds: X }],
    });
    const newRoot = integratedNodeId(P1, B);
    expect(map.get(B)).toBe(newRoot);
    for (let i = 0; i < X.length; i += 1) {
      expect(map.get(oldInner[i])).toBe(integratedNodeId(newRoot, X[i]));
      expect(map.get(oldInner[i])).not.toBe(integratedNodeId(P1, oldInner[i]));
    }
    expect(map.get('part-root')).toBe(P1);
    expect(map.get('part-n1')).toBe(integratedNodeId(P1, 'part-n1'));
  });

  it('2b the inner inverse over the INNER source list finds every inner node again', () => {
    const map = deriveLevelIds(P1, {
      contentRootSourceId: 'part-root', rootMergesWithPlacement: true, sourceIds: partIds,
      integratedInner: [{ rootSourceId: B, innerSourceIds: X }],
    });
    const newRoot = map.get(B) as string;
    for (const x of X) {
      // recompute from the carried inner list only (no library state)
      const derived = integratedNodeId(newRoot, x);
      const back = [...map.entries()].find(([, v]) => v === derived);
      expect(back?.[0]).toBe(integratedNodeId(B, x));
    }
  });

  it('2c two levels of already integrated content follow the chain', () => {
    const C = integratedNodeId(B, 'ix-1'); // an inner node that is itself an integrated root
    const Y = ['iy-1'];
    const deepOld = integratedNodeId(C, 'iy-1');
    const ids = ['part-root', B, ...oldInner, deepOld];
    const map = deriveLevelIds(P1, {
      contentRootSourceId: 'part-root', rootMergesWithPlacement: true, sourceIds: ids,
      integratedInner: [{ rootSourceId: B, innerSourceIds: X, integratedInner: [{ rootSourceId: C, innerSourceIds: Y }] }],
    });
    const newB = integratedNodeId(P1, B);
    const newC = integratedNodeId(newB, 'ix-1');
    expect(map.get(C)).toBe(newC);
    expect(map.get(deepOld)).toBe(integratedNodeId(newC, 'iy-1'));
  });

  it('2d a merged archive root has no separate derived node whose id could capture an unrelated outer node', () => {
    const unrelated = integratedNodeId(B, 'merged-root');
    const map = deriveLevelIds(P1, {
      contentRootSourceId: 'part-root', rootMergesWithPlacement: true,
      sourceIds: ['part-root', B, unrelated, integratedNodeId(B, 'x')],
      integratedInner: [{ rootSourceId: B, innerSourceIds: ['merged-root', 'x'], mergedRootSourceId: 'merged-root' }],
    });
    expect(map.get(unrelated)).toBe(integratedNodeId(P1, unrelated));
    expect(map.get(integratedNodeId(B, 'x'))).toBe(integratedNodeId(integratedNodeId(P1, B), 'x'));
  });
});

describe('reconcileSourceIdLists', () => {
  const old = encodeSourceIds([P1, P2]);
  const current = encodeSourceIds(['scene', P1, P2]);

  it('accepts identical ids even across encodings', () => {
    expect(reconcileSourceIdLists(old, old, null)).toBe(old);
    expect(reconcileSourceIdLists(old, `j${JSON.stringify([P1, P2])}`, null)).toBe(old);
  });

  it('keeps the root in either direction and preserves the other ids in order', () => {
    expect(reconcileSourceIdLists(old, current, 'scene')).toBe(current);
    expect(reconcileSourceIdLists(current, old, 'scene')).toBe(current);
    expect(reconcileSourceIdLists(old, encodeSourceIds([P1, 'scene', P2]), 'scene')).toBe(current);
  });

  it('rejects unknown roots, other changes, duplicates, reordered ids and malformed lists', () => {
    expect(reconcileSourceIdLists(old, current, null)).toBeNull();
    for (const ids of [[P1], [P1, 'renamed'], ['other', P1, P2], [P2, P1], ['scene', P2, P1]]) {
      expect(reconcileSourceIdLists(old, encodeSourceIds(ids), 'scene')).toBeNull();
    }
    expect(reconcileSourceIdLists(current, encodeSourceIds(['scene', 'scene', P1, P2]), 'scene')).toBeNull();
    expect(reconcileSourceIdLists('j[', current, 'scene')).toBeNull();
  });
});

describe('encodeSourceIds / decodeSourceIds', () => {
  const U = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

  it('3a pure UUID list is compact: 22 chars per id after the 1-char form marker', () => {
    const ids = [U(1), U(2), U(3)];
    const text = encodeSourceIds(ids);
    expect(text[0]).toBe('u');
    expect(text.length).toBe(1 + 22 * 3);
    expect(text).toMatch(/^u[A-Za-z0-9_-]+$/);
    expect(decodeSourceIds(text)).toEqual(ids);
  });

  it('3b a mixed list with authored ids falls back losslessly (form "j")', () => {
    const ids = [U(1), 'nid-slide', 'Weird "id"/with#oddä', U(2), 'UPPER-0000-4000-8000-000000000001'];
    const text = encodeSourceIds(ids);
    expect(text[0]).toBe('j');
    expect(decodeSourceIds(text)).toEqual(ids);
  });

  it('3c an upper-case UUID is not silently lower-cased', () => {
    const ids = ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'];
    expect(decodeSourceIds(encodeSourceIds(ids))).toEqual(ids);
  });

  it('3d empty list round-trips, in both forms', () => {
    expect(decodeSourceIds(encodeSourceIds([]))).toEqual([]);
    expect(decodeSourceIds('j[]')).toEqual([]);
  });

  it('3e 10000 ids round-trip (correctness only)', () => {
    const ids = Array.from({ length: 10000 }, (_, i) => integratedNodeId(P1, `n${i}`));
    const text = encodeSourceIds(ids);
    expect(text.length).toBe(1 + 22 * 10000);
    expect(decodeSourceIds(text)).toEqual(ids);
  });

  it('3f a malformed text throws instead of returning a guess', () => {
    expect(() => decodeSourceIds('x')).toThrow();
    expect(() => decodeSourceIds('uabc')).toThrow();
    expect(() => decodeSourceIds('j{}')).toThrow();
  });
});

describe('encodeBinding / decodeBinding', () => {
  it('4a the same binding with another key order gives byte-identical text', () => {
    const a = encodeBinding({ reference: { Path: 'a.glb', Id: 1 }, overrides: { z: 1, a: { y: 2, b: 3 } }, placement: { x: 1 } });
    const b = encodeBinding({ placement: { x: 1 }, overrides: { a: { b: 3, y: 2 }, z: 1 }, reference: { Id: 1, Path: 'a.glb' } });
    expect(a).toBe(b);
  });

  it('4b round trip keeps every value and the addresses inside untouched', () => {
    const binding = {
      reference: { AssetPath: 'lib/slide.glb', hint: 'h' },
      overrides: { byAddress: { '#nid-slide': { Drive: { Speed: 3 } }, 'cell/inner#q': { Sensor: { Range: 2 } } } },
    };
    const text = encodeBinding(binding);
    expect(decodeBinding(text)).toEqual(binding);
    expect(text).toContain('"cell/inner#q"');
  });

  it('4c optional parts stay absent', () => {
    const text = encodeBinding({ reference: { a: 1 } });
    expect(decodeBinding(text)).toEqual({ reference: { a: 1 } });
  });
});

describe('baselineFingerprint / encodeBaseline', () => {
  const node = { components: { Drive: { Speed: 5, Dir: 'X' } }, localTransform: [0, 1, 2, 0, 0, 0, 1, 1, 1, 1], parentSourceId: 'root-src' };

  it('5a is 8 hex chars and stable', () => {
    const fp = baselineFingerprint(node);
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
    expect(baselineFingerprint({ ...node, components: { Drive: { Dir: 'X', Speed: 5 } } })).toBe(fp);
  });

  it('5b differs on a changed value, transform or parent', () => {
    const fp = baselineFingerprint(node);
    expect(baselineFingerprint({ ...node, components: { Drive: { Speed: 6, Dir: 'X' } } })).not.toBe(fp);
    expect(baselineFingerprint({ ...node, localTransform: [0, 1, 3, 0, 0, 0, 1, 1, 1, 1] })).not.toBe(fp);
    expect(baselineFingerprint({ ...node, parentSourceId: 'other-src' })).not.toBe(fp);
    expect(baselineFingerprint({ ...node, parentSourceId: null })).not.toBe(fp);
  });

  it('5c uses the SOURCE id of the parent: a copy (different derived ids) keeps the fingerprint', () => {
    // The input has no derived ids at all, so the copy cannot change it (binding rule 6).
    const original = baselineFingerprint(node);
    const copy = baselineFingerprint({ ...node });
    expect(copy).toBe(original);
    // ... while the derived parent ids of two placements differ and are NOT an input.
    expect(integratedNodeId(P1, 'root-src')).not.toBe(integratedNodeId(P2, 'root-src'));
  });

  it('5d baseline text: 8 hex per node, no separator, order kept', () => {
    const fps = ['0123abcd', 'ffffffff', '00000000'];
    const text = encodeBaseline(fps);
    expect(text).toBe('0123abcdffffffff00000000');
    expect(decodeBaseline(text)).toEqual(fps);
    expect(decodeBaseline('')).toEqual([]);
    expect(() => decodeBaseline('0123abc')).toThrow();
    expect(() => encodeBaseline(['xyz'])).toThrow();
  });
});
