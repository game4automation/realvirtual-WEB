// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { axisOwnerLabel, claimAxes, releaseAxes, releaseAllAxes, subscribeAxisOwnership } from '../src/core/engine/rv-axis-ownership';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { beginRobotManualMotion, stopAllRobotManualMotions } from '../src/core/engine/rv-robot-manual-motion';
import { motionAuthorityOf } from '../src/core/engine/rv-robot-motion-authority';
import { editorOwnerOf, pointEditorDocument, pointEditorSelection, releasePointEditor, robotMotionRefusal } from '../src/core/engine/rv-robot-point-editor';
import { axisOwner } from '../src/core/engine/rv-axis-ownership';
import type { SelectionSnapshot } from '../src/core/engine/rv-selection-manager';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { teachRefusal } from '../src/core/hmi/robot-teach';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { buildRig, SIX, RAIL, type Rig } from './helpers/external-axis-rig';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { eagerGraphPaths } from './helpers/static-import-graph';
import { PROBLEM_CODE_CLASSIFICATION } from './helpers/problem-code-classification';
import { loadPauseReporter, pauseReportLoad } from './helpers/ik-path-pause-report-gate';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';

// Hoisted target resolves to the same module as rv-ik-path's relative import.
// The real reporter runs in every test; only the race test holds its calls
// (spy on the single real module instance, see the gate helper).
beforeAll(async () => { await loadPauseReporter(); });
const fixtures: Rig[] = [];
const previousGroup = robotTools.group;
const warning = () => getProblems().filter(problem => problem.code === 'ikpath-paused-by-claim');
function rig(withRail = false) {
  const h = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 0 }], withRail);
  fixtures.push(h);
  return h;
}

function startRequest(h: Rig, kind: 'StartPath' | 'SignalStart') {
  if (kind === 'StartPath') return (value: boolean) => { h.path.StartPath = value; };
  const store = h.context.signalStore;
  store.register('follower-start', 'follower-start', false, 'PLCOutputBool');
  h.path.SignalStart = 'follower-start';
  h.path.node.userData.realvirtual.IKPath.SignalStart = 'follower-start';
  h.path.reapplyConfig('SignalStart');
  const writer = createSignalWriter(store, 'test:claim-start:plc', 'interface');
  return (value: boolean) => { writer.set('follower-start', value); };
}
beforeEach(() => { pauseReportLoad.reset(); });

afterEach(async () => {
  pauseReportLoad.release();
  robotTools.group = previousGroup;
  stopAllRobotManualMotions();
  fixtures.splice(0).reverse().forEach(h => { const robot = h.registry.getAll<{ dispose(): void }>('RobotIK')[0]?.instance; h.path.dispose(); robot?.dispose(); });
  releaseAllAxes();
  await vi.dynamicImportSettled();
  resetExternalAxisLinks(); resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks();
});

