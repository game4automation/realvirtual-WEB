// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c, stage 1 - follower handover foundation (K1 epoch + active flag, C3/K5/K6 hold and resume,
 * K2 drive mapping) and R2-1 (reset transaction). Every tick is the production order with REAL RVDrive.update()
 * calls (IK path replay -> PRE hooks -> drive loop), never the editor rig's callback-only tick().
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { robotHandoverRig, TARGET_AXES, HANDOVER_DT, type RobotHandoverRig } from './helpers/robot-handover-rig';
import type { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { beginRobotManualMotion, stopRobotManualMotion, robotManualMotionOf } from '../src/core/engine/rv-robot-manual-motion';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); resetSlotAuthority(); vi.restoreAllMocks();
});
function rig(linear = false): RobotHandoverRig {
  const r = robotHandoverRig({ linear }); cleanup.push(r.dispose); return r;
}
/** The setpoint the ST program / LogicStep would write: an identified component writer. */
function plc(r: RobotHandoverRig) { return createSignalWriter(r.signalStore, 'test:plc-program', 'component'); }
const SET = 20;

describe('follower handover foundation', () => {
  it('a running PTP path owns the axis: the follower neither writes nor claims; afterwards it holds the actual pose', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET);
    r.tick(); expect(j0.currentPosition).toBe(SET);
    r.path.startPath(); expect(r.path.PathIsActive).toBe(true);
    expect(j0.robotMotion?.owners.size).toBe(1);
    const epoch = j0.robotMotion!.epoch;
    for (let i = 0; i < 5; i++) r.tick();
    // Regression R3-1: the follower used to snap J0 back to the setpoint every tick.
    expect(j0.currentPosition).toBeLessThan(SET);
    expect(j0.currentPosition).toBeGreaterThan(TARGET_AXES[0]);
    expect(j0.positionClaimedThisTick).toBe(false);
    r.runPath();
    expect(j0.robotMotion!.owners.size).toBe(0);
    expect(j0.robotMotion!.epoch).toBe(epoch + 1);
    // C3: no position jump at the handover - the follower holds the reached pose, the stale setpoint is not replayed.
    for (let i = 0; i < 3; i++) { r.tick(); expect(j0.currentPosition).toBe(TARGET_AXES[0]); }
    expect(r.signalStore.getFloat('J0Set')).toBe(SET);
  });

  it('K6: the first accepted write after the release resumes, also with an unchanged value', () => {
    const r = rig(), j0 = r.drives[0], st = plc(r);
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    st.set('J0Set', SET); // same number again: an accepted write, no value edge
    r.tick(); expect(j0.currentPosition).toBe(SET);
    // IK -> ST -> IK: a second robot motion hands over again, the stale write does not resume it.
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    st.set('J0Set', 33); r.tick(); expect(j0.currentPosition).toBe(33);
  });

  it('K6: the first PLC scan after the release (before the drive loop) already resumes - no hold in between', () => {
    const r = rig(), j0 = r.drives[0], st = plc(r);
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath();
    let released = false;
    // The path releases inside its replay pass; the scan of that same tick writes before the drive loop.
    for (let i = 0; i < 5000 && !released; i++) {
      r.tick(undefined, () => { if (!r.path.PathIsActive) { released = true; st.set('J0Set', 12); } });
    }
    expect(released).toBe(true);
    expect(j0.currentPosition).toBe(12);
  });

  it('K6: a write while the robot still owns the axis is no resume edge', () => {
    const r = rig(), j0 = r.drives[0], st = plc(r);
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); r.tick();
    st.set('J0Set', 15);
    r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
  });

  it('K6: a Scale/Offset change or Enable false -> true resumes the hold', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET, 'J0Enable'); r.tick();
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    f.Offset = 5; r.tick(); expect(j0.currentPosition).toBe(SET + 5);
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    r.signalStore.set('J0Enable', false); r.tick(); expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    r.signalStore.set('J0Enable', true); r.tick(); expect(j0.currentPosition).toBe(SET + 5);
  });

  it('K6 (Codex stage-1 #2): input 0, held pose, Scale 1 -> 2 resumes although the commanded target stays 0', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', 0); r.tick();
    expect(j0.currentPosition).toBe(0);
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    f.Scale = 2; r.tick();
    expect(j0.currentPosition).toBe(0);
    expect(f.handoverHold).toBe(false);
  });

  it('K6 (Codex stage-1 #2): a Scale change after the release but before the first follower update resumes (no hold)', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', 0); r.tick();
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true,
      step: () => { for (const d of r.drives) d.currentPosition += .5; return false; } })).toBeUndefined();
    for (let i = 0; i < 4; i++) r.tick();
    expect(j0.currentPosition).toBe(2);
    stopRobotManualMotion(r.robot);
    f.Scale = 2; // between the release and the next drive update
    r.tick();
    expect(j0.currentPosition).toBe(0);
    expect(f.handoverHold).toBe(false);
  });

  it('K6: an Enable false -> true after the release but before the first follower update resumes (no hold)', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET, 'J0Enable'); r.tick();
    r.signalStore.set('J0Enable', false);
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true,
      step: () => { for (const d of r.drives) d.currentPosition += .5; return false; } })).toBeUndefined();
    r.tick(); r.tick();
    stopRobotManualMotion(r.robot);
    r.signalStore.set('J0Enable', true);
    r.tick();
    expect(j0.currentPosition).toBe(SET);
    expect(f.handoverHold).toBe(false);
  });

  it('a manual Jog session owns the axis; Stop hands over with a hold at the actual pose', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    const step = vi.fn(() => { for (const d of r.drives) d.currentPosition += .5; return false; });
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step })).toBeUndefined();
    expect(j0.robotMotion?.owners.size).toBe(1);
    for (let i = 0; i < 4; i++) r.tick();
    expect(step).toHaveBeenCalledTimes(4);
    const pose = j0.currentPosition; expect(pose).toBe(SET + 2);
    stopRobotManualMotion(r.robot);
    expect(j0.robotMotion!.owners.size).toBe(0);
    r.tick(); r.tick(); expect(j0.currentPosition).toBe(pose);
    r.signalStore.set('J0Set', SET); r.tick(); expect(j0.currentPosition).toBe(SET);
  });

  it('K2: a gripper drive under a joint is no robot axis and keeps following during the path', () => {
    const r = rig();
    r.follow(r.gripper, 'GripSet', 4); r.tick();
    r.path.startPath(); r.tick();
    expect(r.gripper.robotMotion).toBeNull();
    r.signalStore.set('GripSet', 9); r.tick();
    expect(r.gripper.currentPosition).toBe(9);
  });

  it('live control keeps its precedence: no handover hold survives a live owner', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    setSignalLiveControlled('J0Set', true); j0.liveControlled = true;
    r.signalStore.set('J0Set', 44); r.tick();
    expect(j0.currentPosition).toBe(44);
  });
});

