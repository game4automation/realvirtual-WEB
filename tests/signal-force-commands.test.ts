// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { ensureTestScopeCommandsRegistered, TEST_SCOPE_COMMAND_IDS } from '../src/core/testing/test-scope-command-descriptors';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import type { WebSocketLike } from '../src/interfaces/signal-transport-core';
import { WebSocketRealtimeInterface, type TransportPort } from '../src/interfaces/websocket-realtime-interface';
import * as writeRuntime from '../src/interfaces/write-reconcile';
import { constantOverlay } from './helpers/signal-overlay-fixture';

async function setup(store = new SignalStore()) {
  if (store.get('A') === undefined) store.register('A', 'A', false, 'PLCInputBool');
  store.register('B', 'B', 2, 'PLCInputFloat');
  store.register('Human', 'Human', false, 'PLCInputBool');
  store.register('Text', 'Text', 'old', 'PLCInputText');
  const listeners = new Set<() => void>();
  const viewer = { signalStore: store, on: (_event: string, cb: () => void) => {
    listeners.add(cb); return () => { listeners.delete(cb); };
  } } as unknown as RVViewer;
  const scope = testScopeOf(viewer);
  const registry = new CommandRegistry();
  ensureTestScopeCommandsRegistered(registry);
  await registry.preload(TEST_SCOPE_COMMAND_IDS);
  const events: unknown[] = [];
  registry.onExecuted(event => events.push(event));
  const run = (id: string, args: unknown = {}) => registry.execute(id, args, { origin: 'mcp', viewer });
  const token = scope.begin('Private open scope name');
  const force = (name: string, value: boolean | number | string) => run('signal.force', { name, value, scope: token });
  return { store, scope, viewer, registry, events, run, force, token, clear: () => { for (const cb of listeners) cb(); } };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});

