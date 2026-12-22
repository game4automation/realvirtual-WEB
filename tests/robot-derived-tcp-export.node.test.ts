// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Matrix4 } from 'three';
import { deriveActiveTcp, toolTcpProvider } from '@rv-private/robotics/rv-robot-tool-tcp-provider';
import { coupleTool, uncoupleTool } from '@rv-private/robotics/rv-robot-tool-coupling';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import { ikPathToProgram } from '../src/core/robot-program/rv-ik-path-to-program';
import { measureRobotToolPose } from '../src/core/robot-program/rv-robot-tool-pose';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVViewer } from '../src/core/rv-viewer';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { robotDerivedTcpFixture } from './helpers/robot-derived-tcp-fixture';
import { maxRotDiff, quatToM4, referenceVendor } from './helpers/robot-coord-reference';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';

const config = getAppConfig();
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
  setRobotToolTcpProvider(toolTcpProvider);
  setAppConfig({ ...config, hostedDeploy: true });
  ikSolverRegistry.register({ tier: 'pro', maxRobots: Infinity, canBlend: true, solvePieper: () => [], solveCobot: () => [] });
});
afterEach(() => {
  setRobotToolTcpProvider(null); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  setAppConfig(config); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetProblemsForTests();
});

describe('plan-2439 Phase 3: state and program tool frame', () => {
  it.each([false, true])('reports tool -> authored TCP -> flange through the wrapped read command (placed=%s)', async placed => {
    const f = await robotDerivedTcpFixture(placed);
    try {
      // The production descriptor already carries withExternalAxisState.
      const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.robot.state')!;
      expect(descriptor.readOnly).toBe(true);
      expect(descriptor.label).toBe('Robot state');
      const impl = (await descriptor.impl())!;
      const ctx = { viewer: { registry: f.registry } as RVViewer } as CommandContext;
      const read = async () => impl.run(ctx, {} as never);
      expect(await read()).toMatchObject({ tcpSource: 'tcp', toolAddress: null });
      await f.attach();
      const before = JSON.stringify(f.robot.node.userData.realvirtual);
      expect(await read()).toMatchObject({ tcpSource: 'tool', toolAddress: placed ? 'robot#socket' : '#socket' });
      expect(await read()).toMatchObject({ toolAddress: deriveActiveTcp(f.robot.node, f.registry).toolAddress });
      expect(JSON.stringify(f.robot.node.userData.realvirtual)).toBe(before);
      // Community still returns both fields even with materialised tool content.
      setRobotToolTcpProvider(null);
      expect(await read()).toMatchObject({ tcpSource: 'tcp', toolAddress: null });
      setRobotToolTcpProvider(toolTcpProvider);
      f.detach();
      expect(await read()).toMatchObject({ tcpSource: 'tcp', toolAddress: null });
      f.robot.node.userData.realvirtual.RobotIK.TCP = null;
      f.robot.invalidateKinematics();
      expect(await read()).toMatchObject({ tcpSource: 'flange', toolAddress: null });
    } finally { f.dispose(); }
  });

  it.each(['socket', 'runtime'])('refuses only a non-default %s selection', async selection => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
    const f = await robotDerivedTcpFixture(true);
    try {
      await f.attach();
      const path = f.registry.getAll<RVIKPath>('IKPath')[0].instance;
      const tip = f.robot.getTcpNode()!;
      const other = tip.clone();
      path.targets[0].PickAndPlace = true;
      path.targets[0].Pick = true;
      const baseline = ikPathToProgram(path);
      expect(baseline.refusal).toBeNull();
      expect(baseline.Instructions[0]).toMatchObject({ PickPlaceSignalName: 'GRIPPER_tool0', PickPlaceSignalValue: true });
      const state = deriveActiveTcp(f.robot.node, f.registry);
      const candidates = [tip, other].map(node => ({ node, name: node.name, address: null, marked: true, preferred: node === tip }));
      const active = { ...state, selection, node: other, availableTcps: candidates };
      setRobotToolTcpProvider(Object.assign((...args: Parameters<typeof toolTcpProvider>) => toolTcpProvider(...args),
        { active: () => active }));
      expect(ikPathToProgram(path)).toMatchObject({
        refusal: { code: 'EXPORT_TCP_NOT_DEFAULT', message: expect.stringContaining('default TCP') }, Instructions: [],
      });
      active.node = tip;
      expect(ikPathToProgram(path)).toEqual(baseline);
    } finally { f.dispose(); }
  });

  it.each([false, true])('exports the measured ToolPose with and without a tool, warning exactly once (placed=%s)', async placed => {
    const f = await robotDerivedTcpFixture(placed);
    try {
      const path = f.registry.getAll<RVIKPath>('IKPath')[0].instance;
      expect(path.robot).toBe(f.robot);
      const check = (withTool: boolean) => {
        const program = ikPathToProgram(path);
        expect(program.refusal).toBeNull();
        expect(program.ToolPose).toBeDefined();
        const flange = f.registry.getNodeByAddress('flange', f.occurrence)!;
        const tcp = f.registry.getNodeByAddress(withTool ? 'tool-tcp' : 'tcp', withTool ? f.toolOccurrence : f.occurrence)!;
        flange.updateWorldMatrix(true, false); tcp.updateWorldMatrix(true, false);
        const local = new Matrix4().copy(flange.matrixWorld).invert().multiply(tcp.matrixWorld).elements;
        const expected = referenceVendor([local[0], local[4], local[8], local[12], local[1], local[5], local[9], local[13],
          local[2], local[6], local[10], local[14], local[3], local[7], local[11], local[15]]);
        const pose = program.ToolPose!;
        pose.PositionMm.forEach((v, i) => expect(v).toBeCloseTo(expected[i * 4 + 3], 6));
        expect(maxRotDiff(quatToM4(pose.RotationQuat, pose.PositionMm), expected)).toBeLessThan(1e-8);
        // Assert the entire set: no spurious "rig the robot" warning when
        // getOpwParams() declines the stored analytical seeds for a tool.
        expect(program.Warnings).toEqual([
          ...(withTool ? ['EXPORT_TOOL_TCP_DERIVED: The tool frame comes from the attached tool'
            + ' and is measured in ToolPose.'
            + ' Check the tool frame on the controller.'] : []),
          expect.stringMatching(/^Target 'Target' not reachable and carries no baked joint angles: .+ Its instruction has NO usable joint vector\.$/),
        ]);
        return program;
      };
      const baseline = check(false);
      await f.attach();
      const attached = check(true);
      expect(attached.ToolPose).not.toEqual(baseline.ToolPose);
      expect(attached).not.toHaveProperty('ToolOffsetMm');
      // The named warning belongs to the program, not once per path/waypoint.
      check(true);
      f.detach();
      expect(check(false).ToolPose).toEqual(baseline.ToolPose);
    } finally { f.dispose(); }
  });

  it.each([false, true])('public state agrees with ActiveTcp for a tool coupled outside the declaration (placed=%s)', async placed => {
    const f = await robotDerivedTcpFixture(placed);
    try {
      await f.attach();
      f.robot.node.userData.realvirtual.RobotIK.ToolSocket.address = '#other-socket';
      const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.robot.state')!;
      const impl = (await descriptor.impl())!;
      const ctx = { viewer: { registry: f.registry } as RVViewer } as CommandContext;
      expect(await impl.run(ctx, {} as never)).toMatchObject({ tcpSource: 'tcp', toolAddress: null });
      for (const coupled of [f.socket, f.registry.getAddressForNode(f.socket)!]) {
        coupleTool(f.robot.node, coupled);
        const active = deriveActiveTcp(f.robot.node, f.registry);
        expect(active.source).toBe('tool');
        expect(active.toolAddress).toBe(placed ? 'robot#socket' : '#socket');
        expect(await impl.run(ctx, {} as never)).toMatchObject({ tcpSource: 'tool', toolAddress: active.toolAddress });
        uncoupleTool(f.robot.node);
      }
      // The whole state query, including FK and scene pose getters, shares one
      // provider observation (not separate reads for source/node/geometry).
      const provider = vi.fn(toolTcpProvider);
      setRobotToolTcpProvider(provider);
      expect(await impl.run(ctx, {} as never)).toMatchObject({ tcpSource: 'tcp', toolAddress: null });
      expect(provider).toHaveBeenCalledTimes(1);
      coupleTool(f.robot.node, f.socket);
      provider.mockClear();
      expect(await impl.run(ctx, {} as never)).toMatchObject({
        tcpSource: 'tool', toolAddress: deriveActiveTcp(f.robot.node, f.registry).toolAddress,
      });
      expect(provider).toHaveBeenCalledTimes(1);
    } finally { uncoupleTool(f.robot.node); f.dispose(); }
  });

  it.each(['missing', 'mismatch'] as const)('reports the effective tool orientation for an unverified %s chain', async reason => {
    const f = await robotDerivedTcpFixture();
    try {
      f.robot.TcpOrientationSource = 'Flange';
      await f.attach();
      expect(measureRobotToolPose(f.robot).pose).toBeDefined();
      if (reason === 'missing') vi.spyOn(f.robot, 'getJointChain').mockReturnValue(null);
      else {
        const tcp = f.robot.getTcpNode()!;
        tcp.position.x += .1; tcp.updateMatrix(); // deliberately stale FK geometry
      }
      const result = measureRobotToolPose(f.robot);
      expect(result.pose).toBeUndefined();
      expect(result.warnings).toEqual([expect.stringMatching(reason === 'missing'
        ? /^tool pose not verified: no physical FK chain \(TcpNode\)\.$/
        : /^tool pose not verified: physical chain FK differs by .+ \(TcpNode\)\.$/)]);
    } finally { f.dispose(); }
  });
});
