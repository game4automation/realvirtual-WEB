// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { ComponentSection } from './rv-component-section';
import { buildRobotPoseVirtualComponent, robotPoseKey } from './rv-robot-pose-section';
import { useChangeGatedTick } from '../../hooks/use-change-gated-tick';
import type { RVViewer } from '../rv-viewer';
import type { SignalStore } from '../engine/rv-signal-store';

const NOOP = () => {};
const NO_OVERRIDES = new Set<string>();

/**
 * Lazily loaded read-only "Robot pose" section of a selected RobotIK (plan-2379).
 * It polls the pose itself, so a robot moved without any signal change refreshes.
 */
export default function RobotPosePanel({ viewer, nodePath, signalStore }: { viewer: RVViewer; nodePath: string | null; signalStore: SignalStore | null }) {
  useChangeGatedTick({ resetKey: nodePath ?? '', read: () => robotPoseKey(viewer, nodePath) });
  const vc = buildRobotPoseVirtualComponent(viewer, nodePath);
  if (!vc) return null;
  return <ComponentSection nodePath={nodePath ?? ''} componentType={vc.type} data={vc.data} overriddenFields={NO_OVERRIDES}
    consumedOnly={false} readOnlyLive onFieldEdit={NOOP} onFieldReset={NOOP} onResetComponent={NOOP} viewer={viewer} signalStore={signalStore} />;
}
