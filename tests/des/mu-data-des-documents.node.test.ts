// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { muDataDESWorld, documentState } from '../helpers/mu-data-des-world';
import { getProblems, reportProblem } from '../../src/core/hmi/problems-store';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureMUDataCommandsRegistered } from '../../src/plugins/mcp-bridge/rv-mcp-mu-data-tools';
import { SdkBridge } from '../../src/core/sdk/rv-sdk-self';
import type { DESSnapshotV4 } from '../../src/plugins/des/rv-des-snapshot-v4';

type World = Awaited<ReturnType<typeof muDataDESWorld>>;
const bytes = (w: World) => JSON.stringify(w.snapshot());
const clone = (snapshot: DESSnapshotV4): DESSnapshotV4 => JSON.parse(JSON.stringify(snapshot));
const identity = (w: World) => documentState(w.snapshot()).docs[0];
// A rejected restore reports the runner's own des-snapshot-contract problem by design; the MU data problems must be untouched.
const mutationProblems = () => JSON.stringify(getProblems().filter(p => p.code !== 'des-snapshot-contract'));

// The first world pays the cold transform of the lazily loaded feature chunk (about 6 s); keep that out of the
// 5 s budget of the first test, which otherwise times out and leaks its still running world into the next test.
beforeAll(async () => { await import('../../src/features/mu-data.body'); await import('../../src/features/mu-data-des'); }, 120000);

describe('DES documents through the feature lifecycle (D14)', () => {
  it('gives the FIRST headless MU its document on initial entry, reset and both mode changes', async () => {
    const w = await muDataDESWorld();
    for (const action of [() => w.start(), () => w.kernel.reset(), () => { w.switchTo('continuous'); w.start(); }]) {
      action();
      const doc = identity(w);
      expect(doc.id).toBe(0); expect(doc.template).toBeTruthy();
      expect(w.store.get(doc.id, 'Count', doc.generation)).toBe(1);
      expect(Reflect.get(w.manager.getMU(doc.id)!, 'visual')).toBeNull();
      expect(w.plugin.handle.documentsActive).toBe(true);
      expect(w.plugin.handle.stationsActive).toBe(false);
    }
  });

  it('supports plugin, script and MCP reads/writes while stations remain inactive with their named warning', async () => {
    const w = await muDataDESWorld(); w.start();
    const doc = identity(w), facade = w.context.muData!;
    facade.set(doc.id, 'Count', 2, doc.generation);
    expect(facade.get(doc.id, 'Count', doc.generation)).toBe(2);
    const bridge = new SdkBridge({ name: 'Probe', path: '#Probe', node: w.template,
      scheduler: { in: () => 0, at: () => 0, cancel() {}, now: 0 }, muData: () => w.plugin.handle });
    try {
      bridge.hostCall('mu.data.set', doc.id, 'Count', 3, doc.generation);
      expect(bridge.hostCall('mu.data.get', doc.id, 'Count', null, doc.generation)).toBe(3);
    } finally { bridge.dispose(); }
    const registry = new CommandRegistry(); ensureMUDataCommandsRegistered(registry);
    const ctx = { viewer: w.viewer, origin: 'mcp' as const };
    expect(await registry.execute('mu.data.set', { muId: doc.id, generation: doc.generation, path: 'Count', valueJson: '4' }, ctx))
      .toMatchObject({ ok: true, value: { id: doc.id, generation: doc.generation } });
    expect(await registry.execute('mu.data', { muId: doc.id, generation: doc.generation, path: 'Count' }, ctx))
      .toMatchObject({ ok: true, value: { id: doc.id, generation: doc.generation, value: 4 } });
    expect(await registry.execute('mu.data.find', { path: 'Count', equalsJson: '4' }, ctx))
      .toMatchObject({ ok: true, value: { matches: [{ id: doc.id, generation: doc.generation }] } });
    expect(getProblems().filter(p => p.code === 'mu-data-des-stations-unsupported')).toHaveLength(1);
    expect(w.plugin.handle.active).toBe(false);
    w.advance(20); expect(w.store.size).toBe(0);
  });

  it('releases run data on deactivation and model clear, then prepares anew after reactivation/reset', async () => {
    const w = await muDataDESWorld(); w.start(); expect(w.store.size).toBe(1);
    w.plugin.onDeactivate(); expect(w.store.size).toBe(0);
    w.plugin.onActivate(); await w.features.preloadAll();
    expect(() => w.snapshot()).toThrow('des-run-incomplete');
    w.kernel.reset(); expect(w.store.size).toBe(1);
    w.viewer.emit('model-cleared'); expect(w.store.size).toBe(0);
    w.kernel.reset(); expect(w.store.size).toBe(1);
  });

  it('refuses capture inside scalar and document delivery and captures after the synchronous cascade', async () => {
    const w = await muDataDESWorld(); w.start();
    const doc = identity(w), captures: string[] = [];
    const capture = () => {
      expect(() => w.snapshot()).toThrow('mu-data-store-delivering'); captures.push('refused');
    };
    const offScalar = w.store.onChange(capture), offDocument = w.store.onDocumentChange(capture);
    w.context.muData!.set(doc.id, 'Count', 7, doc.generation);
    offScalar(); offDocument();
    expect(captures).toEqual(['refused', 'refused']);
    expect(() => w.snapshot()).not.toThrow();
  });
});

