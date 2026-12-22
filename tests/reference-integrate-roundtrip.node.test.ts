// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 1 step 1 — the address map there and back, purely on texts.
 *
 * Contract rules touched: node-identity 4 (an address that cannot be mapped comes back
 * unchanged WITH a reason, never a guess), 5 (two placements of one part share no id),
 * 6 (the one place that rewrites an archive is the copy), 9 (archive stays text).
 */
import { describe, it, expect, vi } from 'vitest';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';

// Counts derivations (hashes) so the cache can be proven without any timing.
const derivations = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/core/engine/rv-reference-integrate-ids', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-reference-integrate-ids')>();
  return {
    ...actual,
    integratedNodeId: (root: string, src: string) => { derivations.count += 1; return actual.integratedNodeId(root, src); },
  };
});
import {
  buildForwardMap, buildInverseMap, classify, mapContentRelative, remapBindingForCopy,
  type IntegrateContext, type IntegrateLevel,
} from '../src/core/engine/rv-reference-integrate-map';
import { encodeBinding } from '../src/core/engine/rv-integrated-reference';

const P = 'cell-1';
const R = 'r';
const OWN = ['n1', 'n2', 'n3', 'n4', 'n5'];
const B = 'bref';
const INNER_ROOT = 'br';
const INNER = ['i1', 'i2', 'i3'];

const innerLevel: IntegrateLevel = {
  contentRootSourceId: INNER_ROOT, rootMergesWithPlacement: true, sourceIds: [INNER_ROOT, ...INNER],
};
const level = (merges = true, withInner = true): IntegrateLevel => ({
  contentRootSourceId: R,
  rootMergesWithPlacement: merges,
  sourceIds: [R, ...OWN, B],
  inner: withInner ? { [B]: innerLevel } : { [B]: null },
});
const oneLevel = (merges = true, placementId = P): IntegrateContext => ({ placementId, recursive: false, content: level(merges, false) });
const full = (merges = true): IntegrateContext => ({ placementId: P, recursive: true, content: level(merges, true) });

const Bp = d(P, B);

describe('forward map (one level)', () => {
  const fwd = buildForwardMap(oneLevel());

  it('maps own nodes, the root and the placement itself', () => {
    expect(fwd.map(`${P}#n1`)).toEqual({ address: `#${d(P, 'n1')}` });
    expect(fwd.map(`${P}#${R}`)).toEqual({ address: `#${P}` });
    expect(fwd.map(`#${P}`)).toEqual({ address: `#${P}` });
    expect(fwd.map(`${P}#${B}`)).toEqual({ address: `#${Bp}` });
  });

  it('inner references stay references: <p>/<b>#<id> -> <b\'>#<id>, one level deeper keeps the tail', () => {
    expect(fwd.map(`${P}/${B}#i1`)).toEqual({ address: `${Bp}#i1` });
    expect(fwd.map(`${P}/${B}/c#i1`)).toEqual({ address: `${Bp}/c#i1` });
  });

  it('the content-relative short forms are a form change', () => {
    expect(mapContentRelative('#n2', oneLevel())).toEqual({ address: `#${d(P, 'n2')}` });
    expect(mapContentRelative(`#${R}`, oneLevel())).toEqual({ address: `#${P}` });
    expect(mapContentRelative(`${B}#i2`, oneLevel())).toEqual({ address: `${Bp}#i2` });
    expect(fwd.contentRelative('#n2')).toEqual({ address: `#${d(P, 'n2')}` });
  });
});

describe('forward map: only listed inner references (rule 4) and no re-derivation per address', () => {
  it('an address through an ordinary node is refused, one level and in full', () => {
    for (const ctx of [oneLevel(), full()]) {
      expect(buildForwardMap(ctx).map(`${P}/n1#x`)).toEqual({ address: `${P}/n1#x`, unresolved: 'nested-level-unknown' });
    }
  });

  it('the number of derivations does not depend on the number of map() calls', () => {
    const ids = Array.from({ length: 500 }, (_, i) => `s${i}`);
    const ctx: IntegrateContext = {
      placementId: P, recursive: false,
      content: { contentRootSourceId: 's0', rootMergesWithPlacement: true, sourceIds: ids, inner: {} },
    };
    const before = derivations.count;
    const fwd = buildForwardMap(ctx);
    fwd.map(`${P}#s1`);
    const afterFirst = derivations.count - before;
    for (let i = 0; i < 1000; i += 1) fwd.map(`${P}#s${i % 500}`);
    expect(derivations.count - before).toBe(afterFirst);
    expect(afterFirst).toBeLessThanOrEqual(500);
  });
});

