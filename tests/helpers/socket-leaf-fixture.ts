// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Actual GLB bytes, loader, destructive bake, instancer and runtime integration in Node. */
import { Document, NodeIO } from '@gltf-transform/core';
import { Scene } from 'three';
import { vi } from 'vitest';
import { loadBakedGLB } from './load-baked-glb';
import { BakeRegistry } from '../../src/core/engine/rv-bake-registry';
import { createViewerPlacementInstancer, unseatMaterializedPlacement, type PlacementHost, type PlacedRootDisposeHost } from '../../src/core/engine/rv-placement-integrate';
import { collectDeferredPlacements, type DeferredPlacementEntry, type DeferredPlacementHooks, type PlacementInstancer } from '../../src/core/engine/rv-placement-instancer';
import { disposeComponentsInSubtree } from '../../src/core/engine/rv-scene-loader';
import { markDeferredPlacement, setAssetReference } from '../../src/core/engine/rv-asset-reference';
import { registerLibrarySourceProvider, type LibrarySource } from '../../src/core/library/library-source-registry';

const qualifier = { providerId: 'library-projects', sourceId: 'socket-leaf' };
const urlOf = (bytes: ArrayBuffer) => `data:model/gltf-binary;base64,${Buffer.from(bytes).toString('base64')}`;

interface ContentNames { mesh?: boolean; authoredReference?: boolean }

export async function socketLeafBytes(kind: 'robot' | 'tool' | 'replacement' | 'leaf' | 'world', filled = false, carrier = false, names: ContentNames = {}) {
  const doc = new Document(), buffer = doc.createBuffer();
  const position = doc.createAccessor().setType('VEC3')
    .setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0])).setBuffer(buffer);
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', position));
  const scene = doc.createScene(kind === 'robot' ? 'Robot' : kind === 'world' ? 'World' : 'Tool')
    .setExtras({ realvirtual: { NodeId: `${kind}-root`, idVersion: 1 } });
  scene.addChild(doc.createNode('Body').setMesh(mesh));
  if (kind === 'world') {
    scene.addChild(doc.createNode('Robot').setExtras({ realvirtual: { NodeId: 'robot',
      AssetReference: { assetId: 'robot', ...qualifier } } }));
  } else if (kind === 'robot') {
    const socket = doc.createNode('Socket').setExtras({ realvirtual: { NodeId: 'socket', AssetSocket: {},
      PLCInputBool: { Name: 'socket-signal', Generated: true, Status: { Value: false } },
      ...(filled ? { AssetReference: { assetId: 'tool', ...qualifier } } : {}) } });
    if (carrier) socket.addChild(doc.createNode('AuthoredChild').setExtras({ realvirtual: {
      NodeId: 'carrier-tcp', PLCInputBool: { Name: 'carrier-signal', Status: { Value: false } },
      ...(names.authoredReference ? { AssetReference: { assetId: 'leaf', ...qualifier } } : {}),
    } }));
    if (names.mesh) socket.setMesh(mesh);
    scene.addChild(socket);
  } else {
    const parent = scene;
    parent.addChild(doc.createNode(kind === 'leaf' ? 'Leaf' : `Snap-ZP-robottcp-${kind}`)
      .setExtras({ realvirtual: { NodeId: kind === 'leaf' ? 'leaf' : 'tool-tcp', PLCInputBool: {
        Name: kind === 'leaf' ? 'leaf-signal' : 'Ready', Generated: kind !== 'leaf', Status: { Value: false },
      } } }));

  }
  return (await new NodeIO().writeBinary(doc)).slice().buffer as ArrayBuffer;
}

