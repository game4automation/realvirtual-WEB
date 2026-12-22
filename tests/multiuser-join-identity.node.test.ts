// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority as resetFollowerAuthority } from '../src/core/engine/rv-slot-authority';
import { createLoopbackPair } from '../src/core/multiuser/rv-mu-transport';
import { MuAddressBook } from '../src/core/multiuser/rv-mu-codec';
import { sealMessage } from '../src/core/multiuser/rv-mu-crypto';
import { muSessionHost } from './helpers/mu-session-host';
import { MuTestSender } from './helpers/mu-test-sender';

beforeEach(() => {
  vi.stubGlobal('window', { location: new URL('http://localhost/?muRole=follower') });
  _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
});
afterEach(() => { _resetFollowerBootForTests(null); setFollowerNavigator(); resetFollowerAuthority(); vi.unstubAllGlobals(); });

describe('MultiuserPlugin relay join identity', () => {
  for (const early of [false, true]) {
    it(`completes a targeted join when room_state arrives ${early ? 'after' : 'before'} the snapshot`, async () => {
      const f = muSessionHost(), sender = new MuTestSender();
      const [client, relay] = createLoopbackPair();
      const recipient = crypto.randomUUID(), errors: unknown[] = [], requests: string[] = [];
      f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
      const edges = vi.fn(), replay = vi.fn();
      f.store.subscribe('Run', edges); const offReplay = f.host.signalReapply.register('#probe', replay);
      f.plugin.transportFactory = () => client;
      // The leader already has a broadcast basis before the follower joins.
      await sender.snapshot();
      // This is the relay endpoint. Identity is generated here, never injected
      // into the plugin/applier; room_join is the sole trigger for initial state.
      const off = relay.onMessage(raw => {
        const message = JSON.parse(raw); requests.push(message.type);
        void (async () => {
          if (message.type === 'room_join') {
            const packet = await sender.snapshot({ signals: [{ name: 'Run', value: true }] }, recipient);
            if (early) relay.send(JSON.stringify(packet.envelope));
            relay.send(JSON.stringify({ type: 'room_state', selfId: recipient, players: [] }));
            if (!early) relay.send(JSON.stringify(packet.envelope));
          } else if (message.type === 'resync') {
            relay.send(JSON.stringify((await sender.snapshot({ signals: [{ name: 'Run', value: false }] }, recipient)).envelope));
          }
        })().catch(error => errors.push(error));
      });
      try {
        await relay.open();
        f.plugin.joinSession('ws://localhost/multiuser', 'Follower', '#123456', 'follower', 'room', { transport: 'connect', sessionKey: sender.key });
        await vi.waitFor(() => { f.frame(); expect(replay).toHaveBeenCalledTimes(1); });
        expect(f.store.get('Run')).toBe(!early);
        expect(edges).toHaveBeenCalledTimes(early ? 0 : 1);
        expect(requests).toEqual(early ? ['room_join', 'resync'] : ['room_join']);
        expect(f.plugin.isConnected).toBe(true); expect(f.mode.active).toBe(true);
        expect(errors).toEqual([]);
      } finally { off(); offReplay(); f.dispose(); relay.close(); }
    });
  }

  it('automatically re-arms after a real base mismatch without changing the relay identity', async () => {
    const f = muSessionHost(), sender = new MuTestSender();
    const [client, relay] = createLoopbackPair();
    const recipient = crypto.randomUUID(), errors: unknown[] = [];
    const replay = vi.fn(); const offReplay = f.host.signalReapply.register('#probe', replay);
    f.plugin.transportFactory = () => client;
    await sender.snapshot({ drives: [{ a: '#drive', p: 10, s: 0 }] });
    let resyncs = 0;
    const off = relay.onMessage(raw => {
      const message = JSON.parse(raw);
      void (async () => {
        if (message.type === 'room_join') relay.send(JSON.stringify({ type: 'room_state', selfId: recipient, players: [] }));
        else if (message.type === 'resync') resyncs++;
        else return;
        relay.send(JSON.stringify((await sender.snapshot({ drives: [{ a: '#drive', p: resyncs ? 25 : 10, s: 0 }] }, recipient)).envelope));
      })().catch(error => errors.push(error));
    });
    try {
      await relay.open();
      f.plugin.joinSession('ws://localhost/multiuser', 'Follower', '#123456', 'follower', 'room', { transport: 'connect', sessionKey: sender.key });
      await vi.waitFor(() => { f.frame(); expect(f.drive.currentPosition).toBe(10); });
      const packet = await sender.driveSync([{ a: '#drive', p: 20, s: 0 }]);
      const book = new MuAddressBook(); book.startKeyframe(999); book.internForEncode('#drive'); book.takePendingAdds();
      const invalid = await sealMessage(sender.key, packet.head, { ...packet.inner, baseKf: 999 } as typeof packet.inner, { book });
      relay.send(JSON.stringify(invalid));
      await vi.waitFor(() => { f.frame(); expect(replay).toHaveBeenCalledTimes(2); expect(f.drive.currentPosition).toBe(25); });
      expect(resyncs).toBe(1); expect(errors).toEqual([]);
      relay.send(JSON.stringify((await sender.driveSync([{ a: '#drive', p: 30, s: 0 }])).envelope));
      await vi.waitFor(() => { f.frame(); expect(f.drive.currentPosition).toBe(30); });
      expect(replay).toHaveBeenCalledTimes(2);
    } finally { off(); offReplay(); f.dispose(); relay.close(); }
  });
});
