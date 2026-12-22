// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, LineSegments, Mesh, MeshBasicMaterial, Scene, type Object3D } from 'three';
import '../src/core/engine/rv-scene-loader';
import { RVHighlightManager } from '../src/core/engine/rv-highlight-manager';
import { MODE_HIGHLIGHT_PROFILES } from '../src/core/engine/rv-highlight-profiles';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { HIGHLIGHT_OVERLAY_LAYER } from '../src/core/engine/rv-group-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureOverlayCommandRegistered } from '../src/core/hmi/overlay-command';
import {
  getOverlaySnapshot, resetOverlayProducers, showAllOverlays,
} from '../src/core/overlay-visibility-store';
import { bakeTree, group, uberMesh, withComponent } from './fixtures/bake-fixture';

function fakeOutlineManager() {
  const channels = { hover: [] as Object3D[], selection: [] as Object3D[] };
  return {
    available: true, hoverPass: null, channels,
    setStyle: vi.fn(), setHoverStyle: vi.fn(),
    setOutlined(roots: readonly Object3D[]) { channels.selection = [...roots]; },
    setHoverOutlined(roots: readonly Object3D[]) { channels.hover = [...roots]; },
    clearHover() { channels.hover = []; },
    clear() { channels.selection = []; },
  };
}

