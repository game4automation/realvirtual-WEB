// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 Phase 2 — `maintenance.*` played through the registry against the real
 * MaintenancePlugin (fake viewer host, fake runtime behind the open seam). The private
 * runtime's own snapshot (resolved targets, `skipped:'external'`) is covered in
 * PRIV `tests/maintenance-runtime-snapshot.node.test.ts`.
 *
 * Covers: start at step 0 without resume; next applies a SetSignalBool step and the state
 * lists the write; confirm passes the ConfirmWarning barrier and the action step runs;
 * Observation confirm; next at the last step → `completed` with an ended snapshot; stop
 * during a delayed action resolves idle; a runtime error → CommandError; refusals leave the
 * state unchanged; the editor without a test session refuses start.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { MaintenancePlugin } from '../src/plugins/demo/maintenance-plugin';
import type { CompletionType, MaintenanceAction, MaintenanceProcedure, MaintenanceStep } from '../src/core/maintenance-parser';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { EventEmitter } from '../src/core/rv-events';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMaintenanceCommandsRegistered, MAINTENANCE_BARRIER_HINT } from '../src/core/hmi/maintenance-commands';
import { MAINTENANCE_EDITOR_NEEDS_TEST, type MaintenanceStateResult } from '../src/core/hmi/maintenance-commands-impl';
import {
  registerMaintenanceRuntime,
  setMaintenanceRenderLock,
  type MaintenanceRuntime,
  type MaintenanceRuntimeSnapshot,
  type MaintenanceSnapshotSignal,
} from '../src/core/maintenance-runtime-registry';
import { loadMaintenanceProgress, saveMaintenanceProgress } from '../src/core/hmi/maintenance-progress-store';

// ─── fixtures ───────────────────────────────────────────────────────────

const node = new Object3D();
const setSignal = (path: string, on = true): MaintenanceAction => ({
  type: 'SetSignalBool', component: 'LogicStep_SetSignalBool',
  data: { Signal: { type: 'ComponentReference', path, componentType: 'PLCOutputBool' }, SetToTrue: on }, node, startDelay: 0,
});

function step(index: number, completionType: CompletionType, actions: MaintenanceAction[] = []): MaintenanceStep {
  return {
    index, title: `S${index + 1}`, instruction: '', warningNote: '', icon: 'build', severity: 'Info',
    camera: null, cameraDuration: 0.8, highlightPaths: [], checkboxLabel: 'Done',
    completionType, estimatedMinutes: 0, actions,
  };
}

/** S1 Checkbox, S2 SetSignalBool Door, S3 ConfirmWarning (barrier), S4 SetSignalBool Lock, S5 Observation. */
function guide(): MaintenanceProcedure {
  return {
    name: 'Safety instruction', estimatedMinutes: 0, warnings: [],
    steps: [
      step(0, 'Checkbox'),
      step(1, 'Checkbox', [setSignal('Door_Open')]),
      step(2, 'ConfirmWarning'),
      step(3, 'Checkbox', [setSignal('Lock')]),
      step(4, 'Observation'),
    ],
  };
}

interface FakeRuntime extends MaintenanceRuntime {
  applyStep: ReturnType<typeof vi.fn> & MaintenanceRuntime['applyStep'];
  end: ReturnType<typeof vi.fn> & MaintenanceRuntime['end'];
}

