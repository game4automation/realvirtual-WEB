// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Group, Scene, type Object3D } from 'three';
import { getRegisteredFactories, registerComponent } from '../src/core/engine/rv-component-registry';
import { collectComponentTypes } from '../src/core/engine/rv-component-types';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import {
  createRuntimeNode, initializeComponents, prepareTransportSurfaces, reconcileOverlayOverrides, traverseAndRegister,
} from '../src/core/engine/rv-scene-loader';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { fmuOf } from '../src/core/engine/rv-fmu';

const type = 'FactoryProbe';
registerComponent({
  type, schema: { Index: { type: 'number', default: -1 } },
  create: node => ({ node, isOwner: true, init() {} }),
  beforeSchema: (instance, _, key) => { Object.assign(instance, { key }); },
});

function traverse(extras: Record<string, unknown>) {
  const scene = new Scene();
  const root = new Group();
  scene.add(root);
  root.name = 'Cell';
  root.userData.realvirtual = extras;
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const result = traverseAndRegister(root, registry, signalStore, new Map());
  return { scene, root, registry, ...result, context: { scene, root, registry, signalStore, transportManager: new RVTransportManager() } };
}

describe('registered factories with numbered GLB extras', () => {
  it('builds the exact key first and registers each instance under its own key', () => {
    const { registry, pending } = traverse({ FactoryProbe_1: { Index: 1 }, FactoryProbe: { Index: 0 } });
    expect(pending.map(p => p.type)).toEqual([type, 'FactoryProbe_1']);
    for (const [Index, { component, type: key, path }] of pending.entries()) {
      expect(component).toMatchObject({ Index, key });
      expect(registry.getByPath(key, path)).toBe(component);
    }
  });

  it('finds the activation trigger and builds a single remaining suffix without the base key', () => {
    const { root, pending } = traverse({ FactoryProbe_1: { Index: 1 }, FactoryProbe_2x: {} });
    expect(collectComponentTypes(root, null, new Set([type]))).toEqual(new Set([type]));
    expect(pending.map(p => p.type)).toEqual(['FactoryProbe_1']);
    expect(pending[0].component).toMatchObject({ Index: 1, key: 'FactoryProbe_1' });
  });

  it('keeps numeric order across gaps on load and on runtime node creation', () => {
    const components = { FactoryProbe_10: { Index: 10 }, FactoryProbe_2: { Index: 2 } };
    const { registry, pending, scene } = traverse(components);
    expect(pending.map(p => p.type)).toEqual(['FactoryProbe_2', 'FactoryProbe_10']);
    const child = createRuntimeNode({
      registry, signalStore: new SignalStore(), scene, transportManager: new RVTransportManager(),
    }, {
      parentPath: 'Cell', name: 'Child', components,
      position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
    })!;
    const path = NodeRegistry.computeNodePath(child);
    expect(registry.getComponentsAt(path).map(([key]) => key)).toEqual(['FactoryProbe_2', 'FactoryProbe_10']);
    for (const Index of [2, 10]) {
      const key = 'FactoryProbe_' + Index;
      expect(registry.getByPath(key, path)).toMatchObject({ Index, key });
    }
  });

  it('keeps the base and numbered siblings across a gap', () => {
    const { pending } = traverse({ FactoryProbe_3: {}, FactoryProbe: {}, FactoryProbe_1: {} });
    expect(pending.map(p => p.type)).toEqual([type, 'FactoryProbe_1', 'FactoryProbe_3']);
  });

  it('builds a separately registered numbered key once with its exact factory', () => {
    registerComponent({
      type: 'FactoryProbe_7', schema: {},
      create: node => ({ node, isOwner: true, init() {}, exact: true }),
    });
    const { pending } = traverse({ FactoryProbe_7: {} });
    expect(pending.map(p => p.type)).toEqual(['FactoryProbe_7']);
    expect(pending[0].component).toMatchObject({ exact: true });
  });

  it('marks a TransportSurface_1 drive in the pre-pass before parenting or batching', () => {
    const { pending, context } = traverse({ TransportSurface_1: {} });
    const drive = { isTransportSurface: false };
    context.registry.register('Drive', 'Cell', drive);
    expect(pending.map(p => p.type)).toEqual(['TransportSurface_1']);
    prepareTransportSurfaces(pending, context);
    expect(drive.isTransportSurface).toBe(true);
  });

  it.each(['load', 'runtime'])('creates Fmu_1 signal leaves before consumers init on %s', mode => {
    const components = {
      TransportSurface: {},
      Fmu_1: {
        FmuEmbed: {
          fileName: 'Probe.fmu', sha256: 'a'.repeat(64), guid: '{g}', modelName: 'Probe',
          fmiVersion: '2.0', byteLength: 3, bufferView: -1,
        },
        FmuVariables: [{ name: 'x', valueReference: 1, causality: 'input', variability: 'continuous', type: 'Real', start: '1.5' }],
      },
    };
    const seen: unknown[] = [];
    // The consumer factory is registered before Fmu. Read the actual signal during init.
    const consumer = vi.spyOn(RVTransportSurface.prototype, 'init').mockImplementation(function (this: RVTransportSurface, ctx) {
      const leaf = fmuOf(this.node)?.signalOf('x');
      seen.push(leaf && ctx.signalStore.get(leaf.name));
    });
    const { context, root, pending } = traverse(mode === 'load' ? components : {});
    let owner: Object3D = root;
    try {
      if (mode === 'load') {
        expect(pending.map(p => p.type)).toEqual(['TransportSurface', 'Fmu_1']);
        expect(initializeComponents(pending, context)).toEqual({ initialized: 2, failed: 0 });
      } else {
        owner = createRuntimeNode(context, {
          parentPath: 'Cell', name: 'Child', components,
          position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
        })!;
        expect(context.registry.getComponentsAt(NodeRegistry.computeNodePath(owner)).map(([key]) => key))
          .toEqual(['TransportSurface', 'Fmu_1']);
      }
      expect(seen).toEqual([1.5]);
    } finally {
      consumer.mockRestore();
      fmuOf(owner)?.dispose();
    }
  });

  it('reconciles an overlay through the base schema on the exact sibling only', () => {
    const { registry } = traverse({ FactoryProbe: { Index: 0 }, FactoryProbe_1: { Index: 1 } });
    reconcileOverlayOverrides(registry, {
      $schema: 'rv-extras-overlay/1.0', $source: 'test', nodes: { Cell: { FactoryProbe_1: { Index: 42 } } },
    });
    expect(registry.getByPath('FactoryProbe_1', 'Cell')).toMatchObject({ Index: 42 });
    expect(registry.getByPath(type, 'Cell')).toMatchObject({ Index: 0 });
  });

  it('leaves Group and ReplayRecording to their dedicated collectors', () => {
    expect(getRegisteredFactories().has('Group')).toBe(false);
    expect(getRegisteredFactories().has('ReplayRecording')).toBe(false);
    const result = traverse({
      Group: { GroupName: 'A' }, Group_1: { GroupName: 'B' },
      ReplayRecording: { Sequence: 'One' }, ReplayRecording_1: { Sequence: 'Two' },
    });
    expect(result.pending).toHaveLength(0);
    expect(result.groupNodes.map(g => g.key)).toEqual(['Group', 'Group_1']);
    expect(result.replayRecordingConfigs.map(r => r.sequence)).toEqual(['One', 'Two']);
  });
});
