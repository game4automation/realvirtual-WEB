// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { randomUuid } from '../engine/rv-random-uuid';

export type TestScopeToken = string;

/** One booked change; ownership includes both owner and revision. */
export interface ScopeBooking {
  readonly description: string;
  /** Regular end: may be async; awaited serially, in reverse order. */
  readonly revert: () => void | Promise<void>;
  /** pagehide only: best-effort SYNCHRONOUS path. Absent = cannot be reverted on pagehide. */
  readonly revertSync?: () => void;
  readonly stillMine: () => boolean;
}

export type TestScopeEndReason = 'end' | 'error' | 'model-cleared' | 'pagehide';
export interface TestScopeLeftover { readonly description: string; readonly reason: string; }
export interface TestScopeEndResult {
  readonly name: string;
  readonly reason: TestScopeEndReason;
  /** Descriptions in reverse booking order. */
  readonly reverted: readonly string[];
  readonly leftovers: readonly TestScopeLeftover[];
}

export class TestScopeError extends Error {
  constructor(readonly code: 'scope-open' | 'no-scope' | 'bad-token' | 'secure-random-unavailable', message: string) {
    super(message);
    this.name = 'TestScopeError';
  }
}

export interface TestScopeViewerLike {
  on?(event: string, cb: (...a: unknown[]) => void): (() => void) | void;
}

function freshToken(): TestScopeToken {
  if (!(typeof globalThis.crypto?.randomUUID === 'function' || typeof globalThis.crypto?.getRandomValues === 'function')) {
    throw new TestScopeError('secure-random-unavailable', 'No secure random source is available for a test scope token.');
  }
  return randomUuid();
}

/** One transient scope per viewer; never a document undo stack. */
export class TestScope {
  private active: { token: TestScopeToken; name: string; bookings: ScopeBooking[]; offs: (() => void)[] } | null = null;

  private closing = false;
  private lastResult: TestScopeEndResult | null = null;

  /** Retained across reads until the next successful begin. */
  get lastEnd(): TestScopeEndResult | null { return this.lastResult; }
  get isClosing(): boolean { return this.closing; }

  constructor(private readonly viewer?: TestScopeViewerLike) {}

  get isOpen(): boolean { return this.active !== null; }
  get name(): string | null { return this.active?.name ?? null; }

  begin(name: string): TestScopeToken {
    if (this.closing) throw new TestScopeError('scope-open', 'The previous test scope is still closing.');
    if (this.active) throw new TestScopeError('scope-open', 'Another run is active.');
    const active = { token: freshToken(), name, bookings: [] as ScopeBooking[], offs: [] as (() => void)[] };
    this.lastResult = null;
    this.active = active;
    const off = this.viewer?.on?.('model-cleared', () => { void this.abort('model-cleared'); });
    if (typeof off === 'function') active.offs.push(off);
    if (typeof globalThis.addEventListener === 'function') {
      const pagehide = () => { this.abortSync('pagehide'); };
      globalThis.addEventListener('pagehide', pagehide);
      active.offs.push(() => globalThis.removeEventListener?.('pagehide', pagehide));
    }
    return active.token;
  }

  book(scope: TestScopeToken | undefined, booking: ScopeBooking): boolean {
    if (scope === undefined || this.closing) return false;
    this.requireToken(scope).bookings.push(booking);
    return true;
  }

  owns(scope: TestScopeToken | undefined): boolean {
    return scope !== undefined && this.active !== null && this.active.token === scope;
  }

  async end(scope: TestScopeToken): Promise<TestScopeEndResult> {
    // Reentrant cleanup must not throw into, or wait for, its own rollback.
    if (this.closing) return { name: this.name ?? '', reason: 'end', reverted: [], leftovers: [] };
    this.requireToken(scope);
    return (await this.finish('end'))!;
  }

  async abort(reason: 'error' | 'model-cleared'): Promise<TestScopeEndResult | null> {
    return this.finish(reason);
  }

  abortSync(reason: 'pagehide'): TestScopeEndResult | null {
    const active = this.takeActive();
    if (!active) return null;
    const reverted: string[] = [];
    const leftovers: TestScopeLeftover[] = [];
    for (const booking of active.bookings.reverse()) {
      try {
        if (!booking.stillMine() || !booking.revertSync) {
          leftovers.push({ description: booking.description, reason: 'not reverted on pagehide' });
          continue;
        }
        booking.revertSync();
        reverted.push(booking.description);
      } catch {
        leftovers.push({ description: booking.description, reason: 'not reverted on pagehide' });
      }
    }
    return this.complete({ name: active.name, reason, reverted, leftovers });
  }

  private requireToken(scope: TestScopeToken) {
    if (!this.active) throw new TestScopeError('no-scope', 'No test scope is open.');
    if (this.active.token !== scope) throw new TestScopeError('bad-token', 'The token does not own the open test scope.');
    return this.active;
  }

  private takeActive() {
    const active = this.active;
    if (!active || this.closing) return null;
    this.closing = true;
    this.active = null;
    for (const off of active.offs.splice(0)) {
      try { off(); } catch { /* A released listener must not prevent rollback. */ }
    }
    return active;
  }

  private complete(result: TestScopeEndResult): TestScopeEndResult {
    this.lastResult = result;
    this.closing = false;
    return result;
  }

  private async finish(reason: TestScopeEndReason): Promise<TestScopeEndResult | null> {
    const active = this.takeActive();
    if (!active) return null;
    const reverted: string[] = [];
    const leftovers: TestScopeLeftover[] = [];
    for (const booking of active.bookings.reverse()) {
      try {
        if (!booking.stillMine()) {
          leftovers.push({ description: booking.description, reason: 'changed by another writer' });
          continue;
        }
        await booking.revert();
        reverted.push(booking.description);
      } catch (error) {
        let message = 'Unknown error';
        try { message = error instanceof Error ? error.message : String(error); } catch { /* Unprintable thrown value. */ }
        leftovers.push({ description: booking.description, reason: `revert failed: ${message}` });
      }
    }
    return this.complete({ name: active.name, reason, reverted, leftovers });
  }
}

const scopes = new WeakMap<object, TestScope>();
export function testScopeOf(viewer: TestScopeViewerLike): TestScope {
  let scope = scopes.get(viewer);
  if (!scope) {
    scope = new TestScope(viewer);
    scopes.set(viewer, scope);
  }
  return scope;
}
