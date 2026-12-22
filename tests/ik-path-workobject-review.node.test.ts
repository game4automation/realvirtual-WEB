// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { workobjectBindingRig } from './helpers/workobject-binding-rig';
import { coupledPathPort, coupledPathState, workObjectPose, WORKOBJECT_INPUTS } from '../src/core/engine/rv-ik-path-workobject';
import { slotDeclared, slotFeedbackValue } from '../src/core/engine/rv-slot-io';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import type { SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';
import { resolveBindableSlots } from '../src/core/engine/rv-binding-slot-resolver';
import { applyLiveEdit } from '../src/core/hmi/rv-value-resolver';
import { workobjectDocument } from './helpers/workobject-document';
import { getProblems } from '../src/core/hmi/problems-store';
import * as problems from '../src/core/hmi/problems-store';
import * as fk from '../src/core/engine/rv-robot-fk';
import * as authoring from '../src/core/engine/rv-ik-authoring';
import { computeExternalAxisFrame, createExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { ExternalProfile, type ExternalProfileCheckpoint } from '../src/core/engine/rv-ik-external-profile';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);

it('does no waypoint capture, drive binding or predictor reset when an active path has no waypoints', () => {
  const h = workobjectRig({ points: [] }); h.path.PathIsActive = true;
  coupledPathPort.init(h.path, h.context);
  const state = coupledPathState(h.path)!;
  const matrices = vi.spyOn(h.path.node, 'updateMatrix'), drives = vi.spyOn(h.robot, 'getAxisDrives');
  const before = h.all.map(d => d.currentPosition), seq = h.path.runSeq;
  for (let n = 0; n < 5; n++) { coupledPathPort.init(h.path, h.context); coupledPathPort.step(h.path, .01); }
  expect(matrices).not.toHaveBeenCalled(); expect(drives).not.toHaveBeenCalled();
  expect(state.running).toBe(false); expect(state.predictor.validTicks).toBe(5);
  expect(h.all.map(d => d.currentPosition)).toEqual(before); expect(h.path.runSeq).toBe(seq);
});

it('a field command and undo/redo keep a RUNNING table-bound path coupled without another start edge', async () => {
  const h = workobjectBindingRig(), { doc, viewer } = workobjectDocument(h);
  const bindings = new SignalBindingManager(h.store, h.registry); viewer.signalBindingManager = bindings;
  const mappings: SignalMapping[] = WORKOBJECT_INPUTS.map(field => ({
    kind: 'direct-property', componentPath: '.', slot: field, signal: `${h.prefix}/${field}`,
    sourceKind: 'internal', direction: 'plcOutput', enabled: true,
  }));
  try {
    await doc.setFieldAwaited(h.prefix, 'SignalLinks', 'Mappings', mappings, []);
    bindings.tick(.01); h.path.startPath(); h.until(() => h.bool('InSync'));
    const state = coupledPathState(h.path)!, seq = h.path.runSeq;
    const starts = h.runEvents.filter(event => event.type === 'started').length;
    const assertCoupled = () => {
      bindings.tick(.01); h.tick();
      expect(h.path.workObjectBound).toBe(true); expect(h.path.PathIsActive).toBe(true);
      expect(coupledPathState(h.path)).toBe(state); expect(state.running).toBe(true);
      expect(h.bool('TrackFault')).toBe(false); expect(h.path.runSeq).toBe(seq);
      expect(h.runEvents.filter(event => event.type === 'started')).toHaveLength(starts);
      for (const field of WORKOBJECT_INPUTS) expect(Object.hasOwn(h.path.node.userData.realvirtual.IKPath, field)).toBe(false);
    };
    await doc.setFieldAwaited(h.prefix, 'IKPath', 'SpeedOverride', .5, 1); assertCoupled();
    await doc.undo(); assertCoupled(); await doc.redo(); assertCoupled();
  } finally { doc.dispose(); bindings.dispose(); }
});

it.each([false, true])('V7 preserves simultaneous Valid recovery and Hold release (running=%s)', running => {
  const h = workobjectRig();
  if (running) { h.path.startPath(); h.until(() => h.bool('InSync')); }
  h.set('WorkObjectValid', false);
  if (!running) h.path.startPath();
  h.tick(); expect(h.bool('TrackFault')).toBe(true);
  h.set('SignalHold', true); h.tick();
  const before = h.all.map(d => d.currentPosition);
  h.set('WorkObjectValid', true); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
  expect(h.bool('InSync')).toBe(false);
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
  if (running) { h.until(() => h.bool('InSync')); expect(h.bool('InSync')).toBe(true); }
  else expect(h.path.PathIsActive).toBe(false);
});

it.each([false, true])('V7 discards an acknowledgement while its cause remains present (running=%s)', running => {
  const h = workobjectRig();
  if (running) { h.path.startPath(); h.until(() => h.bool('InSync')); }
  h.set('WorkObjectValid', false);
  if (!running) h.path.startPath();
  h.tick(); h.set('SignalHold', true); h.tick(); h.set('SignalHold', false);
  const before = h.all.map(d => d.currentPosition);
  for (let n = 0; n < 3; n++) { h.tick(); expect(h.bool('TrackFault')).toBe(true); }
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
  h.set('WorkObjectValid', true);
  for (let n = 0; n < 3; n++) { h.tick(); expect(h.bool('TrackFault')).toBe(true); }
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
});

function runningWithIkResidual() {
  const h = workobjectRig(), solver = vi.mocked(authoring.solveRobotToWorldPose);
  const delegate = solver.getMockImplementation();
  if (!delegate) throw new Error('WorkObject solver double missing');
  solver.mockImplementation((...args) => {
    const result = delegate(...args);
    if (!result.angles) return result;
    const angles = result.angles.slice(); angles[5] += 0.0001;
    return { ...result, angles };
  });
  h.path.startPath();
  h.until(() => coupledPathState(h.path)!.index === 1 && coupledPathState(h.path)!.phase >= 0.2 && h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true); expect(h.bool('TrackFault')).toBe(false);
  expect(Math.abs(h.joints[5].currentPosition)).toBeCloseTo(0.0001, 8);
  const actual = fk.chainFk(h.chain, h.joints.map(d => d.currentPosition)).tcp;
  const nominal = h.path.targets[0].node.position.clone().lerp(h.path.targets[1].node.position, coupledPathState(h.path)!.phase);
  const rotationResidual = new Quaternion().fromArray(actual.quat).angleTo(new Quaternion());
  expect(new Vector3().fromArray(actual.pos).distanceTo(nominal)).toBeLessThan(0.00001);
  expect(rotationResidual).toBeGreaterThan(1e-8);
  expect(rotationResidual * 180 / Math.PI).toBeLessThan(h.path.InSyncToleranceRot);
  return h;
}

it('V7 acknowledges an unchanged held pose with an IK/FK orientation residual and resumes the same phase', () => {
  const h = runningWithIkResidual(), state = coupledPathState(h.path)!;
  const phase = state.phase, index = state.index, held = h.all.map(d => d.currentPosition), seq = h.path.runSeq;
  const assertLatched = () => {
    expect(state.fault).toBe('ikpath-workobject-invalid'); expect(state.pendingAck).toBe(false);
    expect(h.bool('TrackFault')).toBe(true); expect(h.bool('InSync')).toBe(false);
    expect(state.phase).toBe(phase); expect(state.index).toBe(index);
    expect(h.all.map(d => d.currentPosition)).toEqual(held);
  };
  h.set('WorkObjectValid', false); h.tick(); assertLatched();
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick(); assertLatched();
  h.set('WorkObjectValid', true);
  for (let n = 0; n < 5; n++) { h.tick(); assertLatched(); }
  h.set('SignalHold', true); h.tick(); assertLatched();
  h.set('SignalHold', false); h.tick();
  expect(state.fault).toBeNull(); expect(state.pendingAck).toBe(false);
  expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(false);
  expect(state.predictor.validTicks).toBe(1); expect(state.needsReentry).toBe(true);
  expect(h.all.map(d => d.currentPosition)).toEqual(held);
  h.tick();
  expect(state.fault).toBeNull(); expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(true);
  expect(state.needsReentry).toBe(false); expect(state.entering).toBe(false); expect(state.entryTicks).toBe(0);
  expect(state.phase).toBe(phase); expect(state.index).toBe(index); expect(h.path.runSeq).toBe(seq);
  expect(getProblems().some(p => p.nodePath === h.prefix && p.code.startsWith('ikpath-workobject-'))).toBe(false);
  h.tick(); expect(state.phase).toBeGreaterThan(phase); expect(h.path.runSeq).toBe(seq);
});

it.each(['source', 'actual'] as const)('E17 still refuses a new pure rotation of the %s after a held IK residual', cause => {
  const h = runningWithIkResidual(), state = coupledPathState(h.path)!;
  h.set('SignalHold', true); h.tick();
  const phase = state.phase, index = state.index, angle = 0.1 * Math.PI / 180;
  if (cause === 'source') {
    const x = -h.joints[0].currentPosition;
    h.set('WorkObjectX', x * (1 - Math.cos(angle)));
    h.set('WorkObjectY', -x * Math.sin(angle)); h.set('WorkObjectC', 0.1);
  } else {
    h.joints[5].currentPosition += 0.1; h.joints[5].applyToNode();
  }
  h.tick(); h.tick();
  const sourcePosition = new Vector3(), sourceRotation = new Quaternion();
  workObjectPose(WORKOBJECT_INPUTS.slice(0, 6).map(field => h.store.getFloatByPath(`${h.prefix}/${field}`)),
    sourcePosition, sourceRotation);
  const targetPosition = h.path.targets[0].node.position.clone().lerp(h.path.targets[1].node.position, phase)
    .applyQuaternion(sourceRotation).add(sourcePosition);
  const actual = fk.chainFk(h.chain, h.joints.map(d => d.currentPosition)).tcp;
  expect(new Vector3().fromArray(actual.pos).distanceTo(targetPosition)).toBeLessThan(0.00001);
  expect(new Quaternion().fromArray(actual.quat).angleTo(sourceRotation) * 180 / Math.PI).toBeCloseTo(0.1001, 6);
  const held = h.all.map(d => d.currentPosition), solves = h.control.solves;
  h.set('SignalHold', false); h.tick();
  expect(state.lastReset).toBe('hold-release'); expect(state.predictor.validTicks).toBe(1);
  expect(state.needsReentry).toBe(true); expect(state.entering).toBe(false);
  expect(state.pendingAck).toBe(false); expect(state.fault).toBeNull();
  expect(h.bool('TrackFault')).toBe(false); expect(h.bool('InSync')).toBe(false);
  expect(state.phase).toBe(phase); expect(state.index).toBe(index);
  expect(h.control.solves).toBe(solves); expect(h.all.map(d => d.currentPosition)).toEqual(held);
  h.tick();
  expect(state.predictor.validTicks).toBe(2);
  expect(state.fault).toBe('ikpath-workobject-orientation-only-unsupported');
  expect(h.bool('TrackFault')).toBe(true); expect(h.bool('InSync')).toBe(false);
  expect(state.phase).toBe(phase); expect(state.index).toBe(index);
  expect(h.control.solves).toBe(solves); expect(h.all.map(d => d.currentPosition)).toEqual(held);
});

it.each([false, true])('V7 a new cause clears the pending acknowledgement (running=%s)', running => {
  const h = workobjectRig();
  if (running) { h.path.startPath(); h.until(() => h.bool('InSync')); }
  h.set('WorkObjectValid', false);
  if (!running) h.path.startPath();
  h.tick(); h.set('SignalHold', true); h.tick();
  h.control.reject = true; h.set('WorkObjectValid', true); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(true);
  expect(coupledPathState(h.path)!.fault).toBe(running
    ? 'ikpath-workobject-unreachable' : 'ikpath-workobject-entry-unreachable');
  h.control.reject = false;
  for (let n = 0; n < 3; n++) h.tick();
  expect(h.bool('TrackFault')).toBe(true);
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
});

it('V7 discards an edge rejected by the same IK cause and requires a new edge after recovery', () => {
  const h = workobjectRig(); h.path.startPath(); h.until(() => h.bool('InSync'));
  h.control.reject = true; h.tick();
  const before = h.all.map(d => d.currentPosition);
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
  expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-unreachable');
  h.control.reject = false;
  for (let n = 0; n < 3; n++) { h.tick(); expect(h.bool('TrackFault')).toBe(true); }
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
  h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
  expect(h.bool('TrackFault')).toBe(false);
});

it('V8 an uncoupled path declares inputs without state, subscriptions or feedback writes; later authoring opts in', () => {
  const h = workobjectRig({ uncoupled: true });
  const events = vi.spyOn(h.events, 'on'), signalAdded = vi.spyOn(h.store, 'onSignalAdded');
  const catalog = vi.spyOn(h.store, 'onCatalogChanged'), rename = vi.spyOn(h.store, 'onRenameEnded');
  h.store.resetWriterInventory();
  for (let n = 0; n < 5; n++) {
    expect(h.path.workObjectBound).toBe(false);
    coupledPathPort.init(h.path, h.context); coupledPathPort.step(h.path, 0.01);
  }
  expect(coupledPathState(h.path)).toBeNull();
  for (const field of WORKOBJECT_INPUTS) expect(slotDeclared(h.path, field)).toBe('setter');
  for (const field of ['TrackFault', 'InSync']) {
    expect(slotDeclared(h.path, field)).toBe('feedback');
    expect(slotFeedbackValue(h.path, field)).toBe(false);
  }
  for (const spy of [events, signalAdded, catalog, rename]) expect(spy).not.toHaveBeenCalled();
  expect(h.store.getWriterInventory()).toHaveLength(0);
  h.path.WorkObjectX = `${h.prefix}/WorkObjectX`; h.path.reapplyConfig('WorkObjectX');
  expect(h.path.workObjectBound).toBe(true); expect(coupledPathState(h.path)).not.toBeNull();
  expect(slotDeclared(h.path, 'WorkObjectX')).toBe('setter');
  expect(events).toHaveBeenCalled(); expect(signalAdded).toHaveBeenCalledTimes(1);
  h.path.startPath(); expect(h.bool('TrackFault')).toBe(true);
  expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-binding-incomplete');
});

it('V8 binding-table inputs couple a path without any authored WorkObject field key', () => {
  const h = workobjectBindingRig();
  h.registry.register('IKPath', h.prefix, h.path);
  expect(coupledPathState(h.path)).toBeNull();
  for (const field of WORKOBJECT_INPUTS) expect(Object.hasOwn(h.path.node.userData.realvirtual.IKPath, field)).toBe(false);
  const slots = resolveBindableSlots(h.path.node, h.store, h.registry);
  for (const field of WORKOBJECT_INPUTS) expect(slots.find(slot => slot.slot === field)?.kind).toBe('direct-property');
  const bindings = new SignalBindingManager(h.store, h.registry);
  try {
    for (const field of WORKOBJECT_INPUTS) bindings.bind('follower', h.path.node, {
      kind: 'direct-property', componentPath: '.', slot: field, signal: `${h.prefix}/${field}`,
      sourceKind: 'internal', direction: 'plcOutput', enabled: true,
    });
    bindings.tick(0.01);
    expect(coupledPathState(h.path)).not.toBeNull(); expect(h.path.workObjectBound).toBe(true);
    h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true); expect(h.bool('TrackFault')).toBe(false);
    expect(h.joints[0].currentPosition).toBeCloseTo(-20, 7);
    for (const field of WORKOBJECT_INPUTS) expect(Object.hasOwn(h.path.node.userData.realvirtual.IKPath, field)).toBe(false);
  } finally { bindings.dispose(); }
});

