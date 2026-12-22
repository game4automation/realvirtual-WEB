// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Selecting the robot shows its IK path overlay (Thomas, 21.11.2026).
 *
 * A placed robot usually has a root node ABOVE the node that carries `RobotIK`
 * (`UR10e` → `UR10e/Robot`). Selecting that root — in the hierarchy or as the
 * owner of a click — must show the robot's paths just like selecting a link or
 * a target does; with no selection all robot paths are available. A node whose subtree holds an
 * IKPath bound to a robot elsewhere shows that robot's paths as well.
 */

import { describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { createCoreViewer } from './helpers/core-toggle-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { GizmoOverlayManager } from '../src/core/engine/rv-gizmo-manager';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';

function createWorld() {
  const base = createCoreViewer();
  const { viewer, internals, modes } = base;
  const listeners = new Map<string, Set<(d?: unknown) => void>>();
  const scene = new Scene();
  const registry = new NodeRegistry();
  const selectionManager = new SelectionManager();
  Object.defineProperty(viewer, 'camera', { value: new PerspectiveCamera(), writable: true, configurable: true });
  Object.assign(internals, {
    scene, registry, gizmoManager: new GizmoOverlayManager(scene), selectionManager, markRenderDirty: vi.fn(),
    highlighter: { clearSelection: vi.fn(), highlightSelection: vi.fn() },
    _pluginContext: { forPlugin: (id: string) => ({ id }) },
    on(event: string, cb: (d?: unknown) => void) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(cb);
      return () => { set.delete(cb); };
    },
    emit(event: string, data?: unknown) { listeners.get(event)?.forEach((cb) => cb(data)); },
  });
  selectionManager.init(viewer as never);
  modes.setMode('hmi');
  const add = (name: string, parent: Object3D = scene) => {
    const node = new Object3D(); node.name = name; parent.add(node);
    const path = NodeRegistry.computeNodePath(node);
    registry.registerNode(path, node);
    return { node, path };
  };
  return { ...base, scene, registry, selectionManager, add };
}

/** Cell/UR10e (placement root) → Cell/UR10e/Robot (RobotIK) with one path of two targets. */
function robotCell(w: ReturnType<typeof createWorld>) {
  const cell = w.add('Cell');
  const root = w.add('UR10e', cell.node);
  const robot = w.add('Robot', root.node);
  const link = w.add('Link1', robot.node);
  const t0 = w.add('T0', robot.node), t1 = w.add('T1', robot.node);
  t1.node.position.set(1, 0, 0);
  const ikPath = { targets: [{ node: t0.node, InterpolationToTarget: 'Linear' }, { node: t1.node, InterpolationToTarget: 'Linear' }] };
  const robotIK = { node: robot.node, WristType: 'Spherical', getPaths: () => [ikPath], getOpwParams: () => null, getJointChain: () => null };
  w.registry.register('RobotIK', robot.path, robotIK);
  const other = w.add('Conveyor', cell.node);
  w.scene.updateMatrixWorld(true);
  return { cell, root, robot, link, t0, other, ikPath, robotIK };
}

const shown = (p: IKPathVisualizerPlugin) => (p as unknown as { shown: Map<unknown, unknown> }).shown;

describe('IK path overlay follows the selected robot', () => {
  it('shows the paths when the robot root above RobotIK is selected and keeps them available on deselect', () => {
    const w = createWorld(); const vis = new IKPathVisualizerPlugin(); w.viewer.use(vis);
    const c = robotCell(w);
    w.selectionManager.select(c.root.path);
    expect(shown(vis).size).toBe(1);
    w.selectionManager.clear();
    expect(shown(vis).size).toBe(1);
  });

  it('keeps every path available for a RobotIK node, link, target or unrelated selection', () => {
    const w = createWorld(); const vis = new IKPathVisualizerPlugin(); w.viewer.use(vis);
    const c = robotCell(w);
    for (const path of [c.robot.path, c.link.path, c.t0.path]) {
      w.selectionManager.select(path);
      expect(shown(vis).size).toBe(1);
    }
    w.selectionManager.select(c.other.path);
    expect(shown(vis).size).toBe(1);
  });

  it('shows the robot of an IKPath that lives in the selected subtree outside the robot', () => {
    const w = createWorld(); const vis = new IKPathVisualizerPlugin(); w.viewer.use(vis);
    const c = robotCell(w);
    const paths = w.add('Paths');
    const pathNode = w.add('PickPath', paths.node);
    w.registry.register('IKPath', pathNode.path, { node: pathNode.node, robot: c.robotIK, targets: c.ikPath.targets });
    w.selectionManager.select(paths.path);
    expect(shown(vis).size).toBe(1);
    w.selectionManager.clear();
    expect(shown(vis).size).toBe(1);
  });

  it('keeps today\'s behaviour for a registered IKTarget outside the robot hierarchy', () => {
    const w = createWorld(); const vis = new IKPathVisualizerPlugin(); w.viewer.use(vis);
    const c = robotCell(w);
    const paths = w.add('Paths');
    const pathNode = w.add('PlacePath', paths.node), targetNode = w.add('Place', paths.node);
    const target = { node: targetNode.node, InterpolationToTarget: 'Linear' };
    w.registry.register('IKTarget', targetNode.path, target);
    w.registry.register('IKPath', pathNode.path, { node: pathNode.node, robot: c.robotIK, targets: [target] });
    w.selectionManager.select(targetNode.path);
    expect(shown(vis).size).toBe(1);
    w.selectionManager.select(c.other.path);
    expect(shown(vis).size).toBe(1);
  });
});
