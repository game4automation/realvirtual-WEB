// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** A host never waits for another tab to leave: there is no leader takeover. */
export class MuLeaderLock {
  private releaseHeld: (() => void) | undefined;
  private pending = false;
  private disposed = false;
  private readonly pagehide = () => this.dispose();
  readonly supported: boolean;
  held = false;

  constructor(
    private readonly locks: Pick<LockManager, 'request'> | null | undefined = globalThis.navigator?.locks,
    private readonly page: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined = typeof window === 'undefined' ? undefined : window,
  ) {
    this.supported = !!locks;
    page?.addEventListener('pagehide', this.pagehide);
  }

  async acquire(docKey: string): Promise<boolean> {
    if (!docKey) throw new Error('A stable document key is required');
    if (this.disposed || this.pending || this.held || !this.locks) return false;
    this.pending = true;
    return new Promise<boolean>(resolve => {
      // ifAvailable prevents a second host silently becoming leader later.
      void this.locks!.request(`rv-sim-leader/${docKey}`, { mode: 'exclusive', ifAvailable: true }, async lock => {
        this.pending = false;
        if (!lock || this.disposed) { resolve(false); return; }
        this.held = true;
        await new Promise<void>(release => {
          this.releaseHeld = release;
          resolve(true);
        });
        this.held = false;
      }).catch(() => { this.pending = false; resolve(false); });
    });
  }

  /** Missing Web Locks fails closed, with supported=false for a useful UI message.
   * A process-local or storage lease cannot guarantee one host across tabs. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.page?.removeEventListener('pagehide', this.pagehide);
    this.pending = false;
    this.releaseHeld?.(); this.releaseHeld = undefined;
    this.held = false;
  }
}
