// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2484 — a reference SUBFIELD of a struct list (`WebStartLayout.Panels[i].Target`)
 * edited inside placed content. The struct-list renderer must address its rows in the
 * document that STORES the override (the outermost placement's document), the same
 * document the field executor reads them in (`storingContextFor`; contract-node-identity
 * model paragraph + rules 1, 4, 9). The inner and the outer document both own a node
 * with the id `tgt`, so a row addressed in the wrong document silently lands on the
 * other node instead of failing.
 *
 * Cases: (a) picking the inner target stores `robot-a#tgt` in the outer `byAddress`
 * override and save -> reload resolves the inner node; (b) picking the outer target
 * stores `#tgt` and resolves the outer node; (c) the list's FIRST override keeps an
 * untouched row (authored `#tgt` in the placed file) on the same node after save ->
 * reload; (d) the edit is one undo step (commands-mcp rule 3), redo restores it.
 * The robot tools' whole-list `IKPath.Path` edits (reorder, remove) in placed content
 * go through the same helper: their untouched entries land in the outer override as
 * `robot-a#<id>`, never as `#<id>` of the outer document. (e) a row whose path names
 * no node exactly is never stored as a path in the override (rules 1, 4): the helper
 * lists it (the renderer then writes nothing and reports Problems), the tool route refuses.
 *
 * Synthetic fixtures only (addressed robot + a cell).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Group, Object3D } from 'three';
import '../src/core/engine/rv-web-start-layout';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { fieldReferenceContext } from '../src/core/engine/rv-reference-context';
import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { loadRuleAdapters } from '../src/core/hmi/rv-inspector-adapters';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { bootRealLoaderViewer, dataUrlOf, jsonNodes, referenceNode, toArrayBuffer, type Booted } from './helpers/nested-placement-fixture';
import { openEditorDocumentBytes, type EditorDocumentHarness } from './helpers/editor-document-harness';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { addressedForStoringDocument, placedWholeValueEdit } from '../src/core/engine/rv-reference-live-writer';

const LAYOUT_ID = 'inner-layout';
const TARGET_ID = 'tgt';
const innerRef = { type: 'ComponentReference', componentType: '', address: `robot-a#${TARGET_ID}` };
const outerRef = { type: 'ComponentReference', componentType: '', address: `#${TARGET_ID}` };

let editor: EditorDocumentHarness | null = null;
let disposeInspector: (() => void) | null = null;
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup(); disposeInspector?.(); disposeInspector = null;
  setActiveAssetContext(null); setActiveEditTarget(null);
  editor?.dispose(); editor = null; vi.restoreAllMocks();
});

function targetNode(name: string): Object3D {
  const n = new Object3D(); n.name = name; setNodeId(n, TARGET_ID);
  // A component claims the node, so the destructive bake keeps it inside the placement.
  n.userData.realvirtual.PLCOutputFloat = { Name: name, Status: { Value: 0 } };
  return n;
}

/** A cell whose own `OuterTarget` and the placed robot's `InnerTarget` share the id `tgt`. */
async function cellBytes(untouchedRow: boolean): Promise<ArrayBuffer> {
  const robot = addressedRobotTree();
  const layout = new Object3D(); layout.name = 'Layout'; setNodeId(layout, LAYOUT_ID);
  layout.userData.realvirtual.WebStartLayout = {
    Panels: untouchedRow ? [{ Kind: 'problems', Target: { type: 'ComponentReference', componentType: '', address: `#${TARGET_ID}` } }] : [],
  };
  robot.add(layout, targetNode('InnerTarget'));
  const url = dataUrlOf(await exportAssetGlb(robot, robot.name));
  const cell = new Group(); cell.name = 'Cell';
  cell.add(targetNode('OuterTarget'));
  cell.add(referenceNode('Robot_a', 'robot-a', url, true, [0, 0, 0], 'synthetic-robot'));
  return objectToGlb(cell);
}

function ownerOf(h: EditorDocumentHarness): Object3D {
  const owner = h.viewer.registry!.getNodeByAddress(LAYOUT_ID, 'robot-a');
  expect(owner, 'the layout inside the placement is addressable').not.toBeNull();
  return owner!;
}

function storedPanels(h: EditorDocumentHarness): Array<Record<string, unknown>> | undefined {
  return getAssetOverrides(h.viewer.registry!.getNodeByAddress('robot-a')!)?.byAddress[`#${LAYOUT_ID}`]?.WebStartLayout?.Panels as
    Array<Record<string, unknown>> | undefined;
}

