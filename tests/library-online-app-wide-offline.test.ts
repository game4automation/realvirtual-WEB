// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { LibraryProjectLoader } from '../src/core/library/library-project-loader';
import { createLibraryBackendFactory } from '../src/core/library/library-project-backends';
import { installLibraryProjectsProvider, uninstallLibraryProjectsProvider } from '../src/core/library/library-projects-provider';
import { ensureLibrarySource, getLibrarySource, whenLibrarySourceSettled, resetLibrarySourceRegistryForTests, hasPendingLibrarySources, isLibrarySourcePending } from '../src/core/library/library-source-registry';
import { ONLINE_LIBRARY_APP_WIDE_GATE, ONLINE_LIBRARY_APP_WIDE_KEY, onlineLibraryAppWideMode } from '../src/core/library/library-online-app-wide';
import { LIBRARY_PROJECTS_PROVIDER_ID, resolveDocumentRef } from '../src/core/library/library-origin';
import { isReportableLibraryNode } from '../src/core/library/library-availability';
import type { RvProject } from '../src/core/project/rv-project-types';

const ONLINE = 'prj_realvirtual_hosted_library';
let loader: LibraryProjectLoader | undefined;
afterEach(() => {
  loader?.dispose(); uninstallLibraryProjectsProvider(); resetLibrarySourceRegistryForTests();
  localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY); vi.unstubAllGlobals(); vi.useRealTimers();
});

it.each(['offline', 'wrong-id', 'timeout'])('browsing %s stays quiet and never declares model demand', async failure => {
  vi.stubGlobal('__RV_RELEASED_GATES__', [ONLINE_LIBRARY_APP_WIDE_GATE]);
  localStorage.removeItem(ONLINE_LIBRARY_APP_WIDE_KEY);
  vi.stubGlobal('fetch', vi.fn(async () => {
    if (failure === 'offline') throw new TypeError('offline');
    if (failure === 'timeout') return await new Promise<Response>(() => {});
    return new Response(JSON.stringify({ schemaVersion: 3, id: 'wrong', name: 'Wrong', documents: [] }));
  }));
  loader = new LibraryProjectLoader({ factory: createLibraryBackendFactory(), builtinBaseUrl: () => null,
    appWideMode: onlineLibraryAppWideMode, hintTimeoutMs: 5 });
  installLibraryProjectsProvider(loader);
  loader.setProject({ id: 'plant', documents: [], libraries: [] } as unknown as RvProject);
  expect(fetch).not.toHaveBeenCalled();
  // The built-in realvirtual Library is an ordinary source and pending right after
  // setProject by design (F7); the idle online source itself is never pending.
  expect(isLibrarySourcePending(getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)!)).toBe(false);
  await loader.whenSettled();
  expect(fetch).not.toHaveBeenCalled();
  expect(hasPendingLibrarySources()).toBe(false);
  ensureLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE);
  await whenLibrarySourceSettled(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE, 100);
  await loader.whenSettled();
  expect(getLibrarySource(LIBRARY_PROJECTS_PROVIDER_ID, ONLINE)?.loaded).toBe(false);
  expect(loader.getNode(ONLINE)?.modelDemand).toBeUndefined();
  expect(isReportableLibraryNode(loader.getNode(ONLINE)!)).toBe(false);
  expect(hasPendingLibrarySources()).toBe(false);
  const ref = { catalogId: 'part', providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: ONLINE };
  expect(resolveDocumentRef(ref, null)).toMatchObject({ code: 'library-unavailable' });
  expect(isReportableLibraryNode(loader.getNode(ONLINE)!)).toBe(true);
  loader.resetModelDemand();
  expect(isReportableLibraryNode(loader.getNode(ONLINE)!)).toBe(false);
});

it('bounds the browsing wait for a source that remains pending', async () => {
  const { registerLibrarySourceProvider } = await import('../src/core/library/library-source-registry');
  vi.useFakeTimers();
  const off = registerLibrarySourceProvider({ id: 'pending', listSources: () => [{ id: 'online', loaded: false } as any], subscribe: () => () => {} });
  try {
    const done = vi.fn();
    const wait = whenLibrarySourceSettled('pending', 'online', 100).then(done);
    await vi.advanceTimersByTimeAsync(99); expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await wait; expect(done).toHaveBeenCalledOnce();
  } finally { off(); }
});
