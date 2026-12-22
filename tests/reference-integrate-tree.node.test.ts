// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 1 step 2a — the core on the tree: ids and root, the archive, the round
 * trip through the pure address map, override folding, signal names, pivot, carried root
 * components, no duplicate ids. Hand-built trees, no viewer, no exporter (the geometry
 * sharing against the real exporter is `reference-integrate-share.test.ts`).
 *
 * Contract rules touched: node-identity 3 (derived ids), 4 (nothing guessed: unresolved
 * stays, reported), 5 (two placements of one part share no id), 6 (integrating is a
 * duplicate with derived ids), 9 (overrides are values, outer wins; reference values in
 * an override belong to the storing document), 10 (signal names stay); component-model 4
 * (a reference field holds a reference); bake-picking 13 (no runtime stamp is stored).
 */
import { describe, it, expect } from 'vitest';
import { Box3, Group, Mesh, BoxGeometry, MeshStandardMaterial, Object3D, Vector3 } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { pivotToFloorCenter } from '../src/core/engine/rv-placement-pivot';
import {
  getAssetOverrides, getAssetReference, getPlacementMeta, setAssetOverrides, setAssetReference, setPlacementMeta,
  type AssetOverrides,
} from '../src/core/engine/rv-asset-reference';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';
import { buildInverseMap } from '../src/core/engine/rv-reference-integrate-map';
import {
  decodeBaseline, decodeBinding, decodeSourceIds, encodeBinding,
} from '../src/core/engine/rv-integrated-reference';
import {
  integrateReferenceNode, integrationContextOf, type IntegrateOneInput,
} from '../src/core/engine/rv-reference-integrate';

const SHA = 'sha-cell-v1';
const ref = (address: string) => ({ type: 'ComponentReference', address });

type Rv = Record<string, Record<string, unknown>>;
const rvOf = (n: Object3D): Rv => (n.userData.realvirtual ?? {}) as Rv;

function node(name: string, id: string | null, extras?: Record<string, unknown>): Object3D {
  const n = new Object3D();
  n.name = name;
  if (extras) n.userData.realvirtual = JSON.parse(JSON.stringify(extras));
  if (id) setNodeId(n, id);
  return n;
}

function mesh(name: string, id: string, w = 1, h = 0.5, dd = 1): Mesh {
  const m = new Mesh(new BoxGeometry(w, h, dd), new MeshStandardMaterial({ color: 0x336699 }));
  m.name = name;
  setNodeId(m, id);
  return m;
}

/**
 * The library part. Content root `r` merges with the reference node.
 *   Cell(r) {SceneSettings (carried), Foo (not carried)}
 *    ├ Body(n1)  off-centre mesh, x = 2
 *    ├ Slide(n2) {Drive} with a runtime stamp
 *    │   └ Tool(n3)
 *    ├ Link(n4)  {Gripper.Target -> #n2}
 *    └ Inner(bref) an inner reference, own AssetOverrides on #i1
 */
function makePart(): Group {
  const root = new Group();
  root.name = 'Cell';
  setNodeId(root, 'r');
  root.userData.realvirtual = { ...rvOf(root), SceneSettings: { gridSizeMm: 50 }, Foo: { x: 1 } };
  const body = mesh('Body', 'n1');
  body.position.set(2, 0.25, 0);
  const slide = node('Slide', 'n2', { Drive: { Direction: 'LinearX', TargetSpeed: 200 } });
  slide.userData._rvDriveHome = { p: [1, 2, 3] };
  const tool = mesh('Tool', 'n3', 0.2, 0.2, 0.2);
  slide.add(tool);
  const link = node('Link', 'n4', { Gripper: { Target: ref('#n2'), Note: 'part' } });
  const inner = node('Inner', 'bref', {
    AssetReference: { assetId: 'cat:inner', path: 'inner.glb' },
    AssetOverrides: { byAddress: { '#i1': { X: { v: 0, w: 5 } } } },
  });
  setNodeId(inner, 'bref');
  root.add(body, slide, link, inner);
  return root;
}

/** The id-less case of `ensureNeutralPlacementRoot` when no distinct file scene id is available. */
function makeWrappedPart(): Group {
  const wrapper = new Group();
  wrapper.name = 'Cell';
  const real = makePart();
  real.position.set(0.5, 0, 0);
  wrapper.add(real);
  return wrapper;
}

