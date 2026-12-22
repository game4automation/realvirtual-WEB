// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { Object3D } from 'three';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { createSamplePort, resetOwnProgramForTests } from '../src/core/engine/rv-robot-own-program';
import type { RobotTools } from '../src/core/engine/rv-robot-tools-types';
const cleanups: Array<() => void> = [];
beforeEach(installWorkObjectRig);
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); disposeWorkObjectRigs(); resetOwnProgramForTests(); vi.unstubAllGlobals(); });
function ownProgram(h: ReturnType<typeof workobjectRig>) {
  h.registry.register('IKPath', 'Own/Path', { Role: 'Program', targets: h.path.targets.slice(0, 1), robot: h.path.robot, node: new Object3D() });
  robotTools.current!.sample!.invalidate();
  return () => { h.registry.unregisterComponent('IKPath', 'Own/Path'); robotTools.current!.sample!.invalidate(); };
}
describe.each([true, false])('A2 sample release, uncoupled=%s', uncoupled => {
  it.each(['enable', 'delete'] as const)('starts after %s with StartPath already high', action => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['path.visual']);
    const h = workobjectRig({ points: [20, 100], uncoupled });
    robotTools.current = { ...robotTools.current, sample: createSamplePort(() => h.registry) } as RobotTools;
    h.path.Role = 'Sample';
    const remove = ownProgram(h); cleanups.push(remove);
    const start = vi.spyOn(h.path, 'startPath');
    h.path.StartPath = true; h.tick(); h.tick();
    expect(start).not.toHaveBeenCalled();
    if (action === 'enable') robotTools.current!.sample!.set(h.path, true);
    else { remove(); robotTools.current!.sample!.invalidate(); }
    h.tick();
    expect(start, 'A2: a released sample must process the held StartPath level').toHaveBeenCalledTimes(1);
  });
  it('does not replay a consumed SignalStart pulse after release', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['path.visual']);
    const h = workobjectRig({ uncoupled });
    robotTools.current = { ...robotTools.current, sample: createSamplePort(() => h.registry) } as RobotTools;
    h.path.Role = 'Sample'; h.path.StartPath = false;
    const remove = ownProgram(h); cleanups.push(remove);
    const start = vi.spyOn(h.path, 'startPath');
    h.set('SignalStart', true); h.tick(); h.set('SignalStart', false); h.tick();
    remove(); robotTools.current!.sample!.invalidate(); h.tick(); h.tick();
    expect(start, 'A2: consumed pulse must not be replayed').not.toHaveBeenCalled();
    h.set('SignalStart', true); h.tick();
    expect(start).toHaveBeenCalledTimes(1);
  });
});
