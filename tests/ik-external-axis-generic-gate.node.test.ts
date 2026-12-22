// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { genericRailSolveReleased, solveExternalForRobot } from '../src/core/engine/rv-ik-external-solve';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import type { ExternalSolveRequest } from '../src/core/engine/rv-ik-external-types';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { genericRailRig } from './helpers/generic-rail-rig';

const rigs: ReturnType<typeof genericRailRig>[] = [];
afterEach(() => {
  rigs.splice(0).forEach(r => r.dispose()); resetExternalAxisLinks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function fixture() {
  const rig = genericRailRig(); rigs.push(rig);
  const solveExternal = vi.fn((r: ExternalSolveRequest) => ({ status: 'UnsupportedGeometry' as const,
    externalAxisMm: r.valueMm, solutions: [], cost: 0, probes: 0, closedForm: false }));
  ikSolverRegistry.register({ tier: 'pro', maxRobots: Infinity, canBlend: true,
    solvePieper: () => [], solveCobot: () => [], externalReady: true, solveExternal });
  return { ...rig, solveExternal };
}
it.each([true, false, undefined])('release switch %s', flag => {
  vi.stubGlobal('__RV_RELEASED_GATES__', flag === true ? ['ik.externalAxis.genericAuto'] : []);
  expect(genericRailSolveReleased()).toBe(flag === true);
});
it('release switch absent is false', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__RV_RELEASED_GATES__');
  try {
    Reflect.deleteProperty(globalThis, '__RV_RELEASED_GATES__');
    expect(genericRailSolveReleased()).toBe(false);
  } finally { if (previous) Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', previous); }
});
it.each([true, false, undefined])('cobot Auto opts in only when released (%s)', flag => {
  const f = fixture(); vi.stubGlobal('__RV_RELEASED_GATES__', flag === true ? ['ik.externalAxis.genericAuto'] : []);
  solveExternalForRobot(f.robot, [.4, .3, .8], [0, 0, 0, 1], { mode: 'Auto', lowerMm: 0, upperMm: 3000, direction: [1, 0, 0] });
  expect(f.solveExternal).toHaveBeenCalledTimes(1);
  const request = f.solveExternal.mock.calls[0][0];
  if (flag === true) expect(request.allowGeneric).toBe(true);
  else expect(request).not.toHaveProperty('allowGeneric');
});
it('Fixed request is byte-identical with the release on or off', () => {
  const f = fixture();
  for (const released of [false, true]) {
    vi.stubGlobal('__RV_RELEASED_GATES__', released ? ['ik.externalAxis.genericAuto'] : []);
    solveExternalForRobot(f.robot, [.4, .3, .8], [0, 0, 0, 1], { mode: 'Fixed', valueMm: 700, lowerMm: 0, upperMm: 3000, direction: [1, 0, 0] });
  }
  const requests = f.solveExternal.mock.calls.map(([r]) => r);
  requests.forEach(r => expect(r).not.toHaveProperty('allowGeneric'));
  expect(JSON.stringify(requests[0])).toBe(JSON.stringify(requests[1]));
});
it('Pieper Auto request is byte-identical with the release on or off', () => {
  const f = fixture(); f.robot.WristType = 'Spherical';
  vi.spyOn(f.robot, 'hasToolTcp').mockReturnValue(false);
  vi.spyOn(f.robot, 'getOpwAdapter').mockReturnValue(null);
  for (const released of [false, true]) {
    vi.stubGlobal('__RV_RELEASED_GATES__', released ? ['ik.externalAxis.genericAuto'] : []);
    solveExternalForRobot(f.robot, [.4, .3, .8], [0, 0, 0, 1], { mode: 'Auto', lowerMm: 0, upperMm: 3000, direction: [1, 0, 0] });
  }
  expect(f.solveExternal).toHaveBeenCalledTimes(2);
  const requests = f.solveExternal.mock.calls.map(([r]) => r);
  requests.forEach(r => expect(r).not.toHaveProperty('allowGeneric'));
  expect(JSON.stringify(requests[0])).toBe(JSON.stringify(requests[1]));
});
it('without a provider the entry returns null', () => {
  const f = fixture(); ikSolverRegistry.register(null); vi.stubGlobal('__RV_RELEASED_GATES__', ['ik.externalAxis.genericAuto']);
  expect(solveExternalForRobot(f.robot, [.4, .3, .8], [0, 0, 0, 1], { mode: 'Auto', lowerMm: 0, upperMm: 3000, direction: [1, 0, 0] })).toBeNull();
});