it.each(['step', 'reapply'] as const)('V8 binding-table inputs remain bindable after uncoupling via %s', transition => {
  const h = workobjectBindingRig();
  h.registry.register('IKPath', h.prefix, h.path);
  const mappings: SignalMapping[] = WORKOBJECT_INPUTS.map(field => ({
    kind: 'direct-property', componentPath: '.', slot: field, signal: `${h.prefix}/${field}`,
    sourceKind: 'internal', direction: 'plcOutput', enabled: true,
  }));
  const bindings = new SignalBindingManager(h.store, h.registry);
  try {
    expect(bindings.applyMappings(h.prefix, h.path.node, mappings)).toHaveLength(7);
    bindings.tick(0.01); h.tick();
    expect(h.path.workObjectBound).toBe(true); expect(coupledPathState(h.path)).not.toBeNull();
    bindings.unbindAll(h.prefix);
    if (transition === 'reapply') h.path.reapplyConfig('WorkObjectX');
    h.tick();
    expect(h.path.workObjectBound).toBe(false); expect(coupledPathState(h.path)).toBeNull();
    const slots = resolveBindableSlots(h.path.node, h.store, h.registry);
    for (const field of WORKOBJECT_INPUTS) {
      expect(slotDeclared(h.path, field)).toBe('setter');
      expect(slots.find(slot => slot.slot === field)?.kind).toBe('direct-property');
    }
    expect(bindings.applyMappings(h.prefix, h.path.node, mappings)).toHaveLength(7);
    bindings.tick(0.01); h.tick();
    expect(h.path.workObjectBound).toBe(true); expect(coupledPathState(h.path)).not.toBeNull();
    h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true); expect(h.bool('TrackFault')).toBe(false);
    expect(h.joints[0].currentPosition).toBeCloseTo(-20, 7);
  } finally { bindings.dispose(); }
});

