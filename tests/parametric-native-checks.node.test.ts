// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 — the pure Core checks of a `Runtime: Three` result
 * (`rv-parametric-native.ts`), testable in Node without Private, and the guard
 * that only the consent rule mints consent tokens.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  BoxGeometry, BufferGeometry, Float32BufferAttribute, Group, InstancedMesh, Line, Matrix4, Mesh, MeshBasicMaterial, Object3D,
  PerspectiveCamera, PointLight, Points, Quaternion, SkinnedMesh, Uint16BufferAttribute, Vector3,
  Float16BufferAttribute, InterleavedBuffer, InterleavedBufferAttribute, Uint32BufferAttribute, Uint8BufferAttribute,
} from 'three';
import {
  checkNativeGeometry, checkNativeTransforms, mintNativeConsent, nativeConsentCovers, nativeLimits, nativeResultDigest, prepareNativeResult,
} from '../src/core/engine/rv-parametric-native';
import { DEFAULT_BLUEPRINT_LIMITS } from '../src/core/engine/rv-parametric-blueprint';
import { setNodeId } from '../src/core/engine/rv-node-id';

const ROOT = join(__dirname, '..');
const codeOf = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return (e as { code?: string }).code ?? 'threw'; } };

describe('checkNativeGeometry (fix round Phase 2, finding 3)', () => {
  it('accepts a plain box and returns its vertex count', () => {
    expect(checkNativeGeometry(new BoxGeometry(1, 2, 3), 'Box')).toBe(24);
  });

  it('refuses wrong item sizes, short attributes, non-finite morph data and bad indices', () => {
    const g2 = new BufferGeometry(); g2.setAttribute('position', new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    expect(codeOf(() => checkNativeGeometry(g2, 'P2'))).toBe('parametric-native-invalid');
    const normal = new BoxGeometry(); normal.setAttribute('normal', new Float32BufferAttribute(new Array(24 * 2).fill(0), 2));
    expect(codeOf(() => checkNativeGeometry(normal, 'N'))).toBe('parametric-native-invalid');
    const short = new BoxGeometry(); short.setAttribute('uv', new Float32BufferAttribute([0, 0], 2));
    expect(codeOf(() => checkNativeGeometry(short, 'UV'))).toBe('parametric-native-invalid');
    const morph = new BoxGeometry(); const m = morph.getAttribute('position').clone(); (m.array as Float32Array)[5] = NaN;
    morph.morphAttributes.position = [m];
    // Fix round 3 (C3/C5): morph targets are refused outright, finite or not.
    expect(codeOf(() => checkNativeGeometry(morph, 'Morph'))).toBe('parametric-native-unsupported');
    const indexed = new BoxGeometry(); indexed.setIndex(new Uint16BufferAttribute([0, 1, 99], 1));
    expect(codeOf(() => checkNativeGeometry(indexed, 'Index'))).toBe('parametric-native-invalid');
  });
});

describe('checkNativeTransforms (fix round Phase 2, finding 3)', () => {
  const tree = () => { const s = new Group(); const a = new Group(); a.name = 'A'; s.add(a); return { s, a }; };

  it('refuses a NaN position, an overflowing world matrix and overflowing transformed vertices', () => {
    const nan = tree(); nan.a.position.x = NaN;
    expect(codeOf(() => checkNativeTransforms(nan.s))).toBe('parametric-native-nonfinite');
    const world = tree(); world.a.scale.setScalar(1e200); const b = new Group(); b.scale.setScalar(1e200); world.a.add(b);
    expect(codeOf(() => checkNativeTransforms(world.s))).toBe('parametric-native-nonfinite');
    const verts = tree(); verts.a.scale.setScalar(1e300); verts.a.add(new Mesh(new BoxGeometry(1e10, 1, 1), new MeshBasicMaterial()));
    expect(codeOf(() => checkNativeTransforms(verts.s))).toBe('parametric-native-nonfinite');
  });

  it('checks a manual matrix as set, not its stale TRS', () => {
    const manual = tree(); manual.a.matrixAutoUpdate = false; manual.a.matrix.elements[12] = Infinity;
    expect(codeOf(() => checkNativeTransforms(manual.s))).toBe('parametric-native-nonfinite');
  });

  it('accepts finite trees', () => {
    const ok = tree(); ok.a.position.set(1000, 0, 0); ok.a.add(new Mesh(new BoxGeometry(100, 100, 100), new MeshBasicMaterial()));
    expect(codeOf(() => checkNativeTransforms(ok.s))).toBe('ok');
  });
});

describe('run tokens (fix round Phase 2, finding 2; reduction: used once)', () => {
  it('a token covers only the code hash it was minted for; look-alikes are refused', () => {
    const token = mintNativeConsent('abc', 'a'.repeat(64), 1);
    expect(nativeConsentCovers(token, 'abd')).toBe(false);
    expect(nativeConsentCovers({ ...token }, 'abc')).toBe(false);
    expect(nativeConsentCovers(true, 'abc')).toBe(false);
    expect(nativeConsentCovers(token, 'abc')).toBe(true);
    // Used once: the same token never covers a second run.
    expect(nativeConsentCovers(token, 'abc')).toBe(false);
  });

  it('only rv-native-run-consent.ts mints tokens in production code', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        const text = readFileSync(path, 'utf8');
        if (/\bmintNativeConsent\s*\(/.test(text)) offenders.push(relative(ROOT, path).replace(/\\/g, '/'));
      }
    };
    walk(join(ROOT, 'src'));
    // The private tree is scanned by its own node test (parametric-blueprint-report.node).
    expect(offenders.sort()).toEqual(['src/core/engine/rv-native-run-consent.ts', 'src/core/engine/rv-parametric-native.ts']);
  });
});

