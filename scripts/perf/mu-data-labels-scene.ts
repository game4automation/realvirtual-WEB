// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Browser fixture through the real load/prepare/bake path, for render + tick NFR.
 * Start Vite, then in its browser console (replaces the current model):
 *   const perf = await import('/scripts/perf/mu-data-labels-scene.ts');
 *   const scene = await perf.install(window.viewer, { data: true, labels: true });
 *   scene.setLabels(false); // paired reference: identical MUs and data
 *   scene.setLabels(true);
 *   scene.dispose(); // before reinstalling or returning to another model
 * For the no-MUData reference, reinstall with { data: false, labels: false }.
 * Run that reference FIRST in a fresh page to measure without feature activation.
 * Measure web_status detail=render for 60 s, three runs per configuration on an
 * idle host. Record p95 frame/tick and the reference, not just the delta.
 * Use Play in continuous mode and confirm that all 500 MUs move before recording.
 * Keep camera/render settings fixed; do not reset between the paired samples.
 * Required deltas: frame <= 0.5 ms, fixed tick <= 0.1 ms. This fixture makes no
 * performance assertion. Labels are capped at 64 while all 500 MUs carry data.
 * scene.dispose() removes only fixture hooks; loading the next fixture unloads
 * its model through the viewer. Timed loops allocate no per-MU scratch objects.
 */
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Vector3 } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { AABB } from '../../src/core/engine/rv-aabb';
import { RVTransportSurface } from '../../src/core/engine/rv-transport-surface';
import { getMUDataLabelsVisible, setMUDataLabelsVisible } from '../../src/core/hmi/visual-settings-store';

export const MU_DATA_PERF_COUNT = 500;

export async function install(viewer: RVViewer, { data = true, labels = true } = {}) {
  if (viewer.simulationKernel?.mode === 'des') throw new Error('Switch to continuous simulation before installing this fixture');
  const oldLabels = getMUDataLabelsVisible();
  const root = new Group(); root.name = 'MUDataPerformance';
  const geometry = new BoxGeometry(.1, .1, .1);
  const material = new MeshStandardMaterial({ color: '#68a8d8' });
  for (let lane = 0; lane < 10; lane++) {
    for (let item = 0; item < 50; item++) {
      const index = lane * 50 + item;
      const node = new Object3D(); node.name = `Part_${index}`;
      node.position.set(-4.5 + item * .18, .1, -1.8 + lane * .4);
      node.userData.realvirtual = {
        MU: {},
        colliders: [{ type: 'BoxCollider', enabled: true, isTrigger: false,
          center: { x: 0, y: .05, z: 0 }, size: { x: .1, y: .1, z: .1 } }],
        ...(data ? { MUData: { Fields: [
          { Name: 'Code', Type: 'Text', Default: `SN-${index}`, ShowOnLabel: true },
          { Name: 'Variant', Type: 'Int', Default: index % 4, ShowOnLabel: true },
          { Name: 'Accepted', Type: 'Bool', Default: true, ShowOnLabel: true },
        ] } } : {}),
      };
      const mesh = new Mesh(geometry, material); mesh.position.y = .05; node.add(mesh); root.add(node);
    }
  }
  let bytes: ArrayBuffer;
  try { bytes = await objectToGlb(root); }
  finally { geometry.dispose(); material.dispose(); }
  setMUDataLabelsVisible(labels);
  await viewer.loadModel('mu-data-labels-perf.glb', { data: bytes });
  const manager = viewer.transportManager;
  if (!manager) throw new Error('Fixture requires the continuous transport manager');
  manager.settleEnabled = false; manager.spawnVanishEffects = false;
  manager.vanishMUsAtEndOfLine = false;
  manager.activatePreplaced();
  if (manager.mus.length !== MU_DATA_PERF_COUNT) throw new Error(`Expected 500 MUs, got ${manager.mus.length}`);
  // Same deterministic transport setup as transport-step-scene.ts. Synthetic
  // fixture surfaces are instrumentation and never authored model behaviour.
  const surfaceNodes: Object3D[] = [];
  const surfaces: RVTransportSurface[] = [];
  for (let lane = 0; lane < 10; lane++) {
    const node = new Object3D(); node.position.set(0, .05, -1.8 + lane * .4);
    viewer.scene.add(node); surfaceNodes.push(node);
    const surface = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(6, .05, .15)));
    surface.TransportDirection.set(1, 0, 0); surface.initTransport();
    surface.drive = { currentSpeed: 100 } as never;
    manager.surfaces.push(surface); surfaces.push(surface);
  }
  viewer.camera.position.set(0, 5, 8);
  viewer.controls.target.set(0, 0, 0); viewer.controls.update();
  viewer.markRenderDirty();
  // Keep long runs on the same lanes. Wrapping is harness work before rendering;
  // transport update itself is unchanged, just as in transport-step-scene.ts.
  const position = new Vector3();
  const offFrame = viewer.onBeforeFrame(() => {
    for (let i = 0; i < manager.mus.length; i++) {
      const mu = manager.mus[i];
      mu.getWorldPosition(position);
      if (position.x > 4.7) {
        position.x -= 9.4; mu.setPosition(position); manager.reindexMU(mu);
      }
    }
  });
  return {
    count: MU_DATA_PERF_COUNT,
    data,
    setLabels: setMUDataLabelsVisible,
    dispose(): void {
      offFrame();
      for (const surface of surfaces) {
        const index = manager.surfaces.indexOf(surface);
        if (index >= 0) manager.surfaces.splice(index, 1);
      }
      for (const node of surfaceNodes) node.removeFromParent();
      setMUDataLabelsVisible(oldLabels);
    },
  };
}
