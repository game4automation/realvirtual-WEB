// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 Phase 3 (F6, SOL #7): the guide stepper in the editor's message panel.
 *
 * In the editor the message panel is alarms-only (`alarmsOnly`). While the in-place
 * test run is active AND the `maintenance.authoringTools` gate is open, a running
 * guide shows its stepper there — also with ZERO findings (the early return). The
 * panel computes the rule itself (`useMaintenanceInEditor` in `use-maintenance-mode`),
 * so the real hook runs here; only `useMaintenanceMode` is stubbed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ErrorStore } from '../src/core/engine/rv-error-store';
import { EventEmitter } from '../src/core/rv-events';
import { MessagePanel } from '../src/core/hmi/MessagePanel';
import { MAINTENANCE_AUTHORING_GATE } from '../src/core/engine/rv-maintenance-components';
import type { RVViewer } from '../src/core/rv-viewer';
import { __resetCollisionAlertStore } from '../src/core/hmi/collision-alert-store';
import { __resetDropAlertStore } from '../src/core/hmi/drop-alert-store';

const guide = vi.hoisted(() => ({ mode: 'stepbystep' as string }));

vi.mock('../src/hooks/use-slot', () => ({ useSlot: () => [] }));
vi.mock('../src/hooks/use-mobile-layout', () => ({ useMobileLayout: () => false }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => ({ top: 0 }) }));
vi.mock('../src/hooks/use-maintenance-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/use-maintenance-mode')>()),
  useMaintenanceMode: () => ({ mode: guide.mode }),
}));
vi.mock('../src/core/hmi/MaintenancePanel', () => ({ MaintenancePanel: () => <div>Guide stepper</div> }));

afterEach(() => {
  cleanup();
  __resetCollisionAlertStore();
  __resetDropAlertStore();
  vi.unstubAllGlobals();
  guide.mode = 'stepbystep';
});

/** A viewer whose runtime flag follows begin/end and emits `editor-test-changed`, like SimulationRuntime. */
function makeViewer() {
  const emitter = new EventEmitter();
  const runtime = { isEditorTestActive: false };
  const viewer = {
    errorStore: new ErrorStore(),
    runtime,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
  } as unknown as RVViewer;
  const setTest = (active: boolean) => {
    runtime.isEditorTestActive = active;
    viewer.emit('editor-test-changed', { active });
  };
  return { viewer, setTest };
}

/** The editor's message panel, as App.tsx mounts it in `mode:editor`. */
function EditorShell() {
  return <MessagePanel alarmsOnly />;
}

function mount(viewer: RVViewer) {
  return render(<ThemeProvider theme={rvDarkTheme}>
    <RVViewerProvider value={viewer}><EditorShell /></RVViewerProvider>
  </ThemeProvider>);
}

describe('guide stepper in the editor test session (plan-2572 F6)', () => {
  it('test active + gate open + zero findings: the stepper is visible, and goes when the test ends', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', [MAINTENANCE_AUTHORING_GATE]);
    const { viewer, setTest } = makeViewer();
    mount(viewer);
    expect(screen.queryByText('Guide stepper')).toBeNull(); // editor, no test run yet

    act(() => setTest(true));
    expect(viewer.errorStore.getCount()).toBe(0);
    expect(screen.getByText('Guide stepper')).toBeTruthy();

    act(() => setTest(false));
    expect(screen.queryByText('Guide stepper')).toBeNull();
  });

  it('editor without a test run: hidden, even with a running guide', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', [MAINTENANCE_AUTHORING_GATE]);
    const { viewer } = makeViewer();
    const { container } = mount(viewer);
    expect(screen.queryByText('Guide stepper')).toBeNull();
    expect(container.querySelector('[data-ar-show]')).toBeNull();
  });

  it('gate closed: hidden although the test run is active', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const { viewer, setTest } = makeViewer();
    mount(viewer);
    act(() => setTest(true));
    expect(screen.queryByText('Guide stepper')).toBeNull();
  });

  it('test active but no guide running: the alarms-only panel renders nothing', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', [MAINTENANCE_AUTHORING_GATE]);
    guide.mode = 'idle';
    const { viewer, setTest } = makeViewer();
    const { container } = mount(viewer);
    act(() => setTest(true));
    expect(screen.queryByText('Guide stepper')).toBeNull();
    expect(container.querySelector('[data-ar-show]')).toBeNull();
  });
});
