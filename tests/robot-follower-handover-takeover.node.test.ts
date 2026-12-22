// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c, stage 2 - takeover of a running robot motion and the remaining lifecycle owners:
 * - K4: a live or force channel acquiring a robot axis during a path / goTo / Jog ends the motion with a named reason and
 *   frees positionOverwrite in the SAME tick before the simulation consumer (signals 5); then the follower's live logic.
 * - R2-3 (v1 multiuser remote acquisition) was removed with plan-789: a v2 follower is a reload boot.
 * - K3: ik.robot.moveTcp takes part in the lifecycle (the pose stays after the next follower update).
 * - C4: the robot-follower-handover warning excludes resolved followers (K2 mapping).
 * - gap items of 9.2c: two robots, rail follower, mapping without per-tick traversal, freed on model clear.
 * Every tick is the production order with REAL RVDrive.update() calls (IK path replay -> PRE hooks -> drive loop).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Object3D } from 'three';
import { robotHandoverRig, TARGET_AXES, type RobotHandoverRig } from './helpers/robot-handover-rig';
import * as manualMotion from '../src/core/engine/rv-robot-manual-motion';
import { axisOwner, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { claimLiveControl, releaseLiveControl, resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { invalidateRobotAuthority, robotAuthorityWork } from '../src/core/engine/rv-robot-motion-authority';
import { moveTcp } from '../src/plugins/mcp-bridge/rv-mcp-robot-run';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { warnRobotPositionFollowers } from '../src/core/engine/rv-robot-follower-warning';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import type { IKPathRunEvent } from '../src/core/engine/rv-ik-path';

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); resetSlotAuthority(); resetProblemsForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
function rig(linear = false): RobotHandoverRig {
  const r = robotHandoverRig({ linear }); cleanup.push(r.dispose); return r;
}
const { beginRobotManualMotion, robotManualMotionOf } = manualMotion;
/** The named end reason of the last manual session (new in stage 2; read defensively so a red run fails per assertion). */
const robotManualMotionEndReason = (robot: unknown): string | undefined =>
  (manualMotion as unknown as { robotManualMotionEndReason?(r: unknown): string | undefined }).robotManualMotionEndReason?.(robot);
const SET = 20;
const TAKEOVER = /^robot-motion-takeover: /;

/** The run events of the rig's path. */
function runEvents(r: RobotHandoverRig): IKPathRunEvent[] {
  const events: IKPathRunEvent[] = [];
  cleanup.push(r.path.addRunListener(e => events.push(e)));
  return events;
}
/** Ticks until the path runs a real LIN leg with the kinematic overwrite set. */
function untilLin(r: RobotHandoverRig): void {
  const lin = r.path as unknown as { _linActive: boolean };
  for (let i = 0; i < 5000 && !(lin._linActive && r.drives[0].positionOverwrite); i++) r.tick();
  expect(lin._linActive, 'the path runs a real LIN leg').toBe(true);
  expect(r.drives[0].positionOverwrite).toBe(true);
}
/** A live controller takes the follower's Position channel (binding owner) and writes a value. */
function goLive(r: RobotHandoverRig, value: number): void {
  setSignalLiveControlled('J0Set', true); r.drives[0].liveControlled = true;
  r.signalStore.set('J0Set', value);
}
function expectTakenOver(r: RobotHandoverRig, events: IKPathRunEvent[]): void {
  expect(r.path.PathIsActive).toBe(false);
  const cancelled = events.filter(e => e.type === 'cancelled');
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0].reason).toMatch(TAKEOVER);
  // The overwrite is free on every robot axis the path moved, and the robot holds no motion owner any more.
  for (const d of r.drives) { expect(d.positionOverwrite).toBe(false); expect(d.robotMotion?.owners.size ?? 0).toBe(0); }
}

