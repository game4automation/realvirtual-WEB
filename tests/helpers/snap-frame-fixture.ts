// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { stampJsonIdentity } from '../../src/core/engine/rv-json-identity';
import { parseGlbChunks, rebuildGlbWithJson } from '../../src/core/persistence/rv-glb-chunks';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { SnapPointPlugin } from '../../src/plugins/snap-point';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../../src/plugins/layout-planner/planner-commands';
import { bootRealLoaderViewer, dataUrlOf, referenceNode, toArrayBuffer } from './nested-placement-fixture';
import { installFakeDocumentProject } from './fake-document-project';

export async function snapAsset(name: string, portName: string, scale: [number,number,number] = [1,1,1], tcp = false, mechanism = false) {
  const root = new Group(); root.name = name;
  const mesh = new Mesh(new BoxGeometry(.1,.1,.1),new MeshStandardMaterial()); root.add(mesh);
  if (mechanism) {
    const drive = new Object3D();
    drive.name = 'Mechanism';
    drive.userData.realvirtual = { Drive: { Direction: 'LinearX', TargetSpeed: 0 } };
    root.add(drive);
  }
  const port = new Object3D(); port.name = portName; port.scale.set(...scale); setNodeId(port,`${name}-port`);
  root.add(port);
  if (tcp) {
    const tip = new Object3D(); tip.name = 'Snap-ZP-robottcp'; tip.position.z = .2;
    setNodeId(tip,'tool-tcp'); root.add(tip);
  }
  const bytes = await objectToGlb(root);
  mesh.geometry.dispose(); (mesh.material as MeshStandardMaterial).dispose();
  // GLTFLoader decomposes node.matrix, and Three.js replaces a singular frame
  // with unit scale there. Encode this authored port as TRS so the real loader
  // and destructive bake deliver the intended zero scale to the attach guard.
  const chunks = parseGlbChunks(bytes);
  const authoredPort = (chunks.json.nodes as Array<Record<string, unknown>>).find(node => node.name === portName)!;
  delete authoredPort.matrix;
  authoredPort.scale = [...scale];
  return dataUrlOf(rebuildGlbWithJson(chunks).slice().buffer);
}

/** Full planner, real byte loader, destructive bakes and real document history; in-memory project only. */
export async function snapFrameFixture(opts: {targetScale?:[number,number,number];outerScale?:number;legacy?:boolean;legacyMechanism?:boolean} = {}) {
  const targetUrl = await snapAsset('Axis','Snap-ZP-fixture',opts.targetScale);
  const ownUrl = await snapAsset('Robot','Snap-ZN-fixture',[1,1,1],false,opts.legacy === true && opts.legacyMechanism !== false);
  const layout = new Group(); layout.name = 'Layout';
  const host = referenceNode('Axis','host',targetUrl,true,[0,0,0]);
  host.scale.setScalar(opts.outerScale ?? 1);
  layout.add(host);
  if (opts.legacy) {
    const robot = referenceNode('LegacyCRX','legacy-robot',ownUrl,true,[0,.405,0]);
    robot.scale.setScalar(.001); layout.add(robot);
    const beltUrl = await snapAsset('BeltConveyor','Snap-ZP-convroll');
    const toolUrl = await snapAsset('VacuumTool','Snap-ZN-robotflange',[1,1,1],true);
    const beltA = referenceNode('BeltConveyor_1','belt-a',beltUrl,true,[1,0,0]);
    const beltB = referenceNode('BeltConveyor_2','belt-b',beltUrl,true,[1,0,.1]);
    const tool = referenceNode('VacuumTool','vacuum-tool',toolUrl,true,[0,.405,.3]);
    tool.rotation.y = .4; layout.add(beltA,beltB,tool);
  }
  const chunks = parseGlbChunks(await objectToGlb(layout)); stampJsonIdentity(chunks.json);
  const bytes = toArrayBuffer(rebuildGlbWithJson(chunks));
  const boot = await bootRealLoaderViewer();
  const viewer = boot.h.viewer;
  const planner = new LayoutPlannerPlugin(); viewer.use(planner); viewer.use(new SnapPointPlugin());
  const project = installFakeDocumentProject({documents:[{id:'frame-doc',path:'Layout.glb',name:'Layout'}],files:{'Layout.glb':new Uint8Array(bytes)}});
  const previous = getSceneStore();
  const store = new SceneStore(viewer); setSceneStore(store);
  await store.openDocument('frame-doc',{updateUrl:false,modeDecidedByCaller:true});
  await viewer.whenSceneReady();
  const entry = {id:'fixture-robot',name:'Robot',category:'robot' as const,glbUrl:ownUrl};
  planner.store.addCatalogDirect('frame-fixture',{version:'1.0',name:'Frame fixture',entries:[entry]});
  const reg = new CommandRegistry(); ensurePlannerCommandsRegistered(reg);
  return {viewer,planner,store,project,reg,bytes,boot,
    run:(origin:'ui'|'mcp' = 'mcp') => reg.execute('layout.snapAttach',{targetId:'host',catalogId:entry.id,targetSnapName:'Snap-ZP-fixture'},{viewer,origin}),
    dispose() {store.dispose();setSceneStore(previous!);boot.h.dispose();project.restore();},
  };
}
export type SnapFrameFixture = Awaited<ReturnType<typeof snapFrameFixture>>;
