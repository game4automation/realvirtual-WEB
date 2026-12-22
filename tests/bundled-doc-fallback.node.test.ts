// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BundledBackend, DEMO_PROJECT_ID } from '../src/core/project/backends/bundled-backend';
import { BundledRegistry } from '../src/core/project/rv-bundled-registry';
import { DocumentNotMemberError } from '../src/core/hmi/scene/document-not-member-error';
import {
  AmbiguousBundledModelError, bundledModelEntries, openBundledDocumentFallback,
  openBundledModelLink,
} from '../src/core/project/rv-bundled-document-routing';
import { relocatedBundledTarget, relocatedTarget } from '../src/core/project/rv-relocated-documents';
import { isValidProjectV2, type RvProject } from '../src/core/project/rv-project-types';
import { mergeManifest, migrateManifest } from '../src/core/project/rv-project-storage';
import type { ProjectReadProvider } from '../src/core/project/backends/project-backend';

const BASE = 'https://deploy.test/';
const LASER = 'doc_laserweldingassemblystation_1n66y05';
const OWNER = 'prj_mt0v529k_mq9glv';
const moved = [{ documentId: LASER, projectId: OWNER, path: 'LaserWeldingAssemblyStation.glb' }];

function manifest(id: string, ids: string[] = [], filename?: string): RvProject {
  return {
    schemaVersion: 2, id, name: id,
    documents: ids.map(documentId => ({ id: documentId, name: documentId, path: filename ?? `${documentId}.glb` })),
  };
}

function fixture(opts: { demo?: RvProject; duplicate?: boolean; filename?: string } = {}) {
  const demoManifest = opts.demo ?? manifest(DEMO_PROJECT_ID, ['doc_demo']);
  const files: Record<string, unknown> = {
    [`${BASE}demo-projects.json`]: {
      schemaVersion: 1,
      projects: [
        { code: 'second-project', name: 'Second', href: 'projects/second-project/' },
        { code: 'third-project', name: 'Third', href: 'projects/third-project/' },
      ],
    },
    [`${BASE}demo-realvirtual/project.json`]: demoManifest,
    [`${BASE}projects/second-project/project.json`]: manifest(OWNER, [LASER], opts.filename),
    [`${BASE}projects/third-project/project.json`]: manifest('prj_third', opts.duplicate ? [LASER] : [], opts.filename),
  };
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const body = files[new URL(String(input), BASE).href];
    return new Response(body === undefined ? '' : JSON.stringify(body), { status: body === undefined ? 404 : 200 });
  }) as unknown as typeof fetch;
  const demo = new BundledBackend({ baseUrl: BASE, basePath: 'demo-realvirtual/', fetchImpl });
  const registry = new BundledRegistry({ demo: () => demo, fetchImpl, baseHref: () => BASE, publishRoots: () => {} });
  const calls: string[] = [];
  const openBundledProject = vi.fn(async (id: string) => { calls.push(`project:${id}`); return true; });
  const openDocument = vi.fn(async (id: string) => { calls.push(`document:${id}`); });
  return { registry, demo, demoManifest, calls, openBundledProject, openDocument };
}

