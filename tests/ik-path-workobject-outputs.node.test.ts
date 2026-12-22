// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { workobjectDocument } from './helpers/workobject-document';
import { whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { coupledPathState } from '../src/core/engine/rv-ik-path-workobject';
import { claimAxes, releaseAxes } from '../src/core/engine/rv-axis-ownership';
import { claimForced, claimBound, makeSlotId, releaseForced, releaseBound } from '../src/core/engine/rv-slot-authority';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getProblems } from '../src/core/hmi/problems-store';

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);
function running() {
  const h = workobjectRig(); h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true); return h;
}

it('V7 Init, running, out-of-tolerance, Hold, re-entry and Reset follow the output table', () => {
  const h = workobjectRig(); expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(false);
  h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true); expect(h.bool('TrackFault')).toBe(false);
  h.control.bias = 2; h.tick(); expect(h.bool('InSync')).toBe(false); expect(h.bool('TrackFault')).toBe(false);
  h.control.bias = 0; h.set('SignalHold', true); h.tick();
  const phase = coupledPathState(h.path)!.phase, before = h.joints.map(d => d.currentPosition);
  h.set('WorkObjectX', 20); for (let n = 0; n < 5; n++) h.tick();
  expect(h.joints.map(d => d.currentPosition)).toEqual(before); expect(coupledPathState(h.path)!.phase).toBe(phase);
  expect(h.bool('InSync')).toBe(false); expect(h.bool('TrackFault')).toBe(false);
  h.set('SignalHold', false); h.tick(); expect(h.bool('InSync')).toBe(false);
  let previous = h.joints[0].currentPosition;
  for (let n = 0; n < 20 && !h.bool('InSync'); n++) {
    h.tick(); expect(Math.abs(h.joints[0].currentPosition - previous)).toBeLessThanOrEqual(2 + 1e-8);
    previous = h.joints[0].currentPosition;
  }
  expect(h.bool('InSync')).toBe(true);
  h.path.reset(); expect(h.bool('InSync')).toBe(false); expect(h.bool('TrackFault')).toBe(false);
});

it.each(['invalid', 'translation-jump', 'rotation-jump', 'unreachable', 'binding', 'ownership', 'live-arm', 'forced-rail'])
  ('V7 %s sets TrackFault/code, holds axes and phase, and needs cause removal plus a falling Hold edge', cause => {
    const h = cause === 'forced-rail' ? workobjectRig({ rail: true }) : workobjectRig();
    h.path.startPath(); h.until(() => h.bool('InSync')); expect(h.bool('InSync')).toBe(true);
    const before = h.all.map(d => d.currentPosition), phase = coupledPathState(h.path)!.phase;
    const owner = { name: 'other controller' };
    const claimedDrive = cause === 'forced-rail' ? h.rail : h.joints[0];
    const slot = makeSlotId('cell-occurrence', NodeRegistry.computeNodePath(claimedDrive.node), 'Drive', 'Position');
    let code = 'ikpath-workobject-authority';
    if (cause === 'invalid') { h.set('WorkObjectValid', false); code = 'ikpath-workobject-invalid'; }
    if (cause === 'translation-jump') { h.set('WorkObjectX', 60); code = 'ikpath-workobject-jump'; }
    if (cause === 'rotation-jump') { h.set('WorkObjectC', 20); code = 'ikpath-workobject-jump'; }
    if (cause === 'unreachable') { h.control.reject = true; code = 'ikpath-workobject-unreachable'; }
    if (cause === 'binding') { h.path.WorkObjectZ = null; h.path.reapplyConfig('WorkObjectZ'); code = 'ikpath-workobject-binding-incomplete'; }
    if (cause === 'ownership') claimAxes([claimedDrive], owner);
    if (cause === 'live-arm') h.joints[0].liveControlled = true;
    if (cause === 'forced-rail') claimForced(slot);
    h.tick(); expect(h.bool('TrackFault')).toBe(true); expect(h.bool('InSync')).toBe(false);
    expect(getProblems().some(p => p.code === code && p.nodePath === h.prefix)).toBe(true);
    expect(h.all.map(d => d.currentPosition)).toEqual(before); expect(coupledPathState(h.path)!.phase).toBe(phase);
    h.control.reject = false; h.set('WorkObjectValid', true);
    // Keep the jumped pose steady: the jump cause disappears without a reverse jump.
    if (cause === 'binding') { h.path.WorkObjectZ = `${h.prefix}/WorkObjectZ`; h.path.reapplyConfig('WorkObjectZ'); }
    if (cause === 'ownership') releaseAxes(owner);
    h.joints[0].liveControlled = false;
    if (cause === 'forced-rail') releaseForced(slot);
    for (let n = 0; n < 4; n++) h.tick(); expect(h.bool('TrackFault')).toBe(true);
    h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
    h.until(() => !h.bool('TrackFault'));
    expect(h.bool('TrackFault')).toBe(false);
    expect(getProblems().some(p => p.code === code && p.nodePath === h.prefix)).toBe(false);
  });

it('a still-present cause cannot be acknowledged, while simulation reset releases the latch', () => {
  const h = running(); h.control.reject = true; h.tick();
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick(); h.tick();
  expect(h.bool('TrackFault')).toBe(true);
  h.path.reset(); expect(h.bool('TrackFault')).toBe(false);
});