describe('R2-1 reset transaction: releases of the old run inside the reset sequence start no hold', () => {
  function expectFollowsAfterReset(r: RobotHandoverRig, replay: ReturnType<typeof vi.spyOn>): void {
    const j0 = r.drives[0];
    expect(replay).toHaveBeenCalledOnce();
    expect(r.path.PathIsActive).toBe(false);
    expect(robotManualMotionOf(r.robot)).toBeNull();
    expect(j0.robotMotion!.owners.size).toBe(0);
    // Drive.reset put the axis on its start pose; the first drive update follows the setpoint (Rule 7: the
    // registered inputs were replayed, nothing holds a pre-reset pose and the replay is no resume edge).
    expect(j0.currentPosition).toBe(j0.StartPosition);
    r.tick();
    expect(j0.currentPosition).toBe(SET);
    r.tick(); expect(j0.currentPosition).toBe(SET);
  }

  it('active PTP through the complete reset sequence (path reset after drive reset)', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET, 'J0Enable'); r.tick();
    r.path.startPath();
    for (let i = 0; i < 5; i++) r.tick();
    expect(j0.currentPosition).toBeLessThan(SET);
    const replay = vi.spyOn(r.reapply, 'reapplyAll');
    r.resetSimulation();
    expectFollowsAfterReset(r, replay);
  });

  it('active LIN through the complete reset sequence', () => {
    const r = rig(true), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET, 'J0Enable'); r.tick();
    r.path.startPath();
    const lin = r.path as unknown as { _linActive: boolean };
    for (let i = 0; i < 5000 && !(lin._linActive && j0.positionOverwrite); i++) r.tick();
    expect(lin._linActive, 'the path runs a real LIN leg').toBe(true);
    expect(j0.positionOverwrite).toBe(true);
    const replay = vi.spyOn(r.reapply, 'reapplyAll');
    r.resetSimulation();
    expectFollowsAfterReset(r, replay);
  });

  it('active manual motion through the complete reset sequence', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET, 'J0Enable'); r.tick();
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true,
      step: () => { for (const d of r.drives) d.currentPosition += .5; return false; } })).toBeUndefined();
    r.tick(); r.tick();
    const replay = vi.spyOn(r.reapply, 'reapplyAll');
    r.resetSimulation();
    expectFollowsAfterReset(r, replay);
  });

  it('a path that ended before the reset leaves no hold of a pre-reset pose', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); r.runPath(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    const replay = vi.spyOn(r.reapply, 'reapplyAll');
    r.resetSimulation();
    expectFollowsAfterReset(r, replay);
  });

  it('a legitimate acquisition of the restart stays: the path started at simulation-start owns the axis', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath();
    for (let i = 0; i < 5; i++) r.tick();
    r.resetSimulation(() => r.path.startPath());
    expect(r.path.PathIsActive).toBe(true);
    expect(j0.robotMotion!.owners.size).toBe(1);
    r.tick();
    // The new run moves the axis from its start pose towards the target; the follower stays out of it.
    expect(j0.currentPosition).toBeGreaterThan(j0.StartPosition);
    expect(j0.currentPosition).toBeLessThan(TARGET_AXES[0]);
    r.runPath(); r.tick();
    // Its release is a real handover again.
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
  });
});

