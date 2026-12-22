// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, waitFor, fireEvent } from '@testing-library/react';
import { configureUsageGate, reserveUsageGate, settleUsageGate, requireTermsForAction, isUsageLocked, isInteractionLocked, whenUsageGranted } from '../src/core/hmi/usage-gate';
import { resetTermsGateForTests } from '../src/core/hmi/terms-gate';
import { DEMO_TERMS_VERSION, revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import { resolveFileViaImportProvider, type CadImportProvider } from '../src/core/import/rv-import-provider';
import { fetchAppConfig } from '../src/core/rv-app-config';
import { editorImportCadImpl } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { installRealTermsUi } from './helpers/install-terms-ui';
import { _resetWelcomeModalForTests, welcomeWillShow } from '../src/core/hmi/welcome-modal-store';
import { _resetStore } from '../src/core/hmi/ui-context-store';
import { _resetConnectStore, getConnectSnapshot } from '../src/core/hmi/connect-state';
import { applyConnectAgentApproval } from '../src/core/hmi/ai-consent-store';
import { TERMS_NOTICE_SEEN_PREFIX } from '../src/core/hmi/rv-storage-keys';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { _resetTermsNoticeForTests } from '../src/core/hmi/terms-notice-store';

// This suite models an unaddressed demo arrival. The real entry-intent module
// latches the browser worker's URL before beforeEach can replace its history.
vi.mock('../src/core/rv-entry-intent', async original => ({
  ...await original<typeof import('../src/core/rv-entry-intent')>(),
  hadDeepLinkAtEntry: () => false,
}));

installRealTermsUi();
const accept = () => document.querySelector<HTMLElement>('[data-testid="rv-terms-gate-accept"]')!;
const decline = () => document.querySelector<HTMLElement>('[data-testid="rv-terms-gate-not-now"]')!;
const originalUrl = location.href;
let welcomeDismissed: string | null;
const noticeSeenKey = `${TERMS_NOTICE_SEEN_PREFIX}${DEMO_TERMS_VERSION}`;
let noticeSeen: string | null;
let releaseViewPolicy = () => {};
beforeEach(() => {
  welcomeDismissed = localStorage.getItem('rv-welcome-dismissed');
  noticeSeen = localStorage.getItem(noticeSeenKey);
  history.replaceState(null, '', location.pathname);
  localStorage.removeItem('rv-welcome-dismissed');
  localStorage.removeItem(noticeSeenKey);
  _resetStore(); _resetConnectStore(); _resetWelcomeModalForTests(); _resetTermsNoticeForTests();
  applyConnectAgentApproval(getConnectSnapshot().serverUrl, null);
  releaseViewPolicy = setViewLockPolicy({});
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
  revokeTermsConsent();
  reserveUsageGate();
});
afterEach(() => {
  settleUsageGate(); resetTermsGateForTests(); revokeTermsConsent();
  document.getElementById('rv-deferred-terms-root')?.remove();
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  vi.unstubAllGlobals();
  releaseViewPolicy();
  if (welcomeDismissed === null) localStorage.removeItem('rv-welcome-dismissed');
  else localStorage.setItem('rv-welcome-dismissed', welcomeDismissed);
  if (noticeSeen === null) localStorage.removeItem(noticeSeenKey);
  else localStorage.setItem(noticeSeenKey, noticeSeen);
  history.replaceState(null, '', originalUrl);
});
it.each([false, true])('fresh demo releases interaction with terms pending (welcome dismissed: %s)', async dismissed => {
  if (dismissed) localStorage.setItem('rv-welcome-dismissed', '1');
  const expectedWelcome = welcomeWillShow();
  expect(expectedWelcome).toBe(!dismissed);
  await configureUsageGate(true, 'demo');
  let granted = false;
  void whenUsageGranted().then(() => { granted = true; });
  await Promise.resolve();
  expect(isInteractionLocked()).toBe(false);
  expect(isUsageLocked()).toBe(true);
  expect(granted).toBe(false);
  expect(document.querySelector('[data-rv-usage-gate], [role="dialog"]')).toBeNull();
  await act(async () => {
    await waitFor(() => expect(document.getElementById('rv-deferred-terms-root')).not.toBeNull());
  });
  await waitFor(() => expect(!!document.querySelector('[aria-label="Terms of use"]')).toBe(dismissed));
});
it.each([false, undefined])('false or missing config (%s) keeps the classic blocking gate', async setting => {
  const boot = configureUsageGate(setting, 'demo');
  await waitFor(() => expect(accept()).toBeTruthy());
  expect(isInteractionLocked()).toBe(true);
  fireEvent.click(accept()); await boot;
  await waitFor(() => expect(accept()).toBeNull()); // the classic dialog unmounts one tick later
  expect(isUsageLocked()).toBe(false);
});
it('developer builds keep the blocking gate even with the setting on', async () => {
  const boot = configureUsageGate(true, 'developer');
  await waitFor(() => expect(accept()).toBeTruthy());
  expect(isInteractionLocked()).toBe(true);
  fireEvent.click(accept()); await boot;
  await waitFor(() => expect(accept()).toBeNull()); // the classic dialog unmounts one tick later
});
it('failed settings.json closes the startup gate until terms are accepted', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const config = await fetchAppConfig();
  expect(config.termsOnFirstAction).toBeUndefined();
  const boot = configureUsageGate(config.termsOnFirstAction, 'demo');
  await waitFor(() => expect(accept()).toBeTruthy());
  expect(isInteractionLocked()).toBe(true);
  fireEvent.click(accept()); await boot;
  await waitFor(() => expect(accept()).toBeNull()); // the classic dialog unmounts one tick later
});
it('every editor mode entry waits for the scene and a refusal activates nothing', async () => {
  await configureUsageGate(true, 'demo');
  let sceneReady!: () => void;
  const scene = new Promise<void>(resolve => { sceneReady = resolve; });
  const host = {
    viewer: { whenSceneReady: () => scene }, setContext: vi.fn(), emit: vi.fn(),
    pluginsForMode: vi.fn(), enablePlugin: vi.fn(), disablePlugin: vi.fn(), callPlugin: vi.fn(),
  } as unknown as ModeHost;
  const modes = new ModeManager(host).register({ id: 'editor', label: 'Editor' });
  const entry = modes.setModeAsync('editor');
  await Promise.resolve();
  expect(document.querySelector('[data-rv-usage-gate]')).toBeNull();
  sceneReady(); await waitFor(() => expect(accept()).toBeTruthy());
  fireEvent.click(decline());
  expect(await entry).toBe(false);
  expect(modes.lastRefusal).toBe('Terms of use not accepted.');
  expect(host.pluginsForMode).not.toHaveBeenCalled();
  expect(host.setContext).not.toHaveBeenCalled();
});
it.each(['ui', 'mcp'] as const)('editor.importCad refuses %s with the same reason and no work', async origin => {
  await configureUsageGate(true, 'demo');
  const registry = new CommandRegistry();
  registry.register({ id: 'editor.importCad', label: 'Import CAD', readOnly: false,
    scope: 'none', available: true, unavailableReason: '', argsSchema: { relPath: 'string' },
    eagerImpl: editorImportCadImpl, impl: async () => editorImportCadImpl });
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const result = registry.execute('editor.importCad', { relPath: 'part.step' }, {
    origin, viewer: { currentModelRoot: null, modes: { activeMode: 'editor' } } as unknown as RVViewer,
  });
  await waitFor(() => expect(accept()).toBeTruthy());
  fireEvent.click(decline());
  expect(await result).toMatchObject({ ok: false, reason: 'Terms of use not accepted.' });
  expect(fetcher).not.toHaveBeenCalled();
});
it.each(['accept', 'decline', 'escape'])('concurrent action requests share one dialog and %s answer', async answer => {
  await configureUsageGate(true, 'demo');
  const a = requireTermsForAction('Import CAD');
  const b = requireTermsForAction('Enable AI control');
  await waitFor(() => expect(accept()).toBeTruthy());
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.body.textContent).toContain('Import CAD');
  expect(isInteractionLocked()).toBe(true);
  if (answer === 'accept') fireEvent.click(accept());
  else if (answer === 'decline') fireEvent.click(decline());
  else fireEvent.keyDown(window, { key: 'Escape' });
  expect(await a).toBe(answer === 'accept');
  expect(await b).toBe(answer === 'accept');
  expect(isInteractionLocked()).toBe(false);
  expect(isUsageLocked()).toBe(answer !== 'accept');
  if (answer === 'accept') expect(await requireTermsForAction('Save')).toBe(true);
  else {
    const retry = requireTermsForAction('Save');
    await waitFor(() => expect(accept()).toBeTruthy());
    fireEvent.click(accept()); expect(await retry).toBe(true);
  }
});
it('refused CAD import runs no provider; retry accepts once and later imports do not prompt', async () => {
  await configureUsageGate(true, 'demo');
  const resolve = vi.fn().mockResolvedValue({ ok: [{ kind: 'glb', bytes: new ArrayBuffer(0), suggestedName: 'part' }], failed: [] });
  const provider = { id: 'test', label: 'CAD', availability: () => 'ready', resolve } as unknown as CadImportProvider;
  const registry = { forFileName: () => provider };
  const file = new File(['cad'], 'part.step');
  const first = resolveFileViaImportProvider(registry, file);
  await waitFor(() => expect(accept()).toBeTruthy());
  fireEvent.click(decline());
  expect(await first).toEqual({ ok: false, error: 'Terms of use not accepted.' });
  expect(resolve).not.toHaveBeenCalled();
  const retry = resolveFileViaImportProvider(registry, file);
  await waitFor(() => expect(accept()).toBeTruthy()); fireEvent.click(accept());
  expect((await retry).ok).toBe(true);
  expect((await resolveFileViaImportProvider(registry, file)).ok).toBe(true);
  expect(resolve).toHaveBeenCalledTimes(2);
});
