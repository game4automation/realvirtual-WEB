// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2706 F2 — the owner of a command registration and its release.
 *
 * `register(desc, { owner })` records who registered an id; `releaseOwner(owner, { park })`
 * removes that owner's live entries. Parking (user deactivation, D8) keeps the place of each
 * id in list(), so the next registration of the id takes it back; the final release
 * (removePlugin, dispose at viewer end, D10) also drops the parked places of that owner.
 * Ownerless registrations and their disposers behave exactly as before (D8, F4); a
 * re-registration by another owner takes the entry over, and the old owner's release
 * leaves it alone (D7).
 */

import { describe, expect, it } from 'vitest';
import { CommandRegistry, type CommandDescriptor } from '../src/core/hmi/rv-command-registry';

function descriptor(id: string, label = id): CommandDescriptor {
  return {
    id, label, readOnly: true, scope: 'none', available: true, unavailableReason: '', argsSchema: {},
    impl: () => Promise.resolve(null),
  } as unknown as CommandDescriptor;
}

const ids = (registry: CommandRegistry): string[] => registry.list().map((d) => d.id);
/** Places the registry keeps for list() order (live and parked); white-box for the D10 bound. */
const places = (registry: CommandRegistry): number => (registry as unknown as { _places: Map<string, unknown> })._places.size;

describe('ownerless registrations keep today\'s behaviour (D8, F4)', () => {
  it('[b,a] regression: register(a), register(b), dispose(a), register(a) lists [b, a]', () => {
    const registry = new CommandRegistry();
    const disposeA = registry.register(descriptor('a'));
    registry.register(descriptor('b'));
    disposeA();
    registry.register(descriptor('a'));
    expect(ids(registry)).toEqual(['b', 'a']);
  });

  it('a re-registration keeps the first place and wins the content (D1)', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a'));
    registry.register(descriptor('b'));
    registry.register(descriptor('a', 'a2'));
    expect(ids(registry)).toEqual(['a', 'b']);
    expect(registry.get('a')?.label).toBe('a2');
  });

  it('releaseOwner never touches ownerless entries', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('core'));
    registry.register(descriptor('mine'), { owner: 'p' });
    expect(registry.releaseOwner('p')).toBe(1);
    expect(ids(registry)).toEqual(['core']);
    expect(registry.releaseOwner('p')).toBe(0);
  });
});

describe('owner and releaseOwner (F2)', () => {
  it('releases only the entries of the given owner and counts them', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a1'), { owner: 'A' });
    registry.register(descriptor('b1'), { owner: 'B' });
    registry.register(descriptor('a2'), { owner: 'A' });
    expect(registry.releaseOwner('A')).toBe(2);
    expect(ids(registry)).toEqual(['b1']);
    expect(registry.get('a1')).toBeUndefined();
  });

  it('the disposer of an owned registration deletes like the ownerless one', () => {
    const registry = new CommandRegistry();
    const disposeA = registry.register(descriptor('a'), { owner: 'p' });
    registry.register(descriptor('b'));
    disposeA();
    registry.register(descriptor('a'), { owner: 'p' });
    expect(ids(registry)).toEqual(['b', 'a']);
  });

  it('D7: a re-registration by another owner takes over; the old owner\'s release leaves it', () => {
    const registry = new CommandRegistry();
    const disposeA = registry.register(descriptor('x', 'by-A'), { owner: 'A' });
    registry.register(descriptor('y'));
    registry.register(descriptor('x', 'by-B'), { owner: 'B' });
    expect(registry.releaseOwner('A')).toBe(0);
    expect(registry.releaseOwner('A', { park: true })).toBe(0);
    disposeA();
    expect(registry.get('x')?.label).toBe('by-B');
    expect(ids(registry)).toEqual(['x', 'y']);
    expect(registry.releaseOwner('B')).toBe(1);
    expect(ids(registry)).toEqual(['y']);
  });

  it('notifies subscribers when an owner is released', async () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a'), { owner: 'p' });
    const before = registry.getSnapshot();
    let told = 0;
    registry.subscribe(() => { told++; });
    registry.releaseOwner('p', { park: true });
    expect(registry.getSnapshot()).toBeGreaterThan(before);
    await new Promise((r) => { setTimeout(r, 0); });
    expect(told).toBeGreaterThan(0);
  });
});

