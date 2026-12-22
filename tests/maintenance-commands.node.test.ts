// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 Phase 2 — the `maintenance.*` commands at the door and the ONE enablement
 * matrix (R2-2): `web_query` reads list/state and refuses the playback writes before they
 * run (commands-mcp 5), the writes carry the explicit class `signal` (commands-mcp 7), no
 * macro line and no history step (commands-mcp 3/6), and every refusal of the matrix —
 * including the release gate staying out of playback (R2-3).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import {
  createMaintenanceCommandDescriptors,
  ensureMaintenanceCommandsRegistered,
  MAINTENANCE_COMMAND_IDS,
} from '../src/core/hmi/maintenance-commands';
import {
  maintenanceBarrier,
  maintenanceCommandEnabled,
  MAINTENANCE_AT_FIRST_STEP,
  MAINTENANCE_BARRIER_HINT,
  MAINTENANCE_CAMERA_MOVING,
  MAINTENANCE_EDITOR_NEEDS_TEST,
  MAINTENANCE_NO_PROCEDURE,
  MAINTENANCE_NOT_OPEN,
  MAINTENANCE_NOT_RUNNING,
  MAINTENANCE_UNAVAILABLE,
  type MaintenanceEnablementInput,
} from '../src/core/hmi/maintenance-commands-impl';
import { MAINTENANCE_AUTHORING_GATE } from '../src/core/engine/rv-maintenance-components';
import type { CompletionType, MaintenanceProcedure, MaintenanceStep } from '../src/core/maintenance-parser';
import type { MaintenanceState, StepResult } from '../src/core/types/plugin-types';

vi.mock('../src/core/hmi/rv-command-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({
  installMcpDialogPolicy: vi.fn(async () => () => []),
}));

// ─── fixtures ───────────────────────────────────────────────────────────

function step(index: number, completionType: CompletionType = 'Checkbox'): MaintenanceStep {
  return {
    index, title: `S${index + 1}`, instruction: '', warningNote: '', icon: 'build', severity: 'Info',
    camera: null, cameraDuration: 0.8, highlightPaths: [], checkboxLabel: 'Done',
    completionType, estimatedMinutes: 0, actions: [],
  };
}

/** S1 Checkbox, S2 ConfirmWarning (the barrier), S3 Observation, S4 Checkbox. */
const PROC: MaintenanceProcedure = {
  name: 'Safety instruction', estimatedMinutes: 0, warnings: ['a warning'],
  steps: [step(0), step(1, 'ConfirmWarning'), step(2, 'Observation'), step(3)],
};
const OTHER: MaintenanceProcedure = { name: 'Other', estimatedMinutes: 0, warnings: [], steps: [step(0)] };

function running(current: number, results: StepResult[] = [null, null, null, null], extra: Partial<MaintenanceState> = {}): MaintenanceState {
  return {
    mode: 'stepbystep', procedure: PROC, currentStep: current, stepResults: results,
    isCameraAnimating: false, isLive: false, renderModeLocked: false, ...extra,
  };
}

const IDLE: MaintenanceState = {
  mode: 'idle', procedure: null, currentStep: 0, stepResults: [], isCameraAnimating: false, isLive: false, renderModeLocked: false,
};

function input(state: MaintenanceState, extra: Partial<MaintenanceEnablementInput> = {}): MaintenanceEnablementInput {
  return { available: true, state, procedures: [PROC, OTHER], editorMode: false, editorTestActive: false, ...extra };
}

const reason = (en: ReturnType<typeof maintenanceCommandEnabled>): string | null => (en === true ? null : en.reason);

// ─── the matrix ─────────────────────────────────────────────────────────

