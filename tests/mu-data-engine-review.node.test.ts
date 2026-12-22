// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { MUDataStore, createMUDataHooks, type MUDataSnapshot } from '../src/core/engine/rv-mu-data';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { TransportFacadeImpl } from '../src/core/facades/transport-facade';
import { emitLogicalConsume, installMuLifecycleHooks, uninstallMuLifecycleHooks } from '../src/core/engine/rv-mu-lifecycle-hooks';
import { canonicalMuDataText, type MUDataPath } from '../src/core/engine/rv-mu-data-doc-types';
import { declareMUDataField, releaseMUDataDeclarations, dispatchMUDataScript } from '../src/core/engine/rv-mu-data-doc-access';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { writeMUData as writeLegacy } from '../src/core/engine/rv-mu-data-access';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

const stores: MUDataStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.clearModel(); clearAllProblems(); vi.restoreAllMocks(); });
function store(): MUDataStore { const target = new MUDataStore(); stores.push(target); return target; }
const fields = [{ Name: 'Code', Type: 'Text' as const, Default: 'initial', ShowOnLabel: false }];

describe('MU data engine review regressions', () => {
  it.each(['__proto__', 'constructor', 'prototype'])('preserves own legacy %s across nested set, delete and restore', name => {
    const target = store();
    expect(target.initialize(0, { Fields: [{ ...fields[0], Name: name }], Data: '{"order":{"id":"A","extra":1}}' })).toBe(true);
    const before = target.snapshot();
    target.restore(before);
    expect(target.set(0, 'order.id', 'B')).toBe(true);
    expect(target.delete(0, 'order.extra')).toBe(true);
    const value = target.get(0, []);
    expect(Object.hasOwn(value as object, name)).toBe(true);
    expect(target.get(0, name)).toBe('initial');
    expect(target.snapshot()[0].canonical).toBe(name === 'prototype'
      ? '{"order":{"id":"B"},"prototype":"initial"}' : `{"${name}":"initial","order":{"id":"B"}}`);
    expect(target.set(0, [name], 'forbidden')).toBe(false);
    expect(target.set(0, `${name}.polluted`, true)).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it.each([{ path: 'status' }, { path: '["status"]' }, { path: ['status'] as MUDataPath }])('creates schema-free top-level path $path with component and runtime declarations', ({ path }) => {
    for (const runtime of [false, true]) {
      const target = store(); target.initialize(0, { Fields: runtime ? [] : fields });
      if (runtime) expect(target.declareField('Code', 'Text', 'initial', 'runtime')).toBe(true);
      expect(target.set(0, path, 'ready')).toBe(true);
      expect(target.get(0, ['status'])).toBe('ready');
      expect(target.get(0, 'Code')).toBe('initial');
      expect(target.set(0, path, { nested: true })).toBe(true);
      expect(target.get(0, ['status'])).toEqual({ nested: true });
    }
  });

  it('keeps declaration and type checks at the original one-field API entry', () => {
    const target = store(); target.initialize(0, { Fields: fields });
    const handle = { store: target, active: true };
    expect(() => writeLegacy(handle, 0, 'status', 'ready', 'legacy')).toThrow('mu-data-unknown-field');
    expect(target.has(0, 'status')).toBe(false);
    expect(() => writeLegacy(handle, 0, 'Code', 1, 'legacy')).toThrow('mu-data-type-mismatch');
    expect(target.get(0, 'Code')).toBe('initial');
    expect(() => writeLegacy(handle, 0, 'Code', 'ready', 'legacy')).not.toThrow();
    expect(target.get(0, 'Code')).toBe('ready');
  });

  it.each([false, true])('supports script and MCP top-level writes without a browser (runtime declarations: %s)', async runtime => {
    const target = store(); target.initialize(0, { Fields: runtime ? [] : fields });
    if (runtime) expect(target.declareField('Code', 'Text', 'initial', 'runtime')).toBe(true);
    const handle = { store: target, active: true };
    for (const path of ['status', '["status"]', ['status']]) {
      target.delete(0, ['status']);
      expect(() => dispatchMUDataScript(handle, 'mu.data.set', [0, path, 'ready'], 'script')).not.toThrow();
      expect(target.get(0, ['status'])).toBe('ready');
    }
    const ctx = { viewer: { getPlugin: () => ({ handle }) } } as unknown as CommandContext;
    const { set } = await import('../src/plugins/mcp-bridge/rv-mcp-mu-data-impl');
    for (const path of ['status', '["status"]']) {
      target.delete(0, ['status']);
      const args = { muId: 0, path, valueJson: '"ready"' };
      expect(set.enabled?.(ctx, args)).toBe(true);
      await expect(set.run(ctx, args)).resolves.toMatchObject({ ok: true });
      expect(target.get(0, ['status'])).toBe('ready');
    }
    expect(set.enabled?.(ctx, { muId: 0, path: ['status'] as unknown as string, valueJson: '"ready"' }))
      .toMatchObject({ reason: 'path must be a path string' });
    expect(target.get(0, 'Code')).toBe('initial');
  });

  it('isolates and deduplicates legacy, document and membership listener exceptions', () => {
    const target = store(); target.initialize(0, { Fields: fields });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    target.onChange(() => { throw new Error('legacy'); });
    const legacy = vi.fn(); target.onChange(legacy);
    target.onDocumentChange(() => { throw new Error('document'); });
    const document = vi.fn(); target.onDocumentChange(document);
    for (const value of ['A', 'B']) expect(target.set(0, 'Code', value)).toBe(true);
    expect(target.get(0, 'Code')).toBe('B');
    expect(legacy).toHaveBeenCalledTimes(2); expect(document).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledTimes(2);
    target.onMembershipChange(() => { throw new Error('membership'); });
    const membership = vi.fn(); target.onMembershipChange(membership);
    expect(target.initialize(1, { Fields: fields })).toBe(true);
    expect(membership).toHaveBeenCalledWith(1);
    expect(warning).toHaveBeenCalledTimes(3);
  });

  it('queues legacy and document reentrant writes in write order after the current delivery', () => {
    const target = store(); target.initialize(0, { Fields: fields });
    const calls: string[] = [];
    let inside = false;
    const nested: boolean[] = [], results: boolean[] = [];
    target.onChange((_id, _field, _value, writer) => {
      nested.push(inside); calls.push(`legacy:${writer}`);
      if (writer === 'outer') {
        inside = true; results.push(target.set(0, 'Code', 'B', 'inner-1')); inside = false;
      }
    });
    target.onDocumentChange(event => {
      nested.push(inside); calls.push(`first:${event.writer}`);
      if (event.writer === 'outer') {
        inside = true; results.push(target.set(0, 'Code', 'C', 'inner-2')); inside = false;
      }
    });
    target.onDocumentChange(event => calls.push(`second:${event.writer}`));
    expect(target.set(0, 'Code', 'A', 'outer')).toBe(true);
    expect(results).toEqual([true, true]); expect(nested).toEqual(Array(6).fill(false));
    expect(calls).toEqual(['legacy:outer', 'first:outer', 'second:outer',
      'legacy:inner-1', 'first:inner-1', 'second:inner-1', 'legacy:inner-2', 'first:inner-2', 'second:inner-2']);
    expect(target.get(0, 'Code')).toBe('C');
  });

  it.each(['same', 'alternating'] as const)('bounds an unconditional %s-value listener cascade before mutation', mode => {
    const target = store(); target.initialize(0, { Fields: fields });
    const calls: string[] = [];
    const offLegacy = target.onChange(() => { calls.push('self-legacy'); offLegacy(); });
    const offDocument = target.onDocumentChange(() => { calls.push('self-document'); offDocument(); });
    let count = 0, depth = 0, maximumDepth = 0, accepted = 0, rejected = 0;
    const refusals: { value: unknown; state: unknown; bytes: number; extra: boolean; hasExtra: boolean; deleted: boolean;
      after: unknown; expected: { value: unknown; state: unknown; bytes: number } }[] = [];
    const off = target.onDocumentChange(() => {
      depth++; maximumDepth = Math.max(maximumDepth, depth); count++;
      const before = target.inspectForTests(0), bytes = target.countersForTests().totalBytes;
      const value = target.get(0, 'Code');
      const next = mode === 'same' ? value : value === 'A' ? 'B' : 'A';
      if (target.set(0, 'Code', next)) accepted++;
      else {
        rejected++;
        refusals.push({ value: target.get(0, 'Code'), state: target.inspectForTests(0), bytes: target.countersForTests().totalBytes,
          extra: target.set(0, 'extra', 'refused'), hasExtra: target.has(0, 'extra'), deleted: target.delete(0, 'Code'),
          after: target.get(0, 'Code'), expected: { value, state: before, bytes } });
      }
      depth--;
    });
    expect(target.set(0, 'Code', 'A')).toBe(true);
    expect(accepted).toBe(64); expect(rejected).toBe(1);
    expect(refusals).toHaveLength(1);
    for (const result of refusals) {
      expect(result.value).toBe(result.expected.value);
      expect(result.state).toEqual(result.expected.state);
      expect(result.bytes).toBe(result.expected.bytes);
      expect(result.extra).toBe(false); expect(result.hasExtra).toBe(false);
      expect(result.deleted).toBe(false); expect(result.after).toBe(result.expected.value);
    }
    expect(count).toBe(65); expect(maximumDepth).toBe(1);
    expect(calls).toEqual(['self-legacy', 'self-document']);
    expect(getProblems().map(problem => problem.code)).toEqual(['mu-data-reentrant-limit']);
    off();
    // A new outer operation has its own cascade budget.
    const stages: string[] = [], stageResults: boolean[] = [];
    target.onDocumentChange(event => {
      stages.push(event.writer);
      const stage = Number(event.writer);
      if (stage < 3) stageResults.push(target.setField(0, 'Code', String(stage + 1), String(stage + 1)));
    });
    expect(target.set(0, 'Code', '0', '0')).toBe(true);
    expect(stageResults).toEqual([true, true, true]);
    expect(stages).toEqual(['0', '1', '2', '3']);
    expect(target.get(0, 'Code')).toBe('3');
    target.delete(0);
    expect(getProblems()).toEqual([]);
  });

  it.each([false, true])('bounds public declaration/release cascades before owner and document mutations (release first: %s)', releaseFirst => {
    const target = store(), handle = { store: target, active: true };
    target.initialize(0, { Fields: [] });
    if (releaseFirst) expect(declareMUDataField(handle, 'Code', 'Text', 'A', 'owner')).toBe(true);
    const results: boolean[] = [];
    let count = 0;
    let blocked: { before: unknown; after: unknown; bytesBefore: number; bytesAfter: number; extraOwner: boolean } | undefined;
    const off = target.onDocumentChange(() => {
      if (++count > 65) { off(); return; } // A broken limiter must fail without hanging the suite.
      const before = target.inspectForTests(0), bytesBefore = target.countersForTests().totalBytes;
      if (target.fields(0).length) releaseMUDataDeclarations(handle, 'owner');
      else results.push(declareMUDataField(handle, 'Code', 'Text', 'A', 'owner'));
      if (count === 65) {
        const extraOwner = declareMUDataField(handle, 'Code', 'Text', 'A', 'other');
        releaseMUDataDeclarations(handle, 'owner');
        blocked = { before, after: target.inspectForTests(0), bytesBefore,
          bytesAfter: target.countersForTests().totalBytes, extraOwner };
      }
    });
    if (releaseFirst) releaseMUDataDeclarations(handle, 'owner');
    else expect(declareMUDataField(handle, 'Code', 'Text', 'A', 'owner')).toBe(true);
    off();
    expect(count).toBe(65);
    expect(results).toEqual(releaseFirst ? [...Array(32).fill(true), false] : Array(32).fill(true));
    expect(blocked).toBeDefined();
    expect(blocked!.after).toEqual(blocked!.before);
    expect(blocked!.bytesAfter).toBe(blocked!.bytesBefore);
    expect(blocked!.extraOwner).toBe(false);
    expect(getProblems().map(problem => problem.code)).toEqual(['mu-data-reentrant-limit']);
    // A refused owner addition must not keep a declaration alive later.
    releaseMUDataDeclarations(handle, 'owner');
    expect(target.fields(0)).toEqual([]);
    expect(target.get(0, ['Code'])).toBeUndefined();
    expect(declareMUDataField(handle, 'Code', 'Int', 7, 'fresh')).toBe(true);
    expect(target.get(0, 'Code')).toBe(7);
  });

  it.each([{ path: 'Count' }, { path: '["Count"]' }, { path: ['Count'] as MUDataPath }])('reports the declared type mismatch for path $path', ({ path }) => {
    const target = store();
    target.initialize(0, { Fields: [{ Name: 'Count', Type: 'Int', Default: 3, ShowOnLabel: false }] });
    const before = target.snapshot(), representation = target.inspectForTests(0);
    const changed = vi.fn(); target.onDocumentChange(changed);
    const handle = { store: target, active: true };
    expect(() => dispatchMUDataScript(handle, 'mu.data.set', [0, path, 'text'], 'script')).toThrow('mu-data-type-mismatch');
    expect(getProblems().map(problem => problem.code)).toEqual(['mu-data-type-mismatch']);
    expect(target.inspectForTests(0)).toEqual(representation);
    expect(target.snapshot()).toEqual(before);
    expect(target.get(0, 'Count')).toBe(3);
    expect(changed).not.toHaveBeenCalled();
  });

  it('releases declarations by owner, preserves authored fields and retains declarations on reset', () => {
    const target = store(), handle = { store: target, active: true };
    expect(declareMUDataField(handle, 'Code', 'Text', 'A', 'model A')).toBe(true);
    target.initialize(0, { Fields: [] });
    target.clear(); target.initialize(0, { Fields: [] });
    expect(target.get(0, 'Code')).toBe('A');
    target.restore(target.snapshot());
    releaseMUDataDeclarations(handle, 'model A');
    expect(target.fields(0)).toEqual([]); expect(target.get(0, ['Code'])).toBeUndefined();
    expect(declareMUDataField(handle, 'Code', 'Int', 7, 'model B')).toBe(true);
    expect(target.get(0, 'Code')).toBe(7);
    target.clearModel();
    expect(declareMUDataField(handle, 'Code', 'Bool', false, 'model C')).toBe(true);
    target.initialize(1, { Fields: [] }); expect(target.get(1, 'Code')).toBe(false);
    target.clearModel(); target.initialize(2, { Fields: fields });
    expect(target.declareField('Code', 'Text', 'runtime', 'owner')).toBe(true);
    releaseMUDataDeclarations(handle, 'owner');
    expect(target.fields(2)).toEqual(fields); expect(target.get(2, 'Code')).toBe('initial');
    expect(getProblems()).toEqual([]);
  });

  it('does not fully canonicalize documents during nested writes and deletions', () => {
    const target = store(); target.initialize(0, { Fields: [] });
    const before = target.countersForTests().fullCanonicalizations;
    for (let i = 0; i < 100; i++) {
      expect(target.set(0, 'order.items[0].id', i)).toBe(true);
      expect(target.set(0, ['other', 'ä😀'], i % 2 === 0)).toBe(true);
      expect(target.delete(0, ['other', 'ä😀'])).toBe(true);
    }
    expect(target.countersForTests().fullCanonicalizations - before).toBe(0);
  });

  it('deduplicates limit diagnostics per MU and cause while preserving representation, bytes and events', () => {
    const target = store();
    const document = { a: Array(15).fill('x'.repeat(256)), b: 'x'.repeat(197) };
    for (let id = 0; id < 2; id++) {
      target.initialize(id, { Fields: [] }); expect(target.set(id, [], document)).toBe(true);
    }
    const before = target.snapshot(), bytes = target.countersForTests().totalBytes;
    const states = [target.inspectForTests(0), target.inspectForTests(1)];
    const changed = vi.fn(); target.onDocumentChange(changed);
    for (let id = 0; id < 2; id++) for (let repeat = 0; repeat < 2; repeat++) {
      expect(target.set(id, 'b', 'x'.repeat(198))).toBe(false);
      expect(target.set(id, 'another', 1)).toBe(false);
      expect(target.set(id, 'tooLong', 'x'.repeat(257))).toBe(false);
      expect(target.inspectForTests(id)).toEqual(states[id]);
    }
    expect(getProblems()).toHaveLength(4);
    expect(getProblems().every(problem => problem.code === 'mu-data-limit' && problem.severity === 'warning')).toBe(true);
    expect(target.countersForTests().totalBytes).toBe(bytes);
    expect(target.snapshot()).toEqual(before); expect(changed).not.toHaveBeenCalled();
  });

  it('declares defaults on template-free live MUs using transport membership and excludes consumed MUs', () => {
    const scope = {}, manager = new RVTransportManager(scope);
    const transport = new TransportFacadeImpl(manager, null);
    const target = new MUDataStore(visit => transport.forEachMU(mu => visit(mu.id))); stores.push(target);
    const hooks = createMUDataHooks(target, () => undefined);
    installMuLifecycleHooks(scope, hooks);
    const parent = new Object3D();
    const mus = Array.from({ length: 3 }, () => new RVMovingUnit(new Object3D(), '', new Vector3(.1, .1, .1)));
    try {
      for (const mu of mus) manager.registerPreplaced(mu, parent);
      expect(target.size).toBe(0);
      emitLogicalConsume(scope, mus[2]);
      const changed = vi.fn(); target.onDocumentChange(changed);
      expect(target.declareField('Code', 'Text', 'late', 'owner')).toBe(true);
      expect(target.size).toBe(2);
      for (const mu of mus.slice(0, 2)) {
        expect(target.get(mu.id, 'Code')).toBe('late');
        expect(changed).toHaveBeenCalledWith({ id: mu.id, path: ['Code'], changed: true, writer: 'owner' });
      }
      expect(changed).toHaveBeenCalledTimes(2);
      expect(target.get(mus[2].id, 'Code')).toBeUndefined();
      emitLogicalConsume(scope, mus[0]); expect(target.size).toBe(1);
    } finally {
      uninstallMuLifecycleHooks(scope, hooks);
      for (const mu of mus) mu.dispose();
    }
  });

  it('matches canonical UTF-8 accounting after 300 seeded writes, deletions, snapshots and restores', () => {
    const target = store();
    for (let id = 0; id < 3; id++) target.initialize(id, { Fields: [] });
    let snapshot: MUDataSnapshot = target.snapshot();
    let seed = 2396;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 16; };
    for (let i = 0; i < 300; i++) {
      const id = random() % 3;
      switch (random() % 8) {
        case 0: expect(target.set(id, ['order', 'value'], { 'ä😀': [i, null, -1.5] })).toBe(true); break;
        case 1: expect(target.set(id, 'order.items[0].code', `ä😀-${i}`)).toBe(true); break;
        case 2: expect(target.set(id, ['extra', 'quoted"key'], i % 2 === 0)).toBe(true); break;
        case 3: target.delete(id, 'order.value'); break;
        case 4: target.delete(id, 'order.items[0]'); break;
        case 5: snapshot = target.snapshot(); break;
        case 6: target.restore(snapshot); break;
        case 7: expect(target.set(id, 'order.items[0].code', 'x'.repeat(257))).toBe(false); break;
      }
      let total = 0;
      for (let muId = 0; muId < 3; muId++) {
        const encoded = canonicalMuDataText(target.get(muId, []));
        if (!encoded.ok) throw new Error(encoded.reason);
        const bytes = new TextEncoder().encode(encoded.text).byteLength;
        expect(target.inspectForTests(muId)?.bytes).toBe(bytes); total += bytes;
      }
      expect(target.countersForTests().totalBytes).toBe(total);
    }
  });
});
