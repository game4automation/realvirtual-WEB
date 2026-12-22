// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { SimClockSegment } from '../src/plugins/sim-controller/SimControllerToolbar';
import { SimLoadTooltipContent } from '../src/plugins/sim-controller/SimLoadTooltip';
import {
  formatAdaptiveQuality, formatSimLoadTipValues, simLoadBarFraction, simLoadDisplay, simLoadTipValues,
  simLoadWarningSentence, SIM_LOAD_COLORS,
} from '../src/plugins/sim-controller/sim-load-format';
import { rvDarkTheme, TOOLTIP_DEFAULTS } from '../src/core/hmi/theme';
import { ACCENT, ERROR, WARN } from '../src/core/hmi/shared-sx';
import type { UISlotProps } from '../src/core/rv-ui-plugin';
import type { SimLoadSnapshot } from '../src/core/engine/rv-sim-load-meter';
import { formatSimClock } from '../src/plugins/sim-controller/format-sim-time';

function sample(): SimLoadSnapshot {
  return { active: true, severity: 'ok', sampleAtMs: performance.now(),
    loopPace: 1, realtimeFactor: 1, speed: 1, paceRatio: 1, requestedSec: 2, tickLoadPct: 12,
    meanStepMs: 2, fixedStepMs: 1000 / 60, wallSec: 2, simSec: 2, lostSeconds: 0.04 };
}

function renderClock(viewer: UISlotProps['viewer']) {
  return render(<ThemeProvider theme={rvDarkTheme}><SimClockSegment viewer={viewer} /></ThemeProvider>);
}

async function openTooltip() {
  fireEvent.mouseOver(screen.getByTestId('sim-clock'));
  act(() => { vi.advanceTimersByTime(TOOLTIP_DEFAULTS.enterDelay); });
  await act(async () => { await vi.dynamicImportSettled(); });
  return screen.getByRole('tooltip');
}

