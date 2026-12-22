// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * mcp-tab-this-tab.test.tsx — plan-2400 Phase 3: Settings > AI names THIS tab (id, project, document, AI state, write
 * seat), the task list holds only this tab's tasks, and the write-seat status line names the holding TAB.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { McpTab, bridgeRoleLabel, tabSummaryLabel } from '../src/core/hmi/settings/McpTab';
import { grantAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { McpBridgeSnapshot } from '../src/plugins/mcp-bridge-plugin';
import { buildPromptTask } from '../src/core/hmi/prompt-task-envelope';
import { PromptTaskStore, type PromptStorageLike } from '../src/core/hmi/prompt-task-store';
import { parseSeatHolderTab, setSeatHolderTab, getSeatHolderTab } from '../src/plugins/mcp-bridge/rv-mcp-seat-holder-tab';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import ConnectWriteRefusedBanner from '../src/core/hmi/ConnectWriteRefusedBanner';

vi.mock('../src/core/hmi/settings/RagStatusSection', () => ({ RagStatusSection: () => null }));
vi.mock('../src/core/hmi/ConnectPanel', () => ({ ConnectDownloadLinks: () => null }));

function snapshot(over: Partial<McpBridgeSnapshot>): McpBridgeSnapshot {
  return {
    connected: true, port: '5100', toolCount: 3, toolNames: [], enabled: true, aiEnabled: true,
    reconnectAttempt: 0, reconnectDelay: 0, serverStatus: null, target: 'ws://localhost:5100/webviewer', failure: 'none',
    ...over,
  };
}

function renderTab(snap: McpBridgeSnapshot) {
  const plugin = {
    getSnapshot: () => snap, serverLog: [], reconnect: vi.fn(), setEnabled: vi.fn(), setPort: vi.fn(),
    shutdownServer: vi.fn(), pauseServer: vi.fn(), resumeServer: vi.fn(),
  };
  const viewer = { getPlugin: (id: string) => (id === 'mcp-bridge' ? plugin : null), on: () => () => undefined };
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}><McpTab /></RVViewerProvider>
    </ThemeProvider>,
  );
}

afterEach(() => { cleanup(); revokeAiBridgeConsent(); setSeatHolderTab(null); });

describe('plan-2400 Phase 3: this tab in the AI panel', () => {
  it('The panel row shows this tab with its id, project, document, AI state and write-seat state.', () => {
    grantAiBridgeConsent();
    renderTab(snapshot({
      tabId: 't-4k7q2m', role: 'active',
      tabReport: { project: 'Demo Plant', document: 'Cell A', mode: 'viewer', follower: false, seat: 'elsewhere' },
    }));
    expect(screen.getByText('This tab')).toBeInTheDocument();
    expect(screen.getByText('t-4k7q2m · Demo Plant / Cell A · AI on · read-only')).toBeInTheDocument();
    // the user-facing role is "default target", not active/standby
    expect(screen.getByText('Default target')).toBeInTheDocument();
    expect(screen.queryByText(/Standby/)).toBeNull();
  });

  it('formats every seat state and the optional parts', () => {
    const report = (seat: 'mine' | 'elsewhere' | 'none' | 'n/a') => ({ follower: false, seat });
    expect(tabSummaryLabel({ tabId: 't-1', tabReport: { ...report('mine'), project: 'P', document: 'D' } }, true))
      .toBe('t-1 · P / D · AI on · write seat');
    expect(tabSummaryLabel({ tabId: 't-1', tabReport: { ...report('none'), document: 'D' } }, false))
      .toBe('t-1 · D · AI off · read-only');
    // no CONNECT write path (standalone): the seat part is left out
    expect(tabSummaryLabel({ tabId: 't-1', tabReport: report('n/a') }, true)).toBe('t-1 · AI on');
    // older CONNECT: no id, no row
    expect(tabSummaryLabel({ tabId: null, tabReport: report('mine') }, true)).toBeNull();
    expect(tabSummaryLabel({}, true)).toBeNull();
  });

  it('shows no Standby wording on a multi-tab CONNECT, and keeps it for an older one', () => {
    expect(bridgeRoleLabel('standby', false, true)).toBeNull();
    expect(bridgeRoleLabel('active', true, true)?.label).toBe('Default target (agent tab)');
    expect(bridgeRoleLabel('standby')?.label).toBe('Standby — another tab is in control');
  });

  it('The task list shows only tasks belonging to this tab.', () => {
    class Memory implements PromptStorageLike {
      readonly map = new Map<string, string>();
      getItem(key: string): string | null { return this.map.get(key) ?? null; }
      setItem(key: string, value: string): void { this.map.set(key, value); }
      removeItem(key: string): void { this.map.delete(key); }
    }
    const shared = new Memory(); // one browser profile: both tabs see the same localStorage
    const tabA = new PromptTaskStore({ local: shared, session: new Memory(), autoHeartbeat: false });
    const tabB = new PromptTaskStore({ local: shared, session: new Memory(), autoHeartbeat: false });
    expect(tabA.tabId).not.toBe(tabB.tabId);
    expect(tabA.enqueue(buildPromptTask({ prompt: 'only for tab A', targetPath: 'Line/Drive' })).ok).toBe(true);
    expect(tabA.list().map((task) => task.prompt)).toEqual(['only for tab A']);
    expect(tabB.list()).toEqual([]);
    expect(tabB.claim().task).toBeNull();
    tabA.dispose();
    tabB.dispose();
  });
});

describe('plan-2400 Phase 3: the status line names the holding tab', () => {
  const verdict = { show: false, status: true, holder: 'session:abc', since: null, canTakeOver: false, key: 'k', hideAt: null };
  const viewer = { leftPanelManager: new LeftPanelManager(), modes: { activeMode: 'hmi' }, getPlugin: () => null, on: () => () => undefined };
  const renderLine = () => render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}>
        <ConnectWriteRefusedBanner viewer={viewer as never} verdict={verdict} variant="status" token="t" />
      </RVViewerProvider>
    </ThemeProvider>,
  );

  it('names the tab with id and document when CONNECT can say which tab holds the seat', () => {
    setSeatHolderTab({ tab: 't-9z8y7x', document: 'Cell A' });
    renderLine();
    expect(screen.getByText('Read-only. Live commissioning runs in tab t-9z8y7x (Cell A).')).toBeInTheDocument();
  });

  it('keeps the session text when no holder tab is known, and forgets the tab when CONNECT stops naming it', () => {
    renderLine();
    expect(screen.getByText('Read-only. Live commissioning runs in session:abc.')).toBeInTheDocument();
    act(() => setSeatHolderTab({ tab: 't-1', document: null }));
    expect(screen.getByText('Read-only. Live commissioning runs in tab t-1.')).toBeInTheDocument();
    act(() => setSeatHolderTab(undefined));
    expect(getSeatHolderTab()).toBeNull();
    expect(screen.getByText('Read-only. Live commissioning runs in session:abc.')).toBeInTheDocument();
  });

  it('accepts only a well-formed holder and caps its strings', () => {
    expect(parseSeatHolderTab({ tab: 5 })).toBeNull();
    expect(parseSeatHolderTab('t-1')).toBeNull();
    expect(parseSeatHolderTab({ tab: 't-1', document: 'x'.repeat(500) })?.document).toHaveLength(120);
  });
});
