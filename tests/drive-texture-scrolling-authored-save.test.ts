// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2333 review — runtime scroll content never reaches a document
 * (contract-bake-picking 13, contract-inspector-editors 6).
 *
 *  1. Asset editor: a DriveTextureScrolling ADDED (and restored by undo / redo) in an
 *     authoring document stays inert, exactly as after an authoring load — the save
 *     carries the authored material, map tiling / offset and geometry, no clone.
 *     The runtime construction context carries `authoring` like the load's.
 *  2. Running scene: an export of the live tree writes the AUTHORED material and
 *     geometry, never the applied zoom / correction / moving offset or the still-face
 *     split — so export → reload → export is stable (zoom 1.25 never becomes 1.5625).
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, DataTexture, Group, Mesh, MeshStandardMaterial, Object3D, Scene,
  type BufferGeometry, type Material, type Texture,
} from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { RVViewer } from '../src/core/rv-viewer';
import { constructComponentOnNode, type RuntimeNodeDeps } from '../src/core/engine/rv-scene-loader';
import { RVDriveTextureScrolling } from '../src/core/engine/rv-drive-texture-scrolling';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { AABB } from '../src/core/engine/rv-aabb';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { buildInitContext, type InitContextDeps } from '../src/core/engine/rv-init-context';
import { TextureScrollManager, withAuthoredScrollTargets } from '../src/core/engine/rv-texture-scroll';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeDrive, driveRef } from './chain-fixture';
import sceneStoreSource from '../src/core/hmi/scene/scene-store.ts?raw';

const TYPE = 'DriveTextureScrolling';
const CONFIG = {
  zoom: { x: 1, y: 1.25 }, correction: { x: 0.05, y: 0.1 },
  scrollSpeedX: 0.002, scrollSpeedY: -0.0075, StaticFaceAxis: 'Z',
};

afterEach(() => { resetProblemsForTests(); });

function texMat(): MeshStandardMaterial {
  const map = new DataTexture(new Uint8Array([200, 100, 50, 255]), 1, 1);
  map.needsUpdate = true;
  map.offset.set(0.1, 0.2);
  map.repeat.set(2, 1);
  const m = new MeshStandardMaterial({ map });
  m.name = 'Print';
  return m;
}

const mapOf = (m: Material): Texture => (m as MeshStandardMaterial).map as Texture;

/** The film mesh of a (re)loaded tree: a single-material mesh, never a split. */
function filmOf(root: Object3D): Mesh {
  const film = root.getObjectByName('Film') as Mesh;
  expect(film, 'Film node').toBeTruthy();
  expect((film as Mesh).isMesh, 'Film is one mesh, not a split multi-material group').toBe(true);
  expect(Array.isArray(film.material)).toBe(false);
  return film;
}

async function reload(glb: ArrayBuffer): Promise<Object3D> {
  return (await new GLTFLoader().parseAsync(glb, '')).scene;
}

/** What a document stores of materials, textures and meshes (the runtime-free part). */
function storedLook(glb: ArrayBuffer): unknown {
  const { json } = parseGlbChunks(glb) as unknown as { json: Record<string, unknown> };
  return { materials: json.materials, textures: json.textures, meshes: json.meshes };
}

// ── 1. asset editor ─────────────────────────────────────────────────────

