// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { createPlacementRootOverride } from '../../src/core/engine/rv-placement-root-pick';
import { registerLibrarySourceProvider, type LibrarySource } from '../../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import { loadAuthoringModel } from '../../src/core/editor/rv-authoring-load';
import { setActiveAssetContext } from '../../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { installEditorArena } from '../../src/core/editor/rv-editor-arena-install';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../../src/core/hmi/editor-command-descriptors';
import { scratchAssetDocument } from './scratch-asset-document';
import { bootRealLoaderViewer, dataUrlOf, toArrayBuffer } from './nested-placement-fixture';

export const PLACE_ORIGIN = { providerId: 'library-projects', sourceId: 'editor-place-parts' };
export const ZONE_ID = 'nid-place-zone';

/** Real authoring load, instancer, bake registry and document. No planner. */
export async function editorPlaceAssetFixture() {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['editor.placeAsset']);
  const part = new Group(); part.name = 'Part';
  const zone = new Group(); zone.name = 'Zone';
  zone.userData.realvirtual = { Zone: { Activation: 'Signal' }, Drive: { Direction: 'LinearX', TargetSpeed: 0 } };
  setNodeId(zone, ZONE_ID);
  const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); box.name = 'Box'; zone.add(box); part.add(zone);
  const partUrl = dataUrlOf(await objectToGlb(part));
  const assembly = new Group(); assembly.name = 'Assembly';
  const nested = new Object3D(); nested.name = 'Nested'; setNodeId(nested, 'nid-assembly-nested');
  setAssetReference(nested, { assetId: 'part', ...PLACE_ORIGIN }); assembly.add(nested);
  // This is library content, never an old inline placement of the OPEN file.
  const libraryLegacy = new Object3D(); libraryLegacy.name = 'LibraryLegacy';
  libraryLegacy.userData.realvirtual = { LayoutObject: { CatalogId: 'old-library-part', Locked: false } };
  assembly.add(libraryLegacy);
  const broken = new Group(); broken.name = 'Broken';
  broken.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
  const missing = new Object3D(); missing.name = 'Missing'; setNodeId(missing, 'nid-missing-child');
  setAssetReference(missing, { assetId: 'absent-inner', ...PLACE_ORIGIN }); broken.add(missing);
  const entries: LibraryCatalogEntry[] = [
    { id: 'part', documentId: 'part', name: 'Part', category: 'custom', glbUrl: partUrl, libraryOrigin: PLACE_ORIGIN },
    { id: 'assembly', documentId: 'assembly', name: 'Assembly', category: 'custom', glbUrl: dataUrlOf(await objectToGlb(assembly)), libraryOrigin: PLACE_ORIGIN },
    { id: 'broken', documentId: 'broken', name: 'Broken', category: 'custom', glbUrl: dataUrlOf(await objectToGlb(broken)), libraryOrigin: PLACE_ORIGIN },
  ];
  const source: LibrarySource = { id: PLACE_ORIGIN.sourceId, label: 'Parts', kind: 'project', writable: false, loaded: true,
    listEntries: () => entries, getEntry: id => entries.find(e => e.id === id) ?? null,
    resolveAsset: async id => { const entry = entries.find(e => e.id === id); if (!entry?.glbUrl) throw new Error(`Missing ${id}`); return { url: entry.glbUrl }; } };
  const off = registerLibrarySourceProvider({ id: PLACE_ORIGIN.providerId, listSources: () => [source], subscribe: () => () => {} });
  const world = await bootRealLoaderViewer(), viewer = world.h.viewer;
  vi.spyOn(viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
  const placementRootOverride = createPlacementRootOverride(() => viewer.modes?.activeMode);
  let placementRaycastManager: typeof viewer.raycastManager = null;
  const installPlacementRootOverride = () => {
    placementRaycastManager?.removeAncestorOverride(placementRootOverride);
    placementRaycastManager = viewer.raycastManager;
    if (!placementRaycastManager) throw new Error('editorPlaceAssetFixture: raycastManager missing after loadAuthoringModel');
    placementRaycastManager.addAncestorOverride(placementRootOverride);
  };
  const host = new Group(); host.name = 'Host'; setNodeId(host, 'nid-host');
  const own = new Object3D(); own.name = 'Own'; setNodeId(own, 'nid-own'); host.add(own);
  const hostMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); hostMesh.name = 'HostMesh'; hostMesh.position.x = 20; host.add(hostMesh);
  const base = await objectToGlb(host);
  await loadAuthoringModel(viewer, 'editor-place-host.glb', { identity: {}, keepBaked: true, data: base });
  installPlacementRootOverride();
  const doc = scratchAssetDocument(viewer, 'Host'); doc.suspendAutosave();
  setActiveAssetContext({ viewer, doc });
  ensureEditorCommandsRegistered(commandRegistry); commandRegistry.attachViewer(viewer);
  const createArena = () => {
    const arena = installEditorArena(viewer, doc.executor);
    if (!arena) throw new Error('editor arena missing');
    return arena;
  };
  let arena = createArena();
  const rootPath = viewer.registry!.getPathForNode(viewer.currentModelRoot!)!;
  const ownPath = viewer.registry!.getPathForNode(viewer.registry!.getNodeByAddress('nid-own')!)!;
  const execute = (args: Record<string, unknown> = {}) => commandRegistry.execute('editor.placeAsset',
    { catalogId: 'part', ...PLACE_ORIGIN, parentPath: '', ...args }, { origin: 'ui', viewer });
  const save = () => exportAssetGlb(viewer.currentModelRoot!, 'Host', undefined, undefined, { registry: viewer.registry!, macros: null, sceneName: viewer.currentModelRoot!.name });
  const reload = async (data: ArrayBuffer | Uint8Array) => {
    arena.dispose();
    await loadAuthoringModel(viewer, 'editor-place-host.glb', { identity: {}, keepBaked: true, data: toArrayBuffer(data) });
    installPlacementRootOverride();
    arena = createArena();
  };
  return { viewer, doc, entries, rootPath, ownPath, execute, save, reload, world, base,
    get arena() { return arena; },
    dispose() { placementRaycastManager?.removeAncestorOverride(placementRootOverride); arena.dispose(); doc.dispose(); setActiveAssetContext(null); commandRegistry.attachViewer(undefined); world.h.dispose(); off(); } };
}
