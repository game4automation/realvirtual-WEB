// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * maintenance-commands-impl — the implementations of the `maintenance.*` registry commands
 * (plan-2572 Phase 2). Loaded on first use; the descriptors are eager in
 * `maintenance-commands.ts` (des-plc-commands pattern: SPECS + lazy impl).
 *
 * The maintenance guide (`MaintenancePlugin`) is played through these commands by the
 * message panel AND by an agent over MCP (commands-mcp 1/2): one rule, one refusal text.
 *
 * - `maintenance.list` / `maintenance.state`: read-only (`web_query`, commands-mcp 5).
 * - `maintenance.start / next / back / goto / confirm / stop`: runtime commands —
 *   `scope:'none'`, no history step, no macro line (commands-mcp 3/6), class `signal`
 *   explicitly (a step may write PLC signals through `SetSignalBool`, commands-mcp 7).
 *
 * The ONE enablement rule is {@link maintenanceCommandEnabled} (plan-2572 R2-2): the
 * commands' `enabled()` and the panel's buttons (through `commandRegistry.enabled`) both
 * read it, and a refusal changes nothing. Playback is released behaviour, not behind a
 * release gate (R2-3), and the origin of a call never changes the rule.
 *
 * The commands reach the guide only through `viewer.getPlugin('maintenance')` (plugins 1/2);
 * the maintenance runtime (private) is reached through the open registry seam. Without it
 * the state reports `runtime:false` and nothing moves (tier-boundary 6).
 */

import type { Object3D } from 'three';
import {
  CommandError,
  type CommandContext,
  type CommandEnabled,
  type CommandImpl,
} from './rv-command-registry';
import { MAINTENANCE_BARRIER_HINT, MAINTENANCE_UNAVAILABLE } from './maintenance-commands';
import type {
  MaintenanceMode,
  MaintenancePluginAPI,
  MaintenanceState,
  StepResult,
} from '../types/plugin-types';
import type { CompletionType, MaintenanceProcedure, MaintenanceStep } from '../maintenance-parser';
import {
  getMaintenanceRuntime,
  type MaintenanceRuntimeSnapshot,
} from '../maintenance-runtime-registry';
import { storedReferenceLabel } from '../engine/rv-node-path-rewrite.mjs';
import { referenceContextOf } from '../engine/rv-reference-context';
import type { RVViewer } from '../rv-viewer';

// ─── Refusal texts (button tooltip == MCP refusal) ──────────────────────

export { MAINTENANCE_BARRIER_HINT, MAINTENANCE_UNAVAILABLE };
export const MAINTENANCE_NO_PROCEDURE = 'This model has no maintenance procedure';
export const MAINTENANCE_EDITOR_NEEDS_TEST = 'Start the editor test run to play a guide';
export const MAINTENANCE_NOT_RUNNING = 'No step-by-step guide is running';
export const MAINTENANCE_NOT_OPEN = 'No maintenance guide is open';
export const MAINTENANCE_CAMERA_MOVING = 'Wait until the camera has arrived';
export const MAINTENANCE_AT_FIRST_STEP = 'Already at the first step';

// ─── The enablement matrix (R2-2) ───────────────────────────────────────

export type MaintenanceCommandName = 'start' | 'next' | 'back' | 'goto' | 'confirm' | 'stop';

/** What the matrix reads — gathered from the viewer by {@link maintenanceEnablementOf}. */
export interface MaintenanceEnablementInput {
  /** The maintenance plugin is registered. */
  available: boolean;
  state: Readonly<MaintenanceState>;
  procedures: readonly MaintenanceProcedure[];
  /** The asset editor is the active mode. */
  editorMode: boolean;
  /** The editor's in-place test session runs (`viewer.runtime.isEditorTestActive`). */
  editorTestActive: boolean;
}

export interface MaintenanceStartArgs {
  procedure?: string;
  mode?: 'stepbystep' | 'flythrough';
  step?: number;
  resume?: boolean;
}

