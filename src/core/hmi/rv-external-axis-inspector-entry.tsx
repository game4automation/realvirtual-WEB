// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { fieldRendererRegistry, type FieldVisibility } from './rv-field-renderer-registry';
import { externalAxisOf, onExternalAxisLinksChanged } from '../engine/rv-external-axis-link';
import { robotsForIKSelection } from '../engine/rv-ik-path';

let installed = false;
/** Thin registrations, installed before the inspector's first visibility pass. No feature body import. */
export function ensureExternalAxisInspector(): void {
  if (installed) return;
  installed = true;
  // IKPath's carriage rows use the same registered external-axis predicate
  // and link-change subscription so a newly materialised rail refreshes the rows.
  for (const type of ['RobotIK', 'IKTarget', 'IKPath']) {
    const appliesTo = (field: string) => field.startsWith('ExternalAxis')
      || (type === 'IKPath' && (field === 'CarriageFollowMode' || field === 'CarriageFollowRatio'
        || field === 'CarriageLag' || field === 'CarriageReserve'));
    const visible: FieldVisibility = (field, data, at) => {
      if (!appliesTo(field)) return true;
      if (type === 'IKPath' && field !== 'CarriageFollowMode' && !field.startsWith('ExternalAxis')
        && (data.CarriageFollowMode ?? 'Off') !== 'Ratio') return false;
      const registry = at?.viewer?.registry, node = at && registry?.getNode(at.nodePath);
      return !!(registry && node && robotsForIKSelection(registry, node).some(robot => externalAxisOf(robot)));
    };
    visible.subscribe = (_viewer, refresh) => onExternalAxisLinksChanged(refresh);
    visible.appliesTo = appliesTo;
    fieldRendererRegistry.registerVisibility(type, visible);
  }
}