describe('signal force commands', () => {
  it('distinguishes an unknown name from a CONNECT declaration without a sample', async () => {
    const e = await setup();
    expect(await e.force('New', true)).toMatchObject({ ok: false, reason: 'Unknown signal.' });
    expect(e.store.get('New')).toBeUndefined();
    e.store.setSignalMeta('New', { source: 'CONNECT' });
    const write = vi.spyOn(e.store, 'forceSignal');
    expect(await e.force('New', true)).toMatchObject({ ok: true, value: { forced: true, value: true } });
    await e.scope.end(e.token);
    expect(e.store.isForced('New')).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('a Bool signal takes the strings "true" / "false", everything else names the expected type (C5)', async () => {
    const e = await setup();
    for (const [text, value] of [['true', true], ['FALSE', false], ['True', true]] as const) {
      expect(await e.force('A', text)).toMatchObject({ ok: true, value: { name: 'A', value, forced: true } });
      expect(e.store.getForcedValue('A')).toBe(value);
    }
    for (const bad of ['yes', '1', '']) {
      const r = await e.force('A', bad);
      expect(r).toMatchObject({ ok: false });
      expect((r as { reason: string }).reason).toMatch(/expected a boolean \(true or false\)/);
    }
    expect((await e.force('A', 1) as { reason: string }).reason).toMatch(/expected a boolean/);
    // No coercion for the other kinds: a number signal still refuses a numeric string.
    expect((await e.force('B', '3') as { reason: string }).reason).toMatch(/expected a finite number/);
    expect((await e.force('Text', 3) as { reason: string }).reason).toMatch(/expected a string/);
    expect(e.store.getForcedValue('A')).toBe(true);
    await e.scope.end(e.token);
  });

  it.each([false, true])('one force increments revision exactly once (listeners=%s)', async listeners => {
    const e = await setup();
    const forceListener = vi.fn();
    const valueListener = vi.fn();
    const offForce = listeners ? e.store.subscribeForce(forceListener) : () => {};
    const offValue = listeners ? e.store.subscribe('A', valueListener) : () => {};
    const revision = e.store.forceRevision('A');
    await e.force('A', true);
    expect(e.store.forceRevision('A')).toBe(revision + 1);
    if (listeners) {
      expect(forceListener).toHaveBeenCalledOnce();
      expect(valueListener).toHaveBeenCalledWith(true);
    }
    offForce(); offValue();
    await e.scope.end(e.token);
  });

  it('settles the booking when the store accepts no mutation', async () => {
    const e = await setup();
    vi.spyOn(e.store, 'forceSignal').mockImplementation(() => {});
    await e.force('A', true);
    expect(await e.scope.end(e.token)).toMatchObject({ leftovers: [] });
    expect(e.store.isForced('A')).toBe(false);
  });

  it.each([false, true])('keeps an existing booking after a rejected re-force (previous pin=%s)', async pinned => {
    const e = await setup();
    if (pinned) e.store.forceSignal('B', 7);
    await e.force('B', 9);
    const revision = e.store.forceRevision('B');
    vi.spyOn(e.store, 'forceSignal').mockImplementationOnce(() => {});
    expect(await e.force('B', 11)).toMatchObject({ ok: true, value: { booked: true } });
    expect(e.store.forceRevision('B')).toBe(revision);
    expect(e.store.getForcedValue('B')).toBe(9);
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: ['signal.force B'], leftovers: [] });
    expect(e.store.isForced('B')).toBe(pinned);
    expect(e.store.get('B')).toBe(pinned ? 7 : 2);
  });

  it('owns and releases the stored clamped text pin', async () => {
    const e = await setup();
    e.store.setTextLimit('Text', 3);
    expect(await e.force('Text', 'abcdef')).toMatchObject({ ok: true, value: { value: 'abc', booked: true } });
    expect(e.store.getForcedValue('Text')).toBe('abc');
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: ['signal.force Text'], leftovers: [] });
    expect(e.store.isForced('Text')).toBe(false);
    expect(e.store.get('Text')).toBe('old');
  });

  it('removes the temporary restore pin when a later text limit clamps the regular value', async () => {
    const e = await setup();
    const writer = e.store.createWriter('component:text-test', 'component');
    writer.set('Text', 'abcdef');
    expect(e.store.get('Text')).toBe('abcdef');
    await e.force('Text', 'x');
    const revision = e.store.forceRevision('Text');
    e.store.setTextLimit('Text', 3);
    expect(e.store.forceRevision('Text')).toBe(revision);
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: ['signal.force Text'], leftovers: [] });
    expect(e.store.forceRevision('Text')).toBe(revision + 3);
    expect(e.store.isForced('Text')).toBe(false);
    expect(e.store.get('Text')).toBe('abc');
  });

  it.each(['end', 'release'] as const)('reports intrusion while restoring a previous pin via %s', async mode => {
    const e = await setup();
    e.store.forceSignal('B', 7);
    await e.force('B', 9);
    let intruded = false;
    const off = e.store.subscribeForce(() => {
      if (intruded) return;
      intruded = true;
      e.store.forceSignal('B', 10);
    });
    const result = mode === 'end'
      ? await e.scope.end(e.token)
      : await e.run('signal.unforce', { name: 'B', scope: e.token });
    off();
    if (mode === 'end') {
      expect(result).toMatchObject({ reverted: [], leftovers: [{
        description: 'signal.force B', reason: 'revert failed: changed by another writer during release',
      }] });
    } else {
      expect(result).toMatchObject({ ok: false, reason: 'changed by another writer during release' });
      // A failed release must remain active so ending the scope reports the lost ownership.
      expect(await e.scope.end(e.token)).toMatchObject({ reverted: [], leftovers: [
        { description: 'signal.force B', reason: 'changed by another writer' },
      ] });
    }
    expect(e.store.getForcedValue('B')).toBe(10);
  });

  it('leaves a regular value written during the first release alone', async () => {
    const e = await setup();
    await e.force('B', 9);
    const writer = e.store.createWriter('component:release-listener', 'component');
    const force = vi.spyOn(e.store, 'forceSignal');
    const off = e.store.subscribeForce(() => { writer.set('B', 10); });
    expect(await e.scope.end(e.token)).toMatchObject({ leftovers: [] });
    off();
    expect(e.store.get('B')).toBe(10);
    expect(e.store.isForced('B')).toBe(false);
    expect(force).not.toHaveBeenCalled();
  });

  it('does not claim a force written by a listener during the scoped force', async () => {
    const e = await setup();
    let intruded = false;
    const off = e.store.subscribeForce(() => {
      if (intruded) return;
      intruded = true;
      e.store.forceSignal('B', 10);
    });
    await e.force('B', 9);
    off();
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: [], leftovers: [
      { description: 'signal.force B', reason: 'changed by another writer' },
    ] });
    expect(e.store.getForcedValue('B')).toBe(10);
  });

  it.each(['end', 'error', 'pagehide'] as const)('books before a listener closes with %s', async reason => {
    const e = await setup();
    const force = vi.spyOn(e.store, 'forceSignal');
    const unforce = vi.spyOn(e.store, 'unforce');
    let closing: Promise<unknown> | undefined;
    const off = e.store.subscribeForce(() => {
      if (reason === 'pagehide') e.scope.abortSync('pagehide');
      else closing = reason === 'end' ? e.scope.end(e.token) : e.scope.abort('error');
    });
    expect(await e.force('A', true)).toMatchObject({ ok: true });
    await closing;
    off();
    expect(force).toHaveBeenCalledOnce();
    expect(unforce).not.toHaveBeenCalled();
    expect(e.scope.lastEnd).toMatchObject({ reverted: [], leftovers: [{ description: 'signal.force A' }] });
    expect(e.store.getForcedValue('A')).toBe(true);
  });

  it.each(['false', 'throw'] as const)('refuses mutation when booking returns %s', async mode => {
    const e = await setup();
    vi.spyOn(e.scope, 'book').mockImplementation(() => {
      if (mode === 'throw') throw new Error('closed');
      return false;
    });
    const force = vi.spyOn(e.store, 'forceSignal');
    expect(await e.force('A', true)).toMatchObject({ ok: true, value: { reason: 'test scope is closing' } });
    expect(force).not.toHaveBeenCalled();
    await e.scope.end(e.token);
  });

  it.each([1, 2, 3])('stops rollback after intrusion at release step %s', async step => {
    const e = await setup();
    await e.force('B', 9);
    const force = vi.spyOn(e.store, 'forceSignal');
    const unforce = vi.spyOn(e.store, 'unforce');
    let callbacks = 0;
    const off = e.store.subscribeForce(() => {
      if (++callbacks === step) e.store.forceSignal('B', 10);
    });
    const ended = await e.scope.end(e.token);
    off();
    expect(ended).toMatchObject({ reverted: [], leftovers: [{
      description: 'signal.force B', reason: 'revert failed: changed by another writer during release',
    }] });
    expect(e.store.getForcedValue('B')).toBe(10);
    expect(e.store.get('B')).toBe(10);
    expect(force).toHaveBeenCalledTimes(step === 1 ? 1 : 2);
    expect(unforce).toHaveBeenCalledTimes(step === 3 ? 2 : 1);
  });

  it('refuses a second scoped force after ownership was lost', async () => {
    const e = await setup();
    e.store.forceSignal('B', 7);
    await e.force('B', 9);
    e.store.forceSignal('B', 10);
    const spy = vi.spyOn(e.store, 'forceSignal');
    expect(await e.force('B', 11)).toMatchObject({ ok: false, reason: 'changed by another writer' });
    expect(spy).not.toHaveBeenCalled();
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: [], leftovers: [{ reason: 'changed by another writer' }] });
    expect(e.store.getForcedValue('B')).toBe(10);
  });

  // Since C5 (2026-11-20) the strings "true" / "false" are accepted for a Bool signal (an agent's
  // JSON often carries them); every other encoding of a bool stays refused.
  it('accepts native bool and number registry values and refuses a bool encoded as a number string', async () => {
    const e = await setup();
    expect(await e.run('signal.force', { name: 'A', value: true })).toMatchObject({ ok: true });
    expect(await e.run('signal.force', { name: 'B', value: 4 })).toMatchObject({ ok: true });
    expect(await e.run('signal.force', { name: 'A', value: '1' })).toMatchObject({ ok: false });
    expect(await e.run('signal.force', { name: 'A', value: 1 })).toMatchObject({ ok: false });
    expect(e.store.getForcedValue('A')).toBe(true);
    expect(e.store.getForcedValue('B')).toBe(4);
    await e.scope.end(e.token);
  });

  it.each(['end', 'error', 'pagehide'] as const)('sanitizes status after %s even without a store', async reason => {
    const e = await setup();
    await e.force('A', true);
    e.store.forceSignal('A', true);
    if (reason === 'end') await e.scope.end(e.token);
    else if (reason === 'error') await e.scope.abort('error');
    else e.scope.abortSync('pagehide');
    const status = await e.run('test.scope.status');
    expect(status).toMatchObject({ ok: true, value: { lastEnd: { reason, leftovers: [{ description: 'signal.force A' }] } } });
    expect(JSON.stringify(status)).not.toContain('Private open scope name');
    expect(JSON.stringify(status)).not.toContain(e.token);
    Object.assign(e.viewer, { signalStore: undefined });
    const withoutStore = await e.run('test.scope.status');
    expect(withoutStore).toMatchObject({ ok: true, value: { forced: [], lastEnd: { reason, leftovers: [{ description: 'signal.force A' }] } } });
    expect(JSON.stringify(withoutStore)).not.toContain('Private open scope name');
    expect(JSON.stringify(withoutStore)).not.toContain(e.token);
  });

  it.each([false, true])('reports previous leftovers at begin (foreign=%s)', async foreign => {
    const e = await setup();
    await e.force('A', true);
    if (foreign) e.store.forceSignal('A', true);
    const ended = await e.scope.end(e.token);
    const begun = await e.run('test.scope.begin', { name: 'Next' });
    expect(begun).toMatchObject({ ok: true, value: { name: 'Next', previousLeftovers: ended.leftovers } });
    expect(ended.leftovers).toEqual(foreign ? [{ description: 'signal.force A', reason: 'changed by another writer' }] : []);
    expect(e.scope.lastEnd).toBeNull();
    await e.scope.abort('error');
  });

  it('leaves a scenario overlay authoritative when releasing a scoped force', async () => {
    const e = await setup();
    e.store.setScenarioFault('A', constantOverlay(true));
    await e.force('A', false);
    await e.scope.end(e.token);
    expect(e.store.isScenarioFaulted('A')).toBe(true);
    expect(e.store.get('A')).toBe(true);
    expect(e.store.isForced('A')).toBe(false);
  });
  it('books each signal once and restores original values in reverse booking order', async () => {
    const e = await setup();
    await e.force('A', true); await e.force('B', 4); await e.force('A', false); await e.force('A', true);
    const result = await e.scope.end(e.token);
    expect(result).toMatchObject({ reverted: ['signal.force B', 'signal.force A'], leftovers: [] });
    expect(e.store.get('A')).toBe(false); expect(e.store.get('B')).toBe(2);
    expect(e.store.getForced().size).toBe(0);
  });

  it('restores an existing pin, settles once and reopens without a second booking', async () => {
    const e = await setup();
    e.store.forceSignal('B', 7);
    await e.force('B', 9);
    expect(await e.run('signal.unforce', { name: 'B', scope: e.token })).toMatchObject({ ok: true, value: { released: true, booked: true } });
    expect(e.store.getForcedValue('B')).toBe(7);
    await e.force('B', 11);
    expect((await e.scope.end(e.token)).reverted).toEqual(['signal.force B']);
    expect(e.store.getForcedValue('B')).toBe(7);
  });

  it('settles a released booking without reverting twice or reporting leftovers', async () => {
    const e = await setup();
    await e.force('A', true);
    await e.run('signal.unforce', { name: 'A', scope: e.token });
    const revision = e.store.forceRevision('A');
    expect((await e.scope.end(e.token)).leftovers).toEqual([]);
    expect(e.store.forceRevision('A')).toBe(revision);
    expect(e.store.isForced('A')).toBe(false);
  });

  it('scoped release leaves human pins alone and reports changed bookings', async () => {
    const e = await setup();
    e.store.forceSignal('Human', true);
    await e.force('A', true); await e.force('B', 4);
    e.store.forceSignal('B', 4);
    expect(await e.run('signal.unforce', { name: 'Human', scope: e.token })).toMatchObject({ ok: false, reason: 'signal is forced by another writer' });
    expect(await e.run('signal.unforce', { name: 'B', scope: e.token })).toMatchObject({ ok: false, reason: 'changed by another writer' });
    expect(await e.run('signal.unforceAll', { scope: e.token })).toMatchObject({ ok: true, value: {
      released: ['A'], skipped: [{ name: 'B', reason: 'changed by another writer' }], booked: true,
    } });
    expect(e.store.isForced('Human')).toBe(true); expect(e.store.isForced('A')).toBe(false);
    await e.scope.end(e.token);
    expect(await e.run('signal.unforceAll')).toMatchObject({ ok: true, value: { booked: false } });
    expect(e.store.getForced().size).toBe(0);
  });

  it.each([
    { reason: 'error', title: 'reverts on error' },
    { reason: 'model-cleared', title: 'reverts on model-cleared' },
    { reason: 'pagehide', title: 'pagehide reverts the store; transmission depends on the next tick' },
  ] as const)('$title', async ({ reason }) => {
    const e = await setup();
    await e.force('A', true); await e.force('B', 4);
    if (reason === 'error') await e.scope.abort('error');
    else if (reason === 'model-cleared') { e.clear(); await Promise.resolve(); await Promise.resolve(); }
    else globalThis.dispatchEvent(new Event('pagehide'));
    expect(e.scope.lastEnd).toMatchObject({ reason, leftovers: [] });
    for (const name of ['A', 'B', 'Human', 'Text']) expect(e.store.isForced(name)).toBe(false);
    expect(e.store.get('A')).toBe(false); expect(e.store.get('B')).toBe(2);
  });

  it('refuses View-Lock, unknown names and wrong types without writes', async () => {
    const e = await setup();
    const spy = vi.spyOn(e.store, 'forceSignal');
    const release = vi.spyOn(e.store, 'unforce');
    const releaseAll = vi.spyOn(e.store, 'unforceAll');
    const unlock = setViewLockPolicy({ disableForce: true }); cleanup.push(unlock);
    for (const id of ['signal.force', 'signal.unforce', 'signal.unforceAll']) {
      expect(await e.run(id, { name: 'A', value: true })).toMatchObject({ ok: false, reason: expect.stringContaining('View-Lock') });
    }
    unlock();
    for (const [name, value] of [['Missing', true], ['A', 1], ['B', Infinity], ['B', NaN], ['B', '4'], ['Text', false]]) {
      expect(await e.run('signal.force', { name, value })).toMatchObject({ ok: false });
    }
    expect(await e.run('signal.unforce', { name: 'Missing' })).toMatchObject({ ok: false });
    expect(spy).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled(); expect(releaseAll).not.toHaveBeenCalled();
    await e.scope.end(e.token);
  });

  it('keeps status and registry events free of tokens and hides the open name', async () => {
    const e = await setup();
    await e.force('A', true);
    const status = await e.run('test.scope.status');
    expect(status).toMatchObject({ ok: true, value: { open: true, lastEnd: null, forced: [{ name: 'A', value: true }] } });
    expect(JSON.stringify(status)).not.toContain(e.token);
    expect(JSON.stringify(status)).not.toContain('Private open scope name');
    e.store.forceSignal('A', true);
    await e.scope.abort('error');
    expect(await e.run('test.scope.status')).toMatchObject({ ok: true, value: { open: false, lastEnd: { reason: 'error', leftovers: [{ reason: 'changed by another writer' }] } } });
    expect(JSON.stringify(e.events)).not.toContain(e.token);
  });

  it('refuses an owning token while the scope closes', async () => {
    const e = await setup();
    let resolve!: () => void;
    e.scope.book(e.token, { description: 'wait', stillMine: () => true, revert: () => new Promise<void>(yes => { resolve = yes; }) });
    const ended = e.scope.end(e.token);
    expect(await e.force('A', true)).toMatchObject({ ok: false });
    resolve(); await ended;
    expect(e.store.isForced('A')).toBe(false);
  });
});
const signalName = 'ScopeTestInput';
const dt = 1 / 60;
const sockets: RecordingSocket[] = [];
const interfaces: RecordingInterface[] = [];

