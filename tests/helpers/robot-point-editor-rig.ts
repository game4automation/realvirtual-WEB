// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { vi } from 'vitest';
import { RVDrive, DriveDirection } from '../../src/core/engine/rv-drive';
import { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { ikSolverRegistry } from '../../src/core/engine/rv-ik-solver';
import { IKTargetEditPlugin } from '../../src/plugins/ik-target-edit-plugin';
import { activate } from '../../src/features/robot-quick-program.body';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { RVViewerPlugin } from '../../src/core/rv-plugin';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import type { SelectionSnapshot } from '../../src/core/engine/rv-selection-manager';
import type { IKTargetEditCandidate as IKEditCandidate } from '../../src/core/engine/rv-external-axis-types';

export interface EditorProbe {
  candidates: IKEditCandidate[];
  gizmo: { visible: boolean } | null;
  applyAngles(c: IKEditCandidate, angles: number[]): boolean;
  mayEdit(c: IKEditCandidate): boolean;
  persistPose(c: IKEditCandidate, pos: [number, number, number], quat: [number, number, number, number], angles: number[]): void;
  activate(c: IKEditCandidate): void;
}

export function robotEditorHost(scene: Object3D, registry: NodeRegistry) {
  // Node callers need an EventTarget window for the plugin's gesture listeners.
  // Browser callers keep their real DOM window, which Chromium cannot redefine.
  if (typeof document === 'undefined') vi.stubGlobal('window', new EventTarget());
  let snapshot: SelectionSnapshot = { nodes: [], selectedPaths: [], primaryNode: null, primaryPath: null };
  const events = new Map<string, Set<(value: unknown) => void>>();
  const on = (type: string, cb: (value: unknown) => void) => {
    if (!events.has(type)) events.set(type, new Set());
    events.get(type)!.add(cb); return () => { events.get(type)!.delete(cb); };
  };
  const emit = (type: string, value?: unknown) => { for (const cb of events.get(type) ?? []) cb(value); };
  const plugins: RVViewerPlugin[] = [];
  const ticks = new Set<(dt: number) => void>();
  let paused = false;
  const camera = new PerspectiveCamera(); camera.position.set(2, 2, 3); camera.lookAt(0, 0, 0); camera.updateMatrixWorld(true);
  const select = (...paths: string[]) => {
    const nodes = paths.map(path => registry.getNode(path)!);
    snapshot = { nodes, selectedPaths: paths, primaryNode: nodes[0] ?? null, primaryPath: paths[0] ?? null };
    emit('selection-changed', snapshot);
  };
  const viewer = { scene, registry, camera, on, emit, whenSceneReady: async () => {}, cancelLongPress() {},
    markRenderDirty: vi.fn(),
    features: { ensure: async () => {} },
    selectionManager: { select: (path: string) => select(path), getSnapshot: () => snapshot },
    renderer: { domElement: { style: {} } }, controls: { enabled: true }, loop: { fixedTimeStep: .01 },
    getPlugin: (id: string) => plugins.find(p => p.id === id),
    use(p: RVViewerPlugin) { plugins.push(p); p.init?.(viewer, { events: { on },
      // PluginContext.ikPaths: a read-only view of the IK paths a test assigns to this narrow viewer.
      get ikPaths() { return (viewer as unknown as { ikPaths?: readonly unknown[] }).ikPaths ?? []; },
      simLoop: {
      isPaused: () => paused,
      // PluginContext.simLoop.eachDrive over the drives a test assigns to this narrow viewer.
      eachDrive(fn: (drive: never, index: number) => void) { (viewer as unknown as { drives?: never[] }).drives?.forEach(fn); },
      onTick(_stage: number, cb: (dt: number) => void) { ticks.add(cb); return () => { ticks.delete(cb); }; },
    } } as unknown as PluginContext); },
  } as unknown as RVViewer;
  activate(viewer);
  const plugin = new IKTargetEditPlugin(); plugin.init(viewer);
  return { viewer, plugin, probe: plugin as unknown as EditorProbe, select, emit,
    setPaused(value: boolean) { paused = value; },
    tick(dt: number) { if (!paused) for (const cb of ticks) cb(dt); },
    frame() { for (const p of plugins) p.onBeforeFrame?.(0, 0); plugin.onRender(); },
    clear() { plugin.onModelCleared(); for (const p of plugins) p.onModelCleared?.(viewer); },
    dispose() { plugin.dispose(); for (const p of plugins) p.dispose?.(); },
  };
}

/** Public synthetic rig; no PLC/private imports. Addresses are authored before components initialise. */
export function robotEditorRig(count = 1) {
  const scene = new Scene(); scene.name = 'Model';
  const registry = new NodeRegistry(), signalStore = new SignalStore();
  const rigs = Array.from({ length: count }, (_, index) => {
    const robotNode = new Object3D(); robotNode.name = `Robot${index}`; scene.add(robotNode);
    let parent = robotNode;
    const drives = Array.from({ length: 6 }, (_, joint) => {
      const node = new Object3D(); node.name = `J${joint}`; node.position.y = .1; parent.add(node); parent = node;
      const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.initDrive(); return drive;
    });
    const pathNode = new Object3D(); pathNode.name = `Path${index}`; scene.add(pathNode);
    const targetNode = new Object3D(); targetNode.name = `Target${index}`; targetNode.position.set(.2, .3, .4); scene.add(targetNode);
    return { robotNode, drives, pathNode, targetNode };
  });
  let sequence = 0;
  scene.traverse(node => setNodeId(node, `rig-${sequence++}`));
  registry.registerDocument(scene);
  scene.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const ref = (node: Object3D, type: string) => ({ type: 'ComponentReference', componentType: type, address: registry.getAddressForNode(node)! });
  const context = { scene, root: scene, registry, signalStore, expectSceneReady: true } as unknown as ComponentContext;
  const robots = rigs.map(rig => {
    for (const drive of rig.drives) registry.register('Drive', NodeRegistry.computeNodePath(drive.node), drive);
    rig.robotNode.userData.realvirtual = { ...rig.robotNode.userData.realvirtual, RobotIK: { Axis: rig.drives.map(d => ref(d.node, 'Drive')),
      a1: .1, a2: -.1, b: 0, c1: .5, c2: .7, c3: .7, c4: .1 } };
    const robot = new RVRobotIK(rig.robotNode); robot.WristType = 'NonSpherical'; robot.init(context);
    registry.register('RobotIK', NodeRegistry.computeNodePath(robot.node), robot);
    const target = new RVIKTarget(rig.targetNode); target.AxisPos = [1, 2, 3, 4, 5, 6];
    rig.targetNode.userData.realvirtual = { ...rig.targetNode.userData.realvirtual, IKTarget: { AxisPos: [...target.AxisPos] } };
    registry.register('IKTarget', NodeRegistry.computeNodePath(target.node), target);
    rig.pathNode.userData.realvirtual = { ...rig.pathNode.userData.realvirtual, IKPath: { RobotIK: ref(robot.node, 'RobotIK'), Path: [ref(target.node, 'IKTarget')] } };
    const path = new RVIKPath(rig.pathNode); path.init(context);
    registry.register('IKPath', NodeRegistry.computeNodePath(path.node), path);
    return { ...rig, robot, path, target };
  });
  scene.updateMatrixWorld(true);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [{ angles: [1, 2, 3, 4, 5, 6], reachable: true }] });
  const host = robotEditorHost(scene, registry);
  return { ...host, scene, registry, signalStore, robots,
    dispose() { host.dispose(); for (const r of robots) { r.path.dispose(); r.robot.dispose(); } },
  };
}
