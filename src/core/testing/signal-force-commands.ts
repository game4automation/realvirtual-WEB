// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandContext, CommandImpl } from '../hmi/rv-command-registry';
import type { SignalStore } from '../engine/rv-signal-store';
import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { getViewLockPolicy } from '../rv-view-lock-policy';
import { testFaultTable } from './test-fault-state';
import { testScopeOf, type TestScope } from './rv-test-scope';

interface ScopeArgs { scope?: string }
interface NameArgs extends ScopeArgs { name: string }
interface ForceArgs extends NameArgs { value: SignalValue; plcType?: string }
type Previous = { forced: true; value: SignalValue } | { forced: false; regular: SignalValue | undefined };
interface Entry {
  value: SignalValue;
  revision: number;
  previous: Previous;
  settled: boolean;
  owned: boolean;
  stillMine: () => boolean;
  revert: () => void;
}
const entries = new WeakMap<TestScope, { token: string; signals: Map<string, Entry> }>();

function scopedEntries(scope: TestScope, token: string): Map<string, Entry> {
  let state = entries.get(scope);
  if (!state || state.token !== token) {
    state = { token, signals: new Map() };
    entries.set(scope, state);
  }
  return state.signals;
}

function guard(ctx: CommandContext, args: ScopeArgs | undefined, name?: string): string | null {
  if (!ctx.viewer) return 'No viewer.';
  const store = ctx.viewer.signalStore;
  if (!store) return 'No signal store.';
  if (getViewLockPolicy().disableForce) return 'Signal forcing is disabled by View-Lock.';
  if (args?.scope !== undefined) {
    const scope = testScopeOf(ctx.viewer);
    if (typeof args.scope !== 'string' || !scope.owns(args.scope)) return 'scope token does not belong to the open test scope';
    if (scope.isClosing) return 'The test scope is closing.';
  }
  // CONNECT can publish the declaration before the first sample.
  if (name !== undefined && (typeof name !== 'string' || (
    store.get(name) === undefined && store.getType(name) === undefined
    && store.getPath(name) === undefined && store.getSignalMeta(name) === undefined
  ))) return 'Unknown signal.';
  return null;
}

function previousState(store: SignalStore, name: string): Previous {
  return store.isForced(name)
    ? { forced: true, value: store.getForcedValue(name)! }
    : { forced: false, regular: store.getRaw(name) ?? store.get(name) };
}

function newEntry(store: SignalStore, name: string, previous: Previous): Entry {
  const entry: Entry = {
    previous, value: store.getForcedValue(name)!, revision: store.forceRevision(name), settled: false, owned: false,
    stillMine: () => entry.settled || (entry.owned && store.forceRevision(name) === entry.revision),
    revert: () => {
      if (entry.settled) return;
      const revision = store.forceRevision(name);
      const changed = () => { throw new Error('changed by another writer during release'); };
      if (entry.previous.forced) {
        store.forceSignal(name, entry.previous.value);
        if (store.forceRevision(name) !== revision + 1) changed();
      }
      else {
        store.unforce(name);
        if (store.forceRevision(name) !== revision + 1) changed();
        // Plain unforce emits no value edge to the interface. Re-transmit the regular
        // value remembered before the first scoped force using the existing force
        // writer, then remove the temporary pin. Known limit: the store keeps no
        // copy of simulation writes dropped during a force. A scenario overlay
        // already restores its own effective value and must remain authoritative.
        if (entry.previous.regular !== undefined && !store.isScenarioFaulted(name) && store.get(name) === entry.value
          && store.get(name) !== entry.previous.regular) {
          store.forceSignal(name, entry.previous.regular);
          if (store.forceRevision(name) !== revision + 2) changed();
          store.unforce(name);
          if (store.forceRevision(name) !== revision + 3) changed();
        }
      }
      entry.settled = true;
    },
  };
  return entry;
}

// A chip can supply a missing declaration, but never override a registered
// type. Keep a live reading authoritative except for Bool encoded as 0/1.
function expectedValueKind(store: SignalStore, { name, value, plcType }: ForceArgs): 'boolean' | 'string' | 'number' {
  const reading = store.get(name);
  const type = store.getType(name) || (reading === undefined ? plcType : undefined);
  if (type) {
    if (/bool/i.test(type)) return 'boolean';
    return /text|string/i.test(type) ? 'string' : 'number';
  }
  if ((reading === 0 || reading === 1) && plcType && /bool/i.test(plcType)) return 'boolean';
  const current = reading ?? value;
  if (typeof current === 'boolean') return 'boolean';
  if (typeof current === 'string') return 'string';
  return 'number';
}

/**
 * The value a force writes: a Bool signal also takes the strings "true" / "false" (any case),
 * the form an agent's JSON often carries. Nothing else is converted.
 */
function forceValueOf(kind: 'boolean' | 'string' | 'number', value: SignalValue): SignalValue {
  if (kind !== 'boolean' || typeof value !== 'string') return value;
  const text = value.trim().toLowerCase();
  return text === 'true' ? true : text === 'false' ? false : value;
}

const EXPECTED_TEXT = { boolean: 'a boolean (true or false)', string: 'a string', number: 'a finite number' } as const;