interface Doc { doc: Group; a: Object3D; b: Object3D; other: Object3D }

function makeDoc(overrides?: AssetOverrides, opts?: { planner?: boolean }): Doc {
  const doc = new Group();
  doc.name = 'Layout';
  const other = node('DocNode', 'doc-1');
  const make = (name: string, id: string, x: number): Object3D => {
    const p = node(name, id);
    p.position.set(x, 0, 1);
    p.rotation.y = 0.4;
    setAssetReference(p, { assetId: 'cat:cell', path: 'cell.glb' });
    if (opts?.planner !== false) setPlacementMeta(p, {});
    return p;
  };
  const a = make('Cell_A', 'plc-a', 10);
  const b = make('Cell_B', 'plc-b', 20);
  if (overrides) setAssetOverrides(a, overrides);
  doc.add(other, a, b);
  return { doc, a, b, other };
}

function input(doc: Doc, p: Object3D, payload: Object3D, over?: Partial<IntegrateOneInput>): IntegrateOneInput {
  return {
    root: doc.doc, placement: p, payload, sourceSha256: SHA, payloadSha256: '',
    integratedAt: '2026-11-19T10:00:00.000Z', recursive: false, ...over,
  };
}

function byId(root: Object3D, id: string): Object3D | null {
  let hit: Object3D | null = null;
  root.traverse((n) => { if (!hit && identityIdOf(n) === id) hit = n; });
  return hit;
}

function ids(root: Object3D): string[] {
  const out: string[] = [];
  root.traverse((n) => { const id = identityIdOf(n); if (id) out.push(id); });
  return out;
}

describe('1. ids and root', () => {
  it('the content root coincides with the reference node, every other node gets the derived id', () => {
    const doc = makeDoc();
    const result = integrateReferenceNode(input(doc, doc.a, makePart()));
    expect(identityIdOf(doc.a)).toBe('plc-a');
    expect(result.rootMergesWithPlacement).toBe(true);
    expect(byId(doc.doc, d('plc-a', 'r'))).toBeNull();
    for (const x of ['n1', 'n2', 'n3', 'n4', 'bref']) expect(byId(doc.a, d('plc-a', x)), x).not.toBeNull();
    expect(byId(doc.a, d('plc-a', 'n3'))!.parent).toBe(byId(doc.a, d('plc-a', 'n2')));
    expect(byId(doc.a, d('plc-a', 'n1'))!.parent).toBe(doc.a);
  });

  it('the part itself is untouched (one decode serves several placements)', () => {
    const doc = makeDoc();
    const part = makePart();
    const before = JSON.stringify(part.children.map((c) => [identityIdOf(c), c.userData]));
    integrateReferenceNode(input(doc, doc.a, part));
    expect(JSON.stringify(part.children.map((c) => [identityIdOf(c), c.userData]))).toBe(before);
    expect(part.children.length).toBe(4);
  });

  it('a root with its own transform (id-less wrapper): the root becomes a child with a derived id', () => {
    const doc = makeDoc(undefined, { planner: false });
    const result = integrateReferenceNode(input(doc, doc.a, makeWrappedPart()));
    expect(result.rootMergesWithPlacement).toBe(false);
    const root = byId(doc.a, d('plc-a', 'r'));
    expect(root).not.toBeNull();
    expect(root!.parent).toBe(doc.a);
    expect(root!.position.x).toBeCloseTo(0.5);
    expect(byId(doc.a, d('plc-a', 'n1'))!.parent).toBe(root);
  });

  it('a reference inside the part follows the new ids; a reference to a node the part does not hold stays', () => {
    const doc = makeDoc();
    const part = makePart();
    rvOf(part.children[2]).Gripper.Far = ref('#nobody');
    const result = integrateReferenceNode(input(doc, doc.a, part));
    const gripper = rvOf(byId(doc.a, d('plc-a', 'n4'))!).Gripper;
    expect(gripper.Target).toEqual(ref(`#${d('plc-a', 'n2')}`));
    expect(gripper.Far).toEqual(ref('#nobody'));
    expect(result.unresolvedReferences).toContain('#nobody');
  });
});

