// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// The planner snap grid must fade out towards the horizon with the checker
// floor's own radial profile instead of running as a hard, uniform tile
// surface to the image edge (Thomas, 01.12.2026, Planner + Delta Picker).

import { describe, it, expect, vi } from 'vitest';
import { BufferAttribute, LineBasicMaterial, Object3D, Raycaster, Vector3 } from 'three';
import { FLOOR_OPAQUE_RATIO, groundFadeAlpha } from '../src/core/engine/rv-ground-plane';
import {
  buildFadedGridGeometry,
  createFadedPlannerGrid,
  gridFadeAlphaAt,
  groundFadeFrame,
  GRID_MAX_SEGMENTS,
} from '../src/plugins/layout-planner/planner-grid-fade';

/** A stand-in for the viewer's checker ground: 200 × 200 plane, scaled. */
function ground(radius: number, x = 0, z = 0): Object3D {
  const g = new Object3D();
  g.scale.set(radius / 100, radius / 100, 1);
  g.position.set(x, 0, z);
  return g;
}

function vertexData(geo: { getAttribute(n: string): unknown }) {
  const pos = geo.getAttribute('position') as BufferAttribute;
  const col = geo.getAttribute('color') as BufferAttribute;
  const out: { x: number; z: number; a: number }[] = [];
  for (let i = 0; i < pos.count; i++) out.push({ x: pos.getX(i), z: pos.getZ(i), a: col.getW(i) });
  return out;
}

describe('rv-ground-plane — groundFadeAlpha (the one fade profile)', () => {
  it('is opaque inside the opaque ratio, linear to 0 at the edge, 0 beyond', () => {
    expect(groundFadeAlpha(0)).toBe(1);
    expect(groundFadeAlpha(FLOOR_OPAQUE_RATIO)).toBe(1);
    expect(groundFadeAlpha((FLOOR_OPAQUE_RATIO + 1) / 2)).toBeCloseTo(0.5, 6);
    expect(groundFadeAlpha(1)).toBe(0);
    expect(groundFadeAlpha(3)).toBe(0);
  });
});

