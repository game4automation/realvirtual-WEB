// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.2b (R2-4) — Annotations and Measurement stay DOCKED: they keep
 * their left-panel-manager slot (inset, mutual exclusion), their mobile
 * behaviour, and the measurement tool still switches off when the panel closes.
 * Phase 2 only replaced their own header and X by the shared WindowHeader (X
 * "Close", W12); docked windows never close on Escape (W8).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { AnnotationPanel } from '../src/core/hmi/AnnotationPanel';
import { MeasurementPanel } from '../src/core/hmi/MeasurementPanel';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { ANNOTATION_PANEL_WIDTH, LEFT_PANEL_LEFT, LEFT_PANEL_ZINDEX } from '../src/core/hmi/layout-constants';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack, stackEntries } from '../src/core/hmi/window-stack';
import type { RVViewer } from '../src/core/rv-viewer';
import annotationPanelSource from '../src/core/hmi/AnnotationPanel.tsx?raw';
import measurementPanelSource from '../src/core/hmi/MeasurementPanel.tsx?raw';
import { registerDockedWindow } from '../src/core/hmi/register-window';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const layout = vi.hoisted(() => ({ mobile: false }));
vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));

function setup() {
  const lpm = new LeftPanelManager();
  const measurements = { measurementMode: true, removeMeasurement: vi.fn(), focusMeasurement: vi.fn(),
    updateMeasurement: vi.fn(), removeAll: vi.fn() };
  const annotations = { openEditModal: vi.fn(), removeAnnotation: vi.fn(), focusAnnotation: vi.fn() };
  const viewer = {
    leftPanelManager: lpm,
    getPlugin: (id: string) => (id === 'measurements' ? measurements : id === 'annotations' ? annotations : undefined),
    markRenderDirty: vi.fn(),
  } as unknown as RVViewer;
  // Their X is `ui.panel.close` (plan-2578 P4): the openers as the editor and
  // measurement plugins register them (slot closed; measurement tool off).
  windowReleases.push(
    registerDockedWindow(lpm, 'annotations', { title: 'Annotations', open: () => { lpm.open('annotations', ANNOTATION_PANEL_WIDTH); } }),
    registerDockedWindow(lpm, 'measurements', {
      title: 'Measurements', open: () => { lpm.open('measurements', 280); },
      close: () => { lpm.close('measurements'); measurements.measurementMode = false; },
    }),
  );
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <AnnotationPanel />
        <MeasurementPanel />
      </RVViewerProvider>
    </ThemeProvider>,
  );
  return { lpm, measurements };
}

const windowReleases: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });
beforeEach(() => { layout.mobile = false; _resetWindowStack(); });
afterEach(() => {
  cleanup(); _resetWindowStack(); localStorage.removeItem('rv-left-panel-active');
  for (const release of windowReleases.splice(0)) release();
});

describe('docked Annotations / Measurement (plan-2578 R2-4)', () => {
  it('Annotations: docked in its slot with the shared header and one X "Close"', () => {
    const { lpm } = setup();
    act(() => { lpm.open('annotations', ANNOTATION_PANEL_WIDTH); });
    const title = screen.getByText('Annotations (0)');
    const paper = title.closest('[data-ui-panel]') as HTMLElement;
    const style = getComputedStyle(paper);
    expect(style.position).toBe('fixed');
    expect(style.left).toBe(`${LEFT_PANEL_LEFT}px`);
    expect(style.width).toBe(`${ANNOTATION_PANEL_WIDTH}px`);
    expect(Number(style.zIndex)).toBe(LEFT_PANEL_ZINDEX);
    expect(paper.querySelector('[data-window-header]')).toBeTruthy();
    expect(lpm.getSnapshot().activePanelWidth).toBe(ANNOTATION_PANEL_WIDTH);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(lpm.getSnapshot().activePanel).toBeNull();
  });

  it('Measurement: the X closes the slot AND switches the measurement tool off', () => {
    const { lpm, measurements } = setup();
    act(() => { lpm.open('measurements', 280); });
    expect(screen.getByText('Measurements (0)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(lpm.getSnapshot().activePanel).toBeNull();
    expect(measurements.measurementMode).toBe(false);
  });

  it('the two exclude each other through the left-panel manager', () => {
    const { lpm } = setup();
    act(() => { lpm.open('annotations', ANNOTATION_PANEL_WIDTH); });
    expect(screen.getByText('Annotations (0)')).toBeTruthy();
    act(() => { lpm.open('measurements', 280); });
    expect(screen.queryByText('Annotations (0)')).toBeNull();
    expect(screen.getByText('Measurements (0)')).toBeTruthy();
  });

  it('docked windows take no window-stack entry and never close on Escape (W8)', () => {
    const { lpm } = setup();
    act(() => { lpm.open('annotations', ANNOTATION_PANEL_WIDTH); });
    expect(stackEntries()).toEqual([]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(lpm.getSnapshot().activePanel).toBe('annotations');
  });

  it('mobile visibility unchanged: Measurement hides (labels on the model), Annotations stays', () => {
    layout.mobile = true;
    const { lpm } = setup();
    act(() => { lpm.open('measurements', 280); });
    expect(screen.queryByText('Measurements (0)')).toBeNull();
    act(() => { lpm.open('annotations', ANNOTATION_PANEL_WIDTH); });
    expect(screen.getByText('Annotations (0)')).toBeTruthy();
  });

  it('neither builds its own header or X any more (WindowHeader only)', () => {
    for (const src of [annotationPanelSource, measurementPanelSource]) {
      expect(src).toContain('<WindowHeader');
      expect(src).not.toMatch(/<Close\b/);
    }
  });
});
