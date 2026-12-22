// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2333 Phase 1 — DriveTextureScrolling in a running viewer (tests 9.9, 9.10):
 *
 *  - 9.9 lazy loading (plugins 9): a model without the component never loads the
 *    body; a component that exists ONLY in a placement gets its `keep` role in the
 *    placement bake (eager capability) and its body through `component:` activation;
 *  - 9.10 pending reference (node-identity 8): a drive inside a placement that is
 *    still loading is waited for — no missing-drive problem, exactly one activation
 *    once it materialises; a drive that really does not exist is one problem.
 *
 * Deliberately NO static import of rv-drive-texture-scrolling — this file must see
 * the body unloaded (vitest browser mode isolates test files).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, DataTexture, Group, Mesh, MeshStandardMaterial, Object3D, RGBAFormat, type Texture } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { getRegisteredFactories } from '../src/core/engine/rv-component-registry';
import { isChunkMesh } from '../src/core/engine/rv-node-classification';
import { getProblems, resetProblemsForTests, TEXTURE_SCROLL_NO_DRIVE_CODE } from '../src/core/hmi/problems-store';
import { DRIVE_TEXTURE_SCROLLING_FEATURE } from '../src/features/drive-texture-scrolling.register';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { group, withComponent } from './fixtures/bake-fixture';

const TYPE = 'DriveTextureScrolling';
const FOIL_URL = 'blob:rv-test/dts-foil.glb';
const DRIVE_URL = 'blob:rv-test/dts-drive.glb';
const DRIVE_ID = 'nid-film-drive';

interface ScrollerLike { active: boolean; activations: number; maps: readonly Texture[]; node: Object3D }

function printed(name: string): Mesh {
  const tex = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, RGBAFormat);
  tex.needsUpdate = true;
  const m = new Mesh(new BoxGeometry(1, 0.01, 1), new MeshStandardMaterial({ map: tex }));
  m.name = name;
  return m;
}

/** An asset: FilmDrive (Drive, NodeId) + Foil (DriveTextureScrolling → FilmDrive by address) → Film (printed). */
function foilAsset(): Group {
  const root = group('FoilUnit');
  const drive = withComponent(group('FilmDrive'), 'Drive', { Direction: 'LinearX', TargetSpeed: 100 });
  setNodeId(drive, DRIVE_ID);
  drive.add(new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshStandardMaterial({ color: 0x777777 })));
  root.add(drive);
  const foil = withComponent(group('Foil'), TYPE, {
    drive: { type: 'ComponentReference', address: `#${DRIVE_ID}`, componentType: 'realvirtual.Drive' },
    scrollSpeedY: 0.01,
  });
  foil.add(printed('Film'));
  root.add(foil);
  return root;
}

/** An asset that is only a drive with a known NodeId. */
function driveAsset(): Group {
  const root = group('DriveUnit');
  const drive = withComponent(group('FilmDrive'), 'Drive', { Direction: 'LinearX', TargetSpeed: 100 });
  setNodeId(drive, DRIVE_ID);
  drive.add(new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshStandardMaterial({ color: 0x777777 })));
  root.add(drive);
  return root;
}

function reference(name: string, id: string, url: string): Object3D {
  const n = new Object3D();
  n.name = name;
  setNodeId(n, id);
  setAssetReference(n, { assetId: `cat:${id}`, path: url });
  setPlacementMeta(n, {});
  return n;
}

function useFakeLoader(h: TestViewerHandle, gate?: Promise<void>): void {
  const loader = {
    loadAsync: async (url: string): Promise<{ scene: Group }> => {
      if (gate) await gate;
      return { scene: url === DRIVE_URL ? driveAsset() : foilAsset() };
    },
  } as unknown as GLTFLoader;
  h.viewer.placements.setModelCache(new ModelCache(loader, {
    uber: () => h.viewer.placementUberMaterial,
    isWebGPU: () => h.viewer.isWebGPU,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
  }));
}

function scrollers(h: TestViewerHandle): ScrollerLike[] {
  return h.viewer.registry!.getAll<ScrollerLike>(TYPE).map((r) => r.instance);
}

const noDrive = () => getProblems().filter((p) => p.code === TEXTURE_SCROLL_NO_DRIVE_CODE);

let handle: TestViewerHandle | null = null;
afterEach(() => { handle?.dispose(); handle = null; resetProblemsForTests(); });

