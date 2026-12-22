// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Plan 9.5: inspect live bindings, never infer them from saved mappings. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three';
const io = vi.hoisted(() => ({ bodies: new Map<string, Uint8Array>() }));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => { const glb = io.bodies.get(slot); return glb ? { glb, revision: 'rev', target: 'opfs' } : null; }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => { io.bodies.set(write.sceneId, write.glb); return { revision: 'rev', target: 'opfs' }; }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { io.bodies.delete(slot); }), sceneGlbBodyRevision: vi.fn(async () => null),
}));
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { integratedNodeId } from '../src/core/engine/rv-reference-integrate-ids';
import { setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { SignalBindPlugin } from '../src/plugins/signal-bind/SignalBindPlugin';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { dataUrlOf, referenceNode } from './helpers/nested-placement-fixture';

let handle: TestViewerHandle | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;
const PATH = 'scenes/IntegrationSignals.glb';
beforeEach(async () => {
  localStorage.clear(); clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null); clearSceneMutationListeners();
  setOpenDocumentBase(null); resetProjectStore(); clearAllProblems(); clearSceneSyncNotices(); io.bodies.clear();
  await __clearDraftStoresForTests();
});
afterEach(() => {
  store?.dispose(); store = null; setSceneStore(null as never);
  project?.restore(); project = null; handle?.dispose(); handle = null;
  clearSceneMutationListeners(); clearSceneSyncNotices(); resetProjectStore();
});

