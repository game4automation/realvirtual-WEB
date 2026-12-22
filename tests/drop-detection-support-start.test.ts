// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2022: support probes in baked scenes, with real front-face culling. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, DoubleSide, FrontSide, Mesh, MeshStandardMaterial,
  Object3D, PerspectiveCamera, Scene, Vector3,
} from 'three';
import '../src/core/engine/rv-scene-loader';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import type { DropDetectionConfig } from '../src/core/engine/rv-drop-detection';
import { RVDropManager } from '../src/core/engine/rv-drop-manager';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { RaycastManager, type SurfaceHit } from '../src/core/engine/rv-raycast-manager';
import { __resetDropAlertStore } from '../src/core/hmi/drop-alert-store';
import { bakeAndPlace, group, withComponent } from './fixtures/bake-fixture';

registerComponentSchema('TestDropPart', {}, { pick: 'select' });

const CONFIG: DropDetectionConfig = {
  Enabled: true,
  GraceTime: 0.1,
  SupportProbeDistance: 50,
  SupportMode: 'GeometryBelow',
  SupportRecheckInterval: 0.5,
  DeleteUnsupported: false,
  DeleteDelay: 1,
};
const DT = 1 / 60;
const HALF = new Vector3(0.02, 0.015, 0.02);
const BOTTOM = 0.123;
const DOWN = new Vector3(0, -1, 0);
const cleanup: Array<() => void> = [];

beforeEach(() => { __resetDropAlertStore(); });
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

/** Dimensions are metres; scene world space is Y up. */
function box(name: string, size: [number, number, number], pos: [number, number, number], doubleSide = false) {
  const mesh = new Mesh(new BoxGeometry(...size), new MeshStandardMaterial({
    side: doubleSide ? DoubleSide : FrontSide,
  }));
  mesh.name = name;
  mesh.position.set(...pos);
  return mesh;
}

function result(): SurfaceHit {
  return { point: new Vector3(), distance: 0, blocked: false, path: null };
}