export async function socketLeafFixture(options: {
  filled?: boolean; placed?: boolean; carrier?: boolean; data?: ArrayBuffer;
  /** Real GLB variants for consumers testing components on the same socket lifecycle. */
  files?: Partial<Record<'robot' | 'tool' | 'replacement' | 'leaf' | 'world', ArrayBuffer>>;
} & ContentNames = {}) {
  const carrier = options.carrier === true;
  const files = new Map(await Promise.all((['robot', 'tool', 'replacement', 'leaf', 'world'] as const)
    .map(async kind => [kind, await socketLeafBytes(kind, options.filled === true, carrier, options)] as const)));
  for (const kind of ['robot', 'tool', 'replacement', 'leaf', 'world'] as const) {
    const bytes = options.files?.[kind];
    if (bytes) files.set(kind, bytes);
  }
  const listeners = new Set<() => void>(); let available = true;
  const entries = [...files].map(([id, file]) => ({ id, documentId: id, name: id,
    category: 'custom' as const, glbUrl: urlOf(file) }));
  const source: LibrarySource = { id: qualifier.sourceId, label: 'Leaf', kind: 'project', loaded: true, writable: false,
    listEntries: () => entries.filter(entry => available || entry.id !== 'tool'),
    getEntry: id => source.listEntries().find(entry => entry.id === id) ?? null,
    resolveAsset: async id => ({ url: entries.find(entry => entry.id === id)!.glbUrl }) };
  const off = registerLibrarySourceProvider({ id: qualifier.providerId, listSources: () => [source],
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } });
  const scene = new Scene(), bakeRegistry = new BakeRegistry();
  const loaded = await loadBakedGLB('ownership.glb', scene, { data: options.data ?? files.get(options.placed ? 'world' : 'robot')!,
    bakeRegistry, deferPlacements: true, loadKinematicsSidecar: false });
  const registry = loaded.registry;
  const host: PlacementHost & { placements: PlacementInstancer } = {
    scene, registry, bakeRegistry, signalStore: loaded.signalStore, transportManager: loaded.transportManager,
    drives: loaded.drives, ikPaths: [], logicEngine: null, groups: loaded.groups, placementUberMaterial: null,
    isWebGPU: false, logicRunState: 'active', registerDeferredLogic() {}, placements: null!,
  };
  host.placements = createViewerPlacementInstancer(host);
  const placements = host.placements;
  placements.materializeDeferred(collectDeferredPlacements(loaded.root));
  await placements.whenMaterialized();
  const occurrence = options.placed ? 'robot' : '';
  const socket = registry.getNodeByAddress('socket', occurrence)!;
  const own = registry.getNodeByAddress('carrier-tcp', occurrence);
  const component = own && registry.componentOn(own, 'PLCInputBool');
  const socketComponent = registry.componentOn(socket, 'PLCInputBool');
  const ownPath = own && registry.getPathForNode(own);
  const ownSignal = ownPath && loaded.signalStore.exactNameForPath(ownPath);
  const toolOccurrence = occurrence ? `${occurrence}/socket` : 'socket';
  const toolEntry: DeferredPlacementEntry = { node: socket, id: toolOccurrence, occurrence: toolOccurrence,
    label: socket.name, pivot: false, ref: { catalogId: 'tool', ...qualifier } };
  const ref = (id = 'tool') => ({ assetId: id, ...qualifier });
  return { loaded, files, host, registry, socket, own, component, socketComponent, ownPath, ownSignal, placements, occurrence, toolOccurrence, toolEntry, ref,
    async attach(hooks?: DeferredPlacementHooks) {
      setAssetReference(socket, ref(toolEntry.ref.catalogId)); markDeferredPlacement(socket, toolOccurrence);
      placements.materializeDeferred([toolEntry], hooks); await placements.whenMaterialized();
    },
    detach() { unseatMaterializedPlacement(host as PlacedRootDisposeHost, toolEntry); },
    sourceAvailable(value: boolean) { available = value; for (const listener of listeners) listener(); },
    async restore() { available = true; for (const listener of listeners) listener();
      await vi.waitFor(() => { if (!placements.instanceOf(socket)) throw new Error('not restored'); });
      await placements.whenMaterialized(); },
    dispose() {
      disposeComponentsInSubtree(registry, loaded.root); registry.unregisterSubtree(loaded.root);
      placements.clearDocument({ documentRoots: [loaded.root] }); placements.dispose(); bakeRegistry.releaseAll();
      if (loaded.bakedAsset) { loaded.bakedAsset.retired = true; if (!loaded.bakedAsset.instances) loaded.bakedAsset.dispose(); }
      off(); registry.clear();
    },
  };
}