/** Asset → FoilDrive (Drive) + Foil → Film (textured cube), behind a minimal editor viewer. */
function editorViewer(authoring: boolean): {
  viewer: RVViewer; model: Group; film: Mesh; material: Material; geometry: BufferGeometry; drive: FakeDrive;
} {
  const scene = new Scene();
  const model = new Group(); model.name = 'Asset'; scene.add(model);
  const driveNode = new Object3D(); driveNode.name = 'FoilDrive'; model.add(driveNode);
  const foil = new Object3D(); foil.name = 'Foil'; model.add(foil);
  const material = texMat();
  const geometry = new BoxGeometry(1, 1, 1);
  const film = new Mesh(geometry, material); film.name = 'Film'; foil.add(film);
  model.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  model.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const drive = new FakeDrive();
  drive.currentPosition = 100;
  registry.register('Drive', 'Asset/FoilDrive', drive);
  const viewer = {
    scene,
    registry,
    signalStore: { buildIndex() {}, remapPaths() {} },
    transportManager: {
      notifyTopologyChanged() {},
      sensors: [], surfaces: [], sources: [], sinks: [], grips: [], gripTargets: [],
    },
    drives: [] as unknown[],
    logicRunState: 'active',
    // The open document's load mode — the asset editor loads authoring.
    currentModelSource: authoring ? Object.freeze({ authoring: true }) : null,
    initContext(this: { registry: NodeRegistry; signalStore: unknown; transportManager: unknown }) {
      return buildInitContext({
        registry: this.registry,
        signalStore: this.signalStore as InitContextDeps['signalStore'],
        transportManager: this.transportManager as InitContextDeps['transportManager'],
        scene,
      });
    },
    get currentModelRoot() { return model; },
    instancePickIndex: { addSubtree() {}, removeSubtree() {}, bumpResolutionEpoch() {} },
    buildMeshBvhsAsync() {},
    registerDeferredLogic() {},
    markRenderDirty() {}, markShadowsDirty() {},
    emit() {}, on() { return () => {}; },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {},
    getPlugin: () => undefined,
    selectionManager: { select() {} },
  } as unknown as RVViewer;
  return { viewer, model, film, material, geometry, drive };
}

function liveScroller(viewer: RVViewer): RVDriveTextureScrolling | undefined {
  return viewer.registry!.getComponentsAt('Asset/Foil').find(([t]) => t === TYPE)?.[1] as RVDriveTextureScrolling | undefined;
}

/** The authored look: the live tree untouched AND the saved file carries the authored map. */
async function expectAuthoredSave(h: ReturnType<typeof editorViewer>): Promise<void> {
  expect(h.film.material).toBe(h.material);
  expect(h.film.geometry).toBe(h.geometry);
  expect(mapOf(h.material).offset.toArray()).toEqual([0.1, 0.2]);
  expect(mapOf(h.material).repeat.toArray()).toEqual([2, 1]);
  const back = await reload(await exportAssetGlb(h.model, 'Asset'));
  const film = filmOf(back);
  const map = mapOf(film.material as Material);
  expect(map.offset.x).toBeCloseTo(0.1, 6);
  expect(map.offset.y).toBeCloseTo(0.2, 6);
  expect(map.repeat.x).toBeCloseTo(2, 6);
  expect(map.repeat.y).toBeCloseTo(1, 6);
  // The extras are the authored config, verbatim.
  expect(back.getObjectByName('Foil')!.userData.realvirtual[TYPE]).toMatchObject({ zoom: CONFIG.zoom, correction: CONFIG.correction });
}

describe('asset editor: an added / restored DriveTextureScrolling is inert (authoring)', () => {
  it('add component, then undo / redo: the save carries the authored material, map and geometry, no runtime clone', async () => {
    const { scratchAssetDocument } = await import('./helpers/scratch-asset-document');
    const h = editorViewer(true);
    const doc = scratchAssetDocument(h.viewer);
    doc.addComponent('Asset/Foil', TYPE, { drive: driveRef('Asset/FoilDrive'), ...CONFIG });
    await doc.whenIdle();
    const added = liveScroller(h.viewer);
    expect(added, 'the component is constructed (live instance)').toBeInstanceOf(RVDriveTextureScrolling);
    expect(added!.active).toBe(false);
    expect(added!.activations).toBe(0);
    await expectAuthoredSave(h);

    await doc.undo();   // removes it
    await doc.redo();   // restores it through the runtime construction path
    const restored = liveScroller(h.viewer);
    expect(restored).toBeInstanceOf(RVDriveTextureScrolling);
    expect(restored!.active).toBe(false);
    await expectAuthoredSave(h);

    // Remove, then undo the removal: the other restore path.
    doc.removeComponent('Asset/Foil', TYPE);
    await doc.whenIdle();
    await doc.undo();
    const back = liveScroller(h.viewer);
    expect(back).toBeInstanceOf(RVDriveTextureScrolling);
    expect(back!.active).toBe(false);
    // A live edit of a field re-configures only outside authoring.
    back!.setLiveField('zoom', { x: 3, y: 3 });
    expect(back!.active).toBe(false);
    expect(h.film.material).toBe(h.material);
  });

  it('control: the same construction outside an authoring document scrolls (the flag is what keeps it inert)', async () => {
    const { scratchAssetDocument } = await import('./helpers/scratch-asset-document');
    const h = editorViewer(false);
    const doc = scratchAssetDocument(h.viewer);
    doc.addComponent('Asset/Foil', TYPE, { drive: driveRef('Asset/FoilDrive'), ...CONFIG });
    await doc.whenIdle();
    expect(liveScroller(h.viewer)!.active).toBe(true);
    expect(h.film.material).not.toBe(h.material);
  });
});

