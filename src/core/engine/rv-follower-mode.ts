// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalStore } from './rv-signal-store';
import type { RVDrive } from './rv-drive';
import type { RVTransportManager } from './rv-transport-manager';
import { setRemoteOwnershipActive } from './rv-slot-authority';
import { followerWriteGate } from './rv-follower-flag';

export { MULTIUSER_WRITER_ID, FOLLOWER_MODE, FOLLOWER_MODE_REASON, FollowerModeError, isFollowerModeActive } from './rv-follower-flag';

export interface FollowerModeHost {
  readonly signalStore: SignalStore | null;
  readonly drives: readonly RVDrive[];
  readonly transportManager: RVTransportManager | null;
}

/** Session authority only: no model identity, transport or scene construction. */
export class FollowerMode {
  private _active = false;
  private restoreHooks = new Set<() => void>();

  constructor(private readonly host: FollowerModeHost) {}
  get active(): boolean { return this._active; }

  /** The applier registers model cleanup here; unregister on applier disposal. */
  registerRestoreHook(fn: () => void): () => void {
    this.restoreHooks.add(fn);
    return () => { this.restoreHooks.delete(fn); };
  }

  enter(): void {
    this._active = true;
    this.reassert();
  }

  /** Reassert session authority whenever model services or nodes are added. */
  reassert(): void {
    if (!this._active) return;
    setRemoteOwnershipActive(true);
    this.host.signalStore?.setWriteGate(followerWriteGate);
    for (const drive of this.host.drives) {
      if (drive.isOwner) {
        drive.isOwner = false;
        drive.onOwnershipChanged(false);
      }
    }
    const tm = this.host.transportManager;
    if (tm) {
      tm.stopperPushEnabled = false;
      tm.preplacedActivationBlocked = true;
      for (const owner of [...tm.sources, ...tm.sinks, ...tm.zones]) owner.isOwner = false;
    }
  }

  /** Before clearModel destroys services, release the applier's model references. */
  clearModel(): void {
    if (!this._active) return;
    for (const fn of [...this.restoreHooks]) {
      try { fn(); } catch (error) { console.error('[FollowerMode] Restore hook failed:', error); }
    }
    // The session survives clearModel, including resetSlotAuthority().
    setRemoteOwnershipActive(true);
  }

  dispose(): void {
    this.clearModel();
    this.restoreHooks.clear();
  }
}
