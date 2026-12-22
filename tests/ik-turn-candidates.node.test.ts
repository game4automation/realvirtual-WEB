// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { pointAngles } from '../src/core/engine/rv-ik-config-policy';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { axis } from './helpers/ik-policy-chain';

it('takes only the nearest admissible turn, even for large or one-sided ranges', () => {
  const d = axis(-360, 360);
  expect(pointAngles([0], [d], [350])).toEqual([360]);
  expect(pointAngles([0], [axis(-1e10, 1e10)], [360000001])).toEqual([360000000]);
  expect(pointAngles([10], [axis(400, Infinity)], [0])).toEqual([730]);
  expect(pointAngles([10], [axis(-Infinity, -400)], [0])).toEqual([-710]);
  expect(pointAngles([180], [axis(-90, 90)], [0])).toBeNull();
});

it('uses margin only inside the half-turn tie band', () => {
  const d = axis(-190, 300);
  expect(pointAngles([-180], [d], [0])).toEqual([180]);
  expect(pointAngles([-180], [d], [-.0000005])).toEqual([180]);
  expect(pointAngles([-180], [d], [-.000002])).toEqual([-180]);
  expect(pointAngles([-180], [axis(-190, 179)], [0])).toEqual([-180]);
});

it('never wraps a linear drive', () => {
  expect(pointAngles([720], [axis(0, 800, 0, DriveDirection.LinearX)], [0])).toEqual([720]);
  expect(pointAngles([720], [axis(0, 500, 0, DriveDirection.LinearX)], [0])).toBeNull();
});
