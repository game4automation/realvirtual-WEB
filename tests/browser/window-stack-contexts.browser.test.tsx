// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 — Codex re-check N1: Escape closes what actually PAINTS on top,
 * across stacking contexts, in real Chromium (contract ui-surfaces W8).
 *
 * The real `HMIShell` is a stacking context (`position: fixed`, z 1000). Inside
 * it sit a mobile floating window (local z 10100, portalled to
 * `#rv-floating-panel-root`) and the real Projects dashboard (local z 10500).
 * The real Sound segment's volume popover is an MUI Popper portalled to
 * `document.body` at z 10000 — numerically BELOW both, yet it paints above the
 * whole shell. The browser's own hit test (`elementFromPoint`) shows what is on
 * top; the window stack must close exactly that first.
 *
 * The shell's OWN dashboard host and dialog hosts are hidden through the
 * `mode:viewer` context (the host boots a whole project store); the dashboard
 * is mounted as a child of the shell instead, portalled to the same root the
 * host renders into.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { PerspectiveCamera, Scene } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { SoundSystemPlugin } from '../../src/plugins/sound-system-plugin';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { setSoundEnabled, setSoundVolume } from '../../src/core/hmi/sound-settings-store';
import { SoundSegment } from '../../src/core/hmi/SoundSegmentControls';
import { DROPDOWN_Z_INDEX } from '../../src/core/hmi/action-group';
import { HMIShell } from '../../src/core/hmi/HMIShell';
import { FloatingPanel } from '../../src/core/hmi/FloatingPanel';
import { ProjectsDashboard } from '../../src/core/hmi/projects/ProjectsDashboard';
import {
  getProjectsDashboardSnapshot, openProjectsDashboard, resetProjectsDashboardForTests,
} from '../../src/core/hmi/projects/projects-dashboard-store';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { activateContext, deactivateContext } from '../../src/core/hmi/ui-context-store';
import { _resetWindowStack, topEntry } from '../../src/core/hmi/window-stack';
import { FLOATING_BAND_MOBILE, HMI_SHELL_ZINDEX, PROJECTS_DASHBOARD_ZINDEX } from '../../src/core/hmi/layout-constants';
import { registerCoreWindows } from '../../src/core/hmi/core-window-openers';
import { preloadWindowCommandsForTests } from '../helpers/window-commands';

vi.mock('../../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => true,
}));

const plugins: SoundSystemPlugin[] = [];

/** The Sound test's minimal viewer, plus the left-panel manager the viewport insets read. */
function makeViewer(): { viewer: RVViewer; plugin: SoundSystemPlugin } {
  const plugin = new SoundSystemPlugin(); plugins.push(plugin);
  const viewer = {
    scene: new Scene(), registry: new NodeRegistry(), signalStore: new SignalStore(),
    signalReapply: new SignalReapplyRegistry(), simTime: 0, camera: new PerspectiveCamera(), renderer: {},
    isSimulationPaused: false, on: () => () => {}, leftPanelManager: new LeftPanelManager(),
    getPlugin: (id: string) => (id === plugin.id ? plugin : undefined),
  } as unknown as RVViewer;
  plugin.init(viewer);
  return { viewer, plugin };
}

const popover = () => document.querySelector('[data-testid=sound-popover]') as HTMLElement | null;
const windowEl = () => screen.getByRole('dialog', { name: 'Window' });
/**
 * The real dashboard's region. Looked up by its attributes, not by role + name:
 * a closed dashboard is `display: none` (hidden, not unmounted), and a hidden
 * element has no accessible name (accname 2A) even with `hidden: true` — the
 * fix-round-2 run failed exactly there.
 */
const dashboardEl = () => {
  const el = document.querySelector<HTMLElement>('[role="region"][aria-label="Projects"]');
  expect(el, 'the real ProjectsDashboard is mounted').not.toBeNull();
  return el!;
};
const center = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const contains = (r: DOMRect, p: { x: number; y: number }) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
/**
 * A point inside the window that the popover does NOT cover: the window's
 * centre can lie under the popover (it opens over the window body), and there
 * the browser rightly shows the popover, not the dashboard.
 */
const windowPointBesidePopover = () => {
  const r = windowEl().getBoundingClientRect();
  const avoid = popover()?.getBoundingClientRect();
  const candidates = [
    { x: r.left + 12, y: r.top + 12 }, { x: r.right - 12, y: r.top + 12 },
    center(r), { x: r.left + 12, y: r.bottom - 12 }, { x: r.right - 12, y: r.bottom - 12 },
  ];
  const p = candidates.find((c) => contains(r, c) && !(avoid && contains(avoid, c)));
  expect(p, 'a window point outside the popover').toBeDefined();
  return p!;
};
const topAt = (p: { x: number; y: number }) => document.elementFromPoint(p.x, p.y);
const escape = () => fireEvent.keyDown(document.body, { key: 'Escape' });

/** The HMI shell's own box: the parent of its floating-panel portal root. */
const shellEl = () => document.getElementById('rv-floating-panel-root')!.parentElement as HTMLElement;

// The dashboard's Escape entry dispatches `ui.panel.close {panelId:'projects'}` (plan-2578 P4): the real
// core openers are registered on the stand-in viewer (as the editor plugin does), the commands loaded ahead.
const releaseWindows: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });

