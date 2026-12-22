// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2500 Phase 1: the registry's implementation seam. `invalidateImpl` drops a cached
 * implementation (also a cached null) and bumps the id's implementation generation, so a load that
 * settles under an older generation is neither cached nor run; `availableNow` makes enabled(),
 * execute() and the web_commands discovery answer `unavailable` without loading anything.
 * Controllable promises only, no wall clock.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  COMMAND_LOADING_REASON, COMMAND_RELOADING_REASON, CommandRegistry, commandRegistry, type CommandImpl,
} from '../src/core/hmi/rv-command-registry';
import {
  AI_COMMAND_IDS, AI_PROMPT, AI_UNAVAILABLE_REASON, aiCommandImplsAre, ensureAiCommandsRegistered, setAiCommandImpls,
} from '../src/core/hmi/ai-command-descriptors';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
afterEach(() => vi.restoreAllMocks());

/** Registry listeners are told once per macrotask (LOP #769); this awaits that notification. */
const nextTask = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const okImpl = (tag: string): CommandImpl<never, unknown> => ({ enabled: () => true, run: () => tag });

function registerLazy(registry: CommandRegistry, impl: () => Promise<CommandImpl<never, unknown> | null>) {
  const loader = vi.fn(impl);
  registry.register<never, unknown>({
    id: 't.seam', label: 't', readOnly: false, scope: 'none', available: true, unavailableReason: 'gone',
    argsSchema: {}, impl: loader,
  });
  return loader;
}

