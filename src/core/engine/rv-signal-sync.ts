// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-signal-sync — "is this signal's source synchronised right now?" (plan-2319).
 *
 * An edge consumer (WebSoundEvent, SimulationReset) must not treat the first
 * level an interface delivers after a reconnect as a genuine edge: until the
 * interface is synchronised again the value is a snapshot of whatever the
 * remote did while the link was down. Check the concrete provider and its
 * transport. A display label cannot identify either one.
 */

import type { SignalStore } from './rv-signal-store';

/** True when every provider of `source` is connected and synchronised (no provider = local, synchronised). */
export function isSignalSourceSynchronized(
  store: Pick<SignalStore, 'getSignalProviders' | 'isSignalProviderConnected' | 'isInterfaceSynchronized'>,
  source: string,
): boolean {
  for (const provider of store.getSignalProviders(source)) {
    if (!store.isSignalProviderConnected(provider) || !store.isInterfaceSynchronized(provider.interfaceId)) return false;
  }
  return true;
}
