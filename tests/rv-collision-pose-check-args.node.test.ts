// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { Quaternion, Vector3 } from 'three';
import { readWorldMatrix } from '../src/core/engine/rv-collision-pose-check';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { createSessionOverlayCommandDescriptors } from '../src/core/hmi/session-overlay-commands';
import { CommandError, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { RVCollisionManager } from '../src/core/engine/rv-collision-manager';
import { solveRobotToWorldPoseProbe } from '../src/core/engine/rv-ik-probe';
import { Matrix4 } from 'three';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';

function fixture(manager: RVCollisionManager | null = null) {
  const node = new Object3D(); node.name = 'Robot';
  const robot = { node, getAxisDrives: () => [{ node }, { node }] } as unknown as RVRobotIK;
  const registry = new NodeRegistry();
  setNodeId(node, 'robot'); registry.registerDocument(node);
  registry.registerNode('Asset/Robot', node); registry.register('RobotIK', 'Asset/Robot', robot);
  const viewer = { collisionManager: manager, registry } as unknown as RVViewer;
  return { viewer, tools: new McpRobotTools(() => viewer) };
}

describe('collision.checkPose arguments and command', () => {
  it('requires exactly one pose form', () => {
    const { tools } = fixture();
    for (const args of [{}, { axes: [0, 0], targetPath: 'Target' }]) {
      expect(tools.queryCheckPose(args).error).toMatch(/exactly one of axes or targetPath/i);
    }
  });

  it('requires the expected number of finite axis values without coercion', () => {
    const { tools } = fixture();
    for (const axes of [[], [0], [0, 0, 0], [NaN, 0], [Infinity, 0], [-Infinity, 0], ['0', 0], [null, 0]]) {
      expect(tools.queryCheckPose({ axes: axes as number[] }).error).toMatch(/exactly 2 finite numbers/);
    }
  });

  it('uses the existing robot resolution error and validates target paths', () => {
    const { tools } = fixture();
    expect(tools.queryCheckPose({ robotPath: 'Unknown', axes: [0, 0] }).error).toBe('target-not-found: No RobotIK at "Unknown". Choose a full path or address. Candidates: Asset/Robot #robot');
    expect(tools.queryCheckPose({ targetPath: '' }).error).toMatch(/non-empty string/);
    expect(tools.queryCheckPose({ targetPath: 'Missing' }).error).toBe('target-not-found: No node at "Missing". Choose a full path or address. Candidates: Asset/Robot #robot');
  });

  it('distinguishes an unloaded feature, dirty manager and missing role and carries axes and tier', () => {
    const unloaded = fixture().tools.queryCheckPose({ axes: [0, 0] });
    expect(unloaded).toMatchObject({ kind: 'no-role', axes: [0, 0], error: expect.stringContaining('collision.watch'), tier: expect.any(String), ms: expect.any(Number) });
    const manager = new RVCollisionManager();
    try {
      const { tools } = fixture(manager);
      expect(tools.queryCheckPose({ axes: [0, 0] })).toMatchObject({ kind: 'not-ready', error: expect.stringContaining('next simulation tick') });
      manager.update(0);
      expect(tools.queryCheckPose({ axes: [0, 0] })).toMatchObject({ kind: 'no-role', error: expect.stringContaining('collision.watch') });
    } finally { manager.dispose(); }
  });

  it('registers a lazy read command with array schema, no macro, mirror or undo label', async () => {
    const descriptor = createSessionOverlayCommandDescriptors().find(d => d.id === 'collision.checkPose')!;
    expect(descriptor).toMatchObject({ readOnly: true, macro: false, scope: 'none',
      argsSchema: { robotPath: 'string', axes: 'number[]', targetPath: 'string' } });
    expect(commandClassOf(descriptor)).toBe('read');
    expect(descriptor.eagerImpl).toBeUndefined(); expect(descriptor.undoLabel).toBeUndefined(); expect(descriptor.mcp).toBeUndefined();
    const impl = await descriptor.impl();
    if (!impl) throw new Error('collision.checkPose implementation is unavailable');
    const { viewer } = fixture();
    try {
      await impl.run({ viewer } as CommandContext, {} as never);
      throw new Error('Expected argument refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as Error).message).toMatch(/exactly one/);
    }
    try {
      await impl.run({ viewer } as CommandContext, { axes: [0, 0] } as never);
      throw new Error('Expected missing-role refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
      expect((error as CommandError).details?.kind).toBe('no-role');
    }
  });

  it('refuses external-axis target input before claiming or updating nodes', () => {
    const node = new Object3D();
    const robot = { node, WristType: 'NonSpherical', getJointChain: () => null, getAxisDrives: () => [],
      externalAxisDeclared: () => true } as unknown as RVRobotIK;
    const before = [...node.matrixWorld.elements];
    const claimed = ikSolverRegistry.hasLiveSolveClaim(node.uuid);
    const result = solveRobotToWorldPoseProbe(robot, new Matrix4(), new Matrix4(), [0, 0]);
    expect(result).toMatchObject({ reachable: false, refusal: expect.stringContaining('external axis, pass axes') });
    expect(node.matrixWorld.elements).toEqual(before);
    expect(ikSolverRegistry.hasLiveSolveClaim(node.uuid)).toBe(claimed);
  });

  it('isolates the serial-chain getter and its unit refresh from stale live matrices', () => {
    const root = new Object3D(), nodes = [root];
    const drives = Array.from({ length: 4 }, (_, i) => {
      const node = new Object3D(); node.position.set(i ? 0.3 : 0, 0, 0); nodes[i].add(node); nodes.push(node);
      const home = node.position.clone();
      return {
        node, Direction: i === 2 ? DriveDirection.LinearY : DriveDirection.RotationY,
        ReverseDirection: false, UseLimits: false, Offset: 0,
        getAxis(out: Vector3) { return out.set(0, 1, 0); },
        getHomeLocalQuaternion(out: Quaternion) { return out.identity(); },
        positionToLocalOffset(value: number) { return value / 1000; },
        computePoseTransform(_value: number, p: Vector3, q: Quaternion) { p.copy(home); q.identity(); return true; },
      } as unknown as RVDrive;
    });
    root.updateMatrixWorld(true); root.position.x = 10; root.scale.setScalar(0.5);
    const snapshot = () => nodes.map(n => ({ matrix: [...n.matrix.elements], world: [...n.matrixWorld.elements],
      position: n.position.toArray(), quaternion: n.quaternion.toArray(), scale: n.scale.toArray(), dirty: n.matrixWorldNeedsUpdate }));
    const robot = { node: root, WristType: 'NonSpherical', getAxisDrives: () => drives,
      getJointChain: () => { throw new Error('The live serial getter must not be called'); },
      getTcpNode: () => null, externalAxisDeclared: () => false,
    } as unknown as RVRobotIK;
    const before = snapshot();
    const result = solveRobotToWorldPoseProbe(robot, readWorldMatrix(root), new Matrix4(), [0, 0, 0, 0]);
    // No provider is installed in this node test; chain preparation still runs.
    expect(result.reachable).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(ikSolverRegistry.hasLiveSolveClaim(root.uuid)).toBe(false);
  });
});
