// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2404 Phase 2c, stage 1 - R2-2 (DES epoch restore, K7). The follower's handover state travels in des.drives
 * WITHOUT an absolute epoch (pending release / holding / write baseline); the authoritative counter on the drive is
 * never restored, the follower is rebased onto it, so intervening IK cycles and fresh owners cannot invent or lose
 * a handover. Ticks are the production order with real RVDrive.update() calls.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { robotHandoverRig, TARGET_AXES, HANDOVER_DT, type RobotHandoverRig } from '../helpers/robot-handover-rig';
import { driveParticipant } from '../../src/plugins/des/rv-des-drive-participant';
import { ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED } from '../../src/plugins/des/rv-des-drive-state';
import { toSnapshotData } from '../../src/plugins/des/rv-snapshot-contract';
import type { SnapshotJson } from '../../src/core/sdk/rv-snapshot-contract-types';
import { beginRobotManualMotion, robotManualMotionOf, stopRobotManualMotion } from '../../src/core/engine/rv-robot-manual-motion';
import { axesOf, axisOwner, claimAxes, releaseAllAxes, releaseAxes } from '../../src/core/engine/rv-axis-ownership';
import type { RVDrive } from '../../src/core/engine/rv-drive';
import { cycleRunnerFixture } from './cycle-runner-fixture';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';
import { reconcilePathMotion } from '../../src/core/engine/rv-robot-motion-epoch';
import { resetSlotAuthority } from '../../src/core/engine/rv-slot-authority';
import { robotTools } from '../../src/core/engine/rv-robot-tools-port';
import { getProblems, resetProblemsForTests } from '../../src/core/hmi/problems-store';
import type { RVDriveFollowPosition } from '../../src/core/engine/rv-drive-follow-position';

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off());
  releaseAllAxes(); resetSlotAuthority(); vi.restoreAllMocks();
});
const SET = 20;

function world() {
  const r = robotHandoverRig(); cleanup.push(r.dispose);
  const follower = r.follow(r.drives[0], 'J0Set', SET);
  r.tick();
  const p = driveParticipant(new Map(r.allDrives.map(d => [`#${d.node.name}`, d] as const)));
  return { r, j0: r.drives[0], follower, p };
}
type World = ReturnType<typeof world>;
function capture(w: World): SnapshotJson {
  return JSON.parse(JSON.stringify(toSnapshotData(w.p.capture(), { participant: w.p.key, ...w.p.schema }))) as SnapshotJson;
}
function restore(w: World, saved: SnapshotJson): void {
  expect(w.p.validate(saved)).toEqual([]);
  w.p.commit(w.p.prepare(saved));
  w.p.apply();
}
function followerState(saved: SnapshotJson): Record<string, unknown> {
  const drives = JSON.parse(JSON.stringify(saved)) as Array<{ id: string; behaviors: Array<{ type: string; state: Record<string, unknown> }> }>;
  return drives.find(d => d.id === '#J0')!.behaviors.find(b => b.type === 'Drive_FollowPosition')!.state;
}
const handover = (f: RVDriveFollowPosition) => ({ pending: f.handoverPending, hold: f.handoverHold });
/** One complete IK handover cycle, ending held at the target pose. */
function ikCycle(r: RobotHandoverRig): void { r.path.startPath(); r.runPath(); r.tick(); }
/** Only the production drive loop (real RVDrive.update()); no IK path replay, no editor plugin tick. */
function driveTick(r: RobotHandoverRig): void { for (const d of r.allDrives) d.update(HANDOVER_DT); }

