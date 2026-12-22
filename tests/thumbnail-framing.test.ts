// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box3, PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { applySilhouetteCrop, fitThumbnailCamera, silhouetteCrop } from '../src/core/thumbnails/thumbnail-renderer';

describe('fitThumbnailCamera', () => {
  it.each([
    { name: 'cube', size: new Vector3(1, 1, 1) },
    { name: 'conveyor', size: new Vector3(10, 0.5, 1) },
    { name: 'column', size: new Vector3(1, 12, 1) },
    { name: 'flat plane', size: new Vector3(6, 0, 3) },
    { name: 'tiny box', size: new Vector3(1e-8, 1e-8, 1e-8) },
    { name: 'point', size: new Vector3() },
  ])('keeps every corner of a $name in view', ({ size }) => {
    const camera = new PerspectiveCamera();
    const box = new Box3().setFromCenterAndSize(new Vector3(3, -2, 7), size);
    fitThumbnailCamera(camera, box);

    expect(camera.matrixWorld.elements.every(Number.isFinite)).toBe(true);
    expect(camera.projectionMatrix.elements.every(Number.isFinite)).toBe(true);
    expect(camera.near).toBeGreaterThan(0);
    expect(camera.far).toBeGreaterThan(camera.near);

    let maxNdc = 0;
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) {
          const ndc = new Vector3(x, y, z).project(camera);
          expect(Math.abs(ndc.z)).toBeLessThan(1);
          maxNdc = Math.max(maxNdc, Math.abs(ndc.x), Math.abs(ndc.y));
        }
      }
    }
    expect(maxNdc).toBeLessThanOrEqual(1);
    // The clipping-plane safety floor takes precedence for vanishing bounds.
    if (size.length() > 1e-4) expect(maxNdc).toBeGreaterThanOrEqual(0.9);
  });
});

describe('silhouetteCrop', () => {
  /** A top-down RGBA frame with an opaque rectangle [x0..x1]×[y0..y1]. */
  function frame(n: number, x0: number, y0: number, x1: number, y1: number): Uint8Array {
    const px = new Uint8Array(n * n * 4);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px[(y * n + x) * 4 + 3] = 255;
    return px;
  }

  it('returns null for an empty frame', () => {
    expect(silhouetteCrop(new Uint8Array(16 * 16 * 4), 16, 16)).toBeNull();
  });

  it('ignores faint anti-aliasing haze', () => {
    const px = new Uint8Array(16 * 16 * 4).fill(4);
    expect(silhouetteCrop(px, 16, 16)).toBeNull();
  });

  it('centres a square on a wide silhouette with a small margin', () => {
    const crop = silhouetteCrop(frame(100, 10, 40, 69, 59), 100, 100)!;
    expect(crop.size).toBeGreaterThan(0.6);
    expect(crop.size).toBeLessThan(0.66);
    expect(crop.x + crop.size / 2).toBeCloseTo(0.4, 2);
    expect(crop.y + crop.size / 2).toBeCloseTo(0.5, 2);
    // The silhouette lies inside the crop.
    expect(crop.x).toBeLessThan(0.1);
    expect(crop.x + crop.size).toBeGreaterThan(0.7);
  });

  it('never grows beyond the full frame', () => {
    expect(silhouetteCrop(frame(32, 0, 0, 31, 31), 32, 32)!.size).toBe(1);
  });
});

describe('applySilhouetteCrop', () => {
  it('maps the crop onto the projected frame', () => {
    const camera = new PerspectiveCamera();
    const box = new Box3().setFromCenterAndSize(new Vector3(), new Vector3(2, 2, 2));
    fitThumbnailCamera(camera, box);
    const centre = new Vector3().project(camera);
    // Crop the right half's middle quarter: the old centre moves to the left edge.
    applySilhouetteCrop(camera, { x: (centre.x + 1) / 2, y: 0.25, size: 0.5 });
    const after = new Vector3().project(camera);
    expect(after.x).toBeCloseTo(-1, 3);
    // A fresh fit clears the crop again.
    fitThumbnailCamera(camera, box);
    expect(new Vector3().project(camera).x).toBeCloseTo(centre.x, 6);
  });
});
