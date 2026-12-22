// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `connect.performance.set` implementation (plan-2359), loaded on first use so that it stays out of
 * the startup path. A runtime action on the gateway: no history step, no macro line. The rule lives
 * here, on the arguments, so a disabled control and an agent's refusal read the same
 * (contract-commands-mcp 1).
 *
 * Wire contract with the gateway (state: connect-performance.ts):
 *  - `GET /health` carries `performance: "Low" | "High" | "Realtime"`. Unknown value and
 *    missing field both read as Low; a missing field also means "setting not supported".
 *  - Push `{ type: 'settings_changed', settingsRevision, performance }` on the `/webviewer` channel.
 *    `settingsRevision` rises with every change and is tracked apart from the configuration
 *    revision; an older or equal one is dropped.
 *  - `PUT /config/performance` with `{ "performance": "Low" | "High" | "Realtime" }`.
 */

import type { CommandImpl } from './rv-command-registry';
import { getConnectSnapshot } from './connect-store';
import { connectRestFetch, _errorMessage } from './connect-rest';
import { getConnectPerformance, patchConnectPerformance } from './connect-performance';

/** The levels a user can choose. */
export type ConnectSelectablePerformance = 'Low' | 'High' | 'Realtime';
export const CONNECT_SELECTABLE_PERFORMANCE: readonly ConnectSelectablePerformance[] = ['Low', 'High', 'Realtime'];

export interface ConnectPerformanceSetArgs { performance?: string }

const UNSUPPORTED = 'This CONNECT gateway does not support performance levels. Update CONNECT to use this setting.';

/** Outcome of {@link setGatewayPerformance}. */
export type SetGatewayPerformanceResult =
  | { kind: 'ok' }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string };

/**
 * `PUT /config/performance`. A gateway-wide setting, not part of a configuration document, so it
 * does not go through the document-lease write door. On success the level shows locally at once;
 * the gateway's `settings_changed` push (higher revision) confirms it for every tab.
 */
export async function setGatewayPerformance(performance: ConnectSelectablePerformance): Promise<SetGatewayPerformanceResult> {
  let resp: Response;
  try {
    resp = await connectRestFetch(`${getConnectSnapshot().serverUrl}/config/performance`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ performance }),
    });
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : 'Request failed' };
  }
  if (resp.ok) {
    patchConnectPerformance({ level: performance, supported: true });
    return { kind: 'ok' };
  }
  if (resp.status === 404 || resp.status === 405) return { kind: 'unsupported' };
  return { kind: 'error', message: await _errorMessage(resp) };
}

export const connectPerformanceSetImpl: CommandImpl<ConnectPerformanceSetArgs, { performance: ConnectSelectablePerformance }> = {
  enabled: (_ctx, args) => {
    const gateway = getConnectSnapshot();
    if (gateway.state !== 'connected' || gateway.gatewayUnreachable) return { reason: 'Not connected to a CONNECT gateway.' };
    if (!getConnectPerformance().supported) return { reason: UNSUPPORTED };
    if (!CONNECT_SELECTABLE_PERFORMANCE.includes(args?.performance as ConnectSelectablePerformance)) {
      return { reason: `Performance must be one of: ${CONNECT_SELECTABLE_PERFORMANCE.join(', ')}.` };
    }
    return true;
  },
  run: async (_ctx, args) => {
    const performance = args.performance as ConnectSelectablePerformance;
    const result = await setGatewayPerformance(performance);
    if (result.kind === 'unsupported') throw new Error(UNSUPPORTED);
    if (result.kind === 'error') throw new Error(`CONNECT could not set the performance level (${result.message}).`);
    return { performance };
  },
};
