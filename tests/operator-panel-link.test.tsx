// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * operator-panel-link.test.tsx — a panel LINK opens a window of the viewer:
 * it runs `ui.panel.open` with its panel id and target once per click, works
 * while the panel's signals are missing, is not an illuminated push button,
 * and its target must be an address (contract-node-identity 1).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ConnectionModeController } from '../src/core/engine/rv-connection-mode';
import { OperatorPanel, OperatorPanelController, type OperatorPanelConfig } from '../src/core/hmi/operator-devices';
import { validateOperatorPanelConfig } from '../src/core/hmi/operator-devices/operator-panel-model';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { budgeted, WAIT_BUDGET_MS } from './helpers/wait-budget';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const TARGET = '#3c7db075-ba31-4f66-bfcc-6761b9aa9295';
const CONFIG: OperatorPanelConfig = {
  version: 1, id: 'link-panel', title: 'Cell', columns: 3,
  buttons: [{ label: 'Start', capColor: 'green', signal: 'S_Start', row: 1, col: 1 }],
  selectors: [], estops: [], stackLight: [],
  links: [
    { label: 'PLC program', panel: 'test-link-window', target: TARGET, row: 2, col: 1, span: 2 },
    { label: 'Forces', panel: 'test-link-window', row: 2, col: 3 },
  ],
  status: [{ kind: 'idle', tone: 'neutral', text: 'READY' }],
};

function show(config: OperatorPanelConfig) {
  const store = new SignalStore();
  let state: 'Connected' | 'Disconnected' = 'Disconnected';
  const mode = new ConnectionModeController({
    get connectionState() { return state; },
    setConnectionState: (s: 'Connected' | 'Disconnected') => { state = s; },
  });
  const panel = new OperatorPanelController(config);
  const viewer = { signalStore: store, connectionMode: mode, getPlugin: () => undefined };
  panel.start(viewer as never);
  render(
    <ThemeProvider theme={rvDarkTheme}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <OperatorPanel viewer={viewer as any} panelId={config.id} source={panel} title="Cell" />
    </ThemeProvider>,
  );
  return { panel };
}

afterEach(() => cleanup());

describe('operator panel link', () => {
  it('opens its window with the target, once per click, while the panel signals are missing', async () => {
    const opened: (string | undefined)[] = [];
    const off = registerPanelOpener('test-link-window', {
      title: 'Test window',
      setOpen: (open, target) => { if (open) opened.push(target); },
    });
    const seen: string[] = [];
    const offExec = commandRegistry.onExecuted((e) => { if (e.id === 'ui.panel.open') seen.push(e.origin); });
    try {
      const { panel } = show(CONFIG);
      expect(panel.getSnapshot().ready).toBe(false);

      const plc = await screen.findByRole('button', { name: /PLC program/ }, budgeted());
      await vi.waitFor(() => expect((plc as HTMLButtonElement).disabled).toBe(false), { timeout: WAIT_BUDGET_MS });
      await act(async () => { fireEvent.click(plc); });
      await vi.waitFor(() => expect(opened).toEqual([TARGET]));

      const forces = await screen.findByRole('button', { name: /Forces/ });
      await act(async () => { fireEvent.click(forces); });
      await vi.waitFor(() => expect(opened).toEqual([TARGET, undefined]));
      expect(seen).toEqual(['ui', 'ui']);
    } finally {
      off(); offExec();
    }
  });

  it('is drawn as an application button, not as a push button device', async () => {
    show(CONFIG);
    const link = await screen.findByRole('button', { name: /PLC program/ });
    expect(link.closest('[data-panel-link]')?.getAttribute('data-panel-link')).toBe('test-link-window');
    expect(link.className).toContain('MuiButton-outlined');
    const start = await screen.findByRole('button', { name: 'Start' });
    expect(start.className).not.toContain('MuiButton-outlined');
  });

  it('validation: a path as target is refused, an address is accepted, panel and label are required', () => {
    const ok = validateOperatorPanelConfig(CONFIG);
    expect(ok.errors).toEqual([]);
    const withPath = validateOperatorPanelConfig({ ...CONFIG, links: [{ label: 'PLC', panel: 'plc-editor', target: 'Cell/PLC/P20_Pack', row: 2, col: 1 }] });
    expect(withPath.errors.join('\n')).toContain('must be the address of a node');
    const noPanel = validateOperatorPanelConfig({ ...CONFIG, links: [{ label: 'PLC', row: 2, col: 1 }] });
    expect(noPanel.errors.join('\n')).toContain('panel');
    const badCol = validateOperatorPanelConfig({ ...CONFIG, links: [{ label: 'PLC', panel: 'plc-editor', row: 2, col: 9 }] });
    expect(badCol.errors.join('\n')).toContain('columns');
  });
});
