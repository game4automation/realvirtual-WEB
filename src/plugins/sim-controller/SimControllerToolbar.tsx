// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SimControllerToolbar — the Play/Pause toggle + Reset action group. Registered
 * in the `toolbar-button-leading` slot, which the HMI renders as a floating
 * action group next to the workspace mode switcher (top-left of the viewport).
 *
 * Subscribes to `'simulation-pause-changed'` via `useSyncExternalStore`, so
 * UI updates fire only on idle↔paused transitions (or pause-reason add/
 * remove), not every render frame.
 */

import { useSyncExternalStore, useMemo, useRef, useState, useEffect, lazy, Suspense } from 'react';
import { PlayArrow, Pause, Replay, Speed, Schedule, WarningAmber } from '@mui/icons-material';
import { Box, Tooltip } from '@mui/material';
import type { UISlotProps } from '../../core/rv-ui-plugin';
import type { AdaptiveQualityPluginAPI } from '../../core/adaptive-quality-settings-store';
import { ActionSegment, ActionDivider } from '../../core/hmi/action-group';
import { SIM_CONTROLLER_PAUSE_REASON } from './index';
import { getDriveSpeedOverride, subscribeDriveSpeedOverride } from '../../core/engine/rv-speed-override';
import { formatSimClock } from './format-sim-time';
import { useKernelSnapshot } from '../../hooks/use-kernel-snapshot';
import { isRecordingMode } from '../../core/recording-mode';
import { simLoadDisplay, simLoadTipValues, speedReadout, SIM_LOAD_COLORS, type SimLoadTipValues, type SpeedReadout } from './sim-load-format';
import { isSimLoadFresh } from '../../core/engine/rv-sim-load-meter';
import { speedLiveControlled, SPEED_LIVE_WARNING } from './sim-commands';
import type { RunState } from '../../core/multiuser/rv-mu-protocol';

const SimLoadTooltipContent = lazy(() => import('./SimLoadTooltip').then(m => ({ default: m.SimLoadTooltipContent })));
const clockTitle = <span>Elapsed simulation time</span>;

/** Snapshot shape returned by `getPauseSnapshot`. Compared by reference so
 *  `useSyncExternalStore` re-renders only when the underlying state changes. */
interface PauseSnapshot {
  paused: boolean;
  reasons: readonly string[];
  /** Stable signature used as the version key for `getSnapshot`. */
  version: number;
}

/**
 * Play/Pause toggle segment — toggles the user pause reason and reflects the
 * ACTUAL sim state (paused by ANY reason). Exported so other toolbars (e.g. the
 * DES controller toolbar) reuse the exact same control + behaviour. Works for
 * both the continuous and the DES execution mode: pausing holds the whole fixed
 * loop, so `kernel.tick()` (continuous OR DES) is skipped uniformly.
 */
