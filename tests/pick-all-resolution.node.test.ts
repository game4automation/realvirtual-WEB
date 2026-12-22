// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BoxGeometry, InstancedMesh, InterleavedBuffer, InterleavedBufferAttribute, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, Object3D, PerspectiveCamera, Scene, Vector3, type Intersection,
} from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { InstancePickIndex } from '../src/core/engine/rv-instance-pick-index';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { PickMetrics } from '../src/core/engine/rv-pick-metrics';
import { createPlacementRootOverride } from '../src/core/engine/rv-placement-root-pick';
import { installPlannerPickFilter } from '../src/core/engine/rv-planner-pick-filter';
import {
  RAYCAST_BLOCKED, RaycastManager, type PickCandidate, type RaycastBackend,
} from '../src/core/engine/rv-raycast-manager';
import { RV_CHAIN_PROXY } from '../src/core/engine/rv-traverse-utils';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { bakeAndPlace, bakeTree, group, uberMesh, withComponent } from './fixtures/bake-fixture';

const SELECT = 'TestPickAll';
const ACTION = 'TestPickAllAction';
const KEEP = 'TestPickAllKeep';
registerComponentSchema(SELECT, {}, { pick: 'select' });
registerComponentSchema(ACTION, {}, { pick: 'action' });
registerComponentSchema(KEEP, {}, { pick: 'select', bake: 'keep', dynamicGeometry: true });

const ray = { origin: new Vector3(0, 0, 10), direction: new Vector3(0, 0, -1) };
const pointer = { clientX: 140, clientY: 120 };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
  vi.restoreAllMocks();
});

