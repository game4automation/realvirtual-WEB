// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Vector3 } from 'three';
import { robotHoverWorld, pointerOverRobotPoint } from './helpers/robot-hover-world';
import { dispatchCanvasClick } from './helpers/canvas-click';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { robotHoverContextOf } from '../src/core/engine/rv-robot-hover-context';
import { computeSubtreeAABB } from '../src/core/engine/rv-traverse-utils';
import { findPlannerSelectableAncestor } from '../src/plugins/layout-planner/layout-predicates';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';

describe('robot hover content in the single picking pipeline', () => {
  it.each(['hmi', 'planner', 'nested'] as const)('%s preserves body and screen marker context through real mode changes', async kind => {
    const world = await robotHoverWorld(kind), { viewer, robots } = world;
    try {
      const registry = viewer.registry!, rm = viewer.raycastManager!;
      for (const id of ['ik.robot.teach', 'ik.robot.goTo', 'ik.path.run', 'ik.robot.stop', 'ik.target.remove']) {
        expect(commandRegistry.get(id), 'component activation provides commands without opening MCP or the Inspector').toBeDefined();
      }
      expect(viewer.modes.activeMode).toBe(kind === 'hmi' ? 'hmi' : 'planner');
      if (kind !== 'hmi') expect(rm.getAllowFilter()).not.toBeNull();
      // The point editor owns screen marker presses (R15 amendment, 2026-11-29).
      viewer.use(new IKTargetEditPlugin());
      viewer.gizmoManager.refreshAuxRaycastTargets();
      expect(robots).toHaveLength(kind === 'hmi' ? 1 : 2);
      const seen = new Set();
      for (const robot of robots) {
        const body = computeSubtreeAABB(robot.node).center;
        const bodyOrigin = body.clone().add(new Vector3(0, 0, 3)), direction = new Vector3(0, 0, -1);
        const bodyHit = rm.raycastRay(bodyOrigin, direction);
        expect(bodyHit).not.toBeNull(); expect(robotHoverContextOf(registry, bodyHit)).toEqual({ robot });
        if (kind !== 'hmi') expect(registry.getNode(bodyHit!.path)).toBe(findPlannerSelectableAncestor(robot.node));
        rm.updateFromXRController(bodyOrigin, direction);
        expect(robotHoverContextOf(registry, { node: rm.hoveredNode!, contentNode: rm.hoveredContentNode! })).toEqual({ robot });
        viewer.selectionManager.select(registry.getPathForNode(robot.node)!);
        const point = robot.getPaths()[0].targets[0]; expect(point.node.children.filter(n => !n.userData._rvGizmo)).toHaveLength(0);
        const pos = new Vector3().setFromMatrixPosition(point.node.matrixWorld), origin = pos.clone().add(new Vector3(0, 0, 3));
        viewer.scene.updateMatrixWorld(true);
        // R15: screen handles and labels provide no auxiliary geometry target.
        const aux = rm as unknown as {
          _auxTargets: Object3D[];
          _auxOwners: WeakMap<Object3D, { node: Object3D }>;
        };
        expect(aux._auxTargets.filter(mesh => aux._auxOwners.get(mesh)?.node === point.node)).toHaveLength(0);
        const { x, y } = await pointerOverRobotPoint(viewer, pos);
        const pointer = { clientX: x, clientY: y }, markers = robotTools.current!.pointMarkers;
        expect(markers.pick(pointer)).toBe(point.node);
        dispatchCanvasClick(viewer.renderer.domElement, pointer);
        expect(viewer.selectionManager.getSnapshot().primaryPath).toBe(registry.getPathForNode(point.node));
        seen.add(robot);
        // J1b: XR rays still pick bodies, but cannot hover screen point handles.
        expect(robotHoverContextOf(registry, rm.raycastRay(origin, direction))?.point).toBeUndefined();
        rm.updateFromXRController(origin, direction);
        expect(robotHoverContextOf(registry, { node: rm.hoveredNode!, contentNode: rm.hoveredContentNode! })?.point).toBeUndefined();
        const samples: number[] = [], markerSamples: number[] = [], menuSamples: number[] = [];
        const ctx: HoverMenuContext = { viewer, node: point.node, contentNode: point.node,
          nodePath: registry.getPathForNode(point.node)!, nodeType: 'IKTarget', mesh: point.node,
          pointer: { x: 0, y: 0 }, hitPoint: null };
        expect(robotHoverContextOf(registry, { contentNode: point.node })).toEqual({ robot, point });
        const entriesFor = () => hoverMenuFor(viewer).applicable(ctx);
        for (let i = 0; i < 20; i++) {
          robotHoverContextOf(registry, rm.raycastRay(bodyOrigin, direction));
          robotHoverContextOf(registry, { contentNode: markers.pick(pointer)! });
          for (const entry of entriesFor()) entry.command.args(ctx);
        }
        // R16: independently measure body ray/context and marker pick/context/menu.
        for (let i = 0; i < 200; i++) {
          const bodyStart = performance.now();
          robotHoverContextOf(registry, rm.raycastRay(bodyOrigin, direction));
          samples.push(performance.now() - bodyStart);
          const start = performance.now();
          robotHoverContextOf(registry, { contentNode: markers.pick(pointer)! });
          const menuStart = performance.now();
          for (const entry of entriesFor()) entry.command.args(ctx);
          menuSamples.push(performance.now() - menuStart); markerSamples.push(performance.now() - start);
        }
        samples.sort((a, b) => a - b); const p95Ms = samples[Math.ceil(samples.length * .95) - 1];
        markerSamples.sort((a, b) => a - b); const markerPickP95Ms = markerSamples[Math.ceil(markerSamples.length * .95) - 1];
        menuSamples.sort((a, b) => a - b);
        console.info('[robot-hover]', JSON.stringify({ mode: kind, robot: registry.getPathForNode(robot.node), samples: samples.length,
          p95Ms, markerPickP95Ms, entriesForP95Ms: menuSamples[Math.ceil(menuSamples.length * .95) - 1] }));
        expect(p95Ms).toBeLessThanOrEqual(1);
        expect(markerPickP95Ms).toBeLessThanOrEqual(1);
        // R9/R17: visibility gates both screen handles and geometry picks.
        point.node.visible = false;
        expect(markers.pick(pointer)).toBeNull();
        expect(robotHoverContextOf(registry, rm.raycastRay(origin, direction))?.point).toBeUndefined(); point.node.visible = true;
        if (kind !== 'hmi') {
          const placement = findPlannerSelectableAncestor(point.node)!; placement.visible = false;
          expect(markers.pick(pointer)).toBeNull();
          expect(rm.raycastRay(bodyOrigin, direction)).toBeNull();
          expect(rm.raycastRay(origin, direction)).toBeNull(); placement.visible = true;
        }
      }
      expect(seen.size).toBe(robots.length);
    } finally { world.h.dispose(); }
  }, 180_000);

  it('keeps legacy non-robot auxiliary owner/path and planner rejection, with ancestors available only by opt-in', async () => {
    const world = await robotHoverWorld('planner'), { viewer } = world;
    const mesh = new Mesh(new BoxGeometry(.1, .1, .1), new MeshBasicMaterial());
    try {
      const registry = viewer.registry!, rm = viewer.raycastManager!;
      const placement = findPlannerSelectableAncestor(world.robots[0].node)!;
      const sensor = new Object3D(); sensor.name = 'AuxiliarySensor'; sensor.userData._rvType = 'WebSensor'; placement.add(sensor);
      const path = `${registry.getPathForNode(placement)}/AuxiliarySensor`; registry.registerNode(path, sensor);
      mesh.position.set(40, 0, 0); viewer.scene.add(mesh); viewer.scene.updateMatrixWorld(true);
      rm.addAuxRaycastTarget(mesh, sensor);
      const origin = new Vector3(40, 0, 3), direction = new Vector3(0, 0, -1), allow = rm.getAllowFilter();
      // The real planner rejects this owner without a placement id, as before Phase 1.
      expect(rm.raycastRay(origin, direction)).toBeNull();
      rm.setAllowFilter(null);
      const hit = rm.raycastRay(origin, direction)!;
      expect(hit.path).toBe(path); expect(hit.contentNode).toBe(sensor); expect(registry.getNode(hit.path)).toBe(sensor);
      sensor.visible = false; expect(rm.raycastRay(origin, direction)).toBeNull(); sensor.visible = true;
      rm.setAllowFilter(allow);
      rm.addAuxRaycastTarget(mesh, sensor, { resolveAncestors: true });
      const optedIn = rm.raycastRay(origin, direction)!;
      expect(registry.getNode(optedIn.path)).toBe(placement); expect(optedIn.contentNode).toBe(sensor);
      placement.visible = false; expect(rm.raycastRay(origin, direction)).toBeNull();
    } finally { viewer.raycastManager?.removeAuxRaycastTarget(mesh); mesh.removeFromParent(); mesh.geometry.dispose(); mesh.material.dispose(); world.h.dispose(); }
  }, 180_000);
});
