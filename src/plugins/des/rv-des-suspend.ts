// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-des-suspend — what the DES runner asks of its component instances when it releases them
 * (kernel switch out of DES, rebuild). Moved out of des-runner.ts (2026-11-20) so the runner stays
 * inside its file-size budget.
 */

import { trafficOwnedOf } from '../../core/material-flow/simulation-executor';
import type { RunnerInstance } from './des-runner';

/** plan-648: every traffic-owning instance (Agv) gives its vehicle id up — a no-op for non-owners. */
export function releaseTrafficOwners(instances: readonly RunnerInstance[]): void {
  for (const inst of instances) {
    const traffic = trafficOwnedOf(inst.def);
    if (!traffic) continue;
    try { traffic.trafficRelease(inst.self); } catch (e) {
      console.error(`[DESRunner] traffic release of '${inst.def.type}' failed:`, e);
    }
  }
}

/**
 * Kernel switch out of DES: every DES block gives up its DES-only bindings (signal subscriptions,
 * writers) through its optional `des.onSuspend`; its setup recreates them on re-entry (plugins
 * contract: lifecycle and listeners). Called after clearMUs, so no MU hook can still reach them.
 */
export function releaseOnSuspend(instances: readonly RunnerInstance[]): void {
  for (const inst of instances) {
    try { inst.def.des?.onSuspend?.(inst.self); } catch (e) {
      console.error(`[DESRunner] suspend of '${inst.def.type}' failed:`, e);
    }
  }
}

/**
 * plan-2404 Phase 2c (R2-4, plugins 4): clearMUs asks every DES block to release run-scoped holds through its optional
 * `des.onClear` (RobotHandling: the cycle's axis claim and robot-motion record), whatever follows - setup, onRestore,
 * onSuspend, a rethrown failed start or nothing (a standalone clear).
 */
export function releaseOnClear(instances: readonly RunnerInstance[]): void {
  for (const inst of instances) {
    try { inst.def.des?.onClear?.(inst.self); } catch (e) {
      console.error(`[DESRunner] clear of '${inst.def.type}' failed:`, e);
    }
  }
}