const IDLE: MaintenanceState = Object.freeze({
  mode: 'idle', procedure: null, currentStep: 0, stepResults: [], isCameraAnimating: false,
  isLive: false, renderModeLocked: false,
}) as MaintenanceState;

/**
 * Index of the safety barrier: the first `ConfirmWarning` step of the running procedure that
 * is not confirmed (`'pass'`); the step count when there is none. Same rule as the plugin's
 * `clampToBarrier`.
 */
export function maintenanceBarrier(state: Readonly<MaintenanceState>): number {
  const steps = state.procedure?.steps ?? [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].completionType === 'ConfirmWarning' && state.stepResults[i] !== 'pass') return i;
  }
  return steps.length;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function stepArg(raw: unknown, count: number): CommandEnabled {
  if (!isInt(raw)) return { reason: 'step must be an integer step index (0-based)', kind: 'invalid-args' };
  if (raw < 0 || raw >= count) return { reason: `Step ${raw} is out of range (0..${count - 1})`, kind: 'refused' };
  return true;
}

/** The procedure `start` would run: the named one, else the open dialog's, else the first. */
export function maintenanceStartProcedure(input: MaintenanceEnablementInput, name: string | undefined): MaintenanceProcedure | null {
  if (name) return input.procedures.find((p) => p.name === name) ?? null;
  return input.state.procedure ?? input.procedures[0] ?? null;
}

/**
 * THE rule of every `maintenance.*` playback command (plan-2572 R2-2, commands-mcp 1). Pure;
 * the commands' `enabled()` and the panel buttons read it. Interpretations (Phase 2 notes):
 * - `next` is refused only by the safety barrier: a `Checkbox` / `Observation` step may be left
 *   open (the summary counts it "Open"), released behaviour (R2-3). An unconfirmed
 *   `ConfirmWarning` is the one step that needs its completion first.
 * - A live connection does not refuse `start`; the state reports `isLive` (the guide moves nothing).
 * - `stop` closes every open state (dialog, running, summary), like the panel's Exit.
 */
export function maintenanceCommandEnabled(
  input: MaintenanceEnablementInput,
  cmd: MaintenanceCommandName,
  args?: unknown,
): CommandEnabled {
  if (!input.available) return { reason: MAINTENANCE_UNAVAILABLE };
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const { state } = input;
  const running = state.mode === 'stepbystep' && state.procedure !== null;
  const count = state.procedure?.steps.length ?? 0;

  switch (cmd) {
    case 'start': {
      if (input.procedures.length === 0) return { reason: MAINTENANCE_NO_PROCEDURE };
      if (a.procedure !== undefined && a.procedure !== null && typeof a.procedure !== 'string') {
        return { reason: 'procedure must be a procedure name', kind: 'invalid-args' };
      }
      const proc = maintenanceStartProcedure(input, (a.procedure as string | undefined) || undefined);
      if (!proc) {
        return {
          reason: `Unknown maintenance procedure "${String(a.procedure)}"`,
          kind: 'refused',
          details: { procedures: input.procedures.map((p) => p.name) },
        };
      }
      if (a.mode !== undefined && a.mode !== null && a.mode !== 'stepbystep' && a.mode !== 'flythrough') {
        return { reason: `mode must be "stepbystep" or "flythrough"`, kind: 'invalid-args' };
      }
      if (a.resume !== undefined && a.resume !== null && typeof a.resume !== 'boolean') {
        return { reason: 'resume must be a boolean', kind: 'invalid-args' };
      }
      if (a.step !== undefined && a.step !== null) {
        const s = stepArg(a.step, proc.steps.length);
        if (s !== true) return s;
      }
      // bake-picking 19: a guide never runs on the editor's authoring tree.
      if (input.editorMode && !input.editorTestActive) return { reason: MAINTENANCE_EDITOR_NEEDS_TEST };
      return true;
    }
    case 'next':
      if (!running) return { reason: MAINTENANCE_NOT_RUNNING };
      if (state.isCameraAnimating) return { reason: MAINTENANCE_CAMERA_MOVING };
      if (maintenanceBarrier(state) <= state.currentStep) return { reason: MAINTENANCE_BARRIER_HINT };
      return true;
    case 'back':
      if (!running) return { reason: MAINTENANCE_NOT_RUNNING };
      if (state.currentStep <= 0) return { reason: MAINTENANCE_AT_FIRST_STEP };
      return true;
    case 'goto': {
      if (!running) return { reason: MAINTENANCE_NOT_RUNNING };
      const s = stepArg(a.step, count);
      if (s !== true) return s;
      if ((a.step as number) > maintenanceBarrier(state)) return { reason: MAINTENANCE_BARRIER_HINT };
      return true;
    }
    case 'confirm': {
      if (!running) return { reason: MAINTENANCE_NOT_RUNNING };
      const s = stepArg(a.step, count);
      if (s !== true) return s;
      if (a.step !== state.currentStep) {
        return { reason: `Only the current step (${state.currentStep}) can be confirmed`, kind: 'refused' };
      }
      const type = state.procedure!.steps[state.currentStep].completionType;
      if (type !== 'Checkbox' && type !== 'ConfirmWarning' && type !== 'Observation') {
        return { reason: 'This step needs no confirmation', kind: 'refused' };
      }
      return true;
    }
    case 'stop':
      return state.mode === 'idle' ? { reason: MAINTENANCE_NOT_OPEN } : true;
  }
}

