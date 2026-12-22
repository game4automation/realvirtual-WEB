// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { OperatorPanel, OperatorPanelController, type OperatorPanelConfig } from '../src/core/hmi/operator-devices';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const base: OperatorPanelConfig = {
  version: 1, id: 'notes-panel', title: 'Operator panel', width: 290, columns: 2,
  buttons: [
    { label: 'Start', signal: 'Start', capColor: 'green', row: 1, col: 1 },
    { label: 'Reset', signal: 'Reset', capColor: 'blue', row: 2, col: 2 },
  ],
  selectors: [], estops: [], stackLight: [], status: [],
  keyLegend: { keys: [{ key: 'R', text: 'Reset' }] },
};
let stop: (() => void) | undefined;
function mount(config: OperatorPanelConfig) {
  const store = new SignalStore();
  for (const name of ['Start', 'Reset']) store.register(name, `PLC/${name}`, false);
  const controller = new OperatorPanelController(config);
  const viewer = { signalStore: store, getPlugin: () => undefined };
  controller.start(viewer as never);
  stop = () => controller.stop();
  render(<ThemeProvider theme={rvDarkTheme}>
    <OperatorPanel viewer={viewer as never} panelId={config.id} source={controller} />
  </ThemeProvider>);
}
function geometry() {
  return [...document.querySelectorAll('[data-cell]')].map((cell) => {
    const r = cell.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height];
  });
}
function unmount() { cleanup(); stop?.(); }
beforeEach(() => localStorage.clear());
afterEach(unmount);

describe.each(['comfortable', 'compact'] as const)('panel notes (%s)', (density) => {
  it('keeps device rectangles unchanged, renders below devices and above the legend, and wraps', () => {
    mount({ ...base, density });
    expect(document.querySelector('[data-panel-note]')).toBeNull();
    const before = geometry();
    expect(before).toHaveLength(2);
    unmount();
    const text = 'Keep the work area clear and check the selected operating mode before starting the machine. '.repeat(2);
    mount({ ...base, density, notes: [{ text }, { text: 'Check the work area.', tone: 'caution' }] });
    expect(geometry()).toEqual(before);
    const notes = [...document.querySelectorAll<HTMLElement>('[data-panel-note]')];
    expect(notes).toHaveLength(2);
    expect(notes[0].dataset.tone).toBe('info');
    expect(notes[0].dataset.icon).toBe('info');
    expect(notes[0].querySelector('[data-testid="InfoOutlinedIcon"]')).not.toBeNull();
    expect(notes[1].dataset.tone).toBe('caution');
    expect(notes[1].dataset.icon).toBe('warning');
    expect(notes[1].querySelector('[data-testid="WarningAmberOutlinedIcon"]')).not.toBeNull();
    const grid = document.querySelector('[data-part="device-grid"]')!.getBoundingClientRect();
    const note = notes[0].getBoundingClientRect();
    expect(note.top).toBeGreaterThanOrEqual(grid.bottom);
    expect(note.width).toBeCloseTo(grid.width, 1);
    expect(document.querySelector('[data-part="key-legend"]')!.getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(notes[1].getBoundingClientRect().bottom);
    const prose = notes[0].querySelector('span')!;
    expect(prose.textContent).toBe(text);
    expect(prose.getBoundingClientRect().height).toBeGreaterThan(parseFloat(getComputedStyle(prose).lineHeight) * 1.5);
    expect(notes[0].scrollWidth).toBeLessThanOrEqual(notes[0].clientWidth);
    expect(getComputedStyle(notes[1]).borderTopWidth).toBe('0px');
    expect(notes[1].getAttribute('role')).toBe('note');
  });
  it('honours explicit icon overrides and leaves empty notes absent', () => {
    mount({ ...base, density, notes: [] });
    expect(document.querySelector('[data-panel-note]')).toBeNull();
    unmount();
    mount({ ...base, density, notes: [
      { text: 'Guidance', tone: 'caution', icon: 'info' },
      { text: 'More guidance', icon: 'warning' },
    ] });
    const notes = [...document.querySelectorAll<HTMLElement>('[data-panel-note]')];
    expect(notes.map((n) => [n.dataset.tone, n.dataset.icon])).toEqual([['caution', 'info'], ['info', 'warning']]);
  });
});
