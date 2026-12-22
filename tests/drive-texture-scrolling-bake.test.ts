// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2333 Phase 1 — DriveTextureScrolling through the destructive bake
 * (tests 9.4, 9.8, 9.12 Source):
 *
 *  - 9.4: a GLB through the production load — the meshes below the node stay
 *    individual keep meshes, the component scrolls them, and it carries nothing;
 *    a Source clone below it keeps the print it was spawned with;
 *  - 9.8: textured meshes below a descendant with a role of its own (a drive =
 *    chunk mover) and below an incoming chunk claim stay keep meshes AND scroll;
 *    foreign chunks keep their material and index order (bake-picking 10/11);
 *    picking on the split keep mesh resolves to the right node; two placements of
 *    one asset scroll independently.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, DataTexture, Mesh, MeshStandardMaterial, Object3D, PerspectiveCamera, RGBAFormat, Scene, Vector3,
  type Material, type Texture,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { constructComponentOnNode, disposeComponentsInSubtree, type LoadResult, type RuntimeNodeDeps } from '../src/core/engine/rv-scene-loader';
// The on-demand body: registers the factory, as the feature body does in a running viewer.
import '../src/core/engine/rv-drive-texture-scrolling';
import type { RVDriveTextureScrolling } from '../src/core/engine/rv-drive-texture-scrolling';
import { TextureScrollManager } from '../src/core/engine/rv-texture-scroll';
import { isChunkMesh } from '../src/core/engine/rv-node-classification';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import type { RVSource } from '../src/core/engine/rv-source';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { AABB } from '../src/core/engine/rv-aabb';
import { getProblems, resetProblemsForTests, TEXTURE_SCROLL_CHUNK_SKIPPED_CODE } from '../src/core/hmi/problems-store';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { bakeAndPlace, bakeTree, group, texturedMesh, uberMesh, withComponent } from './fixtures/bake-fixture';
import { FakeDrive } from './chain-fixture';

const TYPE = 'DriveTextureScrolling';
const frac = (x: number): number => x - Math.floor(x);
const slots = (m: Mesh): Material[] => (Array.isArray(m.material) ? m.material : [m.material]);
const mapOf = (m: Material): Texture | null => (m as MeshStandardMaterial).map ?? null;

function texture(): DataTexture {
  const t = new DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), 2, 2, RGBAFormat);
  t.needsUpdate = true;
  return t;
}

function named(root: Object3D, name: string): Object3D {
  const n = root.getObjectByName(name);
  expect(n, name).toBeTruthy();
  return n!;
}

function firstMesh(root: Object3D): Mesh {
  let found: Mesh | null = null;
  root.traverse((o) => {
    if (!found && (o as Mesh).isMesh && !o.userData._isGhostOverlay && !o.userData._isSourceGhost && !isChunkMesh(o)) found = o as Mesh;
  });
  expect(found).not.toBeNull();
  return found!;
}

const loads: LoadResult[] = [];
afterEach(() => {
  for (const r of loads.splice(0)) disposeComponentsInSubtree(r.registry, r.root);
  resetProblemsForTests();
});