describe('forward map (full)', () => {
  const fwd = buildForwardMap(full());
  const Bpp = Bp; // b' = d(p, b)

  it('inner content is integrated from the inner root: <p>/<b>#<id> -> #d(b\', id)', () => {
    expect(fwd.map(`${P}/${B}#i1`)).toEqual({ address: `#${d(Bpp, 'i1')}` });
    expect(fwd.map(`${P}/${B}#${INNER_ROOT}`)).toEqual({ address: `#${Bpp}` });
    expect(mapContentRelative(`${B}#i3`, full())).toEqual({ address: `#${d(Bpp, 'i3')}` });
  });
});

describe('round trip: forward, then the inverse map gives the starting address', () => {
  const ADDRS_ONE = [
    `${P}#n1`, `${P}#n2`, `${P}#n3`, `${P}#n4`, `${P}#n5`, `${P}#${B}`,
    `${P}/${B}#i1`, `${P}/${B}#i2`, `${P}/${B}#i3`, `${P}/${B}/c#i1`,
  ];
  const ADDRS_FULL = [`${P}#n1`, `${P}#n5`, `${P}#${B}`, `${P}/${B}#i1`, `${P}/${B}#i2`, `${P}/${B}#i3`];

  it('6a one level', () => {
    const fwd = buildForwardMap(oneLevel());
    const inv = buildInverseMap(oneLevel());
    for (const a of ADDRS_ONE) {
      const f = fwd.map(a);
      expect(f.unresolved).toBeUndefined();
      expect(inv.originalOf(f.address)).toEqual({ address: a });
    }
  });

  it('6b full', () => {
    const fwd = buildForwardMap(full());
    const inv = buildInverseMap(full());
    for (const a of ADDRS_FULL) {
      const f = fwd.map(a);
      expect(f.unresolved).toBeUndefined();
      expect(inv.originalOf(f.address)).toEqual({ address: a });
    }
  });

  it('6c documented normalisation: <p>#<root> and #p both give #p, the inverse writes #p', () => {
    for (const ctx of [oneLevel(), full()]) {
      const fwd = buildForwardMap(ctx);
      const inv = buildInverseMap(ctx);
      expect(fwd.map(`${P}#${R}`).address).toBe(`#${P}`);
      expect(fwd.map(`#${P}`).address).toBe(`#${P}`);
      expect(inv.originalOf(`#${P}`)).toEqual({ address: `#${P}` });
    }
  });

  it('6d the inner root normalises likewise when integrated in full: <p>/<b>#<br> gives #b\', inverse <p>#<b>', () => {
    const fwd = buildForwardMap(full());
    const inv = buildInverseMap(full());
    expect(fwd.map(`${P}/${B}#${INNER_ROOT}`).address).toBe(`#${Bp}`);
    expect(inv.originalOf(`#${Bp}`)).toEqual({ address: `${P}#${B}` });
  });

  it('6e wrapper-node case: the root does NOT coincide with p and round-trips exactly', () => {
    for (const ctx of [oneLevel(false), full(false)]) {
      const fwd = buildForwardMap(ctx);
      const inv = buildInverseMap(ctx);
      const f = fwd.map(`${P}#${R}`);
      expect(f).toEqual({ address: `#${d(P, R)}` });
      expect(inv.originalOf(f.address)).toEqual({ address: `${P}#${R}` });
      expect(inv.originalOf(`#${P}`)).toEqual({ address: `#${P}` });
    }
  });
});

describe('7 the same part integrated twice shares no id', () => {
  it('p1 and p2 produce disjoint derived ids', () => {
    const f1 = buildForwardMap(oneLevel(true, 'cell-1'));
    const f2 = buildForwardMap(oneLevel(true, 'cell-2'));
    const ids1 = [...OWN, B].map((n) => f1.map(`cell-1#${n}`).address);
    const ids2 = [...OWN, B].map((n) => f2.map(`cell-2#${n}`).address);
    for (const a of ids1) expect(ids2).not.toContain(a);
    expect(new Set([...ids1, ...ids2]).size).toBe(ids1.length + ids2.length);
  });
});

