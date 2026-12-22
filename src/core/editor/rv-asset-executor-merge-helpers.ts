// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Node helpers of the mesh-merge and mesh-separate executors: name collisions, property and
 * group parity of an output, local-matrix rebasing. Moved out of `rv-asset-executors.ts`
 * unchanged (file-size ratchet); pure functions on nodes, no executor state.
 */

import { Matrix4, type Mesh, type Object3D } from 'three';
import { GROUP_KEY_RE } from '../engine/rv-group-sync';
import type { MergeKeptNodeSpec, MergeMeshOp } from './rv-asset-ops';

/**
 * The first recorded output name that would collide under its owner, or `null`.
 *
 * Names are applied VERBATIM on replay (same contract as `separateMesh.childNames`), so a
 * collision has to be reported rather than silently renamed — a rename would shift the
 * paths every later op in the draft refers to.
 */
export function firstOutputNameCollision(
  op: MergeMeshOp,
  keptByNode: Map<Object3D, MergeKeptNodeSpec>,
): string | null {
  const takenByOwner = new Map<string, Set<string>>();
  for (const [node, spec] of keptByNode) {
    let taken = takenByOwner.get(spec.ownerPath);
    if (!taken) { taken = new Set<string>(); takenByOwner.set(spec.ownerPath, taken); }
    taken.add(node.name);
  }
  for (const spec of op.outputs) {
    // The 'root' output's name lives under the root's PARENT (it replaces the root), so
    // it never competes with the kept children that end up beneath it.
    if (spec.role === 'root') continue;
    let taken = takenByOwner.get(spec.ownerPath);
    if (!taken) { taken = new Set<string>(); takenByOwner.set(spec.ownerPath, taken); }
    if (taken.has(spec.name)) {
      return `recorded output name "${spec.name}" collides under "${spec.ownerPath}"`;
    }
    taken.add(spec.name);
  }
  return null;
}

/**
 * Property parity for the mesh that REPLACES the merged subtree root (plan-372 §2.6
 * step 8). Anything missing here is a property the asset silently loses on a merge.
 */
export function applyRootParity(mesh: Mesh, root: Object3D, localMatrix: Matrix4, worldMatrix: Matrix4): void {
  localMatrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
  // Both: the TRS for anything that recomputes, the matrix for the frozen case where
  // nothing will.
  mesh.matrix.copy(localMatrix);
  mesh.matrixWorld.copy(worldMatrix);
  mesh.matrixAutoUpdate = root.matrixAutoUpdate;
  mesh.matrixWorldAutoUpdate = root.matrixWorldAutoUpdate;
  mesh.visible = root.visible;
  mesh.layers.mask = root.layers.mask;
  mesh.castShadow = root.castShadow;
  mesh.receiveShadow = root.receiveShadow;
  mesh.renderOrder = root.renderOrder;
  mesh.frustumCulled = root.frustumCulled;
  // Deep copy — a shared userData object would mean every later edit on the output also
  // mutates the original parked in the trash.
  mesh.userData = cloneUserData(root.userData as Record<string, unknown>);
}

/**
 * Ensure the node carries a `Group`/`Group_N` extra for every resolved group name.
 *
 * `rv-group-sync` derives membership EXCLUSIVELY from `userData.realvirtual.Group*`, so
 * an output without these extras silently drops out of its groups — no overlay, no
 * visibility switching, and the loss survives the GLB round-trip.
 */
export function applyGroupExtras(node: Object3D, groupNames: string[]): void {
  if (groupNames.length === 0) return;
  const ud = node.userData as Record<string, unknown>;
  const rv = { ...(ud['realvirtual'] as Record<string, unknown> | undefined) };

  const present = new Set<string>();
  for (const key of Object.keys(rv)) {
    if (!GROUP_KEY_RE.test(key)) continue;
    const name = (rv[key] as Record<string, unknown> | undefined)?.['GroupName'];
    if (typeof name === 'string') present.add(name);
  }
  for (const name of groupNames) {
    if (present.has(name)) continue;
    let key = 'Group';
    for (let n = 1; key in rv; n++) key = `Group_${n}`;
    rv[key] = { GroupName: name };
    present.add(name);
  }
  ud['realvirtual'] = rv;
}

/** Re-express a node's local TRS under a new parent so its WORLD pose is unchanged. */
export function rebaseLocalMatrix(node: Object3D, target: Object3D): void {
  const local = new Matrix4().copy(target.matrixWorld).invert().multiply(node.matrixWorld);
  local.decompose(node.position, node.quaternion, node.scale);
  node.matrix.copy(local);
}

/** Put a recorded local matrix back, TRS and matrix alike (frozen nodes need both). */
export function restoreLocalMatrix(node: Object3D, matrix: Matrix4): void {
  matrix.decompose(node.position, node.quaternion, node.scale);
  node.matrix.copy(matrix);
}

/** First generated name that collides with an existing sibling, or with itself. */
export function firstNameCollision(names: readonly string[], siblings: readonly Object3D[]): string | null {
  const taken = new Set(siblings.map((c) => c.name));
  for (const name of names) {
    if (taken.has(name)) return name;
    taken.add(name);
  }
  return null;
}

/**
 * Deep copy of a node's `userData`.
 *
 * JSON round-trip on purpose (same as `deepCloneJSON`): it drops exactly the
 * things that must not be copied — the non-enumerable `_rvComponentInstance` /
 * `_rvComponentInstances` back-references and any function — while duplicating
 * `realvirtual` deeply, so
 * the Group and the parked original never share a mutable object.
 */
export function cloneUserData(userData: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(userData ?? {})) as Record<string, unknown>;
  } catch {
    // A non-serializable extra (should not happen — rv_extras are JSON) must not
    // cost the whole split; fall back to a shallow copy with a cloned rv block.
    const shallow: Record<string, unknown> = { ...userData };
    const rv = shallow['realvirtual'];
    if (rv && typeof rv === 'object') shallow['realvirtual'] = { ...(rv as Record<string, unknown>) };
    return shallow;
  }
}
