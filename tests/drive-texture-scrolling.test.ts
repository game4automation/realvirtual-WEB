// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2333 Phase 1 — DriveTextureScrolling: the print of a film web / foil roll
 * follows the POSITION of a drive (absolute, wrapped), carries nothing, and owns its
 * clones (tests 9.1, 9.2, 9.3, 9.5, 9.6, 9.11, 9.12). The bake, placement and lazy
 * loading half (9.4, 9.8, 9.9, 9.10, 9.12 Source) is in
 * `drive-texture-scrolling-bake.test.ts`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, DataTexture, Mesh, MeshStandardMaterial, Object3D, Scene,
  type BufferGeometry, type Material, type Texture,
} from 'three';
// Registers every built-in type, the eager DriveTextureScrolling schema + capabilities included.
import { constructComponentOnNode, type RuntimeNodeDeps } from '../src/core/engine/rv-scene-loader';
// The on-demand body: registers the factory, as the feature body does in a running viewer.
import { RVDriveTextureScrolling } from '../src/core/engine/rv-drive-texture-scrolling';
import {
  applySchema, getCapabilities, getFieldDescriptor, loadSchemaFromSpec,
} from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RV_SCROLLED_KEY, TextureScrollManager, freezeScrolledMaterials, prepareScrollTargets, scrollMaps, setMapOffsets } from '../src/core/engine/rv-texture-scroll';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { RVChain } from '../src/core/engine/rv-chain';
import { ChainManager } from '../src/core/engine/rv-chain-manager';
import { getProblems, resetProblemsForTests, TEXTURE_SCROLL_NO_DRIVE_CODE } from '../src/core/hmi/problems-store';
import { FieldEditor, NumberEditor, Vector2Editor } from '../src/core/hmi/rv-field-editors';
import { applyLiveEdit } from '../src/core/hmi/rv-value-resolver';
import { formatDisplayValue } from '../src/core/hmi/rv-inspector-helpers';
import { WEB_ONLY_FIELDS } from '../src/core/engine/web-only-fields-audit';
import { REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';
import { FakeDrive, chainHarness, driveRef } from './chain-fixture';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const TYPE = 'DriveTextureScrolling';
const frac = (x: number): number => x - Math.floor(x);

function texMat(name: string, opts: { offset?: [number, number]; repeat?: [number, number] } = {}): MeshStandardMaterial {
  const map = new DataTexture(new Uint8Array(4), 1, 1);
  if (opts.offset) map.offset.set(...opts.offset);
  if (opts.repeat) map.repeat.set(...opts.repeat);
  const m = new MeshStandardMaterial({ map });
  m.name = name;
  return m;
}

interface Harness {
  root: Object3D;
  foil: Object3D;
  film: Mesh;
  drive: FakeDrive;
  registry: NodeRegistry;
  manager: TextureScrollManager;
  deps: RuntimeNodeDeps;
  build(data: Record<string, unknown>): RVDriveTextureScrolling;
}

/** Root → FoilDrive (Drive) + Foil (the scroller node) → Film (a textured 1 m cube). */
function harness(material: Material | Material[] = texMat('Print')): Harness {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Root'; scene.add(root);
  const driveNode = new Object3D(); driveNode.name = 'FoilDrive'; root.add(driveNode);
  const foil = new Object3D(); foil.name = 'Foil'; root.add(foil);
  const film = new Mesh(new BoxGeometry(1, 1, 1), material); film.name = 'Film'; foil.add(film);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  for (const [path, node] of [['Root', root], ['Root/FoilDrive', driveNode], ['Root/Foil', foil], ['Root/Foil/Film', film]] as const) {
    registry.registerNode(path, node);
  }
  const drive = new FakeDrive();
  registry.register('Drive', 'Root/FoilDrive', drive);
  const manager = new TextureScrollManager();
  const transportManager = new RVTransportManager();
  transportManager.scene = scene;
  const deps: RuntimeNodeDeps = { registry, signalStore: new SignalStore(), scene, transportManager, textureScrollManager: manager };
  return {
    root, foil, film, drive, registry, manager, deps,
    build(data) {
      foil.userData.realvirtual = { [TYPE]: data };
      return constructComponentOnNode(deps, foil, TYPE, data) as RVDriveTextureScrolling;
    },
  };
}

const mapOf = (m: Material): Texture => (m as MeshStandardMaterial).map as Texture;
const slot0 = (mesh: Mesh): Material => (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material);

afterEach(() => { resetProblemsForTests(); });

describe('9.1 position -> offset', () => {
  it('offset = frac(correction + position x scrollSpeed) with V in glTF convention, repeat = authored x zoom; a standing drive changes nothing', () => {
    const h = harness();
    const c = h.build({ drive: driveRef('Root/FoilDrive'), zoom: { x: 1, y: 1.25 }, correction: { x: 0, y: 0.1 }, scrollSpeedX: 0, scrollSpeedY: -0.0075 });
    expect(c.active).toBe(true);
    h.drive.currentPosition = 100;
    expect(h.manager.update()).toBe(true);
    const map = mapOf(slot0(h.film));
    // glTF V = authored + authoredRepeat * (1 - zoom.y) - correction.y - position * scrollSpeedY (Unity values).
    expect(map.offset.y).toBeCloseTo(frac(1 * (1 - 1.25) - 0.1 + 100 * 0.0075), 9);
    expect(map.offset.x).toBeCloseTo(0, 9);
    expect(map.repeat.x).toBeCloseTo(1, 9);
    expect(map.repeat.y).toBeCloseTo(1.25, 9);
    // Standing drive: no write, no dirty flag.
    map.offset.y = 0.42;
    expect(h.manager.update()).toBe(false);
    expect(map.offset.y).toBe(0.42);
  });

  it('carries nothing: no transport surface, no transport capability', () => {
    const h = harness();
    h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    expect(h.deps.transportManager.surfaces).toHaveLength(0);
    expect(getCapabilities(TYPE)).toMatchObject({ bake: 'keep', scrollsTextures: true, authorable: true, pick: 'none' });
  });

  it('setMapOffsets is absolute and wrapped into [0, 1)', () => {
    const t = new DataTexture(new Uint8Array(4), 1, 1);
    t.userData.rvBaseOffset = [0.25, 0.75];
    setMapOffsets([t], 3.5, -1.5);
    expect(t.offset.x).toBeCloseTo(0.75, 9);
    expect(t.offset.y).toBeCloseTo(0.25, 9);
  });
});

describe('9.2 reset', () => {
  it('the offset follows the reset drive position in the same frame (after the drive reset)', () => {
    const h = harness();
    h.build({ drive: driveRef('Root/FoilDrive'), correction: { x: 0, y: 0.1 }, scrollSpeedY: 0.003 });
    h.drive.currentPosition = 70;
    h.manager.update();
    const map = mapOf(slot0(h.film));
    expect(map.offset.y).toBeCloseTo(frac(-0.1 - 0.21), 9);
    h.drive.reset();
    h.manager.resetAll();
    expect(map.offset.y).toBeCloseTo(frac(-0.1), 9);
  });

  it('CoreSubsystems.visuals() ticks the scrollers after the drive stage and marks render dirty', () => {
    const h = harness();
    h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.001 });
    let renderDirty = 0;
    const host = {
      transportManager: null, tankFillManager: null, pipeFlowManager: null, lampManager: null,
      energyChainManager: null, collisionManager: null, gizmoManager: { tick: () => false },
      textureScrollManager: h.manager,
      markRenderDirty: () => { renderDirty++; }, markShadowsDirty: () => {},
    } as unknown as CoreSubsystemsHost;
    const core = new CoreSubsystems(host);
    h.drive.currentPosition = 250;
    core.visuals(0.016);
    expect(renderDirty).toBe(1);
    expect(mapOf(slot0(h.film)).offset.y).toBeCloseTo(frac(-0.25), 9);
    core.visuals(0.016);
    expect(renderDirty).toBe(1);
  });
});

