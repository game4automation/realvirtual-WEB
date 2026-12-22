// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 F12 / 9.18 (flow half): ONE flow for both point kinds (`PathPointGhostSession`,
 * rv-path-point-ghost-session.ts). Point kinds plug in as adapters (`isBusy`, `solve`, `commit`,
 * `moveFree`), registered on the RobotTools slot `pointGhost` and unregistered by their owner.
 * - free (no run): the adapter's ordinary behaviour (IK: robot jumps; Delta: move to target), no ghost;
 * - busy (the path runs): the ghost at the point, the real mechanism untouched;
 * - preview while dragging re-solves the ghost only; a commit dispatches the adapter's command ONCE;
 * - the run ending during a drag aborts the drag cleanly and hides the ghost (handover);
 * - an unreachable preview shows the ghost in the replay (not reachable) state.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Matrix4, Object3D, Scene, Vector3 } from 'three';
import { PathPointGhostSession, type PointGhostAdapter } from '../src/core/engine/rv-path-point-ghost-session';
import { RVPoseGhost, type GhostPoseSource } from '../src/core/engine/rv-pose-ghost';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { installPointGhostSlot } from '../src/core/engine/rv-path-point-ghost-session';

afterEach(() => { robotTools.pointGhost = undefined; vi.restoreAllMocks(); });

function adapter(kind: string) {
  const body = new Object3D(), point = new Object3D(); point.name = `${kind}-point`;
  const state = { busy: false, reachable: true, solves: 0 };
  const source: GhostPoseSource = { links: () => [body], pose: (_i, out) => { out.identity(); return true; }, revision: () => 1 };
  const a: PointGhostAdapter = {
    kind,
    owns: node => node === point,
    isBusy: () => state.busy,
    solve: vi.fn((_n: Object3D, _p: Vector3) => { state.solves++; return state.reachable ? source : null; }),
    commit: vi.fn(async () => true),
    moveFree: vi.fn(),
  };
  return { a, point, state };
}

describe('PathPointGhostSession (plan-2585 F12)', () => {
  it('free: the ordinary behaviour, no ghost; busy: the ghost at the point', () => {
    const scene = new Scene(), session = new PathPointGhostSession(scene, new RVPoseGhost(scene));
    const { a, point, state } = adapter('mechanism');
    const off = session.register(a);
    expect(session.select(point)).toBe('free');
    expect(a.moveFree).toHaveBeenCalledWith(point);
    expect(session.ghost.state).toBe('hidden');
    state.busy = true;
    expect(session.select(point)).toBe('busy');
    expect(session.ghost.state).toBe('reachable');
    expect(a.moveFree).toHaveBeenCalledTimes(1);
    off();
    expect(session.select(point)).toBe('none');
  });

  it('busy: preview re-solves only the ghost; commit dispatches once; unreachable = replay state', async () => {
    const scene = new Scene(), session = new PathPointGhostSession(scene, new RVPoseGhost(scene));
    const { a, point, state } = adapter('ik'); session.register(a); state.busy = true;
    session.select(point);
    session.preview(new Vector3(1, 0, 0));
    expect(session.ghost.state).toBe('reachable');
    state.reachable = false; session.preview(new Vector3(9, 9, 9));
    expect(session.ghost.state).toBe('replay');
    state.reachable = true;
    expect(await session.commit(new Vector3(1, 2, 3))).toBe(true);
    expect(a.commit).toHaveBeenCalledTimes(1);
    expect(a.commit).toHaveBeenCalledWith(point, new Vector3(1, 2, 3));
  });

  it('the run ending during a drag aborts it and hands the point back (no commit, no ghost)', async () => {
    const scene = new Scene(), session = new PathPointGhostSession(scene, new RVPoseGhost(scene));
    const { a, point, state } = adapter('mechanism'); session.register(a); state.busy = true;
    session.select(point); session.preview(new Vector3(1, 0, 0));
    state.busy = false;
    expect(session.frame()).toBe('handed-over');
    expect(session.ghost.state).toBe('hidden');
    expect(await session.commit(new Vector3(1, 0, 0))).toBe(false);
    expect(a.commit).not.toHaveBeenCalled();
  });

  it('both point kinds go through the same session and the same ghost', () => {
    const scene = new Scene(), session = new PathPointGhostSession(scene, new RVPoseGhost(scene));
    const ik = adapter('ik'), mech = adapter('mechanism');
    session.register(ik.a); session.register(mech.a); ik.state.busy = mech.state.busy = true;
    session.select(ik.point); const first = session.ghost;
    session.select(mech.point);
    expect(session.ghost).toBe(first);
    expect(session.ghost.state).toBe('reachable');
  });

  it('the slot is installed idempotently by whichever feature loads first (cold start Delta-only or robot-only)', () => {
    expect(robotTools.pointGhost).toBeUndefined();
    const scene = new Scene();
    const first = installPointGhostSlot(); const second = installPointGhostSlot();
    expect(first).toBe(second);
    const s1 = robotTools.pointGhost!.session(scene), s2 = robotTools.pointGhost!.session(scene);
    expect(s1).toBe(s2);
    robotTools.pointGhost!.dispose(scene);
    expect(robotTools.pointGhost!.session(scene)).not.toBe(s1);
    void Matrix4;
  });
});