describe('8 classify', () => {
  const sources = [R, 'n1', 'n2', 'n3'];
  const base = { placementId: P, contentRootSourceId: R, rootMergesWithPlacement: true, sourceIds: sources };
  const present = (ids: string[]) => ids.map((s) => (s === R ? P : d(P, s)));

  it('classifies each node and source id', () => {
    const nodes = [...present([R, 'n1', 'n3']), 'brand-new'];
    const out = classify({ ...base, nodeIds: nodes, currentLibraryIds: [R, 'n1', 'n2', 'n3'] });
    const kind = (src?: string, node?: string) => out.find((e) => (src ? e.sourceId === src : e.nodeId === node))?.kind;
    expect(kind('n1')).toBe('integrated');
    expect(kind(R)).toBe('integrated');
    expect(kind('n2')).toBe('removed');
    expect(kind(undefined, 'brand-new')).toBe('added-later');
  });

  it('a node gone in the library is never reported as added-later', () => {
    const nodes = present([R, 'n1', 'n2', 'n3']);
    const out = classify({ ...base, nodeIds: nodes, currentLibraryIds: [R, 'n1', 'n3'] });
    const n2 = out.find((e) => e.sourceId === 'n2');
    expect(n2?.kind).toBe('gone-in-library');
    expect(n2?.nodePresent).toBe(true);
    expect(out.some((e) => e.kind === 'added-later')).toBe(false);
  });

  it('without a library list there is no gone-in-library', () => {
    const out = classify({ ...base, nodeIds: present([R, 'n1']) });
    expect(out.some((e) => e.kind === 'gone-in-library')).toBe(false);
    expect(out.find((e) => e.sourceId === 'n3')?.kind).toBe('removed');
  });
});

describe('9 unmappable or foreign addresses come back unchanged with a reason', () => {
  const fwd = buildForwardMap(oneLevel());
  const inv = buildInverseMap(oneLevel());

  it('forward', () => {
    expect(fwd.map('other#n1')).toEqual({ address: 'other#n1', unresolved: 'outside-placement' });
    expect(fwd.map('#something')).toEqual({ address: '#something', unresolved: 'outside-placement' });
    expect(fwd.map(`${P}#unknown`)).toEqual({ address: `${P}#unknown`, unresolved: 'unknown-source-id' });
    expect(fwd.map(`${P}/not-inner#i1`)).toEqual({ address: `${P}/not-inner#i1`, unresolved: 'unknown-source-id' });
  });

  it('full with an inner level missing', () => {
    const ctx: IntegrateContext = { placementId: P, recursive: true, content: { ...level(true, false), inner: {} } };
    expect(buildForwardMap(ctx).map(`${P}/${B}#i1`)).toEqual({ address: `${P}/${B}#i1`, unresolved: 'nested-level-unknown' });
  });

  it('inverse: an id of nobody', () => {
    expect(inv.originalOf('#nobody')).toEqual({ address: '#nobody', unresolved: 'unknown-derived-id' });
    expect(inv.originalOf('x/y#z')).toEqual({ address: 'x/y#z', unresolved: 'unknown-derived-id' });
  });
});

describe('10 remapBindingForCopy', () => {
  const binding = {
    reference: { AssetPath: 'lib/slide.glb' },
    overrides: {
      byAddress: { '#n1': { Drive: { Speed: 1 } } },
      links: { in: `cell-1#n2`, deep: `cell-1/bref#i1`, self: '#cell-1', outside: 'cell-9#n2', other: 'cell-1x#n2' },
    },
    placement: { note: 'cell-1 stays text', hashed: 'Track #3' },
  };
  const text = encodeBinding(binding);

  it('inner references follow the copy, outer ones and everything else stay byte for byte', () => {
    const out = remapBindingForCopy(text, 'cell-1', 'cell-2');
    const parsed = JSON.parse(out);
    expect(parsed.overrides.links).toEqual({
      in: 'cell-2#n2', deep: 'cell-2/bref#i1', self: '#cell-2', outside: 'cell-9#n2', other: 'cell-1x#n2',
    });
    expect(parsed.placement).toEqual(binding.placement);
    expect(parsed.overrides.byAddress).toEqual(binding.overrides.byAddress);
    // everything but the three changed values is byte-identical
    expect(out.replace(/cell-2/g, 'cell-1')).toBe(text);
  });

  it('copy to the same id and a text without a match is returned as it was', () => {
    expect(remapBindingForCopy(text, 'cell-1', 'cell-1')).toBe(text);
    expect(remapBindingForCopy(text, 'absent', 'cell-2')).toBe(text);
  });

  it('an override target key is another file address even when its bare id equals the copied root id', () => {
    const original = encodeBinding({ reference: { assetId: 'part' }, overrides: {
      byAddress: { '#cell-1': { X: { Target: { type: 'ComponentReference', address: '#cell-1' } } } },
    } });
    const out = JSON.parse(remapBindingForCopy(original, 'cell-1', 'cell-2'));
    expect(Object.keys(out.overrides.byAddress)).toEqual(['#cell-1']);
    expect(out.overrides.byAddress['#cell-1'].X.Target.address).toBe('#cell-2');
  });

  it('maps document values and the own occurrence in a single pass without remapping a newly written id', () => {
    const original = encodeBinding({ reference: {}, overrides: { value: '#cell-1', peer: '#cell-2' } });
    const out = JSON.parse(remapBindingForCopy(original, 'cell-1', 'cell-2', address => address === '#cell-2' ? '#peer-copy' : address));
    expect(out.overrides).toEqual({ value: '#cell-2', peer: '#peer-copy' });
  });
});