async function makeWorld(supports: Object3D[], {
  doubleSide = false, half = HALF, meshes,
}: { doubleSide?: boolean; half?: Vector3; meshes?: Object3D[] } = {}) {
  const root = group('Asset');
  const part = withComponent(group('Part'), 'TestDropPart');
  part.position.y = BOTTOM + half.y;
  part.add(...(meshes ?? [box('PartMesh', [half.x * 2, half.y * 2, half.z * 2], [0, 0, 0], doubleSide)]));
  root.add(...supports, part);
  const scene = new Scene();
  const bakeRegistry = new BakeRegistry();
  // A moving part needs its own chunk under its placed node, as in production.
  const placed = await bakeAndPlace(root, bakeRegistry, { forceSplit: (n) => n === part });
  scene.add(placed.template);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  placed.template.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const canvas = document.createElement('canvas');
  document.body.appendChild(canvas);
  const camera = new PerspectiveCamera(40, 1, 0.001, 10);
  camera.position.set(0, 1, 1);
  camera.lookAt(0, BOTTOM, 0);
  camera.updateMatrixWorld(true);
  const rm = new RaycastManager(
    { domElement: canvas }, () => camera, scene, registry,
    { highlight() {}, highlightInstancedMU() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
    { emit() {} },
  );
  rm.addBackend(new PickBackend(bakeRegistry));
  cleanup.push(() => { rm.dispose(); bakeRegistry.releaseAll(); canvas.remove(); });
  const node = placed.node('Part');
  const mu = new RVMovingUnit(node, 'Source_A', half.clone());
  mu.wasCarried = true;
  mu.updateAABB();
  const mgr = new RVDropManager();
  mgr.setProbeHost(rm);
  mgr.setTransportHost({ surfaceVerticalReach: 0.1, gripTargets: [] });
  mgr.register(new Object3D(), CONFIG, { dropActive: null, dropCount: null, resetDrops: null });
  const run = (seconds = 1) => {
    for (let i = 0; i < Math.round(seconds / DT); i++) {
      mgr.beginTick();
      mgr.evaluate(mu, DT);
      mgr.endTick(DT);
    }
  };
  const reported = () => mgr.activeDrops.map((d) => d.muKey);
  return { rm, mu, node, registry, run, reported };
}

describe('DropDetection — support probe start in a baked scene (plan-2022)', () => {
  it('a part seated flush in a fixture pocket is supported', async () => {
    const w = await makeWorld([
      box('Base', [0.4, 0.01, 0.4], [0, 0.036, 0]), // top 0.041
      box('Seat', [0.08, 0.0032, 0.08], [0, 0.1214, 0]), // 0.1198..0.123
      box('LeftWall', [0.01, 0.0212, 0.08], [-0.035, 0.1304, 0]),
      box('RightWall', [0.01, 0.0212, 0.08], [0.035, 0.1304, 0]),
      box('FrontWall', [0.06, 0.0212, 0.01], [0, 0.1304, 0.035]),
      box('BackWall', [0.06, 0.0212, 0.01], [0, 0.1304, -0.035]), // walls top 0.141
    ]);
    const out = result();
    // The old origin is inside the FrontSide seat: its underside is culled,
    // so the first hit is the distant base. This geometry fails the old code.
    const oldOrigin = new Vector3(0, BOTTOM - 0.001, 0);
    expect(w.rm.raycastSurfaceAlong(oldOrigin, DOWN, out)).toBe(true);
    expect(out.point.y).toBeCloseTo(0.041, 6);
    expect(out.distance).toBeCloseTo(0.081, 6);
    expect(out.distance).toBeGreaterThan(CONFIG.SupportProbeDistance / 1000);
    // The part is pickable even though FrontSide culls its bottom from inside.
    expect(w.rm.raycastSurfaceAlong(new Vector3(0, 0.2, 0), DOWN, out)).toBe(true);
    expect(out.blocked).toBe(false);
    expect(out.path).toBe(w.registry.getPathForNode(w.node));
    w.run();
    expect(w.reported()).toEqual([]);
    expect(w.mu.supported).toBe(true);
  });

  it('a cup-shaped part seated over a locating boss is supported', async () => {
    const w = await makeWorld([
      box('Base', [0.4, 0.01, 0.4], [0, 0.036, 0]), // top 0.041
      // Seat ledge (top 0.123) as a ring around the boss: one solid, no face under it.
      box('SeatLeft', [0.03, 0.0032, 0.08], [-0.025, 0.1214, 0]),
      box('SeatRight', [0.03, 0.0032, 0.08], [0.025, 0.1214, 0]),
      box('SeatFront', [0.02, 0.0032, 0.03], [0, 0.1214, 0.025]),
      box('SeatBack', [0.02, 0.0032, 0.03], [0, 0.1214, -0.025]),
      box('Boss', [0.02, 0.0212, 0.02], [0, 0.1304, 0]), // 0.1198..0.141
    ], {
      half: new Vector3(0.02, 0.0095, 0.02), // world AABB 0.123..0.142
      meshes: [
        // FrontSide cup, open below; meshes are relative to centre y=0.1325.
        box('CupLeft', [0.002, 0.019, 0.04], [-0.019, 0, 0]),
        box('CupRight', [0.002, 0.019, 0.04], [0.019, 0, 0]),
        box('CupFront', [0.036, 0.019, 0.002], [0, 0, 0.019]),
        box('CupBack', [0.036, 0.019, 0.002], [0, 0, -0.019]),
        box('CupTop', [0.04, 0.001, 0.04], [0, 0.009, 0]),
      ],
    });
    const out = result();
    expect(w.mu.aabb.min.y).toBeCloseTo(0.123, 6);
    expect(w.mu.aabb.max.y).toBeCloseTo(0.142, 6);
    expect(w.mu.aabb.center.y).toBeCloseTo(0.1325, 6);
    // The centre is inside the boss. Downward rays miss its culled underside
    // and the seat's underside; the hollow cup has no bottom at the centre.
    expect(w.rm.raycastSurfaceAlong(w.mu.aabb.center, DOWN, out)).toBe(true);
    expect(out.point.y).toBeCloseTo(0.041, 6);
    expect(out.distance).toBeCloseTo(0.0915, 6);
    expect(out.distance - (w.mu.aabb.center.y - w.mu.aabb.min.y))
      .toBeGreaterThan(CONFIG.SupportProbeDistance / 1000);
    w.run();
    expect(w.reported()).toEqual([]);
    expect(w.mu.supported).toBe(true);
  });

  it('a part resting on a flat surface is supported', async () => {
    const w = await makeWorld([
      box('Plate', [0.4, 0.01, 0.4], [0, BOTTOM - 0.005, 0]),
    ]);
    w.run();
    expect(w.reported()).toEqual([]);
    expect(w.mu.supported).toBe(true);
  });

  it('a part hanging above a gap is reported', async () => {
    const w = await makeWorld([
      // The 0.12 m gap is wider than the 0.04 m part.
      box('LeftPlate', [0.1, 0.01, 0.4], [-0.11, BOTTOM - 0.005, 0]),
      box('RightPlate', [0.1, 0.01, 0.4], [0.11, BOTTOM - 0.005, 0]),
      box('Floor', [0.4, 0.01, 0.4], [0, BOTTOM - 0.2 - 0.005, 0]),
    ]);
    w.run();
    expect(w.reported()).toEqual([`mu:${w.mu.id}`]);
  });

  it("the part's own meshes are ignored", async () => {
    const w = await makeWorld([], { doubleSide: true });
    const out = result();
    // Without a skip, a ray from the AABB top hits the part's own mesh.
    const top = new Vector3(w.mu.aabb.center.x, w.mu.aabb.max.y, w.mu.aabb.center.z);
    expect(w.rm.raycastSurfaceAlong(top, DOWN, out)).toBe(true);
    expect(out.blocked).toBe(false);
    expect(out.path).toBe(w.registry.getPathForNode(w.node));
    expect(out.point.y).toBeCloseTo(w.mu.aabb.max.y, 6);
    expect(out.distance).toBeCloseTo(0, 6);
    w.run();
    expect(w.reported()).toEqual([`mu:${w.mu.id}`]);
  });
});
