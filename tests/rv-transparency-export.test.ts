// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { MeshStandardMaterial, type Material, type Mesh, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { withAuthoredComponentMaterials } from '../src/core/engine/rv-authored-materials';
import { withAuthoredScrollTargets } from '../src/core/engine/rv-texture-scroll';
import { RVLamp } from '../src/core/engine/rv-lamp';
import { LampManager } from '../src/core/engine/rv-lamp-manager';
import { constructComponentOnNode } from '../src/core/engine/rv-scene-loader';
import { materials, printedMaterial, transparencyFixture } from './helpers/transparency-fixture';
import { transparencyLampFixture } from './helpers/transparency-lamp-fixture';

/** Calls the production scene-store method; only unrelated document plumbing is stubbed. */
export function exportRunningScene(h: Awaited<ReturnType<typeof transparencyFixture>>): Promise<Uint8Array> {
  const store = {
    _workspace: {}, onlineLibraryCopyRefusal: () => null,
    _viewer: { currentModelRoot: h.template, lastLoadResult: { composition: { frames: [] } }, markRenderDirty: h.dirty },
  };
  return SceneStore.prototype.exportSceneGlb.call(store as unknown as SceneStore, { embedReferences: true });
}

async function reloadedPanel(bytes: ArrayBuffer | Uint8Array): Promise<MeshStandardMaterial> {
  const data = bytes instanceof Uint8Array ? bytes.slice().buffer as ArrayBuffer : bytes;
  const scene = (await new GLTFLoader().parseAsync(data, '')).scene;
  return (scene.getObjectByName('Panel') as Mesh).material as MeshStandardMaterial;
}

function exportedMaterial(material: Material) {
  return {
    opacity: material.opacity, transparent: material.transparent, depthWrite: material.depthWrite,
    alphaTest: material.alphaTest, emissive: (material as MeshStandardMaterial).emissive?.toArray(),
    emissiveIntensity: (material as MeshStandardMaterial).emissiveIntensity,
  };
}

async function exportedMeshes(bytes: ArrayBuffer | Uint8Array) {
  const data = bytes instanceof Uint8Array ? bytes.slice().buffer as ArrayBuffer : bytes;
  const scene = (await new GLTFLoader().parseAsync(data, '')).scene;
  const meshes: Record<string, { materialCount: number; materials: ReturnType<typeof exportedMaterial>[] }> = {};
  scene.traverse((node: Object3D) => {
    if (!(node as Mesh).isMesh) return;
    const list = materials(node as Mesh);
    meshes[node.name] = { materialCount: list.length, materials: list.map(exportedMaterial) };
  });
  return meshes;
}