function mount(onWindowClose: () => void) {
  const { viewer, plugin } = makeViewer();
  releaseWindows.push(registerCoreWindows(viewer, { subscribe: () => () => {}, getSnapshot: () => ({}) } as never));
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <HMIShell>
          <FloatingPanel open title="Window" panelId="stack-contexts-window" role="dialog" aria-label="Window"
            anchorToClick={false} persistGeometry={false} collapsible={false}
            defaultPosition={{ x: 8, y: 40 }} defaultWidth={320} defaultHeight={420} onClose={onWindowClose}>
            <div style={{ height: 360 }}>window body</div>
          </FloatingPanel>
          <ProjectsDashboard title="Projects"><div>cards</div></ProjectsDashboard>
          {/* Where TopBar puts the view cluster: a fixed box inside the shell. */}
          <div data-testid="sound-host" style={{ position: 'fixed', left: 120, top: 380, height: 32, display: 'flex', zIndex: 1200 }}>
            <SoundSegment plugin={plugin} />
          </div>
        </HMIShell>
      </RVViewerProvider>
    </ThemeProvider>,
  );
}

/** Open the volume popover over the window body (right-click on the Sound button). */
function openPopover() {
  fireEvent.contextMenu(screen.getByTestId('sound-toggle'));
  expect(popover()).not.toBeNull();
}

beforeEach(() => {
  _resetWindowStack();
  resetProjectsDashboardForTests();
  activateContext('mode:viewer');
  setSoundEnabled(false); setSoundVolume(0.8);
  commandRegistry.attachViewer(undefined);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  for (const release of releaseWindows.splice(0)) release();
  _resetWindowStack();
  resetProjectsDashboardForTests();
  deactivateContext('mode:viewer');
  for (const p of plugins.splice(0)) p.dispose();
  setSoundEnabled(false); setSoundVolume(0.8);
  localStorage.clear();
});

describe('Escape follows the effective paint order across stacking contexts (W8, Codex re-check N1)', () => {
  it('the precondition: the popover has the LOWER z number, but sits in the body, the others in the shell', () => {
    mount(vi.fn());
    openPopover();
    act(() => { openProjectsDashboard(); });
    const shell = shellEl();
    // The window and the (open, really rendered) dashboard paint inside the shell's stacking context …
    expect(Number(getComputedStyle(shell).zIndex)).toBe(HMI_SHELL_ZINDEX);
    expect(shell.contains(windowEl())).toBe(true);
    expect(shell.contains(dashboardEl())).toBe(true);
    expect(getComputedStyle(dashboardEl()).display).not.toBe('none');
    expect(Number(getComputedStyle(dashboardEl()).zIndex)).toBe(PROJECTS_DASHBOARD_ZINDEX);
    expect(PROJECTS_DASHBOARD_ZINDEX).toBeGreaterThan(DROPDOWN_Z_INDEX);
    // … the popover is portalled to the body, outside it.
    const popper = popover()!.closest('.MuiPopper-root') as HTMLElement;
    expect(shell.contains(popper)).toBe(false);
    expect(Number(getComputedStyle(popper).zIndex)).toBe(DROPDOWN_Z_INDEX);
    expect(Number(getComputedStyle(windowEl()).zIndex)).toBeGreaterThanOrEqual(FLOATING_BAND_MOBILE.min);
    expect(DROPDOWN_Z_INDEX).toBeLessThan(FLOATING_BAND_MOBILE.min);
  });

  it('popover over a mobile floating window: the popover paints on top and closes first', () => {
    const onWindowClose = vi.fn();
    mount(onWindowClose);
    openPopover();
    const p = center(popover()!.getBoundingClientRect());
    // The two really overlap, and the browser shows the popover there.
    expect(contains(windowEl().getBoundingClientRect(), p)).toBe(true);
    expect(popover()!.contains(topAt(p))).toBe(true);
    expect(topEntry()?.id).toBe('sound-volume');

    escape();
    expect(popover()).toBeNull();
    expect(onWindowClose).not.toHaveBeenCalled();
    escape();
    expect(onWindowClose).toHaveBeenCalledOnce();
  });

  it('popover, mobile window and the Projects dashboard: popover, then dashboard, then window — as painted', () => {
    const onWindowClose = vi.fn();
    mount(onWindowClose);
    openPopover();
    // Before the dashboard opens, the browser shows the window at a point the popover leaves free.
    const w = windowPointBesidePopover();
    expect(windowEl().contains(topAt(w))).toBe(true);
    act(() => { openProjectsDashboard(); });
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    expect(Number(getComputedStyle(dashboardEl()).zIndex)).toBe(PROJECTS_DASHBOARD_ZINDEX);

    // What the browser paints: the popover above the dashboard, the dashboard above the window.
    const p = center(popover()!.getBoundingClientRect());
    expect(contains(dashboardEl().getBoundingClientRect(), p)).toBe(true);
    expect(popover()!.contains(topAt(p))).toBe(true);
    // The same window point now shows the dashboard: it covers the window.
    expect(contains(windowEl().getBoundingClientRect(), w)).toBe(true);
    expect(contains(dashboardEl().getBoundingClientRect(), w)).toBe(true);
    expect(dashboardEl().contains(topAt(w))).toBe(true);

    // Escape closes in exactly that order.
    escape();
    expect(popover()).toBeNull();
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    expect(onWindowClose).not.toHaveBeenCalled();

    escape();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(onWindowClose).not.toHaveBeenCalled();

    escape();
    expect(onWindowClose).toHaveBeenCalledOnce();
  });
});
