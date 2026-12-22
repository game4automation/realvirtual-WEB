// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getFieldDescriptor } from '../engine/rv-component-registry';
import { isReleased } from '../rv-release-gate';
import { fieldRendererRegistry } from './rv-field-renderer-registry';

// Inspector membership only; defaults and field semantics remain schema-owned.
export const COORDINATED_MOTION_FIELDS = [
  'SignalHold', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ', 'WorkObjectA', 'WorkObjectB',
  'WorkObjectC', 'WorkObjectValid', 'WorkObjectHomePos', 'WorkObjectHomeRot',
  'TrackJumpLimit', 'TrackJumpLimitRot', 'InSyncTolerance', 'InSyncToleranceRot',
  'CarriageFollowMode', 'CarriageFollowRatio', 'CarriageLag', 'CarriageReserve', 'TrackFault', 'InSync',
] as const;

function sameValue(value: unknown, fallback: unknown): boolean {
  if (value === fallback) return true;
  if (!value || !fallback || typeof value !== 'object' || typeof fallback !== 'object') return false;
  const keys = Object.keys(value);
  return keys.length === Object.keys(fallback).length && keys.every(key => Object.hasOwn(fallback, key)
    && sameValue((value as Record<string, unknown>)[key], (fallback as Record<string, unknown>)[key]));
}

let installed = false;
/** Installed with the inspector, without loading robot editors or runtime features. */
export function ensureCoordinatedMotionInspector(): void {
  if (installed) return;
  installed = true;
  fieldRendererRegistry.registerGroupPresentation('IKPath', (data, boundFields) => {
    if (isReleased('robot.coordinatedMotionUi')) return undefined;
    const configured = COORDINATED_MOTION_FIELDS.some(field => {
      if (boundFields.has(field)) return true;
      const value = data[field];
      return value != null && value !== '' && !sameValue(value, getFieldDescriptor('IKPath', field)?.default);
    });
    return { group: 'Coordinated motion', fields: COORDINATED_MOTION_FIELDS, visible: configured,
      readOnly: true, collapsedByDefault: true, title: 'Legacy coordinated motion \u2013 use ST' };
  });
}
