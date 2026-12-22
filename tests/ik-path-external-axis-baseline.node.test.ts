// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 2.7a A (F15): a robot WITHOUT an `ExternalAxis` stays on today's IKPath branch, bit for bit.
 *
 * The golden file `fixtures/ik-path-baseline-2397.json` was recorded on the UNCHANGED IKPath, before the
 * external-axis branch existed (RV_RECORD_IKPATH_BASELINE=1 rewrites it; never do that after a change to the
 * path). The test replays the same paths and compares every per-tick drive position and every run event.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Object3D } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry, type ComponentRef } from '../src/core/engine/rv-node-registry';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { RVIKPath } from '../src/core/engine/rv-ik-path';

const GOLDEN = fileURLToPath(new URL('./fixtures/ik-path-baseline-2397.json', import.meta.url));

interface Scenario { name: string; axes: Array<{ speed: number; accel: number; useAccel: boolean }>; targets: number[][]; speedOverride: number; modes?: string[] }

const SCENARIOS: Scenario[] = [
  { name: 'ptp-synced-no-acceleration', speedOverride: 1,
    axes: [{ speed: 90, accel: 100, useAccel: false }, { speed: 60, accel: 100, useAccel: false }, { speed: 120, accel: 100, useAccel: false }],
    targets: [[40, -20, 10], [-30, 70, 85], [0, 0, 0]] },
  { name: 'ptp-synced-mixed-acceleration-and-override', speedOverride: 0.5,
    axes: [{ speed: 90, accel: 200, useAccel: true }, { speed: 60, accel: 50, useAccel: true }, { speed: 120, accel: 100, useAccel: false }],
    targets: [[100, 30, -45], [20, -80, 60]] },
  // LIN without a solver provider (community): the start of a LIN segment, its fallback event and the PTP replay behind it.
  { name: 'lin-without-solver-falls-back-to-ptp', speedOverride: 1,
    axes: [{ speed: 90, accel: 100, useAccel: false }, { speed: 60, accel: 80, useAccel: true }, { speed: 120, accel: 100, useAccel: false }],
    targets: [[10, 0, 0], [60, -40, 30], [-20, 25, 5]], modes: ['PointToPoint', 'Linear', 'Linear'] },
  { name: 'ptp-unsynced-with-acceleration', speedOverride: 1,
    axes: [{ speed: 90, accel: 200, useAccel: true }, { speed: 60, accel: 50, useAccel: true }, { speed: 120, accel: 100, useAccel: false }],
    targets: [[100, 30, -45], [20, -80, 60]], modes: ['PointToPointUnsynced', 'PointToPointUnsynced'] },
];

function record(scn: Scenario): { ticks: number[][]; events: Array<[string, number | null, string | null]> } {
  const store = new SignalStore();
  const registry = new NodeRegistry();
  const robotNode = new Object3D(); robotNode.name = 'Robot'; setNodeId(robotNode, 'robot');
  registry.registerDocument(robotNode); registry.registerNode('Robot', robotNode);
  const ref = (node: Object3D, path: string, type: string): ComponentRef => {
    registry.registerNode(path, node);
    registry.registerNodeId(node);
    return { type: 'ComponentReference', address: registry.getAddressForNode(node)!, componentType: `realvirtual.${type}` };
  };
  const drives: RVDrive[] = [];
  const axisRefs: ComponentRef[] = [];
  scn.axes.forEach((a, i) => {
    const p = `Robot/a${i}`;
    const node = new Object3D(); node.name = `a${i}`; setNodeId(node, `joint-${i}`); robotNode.add(node);
    const d = new RVDrive(node);
    d.Direction = DriveDirection.RotationZ; d.StartPosition = 0; d.TargetSpeed = a.speed;
    d.Acceleration = a.accel; d.UseAcceleration = a.useAccel; d.UseLimits = false;
    d.initDrive();
    registry.register('Drive', p, d); drives.push(d); axisRefs.push(ref(node, p, 'Drive'));
  });
  robotNode.userData.realvirtual.RobotIK = { Axis: axisRefs };
  const pathNode = new Object3D(); pathNode.name = 'Path'; setNodeId(pathNode, 'path'); robotNode.add(pathNode);
  registry.registerNode('Robot/Path', pathNode); registry.registerNodeId(pathNode);
  const targetRefs: ComponentRef[] = [];
  scn.targets.forEach((axisPos, idx) => {
    const tp = `Robot/Path/T${idx}`;
    const tn = new Object3D(); tn.name = `T${idx}`; setNodeId(tn, `target-${idx}`); pathNode.add(tn);
    const t = new RVIKTarget(tn); t.AxisPos = axisPos; t.SpeedToTarget = 1;
    if (scn.modes) t.InterpolationToTarget = scn.modes[idx] as typeof t.InterpolationToTarget;
    t.init({ registry, signalStore: store } as unknown as ComponentContext);
    registry.register('IKTarget', tp, t); targetRefs.push(ref(tn, tp, 'IKTarget'));
  });
  pathNode.userData.realvirtual.IKPath = { Path: targetRefs };
  const path = new RVIKPath(pathNode);
  path.SpeedOverride = scn.speedOverride;
  path.init({ registry, signalStore: store, scene: new Object3D() as never, transportManager: new RVTransportManager(), root: robotNode } as ComponentContext);
  registry.register('IKPath', 'Robot/Path', path);
  const events: Array<[string, number | null, string | null]> = [];
  path.addRunListener((e) => events.push([e.type, e.index ?? null, e.reason ?? null]));
  path.startPath();
  const ticks: number[][] = [];
  const dt = 0.02;
  let after = 0;
  for (let n = 0; n < 4000 && after < 5; n++) {
    path.fixedUpdate(dt);
    for (const d of drives) d.update(dt);
    ticks.push(drives.map((d) => d.currentPosition));   // EXACT: bit identity, never rounded
    if (path.PathIsFinished) after++;
  }
  return { ticks, events };
}

describe('plan-2397 2.7a A: IKPath without an external axis is bit-identical to the recorded baseline', () => {
  const recorded = Object.fromEntries(SCENARIOS.map((s) => [s.name, record(s)]));
  if (process.env.RV_RECORD_IKPATH_BASELINE === '1') writeFileSync(GOLDEN, JSON.stringify(recorded));

  it('has a recorded baseline', () => { expect(existsSync(GOLDEN)).toBe(true); });
  for (const scn of SCENARIOS) {
    it(`${scn.name}: every per-tick position (exact doubles) and run event equals the baseline`, () => {
      const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'))[scn.name];
      expect(golden.events.length).toBeGreaterThan(2);
      expect(recorded[scn.name].events).toEqual(golden.events);
      expect(recorded[scn.name].ticks).toEqual(golden.ticks);
    });
  }
});