function closeTooltip() {
  fireEvent.mouseLeave(screen.getByTestId('sim-clock'));
  act(() => { vi.advanceTimersByTime(300); });
  act(() => { vi.advanceTimersByTime(1000); });
  expect(screen.queryByRole('tooltip')).toBeNull();
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('continuous clock load display', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  });

  it('keeps the healthy toolbar plain and shows formatted details only in the standard tooltip', async () => {
    const viewer = { simTime: 12.5, simLoad: sample() } as UISlotProps['viewer'];
    renderClock(viewer);
    act(() => { vi.advanceTimersByTime(200); });
    const clock = screen.getByTestId('sim-clock');
    expect(clock.textContent).toBe(formatSimClock(12.5));
    expect(clock.getAttribute('data-severity')).toBe('ok');
    expect(clock.getAttribute('aria-label')).toBe('Elapsed simulation time');
    expect(clock.hasAttribute('title')).toBe(false);
    expect(getComputedStyle(screen.getByTestId('sim-clock-time')).color).toBe('rgb(79, 195, 247)');
    expect(screen.queryByTestId('sim-load-warning')).toBeNull();
    expect(screen.queryByTestId('sim-load')).toBeNull();
    expect(screen.queryByTestId('sim-load-bar')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseOver(clock);
    act(() => { vi.advanceTimersByTime(TOOLTIP_DEFAULTS.enterNextDelay - 1); });
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => { vi.advanceTimersByTime(TOOLTIP_DEFAULTS.enterDelay); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const tip = screen.getByRole('tooltip');
    const content = within(tip);
    for (const text of ['Simulation performance', 'Real-time factor', '1.0x', 'Tick load', '12 %',
      '(2.0 ms of 16.7 ms)', 'Loop pace', '1.00', 'Lost time', '0.0 s', 'Simulated vs wall', '2.0 s / 2.0 s']) {
      expect(content.getByText(text)).toBeTruthy();
    }
    expect(content.queryByText(/Simulation runs|Simulation step|recovering/)).toBeNull();
    expect(content.getAllByRole('progressbar')).toHaveLength(2);
    expect(content.getByRole('progressbar', { name: 'Real-time factor' }).getAttribute('aria-valuenow')).toBe('100');
    expect(content.getByRole('progressbar', { name: 'Tick load' }).getAttribute('aria-valuenow')).toBe('12');
    expect(clock.getAttribute('aria-describedby')).toBe(tip.id);
    expect(clock.hasAttribute('title')).toBe(false);
    expect(clock.textContent).toBe(formatSimClock(12.5));
  });

  it('polls adaptive quality only while open and shows only active reductions', async () => {
    const simLoad = sample();
    const quality = { active: true, level: 2, levers: ['reflection:off', 'ao:off'] };
    const status = vi.fn(() => quality);
    const getPlugin = vi.fn((id: string) => id === 'adaptive-quality' ? { id, status } : undefined);
    renderClock({ simTime: 0, simLoad, getPlugin } as unknown as UISlotProps['viewer']);
    act(() => { vi.advanceTimersByTime(500); });
    expect(status).not.toHaveBeenCalled();
    simLoad.sampleAtMs = performance.now();
    const tip = within(await openTooltip());
    expect(tip.getByText('Adaptive quality: level 2 (reflection off, AO off)')).toBeTruthy();
    const poll = () => {
      simLoad.sampleAtMs = performance.now();
      act(() => { vi.advanceTimersByTime(500); });
      expect(tip.getByText('Simulation performance')).toBeTruthy();
    };
    quality.level = 3;
    quality.levers = ['ao:off', 'fps:15'];
    poll();
    expect(tip.getByText('Adaptive quality: level 3 (AO off, 15 fps cap)')).toBeTruthy();
    quality.active = false;
    poll();
    expect(tip.queryByText(/Adaptive quality/)).toBeNull();
    quality.active = true;
    quality.level = 0;
    poll();
    expect(tip.queryByText(/Adaptive quality/)).toBeNull();
    closeTooltip();
    status.mockClear();
    act(() => { vi.advanceTimersByTime(500); });
    expect(status).not.toHaveBeenCalled();
  });

  it('caps both bars independently of the numeric text, using pace rather than speed', async () => {
    // plan-2676: x2 requested, 1.96x reached -> paceRatio 0.98 drives the bar, the text shows the reached factor.
    const simLoad = { ...sample(), loopPace: 1.96, paceRatio: 0.98, speed: 2, realtimeFactor: 1.96, tickLoadPct: 125 };
    const viewer = { simTime: 0, simLoad } as UISlotProps['viewer'];
    renderClock(viewer);
    const content = within(await openTooltip());
    expect(content.getByText('2.0x')).toBeTruthy();
    expect(content.getByText('125 %')).toBeTruthy();
    expect(content.getByRole('progressbar', { name: 'Real-time factor' }).getAttribute('aria-valuenow')).toBe('98');
    expect(content.getByRole('progressbar', { name: 'Tick load' }).getAttribute('aria-valuenow')).toBe('100');
    for (const bar of content.getAllByRole('progressbar')) {
      expect(bar.getAttribute('aria-valuemin')).toBe('0');
      expect(bar.getAttribute('aria-valuemax')).toBe('100');
      expect(bar.getAttribute('data-severity')).toBe('ok');
      expect(getComputedStyle(bar.firstElementChild!).backgroundColor).toBe('rgb(79, 195, 247)');
    }
  });

  it('copies live numbers on opening, refreshes while open, and stops tooltip polling on close/unmount', async () => {
    const simLoad = sample();
    const getLoad = vi.fn(() => simLoad);
    const viewer = { simTime: 0, get simLoad() { return getLoad(); } } as UISlotProps['viewer'];
    const { unmount } = renderClock(viewer);
    simLoad.realtimeFactor = 1.8;
    const tip = await openTooltip();
    expect(within(tip).getByText('1.8x')).toBeTruthy();
    getLoad.mockClear();
    simLoad.realtimeFactor = 2.3;
    simLoad.paceRatio = 0.7;
    simLoad.tickLoadPct = 92.4;
    simLoad.sampleAtMs = performance.now();
    expect(within(tip).getByText('1.8x')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(500); });
    expect(within(tip).getByText('2.3x')).toBeTruthy();
    expect(within(tip).getByText('92 %')).toBeTruthy();
    expect(within(tip).getByRole('progressbar', { name: 'Real-time factor' }).getAttribute('aria-valuenow')).toBe('70');
    // The existing toolbar warning poll and the open-tooltip poll each read once.
    expect(getLoad).toHaveBeenCalledTimes(2);
    closeTooltip();
    getLoad.mockClear();
    act(() => { vi.advanceTimersByTime(500); });
    // Only the toolbar's existing severity poll remains while closed.
    expect(getLoad).toHaveBeenCalledTimes(1);
    simLoad.realtimeFactor = 3.4;
    simLoad.sampleAtMs = performance.now();
    expect(within(await openTooltip()).getByText('3.4x')).toBeTruthy();
    unmount();
    getLoad.mockClear();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(getLoad).not.toHaveBeenCalled();
  });

  it.each(['warn', 'critical'] as const)('uses severity colours and a warning sentence/icon for %s', async (severity) => {
    const simLoad = sample();
    const viewer = { simTime: 0, simLoad } as UISlotProps['viewer'];
    renderClock(viewer);
    simLoad.severity = severity;
    simLoad.paceRatio = 0.5;
    simLoad.realtimeFactor = 0.5;
    act(() => { vi.advanceTimersByTime(500); });
    const clock = screen.getByTestId('sim-clock');
    const icon = screen.getByTestId('sim-load-warning');
    const colour = severity === 'warn' ? 'rgb(255, 167, 38)' : 'rgb(239, 83, 80)';
    expect(clock.getAttribute('data-severity')).toBe(severity);
    expect(icon.getAttribute('data-severity')).toBe(severity);
    expect(icon.getAttribute('aria-label')).toBe('Simulation running slower than real time');
    expect(getComputedStyle(icon).fontSize).toBe('14px');
    expect(getComputedStyle(icon).color).toBe(colour);
    expect(getComputedStyle(screen.getByTestId('sim-clock-time')).color).toBe(colour);
    simLoad.sampleAtMs = performance.now();
    const content = within(await openTooltip());
    const sentence = content.getByText('Simulation runs slower than real time (0.5x).');
    expect(getComputedStyle(sentence).color).toBe(colour);
    for (const bar of content.getAllByRole('progressbar')) {
      expect(bar.getAttribute('data-severity')).toBe(severity);
      expect(getComputedStyle(bar.firstElementChild!).backgroundColor).toBe(colour);
    }
    expect(clock.textContent).toBe(formatSimClock(0));
  });

  it('updates the warning reason when high tick load replaces slow loop pace', async () => {
    const simLoad = { ...sample(), severity: 'warn' as const, paceRatio: 0.9 };
    renderClock({ simTime: 0, simLoad } as UISlotProps['viewer']);
    const tip = await openTooltip();
    simLoad.paceRatio = 1;
    simLoad.tickLoadPct = 90;
    simLoad.sampleAtMs = performance.now();
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByTestId('sim-load-warning').getAttribute('aria-label')).toBe('Simulation step takes most of its time budget');
    expect(within(tip).getByText('Simulation step takes most of its time budget (90 %).')).toBeTruthy();
  });

  it.each(['hidden', 'stale', 'inactive', 'paused', 'missing'] as const)(
    'shows just the basic title when data becomes %s, including on reopening', async (state) => {
      const simLoad = { ...sample(), severity: 'critical' as SimLoadSnapshot['severity'], paceRatio: 0.5 };
      const viewer = { simTime: 0, simLoad, isSimulationPaused: false } as UISlotProps['viewer'];
      renderClock(viewer);
      await openTooltip();
      if (state === 'hidden') vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      if (state === 'stale') simLoad.sampleAtMs = performance.now() - 1000;
      if (state === 'inactive') simLoad.active = false;
      if (state === 'paused') Object.defineProperty(viewer, 'isSimulationPaused', { value: true });
      if (state === 'missing') Object.defineProperty(viewer, 'simLoad', { value: undefined });
      act(() => { vi.advanceTimersByTime(500); });
      const tip = screen.getByRole('tooltip');
      expect(tip.textContent).toBe('Elapsed simulation time');
      expect(within(tip).queryByRole('progressbar')).toBeNull();
      if (state !== 'paused') {
        expect(screen.getByTestId('sim-clock').getAttribute('data-severity')).toBe('neutral');
        expect(screen.queryByTestId('sim-load-warning')).toBeNull();
        expect(getComputedStyle(screen.getByTestId('sim-clock-time')).color).toBe('rgb(79, 195, 247)');
      }
      closeTooltip();
      expect((await openTooltip()).textContent).toBe('Elapsed simulation time');
    },
  );

  it.each(['neutral', 'ok'] as const)('restores the plain toolbar while retaining valid %s tooltip details', async (severity) => {
    const simLoad = { ...sample(), severity: 'critical' as SimLoadSnapshot['severity'], paceRatio: 0.5 };
    renderClock({ simTime: 0, simLoad } as UISlotProps['viewer']);
    expect(screen.queryByTestId('sim-load-warning')).not.toBeNull();
    simLoad.severity = severity;
    act(() => { vi.advanceTimersByTime(500); });
    expect(screen.getByTestId('sim-clock').getAttribute('data-severity')).toBe(severity);
    expect(screen.queryByTestId('sim-load-warning')).toBeNull();
    expect(getComputedStyle(screen.getByTestId('sim-clock-time')).color).toBe('rgb(79, 195, 247)');
    simLoad.sampleAtMs = performance.now();
    expect(within(await openTooltip()).getByText('Simulation performance')).toBeTruthy();
  });

  it('suppresses the tooltip and its polling in recording mode', () => {
    const oldUrl = location.href;
    try {
      history.replaceState(null, '', '?recording=1');
      const getLoad = vi.fn(() => sample());
      const viewer = { simTime: 0, get simLoad() { return getLoad(); } } as UISlotProps['viewer'];
      renderClock(viewer);
      getLoad.mockClear();
      const clock = screen.getByTestId('sim-clock');
      fireEvent.mouseOver(clock);
      act(() => { vi.advanceTimersByTime(500); });
      expect(clock.hasAttribute('title')).toBe(false);
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(getLoad).toHaveBeenCalledTimes(1);
    } finally {
      history.replaceState(null, '', oldUrl);
    }
  });
});

