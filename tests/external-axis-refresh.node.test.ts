// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2 review #8: edits of components that are NOT part of the rail link must not cancel a running rail
 * path; a change of the link itself must (named). Real RVExternalAxis component on the rail rig, driven by events.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { buildRig, externalAxisRobotRef, RAIL, SIX } from './helpers/external-axis-rig';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';

beforeEach(() => { releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { resetExternalAxisLinks(); });

function setup() {
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }], false);
  const handlers = new Map<string, Array<(e: never) => void>>();
  const events = {
    on: (name: string, fn: (e: never) => void) => { (handlers.get(name) ?? handlers.set(name, []).get(name)!).push(fn); return () => undefined; },
    emit: (name: string, e: unknown) => { for (const fn of handlers.get(name) ?? []) fn(e as never); },
  };
  rig.railNode.userData.realvirtual.ExternalAxis = { Robot: externalAxisRobotRef(rig), Role: 'RobotBase' };
  const axis = new RVExternalAxis(rig.railNode);
  rig.registry.register('ExternalAxis', 'Rail', axis);
  axis.init({ ...rig.context, events } as unknown as ComponentContext);
  return { rig, axis, events };
}

describe('the rail link survives foreign edits (review 2397 #8)', () => {
  it('a field change of a FOREIGN Drive / RobotIK / ExternalAxis mid-run: same link object, no cancel, the path arrives', () => {
    const { rig, events } = setup();
    const link = externalAxisOf(rig.path.robot!);
    expect(link).not.toBeNull();
    rig.path.startPath();
    for (let i = 0; i < 10; i++) rig.tick(0.01);
    expect(rig.path.externalAxisMotionActive).toBe(true);
    events.emit('component-field-changed', { nodePath: 'Some/Other/Conveyor', componentType: 'Drive', fieldName: 'TargetSpeed' });
    events.emit('component-field-changed', { nodePath: 'Other/Robot', componentType: 'RobotIK', fieldName: 'WristType' });
    events.emit('component-field-changed', { nodePath: 'Other/Rail', componentType: 'ExternalAxis', fieldName: 'Role' });
    expect(externalAxisOf(rig.path.robot!)).toBe(link);
    rig.run();
    expect(rig.path.PathIsFinished).toBe(true);
    expect(rig.events.map(e => e.type)).toEqual(['started', 'target-reached', 'finished']);
    expect(rig.rail.currentPosition).toBeCloseTo(1500, 9);
  });

  it('an edit of an own field that leaves the link unchanged (Drive limits of the rail) keeps the link object too', () => {
    const { rig, events } = setup();
    const link = externalAxisOf(rig.path.robot!);
    rig.path.startPath();
    for (let i = 0; i < 5; i++) rig.tick(0.01);
    events.emit('component-field-changed', { nodePath: 'Rail', componentType: 'Drive', fieldName: 'UpperLimit' });
    expect(externalAxisOf(rig.path.robot!)).toBe(link);
    rig.run();
    expect(rig.events.some(e => e.type === 'cancelled')).toBe(false);
  });

  it('counter-check: changing the OWN assignment (Robot reference removed) cancels the running path by name', () => {
    const { rig, events } = setup();
    rig.path.startPath();
    for (let i = 0; i < 10; i++) rig.tick(0.01);
    rig.railNode.userData.realvirtual.ExternalAxis.Robot = null;
    events.emit('component-field-changed', { nodePath: 'Rail', componentType: 'ExternalAxis', fieldName: 'Robot' });
    expect(externalAxisOf(rig.path.robot!)).toBeNull();
    expect(rig.events.at(-1)?.type).toBe('cancelled');
    expect(rig.path.externalAxisMotionActive).toBe(false);
  });
});