function world() {
  const scene = new Scene();
  const registry = new NodeRegistry();
  const camera = new PerspectiveCamera(40, 1, 0.01, 100);
  camera.position.z = 10;
  camera.updateMatrixWorld(true);
  const canvas = Object.assign(new EventTarget(), {
    style: { cursor: '' },
    getBoundingClientRect: () => ({ left: 40, top: 20, width: 200, height: 200 }),
  }) as unknown as HTMLCanvasElement;
  const manager = new RaycastManager(
    { domElement: canvas }, () => camera, scene, registry,
    { highlight() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
    { emit() {} },
  );
  for (const type of [SELECT, ACTION, KEEP, 'LayoutObject', 'MU']) manager.enableHoverType(type, true);
  const uber = new RVUberMaterial(false);
  const bake = new BakeRegistry();
  const backend = new PickBackend(bake);
  manager.addBackend(backend);
  cleanup.push(() => { manager.dispose(); uber.dispose(); });
  function register(root: Object3D) {
    if (!root.parent) scene.add(root);
    root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    scene.updateMatrixWorld(true);
  }
  async function place(root: Object3D) {
    const placed = await bakeAndPlace(root, bake, { uber, survives: n => n.name.startsWith('Cover') });
    register(placed.template);
    cleanup.push(() => { placed.baked.retired = true; bake.release(placed.instance); });
    return placed;
  }
  const pick = () => manager.pickAll(ray, []);
  const nodes = () => pick().map(c => c.node);
  return { manager, scene, registry, uber, bake, backend, register, place, pick, nodes };
}

function hit(object: Object3D, distance: number): Intersection<Object3D> {
  return { object, distance, point: new Vector3(0, 0, 10 - distance) };
}

describe('explicit enumeration through the ordinary gates (bake-picking 15–17)', () => {
  it('continues past glass and two blockers in one opaque chunk, without changing ordinary picks', async () => {
    const { manager, uber, backend, place, pick } = world();
    const root = group('Asset');
    const glass = uberMesh(uber, 'Window', [0, 0, 7]);
    glass.material = new MeshStandardMaterial({ transparent: true, opacity: 0.4 });
    glass.userData._rvUberBaked = false;
    root.add(group('CoverGlass').add(glass));
    for (const z of [5, 3]) root.add(group('Cover' + z).add(uberMesh(uber, 'Skin' + z, [0, 0, z])));
    for (const z of [0, -2]) {
      root.add(withComponent(group('Part' + z), SELECT).add(uberMesh(uber, 'Box' + z, [0, 0, z])));
    }
    const placed = await place(root);
    expect(placed.baked.chunks.map(c => c.blocks).sort()).toEqual([false, true]);
    const resolve = vi.spyOn(backend, 'resolveHit');
    const expected = pick();
    expect(resolve.mock.results.filter(r => r.value === RAYCAST_BLOCKED)).toHaveLength(2);
    expect(resolve.mock.results.some(r => r.value === null)).toBe(true);
    expect(expected.map(c => [c.name, c.distance, c.rank])).toEqual([['Part0', 9.5, 1], ['Part-2', 11.5, 2]]);
    manager.setMetrics(new PickMetrics());
    expect(pick()).toEqual(expected);
    manager.setWirePickMode(true);
    expect(manager.pickAll(pointer, [])).toEqual(expected);
    expect(manager.raycastRay(ray.origin, ray.direction)).toBeNull();
    placed.node('Part0').visible = false;
    expect(pick().map(c => c.name)).toEqual(['Part-2']);
    placed.node('Cover5').visible = placed.node('Cover3').visible = false;
    expect(manager.raycastRay(ray.origin, ray.direction)?.path).toBe(expected[1].path);
  });

  it('resolves shared ordinals per instance, including nested placements, then promotes and deduplicates', async () => {
    const { scene, uber, bake, register, nodes, manager, pick } = world();
    const root = group('Asset');
    root.add(uberMesh(uber, 'Unowned', [0, 0, 1]));
    root.add(withComponent(group('Motor'), SELECT).add(uberMesh(uber, 'Body', [0, 0, -1])));
    const baked = await bakeTree(root, { uber });
    const a = withComponent(group('A'), 'LayoutObject');
    const b = withComponent(group('B'), 'LayoutObject');
    const nested = withComponent(group('Nested'), 'LayoutObject');
    scene.add(a, b);
    b.position.z = -5;
    b.add(nested);
    nested.position.z = -5;
    nested.scale.z = 2;
    const instances = [a, b, nested].map(n => bake.instantiate(baked, n));
    cleanup.push(() => { baked.retired = true; for (const inst of instances.reverse()) bake.release(inst); });
    register(a);
    register(b);
    const [ma, mb, mn] = instances.map(inst => inst.logicNodes.find(n => n.name === 'Motor')!);
    let mode = 'hmi';
    manager.addAncestorOverride(createPlacementRootOverride(() => mode));
    for (mode of ['hmi', 'commissioning', 'des', 'viewer']) {
      expect(nodes()).toEqual([a, ma, b, mb, nested, mn]);
    }
    expect(pick().map(c => c.distance)).toEqual([8.5, 10.5, 13.5, 15.5, 17, 21]);
    mb.visible = false;
    expect(nodes()).toEqual([a, ma, b, nested, mn]);
    mb.visible = true;
    for (mode of ['editor', 'planner']) {
      expect(nodes()).toEqual([a, b, nested]);
      expect(pick().map(c => c.distance)).toEqual([8.5, 13.5, 17]);
    }
    const locked = new Set<Object3D>([b]);
    installPlannerPickFilter(manager, node => !locked.has(node));
    expect(nodes()).toEqual([a, nested]);
    manager.setIsolationGate(node => node !== a);
    expect(nodes()).toEqual([nested]);
  });

  it('uses the single nearest dynamic keep hit, following interleaved buffer rewrites', async () => {
    const { uber, place, pick } = world();
    const root = group('Asset');
    root.add(withComponent(uberMesh(uber, 'Moving'), KEEP));
    const placed = await place(root);
    const mesh = placed.instance.keep[0];
    const pos = mesh.geometry.getAttribute('position');
    const data = new InterleavedBuffer(new Float32Array(pos.count * 5), 5);
    const attr = new InterleavedBufferAttribute(data, 3, 1);
    for (let i = 0; i < pos.count; i++) attr.setXYZ(i, pos.getX(i), pos.getY(i), pos.getZ(i));
    mesh.geometry.setAttribute('position', attr);
    expect(pick().map(c => [c.node, c.distance])).toEqual([[mesh, 9.5]]);
    for (let i = 0; i < pos.count; i++) attr.setZ(i, pos.getZ(i) - 3);
    data.needsUpdate = true;
    expect(pick().map(c => [c.node, c.distance])).toEqual([[mesh, 12.5]]);
  });

  it('keeps all fallback hits and excludes each mesh before resolution, including across backends', () => {
    const { manager, register, pick, registry } = world();
    const a = withComponent(group('A'), SELECT), b = withComponent(group('B'), SELECT);
    register(a);
    register(b);
    registry.register(SELECT, 'A', {});
    const excluded = new Mesh(), far = new Mesh(), near = new Mesh();
    const resolved: Object3D[] = [];
    manager.addExcludeFilter(mesh => mesh === excluded);
    const primary: RaycastBackend = {
      raycast(_, out) { out.push(hit(excluded, 1), hit(far, 7), hit(b, 3)); },
      resolvePath: node => registry.getPathForNode(node) ?? null,
      resolveHit(h) {
        resolved.push(h.object);
        return h.object === far || h.object === excluded ? a : null;
      },
    };
    manager.setBackend(primary);
    manager.addBackend({
      raycast() { throw new Error('collectAll must take precedence'); },
      collectAll(_, out) { out.push({ ...hit(near, 4), instanceId: 2, faceIndex: 9 }); },
      resolvePath: () => null,
      resolveHit: h => h.object === near && h.instanceId === 2 && h.faceIndex === 9 ? a : null,
    });
    const candidates = pick();
    expect(candidates.map(c => [c.name, c.distance])).toEqual([['B', 3], ['A', 4]]);
    expect(candidates[1]).toMatchObject({ path: 'A', types: [SELECT], rank: 2 });
    expect(resolved).not.toContain(excluded);
    manager.enableHoverType(SELECT, false);
    expect(pick()).toEqual([]);
  });

  it('runs visibility, overrides, isolation, allow and action checks before limiting the nearest 20', () => {
    const { manager, registry, register, pick } = world();
    const parts: Object3D[] = Array.from({ length: 28 }, (_, i) => withComponent(group('P' + String(i).padStart(2, '0')), SELECT));
    for (const n of parts) register(n);
    parts[0].visible = false;
    registry.register(ACTION, registry.getPathForNode(parts[1])!, {});
    const overrides = vi.fn((node: Object3D) => parts.indexOf(node) < 7 && node !== parts[1] ? parts[6] : null);
    manager.addAncestorOverride(overrides);
    const allowed = vi.fn((node: Object3D) => node !== parts[8]);
    manager.setIsolationGate(n => n !== parts[7]);
    manager.setAllowFilter(allowed);
    manager.setBackend({
      raycast(_, out) {
        for (let i = parts.length - 1; i >= 0; i--) out.push(hit(parts[i], i === 10 ? 9 : i));
      },
      resolveHit: h => h.object,
      resolvePath: () => null,
    });
    const result = pick();
    expect(overrides).not.toHaveBeenCalledWith(parts[0]);
    expect(allowed).not.toHaveBeenCalledWith(parts[7]);
    expect(result.map(c => c.node)).toEqual([parts[6], ...parts.slice(9)]);
    expect(result[0].distance).toBe(2);
    expect(result[19].rank).toBe(20);
    const out: PickCandidate[] = [];
    expect(manager.pickAll({ ...ray, limit: 3 }, out)).toBe(out);
    expect(out.map(c => c.name)).toEqual(['P06', 'P09', 'P10']);
    expect(manager.pickAll({ ...ray, limit: 100 }, out)).toHaveLength(20);
  });

  it('sorts after filtering more than 20 distinct candidates, even when the nearest arrive last', () => {
    const { manager, register, pick } = world();
    const parts = Array.from({ length: 30 }, (_, i) => group('Part' + i));
    for (const n of parts) register(n);
    manager.setBackend({
      raycast(_, out) {
        for (let i = parts.length - 1; i >= 0; i--) out.push(hit(parts[i], i + 1));
      },
      resolveHit: h => h.object,
      resolvePath: () => null,
    });
    manager.setAllowFilter(node => node !== parts[0]);
    expect(pick().map(c => c.node)).toEqual(parts.slice(1, 21));
  });

  it('omits editor helpers, synthetic previews, splats, gizmos and labels, retaining authored meshes', () => {
    const { manager, scene, registry, nodes } = world();
    const index = new InstancePickIndex(registry);
    const parent = group('Parent');
    const [helper, back, front, gizmo, label, splatMesh, visual, previewMesh] =
      Array.from({ length: 8 }, () => new Mesh(new BoxGeometry()));
    front.position.z = 2;
    gizmo.userData._rvGizmo = true;
    label.userData._rvWebLabel = true;
    const splat = group('Splat').add(splatMesh);
    splat.userData._isSplat = true;
    visual.userData._rvRuntimeVisual = true;
    const preview = group('Preview').add(previewMesh);
    preview.userData._rvSynthetic = true;
    scene.add(parent.add(helper, back, front, gizmo, label, splat, visual, preview));
    scene.updateMatrixWorld(true);
    for (const n of [parent, back, front, gizmo, label, splatMesh, visual, previewMesh]) registry.registerNode(String(n.id), n);
    index.addSubtree(parent);
    manager.setBackend(index);
    expect(index.resolvePath(helper)).toBe(registry.getPathForNode(parent));
    expect(nodes()).toEqual([front, back]);
  });

  it('casts only pickOnly hulls among aux and MU targets, respecting invisible chain proxies and hidden owners', () => {
    const { manager, register, nodes } = world();
    const owner = withComponent(group('Chain'), SELECT);
    const other = withComponent(group('Other'), SELECT);
    register(owner);
    register(other);
    const hull = new Mesh(new BoxGeometry());
    hull.userData[RV_CHAIN_PROXY] = true;
    hull.visible = false;
    manager.addAuxRaycastTarget(hull, owner, { pickOnly: true });
    const gizmo = new Mesh(new BoxGeometry()), label = new Mesh(new BoxGeometry());
    manager.addAuxRaycastTarget(gizmo, other);
    manager.addAuxRaycastTarget(label, other, { onTop: true });
    const pool = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 1);
    pool.userData._muPool = { getMUAtSlot: () => ({ getName: () => 'Part#0' }) };
    manager.setInstancedMeshes([pool]);
    const skipped = [gizmo, label, pool].map(n => vi.spyOn(n, 'raycast'));
    expect(nodes()).toEqual([owner]);
    for (const spy of skipped) expect(spy).not.toHaveBeenCalled();
    owner.visible = false;
    expect(nodes()).toEqual([]);
    owner.visible = true;
    manager.addAuxRaycastTarget(hull, owner);
    expect(nodes()).toEqual([]);
  });

  it('batches hulls separately, respects layers and does not retain previous hits', () => {
    const { manager, register, pick } = world();
    const front = withComponent(group('Front'), SELECT), back = withComponent(group('Back'), SELECT);
    register(front);
    register(back);
    const a = new Mesh(new BoxGeometry()), b = new Mesh(new BoxGeometry());
    a.position.z = 2;
    a.updateMatrixWorld();
    b.layers.set(3);
    manager.addAuxRaycastTarget(a, front, { pickOnly: true });
    manager.addAuxRaycastTarget(b, back, { pickOnly: true });
    manager.setBackend({
      raycast(_, out) { out.push(hit(back, 12)); },
      resolveHit: h => h.object === back ? back : null,
      resolvePath: () => null,
    });
    const caster = manager['raycaster'];
    caster.layers.set(0);
    const batch = vi.spyOn(caster, 'intersectObjects');
    const single = vi.spyOn(caster, 'intersectObject');
    const result = () => pick().map(c => [c.name, c.distance]);
    expect(result()).toEqual([['Front', 7.5], ['Back', 12]]);
    expect(batch).toHaveBeenCalledOnce();
    expect(single).not.toHaveBeenCalled();
    a.layers.set(3);
    b.layers.set(0);
    expect(result()).toEqual([['Back', 9.5]]);
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it('restores ray, camera, clip range, layers and NDC even on an exception, and blocks only screen picks', () => {
    const { manager, register } = world();
    const node = withComponent(group('Part'), SELECT);
    register(node);
    const caster = manager['raycaster'], ndc = manager['pointer'];
    caster.set(new Vector3(8, 7, 6), new Vector3(0, 1, 0));
    caster.camera = new PerspectiveCamera();
    caster.near = 2;
    caster.far = 40;
    caster.layers.set(4);
    ndc.set(0.7, -0.5);
    const before = caster.ray.clone(), camera = caster.camera;
    let fail = false;
    manager.setBackend({
      raycast(rc, out) {
        expect(rc.ray.origin).toEqual(ray.origin);
        expect(rc.ray.direction.distanceTo(ray.direction)).toBeLessThan(1e-8);
        rc.near = 0;
        rc.far = 1;
        rc.layers.enableAll();
        if (fail) throw new Error('backend failure');
        out.push(hit(node, 10));
      },
      resolveHit: () => node,
      resolvePath: () => null,
    });
    const restored = () => {
      expect(caster.ray).toEqual(before);
      expect(caster.camera).toBe(camera);
      expect([caster.near, caster.far, caster.layers.mask]).toEqual([2, 40, 16]);
      expect(ndc.toArray()).toEqual([0.7, -0.5]);
      expect(manager.hoverSampleSequence).toBe(0);
    };
    const out: PickCandidate[] = [];
    expect(manager.pickAll(pointer, out)).toHaveLength(1);
    restored();
    manager.pickBlocked = () => true;
    expect(manager.pickAll(pointer, out)).toHaveLength(0);
    const direction = new Vector3(0, 0, -4);
    expect(manager.pickAll({ ...ray, direction }, out)).toHaveLength(1);
    expect(direction.z).toBe(-4);
    restored();
    manager.pickBlocked = null;
    fail = true;
    expect(() => manager.pickAll(pointer, out)).toThrow('backend failure');
    restored();
  });
});
