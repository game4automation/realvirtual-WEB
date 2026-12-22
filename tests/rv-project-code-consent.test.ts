// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * §9.9 — the per-project consent gate in front of native project code
 * (plan-718 stage 2b.3, R8).
 *
 * The three states the plan names — granted, refused, persisted — plus the two
 * that decide whether the gate is a gate at all: no dialog host mounted, and a
 * second project asking while one question is open.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { byteOriginOf, classifyByteOrigin, restoreCodeOrigin } from '../src/core/engine/rv-script-trust';
import { projectRuntimeScriptOptions } from '../src/core/project/rv-project-runtime-script';
import {
  answerCodeConsent, cancelScriptCodeConsent, codeConsent, isCodeConsentOpen,
  pendingCodeConsent, registerCodeConsentHost, requestScriptCodeConsent,
  resetCodeConsent, scriptConsentOrigins, scriptOriginConsentKey,
} from '../src/core/project/rv-code-consent';
import {
  requestProjectCodeConsent, runtimeScriptConsentFor, projectCodeConsentKey,
  answerProjectCodeConsent,
  registerProjectCodeConsentHost,
  pendingProjectCodeConsent,
  projectCodeConsent,
  hasProjectCodeConsent,
  setProjectCodeConsent,
  resetProjectCodeConsent,
  _resetProjectCodeConsentForTests,
} from '../src/core/project/rv-project-code-consent';

const ask = (projectId: string, scriptRef = 'scripts/a.ts') =>
  requestProjectCodeConsent({ projectId, projectName: projectId, scriptRef });

beforeEach(() => { _resetProjectCodeConsentForTests(); });
afterEach(() => { _resetProjectCodeConsentForTests(); });
afterEach(() => { vi.restoreAllMocks(); });

it('rechecks the load after awaiting the consent module, even with a remembered grant', async () => {
  const projectIdentity = { projectId: 'fixture', projectName: 'Fixture', sourceOrigin: null };
  setProjectCodeConsent(projectIdentity.projectId, true);
  const consent = projectRuntimeScriptOptions().runtimeScriptConsent!;
  let current = true;
  const ctx = { scriptRef: 'a.ts', jsRef: 'a.js', projectIdentity, isCurrent: () => current };
  const stale = consent(ctx);
  current = false;
  expect(await stale).toBe(false);
  expect(pendingProjectCodeConsent()).toBeNull();
  current = true;
  expect(await consent(ctx)).toBe(true);
});

it('automatic consent writes no grant and still respects explicit denial', async () => {
  const identity = { projectId: 'fixture', projectName: 'Fixture', sourceOrigin: location.origin };
  const url = location.origin + '/p/project.json';
  const blob = new Blob(['{}']);
  restoreCodeOrigin(blob, { ...classifyByteOrigin(url), digest: 'cached' }, url);
  const opening = { manifest: byteOriginOf(blob), closed: false, releases: new Set<() => void>() };
  const key = `project:${location.origin}/p/:fixture`;
  expect(await runtimeScriptConsentFor(identity, 'plugins/a.ts', true, opening)).toBe(true);
  expect(projectCodeConsent(key)).toBeNull();
  setProjectCodeConsent(key, false);
  expect(await runtimeScriptConsentFor(identity, 'plugins/a.ts', true, opening)).toBe(false);
  expect(pendingProjectCodeConsent()).toBeNull();
});

