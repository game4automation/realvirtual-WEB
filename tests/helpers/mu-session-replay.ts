// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, vi } from 'vitest';
import type { MultiuserPlugin } from '../../src/plugins/multiuser-plugin';
import type { SignalStore } from '../../src/core/engine/rv-signal-store';
import type { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { muBroadcastLeader } from './mu-broadcast-leader';
import { createBroadcastTransport } from '../../src/core/multiuser/rv-mu-broadcast-transport';
import type { MuTestPacket } from './mu-test-sender';

interface Receiver {
  plugin: MultiuserPlugin; store: SignalStore; reapply: SignalReapplyRegistry; frame(): void;
  driveAddress: string; position(): number;
}

/** Observe the real receiver transport, without replacing negotiation or admission. */
function observeDelivery({ plugin }: Receiver) {
  type Message = Record<string, unknown>;
  const waiting = new Set<{ matches(message: Message): boolean; resolve(): void }>();
  const previous = plugin.transportFactory;
  plugin.transportFactory = url => {
    const transport = createBroadcastTransport(url);
    return {
      get state() { return transport.state; },
      open: () => transport.open(),
      close: reason => transport.close(reason),
      send: raw => transport.send(raw),
      onStateChange: cb => transport.onStateChange(cb),
      onMessage: cb => transport.onMessage(raw => {
        cb(raw);
        const message = JSON.parse(raw) as Message;
        for (const pending of waiting) if (pending.matches(message)) {
          waiting.delete(pending); pending.resolve();
        }
      }),
    };
  };
  return {
    next(matches: (message: Message) => boolean) {
      return new Promise<void>(resolve => { waiting.add({ matches, resolve }); });
    },
    restore() { plugin.transportFactory = previous; waiting.clear(); },
  };
}

/** Plaintext admission runs entirely in microtasks. A task boundary drains its
 * serial queue completely; a fixed number of Promise.resolve() turns would
 * depend on queue depth. No timer or animation-frame polling is involved. */
function admissionCheckpoint(): Promise<void> {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
    channel.port2.postMessage(null);
  });
}