it('V8 undoing a binding-table unbind couples all seven inputs again', async () => {
  const h = workobjectBindingRig();
  const { doc, viewer } = workobjectDocument(h);
  const bindings = new SignalBindingManager(h.store, h.registry);
  viewer.signalBindingManager = bindings;
  const mappings: SignalMapping[] = WORKOBJECT_INPUTS.map(field => ({
    kind: 'direct-property', componentPath: '.', slot: field, signal: `${h.prefix}/${field}`,
    sourceKind: 'internal', direction: 'plcOutput', enabled: true,
  }));
  try {
    await doc.setFieldAwaited(h.prefix, 'SignalLinks', 'Mappings', mappings, []);
    bindings.tick(0.01); h.tick();
    expect(h.path.workObjectBound).toBe(true); expect(coupledPathState(h.path)).not.toBeNull();
    await doc.withTransaction('Unbind WorkObject inputs', () =>
      doc.setFieldAwaited(h.prefix, 'SignalLinks', 'Mappings', [], mappings));
    bindings.tick(0.01); h.tick();
    expect(h.path.workObjectBound).toBe(false); expect(coupledPathState(h.path)).toBeNull();
    for (const field of WORKOBJECT_INPUTS) expect(slotDeclared(h.path, field)).toBe('setter');
    await doc.undo();
    bindings.tick(0.01); h.tick();
    expect(h.path.node.userData.realvirtual.SignalLinks.Mappings).toEqual(mappings);
    expect(h.path.workObjectBound).toBe(true); expect(coupledPathState(h.path)).not.toBeNull();
    h.path.startPath(); h.until(() => h.bool('InSync'));
    expect(h.bool('InSync')).toBe(true); expect(h.bool('TrackFault')).toBe(false);
    expect(h.joints[0].currentPosition).toBeCloseTo(-20, 7);
  } finally { doc.dispose(); bindings.dispose(); }
});

