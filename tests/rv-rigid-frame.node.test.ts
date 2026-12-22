// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Matrix4 } from 'three';
import { assertRigidPlacementFrame } from '../src/core/engine/rv-rigid-frame';

describe('rigid frame diagnostics preserve shear before classifying scale', () => {
  it('reports shear when the sheared basis also has unequal column lengths', () => {
    const matrix = new Matrix4().makeScale(2, 1, 1).multiply(new Matrix4().makeRotationZ(Math.PI / 4));
    expect(assertRigidPlacementFrame(matrix)).toMatchObject({ ok: false, reason: 'sheared' });
    expect(assertRigidPlacementFrame(new Matrix4().makeShear(0, .2, 0, 0, 0, 0)))
      .toMatchObject({ ok: false, reason: 'sheared' });
  });

  it('keeps shear-free scale, reflection and degeneracy distinct', () => {
    expect(assertRigidPlacementFrame(new Matrix4().makeRotationZ(.7))).toEqual({ ok: true });
    for (const [matrix, reason] of [
      [new Matrix4().makeScale(2, 1, 1), 'non-uniform'],
      [new Matrix4().makeScale(.001, .001, .001), 'scaled'],
      [new Matrix4().makeScale(-1, 1, 1), 'mirrored'],
      [new Matrix4().makeScale(0, 1, 1), 'degenerate'],
    ] as const) {
      expect(assertRigidPlacementFrame(matrix)).toMatchObject({ ok: false, reason });
    }
  });
});