// ── 2. running scene export ─────────────────────────────────────────────

interface Running { scene: Scene; root: Object3D; film: Mesh; drive: FakeDrive; manager: TextureScrollManager; scroller: RVDriveTextureScrolling }

/** Bring a (re)loaded tree to life: registry, drive, the component from the node's extras. */
function run(scene: Scene, extras?: Record<string, unknown>): Running {
  scene.updateMatrixWorld(true);
  const root = scene.getObjectByName('Root')!;
  const foil = root.getObjectByName('Foil')!;
  const film = root.getObjectByName('Film') as Mesh;
  const registry = new NodeRegistry();
  root.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const drive = new FakeDrive();
  registry.register('Drive', 'Root/FoilDrive', drive);
  const manager = new TextureScrollManager();
  const transportManager = new RVTransportManager();
  transportManager.scene = scene;
  const deps: RuntimeNodeDeps = { registry, signalStore: new SignalStore(), scene, transportManager, textureScrollManager: manager };
  const data = extras ?? (foil.userData.realvirtual as Record<string, Record<string, unknown>>)[TYPE];
  if (extras) foil.userData.realvirtual = { [TYPE]: extras };
  const scroller = constructComponentOnNode(deps, foil, TYPE, { ...data }) as RVDriveTextureScrolling;
  return { scene, root, film, drive, manager, scroller };
}

/** The export of the running tree as the scene store's embedded export does it. */
async function exportRunning(scene: Scene): Promise<ArrayBuffer> {
  const shield = withAuthoredScrollTargets(scene);
  try {
    return await new GLTFExporter().parseAsync(scene, { binary: true, onlyVisible: false }) as ArrayBuffer;
  } finally {
    shield.restore();
  }
}

