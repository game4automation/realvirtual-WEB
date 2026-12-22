// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2 (test 9.3): the ExternalAxis component assigns a rail drive to a RobotIK, the diagnoses are
 * named, F0 and Basis(e) are computed analytically (also under a scaled parent chain), a robot without an
 * ExternalAxis stays untouched (F15).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry, type ComponentRef } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import {
  externalAxisLimits, externalAxisLinkOf, resetExternalAxisLinks,
} from '../src/core/engine/rv-external-axis-registry';
import { externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { EXTERNAL_AXIS_CONFIG_CODE } from '../src/core/hmi/external-axis-problems';
import { chainLengthMm, computeExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';

const robotRef = (registry: NodeRegistry, node: Object3D): ComponentRef => ({
  type: 'ComponentReference', address: registry.getAddressForNode(node)!, componentType: 'realvirtual.RobotIK',
});

interface Cell {
  registry: NodeRegistry; robot: RVRobotIK; rail: RVDrive; axis: RVExternalAxis; context: ComponentContext;
  parent: Object3D; railNode: Object3D; robotNode: Object3D;
}

/** parent (own scale/rotation) > rail drive node > robot node. */
function cell(opts: { direction?: DriveDirection; limits?: boolean; parentScale?: number; carried?: boolean; robotRef?: boolean;
  parentScaleXyz?: [number, number, number]; railScaleXyz?: [number, number, number]; railYaw?: number; reverse?: boolean; offset?: number } = {}): Cell {
  const store = new SignalStore();
  const registry = new NodeRegistry();
  const parent = new Object3D(); parent.name = 'Cell';
  if (opts.parentScale) parent.scale.setScalar(opts.parentScale);
  if (opts.parentScaleXyz) parent.scale.set(...opts.parentScaleXyz);
  parent.position.set(1, 2, 3);
  parent.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.7);
  const railNode = new Object3D(); railNode.name = 'Rail';
  railNode.position.set(0.5, 0, 0.25);
  if (opts.railScaleXyz) railNode.scale.set(...opts.railScaleXyz);
  if (opts.railYaw) railNode.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), opts.railYaw);
  parent.add(railNode);
  const rail = new RVDrive(railNode);
  rail.Direction = opts.direction ?? DriveDirection.LinearX;
  rail.StartPosition = 0; rail.UseLimits = opts.limits !== false; rail.LowerLimit = 0; rail.UpperLimit = 3000;
  rail.ReverseDirection = opts.reverse === true; rail.Offset = opts.offset ?? 0;
  rail.initDrive();
  registry.register('Drive', 'Cell/Rail', rail);

  const robotNode = new Object3D(); robotNode.name = 'Robot';
  robotNode.position.set(0.1, 0.2, 0.3);
  robotNode.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), 0.4);
  (opts.carried === false ? parent : railNode).add(robotNode);
  robotNode.userData.realvirtual = { RobotIK: { Axis: [] } };
  setNodeId(parent, 'cell'); setNodeId(railNode, 'rail'); setNodeId(robotNode, 'robot');
  registry.registerDocument(parent);
  const robot = new RVRobotIK(robotNode);
  robot.init({ registry, signalStore: store, scene: new Object3D() as never, root: robotNode } as unknown as ComponentContext);
  registry.registerNode('Cell', parent); registry.registerNode('Cell/Rail', railNode); registry.registerNode('Cell/Rail/Robot', robotNode);
  registry.register('RobotIK', 'Cell/Rail/Robot', robot);

  railNode.userData.realvirtual.ExternalAxis = { Robot: opts.robotRef === false ? null : robotRef(registry, robotNode), Role: 'RobotBase' };
  const axis = new RVExternalAxis(railNode);
  const context = { registry, signalStore: store, scene: new Object3D() as never, root: parent } as unknown as ComponentContext;
  parent.updateMatrixWorld(true);
  return { registry, robot, rail, axis, context, parent, railNode, robotNode };
}

const problems = () => getProblems().filter(p => p.code === EXTERNAL_AXIS_CONFIG_CODE);

