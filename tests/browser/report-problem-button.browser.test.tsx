// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ActivityBar } from '../../src/core/hmi/ActivityBar';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { UIPluginRegistry } from '../../src/core/rv-ui-registry';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { setAppConfig } from '../../src/core/rv-app-config';
import { activateContext, deactivateContext, registerUIElement } from '../../src/core/hmi/ui-context-store';
import { diagnosticsCollector } from '../../src/core/diagnostics/rv-diagnostics-collector';
import { markDiagnosticsSeen } from '../../src/core/diagnostics/rv-diagnostics-unread';
import { modeManagerDouble } from '../fixtures/mode-manager-double';

vi.setConfig({ testTimeout: 10_000 });

const layout = vi.hoisted(() => ({ mobile: false }));
vi.mock('../../src/hooks/use-mobile-layout', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));
vi.mock('../../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));
vi.mock('../../src/core/hmi/ButtonPanel', () => ({
  ButtonPanel: () => <div />,
  LogoBadge: () => <button type="button" aria-label="About">realvirtual</button>,
}));

let originalUrl: string;
let originalHistoryState: unknown;
let fetchSpy: ReturnType<typeof vi.fn<typeof fetch>>;
let prefillEmail: string | null;

function mount(allowlist?: readonly ('about' | 'report-problem')[]) {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editor = {
    subscribe: () => () => undefined, getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(), setSettingsOpen: vi.fn(),
  };
  const viewer = {
    leftPanelManager: new LeftPanelManager(), uiRegistry: new UIPluginRegistry(), modes: modeManagerDouble(),
    applyVisualSettings: vi.fn(), clearModel: vi.fn(), renderBackend: 'three',
    hasRenderBackend: () => false, onRenderBackendChange: () => () => undefined, setRenderBackend: vi.fn(),
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : null, on: () => () => undefined,
  };
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}><ActivityBar entryAllowlist={allowlist} /></RVViewerProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  originalUrl = window.location.href;
  originalHistoryState = window.history.state;
  layout.mobile = false;
  prefillEmail = 'operator@example.com';
  setAppConfig({});
  diagnosticsCollector.clear();
  markDiagnosticsSeen();
  localStorage.removeItem('rv-left-panel-active');
  registerUIElement('report-problem', {});
  fetchSpy = vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    const body = path === '/health' ? { status: 'ok', capabilities: { diagSend: true } }
      : path === '/diag/prefill' ? { email: prefillEmail, licenseId: null }
      : path === '/diag/snapshot' ? {
        snapshotId: 'button-snapshot', snapshotHash: 'a'.repeat(64), sizeBytes: 100,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        scope: { tabs: 1, windowMinutes: JSON.parse(String(init?.body)).minutes, lines: 1, droppedLines: 0 },
        preview: ['Filtered error'],
      } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  cleanup();
  window.history.replaceState(originalHistoryState, '', originalUrl);
  deactivateContext('report-hidden');
  registerUIElement('report-problem', {});
  setAppConfig({});
  diagnosticsCollector.clear();
  markDiagnosticsSeen();
  localStorage.removeItem('rv-diagnostics-last-seen');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Report a problem activity entry', () => {
  it('renders the bug button in the desktop bottom group and opens the send dialog', async () => {
    mount();
    const group = screen.getByTestId('activity-report-problem');
    expect(group.dataset.activityGroup).toBe('bottom');
    expect(group.querySelector('[data-testid="BugReportOutlinedIcon"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem or suggest an improvement' }));
    await screen.findByRole('textbox', { name: 'What happened?' }, { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId('diagnostics-scope').textContent).toContain('1 tabs'));
    expect((screen.getByRole('textbox', { name: /Your e-mail address/ }) as HTMLInputElement).value).toBe(prefillEmail);
    expect(screen.getByText(/Isolated numbers/).textContent).toContain('unverified sender');
    expect((screen.getByRole('button', { name: 'Send to realvirtual support' }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetchSpy.mock.calls.some(([url]) => String(url) === '/diag/send')).toBe(false);
  });

  it('offers the same action in the mobile overflow menu', async () => {
    layout.mobile = true;
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Report a problem or suggest an improvement' }));
    await screen.findByRole('textbox', { name: 'What happened?' }, { timeout: 5000 });
    expect((screen.getByRole('textbox', { name: /Your e-mail address/ }) as HTMLInputElement).value).toBe(prefillEmail);
    expect(fetchSpy.mock.calls.some(([url]) => String(url) === '/diag/send')).toBe(false);
  });

  it('requires a valid e-mail and fresh consent when the address changes', async () => {
    prefillEmail = null;
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem or suggest an improvement' }));
    const email = await screen.findByRole('textbox', { name: /Your e-mail address/ }, { timeout: 5000 });
    const send = screen.getByRole('button', { name: 'Send to realvirtual support' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(email, { target: { value: 'invalid' } });
    expect(send.disabled).toBe(true);
    expect(fetchSpy.mock.calls.some(([url]) => String(url) === '/diag/snapshot')).toBe(false);
    fireEvent.change(email, { target: { value: 'operator@example.com' } });
    await waitFor(() => expect(screen.getByTestId('diagnostics-scope').textContent).toContain('1 tabs'));
    fireEvent.click(screen.getByRole('checkbox'));
    expect(send.disabled).toBe(false);
    fireEvent.change(email, { target: { value: 'reply@example.com' } });
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect(send.disabled).toBe(true);
    await waitFor(() => expect(fetchSpy.mock.calls.filter(([url]) => String(url) === '/diag/snapshot')).toHaveLength(2));
    const snapshots = fetchSpy.mock.calls.filter(([url]) => String(url) === '/diag/snapshot');
    expect(JSON.parse(String(snapshots[1][1]?.body)).email).toBe('reply@example.com');
    expect(fetchSpy.mock.calls.some(([url]) => /\/consent$|^\/diag\/send$/.test(String(url)))).toBe(false);
  });

  it('honours the shell entry allowlist for report-problem', () => {
    mount(['about']);
    expect(screen.queryByRole('button', { name: 'Report a problem or suggest an improvement' })).toBeNull();
  });

  it.each([false, true])('honours report-problem presentation visibility (mobile=%s)', mobile => {
    layout.mobile = mobile;
    registerUIElement('report-problem', { hiddenIn: ['report-hidden'] });
    activateContext('report-hidden');
    mount();
    if (mobile) fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(screen.queryByText('Report a problem or suggest an improvement')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Report a problem or suggest an improvement' })).toBeNull();
  });

  it('marks new collector errors, clears the dot on opening, and marks later errors again', async () => {
    mount();
    const dot = () => screen.getByTestId('report-problem-badge').querySelector('.MuiBadge-badge')!;
    expect(dot().classList.contains('MuiBadge-invisible')).toBe(true);
    act(() => diagnosticsCollector.add({ lvl: 'warn', cat: 'test', msg: 'A warning alone does not mark the bug.' }));
    expect(dot().classList.contains('MuiBadge-invisible')).toBe(true);
    act(() => diagnosticsCollector.add({ lvl: 'error', cat: 'test', msg: 'New error' }));
    expect(dot().classList.contains('MuiBadge-invisible')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem or suggest an improvement' }));
    await screen.findByRole('dialog', {}, { timeout: 5000 });
    await waitFor(() => expect(dot().classList.contains('MuiBadge-invisible')).toBe(true));
    expect(JSON.parse(localStorage.getItem('rv-diagnostics-last-seen')!).openedAt).toEqual(expect.any(Number));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    act(() => diagnosticsCollector.add({ lvl: 'error', cat: 'test', msg: 'Error after opening' }));
    expect(dot().classList.contains('MuiBadge-invisible')).toBe(false);
  });

  it('shows the unread dot in the mobile menu too', () => {
    layout.mobile = true;
    mount();
    act(() => diagnosticsCollector.add({ lvl: 'error', cat: 'test', msg: 'Mobile error' }));
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(screen.getByTestId('report-problem-badge').querySelector('.MuiBadge-badge')?.classList.contains('MuiBadge-invisible')).toBe(false);
  });

  it('opens from the CONNECT tray URL and removes only report-problem, preserving state and fragment', async () => {
    const url = new URL(originalUrl);
    url.searchParams.set('keep', 'yes');
    url.searchParams.set('report-problem', '1');
    url.hash = '#preserved';
    const historyState = { fromTray: true };
    window.history.replaceState(historyState, '', url.href);
    mount();
    await screen.findByRole('textbox', { name: 'What happened?' }, { timeout: 5000 });
    const current = new URL(window.location.href);
    expect(current.searchParams.has('report-problem')).toBe(false);
    expect(current.searchParams.get('keep')).toBe('yes');
    expect(current.hash).toBe('#preserved');
    expect(window.history.state).toEqual(historyState);
    expect(fetchSpy.mock.calls.some(([target]) => String(target) === '/diag/send')).toBe(false);
  });
});