describe('registry: invalidateImpl + implementation generation', () => {
  it('uses the specified reload reason', () => {
    expect(COMMAND_RELOADING_REASON).toBe('The command is being reloaded - try again');
  });

  it('drops a cached implementation: the next execute asks the loader again', async () => {
    const registry = new CommandRegistry();
    let current = okImpl('first');
    const loader = registerLazy(registry, () => Promise.resolve(current));
    expect(await registry.execute('t.seam', {}, { origin: 'ui', viewer })).toEqual({ ok: true, value: 'first' });
    current = okImpl('second');
    expect(await registry.execute('t.seam', {}, { origin: 'ui', viewer })).toEqual({ ok: true, value: 'first' });
    registry.invalidateImpl('t.seam');
    expect(await registry.execute('t.seam', {}, { origin: 'ui', viewer })).toEqual({ ok: true, value: 'second' });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('drops a cached null: unavailable -> attach -> works', async () => {
    const registry = new CommandRegistry();
    let current: CommandImpl<never, unknown> | null = null;
    registerLazy(registry, () => Promise.resolve(current));
    expect(await registry.execute('t.seam', {}, { origin: 'ui', viewer })).toMatchObject({ ok: false, kind: 'unavailable' });
    current = okImpl('attached');
    registry.invalidateImpl('t.seam');
    expect(await registry.execute('t.seam', {}, { origin: 'ui', viewer })).toEqual({ ok: true, value: 'attached' });
  });

  it('notifies subscribers; an unknown id is a harmless no-op', async () => {
    const registry = new CommandRegistry();
    const listener = vi.fn();
    registry.subscribe(listener);
    const version = registry.getSnapshot();
    registry.invalidateImpl('nobody.registered');
    expect(registry.getSnapshot()).toBe(version + 1); // the snapshot moves at once
    await nextTask();
    expect(listener).toHaveBeenCalledOnce();
    expect(registry.get('nobody.registered')).toBeUndefined();
  });

  it('coalesces a burst of bumps into one notification (editor switch, 05.12.2026)', async () => {
    const registry = new CommandRegistry();
    const listener = vi.fn();
    registry.subscribe(listener);
    for (let i = 0; i < 200; i++) registry.invalidateImpl(`burst.${i}`);
    expect(listener).not.toHaveBeenCalled();
    await nextTask();
    expect(listener).toHaveBeenCalledOnce();
    expect(registry.getSnapshot()).toBe(200);
  });

  it('coalesces bumps from separate microtasks into one notification (preload completions, LOP #769)', async () => {
    // Each preload completion resolves in its own promise microtask. A notify per microtask
    // forced one SyncLane re-render per completion and React gave up after 50 nested commits.
    const registry = new CommandRegistry();
    const listener = vi.fn();
    registry.subscribe(listener);
    for (let i = 0; i < 120; i++) { await Promise.resolve(); registry.invalidateImpl(`completion.${i}`); }
    expect(listener).not.toHaveBeenCalled();
    await nextTask();
    expect(listener).toHaveBeenCalledOnce();
    expect(registry.getSnapshot()).toBe(120);
  });

  it('a load pending across an ATTACH neither caches its null nor answers with it (one retry)', async () => {
    const registry = new CommandRegistry();
    const first = deferred<CommandImpl<never, unknown> | null>();
    let calls = 0;
    registerLazy(registry, () => (++calls === 1 ? first.promise : Promise.resolve(okImpl('after-attach'))));
    const pending = registry.execute('t.seam', {}, { origin: 'ui', viewer });
    registry.invalidateImpl('t.seam'); // attach happens while the first load is out
    first.resolve(null); // the old load settles with "no implementation"
    expect(await pending).toEqual({ ok: true, value: 'after-attach' });
    expect(calls).toBe(2);
    // and the stale null was never cached
    expect(registry.enabled('t.seam', {}, viewer)).toBe(true);
  });

  it('a load pending across a DETACH never runs the detached implementation', async () => {
    const registry = new CommandRegistry();
    const first = deferred<CommandImpl<never, unknown> | null>();
    const detached = vi.fn(() => 'must-not-run');
    let calls = 0;
    registerLazy(registry, () => (++calls === 1 ? first.promise : Promise.resolve(null)));
    const pending = registry.execute('t.seam', {}, { origin: 'ui', viewer });
    registry.invalidateImpl('t.seam'); // detach
    first.resolve({ enabled: () => true, run: detached });
    expect(await pending).toMatchObject({ ok: false, kind: 'unavailable', reason: 'gone' });
    expect(detached).not.toHaveBeenCalled();
  });

  it('a load pending across detach AND re-attach answers with the re-attached one; two stale loads -> unavailable', async () => {
    const registry = new CommandRegistry();
    const loads = [deferred<CommandImpl<never, unknown> | null>(), deferred<CommandImpl<never, unknown> | null>()];
    const retryStarted = deferred<void>();
    let calls = 0;
    registerLazy(registry, () => {
      calls++;
      if (calls === 2) retryStarted.resolve(undefined);
      return calls <= 2 ? loads[calls - 1]!.promise : Promise.resolve(okImpl('third'));
    });
    const pending = registry.execute('t.seam', {}, { origin: 'ui', viewer });
    registry.invalidateImpl('t.seam'); // detach
    loads[0]!.resolve(okImpl('old')); // stale: discarded, retry starts load #2
    await retryStarted.promise;
    expect(calls).toBe(2);
    registry.invalidateImpl('t.seam'); // re-attach while the retry is out
    loads[1]!.resolve(null); // stale again: bounded, no third try for this execute
    expect(await pending).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(calls).toBe(2);
    // the next dispatch sees the re-attached implementation
    expect(await registry.execute('t.seam', {}, { origin: 'ui', viewer })).toEqual({ ok: true, value: 'third' });
  });

  it('a load started before _resetForTest cannot cache after it', async () => {
    const registry = new CommandRegistry();
    const first = deferred<CommandImpl<never, unknown> | null>();
    const loader = registerLazy(registry, () => first.promise);
    const pending = registry.preload(['t.seam']);
    expect(loader).toHaveBeenCalledOnce();
    registry._resetForTest();
    expect(registry.enabled('t.seam', {}, viewer)).toEqual({ reason: COMMAND_LOADING_REASON });
    first.resolve(okImpl('before-reset'));
    await pending;
    expect(registry.enabled('t.seam', {}, viewer)).toEqual({ reason: COMMAND_LOADING_REASON });
  });

  it('_resetForTest re-seeds eager implementations for synchronous enabled() and clicks', async () => {
    const registry = new CommandRegistry();
    const run = vi.fn(() => 'eager');
    const eagerImpl = { enabled: () => true as const, run };
    const loader = vi.fn(async () => eagerImpl);
    registry.register({
      id: 't.eager', label: 't', readOnly: false, scope: 'none', available: true, unavailableReason: 'gone',
      argsSchema: {}, impl: loader, eagerImpl,
    });
    registry.invalidateImpl('t.eager');
    registry._resetForTest();
    expect(registry.enabled('t.eager', {}, viewer)).toBe(true);
    const pending = registry.execute('t.eager', {}, { origin: 'ui', viewer });
    expect(run).toHaveBeenCalledOnce();
    expect(await pending).toEqual({ ok: true, value: 'eager' });
    expect(loader).not.toHaveBeenCalled();
  });
});

type LoadAccess = { _loadImpl(id: string): Promise<unknown> };

/** Invalidate after the loader validates its result, before the consumer resumes. */
function atHandoff(registry: CommandRegistry, change: () => void): void {
  const access = registry as unknown as LoadAccess;
  const load = access._loadImpl.bind(registry);
  vi.spyOn(access, '_loadImpl').mockImplementationOnce((id) => {
    const pending = load(id);
    void pending.then(change);
    return pending;
  });
}

const trackedImpl = (tag: string) => ({
  enabled: vi.fn(() => true as const),
  run: vi.fn(() => tag),
  resolveArgs: vi.fn(() => ({ resolvedBy: tag })),
});

function raceFixture() {
  const registry = new CommandRegistry();
  const first = deferred<CommandImpl | null>();
  const old = trackedImpl('old');
  let holder: CommandImpl | null = old;
  const loader = vi.fn(() => Promise.resolve(holder)).mockImplementationOnce(() => first.promise);
  const dispose = registry.register({
    id: 't.seam', label: 't', readOnly: false, scope: 'none', available: true,
    unavailableReason: 'gone', argsSchema: {}, impl: loader,
  });
  return { registry, first, old, loader, dispose, clear: () => { holder = null; } };
}

const consumers = [
  ['execute', (registry: CommandRegistry) => registry.execute('t.seam', {}, { origin: 'ui', viewer })],
  ['prepare', (registry: CommandRegistry) => registry.prepare('t.seam', { handle: null, selection: [] }, {}, viewer)],
] as const;

describe.each(consumers)('%s: final consumer generation and registration identity', (name, consume) => {
  const success = (tag: string) => name === 'execute'
    ? { ok: true, value: tag }
    : { ok: true, args: { resolvedBy: tag }, resolved: true };

  it('uses the seeded replacement when invalidation lands at the handoff', async () => {
    const f = raceFixture();
    const replacement = trackedImpl('new');
    atHandoff(f.registry, () => f.registry.invalidateImpl('t.seam', replacement as unknown as CommandImpl<never, unknown>));
    const pending = consume(f.registry);
    f.first.resolve(f.old);
    expect(await pending).toEqual(success('new'));
    expect(f.old.enabled).not.toHaveBeenCalled();
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.old.resolveArgs).not.toHaveBeenCalled();
    expect(name === 'execute' ? replacement.run : replacement.resolveArgs).toHaveBeenCalledOnce();
    expect(f.loader).toHaveBeenCalledOnce();
  });

  it('answers unavailable when the holder is cleared at the handoff', async () => {
    const f = raceFixture();
    atHandoff(f.registry, () => { f.clear(); f.registry.invalidateImpl('t.seam'); });
    const pending = consume(f.registry);
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unavailable', reason: 'gone' });
    expect(f.old.enabled).not.toHaveBeenCalled();
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.old.resolveArgs).not.toHaveBeenCalled();
    expect(f.loader).toHaveBeenCalledTimes(2);
  });

  it('answers unknown when the descriptor is removed during the pending load', async () => {
    const f = raceFixture();
    const pending = consume(f.registry);
    f.dispose();
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unknown', reason: 'Unknown command: t.seam' });
    expect(f.old.enabled).not.toHaveBeenCalled();
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.old.resolveArgs).not.toHaveBeenCalled();
    expect(f.registry.get('t.seam')).toBeUndefined();
  });

  it('refuses a replaced descriptor during the pending load; the next call uses the new registration', async () => {
    const f = raceFixture();
    const replacement = trackedImpl('new');
    const pending = consume(f.registry);
    const desc = { ...f.registry.get('t.seam')!, eagerImpl: replacement, impl: async () => replacement };
    f.registry.register(desc);
    f.dispose(); // An old registration's disposer must leave the new generation alone.
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unavailable', reason: COMMAND_RELOADING_REASON });
    expect(f.old.enabled).not.toHaveBeenCalled();
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.old.resolveArgs).not.toHaveBeenCalled();
    expect(replacement.run).not.toHaveBeenCalled();
    expect(replacement.resolveArgs).not.toHaveBeenCalled();
    expect(f.registry.get('t.seam')).toBe(desc);
    expect(await consume(f.registry)).toEqual(success('new'));
  });

  it('does not load the new descriptor when replacement happens during a pending load', async () => {
    const f = raceFixture();
    const replacement = trackedImpl('new');
    const loader = vi.fn(async () => replacement);
    const pending = consume(f.registry);
    f.registry.register({ ...f.registry.get('t.seam')!, impl: loader });
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unavailable', reason: COMMAND_RELOADING_REASON });
    expect(loader).not.toHaveBeenCalled();
    expect(f.old.enabled).not.toHaveBeenCalled();
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.old.resolveArgs).not.toHaveBeenCalled();
    expect(replacement.run).not.toHaveBeenCalled();
    expect(replacement.resolveArgs).not.toHaveBeenCalled();
    expect(await consume(f.registry)).toEqual(success('new'));
    expect(loader).toHaveBeenCalledOnce();
  });
});