/** Full inspector host: the production row dispatches editor.setField, with no test onEdit bypass. */
async function renderPanels(h: EditorDocumentHarness) {
  disposeInspector?.(); disposeInspector = null;
  await Promise.all([loadFieldGroups(), loadRuleAdapters()]);
  const owner = ownerOf(h), nodePath = h.pathOf(owner);
  if (vi.isMockFunction(h.viewer.getPlugin)) vi.mocked(h.viewer.getPlugin).mockRestore();
  vi.spyOn(h.viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
  setActiveAssetContext({ viewer: h.viewer, doc: h.doc });
  setActiveEditTarget({ available: true, persistsTo: 'asset', documentKey: h.doc, assetDocument: h.doc,
    setField: (...args) => h.doc.setField(...args), setFieldAsync: (...args) => h.doc.setFieldAwaited(...args),
    unsetField: (...args) => h.doc.unsetField(...args), withTransaction: (label, fn) => h.doc.withTransaction(label, fn) });
  const plugin = new RvExtrasEditorPlugin();
  Object.assign(plugin, { _viewer: h.viewer });
  const getPlugin = h.viewer.getPlugin.bind(h.viewer);
  vi.spyOn(h.viewer, 'getPlugin').mockImplementation(id => id === 'rv-extras-editor' ? plugin : getPlugin(id));
  plugin.onModelLoaded({} as Parameters<RvExtrasEditorPlugin['onModelLoaded']>[0], h.viewer);
  disposeInspector = () => plugin.dispose();
  persistCollapsed('rv-inspector-section-collapsed', `${nodePath}:WebStartLayout`, false);
  plugin.selectNode(nodePath, true);
  if (vi.isMockFunction(commandRegistry.execute)) vi.mocked(commandRegistry.execute).mockRestore();
  const execute = commandRegistry.execute.bind(commandRegistry);
  const commits: ReturnType<typeof commandRegistry.execute>[] = [];
  const dispatch = vi.spyOn(commandRegistry, 'execute').mockImplementation((...args) => {
    const result = execute(...args); commits.push(result); return result;
  });
  const before = h.doc.getSnapshot().opCount;
  render(<RVViewerProvider value={h.viewer}><PropertyInspector viewer={h.viewer} /></RVViewerProvider>);
  await screen.findByTestId('struct-add');
  return { commits, dispatch, async settle(accepted = true) {
    await waitFor(() => expect(commits).toHaveLength(1));
    await act(async () => { await Promise.all(commits); await h.doc.whenIdle(); });
    expect(dispatch).toHaveBeenCalledWith('editor.setField', expect.objectContaining({ path: nodePath,
      componentType: 'WebStartLayout', fieldName: 'Panels' }), expect.objectContaining({ viewer: h.viewer, origin: 'ui' }));
    const result = await commits[0];
    expect(result.ok).toBe(accepted);
    expect(h.doc.getSnapshot().opCount).toBe(before + (accepted ? 1 : 0));
    return result;
  } };
}

async function pickTarget(h: EditorDocumentHarness, optionName: string): Promise<void> {
  const first = await renderPanels(h);
  fireEvent.click(screen.getByTestId('struct-add'));
  await first.settle();
  cleanup();
  const again = await renderPanels(h);
  const last = ownerOf(h).userData.realvirtual.WebStartLayout.Panels.length - 1;
  fireEvent.click(screen.getByRole('button', { name: `Panels[${last}].Target: choose node` }));
  await screen.findByRole('listbox');
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(`^(?:Use )?${optionName}$`) }));
  await again.settle();
  const args = again.dispatch.mock.calls[0][1];
  if (!args || typeof args !== 'object' || !('valueJson' in args) || typeof args.valueJson !== 'string') {
    throw new Error('Expected editor.setField arguments with a string valueJson');
  }
  expect(JSON.parse(args.valueJson)[last].Target)
    .toEqual(optionName === 'InnerTarget' ? innerRef : outerRef);
  cleanup();
}

/** The node a live row reference resolves to, read in the document the field's value is stored in. */
function resolvedTargetName(h: EditorDocumentHarness, row: number): string | null {
  const owner = ownerOf(h);
  const ref = owner.userData.realvirtual.WebStartLayout.Panels[row].Target;
  const context = fieldReferenceContext(owner, 'WebStartLayout', 'Panels');
  const r = h.viewer.registry!.readStoredRef(owner, ref, context ? { context } : undefined);
  return r.status === 'resolved' ? r.node.name : null;
}

