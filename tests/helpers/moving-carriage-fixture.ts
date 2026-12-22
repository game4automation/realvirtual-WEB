// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** In-memory family/project only: real planner, loader, bakes, history and save. */
import { Box3, BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Vector3 } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { parametricGeneratedNodeId } from '../../src/core/engine/rv-parametric-assembly';
import { buildVariant } from '../../src/core/engine/rv-parametric-family';
import { computeCodeHash } from '../../src/core/engine/rv-parametric-hash';
import { stampJsonIdentity } from '../../src/core/engine/rv-json-identity';
import { parseGlbChunks, rebuildGlbWithJson } from '../../src/core/persistence/rv-glb-chunks';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { SnapPointPlugin } from '../../src/plugins/snap-point';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../../src/plugins/layout-planner/planner-commands';
import { registerLibrarySourceProvider, type LibrarySource } from '../../src/core/library/library-source-registry';
import { LIBRARY_PROJECTS_PROVIDER_ID } from '../../src/core/library/library-origin';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, toArrayBuffer } from './nested-placement-fixture';
import { installFakeDocumentProject } from './fake-document-project';
import { disposePortFixture } from './parametric-port-fixture';

export const CARRIAGE_FAMILY = 'fixture-moving-family';
export const AXIS = 'fixture-axis';
export const carriageName = (n: number) => `Carriage_${n}`;
export const mountName = (n: number) => `Snap-YP-robotmount${n === 1 ? '' : `_${n}`}`;
export const mountId = (n: number) => parametricGeneratedNodeId(CARRIAGE_FAMILY, mountName(n));
export const mountAddress = (n: number) => `${AXIS}#${mountId(n)}`;
const ORIGIN = { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: 'moving-carriage-fixtures' };
const DOC = 'moving-carriages';
const PATH = 'Carriages.glb';

const RULES = (externalAxes: boolean) => `function generate(v) {
  var instances = [], nodes = [], components = [];
  for (var i = 1; i <= v.Carriages; i++) {
    var carriage = 'Carriage_' + i;
    var mount = 'Snap-YP-robotmount' + (i === 1 ? '' : '_' + i);
    instances.push({part:'Plate',name:carriage,positionMm:[(i-1)*500,0,0]});
    nodes.push({name:mount,parent:carriage,positionMm:[0,405,0]});
    components.push({node:carriage,type:'Drive',fields:{Direction:'LinearX',TargetSpeed:100,StartPosition:0,UseLimits:true,LowerLimit:0,UpperLimit:3000}});
    components.push({node:mount,type:'AssetSocket',fields:{Accepts:['robotmount']}});
    ${externalAxes ? "components.push({node:carriage,type:'ExternalAxis',fields:{Robot:mount,Role:'RobotBase'}});" : ''}
  }
  return {instances:instances,nodes:nodes,components:components,messages:[]};
}`;

async function familyBytes(externalAxes: boolean) {
  const root = new Group(); root.name = 'AxisFixture';
  const family = new Group(); family.name = 'Family'; setNodeId(family, CARRIAGE_FAMILY);
  const parts = new Group(); parts.name = '_Parts'; parts.scale.setScalar(.001);
  const plate = new Group(); plate.name = 'Plate';
  plate.add(new Mesh(new BoxGeometry(100, 20, 100), new MeshStandardMaterial()));
  parts.add(plate); family.add(parts); root.add(family);
  const rules = RULES(externalAxes);
  family.userData.realvirtual.ParametricComponent = {
    ApiVersion: 1, Code: rules, CodeHash: await computeCodeHash(rules),
    Params: [{ Name: 'Carriages', Type: 'int', Min: 1, Max: 3, Default: 2 }], Values: { Carriages: 2 },
  };
  const variant = await buildVariant(family);
  if (!variant.ok) throw new Error(variant.error.message);
  family.add(variant.root);
  family.userData.realvirtual.ParametricComponent.BakedInputHash = variant.inputs.inputHash;
  // The planner floor-centres the axis content. Author the legacy reference
  // exactly at mount 1 after that preparation, rather than merely near it.
  root.updateMatrixWorld(true);
  const bounds = new Box3().setFromObject(variant.root), pivot = bounds.getCenter(new Vector3());
  pivot.y = bounds.min.y;
  const home = variant.root.getObjectByName(mountName(1))!.getWorldPosition(new Vector3()).sub(pivot);
  try { return { bytes: await objectToGlb(root), legacyPosition: home.toArray() as [number, number, number] }; }
  finally { variant.dispose(); disposePortFixture(root); }
}

