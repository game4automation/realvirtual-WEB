// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';

const doc = { id: 'doc_a', name: 'A', path: 'a.glb' };
const project = { id: 'prj', name: 'Project' };
const state = { hasEditor: true, documents: [doc] };
vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({ getSnapshot: () => ({ project, backendKind: 'folder', documents: state.documents }) }),
}));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => ({ getSnapshot: () => ({ dirty: false }) }),
}));

import { ProjectCard } from '../src/core/hmi/projects/ProjectCard';
import { ProjectsDetailPane } from '../src/core/hmi/projects/ProjectsDetailPane';
import { useOpenInEditor } from '../src/core/hmi/projects/open-in-editor-view';
import { getOpenInEditorDirtyAsker } from '../src/core/hmi/projects/document-open-in-editor-asker';
import { createOpenInEditorDescriptor, OPEN_IN_EDITOR_COMMAND } from '../src/core/hmi/projects/document-open-in-editor-command';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ERR_EDITOR_UNAVAILABLE } from '../src/core/editor/rv-editor-guard-core';
import {
  closeProjectsDashboard, getProjectsDashboardSnapshot, openProjectsDashboard,
} from '../src/core/hmi/projects/projects-dashboard-store';

const viewer = {
  modes: {
    activeMode: 'hmi', has: (id: string) => id !== 'editor' || state.hasEditor,
    descriptor: () => ({ runtime: 'detached' }),
  },
} as unknown as RVViewer;
const report = vi.fn();
const defaultAsk = async () => true;
const canAsk = () => true;

function Views({ ask = defaultAsk }: { ask?: () => Promise<boolean> }) {
  const actionsFor = useOpenInEditor(viewer, project, ask, report, canAsk);
  const actions = actionsFor(doc);
  return <>
    <ProjectCard card={{
      key: doc.id, entry: { id: doc.id, name: 'Card A', category: 'custom' },
      tier: 'user', selected: false, onSelect: () => {}, menuActions: actions,
    }} />
    <ProjectsDetailPane title="Document A" actions={actions} />
  </>;
}

function controls() {
  return [...document.querySelectorAll<HTMLElement>(`[data-rv-command-id="${OPEN_IN_EDITOR_COMMAND}"]`)];
}

beforeEach(() => {
  state.hasEditor = true;
  state.documents = [doc];
  report.mockClear();
  commandRegistry.register(createOpenInEditorDescriptor());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  closeProjectsDashboard();
});

describe('Open in editor command views', () => {
  it('menu and detail subscribe to command availability and update the refusal without reopening', async () => {
    const { container } = render(<Views />);
    fireEvent.contextMenu(screen.getByText('Card A'));
    await waitFor(() => expect(controls()).toHaveLength(2));
    const detail = container.querySelector<HTMLButtonElement>('[data-rv-command-id]')!;
    const menu = controls().find(el => el.getAttribute('role') === 'menuitem')!;
    for (const control of [detail, menu]) {
      expect(control.textContent).toBe('Open in editor');
      expect(control.getAttribute('data-rv-button-id')).toBe(OPEN_IN_EDITOR_COMMAND);
    }
    expect(detail.disabled).toBe(false);
    act(() => {
      state.hasEditor = false;
      commandRegistry.register(createOpenInEditorDescriptor()); // Publishes the registry snapshot.
    });
    await waitFor(() => expect(detail.disabled).toBe(true));
    expect(menu.getAttribute('aria-disabled')).toBe('true');
    expect(menu.parentElement?.getAttribute('aria-label')).toBe(ERR_EDITOR_UNAVAILABLE);
    expect(container.textContent).toContain(ERR_EDITOR_UNAVAILABLE);
    act(() => {
      state.documents = [];
      commandRegistry.register(createOpenInEditorDescriptor());
    });
    await waitFor(() => expect(menu.parentElement?.getAttribute('aria-label')).toBe('Unknown document: doc_a.'));
    expect(container.textContent).toContain('Unknown document: doc_a.');
    act(() => {
      state.hasEditor = true;
      state.documents = [doc];
      commandRegistry.register(createOpenInEditorDescriptor());
    });
    await waitFor(() => expect(detail.disabled).toBe(false));
    expect(menu.getAttribute('aria-disabled')).not.toBe('true');
    expect(container.textContent).not.toContain('Unknown document: doc_a.');
  });

  it.each(['menu', 'detail'])('%s invokes the registry and reports a refusal, closing only on opened', async surface => {
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'disabled', reason: 'Refused.' });
    render(<Views />);
    const click = async () => {
      if (surface === 'menu') fireEvent.contextMenu(screen.getByText('Card A'));
      const role = surface === 'menu' ? 'menuitem' : 'button';
      fireEvent.click(screen.getByRole(role, { name: 'Open in editor' }));
      await waitFor(() => expect(execute).toHaveBeenCalled());
    };
    openProjectsDashboard();
    await click();
    await waitFor(() => expect(report).toHaveBeenCalledWith('Refused.'));
    expect(execute).toHaveBeenCalledWith(OPEN_IN_EDITOR_COMMAND, { documentId: doc.id }, { origin: 'ui', viewer });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    execute.mockClear().mockResolvedValue({ ok: true, value: { status: 'dirty-cancelled' } });
    await click();
    expect(getProjectsDashboardSnapshot().open).toBe(true);
    execute.mockClear().mockResolvedValue({ ok: true, value: { status: 'opened' } });
    await click();
    await waitFor(() => expect(getProjectsDashboardSnapshot().open).toBe(false));
  });

  it('keeps a pending question across ask changes, uses the latest ask, and cancels on unmount', async () => {
    let answer!: (value: boolean) => void;
    const firstAsk = vi.fn(() => new Promise<boolean>(resolve => { answer = resolve; }));
    const latestAsk = vi.fn(async () => true);
    const view = render(<Views ask={firstAsk} />);
    const registration = getOpenInEditorDirtyAsker()!;
    let settled = false;
    const first = registration.ask().then(result => { settled = true; return result; });
    view.rerender(<Views ask={latestAsk} />);
    expect(getOpenInEditorDirtyAsker()).toBe(registration);
    await Promise.resolve();
    expect(settled).toBe(false);
    answer(true);
    expect(await first).toBe(true);
    expect(await registration.ask()).toBe(true);
    expect(latestAsk).toHaveBeenCalledOnce();
    view.rerender(<Views ask={() => new Promise<boolean>(() => {})} />);
    const pending = registration.ask();
    view.unmount();
    expect(await pending).toBe(false);
    expect(getOpenInEditorDirtyAsker()).toBeNull();
    const next = render(<Views />);
    expect(await getOpenInEditorDirtyAsker()!.ask()).toBe(true);
    next.unmount();
  });
});