it.each(['WorkObjectX', 'WorkObject'])('an authored %s field refuses ordinary replay with the port absent', field => {
  const h = workobjectRig({ uncoupled: true });
  h.path.node.userData.realvirtual.IKPath[field] = null;
  h.path.reapplyConfig(field);
  expect(h.path.workObjectBound).toBe(true);
  const port = robotTools.current, before = h.all.map(d => d.currentPosition);
  robotTools.current = undefined;
  try {
    expect(h.path.workObjectBound).toBe(true);
    h.path.startPath(); h.path.fixedUpdate(0.01); h.all.forEach(d => d.update(0.01));
    expect(h.path.PathIsActive).toBe(false); expect(h.all.map(d => d.currentPosition)).toEqual(before);
    expect(getProblems().some(p => p.nodePath === h.prefix && p.code === 'ikpath-workobject-runtime-unavailable')).toBe(true);
  } finally { robotTools.current = port; }
});

it.each([false, true])('E15 state creation installs the same lifecycle with latePort=%s', latePort => {
  const h = workobjectRig({ latePort });
  if (latePort) expect(coupledPathState(h.path)).toBeNull();
  h.tick();
  expect(coupledPathState(h.path)).not.toBeNull();
  const subscriptions = vi.spyOn(h.events, 'on');
  for (let n = 0; n < 3; n++) { coupledPathPort.init(h.path, h.context); h.tick(); }
  expect(subscriptions).not.toHaveBeenCalled();
  h.path.startPath(); h.until(() => h.bool('InSync'));
  h.events.emit('signal-binding-applied', { targetId: 'cell', componentPath: h.prefix,
    slot: 'WorkObjectX', signalName: 'ReplacementX', sourceKind: 'connect' });
  expect(coupledPathState(h.path)!.predictor.validTicks).toBe(0);
  h.events.emit('simulation-mode-changed', { mode: 'des' });
  expect(h.path.PathIsActive).toBe(false); expect(coupledPathState(h.path)!.running).toBe(false);
  expect(coupledPathState(h.path)!.fault).toBeNull();
  h.events.emit('simulation-mode-changed', { mode: 'continuous' });
  h.path.startPath(); h.until(() => h.bool('InSync')); expect(h.bool('InSync')).toBe(true);
  h.events.emit('model-cleared', undefined);
  expect(coupledPathState(h.path)).toBeNull(); expect(h.reapply.size).toBe(0);
});