/** plan-2706 (Gate R1 #5): the same race with the registration released by its owner. */
function ownedRaceFixture(owner = 'plugin.p') {
  const registry = new CommandRegistry();
  const first = deferred<CommandImpl | null>();
  const old = trackedImpl('old');
  const loader = vi.fn(() => Promise.resolve(old as CommandImpl | null)).mockImplementationOnce(() => first.promise);
  const desc = {
    id: 't.seam', label: 't', readOnly: false, scope: 'none' as const, available: true,
    unavailableReason: 'gone', argsSchema: {}, impl: loader,
  };
  registry.register(desc, { owner });
  return { registry, first, old, loader, desc, owner };
}

describe.each(consumers)('%s: owner release during a pending implementation import (plan-2706)', (_name, consume) => {
  it.each([[false], [true]])('park=%s answers unknown, never runs the old body and caches nothing', async (park) => {
    const f = ownedRaceFixture();
    let told = 0;
    f.registry.subscribe(() => { told++; });
    const pending = consume(f.registry);
    expect(f.registry.releaseOwner(f.owner, { park })).toBe(1);
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unknown', reason: 'Unknown command: t.seam' });
    expect(f.old.enabled).not.toHaveBeenCalled();
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.old.resolveArgs).not.toHaveBeenCalled();
    expect(f.registry.get('t.seam')).toBeUndefined();
    expect((f.registry as unknown as { _impls: Map<string, unknown> })._impls.has('t.seam')).toBe(false);
    await nextTask();
    expect(told).toBeGreaterThan(0);
  });

  it('a re-registration after a parked release loads afresh and runs', async () => {
    const f = ownedRaceFixture();
    const pending = consume(f.registry);
    f.registry.releaseOwner(f.owner, { park: true });
    const fresh = trackedImpl('new');
    f.registry.register({ ...f.desc, impl: async () => fresh }, { owner: f.owner });
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unavailable', reason: COMMAND_RELOADING_REASON });
    expect(f.old.run).not.toHaveBeenCalled();
    const again = await consume(f.registry);
    expect(again.ok).toBe(true);
  });

  it("D7: an owner change during the load survives the old owner's release", async () => {
    const f = ownedRaceFixture('plugin.a');
    const pending = consume(f.registry);
    const replacement = trackedImpl('new');
    const takeover = { ...f.desc, impl: async () => replacement };
    f.registry.register(takeover, { owner: 'plugin.b' });
    expect(f.registry.releaseOwner('plugin.a')).toBe(0);
    f.first.resolve(f.old);
    expect(await pending).toEqual({ ok: false, kind: 'unavailable', reason: COMMAND_RELOADING_REASON });
    expect(f.old.run).not.toHaveBeenCalled();
    expect(f.registry.get('t.seam')).toBe(takeover);
    const again = await consume(f.registry);
    expect(again.ok).toBe(true);
  });
});

