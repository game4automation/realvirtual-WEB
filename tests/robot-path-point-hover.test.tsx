// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { robotHoverWorld, pointerOverRobotPoint } from './helpers/robot-hover-world';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { dispatchCanvasClick } from './helpers/canvas-click';
import { pickRobotForPath } from '../src/core/engine/rv-planner-pick-filter';
import { findPlannerSelectableAncestor } from '../src/plugins/layout-planner/layout-predicates';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';

type Viewer = Awaited<ReturnType<typeof robotHoverWorld>>['viewer'];

async function markerPointer(viewer: Viewer, position: Vector3) {
  const { x, y } = await pointerOverRobotPoint(viewer, position);
  return { clientX: x, clientY: y };
}

function clickPixel(viewer: Viewer, pointer: { clientX: number; clientY: number }) {
  dispatchCanvasClick(viewer.renderer.domElement, pointer);
}

function expectNoPointAuxTargets(viewer: Viewer, point: import('three').Object3D) {
  const aux = viewer.raycastManager! as unknown as {
    _auxTargets: import('three').Object3D[];
    _auxOwners: WeakMap<import('three').Object3D, { node: import('three').Object3D }>;
  };
  // Bake-picking R15 (2026-11-29): labels and screen handles own no geometry picks.
  expect(aux._auxTargets.filter(mesh => aux._auxOwners.get(mesh)?.node === point)).toHaveLength(0);
}

describe('geometry-free robot path markers', () => {
  it('keeps labels out of auxiliary picking, picks markers over an opaque cover and selects robot geometry beside them', async () => {
    const world = await robotHoverWorld('hmi', true), { viewer } = world;
    try {
      const robot = world.robots[0], registry = viewer.registry!, rm = viewer.raycastManager!;
      const robotPath = registry.getPathForNode(robot.node)!;
      // The point editor owns the marker press (pointMarkerGizmos); without it a marker click is inert.
      viewer.use(new IKTargetEditPlugin());
      viewer.selectionManager.select(robotPath);
      const point = robot.getPaths()[0].targets[0], pos = new Vector3().setFromMatrixPosition(point.node.matrixWorld);
      expectNoPointAuxTargets(viewer, point.node);
      const pointer = await markerPointer(viewer, pos);
      // R15 amendment: the on-top handle wins even though R17's opaque cover
      // is the nearest geometry in the shared pipeline at this pixel.
      const surface = rm.pickDetailed(pointer);
      expect(surface).not.toBeNull();
      const cameraWorld = viewer.camera.getWorldPosition(new Vector3());
      expect(surface!.point.distanceTo(cameraWorld)).toBeLessThan(pos.distanceTo(cameraWorld));
      expect(robotTools.current!.pointMarkers.pick(pointer)).toBe(point.node);
      clickPixel(viewer, pointer);
      expect(viewer.selectionManager.getSnapshot().primaryPath).toBe(registry.getPathForNode(point.node));

      // The fixture's baked body is at the robot origin, away from the marker.
      const bodyPointer = await markerPointer(viewer, robot.node.getWorldPosition(new Vector3()));
      expect(robotTools.current!.pointMarkers.pick(bodyPointer)).toBeNull();
      const hit = pickRobotForPath(rm, bodyPointer);
      expect(hit).not.toBeNull();
      expect(registry.findInParent(hit!.contentNode!, 'RobotIK')).toBe(robot);
      clickPixel(viewer, bodyPointer);
      expect(viewer.selectionManager.getSnapshot().primaryPath).toBe(robotPath);
    } finally { world.h.dispose(); }
  }, 180_000);
  it.each(['hmi', 'planner', 'nested'] as const)('%s: an actual pointer hits a marker, hidden and disabled content does not', async kind => {
    const world = await robotHoverWorld(kind), { viewer } = world;
    try {
      const robot = world.robots[0], registry = viewer.registry!;
      const robotPath = registry.getPathForNode(robot.node)!;
      // The point editor owns the marker press (pointMarkerGizmos); without it a marker click is inert.
      const editor = new IKTargetEditPlugin(); viewer.use(editor);
      viewer.selectionManager.select(robotPath);
      const point = robot.getPaths()[0].targets[0], pos = new Vector3().setFromMatrixPosition(point.node.matrixWorld);
      const pointPath = registry.getPathForNode(point.node)!;
      expectNoPointAuxTargets(viewer, point.node);
      const pointer = await markerPointer(viewer, pos);
      expect(robotTools.current!.pointMarkers.pick(pointer)).toBe(point.node);
      clickPixel(viewer, pointer);
      expect(viewer.selectionManager.getSnapshot().primaryPath).toBe(pointPath);
      // R9/R17: hidden content cannot provide a screen handle either.
      viewer.selectionManager.select(robotPath);
      point.node.visible = false;
      expect(robotTools.current!.pointMarkers.pick(pointer)).toBeNull();
      clickPixel(viewer, pointer);
      expect([null, robotPath]).toContain(viewer.selectionManager.getSnapshot().primaryPath);
      point.node.visible = true;
      expect(robotTools.current!.pointMarkers.pick(pointer)).toBe(point.node);
      clickPixel(viewer, pointer);
      expect(viewer.selectionManager.getSnapshot().primaryPath).toBe(pointPath);
      pointEditorDocument.refusal = () => 'The document is not saveable';
      viewer.selectionManager.select(registry.getPathForNode(point.node)!);
      editor.onRender(); expect((editor as unknown as { gizmo: { visible: boolean } | null }).gizmo?.visible ?? false).toBe(false);
      if (kind !== 'hmi') {
        const placement = findPlannerSelectableAncestor(robot.node)!;
        const recipe = viewer.placements.placementEntries().find(e => e.node === placement)!;
        viewer.placements.setEnabledAssignments(new Map([[recipe.occurrence, false]]));
        await viewer.placements.disablePlacement(recipe);
        await viewer.whenSceneReady();
        viewer.selectionManager.clear();
        expect(robotTools.current!.pointMarkers.pick(pointer)).toBeNull();
        clickPixel(viewer, pointer);
        expect(viewer.selectionManager.getSnapshot().primaryPath).not.toBe(pointPath);
      }
    } finally { world.h.dispose(); }
  }, 180_000);
});
