// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Writer fixtures: authored reference nodes, never a planner snapshot. */
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { dataUrlOf } from './nested-placement-fixture';
import type { BakeResolver } from '../../src/core/hmi/scene/rv-scene-glb-bake';
import { parseGlbChunks } from '../../src/core/persistence/rv-glb-chunks';
import { assembleGlb } from './glb-fixture';

export const SOCKET_ADDRESS = '#nid-socket';
export const SOCKET_PATH = 'Layout/Robot/Snap-ZP-robotflange';
export const OTHER_ADDRESS = '#nid-drive';
export const OTHER_PATCH = { Drive: { TargetSpeed: 123 } };

export const socketBakeResolver: BakeResolver = {
  locate(path) {
    if (path === 'Layout/Robot') return { kind: 'root', index: 0 };
    if (path === SOCKET_PATH) return {
      kind: 'referenced', referenceNodePath: 'Layout/Robot',
      nodeId: 'nid-socket', sourceKey: 'robot', address: SOCKET_ADDRESS,
    };
    return null;
  },
};

export function socketDocument(socketReference?: Record<string, unknown>): ArrayBuffer {
  return assembleGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'Layout', nodes: [0], extras: { realvirtual: { NodeId: 'nid-layout', idVersion: 1 } } }],
    nodes: [{
      name: 'Robot', translation: [1, 2, 3],
      extras: { realvirtual: {
        NodeId: 'plc-robot',
        AssetReference: { assetId: 'robot' },
        AssetOverrides: { byAddress: {
          [OTHER_ADDRESS]: OTHER_PATCH,
          ...(socketReference === undefined ? {} : {
            [SOCKET_ADDRESS]: { AssetReference: socketReference },
          }),
        } },
      } },
    }],
  }, null);
}

export function savedOverrides(bytes: ArrayBuffer | Uint8Array): Record<string, unknown> {
  const json = parseGlbChunks(bytes).json;
  const nodes = json.nodes as Array<{ extras: { realvirtual: { AssetOverrides: { byAddress: Record<string, unknown> } } } }>;
  return nodes[0].extras.realvirtual.AssetOverrides.byAddress;
}

export const ROBOT_PLACEMENTS = ['plc-robot-a', 'plc-robot-b'] as const;
export const TOOL_TCP_ID = 'nid-tool-tcp';

/** Two occurrences share every robot/tool NodeId; only their placement ids differ. */
export async function twoSocketRobots(): Promise<{ base: ArrayBuffer; toolReference: Record<string, string> }> {
  const robot = new Group(); robot.name = 'Robot';
  robot.add(new Mesh(new BoxGeometry(.2, .2, .2), new MeshStandardMaterial()));
  const drive = new Object3D(); drive.name = 'Axis'; setNodeId(drive, 'nid-drive');
  drive.userData.realvirtual.Drive = { Direction: 'RotationZ', TargetSpeed: 1 };
  const socket = new Object3D(); socket.name = 'Snap-ZP-robotflange'; setNodeId(socket, 'nid-socket');
  socket.userData.realvirtual.AssetSocket = {};
  drive.add(socket); robot.add(drive);
  const robotPath = dataUrlOf(await objectToGlb(robot));
  const tool = new Group(); tool.name = 'Tool';
  tool.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  const tcp = new Object3D(); tcp.name = 'Snap-ZP-robottcp'; setNodeId(tcp, TOOL_TCP_ID); tool.add(tcp);
  const toolReference = { assetId: 'tool', path: dataUrlOf(await objectToGlb(tool)) };
  const base = assembleGlb({
    asset: { version: '2.0' }, scene: 0,
    scenes: [{ name: 'Layout', nodes: [0, 1], extras: { realvirtual: { NodeId: 'nid-layout', idVersion: 1 } } }],
    nodes: ROBOT_PLACEMENTS.map((id, i) => ({
      name: `Robot${i}`, translation: [i * 2, 0, 0],
      extras: { realvirtual: { NodeId: id,
        AssetReference: { assetId: 'robot', path: robotPath },
        AssetOverrides: { byAddress: { [OTHER_ADDRESS]: OTHER_PATCH } },
      } },
    })),
  }, null);
  return { base, toolReference };
}
