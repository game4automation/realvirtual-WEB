// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createBroadcastTransport, type MuBroadcastClock } from '../../src/core/multiuser/rv-mu-broadcast-transport';
import { MuTestSender, type MuTestPacket } from './mu-test-sender';

type SnapshotValues = Parameters<MuTestSender['snapshot']>[0];

/** No production leader publisher exists yet. Only publishing is test-owned;
 * identity, discovery, snapshot requests and delivery use the real BC relay. */
export async function muBroadcastLeader(room: string, initial: SnapshotValues = {}, url = '',
  options: { sender?: MuTestSender; clock?: MuBroadcastClock } = {}) {
  const sender = options.sender ?? new MuTestSender({ plaintext: true }), transport = createBroadcastTransport(url, options.clock);
  const requests: string[] = [], errors: unknown[] = [];
  let state: SnapshotValues = initial;
  let tail = Promise.resolve();
  const publish = async (packet: Promise<MuTestPacket> | MuTestPacket): Promise<MuTestPacket> => {
    const ready = await packet;
    for (const before of ready.before ?? []) await publish(before);
    transport.send(JSON.stringify({ ...ready.inner, ...ready.head }));
    return ready;
  };
  const off = transport.onMessage(raw => {
    const message = JSON.parse(raw);
    if (message.type !== 'state_snapshot_request') return;
    requests.push(message.target);
    tail = tail.then(async () => { await publish(sender.snapshot(state, message.target)); }).catch(error => { errors.push(error); });
  });
  await transport.open();
  transport.send(JSON.stringify({ type: 'room_join', joinCode: room, role: 'host', name: 'Leader', color: '#fff' }));
  // Establish the shared broadcast namespace before late joins are requested.
  await publish(sender.snapshot(state));
  return {
    sender, transport, requests, errors, publish,
    setState(next: SnapshotValues) { state = next; },
    async broadcastSnapshot() { return publish(sender.snapshot(state)); },
    control(message: unknown) { transport.send(JSON.stringify(message)); },
    dispose() { off(); transport.close(); },
  };
}
