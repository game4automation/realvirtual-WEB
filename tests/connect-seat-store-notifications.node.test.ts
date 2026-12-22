// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { _resetConnectStore, subscribeConnectStore } from '../src/core/hmi/connect-store';
import { configureDocumentLease, connectLeaseSocketClosed, setConnectLeaseTransport,
  setConnectWebDocument, transitionConnectDocument } from '../src/core/hmi/connect-document-lease';
import { connectSeatSocketClosed, setConnectSeatTransport, updateConnectWriteSeats } from '../src/core/hmi/connect-write-seat';

afterEach(() => { _resetConnectStore(); vi.useRealTimers(); });

describe('CONNECT store admission notifications', () => {
  it('does not forward seat polls or seat socket close into the CONNECT store', () => {
    const changed = vi.fn(); const unsubscribe = subscribeConnectStore(changed);
    try {
      const poll = { max: 1, used: 1, generation: 1, holders: [{ id: 'other', kind: 'web', since: 'now' }] };
      updateConnectWriteSeats(poll);
      updateConnectWriteSeats({ ...poll, holders: poll.holders.map(h => ({ ...h })) });
      const transport = vi.fn(); setConnectSeatTransport(transport); connectSeatSocketClosed(transport);
      expect(changed).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it('forwards reader admission changes only, and keeps plain reconnect silent', async () => {
    vi.useFakeTimers();
    const document = { projectId: 'p', documentId: 'd' };
    configureDocumentLease(true);
    const transport = vi.fn(async () => ({ type: 'lease_result' as const, requestId: 'r', ok: false,
      reason: 'seat', webDocument: document }));
    setConnectLeaseTransport(transport);
    await transitionConnectDocument(document);
    const changed = vi.fn(); const unsubscribe = subscribeConnectStore(changed);
    try {
      setConnectWebDocument({ ...document });
      expect(changed).not.toHaveBeenCalled();
      setConnectWebDocument({ ...document, documentId: 'different' });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }

    _resetConnectStore();
    setConnectLeaseTransport(transport);
    const reconnected = vi.fn(); const stop = subscribeConnectStore(reconnected);
    try {
      connectLeaseSocketClosed(transport);
      setConnectLeaseTransport(transport);
      expect(reconnected).not.toHaveBeenCalled();
    } finally { stop(); }
  });
});