describe('K4: live / force acquisition during a running motion', () => {
  it('live during PTP ends the path and applies the live value with no released gates', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const r = rig(), j0 = r.drives[0], events = runEvents(r);
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); for (let i = 0; i < 3; i++) r.tick();
    expect(r.path.PathIsActive).toBe(true);
    goLive(r, 44); r.tick();
    expectTakenOver(r, events);
    expect(j0.currentPosition).toBe(44);
  });

  it('live during LIN: the overwrite is freed in the same tick, before the follower runs', () => {
    const r = rig(true), j0 = r.drives[0], events = runEvents(r);
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); untilLin(r);
    goLive(r, 44); r.tick();
    expectTakenOver(r, events);
    expect(j0.currentPosition).toBe(44);
  });

  it('force during PTP and during LIN: same, the forced value applies in the same tick', () => {
    for (const linear of [false, true]) {
      const r = rig(linear), j0 = r.drives[0], events = runEvents(r);
      r.follow(j0, 'J0Set', SET); r.tick();
      r.path.startPath();
      if (linear) untilLin(r); else for (let i = 0; i < 3; i++) r.tick();
      r.signalStore.forceSignal('J0Set', 50); r.tick();
      expectTakenOver(r, events);
      expect(j0.currentPosition).toBe(50);
      r.dispose(); cleanup.splice(cleanup.indexOf(r.dispose), 1); resetSlotAuthority();
    }
  });

  it('after the release the existing follower live logic decides; no handover hold is left behind', () => {
    const r = rig(true), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); untilLin(r);
    // A direct owner (interface) takes the channel, then releases it: the follower latches the last live pose.
    // (The scene loader registers the follower as a live-control target; this rig delivers that edge by hand.)
    claimLiveControl('J0Set', 'iface:plc'); j0.liveControlled = true; f.onLiveControlChanged('J0Set', true, 'iface:plc', false);
    r.signalStore.set('J0Set', 44); r.tick();
    expect(j0.currentPosition).toBe(44);
    releaseLiveControl('J0Set', 'iface:plc'); j0.liveControlled = false; f.onLiveControlChanged('J0Set', false, 'iface:plc', true);
    r.tick();
    expect(f.handoverHold).toBe(false);
    expect(j0.currentPosition).toBe(44);
    expect(r.path.PathIsActive).toBe(false);
  });

  it('scope-transfer release: the follower keeps following the incoming positions (no latch, no handover hold)', () => {
    const r = rig(true), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); untilLin(r);
    claimLiveControl('J0Set', 'iface:plc'); j0.liveControlled = true; f.onLiveControlChanged('J0Set', true, 'iface:plc', false);
    r.signalStore.set('J0Set', 44); r.tick();
    expect(r.path.PathIsActive).toBe(false);
    releaseLiveControl('J0Set', 'iface:plc', 'scope-transfer'); j0.liveControlled = false;
    f.onLiveControlChanged('J0Set', false, 'iface:plc', true, 'scope-transfer');
    r.signalStore.set('J0Set', 46); r.tick();
    expect(f.handoverHold).toBe(false);
    expect(j0.currentPosition).toBe(46);
  });

  it('a Jog and a goTo session end with a named reason; the live value applies in the same tick', () => {
    for (const kind of ['Jog', 'goTo'] as const) {
      const r = rig(), j0 = r.drives[0];
      r.follow(j0, 'J0Set', SET); r.tick();
      expect(beginRobotManualMotion(r.robot, { kind, present: () => true,
        step: () => { for (const d of r.drives) { d.positionOverwrite = true; d.currentPosition += .5; } return false; } })).toBeUndefined();
      r.tick(); r.tick();
      goLive(r, 44); r.tick();
      expect(robotManualMotionOf(r.robot)).toBeNull();
      expect(robotManualMotionEndReason(r.robot)).toMatch(TAKEOVER);
      expect(j0.positionOverwrite).toBe(false);
      expect(j0.currentPosition).toBe(44);
      r.dispose(); cleanup.splice(cleanup.indexOf(r.dispose), 1); resetSlotAuthority();
    }
  });
});

// ── K3: moveTcp ──────────────────────────────────────────────────────────────────────────────────────────────────────
describe('K3: ik.robot.moveTcp takes part in the lifecycle', () => {
  it('moveTcp, then the follower update: the pose stays (hold until the next accepted write)', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    expect(j0.currentPosition).toBe(SET);
    expect(moveTcp(r.robot, { deltaJson: '{"position":[0,0,0]}' })).toMatchObject({ applied: true });
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    r.tick(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    expect(f.handoverHold).toBe(true);
    r.signalStore.set('J0Set', SET); r.tick();
    expect(j0.currentPosition).toBe(SET);
  });

  it('a refused moveTcp moves nothing and leaves no hold', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    j0.UseLimits = true; j0.LowerLimit = 10; j0.UpperLimit = 30;
    expect(moveTcp(r.robot, { deltaJson: '{"position":[0,0,0]}' })).toMatchObject({ applied: false });
    r.tick();
    expect(f.handoverHold).toBe(false);
    r.signalStore.set('J0Set', 25); r.tick();
    expect(j0.currentPosition).toBe(25);
  });
});