class RecordingSocket implements WebSocketLike {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static writeReconcile = false;
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  readonly sent: string[] = [];

  constructor(_url: string) {
    sockets.push(this);
    queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); });
  }

  send(raw: string): void {
    this.sent.push(raw);
    const frame = JSON.parse(raw);
    if (frame.type === 'import_request') {
      queueMicrotask(() => this.message({
        type: 'import_answer', version: 2,
        signals: { [signalName]: false },
        signalTypes: { [signalName]: 'PLCInputBool' },
        capabilities: { writeReconcile: RecordingSocket.writeReconcile },
      }));
    } else if (frame.type === 'subscribe') {
      this.message({ type: 'snapshot', version: 2, signals: { [signalName]: false } });
    } else if (frame.type === 'resync_begin') {
      queueMicrotask(() => this.message({ type: 'resync_ready', requestId: frame.requestId, ok: true }));
    } else if (frame.type === 'resync_end') {
      queueMicrotask(() => this.message({ type: 'resync_result', requestId: frame.requestId, ok: true, interfaces: [] }));
    }
  }

  close(): void { this.readyState = 3; }
  message(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
  frames(): unknown[] { return this.sent.map(raw => JSON.parse(raw)); }
}

class RecordingInterface extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;

  attach(store: SignalStore): void {
    this.signalStore = store;
    this.signalWriter = store.createWriter(`interface:${this.id}`, 'interface');
  }

  // The production inline port owns the real SignalTransport. Only the socket is fake;
  // synchronous port delivery also makes the negative wire assertions deterministic.
  protected override createPort(): TransportPort { return writeRuntime.createInlinePort(); }
}