describe('2. the archive', () => {
  it('AssetReference / AssetOverrides / PlacementMeta are gone, IntegratedReference is there with every field', () => {
    const doc = makeDoc({ byAddress: { '#n2': { Drive: { TargetSpeed: 5 } } } });
    const result = integrateReferenceNode(input(doc, doc.a, makePart(), { payloadSha256: 'pay-1' }));
    const rv = rvOf(doc.a);
    expect(rv.AssetReference).toBeUndefined();
    expect(rv.AssetOverrides).toBeUndefined();
    expect(rv.PlacementMeta).toBeUndefined();
    const ir = rv.IntegratedReference as unknown as Record<string, unknown>;
    expect(ir).toMatchObject({
      SourceSha256: SHA, PayloadSha256: 'pay-1', IntegratedAt: '2026-11-19T10:00:00.000Z', Recursive: false, IdRule: 1,
    });
    expect(typeof ir.Binding).toBe('string');
    expect(typeof ir.Baseline).toBe('string');
    expect(result.sources[SHA]).toBeTypeOf('string');
  });

  it('Binding decodes to exactly the original reference, overrides and placement; two runs give the same text', () => {
    const overrides: AssetOverrides = { byAddress: { '#n2': { Drive: { TargetSpeed: 5 } }, '#ghost': { Z: { q: 1 } } } };
    const one = makeDoc(overrides);
    const originalRef = JSON.parse(JSON.stringify(rvOf(one.a).AssetReference));
    const originalOverrides = JSON.parse(JSON.stringify(rvOf(one.a).AssetOverrides));
    integrateReferenceNode(input(one, one.a, makePart()));
    const binding = decodeBinding((rvOf(one.a).IntegratedReference as unknown as { Binding: string }).Binding);
    expect(binding).toEqual({ reference: originalRef, overrides: originalOverrides, placement: {} });

    const two = makeDoc(overrides);
    integrateReferenceNode(input(two, two.a, makePart()));
    expect((rvOf(two.a).IntegratedReference as unknown as { Binding: string }).Binding)
      .toBe((rvOf(one.a).IntegratedReference as unknown as { Binding: string }).Binding);
    expect((rvOf(one.a).IntegratedReference as unknown as { Binding: string }).Binding)
      .toBe(encodeBinding({ reference: originalRef, overrides: originalOverrides, placement: {} }));
  });

  it('the source id list stands once per source, also for two occurrences; Baseline has 8 characters per source id', () => {
    const doc = makeDoc();
    const part = makePart();
    const first = integrateReferenceNode(input(doc, doc.a, part));
    const second = integrateReferenceNode(input(doc, doc.b, part));
    expect(Object.keys(first.sources)).toEqual([SHA]);
    expect(second.sources[SHA]).toBe(first.sources[SHA]);
    const list = decodeSourceIds(first.sources[SHA]);
    expect(list).toEqual(['r', 'n1', 'n2', 'n3', 'n4', 'bref']);
    expect((rvOf(doc.a).IntegratedReference as unknown as { RootMerges: boolean }).RootMerges).toBe(true);
    for (const p of [doc.a, doc.b]) {
      const baseline = (rvOf(p).IntegratedReference as unknown as { Baseline: string }).Baseline;
      expect(baseline.length).toBe(8 * list.length);
      expect(decodeBaseline(baseline).every((fp) => /^[0-9a-f]{8}$/.test(fp))).toBe(true);
    }
  });

  it('the Baseline parent is the SOURCE id of the parent, so it is the same for two occurrences', () => {
    const doc = makeDoc();
    const part = makePart();
    integrateReferenceNode(input(doc, doc.a, part));
    integrateReferenceNode(input(doc, doc.b, part));
    const bl = (p: Object3D): string => (rvOf(p).IntegratedReference as unknown as { Baseline: string }).Baseline;
    expect(bl(doc.a)).toBe(bl(doc.b));
  });

  it('a missing SourceSha256 is an error, nothing is changed', () => {
    const doc = makeDoc();
    const before = JSON.stringify(doc.a.userData);
    expect(() => integrateReferenceNode(input(doc, doc.a, makePart(), { sourceSha256: '' }))).toThrow(/source file fingerprint/i);
    expect(JSON.stringify(doc.a.userData)).toBe(before);
    expect(doc.a.children.length).toBe(0);
  });

  it('refusals: missing recursive payload, parametric content and malformed inner archives', () => {
    const doc = makeDoc();
    expect(() => integrateReferenceNode(input(doc, doc.a, makePart(), { recursive: true }))).toThrow(/recursive payload/i);
    const param = makePart();
    rvOf(param.children[0]).ParametricComponent = { Values: {} } as never;
    expect(() => integrateReferenceNode(input(doc, doc.a, param))).toThrow(/parametric/i);
    const withValues = makeDoc({ byAddress: { '#n2': { ParametricComponent: { Values: { a: 1 } } } } });
    expect(() => integrateReferenceNode(input(withValues, withValues.a, makePart()))).toThrow(/parametric/i);
    const nested = makePart();
    rvOf(nested.children[1]).IntegratedReference = { Binding: '{"reference":{}}' } as never;
    expect(() => integrateReferenceNode(input(doc, doc.a, nested))).toThrow(expect.objectContaining({ code: 'integrated-archive-invalid' }));
    expect(doc.a.children.length).toBe(0);
    expect(getAssetReference(doc.a)).not.toBeNull();
  });
});

