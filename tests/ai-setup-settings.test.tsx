// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2499 Phase 2 (F11, gate row 2): Settings ▸ AI shows the setup checklist in the community build — the real
 * SettingsPanel host, no private tree, no prior browser consent. The checklist sits beside the CONNECT channel row
 * and OUTSIDE AiBridgeGate, so it is visible before the consent and while connected; "Enable AI" from here
 * completes the tab's part of a Yes (consent + AI control) and the gate then opens by itself.
 */

import { type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@mui/material/styles';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setAiEntryHandler } from '../src/core/hmi/ai-entry-store';
import { budgeted } from './helpers/wait-budget';
import { AI_BRIDGE_CONSENT_VERSION, grantAiBridgeConsent, hasAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import type { McpBridgeSnapshot } from '../src/plugins/mcp-bridge-plugin';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { _resetConnectStore, getConnectSnapshot } from '../src/core/hmi/connect-state';
import { _setLicenseSnapshotForTests, clearLicenseStatus } from '../src/core/hmi/license-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { CONNECT_OPEN_PANEL_COMMAND } from '../src/core/hmi/connect-commands';
import { configureUsageGate, reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import { resetTermsGateForTests } from '../src/core/hmi/terms-gate';
import { connectRestFetch } from '../src/core/hmi/connect-rest';
import { installRealTermsUi } from './helpers/install-terms-ui';

installRealTermsUi();

const env = vi.hoisted(() => ({ posts: [] as string[][], canPrompt: true, registrationRequired: false }));

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));
vi.mock('../src/core/hmi/ButtonPanel', () => ({
  ButtonPanel: () => <div />,
  LogoBadge: () => <button type="button" title="About" aria-label="About">realvirtual</button>,
}));
vi.mock('../src/core/hmi/settings/ModelTab', () => ({ BackupTab: () => <div data-testid="backup-tab" /> }));
vi.mock('../src/core/hmi/settings/McpTab', () => ({ McpTab: () => <div data-testid="mcp-tab" /> }));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/license/status' && env.registrationRequired) return json({ state: 'Unlicensed',
      gatewayAllowed: false, maxSignals: 0, admittedSignals: 0, effectiveNow: '', overLimitSignals: [] });
    if (path === '/ai/setup-status' || path === '/ai/setup/recheck') {
      if (env.registrationRequired) return json({ error: 'LICENSE_REQUIRED',
        url: 'https://example.com/register', hint: 'External registration hint' }, 403);
      return json({
        version: 1,
        items: {
          promptWindow: 'off', localAgents: 'off', mcp: 'on',
          claude: { cli: 'found', login: 'unknown', registered: 'unknown', toolsApproved: 'unknown' },
          codex: { cli: 'missing', login: 'unknown', registered: 'unknown' },
        },
        mcpUrl: 'http://localhost:5100/mcp', consentVersion: AI_BRIDGE_CONSENT_VERSION, canPrompt: env.canPrompt,
      });
    }
    if (path === '/ai/setup') {
      const body = JSON.parse(String(init?.body)) as { items: string[]; requestId: string };
      env.posts.push(body.items);
      return json({
        results: { promptWindow: 'done', localAgents: 'done', aiControl: 'done' },
        consentVersion: AI_BRIDGE_CONSENT_VERSION, requestId: body.requestId,
      });
    }
    throw new TypeError('Failed to fetch');
  }),
}));

function createViewer(mcp: Partial<McpBridgeSnapshot>) {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const snapshot = {
    connected: false, port: '5100', toolCount: 0, toolNames: [], enabled: false, reconnectAttempt: 0,
    reconnectDelay: 0, serverStatus: null, target: 'ws://localhost:5100/webviewer', failure: 'none', ...mcp,
  };
  const mcpBridgePlugin = { getSnapshot: () => snapshot, setEnabled: vi.fn() };
  return {
    leftPanelManager: new LeftPanelManager(),
    uiRegistry: new UIPluginRegistry(),
    modes: modeManagerDouble(),
    applyVisualSettings: vi.fn(),
    clearModel: vi.fn(),
    renderBackend: 'three',
    hasRenderBackend: () => false,
    onRenderBackendChange: () => () => undefined,
    setRenderBackend: vi.fn(),
    getPlugin: (id: string) => {
      if (id === 'rv-extras-editor') {
        return { subscribe: () => () => undefined, getSnapshot: () => editorSnapshot, togglePanel: vi.fn(), setSettingsOpen: vi.fn() };
      }
      if (id === 'mcp-bridge') return mcpBridgePlugin;
      return null;
    },
    on: () => () => undefined,
    mcpBridgePlugin,
  };
}

function renderSettings(node: ReactNode, viewer: ReturnType<typeof createViewer>) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

