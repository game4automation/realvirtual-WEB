// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { galleryLink, type GalleryCard } from '../src/core/hmi/welcome-gallery/welcome-gallery-collect';
import { documentLink } from '../src/core/project/rv-document-link';

it('routes identical document IDs through their owning sources', () => {
  const link = (route: GalleryCard['source']['route'], id = 'local') => new URL(galleryLink({
    source: { route, project: { id } }, document: { id: 'same' },
  } as GalleryCard, 'https://example.test/view/?projectUrl=old&scene=empty&model=old'));
  expect(link({ kind: 'bundled', code: 'robotics', isDemo: false }).search).toBe('?project=robotics&doc=same');
  expect(link({ kind: 'bundled', code: 'demo', isDemo: true }).search).toBe('?doc=same');
  expect(link({ kind: 'local' }, 'a').search).toBe('?project=a&doc=same');
  expect(link({ kind: 'local' }, 'b').search).toBe('?project=b&doc=same');
  const hosted = link({ kind: 'hosted', url: 'https://host.test/project.json' });
  expect(hosted.searchParams.get('projectUrl')).toBe('https://host.test/project.json');
  expect(hosted.searchParams.get('doc')).toBe('same');
  expect(hosted.searchParams.has('project')).toBe(false);
  expect(hosted.searchParams.has('scene')).toBe(false);
  expect(hosted.searchParams.has('model')).toBe(false);
});

it('preserves writer parameters and supports clearing the document', () => {
  const base = 'https://example.test/?projectUrl=P&option=o&scene=empty&model=m#camera';
  const url = new URL(documentLink(base, 'd'));
  expect(url.search).toBe('?projectUrl=P&option=o&doc=d');
  expect(url.hash).toBe('#camera');
  expect(new URL(documentLink(url.href, null)).searchParams.has('doc')).toBe(false);
});

const sourceState = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => sourceState.store }));
it('uses only delivered demo manifests plus the opened project, after registry readiness', async () => {
  const { readGallerySources } = await import('../src/core/hmi/welcome-gallery/welcome-gallery-sources');
  let ready!: () => void;
  const pending = new Promise<void>(resolve => { ready = resolve; });
  const demo = { id: 'demo', name: 'Delivered demo', kind: 'demo', documents: [] };
  const internal = { id: 'internal', kind: 'internal' };
  const readManifest = vi.fn(async () => demo);
  const list = () => [
    { projectId: 'demo', code: 'demo', isDemo: true, backend: { id: 'demo', readManifest } },
    { projectId: 'internal', code: 'internal', backend: { id: 'internal', readManifest: async () => internal } },
  ];
  sourceState.store = { getBundledRegistry: () => ({ ready: pending, list }),
    getProject: () => ({ id: 'customer', name: 'Opened showroom', documents: [] }), getBackend: () => ({ id: 'folder' }) };
  vi.stubGlobal('location', { href: 'https://example.test/?projectUrl=https%3A%2F%2Fhost.test%2Fproject.json' });
  try {
    const result = readGallerySources();
    expect(readManifest).not.toHaveBeenCalled();
    ready();
    const sources = await result;
    expect(sources.map(source => source.project.id)).toEqual(['demo', 'customer']);
    expect(sources[1]!.route).toEqual({ kind: 'hosted', url: 'https://host.test/project.json' });
    expect(readManifest).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});