describe('additional Selection outline in overlay profiles', () => {
  const managers: RVHighlightManager[] = [];
  let commands: CommandRegistry;
  let baked: BakedAsset;
  const viewer = { markRenderDirty: vi.fn() };

  beforeAll(async () => {
    const uber = new RVUberMaterial(false);
    const root = group('Machine');
    root.add(uberMesh(uber, 'frame'));
    const sensor = withComponent(group('Sensor-1'), 'Sensor');
    sensor.add(uberMesh(uber, 'eye', [0, 0, -3]));
    root.add(sensor);
    baked = await bakeTree(root, { uber });
  });

  beforeEach(async () => {
    resetOverlayProducers();
    showAllOverlays();
    commands = new CommandRegistry();
    ensureOverlayCommandRegistered(commands);
    await commands.preload(['view.overlay']);
  });

  afterEach(() => {
    for (const hm of managers) hm.dispose();
    managers.length = 0;
    showAllOverlays();
  });

  async function visibility(category: string, visible: boolean) {
    const result = await commands.execute('view.overlay', { category, visible }, { viewer: viewer as never, origin: 'ui' });
    expect(result.ok).toBe(true);
  }

  function setup(mode = 'hmi') {
    const scene = new Scene();
    const root = new Group();
    const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    root.add(mesh); scene.add(root);
    const om = fakeOutlineManager();
    const hm = new RVHighlightManager(scene);
    managers.push(hm);
    hm.setOutlineManager(om as never);
    hm.setProfile(MODE_HIGHLIGHT_PROFILES[mode]);
    const fills = () => scene.children.filter(o => (o as Mesh).isMesh && o.userData._highlightOverlay
      && o.layers.isEnabled(HIGHLIGHT_OVERLAY_LAYER));
    const edges = () => scene.children.filter(o => (o as LineSegments).isLineSegments);
    return { scene, root, mesh, om, hm, fills, edges };
  }

  function setupBaked() {
    const fixture = setup();
    fixture.root.remove(fixture.mesh);
    const registry = new BakeRegistry();
    const inst = registry.instantiate(baked, fixture.root);
    fixture.scene.updateMatrixWorld(true);
    fixture.hm.setChunkSource(registry);
    const sensor = inst.logicNodes.find(n => n.name === 'Sensor-1')!;
    return { ...fixture, registry, inst, sensor };
  }

  it.each(['hmi', 'des'])('%s keeps hover/selection fill and crease edges beside the profile silhouettes', mode => {
    const { hm, om, root, mesh, fills, edges } = setup(mode);
    hm.highlight(root);
    hm.highlightSelection([root]);
    expect(om.channels.hover).toEqual([root]);
    expect(om.channels.selection).toEqual([root]);
    expect(om.setHoverStyle).toHaveBeenLastCalledWith(MODE_HIGHLIGHT_PROFILES[mode].hoverOutline);
    expect(om.setStyle).toHaveBeenLastCalledWith(MODE_HIGHLIGHT_PROFILES[mode].selectionOutline);
    expect(fills()).toHaveLength(2);
    expect(edges()).toHaveLength(2);
    for (const fill of fills()) expect((fill as Mesh).geometry).toBe(mesh.geometry);
  });

  it('reapplies the current hover and selection through view.overlay without another pick', async () => {
    const { hm, om, root, fills, edges } = setup();
    hm.highlight(root, true);
    hm.highlightSelection([root]);
    await visibility('selection-outline', false);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(2);
    expect(edges()).toHaveLength(2);
    await visibility('selection-outline', true);
    expect(om.channels.hover).toEqual([root]);
    expect(om.channels.selection).toEqual([root]);
    expect(fills()).toHaveLength(2);
    expect(edges()).toHaveLength(2);
    hm.clear(); hm.clearSelection();
    await visibility('selection-outline', false);
    await visibility('selection-outline', true);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
  });

  it('starts with the existing fill/edges visual when Selection outline is hidden', async () => {
    await visibility('selection-outline', false);
    const { hm, om, root, fills, edges } = setup();
    hm.highlight(root); hm.highlightSelection([root]);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(2);
    expect(edges()).toHaveLength(2);
  });

  it('uses pooled range proxies for baked nodes while preserving the chunk fills and pick data', async () => {
    const { hm, om, registry, inst, sensor, fills, edges, scene } = setupBaked();
    const target = registry.chunkTargetsOf(sensor)![0];
    const chunk = target.mesh;
    const index = chunk.geometry.index;
    const indices = Array.from(index!.array);
    const chunkMask = chunk.layers.mask;
    hm.highlight(sensor); hm.highlightSelection([sensor]);
    const proxies = [om.channels.hover[0], om.channels.selection[0]] as Mesh[];
    for (const proxy of proxies) {
      expect(proxy).not.toBe(chunk);
      expect(proxy.geometry).not.toBe(chunk.geometry);
      expect(proxy.geometry.getAttribute('position')).toBe(chunk.geometry.getAttribute('position'));
      expect(proxy.geometry.index).toBe(index);
      expect(proxy.geometry.drawRange).toEqual({ start: target.range!.indexStart, count: target.range!.indexCount });
      expect(proxy.matrixWorld.equals(chunk.matrixWorld)).toBe(true);
      expect(proxy.userData._highlightOverlay).toBe(true);
      const hits: unknown[] = [];
      proxy.raycast({} as never, hits as never);
      expect(hits).toEqual([]);
    }
    expect(fills()).toHaveLength(2);
    expect(edges()).toHaveLength(0);
    expect(hm.activeChunkProxies).toHaveLength(4);
    const pooled = [...hm.activeChunkProxies];
    expect(chunk.geometry.drawRange).toEqual({ start: 0, count: Infinity });
    expect(chunk.geometry.index).toBe(index);
    expect(Array.from(index!.array)).toEqual(indices);
    expect(chunk.layers.mask).toBe(chunkMask);
    expect(chunk.visible).toBe(true);
    await visibility('selection-outline', false);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(2);
    expect(hm.activeChunkProxies).toHaveLength(2);
    await visibility('selection-outline', true);
    for (const proxy of hm.activeChunkProxies) expect(pooled).toContain(proxy);
    registry.release(inst);
    expect(hm.activeChunkProxies).toHaveLength(0);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    await visibility('selection-outline', false);
    await visibility('selection-outline', true);
    expect(scene.children.some(o => o.name === '__hlChunkProxy')).toBe(false);
  });

  it('outlines whole baked roots through the existing whole-chunk path and keeps their fill', () => {
    const { hm, om, root, inst, fills } = setupBaked();
    hm.highlight(root); hm.highlightSelection([root]);
    expect(new Set(om.channels.hover)).toEqual(new Set(inst.chunks));
    expect(new Set(om.channels.selection)).toEqual(new Set(inst.chunks));
    expect(fills()).toHaveLength(2 * inst.chunks.length);
  });

  it('reapplies multi-root hover and retains per-call selection styles', async () => {
    const { hm, om, root, scene, fills } = setup();
    const second = new Group();
    second.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()));
    scene.add(second);
    const style = { ...MODE_HIGHLIGHT_PROFILES.hmi.selectionStyle, overlayColor: 0xff0000, overlayOpacity: 0.3 };
    hm.highlightMultiple([root, second]);
    hm.highlightSelection([root], { style });
    expect(om.channels.hover).toEqual([root, second]);
    await visibility('selection-outline', false);
    expect(om.channels.hover).toEqual([]);
    expect(fills()).toHaveLength(3);
    await visibility('selection-outline', true);
    expect(om.channels.hover).toEqual([root, second]);
    expect(om.channels.selection).toEqual([root]);
    const selectionFill = fills().find(o => o.name.endsWith('_sel_hlOverlay')) as Mesh;
    expect((selectionFill.material as MeshBasicMaterial).color.getHex()).toBe(0xff0000);
    expect((selectionFill.material as MeshBasicMaterial).opacity).toBe(0.3);
  });

  it('uses the plain root outline path above nested placements and keeps both kinds of fill', () => {
    const { hm, om, root, scene, fills } = setupBaked();
    const outer = new Group();
    outer.add(root, new Mesh(new BoxGeometry(), new MeshBasicMaterial()));
    scene.add(outer);
    hm.highlight(outer); hm.highlightSelection([outer]);
    expect(om.channels.hover).toEqual([outer]);
    expect(om.channels.selection).toEqual([outer]);
    // One whole-chunk fill plus one legacy mesh pair per channel.
    expect(fills()).toHaveLength(4);
  });

  it('hides both channels when Highlights is hidden, even if Selection outline remains visible', async () => {
    const { hm, om, root, fills, edges } = setup();
    hm.highlight(root); hm.highlightSelection([root]);
    await visibility('highlights', false);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(0);
    expect(edges()).toHaveLength(0);
    await visibility('selection-outline', false);
    await visibility('selection-outline', true);
    hm.highlight(root); hm.highlightSelection([root]);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
  });

  it('preserves the outline fallback for fully batched roots and unavailable OutlinePass', () => {
    const { hm, om, root, mesh, fills } = setup();
    // Existing outline capability detection: a fully batched source is renderer-masked.
    mesh.layers.mask = 0;
    hm.highlight(root); hm.highlightSelection([root]);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(2);
    om.available = false;
    mesh.layers.mask = 1;
    hm.highlight(root); hm.highlightSelection([root]);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(2);
  });

  it('keeps the editor fill-only and leaves planner silhouettes independent of the category', async () => {
    const { hm, om, root, fills, edges } = setup('editor');
    hm.highlight(root); hm.highlightSelection([root]);
    expect(om.channels.hover).toEqual([]);
    expect(om.channels.selection).toEqual([]);
    expect(fills()).toHaveLength(2);
    expect(edges()).toHaveLength(0);
    hm.clearAll(); hm.setProfile(MODE_HIGHLIGHT_PROFILES.planner);
    hm.highlight(root); hm.highlightSelection([root]);
    await visibility('selection-outline', false);
    expect(om.channels.hover).toEqual([root]);
    expect(om.channels.selection).toEqual([root]);
    expect(fills()).toHaveLength(0);
  });

  it('registers category presence by applicable profile and unregisters on dispose', () => {
    const present = () => getOverlaySnapshot().present.some(c => c.id === 'selection-outline');
    const { hm } = setup();
    expect(present()).toBe(true);
    hm.setProfile(MODE_HIGHLIGHT_PROFILES.planner);
    expect(present()).toBe(false);
    hm.setProfile(MODE_HIGHLIGHT_PROFILES.des);
    expect(present()).toBe(true);
    hm.setProfile(MODE_HIGHLIGHT_PROFILES.editor);
    expect(present()).toBe(false);
    hm.setProfile(MODE_HIGHLIGHT_PROFILES.hmi);
    expect(present()).toBe(true);
    hm.dispose(); managers.length = 0;
    expect(present()).toBe(false);
  });

  it('re-registers its presence after a model change zeroed every producer', () => {
    // clearModel calls resetOverlayProducers(); the manager outlives the model and the
    // model load re-announces it next to 'highlights' (rv-viewer-model-load.ts).
    const present = () => getOverlaySnapshot().present.some(c => c.id === 'selection-outline');
    const { hm } = setup();
    resetOverlayProducers();
    expect(present()).toBe(false);
    hm.resyncOverlayProducers();
    expect(present()).toBe(true);
    hm.resyncOverlayProducers(); // idempotent per load: one refcount, one unregister on dispose
    hm.dispose(); managers.length = 0;
    expect(present()).toBe(false);
  });
});