// ─── Viewer access ──────────────────────────────────────────────────────

function pluginOf(viewer: RVViewer | null | undefined): MaintenancePluginAPI | null {
  return viewer?.getPlugin?.<MaintenancePluginAPI>('maintenance') ?? null;
}

/** Gather the matrix input from a viewer (the commands and the panel read the same). */
export function maintenanceEnablementOf(viewer: RVViewer | null | undefined): MaintenanceEnablementInput {
  const plugin = pluginOf(viewer);
  return {
    available: plugin !== null,
    state: plugin?.getState() ?? IDLE,
    procedures: plugin?.getProcedures() ?? [],
    editorMode: viewer?.modes?.activeMode === 'editor',
    editorTestActive: viewer?.runtime?.isEditorTestActive === true,
  };
}

// ─── Results ────────────────────────────────────────────────────────────

/** Result of `maintenance.state` and of every playback command (plan-2572 §2.3). */
export interface MaintenanceStateResult {
  /** Plugin mode, incl. `dialog` (procedure chosen, not started) and `completed` (summary). */
  mode: MaintenanceMode;
  procedure: string | null;
  /** Current step index (0-based). */
  step: number;
  stepCount: number;
  stepTitle: string | null;
  /** Completion type of the current step; null without a procedure. */
  completion: CompletionType | null;
  stepResults: StepResult[];
  cameraAnimating: boolean;
  isLive: boolean;
  renderModeLocked: boolean;
  /** A maintenance runtime is registered (private build): steps move the machine. */
  runtime: boolean;
  /** The editor's in-place test session runs. */
  testSession: boolean;
  /** What the runtime of the running (or last) guide applied; absent without a runtime record. */
  applied?: MaintenanceRuntimeSnapshot;
}

export function maintenanceStateResult(viewer: RVViewer | null | undefined): MaintenanceStateResult {
  const plugin = pluginOf(viewer);
  const s = plugin?.getState() ?? IDLE;
  const step: MaintenanceStep | undefined = s.procedure?.steps[s.currentStep];
  const applied = plugin?.getRuntimeSnapshot?.() ?? null;
  return {
    mode: s.mode,
    procedure: s.procedure?.name ?? null,
    step: s.currentStep,
    stepCount: s.procedure?.steps.length ?? 0,
    stepTitle: step?.title ?? null,
    completion: step?.completionType ?? null,
    stepResults: [...s.stepResults],
    cameraAnimating: s.isCameraAnimating,
    isLive: s.isLive,
    renderModeLocked: s.renderModeLocked,
    runtime: getMaintenanceRuntime() !== null,
    testSession: viewer?.runtime?.isEditorTestActive === true,
    ...(applied ? { applied } : {}),
  };
}

