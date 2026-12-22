// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { LayoutStore, type PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';
import { createPlannerCommandDescriptors } from '../src/plugins/layout-planner/planner-commands';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { getAssetReference, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { editorPlaceAssetFixture, PLACE_ORIGIN } from './helpers/editor-place-asset-fixture';

const record = (id: string, label = 'Stale label'): PlacedComponent => ({
  id, label, catalogId: 'part', glbUrl: '', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
});

describe('plan-2730 T9 planner labels', () => {
  it('resolves the live placement by id for snapshots, using the old Label only for an unnamed node', async () => {
    const planner = new LayoutPlannerPlugin();
    const node = new Object3D(); node.name = 'Current name';
    node.userData.realvirtual = { LayoutObject: { Label: 'Old file label' } };
    // Exercise the real plugin/store binding without loading a second planner scene.
    const roots = (planner as unknown as { _objectMap: Map<string, Object3D> })._objectMap;
    roots.set('placement-id', node);
    planner.store.addComponent(record('placement-id'));
    try {
      expect(planner.store.getSnapshot().placed[0].label).toBe('Current name');
      const snap = planner.store.getSnapshot();
      expect(planner.store.getSnapshot()).toBe(snap); // stable useSyncExternalStore snapshot
      const changed = vi.fn();
      const off = planner.store.subscribe(changed);
      node.name = 'Renamed';
      planner.store.refreshLabels();
      expect(changed).toHaveBeenCalledTimes(1); off();
      expect(planner.snapshotPlacements().placements[0].label).toBe('Renamed');
      const tools = new McpSceneTools(() => ({ modes: { activeMode: 'planner' }, getPlugin: () => planner }) as never);
      expect(JSON.parse(await tools.queryLayoutList())).toEqual([expect.objectContaining({ id: 'placement-id', label: 'Renamed' })]);
      expect(planner.store.placed[0].id).toBe('placement-id');
      expect(node.userData.realvirtual.LayoutObject.Label).toBe('Old file label');
      node.name = '';
      planner.store.refreshLabels();
      expect(planner.store.getSnapshot().placed[0].label).toBe('Old file label');
    } finally { roots.clear(); planner.dispose(); }
  });

  it('caches snapshots without label scans and publishes renamed labels only on refresh', () => {
    const names = new Map([['first', 'First'], ['second', 'Second']]);
    const labelOf = vi.fn((id: string) => names.get(id));
    const store = new LayoutStore(undefined, labelOf);
    const changed = vi.fn(), off = store.subscribe(changed);
    try {
      store.setComponents([record('first'), record('second')]);
      const snapshot = store.getSnapshot();
      expect(snapshot.placed.map(p => p.label)).toEqual(['First', 'Second']);
      labelOf.mockClear(); changed.mockClear();
      for (let i = 0; i < 10; i++) expect(store.getSnapshot()).toBe(snapshot);
      expect(labelOf).not.toHaveBeenCalled();
      store.updateTransform('first', [100, 0, 0], [0, 0, 0]);
      const moved = store.getSnapshot();
      expect(moved).not.toBe(snapshot);
      expect(store.getSnapshot()).toBe(moved); expect(labelOf).not.toHaveBeenCalled();
      changed.mockClear();
      names.set('first', 'Renamed');
      store.refreshLabels(); // the existing document subscription calls this seam
      expect(changed).toHaveBeenCalledTimes(1); expect(labelOf).toHaveBeenCalledTimes(2);
      const renamed = store.getSnapshot();
      expect(renamed).not.toBe(moved); expect(renamed.placed[0].label).toBe('Renamed');
      expect(moved.placed[0].label).toBe('First');
      labelOf.mockClear();
      for (let i = 0; i < 10; i++) expect(store.getSnapshot()).toBe(renamed);
      expect(labelOf).not.toHaveBeenCalled();
      store.refreshLabels();
      expect(changed).toHaveBeenCalledTimes(1); expect(store.getSnapshot()).toBe(renamed);
    } finally { off(); store.dispose(); }
  });

  it('retains the recorded label while a placement has no live node', () => {
    const store = new LayoutStore(undefined, () => undefined);
    try { store.addComponent(record('pending')); expect(store.placed[0].label).toBe('Stale label'); }
    finally { store.dispose(); }
  });

  it('directs layout.place to the editor document commands', async () => {
    const impl = await createPlannerCommandDescriptors().find(d => d.id === 'layout.place')!.impl();
    if (!impl) throw new Error('layout.place implementation is missing');
    const context = { viewer: { modes: { activeMode: 'editor' } } } as unknown as CommandContext;
    const verdict = impl.enabled(context, {} as never);
    expect(verdict).toMatchObject({ kind: 'refused' });
    if (verdict === true) throw new Error('layout.place accepted in editor');
    for (const command of ['editor.placeAsset', 'editor.delete', 'editor.rename', 'editor.transform']) {
      expect(verdict.reason).toContain(command);
    }
  });
});

describe.runIf(__RV_HAS_PRIVATE__)('plan-2730 T7/T8/T10 editor document placements', () => {
  let r: Awaited<ReturnType<typeof editorPlaceAssetFixture>>;
  beforeEach(async () => { resetProblemsForTests(); await __clearDraftStoresForTests(); r = await editorPlaceAssetFixture(); }, 30_000);
  afterEach(() => { r?.dispose(); resetProblemsForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const list = async () => JSON.parse(await new McpSceneTools(() => r.viewer).queryLayoutList()) as Array<{
    address: string; path: string; name: string; label: string; assetId: string; providerId?: string; sourceId?: string;
  }>;
  async function place(args: Record<string, unknown> = {}) {
    const result = await r.execute(args);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    return result.value as { path: string; address: string };
  }

  it('T7: lists fresh own references without a planner and follows editor.rename immediately', async () => {
    const p = await place({ catalogId: 'assembly', parentPath: r.ownPath });
    expect(r.viewer.bakeRegistry.instanceRootsUnder(r.viewer.currentModelRoot!)).toHaveLength(2);
    const planner = new LayoutPlannerPlugin();
    const host = planner as unknown as { _viewer: typeof r.viewer | null };
    host._viewer = r.viewer;
    try {
      expect(planner.adoptPlacements([{ node: r.viewer.registry!.getNodeExact(p.path)!, placement: record('editor-part') }])).toBe(0);
      expect(planner.store.placed).toEqual([]);
    } finally { host._viewer = null; planner.dispose(); }
    const getPlugin = vi.spyOn(r.viewer, 'getPlugin');
    expect(await list()).toEqual([expect.objectContaining({
      address: p.address, path: p.path, name: 'Assembly', label: 'Assembly', assetId: 'assembly', ...PLACE_ORIGIN,
    })]);
    expect(getPlugin).not.toHaveBeenCalled();
    const tools = new McpCommandTools(() => r.viewer);
    expect(JSON.parse(await tools.webExecute('editor.rename', JSON.stringify({ path: p.path, name: 'Renamed' })))).toMatchObject({ ok: true });
    expect(await list()).toEqual([expect.objectContaining({ address: p.address, name: 'Renamed', label: 'Renamed' })]);
    await r.doc.undo();
    expect((await list())[0].label).toBe('Assembly');
    await r.doc.redo();
    expect((await list())[0].label).toBe('Renamed');
    await r.reload(await r.save());
    expect(await list()).toEqual([expect.objectContaining({ address: p.address, name: 'Renamed' })]);
  });

  it('T8: delete and undo change the live list without reload, including deleting the parent', async () => {
    const p = await place({ parentPath: r.ownPath });
    expect(await list()).toHaveLength(1);
    const tools = new McpCommandTools(() => r.viewer);
    for (const path of [p.path, r.ownPath]) {
      expect(JSON.parse(await tools.webExecute('editor.delete', JSON.stringify({ paths: path, force: true })))).toMatchObject({ ok: true });
      expect(await list()).toEqual([]); // the hidden scene trash is not the document
      await r.doc.undo();
      expect(await list()).toEqual([expect.objectContaining({ address: p.address, name: 'Part' })]);
    }
  });

  it('T10: old inline writes report a problem without changing the document; library content is excluded', async () => {
    const { reportInlinePlacementProblems } = await import('@rv-private/plugins/asset-editor/editor-inline-placement-problems');
    const root = new Group(); root.name = 'OldFile';
    const inline = new Object3D(); inline.name = 'InlinePart';
    inline.userData.realvirtual = { LayoutObject: { CatalogId: 'old-part', Label: 'Old label', Locked: false } };
    setNodeId(inline, 'nid-old-inline');
    root.add(inline);
    const connected = new Object3D(); connected.name = 'Connected';
    connected.userData.realvirtual = { LayoutObject: { CatalogId: 'assembly', Locked: false } };
    setNodeId(connected, 'nid-connected');
    setAssetReference(connected, { assetId: 'assembly', ...PLACE_ORIGIN }); root.add(connected);
    const input = await objectToGlb(root);
    await r.reload(input);
    const restored = r.viewer.registry!.getNodeByAddress('nid-old-inline')!;
    expect(restored).toBeTruthy();
    const before = parseGlbChunks(await r.save()).json.nodes;
    const opCount = r.doc.document.opCount, dirty = r.doc.getSnapshot().dirty;
    expect(getAssetReference(restored)).toBeNull();
    reportInlinePlacementProblems(r.viewer);
    const findings = () => getProblems().filter(p => p.code === 'editor-inline-placement');
    expect(findings()).toEqual([expect.objectContaining({
      severity: 'warning', nodePath: r.viewer.registry!.getPathForNode(restored),
      detail: expect.stringContaining('written without a library connection — place it again with the library'),
    })]);
    reportInlinePlacementProblems(r.viewer);
    expect(findings()).toHaveLength(1);
    expect(parseGlbChunks(await r.save()).json.nodes).toEqual(before);
    expect(r.doc.document.opCount).toBe(opCount); expect(r.doc.getSnapshot().dirty).toBe(dirty);
    await r.reload(r.base); reportInlinePlacementProblems(r.viewer);
    expect(findings()).toEqual([]);
  });
});
