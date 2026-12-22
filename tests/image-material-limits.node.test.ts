// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2480 FA-8 / R2-16 — the limits of an image an image material may embed. */

import { describe, expect, it } from 'vitest';
import {
  imageMaterialRefusal, IMAGE_MATERIAL_MAX_BYTES, IMAGE_MATERIAL_MAX_EDGE_PX,
} from '../src/core/editor/rv-image-material-limits';

const ok = { width: 256, height: 256, bytes: 40_000, mime: 'image/png' };

describe('imageMaterialRefusal (plan-2480 FA-8)', () => {
  it('accepts PNG, JPEG and WebP within the limits, including exactly the limits', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'IMAGE/PNG ']) {
      expect(imageMaterialRefusal({ ...ok, mime }), mime).toBeNull();
    }
    expect(imageMaterialRefusal({ width: 2048, height: 2048, bytes: 2 * 1024 * 1024, mime: 'image/png' })).toBeNull();
    expect(IMAGE_MATERIAL_MAX_EDGE_PX).toBe(2048);
    expect(IMAGE_MATERIAL_MAX_BYTES).toBe(2_097_152);
  });

  it('refuses other formats', () => {
    for (const mime of ['image/gif', 'image/svg+xml', 'image/bmp', 'application/octet-stream', '']) {
      expect(imageMaterialRefusal({ ...ok, mime })?.code, mime).toBe('image-format-unsupported');
    }
  });

  it('refuses an image wider or taller than 2048 px, one pixel over is enough', () => {
    expect(imageMaterialRefusal({ ...ok, width: 2049, height: 16 })?.code).toBe('image-too-large');
    expect(imageMaterialRefusal({ ...ok, width: 16, height: 2049 })?.code).toBe('image-too-large');
    expect(imageMaterialRefusal({ ...ok, width: 4096, height: 4096 })?.message).toContain('4096 × 4096');
  });

  it('refuses a file over 2 MB, one byte over is enough', () => {
    const r = imageMaterialRefusal({ ...ok, bytes: 2 * 1024 * 1024 + 1 });
    expect(r?.code).toBe('image-file-too-large');
    expect(r?.message).toContain('2 MB');
  });

  it('refuses an empty or undecodable image', () => {
    expect(imageMaterialRefusal({ ...ok, width: 0 })?.code).toBe('image-empty');
    expect(imageMaterialRefusal({ ...ok, height: Number.NaN })?.code).toBe('image-empty');
    expect(imageMaterialRefusal({ ...ok, bytes: 0 })?.code).toBe('image-empty');
  });
});
