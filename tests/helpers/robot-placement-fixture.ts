// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Document, NodeIO } from '@gltf-transform/core';
import { Group, Object3D, Scene } from 'three';
import { BakeRegistry } from '../../src/core/engine/rv-bake-registry';
import type { BakedAsset } from '../../src/core/engine/rv-bake-chunk';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { PlacementInstancer } from '../../src/core/engine/rv-placement-instancer';
import { integratePlacedContent, type PlacementHost } from '../../src/core/engine/rv-placement-integrate';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { disposeComponentsInSubtree } from '../../src/core/engine/rv-scene-loader';
import { loadBakedGLB } from './load-baked-glb';

/** Authored identity, independent of runtime names and the reference readers. */
export function identified(name: string, id: string, components = {}): Object3D {
  const node = new Object3D(); node.name = name;
  node.userData.realvirtual = components; setNodeId(node, id);
  return node;
}

/** Six authored drives and one TCP; root and inner-node forms share the geometry.
 * Adapted from spike S2 against the current socket leaf rule: the flange is an
 * ordinary robot node, with no AssetSocket carrying robot-authored children. */
export function robotTree(carried: boolean, legacy = false): Group {
  const tree = new Group(); tree.name = 'RobotAsset'; setNodeId(tree, 'asset-root');
  const rig = carried ? tree : identified('Robot', 'robot');
  if (!carried) tree.add(rig);
  rig.userData.realvirtual.RobotIK = {
    WristType: 'Spherical', TcpOrientationSource: 'TcpNode', TCP: { address: '#tcp' },
    Axis: Array.from({ length: 6 }, (_, i) => ({ type: 'ComponentReference', componentType: 'Drive', address: `#axis-${i}` })),
    a1: .1, a2: -.135, b: 0, c1: .615, c2: .705, c3: .755, c4: .085,
  };
  const positions = [[0, 0, 0], [.1, 0, .615], [0, 0, .705], [0, 0, .135], [.755, 0, 0], [.085, 0, 0]];
  const directions = ['RotationZ', 'RotationY', 'RotationY', 'RotationX', 'RotationY', 'RotationX'];
  let parent: Object3D = rig;
  for (let i = 0; i < 6; i++) {
    const axis = identified(`A${i + 1}`, `axis-${i}`, { Drive: {
      Direction: directions[i], UseLimits: true, LowerLimit: -170, UpperLimit: 170,
      Offset: [15, -12, 23, 31, -17, 42][i],
    } });
    axis.position.fromArray(positions[i]); parent.add(axis); parent = axis;
  }
  const tcp = identified('Snap-ZP-robottcp-robot', 'tcp'); tcp.position.x = .137; parent.add(tcp);
  const path = identified('Path', 'path', { IKPath: {
    RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: carried ? '#asset-root' : '#robot' },
    Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#target' }],
  } });
  rig.add(path); path.add(identified('Target', 'target', { IKTarget: {} }));
  if (legacy) {
    rig.userData.realvirtual.RobotIK.TCP = NodeRegistry.computeNodePath(tcp);
    rig.userData.realvirtual.RobotIK.Axis = Array.from({ length: 6 }, (_, i) => ({
      type: 'ComponentReference', componentType: 'Drive', path: NodeRegistry.computeNodePath(tree.getObjectByName(`A${i + 1}`)!),
    }));
  }
  return tree;
}

/** Encode real GLB bytes; a triangle forces the production destructive bake. */
export async function robotBytes(tree: Object3D): Promise<ArrayBuffer> {
  const doc = new Document(), buffer = doc.createBuffer();
  const positions = doc.createAccessor().setType('VEC3').setBuffer(buffer)
    .setArray(new Float32Array([0, 0, 0, .1, 0, 0, 0, .1, 0]));
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', positions));
  function encode(node: Object3D): ReturnType<Document['createNode']> {
    const result = doc.createNode(node.name).setTranslation(node.position.toArray())
      .setRotation(node.quaternion.toArray()).setScale(node.scale.toArray()).setExtras(node.userData);
    for (const child of node.children) result.addChild(encode(child));
    return result;
  }
  const scene = doc.createScene(tree.name).setExtras(tree.userData);
  for (const child of tree.children) scene.addChild(encode(child));
  scene.addChild(doc.createNode('Body').setMesh(mesh));
  return (await new NodeIO().writeBinary(doc)).slice().buffer as ArrayBuffer;
}

