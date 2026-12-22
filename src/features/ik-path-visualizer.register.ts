// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 20
import type { FeatureLoader } from '../core/rv-feature-loader';

export const IK_PATH_VISUALIZER_FEATURE = 'ik-path-visualizer';

export function defineIkPathVisualizerFeature(features: FeatureLoader): void {
  features.define({
    id: IK_PATH_VISUALIZER_FEATURE,
    label: 'IK path visualizer',
    plugin: { id: IK_PATH_VISUALIZER_FEATURE, userToggle: true },
    activation: ['component:RobotIK', 'component:IKPath', 'component:IKTarget', 'component:MotionTarget'],
    origin: 'core',
    load: () => import('./ik-path-visualizer.body'),
  });
}