/** Shared integration scenario; all snapshot arming is owned by MultiuserPlugin. */
export async function exerciseSessionReplay(a: Receiver, b: Receiver) {
  const room = crypto.randomUUID(), order: string[] = [];
  expect(a.driveAddress).toBe(b.driveAddress);
  const drive = (p: number) => [{ a: a.driveAddress, p, s: 0 }];
  const leader = await muBroadcastLeader(room, { signals: [{ name: 'ReplayProbe', value: true }], drives: drive(0) });
  for (const [label, f] of [['a', a], ['b', b]] as const) {
    f.store.register('ReplayProbe', 'Test/ReplayProbe', false, 'PLCOutputBool');
    f.store.subscribe('ReplayProbe', value => order.push(`${label}:edge:${value}`));
  }
  const replayA = vi.fn(context => { expect(context).toEqual({ replay: true }); order.push(`a:replay:${a.store.get('ReplayProbe')}`); });
  const replayB = vi.fn(context => { expect(context).toEqual({ replay: true }); order.push(`b:replay:${b.store.get('ReplayProbe')}`); });
  const offA = a.reapply.register('#probe', replayA), offB = b.reapply.register('#probe', replayB);
  const deliveryA = observeDelivery(a), deliveryB = observeDelivery(b);
  const frames = async (...deliveries: Promise<void>[]) => {
    await Promise.all(deliveries);
    await admissionCheckpoint();
    // Exactly one frame per receiver, after delivery AND admission, regardless of load.
    a.frame(); b.frame();
  };
  const acknowledged = (receiver: ReturnType<typeof observeDelivery>) => receiver.next(message =>
    message.type === 'room_state' && typeof message.selfId === 'string');
  const snapshot = (receiver: ReturnType<typeof observeDelivery>) => receiver.next(message => message.type === 'state_snapshot');
  const publish = async (pending: Promise<MuTestPacket> | MuTestPacket) => {
    const packet = await pending;
    const received = [deliveryA, deliveryB].map(receiver => receiver.next(message =>
      message.epoch === packet.head.epoch && message.seq === packet.head.seq));
    await leader.publish(packet);
    await frames(...received);
  };
  const broadcastSnapshot = async () => {
    const received = [deliveryA, deliveryB].map(snapshot);
    const packet = await leader.broadcastSnapshot();
    await frames(...received);
    return packet;
  };
  const join = (f: Receiver, name: string) => f.plugin.joinSession('', name, '#123456', 'follower', room,
    { transport: 'same-machine', sessionKey: leader.sender.key });
  try {
    const acknowledgedA = acknowledged(deliveryA);
    const joinedA = snapshot(deliveryA);
    join(a, 'First');
    await frames(acknowledgedA, joinedA);
    expect(replayA).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['a:edge:true', 'a:replay:true']);
    const acknowledgedB = acknowledged(deliveryB);
    const joinedB = snapshot(deliveryB);
    join(b, 'Second');
    await frames(acknowledgedB, joinedB);
    expect(replayB).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['a:edge:true', 'a:replay:true', 'b:edge:true', 'b:replay:true']);
    expect(replayA).toHaveBeenCalledTimes(1); expect(leader.requests).toHaveLength(2);

    // Keep the publishing clock paused: equal-time samples replace the pose,
    // so this session test does not depend on render/interpolation timing.
    await publish(leader.sender.driveSync(drive(20)));
    await publish(leader.sender.signalDelta([{ name: 'ReplayProbe', value: false }]));
    expect(a.store.get('ReplayProbe')).toBe(false); expect(b.store.get('ReplayProbe')).toBe(false);
    expect(a.position()).toBe(20); expect(b.position()).toBe(20);
    leader.setState({ signals: [{ name: 'ReplayProbe', value: false }], drives: drive(20) });
    await broadcastSnapshot();
    // Check the following reliable signal too: neither it nor the periodic keyframe may replay.
    await publish(leader.sender.signalDelta([{ name: 'ReplayProbe', value: true }]));
    expect(a.store.get('ReplayProbe')).toBe(true); expect(b.store.get('ReplayProbe')).toBe(true);
    expect(replayA).toHaveBeenCalledTimes(1); expect(replayB).toHaveBeenCalledTimes(1);
    leader.setState({ signals: [{ name: 'ReplayProbe', value: true }], drives: drive(25) });

    // Only the second receiver recovers. Its identity comes from the real relay.
    const target = leader.requests[1];
    const reconnecting = deliveryB.next(message => message.type === 'host_state' && message.state === 'reconnecting');
    leader.control({ type: 'host_state', state: 'reconnecting', target });
    await frames(reconnecting);
    expect(b.plugin.snapshot.statusMessage).toBe('Leader reconnecting...');
    const present = deliveryB.next(message => message.type === 'host_state' && message.state === 'present');
    const recovered = snapshot(deliveryB);
    leader.control({ type: 'host_state', state: 'present', target });
    await frames(present);
    expect(b.plugin.snapshot.statusMessage).toBe('');
    await frames(recovered);
    expect(replayB).toHaveBeenCalledTimes(2);
    expect(replayA).toHaveBeenCalledTimes(1); expect(leader.requests).toHaveLength(3);
    expect(leader.requests[2]).toBe(target);

    await publish(leader.sender.driveSync(drive(30)));
    await publish(leader.sender.signalDelta([{ name: 'ReplayProbe', value: false }]));
    expect(a.store.get('ReplayProbe')).toBe(false); expect(b.store.get('ReplayProbe')).toBe(false);
    expect(a.position()).toBe(30); expect(b.position()).toBe(30);
    leader.sender.nextEpoch();
    leader.setState({ signals: [{ name: 'ReplayProbe', value: false }] });
    const epoch = await broadcastSnapshot();
    expect(replayA).toHaveBeenCalledTimes(2); expect(replayB).toHaveBeenCalledTimes(3);
    await publish(epoch);
    await publish(leader.sender.signalDelta([{ name: 'ReplayProbe', value: true }]));
    expect(a.store.get('ReplayProbe')).toBe(true); expect(b.store.get('ReplayProbe')).toBe(true);
    expect(replayA).toHaveBeenCalledTimes(2); expect(replayB).toHaveBeenCalledTimes(3);
    expect(order.filter(s => s.includes(':edge:'))).toHaveLength(10);
    expect(leader.errors).toEqual([]);
  } finally {
    offA(); offB(); a.plugin.leaveSession(); b.plugin.leaveSession(); leader.dispose();
    deliveryA.restore(); deliveryB.restore();
  }
}
