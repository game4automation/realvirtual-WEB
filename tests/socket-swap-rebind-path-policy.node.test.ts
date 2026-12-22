// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { choosePointSolution, preferredReference, type PointReference } from '../src/core/engine/rv-ik-config-policy';
import { solveSwapPaths, type SwapPoint } from '../src/core/engine/rv-robot-swap-paths';
import type { PointOutcome } from '../src/core/hmi/robot-point-policy';
import { axis, policyChain } from './helpers/ik-policy-chain';

const front = [25, 35, -30, 0, 45, -20], flip = [25, 35, -30, 130, -45, 80];
const drives = front.map(() => axis()), chain = policyChain();
const start = preferredReference(drives);
const point = (address: string): SwapPoint => ({ address, prev: flip, shared: false, linear: false, mode: 'Fixed', rail: 0 });

function solver(rows: Record<string, number[][]>) {
  return vi.fn(({ address }: SwapPoint, ref: PointReference): PointOutcome => {
    const solutions = rows[address];
    const decision = choosePointSolution(solutions, drives, chain, ref).choice ?? undefined;
    return { decision, solutions, angles: decision?.angles ?? null, reachable: !!decision,
      selectedIndex: decision?.solutionIndex ?? -1, tier: 'pro', solver: 'cobot', solveFrame: 'chain',
      refusal: null, refusalCode: null, limitRejected: 0, limitRejectedAxes: [] };
  });
}

it('holds the previous class in Path order and starts each path independently', () => {
  const solve = solver({ z: [flip], a: [front, flip], b: [flip, front] });
  const results = solveSwapPaths([[point('z'), point('a')], [point('b')]], start, solve);
  expect(solve.mock.calls.map(([p, ref]) => [p.address, ref])).toEqual([
    ['z', start], ['a', { kind: 'previous', seed: flip }], ['b', start],
  ]);
  expect([...results.values()].map(row => row.solved?.angles)).toEqual([flip, flip, front]);
  expect([...results.values()].some(row => row.change)).toBe(false);
});

it('keeps the last solved reference across gaps and never solves a multi-robot target', () => {
  const solve = solver({ a: [front], missing: [], b: [flip, front] });
  const results = solveSwapPaths([[point('a'), point('missing'), { ...point('shared'), shared: true }, point('b')]], start, solve);
  expect(solve.mock.calls.map(([p]) => p.address)).toEqual(['a', 'missing', 'b']);
  expect(results.get('shared')?.solved).toBeNull();
  expect(results.get('missing')?.solved?.reachable).toBe(false);
  expect(solve.mock.calls[2][1]).toEqual({ kind: 'previous', seed: front });
});

it('checks repeated targets against each predecessor and continues from their one stored solution', () => {
  const solve = solver({ a: [front, flip], b: [flip], c: [front, flip] });
  const results = solveSwapPaths([[point('a')], [point('b'), point('a'), point('c')]], start, solve);
  expect(solve.mock.calls.map(([p]) => p.address)).toEqual(['a', 'b', 'c']);
  expect(results.get('a')?.change).toEqual({ code: 'config-change', reason: 'FrontUpFlip to FrontUpNoFlip' });
  expect(solve.mock.calls[2][1]).toEqual({ kind: 'previous', seed: front });
});