describe('mu.data v1 restore transaction and continuation', () => {
  it.each(['explicit', 'disabled', 'user-disabled', 'removed'] as const)(
    'releases restored declaration owners in a fresh instance on %s without a local declaration', async action => {
      const a = await muDataDESWorld(), b = await muDataDESWorld(); a.start(); b.start();
      expect(a.context.muData!.declareField('Owned', 'Text', 'saved')).toBe(true);
      expect(a.context.muData!.declareField('Shared', 'Int', 2)).toBe(true);
      expect(a.store.declareField('Shared', 'Int', 2, 'plugin:other-user')).toBe(true);
      const cut = a.snapshot(); b.restore(clone(cut));
      expect(bytes(b)).toBe(JSON.stringify(cut));
      const doc = identity(b);
      b.viewer.emit('plugins-changed', { id: 'unrelated', kind: 'disabled' });
      expect(b.store.get(doc.id, 'Owned', doc.generation)).toBe('saved');
      if (action === 'explicit') b.context.muData!.releaseDeclarations();
      else b.viewer.emit('plugins-changed', { id: 'data-user', kind: action });
      expect(b.store.declarationSnapshot()).toEqual([
        { name: 'Shared', type: 'Int', default: 2, owners: ['plugin:other-user'] },
      ]);
      expect(b.store.get(doc.id, ['Owned'], doc.generation)).toBeUndefined();
      expect(b.store.get(doc.id, 'Shared', doc.generation)).toBe(2);
      const next = b.runner.createMU(); expect(b.store.fields(next.id).some(f => f.Name === 'Owned')).toBe(false);
      b.viewer.emit('plugins-changed', { id: 'other-user', kind: 'disabled' });
      expect(b.store.declarationSnapshot()).toEqual([]);
      expect(b.store.get(doc.id, ['Shared'], doc.generation)).toBeUndefined();
    });

  it('releases restored owners on deactivation after returning to continuous mode', async () => {
    const a = await muDataDESWorld(), b = await muDataDESWorld(); a.start(); b.start();
    expect(a.context.muData!.declareField('Owned', 'Text', 'saved')).toBe(true);
    b.restore(clone(a.snapshot())); b.switchTo('continuous');
    expect(b.store.declarationSnapshot()).toHaveLength(1);
    b.viewer.emit('plugins-changed', { id: 'data-user', kind: 'disabled' });
    expect(b.store.declarationSnapshot()).toEqual([]);
  });

  it('accepts the same undefined default before and after a v1 restore', async () => {
    const a = await muDataDESWorld(), b = await muDataDESWorld(); a.start(); b.start();
    const facade = a.context.muData!;
    expect(facade.declareField('Unset', 'Int', undefined)).toBe(true);
    expect(facade.declareField('Unset', 'Int', undefined)).toBe(true);
    const cut = a.snapshot(), raw = JSON.stringify(cut);
    expect(cut.parts.find(p => p.key === 'mu.data')!.version).toBe(1);
    for (const w of [a, b]) {
      w.restore(clone(cut)); expect(bytes(w)).toBe(raw);
      expect(w.context.muData!.declareField('Unset', 'Int', undefined)).toBe(true);
      expect(w.context.muData!.get(identity(w).id, 'Unset')).toBeUndefined();
      expect(bytes(w)).toBe(raw);
    }
  });

  it('continues bare MUs rejected by a declaration/template conflict with A / B / B-immediate byte equality', async () => {
    const a = await muDataDESWorld(), b = await muDataDESWorld(), immediate = await muDataDESWorld();
    expect(a.context.muData!.declareField('Count', 'Text', 'conflict')).toBe(true);
    for (const w of [a, b, immediate]) w.start();
    const cut = a.snapshot(), rawCut = JSON.stringify(cut), state = documentState(cut);
    expect(state.docs).toEqual([]); expect(state.bare).toHaveLength(1); expect(state.declared).toHaveLength(1);
    const conflicts = () => getProblems().filter(p => p.code === 'mu-data-field-type-conflict');
    expect(conflicts()).toHaveLength(1);
    const expected = conflicts().map(({ id, code, detail }) => ({ id, code, detail }));
    expect(state.bare[0]).toMatchObject({ template: expect.any(String), problems: [
      { field: 'Count', code: 'mu-data-field-type-conflict' },
    ] });
    const beforeProblems = mutationProblems();
    for (const corrupt of [{ template: '#absent' }, { problems: [{ field: 'Count', code: 42 }] }]) {
      const bad = clone(cut); Object.assign(documentState(bad).bare[0], corrupt);
      expect(() => a.restore(bad)).toThrow(); expect(bytes(a)).toBe(rawCut);
      expect(mutationProblems()).toBe(beforeProblems);
    }
    for (const w of [b, immediate]) {
      w.restore(clone(cut)); expect(bytes(w)).toBe(rawCut);
      expect(w.store.templateFor(state.bare[0].id)).toBe(a.store.templateFor(state.bare[0].id));
      expect(conflicts().map(({ id, code, detail }) => ({ id, code, detail }))).toEqual(expected);
    }
    immediate.restore(immediate.snapshot()); expect(bytes(immediate)).toBe(rawCut);
    a.restore(clone(cut)); expect(bytes(a)).toBe(rawCut); expect(conflicts()).toHaveLength(1);
    // The next source spawns must fail identically, and retirement must release each diagnostic.
    for (const w of [a, b, immediate]) w.advance(1.5);
    expect(bytes(b)).toBe(bytes(a)); expect(bytes(immediate)).toBe(bytes(a));
    for (const w of [a, b, immediate]) w.advance(20);
    expect(bytes(b)).toBe(bytes(a)); expect(bytes(immediate)).toBe(bytes(a)); expect(conflicts()).toEqual([]);
  });

  it.each(['clearModel', 'dispose'] as const)(
    'clears discarded document problems only on successful restore and retains cleanup ownership through %s', async teardown => {
      const w = await muDataDESWorld(); w.start(); const doc = identity(w), saved = w.snapshot();
      reportProblem({ id: 'unrelated-owner', code: 'unrelated', severity: 'info', title: 'Other owner', detail: 'Owned elsewhere.' });
      const failWrite = () => expect(() => w.context.muData!.set(doc.id, 'Count', 'bad', doc.generation)).toThrow();
      const mismatches = () => getProblems().filter(p => p.code === 'mu-data-type-mismatch');
      failWrite(); expect(mismatches()).toHaveLength(1);
      const beforeProblems = mutationProblems(), bad = clone(saved);
      documentState(bad).docs[0].canonical = ' ' + documentState(bad).docs[0].canonical;
      expect(() => w.restore(bad)).toThrow();
      expect(mutationProblems()).toBe(beforeProblems); expect(bytes(w)).toBe(JSON.stringify(saved));
      w.restore(clone(saved)); expect(mismatches()).toEqual([]);
      expect(getProblems().some(p => p.id === 'unrelated-owner')).toBe(true);
      failWrite(); expect(mismatches()).toHaveLength(1);
      if (teardown === 'clearModel') w.store.clearModel(); else w.plugin.dispose();
      expect(mismatches()).toEqual([]);
      expect(getProblems().some(p => p.id === 'unrelated-owner')).toBe(true);
    });

  it('continues A / B / B-immediate and an in-process restore with raw equality at the cut and end', async () => {
    const a = await muDataDESWorld(), b = await muDataDESWorld(), immediate = await muDataDESWorld();
    for (const w of [a, b, immediate]) { w.start(); w.advance(1.5); }
    const doc = identity(a);
    a.context.muData!.set(doc.id, 'Count', 17, doc.generation);
    a.context.muData!.declareField('Runtime', 'Text', 'saved');
    const cut = a.snapshot(), rawCut = JSON.stringify(cut);
    for (const w of [b, immediate]) { w.restore(clone(cut)); expect(bytes(w)).toBe(rawCut); }
    immediate.restore(immediate.snapshot()); expect(bytes(immediate)).toBe(rawCut);
    const changed = vi.fn(), memberChanged = vi.fn();
    const off = a.store.onDocumentChange(changed), offMember = a.store.onMembershipChange(memberChanged);
    a.context.muData!.set(doc.id, 'Count', 99, doc.generation); changed.mockClear(); memberChanged.mockClear();
    a.restore(clone(cut)); expect(bytes(a)).toBe(rawCut);
    expect(changed).not.toHaveBeenCalled(); expect(memberChanged).not.toHaveBeenCalled(); off(); offMember();
    const find = a.store.find('Count', undefined, 1);
    expect(b.store.find('Count', undefined, 1)).toEqual(find);
    for (const w of [a, b, immediate]) w.advance(20);
    expect(bytes(b)).toBe(bytes(a)); expect(bytes(immediate)).toBe(bytes(a));
  });

  it('keeps the reached endpoint saveable and continueRun preserves documents, declarations and listeners (D15)', async () => {
    const w = await muDataDESWorld(); w.start();
    w.context.muData!.declareField('Runtime', 'Int', 9);
    w.runner.setEndTime(3); await w.runner.runFastForward();
    expect(w.runner.runComplete?.reason).toBe('duration-reached');
    const endpoint = w.snapshot(), doc = documentState(endpoint).docs[0];
    expect(doc).toBeDefined(); expect(w.store.get(doc.id, 'Runtime')).toBe(9);
    w.restore(clone(endpoint)); expect(bytes(w)).toBe(JSON.stringify(endpoint));
    expect(w.runner.continueRun()).toBe(true);
    await w.runner.runFastForward();
    // The first MU reached the sink during the continued run: its handle is stale (4b: nothing reads a retired MU).
    expect(() => w.store.get(doc.id, 'Runtime', doc.generation)).toThrow('mu-data-stale-handle');
    const living = documentState(w.snapshot()).docs;
    expect(living.length).toBeGreaterThanOrEqual(1);
    for (const live of living) expect(w.store.get(live.id, 'Runtime', live.generation)).toBe(9);
    const extra = w.runner.createMU();
    expect(w.store.get(extra.id, 'Runtime', extra.generation)).toBe(9);
  });

  it.each([
    ['missing template', (s: ReturnType<typeof documentState>) => { s.docs[0].template = '#absent'; }],
    ['duplicate document', (s: ReturnType<typeof documentState>) => { s.docs.push(structuredClone(s.docs[0])); }],
    ['missing document', (s: ReturnType<typeof documentState>) => { s.docs.length = 0; s.order.length = 0; }],
    ['invalid JSON', (s: ReturnType<typeof documentState>) => { s.docs[0].canonical = '{'; }],
    ['over 4096 bytes', (s: ReturnType<typeof documentState>) => { s.docs[0].canonical = JSON.stringify({ blob: 'x'.repeat(4097) }); }],
    ['noncanonical JSON', (s: ReturnType<typeof documentState>) => { s.docs[0].canonical = ' ' + s.docs[0].canonical; }],
    ['wrong generation', (s: ReturnType<typeof documentState>) => { s.docs[0].generation++; s.docs[0].muRef.gen++; }],
    ['MU not alive', (s: ReturnType<typeof documentState>) => { s.docs[0].id = 999; s.docs[0].muRef.id = 999; }],
    ['legacy conflict', (s: ReturnType<typeof documentState>) => { s.docs[0].canonical = '{"Count":"bad","status":"ready"}'; }],
    ['duplicate order', (s: ReturnType<typeof documentState>) => { s.order.push(structuredClone(s.order[0])); }],
  ] as const)('rejects %s before changing any live state', async (_name, corrupt) => {
    const w = await muDataDESWorld(); w.start();
    const snapshot = w.snapshot(), bad = clone(snapshot), before = JSON.stringify(snapshot);
    const representation = w.store.inspectForTests(identity(w).id);
    corrupt(documentState(bad));
    const changed = vi.fn(); const off = w.store.onDocumentChange(changed);
    expect(() => w.restore(bad)).toThrow(); off();
    expect(bytes(w)).toBe(before); expect(w.store.inspectForTests(identity(w).id)).toEqual(representation);
    expect(changed).not.toHaveBeenCalled();
  });

  it('restores exactly 4096 canonical bytes and rejects 4097 without changing the live frame', async () => {
    const w = await muDataDESWorld({ bare: true }); w.start();
    const mu = w.runner.createMU();
    w.context.muData!.declareField('Flag', 'Bool', true);
    const root: Record<string, string> = {};
    for (let i = 0; i < 15; i++) root[`k${i.toString().padStart(2, '0')}`] = 'x'.repeat(256);
    root.z = 'x'.repeat(4096 - JSON.stringify(root).length - 7);
    w.context.muData!.set(mu.id, '', root, mu.generation);
    const saved = w.snapshot(); expect(documentState(saved).docs.find(d => d.id === mu.id)!.canonical.length).toBe(4096);
    w.restore(clone(saved)); expect(bytes(w)).toBe(JSON.stringify(saved));
    const bad = clone(saved), doc = documentState(bad).docs.find(d => d.id === mu.id)!;
    const parsed = JSON.parse(doc.canonical); parsed.z += 'x'; doc.canonical = JSON.stringify(parsed);
    expect(doc.canonical.length).toBe(4097); expect(() => w.restore(bad)).toThrow(); expect(bytes(w)).toBe(JSON.stringify(saved));
  });

  it('preserves document insertion order independently of spawn order', async () => {
    const w = await muDataDESWorld({ bare: true }); w.start();
    const extra = w.runner.createMU();
    w.store.initialize(extra.id, { Fields: [], Data: '{"Rank":1}' });
    w.context.muData!.declareField('Rank', 'Int', 1);
    const expected = w.store.find('Rank', 1, 1), snapshot = w.snapshot();
    w.restore(clone(snapshot)); expect(w.store.find('Rank', 1, 1)).toEqual(expected);
    expect(w.store.get(extra.id, 'Rank', extra.generation)).toBe(1);
  });
});

