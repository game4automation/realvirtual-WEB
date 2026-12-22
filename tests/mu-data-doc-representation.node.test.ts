// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MUDataStore, type MUDataDocumentChange } from '../src/core/engine/rv-mu-data';
import { clearAllProblems } from '../src/core/hmi/problems-store';

const stores: MUDataStore[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const store of stores.splice(0)) store.clear(); clearAllProblems(); });
function store(): MUDataStore { const result = new MUDataStore(); stores.push(result); return result; }

describe('MU document single representation', () => {
  it('holds only text after snapshot, only value after reading, and tracks writes since snapshot', () => {
    const target = store(); target.initialize(0, { Fields: [] });
    expect(target.inspectForTests(0)?.representation).toBe('value');
    target.set(0, ['a'], { b: [true, null, 1] });
    expect(target.inspectForTests(0)?.dirty).toBe(true);
    const snapshot = target.snapshot();
    expect(snapshot[0].canonical).toBe('{"a":{"b":[true,null,1]}}');
    expect(target.inspectForTests(0)).toMatchObject({ representation: 'text', hasText: true, hasValue: false, dirty: false });
    expect(target.get(0, ['a', 'b', 0])).toBe(true);
    expect(target.inspectForTests(0)).toMatchObject({ representation: 'value', hasText: false, hasValue: true, dirty: false });
    expect(target.set(0, ['a', 'b', 0], true)).toBe(true);
    expect(target.inspectForTests(0)?.dirty).toBe(true);
    expect(target.countersForTests().parses).toBe(1);
    target.snapshot();
    expect(target.inspectForTests(0)).toMatchObject({ representation: 'text', dirty: false });
  });

  it('serializes only documents currently in value form, including documents merely read', () => {
    const target = store();
    for (let id = 0; id < 3; id++) target.initialize(id, { Fields: [] });
    target.snapshot(); expect(target.countersForTests().snapshotSerializations).toBe(3);
    target.snapshot(); expect(target.countersForTests().snapshotSerializations).toBe(3);
    target.get(1, []);
    target.snapshot(); expect(target.countersForTests().snapshotSerializations).toBe(4);
    target.set(2, ['value'], 3);
    target.snapshot(); expect(target.countersForTests().snapshotSerializations).toBe(5);
    target.snapshot(); expect(target.countersForTests().snapshotSerializations).toBe(5);
  });

  it('restores texts without parsing, then round-trips deep values on demand', () => {
    const source = store(); source.initialize(0, { Fields: [] });
    const document = { z: [null, { text: 'ä😀', number: -1.25 }], a: { enabled: true } };
    source.set(0, [], document);
    source.initialize(1, { Fields: [{ Name: 'Code', Type: 'Text', Default: 'default', ShowOnLabel: true }] });
    source.set(1, 'Code', 'live');
    const snapshot = source.snapshot();
    const target = store();
    const events: MUDataDocumentChange[] = []; target.onDocumentChange(event => events.push(event));
    const parse = vi.spyOn(JSON, 'parse');
    target.restore(snapshot);
    expect(parse).not.toHaveBeenCalled();
    expect(target.countersForTests().parses).toBe(0);
    expect(events).toEqual([{ id: 0, path: [], changed: true, writer: 'restore' }, { id: 1, path: [], changed: true, writer: 'restore' }]);
    expect(target.inspectForTests(0)).toMatchObject({ representation: 'text', dirty: false });
    expect(target.snapshot()).toEqual(snapshot);
    expect(target.countersForTests().snapshotSerializations).toBe(0);
    expect(target.get(0, [])).toEqual(document);
    expect(target.get(1, 'Code')).toBe('live');
    expect(target.fields(1)).toEqual(source.fields(1));
    expect(target.countersForTests().parses).toBe(2);
    target.get(0, ['a']); target.get(1, 'Code');
    expect(target.countersForTests().parses).toBe(2);
    expect(target.snapshot()).toEqual(snapshot);
  });

  it('does not parse or stringify repeated reads in value form', () => {
    const target = store(); target.initialize(0, { Fields: [] });
    target.set(0, ['order'], { id: 42 });
    const parse = vi.spyOn(JSON, 'parse'); const stringify = vi.spyOn(JSON, 'stringify');
    for (let i = 0; i < 100; i++) {
      expect(target.get(0, ['order', 'id'])).toBe(42);
      expect(target.has(0, ['order'])).toBe(true);
    }
    expect(parse).not.toHaveBeenCalled(); expect(stringify).not.toHaveBeenCalled();
  });

  it('emits one restore change for each changed or removed MU after replacing the whole store', () => {
    const source = store(); const target = store();
    for (let id = 0; id < 3; id++) { source.initialize(id, { Fields: [] }); target.initialize(id, { Fields: [] }); }
    source.set(1, ['v'], 'new'); target.set(1, ['v'], 'old'); source.delete(2);
    const snapshot = source.snapshot();
    const seen: unknown[] = [];
    target.onDocumentChange(event => seen.push([event.id, target.size, target.inspectForTests(1)?.representation]));
    target.restore(snapshot);
    expect(seen).toEqual([[1, 2, 'text'], [2, 2, 'text']]);
    seen.length = 0;
    target.restore(snapshot); expect(seen).toEqual([]);
  });

  it('produces the same canonical text regardless of write order', () => {
    const first = store(); const second = store();
    first.initialize(0, { Fields: [] }); second.initialize(0, { Fields: [] });
    first.set(0, ['z'], { b: 2, a: 1 }); first.set(0, ['a'], 0);
    second.set(0, ['a'], 0); second.set(0, ['z'], { a: 1, b: 2 });
    expect(first.snapshot()[0].canonical).toBe('{"a":0,"z":{"a":1,"b":2}}');
    expect(first.snapshot()).toEqual(second.snapshot());
  });

  it('preserves safe legacy own keys across text/value transitions', () => {
    const target = store();
    target.initialize(0, { Fields: [{ Name: '__proto__', Type: 'Text', Default: 'initial', ShowOnLabel: false }] });
    expect(target.set(0, '__proto__', 'own', 'writer')).toBe(true);
    const snapshot = target.snapshot(); expect(snapshot[0].canonical).toBe('{"__proto__":"own"}');
    target.restore(snapshot);
    expect(target.get(0, '__proto__')).toBe('own');
    expect(target.set(0, ['__proto__', 'polluted'], true)).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});