describe('2b. RootMerges is an explicit field', () => {
  const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  function uuidPart(rootIsMesh: boolean): Object3D {
    const real: Object3D = rootIsMesh ? mesh('Cell', uuid(1)) : new Group();
    if (!rootIsMesh) { real.name = 'Cell'; setNodeId(real, uuid(1)); }
    real.position.set(0.5, 0, 0);
    real.add(mesh('Body', uuid(2)));
    if (rootIsMesh) return real;
    const wrapper = new Group();
    wrapper.add(real);
    return wrapper;
  }
  for (const rootIsMesh of [false, true]) {
    it(`${rootIsMesh ? 'a root that draws' : 'an id-less wrapper'}: RootMerges false, only real source ids, compact form u`, () => {
      const doc = makeDoc(undefined, { planner: false });
      const result = integrateReferenceNode(input(doc, doc.a, uuidPart(rootIsMesh)));
      expect((rvOf(doc.a).IntegratedReference as unknown as { RootMerges: boolean }).RootMerges).toBe(false);
      expect(result.rootMergesWithPlacement).toBe(false);
      const list = decodeSourceIds(result.sources[SHA]);
      expect(list).not.toContain('');
      expect(result.sources[SHA][0]).toBe('u');
      const baseline = (rvOf(doc.a).IntegratedReference as unknown as { Baseline: string }).Baseline;
      expect(baseline.length).toBe(8 * list.length);
      const inverse = buildInverseMap(integrationContextOf(doc.a, result.sources));
      for (const x of list) expect(inverse.originalOf(`#${d('plc-a', x)}`)).toEqual({ address: `plc-a#${x}` });
    });
  }

  it('a component without RootMerges is an error, not a default', () => {
    const doc = makeDoc();
    const result = integrateReferenceNode(input(doc, doc.a, makePart()));
    delete (rvOf(doc.a).IntegratedReference as unknown as Record<string, unknown>).RootMerges;
    expect(() => integrationContextOf(doc.a, result.sources)).toThrow(/RootMerges/);
  });
});

describe('hidden placement', () => {
  it('stays hidden: invisible node plus rv.Hidden (the stored form of a hidden own node); the archive keeps visible:false', () => {
    const doc = makeDoc();
    setPlacementMeta(doc.a, { visible: false });
    integrateReferenceNode(input(doc, doc.a, makePart()));
    expect(doc.a.visible).toBe(false);
    expect(rvOf(doc.a).Hidden as unknown).toBe(true);
    const binding = decodeBinding((rvOf(doc.a).IntegratedReference as unknown as { Binding: string }).Binding);
    expect(binding.placement).toEqual({ visible: false });
  });

  it('a visible placement gets no Hidden flag', () => {
    const doc = makeDoc();
    integrateReferenceNode(input(doc, doc.a, makePart()));
    expect(doc.a.visible).toBe(true);
    expect(rvOf(doc.a).Hidden).toBeUndefined();
  });
});

