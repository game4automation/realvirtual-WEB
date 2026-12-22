// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * QUICKFIX demo 2026-12-18 (6.11.4, plan-2841 replaces it): the process opt-ins on Pipe and
 * ResourceTank. Without an opt-in a model must behave exactly like 6.11.3 (Contoso gets the same
 * build): mesh UVs untouched, default ring colour and tank presets, no authoring switch, no MU
 * lifecycle listener, spawned copies left as they were. With the opt-ins: axis path UVs, product
 * colour, translucent hull, own fill per MU copy (carried by the vessel, innermost MU owns it).
 */

import { describe, it, expect } from 'vitest';
import { BoxGeometry, CylinderGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3, type BufferGeometry, type Material } from 'three';
import { RVPipe } from '../src/core/engine/rv-pipe';
import { RVTank } from '../src/core/engine/rv-tank';
import '../src/core/engine/rv-pump';
import { PipeFlowManager, RING_COLOR } from '../src/core/engine/rv-pipe-flow';
import { TankFillManager } from '../src/core/engine/rv-tank-fill';
import { getCapabilities, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { emitLogicalSpawn, emitLogicalConsume, emitSimReset, type LogicalMU } from '../src/core/engine/rv-mu-lifecycle-hooks';
import { pairCloneWithTemplate } from '../src/core/engine/rv-runtime-clone';
import { createMUGrow } from '../src/core/engine/rv-mu-dissolve';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import modelLoadSource from '../src/core/viewer/rv-viewer-model-load.ts?raw';

const NO_RENDERER = {};
const BASE_FILL = 0x2266cc; // DEFAULT_LIQUID of 6.11.3
const BASE_FILL_OPACITY = 0.45;

function pipeNode(name: string, extras: Record<string, unknown>, geometry: BufferGeometry = new CylinderGeometry(0.05, 0.05, 2, 12)) {
  const scene = new Scene();
  const node = new Object3D();
  node.name = name;
  const mesh = new Mesh(geometry, new MeshBasicMaterial());
  mesh.name = `${name}_mesh`;
  node.add(mesh);
  scene.add(node);
  scene.updateMatrixWorld(true);
  new RVPipe(node, extras);
  return { scene, node, mesh };
}

function tankNode(name: string, extras: Record<string, unknown>, parent?: Object3D) {
  const node = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ color: 0x888888 }));
  node.name = name;
  (parent ?? new Scene()).add(node);
  node.updateMatrixWorld(true);
  new RVTank(node, extras);
  return node;
}

function mu(id: number, node: Object3D, ended = false): LogicalMU {
  return { id, node, isInstanced: false, logicalLifecycleEnded: ended };
}

function markMu(node: Object3D): void {
  node.userData.realvirtual = { ...(node.userData.realvirtual ?? {}), MU: {} };
}

