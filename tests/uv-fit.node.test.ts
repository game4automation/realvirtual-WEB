// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 4 — fitUVs: 0..1 over the extent in the dominant plane, same
 * orientation as the planar mode, no NaN on degenerate input, input untouched;
 * plus the physical scale of box / planar for a 600 x 400 x 3 mm plate.
 */
import { describe, expect, it } from 'vitest';
import { BoxGeometry, BufferAttribute, BufferGeometry, Euler, Matrix4, PlaneGeometry, Vector3 } from 'three';
import { readFileSync } from 'node:fs';
import { generateUVs } from '../src/core/editor/rv-uv-generate';
import { fitUVs, orientedPlanarUVs } from '../src/core/editor/rv-uv-fit';

const MM = new Vector3(0.001, 0.001, 0.001);

function range(g: BufferGeometry): { u: [number, number]; v: [number, number] } {
  const uv = g.getAttribute('uv');
  const u: [number, number] = [Infinity, -Infinity], v: [number, number] = [Infinity, -Infinity];
  for (let i = 0; i < uv.count; i++) {
    u[0] = Math.min(u[0], uv.getX(i)); u[1] = Math.max(u[1], uv.getX(i));
    v[0] = Math.min(v[0], uv.getY(i)); v[1] = Math.max(v[1], uv.getY(i));
  }
  return { u, v };
}

function plane(w: number, h: number, m?: Matrix4): BufferGeometry {
  const g = new PlaneGeometry(w, h);
  g.deleteAttribute('uv');
  if (m) g.applyMatrix4(m);
  return g;
}

describe('plan-2480 Phase 4 — fitUVs', () => {
  const cases: Array<[string, Matrix4 | undefined]> = [
    ['XY', undefined],
    ['XZ', new Matrix4().makeRotationX(Math.PI / 2)],
    ['rotated plane', new Matrix4().makeRotationFromEuler(new Euler(0.7, 0.4, 1.1, 'XYZ'))],
  ];
  for (const [label, m] of cases) {
    it(`a rectangle in ${label} gets 0..1 in both axes`, () => {
      const g = plane(600, 400, m);
      const r = fitUVs(g);
      const { u, v } = range(r.geometry);
      expect(u[0]).toBeCloseTo(0, 6); expect(u[1]).toBeCloseTo(1, 6);
      expect(v[0]).toBeCloseTo(0, 6); expect(v[1]).toBeCloseTo(1, 6);
    });

    it(`fit agrees with the normalised oriented-plane planar UVs in ${label}`, () => {
      const g = plane(600, 400, m);
      const fit = fitUVs(g).geometry.getAttribute('uv');
      const planar = orientedPlanarUVs(g).geometry.getAttribute('uv');
      const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
      for (let i = 0; i < planar.count; i++) for (let k = 0; k < 2; k++) {
        const x = k === 0 ? planar.getX(i) : planar.getY(i);
        lo[k] = Math.min(lo[k], x); hi[k] = Math.max(hi[k], x);
      }
      for (let i = 0; i < planar.count; i++) {
        expect(fit.getX(i)).toBeCloseTo((planar.getX(i) - lo[0]) / (hi[0] - lo[0]), 6);
        expect(fit.getY(i)).toBeCloseTo((planar.getY(i) - lo[1]) / (hi[1] - lo[1]), 6);
      }
    });
  }

  it('does not modify the input geometry', () => {
    const g = new BoxGeometry(600, 400, 3);
    const uvBefore = Array.from(g.getAttribute('uv').array);
    const posBefore = Array.from(g.getAttribute('position').array);
    const idxBefore = Array.from(g.getIndex()!.array);
    const r = fitUVs(g);
    expect(r.geometry).not.toBe(g);
    expect(Array.from(g.getAttribute('uv').array)).toEqual(uvBefore);
    expect(Array.from(g.getAttribute('position').array)).toEqual(posBefore);
    expect(Array.from(g.getIndex()!.array)).toEqual(idxBefore);
  });

  it('degenerate input gives no NaN: a line, a point cloud of one point, a zero-extent axis', () => {
    const make = (pts: number[]): BufferGeometry => {
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(new Float32Array(pts), 3));
      return g;
    };
    for (const pts of [
      [0, 0, 0, 1, 0, 0, 2, 0, 0],          // collinear: zero extent in one in-plane axis
      [1, 1, 1, 1, 1, 1, 1, 1, 1],          // one point three times
      [0, 0, 0, 100, 0, 0, 100, 50, 0],     // an ordinary triangle
    ]) {
      const uv = fitUVs(make(pts)).geometry.getAttribute('uv');
      for (let i = 0; i < uv.count * 2; i++) {
        const x = (uv.array as Float32Array)[i];
        expect(Number.isFinite(x)).toBe(true);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(1);
      }
    }
  });

  it('a geometry without triangles is refused like generateUVs (throws, never NaN)', () => {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(6), 3));
    expect(() => fitUVs(g)).toThrow(/no-triangles/);
  });
});

/**
 * The convention (rv-uv-plane-frame): (u x v) . n > 0, u = the minimum-area-rectangle direction closest to the
 * preferred world axis (X, then Z, then Y), aspect ratio never decides. THREE.PlaneGeometry is the reference:
 * where the convention agrees with its own uv the result must be identical, otherwise it is a 180 degree turn
 * (1-u, 1-v) - never a mirror.
 */