describe('maintenanceCommandEnabled (R2-2)', () => {
  it('refuses everything without the plugin', () => {
    for (const cmd of ['start', 'next', 'back', 'goto', 'confirm', 'stop'] as const) {
      expect(reason(maintenanceCommandEnabled(input(IDLE, { available: false }), cmd, { step: 0 }))).toBe(MAINTENANCE_UNAVAILABLE);
    }
  });

  it('start: a procedure must exist, a named one must be known, step in range', () => {
    expect(reason(maintenanceCommandEnabled(input(IDLE, { procedures: [] }), 'start'))).toBe(MAINTENANCE_NO_PROCEDURE);
    expect(maintenanceCommandEnabled(input(IDLE), 'start')).toBe(true);
    expect(maintenanceCommandEnabled(input(IDLE), 'start', { procedure: 'Other' })).toBe(true);
    const unknown = maintenanceCommandEnabled(input(IDLE), 'start', { procedure: 'Nope' });
    expect(unknown).toMatchObject({ reason: 'Unknown maintenance procedure "Nope"', details: { procedures: ['Safety instruction', 'Other'] } });
    expect(maintenanceCommandEnabled(input(IDLE), 'start', { step: 4 })).toMatchObject({ reason: 'Step 4 is out of range (0..3)' });
    expect(maintenanceCommandEnabled(input(IDLE), 'start', { step: 1.5 })).toMatchObject({ kind: 'invalid-args' });
    expect(maintenanceCommandEnabled(input(IDLE), 'start', { mode: 'fast' })).toMatchObject({ kind: 'invalid-args' });
    expect(maintenanceCommandEnabled(input(IDLE), 'start', { mode: 'flythrough', step: 3, resume: true })).toBe(true);
  });

  it('start: a live connection is reported, not refused', () => {
    expect(maintenanceCommandEnabled(input({ ...IDLE, isLive: true }), 'start')).toBe(true);
  });

  it('start: in the editor only while the test session runs (bake-picking 19)', () => {
    expect(reason(maintenanceCommandEnabled(input(IDLE, { editorMode: true }), 'start'))).toBe(MAINTENANCE_EDITOR_NEEDS_TEST);
    expect(maintenanceCommandEnabled(input(IDLE, { editorMode: true, editorTestActive: true }), 'start')).toBe(true);
  });

  it('next: guide running, camera arrived, not at the barrier', () => {
    expect(reason(maintenanceCommandEnabled(input(IDLE), 'next'))).toBe(MAINTENANCE_NOT_RUNNING);
    expect(reason(maintenanceCommandEnabled(input({ ...running(0), mode: 'flythrough' }), 'next'))).toBe(MAINTENANCE_NOT_RUNNING);
    expect(reason(maintenanceCommandEnabled(input(running(0, undefined, { isCameraAnimating: true })), 'next'))).toBe(MAINTENANCE_CAMERA_MOVING);
    // An open Checkbox step may be left open (released behaviour, the summary counts it "Open").
    expect(maintenanceCommandEnabled(input(running(0)), 'next')).toBe(true);
    // Behind the unconfirmed ConfirmWarning step.
    expect(reason(maintenanceCommandEnabled(input(running(1)), 'next'))).toBe(MAINTENANCE_BARRIER_HINT);
    expect(maintenanceCommandEnabled(input(running(1, [null, 'pass', null, null])), 'next')).toBe(true);
    // The last step completes the guide.
    expect(maintenanceCommandEnabled(input(running(3, [null, 'pass', null, null])), 'next')).toBe(true);
  });

  it('back: step > 0', () => {
    expect(reason(maintenanceCommandEnabled(input(running(0)), 'back'))).toBe(MAINTENANCE_AT_FIRST_STEP);
    expect(maintenanceCommandEnabled(input(running(2, [null, 'pass', null, null])), 'back')).toBe(true);
    expect(reason(maintenanceCommandEnabled(input(IDLE), 'back'))).toBe(MAINTENANCE_NOT_RUNNING);
  });

  it('goto: in range and not behind the barrier', () => {
    expect(maintenanceBarrier(running(0))).toBe(1);
    expect(maintenanceCommandEnabled(input(running(0)), 'goto', { step: 1 })).toBe(true);
    expect(reason(maintenanceCommandEnabled(input(running(0)), 'goto', { step: 2 }))).toBe(MAINTENANCE_BARRIER_HINT);
    expect(maintenanceCommandEnabled(input(running(0, [null, 'pass', null, null])), 'goto', { step: 3 })).toBe(true);
    expect(maintenanceCommandEnabled(input(running(0)), 'goto', { step: 9 })).toMatchObject({ reason: 'Step 9 is out of range (0..3)' });
    expect(maintenanceCommandEnabled(input(running(0)), 'goto', {})).toMatchObject({ kind: 'invalid-args' });
  });

  it('confirm: only the current step, every completion type (R2-5)', () => {
    expect(maintenanceCommandEnabled(input(running(0)), 'confirm', { step: 0 })).toBe(true); // Checkbox
    expect(maintenanceCommandEnabled(input(running(1)), 'confirm', { step: 1 })).toBe(true); // ConfirmWarning
    expect(maintenanceCommandEnabled(input(running(2, [null, 'pass', null, null])), 'confirm', { step: 2 })).toBe(true); // Observation
    expect(reason(maintenanceCommandEnabled(input(running(0)), 'confirm', { step: 1 }))).toBe('Only the current step (0) can be confirmed');
    expect(reason(maintenanceCommandEnabled(input(IDLE), 'confirm', { step: 0 }))).toBe(MAINTENANCE_NOT_RUNNING);
  });

  it('stop: any open guide state', () => {
    expect(reason(maintenanceCommandEnabled(input(IDLE), 'stop'))).toBe(MAINTENANCE_NOT_OPEN);
    expect(maintenanceCommandEnabled(input({ ...IDLE, mode: 'dialog', procedure: PROC }), 'stop')).toBe(true);
    expect(maintenanceCommandEnabled(input(running(2)), 'stop')).toBe(true);
    expect(maintenanceCommandEnabled(input({ ...running(3), mode: 'completed' }), 'stop')).toBe(true);
  });

  it('the release gate is not part of playback (R2-3): released and closed answer the same', () => {
    const cases: Array<[Parameters<typeof maintenanceCommandEnabled>[1], MaintenanceState, unknown]> = [
      ['start', IDLE, {}], ['next', running(0), undefined], ['back', running(1), undefined],
      ['goto', running(0), { step: 1 }], ['confirm', running(0), { step: 0 }], ['stop', running(0), undefined],
    ];
    const answer = () => cases.map(([c, s, a]) => maintenanceCommandEnabled(input(s), c, a));
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const closed = answer();
    vi.stubGlobal('__RV_RELEASED_GATES__', [MAINTENANCE_AUTHORING_GATE]);
    const open = answer();
    vi.unstubAllGlobals();
    expect(closed).toEqual(open);
    expect(closed.every((e) => e === true)).toBe(true);
  });
});