describe('remote project decisions belong to an opening when the origin is unknown', () => {
  const opening = () => ({
    manifest: { originClass: 'foreign-or-unknown' as const, sourceUrl: null },
    closed: false, releases: new Set<() => void>(),
  });

  it.each(['unknown', 'null', 'file:///local', 'not an origin', `blob:${location.origin}/opaque`])(
    'ignores old allowances and never persists a new allowance for %s', async sourceOrigin => {
      const identity = { projectId: 'copied', projectName: 'Copied', sourceOrigin };
      const key = projectCodeConsentKey(identity.projectId, sourceOrigin);
      expect(key).toMatch(/^project:unknown:/);
      const old = JSON.stringify({ [key]: { v: 1, decision: 'granted', at: 1 } });
      localStorage.setItem('rv-project-code-consent', old);
      expect(projectCodeConsent(key)).toBeNull();
      setProjectCodeConsent(key, true);
      expect(projectCodeConsent(key)).toBeNull();
      registerProjectCodeConsentHost();
      const first = opening();
      const run = (scope: ReturnType<typeof opening>) => runtimeScriptConsentFor(identity, 'a.js', false, scope);
      const pending = run(first);
      expect(pendingProjectCodeConsent()?.projectId).toBe(key);
      answerProjectCodeConsent(true);
      expect(await pending).toBe(true);
      expect(await run(first)).toBe(true);
      expect(localStorage.getItem('rv-project-code-consent')).toBe(old);
      const next = opening();
      const again = run(next);
      expect(pendingProjectCodeConsent()?.projectId).toBe(key);
      answerProjectCodeConsent(false);
      expect(await again).toBe(false);
      expect(await run(next)).toBe(false);
      expect(localStorage.getItem('rv-project-code-consent')).toBe(old);
      _resetProjectCodeConsentForTests();
      localStorage.setItem('rv-project-code-consent', old);
      expect(await run(opening())).toBe(false); // no host after restart
      localStorage.setItem('rv-project-code-consent', old.replace('granted', 'denied'));
      registerProjectCodeConsentHost();
      expect(await run(opening())).toBe(false);
      expect(pendingProjectCodeConsent()).toBeNull();
    });

  it('closing the old backend invalidates its click even with the same project id', async () => {
    registerProjectCodeConsentHost();
    const identity = { projectId: 'same', projectName: 'Same', sourceOrigin: 'unknown' };
    const previous = opening();
    const a = runtimeScriptConsentFor(identity, 'a.js', false, previous);
    const stale = pendingProjectCodeConsent()!.id;
    const b = runtimeScriptConsentFor(identity, 'a.js', false, opening());
    previous.closed = true;
    for (const release of previous.releases) release();
    expect(await a).toBe(false);
    answerProjectCodeConsent(true, stale);
    expect(pendingProjectCodeConsent()!.id).not.toBe(stale);
    answerProjectCodeConsent(false);
    expect(await b).toBe(false);
    expect(localStorage.getItem('rv-project-code-consent')).toBeNull();
  });

  it('never promotes an unknown script origin, even with an old or forced Always answer', async () => {
    const key = scriptOriginConsentKey(null);
    const old = JSON.stringify({ [key]: { v: 1, decision: 'granted', at: 1 } });
    localStorage.setItem('rv-project-code-consent', old);
    registerCodeConsentHost('script');
    for (const origin of [null, 'unknown', 'file:///model.glb', 'blob:https://origin-a.test/id']) {
      const run = requestScriptCodeConsent(origin, 1, {});
      expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: null });
      answerCodeConsent(pendingCodeConsent()!.id, true, true);
      expect(await run).toBe(true);
      expect(codeConsent(key)).toBeNull();
      expect(localStorage.getItem('rv-project-code-consent')).toBe(old);
    }
  });
});

