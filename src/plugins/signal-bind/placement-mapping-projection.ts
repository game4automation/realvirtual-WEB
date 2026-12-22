// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../../core/rv-viewer';
import { fromStoredMapping } from '../../core/engine/rv-signal-mapping-address';
import type { SignalMapping } from '../layout-planner/rv-layout-store';

/** Project to the planner when present; sockets also bind without a planner. */
export function syncPlacementMappings(viewer: RVViewer, nodePath: string, value: unknown): void {
  const node = viewer.registry?.getNode(nodePath);
  if (!node) return;
  const id = node.userData?._layoutId ?? viewer.registry?.contentOccurrenceOf(node) ?? nodePath;
  if (typeof id !== 'string') return;
  const mappings = (Array.isArray(value) ? value as SignalMapping[] : []).map(m => {
    const live = fromStoredMapping(m, node!, viewer.registry ?? null, viewer.signalStore ?? null);
    // Inverse ops run before the signal-name inverse. Resolve the address through
    // the announced reverse phase so the planner already carries its final name.
    if (live.sourceKind === 'internal') live.signal = viewer.signalStore?.pendingRenameOf(live.signal) ?? live.signal;
    return live;
  });
  const planner = viewer.getPlugin<{ id: string; store: { updateSignalMappings(id: string, mappings: SignalMapping[]): void } }>('layout-planner');
  if (planner) planner.store.updateSignalMappings(id, structuredClone(mappings));
  else viewer.signalBindingManager?.applyMappings(id, node, mappings);
}