beforeEach(() => { resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { resetExternalAxisLinks(); });

describe('ExternalAxis assignment', () => {
  it('registers a usable link for a linear rail that carries the robot, with the rail limits', () => {
    const c = cell();
    c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
    c.axis.init(c.context);
    const link = externalAxisOf(c.robot);
    expect(link).not.toBeNull();
    expect(link!.drive).toBe(c.rail);
    expect(externalAxisLimits(link!)).toEqual({ lowerMm: 0, upperMm: 3000 });
    expect(problems()).toHaveLength(0);
    c.axis.dispose();
    expect(externalAxisOf(c.robot)).toBeNull();
  });

  it('a rotary drive is named: drive-not-linear, and the engine does not get a link', () => {
    const c = cell({ direction: DriveDirection.RotationZ });
    c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
    c.axis.init(c.context);
    expect(externalAxisOf(c.robot)).toBeNull();
    expect(externalAxisLinkOf(c.robot)?.unusable).toBe('drive-not-linear');
    expect(problems()[0].detail).toMatch(/drive-not-linear/);
  });

  it('a robot that the rail does not carry is named: robot-not-carried', () => {
    const c = cell({ carried: false });
    c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
    c.axis.init(c.context);
    expect(externalAxisOf(c.robot)).toBeNull();
    expect(externalAxisLinkOf(c.robot)?.unusable).toBe('robot-not-carried');
    expect(problems()[0].detail).toMatch(/robot-not-carried/);
  });

  it('a rail without limits stays usable (Fixed and replay) but warns that Auto needs the limits', () => {
    const c = cell({ limits: false });
    c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
    c.axis.init(c.context);
    expect(externalAxisOf(c.robot)).not.toBeNull();
    expect(externalAxisLimits(externalAxisOf(c.robot)!)).toBeNull();
    expect(problems()[0].detail).toMatch(/Auto needs rail limits/);
  });

  it('an empty Robot reference is named: robot-unresolved', () => {
    const c = cell({ robotRef: false });
    c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
    c.axis.init(c.context);
    expect(externalAxisOf(c.robot)).toBeNull();
    expect(problems()[0].detail).toMatch(/robot-unresolved/);
  });

  it('a second external axis on the same robot is refused by name and the first stays in charge', () => {
    const first = cell();
    first.registry.register('ExternalAxis', 'Cell/Rail', first.axis);
    first.axis.init(first.context);
    const second = new RVExternalAxis(first.robotNode);   // a second ExternalAxis node pointing at the same robot
    first.robotNode.userData.realvirtual.ExternalAxis = { Robot: robotRef(first.registry, first.robotNode), Role: 'RobotBase' };
    second.init(first.context);
    expect(externalAxisOf(first.robot)!.drive).toBe(first.rail);
    expect(problems().some(p => /multiple-axes/.test(p.detail))).toBe(true);
  });
});

describe('F0 and Basis(e) (F1) under a scaled and rotated parent chain', () => {
  for (const scale of [1, 0.001, 2.5]) {
    it(`parent scale ${scale}: the base at rail value e equals F0 * Trans(direction * e * unitsPerMm)`, () => {
      const c = cell({ parentScale: scale });
      c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
      c.axis.init(c.context);
      const link = externalAxisOf(c.robot)!;
      const frame = computeExternalAxisFrame(link)!;
      expect(frame).not.toBeNull();
      for (const e of [0, 100, 1234.5, 3000]) {
        c.rail.currentPosition = e; c.rail.applyToNode();
        c.parent.updateMatrixWorld(true);
        const base = new Matrix4().copy(frame.f0World).invert().multiply(c.robotNode.matrixWorld);
        const pos = new Vector3().setFromMatrixPosition(base);
        const k = e * frame.unitsPerMm;
        expect(pos.x).toBeCloseTo(frame.direction[0] * k, 9);
        expect(pos.y).toBeCloseTo(frame.direction[1] * k, 9);
        expect(pos.z).toBeCloseTo(frame.direction[2] * k, 9);
        const q = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(base));
        expect(Math.abs(q.w)).toBeCloseTo(1, 9);
      }
      // F0 is the robot node at rail value 0 (drive position 0)
      c.rail.currentPosition = 0; c.rail.applyToNode(); c.parent.updateMatrixWorld(true);
      expect(frame.f0World.elements.every((v, i) => Math.abs(v - c.robotNode.matrixWorld.elements[i]) < 1e-9)).toBe(true);
      // one rail millimetre is one real millimetre of travel in the world
      c.rail.currentPosition = 1000; c.rail.applyToNode(); c.parent.updateMatrixWorld(true);
      const moved = new Vector3().setFromMatrixPosition(c.robotNode.matrixWorld)
        .distanceTo(new Vector3().setFromMatrixPosition(frame.f0World));
      expect(moved).toBeCloseTo(1, 6);
    });
  }
});

