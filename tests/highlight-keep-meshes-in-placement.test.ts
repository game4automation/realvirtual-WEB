// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Guard: hovering or selecting a group INSIDE a baked placement highlights its
 * keep meshes too, not only its chunks (bake-picking 9, 15, 18).
 *
 * After the bake a group's subtree is two kinds of geometry: merged triangles
 * in chunks (reached through `chunkTargetsOf`) and keep meshes the bake left as
 * real meshes — lamps, pipes, tanks, MU/Source templates, energy chains,
 * textured belts, skinned / instance-colour meshes. The chunk strategies used
 * to draw only the chunk targets, so selecting a plant root lit up its frames
 * but none of its tanks and pipes (and a picker's MU bars stayed dark).
 *
 * Now `chunk-overlay` adds the keep meshes as overlay pairs and `chunk-outline`
 * adds them as outline roots — never by touching a chunk (18). A keep mesh
 * under a CHILD drive counts like the child mover's chunk (which the targets
 * include whole); a hidden keep mesh (9) and the runtime sensor ray are no
 * sources.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Scene, Mesh, LineSegments, MeshBasicMaterial } from 'three';
import type { Material, Object3D } from 'three';
import '../src/core/engine/rv-scene-loader';
import { RVHighlightManager } from '../src/core/engine/rv-highlight-manager';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { BakeRegistry, type PlacementInstance } from '../src/core/engine/rv-bake-registry';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { MODE_HIGHLIGHT_PROFILES } from '../src/core/engine/rv-highlight-profiles';
import { bakeAndPlace, group, uberMesh, withComponent } from './fixtures/bake-fixture';

/** Records what each OutlinePass channel was handed. */
function fakeOutlineManager() {
  const channels = { selection: [] as Object3D[], hover: [] as Object3D[], flash: [] as Object3D[] };
  return {
    channels,
    available: true,
    hoverPass: null,
    setStyle() {}, setHoverStyle() {}, setFlashStyle() {},
    setOutlined(o: readonly Object3D[]) { channels.selection = [...o]; },
    setHoverOutlined(o: readonly Object3D[]) { channels.hover = [...o]; },
    setFlashOutlined(o: readonly Object3D[]) { channels.flash = [...o]; },
    clearHover() { channels.hover = []; },
    clearFlash() { channels.flash = []; },
    clear() { channels.selection = []; },
  };
}

interface Pair { source: Object3D }
const pairsOf = (hm: RVHighlightManager, channel: 'hoverPairs' | 'selectionPairs'): Pair[] =>
  (hm as unknown as Record<string, Pair[]>)[channel];
const lastStrategyOf = (hm: RVHighlightManager): string =>
  (hm as unknown as { _lastStrategy: string })._lastStrategy;

/**
 * Plant
 *  ├─ frame                         merge
 *  └─ Assembly (plain group)
 *      ├─ plate                     merge
 *      ├─ Tank-1                    keep (Tank)
 *      ├─ Pipe-1, Pipe-2            keep (Pipe; Pipe-2 is hidden after the bake)
 *      ├─ Sensor-1 (Sensor)
 *      │   ├─ eye                   merge
 *      │   └─ Sensor-1_sensorRay    runtime ray tube, added after the bake like rv-sensor.ts does
 *      └─ Drive-B (Drive)           mover chunk
 *          ├─ arm                   mover chunk
 *          └─ Lamp-1                keep (lamp)
 */
