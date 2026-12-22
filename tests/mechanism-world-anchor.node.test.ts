// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { it, expect } from 'vitest';
import { Document, NodeIO } from '@gltf-transform/core';
import { Scene } from 'three';
import { loadBakedGLB } from './helpers/load-baked-glb';
import type { RVKinematicMechanism } from '@rv-private/kinematic-mechanism/rv-kinematic-mechanism';
// Factory registration must survive type import erasure.
import '@rv-private/kinematic-mechanism/rv-kinematic-mechanism';

it('builds a world-anchored topology from an addressed Transform reference', async () => {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const positions = doc.createAccessor().setType('VEC3')
    .setArray(new Float32Array([0, 0, 0, .02, 0, 0, 0, .02, 0])).setBuffer(buffer);
  const mesh = doc.createMesh().addPrimitive(doc.createPrimitive().setAttribute('POSITION', positions));
  const root = doc.createNode('WorldAnchorMechanism').setTranslation([.8, .2, -.4])
    .setExtras({ realvirtual: { KinematicMechanism: {} } });
  const body = doc.createNode('Body').setTranslation([.1, .2, .3])
    .setExtras({ realvirtual: { NodeId: 'nid-world-anchor-body' } }).setMesh(mesh);
  const joint = doc.createNode('WorldJoint').setTranslation([.02, .03, .04]).setExtras({ realvirtual: {
    KinematicJoint: {
      JointType: 'Revolute', FromNodeTransform: false, BodyA: null,
      BodyB: { type: 'ComponentReference', componentType: 'UnityEngine.Transform', address: '#nid-world-anchor-body' },
      AnchorA: { x: -900, y: 400, z: -100 }, AnchorB: { x: 0, y: 0, z: 0 },
      AxisA: { x: 0, y: 0, z: 1 },
    },
  } });
  root.addChild(body).addChild(joint);
  doc.createScene().addChild(root);
  const data = await new NodeIO().writeBinary(doc);
  const loaded = await loadBakedGLB('world-anchor.glb', new Scene(), { data: data.slice().buffer });
  const mech = loaded.registry.getAll<RVKinematicMechanism>('KinematicMechanism')[0].instance;
  expect(mech.joints[0].BodyB).toBe(loaded.registry.getNodeByAddress('nid-world-anchor-body'));
  expect(mech.joints[0].BodyA).toBeNull();
  expect(mech.topology).not.toBeNull();
  expect(mech.topology!.treeDofs[0].anchorParentLocalMm.toArray()).toEqual([900, 400, -100]);
});
