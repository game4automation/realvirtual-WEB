// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { createTestViewer } from './create-test-viewer';
import { register } from '@rv-private/features/robot-tool-tcp.register';
import type { RVRobotIK } from '../../src/core/engine/rv-robot-ik';

export function tcpNode(name: string, id: string, components: Record<string, unknown> = {}): Object3D {
  const node = new Object3D(); node.name = name;
  node.userData.realvirtual = components; setNodeId(node, id);
  return node;
}

export function body(root: Object3D): void {
  const mesh = new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial());
  mesh.name = 'Body'; root.add(mesh);
}

export async function toolUrl(ports = 1, offset = .2): Promise<string> {
  const root = new Group(); root.name = 'Tool'; setNodeId(root, 'tool-root'); body(root);
  for (let i = 0; i < ports; i++) {
    const port = tcpNode('Snap-ZP-robottcp', `tool-tcp-${i}`); port.position.x = offset + i * .03; root.add(port);
  }
  const bytes = new Uint8Array(await objectToGlb(root));
  return URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
}

export function robotTree(url?: string, options: { own?: boolean; declared?: boolean } = {}): Group {
  const root = new Group(); root.name = 'Robot'; setNodeId(root, 'robot-root'); body(root);
  root.userData.realvirtual.RobotIK = {
    WristType: 'Spherical', TcpOrientationSource: 'TcpNode',
    TCP: options.own === false ? null : { address: '#tcp' },
    ToolSocket: options.declared === false ? null : { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' },
    Axis: Array.from({ length: 6 }, (_, i) => ({ type: 'ComponentReference', componentType: 'Drive', address: `#axis-${i}` })),
  };
  const positions = [[0, 0, 0], [.1, 0, .615], [0, 0, .705], [0, 0, .135], [.755, 0, 0], [.085, 0, 0]];
  const directions = ['RotationZ', 'RotationY', 'RotationY', 'RotationX', 'RotationY', 'RotationX'];
  let parent: Object3D = root;
  for (let i = 0; i < 6; i++) {
    const axis = tcpNode(`A${i + 1}`, `axis-${i}`, { Drive: { Direction: directions[i] } });
    axis.position.fromArray(positions[i]); parent.add(axis); parent = axis;
  }
  const tcp = tcpNode('TCP', 'tcp'); tcp.position.x = .137; parent.add(tcp);
  parent.add(tcpNode('Socket', 'socket', { AssetSocket: {}, ...(url ? {
    AssetReference: { assetId: url, path: url },
  } : {}) }));
  return root;
}

export async function tcpViewer(feature = true) {
  const h = await createTestViewer('webgl', { desRunner: false });
  h.viewer.setSimulationPaused('tool-tcp-test', true);
  if (feature) await register(h.viewer);
  return h;
}

export function robots(h: Awaited<ReturnType<typeof tcpViewer>>): RVRobotIK[] {
  return h.viewer.registry!.getAll<RVRobotIK>('RobotIK').map(r => r.instance);
}

export async function loadRobot(h: Awaited<ReturnType<typeof tcpViewer>>, url?: string, options = {}) {
  await h.viewer.loadModel('robot.glb', { data: await objectToGlb(robotTree(url, options)) });
  await h.viewer.whenSceneReady();
  return robots(h)[0];
}
