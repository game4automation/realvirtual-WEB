// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585: the real viewer, visualizer and robot tools with the development gate
 * `path.visual` on, plus typed views of the drawing the IK adapter builds.
 */
import { vi } from 'vitest';
import type { Object3D } from 'three';
import { robotHoverWorld } from './robot-hover-world';
import { robotTools } from '../../src/core/engine/rv-robot-tools-port';
import type { GizmoHandle } from '../../src/core/engine/rv-gizmo-manager';
import type { RVIKPath } from '../../src/core/engine/rv-ik-path';
import type { IKPathVisualizerPlugin } from '../../src/plugins/ik-path-visualizer-plugin';
import type { PathVisual } from '../../src/core/engine/rv-path-visual';

export type PathWorld = Awaited<ReturnType<typeof robotHoverWorld>>;
export interface VisualView { markers: GizmoHandle[]; labels: GizmoHandle[]; targetNodes: Object3D[]; line: Object3D | null }
interface VisualizerView { shown: Map<RVIKPath, VisualView>; onRender(): void; onModelCleared(): void }

export async function pathVisualWorld(extraPoints = 2, gates: string[] = ['path.visual']): Promise<PathWorld> {
  vi.stubGlobal('__RV_RELEASED_GATES__', gates);
  return robotHoverWorld('hmi', false, true, extraPoints);
}

export const visualizerOf = (world: PathWorld) =>
  world.viewer.getPlugin<IKPathVisualizerPlugin>('ik-path-visualizer') as unknown as VisualizerView;
export const ikPathOf = (world: PathWorld) => world.viewer.registry!.getAll<RVIKPath>('IKPath')[0].instance;
export const visualOf = (world: PathWorld) => visualizerOf(world).shown.get(ikPathOf(world))!;
/** The PathVisual the IK adapter (rv-robot-point-triads.ts) built for the visualizer's path visual. */
export const pathVisualOf = (world: PathWorld): PathVisual => {
  const paths = (robotTools.current!.pointTriads as unknown as { paths: Map<object, { visual: PathVisual }> }).paths;
  return paths.get(visualOf(world))!.visual;
};

/** One frame: current matrices, then the visualizer's render hook. */
export function frame(world: PathWorld): void {
  world.viewer.camera.updateMatrixWorld(true); world.viewer.scene.updateMatrixWorld(true);
  visualizerOf(world).onRender();
}
