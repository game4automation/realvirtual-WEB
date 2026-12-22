// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../../core/rv-viewer';
import type { EditTarget } from '../../core/hmi/rv-edit-target';
import type { SignalMapping } from '../layout-planner/rv-layout-store';
import type { SignalBindTarget } from './signal-bind-target';
import type { SlotRow } from '../../core/hmi/rv-signal-slot-row';
import type { SignalBindingPersistenceAdapter } from './signal-binding-persistence';
import { mappingMatchesRow } from './slot-row-models';
import { buildUnitEvalContext, evaluateUnitBinding, type UnitBindResult } from './unit-scale';

// Unit evaluation belongs to bind completion, outside the persistence writer's graph.
// Placement edits have one op; its store projection is the only runtime application.
export async function bindPlacementMappings(
  viewer: RVViewer,
  target: Extract<SignalBindTarget, { kind: 'placed' }>,
  persistence: SignalBindingPersistenceAdapter,
  merged: SignalMapping[],
  row: Pick<SlotRow, 'slot' | 'componentPath' | 'kind'>,
  et: EditTarget,
): Promise<UnitBindResult> {
  let error: string | undefined;
  try {
    if (persistence.writeAsync) await persistence.writeAsync(merged, et);
    else persistence.write(merged);
  }
  catch (e) { error = (e as Error).message; }
  const after = persistence.read();
  const mapping = after.find((m) => mappingMatchesRow(m, row));
  const status = mapping
    ? evaluateUnitBinding(mapping, buildUnitEvalContext(viewer, target, after, et))
    : { kind: 'none' as const };
  return { mappings: after, status, persisted: error === undefined && !!mapping,
    wroteScale: false, ...(error !== undefined ? { error } : {}) };
}