describe('old model without the new fields (exactly 6.11.3)', () => {
  it('Pipe, Tank and Pump get no authoring switch', () => {
    for (const type of ['Pipe', 'ResourceTank', 'Tank', 'Pump']) {
      expect(getCapabilities(type).authorable, type).toBe(false);
    }
  });

  it('pipe: mesh UVs, overlay geometry and default ring colour unchanged even for resourceName Cola', () => {
    const { node, mesh } = pipeNode('P1', { resourceName: 'Cola', flowRate: 1 });
    const uvBefore = Array.from(mesh.geometry.attributes.uv.array);
    const m = new PipeFlowManager([node], false);
    m.update(0.1);
    const overlay = m.entries[0].overlay;
    expect(overlay.geometry).toBe(mesh.geometry);
    expect(Array.from(mesh.geometry.attributes.uv.array)).toEqual(uvBefore);
    expect((overlay.material as MeshBasicMaterial).color.getHex()).toBe(RING_COLOR);
    m.resetAllRingColors();
    expect((overlay.material as MeshBasicMaterial).color.getHex()).toBe(RING_COLOR);
    m.dispose();
  });

  it('pipe: a mesh without UVs still gets no overlay', () => {
    const geo = new CylinderGeometry(0.05, 0.05, 2, 12);
    geo.deleteAttribute('uv'); // a real 3D pipe body without UVs (findPipeMesh ignores zero-volume meshes)
    const { node } = pipeNode('P2', {}, geo);
    const m = new PipeFlowManager([node], false);
    expect(m.entries.length).toBe(0);
    m.dispose();
  });

  it('tank: resourceName Cola keeps the base preset (colour, opacity) and the hull material', () => {
    const tank = tankNode('T', { capacity: 10, amount: 5, resourceName: 'Cola' });
    const hull = tank.material;
    const m = new TankFillManager([tank], NO_RENDERER);
    const fill = m.entries[0].overlay.material as MeshBasicMaterial;
    expect(fill.color.getHex()).toBe(BASE_FILL);
    expect(fill.opacity).toBeCloseTo(BASE_FILL_OPACITY, 5);
    expect(tank.material).toBe(hull);
    m.resetAllFillColors();
    expect(fill.color.getHex()).toBe(BASE_FILL);
    m.dispose();
    expect(tank.material).toBe(hull);
  });

  it('no MU lifecycle listener without fillDataPath: a spawn changes neither the MU nor the copy', () => {
    const scene = new Scene();
    const template = new Object3D(); scene.add(template);
    const tank = tankNode('Tank', { capacity: 100, amount: 60 }, template);
    const m = new TankFillManager([tank], NO_RENDERER);
    const scope = {};
    m.attachMuLifecycle(scope, { getPlugin: () => undefined });
    const clone = template.clone();
    pairCloneWithTemplate(clone, template);
    const spawned = mu(1, clone, true);
    emitLogicalSpawn(scope, spawned, template);
    expect(spawned.logicalLifecycleEnded).toBe(true); // no hook installed: the emitter returned early
    expect(clone.children.length).toBe(3); // tank + copied fill overlay + line, as in 6.11.3
    expect(m.entries.length).toBe(1);
    m.dispose();
  });
});

describe('Pipe opt-ins', () => {
  it('flowAlongAxis builds own path UVs along the longest scaled axis and leaves the mesh alone', () => {
    const { node, mesh } = pipeNode('P3', { flowAlongAxis: true });
    mesh.scale.set(1, 3, 1); // 2 m cylinder along Y, scaled to 6 m
    node.parent!.updateMatrixWorld(true);
    const uvBefore = Array.from(mesh.geometry.attributes.uv.array);
    const m = new PipeFlowManager([node], false);
    const geo = m.entries[0].overlay.geometry;
    expect(geo).not.toBe(mesh.geometry);
    const u = geo.attributes.uv;
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < u.count; i++) { min = Math.min(min, u.getX(i)); max = Math.max(max, u.getX(i)); }
    expect(min).toBeCloseTo(0, 5);
    expect(max).toBeCloseTo(6, 5);
    expect(Array.from(mesh.geometry.attributes.uv.array)).toEqual(uvBefore);
    m.dispose();
  });

  it('flowAlongAxis also covers a mesh without UVs', () => {
    const geo = new CylinderGeometry(0.05, 0.05, 2, 12);
    geo.deleteAttribute('uv');
    const { node, mesh } = pipeNode('P4', { flowAlongAxis: true }, geo);
    const m = new PipeFlowManager([node], false);
    expect(m.entries.length).toBe(1);
    expect(m.entries[0].overlay.geometry.attributes.uv).toBeDefined();
    expect(mesh.geometry.attributes.uv).toBeUndefined(); // the mesh itself stays without UVs
    m.dispose();
  });

  it('ringColorFromResource colours by product, follows setResource and survives a reset', () => {
    const { node } = pipeNode('P5', { resourceName: 'cola', ringColorFromResource: true });
    const m = new PipeFlowManager([node], false);
    const mat = m.entries[0].overlay.material as MeshBasicMaterial;
    expect(mat.color.getHex()).toBe(0x8a4b20);
    m.setRingColor(node, 0x123456);
    m.resetAllRingColors();
    expect(mat.color.getHex()).toBe(0x8a4b20);
    (node.userData._rvComponentInstance as RVPipe).setResource('water');
    m.update(0.1);
    expect(mat.color.getHex()).toBe(0x66ccff);
    m.dispose();
  });
});

