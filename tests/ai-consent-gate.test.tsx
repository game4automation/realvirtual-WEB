// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-366 Phase 6 — the AI Bridge entry is always offered, and the scope
 * consent is asked ONCE, in front of the AI panel's mount.
 *
 * The gate has to hold on three routes: the activity-bar button, the directly
 * reachable Settings ▸ AI tab, and mobile (where that tab is the only entry).
 * These tests drive all three plus the two ways the entry can be denied — an
 * unreachable CONNECT and a deploy whose feature matrix removed the entry.
 */

import { type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { budgeted } from './helpers/wait-budget';
import { ThemeProvider } from '@mui/material/styles';
import { ActivityBar } from '../src/core/hmi/ActivityBar';
import { AiBridgeGate } from '../src/core/hmi/AiBridgeGate';
import { SettingsPanel } from '../src/core/hmi/SettingsPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { AI_BRIDGE_CONSENT_KEY } from '../src/core/hmi/rv-storage-keys';
import {
  AI_BRIDGE_CONSENT_VERSION,
  hasAiBridgeConsent,
  revokeAiBridgeConsent,
} from '../src/core/hmi/ai-consent-store';
import {
  clearRequestedSettingsTab,
  getRequestedSettingsTab,
} from '../src/core/hmi/settings-tab-store';
import type { McpBridgeSnapshot } from '../src/plugins/mcp-bridge-plugin';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const layout = vi.hoisted(() => ({ mobile: false }));

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({}),
}));

vi.mock('../src/core/hmi/ButtonPanel', () => ({
  ButtonPanel: () => <div />,
  LogoBadge: () => <button type="button" title="About" aria-label="About">realvirtual</button>,
}));

// Only the MOUNTED settings tab pulls its lazy chunk; tab 0 is the default one
// and the AI tab is what these tests switch to, so exactly these two are stubbed.
vi.mock('../src/core/hmi/settings/ModelTab', () => ({
  BackupTab: () => <div data-testid="backup-tab" />,
}));
vi.mock('../src/core/hmi/settings/McpTab', () => ({
  McpTab: () => <div data-testid="mcp-tab" />,
}));

/** CONNECT answers `/health` (reachable) or nothing answers at all. */
function stubGateway(reachable: boolean) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (reachable && url.includes('/health')) {
      return new Response('{"status":"ok"}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Everything else (including the download manifest) is offline — the
    // download links degrade to their static URLs, which is the shipped fallback.
    throw new TypeError('Failed to fetch');
  });
}

function createViewer(mcp?: Partial<McpBridgeSnapshot>) {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    subscribe: () => () => undefined,
    getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
  };
  // Without an override the bridge stays at the hook's disabled default, which
  // is what most tests here want (no CONNECT in the room).
  const mcpBridgePlugin = mcp
    ? {
        getSnapshot: () => ({
          connected: false, port: '5100', toolCount: 0, toolNames: [],
          enabled: false, reconnectAttempt: 0, reconnectDelay: 0, serverStatus: null,
          target: 'ws://localhost:5100/webviewer', failure: 'none',
          ...mcp,
        }),
      }
    : { getSnapshot: undefined };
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
      if (id === 'rv-extras-editor') return editorPlugin;
      if (id === 'mcp-bridge') return mcpBridgePlugin;
      return null;
    },
    on: () => () => undefined,
    editorPlugin,
  };
}

