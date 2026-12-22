// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, it } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority as resetFollowerAuthority } from '../src/core/engine/rv-slot-authority';
import { muSessionHost } from './helpers/mu-session-host';
import { exerciseSessionReplay } from './helpers/mu-session-replay';

beforeEach(() => { _resetFollowerBootForTests(true); setFollowerNavigator(() => {}); });
afterEach(() => { _resetFollowerBootForTests(null); setFollowerNavigator(); resetFollowerAuthority(); });

describe('signals 7: two production follower sessions', () => {
  it('joins, resyncs on recovery and replays each epoch exactly once', async () => {
    const a = muSessionHost(), b = muSessionHost();
    try {
      await exerciseSessionReplay(
        { ...a, reapply: a.host.signalReapply, driveAddress: '#drive', position: () => a.drive.currentPosition },
        { ...b, reapply: b.host.signalReapply, driveAddress: '#drive', position: () => b.drive.currentPosition },
      );
    } finally { a.dispose(); b.dispose(); }
  });
});
