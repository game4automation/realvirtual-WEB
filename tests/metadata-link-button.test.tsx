// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { MetadataTooltipContent } from '../src/core/hmi/tooltip/MetadataTooltipContent';
import { openResolvedLink, releaseResolvedLink, type MetadataLinkTarget } from '../src/core/hmi/tooltip/metadata-link-resolver';
import { getProjectStore } from '../src/core/project/project-store';
// plan-2578 fix 5 (B2): a project PDF link is a view of `ui.panel.toggle {panelId:'pdf-viewer'}`
// with the document's project path as target; the object URL travels with it, owned by the viewer.
import { togglePdfDocument } from '../src/core/hmi/pdf-viewer-store';

vi.mock('../src/core/hmi/pdf-viewer-store', () => ({ togglePdfDocument: vi.fn() }));
const openPdfViewer = togglePdfDocument;
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

const viewer = { getPlugin: () => undefined } as unknown as RVViewer;
function show(url: string) {
  return render(createElement(MetadataTooltipContent, {
    viewer, data: { type: 'metadata', nodePath: 'Machine/Display', content: `<link url="${url}">Manual</link>` },
  }));
}

describe('metadata links after shared opener extraction', () => {
  it('uses the signal caption and preserves explicit nested labels with live values', async () => {
    const { SignalStore } = await import('../src/core/engine/rv-signal-store');
    const signalStore = new SignalStore();
    signalStore.register('LineSpeed', 'Cell/Speed', 123, 'PLCOutputInt');
    signalStore.setSignalMeta('LineSpeed', { comment: 'Controller caption' });
    const view = render(createElement(MetadataTooltipContent, {
      viewer: { ...viewer, signalStore } as RVViewer,
      data: { type: 'metadata', nodePath: 'Cell/Panel',
        content: '<signal>LineSpeed</signal><value label="Actual speed"><signal>LineSpeed</signal></value>' },
    }));
    expect(view.container.textContent).toContain('Controller caption');
    expect(view.container.textContent).toContain('Actual speed');
    expect(await screen.findAllByText(/123/)).toHaveLength(2);
    signalStore.createWriter('line', 'interface').set('LineSpeed', 456);
    expect(await screen.findAllByText(/456/)).toHaveLength(2);
  });

  it('keeps web and documentation links as ordinary secure new-tab anchors', async () => {
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(null);
    const view = show('HTTPS://example.org/manual');
    let anchor = await screen.findByRole('link', { name: 'Manual' });
    expect(anchor.getAttribute('href')).toBe('HTTPS://example.org/manual');
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');
    view.unmount(); show('components/drive');
    anchor = await screen.findByRole('link', { name: 'Manual' });
    expect(anchor.getAttribute('href')).toBe('https://doc.realvirtual.io/components/drive');
  });

  it('opens project PDFs repeatedly and leaves handed-over URLs with the PDF viewer', async () => {
    const releases: ReturnType<typeof vi.fn>[] = [];
    const backend = { readDocumentUrl: vi.fn(async () => {
      const index = releases.length;
      const release = vi.fn(); releases.push(release);
      return { url: `blob:pdf-${index}`, release };
    }) };
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend as never);
    const view = show('docs/manual.pdf');
    const button = await screen.findByRole('button', { name: 'Manual' });
    // A click before the target is resolved is a no-op, so click until the first open lands.
    await vi.waitFor(() => { fireEvent.click(button); expect(openPdfViewer).toHaveBeenCalled(); });
    expect(openPdfViewer).toHaveBeenCalledExactlyOnceWith('Manual', { type: 'url', url: 'blob:pdf-0' }, { ownsUrl: true, document: 'docs/manual.pdf' }, viewer);
    await vi.waitFor(() => expect(backend.readDocumentUrl).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => { fireEvent.click(button); expect(openPdfViewer).toHaveBeenCalledTimes(2); });
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    view.unmount();
    expect(releases[0]).not.toHaveBeenCalled();
    expect(releases[1]).not.toHaveBeenCalled();
    expect(releases[2]).toHaveBeenCalledOnce();
  });

  it('opens web/doc/non-PDF targets synchronously, retaining project ownership until release', () => {
    const release = vi.fn();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const project: MetadataLinkTarget = { kind: 'project', url: 'blob:picture', isPdf: false, release };
    expect(openResolvedLink({ kind: 'web', href: 'https://example.org' })).toBe(false);
    expect(openResolvedLink({ kind: 'doc', href: 'https://doc.realvirtual.io/components' })).toBe(false);
    expect(openResolvedLink(project)).toBe(false);
    expect(open).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenLastCalledWith('blob:picture', '_blank', 'noopener,noreferrer');
    expect(release).not.toHaveBeenCalled();
    releaseResolvedLink(project);
    expect(release).toHaveBeenCalledOnce();
  });

  it('releases a project target that resolves after its tooltip unmounts', async () => {
    let finish!: (target: { url: string; release(): void }) => void;
    const pending = new Promise<{ url: string; release(): void }>(resolve => { finish = resolve; });
    const backend = { readDocumentUrl: vi.fn(() => pending) };
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend as never);
    const view = show('docs/manual.pdf');
    await vi.waitFor(() => expect(backend.readDocumentUrl).toHaveBeenCalledOnce());
    view.unmount();
    const release = vi.fn();
    finish({ url: 'blob:late-manual', release });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(openPdfViewer).not.toHaveBeenCalled();
  });

  it('hands the same PDF target over only once and never releases the viewer-owned URL', () => {
    const release = vi.fn();
    const target: MetadataLinkTarget = { kind: 'project', url: 'blob:manual', isPdf: true, release };
    expect(openResolvedLink(target, 'Manual')).toBe(true);
    expect(openResolvedLink(target, 'Manual')).toBe(true);
    releaseResolvedLink(target);
    // Without a project path (a target built by hand) the URL is the identity.
    expect(openPdfViewer).toHaveBeenCalledExactlyOnceWith('Manual', { type: 'url', url: 'blob:manual' }, { ownsUrl: true, document: 'blob:manual' }, undefined);
    expect(release).not.toHaveBeenCalled();
  });
});
