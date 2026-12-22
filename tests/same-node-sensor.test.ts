// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2396 phase 1 (G1): Sensor resolution of BarcodeReader and MUDataWriter in three cases
// (empty authored reference -> sensor on the own node; resolved -> that sensor; set but not
// resolved -> no sensor and a problem, never the sensor on the own node), plus MUSwitcher
// behaving as before through the shared helper.

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { constructComponentOnNode } from '../src/core/engine/rv-scene-loader';
import { applySchema, getRegisteredFactories, resolveComponentRefs } from '../src/core/engine/rv-component-registry';
import { decodeIdentity, identityIdOf } from '../src/core/engine/rv-decode-identity';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import { RVMUSwitcher } from '../src/core/engine/rv-mu-switcher';
import { findSameNodeSensor as eagerFindSameNodeSensor } from '../src/core/engine/rv-mu-switcher';
import { findSameNodeSensor, resolveStationSensor } from '../src/core/engine/rv-same-node-sensor';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  resetProblemsForTests();
});

const REF = { type: 'ComponentReference', path: 'Cell/Other', componentType: 'Sensor' };

type Kind = 'BarcodeReader' | 'MUDataWriter';
type Station = RVBarcodeReader | RVMUDataWriter;

function world(kind: Kind, authoredSensor: unknown = undefined, withOwnSensor = true) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Cell'; scene.add(root);
  const registry = new NodeRegistry(); registry.registerNode('Cell', root);
  function node(name: string): Object3D {
    const result = new Object3D(); result.name = name; root.add(result);
    registry.registerNode(`Cell/${name}`, result);
    return result;
  }
  const otherNode = node('Other');
  const otherSensor = new RVSensor(otherNode, AABB.fromHalfSize(otherNode, new Vector3(0.5, 0.5, 0.5)));
  otherSensor.UseRaycast = false;
  registry.register('Sensor', 'Cell/Other', otherSensor);
  cleanups.push(() => otherSensor.dispose());
  const stationNode = node('Station');
  let ownSensor: RVSensor | null = null;
  if (withOwnSensor) {
    ownSensor = new RVSensor(stationNode, AABB.fromHalfSize(stationNode, new Vector3(0.5, 0.5, 0.5)));
    ownSensor.UseRaycast = false;
    registry.register('Sensor', 'Cell/Station', ownSensor);
    cleanups.push(() => ownSensor!.dispose());
  }
  if (authoredSensor !== undefined) {
    stationNode.userData.realvirtual = { [kind]: { Field: 'Code', Sensor: authoredSensor } };
  }
  const station: Station = kind === 'BarcodeReader'
    ? new RVBarcodeReader(stationNode) : new RVMUDataWriter(stationNode);
  Object.assign(station, { Field: 'Code', Trigger: null });
  const context = {
    registry, signalStore: new SignalStore(), scene, root, events: new EventEmitter<ViewerEvents>(),
    reapply: new SignalReapplyRegistry(), expectSceneReady: false,
  } as unknown as ComponentContext;
  const bound = () => (station as unknown as { sensor: RVSensor | null }).sensor;
  const noSensor = () => getProblems().filter(problem => problem.code === 'mu-data-no-sensor');
  return { station, stationNode, registry, context, otherSensor, ownSensor, bound, noSensor };
}