describe('shared code-consent queue', () => {
  const originA = 'https://a.test', originB = 'https://b.test';
  const answer = (allow: boolean, always = false) => answerCodeConsent(pendingCodeConsent()!.id, allow, always);

  it('serializes different origins and aggregates the same origin within one load', async () => {
    registerCodeConsentHost('script');
    const scope = {};
    const a = requestScriptCodeConsent(originA, 2, scope);
    const b = requestScriptCodeConsent(originB, 1, scope);
    const a2 = requestScriptCodeConsent(originA, 3, scope);
    expect(a2).toBe(a);
    expect(pendingCodeConsent()).toMatchObject({ origin: originA, count: 5 });
    const firstId = pendingCodeConsent()!.id;
    answer(true);
    expect(await a).toBe(true);
    expect(pendingCodeConsent()).toMatchObject({ origin: originB, count: 1 });
    // A stale double click cannot answer B using A's button handler.
    answerCodeConsent(firstId, true, true);
    expect(pendingCodeConsent()).toMatchObject({ origin: originB });
    answer(false);
    expect(await b).toBe(false);
    expect(isCodeConsentOpen()).toBe(false);
  });

  it('invalidates every pending origin of the old document, without persisting a refusal', async () => {
    registerCodeConsentHost('script');
    const old = {}, current = {};
    const a = requestScriptCodeConsent(originA, 1, old);
    const b = requestScriptCodeConsent(originB, 1, old);
    const next = requestScriptCodeConsent(originA, 1, current);
    cancelScriptCodeConsent(old);
    expect(await a).toBe(false);
    expect(await b).toBe(false);
    expect(pendingCodeConsent()).toMatchObject({ origin: originA, scope: current });
    expect(codeConsent(scriptOriginConsentKey(originA))).toBeNull();
    answer(true);
    expect(await next).toBe(true);
  });

  it('queues project code and model scripts separately, even for matching names', async () => {
    registerCodeConsentHost('script');
    registerProjectCodeConsentHost();
    const project = ask(originA);
    const script = requestScriptCodeConsent(originA, 1, {});
    expect(pendingCodeConsent()?.kind).toBe('project');
    answerProjectCodeConsent(true);
    expect(await project).toBe(true);
    expect(pendingCodeConsent()?.kind).toBe('script');
    answer(false);
    expect(await script).toBe(false);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it('fails closed without a script host, and settles all origins when it unmounts', async () => {
    expect(await requestScriptCodeConsent(originA, 1, {})).toBe(false);
    const unmount = registerCodeConsentHost('script');
    const a = requestScriptCodeConsent(originA, 1, {});
    const b = requestScriptCodeConsent(originB, 1, {});
    unmount();
    expect(await a).toBe(false);
    expect(await b).toBe(false);
    expect(isCodeConsentOpen()).toBe(false);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it('keeps a local project answer in memory with blocked storage but loses it on restart', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('private mode'); });
    registerProjectCodeConsentHost();
    const local = { projectId: 'offline', projectName: 'Offline', sourceOrigin: null };
    const run = runtimeScriptConsentFor(local, 'a.js');
    expect(pendingProjectCodeConsent()?.projectId).toBe('offline');
    answerProjectCodeConsent(true);
    expect(await run).toBe(true);
    expect(await runtimeScriptConsentFor(local, 'b.js')).toBe(true);
    expect(localStorage.getItem('rv-project-code-consent')).toBeNull();
    _resetProjectCodeConsentForTests();
    expect(await runtimeScriptConsentFor(local, 'a.js')).toBe(false);
  });

  it('keeps Always grants in the session mirror with blocked storage and supports removal', async () => {
    registerCodeConsentHost('script');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('private mode'); });
    const first = requestScriptCodeConsent(originA, 1, {});
    answer(true, true);
    expect(await first).toBe(true);
    expect(await requestScriptCodeConsent(originA, 1, {})).toBe(true);
    expect(isCodeConsentOpen()).toBe(false);
    expect(scriptConsentOrigins()).toEqual([{ origin: originA, at: expect.any(Number) }]);
    resetCodeConsent(scriptOriginConsentKey(originA));
    const again = requestScriptCodeConsent(originA, 1, {});
    expect(isCodeConsentOpen()).toBe(true);
    answer(false);
    expect(await again).toBe(false);
  });

  it('persists only Always grants; one-time Run and Don\'t run ask on a new load', async () => {
    registerCodeConsentHost('script');
    for (const allow of [true, false]) {
      const request = requestScriptCodeConsent(originA, 1, {});
      expect(isCodeConsentOpen()).toBe(true);
      answer(allow);
      expect(await request).toBe(allow);
      expect(codeConsent(scriptOriginConsentKey(originA))).toBeNull();
    }
    const always = requestScriptCodeConsent(originA, 1, {});
    answer(true, true);
    expect(await always).toBe(true);
    const raw = localStorage.getItem('rv-project-code-consent')!;
    _resetProjectCodeConsentForTests();
    localStorage.setItem('rv-project-code-consent', raw);
    expect(await requestScriptCodeConsent(originA, 1, {})).toBe(true);
  });
});

