// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Demo scene for MU data (plan-2328): six pre-placed MUs ride a belt through a
 * writer station (MUDataWriter, pattern SN-{counter}) and a reader station
 * (BarcodeReader, Variant, 0.5 s read time, 30 % no-read) with 3D labels.
 * Start Vite on the worktree port, open the app, then in the browser console:
 *   const demo = await import('/scripts/demo/mu-data-demo-scene.ts');
 *   const scene = await demo.install(window.viewer);   // continuous mode
 *   scene.dispose();
 * The belt is a synthetic transport surface like in the perf fixture; the reader
 * has no PLC signals bound (bind them in the inspector), its result is visible via
 * ReadCount/ReadOK once bound. Not a shipped model. */
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Vector3 } from 'three';
import type { RVViewer } from '../../src/core/rv-viewer';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { AABB } from '../../src/core/engine/rv-aabb';
import { RVTransportSurface } from '../../src/core/engine/rv-transport-surface';

const ref = (path: string, componentType: string) => ({ type: 'ComponentReference', path, componentType });

export async function install(viewer: RVViewer) {
  if (viewer.simulationKernel?.mode === 'des') throw new Error('Switch to continuous simulation first');
  const root = new Group(); root.name = 'MUDataDemo';
  const geometry = new BoxGeometry(.3, .3, .3);
  const material = new MeshStandardMaterial({ color: '#68a8d8' });
  for (let i = 0; i < 6; i++) {
    const node = new Object3D(); node.name = `Part_${i}`; node.position.set(-3.6 + i * 1.2, .2, 0);
    node.userData.realvirtual = {
      MU: {},
      colliders: [{ type: 'BoxCollider', enabled: true, isTrigger: false,
        center: { x: 0, y: .15, z: 0 }, size: { x: .3, y: .3, z: .3 } }],
      MUData: { Fields: [
        { Name: 'Barcode', Type: 'Text', Default: '', ShowOnLabel: true },
        { Name: 'Variant', Type: 'Int', Default: i % 3 + 1, ShowOnLabel: true },
      ] },
    };
    const mesh = new Mesh(geometry, material); mesh.position.y = .15; node.add(mesh); root.add(node);
  }
  const station = (name: string, x: number, extras: Record<string, unknown>) => {
    const node = new Object3D(); node.name = name; node.position.set(x, .25, 0);
    node.userData.realvirtual = { Sensor: { UseRaycast: false }, BoxCollider: {
      center: { x: 0, y: 0, z: 0 }, size: { x: .4, y: .5, z: .6 } }, ...extras };
    root.add(node);
  };
  station('WriterStation', -1.2, { MUDataWriter: { Sensor: ref('MUDataDemo/WriterStation', 'Sensor'),
    Field: 'Barcode', Source: 'Pattern', Pattern: 'SN-{counter}', CounterStart: 1, TriggerOnEnter: true } });
  station('ReaderStation', 1.2, { BarcodeReader: { Sensor: ref('MUDataDemo/ReaderStation', 'Sensor'),
    Field: 'Variant', ReadTime: 0.5, NoReadRate: 30, TriggerOnEnter: true } });
  let bytes: ArrayBuffer;
  try { bytes = await objectToGlb(root); } finally { geometry.dispose(); material.dispose(); }
  await viewer.loadModel('mu-data-demo.glb', { data: bytes });
  const manager = viewer.transportManager;
  if (!manager) throw new Error('Requires the continuous transport manager');
  manager.settleEnabled = false; manager.spawnVanishEffects = false; manager.vanishMUsAtEndOfLine = false;
  manager.activatePreplaced();
  const node = new Object3D(); node.position.set(0, .05, 0); viewer.scene.add(node);
  const surface = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(5, .05, .5)));
  surface.TransportDirection.set(1, 0, 0); surface.initTransport();
  surface.drive = { currentSpeed: 200 } as never;
  manager.surfaces.push(surface);
  viewer.camera.position.set(0, 2.5, 5); viewer.controls.target.set(0, .3, 0); viewer.controls.update();
  viewer.markRenderDirty();
  const position = new Vector3();
  const offFrame = viewer.onBeforeFrame(() => {
    for (let i = 0; i < manager.mus.length; i++) {
      const mu = manager.mus[i]; mu.getWorldPosition(position);
      if (position.x > 4.6) { position.x -= 8.6; mu.setPosition(position); manager.reindexMU(mu); }
    }
  });
  return { dispose(): void { offFrame(); const k = manager.surfaces.indexOf(surface); if (k >= 0) manager.surfaces.splice(k, 1); node.removeFromParent(); } };
}