describe('parking on user deactivation (D8)', () => {
  it('off/on: a parked id returns to its own place', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a'), { owner: 'p' });
    registry.register(descriptor('b'));
    registry.register(descriptor('c'), { owner: 'q' });
    expect(registry.releaseOwner('p', { park: true })).toBe(1);
    expect(ids(registry)).toEqual(['b', 'c']);
    expect(registry.get('a')).toBeUndefined();
    registry.register(descriptor('a'), { owner: 'p' });
    expect(ids(registry)).toEqual(['a', 'b', 'c']);
  });

  it('a parked place is taken by any registration of the id; the parking owner\'s release then leaves it', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a', 'by-p'), { owner: 'p' });
    registry.register(descriptor('b'));
    registry.releaseOwner('p', { park: true });
    registry.register(descriptor('a', 'core'));
    expect(ids(registry)).toEqual(['a', 'b']);
    expect(registry.releaseOwner('p')).toBe(0);
    expect(ids(registry)).toEqual(['a', 'b']);
    expect(registry.get('a')?.label).toBe('core');
  });

  it('a stale disposer of a parked registration drops only its own parked place', () => {
    const registry = new CommandRegistry();
    const disposeOld = registry.register(descriptor('a'), { owner: 'p' });
    registry.register(descriptor('b'));
    registry.releaseOwner('p', { park: true });
    disposeOld();
    registry.register(descriptor('a'), { owner: 'p' });
    expect(ids(registry)).toEqual(['b', 'a']);
  });

  it('a disposer of an earlier generation leaves the re-registered entry and its place', () => {
    const registry = new CommandRegistry();
    const disposeOld = registry.register(descriptor('a'), { owner: 'p' });
    registry.register(descriptor('b'));
    registry.releaseOwner('p', { park: true });
    registry.register(descriptor('a', 'again'), { owner: 'p' });
    disposeOld();
    expect(ids(registry)).toEqual(['a', 'b']);
    expect(registry.get('a')?.label).toBe('again');
  });
});

describe('decay of parked places (D10)', () => {
  it('the final release drops the parked places: many ids, off/on/remove leave no residue', () => {
    const registry = new CommandRegistry();
    const many = Array.from({ length: 200 }, (_, i) => `p.cmd${i}`);
    registry.register(descriptor('core.first'));
    for (const id of many) registry.register(descriptor(id), { owner: 'p' });
    registry.register(descriptor('core.last'));
    for (let round = 0; round < 3; round++) {
      expect(registry.releaseOwner('p', { park: true })).toBe(200);
      expect(ids(registry)).toEqual(['core.first', 'core.last']);
      expect(places(registry)).toBe(202);
      for (const id of many) registry.register(descriptor(id), { owner: 'p' });
      expect(ids(registry)).toEqual(['core.first', ...many, 'core.last']);
    }
    registry.releaseOwner('p', { park: true });
    expect(registry.releaseOwner('p')).toBe(0);
    expect(places(registry)).toBe(2);
    // A fresh install after removal registers at the end, like any new id.
    registry.register(descriptor(many[0]), { owner: 'p' });
    expect(ids(registry)).toEqual(['core.first', 'core.last', many[0]]);
    expect(registry.releaseOwner('p')).toBe(1);
    expect(places(registry)).toBe(2);
  });

  it('the final release of live entries drops their places as well', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a'), { owner: 'p' });
    registry.register(descriptor('b'));
    expect(registry.releaseOwner('p')).toBe(1);
    expect(places(registry)).toBe(1);
    registry.register(descriptor('a'), { owner: 'p' });
    expect(ids(registry)).toEqual(['b', 'a']);
  });
});
