// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 10, item 2 — Thomas: "Projects must NEVER pop up in front
 * of a restored model." In real Chromium, with the real dashboard and the real
 * startup gate (`useStartupProjectsOpen`, the hook `ProjectsDashboardHost`
 * runs): while the boot is still restoring nothing opens; a restored model
 * keeps the dashboard closed; only a really empty start opens it.
 *
 * The boot's outcome is set through `boot-document-outcome.ts`, exactly as
 * `applyStartModel` sets it (pending first, then restored / empty) — a full
 * viewer boot is not needed to prove the gate's order. The boot's own
 * classification (restored / empty / pending, the Firebase load, the deferred
 * CONNECT restore) is covered by `tests/boot-start-model-outcome.test.ts`.
 * Both orders are covered (outcome before and after the host mounts), and a
 * remount of the host never takes the boot's one verdict again.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../../src/core/rv-viewer';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../../src/core/hmi/ui-panel-commands';
import { HMIShell } from '../../src/core/hmi/HMIShell';
import { ProjectsDashboard } from '../../src/core/hmi/projects/ProjectsDashboard';
import { closeProjectsDashboard, getProjectsDashboardSnapshot, openProjectsDashboard, resetProjectsDashboardForTests } from '../../src/core/hmi/projects/projects-dashboard-store';
import { openProjectsWhenBootSettled, resetBootDocumentOutcomeForTests, setBootDocumentOutcome } from '../../src/core/hmi/projects/boot-document-outcome';
import { useStartupProjectsOpen, type StartupRestoreFailure } from '../../src/core/hmi/projects/use-startup-projects-open';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { registerCoreWindows } from '../../src/core/hmi/core-window-openers';
import type { RvExtrasEditorPlugin } from '../../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { activateContext, deactivateContext } from '../../src/core/hmi/ui-context-store';
import { _resetWindowStack } from '../../src/core/hmi/window-stack';

const pluginStub = {
  getSnapshot: () => ({ showInspector: false, selectedNodePath: null, selectedNode: null, settingsOpen: false }),
  getSelectedNode: () => null, clearSelection: () => {}, subscribe: () => () => {}, panelOpen: false,
} as unknown as RvExtrasEditorPlugin;

let release: (() => void) | null = null;
function makeViewer(): RVViewer {
  const viewer = {
    leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined, registry: null,
    documentOpenId: 1, currentModelRoot: null, on: () => () => {},
  } as unknown as RVViewer;
  release = registerCoreWindows(viewer, pluginStub);
  return viewer;
}

type Presented = { projectId: string; text: string };
interface GateProps {
  startDocument?: string | null;
  modeLocked?: boolean;
  /** The last session's project did not come back (plan-702 Punkt 3). */
  failure?: StartupRestoreFailure | null;
  onNotice?: (notice: Presented) => void;
  onWarning?: (warning: Presented) => void;
}

/** The startup gate as the dashboard host runs it (no failed project restore and no start document unless given). */
function StartupGate({ startDocument = null, modeLocked = false, failure = null, onNotice = () => {}, onWarning = () => {} }: GateProps) {
  useStartupProjectsOpen({
    modeLocked,
    readRestoreFailure: () => failure,
    readProjectStartDocument: () => startDocument,
    onRestoreNotice: onNotice,
    onRestoreWarning: onWarning,
  });
  return null;
}

function mount(viewer: RVViewer, gate: GateProps = {}) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <HMIShell>
          <StartupGate {...gate} />
          <ProjectsDashboard title="Projects"><div>cards</div></ProjectsDashboard>
        </HMIShell>
      </RVViewerProvider>
    </ThemeProvider>,
  );
}

const dashboardShown = () => {
  const region = document.querySelector('[role=region][aria-label=Projects]') as HTMLElement | null;
  return !!region && getComputedStyle(region).display !== 'none';
};
/** Let effects and a few frames run: an open would have happened by now. */
const settle = () => act(async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => requestAnimationFrame(() => r()));
});

