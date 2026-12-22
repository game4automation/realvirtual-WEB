// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { mapRobotSwapAddress, planRobotSwapRelations, type RobotSwapRoles } from '../src/core/engine/rv-robot-swap-relations';
import { OLD_ROBOT_ID, NEW_ROBOT_ID, retargetFixture, robotRef } from './helpers/retarget-fixture';

function fixture() {
  const f = retargetFixture({ renamed: false });
  const roles: RobotSwapRoles = { occurrence: 'p1',
    addresses: new Map([[`p1#${OLD_ROBOT_ID}`, `p1#${NEW_ROBOT_ID}`], ['p1#axis-a', 'p1#axis-b'], ['p1#socket-a', 'p1#socket-b']]),
    components: new Map([[`p1#${NEW_ROBOT_ID}`, new Set(['RobotIK'])], ['p1#axis-b', new Set(['Drive'])], ['p1#socket-b', new Set(['AssetSocket', 'AssetReference'])]]),
    tool: { old: 'p1/socket-a', next: 'p1/socket-b' } };
  const byAddress = f.placements[0].userData.realvirtual.AssetOverrides.byAddress;
  delete byAddress[`#${OLD_ROBOT_ID}`];
  return { ...f, roles, byAddress };
}

describe('robot swap stored relation planner', () => {
  it('maps explicit roles and the same tool file; never another occurrence or an unknown role', () => {
    const { roles } = fixture();
    expect(mapRobotSwapAddress('p1#axis-a', roles)).toBe('p1#axis-b');
    expect(mapRobotSwapAddress('p1/socket-a/nested#grip', roles)).toBe('p1/socket-b/nested#grip');
    expect(mapRobotSwapAddress('p1/socket-almost#grip', roles)).toBeNull();
    expect(mapRobotSwapAddress('p2#axis-a', roles)).toBe('p2#axis-a');
    expect(mapRobotSwapAddress('p1#unknown', roles)).toBeNull();
  });

  it('plans overrides, direct robot refs and tool grip refs without mutating input', () => {
    const f = fixture();
    f.byAddress['#axis-a'] = { Drive_FollowPosition: { Position: { type: 'ComponentReference', componentType: 'PLCOutputFloat', address: '#cell-j1' } } };
    f.byAddress['#socket-a'] = { AssetReference: { assetId: 'gripper' } };
    f.byAddress['socket-a#grip'] = { Grip: { PickAlignWithObject: { address: 'p1#axis-a' } } };
    f.path.userData.realvirtual.IKTarget = { gripTarget: { ...robotRef('p1/socket-a#grip'), componentType: 'Grip' }, ToolSeat: { ...robotRef('p1#unknown'), componentType: 'ToolSeat' } };
    f.path.userData.realvirtual.MotionGroup = { Kinematics: robotRef(`p1#${OLD_ROBOT_ID}`) };
    f.path.userData.realvirtual.ExternalAxis = { Robot: robotRef(`p1#${OLD_ROBOT_ID}`) };
    const before = JSON.stringify([f.path.userData, f.placements[0].userData]);
    const plan = planRobotSwapRelations(f.registry, f.roles);
    const overrides = plan.fields.find(s => s.component === 'AssetOverrides')!.value as Record<string, unknown>;
    expect(overrides['#axis-b']).toEqual(f.byAddress['#axis-a']);
    expect(overrides['#axis-a']).toBeUndefined();
    expect(overrides['#socket-b']).toEqual(f.byAddress['#socket-a']);
    expect(overrides['socket-b#grip']).toBeDefined();
    expect(plan.fields.find(s => s.component === 'IKPath')!.value).toEqual(robotRef(`p1#${NEW_ROBOT_ID}`));
    expect(plan.fields.find(s => s.component === 'MotionGroup')!.value).toEqual(robotRef(`p1#${NEW_ROBOT_ID}`));
    expect(plan.fields.find(s => s.component === 'ExternalAxis')!.value).toEqual(robotRef(`p1#${NEW_ROBOT_ID}`));
    expect(plan.fields.find(s => s.field === 'gripTarget')!.value).toMatchObject({ address: 'p1/socket-b#grip' });
    expect(plan.problems).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'robot-swap-binding-missing', detail: expect.stringContaining('p1#unknown') })]));
    expect(JSON.stringify([f.path.userData, f.placements[0].userData])).toBe(before);
  });

  it('keeps placement component scope separate from main-document source scope', () => {
    const f = fixture();
    f.placements[0].userData.realvirtual.PlacementMeta = { signalMappings: [
      { componentAddress: '#axis-a', componentPath: 'Old/A1', sourceKind: 'internal', sourceAddress: 'p1#axis-a', signal: 'J1' },
      { componentAddress: '#unknown', sourceKind: 'connect', signal: 'external-name' },
    ] };
    f.path.userData.realvirtual.SignalLinks = { Mappings: [{ componentAddress: 'p1#axis-a', sourceKind: 'internal', sourceAddress: '#cell' }] };
    const plan = planRobotSwapRelations(f.registry, f.roles);
    expect(plan.fields.find(s => s.component === 'PlacementMeta')!.value).toEqual([
      { componentAddress: '#axis-b', sourceKind: 'internal', sourceAddress: 'p1#axis-b', signal: 'J1' },
      { componentAddress: '#unknown', sourceKind: 'connect', signal: 'external-name' },
    ]);
    expect(plan.fields.find(s => s.component === 'SignalLinks')!.value).toEqual([{ componentAddress: 'p1#axis-b', sourceKind: 'internal', sourceAddress: '#cell' }]);
    expect(plan.problems.some(p => p.detail.includes('#unknown'))).toBe(true);
  });

  it('preserves unmappable keys and missing tool socket values with named diagnoses', () => {
    const f = fixture();
    f.roles.tool = undefined;
    (f.roles.addresses as Map<string, string>).delete('p1#socket-a');
    f.roles.missingToolSocket = 'p1#socket-a';
    f.byAddress['#socket-a'] = { AssetReference: { assetId: 'gripper' } };
    f.byAddress['socket-a#grip'] = { Grip: { Foo: 1 } };
    f.byAddress['#unknown'] = { Drive: { Speed: 2 } };
    const plan = planRobotSwapRelations(f.registry, f.roles);
    expect(plan.fields.filter(s => s.component === 'AssetOverrides')).toHaveLength(0);
    expect(plan.problems.map(p => p.code)).toEqual(expect.arrayContaining(['robot-swap-tool-socket-missing', 'robot-swap-binding-missing']));
  });

  it('refuses collisions instead of destroying an unrelated destination patch', () => {
    const f = fixture();
    f.byAddress['#axis-a'] = { Drive: { TargetSpeed: 1 } };
    f.byAddress['#axis-b'] = { Drive: { TargetSpeed: 2 } };
    expect(() => planRobotSwapRelations(f.registry, f.roles)).toThrow('robot-swap-binding-collision');
  });

  it('does not copy incompatible component patches or TCP/ToolSocket overrides to B', () => {
    const f = fixture();
    f.byAddress['#axis-a'] = { Drive: { TargetSpeed: 1 }, Grip: { Enabled: true } };
    f.byAddress[`#${OLD_ROBOT_ID}`] = { RobotIK: { TCP: { address: '#tcp' }, ToolSocket: robotRef('#socket-a') } };
    const plan = planRobotSwapRelations(f.registry, f.roles);
    const overrides = plan.fields.find(s => s.component === 'AssetOverrides')!.value as Record<string, unknown>;
    expect(overrides['#axis-b']).toEqual({ Drive: { TargetSpeed: 1 } });
    expect(overrides['#axis-a']).toEqual({ Grip: { Enabled: true } });
    expect(overrides[`#${NEW_ROBOT_ID}`]).toBeUndefined();
    expect(overrides[`#${OLD_ROBOT_ID}`]).toBeDefined();
  });

  it('rewrites panel JSON addresses while keeping signal names and diagnosing A-owned ones', () => {
    const f = fixture();
    const signal = new Object3D(); signal.name = 'RobotSignal'; setNodeId(signal, 'signal-a');
    signal.userData.realvirtual.PLCOutputFloat = { Name: 'RobotSignal' }; f.placements[0].add(signal); f.registry.registerSubtreeIds(signal);
    f.path.userData.realvirtual.WebOperatorPanel = { Config: JSON.stringify({ links: [{ target: 'p1#axis-a' }],
      readouts: [{ signals: ['RobotSignal', 'CellJ1'] }], buttons: [{ signal: 'RobotSignal' }] }) };
    const plan = planRobotSwapRelations(f.registry, f.roles);
    const config = JSON.parse(plan.fields.find(s => s.component === 'WebOperatorPanel')!.value as string);
    expect(config.links[0].target).toBe('p1#axis-b');
    expect(config.readouts[0].signals).toEqual(['RobotSignal', 'CellJ1']);
    expect(plan.problems.some(p => p.detail.includes('RobotSignal'))).toBe(true);
  });

  it('keeps the rebinder behind the RobotIK feature body', () => {
    const src = resolve(__dirname, '../src');
    const body = readFileSync(resolve(src, 'features/robot-quick-program.body.ts'), 'utf8');
    expect(body).toContain('registerRobotSwapRebinder()');
    const registration = readFileSync(resolve(src, 'features/robot-quick-program.register.ts'), 'utf8');
    expect(registration).toContain('component:RobotIK');
    expect(registration).not.toContain('rv-robot-swap-rebinder');
    expect(readFileSync(resolve(src, 'core/engine/rv-robot-swap-rebinder.ts'), 'utf8')).toContain("registerSwapRebinder('RobotIK'");
  });
});