describe('R2-2 DES restore keeps the handover state coherent with the live epoch', () => {
  it('restore after intervening IK cycles, from the following state: no invented handover', () => {
    const w = world(), { r, j0, follower } = w;
    ikCycle(r); r.signalStore.set('J0Set', SET); r.tick();
    expect(j0.currentPosition).toBe(SET); expect(handover(follower)).toEqual({ pending: false, hold: false });
    const following = capture(w);
    expect(followerState(following)).toMatchObject({ handoverPending: false, handoverHold: false });
    ikCycle(r); ikCycle(r);
    // The last cycle is stopped between two ticks: its release is not yet seen by the follower.
    r.path.startPath(); r.tick(); r.tick(); r.path.cancel();
    restore(w, following);
    expect(j0.currentPosition).toBe(SET);
    r.tick();
    expect(handover(follower)).toEqual({ pending: false, hold: false });
    expect(j0.currentPosition).toBe(SET);
    r.signalStore.set('J0Set', 7); r.tick(); expect(j0.currentPosition).toBe(7);
  });

  it('restore from the held state, after intervening cycles: the hold survives the rebase and resumes on a write', () => {
    const w = world(), { r, j0, follower } = w;
    ikCycle(r);
    expect(j0.currentPosition).toBe(TARGET_AXES[0]); expect(follower.handoverHold).toBe(true);
    const held = capture(w);
    expect(followerState(held)).toMatchObject({ handoverPending: false, handoverHold: true, holdPosition: TARGET_AXES[0] });
    r.signalStore.set('J0Set', SET); r.tick(); expect(j0.currentPosition).toBe(SET);
    ikCycle(r); r.signalStore.set('J0Set', SET); r.tick();
    restore(w, held);
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    r.tick(); r.tick();
    expect(j0.currentPosition).toBe(TARGET_AXES[0]);
    // A write stamped in the live run before the restore must not count; the next accepted write does.
    r.signalStore.set('J0Set', SET); r.tick(); expect(j0.currentPosition).toBe(SET);
  });

  it('restore a release the follower has not consumed yet: the restored run holds like the uninterrupted one', () => {
    const w = world(), { r, j0 } = w;
    r.path.startPath(); for (let i = 0; i < 3; i++) r.tick();
    r.path.cancel();
    const pose = j0.currentPosition;
    expect(pose).not.toBe(SET);
    const pending = capture(w);
    expect(followerState(pending)).toMatchObject({ handoverPending: true, handoverHold: false });
    r.tick(); expect(j0.currentPosition).toBe(pose);
    r.signalStore.set('J0Set', SET); r.tick(); expect(j0.currentPosition).toBe(SET);
    ikCycle(r);
    restore(w, pending);
    expect(j0.currentPosition).toBe(pose);
    r.tick(); r.tick();
    expect(j0.currentPosition).toBe(pose);
    r.signalStore.set('J0Set', SET); r.tick(); expect(j0.currentPosition).toBe(SET);
  });

  it.each(['held', 'pending'] as const)('restore the %s state into fresh owners (no robot motion ever ran there)', kind => {
    const a = world();
    if (kind === 'held') ikCycle(a.r);
    else { a.r.path.startPath(); for (let i = 0; i < 3; i++) a.r.tick(); a.r.path.cancel(); }
    const pose = a.j0.currentPosition, saved = capture(a);
    const b = world();
    expect(b.j0.robotMotion).toBeNull(); expect(b.j0.currentPosition).toBe(SET);
    restore(b, saved);
    expect(b.j0.currentPosition).toBe(pose);
    b.r.tick(); b.r.tick();
    expect(b.j0.currentPosition).toBe(pose);
    expect(b.follower.handoverHold).toBe(true);
    b.r.signalStore.set('J0Set', SET); b.r.tick(); expect(b.j0.currentPosition).toBe(SET);
  });

  it('restore the following state into fresh owners stays following', () => {
    const a = world(), saved = capture(a);
    const b = world();
    ikCycle(b.r);
    restore(b, saved);
    b.r.tick();
    expect(handover(b.follower)).toEqual({ pending: false, hold: false });
    expect(b.j0.currentPosition).toBe(SET);
  });

  it('a snapshot during active editor ownership is refused by name; IK path ownership is not editor ownership', () => {
    const w = world(), { r } = w;
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
    expect(() => w.p.capture()).toThrow(ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED);
    try { w.p.capture(); } catch (error) { expect((error as { code?: string }).code).toBe(ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED); }
    stopRobotManualMotion(r.robot);
    expect(() => w.p.capture()).not.toThrow();
    r.path.startPath(); r.tick();
    expect(() => w.p.capture()).not.toThrow();
    r.path.cancel();
  });

  it('a restore that changes an IK path owner directly (core.ik) is reconciled as retirement, not as a handover', () => {
    const w = world(), { r, j0, follower } = w;
    r.path.startPath(); r.tick();
    expect(j0.robotMotion!.owners.size).toBe(1);
    // core.ik commit writes PathIsActive directly, then reconciles the motion record.
    (r.path as unknown as { PathIsActive: boolean }).PathIsActive = false;
    reconcilePathMotion(r.path, r.drives);
    expect(j0.robotMotion!.owners.size).toBe(0);
    r.tick();
    expect(handover(follower)).toEqual({ pending: false, hold: false });
    expect(j0.currentPosition).toBe(SET);
    (r.path as unknown as { PathIsActive: boolean }).PathIsActive = true;
    reconcilePathMotion(r.path, r.drives);
    expect(j0.robotMotion!.owners.size).toBe(1);
    r.path.cancel(); r.tick();
    expect(follower.handoverHold).toBe(true);
  });

  it('K6 baseline travels with a pending release: a Scale change against it resumes after the restore', () => {
    const a = world();
    a.r.path.startPath(); for (let i = 0; i < 3; i++) a.r.tick();
    a.r.path.cancel();
    const pose = a.j0.currentPosition, saved = capture(a);
    // Same settings: the restored run holds like the uninterrupted one.
    const same = world();
    restore(same, saved); same.r.tick(); same.r.tick();
    expect(same.j0.currentPosition).toBe(pose);
    // Scale differs from the release baseline: resume, no hold.
    const changed = world();
    changed.follower.Scale = 2;
    restore(changed, saved); changed.r.tick();
    expect(changed.follower.handoverHold).toBe(false);
    expect(changed.j0.currentPosition).toBe(SET * 2);
  });

  it('hold -> Jog -> Stop captured before the next update: a changed Scale resumes, the same Scale holds the jogged pose', () => {
    const a = world(), { r, j0, follower } = a;
    ikCycle(r);
    expect(follower.handoverHold).toBe(true);
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
    for (let i = 0; i < 2; i++) {
      for (const d of r.drives) { d.positionOverwrite = true; d.currentPosition += 2; d.applyToNode(); }
      driveTick(r);
    }
    const jogged = j0.currentPosition;
    expect(jogged).toBe(TARGET_AXES[0] + 4);
    stopRobotManualMotion(r.robot);
    const saved = capture(a);
    // The old hold (never consumed under the overwrite) travels together with the unconsumed release.
    expect(followerState(saved)).toMatchObject({ handoverHold: true, handoverPending: true, holdPosition: TARGET_AXES[0] });
    const changed = world();
    changed.follower.Scale = 2;
    restore(changed, saved); driveTick(changed.r);
    expect(changed.j0.currentPosition).toBe(SET * 2);
    expect(changed.follower.handoverHold).toBe(false);
    const same = world();
    restore(same, saved); driveTick(same.r); driveTick(same.r);
    expect(same.j0.currentPosition).toBe(jogged);
    expect(same.follower.holdPosition).toBe(jogged);
  });
});

