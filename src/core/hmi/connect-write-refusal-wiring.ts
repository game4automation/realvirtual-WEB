// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Wiring of the CONNECT write-refused event: which attempts of a read-only tab count as a refusal.
 * Loaded by the CONNECT plugin only once the tab is attached to CONNECT AND read-only (the write seat
 * is held elsewhere), so the observer and the command listener stay out of the start-up path.
 */

import type { SignalStore, SignalWriterKind } from '../engine/rv-signal-store';
import { isWriteSeatRefusal, OPERATOR_WRITER_KINDS } from './connect-write-seat-refusal';
import { reportConnectWriteRefusal } from './connect-state';
import { commandRegistry } from './rv-command-registry';

let observedStore: SignalStore | null = null;
let unsubscribeCommands: (() => void) | null = null;

const observeWriteAttempt = (signal: string, _writerId: string, kind: SignalWriterKind): void => {
  const store = observedStore;
  if (!store || !OPERATOR_WRITER_KINDS.has(kind)) return;
  const path = store.getPath(signal);
  if (path && !path.startsWith('__iface__/') && store.getType(signal)?.includes('PLCInput')) {
    reportConnectWriteRefusal();
  }
};

/**
 * Idempotent: brings the observer on `store` and the refused-command listener in line with `readOnly`.
 * The caller passes the CURRENT state each time, so a late call never leaves a stale observer behind.
 */
export function applyWriteRefusalWiring(store: SignalStore | null, readOnly: boolean): void {
  if (observedStore !== store) observedStore?.setWriteAttemptObserver(null);
  observedStore = store;
  store?.setWriteAttemptObserver(readOnly ? observeWriteAttempt : null);
  if (readOnly && !unsubscribeCommands) {
    unsubscribeCommands = commandRegistry.onExecuted(event => {
      if (!event.result.ok && isWriteSeatRefusal(event.result.reason)) reportConnectWriteRefusal();
    });
  } else if (!readOnly && unsubscribeCommands) {
    unsubscribeCommands();
    unsubscribeCommands = null;
  }
}
