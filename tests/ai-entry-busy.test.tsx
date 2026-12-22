// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Busy mirror of the AI entry: activity-bar dot badge and hidden-tab title prefix (plan-2479). */

import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ActivityBar } from '../src/core/hmi/ActivityBar';
import { getAiEntryBusy, setAiEntryBusy, setAiEntryHandler, setAiEntryOpen } from '../src/core/hmi/ai-entry-store';
import { revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { AiPromptPlugin } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-plugin';
import { createAiPromptStore } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import {
  AI_BUSY_TITLE_PREFIX,
  attachAiBusyTitle,
} from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-title';
import type { RunAiPromptStreamOptions } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-stream';
import type { AiPromptHealth } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-health';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));
vi.mock('../src/core/hmi/ButtonPanel', () => ({
  ButtonPanel: () => <div />,
  LogoBadge: () => <button type="button" aria-label="About">realvirtual</button>,
}));
vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async () => new Response(JSON.stringify({
    status: 'ok',
    aiPrompt: { available: false, reason: 'disabled', workspaceKey: 'w', backends: {} },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
}));

function createViewer() {
  const editorPlugin = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ panelOpen: false, settingsOpen: false }),
    togglePanel: vi.fn(), setSettingsOpen: vi.fn(),
  };
  return {
    leftPanelManager: new LeftPanelManager(),
    uiRegistry: new UIPluginRegistry(),
    modes: modeManagerDouble(),
    applyVisualSettings: vi.fn(), clearModel: vi.fn(),
    renderBackend: 'three', hasRenderBackend: () => false,
    onRenderBackendChange: () => () => undefined, setRenderBackend: vi.fn(),
    getPlugin: (id: string) => (id === 'rv-extras-editor' ? editorPlugin : { getSnapshot: undefined }),
    on: () => () => undefined,
  };
}

function renderBar(node: ReactNode) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={createViewer() as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

const badge = () => screen.getByTestId('ai-bridge-busy-badge').querySelector('.MuiBadge-badge')!;
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
};
const HEALTH: AiPromptHealth = { available: true, reason: null, workspaceKey: 'w', backends: { claude: { available: true, reason: null }, codex: { available: false, reason: 'no-cli' } } };

const originalTitle = document.title;
beforeEach(() => {
  setAiEntryHandler(null);
  setAiEntryOpen(false);
  setAiEntryBusy(false);
  document.title = 'Machine - realvirtual';
});
afterEach(() => {
  cleanup();
  setAiEntryBusy(false);
  setAiEntryHandler(null);
  revokeAiBridgeConsent();
  delete (document as { hidden?: boolean }).hidden;
  document.title = originalTitle;
  vi.restoreAllMocks();
});

describe('AI entry busy badge', () => {
  it('shows a dot on the AI entry while busy, with the panel closed, and removes it after the run', () => {
    renderBar(<ActivityBar />);
    expect(badge()).toHaveClass('MuiBadge-invisible');
    act(() => setAiEntryBusy(true));
    expect(badge()).not.toHaveClass('MuiBadge-invisible');
    expect(screen.getByTestId('ai-bridge-busy-badge')).toHaveAttribute('aria-label', 'AI is working');
    act(() => setAiEntryBusy(false));
    expect(badge()).toHaveClass('MuiBadge-invisible');
  });

  it('pulses by default and is static under prefers-reduced-motion', () => {
    renderBar(<ActivityBar />);
    act(() => setAiEntryBusy(true));
    expect(getComputedStyle(badge()).animationName).not.toBe('none');
    const css = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .map((rule) => rule.cssText).join('\n');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*animation[^;}]*\bnone/);
  });

  it('follows the store run: busy while running, cleared on error and on plugin disposal', async () => {
    let release!: () => void;
    const store = createAiPromptStore({
      getHealth: () => HEALTH,
      subscribeHealth: () => () => undefined,
      refreshHealth: async () => HEALTH,
      runStream: ({ onLine }: RunAiPromptStreamOptions) => new Promise<void>((resolve) => {
        release = () => { onLine(JSON.stringify({ type: 'connect_exit', code: 1 })); resolve(); };
      }),
    });
    const run = store.submit('go');
    expect(getAiEntryBusy()).toBe(true);
    await act(async () => { release(); await run; });
    expect(store.getSnapshot().status).toBe('error');
    expect(getAiEntryBusy()).toBe(false);
    store.dispose();

    const plugin = new AiPromptPlugin();
    plugin.init();
    setAiEntryBusy(true);
    plugin.dispose();
    expect(getAiEntryBusy()).toBe(false);
  });
});

describe('AI busy tab title', () => {
  it('prefixes only while busy AND hidden and restores on end', () => {
    setHidden(false);
    const dispose = attachAiBusyTitle();
    setAiEntryBusy(true);
    expect(document.title).toBe('Machine - realvirtual');
    act(() => setHidden(true));
    expect(document.title).toBe(`${AI_BUSY_TITLE_PREFIX}Machine - realvirtual`);
    act(() => setHidden(false));
    expect(document.title).toBe('Machine - realvirtual');
    act(() => setHidden(true));
    expect(document.title).toBe(`${AI_BUSY_TITLE_PREFIX}Machine - realvirtual`);
    act(() => setAiEntryBusy(false));
    expect(document.title).toBe('Machine - realvirtual');
    dispose();
  });

  it('does not clobber a foreign title change in between', () => {
    setHidden(true);
    const dispose = attachAiBusyTitle();
    setAiEntryBusy(true);
    expect(document.title.startsWith(AI_BUSY_TITLE_PREFIX)).toBe(true);
    document.title = 'Other title';
    act(() => setAiEntryBusy(false));
    expect(document.title).toBe('Other title');
    dispose();
  });

  it('restores the title when disposed while busy', () => {
    setHidden(true);
    const dispose = attachAiBusyTitle();
    setAiEntryBusy(true);
    expect(document.title).toBe(`${AI_BUSY_TITLE_PREFIX}Machine - realvirtual`);
    dispose();
    expect(document.title).toBe('Machine - realvirtual');
  });
});