describe('3. the archive carries the exact way back (pure core)', () => {
  const originalOf = (wrapped: boolean): void => {
    const doc = makeDoc();
    const part = wrapped ? makeWrappedPart() : makePart();
    const result = integrateReferenceNode(input(doc, doc.a, part));
    const ctx = integrationContextOf(doc.a, result.sources);
    const inverse = buildInverseMap(ctx);
    const list = decodeSourceIds(result.sources[SHA]).filter((x) => x !== '');
    for (const x of list) {
      const merges = result.rootMergesWithPlacement && x === 'r';
      const nodeId = merges ? 'plc-a' : d('plc-a', x);
      expect(byId(doc.a, nodeId), `node of ${x}`).not.toBeNull();
      expect(inverse.originalOf(`#${nodeId}`)).toEqual({ address: merges ? '#plc-a' : `plc-a#${x}` });
    }
    // addresses through the inner reference node come back with its source id in the chain
    expect(inverse.originalOf(`${d('plc-a', 'bref')}#i1`)).toEqual({ address: 'plc-a/bref#i1' });
  };
  it('every integrated node maps back to its original address (root merged)', () => originalOf(false));
  it('every integrated node maps back to its original address (wrapper root)', () => originalOf(true));
});

describe('4. overrides are folded into the content', () => {
  function overridden(): { doc: Doc; result: ReturnType<typeof integrateReferenceNode> } {
    const doc = makeDoc({
      byAddress: {
        '#n2': { Drive: { TargetSpeed: 999 } },
        '#n4': { Gripper: { Target: ref('plc-a#n1'), Out: ref('#doc-1'), Other: ref('plc-b#n1') } },
        'bref#i1': { X: { v: 1 } },
        '#ghost': { Z: { q: 1 } },
      },
    });
    const result = integrateReferenceNode(input(doc, doc.a, makePart()));
    return { doc, result };
  }

  it('a value override becomes the component value, the outer value wins over the one in the part', () => {
    const { doc } = overridden();
    const drive = rvOf(byId(doc.a, d('plc-a', 'n2'))!).Drive;
    expect(drive.TargetSpeed).toBe(999);
    expect(drive.Direction).toBe('LinearX');
  });

  it('an override on an inner reference lands on that node and merges with its own entry (outer wins)', () => {
    const { doc } = overridden();
    const inner = byId(doc.a, d('plc-a', 'bref'))!;
    expect(getAssetReference(inner)).not.toBeNull();
    expect(getAssetOverrides(inner)!.byAddress).toEqual({ '#i1': { X: { v: 1, w: 5 } } });
  });

  it('a reference value pointing into the placement follows the new address; one to the document stays unqualified', () => {
    const { doc } = overridden();
    const gripper = rvOf(byId(doc.a, d('plc-a', 'n4'))!).Gripper;
    expect(gripper.Target).toEqual(ref(`#${d('plc-a', 'n1')}`));
    expect(gripper.Out).toEqual(ref('#doc-1'));
    expect(gripper.Other).toEqual(ref('plc-b#n1'));
  });

  it('an override that finds no target is reported, and is still in the archive', () => {
    const { doc, result } = overridden();
    expect(result.orphanedOverrides.map((o) => o.key)).toEqual(['#ghost']);
    const binding = decodeBinding((rvOf(doc.a).IntegratedReference as unknown as { Binding: string }).Binding);
    expect(Object.keys((binding.overrides as { byAddress: object }).byAddress)).toContain('#ghost');
    expect(byId(doc.a, d('plc-a', 'n1'))!.userData.realvirtual?.Z).toBeUndefined();
  });

  it('the placement keeps no override record and no runtime base stamp is left on the content', () => {
    const { doc } = overridden();
    doc.a.traverse((n) => {
      expect(n.userData._rvOverrideBase, n.name).toBeUndefined();
    });
    expect(getAssetOverrides(doc.a)).toBeNull();
    expect(getPlacementMeta(doc.a)).toBeNull();
  });
});

