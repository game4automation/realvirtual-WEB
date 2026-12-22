// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { interfaceOwnerKey, signalOwnersFromProviders } from '../src/core/engine/rv-signal-owners';

describe('signalOwnersFromProviders', () => {
  it('returns distinct owners for distinct interfaces, including a direct adapter', () => {
    const store = new SignalStore();
    store.registerSignalProvider({ interfaceId: 'connect-plc', signal: 'q' }, true);
    store.registerSignalProvider({ interfaceId: 'direct-adapter', signal: 'q' }, false);
    expect(interfaceOwnerKey('connect-plc')).toBe('interface:connect-plc');
    expect(signalOwnersFromProviders(store, 'q')).toEqual([
      { key: 'interface:connect-plc', label: 'connect-plc', live: true },
      { key: 'interface:direct-adapter', label: 'direct-adapter', live: false },
    ]);
    expect(signalOwnersFromProviders(store, 'unknown')).toEqual([]);
  });

  it('collapses topics and stays live while any provider key of that interface is connected', () => {
    const store = new SignalStore();
    const a = { interfaceId: 'mqtt', topic: 'a', signal: 'q' };
    const b = { interfaceId: 'mqtt', topic: 'b', signal: 'q' };
    store.registerSignalProvider(a, false);
    store.registerSignalProvider(b, true);
    store.registerSignalProvider({ interfaceId: 'mqtt', signal: 'q' }, false);
    expect(signalOwnersFromProviders(store, 'q')).toEqual([
      { key: 'interface:mqtt', label: 'mqtt', live: true },
    ]);
    store.setSignalProviderConnected(b, false);
    store.registerSignalProvider({ interfaceId: 'mqtt', topic: 'unrelated', signal: 'other' }, true);
    expect(signalOwnersFromProviders(store, 'q')[0].live).toBe(false);
    store.setSignalProviderConnected(a, true);
    expect(signalOwnersFromProviders(store, 'q')[0].live).toBe(true);
  });

  it('excludes transport ids and accepts labels without changing provider registrations', () => {
    const store = new SignalStore();
    store.registerSignalProvider({ interfaceId: 'gateway', signal: 'q' }, true);
    store.registerSignalProvider({ interfaceId: 'plc', signal: 'q' }, true);
    const before = store.getSignalProviders('q');
    expect(signalOwnersFromProviders(store, 'q', {
      exclude: new Set(['gateway']), label: id => `Source ${id}`,
    })).toEqual([{ key: 'interface:plc', label: 'Source plc', live: true }]);
    expect(store.getSignalProviders('q')).toEqual(before);
  });
});