describe('planner-grid-fade — snap grid fades with the floor', () => {
  it('reads the floor disc from the ground mesh (200 m plane × scale)', () => {
    expect(groundFadeFrame(ground(12, 3, -4))).toEqual({ centerX: 3, centerZ: -4, radius: 12 });
    expect(groundFadeFrame(null).radius).toBe(25);
  });

  it('uses the floor profile: alpha 1 near the centre, 0 at and beyond the disc edge', () => {
    const frame = groundFadeFrame(ground(10));
    expect(gridFadeAlphaAt(0, 0, frame)).toBe(1);
    expect(gridFadeAlphaAt(10, 0, frame)).toBe(0);
    expect(gridFadeAlphaAt(30, 30, frame)).toBe(0);
    const mid = (FLOOR_OPAQUE_RATIO + 1) / 2 * 10;
    expect(gridFadeAlphaAt(0, mid, frame)).toBeCloseTo(0.5, 6);
  });

  it('builds RGBA lines whose alpha falls monotonically with distance and never reaches past the disc', () => {
    const frame = groundFadeFrame(ground(10));
    const geo = buildFadedGridGeometry(0.5, 0, 0, frame);
    expect((geo.getAttribute('color') as BufferAttribute).itemSize).toBe(4);
    const verts = vertexData(geo);
    expect(verts.length).toBeGreaterThan(0);
    // Every vertex carries exactly the floor profile at its radius.
    for (const v of verts) expect(v.a).toBeCloseTo(groundFadeAlpha(Math.hypot(v.x, v.z) / 10), 5);
    // Opaque centre, faded rim: the far vertices are (nearly) transparent.
    const near = verts.filter(v => Math.hypot(v.x, v.z) < 2);
    expect(near.every(v => v.a === 1)).toBe(true);
    // A segment is drawn only while one end is still visible: nothing lies
    // further out than the disc edge plus one segment.
    expect(Math.max(...verts.map(v => Math.hypot(v.x, v.z)))).toBeLessThanOrEqual(10 + 0.5);
    // The hard 50 m GridHelper edge is gone: no full-strength vertex near the rim.
    expect(verts.filter(v => Math.hypot(v.x, v.z) > 9).every(v => v.a < 0.15)).toBe(true);
  });

  it('keeps grid lines on world multiples of the step when the floor centre is off-grid', () => {
    const { grid } = createFadedPlannerGrid(0.5, () => ground(8, 1.3, -0.7));
    expect(grid.position.x).toBeCloseTo(1.5, 9);
    expect(grid.position.z).toBeCloseTo(-0.5, 9);
    for (const v of vertexData(grid.geometry)) {
      const onX = Math.abs(v.x - Math.round(v.x / 0.5) * 0.5) < 1e-5;
      const onZ = Math.abs(v.z - Math.round(v.z / 0.5) * 0.5) < 1e-5;
      expect(onX || onZ).toBe(true);
    }
  });

  it('stays a GridHelper with a transparent vertex-alpha material that does not write depth', () => {
    const { grid } = createFadedPlannerGrid(0.5, () => ground(10));
    expect(grid.type).toBe('GridHelper');
    const mat = grid.material as LineBasicMaterial;
    expect(mat.vertexColors).toBe(true);
    expect(mat.transparent).toBe(true);
    expect(mat.depthWrite).toBe(false);
  });

  it('is never hit by a raycast (unpickable, no per-segment work on a recursive cast)', () => {
    const { grid } = createFadedPlannerGrid(0.5, () => ground(10));
    grid.updateMatrixWorld(true);
    const ray = new Raycaster(new Vector3(0, 5, 0), new Vector3(0, -1, 0));
    ray.params.Line = { threshold: 1 };
    expect(ray.intersectObject(grid, true)).toEqual([]);
  });

  it('refit rebuilds only when the floor disc changed and frees the replaced geometry', () => {
    const g = ground(5);
    const { grid, refit } = createFadedPlannerGrid(0.5, () => g);
    const first = grid.geometry;
    const disposed = vi.fn();
    first.addEventListener('dispose', disposed);

    expect(refit()).toBe(false);
    expect(grid.geometry).toBe(first);

    g.scale.set(0.2, 0.2, 1); // disc radius 5 m → 20 m
    expect(refit()).toBe(true);
    expect(grid.geometry).not.toBe(first);
    expect(disposed).toHaveBeenCalledTimes(1);
    const reach = Math.max(...vertexData(grid.geometry).map(v => Math.hypot(v.x, v.z)));
    expect(reach).toBeGreaterThan(19);
    expect(refit()).toBe(false);
  });

  it('covers the whole default 45 m authoring disc: no hard edge where lines are still visible', () => {
    const frame = groundFadeFrame(ground(45));
    const verts = vertexData(buildFadedGridGeometry(0.5, 0, 0, frame));
    // Every line ends where its alpha has reached 0 — at the disc rim, not at a cap.
    const rim = Math.max(...verts.map(v => Math.hypot(v.x, v.z)));
    expect(rim).toBeGreaterThanOrEqual(45);
    const atAxisEnd = verts.filter(v => Math.abs(v.z) < 1e-9).reduce((m, v) => Math.max(m, Math.abs(v.x)), 0);
    expect(gridFadeAlphaAt(atAxisEnd, 0, frame)).toBe(0);
  });

  it('coarse steps never draw a visible segment past the floor edge', () => {
    const frame = groundFadeFrame(ground(45));
    for (const step of [1000, 30, 7]) {
      const verts = vertexData(buildFadedGridGeometry(step, 0, 0, frame));
      expect(verts.length).toBeGreaterThan(0);
      // A drawn segment has one end inside the disc; one fade sample is 2 × 45 / 48 m long.
      expect(Math.max(...verts.map(v => Math.hypot(v.x, v.z)))).toBeLessThanOrEqual(45 + 2 * 45 / 48 + 1e-4);
      for (const v of verts) expect(v.a).toBeCloseTo(gridFadeAlphaAt(v.x, v.z, frame), 5);
    }
  });

  // 30 s (about 3x the slowest isolated run), not the 15 s default: builds and checks the full fine-step grid geometry: ~6.6 s isolated; a loaded browser shard (4 workers) ran it past 15 s (2729 Z16 / nightly 15.12.).
  it('fine steps keep a visible, capped grid on multiples of the step', { timeout: 30_000 }, () => {
    for (const [step, radius] of [[0.001, 25], [0.0001, 45], [0.01, 25]] as const) {
      const geo = buildFadedGridGeometry(step, 0, 0, groundFadeFrame(ground(radius)));
      const segs = (geo.getAttribute('position') as BufferAttribute).count / 2;
      expect(segs).toBeGreaterThan(0);
      expect(segs).toBeLessThanOrEqual(GRID_MAX_SEGMENTS);
      const verts = vertexData(geo);
      expect(verts.some(v => v.a === 1)).toBe(true);
      for (const v of verts) {
        // Float32 positions: compare in metres, not in steps.
        const onX = Math.abs(v.x - Math.round(v.x / step) * step) < 1e-5;
        const onZ = Math.abs(v.z - Math.round(v.z / step) * step) < 1e-5;
        expect(onX || onZ).toBe(true);
      }
    }
  });
});
