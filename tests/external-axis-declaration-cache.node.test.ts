// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { setDeferredComponentHandler, clearDeferredComponentHandler } from '../src/core/engine/rv-component-types';
import { buildRig, externalAxisRobotRef, SIX, RAIL } from './helpers/external-axis-rig';

const invalidatingEvents = [
  'layout-content-added', 'layout-content-removed', 'placements-materialized',
  'editor-structure-changed', 'component-reloaded', 'component-field-changed',
] as const;

function setup() {
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }], false);
  const bus = new EventEmitter<ViewerEvents>();
  const subscriptions = vi.spyOn(bus, 'on');
  const robot = rig.path.robot!;
  robot.init({ ...rig.context, events: bus });
  const declaration = new Object3D();
  declaration.name = 'ExternalAxisDeclaration';
  declaration.userData.realvirtual = {
    ExternalAxis: { Robot: externalAxisRobotRef(rig) },
  };
  const emit = (event: typeof invalidatingEvents[number], componentType = 'ExternalAxis') => {
    bus.emit(event, { root: declaration, nodePath: 'Robot', source: 'asset-editor', componentType, fieldName: 'Robot' });
  };
  const cleanup = () => { rig.path.dispose(); robot.dispose(); subscriptions.mockRestore(); };
  return { rig, robot, bus, subscriptions, declaration, emit, cleanup };
}

describe('ExternalAxis declaration cache', () => {
  it.each(invalidatingEvents)('invalidates additions and removals after %s', event => {
    const { rig, robot, declaration, emit, cleanup } = setup();
    try {
      expect(robot.externalAxisDeclared()).toBe(false);
      rig.railNode.add(declaration);
      expect(robot.externalAxisDeclared()).toBe(false);
      emit(event);
      expect(robot.externalAxisDeclared()).toBe(true);

      // A removed declaration is never served from the cache: the cached node is checked to still hang in the scene,
      // so the answer is right at once, without an event (a stale "declared" would hold a path back for nothing).
      declaration.removeFromParent();
      expect(robot.externalAxisDeclared()).toBe(false);
      emit(event);
      expect(robot.externalAxisDeclared()).toBe(false);
    } finally { cleanup(); }
  });

  it.each(['ExternalAxis', 'ExternalAxis_1'])('ignores Drive field edits and invalidates %s edits', componentType => {
    const { rig, robot, declaration, emit, cleanup } = setup();
    const scan = vi.spyOn(rig.railNode, 'traverse');
    try {
      expect(robot.externalAxisDeclared()).toBe(false);
      rig.railNode.add(declaration);
      emit('component-field-changed', 'Drive');
      expect(robot.externalAxisDeclared()).toBe(false);
      expect(scan).toHaveBeenCalledTimes(1);
      emit('component-field-changed', componentType);
      expect(robot.externalAxisDeclared()).toBe(true);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally { scan.mockRestore(); cleanup(); }
  });

  it('unsubscribes every robot listener on dispose', () => {
    const { robot, bus, subscriptions, emit, cleanup } = setup();
    const off = vi.spyOn(bus, 'off');
    try {
      const listeners = subscriptions.mock.calls.slice();
      expect(listeners.map(([event]) => event)).toEqual(['model-cleared', ...invalidatingEvents]);
      robot.dispose();
      expect(off).toHaveBeenCalledTimes(7);
      for (const [event, listener] of listeners) expect(off).toHaveBeenCalledWith(event, listener);
      // Each exact callback was removed through the real emitter's off implementation.
      expect(robot.externalAxisDeclared()).toBe(false);
      for (const event of invalidatingEvents) expect(() => emit(event)).not.toThrow();
      expect(robot.externalAxisDeclared()).toBe(false);
    } finally { off.mockRestore(); cleanup(); }
  });

  it('removes every robot subscription and its cached declarations on model clear', () => {
    const { rig, robot, bus, declaration, emit, subscriptions, cleanup } = setup();
    // Track actual emitter membership, including the state before init, without relying on garbage collection timing.
    const counts = () => {
      const listeners = (bus as unknown as { listeners: Map<string, Set<unknown>> }).listeners;
      return ['model-cleared', ...invalidatingEvents].map(event => listeners.get(event)?.size ?? 0);
    };
    try {
      const initialized = counts();
      expect(initialized).toEqual(Array(7).fill(1));
      robot.dispose();
      const beforeInit = counts();
      expect(beforeInit).toEqual(Array(7).fill(0));
      robot.init({ ...rig.context, events: bus });
      expect(counts()).toEqual(initialized);
      rig.railNode.add(declaration);
      emit('editor-structure-changed');
      expect(robot.externalAxisDeclared()).toBe(true);
      const callbacks = subscriptions.mock.calls.slice(-7);
      const off = vi.spyOn(bus, 'off');
      try {
        bus.emit('model-cleared');
        expect(counts()).toEqual(beforeInit);
        for (const [event, listener] of callbacks) expect(off).toHaveBeenCalledWith(event, listener);
        expect(robot.externalAxisDeclared()).toBe(false);
        // Reinitialization must not reuse the old, populated cache.
        declaration.removeFromParent();
        robot.init({ ...rig.context, events: bus });
        expect(robot.externalAxisDeclared()).toBe(false);
      } finally { off.mockRestore(); }
    } finally { cleanup(); }
  });

  it('scans the scene once while an IKPath waits, until an invalidation event arrives', () => {
    const { rig, robot, declaration, emit, cleanup } = setup();
    const handler = { anyDeferred: () => true, isDeferred: () => true, defer: () => {}, activationState: () => 'loading' };
    rig.railNode.add(declaration);
    emit('editor-structure-changed');
    setDeferredComponentHandler(handler);
    const scan = vi.spyOn(rig.railNode, 'traverse');
    try {
      rig.path.startPath();
      for (let i = 0; i < 30; i++) {
        rig.tick(0.01);
        expect(robot.externalAxisDeclared()).toBe(true);
      }
      // A held start is not a running path: nothing started, nothing moved, the start is retried by the poll.
      expect(rig.path.PathIsActive).toBe(false);
      expect(rig.events).toEqual([]);
      expect(rig.joints[0].currentPosition).toBe(0);
      expect(rig.rail.currentPosition).toBe(0);
      expect(scan).toHaveBeenCalledTimes(1);
      emit('editor-structure-changed');
      expect(robot.externalAxisDeclared()).toBe(true);
      expect(scan).toHaveBeenCalledTimes(2);
      rig.tick(0.01);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally { scan.mockRestore(); clearDeferredComponentHandler(handler); cleanup(); }
  });
});