it.each([false, true])('E15 occurrence removal releases a state created with latePort=%s', async latePort => {
  const h = workobjectRig({ latePort }); h.tick(); h.path.startPath(); h.tick();
  h.events.emit('layout-content-removed', { root: h.placement, path: 'Cell' });
  await Promise.resolve();
  expect(coupledPathState(h.path)).toBeNull();
  expect(h.path.PathIsActive).toBe(false);
});

it('the WorkObject getter is pure; POST adopts an already active path once', () => {
  const h = workobjectRig({ uncoupled: true }); h.path.startPath(); h.tick();
  expect(h.path.PathIsActive).toBe(true);
  for (const field of WORKOBJECT_INPUTS) h.path[field] = `${h.prefix}/${field}`;
  h.path.reapplyConfig('WorkObjectX');
  const state = coupledPathState(h.path)!;
  expect(state.running).toBe(false);
  const phase = state.phase, ticks = state.predictor.validTicks;
  for (let n = 0; n < 5; n++) expect(h.path.workObjectBound).toBe(true);
  expect(state.running).toBe(false); expect(state.phase).toBe(phase); expect(state.predictor.validTicks).toBe(ticks);
  h.tick(); expect(state.running).toBe(true);
  const seq = h.path.runSeq; h.tick(); expect(h.path.runSeq).toBe(seq);
});

