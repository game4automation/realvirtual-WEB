// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SimEventFacade, SnapshotGate } from '../../core/sim-event-facade';
import type { DesRunPreparationState } from './rv-des-run-preparation';
import { clearProblem } from '../../core/hmi/problems-store';

export const DES_RUN_INCOMPLETE_CODE = 'des-run-incomplete';
export function clearIncompleteRunProblem(): void { clearProblem(DES_RUN_INCOMPLETE_CODE); }

const permanentGates = new WeakSet<SnapshotGate>();

/** A run's incomplete history blocks snapshots, independently of plugin lifetime. */
export function installRunCompletenessGate(events: SimEventFacade, state: DesRunPreparationState): void {
  const gate: SnapshotGate = {
    check() {
      const owners = state.run?.incompleteOwners ?? [];
      return owners.length ? { code: DES_RUN_INCOMPLETE_CODE, detail: `Incomplete run participation: ${owners.join(', ')}; reset required` } : null;
    },
    whenClear: () => state.run?.whenComplete() ?? Promise.resolve(),
  };
  permanentGates.add(gate);
  events.registerSnapshotGate!('core.run-completeness', gate);
}

/** Permanent snapshot refusals must never hold cycle progress or a batch. */
export function progressSnapshotGates(gates: ReadonlyMap<string, SnapshotGate>): SnapshotGate[] {
  return [...gates.values()].filter(gate => !permanentGates.has(gate) && gate.check() !== null);
}
