// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { coupledPathPort, coupledPathState } from '../src/core/engine/rv-ik-path-workobject';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { resolveBindableSlots } from '../src/core/engine/rv-binding-slot-resolver';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { slotCommand, slotDeclared, slotFeedbackValue, slotNeutralize, slotTryRead } from '../src/core/engine/rv-slot-io';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';

// Explicit expectations also catch drift in either production field list.
const INPUTS = ['WorkObjectX', 'WorkObjectY', 'WorkObjectZ',
  'WorkObjectA', 'WorkObjectB', 'WorkObjectC', 'WorkObjectValid'] as const;
const OUTPUTS = ['TrackFault', 'InSync'] as const;

beforeEach(installWorkObjectRig);
afterEach(disposeWorkObjectRigs);

function barePath() {
  const scene = new Scene(), node = new Object3D();
  node.name = 'Path'; node.userData.realvirtual = { IKPath: {} }; scene.add(node);
  const registry = new NodeRegistry(), store = new SignalStore(), path = new RVIKPath(node);
  registry.registerNode('Path', node); registry.register('IKPath', 'Path', path);
  const context: ComponentContext = { registry, signalStore: store, scene, root: node,
    transportManager: new RVTransportManager() };
  path.init(context);
  return { path, node, store, registry };
}

function expectDirectSlots(path: RVIKPath, store: SignalStore, registry: NodeRegistry) {
  const slots = resolveBindableSlots(path.node, store, registry);
  for (const field of INPUTS) {
    expect(slotDeclared(path, field), field).toBe('setter');
    expect(slots.find(slot => slot.slot === field)?.kind, field).toBe('direct-property');
  }
  for (const field of OUTPUTS) {
    expect(slotDeclared(path, field), field).toBe('feedback');
    const slot = slots.find(slot => slot.slot === field);
    expect(slot?.kind, field).toBe('direct-feedback');
    if (slot?.kind === 'direct-feedback') expect(slot.source.readFeedbackSlot(field)).toBe(false);
  }
}

it('a bare IKPath exposes all nine direct slots without a robot port and undeclares them on dispose', () => {
  robotTools.current = undefined;
  const h = barePath();
  try {
    expectDirectSlots(h.path, h.store, h.registry);
    expect(h.path.robot).toBeNull(); expect(coupledPathState(h.path)).toBeNull();
    const slot = resolveBindableSlots(h.node, h.store, h.registry).find(slot => slot.slot === 'WorkObjectX');
    if (slot?.kind !== 'direct-property') throw new Error('WorkObjectX must accept a direct command');
    expect(() => slot.command(12)).not.toThrow();
    expect(slotTryRead(h.store, h.path, 'WorkObjectX', null)).toBe(12);
    expect(coupledPathState(h.path)).toBeNull();
  } finally { h.path.dispose(); }
  for (const field of [...INPUTS, ...OUTPUTS]) expect(slotDeclared(h.path, field), field).toBeNull();
});

it('an uncoupled direct command discovers a robot port that arrived after init', () => {
  const port = robotTools.current!;
  robotTools.current = undefined;
  const h = barePath();
  const reapply = vi.spyOn(coupledPathPort, 'reapply').mockImplementation(() => {});
  try {
    const slot = resolveBindableSlots(h.node, h.store, h.registry).find(slot => slot.slot === 'WorkObjectX');
    if (slot?.kind !== 'direct-property') throw new Error('WorkObjectX must accept a direct command');
    slot.command(12); expect(reapply).not.toHaveBeenCalled();
    robotTools.current = port;
    slot.command(13);
    expect(reapply).toHaveBeenCalledExactlyOnceWith(h.path, 'WorkObjectX');
    expect(slotTryRead(h.store, h.path, 'WorkObjectX', null)).toBe(13);
    expect(coupledPathState(h.path)).toBeNull();
  } finally { h.path.dispose(); }
});

it.each(['step', 'reapply'] as const)('all nine direct slots survive coupling and uncoupling via %s', transition => {
  const h = workobjectRig({ direct: true });
  h.registry.register('IKPath', h.prefix, h.path);
  h.path.TrackFault = null; h.path.InSync = null; h.path.reapplyConfig('InSync');
  expectDirectSlots(h.path, h.store, h.registry);
  for (const field of INPUTS) slotCommand(h.path, field, field === 'WorkObjectValid' ? true : 0);
  expect(coupledPathState(h.path)).not.toBeNull();
  expect(h.path.workObjectBound).toBe(true);
  expectDirectSlots(h.path, h.store, h.registry);
  h.path.startPath(); h.until(() => slotFeedbackValue(h.path, 'InSync') === true);
  expect(slotFeedbackValue(h.path, 'InSync')).toBe(true);
  h.path.reset();
  for (const field of INPUTS) slotNeutralize(h.path, field);
  if (transition === 'reapply') h.path.reapplyConfig('WorkObjectX');
  else coupledPathPort.step(h.path, .01);
  expect(coupledPathState(h.path)).toBeNull(); expect(h.path.workObjectBound).toBe(false);
  expectDirectSlots(h.path, h.store, h.registry);
});