describe('unqualified bundled document fallback', () => {
  it('opens the unique second project before the document, waiting for readiness', async () => {
    const f = fixture();
    expect(await openBundledDocumentFallback({ ...f, error: new DocumentNotMemberError(LASER),
      search: `?doc=${LASER}`, documentId: LASER, currentProjectId: DEMO_PROJECT_ID })).toBe(true);
    expect(f.registry.isReady).toBe(true);
    expect(f.calls).toEqual([`project:${OWNER}`, `document:${LASER}`]);
  });

  it.each([false, true])('does not guess with zero or multiple owners (duplicate=%s)', async duplicate => {
    const f = fixture({ duplicate });
    const id = duplicate ? LASER : 'doc_absent';
    expect(await openBundledDocumentFallback({ ...f, error: new DocumentNotMemberError(id),
      search: `?doc=${id}`, documentId: id, currentProjectId: DEMO_PROJECT_ID })).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it.each([
    { error: new Error('Network failure'), search: `?doc=${LASER}` },
    { error: new SyntaxError('Invalid GLB'), search: `?doc=${LASER}` },
    { error: new Error(`Document ${LASER} not found`), search: `?doc=${LASER}` },
    { error: new DocumentNotMemberError(LASER), search: `?project=prj_sample&doc=${LASER}` },
    { error: new DocumentNotMemberError(LASER), search: `?projectUrl=https://foreign.test/&doc=${LASER}` },
    { error: new DocumentNotMemberError(LASER), search: `?project=&doc=${LASER}` },
  ])('does not search for existing-row errors or qualified links: $search / $error', async input => {
    const f = fixture();
    expect(await openBundledDocumentFallback({ ...f, ...input, documentId: LASER,
      currentProjectId: DEMO_PROJECT_ID })).toBe(false);
    expect(f.registry.isReady).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it('preserves membership error identity and document id', () => {
    const error = new DocumentNotMemberError(LASER);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('DocumentNotMemberError');
    expect(error.documentId).toBe(LASER);
  });
});

describe('bundled filename links', () => {
  it('finds the second project by filename and opens its owner before its document', async () => {
    const f = fixture({ filename: 'models/second.glb' });
    const entries = await bundledModelEntries(f.registry);
    expect(entries[0]).toMatchObject({ projectId: OWNER, documentId: LASER, filename: 'second.glb' });
    const result = await openBundledModelLink({ ...f, entries, model: 'second.glb', backend: f.demo,
      currentProjectId: DEMO_PROJECT_ID });
    expect(result.opened).toBe(true);
    expect(f.calls).toEqual([`project:${OWNER}`, `document:${LASER}`]);
  });

  it('rejects the same filename in two projects with a named error', async () => {
    const f = fixture({ filename: 'same.glb', duplicate: true });
    const entries = await bundledModelEntries(f.registry);
    await expect(openBundledModelLink({ ...f, entries, model: 'same.glb', backend: f.demo,
      currentProjectId: DEMO_PROJECT_ID })).rejects.toBeInstanceOf(AmbiguousBundledModelError);
    expect(f.calls).toEqual([]);
  });

  it('leaves an active project model to its existing open path', async () => {
    const f = fixture({ filename: 'second.glb' });
    const entries = await bundledModelEntries(f.registry);
    const result = await openBundledModelLink({ ...f, entries, model: 'second.glb', backend: null,
      currentProjectId: OWNER });
    expect(result.opened).toBe(false);
    expect(result.entry?.documentId).toBe(LASER);
    expect(f.calls).toEqual([]);
  });

  it('relocates the old Laser Welding filename even when the destination path changed', async () => {
    const f = fixture({ demo: { ...manifest(DEMO_PROJECT_ID), relocated: moved }, filename: 'new-name.glb' });
    const entries = await bundledModelEntries(f.registry);
    const result = await openBundledModelLink({ ...f, entries, model: 'LaserWeldingAssemblyStation.glb',
      backend: f.demo, currentProjectId: DEMO_PROJECT_ID });
    expect(result.opened).toBe(true);
    expect(f.calls).toEqual([`project:${OWNER}`, `document:${LASER}`]);
  });
});

describe('demo relocation scope', () => {
  it.each(['folder', 'browser'] as const)('never redirects a %s copy with the demo id', async kind => {
    const f = fixture({ demo: { ...manifest(DEMO_PROJECT_ID), relocated: moved } });
    const backend: ProjectReadProvider = {
      kind, writable: true, readManifest: vi.fn(async () => f.demoManifest),
      readDocument: async () => null, readSettings: async () => null,
    };
    expect(await relocatedBundledTarget(backend, LASER, f.registry)).toBeNull();
    expect(backend.readManifest).not.toHaveBeenCalled();
  });

  it('redirects the bundled demo identity after the move', async () => {
    const f = fixture({ demo: { ...manifest(DEMO_PROJECT_ID), relocated: moved } });
    expect(await relocatedBundledTarget(f.demo, LASER, f.registry)).toEqual({ projectId: OWNER, documentId: LASER });
    expect(f.registry.isReady).toBe(true);
  });

  it('an existing demo row wins over the relocation table', async () => {
    const f = fixture({ demo: { ...manifest(DEMO_PROJECT_ID, [LASER]), relocated: moved } });
    expect(relocatedTarget(f.demoManifest, LASER)).toBeNull();
    expect(await relocatedBundledTarget(f.demo, LASER, f.registry)).toBeNull();
  });

  it('never redirects a foreign remote backend with the demo id', async () => {
    const f = fixture({ demo: { ...manifest(DEMO_PROJECT_ID), relocated: moved } });
    const remote = new BundledBackend({ baseUrl: 'https://foreign.test/', fetchImpl: async () =>
      new Response(JSON.stringify(f.demoManifest)) });
    expect((await remote.readManifest())?.id).toBe(DEMO_PROJECT_ID);
    expect(await relocatedBundledTarget(remote, LASER, f.registry)).toBeNull();
  });

  it('preserves relocation and future fields through parse and merge writes', () => {
    const original = { ...manifest(DEMO_PROJECT_ID), relocated: moved, futureField: { enabled: true } };
    expect(isValidProjectV2(original)).toBe(true);
    const parsed = migrateManifest(original)!;
    const rewritten = JSON.parse(JSON.stringify(mergeManifest(parsed, { documents: [
      { id: 'doc_added', name: 'Added', path: 'added.glb' },
    ] })));
    expect(rewritten.relocated).toEqual(moved);
    expect(rewritten.futureField).toEqual(original.futureField);
  });
});
