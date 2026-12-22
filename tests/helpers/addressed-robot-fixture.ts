// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, Mesh, MeshStandardMaterial, type Group } from 'three';
import { exportAssetGlb } from '../../src/core/editor/rv-asset-glb-export';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { group, withComponent } from '../fixtures/bake-fixture';

export const TCP_ID = 'nid-addressed-tcp';

/** The rig belongs to an asset node; the TCP is claimed only by its address. */
export function addressedRobotTree(): Group {
  const documentRoot = group('AddressedRobot');
  const root = group('Robot');
  documentRoot.add(root);
  setNodeId(root, 'nid-addressed-robot');
  const axisIds = Array.from({ length: 6 }, (_, i) => `nid-addressed-axis-${i + 1}`);
  withComponent(root, 'RobotIK', {
    WristType: 'NonSpherical', TCP: { address: `#${TCP_ID}` },
    Axis: axisIds.map(id => ({ type: 'ComponentReference', address: `#${id}`, componentType: 'Drive' })),
  });
  let parent = root;
  for (let i = 0; i < axisIds.length; i++) {
    const axis = withComponent(group(`A${i + 1}`), 'Drive', {
      Direction: i % 2 === 0 ? 'RotationY' : 'RotationZ',
    });
    setNodeId(axis, axisIds[i]);
    axis.position.set(i === 2 ? 0.2 : 0, 0.1, 0);
    parent.add(axis);
    parent = axis;
  }
  const tcp = group('TCP');
  setNodeId(tcp, TCP_ID);
  tcp.position.set(0, 0.125, 0);
  parent.add(tcp);
  // Real geometry makes loadBakedGLB prove the destructive pipeline ran.
  const body = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshStandardMaterial());
  body.name = 'Body';
  root.add(body);
  const path = withComponent(group('ExistingPath'), 'IKPath', { Path: [] });
  setNodeId(path, 'nid-addressed-path');
  root.add(path);
  return documentRoot;
}

export async function addressedRobotBytes(): Promise<ArrayBuffer> {
  const root = addressedRobotTree();
  return exportAssetGlb(root, root.name);
}