describe('Codex stage-1 r2 #2: ONE editor-motion entry gate over all topology-host drives, runner without core', () => {
  const MODES = ['restoreFull', 'restoreJson', 'capture'] as const;
  it.each(MODES)('%s: a Jog on an uncollected host axis is refused by name, nothing changes, accepted after Stop', mode => {
    const f = cycleRunnerFixture({ core: false });
    const r = robotHandoverRig({ signalStore: f.signalStore }); cleanup.push(r.dispose);
    const j0 = r.drives[0];
    f.host.drives = r.allDrives;
    f.start();
    r.tick();
    expect(f.core).toBeUndefined();
    const saved = f.runner.fullSnapshot();
    const REST_KEYS = ['currentPosition', 'targetPosition', 'currentSpeed', 'jogForward', 'jogBackward', 'positionOverwrite'] as const;
    const atRest = r.drives.map(d => Object.fromEntries(REST_KEYS.map(k => [k, d[k]])));
    const run = () => mode === 'restoreFull' ? f.runner.restoreFull(saved)
      : mode === 'restoreJson' ? f.runner.restoreJson(JSON.stringify(saved)) : void f.runner.fullSnapshot();
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
    for (const d of r.drives) { d.currentPosition += 3; d.applyToNode(); }
    // A grip transport that appeared after start: the old check synchronised (created) the grip owner first.
    (f.host as { transportManager: unknown }).transportManager = { grips: [{}], zones: new Set() };
    const runner = f.runner as unknown as { gripSnapshot: unknown; ikSnapshot: unknown; offGripBlocker: unknown };
    const live = () => ({ pose: r.drives.map(d => d.currentPosition), owner: axisOwner(j0), overwrite: j0.positionOverwrite,
      epoch: j0.robotMotion!.epoch, owners: j0.robotMotion!.owners.size, claimed: r.drives.map(d => axisOwner(d) !== null),
      session: robotManualMotionOf(r.robot) !== null,
      grip: runner.gripSnapshot, gripBlocker: runner.offGripBlocker, ik: runner.ikSnapshot });
    const before = live();
    expect(before.session).toBe(true); expect(before.owner).not.toBeNull(); expect(before.grip ?? null).toBeNull();
    expect(run).toThrow(ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED);
    expect(live()).toEqual(before);
    (f.host as { transportManager: unknown }).transportManager = null;
    stopRobotManualMotion(r.robot);
    // Back at the rest state the snapshot was taken in: an uncollected host axis must rest to be capturable.
    r.drives.forEach((d, i) => { Object.assign(d, atRest[i]); d.applyToNode(); });
    expect(run).not.toThrow();
  });
});

