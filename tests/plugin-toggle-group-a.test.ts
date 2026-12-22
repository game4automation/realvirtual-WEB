// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-435 T6 — Group A: plugins where the `onModelCleared` fallback would be
 * actively HARMFUL. The point of each test is the thing that must NOT happen.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAYOUT_EDIT_PAUSE_REASON } from '../src/core/engine/rv-constants';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner/index';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { MultiuserPlugin } from '../src/plugins/multiuser-plugin';
import { followerFixture } from './helpers/follower-fixture';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';

beforeEach(() => {
  resetModeStorage();
});

afterEach(() => { _resetFollowerBootForTests(null); resetSlotAuthority(); });

describe('Group A — multiuser', () => {
  it('deactivation drops an unconfirmed request and retains follower authority', () => {
    _resetFollowerBootForTests(true);
    const f = followerFixture();
    const plugin = new MultiuserPlugin();
    plugin.init({} as RVViewer, { followerMode: f.mode, whenSceneReady: async () => {}, emit: vi.fn() } as unknown as PluginContext);
    try {
      plugin.joinSession('wss://foreign.example/relay', 'Ada');
      expect(plugin.snapshot.pendingConfirmation?.kind).toBe('foreign-relay');
      plugin.onDeactivate();
      expect(f.mode.active).toBe(false);
      expect(plugin.snapshot.pendingConfirmation).toBeNull();
      plugin.joinSession('wss://foreign.example/relay', 'Ada', undefined, 'follower', '', { sessionKey: new Uint8Array(32) });
      plugin.confirmPendingJoin();
      expect(f.mode.active).toBe(true);
      plugin.onDeactivate();
      expect(f.mode.active).toBe(true);
      expect(f.drive.isOwner).toBe(false);
    } finally { plugin.dispose(); f.mode.dispose(); }
  });
  it('switching the plugin off and on opens no connection and does not throw', () => {
    const plugin = new MultiuserPlugin();
    expect(() => { plugin.onDeactivate(); plugin.onActivate(); plugin.onDeactivate(); }).not.toThrow();
    expect(plugin.isConnected).toBe(false);
  });
});

describe('Group A — layout-planner', () => {
  it('releases the edit pause reason it may be holding mid-gesture', () => {
    const plugin = new LayoutPlannerPlugin();
    const internals = plugin as unknown as { _editPauseDepth: number };
    // Simulate a toggle in the middle of a drag: the refcount is up and
    // nothing else would ever bring it back down.
    internals._editPauseDepth = 2;

    const setSimulationPaused = vi.fn();
    const viewer = {
      setSimulationPaused,
      leftPanelManager: { isOpen: () => false, close: vi.fn() },
    } as never;

    plugin.onDeactivate(viewer);

    expect(setSimulationPaused).toHaveBeenCalledWith(LAYOUT_EDIT_PAUSE_REASON, false);
    expect(internals._editPauseDepth).toBe(0);
  });
});

describe('Group A — connect', () => {
  it('detaches the live stream without touching the model bookkeeping', async () => {
    const { viewer, modes } = createCoreViewer();
    const detach = vi.fn();
    const attach = vi.fn();
    // A stand-in with the same hook shape — the real plugin pulls in the whole
    // CONNECT stack, which this contract test does not need.
    viewer.use({
      id: 'connect',
      onModelLoaded: attach,
      onModelCleared: detach,
      onDeactivate: detach,
      onActivate: attach,
    });
    modes.setMode('hmi');

    viewer.setPluginUserEnabled('connect', false);
    expect(detach).toHaveBeenCalledOnce();
    viewer.setPluginUserEnabled('connect', true);
    expect(attach).toHaveBeenCalledOnce();
  });
});