describe('9.3 still faces + material filter', () => {
  it.each([false, true])('a shared-mode owner cannot overwrite the drive scroller or its still faces (drive first: %s)', (driveFirst) => {
    const shared = texMat('Print', { offset: [0.1, 0.2], repeat: [2, 3] });
    const authored = shared.map!;
    const h = harness(shared);
    const other = new Mesh(new BoxGeometry(), shared);
    const build = () => h.build({ drive: driveRef('Root/FoilDrive'), zoom: { x: 2, y: 1 }, scrollSpeedX: 0.01, StaticFaceAxis: 'Z' });
    const c = driveFirst ? build() : null;
    const targets = prepareScrollTargets(other, { tiling: { u: 3, v: 1 } });
    scrollMaps(targets.maps, -0.5, 0);
    const scroller = c ?? build();
    h.drive.currentPosition = 20;
    h.manager.update();
    const [moving, still] = h.film.material as Material[];
    expect(mapOf(moving).offset.x).toBeCloseTo(0.3, 6);
    expect(mapOf(moving).repeat.x).toBe(4);
    expect(mapOf(still)).toBe(authored);
    expect(authored.offset.toArray()).toEqual([0.1, 0.2]);
    targets.restore();
    h.drive.currentPosition = 30;
    h.manager.update();
    expect(mapOf(moving).offset.x).toBeCloseTo(0.4, 6);
    scroller.dispose();
  });

  it("StaticFaceAxis 'Z' keeps the end faces on the authored map in a private material", () => {
    const mat = texMat('Print');
    const original = mat.map!;
    const h = harness(mat);
    h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01, StaticFaceAxis: 'Z' });
    expect(Array.isArray(h.film.material)).toBe(true);
    const [scrolled, still] = h.film.material as Material[];
    expect(still).not.toBe(mat);
    expect(mapOf(still)).toBe(original);
    expect(h.film.geometry.groups).toHaveLength(2);
    h.drive.currentPosition = 30;
    h.manager.update();
    expect(mapOf(scrolled).offset.y).toBeCloseTo(frac(-0.3), 9);
    expect(original.offset.y).toBe(0);
  });

  it('ScrollMaterialName limits the scroll to the slot of that name', () => {
    const print = texMat('Print');
    const side = texMat('Side');
    const h = harness([print, side]);
    h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01, ScrollMaterialName: 'Print' });
    const [a, b] = h.film.material as Material[];
    expect(a).not.toBe(print);
    expect(b).toBe(side);
    h.drive.currentPosition = 20;
    h.manager.update();
    expect(mapOf(a).offset.y).toBeCloseTo(frac(-0.2), 9);
    expect(mapOf(b).offset.y).toBe(0);
  });
});

