// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { choosePointSolution, needsColdStart, pointCost, preferredHome, preferredReference } from '../src/core/engine/rv-ik-config-policy';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { configurationOfAngles } from '../src/core/engine/rv-ik-configured-solution';
import { axis, policyChain } from './helpers/ik-policy-chain';

const chain = policyChain();
const up = [25, 35, -30, 0, 45, -20], flip = [25, 35, -30, 130, -45, 80];
const down = [25, 35, 150, 0, 45, -20];
const drives = up.map(() => axis());

it.each([down, [0, 0, 0, -180, 0, 0], [180, 0, 0, 0, 0, 0]].map(live => ({ live })))(
  'prefers front/up then centered J4/J6 with live $live', ({ live }) => {
    const d = live.map(v => axis(-180, 180, v));
    const pick = (rows: number[][]) => choosePointSolution(rows, d, chain, preferredReference(d)).choice!;
    expect(pick([down, flip, up])).toMatchObject({ solutionIndex: 2, configuration: 'FrontUpNoFlip' });
    expect(pick([down]).preferredConfigurationUnreachable).toBe(true);
    expect(pick([[175, ...up.slice(1)], flip]).solutionIndex).toBe(1);
  });

it('first point: checks the reserve tier before requiring front/up', () => {
  const ref = preferredReference(drives);
  const pick = (a: number[], b: number[]) => choosePointSolution([a, b], drives, chain, ref).choice!;
  const nearLimit = [171.36, ...up.slice(1)]; // 2.4% left on J1
  const back = [25, -60, -30, 0, 45, 0]; // At least 30% on every axis, centered J4/J6
  const fallback = pick(nearLimit, back);
  expect(fallback).toMatchObject({ solutionIndex: 1, configuration: 'BackUpNoFlip',
    reserve: true, preferredConfigurationUnreachable: true });
  expect(needsColdStart(fallback)).toBe(true);
  expect(pick([162, ...up.slice(1)], back)).toMatchObject({ solutionIndex: 0,
    configuration: 'FrontUpNoFlip', reserve: true, preferredConfigurationUnreachable: false });
  expect(pick(nearLimit, [170, ...back.slice(1)])).toMatchObject({ solutionIndex: 0,
    configuration: 'FrontUpNoFlip', reserve: false, preferredConfigurationUnreachable: false });
});

it('without front/up in the reserve tier, every axis against the centres picks the arm, not J4/J6 alone', () => {
  // D23 (Fanuc CRX: natural pose beat by an overhead candidate with centred J4/J6). Shoulder/elbow
  // depend on J1-J3 only, so the wrist values below do not change the classes of back and down.
  const ref = preferredReference(drives);
  const natural = [25, -60, -30, 20, 45, -25]; // back/up, moderate arm, J4/J6 off centre
  const overhead = [25, 35, 150, 0, 45, 0]; // front/down, far J3 (8.3 % reserve), J4/J6 centred
  for (const q of [natural, overhead]) expect(configurationOfAngles(chain, q).configuration ?? '').not.toMatch(/^FrontUp/);
  expect(pointCost(overhead, drives, ref.seed).cost).toBeGreaterThan(pointCost(natural, drives, ref.seed).cost + .3);
  const pick = choosePointSolution([overhead, natural], drives, chain, ref).choice!;
  expect(pick).toMatchObject({ solutionIndex: 1, reserve: true, preferredConfigurationUnreachable: true });
});

it('uses live travel only to break a centered tie, then the lower index', () => {
  const d = up.map(v => axis(-180, 180, v));
  const other = [5, ...up.slice(1)];
  expect(choosePointSolution([other, up, up], d, chain, preferredReference(d)).choice?.solutionIndex).toBe(1);
  expect(choosePointSolution([flip, up], d, chain, { kind: 'own', seed: flip }).choice?.solutionIndex).toBe(0);
});

it('a singular home wrist leaves the shoulder and elbow binding', () => {
  const home = preferredHome(drives, chain)!;
  expect(home).toEqual([0, 0, 0, 0, 0, 0]);
  const pick = choosePointSolution([down, flip], drives, chain, { kind: 'home', seed: home }).choice!;
  expect(pick.configuration).toBe('FrontUpFlip');
  expect(pick.configurationChanged).toBe(false);
  expect(choosePointSolution([home], drives, chain, { kind: 'own', seed: up }).choice)
    .toMatchObject({ configuration: null, configurationReason: 'configuration-singular' });
});

it('holds the class before reserve and reserve before cost, including at the threshold', () => {
  const seed = [4.9], d = [axis(0, 100)];
  const pick = choosePointSolution([seed, [24.9]], d, null, { kind: 'previous', seed }).choice!;
  expect(pick).toMatchObject({ angles: [24.9], configurationReason: 'configuration-geometry-unsupported' });
  expect(pointCost([5], d, seed).reserve).toBe(true);
  const close = [170, ...up.slice(1)];
  expect(choosePointSolution([flip, close], drives, chain, { kind: 'own', seed: up }).choice?.angles).toEqual(close);
  expect(choosePointSolution([flip, up, [0, ...up.slice(1)]], drives, chain, { kind: 'own', seed: up },
    'FrontUpNoFlip').choice?.solutionIndex).toBe(1);
});

it('computes weighted travel and the margin penalty with fixed, one-sided and unbounded axes', () => {
  const d = [axis(0, 100), axis(1, 1), axis(0, Infinity), { ...axis(), UseLimits: false },
    axis(-Infinity, Infinity, 0, DriveDirection.LinearZ)];
  expect(pointCost([5, 1, 18, 90, 100], d, [0, 10, 0, 0, 0]).cost)
    .toBeCloseTo(.1 + .25 + .1 + .25 + .25 + .1);
});

it('requests a second pass for wrong class, rejected limits or low reserve', () => {
  const retry = (q: number[]) => needsColdStart(choosePointSolution([q], drives, chain, { kind: 'own', seed: up }).choice);
  expect(retry(flip)).toBe(true);
  expect(retry([NaN, ...up.slice(1)])).toBe(true);
  expect(retry([170, ...up.slice(1)])).toBe(true);
  expect(retry(up)).toBe(false);
});
