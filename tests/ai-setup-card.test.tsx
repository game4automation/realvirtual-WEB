// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2499 Phase 1: the AI window opens while the AI is not ready and shows the setup card instead of the
 * input; "Check again" asks CONNECT to re-probe, then refreshes the health and swaps to the input when ready;
 * a command can be copied; and a hosted page still makes no local request on load.
 */

import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { getAiEntryHandler, getAiEntryOpen, setAiEntryHandler, setAiEntryOpen } from '../src/core/hmi/ai-entry-store';
import { AI_PROMPT_BACKEND_KEY } from '../src/core/hmi/rv-storage-keys';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { AiPromptPanel } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/AiPromptPanel';
import { AiPromptPlugin } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-plugin';
import { createAiPromptStore } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import { refreshAiPromptHealth, type AiPromptHealth } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-health';
import { AiSetupCard } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/AiSetupCard';
import { AiSetupFlow, VISIBILITY_RECHECK_FLOOR_MS } from '../src/core/hmi/AiSetupChecklist';
import { clearLicenseStatus } from '../src/core/hmi/license-store';

const env = vi.hoisted(() => ({
  loopback: false,
  serverUrl: 'http://localhost:5100',
  state: 'disconnected' as string,
  listeners: new Set<() => void>(),
  available: false,
  reason: 'tray-disabled' as string | null,
  cli: 'missing' as string,
  calls: [] as string[],
  /** An older CONNECT without the setup routes: both answer 404. */
  olderConnect: false,
  registrationRequired: false,
  /** "Check again" finds the CLI installed and the AI window allowed (the default story of this file). */
  recheckFixes: true,
  /** When set, GET /ai/setup-status answers only when the test releases it (the body is the one at request time). */
  deferredStatus: null as null | (() => void)[],
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function statusBody() {
  return {
    version: 1,
    items: {
      promptWindow: env.available ? 'on' : 'off',
      localAgents: 'off',
      mcp: 'on',
      claude: { cli: env.cli, login: env.available ? 'yes' : 'unknown', registered: 'unknown', toolsApproved: 'unknown' },
      codex: { cli: 'missing', login: 'unknown', registered: 'unknown' },
    },
    mcpUrl: 'http://localhost:5100/mcp',
    consentVersion: '2026-11',
    canPrompt: false,
  };
}

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    env.calls.push(`${(init?.method ?? 'GET').toUpperCase()} ${path}`);
    if (path === '/health') {
      return json({
        status: 'ok',
        aiPrompt: {
          available: env.available,
          reason: env.available ? null : env.reason,
          workspaceKey: 'workspace-test',
          backends: {
            claude: { available: env.available, reason: env.available ? null : 'disabled' },
            codex: { available: false, reason: 'disabled' },
          },
        },
      });
    }
    if (env.olderConnect && path.startsWith('/ai/setup')) return json({ error: 'not-found' }, 404);
    if (path === '/ai/setup-status' && env.deferredStatus) {
      const body = statusBody();
      const queue = env.deferredStatus;
      return new Promise<Response>((resolve) => { queue.push(() => resolve(json(body))); });
    }
    if (path === '/ai/setup-status' && env.registrationRequired) return json({ error: 'LICENSE_REQUIRED', url: 'https://example.com/register' }, 403);
    if (path === '/ai/setup-status') return json(statusBody());
    if (path === '/ai/setup/recheck') {
      // The user installed the CLI and allowed the AI window meanwhile.
      if (env.recheckFixes) {
        env.cli = 'found';
        env.available = true;
      }
      return json(statusBody());
    }
    return json({ error: 'not-found' }, 404);
  }),
}));

vi.mock('../src/core/hmi/connect-state', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return {
    ...original,
    isLoopbackOrigin: () => env.loopback,
    getConnectSnapshot: () => ({ ...original.getConnectSnapshot(), serverUrl: env.serverUrl, state: env.state }),
    subscribeConnectStore: (listener: () => void) => {
      env.listeners.add(listener);
      return () => env.listeners.delete(listener);
    },
  };
});

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({}),
}));

