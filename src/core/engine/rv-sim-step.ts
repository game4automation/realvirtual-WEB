// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sim-step — the model's fixed simulation step (plan-2330): the one reader of
 * the MAIN model root's `SceneSettings.fixedTimeStepHz` for the loop (schema SSOT,
 * component-model 3), its `sim-step-invalid` problem and a change notifier for
 * views. Placement conflicts live in `rv-sim-step-placement.ts` (imported on use).
 */

import type { Object3D } from 'three';
import { getFieldDescriptor } from './rv-component-registry';
import { RV_SCENE_SETTINGS_KEY } from './rv-asset-reference';
import { DEFAULT_FIXED_STEP_HZ } from './rv-simulation-loop';
import { clearProblemsOfCode, reportProblem } from '../hmi/problems-store';

/** Component type and field of the step (schema SSOT). */
export const SIM_STEP_COMPONENT = 'SceneSettings';
export const SIM_STEP_FIELD = 'fixedTimeStepHz';

/** Problems code: the main model stores a step the loop cannot use. */
export const SIM_STEP_INVALID_CODE = 'sim-step-invalid';
/** Problems code: a placed model carries its own, different step (ignored). */
export const SIM_STEP_PLACEMENT_IGNORED_CODE = 'sim-step-placement-ignored';

/** The canonical step rates offered by the schema (Hz). */
export function simStepHzOptions(): readonly number[] {
  return getFieldDescriptor(SIM_STEP_COMPONENT, SIM_STEP_FIELD)?.options ?? [DEFAULT_FIXED_STEP_HZ];
}

/** True when `hz` is one of the schema's canonical step rates. */
export function isSimStepHzOption(hz: unknown): hz is number {
  return typeof hz === 'number' && simStepHzOptions().includes(hz);
}

/** True when `hz` is a finite number inside the schema bounds (a valid stored value). */
export function isSimStepHzInBounds(hz: unknown): hz is number {
  if (typeof hz !== 'number' || !Number.isFinite(hz) || hz <= 0) return false;
  const d = getFieldDescriptor(SIM_STEP_COMPONENT, SIM_STEP_FIELD);
  return (d?.min === undefined || hz >= d.min) && (d?.max === undefined || hz <= d.max);
}

/** The raw stored `SceneSettings.fixedTimeStepHz` of a node (any type), or undefined. */
export function storedSimStepHz(node: Object3D | null | undefined): unknown {
  const rv = node?.userData?.realvirtual as Record<string, unknown> | undefined;
  const block = rv?.[RV_SCENE_SETTINGS_KEY];
  if (!block || typeof block !== 'object' || Array.isArray(block)) return undefined;
  return (block as Record<string, unknown>)[SIM_STEP_FIELD];
}

/** What the loop runs with, and what the file said. */
export interface ModelSimStep {
  /** Step rate the loop uses (Hz). */
  readonly hz: number;
  /** The stored value, `undefined` when the file has no opinion. */
  readonly stored: unknown;
  /** True when a stored value exists but is unusable (the default runs instead). */
  readonly invalid: boolean;
}

/**
 * The step of the main model root: its stored value when it lies inside the schema
 * bounds, else {@link DEFAULT_FIXED_STEP_HZ}. A value inside the bounds that is not one
 * of the options is used as stored (the file is valid; only the editor offers the list).
 */
export function readModelSimStepHz(root: Object3D | null | undefined): ModelSimStep {
  const stored = storedSimStepHz(root);
  if (stored === undefined) return { hz: DEFAULT_FIXED_STEP_HZ, stored, invalid: false };
  if (isSimStepHzInBounds(stored)) return { hz: stored, stored, invalid: false };
  return { hz: DEFAULT_FIXED_STEP_HZ, stored, invalid: true };
}

/** Report (or retire) `sim-step-invalid` for `step` from {@link readModelSimStepHz}. */
export function reportSimStepInvalid(step: ModelSimStep): void {
  if (!step.invalid) { clearProblemsOfCode(SIM_STEP_INVALID_CODE); return; }
  reportProblem({
    id: SIM_STEP_INVALID_CODE, code: SIM_STEP_INVALID_CODE, severity: 'warning',
    title: 'Simulation step of the model is invalid',
    detail: `SceneSettings.fixedTimeStepHz is ${JSON.stringify(step.stored)}; the simulation runs at ${step.hz} Hz. `
      + `Choose one of ${simStepHzOptions().join(', ')} Hz on the model root.`,
  });
}
/** Retire both step problems (RVViewer.clearModel). */
export function clearSimStepProblems(): void {
  clearProblemsOfCode(SIM_STEP_INVALID_CODE);
  clearProblemsOfCode(SIM_STEP_PLACEMENT_IGNORED_CODE);
}

// ─── Change notification (views) ─────────────────────────────────────────

const listeners = new Set<() => void>();
let revision = 0;

/** Subscribe to "the stored or the running step may have changed". Returns the unsubscribe. */
export function subscribeSimStep(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Monotonic revision for `useSyncExternalStore` snapshots. */
export function simStepRevision(): number { return revision; }

/** Announce a change of the stored step (edit, undo, redo) or of the running step (load, reset). */
export function notifySimStepChanged(): void {
  revision++;
  for (const l of [...listeners]) {
    try { l(); } catch (e) { console.error('[sim-step] listener failed:', e); }
  }
}
