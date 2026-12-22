// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { lazy } from 'react';
import { ThemeProvider } from '@mui/material/styles';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { SettingsSection } from '../src/core/hmi/settings/settings-helpers';
import { SettingsAnchorWindow } from '../src/core/hmi/settings/SettingsAnchorWindow';
import { deferredComponent, DeferredScope } from '../src/core/hmi/deferred-component';
import { LazyPanelBoundary } from '../src/core/hmi/LazyPanelBoundary';
import { SettingsAnchorTab, clearSettingsAnchor, getSettingsAnchor, setSettingsAnchor } from '../src/core/hmi/settings-anchor-store';
import { requestSettingsSection, clearRequestedSettingsTab } from '../src/core/hmi/settings-tab-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAppConfig } from '../src/core/rv-app-config';
import { modeManagerDouble } from './fixtures/mode-manager-double';
const env = vi.hoisted(() => ({ indexLoads: 0 }));
vi.mock('../src/core/hmi/settings/settings-search-index', async (importOriginal) => {
  env.indexLoads++;
  return await importOriginal<typeof import('../src/core/hmi/settings/settings-search-index')>();
});
vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/settings/VisualTab', async () => {
  const { SettingsSection } = await import('../src/core/hmi/settings/settings-helpers');
  return { VisualTab: () => <SettingsSection id="visual-lighting" title="Lighting & Shadows"><div>Light controls</div></SettingsSection> };
});
function mount() {
  const viewer = { leftPanelManager: new LeftPanelManager(), uiRegistry: new UIPluginRegistry(), modes: modeManagerDouble(), getPlugin: () => null, on: () => () => undefined };
  return render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer as never}><SettingsPanel onClose={vi.fn()} /></RVViewerProvider></ThemeProvider>);
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); clearSettingsAnchor(); clearRequestedSettingsTab(); setAppConfig({}); });
it('loads the index on focus, jumps, expands without persisting, scrolls and clears the anchor', async () => {
  localStorage.setItem('rv-settings-section-collapsed', JSON.stringify(['visual-lighting']));
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
  const before = env.indexLoads;
  mount();
  expect(env.indexLoads).toBe(before);
  const field = screen.getByRole('textbox', { name: 'Search settings' });
  fireEvent.focus(field);
  fireEvent.change(field, { target: { value: 'shadow' } });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  // The focus started the lazy import of the index. Wait for that import itself - under a loaded
  // dev server it takes longer than the one second findByText waits (LOP #403) - then for the row.
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(env.indexLoads, 'the index was loaded by the focus, not by the mount').toBe(before + 1);
  await screen.findByText('View › Visual');
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(scroll).toHaveBeenCalled());
  expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }));
  expect(getSettingsAnchor()).toBeNull();
  expect(localStorage.getItem('rv-settings-section-collapsed')).toBe('["visual-lighting"]');
  expect(document.querySelector('[data-settings-section="visual-lighting"]')).toBeTruthy();
});
it('retains deep links requested before the lazy panel mounts', async () => {
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
  requestSettingsSection('visual', 'visual-lighting');
  mount();
  await waitFor(() => expect(getSettingsAnchor()).toBeNull());
  expect(await screen.findByText('Light controls')).toBeVisible();
});
it('drops pending anchors on replacement search and unmount', () => {
  const view = mount();
  act(() => setSettingsAnchor('visual', 'missing'));
  fireEvent.change(screen.getByRole('textbox', { name: 'Search settings' }), { target: { value: 'new search' } });
  expect(getSettingsAnchor()).toBeNull();
  act(() => setSettingsAnchor('visual', 'missing'));
  view.unmount();
  expect(getSettingsAnchor()).toBeNull();
});
it('drops anchors on navigation and shows a dismissible timeout note', async () => {
  mount();
  await screen.findByText('Light controls');
  act(() => setSettingsAnchor('visual', 'missing'));
  fireEvent.click(screen.getByRole('tab', { name: 'Mouse & Touch' }));
  expect(getSettingsAnchor()).toBeNull();
  act(() => requestSettingsSection('visual', 'missing'));
  await screen.findByText('Light controls');
  vi.useFakeTimers();
  act(() => setSettingsAnchor('visual', 'missing'));
  act(() => vi.advanceTimersByTime(2001));
  expect(screen.getByRole('status')).toHaveTextContent('is not available in the current mode.');
  expect(getSettingsAnchor()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByRole('status')).toBeNull();
});
it('starts the window after a delayed body resolves and never lets an old body claim a newer anchor', async () => {
  let resolve!: (value: { default: () => React.JSX.Element }) => void;
  const Body = lazy(() => new Promise<{ default: () => React.JSX.Element }>(r => { resolve = r; }));
  const unavailable = vi.fn();
  setSettingsAnchor('old', 'target');
  const view = render(<SettingsAnchorTab.Provider value="old"><LazyPanelBoundary label="Test"><SettingsAnchorWindow tabId="old" onUnavailable={unavailable} /><Body /></LazyPanelBoundary></SettingsAnchorTab.Provider>);
  vi.useFakeTimers();
  act(() => vi.advanceTimersByTime(3000));
  expect(getSettingsAnchor()?.tabId).toBe('old');
  act(() => setSettingsAnchor('new', 'target'));
  await act(async () => resolve({ default: () => <SettingsSection id="target" title="Target">Body</SettingsSection> }));
  act(() => vi.advanceTimersByTime(3000));
  expect(getSettingsAnchor()?.tabId).toBe('new');
  expect(unavailable).not.toHaveBeenCalled();
  view.unmount();
});
it('a body import failure drops its anchor and preserves the error notice', async () => {
  const Body = lazy(() => Promise.reject(new Error('chunk unavailable')));
  setSettingsAnchor('visual', 'missing');
  render(<LazyPanelBoundary label="Settings tab" onError={() => clearSettingsAnchor()}><Body /></LazyPanelBoundary>);
  expect(await screen.findByTestId('lazy-panel-error')).toHaveTextContent('Settings tab could not be loaded.');
  expect(getSettingsAnchor()).toBeNull();
});

