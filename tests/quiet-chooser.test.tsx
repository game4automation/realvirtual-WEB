// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LogoBadge } from '../src/core/hmi/ButtonPanel';
import { requestWelcomeModal } from '../src/core/hmi/welcome-modal-store';

const scene = vi.hoisted(() => ({ opened: Promise.resolve(), ready: Promise.resolve() }));
const entry = vi.hoisted(() => ({ search: '', hash: '' }));
vi.mock('../src/core/rv-entry-intent', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/rv-entry-intent')>();
  return { ...actual, hadDeepLinkAtEntry: () => actual.hasDeepLink(entry.search, entry.hash) };
});
// useOptionalViewer: the window views (register-window, plan-2578) ask for it; this tree has no provider.
vi.mock('../src/hooks/use-viewer', () => ({ useViewer: () => viewer, useOptionalViewer: () => null }));
const viewer = { whenDocumentOpened: () => scene.opened, whenSceneReady: () => scene.ready };
vi.mock('../src/plugins/kiosk-plugin', () => ({ useKioskHasTour: () => false, startKioskFromWelcome: () => {} }));
vi.mock('../src/core/hmi/WelcomeModal', () => ({ WelcomeModalHost: ({ open, onClose }: { open: boolean; onClose: () => void }) => open ? <button onClick={onClose}>Chooser</button> : null }));

const originalUrl = location.href;
beforeEach(() => { entry.search = ''; entry.hash = ''; scene.opened = Promise.resolve(); scene.ready = Promise.resolve(); localStorage.clear(); history.replaceState(null, '', location.pathname); });
afterEach(() => { cleanup(); history.replaceState(null, '', originalUrl); });

it.each(['?doc=x', '?project=x', '?mode=editor', '?connect=x', '#k=x', '#pw=x', '#tk=x'])('does not auto-open for %s after scene-ready', async link => {
  history.replaceState(null, '', location.pathname + link);
  entry.search = location.search; entry.hash = location.hash;
  // Boot may scrub secrets or replace the document URL before the HMI mounts.
  history.replaceState(null, '', location.pathname);
  await act(async () => { render(<LogoBadge />); });
  expect(screen.queryByText('Chooser')).toBeNull();
});
it('without a deep link waits for scene-ready before opening', async () => {
  let ready!: () => void;
  scene.ready = new Promise<void>(resolve => { ready = resolve; });
  render(<LogoBadge />);
  expect(screen.queryByText('Chooser')).toBeNull();
  await act(async () => { ready(); await scene.ready; });
  expect(await screen.findByText('Chooser')).toBeTruthy();
});
it('uses the arrival URL when boot later writes the opened document into history', async () => {
  let ready!: () => void;
  scene.ready = new Promise<void>(resolve => { ready = resolve; });
  history.replaceState(null, '', '?doc=boot-default');
  render(<LogoBadge />);
  await act(async () => { ready(); await scene.ready; });
  expect(await screen.findByText('Chooser')).toBeTruthy();
});
it('does not mistake the idle scene before the boot document opens for scene-ready', async () => {
  let opened!: () => void;
  scene.opened = new Promise<void>(resolve => { opened = resolve; });
  await act(async () => { render(<LogoBadge />); });
  expect(screen.queryByText('Chooser')).toBeNull();
  await act(async () => { opened(); await scene.opened; });
  expect(await screen.findByText('Chooser')).toBeTruthy();
});
it('Start requests and the logo can reopen the chooser on a deep link', async () => {
  history.replaceState(null, '', '?doc=x');
  entry.search = location.search;
  await act(async () => { render(<LogoBadge />); });
  act(() => requestWelcomeModal());
  fireEvent.click(await screen.findByText('Chooser'));
  expect(screen.queryByText('Chooser')).toBeNull();
  fireEvent.click(screen.getByTestId('rv-logo-badge'));
  expect(await screen.findByText('Chooser')).toBeTruthy();
});
