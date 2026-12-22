// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalStore } from './rv-signal-store';

export type SignalOwner = { key: string; label: string; live: boolean };

export function interfaceOwnerKey(interfaceId: string): string {
  return `interface:${interfaceId}`;
}

/** Interface ownership derived from provider provenance; topics share one owner. */
export function signalOwnersFromProviders(
  store: SignalStore,
  signal: string,
  opts?: { exclude?: ReadonlySet<string>; label?: (interfaceId: string) => string },
): SignalOwner[] {
  const owners = new Map<string, SignalOwner>();
  for (const provider of store.getSignalProviders(signal)) {
    const id = provider.interfaceId;
    if (opts?.exclude?.has(id)) continue;
    let owner = owners.get(id);
    if (!owner) {
      owner = { key: interfaceOwnerKey(id), label: opts?.label?.(id) ?? id, live: false };
      owners.set(id, owner);
    }
    owner.live ||= store.isSignalProviderConnected(provider);
  }
  return [...owners.values()];
}