describe('ResourceTank opt-ins', () => {
  it('vesselOpacity < 1 uses an own transparent hull clone and the product preset; dispose restores the original', () => {
    const tank = tankNode('T', { capacity: 10, amount: 5, vesselOpacity: 0.5, resourceName: 'cola' });
    const original = tank.material;
    const m = new TankFillManager([tank], NO_RENDERER);
    expect(tank.material).not.toBe(original);
    expect((tank.material as MeshBasicMaterial).opacity).toBeCloseTo(0.5, 5);
    expect((m.entries[0].overlay.material as MeshBasicMaterial).color.getHex()).toBe(0x3b1a0a);
    m.dispose();
    expect(tank.material).toBe(original);
  });

  it('an uber-baked hull keeps its shared material; vesselOpacity still opts into the product preset', () => {
    const tank = tankNode('T', { capacity: 10, amount: 5, vesselOpacity: 0.5, resourceName: 'cola' });
    tank.geometry.setAttribute('rmPacked', tank.geometry.getAttribute('uv').clone());
    const original = tank.material;
    const m = new TankFillManager([tank], NO_RENDERER);
    expect(tank.material).toBe(original);
    expect((m.entries[0].overlay.material as MeshBasicMaterial).color.getHex()).toBe(0x3b1a0a);
    m.dispose();
    expect(tank.material).toBe(original);
  });

  it('a hull material array replaced in one slot keeps the foreign slot and restores ours', () => {
    const tank = tankNode('T', { capacity: 10, amount: 5, vesselOpacity: 0.5 }) as unknown as Mesh<BufferGeometry, Material[]>;
    const a = new MeshBasicMaterial(); const b = new MeshBasicMaterial();
    tank.material = [a, b];
    const m = new TankFillManager([tank], NO_RENDERER);
    const foreign = new MeshBasicMaterial();
    tank.material[1] = foreign;
    m.dispose();
    const after = tank.material;
    expect(after[0]).toBe(a);
    expect(after[1]).toBe(foreign);
  });
});