it('tick math retains FK/solver buffers, avoids clones and ancestor scans, and reports only fault edges', () => {
  const h = workobjectRig({ points: [20] }); h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true);
  const solve = vi.mocked(authoring.solveRobotToWorldPose);
  const outcome = solve.mock.results.at(-1)!.value as ReturnType<typeof authoring.solveRobotToWorldPose>;
  solve.mockImplementation((_robot, _target, seed) => ({ ...outcome, angles: seed ? [...seed] : null }));
  const vectorClones = vi.spyOn(Vector3.prototype, 'clone'), quaternionClones = vi.spyOn(Quaternion.prototype, 'clone');
  const scans = vi.spyOn(h.registry, 'componentOn'), chainFk = vi.spyOn(fk, 'chainFk');
  const report = vi.spyOn(problems, 'reportProblem');
  solve.mockClear();
  for (let n = 0; n < 5; n++) h.tick();
  expect(vectorClones).not.toHaveBeenCalled(); expect(quaternionClones).not.toHaveBeenCalled();
  expect(scans).not.toHaveBeenCalled(); expect(chainFk).toHaveBeenCalledTimes(10);
  const fkOut = chainFk.mock.calls[0][2], seed = solve.mock.calls[0][2], options = solve.mock.calls[0][4];
  expect(fkOut).toBeDefined(); expect(seed).toBeDefined(); expect(options).toBeDefined();
  for (const call of chainFk.mock.calls) expect(call[2]).toBe(fkOut);
  for (const call of solve.mock.calls) { expect(call[2]).toBe(seed); expect(call[4]).toBe(options); }
  h.set('WorkObjectValid', false);
  for (let n = 0; n < 5; n++) h.tick();
  expect(report.mock.calls.filter(([p]) => p.nodePath === h.prefix)).toHaveLength(1);
  h.set('SignalHold', true); h.tick(); h.set('WorkObjectValid', true); h.set('SignalHold', false); h.tick();
  h.set('WorkObjectValid', false); h.tick();
  expect(report.mock.calls.filter(([p]) => p.nodePath === h.prefix)).toHaveLength(2);
});

it('Inspector field edits revalidate a running path without a loop; ordinary ticks use the cached result', () => {
  const h = workobjectRig(); h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.path.LoopPath).toBe(false);
  const target = h.path.targets[1], targetPath = `${h.prefix}/${target.node.name}`;
  h.registry.registerNode(targetPath, target.node); h.registry.register('IKTarget', targetPath, target);
  const before = h.all.map(d => d.currentPosition);
  applyLiveEdit({ registry: h.registry, signalStore: h.store, emit: h.events.emit.bind(h.events) },
    targetPath, 'IKTarget', 'EnableBlending', true);
  h.tick();
  expect(h.bool('TrackFault')).toBe(true);
  expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-blending-unsupported');
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
});

