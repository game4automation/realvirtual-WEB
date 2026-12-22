// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const CONNECTION_CANCELLED = 'Connection cancelled';

/** Ownership and cancellation shared by asynchronous transport setup. */
export class ConnectAttempt {
  private cancelled = false;
  private rejectCancellation!: (error: Error) => void;
  private readonly cancelHandlers = new Set<(error: Error) => void>();
  readonly cancellation: Promise<never>;

  constructor(private readonly isCurrentGeneration: () => boolean) {
    this.cancellation = new Promise<never>((_, reject) => { this.rejectCancellation = reject; });
    void this.cancellation.catch(() => {});
  }

  owns(extra?: () => boolean): boolean {
    return !this.cancelled && this.isCurrentGeneration() && (extra?.() ?? true);
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    const error = new Error(CONNECTION_CANCELLED);
    this.rejectCancellation(error);
    for (const handler of this.cancelHandlers) handler(error);
    this.cancelHandlers.clear();
  }

  /** Keep transport cleanup synchronous when a pending handshake is cancelled. */
  onCancel(handler: (error: Error) => void): void {
    if (this.cancelled) handler(new Error(CONNECTION_CANCELLED));
    else this.cancelHandlers.add(handler);
  }

  race<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, this.cancellation]);
  }

  assertOwned(extra?: () => boolean): void {
    if (!this.owns(extra)) throw new Error(CONNECTION_CANCELLED);
  }

  closeIfStale<T>(resource: T, close: (resource: T) => void, extra?: () => boolean): boolean {
    if (this.owns(extra)) return false;
    close(resource);
    return true;
  }
}
