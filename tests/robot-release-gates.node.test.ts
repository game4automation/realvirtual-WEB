// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import releaseGates from '../release-gates.json';
import { RVDrive } from '../src/core/engine/rv-drive';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { acquireRobotMotion, releaseRobotMotion, followerHandoverPort } from '../src/core/engine/rv-robot-motion-epoch';
import { pieperConfigurationOf, rememberPointConfiguration, pointConfigurationOf } from '../src/core/engine/rv-ik-arm-configuration';
import { boundIKPointRobots, registerIKPointBindingProvider, shouldRetargetIKPoint } from '../src/core/engine/rv-ik-point-binding';
import { robotToolTcpProvider, setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { warnRobotPositionFollowers } from '../src/core/engine/rv-robot-follower-warning';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { TransformCommitContext } from '../src/core/engine/rv-transform-commit-types';
import type { RVViewer } from '../src/core/rv-viewer';
import { ensureCoordinatedMotionInspector } from '../src/core/hmi/rv-ikpath-coordinated-inspector';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';

afterEach(() => { setRobotToolTcpProvider(null); resetProblemsForTests(); vi.unstubAllGlobals(); });
const release = (gate: string, on: boolean) => vi.stubGlobal('__RV_RELEASED_GATES__', on ? [gate] : []);

it.each([false, true])('robot.coordinatedMotionUi: inspector group is editable=%s without changing stored wiring', on => {
  release('robot.coordinatedMotionUi', on);
  ensureCoordinatedMotionInspector();
  const data = { SignalHold: { type: 'ComponentReference', address: '#hold', componentType: 'PLCOutputBool' } };
  const original = structuredClone(data);
  const presentation = fieldRendererRegistry.groupPresentationFor('IKPath', data, new Set());
  expect(presentation?.readOnly ?? false).toBe(!on);
  if (!on) {
    expect(presentation?.visible).toBe(true);
    expect(presentation?.collapsedByDefault).toBe(true);
    expect(presentation?.title).toContain('use ST');
  }
  expect(data).toEqual(original);
});

it.each([false, true])('robot.toolSocket: derived TCP provider available=%s', on => {
  release('robot.toolSocket', on);
  const provider = vi.fn(() => ({ node: new Object3D(), changed: true }));
  setRobotToolTcpProvider(provider);
  expect(robotToolTcpProvider()).toBe(on ? provider : null);
  expect(provider).not.toHaveBeenCalled();
});

it.each([false, true])('robot.armConfiguration: diagnostic solver and point metadata available=%s', on => {
  release('robot.armConfiguration', on);
  const node = new Object3D(); node.userData.realvirtual = { IKTarget: { AxisPos: [20, 30] } };
  const configuration = { solver: 'pieper' as const, branch: 0 };
  expect(pieperConfigurationOf([{ reachable: true, angles: [20, 30] }], [20, 30])).toEqual(on ? configuration : undefined);
  rememberPointConfiguration(node, configuration, [20, 30], node.position.toArray(), node.quaternion.toArray());
  expect(pointConfigurationOf(node)).toEqual(on ? configuration : undefined);
  expect(node.userData.realvirtual.IKTarget).toEqual({ AxisPos: [20, 30] });
});

it.each([false, true])('robot.pointBinding: provider registration active=%s', on => {
  release('robot.pointBinding', on);
  const registry = new NodeRegistry(), node = new Object3D(), robot = { node: new Object3D() } as RVRobotIK;
  const provider = { robot: vi.fn(() => robot), retarget: vi.fn(() => false) };
  const off = registerIKPointBindingProvider(provider);
  try {
    expect(boundIKPointRobots(registry, node)).toEqual(on ? [robot] : []);
    expect(shouldRetargetIKPoint(registry, {} as TransformCommitContext)).toBe(!on);
    expect(provider.robot).toHaveBeenCalledTimes(on ? 1 : 0);
  } finally { off(); }
  expect(boundIKPointRobots(registry, node)).toEqual([]);
});

it('hands over a robot axis and warns about unresolved followers with no released gates', () => {
  expect(Object.keys(releaseGates.gates)).not.toContain('robot.followerHandover');
  expect(Object.keys(releaseGates.gates)).not.toContain('robot.followerWarning');
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const registry = new NodeRegistry(), node = new Object3D(), drive = new Object3D();
  registry.registerNode('Robot', node); registry.registerNode('Robot/Axis', drive);
  const axis = new RVDrive(drive), follower = new RVDriveFollowPosition(drive);
  axis.driveBehaviors.push(follower);
  const robot = { node, getAxisDrives: () => [axis] } as RVRobotIK;
  acquireRobotMotion([axis], robot, 'editor');
  expect(followerHandoverPort.update(follower, axis, false)).toBe(true);
  axis.currentPosition = 37;
  releaseRobotMotion([axis], robot);
  expect(followerHandoverPort.update(follower, axis, false)).toBe(false);
  expect(follower.holdPosition).toBe(37);

  const binding = { node: drive, Position: 'J1.Setpoint', followedDrive: null as RVDrive | null };
  registry.register('Drive_FollowPosition', 'Robot/Axis', binding);
  const warnings = () => getProblems().filter(p => p.code === 'robot-follower-handover');
  warnRobotPositionFollowers(registry, robot);
  expect(warnings()).toHaveLength(1);
  binding.followedDrive = axis;
  warnRobotPositionFollowers(registry, robot);
  expect(warnings()).toHaveLength(0);
});

it.each([false, true])('robot.pointGizmo: feature registers its transform participant=%s', async on => {
  vi.resetModules(); release('robot.pointGizmo', on);
  await import('../src/core/engine/rv-ik-target');
  const { activate } = await import('../src/features/robot-quick-program.body');
  const { transformCommitMatchesOn } = await import('../src/core/engine/rv-transform-commit-participants');
  const viewer = { getPlugin: () => ({}), registry: new NodeRegistry() } as unknown as RVViewer;
  activate(viewer);
  const node = new Object3D(); node.userData.realvirtual = { IKTarget: { AxisPos: [1, 2, 3] } };
  expect(!!transformCommitMatchesOn(node)?.some(match => match.participant)).toBe(on);
  // A withheld participant must not leave a loading declaration that blocks shipped target commands.
  expect(transformCommitMatchesOn(node)?.[0]?.declaration ?? null).toEqual(on
    ? { loadingReason: 'Robot tools are loading', feature: 'robot-quick-program' } : null);
  // 60 s: the first case pays the cold transform of the whole robot-quick-program.body graph after
  // vi.resetModules() — ~7 s alone, >15 s on a loaded test machine (RAZOR 28.11., 2439-p3a-node-full).
  // A warm-up in beforeAll would evaluate the feature before the synchronous gate cases above.
}, 60_000);

it.each([false, true])('modelSettings.topNode: section, search entries and root grouping available=%s', async on => {
  vi.resetModules(); release('modelSettings.topNode', on);
  const { FIXED_SETTINGS_SECTIONS, resolveSettingsValue } = await import('../src/core/hmi/settings-sections');
  const { FIXED_SETTINGS_SEARCH } = await import('../src/core/hmi/settings/settings-search-index');
  const { visibleModelSettingsEntries, isGroupedModelSettingsType } = await import('../src/core/hmi/model-settings/model-settings-entries');
  expect(FIXED_SETTINGS_SECTIONS.some(section => section.id === 'document')).toBe(on);
  expect(resolveSettingsValue(15, { getSettingsTabs: () => [] })).toBe(on ? 'document' : null);
  expect(FIXED_SETTINGS_SEARCH.document.length > 0).toBe(on);
  expect(visibleModelSettingsEntries().length > 0).toBe(on);
  expect(isGroupedModelSettingsType('SceneSettings')).toBe(on);
});
