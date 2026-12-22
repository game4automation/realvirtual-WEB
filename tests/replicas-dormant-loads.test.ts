// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2714 P3: every Source MU owns replicas only while it is awake. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { getComponentInstances, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { detachMU, holdMU } from '../src/core/engine/rv-mu-hold';
import { forEachInLoadTree, loadMu, unloadMu } from '../src/core/engine/rv-mu-load';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { cloneTemplateOf } from '../src/core/engine/rv-runtime-clone';
import { isRuntimeReplica, replicaLinks, whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { constructComponentOnNode, type RuntimeNodeDeps } from '../src/core/engine/rv-scene-loader';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVSource } from '../src/core/engine/rv-source';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { loadStopperPush, RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { muNode, PALLET, PART } from './_mu-preplaced-fixture';

const STOPPER_FIELDS = {
  Enabled: true, Push: true,
  Center: { x: 0, y: 0, z: 0 }, Size: { x: 20, y: 100, z: 100 },
};
const stoppersOn = (node: Object3D): RVTransportStopper[] => getComponentInstances(node)
  .filter((inst): inst is RVTransportStopper => inst instanceof RVTransportStopper);

interface Rig {
  scene: Scene;
  tm: RVTransportManager;
  registry: NodeRegistry;
  deps: RuntimeNodeDeps;
  source: RVSource;
  template: Object3D;
  cartons: Object3D[];
  templateStoppers: RVTransportStopper[];
  spawned: RVMovingUnit[];
}
const rigs: Rig[] = [];

function addStopper(rig: Rig, node: Object3D, fields: Record<string, unknown> = STOPPER_FIELDS): RVTransportStopper {
  node.userData.realvirtual.TransportStopper = structuredClone(fields);
  return constructComponentOnNode(rig.deps, node, 'TransportStopper', fields) as RVTransportStopper;
}

async function sourceRig(options: { count?: number; ghost?: boolean; carrierStopper?: boolean; stacked?: boolean } = {}): Promise<Rig> {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Root'; scene.add(root);
  const tm = new RVTransportManager(); tm.scene = scene;
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const deps: RuntimeNodeDeps = { registry, signalStore, scene, transportManager: tm };
  const template = muNode('Pallet', PALLET);
  const group = new Object3D(); group.name = 'Cartons'; template.add(group);
  if (options.ghost) {
    const ghost = new Object3D(); ghost.name = 'Ghost'; ghost.userData._isSourceGhost = true;
    group.add(ghost);
  }
  const cartons = Array.from({ length: options.count ?? 1 }, (_, i) => {
    const carton = muNode(`Carton${i}`, PART, [options.stacked ? 0 : i * 0.2, PALLET[1] + (options.stacked ? i * PART[1] : 0), 0]);
    setNodeId(carton, `carton-${i}`);
    group.add(carton);
    return carton;
  });
  setNodeId(template, 'pallet');
  root.add(template);
  const sourceNode = new Object3D(); sourceNode.name = 'Source'; root.add(sourceNode);
  const source = new RVSource(sourceNode);
  const rig: Rig = { scene, tm, registry, deps, source, template, cartons, templateStoppers: [], spawned: [] };
  rigs.push(rig);
  registry.registerNode('Root', root);
  registry.registerNode('Root/Pallet', template);
  registry.registerNode('Root/Pallet/Cartons', group);
  for (const carton of cartons) {
    registry.registerNode(`Root/Pallet/Cartons/${carton.name}`, carton);
    rig.templateStoppers.push(addStopper(rig, carton));
  }
  if (options.carrierStopper) rig.templateStoppers.push(addStopper(rig, template));
  // Match runtime-clone-replicas: inject the normal replica context without
  // Source signal/interval setup, then use the real template and spawn paths.
  const internal = source as unknown as { _replicaCtx: ComponentContext; transportManager: RVTransportManager };
  internal._replicaCtx = { registry, signalStore, scene, transportManager: tm, root } as ComponentContext;
  internal.transportManager = tm;
  source.spawnParent = scene;
  source.setTemplate(template);
  await source.templateLoadsReady;
  await whenRuntimeReplicasReady();
  return rig;
}

function spawn(rig: Rig): RVMovingUnit {
  const mu = rig.source.spawnMU() as RVMovingUnit;
  expect(mu).toBeInstanceOf(RVMovingUnit);
  rig.tm.activateMU(mu);
  rig.spawned.push(mu);
  forEachInLoadTree(mu, (load) => rig.spawned.push(load));
  return mu;
}

function resources(mu: RVMovingUnit): { owned: number; listeners: number } {
  const state = mu as unknown as { _owned: unknown[] | null; _dormantListeners: Set<unknown> | null };
  return { owned: state._owned?.length ?? 0, listeners: state._dormantListeners?.size ?? 0 };
}

beforeAll(async () => { await loadStopperPush(); await whenRuntimeReplicasReady(); });
afterEach(() => {
  for (const rig of rigs.splice(0)) {
    rig.source.dispose();
    for (const mu of rig.spawned) mu.dispose();
    for (const stopper of rig.templateStoppers) stopper.dispose();
  }
  vi.restoreAllMocks();
});

describe('Source replicas on dormant loads', () => {
  it.each(['unload', 'grip'] as const)('builds nothing while loaded, wakes on %s, and disposes on reload and sink removal', async (wake) => {
    const rig = await sourceRig();
    const init = vi.spyOn(RVTransportStopper.prototype, 'init');
    const carrier = spawn(rig);
    const [carton] = carrier.loadedMus;
    expect(carton.dormant).toBe(true);
    expect(stoppersOn(carton.node)).toHaveLength(0);
    expect(rig.tm.stoppers.size).toBe(0);
    expect(init).not.toHaveBeenCalled(); // no transient replica before loadMu
    expect(rig.source.replicaCloneCount).toBe(2);

    const gripper = new Object3D(); rig.scene.add(gripper);
    if (wake === 'grip') holdMU(carton, gripper, 'grip', { loadHost: rig.tm });
    else unloadMu(carton, rig.tm);
    const [replica] = stoppersOn(carton.node);
    expect(replica).toBeDefined();
    expect(replica.carrier).toBe(carton);
    expect(rig.tm.stoppers.size).toBe(1);
    expect(rig.tm.stoppers.has(replica)).toBe(true);
    expect(getNodeId(carton.node)).toBeNull();
    expect(carton.node.userData.realvirtual).toBeUndefined();
    expect(rig.registry.getAll('TransportStopper').map((entry) => entry.instance)).toEqual(rig.templateStoppers);

    if (wake === 'grip') detachMU(carton, 'grip', rig.scene);
    expect(loadMu(carton, carrier, rig.tm)).toBe(true);
    expect(stoppersOn(carton.node)).toHaveLength(0);
    expect(isRuntimeReplica(replica)).toBe(false);
    expect(rig.tm.stoppers.size).toBe(0);
    rig.tm.removeMU(carrier); // same dispose path used by a sink
    expect(rig.source.replicaCloneCount).toBe(0);
    expect(resources(carrier)).toEqual({ owned: 0, listeners: 0 });
    expect(resources(carton)).toEqual({ owned: 0, listeners: 0 });
    rig.source.rebuildRuntimeReplicas();
    expect(rig.tm.stoppers.size).toBe(0);
  });

  it('builds the awake carrier immediately and keeps descendant replicas owned by their own MU', async () => {
    const rig = await sourceRig({ carrierStopper: true });
    const carrier = spawn(rig);
    const [carton] = carrier.loadedMus;
    expect(stoppersOn(carrier.node)[0].carrier).toBe(carrier);
    expect(rig.tm.stoppers.size).toBe(1);
    unloadMu(carton, rig.tm); // node can still be below carrier in the scene
    rig.source.rebuildRuntimeReplicas();
    expect(stoppersOn(carrier.node)).toHaveLength(1);
    expect(stoppersOn(carton.node)).toHaveLength(1);
    expect(stoppersOn(carton.node)[0].carrier).toBe(carton);
    expect(rig.tm.stoppers.size).toBe(2);
    expect(loadMu(carton, carrier, rig.tm)).toBe(true);
    carrier.dispose();
    expect(rig.tm.stoppers.size).toBe(0);
    expect(rig.source.replicaCloneCount).toBe(0);
  });

  it('uses current template values and component additions/removals when a load wakes', async () => {
    const rig = await sourceRig();
    const carrier = spawn(rig);
    const [carton] = carrier.loadedMus;
    const original = rig.templateStoppers[0];
    original.Push = false;
    original.Size.x = 75;
    original.reapplyConfig();
    rig.source.rebuildRuntimeReplicas();
    expect(rig.tm.stoppers.size).toBe(0);
    unloadMu(carton, rig.tm);
    expect(stoppersOn(carton.node)[0].Push).toBe(false);
    expect(stoppersOn(carton.node)[0].Size.x).toBe(75);

    expect(loadMu(carton, carrier, rig.tm)).toBe(true);
    original.dispose();
    delete rig.cartons[0].userData.realvirtual.TransportStopper;
    rig.source.rebuildRuntimeReplicas();
    unloadMu(carton, rig.tm);
    expect(stoppersOn(carton.node)).toHaveLength(0);
    expect(loadMu(carton, carrier, rig.tm)).toBe(true);

    const restored = addStopper(rig, rig.cartons[0], { ...STOPPER_FIELDS, Size: { x: 90, y: 80, z: 70 } });
    rig.templateStoppers.push(restored);
    expect(restored.isRuntimeTemplate).toBe(true);
    expect(rig.tm.stoppers.size).toBe(0);
    unloadMu(carton, rig.tm);
    expect(stoppersOn(carton.node)).toHaveLength(1);
    expect(stoppersOn(carton.node)[0].Size.x).toBe(90);
    restored.Push = false;
    restored.reapplyConfig();
    expect(stoppersOn(carton.node)[0].Push).toBe(false);
  });

  it('keeps one slot/subscription per MU and a constant resource count over 50 load cycles', async () => {
    const rig = await sourceRig();
    const carrier = spawn(rig);
    const [carton] = carrier.loadedMus;
    const baseline = resources(carton);
    expect(baseline.listeners).toBe(1);
    for (let i = 0; i < 50; i++) {
      unloadMu(carton, rig.tm);
      rig.source.rebuildRuntimeReplicas();
      expect(stoppersOn(carton.node)).toHaveLength(1);
      expect(rig.tm.stoppers.size).toBe(1);
      expect(replicaLinks().get(rig.templateStoppers[0])?.replicas.size).toBe(1);
      expect(loadMu(carton, carrier, rig.tm)).toBe(true);
      expect(stoppersOn(carton.node)).toHaveLength(0);
      expect(rig.tm.stoppers.size).toBe(0);
      expect(replicaLinks().get(rig.templateStoppers[0])?.replicas.size).toBe(0);
      expect(rig.source.replicaCloneCount).toBe(2);
      expect(resources(carton)).toEqual(baseline);
    }
    carton.dispose();
    expect(resources(carton)).toEqual({ owned: 0, listeners: 0 });
    expect(rig.source.replicaCloneCount).toBe(1);
    carrier.dispose();
    expect(rig.source.replicaCloneCount).toBe(0);
  });

  it('finds a child MU after a preceding ghost subtree was removed', async () => {
    const rig = await sourceRig({ ghost: true });
    const carrier = spawn(rig);
    expect(carrier.node.getObjectByName('Ghost')).toBeUndefined();
    expect(carrier.loadedMus).toHaveLength(1);
    const [carton] = carrier.loadedMus;
    expect(cloneTemplateOf(carton.node)).toBe(rig.cartons[0]);
    expect(carton.loadedOn).toBe(carrier);
    expect(rig.tm.stoppers.size).toBe(0);
    unloadMu(carton, rig.tm);
    expect(stoppersOn(carton.node)[0].carrier).toBe(carton);
    expect(rig.tm.stoppers.size).toBe(1);
  });

  it('releases an awake carton replica and its subscription when a sink removes the carton', async () => {
    const rig = await sourceRig();
    const carrier = spawn(rig);
    const [carton] = carrier.loadedMus;
    unloadMu(carton, rig.tm);
    const [replica] = stoppersOn(carton.node);
    expect(rig.tm.stoppers.size).toBe(1);
    rig.tm.removeMU(carton);
    expect(rig.tm.stoppers.size).toBe(0);
    expect(stoppersOn(carton.node)).toHaveLength(0);
    expect(isRuntimeReplica(replica)).toBe(false);
    expect(replicaLinks().get(rig.templateStoppers[0])?.replicas.size).toBe(0);
    expect(resources(carton)).toEqual({ owned: 0, listeners: 0 });
    expect(rig.source.replicaCloneCount).toBe(1);
    rig.source.rebuildRuntimeReplicas();
    expect(rig.tm.stoppers.size).toBe(0);
  });

  it('uses exact template pairs for duplicate names, including after reparenting and rebuild', async () => {
    const rig = await sourceRig({ count: 2 });
    rig.cartons[1].name = rig.cartons[0].name;
    rig.templateStoppers[1].Push = false;
    const carrier = spawn(rig);
    const cartons = [...carrier.loadedMus];
    expect(cartons).toHaveLength(2);
    const gripper = new Object3D(); rig.scene.add(gripper);
    for (const carton of cartons) {
      unloadMu(carton, rig.tm);
      gripper.attach(carton.node);
      carton.node.name = 'HeldCarton';
    }
    rig.source.rebuildRuntimeReplicas();
    expect(stoppersOn(cartons[0].node)[0].Push).toBe(true);
    expect(stoppersOn(cartons[1].node)[0].Push).toBe(false);
    expect(rig.tm.stoppers.size).toBe(2);
    carrier.dispose(); // detached cartons survive their original carrier
    expect(rig.source.replicaCloneCount).toBe(2);
    expect(rig.tm.stoppers.size).toBe(2);
  });

  it('disposes nested load subscriptions with the carrier and unsubscribes live MUs on Source disposal', async () => {
    const rig = await sourceRig({ count: 2, stacked: true });
    const carrier = spawn(rig);
    const [lower] = carrier.loadedMus;
    const [upper] = lower.loadedMus;
    expect(upper).toBeDefined();
    expect(rig.source.replicaCloneCount).toBe(3);
    expect(rig.tm.stoppers.size).toBe(0);
    rig.tm.removeMU(carrier);
    expect(rig.source.replicaCloneCount).toBe(0);
    expect(resources(lower).listeners).toBe(0);
    expect(resources(upper).listeners).toBe(0);

    const next = spawn(rig);
    const [load] = next.loadedMus;
    unloadMu(load, rig.tm);
    expect(rig.tm.stoppers.size).toBe(1);
    rig.source.dispose();
    expect(rig.source.replicaCloneCount).toBe(0);
    expect(resources(load).listeners).toBe(0);
    expect(rig.tm.stoppers.size).toBe(0);
    expect(loadMu(load, next, rig.tm)).toBe(true);
    unloadMu(load, rig.tm);
    expect(rig.tm.stoppers.size).toBe(0);
  });
});
