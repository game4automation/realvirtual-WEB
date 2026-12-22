// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2016 — a click on a simulated KPI chip opens ONE trend window, a second
 * chip replaces it, and X / Escape / its chip close it; a press outside does
 * not (plan-2578 fix 7, ui-surfaces W9).
 */

import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import type { ComponentType } from 'react';
import { SimulatedKpiPlugin } from '../src/plugins/simulated-kpi-plugin';
import type { UISlotProps } from '../src/core/rv-ui-plugin';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

// The chips, the X, Escape and the outside press are `ui.panel.*` of the
// plugin's registered trend window (plan-2578 fix 5): loaded commands act in
// the same tick, against an attached viewer.
beforeAll(async () => {
  commandRegistry.attachViewer({ documentOpenId: 1, currentModelRoot: null } as unknown as RVViewer);
  await preloadWindowCommandsForTests();
});
let mounted: SimulatedKpiPlugin | null = null;

const KPIS = [
  { label: 'OEE', base: 95, amplitude: 0.4, period: 40, unit: '%', decimals: 1, seed: 1 },
  { label: 'Output', base: 45, amplitude: 2, period: 30, unit: 'pcs/h', seed: 2 },
];

function mount() {
  const plugin = new SimulatedKpiPlugin({ id: 'test-kpis', kpis: KPIS });
  plugin.init();
  mounted = plugin;
  const props = {} as UISlotProps;
  const comps = plugin.slots.map((s) => s.component as ComponentType<UISlotProps>);
  render(
    <div>
      <div data-testid="outside">3D view</div>
      {comps.map((C, i) => <C key={i} {...props} />)}
    </div>,
  );
  return plugin;
}

// The chip's button (the open window shows the same label as its title).
const chip = (label: string) => document.querySelector<HTMLButtonElement>(`[data-simulated-kpi-chip="${label}"] button`)!;
const windowOf = (label: string) => screen.queryByRole('dialog', { name: `${label} trend` });

describe('simulated KPI trend window', () => {
  afterEach(() => { cleanup(); mounted?.dispose(); mounted = null; });

  it('opens on chip click, replaces on another chip, closes via Escape', () => {
    mount();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(chip('OEE'));
    expect(windowOf('OEE')).not.toBeNull();
    expect(screen.getByTestId('simulated-kpi-chart')).toBeTruthy();
    expect(screen.getByText(/Last 8 h/)).toBeTruthy();

    // A press on another chip is not "outside": the window is replaced, not closed.
    fireEvent.pointerDown(chip('Output'));
    fireEvent.click(chip('Output'));
    expect(windowOf('OEE')).toBeNull();
    expect(windowOf('Output')).not.toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    act(() => { fireEvent.keyDown(window, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // plan-2578 fix 7 (Codex R4): deliberately changed — a context window never
  // closes on a click outside (ui-surfaces W9); it used to.
  it('stays open on a press outside and on a press inside the window (W9)', () => {
    mount();
    fireEvent.click(chip('Output'));
    const dlg = windowOf('Output')!;
    fireEvent.pointerDown(screen.getByTestId('simulated-kpi-chart'));
    expect(windowOf('Output')).toBe(dlg);

    fireEvent.pointerDown(screen.getByTestId('outside'));
    fireEvent.click(screen.getByTestId('outside'));
    expect(windowOf('Output')).toBe(dlg);
  });

  it('the chip is the toggle: aria-pressed follows the window, a second click closes it (W3/W7)', () => {
    mount();
    expect(chip('OEE').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chip('OEE'));
    expect(windowOf('OEE')).not.toBeNull();
    expect(chip('OEE').getAttribute('aria-pressed')).toBe('true');
    expect(chip('Output').getAttribute('aria-pressed')).toBe('false');
    // Another chip retargets the one window; the pressed state moves with it.
    fireEvent.click(chip('Output'));
    expect(chip('OEE').getAttribute('aria-pressed')).toBe('false');
    expect(chip('Output').getAttribute('aria-pressed')).toBe('true');
    // Its own chip again closes it.
    fireEvent.click(chip('Output'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(chip('Output').getAttribute('aria-pressed')).toBe('false');
  });

  it('closes via the title-bar close button and on dispose', () => {
    const plugin = mount();
    fireEvent.click(chip('OEE'));
    const dlg = windowOf('OEE')!;
    const close = Array.from(dlg.querySelectorAll('button')).find((b) =>
      /close/i.test(b.getAttribute('aria-label') ?? b.title ?? ''));
    expect(close).toBeTruthy();
    fireEvent.click(close!);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(chip('OEE'));
    expect(windowOf('OEE')).not.toBeNull();
    act(() => plugin.dispose());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
