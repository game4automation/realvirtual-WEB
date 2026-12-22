// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { addressedRobotTree } from './addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, referenceNode } from './nested-placement-fixture';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { withComponent, group } from '../fixtures/bake-fixture';
import { IKPathVisualizerPlugin } from '../../src/plugins/ik-path-visualizer-plugin';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';

export type RobotHoverWorldKind = 'hmi' | 'planner' | 'nested';
/** `extraPoints`: further IKTargets appended to the path (plan-2562 triads need more than one point). */
export async function robotHoverWorld(kind: RobotHoverWorldKind, occludePoint = false, withPath = true, extraPoints = 0) {
  const boot = await bootRealLoaderViewer(), viewer = boot.h.viewer;
  const planner = new LayoutPlannerPlugin(); viewer.use(planner); viewer.use(new IKPathVisualizerPlugin());
  viewer.modes.register({ id: 'hmi', label: 'HMI' });
  if (!await viewer.modes.setModeAsync('hmi')) throw new Error('HMI mode did not activate');
  const tree = addressedRobotTree(), robotNode = tree.children[0];
  const point = withComponent(new Group(), 'IKTarget', { AxisPos: [0, 10, 20, 0, 20, 0] });
  point.name = 'HoverPoint'; point.position.set(.45, .8, 0); setNodeId(point, 'hover-point'); robotNode.add(point);
  if (occludePoint) {
    const cover = new Mesh(new BoxGeometry(.5, .5, .1), new MeshStandardMaterial());
    cover.name = 'OpaqueCover'; cover.position.set(.45, .8, .7); robotNode.add(cover);
  }
  const extra = Array.from({ length: extraPoints }, (_, i) => {
    const next = withComponent(new Group(), 'IKTarget', { AxisPos: [0, 10, 20, 0, 20, 0] });
    next.name = `HoverPoint${i + 2}`; next.position.set(.45 - .15 * (i + 1), .8, .1 * (i + 1));
    next.rotation.set(.3 * (i + 1), .2, -.4 * (i + 1));
    setNodeId(next, `hover-point-${i + 2}`); robotNode.add(next);
    return { type: 'ComponentReference', componentType: 'IKTarget', address: `#hover-point-${i + 2}` };
  });
  robotNode.getObjectByName('ExistingPath')!.userData.realvirtual.IKPath.Path = [
    { type: 'ComponentReference', componentType: 'IKTarget', address: '#hover-point' }, ...extra,
  ];
  if (!withPath) robotNode.getObjectByName('ExistingPath')!.removeFromParent();
  let bytes = await exportAssetGlb(tree, tree.name);
  if (kind !== 'hmi') {
    const armUrl = dataUrlOf(bytes), layout = group('Project'), cell = group('TwoRobots');
    const container = kind === 'nested' ? cell : layout;
    container.add(referenceNode('RobotOne', 'one', armUrl, true, [-1, 0, 0], 'cat:hover-arm'));
    container.add(referenceNode('RobotTwo', 'two', armUrl, true, [1, 0, 0], 'cat:hover-arm'));
    if (kind === 'nested') layout.add(referenceNode('Cell', 'cell', dataUrlOf(await exportAssetGlb(cell, cell.name)), true, [3, 0, 0], 'cat:hover-cell'));
    bytes = await exportAssetGlb(layout, layout.name);
  }
  try {
    await viewer.loadModel('robot-hover.glb', { data: bytes, selfContained: true }); await viewer.whenSceneReady();
    if (kind !== 'hmi') {
      viewer.modes.register({ id: 'planner', label: 'Planner' });
      if (!await viewer.modes.setModeAsync('planner')) throw new Error('Planner mode did not activate');
      await viewer.whenSceneReady();
    }
    const robots = viewer.registry!.getAll<RVRobotIK>('RobotIK').map(r => r.instance);
    return { ...boot, viewer, planner, robots };
  } catch (error) { boot.h.dispose(); throw error; }
}

/** Actual pointer event through the canvas and the frame-paced hover sampler. */
export async function pointerOverRobotPoint(viewer: Awaited<ReturnType<typeof robotHoverWorld>>['viewer'], point: Vector3) {
  const camera = viewer.camera, canvas = viewer.renderer.domElement;
  camera.position.copy(point).add(new Vector3(0, 0, 3)); camera.lookAt(point); camera.updateMatrixWorld(true);
  viewer.controls.target.copy(point); viewer.scene.updateMatrixWorld(true);
  const ndc = point.clone().project(camera), rect = canvas.getBoundingClientRect();
  const x = rect.left + (ndc.x + 1) * rect.width / 2, y = rect.top + (1 - ndc.y) * rect.height / 2;
  const rm = viewer.raycastManager!; rm.setEnabled(true);
  const sequence = rm.hoverSampleSequence;
  canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, bubbles: true, pointerId: 1 }));
  for (let i = 0; i < 20 && rm.hoverSampleSequence === sequence; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  return { x, y, sequence };
}
