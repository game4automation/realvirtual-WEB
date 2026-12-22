// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Object3D, OrthographicCamera, PerspectiveCamera, Quaternion, Raycaster, Scene, Sprite, Vector3, type Camera } from 'three';
import { MUDataStore, createMUDataHooks, type MUDataConfig } from '../src/core/engine/rv-mu-data';
import {
  MUDataLabelPool, MU_DATA_LABEL_LIMIT, MU_DATA_LABEL_MAX_LINE_PX, MU_DATA_LABEL_STACK_GAP_PX,
} from '../src/core/engine/rv-mu-data-label-pool';
import { labelContractViolations } from '../src/core/engine/rv-label-sprite';
import { RVMovingUnit, MUInstancePool } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { TransportFacadeImpl } from '../src/core/facades/transport-facade';
import {
  emitLogicalSpawn, emitLogicalConsume, emitSimReset, installMuLifecycleHooks, uninstallMuLifecycleHooks,
} from '../src/core/engine/rv-mu-lifecycle-hooks';
import { MUDataPlugin } from '../src/features/mu-data.body';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PluginContext } from '../src/core/rv-plugin-context';
import { isOverlayVisible, setOverlayVisible, subscribeOverlayVisibility } from '../src/core/overlay-visibility-store';
import { ALL_RV_STORAGE_KEYS } from '../src/core/hmi/rv-storage-keys';
import { measureMUDataHotPath } from './helpers/rv-mu-data-allocation-guard';
import { createTestViewer } from './helpers/create-test-viewer';
import { loadMu } from '../src/core/engine/rv-mu-load';

const release: Array<() => void> = [];
afterEach(() => {
  for (const off of release.splice(0).reverse()) off();
  setOverlayVisible('mu-data-labels', true);
  vi.restoreAllMocks();
});

const config: MUDataConfig = { Fields: [
  { Name: 'Code', Type: 'Text', Default: 'SN-1', ShowOnLabel: true },
  { Name: 'Variant', Type: 'Int', Default: 2, ShowOnLabel: true },
  { Name: 'Internal', Type: 'Bool', Default: false, ShowOnLabel: false },
] };

function fixture(count = 1, enabled = true) {
  const scene = new Scene(), root = new Group(); scene.add(root);
  const store = new MUDataStore();
  const manager = new RVTransportManager(); manager.scene = scene;
  manager.settleEnabled = false; manager.spawnVanishEffects = false;
  const transport = new TransportFacadeImpl(manager, null);
  const eachMU = transport.forEachMU.bind(transport);
  for (let i = 0; i < count; i++) {
    const node = new Object3D(); scene.add(node);
    const mu = new RVMovingUnit(node, '', new Vector3(.05, .05, .05));
    manager.mus.push(mu); store.initialize(mu.id, config);
  }
  const dirty = vi.fn();
  const labels = new MUDataLabelPool(store, root, dirty, enabled);
  const camera = new Vector3(0, 0, 2);
  const viewportHeight = 600;
  const viewCamera = new PerspectiveCamera(50, 800 / viewportHeight, .01, 1000);
  const update = () => {
    viewCamera.position.copy(camera);
    labels.update(eachMU, viewCamera, viewportHeight);
  };
  release.push(() => { labels.dispose(); store.clear(); manager.reset(true); });
  return { scene, root, store, manager, transport, eachMU, dirty, labels, camera, viewCamera, viewportHeight, update };
}

/** Project billboard corners just as the sprite shader does, rather than projecting its Object3D axes. */
function screenRect(sprite: Sprite, camera: Camera, viewportHeight: number) {
  const center = sprite.getWorldPosition(new Vector3()).applyMatrix4(camera.matrixWorldInverse);
  const size = sprite.getWorldScale(new Vector3());
  const lower = new Vector3(center.x - size.x / 2, center.y - size.y / 2, center.z).applyMatrix4(camera.projectionMatrix);
  const upper = new Vector3(center.x + size.x / 2, center.y + size.y / 2, center.z).applyMatrix4(camera.projectionMatrix);
  const viewportWidth = viewportHeight * Math.abs(camera.projectionMatrix.elements[5] / camera.projectionMatrix.elements[0]);
  return { top: (1 - upper.y) * viewportHeight / 2, bottom: (1 - lower.y) * viewportHeight / 2,
    left: (1 + lower.x) * viewportWidth / 2, right: (1 + upper.x) * viewportWidth / 2,
    height: (upper.y - lower.y) * viewportHeight / 2 };
}