describe('9.5 missing drive', () => {
  const noDrive = () => getProblems().filter((p) => p.code === TEXTURE_SCROLL_NO_DRIVE_CODE);

  it('an unresolved reference: inert, one Problems entry, no throw; it goes when the drive is set', () => {
    const h = harness();
    const original = h.film.material;
    const c = h.build({ drive: driveRef('Root/Gone'), scrollSpeedY: 0.01 });
    expect(c.active).toBe(false);
    expect(h.film.material).toBe(original);
    expect(h.manager.size).toBe(0);
    expect(noDrive()).toHaveLength(1);
    c.drive = h.drive;
    c.reapplyConfig('drive');
    expect(c.active).toBe(true);
    expect(noDrive()).toEqual([]);
    c.dispose();
    expect(noDrive()).toEqual([]);
  });

  it('an empty drive field is inert with one entry too', () => {
    const h = harness();
    const c = h.build({ scrollSpeedY: 0.01 });
    expect(c.active).toBe(false);
    expect(noDrive()).toHaveLength(1);
  });
});

describe('9.6 Vector2 field', () => {
  it('the schema declares zoom / correction as vector2 with a lower bound on zoom', () => {
    const schema = loadSchemaFromSpec(TYPE);
    expect(schema.zoom).toMatchObject({ type: 'vector2', default: { x: 1, y: 1 }, min: 0.001 });
    expect(schema.correction).toMatchObject({ type: 'vector2', default: { x: 0, y: 0 } });
    expect(schema.drive.type).toBe('componentRef');
    expect(schema.StaticFaceAxis.type).toBe('enum');
    expect(getFieldDescriptor(TYPE, 'scrollSpeedY')).toMatchObject({ type: 'number', unit: 'UV/unit', step: 0.0001 });
  });

  it('applySchema reads {x, y}, fills defaults and never aliases the extras object', () => {
    const c = new RVDriveTextureScrolling(new Object3D());
    const extras = { zoom: { x: 2, y: 3 } };
    applySchema(c as unknown as Record<string, unknown>, RVDriveTextureScrolling.schema, extras);
    expect(c.zoom).toEqual({ x: 2, y: 3 });
    expect(c.zoom).not.toBe(extras.zoom);
    expect(c.correction).toEqual({ x: 0, y: 0 });
    expect([c.scrollSpeedX, c.scrollSpeedY, c.StaticFaceAxis, c.ScrollMaterialName]).toEqual([0, 0, 'None', '']);
  });

  it('the inspector renders two bounded number editors, not a JSON box', () => {
    const el = FieldEditor({ value: { x: 1, y: 1.25 }, onChange() {}, fieldType: 'vector2', fieldName: 'zoom', editable: true, min: 0.001 });
    expect(el?.type).toBe(Vector2Editor);
    expect((el?.props as { min?: number }).min).toBe(0.001);
    const inner = Vector2Editor({ value: { x: 1, y: 1.25 }, onChange() {}, min: 0.001, ariaLabel: 'zoom' });
    const editors: unknown[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as { type?: unknown; props?: { children?: unknown } };
      if (n.type === NumberEditor) editors.push(n);
      const children = n.props?.children;
      if (Array.isArray(children)) children.forEach(walk); else walk(children);
    };
    walk(inner);
    expect(editors).toHaveLength(2);
    expect(formatDisplayValue({ x: 1, y: 1.25 })).toBe('(1, 1.25)');
  });

  it('a live write (inspector / MCP) changes the tiling at once', () => {
    const h = harness();
    const c = h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    const viewer = { registry: h.registry, emit: () => {} };
    applyLiveEdit(viewer as never, 'Root/Foil', TYPE, 'zoom', { x: 2, y: 4 });
    expect(c.zoom).toEqual({ x: 2, y: 4 });
    const map = mapOf(slot0(h.film));
    expect(map.repeat.x).toBeCloseTo(2, 9);
    expect(map.repeat.y).toBeCloseTo(4, 9);
    // A non-finite pair is skipped, the configuration stays.
    applyLiveEdit(viewer as never, 'Root/Foil', TYPE, 'zoom', { x: Number.NaN, y: 1 });
    expect(c.zoom).toEqual({ x: 2, y: 4 });
  });
});