export function PlayPauseSegment({ viewer }: UISlotProps) {
  const { subscribe, getSnapshot } = useMemo(() => makeStore(viewer), [viewer]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const userPaused = snap.reasons.includes(SIM_CONTROLLER_PAUSE_REASON);
  // DES "Run finished" (end time reached) is not a pause, yet Play continues the run:
  // show Play and send paused:false so one click continues instead of pausing first.
  const rs = useKernelSnapshot(viewer).runState;
  const canContinue = !snap.paused && rs.runState === 'finished' && rs.reason === 'duration-reached';

  // Icon reflects the ACTUAL sim state (paused by ANY reason — user, planner
  // 'layout-edit', AR, …) so the toolbar shows "paused" whenever the sim is
  // held, e.g. on entering the Layout-Planner. (Size is normalized by ActionSegment.)
  const playPauseIcon = snap.paused || canContinue ? <PlayArrow /> : <Pause />;
  // Detailed tooltip surfaces *all* active pause reasons — replaces the inline
  // chip that used to render in the toolbar. Keeps the info discoverable on
  // hover without cluttering the main menu.
  const reasonsList = snap.paused && snap.reasons.length > 0
    ? ` — paused by: ${snap.reasons.join(', ')}`
    : '';
  const playPauseTitle = (snap.paused ? 'Play (Space)' : canContinue ? 'Play - continue run (Space)' : 'Pause (Space)') + reasonsList;

  // Subtle visual hint when paused by *something else* (not the user button):
  // the play/pause button picks up the warning colour so the user notices the
  // sim is being held by another plugin (Planner, AR, …) even when they did
  // not press Pause themselves.
  const pausedByOther = snap.paused && !userPaused;
  const playPauseColor = userPaused ? 'primary.main' : pausedByOther ? 'warning.main' : 'inherit';

  return (
    <ActionSegment
      title={playPauseTitle}
      // plan-499: a view of `sim.playPause` (Space and web_sim_play_pause are the
      // others); the explicit value keeps the toggle semantics of the old onClick.
      command={{ id: 'sim.playPause', args: () => ({ paused: canContinue ? false : !userPaused }), viewer }}
      color={playPauseColor}
      icon={playPauseIcon}
      buttonProps={{ 'data-testid': 'sim-controller-playpause' }}
    />
  );
}

/**
 * Reset segment — clears MUs + LogicSteps via `resetSimulation()` (which also
 * resets the active kernel executor, so it works in DES mode too). Exported for
 * reuse by the DES controller toolbar.
 */
export function ResetSegment({ viewer }: UISlotProps) {
  return (
    <ActionSegment
      title="Reset MUs and LogicSteps (Shift+R)"
      // plan-499: a view of `sim.reset` (Shift+R and web_sim_reset are the others).
      command={{ id: 'sim.reset', viewer }}
      icon={<Replay />}
      buttonProps={{ 'data-testid': 'sim-controller-reset' }}
    />
  );
}

/**
 * Elapsed-simulation-time display (DD:HH:MM:SS.s). Polls `viewer.simTime` (the
 * continuous fixed-step accumulator) so the planner shows the running sim clock
 * during Play — the continuous parallel to the DES toolbar clock. Holds while
 * paused, returns to 0 on Reset.
 *
 * Exported for the same reason as the segments above: the editor's test-run
 * toolbar shows the identical clock while a run is live.
 */
export function SimClockSegment({ viewer }: UISlotProps) {
  const [t, setT] = useState(0);
  const [load, setLoad] = useState(() => simLoadDisplay(undefined, 0, false));
  const loadRef = useRef(load);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [tipValues, setTipValues] = useState<SimLoadTipValues | null>(null);
  const recording = isRecordingMode();
  useEffect(() => {
    const id = setInterval(() => setT(viewer.simTime ?? 0), 200);
    return () => clearInterval(id);
  }, [viewer]);
  useEffect(() => {
    const poll = () => {
      const next = simLoadDisplay(viewer.simLoad, performance.now(),
        typeof document !== 'undefined' && document.hidden, loadRef.current);
      if (next !== loadRef.current) {
        loadRef.current = next;
        setLoad(next);
      }
    };
    poll();
    const id = setInterval(poll, 500);
    return () => clearInterval(id);
  }, [viewer]);
  useEffect(() => {
    if (!tooltipOpen || recording) return;
    let readTime: (() => string | null) | undefined;
    // Keep load details synchronous. Only a subsequent open-tooltip poll can start timing.
    if (viewer.loop) void import('./render-time').then(m => {
      readTime = () => m.readRenderTime(viewer.loop);
    }, () => { /* Load details still work without timing. */ });
    const poll = () => {
      const quality = viewer.getPlugin?.<AdaptiveQualityPluginAPI>('adaptive-quality')?.status();
      const tip = simLoadTipValues(viewer.simLoad, performance.now(), document.hidden, viewer.isSimulationPaused, quality);
      if (tip) tip.renderTime = readTime?.();
      setTipValues(tip);
    };
    poll();
    const id = setInterval(poll, 500);
    return () => clearInterval(id);
  }, [viewer, tooltipOpen, recording]);
  const hasWarning = load.visible && (load.severity === 'warn' || load.severity === 'critical');
  return (
    <Tooltip
      title={tipValues
        ? <Suspense fallback={clockTitle}><SimLoadTooltipContent {...tipValues} /></Suspense>
        : clockTitle}
      open={tooltipOpen && !recording}
      onOpen={() => { if (!isRecordingMode()) setTooltipOpen(true); }}
      onClose={() => setTooltipOpen(false)}
      disableHoverListener={recording}
      disableFocusListener={recording}
      disableTouchListener={recording}
      describeChild
    >
      <Box
        sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, px: 0.75, height: '100%', whiteSpace: 'nowrap' }}
        data-testid="sim-clock"
        data-severity={load.severity}
        aria-label="Elapsed simulation time"
      >
        <Schedule sx={{ fontSize: 18, color: 'text.secondary' }} />
        <Box component="span" data-testid="sim-clock-time" sx={{ fontFamily: 'ui-monospace, monospace', fontSize: 11, fontWeight: 600, color: hasWarning ? SIM_LOAD_COLORS[load.severity] : '#4fc3f7', letterSpacing: 0.3 }}>
          {formatSimClock(t)}
        </Box>
        {hasWarning && (
          <WarningAmber
            data-testid="sim-load-warning"
            data-severity={load.severity}
            aria-label={load.headlineKind === 'load' ? 'Simulation step takes most of its time budget'
              : load.headlineKind === 'recovering' ? 'Simulation performance is recovering'
              : 'Simulation running slower than real time'}
            role="img"
            aria-hidden={false}
            sx={{ fontSize: 14, color: SIM_LOAD_COLORS[load.severity] }}
          />
        )}
      </Box>
    </Tooltip>
  );
}