describe('Projects never pops up over a restored model (plan-2578 fix 10)', () => {
  beforeEach(() => {
    activateContext('mode:viewer');
    resetProjectsDashboardForTests();
    resetBootDocumentOutcomeForTests();
    ensureUiPanelCommandsRegistered(commandRegistry);
  });
  afterEach(() => {
    cleanup(); release?.(); release = null;
    _resetWindowStack(); resetProjectsDashboardForTests(); resetBootDocumentOutcomeForTests();
    deactivateContext('mode:viewer');
  });

  it('restored model → Projects stays closed', async () => {
    setBootDocumentOutcome('pending');
    mount(makeViewer());
    await settle();
    // Still restoring: no verdict yet, nothing in front of the model that is arriving.
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(dashboardShown()).toBe(false);
    act(() => { setBootDocumentOutcome('restored'); });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(dashboardShown()).toBe(false);
    // Once decided, a later outcome change (a document switch) never opens it either.
    act(() => { setBootDocumentOutcome('empty'); });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
  });

  it('really empty → Projects opens', async () => {
    setBootDocumentOutcome('pending');
    mount(makeViewer());
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    act(() => { setBootDocumentOutcome('empty'); });
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(true));
    await waitFor(() => expect(dashboardShown()).toBe(true));
  });

  // Order: the boot may finish before the lazy dashboard host mounts.
  it('outcome before mount: restored → Projects stays closed', async () => {
    setBootDocumentOutcome('pending');
    setBootDocumentOutcome('restored');
    mount(makeViewer());
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(dashboardShown()).toBe(false);
  });

  it('outcome before mount: empty → Projects opens', async () => {
    setBootDocumentOutcome('pending');
    setBootDocumentOutcome('empty');
    mount(makeViewer());
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(true));
  });

  // The host unmounts in Viewer mode and mounts again: the one verdict of the
  // boot must not be taken a second time.
  it('remount after an empty start does not open Projects again', async () => {
    setBootDocumentOutcome('pending');
    const first = mount(makeViewer());
    act(() => { setBootDocumentOutcome('empty'); });
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(true));
    act(() => { closeProjectsDashboard(); });
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    first.unmount();
    mount(makeViewer());
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
  });

  it('remount while still restoring keeps waiting, then stays shut on restored', async () => {
    setBootDocumentOutcome('pending');
    const first = mount(makeViewer());
    await settle();
    first.unmount();
    mount(makeViewer());
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    act(() => { setBootDocumentOutcome('restored'); });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
  });

  // Codex round 2, finding 2: a CONNECT project names a start document but has no
  // active one; the switch unloaded the fallback and the boot confirmed `empty`.
  // The stale configuration hint must not leave a blank viewer without Projects.
  it('confirmed empty start beats a configured start document → Projects opens', async () => {
    setBootDocumentOutcome('pending');
    mount(makeViewer(), { startDocument: 'models/Line.glb' });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    act(() => { setBootDocumentOutcome('empty'); });
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(true));
  });

  it('confirmed empty start: a kiosk (mode locked) still stays shut', async () => {
    setBootDocumentOutcome('pending');
    mount(makeViewer(), { startDocument: 'models/Line.glb', modeLocked: true });
    act(() => { setBootDocumentOutcome('empty'); });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
  });

  // Codex round 2, finding 3: the boot routing's own open and the host's gate
  // share one decision; neither opens before every restore settled.
  it('boot routing asked for Projects while a CONNECT restore runs: restored → stays shut', async () => {
    setBootDocumentOutcome('pending');
    mount(makeViewer());
    const opened = openProjectsWhenBootSettled({ whenReleased: () => Promise.resolve(), open: () => openProjectsDashboard() });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    act(() => { setBootDocumentOutcome('restored'); });
    await expect(opened).resolves.toBe(false);
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(dashboardShown()).toBe(false);
  });

  it('boot routing asked for Projects while a CONNECT restore runs: empty → opens', async () => {
    setBootDocumentOutcome('pending');
    mount(makeViewer());
    const opened = openProjectsWhenBootSettled({ whenReleased: () => Promise.resolve(), open: () => openProjectsDashboard() });
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    act(() => { setBootDocumentOutcome('empty'); });
    await expect(opened).resolves.toBe(true);
    await waitFor(() => expect(dashboardShown()).toBe(true));
  });

  // Codex round 3, finding 3: when the boot routing asked for Projects, its waiter takes the
  // open/shut verdict, but the host's gate still presents a failed project restore.
  const FAILURE: StartupRestoreFailure = { projectId: 'p-lost', projectName: 'Lost line', reason: 'permission' };

  it('boot routing asked for Projects, restore failed, nothing restored → warning and the project LIST', async () => {
    const onNotice = vi.fn();
    const onWarning = vi.fn();
    setBootDocumentOutcome('pending');
    const opened = openProjectsWhenBootSettled({ whenReleased: () => Promise.resolve(), open: () => openProjectsDashboard() });
    mount(makeViewer(), { failure: FAILURE, onNotice, onWarning });
    await settle();
    expect(onWarning).not.toHaveBeenCalled();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    act(() => { setBootDocumentOutcome('empty'); });
    await expect(opened).resolves.toBe(true);
    await waitFor(() => expect(onWarning).toHaveBeenCalledTimes(1));
    expect(onWarning.mock.calls[0][0].projectId).toBe('p-lost');
    expect(onNotice).not.toHaveBeenCalled();
    await waitFor(() => expect(getProjectsDashboardSnapshot().view).toBe('projects'));
    await waitFor(() => expect(dashboardShown()).toBe(true));
  });

  it('boot routing asked for Projects, restore failed, a model restored → notice, Projects stays closed', async () => {
    const onNotice = vi.fn();
    const onWarning = vi.fn();
    setBootDocumentOutcome('pending');
    const opened = openProjectsWhenBootSettled({ whenReleased: () => Promise.resolve(), open: () => openProjectsDashboard() });
    mount(makeViewer(), { failure: FAILURE, onNotice, onWarning });
    await settle();
    act(() => { setBootDocumentOutcome('restored'); });
    await expect(opened).resolves.toBe(false);
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    expect(onNotice.mock.calls[0][0].projectId).toBe('p-lost');
    expect(onWarning).not.toHaveBeenCalled();
    await settle();
    expect(getProjectsDashboardSnapshot().open).toBe(false);
    expect(dashboardShown()).toBe(false);
  });

  it('boot-request failure presentation happens once per session, not again on a remount', async () => {
    const onNotice = vi.fn();
    setBootDocumentOutcome('pending');
    void openProjectsWhenBootSettled({ whenReleased: () => Promise.resolve(), open: () => openProjectsDashboard() });
    const first = mount(makeViewer(), { failure: FAILURE, onNotice });
    act(() => { setBootDocumentOutcome('restored'); });
    await waitFor(() => expect(onNotice).toHaveBeenCalledTimes(1));
    first.unmount();
    mount(makeViewer(), { failure: FAILURE, onNotice });
    await settle();
    expect(onNotice).toHaveBeenCalledTimes(1);
  });
});