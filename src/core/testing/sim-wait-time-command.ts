// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sim.waitTime (plan-2398 phase 5a): wait SIMULATION seconds on
 * `simulation-tick-start`, with a WALL-CLOCK emergency brake `timeoutSec`
 * (default 20, max 60). A paused simulation does not advance sim time,
 * so the brake ends the wait with `timeout`.
 *
 * A read command (contract-commands-mcp 5), reached through `web_query`.
 */

import type { RVViewer } from '../rv-viewer';
import type { CommandImpl } from '../hmi/rv-command-registry';
import { readSimTime, waitUntil, WAIT_DEFAULT_SEC, WAIT_MAX_SEC, type WaitReason } from './sim-wait-core';

export const SIM_WAIT_TIME_COMMAND = 'sim.waitTime';
export interface SimWaitTimeArgs { simSeconds: number; timeoutSec?: number }
export interface SimWaitTimeResult {
  met: boolean;
  simTime: number;
  waitedSimSeconds: number;
  waitedMs: number;
  reason: Exclude<WaitReason, 'signal-missing'>;
  timeoutSec: number;
}

function argsRefusal(args: Partial<SimWaitTimeArgs> | undefined): string | null {
  if (!args || typeof args.simSeconds !== 'number' || !Number.isFinite(args.simSeconds) || args.simSeconds <= 0) {
    return 'simSeconds must be a number > 0.';
  }
  if (args.timeoutSec !== undefined && args.timeoutSec !== null
    && (typeof args.timeoutSec !== 'number' || !Number.isFinite(args.timeoutSec) || args.timeoutSec < 0)) {
    return 'timeoutSec must be a number ≥ 0 (capped at 60).';
  }
  return null;
}

/** Wait on the existing tick event; pause leaves only the wall-clock emergency brake running. */
export function waitSimSeconds(viewer: RVViewer, args: SimWaitTimeArgs, options?: { signal?: AbortSignal }): Promise<SimWaitTimeResult> {
  const start = readSimTime(viewer);
  const t0 = Date.now();
  const simSeconds = args.simSeconds;
  const timeoutSec = Math.min(WAIT_MAX_SEC, typeof args.timeoutSec === 'number' ? args.timeoutSec : WAIT_DEFAULT_SEC);
  return waitUntil(viewer, timeoutSec, options?.signal, (finish, add) => {
    add(viewer.on('simulation-tick-start', () => {
      if (viewer.simulationResetInProgress) { finish('sim-reset'); return; }
      if (readSimTime(viewer) - start >= simSeconds) finish('met');
    }));
  }, (reason): SimWaitTimeResult => ({
    met: reason === 'met', simTime: readSimTime(viewer),
    waitedSimSeconds: Math.max(0, readSimTime(viewer) - start), waitedMs: Date.now() - t0,
    reason: reason as SimWaitTimeResult['reason'], timeoutSec,
  }));
}

export const simWaitTime: CommandImpl<SimWaitTimeArgs, SimWaitTimeResult> = {
  enabled: (ctx, args) => {
    if (!ctx.viewer) return { reason: 'No viewer.' };
    const refusal = argsRefusal(args);
    return refusal ? { reason: refusal } : true;
  },
  run: ({ viewer, signal }, args) => waitSimSeconds(viewer, args, { signal }),
};