it('the private AI window renders the email card inline without an external registration link', async () => {
  env.registrationRequired = true;
  const open = vi.spyOn(window, 'open');
  try {
    render(<AiSetupCard health={{ available: false, reason: 'tray-disabled', workspaceKey: null,
      backends: { claude: { available: false, reason: 'disabled' }, codex: { available: false, reason: 'disabled' } },
    }} backend="claude" aiControl={false} />);
    expect(await screen.findByRole('textbox', { name: 'Email' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Register free' })).toBeDisabled();
    expect(Array.from(document.querySelectorAll('[data-rv-ai-setup-row="registration"] [target="_blank"]'),
      link => link.getAttribute('href'))).toEqual(['https://realvirtual.io/en/terms/', 'https://realvirtual.io/en/privacy/']);
    expect(screen.queryByRole('link', { name: 'Register CONNECT' })).toBeNull();
    expect(open).not.toHaveBeenCalled();
  } finally { env.registrationRequired = false; open.mockRestore(); }
});

function createViewer() {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    subscribe: () => () => undefined,
    getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(),
    setSettingsOpen: vi.fn(),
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
      if (id === 'mcp-bridge') return { getSnapshot: undefined };
      return null;
    },
    on: () => () => undefined,
    // A real viewer's selection manager: `AiPromptPlugin.init(viewer)` attaches its store to it.
    selectionManager: {
      subscribe: () => () => undefined,
      // One stable object: a fresh snapshot per call makes useSyncExternalStore re-render forever.
      getSnapshot: () => EMPTY_SELECTION,
    },
    editorPlugin,
  };
}

function renderPanel(node: ReactNode) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={createViewer() as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(async () => {
  env.loopback = false;
  env.state = 'disconnected';
  env.listeners.clear();
  env.available = false;
  env.reason = 'tray-disabled';
  env.cli = 'missing';
  env.olderConnect = false;
  env.recheckFixes = true;
  env.deferredStatus = null;
  localStorage.removeItem(AI_PROMPT_BACKEND_KEY);
  setAiEntryHandler(null);
  setAiEntryOpen(false);
  await refreshAiPromptHealth(); // the shared health store starts from "not ready"
  env.calls.length = 0;
});

afterEach(() => {
  cleanup();
  clearLicenseStatus();
  setAiEntryHandler(null);
  setAiEntryOpen(false);
  vi.restoreAllMocks();
});

const EMPTY_SELECTION = { selectedPaths: [], nodes: [], primaryPath: null };

describe('AI setup card (plan-2499 Phase 1)', () => {
  it('the AI entry opens the window although the AI is not ready', async () => {
    // On its viewer, as `viewer.use()` runs it: the AI entry dispatches `ui.panel.open`
    // with that viewer (no default viewer is attached to the command registry here).
    const plugin = new AiPromptPlugin();
    plugin.init(createViewer() as never);

    await expect(getAiEntryHandler()!('open')).resolves.toBe(true);

    expect(getAiEntryOpen()).toBe(true);
    plugin.dispose();
  });

  it('shows the setup card instead of the input while the AI is not ready', async () => {
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);

    expect(await screen.findByText('Set up AI', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(await screen.findByText('Claude Code is not installed')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'AI prompt' })).not.toBeInTheDocument();
    expect(document.querySelector('[data-rv-ai="tray-hint"]')).toBeNull();
    store.dispose();
  });

  it('"Check again" re-probes in CONNECT, refreshes the health and swaps to the input', async () => {
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const checkAgain = await screen.findByRole('button', { name: 'Check again' }, { timeout: 5000 });
    env.calls.length = 0;

    fireEvent.click(checkAgain);

    expect(await screen.findByRole('textbox', { name: 'AI prompt' }, { timeout: 5000 })).toBeInTheDocument();
    const recheck = env.calls.indexOf('POST /ai/setup/recheck');
    expect(recheck).toBeGreaterThanOrEqual(0);
    expect(env.calls.slice(recheck + 1)).toContain('GET /health');
    expect(document.querySelector('[data-rv-ai="setup"]')).toBeNull();
    store.dispose();
  });

  it('an older CONNECT is not sent for an update, and is asked again once it was updated', async () => {
    env.olderConnect = true;
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const checkAgain = await screen.findByRole('button', { name: 'Check again' }, { timeout: 5000 });
    expect(await screen.findByText('This CONNECT version checks the remaining steps once the AI window is allowed.'))
      .toBeInTheDocument();
    expect(screen.queryByText(/Update realvirtual CONNECT/)).toBeNull();
    expect(document.querySelector('[data-rv-ai-setup-row="mcp"]')).toBeNull();

    // CONNECT was updated while the page stayed open: the next check reaches the setup routes.
    env.olderConnect = false;
    env.calls.length = 0;
    fireEvent.click(checkAgain);

    expect(await screen.findByRole('textbox', { name: 'AI prompt' }, { timeout: 5000 })).toBeInTheDocument();
    expect(env.calls).toContain('POST /ai/setup/recheck');
    store.dispose();
  });

  it('copies the install command of the first missing row', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);

    const install = await screen.findByText('irm https://claude.ai/install.ps1 | iex', undefined, { timeout: 5000 });
    fireEvent.click(within(install.closest('li')!).getByRole('button', { name: 'Copy' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('irm https://claude.ai/install.ps1 | iex'));
    store.dispose();
  });

  // plan-2508 F1 (rewritten): the tab comes first, so with AI control off in this tab the first missing row is
  // aiControl, not the CLI; the AI window's rows follow under "To chat in this window".
  it('only the first missing row carries the warning icon; later missing rows are pending circles', async () => {
    const store = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await screen.findByText('Claude Code is not installed', undefined, { timeout: 5000 });

    const row = (id: string) => document.querySelector(`[data-rv-ai-setup-row="${id}"]`)!;
    expect(row('cli')).toHaveAttribute('data-rv-ai-setup-state', 'missing'); // a later missing row
    expect(document.querySelectorAll('[data-rv-ai="setup"] [data-testid="ErrorOutlineIcon"]')).toHaveLength(1);
    expect(row('aiControl').querySelector('[data-testid="ErrorOutlineIcon"]')).not.toBeNull();
    expect(row('cli').querySelector('[data-testid="RadioButtonUncheckedIcon"]')).not.toBeNull();
    expect(row('promptWindow').querySelector('[data-testid="RadioButtonUncheckedIcon"]')).not.toBeNull();
    store.dispose();
  });

  it('the backend can be switched in the setup state; the card follows and the choice is kept', async () => {
    const store = createAiPromptStore({ runStream: async () => undefined });
    const first = renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await screen.findByText('Claude Code is not installed', undefined, { timeout: 5000 });

    const selector = screen.getByRole('combobox', { name: 'AI backend' });
    fireEvent.mouseDown(selector);
    fireEvent.click(await screen.findByRole('option', { name: 'Codex' }));

    expect(await screen.findByText('Codex is not installed')).toBeInTheDocument();
    // plan-2508 F1: the CLI row is no longer the first missing one here (AI control comes first), so its command is
    // not expanded; the row itself follows the backend.
    expect(document.querySelector('[data-rv-ai-setup-row="cli"]')?.textContent).toContain('Codex is not installed');
    expect(store.getSnapshot().backend).toBe('codex');
    expect(localStorage.getItem(AI_PROMPT_BACKEND_KEY)).toBe('codex');
    first.unmount();
    store.dispose();

    // Reopened (a new store reads the stored choice): the card is the Codex checklist again.
    const reopened = createAiPromptStore({ runStream: async () => undefined });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={reopened} />);
    expect(await screen.findByText('Codex is not installed', undefined, { timeout: 5000 })).toBeInTheDocument();
    reopened.dispose();
  });

  it('a hosted page makes no local request on load', async () => {
    const plugin = new AiPromptPlugin();
    plugin.init();
    await flush();

    expect(env.calls.filter((call) => call.includes('/ai/') || call.includes('/health'))).toEqual([]);
    plugin.dispose();
  });
});