async function ticks(iface: RecordingInterface): Promise<void> {
  // Drain incoming coalescing and run several PRE/POST cycles, without another writer.
  // No heartbeat is due within this window. Socket sends and port posts are synchronous.
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(32);
    iface.onFixedUpdatePre(dt);
    iface.onFixedUpdatePost(dt);
  }
}

async function connect(writeReconcile: boolean): Promise<{ store: SignalStore; iface: RecordingInterface; socket: RecordingSocket }> {
  vi.stubGlobal('WebSocket', RecordingSocket);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  RecordingSocket.writeReconcile = writeReconcile;
  const store = new SignalStore();
  const iface = new RecordingInterface();
  interfaces.push(iface);
  iface.attach(store);
  await iface.connect({ ...INTERFACE_DEFAULTS, wsAddress: 'localhost', wsPort: 7000 });
  await ticks(iface);
  const socket = sockets.at(-1)!;

  expect(iface.discoveredSignals).toEqual([
    { name: signalName, type: 'bool', direction: 'input', initialValue: false },
  ]);
  expect(store.getType(signalName)).toBe('PLCInputBool');
  expect(store.get(signalName)).toBe(false);
  expect(store.isForced(signalName)).toBe(false);
  // Exclude handshake and initial reconciliation from the operation under observation.
  socket.sent.length = 0;
  return { store, iface, socket };
}



