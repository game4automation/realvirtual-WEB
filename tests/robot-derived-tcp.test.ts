// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
import { Group } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-rig';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { robotToolTcpProvider, setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { body, loadRobot, robots, robotTree, tcpNode, tcpViewer, toolUrl } from './helpers/robot-tool-tcp-viewer-fixture';
import { register } from '@rv-private/features/robot-tool-tcp.register';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  setRobotToolTcpProvider(null); resetProblemsForTests();
});
async function viewer(feature = true) { const h = await tcpViewer(feature); cleanups.push(() => h.dispose()); return h; }
async function tool(ports = 1, offset = .2) { const url = await toolUrl(ports, offset); cleanups.push(() => URL.revokeObjectURL(url)); return url; }

describe('plan-2439 9.1: real viewer tool TCP', () => {
  it('activates on RobotIK before its first chain access, then reloads tool -> own TCP -> flange', async () => {
    const h = await viewer(), url = await tool();
    expect(h.viewer.features.isActive('robot-tool-tcp')).toBe(false);
    const firstProviders: unknown[] = [];
    const original = RVRobotIK.prototype.getJointChain;
    vi.spyOn(RVRobotIK.prototype, 'getJointChain').mockImplementation(function (this: RVRobotIK) {
      firstProviders.push(robotToolTcpProvider()); return original.call(this);
    });
    const robot = await loadRobot(h, url), registry = h.viewer.registry!;
    expect(firstProviders.length).toBeGreaterThan(0); expect(firstProviders.every(Boolean)).toBe(true);
    expect(h.viewer.features.isActive('robot-tool-tcp')).toBe(true);
    const port = registry.getNodeByAddress('tool-tcp-0', 'socket')!;
    expect(port).not.toBeNull(); expect(robot.getTcpNode()).toBe(port);
    const next = await loadRobot(h, url);
    expect(next).not.toBe(robot); expect(next.getTcpNode()).not.toBe(port);
    expect(next.getTcpNode()).toBe(h.viewer.registry!.getNodeByAddress('tool-tcp-0', 'socket'));
    expect((await loadRobot(h)).getTcpNode()).toBe(h.viewer.registry!.getNodeByAddress('tcp', ''));
    expect((await loadRobot(h, undefined, { own: false })).getTcpNode()).toBeNull();
  });

  it('empty ToolSocket keeps the authored chain bit for bit with loaded tool content', async () => {
    const h = await viewer(), robot = await loadRobot(h, await tool(), { declared: false });
    const own = h.viewer.registry!.getNodeByAddress('tcp', '')!;
    expect(robot.getTcpNode()).toBe(own); robot.invalidateKinematics();
    const baseline = chainFromAxisDrives(robot.node, robot.getAxisDrives(), own, h.viewer.drives)!;
    expect(chainFk(robot.getJointChain()!, [32, -48, 61, -93, 54, 90]).tcp)
      .toEqual(chainFk(baseline, [32, -48, 61, -93, 54, 90]).tcp);
    expect(getProblems().filter(p => p.code.startsWith('tool-'))).toEqual([]);
  });

  it('a chain warmed before feature activation rechecks when its provider arrives', async () => {
    const h = await viewer(false), robot = await loadRobot(h, await tool());
    const previous = robot.getJointChain(); expect(previous).not.toBeNull();
    expect(robot.getTcpNode()).toBe(h.viewer.registry!.getNodeByAddress('tcp', ''));
    await register(h.viewer);
    const invalidate = vi.spyOn(robot, 'invalidateKinematics');
    await h.viewer.features.ensure('robot-tool-tcp', 'component:RobotIK');
    const chain = robot.getJointChain(); expect(chain).not.toBe(previous);
    expect(robot.getTcpNode()).toBe(h.viewer.registry!.getNodeByAddress('tool-tcp-0', 'socket'));
    expect(robot.getJointChain()).toBe(chain); expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('ModelCache activates a placement-only RobotIK before its first chain and keeps two tools separate', async () => {
    const h = await viewer(), a = await tool(1, .2), b = await tool(1, .6);
    const bytes = await objectToGlb(robotTree());
    const robotUrl = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
    cleanups.push(() => URL.revokeObjectURL(robotUrl));
    const world = new Group(); world.name = 'World'; body(world);
    [a, b].forEach((url, i) => world.add(tcpNode(`Robot${i}`, `robot-${i}`, {
      AssetReference: { assetId: robotUrl, path: robotUrl },
      AssetOverrides: { byAddress: { '#socket': { AssetReference: { assetId: url, path: url } } } },
    })));
    const observed: unknown[] = [], original = RVRobotIK.prototype.getJointChain;
    vi.spyOn(RVRobotIK.prototype, 'getJointChain').mockImplementation(function (this: RVRobotIK) {
      observed.push(robotToolTcpProvider()); return original.call(this);
    });
    await h.viewer.loadModel('world.glb', { data: await objectToGlb(world) });
    await h.viewer.whenSceneReady();
    expect(observed.length).toBeGreaterThan(0); expect(observed.every(Boolean)).toBe(true);
    const all = robots(h); expect(all).toHaveLength(2);
    const ports = all.map(robot => robot.getTcpNode()!);
    expect(ports[0]).not.toBe(ports[1]);
    expect(ports.map(p => p.position.x).sort()).toEqual([expect.closeTo(.2), expect.closeTo(.6)]);
    for (const robot of all) {
      const occurrence = h.viewer.registry!.contentOccurrenceOf(robot.node);
      expect(robot.getTcpNode()).toBe(h.viewer.registry!.getNodeByAddress('tool-tcp-0', `${occurrence}/socket`));
    }
  });
});
