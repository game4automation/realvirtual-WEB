// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Existing quick-edit field plumbing, loaded with the editor coordination. */
import { ikEditStore, type IKEditActive, type IKEditValues } from './ik-edit-store';
import type { RVIKTarget } from '../engine/rv-ik-target';

export function pointValues(t: RVIKTarget): IKEditValues {
  return {
    interpolation: t.InterpolationToTarget,
    speedToTarget: t.SpeedToTarget,
    linearSpeed: t.LinearSpeedToTarget,
    linearAccel: t.LinearAcceleration,
    enableBlending: t.EnableBlending,
    blendRadius: t.BlendRadius,
    waitForSeconds: t.WaitForSeconds,
    pickAndPlace: t.PickAndPlace,
  };
}

export function setPointValue<K extends keyof IKEditValues>(t: RVIKTarget, field: K, value: IKEditValues[K]): void {
  // Optimistic instance write so the 3D view (e.g. segment color) updates now;
  // the setField op in the caller re-applies the schema and persists it.
  switch (field) {
    case 'interpolation': t.InterpolationToTarget = value as RVIKTarget['InterpolationToTarget']; break;
    case 'speedToTarget': t.SpeedToTarget = value as number; break;
    case 'linearSpeed': t.LinearSpeedToTarget = value as number; break;
    case 'linearAccel': t.LinearAcceleration = value as number; break;
    case 'enableBlending': t.EnableBlending = value as boolean; break;
    case 'blendRadius': t.BlendRadius = value as number; break;
    case 'waitForSeconds': t.WaitForSeconds = value as number; break;
    case 'pickAndPlace': t.PickAndPlace = value as boolean; break;
  }
}

/** IKEditValues key → IKTarget rv_extras / schema field name. */
const IK_FIELD_MAP: Record<keyof IKEditValues, string> = {
  interpolation: 'InterpolationToTarget',
  speedToTarget: 'SpeedToTarget',
  linearSpeed: 'LinearSpeedToTarget',
  linearAccel: 'LinearAcceleration',
  enableBlending: 'EnableBlending',
  blendRadius: 'BlendRadius',
  waitForSeconds: 'WaitForSeconds',
  pickAndPlace: 'PickAndPlace',
};

export const pointFieldName = (field: keyof IKEditValues): string => IK_FIELD_MAP[field];

/** Synchronise the existing quick-edit readout only when its displayed values change. */
export function pushPointEditState(reachable: boolean, solutionCount: number, solutionIndex: number,
  { poseMm, poseDeg }: Pick<IKEditActive, 'poseMm' | 'poseDeg'>): void {
  const snap = ikEditStore.getSnapshot();
  if (!snap || (snap.reachable === reachable && snap.solutionCount === solutionCount
    && snap.solutionIndex === solutionIndex && tripleEq(snap.poseMm, poseMm) && tripleEq(snap.poseDeg, poseDeg))) return;
  ikEditStore.updateValues({ reachable, solutionCount, solutionIndex, poseMm, poseDeg });
}
function tripleEq(a: readonly number[], b: readonly number[]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}
