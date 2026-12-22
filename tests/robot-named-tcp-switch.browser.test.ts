// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Quaternion, Vector3 } from 'three';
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

import { RVRobotGhost } from '../src/core/engine/rv-robot-ghost';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';

const solver = new WasmIKSolver();
beforeAll(async () => { await solver.load(); });
afterEach(() => {
  setRobotToolTcpProvider(null); setActiveEditTarget(null);
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); resetProblemsForTests();
});

async function placement(savedSocket?: Record<string, unknown>) {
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

  ikSolverRegistry.register(solver); ikSolverRegistry.resetLiveSolveClaims();
  Object.assign(viewer, { getPlugin: () => undefined });
  expect(viewer.getPlugin('layout-planner')).toBeUndefined();
  // Author a socket on the real, baked CRX fixture used by moveTcp tests.
  // Core owns attachment/materialisation; no planner is installed at any point.
  const last = robot.getAxisDrives().at(-1)!.node;
  const parentPath = registry.getPathForNode(last)!;
  const socket = createRuntimeNode({ registry, scene: viewer.scene, signalStore: result.signalStore,
    transportManager: result.transportManager }, { parentPath, name: 'ToolSocket', position: [.04, .02, .1],
    quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { AssetSocket: savedSocket ?? {} },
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
  const tool = new Group(); tool.name = 'Greifer-Schrauber';
  tool.add(new Mesh(new BoxGeometry(.03, .03, .1), new MeshStandardMaterial()));
  const tip = new Object3D(); tip.name = 'Snap-ZP-robottcp'; setNodeId(tip, 'derived-tool-tip');
  tip.position.set(.025, -.015, .18); tip.rotation.z = .25; tool.add(tip);
  tip.userData.realvirtual.ToolTcp = { Name: 'Backen', Default: true };
  // A second robottcp port is an instance of the same snap type (`_2`); the label form
  // `Snap-ZP-robottcp-<label>` is rejected (plan D2) and is tool-tcp-not-on-snap, no candidate.
  const driver = new Object3D(); driver.name = 'Snap-ZP-robottcp_2'; setNodeId(driver, 'driver');
  driver.userData.realvirtual.ToolTcp = { Name: 'Schrauber', Default: false };
  driver.position.set(.03, -.01, .16); driver.rotation.y = .12; tool.add(driver);
  toolUrl = URL.createObjectURL(new Blob([await objectToGlb(tool)], { type: 'model/gltf-binary' }));
  const occurrence = socketAddress.slice(1);
  setAssetReference(socket, { assetId: 'derived-test-tool', path: toolUrl });
  if (!savedSocket) socket.userData.realvirtual.AssetSocket.ActiveTcp = {
    type: 'ComponentReference', componentType: 'ToolTcp', address: occurrence + '#derived-tool-tip',
  };
  markDeferredPlacement(socket, occurrence);
  entry = { node: socket, id: occurrence, occurrence, label: socket.name, pivot: false,
    ref: { catalogId: 'derived-test-tool', glbUrl: toolUrl } };
  placements.materializeDeferred([entry]); await placements.whenMaterialized();
  const jaws = registry.getNodeByAddress('derived-tool-tip', occurrence)!;
  const screw = registry.getNodeByAddress('driver', occurrence)!;
  expect(deriveActiveTcp(robot.node, registry).selection).toBe('socket');
  expect(robot.getTcpNode()).toBe(jaws);
  return { h, viewer, registry, robot, jaws, screw, last, socket, bakeRegistry, dispose() {
    if (entry) unseatMaterializedPlacement(host as PlacedRootDisposeHost, entry);
    placements.dispose(); bakeRegistry.releaseAll();
    if (toolUrl) URL.revokeObjectURL(toolUrl);
    h.dispose();
  } };
}

// The angle is measured between UNIT rotations. A world quaternion decomposed from the
// GLB's float32 rotations is slightly non-unit, and `angleTo` (2*acos(|q.p|)) then reports
// a phantom angle even for the same matrix read twice (plan-2807 fix 5: 0.0121 deg at :139).
// Normalising removes only the norm, never an orientation difference; tolerance unchanged.
function checkPose(node: Object3D, position: Vector3, rotation: Quaternion) {
  expect(node.getWorldPosition(new Vector3()).distanceTo(position) * 1000).toBeLessThanOrEqual(.01);
  expect(node.getWorldQuaternion(new Quaternion()).normalize().angleTo(rotation.clone().normalize()) * 180 / Math.PI)
    .toBeLessThanOrEqual(.01);
}

it('switches Greifer-Schrauber in place and uses its selected frame for LIN and preview', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  setRobotToolTcpProvider(toolTcpProvider);
  const a = await placement();
  const b = await placement().catch(error => { a.dispose(); throw error; });
  const { h, robot, viewer, registry, last, screw, jaws } = a;
  const ghost = new RVRobotGhost(viewer.scene, a.bakeRegistry, registry);
  try {
    new McpRobotTools(() => viewer);
    const commands = new McpCommandTools(() => viewer);
    const path = registry.getPathForNode(robot.node)!;
    const select = async (tcp: string) => JSON.parse(await commands.webExecute('ik.robot.selectTcp', JSON.stringify({ path, tcp })));
    const start = [...h.path.targets[0].AxisPos];
    applyAnglesToDrives(robot, start);
    const before = currentDriveAngles(robot).slice();
    last.updateWorldMatrix(true, false);
    const flange = last.matrixWorld.clone();
    const saved = JSON.stringify(a.socket.userData.realvirtual.AssetSocket);
    expect(await select('Schrauber')).toMatchObject({ ok: true });
    expect(currentDriveAngles(robot)).toEqual(before);
    last.updateWorldMatrix(true, false);
    expect(last.matrixWorld.elements).toEqual(flange.elements);
    expect(b.robot.getTcpNode()).toBe(b.jaws);
    expect(robot.getTcpNode()).toBe(screw);
    const state = JSON.parse(await commands.webQuery('ik.robot.state', JSON.stringify({ path })));
    expect(state.value).toMatchObject({ activeTcp: { name: 'Schrauber', selection: 'runtime' },
      tcpChangeAllowed: true, tcpChangeRefusal: null, tcpChangePending: false });
    const first = screw.getWorldPosition(new Vector3()), orientation = screw.getWorldQuaternion(new Quaternion());
    checkPose(robot.getTcpNode()!, first, orientation);
    jaws.userData.realvirtual.ToolTcp.Name = 'Schrauber';
    expect(JSON.stringify(await select('Schrauber'))).toContain('tcp-name-ambiguous');
    expect(await select(registry.getAddressForNode(jaws)!)).toMatchObject({ ok: true });
    expect(robot.getTcpNode()).toBe(jaws);
    expect(await select(registry.getAddressForNode(screw)!)).toMatchObject({ ok: true });
    jaws.userData.realvirtual.ToolTcp.Name = 'Backen';

    const goal = start.map((angle, i) => angle + [1, -1, 1, 1, -1, 1][i]);
    applyAnglesToDrives(robot, goal);
    const end = screw.getWorldPosition(new Vector3()), turn = screw.getWorldQuaternion(new Quaternion());
    const target = h.path.targets[1];
    target.node.matrixWorld.copy(screw.matrixWorld);
    target.InterpolationToTarget = 'Linear';
    target.LinearSpeedToTarget = 100;
    target.LinearAcceleration = 500;
    applyAnglesToDrives(robot, start);
    expect(ghost.show(robot, goal)).toBe(true);
    const preview = (ghost as unknown as { links: { source: Object3D; node: Object3D }[] }).links.find(link => link.source === screw);
    expect(preview).toBeDefined();
    checkPose(preview!.node, end, turn);
    screw.updateWorldMatrix(true, false);
    h.path.targets[0].node.matrixWorld.copy(screw.matrixWorld);
    const lin = h.path as unknown as { NumTarget: number; _linActive: boolean; _linPos: number; _linDist: number;
      tryStartLinear(target: RVIKTarget, resume: null): boolean; stepLinear(dt: number): void };
    lin.NumTarget = 1;
    expect(lin.tryStartLinear(target, null)).toBe(true);
    lin.stepLinear(.02);
    for (const drive of h.drives) drive.update(.02);
    // drive.update writes only the axis nodes' local transforms; the placed tool's TCP leaves are
    // frozen-local (matrixAutoUpdate=false) and three r185 getWorldPosition does not force them, so
    // without the render tick's world update the read is the PRE-step pose, exactly one profile
    // step short for any TCP (plan-2807 fix 6, tests/robot-tcp-world-refresh.node.test.ts).
    viewer.scene.updateMatrixWorld();
    const fraction = lin._linPos / lin._linDist;
    expect(fraction).toBeGreaterThan(0);
    checkPose(screw, first.clone().lerp(end, fraction), orientation.clone().slerp(turn, fraction));
    for (let i = 0; i < 500 && lin._linActive; i++) {
      lin.stepLinear(.02);
      for (const drive of h.drives) drive.update(.02);
    }
    viewer.scene.updateMatrixWorld();
    expect(lin._linActive).toBe(false);
    checkPose(screw, end, turn);
    expect(JSON.stringify(a.socket.userData.realvirtual.AssetSocket)).toBe(saved);
    expect(b.robot.getTcpNode()).toBe(b.jaws);
    // Round-trip the socket without the materialised tool children.
    const leaf = new Object3D();
    leaf.name = 'SavedSocket';
    leaf.userData.realvirtual = { AssetSocket: a.socket.userData.realvirtual.AssetSocket };
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
    const glb = await new GLTFLoader().parseAsync(await objectToGlb(leaf), '');
    const restored = glb.scene.getObjectByName('SavedSocket')!.userData.realvirtual.AssetSocket;
    expect(restored).toEqual(JSON.parse(saved));
    const reload = await placement(restored);
    try {
      expect(reload.robot.getTcpNode()).toBe(reload.jaws);
      expect(deriveActiveTcp(reload.robot.node, reload.registry).selection).toBe('socket');
    } finally { reload.dispose(); }
  } finally { ghost.dispose(); b.dispose(); a.dispose(); }
});
