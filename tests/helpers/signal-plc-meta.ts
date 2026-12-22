// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { buildPlcIndex } from '../../src/core/hmi/connect-plc-index';
import type { SignalStore } from '../../src/core/engine/rv-signal-store';

export function projectSignal(store: SignalStore, name: string, protocolAddress: string, topic?: string): void {
  const signals = [{ name, type: 'PLCOutputBool', record: false, protocolAddress }];
  store.setPlcIndex(buildPlcIndex([topic === undefined
    ? { id: 'a', type: 'S7', enabled: true, signals }
    : { id: 'b', type: 'MQTT', enabled: true, signals: [], topics: [{ topic, mode: 'Single', signals }] }]));
}