describe('visible IKPath axis-claim pause', () => {
  it.each([1, 2])('reconciles resume and teardown before the lazy reporter finishes loading (gate %s)', async () => {
    pauseReportLoad.reset(true);
    expect(pauseReportLoad.started).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const paths = [];
    for (const claimFirst of [false, true]) {
      for (const action of ['resume', 'reset', 'cancel', 'dispose'] as const) {
        const h = rig(), owner = { label: `Station ${action}` };
        if (claimFirst) claimAxes(h.joints, owner);
        h.path.startPath();
        if (!claimFirst) claimAxes(h.joints, owner);
        expect(h.path.claimPaused).toBe(true);
        if (action === 'resume') releaseAxes(owner);
        else h.path[action]();
        expect(h.path.claimPaused).toBe(false);
        paths.push(h.path);
      }
    }
    // A surviving pause must use the current owners, including releases that
    // happened before the lazy reporter could subscribe to claim changes.
    const h = rig(), a = { label: 'Old station' }, b = { label: 'Current station' };
    h.path.startPath();
    claimAxes([h.joints[0]], a); claimAxes([h.joints[1]], b); releaseAxes(a);
    await vi.waitFor(() => expect(pauseReportLoad.started).toBe(true));
    expect(warning()).toEqual([]);
    pauseReportLoad.release();
    await vi.dynamicImportSettled();
    expect(paths.every(path => path.pausedBy === null)).toBe(true);
    expect(warning()).toHaveLength(1);
    expect(warning()[0].detail).toContain(b.label);
    expect(warning()[0].detail).not.toContain(a.label);
    expect(warn).toHaveBeenCalledTimes(1);
    releaseAxes(b);
    await vi.dynamicImportSettled();
    expect(warning()).toEqual([]);
  });

  it.each(['Program', 'Sample'] as const)('reports and clears the owner on a running %s path', async role => {
    const h = rig(); h.path.Role = role; h.path.startPath(); h.tick(0.01);
    expect(h.path.PathIsActive).toBe(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const owner = { type: 'MotionGroup', name: 'wrong fallback', label: 'MotionGroup Cell, axis J1 (runtime)' };
    claimAxes(h.joints, owner);
    await vi.dynamicImportSettled();
    const text = h.path.pausedBy;
    expect(text).toContain(axisOwnerLabel(h.joints[0]));
    expect(text).toContain('continues at MC_GroupDisable or stop');
    expect(text).not.toContain('wrong fallback');
    expect(warning()).toHaveLength(1);
    expect(warning()[0]).toMatchObject({ severity: 'warning', detail: text, componentType: 'IKPath' });
    expect(h.path.getLiveState()).toMatchObject({ OwnershipPaused: true, pausedBy: text });
    const position = h.joints[0].currentPosition;
    for (let tick = 0; tick < 10; tick++) h.tick(0.01);
    claimAxes(h.joints, owner);
    await vi.dynamicImportSettled();
    expect(h.joints[0].currentPosition).toBe(position);
    expect(warning()).toHaveLength(1); expect(warn).toHaveBeenCalledTimes(1);
    releaseAxes(owner);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    expect(h.path.getLiveState().OwnershipPaused).toBe(false);
    h.tick(0.01); expect(h.joints[0].currentPosition).toBeGreaterThan(position);
  });

  it('updates the remaining owner instead of clearing a path held by another claim', async () => {
    const h = rig(); h.path.startPath();
    const a = { label: 'Station A' }, b = { label: 'Station B' };
    claimAxes([h.joints[0]], a); claimAxes([h.joints[1]], b);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toContain(a.label); expect(h.path.pausedBy).toContain(b.label);
    const before = h.path.pausedBy;
    expect(() => claimAxes(h.joints, { label: 'Rejected owner' })).toThrow();
    expect(h.path.pausedBy).toBe(before);
    releaseAxes(a);
    expect(h.path.pausedBy).not.toContain(a.label); expect(h.path.pausedBy).toContain(b.label);
    expect(warning()[0].detail).toBe(h.path.pausedBy);
    releaseAxes(b);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
  });

  it.each(['reset', 'cancel', 'dispose'] as const)('retires the warning on %s while an axis is still claimed', async action => {
    const h = rig(); h.path.startPath(); claimAxes(h.joints, { label: 'Station A' });
    await vi.dynamicImportSettled();
    expect(warning()).toHaveLength(1);
    h.path[action]();
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
  });

  it('does not report a paused run for an idle path, including a claim present at binding', async () => {
    const h = rig(); const owner = { label: 'Station A' };
    claimAxes(h.joints, owner);
    const report = await import('../src/core/engine/rv-ik-path-pause-report');
    const update = vi.spyOn(report, 'updatePauseReport');
    // Rebinding to axes already owned invokes the participant pause callback
    // on the model/binding path. It must not import or call the reporter.
    h.path.unbindRobot(h.path.robot!);
    h.path.reapplyConfig('RobotIK');
    await vi.dynamicImportSettled();
    expect(update).not.toHaveBeenCalled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    releaseAxes(owner);
  });

  it('reports when an idle path starts under an existing claim', async () => {
    const h = rig(), owner = { label: 'Station A' };
    claimAxes(h.joints, owner);
    expect(h.path.claimPaused).toBe(false);
    h.path.startPath();
    await vi.dynamicImportSettled();
    expect(h.path.PathIsActive).toBe(false);
    expect(h.path.claimPaused).toBe(true);
    expect(h.path.pausedBy).toContain(owner.label);
    expect(warning()).toHaveLength(1);
    releaseAxes(owner);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull();
    expect(warning()).toEqual([]);
    h.tick(0.01);
    expect(h.path.PathIsActive).toBe(true);
    expect(h.joints[0].currentPosition).toBeGreaterThan(0);
  });

  it.each(['StartPath', 'SignalStart'] as const)('reports a blocked %s request and starts on release while the level remains high', async kind => {
    const h = rig(), request = startRequest(h, kind), owner = { label: 'MotionGroup Cell, axes J1..J6 (runtime)' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    claimAxes(h.joints, owner);
    expect(h.path.claimPaused).toBe(false);
    request(true); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(h.path.PathIsActive).toBe(false);
    expect(h.path.claimPaused).toBe(true);
    expect(h.path.pausedBy).toContain(owner.label);
    expect(h.path.pausedBy).toContain('continues at MC_GroupDisable or stop');
    expect(warning()).toHaveLength(1);
    expect(warning()[0]).toMatchObject({ severity: 'warning', detail: h.path.pausedBy, componentType: 'IKPath' });
    for (let tick = 0; tick < 10; tick++) h.tick(0.01);
    expect(h.joints[0].currentPosition).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    releaseAxes(owner); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(h.path.PathIsActive).toBe(true);
    expect(h.path.claimPaused).toBe(false);
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    expect(h.joints[0].currentPosition).toBeGreaterThan(0);
    expect(h.events.filter(event => event.type === 'started')).toHaveLength(1);
  });

  it.each(['StartPath', 'SignalStart'] as const)('clears a withdrawn %s request while claimed and does not start on release', async kind => {
    const h = rig(), request = startRequest(h, kind), owner = { label: 'Station A' };
    claimAxes(h.joints, owner);
    request(true); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(warning()).toHaveLength(1);
    request(false); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    expect(h.path.claimPaused).toBe(false); expect(h.path.PathIsActive).toBe(false);
    expect(axisOwnerLabel(h.joints[0])).toBe(owner.label);
    releaseAxes(owner); h.tick(0.01);
    expect(h.path.PathIsActive).toBe(false);
    expect(h.events.filter(event => event.type === 'started')).toEqual([]);
    request(true); h.tick(0.01);
    expect(h.path.PathIsActive).toBe(true);
  });

  it.each(['StartPath', 'SignalStart'] as const)('does not retry %s withdrawn between release and the next tick', async kind => {
    const h = rig(), request = startRequest(h, kind), owner = { label: 'Station A' };
    claimAxes(h.joints, owner);
    request(true); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(warning()).toHaveLength(1);
    releaseAxes(owner); request(false); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(h.path.PathIsActive).toBe(false);
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
  });

  it('reports a chained StartNextPath blocked by a claim and retries after release', async () => {
    const first = rig(), next = rig(), owner = { label: 'Next station' };
    first.registry.registerDocument(next.railNode, 'next');
    first.registry.registerNode('Next', next.path.node);
    first.registry.register('IKPath', 'Next', next.path);
    first.path.node.userData.realvirtual.IKPath.StartNextPath = {
      type: 'ComponentReference', address: first.registry.getAddressForNode(next.path.node)!, componentType: 'realvirtual.IKPath',
    };
    first.path.reapplyConfig('StartNextPath');
    claimAxes(next.joints, owner);
    first.path.startPath(); first.run();
    await vi.dynamicImportSettled();
    expect(first.path.PathIsFinished).toBe(true);
    expect(next.path.PathIsActive).toBe(false);
    expect(next.path.claimPaused).toBe(true);
    expect(next.path.pausedBy).toContain(owner.label); expect(warning()).toHaveLength(1);
    releaseAxes(owner); next.tick(0.01);
    await vi.dynamicImportSettled();
    expect(next.path.PathIsActive).toBe(true);
    expect(next.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    expect(next.events.filter(event => event.type === 'started')).toHaveLength(1);
  });

  it('keeps a pending start visible when axes are reclaimed before the retry', async () => {
    const h = rig(), request = startRequest(h, 'SignalStart');
    const a = { label: 'Station A' }, b = { label: 'Station B' };
    claimAxes(h.joints, a); request(true); h.tick(0.01);
    await vi.dynamicImportSettled();
    releaseAxes(a); claimAxes(h.joints, b);
    await vi.dynamicImportSettled();
    expect(h.path.PathIsActive).toBe(false);
    expect(h.path.claimPaused).toBe(true);
    expect(h.path.pausedBy).toContain(b.label);
    expect(h.path.pausedBy).not.toContain(a.label); expect(warning()).toHaveLength(1);
    releaseAxes(b); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(h.path.PathIsActive).toBe(true);
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
  });

  it('clears on cancel and reports again on restart while the claim remains', async () => {
    const h = rig(), owner = { label: 'Station A' };
    h.path.startPath(); claimAxes(h.joints, owner);
    await vi.dynamicImportSettled();
    expect(warning()).toHaveLength(1);
    h.path.cancel();
    expect(h.path.claimPaused).toBe(false);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    expect(axisOwnerLabel(h.joints[0])).toBe(owner.label);
    h.path.startPath();
    await vi.dynamicImportSettled();
    expect(h.path.claimPaused).toBe(true);
    expect(h.path.pausedBy).toContain(owner.label);
    expect(warning()).toHaveLength(1);
  });

  it('reports a coupled activation under an existing claim', async () => {
    installWorkObjectRig();
    try {
      const h = workobjectRig();
      // The coupled authority gate permits its own claim; it still pauses the
      // registered path before activation, which bypasses startPath's replay tail.
      claimAxes(h.joints, h.path);
      expect(h.path.PathIsActive).toBe(false); expect(h.path.claimPaused).toBe(false);
      h.path.startPath();
      expect(h.path.PathIsActive).toBe(true); expect(h.path.claimPaused).toBe(true);
      await vi.dynamicImportSettled();
      expect(h.path.pausedBy).toContain(axisOwnerLabel(h.joints[0]));
      expect(warning()).toHaveLength(1);
      releaseAxes(h.path);
      await vi.dynamicImportSettled();
      expect(h.path.claimPaused).toBe(false);
      expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    } finally {
      disposeWorkObjectRigs();
      await vi.dynamicImportSettled();
    }
  });

  // Real demo (dual-crx-rail-rotate): coupled Ratio follower, SignalStart level high,
  // an ST group claims J1..J6 only (rail unclaimed). Notice while the path WANTS to
  // run; after release it starts/resumes as it would without the claim.
  it.each(['claim in the start tick', 'claim after auto-start'] as const)('reports a coupled level start (%s) and runs after release', async order => {
    installWorkObjectRig();
    try {
      const h = workobjectRig({ rail: true, points: [20, 100] });
      h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 1;
      const owner = { label: 'MotionGroup RobotAcceptance, axis J1, J2, J3, J4, J5, J6 (runtime)' };
      const authorityFault = () => getProblems().filter(p => p.code === 'ikpath-workobject-authority');
      h.set('SignalStart', true);
      if (order === 'claim in the start tick') claimAxes(h.joints, owner);
      h.tick();
      expect(h.path.autoStarted).toBe(true);
      if (order === 'claim after auto-start') {
        h.until(() => h.bool('InSync'), 300); expect(h.bool('InSync')).toBe(true);
        claimAxes(h.joints, owner);
      }
      expect(axisOwnerLabel(h.rail)).toBeNull();
      for (let tick = 0; tick < 5; tick++) h.tick();
      await vi.dynamicImportSettled();
      expect(h.path.claimPaused).toBe(true);
      expect(h.path.pausedBy).toContain(owner.label);
      expect(warning()).toHaveLength(1);
      // A refused start is a pending request, not a fault. A running coupled path
      // keeps the V7 latch (ik-path-workobject-outputs): TrackFault until a Hold edge.
      const running = order === 'claim after auto-start';
      expect(authorityFault()).toHaveLength(running ? 1 : 0);
      expect(h.bool('InSync')).toBe(false);
      const position = h.joints[0].currentPosition;
      for (let tick = 0; tick < 5; tick++) h.tick();
      expect(h.joints[0].currentPosition).toBe(position);
      releaseAxes(owner);
      await vi.dynamicImportSettled();
      expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
      if (running) { h.tick(); h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick(); }
      h.until(() => h.bool('InSync'), 300);
      expect(h.path.PathIsActive).toBe(true); expect(h.bool('InSync')).toBe(true);
      expect(h.path.claimPaused).toBe(false); expect(authorityFault()).toEqual([]);
      expect(h.runEvents.filter(event => event.type === 'started')).toHaveLength(1);
    } finally {
      disposeWorkObjectRigs();
      await vi.dynamicImportSettled();
    }
  });

  it('clears a coupled pending level start when the level drops and does not start on release', async () => {
    installWorkObjectRig();
    try {
      const h = workobjectRig({ rail: true, points: [20, 100] });
      h.path.CarriageFollowMode = 'Ratio'; h.path.CarriageFollowRatio = 1;
      const owner = { label: 'Station A' };
      h.set('SignalStart', true); claimAxes(h.joints, owner); h.tick();
      await vi.dynamicImportSettled();
      expect(warning()).toHaveLength(1);
      h.set('SignalStart', false); h.tick();
      await vi.dynamicImportSettled();
      expect(h.path.claimPaused).toBe(false); expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
      releaseAxes(owner);
      for (let tick = 0; tick < 5; tick++) h.tick();
      expect(h.path.PathIsActive).toBe(false);
      expect(h.runEvents.filter(event => event.type === 'started')).toEqual([]);
    } finally {
      disposeWorkObjectRigs();
      await vi.dynamicImportSettled();
    }
  });

  it('reports a plain path auto-started by a high level and claimed afterwards, and continues after release', async () => {
    const h = rig(), request = startRequest(h, 'SignalStart'), owner = { label: 'MotionGroup Cell, axes J1..J6 (runtime)' };
    request(true); h.tick(0.01);
    expect(h.path.PathIsActive).toBe(true); expect(h.path.autoStarted).toBe(true);
    claimAxes(h.joints, owner); h.tick(0.01);
    await vi.dynamicImportSettled();
    expect(h.path.claimPaused).toBe(true);
    expect(h.path.pausedBy).toContain(owner.label); expect(warning()).toHaveLength(1);
    const position = h.joints[0].currentPosition;
    for (let tick = 0; tick < 5; tick++) h.tick(0.01);
    expect(h.joints[0].currentPosition).toBe(position);
    releaseAxes(owner);
    await vi.dynamicImportSettled();
    expect(h.path.pausedBy).toBeNull(); expect(warning()).toEqual([]);
    h.tick(0.01);
    expect(h.path.PathIsActive).toBe(true);
    expect(h.joints[0].currentPosition).not.toBe(position);
    expect(h.events.filter(event => event.type === 'started')).toHaveLength(1);
  });

  it('does not let a retired path callback clear a replacement at the same node path', async () => {
    const retired = rig(), current = rig();
    retired.path.startPath(); claimAxes(retired.joints, { label: 'Retired station' });
    await vi.dynamicImportSettled();
    retired.path.dispose();
    current.path.startPath(); claimAxes(current.joints, { label: 'Current station' });
    await vi.dynamicImportSettled();
    const report = await import('../src/core/engine/rv-ik-path-pause-report');
    report.updatePauseReport(retired.path, current.registry.getPathForNode(current.path.node)!, retired.joints);
    expect(warning()).toHaveLength(1);
    expect(warning()[0].detail).toContain('Current station');
  });

  it.each([false, true])('refuses robot jog and teach with the claim label before the configured-group fallback (external=%s)', external => {
    const h = rig(external), robot = h.path.robot!;
    const owner = { label: `MotionGroup Cell, axis ${external ? 'E1' : 'J1'} (runtime)` };
    claimAxes([external ? h.rail : h.joints[0]], owner);
    robotTools.group = { ownerOf: () => owner, configuredFor: () => ({ groupName: 'Cell', programName: 'Main', programAddress: '#main' }) } as typeof robotTools.group;
    const authority = motionAuthorityOf(robot);
    expect(authority.owner).toBe('motion-group');
    expect(authority.reason).toContain(owner.label);
    expect(robotMotionRefusal(robot)).toBe(authority.reason);
    expect(beginRobotManualMotion(robot, { kind: 'Jog', present: () => true })).toBe(authority.reason);
    const ctx = { viewer: { registry: h.registry }, origin: 'ui' } as unknown as CommandContext;
    expect(teachRefusal(ctx, { robotPath: 'Robot' })).toBe(authority.reason);
    releaseAxes(owner);
    expect(teachRefusal(ctx, { robotPath: 'Robot' })).not.toContain(owner.label);
  });

  // Release bug 11.12.2026 (orchestrator, found by 99): after "New path" the robot's own point-editor
  // session holds the axes, and teach refused with "claimed by 'ik-target-edit'", so Teach point vanished.
  it.each([false, true])('teach is not refused by the robot own point-editor claim, only by a foreign one (external=%s)', external => {
    const h = rig(external), robot = h.path.robot!, editor = {};
    const previousDocument = pointEditorDocument.refusal;
    pointEditorDocument.refusal = () => undefined;
    try {
      // The rig has no OPW parameters; a stub makes it a solvable six-axis robot for the session gate.
      vi.spyOn(robot, 'getOpwParams').mockReturnValue({} as ReturnType<typeof robot.getOpwParams>);
      // Selecting the robot opens its posing session, as the hover toolbar does after "New path".
      pointEditorSelection(h.registry, { selectedPaths: ['Robot'] } as unknown as SelectionSnapshot, editor, () => {});
      const own = editorOwnerOf(robot);
      expect(own !== undefined && axisOwner(h.joints[0]) === own).toBe(true);
      const ctx = { viewer: { registry: h.registry }, origin: 'ui' } as unknown as CommandContext;
      expect(teachRefusal(ctx, { robotPath: 'Robot' }) ?? '').not.toContain('ik-target-edit');
      // A foreign holder still refuses with its own label.
      releaseAxes(own!);
      const foreign = { label: 'Station B' };
      claimAxes([external ? h.rail : h.joints[0]], foreign);
      expect(teachRefusal(ctx, { robotPath: 'Robot' })).toContain('Station B');
    } finally {
      releasePointEditor(editor);
      pointEditorDocument.refusal = previousDocument;
    }
  });

  it('notifies only at ownership operations and releases observer subscriptions', () => {
    const h = rig(), listener = vi.fn(), owner = { label: 'Station A' };
    const off = subscribeAxisOwnership(listener);
    try {
      claimAxes(h.joints, owner); expect(listener).toHaveBeenCalledTimes(1);
      claimAxes(h.joints, owner); expect(listener).toHaveBeenCalledTimes(2);
      for (let tick = 0; tick < 10; tick++) h.tick(0.01);
      expect(listener).toHaveBeenCalledTimes(2);
      releaseAxes(owner); expect(listener).toHaveBeenCalledTimes(3);
      off(); claimAxes(h.joints, owner); expect(listener).toHaveBeenCalledTimes(3);
    } finally { off(); }
  });

  it('keeps the generic inspector lazy and classifies warning teardown', () => {
    const root = resolve(__dirname, '..');
    const source = readFileSync(resolve(root, 'src/core/engine/rv-ik-path.ts'), 'utf8');
    const pause = source.slice(source.indexOf('private pauseForAxisOwnership()'), source.indexOf('private resumeAfterAxisOwnership()'));
    expect(pause).not.toMatch(/PLC|MotionGroup/);
    const section = readFileSync(resolve(root, 'src/core/hmi/rv-axis-owner-section.tsx'), 'utf8');
    expect(section).not.toMatch(/PLC|MotionGroup|@rv-private/);
    const inspector = readFileSync(resolve(root, 'src/core/hmi/rv-property-inspector.tsx'), 'utf8');
    expect(inspector).toContain('acquireAxisOwnerSection(viewer)');
    const entry = readFileSync(resolve(root, 'src/core/hmi/rv-axis-owner-section-entry.ts'), 'utf8');
    expect(entry).toContain('registerLazyInspectorSection(viewer');
    expect(entry).toContain("import('./rv-axis-owner-section')");
    const eager = eagerGraphPaths(resolve(root, 'src/main.ts'));
    expect(eager.some(path => path.endsWith('/rv-axis-owner-section.tsx'))).toBe(false);
    expect(eager.some(path => path.endsWith('/rv-ik-path-pause-report.ts'))).toBe(false);
    expect(source).toContain("import('./rv-ik-path-pause-report')");
    expect(pause).not.toMatch(/axisOwnerLabel|reportProblem|ikpath-paused-by-claim/);
    expect(PROBLEM_CODE_CLASSIFICATION['ikpath-paused-by-claim'].retire).toBe('owner-teardown');
  });
});
