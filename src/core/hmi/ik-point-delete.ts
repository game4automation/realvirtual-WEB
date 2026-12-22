// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotAddress, robotInputError, resolveRobotPoint } from './robot-path-command-resolution';
import { pointCommandRefusal } from './robot-point-refusal';
import type { NodeRegistry } from '../engine/rv-node-registry';
import { pointDeletePlan, isRemovablePointLeaf } from '../engine/rv-point-consumers';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import { getActiveEditTarget, getActivePersistenceTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-ref';
import type { RVViewer } from '../rv-viewer';
import { runLeaseBlocker } from './rv-run-lease';

export interface IKPointDeleteArgs { robotPath?: string; targetPath?: string; pathPath?: string; index?: number; keepNode?: boolean; force?: boolean }
/** Freeze the acting membership for macros before deletion removes it from the live inventory. */
export function resolveIKPointDeleteArgs<T extends IKPointDeleteArgs>(registry: NodeRegistry | null | undefined, args: T): T {
  const resolved = { ...args };
  if (args.robotPath) resolved.robotPath = robotAddress(registry, args.robotPath, 'RobotIK');
  if (args.targetPath) resolved.targetPath = robotAddress(registry, args.targetPath, 'IKTarget');
  if (args.pathPath) resolved.pathPath = robotAddress(registry, args.pathPath, 'IKPath');
  if (args.targetPath) {
    const hit = resolveRobotPoint(registry, args.targetPath, args.pathPath);
    if ('error' in hit) throw new Error(hit.error);
    if (!args.keepNode) resolved.pathPath = robotAddress(registry, hit.ikPathPath, 'IKPath');
  }
  return resolved;
}
/** Index-only and keepNode calls remove membership; a targetPath can delete a scene node. */
export function ikPointDeleteRefusal(viewer: RVViewer, args: IKPointDeleteArgs): string | undefined {
  const lease = runLeaseBlocker();
  if (lease) return lease.reason;
  const gate = pointCommandRefusal(viewer, { targetPath: args.targetPath ?? '', need: 'remove' });
  if (gate) return gate;
  const registry = viewer.registry;
  if (!registry) return 'No model is loaded.';
  if (args.robotPath) {
    const invalid = robotInputError(registry, args.robotPath, 'RobotIK');
    if (invalid) return invalid;
  }
  if (!args.targetPath) return args.pathPath ? robotInputError(registry, args.pathPath, 'IKPath') : undefined;
  const hit = resolveRobotPoint(registry, args.targetPath, args.pathPath);
  if ('error' in hit) return hit.error;
  if (args.robotPath && registry.getAddressForNode(hit.robot.node) !== robotAddress(registry, args.robotPath, 'RobotIK')) return 'The path does not belong to robotPath';
  if (args.keepNode === true) return;
  const node = hit.node;
  // No-document MCP viewers have an explicit live-only route. An open document
  // uses Save authority even before the point-editor feature has been activated.
  const document = getActiveAssetContext() || getActiveEditTarget().assetDocument || getSceneStore()
    ? robotPointDocumentRefusal() : undefined;
  if (document) return document;
  if (getActivePersistenceTarget() !== 'asset'
    && (args.force === true || node.userData.__rvAdded === true) && !isRemovablePointLeaf(node)) {
    return 'This point has authored structure. Open the asset editor to delete the complete subtree.';
  }
  return pointDeletePlan(registry, [node], { force: args.force, actingPath: hit.ikPath.node }).reason;
}
