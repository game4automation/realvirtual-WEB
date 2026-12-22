// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../../core/rv-viewer';
import { bindEditTarget, getActiveEditTarget, type EditTarget } from '../../core/hmi/rv-edit-target';
import { toStoredMapping } from '../../core/engine/rv-signal-mapping-address';
import type { SignalMapping } from '../layout-planner/rv-layout-store';
import type { SignalBindTarget } from './signal-bind-target';

/** Await the captured document target, never touching the planner optimistically. */
export async function writePlacementMappings(
  viewer: RVViewer,
  target: Extract<SignalBindTarget, { kind: 'placed' }>,
  previous: SignalMapping[],
  mappings: SignalMapping[],
  editTarget: EditTarget = bindEditTarget(getActiveEditTarget()),
): Promise<void> {
  if (!editTarget.available) {
    // Viewer-only sessions retain main's runtime + planner-store fallback, without an op.
    viewer.signalBindingManager?.applyMappings(target.placedId, target.node, mappings);
    viewer.getPlugin<{ id: string; store: { updateSignalMappings(id: string, mappings: SignalMapping[]): void } }>('layout-planner')
      ?.store.updateSignalMappings(target.placedId, mappings.map(m => ({ ...m })));
    return;
  }
  // Arrays cannot be variant values. Refuse explicitly, including empty arrays.
  if (editTarget.persistsTo === 'variant') throw new Error('placement-mapping-variant: edit in Base');
  const path = viewer.registry?.getPathForNode(target.node);
  if (!path) throw new Error('placement-mapping-target-missing');
  const stored = (list: SignalMapping[]) => structuredClone(list.map(m =>
    toStoredMapping(m, target.node, viewer.registry ?? null, viewer.signalStore ?? null)));
  const prev = stored(previous);
  const next = stored(mappings);
  const verdict = editTarget.trySetField?.(path, 'PlacementMeta', 'signalMappings', next);
  if (verdict && !verdict.ok) throw new Error(verdict.reason);
  if (editTarget.setFieldAsync) {
    await editTarget.setFieldAsync(path, 'PlacementMeta', 'signalMappings', next, prev);
  } else {
    await editTarget.setField(path, 'PlacementMeta', 'signalMappings', next, prev);
  }
  if (JSON.stringify(target.node.userData?.realvirtual?.PlacementMeta?.signalMappings) !== JSON.stringify(next)) {
    throw new Error('placement-mapping-write-refused');
  }
}