export function SimControllerToolbar({ viewer }: UISlotProps) {
  // Segmented action group (shared design): full-height rectangular segments
  // split by a divider. The pill wrapper is provided by the host (TopBar).
  return (
    <>
      <PlayPauseSegment viewer={viewer} />
      <ActionDivider />
      <ResetSegment viewer={viewer} />
      <ActionDivider />
      <SpeedSelector viewer={viewer} />
      <ActionDivider />
      <SimClockSegment viewer={viewer} />
    </>
  );
}

// ── Simulation-speed selector ───────────────────────────────────────────────
// One master factor for the continuous simulation (1 = normal). Since plan-2676 it is a
// time scale of the loop: more fixed steps per frame, never longer ones (see
// rv-speed-override.ts). The segment shows requested → reached; the levels, the
// live note and the DES warning are the lazy SpeedMenu. Sits next to Reset.

const SpeedMenu = lazy(() => import('./SpeedMenu').then(m => ({ default: m.SpeedMenu })));

interface SpeedView { readonly readout: SpeedReadout; readonly live: boolean }

/**
 * plan-2676 F4 / D8: requested → reached of this viewer's loop (a follower shows the leader's
 * run state, its own loop is not the source) and whether a real controller drives the model (T1).
 * Polled with the load meter's cadence; identity kept while nothing visible changes.
 */
function readSpeedView(viewer: UISlotProps['viewer'] | undefined, own: number, lead: RunState | null): SpeedView {
  if (lead) return { readout: speedReadout(lead.speed, lead.reachedSpeed ?? null), live: false };
  const load = viewer?.simLoad;
  const fresh = !!load && !viewer!.isSimulationPaused && !(typeof document !== 'undefined' && document.hidden)
    && isSimLoadFresh(load, performance.now());
  return { readout: fresh ? speedReadout(own, load!.loopPace, load!.paceRatio) : speedReadout(own, null), live: speedLiveControlled(viewer) };
}

