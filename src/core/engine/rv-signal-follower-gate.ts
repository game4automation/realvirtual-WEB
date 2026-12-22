// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SignalWriter } from './rv-signal-store';
import type { SignalValue } from '../../interfaces/base-industrial-interface';

export class SignalFollowerGate {
  protected readonly writeObservers = new Set<(batch: ReadonlyMap<string, SignalValue>) => void>();
  protected readonly valuesRestoredListeners = new Set<() => void>();

  observeWrites(cb: (batch: ReadonlyMap<string, SignalValue>) => void): () => void {
    this.writeObservers.add(cb);
    return () => { this.writeObservers.delete(cb); };
  }

  onValuesRestored(cb: () => void): () => void {
    this.valuesRestoredListeners.add(cb);
    return () => { this.valuesRestoredListeners.delete(cb); };
  }

  protected writeGate: ((writer: Pick<SignalWriter, 'writerId' | 'writerKind'>) => boolean) | null = null;
  private readonly rejectedWriters = new Set<string>();

  rejectedWriterIds(): string[] { return [...this.rejectedWriters].sort(); }

  /** Nesting depth of the open init-default windows. A counter, so nested / overlapping windows are safe. */
  private initDefaultDepth = 0;
  private initDefaultDrops = 0;
  private readonly initDefaultWriters = new Set<string>();
  /**
   * Component-init window of a gated (follower) boot, SYNCHRONOUS by construction: `fn` runs inside
   * try/finally, so the window can never stay open, and no tick, timer or microtask can run inside it.
   * A component's initial default write inside it is dropped and COUNTED, silently. Anything refused
   * outside a window stays rejected and logged. An async `fn` is closed when it returns its promise.
   */
  runInitDefaults<T>(fn: () => T): T {
    this.initDefaultDepth++;
    try { return fn(); } finally { this.initDefaultDepth--; }
  }
  /** True while a synchronous init-default window is open (test and diagnostics only). */
  initDefaultWindowOpen(): boolean { return this.initDefaultDepth > 0; }
  /** Writes the gate dropped during the init window (follower boot). */
  initDefaultWriteCount(): number { return this.initDefaultDrops; }
  /** Writer ids behind {@link initDefaultWriteCount}, sorted. */
  initDefaultWriterIds(): string[] { return [...this.initDefaultWriters].sort(); }

  /** Session gate, independent of the slot-authority shadow/enforce policy. */
  setWriteGate(gate: ((writer: Pick<SignalWriter, 'writerId' | 'writerKind'>) => boolean) | null): void {
    if (this.writeGate !== gate) this.rejectedWriters.clear();
    this.writeGate = gate;
  }

  /** Binding command sinks do not pass through set/setMany. */
  isWriteAllowed(writer: Pick<SignalWriter, 'writerId' | 'writerKind'>): boolean {
    return this.writeGate?.(writer) ?? true;
  }

  protected acceptWrite(writer: Pick<SignalWriter, 'writerId' | 'writerKind'>): boolean {
    if (this.isWriteAllowed(writer)) return true;
    if (this.initDefaultDepth > 0) { this.initDefaultDrops++; this.initDefaultWriters.add(writer.writerId); return false; }
    if (!this.rejectedWriters.has(writer.writerId)) {
      this.rejectedWriters.add(writer.writerId);
      console.warn(`[SignalStore] Write rejected by session gate: ${writer.writerId}`);
    }
    return false;
  }
}
