// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { ConnectInterface, ConnectInterfaceSignal } from './connect-types';

/** A string field of a signal as the panel expects it: `null` / non-string → `''`. */
function _signalString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * One signal as the HMI may rely on it (plan-2022 P0).
 *
 * A config file written by hand or by an older gateway can carry `null` in any string field
 * (`"protocolAddress": null` was the customer field finding). The panel calls string methods on these
 * fields, so a single null used to throw out of a signal row and unmount the whole HMI root.
 * Required strings become `''`; the optional ones become `''` when sent as `null` and stay
 * absent when absent.
 */
function _normalizeSignal(sig: ConnectInterfaceSignal): ConnectInterfaceSignal {
  const out: ConnectInterfaceSignal = {
    ...sig,
    protocolAddress: _signalString(sig.protocolAddress),
    name: _signalString(sig.name),
    type: _signalString(sig.type),
  };
  if (sig.dataType !== undefined) out.dataType = _signalString(sig.dataType);
  if (sig.comment !== undefined) out.comment = _signalString(sig.comment);
  return out;
}

/** A signal list as sent: an array is normalised entry by entry, `null` becomes `[]`. */
function _normalizeSignalList(list: unknown): ConnectInterfaceSignal[] {
  return Array.isArray(list)
    ? list.filter(s => s !== null && typeof s === 'object').map(s => _normalizeSignal(s as ConnectInterfaceSignal))
    : [];
}

/**
 * An interface from `/config/interfaces` with every signal list and signal string made safe
 * (plan-2022 P0). Fields that were absent stay absent; only `null` and non-string values change.
 */
export function normalizeConnectInterface(iface: ConnectInterface): ConnectInterface {
  const out: ConnectInterface = { ...iface };
  if (iface.signals !== undefined) out.signals = _normalizeSignalList(iface.signals);
  if (Array.isArray(iface.topics)) {
    out.topics = iface.topics
      .filter(t => t !== null && typeof t === 'object')
      .map(t => (t.signals === undefined ? t : { ...t, signals: _normalizeSignalList(t.signals) }));
  } else if (iface.topics === null) {
    delete out.topics;
  }
  return out;
}