describe('connected summary and visibility re-check (plan-2508 F3, F5)', () => {
  const cliMissing: AiPromptHealth = {
    available: false, reason: 'no-cli', workspaceKey: null,
    backends: { claude: { available: false, reason: 'no-cli' }, codex: { available: false, reason: 'no-cli' } },
  };

  function card(channelConnected: boolean | null) {
    return (
      <ThemeProvider theme={rvDarkTheme}>
        <AiSetupCard health={cliMissing} backend="claude" aiControl channelConnected={channelConnected}
          channelFailure={null} bridge={{ setEnabled: vi.fn() }} />
      </ThemeProvider>
    );
  }

  const summary = () => document.querySelector('[data-rv-ai-setup="connected"]');

  it('shows the summary with the MCP address while the CLI is missing, only with the channel confirmed up', async () => {
    env.available = true; // the status answers with the AI window allowed ...
    env.cli = 'missing'; // ... and no CLI
    const view = render(card(true));

    await waitFor(() => expect(summary()).not.toBeNull());
    expect(summary()!.textContent).toContain('This tab is connected. Any AI client on this computer can work with it.');
    expect(summary()!.textContent).toContain('http://localhost:5100/mcp');
    expect(screen.getByText('To chat in this window')).toBeInTheDocument();
    expect(document.querySelector('[data-rv-ai-setup-row="cli"]')).toHaveAttribute('data-rv-ai-setup-state', 'missing');

    // The channel drops: no summary, the AI control row reads "Connecting…" again.
    view.rerender(card(false));
    expect(summary()).toBeNull();
    expect(document.querySelector('[data-rv-ai-setup-row="aiControl"]')).toHaveAttribute('data-rv-ai-setup-state', 'checking');

    // Reconnected: the summary is back.
    view.rerender(card(true));
    expect(summary()).not.toBeNull();
  });

  it('never shows the summary while the channel state is not known', async () => {
    render(card(null));
    await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="aiControl"]')).not.toBeNull());
    expect(summary()).toBeNull();
  });

  describe('visibility re-check', () => {
    let visibility: DocumentVisibilityState = 'visible';
    beforeEach(() => {
      visibility = 'visible';
      env.recheckFixes = false; // the CLI stays missing, so only the floor and pending checks hold a re-check back
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    });

    function flowAt(clock: { t: number }, channelConnected = false) {
      return (
        <ThemeProvider theme={rvDarkTheme}>
          <AiSetupFlowHost clock={clock} channelConnected={channelConnected} />
        </ThemeProvider>
      );
    }

    const recheckCount = () => env.calls.filter((call) => call === 'POST /ai/setup/recheck').length;
    const becomeVisible = () => { visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')); };

    it('checks again once when the tab becomes visible, not again inside 5 s, and not after unmount', async () => {
      const clock = { t: 1_000_000 };
      const view = render(flowAt(clock));
      await waitFor(() => expect(env.calls).toContain('GET /ai/setup-status'));
      await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="cli"]')).not.toBeNull());

      becomeVisible(); // right after the first read: inside the floor
      await flush();
      expect(recheckCount()).toBe(0);

      clock.t += VISIBILITY_RECHECK_FLOOR_MS;
      becomeVisible();
      await waitFor(() => expect(recheckCount()).toBe(1));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).not.toBeDisabled());

      clock.t += VISIBILITY_RECHECK_FLOOR_MS - 1; // inside 5 s of the last check
      becomeVisible();
      await flush();
      expect(recheckCount()).toBe(1);

      view.unmount(); // listener removed
      clock.t += 10 * VISIBILITY_RECHECK_FLOOR_MS;
      becomeVisible();
      await flush();
      expect(recheckCount()).toBe(1);
    });

    it('does not check again while a check is pending, or while the tab is hidden', async () => {
      const clock = { t: 1_000_000 };
      render(flowAt(clock));
      await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="cli"]')).not.toBeNull());
      clock.t += VISIBILITY_RECHECK_FLOOR_MS;

      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      await flush();
      expect(recheckCount()).toBe(0);

      fireEvent.click(screen.getByRole('button', { name: 'Check again' })); // pending now
      clock.t += VISIBILITY_RECHECK_FLOOR_MS;
      becomeVisible();
      await flush();
      expect(recheckCount()).toBe(1); // only the explicit one
    });

    it('a visibility change during the pending read on open starts no second check; an older answer never wins (review finding 5)', async () => {
      env.deferredStatus = [];
      env.recheckFixes = true; // the explicit re-check finds the CLI installed
      const clock = { t: 1_000_000 };
      render(
        <ThemeProvider theme={rvDarkTheme}>
          <AiSetupFlow health={cliMissing} backend="claude" aiControl channelConnected={false} channelFailure={null}
            bridge={{ setEnabled: () => undefined }} now={() => clock.t} />
        </ThemeProvider>,
      );
      await waitFor(() => expect(env.deferredStatus).toHaveLength(1)); // the read on open is pending (CLI missing)
      await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="cli"]'))
        .toHaveAttribute('data-rv-ai-setup-state', 'missing'));

      clock.t += VISIBILITY_RECHECK_FLOOR_MS;
      becomeVisible();
      await flush();
      expect(recheckCount()).toBe(0); // the pending read on open counts as a check

      const pendingOpenRead = env.deferredStatus[0];
      env.deferredStatus = null; // the newer, explicit check answers at once: CLI found
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="cli"]'))
        .not.toHaveAttribute('data-rv-ai-setup-state', 'missing'));

      await act(async () => { pendingOpenRead(); }); // the older read on open answers last: CLI missing
      await flush();
      expect(document.querySelector('[data-rv-ai-setup-row="cli"]')).not.toHaveAttribute('data-rv-ai-setup-state', 'missing');
    });

    it('does not check again when nothing is missing', async () => {
      env.available = true;
      env.cli = 'found';
      const clock = { t: 1_000_000 };
      render(flowAt(clock, true));
      await waitFor(() => expect(summary()).not.toBeNull());
      clock.t += VISIBILITY_RECHECK_FLOOR_MS;
      becomeVisible();
      await flush();
      expect(recheckCount()).toBe(0);
    });
  });
});

function AiSetupFlowHost({ clock, channelConnected }: { clock: { t: number }; channelConnected: boolean }) {
  return (
    <AiSetupFlow backend="claude" aiControl channelConnected={channelConnected} channelFailure={null}
      bridge={{ setEnabled: () => undefined }} now={() => clock.t} />
  );
}