describe('Fill per spawned MU copy (fillDataPath)', () => {
  function setup(extras: Record<string, unknown>, muData?: (id: number, path: string) => unknown) {
    const scene = new Scene();
    const template = new Object3D(); template.name = 'MU_IBC'; scene.add(template);
    markMu(template);
    const tank = tankNode('Tank', extras, template);
    scene.updateMatrixWorld(true);
    const m = new TankFillManager([tank], NO_RENDERER);
    const scope = {};
    const host = { getPlugin: (id: string) => (id === 'mu-data-runtime' && muData ? { handle: { active: true, store: { get: muData } } } : undefined) };
    m.attachMuLifecycle(scope, host);
    const spawn = (id: number) => {
      const clone = template.clone();
      pairCloneWithTemplate(clone, template);
      scene.add(clone);
      scene.updateMatrixWorld(true);
      emitLogicalSpawn(scope, mu(id, clone), template);
      return clone;
    };
    return { scene, template, tank, m, scope, spawn };
  }

  it('a copy keeps the template amount without MU data, follows `fill` when present', () => {
    const data = new Map<number, number>();
    const { m, spawn, template } = setup({ capacity: 100, amount: 60, fillDataPath: 'fill' }, (id, path) => (path === 'fill' ? data.get(id) : undefined));
    const clone = spawn(7);
    const own = m.entries.filter((e) => e.owned);
    expect(own.length).toBe(1);
    const tplUuid = template.children[0].uuid;
    let copied = 0;
    clone.traverse((n) => { if (n.userData._tankFillOverlayOf === tplUuid) copied++; });
    expect(copied).toBe(0); // copied template overlays are gone
    m.update();
    expect(own[0].lastFraction).toBeCloseTo(0.6, 5);
    data.set(7, 80);
    m.update();
    expect(own[0].lastFraction).toBeCloseTo(0.8, 5);
    expect((own[0].node.userData._rvTank as { amount: number }).amount).toBe(60); // display only, never written
    m.dispose();
  });

  it('consume removes the copy entry and its overlays; reset removes all copies', () => {
    const { m, spawn, scope } = setup({ capacity: 100, amount: 0, fillDataPath: 'fill' });
    const c1 = spawn(1);
    spawn(2);
    expect(m.entries.filter((e) => e.owned).length).toBe(2);
    const entry1 = m.entries.find((e) => e.muId === 1)!;
    emitLogicalConsume(scope, mu(1, c1));
    expect(m.entries.some((e) => e.muId === 1)).toBe(false);
    expect(entry1.overlay.parent).toBeNull();
    emitSimReset(scope);
    expect(m.entries.filter((e) => e.owned).length).toBe(0);
    expect(m.entries.length).toBe(1); // the template entry survives
    m.dispose();
  });

  it('a throwing MU data store never breaks the tick', () => {
    const { m, spawn } = setup({ capacity: 100, amount: 50, fillDataPath: 'fill' }, () => { throw new Error('MU_DATA_UNKNOWN_FIELD'); });
    spawn(3);
    expect(() => m.update()).not.toThrow();
    expect(m.entries.find((e) => e.owned)!.lastFraction).toBeCloseTo(0.5, 5);
    m.dispose();
  });

  it('H-03: the vessel as MU root carries its fill when the MU moves', () => {
    const scene = new Scene();
    const template = tankNode('Bottle', { capacity: 1, amount: 0.5, fillDataPath: 'fill' }, scene);
    markMu(template);
    scene.updateMatrixWorld(true);
    const m = new TankFillManager([template], NO_RENDERER);
    const scope = {};
    m.attachMuLifecycle(scope, { getPlugin: () => undefined });
    const clone = template.clone();
    pairCloneWithTemplate(clone, template);
    scene.add(clone);
    scene.updateMatrixWorld(true);
    emitLogicalSpawn(scope, mu(5, clone), template);
    const own = m.entries.find((e) => e.owned)!;
    expect(own.overlay.parent).toBe(clone);
    clone.position.set(3, 0, 0);
    scene.updateMatrixWorld(true);
    const p = own.overlay.getWorldPosition(new Vector3());
    expect(p.x).toBeCloseTo(3, 5);
    m.update();
    expect(own.lastFraction).toBeCloseTo(0.5, 5);
    m.dispose();
  });

  it('H-04: palette with bottle MUs — the palette spawn takes no tank, the bottle spawn exactly one', () => {
    const scene = new Scene();
    const palette = new Object3D(); palette.name = 'Palette'; markMu(palette); scene.add(palette);
    const bottle = new Object3D(); bottle.name = 'BottleMU'; markMu(bottle); palette.add(bottle);
    const tank = tankNode('BottleTank', { capacity: 1, amount: 0.2, fillDataPath: 'fill' }, bottle);
    scene.updateMatrixWorld(true);
    const m = new TankFillManager([tank], NO_RENDERER);
    const scope = {};
    m.attachMuLifecycle(scope, { getPlugin: () => undefined });
    const paletteCopy = palette.clone();
    pairCloneWithTemplate(paletteCopy, palette);
    scene.add(paletteCopy);
    scene.updateMatrixWorld(true);
    emitLogicalSpawn(scope, mu(10, paletteCopy), palette);
    expect(m.entries.filter((e) => e.owned).length).toBe(0);
    const bottleCopy = paletteCopy.children[0];
    emitLogicalSpawn(scope, mu(11, bottleCopy), bottle);
    const own = m.entries.filter((e) => e.owned);
    expect(own.length).toBe(1);
    expect(own[0].muId).toBe(11);
    emitLogicalSpawn(scope, mu(11, bottleCopy), bottle); // a repeated spawn never stacks a second entry
    expect(m.entries.filter((e) => e.owned).length).toBe(1);
    m.dispose();
  });

  function spawnSetup(extras: Record<string, unknown>, muData?: (id: number, path: string) => unknown) {
    const scene = new Scene();
    const template = new Object3D(); template.name = 'MU'; markMu(template); scene.add(template);
    const tank = tankNode('Tank', extras, template);
    scene.updateMatrixWorld(true);
    const m = new TankFillManager([tank], NO_RENDERER);
    const scope = {};
    m.attachMuLifecycle(scope, { getPlugin: (id: string) => (id === 'mu-data-runtime' && muData ? { handle: { active: true, store: { get: muData } } } : undefined) });
    const clone = template.clone();
    pairCloneWithTemplate(clone, template);
    scene.add(clone);
    scene.updateMatrixWorld(true);
    emitLogicalSpawn(scope, mu(21, clone), template);
    return { scene, clone, m, scope, own: m.entries.find((e) => e.owned)! };
  }

  it('H-01: a bottle MU whose vessel is the inner MU root carries its overlays; no copy stays behind', () => {
    const scene = new Scene();
    const palette = new Object3D(); palette.name = 'Palette'; markMu(palette); scene.add(palette);
    const bottle = tankNode('Bottle', { capacity: 1, amount: 0.4, fillDataPath: 'fill' }, palette);
    markMu(bottle);
    scene.updateMatrixWorld(true);
    const m = new TankFillManager([bottle], NO_RENDERER);
    const scope = {};
    m.attachMuLifecycle(scope, { getPlugin: () => undefined });
    const paletteCopy = palette.clone();
    pairCloneWithTemplate(paletteCopy, palette);
    scene.add(paletteCopy);
    scene.updateMatrixWorld(true);
    emitLogicalSpawn(scope, mu(30, paletteCopy), palette);
    const bottleCopy = paletteCopy.children[0];
    emitLogicalSpawn(scope, mu(31, bottleCopy), bottle);
    const own = m.entries.filter((e) => e.owned);
    expect(own.length).toBe(1);
    expect(own[0].overlay.parent).toBe(bottleCopy);
    let stale = 0;
    paletteCopy.traverse((n) => { if (n.userData._tankFillOverlayOf === bottle.uuid) stale++; });
    expect(stale).toBe(0);
    bottleCopy.position.set(0, 0, 2); // the bottle leaves the palette position: the fill goes along
    scene.updateMatrixWorld(true);
    expect(own[0].overlay.getWorldPosition(new Vector3()).z).toBeCloseTo(2, 5);
    m.dispose();
  });

  it('H-02: the spawn grow effect leaves fill and line materials alone (100 %, restore, consume during grow)', () => {
    const { clone, m, scope, own } = spawnSetup({ capacity: 100, amount: 100, fillDataPath: 'fill' });
    m.update();
    expect(own.lastFraction).toBeCloseTo(1, 5);
    const fillMat = own.overlay.material;
    const lineMat = own.line.material;
    const hullBefore = own.vessel.material;
    const grow = createMUGrow(clone, new Vector3(1, 0, 0), new Vector3(-1, 0, 0), 0.5, false);
    expect(own.vessel.material).not.toBe(hullBefore); // the effect is active on the hull
    expect(own.overlay.material).toBe(fillMat);
    expect(own.line.material).toBe(lineMat);
    emitLogicalConsume(scope, mu(21, clone)); // consume while the effect is active
    expect(() => grow.dispose()).not.toThrow();
    expect(own.vessel.material).toBe(hullBefore);
    m.dispose();
  });

  it('H-02: after the grow effect a full copy still shows its fill (no clipping lost)', () => {
    const { clone, m, own } = spawnSetup({ capacity: 100, amount: 100, fillDataPath: 'fill' });
    const grow = createMUGrow(clone, new Vector3(1, 0, 0), new Vector3(-1, 0, 0), 0.5, false);
    m.update();
    grow.dispose();
    m.update();
    expect(own.overlay.visible).toBe(true);
    expect((own.overlay.material as MeshBasicMaterial).clippingPlanes).toEqual([]);
    m.dispose();
  });

  it('M-02: clip bounds follow a vertical move without a manual matrix update', () => {
    const { clone, m, own } = spawnSetup({ capacity: 100, amount: 50, fillDataPath: 'fill' });
    m.update();
    const minY = own.bboxMinY;
    clone.position.y += 1; // no scene.updateMatrixWorld
    m.update();
    expect(own.bboxMinY).toBeCloseTo(minY + 1, 5);
    clone.rotation.z = Math.PI / 2; // tilted: the box spans a different height
    m.update();
    expect(own.bboxMaxY - own.bboxMinY).toBeGreaterThan(0);
    m.dispose();
  });

  it('M-03: opted-in overlays are never pick targets', () => {
    const { m, own } = spawnSetup({ capacity: 1, amount: 1, fillDataPath: 'fill' });
    expect(isPickableMesh(own.overlay)).toBe(false);
    expect(isPickableMesh(own.line)).toBe(false);
    m.dispose();
  });
});

