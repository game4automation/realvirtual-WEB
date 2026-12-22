// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Box3, BoxGeometry, BufferAttribute, CanvasTexture, Color, Group, InstancedMesh, Matrix4, Mesh, MeshDepthMaterial, MeshStandardMaterial, SRGBColorSpace, Vector3 } from 'three';
import { RGBADepthPacking } from 'three';
import { DirectionalLight, Frustum, Light, OrthographicCamera, PlaneGeometry, Sphere, WebGLRenderTarget, type WebGLRenderer } from 'three';
import { createTestViewer, readRenderTargetPixelsAsync, type TestViewerHandle } from './helpers/create-test-viewer';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';
import { LOAD_STACK_MESH_MARK, LoadStackTemplateView } from '../src/core/engine/rv-load-stack-view';
import { RVSource } from '../src/core/engine/rv-source';
import { computeTemplateAABBInfo } from '../src/core/engine/rv-mu';
import { RV_INACTIVE_KEY } from '../src/core/engine/rv-authored-inactive';
import { getMUDataHandle } from '../src/features/mu-data.body';
import { getMUDataDocumentAccess } from '../src/core/engine/rv-mu-data-doc-access';
import { LOAD_STACK_PLUGIN_ID, LoadStackPlugin } from '../src/features/load-stack.body';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { applyLiveEdit } from '../src/core/hmi/rv-value-resolver';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVGrip } from '../src/core/engine/rv-grip';
import { setComponentInstance } from '../src/core/engine/rv-component-registry';
import { subscribeProblems } from '../src/core/hmi/problems-store';
import { holdBVHGeometryBuffers } from '../src/core/engine/rv-bvh-build-port';

let handle: TestViewerHandle | null = null;
let consoleErrors: MockInstance<typeof console.error> | null = null;
const authoredResources: Array<{ dispose(): void }> = [];
function expectNoPluginFrameErrors(): void {
  expect(consoleErrors?.mock.calls.filter(args => args.some(arg =>
    typeof arg === 'string' && arg.includes('onBeforeFrame error'))) ?? []).toEqual([]);
}
afterEach(() => {
  try {
    handle?.dispose(); handle = null;
    for (const resource of authoredResources.splice(0)) resource.dispose();
    expectNoPluginFrameErrors();
  } finally {
    vi.restoreAllMocks(); consoleErrors = null; resetProblemsForTests();
  }
});

async function rig(cartonSource = false, logo = false, defaultOffset = false, preplaced = false, copies = 1, twoCartons = false,
  options: { childStack?: boolean; visibleSource?: boolean; desRunner?: boolean } = {}) {
  consoleErrors = vi.spyOn(console, 'error');
  handle = await createTestViewer('webgl', { desRunner: options.desRunner ?? false });
  const viewer = handle.viewer;
  viewer.loop.stop();
  const plant = new Group(); plant.name = 'LoadCell';
  const pallet = new Group(); pallet.name = 'Pallet';
  pallet.position.set(2, .3, -1); pallet.rotation.y = .37;
  const palletId = '10000000-0000-4000-8000-000000000001';
  const cartonId = '10000000-0000-4000-8000-000000000002';
  pallet.userData.realvirtual = {
    NodeId: palletId, MU: {},
    MUData: { Data: '{"sku":"A","qty":0}', Fields: [] },
    LoadStack: {
      ...(defaultOffset ? {} : { Offset: { x: 100, y: 144, z: 200 } }),
      Colors: [{ Key: 'A', Color: '#ff0000' }, { Key: 'B', Color: '#0000ff' }],
      DefaultColor: '#aa8855',
      CartonMesh: cartonSource ? { type: 'ComponentReference', address: `#${cartonId}`, componentType: '' } : null,
    },
  };
  if (options.childStack) {
    // Factories read the exact component key: each LoadStack needs its own node.
    const child = new Group(); child.name = 'OtherStack';
    child.userData.realvirtual = { LoadStack: {
      ...pallet.userData.realvirtual.LoadStack, CountPath: 'otherQty',
    } };
    pallet.add(child);
  }
  const base = new Mesh(new BoxGeometry(1.2, .144, .8), new MeshStandardMaterial({ color: '#888888' }));
  base.position.y = .072; pallet.add(base);
  authoredResources.push(base.geometry, base.material);
  if (cartonSource) {
    const mount = new Group(); mount.name = 'CartonMount'; mount.position.set(.21, .03, -.17); mount.rotation.y = .24;
    const carton = new Mesh(new BoxGeometry(.4, .25, .3), new MeshStandardMaterial({ color: '#ffffff', roughness: .63 }));
    if (logo) {
      const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 16;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#ffffff'; context.fillRect(0, 0, 32, 16);
      context.fillStyle = '#245fa5'; context.fillRect(4, 4, 8, 8);
      context.fillStyle = '#171717'; context.fillText('RV', 14, 12);
      const map = new CanvasTexture(canvas); map.colorSpace = SRGBColorSpace;
      carton.material.map = map; authoredResources.push(map);
    }
    carton.name = 'Carton'; carton.position.set(.07, .02, .05); carton.rotation.z = .11; carton.scale.set(.9, 1.1, .8);
    // The existing authored inactive convention applies before MU sizing and cloning.
    carton.userData.realvirtual = { NodeId: cartonId, activeSelf: options.visibleSource ?? false };
    mount.add(carton); pallet.add(mount);
    authoredResources.push(carton.geometry, carton.material);
    if (twoCartons) {
      const other = carton.clone(); other.name = 'OtherCarton';
      other.userData.realvirtual.NodeId = '10000000-0000-4000-8000-000000000003';
      pallet.add(other);
    }
  }
  const emitter = new Group(); emitter.name = 'Source';
  emitter.userData.realvirtual = { Source: {
    Enabled: true, AutomaticGeneration: false, ThisObjectAsMU: { address: `#${palletId}` },
  } };
  plant.add(pallet, emitter);
  for (let i = 0; preplaced && i < copies; i++) {
    const placed = pallet.clone(true); placed.name = i ? `Preplaced${i}` : 'Preplaced'; placed.position.x += 3 * (i + 1);
    const rv = placed.userData.realvirtual;
    rv.NodeId = `20000000-0000-4000-8000-${String(i * 2 + 1).padStart(12, '0')}`;
    rv.MUData.Data = '{"sku":"A","qty":17}';
    if (cartonSource) {
      const carton = placed.getObjectByName('Carton')!;
      carton.userData.realvirtual.NodeId = `20000000-0000-4000-8000-${String(i * 2 + 2).padStart(12, '0')}`;
      rv.LoadStack.CartonMesh.address = `#${carton.userData.realvirtual.NodeId}`;
    }
    plant.add(placed);
  }
  // loadModel runs the production prepare/bake/place/build pipeline.
  await viewer.loadModel('load-stack.glb', { data: await objectToGlb(plant) });
  await viewer.whenSceneReady();
  const source = viewer.registry!.getByPath<RVSource>('Source', 'LoadCell/Source')!;
  const template = source.muTemplate!;
  const config = viewer.registry!.getByPath<RVLoadStack>('LoadStack', 'LoadCell/Pallet')!;
  expect(source).toBeInstanceOf(RVSource); expect(config).toBeInstanceOf(RVLoadStack);
  const store = getMUDataHandle(viewer)!.store;
  const plugin = viewer.getPlugin<LoadStackPlugin>(LOAD_STACK_PLUGIN_ID)!;
  const spawn = () => {
    const mu = source.spawnMU();
    expect(mu).toBeTruthy(); expect(mu!.isInstanced).toBe(false);
    viewer.transportManager!.mus.push(mu!);
    return mu as RVMovingUnit;
  };
  const frame = () => { expect(viewer.renderFrameForCapture()).toBe(true); expectNoPluginFrameErrors(); };
  const write = (mu: RVMovingUnit, value: Record<string, unknown>) => {
    expect(store.set(mu.id, '', value, 'test:load-stack')).toBe(true);
  };
  const cartons = (mu: RVMovingUnit) => {
    const meshes = mu.node.children.filter(child => child.userData[LOAD_STACK_MESH_MARK] === true);
    expect(meshes).toHaveLength(1);
    expect(meshes[0]).toBeInstanceOf(InstancedMesh);
    return meshes[0] as InstancedMesh;
  };
  viewer.setCameraPose(new Vector3(5, 4, 5), new Vector3(0, .5, 0), { projection: 'perspective' });
  return { viewer, source, template, config, store, plugin, spawn, frame, write, cartons };
}

function expectColor(mesh: InstancedMesh, index: number, hex: string): void {
  const actual = new Color(); mesh.getColorAt(index, actual);
  const expected = new Color(hex);
  expect(actual.r).toBeCloseTo(expected.r, 6);
  expect(actual.g).toBeCloseTo(expected.g, 6);
  expect(actual.b).toBeCloseTo(expected.b, 6);
}

