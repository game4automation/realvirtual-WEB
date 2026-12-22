// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotPreview, type RobotPreviewPort } from '../engine/rv-robot-preview-port';
import { getActiveEditTarget, getActivePersistenceTarget } from './rv-edit-target';

export type RobotCommandKind = 'motion' | 'tcp-motion' | 'path-run' | 'teach' | 'author' | 'remove';

/** Both the document and runtime must belong to the active editor test run. */
export function isEditorTestRun(viewer: RVViewer): boolean {
  return getActivePersistenceTarget() === 'asset'
    && getActiveEditTarget().assetDocument?.lockOwner?.kind === 'test-run'
    && viewer.runtime?.isEditorTestActive === true;
}

/** One refusal rule per robot command kind for the asset editor; null = this gate does not refuse
 *  (the command's own checks — Play, ownership, limits — still apply). */
export function robotCommandRefusal(kind: RobotCommandKind, viewer: RVViewer, robot?: RVRobotIK): string | null {
  if (getActivePersistenceTarget() !== 'asset') return null;
  if (getActiveEditTarget().assetDocument?.lockOwner?.kind === 'test-run') {
    if (kind === 'teach' || kind === 'author' || kind === 'remove') return 'Stop the test run to teach';
  }
  if (isEditorTestRun(viewer)) {
    return kind === 'motion' || kind === 'tcp-motion' || kind === 'path-run' ? null : 'Stop the test run to teach';
  }
  switch (kind) {
    case 'motion': return robot && robotPreview.current?.available(robot) ? null : 'Start the test run to move the robot';
    case 'tcp-motion': return 'Start the test run to move the robot';
    case 'path-run': return 'Start the test run to run the path';
    case 'teach':
    case 'remove':
    case 'author': return null;
  }
}

/** Same allocation-free mode/provider check for execution and enablement. */
export function robotPreviewFor(viewer: RVViewer, robot: RVRobotIK): RobotPreviewPort | undefined {
  if (getActivePersistenceTarget() !== 'asset' || isEditorTestRun(viewer)) return;
  const provider = robotPreview.current;
  return provider?.available(robot) ? provider : undefined;
}
