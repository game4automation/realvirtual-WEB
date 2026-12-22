// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { transferFixture } from './phase2-transfer-fixture';
import { runnerFixture } from './runner-fixture';

afterEach(() => { vi.restoreAllMocks(); });
const tester = { type: 'Station', props: { ProcessingTime: 1, FirstPassYield: 0, MaxRetests: 1 } };
const slow = { type: 'Station', props: { ProcessingTime: 10 } };
const zero = { qTests: 0, qUnits: 0, qFirstPass: 0, qRejects: 0 };

describe('station visits', () => {
  it('restores a retest and preserves it across a statistics reset, then resets the run', () => {
    const { runner, manager, parts: [s, next], advance } = transferFixture([tester, slow]);
    s.acceptMU(runner.createMU());
    advance(1);
    expect(s.prop).toMatchObject({ ...zero, qTests: 1, qUnits: 1 });
    expect(s.heldMUs[0].prop.stationRetests).toBe(1);
    const saved = JSON.parse(runner.snapshotJson());
    advance(2);
    expect(s.prop).toMatchObject({ ...zero, qUnits: 1, qTests: 2, qRejects: 1 });
    expect(next.heldMUs[0].prop).toMatchObject({ quality: 'NOK', stationRetests: 0 });
    runner.restoreFull(saved);
    expect(s.prop).toMatchObject({ ...zero, qUnits: 1, qTests: 1 });
    manager.resetStatistics();
    expect(s.prop).toMatchObject(zero);
    expect(s.heldMUs[0].prop.stationRetests).toBe(1);
    advance(2);
    expect(next.heldMUs[0].prop.quality).toBe('NOK');
    expect(s.prop).toMatchObject({ ...zero, qTests: 1, qRejects: 1 });
    runner.reset();
    expect(s.prop).toMatchObject({ ...zero, failed: false, mtbfPending: false });
    expect(s.currentLoad).toBe(0);
  });

  it('starts each visit at zero, even on return, and keeps the worst grade', () => {
    const { runner, parts: [a, b], advance } = transferFixture([tester, tester]);
    b.nextComponents = [a];
    a.previousComponents = [b];
    const mu = runner.createMU();
    a.acceptMU(mu);
    advance(2);
    expect(mu.currentComponent).toBe(b);
    expect(mu.prop.stationRetests).toBe(0);
    advance(3);
    expect(mu.prop.stationRetests).toBe(1);
    advance(4);
    expect(mu.currentComponent).toBe(a);
    expect(mu.prop).toMatchObject({ quality: 'NOK', stationRetests: 0 });
    advance(5);
    expect(a.prop).toMatchObject({ qUnits: 2, qTests: 3 });
  });

  it('does not send on a wakeup while failed and offers a finished part once at final resume', () => {
    const { runner, parts: [s, next], advance } = transferFixture([tester, slow]);
    next.setFailure(true);
    const mu = runner.createMU();
    s.acceptMU(mu);
    advance(2);
    expect(mu.isBlocked).toBe(true);
    expect(mu.prop.stationRetests).toBeUndefined();
    s.setFailure(true);
    s.setFailureSource('external', true);
    const accept = vi.spyOn(next, 'acceptMU');
    next.setFailure(false);
    s.setFailure(false);
    advance(12);
    expect(accept).not.toHaveBeenCalled();
    s.setFailureSource('external', false);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(mu.currentComponent).toBe(next);
    expect(mu.prop.stationRetests).toBe(0);
    expect(s.prop.qTests).toBe(2);
  });

  it.each([0.5, 1.5])('resumes frozen work once at t=%s without offering an unfinished part', cut => {
    const { runner, parts: [s, next], advance } = transferFixture([tester, slow]);
    s.acceptMU(runner.createMU());
    advance(cut);
    s.setFailure(true);
    advance(cut + 10);
    s.setFailure(false);
    expect(next.currentLoad).toBe(0);
    advance(12);
    expect(next.currentLoad).toBe(1);
    expect(s.prop.qTests).toBe(2);
    expect(s.totalProcessed).toBe(1);
  });

  it('uses the yield stream for a passing retest', () => {
    const { runner, parts: [s], advance } = transferFixture([
      { type: 'Station', props: { ...tester.props, FirstPassYield: 50 } },
    ]);
    const mu = runner.createMU();
    const rng = s.self.rngFor('yield')!;
    vi.spyOn(rng, 'next').mockReturnValueOnce(0.9).mockReturnValueOnce(0.1);
    vi.spyOn(s.self, 'rngFor').mockReturnValue(rng);
    s.acceptMU(mu);
    advance(2);
    expect(mu.prop.quality).toBe('RETEST');
    expect(s.prop).toMatchObject({ ...zero, qUnits: 1, qTests: 2 });
  });

  it('passes without a yield RNG and warns once per station', () => {
    const { runner, parts: [s], advance } = transferFixture([tester, { type: 'Sink' }]);
    const mus = [runner.createMU(), runner.createMU()];
    vi.spyOn(s.self, 'rngFor').mockReturnValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random');
    for (const [i, mu] of mus.entries()) {
      s.acceptMU(mu);
      advance(i + 1);
      expect(mu.prop.quality).toBe('OK');
    }
    expect(random).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([msg]) => String(msg).includes('yield RNG'))).toHaveLength(1);
    expect(s.prop).toMatchObject({ ...zero, qUnits: 2, qFirstPass: 2, qTests: 2 });
  });

  it('isolates two occurrences of the same station asset', () => {
    const scene = new Scene();
    const root = new Object3D();
    root.name = 'Unit';
    root.userData.realvirtual = { Station: tester.props };
    for (const name of ['Left', 'Right']) {
      const placement = new Object3D();
      placement.name = name;
      placement.add(root.clone());
      scene.add(placement);
    }
    const { runner, components: [a, b], manager } = runnerFixture(scene);
    runner.start([], { root: scene });
    expect(a.desId).not.toBe(b.desId);
    a.acceptMU(runner.createMU());
    manager.processAnimated(1);
    expect(a.prop.qTests).toBe(1);
    expect(b.prop).toMatchObject(zero);
  });
});
