// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D } from 'three';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { RVSource } from '../src/core/engine/rv-source';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import type { MuState } from '../src/core/multiuser/rv-mu-protocol';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { deliverMu, MuTestSender } from './helpers/mu-test-sender';

/** Phase 4B, applier level only: `gone` freezes the model at once, whatever is queued in the same turn. */
beforeEach(() => { _resetFollowerBootForTests(true); });
const fixtures: ReturnType<typeof muApplierFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.dispose(); resetSlotAuthority(); _resetFollowerBootForTests(null); });

const mu = (k: number): MuState => ({ k, src: '#source', pos: [1, 2, 3], rot: [0, 0, 0, 1] });
const GONE = { type: 'host_state', state: 'gone' } as const;

function fixture(encrypted: boolean) {
  const key = new Uint8Array(32).fill(7);
  const f = muApplierFixture({ options: { interpDelayMs: 50, onHostState: vi.fn(), onRoomState: vi.fn(),
    ...(encrypted ? { plaintext: false, sessionKey: key } : {}) } });
  fixtures.push(f);
  const node = new Object3D(); f.root.add(node);
  const source = new RVSource(node);
  source.muTemplate = new Mesh(new BoxGeometry(.2, .3, .4), new MeshBasicMaterial()); source.spawnParent = f.root;
  f.tm.sources.push(source); f.addresses.set('#source', node);
  f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
  const sender = encrypted ? new MuTestSender({ key }) : f.sender;
  const epoch = () => (f.applier as unknown as { acceptedEpoch?: string }).acceptedEpoch;
  const nodes = () => { let n = 0; f.root.traverse(() => n++); return n; };
  return { f, sender, epoch, nodes };
}

describe.each([['plaintext', false], ['encrypted', true]] as const)('applier after gone (%s)', (_label, encrypted) => {
  it('same-turn gone + payload: nothing is admitted, no epoch adopted, buffered state and MUs unchanged', async () => {
    const { f, sender, epoch, nodes } = fixture(encrypted);
    f.mode.enter(); f.applier.expectSnapshot();
    const apply = async (p: ReturnType<MuTestSender['snapshot']>) => { await deliverMu(await p, f.applier); };
    await apply(sender.snapshot({ signals: [{ name: 'Run', value: true }], drives: [{ a: '#drive', p: 0, s: 0 }], mus: [mu(1)] }));
    f.frame(1000);
    expect(f.tm.mus).toHaveLength(1);
    // An outstanding interpolation target, applied only half-way, plus buffered reliable changes.
    sender.simTime = .1;
    await apply(sender.driveSync([{ a: '#drive', p: 10, s: 0 }]));
    f.frame(1100);
    const halfway = f.drive.currentPosition;
    expect(halfway).toBeGreaterThan(0); expect(halfway).toBeLessThan(10);
    await apply(sender.muLifecycle({ removed: [1] }));
    await apply(sender.signalDelta([{ name: 'Run', value: false }]));
    const acceptedEpoch = epoch(), nodeCount = nodes();
    expect(acceptedEpoch).toBeDefined();

    // The very same turn: gone first, then a new-epoch snapshot - no await between the two ingests.
    sender.nextEpoch();
    const snapshot = await sender.snapshot({ signals: [{ name: 'Run', value: false }], drives: [{ a: '#drive', p: 99, s: 0 }], mus: [] });
    const gone = f.applier.ingest({ ...GONE });
    const late = deliverMu(snapshot, f.applier);
    expect(await Promise.all([gone, late])).toEqual([true, [false]]);
    f.frame(5000); f.frame(60_000);
    expect(f.drive.currentPosition).toBe(halfway);
    expect(f.store.get('Run')).toBe(true);
    expect(f.tm.mus).toHaveLength(1);
    expect(nodes()).toBe(nodeCount);
    expect(epoch()).toBe(acceptedEpoch);
    expect(f.applier['options'].onHostState).toHaveBeenCalledWith(GONE);
    // And nothing later gets in either, not even the same epoch's data.
    await apply(sender.driveSync([{ a: '#drive', p: 5, s: 0 }]));
    f.frame(70_000);
    expect(f.drive.currentPosition).toBe(halfway);
  });

  it('payload queued in the same turn BEFORE gone is dropped at execution time (queued work, not just the entry)', async () => {
    const { f, sender, epoch } = fixture(encrypted);
    f.mode.enter(); f.applier.expectSnapshot();
    await deliverMu(await sender.snapshot({ drives: [{ a: '#drive', p: 3, s: 0 }] }), f.applier); f.frame(1000);
    const position = f.drive.currentPosition, acceptedEpoch = epoch();
    sender.nextEpoch();
    const snapshot = await sender.snapshot({ drives: [{ a: '#drive', p: 99, s: 0 }] });
    const late = deliverMu(snapshot, f.applier);
    const gone = f.applier.ingest({ ...GONE });
    expect(await Promise.all([late, gone])).toEqual([[false], true]);
    f.frame(5000);
    expect(f.drive.currentPosition).toBe(position);
    expect(epoch()).toBe(acceptedEpoch);
  });

  it('roster controls queued before gone are still dispatched; the leader leaves the roster', async () => {
    const { f, sender } = fixture(encrypted);
    f.mode.enter(); f.applier.expectSnapshot();
    await deliverMu(await sender.snapshot({}), f.applier); f.frame(1000);
    const onHostState = f.applier['options'].onHostState as ReturnType<typeof vi.fn>;
    onHostState.mockClear();
    const room = { type: 'room_state', selfId: 'self', players: [{ id: 'self', name: 'F', color: '#fff', role: 'follower', xrMode: 'none' }] };
    const roster = f.applier.ingest(room), gone = f.applier.ingest({ ...GONE });
    expect(await Promise.all([roster, gone])).toEqual([true, true]);
    f.frame(2000);
    expect(onHostState).toHaveBeenCalledWith(GONE);
    expect(onHostState).toHaveBeenCalledWith(room);
    // After the freeze nothing more is ingested.
    expect(await f.applier.ingest({ type: 'host_state', state: 'present', hostEpoch: 'x' })).toBe(false);
  });
});
