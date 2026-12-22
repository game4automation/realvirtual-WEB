// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Live status line of the AI prompt panel: phases, elapsed timer, Stop, reduced motion (plan-2479). */

import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { grantAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import { AI_PROMPT_BACKEND_KEY, AI_PROMPT_SESSIONS_KEY } from '../src/core/hmi/rv-storage-keys';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { AiPromptPanel } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/AiPromptPanel';
import { createAiPromptStore } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import { initialAiPromptState, reduceLine } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-parser';
import { reduceCodexLine } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-codex-parser';
import {
  aiActivityText,
  deriveAiActivity,
  formatAiElapsed,
  type AiActivityPhase,
} from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-activity';
import type { RunAiPromptStreamOptions } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-stream';
import type { AiPromptHealth } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-health';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async () => new Response(JSON.stringify({
    status: 'ok',
    aiPrompt: {
      available: true, reason: null, workspaceKey: 'workspace-test',
      backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
}));

function createViewer() {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    subscribe: () => () => undefined, getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(), setSettingsOpen: vi.fn(),
  };
  const mcpBridgePlugin = {
    getSnapshot: () => ({
      connected: true, port: '5100', toolCount: 0, toolNames: [],
      enabled: true, aiEnabled: true, reconnectAttempt: 0, reconnectDelay: 0, serverStatus: null,
      target: 'ws://localhost:5100/webviewer', failure: 'none',
    }),
  };
  return {
    leftPanelManager: new LeftPanelManager(),
    uiRegistry: new UIPluginRegistry(),
    modes: modeManagerDouble(),
    getPlugin: (id: string) => (id === 'rv-extras-editor' ? editorPlugin : id === 'mcp-bridge' ? mcpBridgePlugin : null),
    on: () => () => undefined,
  };
}

function renderPanel(node: ReactNode) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={createViewer() as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

const HEALTH: AiPromptHealth = {
  available: true, reason: null, workspaceKey: 'workspace-test',
  backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
};
const healthDeps = {
  getHealth: () => HEALTH,
  subscribeHealth: () => () => undefined,
  refreshHealth: async () => HEALTH,
  setBusy: () => undefined,
};
const microtaskFrame = (callback: FrameRequestCallback): number => {
  queueMicrotask(() => callback(0));
  return 1;
};

function controlledRun() {
  const control = { onLine: async (_line: string): Promise<void> => undefined, finish: (): void => undefined };
  const runStream = vi.fn((options: RunAiPromptStreamOptions) => new Promise<void>((resolve, reject) => {
    control.onLine = (line) => act(async () => options.onLine(line));
    control.finish = resolve;
    options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  return { control, runStream };
}

const claudeToolUse = (id: string, name: string, input: Record<string, unknown>) => JSON.stringify({
  type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] },
});
const claudeToolResult = (id: string) => JSON.stringify({
  type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
});
const claudeText = (text: string) => JSON.stringify({
  type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
});
const codexItem = (type: string, item: Record<string, unknown>) => JSON.stringify({ type, item });

beforeEach(() => {
  localStorage.removeItem(AI_PROMPT_BACKEND_KEY);
  localStorage.removeItem(AI_PROMPT_SESSIONS_KEY);
  grantAiBridgeConsent();
});

afterEach(() => {
  cleanup();
  revokeAiBridgeConsent();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ai-prompt-activity reducer', () => {
  const phases = (lines: string[], reduce: typeof reduceLine): AiActivityPhase[] => {
    let state = initialAiPromptState();
    const out: AiActivityPhase[] = [deriveAiActivity(state).phase];
    for (const line of lines) {
      state = reduce(state, line);
      out.push(deriveAiActivity(state).phase);
    }
    return out;
  };

  it('follows a Claude run: thinking, tool, thinking after the result, writing, background', () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
      claudeToolUse('t1', 'Bash', { command: 'ls -la' }),
      claudeToolResult('t1'),
      claudeText('Hello'),
      JSON.stringify({ type: 'result', is_error: false, duration_ms: 1000 }),
    ];
    expect(phases(lines, reduceLine)).toEqual(['thinking', 'thinking', 'tool', 'thinking', 'writing', 'background']);
    const toolState = [lines[0]!, lines[1]!].reduce(reduceLine, initialAiPromptState());
    expect(deriveAiActivity(toolState)).toEqual({ phase: 'tool', label: 'Bash  ls -la' });
  });

  it('follows a Codex run: tool item started/completed, agent message, background', () => {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'th1' }),
      codexItem('item.started', { id: 'c1', type: 'command_execution', command: 'dir' }),
      codexItem('item.completed', { id: 'c1', type: 'command_execution', command: 'dir' }),
      codexItem('item.completed', { id: 'm1', type: 'agent_message', text: 'Done it' }),
      JSON.stringify({ type: 'turn.completed' }),
    ];
    expect(phases(lines, reduceCodexLine)).toEqual(['thinking', 'thinking', 'tool', 'thinking', 'writing', 'background']);
  });

  it('reports stopping before anything else', () => {
    const state = { ...initialAiPromptState(), stopping: true, answerComplete: true };
    expect(deriveAiActivity(state).phase).toBe('stopping');
    expect(aiActivityText({ phase: 'stopping', label: '' })).toBe('Stopping…');
  });

  it('formats elapsed time as m:ss and uses English texts', () => {
    expect(formatAiElapsed(0)).toBe('0:00');
    expect(formatAiElapsed(65_900)).toBe('1:05');
    expect(formatAiElapsed(-5)).toBe('0:00');
    expect(aiActivityText({ phase: 'tool', label: 'Bash  ls' })).toBe('Using Bash  ls');
    expect(aiActivityText({ phase: 'thinking', label: '' })).toBe('Thinking…');
    expect(aiActivityText({ phase: 'writing', label: '' })).toBe('Writing…');
  });
});