/** Cell → Floor (plain), FoilDrive (Drive), Foil (DriveTextureScrolling) → Film (printed), Liner (plain), Pack (Source, printed). */
async function cellBytes(): Promise<ArrayBuffer> {
  const src = new Scene();
  src.name = 'Cell';
  const floor = new Mesh(new BoxGeometry(2, 0.01, 2), new MeshStandardMaterial({ color: 0x777777 }));
  floor.name = 'Floor';
  src.add(floor);
  const driveNode = new Object3D();
  driveNode.name = 'FoilDrive';
  driveNode.userData.realvirtual = { Drive: { Direction: 'LinearX', TargetSpeed: 100 } };
  src.add(driveNode);
  const foil = new Object3D();
  foil.name = 'Foil';
  foil.userData.realvirtual = {
    [TYPE]: {
      drive: { type: 'ComponentReference', path: 'Cell/FoilDrive', componentType: 'realvirtual.Drive' },
      zoom: { x: 1, y: 1.25 }, correction: { x: 0, y: 0 }, scrollSpeedX: 0, scrollSpeedY: -0.0075,
    },
  };
  src.add(foil);
  const printMat = new MeshStandardMaterial({ map: texture() });
  printMat.name = 'Print';
  const film = new Mesh(new BoxGeometry(1, 0.01, 1), printMat);
  film.name = 'Film';
  foil.add(film);
  const liner = new Mesh(new BoxGeometry(1, 0.01, 1), new MeshStandardMaterial({ color: 0x224466 }));
  liner.name = 'Liner';
  liner.position.set(0, -0.1, 0);
  foil.add(liner);
  const packMat = new MeshStandardMaterial({ map: texture() });
  packMat.name = 'PackPrint';
  const pack = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), packMat);
  pack.name = 'Pack';
  pack.position.set(0, 0.1, 0);
  pack.userData.realvirtual = { Source: { Enabled: true }, MU: {} };
  foil.add(pack);
  return (await new GLTFExporter().parseAsync(src, { binary: true })) as ArrayBuffer;
}

describe('9.4 baked load: keep meshes, scrolling, carries nothing', () => {
  it('the meshes below the node stay individual, scroll with the drive position and get no transport surface', async () => {
    const manager = new TextureScrollManager();
    const result = await loadBakedGLB('foil-cell.glb', new Scene(), { data: await cellBytes(), textureScrollManager: manager });
    loads.push(result);
    const film = named(result.root, 'Film') as Mesh;
    const liner = named(result.root, 'Liner') as Mesh;
    expect(film.isMesh && !isChunkMesh(film), 'the printed mesh is a keep mesh').toBe(true);
    expect(liner.isMesh && !isChunkMesh(liner), 'bake:keep keeps the plain mesh below the node as well').toBe(true);
    const entry = result.registry.getComponentsAt(result.registry.getPathForNode(named(result.root, 'Foil'))!)
      ?.find(([t]) => t === TYPE);
    const c = entry![1] as unknown as RVDriveTextureScrolling;
    expect(c.active).toBe(true);
    expect(manager.size).toBe(1);
    const drive = result.drives.find((d) => d.node.name === 'FoilDrive') as RVDrive;
    drive.currentPosition = 100;
    expect(manager.update()).toBe(true);
    const map = mapOf(slots(film)[0])!;
    // glTF V: authoredRepeat 1 * (1 - zoom 1.25) - position * scrollSpeedY(Unity -0.0075).
    expect(map.offset.y).toBeCloseTo(frac(1 * (1 - 1.25) + 100 * 0.0075), 6);
    // The stored (Unity) values are untouched by the load.
    expect(named(result.root, 'Foil').userData.realvirtual[TYPE].scrollSpeedY).toBe(-0.0075);
    expect(map.repeat.y).toBeCloseTo(1.25, 6);
    // Carries nothing.
    expect(result.transportManager.surfaces).toHaveLength(0);
    const source = result.registry.getComponentsAt(result.registry.getPathForNode(named(result.root, 'Pack'))!)
      ?.find(([t]) => t === 'Source')![1] as unknown as RVSource;
    const mu = source.spawnMU(true) as RVMovingUnit;
    expect(mu).toBeTruthy();
    result.transportManager.update(0.02);
    expect(mu.currentSurface).toBeNull();
    // 9.12: the Source clone keeps the print it was spawned with.
    const cloneMap = mapOf(slots(firstMesh(mu.node))[0]);
    expect(cloneMap).not.toBeNull();
    expect(c.maps).not.toContain(cloneMap);
    const atSpawn = cloneMap!.offset.y;
    drive.currentPosition = 140;
    manager.update();
    expect(cloneMap!.offset.y).toBeCloseTo(atSpawn, 6);
    mu.dispose();
  });
});