describe.each(['BarcodeReader', 'MUDataWriter'] as const)('%s sensor resolution (plan-2396 G1)', kind => {
  it('empty authored Sensor binds the sensor on its own node', () => {
    for (const authored of [undefined, null, '']) {
      resetProblemsForTests();
      const h = world(kind, authored);
      h.station.init(h.context);
      expect(h.bound()).toBe(h.ownSensor);
      expect(h.noSensor()).toHaveLength(0);
    }
  });

  it('a resolved Sensor reference wins over the sensor on its own node', () => {
    const h = world(kind, REF);
    h.station.Sensor = h.otherSensor;
    h.station.init(h.context);
    expect(h.bound()).toBe(h.otherSensor);
    expect(h.bound()).not.toBe(h.ownSensor);
    expect(h.noSensor()).toHaveLength(0);
  });

  it('a reference cleared at runtime (instance null, no authored value) falls back to the own node', () => {
    const h = world(kind, undefined);
    h.station.Sensor = h.otherSensor;
    h.station.init(h.context);
    expect(h.bound()).toBe(h.otherSensor);
    h.station.Sensor = null;
    h.station.reapplyConfig();
    expect(h.bound()).toBe(h.ownSensor);
    expect(h.noSensor()).toHaveLength(0);
  });

  it('a set but unresolved Sensor reference binds nothing, even with a sensor on its own node', () => {
    const h = world(kind, REF);
    h.station.Sensor = null; // what the resolver leaves for a missing/ambiguous/pending target
    h.station.init(h.context);
    expect(h.ownSensor).not.toBeNull();
    expect(h.bound()).toBeNull();
    const problems = h.noSensor();
    expect(problems).toHaveLength(1);
    expect(problems[0].detail).toContain('Sensor reference does not resolve');
    expect(problems[0].detail).toContain('Add a Sensor to this node or select one');
  });

  it.each(['missing', 'ambiguous'] as const)('editor-created numbered instance keeps a %s reference unresolved until a valid reference is applied', reason => {
    const h = world(kind);
    const duplicate = new Object3D(); duplicate.name = 'Other_1';
    h.context.root.add(duplicate);
    h.registry.registerNode('Cell/Other_1', duplicate);
    const ref = { type: 'ComponentReference', path: reason === 'missing' ? 'Missing' : 'Other', componentType: 'Sensor' };
    const blocks = {
      [kind]: { Field: 'Code', Sensor: null },
      [`${kind}_2`]: { Field: 'Code', Sensor: ref },
    };
    h.stationNode.userData.realvirtual = blocks;
    // Decode an authored file with two identically named targets: the file's
    // verdict must stay ambiguous even though Three.js gave one a suffix.
    const children = h.context.root.children;
    const json = {
      scene: 0, scenes: [{ name: 'Cell', nodes: children.map((_, i) => i) }],
      nodes: children.map(node => ({ name: node === duplicate ? 'Other' : node.name,
        extras: { realvirtual: node.userData.realvirtual ?? {} } })),
    };
    const identity = decodeIdentity({ scene: h.context.root, parser: { json,
      associations: new Map(children.map((node, i) => [node, { nodes: i }])) } } as never)!;
    expect(identity.migratePath(ref.path).reason).toBe(reason);
    h.registry.registerDocument(h.context.root, '', identity);
    expect(h.registry.readStoredRef(h.stationNode, ref)).toMatchObject({ status: 'unresolved', reason });
    const factory = getRegisteredFactories().get(kind)!;
    const deps = {
      scene: h.context.scene, registry: h.registry, signalStore: h.context.signalStore,
      transportManager: new RVTransportManager(), events: h.context.events, reapply: h.context.reapply,
    };
    deps.transportManager.scene = h.context.scene;
    const instances = Object.entries(blocks).map(([key, extras]) => {
      const station = constructComponentOnNode(deps, h.stationNode, key, { ...extras }) as Station;
      expect(station).toBeInstanceOf(kind === 'BarcodeReader' ? RVBarcodeReader : RVMUDataWriter);
      cleanups.push(() => station.dispose());
      expect(station.extrasKey).toBe(key);
      return station;
    });
    const bound = (station: Station) => (station as unknown as { sensor: RVSensor | null }).sensor;
    expect(bound(instances[0])).toBe(h.ownSensor);
    expect(instances[1].Sensor).toBeNull();
    expect(bound(instances[1])).toBeNull();
    expect(h.noSensor()).toHaveLength(1);
    expect(h.noSensor()[0].detail).toContain('Sensor reference does not resolve');
    applySchema(instances[1] as unknown as Record<string, unknown>, factory.schema, {
      Field: 'Code',
      Sensor: { type: 'ComponentReference', componentType: 'Sensor', address: `#${identityIdOf(h.otherSensor.node)}` },
    });
    resolveComponentRefs(instances[1] as unknown as Record<string, unknown>, h.registry, h.context.root);
    instances[1].reapplyConfig();
    expect(bound(instances[1])).toBe(h.otherSensor);
    expect(bound(instances[0])).toBe(h.ownSensor);
    expect(h.noSensor()).toHaveLength(0);
  });

  it('without any sensor reports the hint to add or select one', () => {
    const h = world(kind, undefined, false);
    h.station.init(h.context);
    expect(h.bound()).toBeNull();
    const problems = h.noSensor();
    expect(problems).toHaveLength(1);
    expect(problems[0].detail).toContain('Add a Sensor to this node or select one');
    expect(problems[0].detail).not.toContain('does not resolve');
  });

  it('binds a pending reference through reapplyConfig once it resolves', () => {
    const h = world(kind, REF);
    h.registry.unregisterComponent('Sensor', 'Cell/Other');
    const schema = getRegisteredFactories().get(kind)!.schema;
    applySchema(h.station as unknown as Record<string, unknown>, schema, { Field: 'Code', Sensor: REF });
    resolveComponentRefs(h.station as unknown as Record<string, unknown>, h.registry, h.context.root);
    h.station.init(h.context);
    expect(h.bound()).toBeNull();
    h.registry.register('Sensor', 'Cell/Other', h.otherSensor);
    applySchema(h.station as unknown as Record<string, unknown>, schema, { Field: 'Code', Sensor: REF });
    resolveComponentRefs(h.station as unknown as Record<string, unknown>, h.registry, h.context.root);
    h.station.reapplyConfig();
    expect(h.bound()).toBe(h.otherSensor);
    expect(h.noSensor()).toHaveLength(0);
  });

  it('binds a late-created sensor on its own node through onSceneReady', () => {
    const h = world(kind, undefined, false);
    (h.context as { expectSceneReady: boolean }).expectSceneReady = true;
    h.station.init(h.context);
    expect(h.bound()).toBeNull();
    const late = new RVSensor(h.stationNode, AABB.fromHalfSize(h.stationNode, new Vector3(0.5, 0.5, 0.5)));
    late.UseRaycast = false;
    cleanups.push(() => late.dispose());
    h.registry.register('Sensor', 'Cell/Station', late);
    h.station.onSceneReady();
    expect(h.bound()).toBe(late);
    expect(h.noSensor()).toHaveLength(0);
  });
});

