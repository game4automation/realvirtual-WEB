// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Plan 2797. Pin the largest baked PickMetrics fixture by triangle count
// (rv-raycast-surface.test.ts, R2-7). Its single static chunk is at identity.
import { expect, it } from 'vitest';
import { Mesh, PerspectiveCamera, Raycaster, Scene, SphereGeometry, Vector2, Vector3 } from 'three';
import '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { raycastEnumerate } from '../src/core/engine/rv-pick-structure';
import { RaycastManager, type PickCandidate } from '../src/core/engine/rv-raycast-manager';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { bakeAndPlace, group, uberBakeGeometry, withComponent } from './fixtures/bake-fixture';
import { sampleAllocations } from './helpers/heap-sampling';

registerComponentSchema('TestPickBudget', {}, { pick: 'select' });

function sampleRays(camera: PerspectiveCamera) {
  const caster = new Raycaster();
  const rays = [];
  for (let y = 0; y < 15; y++) {
    for (let x = 0; x < 30; x++) {
      caster.setFromCamera(new Vector2((x + 0.5) / 15 - 1, (y + 0.5) / 7.5 - 1), camera);
      rays.push(caster.ray.clone());
    }
  }
  // Along X through the five spheres of the middle row, including blockers.
  for (let i = 0; i < 50; i++) {
    caster.set(new Vector3(-10, (i - 24.5) / 100, 0.05), new Vector3(1, 0, 0));
    rays.push(caster.ray.clone());
  }
  return rays;
}

function measure(run: (i: number) => void): number {
  for (let i = 0; i < 20; i++) run(i * 25);
  const samples = new Float64Array(500);
  for (let i = 0; i < samples.length; i++) {
    const start = performance.now();
    run(i);
    samples[i] = performance.now() - start;
  }
  return samples.sort()[474];
}

it('bounds full pickAll and ordinary hover on the baked 5 × 5 sphere array', async () => {
  const uber = new RVUberMaterial(false);
  const root = group('Asset');
  for (let i = 0; i < 25; i++) {
    const part = group(`S${i}`);
    if (i % 2 === 0) withComponent(part, 'TestPickBudget');
    const mesh = new Mesh(uberBakeGeometry(new SphereGeometry(0.4, 24, 12)), uber);
    mesh.userData._rvUberBaked = true;
    mesh.position.set(i % 5 - 2, Math.floor(i / 5) - 2, 0);
    part.add(mesh);
    root.add(part);
  }
  const bake = new BakeRegistry();
  const placed = await bakeAndPlace(root, bake, { uber, survives: node => /^S\d+$/.test(node.name) });
  const scene = new Scene();
  scene.add(placed.template);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  placed.template.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const camera = new PerspectiveCamera(40, 1, 0.01, 1000);
  camera.position.z = 10;
  camera.updateMatrixWorld(true);
  const manager = new RaycastManager(
    { domElement: document.createElement('canvas') }, () => camera, scene, registry,
    { highlight() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
    { emit() {} },
  );
  try {
    const backend = new PickBackend(bake);
    manager.addBackend(backend);
    manager.enableHoverType('TestPickBudget', true);
    expect(placed.baked.chunks).toHaveLength(1);
    const { geometry, pick } = placed.baked.chunks[0];
    expect(pick.triangleCount).toBe(13_200);
    const position = geometry.getAttribute('position').array as Float32Array;
    const index = geometry.getIndex()!.array as Uint32Array;
    const rays = sampleRays(camera);
    const enumerate = (i: number) => {
      const { origin: o, direction: d } = rays[i];
      return raycastEnumerate(pick, position, index, o.x, o.y, o.z, d.x, d.y, d.z);
    };
    expect(enumerate(475).filter(hit => hit.owner >= 0)).toHaveLength(3);
    const traversalP95 = measure(enumerate);
    const out: PickCandidate[] = [];
    const pickAll = (i: number) => manager.pickAll(rays[i], out);
    pickAll(475);
    expect(out.map(c => c.name)).toEqual(['S10', 'S12', 'S14']);
    // This fixture has a single backend and no aux targets. Time its exit
    // inside each call, so resolution includes gates, dedup and final sorting.
    const collect = backend.collectAll.bind(backend);
    let collected = 0;
    backend.collectAll = (caster, hits) => {
      collect(caster, hits);
      collected = performance.now();
    };
    const collection = new Float64Array(rays.length);
    const resolution = new Float64Array(rays.length);
    const pickAllP95 = measure(i => {
      const start = performance.now();
      pickAll(i);
      collection[i] = collected - start;
      resolution[i] = performance.now() - collected;
    });
    backend.collectAll = collect;
    const hoverP95 = measure(i => manager.updateFromXRController(rays[i].origin, rays[i].direction));
    const allocations = await sampleAllocations(() => {
      for (let i = 0; i < rays.length; i++) enumerate(i);
    });
    const fullAllocations = await sampleAllocations(() => {
      for (let i = 0; i < rays.length; i++) pickAll(i);
    });
    console.info('[plan-2797] 500 rays, p95 ms', {
      traversalP95, collectionP95: collection.sort()[474], resolutionP95: resolution.sort()[474],
      pickAllP95, hoverP95,
      traversalBytesPerRay: allocations ? allocations.totalBytes / rays.length : 'CDP unavailable',
      pickAllBytesPerRay: fullAllocations ? fullAllocations.totalBytes / rays.length : 'CDP unavailable',
    });
    expect(traversalP95).toBeLessThanOrEqual(16);
    expect(pickAllP95).toBeLessThanOrEqual(16);
    expect(hoverP95).toBeLessThanOrEqual(1);
  } finally {
    manager.dispose();
    placed.baked.retired = true;
    bake.release(placed.instance);
    uber.dispose();
  }
});
