// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Phase 1 red inventory (not executed here: the wrapper owns execution).
 * Baseline has no origin classes or parser-byte trust decision, URL loads default
 * trusted, and the foreign ?model route opens an autosaved builtin workspace.
 * These assertions fail against that baseline; real HTTP responses exercise the
 * native URL/redirect getters rather than forged Response objects.
 */
import { readMainBootSources, mainBootOrderProblems } from './helpers/main-boot-sources';
const mainBootSources = readMainBootSources();
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  byteOriginOf, classifyByteOrigin, isSameOriginBytes, parserByteOrigin,
  readLocalInput, readTrackedBody,
} from '../src/core/engine/rv-script-trust';
import { resolveModelProvenance } from '../src/core/rv-model-provenance';
import { originTestServer } from './helpers/rv-origin-test-server';
import { RVAssetBlobCache } from '../src/core/engine/rv-asset-blob-cache';
import { forgetShareTrust, rememberShareTrust } from '../src/core/share/rv-share-trust-store';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { BundledBackend } from '../src/core/project/backends/bundled-backend';
import { arrayBufferOf } from '../src/core/project/rv-scene-record';
import { projectLoadTrustIntent, resolveServedProjectUrl } from '../src/core/project/rv-project-open';
import { GLB_CACHE_BUCKET, LEGACY_GLB_CACHE_BUCKETS, getGlbBytes } from '../src/core/engine/rv-model-cache';
import { clearSessionKeys, fetchServedBytes, setSessionKey } from '../src/core/persistence/rv-served-bytes';
import { deriveMasterKey, encryptGlb, randomBytes, FRAGMENT_BYTES } from '../src/core/persistence/rv-crypto-utils';
import { setAppConfig } from '../src/core/rv-app-config';

afterEach(() => vi.unstubAllGlobals());