describe('9.11 configuration and teardown', () => {
  it('repeated zoom / correction edits give the same result as one; the authored offset and repeat stay the base', () => {
    const mat = texMat('Print', { offset: [-0.75, 0.2], repeat: [2, 3] });
    const h = harness(mat);
    const c = h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    const viewer = { registry: h.registry, emit: () => {} };
    for (let i = 0; i < 3; i++) {
      // Inspector / MCP values are Unity values; the live-edit coercion converts V once.
      applyLiveEdit(viewer as never, 'Root/Foil', TYPE, 'zoom', { x: 1, y: 1.25 });
      applyLiveEdit(viewer as never, 'Root/Foil', TYPE, 'correction', { x: 0, y: 0.1 });
    }
    expect(c.correction).toEqual({ x: 0, y: -0.1 });
    const map = mapOf(slot0(h.film));
    expect(map.repeat.x).toBeCloseTo(2, 9);
    expect(map.repeat.y).toBeCloseTo(3.75, 9);
    expect(map.offset.x).toBeCloseTo(frac(-0.75), 9);
    // authored 0.2 + authoredRepeat 3 * (1 - 1.25) - correction 0.1
    expect(map.offset.y).toBeCloseTo(frac(0.2 - 0.75 - 0.1), 9);
    // The authored map was never written.
    expect(mat.map!.repeat.y).toBe(3);
    expect(mat.map!.offset.y).toBe(0.2);
    // Undo = the scene executor re-applies the old extras through applySchema + reapplyConfig.
    applySchema(c as unknown as Record<string, unknown>, RVDriveTextureScrolling.schema, { zoom: { x: 1, y: 1 }, correction: { x: 0, y: 0 } });
    c.reapplyConfig();
    expect(mapOf(slot0(h.film)).repeat.y).toBeCloseTo(3, 9);
    expect(mapOf(slot0(h.film)).offset.y).toBeCloseTo(0.2, 9);
  });

  it('dispose puts back the original material and geometry, frees every clone and leaves the tick list', () => {
    const mat = texMat('Print');
    const h = harness(mat);
    const geometry: BufferGeometry = h.film.geometry;
    const c = h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01, StaticFaceAxis: 'Z' });
    expect(h.film.geometry).not.toBe(geometry);
    const [scrolled] = h.film.material as Material[];
    let freed = 0;
    scrolled.addEventListener('dispose', () => { freed++; });
    mapOf(scrolled).addEventListener('dispose', () => { freed++; });
    h.film.geometry.addEventListener('dispose', () => { freed++; });
    expect(h.manager.size).toBe(1);
    c.dispose();
    expect(h.film.material).toBe(mat);
    expect(h.film.geometry).toBe(geometry);
    expect(freed).toBe(3);
    expect(h.manager.size).toBe(0);
    // Remove + add again: a fresh component scrolls from the untouched original.
    const again = h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    expect(again.active).toBe(true);
    expect(h.manager.size).toBe(1);
    h.manager.clear();
    expect(h.film.material).toBe(mat);
    expect(h.manager.size).toBe(0);
  });

  it('two scrollers on one shared material stay independent', () => {
    const shared = texMat('Print');
    const a = harness(shared);
    const b = harness(shared);
    a.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    b.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    a.drive.currentPosition = 10;
    b.drive.currentPosition = 40;
    a.manager.update(); b.manager.update();
    expect(mapOf(slot0(a.film)).offset.y).toBeCloseTo(frac(-0.1), 9);
    expect(mapOf(slot0(b.film)).offset.y).toBeCloseTo(frac(-0.4), 9);
    expect(shared.map!.offset.y).toBe(0);
  });
});

