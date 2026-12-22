// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 F10 — the MaintenancePanel is a view of the `maintenance.*` commands
 * (commands-mcp 1/2): every start / navigation / confirm / exit dispatches through the
 * registry with origin `ui`, the UI start passes `resume:true` explicitly, and a disabled
 * button shows the same text an agent gets as refusal.
 *
 * Customer regression (R2-3): with the release gate `maintenance.authoringTools` closed,
 * an existing guide still runs end to end — tile event → dialog → steps → exit.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Object3D, Scene } from 'three';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { MaintenancePanel, confirmAndAdvance } from '../src/core/hmi/MaintenancePanelBody';
import { MaintenancePlugin } from '../src/plugins/demo/maintenance-plugin';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { MAINTENANCE_BARRIER_HINT } from '../src/core/hmi/maintenance-commands';
import { saveMaintenanceProgress } from '../src/core/hmi/maintenance-progress-store';
import { EventEmitter } from '../src/core/rv-events';
import type { CompletionType, MaintenanceProcedure, MaintenanceStep } from '../src/core/maintenance-parser';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

function step(index: number, completionType: CompletionType): MaintenanceStep {
  return {
    index, title: `Step ${index + 1}`, instruction: '', warningNote: '', icon: 'build', severity: 'Info',
    camera: null, cameraDuration: 0.8, highlightPaths: [], checkboxLabel: `Done ${index + 1}`,
    completionType, estimatedMinutes: 0, actions: [],
  };
}

const PROC: MaintenanceProcedure = {
  name: 'Safety instruction 2', estimatedMinutes: 0, warnings: [],
  steps: [step(0, 'Checkbox'), step(1, 'ConfirmWarning'), step(2, 'Observation')],
};

function setup(): { viewer: RVViewer; plugin: MaintenancePlugin } {
  const emitter = new EventEmitter();
  let plugin: MaintenancePlugin | null = null;
  const viewer = {
    scene: new Scene(),
    modes: { activeMode: 'hmi' },
    runtime: { isEditorTestActive: false },
    setSimulationPaused: vi.fn(),
    getPlugin: (id: string) => (id === 'maintenance' ? plugin : undefined),
    getPlugins: () => [],
    clearHighlight: vi.fn(),
    registry: { getNode: () => new Object3D() },
    highlighter: { setAuxEmphasis: vi.fn(), flash: vi.fn(), clearFlash: vi.fn() },
    markRenderDirty: vi.fn(),
    animateCameraTo: vi.fn(),
    uiRegistry: { register: vi.fn(), unregister: vi.fn() },
    on: emitter.on.bind(emitter), off: emitter.off.bind(emitter),
    once: emitter.once.bind(emitter), emit: emitter.emit.bind(emitter),
  } as unknown as RVViewer;
  plugin = new MaintenancePlugin();
  plugin.onModelLoaded({} as LoadResult, viewer);
  (plugin as unknown as { _procedures: MaintenanceProcedure[] })._procedures = [PROC];
  render(<RVViewerProvider value={viewer}><MaintenancePanel /></RVViewerProvider>);
  return { viewer, plugin };
}

const byCommand = (id: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(`[data-rv-command-id="${id}"]`)];

/** Click and let the dispatched command (and its re-render) settle. */
async function click(el: Element): Promise<void> {
  // The implementations load on mount (lazy impl): wait until the control is enabled.
  await vi.waitFor(() => expect((el as HTMLButtonElement).disabled ?? false).toBe(false));
  await act(async () => { fireEvent.click(el); await new Promise((r) => setTimeout(r, 0)); });
}

let execute: { mock: { calls: unknown[][] } };

