// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority as resetFollowerAuthority } from '../src/core/engine/rv-slot-authority';
import { createLoopbackPair } from '../src/core/multiuser/rv-mu-transport';
import { isFollowerModeActive } from '../src/core/engine/rv-follower-flag';
import { muSessionHost } from './helpers/mu-session-host';

beforeEach(() => {
  vi.stubGlobal('window', { location: new URL('http://localhost/?muRole=follower') });
  _resetFollowerBootForTests(true); setFollowerNavigator(() => {});
});
afterEach(() => { _resetFollowerBootForTests(null); setFollowerNavigator(); resetFollowerAuthority(); vi.unstubAllGlobals(); });

describe('MultiuserPlugin on-demand follower service', () => {
  it('preserves early cleanup hooks and establishes full authority before transport creation', async () => {
    const f = muSessionHost(false), restore = vi.fn();
    const [client, relay] = createLoopbackPair();
    f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
    const local = f.store.createWriter('component:lazy-probe', 'component');
    const remote = f.store.createWriter('replication:multiuser', 'remote');
    const offRestore = f.mode.registerRestoreHook(restore);
    f.drive.positionOverwrite = true;
    f.tm.stopperPushEnabled = false;
    const factory = vi.fn(() => {
      expect(f.mode.active).toBe(true);
      expect(isFollowerModeActive()).toBe(true);
      expect(f.drive.isOwner).toBe(false);
      local.set('Run', false);
      expect(f.store.get('Run')).toBe(true);
      return client;
    });
    f.plugin.transportFactory = factory;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(f.mode.active).toBe(true);
      f.plugin.init(f.viewer, f.context);
      await relay.open();
      f.plugin.joinSession('', 'Follower', undefined, 'follower', 'room', {
        transport: 'same-machine', sessionKey: new Uint8Array(32),
      });
      expect(f.mode.active).toBe(true);
      expect(f.drive.isOwner).toBe(false);
      local.set('Run', true);
      expect(f.store.get('Run')).toBe(false);
      remote.set('Run', true);
      await vi.waitFor(() => expect(f.plugin.isConnected).toBe(true));
      expect(factory).toHaveBeenCalledTimes(1);
      f.plugin.leaveSession();
      expect(client.state).toBe('closed');
      expect(restore).not.toHaveBeenCalled();
      f.mode.clearModel();
      expect(restore).toHaveBeenCalledTimes(1);
      expect(f.mode.active).toBe(true);
      expect(f.drive.isOwner).toBe(false);
      expect(f.drive.positionOverwrite).toBe(true);
      expect(f.tm.stopperPushEnabled).toBe(false);
      local.set('Run', false);
      expect(f.store.get('Run')).toBe(true);
    } finally { offRestore(); f.dispose(); relay.close(); warn.mockRestore(); }
  });

  it('removes an early cleanup hook and retains boot authority on disposal', async () => {
    const f = muSessionHost(false), restore = vi.fn();
    const [client, relay] = createLoopbackPair();
    const offRestore = f.mode.registerRestoreHook(restore);
    offRestore();
    f.plugin.transportFactory = () => client;
    try {
      f.plugin.init(f.viewer, f.context);
      await relay.open();
      f.plugin.joinSession('', 'Follower', undefined, 'follower', 'room', {
        transport: 'same-machine', sessionKey: new Uint8Array(32),
      });
      await vi.waitFor(() => expect(f.plugin.isConnected).toBe(true));
      f.mode.dispose();
      expect(f.mode.active).toBe(true);
      expect(isFollowerModeActive()).toBe(true);
      expect(f.drive.isOwner).toBe(false);
      expect(restore).not.toHaveBeenCalled();
    } finally { f.dispose(); relay.close(); }
  });
});