function makePlant(uber: RVUberMaterial): Object3D {
  const plant = group('Plant');
  plant.add(uberMesh(uber, 'frame'));
  const assembly = group('Assembly');
  assembly.add(uberMesh(uber, 'plate', [0, 2, 0]));
  const tank = uberMesh(uber, 'Tank-1', [2, 0, 0]);
  tank.userData._rvType = 'Tank';
  assembly.add(tank);
  for (const [name, x] of [['Pipe-1', 3], ['Pipe-2', 4]] as const) {
    const pipe = uberMesh(uber, name, [x, 0, 0]);
    pipe.userData._rvType = 'Pipe';
    assembly.add(pipe);
  }
  const sensor = withComponent(group('Sensor-1'), 'Sensor');
  sensor.add(uberMesh(uber, 'eye', [0, 0, -3]));
  assembly.add(sensor);
  const drive = withComponent(group('Drive-B'), 'Drive');
  drive.add(uberMesh(uber, 'arm', [0, 0, 3]));
  const lamp = uberMesh(uber, 'Lamp-1', [0, 1, 3]);
  lamp.userData._rvLampMesh = true;
  drive.add(lamp);
  assembly.add(drive);
  plant.add(assembly);
  return plant;
}

describe('keep meshes beside the chunks of a group inside a placement', () => {
  let uber: RVUberMaterial;
  let registry: BakeRegistry;
  let baked: BakedAsset;
  let instance: PlacementInstance;
  let scene: Scene;
  let assembly: Object3D;
  let keep: (name: string) => Mesh;
  let sensor: Object3D;
  let ray: Mesh;

  beforeEach(async () => {
    uber = new RVUberMaterial(false);
    registry = new BakeRegistry();
    scene = new Scene();
    const placed = await bakeAndPlace(makePlant(uber), registry, { uber });
    baked = placed.baked;
    instance = placed.instance;
    scene.add(placed.template);
    assembly = placed.node('Assembly');
    keep = (name) => {
      const mesh = instance.keep.find((m) => m.name === name);
      if (!mesh) throw new Error(`${name} is not a keep mesh of the bake`);
      return mesh;
    };
    // bake-picking 9: hidden through `.visible`, nothing else.
    keep('Pipe-2').visible = false;
    // The Sensor builds its ray tube at init, after the bake (rv-sensor.ts).
    sensor = placed.node('Sensor-1');
    ray = new Mesh(keep('Tank-1').geometry, new MeshBasicMaterial());
    ray.name = 'Sensor-1_sensorRay';
    ray.userData._rvRuntimeVisual = true;
    sensor.add(ray);
    scene.updateMatrixWorld(true);
  });

  afterEach(() => {
    registry.release(instance);
    baked.dispose();
    uber.dispose();
  });

  function highlighter(profile: 'hmi' | 'planner') {
    const om = fakeOutlineManager();
    const hm = new RVHighlightManager(scene);
    hm.setOutlineManager(om as never);
    hm.setChunkSource(registry);
    hm.setProfile(MODE_HIGHLIGHT_PROFILES[profile]);
    return { hm, om };
  }

  /** The keep meshes a highlight of Assembly must reach, and those it must not. */
  function expected() {
    return {
      shown: new Set<Object3D>([keep('Tank-1'), keep('Pipe-1'), keep('Lamp-1')]),
      notShown: [keep('Pipe-2'), ray],
    };
  }

  /** Snapshot of everything a highlight must never touch on a chunk (18). */
  function chunkState() {
    return instance.chunks.map((c) => ({
      mesh: c, material: c.material as Material, range: { ...c.geometry.drawRange },
      index: c.geometry.index, layers: c.layers.mask, visible: c.visible,
    }));
  }
  function expectChunksUntouched(before: ReturnType<typeof chunkState>) {
    for (const s of before) {
      expect(s.mesh.material).toBe(s.material);
      expect(s.mesh.geometry.drawRange).toEqual(s.range);
      expect(s.mesh.geometry.index).toBe(s.index);
      expect(s.mesh.layers.mask).toBe(s.layers);
      expect(s.mesh.visible).toBe(s.visible);
    }
  }

  it('the fixture: Assembly resolves to chunk targets AND owns keep meshes', () => {
    const targets = registry.chunkTargetsOf(assembly)!;
    expect(targets.length).toBeGreaterThan(0);
    // The child mover's chunk is a whole target of the group.
    expect(targets.some((t) => t.range === null)).toBe(true);
    expect(registry.placementOf(assembly)).not.toBeNull();
    for (const name of ['Tank-1', 'Pipe-1', 'Pipe-2', 'Lamp-1']) keep(name);
  });

  it('overlay profile, hover: chunk proxies plus one pair per shown keep mesh', () => {
    const { hm } = highlighter('hmi');
    const before = chunkState();
    hm.highlight(assembly, true);
    expect(lastStrategyOf(hm)).toBe('chunk-overlay');
    expect(hm.activeChunkProxies.length).toBeGreaterThanOrEqual(registry.chunkTargetsOf(assembly)!.length);
    const { shown, notShown } = expected();
    const sources = new Set(pairsOf(hm, 'hoverPairs').map((p) => p.source));
    expect(sources).toEqual(shown);
    for (const m of notShown) expect(sources.has(m)).toBe(false);
    expectChunksUntouched(before);
  });

  it('overlay profile, selection: the same keep meshes as selection pairs', () => {
    const { hm } = highlighter('hmi');
    const before = chunkState();
    hm.highlightSelection([assembly]);
    const { shown } = expected();
    expect(new Set(pairsOf(hm, 'selectionPairs').map((p) => p.source))).toEqual(shown);
    expect(hm.activeChunkProxies.length).toBeGreaterThanOrEqual(registry.chunkTargetsOf(assembly)!.length);
    expect(hm.isSelectionActive).toBe(true);
    expectChunksUntouched(before);
  });

  it('overlay profile, multi-root hover keeps them as well', () => {
    const { hm } = highlighter('hmi');
    hm.highlightMultiple([assembly]);
    expect(new Set(pairsOf(hm, 'hoverPairs').map((p) => p.source))).toEqual(expected().shown);
  });

  it('a keep mesh hidden after the build leaves the highlight on the next frame (9)', () => {
    const { hm } = highlighter('hmi');
    hm.highlightSelection([assembly]);
    const tankPair = pairsOf(hm, 'selectionPairs').find((p) => p.source === keep('Tank-1')) as unknown as { fill: Mesh };
    expect(tankPair.fill.visible).toBe(true);
    keep('Tank-1').visible = false;
    hm.update();
    expect(tankPair.fill.visible).toBe(false);
  });

  it('outline profile (planner), hover and selection: keep meshes join as outline roots, no pairs', () => {
    const { hm, om } = highlighter('planner');
    const before = chunkState();
    const { shown, notShown } = expected();

    hm.highlight(assembly);
    expect(lastStrategyOf(hm)).toBe('outline');
    for (const m of shown) expect(om.channels.hover).toContain(m);
    for (const m of notShown) expect(om.channels.hover).not.toContain(m);
    // The chunk part is unchanged: one outline object per chunk target.
    const targets = registry.chunkTargetsOf(assembly)!;
    expect(om.channels.hover).toHaveLength(targets.length + shown.size);

    hm.highlightSelection([assembly]);
    for (const m of shown) expect(om.channels.selection).toContain(m);
    for (const m of notShown) expect(om.channels.selection).not.toContain(m);
    expect(om.channels.selection).toHaveLength(targets.length + shown.size);

    expect(pairsOf(hm, 'hoverPairs')).toHaveLength(0);
    expect(pairsOf(hm, 'selectionPairs')).toHaveLength(0);
    let lines = 0;
    scene.traverse((o) => { if ((o as LineSegments).isLineSegments) lines++; });
    expect(lines).toBe(0);
    expectChunksUntouched(before);
  });

  it('a group without keep meshes is unchanged: chunk proxies only', () => {
    const { hm } = highlighter('hmi');
    hm.highlight(sensor);
    expect(lastStrategyOf(hm)).toBe('chunk-overlay');
    // Its only keep mesh is the runtime ray tube, which is no source.
    expect(pairsOf(hm, 'hoverPairs')).toHaveLength(0);
  });
});