describe('plan-2480 Phase 4 — fit orientation convention (w > h, w < h, square; six facings)', () => {
  const facings: Array<[string, Matrix4, boolean]> = [
    ['XY facing +Z', new Matrix4(), false],
    ['XY facing -Z', new Matrix4().makeRotationY(Math.PI), true],
    ['XZ facing +Y', new Matrix4().makeRotationX(-Math.PI / 2), false],
    ['XZ facing -Y', new Matrix4().makeRotationX(Math.PI / 2), false],
    ['YZ facing +X', new Matrix4().makeRotationY(Math.PI / 2), true],
    ['YZ facing -X', new Matrix4().makeRotationY(-Math.PI / 2), false],
  ];
  for (const [w, h] of [[400, 100], [100, 400], [200, 200]] as const) {
    for (const [label, m, turned] of facings) {
      it(`${w} x ${h}, ${label}: not mirrored, ${turned ? 'turned 180 degrees against' : 'identical to'} PlaneGeometry`, () => {
        const ref = new PlaneGeometry(w, h);
        const refUV = ref.getAttribute('uv');
        const g = ref.clone(); g.deleteAttribute('uv'); g.applyMatrix4(m);
        const uv = fitUVs(g).geometry.getAttribute('uv');
        for (let i = 0; i < refUV.count; i++) {
          expect(uv.getX(i)).toBeCloseTo(turned ? 1 - refUV.getX(i) : refUV.getX(i), 6);
          expect(uv.getY(i)).toBeCloseTo(turned ? 1 - refUV.getY(i) : refUV.getY(i), 6);
        }
      });
    }
  }

  it('a square rotated 30 degrees inside its plane maps onto the unit square, like the unrotated plane', () => {
    const ref = new PlaneGeometry(200, 200);
    const refUV = ref.getAttribute('uv');
    const g = ref.clone(); g.deleteAttribute('uv'); g.applyMatrix4(new Matrix4().makeRotationZ(Math.PI / 6));
    const uv = fitUVs(g).geometry.getAttribute('uv');
    for (let i = 0; i < refUV.count; i++) {
      expect(uv.getX(i)).toBeCloseTo(refUV.getX(i), 6);
      expect(uv.getY(i)).toBeCloseTo(refUV.getY(i), 6);
    }
    // deterministic: the same call again gives the same bits
    expect(Array.from(fitUVs(g).geometry.getAttribute('uv').array)).toEqual(Array.from(uv.array));
  });
});

describe('plan-2480 Phase 4 — planar without the oriented frame is unchanged (8+ points)', () => {
  it('matches values pinned from the code before the change (computed with the HEAD version of rv-uv-generate.ts)', () => {
    const g = new BoxGeometry(600, 400, 30).applyMatrix4(new Matrix4().makeRotationFromEuler(new Euler(0.3, 0.5, 0.2)));
    const uv = generateUVs(g, 'planar', MM).geometry.getAttribute('uv');
    const pinned = [[0.3000165522098541, 0.19999916851520538], [0.30001747608184814, 0.199998676776886], [-0.3000049591064453, 0.1999778002500534],
      [0.3000165522098541, 0.19999916851520538], [0.3000165522098541, 0.19999916851520538], [-0.3000165522098541, -0.19999916851520538]];
    [0, 1, 5, 11, 17, 23].forEach((vi, k) => {
      expect(uv.getX(vi)).toBeCloseTo(pinned[k][0], 7);
      expect(uv.getY(vi)).toBeCloseTo(pinned[k][1], 7);
    });
  });
});

describe('plan-2480 Phase 4 — the new modules stay out of the eager graph', () => {
  it('rv-uv-generate.ts has no static import of rv-uv-fit or rv-uv-plane-frame', () => {
    const text = readFileSync(new URL('../src/core/editor/rv-uv-generate.ts', import.meta.url), 'utf8');
    // Any import / export-from / dynamic import specifier naming either module, however it is spaced.
    const specifiers = [...text.matchAll(/['"]([^'"\n]*rv-uv-(?:fit|plane-frame))['"]/g)].map(m => m[1]);
    expect(specifiers).toEqual([]);
  });
});

describe('plan-2480 Phase 4 — physical scale of box and planar (rule code in mm)', () => {
  it('box with worldScale 0.001 on a 600 x 400 x 3 mm box: the big faces span 0.6 x 0.4 m', () => {
    const g = new BoxGeometry(600, 400, 3);
    const r = generateUVs(g, 'box', MM);
    const uv = r.geometry.getAttribute('uv');
    const pos = r.geometry.getAttribute('position');
    // The +Z face: the vertices with z = +1.5 mm.
    const u: number[] = [], v: number[] = [];
    for (let i = 0; i < pos.count; i++) if (Math.abs(pos.getZ(i) - 1.5) < 1e-6) { u.push(uv.getX(i)); v.push(uv.getY(i)); }
    expect(u.length).toBeGreaterThan(0);
    expect(Math.max(...u) - Math.min(...u)).toBeCloseTo(0.6, 5);
    expect(Math.max(...v) - Math.min(...v)).toBeCloseTo(0.4, 5);
  });

  it('planar with worldScale 0.001: the in-plane extents are 0.6 and 0.4 m', () => {
    const r = generateUVs(plane(600, 400), 'planar', MM);
    const { u, v } = range(r.geometry);
    expect(u[1] - u[0]).toBeCloseTo(0.6, 5);
    expect(v[1] - v[0]).toBeCloseTo(0.4, 5);
  });
});