describe('decision states', () => {
  it('asks when nothing is on file, and grants what the user answered', async () => {
    registerProjectCodeConsentHost();
    const answer = ask('p1');
    expect(pendingProjectCodeConsent()?.projectId).toBe('p1');
    answerProjectCodeConsent(true);
    expect(await answer).toBe(true);
    expect(hasProjectCodeConsent('p1')).toBe(true);
  });

  it('refuses without prompting again once the answer was no', async () => {
    registerProjectCodeConsentHost();
    const first = ask('p1');
    answerProjectCodeConsent(false);
    expect(await first).toBe(false);

    // Persisted refusal: the second ask settles immediately, no dialog.
    expect(await ask('p1')).toBe(false);
    expect(pendingProjectCodeConsent()).toBeNull();
    expect(projectCodeConsent('p1')).toBe('denied');
  });

  it('persists a grant across "sessions" — the store is re-read, not remembered', async () => {
    registerProjectCodeConsentHost();
    const answer = ask('p1');
    answerProjectCodeConsent(true);
    await answer;

    // What a reload sees: the module state gone, localStorage intact.
    const raw = localStorage.getItem('rv-project-code-consent');
    _resetProjectCodeConsentForTests();
    localStorage.setItem('rv-project-code-consent', raw!);
    expect(hasProjectCodeConsent('p1')).toBe(true);
    expect(await ask('p1')).toBe(true);      // resolves with no host mounted
  });

  it('keeps the decision per project — a grant for one is not a grant for the next', async () => {
    registerProjectCodeConsentHost();
    const first = ask('p1');
    answerProjectCodeConsent(true);
    await first;
    expect(hasProjectCodeConsent('p1')).toBe(true);
    expect(hasProjectCodeConsent('p2')).toBe(false);
    expect(projectCodeConsent('p2')).toBeNull();
  });

  it('forgets a decision on reset', () => {
    setProjectCodeConsent('p1', true);
    expect(hasProjectCodeConsent('p1')).toBe(true);
    resetProjectCodeConsent('p1');
    expect(projectCodeConsent('p1')).toBeNull();
  });

  it('does not inherit an old grant when the canonical record has an unknown version', () => {
    localStorage.setItem('rv-project-code-consent', JSON.stringify({
      p1: { v: 1, decision: 'granted', at: 0 },
      [`project:${location.origin}:p1`]: { v: 99, decision: 'granted', at: 0 },
    }));
    expect(projectCodeConsent('p1')).toBeNull();
  });

  it('resets project decisions without revoking script-origin grants', async () => {
    registerCodeConsentHost('script');
    const request = requestScriptCodeConsent('https://a.test', 1, {});
    answerCodeConsent(pendingCodeConsent()!.id, true, true);
    expect(await request).toBe(true);
    setProjectCodeConsent('p1', true);
    resetProjectCodeConsent();
    expect(projectCodeConsent('p1')).toBeNull();
    expect(scriptConsentOrigins()).toEqual([{ origin: 'https://a.test', at: expect.any(Number) }]);
  });
});

describe('failing closed', () => {
  it('denies when no dialog host is mounted — never hangs, never assumes yes', async () => {
    expect(await ask('p1')).toBe(false);
    expect(pendingProjectCodeConsent()).toBeNull();
    expect(projectCodeConsent('p1')).toBeNull();   // nothing was DECIDED either
  });

  it('queues a second project while one question is open', async () => {
    registerProjectCodeConsentHost();
    const first = ask('p1');
    const second = ask('p2');
    expect(pendingProjectCodeConsent()?.projectId).toBe('p1');
    answerProjectCodeConsent(true);
    expect(await first).toBe(true);
    expect(pendingProjectCodeConsent()?.projectId).toBe('p2');
    answerProjectCodeConsent(false);
    expect(await second).toBe(false);
  });

  it('shares one question between concurrent asks for the same project', async () => {
    registerProjectCodeConsentHost();
    const a = ask('p1', 'scripts/a.ts');
    const b = ask('p1', 'scripts/b.ts');
    answerProjectCodeConsent(true);
    expect(await a).toBe(true);
    expect(await b).toBe(true);
  });

  it('answers no when the host unmounts with a question open', async () => {
    const unmount = registerProjectCodeConsentHost();
    const answer = ask('p1');
    unmount();
    expect(await answer).toBe(false);
  });

  it('reads a record from an unknown table version as "no decision"', () => {
    localStorage.setItem(
      'rv-project-code-consent',
      JSON.stringify({ p1: { v: 99, decision: 'granted', at: 0 } }),
    );
    expect(projectCodeConsent('p1')).toBeNull();
    expect(hasProjectCodeConsent('p1')).toBe(false);
  });

  it('reads a corrupt table as "no decision"', () => {
    localStorage.setItem('rv-project-code-consent', 'not json');
    expect(projectCodeConsent('p1')).toBeNull();
  });
});