describe('A6: template-free logical membership', () => {
  it('spawns without a visual, declares/reads/releases via the plugin facade, restoring after each step', async () => {
    const a = await muDataDESWorld({ bare: true }), b = await muDataDESWorld({ bare: true }), immediate = await muDataDESWorld({ bare: true });
    for (const w of [a, b, immediate]) w.start();
    const mu = a.runner.createMU(); expect(mu.visual).toBeNull();
    const compare = () => {
      const cut = a.snapshot(), text = JSON.stringify(cut);
      for (const w of [b, immediate]) { w.restore(clone(cut)); expect(bytes(w)).toBe(text); }
      immediate.restore(immediate.snapshot()); expect(bytes(immediate)).toBe(text);
      a.restore(clone(cut)); expect(bytes(a)).toBe(text);
    };
    expect(documentState(a.snapshot()).bare.some(item => item.id === mu.id)).toBe(true); compare();
    expect(a.context.muData!.declareField('Late', 'Text', 'default')).toBe(true); compare();
    expect(a.context.muData!.get(mu.id, 'Late', mu.generation)).toBe('default'); compare();
    a.context.muData!.releaseDeclarations(); compare();
    expect(a.store.fields(mu.id)).toEqual([]); expect(a.store.get(mu.id, ['Late'])).toBeUndefined();
    for (const w of [a, b, immediate]) {
      const next = w.runner.createMU(); expect(w.store.fields(next.id)).toEqual([]); w.advance(20);
    }
    expect(bytes(b)).toBe(bytes(a)); expect(bytes(immediate)).toBe(bytes(a));
  });

  it.each(['unlisted live MU', 'bare entry without a live MU'] as const)('rejects %s with raw live equality', async failure => {
    const w = await muDataDESWorld({ bare: true }); w.start();
    const saved = w.snapshot(), bad = clone(saved), state = documentState(bad);
    expect(state.bare).toHaveLength(1);
    if (failure === 'unlisted live MU') state.bare.length = 0;
    else state.bare.push({ id: 999, generation: 0, muRef: { id: 999, gen: 0 } });
    expect(() => w.restore(bad)).toThrow(); expect(bytes(w)).toBe(JSON.stringify(saved));
  });
});