async function world() {
  // The authored root draws geometry, so both its own slot and Motor's child
  // slot survive as distinct owned nodes (the root rule is intentionally exercised).
  const part = new Mesh(new BoxGeometry(1, 0.2, 1), new MeshStandardMaterial()); part.name = 'PartBody'; setNodeId(part, 'part-root');
  part.userData.realvirtual.Drive = { Direction: 'LinearX', TargetSpeed: 0 };
  part.userData.realvirtual.Drive_Simple = { Forward: null, Backward: null };
  const motor = new Group(); motor.name = 'Motor'; setNodeId(motor, 'motor');
  motor.userData.realvirtual.Drive = { Direction: 'LinearX', TargetSpeed: 0 };
  motor.userData.realvirtual.Drive_Simple = { Forward: null, Backward: null }; part.add(motor);
  for (const [name, id] of [['MotorRun', 'motor-signal'], ['RootRun', 'root-signal']]) {
    const signal = new Group(); signal.name = name; setNodeId(signal, id);
    signal.userData.realvirtual.PLCOutputBool = { Name: name, Status: { Value: true } }; part.add(signal);
  }
  const placement = referenceNode('Cell_P', 'p', dataUrlOf(await objectToGlb(part)), true, [10, 0, 2], 'cat:signal-part');
  const mappings = [
    { componentAddress: '#motor', componentType: 'Drive_Simple', slot: 'Forward', signal: 'MotorRun', sourceAddress: 'p#motor-signal' },
    { componentAddress: '#part-root', componentType: 'Drive_Simple', slot: 'Backward', signal: 'RootRun', sourceAddress: 'p#root-signal' },
  ].map(mapping => ({ ...mapping, kind: 'direct-property', sourceKind: 'internal', enabled: true }));
  setPlacementMeta(placement, { signalMappings: mappings });
  const root = new Group(); root.name = 'Layout'; root.add(placement);
  const bytes = await objectToGlb(root);
  handle = await createTestViewer('webgl', { plannerSignalLinking: true, desRunner: false });
  const viewer = handle.viewer;
  const diagnostics = (stage: string, actual: Record<string, unknown> = {}) => `${stage}: ${JSON.stringify({
    storeNames: [...(viewer.signalStore?.getAll().keys() ?? [])].sort(),
    links: [...(viewer.signalBindingManager?.getLinksForSource() ?? [])],
    ...actual,
  }, (_key, value) => value === undefined ? '<undefined>' : value)}`;
  viewer.setSimulationPaused('integration-signals-fixture', true);
  viewer.placements.setModelCache(new ModelCache(gltfLoader, { uber: () => viewer.placementUberMaterial,
    isWebGPU: () => viewer.isWebGPU, pickPort: () => createPickBuildPort({ createWorker: () => null }),
    ensureComponentTypes: types => viewer.features.ensureForComponentTypes(types) }));
  const planner = new LayoutPlannerPlugin(); viewer.modes.register({ id: 'planner', label: 'Planner' });
  viewer.use(planner); viewer.use(new SignalBindPlugin());
  const modeChanged = await viewer.modes.setModeAsync('planner');
  expect(modeChanged, diagnostics('world: enter planner mode', { modeChanged, mode: viewer.modes.activeMode })).toBe(true);
  project = installFakeDocumentProject({ documents: [{ id: 'integration-signals', path: PATH, name: 'IntegrationSignals', section: 'scenes' } as never],
    files: { [PATH]: new Uint8Array(bytes) } });
  store = new SceneStore(viewer); setSceneStore(store);
  await store.openDocument('integration-signals', { updateUrl: false, modeDecidedByCaller: true }); await viewer.whenSceneReady();
  // These are authored PLC Names (no Generated flag), so placements do not
  // prefix them. See resolveSignalName and signal-placement-scope.node.test.ts.
  // The viewer itself registers runtime signals with synthetic paths (the drop
  // manager's DropActive/DropCount/ResetDrops under `__drops__`); they belong to
  // no scene node. Scene signals are those whose path resolves to a registered
  // node: exactly the two authored ones of the placement content. The returned
  // fingerprint carries the COMPLETE store list, so callers compare all names
  // byte-for-byte before and after integrating.
  const names = () => {
    const all = [...viewer.signalStore!.getAll().keys()].sort();
    const scene = all.filter(name => {
      const path = viewer.signalStore!.getPath(name);
      return !!path && !!viewer.registry!.getNode(path);
    });
    expect(scene, diagnostics('world: both authored signals, without an empty prefix filter', { all, scene }))
      .toEqual(['MotorRun', 'RootRun']);
    return JSON.stringify({ all, scene });
  };
  names();
  const bindings = (integrated: boolean, checkpoint: string) => {
    expect(viewer.signalBindingManager, diagnostics(`${checkpoint}: binding manager present`, {
      logicRunState: viewer.logicRunState,
      trusted: (viewer as unknown as { _loadTrust?: { trusted?: boolean } })._loadTrust?.trusted,
    })).toBeTruthy();
    const manager = viewer.signalBindingManager!;
    const expected = new Map([
      ['MotorRun', { owner: 'motor', source: 'motor-signal', slot: 'Forward' }],
      ['RootRun', { owner: 'part-root', source: 'root-signal', slot: 'Backward' }],
    ]);
    const rows: unknown[] = [];
    const linksBySource = manager.getLinksForSource();
    for (const [signal, links] of linksBySource) for (const link of links) {
      const scope = manager.getElementScope(link.placedId);
      const available = manager.getElementSlots(link.placedId);
      const slotDetails = available.map(slot => {
        if (slot.kind === 'unavailable') return { kind: slot.kind, slot: slot.slot };
        const owner = (slot.instance as unknown as { node?: Object3D } | null)?.node;
        return {
          kind: slot.kind, slot: slot.slot, componentType: slot.componentType, componentPath: slot.componentPath,
          ownerId: owner ? identityIdOf(owner) : null,
          slotId: manager.getSlotId(link.placedId, slot.slot, slot.componentPath),
          liveness: manager.getBindingLiveness(link.placedId, slot.slot, slot.componentPath),
        };
      });
      const detail = (stage: string, actual: Record<string, unknown> = {}) => diagnostics(`${checkpoint}: ${stage}`, {
        integrated, signal, link, scope, slots: slotDetails, ...actual,
      });
      // getElementSlots without a node is a read of the installed cache. Do not
      // pass a new scope here: that could repair an incorrectly restored target.
      expect(scope, detail('registered target scope', { scope })).toBe(integrated ? 'own' : 'aggregate');
      // getElementSlots lists every available schema slot in the placement,
      // including unbound slots on other component nodes. Select actual bindings
      // by the exact component path; never choose the first same-named slot.
      const slots = available.filter(slot => slot.kind !== 'unavailable'
        && slot.slot === link.slot && slot.componentType === link.componentType
        && manager.getSlotId(link.placedId, slot.slot, slot.componentPath) !== undefined);
      expect(slots, detail('one active slot at its exact component path', { matches: slots.length })).toHaveLength(1);
      const slot = slots[0]; if (slot.kind === 'unavailable') throw new Error(detail('slot unavailable'));
      const node = (slot.instance as unknown as { node: Object3D }).node;
      const want = expected.get(signal);
      expect(want, detail('expected source signal', { actual: want, remainingSignals: [...expected.keys()] })).toBeDefined();
      if (!want) throw new Error(detail('unexpected source signal'));
      expected.delete(signal);
      expect(link.componentType, detail('component type', { actual: link.componentType })).toBe('Drive_Simple');
      expect(link.slot, detail('slot name', { actual: link.slot, expected: want.slot })).toBe(want.slot);
      expect(slot.kind, detail('binding kind', { actual: slot.kind })).toBe('direct-property');
      const ownerId = identityIdOf(node);
      const expectedOwnerId = integrated ? integratedNodeId('p', want.owner) : want.owner;
      expect(ownerId, detail('slot owner identity', { ownerId, expectedOwnerId })).toBe(expectedOwnerId);
      const ownerPath = viewer.registry!.getPathForNode(node);
      // signalBindTargetId returns the placement id before integration and the
      // own-slot owner's nodePath afterwards. Slot paths are relative to that target.
      expect(link.placedId, detail('target identity', { targetId: link.placedId, ownerPath })).toBe(integrated ? ownerPath : 'p');
      if (integrated) {
        expect(slot.componentPath, detail('own slot is on the target itself', { actual: slot.componentPath })).toBe('.');
        expect(link.path, detail('node target path', { actual: link.path, ownerPath })).toBe(ownerPath);
      }
      const signalPath = viewer.signalStore!.getPath(signal);
      expect(signalPath, detail('registered signal path', { signalPath })).toBeDefined();
      const source = viewer.registry!.getNode(signalPath!);
      expect(source, detail('registered signal node', { signalPath, sourceId: source ? identityIdOf(source) : null })).not.toBeNull();
      const sourceId = identityIdOf(source!);
      const expectedSourceId = integrated ? integratedNodeId('p', want.source) : want.source;
      expect(sourceId, detail('signal source identity', { signalPath, sourceId, expectedSourceId })).toBe(expectedSourceId);
      const liveness = manager.getBindingLiveness(link.placedId, link.slot, slot.componentPath);
      expect(liveness, detail('binding liveness', { liveness })).toBe('live');
      rows.push([signal, want.source, want.owner, link.componentType, link.slot, liveness]);
    }
    expect(rows, diagnostics(`${checkpoint}: two live bindings`, { rows })).toHaveLength(2);
    expect(expected.size, diagnostics(`${checkpoint}: all expected signals bound`, { remainingSignals: [...expected.keys()], rows })).toBe(0);
    const unresolved = [...manager.getAllUnresolvedMappings()];
    expect(unresolved.length, diagnostics(`${checkpoint}: unresolved mappings`, { unresolved })).toBe(0);
    const audit = viewer.registry!.auditIdIndex();
    expect(audit, diagnostics(`${checkpoint}: id index equals scene`, { audit })).toEqual({ unindexed: [], stale: [], wrong: [] });
    return JSON.stringify(rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  };
  return { viewer, planner, names, bindings, mappings, sw: await store.baseSwitch() };
}

describe('integration preserves signal names and exact live slots', () => {
  it('relocates Motor.Forward and the part-root Backward slot; undo restores placement mappings and redo binds again', async () => {
    const w = await world(); const names = w.names(); const bindings = w.bindings(false, 'before integration');
    await w.sw.integrate(['p']); await w.viewer.whenSceneReady();
    expect(w.names()).toBe(names); expect(w.bindings(true, 'after integration')).toBe(bindings);
    await store!.undo(); await w.viewer.whenSceneReady();
    expect(w.names()).toBe(names); expect(w.bindings(false, 'after undo')).toBe(bindings);
    expect(w.planner.store.getSnapshot().placed.find(p => p.id === 'p')?.signalMappings).toMatchObject(w.mappings);
    await store!.redo(); await w.viewer.whenSceneReady();
    expect(w.names()).toBe(names); expect(w.bindings(true, 'after redo')).toBe(bindings);
  });

  it('keeps the same live slots and all signal names after planner save and reopening its bytes', async () => {
    const w = await world(); const names = w.names(); const bindings = w.bindings(false, 'before integration');
    await w.sw.integrate(['p']); await w.viewer.whenSceneReady();
    expect(w.names()).toBe(names); expect(w.bindings(true, 'after integration')).toBe(bindings);
    expect(await store!.save()).toBe('saved');
    expect(project!.files.get(PATH)).toBeDefined();
    await store!.openDocument('integration-signals', { updateUrl: false, modeDecidedByCaller: true }); await w.viewer.whenSceneReady();
    expect(w.names()).toBe(names); expect(w.bindings(true, 'after save and reopen')).toBe(bindings);
  });
});