describe('prepareNativeResult — Phase 3 checks and counters (2.3 Nr. 1-4, 2.8 Nr. 8, 10)', () => {
  const material = new MeshBasicMaterial();
  const named = <T extends Object3D>(o: T, name: string): T => { o.name = name; return o; };

  it.each([
    ['InstancedMesh', () => new InstancedMesh(new BoxGeometry(), material, 2)],
    ['SkinnedMesh', () => new SkinnedMesh(new BoxGeometry(), material)],
    ['Line', () => new Line(new BufferGeometry())],
    ['Points', () => new Points(new BufferGeometry())],
    ['PointLight', () => new PointLight()],
    ['PerspectiveCamera', () => new PerspectiveCamera()],
  ] as Array<[string, () => Object3D]>)('refuses %s', (type, make) => {
    const s = new Group(); s.add(named(make(), 'X'));
    expect(() => prepareNativeResult(s)).toThrow(expect.objectContaining({ code: 'parametric-native-unsupported', message: expect.stringContaining(type) }));
  });

  it.each([
    ['a slash', 'A/B'], ['a hash', 'A#B'], ['the separator', 'A~B'], ['_Children', '_Children'], ['too long', 'x'.repeat(257)],
  ])('refuses a local name with %s', (_l, name) => {
    const s = new Group(); s.add(named(new Group(), name));
    expect(() => prepareNativeResult(s)).toThrow(expect.objectContaining({ code: 'parametric-native-name' }));
  });

  it('names unnamed nodes from parent and index, qualifies clones, keeps snap ports, refuses duplicates', () => {
    const rbg = named(new Group(), 'RBG');
    rbg.add(named(new Mesh(new BoxGeometry(), material), 'Plate'), new Group(), named(new Group(), 'Snap-XN-Conveyor'));
    const s = new Group();
    for (let i = 1; i <= 2; i++) { const c = rbg.clone(); c.name = `RBG${i}`; s.add(c); }
    s.add(new Group());
    const r = prepareNativeResult(s);
    expect([...r.parts.keys()]).toEqual(['RBG1', 'RBG1~Plate', 'RBG1~RBG1_1', 'RBG1~Snap-XN-Conveyor',
      'RBG2', 'RBG2~Plate', 'RBG2~RBG2_1', 'RBG2~Snap-XN-Conveyor', 'Node_2']);
    expect(r.parts.get('RBG2~Plate')!.name).toBe('RBG2~Plate');
    expect(r.parts.get('RBG2~Snap-XN-Conveyor')!.name).toBe('Snap-XN-Conveyor');
    const dup = new Group(); dup.add(named(new Group(), 'A'), named(new Group(), 'A'));
    expect(() => prepareNativeResult(dup)).toThrow(expect.objectContaining({ code: 'parametric-native-name' }));
  });

  it('qualification is injective: A_ + B is not A + _B', () => {
    const s = new Group();
    const a1 = named(new Group(), 'A_'); a1.add(named(new Group(), 'B'));
    const a2 = named(new Group(), 'A'); a2.add(named(new Group(), '_B'));
    s.add(a1, a2);
    expect([...prepareNativeResult(s).parts.keys()]).toEqual(['A_', 'A_~B', 'A', 'A~_B']);
  });

  it('nested clones get one qualifier per level', () => {
    const axle = named(new Group(), 'Axle');
    axle.add(named(new Group(), 'Wheel'), named(new Group(), 'Wheel2'));
    const s = new Group();
    for (const n of ['Car1', 'Car2']) { const c = axle.clone(); c.name = n; s.add(c); }
    expect([...prepareNativeResult(s).parts.keys()]).toEqual(['Car1', 'Car1~Wheel', 'Car1~Wheel2', 'Car2', 'Car2~Wheel', 'Car2~Wheel2']);
  });

  it('refuses a result deeper than 16 levels', () => {
    const s = new Group(); let at: Object3D = s;
    for (let i = 0; i < 17; i++) { const g = named(new Group(), `L${i}`); at.add(g); at = g; }
    expect(() => prepareNativeResult(s)).toThrow(expect.objectContaining({ code: 'parametric-native-invalid', message: expect.stringMatching(/deeper than 16/) }));
  });

  it('counts each geometry once and each mesh as drawn; checks both against their limits and the part count', () => {
    const geo = new BoxGeometry(); // 24 vertices
    const make = () => { const s = new Group(); for (let i = 0; i < 6; i++) s.add(named(new Mesh(geo, material), `M${i}`)); return s; };
    const r = prepareNativeResult(make());
    expect(r.uniqueVertices).toBe(24); expect(r.expandedVertices).toBe(144); expect(r.geometries.size).toBe(1);
    // Expanded above maxVertices but below maxExpandedVertices: fine.
    expect(() => prepareNativeResult(make(), { maxVertices: 100 })).not.toThrow();
    expect(() => prepareNativeResult(make(), { maxVertices: 20 })).toThrow(expect.objectContaining({ code: 'limit-vertices', message: expect.stringMatching(/unique/) }));
    expect(() => prepareNativeResult(make(), { maxExpandedVertices: 100 })).toThrow(expect.objectContaining({ code: 'limit-vertices', message: expect.stringMatching(/expansion/) }));
    expect(() => prepareNativeResult(make(), { maxParts: 5 })).toThrow(expect.objectContaining({ code: 'limit-parts' }));
  });

  it('the defaults are the blueprint limits plus maxExpandedVertices = 1 000 000 and depth 16', () => {
    expect(nativeLimits()).toEqual({ maxVertices: DEFAULT_BLUEPRINT_LIMITS.maxVertices, maxExpandedVertices: 1_000_000,
      maxParts: DEFAULT_BLUEPRINT_LIMITS.maxParts, maxDepth: 16, maxStringLength: DEFAULT_BLUEPRINT_LIMITS.maxStringLength });
  });

  it('decomposes a manual matrix into TRS and refuses shear; a NaN in Group.position is refused', () => {
    const s = new Group(); const g = named(new Group(), 'G'); s.add(g);
    g.matrixAutoUpdate = false;
    g.matrix.compose(new Vector3(1, 2, 3), new Quaternion(0, Math.SQRT1_2, 0, Math.SQRT1_2), new Vector3(2, 2, 2));
    prepareNativeResult(s);
    expect(g.matrixAutoUpdate).toBe(true);
    expect(g.position.toArray()).toEqual([1, 2, 3]);
    expect(g.scale.x).toBeCloseTo(2, 12);
    const shear = new Group(); const h = named(new Group(), 'H'); shear.add(h);
    h.matrixAutoUpdate = false; h.matrix.copy(new Matrix4().set(1, 0.5, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1));
    expect(() => prepareNativeResult(shear)).toThrow(expect.objectContaining({ code: 'parametric-native-invalid', message: expect.stringMatching(/shear/) }));
    const nan = new Group(); const n = named(new Group(), 'N'); n.position.y = NaN; nan.add(n);
    expect(() => prepareNativeResult(nan)).toThrow(expect.objectContaining({ code: 'parametric-native-nonfinite' }));
  });
});