/** A runtime that "writes" the SetSignalBool actions of the step it applies and records them. */
function fakeRuntime(opts: { delayMs?: (k: number) => number; fail?: (k: number) => boolean } = {}): FakeRuntime {
  let proc: MaintenanceProcedure | null = null;
  let applied = -1;
  let ended = true;
  let written: MaintenanceSnapshotSignal[] = [];
  const rt = {
    begin: vi.fn((p: MaintenanceProcedure) => { proc = p; applied = -1; ended = false; written = []; }),
    applyStep: vi.fn(async (k: number, _dir: string, signal: AbortSignal) => {
      if (opts.fail?.(k)) throw new Error('boom');
      const ms = opts.delayMs?.(k) ?? 0;
      if (ms > 0) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
      }
      if (signal.aborted || ended) return;
      for (const a of proc?.steps[k]?.actions ?? []) {
        if (a.type === 'SetSignalBool') written.push({ signal: (a.data.Signal as { path: string }).path, value: a.data.SetToTrue !== false });
      }
      applied = k;
    }),
    end: vi.fn(() => { ended = true; }),
    snapshot: (): MaintenanceRuntimeSnapshot => ({
      step: applied, ended,
      actions: (proc?.steps ?? []).slice(0, applied + 1).flatMap((s) => s.actions.map((a) => ({
        step: s.index, type: a.type, component: a.component ?? '', targets: [(a.data.Signal as { path: string }).path],
        resolved: [(a.data.Signal as { path: string }).path], unresolved: [], value: a.data.SetToTrue !== false,
      }))),
      signalsWritten: written.map((w) => ({ ...w })), signalsSkipped: [], truncated: false,
    }),
  };
  return rt as unknown as FakeRuntime;
}

function fakeViewer(opts: { mode?: string; testActive?: boolean } = {}): { viewer: RVViewer; plugin: MaintenancePlugin } {
  const emitter = new EventEmitter();
  let plugin: MaintenancePlugin | null = null;
  const viewer = {
    scene: new Scene(),
    modes: { activeMode: opts.mode ?? 'hmi' },
    runtime: { isEditorTestActive: opts.testActive === true },
    setSimulationPaused: vi.fn(),
    getPlugin: (id: string) => (id === 'maintenance' ? plugin : undefined),
    getPlugins: () => [],
    clearHighlight: vi.fn(),
    registry: { getNode: () => null },
    highlighter: { setAuxEmphasis: vi.fn(), flash: vi.fn(), clearFlash: vi.fn() },
    markRenderDirty: vi.fn(),
    animateCameraTo: vi.fn(),
    uiRegistry: { register: vi.fn(), unregister: vi.fn() },
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    once: emitter.once.bind(emitter),
    emit: emitter.emit.bind(emitter),
  } as unknown as RVViewer;
  plugin = new MaintenancePlugin();
  plugin.onModelLoaded({} as LoadResult, viewer);
  (plugin as unknown as { _procedures: MaintenanceProcedure[] })._procedures = [guide()];
  return { viewer, plugin };
}

// ─── harness ────────────────────────────────────────────────────────────

let registry: CommandRegistry;
let unregister: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  registry = new CommandRegistry();
  ensureMaintenanceCommandsRegistered(registry);
});

afterEach(() => {
  unregister?.();
  unregister = null;
  setMaintenanceRenderLock(false);
});

function use(rt: MaintenanceRuntime): void { unregister = registerMaintenanceRuntime(rt); }

async function run(viewer: RVViewer, id: string, args?: unknown) {
  return registry.execute<MaintenanceStateResult>(`maintenance.${id}`, args, { origin: 'mcp', viewer });
}

async function ok(viewer: RVViewer, id: string, args?: unknown): Promise<MaintenanceStateResult> {
  const r = await run(viewer, id, args);
  if (!r.ok) throw new Error(`maintenance.${id} refused: ${r.reason}`);
  return r.value;
}

// ─── tests ──────────────────────────────────────────────────────────────