/** Reference fields of the maintenance action components (authored references). */
const REF_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  DriveTo: ['drive'],
  SetSignalBool: ['Signal'],
  AnimateTransform: ['Targets'],
  SetTransparency: ['Targets'],
  SetVisibility: ['Targets'],
  Effect: ['Anchors', 'ReducedAnchors'],
});

export interface MaintenanceListTarget {
  /** The authored label (path, address or kept path). */
  ref: string;
  /** What it resolves to now: node path or signal address; null = unresolved. */
  path: string | null;
}

function nodePathOf(viewer: RVViewer, node: Object3D | null | undefined): string | null {
  if (!node) return null;
  try { return viewer.registry?.getPathForNode(node) ?? null; } catch { return null; }
}

function resolveRef(viewer: RVViewer, raw: unknown, scope: Object3D): MaintenanceListTarget | null {
  const label = storedReferenceLabel(raw) as string | null;
  if (!label) return null;
  let path: string | null = null;
  try {
    const r = raw as Record<string, unknown>;
    const ref = { ...r, type: 'ComponentReference', componentType: typeof r.componentType === 'string' ? r.componentType : '' };
    const hit = viewer.registry?.resolve(ref as never, scope, scope, referenceContextOf(scope, raw));
    path = nodePathOf(viewer, hit?.node) ?? hit?.signalAddress ?? nodePathOf(viewer, (hit?.drive as { node?: Object3D } | null | undefined)?.node);
  } catch { path = null; }
  return { ref: label, path };
}

/** Primitive / vector fields of an action (everything but its references). */
function keyFields(type: string, data: Record<string, unknown>): Record<string, unknown> {
  const refs = REF_FIELDS[type] ?? [];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (refs.includes(k)) continue;
    if (v === null || ['number', 'boolean', 'string'].includes(typeof v)) out[k] = v;
    else if (typeof v === 'object' && !Array.isArray(v) && ['x', 'y', 'z'].every((c) => typeof (v as Record<string, unknown>)[c] === 'number')) out[k] = v;
  }
  return out;
}

/** `maintenance.list`: procedures with steps, actions, arrows and the parser warnings (F1). */
export function maintenanceListResult(viewer: RVViewer): Record<string, unknown> {
  const plugin = pluginOf(viewer);
  const procedures = plugin?.getProcedures() ?? [];
  return {
    runtime: getMaintenanceRuntime() !== null,
    procedures: procedures.map((p) => ({
      name: p.name,
      estimatedMinutes: p.estimatedMinutes,
      warnings: [...p.warnings],
      steps: p.steps.map((s) => ({
        index: s.index,
        title: s.title,
        completion: s.completionType,
        completionLabel: s.checkboxLabel,
        severity: s.severity,
        camera: s.camera ? { ...s.camera, duration: s.cameraDuration } : null,
        highlight: [...s.highlightPaths],
        actions: s.actions.map((a) => ({
          type: a.type,
          component: a.component ?? '',
          startDelay: a.startDelay,
          targets: (REF_FIELDS[a.type] ?? []).flatMap((f) => {
            const raw = a.data[f];
            return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
              .map((r) => resolveRef(viewer, r, a.node))
              .filter((t): t is MaintenanceListTarget => t !== null);
          }),
          fields: keyFields(a.type, a.data),
        })),
        arrows: (s.arrows ?? []).map((ar) => ({
          path: nodePathOf(viewer, ar.node) ?? ar.node.name,
          type: ar.type,
          size: ar.size,
          animate: ar.animate,
          ...(ar.symbol ? { symbol: ar.symbol } : {}),
          ...(ar.label ? { label: ar.label } : {}),
        })),
      })),
    })),
  };
}

// ─── Implementations ────────────────────────────────────────────────────

/** Longest wait for a step's camera flight before a command answers anyway. */
const CAMERA_WAIT_CAP_MS = 10_000;

/**
 * After a step is applied the camera may still fly: an agent's next `maintenance.next` would
 * be refused ("Wait until the camera has arrived"), so the command answers once it arrived.
 */