describe('simulation load formatting', () => {
  it('omits the adaptive quality line without a plugin or an active reduction', () => {
    const status = {
      available: true, enabled: true, trigger: null, cpuMsP95: null, budgetMs: 33, suspendedBy: null,
    };
    expect(formatAdaptiveQuality(undefined)).toBeUndefined();
    expect(formatAdaptiveQuality({ ...status, active: false, level: 2, levers: ['ao:off'] })).toBeUndefined();
    expect(formatAdaptiveQuality({ ...status, active: true, level: 0, levers: [] })).toBeUndefined();
  });

  it.each([[-1, 0], [0, 0], [0.98, 0.98], [1, 1], [1.25, 1]])(
    'clamps bar fraction %s to %s', (value, expected) => {
      expect(simLoadBarFraction(value)).toBe(expected);
    },
  );

  it('copies only primitive tooltip values and rejects unavailable samples', () => {
    const s = sample();
    const values = simLoadTipValues(s, s.sampleAtMs, false)!;
    expect(values).not.toBe(s);
    expect(values).not.toHaveProperty('active');
    s.realtimeFactor = 4;
    expect(values.realtimeFactor).toBe(1);
    expect(simLoadTipValues(s, s.sampleAtMs, true)).toBeNull();
    expect(simLoadTipValues(s, s.sampleAtMs + 1000, false)).toBeNull();
    expect(simLoadTipValues(s, s.sampleAtMs, false, true)).toBeNull();
    expect(simLoadTipValues(undefined, s.sampleAtMs, false)).toBeNull();
    s.active = false;
    expect(simLoadTipValues(s, s.sampleAtMs, false)).toBeNull();
  });

  it('rounds text separately from capped bar fractions and selects the warning sentence', () => {
    expect(formatSimLoadTipValues({ ...sample(), severity: 'critical', loopPace: 0.981, paceRatio: 0.981,
      realtimeFactor: 1.962, tickLoadPct: 125.6, lostSeconds: 1.26, simSec: 3.92, wallSec: 2.01 })).toEqual({
      warning: 'Simulation step takes most of its time budget (126 %).',
      paceFraction: 0.981, tickLoadFraction: 1, realtimeFactor: '2.0x', tickLoad: '126 %',
      stepBudget: '(2.0 ms of 16.7 ms)', loopPace: '0.98', lostTime: '1.3 s', simulatedVsWall: '3.9 s / 2.0 s',
    });
  });

  it.each([['ok', ACCENT], ['neutral', ACCENT], ['warn', WARN], ['critical', ERROR]] as const)(
    'renders standalone content with shared %s bar colours', (severity, color) => {
      render(<>
        <span data-testid="expected-colour" style={{ color }} />
        <SimLoadTooltipContent {...sample()} severity={severity} />
      </>);
      const expected = getComputedStyle(screen.getByTestId('expected-colour')).color;
      for (const bar of screen.getAllByRole('progressbar')) {
        expect(bar.getAttribute('data-severity')).toBe(severity);
        expect(getComputedStyle(bar.firstElementChild!).backgroundColor).toBe(expected);
      }
      if (severity === 'warn' || severity === 'critical') {
        expect(screen.getByText('Simulation performance is recovering.')).toBeTruthy();
      } else expect(screen.queryByText('Simulation performance is recovering.')).toBeNull();
    },
  );

  it('hides hidden, stale, missing and inactive samples, and uses theme severity colours', () => {
    const s = sample();
    expect(simLoadDisplay(s, s.sampleAtMs, true).visible).toBe(false);
    expect(simLoadDisplay(s, s.sampleAtMs + 1000, false).visible).toBe(false);
    expect(simLoadDisplay(undefined, s.sampleAtMs, false).visible).toBe(false);
    s.active = false;
    expect(simLoadDisplay(s, s.sampleAtMs, false).severity).toBe('neutral');
    expect(SIM_LOAD_COLORS).toEqual({ neutral: 'text.disabled', ok: 'success.main', warn: 'warning.main', critical: 'error.main' });
  });

  it('reuses display state across numerical changes and updates for severity, visibility or headline kind', () => {
    const s = sample();
    const first = simLoadDisplay(s, s.sampleAtMs, false);
    s.realtimeFactor = 3;
    s.tickLoadPct = 90;
    s.speed = 5;
    s.meanStepMs = 15;
    s.lostSeconds = 2;
    expect(simLoadDisplay(s, s.sampleAtMs, false, first)).toBe(first);
    s.severity = 'warn';
    const warning = simLoadDisplay(s, s.sampleAtMs, false, first);
    expect(warning).not.toBe(first);
    s.tickLoadPct = 99;
    expect(simLoadDisplay(s, s.sampleAtMs, false, warning)).toBe(warning);
    s.paceRatio = 0.9;
    const slow = simLoadDisplay(s, s.sampleAtMs, false, warning);
    expect(slow).not.toBe(warning);
    s.paceRatio = 0.8;
    expect(simLoadDisplay(s, s.sampleAtMs, false, slow)).toBe(slow);
    const hidden = simLoadDisplay(s, s.sampleAtMs, true, slow);
    expect(hidden).not.toBe(slow);
    expect(simLoadDisplay(undefined, s.sampleAtMs, false, hidden)).toBe(hidden);
  });

  // plan-2676 T4: a slow loop is judged by reached / requested; above x1 the sentence names both factors.
  it('bases slow-loop warnings on reached / requested rather than the selected simulation speed', () => {
    const s = { ...sample(), severity: 'warn' as const, loopPace: 1.8, paceRatio: 0.9, speed: 2, realtimeFactor: 1.8, tickLoadPct: 90 };
    expect(simLoadWarningSentence(s)).toBe('Simulation reaches 1.8x of the requested 2x.');
    expect(simLoadWarningSentence({ ...s, loopPace: 0.9, speed: 1, realtimeFactor: 0.9 })).toBe('Simulation runs slower than real time (0.9x).');
    s.paceRatio = 0.95;
    expect(simLoadWarningSentence(s)).toBe('Simulation step takes most of its time budget (90 %).');
    expect(simLoadWarningSentence({ ...s, severity: 'critical', tickLoadPct: 125.4 })).toBe('Simulation step takes most of its time budget (125 %).');
    expect(simLoadWarningSentence({ ...s, severity: 'ok', speed: 0.5, realtimeFactor: 0.5 })).toBe('');
    expect(simLoadWarningSentence({ ...s, severity: 'neutral' })).toBe('');
  });

  it('explains the existing recovery hold without reporting a current slowdown', () => {
    const s = { ...sample(), severity: 'warn' as const, tickLoadPct: 85 };
    expect(simLoadWarningSentence(s)).toBe('Simulation performance is recovering.');
    expect(simLoadDisplay(s, s.sampleAtMs, false).headlineKind).toBe('recovering');
  });
});
