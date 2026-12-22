// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 17
import type { FeatureLoader } from '../core/rv-feature-loader';
import { isReleased } from '../core/rv-release-gate';
export function definePoseSignalsFeature(features: FeatureLoader): void {
  // Public development feature: stage lives in release-gates.json, not the
  // private tier manifest. Stable/community production withholds registration.
  if (!isReleased('poseSignals.publish')) return;
  features.define({ id: 'pose-signals', label: 'Pose signals', origin: 'core',
    activation: ['component:PoseSignals'], authorableComponents: ['PoseSignals'],
    load: () => import('./pose-signals.body') });
}
