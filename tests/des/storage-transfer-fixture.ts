// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import { RVSource, registerEngineSourceForNode } from '../../src/core/engine/rv-source';
import { runnerFixture } from './runner-fixture';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { setComponentInstance, getComponentInstances } from '../../src/core/engine/rv-component-instances';
import { getSignalSlotFields, type ComponentContext } from '../../src/core/engine/rv-component-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { slotCommand, slotFeedbackValue } from '../../src/core/engine/rv-slot-io';
import { RVStorageLocations } from '../../src/core/storage-locations/rv-storage-locations';
import { StorageTransfer } from '../../src/core/storage-locations/transfer/StorageTransfer';
import { StorageLocationsPlugin } from '../../src/features/storage.body';
import { HANDSHAKE_FAULT } from '../../src/core/storage-locations/transfer/storage-transfer-handshake';
import { registerMaterialFlow } from '../../src/core/material-flow/registry';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import type { RVViewer } from '../../src/core/rv-viewer';
import { RunPreparationRegistry } from '../../src/core/rv-run-preparation-registry';
import type { RunPreparation, RunHooks } from '../../src/core/sim-run-preparation';
import type { DESMU } from '../../src/plugins/des/rv-des-mu';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
type Kind = 'Take' | 'Store' | 'Retrieve' | 'Drop';