describe('nativeResultDigest (2.8 Nr. 7)', () => {
  const build = (mutate?: (root: Group) => void) => {
    const root = new Group(); root.name = '_Generated';
    const a = new Group(); a.name = 'A'; setNodeId(a, 'fam:_Generated:A');
    const b = new Group(); b.name = 'B'; setNodeId(b, 'fam:_Generated:B');
    const m = new Mesh(new BoxGeometry(1, 2, 3), Object.assign(new MeshBasicMaterial(), { name: 'Steel' })); m.name = 'A~M';
    a.add(m); root.add(a, b);
    a.userData.realvirtual = { ...a.userData.realvirtual, WebLabel: { Mode: 'Plate', Text: 'Gasse 1' } };
    mutate?.(root);
    return root;
  };
  it('is equal for equal builds and sees component fields, material choice, parent relation, geometry and transforms', async () => {
    const base = await nativeResultDigest(build());
    expect(await nativeResultDigest(build())).toBe(base);
    const variants: Array<(r: Group) => void> = [
      r => { (r.getObjectByName('A')!.userData.realvirtual.WebLabel as { Text: string }).Text = 'Gasse 2'; },
      r => { ((r.getObjectByName('A~M') as Mesh).material as MeshBasicMaterial).name = 'Wood'; },
      r => { r.getObjectByName('B')!.add(r.getObjectByName('A~M')!); },
      r => { (r.getObjectByName('A~M') as Mesh).geometry = new BoxGeometry(1, 2, 3.0001); },
      r => { r.getObjectByName('B')!.position.x = 1e-9; },
    ];
    for (const v of variants) expect(await nativeResultDigest(build(v))).not.toBe(base);
  });
});

