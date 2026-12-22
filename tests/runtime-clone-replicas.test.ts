// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * runtime-clone-replicas.test.ts — plan-2325 Phase 2: components that declare
 * `runtimeClone: 'replicate'` travel to every runtime clone.
 *
 * Tests 9.5 (Chain), 9.6 (Source), 9.6b (own carrier, carrier motion), 9.7
 * (live edit, add / remove / undo / redo through the real asset executor) and
 * 9.7b (baked load path, editor save, reload). What is asserted is the state of
 * the transport manager and the scene graph: how many stoppers act, which node
 * carries what, what a save writes (contract-node-identity rules 6/7,
 * contract-bake-picking rules 6/13).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadStopperPush } from '../src/core/engine/rv-transport-stopper';
import { whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { constructComponentOnNode, type RuntimeNodeDeps } from '../src/core/engine/rv-scene-loader';
import { RVChain } from '../src/core/engine/rv-chain';
import { RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { RVSource } from '../src/core/engine/rv-source';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { AABB } from '../src/core/engine/rv-aabb';
import { getComponentInstances, getCapabilities, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { getNodeId } from '../src/core/engine/rv-node-id';
import { RV_CLONE_REPLICAS_KEY } from '../src/core/engine/rv-runtime-clone-replicas';
import { AssetExecutorContext } from '../src/core/editor/rv-asset-executors';
import type { RvAssetOp as AssetOp } from '../src/core/ops/rv-unified-ops';
import type { RVViewer } from '../src/core/rv-viewer';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { PUSH_CONTACT_EPS } from '../src/core/engine/rv-stopper-push';
import { chainHarness, driveRef, straightSpline, transformRef, type ChainHarness } from './chain-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { node, sceneToGlb } from './helpers/migrate-769-fixtures';

// plan-2325: the push step and the replica builder are lazy modules — load them once up front.
beforeAll(async () => { await loadStopperPush(); await whenRuntimeReplicasReady(); });

const DT = 1 / 60;
const STOPPER_FIELDS = { Enabled: true, Push: true, Center: { x: 0, y: 0, z: 0 }, Size: { x: 20, y: 100, z: 100 } };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

const stoppersOn = (n: Object3D) => getComponentInstances(n).filter((i): i is RVTransportStopper => i instanceof RVTransportStopper);

/** A registered chain whose element template carries a pushing TransportStopper. */
function chainWithStopper(count = 3, withStopper = true): { h: ChainHarness; chain: RVChain; template: RVTransportStopper | null } {
  const h = chainHarness();
  let template: RVTransportStopper | null = null;
  if (withStopper) {
    h.template.userData.realvirtual.TransportStopper = { ...STOPPER_FIELDS };
    template = constructComponentOnNode(h.deps, h.template, 'TransportStopper', { ...STOPPER_FIELDS }) as RVTransportStopper;
  }
  const data = h.chainExtras({ NumberOfElements: count });
  h.chain.userData.realvirtual = { Chain: data };
  const chain = constructComponentOnNode(h.deps, h.chain, 'Chain', data) as RVChain;
  return { h, chain, template };
}

/** Fake viewer for the real asset executor (pattern of `rv-lamp-reapply.test.ts`). */
function executorFor(deps: RuntimeNodeDeps, root: Object3D): AssetExecutorContext {
  const viewer = {
    scene: deps.scene,
    registry: deps.registry,
    signalStore: deps.signalStore,
    transportManager: deps.transportManager,
    instancePickIndex: null,
    get currentModelRoot() { return root; },
    markRenderDirty() {},
    markShadowsDirty() {},
    emit() {},
  } as unknown as RVViewer;
  return new AssetExecutorContext(viewer);
}

let opSeq = 0;
const removeOp = (nodePath: string): AssetOp => ({
  id: `rm-${++opSeq}`, ts: 1, schemaV: 1, kind: 'removeComponent', nodePath,
  componentType: 'TransportStopper', prevFields: { ...STOPPER_FIELDS },
} as unknown as AssetOp);
const addOp = (nodePath: string): AssetOp => ({
  id: `add-${++opSeq}`, ts: 1, schemaV: 1, kind: 'addComponent', nodePath,
  componentType: 'TransportStopper', fields: { ...STOPPER_FIELDS },
} as unknown as AssetOp);
const setPushOp = (nodePath: string, value: boolean): AssetOp => ({
  id: `set-${++opSeq}`, ts: 1, schemaV: 1, kind: 'setField', nodePath,
  componentType: 'TransportStopper', fieldName: 'Push', value, prev: !value,
} as unknown as AssetOp);

describe('the runtimeClone capability', () => {
  it('TransportStopper declares replicate; the default is none', () => {
    expect(getCapabilities('TransportStopper').runtimeClone).toBe('replicate');
    expect(getCapabilities('Sensor').runtimeClone).toBeNull();
    expect(getCapabilities('ChainElement').runtimeClone).toBeNull();
  });
});

describe('9.5 Chain elements carry replicas', () => {
  it('one live replica per element, template inert, no identity, no registry entry, disposed with the chain', () => {
    const { h, chain, template } = chainWithStopper(3);
    const tm = h.transportManager;
    expect(chain.elements).toHaveLength(3);
    expect(template!.isRuntimeTemplate).toBe(true);
    expect(tm.stoppers.has(template!)).toBe(false);
    expect(tm.stoppers.size).toBe(3);
    for (const element of chain.elements) {
      const [replica] = stoppersOn(element);
      expect(replica, element.name).toBeDefined();
      expect(tm.stoppers.has(replica)).toBe(true);
      expect(replica.Push).toBe(true);
      expect(replica.carrier).toBeNull();
      expect(getNodeId(element)).toBeNull();
      expect(element.userData.realvirtual).toBeUndefined();
      // Only the declared component is noted — ChainElement is not.
      expect((element.userData[RV_CLONE_REPLICAS_KEY] as { type: string }[]).map((n) => n.type)).toEqual(['TransportStopper']);
    }
    // The registry knows the template's stopper only.
    expect(h.registry.getAll('TransportStopper').map((e) => e.instance)).toEqual([template]);
    chain.dispose();
    expect(tm.stoppers.size).toBe(0);
  });

  it('a component without the capability is not replicated', () => {
    const { chain } = chainWithStopper(2, false);
    for (const element of chain.elements) {
      expect(getComponentInstances(element)).toHaveLength(0);
      expect(element.userData[RV_CLONE_REPLICAS_KEY]).toBeUndefined();
    }
  });

  it('the replicas move with the elements and push (chain dog)', () => {
    const { h, chain } = chainWithStopper(1);
    const tm = h.transportManager;
    const element = chain.elements[0];
    const [replica] = stoppersOn(element);
    // Straight spline along +Z from the origin; the element starts at z = 0.
    const muNode = new Object3D();
    muNode.position.set(0, 0, 0.3);
    h.scene.add(muNode);
    const mu = new RVMovingUnit(muNode, 'src', new Vector3(0.05, 0.05, 0.05));
    tm.mus.push(mu);
    for (let i = 0; i < 40; i++) {
      h.drive.currentPosition += 15; // mm per tick
      chain.updatePose();
      tm.update(DT);
    }
    expect(mu.aabb.min.z - replica.bounds.max.z).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });
});

interface SourceRig {
  scene: Scene; tm: RVTransportManager; deps: RuntimeNodeDeps; source: RVSource;
  template: Mesh; templateStopper: RVTransportStopper | null; executor: AssetExecutorContext;
}

/** A Source whose MU template is a single mesh (instancing-capable) carrying a pushing stopper. */
function sourceRig(withStopper = true, stopperFields: Record<string, unknown> = STOPPER_FIELDS): SourceRig {
  const scene = new Scene();
  const root = new Object3D();
  root.name = 'Root';
  scene.add(root);
  const tm = new RVTransportManager();
  tm.scene = scene;
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const deps: RuntimeNodeDeps = { registry, signalStore, scene, transportManager: tm };
  const template = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial());
  template.name = 'Part';
  template.position.set(5, 0, 5);
  template.userData.realvirtual = { MU: {} };
  root.add(template);
  registry.registerNode('Root', root);
  registry.registerNode('Root/Part', template);
  let templateStopper: RVTransportStopper | null = null;
  if (withStopper) {
    template.userData.realvirtual.TransportStopper = { ...stopperFields };
    templateStopper = constructComponentOnNode(deps, template, 'TransportStopper', { ...stopperFields }) as RVTransportStopper;
  }
  const sourceNode = new Object3D();
  sourceNode.name = 'Src';
  sourceNode.position.set(0, 0.15, 0);
  root.add(sourceNode);
  const source = new RVSource(sourceNode);
  const ctx = { registry, signalStore, scene, transportManager: tm, root } as unknown as ComponentContext;
  const internal = source as unknown as { _replicaCtx: ComponentContext; transportManager: RVTransportManager };
  internal._replicaCtx = ctx;
  internal.transportManager = tm;
  source.setTemplate(template);
  source.spawnParent = scene;
  tm.sources.push(source);
  return { scene, tm, deps, source, template, templateStopper, executor: executorFor(deps, root) };
}

const spawn = (rig: SourceRig) => {
  const mu = (rig.source as unknown as { spawn(force?: boolean): RVMovingUnit }).spawn(false);
  rig.tm.mus.push(mu);
  return mu;
};

describe('9.6 Source MUs carry replicas', () => {
  it('forces the clone path, the replica knows its carrier, a sink removal disposes it, ghost and preview get none', () => {
    const rig = sourceRig();
    expect(rig.templateStopper!.isRuntimeTemplate).toBe(true);
    expect(rig.tm.stoppers.size).toBe(0); // template inert, the ghost carries nothing
    rig.source.showPreview();
    expect(rig.tm.stoppers.size).toBe(0);
    const mu = spawn(rig);
    expect(mu.isInstanced).toBe(false);
    const [replica] = stoppersOn(mu.node);
    expect(replica).toBeDefined();
    expect(replica.carrier).toBe(mu);
    expect(rig.tm.stoppers.size).toBe(1);
    rig.tm.removeMU(mu);
    expect(rig.tm.stoppers.size).toBe(0);
  });
});

function createBelt(speed: number, accumulate: boolean): RVTransportSurface {
  const n = new Object3D();
  const belt = new RVTransportSurface(n, AABB.fromHalfSize(n, new Vector3(5, 0.1, 1)));
  belt.TransportDirection.set(1, 0, 0);
  belt.Radial = false;
  belt.TextureScale = 1;
  belt.HeightOffsetOverride = 0;
  belt.Accumulate = accumulate;
  belt.reapplyConfig();
  belt.initTransport();
  belt.drive = { currentSpeed: speed, name: 'belt' } as unknown as RVTransportSurface['drive'];
  return belt;
}

describe('9.6b own carrier and carrier motion', () => {
  for (const accumulate of [true, false]) {
    for (const mount of [100, -100]) {
      it(`a stopper on its MU neither accelerates nor brakes the carrier (mount ${mount} mm, Accumulate=${accumulate})`, () => {
        const rig = sourceRig(true, { ...STOPPER_FIELDS, Center: { x: mount, y: 0, z: 0 } });
        rig.tm.surfaces.push(createBelt(500, accumulate));
        const mu = spawn(rig);
        for (let i = 0; i < 30; i++) rig.tm.update(DT);
        expect(mu.getWorldPosition(new Vector3()).x).toBeCloseTo(30 * 0.5 * DT, 6);
      });
    }

    it(`the carrier moved by its belt pushes a part in the same tick (Accumulate=${accumulate})`, () => {
      // Tall front box: y 0.10 … 0.40, x carrier + 0.09 … + 0.11.
      const rig = sourceRig(true, { ...STOPPER_FIELDS, Center: { x: 100, y: 100, z: 0 }, Size: { x: 20, y: 300, z: 100 } });
      rig.tm.surfaces.push(createBelt(500, accumulate));
      const mu = spawn(rig);
      const [replica] = stoppersOn(mu.node);
      // A part out of the belt's vertical reach (bottom 0.25 m), 0.3 m ahead.
      const targetNode = new Object3D();
      targetNode.position.set(0.4, 0.3, 0);
      rig.scene.add(targetNode);
      const target = new RVMovingUnit(targetNode, 'other', new Vector3(0.05, 0.05, 0.05));
      rig.tm.mus.push(target);
      let pushed = false;
      for (let i = 0; i < 60; i++) {
        rig.tm.update(DT);
        if (target.getWorldPosition(new Vector3()).x > 0.4 + 1e-9) pushed = true;
        if (pushed) expect(target.aabb.min.x).toBeGreaterThanOrEqual(replica.bounds.max.x - 1e-6);
      }
      expect(pushed).toBe(true);
      expect(target.aabb.min.x - replica.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
    });
  }
});

describe('9.7 live edit and the template lifecycle', () => {
  it('Chain: a field edit reaches every replica; remove / undo / redo rebuild the replicas', async () => {
    const { h, chain } = chainWithStopper(3);
    const tm = h.transportManager;
    const exec = executorFor(h.deps, h.root);
    const path = 'Root/Chain/Carrier';

    await exec.applyForward(setPushOp(path, false));
    for (const element of chain.elements) expect(stoppersOn(element)[0].Push).toBe(false);
    await exec.applyForward(setPushOp(path, true));
    for (const element of chain.elements) expect(stoppersOn(element)[0].Push).toBe(true);

    const rm = removeOp(path);
    await exec.applyForward(rm);
    expect(tm.stoppers.size).toBe(0);
    for (const element of chain.elements) expect(stoppersOn(element)).toHaveLength(0);

    await exec.applyInverse(rm); // undo: restored on the template
    expect(tm.stoppers.size).toBe(3);
    const restored = stoppersOn(h.template)[0];
    expect(restored.isRuntimeTemplate).toBe(true);
    expect(tm.stoppers.has(restored)).toBe(false);
    for (const element of chain.elements) expect(stoppersOn(element)).toHaveLength(1);

    await exec.applyForward(rm); // redo
    expect(tm.stoppers.size).toBe(0);
    for (const element of chain.elements) expect(stoppersOn(element)).toHaveLength(0);
  });

  it('Source: first add with instanced MUs alive, spawns between remove and undo', async () => {
    const rig = sourceRig(false);
    const instanced = spawn(rig);
    expect(instanced.isInstanced).toBe(true);

    const add = addOp('Root/Part');
    await rig.executor.applyForward(add);
    const templateStopper = stoppersOn(rig.template)[0];
    expect(templateStopper.isRuntimeTemplate).toBe(true);
    expect(rig.tm.stoppers.size).toBe(0); // the instanced MU stays without a replica
    const clone = spawn(rig);
    expect(clone.isInstanced).toBe(false);
    expect(rig.tm.stoppers.size).toBe(1);

    await rig.executor.applyInverse(add); // undo the add: the clone loses its replica
    expect(rig.tm.stoppers.size).toBe(0);
    expect(stoppersOn(clone.node)).toHaveLength(0);
    const between = spawn(rig); // no replicating component → instanced again
    expect(between.isInstanced).toBe(true);

    await rig.executor.applyForward(add); // redo: the live clone gets it back
    expect(rig.tm.stoppers.size).toBe(1);
    expect(stoppersOn(clone.node)).toHaveLength(1);
    expect(stoppersOn(clone.node)[0].carrier).toBe(clone);
  });
});

describe('9.7b baked load path, editor save and reload', () => {
  async function buildGlb(): Promise<ArrayBuffer> {
    const scene = new Scene();
    scene.name = 'Cell';
    const chainDrive = node('ChainDrive', { Drive: { Direction: 'LinearZ', TargetSpeed: 100 } });
    const chainNode = node('Chain', {
      Chain: {
        ConnectedDrive: driveRef('ChainDrive'),
        ChainElement: transformRef('Chain/Carrier'),
        NameChainElement: 'Carrier',
        NumberOfElements: 3,
        CalculatedDeltaPosition: true,
        Spline: straightSpline(),
      },
    });
    const carrier = new Mesh(new BoxGeometry(0.05, 0.05, 0.05), new MeshBasicMaterial());
    carrier.name = 'Carrier';
    carrier.userData.realvirtual = { ChainElement: { AlignWithChain: true }, TransportStopper: { ...STOPPER_FIELDS } };
    chainNode.add(carrier);
    const part = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial());
    part.name = 'Part';
    part.position.set(-3, 0, 0);
    part.userData.realvirtual = { MU: {}, TransportStopper: { ...STOPPER_FIELDS } };
    const src = node('Src', { Source: { ThisObjectAsMU: 'Part', AutomaticGeneration: false } });
    src.position.set(0, 0.3, 2);
    const floor = new Mesh(new BoxGeometry(1, 0.01, 1), new MeshBasicMaterial());
    floor.name = 'Floor';
    floor.position.set(0, -1, 0);
    scene.add(chainDrive, chainNode, part, src, floor);
    return sceneToGlb(scene);
  }

  function glbJson(buffer: ArrayBuffer): { nodes?: { name?: string; extras?: unknown }[] } {
    const view = new DataView(buffer);
    const len = view.getUint32(12, true);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, len)));
  }

  it('replicas work on the baked path; a save holds neither replica nor clone; reload gives the same count', async () => {
    const first = await loadBakedGLB('chain-dogs.glb', new Scene(), { data: (await buildGlb()).slice(0), loadKinematicsSidecar: false });
    const tm = first.transportManager;
    expect(tm.stoppers.size).toBe(3); // three chain dogs; both templates inert
    const source = tm.sources[0];
    expect(source).toBeDefined();
    const mu = source.spawnMU() as RVMovingUnit;
    tm.mus.push(mu);
    expect(mu.isInstanced).toBe(false);
    expect(tm.stoppers.size).toBe(4);

    const saved = await exportAssetGlb(first.root, 'chain-dogs');
    const json = JSON.stringify(glbJson(saved));
    // No chain clone and no replica note reaches the file (bake-picking 13).
    expect(json).not.toMatch(/Carrier_\d/);
    expect(json).not.toContain(RV_CLONE_REPLICAS_KEY);
    // The only TransportStoppers in the file are the two authored template ones —
    // a spawned MU is written (if at all) without its replica.
    expect(json.match(/"TransportStopper"/g)).toHaveLength(2);

    const second = await loadBakedGLB('chain-dogs-saved.glb', new Scene(), { data: saved.slice(0), loadKinematicsSidecar: false });
    expect(second.transportManager.stoppers.size).toBe(3);
  });
});