describe('hold state machine (Codex stage-1 r2 #1): a motion started from a hold, settings changed before the release is consumed', () => {
  /** Only the production drive loop (real RVDrive.update()); no IK path replay, no editor plugin tick. */
  function driveTick(r: RobotHandoverRig): void { for (const d of r.allDrives) d.update(HANDOVER_DT); }
  /** Held at the IK target, then a Jog under positionOverwrite (the follower update never runs), then Stop. */
  function holdJogStop(r: RobotHandoverRig, f: RVDriveFollowPosition): number {
    const j0 = r.drives[0];
    r.path.startPath(); r.runPath(); r.tick();
    expect(f.handoverHold).toBe(true); expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
    for (let i = 0; i < 2; i++) {
      for (const d of r.drives) { d.positionOverwrite = true; d.currentPosition += 2; d.applyToNode(); }
      driveTick(r);
    }
    // Precondition of the finding: the overwrite branch skipped the follower, the OLD hold is still set.
    expect(f.handoverHold).toBe(true);
    expect(f.holdPosition).toBe(TARGET_AXES[0]);
    expect(j0.currentPosition).toBe(TARGET_AXES[0] + 4);
    stopRobotManualMotion(r.robot);
    return j0.currentPosition;
  }

  it('a Scale change before the next update resumes following with the new Scale, never the old held pose', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    holdJogStop(r, f);
    f.Scale = 2;
    driveTick(r);
    expect(j0.currentPosition).toBe(SET * 2);
    expect(f.handoverHold).toBe(false);
    expect(f.holdPosition).toBeNull();
  });

  it('unchanged settings: the new hold is the JOGGED pose (C3), not the old one', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    const jogged = holdJogStop(r, f);
    driveTick(r); driveTick(r);
    expect(j0.currentPosition).toBe(jogged);
    expect(f.holdPosition).toBe(jogged);
    r.signalStore.set('J0Set', SET); driveTick(r);
    expect(j0.currentPosition).toBe(SET);
  });
});

