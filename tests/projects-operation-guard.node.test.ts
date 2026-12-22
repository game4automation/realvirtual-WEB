// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareOpen, currentOpenIntent, documentOpenContext, assertOwns, owns, OpenSupersededError } from '../src/core/engine/rv-document-open';
import { LoadAbortedError } from '../src/core/engine/rv-scene-loader';
import { authoredDocumentBase } from '../src/core/editor/active-asset-store';
import { pickAndAddFolder, runDashboardOpenChain } from '../src/core/hmi/projects/dashboard-open-chain';
import { reportOpenFailure } from '../src/core/hmi/open-failure-report';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { _resetStoreForTests } from '../src/core/hmi/instruction-store';
import { rowOpenBackend } from '../src/core/hmi/projects/bundled-project-rows';
import { switchProjectThenUnload } from '../src/core/hmi/projects/unload-after-project-switch';
import { WORKSPACE_DEFAULT_PROJECT_ID } from '../src/core/project/rv-workspace-default';

// Execute the host's actual callbacks without booting its viewer/private plugins.
// Keeping their composition intact catches nested runVerb calls that unit tests
// of the individual folder/open helpers cannot see.
const source = ts.createSourceFile('host.tsx', [
  readFileSync(new URL('../src/core/hmi/projects/dashboard-operations.tsx', import.meta.url), 'utf8'),
  readFileSync(new URL('../src/core/hmi/projects/ProjectsDashboardHost.tsx', import.meta.url), 'utf8'),
].join('\n'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const referenceFieldsSource = readFileSync(new URL(
  '../src/core/hmi/projects/rv-dashboard-reference-fields.ts', import.meta.url), 'utf8');
const names = new Set([
  'runVerb', 'openProject', 'handleOpenProject', 'finishProjectOpen', 'addProjectFolder', 'handleAdd',
  'handleAddPick', 'handleLocate', 'handlePackWithLibraries',
  'openDocumentRow', 'openModel', 'runOpenChain', 'openRecent',
]);
const declarations: string[] = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && names.has(node.name.getText(source))) {
    declarations.push(`const ${node.getText(source)};`);
  } else if (ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text)) {
    declarations.push(node.getText(source).replace(/^export\s+/, ''));
  }
  ts.forEachChild(node, visit);
}
visit(source);
const executable = ts.transpileModule(declarations.join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function setup() {
  const dir = { name: 'Plant' };
  const manifest = { id: 'plant', name: 'Plant', documents: [{ id: 'same', path: 'same', name: 'Same' }] };
  const operationRef = { current: false };
  // The adopted backend: a NEW object per successful open, like `_adoptProject`,
  // so the host's `switchProjectThenUnload` sees a real switch.
  let backend: object = {};
  const store = {
    openProjectFolder: vi.fn(async () => { backend = {}; return true; }),
    getProject: () => manifest,
    getBackend: () => backend,
  };
  // 2026-11-13: a successful switch unloads the model it left.
  const unloadForProjectSwitch = vi.fn(async () => ({ unloaded: true, previousDoc: null }));
  const sceneStore = { unloadForProjectSwitch, getSnapshot: () => ({ busy: false }) };
  const deps = {
    useCallback: (fn: unknown) => fn,
    viewer: { modes: { activeMode: 'planner' } },
    getSceneStore: () => sceneStore,
    switchProjectThenUnload, prepareOpen, currentOpenIntent, documentOpenContext, assertOwns, owns, OpenSupersededError,
    pickAndAddFolder, sceneStore, dirtyGuardRef: { current: null }, trySwitch: vi.fn(), openChainDeps: vi.fn(),
    runDashboardOpenChain, setRecentBusy: vi.fn(), readDocumentMode: vi.fn(), openRecentEntry: vi.fn(), forgetRecent: vi.fn(),
    closeProjectsDashboard: vi.fn(), getOpenDocumentBase: () => null, authoredDocumentBase,
    isDocumentAlreadyOpen: () => true, sameDocumentBase: () => true, projectDocumentBase: vi.fn(),
    operationRef, store, busy: false,
    hasReportedOpenFailure: vi.fn(() => false),
    setSuccessMessage: vi.fn(), setMessage: vi.fn(), setOperationLabel: vi.fn(),
    project: { project: null, backendKind: null }, linked: [manifest],
    setProjectsView: vi.fn(), setRowState: vi.fn(), refreshLinked: vi.fn(async () => {}),
    DEMO_PROJECT_ID: 'demo',
    // plan-2331: the open verb names the backend through the bundled registry rows.
    bundledProjects: [] as Array<{ projectId: string }>,
    rowOpenBackend,
    resolveLinkedOpen: vi.fn(),
    openProjectById: vi.fn(async () => { backend = {}; return 'opened'; }),
    pickFolder: vi.fn(async () => dir),
    getAddJobSnapshot: () => ({ status: 'idle' }),
    verdictForAdd: vi.fn(async () => ({ kind: 'project', manifest, probe: {} })),
    readManifest: vi.fn(async () => ({ project: manifest })),
    // plan-778: Locate's verdict is the shared `locateProjectFolder` (it replaced
    // the host's own probeAddTarget + readManifest pair); same answer, by id.
    locateProjectFolder: vi.fn(async (id: string) => (manifest.id === id
      ? { kind: 'ok', project: manifest }
      : { kind: 'mismatch', project: manifest, found: { id: manifest.id, name: manifest.name }, expected: { id, label: id }, message: 'mismatch' })),
    // plan-778 review U6: the pre-778 manifest refusal runs first.
    probeAddTarget: vi.fn(async () => ({ hasManifest: true, manifestBroken: false, childProjectFolders: [] as string[] })),
    getLibraryProjectLoader: () => null, REALVIRTUAL_LIBRARY_PROJECT_ID: 'prj_realvirtual_library',
    relinkProject: vi.fn(async () => {}), unlinkProject: vi.fn(async () => {}),
    forgetProjectTraces: vi.fn(async () => {}),
    startProjectOp: vi.fn(), resetProjectOpProgress: vi.fn(),
    // plan-2394: the CONNECT list source the open verb consults (no CONNECT row in these tests).
    connectRows: { status: 'unavailable', rows: [] }, refreshConnectRows: vi.fn(async () => {}),
    preferredConnectFolderId: vi.fn(async () => null),
    connectFolderIdOfRow: () => null, openConnectRow: vi.fn(),
    connectFolderOf: () => null,
    window: { confirm: () => true, showDirectoryPicker: vi.fn((_opts?: unknown): Promise<unknown> => Promise.resolve(dir)) },
  };
  const callbacks = new Function(...Object.keys(deps), `${executable}\n
    return { handleAddPick, handleAdd, handleLocate, handleOpenProject, handlePackWithLibraries,
      openDocumentRow, openModel, runOpenChain, openRecent };`)(...Object.values(deps));
  return { ...deps, ...callbacks, dir, unloadForProjectSwitch };
}

describe('dashboard project operation guard', () => {
  afterEach(() => { clearAllProblems(); _resetStoreForTests(); });

  it('cancelling Add leaves the in-flight document in charge', async () => {
    const h = setup();
    const running = documentOpenContext('loading');
    h.pickFolder.mockResolvedValueOnce(null);
    h.handleAddPick();
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.verdictForAdd).not.toHaveBeenCalled();
    expect(owns(running)).toBe(true);
  });

  it.each([false, true])('Add shows a fallback only for an unreported refusal (reported: %s)', async reported => {
    const h = setup();
    h.store.openProjectFolder.mockResolvedValueOnce(false);
    h.hasReportedOpenFailure.mockReturnValueOnce(reported);
    h.handleAdd(h.dir);
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.store.openProjectFolder).toHaveBeenCalledOnce();
    expect(h.hasReportedOpenFailure).toHaveBeenCalledWith(h.store.openProjectFolder.mock.calls[0][1].openContext);
    expect(h.setMessage.mock.calls).toEqual(reported ? [[null]] : [[null], ['That project could not be opened.']]);
  });

  it.each(['project-missing', 'project-failed'] as const)('recents show no extra message for a reported %s', async result => {
    const h = setup();
    runDashboardOpenChain(async request => {
      reportOpenFailure(request.commit(), { kind: 'project', name: 'Plant', reason: 'Incomplete folder listing' });
      return result;
    }, undefined, 'Plant', h.viewer, h.setRecentBusy, h.setMessage);
    await vi.waitFor(() => expect(h.setRecentBusy).toHaveBeenLastCalledWith(false));
    expect(h.setMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('recents explain an unreported missing project folder (committed: %s)', async committed => {
    const h = setup();
    runDashboardOpenChain(async request => {
      if (committed) request.commit();
      return 'project-missing';
    }, undefined, 'Plant', h.viewer, h.setRecentBusy, h.setMessage);
    await vi.waitFor(() => expect(h.setRecentBusy).toHaveBeenLastCalledWith(false));
    expect(h.setMessage).toHaveBeenCalledExactlyOnceWith('That project folder could not be found.');
  });

  it('a switch lock taken during the mode lookup leaves the running open alone', async () => {
    const h = setup();
    const running = documentOpenContext('loading');
    h.readDocumentMode.mockImplementationOnce(async () => { h.viewer.modes.isSwitchLocked = true; return 'planner'; });
    h.openRecent({ backend: 'folder', projectId: 'plant', documentId: 'next' });
    await vi.waitFor(() => expect(h.setRecentBusy).toHaveBeenLastCalledWith(false));
    expect(h.openRecentEntry).not.toHaveBeenCalled();
    expect(owns(running)).toBe(true);
  });

  it('busy and already-open clicks leave the running open alone', () => {
    const h = setup();
    const running = documentOpenContext('loading');
    h.viewer.modes.isSwitchLocked = true;
    const run = vi.fn();
    h.runOpenChain(run);
    expect(run).not.toHaveBeenCalled();
    expect(owns(running)).toBe(true);
    h.viewer.modes.isSwitchLocked = false;
    h.store.getSnapshot = () => ({ project: { id: 'plant' } });
    h.openDocumentRow('same');
    h.openModel('same', 'Same');
    expect(h.closeProjectsDashboard).toHaveBeenCalledTimes(2);
    expect(owns(running)).toBe(true);
  });

  it.each([new LoadAbortedError('old'), new Error('late failure')])('runVerb drops a superseded project failure (%s)', async error => {
    const h = setup();
    h.store.openProjectFolder.mockImplementationOnce(async () => {
      documentOpenContext('winner');
      throw error;
    });
    h.handleAddPick();
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.store.openProjectFolder).toHaveBeenCalledOnce();
    expect(h.setMessage.mock.calls).toEqual([[null]]);
  });

  it('a project click browses the project and never arms a document resume (2026-09-25)', async () => {
    // The host used to arm `pendingResumeRef` on every project open and an
    // effect then resolved a document (URL, remembered pair, activeSceneId,
    // defaultModel) and opened it — closing the dashboard the user had just
    // clicked into. Neither the ref nor the resolver may return to this file:
    // resuming into a document is the boot's job (`main.ts`).
    const text = [source.getFullText(), referenceFieldsSource].join('\n');
    expect(text).not.toMatch(/pendingResumeRef/);
    expect(text).not.toMatch(/resolveResumeTarget\(/);
    expect(text).not.toMatch(/findStartDocument\(/);
    const h = setup();
    h.handleOpenProject('plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.openProjectById).toHaveBeenCalledOnce();
    expect(h.setProjectsView).toHaveBeenCalledWith('project');
    // Decision 2026-11-13: the model of the project that was left is unloaded.
    expect(h.unloadForProjectSwitch).toHaveBeenCalledOnce();
  });

  it('passes the browser backend to the open verb when leaving the bundled demo', async () => {
    const h = setup();
    Object.assign(h.project, { project: { id: h.DEMO_PROJECT_ID }, backendKind: 'bundled' });
    h.handleOpenProject(WORKSPACE_DEFAULT_PROJECT_ID);
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.openProjectById).toHaveBeenCalledWith(
      { projectId: WORKSPACE_DEFAULT_PROJECT_ID, backend: 'browser', browserFolder: false },
      expect.anything(),
      expect.objectContaining({ openId: expect.any(Number) }),
    );
    expect(h.setProjectsView).toHaveBeenCalledWith('project');
  });

  it.each([false, true])('a failed project click only adds a message when unreported (reported: %s)', async reported => {
    const h = setup();
    h.openProjectById.mockResolvedValueOnce('failed');
    h.hasReportedOpenFailure.mockReturnValueOnce(reported);
    h.handleOpenProject('plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.hasReportedOpenFailure).toHaveBeenCalledExactlyOnceWith(h.openProjectById.mock.calls[0][2]);
    expect(h.setMessage.mock.calls).toEqual(reported ? [[null]] : [[null], ['That project could not be opened.']]);
  });

  it('a cancelled project click (dirty guard) unloads nothing', async () => {
    const h = setup();
    h.openProjectById.mockImplementationOnce(async () => 'cancelled');
    h.handleOpenProject('plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.unloadForProjectSwitch).not.toHaveBeenCalled();
  });

  it('adds the picked project and holds the guard until opening finishes', async () => {
    const h = setup();
    let finish!: (value: boolean) => void;
    h.store.openProjectFolder.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    h.handleAddPick();
    await vi.waitFor(() => expect(h.store.openProjectFolder).toHaveBeenCalledWith(h.dir, { openContext: expect.objectContaining({ openId: expect.any(Number) }) }));
    expect(h.operationRef.current).toBe(true);
    h.handleAddPick();
    expect(h.pickFolder).toHaveBeenCalledTimes(1);
    finish(true);
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.setProjectsView).toHaveBeenCalledWith('project');
  });

  it('reopens the existing project after locating its folder', async () => {
    const h = setup();
    h.handleLocate('plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.relinkProject).toHaveBeenCalledWith('plant', h.dir);
    expect(h.openProjectById).toHaveBeenCalledOnce();
    expect(h.setProjectsView).toHaveBeenCalledWith('project');
  });

  it('adds a replacement folder after Locate resolves a different project', async () => {
    const h = setup();
    h.handleLocate('old-plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.unlinkProject).toHaveBeenCalledWith('old-plant');
    // The replaced entry's recents and model-index snapshot go with it (plan-509 F7).
    expect(h.forgetProjectTraces).toHaveBeenCalledWith('old-plant');
    expect(h.store.openProjectFolder).toHaveBeenCalledWith(h.dir, { openContext: expect.objectContaining({ openId: expect.any(Number) }) });
  });

  it('still opens an existing project directly', async () => {
    const h = setup();
    h.handleOpenProject('plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.openProjectById).toHaveBeenCalledOnce();
  });

  it('releases the guard and reports an open failure so Add can be retried', async () => {
    const h = setup();
    h.store.openProjectFolder.mockRejectedValueOnce(new Error('Folder unavailable'));
    h.handleAddPick();
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.setMessage).toHaveBeenCalledWith('Folder unavailable');
    h.handleAddPick();
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.store.openProjectFolder).toHaveBeenCalledTimes(2);
    expect(h.setProjectsView).toHaveBeenCalledWith('project');
  });

  it('plan-778 review U6: Locate keeps the pre-778 refusal of a missing / broken project.json', async () => {
    const h = setup();
    h.probeAddTarget.mockResolvedValueOnce({ hasManifest: true, manifestBroken: true, childProjectFolders: [] });
    h.handleLocate('plant');
    await vi.waitFor(() => expect(h.operationRef.current).toBe(false));
    expect(h.setMessage).toHaveBeenCalledWith('"Plant" does not hold a readable project.json.');
    expect(h.locateProjectFolder).not.toHaveBeenCalled();
    expect(h.relinkProject).not.toHaveBeenCalled();
  });

  it('plan-778 review U5: Pack with libraries opens no picker while another verb runs; a failed pick is reported, never unhandled', async () => {
    const h = setup();
    h.operationRef.current = true;
    h.handlePackWithLibraries();
    expect(h.window.showDirectoryPicker).not.toHaveBeenCalled();
    expect(h.setMessage).toHaveBeenCalledWith(expect.stringMatching(/still running/));
    h.operationRef.current = false;

    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown): void => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      h.window.showDirectoryPicker.mockImplementationOnce(() => Promise.reject(new Error('SecurityError: no activation')));
      h.handlePackWithLibraries();
      await vi.waitFor(() => expect(h.setMessage).toHaveBeenCalledWith('SecurityError: no activation'));
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

