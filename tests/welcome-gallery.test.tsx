// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { WelcomeGallery } from '../src/core/hmi/welcome-gallery/WelcomeGallery';
import { THUMBNAIL_BACKDROP } from '../src/core/thumbnails/thumbnail-backdrop';
import { setCustomBranding } from '../src/core/hmi/branding-store';
import { WelcomeModal } from '../src/core/hmi/WelcomeModal';
import { configureUsageGate } from '../src/core/hmi/usage-gate';
vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));

const state = vi.hoisted(() => ({ sources: [] as unknown[], release: vi.fn() }));
const preventNavigation = (event: MouseEvent) => {
  if ((event.target as Element).closest('a')) event.preventDefault();
};
// Capture phase: WelcomeModal stops click propagation inside the dialog (WelcomeModal.tsx onClick stopPropagation),
// so a bubbling listener never saw the "Open demo" click and the link navigated the test frame ("Cannot connect to
// the iframe" in the remote runs of 11.12.2026).
beforeEach(() => { document.addEventListener('click', preventNavigation, true); });
vi.mock('../src/core/hmi/welcome-gallery/welcome-gallery-sources', () => ({ readGallerySources: async () => state.sources }));
vi.mock('../src/core/thumbnails/rv-thumbnail-url-store', async () => {
  const { useEffect } = await import('react');
  return { useThumbnailUrl: () => { useEffect(() => state.release, []); return '/preview.png'; } };
});
afterEach(() => {
  document.removeEventListener('click', preventNavigation, true);
  cleanup(); setCustomBranding(null); state.sources = []; state.release.mockClear();
});

it('offers both editor routes, accepts clicks and explains an empty gallery', async () => {
  const accept = vi.fn();
  render(<WelcomeGallery acceptAndClose={accept} />);
  expect(screen.getByText('No demos in this project yet.')).toBeTruthy();
  const empty = screen.getByTestId('welcome-empty-editor');
  expect(empty.textContent).toContain('Start a new model');
  expect(empty.getAttribute('href')).toContain('?doc=new&mode=editor&import=0');
  // One entry tile (Thomas 11.12.2026): the empty editor, where the CAD import is available.
  expect(empty.textContent).toContain('import your CAD');
  expect(screen.queryByTestId('welcome-import-cad')).toBeNull();
  fireEvent.click(empty);
  expect(accept).toHaveBeenCalledOnce();
});

it('renders project cards with branding and releases thumbnails on unmount', async () => {
  state.sources = [{ project: { id: 'p', name: 'Delivered project', documents: [
    { id: 'd', name: 'Robot demo', thumbnail: 'preview.png', showcase: { Category: 'robotics' },
      documentInfo: { v: 1, summary: 'PLCopen motion program on SEW axes, ST code in the PLC editor.' } },
  ] }, backend: { id: 'p' }, route: { kind: 'bundled', code: 'p', isDemo: false } }];
  setCustomBranding({ name: 'Customer' });
  const accept = vi.fn();
  const mounted = render(<WelcomeGallery acceptAndClose={accept} />);
  await screen.findByText('Robot demo');
  expect(screen.getByText('Delivered project')).toBeTruthy();
  // The card says what the example contains (documentInfo.summary, Thomas 11.12.2026).
  expect(screen.getByTestId('welcome-gallery-summary').textContent).toBe('PLCopen motion program on SEW axes, ST code in the PLC editor.');
  expect(screen.queryByTestId('welcome-empty-editor')).toBeNull();
  expect(screen.queryByTestId('welcome-import-cad')).toBeNull();
  const image = screen.getByAltText('');
  expect(image.getAttribute('src')).toBe('/preview.png');
  const style = document.createElement('div').style;
  style.backgroundColor = THUMBNAIL_BACKDROP;
  expect(getComputedStyle(image).backgroundColor).toBe(style.backgroundColor);
  fireEvent.click(screen.getByText('Open demo'));
  expect(accept).toHaveBeenCalledOnce();
  mounted.unmount();
  expect(state.release).toHaveBeenCalledOnce();
});

it('a gallery click passes through the welcome terms acceptance', async () => {
  await configureUsageGate(false, 'off');
  localStorage.removeItem('rv-terms-accepted');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
  state.sources = [{ project: { id: 'p', name: 'Project', documents: [
    { id: 'd', name: 'Demo', showcase: { Category: 'robotics' } },
  ] }, backend: { id: 'p' }, route: { kind: 'local' } }];
  const close = vi.fn();
  try {
    render(<WelcomeModal open auto={false} onClose={close} />);
    fireEvent.click(await screen.findByText('Open demo'));
    expect(close).toHaveBeenCalledOnce();
    expect(localStorage.getItem('rv-terms-accepted')).toBe('1');
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem('rv-terms-accepted');
  }
});