describe('LoadStack drawing in the real webgl viewer (plan-2477 9.2a/b)', () => {
  it.each(['dispose', 'placement removal'])('drops live template references on %s and never rebuilds released resources', async reason => {
    const h = await rig(); const a = h.spawn(), b = h.spawn();
    h.write(a, { qty: 3 }); h.write(b, { qty: 4 }); h.frame();
    const x = h.cartons(a), y = h.cartons(b);
    const freed = [x, y, x.geometry, x.material as MeshStandardMaterial, x.customDepthMaterial!]
      .map(resource => vi.spyOn(resource, 'dispose'));
    const update = vi.spyOn(LoadStackTemplateView.prototype, 'update');
    if (reason === 'dispose') h.config.dispose();
    else h.viewer.emit('layout-content-removed', { root: h.template.parent! } as never);
    expect(x.parent).toBeNull(); expect(y.parent).toBeNull();
    h.write(a, { qty: 9 }); h.write(b, { qty: 12 }); h.frame();
    expect(update).not.toHaveBeenCalled();
    expect(freed.every(spy => spy.mock.calls.length === 1)).toBe(true);
    expect((h.config as unknown as { listeners: Set<unknown> }).listeners.size).toBe(0);
    for (const mu of [a, b]) expect(mu.node.children.filter(n => n.userData[LOAD_STACK_MESH_MARK])).toEqual([]);
  }, 60_000);

  it('rescans a template after its component is disposed and recreated', async () => {
    const h = await rig(); const a = h.spawn(); h.write(a, { qty: 3 }); h.frame(); h.config.dispose();
    const replacement = new RVLoadStack(h.config.node); setComponentInstance(replacement.node, replacement);
    replacement.reapplyConfig();
    const b = h.spawn(); h.write(b, { qty: 17 }); h.frame();
    expect(h.cartons(b).count).toBe(17);
    expect(h.cartons(a).count).toBe(3);
  }, 60_000);

  it.each(['mu-data-runtime', LOAD_STACK_PLUGIN_ID])('keeps authored-visible clone sources hidden while %s is off', async id => {
    const hold = holdBVHGeometryBuffers(); authoredResources.push({ dispose: hold.release }); await hold.ready;
    const h = await rig(true, false, false, false, 1, false, { visibleSource: true });
    const mus = [h.spawn(), h.spawn()];
    for (const mu of mus) h.write(mu, { qty: 9 });
    h.frame();
    for (const mu of mus) expect(h.cartons(mu).count).toBe(9);
    h.viewer.setPluginUserEnabled(id, false); h.frame();
    for (const mu of mus) {
      expect(mu.node.getObjectByName('Carton')!.visible).toBe(false);
      expect(mu.node.children.filter(n => n.userData[LOAD_STACK_MESH_MARK] === true)).toEqual([]);
    }
    expect(h.config.CartonMesh!.visible).toBe(false);
    h.viewer.setPluginUserEnabled(id, true);
    await h.viewer.whenSceneReady(); await Promise.resolve();
    // MU data clears its documents on disable; provide fresh data for these same live clones.
    if (id === 'mu-data-runtime') for (const mu of mus) h.store.initialize(mu.id, { Fields: [], Data: '{"qty":9}' });
    for (const mu of mus) h.write(mu, { qty: 9 });
    h.frame();
    for (const mu of mus) {
      expect(h.cartons(mu).count).toBe(9);
      expect(mu.node.getObjectByName('Carton')!.visible).toBe(false);
    }
    const next = h.spawn(); h.write(next, { qty: 3 }); h.frame();
    expect(h.cartons(next).count).toBe(3); expect(next.node.getObjectByName('Carton')!.visible).toBe(false);
  }, 60_000);

  it.each(['root', 'child'])('recreates the %s stack on distinct template nodes for existing and subsequent MUs without disturbing the other', async target => {
    const h = await rig(false, false, false, false, 1, false, { childStack: true });
    const child = h.viewer.registry!.getByPath<RVLoadStack>('LoadStack', 'LoadCell/Pallet/OtherStack')!;
    expect(child).toBeInstanceOf(RVLoadStack); expect(child.node).not.toBe(h.config.node);
    expect(child.CountPath).toBe('otherQty');
    const config = target === 'root' ? h.config : child;
    const retainedCount = target === 'root' ? 7 : 3;
    const stacks = (mu: RVMovingUnit) => mu.node.children.filter(n => n.userData[LOAD_STACK_MESH_MARK] === true) as InstancedMesh[];
    const a = h.spawn(); h.write(a, { qty: 3, otherQty: 7 }); h.frame();
    const before = stacks(a); expect(before.map(mesh => mesh.count).sort()).toEqual([3, 7]);
    config.dispose(); h.frame();
    expect(stacks(a).map(mesh => mesh.count)).toEqual([retainedCount]);
    const retained = stacks(a)[0];
    const replacement = new RVLoadStack(config.node); replacement.CountPath = config.CountPath;
    setComponentInstance(replacement.node, replacement);
    replacement.reapplyConfig(); h.frame();
    expect(stacks(a).map(mesh => mesh.count).sort()).toEqual([3, 7]); expect(stacks(a)).toContain(retained);
    const b = h.spawn(); h.write(b, { qty: 5, otherQty: 9 }); h.frame();
    expect(stacks(b).map(mesh => mesh.count).sort()).toEqual([5, 9]);
    replacement.dispose(); h.frame(); expect(stacks(a)).toEqual([retained]);
    expect(stacks(b).map(mesh => mesh.count)).toEqual([target === 'root' ? 9 : 5]);
  }, 60_000);

  it('adds a stack to a previously scanned template and to its live loads', async () => {
    const h = await rig(); const a = h.spawn(); h.write(a, { qty: 3, extra: 8 }); h.frame();
    const first = h.cartons(a);
    const child = new Group(); child.name = 'AddedStack'; h.template.add(child);
    child.userData.realvirtual = { LoadStack: { CountPath: 'extra' } };
    const extra = new RVLoadStack(child); extra.CountPath = 'extra';
    setComponentInstance(extra.node, extra); extra.reapplyConfig(); h.frame();
    const stacks = (mu: RVMovingUnit) => mu.node.children.filter(n => n.userData[LOAD_STACK_MESH_MARK] === true) as InstancedMesh[];
    expect(stacks(a).map(mesh => mesh.count).sort()).toEqual([3, 8]); expect(stacks(a)).toContain(first);
    const b = h.spawn(); h.write(b, { qty: 2, extra: 6 }); h.frame();
    expect(stacks(b).map(mesh => mesh.count).sort()).toEqual([2, 6]); extra.dispose();
  }, 60_000);

  it('scans a template without stacks once, then invalidates that result when a stack is added', async () => {
    const h = await rig(); h.config.dispose();
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, false);
    const scan = vi.spyOn(h.template, 'traverse');
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, true);
    await h.viewer.whenSceneReady(); await Promise.resolve();
    const mus = Array.from({ length: 6 }, () => h.spawn()); h.frame();
    // Authored LoadStack extras still force clone MUs, even with no runtime component.
    expect(scan).toHaveBeenCalledTimes(1);
    h.plugin.onModelLoaded(); await h.viewer.whenSceneReady(); await Promise.resolve();
    expect(scan).toHaveBeenCalledTimes(1);
    const extra = new RVLoadStack(h.template); setComponentInstance(extra.node, extra); extra.reapplyConfig();
    for (const mu of mus) h.write(mu, { qty: 4 });
    const next = h.spawn(); h.write(next, { qty: 9 }); h.frame();
    expect(h.cartons(next).count).toBe(9);
    for (const mu of mus) expect(h.cartons(mu).count).toBe(4);
    extra.dispose();
  }, 60_000);

  it('keeps Problems clear and the preplaced carton draw through both simulation mode switches', async () => {
    const h = await rig(false, false, false, true, 3, false, { desRunner: true }); h.frame();
    await h.viewer.features.preloadAll();
    const snapshot = () => h.viewer.transportManager!.preplacedMUs.map(mu => {
      const mesh = h.cartons(mu);
      return { name: mu.node.name, count: mesh.count, matrices: Array.from(mesh.instanceMatrix.array),
        colors: Array.from(mesh.instanceColor!.array) };
    });
    const before = snapshot(); expect(before).toHaveLength(3); expect(before.every(draw => draw.count === 17)).toBe(true);
    const samples: string[][] = [];
    const sample = () => samples.push(getProblems().map(problem => problem.code));
    const off = subscribeProblems(sample), offMode = h.viewer.on('simulation-mode-changed', ({ mode }) => {
      // DES owns different documents and does not enroll the continuous preplaced
      // MUs. Keep this fixture's static pallets supplied with data in that mode too.
      if (mode === 'des') for (const mu of h.viewer.transportManager!.preplacedMUs) {
        expect(h.store.initialize(mu.id, { Fields: [], Data: '{"sku":"A","qty":17}' })).toBe(true);
      }
      sample();
    });
    try {
      for (const mode of ['des', 'continuous', 'des', 'continuous'] as const) {
        h.viewer.simulationKernel!.setMode(mode); expect(h.viewer.simulationKernel!.mode).toBe(mode); sample();
        await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame(); sample();
        expect(samples.flat()).not.toContain('load-stack-needs-mu-data'); expect(snapshot()).toEqual(before);
      }
    } finally { off(); offMode(); }
  }, 60_000);

  it('reset with preplaced pallets gives no problem and the same carton draw as the first load', async () => {
    const h = await rig(false, false, false, true, 3); h.frame();
    const snapshot = (mu: RVMovingUnit) => {
      const mesh = h.cartons(mu);
      return { count: mesh.count, colours: Array.from({ length: mesh.count }, (_, index) => {
        const colour = new Color(); mesh.getColorAt(index, colour); return colour.toArray();
      }) };
    };
    const before = new Map(h.viewer.transportManager!.preplacedMUs.map(mu => [mu.node.name, snapshot(mu)]));
    expect(before.size).toBe(3);
    for (const draw of before.values()) expect(draw.count).toBe(17);
    const samples: string[][] = [];
    const sample = () => samples.push(getProblems().map(problem => problem.code));
    const off = subscribeProblems(sample);
    const offReset = h.viewer.on('simulation-reset', sample);
    let completed = false;
    const offComplete = h.viewer.on('simulation-reset-complete', () => { completed = true; sample(); });
    try {
      sample();
      h.viewer.resetSimulation(); sample();
      expect(completed).toBe(true);
      await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame(); sample();
      expect(samples.flat()).not.toContain('load-stack-needs-mu-data');
      const after = new Map(h.viewer.transportManager!.preplacedMUs.map(mu => [mu.node.name, snapshot(mu)]));
      expect(after).toEqual(before);
    } finally { off(); offReset(); offComplete(); }
  }, 60_000);

  it('does not read documents or draw inside reset even before MU data enters its reset listener', async () => {
    const h = await rig(false, false, false, true, 3);
    // Reinstall MU data AFTER our frame callback: its documents gate is still open
    // when that callback runs. LoadStack must know the window independently.
    h.viewer.setPluginUserEnabled('mu-data-runtime', false);
    const access = getMUDataDocumentAccess(h.viewer)!;
    const originalGet = access.store.get.bind(access.store);
    const read = vi.spyOn(access.store, 'get');
    const update = vi.spyOn(LoadStackTemplateView.prototype, 'update');
    let windowOpen = false, inLoadStack = false, gateWasOpen = false, completed = false;
    const readsInWindow: unknown[][] = [];
    read.mockImplementation((...args) => {
      if (windowOpen && inLoadStack) readsInWindow.push(args);
      return originalGet(...args);
    });
    const beforeFrame = h.plugin.onBeforeFrame.bind(h.plugin);
    vi.spyOn(h.plugin, 'onBeforeFrame').mockImplementation(() => {
      inLoadStack = true;
      try { beforeFrame(); } finally { inLoadStack = false; }
    });
    const offReset = h.viewer.on('simulation-reset', () => {
      windowOpen = true; gateWasOpen = access.documentsActive === true;
      h.plugin.onBeforeFrame();
    });
    const offComplete = h.viewer.on('simulation-reset-complete', () => { windowOpen = false; completed = true; });
    try {
      h.viewer.setPluginUserEnabled('mu-data-runtime', true);
      await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame();
      const mu = h.spawn();
      h.write(mu, { sku: 'B', qty: 9 }); // Leave a pending draw for the reset callback.
      read.mockClear(); update.mockClear();
      h.viewer.resetSimulation();
      expect(gateWasOpen).toBe(true); expect(completed).toBe(true);
      expect(readsInWindow).toEqual([]);
      expect(update).not.toHaveBeenCalled();
      await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame();
      expect(read).toHaveBeenCalled(); expect(update).toHaveBeenCalled();
      for (const pallet of h.viewer.transportManager!.preplacedMUs) expect(h.cartons(pallet).count).toBe(17);
    } finally { offReset(); offComplete(); }
  }, 60_000);

  it('reports the dependency when the MU data feature is absent', async () => {
    consoleErrors = vi.spyOn(console, 'error');
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer; viewer.loop.stop();
    expect(getMUDataDocumentAccess(viewer)).toBeNull();
    viewer.use(new LoadStackPlugin(), 'core');
    expect(viewer.renderFrameForCapture()).toBe(true); expectNoPluginFrameErrors();
    expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toHaveLength(1);
  }, 60_000);

  it('reports the dependency when documents are off outside reset', async () => {
    const h = await rig();
    const access = getMUDataDocumentAccess(h.viewer)!;
    expect(access.active).toBe(true);
    vi.spyOn(access, 'documentsActive', 'get').mockReturnValue(false);
    const mu = h.spawn(); h.frame();
    expect(mu.node.children.some(node => node.userData[LOAD_STACK_MESH_MARK])).toBe(false);
    expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toHaveLength(1);
  }, 60_000);

  it.each([false, true])('restores carton source visibility in live and newly spawned clones (hidden: %s)', async hidden => {
    const hold = holdBVHGeometryBuffers(); authoredResources.push({ dispose: hold.release });
    await hold.ready;
    const h = await rig(true, false, false, false, 1, true);
    const a = h.template.getObjectByName('Carton') as Mesh;
    const b = h.template.getObjectByName('OtherCarton') as Mesh;
    h.config.CartonMesh = null; h.config.reapplyConfig('CartonMesh');
    expect(a.geometry.index!.array.byteLength).toBeGreaterThan(0);
    expect(b.geometry.index!.array.byteLength).toBeGreaterThan(0);
    a.visible = !hidden;
    if (hidden) a.userData[RV_INACTIVE_KEY] = true;
    else delete a.userData[RV_INACTIVE_KEY];
    b.visible = true; delete b.userData[RV_INACTIVE_KEY];
    h.config.CartonMesh = a; h.config.reapplyConfig('CartonMesh');
    const mu = h.spawn(); h.write(mu, { qty: 3 }); h.frame();
    expect(h.cartons(mu).count).toBe(3);
    expect(h.cartons(mu).geometry.type).not.toBe('BoxGeometry');
    const cloneA = mu.node.getObjectByName(a.name)!;
    const cloneB = mu.node.getObjectByName(b.name)!;
    h.config.CartonMesh = b; h.config.reapplyConfig('CartonMesh'); h.frame();
    expect(a.visible).toBe(!hidden); expect(cloneA.visible).toBe(!hidden); expect(cloneB.visible).toBe(false);
    h.config.CartonMesh = null; h.config.reapplyConfig('CartonMesh'); h.frame();
    expect(b.visible).toBe(true); expect(cloneB.visible).toBe(true);
    h.config.CartonMesh = a; h.config.reapplyConfig('CartonMesh'); h.frame();
    const pending = h.spawn(); // Disposal before its first drawing frame must also restore it.
    const pendingA = pending.node.getObjectByName(a.name)!;
    h.config.dispose();
    expect(a.visible).toBe(!hidden); expect(cloneA.visible).toBe(!hidden); expect(pendingA.visible).toBe(!hidden);
    expect(cloneA.userData._rvLoadStack).toBeUndefined();
  }, 60_000);

  it('uses CartonSize boxes for a visible loaded source while its CPU buffers are away, then retires the problem', async () => {
    // Keep the REAL legacy BVH worker's response in flight. This reproduces the
    // measured kept-base case without depending on the worker/frame race duration.
    const postMessage = Worker.prototype.postMessage;
    const replies: Array<() => void> = [];
    let held = true;
    const release = () => { held = false; for (const reply of replies.splice(0)) reply(); };
    authoredResources.push({ dispose: release });
    vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message, transfer) {
      Reflect.apply(postMessage, this, [message, transfer]);
      if (!message?.options?.groups || !this.onmessage) return;
      const deliver = this.onmessage;
      this.onmessage = event => {
        if (held && event.data.serialized) replies.push(() => deliver.call(this, event));
        else deliver.call(this, event);
      };
    });
    const h = await rig();
    const source = h.template.children.find(node => (node as Mesh).isMesh) as Mesh;
    const position = source.geometry.getAttribute('position'), index = source.geometry.index!;
    expect(source.visible).toBe(true);
    expect(source.userData[RV_INACTIVE_KEY]).not.toBe(true);
    await vi.waitFor(() => expect(index.array.byteLength).toBe(0), { timeout: 10_000 });
    expect(position.array.byteLength).toBe(0);
    const cloneGeometry = vi.spyOn(source.geometry, 'clone');
    h.config.CartonMesh = source; h.config.reapplyConfig('CartonMesh');
    const a = h.spawn(), b = h.spawn();
    h.write(a, { qty: 3 }); h.write(b, { qty: 17 }); h.frame(); h.frame();
    expect(cloneGeometry).not.toHaveBeenCalled();
    const problems = () => getProblems().filter(p => p.code === 'load-stack-carton-source-unreadable');
    expect(problems()).toHaveLength(1);
    const finding = problems()[0];
    expect(finding).toMatchObject({ severity: 'warning', componentType: 'LoadStack',
      detail: expect.stringContaining('switched off in the model') });
    for (const [mu, count] of [[a, 3], [b, 17]] as const) {
      const mesh = h.cartons(mu);
      expect(mesh.count).toBe(count); expect(mesh.visible).toBe(true);
      expect(mesh.geometry.type).toBe('BoxGeometry');
      const size = mesh.geometry.boundingBox!.getSize(new Vector3());
      expect(size.toArray()).toEqual([h.config.CartonSize.x, h.config.CartonSize.z, h.config.CartonSize.y]
        .map(mm => expect.closeTo(mm / 1000, 6)));
    }
    const draw = vi.spyOn(h.cartons(a), 'onAfterRender');
    h.frame(); expect(draw).toHaveBeenCalled();
    h.write(a, { qty: 9 }); h.frame(); expect(problems()).toEqual([finding]);
    h.config.CartonMesh = null; h.config.reapplyConfig('CartonMesh'); h.frame();
    expect(problems()).toEqual([]); expect(h.cartons(a).count).toBe(9);
    // The kept geometry is borrowed by all clones; a successful response must
    // restore BOTH arrays, rather than leaving a permanently unreadable mesh.
    release();
    await vi.waitFor(() => expect(index.array.byteLength).toBeGreaterThan(0), { timeout: 10_000 });
    expect(position.array.byteLength).toBeGreaterThan(0);
    h.frame(); expectNoPluginFrameErrors();
  }, 60_000);

  it.each(['index', 'position', 'normal', 'uv', 'morph'])('falls back for an unreadable %s array and recovers the same source without an edit', async name => {
    const hold = holdBVHGeometryBuffers(); authoredResources.push({ dispose: hold.release });
    await hold.ready;
    const h = await rig(true);
    const source = h.config.CartonMesh as Mesh;
    const geometry = source.geometry;
    if (name === 'morph') geometry.morphAttributes.position = [new BufferAttribute(new Float32Array(72), 3)];
    const attribute = name === 'index' ? geometry.index!
      : name === 'morph' ? geometry.morphAttributes.position![0] : geometry.getAttribute(name);
    const storage = 'data' in attribute ? attribute.data : attribute;
    const array = storage.array;
    const returned = structuredClone(array, { transfer: [array.buffer as ArrayBuffer] });
    expect(attribute.count).toBeGreaterThan(0); expect(array.byteLength).toBe(0);
    const clone = vi.spyOn(geometry, 'clone');
    const a = h.spawn(); h.write(a, { qty: 3 }); h.frame(); h.frame();
    expect(clone).not.toHaveBeenCalled(); expect(h.cartons(a).geometry.type).toBe('BoxGeometry');
    const problems = () => getProblems().filter(p => p.code === 'load-stack-carton-source-unreadable');
    expect(problems()).toHaveLength(1);
    const fallback = h.cartons(a); const disposed = vi.spyOn(fallback.geometry, 'dispose');
    storage.array = returned;
    if (name === 'morph') delete geometry.morphAttributes.position;
    h.frame();
    expect(problems()).toEqual([]); expect(clone).toHaveBeenCalledTimes(1);
    expect(disposed).toHaveBeenCalledTimes(1); expect(fallback.parent).toBeNull();
    expect(h.cartons(a)).not.toBe(fallback); expect(h.cartons(a).count).toBe(3);
    // The problem follows the template owner, even while fallback is active.
    if (name === 'morph') geometry.morphAttributes.position = [attribute];
    storage.array = new (returned.constructor as typeof Float32Array)(0);
    h.config.reapplyConfig('CartonMesh'); h.frame(); expect(problems()).toHaveLength(1);
    h.config.dispose(); expect(problems()).toEqual([]);
    storage.array = returned;
    if (name === 'morph') delete geometry.morphAttributes.position;
  }, 60_000);

  it('changes the problem identity with its code and treats an external unreadable source as unusable', async () => {
    const hold = holdBVHGeometryBuffers(); authoredResources.push({ dispose: hold.release }); await hold.ready;
    const h = await rig(true); const mu = h.spawn(); h.write(mu, { qty: 3 });
    const source = h.config.CartonMesh as Mesh;
    const invalid = source.parent!;
    h.config.CartonMesh = invalid; h.config.reapplyConfig('CartonMesh'); h.frame();
    const problems = () => getProblems().filter(p => p.code.startsWith('load-stack-carton-source-'));
    const first = problems()[0]; expect(first.code).toBe('load-stack-carton-source-not-mesh');
    const attribute = source.geometry.index!, array = attribute.array;
    const returned = structuredClone(array, { transfer: [array.buffer as ArrayBuffer] });
    try {
      h.config.CartonMesh = source; h.config.reapplyConfig('CartonMesh'); h.frame();
      expect(problems()).toHaveLength(1);
      const second = problems()[0]; expect(second.code).toBe('load-stack-carton-source-unreadable');
      expect(second.id).not.toBe(first.id); expect(second.id.startsWith(`${second.code}:`)).toBe(true);
      const external = new Mesh(source.geometry, source.material); external.name = 'External carton';
      external.visible = false; // Its detached buffers belong to the diagnostic, not the scene draw.
      h.viewer.scene.add(external);
      try {
        h.config.CartonMesh = external; h.config.reapplyConfig('CartonMesh'); h.frame();
        expect(problems()).toHaveLength(1);
        const third = problems()[0]; expect(third.code).toBe('load-stack-carton-source-not-mesh');
        expect(third.id.startsWith(`${third.code}:`)).toBe(true);
        expect(third.detail).toContain('inside the load unit');
        expect(h.cartons(mu).geometry.type).toBe('BoxGeometry'); expect(h.cartons(mu).count).toBe(3);
        h.config.CartonMesh = null; h.config.reapplyConfig('CartonMesh'); h.frame(); expect(problems()).toEqual([]);
      } finally { external.removeFromParent(); }
    } finally { attribute.array = returned; }
  }, 60_000);

  it('attempts a failed constructor only once per configuration and frees its partial resources', async () => {
    const h = await rig(); const a = h.spawn(), b = h.spawn();
    const geometryDisposed = vi.spyOn(BoxGeometry.prototype, 'dispose');
    const materialDisposed = vi.spyOn(MeshStandardMaterial.prototype, 'dispose');
    const depthDisposed = vi.spyOn(MeshDepthMaterial.prototype, 'dispose');
    const configure = vi.spyOn(LoadStackTemplateView.prototype, 'configureData').mockImplementation(() => {
      throw new Error('constructor failure');
    });
    h.write(a, { qty: 3 }); h.write(b, { qty: 17 }); h.frame(); h.frame();
    h.write(a, { qty: 9 }); h.frame();
    expect(configure).toHaveBeenCalledTimes(1);
    expect(geometryDisposed).toHaveBeenCalledTimes(1);
    expect(materialDisposed).toHaveBeenCalledTimes(1); expect(depthDisposed).toHaveBeenCalledTimes(1);
    for (const mu of [a, b]) expect(mu.node.children.some(n => n.userData[LOAD_STACK_MESH_MARK] === true)).toBe(false);
    h.config.reapplyConfig('LayerGap'); h.frame(); expect(configure).toHaveBeenCalledTimes(2);
    configure.mockRestore(); h.config.reapplyConfig('DefaultColor'); h.frame();
    expect(h.cartons(a).count).toBe(9); expect(h.cartons(b).count).toBe(17);
  }, 60_000);

  it('keeps an unexpected source-copy failure on the fallback until the source configuration changes', async () => {
    const hold = holdBVHGeometryBuffers(); authoredResources.push({ dispose: hold.release });
    await hold.ready;
    const h = await rig(true);
    const source = h.config.CartonMesh as Mesh;
    const clone = vi.spyOn(source.geometry, 'clone').mockImplementation(() => { throw new Error('source copy failed'); });
    const a = h.spawn(), b = h.spawn();
    h.write(a, { qty: 3 }); h.write(b, { qty: 17 }); h.frame(); h.frame();
    h.write(a, { qty: 9 }); h.frame();
    expect(clone).toHaveBeenCalledTimes(1);
    expect(h.cartons(a).geometry.type).toBe('BoxGeometry'); expect(h.cartons(b).count).toBe(17);
    expect(getProblems().filter(p => p.code === 'load-stack-carton-source-unreadable')).toHaveLength(1);
    clone.mockRestore(); h.config.reapplyConfig('CartonMesh'); h.frame();
    expect(h.cartons(a).count).toBe(9);
    expect(h.cartons(a).geometry.type).not.toBe('BoxGeometry');
    expect(getProblems().filter(p => p.code === 'load-stack-carton-source-unreadable')).toEqual([]);
  }, 60_000);

  it('releases every preplaced template and its GPU resources on consumption (placement sharing remains a known limit)', async () => {
    const h = await rig(false, false, false, true, 3); h.frame();
    const mus = [...h.viewer.transportManager!.preplacedMUs], meshes = mus.map(h.cartons);
    // Independent placements currently have no common asset/config resource owner.
    expect(new Set(meshes.map(mesh => mesh.geometry)).size).toBe(3);
    expect(new Set(meshes.map(mesh => mesh.material)).size).toBe(3);
    const templates = (h.plugin as unknown as { templates: Map<object, unknown[]> }).templates;
    const initial = templates.size;
    for (const [index, mu] of mus.entries()) {
      const mesh = meshes[index];
      const freed = [mesh.geometry, mesh.material as MeshStandardMaterial, mesh.customDepthMaterial!]
        .map(resource => vi.spyOn(resource, 'dispose'));
      h.viewer.transportManager!.removeMU(mu, false);
      expect(freed.every(spy => spy.mock.calls.length === 1)).toBe(true);
      expect(templates.size).toBe(initial - index - 1); expect(templates.has(mu.node)).toBe(false);
    }
  }, 60_000);

  it('shares pick hull geometry/material until the last hull is released', async () => {
    const h = await rig(); const a = h.spawn(), b = h.spawn();
    h.write(a, { qty: 24 }); h.write(b, { qty: 17 }); h.frame();
    const hull = (mu: RVMovingUnit) => mu.node.children.find(n => n.userData[LOAD_STACK_MESH_MARK] === 'pick-hull') as Mesh;
    const x = hull(a), y = hull(b);
    expect(x.geometry).toBe(y.geometry); expect(x.material).toBe(y.material);
    const freed = [vi.spyOn(x.geometry, 'dispose'), vi.spyOn(x.material as MeshStandardMaterial, 'dispose')];
    h.viewer.transportManager!.removeMU(a, false); expect(freed.every(spy => spy.mock.calls.length === 0)).toBe(true);
    h.viewer.transportManager!.removeMU(b, false); expect(freed.every(spy => spy.mock.calls.length === 1)).toBe(true);
  }, 60_000);

  it('keeps the transport box unchanged when MUSwitcher refreshes an MU carrying cartons and a hull', async () => {
    const h = await rig(); const mu = h.spawn();
    mu.refreshShapeFromMeshes(); mu.updateAABB();
    const before = mu.aabb.halfSize.clone(), center = mu.aabb.localCenter.clone();
    h.write(mu, { qty: 24 }); h.frame();
    mu.refreshShapeFromMeshes(); mu.updateAABB();
    expect(mu.aabb.halfSize).toEqual(before); expect(mu.aabb.localCenter).toEqual(center);
  }, 60_000);

  it('draws 0/1/17/24/30 as 0/1/17/24/24, fixed placements, article colours and ordered mixed loads', async () => {
    const h = await rig(); const mu = h.spawn();
    h.frame(); const mesh = h.cartons(mu);
    expect(mesh.instanceMatrix.count).toBe(24);
    expect(mesh.castShadow).toBe(true);
    expect(mesh.customDepthMaterial).toMatchObject({ depthPacking: RGBADepthPacking });
    const placements = Array.from(mesh.instanceMatrix.array);
    const matrixVersion = mesh.instanceMatrix.version;
    const box = mesh.boundingBox!; const sphere = mesh.boundingSphere!;
    for (const [qty, n] of [[0, 0], [1, 1], [17, 17], [24, 24], [30, 24]]) {
      h.write(mu, { sku: 'A', qty }); h.frame();
      expect(mesh.count).toBe(n); expect(mesh.visible).toBe(n !== 0);
      expect(Array.from(mesh.instanceMatrix.array)).toEqual(placements);
      expect(mesh.instanceMatrix.version).toBe(matrixVersion);
      expect(mesh.boundingBox).toBe(box); expect(mesh.boundingSphere).toBe(sphere);
      if (n) expectColor(mesh, n - 1, '#ff0000');
    }
    // Hand calculation: local length is -X, height +Y, width +Z. Offset was
    // converted by its schema exactly once: (100,144,200) -> (-.1,.144,.2).
    const m = new Matrix4(); mesh.getMatrixAt(0, m);
    const p = new Vector3().setFromMatrixPosition(m);
    expect(p.x).toBeCloseTo(.5075, 6); expect(p.y).toBeCloseTo(.269, 6); expect(p.z).toBeCloseTo(.0475, 6);
    mesh.getMatrixAt(23, m); p.setFromMatrixPosition(m);
    expect(p.x).toBeCloseTo(-.7075, 6); expect(p.y).toBeCloseTo(.769, 6); expect(p.z).toBeCloseTo(.3525, 6);
    h.write(mu, { sku: 'B', qty: 17 }); h.frame(); expectColor(mesh, 16, '#0000ff');
    h.write(mu, { sku: 'unknown', qty: 1 }); h.frame(); expectColor(mesh, 0, '#aa8855');
    h.write(mu, { sku: 'MIX', qty: 0, items: [{ sku: 'A', qty: 9 }, { sku: 'B', qty: 8 }] }); h.frame();
    expect(mesh.count).toBe(17); expectColor(mesh, 8, '#ff0000'); expectColor(mesh, 9, '#0000ff');
    h.write(mu, { items: [{ sku: 'A', qty: 15 }, { sku: 'B', qty: 30 }] }); h.frame();
    expect(mesh.count).toBe(24); expectColor(mesh, 14, '#ff0000'); expectColor(mesh, 15, '#0000ff');
    expectColor(mesh, 23, '#0000ff');
    const local = new Vector3().setFromMatrixPosition(m);
    const before = mesh.localToWorld(local.clone());
    const position = mu.getPosition().clone(); position.x += 1;
    mu.setPosition(position); h.frame();
    const after = mesh.localToWorld(local.clone());
    expect(after.x - before.x).toBeCloseTo(1, 6);
    expect(after.y).toBeCloseTo(before.y, 6); expect(after.z).toBeCloseTo(before.z, 6);
    expect(mesh.instanceMatrix.version).toBe(matrixVersion);
  }, 60_000);

  it.each([false, true])('shares geometry/material/depth per template and excludes the inactive carton source from clone sizing (logo: %s)', async logo => {
    const h = await rig(true, logo);
    const source = h.config.CartonMesh as Mesh;
    expect(source.isMesh).toBe(true); expect(source.visible).toBe(false);
    expect(source.userData[RV_INACTIVE_KEY]).toBe(true);
    expect(source.userData._rvBakeChunk).toBeUndefined();
    const bounds = computeTemplateAABBInfo(h.template);
    expect(bounds.halfSize.toArray()).toEqual([expect.closeTo(.6, 6), expect.closeTo(.072, 6), expect.closeTo(.4, 6)]);
    const a = h.spawn(), b = h.spawn();
    h.write(a, { sku: 'A', qty: 3 }); h.write(b, { sku: 'B', qty: 24 }); h.frame();
    const x = h.cartons(a), y = h.cartons(b);
    expect(x.geometry).toBe(y.geometry); expect(x.material).toBe(y.material);
    expect(x.customDepthMaterial).toBe(y.customDepthMaterial);
    expect(x.geometry).not.toBe(source.geometry); // one owned copy, source remains valid
    expect((x.material as MeshStandardMaterial).roughness).toBeCloseTo(.63);
    const original = source.material as MeshStandardMaterial;
    const material = x.material as MeshStandardMaterial;
    expect(material).not.toBe(original);
    expect(material.color.equals(original.color)).toBe(true);
    expect(material.metalness).toBe(original.metalness);
    expect(material.map).toBe(original.map);
    expect(x.geometry.getAttribute('rmPacked')).toBeUndefined();
    expect(Array.from(x.geometry.getAttribute('uv').array)).toEqual(Array.from(source.geometry.getAttribute('uv').array));
    if (logo) {
      expect(material.map).toBeTruthy();
      expect(material.map!.image).toMatchObject({ width: 32, height: 16 });
      expect(material.map!.colorSpace).toBe(SRGBColorSpace);
      const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 16;
      const context = canvas.getContext('2d')!; context.drawImage(material.map!.image as CanvasImageSource, 0, 0);
      expect(Array.from(context.getImageData(6, 6, 1, 1).data)).toEqual([36, 95, 165, 255]);
    } else expect(material.map).toBeNull();
    const relative = new Matrix4().copy(h.template.matrixWorld).invert().multiply(source.matrixWorld);
    const expected = source.geometry.attributes.position;
    const actual = x.geometry.attributes.position;
    for (const i of [0, actual.count - 1]) {
      const p = new Vector3().fromBufferAttribute(expected, i).applyMatrix4(relative);
      expect(new Vector3().fromBufferAttribute(actual, i).distanceTo(p)).toBeLessThan(1e-6);
    }
    for (const mu of [a, b]) {
      const cloneSource = mu.node.getObjectByName(source.name)!;
      expect(cloneSource.visible).toBe(false); expect(cloneSource.userData[RV_INACTIVE_KEY]).toBe(true);
    }
    const geometryDisposed = vi.spyOn(x.geometry, 'dispose');
    const materialDisposed = vi.spyOn(x.material as MeshStandardMaterial, 'dispose');
    const depthDisposed = vi.spyOn(x.customDepthMaterial!, 'dispose');
    const meshDisposed = vi.spyOn(x, 'dispose');
    h.viewer.transportManager!.removeMU(a, false);
    expect(meshDisposed).toHaveBeenCalledTimes(1); expect(x.parent).toBeNull();
    expect(geometryDisposed).not.toHaveBeenCalled(); expect(materialDisposed).not.toHaveBeenCalled();
    expect(depthDisposed).not.toHaveBeenCalled(); expect(y.parent).toBe(b.node);
    h.viewer.clearModel();
    expect(geometryDisposed).toHaveBeenCalledTimes(1); expect(materialDisposed).toHaveBeenCalledTimes(1);
    expect(depthDisposed).toHaveBeenCalledTimes(1); expect(y.parent).toBeNull();
  }, 60_000);

  it('places the first carton above the pallet with the schema Offset omitted from the file', async () => {
    const h = await rig(false, false, true);
    expect(h.config.node.userData.realvirtual.LoadStack).not.toHaveProperty('Offset');
    h.config.Offset.toArray().forEach((value, axis) => expect(value).toBeCloseTo([0, 144, 0][axis], 6));
    const mu = h.spawn(); h.write(mu, { qty: 1 }); h.frame();
    const matrix = new Matrix4(); h.cartons(mu).getMatrixAt(0, matrix);
    const centre = new Vector3().setFromMatrixPosition(matrix);
    expect(centre.toArray()).toEqual([expect.closeTo(.6075, 6), expect.closeTo(.269, 6), expect.closeTo(-.1525, 6)]);
  }, 60_000);

  it('coalesces writes once per frame for the affected MU while paused and idles without touching unchanged meshes', async () => {
    const h = await rig(); const a = h.spawn(), b = h.spawn();
    h.write(a, { sku: 'A', qty: 1 }); h.write(b, { sku: 'A', qty: 2 }); h.frame();
    const x = h.cartons(a), y = h.cartons(b);
    const update = vi.spyOn(LoadStackTemplateView.prototype, 'update');
    const dirty = vi.spyOn(h.viewer, 'markRenderDirty');
    h.viewer.setSimulationPaused('test:load-stack', true);
    for (const qty of [3, 9, 17, 24]) expect(h.store.set(a.id, 'qty', qty, 'test')).toBe(true);
    expect(update).not.toHaveBeenCalled(); expect(x.count).toBe(1);
    h.frame();
    expect(update).toHaveBeenCalledTimes(1); expect(update.mock.calls[0][0]).toBe(x);
    expect(x.count).toBe(24); expect(y.count).toBe(2); expect(dirty).toHaveBeenCalled();
    expect(dirty.mock.invocationCallOrder.some(order => order > update.mock.invocationCallOrder[0])).toBe(true);
    h.frame(); h.frame(); expect(update).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('applies template data/colour and grid edits to every clone, rebuilding capacity bounds only with the grid', async () => {
    const h = await rig(); const a = h.spawn(), b = h.spawn();
    h.write(a, { sku: 'A', qty: 3 }); h.write(b, { sku: 'A', qty: 17 }); h.frame();
    const x = h.cartons(a), y = h.cartons(b); const matrices = x.instanceMatrix.version;
    h.config.Colors = [{ Key: 'A', Color: '#00ff00' }]; h.config.reapplyConfig('Colors'); h.frame();
    expect(h.cartons(a)).toBe(x); expect(h.cartons(b)).toBe(y);
    expectColor(x, 0, '#00ff00'); expectColor(y, 16, '#00ff00'); expect(x.instanceMatrix.version).toBe(matrices);
    const oldBox = x.boundingBox!.clone(); const oldDisposed = vi.spyOn(x, 'dispose');
    // Scalar inspector edits emit component-field-changed; no manual reapply.
    applyLiveEdit(h.viewer, 'LoadCell/Pallet', 'LoadStack', 'MaxCount', 32);
    applyLiveEdit(h.viewer, 'LoadCell/Pallet', 'LoadStack', 'LayerGap', 100);
    h.config.Offset.set(-200, 300, 400); h.config.reapplyConfig('Offset');
    h.frame(); const next = h.cartons(a), other = h.cartons(b);
    expect(oldDisposed).toHaveBeenCalledTimes(1); expect(next).not.toBe(x);
    expect(next.instanceMatrix.count).toBe(32); expect(next.geometry).toBe(other.geometry);
    expect(next.boundingBox!.max.y).toBeGreaterThan(oldBox.max.y);
    expect(next.count).toBe(3); expect(other.count).toBe(17);
    expect(h.store.set(a.id, 'qty', 32, 'test')).toBe(true); h.frame();
    expect(next.count).toBe(32);
    const m = new Matrix4(); next.getMatrixAt(31, m);
    const last = new Box3().copy(next.geometry.boundingBox!).applyMatrix4(m);
    expect(next.boundingBox!.containsBox(last)).toBe(true);
    expect(next.boundingSphere!.containsPoint(last.getCenter(new Vector3()))).toBe(true);
    h.write(a, { order: { code: 'B', amount: 5 } });
    h.config.CountPath = 'order.amount'; h.config.KeyPath = 'order.code'; h.config.ItemsPath = '';
    h.config.reapplyConfig(); h.frame(); expect(h.cartons(a).count).toBe(5);
    expectColor(h.cartons(a), 0, '#aa8855');
  }, 60_000);

  it('disposes meshes on reset, feature deactivation and model replacement, then reinstalls without duplicate work', async () => {
    const h = await rig(); const first = h.spawn(); h.write(first, { qty: 3 }); h.frame();
    const old = h.cartons(first); const resetDisposed = vi.spyOn(old, 'dispose');
    h.viewer.resetSimulation(); expect(resetDisposed).toHaveBeenCalledTimes(1); expect(old.parent).toBeNull();
    const mu = h.spawn(); h.write(mu, { qty: 17 }); h.frame(); const mesh = h.cartons(mu);
    const disabledDisposed = vi.spyOn(mesh, 'dispose');
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, false);
    expect(disabledDisposed).toHaveBeenCalledTimes(1); expect(mesh.parent).toBeNull();
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, true);
    await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame();
    expect(h.cartons(mu).count).toBe(17);
    const restored = h.cartons(mu); const replacedDisposed = vi.spyOn(restored, 'dispose');
    const plain = new Group(); plain.name = 'Replacement';
    await h.viewer.loadModel('replacement.glb', { data: await objectToGlb(plain) });
    expect(replacedDisposed).toHaveBeenCalledTimes(1); expect(restored.parent).toBeNull();
    expect(h.viewer.scene.getObjectsByProperty('name', 'LoadStack cartons')).toHaveLength(0);
  }, 60_000);

  it('draws nothing and reports one dependency problem when MU data is disabled, and retires it on clear', async () => {
    const h = await rig(); const a = h.spawn(); h.write(a, { qty: 3 }); h.frame();
    const mesh = h.cartons(a); const disposed = vi.spyOn(mesh, 'dispose');
    h.viewer.setPluginUserEnabled('mu-data-runtime', false);
    expect(disposed).toHaveBeenCalledTimes(1); expect(mesh.parent).toBeNull();
    const b = h.spawn(); h.frame(); h.frame();
    expect(b.node.children.some(node => node.userData[LOAD_STACK_MESH_MARK])).toBe(false);
    expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toHaveLength(1);
    h.viewer.clearModel();
    expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toEqual([]);
  }, 60_000);

  it('keeps the same loaded clone and local carton transforms through grip, movement, data writes and place (R2-2/3)', async () => {
    const h = await rig(); const mu = h.spawn(); h.write(mu, { sku: 'A', qty: 17 }); h.frame();
    const mesh = h.cartons(mu); const placements = Array.from(mesh.instanceMatrix.array);
    const holder = new Group(); holder.position.set(1, 2, 3); holder.rotation.y = .6;
    h.viewer.scene.add(holder); holder.updateWorldMatrix(true, true);
    const grip = new RVGrip(holder); grip.PlaceMode = 'Auto'; grip.GripRange = 100_000;
    grip.allMUs = () => [mu]; grip.allGripTargets = () => [];
    const before = mesh.getWorldPosition(new Vector3());
    try {
      grip.pick(); h.frame();
      expect(grip.grippedMUs).toEqual([mu]); expect(mu.node.parent).toBe(holder);
      expect(h.cartons(mu)).toBe(mesh); expect(mesh.parent).toBe(mu.node);
      expect(mesh.getWorldPosition(new Vector3()).distanceTo(before)).toBeLessThan(1e-6);
      holder.position.x += 2; h.frame();
      expect(mesh.getWorldPosition(new Vector3()).x - before.x).toBeCloseTo(2, 6);
      h.write(mu, { sku: 'B', qty: 9 }); h.frame(); expect(mesh.count).toBe(9); expectColor(mesh, 8, '#0000ff');
      const held = mesh.getWorldPosition(new Vector3());
      grip.place(); h.frame();
      expect(grip.grippedMUs).toEqual([]); expect(mu.isGripped).toBe(false);
      expect(mu.node.parent).not.toBe(holder); expect(mu.node.parent).not.toBeNull(); expect(h.cartons(mu)).toBe(mesh);
      expect(mesh.getWorldPosition(new Vector3()).distanceTo(held)).toBeLessThan(1e-6);
      h.write(mu, { sku: 'A', qty: 24 }); h.frame(); expect(mesh.count).toBe(24); expectColor(mesh, 23, '#ff0000');
      expect(Array.from(mesh.instanceMatrix.array)).toEqual(placements);
    } finally { grip.dispose(); holder.removeFromParent(); }
  }, 60_000);

  it('draws a preplaced MU from its own template, excludes its carton source and disposes on reset/model replacement (R2-3/8)', async () => {
    const h = await rig(true, false, false, true);
    const mu = h.viewer.transportManager!.preplacedMUs[0];
    expect(mu.preplaced).toBe(true); expect(mu.node.name).toBe('Preplaced');
    const config = h.viewer.registry!.getByPath<RVLoadStack>('LoadStack', 'LoadCell/Preplaced')!;
    const source = config.CartonMesh as Mesh;
    expect(source.visible).toBe(false); expect(source.userData[RV_INACTIVE_KEY]).toBe(true);
    const bounds = computeTemplateAABBInfo(mu.node, new Set(mu.node.children.filter(node => node.userData[LOAD_STACK_MESH_MARK])));
    expect(bounds.halfSize.toArray()).toEqual([expect.closeTo(.6, 6), expect.closeTo(.072, 6), expect.closeTo(.4, 6)]);
    h.frame(); const mesh = h.cartons(mu); expect(mesh.count).toBe(17); expectColor(mesh, 16, '#ff0000');
    h.write(mu, { sku: 'B', qty: 3 }); h.frame(); expect(mesh.count).toBe(3); expectColor(mesh, 2, '#0000ff');
    const hull = mu.node.children.find(node => node.userData[LOAD_STACK_MESH_MARK] === 'pick-hull') as Mesh;
    const hullDisposed = vi.spyOn(hull.geometry, 'dispose');
    const disposed = vi.spyOn(mesh, 'dispose');
    h.viewer.resetSimulation(); expect(disposed).toHaveBeenCalledTimes(1); expect(mesh.parent).toBeNull();
    expect(hullDisposed).toHaveBeenCalledTimes(1); expect(hull.parent).toBeNull();
    await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame();
    const next = h.cartons(mu); expect(next).not.toBe(mesh); expect(next.count).toBe(17);
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, false); expect(next.parent).toBeNull();
    h.viewer.setPluginUserEnabled(LOAD_STACK_PLUGIN_ID, true);
    await h.viewer.whenSceneReady(); await Promise.resolve(); h.frame();
    const restored = h.cartons(mu); expect(restored.count).toBe(17);
    const replaced = vi.spyOn(restored, 'dispose');
    const plain = new Group(); plain.name = 'Replacement';
    await h.viewer.loadModel('replacement.glb', { data: await objectToGlb(plain) });
    expect(replaced).toHaveBeenCalledTimes(1); expect(restored.parent).toBeNull();
  }, 60_000);
});

