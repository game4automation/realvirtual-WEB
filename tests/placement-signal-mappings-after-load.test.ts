// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2427 Phase 3a: distinguish a load/runtime defect from legacy sourceKind.
 * Real viewer, planner, binding command, binding manager, GLB loader and save.
 * Only project storage is in memory. No bind/applyMappings call after reopening.
 *
 * Based on layout-reload-shared-bake's documentBytes/loadLayout, the
 * Drive + Drive_Simple + TransportSurface rig in rv-conveyor-init, and the
 * component/source address round trip in signal-address-persistence.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import type { RVDrive } from '../src/core/engine/rv-drive';
import type { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { bindEditTarget, getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { createVariantEditTarget } from '../src/core/variants/rv-variant-edit-target';
import { VariantStore } from '../src/core/variants/rv-variant-store';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { createSignalBindingPersistence } from '../src/plugins/signal-bind/signal-binding-persistence';
import {
  createDefaultSignalRenameEnvironment, getSignalRenameCoordinator, SignalRenameCoordinator, signalRenameDocTargetForAsset,
} from '../src/core/engine/rv-signal-rename-coordinator';
import { readSceneGlb } from '../src/core/storage/rv-scene-glb-store';
import { enqueueBind } from '../src/core/hmi/rv-bind-queue';
import { setStoredSignalMappingConverter } from '../src/core/engine/rv-signal-mapping-address';
import { isBindPending } from '../src/plugins/signal-bind/unit-scale';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { ModelCache } from '../src/plugins/layout-planner/model-cache';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createSignalBindCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-signal-bind-tools';
import { collectBindingInventory } from '../src/plugins/signal-bind/binding-inventory';
import { SignalBindPlugin } from '../src/plugins/signal-bind/SignalBindPlugin';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { serializeLayout, type SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';
import { group, withComponent } from './fixtures/bake-fixture';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import {
  dataUrlOf, findByName, jsonNodes, tick, toArrayBuffer,
} from './helpers/nested-placement-fixture';

const DOC_ID = 'doc-plan-2427-p3a';
const DOC_PATH = 'scenes/PlacementSignals.glb';
const PLACEMENTS = ['plc-belt-1', 'plc-belt-2'] as const;
const SIGNALS = ['Model.Run1', 'Model.Run2'] as const;
const SPEED = 200;
type Form = 'path' | 'address';
type Meta = { signalMappings?: SignalMapping[] };
type JsonNode = { name?: string; extras?: { realvirtual?: { PlacementMeta?: Meta } } };

let handle: TestViewerHandle | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;
let urlBefore = '';

function reset(): void {
  localStorage.clear();
  clearAllScenes();
  clearAllDocumentAliases();
  setDraftScope(null);
  clearSceneMutationListeners();
  setOpenDocumentBase(null);
  resetProjectStore();
  clearAllProblems();
}

function dispose(): void {
  setActiveEditTarget(null);
  vi.restoreAllMocks();
  store?.dispose();
  store = null;
  setSceneStore(null as never);
  project?.restore();
  project = null;
  handle?.dispose();
  handle = null;
  reset();
  if (urlBefore) window.history.replaceState(window.history.state, '', urlBefore);
}
afterEach(dispose);

async function conveyorUrl(): Promise<string> {
  const root = group('Conveyor');
  setNodeId(root, 'b2427000-0000-5000-8000-0000000000ff');
  const motor = withComponent(group('Motor'), 'Drive', {
    Direction: 'LinearX', TargetSpeed: SPEED,
  });
  setNodeId(motor, 'b2427000-0000-5000-8000-000000000001');
  withComponent(motor, 'Drive_Simple', { Forward: null, Backward: null });
  const belt = new Mesh(new BoxGeometry(1, 0.1, 0.5), new MeshStandardMaterial());
  belt.name = 'Belt';
  setNodeId(belt, 'b2427000-0000-5000-8000-000000000002');
  withComponent(belt, 'TransportSurface', { TransportDirection: { x: 1, y: 0, z: 0 } });
  motor.add(belt);
  root.add(motor);
  return dataUrlOf(await objectToGlb(root));
}

/** Same document shape as layout-reload-shared-bake: two reference/meta nodes. */
async function documentBytes(nested = false): Promise<ArrayBuffer> {
  let assetUrl = await conveyorUrl();
  if (nested) {
    const frame = group('Frame');
    const mount = group('Mount');
    mount.position.set(2, 3, 4);
    mount.rotation.y = Math.PI / 2;
    const inner = group('Inner');
    setNodeId(inner, 'inner-ref');
    setAssetReference(inner, { assetId: 'cat:inner-2427', path: assetUrl });
    setPlacementMeta(inner, {});
    mount.add(inner); frame.add(mount);
    assetUrl = dataUrlOf(await objectToGlb(frame));
  }
  const root = group('Layout');
  const signals = group('Signals');
  for (let i = 0; i < 2; i++) {
    const signal = withComponent(group(`Run${i + 1}`), 'PLCOutputBool', {
      Name: SIGNALS[i], Status: { Value: i === 0 },
    });
    setNodeId(signal, `c2427000-0000-5000-8000-00000000000${i + 1}`);
    signals.add(signal);
    const node = new Object3D();
    node.name = `Conveyor_${i + 1}`;
    node.position.set(i * 3, 0, 0);
    setNodeId(node, PLACEMENTS[i]);
    setAssetReference(node, { assetId: 'cat:conveyor-2427', path: assetUrl });
    setPlacementMeta(node, {});
    root.add(node);
  }
  root.add(signals);
  return objectToGlb(root);
}

/** Real equivalent of the shared-bake loadLayout helper, including viewer readiness. */
async function loadLayout(bytes: ArrayBuffer | Uint8Array, connectSession: boolean, modelSignalProviders = false) {
  urlBefore = window.location.href;
  reset();
  handle = await createTestViewer('webgl', { plannerSignalLinking: true, desRunner: false });
  const viewer = handle.viewer;
  viewer.placements.setModelCache(new ModelCache(new GLTFLoader(), {
    uber: () => viewer.placementUberMaterial,
    isWebGPU: () => viewer.isWebGPU,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
  }));
  viewer.setSimulationPaused('placement-signal-fixture', true);
  const planner = new LayoutPlannerPlugin();
  viewer.modes.register({ id: 'planner', label: 'Planner' });
  viewer.use(planner);
  viewer.use(new SignalBindPlugin());
  expect(await viewer.modes.setModeAsync('planner')).toBe(true);
  // Register before the planner's deferred placements finish, as a CONNECT
  // session does. Model signals have no provider unless the case requests one.
  viewer.on('model-loaded', () => {
    if (!connectSession) return;
    viewer.signalStore!.register('PLC.Other', '__iface__/PLC.Other', false, 'PLCOutputBool');
    viewer.signalStore!.registerSignalProvider({ interfaceId: 'connect-2427', signal: 'PLC.Other' }, true);
    if (modelSignalProviders) for (const signal of SIGNALS) {
      viewer.signalStore!.registerSignalProvider({ interfaceId: 'connect-2427', signal }, true);
    }
  });
  project = installFakeDocumentProject({
    id: 'prj-plan-2427-p3a',
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'PlacementSignals', section: 'scenes' } as never],
    files: { [DOC_PATH]: new Uint8Array(toArrayBuffer(bytes).slice(0)) },
  });
  store = new SceneStore(viewer);
  setSceneStore(store);
  await store.openDocument(DOC_ID, { updateUrl: false, modeDecidedByCaller: true });
  await viewer.whenSceneReady();
  expect(viewer.logicRunState, 'fixture logic must run during fixed steps').toBe('active');
  expect(planner.store.getSnapshot().placed.map((p) => p.id).sort()).toEqual([...PLACEMENTS].sort());
  for (const signal of SIGNALS) expect(viewer.signalStore!.getSignalProviders(signal)).toHaveLength(modelSignalProviders ? 1 : 0);
  expect(viewer.signalStore!.signalProviderCount, 'total registered provider identities').toBe(connectSession ? 1 : 0);
  expect(viewer.signalStore!.getSignalProviders('PLC.Other')).toHaveLength(connectSession ? 1 : 0);
  return { viewer, planner };
}

function storedMappings(bytes: ArrayBuffer | Uint8Array): SignalMapping[][] {
  return (jsonNodes(bytes) as JsonNode[])
    .filter((n) => n.extras?.realvirtual?.PlacementMeta)
    .map((n) => n.extras!.realvirtual!.PlacementMeta!.signalMappings ?? []);
}

let saved: Record<Form, Uint8Array>;
let sceneSave: Uint8Array;

function patchMappings(bytes: Uint8Array, change: (meta: Meta, name: string) => void): Uint8Array {
  const chunks = parseGlbChunks(bytes);
  for (const n of chunks.json.nodes as JsonNode[]) {
    const meta = n.extras?.realvirtual?.PlacementMeta;
    if (meta) change(meta, n.name!);
  }
  return rebuildGlbWithJson(chunks);
}

beforeAll(async () => {
  try {
    const { viewer, planner } = await loadLayout(await documentBytes(), false);
    const commands = new CommandRegistry();
    for (const descriptor of createSignalBindCommandDescriptors()) commands.register(descriptor);
    for (let i = 0; i < 2; i++) {
      const result = await commands.execute<Record<string, unknown>>('signal.bind', {
        targetId: PLACEMENTS[i], componentPath: 'Motor', slot: 'Forward', signal: SIGNALS[i],
      }, { origin: 'mcp', viewer });
      expect(result, `real signal.bind for ${PLACEMENTS[i]}: ${JSON.stringify(result)}`).toMatchObject({
        ok: true, value: { persisted: true, sourceKind: 'internal', kind: 'direct-property' },
      });
    }
    // Preserve exactly the records produced by the real command for path form.
    const commandMappings = new Map(planner.store.getSnapshot().placed.map((p) => [
      p.label, structuredClone(p.signalMappings!),
    ]));
    for (const mappings of commandMappings.values()) {
      expect(mappings).toHaveLength(1);
      expect(mappings[0]).toMatchObject({ componentPath: 'Motor', sourceKind: 'internal', enabled: true });
    }
    const serialized = serializeLayout('PlacementSignals', planner.store.getSnapshot().placed, [], 100);
    const addressMappings = new Map(serialized.components.map((p) => [p.label, structuredClone(p.signalMappings!)]));
    // Keep the unmodified SceneStore save separately: losing the mappings here
    // must remain a RED (A), not be hidden by constructing the loader fixture.
    expect(await store!.save()).toBe('saved');
    sceneSave = project!.files.get(DOC_PATH)!.slice();

    // Independently exercise the spec's documentBytes/loadLayout discriminator
    // even if SceneStore failed to save the mappings. Use the viewer's real
    // layout serializer for address records, never hand-author a mapping.
    const address = patchMappings(sceneSave, (meta, name) => {
      meta.signalMappings = structuredClone(addressMappings.get(name)!);
    });
    expect(storedMappings(address)).toHaveLength(2);
    for (const mappings of storedMappings(address)) {
      expect(mappings).toHaveLength(1);
      expect(mappings[0].componentAddress, JSON.stringify(mappings[0])).toBe('#b2427000-0000-5000-8000-000000000001');
      expect(mappings[0].sourceKind).toBe('internal');
      expect(mappings[0].sourceAddress).toMatch(/^#c2427000-/);
      expect(mappings[0].componentPath).toBeUndefined();
    }
    const path = patchMappings(address, (meta, name) => {
      meta.signalMappings = structuredClone(commandMappings.get(name)!);
    });
    expect(storedMappings(path).flat().map((m) => m.componentPath)).toEqual(['Motor', 'Motor']);
    saved = { path, address };
  } finally {
    dispose();
  }
}, 60_000);

function withoutSourceKind(bytes: Uint8Array): Uint8Array {
  return patchMappings(bytes, (meta) => {
    for (const mapping of meta.signalMappings ?? []) delete mapping.sourceKind;
  });
}

const connectWaitProblems = () => getProblems().filter(p => p.code === 'signal-binding-waits-for-connect');

describe('plan-2427 Phase 3a: saved bindings on two placements of the same conveyor', () => {
  it('(A) actual SceneStore.save bytes retain EVERY command-written placement mapping after reload', async () => {
    const { viewer } = await loadLayout(sceneSave, false);
    tick(handle!, 4);
    const mappings = storedMappings(sceneSave);
    expect(mappings).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect.soft(mappings[i], `SceneStore.save must retain binding ${i + 1}`).toHaveLength(1);
    }
    const bindings = collectBindingInventory(viewer).rows.filter((row) => row.signal !== undefined);
    expect(bindings, 'reloaded SceneStore.save must expose both saved bindings').toHaveLength(2);
    for (const binding of bindings) expect(binding.liveness).toBe('live');
  }, 30_000);

  for (const form of ['path', 'address'] as const) {
    for (const connectSession of [false, true]) {
      const session = connectSession ? 'registered CONNECT provider session' : 'ZERO providers';
      for (const legacy of [false, true]) {
        it(`${legacy ? '(B) missing sourceKind currently stays pending and both belts stand' : '(A loader discriminator) command/serializer mappings are live and drive each belt without rebinding'}: ${form}, ${session}`, async () => {
          const bytes = legacy ? withoutSourceKind(saved[form]) : saved[form];
          const { viewer } = await loadLayout(bytes, connectSession);
          const drives: RVDrive[] = [];
          const surfaces: RVTransportSurface[] = [];
          for (let i = 0; i < 2; i++) {
            const root = findByName(viewer.currentModelRoot!, `Conveyor_${i + 1}`)!;
            expect(root).toBeTruthy();
            const path = viewer.registry!.getPathForNode(findByName(root, 'Motor')!)!;
            drives.push(viewer.registry!.getByPath<RVDrive>('Drive', path)!);
            const belt = findByName(root, 'Belt')!;
            surfaces.push(viewer.registry!.getByPath<RVTransportSurface>('TransportSurface', viewer.registry!.getPathForNode(belt)!)!);
          }
          expect(drives[0]).toBeTruthy();
          expect(drives[1]).toBeTruthy();
          expect(drives[0]).not.toBe(drives[1]);
          expect(viewer.signalStore!.get(SIGNALS[0])).toBe(true);
          expect(viewer.signalStore!.get(SIGNALS[1])).toBe(false);

          const assertLiveness = () => {
            const inventory = collectBindingInventory(viewer);
            expect(inventory.orphans).toEqual([]);
            const bindings = inventory.rows.filter((row) => row.signal !== undefined);
            expect(bindings).toHaveLength(2);
            for (let i = 0; i < 2; i++) {
              expect(bindings.filter((b) => b.targetId === PLACEMENTS[i])).toHaveLength(1);
              const binding = bindings.find((b) => b.targetId === PLACEMENTS[i])!;
              expect(binding).toMatchObject({
                signal: SIGNALS[i], kind: 'direct-property', slot: 'Forward',
                sourceKind: legacy ? 'connect' : 'internal',
              });
              expect.soft(binding.liveness, `${PLACEMENTS[i]} Forward liveness`).toBe(legacy ? 'pending' : 'live');
            }
          };
          const assertMotion = (expected: [number, number]) => {
            for (let i = 0; i < 2; i++) {
              expect.soft(drives[i].currentSpeed, `belt ${i + 1} drive speed`).toBe(expected[i]);
              expect.soft(drives[i].isRunning, `belt ${i + 1} running`).toBe(expected[i] !== 0);
              expect.soft(surfaces[i].speed, `belt ${i + 1} surface speed`).toBe(expected[i]);
              expect.soft(surfaces[i].isActive, `belt ${i + 1} surface active`).toBe(expected[i] !== 0);
            }
          };
          const assertProblems = () => {
            const problems = connectWaitProblems();
            expect(problems).toHaveLength(legacy ? 2 : 0);
            if (!legacy) return;
            expect(new Set(problems.map(p => p.id)).size).toBe(2);
            for (let i = 0; i < 2; i++) {
              const matches = problems.filter(p => p.detail.includes(SIGNALS[i]));
              expect(matches).toHaveLength(1);
              expect(matches[0]).toMatchObject({ severity: 'warning', title: 'Signal binding waits for CONNECT' });
              expect(matches[0].detail).toContain(`Conveyor_${i + 1}`);
              expect(matches[0].detail).toContain('Motor');
              expect(matches[0].detail).toContain('Forward');
              expect(matches[0].detail).toContain('Rebind it in the CONNECT panel or re-save the file');
            }
          };
          assertLiveness();
          assertProblems();
          tick(handle!, 4);
          assertLiveness();
          assertMotion(legacy ? [0, 0] : [SPEED, 0]);
          viewer.signalStore!.setByPath(viewer.signalStore!.getPath(SIGNALS[1])!, true);
          expect(viewer.signalStore!.get(SIGNALS[1])).toBe(true);
          tick(handle!, 4);
          assertLiveness();
          assertMotion(legacy ? [0, 0] : [SPEED, SPEED]);
          // Retain the first belt's independent falling edge as an isolation guard.
          viewer.signalStore!.setByPath(viewer.signalStore!.getPath(SIGNALS[0])!, false);
          tick(handle!, 4);
          assertLiveness();
          assertMotion(legacy ? [0, 0] : [0, SPEED]);
          assertProblems(); // Repeated ticks must keep exactly one entry per mapping.
          if (legacy) {
            expect(await bindingCommands().execute('signal.bind', {
              targetId: PLACEMENTS[0], componentPath: 'Motor', slot: 'Forward', signal: SIGNALS[0],
            }, { origin: 'mcp', viewer })).toMatchObject({ ok: true });
            tick(handle!, 2);
            expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
            expect(connectWaitProblems()).toHaveLength(1);
            expect(connectWaitProblems()[0].detail).toContain(SIGNALS[1]);
            viewer.clearModel();
            expect(connectWaitProblems()).toEqual([]);
          }
        }, 30_000);
      }
    }
  }

  for (const form of ['path', 'address'] as const) {
    for (const withIdentity of [false, true]) {
      it(`(B) missing sourceKind with a real CONNECT provider reports nothing: ${form}, identity=${withIdentity}`, async () => {
        const bytes = patchMappings(withoutSourceKind(saved[form]), meta => {
          if (withIdentity) for (const mapping of meta.signalMappings ?? []) mapping.interfaceId = 'connect-2427';
        });
        const { viewer } = await loadLayout(bytes, true, true);
        tick(handle!, 4);
        expect(connectWaitProblems()).toEqual([]);
        for (const id of PLACEMENTS) {
          expect(viewer.signalBindingManager!.getBindingLiveness(id, 'Forward', 'Motor')).toBe(withIdentity ? 'live' : 'pending');
        }
      }, 30_000);
    }
  }

  it('(B) removing a pending mapping retires only its warning', async () => {
    const { viewer } = await loadLayout(withoutSourceKind(saved.path), false);
    expect(connectWaitProblems()).toHaveLength(2);
    expect(await bindingCommands().execute('signal.unbind', {
      targetId: PLACEMENTS[0], componentPath: 'Motor', slot: 'Forward',
    }, { origin: 'mcp', viewer })).toMatchObject({ ok: true });
    tick(handle!, 2);
    expect(connectWaitProblems()).toHaveLength(1);
    expect(connectWaitProblems()[0].detail).toContain(SIGNALS[1]);
    viewer.clearModel();
    expect(connectWaitProblems()).toEqual([]);
  }, 30_000);

  it('(B) late CONNECT provider retires the warning when the binding goes live', async () => {
    const bytes = patchMappings(withoutSourceKind(saved.address), meta => {
      for (const mapping of meta.signalMappings ?? []) mapping.interfaceId = 'connect-2427';
    });
    const { viewer } = await loadLayout(bytes, false);
    expect(connectWaitProblems()).toHaveLength(2);
    viewer.signalStore!.registerSignalProvider({ interfaceId: 'connect-2427', signal: SIGNALS[0] }, true);
    tick(handle!, 4);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    expect(connectWaitProblems()).toHaveLength(1);
    expect(connectWaitProblems()[0].detail).toContain(SIGNALS[1]);
    viewer.clearModel();
    expect(connectWaitProblems()).toEqual([]);
  }, 30_000);

  it('explicit CONNECT sourceKind without a provider stays pending without the legacy warning', async () => {
    const bytes = patchMappings(saved.path, meta => {
      for (const mapping of meta.signalMappings ?? []) mapping.sourceKind = 'connect';
    });
    const { viewer } = await loadLayout(bytes, false);
    tick(handle!, 4);
    for (const id of PLACEMENTS) {
      expect(viewer.signalBindingManager!.getBindingLiveness(id, 'Forward', 'Motor')).toBe('pending');
    }
    expect(connectWaitProblems()).toEqual([]);
  }, 30_000);
});

function bindingCommands() {
  const commands = new CommandRegistry();
  for (const descriptor of createSignalBindCommandDescriptors()) commands.register(descriptor);
  return commands;
}

describe('plan-2427 Phase 3-I: placement mapping document edits', () => {
  const bind = (viewer: TestViewerHandle['viewer'], targetId: string = PLACEMENTS[0], componentPath = 'Motor', signal: string = SIGNALS[0]) =>
    bindingCommands().execute('signal.bind', { targetId, componentPath, slot: 'Forward', signal }, { origin: 'mcp', viewer });
  const unbind = (viewer: TestViewerHandle['viewer']) => bindingCommands().execute('signal.unbind', {
    targetId: PLACEMENTS[0], componentPath: 'Motor', slot: 'Forward',
  }, { origin: 'mcp', viewer });

  it('records one stored op per bind/unbind, projects undo/redo into store and runtime, including []', async () => {
    const { viewer, planner } = await loadLayout(await documentBytes(), false);
    expect(store!.document.opCount).toBe(0);
    const apply = vi.spyOn(viewer.signalBindingManager!, 'applyMappings');
    const record = () => planner.store.getSnapshot().placed.find(p => p.id === PLACEMENTS[0])!.signalMappings ?? [];
    const live = () => viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor');
    expect(await bind(viewer)).toMatchObject({ ok: true, value: { persisted: true } });
    expect(apply.mock.calls.filter(c => c[0] === PLACEMENTS[0])).toHaveLength(1);
    expect(store!.document.opCount).toBe(1);
    const op = store!.document.ops[0];
    expect(op).toMatchObject({ kind: 'setField', componentType: 'PlacementMeta', fieldName: 'signalMappings', prev: [],
      nodePath: viewer.registry!.getPathForNode(planner.getPlacedRootById(PLACEMENTS[0])!),
      value: [{ componentAddress: '#b2427000-0000-5000-8000-000000000001', sourceKind: 'internal',
        sourceAddress: '#c2427000-0000-5000-8000-000000000001' }] });
    expect((op as { value: SignalMapping[] }).value[0].componentPath).toBeUndefined();
    expect(record()).toHaveLength(1); expect(live()).toBe('live');
    await store!.undo();
    expect(record()).toEqual([]); expect(live()).toBeUndefined();
    await store!.redo();
    expect(record()).toHaveLength(1); expect(live()).toBe('live');
    expect(await unbind(viewer)).toMatchObject({ ok: true, value: { persisted: true } });
    expect(store!.document.opCount).toBe(2);
    expect(store!.document.ops[1]).toMatchObject({ kind: 'setField', value: [], prev: (op as { value: unknown }).value });
    expect(record()).toEqual([]); expect(live()).toBeUndefined();
    await store!.undo();
    expect(record()).toHaveLength(1); expect(live()).toBe('live');
    await store!.redo();
    expect(record()).toEqual([]); expect(live()).toBeUndefined();
    expect(await store!.save()).toBe('saved');
    expect(storedMappings(project!.files.get(DOC_PATH)!)).toEqual([[], []]);
  });

  it('a newly added placement records no mapping op during creation and saves a later binding', async () => {
    const { viewer, planner } = await loadLayout(await documentBytes(), false);
    const id = await planner.placeComponent({ id: 'cat:new-conveyor', name: 'NewConveyor', category: 'conveyor', glbUrl: await conveyorUrl() }, [6, 0, 0]);
    await store!.document.whenIdle();
    expect(store!.document.ops.filter(op => op.kind === 'setField')).toHaveLength(0);
    const count = store!.document.opCount;
    expect(await bind(viewer, id)).toMatchObject({ ok: true, value: { persisted: true } });
    expect(store!.document.opCount).toBe(count + 1);
    expect(viewer.signalBindingManager!.getBindingLiveness(id, 'Forward', 'Motor')).toBe('live');
    await store!.undo();
    expect(planner.store.getSnapshot().placed.find(p => p.id === id)!.signalMappings).toEqual([]);
    expect(viewer.signalBindingManager!.getBindingLiveness(id, 'Forward', 'Motor')).toBeUndefined();
    await store!.redo();
    expect(await store!.save()).toBe('saved');
    expect(storedMappings(project!.files.get(DOC_PATH)!).flat()).toHaveLength(1);
  });

  it('nested placements under a transformed composition frame use occurrence addresses and replay', async () => {
    const { viewer, planner } = await loadLayout(await documentBytes(true), false);
    const componentPath = 'Mount/Inner/Motor';
    expect(await bind(viewer, PLACEMENTS[0], componentPath)).toMatchObject({ ok: true, value: { persisted: true } });
    const op = store!.document.ops[0] as { value: SignalMapping[] };
    expect(op.value[0].componentAddress).toBe('inner-ref#b2427000-0000-5000-8000-000000000001');
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', componentPath)).toBe('live');
    await store!.undo();
    expect(planner.store.getSnapshot().placed[0].signalMappings).toEqual([]);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', componentPath)).toBeUndefined();
    await store!.redo();
    expect(planner.store.getSnapshot().placed[0].signalMappings).toHaveLength(1);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', componentPath)).toBe('live');
    expect(await store!.save()).toBe('saved');
    expect(storedMappings(project!.files.get(DOC_PATH)!).flat()[0].componentAddress).toBe(op.value[0].componentAddress);
  });

  it('autosave draft recovery restores mappings without writing the project file', async () => {
    const { viewer, planner } = await loadLayout(await documentBytes(), false);
    const original = project!.files.get(DOC_PATH)!.slice();
    expect(await bind(viewer)).toMatchObject({ ok: true });
    await store!.flushAutosave();
    const draft = await readSceneGlb(`draft/${DOC_ID}`);
    expect(draft).toBeTruthy();
    expect(storedMappings(draft!).flat()).toHaveLength(1);
    expect(project!.files.get(DOC_PATH)).toEqual(original);
    await store!.openDocument(DOC_ID, { updateUrl: false, modeDecidedByCaller: true });
    await viewer.whenSceneReady();
    expect(planner.store.getSnapshot().placed.find(p => p.id === PLACEMENTS[0])!.signalMappings).toHaveLength(1);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
  });

  it('refuses bind and unbind under an active variant without touching store, runtime or history', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const variants = new VariantStore({ apply: async () => { throw new Error('must not apply'); }, readBase: () => null });
    const created = variants.create('Test');
    if (!created.ok) throw new Error(created.error);
    const target = createVariantEditTarget({ store: variants, variantId: created.id!, host: viewer, check: () => ({ ok: true }) });
    setActiveEditTarget(target);
    try {
      const before = structuredClone(planner.store.getSnapshot().placed);
      const apply = vi.spyOn(viewer.signalBindingManager!, 'applyMappings');
      expect(await bind(viewer)).toMatchObject({ ok: false, details: { reason: expect.stringContaining('placement-mapping-variant') } });
      expect(await unbind(viewer)).toMatchObject({ ok: false });
      expect(planner.store.getSnapshot().placed).toEqual(before);
      expect(store!.document.opCount).toBe(0);
      expect(apply).not.toHaveBeenCalled();
      expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    } finally { target.dispose(); }
  });

  it.each(['awaited', 'verdict', 'readback'] as const)('a refused %s write leaves every state unchanged and never applies runtime first', async (mode) => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const before = structuredClone(planner.store.getSnapshot().placed);
    const base = bindEditTarget(getActiveEditTarget());
    const write = vi.fn(async () => { if (mode === 'awaited') throw new Error('test-write-refused'); });
    const check = vi.fn(() => mode === 'verdict' ? { ok: false as const, reason: 'test-verdict-refused' } : { ok: true as const });
    setActiveEditTarget({ ...base, trySetField: check, setFieldAsync: write });
    const apply = vi.spyOn(viewer.signalBindingManager!, 'applyMappings');
    const reason = mode === 'awaited' ? 'test-write-refused' : mode === 'verdict' ? 'test-verdict-refused' : 'placement-mapping-write-refused';
    expect(await bind(viewer, PLACEMENTS[0], 'Motor', SIGNALS[1])).toMatchObject({ ok: false, details: { reason: expect.stringContaining(reason) } });
    expect(await unbind(viewer)).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
    expect(check).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(mode === 'verdict' ? 0 : 2);
    expect(planner.store.getSnapshot().placed).toEqual(before);
    expect(store!.document.opCount).toBe(0);
    expect(apply).not.toHaveBeenCalled();
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
  });

  it('a queued bind awaits the captured document target even when the active target changes', async () => {
    const { viewer } = await loadLayout(await documentBytes(), false);
    const captured = bindEditTarget(getActiveEditTarget());
    let release!: () => void;
    const hold = enqueueBind(captured, () => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    await Promise.resolve();
    const pending = bind(viewer);
    await vi.waitFor(() => expect(isBindPending(PLACEMENTS[0])).toBe(true));
    setActiveEditTarget({ ...captured, setFieldAsync: async () => { throw new Error('wrong-target'); } });
    release(); await hold;
    expect(await pending).toMatchObject({ ok: true, value: { persisted: true } });
    expect(store!.document.opCount).toBe(1);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
  });

  it('prev/next are stored deep copies without a converter, retaining unresolved addresses and external names', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    setStoredSignalMappingConverter(null);
    const target = { kind: 'placed' as const, placedId: PLACEMENTS[0], node: planner.getPlacedRootById(PLACEMENTS[0])! };
    const persistence = createSignalBindingPersistence(viewer, target);
    const unresolved: SignalMapping = { slot: 'Missing', componentAddress: 'lost#component', sourceAddress: '#lost-source',
      sourceKind: 'internal', signal: 'Unresolved.Name', direction: 'plcOutput', enabled: true,
      unitScale: { field: 'Scale', factor: 1000, from: 'm', to: 'mm' } };
    const external: SignalMapping = { slot: 'Other', componentAddress: '#lost-component', sourceKind: 'connect',
      signal: 'PLC.External.Name', interfaceId: 'external', direction: 'plcOutput', enabled: true };
    persistence.write([...persistence.read(), unresolved, external]);
    expect(store!.document.opCount).toBe(0);
    const next = persistence.read();
    next[0].enabled = false;
    await persistence.writeAsync!(next, bindEditTarget(getActiveEditTarget()));
    const op = store!.document.ops[0] as { prev: SignalMapping[]; value: SignalMapping[] };
    expect(op.prev[0].componentPath).toBeUndefined(); expect(op.value[0].componentPath).toBeUndefined();
    expect(op.prev[1]).toEqual(unresolved); expect(op.value[1]).toEqual(unresolved);
    expect(op.prev[2]).toEqual(external); expect(op.value[2]).toEqual(external);
    unresolved.unitScale!.factor = 7;
    next[1].unitScale!.factor = 9;
    expect(op.prev[1].unitScale!.factor).toBe(1000);
    expect(op.value[1].unitScale!.factor).toBe(1000);
    expect(op.prev).not.toBe(op.value);
    await store!.undo();
    expect(persistence.read()[0].enabled).toBe(true);
    expect(persistence.read()[1].sourceAddress).toBe('#lost-source');
    await store!.redo();
    expect(persistence.read()[0].enabled).toBe(false);
    expect(persistence.read()[2].signal).toBe('PLC.External.Name');
  });

  it('asset document executor projects mapping edits, undo and redo into the same store and runtime', async () => {
    const { viewer, planner } = await loadLayout(await documentBytes(), false);
    const asset = new AssetDocument(viewer, { id: 'mapping-asset', name: 'MappingAsset', base: { kind: 'document', documentId: DOC_ID, path: DOC_PATH, name: 'MappingAsset' } });
    setActiveEditTarget({ available: true, persistsTo: 'asset', documentKey: asset, assetDocument: asset,
      setField: (...args) => asset.setFieldAwaited(...args), setFieldAsync: (...args) => asset.setFieldAwaited(...args),
      unsetField: () => {}, withTransaction: (label, fn) => asset.withTransaction(label, fn) });
    try {
      expect(await bind(viewer)).toMatchObject({ ok: true, value: { persisted: true } });
      expect(asset.document.opCount).toBe(1); expect(store!.document.opCount).toBe(0);
      const record = () => planner.store.getSnapshot().placed.find(p => p.id === PLACEMENTS[0])!.signalMappings;
      expect(record()).toHaveLength(1);
      await asset.undo();
      expect(record()).toEqual([]);
      expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBeUndefined();
      await asset.redo();
      expect(record()).toHaveLength(1);
      expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    } finally { asset.dispose(); }
  });

  it('load enrichment and save without edits record no op and keep the saved bytes identical', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const original = project!.files.get(DOC_PATH)!.slice();
    // Drive the actual onModelLoaded restore/enrichment branch with a legacy
    // CONNECT mapping missing provider identity, after deferred placements settle.
    viewer.signalStore!.register('PLC.Legacy', 'Connect/Legacy', true, 'PLCOutputBool');
    viewer.signalStore!.registerSignalProvider({ interfaceId: 'legacy-plc', signal: 'PLC.Legacy' }, true);
    const root = planner.getPlacedRootById(PLACEMENTS[0])!;
    const motor = findByName(root, 'Motor')!;
    const motorPath = viewer.registry!.getPathForNode(motor)!;
    // A wired slot (rather than direct-property) enriches a missing provider identity.
    viewer.registry!.getByPath<{ Forward: string }>('Drive_Simple', motorPath)!.Forward = SIGNALS[0];
    motor.userData.realvirtual.Drive_Simple.Forward = { type: 'ComponentReference',
      path: viewer.signalStore!.getPath(SIGNALS[0]), componentType: 'PLCOutputBool' };
    viewer.signalBindingManager!.unbindAll(PLACEMENTS[0]);
    expect(viewer.signalBindingManager!.getElementSlots(PLACEMENTS[0], root).find(s => s.slot === 'Forward')?.kind).toBe('mapped-signal');
    planner.store.updateSignalMappings(PLACEMENTS[0], [{ componentPath: 'Motor', slot: 'Forward',
      signal: 'PLC.Legacy', sourceKind: 'connect', direction: 'plcInput', enabled: true }]);
    const update = vi.spyOn(planner.store, 'updateSignalMappings');
    const plugin = viewer.getPlugin<SignalBindPlugin>('signal-bind')!;
    plugin.onModelLoaded({ root: viewer.currentModelRoot! } as Parameters<SignalBindPlugin['onModelLoaded']>[0], viewer);
    expect(update).toHaveBeenCalledWith(PLACEMENTS[0], expect.arrayContaining([
      expect.objectContaining({ signal: 'PLC.Legacy', interfaceId: 'legacy-plc' }),
    ]));
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    expect(store!.document.opCount).toBe(0);
    await store!.save();
    expect(store!.document.opCount).toBe(0);
    expect(project!.files.get(DOC_PATH)).toEqual(original);
  });

  it.each(['path', 'address'] as const)('bind A, rename to B, undo both, redo both stays consistent (%s)', async (form) => {
    const { viewer, planner } = await loadLayout(await documentBytes(), false);
    expect(await bind(viewer)).toMatchObject({ ok: true });
    const root = planner.getPlacedRootById(PLACEMENTS[0])!;
    if (form === 'path') {
      // Legacy path mappings must also be fixed; source addresses can mask stale names.
      const mappings = structuredClone(planner.store.getSnapshot().placed[0].signalMappings!);
      delete mappings[0].sourceAddress;
      await store!.applyOp({ id: 'legacy-bind', ts: 1, schemaV: 1, kind: 'setField',
        nodePath: viewer.registry!.getPathForNode(root)!, componentType: 'PlacementMeta',
        fieldName: 'signalMappings', value: mappings, prev: [] });
    }
    const before = store!.document.opCount;
    const update = vi.spyOn(planner.store, 'updateSignalMappings');
    const coordinator = getSignalRenameCoordinator(viewer);
    const result = await coordinator.apply(await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed'));
    expect(result.status).toBe('committed');
    expect(store!.document.opCount).toBe(before + 1);
    const op = store!.document.ops.at(-1)!;
    expect(op).toMatchObject({ kind: 'composite', meta: { journalId: result.journalId },
      ops: expect.arrayContaining([expect.objectContaining({ componentType: 'PlacementMeta', fieldName: 'signalMappings',
        value: [expect.objectContaining({ signal: 'Model.Renamed',
          sourceAddress: '#c2427000-0000-5000-8000-000000000001' })] })]) });
    const assertBound = (signal: string) => {
      expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe(signal);
      expect(root.userData.realvirtual.PlacementMeta.signalMappings[0].signal).toBe(signal);
      expect(viewer.signalStore!.get(signal)).toBe(true);
      expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
      tick(handle!, 4);
      const motor = findByName(root, 'Motor')!;
      expect(viewer.registry!.getByPath<RVDrive>('Drive', viewer.registry!.getPathForNode(motor)!)!.currentSpeed).toBe(SPEED);
    };
    assertBound('Model.Renamed');
    expect(update.mock.calls.filter(c => c[0] === PLACEMENTS[0])).toHaveLength(1);
    await store!.undo(); // The rename is above the bind and must undo as one step.
    assertBound(SIGNALS[0]);
    expect(update.mock.calls.filter(c => c[0] === PLACEMENTS[0])).toHaveLength(2);
    expect(store!.document.opCount).toBe(before);
    await store!.undo();
    expect(planner.store.getSnapshot().placed[0].signalMappings).toEqual([]);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBeUndefined();
    await store!.redo();
    assertBound(SIGNALS[0]);
    await store!.redo();
    assertBound('Model.Renamed');
    expect(store!.document.opCount).toBe(before + 1);
    expect(update.mock.calls.filter(c => c[0] === PLACEMENTS[0])).toHaveLength(5);
  });

  it('the asset projection of the owning document carries mappings in the same tagged transaction', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const asset = new AssetDocument(viewer, { id: 'rename-mapping-asset', name: 'MappingAsset',
      adopt: store!.document,
      base: { kind: 'document', documentId: DOC_ID, path: DOC_PATH, name: 'MappingAsset' } });
    const coordinator = new SignalRenameCoordinator(viewer, () => createDefaultSignalRenameEnvironment(viewer, {
      model: signalRenameDocTargetForAsset(viewer, asset), overlay: null,
    }));
    try {
      expect((await coordinator.apply(await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed'))).status)
        .toBe('committed');
      expect(store!.document).toBe(asset.document);
      expect(store!.document.opCount).toBe(1);
      expect(asset.document.opCount).toBe(1);
      expect(asset.document.ops[0]).toMatchObject({ kind: 'composite',
        ops: expect.arrayContaining([expect.objectContaining({ componentType: 'PlacementMeta', fieldName: 'signalMappings' })]) });
      for (const [move, name] of [['undo', SIGNALS[0]], ['redo', 'Model.Renamed']] as const) {
        await asset[move]();
        expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe(name);
        expect(planner.getPlacedRootById(PLACEMENTS[0])!.userData.realvirtual.PlacementMeta.signalMappings[0].signal).toBe(name);
        expect(viewer.signalStore!.get(name)).toBe(true);
        expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
      }
      expect(asset.document.historyHead()).toMatchObject({ undoLen: 1, redoLen: 0 });
    } finally { coordinator.dispose(); asset.dispose(); }
  });

  it('a scene placement with its signal owner in another asset document saves B without an overlay', async () => {
    const { viewer, planner } = await loadLayout(patchMappings(sceneSave, meta => {
      // Resolve the legacy source name against its defining asset occurrence.
      for (const mapping of meta.signalMappings ?? []) delete mapping.sourceAddress;
    }), false);
    const signal = viewer.registry!.getNode(viewer.signalStore!.getPath(SIGNALS[0])!)!;
    // Give the defining signal its own document occurrence; the placement's
    // reference root remains in the scene occurrence, outside that asset.
    viewer.registry!.unregisterNodeId(signal);
    viewer.registry!.registerDocument(signal, 'signal-asset');
    const asset = new AssetDocument(viewer, { id: 'signal-owner-asset', name: 'Signals',
      base: { kind: 'document', documentId: 'signal-asset', path: 'models/Signals.glb', name: 'Signals' } });
    const coordinator = new SignalRenameCoordinator(viewer, () => createDefaultSignalRenameEnvironment(viewer, {
      model: signalRenameDocTargetForAsset(viewer, asset), overlay: null,
    }));
    try {
      const result = await coordinator.apply(await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed'));
      expect(result.status).toBe('committed');
      expect(asset.document.ops[0]).toMatchObject({ kind: 'composite', meta: { journalId: result.journalId } });
      expect(store!.document.ops[0]).toMatchObject({ kind: 'composite', meta: { journalId: result.journalId },
        ops: [expect.objectContaining({ componentType: 'PlacementMeta', fieldName: 'signalMappings' })] });
      const assetOp = asset.document.ops[0];
      expect(assetOp.kind === 'composite' && assetOp.ops.some(op => op.kind === 'setField' && op.componentType === 'PlacementMeta')).toBe(false);
      await asset.undo();
      expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe(SIGNALS[0]);
      expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
      await store!.redo();
      expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe('Model.Renamed');
      expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
      expect(await store!.save()).toBe('saved');
      expect(storedMappings(project!.files.get(DOC_PATH)!)[0][0].signal).toBe('Model.Renamed');
    } finally { coordinator.dispose(); asset.dispose(); }
  });

  it.each(['viewer-only', 'missing-root', 'missing-path'] as const)('rename keeps the store/runtime fallback (%s)', async (mode) => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const root = planner.getPlacedRootById(PLACEMENTS[0])!;
    if (mode === 'viewer-only') setSceneStore(null as never);
    if (mode === 'missing-root') delete root.userData._layoutId;
    if (mode === 'missing-path') {
      const getPath = viewer.registry!.getPathForNode.bind(viewer.registry!);
      vi.spyOn(viewer.registry!, 'getPathForNode').mockImplementation(node => node === root ? null : getPath(node));
    }
    const coordinator = getSignalRenameCoordinator(viewer);
    const result = await coordinator.apply(await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed'));
    expect(result.status).toBe('committed');
    expect(viewer.signalStore!.get('Model.Renamed')).toBe(true);
    expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe('Model.Renamed');
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    tick(handle!, 4);
    const motor = findByName(root, 'Motor')!;
    expect(viewer.registry!.getByPath<RVDrive>('Drive', viewer.registry!.getPathForNode(motor)!)!.currentSpeed).toBe(SPEED);
    expect(store!.document.ops.flatMap(op => op.kind === 'composite' ? op.ops : [op])
      .filter(op => op.kind === 'setField' && op.componentType === 'PlacementMeta')).toEqual([]);
    if (mode === 'viewer-only') expect(store!.document.opCount).toBe(0);
    else {
      await store!.undo();
      expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe(SIGNALS[0]);
      await store!.redo();
      expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe('Model.Renamed');
    }
  });

  it('a refused placement-op write rolls back the signal, mapping projection and history', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const root = planner.getPlacedRootById(PLACEMENTS[0])!;
    const before = structuredClone(root.userData.realvirtual.PlacementMeta.signalMappings);
    const applyOp = store!.applyOp.bind(store!);
    const write = vi.spyOn(store!, 'applyOp').mockImplementation(async (op, options) => {
      if (op.kind === 'setField' && op.componentType === 'PlacementMeta') throw new Error('placement-op refused');
      return applyOp(op, options);
    });
    const coordinator = getSignalRenameCoordinator(viewer);
    const result = await coordinator.apply(await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed'));
    expect(result).toMatchObject({ status: 'aborted', reason: 'placement-op refused' });
    expect(write.mock.calls.some(([op]) => op.kind === 'setField' && op.componentType === 'PlacementMeta')).toBe(true);
    expect(root.userData.realvirtual.PlacementMeta.signalMappings).toEqual(before);
    expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe(SIGNALS[0]);
    expect(viewer.signalStore!.get(SIGNALS[0])).toBe(true);
    expect(viewer.signalStore!.get('Model.Renamed')).toBeUndefined();
    expect(viewer.signalStore!.hasPendingRename).toBe(false);
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    expect(store!.document.historyHead()).toMatchObject({ undoLen: 0, redoLen: 0 });
  });

  it('rename rollback restores mapping history, store and runtime without new undo entries', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const root = planner.getPlacedRootById(PLACEMENTS[0])!;
    const before = structuredClone(root.userData.realvirtual.PlacementMeta.signalMappings);
    const coordinator = getSignalRenameCoordinator(viewer);
    const plan = await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed');
    const { historianStore } = await import('../src/core/hmi/historian-store');
    historianStore.setSelectedSignals([SIGNALS[0]]);
    const withHistorian = await coordinator.plan(plan.nodePath, 'Model.Renamed');
    vi.spyOn(historianStore, 'setSelectedSignals').mockImplementationOnce(() => { throw new Error('late failure'); });
    expect((await coordinator.apply(withHistorian)).status).toBe('aborted');
    expect(root.userData.realvirtual.PlacementMeta.signalMappings).toEqual(before);
    expect(planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe(SIGNALS[0]);
    expect(viewer.signalStore!.get(SIGNALS[0])).toBe(true);
    expect(viewer.signalStore!.get('Model.Renamed')).toBeUndefined();
    expect(viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
    tick(handle!, 4);
    const motor = findByName(root, 'Motor')!;
    expect(viewer.registry!.getByPath<RVDrive>('Drive', viewer.registry!.getPathForNode(motor)!)!.currentSpeed).toBe(SPEED);
    expect(store!.document.historyHead()).toMatchObject({ undoLen: 0, redoLen: 0 });
  });

  it('rename + save keeps B in document mappings and reloads live', async () => {
    const { viewer, planner } = await loadLayout(sceneSave, false);
    const coordinator = getSignalRenameCoordinator(viewer);
    const plan = await coordinator.plan(viewer.signalStore!.getPath(SIGNALS[0])!, 'Model.Renamed');
    expect((await coordinator.apply(plan)).status).toBe('committed');
    expect(planner.store.getSnapshot().placed.find(p => p.id === PLACEMENTS[0])!.signalMappings![0].signal).toBe('Model.Renamed');
    expect(await store!.save()).toBe('saved');
    const bytes = project!.files.get(DOC_PATH)!.slice();
    expect(storedMappings(bytes)[0][0].signal).toBe('Model.Renamed');
    dispose();
    const reloaded = await loadLayout(bytes, false);
    expect(reloaded.viewer.signalStore!.get('Model.Renamed')).toBe(true);
    expect(reloaded.planner.store.getSnapshot().placed[0].signalMappings![0].signal).toBe('Model.Renamed');
    expect(reloaded.planner.store.getSnapshot().placed.find(p => p.id === PLACEMENTS[0])!.signalMappings![0].sourceAddress).toBeTruthy();
    expect(reloaded.viewer.signalBindingManager!.getBindingLiveness(PLACEMENTS[0], 'Forward', 'Motor')).toBe('live');
  });
});
