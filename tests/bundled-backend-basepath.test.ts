// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * bundled-backend-basepath — the demo reads from its own folder (plan-737 9.1).
 *
 * plan-737 moved the demo project out of the deploy root and into
 * `demo-realvirtual/`. `BundledBackend` follows it with ONE mechanism — a base
 * path folded in by `_url()` — and this file pins the three things that makes
 * true, plus the one thing it must NOT do:
 *
 *  - every relative read is prefixed, not just `project.json`;
 *  - an absolute URL is still passed through untouched (a foreign deploy's
 *    `models.json` rows are absolute, and re-basing them would break plan-700 F12);
 *  - the library catalog stays deploy-root-relative, because the library is
 *    app-level and sits BESIDE the demo folder;
 *  - `getBundledBackend()` yields the same base path no matter which call site
 *    happens to construct the singleton first (the Runde-1 blocker).
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  BundledBackend,
  DEMO_BASE_PATH,
  DEMO_PROJECT_FOLDER,
  REALVIRTUAL_LIBRARY_PROJECT_PATH,
} from '../src/core/project/backends/bundled-backend';
import { ProjectStore, resetProjectStore } from '../src/core/project/project-store';

const MANIFEST = {
  schemaVersion: 2,
  id: 'prj_sample',
  name: 'DemoRealvirtual',
  canonicalName: 'demorealvirtual',
  kind: 'demo',
  settings: { defaultModel: 'DemoRealvirtualWeb.glb' },
  documents: [{ id: 'doc_a', name: 'Web Demo', path: 'DemoRealvirtualWeb.glb' }],
};

/** A backend that records every URL it is asked for and serves the manifest. */
function recording(opts: { basePath?: string } = {}) {
  const urls: string[] = [];
  const backend = new BundledBackend({
    baseUrl: '/',
    ...opts,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('project.json')) {
        return { ok: true, status: 200, json: async () => MANIFEST } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => null,
        arrayBuffer: async () => new ArrayBuffer(8),
      } as unknown as Response;
    }) as typeof fetch,
  });
  return { backend, urls };
}

describe('BundledBackend base path', () => {
  it('reads the manifest from the demo folder', async () => {
    const { backend, urls } = recording({ basePath: DEMO_BASE_PATH });
    await backend.readManifest();
    expect(urls).toContain('/demo-realvirtual/project.json');
    expect(urls).not.toContain('/project.json');
  });

  it('prefixes document URLs too, not only the manifest', async () => {
    const { backend } = recording({ basePath: DEMO_BASE_PATH });
    const resolved = await backend.readDocumentUrl({ path: 'DemoRealvirtualWeb.glb' });
    expect(resolved?.url).toBe('/demo-realvirtual/DemoRealvirtualWeb.glb');
  });

  it('leaves an absolute URL alone — a foreign deploy publishes those', async () => {
    // plan-700 F12: `_withDiscoveredModels` folds a foreign host's models.json
    // in as ABSOLUTE urls. Re-basing one would point it at our own origin.
    const { backend } = recording({ basePath: DEMO_BASE_PATH });
    const resolved = await backend.readDocumentUrl({ path: 'https://cdn.example/x/Press.glb' });
    expect(resolved?.url).toBe('https://cdn.example/x/Press.glb');
  });

  it('is empty by default, so a root/remote backend still reads the root', async () => {
    const { backend, urls } = recording();
    await backend.readManifest();
    expect(backend.basePath).toBe('');
    expect(urls).toContain('/project.json');
  });

  it('tolerates the sloppy spellings of the folder', () => {
    for (const spelling of [DEMO_PROJECT_FOLDER, `/${DEMO_PROJECT_FOLDER}`, `${DEMO_PROJECT_FOLDER}/`]) {
      expect(new BundledBackend({ basePath: spelling }).basePath).toBe(DEMO_BASE_PATH);
    }
  });

  it('keeps the library root-relative — it is app-level, not the demo\'s', () => {
    // The library sits BESIDE `demo-realvirtual/`, is shared by every project,
    // and is reached through the manifest's `libraries[]` (resolved against the
    // page base by the library project loader), never through this backend's `_url()`.
    // plan-778 Phase 4: the library is a project; its catalog.json constant is gone.
    expect(REALVIRTUAL_LIBRARY_PROJECT_PATH).toBe('library/project.json');
    expect(REALVIRTUAL_LIBRARY_PROJECT_PATH.startsWith(DEMO_PROJECT_FOLDER)).toBe(false);
  });

  it('gives the root and the demo instance different ids on one deploy', () => {
    // They share a base URL and differ only by folder; ids are how everything
    // downstream tells two backends apart.
    const demo = new BundledBackend({ baseUrl: '/', basePath: DEMO_BASE_PATH });
    const root = new BundledBackend({ baseUrl: '/' });
    expect(demo.id).not.toBe(root.id);
  });
});

