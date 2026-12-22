// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Scene } from 'three';
import type { Object3D } from 'three';
import '../src/core/engine/rv-scene-loader';
import { RVFaultIndication } from '../src/core/engine/rv-fault-indication';
import {
  ALARM_OUTLINE_COLOR, ALARM_OUTLINE_PULSE_S, RVHighlightManager,
} from '../src/core/engine/rv-highlight-manager';
import { ErrorStore } from '../src/core/engine/rv-error-store';
import {
  BakeRegistry, type ChunkHighlightSource, type ChunkHighlightTarget, type PlacementInstance,
} from '../src/core/engine/rv-bake-registry';
import type { OutlineStyle, RVOutlineManager } from '../src/core/engine/rv-outline-manager';
import { clearAllStatusOutlines, statusOutlineClaimOwners } from '../src/core/engine/rv-status-outline';
import { MODE_HIGHLIGHT_PROFILES } from '../src/core/engine/rv-highlight-profiles';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { EventEmitter } from '../src/core/rv-events';
import { isOverlayVisible, setOverlayVisible } from '../src/core/overlay-visibility-store';
import { bakeAndPlace, group, uberMesh, withComponent } from './fixtures/bake-fixture';

function fakeOutlineManager() {
  return {
    available: true,
    hoverPass: null,
    statusOutlined: [] as Object3D[],
    statusStyle: {} as Partial<OutlineStyle>,
    setStyle() {}, setHoverStyle() {}, setOutlined() {}, clear() {},
    clearHover() {}, clearFlash() {},
    setStatusStyle(style: Partial<OutlineStyle>) { this.statusStyle = style; },
    setStatusOutlined(objects: readonly Object3D[]) { this.statusOutlined = [...objects]; },
    clearStatus() { this.statusOutlined = []; },
  };
}

function renderedRoot(scene: Scene, name: string): Group {
  const root = group(name);
  root.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial({ color: 0x123456 })));
  scene.add(root);
  return root;
}