describe('maintenance.* commands against the plugin', () => {
  it('start begins at step 0 without resume; the UI path (resume:true) resumes', async () => {
    const { viewer } = fakeViewer();
    saveMaintenanceProgress('Safety instruction', ['pass', 'pass', 'pass', null, null], 3);
    const fresh = await ok(viewer, 'start');
    expect(fresh).toMatchObject({ mode: 'stepbystep', procedure: 'Safety instruction', step: 0, stepCount: 5, stepTitle: 'S1', runtime: false });
    expect(fresh.stepResults).toEqual([null, null, null, null, null]);
    const resumed = await ok(viewer, 'start', { resume: true });
    expect(resumed.step).toBe(3);
    const explicit = await ok(viewer, 'start', { step: 1 });
    expect(explicit.step).toBe(1);
  });

  it('next applies the SetSignalBool step and the state lists the written signal', async () => {
    const rt = fakeRuntime();
    use(rt);
    const { viewer } = fakeViewer();
    await ok(viewer, 'start');
    const s = await ok(viewer, 'next');
    expect(s.step).toBe(1);
    expect(rt.applyStep).toHaveBeenLastCalledWith(1, 'forward', expect.any(AbortSignal));
    expect(s.runtime).toBe(true);
    expect(s.applied).toMatchObject({ step: 1, ended: false, signalsWritten: [{ signal: 'Door_Open', value: true }] });
    expect(s.applied!.actions).toEqual([expect.objectContaining({ step: 1, type: 'SetSignalBool', component: 'LogicStep_SetSignalBool', value: true })]);
    const state = await ok(viewer, 'state');
    expect(state.applied?.signalsWritten).toEqual([{ signal: 'Door_Open', value: true }]);
  });

  it('confirm passes the ConfirmWarning barrier, then the action step runs', async () => {
    const rt = fakeRuntime();
    use(rt);
    const { viewer, plugin } = fakeViewer();
    await ok(viewer, 'start', { step: 2 });
    const refused = await run(viewer, 'next');
    expect(refused).toMatchObject({ ok: false, reason: MAINTENANCE_BARRIER_HINT });
    const confirmed = await ok(viewer, 'confirm', { step: 2 });
    expect(confirmed.stepResults[2]).toBe('pass');
    const s = await ok(viewer, 'next');
    expect(s.step).toBe(3);
    expect(s.applied?.signalsWritten).toContainEqual({ signal: 'Lock', value: true });
    expect(plugin.getState().currentStep).toBe(3);
  });

  it('confirm records an Observation step ("Got it") and persists it', async () => {
    const { viewer } = fakeViewer();
    await ok(viewer, 'start', { step: 2 });
    await ok(viewer, 'confirm', { step: 2 });
    await ok(viewer, 'next');
    await ok(viewer, 'next');
    const s = await ok(viewer, 'confirm', { step: 4 });
    expect(s.completion).toBe('Observation');
    expect(s.stepResults[4]).toBe('pass');
    expect(loadMaintenanceProgress('Safety instruction')?.stepResults[4]).toBe('pass');
  });

  it('next at the last step completes the guide with an ended snapshot', async () => {
    const rt = fakeRuntime();
    use(rt);
    const { viewer } = fakeViewer();
    await ok(viewer, 'start', { step: 2 });
    await ok(viewer, 'confirm', { step: 2 });
    await ok(viewer, 'goto', { step: 4 });
    const done = await ok(viewer, 'next');
    expect(done.mode).toBe('completed');
    expect(rt.end).toHaveBeenCalledTimes(1);
    expect(done.applied).toMatchObject({ ended: true, step: 4 });
    const stopped = await ok(viewer, 'stop');
    expect(stopped.mode).toBe('idle');
  });

  it('a stop during a delayed action resolves the navigation with mode idle', async () => {
    const rt = fakeRuntime({ delayMs: (k) => (k === 1 ? 5_000 : 0) });
    use(rt);
    const { viewer } = fakeViewer();
    await ok(viewer, 'start');
    const pending = run(viewer, 'next');
    await vi.waitFor(() => expect(rt.applyStep).toHaveBeenCalledWith(1, 'forward', expect.any(AbortSignal)));
    const stopped = await ok(viewer, 'stop');
    expect(stopped.mode).toBe('idle');
    const nav = await pending;
    expect(nav).toMatchObject({ ok: true, value: { mode: 'idle' } });
  });

  it('a runtime error becomes a CommandError', async () => {
    use(fakeRuntime({ fail: (k) => k === 1 }));
    const { viewer } = fakeViewer();
    await ok(viewer, 'start');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await run(viewer, 'next');
    warn.mockRestore();
    expect(r).toMatchObject({ ok: false, kind: 'threw', reason: 'Maintenance runtime failed: boom' });
    expect((r as { details?: { state?: MaintenanceStateResult } }).details?.state?.step).toBe(1);
  });

  it('refusals are side-effect free', async () => {
    const rt = fakeRuntime();
    use(rt);
    const { viewer, plugin } = fakeViewer();
    await ok(viewer, 'start', { step: 2 });
    const before = JSON.stringify(plugin.getState());
    const calls = rt.applyStep.mock.calls.length;
    expect(await run(viewer, 'next')).toMatchObject({ ok: false, reason: MAINTENANCE_BARRIER_HINT });
    expect(await run(viewer, 'goto', { step: 4 })).toMatchObject({ ok: false, reason: MAINTENANCE_BARRIER_HINT });
    expect(await run(viewer, 'confirm', { step: 1 })).toMatchObject({ ok: false, reason: 'Only the current step (2) can be confirmed' });
    expect(await run(viewer, 'goto', { step: 9 })).toMatchObject({ ok: false });
    expect(await run(viewer, 'start', { procedure: 'Nope' })).toMatchObject({ ok: false });
    expect(JSON.stringify(plugin.getState())).toBe(before);
    expect(rt.applyStep.mock.calls.length).toBe(calls);
  });

  it('the editor refuses start without the test session, allows it with one', async () => {
    const editor = fakeViewer({ mode: 'editor' });
    expect(await run(editor.viewer, 'start')).toMatchObject({ ok: false, reason: MAINTENANCE_EDITOR_NEEDS_TEST });
    expect(editor.plugin.getState().mode).toBe('idle');
    const session = fakeViewer({ mode: 'editor', testActive: true });
    expect((await ok(session.viewer, 'start')).testSession).toBe(true);
  });

  it('a runtime begin() that throws: start is a CommandError, the sim is released, the mode is idle (post-impl W1)', async () => {
    const rt = fakeRuntime();
    rt.begin = vi.fn(() => { throw new Error('begin boom'); }) as unknown as FakeRuntime['begin'];
    use(rt);
    const { viewer, plugin } = fakeViewer();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await run(viewer, 'start');
    warn.mockRestore();
    expect(r).toMatchObject({ ok: false, kind: 'threw', reason: 'Maintenance runtime failed: begin boom' });
    expect((r as { details?: { state?: MaintenanceStateResult } }).details?.state).toMatchObject({ mode: 'idle' });
    expect(plugin.getState().mode).toBe('idle');
    expect(plugin.getState().renderModeLocked).toBe(false);
    const paused = (viewer.setSimulationPaused as ReturnType<typeof vi.fn>).mock.calls;
    expect(paused.at(-1)).toEqual(['maintenance', false]);
    expect(rt.end).toHaveBeenCalledWith('exit');
    expect(rt.applyStep).not.toHaveBeenCalled();
  });

  it('a new guide drops the last guide\'s record: offline A, then live B reports nothing (post-impl W3)', async () => {
    const rt = fakeRuntime();
    use(rt);
    const { viewer, plugin } = fakeViewer();
    (plugin as unknown as { _procedures: MaintenanceProcedure[] })._procedures = [guide(), { ...guide(), name: 'Guide B' }];
    await ok(viewer, 'start');
    const a = await ok(viewer, 'next');
    expect(a.applied?.signalsWritten).toEqual([{ signal: 'Door_Open', value: true }]);
    const stopped = await ok(viewer, 'stop');
    expect(stopped.applied).toMatchObject({ ended: true }); // the finished record stays readable until the next start
    (viewer as unknown as { connectionMode: unknown }).connectionMode = { state: { takeover: true } };
    const b = await ok(viewer, 'start', { procedure: 'Guide B' });
    expect(b).toMatchObject({ procedure: 'Guide B', isLive: true });
    expect(b.applied).toBeUndefined();
    expect(plugin.getRuntimeSnapshot()).toBeNull();
  });

  it('stop without an open guide is refused', async () => {
    const { viewer } = fakeViewer();
    expect(await run(viewer, 'stop')).toMatchObject({ ok: false, reason: 'No maintenance guide is open' });
  });
});