describe('9.9 lazy loading', () => {
  it('no component, no body; a component only in a placement gets its keep role and its body', async () => {
    const h = await createTestViewer('webgl', { desRunner: false });
    handle = h;
    useFakeLoader(h);
    expect(h.viewer.features.isDeclared(DRIVE_TEXTURE_SCROLLING_FEATURE)).toBe(true);

    // A model without the component: the body is never loaded.
    const plain = group('Plain');
    plain.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0x336699 })));
    await h.viewer.loadModel('plain.glb', { data: await objectToGlb(plain) });
    await h.viewer.whenSceneReady();
    expect(h.viewer.features.isActive(DRIVE_TEXTURE_SCROLLING_FEATURE)).toBe(false);
    expect(getRegisteredFactories().has(TYPE)).toBe(false);

    // The component exists ONLY in a placed asset.
    const layout = group('Layout');
    layout.add(reference('Foil_1', 'plc-foil-1', FOIL_URL));
    await h.viewer.loadModel('layout.glb', { data: await objectToGlb(layout) });
    await h.viewer.whenSceneReady();
    expect(h.viewer.features.isActive(DRIVE_TEXTURE_SCROLLING_FEATURE)).toBe(true);
    expect(getRegisteredFactories().has(TYPE)).toBe(true);
    const [c] = scrollers(h);
    expect(c, 'the placed component was built').toBeTruthy();
    const film = c.node.getObjectByName('Film') as Mesh;
    expect(film.isMesh && !isChunkMesh(film), 'the placement bake kept the printed mesh').toBe(true);
    expect(c.active).toBe(true);
    expect(h.viewer.textureScrollManager.size).toBe(1);
    const drive = h.viewer.drives.find((d) => d.node.name === 'FilmDrive')!;
    drive.currentPosition = 30;
    expect(h.viewer.textureScrollManager.update()).toBe(true);
    expect(c.maps[0].offset.y).toBeCloseTo(0.7, 6); // Unity +0.01/mm -> glTF -0.3, wrapped

    // Reset: the print returns with the drive.
    drive.currentPosition = 0;
    h.viewer.textureScrollManager.resetAll();
    expect(c.maps[0].offset.y).toBeCloseTo(0, 6);

    // A model change clears the scrollers and restores the originals.
    await h.viewer.loadModel('plain-again.glb', { data: await objectToGlb(plain) });
    expect(h.viewer.textureScrollManager.size).toBe(0);
  });
});

describe('9.10 pending drive reference', () => {
  it('a drive in a placement that is still loading: no problem, exactly one activation once it is there', async () => {
    const h = await createTestViewer('webgl', { desRunner: false });
    handle = h;
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    useFakeLoader(h, gate);
    const doc = group('Machine');
    doc.add(reference('Drive_1', 'plc-drive-1', DRIVE_URL));
    const foil = withComponent(group('Foil'), TYPE, {
      drive: { type: 'ComponentReference', address: `plc-drive-1#${DRIVE_ID}`, componentType: 'realvirtual.Drive' },
      scrollSpeedY: 0.01,
    });
    foil.add(printed('Film'));
    doc.add(foil);
    await h.viewer.loadModel('machine.glb', { data: await objectToGlb(doc) });
    const early = scrollers(h)[0];
    if (early) expect(early.active).toBe(false);
    expect(noDrive(), 'a pending drive is not missing').toEqual([]);
    open();
    await h.viewer.whenSceneReady();
    const [c] = scrollers(h);
    expect(c.active).toBe(true);
    expect(c.activations).toBe(1);
    expect(noDrive()).toEqual([]);
  });

  it('a drive that does not exist is one problem', async () => {
    const h = await createTestViewer('webgl', { desRunner: false });
    handle = h;
    useFakeLoader(h);
    const doc = group('Machine');
    const foil = withComponent(group('Foil'), TYPE, {
      drive: { type: 'ComponentReference', address: '#nid-no-such-drive', componentType: 'realvirtual.Drive' },
      scrollSpeedY: 0.01,
    });
    foil.add(printed('Film'));
    doc.add(foil);
    await h.viewer.loadModel('broken.glb', { data: await objectToGlb(doc) });
    await h.viewer.whenSceneReady();
    const [c] = scrollers(h);
    expect(c.active).toBe(false);
    expect(noDrive()).toHaveLength(1);
    h.viewer.clearModel();
    expect(noDrive()).toEqual([]);
  });
});
