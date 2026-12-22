// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * maintenance-runtime-snapshot — what a maintenance runtime reports about a running guide
 * (plan-2572 §2.3), read by `maintenance.state`. Types plus the list cap; the open core
 * imports it type-only, the private runtime fills it.
 */

import type { MaintenanceActionType } from './maintenance-parser';

/** Most entries one snapshot list carries; longer lists are cut and flagged `truncated` (plan-2572). */
export const MAINTENANCE_SNAPSHOT_CAP = 200;

/** One action the runtime applied for the shown state (plan-2572 §2.3). */
export interface MaintenanceSnapshotAction {
  /** Step that carries the action (state(k) = the actions of steps 0..k). */
  step: number;
  type: MaintenanceActionType;
  /** The component key on the step node (`LogicStep_SetSignalBool_1`); '' when unknown. */
  component: string;
  /** Authored target labels the runtime resolved. */
  targets: string[];
  /** What they resolved to: node path or signal name, same order as `targets`. */
  resolved: string[];
  /** Authored target labels that did not resolve (the action does nothing for them). */
  unresolved: string[];
  /** The end value: bool (signal, visibility), number (drive mm/deg, opacity, spray intensity),
   *  position offset in metres (transform), null when the action has none. */
  value: boolean | number | [number, number, number] | null;
}

/** A signal write of the guide, or one it skipped because the signal is externally controlled. */
export interface MaintenanceSnapshotSignal {
  signal: string;
  value: boolean;
  /** Present only for a write that did NOT happen: the signal is bound, forced or remote-owned. */
  skipped?: 'external';
}

/** What a guide's runtime did (plan-2572 §2.3): read by `maintenance.state`. */
export interface MaintenanceRuntimeSnapshot {
  /** Step whose state the scene shows; -1 = baseline. */
  step: number;
  /** True after `end()`: the baseline is restored, the record is the last guide's. */
  ended: boolean;
  /** Actions of steps 0..step, in step order. */
  actions: MaintenanceSnapshotAction[];
  /** Every signal write since `begin`, restores included, in order. */
  signalsWritten: MaintenanceSnapshotSignal[];
  /** Writes skipped because the signal is externally controlled — never listed as written. */
  signalsSkipped: MaintenanceSnapshotSignal[];
  /** A list was longer than {@link MAINTENANCE_SNAPSHOT_CAP} and was cut. */
  truncated: boolean;
}
