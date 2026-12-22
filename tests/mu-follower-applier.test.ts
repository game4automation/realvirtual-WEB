// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FollowerApplier } from '../src/core/multiuser/rv-mu-follower-applier';
import { MuAddressBook } from '../src/core/multiuser/rv-mu-codec';
import { sealMessage } from '../src/core/multiuser/rv-mu-crypto';
import { getProblems } from '../src/core/hmi/problems-store';
import type { MuLifecycle, MuSync, StateSnapshot } from '../src/core/multiuser/rv-mu-protocol';
import { MuTestSender, TEST_RUN, deliverMu } from './helpers/mu-test-sender';
import { muTestHost } from './helpers/mu-test-host';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

function fixture(plaintext = true, backend: 'webcrypto' | 'js' = 'webcrypto') {
  const stub = muTestHost(), sender = new MuTestSender({ plaintext, backend });
  const applier = new FollowerApplier(stub.host, 'me', {
    ...stub.callbacks, ...(plaintext ? { plaintext: true } : { sessionKey: sender.key, backend }),
  });
  cleanup.push(() => { applier.dispose(); stub.host.followerMode.dispose(); });
  return { ...stub, sender, applier };
}

describe('FollowerApplier against a narrow render host', () => {
  for (const [plaintext, backend] of [[true, 'webcrypto'], [false, 'webcrypto'], [false, 'js']] as const) {
    it(`requires enter(), synchronises before replay and applies on render (${plaintext ? 'BC' : backend})`, async () => {
      const f = fixture(plaintext, backend);
      const snapshot = await f.sender.snapshot({ signals: [{ name: 'S', value: true }], drives: [{ a: '#drive', p: 125, s: 20 }] });
      expect(await deliverMu(snapshot, f.applier)).toEqual([false]);
      f.frame();
      expect(f.store.get('S')).toBe(false);
      expect(f.reapplyAll).not.toHaveBeenCalled();
      expect(f.drive.applySyncData).not.toHaveBeenCalled();
      expect(f.host.followerMode.active).toBe(false);
      f.host.followerMode.enter();
      expect(await deliverMu(snapshot, f.applier)).toEqual([true]); // pre-enter did not consume seq
      expect(f.store.get('S')).toBe(false);
      f.frame();
      expect(f.order).toEqual(['change:true', 'replay:true']);
      expect(f.reapplyAll).toHaveBeenCalledTimes(1);
      expect(f.replay).toHaveBeenCalledExactlyOnceWith({ replay: true });
      expect(f.drive.applySyncData).toHaveBeenCalledWith(125, 20); // native mm/deg
      expect(f.store.getWriterInventory().filter(w => w.signal === 'S').map(w => w.writerId)).toEqual(['replication:multiuser']);
      expect(f.callbacks.onRunState).toHaveBeenCalledWith(TEST_RUN);
    });
  }

  it('preserves serial encrypted receive order and coalesces each latest stream', async () => {
    const f = fixture(false);
    f.host.followerMode.enter();
    await deliverMu(await f.sender.snapshot({ drives: [{ a: '#drive', p: 0, s: 0 }] }), f.applier);
    f.frame();
    f.drive.applySyncData.mockClear(); f.callbacks.onRunState.mockClear();
    const packets = await Promise.all([
      f.sender.driveSync([{ a: '#drive', p: 10, s: 10 }]),
      f.sender.signalDelta([{ name: 'S', value: true }]),
      f.sender.driveSync([{ a: '#drive', p: 30, s: 30 }]),
      f.sender.simState({ ...TEST_RUN, paused: true }),
    ]);
    const order: string[] = [];
    const unsub = f.store.subscribe('S', () => order.push('signal'));
    f.callbacks.onRunState.mockImplementation(() => { order.push('run'); });
    // Do not await individual decryptions. A broken parallel open would reorder.
    expect(await Promise.all(packets.map(p => f.applier.ingest(p.envelope!)))).toEqual([true, true, true, true]);
    expect(f.store.get('S')).toBe(false);
    expect(f.drive.applySyncData).not.toHaveBeenCalled();
    f.frame();
    expect(order).toEqual(['signal', 'run']);
    expect(f.drive.applySyncData).toHaveBeenCalledExactlyOnceWith(30, 30);
    unsub();
  });

  it('discards buffered state below a snapshot, retaining replay debt across pending keyframes', async () => {
    const f = fixture(); f.host.followerMode.enter();
    const packets = [
      await f.sender.snapshot({ signals: [{ name: 'S', value: true }], drives: [{ a: '#drive', p: 0, s: 0 }] }),
      await f.sender.signalDelta([{ name: 'S', value: false }]),
      await f.sender.driveSync([{ a: '#drive', p: 1, s: 0 }]),
      await f.sender.snapshot({ signals: [{ name: 'S', value: true }] }),
    ];
    for (const packet of packets) if (packet) await deliverMu(packet, f.applier);
    f.frame();
    expect(f.order).toEqual(['change:true', 'replay:true']);
    expect(f.reapplyAll).toHaveBeenCalledTimes(1);
    expect(f.drive.applySyncData).not.toHaveBeenCalled();
    expect(await deliverMu(packets[1]!, f.applier)).toEqual([false]);
  });

  it('drops old sequence numbers, old epochs and unsolicited/foreign targets without consuming counters', async () => {
    const f = fixture(); f.host.followerMode.enter();
    const first = await f.sender.snapshot({ drives: [{ a: '#drive', p: 0, s: 0 }] });
    await deliverMu(first, f.applier); f.frame();
    const foreign = await f.sender.snapshot({}, 'someone-else');
    const poisoned: StateSnapshot = { ...foreign.inner as StateSnapshot, kf: 500, baseKf: 500, addr: ['#wrong'] };
    expect(await f.applier.ingestPlain({ ...foreign.head, seq: 9999 }, poisoned)).toBe(false);
    const own = await f.sender.snapshot({}, 'me');
    expect(await deliverMu(own, f.applier)).toEqual([false]);
    const delta = await f.sender.driveSync([{ a: '#drive', p: 5, s: 2 }]);
    expect(await deliverMu(delta, f.applier)).toEqual([true]);
    f.frame();
    expect(f.drive.applySyncData).toHaveBeenLastCalledWith(5, 2);
    expect(await deliverMu(delta, f.applier)).toEqual([false]);
    f.sender.nextEpoch();
    const newSnapshot = await f.sender.snapshot({ signals: [{ name: 'S', value: true }] });
    expect(await deliverMu(newSnapshot, f.applier)).toEqual([true]); f.frame();
    expect(f.reapplyAll).toHaveBeenCalledTimes(2);
    expect(await deliverMu(first, f.applier)).toEqual([false]);
    expect(f.callbacks.onResyncNeeded).not.toHaveBeenCalled();
  });

  it('rejects an epoch without a snapshot and accepts it later without burning its seq', async () => {
    const f = fixture(); f.host.followerMode.enter();
    const delta = await f.sender.signalDelta([{ name: 'S', value: true }]);
    expect(await deliverMu(delta, f.applier)).toEqual([false]);
    await deliverMu(await f.sender.snapshot({ signals: [{ name: 'S', value: true }] }), f.applier);
    f.frame();
    expect(f.reapplyAll).toHaveBeenCalledTimes(1);
  });

  for (const plaintext of [true, false]) {
    it(`drops addressed packets from an abandoned namespace without requesting resync (${plaintext ? 'BC' : 'encrypted'})`, async () => {
      const f = fixture(plaintext); f.host.followerMode.enter();
      await deliverMu(await f.sender.snapshot({ drives: [{ a: '#drive', p: 0, s: 0 }] }), f.applier); f.frame();
      const old = await f.sender.driveSync([{ a: '#drive', p: 10, s: 1 }]);
      f.sender.nextEpoch();
      await deliverMu(await f.sender.snapshot(), f.applier); f.frame();
      // The new epoch has no '#drive' short address at all.
      expect(await deliverMu(old, f.applier)).toEqual([false]);
      expect(f.callbacks.onResyncNeeded).not.toHaveBeenCalled();
      expect(f.reapplyAll).toHaveBeenCalledTimes(2);
    });

    it(`requests resync on a base mismatch and keeps counters intact (${plaintext ? 'BC' : 'encrypted'})`, async () => {
      const f = fixture(plaintext); f.host.followerMode.enter();
      await deliverMu(await f.sender.snapshot({ drives: [{ a: '#drive', p: 0, s: 0 }] }), f.applier); f.frame();
      const packet = await f.sender.driveSync([{ a: '#drive', p: 20, s: 1 }]);
      const wrong = { ...packet.inner, baseKf: 999 } as typeof packet.inner;
      if (plaintext) expect(await f.applier.ingestPlain(packet.head, wrong)).toBe(false);
      else {
        const book = new MuAddressBook(); book.startKeyframe(999); book.internForEncode('#drive'); book.takePendingAdds();
        const envelope = await sealMessage(f.sender.key, packet.head, wrong, { book });
        expect(await f.applier.ingest(envelope)).toBe(false);
      }
      expect(f.callbacks.onResyncNeeded).toHaveBeenCalledExactlyOnceWith('base-mismatch');
      expect(await deliverMu(packet, f.applier)).toEqual([true]);
      f.applier.requestSnapshot();
      await deliverMu(await f.sender.snapshot({ drives: [{ a: '#drive', p: 21, s: 1 }] }, 'me'), f.applier);
      f.frame();
      expect(f.reapplyAll).toHaveBeenCalledTimes(2);
    });
  }

  it('uses targeted resync for replay; periodic keyframes only set changed levels', async () => {
    const f = fixture(); f.host.followerMode.enter();
    await deliverMu(await f.sender.snapshot({ signals: [{ name: 'S', value: true }] }), f.applier); f.frame();
    await deliverMu(await f.sender.snapshot({ signals: [{ name: 'S', value: true }] }), f.applier); f.frame();
    expect(f.edges).toHaveBeenCalledTimes(1);
    expect(f.reapplyAll).toHaveBeenCalledTimes(1);
    await deliverMu(await f.sender.snapshot({ signals: [{ name: 'S', value: false }] }), f.applier); f.frame();
    expect(f.edges).toHaveBeenCalledTimes(2);
    expect(f.reapplyAll).toHaveBeenCalledTimes(1);
    f.applier.expectResync();
    await deliverMu(await f.sender.snapshot({ signals: [{ name: 'S', value: false }] }, 'me'), f.applier); f.frame();
    expect(f.reapplyAll).toHaveBeenCalledTimes(2);
    expect(f.edges).toHaveBeenCalledTimes(2);
  });

  it('applies addr_add before decoding a delta and reports an unknown full address once', async () => {
    const f = fixture(false); f.host.followerMode.enter();
    f.drive.node.name = 'p#missing'; // A display-name match must never rescue this locator.
    await deliverMu(await f.sender.snapshot(), f.applier); f.frame();
    const added = await f.sender.addrAdd(['p#missing']);
    const delta = await f.sender.driveSync([{ a: 'p#missing', p: 1, s: 2 }]);
    await Promise.all([f.applier.ingest(added.envelope!), f.applier.ingest(delta.envelope!)]);
    f.frame(); f.frame();
    await deliverMu(await f.sender.driveSync([{ a: 'p#missing', p: 3, s: 4 }]), f.applier); f.frame();
    expect(f.callbacks.onProblem).toHaveBeenCalledTimes(1);
    expect(f.callbacks.onProblem).toHaveBeenCalledWith(expect.objectContaining({ code: 'multiuser-unresolved-address', detail: 'Address: p#missing' }));
    expect(getProblems().some(p => p.id === 'multiuser:me:address:p#missing')).toBe(true);
    expect(f.resolve).toHaveBeenCalledWith(f.host.currentModelRoot, 'p#missing');
    expect(f.drive.applySyncData).not.toHaveBeenCalled();
    expect(f.callbacks.onResyncNeeded).not.toHaveBeenCalled();
    f.applier.dispose();
    expect(getProblems().some(p => p.id === 'multiuser:me:address:p#missing')).toBe(false);
  });

  it('rejects tampered envelopes without blocking valid messages at the same seq', async () => {
    const f = fixture(false); f.host.followerMode.enter();
    const snapshot = await f.sender.snapshot({ signals: [{ name: 'S', value: true }] });
    expect(await f.applier.ingest({ ...snapshot.envelope, seq: -1 })).toBe(false);
    expect(await f.applier.ingest({ ...snapshot.envelope, target: 'forged' })).toBe(false);
    expect(await deliverMu(snapshot, f.applier)).toEqual([true]); f.frame();
    expect(f.store.get('S')).toBe(true);
    expect(f.reapplyAll).toHaveBeenCalledTimes(1);
  });

  it('forwards views, relay controls and MU extension hooks only on render', async () => {
    const f = fixture(); f.applier.dispose();
    class MuHooks extends FollowerApplier {
      lifecycle = vi.fn(); sync = vi.fn(); snapshots = vi.fn(); cleared = vi.fn();
      protected override applyMuLifecycle(value: MuLifecycle) { this.lifecycle(value); }
      protected override applyMuSync(value: MuSync) { this.sync(value); }
      protected override applyMuSnapshot(value: StateSnapshot) { this.snapshots(value); }
      protected override clearMuState() { this.cleared(); }
    }
    const applier = new MuHooks(f.host, 'me', { ...f.callbacks, plaintext: true });
    cleanup.push(() => applier.dispose());
    f.host.followerMode.enter();
    await deliverMu(await f.sender.snapshot(), applier); f.frame();
    await deliverMu(await f.sender.muLifecycle({ removed: [7] }), applier);
    await deliverMu(await f.sender.muSync({ mus: [] }), applier);
    const camera = { position: [1, 2, 3], target: [0, 0, 0], projection: 'persp' } as const;
    await deliverMu(await f.sender.viewSync({ ...camera, position: [1, 2, 3], target: [0, 0, 0] }, []), applier);
    // `gone` is final and discards buffered model work (plan-2383 Phase 4B).
    // A recoverable relay control exercises the render-frame forwarding path.
    await applier.ingest({ type: 'host_state', state: 'reconnecting' });
    await applier.ingest({ type: 'room_state', participants: 2 });
    expect(f.callbacks.onView).not.toHaveBeenCalled();
    expect(applier.lifecycle).not.toHaveBeenCalled();
    expect(applier.sync).not.toHaveBeenCalled();
    expect(f.callbacks.onHostState).not.toHaveBeenCalled();
    f.frame();
    expect(applier.snapshots).toHaveBeenCalledTimes(1);
    expect(applier.lifecycle).toHaveBeenCalledTimes(1);
    expect(applier.sync).toHaveBeenCalledTimes(1);
    expect(f.callbacks.onView).toHaveBeenCalledWith(camera, []);
    expect(f.callbacks.onHostState.mock.calls.map(call => call[0].type)).toEqual(['host_state', 'room_state']);
    // Final host loss must discard newly queued hooks and views before rendering.
    await deliverMu(await f.sender.muLifecycle({ removed: [8] }), applier);
    await deliverMu(await f.sender.muSync({ mus: [] }), applier);
    await deliverMu(await f.sender.viewSync(undefined, ['#drive']), applier);
    await applier.ingest({ type: 'host_state', state: 'gone' });
    expect(f.callbacks.onHostState).toHaveBeenLastCalledWith({ type: 'host_state', state: 'gone' });
    f.frame();
    expect(applier.lifecycle).toHaveBeenCalledTimes(1);
    expect(applier.sync).toHaveBeenCalledTimes(1);
    expect(f.callbacks.onView).toHaveBeenCalledTimes(1);
    expect(await deliverMu(await f.sender.snapshot(), applier)).toEqual([false]);
    applier.dispose();
    expect(applier.cleared).toHaveBeenCalledTimes(1);
    expect(f.host.followerMode.active).toBe(true);
    expect(f.frames.size).toBe(0);
    expect(f.restores.size).toBe(0);
  });

  it('distinguishes two occurrences of the same file-local node ID', async () => {
    const f = fixture(); f.applier.dispose();
    const other = { node: f.drive.node.clone(), applySyncData: vi.fn() };
    f.drive.node.name = other.node.name = 'Same display name';
    const host = {
      ...f.host, drives: [f.drive, other],
      registry: { resolveAddressIn: vi.fn((_root: typeof f.host.currentModelRoot, address: string) => address === 'p#drive' ? f.drive.node : address === 'q#drive' ? other.node : null) },
    };
    const applier = new FollowerApplier(host, 'me', { ...f.callbacks, plaintext: true });
    cleanup.push(() => applier.dispose());
    f.host.followerMode.enter();
    await deliverMu(await f.sender.snapshot({ drives: [{ a: 'p#drive', p: 10, s: 1 }, { a: 'q#drive', p: 20, s: 2 }] }), applier);
    f.frame();
    expect(f.drive.applySyncData).toHaveBeenCalledWith(10, 1);
    expect(other.applySyncData).toHaveBeenCalledWith(20, 2);
    expect(f.callbacks.onProblem).not.toHaveBeenCalled();
  });

  it('cancels queued work on model clear/dispose and uses the actual viewer render hook name', async () => {
    const f = fixture(false);
    f.applier.dispose();
    const host = { ...f.host, onFrame: undefined, onBeforeFrame: f.host.onFrame };
    const applier = new FollowerApplier(host, 'me', { sessionKey: f.sender.key, ...f.callbacks });
    cleanup.push(() => applier.dispose());
    f.host.followerMode.enter();
    const packet = await f.sender.snapshot({ signals: [{ name: 'S', value: true }] });
    const pending = applier.ingest(packet.envelope!);
    f.host.followerMode.clearModel();
    expect(await pending).toBe(false); f.frame();
    expect(f.store.get('S')).toBe(false);
    expect(await deliverMu(packet, applier)).toEqual([true]);
    applier.dispose(); f.frame();
    expect(f.store.get('S')).toBe(false);
    expect(f.host.followerMode.active).toBe(true);
    expect(await deliverMu(packet, applier)).toEqual([false]);
  });
});
