// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalTransport, type TransportOutboundMessage, type WebSocketLike } from '../src/interfaces/signal-transport-core';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import { connectRiskMessage } from '../src/interfaces/connect-risk-reason';
import { configureConnectWriteSeat, getConnectWriteSeat, resetConnectWriteSeat, updateConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import { configureDocumentLease, getConnectLease, resetConnectDocumentLease, noteConnectLeaseHolder, setConnectLeaseTransport,
  transitionConnectDocument } from '../src/core/hmi/connect-document-lease';

class Socket implements WebSocketLike {
  readyState = 1;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; }
  receive(message: unknown): void { this.onmessage?.({ data: JSON.stringify(message) }); }
}
function fixture() {
  const socket = new Socket();
  const posts: TransportOutboundMessage[] = [];
  const transport = new SignalTransport({ createSocket: () => socket, post: message => posts.push(message) });
  transport.handleInbound({ type: 'connect', settings: { url: 'ws://localhost/ws', host: 'localhost', port: 7000, autoReconnect: false } });
  socket.onopen?.({});
  socket.sent = [];
  return { socket, posts, transport };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { resetConnectWriteSeat(); resetConnectDocumentLease(); vi.clearAllTimers(); vi.useRealTimers(); });

describe('risk refusal transport', () => {
  for (const reason of ['risk_not_accepted', 'risk_reload_required']) {
    for (const type of ['write_refused', 'lease_result', 'write_seat_takeover_result', 'resync_result']) {
      it(`${type} preserves ${reason} and ownership`, () => {
        const { socket, posts, transport } = fixture();
        const adapter = new WebSocketRealtimeInterface();
        configureConnectWriteSeat();
        updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 2, used: 1, generation: 4, holder: 'existing-seat' });
        noteConnectLeaseHolder('existing-document-owner', '2026-11-28');
        const seat = getConnectWriteSeat();
        const lease = getConnectLease();
        socket.receive({ type, reason, ok: false, requestId: 'r', count: 1 });
        const parsed = posts.find(p => p.type === type)!;
        expect(parsed).toMatchObject({ type, reason });
        const errors: string[] = [];
        (adapter as any).onProtocolError = (message: string) => errors.push(message);
        (adapter as any).connectOwned = true;
        (adapter as any).handleTransportMessage(parsed);
        expect(getConnectWriteSeat()).toEqual({
          ...seat,
          riskReason: reason,
          riskMessage: connectRiskMessage(reason),
        });
        expect(getConnectLease()).toEqual(lease);
        expect(errors[0]).toContain(reason === 'risk_not_accepted' ? '/setup/risk' : 'reload the page');
        transport.handleInbound({ type: 'disconnect' });
      });
    }
  }
});

describe('risk refusal of a document lease activation', () => {
  for (const reason of ['risk_not_accepted', 'risk_reload_required']) {
    it(`lease_result ${reason} shows the remedy and leaves lease and document untouched`, async () => {
      configureDocumentLease(true);
      setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false, reason }));
      const before = getConnectLease();
      await transitionConnectDocument({ projectId: null, documentId: 'doc-1' });
      const after = getConnectLease();
      expect(after.leaseId).toBe(before.leaseId);
      expect(after.document).toEqual(before.document);
      expect(after.holder).toBe(before.holder);
      expect(after.refusal ?? null).toBe(before.refusal ?? null);
      expect(after.error).toContain(reason === 'risk_not_accepted' ? '/setup/risk' : 'reload the page');
    });
  }
});
