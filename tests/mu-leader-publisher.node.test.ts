// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MuAddressBook } from '../src/core/multiuser/rv-mu-codec';
import { openMessage } from '../src/core/multiuser/rv-mu-crypto';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { muLeaderFixture } from './helpers/mu-leader-fixture';
import type { MuEnvelope } from '../src/core/multiuser/rv-mu-protocol';
import type { MuInner } from '../src/core/multiuser/rv-mu-protocol';
import type { MuSealHead } from '../src/core/multiuser/rv-mu-crypto';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { Object3D, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';

const fixtures: ReturnType<typeof muLeaderFixture>[] = [];
const fixture = () => { const f = muLeaderFixture(); fixtures.push(f); return f; };
afterEach(() => { fixtures.splice(0).forEach(f => f.dispose()); setDriveSpeedOverride(1); vi.restoreAllMocks(); });

describe('production leader publisher', () => {
  it('keeps source occurrence and session key through instance promotion and publishes preplaced presence/grip poses', async () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) f.store.register(`S${i}`, `Cell/S${i}`, false, 'PLCOutputBool');
    const node = new Object3D(); f.root.add(node);
    const preplaced = new RVMovingUnit(node, '', new Vector3(.1, .1, .1)); preplaced.preplaced = true;
    preplaced.snapshot = { parent: f.root, position: node.position.clone(), quaternion: node.quaternion.clone(), scale: node.scale.clone(), visible: true };
    f.addresses.set(node, 'placed#mu'); f.tm.registerPreplaced(preplaced, f.root); f.tm.activatePreplaced();
    const grip = new Object3D(); f.root.add(grip); f.addresses.set(grip, 'placed#grip');
    const p = f.start(); await p.settled();
    f.source.node.name = 'Renamed display label';
    f.source.GenerateMU = true; f.tm.preferCloneMU = false; f.tm.update(1 / 60);
    const inst = f.tm.mus.find(mu => mu.isInstanced)!;
    expect(inst).toBeTruthy(); expect(inst.isInstanced).toBe(true);
    f.send(); await p.settled();
    const clone = inst.isInstanced ? f.tm.promoteInstancedMU(inst) : null;
    expect(clone).toBeTruthy();
    clone!.node.position.set(4, 5, 6);
    grip.add(node); node.position.set(.1, .2, .3); preplaced.heldBy = 'grip';
    f.send(); await p.settled();
    expect(f.errors).toEqual([]);
    const sync = f.packets.filter(m => m.type === 'mu_sync').at(-1);
    expect(sync).toMatchObject({ mus: [{ k: 1, src: '#source', pos: [4, 5, 6] }], preplaced: [{ a: 'placed#mu', parent: 'placed#grip', pos: [.1, .2, .3] }] });
    const spawned = f.packets.flatMap(m => m.type === 'mu_lifecycle' ? m.spawned ?? [] : []);
    expect(spawned.map(mu => mu.k)).toEqual([1]);
    f.tm.removeMU(preplaced); f.send(); await p.settled();
    expect(f.packets.some(m => m.type === 'mu_lifecycle' && m.preplacedRemoved?.includes('placed#mu'))).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('sends view changes at 10 Hz only when requested and includes the current view in a late-join snapshot', async () => {
    const f = fixture(); let follow = false;
    const view = { selection: ['#drive'] };
    const p = f.start({ getView: () => follow ? view : undefined }); await p.settled();
    f.send(); await p.settled(); expect(f.packets.some(m => m.type === 'view_sync')).toBe(false);
    follow = true; f.advance(100); f.send(); await p.settled();
    view.selection = ['#source']; f.send(); await p.settled();
    expect(f.packets.filter(m => m.type === 'view_sync')).toHaveLength(1);
    f.advance(100); f.send(); await p.settled();
    expect(f.packets.filter(m => m.type === 'view_sync')).toHaveLength(2);
    p.snapshot('late'); await p.settled();
    expect(f.packets.find(m => m.type === 'state_snapshot' && m.target === 'late')).toMatchObject({ selection: ['#source'] });
    expect(f.errors).toEqual([]);
  });
  it('leaves the first receiver untouched by a second join and replays each receiver once on epoch change (signals 7)', async () => {
    const leader = fixture(), a = muApplierFixture(), b = muApplierFixture();
    const replayA = vi.fn(), replayB = vi.fn();
    a.store.register('Run', 'Cell/Run', false, 'PLCOutputBool'); b.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
    const offA = a.host.signalReapply.register('#run', replayA), offB = b.host.signalReapply.register('#run', replayB);
    a.mode.enter(); b.mode.enter(); a.applier.adoptSelfId('a'); b.applier.adoptSelfId('b');
    a.applier.expectSnapshot(); b.applier.expectSnapshot();
    let offset = 0;
    const deliver = async (receivers: Array<typeof a>) => {
      for (const packet of leader.packets.slice(offset)) {
        const { epoch, epochNo, seq, cls, stream, target, ...inner } = packet;
        for (const receiver of receivers) await receiver.applier.ingestPlain({ type: inner.type, epoch, epochNo, seq, cls, stream, target } as MuSealHead, inner as MuInner);
      }
      offset = leader.packets.length;
      for (const receiver of receivers) receiver.frame();
    };
    try {
      leader.writer.set('Run', true);
      const p = leader.start(); await p.settled(); await deliver([a]);
      expect(replayA).toHaveBeenCalledTimes(1); expect(replayB).not.toHaveBeenCalled();
      p.snapshot('b'); await p.settled(); await deliver([a, b]);
      expect(replayA).toHaveBeenCalledTimes(1); expect(replayB).toHaveBeenCalledTimes(1);
      leader.advance(2100); leader.send(); await p.settled(); await deliver([a, b]);
      expect(replayA).toHaveBeenCalledTimes(1); expect(replayB).toHaveBeenCalledTimes(1);
      leader.events.emit('simulation-reset-complete'); await p.settled(); await deliver([a, b]);
      expect(replayA).toHaveBeenCalledTimes(2); expect(replayB).toHaveBeenCalledTimes(2);
      expect(replayA.mock.calls.every(([context]) => context.replay === true)).toBe(true);
      expect(a.store.get('Run')).toBe(true); expect(b.store.get('Run')).toBe(true);
      expect(leader.errors).toEqual([]);
    } finally { offA(); offB(); a.dispose(); b.dispose(); }
  });
  it('uses a shared keyframe basis across targeted joins and keeps cumulative final values', async () => {
    const f = fixture();
    // A realistic signal catalog makes one moving drive a small cumulative delta.
    for (let i = 0; i < 100; i++) f.store.register(`S${i}`, `Cell/S${i}`, false, 'PLCOutputBool');
    const p = f.start(); await p.settled();
    const initial = f.packets.find(m => m.type === 'state_snapshot')!;
    f.drive.currentPosition = 12; f.host.simTime = .1; f.send(); await p.settled();
    p.snapshot('second'); await p.settled();
    const join = f.packets.find(m => m.type === 'state_snapshot' && m.target === 'second')!;
    expect(join.type === 'state_snapshot' && join.baseKf).toBe(initial.type === 'state_snapshot' && initial.kf);
    f.drive.currentPosition = 0; f.send(); await p.settled();
    f.send(); await p.settled();
    const deltas = f.packets.filter(m => m.type === 'drive_sync');
    expect(deltas).toHaveLength(3);
    for (const d of deltas) expect(d.type === 'drive_sync' && d.baseKf).toBe(initial.type === 'state_snapshot' && initial.kf);
    const lastDelta = deltas.at(-1);
    expect(lastDelta?.type === 'drive_sync' && lastDelta.drives[0].p).toBe(0);
    expect(f.packets.map(m => m.seq)).toEqual(f.packets.map((_, i) => i + 1));
    expect(f.packets.every(m => !('replay' in m) && !('iv' in m) && !('ct' in m))).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('pulls a keyframe forward at 50 percent and emits periodic keyframes without a replay field', async () => {
    const f = fixture(), p = f.start(); await p.settled();
    for (let i = 0; i < 20; i++) { const mu = f.spawn(); mu.node.position.x = i; }
    f.send(); await p.settled();
    expect(f.packets.filter(m => m.type === 'state_snapshot')).toHaveLength(2);
    f.advance(2100); f.send(); await p.settled();
    const snapshots = f.packets.filter(m => m.type === 'state_snapshot');
    expect(snapshots).toHaveLength(3);
    expect(snapshots.map(s => s.type === 'state_snapshot' && s.kf)).toEqual([1, 2, 3]);
    expect(snapshots.every(s => !('replay' in s))).toBe(true); expect(f.errors).toEqual([]);
  });

  it('batches store changes, publishes every run change, and starts reset with one new epoch snapshot', async () => {
    const f = fixture(), p = f.start(); await p.settled();
    const first = f.packets[0];
    f.writer.set('Run', true); f.writer.set('Run', false); f.writer.set('Run', true);
    expect(f.packets.filter(m => m.type === 'signal_delta')).toHaveLength(0);
    f.send(); await p.settled();
    expect(f.packets.find(m => m.type === 'signal_delta')).toMatchObject({ signals: [{ name: 'Run', value: true }] });
    f.host.isSimulationPaused = true; f.events.emit('simulation-pause-changed');
    setDriveSpeedOverride(2);
    f.host.isSimulationPaused = false; f.events.emit('simulation-pause-changed');
    f.host.simTime = 0; f.events.emit('simulation-reset-complete');
    await p.settled();
    const states = f.packets.filter(m => m.type === 'sim_state');
    expect(states).toHaveLength(4);
    expect(states[0]).toMatchObject({ run: { paused: true } });
    expect(states[1]).toMatchObject({ run: { speed: 2 } });
    const next = f.packets.find(m => m.epochNo > first.epochNo)!;
    expect(next).toMatchObject({ type: 'state_snapshot', seq: 1, run: { resetCount: 1 } });
    expect(next.epoch).not.toBe(first.epoch);
    expect(states.at(-1)).toMatchObject({ epoch: next.epoch, run: { resetCount: 1 } });
    expect(f.errors).toEqual([]);
  });

  it('keeps spawned keys session-local, preserves short-lived lifecycle events, and stops all work on dispose', async () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) f.store.register(`S${i}`, `Cell/S${i}`, false, 'PLCOutputBool');
    const p = f.start(); await p.settled();
    const a = f.spawn(); f.tm.removeMU(a); f.send(); await p.settled();
    const lifecycle = f.packets.filter(m => m.type === 'mu_lifecycle');
    const spawn = lifecycle.find(m => m.type === 'mu_lifecycle' && m.spawned?.length);
    expect(spawn).toMatchObject({ spawned: [{ k: 1, src: '#source' }] });
    expect(lifecycle.find(m => m.type === 'mu_lifecycle' && m.removed?.length)).toMatchObject({ removed: [1] });
    const b = f.spawn(); f.send(); await p.settled();
    expect(f.packets.some(m => m.type === 'mu_lifecycle' && m.spawned?.some(mu => mu.k === 2))).toBe(true);
    expect(b.id).not.toBe(a.id);
    const count = f.packets.length;
    p.dispose(); f.writer.set('Run', true); f.events.emit('simulation-reset-complete'); f.tick(); f.send();
    await p.settled(); expect(f.packets).toHaveLength(count); expect(f.errors).toEqual([]);
  });

  it('does no scene/store/codec work or promise allocation in the fixed tick callback', async () => {
    const f = fixture(), p = f.start(); await p.settled();
    const store = vi.spyOn(f.store, 'getAll'), address = vi.spyOn(f.host.registry, 'getAddressForNode');
    const stringify = vi.spyOn(JSON, 'stringify'), resolve = vi.spyOn(Promise, 'resolve');
    for (let i = 0; i < 10_000; i++) { f.host.simTime = i / 60; f.tick(); }
    expect(store).not.toHaveBeenCalled(); expect(address).not.toHaveBeenCalled();
    expect(stringify).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    // Healthy sender counterpart proves those probes see the actual encoding work.
    const healthy = vi.spyOn(JSON, 'stringify'); f.send(); await p.settled(); expect(healthy).toHaveBeenCalled();
  });

  it('serially encrypts immutable captured batches with the Phase 2 codec/crypto', async () => {
    const f = fixture(), key = new Uint8Array(32).fill(42), p = f.start({ plaintext: false, sessionKey: key, backend: 'js' });
    f.writer.set('Run', true); f.send(); f.writer.set('Run', false); f.send(); await p.settled();
    const book = new MuAddressBook(), inners = [];
    for (const env of f.packets as unknown as MuEnvelope[]) {
      const inner = await openMessage(key, env, { book, backend: 'js' });
      if (inner.type === 'state_snapshot') book.adoptSnapshot(inner);
      else if (inner.type === 'addr_add') book.applyAddrAdd(inner);
      inners.push(inner);
    }
    expect(inners.filter(m => m.type === 'signal_delta').map(m => m.type === 'signal_delta' && m.signals[0].value)).toEqual([true, false]);
    expect(f.packets.map(m => m.seq)).toEqual(f.packets.map((_, i) => i + 1));
    expect(f.errors).toEqual([]);
  });
});