/** Bake once, materialize twice through the real instancer, then register/init. */
export async function robotPlacementFixture(carried = true, nested = false, legacy = false, configure?: (tree: Group) => void) {
  const sourceBakes = new BakeRegistry();
  const tree = robotTree(carried, legacy); configure?.(tree);
  const loaded = await loadBakedGLB('robot-scope.glb', new Scene(), { data: await robotBytes(tree), bakeRegistry: sourceBakes });
  const scene = new Scene(); scene.name = 'Cell'; setNodeId(scene, 'cell-root');
  const registry = new NodeRegistry(); registry.registerDocument(scene);
  const bakeRegistry = new BakeRegistry();
  const placements = new PlacementInstancer({ bakeRegistry: () => bakeRegistry, uber: () => null, isWebGPU: () => false });
  const host: PlacementHost = {
    scene, registry, bakeRegistry, signalStore: loaded.signalStore, transportManager: loaded.transportManager,
    drives: [], ikPaths: [], logicEngine: null, groups: null, placementUberMaterial: null,
    isWebGPU: false, logicRunState: 'active', registerDeferredLogic() {},
  };
  function place(root: Object3D, baked: BakedAsset, occurrence: string, nestedOf?: string) {
    placements.materialize(root, baked, { id: occurrence, occurrence, nestedOf, label: root.name, catalogId: 'robot-scope', pivot: false });
    integratePlacedContent(host, root, { occurrence });
    return root;
  }
  let parent: Object3D = scene;
  let prefix = '';
  let wrapper: Awaited<ReturnType<typeof loadBakedGLB>> | null = null;
  if (nested) {
    const assembly = new Group(); assembly.name = 'Assembly'; setNodeId(assembly, 'assembly-root');
    for (const [i, id] of ['place-a', 'place-b'].entries()) assembly.add(identified(`Instance${i}`, id, { AssetSocket: {} }));
    wrapper = await loadBakedGLB('robot-assembly.glb', new Scene(), { data: await robotBytes(assembly), bakeRegistry: sourceBakes });
    parent = identified('AssemblyOccurrence', 'assembly'); scene.add(parent);
    place(parent, wrapper.bakedAsset!, 'assembly'); prefix = 'assembly/';
  }
  const roots = ['place-a', 'place-b'].map((id, i) => {
    const root = nested ? registry.getNodeByAddress(id, 'assembly')! : identified(`Instance${i}`, id);
    root.name = `Instance${i}`; root.position.set(i * 3, .2, -.4); root.updateMatrix();
    if (!nested) parent.add(root);
    place(root, loaded.bakedAsset!, `${prefix}${id}`, nested ? 'assembly' : undefined);
    return root;
  });
  const occurrences = ['place-a', 'place-b'].map(id => prefix + id);
  const robots = roots.map(root => registry.findInChildren<RVRobotIK>(root, 'RobotIK')!);
  scene.updateWorldMatrix(true, true);
  return { scene, registry, host, placements, place, loaded, roots, occurrences, robots,
    dispose() {
      disposeComponentsInSubtree(registry, scene);
      disposeComponentsInSubtree(loaded.registry, loaded.root);
      if (wrapper) disposeComponentsInSubtree(wrapper.registry, wrapper.root);
      placements.release(scene); sourceBakes.releaseAll();
      for (const asset of [loaded.bakedAsset, wrapper?.bakedAsset]) {
        if (asset) { asset.retired = true; if (asset.instances === 0) asset.dispose(); }
      }
      registry.clear();
    },
  };
}
