// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-776 #20 — the project row's ⋮ item "Regenerate thumbnails" is a VIEW of
 * the registry command `project.regenerateThumbnails`.
 *
 * The host cannot be rendered by a test (it says so itself), so this mounts
 * `ProjectsList` with the host's two production halves —
 * `regenerateThumbnailsMenuState` (the command's rule → disabled + tooltip) and
 * `dispatchRegenerateThumbnails` (dispatch by id) — on a registry of its own.
 * Asserted: the item exists on every row, is disabled with the read-only
 * reason on the bundled demo (and does nothing there), and on a writable
 * project dispatches the command with the row's id. The progress dialog shows
 * the run's count, document and result from the progress store.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react';
import { useState } from 'react';
import { Menu, MenuItem, Tooltip } from '@mui/material';

const sceneHolder = vi.hoisted(() => ({ store: {
  getSnapshot: () => ({ dirty: false }),
  documentIdentity: () => ({ kind: 'document', documentId: 'a' }),
} as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({
  getSceneStore: () => sceneHolder.store,
  initSceneStore: () => sceneHolder.store,
}));

import { ProjectsList } from '../src/core/hmi/projects/ProjectsList';
import { RegenerateThumbnailsDialog, useRegenerateThumbnailErrors } from '../src/core/hmi/projects/RegenerateThumbnailsDialog';
import { ProjectFolderContents, type FolderCardModel } from '../src/core/hmi/projects/ProjectFolderContents';
import { ProjectsDetailPane } from '../src/core/hmi/projects/ProjectsDetailPane';
import { ProjectTree } from '../src/core/hmi/projects/ProjectTree';
import { buildProjectTree, findTreeNode, type ProjectTreeNode } from '../src/core/project/rv-project-tree';
import { selectedDocumentIds } from '../src/core/hmi/projects/document-multi-select';
import {
  treeNodeRegenerateItem, documentCardRegenerateItem, detailRegenerateAction,
  type RegenerateMenuItem, type RegenerateMenuTarget,
} from '../src/core/hmi/projects/regenerate-thumbnail-menu';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  dispatchRegenerateThumbnails,
  dispatchRegenerateDocumentThumbnails,
  documentThumbnailsMenuState,
  READ_ONLY_PROJECT,
  REGENERATE_THUMBNAILS_COMMAND,
  REGENERATE_DOCUMENT_THUMBNAILS_COMMAND,
  regenerateThumbnailsMenuState,
} from '../src/core/thumbnails/rv-thumbnail-regenerate-commands';
import {
  _resetRegenerateProgressForTest,
  beginRegenerateProgress,
  finishRegenerateProgress,
  getRegenerateProgress,
  recordRegenerateResult,
  setRegenerateCurrent,
  setRegenerateTotal,
} from '../src/core/thumbnails/rv-thumbnail-regenerate-progress';
import { DEMO_PROJECT_ID, DEMO_PROJECT_NAME } from '../src/core/project/backends/bundled-backend';
import { resetProjectStore } from '../src/core/project/project-store';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';

const noop = () => {};
const PROJECT_ID = 'prj_fake_documents';
const viewer = { renderer: {}, modes: { activeMode: 'hmi' } } as never;

let project: FakeDocumentProject;
let registry: CommandRegistry;

function mount(onDispatch: (id: string) => void) {
  return render(<ProjectsList
    activeProjectId={PROJECT_ID}
    modeLocked={false}
    onOpenProject={noop}
    onAdd={noop}
    onNew={noop}
    onLocate={noop}
    onRemove={noop}
    onRenameProject={noop}
    onDeleteProject={noop}
    onRegenerateThumbnails={onDispatch}
    regenerateThumbnailsState={(id) => regenerateThumbnailsMenuState(id, viewer, registry)}
    rows={[
      { id: DEMO_PROJECT_ID, name: DEMO_PROJECT_NAME, hint: 'bundled' },
      { id: PROJECT_ID, name: 'Mine', hint: 'browser' },
    ]}
  />);
}

beforeEach(() => {
  localStorage.clear();
  resetProjectStore();
  _resetRegenerateProgressForTest();
  project = installFakeDocumentProject({ documents: ['a', 'b', 'c'].map(id => ({ id, name: id, path: `models/${id}.glb` })) });
  registry = new CommandRegistry();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  project.restore();
  resetProjectStore();
  _resetRegenerateProgressForTest();
});

describe('project row ⋮ — Regenerate thumbnails', () => {
  it('is offered on a writable project and dispatches the command with the row id', async () => {
    const execute = vi.spyOn(registry, 'execute').mockResolvedValue({ ok: true, value: {} });
    mount((id) => { void dispatchRegenerateThumbnails(id, viewer, registry); });

    fireEvent.click(screen.getByLabelText('Project actions for Mine'));
    const item = screen.getByTestId(`project-regenerate-thumbnails-${PROJECT_ID}`);
    expect(item.textContent).toBe('Regenerate thumbnails');
    expect(item.getAttribute('aria-disabled')).toBeNull();

    fireEvent.click(item);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0]).toBe(REGENERATE_THUMBNAILS_COMMAND);
    expect(execute.mock.calls[0]![1]).toEqual({ projectId: PROJECT_ID });
    expect(execute.mock.calls[0]![2]).toMatchObject({ origin: 'ui' });
  });

  it('is disabled on the read-only bundled project, says why, and does nothing', async () => {
    const execute = vi.spyOn(registry, 'execute');
    const onDispatch = vi.fn();
    mount(onDispatch);

    // The bundled row gets a kebab for this verb alone.
    fireEvent.click(screen.getByLabelText(`Project actions for ${DEMO_PROJECT_NAME}`));
    const item = screen.getByTestId(`project-regenerate-thumbnails-${DEMO_PROJECT_ID}`);
    expect(item.getAttribute('aria-disabled')).toBe('true');

    fireEvent.mouseOver(item);
    expect((await screen.findByRole('tooltip')).textContent).toBe(READ_ONLY_PROJECT);

    fireEvent.click(item);
    expect(onDispatch).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('a read-only open project is disabled by the same rule', () => {
    (project.backend as { writable: boolean }).writable = false;
    expect(regenerateThumbnailsMenuState(PROJECT_ID, viewer, registry)).toEqual({ reason: READ_ONLY_PROJECT });
  });
});

describe('RegenerateThumbnailsDialog', () => {
  it('keeps an in-place run and its failure silent', () => {
    render(<RegenerateThumbnailsDialog />);
    act(() => {
      beginRegenerateProgress({ id: PROJECT_ID, name: 'Mine', presentation: 'silent', total: 1 }, noop);
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => { finishRegenerateProgress({ cancelled: false, error: 'Nothing could be rendered.' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the count and the current document, then the result with the failures by name', async () => {
    render(<RegenerateThumbnailsDialog />);
    act(() => {
      beginRegenerateProgress({ id: PROJECT_ID, name: 'Mine' }, noop);
      setRegenerateTotal(12);
      recordRegenerateResult(null);
      recordRegenerateResult(null);
      setRegenerateCurrent('Gantry');
    });
    expect(screen.getByText('Regenerating thumbnails')).toBeTruthy();
    expect(document.getElementById('regenerate-thumbnails-title')?.textContent)
      .toBe('Regenerating thumbnails · Mine · 12 documents');
    expect(screen.getByTestId('regenerate-thumbnails-count').textContent).toBe('3 / 12');
    expect(screen.getByTestId('regenerate-thumbnails-current').textContent).toBe('Gantry');
    expect(screen.getByTestId('regenerate-thumbnails-cancel')).toBeTruthy();

    act(() => {
      recordRegenerateResult({ documentId: 'doc_bad', name: 'Bad', reason: 'The file could not be read.' });
      finishRegenerateProgress({ cancelled: false });
    });
    const result = screen.getByTestId('regenerate-thumbnails-result').textContent ?? '';
    expect(result).toContain('2 written, 1 failed.');
    expect(result).toContain('Bad — The file could not be read.');
    fireEvent.click(screen.getByTestId('regenerate-thumbnails-close'));
  });

  // plan-2578 Codex P3-2 (W9): running and not yet cancelling, the dialog is not
  // forced, so a backdrop click (and Escape) is its Cancel — like the X.
  it.each(['backdrop', 'Escape'] as const)('while running, %s requests the cancel; then the dialog is forced', (way) => {
    const onCancel = vi.fn();
    render(<RegenerateThumbnailsDialog />);
    act(() => {
      beginRegenerateProgress({ id: PROJECT_ID, name: 'Mine' }, onCancel);
      setRegenerateTotal(3);
    });
    const dialog = screen.getByTestId('regenerate-thumbnails-dialog');
    if (way === 'backdrop') fireEvent.click(document.querySelector('.MuiBackdrop-root') as HTMLElement);
    else fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape' });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(getRegenerateProgress().cancelRequested).toBe(true);
    expect(getRegenerateProgress().running).toBe(true);
    // Cancel requested: forced (running-operation) — no X, a second click does nothing.
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.click(document.querySelector('.MuiBackdrop-root') as HTMLElement);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(dialog.isConnected).toBe(true);
  });
});

// Like the existing project-row tests, mount the surfaces with the host's
// production rules and command helpers; the full host requires a live viewer.
function menuState(target: RegenerateMenuTarget) {
  return target.target === 'project'
    ? regenerateThumbnailsMenuState(target.projectId, viewer, registry)
    : documentThumbnailsMenuState(target.projectId, target.ids, viewer, registry);
}

function dispatch(item: RegenerateMenuItem) {
  return item.target === 'project'
    ? dispatchRegenerateThumbnails(item.projectId, viewer, registry)
    : dispatchRegenerateDocumentThumbnails(item.projectId, item.ids, viewer, registry);
}

function action(item: RegenerateMenuItem) {
  return {
    key: item.key, label: item.label, disabled: item.disabled, disabledReason: item.reason,
    onClick: () => { void dispatch(item); },
  };
}

function card(): FolderCardModel {
  return {
    key: 'a', entry: { id: 'a', name: 'Document A', category: 'custom', glbUrl: 'models/a.glb', tags: [] },
    tier: 'user', selected: false, onSelect: noop,
    getMenuActions: () => [action(documentCardRegenerateItem('a', project.project(), menuState)!)],
  };
}

function fixtureTree() {
  return buildProjectTree([{ id: PROJECT_ID, name: 'Mine', kind: 'project', writable: true, files: [
    { path: 'models/a.glb', documentId: 'a' },
    { path: 'models/nested/b.glb', documentId: 'b' },
    { path: 'elsewhere/c.glb', documentId: 'c' },
  ] }]);
}

function TreeMenu({ documentNode }: { documentNode?: ProjectTreeNode }) {
  const [item, setItem] = useState<RegenerateMenuItem | null>(null);
  const roots = fixtureTree();
  const open = (node: ProjectTreeNode) => setItem(treeNodeRegenerateItem(
    findTreeNode(roots, node.path!) ?? node, project.project(), menuState,
  ));
  return <>
    {documentNode
      ? <button onContextMenu={e => { e.preventDefault(); open(documentNode); }}>Document node</button>
      : <ProjectTree roots={roots} onSelect={noop} onContextMenu={open} height={480} />}
    <Menu open={!!item} onClose={() => setItem(null)} anchorReference="anchorPosition" anchorPosition={{ top: 100, left: 100 }}>
      {item && <Tooltip title={item.reason ?? ''} placement="left" disableInteractive>
        <span><MenuItem disabled={item.disabled} onClick={() => {
          if (item.disabled) return;
          void dispatch(item); setItem(null);
        }}>{item.label}</MenuItem></span>
      </Tooltip>}
    </Menu>
  </>;
}

function Feedback() {
  const [message, setMessage] = useState('');
  useRegenerateThumbnailErrors(setMessage);
  return <><div role="status">{message}</div><RegenerateThumbnailsDialog /></>;
}

describe('dashboard regenerate surfaces (plan-2355 §9.4)', () => {
  it.each([
    ['Mine', REGENERATE_THUMBNAILS_COMMAND, { projectId: PROJECT_ID }],
    ['models', REGENERATE_DOCUMENT_THUMBNAILS_COMMAND, { projectId: PROJECT_ID, documentIds: ['b', 'a'] }],
  ] as const)('tree %s opens and dispatches its command target', async (name, command, args) => {
    const execute = vi.spyOn(registry, 'execute').mockResolvedValue({ ok: true, value: {} });
    render(<TreeMenu />);
    fireEvent.contextMenu((await screen.findByText(name)).closest('[role="treeitem"]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate thumbnails' }));
    expect(execute).toHaveBeenCalledExactlyOnceWith(command, args, { origin: 'ui', viewer });
  });

  it('the document node offers the single-document command', () => {
    const execute = vi.spyOn(registry, 'execute').mockResolvedValue({ ok: true, value: {} });
    render(<TreeMenu documentNode={findTreeNode(fixtureTree(), `${PROJECT_ID}/models/a.glb`)!} />);
    fireEvent.contextMenu(screen.getByText('Document node'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate thumbnail' }));
    expect(execute).toHaveBeenCalledExactlyOnceWith(REGENERATE_DOCUMENT_THUMBNAILS_COMMAND,
      { projectId: PROJECT_ID, documentIds: ['a'] }, { origin: 'ui', viewer });
  });

  it('a tree row with only a disabled regenerate opens and its tooltip equals the command refusal', async () => {
    (project.backend as { writable: boolean }).writable = false;
    const execute = vi.spyOn(registry, 'execute');
    render(<TreeMenu />);
    fireEvent.contextMenu((await screen.findByText('Mine')).closest('[role="treeitem"]')!);
    const item = screen.getByRole('menuitem', { name: 'Regenerate thumbnails' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.mouseOver(item.parentElement!);
    const refusal = await registry.execute(REGENERATE_THUMBNAILS_COMMAND, { projectId: PROJECT_ID }, { origin: 'ui', viewer });
    expect(refusal.ok).toBe(false);
    expect((await screen.findByRole('tooltip')).textContent).toBe(!refusal.ok ? refusal.reason : '');
    execute.mockClear();
    fireEvent.click(item);
    expect(execute).not.toHaveBeenCalled();
  });

  it('document grid card right-click dispatches exactly [id], reading state only when opened', () => {
    const execute = vi.spyOn(registry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const model = card();
    const getActions = vi.spyOn(model, 'getMenuActions');
    render(<ProjectFolderContents cards={[model]} />);
    expect(getActions).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByText('Document A').closest('[role="button"]')!);
    expect(getActions).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate thumbnail' }));
    expect(execute).toHaveBeenCalledExactlyOnceWith(REGENERATE_DOCUMENT_THUMBNAILS_COMMAND,
      { projectId: PROJECT_ID, documentIds: ['a'] }, { origin: 'ui', viewer });
  });

  it('card state reflects a read-only change after rendering; tooltip equals document command refusal', async () => {
    render(<ProjectFolderContents cards={[card()]} />);
    (project.backend as { writable: boolean }).writable = false;
    fireEvent.contextMenu(screen.getByText('Document A').closest('[role="button"]')!);
    const item = screen.getByRole('menuitem', { name: 'Regenerate thumbnail' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.mouseOver(item.parentElement!);
    const refusal = await registry.execute(REGENERATE_DOCUMENT_THUMBNAILS_COMMAND,
      { projectId: PROJECT_ID, documentIds: ['a'] }, { origin: 'ui', viewer });
    expect(refusal.ok).toBe(false);
    expect((await screen.findByRole('tooltip')).textContent).toBe(!refusal.ok ? refusal.reason : '');
    const execute = vi.spyOn(registry, 'execute');
    fireEvent.click(item);
    expect(execute).not.toHaveBeenCalled();
  });

  it('multi-select detail offers Regenerate thumbnails (3) and dispatches all three selected ids', () => {
    const execute = vi.spyOn(registry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const selection = { kind: 'documents' as const, documentIds: ['a', 'b', 'c'] };
    const item = detailRegenerateAction({ kind: selection.kind, documentIds: selectedDocumentIds(selection) }, project.project(), menuState)!;
    render(<ProjectsDetailPane title="3 documents" stack={{ names: ['a', 'b', 'c'] }} actions={[action(item)]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate thumbnails (3)' }));
    expect(execute).toHaveBeenCalledExactlyOnceWith(REGENERATE_DOCUMENT_THUMBNAILS_COMMAND,
      { projectId: PROJECT_ID, documentIds: ['a', 'b', 'c'] }, { origin: 'ui', viewer });
  });

  it.each(['throw', 'writer failure'] as const)('a silent %s shows its reason on the dashboard message line without a dialog', kind => {
    render(<Feedback />);
    act(() => beginRegenerateProgress({ id: PROJECT_ID, name: 'Mine', presentation: 'silent', total: 1 }, noop));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      if (kind === 'writer failure') recordRegenerateResult({ documentId: 'a', name: 'a', reason: 'Nothing could be rendered.' });
      finishRegenerateProgress({ cancelled: false, error: kind === 'throw' ? 'Nothing could be rendered.' : null });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Nothing could be rendered.');
  });

  it('single-document dialog uses singular wording and the count', () => {
    render(<RegenerateThumbnailsDialog />);
    act(() => beginRegenerateProgress({ id: PROJECT_ID, name: 'Mine', total: 1 }, noop));
    expect(document.getElementById('regenerate-thumbnails-title')?.textContent)
      .toBe('Regenerating thumbnail · Mine · 1 document');
  });
});