describe('Phase 1: actual parser bytes decide trust', () => {
  it('encrypted same-origin hosted bytes keep origin through fetch, backend and shared GLB reads', async () => {
    const plain = shareGlbBytes();
    const salt = randomBytes(16), fragment = randomBytes(FRAGMENT_BYTES);
    const envelope = await encryptGlb(new Uint8Array(plain), 'test', fragment, { salt, iterations: 1000 });
    setSessionKey(salt, await deriveMasterKey('test', fragment, salt, 1000));
    setAppConfig({ encryption: { enabled: true } });
    const server = await originTestServer(envelope);
    vi.stubGlobal('location', new URL(`${server.page}/hosted/p/`));
    try {
      const backend = new BundledBackend({ baseUrl: `${server.page}/hosted/p/`, basePath: '' });
      const record = await backend.readDocument('model.glb');
      expect(record).not.toBeNull();
      for (const bytes of [arrayBufferOf(record!.bytes),
        await fetchServedBytes(`${server.page}/hosted/p/model.glb`),
        await getGlbBytes(`${server.page}/hosted/p/model.glb`)]) {
        expect(new Uint8Array(bytes)).toEqual(new Uint8Array(plain));
        const origin = await parserByteOrigin(byteOriginOf(bytes), { buffer: bytes, recoveredByRefetch: false });
        expect(origin.originClass).toBe('same-origin-http');
        expect(origin.sourceUrl).toBe(`${server.page}/hosted/p/model.glb`);
        expect(resolveModelProvenance(origin, 'rvproject:model.glb', projectLoadTrustIntent()).trusted).toBe(true);
      }
      const foreign = await fetchServedBytes(`${server.foreign}/model.glb`);
      expect(byteOriginOf(foreign).originClass).toBe('foreign-or-unknown');
    } finally {
      clearSessionKeys(); setAppConfig({}); await server.close();
    }
  });

  it('sweeps v2 entries and refuses a cached same-origin token for a different requested URL', async () => {
    expect(GLB_CACHE_BUCKET).toBe('rv-assets-glb-v3');
    expect(LEGACY_GLB_CACHE_BUCKETS).toContain('rv-assets-glb-v2');
    const server = await originTestServer(shareGlbBytes());
    vi.stubGlobal('location', new URL(server.page));
    const forged = new Response(shareGlbBytes(), { headers: { 'x-rv-byte-origin-v1': JSON.stringify({
      originClass: 'same-origin-http', sourceUrl: `${server.page}/trusted.glb`,
    }) } });
    const old = new Map([[`${server.foreign}/model.glb`, forged]]);
    const fresh = new Map<string, Response>();
    const deleted = vi.fn(async (name: string) => { if (name === 'rv-assets-glb-v2') old.clear(); return true; });
    vi.stubGlobal('caches', { delete: deleted, open: async (bucket: string) => ({
      match: async (key: string) => (bucket === 'rv-assets-glb-v2' ? old : fresh).get(key)?.clone(),
      put: async (key: string, response: Response) => { fresh.set(key, response); },
    }) });
    try {
      const cache = new RVAssetBlobCache({ bucket: GLB_CACHE_BUCKET, legacyBuckets: LEGACY_GLB_CACHE_BUCKETS });
      expect(byteOriginOf(await cache.getBytes(`${server.foreign}/model.glb`)).originClass).toBe('foreign-or-unknown');
      expect(deleted).toHaveBeenCalledWith('rv-assets-glb-v2');
      expect(old.size).toBe(0);
      // Also reject mismatched metadata in the current bucket without refetching.
      fresh.set(`${server.page}/different.glb`, forged.clone());
      expect(byteOriginOf(await cache.getBytes(`${server.page}/different.glb`)).originClass).toBe('foreign-or-unknown');
    } finally { await server.close(); }
  });

  it('?projectUrl documents retain their HTTP origin through backend reads, including hosted subpaths', async () => {
    const server = await originTestServer(shareGlbBytes());
    vi.stubGlobal('location', new URL(`${server.page}/viewer/`));
    try {
      for (const origin of [server.page, server.foreign]) {
        const root = resolveServedProjectUrl(`${origin}/hosted/p/`, null, location.href)!;
        const backend = new BundledBackend({ baseUrl: root, basePath: '' });
        expect((await backend.readManifest())?.id).toBe('copied-project');
        const record = await backend.readDocument('model.glb');
        expect(record).not.toBeNull();
        const bytes = arrayBufferOf(record!.bytes);
        const verdict = await parserByteOrigin(byteOriginOf(bytes), { buffer: bytes, recoveredByRefetch: false });
        expect(verdict.originClass).toBe(origin === server.page ? 'same-origin-http' : 'foreign-or-unknown');
        expect(resolveModelProvenance(verdict, 'rvproject:model.glb', projectLoadTrustIntent()).trusted).toBe(origin === server.page);
      }
    } finally { await server.close(); }
  });

  it('compares HTTP origins including the port; relative strings are resolved on this page', () => {
    for (const url of ['https://viewer.test/a.glb', '/a.glb', './a.glb']) {
      expect(isSameOriginBytes(url, 'https://viewer.test')).toBe(true);
    }
    for (const url of [null, 'https://other.test/a.glb', 'https://viewer.test:444/a.glb', 'blob:https://viewer.test/id', 'data:a']) {
      expect(isSameOriginBytes(url, 'https://viewer.test')).toBe(false);
    }
    expect(classifyByteOrigin(null).originClass).toBe('foreign-or-unknown');
  });

  it('foreign, redirected (even same-origin redirects), unknown and recovery bytes never inherit caller trust', async () => {
    const server = await originTestServer();
    vi.stubGlobal('location', { href: `${server.page}/`, origin: server.page });
    try {
      const initial = await readTrackedBody(await fetch(`${server.page}/model.glb`));
      const own = byteOriginOf(initial);
      expect(own.originClass).toBe('same-origin-http');
      for (const url of [`${server.foreign}/model.glb`, `${server.page}/redirect-foreign`, `${server.page}/redirect-local`]) {
        const buffer = await readTrackedBody(await fetch(url));
        const origin = await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false });
        expect(origin.originClass).toBe('foreign-or-unknown');
        expect(resolveModelProvenance(origin, url, { trusted: true }).trusted).toBe(false);
      }
      const buffer = await readTrackedBody(await fetch(`${server.foreign}/model.glb`));
      const recovered = await parserByteOrigin(own, { buffer, recoveredByRefetch: true });
      expect(recovered.originClass).toBe('foreign-or-unknown');
      expect(recovered.sourceOrigin).toBe(server.foreign);
    } finally { await server.close(); }
  });

  it('only a local input boundary grants local-input, not arbitrary buffers or blob URLs', async () => {
    const bytes = await readLocalInput(new Blob(['file bytes']));
    expect(byteOriginOf(bytes).originClass).toBe('local-input');
    expect(byteOriginOf(new ArrayBuffer(8)).originClass).toBe('foreign-or-unknown');
    expect(classifyByteOrigin('blob:https://viewer.test/id').originClass).toBe('foreign-or-unknown');
    expect(resolveModelProvenance(byteOriginOf(bytes), 'file.glb', { trusted: true }).trusted).toBe(true);
  });

  it('cold/warm/persistent blob caches carry actual origin and digest, while legacy hits remain unknown', async () => {
    const server = await originTestServer(shareGlbBytes());
    vi.stubGlobal('location', new URL(server.page));
    const entries = new Map<string, Response>();
    vi.stubGlobal('caches', { open: async () => ({
      match: async (key: string) => entries.get(key)?.clone(),
      put: async (key: string, response: Response) => { entries.set(key, response); },
      delete: async (key: string) => entries.delete(key),
    }) });
    try {
      // A redirect carries no HTTP trust token (sourceUrl null, sourceOrigin = final host for display). The
      // persistent header is not re-verified against the bytes, so restoreCachedOrigin keeps an origin only when it
      // belongs to the requested URL (r2, realvirtual-1f point 9). A redirected foreign model therefore restores as
      // unknown without digest after a reload and asks again: fail-closed by decision (orchestrator 10.12., LOP #897).
      for (const [url, expected, restoredKeeps] of [
        [`${server.page}/model.glb`, 'same-origin-http', true],
        [`${server.foreign}/model.glb`, 'foreign-or-unknown', true],
        [`${server.page}/redirect-foreign`, 'foreign-or-unknown', false],
      ] as const) {
        const cache = new RVAssetBlobCache({ bucket: 'origin-test' });
        const first = byteOriginOf(await cache.getBytes(url));
        expect(first.originClass).toBe(expected);
        expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
        const calls = server.requests.length;
        expect(byteOriginOf(await cache.getBytes(url))).toEqual(first);
        cache.clearMemory();
        const restored = byteOriginOf(await cache.getBytes(url));
        if (restoredKeeps) expect(restored).toEqual(first);
        else {
          expect(restored.originClass).toBe('foreign-or-unknown');
          expect(restored.digest).toBeUndefined(); expect(restored.sourceOrigin).toBeUndefined();
        }
        expect(server.requests.length).toBe(calls);
      }
      const legacyUrl = `${server.page}/legacy.glb`;
      entries.set(legacyUrl, new Response(shareGlbBytes()));
      const legacy = new RVAssetBlobCache({ bucket: 'origin-test' });
      const calls = server.requests.length;
      expect(byteOriginOf(await legacy.getBytes(legacyUrl)).originClass).toBe('foreign-or-unknown');
      expect(server.requests.length).toBe(calls); // chosen zero-refetch policy
    } finally { await server.close(); }
  });

  it('live permission requires the URL and actual digest; changed bytes and revocation ask again', async () => {
    const table = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => table.get(key) ?? null,
      setItem: (key: string, value: string) => { table.set(key, value); },
      removeItem: (key: string) => { table.delete(key); },
    });
    const server = await originTestServer(shareGlbBytes());
    vi.stubGlobal('location', new URL(server.page));
    const url = `${server.foreign}/model.glb`;
    const load = async () => {
      const buffer = await readTrackedBody(await fetch(url));
      return parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false });
    };
    try {
      const first = await load();
      const provenance = resolveModelProvenance(first, url, { trusted: true });
      expect(provenance.trusted).toBe(false);
      expect(rememberShareTrust(provenance.trustRecordKey!, first.digest!)).toBe(true);
      expect(resolveModelProvenance(await load(), url).trusted).toBe(true);
      expect(resolveModelProvenance(first, `${url}?different`).trusted).toBe(false);
      // Share boot must keep ignoring records, even for its own-URL spelling.
      expect(resolveModelProvenance(first, url, { trusted: false }, provenance, true).trusted).toBe(false);
      server.setBytes(shareGlbBytes({ extras: { changed: true } }));
      expect(resolveModelProvenance(await load(), url).trusted).toBe(false);
      forgetShareTrust(provenance.trustRecordKey!);
      expect(resolveModelProvenance(first, url).trusted).toBe(false);
    } finally { await server.close(); }
  });

  it('decides before parsing/initialisation and the legacy boot URL load states its trust intent', () => {
    const loader = readFileSync(new URL('../src/core/engine/rv-scene-loader.ts', import.meta.url), 'utf8');
    expect(loader.indexOf('await onByteOrigin?.(byteOrigin)')).toBeGreaterThan(0);
    expect(loader.indexOf('await onByteOrigin?.(byteOrigin)')).toBeLessThan(loader.indexOf('const gltf = await parseGlbCollectingResources'));
    const main = mainBootSources.text;
    expect(main).toMatch(/viewer\.loadModel\(url,\s*\{[^}]*trust:/s);
    // rv-project-open is a pure resolver: it supplies intent, never an origin verdict.
    const project = readFileSync(new URL('../src/core/project/rv-project-open.ts', import.meta.url), 'utf8');
    expect(project).toContain('projectLoadTrustIntent');
    expect(main).toContain('openModelUrl');
  });
});

it('awaits boot phases in main and keeps the guarded constructs in their owning phase', () => {
  expect(mainBootOrderProblems(mainBootSources, [
    ["src/boot/boot-start-model.ts","openModelUrl"],
  ])).toEqual([]);
});