it('lets a body delayed beyond two seconds claim its original anchor after resolution', async () => {
  let resolve!: (value: { default: () => React.JSX.Element }) => void;
  const Body = lazy(() => new Promise<{ default: () => React.JSX.Element }>(r => { resolve = r; }));
  const unavailable = vi.fn();
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
  setSettingsAnchor('visual', 'target');
  render(<SettingsAnchorTab.Provider value="visual"><LazyPanelBoundary label="Test"><SettingsAnchorWindow tabId="visual" onUnavailable={unavailable} /><Body /></LazyPanelBoundary></SettingsAnchorTab.Provider>);
  vi.useFakeTimers();
  act(() => vi.advanceTimersByTime(3000));
  expect(getSettingsAnchor()?.sectionId).toBe('target');
  await act(async () => resolve({ default: () => <SettingsSection id="target" title="Target">Body</SettingsSection> }));
  expect(getSettingsAnchor()).toBeNull();
  expect(scroll).toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(2001));
  expect(unavailable).not.toHaveBeenCalled();
});
it('deferredComponent body imported beyond two seconds still lands the anchor', async () => {
  let resolve!: (value: { default: () => React.JSX.Element }) => void;
  const Body = deferredComponent(() => new Promise<{ default: () => React.JSX.Element }>(r => { resolve = r; }));
  const unavailable = vi.fn();
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
  vi.useFakeTimers();
  setSettingsAnchor('visual', 'target');
  render(<SettingsAnchorTab.Provider value="visual"><LazyPanelBoundary label="Test"><DeferredScope><SettingsAnchorWindow tabId="visual" onUnavailable={unavailable} /><Body /></DeferredScope></LazyPanelBoundary></SettingsAnchorTab.Provider>);
  act(() => vi.advanceTimersByTime(5000));
  expect(unavailable).not.toHaveBeenCalled();
  expect(getSettingsAnchor()?.sectionId).toBe('target');
  await act(async () => resolve({ default: () => <SettingsSection id="target" title="Target">Body</SettingsSection> }));
  expect(getSettingsAnchor()).toBeNull();
  expect(scroll).toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(2001));
  expect(unavailable).not.toHaveBeenCalled();
});
it('a section missing from a resolved deferred body still times out with the note', async () => {
  let resolve!: (value: { default: () => React.JSX.Element }) => void;
  const Body = deferredComponent(() => new Promise<{ default: () => React.JSX.Element }>(r => { resolve = r; }));
  const unavailable = vi.fn();
  vi.useFakeTimers();
  setSettingsAnchor('visual', 'missing');
  render(<SettingsAnchorTab.Provider value="visual"><LazyPanelBoundary label="Test"><DeferredScope><SettingsAnchorWindow tabId="visual" onUnavailable={unavailable} /><Body /></DeferredScope></LazyPanelBoundary></SettingsAnchorTab.Provider>);
  await act(async () => resolve({ default: () => <SettingsSection id="other" title="Other">Body</SettingsSection> }));
  act(() => vi.advanceTimersByTime(1999));
  expect(unavailable).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(2));
  expect(unavailable).toHaveBeenCalledWith('missing');
  expect(getSettingsAnchor()).toBeNull();
});
it('sequence-specific clears cannot consume a replacement request', () => {
  setSettingsAnchor('visual', 'old');
  const old = getSettingsAnchor()!;
  setSettingsAnchor('visual', 'new');
  clearSettingsAnchor(old.seq);
  expect(getSettingsAnchor()?.sectionId).toBe('new');
});
