// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { FollowerMode } from '../../src/core/engine/rv-follower-mode';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { SignalStore } from '../../src/core/engine/rv-signal-store';

export function followerFixture() {
  const store = new SignalStore();
  store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
  const drive = new RVDrive(new Object3D());
  const host = {
    signalStore: store,
    drives: [drive],
    transportManager: new RVTransportManager(),
  };
  return { host, store, drive, mode: new FollowerMode(host) };
}