function expectSeparated(above: ReturnType<typeof screenRect>, below: ReturnType<typeof screenRect>) {
  const gap = MU_DATA_LABEL_STACK_GAP_PX - 1e-6;
  expect(above.bottom + gap <= below.top || below.bottom + gap <= above.top
    || above.right + gap <= below.left || below.right + gap <= above.left).toBe(true);
}

function loadOn(f: ReturnType<typeof fixture>, carrier: RVMovingUnit, name: string): RVMovingUnit {
  const node = new Object3D(); node.name = name;
  const load = new RVMovingUnit(node, '', new Vector3(.05, .05, .05));
  carrier.node.add(node); carrier.loadedMus.push(load); load.loadedOn = carrier;
  f.store.initialize(load.id, config);
  return load;
}

describe('MU data labels (plan-2328 phase 3)', () => {
  it('keeps an offset-origin carrier anchored and raises its load only in world Y through the real render path', async () => {
    const h = await createTestViewer('webgl', { desRunner: false, width: 800, height: 600 });
    release.push(() => h.dispose());
    const viewer = h.viewer; viewer.loop.stop();
    const f = fixture(0);
    // A CAD origin need not be near its geometry. These world bounds are the
    // reported carrier (3.39,.543,-4.941)..(3.56,.637,-4.771) and its load.
    const carrierNode = new Object3D(); carrierNode.position.set(0, 4.125, 0);
    const carrier = new RVMovingUnit(carrierNode, '', new Vector3(.085, .047, .085),
      new Vector3(3.475, .590 - 4.125, -4.856));
    const loadNode = new Object3D(); loadNode.position.set(3.4265, .6255, -4.851);
    const load = new RVMovingUnit(loadNode, '', new Vector3(.0225, .0555, .019));
    viewer.scene.add(f.root, carrierNode, loadNode);
    expect(loadMu(load, carrier)).toBe(true);
    f.manager.mus.push(carrier);
    f.store.initialize(load.id, { Fields: [
      { Name: 'PartId', Type: 'Int', Default: 7, ShowOnLabel: true },
    ] });
    viewer.use({ id: 'mu-data-anchor-regression', onBeforeFrame() {
      f.labels.update(f.eachMU, viewer.camera, viewer.renderer.domElement.clientHeight);
    } }, 'core');
    viewer.setCameraPose(new Vector3(8, 4, 1), new Vector3(3.5, .7, -4.85), { projection: 'perspective', fov: 50 });
    expect(viewer.renderFrameForCapture()).toBe(true);
    const loadLabel = f.root.children[0] as Sprite;
    // Acquire the carrier slot after the load slot; array order must not reverse the stack.
    f.store.initialize(carrier.id, { Fields: [
      { Name: 'CarrierId', Type: 'Int', Default: 201, ShowOnLabel: true },
      { Name: 'CarrierType', Type: 'Int', Default: 2, ShowOnLabel: true },
      { Name: 'Status', Type: 'Int', Default: 0, ShowOnLabel: true },
    ] });
    expect(viewer.renderFrameForCapture()).toBe(true);
    const carrierLabel = f.root.children[1] as Sprite;
    for (const eye of [new Vector3(8, 4, 1), new Vector3(2, 2, -1)]) {
      viewer.setCameraPose(eye, new Vector3(3.5, .7, -4.85), { projection: 'perspective' });
      // Let the renderer/camera manager maintain its matrices, as in the live viewer.
      expect(viewer.renderFrameForCapture()).toBe(true);
      expect(viewer.renderFrameForCapture()).toBe(true);
      expect(f.labels.size).toBe(2);
      for (const [mu, label] of [[carrier, carrierLabel], [load, loadLabel]] as const) {
        const world = label.getWorldPosition(new Vector3());
        const anchor = new Vector3(mu.aabb.max.x + .12, mu.aabb.max.y + .12, mu.aabb.center.z);
        expect(Math.abs(world.x - anchor.x)).toBeLessThan(.02);
        expect(Math.abs(world.z - anchor.z)).toBeLessThan(.02);
        if (mu === carrier) expect(world.distanceTo(anchor)).toBeLessThan(1e-8);
        else expect(world.y).toBeGreaterThanOrEqual(anchor.y);
      }
      const below = screenRect(carrierLabel, viewer.camera, 600);
      const above = screenRect(loadLabel, viewer.camera, 600);
      expect(above.bottom + MU_DATA_LABEL_STACK_GAP_PX).toBeLessThanOrEqual(below.top + 1e-6);
      expect(above.top).toBeGreaterThan(0); expect(below.bottom).toBeLessThan(600);
    }
  }, 60_000);

  it.each(['front', 'tilted', 'rolled'] as const)('stacks a carrier, its load and a deeper load without screen overlap (%s camera)', view => {
    const f = fixture();
    const carrier = f.manager.mus[0] as RVMovingUnit;
    const load = loadOn(f, carrier, 'Load');
    loadOn(f, load, 'Inner load');
    if (view !== 'front') {
      f.camera.set(1, 2, 3);
      f.viewCamera.position.copy(f.camera); f.viewCamera.lookAt(.17, .17, 0);
      if (view === 'rolled') f.viewCamera.rotateZ(Math.PI / 2);
    }
    f.update();
    expect(f.labels.size).toBe(3);
    const rects = f.root.children.map(sprite => screenRect(sprite as Sprite, f.viewCamera, f.viewportHeight));
    for (let i = 1; i < rects.length; i++) {
      expectSeparated(rects[i], rects[i - 1]);
      if (view !== 'rolled') expect(rects[i].bottom + MU_DATA_LABEL_STACK_GAP_PX).toBeLessThanOrEqual(rects[i - 1].top + 1e-6);
      const world = f.root.children[i].getWorldPosition(new Vector3());
      expect(world.x).toBeCloseTo(.17); expect(world.z).toBeCloseTo(0);
      expect(world.y).toBeGreaterThan(f.root.children[i - 1].getWorldPosition(new Vector3()).y);
    }
    // Anchors and distance fade do not drift upwards on successive frames.
    const positions = f.root.children.map(sprite => sprite.position.clone());
    f.update();
    f.root.children.forEach((sprite, i) => expect(sprite.position.distanceTo(positions[i])).toBeLessThan(1e-10));
    f.labels.setEnabled(false); f.labels.setFocus([load.node], carrier.node); f.update();
    expect(f.labels.size).toBe(2); // Selection and hover still show just those MUs while off.
    const bottom = screenRect(f.root.children[0] as Sprite, f.viewCamera, f.viewportHeight);
    const above = screenRect(f.root.children[1] as Sprite, f.viewCamera, f.viewportHeight);
    expectSeparated(above, bottom);
    if (view !== 'rolled') expect(above.bottom + MU_DATA_LABEL_STACK_GAP_PX).toBeLessThanOrEqual(bottom.top + 1e-6);
  });

  it('stacks siblings even when their carrier gains a label later, and restores the anchor after unloading', () => {
    const f = fixture();
    const carrier = f.manager.mus[0] as RVMovingUnit;
    const first = loadOn(f, carrier, 'First');
    loadOn(f, carrier, 'Second');
    f.store.initialize(carrier.id, { Fields: [{ ...config.Fields[0], Default: null }] });
    f.update(); expect(f.labels.size).toBe(2);
    const firstLabel = f.root.children[0] as Sprite, secondLabel = f.root.children[1] as Sprite;
    f.store.initialize(carrier.id, config); f.update();
    const carrierLabel = f.root.children[2] as Sprite;
    const carrierRect = screenRect(carrierLabel, f.viewCamera, f.viewportHeight);
    const firstRect = screenRect(firstLabel, f.viewCamera, f.viewportHeight);
    const secondRect = screenRect(secondLabel, f.viewCamera, f.viewportHeight);
    expect(firstRect.bottom + MU_DATA_LABEL_STACK_GAP_PX).toBeLessThanOrEqual(carrierRect.top + 1e-6);
    expect(secondRect.bottom + MU_DATA_LABEL_STACK_GAP_PX).toBeLessThanOrEqual(firstRect.top + 1e-6);
    carrier.loadedMus.splice(0, 1); first.loadedOn = null; f.scene.add(first.node); f.manager.mus.push(first);
    f.update();
    expect(firstLabel.position.y).toBeCloseTo(.17);
  });

  it.each([1, 2, 4])('caps a %s-row label close up and preserves its normal/far world size', rows => {
    const f = fixture();
    f.store.initialize(f.manager.mus[0].id, { Fields: Array.from({ length: rows }, (_, i) => ({
      Name: `Value${i}`, Type: 'Int' as const, Default: i, ShowOnLabel: true,
    })) });
    f.update();
    const sprite = f.root.children[0] as Sprite;
    const texture = sprite.material.map;
    const worldHeight = .035 * (rows + .5), cap = MU_DATA_LABEL_MAX_LINE_PX * (rows + .5);
    expect(sprite.scale.y).toBeCloseTo(worldHeight); // Normal viewing distance.
    f.camera.set(.17, .17, .04); f.update();
    const close = screenRect(sprite, f.viewCamera, f.viewportHeight);
    expect(close.height).toBeLessThanOrEqual(cap + 1e-6);
    expect(close.height).toBeCloseTo(cap);
    f.viewCamera.zoom = 2; f.viewCamera.updateProjectionMatrix(); f.update();
    expect(screenRect(sprite, f.viewCamera, f.viewportHeight).height).toBeCloseTo(cap);
    f.viewCamera.zoom = 1; f.viewCamera.updateProjectionMatrix();
    f.camera.set(.17, .17, 16); f.update();
    expect(sprite.scale.y).toBeCloseTo(worldHeight);
    expect(sprite.material.opacity).toBeCloseTo(.5);
    expect(sprite.material.map).toBe(texture);
  });

  it('applies the pixel cap after overlay-parent scaling and to orthographic zoom', () => {
    const f = fixture();
    f.root.position.set(2, 1, -1); f.root.rotation.z = .4; f.root.scale.set(2, 1.5, .8);
    f.camera.set(.17, .17, .04); f.update();
    const sprite = f.root.children[0] as Sprite;
    const cap = MU_DATA_LABEL_MAX_LINE_PX * 2.5;
    expect(screenRect(sprite, f.viewCamera, f.viewportHeight).height).toBeCloseTo(cap);
    const camera = new OrthographicCamera(-1, 1, .75, -.75, .01, 100);
    camera.position.set(.17, .17, 2); camera.zoom = 100; camera.updateProjectionMatrix();
    f.labels.update(f.eachMU, camera, f.viewportHeight);
    expect(screenRect(sprite, camera, f.viewportHeight).height).toBeCloseTo(cap);
    camera.zoom = 1; camera.updateProjectionMatrix(); f.labels.update(f.eachMU, camera, f.viewportHeight);
    expect(sprite.getWorldScale(new Vector3()).y).toBeCloseTo(.035 * 2.5);
  });

  it('reuses sprites, textures and scratch storage while updating a close-up load stack', () => {
    const f = fixture();
    loadOn(f, f.manager.mus[0] as RVMovingUnit, 'Load');
    f.camera.set(.17, .17, .04); f.update();
    const draw = vi.spyOn(CanvasRenderingContext2D.prototype, 'fillText');
    const clone = vi.spyOn(Vector3.prototype, 'clone');
    const first = f.root.children[0] as Sprite, texture = first.material.map;
    const result = measureMUDataHotPath(() => { for (let i = 0; i < 100; i++) f.update(); });
    expect(result).toEqual({ control: 1, allocations: 0, splits: 0, joins: 0 });
    expect(clone).not.toHaveBeenCalled(); expect(draw).not.toHaveBeenCalled();
    expect(f.root.children[0]).toBe(first); expect(first.material.map).toBe(texture);
  });

  it('omits unset rows and resizes immediately when a first write adds a row', () => {
    const f = fixture();
    const mu = f.manager.mus[0];
    f.store.initialize(mu.id, { Fields: [config.Fields[0],
      { Name: 'Pending', Type: 'Bool', Default: null, ShowOnLabel: true },
    ] });
    const draw = vi.spyOn(CanvasRenderingContext2D.prototype, 'fillText');
    f.update();
    const sprite = f.root.children[0] as Sprite;
    const width = sprite.scale.x, height = sprite.scale.y;
    expect(draw.mock.calls.map(call => call[0])).toEqual(['Code: SN-1']);
    f.store.set(mu.id, 'Pending', false, 'writer'); f.update();
    expect(draw.mock.calls.map(call => call[0])).toEqual(['Code: SN-1', 'Code: SN-1', 'Pending: false']);
    expect(sprite.scale.x).toBeCloseTo(width);
    expect(sprite.scale.y).toBeCloseTo(height * 60 / 36);
  });

  it('shows the nearest selected or hovered MU without also showing its carrier', () => {
    const f = fixture(2, false);
    const [carrier, load] = f.manager.mus;
    carrier.node.add(load.node); load.node.position.x = .5;
    const meshChild = new Object3D(); load.node.add(meshChild);
    f.labels.setFocus([meshChild], null); f.update();
    expect(f.labels.size).toBe(1);
    expect(f.root.children[0].position.x).toBeCloseTo(.67);
    f.labels.setFocus([], meshChild); f.update(); expect(f.labels.size).toBe(1);
    f.labels.setFocus([carrier.node], null); f.update(); expect(f.labels.size).toBe(1);
    expect(f.root.children[0].position.x).toBeCloseTo(.17);
  });

  it('shows only the hovered logical instance while off, even though instances share a mesh', () => {
    const f = fixture(0, false);
    const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
    const pool = new MUInstancePool(geometry, material, 'Part', new Vector3(.05, .05, .05));
    f.scene.add(pool.instancedMesh);
    release.push(() => { pool.dispose(); geometry.dispose(); material.dispose(); });
    const a = pool.spawn(new Vector3(1, 0, 0), new Quaternion(), 'same-name', '');
    const b = pool.spawn(new Vector3(3, 0, 0), new Quaternion(), 'same-name', '');
    f.manager.mus.push(a, b); f.store.initialize(a.id, config); f.store.initialize(b.id, config);
    f.labels.setFocus([], pool.instancedMesh, b.id); f.update();
    expect(f.labels.size).toBe(1);
    expect(f.root.children[0].position.x).toBeCloseTo(3.17);
    f.labels.setFocus([], pool.instancedMesh, a.id); f.update();
    expect(f.labels.size).toBe(1);
    expect(f.root.children[0].position.x).toBeCloseTo(1.17);
    f.labels.setFocus([], null); f.update(); expect(f.labels.size).toBe(0);
  });

  it('bounds the live pool at 64, reuses existing labels, and fills released capacity', () => {
    const f = fixture(500); f.update();
    expect(f.labels.size).toBe(MU_DATA_LABEL_LIMIT);
    expect(f.root.children).toHaveLength(64);
    const first = f.root.children[0];
    for (let frame = 0; frame < 100; frame++) f.update();
    expect(f.root.children[0]).toBe(first);
    const consumed = f.manager.mus.shift()!;
    f.store.delete(consumed.id);
    expect(f.labels.size).toBe(63);
    f.update();
    expect(f.labels.size).toBe(64);
    expect(first.parent).toBeNull();
  });

  it('draws only ShowOnLabel fields and redraws only changed visible data, coalesced per frame', () => {
    const draw = vi.spyOn(CanvasRenderingContext2D.prototype, 'fillText');
    const f = fixture(); f.update();
    expect(draw.mock.calls.map(call => call[0])).toEqual(['Code: SN-1', 'Variant: 2']);
    const sprite = f.root.children[0] as Sprite;
    const original = sprite.material.map!;
    const disposeOld = vi.spyOn(original, 'dispose');
    const mu = f.manager.mus[0];
    for (let frame = 0; frame < 50; frame++) f.update();
    f.store.set(mu.id, 'Code', 'SN-1', 'test'); f.update();
    f.store.set(mu.id, 'Internal', true, 'test'); f.update();
    expect(draw).toHaveBeenCalledTimes(2);
    expect(sprite.material.map).toBe(original);
    f.store.set(mu.id, 'Code', 'SN-2', 'test');
    f.store.set(mu.id, 'Code', 'SN-3', 'test');
    f.update();
    expect(draw).toHaveBeenCalledTimes(4);
    expect(draw.mock.calls[2][0]).toBe('Code: SN-3');
    expect(disposeOld).toHaveBeenCalledTimes(1);
    f.update(); expect(draw).toHaveBeenCalledTimes(4);
  });

  it('honours the sprite contract, has no pick hit even with all ray layers, and stays outside model nodes', () => {
    const f = fixture(); f.update();
    expect(labelContractViolations(f.scene)).toEqual([]);
    const sprite = f.root.children[0] as Sprite;
    expect(sprite.layers.mask & 1).toBe(0);
    const ray = new Raycaster(); ray.layers.enableAll();
    expect(() => sprite.raycast(ray, [])).not.toThrow(); // no camera: real Sprite.raycast would require one
    expect(ray.intersectObject(sprite)).toEqual([]);
    expect(f.manager.mus[0].node.children).toHaveLength(0);
    expect(sprite.parent).toBe(f.root);
    expect(sprite.userData.realvirtual).toBeUndefined();
    expect(sprite.userData._rvBakedChunk).toBeUndefined();
  });

  it('follows world position and distance fade without redrawing; releases labels beyond the fade range', () => {
    const f = fixture();
    const parent = new Group(); parent.position.x = 3; f.scene.add(parent);
    parent.add(f.manager.mus[0].node);
    f.update();
    const sprite = f.root.children[0] as Sprite;
    const texture = sprite.material.map;
    expect(sprite.position.x).toBeCloseTo(3.17);
    f.camera.copy(sprite.position).add(new Vector3(0, 0, 16)); f.update();
    expect(sprite.material.opacity).toBeCloseTo(.5);
    f.manager.mus[0].node.position.x += 1; f.update();
    expect(sprite.position.x).toBeCloseTo(4.17);
    expect(sprite.material.map).toBe(texture);
    f.camera.z = 40; f.update(); expect(f.labels.size).toBe(0);
    f.camera.set(0, 0, 2); f.update(); expect(f.labels.size).toBe(1);
  });

  it('disposes GPU resources on logical consume, reset, disable and unload; detaches subscriptions', () => {
    const f = fixture();
    const hooks = createMUDataHooks(f.store, () => config);
    installMuLifecycleHooks(f.manager.muLifecycleScope, hooks); release.push(() => uninstallMuLifecycleHooks(f.manager.muLifecycleScope, hooks));
    f.update();
    const sprite = f.root.children[0] as Sprite;
    const textureDispose = vi.spyOn(sprite.material.map!, 'dispose');
    const materialDispose = vi.spyOn(sprite.material, 'dispose');
    emitLogicalConsume(f.manager.muLifecycleScope, f.manager.mus[0]);
    expect(f.labels.size).toBe(0);
    expect(textureDispose).toHaveBeenCalledTimes(1);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    emitLogicalSpawn(f.manager.muLifecycleScope, f.manager.mus[0], new Object3D()); f.update();
    expect(f.labels.size).toBe(1);
    emitSimReset(f.manager.muLifecycleScope); expect(f.root.children).toHaveLength(0);
    emitLogicalSpawn(f.manager.muLifecycleScope, f.manager.mus[0], new Object3D()); f.update();
    f.labels.setEnabled(false); expect(f.root.children).toHaveLength(0);
    f.labels.setEnabled(true); f.update();
    const last = f.root.children[0] as Sprite;
    const finalDispose = vi.spyOn(last.material, 'dispose');
    f.labels.dispose(); f.labels.dispose();
    expect(finalDispose).toHaveBeenCalledTimes(1);
    const dirtyCalls = f.dirty.mock.calls.length;
    f.store.set(f.manager.mus[0].id, 'Code', 'after', 'test'); f.store.clear(); f.update();
    expect(f.dirty).toHaveBeenCalledTimes(dirtyCalls);
    expect(f.labels.size).toBe(0);
  });

  it('does not allocate sprites while disabled or when all fields are hidden', () => {
    const f = fixture(500, false); f.update();
    expect(f.labels.size).toBe(0); expect(f.root.children).toHaveLength(0);
    f.labels.setEnabled(true); f.update(); expect(f.labels.size).toBe(64);
    f.labels.setEnabled(false); f.update(); expect(f.labels.size).toBe(0);
    f.store.clear();
    f.store.initialize(f.manager.mus[0].id, { Fields: [{ ...config.Fields[0], ShowOnLabel: false }] });
    f.labels.setEnabled(true); f.update(); expect(f.labels.size).toBe(0);
  });

  it('labels distinct instances by engine ID, follows slot compaction and promotion without losing changed data', () => {
    const f = fixture(0);
    const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
    const pool = new MUInstancePool(geometry, material, 'Part', new Vector3(.05, .05, .05));
    f.scene.add(pool.instancedMesh);
    release.push(() => { pool.dispose(); geometry.dispose(); material.dispose(); });
    const a = pool.spawn(new Vector3(1, 0, 0), new Quaternion(), 'same-name', '');
    const b = pool.spawn(new Vector3(3, 0, 0), new Quaternion(), 'same-name', '');
    f.manager.mus.push(a, b); f.store.initialize(a.id, config); f.store.initialize(b.id, config);
    f.store.set(b.id, 'Code', 'changed', 'test'); f.update();
    expect(f.labels.size).toBe(2);
    expect(f.root.children[0].position.x).toBeCloseTo(1.17);
    const bLabel = f.root.children[1] as Sprite;
    expect(bLabel.position.x).toBeCloseTo(3.17);
    const texture = bLabel.material.map;
    f.store.delete(a.id); f.manager.mus.shift(); a.dispose(); // compacts the pool
    b.setPosition(new Vector3(4, 0, 0)); f.update();
    expect(f.labels.size).toBe(1); expect(bLabel.position.x).toBeCloseTo(4.17);
    const node = new Object3D(); node.position.set(5, 0, 0); f.scene.add(node);
    const clone = new RVMovingUnit(node, '', new Vector3(.05, .05, .05), undefined, b.id);
    f.manager.mus[0] = clone; b.dispose(); f.update();
    expect(f.root.children[0]).toBe(bLabel); expect(bLabel.position.x).toBeCloseTo(5.17);
    expect(bLabel.material.map).toBe(texture); expect(f.store.get(clone.id, 'Code')).toBe('changed');
  });

  it('handles a real transport-manager promotion and preplaced/passive MU iteration', () => {
    const f = fixture(0);
    const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
    const template = new Mesh(geometry, material); template.name = 'Part'; f.scene.add(template);
    const node = new Object3D(); node.userData.realvirtual = { Source: { Enabled: true } }; f.scene.add(node);
    const source = new RVSource(node);
    source.init({ registry: new NodeRegistry(), signalStore: new SignalStore(), scene: f.scene, root: f.scene,
      transportManager: f.manager, events: new EventEmitter<ViewerEvents>(), reapply: new SignalReapplyRegistry() });
    source.spawnParent = f.scene; source.setTemplate(template);
    source.AutomaticGeneration = false; source.reapplyConfig(); f.manager.sources.push(source);
    release.push(() => { f.manager.reset(true); source.dispose(); geometry.dispose(); material.dispose(); });
    source.GenerateMU = true; f.manager.update(.02); source.GenerateMU = false;
    const inst = f.manager.mus[0]; expect(inst.isInstanced).toBe(true);
    f.store.initialize(inst.id, config); f.update(); const label = f.root.children[0];
    if (!inst.isInstanced) throw new Error('Expected instanced MU');
    const clone = f.manager.promoteInstancedMU(inst)!;
    expect(clone.id).toBe(inst.id); clone.node.position.x = 2; f.update();
    expect(f.root.children[0]).toBe(label); expect(label.position.x).toBeCloseTo(2.17);
    const preplaced = new RVMovingUnit(new Object3D(), '', new Vector3(.05, .05, .05));
    const load = new RVMovingUnit(new Object3D(), '', new Vector3(.05, .05, .05));
    f.scene.add(preplaced.node); preplaced.node.add(load.node);
    preplaced.loadedMus.push(load); load.loadedOn = preplaced;
    f.manager.preplacedMUs.push(preplaced, load);
    const seen: number[] = []; f.eachMU(mu => seen.push(mu.id));
    expect(seen).toEqual([clone.id, preplaced.id, load.id]);
  });

  it('persists the switch, applies it through the feature, and releases the overlay on model clear/deactivation', () => {
    const f = fixture(); f.labels.dispose();
    const events = new EventEmitter<ViewerEvents>();
    const overlayRoot = new Group(); f.scene.add(overlayRoot);
    const camera = new PerspectiveCamera(); camera.position.set(0, 0, 2);
    const context = { events, transport: f.transport, simulationMode: 'continuous',
      overlay: { scene: overlayRoot, camera: () => camera, markDirty: vi.fn(), release: vi.fn() },
    } as unknown as PluginContext;
    const plugin = new MUDataPlugin(); plugin.init({} as RVViewer, context);
    release.push(() => plugin.dispose());
    plugin.handle.store.initialize(f.manager.mus[0].id, config);
    setOverlayVisible('mu-data-labels', true);
    const onSetting = vi.fn(); const off = subscribeOverlayVisibility(onSetting); release.push(off);
    setOverlayVisible('mu-data-labels', false); setOverlayVisible('mu-data-labels', false);
    expect(onSetting).toHaveBeenCalledTimes(1);
    expect(isOverlayVisible('mu-data-labels')).toBe(false);
    expect(JSON.parse(localStorage.getItem('rv-overlay-visibility')!).hidden).toContain('mu-data-labels');
    expect(ALL_RV_STORAGE_KEYS).toContain('rv-overlay-visibility');
    plugin.onBeforeFrame(); expect(overlayRoot.children).toHaveLength(0);
    setOverlayVisible('mu-data-labels', true); plugin.onBeforeFrame(); expect(overlayRoot.children).toHaveLength(1);
    events.emit('model-cleared'); expect(overlayRoot.children).toHaveLength(0);
    expect(context.overlay.release).toHaveBeenCalled();
    plugin.handle.store.initialize(f.manager.mus[0].id, config); plugin.onBeforeFrame();
    expect(overlayRoot.children).toHaveLength(1);
    plugin.onDeactivate(); expect(overlayRoot.children).toHaveLength(0);
    plugin.onActivate(); plugin.handle.store.initialize(f.manager.mus[0].id, config); plugin.onBeforeFrame();
    expect(overlayRoot.children).toHaveLength(1);
  });
});
