// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Euler, Group, Mesh, MeshStandardMaterial, Object3D, Quaternion, Vector3 } from 'three';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { deriveActiveTcp, toolTcpProvider } from '@rv-private/robotics/rv-robot-tool-tcp-provider';
import { robotRunHarness } from './helpers/robot-run-harness';
import { applyAnglesToDrives, currentDriveAngles } from '../src/core/engine/rv-ik-authoring';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { markDeferredPlacement, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { createRuntimeNode } from '../src/core/engine/rv-scene-loader';
import { createViewerPlacementInstancer, unseatMaterializedPlacement, type PlacementHost, type PlacedRootDisposeHost } from '../src/core/engine/rv-placement-integrate';
import type { DeferredPlacementEntry, PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { DESRunner } from '../src/plugins/des/des-runner';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { attachMuToTcp, detachMuFromTcp, snapToPose } from '../src/behaviors/_shared/robot-ik-des';

const solver = new WasmIKSolver();
beforeAll(async () => { await solver.load(); });
afterEach(() => {
  setRobotToolTcpProvider(null); setActiveEditTarget(null);
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); resetProblemsForTests();
});

describe('plan-2439 9.2: derived tool TCP without the planner', () => {
  it('moves the attached tool tip within 0.1 mm, reports its socket, and falls back on detach', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    setRobotToolTcpProvider(toolTcpProvider);
    const h = await robotRunHarness();
    const { viewer, result } = h;
    const robot = h.path.robot!;
    const registry = result.registry;
    const bakeRegistry = new BakeRegistry();
    const host: PlacementHost & { placements: PlacementInstancer } = {
      scene: viewer.scene, registry, bakeRegistry, signalStore: result.signalStore,
      transportManager: result.transportManager, drives: result.drives, ikPaths: [],
      logicEngine: null, groups: result.groups, placementUberMaterial: null,
      isWebGPU: false, logicRunState: 'active', registerDeferredLogic() {}, placements: null!,
    };
    host.placements = createViewerPlacementInstancer(host);
    const placements = host.placements;
    let entry: DeferredPlacementEntry | null = null;
    let toolUrl: string | null = null;
    let replacementUrl: string | null = null;
    let des: DESRunner | null = null;
    try {
      ikSolverRegistry.register(solver); ikSolverRegistry.resetLiveSolveClaims();
      Object.assign(viewer, { getPlugin: () => undefined });
      expect(viewer.getPlugin('layout-planner')).toBeUndefined();
      // Author a socket on the real, baked CRX fixture used by moveTcp tests.
      // Core owns attachment/materialisation; no planner is installed at any point.
      const last = robot.getAxisDrives().at(-1)!.node;
      const parentPath = registry.getPathForNode(last)!;
      const socket = createRuntimeNode({ registry, scene: viewer.scene, signalStore: result.signalStore,
        transportManager: result.transportManager }, { parentPath, name: 'ToolSocket', position: [.04, .02, .1],
        quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { AssetSocket: {} },
      }, 'derived-tool-socket')!;
      expect(socket).not.toBeNull();
      const socketAddress = registry.getAddressForNode(socket)!;
      expect(socketAddress).toMatch(/^#[^#]+$/);
      robot.node.userData.realvirtual.RobotIK.ToolSocket = {
        type: 'ComponentReference', componentType: 'AssetSocket', address: socketAddress,
      };
      robot.invalidateKinematics();
      const ownTcp = robot.getTcpNode();
      expect(ownTcp).not.toBeNull();
      // Warm the old chain before attach, so this also covers invalidation.
      expect(robot.getJointChain()).not.toBeNull();
      const tool = new Group(); tool.name = 'TestTool';
      tool.add(new Mesh(new BoxGeometry(.03, .03, .1), new MeshStandardMaterial()));
      const tip = new Object3D(); tip.name = 'Snap-ZP-robottcp'; setNodeId(tip, 'derived-tool-tip');
      tip.position.set(.025, -.015, .18); tip.rotation.z = .25; tool.add(tip);
      toolUrl = URL.createObjectURL(new Blob([await objectToGlb(tool)], { type: 'model/gltf-binary' }));
      const occurrence = socketAddress.slice(1);
      setAssetReference(socket, { assetId: 'derived-test-tool', path: toolUrl });
      markDeferredPlacement(socket, occurrence);
      entry = { node: socket, id: occurrence, occurrence, label: socket.name, pivot: false,
        ref: { catalogId: 'derived-test-tool', glbUrl: toolUrl } };
      placements.materializeDeferred([entry]); await placements.whenMaterialized();
      const activeTip = registry.getNodeByAddress('derived-tool-tip', occurrence)!;
      expect(robot.getTcpNode()).toBe(activeTip);
      new McpRobotTools(() => viewer);
      const commands = new McpCommandTools(() => viewer);
      const path = registry.getPathForNode(robot.node)!;
      expect(path).toBeTruthy();
      const expectState = async (tcpSource: 'tool' | 'tcp' | 'flange', toolAddress: string | null) => {
        const reply = JSON.parse(await commands.webQuery('ik.robot.state', JSON.stringify({ path })));
        expect(reply).toMatchObject({ ok: true, command: 'ik.robot.state', status: 'ok', recorded: false,
          value: { tcpSource, toolAddress } });
      };
      await expectState('tool', socketAddress);
      expect(deriveActiveTcp(robot.node, registry).toolAddress).toBe(socketAddress);

      // Independent scene measurement: record a reachable target at different
      // joints, move away, then ask the registered command to reach that pose.
      const start = [...h.path.targets[0].AxisPos];
      const targetAngles = start.map((angle, i) => angle + [1, -1, 1, 1, -1, 1][i]);
      applyAnglesToDrives(robot, targetAngles);
      activeTip.updateWorldMatrix(true, false);
      const target = new Vector3(), rotation = new Quaternion();
      activeTip.matrixWorld.decompose(target, rotation, new Vector3());
      const euler = new Euler().setFromQuaternion(rotation, 'XYZ');
      applyAnglesToDrives(robot, start);
      expect(currentDriveAngles(robot)).toEqual(start);
      expect(activeTip.getWorldPosition(new Vector3()).distanceTo(target)).toBeGreaterThan(.0001);
      const answer = JSON.parse(await commands.webExecute('ik.robot.moveTcp', JSON.stringify({
        positionJson: JSON.stringify(target.toArray()),
        rotationJson: JSON.stringify([euler.x, euler.y, euler.z].map(value => value * 180 / Math.PI)),
      })));
      expect(answer).toMatchObject({ ok: true, value: { applied: true } });
      expect(activeTip.getWorldPosition(new Vector3()).distanceTo(target) * 1000).toBeLessThan(.1);
      expect(robot.getJointChain()).not.toBeNull(); // warm attached chain before detach

      // DES handling uses saved joint poses for travel and getTcpNode() for
      // gripping. Exercise the same materialisation/attachment helpers as
      // robot-ik-des.test.ts with the real derived TCP instead of a fake anchor.
      des = new DESRunner({ subMode: 'fastforward' });
      des.registerMuVisualFactory('part', () => {
        const node = new Object3D(); node.name = 'HandledPart';
        node.position.copy(activeTip.getWorldPosition(new Vector3()));
        viewer.scene.add(node);
        return new RVMovingUnit(node, 'part', new Vector3(.01, .01, .01));
      });
      const materialized = des.materializeMu(des.createMU('part'));
      expect(materialized.ok).toBe(true);
      if (!materialized.ok) throw new Error(materialized.reason);
      const part = materialized.visual.node;
      const pickedWorld = part.getWorldPosition(new Vector3());
      const attachment = attachMuToTcp(robot, materialized.visual)!;
      expect(attachment).not.toBeNull();
      expect(part.parent).toBe(activeTip);
      expect(part.getWorldPosition(new Vector3()).distanceTo(pickedWorld)).toBeLessThan(1e-9);
      expect(snapToPose(robot, start)).toBe(true);
      expect(part.getWorldPosition(new Vector3()).distanceTo(activeTip.getWorldPosition(new Vector3()))).toBeLessThan(1e-9);
      const placedWorld = part.getWorldPosition(new Vector3());
      detachMuFromTcp(attachment);
      expect(part.parent).toBe(viewer.scene);
      expect(part.getWorldPosition(new Vector3()).distanceTo(placedWorld)).toBeLessThan(1e-9);

      // Replace the first tool with a different tip in the same socket. Only the tip changes address.
      placements.removeSocketContent(socket);
      tip.position.z += .05;
      setNodeId(tip, 'replacement-tip');
      replacementUrl = URL.createObjectURL(new Blob([await objectToGlb(tool)], { type: 'model/gltf-binary' }));
      setAssetReference(socket, { assetId: 'replacement-tool', path: replacementUrl });
      markDeferredPlacement(socket, occurrence);
      entry = { node: socket, id: occurrence, occurrence, label: socket.name, pivot: false,
        ref: { catalogId: 'replacement-tool', glbUrl: replacementUrl } };
      placements.materializeDeferred([entry]); await placements.whenMaterialized();
      const replacementTip = registry.getNodeByAddress('replacement-tip', occurrence);
      expect(replacementTip).toBeTruthy();
      expect(robot.getTcpNode()).toBe(replacementTip);
      await expectState('tool', socketAddress);

      unseatMaterializedPlacement(host as PlacedRootDisposeHost, entry); entry = null;
      socket.userData.realvirtual.AssetReference = {};
      expect(robot.getTcpNode()).toBe(ownTcp);
      await expectState('tcp', null);
      robot.node.userData.realvirtual.RobotIK.TCP = null;
      robot.invalidateKinematics();
      await expectState('flange', null);
    } finally {
      des?.dispose();
      if (entry) unseatMaterializedPlacement(host as PlacedRootDisposeHost, entry);
      placements.dispose(); bakeRegistry.releaseAll();
      if (toolUrl) URL.revokeObjectURL(toolUrl);
      if (replacementUrl) URL.revokeObjectURL(replacementUrl);
      h.dispose();
    }
  });
});