describe('fix round 3 — what a Three result may not carry (C3, C5, C7)', () => {
  const named = <T extends Object3D>(o: T, name: string): T => { o.name = name; return o; };
  const scene = (mesh: Mesh) => { const s = new Group(); s.add(named(mesh, 'M')); return s; };

  it('refuses morph targets (finite ones too), morph influences and skinning attributes', () => {
    const morph = new BoxGeometry(); morph.morphAttributes.position = [morph.getAttribute('position').clone()];
    expect(() => prepareNativeResult(scene(new Mesh(morph, new MeshBasicMaterial()))))
      .toThrow(expect.objectContaining({ code: 'parametric-native-unsupported', message: expect.stringMatching(/morph targets/) }));
    const relative = new BoxGeometry(); relative.morphAttributes.normal = [relative.getAttribute('normal').clone()];
    expect(codeOf(() => checkNativeGeometry(relative, 'R'))).toBe('parametric-native-unsupported');
    const influenced = new Mesh(new BoxGeometry(), new MeshBasicMaterial()); influenced.morphTargetInfluences = [0.5];
    expect(() => prepareNativeResult(scene(influenced))).toThrow(expect.objectContaining({ code: 'parametric-native-unsupported' }));
    const skin = new BoxGeometry(); const n = skin.getAttribute('position').count;
    skin.setAttribute('skinIndex', new Uint16BufferAttribute(new Array(n * 4).fill(0), 4));
    skin.setAttribute('skinWeight', new Float32BufferAttribute(new Array(n * 4).fill(0.25), 4));
    expect(() => prepareNativeResult(scene(new Mesh(skin, new MeshBasicMaterial()))))
      .toThrow(expect.objectContaining({ code: 'parametric-native-unsupported', message: expect.stringMatching(/skinning/) }));
  });

  it('refuses a material array (multi-material groups) and a non-default draw range; groups with one material are inert', () => {
    // 100 overlapping groups on one triangle used to pass maxExpandedVertices (review C7).
    const tri = new BufferGeometry(); tri.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    for (let i = 0; i < 100; i++) tri.addGroup(0, 3, i);
    const many = new Mesh(tri, Array.from({ length: 100 }, () => new MeshBasicMaterial()));
    expect(() => prepareNativeResult(scene(many), { maxExpandedVertices: 10 }))
      .toThrow(expect.objectContaining({ code: 'parametric-native-unsupported', message: expect.stringMatching(/material arrays/) }));
    const ranged = new BoxGeometry(); ranged.setDrawRange(0, 6);
    expect(() => prepareNativeResult(scene(new Mesh(ranged, new MeshBasicMaterial()))))
      .toThrow(expect.objectContaining({ code: 'parametric-native-unsupported', message: expect.stringMatching(/draw range/) }));
    // BoxGeometry carries 6 groups; with ONE material neither the bake nor the exporter reads them.
    const box = prepareNativeResult(scene(new Mesh(new BoxGeometry(), new MeshBasicMaterial())));
    expect(box.expandedVertices).toBe(24);
  });
});