describe('standard failure indication (plan-2313)', () => {
  let scene: Scene;
  let outline: ReturnType<typeof fakeOutlineManager>;
  let highlighter: RVHighlightManager;
  let errors: ErrorStore;
  let faults: RVFaultIndication;
  let highlightsWereVisible: boolean;

  const host = () => ({ scene, outlineManager: outline as unknown as RVOutlineManager });

  beforeEach(() => {
    scene = new Scene();
    outline = fakeOutlineManager();
    clearAllStatusOutlines(host());
    highlightsWereVisible = isOverlayVisible('highlights');
    setOverlayVisible('highlights', true);
    highlighter = new RVHighlightManager(scene);
    highlighter.setOutlineManager(outline as unknown as RVOutlineManager);
    errors = new ErrorStore();
    faults = new RVFaultIndication(highlighter, errors);
  });

  afterEach(() => {
    faults.clearAll();
    highlighter.dispose();
    clearAllStatusOutlines(host());
    setOverlayVisible('highlights', highlightsWereVisible);
    vi.restoreAllMocks();
  });

  it('shows one whole-element red pulsing silhouette and a card keyed by node path', () => {
    const node = renderedRoot(scene, 'AGV');
    faults.set('Plant/AGV', node, node.name);

    expect(statusOutlineClaimOwners()).toContain('alarm-outline');
    expect(highlighter.alarmOutlineRoots).toEqual([node]);
    expect(outline.statusOutlined).toEqual([node]);
    expect(outline.statusStyle.visibleEdgeColor).toBe(ALARM_OUTLINE_COLOR);
    expect(outline.statusStyle.pulsePeriod).toBe(ALARM_OUTLINE_PULSE_S);
    expect(errors.getActive()).toEqual([expect.objectContaining({
      path: 'Plant/AGV', text: 'AGV: Failure', active: true,
    })]);
    expect(faults.has('Plant/AGV')).toBe(true);
    expect(faults.size).toBe(1);
    expect([...faults.keys()]).toEqual(['Plant/AGV']);
  });

  it('keeps two faults together, clears one independently, then removes the last claim and cards', () => {
    const a = renderedRoot(scene, 'AGV-A');
    const b = renderedRoot(scene, 'AGV-B');
    faults.set('Plant/A', a, a.name);
    faults.set('Plant/B', b, b.name);
    expect(highlighter.alarmOutlineRoots).toEqual([a, b]);
    expect(outline.statusOutlined).toEqual([a, b]);
    expect(errors.getCount()).toBe(2);

    faults.clear('Plant/A');
    expect(faults.has('Plant/A')).toBe(false);
    expect(highlighter.alarmOutlineRoots).toEqual([b]);
    expect(outline.statusOutlined).toEqual([b]);
    expect(errors.getActive().map(card => card.path)).toEqual(['Plant/B']);

    faults.clearAll();
    expect(faults.size).toBe(0);
    expect([...faults.keys()]).toEqual([]);
    expect(highlighter.alarmOutlineRoots).toEqual([]);
    expect(outline.statusOutlined).toEqual([]);
    expect(statusOutlineClaimOwners()).not.toContain('alarm-outline');
    expect(errors.getCount()).toBe(0);
  });

  it('ignores identical reports and unknown clears without re-pushing the outline or cards', () => {
    const node = renderedRoot(scene, 'AGV');
    const push = vi.spyOn(highlighter, 'setAlarmOutline');
    const card = vi.spyOn(errors, 'setActive');
    faults.set('Plant/AGV', node, 'AGV');
    faults.set('Plant/AGV', node, 'AGV');
    faults.clear('unknown');
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('faults', [node]);
    expect(card).toHaveBeenCalledTimes(1);
    expect(errors.getCount()).toBe(1);

    faults.clearAll();
    faults.clearAll();
    expect(push).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenLastCalledWith('faults', null);
  });

  it('updates the node and label under an existing key without duplicating the card', () => {
    const oldNode = renderedRoot(scene, 'Old');
    const replacement = renderedRoot(scene, 'New');
    faults.set('Plant/AGV', oldNode, 'Old');
    faults.set('Plant/AGV', replacement, 'New');
    expect(faults.size).toBe(1);
    expect(highlighter.alarmOutlineRoots).toEqual([replacement]);
    expect(errors.getActive().map(card => card.text)).toEqual(['New: Failure']);
  });

  it('clears faults and their cards on the model-cleared event (fake viewer wiring)', () => {
    // No existing tests construct a real RVViewer (renderer/boot required).
    // Exercise its model-cleared subscription pattern with the core event bus;
    // this does not instantiate or validate the full viewer constructor.
    const viewer = Object.assign(new EventEmitter(), { faults });
    viewer.on('model-cleared', () => viewer.faults.clearAll());
    faults.set('Plant/AGV', renderedRoot(scene, 'AGV'), 'AGV');
    viewer.emit('model-cleared');
    expect(viewer.faults.size).toBe(0);
    expect(errors.getCount()).toBe(0);
    expect(outline.statusOutlined).toEqual([]);
    expect(statusOutlineClaimOwners()).not.toContain('alarm-outline');
  });

  it('guards bake-picking rule 18: materials, colors and the model subtree stay unchanged', async () => {
    const uber = new RVUberMaterial(false);
    const registry = new BakeRegistry();
    const machine = group('Machine');
    machine.add(uberMesh(uber, 'body'));
    const drive = withComponent(group('Drive'), 'Drive');
    drive.add(uberMesh(uber, 'arm', [0, 0, 2]));
    machine.add(drive);
    const { baked, instance, template } = await bakeAndPlace(machine, registry, { uber });
    scene.add(template);
    highlighter.setChunkSource(registry);

    const descendants: Object3D[] = [];
    template.traverse(node => descendants.push(node));
    const children = descendants.map(node => [...node.children]);
    const meshes = descendants.filter((node): node is Mesh => (node as Mesh).isMesh);
    expect(meshes.length).toBeGreaterThan(0);
    const materials = meshes.map(mesh => mesh.material);
    const colors = materials.map(material => (Array.isArray(material) ? material : [material])
      .map(mat => 'color' in mat ? (mat.color as MeshBasicMaterial['color']).getHex() : null));
    const geometry = meshes.map(mesh => ({
      index: mesh.geometry.index,
      range: { ...mesh.geometry.drawRange },
      layers: mesh.layers.mask,
    }));

    try {
      faults.set('Plant/Machine', template, 'Machine');
      expect(outline.statusOutlined).toEqual(instance.chunks);
      const after: Object3D[] = [];
      template.traverse(node => after.push(node));
      expect(after).toEqual(descendants);
      descendants.forEach((node, i) => expect(node.children).toEqual(children[i]));
      meshes.forEach((mesh, i) => {
        expect(mesh.material).toBe(materials[i]);
        const current = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        current.forEach((mat, j) => {
          if ('color' in mat) expect((mat.color as MeshBasicMaterial['color']).getHex()).toBe(colors[i][j]);
        });
        expect(mesh.geometry.index).toBe(geometry[i].index);
        expect(mesh.geometry.drawRange).toEqual(geometry[i].range);
        expect(mesh.layers.mask).toBe(geometry[i].layers);
      });
    } finally {
      faults.clearAll();
      registry.release(instance);
      baked.dispose();
      uber.dispose();
    }
  });

  it('survives highlighter clearAll, hidden highlights and every workspace highlight profile', () => {
    const node = renderedRoot(scene, 'AGV');
    faults.set('Plant/AGV', node, 'AGV');
    highlighter.clearAll();
    setOverlayVisible('highlights', false);
    for (const profile of Object.values(MODE_HIGHLIGHT_PROFILES)) {
      highlighter.setProfile(profile);
      expect(highlighter.alarmOutlineRoots).toEqual([node]);
      expect(outline.statusOutlined).toEqual([node]);
      expect(statusOutlineClaimOwners()).toContain('alarm-outline');
    }
    expect(errors.getCount()).toBe(1);
  });

  it('unions named sets, deduplicates roots, ignores absent removals and drops the claim on dispose', () => {
    const node = renderedRoot(scene, 'AGV');
    highlighter.setAlarmOutline('source-a', [node]);
    highlighter.setAlarmOutline('source-b', [node]);
    const publish = vi.spyOn(outline, 'setStatusOutlined');
    highlighter.setAlarmOutline('absent', null);
    expect(publish).not.toHaveBeenCalled();
    expect(highlighter.alarmOutlineRoots).toEqual([node]);
    highlighter.setAlarmOutline('source-a', []);
    expect(outline.statusOutlined).toEqual([node]);
    highlighter.dispose();
    expect(highlighter.alarmOutlineRoots).toEqual([]);
    expect(outline.statusOutlined).toEqual([]);
    expect(statusOutlineClaimOwners()).not.toContain('alarm-outline');
  });

  it('prunes released whole chunks and window proxies without resolving against the still-live registry', () => {
    // Same fake ChunkHighlightSource seam as nested-placement-chunk-targets.test.ts.
    const a = renderedRoot(scene, 'A');
    const b = renderedRoot(scene, 'B');
    const windowChunk = a.children[0] as Mesh;
    const wholeChunk = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    a.add(wholeChunk);
    const survivorChunk = b.children[0] as Mesh;
    const range = { indexStart: 0, indexCount: 6, centerX: 0, centerY: 0, centerZ: 0, radius: 1 };
    const targets = new Map<Object3D, ChunkHighlightTarget[]>([
      [a, [{ mesh: windowChunk, range }, { mesh: wholeChunk, range: null }]],
      [b, [{ mesh: survivorChunk, range }]],
    ]);
    let release!: (instance: PlacementInstance) => void;
    const resolve = vi.fn((node: Object3D) => targets.get(node) ?? null);
    const source: ChunkHighlightSource = {
      chunkTargetsOf: resolve,
      placementOf: node => node,
      onRelease(listener) { release = listener; return () => {}; },
    };
    highlighter.setChunkSource(source);
    faults.set('Plant/A', a, 'A');
    faults.set('Plant/B', b, 'B');
    expect(highlighter.activeChunkProxies).toHaveLength(2);
    const [releasedProxy, survivorProxy] = highlighter.activeChunkProxies;
    expect(outline.statusOutlined).toEqual([releasedProxy, wholeChunk, survivorProxy]);
    const material = releasedProxy.material as MeshBasicMaterial;
    expect(material.colorWrite).toBe(false);
    expect(material.depthWrite).toBe(false);
    const disposeGeometry = vi.spyOn(windowChunk.geometry, 'dispose');
    resolve.mockClear();

    windowChunk.position.x = 7;
    scene.updateMatrixWorld(true);
    highlighter.update();
    expect(releasedProxy.matrixWorld.equals(windowChunk.matrixWorld)).toBe(true);
    expect(highlighter.activeChunkProxies).toEqual([releasedProxy, survivorProxy]);
    expect(resolve).not.toHaveBeenCalled();

    const released = (root: Object3D, chunks: Mesh[]) => ({
      root, chunks, baked: { instances: 1, chunks: chunks.map(mesh => ({ geometry: mesh.geometry })) },
    } as PlacementInstance);
    // Notify BEFORE removing targets, just like BakeRegistry.release().
    release(released(a, [windowChunk, wholeChunk]));
    expect(resolve).not.toHaveBeenCalled();
    expect(outline.statusOutlined).toEqual([survivorProxy]);
    expect(highlighter.activeChunkProxies).toEqual([survivorProxy]);
    expect(releasedProxy.parent).toBeNull();
    expect(releasedProxy.geometry.getAttribute('position')).toBeUndefined();
    expect(releasedProxy.geometry.index).toBeNull();
    expect(disposeGeometry).not.toHaveBeenCalled();
    expect(statusOutlineClaimOwners()).toContain('alarm-outline');
    expect(highlighter.alarmOutlineRoots).toEqual([a, b]);
    targets.delete(a);
    a.remove(windowChunk, wholeChunk);

    release(released(b, [survivorChunk]));
    expect(resolve).not.toHaveBeenCalled();
    expect(outline.statusOutlined).toEqual([]);
    expect(highlighter.activeChunkProxies).toEqual([]);
    expect(statusOutlineClaimOwners()).not.toContain('alarm-outline');
    expect(highlighter.alarmOutlineRoots).toEqual([a, b]);
    expect(faults.size).toBe(2);
    targets.delete(b);
    b.remove(survivorChunk);

    // A later fault change resolves retained roots against the current registry.
    const replacement = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    a.add(replacement);
    targets.set(a, [{ mesh: replacement, range }]);
    faults.set('Plant/A', a, 'A replaced');
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(highlighter.activeChunkProxies).toHaveLength(1);
    const [replacementProxy] = highlighter.activeChunkProxies;
    expect(replacementProxy.geometry.getAttribute('position')).toBe(replacement.geometry.getAttribute('position'));
    expect(outline.statusOutlined).toEqual([replacementProxy]);
    expect(statusOutlineClaimOwners()).toContain('alarm-outline');
  });
});