describe('LoadStack scale, shadows, culling and save (plan-2477 9.2c)', () => {
  it('counts one draw per loaded pallet and one extra shadow draw for 480 pallets, sharing all template resources', async () => {
    const h = await rig();
    const mus = Array.from({ length: 480 }, (_, i) => {
      const mu = h.spawn();
      mu.node.position.set((i % 24) * 2, 0, Math.floor(i / 24) * 2);
      mu.node.rotation.set(0, 0, 0);
      h.write(mu, { sku: i % 2 ? 'A' : 'B', qty: i % 24 + 1 });
      return mu;
    });
    h.frame();
    const meshes = mus.map(h.cartons);
    expect(meshes.map(mesh => mesh.count)).toEqual(mus.map((_, i) => i % 24 + 1));
    expect(new Set(meshes.map(mesh => mesh.geometry)).size).toBe(1);
    expect(new Set(meshes.map(mesh => mesh.material)).size).toBe(1);
    expect(new Set(meshes.map(mesh => mesh.customDepthMaterial)).size).toBe(1);
    expect(meshes[0].customDepthMaterial).toMatchObject({ depthPacking: RGBADepthPacking });
    const actual: InstancedMesh[] = [];
    h.viewer.scene.traverse(node => { if (node.userData[LOAD_STACK_MESH_MARK] === true) actual.push(node as InstancedMesh); });
    expect(new Set(actual)).toEqual(new Set(meshes));

    const renderer = h.viewer.renderer as unknown as WebGLRenderer;
    // Count the scene pass through the viewer's real renderer, without AO/reflection
    // multipasses. All 480 roots are inside BOTH the view and shadow frustums.
    const camera = new OrthographicCamera(-27, 27, 23, -23, .1, 150);
    camera.position.set(23, 70, 19); camera.up.set(0, 0, -1); camera.lookAt(23, 0, 19);
    h.viewer.scene.traverse(node => { if (node instanceof Light) node.castShadow = false; });
    const sun = new DirectionalLight(0xffffff, 2);
    sun.position.set(23, 70, 19); sun.target.position.set(23, 0, 19); sun.castShadow = true;
    Object.assign(sun.shadow.camera, { left: -27, right: 27, top: 23, bottom: -23, near: .1, far: 150 });
    sun.shadow.camera.updateProjectionMatrix();
    h.viewer.scene.add(sun, sun.target);
    authoredResources.push(sun.shadow);
    renderer.info.autoReset = false;
    const draws = (shadows: boolean) => {
      renderer.shadowMap.enabled = shadows; renderer.shadowMap.autoUpdate = true;
      renderer.info.reset(); renderer.render(h.viewer.scene, camera);
      return renderer.info.render.calls;
    };
    const loaded = draws(false), loadedShadows = draws(true);
    // The dirty-data path makes every empty load invisible; it contributes no draw.
    for (const mu of mus) h.write(mu, { qty: 0 });
    h.frame();
    expect(meshes.every(mesh => mesh.count === 0 && !mesh.visible)).toBe(true);
    const empty = draws(false), emptyShadows = draws(true);
    expect(loaded - empty).toBe(480);
    expect(loadedShadows - emptyShadows).toBe(960);
    // Exact scene count also includes the 480 runtime pick hulls; their invisible
    // materials must add no draw calls, with or without shadows.
    const hulls: Mesh[] = [];
    for (const mu of mus) mu.node.traverse(node => { if (node.userData[LOAD_STACK_MESH_MARK] === 'pick-hull') hulls.push(node as Mesh); });
    expect(hulls).toHaveLength(480);
    expect(hulls.every(mesh => !(mesh.material as MeshStandardMaterial).visible)).toBe(true);
    sun.removeFromParent(); sun.target.removeFromParent();
  }, 60_000);

  it('casts a carton shadow onto the ground in webgl, proven by the shared pixel-readback path', async () => {
    const h = await rig(false, false, true);
    const mu = h.spawn(); mu.node.position.set(0, 0, 0); mu.node.rotation.set(0, 0, 0);
    h.write(mu, { qty: 24 }); h.frame();
    const mesh = h.cartons(mu);
    expect(mesh.castShadow).toBe(true);
    expect(mesh.customDepthMaterial).toMatchObject({ depthPacking: RGBADepthPacking });
    const ground = new Mesh(new PlaneGeometry(8, 8), new MeshStandardMaterial({ color: '#ffffff', roughness: 1 }));
    ground.rotation.x = -Math.PI / 2; ground.position.y = -.01; ground.receiveShadow = true;
    authoredResources.push(ground.geometry, ground.material);
    h.viewer.scene.add(ground);
    // Control illumination as well as the shadow source: the viewer's ambient
    // light/environment must not saturate both sides of the pixel comparison.
    h.viewer.scene.environment = null;
    h.viewer.scene.traverse(node => {
      if (node instanceof Light) { node.castShadow = false; node.intensity = 0; }
    });
    const sun = new DirectionalLight(0xffffff, 4);
    // At ground level, top cartons project roughly 1.8 m towards +X, outside
    // the pallet silhouette. A top-down camera therefore sees ground, not cartons.
    sun.position.set(-6, 3, 0); sun.castShadow = true; sun.shadow.mapSize.set(1024, 1024);
    Object.assign(sun.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4, near: .1, far: 20 });
    sun.shadow.camera.updateProjectionMatrix();
    h.viewer.scene.add(sun, sun.target);
    const camera = new OrthographicCamera(-.12, .12, .12, -.12, .1, 20);
    camera.position.set(1.7, 8, .15); camera.up.set(0, 0, -1); camera.lookAt(1.7, 0, .15);
    const target = new WebGLRenderTarget(32, 32);
    const renderer = h.viewer.renderer as unknown as WebGLRenderer;
    renderer.shadowMap.enabled = true; renderer.shadowMap.autoUpdate = true;
    const sample = async () => {
      renderer.setRenderTarget(target);
      try { renderer.render(h.viewer.scene, camera); }
      finally { renderer.setRenderTarget(null); }
      return readRenderTargetPixelsAsync(h.viewer, target, 12, 12, 8, 8);
    };
    try {
      const shadow = await sample();
      mesh.castShadow = false;
      const unshadowed = await sample();
      let darkened = 0;
      for (let i = 0; i < shadow.length; i += 4) {
        const lit = unshadowed[i] + unshadowed[i + 1] + unshadowed[i + 2];
        const dark = shadow[i] + shadow[i + 1] + shadow[i + 2];
        if (lit - dark > 15) darkened++;
      }
      expect(darkened, 'ground pixels must darken only while the carton casts a shadow').toBeGreaterThan(32);
      mesh.castShadow = true;
      expect(await sample()).toEqual(shadow);
    } finally {
      target.dispose(); sun.shadow.dispose(); sun.removeFromParent(); sun.target.removeFromParent(); ground.removeFromParent();
    }
  }, 60_000);

  it('keeps the last carton at the frame edge after 3 -> 24 and a grid rebuild, with capacity bounds', async () => {
    const h = await rig(false, false, true);
    const mu = h.spawn(); mu.node.position.set(0, 0, 0); mu.node.rotation.set(0, 0, 0);
    const renderer = h.viewer.renderer as unknown as WebGLRenderer;
    renderer.shadowMap.enabled = false;
    h.viewer.scene.background = new Color('#000000');
    const target = new WebGLRenderTarget(64, 64);
    const camera = new OrthographicCamera(-.04, .2, .2, -.2, .1, 10);
    // Slot 23: x=-.6075, y=.769, z=.1525. Only the top layer's
    // leftmost column meets this narrow frustum; slots 0..2 and the pallet do not.
    camera.position.set(-.7775, .769, 3); camera.lookAt(-.7775, .769, 0);
    const sample = async () => {
      renderer.setRenderTarget(target);
      try { renderer.render(h.viewer.scene, camera); }
      finally { renderer.setRenderTarget(null); }
      return readRenderTargetPixelsAsync(h.viewer, target, 0, 24, 16, 16);
    };
    const litPixels = (pixels: Uint8Array) => {
      let lit = 0;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 30) lit++;
      return lit;
    };
    try {
      h.write(mu, { sku: 'A', qty: 3 }); h.frame();
      const first = h.cartons(mu), sphere = first.boundingSphere!.clone();
      expect(litPixels(await sample())).toBe(0);
      h.write(mu, { sku: 'A', qty: 24 }); h.frame();
      expect(h.cartons(mu)).toBe(first); expect(first.boundingSphere).toEqual(sphere);
      expect(first.frustumCulled).toBe(true);
      const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      // Prove this camera detects the regression: a bound computed from only
      // the original three cartons would reject the now-visible last carton.
      const prefix = new Box3(), matrix = new Matrix4();
      for (let i = 0; i < 3; i++) {
        first.getMatrixAt(i, matrix);
        prefix.union(new Box3().copy(first.geometry.boundingBox!).applyMatrix4(matrix));
      }
      expect(frustum.intersectsSphere(prefix.getBoundingSphere(new Sphere()).applyMatrix4(first.matrixWorld))).toBe(false);
      expect(frustum.intersectsObject(first)).toBe(true);
      expect(litPixels(await sample())).toBeGreaterThan(64);
      const oldTop = first.boundingBox!.max.y;
      applyLiveEdit(h.viewer, 'LoadCell/Pallet', 'LoadStack', 'LayerGap', 100);
      h.frame();
      const rebuilt = h.cartons(mu);
      expect(rebuilt).not.toBe(first); expect(rebuilt.boundingBox!.max.y).toBeGreaterThan(oldTop);
      camera.position.y += .2; camera.lookAt(-.7775, .969, 0);
      expect(litPixels(await sample())).toBeGreaterThan(64);
    } finally { target.dispose(); }
  }, 60_000);

  it('saves and reloads the authored template, carton source and MU data without runtime cartons or pick hulls', async () => {
    const h = await rig(true, true, false, true);
    const preplaced = h.viewer.transportManager!.preplacedMUs[0];
    h.frame();
    const before = h.cartons(preplaced);
    const placements = Array.from(before.instanceMatrix.array);
    const colors = Array.from(before.instanceColor!.array);
    const vertices = Array.from(before.geometry.getAttribute('position').array);
    const uv = Array.from(before.geometry.getAttribute('uv').array);
    const hull = preplaced.node.children.find(node => node.userData[LOAD_STACK_MESH_MARK] === 'pick-hull')!;
    expect(hull).toBeTruthy();
    const root = h.viewer.currentModelRoot!;
    expect(h.config.CartonMesh!.userData[LOAD_STACK_MESH_MARK]).toBe('source');
    const authored = structuredClone(h.config.node.userData.realvirtual);
    // Use the same production exporter as document Save, including reference
    // writing, authored inactive nodes and runtime-helper pruning (no stub).
    const bytes = await exportAssetGlb(root, undefined, undefined, undefined, { registry: h.viewer.registry, sceneName: root.name });
    const json = parseGlbChunks(bytes).json as {
      nodes: Array<{ name?: string; mesh?: number; extras?: { realvirtual?: Record<string, unknown> }; extensions?: Record<string, unknown> }>;
      meshes: unknown[]; extensionsUsed?: string[];
    };
    expect(json.nodes.some(node => /LoadStack (cartons|pick hull)/.test(node.name ?? ''))).toBe(false);
    // The production asset exporter strips internal userData keys.
    // The authored source survives, but its runtime marker must never persist.
    for (const node of json.nodes) {
      expect(node.extras).not.toHaveProperty(LOAD_STACK_MESH_MARK);
    }
    expect(json.nodes.some(node => node.extensions?.EXT_mesh_gpu_instancing)).toBe(false);
    expect(json.extensionsUsed ?? []).not.toContain('EXT_mesh_gpu_instancing');
    expect(json.nodes.filter(node => node.mesh !== undefined)).toHaveLength(4); // two pallet bases, two authored carton sources
    const savedTemplate = json.nodes.find(node => node.extras?.realvirtual?.NodeId === authored.NodeId)!;
    expect(savedTemplate.extras!.realvirtual!.LoadStack).toEqual(authored.LoadStack);
    expect(savedTemplate.extras!.realvirtual!.MUData).toEqual(authored.MUData);
    const reference = authored.LoadStack.CartonMesh.address as string;
    expect(json.nodes.find(node => `#${node.extras?.realvirtual?.NodeId}` === reference)?.mesh).toBeDefined();
    expect(before.parent).toBe(preplaced.node); expect(hull.parent).toBe(preplaced.node);
    await h.viewer.loadModel('load-stack-saved.glb', { data: bytes });
    await h.viewer.whenSceneReady(); h.frame();
    const restored = h.viewer.transportManager!.preplacedMUs[0];
    const next = h.cartons(restored);
    expect(next.count).toBe(17);
    expect(Array.from(next.instanceMatrix.array)).toEqual(placements);
    expect(Array.from(next.instanceColor!.array)).toEqual(colors);
    expect(Array.from(next.geometry.getAttribute('position').array)).toEqual(vertices.map(value => expect.closeTo(value, 6)));
    expect(Array.from(next.geometry.getAttribute('uv').array)).toEqual(uv);
    expect(next.material).toMatchObject({ roughness: .63 });
    const config = h.viewer.registry!.getByPath<RVLoadStack>('LoadStack', 'LoadCell/Pallet')!;
    expect(config.CartonMesh).toBeInstanceOf(Mesh);
    expect((config.CartonMesh as Mesh).material).toMatchObject({ map: expect.anything() });
    const source = h.viewer.registry!.getByPath<RVSource>('Source', 'LoadCell/Source')!;
    const clone = source.spawnMU() as RVMovingUnit;
    h.viewer.transportManager!.mus.push(clone);
    h.write(clone, { qty: 24 }); h.frame();
    expect(h.cartons(clone).count).toBe(24);
  }, 60_000);
});