// ─── descriptors and the door ───────────────────────────────────────────

describe('maintenance.* descriptors (commands-mcp 3/5/6/7)', () => {
  it('list/state read-only; playback runtime commands of class signal, no macro, no undo', () => {
    const descs = createMaintenanceCommandDescriptors();
    expect(descs.map((d) => d.id)).toEqual([...MAINTENANCE_COMMAND_IDS]);
    for (const d of descs) {
      expect(d.scope).toBe('none');
      expect(d.macro).toBeUndefined();
      expect(d.undoLabel).toBeUndefined();
      const read = d.id === 'maintenance.list' || d.id === 'maintenance.state';
      expect(d.readOnly).toBe(read);
      expect(commandClassOf(d)).toBe(read ? 'read' : 'signal');
      if (!read) expect(d.toolClass).toBe('signal');
    }
  });
});

describe('web_query door', () => {
  const plugin = {
    id: 'maintenance',
    getState: () => running(0),
    getProcedures: () => [PROC, OTHER],
    getRuntimeSnapshot: () => null,
    startScenario: vi.fn(),
    nextStep: vi.fn(),
  };
  const viewer = { modes: { activeMode: 'hmi' }, getPlugin: (id: string) => (id === 'maintenance' ? plugin : undefined) } as unknown as RVViewer;
  const tools = new McpCommandTools(() => undefined);
  const parse = async (p: Promise<string>) => JSON.parse(await p);

  beforeEach(() => {
    ensureMaintenanceCommandsRegistered(commandRegistry);
    // The tool attaches its (absent) viewer per call: supply the test viewer instead.
    const attach = commandRegistry.attachViewer.bind(commandRegistry);
    vi.spyOn(commandRegistry, 'attachViewer').mockImplementation((v) => attach(v ?? viewer));
  });
  afterEach(() => { vi.restoreAllMocks(); commandRegistry.attachViewer(undefined); });

  it('accepts maintenance.list and maintenance.state', async () => {
    const list = await parse(tools.webQuery('maintenance.list', '{}'));
    expect(list).toMatchObject({ ok: true });
    expect(list.value.procedures.map((p: { name: string }) => p.name)).toEqual(['Safety instruction', 'Other']);
    expect(list.value.procedures[0].warnings).toEqual(['a warning']);
    expect(list.value.procedures[0].steps[1]).toMatchObject({ title: 'S2', completion: 'ConfirmWarning', actions: [], arrows: [] });
    const state = await parse(tools.webQuery('maintenance.state', '{}'));
    expect(state).toMatchObject({ ok: true, value: { mode: 'stepbystep', procedure: 'Safety instruction', step: 0, stepCount: 4, runtime: false } });
  });

  it('refuses every playback write before it runs', async () => {
    for (const id of ['maintenance.start', 'maintenance.next', 'maintenance.back', 'maintenance.goto', 'maintenance.confirm', 'maintenance.stop']) {
      expect(await parse(tools.webQuery(id, '{}'))).toMatchObject({ ok: false, kind: 'not-read-only', use: 'web_execute' });
    }
    expect(plugin.startScenario).not.toHaveBeenCalled();
    expect(plugin.nextStep).not.toHaveBeenCalled();
  });
});
