// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { DrawnRobotPoint, RobotToolSlots } from './rv-robot-tools-types';
import type { Object3D } from 'three';
import type { GizmoHandle } from './rv-gizmo-manager';
import type { OverlayCategory } from '../overlay-visibility-store';
import type { RobotPointGizmo } from './rv-robot-tools-types';

/**
 * Synchronous seams; implementations arrive with component:RobotIK.
 * `handover` (plan-2404 Phase 2c): the position follower's handover decisions, installed by the RobotIK activation
 * AND by every DES restore of follower handover state (`installFollowerHandover`), so a restored hold/pending works
 * without RobotIK. Module-global but stateless (decision functions only; the state lives on the per-viewer drives and
 * followers), therefore never cleared - nothing to tear down (plugins 3/4).
 * `pathVisual` (plan-2585): the one path drawing block (`rv-path-visual.ts`), installed idempotently by every feature
 * that draws paths (robot tools, mechanism planner); stateless factory like `handover`, never cleared.
 */
export const robotTools: RobotToolSlots = {};

/** Drawn handles outlive lazy RobotTools arrival; the visualizer owns membership. */
export const drawnRobotPoints = new Map<GizmoHandle, DrawnRobotPoint>();
export const drawnRobotPathLines = new Map<Object3D, OverlayCategory>();
export const pointMarkerGizmos = new Map<Object3D, () => RobotPointGizmo | null>();