/** A viewer where component:RobotIK never activated: neither the RobotIK tools port nor the handover seam. */
function withoutRobotTools(): void {
  const current = robotTools.current, seam = robotTools.handover;
  robotTools.current = undefined; robotTools.handover = undefined;
  cleanup.push(() => { robotTools.current = current; robotTools.handover = seam; });
}

describe('Codex stage-1 r2 #3: restored handover state works without the RobotIK feature', () => {
  it.each(['held', 'pending'] as const)('a %s follower restored with no robot-tools port holds, then resumes on a write', kind => {
    const a = world();
    if (kind === 'held') ikCycle(a.r);
    else { a.r.path.startPath(); for (let i = 0; i < 3; i++) a.r.tick(); a.r.path.cancel(); }
    const pose = a.j0.currentPosition, saved = capture(a);
    expect(pose).not.toBe(SET);
    expect(followerState(saved)).toMatchObject(kind === 'held'
      ? { handoverHold: true, handoverPending: false } : { handoverPending: true });
    const b = world();
    withoutRobotTools();
    restore(b, saved);
    expect(robotTools.current).toBeUndefined();
    expect(b.j0.currentPosition).toBe(pose);
    driveTick(b.r); driveTick(b.r);
    expect(b.j0.currentPosition).toBe(pose);
    expect(handover(b.follower)).toEqual({ pending: false, hold: true });
    b.r.signalStore.set('J0Set', SET); driveTick(b.r);
    expect(b.j0.currentPosition).toBe(SET);
    expect(b.follower.handoverHold).toBe(false);
  });

  it('a held follower restored with no robot-tools port resumes on a Scale change and on Enable false -> true', () => {
    const a = world(); ikCycle(a.r);
    const saved = capture(a);
    const b = world(); withoutRobotTools();
    restore(b, saved); driveTick(b.r);
    expect(b.j0.currentPosition).toBe(TARGET_AXES[0]);
    b.follower.Scale = 3; driveTick(b.r);
    expect(b.j0.currentPosition).toBe(SET * 3);
    expect(b.follower.handoverHold).toBe(false);
    const c = world(); withoutRobotTools();
    restore(c, saved); c.follower.commandEnable(false);
    driveTick(c.r); expect(c.follower.handoverHold).toBe(true);
    c.follower.commandEnable(true); driveTick(c.r);
    expect(c.follower.handoverHold).toBe(false);
    expect(c.j0.currentPosition).toBe(SET);
  });
});

/** The real DESRunner (cycle fixture, core drive loop) around the synthetic robot: restoreFull end to end. */
function runnerWorld() {
  const f = cycleRunnerFixture({ cycleTime: .01 });
  const r = robotHandoverRig({ signalStore: f.signalStore }); cleanup.push(r.dispose);
  const follower = r.follow(r.drives[0], 'J0Set', SET);
  f.host.drives = r.allDrives;
  f.runner.simEvents.registerCycleParticipant('test.clock', 0, { step() {}, alive: () => true });
  f.runner.setRngVersion(1); f.runner.setMasterSeed(731);
  f.start();
  const step = () => f.runner.step();
  step();
  return { f, r, j0: r.drives[0], follower, step };
}
type FollowerRecord = { id: string; behaviors: Array<{ type: string; state: Record<string, unknown> }> }[];
function followerRecord(saved: DESSnapshotV4): { version: number; state: Record<string, unknown> } {
  const part = saved.parts.find(p => p.key === 'des.drives')!;
  const state = (part.state as unknown as FollowerRecord).find(d => d.id === '#J0')!
    .behaviors.find(b => b.type === 'Drive_FollowPosition')!.state;
  return { version: part.version, state };
}
const PRE_CHANGE_FOLLOWER_KEYS = ['directPosition', 'enabled', 'holdPosition', 'resumeOnLocalWrite', 'wasLive'];