describe('fix round 3 — the digest covers every exported datum (C3)', () => {
  const build = (mutate?: (root: Group) => void) => {
    const root = new Group(); root.name = '_Generated';
    const a = new Group(); a.name = 'A'; setNodeId(a, 'fam:_Generated:A');
    const geo = new BoxGeometry(1, 2, 3);
    const m = new Mesh(geo, Object.assign(new MeshBasicMaterial(), { name: 'Steel' })); m.name = 'A~M'; setNodeId(m, 'fam:_Generated:A~M');
    a.add(m); root.add(a);
    a.userData.realvirtual = { ...a.userData.realvirtual, WebLabel: { Mode: 'Plate', Text: 'Gasse 1' } };
    mutate?.(root);
    return root;
  };
  const mesh = (r: Group) => r.getObjectByName('A~M') as Mesh;
  const nudge = (r: Group, attr: string) => { const a = mesh(r).geometry.getAttribute(attr); (a.array as Float32Array)[1] += 0.25; a.needsUpdate = true; };

  it.each([
    ['position', (r: Group) => nudge(r, 'position')],
    ['normal', (r: Group) => nudge(r, 'normal')],
    ['uv', (r: Group) => nudge(r, 'uv')],
    ['an extra attribute', (r: Group) => { const g = mesh(r).geometry; g.setAttribute('color', new Float32BufferAttribute(new Array(g.getAttribute('position').count * 3).fill(1), 3)); }],
    ['the attribute normalized flag', (r: Group) => { mesh(r).geometry.getAttribute('uv').normalized = true; }],
    ['the index', (r: Group) => { const i = mesh(r).geometry.getIndex()!; (i.array as Uint16Array)[0] = 1; }],
    ['the groups', (r: Group) => { mesh(r).geometry.groups[0]!.count = 3; }],
    ['the node name', (r: Group) => { r.getObjectByName('A')!.name = 'A2'; }],
    ['the mesh name', (r: Group) => { mesh(r).name = 'A~N'; }],
    ['the position', (r: Group) => { mesh(r).position.z = 1e-6; }],
    ['the rotation', (r: Group) => { mesh(r).quaternion.set(0, 0, Math.sin(1e-4), Math.cos(1e-4)); }],
    ['the scale', (r: Group) => { mesh(r).scale.x = 1.0001; }],
    ['visibility', (r: Group) => { mesh(r).visible = false; }],
    ['the material name', (r: Group) => { (mesh(r).material as MeshBasicMaterial).name = 'Wood'; }],
    ['a component field', (r: Group) => { (r.getObjectByName('A')!.userData.realvirtual.WebLabel as { Text: string }).Text = 'Gasse 2'; }],
    ['exported node extras outside realvirtual', (r: Group) => { r.getObjectByName('A')!.userData.note = 'x'; }],
    ['geometry userData', (r: Group) => { mesh(r).geometry.userData.note = 'x'; }],
    ['the NodeId', (r: Group) => { setNodeId(mesh(r), 'fam:_Generated:other'); }],
  ] as Array<[string, (r: Group) => void]>)('a change of %s changes the digest', async (_label, mutate) => {
    const base = await nativeResultDigest(build());
    expect(await nativeResultDigest(build())).toBe(base);
    expect(await nativeResultDigest(build(mutate))).not.toBe(base);
  });

  it('runtime bookkeeping (underscore keys, never exported) does not change the digest', async () => {
    const base = await nativeResultDigest(build());
    expect(await nativeResultDigest(build(r => { r.getObjectByName('A')!.userData._rvRuntime = 1; }))).toBe(base);
  });
});

