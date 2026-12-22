// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { FollowerMode, MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-mode';
import { BaseIndustrialInterface } from '../src/interfaces/base-industrial-interface';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { followerFixture } from './helpers/follower-fixture';

class Adapter extends BaseIndustrialInterface {
  readonly id = 'test'; readonly protocolName = 'Test';
  starts = vi.fn(async () => {}); stops = vi.fn();
  protected doConnect = this.starts;
  protected doDisconnect = this.stops;
  protected sendSignals = vi.fn();
  protected async doDiscoverSignals() { return []; }
}
beforeEach(() => { _resetFollowerBootForTests(true); });
const modes: FollowerMode[] = [];
const adapters: Adapter[] = [];
afterEach(() => { for (const a of adapters.splice(0)) a.dispose(); for (const m of modes.splice(0)) m.dispose(); _resetFollowerBootForTests(null); resetSlotAuthority(); vi.restoreAllMocks(); });

describe('Follower without a controller', () => {
  it('keeps replicated signal levels without a controller', () => {
    const { store, mode } = followerFixture(); modes.push(mode);
    mode.enter();
    store.createWriter(MULTIUSER_WRITER_ID, 'remote').set('Run', true);
    expect(store.get('Run')).toBe(true);
    store.createWriter('component:local', 'component').set('Run', false);
    expect(store.get('Run')).toBe(true);
  });

  it('blocks manager and direct adapter startup in a follower boot', async () => {
    const { host, mode } = followerFixture(); modes.push(mode);
    const viewer = Object.assign(new EventEmitter<ViewerEvents>(), host, { followerMode: mode }) as unknown as RVViewer;
    const adapter = new Adapter(); adapters.push(adapter);
    const manager = new InterfaceManager(); manager.init(viewer); manager.register(adapter);
    mode.enter();
    await manager.activate('test', { ...INTERFACE_DEFAULTS });
    await adapter.connect({ ...INTERFACE_DEFAULTS });
    expect(adapter.starts).not.toHaveBeenCalled();
    expect(adapter.isConnected).toBe(false);
    expect(adapter.stops).not.toHaveBeenCalled();
    manager.dispose();
  });
});
