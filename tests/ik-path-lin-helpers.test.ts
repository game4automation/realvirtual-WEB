// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Object3D, Vector3, Quaternion } from 'three';
import { IKPathMotionSnapshot, RVIKPath } from '../src/core/engine/rv-ik-path';

// Pin the fixed-step LIN profile: since LOP #522 the deceleration latch follows an exact
// discrete schedule that ends on the distance at zero speed (no final-pose snap).
it('preserves the original fixed-step LIN profile', () => {
  const path = new RVIKPath(new Object3D()) as any;
  const target = { AxisPos: [], ExternalAxisPos: 0, InterpolationToTarget: 'Linear' as const,
    SpeedToTarget: 100, LinearSpeedToTarget: 200, LinearAcceleration: 1000,
    node: new Object3D(), ToolChange: 'None' as const, ExpectedTool: null };
  Object.assign(path, { _linTarget: target, _activeSegment: new IKPathMotionSnapshot(target),
    _linDist: 0.02, _linStartPos: new Vector3(), _linEndPos: new Vector3(0.02, 0, 0),
    _linStartQuat: new Quaternion(), _linEndQuat: new Quaternion(),
    _axisDrives: Array.from({ length: 6 }, () => ({ currentPosition: 0, Direction: 'Rotation', UseLimits: false,
      commandPosition() {}, applyToNode() {} })) });
  const fractions: number[] = [];
  path.solveStep = (p: Vector3) => { fractions.push(+ (p.x / 0.02).toFixed(8)); return [0, 0, 0, 0, 0, 0]; };
  for (let i = 0; i < 20 && path._linTarget; i++) path.stepLinear(0.02);
  expect(fractions).toEqual([0.02, 0.06, 0.12, 0.2, 0.3, 0.42, 0.56, 0.68071429, 0.78214286, 0.86428571, 0.92714286, 0.97071429, 0.995, 1]);
});
