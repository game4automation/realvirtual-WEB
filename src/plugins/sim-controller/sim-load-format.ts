// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { AdaptiveQualityStatus } from '../../core/adaptive-quality-settings-store';
import { isSimLoadFresh, LOAD_WARN, PACE_WARN, type SimLoadSnapshot, type SimLoadSeverity } from '../../core/engine/rv-sim-load-meter';

type SimLoadHeadlineKind = 'pace' | 'load' | 'recovering' | null;

/** Primitive values copied from the meter's reused snapshot for an open tooltip. */
export type SimLoadTipValues = Pick<SimLoadSnapshot, 'severity' | 'loopPace' | 'realtimeFactor' | 'speed' | 'paceRatio'
  | 'tickLoadPct' | 'meanStepMs' | 'fixedStepMs' | 'lostSeconds' | 'simSec' | 'wallSec' | 'renderBound' | 'renderHint'>
  & { renderTime?: string | null; adaptiveQuality?: string };

const LEVER_LABELS: Record<string, string> = {
  'reflection:off': 'reflection off', 'ao:off': 'AO off', 'fps:15': '15 fps cap',
};

export function formatAdaptiveQuality(status?: AdaptiveQualityStatus): string | undefined {
  if (!status?.active || status.level <= 0) return;
  const labels = status.levers.map(id => LEVER_LABELS[id] ?? id).join(', ');
  return `Adaptive quality: level ${status.level}${labels ? ` (${labels})` : ''}`;
}

export interface SimLoadDisplay {
  visible: boolean;
  severity: SimLoadSeverity;
  headlineKind: SimLoadHeadlineKind;
}

export const SIM_LOAD_COLORS: Record<SimLoadSeverity, string> = {
  neutral: 'text.disabled', ok: 'success.main', warn: 'warning.main', critical: 'error.main',
};

function headlineKind(sample: SimLoadTipValues): SimLoadHeadlineKind {
  if (sample.severity !== 'warn' && sample.severity !== 'critical') return null;
  // plan-2676 T4: health is reached / requested, not the raw pace.
  if (sample.paceRatio < PACE_WARN) return 'pace';
  if (sample.tickLoadPct > LOAD_WARN) return 'load';
  // The meter holds severity during recovery, even when the current values are healthy.
  return 'recovering';
}

/** Explain the current warning using loop pace, independently of the selected speed. */
export function simLoadWarningSentence(sample: SimLoadTipValues): string {
  if (sample.renderHint) return sample.renderHint;
  switch (headlineKind(sample)) {
    case 'pace': return sample.speed === 1
      ? `Simulation runs slower than real time (${sample.realtimeFactor.toFixed(1)}x).`
      : `Simulation reaches ${sample.realtimeFactor.toFixed(1)}x of the requested ${sample.speed}x.`;
    case 'load': return `Simulation step takes most of its time budget (${Math.round(sample.tickLoadPct)} %).`;
    case 'recovering': return 'Simulation performance is recovering.';
    default: return '';
  }
}

/** Never retain the mutable meter snapshot in React state. */
export function simLoadTipValues(sample: SimLoadSnapshot | undefined, nowMs: number,
  hidden: boolean, paused = false, quality?: AdaptiveQualityStatus): SimLoadTipValues | null {
  if (!sample || hidden || paused || !isSimLoadFresh(sample, nowMs)) return null;
  const { severity, loopPace, realtimeFactor, speed, paceRatio, tickLoadPct, meanStepMs, fixedStepMs,
    lostSeconds, simSec, wallSec, renderBound, renderHint } = sample;
  return { severity, loopPace, realtimeFactor, speed, paceRatio, tickLoadPct, meanStepMs, fixedStepMs,
    lostSeconds, simSec, wallSec, renderBound, renderHint, adaptiveQuality: formatAdaptiveQuality(quality) };
}

/** Bars show available pace / budget; their text retains the uncapped measurement. */
export function simLoadBarFraction(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function formatSimLoadTipValues(values: SimLoadTipValues) {
  return {
    warning: simLoadWarningSentence(values),
    paceFraction: simLoadBarFraction(values.paceRatio),
    tickLoadFraction: simLoadBarFraction(values.tickLoadPct / 100),
    realtimeFactor: `${values.realtimeFactor.toFixed(1)}x`,
    tickLoad: `${Math.round(values.tickLoadPct)} %`,
    stepBudget: `(${values.meanStepMs.toFixed(1)} ms of ${values.fixedStepMs.toFixed(1)} ms)`,
    loopPace: values.loopPace.toFixed(2),
    lostTime: `${values.lostSeconds.toFixed(1)} s`,
    simulatedVsWall: `${values.simSec.toFixed(1)} s / ${values.wallSec.toFixed(1)} s`,
  };
}

/** plan-2676 F4: what the toolbar speed segment shows. */
export interface SpeedReadout {
  /** The requested factor (on a follower: the leader's). */
  readonly requested: number;
  /** The reached factor of a fresh measurement, else null. */
  readonly reached: number | null;
  /** Reached below PACE_WARN of the request (T4: health = reached / requested). */
  readonly slow: boolean;
  readonly label: string;
}

/** `4×`, or `requested → reached` (`20× → 7.3×`) when a measurement exists and the request is not x1 or not met. */
export function speedReadout(requested: number, reached: number | null,
  ratio = reached !== null && requested > 0 ? reached / requested : 1): SpeedReadout {
  const slow = reached !== null && ratio < PACE_WARN;
  return { requested, reached, slow,
    label: reached !== null && (requested !== 1 || slow) ? `${requested}× → ${reached.toFixed(1)}×` : `${requested}×` };
}

/** Preserve identity unless a displayed value changes, to avoid redundant React updates. */
export function simLoadDisplay(sample: SimLoadSnapshot | undefined, nowMs: number,
  hidden: boolean, previous?: SimLoadDisplay): SimLoadDisplay {
  const visible = !!sample && !hidden && isSimLoadFresh(sample, nowMs);
  const severity = visible ? sample.severity : 'neutral';
  const kind = visible ? headlineKind(sample) : null;
  if (previous && previous.visible === visible && previous.severity === severity
    && previous.headlineKind === kind) return previous;
  return { visible, severity, headlineKind: kind };
}
