// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SignalWriterKind } from './rv-signal-store';

export type WriteAttemptObserver = (signal: string, writerId: string, writerKind: SignalWriterKind) => void;

export class WriteAttemptTracker {
  /** At most one observer; reports entry before value, force or gate checks. */
  observer: WriteAttemptObserver | null = null;
  private writeAttemptDepth = 0;
  begin(): void { this.writeAttemptDepth++; }
  end(): void { this.writeAttemptDepth--; }
  report(signal: string, writerId: string, writerKind: SignalWriterKind): void {
    if (this.observer !== null && this.writeAttemptDepth === 1) this.observer(signal, writerId, writerKind);
  }
}