describe('getBundledBackend() call order is irrelevant (plan-737 9.7)', () => {
  beforeEach(() => { resetProjectStore(); });

  it('yields the demo base path whichever call site constructs it first', () => {
    // The singleton discards `opts` on every call but the first, and there are
    // four call sites with four different options. Constructing the base path
    // INSIDE the factory is what makes that harmless — this asserts it by
    // driving the factory from the two extremes of the option space.
    const first = new ProjectStore();
    expect(first.getBundledBackend({ baseUrl: '/', models: [] }).basePath).toBe(DEMO_BASE_PATH);
    // A later caller cannot move it, and cannot override it either.
    expect(first.getBundledBackend({ basePath: '' }).basePath).toBe(DEMO_BASE_PATH);

    const second = new ProjectStore();
    expect(second.getBundledBackend({ basePath: 'somewhere-else/' }).basePath).toBe(DEMO_BASE_PATH);
    expect(second.getBundledBackend().basePath).toBe(DEMO_BASE_PATH);
  });

  it('hands out a separate ROOT backend that reads the deploy root', () => {
    const store = new ProjectStore();
    expect(store.getRootBackend().basePath).toBe('');
    expect(store.getRootBackend()).toBe(store.getRootBackend());       // cached
    expect(store.getRootBackend()).not.toBe(store.getBundledBackend()); // and distinct
  });
});

// ── Concurrent manifest readers (demo opened "Browser project", 05.12.2026) ──
//
// The boot starts the bundled registry without awaiting it (plan-2331 B12) and the
// registry reads the demo manifest; resolveActiveProject() reads it on the same
// backend a moment later. The memo flag was set BEFORE the fetch finished, so the
// second reader got `null` and the resolve fell through to the empty workspace
// ("Browser project · 0 documents") instead of the demo (contract-documents-projects 1).

/** Like `recording()`, but every fetch resolves only when `release()` is called. */
function gated() {
  const urls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const backend = new BundledBackend({
    baseUrl: '/',
    basePath: DEMO_BASE_PATH,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      await gate;
      if (url.endsWith('project.json')) {
        return { ok: true, status: 200, json: async () => MANIFEST } as unknown as Response;
      }
      return { ok: false, status: 404, json: async () => null } as unknown as Response;
    }) as typeof fetch,
  });
  return { backend, urls, release };
}

describe('BundledBackend.readManifest() with concurrent readers', () => {
  it('gives every concurrent caller the manifest, from one fetch', async () => {
    const { backend, urls, release } = gated();
    const first = backend.readManifest();
    const second = backend.readManifest(); // starts while the first fetch is still open
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a?.id).toBe('prj_sample');
    expect(b?.id).toBe('prj_sample');
    expect(backend.hasDeployedManifest()).toBe(true);
    expect(urls.filter(u => u.endsWith('/project.json'))).toHaveLength(1);
  });
});

describe('hosted demo on a fresh profile resolves to the demo project', () => {
  beforeEach(() => { resetProjectStore(); });

  it('opens prj_sample, not the empty workspace, while the registry reads the demo concurrently', async () => {
    const store = new ProjectStore();
    const { backend: demo, release } = gated();
    // The deploy root publishes no project.json (plan-737): a 404.
    const root = new BundledBackend({
      baseUrl: '/',
      fetchImpl: (async () => ({ ok: false, status: 404, json: async () => null })) as unknown as typeof fetch,
    });
    // Count the manifest reads, so the gate opens only once BOTH readers have asked: a future
    // await inside the resolve must not let the registry read finish first and make this pass
    // on the old code (devil's advocate review, 05.12.2026).
    const read = demo.readManifest.bind(demo);
    let reads = 0;
    demo.readManifest = () => { reads += 1; return read(); };
    // The registry's own read, as the boot starts it before the resolve (not awaited).
    const registryRead = demo.readManifest();
    const resolving = store.resolveActiveProject({ bundledBackend: demo, rootBackend: root, noResume: true });
    for (let i = 0; i < 200 && reads < 2; i++) await new Promise((r) => setTimeout(r, 0));
    expect(reads, 'the resolve must ask for the demo manifest while the first read is still open').toBe(2);
    release();
    const resolved = await resolving;
    await registryRead;
    expect(resolved.project?.id).toBe('prj_sample');
    expect(resolved.kind).toBe('bundled');
  });
});

describe('a missing root project.json is a warning unless the root is the hosted demo (plan-735/737)', () => {
  const missing = (expected: boolean) => new BundledBackend({
    baseUrl: '/', missingRootManifestIsExpected: expected,
    fetchImpl: (async () => ({ ok: false, status: 404, json: async () => null })) as unknown as typeof fetch,
  });

  it('warns for a customer root (a broken delivery is reported as one)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(await missing(false).readManifest()).toBeNull();
    expect(warn.mock.calls.some(c => String(c[0]).includes('could not be read'))).toBe(true);
    expect(info).not.toHaveBeenCalled();
    warn.mockRestore(); info.mockRestore();
  });

  it('only informs for the hosted demo root, whose project lives in demo-realvirtual/', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(await missing(true).readManifest()).toBeNull();
    expect(info.mock.calls.some(c => String(c[0]).includes(DEMO_BASE_PATH))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore(); info.mockRestore();
  });
});
