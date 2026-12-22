// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { clearResolvedReferences } from './rv-resolved-reference-holders';

/**
 * Attach an RVComponent instance to a Three.js node's userData as
 * `_rvComponentInstance`. The property is NON-ENUMERABLE so Three.js's
 * `Object3D.clone()` (which does `JSON.parse(JSON.stringify(userData))` on
 * userData) doesn't try to serialize the circular instance↔node reference.
 * Direct access `node.userData._rvComponentInstance` still works.
 *
 * Re-assignable (writable/configurable) so re-running the scene loader for
 * the same node (e.g. hot-reload) doesn't throw on re-definition.
 */
export function setComponentInstance(node: Object3D, instance: object): void {
  const list = _instanceList(node, true)!;
  if (!list.includes(instance)) list.push(instance);
  if (node.userData._rvComponentInstance) return; // first-writer wins
  Object.defineProperty(node.userData, '_rvComponentInstance', {
    value: instance,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

/**
 * The ORDERED list of component instances attached to a node (plan-417 §2.4).
 *
 * A Unity node legitimately carries several rv_extras components — the demo
 * scene buttons put `SceneButtonMoveable` AND `SceneButtonBase` on the same
 * node. `_rvComponentInstance` can only ever hold one of them ("first-writer
 * wins", kept for every existing single-instance consumer), so the full set
 * lives alongside it in a non-enumerable `_rvComponentInstances` array in
 * registration order. Falls back to the single instance for nodes that were
 * stamped directly (components that define `_rvComponentInstance` themselves),
 * and to an empty array for nodes without any component.
 */
export function getComponentInstances(node: Object3D): readonly object[] {
  const list = _instanceList(node, false);
  if (list && list.length > 0) return list;
  const single = node.userData?._rvComponentInstance as object | undefined;
  return single ? [single] : EMPTY_INSTANCES;
}

/** Optional hook: a component whose node can be moved WITHOUT motion (plan-2325). */
export interface PoseDiscontinuityAware {
  /** The node (or an ancestor) jumped — a transform op, undo / redo, a path wrap. */
  onPoseDiscontinuity?(): void;
}

/**
 * Tell every component in the subtree of `root` that its pose jumped: an
 * editor transform op (incl. undo / redo) or a wrap of a runtime clone along
 * its path is no motion. Components that integrate motion over ticks (a
 * pushing `TransportStopper`) drop their pose history; all others ignore it.
 */
export function notifyPoseDiscontinuity(root: Object3D): void {
  root.traverse((node) => {
    const list = getComponentInstances(node);
    for (let i = 0; i < list.length; i++) (list[i] as PoseDiscontinuityAware).onPoseDiscontinuity?.();
  });
}

/**
 * Detach one instance from a node — the counterpart of
 * {@link setComponentInstance}, used by component `dispose()` and the runtime
 * node teardown. Removes it from the ordered list and, when it was also the
 * single `_rvComponentInstance`, promotes the next remaining instance (or
 * drops the property when none is left).
 */
export function removeComponentInstance(node: Object3D, instance: object): void {
  clearResolvedReferences(instance);
  const list = _instanceList(node, false);
  if (list) {
    const i = list.indexOf(instance);
    if (i >= 0) list.splice(i, 1);
  }
  if (node.userData?._rvComponentInstance !== instance) return;
  const next = list && list.length > 0 ? list[0] : undefined;
  if (next) node.userData._rvComponentInstance = next;
  else delete node.userData._rvComponentInstance;
}

const EMPTY_INSTANCES: readonly object[] = Object.freeze([]);

/** The node's instance array; created (non-enumerable) on demand. */
function _instanceList(node: Object3D, create: boolean): object[] | undefined {
  const existing = node.userData?._rvComponentInstances as object[] | undefined;
  if (existing || !create) return existing;
  const list: object[] = [];
  // Non-enumerable for the same reason as `_rvComponentInstance`: Three.js
  // clones userData through a JSON round-trip and would choke on the circular
  // instance ↔ node reference.
  Object.defineProperty(node.userData, '_rvComponentInstances', {
    value: list,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return list;
}
