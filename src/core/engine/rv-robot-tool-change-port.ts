// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Matrix4, type Object3D } from 'three';
import type { RVRobotIK } from './rv-robot-ik';
import { isReleased } from '../rv-release-gate';

/** Runtime relation, independent of physical parenting and authoring kinematics. */
export interface ToolTransform { readonly parent: Object3D | null; readonly local: Matrix4 }
export interface RobotToolChangeState {
  readonly flangeState: 'default' | 'empty' | 'coupled';
  readonly coupledTool: Object3D | null;
  readonly releasedTools: readonly { tool: Object3D; seat: Object3D }[];
}
const couplingListeners = new Set<(robot: Object3D) => void>();
/** Runtime revisions, including reset and removal; observers release their subscription. */
export function onToolCouplingChanged(listener: (robot: Object3D) => void): () => void {
  couplingListeners.add(listener);
  return () => { couplingListeners.delete(listener); };
}
export function notifyToolCouplingChanged(robot: Object3D): void {
  for (const listener of couplingListeners) listener(robot);
}
export type ToolChangeFailure = 'tool-change-unavailable' | 'tool-change-des-unsupported' | 'tool-change-flange-occupied'
  | 'tool-change-storage-occupied' | 'tool-change-storage-empty' | 'tool-change-in-motion'
  | 'tool-change-not-at-storage' | 'tool-change-invalid-tool';
export type ToolChangeResult = { ok: true } | { ok: false; code: ToolChangeFailure };

/** Implemented by the optional runtime; core never imports its implementation. */
export interface RobotToolChangePort {
  stateOf?(robot: RVRobotIK): RobotToolChangeState | null;
  availability?(robot: RVRobotIK): ToolChangeFailure | null | undefined;
  change(robot: RVRobotIK, seat: Object3D, action: 'take' | 'release', toleranceMm: number): ToolChangeResult | null;
  transformOf(node: Object3D): ToolTransform | null;
  authoredPoseOf(node: Object3D): Matrix4 | null;
  refresh(): void;
  reset(root: Object3D): void;
}
const ports: RobotToolChangePort[] = [];

/** Cold readout; runtime identities are converted to addresses by the query. */
export function robotToolChangeState(robot: RVRobotIK): RobotToolChangeState | null {
  if (!isReleased('robot.toolSocket')) return null;
  for (const port of ports) {
    const state = port.stateOf?.(robot);
    if (state) return state;
  }
  return null;
}

/** Read-only preflight, before any axis command (including DES refusals). */
export function toolChangeAvailability(robot: RVRobotIK): ToolChangeFailure | null {
  if (isReleased('robot.toolSocket')) {
    for (const port of ports) {
      const result = port.availability?.(robot);
      if (result !== undefined) return result;
    }
  }
  return 'tool-change-unavailable';
}

/** A model-scoped service releases this registration when its feature is torn down. */
export function registerRobotToolChangePort(port: RobotToolChangePort): () => void {
  ports.push(port);
  return () => { const index = ports.indexOf(port); if (index >= 0) ports.splice(index, 1); };
}

/** Community / inactive-feature stub is an explicit refusal. */
export function requestToolChange(robot: RVRobotIK, seat: Object3D, action: 'take' | 'release', toleranceMm = 5): ToolChangeResult {
  if (isReleased('robot.toolSocket')) {
    for (let i = 0; i < ports.length; i++) {
      const result = ports[i].change(robot, seat, action, toleranceMm);
      if (result) return result;
    }
  }
  return { ok: false, code: 'tool-change-unavailable' };
}

export function toolTransformOf(node: Object3D): ToolTransform | null {
  if (!isReleased('robot.toolSocket')) return null;
  for (let i = 0; i < ports.length; i++) {
    const transform = ports[i].transformOf(node);
    if (transform) return transform;
  }
  return null;
}

/** Allocation-free observation point, after axis writers and before readers. */
export function refreshCoupledTools(): void {
  if (!isReleased('robot.toolSocket')) return;
  for (let i = 0; i < ports.length; i++) ports[i].refresh();
}

export function resetRobotToolChanges(root: Object3D): void {
  for (let i = 0; i < ports.length; i++) ports[i].reset(root);
}

const local = new Matrix4();
/** Current logical world pose; no scene matrix refresh or scene write. */
export function readToolWorldMatrix(node: Object3D, out: Matrix4): Matrix4 {
  const transform = toolTransformOf(node);
  const parent = transform ? transform.parent : node.parent;
  if (parent) readToolWorldMatrix(parent, out); else out.identity();
  if (transform) out.multiply(transform.local);
  else out.multiply(node.matrixAutoUpdate ? local.compose(node.position, node.quaternion, node.scale) : node.matrix);
  return out;
}

/** Restores only the export copy. Save isolation also applies if the gate changed. */
export function restoreAuthoredToolPose(live: Object3D, copy: Object3D): void {
  for (let i = 0; i < ports.length; i++) {
    const pose = ports[i].authoredPoseOf(live);
    if (!pose) continue;
    copy.matrix.copy(pose);
    pose.decompose(copy.position, copy.quaternion, copy.scale);
    copy.matrixWorldNeedsUpdate = true;
    return;
  }
}

/**
 * Transform-only export views share geometry/material/userData read-only. Unlike
 * Object3D.clone(), this can also view a live tree with non-JSON engine metadata.
 * Every transform and children array belongs to the view; exporters can update
 * them without touching the simulation. No identity is minted or persisted here.
 */
export function authoredToolPoseExportView(root: Object3D): Object3D {
  // Without a runtime nothing can have moved: export the live tree exactly as before.
  if (ports.length === 0) return root;
  const viewOf = (live: Object3D, parent: Object3D | null): Object3D => {
    const view = Object.create(live) as Object3D;
    Object.defineProperties(view, {
      parent: { value: parent, writable: true }, children: { value: [], writable: true },
      position: { value: live.position.clone() }, quaternion: { value: live.quaternion.clone() },
      scale: { value: live.scale.clone() }, matrix: { value: live.matrix.clone() },
      matrixWorld: { value: live.matrixWorld.clone() },
    });
    restoreAuthoredToolPose(live, view);
    for (const child of live.children) view.children.push(viewOf(child, view));
    return view;
  };
  return viewOf(root, null);
}