describe('AiPromptStatusLine in the panel', () => {
  it('shows phase, dots and Stop while running; the timer ticks only while running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { control, runStream } = controlledRun();
    const store = createAiPromptStore({ ...healthDeps, runStream, requestFrame: microtaskFrame });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const status = () => document.querySelector('[data-rv-ai="status"]')!;

    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'Go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(status()).toHaveAttribute('data-rv-ai-activity', 'thinking'));
    expect(status()).toHaveTextContent('Thinking…');
    expect(status().querySelector('[data-rv-ai="dots"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Stop answer' })).toBeEnabled();
    expect(status().querySelector('[data-rv-ai="elapsed"]')).toHaveTextContent('0:00');

    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(status().querySelector('[data-rv-ai="elapsed"]')).toHaveTextContent('0:03');

    await control.onLine(claudeToolUse('t1', 'Read', { file_path: 'a.txt' }));
    await waitFor(() => expect(status()).toHaveAttribute('data-rv-ai-activity', 'tool'));
    expect(status()).toHaveTextContent(/Using Read\s+a\.txt/);

    await control.onLine(JSON.stringify({ type: 'result', is_error: false, duration_ms: 1000 }));
    await control.onLine(JSON.stringify({ type: 'connect_exit', code: 0 }));
    await act(async () => control.finish());
    await waitFor(() => expect(status()).toHaveAttribute('data-rv-ai-activity', 'idle'));
    expect(status().querySelector('[data-rv-ai="elapsed"]')).toBeNull();
    expect(status().querySelector('[data-rv-ai="dots"]')).toBeNull();
    expect(status()).toHaveTextContent('Done · 1 s');
    expect(vi.getTimerCount()).toBe(0);
    store.dispose();
  });

  it('keeps the dots static under prefers-reduced-motion', async () => {
    const { runStream } = controlledRun();
    const store = createAiPromptStore({ ...healthDeps, runStream, requestFrame: microtaskFrame });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'Go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const dot = await waitFor(() => {
      const el = document.querySelector('[data-rv-ai="dots"] > span');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(getComputedStyle(dot).animationName).not.toBe('none');
    // Emotion emits the reduced-motion override as its own media rule next to the animation.
    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .map((rule) => rule.cssText).join('\n');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*animation[^;}]*\bnone/);
    store.dispose();
  });
});