describe('C1/K3: the point editor session', () => {
  it('a posing point editor owns the axes (follower out); deselecting hands over with a hold at the actual pose', () => {
    const r = rig(), j0 = r.drives[0];
    const f = r.follow(j0, 'J0Set', SET); r.tick();
    r.select(r.registry.getPathForNode(r.targets[0].node)!);
    expect(j0.robotMotion?.owners.size).toBe(1);
    r.signalStore.set('J0Set', 33); r.tick();
    // The editor poses the real robot (here onto the selected point); the follower writes neither 33 nor its old value.
    const posed = j0.currentPosition;
    expect(posed).not.toBe(33);
    r.select();
    expect(j0.robotMotion!.owners.size).toBe(0);
    r.tick();
    expect(f.handoverHold).toBe(true);
    expect(j0.currentPosition).toBe(posed);
    r.signalStore.set('J0Set', 33); r.tick();
    expect(j0.currentPosition).toBe(33);
  });

  it('fix round 3: RobotIK.Axis edited while the point editor owns the axes - deselect releases exactly the acquired drives', () => {
    const r = rig(), j5 = r.drives[5];
    const f = r.follow(j5, 'J5Set', SET); r.tick();
    r.select(r.registry.getPathForNode(r.targets[0].node)!);
    expect(j5.robotMotion?.owners.size).toBe(1);
    // Edit the axis membership: the gripper replaces J5 (the robot's CURRENT drives no longer contain J5).
    const ref = (node: Object3D) => ({ type: 'ComponentReference', componentType: 'Drive', address: r.registry.getAddressForNode(node)! });
    r.robot.node.userData.realvirtual.RobotIK.Axis = [...r.drives.slice(0, 5), r.gripper].map(d => ref(d.node));
    r.robot.reapplyConfig(); invalidateRobotAuthority(r.robot);
    expect(r.robot.getAxisDrives()).not.toContain(j5);
    r.select();
    // No owner is left on the old axis: its follower runs again (a hold of the posed pose, then the next write).
    expect(j5.robotMotion!.owners.size).toBe(0);
    expect(r.gripper.robotMotion?.owners.size ?? 0).toBe(0);
    r.tick();
    r.signalStore.set('J5Set', 27); r.tick();
    expect(j5.currentPosition).toBe(27);
    expect(f.handoverHold).toBe(false);
  });

  it('a blocked point editor that only shows the ghost is NOT an owner: the follower keeps following', async () => {
    const { pointEditorDocument } = await import('../src/core/engine/rv-robot-point-editor');
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    pointEditorDocument.refusal = () => 'This workspace holds shared content and is not saved back';
    r.select(r.registry.getPathForNode(r.targets[0].node)!);
    expect(j0.robotMotion?.owners.size ?? 0).toBe(0);
    r.signalStore.set('J0Set', 33); r.tick();
    expect(j0.currentPosition).toBe(33);
  });
});

// ── C4: warning ──────────────────────────────────────────────────────────────────────────────────────────────────────
describe('C4: robot-follower-handover warning', () => {
  const warnings = () => getProblems().filter(p => p.code === 'robot-follower-handover');

  it('only warns about unresolved followers and clears the warning when unbound', () => {
    const r = rig();
    const node = new Object3D(); node.name = 'Unresolved'; r.drives[2].node.add(node);
    const path = NodeRegistry.computeNodePath(node); r.registry.registerNode(path, node);
    const orphan = new RVDriveFollowPosition(node); orphan.Position = 'Signals/Orphan';
    r.registry.register('Drive_FollowPosition', path, orphan);
    r.follow(r.drives[0], 'J0Set', SET);
    warnRobotPositionFollowers(r.registry, r.robot);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].detail).toContain("'Unresolved'");
    expect(warnings()[0].detail).not.toContain("'J0'");
    orphan.Position = null;
    warnRobotPositionFollowers(r.registry, r.robot);
    expect(warnings()).toHaveLength(0);
  });

  it('K2: a gripper follower under a joint is no robot axis and never warned', () => {
    const r = rig();
    r.follow(r.gripper, 'GripSet', 4);
    warnRobotPositionFollowers(r.registry, r.robot);
    expect(warnings()).toHaveLength(0);
  });
});

// ── gap items of test list 9.2c ──────────────────────────────────────────────────────────────────────────────────────
describe('9.2c gap items', () => {
  it('two robots: a path on one suspends only its own followers', () => {
    const a = rig(), b = rig();
    a.follow(a.drives[0], 'J0Set', SET); b.follow(b.drives[0], 'J0Set', SET);
    a.tick(); b.tick();
    a.path.startPath();
    for (let i = 0; i < 3; i++) { a.tick(); b.tick(); }
    expect(a.drives[0].currentPosition).toBeLessThan(SET);
    expect(b.drives[0].robotMotion).toBeNull();
    b.signalStore.set('J0Set', 33); b.tick();
    expect(b.drives[0].currentPosition).toBe(33);
  });

  it('fix round 2 #6: the PRE takeover pass checks authority once per active path, never on an idle tick (counter)', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    // Idle: no active path, no manual session - no authority check in the PRE pass.
    let checks = robotAuthorityWork.checks;
    for (let i = 0; i < 5; i++) r.tick();
    expect(robotAuthorityWork.checks - checks).toBe(0);
    // One active path on a six-axis robot: exactly one check per pass, not one per axis.
    r.path.startPath(); r.tick();
    expect(r.path.PathIsActive).toBe(true);
    checks = robotAuthorityWork.checks;
    for (let i = 0; i < 5; i++) r.tick();
    expect(robotAuthorityWork.checks - checks).toBe(5);
  });

  it('the drive mapping is built once, not traversed per tick (counter); a running motion is freed on model clear', () => {
    const r = rig(), j0 = r.drives[0];
    r.follow(j0, 'J0Set', SET); r.tick();
    r.path.startPath(); r.tick();
    const rigs = robotAuthorityWork.rigs;
    for (let i = 0; i < 50; i++) r.tick();
    expect(robotAuthorityWork.rigs).toBe(rigs);
    r.path.cancel();
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
    expect(j0.robotMotion!.owners.size).toBe(1);
    r.clear();
    expect(robotManualMotionOf(r.robot)).toBeNull();
    for (const d of r.drives) expect(d.robotMotion!.owners.size).toBe(0);
  });
});