beforeEach(() => {
  localStorage.clear();
  // Customer build: the authoring gate is closed — playback must not care (R2-3).
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  execute = vi.spyOn(commandRegistry, 'execute');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const dispatched = (): Array<[string, unknown, string]> =>
  execute.mock.calls.map((c: unknown[]) => [c[0] as string, c[1], (c[2] as { origin: string }).origin]);

describe('MaintenancePanel dispatches maintenance.* (F10)', () => {
  it('tile → dialog → steps → exit, every action through the registry with origin ui', async () => {
    const { viewer, plugin } = setup();
    // The tile's action (MaintenanceMessages): open the dialog of the procedure.
    await act(async () => { viewer.emit('enter-maintenance', { procedure: PROC.name }); });
    expect(plugin.getState().mode).toBe('dialog');

    await click(screen.getByText('Start Step-by-Step'));
    expect(dispatched()[0]).toEqual(['maintenance.start', { procedure: PROC.name, mode: 'stepbystep', resume: true }, 'ui']);
    expect(plugin.getState()).toMatchObject({ mode: 'stepbystep', currentStep: 0 });

    // Checkbox step: confirm, then next.
    await click(screen.getByLabelText('Done 1'));
    expect(dispatched().slice(1, 3)).toEqual([['maintenance.confirm', { step: 0 }, 'ui'], ['maintenance.next', undefined, 'ui']]);
    expect(plugin.getState()).toMatchObject({ currentStep: 1, stepResults: ['pass', null, null] });

    // ConfirmWarning barrier: Next disabled with the MCP refusal text.
    const next = screen.getByTestId('maintenance-next');
    expect(next).toHaveProperty('disabled', true);
    expect(commandRegistry.enabled('maintenance.next', undefined, viewer)).toEqual({ reason: MAINTENANCE_BARRIER_HINT });
    expect(screen.getByTestId('maintenance-barrier-hint').textContent).toBe(MAINTENANCE_BARRIER_HINT);
    expect(screen.getByTestId('maintenance-step-2').getAttribute('aria-disabled')).toBe('true');

    await click(screen.getByLabelText('Done 2'));
    expect(plugin.getState()).toMatchObject({ currentStep: 2, stepResults: ['pass', 'pass', null] });

    // Prev and the stepper jump.
    await click(screen.getByText('Prev'));
    expect(dispatched().at(-1)).toEqual(['maintenance.back', undefined, 'ui']);
    expect(plugin.getState().currentStep).toBe(1);
    await click(screen.getByTestId('maintenance-step-2'));
    expect(dispatched().at(-1)).toEqual(['maintenance.goto', { step: 2 }, 'ui']);
    expect(plugin.getState().currentStep).toBe(2);

    // Observation "Got it" (label Done 3) finishes the guide → summary.
    await click(screen.getByText('Done 3'));
    expect(dispatched().slice(-2)).toEqual([['maintenance.confirm', { step: 2 }, 'ui'], ['maintenance.next', undefined, 'ui']]);
    expect(plugin.getState().mode).toBe('completed');

    await click(screen.getByText('Back to Overview'));
    expect(dispatched().at(-1)).toEqual(['maintenance.stop', undefined, 'ui']);
    expect(plugin.getState().mode).toBe('idle');
    // No direct plugin call bypassed the registry: every state change above came from a dispatch.
    expect(dispatched().every(([, , origin]) => origin === 'ui')).toBe(true);
  });

  it('the UI start resumes saved progress (resume:true); Cancel dispatches stop', async () => {
    saveMaintenanceProgress(PROC.name, ['pass', 'pass', null], 2);
    const { viewer, plugin } = setup();
    await act(async () => { viewer.emit('enter-maintenance', { procedure: PROC.name }); });
    await click(screen.getByText('Start Step-by-Step'));
    expect(plugin.getState().currentStep).toBe(2);
    await click(byCommand('maintenance.stop')[0]);
    expect(plugin.getState().mode).toBe('idle');

    await act(async () => { viewer.emit('enter-maintenance', { procedure: PROC.name }); });
    await click(screen.getByText('Cancel'));
    expect(dispatched().at(-1)).toEqual(['maintenance.stop', undefined, 'ui']);
    expect(plugin.getState().mode).toBe('idle');
  });
});

// ─── post-impl W2: a stale confirm never advances the now-active step ──────

const CAM = { px: 1, py: 1, pz: 1, tx: 0, ty: 0, tz: 0 };
const CAM_PROC: MaintenanceProcedure = {
  name: 'Camera guide', estimatedMinutes: 0, warnings: [],
  steps: [0, 1, 2].map((i) => ({ ...step(i, 'Checkbox'), camera: CAM })),
};

/** A host without the panel: the camera only arrives when the test emits it. */
function cameraHost(): { viewer: RVViewer; plugin: MaintenancePlugin } {
  const emitter = new EventEmitter();
  let plugin: MaintenancePlugin | null = null;
  const viewer = {
    scene: new Scene(),
    modes: { activeMode: 'hmi' },
    runtime: { isEditorTestActive: false },
    setSimulationPaused: vi.fn(),
    getPlugin: (id: string) => (id === 'maintenance' ? plugin : undefined),
    getPlugins: () => [],
    clearHighlight: vi.fn(),
    registry: { getNode: () => new Object3D() },
    highlighter: { setAuxEmphasis: vi.fn(), flash: vi.fn(), clearFlash: vi.fn() },
    markRenderDirty: vi.fn(),
    animateCameraTo: vi.fn(),
    uiRegistry: { register: vi.fn(), unregister: vi.fn() },
    on: emitter.on.bind(emitter), off: emitter.off.bind(emitter),
    once: emitter.once.bind(emitter), emit: emitter.emit.bind(emitter),
  } as unknown as RVViewer;
  plugin = new MaintenancePlugin();
  plugin.onModelLoaded({} as LoadResult, viewer);
  (plugin as unknown as { _procedures: MaintenanceProcedure[] })._procedures = [CAM_PROC];
  return { viewer, plugin };
}

async function atStepOneWithCameraFlying(): Promise<{ viewer: RVViewer; plugin: MaintenancePlugin }> {
  const host = cameraHost();
  await host.plugin.startScenario(CAM_PROC, 'stepbystep', { resume: false });
  host.viewer.emit('camera-animation-done', undefined);
  await host.plugin.nextStep();
  expect(host.plugin.getState()).toMatchObject({ currentStep: 1, isCameraAnimating: true });
  return host;
}

describe('MaintenancePanel confirm + auto-next (post-impl W2)', () => {
  it('confirm, then Back before the camera arrived: the guide stays at the step the user went to', async () => {
    const { viewer, plugin } = await atStepOneWithCameraFlying();
    const pending = confirmAndAdvance(viewer, 1);
    await vi.waitFor(() => expect(plugin.getState().stepResults[1]).toBe('pass'));
    await plugin.prevStep();
    expect(plugin.getState().currentStep).toBe(0);
    viewer.emit('camera-animation-done', undefined);
    await pending;
    expect(plugin.getState().currentStep).toBe(0);
    expect(dispatched().map(([id]) => id)).not.toContain('maintenance.next');
  });

  it('confirm, then stop and restart at the same step: the stale confirm does not advance', async () => {
    const { viewer, plugin } = await atStepOneWithCameraFlying();
    const pending = confirmAndAdvance(viewer, 1);
    await vi.waitFor(() => expect(plugin.getState().stepResults[1]).toBe('pass'));
    plugin.exitMaintenance();
    await plugin.startScenario(CAM_PROC, 'stepbystep', { resume: false, step: 1 });
    expect(plugin.getState()).toMatchObject({ mode: 'stepbystep', currentStep: 1 });
    viewer.emit('camera-animation-done', undefined);
    await pending;
    expect(plugin.getState()).toMatchObject({ mode: 'stepbystep', currentStep: 1 });
    expect(dispatched().map(([id]) => id)).not.toContain('maintenance.next');
  });

  it('an undisturbed confirm still advances once the camera arrived', async () => {
    const { viewer, plugin } = await atStepOneWithCameraFlying();
    const pending = confirmAndAdvance(viewer, 1);
    await vi.waitFor(() => expect(plugin.getState().stepResults[1]).toBe('pass'));
    viewer.emit('camera-animation-done', undefined);
    await pending;
    expect(plugin.getState().currentStep).toBe(2);
  });
});