describe('9.8 bake boundaries', () => {
  const uber = new RVUberMaterial(false);

  it('a baked shared-material belt pair scrolls independently in every placement and keeps its pick identity', async () => {
    const root = group('Belts');
    const shared = new MeshStandardMaterial({ map: texture() });
    for (const [name, x] of [['BeltA', -2], ['BeltB', 2]] as const) {
      root.add(withComponent(texturedMesh(name, shared, [x, 0, 0]), 'TransportSurface', { AnimateSurface: true }));
    }
    const baked = await bakeTree(root, { uber, destructive: true });
    expect(baked.keep).toHaveLength(2);
    const registry = new BakeRegistry();
    const scene = new Scene();
    const nodeRegistry = new NodeRegistry();
    const instances = [0, 10].map((x) => {
      const placement = group(`Placement_${x}`);
      placement.position.x = x;
      scene.add(placement);
      const instance = registry.instantiate(baked, placement);
      nodeRegistry.registerNode(NodeRegistry.computeNodePath(instance.root), instance.root);
      return instance;
    });
    const surfaces: RVTransportSurface[] = [];
    const meshes = instances.flatMap((inst, index) => ['BeltA', 'BeltB'].map((name, beltIndex) => {
      const mesh = inst.root.getObjectByName(name) as Mesh;
      expect(isChunkMesh(mesh)).toBe(false);
      const geometry = mesh.geometry;
      const raycast = mesh.raycast;
      const visible = mesh.visible;
      const surface = new RVTransportSurface(mesh, AABB.fromNode(mesh));
      surface.AnimateSurface = true;
      surface.TextureScale = 10;
      surface.rawLocalDir = { x: 0, y: beltIndex === 0 ? 1 : -1, z: 0 };
      surface.reapplyConfig();
      surface.initTransport();
      surface.drive = { currentSpeed: 100 * (index + 1) } as unknown as RVDrive;
      surface.updateTextureAnimation(0.1);
      surfaces.push(surface);
      nodeRegistry.registerNode(NodeRegistry.computeNodePath(mesh), mesh);
      nodeRegistry.register('TransportSurface', NodeRegistry.computeNodePath(mesh), surface);
      expect(mesh.geometry).toBe(geometry);
      expect(mesh.raycast).toBe(raycast);
      expect(mesh.visible).toBe(visible);
      return mesh;
    }));
    expect(new Set(meshes.map((mesh) => mapOf(slots(mesh)[0]))).size).toBe(4);
    expect(meshes.map((mesh) => mapOf(slots(mesh)[0])!.offset.x)).toEqual([0.1, -0.1, 0.2, -0.2]);
    const rm = new RaycastManager(
      { domElement: document.createElement('canvas') } as unknown as { readonly domElement: HTMLCanvasElement },
      () => new PerspectiveCamera(), scene, nodeRegistry,
      { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
      { emit() {} },
    );
    rm.addBackend(new PickBackend(registry));
    rm.enableHoverType('TransportSurface', true);
    // Mesh-level keep preserves geometry; without a pick owner the cloned placement is selected.
    for (const [i, mesh] of meshes.entries()) {
      const origin = mesh.getWorldPosition(new Vector3()).add(new Vector3(0, 0, 10));
      rm.updateFromXRController(origin, new Vector3(0, 0, -1));
      expect(rm.hoveredNode).toBe(instances[Math.floor(i / 2)].root);
    }
    meshes[0].visible = false;
    rm.updateFromXRController(new Vector3(-2, 0, 10), new Vector3(0, 0, -1));
    expect(rm.hoveredNode).toBeNull();
    surfaces[0].dispose();
    const other = mapOf(slots(meshes[1])[0])!;
    surfaces[1].updateTextureAnimation(0.1);
    expect(other.offset.x).toBeCloseTo(-0.2, 6);
    surfaces.forEach((surface) => { surface.dispose(); });
    instances.forEach((inst) => { registry.release(inst); });
  });

  /** Asset → Foil (scroller) → Film (printed), Roll (Drive: own chunk role) → RollPrint (printed) + RollCore (plain),
   *  Clamp (incoming chunk claim) → ClampPrint (printed); Base (plain, static chunk). */
  function asset(): { root: Object3D; clamp: Object3D } {
    const root = group('Asset');
    root.add(uberMesh(uber, 'Base', [0, -2, 0]));
    const foil = withComponent(group('Foil'), TYPE, { scrollSpeedY: 0.01, StaticFaceAxis: 'Z' });
    const film = texturedMesh('Film', undefined, [5, 0, 0]);
    foil.add(film);
    const roll = withComponent(group('Roll'), 'Drive', { Direction: 'LinearX' });
    roll.add(texturedMesh('RollPrint', new MeshStandardMaterial({ map: texture() }), [0, 0, 0]));
    roll.add(uberMesh(uber, 'RollCore', [0, 0, -5]));
    foil.add(roll);
    const clamp = group('Clamp');
    clamp.add(texturedMesh('ClampPrint', undefined, [-5, 0, 0]));
    foil.add(clamp);
    root.add(foil);
    return { root, clamp };
  }

  function deps(scene: Scene, template: Object3D, manager: TextureScrollManager): { deps: RuntimeNodeDeps; drive: FakeDrive; registry: NodeRegistry } {
    const registry = new NodeRegistry();
    template.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    const drive = new FakeDrive();
    const driveNode = new Object3D(); driveNode.name = 'FilmDrive'; scene.add(driveNode);
    registry.registerNode('FilmDrive', driveNode);
    registry.register('Drive', 'FilmDrive', drive);
    const transportManager = new RVTransportManager();
    transportManager.scene = scene;
    return { deps: { registry, signalStore: new SignalStore(), scene, transportManager, textureScrollManager: manager }, drive, registry };
  }

  function scrollerOn(d: RuntimeNodeDeps, foil: Object3D): RVDriveTextureScrolling {
    const data = { drive: { type: 'ComponentReference', path: 'FilmDrive', componentType: 'realvirtual.Drive' }, scrollSpeedY: 0.01, StaticFaceAxis: 'Z' };
    foil.userData.realvirtual = { ...(foil.userData.realvirtual ?? {}), [TYPE]: data };
    return constructComponentOnNode(d, foil, TYPE, data) as RVDriveTextureScrolling;
  }

  it('textured meshes below a chunk role and an incoming chunk claim stay keep meshes and scroll; foreign chunks stay untouched', async () => {
    const { root, clamp } = asset();
    const bakeRegistry = new BakeRegistry();
    const placed = await bakeAndPlace(root, bakeRegistry, { uber, incomingRoles: new Map([[clamp, 'chunk' as const]]) });
    const keepPaths = placed.baked.keep.map((k) => k.path);
    for (const p of ['Foil/Film', 'Foil/Roll/RollPrint', 'Foil/Clamp/ClampPrint']) expect(keepPaths, p).toContain(p);
    // RollCore is plain: it still merges into the Roll mover chunk (movement boundaries stay).
    expect(keepPaths).not.toContain('Foil/Roll/RollCore');
    const before = placed.baked.chunks.map((c) => ({ key: c.key, material: c.material, index: Array.from(c.geometry.index?.array ?? []) }));
    expect(before.map((c) => c.key)).toContain('mover:Foil/Roll');

    const scene = new Scene();
    scene.add(placed.template);
    scene.updateMatrixWorld(true);
    const manager = new TextureScrollManager();
    const { deps: d, drive, registry } = deps(scene, placed.template, manager);
    const c = scrollerOn(d, placed.node('Foil'));
    expect(c.active).toBe(true);
    expect(getProblems().filter((p) => p.code === TEXTURE_SCROLL_CHUNK_SKIPPED_CODE)).toEqual([]);
    drive.currentPosition = 30;
    manager.update();
    for (const name of ['Film', 'RollPrint', 'ClampPrint']) {
      const mesh = named(placed.template, name) as Mesh;
      expect(mapOf(slots(mesh)[0])!.offset.y, name).toBeCloseTo(frac(-0.3), 6);
    }
    // Foreign chunks: same material object, same index order (bake-picking 10/11).
    const after = placed.baked.chunks.map((ch) => ({ key: ch.key, material: ch.material, index: Array.from(ch.geometry.index?.array ?? []) }));
    expect(after.map((x) => x.key)).toEqual(before.map((x) => x.key));
    for (let i = 0; i < before.length; i++) {
      expect(after[i].material).toBe(before[i].material);
      expect(after[i].index).toEqual(before[i].index);
    }
    // The chunk mesh of the Roll mover never got a material clone either.
    placed.template.traverse((o) => {
      if (isChunkMesh(o)) for (const m of slots(o as Mesh)) expect(mapOf(m)?.userData?.rvScrolled).not.toBe(true);
    });

    // Picking on the split keep mesh resolves to the right node (the Roll drive).
    const rm = new RaycastManager(
      { domElement: document.createElement('canvas') } as unknown as { readonly domElement: HTMLCanvasElement },
      () => new PerspectiveCamera(), scene, registry,
      { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
      { emit() {} },
    );
    rm.addBackend(new PickBackend(bakeRegistry));
    rm.enableHoverType('Drive', true);
    const rollPrint = named(placed.template, 'RollPrint') as Mesh;
    expect(rollPrint.geometry.groups.length, 'the roll print was split into scroll + still faces').toBe(2);
    rm.updateFromXRController(new Vector3(0, 0, 10), new Vector3(0, 0, -1));
    expect(rm.hoveredNode).toBe(placed.node('Roll'));
    c.dispose();
  });

  it('two placements of one asset scroll independently', async () => {
    const { root } = asset();
    const baked = await bakeTree(root, { uber, destructive: true });
    const bakeRegistry = new BakeRegistry();
    const scene = new Scene();
    const manager = new TextureScrollManager();
    const roots = [new Object3D(), new Object3D()];
    roots.forEach((r, i) => { r.name = `Foil_${i + 1}`; scene.add(r); });
    const instances = roots.map((r) => bakeRegistry.instantiate(baked, r));
    scene.updateMatrixWorld(true);
    const scrollers: RVDriveTextureScrolling[] = [];
    const drives: FakeDrive[] = [];
    for (const inst of instances) {
      const { deps: d, drive } = deps(scene, inst.root, manager);
      const foil = inst.root.getObjectByName('Foil')!;
      scrollers.push(scrollerOn(d, foil));
      drives.push(drive);
    }
    expect(manager.size).toBe(2);
    drives[0].currentPosition = 10;
    drives[1].currentPosition = 40;
    manager.update();
    const filmOf = (i: number): Mesh => instances[i].root.getObjectByName('Film') as Mesh;
    const a = mapOf(slots(filmOf(0))[0])!;
    const b = mapOf(slots(filmOf(1))[0])!;
    expect(a).not.toBe(b);
    expect(a.offset.y).toBeCloseTo(frac(-0.1), 6);
    expect(b.offset.y).toBeCloseTo(frac(-0.4), 6);
    // Releasing one placement restores its originals and leaves the tick list.
    scrollers[0].dispose();
    expect(manager.size).toBe(1);
    expect(mapOf(slots(filmOf(0))[0])!.userData.rvScrolled).not.toBe(true);
    expect(mapOf(slots(filmOf(1))[0])).toBe(b);
    scrollers[1].dispose();
  });
});