it('an asset-editor structure event detects a newly moving WorkObject frame', () => {
  const h = workobjectRig(); h.path.startPath(); h.until(() => h.bool('InSync'));
  expect(h.bool('InSync')).toBe(true);
  h.railNode.add(h.path.node);
  h.tick(); expect(h.bool('TrackFault')).toBe(false);
  const before = h.all.map(d => d.currentPosition);
  h.events.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [] });
  h.tick();
  expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-frame-moving');
  expect(h.bool('TrackFault')).toBe(true); expect(h.bool('InSync')).toBe(false);
  expect(h.all.map(d => d.currentPosition)).toEqual(before);
});

it('field commands and their undo/redo revalidate the running target configuration', async () => {
  const h = workobjectRig(); h.path.startPath(); h.until(() => h.bool('InSync'));
  const { doc, targetPaths } = workobjectDocument(h);
  try {
    await doc.setFieldAwaited(targetPaths[1], 'IKTarget', 'InterpolationToTarget', 'PointToPoint', 'Linear');
    h.tick(); expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-ptp-unsupported');
    await doc.undo();
    h.set('SignalHold', true); h.tick(); h.set('SignalHold', false); h.tick();
    expect(h.bool('TrackFault')).toBe(false);
    await doc.redo();
    h.tick(); expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-ptp-unsupported');
  } finally { doc.dispose(); }
});

it('retained rail-frame output agrees with independent evaluation after placement motion', () => {
  const h = workobjectRig({ rail: true }), link = externalAxisOf(h.robot)!;
  const out = createExternalAxisFrame(), world = out.f0World, direction = out.direction, metric = out.chainToMm;
  for (let n = 0; n < 3; n++) {
    h.placement.position.set(n, 2 * n, -n); h.placement.rotation.y = n * 0.1;
    h.scene.updateMatrixWorld(true);
    const expected = computeExternalAxisFrame(link)!;
    expect(computeExternalAxisFrame(link, out)).toBe(out);
    expect(out.f0World).toBe(world); expect(out.direction).toBe(direction); expect(out.chainToMm).toBe(metric);
    expect(out.f0World.elements).toEqual(expected.f0World.elements);
    expect(out.direction).toEqual(expected.direction); expect(out.unitsPerMm).toBe(expected.unitsPerMm);
    expect(out.chainToMm.elements).toEqual(expected.chainToMm.elements);
  }
});

it.each([false, true])('retained profile checkpoint restores proposals with smooth=%s', smooth => {
  const previous = smoothMotionRegistry.provider;
  if (smooth) smoothMotionRegistry.register(new FakeSmoothMotionProvider());
  const actual = new ExternalProfile(), reference = new ExternalProfile();
  const out: ExternalProfileCheckpoint = { u: 0, speed: 0, decel: false, degraded: false, native: null };
  const native = { position: 0, velocity: 0, acceleration: 0 };
  const limits = { vmax: 0.5, amax: 1, jerk: smooth ? 10 : 0 };
  try {
    actual.start(limits); reference.start(limits);
    for (let n = 0; n < 10; n++) {
      expect(actual.step(0.01, 1)).toBe(reference.step(0.01, 1));
      expect(actual.checkpoint(out, native)).toBe(out);
      expect(out).toEqual(reference.checkpoint());
      expect(out.native).toBe(smooth ? native : null);
      actual.step(0.0167, 1); actual.restore(out);
    }
  } finally {
    actual.dispose(); reference.dispose();
    if (previous) smoothMotionRegistry.register(previous); else smoothMotionRegistry.reset();
  }
});

it('entry that never reaches InSyncTolerance faults within the length/speed tick budget', () => {
  const h = workobjectRig({ points: [20] }); h.control.bias = 2;
  h.path.startPath();
  for (let n = 0; n < 125 && !h.bool('TrackFault'); n++) h.tick();
  expect(h.bool('TrackFault')).toBe(true); expect(h.bool('InSync')).toBe(false);
  expect(h.path.NumTarget).toBe(0);
  expect(getProblems().some(p => p.nodePath === h.prefix && p.code === 'ikpath-workobject-unreachable')).toBe(true);
  const before = h.all.map(d => d.currentPosition), phase = coupledPathState(h.path)!.phase;
  for (let n = 0; n < 5; n++) h.tick();
  expect(h.all.map(d => d.currentPosition)).toEqual(before); expect(coupledPathState(h.path)!.phase).toBe(phase);
});
