// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Exercise the production construction paths, including the editor's COPIED
// fields. No test assigns a resolved Sensor directly to a station.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { buildInitContext } from '../src/core/engine/rv-init-context';
import { decodeIdentity } from '../src/core/engine/rv-decode-identity';
import { getRegisteredFactories, registerComponent, type ComponentSchema, type RVComponent } from '../src/core/engine/rv-component-registry';
import { stripRuntimeCloneExtras } from '../src/core/engine/rv-runtime-clone';
import { replicateCloneComponents, whenRuntimeReplicasReady, RV_CLONE_REPLICAS_KEY } from '../src/core/engine/rv-runtime-clone-replicas';
import {
  constructComponentOnNode, createRuntimeNode, processExtras, type RuntimeNodeDeps,
} from '../src/core/engine/rv-scene-loader';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import { reapplySchemaForComponent } from '../src/core/hmi/scene/rv-scene-executors';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

type Kind = 'MUDataWriter' | 'BarcodeReader';
type Station = RVMUDataWriter | RVBarcodeReader;
type ReferenceCase = 'missing' | 'ambiguous' | 'late';
const paths = ['editor add', 'editor redo', 'editor restore', 'editor clone'] as const;
type ConstructionPath = typeof paths[number];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  resetProblemsForTests();
});

// Stations do not declare runtimeClone: 'replicate'. Test the replica-builder
// contract with an explicitly replicating component, without changing their
// production capabilities or retaining authored extras on runtime clones.
class ExtrasKeyReplicaProbe implements RVComponent {
  static readonly schema: ComponentSchema = {};
  isOwner = true;
  extrasKey: string | undefined;
  constructor(readonly node: Object3D) {}
  init(): void {}
}
const PROBE = 'StationExtrasKeyReplicaProbe';
registerComponent({
  type: PROBE, schema: ExtrasKeyReplicaProbe.schema,
  capabilities: { runtimeClone: 'replicate' },
  create: node => new ExtrasKeyReplicaProbe(node),
  beforeSchema: (instance, _fields, key) => { (instance as ExtrasKeyReplicaProbe).extrasKey = key; },
});

it('carries the concrete note.type through the real runtime clone strip and replica builder', async () => {
  await whenRuntimeReplicasReady();
  const h = world('MUDataWriter', 'late');
  processExtras(h.root, buildInitContext(h.deps));
  const template = new Object3D(); template.name = 'Template'; h.root.add(template);
  template.userData.realvirtual = { [PROBE]: {}, [`${PROBE}_2`]: {} };
  for (const key of Object.keys(template.userData.realvirtual)) {
    constructComponentOnNode(h.deps, template, key, {});
  }
  const clone = template.clone(true); clone.name = 'Replica'; h.root.add(clone);
  stripRuntimeCloneExtras(clone);
  expect(clone.userData.realvirtual).toBeUndefined();
  expect(clone.userData[RV_CLONE_REPLICAS_KEY].map((note: { type: string }) => note.type))
    .toEqual([PROBE, `${PROBE}_2`]);
  const handle = replicateCloneComponents(clone, template, { ...h.deps, root: h.root }, null)!;
  expect(handle).not.toBeNull();
  cleanups.push(() => handle.dispose());
  expect(handle.instances.map(instance => (instance as ExtrasKeyReplicaProbe).extrasKey))
    .toEqual([PROBE, `${PROBE}_2`]);
  expect(h.registry.getComponentsAt('Cell/Replica')).toHaveLength(0);
});

const collider = () => ({ center: { x: 0, y: 0, z: 0 }, size: { x: 100, y: 100, z: 100 } });
const emptyStation = () => ({ Field: 'Code', Sensor: null });
const bound = (station: Station) => (station as unknown as { sensor: RVSensor | null }).sensor;

