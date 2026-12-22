// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 P3 (Gate round 3): host presence reaches the follower's own presence store at
// admission, outside the snapshot supersession of the render frame - a model keyframe that
// arrives before the next render cannot discard it. Presence writes no signal (signals 1/6).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { MuPresenceStore } from '../src/core/multiuser/rv-mu-presence';
import { sealMessage } from '../src/core/multiuser/rv-mu-crypto';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { MuTestSender, deliverMu } from './helpers/mu-test-sender';

beforeEach(() => { _resetFollowerBootForTests(true); });
afterEach(() => { resetSlotAuthority(); _resetFollowerBootForTests(null); });

const ROSTER = { v: 2, type: 'presence_roster', simTime: 0, members: [
  { id: 'host', name: 'Thomas', color: '#1e88ff', role: 'host' },
  { id: 'self', name: 'Vincent', color: '#e53935', role: 'follower' },
] } as const;

describe('follower presence store (plan-2620 P3)', () => {
  it('roster and selection survive a model keyframe that arrives before the render', async () => {
    const store = new MuPresenceStore();
    const f = muApplierFixture({ options: { onPresence: (head, inner) => { store.apply(head, inner); } } });
    try {
      f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
      f.mode.enter(); f.applier.expectSnapshot();
      await deliverMu(await f.sender.snapshot(), f.applier);
      f.frame(1000);
      await deliverMu(await f.sender.presence(structuredClone(ROSTER) as never), f.applier);
      await deliverMu(await f.sender.presence({ v: 2, type: 'presence_selection', simTime: 0, id: 'host', rev: 1, selection: ['#drive'] }), f.applier);
      await deliverMu(await f.sender.presence({ v: 2, type: 'presence_pose', simTime: 0, poses: [{ id: 'host', pos: [1, 2, 3], dir: [0, 0, 1] }] }), f.applier);
      // A periodic keyframe supersedes buffered model messages before the next frame ...
      await deliverMu(await f.sender.snapshot(), f.applier);
      f.frame(1016);
      // ... but presence lives in its own store and is fully in effect.
      expect(store.participants.get('host')?.selection).toEqual(['#drive']);
      expect(store.participants.get('host')?.pose?.pos).toEqual([1, 2, 3]);
      expect(store.participants.get('self')?.color).toBe('#e53935');
      // Presence is no signal write: the follower's store is untouched.
      expect(f.store.get('Run')).toBe(false);
    } finally { f.dispose(); }
  });

  it('presence asks for a render frame and exposes the accepted host epoch', async () => {
    const f = muApplierFixture({ options: { onPresence: () => {} } });
    const dirty = vi.fn();
    (f.host as { markRenderDirty?: () => void }).markRenderDirty = dirty;
    try {
      f.mode.enter(); f.applier.expectSnapshot();
      expect(f.applier.hostEpoch).toBeUndefined();
      await deliverMu(await f.sender.snapshot(), f.applier);
      expect(f.applier.hostEpoch).toEqual(f.sender.currentEpoch);
      dirty.mockClear();
      await deliverMu(await f.sender.presence(structuredClone(ROSTER) as never), f.applier);
      expect(dirty).toHaveBeenCalled();
    } finally { f.dispose(); }
  });

  it('presence before the first snapshot is not admitted (a new epoch needs its snapshot)', async () => {
    const onPresence = vi.fn();
    const f = muApplierFixture({ options: { onPresence } });
    try {
      f.mode.enter(); f.applier.expectSnapshot();
      const [accepted] = await deliverMu(await f.sender.presence(structuredClone(ROSTER) as never), f.applier);
      expect(accepted).toBe(false);
      expect(onPresence).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });

  it('an encrypted follower never admits a peer_state (guest → host only)', async () => {
    const sender = new MuTestSender();
    const onPresence = vi.fn();
    const f = muApplierFixture({ options: { plaintext: false, sessionKey: sender.key, onPresence } });
    try {
      f.mode.enter(); f.applier.expectSnapshot();
      expect(await deliverMu(await sender.snapshot(), f.applier)).toEqual([true]);
      const { epoch, epochNo } = sender.currentEpoch;
      const env = await sealMessage(sender.key, { type: 'peer_state', cls: 'latest', stream: 'peer', epoch, epochNo, seq: 99 },
        { v: 2, type: 'peer_state', simTime: 0, selfId: 'g1', pose: { pos: [0, 0, 0], dir: [0, 0, 1] }, selection: [] });
      expect(await f.applier.ingest(env)).toBe(false);
      expect(onPresence).not.toHaveBeenCalled();
      // The rejected peer_state consumed no host sequence: the next host message is accepted.
      expect(await deliverMu(await sender.presence(structuredClone(ROSTER) as never), f.applier)).toEqual([true]);
      expect(onPresence).toHaveBeenCalledTimes(1);
    } finally { f.dispose(); }
  });
});