describe('handover seam robotTools.handover: module-global, stateless; the state lives per viewer (K8, plugins 3/4)', () => {
  function driveTick(r: RobotHandoverRig): void { for (const d of r.allDrives) d.update(HANDOVER_DT); }

  it('two viewers with separate registries: interleaved activation, motion and teardown carry no state across', () => {
    const a = rig(), fa = a.follow(a.drives[0], 'J0Set', SET); a.tick();
    const seam = robotTools.handover;
    expect(seam).toBeDefined();
    // Stateless: decision functions only, nothing a viewer could leave behind.
    expect(Object.values(seam!).every(v => typeof v === 'function')).toBe(true);
    a.path.startPath(); a.tick(); a.tick();
    // Viewer B activates while A's path runs: same seam, untouched A.
    const b = rig(), fb = b.follow(b.drives[0], 'J0Set', SET);
    expect(b.registry).not.toBe(a.registry);
    expect(robotTools.handover).toBe(seam);
    expect(a.drives[0].robotMotion!.owners.size).toBe(1);
    for (let i = 0; i < 3; i++) { a.tick(); b.tick(); }
    expect(b.drives[0].currentPosition).toBe(SET);
    expect(b.drives[0].robotMotion).toBeNull();
    expect(fb.handoverHold || fb.handoverPending).toBe(false);
    a.runPath(); a.tick();
    expect(fa.handoverHold).toBe(true);
    expect(a.drives[0].currentPosition).toBe(TARGET_AXES[0]);
    // B moves while A holds; then A is torn down in the middle of B's path.
    b.path.startPath(); b.tick(); b.tick();
    expect(fb.handoverHold).toBe(false);
    expect(a.drives[0].robotMotion!.owners.size).toBe(0);
    cleanup.splice(cleanup.indexOf(a.dispose), 1); a.dispose();
    expect(robotTools.handover).toBe(seam);
    b.runPath(); b.tick();
    expect(fb.handoverHold).toBe(true);
    expect(b.drives[0].currentPosition).toBe(TARGET_AXES[0]);
    b.signalStore.set('J0Set', 7); b.tick();
    expect(b.drives[0].currentPosition).toBe(7);
    // A third viewer after the teardown gets the same stateless seam and starts without handover history.
    const c = rig(), fc = c.follow(c.drives[0], 'J0Set', SET); c.tick();
    expect(robotTools.handover).toBe(seam);
    expect(fc.handoverHold || fc.handoverPending).toBe(false);
    expect(c.drives[0].currentPosition).toBe(SET);
  });

  it('RobotIK deactivate -> activate keeps a pending hold and a held pose working', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    const runtime = r.viewer.getPlugin('robot-motion-runtime') as RVViewerPlugin;
    /** Feature deactivation; worst case, the RobotIK tools port is gone until the feature activates again. */
    function deactivate(): () => void {
      runtime.onDeactivate?.(r.viewer);
      const port = robotTools.current; robotTools.current = undefined;
      return () => { robotTools.current = port; runtime.onActivate?.(r.viewer); activateRobotTools(r.viewer); };
    }
    // Pending: released between two follower updates, then the feature goes away before the follower ran.
    r.path.startPath(); for (let i = 0; i < 3; i++) r.tick(); r.path.cancel();
    const pose = j0.currentPosition;
    expect(pose).not.toBe(SET);
    let reactivate = deactivate();
    driveTick(r); driveTick(r);
    expect(j0.currentPosition).toBe(pose);
    expect(f.handoverHold).toBe(true);
    reactivate();
    driveTick(r);
    expect(j0.currentPosition).toBe(pose);
    r.signalStore.set('J0Set', SET); driveTick(r);
    expect(j0.currentPosition).toBe(SET);
    // Pending across the deactivation with no follower update in between.
    r.path.startPath(); for (let i = 0; i < 3; i++) r.tick(); r.path.cancel();
    const second = j0.currentPosition;
    reactivate = deactivate();
    reactivate();
    driveTick(r); driveTick(r);
    expect(j0.currentPosition).toBe(second);
    expect(f.handoverHold).toBe(true);
    r.signalStore.set('J0Set', SET); driveTick(r);
    expect(j0.currentPosition).toBe(SET);
  });
});
