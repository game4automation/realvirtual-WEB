// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import { getActiveEditTarget } from './rv-edit-target';
import type { SetFieldOp, UnsetFieldOp } from './scene/rv-scene-edits';

/** Cold non-switch overrides must stay synchronous too. Distinguishing them
 * requires this structural scan before loading the guard; a type-only test
 * would defer ordinary overrides as well. Identity checks run here; refusal rules stay lazy. */
// plan-2807 fix-2 #2: a stored or written AssetSocket.ActiveTcp also reaches the lazy owner
// rule (node-identity 14) at every entry, cold ones included. Only a dispatch test: the
// rule itself checks the robot.namedTcps gate, and an unchanged value passes there.
const FIELDS: Record<string, string> = { RobotIK: 'ToolSocket', AssetReference: 'enabled', AssetSocket: 'ActiveTcp' };
function mayWrite(type: string, data?: unknown, changes?: Record<string, unknown>): boolean {
  type = type.replace(/_\d+$/, '');
  if (Object.hasOwn(FIELDS, type)) return Object.hasOwn(changes ?? data ?? {}, FIELDS[type]);
  return type === 'AssetOverrides' && (!changes || Object.hasOwn(changes, 'byAddress'))
    && [data, changes].some(value => Object.values((value as { byAddress?: Record<string, Record<string, unknown>> })?.byAddress ?? {})
      .some(patch => patch && Object.entries(patch).some(([key, value]) => mayWrite(key, value))));
}
export { mayWrite as mayWritePlacementEnabled };

type Guard = typeof import('./placement-write-guards');
let guard: Promise<Guard> | undefined, ready: Guard | undefined;
const loadDefault = () => import('./placement-write-guards');
let importer = loadDefault;
export function setPlacementGuardImportForTests(load = loadDefault) {
  importer = load;
  guard = ready = undefined;
}
const loadGuard = () => guard ??= importer().then(m => ready = m, error => {
  guard = undefined;
  throw error;
});
export const placementWriteGuard = (...args: Parameters<typeof mayWrite>) => mayWrite(...args) ? loadGuard() : undefined;

export function placementOpGuard(viewer: RVViewer, op: SetFieldOp | UnsetFieldOp, inverse: boolean) {
  if (op.placementEnabledAddress || mayWrite(op.componentType,
    viewer.registry?.getNode(op.nodePath)?.userData.realvirtual?.[op.componentType],
    { [op.fieldName]: inverse ? op.prev : op.kind === 'setField' ? op.value : undefined }))
    return loadGuard().then(m => m.applyPlacementOp(viewer, op, inverse));
}

export const placementWriteReady: Guard['placementWriteReady'] = (...args) => {
  const [type, data, changes, viewer] = args;
  if (!mayWrite(type, data, changes)) return true;
  if (ready) return ready.placementWriteReady(...args);
  const state = () => [viewer?.currentModelRoot, viewer?.documentOpenId, getActiveEditTarget()];
  const origin = state();
  const deliver = (callback: () => void) => () => {
    if (state().every((v, i) => v === origin[i])) callback();
  };
  void loadGuard().then(deliver(args[4]), deliver(() =>
    args[5]?.('placement-guard-load-failed: Could not load placement edit validation. Try again.'))).catch(console.error);
  return false;
};