async function robotBytes() {
  const root = new Group(); root.name = 'RobotFixture';
  const joint = new Group(); joint.name = 'RobotJoint'; setNodeId(joint, 'fixture-robot-joint');
  joint.userData.realvirtual.Drive = { Direction: 'RotationY', StartPosition: 0, TargetSpeed: 0 };
  const mesh = new Mesh(new BoxGeometry(.16, .4, .12), new MeshStandardMaterial());
  mesh.position.y = .2; joint.add(mesh); root.add(joint);
  const mate = new Object3D(); mate.name = 'Snap-ZP-robotmount'; setNodeId(mate, 'fixture-robot-mate');
  root.add(mate);
  try { return await objectToGlb(root); }
  finally { disposePortFixture(root); }
}

export async function movingCarriageFixture(legacy = false, robotContent?: ArrayBuffer, externalAxes = true) {
  const axisFixture = await familyBytes(externalAxes), robot = robotContent ?? await robotBytes();
  const entries: LibraryCatalogEntry[] = [
    { id: 'axis', documentId: 'axis', name: 'Axis', category: 'custom', glbUrl: dataUrlOf(axisFixture.bytes), libraryOrigin: ORIGIN },
    { id: 'robot', documentId: 'robot', name: 'Robot', category: 'robot', glbUrl: dataUrlOf(robot), libraryOrigin: ORIGIN },
    { id: 'robot-replacement', documentId: 'robot-replacement', name: 'Replacement', category: 'robot', glbUrl: dataUrlOf(robot), libraryOrigin: ORIGIN },
  ];
  const source: LibrarySource = {
    id: ORIGIN.sourceId, label: 'Carriage fixture', kind: 'project', loaded: true, writable: false, error: null,
    listEntries: () => entries,
    getEntry: id => entries.find(e => e.id === id) ?? null,
    async resolveAsset(id) {
      const entry = entries.find(e => e.id === id);
      if (!entry) throw new Error(`Unknown fixture ${id}`);
      return { url: entry.glbUrl! };
    },
  };
  const unregister = registerLibrarySourceProvider({ id: ORIGIN.providerId, listSources: () => [source], subscribe: () => () => {} });
  const layout = new Group(); layout.name = 'Layout';
  const axis = referenceNode('Axis', AXIS, entries[0].glbUrl!, true, [0,0,0], 'axis');
  Object.assign(axis.userData.realvirtual.AssetReference, ORIGIN); layout.add(axis);
  if (legacy) {
    const old = referenceNode('LegacyRobot', 'fixture-legacy', entries[1].glbUrl!, true, axisFixture.legacyPosition, 'robot');
    old.scale.setScalar(.001); Object.assign(old.userData.realvirtual.AssetReference, ORIGIN); layout.add(old);
  }
  const chunks = parseGlbChunks(await objectToGlb(layout)); stampJsonIdentity(chunks.json);
  const bytes = toArrayBuffer(rebuildGlbWithJson(chunks));
  const boot = await bootRealLoaderViewer(), viewer = boot.h.viewer;
  const planner = new LayoutPlannerPlugin(); viewer.use(planner); viewer.use(new SnapPointPlugin());
  const project = installFakeDocumentProject({ documents: [{ id: DOC, name: 'Carriages', path: PATH }],
    files: { [PATH]: new Uint8Array(bytes) } });
  const previous = getSceneStore(), store = new SceneStore(viewer); setSceneStore(store);
  await store.openDocument(DOC, { updateUrl: false, modeDecidedByCaller: true });
  await viewer.whenSceneReady();
  planner.store.addCatalogDirect('carriage-fixture', { version: '1.0', name: 'Carriage fixtures', entries });
  const reg = new CommandRegistry(); ensurePlannerCommandsRegistered(reg);
  const run = (id: string, args: unknown, origin: 'ui' | 'mcp' = 'mcp') => reg.execute(id, args, { viewer, origin });
  const node = (id: string) => viewer.registry!.getNodeByAddress(id, AXIS)!;
  const socket = (n: number) => node(mountId(n));
  const driveNode = (n: number) => node(parametricGeneratedNodeId(CARRIAGE_FAMILY, carriageName(n)));
  return { viewer, planner, store, project, reg, run, socket, driveNode,
    root: () => planner.getPlacedRootById(AXIS)!,
    attach: (n: number) => run('layout.snapAttach', { targetId: AXIS, catalogId: 'robot', targetSnapName: mountName(n) }),
    async reload() {
      await store.openDocument(DOC, { updateUrl: false, modeDecidedByCaller: true });
      await viewer.whenSceneReady();
    },
    saved: () => project.files.get(PATH)!,
    dispose() { store.dispose(); setSceneStore(previous!); boot.h.dispose(); project.restore(); unregister(); },
  };
}
export type MovingCarriageFixture = Awaited<ReturnType<typeof movingCarriageFixture>>;