describe('scoped regular-value transmission over the real interface', () => {
  it.each([false, true])('restores a regular value with data frames (reconcile=%s)', async reconcile => {
    cleanup.push(() => {
      for (const iface of interfaces.splice(0)) iface.dispose();
      sockets.length = 0;
    });
    const { store, iface, socket } = await connect(reconcile);
    const e = await setup(store);
    expect(await e.force(signalName, true)).toMatchObject({ ok: true });
    await ticks(iface);
    expect(socket.frames()).toEqual([{ type: 'data', version: 2, signals: { [signalName]: true } }]);
    socket.sent.length = 0;
    await e.scope.end(e.token);
    await ticks(iface);
    expect(socket.frames()).toEqual([{ type: 'data', version: 2, signals: { [signalName]: false } }]);
    expect(store.isForced(signalName)).toBe(false);
  });

  it('sends no extra frame when the remembered regular value equals the force', async () => {
    cleanup.push(() => {
      for (const iface of interfaces.splice(0)) iface.dispose();
      sockets.length = 0;
    });
    const { store, iface, socket } = await connect(false);
    const e = await setup(store);
    await e.force(signalName, false);
    await ticks(iface);
    await e.scope.end(e.token);
    await ticks(iface);
    expect(socket.frames()).toEqual([]);
    expect(store.isForced(signalName)).toBe(false);
  });
});