describe('registry: availableNow', () => {
  it('enabled(), execute() and prepare() answer unavailable without loading anything', async () => {
    const registry = new CommandRegistry();
    let attached = false;
    const loader = vi.fn(() => Promise.resolve(okImpl('x')));
    registry.register<never, unknown>({
      id: 't.now', label: 't', readOnly: false, scope: 'none', available: true, unavailableReason: 'not attached',
      argsSchema: {}, impl: loader, availableNow: () => attached,
    });
    expect(registry.enabled('t.now', {}, viewer)).toEqual({ reason: 'not attached' });
    expect(await registry.execute('t.now', {}, { origin: 'mcp', viewer })).toMatchObject({ ok: false, kind: 'unavailable', reason: 'not attached' });
    expect(await registry.prepare('t.now', { handle: null, selection: [] }, {}, viewer)).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(loader).not.toHaveBeenCalled();
    attached = true;
    expect(await registry.execute('t.now', {}, { origin: 'mcp', viewer })).toEqual({ ok: true, value: 'x' });
  });
});

describe('AI descriptors: web_commands availability before attach / after detach / after re-attach', () => {
  const listed = async () => {
    const answer = JSON.parse(await new McpCommandTools(() => undefined).webCommands('ai.')) as {
      commands: Array<{ id: string; available: boolean; unavailableReason?: string }>;
    };
    return Object.fromEntries(answer.commands.map((row) => [row.id, row]));
  };

  it('is known and unavailable, works after attach, unavailable after detach, works after re-attach', async () => {
    ensureAiCommandsRegistered(commandRegistry);
    ensureAiCommandsRegistered(commandRegistry); // idempotent
    const before = await listed();
    for (const id of AI_COMMAND_IDS) expect(before[id]).toMatchObject({ available: false, unavailableReason: AI_UNAVAILABLE_REASON });
    expect(await commandRegistry.execute(AI_PROMPT, { prompt: 'x' }, { origin: 'mcp', viewer }))
      .toMatchObject({ ok: false, kind: 'unavailable', reason: AI_UNAVAILABLE_REASON });

    const impls = Object.fromEntries(AI_COMMAND_IDS.map((id) => [id, okImpl(`${id}:1`)]));
    setAiCommandImpls(commandRegistry, impls);
    // seeded: answers synchronously right after attach, like an eagerImpl
    expect(commandRegistry.enabled(AI_PROMPT, {}, viewer)).toBe(true);
    expect((await listed())[AI_PROMPT]).toMatchObject({ available: true });
    expect(await commandRegistry.execute(AI_PROMPT, {}, { origin: 'mcp', viewer })).toEqual({ ok: true, value: 'ai.prompt:1' });

    setAiCommandImpls(commandRegistry, null);
    expect((await listed())[AI_PROMPT]).toMatchObject({ available: false });
    expect(await commandRegistry.execute(AI_PROMPT, {}, { origin: 'mcp', viewer })).toMatchObject({ ok: false, kind: 'unavailable' });

    setAiCommandImpls(commandRegistry, Object.fromEntries(AI_COMMAND_IDS.map((id) => [id, okImpl(`${id}:2`)])));
    expect((await listed())[AI_PROMPT]).toMatchObject({ available: true });
    expect(await commandRegistry.execute(AI_PROMPT, {}, { origin: 'mcp', viewer })).toEqual({ ok: true, value: 'ai.prompt:2' });
    setAiCommandImpls(commandRegistry, null);
  });

  it('keeps attachments per registry and seeds synchronous clicks without eagerImpl', async () => {
    const registry = new CommandRegistry();
    const other = new CommandRegistry();
    ensureAiCommandsRegistered(registry);
    ensureAiCommandsRegistered(other);
    const run = vi.fn(() => 'attached');
    const impls = { [AI_PROMPT]: { enabled: () => true as const, run } };
    setAiCommandImpls(registry, impls);
    expect(aiCommandImplsAre(registry, impls)).toBe(true);
    expect(aiCommandImplsAre(other, impls)).toBe(false);
    expect(other.enabled(AI_PROMPT, {}, viewer)).toEqual({ reason: AI_UNAVAILABLE_REASON });
    expect(registry.get(AI_PROMPT)?.eagerImpl).toBeUndefined();
    const pending = registry.execute(AI_PROMPT, {}, { origin: 'ui', viewer });
    expect(run).toHaveBeenCalledOnce();
    expect(await pending).toEqual({ ok: true, value: 'attached' });
    setAiCommandImpls(registry, null);
    expect(aiCommandImplsAre(registry, impls)).toBe(false);
  });
});
