// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2676 9.5 (F4, T1, T2, D8): the toolbar speed selector.
 *  - the lazy menu offers exactly the levels x0.25 ... x20 (no x25/x50/x100 any more);
 *  - the segment label is `requested → reached` from the loop's load meter;
 *  - the live warning icon shows while a real controller drives the model and the factor is not 1;
 *  - a follower shows the leader's requested → reached (its own factor is not the source);
 *  - the old PLC hint (plan-2504 Phase 0) is gone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RVViewer } from '../../src/core/rv-viewer';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { SimControllerToolbar } from '../../src/plugins/sim-controller/SimControllerToolbar';
import { setDriveSpeedOverride } from '../../src/core/engine/rv-speed-override';
import { SPEED_STEPS } from '../../src/plugins/sim-controller/SpeedMenu';
import { ensureSimCommandsRegistered, SPEED_LIVE_WARNING } from '../../src/plugins/sim-controller/sim-commands';

type Handler = (data: unknown) => void;

function makeViewer(opts: { pace?: number; ratio?: number; live?: boolean } = {}) {
  const handlers = new Map<string, Set<Handler>>();
  const viewer = {
    isSimulationPaused: false,
    simulationPauseReasons: [],
    simTime: 0,
    // Always a fresh sample (the meter stamps every loop block).
    get simLoad() {
      return opts.pace === undefined ? undefined : {
        active: true, sampleAtMs: performance.now(), loopPace: opts.pace, paceRatio: opts.ratio ?? 1,
        speed: 1, realtimeFactor: opts.pace, severity: 'ok', tickLoadPct: 10, meanStepMs: 1, fixedStepMs: 16.7,
        lostSeconds: 0, simSec: 1, wallSec: 1, requestedSec: 1,
      };
    },
    connectionMode: { state: { mode: opts.live ? 'PLC' : 'Simulation', takeover: !!opts.live, held: false, interfaceConnected: !!opts.live } },
    on: (event: string, cb: Handler) => {
      let set = handlers.get(event);
      if (!set) { set = new Set(); handlers.set(event, set); }
      set.add(cb);
      return () => { set!.delete(cb); };
    },
  };
  const emit = (event: string, data: unknown) => { for (const cb of handlers.get(event) ?? []) cb(data); };
  return { viewer: viewer as unknown as RVViewer, emit };
}

const selector = () => document.querySelector('[data-testid="sim-speed-selector"]') as HTMLElement;
const liveIcon = () => document.querySelector('[data-testid="sim-speed-live-warning"]');
const mount = (viewer: RVViewer) => render(<RVViewerProvider value={viewer}><SimControllerToolbar viewer={viewer} /></RVViewerProvider>);

beforeEach(() => { setDriveSpeedOverride(1); ensureSimCommandsRegistered(); });
afterEach(() => { cleanup(); setDriveSpeedOverride(1); });

describe('sim speed selector (plan-2676 F4)', () => {
  it('the menu loads on the first click and offers the levels x0.25 ... x20', async () => {
    expect(SPEED_STEPS).toEqual([0.25, 0.5, 1, 2, 5, 10, 20]);
    mount(makeViewer().viewer);
    fireEvent.click(selector());
    for (const step of SPEED_STEPS) expect(await screen.findByTestId(`sim-speed-step-${step}`)).toBeTruthy();
    expect(document.querySelector('[data-testid="sim-speed-step-100"]')).toBeNull();
    expect(document.querySelector('[data-testid="sim-speed-plc-hint"]')).toBeNull();
  });

  it('label: requested → reached, amber when the request is not met', () => {
    setDriveSpeedOverride(4);
    mount(makeViewer({ pace: 3.98, ratio: 0.995 }).viewer);
    expect(selector().textContent).toContain('4× → 4.0×');
    expect(selector().getAttribute('data-slow')).toBe('false');
    cleanup();
    setDriveSpeedOverride(20);
    mount(makeViewer({ pace: 7.3, ratio: 0.365 }).viewer);
    expect(selector().textContent).toContain('20× → 7.3×');
    expect(selector().getAttribute('data-slow')).toBe('true');
  });

  it('x1 without a measurement shows only the factor', () => {
    mount(makeViewer().viewer);
    expect(selector().textContent).toContain('1×');
    expect(selector().textContent).not.toContain('→');
  });

  it('live warning: shown with a real controller above or below x1, hidden at x1', () => {
    mount(makeViewer({ live: true }).viewer);
    expect(liveIcon()).toBeNull();
    act(() => { setDriveSpeedOverride(4); });
    expect(liveIcon()?.getAttribute('aria-label')).toBe(SPEED_LIVE_WARNING);
    cleanup();
    mount(makeViewer({ live: false }).viewer);
    expect(liveIcon()).toBeNull();
  });

  it('follower: shows the leader\'s requested → reached, never its own factor', () => {
    const { viewer, emit } = makeViewer();
    mount(viewer);
    act(() => { emit('multiuser-changed', { leaderRunState: { running: true, paused: false, speed: 10, resetCount: 0, reachedSpeed: 9.1 } }); });
    expect(selector().textContent).toContain('10× → 9.1×');
    expect(selector().getAttribute('data-requested')).toBe('10');
  });
});
