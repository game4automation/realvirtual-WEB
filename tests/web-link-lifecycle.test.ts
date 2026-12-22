// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../src/core/rv-viewer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene, Mesh, BoxGeometry, MeshStandardMaterial } from 'three';
import { RVWebLink, type WebLinkHost } from '../src/core/engine/rv-web-link';
import { createPlainWebLinkHost, getWebLinkHost, registerWebLinkHost } from '../src/core/engine/rv-web-link-host';
import { activate as activateWebLinkViewer } from '../src/features/web-link.body';
import { getProjectStore } from '../src/core/project/project-store';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { getCapabilities, getRegisteredFactories, setComponentInstance, removeComponentInstance } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { ComponentEventDispatcher } from '../src/core/engine/rv-component-event-dispatcher';
import type { ViewerHost } from '../src/core/engine/rv-viewer-host';
import { DOC_BASE_URL, openResolvedLink, type LinkFileSource } from '../src/core/hmi/tooltip/metadata-link-resolver';
// plan-2578 fix 5 (B2): a project PDF link is a view of `ui.panel.toggle {panelId:'pdf-viewer'}`
// with the document's project path as target; the object URL travels with it, owned by the viewer.
// The hand-over is `togglePdfDocument`; the direct `openPdfViewer` stays mocked and must stay unused.
import { openPdfViewer as directOpenPdfViewer, togglePdfDocument } from '../src/core/hmi/pdf-viewer-store';
import { buildButtonScene, PATHS } from './scene-button-fixture';
import { lazyCoreComponentFeatures } from '../src/core/engine/rv-lazy-core-components';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { objectToGlb } from '../src/core/import/rv-import-object';

vi.mock('../src/core/hmi/pdf-viewer-store', () => ({ openPdfViewer: vi.fn(), togglePdfDocument: vi.fn() }));
const openPdfViewer = togglePdfDocument;
const components: RVWebLink[] = [];
afterEach(() => {
  try {
    for (const c of components.splice(0)) c.dispose();
    expect(directOpenPdfViewer).not.toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); vi.clearAllMocks(); }
});