describe('F0 and Basis(e) for rotated, mirrored, reversed, offset and non-uniformly scaled rails (9.3, review 2397)', () => {
  const variants: Array<[string, Parameters<typeof cell>[0]]> = [
    ['rail node with a 90 degree home rotation', { railYaw: Math.PI / 2 }],
    ['mirrored parent (negative scale)', { parentScaleXyz: [-1, 1, 1] }],
    ['ReverseDirection', { reverse: true }],
    ['Drive.Offset 250 mm', { offset: 250 }],
    ['non-uniform parent scale (0.5, 2, 1)', { parentScaleXyz: [0.5, 2, 1] }],
    ['non-uniform rail node scale (2, 0.5, 1) with a home rotation', { railScaleXyz: [2, 0.5, 1], railYaw: 0.6 }],
    ['all at once', { railYaw: 0.9, reverse: true, offset: 120, parentScaleXyz: [-0.5, 2, 1], railScaleXyz: [1.5, 1, 0.7] }],
  ];
  for (const [name, opts] of variants) {
    it(`${name}: the base at rail value e is F0 translated along the rail; one rail mm is one real mm; a chain vector converts to physical mm`, () => {
      const c = cell({ direction: DriveDirection.LinearX, ...opts });
      c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
      c.axis.init(c.context);
      const link = externalAxisOf(c.robot)!;
      expect(link, name).not.toBeNull();
      const frame = computeExternalAxisFrame(link)!;
      expect(frame, name).not.toBeNull();
      for (const e of [0, 400, 1234.5, 3000]) {
        c.rail.currentPosition = e; c.rail.applyToNode(); c.parent.updateMatrixWorld(true);
        const base = new Matrix4().copy(frame.f0World).invert().multiply(c.robotNode.matrixWorld);
        const k = e * frame.unitsPerMm;
        // linear part identity (only a translation along the rail), translation = direction * e * unitsPerMm
        const el = base.elements;
        [0, 5, 10].forEach(i => expect(el[i], `${name} diag ${i}`).toBeCloseTo(1, 9));
        [1, 2, 4, 6, 8, 9].forEach(i => expect(Math.abs(el[i]), `${name} off-diag ${i}`).toBeLessThan(1e-9));
        expect(el[12]).toBeCloseTo(frame.direction[0] * k, 8);
        expect(el[13]).toBeCloseTo(frame.direction[1] * k, 8);
        expect(el[14]).toBeCloseTo(frame.direction[2] * k, 8);
      }
      c.rail.currentPosition = 0; c.rail.applyToNode(); c.parent.updateMatrixWorld(true);
      expect(frame.f0World.elements.every((v, i) => Math.abs(v - c.robotNode.matrixWorld.elements[i]) < 1e-9), name).toBe(true);
      // one rail mm of travel = one real mm in the world, in the rail's own direction (the drive position is physical mm)
      const at = (mm: number): Vector3 => { c.rail.currentPosition = mm; c.rail.applyToNode(); c.parent.updateMatrixWorld(true); return new Vector3().setFromMatrixPosition(c.robotNode.matrixWorld); };
      expect(at(1000).distanceTo(at(0)), name).toBeCloseTo(1, 6);
      // a chain vector of any direction converts to physical mm through the full linear part of F0 (REVIEW 2397 #1)
      for (const v of [[0.1, 0, 0], [0, 0.1, 0], [0, 0, 0.1], [0.03, -0.07, 0.05]]) {
        const a = new Vector3().applyMatrix4(frame.f0World);
        const b = new Vector3(v[0], v[1], v[2]).applyMatrix4(frame.f0World);
        expect(chainLengthMm(frame, v[0], v[1], v[2]), `${name} vector ${v}`).toBeCloseTo(a.distanceTo(b) * 1000, 6);
      }
    });
  }

  it('the old rail-direction factor would be wrong for a non-uniform scale (the case discriminates)', () => {
    const c = cell({ parentScaleXyz: [0.5, 2, 1] });
    c.registry.register('ExternalAxis', 'Cell/Rail', c.axis);
    c.axis.init(c.context);
    const frame = computeExternalAxisFrame(externalAxisOf(c.robot)!)!;
    const oldFactor = (len: number): number => len / (frame.unitsPerMm * 1000) * 1000;
    // a path of 0.1 chain units along a direction the rail does not run in: the rail-direction factor misses the physical length
    const physical = chainLengthMm(frame, 0, 0.1, 0);
    expect(Math.abs(physical - oldFactor(0.1))).toBeGreaterThan(1);
  });
});

describe('a robot without an ExternalAxis (F15)', () => {
  it('has no link, no rail drive and is not touched by the registry', () => {
    const c = cell();
    expect(externalAxisOf(c.robot)).toBeNull();
    expect(externalAxisLinkOf(c.robot)).toBeNull();
  });
});
