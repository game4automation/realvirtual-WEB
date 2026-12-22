// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ConnectSnapshot } from './connect-types';
import { planFillAddresses, type FillRowStatus } from '../import/rv-fill-addresses';
import type { ModelPlcSignal } from '../import/rv-plc-automap';

export const browseStatusGroup = {
  already: 'Bound',
  fill: 'Bindable', create: 'Bindable', retype: 'Bindable',
  'name-variant': 'Spelling variant',
  ambiguous: 'Ambiguous',
  'not-found': 'No match',
  kept: 'Conflict', 'plant-internal': 'Conflict', 'no-address': 'Conflict',
  'direction-conflict': 'Conflict', 'bound-elsewhere': 'Conflict',
} satisfies Record<FillRowStatus, string>;

export type BrowseCache = NonNullable<ConnectSnapshot['browseCache']>;

export function compareBrowse(interfaces: ConnectSnapshot['interfaces'], cache: BrowseCache | undefined, signal: ModelPlcSignal) {
  return interfaces.flatMap(iface => {
    const discovered = cache?.rows.get(iface.id);
    if (!discovered || !signal.name) return [];
    const [row] = planFillAddresses({ iface, otherInterfaces: interfaces, model: [signal], discovered }).rows;
    return row ? [{ interfaceId: iface.id, row, group: browseStatusGroup[row.status] }] : [];
  });
}

/** One option per exact key. Keep punctuation, including commas and quotes, intact. */
export function browseOptions(interfaces: ConnectSnapshot['interfaces'], cache?: BrowseCache) {
  const options = new Map<string, string>();
  for (const iface of interfaces) {
    for (const s of cache?.rows.get(iface.id) ?? []) {
      if (!s.symbolKey || s.suggestedName === '') continue;
      options.set(s.symbolKey, iface.id);
    }
  }
  return options;
}
