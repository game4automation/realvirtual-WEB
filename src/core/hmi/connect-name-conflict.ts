// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2404 Phase 6: CONNECT refuses to switch on an interface whose signal names an already ENABLED
 * interface carries (a disabled one never collides). The refusal arrives as `400 ops-rejected` with
 * one error line per name, `signal-name-collision: '<name>' on '<candidate>' already on interface
 * '<other>'` (`ConfigOps.IntroducedCollisions`). This module turns those lines into ONE Problems entry
 * per refused interface that names both interfaces and the names, and drops it again once a write
 * of that interface is accepted.
 */

import { clearProblem, reportProblem } from './problems-store';
import type { ConnectInterfaceWriteObserver } from './connect-config-ops';

/** One colliding name of a refused write: the refused interface and the enabled one that has it. */
export interface ConnectNameCollision {
  readonly signal: string;
  readonly interfaceId: string;
  readonly otherInterfaceId: string;
}

// Not anchored at the start: a caller may prefix the line (e.g. `ops[0] …`); the end-state rule itself does not.
const COLLISION_LINE = /signal-name-collision: '(.*)' on '(.*)' already on interface '(.*)'$/;

/** The name collisions among the error lines of a rejected batch; other lines are ignored. */
export function parseConnectNameCollisions(errors: readonly string[]): ConnectNameCollision[] {
  const out: ConnectNameCollision[] = [];
  for (const line of errors) {
    const m = COLLISION_LINE.exec(line);
    if (m) out.push({ signal: m[1]!, interfaceId: m[2]!, otherInterfaceId: m[3]! });
  }
  return out;
}

/** The problem id of a refused interface: one entry per interface, re-reporting replaces it. */
export function connectNameConflictProblemId(interfaceId: string): string {
  return `connect-interface-name-conflict:${interfaceId}`;
}

/** The gateway each reported entry belongs to, by interface id. */
const _gatewayOf = new Map<string, string>();

/** Report the collisions of `interfaceId` on the gateway `serverUrl`; no-op without any. */
export function reportConnectNameConflict(interfaceId: string, collisions: readonly ConnectNameCollision[], serverUrl = ''): void {
  const own = collisions.filter(c => c.interfaceId === interfaceId);
  if (own.length === 0) return;
  _gatewayOf.set(interfaceId, serverUrl);
  const others = [...new Set(own.map(c => c.otherInterfaceId))].sort();
  const names = [...new Set(own.map(c => c.signal))].sort();
  reportProblem({
    id: connectNameConflictProblemId(interfaceId),
    severity: 'warning',
    code: 'connect-interface-name-conflict',
    title: `CONNECT interface "${interfaceId}" was not switched on: its signal names are in use`,
    detail: `The enabled interface${others.length > 1 ? 's' : ''} ${others.map(o => `"${o}"`).join(', ')} already `
      + `carr${others.length > 1 ? 'y' : 'ies'} ${names.map(n => `"${n}"`).join(', ')}. Two enabled interfaces with the `
      + 'same signal name would both receive every write of that signal. Switch the other interface off first, '
      + `or rename the signals, then switch "${interfaceId}" on again.`,
  });
}

/** Drop the entry of `interfaceId` — a write of it was accepted. */
export function clearConnectNameConflict(interfaceId: string): void {
  _gatewayOf.delete(interfaceId);
  clearProblem(connectNameConflictProblemId(interfaceId));
}

/**
 * The interface list of `serverUrl` was (re)loaded: drop every entry of an interface that is gone, and every
 * entry reported against another gateway - it no longer describes what this tab configures.
 */
export function reconcileConnectNameConflicts(serverUrl: string, interfaceIds: readonly string[]): void {
  if (_gatewayOf.size === 0) return;
  const present = new Set(interfaceIds);
  for (const [id, gateway] of [..._gatewayOf]) {
    if (gateway !== serverUrl || !present.has(id)) clearConnectNameConflict(id);
  }
}

/**
 * The interface write observer of `connect-config-ops.ts`. `src/plugins/connect-ops-viewer.ts` installs it when
 * the viewer loads the operations; the ops chunk never imports this module, because the embed reaches the ops
 * chunk and its HMI graph is ratcheted (`tests/embed-lazy-core-imports.node.test.ts`).
 */
export const connectNameConflictObserver: ConnectInterfaceWriteObserver = {
  accepted: clearConnectNameConflict,
  rejected: (interfaceId, errors, serverUrl) =>
    reportConnectNameConflict(interfaceId, parseConnectNameCollisions(errors), serverUrl),
  listed: reconcileConnectNameConflicts,
};