async function saveAndReload(h: EditorDocumentHarness): Promise<EditorDocumentHarness> {
  disposeInspector?.(); disposeInspector = null;
  setActiveAssetContext(null); setActiveEditTarget(null);
  const saved = await exportAssetGlb(h.viewer.currentModelRoot!, 'cell');
  const placement = (jsonNodes(saved) as Array<{ extras?: { realvirtual?: Record<string, unknown> } }>)
    .find(n => n.extras?.realvirtual?.NodeId === 'robot-a');
  const ov = placement?.extras?.realvirtual?.AssetOverrides as { byAddress?: Record<string, { WebStartLayout?: { Panels?: unknown } }> } | undefined;
  expect(ov?.byAddress?.[`#${LAYOUT_ID}`]?.WebStartLayout?.Panels, 'the save writes the stored override').toEqual(storedPanels(h));
  h.dispose();
  return openEditorDocumentBytes('cell.glb', saved, { mode: 'deferred' });
}

describe('plan-2484 — struct-list reference subfields in placed content are addressed in the storing document', () => {
  it('(a) picking the inner target stores robot-a#tgt in the outer override and resolves the inner node after reload', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(false), { mode: 'deferred' });
    await pickTarget(editor, 'InnerTarget');
    expect(storedPanels(editor)?.[0]?.Target).toEqual(innerRef);
    expect(resolvedTargetName(editor, 0)).toBe('InnerTarget');
    editor = await saveAndReload(editor);
    expect(storedPanels(editor)?.[0]?.Target).toEqual(innerRef);
    expect(resolvedTargetName(editor, 0)).toBe('InnerTarget');
  });

  it('(b) picking the outer target stores #tgt in the outer override and resolves the outer node after reload', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(false), { mode: 'deferred' });
    await pickTarget(editor, 'OuterTarget');
    expect(storedPanels(editor)?.[0]?.Target).toEqual(outerRef);
    expect(resolvedTargetName(editor, 0)).toBe('OuterTarget');
    editor = await saveAndReload(editor);
    expect(storedPanels(editor)?.[0]?.Target).toEqual(outerRef);
    expect(resolvedTargetName(editor, 0)).toBe('OuterTarget');
  });

  it('(c) the first override keeps an untouched inner-address row on the same node after save -> reload', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(true), { mode: 'deferred' });
    expect(resolvedTargetName(editor, 0), 'the authored row names the inner node').toBe('InnerTarget');
    const mounted = await renderPanels(editor);
    fireEvent.click(screen.getByTestId('struct-add'));
    await mounted.settle();
    cleanup();
    expect(storedPanels(editor)?.[0]?.Target, 'the untouched row is re-addressed into the storing document').toEqual(innerRef);
    expect(resolvedTargetName(editor, 0)).toBe('InnerTarget');
    editor = await saveAndReload(editor);
    expect(storedPanels(editor)?.[0]?.Target).toEqual(innerRef);
    expect(resolvedTargetName(editor, 0)).toBe('InnerTarget');
  });

  it('(d) a pick is one undo step; redo restores the same stored value', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(true), { mode: 'deferred' });
    await pickTarget(editor, 'InnerTarget');
    const stored = storedPanels(editor);
    expect(stored?.[1]?.Target).toEqual(innerRef);
    await editor.doc.undo();
    expect(storedPanels(editor)?.[1]?.Target ?? null, 'one undo step removes the pick').toBeNull();
    await editor.doc.redo();
    expect(storedPanels(editor)).toEqual(stored);
    expect(resolvedTargetName(editor, 1)).toBe('InnerTarget');
  });

  it('the mounted asset inspector displays an awaited struct-list command refusal without changing value, override or history', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(true), { mode: 'deferred' });
    const mounted = await renderPanels(editor);
    const before = structuredClone(ownerOf(editor).userData.realvirtual.WebStartLayout.Panels);
    const override = structuredClone(storedPanels(editor));
    const write = vi.spyOn(editor.doc, 'setFieldAwaited').mockRejectedValueOnce(new Error('Panels: document refused the edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Unlink InnerTarget' }));
    const result = await mounted.settle(false);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('Panels: document refused the edit') });
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some(alert => alert.textContent?.includes('Panels: document refused the edit'))).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(ownerOf(editor).userData.realvirtual.WebStartLayout.Panels).toEqual(before);
    expect(storedPanels(editor)).toEqual(override);
    expect(resolvedTargetName(editor, 0)).toBe('InnerTarget');
  });
});

