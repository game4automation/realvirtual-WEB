// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2508 F2a through the real AiPromptPanel: when the AI window itself is ready (CLI found, logged in, allowed)
 * but the tab is not connected (page not paired, or AI control off), the panel's scene-access row says "This tab is
 * not connected - the AI cannot see the scene" with Connect this tab. The button opens the setup flow in the body
 * instead of the transcript; "Back to the chat" returns with the transcript, the draft and a running turn unchanged.
 * A connected tab shows no notice.
 */

import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { grantAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import type { McpBridgeSnapshot } from '../src/plugins/mcp-bridge-plugin';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { AiPromptPanel } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/AiPromptPanel';
import { createAiPromptStore } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import { refreshAiPromptHealth } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-health';

const env = vi.hoisted(() => ({ paired: false }));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/health') {
      // The AI window itself is ready: CLI found, logged in, allowed.
      return json({
        status: 'ok',
        aiPrompt: {
          available: true, reason: null, workspaceKey: 'workspace-test',
          backends: { claude: { available: true, reason: null }, codex: { available: false, reason: 'no-cli' } },
        },
      });
    }
    if (path === '/ai/setup-status' || path === '/ai/setup/recheck') {
      if (!env.paired) return json({ error: 'origin-not-allowed' }, 403);
      return json({
        version: 1,
        items: {
          promptWindow: 'on', localAgents: 'on', mcp: 'on',
          claude: { cli: 'found', login: 'yes', registered: 'unknown', toolsApproved: 'unknown' },
          codex: { cli: 'missing', login: 'unknown', registered: 'unknown' },
        },
        mcpUrl: 'http://localhost:5100/mcp', consentVersion: '2026-11', canPrompt: true,
      });
    }
    return json({ error: 'not-found' }, 404);
  }),
}));

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));

function createViewer(mcp: Partial<McpBridgeSnapshot>) {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    subscribe: () => () => undefined,
    getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
  };
  const mcpBridgePlugin = {
    getSnapshot: () => ({
      connected: false, port: '5100', toolCount: 0, toolNames: [], enabled: false, aiEnabled: false,
      reconnectAttempt: 0, reconnectDelay: 0, serverStatus: null, target: 'ws://localhost:5100/webviewer',
      failure: 'none', ...mcp,
    }),
    setEnabled: vi.fn(),
    reconnect: vi.fn(),
  };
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
  };
}

function renderPanel(node: ReactNode, viewer: ReturnType<typeof createViewer>) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

const notice = () => document.querySelector('[data-rv-ai="not-connected"]');
const connectButton = () => document.querySelector<HTMLButtonElement>('[data-rv-ai="connect-tab"]');

beforeEach(async () => {
  env.paired = false;
  grantAiBridgeConsent();
  await refreshAiPromptHealth();
});

afterEach(() => {
  cleanup();
  revokeAiBridgeConsent();
});

describe('AI window: Connect this tab when the window is ready but the tab is not (plan-2508 F2a)', () => {
  it.each([
    ['the page is not paired', { aiEnabled: true, enabled: true, failure: 'pairing-denied' as const }],
    ['AI control is off', { aiEnabled: false, enabled: false }],
  ])('%s: the notice and Connect this tab sit above the input', async (_case, mcp) => {
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />, createViewer(mcp));

    expect(await screen.findByRole('textbox', { name: 'AI prompt' }, { timeout: 5000 })).toBeInTheDocument();
    expect(notice()?.textContent).toBe('This tab is not connected - the AI cannot see the scene');
    expect(connectButton()?.textContent).toBe('Connect this tab');
    // One row: the notice is part of the existing scene-access row, not a second one.
    expect(document.querySelectorAll('[data-rv-ai="scene-access"]')).toHaveLength(1);
    expect(document.querySelector('[data-rv-ai="scene-access"]')!.contains(notice())).toBe(true);
    store.dispose();
  });

  it('the button opens the flow; Back returns with the transcript, the draft and a running turn unchanged', async () => {
    const store = createAiPromptStore({
      runStream: ({ signal }) => new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />, createViewer({ aiEnabled: false, enabled: false }));
    const input = await screen.findByRole('textbox', { name: 'AI prompt' }, { timeout: 5000 });
    void store.submit('What is a conveyor?'); // a general question runs without scene access
    const panel = document.querySelector('[data-rv-ai="panel"]')!;
    await waitFor(() => expect(panel).toHaveAttribute('data-rv-ai-state', 'running'));
    fireEvent.change(input, { target: { value: 'my draft' } });
    const entriesBefore = store.getSnapshot().entries.length;

    fireEvent.click(connectButton()!);

    // The card is a lazy chunk: under a loaded run its first import may take longer than the default second.
    expect(await screen.findByText('Set up AI', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(document.querySelector('[data-rv-ai="connect-flow"]')).not.toBeNull();
    expect(screen.queryByText('What is a conveyor?')).toBeNull(); // the flow is shown instead of the transcript
    // The test page is http, so the flow shows the not-pairable wording (the https button is ai-setup-pairing's case).
    expect(await screen.findByText('This page is not paired with CONNECT', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(connectButton()).toBeNull(); // no second way in while the flow is open

    fireEvent.click(screen.getByRole('button', { name: 'Back to the chat' }));

    expect(document.querySelector('[data-rv-ai="connect-flow"]')).toBeNull();
    expect(screen.getByText('What is a conveyor?')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'AI prompt' })).toHaveValue('my draft');
    expect(panel).toHaveAttribute('data-rv-ai-state', 'running');
    expect(store.getSnapshot().entries.length).toBe(entriesBefore);
    store.cancel();
    store.dispose();
  });

  it('a connected tab shows no notice', async () => {
    env.paired = true;
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />,
      createViewer({ connected: true, aiEnabled: true, enabled: true }));

    expect(await screen.findByRole('textbox', { name: 'AI prompt' }, { timeout: 5000 })).toBeInTheDocument();
    expect(notice()).toBeNull();
    expect(connectButton()).toBeNull();
    store.dispose();
  });
});
