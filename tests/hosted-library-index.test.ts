// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchHostedLibraryIndex,
  listHostedLibraryCandidates,
  HOSTED_INDEX_TIMEOUT_MS,
  HOSTED_LIBRARY_BASE_URL,
} from '../src/core/library/hosted-library-index';

const NOW = '2026-11-08T12:00:00.000Z';
const entry = (over: Record<string, unknown> = {}) => ({
  slug: 'realvirtual', projectId: 'prj_realvirtual_hosted_library',
  name: 'realvirtual Online Library', updatedAt: NOW, documents: [], ...over,
});
const index = (libraries: unknown[] = [entry()]) => ({ schemaVersion: 1, updatedAt: NOW, libraries });
const fetchJson = (value: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(value)));

afterEach(() => vi.useRealTimers());

describe('hosted library index', () => {
  it('reads the v1 index and preserves its metadata and document data', async () => {
    const value = index([entry({
      description: 'Components', thumbnail: 'preview.webp', default: true,
      documents: [{ id: 'doc_part', name: 'Part', path: 'parts/part.glb', tags: ['part'] }],
    })]);
    const fetchImpl = fetchJson(value);
    expect(await fetchHostedLibraryIndex({ fetchImpl })).toEqual(value);
    expect(fetchImpl).toHaveBeenCalledWith(`${HOSTED_LIBRARY_BASE_URL}index.json`, { signal: expect.any(AbortSignal) });
  });

  it('lists visible candidates with project ids and manifest hints, using the same base override', async () => {
    const fetchImpl = fetchJson(index([entry(), entry({ slug: 'hidden-lib', projectId: 'prj_hidden', hidden: true })]));
    expect(await listHostedLibraryCandidates({ fetchImpl, baseUrl: 'https://example.test/libs' })).toEqual([{
      id: 'prj_realvirtual_hosted_library', name: 'realvirtual Online Library', location: 'hosted',
      hint: 'https://example.test/libs/realvirtual/project.json',
    }]);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://example.test/libs/index.json');
    expect((await fetchHostedLibraryIndex({ fetchImpl }))?.libraries).toHaveLength(1);
  });

  it.each([null, [], {}, { ...index(), schemaVersion: 2 }, { ...index(), schemaVersion: '1' },
    { ...index(), libraries: {} }, { ...index(), updatedAt: undefined }])('silently rejects an invalid root: %j', async (value) => {
    const fetchImpl = fetchJson(value);
    expect(await fetchHostedLibraryIndex({ fetchImpl })).toBeNull();
    expect(await listHostedLibraryCandidates({ fetchImpl })).toEqual([]);
  });

  it.each(['a', '', '../escape', 'Uppercase', 'a/b', '-start', 'has_space', 'a'.repeat(64)])(
    'discards an invalid slug %j while keeping valid rows', async (slug) => {
      const result = await fetchHostedLibraryIndex({ fetchImpl: fetchJson(index([entry({ slug }), entry()])) });
      expect(result?.libraries).toEqual([entry()]);
    },
  );

  it('accepts slug length boundaries (2 and 63)', async () => {
    const libraries = [entry({ slug: 'ab' }), entry({ slug: 'a'.repeat(63) })];
    expect((await fetchHostedLibraryIndex({ fetchImpl: fetchJson(index(libraries)) }))?.libraries).toEqual(libraries);
  });

  it('discards malformed rows and hidden rows independently', async () => {
    const libraries = [null, {}, entry({ slug: undefined }), entry({ projectId: undefined }),
      entry({ projectId: ' ' }), entry({ name: 42 }), entry({ documents: null }),
      entry({ hidden: true }), entry({ hidden: 'false' }), entry()];
    expect((await fetchHostedLibraryIndex({ fetchImpl: fetchJson(index(libraries)) }))?.libraries).toEqual([entry()]);
  });

  it.each(['offline', 'http', 'json', 'sync'])('returns null and no candidates on %s failure', async (failure) => {
    const fetchImpl = vi.fn<typeof fetch>(() => {
      if (failure === 'sync') throw new Error('offline');
      if (failure === 'offline') return Promise.reject(new Error('offline'));
      return Promise.resolve(failure === 'http' ? new Response('', { status: 503 }) : new Response('{broken'));
    });
    expect(await fetchHostedLibraryIndex({ fetchImpl })).toBeNull();
    expect(await listHostedLibraryCandidates({ fetchImpl })).toEqual([]);
  });

  it('aborts after 10 seconds even if fetch ignores abort, and ignores its late response', async () => {
    vi.useFakeTimers();
    let resolve!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise((r) => { resolve = r; }));
    const result = fetchHostedLibraryIndex({ fetchImpl });
    const signal = fetchImpl.mock.calls[0][1]?.signal;
    await vi.advanceTimersByTimeAsync(HOSTED_INDEX_TIMEOUT_MS - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeNull();
    expect(signal?.aborted).toBe(true);
    resolve(new Response(JSON.stringify(index())));
    await Promise.resolve();
    expect(await result).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('applies a custom timeout while the response body is hanging', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(async () => ({ ok: true, json: () => new Promise(() => {}) }) as Response);
    const result = listHostedLibraryCandidates({ fetchImpl, timeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    expect(await result).toEqual([]);
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('clears its timeout after success and failure', async () => {
    vi.useFakeTimers();
    await fetchHostedLibraryIndex({ fetchImpl: fetchJson(index()) });
    expect(vi.getTimerCount()).toBe(0);
    await fetchHostedLibraryIndex({ fetchImpl: fetchJson(null) });
    expect(vi.getTimerCount()).toBe(0);
  });
});
