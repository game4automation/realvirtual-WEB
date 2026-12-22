// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sim-wait-command — `sim.waitFor` (plan-2337): wait until a signal meets a
 * condition, at most `timeoutSec` WALL-CLOCK seconds (default 20, max 60).
 *
 * A read (contract-commands-mcp 5): it observes, it changes nothing, and it is
 * reached through `web_query`. The wait is a promise on the signal's own
 * change event (the store is edge driven) — no polling loop on the main
 * thread, so a waiting call blocks no other call. Command callers have no cancellation option:
 * the cap of 60 s lies below the 120 s `web_query` limit; an
 * agent that needs longer simply asks again.
 *
 * Answer: `{met, value, simTime, waitedMs, reason}`, `reason` one of
 * `met | timeout | model-changed | sim-reset | signal-missing`.
 */

import {
  commandRegistry,
  type CommandDescriptor,
  type CommandEnabled,
  type CommandImpl,
  type CommandRegistry,
} from './rv-command-registry';

export const SIM_WAIT_FOR_COMMAND = 'sim.waitFor';
export { conditionHolds, WAIT_MAX_SEC, WAIT_DEFAULT_SEC, WAIT_TOLERANCE, WAIT_OPS, waitForSignal,
  type WaitOp, type WaitReason, type SimWaitForArgs, type SimWaitForResult } from '../testing/sim-wait-core';
import { coerceValue, WAIT_OPS, waitForSignal,
  type SimWaitForArgs, type SimWaitForResult } from '../testing/sim-wait-core';

function argsRefusal(args: Partial<SimWaitForArgs> | undefined): string | null {
  if (!args || typeof args.signal !== 'string' || !args.signal.trim()) return 'signal is required.';
  if (args.op !== undefined && !(WAIT_OPS as readonly string[]).includes(args.op)) return `op must be one of ${WAIT_OPS.join(', ')}.`;
  if (coerceValue(args.value) === null) return 'value must be true, false or a number.';
  if (args.timeoutSec !== undefined && args.timeoutSec !== null
    && (typeof args.timeoutSec !== 'number' || !Number.isFinite(args.timeoutSec) || args.timeoutSec < 0)) {
    return 'timeoutSec must be a number ≥ 0 (capped at 60).';
  }
  return null;
}

const simWaitFor: CommandImpl<SimWaitForArgs, SimWaitForResult> = {
  enabled: (ctx, args): CommandEnabled => {
    if (!ctx.viewer) return { reason: 'No viewer.' };
    const refusal = argsRefusal(args);
    return refusal ? { reason: refusal } : true;
  },
  run: ({ viewer, signal }, args) => waitForSignal(viewer, args, { signal }),
};

/** The descriptor (testable seam: no registry side effect). */
export function createSimWaitCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const d: CommandDescriptor<SimWaitForArgs, SimWaitForResult> = {
    id: SIM_WAIT_FOR_COMMAND,
    cancellable: true,
    label: 'Wait for a signal condition',
    readOnly: true,
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    argsSchema: { signal: 'string', op: 'string', value: 'string', timeoutSec: 'number' },
    eagerImpl: simWaitFor,
    impl: () => Promise.resolve(simWaitFor),
  };
  return [d, {
    id: 'sim.waitTime', label: 'Wait for simulation time', readOnly: true, scope: 'none',
    cancellable: true,
    available: true, unavailableReason: 'Not available',
    argsSchema: { simSeconds: 'number', timeoutSec: 'number' },
    impl: () => import('../testing/sim-wait-time-command').then(m => m.simWaitTime),
  }] as unknown as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration. */
export function ensureSimWaitCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createSimWaitCommandDescriptors()) registry.register(d);
}
