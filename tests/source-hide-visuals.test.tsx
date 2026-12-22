// SPDX-License-Identifier: AGPL-3.0-only

/** Source helpers use the production bake; only the editor case loads an authoring tree. */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Quaternion, Vector3 } from 'three';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { stableNodeOrderKey } from '../src/core/engine/rv-decode-identity';
import { SourceRandomPlacement } from '../src/core/engine/rv-source-random';
import { InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { getConsumedFields, getIgnoredFields } from '../src/core/engine/rv-extras-validator';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { withSeededDefaults } from '../src/core/hmi/rv-component-section';
import { RVViewer } from '../src/core/rv-viewer';
import { getSourceMarkersVisible, setSourceMarkersVisible } from '../src/core/hmi/visual-settings-store';
import { isOverlayVisible, setOverlayVisible } from '../src/core/overlay-visibility-store';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { McpCommandTools, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { node, sceneToGlb } from './helpers/migrate-769-fixtures';
import { makeArenaViewerStub } from './helpers/editor-arena-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const loaded: LoadResult[] = [];
afterEach(() => {
  cleanup();
  for (const result of loaded.splice(0)) result.transportManager.reset(true);
});

async function fixture(properties: Record<string, unknown> = {}, selfTemplate = false, authoring = false, mode = 'hmi') {
  const scene = new Scene(); scene.name = 'Cell';
  const src = selfTemplate
    ? new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial())
    : new Object3D();
  src.name = 'Feeder'; src.position.y = 0.5;
  src.userData.realvirtual = { Source: {
    ThisObjectAsMU: selfTemplate ? '' : 'Part', AutomaticGeneration: false,
    GenerateMU: true, ...properties,
  } };
  const part = new Mesh(new BoxGeometry(0.1, 0.2, 0.1), new MeshBasicMaterial());
  part.name = 'Part'; part.userData.realvirtual = { MU: {} };
  // The floor proves that the runtime fixture actually produced a baked chunk.
  const floor = new Mesh(new BoxGeometry(2, 0.01, 2), new MeshBasicMaterial());
  floor.name = 'Floor';
  scene.add(src, floor);
  if (!selfTemplate) scene.add(part);
  const data = await sceneToGlb(scene);
  const target = new Scene();
  const events = Object.assign(new EventEmitter<ViewerEvents>(), { modes: { activeMode: mode } });
  const result = authoring
    ? await loadGLB('source-hide.glb', target, {
      data, events, preserveHierarchy: true, preserveAuthoringHierarchy: true, loadKinematicsSidecar: false,
    })
    : await loadBakedGLB('source-hide.glb', target, { data, events, loadKinematicsSidecar: false });
  loaded.push(result);
  const tm = result.transportManager;
  tm.preferCloneMU = true;
  const source = tm.sources.find(s => s.node.name === 'Feeder')!;
  expect(source).toBeDefined();
  const ghost = source.node.children.find(c => c.name === 'Part_ghost');
  const marker = source.markerForTesting.root;
  const viewer = makeArenaViewerStub({
    scene: target, registry: result.registry, currentModelRoot: result.root,
    transportManager: tm,
  }) as unknown as RVViewer;
  return { result, source, tm, ghost, marker, viewer, events };
}

function expectVisibleMU(source: RVSource): void {
  const mu = source.spawnMU();
  expect(mu).toBeInstanceOf(RVMovingUnit);
  const clone = mu as RVMovingUnit;
  expect(clone.node.visible).toBe(true);
  let meshes = 0;
  clone.node.traverse(child => {
    expect(child.visible).toBe(true);
    expect(child.userData._isGhostOverlay).not.toBe(true);
    if (child instanceof Mesh) {
      meshes++;
      const materials = Array.isArray(child.material) ? child.material : [child.material];
      for (const material of materials) expect(material.colorWrite).toBe(true);
    }
  });
  expect(meshes).toBeGreaterThan(0);
  source.despawnMU(clone);
}

describe('Source.HideVisuals runtime helpers', () => {
  it.each([undefined, false])('preserves visible flags with HideVisuals=%s', async hide => {
    // Unity exports DontVisualize=true; it must continue to have no web meaning.
    const { source, ghost, marker } = await fixture({ DontVisualize: true,
      ...(hide === undefined ? {} : { HideVisuals: hide }),
    });
    expect(source.HideVisuals).toBe(false);
    expect(ghost!.visible).toBe(true);
    expect(marker!.visible).toBe(true);
    source.setGhostVisible(false);
    expect(ghost!.visible).toBe(false);
    expect(marker!.visible).toBe(true);
    source.setGhostVisible(true);
    expect(ghost!.visible).toBe(true);
  });

  it('loads the flag from GLB extras, hides both helpers and still generates visible MUs', async () => {
    const { source, ghost, marker, tm } = await fixture({ HideVisuals: true });
    expect(source.HideVisuals).toBe(true);
    expect(ghost!.visible).toBe(false);
    expect(marker!.visible).toBe(false);
    expect(source.node.visible).toBe(true);
    tm.update(1 / 60);
    expect(tm.mus).toHaveLength(1);
    expect((tm.mus[0] as RVMovingUnit).node.visible).toBe(true);
    expectVisibleMU(source);
    source.setGhostVisible(true);
    expect(ghost!.visible).toBe(false);
  });

  it.each([false, true])('gates global marker requests with HideVisuals=%s', async hide => {
    const { ghost, marker, tm } = await fixture({ HideVisuals: hide });
    // Exercise the real viewer switch without constructing a renderer.
    const viewer = Object.assign(Object.create(RVViewer.prototype) as RVViewer, { transportManager: tm });
    const previous = getSourceMarkersVisible();
    const category = isOverlayVisible('markers');
    try {
      setOverlayVisible('markers', true);
      viewer.setSourceMarkersVisible(false);
      expect(marker!.visible).toBe(false);
      viewer.setSourceMarkersVisible(true);
      expect(marker!.visible).toBe(!hide);
      expect(ghost!.visible).toBe(!hide);
    } finally {
      setSourceMarkersVisible(previous);
      setOverlayVisible('markers', category);
    }
  });

  it('applies true -> false -> true through the normal property write without rebuilding helpers', async () => {
    const { source, ghost, marker, viewer } = await fixture({ HideVisuals: true });
    const doc = scratchAssetDocument(viewer);
    const path = NodeRegistry.computeNodePath(source.node);
    try {
      for (const hide of [false, true]) {
        await doc.setFieldAwaited(path, 'Source', 'HideVisuals', hide, !hide);
        expect(source.HideVisuals).toBe(hide);
        expect(ghost!.visible).toBe(!hide);
        expect(marker!.visible).toBe(!hide);
        expect(source.markerForTesting.root).toBe(marker);
        expect(source.node.children).toContain(ghost);
      }
    } finally { doc.dispose(); }
  });

  it('preserves global and ghost requests when the property is cleared', async () => {
    const { source, ghost, marker, viewer } = await fixture({ HideVisuals: true });
    source.setMarkerVisible(false);
    source.setGhostVisible(false);
    const doc = scratchAssetDocument(viewer);
    try {
      await doc.setFieldAwaited(NodeRegistry.computeNodePath(source.node), 'Source', 'HideVisuals', false, true);
      expect(ghost!.visible).toBe(false);
      expect(marker!.visible).toBe(false);
      source.setGhostVisible(true);
      source.setMarkerVisible(true);
      expect(ghost!.visible).toBe(true);
      expect(marker!.visible).toBe(true);
    } finally { doc.dispose(); }
  });

  it('keeps the flag through simulation reset and rebuilding the runtime instance', async () => {
    const { source, ghost, marker, tm, result } = await fixture({ HideVisuals: true });
    tm.update(1 / 60);
    tm.reset();
    expect(ghost!.visible).toBe(false);
    expect(marker!.visible).toBe(false);
    source.setTemplate(source.muTemplate!);
    expect(ghost!.visible).toBe(false);
    expect(marker!.visible).toBe(false);
    const template = source.muTemplate!;
    source.dispose();
    source.init({ registry: result.registry, signalStore: result.signalStore,
      transportManager: tm, scene: tm.scene!, root: result.root });
    expect(source.muTemplate).toBe(template);
    expect(source.markerForTesting.root!.visible).toBe(false);
    expect(source.node.children.find(c => c.name === 'Part_ghost')!.visible).toBe(false);
    expectVisibleMU(source);
  });

  it.each([false, true])('hides self-template overlays with HideVisuals=%s and keeps generated meshes visible', async hide => {
    const { source, viewer } = await fixture({ HideVisuals: hide }, true);
    const overlays: Object3D[] = [];
    source.node.traverse(child => { if (child.userData._isGhostOverlay) overlays.push(child); });
    expect(overlays.length).toBeGreaterThan(0);
    for (const overlay of overlays) expect(overlay.visible).toBe(!hide);
    expect(source.node.visible).toBe(true);
    // Self-template sources never had a marker or a separate ghost clone.
    expect(source.markerForTesting.root).toBeNull();
    expectVisibleMU(source);
    const doc = scratchAssetDocument(viewer);
    try {
      await doc.setFieldAwaited(NodeRegistry.computeNodePath(source.node), 'Source', 'HideVisuals', !hide, hide);
      for (const overlay of overlays) expect(overlay.visible).toBe(hide);
      expect(source.node.visible).toBe(true);
      expectVisibleMU(source);
    } finally { doc.dispose(); }
  });

  it.each([false, true])('ignores HideVisuals on the asset editor authoring tree (self-template=%s)', async self => {
    const { source, ghost, marker } = await fixture({ HideVisuals: true }, self, true);
    expect(source.HideVisuals).toBe(true);
    expect(source.node.visible).toBe(true);
    if (self) {
      const overlays: Object3D[] = [];
      source.node.traverse(child => { if (child.userData._isGhostOverlay) overlays.push(child); });
      expect(overlays.length).toBeGreaterThan(0);
      for (const overlay of overlays) expect(overlay.visible).toBe(true);
    } else {
      expect(ghost!.visible).toBe(true);
      expect(marker!.visible).toBe(true);
      source.setMarkerVisible(false);
      expect(marker!.visible).toBe(false);
      source.setMarkerVisible(true);
      expect(marker!.visible).toBe(true);
    }
    source.reset();
    source.reapplyConfig();
    expect(source.node.visible).toBe(true);
    if (ghost) expect(ghost.visible).toBe(true);
  });

  it('keeps a baked referenced source findable in the editor and gates it again on mode changes', async () => {
    // Placed assets use authoring=false even in the editor (plan-774).
    const { source, ghost, marker, events } = await fixture({ HideVisuals: true }, false, false, 'editor');
    expect(ghost!.visible).toBe(true);
    expect(marker!.visible).toBe(true);
    events.modes.activeMode = 'hmi';
    events.emit('mode-changed', { from: 'editor', to: 'hmi' });
    expect(ghost!.visible).toBe(false);
    expect(marker!.visible).toBe(false);
    source.setMarkerVisible(false);
    events.modes.activeMode = 'editor';
    events.emit('mode-changed', { from: 'hmi', to: 'editor' });
    expect(ghost!.visible).toBe(true);
    expect(marker!.visible).toBe(false);
    source.setMarkerVisible(true);
    expect(marker!.visible).toBe(true);
  });
});

describe('Source.HideVisuals schema inspector', () => {
  it('offers the standard checkbox on old exports and applies a click immediately', async () => {
    const { source, ghost, marker, viewer } = await fixture();
    const data = source.node.userData.realvirtual.Source as Record<string, unknown>;
    expect(withSeededDefaults('Source', data)).toMatchObject({ HideVisuals: false });
    expect(data.HideVisuals).toBeUndefined();
    const doc = scratchAssetDocument(viewer);
    let pending: Promise<void> = Promise.resolve();
    try {
      render(<FieldRow fieldName="HideVisuals" componentType="Source" value={undefined} status="consumed"
        isOverridden={false} descriptor={RVSource.schema.HideVisuals} onReset={() => {}}
        onEdit={value => { pending = doc.setFieldAwaited(NodeRegistry.computeNodePath(source.node),
          'Source', 'HideVisuals', value, data.HideVisuals); }} viewer={null} signalStore={null} />);
      expect(screen.getByText('Hide visuals')).toBeTruthy();
      const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
      expect(screen.queryByRole('textbox')).toBeNull();
      fireEvent.click(checkbox);
      await pending;
      expect(source.HideVisuals).toBe(true);
      expect(ghost!.visible).toBe(false);
      expect(marker!.visible).toBe(false);
    } finally { doc.dispose(); }
  });

  it('is consumed by the schema validator while Unity visibility fields stay ignored', () => {
    expect(getConsumedFields('Source')).toContain('HideVisuals');
    expect(getIgnoredFields('Source')).toEqual(expect.arrayContaining(['DontVisualize', 'HideOnStop']));
    expect(getIgnoredFields('Source')).not.toContain('HideVisuals');
  });
});


describe('Source random placement spawn wiring', () => {
  // The pooled path stores float32 matrices (quaternion components off by ~1e-8, which Quaternion.angleTo
  // amplifies to ~4e-4 rad near identity), so the test compares a spawn WITH the variation against a spawn
  // WITHOUT it from the same source pose: the difference must be exactly the expected offset / rotation.
  it.each([false, true])('applies offset and rotation on the pooled=%s path', async pooled => {
    const { source } = await fixture({
      RandomLateral: false, LateralRange: 300,
      RandomRotation: false, RotationRange: 75, RandomSeed: 42,
    });
    source.node.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
    source.node.updateWorldMatrix(true, false);
    source.useInstancing = true;
    expect(source.pool).not.toBeNull();
    const spawn = () => {
      const mu = (source as unknown as { spawn(forceClone: boolean): RVMovingUnit | InstancedMovingUnit }).spawn(!pooled);
      expect(mu).toBeInstanceOf(pooled ? InstancedMovingUnit : RVMovingUnit);
      const pose = {
        position: mu.getWorldPosition(new Vector3()),
        quaternion: mu instanceof RVMovingUnit ? mu.node.getWorldQuaternion(new Quaternion()) : mu.getQuaternion().clone(),
      };
      source.despawnMU(mu);
      return pose;
    };
    const base = spawn();
    expect(base.position.distanceTo(source.node.getWorldPosition(new Vector3()))).toBeLessThan(1e-6);
    source.RandomLateral = true; source.RandomRotation = true;
    const varied = spawn();
    const expectedPos = source.node.getWorldPosition(new Vector3());
    const expectedQuat = source.node.getWorldQuaternion(new Quaternion());
    new SourceRandomPlacement().apply(expectedPos, expectedQuat, source, 0.3, () => 'unused-explicit-seed');
    expect(varied.position.distanceTo(expectedPos)).toBeLessThan(1e-5);
    expect(varied.position.distanceTo(base.position)).toBeGreaterThan(1e-3);
    const delta = varied.quaternion.clone().multiply(base.quaternion.clone().invert());
    const wantDelta = expectedQuat.clone().multiply(source.node.getWorldQuaternion(new Quaternion()).invert());
    const sign = Math.sign(delta.dot(wantDelta)) || 1;
    for (const k of ['x', 'y', 'z', 'w'] as const) expect(Math.abs(delta[k] * sign - wantDelta[k])).toBeLessThan(1e-6);
  });

  it.each([false, true])('repeats the full sequence after reset() on the pooled=%s path', async pooled => {
    const { source } = await fixture({
      RandomLateral: true, LateralRange: 300, RandomRotation: true, RotationRange: 75, RandomSeed: 0,
    });
    source.useInstancing = true;
    const run = () => Array.from({ length: 5 }, () => {
      const mu = (source as unknown as { spawn(forceClone: boolean): RVMovingUnit | InstancedMovingUnit }).spawn(!pooled);
      const pos = mu.getWorldPosition(new Vector3()).toArray();
      source.despawnMU(mu);
      return pos;
    });
    const first = run();
    expect(run()).not.toEqual(first);
    source.reset();
    expect(run()).toEqual(first);
  });

  // determinism: the FIRST run of a freshly built source (cold) and the replay after reset() with the same seed give the identical spawn poses (and so the same draw
  // count per spawn): the variation must be there from the very first spawn, never loaded lazily in between.
  it.each([false, true])('a cold run equals the reset replay (same seed, identical poses) on the pooled=%s path', async pooled => {
    const { source } = await fixture({ RandomLateral: true, LateralRange: 300, RandomRotation: true, RotationRange: 75, RandomSeed: 7 });
    source.useInstancing = true;
    const run = () => Array.from({ length: 6 }, () => {
      const mu = (source as unknown as { spawn(forceClone: boolean): RVMovingUnit | InstancedMovingUnit }).spawn(!pooled);
      const pose = [...mu.getWorldPosition(new Vector3()).toArray(), ...(mu instanceof RVMovingUnit ? mu.node.getWorldQuaternion(new Quaternion()) : mu.getQuaternion()).toArray()];
      source.despawnMU(mu);
      return pose;
    });
    const cold = run();
    source.reset();
    const replay = run();
    expect(replay).toEqual(cold);
    expect(new Set(cold.map(p => p.join())).size, 'every spawn differs (the variation is on from the first spawn)').toBe(6);
  });

  it('keys the seed-0 stream on the node identity, not the name', async () => {
    const { source } = await fixture({ RandomLateral: true, LateralRange: 300 });
    const key = (source as unknown as { randomKey(): string }).randomKey;
    expect(key()).toBe(stableNodeOrderKey(source.node) || NodeRegistry.computeNodePath(source.node));
    if (stableNodeOrderKey(source.node)) {
      const before = key();
      source.node.name = 'Renamed';
      expect(key()).toBe(before);
    }
  });
});