// The activity-bar Settings route dispatches `ui.panel.open {panelId:'settings'}` (plan-2578 P4):
// the real core openers are registered on the stand-in viewer, as the editor plugin does.
const releaseWindows: (() => void)[] = [];
function renderWithViewer(node: ReactNode, viewer: ReturnType<typeof createViewer>) {
  releaseWindows.push(registerCoreWindows(viewer as never, viewer.editorPlugin as never));
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

// The accessible name carries the AI-control state ("AI control — off" /
// "— connecting…" / "— on (N tools)", plan-668), so match on the stem.
const AI_BUTTON_NAME = /^AI control/;
const aiButton = () => screen.getByRole('button', { name: AI_BUTTON_NAME });

// The approval query (plan-2400) and the settings chunks are lazy modules; no test may pay their
// cold load inside a fixed-time wait, so they are loaded once for the whole file.
beforeAll(async () => {
  await import('../src/core/hmi/connect-agent-approval-fetch');
  await import('../src/core/hmi/settings/McpTab');
  await import('../src/core/hmi/settings/ConnectChannelRow');
  await preloadWindowCommandsForTests();
});

beforeEach(() => {
  layout.mobile = false;
  revokeAiBridgeConsent();
  clearRequestedSettingsTab();
});

afterEach(() => {
  cleanup();
  for (const release of releaseWindows.splice(0)) release();
  vi.restoreAllMocks();
  revokeAiBridgeConsent();
  clearRequestedSettingsTab();
});

describe('AI Bridge entry — activity bar', () => {
  it('shows the button without any CONNECT and answers the click with the download info', async () => {
    stubGateway(false);
    const viewer = createViewer();
    renderWithViewer(<ActivityBar />, viewer);

    // The old `mcp.connected` gate hid this button from everyone who had not
    // set CONNECT up yet — exactly the people the entry exists for.
    expect(aiButton()).toBeInTheDocument();

    fireEvent.click(aiButton());

    const info = await screen.findByTestId('ai-connect-download-info');
    expect(info).toHaveTextContent(/realvirtual CONNECT as their MCP server/);
    expect(screen.getByRole('link', { name: /Download realvirtual CONNECT/ })).toBeInTheDocument();
    // No consent may be recorded by merely bumping into the dead end.
    expect(hasAiBridgeConsent()).toBe(false);
    expect(getRequestedSettingsTab()).toBeNull();
  });

  it('opens the AI settings tab when a CONNECT answers', async () => {
    stubGateway(true);
    const viewer = createViewer();
    renderWithViewer(<ActivityBar />, viewer);

    fireEvent.click(aiButton());

    await waitFor(() => expect(getRequestedSettingsTab()).toBe(5));
    expect(viewer.editorPlugin.setSettingsOpen).toHaveBeenCalledWith(true);
    expect(screen.queryByTestId('ai-connect-download-info')).not.toBeInTheDocument();
  });

  // The accent is the only resting indication that an assistant can reach this
  // scene — it must follow the connection, not the 3s tool-call flicker.
  it('carries the accent and the state in its name while the bridge is connected', () => {
    stubGateway(true);
    renderWithViewer(<ActivityBar />, createViewer({ connected: true, enabled: true, toolCount: 42 }));

    const btn = screen.getByRole('button', { name: 'AI control — on (42 tools)' });
    expect(btn.className).toContain('colorPrimary');
  });

  // plan-668: a connected CONNECT channel with AI control off is no AI — no accent.
  it('stays neutral while the channel is connected but AI control is off', () => {
    stubGateway(true);
    renderWithViewer(<ActivityBar />, createViewer({
      connected: true, enabled: false, aiEnabled: false, channelReason: 'connect-origin',
    }));

    const btn = screen.getByRole('button', { name: 'AI control — off' });
    expect(btn.className).not.toContain('colorPrimary');
  });

  it('stays neutral and says so while no bridge is connected', () => {
    stubGateway(true);
    renderWithViewer(<ActivityBar />, createViewer({ connected: false, enabled: true }));

    const btn = screen.getByRole('button', { name: 'AI control — connecting…' });
    expect(btn.className).not.toContain('colorPrimary');
  });

  it('stays removed when the feature matrix does not allow the entry', () => {
    stubGateway(true);
    renderWithViewer(<ActivityBar entryAllowlist={['settings']} />, createViewer());

    expect(screen.queryByRole('button', { name: AI_BUTTON_NAME })).not.toBeInTheDocument();
  });

  it('keeps the AI button out of the mobile bar — mobile enters through Settings', () => {
    layout.mobile = true;
    stubGateway(true);
    renderWithViewer(<ActivityBar />, createViewer());

    expect(screen.queryByRole('button', { name: AI_BUTTON_NAME })).not.toBeInTheDocument();
  });
});

describe('AI Bridge consent gate', () => {
  // The approval fetch uses the network and must not race renderGate's waitFor.
  beforeEach(() => {
    stubGateway(false);
  });

  async function renderGate() {
    const view = renderWithViewer(
      <AiBridgeGate><div data-testid="mcp-tab" /></AiBridgeGate>,
      createViewer(),
    );
    await waitFor(() => expect(screen.queryByTestId('ai-consent-dialog') ?? screen.queryByTestId('mcp-tab')).toBeTruthy());
    return view;
  }

  it('asks before the AI panel mounts and never mounts it unanswered', async () => {
    await renderGate();

    expect(screen.getByTestId('ai-consent-dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('mcp-tab')).not.toBeInTheDocument();
  });

  it('names the real reach — full control, local without config, remote only with a key', async () => {
    await renderGate();
    const dialog = screen.getByTestId('ai-consent-dialog');

    for (const scope of ['Scene', 'Signals', 'Simulation', 'Operator panel']) {
      expect(dialog).toHaveTextContent(scope);
    }
    expect(dialog).toHaveTextContent(/On this machine it works without any\s+configuration/);
    expect(dialog).toHaveTextContent(/From another machine it answers only with a valid API key/);
    // The two claims the C# core made false must not reappear.
    expect(dialog.textContent).not.toMatch(/only localhost|localhost only|loopback[- ]only/i);
  });

  it('never asks again once acknowledged', async () => {
    const { unmount } = await renderGate();

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByTestId('mcp-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-consent-dialog')).not.toBeInTheDocument();
    expect(localStorage.getItem(AI_BRIDGE_CONSENT_KEY)).toBe(AI_BRIDGE_CONSENT_VERSION);

    unmount();
    await renderGate();
    expect(screen.getByTestId('mcp-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-consent-dialog')).not.toBeInTheDocument();
  });

  it('names the operator panel reach and warns about machine motion with a real controller', async () => {
    await renderGate();
    const dialog = screen.getByTestId('ai-consent-dialog');

    expect(dialog).toHaveTextContent(/press any button, including emergency stop press and release and buttons bound to commands/);
    const warning = screen.getByTestId('ai-consent-safety-warning');
    expect(warning).toHaveTextContent(/With a real controller attached, the assistant can start machine motion/);
    expect(warning).toHaveTextContent(/the machine's own safety system must protect people/);
  });

  it('asks again after the scope grew by the operator panel — a consent stored for 2026-08 no longer counts', async () => {
    expect(AI_BRIDGE_CONSENT_VERSION).not.toBe('2026-08');
    localStorage.setItem(AI_BRIDGE_CONSENT_KEY, '2026-08');
    await renderGate();

    expect(screen.getByTestId('ai-consent-dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('mcp-tab')).not.toBeInTheDocument();
  });

  it('asks again when the acknowledged scope version is older than the current one', async () => {
    localStorage.setItem(AI_BRIDGE_CONSENT_KEY, '1900-01');
    await renderGate();

    expect(screen.getByTestId('ai-consent-dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('mcp-tab')).not.toBeInTheDocument();
  });

  it('lets the user step away without agreeing, and offers the way back', async () => {
    await renderGate();

    // A modal that can only be left by agreeing would be coercion, not consent.
    // (The dialog fades out, so the removal is awaited rather than asserted.)
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => {
      expect(screen.queryByTestId('ai-consent-dialog')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('mcp-tab')).not.toBeInTheDocument();
    expect(hasAiBridgeConsent()).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Review access…' }));
    expect(screen.getByTestId('ai-consent-dialog')).toBeInTheDocument();
  });

  it('lands in the McpTab from "Configure…" and asks the panel for the AI tab', async () => {
    await renderGate();

    fireEvent.click(screen.getByRole('button', { name: 'Configure…' }));

    expect(screen.getByTestId('mcp-tab')).toBeInTheDocument();
    expect(getRequestedSettingsTab()).toBe(5);
    expect(hasAiBridgeConsent()).toBe(true);
  });

  it('survives a storage that throws and holds the answer for the session', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });

    await renderGate();
    expect(screen.getByTestId('ai-consent-dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByTestId('mcp-tab')).toBeInTheDocument();
    expect(hasAiBridgeConsent()).toBe(true);
  });
});

describe('AI Bridge entry — Settings tab (the only mobile route)', () => {
  it('offers the AI tab on mobile and still gates the panel behind the consent', async () => {
    layout.mobile = true;
    stubGateway(true);
    const viewer = createViewer();
    renderWithViewer(<SettingsPanel onClose={vi.fn()} />, viewer);

    const tab = await screen.findByRole('tab', { name: 'AI' });
    fireEvent.click(tab);
    // Wait for the lazy approval query and the tab chunks, not for time.
    await act(async () => { await vi.dynamicImportSettled(); });

    // Direct route into the tab — the gate must hold here, not in a button.
    // Budgeted findBy: the UI transition has no test-controlled completion signal.
    expect(await screen.findByTestId('ai-consent-dialog', undefined, budgeted())).toBeInTheDocument();
    expect(screen.queryByTestId('mcp-tab')).not.toBeInTheDocument();
    // plan-668: the CONNECT channel row is NOT behind the gate.
    expect(await screen.findByTestId('connect-channel-row')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(await screen.findByTestId('mcp-tab')).toBeInTheDocument();
  });
});