function useSpeedView(viewer: UISlotProps['viewer'] | undefined, own: number): SpeedView {
  const leader = useRef<RunState | null>(null);
  const [view, setView] = useState(() => readSpeedView(viewer, own, null));
  useEffect(() => {
    const poll = () => setView((prev) => {
      const next = readSpeedView(viewer, own, leader.current);
      return next.readout.label === prev.readout.label && next.readout.slow === prev.readout.slow && next.live === prev.live ? prev : next;
    });
    poll();
    const id = setInterval(poll, 500);
    const off = viewer?.on?.('multiuser-changed', (s) => { leader.current = s.leaderRunState ?? null; poll(); });
    return () => { clearInterval(id); off?.(); };
  }, [viewer, own]);
  return view;
}

/** Exported for reuse by the editor's test-run toolbar (same override store). */
export function SpeedSelector({ viewer }: { viewer?: UISlotProps['viewer'] } = {}) {
  const factor = useSyncExternalStore(subscribeDriveSpeedOverride, getDriveSpeedOverride, getDriveSpeedOverride);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // The menu module loads on the first click and stays mounted (its DES warning outlives the menu).
  const [menu, setMenu] = useState(false);
  const segRef = useRef<HTMLElement | null>(null);
  const { readout, live } = useSpeedView(viewer, factor);
  return (
    <>
      <ActionSegment
        title={`Simulation speed — ${readout.requested}× requested${readout.reached === null ? '' : `, ${readout.reached.toFixed(1)}× reached`}. Runs more fixed steps per frame (1× = real time)`}
        icon={<Speed />}
        label={readout.label}
        {...(readout.slow ? { color: SIM_LOAD_COLORS.warn } : {})}
        // plan-499: the segment is the (interactive) view of `sim.speedOverride`:
        // a click opens the menu, a menu item dispatches; the choreography and
        // the afterglow of web_drive_speed_override land on this segment.
        command={{ id: 'sim.speedOverride', args: () => ({ factor }), invoke: () => { setMenu(true); setAnchor(segRef.current); }, ...(viewer ? { viewer } : {}) }}
        buttonProps={{ 'data-testid': 'sim-speed-selector', 'data-requested': readout.requested,
          'data-reached': readout.reached ?? '', 'data-slow': readout.slow, ref: segRef }}
      />
      {live && readout.requested !== 1 && (
        <Tooltip title={SPEED_LIVE_WARNING}>
          <Box
            component="span"
            data-testid="sim-speed-live-warning"
            role="img"
            aria-label={SPEED_LIVE_WARNING}
            sx={{ display: 'inline-flex', alignItems: 'center', px: 0.5, height: '100%' }}
          >
            <WarningAmber sx={{ fontSize: 16, color: SIM_LOAD_COLORS.warn }} />
          </Box>
        </Tooltip>
      )}
      {menu && (
        <Suspense fallback={null}>
          <SpeedMenu viewer={viewer} factor={factor} live={live} anchor={anchor} onClose={() => setAnchor(null)} />
        </Suspense>
      )}
    </>
  );
}

// ── Per-viewer pause-state store ───────────────────────────────────────────
//
// We attach a single subscribe/getSnapshot pair per viewer instance so
// multiple toolbar consumers share the same memoised snapshot.

interface PauseStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => PauseSnapshot;
}

const _storeCache = new WeakMap<object, PauseStore>();

function makeStore(viewer: UISlotProps['viewer']): PauseStore {
  const cached = _storeCache.get(viewer);
  if (cached) return cached;

  let version = 0;
  let snapshot: PauseSnapshot = {
    paused: viewer.isSimulationPaused,
    reasons: [...viewer.simulationPauseReasons],
    version,
  };
  const listeners = new Set<() => void>();

  const refresh = (): void => {
    version++;
    snapshot = {
      paused: viewer.isSimulationPaused,
      reasons: [...viewer.simulationPauseReasons],
      version,
    };
    for (const l of listeners) l();
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    const off = viewer.on('simulation-pause-changed', refresh as (data: unknown) => void);
    return () => {
      listeners.delete(listener);
      off();
    };
  };

  const getSnapshot = (): PauseSnapshot => snapshot;

  const store: PauseStore = { subscribe, getSnapshot };
  _storeCache.set(viewer, store);
  return store;
}