it('an entry fault cannot be acknowledged while the Ratio rail target remains outside its stroke', () => {
  const h = workobjectRig({ points: [20], rail: true });
  h.path.CarriageFollowMode = 'Ratio'; h.rail.LowerLimit = -1; h.set('WorkObjectX', 10);
  const before = h.all.map(d => d.currentPosition);
  h.path.startPath(); expect(h.bool('TrackFault')).toBe(true); expect(h.path.PathIsActive).toBe(false);
  h.set('SignalHold', true); h.tick(); h.tick(); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(true); expect(h.all.map(d => d.currentPosition)).toEqual(before);
  expect(getProblems().some(p => p.code === 'ikpath-workobject-entry-unreachable' && p.nodePath === h.prefix)).toBe(true);
  h.set('WorkObjectX', 1); h.tick(); h.tick(); expect(h.bool('TrackFault')).toBe(true);
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
  h.path.startPath(); h.until(() => h.bool('InSync')); expect(h.bool('InSync')).toBe(true);
});
it.each(['ptp', 'blending', 'tool-change', 'path-chaining', 'frame-moving', 'orientation-only'])
  ('a running %s refusal latches TrackFault and discards the tick', async cause => {
    const h = running(), before = h.all.map(d => d.currentPosition);
    const { doc, targetPaths, framePath } = workobjectDocument(h);
    try {
      if (cause === 'ptp') await doc.setFieldAwaited(targetPaths[1], 'IKTarget', 'InterpolationToTarget', 'PointToPoint', 'Linear');
      if (cause === 'blending') await doc.setFieldAwaited(targetPaths[1], 'IKTarget', 'EnableBlending', true, false);
      if (cause === 'tool-change') await doc.setFieldAwaited(targetPaths[1], 'IKTarget', 'ToolChange', 'Take', 'None');
      if (cause === 'path-chaining') await doc.setFieldAwaited(h.prefix, 'IKPath', 'StartNextPath',
        { type: 'ComponentReference', componentType: 'IKPath', unresolvedPath: 'MissingNextPath', reason: 'missing' }, undefined);
      if (cause === 'frame-moving') {
        doc.addComponent(framePath, 'Kinematic', {}); await whenDocumentSettled(doc);
      }
      if (cause === 'orientation-only') {
        h.set('SignalHold', true); h.tick();
      // Rotation about the held point makes the re-entry translation exactly zero.
        const angle = 5 * Math.PI / 180;
        h.set('WorkObjectX', 20 * (1 - Math.cos(angle)));
        h.set('WorkObjectY', -20 * Math.sin(angle)); h.set('WorkObjectC', 5);
        h.tick(); h.tick(); h.set('SignalHold', false); h.tick(); h.tick();
      } else h.tick();
      expect(h.bool('TrackFault')).toBe(true);
      const code = `ikpath-workobject-${cause}${cause === 'frame-moving' ? '' : '-unsupported'}`;
      expect(getProblems().some(p => p.code === code && p.nodePath === h.prefix)).toBe(true);
      expect(h.all.map(d => d.currentPosition)).toEqual(before);
    } finally { doc.dispose(); }
  });

it('new output writers use complete occurrence paths even when node names match', () => {
  const a = workobjectRig({ prefix: 'Cell/left/robot/Path' }), b = workobjectRig({ prefix: 'Cell/right/robot/Path' });
  a.path.startPath(); b.path.startPath(); a.until(() => a.bool('InSync')); b.until(() => b.bool('InSync'));
  const writers = [a, b].flatMap(h => h.store.getWriterInventory().map(w => w.writerId));
  expect(writers).toContain('component:IKPath:Cell/left/robot/Path');
  expect(writers).toContain('component:IKPath:Cell/right/robot/Path');
  expect(a.path.node.name).toBe(b.path.node.name);
});

it('forced channel values and directly forced/live output slots are never overwritten', () => {
  const h = running(), fault = `${h.prefix}/TrackFault`;
  h.store.forceSignal(fault, false); h.set('WorkObjectValid', false); h.tick();
  expect(h.store.getBoolByPath(fault)).toBe(false);
  h.store.unforce(fault);
  const id = makeSlotId('an-occurrence', h.prefix, 'IKPath', 'TrackFault');
  claimForced(id); h.store.resetWriterInventory(); h.tick();
  expect(h.store.getWriterInventory().filter(w => w.signal === fault)).toHaveLength(0);
  releaseForced(id); claimBound(id);
  h.store.resetWriterInventory(); h.tick();
  expect(h.store.getWriterInventory().filter(w => w.signal === fault)).toHaveLength(0);
  releaseBound(id);
});

it('authority loss freezes the remaining local axes even when an authored jog is set', () => {
  const h = running(), before = h.all.map(d => d.currentPosition);
  h.joints[1].jogForward = true; h.joints[0].liveControlled = true;
  for (let n = 0; n < 4; n++) h.tick();
  expect(h.bool('TrackFault')).toBe(true);
  expect(getProblems().some(p => p.code === 'ikpath-workobject-authority' && p.nodePath === h.prefix)).toBe(true);
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
  h.joints[0].liveControlled = false;
  h.tick(); expect(h.bool('TrackFault')).toBe(true);
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
});