describe('manager lifecycle (QUICKFIX M-04/M-05)', () => {
  it('M-04: fill and flow managers are disposed before the model subtree', () => {
    const managers = modelLoadSource.indexOf('this.v.tankFillManager.dispose()');
    const pipes = modelLoadSource.indexOf('this.v.pipeFlowManager.dispose()');
    const subtree = modelLoadSource.indexOf('disposeModelSubtree(root, {');
    expect(managers).toBeGreaterThan(0);
    expect(subtree).toBeGreaterThan(0);
    expect(managers).toBeLessThan(subtree);
    expect(pipes).toBeLessThan(subtree);
  });

  it('M-04: dispose frees every own material exactly once, a second dispose is a no-op', () => {
    const tank = tankNode('T', { capacity: 10, amount: 5, vesselOpacity: 0.5 });
    const m = new TankFillManager([tank], NO_RENDERER);
    const e = m.entries[0];
    let count = 0;
    for (const mat of [e.overlay.material as Material, e.line.material as Material, ...e.hullOwned]) mat.addEventListener('dispose', () => { count++; });
    m.dispose();
    m.dispose();
    expect(count).toBe(3);
  });

  it('M-05: a product colour change redraws even at zero flow', () => {
    const { node } = pipeNode('P7', { resourceName: 'cola', ringColorFromResource: true, flowRate: 0 });
    const m = new PipeFlowManager([node], false);
    expect(m.update(0.1)).toBe(false);
    (node.userData._rvComponentInstance as RVPipe).setResource('water');
    expect(m.update(0.1)).toBe(true);
    m.dispose();
  });
});