describe('9.12 clones, rotation, start position', () => {
  it('a rotational drive scrolls per degree; a start position other than 0 is applied before the first tick and after reset', () => {
    const h = harness();
    h.drive.currentPosition = 90; // degrees
    const c = h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedX: 1 / 360, scrollSpeedY: 0 });
    const map = mapOf(slot0(h.film));
    expect(c.active).toBe(true);
    expect(map.offset.x).toBeCloseTo(0.25, 9); // before any tick
    h.drive.currentPosition = 450;
    h.manager.update();
    expect(map.offset.x).toBeCloseTo(0.25, 9); // a full turn later: same print
    h.drive.currentPosition = 90;
    h.manager.resetAll();
    expect(map.offset.x).toBeCloseTo(0.25, 9);
  });

  it('a runtime clone (the Source path) keeps the print it had and does not scroll along', () => {
    const h = harness();
    h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedY: 0.01 });
    h.drive.currentPosition = 20;
    h.manager.update();
    const live = mapOf(slot0(h.film));
    expect(live.userData[RV_SCROLLED_KEY]).toBe(true);
    const clone = h.film.clone();
    const frozen = freezeScrolledMaterials(clone)!;
    expect(frozen).not.toBeNull();
    const cloneMap = mapOf(slot0(clone));
    expect(cloneMap).not.toBe(live);
    h.drive.currentPosition = 60;
    h.manager.update();
    expect(cloneMap.offset.y).toBeCloseTo(frac(-0.2), 9);
    expect(live.offset.y).toBeCloseTo(frac(-0.6), 9);
    frozen.dispose();
  });

  it('chain elements freeze the scrolled print; three build / teardown cycles free each copy exactly once', () => {
    const h = chainHarness();
    // The element template carries a textured mesh, scrolled by a DriveTextureScrolling on the template.
    const template = h.template as Mesh;
    template.material = texMat('Print');
    const filmDrive = new FakeDrive();
    const filmDriveNode = new Object3D(); filmDriveNode.name = 'FilmDrive'; h.root.add(filmDriveNode);
    h.registry.registerNode('Root/FilmDrive', filmDriveNode);
    h.registry.register('Drive', 'Root/FilmDrive', filmDrive);
    const manager = new TextureScrollManager();
    const deps: RuntimeNodeDeps = { ...h.deps, textureScrollManager: manager, chainManager: new ChainManager() };
    const data = { drive: driveRef('Root/FilmDrive'), scrollSpeedY: 0.01 };
    template.userData.realvirtual = { ...template.userData.realvirtual, [TYPE]: data };
    const scroller = constructComponentOnNode(deps, template, TYPE, data) as RVDriveTextureScrolling;
    expect(scroller.active).toBe(true);

    for (let cycle = 0; cycle < 3; cycle++) {
      const chainData = h.chainExtras({ NumberOfElements: 3 });
      h.chain.userData.realvirtual = { Chain: chainData };
      const chain = constructComponentOnNode(deps, h.chain, 'Chain', chainData) as RVChain;
      expect(chain.elements).toHaveLength(3);
      const live = mapOf(slot0(template));
      let freed = 0;
      const copies = new Set<Material | Texture>();
      for (const el of chain.elements) {
        const m = slot0(el as Mesh);
        expect(m).not.toBe(slot0(template));
        expect(mapOf(m)).not.toBe(live);
        copies.add(m); copies.add(mapOf(m));
      }
      for (const r of copies) r.addEventListener('dispose', () => { freed++; });
      filmDrive.currentPosition += 10;
      manager.update();
      for (const el of chain.elements) expect(mapOf(slot0(el as Mesh)).offset.y).not.toBeCloseTo(live.offset.y, 6);
      chain.dispose();
      chain.dispose();
      expect(freed).toBe(copies.size);
    }
    scroller.dispose();
  });
});