describe('plan-2484 — robot tools: whole-list IKPath.Path edits in placed content', () => {
  const PATH_ID = 'nid-addressed-path';
  const entry = (id: string, occ = '') => ({ type: 'ComponentReference', componentType: 'IKTarget', address: `${occ}#${id}` });
  let booted: Booted | null = null;
  let store: SceneStore | null = null;
  let previous: SceneStore | null = null;
  afterEach(() => { store?.dispose(); store = null; if (previous) setSceneStore(previous); previous = null; booted?.h.dispose(); booted = null; });

  /** A cell placing the addressed robot whose path holds `#w1`, `#w2`; the cell owns decoys with the same ids. */
  async function boot(): Promise<{ tools: McpRobotTools; storedPath(): unknown; resolvedNames(): Array<string | null> }> {
    const robot = addressedRobotTree();
    const path = robot.getObjectByName('ExistingPath')!;
    for (const id of ['w1', 'w2']) {
      const t = new Object3D(); t.name = id.toUpperCase(); setNodeId(t, id);
      t.userData.realvirtual.IKTarget = { AxisPos: [] };
      path.add(t);
    }
    path.userData.realvirtual.IKPath = { Path: [entry('w1'), entry('w2')] };
    const url = dataUrlOf(await exportAssetGlb(robot, robot.name));
    const cell = new Group(); cell.name = 'Cell';
    for (const id of ['w1', 'w2']) {
      const decoy = new Object3D(); decoy.name = `Decoy_${id}`; setNodeId(decoy, id);
      decoy.userData.realvirtual.PLCOutputFloat = { Name: `Decoy_${id}`, Status: { Value: 0 } };
      cell.add(decoy);
    }
    cell.add(referenceNode('Robot_a', 'robot-a', url, true, [0, 0, 0], 'synthetic-robot'));
    booted = await bootRealLoaderViewer();
    const viewer = booted.h.viewer;
    await viewer.loadModel('cell.glb', { data: toArrayBuffer(await objectToGlb(cell)).slice(0) });
    await viewer.whenSceneReady();
    previous = getSceneStore();
    store = new SceneStore(viewer);
    setSceneStore(store);
    const pathNode = (): Object3D => viewer.registry!.getNodeByAddress(PATH_ID, 'robot-a')!;
    return {
      tools: new McpRobotTools(() => viewer),
      // The scene route books the edit as a placed-content field write: the live value is
      // stored in the outer document (its context), which is what the save bakes into the override.
      storedPath: () => {
        const context = fieldReferenceContext(pathNode(), 'IKPath', 'Path');
        expect(context, 'the edit is stored in the outer document').toEqual({ occurrence: '' });
        return pathNode().userData.realvirtual.IKPath.Path;
      },
      resolvedNames: () => (pathNode().userData.realvirtual.IKPath.Path as unknown[]).map((ref) => {
        const context = fieldReferenceContext(pathNode(), 'IKPath', 'Path');
        const r = viewer.registry!.readStoredRef(pathNode(), ref as never, context ? { context } : undefined);
        return r.status === 'resolved' ? r.node.name : null;
      }),
    };
  }

  it('reorder stores every entry as an outer address of the placed targets', async () => {
    const { tools, storedPath, resolvedNames } = await boot();
    const r = JSON.parse(await tools.reorderTargets(0, 1, `robot-a#${PATH_ID}`)) as Record<string, unknown>;
    expect(r.error, String(r.error)).toBeUndefined();
    expect(storedPath()).toEqual([entry('w2', 'robot-a'), entry('w1', 'robot-a')]);
    expect(resolvedNames()).toEqual(['W2', 'W1']);
  });

  it('remove by index stores the remaining entry as an outer address of the placed target', async () => {
    const { tools, storedPath, resolvedNames } = await boot();
    const r = JSON.parse(await tools.removeTarget(undefined, `robot-a#${PATH_ID}`, 0)) as Record<string, unknown>;
    expect(r.error, String(r.error)).toBeUndefined();
    expect(storedPath()).toEqual([entry('w2', 'robot-a')]);
    expect(resolvedNames()).toEqual(['W2']);
  });
});

describe('plan-2484 — a struct-list row whose path names no node exactly (placed content)', () => {
  it('(e) is never addressed silently as a path: the shared helper lists it, the tool route refuses', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(false), { mode: 'deferred' });
    const owner = ownerOf(editor);
    const rows = [{ Kind: 'problems', Target: { type: 'ComponentReference', componentType: '', path: 'Cell/NoSuchTarget' } }];
    const r = addressedForStoringDocument(editor.viewer.registry!, owner, 'WebStartLayout', 'Panels', rows, editor.viewer.currentModelRoot);
    expect(r.notRehomed.map(n => n.address), 'the unaddressable row is reported, not written').toEqual(['Cell/NoSuchTarget']);
    const tool = placedWholeValueEdit(editor.viewer.registry!, owner, 'WebStartLayout', 'Panels', rows, editor.viewer.currentModelRoot);
    expect('error' in tool, 'the MCP / tool route refuses the edit').toBe(true);
  });
});
