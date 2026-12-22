// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { resolveIKPathTarget } from '../engine/rv-ik-path-target';
import type { RVViewer } from '../rv-viewer';
import type { RVIKTarget } from '../engine/rv-ik-target';
import { resolveBoundPath, resolveRobotPoint } from './robot-path-command-resolution';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { editorOwnerOf, robotMotionRefusal, robotPointDisplayRefusal } from '../engine/rv-robot-point-editor';
import { robotCommandRefusal } from './robot-command-gates';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { getActiveEditTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-ref';
import { runLeaseBlocker } from './rv-run-lease';

export interface PointSolutionInput {
  path?: import('../engine/rv-ik-path').RVIKPath;
  registry?: import('../engine/rv-node-registry').NodeRegistry;
  configuration?: import('../engine/rv-ik-configured-solution').ArmConfiguration;
  enumerate?: boolean;
  seed?: readonly number[];
  options?: { preserveTurns?: boolean; external?: { mode: 'Fixed' | 'Auto'; valueMm?: number; previousMm?: number }; frozenNoSolution?: boolean };
}
/** Installed by the robot feature; this eager leaf never imports a solver or a command body. */
export const pointSolutionAuthority: { refusal?: (robot: RVRobotIK, target: RVIKTarget, index?: number, input?: PointSolutionInput) => string | null } = {};

export interface PointCommandArgs {
  targetPath: string;
  pathPath?: string;
  need: 'motion' | 'edit' | 'reorder' | 'solve' | 'remove';
  index?: number;
  fromIndex?: number;
  requireIdle?: boolean;
  solution?: PointSolutionInput;
  /** Execution already has its authoritative solve outcome, including frozen replay diagnostics. */
  solutionRefusal?: () => string | null;
}

/** Argument-based point authority shared by command discovery and execution. */
export function pointCommandRefusal(viewer: RVViewer, a: PointCommandArgs): string | null {
  const lease = runLeaseBlocker();
  if (lease) return lease.reason;
  // Delete owns its membership, stray-target, force and no-document rules.
  if (a.need === 'remove') return robotCommandRefusal('remove', viewer);
  if (a.need !== 'reorder' && (typeof a.targetPath !== 'string' || !a.targetPath.trim())) return 'targetPath is required';
  const registry = viewer.registry;
  if (!registry) return 'No model is loaded.';
  if (a.need === 'reorder') {
    const selected = resolveBoundPath(registry, a.pathPath);
    if ('error' in selected) return selected.error;
    const reorderPath = selected.ikPath;
    const n = reorderPath.targets.length;
    const refs = reorderPath.node.userData.realvirtual?.IKPath?.Path;
    const count = Array.isArray(refs) ? refs.length : 0;
    if (!Array.isArray(refs) || count !== n || refs.some(ref => !resolveIKPathTarget(registry!, reorderPath.node, ref))) {
      return `IKPath.Path carries ${count} reference(s) but only ${n} of them resolve to an IKTarget. `
        + 'Reordering by index would then move a different waypoint than the one named. Repair the unresolved '
        + 'references first — web_query("ik.path.inspect", {pathPath}) lists both counts.';
    }
    if (![a.fromIndex, a.index].every(i => Number.isInteger(i) && i! >= 0 && i! < n)) {
      return `fromIndex / toIndex must lie in 0..${n - 1} (this path has ${n} waypoint(s)).`;
    }
  }
  const found = resolveRobotPoint(registry, a.targetPath, a.pathPath);
  if ('error' in found) return found.error;
  const gate = robotCommandRefusal(a.need === 'motion' ? 'motion' : 'author', viewer, found.robot);
  if (gate) return gate;
  if (a.need !== 'motion') {
    const scene = getSceneStore();
    // Legacy viewer/transient workspaces remain editable through editRoute's live/document route.
    // Persisted documents still use Save authority, independently of feature activation.
    if (getActiveAssetContext() || getActiveEditTarget().assetDocument || (scene?.getSnapshot().draft && !scene.isTransient())) {
      const document = robotPointDocumentRefusal();
      if (document) return document;
    }
  }
  if (a.need !== 'motion' && a.need !== 'reorder') {
    const rig = robotPointDisplayRefusal(found.robot);
    if (rig) return rig;
  }
  // Teach reads the current robot pose; solve only authors a ghost while busy.
  if (a.requireIdle || a.need === 'motion') {
    const busy = robotMotionRefusal(found.robot, editorOwnerOf(found.robot));
    if (busy) return busy;
  }
  if (a.need === 'solve') {
    if (a.index !== undefined && !Number.isInteger(a.index)) return 'Solution index is out of range';
    return a.solutionRefusal ? a.solutionRefusal() : pointSolutionAuthority.refusal
      ? pointSolutionAuthority.refusal(found.robot, found.target, a.index, { ...a.solution, path: found.ikPath, registry }) : 'Robot solution authority unavailable';
  }
  return null;
}