describe('running scene: an export writes the authored state, never the scroll state', () => {
  it.each([[false, false], [true, false], [false, true], [true, true]])('two shared-material TransportSurfaces export one authored material (reverse init: %s, split: %s)', async (reverse, split) => {
    const scene = new Scene();
    const material = texMat();
    const authoredMap = material.map!;
    const meshes = [new Mesh(new BoxGeometry(), material), new Mesh(new BoxGeometry(), material)];
    meshes.forEach((mesh, i) => { mesh.name = `Belt_${i}`; scene.add(mesh); });
    const authoredLook = storedLook(await exportRunning(scene));
    const surfaces = meshes.map((mesh, i) => {
      const surface = new RVTransportSurface(mesh, AABB.fromNode(mesh));
      surface.AnimateSurface = true;
      surface.TextureTilingU = 2 + i;
      surface.TextureOffsetU = 0.05 * i;
      surface.rawLocalDir = { x: 0, y: i === 0 ? 1 : -1, z: 0 };
      surface.TextureScale = 10;
      surface.StaticFaceAxis = split ? 'Z' : 'None';
      surface.reapplyConfig();
      return surface;
    });
    for (const i of reverse ? [1, 0] : [0, 1]) surfaces[i].initTransport();
    surfaces.forEach((surface) => {
      surface.drive = { currentSpeed: 100 } as unknown as import('../src/core/engine/rv-drive').RVDrive;
      surface.updateTextureAnimation(0.5);
    });
    const live = meshes.map((mesh) => mesh.material);
    expect(live[0]).not.toBe(live[1]);
    const glb = await exportRunning(scene);
    expect(storedLook(glb)).toEqual(authoredLook);
    const { json } = parseGlbChunks(glb) as unknown as { json: { materials: unknown[] } };
    expect(json.materials).toHaveLength(1);
    meshes.forEach((mesh, i) => { expect(mesh.material).toBe(live[i]); });
    const loaded = await reload(glb);
    const a = loaded.getObjectByName('Belt_0') as Mesh;
    const b = loaded.getObjectByName('Belt_1') as Mesh;
    expect(a.material).toBe(b.material);
    expect(mapOf(a.material as Material).offset.toArray()).toEqual(authoredMap.offset.toArray());
    expect(mapOf(a.material as Material).repeat.toArray()).toEqual([2, 1]);
    surfaces.forEach((surface) => { surface.dispose(); });
    expect(material.map).toBe(authoredMap);
  });

  it('zoom 1.25 + moved drive: export -> reload -> export keeps extras, map repeat / offset and geometry identical', async () => {
    const scene = new Scene();
    const root = new Object3D(); root.name = 'Root'; scene.add(root);
    const driveNode = new Object3D(); driveNode.name = 'FoilDrive'; root.add(driveNode);
    const foil = new Object3D(); foil.name = 'Foil'; root.add(foil);
    const film = new Mesh(new BoxGeometry(1, 1, 1), texMat()); film.name = 'Film'; foil.add(film);
    foil.userData.realvirtual = { [TYPE]: { drive: driveRef('Root/FoilDrive'), ...CONFIG } };
    const authoredLook = storedLook(await new GLTFExporter().parseAsync(scene, { binary: true, onlyVisible: false }) as ArrayBuffer);

    // First session: scrolling with zoom 1.25 and a moved drive.
    const a = run(scene);
    expect(a.scroller.active).toBe(true);
    a.drive.currentPosition = 137;
    expect(a.manager.update()).toBe(true);
    const liveMaterial = a.film.material;
    expect(Array.isArray(liveMaterial), 'still faces split the live mesh').toBe(true);
    expect(mapOf((liveMaterial as Material[])[0]).repeat.y).toBeCloseTo(1.25, 9);
    const glb1 = await exportRunning(scene);
    // The running session keeps its clones after the export.
    expect(a.film.material).toBe(liveMaterial);
    expect(a.scroller.active).toBe(true);
    expect(storedLook(glb1)).toEqual(authoredLook);

    // Reload, run again, move, export again.
    const loaded1 = await reload(glb1) as unknown as Scene;
    const film1 = filmOf(loaded1);
    expect(mapOf(film1.material as Material).repeat.y).toBeCloseTo(1, 6);
    expect(mapOf(film1.material as Material).repeat.x).toBeCloseTo(2, 6);
    const extras1 = structuredClone(loaded1.getObjectByName('Foil')!.userData.realvirtual[TYPE]);
    const b = run(loaded1);
    b.drive.currentPosition = 512;
    b.manager.update();
    // Applied once from the authored repeat — never 1.25 x 1.25 = 1.5625.
    const bMap = mapOf((b.film.material as Material[])[0]);
    expect(bMap.repeat.y).toBeCloseTo(1.25, 9);
    expect(bMap.repeat.x).toBeCloseTo(2, 9);
    const glb2 = await exportRunning(loaded1);
    expect(storedLook(glb2)).toEqual(storedLook(glb1));

    const loaded2 = await reload(glb2);
    filmOf(loaded2);
    expect(loaded2.getObjectByName('Foil')!.userData.realvirtual[TYPE]).toEqual(extras1);
    const map2 = mapOf(filmOf(loaded2).material as Material);
    expect(map2.offset.x).toBeCloseTo(0.1, 6);
    expect(map2.offset.y).toBeCloseTo(0.2, 6);
    expect(map2.repeat.y).toBeCloseTo(1, 6);
  });

  it('a scroller released during the export keeps its originals (restore never brings freed clones back)', () => {
    const scene = new Scene();
    const root = new Object3D(); root.name = 'Root'; scene.add(root);
    const driveNode = new Object3D(); driveNode.name = 'FoilDrive'; root.add(driveNode);
    const foil = new Object3D(); foil.name = 'Foil'; root.add(foil);
    const material = texMat();
    const film = new Mesh(new BoxGeometry(1, 1, 1), material); film.name = 'Film'; foil.add(film);
    const r = run(scene, { drive: driveRef('Root/FoilDrive'), ...CONFIG });
    const shield = withAuthoredScrollTargets(scene);
    expect(film.material).toBe(material);
    r.scroller.dispose();
    shield.restore();
    expect(film.material).toBe(material);
  });

  it('the scene store embeds the shield around its export of the running tree', () => {
    expect(sceneStoreSource).toMatch(/withAuthoredScrollTargets\(root\)/);
    expect(sceneStoreSource).toMatch(/scrollShield\.restore\(\)/);
  });
});
