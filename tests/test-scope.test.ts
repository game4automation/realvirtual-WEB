// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestScope, testScopeOf } from '../src/core/testing/rv-test-scope';
import type { ScopeBooking, TestScopeViewerLike } from '../src/core/testing/rv-test-scope';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { ensureTestScopeCommandsRegistered } from '../src/core/testing/test-scope-command-descriptors';

function booking(description = 'Change'): ScopeBooking {
  return { description, stillMine: () => true, revert: vi.fn() };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function viewerDouble() {
  const listeners = new Set<(...args: unknown[]) => void>();
  const viewer: TestScopeViewerLike = {
    on: (_event, cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { viewer, listeners, emit: () => { for (const cb of listeners) cb(); } };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('TestScope', () => {
  it('enforces ownership, refuses concurrent runs, and books nothing without scope', async () => {
    const scope = new TestScope();
    expect(scope.name).toBeNull();
    const token = scope.begin('Run');
    expect(scope.owns(token)).toBe(true);
    expect(scope.owns(undefined)).toBe(false);
    expect(() => scope.begin('Other')).toThrow('Another run');
    expect(scope.book(undefined, booking())).toBe(false);
    expect(() => scope.book('foreign', booking())).toThrow('token');
    await expect(scope.end('foreign')).rejects.toMatchObject({ code: 'bad-token' });
    expect(scope.isOpen).toBe(true);
    expect(await scope.end(token)).toMatchObject({ reverted: [], leftovers: [] });
    await expect(scope.end(token)).rejects.toMatchObject({ code: 'no-scope' });
    expect(() => scope.book(token, booking())).toThrow('No test scope');
    const next = scope.begin('Next');
    expect(next).not.toBe(token);
    await scope.end(next);
  });

  it('reverts 1000 bookings exactly once in reverse order', async () => {
    const scope = new TestScope();
    const token = scope.begin('Many');
    const calls: number[] = [];
    for (let i = 0; i < 1000; i++) scope.book(token, {
      description: String(i), stillMine: () => true, revert: () => { calls.push(i); },
    });
    const result = await scope.end(token);
    expect(calls).toEqual(Array.from({ length: 1000 }, (_, i) => 999 - i));
    expect(result.reverted).toEqual(calls.map(String));
    expect(await scope.abort('error')).toBeNull();
    expect(calls).toHaveLength(1000);
  });

  it('preserves foreign changes and continues after throwing ownership checks and reverts', async () => {
    const scope = new TestScope();
    const token = scope.begin('Run');
    const first = booking('First');
    const foreign = { ...booking('Foreign'), stillMine: () => false };
    scope.book(token, first);
    scope.book(token, foreign);
    for (const method of ['revert', 'stillMine'] as const) scope.book(token, {
      ...booking(method), [method]: () => { throw new Error(method); },
    });
    const result = await scope.abort('error');
    expect(result?.reverted).toEqual(['First']);
    expect(result?.leftovers).toEqual([
      { description: 'stillMine', reason: 'revert failed: stillMine' },
      { description: 'revert', reason: 'revert failed: revert' },
      { description: 'Foreign', reason: 'changed by another writer' },
    ]);
    expect(foreign.revert).not.toHaveBeenCalled();
    expect(first.revert).toHaveBeenCalledOnce();
  });

  it.each([false, true])('awaits serial rollback with delayed rejection=%s and contains reentrancy', async reject => {
    const scope = new TestScope();
    const token = scope.begin('Run');
    const pending = deferred();
    const first = booking('First');
    scope.book(token, first);
    scope.book(token, { description: 'Pending', stillMine: () => true, revert: async () => {
      expect(scope.isOpen).toBe(false);
      expect(scope.isClosing).toBe(true);
      expect(() => scope.begin('Other')).toThrow('still closing');
      expect(scope.book(token, booking())).toBe(false);
      expect(await scope.abort('error')).toBeNull();
      expect(await scope.end(token)).toMatchObject({ reverted: [] });
      await pending.promise;
    } });
    const ended = scope.end(token);
    expect(scope.lastEnd).toBeNull();
    expect(first.revert).not.toHaveBeenCalled();
    // Let the reentrant asynchronous checks reach the deferred rollback.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    if (reject) pending.reject(new Error('delayed'));
    else pending.resolve();
    const result = await ended;
    expect(result.reverted).toEqual(reject ? ['First'] : ['Pending', 'First']);
    expect(result.leftovers).toEqual(reject ? [{ description: 'Pending', reason: 'revert failed: delayed' }] : []);
    expect(scope.isClosing).toBe(false);
    expect(scope.lastEnd).toBe(result);
    expect(scope.lastEnd).toBe(result);
    await scope.end(scope.begin('Next'));
  });

  it('keeps model-clear results until begin and releases listeners across repeated model changes', async () => {
    const env = viewerDouble();
    const scope = new TestScope(env.viewer);
    for (let i = 0; i < 20; i++) {
      scope.begin('Run');
      expect(scope.lastEnd).toBeNull();
      expect(env.listeners.size).toBe(1);
      env.emit();
      expect(env.listeners.size).toBe(0);
      // Empty rollback completes synchronously, even though abort returns a Promise.
      expect(scope.lastEnd?.reason).toBe('model-cleared');
      expect(scope.lastEnd).toBe(scope.lastEnd);
    }
    const token = scope.begin('Pending clear');
    const pending = deferred();
    scope.book(token, { ...booking(), revert: () => pending.promise });
    env.emit();
    expect(scope.isClosing).toBe(true);
    expect(env.listeners.size).toBe(0);
    expect(() => scope.begin('Other')).toThrow('closing');
    pending.resolve();
    await vi.waitFor(() => expect(scope.lastEnd?.reason).toBe('model-cleared'));
  });

  it('uses only confirmed synchronous rollback on pagehide and detaches its listener', () => {
    const add = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal('addEventListener', add);
    vi.stubGlobal('removeEventListener', remove);
    const scope = new TestScope();
    const token = scope.begin('Run');
    const asyncOnly = booking('Async only');
    const sync = { ...booking('Sync'), revertSync: vi.fn() };
    const foreign = { ...booking('Foreign'), stillMine: () => false, revertSync: vi.fn() };
    const failed = { ...booking('Failed'), revertSync: () => { throw new Error('failed'); } };
    for (const change of [asyncOnly, sync, foreign, failed]) scope.book(token, change);
    const listener = add.mock.calls[0][1] as () => void;
    listener();
    expect(scope.lastEnd).toMatchObject({ reason: 'pagehide', reverted: ['Sync'], leftovers: [
      { description: 'Failed', reason: 'not reverted on pagehide' },
      { description: 'Foreign', reason: 'not reverted on pagehide' },
      { description: 'Async only', reason: 'not reverted on pagehide' },
    ] });
    expect(asyncOnly.revert).not.toHaveBeenCalled();
    expect(sync.revert).not.toHaveBeenCalled();
    expect(sync.revertSync).toHaveBeenCalledOnce();
    expect(foreign.revertSync).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('pagehide', listener);
    const last = scope.lastEnd;
    expect(scope.abortSync('pagehide')).toBeNull();
    expect(scope.lastEnd).toBe(last);
    const next = scope.begin('Next');
    expect(scope.lastEnd).toBeNull();
    scope.abortSync('pagehide');
    expect(next).not.toBe(token);
  });

  it('requires secure randomness and falls back to getRandomValues', async () => {
    const random = vi.spyOn(Math, 'random');
    const uuidFormat = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    vi.stubGlobal('crypto', undefined);
    const scope = new TestScope();
    expect(() => scope.begin('Unsafe')).toThrow('No secure random source');
    expect(scope.isOpen).toBe(false);
    expect(random).not.toHaveBeenCalled();
    let fill = 7;
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(fill++) });
    const token = scope.begin('Safe');
    expect(token).toMatch(uuidFormat);
    await scope.end(token);
    const next = scope.begin('Next');
    expect(next).toMatch(uuidFormat);
    expect(next).not.toBe(token);
    await scope.end(next);
    expect(random).not.toHaveBeenCalled();

    const randomUUID = vi.fn()
      .mockReturnValueOnce('12345678-1234-4123-8123-123456789abc')
      .mockReturnValueOnce('12345678-1234-4123-8123-123456789abd');
    vi.stubGlobal('crypto', { randomUUID });
    const nativeToken = scope.begin('Native');
    expect(nativeToken).toMatch(uuidFormat);
    await scope.end(nativeToken);
    const nativeNext = scope.begin('Native next');
    expect(nativeNext).toMatch(uuidFormat);
    expect(nativeNext).not.toBe(nativeToken);
    await scope.end(nativeNext);
    expect(randomUUID).toHaveBeenCalledTimes(2);
    expect(random).not.toHaveBeenCalled();
  });

  it('works without event APIs and returns one instance per viewer', async () => {
    vi.stubGlobal('addEventListener', undefined);
    const viewer = { on: () => undefined };
    const scope = testScopeOf(viewer);
    expect(testScopeOf(viewer)).toBe(scope);
    expect(testScopeOf({})).not.toBe(scope);
    expect((await scope.end(scope.begin('Run'))).leftovers).toEqual([]);
  });
});

describe('test scope registry commands', () => {
  async function setup() {
    const env = viewerDouble();
    const registry = new CommandRegistry();
    ensureTestScopeCommandsRegistered(registry);
    await registry.preload(['test.scope.begin', 'test.scope.end']);
    const events: unknown[] = [];
    registry.onExecuted(event => { events.push(event); });
    const opts = { origin: 'mcp' as const, viewer: env.viewer as RVViewer };
    const run = (id: string, args: unknown) => registry.execute(id, args, opts);
    return { ...env, registry, events, run };
  }

  it('redacts success and refusal events and isolates overlapping callers', async () => {
    const logs = ['log', 'warn', 'error', 'info', 'debug'].map(method =>
      vi.spyOn(console, method as 'log').mockImplementation(() => undefined));
    const env = await setup();
    const results = await Promise.all([
      env.run('test.scope.begin', { name: 'First' }), env.run('test.scope.begin', { name: 'Second' }),
    ]);
    expect(results[0].ok).toBe(true);
    expect(results[1]).toMatchObject({ ok: false, reason: expect.stringContaining('another run') });
    const token = (results[0] as { ok: true; value: { token: string } }).value.token;
    const foreign = 'foreign-secret-token';
    expect(await env.run('test.scope.end', { token: foreign })).toMatchObject({ ok: false });
    expect(testScopeOf(env.viewer).owns(token)).toBe(true);
    expect(await env.run('test.scope.end', { token })).toMatchObject({ ok: true });
    expect(await env.run('test.scope.end', { token })).toMatchObject({ ok: false });
    const serialized = JSON.stringify(env.events);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(foreign);
    const logged = JSON.stringify(logs.map(log => log.mock.calls));
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(foreign);
    expect(env.events).toHaveLength(5);
    expect(env.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'test.scope.begin', result: expect.objectContaining({ ok: true, value: '[redacted]' }) }),
      expect.objectContaining({ id: 'test.scope.begin', result: expect.objectContaining({ ok: false, reason: expect.stringContaining('another run') }) }),
      expect.objectContaining({ id: 'test.scope.end', result: expect.objectContaining({ ok: false, reason: 'The token does not belong to the open test scope.' }) }),
      expect.objectContaining({ id: 'test.scope.end', result: expect.objectContaining({ ok: true }) }),
      expect.objectContaining({ id: 'test.scope.end', result: expect.objectContaining({ ok: false, reason: 'No test scope is open.' }) }),
    ]));
    for (const event of env.events as { id: string; args: unknown }[]) {
      if (event.id === 'test.scope.end') expect(event.args).toEqual({});
    }
  });

  it.each(['model-cleared', 'pagehide'] as const)('reports automatic %s leftovers without the token', async reason => {
    const env = await setup();
    const begun = await env.run('test.scope.begin', {});
    const token = (begun as { ok: true; value: { token: string } }).value.token;
    const scope = testScopeOf(env.viewer);
    scope.book(token, { ...booking(), stillMine: () => false });
    if (reason === 'pagehide') scope.abortSync(reason);
    else await scope.abort(reason);
    const refused = await env.run('test.scope.end', { token });
    expect(refused).toMatchObject({ ok: false, reason: `No test scope is open. ended by ${reason}; 1 leftovers.` });
    expect(JSON.stringify(refused)).not.toContain(token);
    expect(JSON.stringify(env.events)).not.toContain(token);
  });

  it('refuses begin through the registry without secure randomness', async () => {
    const env = await setup();
    vi.stubGlobal('crypto', undefined);
    expect(await env.run('test.scope.begin', {})).toMatchObject({
      ok: false, reason: expect.stringContaining('No secure random source'),
    });
    expect(testScopeOf(env.viewer).isOpen).toBe(false);
    expect(env.events).toHaveLength(1);
  });

  it('awaits end and refuses begin throughout closing', async () => {
    const env = await setup();
    const begun = await env.run('test.scope.begin', {});
    const token = (begun as { ok: true; value: { token: string } }).value.token;
    const pending = deferred();
    testScopeOf(env.viewer).book(token, { ...booking(), revert: () => pending.promise });
    const ended = env.run('test.scope.end', { token });
    expect(await env.run('test.scope.begin', {})).toMatchObject({ ok: false, reason: expect.stringContaining('still closing') });
    expect(env.events).toHaveLength(2);
    pending.resolve();
    expect(await ended).toMatchObject({ ok: true, value: { reverted: ['Change'] } });
  });
});