describe('Unity UV -> glTF V convention (UnityGLTF mirrors V)', () => {
  it('a positive Unity scrollSpeedY gives a NEGATIVE three.js offset.y increase; scrollSpeedX keeps its sign', () => {
    const h = harness();
    h.build({ drive: driveRef('Root/FoilDrive'), scrollSpeedX: 0.01, scrollSpeedY: 0.01 });
    const map = mapOf(slot0(h.film));
    h.drive.currentPosition = 10;
    h.manager.update();
    const y0 = map.offset.y; const x0 = map.offset.x;
    h.drive.currentPosition = 11;
    h.manager.update();
    // Unwrapped step: wrap-safe difference in (-0.5, 0.5].
    const step = (a: number, b: number): number => { const d = b - a; return d - Math.round(d); };
    expect(step(y0, map.offset.y)).toBeCloseTo(-0.01, 9);
    expect(step(x0, map.offset.x)).toBeCloseTo(0.01, 9);
  });

  it('a positive Unity correction.y moves the base the other way; correction.x is unchanged', () => {
    const h = harness();
    h.build({ drive: driveRef('Root/FoilDrive'), correction: { x: 0.2, y: 0.1 } });
    const map = mapOf(slot0(h.film));
    expect(map.offset.x).toBeCloseTo(0.2, 9);
    expect(map.offset.y).toBeCloseTo(frac(-0.1), 9);
  });

  it('the schema declares the conversion; rv_extras keep the Unity values; save -> load is unchanged', async () => {
    const schema = loadSchemaFromSpec(TYPE);
    expect(schema.scrollSpeedY.unityUv).toBe('v');
    expect(schema.correction.unityUv).toBe('v');
    expect(schema.scrollSpeedX.unityUv).toBeUndefined();
    expect(schema.zoom.unityUv).toBeUndefined();
    const extras = { scrollSpeedX: 0.02, scrollSpeedY: 0.01, correction: { x: 0.2, y: 0.1 }, zoom: { x: 1, y: 1.25 } };
    const stored = structuredClone(extras);
    const c = new RVDriveTextureScrolling(new Object3D());
    applySchema(c as unknown as Record<string, unknown>, RVDriveTextureScrolling.schema, extras);
    expect([c.scrollSpeedX, c.scrollSpeedY, c.correction, c.zoom]).toEqual([0.02, -0.01, { x: 0.2, y: -0.1 }, { x: 1, y: 1.25 }]);
    expect(extras).toEqual(stored);
    // Re-applying the same stored values (undo / redo / reload) never flips twice.
    applySchema(c as unknown as Record<string, unknown>, RVDriveTextureScrolling.schema, extras);
    expect([c.scrollSpeedY, c.correction.y]).toEqual([-0.01, -0.1]);
    // Save -> load: the GLB carries the Unity values verbatim.
    const node = new Object3D(); node.name = 'Foil';
    node.userData.realvirtual = { [TYPE]: extras };
    const scene = new Scene(); scene.add(node);
    const glb = await new GLTFExporter().parseAsync(scene, { binary: true }) as ArrayBuffer;
    const back = (await new GLTFLoader().parseAsync(glb, '')).scene.getObjectByName('Foil')!;
    expect(back.userData.realvirtual[TYPE]).toEqual(stored);
  });
});

describe('9.7 declarations', () => {
  it('web-only fields and the reference bake target are declared', () => {
    expect(WEB_ONLY_FIELDS.filter((f) => f.component === TYPE).map((f) => f.field).sort())
      .toEqual(['ScrollMaterialName', 'StaticFaceAxis']);
    expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component: TYPE, field: 'drive', kind: 'ref', bakeTarget: 'merge' });
  });
});