describe('Pipe flowSignal opt-in (flow follows the pump)', () => {
  /** A Cell root with a pipe and a PLCOutputFloat signal node, registered like a loaded model. */
  function flowWorld(pipeExtras: Record<string, unknown>, signalValue: number | boolean = 0) {
    const scene = new Scene();
    const root = new Object3D(); root.name = 'Cell'; scene.add(root);
    const registry = new NodeRegistry(); registry.registerNode('Cell', root);
    registry.registerScopeNames(root, ['Cell']); // the loader makes every model root a reference scope
    const store = new SignalStore();
    const sig = new Object3D(); sig.name = 'Pipe_Riser_Flow'; root.add(sig);
    registry.registerNode('Cell/Pipe_Riser_Flow', sig);
    store.register('Pipe_Riser_Flow', 'Cell/Pipe_Riser_Flow', signalValue, 'PLCOutputFloat');
    const node = new Object3D(); node.name = 'Pipe_Riser';
    node.add(new Mesh(new CylinderGeometry(0.05, 0.05, 2, 12), new MeshBasicMaterial()));
    root.add(node);
    registry.registerNode('Cell/Pipe_Riser', node);
    scene.updateMatrixWorld(true);
    new RVPipe(node, pipeExtras);
    registry.register('Pipe', 'Cell/Pipe_Riser', node);
    const m = new PipeFlowManager([node], false);
    return { node, store, registry, m };
  }
  const flowRef = { type: 'ComponentReference', path: 'Cell/Pipe_Riser_Flow', componentType: 'PLCOutputFloat' };

  it('schema: flowSignal is an empty PLCOutputFloat slot by default', () => {
    expect(loadSchemaFromSpec('Pipe').flowSignal).toMatchObject({ type: 'componentRef', signal: 'PLCOutputFloat' });
    const { node } = pipeNode('P8', { flowRate: 1 });
    expect((node.userData._rvComponentInstance as RVPipe).flowSignal ?? null).toBeNull();
  });

  it('without flowSignal the static flowRate stays in charge even with a signal source (6.11.3)', () => {
    const w = flowWorld({ flowRate: 1 }, 0);
    w.m.setFlowSignalSource(w.store, w.registry);
    expect(w.m.update(0.1)).toBe(true);
    expect(w.m.entries[0].lastFlowRate).toBe(1);
    w.m.dispose();
  });

  it('a wired flowSignal replaces flowRate: 0 stops the rings, a value restarts them, sign = direction', () => {
    const w = flowWorld({ flowRate: 1, flowSignal: flowRef }, 0);
    w.m.setFlowSignalSource(w.store, w.registry);
    expect(w.m.update(0.1)).toBe(false);
    expect(w.m.entries[0].lastFlowRate).toBe(0);
    w.store.set('Pipe_Riser_Flow', 1);
    expect(w.m.update(0.1)).toBe(true);
    expect(w.m.entries[0].lastFlowRate).toBe(1);
    w.store.set('Pipe_Riser_Flow', -2);
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(-2);
    w.store.set('Pipe_Riser_Flow', 0);
    expect(w.m.update(0.1)).toBe(true); // the stop redraws once ...
    expect(w.m.update(0.1)).toBe(false); // ... then nothing flows any more
    w.m.dispose();
  });

  it('a flowSignal naming a PLC input is refused (contract-signals 1): static flowRate', () => {
    const w = flowWorld({ flowRate: 1, flowSignal: flowRef }, 0);
    w.store.register('Pipe_Riser_In', 'Cell/Pipe_Riser_In', 0, 'PLCInputFloat');
    const sig = new Object3D(); sig.name = 'Pipe_Riser_In'; w.node.parent!.add(sig);
    w.registry.registerNode('Cell/Pipe_Riser_In', sig);
    (w.node.userData._rvComponentInstance as RVPipe).flowSignal = { type: 'ComponentReference', path: 'Cell/Pipe_Riser_In', componentType: 'PLCInputFloat' };
    w.m.setFlowSignalSource(w.store, w.registry);
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(1);
    w.m.dispose();
  });

  it('a flowSignal naming a text output is refused: static flowRate', () => {
    const w = flowWorld({ flowRate: 1 }, 0);
    w.store.register('Pipe_Riser_Txt', 'Cell/Pipe_Riser_Txt', 'on', 'PLCOutputText');
    const sig = new Object3D(); sig.name = 'Pipe_Riser_Txt'; w.node.parent!.add(sig);
    w.registry.registerNode('Cell/Pipe_Riser_Txt', sig);
    (w.node.userData._rvComponentInstance as RVPipe).flowSignal = { type: 'ComponentReference', path: 'Cell/Pipe_Riser_Txt', componentType: 'PLCOutputText' };
    w.m.setFlowSignalSource(w.store, w.registry);
    expect(w.m.entries[0].flowAddr).toBeNull();
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(1);
    w.m.dispose();
  });

  it('a missing local signal never binds the same-named output of another placement', () => {
    const scene = new Scene();
    const cell = new Object3D(); cell.name = 'Cell'; scene.add(cell);
    const registry = new NodeRegistry(); registry.registerNode('Cell', cell);
    registry.registerScopeNames(cell, ['Cell']);
    const store = new SignalStore();
    // Placement A: the pipe, without its own Pipe_Riser_Flow signal.
    const a = new Object3D(); a.name = 'Station_1'; cell.add(a);
    registry.registerNode('Cell/Station_1', a); registry.registerScopeNames(a, ['Station_1', 'Station']);
    const pipeNode = new Object3D(); pipeNode.name = 'Pipe_Riser';
    pipeNode.add(new Mesh(new CylinderGeometry(0.05, 0.05, 2, 12), new MeshBasicMaterial()));
    a.add(pipeNode); registry.registerNode('Cell/Station_1/Pipe_Riser', pipeNode);
    // Placement B: same template, it HAS the signal, and the pump runs.
    const b = new Object3D(); b.name = 'Station_2'; cell.add(b);
    registry.registerNode('Cell/Station_2', b); registry.registerScopeNames(b, ['Station_2', 'Station']);
    const sig = new Object3D(); sig.name = 'Pipe_Riser_Flow'; b.add(sig);
    registry.registerNode('Cell/Station_2/Pipe_Riser_Flow', sig);
    store.register('Pipe_Riser_Flow', 'Cell/Station_2/Pipe_Riser_Flow', 5, 'PLCOutputFloat');
    scene.updateMatrixWorld(true);
    new RVPipe(pipeNode, { flowRate: 1, flowSignal: { type: 'ComponentReference', path: 'Station/Pipe_Riser_Flow', componentType: 'PLCOutputFloat' } });
    registry.register('Pipe', 'Cell/Station_1/Pipe_Riser', pipeNode);
    const m = new PipeFlowManager([pipeNode], false);
    m.setFlowSignalSource(store, registry);
    expect(m.entries[0].flowAddr).toBeNull();
    m.update(0.1);
    expect(m.entries[0].lastFlowRate).toBe(1);
    m.dispose();
  });

  it('a suffix-index key of a foreign signal never binds a local node without its own signal', () => {
    const scene = new Scene();
    const cell = new Object3D(); cell.name = 'Cell'; scene.add(cell);
    const registry = new NodeRegistry(); registry.registerNode('Cell', cell);
    registry.registerScopeNames(cell, ['Cell']);
    const store = new SignalStore();
    const a = new Object3D(); a.name = 'Station_1'; cell.add(a);
    registry.registerNode('Cell/Station_1', a); registry.registerScopeNames(a, ['Station_1', 'Station']);
    // Local node of the same name exists, but carries no signal.
    const local = new Object3D(); local.name = 'Pipe_Riser_Flow'; a.add(local);
    registry.registerNode('Cell/Station_1/Pipe_Riser_Flow', local);
    const pipeNode = new Object3D(); pipeNode.name = 'Pipe_Riser';
    pipeNode.add(new Mesh(new CylinderGeometry(0.05, 0.05, 2, 12), new MeshBasicMaterial()));
    a.add(pipeNode); registry.registerNode('Cell/Station_1/Pipe_Riser', pipeNode);
    // A foreign signal whose path ENDS in the local address: buildIndex() maps that suffix to it.
    store.register('Foreign_Flow', 'Cell/Station_2/Cell/Station_1/Pipe_Riser_Flow', 5, 'PLCOutputFloat');
    store.buildIndex();
    expect(store.exactNameForPath('Cell/Station_1/Pipe_Riser_Flow')).toBe('Foreign_Flow'); // the trap exists
    scene.updateMatrixWorld(true);
    new RVPipe(pipeNode, { flowRate: 1, flowSignal: { type: 'ComponentReference', path: 'Cell/Station_1/Pipe_Riser_Flow', componentType: 'PLCOutputFloat' } });
    registry.register('Pipe', 'Cell/Station_1/Pipe_Riser', pipeNode);
    const m = new PipeFlowManager([pipeNode], false);
    m.setFlowSignalSource(store, registry);
    expect(m.entries[0].flowAddr).toBeNull();
    m.update(0.1);
    expect(m.entries[0].lastFlowRate).toBe(1);
    m.dispose();
  });

  it('only flowSignal is resolved: source and destination stay as loaded', () => {
    const src = { type: 'ComponentReference', path: 'Cell/Tank', componentType: 'ResourceTank' };
    const w = flowWorld({ flowRate: 1, flowSignal: flowRef, source: src }, 1);
    const pipe = w.node.userData._rvComponentInstance as RVPipe & { source?: unknown };
    const before = pipe.source;
    w.m.setFlowSignalSource(w.store, w.registry);
    expect(pipe.source).toBe(before);
    expect(pipe.flowSignal).toEqual(flowRef);
    w.m.dispose();
  });

  it('a bool value counts as 1/0; no signal source keeps the static flowRate', () => {
    const w = flowWorld({ flowRate: 1, flowSignal: flowRef }, true);
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(1); // not connected yet: static flowRate
    w.m.setFlowSignalSource(w.store, w.registry);
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(1);
    w.store.set('Pipe_Riser_Flow', false);
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(0);
    w.m.dispose();
  });

  it('an unresolvable flowSignal never breaks the tick and falls back to flowRate', () => {
    const w = flowWorld({ flowRate: 1, flowSignal: { type: 'ComponentReference', path: 'Cell/Gone', componentType: 'PLCOutputFloat' } });
    expect(() => w.m.setFlowSignalSource(w.store, w.registry)).not.toThrow();
    w.m.update(0.1);
    expect(w.m.entries[0].lastFlowRate).toBe(1);
    w.m.dispose();
  });

  it('the model load connects the signal source right after creating the manager', () => {
    const create = modelLoadSource.indexOf('new PipeFlowManager(pl.pipes, this.v.isWebGPU)');
    const connect = modelLoadSource.indexOf('pipeFlowManager.setFlowSignalSource(result.signalStore, result.registry)');
    expect(create).toBeGreaterThan(-1);
    expect(connect).toBeGreaterThan(create);
  });
});