describe('findSameNodeSensor / resolveStationSensor', () => {
  it('re-exports the eager helper and prefers the registry over the component instance', () => {
    expect(findSameNodeSensor).toBe(eagerFindSameNodeSensor);
    const h = world('BarcodeReader');
    h.stationNode.userData._rvComponentInstance = h.otherSensor;
    expect(findSameNodeSensor(h.stationNode, h.registry)).toBe(h.ownSensor);
    expect(findSameNodeSensor(h.stationNode, undefined)).toBe(h.otherSensor);
    h.stationNode.userData._rvComponentInstance = {};
    expect(findSameNodeSensor(h.stationNode, null)).toBeNull();
  });

  it('finds the sensor via the registry and via the node component instance', () => {
    const h = world('BarcodeReader');
    expect(findSameNodeSensor(h.stationNode, h.registry)).toBe(h.ownSensor);
    const bare = world('BarcodeReader', undefined, false);
    expect(findSameNodeSensor(bare.stationNode, bare.registry)).toBeNull();
    bare.stationNode.userData._rvComponentInstance = bare.otherSensor;
    expect(findSameNodeSensor(bare.stationNode, bare.registry)).toBe(bare.otherSensor);
    expect(findSameNodeSensor(bare.stationNode, null)).toBe(bare.otherSensor);
  });

  it('treats a runtime-set reference (resolved instance) as the resolved case', () => {
    const h = world('MUDataWriter');
    const result = resolveStationSensor(h.stationNode, h.registry, h.otherSensor, 'MUDataWriter');
    expect(result).toEqual({ sensor: h.otherSensor, unresolved: false });
  });
});

describe('MUSwitcher through findSameNodeSensor', () => {
  it('still binds the sensor on its own node and reports none otherwise', () => {
    const h = world('BarcodeReader');
    const switcher = new RVMUSwitcher(h.stationNode);
    switcher.init(h.context);
    expect(switcher.getSensor()).toBe(h.ownSensor);
    const bare = world('BarcodeReader', undefined, false);
    const lone = new RVMUSwitcher(bare.stationNode);
    lone.init(bare.context);
    expect(lone.getSensor()).toBeNull();
  });
});
