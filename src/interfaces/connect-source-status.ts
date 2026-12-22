// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ConnectSnapshot } from '../core/hmi/connect-types';

/**
 * Map a `SignalMeta.source` label (legacy filter only,
 * e.g. `"MQTT"`, `"S7 · DB1"`, `"MQTT · Data_I_1"`) to whether its supplying
 * interface is currently connected.
 *
 * Pure so it can be unit-tested against a snapshot (plan-234 §9 / §10-B).
 *
 * Heuristic (documented, robust against source→interface ambiguity):
 *   1. If the gateway is not `connected` at all → not connected.
 *   2. Otherwise look for an enabled interface whose `type` (`MQTT`/`S7`/`OpcUa`)
 *      appears in the source string. This is the "type-in-source" heuristic from
 *      the plan — the source label always starts with `iface.type`.
 *   3. If a per-interface worker status is known, require it to be `"Connected"`.
 *      When no `/status` map is available (older gateways) fall back to the
 *      enabled flag + gateway-level connected state (conservative: prefer
 *      "supplied" over a false "no-source", plan-234 §5.4 R11).
 *   4. No matching interface but the gateway is connected → conservatively
 *      treat the source as connected (a legacy/unknown label from a connected
 *      gateway is more likely supplied than dead).
 */
export function isSourceConnected(snap: ConnectSnapshot, source: string): boolean {
  if (snap.state !== 'connected') return false;
  // A dead gateway supplies nothing — never report its sources as connected.
  if (snap.gatewayUnreachable) return false;
  if (!source) return false;

  const matching = snap.interfaces.filter(
    (iface) => iface.enabled !== false && source.includes(iface.type),
  );
  if (matching.length === 0) {
    // Connected gateway, unrecognized source label → assume supplied (conservative).
    return true;
  }
  // Connected if ANY matching interface reports a live "Connected" worker status,
  // or (no /status map) is simply enabled on a connected gateway.
  return matching.some((iface) => {
    const st = snap.interfaceStatus[iface.id]?.status;
    if (st === undefined) return true;             // no per-interface status → gateway-level connected
    return st === 'Connected';
  });
}