describe('fix round 3: the refusal while the point editor poses is visible by name', () => {
  it('capture and restore name the posing point editor in the error and in the Problems entry', () => {
    const w = runnerWorld(), { f, r } = w;
    const saved = f.runner.fullSnapshot();
    r.select(r.registry.getPathForNode(r.targets[0].node)!);
    expect(r.drives[0].robotMotion?.owners.size).toBe(1);
    for (const run of [() => f.runner.fullSnapshot(), () => f.runner.restoreFull(saved)]) {
      resetProblemsForTests();
      expect(run).toThrow(/ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED: .*Point editor 'Robot'/);
      const problem = getProblems().find(p => p.code === 'des-snapshot-unsupported-component');
      expect(problem?.detail).toMatch(/ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED: .*Point editor 'Robot'/);
    }
    r.select();
    expect(() => f.runner.restoreFull(saved)).not.toThrow();
  });
});

describe('R2-2 through the real DESRunner.restoreFull()', () => {
  it('a restore during an editor motion is refused by name before any mutation; after Stop it applies the saved setpoint with no invented hold', () => {
    const w = runnerWorld(), { f, r, j0, follower } = w;
    expect(j0.currentPosition).toBe(SET);
    // An accepted setpoint the drive has not applied yet: it must survive the restore and win the first update.
    r.signalStore.set('J0Set', 35);
    const saved = f.runner.fullSnapshot();
    expect(j0.currentPosition).toBe(SET);
    expect(beginRobotManualMotion(r.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
    for (const d of r.drives) d.currentPosition += 3;
    r.signalStore.set('J0Set', 50);
    const live = () => ({ pose: r.drives.map(d => d.currentPosition), owner: axisOwner(j0), overwrite: j0.positionOverwrite,
      signal: r.signalStore.getFloat('J0Set'), epoch: j0.robotMotion!.epoch, owners: j0.robotMotion!.owners.size,
      session: robotManualMotionOf(r.robot) !== null, hold: follower.handoverHold, pending: follower.handoverPending });
    const before = live();
    expect(before.owner).not.toBeNull(); expect(before.session).toBe(true);
    expect(() => f.runner.restoreFull(saved)).toThrow(ROBOT_EDITOR_MOTION_SNAPSHOT_UNSUPPORTED);
    expect(live()).toEqual(before);
    stopRobotManualMotion(r.robot);
    f.runner.restoreFull(saved);
    expect(j0.currentPosition).toBe(SET);
    expect(r.signalStore.getFloat('J0Set')).toBe(35);
    w.step();
    expect(j0.currentPosition).toBe(35);
    expect(handover(follower)).toEqual({ pending: false, hold: false });
  });

  it.each(['restoreFull', 'restoreJson'] as const)(
    '%s in viewer A leaves an editor Jog in viewer B untouched (claims, session, overwrite, epoch) and still applies A', mode => {
      const a = runnerWorld();
      a.r.signalStore.set('J0Set', 35);
      const saved = a.f.runner.fullSnapshot();
      a.step();
      expect(a.j0.currentPosition).toBe(35);
      // Viewer B: own registry, own signal store, its own follower; a Jog session owns its robot.
      const b = robotHandoverRig(); cleanup.push(b.dispose);
      const fb = b.follow(b.drives[0], 'J0Set', SET); b.tick();
      expect(b.registry).not.toBe(a.r.registry);
      expect(beginRobotManualMotion(b.robot, { kind: 'Jog', present: () => true, step: () => false })).toBeUndefined();
      const bState = () => ({ owners: b.drives.map(d => axisOwner(d)), overwrite: b.drives.map(d => d.positionOverwrite),
        session: robotManualMotionOf(b.robot) !== null, epoch: b.drives.map(d => d.robotMotion?.epoch),
        motionOwners: b.drives.map(d => d.robotMotion?.owners.size), hold: fb.handoverHold, pending: fb.handoverPending });
      const before = bState();
      expect(before.session).toBe(true);
      expect(before.owners.every(o => o !== null)).toBe(true);
      expect(before.overwrite.every(Boolean)).toBe(true);
      if (mode === 'restoreFull') a.f.runner.restoreFull(saved); else a.f.runner.restoreJson(JSON.stringify(saved));
      expect(bState()).toEqual(before);
      // A's restore applied: the saved, not yet applied setpoint wins A's first update.
      expect(a.j0.currentPosition).toBe(SET);
      expect(a.r.signalStore.getFloat('J0Set')).toBe(35);
      a.step();
      expect(a.j0.currentPosition).toBe(35);
      expect(handover(a.follower)).toEqual({ pending: false, hold: false });
      // B's session still runs and hands over normally when stopped.
      stopRobotManualMotion(b.robot);
      b.tick();
      expect(fb.handoverHold).toBe(true);
    });

  it.each(['restoreFull', 'restoreJson', 'capture'] as const)(
    '%s in viewer A is refused by name while one owner holds axes of A AND of viewer B; accepted once it released', mode => {
      const a = runnerWorld();
      a.r.signalStore.set('J0Set', 35);
      const saved = a.f.runner.fullSnapshot();
      a.step();
      const b = robotHandoverRig(); cleanup.push(b.dispose);
      expect(b.registry).not.toBe(a.r.registry);
      // A non-editor owner (passes the editor gate) claiming an axis in each viewer.
      const shared = { name: 'SharedCell' };
      claimAxes([a.r.gripper, b.drives[5]], shared);
      const run = () => mode === 'restoreFull' ? a.f.runner.restoreFull(saved)
        : mode === 'restoreJson' ? a.f.runner.restoreJson(JSON.stringify(saved)) : void a.f.runner.fullSnapshot();
      const state = () => ({
        a: { owners: a.r.allDrives.map(d => axisOwner(d)), overwrite: a.r.allDrives.map(d => d.positionOverwrite),
          pose: a.r.allDrives.map(d => d.currentPosition), signal: a.r.signalStore.getFloat('J0Set') },
        b: { owners: b.allDrives.map(d => axisOwner(d)), overwrite: b.allDrives.map(d => d.positionOverwrite),
          pose: b.allDrives.map(d => d.currentPosition), epoch: b.allDrives.map(d => d.robotMotion?.epoch) } });
      const before = state();
      expect(before.b.owners[5]).toBe(shared); expect(before.b.overwrite[5]).toBe(true);
      expect(run).toThrow(/SharedCell/);
      expect(state()).toEqual(before);
      releaseAxes(shared);
      expect(run).not.toThrow();
      if (mode !== 'capture') {
        expect(a.j0.currentPosition).toBe(SET);
        a.step();
        expect(a.j0.currentPosition).toBe(35);
      }
    });

  it('axesOf(owner) is read-only at runtime: mutating its result never changes a claim', () => {
    const r = robotHandoverRig(); cleanup.push(r.dispose);
    const owner = { name: 'ReadOnlyProbe' };
    expect(axesOf(owner)).toBeUndefined();
    claimAxes([r.drives[0], r.drives[1]], owner);
    const view = axesOf(owner) as Set<RVDrive>;
    expect([...view]).toEqual([r.drives[0], r.drives[1]]);
    view.delete(r.drives[0]); view.add(r.drives[2]); view.clear();
    expect([...axesOf(owner)!]).toEqual([r.drives[0], r.drives[1]]);
    expect(axisOwner(r.drives[0])).toBe(owner); expect(axisOwner(r.drives[2])).toBeNull();
    releaseAxes(owner);
    expect(axesOf(owner)).toBeUndefined();
    expect(r.drives.map(d => d.positionOverwrite)).toEqual(r.drives.map(() => false));
  });

  it.each([false, true])('migrates v2 followers without handover fields (direct history present=%s)', history => {
    const w = runnerWorld(), { f, j0 } = w;
    const legacy = f.runner.fullSnapshot();
    const record = followerRecord(legacy);
    expect(record.version).toBe(2);
    const handoverKeys = ['handoverHold', 'handoverOffset', 'handoverPending', 'handoverScale'];
    expect(Object.keys(record.state).sort()).toEqual([...PRE_CHANGE_FOLLOWER_KEYS, 'hasDirectCommand', ...handoverKeys].sort());
    for (const key of handoverKeys) delete record.state[key];
    if (history) record.state.hasDirectCommand = true;
    else delete record.state.hasDirectCommand;
    w.step();
    f.runner.restoreFull(legacy);
    w.step();
    expect(j0.currentPosition).toBe(SET);
    expect(handover(w.follower)).toEqual({ pending: false, hold: false });
    const extended = followerRecord(f.runner.fullSnapshot());
    expect(extended.version).toBe(2);
    expect(extended.state.hasDirectCommand).toBe(history);
    expect(Object.keys(extended.state).sort()).toEqual([...PRE_CHANGE_FOLLOWER_KEYS, 'hasDirectCommand', ...handoverKeys].sort());
  });
});