function world(kind: Kind, referenceCase: ReferenceCase) {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Cell'; scene.add(root);
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const transportManager = new RVTransportManager(); transportManager.scene = scene;
  const events = new EventEmitter<ViewerEvents>();
  const deps: RuntimeNodeDeps = { scene, registry, signalStore, transportManager, events };
  const stationNode = new Object3D(); stationNode.name = 'Station';
  const other = new Object3D(); other.name = 'Other';
  const duplicate = new Object3D(); duplicate.name = 'Other_1';
  const late = new Object3D(); late.name = 'Late';
  other.userData.realvirtual = { Sensor: { UseRaycast: false }, BoxCollider: collider() };
  duplicate.userData.realvirtual = { Sensor: { UseRaycast: false }, BoxCollider: collider() };
  late.userData.realvirtual = { BoxCollider: collider() };
  root.add(stationNode, other, duplicate, late);
  const ref = { type: 'ComponentReference', componentType: 'Sensor',
    path: referenceCase === 'missing' ? 'Missing' : referenceCase === 'ambiguous' ? 'Other' : 'Late' };
  const fields = { Field: 'Code', Sensor: ref };
  // Include the reference in the file's authored index even when a test later
  // removes its block to rebuild it through editor.addComponent.
  stationNode.userData.realvirtual = {
    Sensor: { UseRaycast: false }, BoxCollider: collider(),
    [kind]: emptyStation(), [`${kind}_1`]: emptyStation(), [`${kind}_2`]: fields,
  };
  const children = root.children;
  const identity = decodeIdentity({ scene: root, parser: {
    json: { scene: 0, scenes: [{ name: 'Cell', nodes: children.map((_, i) => i) }],
      nodes: children.map(n => ({ name: n === duplicate ? 'Other' : n.name,
        extras: { realvirtual: n.userData.realvirtual } })) },
    associations: new Map(children.map((n, i) => [n, { nodes: i }])),
  } } as never)!;
  if (referenceCase !== 'late') expect(identity.migratePath(ref.path).reason).toBe(referenceCase);
  registry.registerDocument(root, '', identity);

  const viewer = Object.assign(events, {
    scene, registry, signalStore, transportManager,
    currentModelRoot: root, instancePickIndex: null, drives: [], logicRunState: 'active',
    initContext: () => buildInitContext(deps),
    markRenderDirty() {}, markShadowsDirty() {}, registerDeferredLogic() {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {},
    getPlugin: () => undefined, selectionManager: { select() {} },
  }) as unknown as RVViewer;
  cleanups.push(() => {
    const instances = new Set<unknown>();
    root.traverse(n => {
      for (const [, instance] of registry.getComponentsAt(NodeRegistry.computeNodePath(n))) {
        instances.add(instance);
      }
    });
    for (const instance of instances) (instance as { dispose?: () => void }).dispose?.();
  });
  return { root, stationNode, registry, deps, viewer, fields, ref, late };
}

async function construct(kind: Kind, referenceCase: ReferenceCase, path: ConstructionPath) {
  const h = world(kind, referenceCase);
  const key = `${kind}_2`;
  delete h.stationNode.userData.realvirtual[key];
  processExtras(h.root, buildInitContext(h.deps));
  expect(h.registry.getByPath(key, 'Cell/Station')).toBeNull();
  let node = h.stationNode;
  const doc = scratchAssetDocument(h.viewer);
  cleanups.push(() => doc.dispose());
  expect(doc.addComponent('Cell/Station', kind, h.fields)).toBe(key);
  await doc.whenIdle();
  if (path === 'editor redo') {
    await doc.undo();
    expect(h.registry.getByPath(key, 'Cell/Station')).toBeNull();
    expect(h.stationNode.userData.realvirtual[key]).toBeUndefined();
    await doc.redo();
  } else if (path === 'editor restore') {
    doc.removeComponent('Cell/Station', key);
    await doc.whenIdle();
    expect(h.registry.getByPath(key, 'Cell/Station')).toBeNull();
    await doc.undo();
  } else if (path === 'editor clone') {
    expect(await doc.cloneNode('Cell/Station', { name: 'Copy' })).toBe('Cell/Copy');
    node = h.registry.getNode('Cell/Copy')!;
  }
  const nodePath = NodeRegistry.computeNodePath(node);
  const base = h.registry.getByPath<Station>(kind, nodePath)!;
  const station = h.registry.getByPath<Station>(key, nodePath)!;
  const own = h.registry.getByPath<RVSensor>('Sensor', nodePath)!;
  const stationClass = kind === 'MUDataWriter' ? RVMUDataWriter : RVBarcodeReader;
  expect(base).toBeInstanceOf(stationClass);
  expect(station).toBeInstanceOf(stationClass);
  expect(station).not.toBe(base);
  expect(own).toBeInstanceOf(RVSensor);
  expect(base.extrasKey).toBe(kind);
  expect(station.extrasKey).toBe(key);
  expect(bound(base)).toBe(own);
  const problems = () => getProblems().filter(p => p.code === 'mu-data-no-sensor' && p.title.endsWith(`: ${node.name}`));
  return { ...h, key, node, nodePath, base, station, own, problems };
}

describe.each(['MUDataWriter', 'BarcodeReader'] as const)('%s concrete extras keys', kind => {
  it.each(['processExtras', 'runtime node'] as const)('%s registers each base and numbered station once and preserves its extras', path => {
    const h = world(kind, 'missing');
    const keys = [kind, `${kind}_1`, `${kind}_2`];
    h.stationNode.userData.realvirtual[kind] = { Field: 'BaseCode', Sensor: null };
    h.fields.Field = 'NumberedCode';
    const extras = structuredClone(h.stationNode.userData.realvirtual);
    // The registry map alone would hide a second registration under the same key.
    const register = vi.spyOn(h.registry, 'register');
    cleanups.push(() => register.mockRestore());
    processExtras(h.root, buildInitContext(h.deps));
    const node = path === 'processExtras' ? h.stationNode : createRuntimeNode(h.deps, {
      parentPath: 'Cell', name: 'RuntimeStation', position: [0, 0, 0],
      quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
      components: h.stationNode.userData.realvirtual,
    })!;
    expect(node).not.toBeNull();
    const nodePath = NodeRegistry.computeNodePath(node);
    const isStation = (type: string) => type === kind || type.startsWith(`${kind}_`);
    const registrations = register.mock.calls.filter(([type, at]) => at === nodePath && isStation(type));
    expect(registrations.map(([type]) => type)).toEqual(keys);
    const stations = keys.map(key => h.registry.getByPath<Station>(key, nodePath)!);
    expect(new Set(stations).size).toBe(3);
    expect(h.registry.getComponentsAt(nodePath).filter(([type]) => isStation(type)))
      .toEqual(keys.map((key, i) => [key, stations[i]]));
    const own = h.registry.getByPath<RVSensor>('Sensor', nodePath);
    expect(own).toBeInstanceOf(RVSensor);
    for (const [i, station] of stations.entries()) {
      expect(station).toBeInstanceOf(kind === 'MUDataWriter' ? RVMUDataWriter : RVBarcodeReader);
      expect(station).toBe(registrations[i][2]);
      expect(station.extrasKey).toBe(keys[i]);
      expect(station.Field).toBe(extras[keys[i]].Field);
      expect(station.Sensor).toBeNull();
    }
    expect(bound(stations[0])).toBe(own);
    expect(bound(stations[1])).toBe(own);
    expect(bound(stations[2])).toBeNull();
    expect(node.userData.realvirtual).toEqual(extras);
    // Runtime creation leaves the original Station and its missing reference in place.
    const problems = getProblems().filter(p => p.code === 'mu-data-no-sensor');
    const nodes = path === 'processExtras' ? [node] : [h.stationNode, node];
    expect(problems).toHaveLength(nodes.length);
    for (const stationNode of nodes) {
      const local = problems.filter(p => p.title === `${kind}: ${stationNode.name}`);
      expect(local).toHaveLength(1);
      expect(local[0].detail).toContain('Sensor reference does not resolve');
    }
  });

  it('uses the base key only when the optional hook key is absent', () => {
    const node = new Object3D();
    const extras = { Field: 'Code', Sensor: null };
    node.userData.realvirtual = { [`${kind}_2`]: extras };
    const factory = getRegisteredFactories().get(kind)!;
    const station = factory.create(node, null) as Station;
    factory.beforeSchema!(station, { ...extras }, `${kind}_2`);
    expect(station.extrasKey).toBe(`${kind}_2`);
    factory.beforeSchema!(station, extras);
    expect(station.extrasKey).toBe(kind);
  });

  describe.each(paths)('%s construction', path => {
    it.each(['missing', 'ambiguous'] as const)('keeps a %s authored reference unresolved beside the base instance', async reason => {
      const h = await construct(kind, reason, path);
      expect(h.station.Sensor).toBeNull();
      expect(bound(h.station)).toBeNull();
      expect(h.problems()).toHaveLength(1);
      expect(h.problems()[0].detail).toContain('Sensor reference does not resolve');
      expect(h.node.userData.realvirtual[h.key].Sensor).toEqual(h.ref);
      // The shared resolver must preserve the authored verdict on a retry too.
      reapplySchemaForComponent(h.viewer, h.nodePath, h.key);
      expect(h.station.Sensor).toBeNull();
      expect(bound(h.station)).toBeNull();
      expect(bound(h.base)).toBe(h.own);
      expect(h.problems()).toHaveLength(1);
    });

    it('binds a late-registered target through the actual schema/reference reapply path', async () => {
      const h = await construct(kind, 'late', path);
      expect(h.station.Sensor).toBeNull();
      expect(bound(h.station)).toBeNull();
      expect(h.problems()).toHaveLength(1);
      expect(h.problems()[0].detail).toContain('Sensor reference does not resolve');
      h.late.userData.realvirtual.Sensor = { UseRaycast: false };
      const target = constructComponentOnNode(h.deps, h.late, 'Sensor', { UseRaycast: false }) as RVSensor;
      expect(target).toBeInstanceOf(RVSensor);
      reapplySchemaForComponent(h.viewer, h.nodePath, h.key);
      expect(h.station.Sensor).toBe(target);
      expect(bound(h.station)).toBe(target);
      expect(bound(h.base)).toBe(h.own);
      expect(h.problems()).toHaveLength(0);
      expect(h.node.userData.realvirtual[h.key].Sensor).toEqual(h.ref);
    });
  });
});
