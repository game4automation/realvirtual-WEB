// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 18
import type { FeatureLoader } from '../core/rv-feature-loader';
import { registerPanelOpener, type PanelOpener } from '../core/hmi/panel-registry';
export function defineRobotQuickProgramFeature(features: FeatureLoader): void {
  features.define({ id: 'robot-quick-program', label: 'Robot tools', origin: 'core',
    // component:IKTarget (plan-2516 S3): the point's transform-commit participant loads before
    // prepare/bake also for a model with path points but no RobotIK of its own.
    activation: ['component:RobotIK', 'component:IKTarget', 'component:IKPath', 'component:MotionTarget', 'command:ik.robot.stop', 'command:ik.robot.teach', 'command:ik.robot.goTo', 'command:ik.robot.jog',
      'command:ik.target.solutions', 'command:ik.target.toggleSolutions', 'command:ik.robot.configurations', 'command:ik.robot.previewConfiguration', 'command:ik.robot.switchConfiguration'],
    load: () => import('./robot-quick-program.body') });
  const opener: PanelOpener = {
    title: 'Export program', targetComponentType: 'realvirtual.IKPath',
    // A context window for one IKPath (plan-2578 P4, W3): one instance, a second
    // path retargets it; the store sets `currentTarget` once it is loaded.
    kind: 'context',
    isOpen: (target) => {
      const current = opener.currentTarget?.();
      return current !== undefined && (target === undefined || current === target);
    },
    setOpen: (open, target, ctx) => {
      const root = ctx.viewer.currentModelRoot;
      return import('../core/hmi/robot-export-window-store').then(m => m.setRobotExportWindowOpen(opener, open, target, ctx, root));
    },
  };
  registerPanelOpener('robot-program-export', opener);
}
