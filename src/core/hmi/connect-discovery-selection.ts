// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Discovered-signal identity and selection of the CONNECT browse window, plus the Sparkplug B
 * cache read (plan-2690). Moved out of `connect-state.ts` unchanged (file-size ratchet, eager graph):
 * imported only by the browse window, the lazy signal operations and the `connect-store` barrel,
 * so nothing here is on the startup path.
 */

import type { ConnectInterface, DiscoveredSignal, SparkplugDiscoveryOptions, WireDiscoveryResult } from './connect-types';
import { _store, _configTarget, _isConfigTarget, discoveredSignalName } from './connect-state';
import { _fetchJson } from './connect-rest';

export function rememberBrowse(interfaceId: string, signals: readonly DiscoveredSignal[]): void {
  const { browseCache, activeProfile } = _store.getSnapshot();
  const rows = new Map(browseCache && _isConfigTarget(browseCache.target) && browseCache.profile === activeProfile
    ? browseCache.rows : undefined);
  rows.set(interfaceId, signals);
  _store.set({ browseCache: { target: _configTarget(), profile: activeProfile, rows } });
}

/** Index once for the whole window, including selection and license admission. */
export function discoveryNames(iface?: ConnectInterface | null) {
  const byAddress = new Map<string, string>();
  for (const signal of iface?.signals ?? []) {
    if (signal.protocolAddress) byAddress.set(signal.protocolAddress, signal.name);
  }
  for (const { topic, signals } of iface?.topics ?? []) {
    for (const signal of signals ?? []) {
      if (signal.protocolAddress) byAddress.set(discoveredSignalKey({ topic, protocolAddress: signal.protocolAddress }), signal.name);
    }
  }
  const bound = (s: DiscoveredSignal) => byAddress.get(discoveredSignalKey(s));
  const effective = (s: DiscoveredSignal) => s.suggestedName === '' ? ''
    : bound(s) ?? s.suggestedName ?? discoveredSignalName(s.displayName);
  return { bound, effective };
}

/** Read remembered names immediately; no values or aliases are restored by this route. */
export function fetchSparkplugCache(interfaceId: string, options: SparkplugDiscoveryOptions = {}, signal?: AbortSignal): Promise<WireDiscoveryResult> {
  const query = new URLSearchParams();
  for (const key of ['groupFilter', 'edgeFilter', 'deviceFilter', 'search'] as const) {
    if (options[key]) query.set(key, options[key]);
  }
  return _fetchJson<WireDiscoveryResult>(`/discover/${encodeURIComponent(interfaceId)}/sparkplug-cache?${query}`, { signal });
}

/** Folder selection is one store update even for a 20000-metric snapshot. */
export function selectDiscoveredSignals(keys: ReadonlySet<string>, selected: boolean): void {
  _store.set(prev => ({ ...prev, discoveredSignals: prev.discoveredSignals.map(s =>
    s.suggestedName !== '' && keys.has(discoveredSignalKey(s)) ? { ...s, selected } : s) }));
}

/**
 * Identity of a discovered signal in the browse window (selection and React key, plan-2595 R1-7):
 * `topic + protocolAddress`. Two Sparkplug B containers may report the same address; without a
 * topic the key IS the address, exactly as before.
 */
export function discoveredSignalKey(s: Pick<DiscoveredSignal, 'protocolAddress' | 'topic'>): string {
  return s.topic ? `${s.topic}\u0000${s.protocolAddress}` : s.protocolAddress;
}

/** Toggle selection of a discovered signal, by its {@link discoveredSignalKey}. */
export function toggleSignalSelection(key: string): void {
  _store.set(prev => ({
    ...prev,
    discoveredSignals: prev.discoveredSignals.map(s =>
      s.suggestedName !== '' && discoveredSignalKey(s) === key ? { ...s, selected: !s.selected } : s,
    ),
  }));
}

/** Select or deselect all discovered signals. */
export function selectAllSignals(selected: boolean): void {
  _store.set(prev => ({
    ...prev,
    discoveredSignals: prev.discoveredSignals.map(s => ({ ...s, selected: selected && s.suggestedName !== '' })),
  }));
}