// Force a signal; scope books the change into the open test scope.
export const signalForce: CommandImpl<ForceArgs, unknown> = {
  enabled: (ctx, args) => {
    const reason = guard(ctx, args, args?.name ?? '');
    if (reason) return { reason };
    const store = ctx.viewer.signalStore!;
    if (testFaultTable(store).has(args.name)) return { reason: 'signal already carries a test fault' };
    if (args.scope !== undefined) {
      const entry = scopedEntries(testScopeOf(ctx.viewer), args.scope).get(args.name);
      if (entry && !entry.settled && !entry.stillMine()) return { reason: 'changed by another writer' };
    }
    const type = store.getType(args.name) ?? '';
    const kind = expectedValueKind(store, args);
    const value = forceValueOf(kind, args.value);
    return typeof value === kind && (kind !== 'number' || Number.isFinite(value))
      ? true
      : { reason: `Wrong value type for signal "${args.name}"${type ? ` (${type})` : ''}: expected ${EXPECTED_TEXT[kind]}, got ${JSON.stringify(args.value) ?? typeof args.value}.` };
  },
  run: (ctx, args) => {
    const refusal = signalForce.enabled(ctx, args);
    if (refusal !== true) return refusal;
    const store = ctx.viewer.signalStore!;
    const value = forceValueOf(expectedValueKind(store, args), args.value);
    const revision = store.forceRevision(args.name);
    const previous = previousState(store, args.name);
    let booked = false;
    let entry: Entry | undefined;
    let remembered: Pick<Entry, 'previous' | 'settled' | 'owned'> | undefined;
    if (args.scope !== undefined) {
      const scope = testScopeOf(ctx.viewer);
      const signals = scopedEntries(scope, args.scope);
      entry = signals.get(args.name);
      if (entry) {
        remembered = { previous: entry.previous, settled: entry.settled, owned: entry.owned };
        if (entry.settled) entry.previous = previous;
        entry.settled = false;
        entry.owned = false;
        booked = true;
      } else {
        entry = newEntry(store, args.name, previous);
        try {
          booked = scope.book(args.scope, {
            description: `signal.force ${args.name}`, stillMine: entry.stillMine,
            revert: entry.revert,
            // On pagehide only the store is reverted; delivery to the controller depends
            // on the next outgoing tick, which a closing tab may not run (decision E7p limit).
            revertSync: entry.revert,
          });
        } catch {
          return { reason: 'test scope is closing' };
        }
        if (!booked) return { reason: 'test scope is closing' };
        signals.set(args.name, entry);
      }
    }
    store.forceSignal(args.name, value);
    if (entry) {
      if (store.forceRevision(args.name) === revision + 1) {
        entry.value = store.getForcedValue(args.name)!;
        entry.revision = revision + 1;
        entry.owned = true;
      } else if (store.forceRevision(args.name) === revision) {
        if (remembered) Object.assign(entry, remembered);
        else entry.settled = true;
      }
    }
    return { name: args.name, value: store.getForcedValue(args.name), forced: true, booked };
  },
};

// Release a signal force; scope books the change into the open test scope.
export const signalUnforce: CommandImpl<NameArgs, unknown> = {
  enabled: (ctx, args) => {
    const reason = guard(ctx, args, args?.name ?? '');
    if (reason) return { reason };
    if (args.scope !== undefined) {
      const entry = scopedEntries(testScopeOf(ctx.viewer), args.scope).get(args.name);
      if (entry && !entry.stillMine()) return { reason: 'changed by another writer' };
      if (ctx.viewer.signalStore!.isForced(args.name) && (!entry || entry.settled)) return { reason: 'signal is forced by another writer' };
    }
    return true;
  },
  run: (ctx, args) => {
    const refusal = signalUnforce.enabled(ctx, args);
    if (refusal !== true) return refusal;
    const store = ctx.viewer.signalStore!;
    const released = store.isForced(args.name);
    const entry = args.scope === undefined ? undefined : scopedEntries(testScopeOf(ctx.viewer), args.scope).get(args.name);
    if (entry && !entry.settled) entry.revert();
    else if (args.scope === undefined) store.unforce(args.name);
    return { name: args.name, released, booked: !!entry };
  },
};

// Release all forces; scope books into the open test scope and limits release to its forces.
export const signalUnforceAll: CommandImpl<ScopeArgs, unknown> = {
  enabled: (ctx, args) => { const reason = guard(ctx, args); return reason ? { reason } : true; },
  run: (ctx, args) => {
    const refusal = signalUnforceAll.enabled(ctx, args);
    if (refusal !== true) return refusal;
    const store = ctx.viewer.signalStore!;
    const released: string[] = [];
    const skipped: { name: string; reason: string }[] = [];
    if (args?.scope === undefined) {
      released.push(...store.getForced().keys());
      store.unforceAll();
    } else {
      for (const [name, entry] of scopedEntries(testScopeOf(ctx.viewer), args.scope)) {
        if (entry.settled) continue;
        if (!entry.stillMine()) skipped.push({ name, reason: 'changed by another writer' });
        else { entry.revert(); released.push(name); }
      }
    }
    return { released, skipped, booked: args?.scope !== undefined };
  },
};