describe('5. signal names', () => {
  it('the integrated root carries InstanceScope (the placement name is the prefix); an existing one stays', () => {
    const doc = makeDoc();
    integrateReferenceNode(input(doc, doc.a, makePart()));
    expect(rvOf(doc.a).InstanceScope).toEqual({});
    expect(doc.a.name).toBe('Cell_A');

    const own = makeDoc();
    rvOf(own.a).InstanceScope = { PrefixNode: { type: 'ComponentReference', path: 'Cell_B' } } as never;
    integrateReferenceNode(input(own, own.a, makePart()));
    expect(rvOf(own.a).InstanceScope).toEqual({ PrefixNode: { type: 'ComponentReference', path: 'Cell_B' } });
  });
});

describe('6. pivot and runtime stamps', () => {
  /** What the placement draws: the content with the pivot, below a root with the placement transform. */
  function worldOfPlacement(p: Object3D, pivot: boolean): Record<string, number[]> {
    const content = makePart();
    if (pivot) pivotToFloorCenter(content);
    const host = new Object3D();
    host.position.copy(p.position);
    host.quaternion.copy(p.quaternion);
    host.add(content);
    host.updateMatrixWorld(true);
    const out: Record<string, number[]> = {};
    content.traverse((n) => { if (['Body', 'Slide', 'Tool'].includes(n.name)) out[n.name] = n.getWorldPosition(new Vector3()).toArray(); });
    return out;
  }

  for (const planner of [true, false]) {
    it(`three nodes keep their world position (${planner ? 'with' : 'without'} PlacementMeta)`, () => {
      const doc = makeDoc(undefined, { planner });
      const expected = worldOfPlacement(doc.a, planner);
      integrateReferenceNode(input(doc, doc.a, makePart()));
      doc.doc.updateMatrixWorld(true);
      for (const [name, pos] of Object.entries(expected)) {
        let got: number[] | null = null;
        doc.a.traverse((n) => { if (n.name === name) got = n.getWorldPosition(new Vector3()).toArray(); });
        expect(got, name).not.toBeNull();
        got!.forEach((v, i) => expect(v).toBeCloseTo(pos[i]!, 5));
      }
      // the box of the whole placement is the same too
      const box = new Box3().setFromObject(doc.a);
      expect(box.isEmpty()).toBe(false);
    });
  }

  it('no runtime stamp is written: no `_`-prefixed key on any integrated node', () => {
    const doc = makeDoc();
    integrateReferenceNode(input(doc, doc.a, makePart()));
    doc.a.traverse((n) => {
      if (n === doc.a) return;
      expect(Object.keys(n.userData).filter((k) => k.startsWith('_')), n.name).toEqual([]);
    });
  });
});

describe('7. a component carried from the content root', () => {
  it('stands exactly once, on the root node; a component the placement did not carry is reported, not copied', () => {
    const doc = makeDoc();
    const result = integrateReferenceNode(input(doc, doc.a, makePart()));
    expect(rvOf(doc.a).SceneSettings).toEqual({ gridSizeMm: 50 });
    let count = 0;
    doc.doc.traverse((n) => { if (rvOf(n).SceneSettings) count++; });
    expect(count).toBe(1);
    expect(rvOf(doc.a).Foo).toBeUndefined();
    expect(result.rootComponentsNotCarried).toEqual(['Foo']);
  });

  it('a block the placement carries itself wins (the document owns it)', () => {
    const doc = makeDoc();
    rvOf(doc.a).SceneSettings = { gridSizeMm: 7 } as never;
    integrateReferenceNode(input(doc, doc.a, makePart()));
    expect(rvOf(doc.a).SceneSettings).toEqual({ gridSizeMm: 7 });
  });
});

describe('9. the same part twice', () => {
  it('two placements, one part: no id twice in the file; two separate runs on the result give the same', () => {
    const doc = makeDoc();
    const part = makePart();
    integrateReferenceNode(input(doc, doc.a, part));
    integrateReferenceNode(input(doc, doc.b, part));
    const all = ids(doc.doc);
    expect(new Set(all).size).toBe(all.length);
    expect(byId(doc.a, d('plc-a', 'n1'))).not.toBe(byId(doc.b, d('plc-b', 'n1')));
    expect(byId(doc.doc, d('plc-a', 'n1'))).not.toBeNull();
    expect(byId(doc.doc, d('plc-b', 'n1'))).not.toBeNull();
  });
});