/** Addressed scene bindings and real Source/Sink hooks; each lane has its own slots. */
export function storageTransferFixture(count = 3, wired = true, groups: readonly number[] = [0], options: {
  transfer?: Record<string, unknown>; storage?: Record<string, unknown>; directLine?: boolean;
  seed?: number; rngVersion?: 1 | 2; identityFrame?: boolean; sourceTemplate?: boolean;
  headless?: boolean; blockedOutfeed?: boolean;
  beforeStart?: (context: { storage: RVStorageLocations;
    nodes: Array<{ sourceNode: Object3D; transferNode: Object3D; sinkNode: Object3D }>;
    runner: ReturnType<typeof runnerFixture>['runner'];
    host: ReturnType<typeof runnerFixture>['host']; registry: NodeRegistry; scene: Scene }) => void;
} = {}) {
  registerMaterialFlow(StorageTransfer as unknown as MaterialFlowDefinition);
  const scene = new Scene(); scene.name = 'Cell'; setNodeId(scene, 'cell');
  const rack = new Object3D(); rack.name = 'Rack'; setNodeId(rack, 'rack');
  rack.position.set(4, 1, 2); rack.rotation.y = 0.4; rack.scale.set(2, 1.5, 0.75);
  if (options.identityFrame) { rack.position.set(0, 0, 0); rack.rotation.set(0, 0, 0); rack.scale.set(1, 1, 1); }
  rack.userData.realvirtual.StorageLocations = { ...options.storage };
  scene.add(rack);
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const slots = getSignalSlotFields('StorageTransfer');
  const nodes = groups.map((group, index) => {
    const suffix = index ? String(index + 1) : '';
    const sourceNode = new Object3D(); sourceNode.name = `Source${suffix}`;
    const transferNode = new Object3D(); transferNode.name = `Transfer${suffix}`;
    const sinkNode = new Object3D(); sinkNode.name = `Sink${suffix}`;
    for (const node of [sourceNode, transferNode, sinkNode]) {
      setNodeId(node, node.name.toLowerCase()); scene.add(node);
    }
    sourceNode.userData.realvirtual.Source = {
      AutomaticGeneration: count > 0, Interval: 0, LimitNumber: true, MaxNumberMUs: count,
    };
    if (options.sourceTemplate) {
      const geometry = new BoxGeometry(0.2, 0.1, 0.3);
      const template = new Object3D(); template.name = 'FillTemplate'; template.add(new Mesh(geometry));
      const engine = new RVSource(sourceNode);
      engine.spawnParent = scene; engine.setTemplate(template);
      registerEngineSourceForNode(sourceNode, engine);
      cleanups.push(() => { engine.dispose(); geometry.dispose(); });
    }
    transferNode.userData.realvirtual.StorageTransfer = {
      Mode: 'External', Storage: { address: '#rack' }, Group: group, ...options.transfer,
    };
    sinkNode.userData.realvirtual.Sink = {};
    const signalName = (field: string) => `${suffix ? `lane${suffix}.` : ''}${field}`;
    for (const slot of slots) {
      const node = new Object3D(); node.name = signalName(slot.field);
      node.userData.realvirtual = { [slot.signal]: { Name: node.name } };
      setNodeId(node, node.name); scene.add(node);
      if (wired) transferNode.userData.realvirtual.StorageTransfer[slot.field] = {
        type: 'ComponentReference', address: `#${node.name}`, componentType: slot.signal,
      };
      signalStore.register(node.name, NodeRegistry.computeNodePath(node), slot.signal.endsWith('Bool') ? false : 0, slot.signal);
    }
    return { sourceNode, transferNode, sinkNode, signalName };
  });
  registry.registerDocument(scene);
  scene.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  signalStore.buildIndex();
  const storage = new RVStorageLocations(rack);
  Object.assign(storage, {
    Aisles: 2, Columns: 3, Levels: 1, Sides: 'One',
    FirstColumnOffset: 1000, FirstLevelOffset: 80, ColumnPitch: 1000, SideDepth: 500,
    ...options.storage,
  });
  setComponentInstance(rack, storage); storage.init({ registry } as ComponentContext);
  const f = runnerFixture(scene, options.seed ?? 42, null, undefined, true, signalStore);
  if (options.rngVersion) f.runner.setRngVersion(options.rngVersion);
  if (options.headless) f.runner.setSubMode('fastforward');
  const reapply = new SignalReapplyRegistry();
  Object.assign(f.host, { registry, signalReapply: reapply });
  const plc = signalStore.createWriter('test:external-plc', 'remote');
  const drain = () => { expect(f.manager.processAnimated(0)).toBeLessThan(10000); };
  const lane = (index: number) => {
    const { sourceNode, transferNode, sinkNode, signalName } = nodes[index];
    const source = f.runner.liveInstances.find(i => i.self.root === sourceNode)!.adapter;
    const transferInstance = f.runner.liveInstances.find(i => i.self.root === transferNode)!;
    const transfer = transferInstance.adapter, self = transferInstance.self;
    const sink = f.runner.liveInstances.find(i => i.self.root === sinkNode)!.adapter;
    const set = (field: string, value: boolean | number) => {
      if (wired) plc.set(signalName(`Signal${field}`), value);
      else slotCommand(transferNode, `Signal${field}`, value);
    };
    const get = (field: string) => wired ? signalStore.get(signalName(`Signal${field}`))
      : slotFeedbackValue(transferNode, `Signal${field}`);
    const request = (kind: Kind, slot?: number) => {
      if (slot !== undefined) set(`${kind}Slot`, slot);
      set(`${kind}Request`, true); drain();
      expect(get(`${kind}Ack`)).toBe(true);
      expect(get('Fault')).toBe(HANDSHAKE_FAULT.NONE);
      set(`${kind}Request`, false); drain();
      expect(get(`${kind}Ack`)).toBe(false);
    };
    const storeNext = (slot: number) => {
      const mu = f.manager.getMU(get('InfeedMu') as number)! as DESMU;
      expect(mu.currentComponent).toBe(transfer);
      request('Take'); expect(get('CarryMu')).toBe(mu.id); request('Store', slot);
      expect(mu.currentComponent).toBe(transfer);
      return mu;
    };
    return { sourceNode, transferNode, source, transfer, sink, self, set, get, request, storeNext,
      state: () => JSON.parse(JSON.stringify(self.prop.__storageTransfer)) };
  };
  const connect = () => {
    for (let index = 0; index < groups.length; index++) {
      if (!f.runner.liveInstances.some(i => i.self.root === nodes[index].transferNode)) continue;
      const { source, transfer, sink } = lane(index);
      source.nextComponents = [transfer]; transfer.previousComponents = [source];
      transfer.nextComponents = [sink]; sink.previousComponents = [transfer];
      if (options.blockedOutfeed) { transfer.nextComponents = []; sink.previousComponents = []; }
      if (options.directLine) { source.nextComponents = [sink]; sink.previousComponents = [source]; }
    }
  };
  connect();
  // Install the occupancy snapshot participant through the feature's real preparation seam.
  const plugin = new StorageLocationsPlugin();
  const preparations = new RunPreparationRegistry();
  const runHooks: RunHooks = { pending: new Map(), registry: preparations };
  plugin.init(f.host as unknown as RVViewer, {
    nodes: registry, scene: { getComponents: getComponentInstances },
    registerRunPreparation: (_id: string, hook: RunPreparation) => {
      return preparations.register(_id, hook);
    },
  } as unknown as PluginContext);
  options.beforeStart?.({ storage, nodes, runner: f.runner, host: f.host, registry, scene });
  f.runner.start([], { root: scene, host: f.host, runHooks });
  drain();
  cleanups.push(() => {
    f.runner.dispose(); plugin.dispose(); storage.dispose();
  });
  return { ...f, ...lane(0), scene, rack, registry, storage, reapply, drain, lane, connect, nodes, runHooks };
}
