// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createElement } from 'react';
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { SolutionPreviewController } from '../engine/rv-robot-solution-preview';
import { robotTools } from '../engine/rv-robot-tools-port';
import { RobotSolutionMenu } from './robot-solution-menu';
import { popoverContentRegistry, popoverStore } from './popover-store';

/** Model-scoped registrations and robot-scoped controllers, hosted by RobotMotionRuntime. */
export class RobotSolutionMenuRuntime {
  private readonly controllers = new Map<RVRobotIK, SolutionPreviewController>();
  private unregister: (() => void) | null = null;
  constructor(private readonly viewer: RVViewer) {}
  start(): void {
    this.unregister ??= popoverContentRegistry.register('ik-solutions',
      () => createElement(RobotSolutionMenu, { viewer: this.viewer }), { owner: this });
  }
  show(robot: RVRobotIK, angles: readonly number[], railMm?: number): () => void {
    if (!this.unregister) return () => {};
    // Only one menu row is hovered, even across robots/retargeting.
    for (const [other, controller] of this.controllers) if (other !== robot) controller.hide();
    let controller = this.controllers.get(robot);
    if (!controller) {
      controller = new SolutionPreviewController(robot,
        () => robotTools.current!.solutionGhost(this.viewer.scene), () => this.viewer.markRenderDirty());
      this.controllers.set(robot, controller);
    }
    return controller.show(angles, railMm);
  }
  frame(): void {
    if (!this.controllers.size) return;
    const robots = this.viewer.registry?.getAll<RVRobotIK>('RobotIK');
    for (const [robot, controller] of this.controllers) {
      if (!robots?.some(row => row.instance === robot)) {
        controller.dispose(); this.controllers.delete(robot); popoverStore.hide('ik-solutions');
      } else controller.frame();
    }
  }
  remove(robot: RVRobotIK): void {
    this.controllers.get(robot)?.dispose(); this.controllers.delete(robot);
    popoverStore.hide('ik-solutions');
  }
  stop(): void {
    popoverStore.hide('ik-solutions');
    this.unregister?.(); this.unregister = null;
    for (const controller of this.controllers.values()) controller.dispose();
    this.controllers.clear();
  }
}