async function openAiTab() {
  fireEvent.click(await screen.findByRole('tab', { name: 'AI' }));
  await act(async () => { await vi.dynamicImportSettled(); });
}

const checklist = () => document.querySelector('[data-rv-ai-setup="checklist"]');
const enableButton = () => document.querySelector<HTMLButtonElement>('[data-rv-ai-setup="enable"]');

beforeEach(() => {
  env.posts = [];
  env.canPrompt = true;
  env.registrationRequired = false;
  _resetConnectStore();
  revokeAiBridgeConsent();
  setAiEntryHandler(null); // the community build: no AI window unless a test registers one
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  _resetConnectStore();
  clearLicenseStatus();
  revokeAiBridgeConsent();
  setAiEntryHandler(null);
});

describe('Settings ▸ AI: Set up AI (community host, plan-2499 Phase 2)', () => {
  it('fresh deferred setup offers a local action, refuses without requests, and retries after acceptance', async () => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    revokeTermsConsent(); reserveUsageGate();
    await configureUsageGate(true, 'demo');
    vi.mocked(connectRestFetch).mockClear();
    try {
      renderSettings(<SettingsPanel onClose={vi.fn()} />, createViewer({}));
      await openAiTab();
      const connect = await screen.findByRole('button', { name: 'Connect AI setup' });
      expect(connectRestFetch).not.toHaveBeenCalled();
      fireEvent.click(connect);
      fireEvent.click(await screen.findByTestId('rv-terms-gate-not-now'));
      await waitFor(() => expect(screen.queryByTestId('rv-terms-gate-not-now')).toBeNull());
      expect(connectRestFetch).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Connect AI setup' }));
      fireEvent.click(await screen.findByTestId('rv-terms-gate-accept'));
      await waitFor(() => expect(connectRestFetch).toHaveBeenCalled());
      await waitFor(() => expect(enableButton()).not.toBeNull());
    } finally {
      settleUsageGate(); resetTermsGateForTests(); revokeTermsConsent();
      delete (navigator as unknown as Record<string, unknown>).webdriver;
    }
  });
  it.each([false, true])('Settings renders registration inline without opening a panel or tab (stale snapshot: %s)', async stale => {
    env.registrationRequired = true;
    if (stale) _setLicenseSnapshotForTests({ supported: true, status: { state: 'LicensedCommunity',
      gatewayAllowed: true, maxSignals: 20, admittedSignals: 0, effectiveNow: '', overLimitSignals: [] } });
    const open = vi.spyOn(window, 'open');
    const viewer = createViewer({});
    const openPanel = vi.spyOn(viewer.leftPanelManager, 'open');
    const execute = vi.spyOn(commandRegistry, 'execute');
    renderSettings(<SettingsPanel onClose={vi.fn()} />, viewer);
    await openAiTab();
    expect(await screen.findByRole('textbox', { name: 'Email' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Register free' })).toBeDisabled();
    expect(Array.from(document.querySelectorAll('[data-rv-ai-setup-row="registration"] [target="_blank"]'),
      link => link.getAttribute('href'))).toEqual(['https://realvirtual.io/en/terms/', 'https://realvirtual.io/en/privacy/']);
    // SettingsPanel opens itself to keep the left panel width in sync.
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBe('settings');
    expect(openPanel.mock.calls.filter(([panel]) => panel === 'connect')).toEqual([]);
    expect(execute.mock.calls.filter(([command]) => command === CONNECT_OPEN_PANEL_COMMAND)).toEqual([]);
    expect(getConnectSnapshot().optionsRequest).toBeNull();
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
    expect(screen.queryByRole('link', { name: 'Register CONNECT' })).toBeNull();
    expect(screen.queryByText(/External registration hint/)).toBeNull();
  });

  // F3 (rewritten): with CONNECT able to show its own consent, the browser dialog no longer opens by itself on top
  // of the checklist - CONNECT's dialog replaces the "Got it". It stays one click away ("Review access…").
  it('shows the checklist before the browser consent; the browser dialog stays closed and Enable AI opens the gate', async () => {
    setAiEntryHandler((() => true) as never); // a build with the AI window
    const viewer = createViewer({});
    renderSettings(<SettingsPanel onClose={vi.fn()} />, viewer);
    await openAiTab();

    // The gate holds the AI panel back, quietly ...
    expect(await screen.findByTestId('ai-consent-gate')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review access…' })).toBeInTheDocument();
    expect(screen.queryByTestId('ai-consent-dialog')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mcp-tab')).not.toBeInTheDocument();
    // ... and the checklist is there, beside the channel row.
    await waitFor(() => expect(checklist()).not.toBeNull());
    expect(await screen.findByTestId('connect-channel-row')).toBeInTheDocument();
    await waitFor(() => expect(enableButton()).not.toBeNull());

    fireEvent.click(enableButton()!);

    await waitFor(() => expect(env.posts).toHaveLength(1));
    expect(env.posts[0].sort()).toEqual(['aiControl', 'localAgents', 'promptWindow']);
    await waitFor(() => expect(viewer.mcpBridgePlugin.setEnabled).toHaveBeenCalledWith(true));
    expect(hasAiBridgeConsent()).toBe(true);
    // The consent the tab recorded opens the gate without a second "Got it".
    expect(await screen.findByTestId('mcp-tab')).toBeInTheDocument();
  });

  it('keeps the checklist visible while connected', async () => {
    grantAiBridgeConsent();
    const viewer = createViewer({ connected: true, enabled: true, aiEnabled: true } as Partial<McpBridgeSnapshot>);
    renderSettings(<SettingsPanel onClose={vi.fn()} />, viewer);
    await openAiTab();

    expect(await screen.findByTestId('mcp-tab')).toBeInTheDocument();
    await waitFor(() => expect(checklist()).not.toBeNull());
    // plan-2508 F3 (rewritten): a connected tab says so once, with the MCP address; its done tab rows (AI control
    // among them) are carried by that summary instead of shown one by one. Same flow as the AI window's card.
    const summary = await waitFor(() => {
      const element = document.querySelector('[data-rv-ai-setup="connected"]');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(summary.textContent).toContain('This tab is connected. Any AI client on this computer can work with it.');
    expect(summary.textContent).toContain('http://localhost:5100/mcp');
    expect(document.querySelector('[data-rv-ai-setup-row="aiControl"]')).toBeNull();
  });

  it('plan-2508: Settings ▸ AI shows the same flow, the "To chat in this window" group included', async () => {
    setAiEntryHandler((() => true) as never); // a build with the AI window
    grantAiBridgeConsent();
    renderSettings(<SettingsPanel onClose={vi.fn()} />,
      createViewer({ connected: true, enabled: true, aiEnabled: true } as Partial<McpBridgeSnapshot>));
    await openAiTab();

    await waitFor(() => expect(document.querySelector('[data-rv-ai-setup="connected"]')).not.toBeNull());
    expect(document.querySelector('[data-rv-ai-setup="group-window"]')?.textContent).toBe('To chat in this window');
    expect(document.querySelector('[data-rv-ai-setup-row="promptWindow"]')?.getAttribute('data-rv-ai-setup-state')).toBe('missing');
  });

  it('plan-2508 F3: AI control on but the channel not up reads "Connecting this tab to CONNECT…", no summary', async () => {
    grantAiBridgeConsent();
    renderSettings(<SettingsPanel onClose={vi.fn()} />,
      createViewer({ connected: false, enabled: true, aiEnabled: true } as Partial<McpBridgeSnapshot>));
    await openAiTab();

    await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="aiControl"]')
      ?.getAttribute('data-rv-ai-setup-state')).toBe('checking'));
    expect(screen.getByText('Connecting this tab to CONNECT…')).toBeInTheDocument();
    expect(document.querySelector('[data-rv-ai-setup="connected"]')).toBeNull();
  });

  it('F3: without canPrompt the browser consent dialog still opens by itself, as before', async () => {
    env.canPrompt = false;
    renderSettings(<SettingsPanel onClose={vi.fn()} />, createViewer({}));
    await openAiTab();

    // Two lazy steps (status read, then the approval query) before the gate decides; no test-controlled completion
    // signal, so the repo's budgeted wait (ai-consent-gate.test.tsx does the same).
    expect(await screen.findByTestId('ai-consent-dialog', undefined, budgeted())).toBeInTheDocument();
  });

  it('F5: without the AI window only the community rows show, and Enable AI never asks for the prompt window', async () => {
    renderSettings(<SettingsPanel onClose={vi.fn()} />, createViewer({}));
    await openAiTab();
    await waitFor(() => expect(enableButton()).not.toBeNull());

    const rows = [...document.querySelectorAll('[data-rv-ai-setup-row]')].map((row) => row.getAttribute('data-rv-ai-setup-row'));
    expect(rows).toEqual(['connect', 'registration', 'mcp', 'aiControl', 'terminalClient']);
    const text = checklist()!.textContent ?? '';
    expect(text).not.toMatch(/AI window|Claude Code is installed|log in|Logged in|irm /i);
    expect(text).toContain('claude mcp add --transport http --scope user realvirtual-CONNECT http://localhost:5100/mcp');

    fireEvent.click(enableButton()!);
    await waitFor(() => expect(env.posts).toHaveLength(1));
    expect(env.posts[0]).not.toContain('promptWindow');
    expect(env.posts[0].sort()).toEqual(['aiControl', 'localAgents']);
  });
});
