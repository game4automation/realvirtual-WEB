// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.2: rule V, the ONE visibility rule of every path drawing (IKPath, MechanismPath,
 * Motion). Truth table: own paths follow the category; placed content only while the robot,
 * path or a point is selected (LOP #661); an inactive sample never; DrawPath and DrawTargets
 * independently; the next-target ring stays while the path runs, also with DrawTargets off.
 */
import { describe, expect, it } from 'vitest';
import { pathVisible } from '../src/core/engine/rv-path-visual';
import type { PathVisibilityInput } from '../src/core/engine/rv-robot-tools-types';

const base: PathVisibilityInput = { inPlacedContent: false, selectedTouches: false, categoryVisible: true,
  drawPath: true, drawTargets: true, sampleInactive: false, running: false };
const v = (over: Partial<PathVisibilityInput>) => pathVisible({ ...base, ...over });

describe('rule V (plan-2585 9.2)', () => {
  it('own document paths follow the category, selection does not override it', () => {
    expect(v({})).toEqual({ line: true, points: true, labels: true, ring: true });
    expect(v({ categoryVisible: false })).toEqual({ line: false, points: false, labels: false, ring: false });
    expect(v({ categoryVisible: false, selectedTouches: true })).toEqual({ line: false, points: false, labels: false, ring: false });
  });

  it('placed content only while robot, path or point is selected (LOP #661)', () => {
    expect(v({ inPlacedContent: true })).toEqual({ line: false, points: false, labels: false, ring: false });
    expect(v({ inPlacedContent: true, running: true })).toEqual({ line: false, points: false, labels: false, ring: false });
    expect(v({ inPlacedContent: true, selectedTouches: true })).toEqual({ line: true, points: true, labels: true, ring: true });
    expect(v({ inPlacedContent: true, selectedTouches: true, categoryVisible: false }))
      .toEqual({ line: false, points: false, labels: false, ring: false });
  });

  it('an inactive sample is never drawn, not even selected or running', () => {
    for (const over of [{}, { selectedTouches: true }, { running: true }, { inPlacedContent: true, selectedTouches: true }]) {
      expect(v({ ...over, sampleInactive: true })).toEqual({ line: false, points: false, labels: false, ring: false });
    }
  });

  it.each([
    [true, true, { line: true, points: true, labels: true, ring: true }],
    [true, false, { line: true, points: false, labels: false, ring: false }],
    [false, true, { line: false, points: true, labels: true, ring: true }],
    [false, false, { line: false, points: false, labels: false, ring: false }],
  ])('DrawPath=%s DrawTargets=%s, idle', (drawPath, drawTargets, expected) => {
    expect(v({ drawPath, drawTargets })).toEqual(expected);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])('the ring stays while running (DrawPath=%s DrawTargets=%s)', (drawPath, drawTargets) => {
    const result = v({ drawPath, drawTargets, running: true });
    expect(result.ring).toBe(true);
    expect(result.line).toBe(drawPath);
    expect(result.points).toBe(drawTargets);
  });

  it('writes into a reused result without allocating a new one', () => {
    const out = { line: false, points: false, labels: false, ring: false };
    expect(pathVisible(base, out)).toBe(out);
    expect(out).toEqual({ line: true, points: true, labels: true, ring: true });
  });
});