describe('Transparency authored export', () => {
  it('does not reinstall a disposed Lamp clone when a pending export restores its materials', async () => {
    const { h, mesh, authored, lamp } = await transparencyLampFixture(false);
    const runtime = mesh.material as MeshStandardMaterial;
    const disposeLamp = vi.spyOn(runtime, 'dispose');
    const scroll = withAuthoredScrollTargets(h.template);
    const shield = withAuthoredComponentMaterials(h.template);
    try {
      expect(h.panel.material).toBe(h.original);
      expect(mesh.material).toBe(runtime);
      lamp.dispose();
      expect(disposeLamp).toHaveBeenCalledTimes(1);
      expect(mesh.material).toBe(authored);
      h.set(false);
    } finally { shield.restore(() => scroll.restore()); }
    expect(mesh.material).toBe(authored);
    expect(mesh.material).not.toBe(runtime);
    shield.restore(); h.manager.update();
    expect(mesh.material).toBe(authored);
    expect(disposeLamp).toHaveBeenCalledTimes(1);
    lamp.dispose(); h.dispose();
  });

  it.each([
    ['asset', false], ['asset', true], ['scene', false], ['scene', true],
  ] as const)('%s export is identical per mesh with Transparency TRUE and FALSE and a skipped Lamp (late: %s)', async (path, late) => {
    const { h, mesh, lamp, optical: priorLampMaterial } = await transparencyLampFixture(late);
    const runtimePanel = h.panel.material;
    const runtimeLamp = mesh.material;
    const optical = materials(h.panel).map(exportedMaterial);
    if (late) for (const material of Array.isArray(priorLampMaterial) ? priorLampMaterial : [priorLampMaterial]) {
      optical.push(exportedMaterial(material));
    }
    const save = () => path === 'asset' ? exportAssetGlb(h.template) : exportRunningScene(h);
    const transparent = await exportedMeshes(await save());
    expect(h.panel.material).toBe(runtimePanel); expect(mesh.material).toBe(runtimeLamp);
    expect((mesh.material as MeshStandardMaterial).emissiveIntensity).toBeGreaterThan(0);
    h.set(false);
    const solid = await exportedMeshes(await save());
    expect(Object.keys(solid).sort()).toEqual(['LampPanel', 'Neighbour', 'Panel']);
    expect(transparent).toEqual(solid);
    for (const saved of Object.values(transparent)) {
      expect(saved.materialCount).toBeGreaterThan(0);
      for (const material of saved.materials) expect(optical).not.toContainEqual(material);
    }
    lamp.dispose(); h.dispose();
  });

  it('asset export writes the authored look and preserves the live clone', async () => {
    const h = await transparencyFixture(); h.set(true);
    const runtime = h.panel.material;
    const saved = await reloadedPanel(await exportAssetGlb(h.template));
    expect(saved.opacity).toBeCloseTo(0.8); expect(saved.transparent).toBe(false);
    expect(saved.depthWrite).toBe(true); expect(h.panel.material).toBe(runtime);
    h.dispose();
  });

  it.each([false, true])('scene export shields after scrolling (late scroller: %s)', async (late) => {
    const h = await transparencyFixture({ material: printedMaterial(), ready: false });
    const scroller = late ? null : h.scroll();
    h.component.onSceneReady(h.ctx); h.set(true);
    const active = scroller ?? h.scroll(); h.manager.update();
    h.drive.currentPosition = 20; h.scrollManager.update();
    const runtime = h.panel.material;
    const saved = await reloadedPanel(await exportRunningScene(h));
    expect(saved.opacity).toBe(1); expect(saved.transparent).toBe(false);
    expect(saved.map!.offset.x).toBe(0); expect(h.panel.material).toBe(runtime);
    active.dispose(); h.dispose();
  });

  it('authoring never applies or registers transparency, including live configuration edits', async () => {
    const h = await transparencyFixture({ authoring: true });
    const clone = vi.spyOn(materials(h.panel)[0], 'clone');
    h.set(true); h.component.Opacity = 0.5; h.component.reapplyConfig();
    expect(h.panel.material).toBe(h.original); expect(h.manager.size).toBe(0);
    expect(h.reapply.size).toBe(0); expect(clone).not.toHaveBeenCalled();
    const saved = await reloadedPanel(await exportAssetGlb(h.template));
    expect(saved.opacity).toBeCloseTo(0.8); h.dispose();
  });

  it('leaves the existing Lamp export unchanged alongside the generic walk', async () => {
    const h = await transparencyFixture();
    const lamp = constructComponentOnNode({ ...h.deps, lampManager: new LampManager() }, h.neighbour, 'Lamp', { LampOn: true }) as RVLamp;
    h.set(true);
    const runtime = h.neighbour.material;
    expect((runtime as MeshStandardMaterial).emissiveIntensity).toBeGreaterThan(0);
    const glb = await exportAssetGlb(h.template);
    const scene = (await new GLTFLoader().parseAsync(glb, '')).scene;
    const saved = (scene.getObjectByName('Neighbour') as Mesh).material as MeshStandardMaterial;
    expect(h.neighbour.material).toBe(runtime);
    h.set(false);
    const baseline = await exportedMeshes(await exportAssetGlb(h.template));
    expect(exportedMaterial(saved)).toEqual(baseline.Neighbour.materials[0]);
    expect(h.neighbour.material).toBe(runtime);
    lamp.dispose(); h.dispose();
  });

  it('restores borrowed materials on a failed export and defers frame enforcement during the shield', async () => {
    const h = await transparencyFixture(); h.set(true); h.manager.update();
    const runtime = h.panel.material;
    const scroll = withAuthoredScrollTargets(h.template);
    const shield = withAuthoredComponentMaterials(h.template);
    try {
      expect(h.panel.material).toBe(h.original);
      expect(h.manager.update()).toBe(false);
      throw new Error('serializer failed');
    } catch (error) { expect((error as Error).message).toBe('serializer failed'); }
    finally { shield.restore(); scroll.restore(); }
    expect(h.panel.material).toBe(runtime);
    shield.restore(); expect(h.panel.material).toBe(runtime); h.dispose();
  });

  it.each(['false', 'dispose', 'config'])('does not resurrect a stale scroll-layer clone after an export-time %s', async (action) => {
    const h = await transparencyFixture({ material: printedMaterial(), ready: false });
    const scroller = h.scroll(); h.component.onSceneReady(h.ctx); h.set(true); h.manager.update();
    const scroll = withAuthoredScrollTargets(h.template);
    const shield = withAuthoredComponentMaterials(h.template);
    if (action === 'false') h.set(false);
    else if (action === 'dispose') h.component.dispose();
    else { h.component.Opacity = 0.6; h.component.reapplyConfig(); }
    shield.restore(() => scroll.restore());
    if (action === 'config') expect(materials(h.panel)[0].opacity).toBeCloseTo(0.6);
    else expect(materials(h.panel)[0].transparent).toBe(false);
    expect(h.manager.size).toBe(action === 'config' ? 1 : 0);
    scroller.dispose(); h.dispose();
  });
});