describe('reduction 2026-11-17 — one attribute representation (Codex MEDIUM 4/5)', () => {
  const box = () => new BoxGeometry(1, 2, 3);
  const count = 24;

  it('accepts Float32 position/normal/uv and a Uint16 or Uint32 index', () => {
    expect(checkNativeGeometry(box(), 'Box')).toBe(count);
    const g = box(); g.setIndex(new Uint32BufferAttribute(Array.from(g.getIndex()!.array), 1));
    expect(checkNativeGeometry(g, 'Box32')).toBe(count);
  });

  it.each([
    ['a Float16 uv', (g: BufferGeometry) => g.setAttribute('uv', new Float16BufferAttribute(new Array(count * 2).fill(0), 2))],
    ['a Float16 uv holding Infinity (0x7c00)', (g: BufferGeometry) => {
      const a = new Float16BufferAttribute(new Array(count * 2).fill(0), 2); (a.array as Uint16Array)[0] = 0x7c00;
      g.setAttribute('uv', a);
    }],
    ['a Uint32 uv with Float32 bytes', (g: BufferGeometry) => g.setAttribute('uv',
      new Uint32BufferAttribute(new Uint32Array(new Float32Array(count * 2).fill(1).buffer), 2))],
    ['a normalized uv', (g: BufferGeometry) => { g.getAttribute('uv').normalized = true; }],
    ['an interleaved position', (g: BufferGeometry) => {
      const buf = new InterleavedBuffer(new Float32Array(count * 3), 3);
      g.setAttribute('position', new InterleavedBufferAttribute(buf, 3, 0));
    }],
    ['a colour attribute', (g: BufferGeometry) => g.setAttribute('color', new Float32BufferAttribute(new Array(count * 3).fill(1), 3))],
    ['a Uint8 index', (g: BufferGeometry) => g.setIndex(new Uint8BufferAttribute(Array.from(g.getIndex()!.array), 1))],
  ] as Array<[string, (g: BufferGeometry) => void]>)('refuses %s as unsupported', (_label, mutate) => {
    const g = box(); mutate(g);
    expect(codeOf(() => checkNativeGeometry(g, 'Box'))).toBe('parametric-native-unsupported');
  });

  it('the digest names the array class: equal bytes of another class never look equal (Codex repro)', async () => {
    const root = (uv: Float32BufferAttribute | Uint32BufferAttribute) => {
      const r = new Group(); r.name = '_Generated';
      const g = box(); g.setAttribute('uv', uv);
      const m = new Mesh(g, new MeshBasicMaterial()); m.name = 'M'; r.add(m);
      return r;
    };
    const floats = new Float32Array(count * 2).fill(1);
    const a = await nativeResultDigest(root(new Float32BufferAttribute(floats, 2)));
    const b = await nativeResultDigest(root(new Uint32BufferAttribute(new Uint32Array(floats.buffer.slice(0)), 2)));
    expect(a).not.toBe(b);
  });
});
