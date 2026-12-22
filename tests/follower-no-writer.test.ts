// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { connectTabMayWrite } from '../src/core/hmi/connect-write-refused-inputs';
import { configureDocumentLease, connectModelValuesAllowed, connectModelValuesReadable,
  resetConnectDocumentLease, setConnectLeaseTransport, transitionConnectDocument, type ConnectLeaseResult,
} from '../src/core/hmi/connect-document-lease';
import { acquireConnectWriteSeat, configureConnectWriteSeat, getConnectWriteSeat, requestWriteSeatTakeover,
  resetConnectWriteSeat, setConnectSeatTransport, type ConnectWriteSeatResult,
} from '../src/core/hmi/connect-write-seat';

beforeEach(() => { _resetFollowerBootForTests(true); });
afterEach(() => { resetConnectDocumentLease(); resetConnectWriteSeat(); _resetFollowerBootForTests(null); resetSlotAuthority(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Follower write isolation', () => {
  it('sends no lease_activate/init_values/data/write_seat_takeover and cannot claim a seat', async () => {
    const lease = vi.fn(async (): Promise<ConnectLeaseResult> => ({ type: 'lease_result', requestId: '1', ok: true, leaseId: 'lease' }));
    const seat = vi.fn(async (): Promise<ConnectWriteSeatResult> => ({ type: 'write_seat_takeover_result', requestId: '2', ok: true }));
    configureDocumentLease(true); setConnectLeaseTransport(lease);
    configureConnectWriteSeat(); setConnectSeatTransport(seat);
    // A follower boot skips activation and sends no document lease request.
    const activation = transitionConnectDocument({ projectId: 'p', documentId: 'd' });
    await expect(requestWriteSeatTakeover({ projectId: 'p', documentId: 'd' })).rejects.toMatchObject({ code: 'FOLLOWER_MODE' });
    acquireConnectWriteSeat();
    expect(getConnectWriteSeat().mine).toBe(false);
    expect(connectTabMayWrite({ supported: false, mine: true, failClosed: false }, true)).toBe(false);
    expect(connectModelValuesAllowed()).toBe(false);
    expect(connectModelValuesReadable()).toBe(true);
    expect(lease).not.toHaveBeenCalled(); expect(seat).not.toHaveBeenCalled();
    const socket = vi.fn(); vi.stubGlobal('WebSocket', socket);
    const iface = new WebSocketRealtimeInterface();
    const worker = vi.fn(); vi.stubGlobal('Worker', worker);
    iface.setDocumentLeaseGate(true, true, 'lease');
    await iface.connect({ ...INTERFACE_DEFAULTS });
    for (let i = 0; i < 120; i++) { iface.onFixedUpdatePre(1 / 60); iface.onFixedUpdatePost(1 / 60); }
    await expect(iface.requestWriteResync()).rejects.toThrow('unavailable');
    expect(socket).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
    iface.dispose();
    resetConnectDocumentLease();
    await activation;
  });
});