function fixture(url: string, source: LinkFileSource | null = null, host: Partial<Omit<WebLinkHost, 'source'>> | null = {}) {
  const node = new Object3D(); node.name = 'Display';
  node.userData.realvirtual = { WebLink: { Url: url } };
  const registry = new NodeRegistry(); registry.registerNode('Display', node);
  const events = new EventEmitter<ViewerEvents>();
  const link = host === null ? new RVWebLink(node)
    : new RVWebLink(node, { ...createPlainWebLinkHost(() => source), ...host });
  link.Url = url;
  const factory = getRegisteredFactories().get('WebLink')!;
  factory.afterCreate!(link, node);
  link.init({ registry, events } as ComponentContext);
  components.push(link);
  const click = () => link.onClick({ path: 'Display', node });
  return { link, node, click, registry, events };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function probingFixture(path: string) {
  const head = deferred<Response>();
  const probe = vi.fn(() => head.promise);
  const open = vi.fn(() => false);
  const release = vi.fn();
  const url = new URL(`/project/${path}`, document.baseURI).href;
  const f = fixture(path, { readDocumentUrl: async () => ({ url, release }) }, { probe, open });
  await Promise.resolve(); await Promise.resolve();
  expect(probe).toHaveBeenCalledExactlyOnceWith(url, {
    method: 'HEAD', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
  });
  return { ...f, head, probe, open, release, url };
}

describe('WebLink targets and lifecycle', () => {
  it('the plain host opens a project PDF synchronously in a secure new tab and retains URL ownership', async () => {
    const url = URL.createObjectURL(new Blob(['manual']));
    const release = vi.fn(() => URL.revokeObjectURL(url));
    const source = { readDocumentUrl: vi.fn(async () => ({ url, release })) };
    const f = fixture('docs/manual.pdf', source);
    await Promise.resolve(); await Promise.resolve();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const time = vi.spyOn(performance, 'now').mockReturnValue(1000);
    f.click();
    time.mockReturnValue(1600);
    f.click();
    expect(open).toHaveBeenNthCalledWith(1, url, '_blank', 'noopener,noreferrer');
    expect(open).toHaveBeenNthCalledWith(2, url, '_blank', 'noopener,noreferrer');
    expect(openPdfViewer).not.toHaveBeenCalled();
    expect(source.readDocumentUrl).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    f.link.dispose();
    expect(release).toHaveBeenCalledOnce();
  });

  it('the lazy full viewer feature installs project-file resolution and PDF hand-over before construction', async () => {
    const previous = getWebLinkHost();
    const url = URL.createObjectURL(new Blob(['manual']));
    const release = vi.fn(() => URL.revokeObjectURL(url));
    const source = { readDocumentUrl: vi.fn(async () => ({ url, release })) };
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(source as never);
    try {
      const viewer = { getPlugin: () => undefined } as unknown as RVViewer;
      activateWebLinkViewer(viewer);
      const f = fixture('docs/manual.pdf', null, null);
      await Promise.resolve(); await Promise.resolve();
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      f.link.Label = 'Manual';
      f.click();
      expect(openPdfViewer).toHaveBeenCalledExactlyOnceWith('Manual', { type: 'url', url }, { ownsUrl: true, document: 'docs/manual.pdf' }, viewer);
      expect(open).not.toHaveBeenCalled();
      await Promise.resolve(); await Promise.resolve();
      f.link.dispose();
      expect(release).toHaveBeenCalledOnce(); // Only the replacement target is still component-owned.
    } finally {
      registerWebLinkHost(previous);
      URL.revokeObjectURL(url); // The mocked viewer owns the first target.
    }
  });

  it('opens the project target while its probe is pending', async () => {
    const f = await probingFixture('docs/image.png');
    f.click();
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      { kind: 'project', url: f.url, isPdf: false, release: f.release, path: 'docs/image.png' }, 'docs/image.png',
    );
    expect(f.release).not.toHaveBeenCalled();
    f.head.resolve(new Response(null, { status: 200 }));
    await f.head.promise;
    f.link.dispose();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it.each([404, 410])('opens documentation for a project file whose probe returns %s and releases it once', async status => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const f = await probingFixture('components/drive');
    f.head.resolve(new Response(null, { status }));
    await f.head.promise;
    f.click();
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      { kind: 'doc', href: `${DOC_BASE_URL}components/drive` }, 'components/drive',
    );
    expect(info).toHaveBeenCalledExactlyOnceWith(
      '[WebLink] "Display": "components/drive" is no file of the open project, opening the documentation page',
    );
    expect(f.probe).toHaveBeenCalledOnce();
    f.link.dispose();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it.each([
    ['components/drive', 'doc'], ['docs/page.html', 'project'], ['docs/page.htm', 'project'],
    ['docs/PAGE.HTML', 'project'],
  ] as const)('handles an HTML response for %s as %s', async (path, kind) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const f = await probingFixture(path);
    f.head.resolve(new Response(null, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    await f.head.promise;
    f.click();
    expect(f.open).toHaveBeenCalledExactlyOnceWith(kind === 'doc'
      ? { kind: 'doc', href: `${DOC_BASE_URL}${path}` }
      : { kind: 'project', url: f.url, isPdf: false, release: f.release, path }, path);
    expect(f.release).toHaveBeenCalledTimes(kind === 'doc' ? 1 : 0);
    expect(info).toHaveBeenCalledTimes(kind === 'doc' ? 1 : 0);
    f.link.dispose();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it.each([0, 200, 405, 501, 403, 500])('keeps a project target for a probe status of %s', async status => {
    const f = await probingFixture('docs/image.png');
    f.head.resolve(status === 0 ? Response.error()
      : new Response(null, { status, headers: { 'content-type': 'image/png' } }));
    await f.head.promise;
    f.click();
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      { kind: 'project', url: f.url, isPdf: false, release: f.release, path: 'docs/image.png' }, 'docs/image.png',
    );
    expect(f.release).not.toHaveBeenCalled();
  });

  it('keeps a project target when the probe fails with a network error', async () => {
    const f = await probingFixture('docs/image.png');
    f.head.reject(new TypeError('Network error'));
    await f.head.promise.catch(() => {});
    f.click();
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      { kind: 'project', url: f.url, isPdf: false, release: f.release, path: 'docs/image.png' }, 'docs/image.png',
    );
    expect(f.release).not.toHaveBeenCalled();
  });

  it('keeps a project target when the probe rejects with AbortError', async () => {
    const f = await probingFixture('docs/image.png');
    f.head.reject(new DOMException('Probe aborted', 'AbortError'));
    await f.head.promise.catch(() => {});
    f.click();
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      { kind: 'project', url: f.url, isPdf: false, release: f.release, path: 'docs/image.png' }, 'docs/image.png',
    );
    expect(f.release).not.toHaveBeenCalled();
  });

  it('does not probe a foreign-origin project target and refuses its click', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = vi.fn();
    const open = vi.fn(() => false);
    const release = vi.fn();
    const f = fixture('docs/a.pdf', {
      readDocumentUrl: async () => ({ url: 'https://other.example/a.pdf', release }),
    }, { probe, open });
    await Promise.resolve(); await Promise.resolve();
    expect(probe).not.toHaveBeenCalled();
    f.click();
    expect(open).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['http://example.org/a.pdf', 'https://example.org/a.pdf'])(
    'does not probe an absolute web Url %s', async url => {
      const probe = vi.fn();
      const open = vi.fn(() => false);
      const f = fixture(url, null, { probe, open });
      await Promise.resolve(); await Promise.resolve();
      f.click();
      expect(probe).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledExactlyOnceWith({ kind: 'web', href: url }, url);
    },
  );

  it.each(['url', 'dispose'] as const)('does not restore or release a target again when its probe finishes after %s', async change => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const f = await probingFixture('components/drive');
    if (change === 'url') {
      f.link.Url = 'https://example.org/new';
      f.link.reapplyConfig();
    } else f.link.dispose();
    expect(f.release).toHaveBeenCalledOnce();
    f.head.resolve(new Response(null, { status: 404 }));
    await f.head.promise;
    expect(f.release).toHaveBeenCalledOnce();
    f.click();
    if (change === 'url') {
      expect(f.open).toHaveBeenCalledExactlyOnceWith(
        { kind: 'web', href: 'https://example.org/new' }, 'https://example.org/new',
      );
    } else expect(f.open).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    f.link.dispose();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('keeps the new project target when a pending PDF probe reports missing after handover', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const heads = [deferred<Response>(), deferred<Response>()];
    const releases = [vi.fn(), vi.fn()];
    const url = new URL('/project/docs/manual.pdf', document.baseURI).href;
    const source = { readDocumentUrl: vi.fn()
      .mockResolvedValueOnce({ url, release: releases[0] })
      .mockResolvedValueOnce({ url, release: releases[1] }) };
    const probe = vi.fn().mockReturnValueOnce(heads[0].promise).mockReturnValueOnce(heads[1].promise);
    const open = vi.fn<WebLinkHost['open']>(() => false).mockImplementationOnce(openResolvedLink);
    const f = fixture('docs/manual.pdf', source, { probe, open });
    await Promise.resolve(); await Promise.resolve();
    const time = vi.spyOn(performance, 'now').mockReturnValue(1000);
    f.click();
    expect(openPdfViewer).toHaveBeenCalledExactlyOnceWith(
      'docs/manual.pdf', { type: 'url', url }, { ownsUrl: true, document: 'docs/manual.pdf' }, undefined,
    );
    await Promise.resolve(); await Promise.resolve();
    expect(probe).toHaveBeenCalledTimes(2);
    heads[0].resolve(new Response(null, { status: 404 }));
    await heads[0].promise;
    time.mockReturnValue(1600);
    f.click();
    expect(open).toHaveBeenNthCalledWith(2,
      { kind: 'project', url, isPdf: true, release: releases[1], path: 'docs/manual.pdf' }, 'docs/manual.pdf',
    );
    expect(info).not.toHaveBeenCalled();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(releases[1]).not.toHaveBeenCalled();
    heads[1].resolve(new Response(null, { status: 200 }));
    await heads[1].promise;
    f.link.dispose();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(releases[1]).toHaveBeenCalledOnce();
  });

  it('does not probe a backend blob target', async () => {
    const url = URL.createObjectURL(new Blob(['image']));
    const release = vi.fn(() => URL.revokeObjectURL(url));
    const probe = vi.fn();
    const open = vi.fn(() => false);
    const f = fixture('docs/image.png', { readDocumentUrl: async () => ({ url, release }) }, { probe, open });
    await Promise.resolve(); await Promise.resolve();
    f.click();
    expect(probe).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      { kind: 'project', url, isPdf: false, release, path: 'docs/image.png' }, 'docs/image.png',
    );
    f.link.dispose();
    expect(release).toHaveBeenCalledOnce();
  });

  it('hands project PDFs to the built-in viewer twice, preparing a new object URL after each click', async () => {
    const urls = Array.from({ length: 3 }, () => URL.createObjectURL(new Blob(['manual'])));
    const releases = urls.map(url => vi.fn(() => URL.revokeObjectURL(url)));
    let n = 0;
    const source = { readDocumentUrl: vi.fn(async () => {
      const index = n++;
      return { url: urls[index], release: releases[index] };
    }) };
    const f = fixture('docs/manual.pdf', source, { open: openResolvedLink });
    await vi.waitFor(() => expect(source.readDocumentUrl).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    const time = vi.spyOn(performance, 'now').mockReturnValue(1000);
    f.click();
    expect(openPdfViewer).toHaveBeenNthCalledWith(1, 'docs/manual.pdf', { type: 'url', url: urls[0] }, { ownsUrl: true, document: 'docs/manual.pdf' }, undefined);
    await vi.waitFor(() => expect(source.readDocumentUrl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    time.mockReturnValue(1600);
    f.click();
    expect(openPdfViewer).toHaveBeenNthCalledWith(2, 'docs/manual.pdf', { type: 'url', url: urls[1] }, { ownsUrl: true, document: 'docs/manual.pdf' }, undefined);
    await Promise.resolve(); await Promise.resolve();
    f.link.dispose();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(releases[1]).not.toHaveBeenCalled();
    expect(releases[2]).toHaveBeenCalledOnce();
    // The mocked PDF viewer owns these two URLs after handover.
    URL.revokeObjectURL(urls[0]); URL.revokeObjectURL(urls[1]);
  });

  it('releases an unconsumed target on URL replacement and on dispose', async () => {
    const release = vi.fn();
    const f = fixture('docs/a.png', { readDocumentUrl: async () => ({ url: 'blob:image', release }) });
    await Promise.resolve(); await Promise.resolve();
    f.link.Url = 'https://example.org'; f.link.reapplyConfig();
    expect(release).toHaveBeenCalledOnce();
    f.link.Url = 'docs/b.png'; f.link.reapplyConfig();
    await Promise.resolve(); await Promise.resolve();
    f.link.dispose();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('drops stale async results after URL replacement or a model clear', async () => {
    const pending: Array<(value: { url: string; release(): void }) => void> = [];
    const release = vi.fn();
    const f = fixture('docs/first.pdf', {
      readDocumentUrl: () => new Promise(resolve => { pending.push(resolve); }),
    });
    f.link.Url = 'docs/second.pdf'; f.link.reapplyConfig();
    pending[0]({ url: 'blob:first', release });
    await Promise.resolve(); await Promise.resolve();
    expect(release).toHaveBeenCalledOnce();
    f.events.emit('model-cleared');
    pending[1]({ url: 'blob:second', release });
    await Promise.resolve(); await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('opens other project files synchronously and releases them on dispose', async () => {
    const url = URL.createObjectURL(new Blob(['image']));
    const release = vi.fn(() => URL.revokeObjectURL(url));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const f = fixture('docs/a.png', { readDocumentUrl: async () => ({ url, release }) });
    await Promise.resolve(); await Promise.resolve();
    f.click();
    expect(open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noopener,noreferrer');
    expect(release).not.toHaveBeenCalled();
    f.link.dispose();
    expect(release).toHaveBeenCalledOnce();
  });

  it('falls back to the documentation site for a relative slug the project does not hold', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const f = fixture('components/drive', { readDocumentUrl: async () => null });
    await Promise.resolve(); await Promise.resolve();
    f.click();
    expect(open).toHaveBeenCalledExactlyOnceWith('https://doc.realvirtual.io/components/drive', '_blank', 'noopener,noreferrer');
  });

  it.each(['HTTPS://example.org', 'docs/manual.pdf', 'components/drive'])(
    'loads and runs WebLink %s through the plain embed host and destructive bake', async authoredUrl => {
      const url = URL.createObjectURL(new Blob(['manual']));
      const release = vi.fn(() => URL.revokeObjectURL(url));
      const source = { readDocumentUrl: vi.fn(async (path: string) => path === 'docs/manual.pdf' ? { url, release } : null) };
      const restoreHost = registerWebLinkHost(createPlainWebLinkHost(() => source));
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      const root = new Object3D(); root.name = 'Embed';
      const node = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); node.name = 'Link'; root.add(node);
      node.userData.realvirtual = { WebLink: { Url: authoredUrl } };
      const bakeRegistry = new BakeRegistry();
      let result: Awaited<ReturnType<typeof loadBakedGLB>> | undefined;
      try {
        result = await loadBakedGLB('embed-link.glb', new Scene(), { data: await objectToGlb(root), features: lazyCoreComponentFeatures, bakeRegistry });
        const entries = result.registry.getAll<RVWebLink>('WebLink');
        expect(entries).toHaveLength(1);
        expect(entries[0].instance.Url).toBe(authoredUrl);
        await Promise.resolve(); await Promise.resolve();
        const instance = entries[0].instance;
        instance.onClick({ path: result.registry.getPathForNode(instance.node)!, node: instance.node });
        expect(open).toHaveBeenCalledExactlyOnceWith(authoredUrl === 'docs/manual.pdf' ? url
          : authoredUrl === 'components/drive' ? `${DOC_BASE_URL}${authoredUrl}` : authoredUrl,
        '_blank', 'noopener,noreferrer');
        expect(openPdfViewer).not.toHaveBeenCalled();
        entries[0].instance.dispose();
        expect(release).toHaveBeenCalledTimes(authoredUrl === 'docs/manual.pdf' ? 1 : 0);
      } finally {
        restoreHost();
        URL.revokeObjectURL(url);
        if (result?.bakeInstance) bakeRegistry.release(result.bakeInstance);
        if (result?.bakedAsset) { result.bakedAsset.retired = true; result.bakedAsset.dispose(); }
      }
  });
});

describe('component click gate and first-handler order', () => {
  it('keeps SceneButtonMoveable, EmergencyButton3D and HandleSwitch3D gated', () => {
    const h = buildButtonScene();
    const events = new EventEmitter<ViewerEvents>();
    const host = { on: events.on.bind(events), logicRunState: 'gated' } as ViewerHost;
    const dispatcher = new ComponentEventDispatcher(host, h.registry);
    try {
      for (const type of ['SceneButtonMoveable', 'EmergencyButton3D', 'HandleSwitch3D']) {
        expect(getCapabilities(type).clickWhenGated).toBe(false);
        expect(getCapabilities(type).ui.pinOnClick).toBe(true);
      }
      const cap = h.cap(PATHS.pushCap);
      events.emit('object-clicked', { path: PATHS.pushCap, node: cap.node });
      expect(h.signalStore.getByPath(PATHS.automaticButtonSignal)).toBe(false);
    } finally { dispatcher.dispose(); h.sceneButtonManager.clear(); }
  });

  it('does not skip an earlier button to reach a gated-click-capable WebLink', () => {
    const f = fixture('https://example.org');
    const events = new EventEmitter<ViewerEvents>();
    const host = { on: events.on.bind(events), logicRunState: 'active' } as ViewerHost;
    const dispatcher = new ComponentEventDispatcher(host, f.registry);
    const first = { node: f.node, isOwner: true, init() {}, onClick: vi.fn() };
    removeComponentInstance(f.node, f.link);
    setComponentInstance(f.node, first);
    setComponentInstance(f.node, f.link);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      events.emit('object-clicked', { path: 'Display', node: f.node });
      expect(first.onClick).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();
      (host as { logicRunState: string }).logicRunState = 'gated';
      events.emit('object-clicked', { path: 'Display', node: f.node });
      expect(first.onClick).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();
    } finally { dispatcher.dispose(); }
  });
});