async function awaitCamera(viewer: RVViewer, plugin: MaintenancePluginAPI): Promise<void> {
  const s = plugin.getState();
  if (!s.isCameraAnimating) return;
  const duration = s.procedure?.steps[s.currentStep]?.cameraDuration ?? 1;
  const ms = Math.min(CAMERA_WAIT_CAP_MS, Math.max(0, duration) * 1000 + 1000);
  await new Promise<void>((resolve) => {
    let off: (() => void) | undefined;
    const timer = setTimeout(() => { off?.(); resolve(); }, ms);
    off = viewer.once('camera-animation-done', () => { clearTimeout(timer); resolve(); });
  });
}

/** Await one plugin call; a runtime failure becomes a CommandError (the command's `threw`). */
async function settle(viewer: RVViewer, plugin: MaintenancePluginAPI, call: () => Promise<unknown>): Promise<MaintenanceStateResult> {
  try {
    await call();
  } catch (e) {
    throw new CommandError(`Maintenance runtime failed: ${e instanceof Error ? e.message : String(e)}`,
      { state: maintenanceStateResult(viewer) });
  }
  await awaitCamera(viewer, plugin);
  return maintenanceStateResult(viewer);
}

function playback<A>(cmd: MaintenanceCommandName, run: (plugin: MaintenancePluginAPI, args: A, ctx: CommandContext) => Promise<unknown>): CommandImpl<A, MaintenanceStateResult> {
  return {
    enabled: (ctx, args) => maintenanceCommandEnabled(maintenanceEnablementOf(ctx.viewer), cmd, args),
    run: async (ctx, args) => {
      const plugin = pluginOf(ctx.viewer);
      if (!plugin) throw new CommandError(MAINTENANCE_UNAVAILABLE, undefined, 'unavailable');
      return settle(ctx.viewer, plugin, () => run(plugin, args, ctx));
    },
  };
}

export const maintenanceStart = playback<MaintenanceStartArgs | undefined>('start', (plugin, args, ctx) => {
  const proc = maintenanceStartProcedure(maintenanceEnablementOf(ctx.viewer), args?.procedure || undefined);
  return plugin.startScenario(proc, args?.mode ?? 'stepbystep', {
    resume: args?.resume === true,
    ...(isInt(args?.step) ? { step: args!.step } : {}),
  });
});
export const maintenanceNext = playback<unknown>('next', (plugin) => plugin.nextStep());
export const maintenanceBack = playback<unknown>('back', (plugin) => plugin.prevStep());
export const maintenanceGoto = playback<{ step: number }>('goto', (plugin, args) => plugin.goToStep(args.step));
/** Records the current step as done ('pass'), like the panel's checkbox / "Got it" (R2-5). */
export const maintenanceConfirm = playback<{ step: number }>('confirm', (plugin, args) => plugin.completeStep(args.step, 'pass'));
export const maintenanceStop = playback<unknown>('stop', async (plugin) => { plugin.exitMaintenance(); });

const maintenanceList: CommandImpl<unknown, Record<string, unknown>> = {
  enabled: () => true,
  run: (ctx) => maintenanceListResult(ctx.viewer),
};

const maintenanceState: CommandImpl<unknown, MaintenanceStateResult> = {
  enabled: () => true,
  run: (ctx) => maintenanceStateResult(ctx.viewer),
};

/** The implementation per command id (the eager descriptors load this table on first use). */
export const MAINTENANCE_IMPLS: Readonly<Record<string, CommandImpl<never, unknown>>> = Object.freeze({
  'maintenance.list': maintenanceList as CommandImpl<never, unknown>,
  'maintenance.state': maintenanceState as CommandImpl<never, unknown>,
  'maintenance.start': maintenanceStart as CommandImpl<never, unknown>,
  'maintenance.next': maintenanceNext as CommandImpl<never, unknown>,
  'maintenance.back': maintenanceBack as CommandImpl<never, unknown>,
  'maintenance.goto': maintenanceGoto as CommandImpl<never, unknown>,
  'maintenance.confirm': maintenanceConfirm as CommandImpl<never, unknown>,
  'maintenance.stop': maintenanceStop as CommandImpl<never, unknown>,
});
