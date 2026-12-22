// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { registerLibrarySourceProvider, type LibrarySource } from '../src/core/library/library-source-registry';
import { placeAssetImpl } from '../src/core/editor/rv-editor-place-asset';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { assetOpHeader, type PlaceReferenceOp } from '../src/core/editor/rv-asset-ops';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { canCoalesceRvOps, describeRvOp, rvOpTouchesHierarchy, type RvAssetOp } from '../src/core/ops/rv-unified-ops';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { RvDocument } from '../src/core/ops/rv-document';
import { IDENTITY, makeSyncFixture, node } from './helpers/signal-sync-fixture';

let off: (() => void) | undefined;
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['editor.placeAsset']);
  const rows = [
    { id: 'part', name: 'Part', category: 'custom' as const, glbUrl: 'part.glb' },
    { id: 'splat', name: 'Scan', category: 'custom' as const, splatUrl: 'scan.splat' },
  ];
  const source: LibrarySource = { id: 'parts', label: 'Parts', kind: 'project', writable: false, loaded: true,
    listEntries: () => rows, getEntry: id => rows.find(row => row.id === id) ?? null,
    resolveAsset: async () => ({ url: 'part.glb' }) };
  off = registerLibrarySourceProvider({ id: 'library-projects', listSources: () => [source], subscribe: () => () => {} });
});
afterEach(() => { off?.(); vi.unstubAllGlobals(); });

function fixture() {
  const f = makeSyncFixture(root => {
    const placed = node('Placed', root); setAssetReference(placed, { assetId: 'part' });
    node('Inner', placed); node('Own', root);
  });
  f.root.traverse(n => { setNodeId(n, `nid-${n.name}`); f.registry.registerNodeId(n, ''); });
  Object.assign(f.viewer, { modes: { activeMode: 'editor' } });
  const ctx = { viewer: f.viewer, doc: { lockOwner: null }, mode: 'editor', selection: [], handle: null } as unknown as CommandContext;
  return { ...f, ctx };
}
const args = { catalogId: 'part', providerId: 'library-projects', sourceId: 'parts', parentPath: 'Asset/Own' };
const opAt = (parent: string): PlaceReferenceOp => ({ ...assetOpHeader(), kind: 'placeReference',
  nodePath: `${parent}/New`, reference: { assetId: 'part', providerId: 'library-projects', sourceId: 'parts' }, transform: IDENTITY });

describe('plan-2730 T6 command admission and resolved macro args', () => {
  it('classifies reference creation as a distinct structural history step', () => {
    const op = opAt('Asset/Own');
    expect(rvOpTouchesHierarchy(op)).toBe(true);
    expect(canCoalesceRvOps(op, { ...op, id: 'another-op' })).toBe(false);
    expect(describeRvOp(op)).toBe('Place New');
  });
  it.each(['Asset/Placed', 'Asset/Placed/Inner'])('refuses a parent in placed content: %s', parentPath => {
    const f = fixture();
    expect(placeAssetImpl.enabled(f.ctx, { ...args, parentPath })).toMatchObject({ reason: expect.stringContaining('referenced asset') });
    f.exec.dispose();
  });
  it('refuses splats, unknown ids and an inactive editor', () => {
    const f = fixture();
    expect(placeAssetImpl.enabled(f.ctx, { ...args, catalogId: 'splat' })).toMatchObject({ reason: expect.stringContaining('Splat') });
    expect(placeAssetImpl.enabled(f.ctx, { ...args, catalogId: 'absent' })).toMatchObject({ reason: expect.stringContaining('No placeable') });
    expect(placeAssetImpl.enabled({ ...f.ctx, mode: 'planner' }, args)).toMatchObject({ reason: expect.stringContaining('Not in editor') });
    f.exec.dispose();
  });
  it('freezes selection, qualifier, pose and a unique name before recording', () => {
    const f = fixture(); node('Part', f.registry.getNodeExact('Asset/Own'));
    expect(placeAssetImpl.resolveArgs!({ ...f.ctx, selection: ['Asset/Own'] }, { catalogId: 'part' }))
      .toEqual({ ...args, libraryProjectId: null, name: 'Part_1', positionMm: [0, 0, 0], rotationDeg: [0, 0, 0] });
    f.exec.dispose();
  });
  it('hides and refuses the development function when its gate is closed', () => {
    const f = fixture(); vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(placeAssetImpl.visible!(f.ctx)).toBe(false);
    expect(placeAssetImpl.enabled(f.ctx, args)).toMatchObject({ reason: expect.stringContaining('not released') });
    f.exec.dispose();
  });
});

describe('plan-2730 T12 B1 parent guard at every entry', () => {
  for (const parent of ['Asset/Placed', 'Asset/Placed/Inner']) {
    for (const composite of [false, true]) {
      const op = (): RvAssetOp => composite ? { ...assetOpHeader(), kind: 'composite', label: 'atomic', ops: [
        { ...assetOpHeader(), kind: 'createNode', nodePath: 'Asset/Own/Legal', transform: IDENTITY }, opAt(parent),
      ] } : opAt(parent);
      it(`direct document apply refuses ${parent} (composite=${composite}) before forwarding`, async () => {
        const f = fixture(), apply = vi.fn();
        const doc = { viewer: f.viewer, _assertUnlocked() {}, _doc: { applyOp: apply } };
        await expect(AssetDocument.prototype.applyOp.call(doc as unknown as AssetDocument, op())).rejects.toMatchObject({ code: 'structural-in-reference' });
        expect(apply).not.toHaveBeenCalled(); expect(f.registry.getNodeExact('Asset/Own/Legal')).toBeNull();
        f.exec.dispose();
      });
      it(`draft/remote executor refuses ${parent} (composite=${composite}) without partial writes`, async () => {
        const f = fixture();
        const doc = new RvDocument({ id: 'guard', name: 'Guard', mode: 'asset', executor: new RvUnifiedExecutor(f.viewer, 'asset', f.exec) });
        await expect(doc.applyOp(op())).rejects.toMatchObject({ code: 'structural-in-reference' });
        // Draft recovery applies the JSON payload through this same executor.
        await expect(doc.replayOps([JSON.parse(JSON.stringify(op()))])).rejects.toMatchObject({ code: 'structural-in-reference' });
        expect(doc.opCount).toBe(0);
        expect(f.registry.getNodeExact('Asset/Own/Legal')).toBeNull();
        expect(f.registry.getNodeExact(`${parent}/New`)).toBeNull();
        expect(f.exec.stashStats.trash).toBe(0);
        doc.dispose(); f.exec.dispose();
      });
    }
  }
});
