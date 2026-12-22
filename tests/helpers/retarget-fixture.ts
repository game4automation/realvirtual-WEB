// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Synthetic Unity re-export: authored path changes, and therefore seeded identity changes. */
import { Group, Object3D } from 'three';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { seedNodeId } from '../../src/core/engine/rv-node-id-seed.mjs';
import { setAssetReference, setAssetOverrides } from '../../src/core/engine/rv-asset-reference';

export const OLD_ROBOT_ID = seedNodeId('Rig/Robot');
export const NEW_ROBOT_ID = seedNodeId('Rig/RobotRenamed');
export const robotRef = (address: string) => ({ type: 'ComponentReference', componentType: 'RobotIK', address });

export function retargetFixture(options: { renamed?: boolean; placements?: number; candidates?: number; fields?: number } = {}) {
  const root = new Group(); root.name = 'Scene'; setNodeId(root, 'scene');
  const registry = new NodeRegistry();
  const placements: Object3D[] = [];
  const robots: Object3D[] = [];
  const path = new Object3D(); path.name = 'Path'; setNodeId(path, 'path');
  path.userData.realvirtual.IKPath = { RobotIK: robotRef(`p1#${OLD_ROBOT_ID}`) };
  root.add(path);
  for (let i = 1; i <= (options.placements ?? 2); i++) {
    const placement = new Group(); placement.name = `Placement${i}`; setNodeId(placement, `p${i}`);
    setAssetReference(placement, { assetId: 'synthetic-robot', path: 'synthetic.glb' });
    setAssetOverrides(placement, { byAddress: { [`#${OLD_ROBOT_ID}`]: { RobotIK: { Speed: 10 } } } });
    for (let c = 0; c < (options.candidates ?? 1); c++) {
      const robot = new Object3D(); robot.name = (options.renamed === false ? 'Robot' : 'RobotRenamed') + (c ? c : '');
      setNodeId(robot, c ? seedNodeId(`Rig/${robot.name}`) : options.renamed === false ? OLD_ROBOT_ID : NEW_ROBOT_ID);
      robot.userData.realvirtual.RobotIK = {};
      // An asset-internal reference is deliberately broken, but belongs to its own file.
      robot.userData.realvirtual.IKPath = { RobotIK: robotRef(`#asset-internal-missing`) };
      placement.add(robot); robots.push(robot);
    }
    root.add(placement); placements.push(placement);
  }
  for (let i = 1; i < (options.fields ?? 1); i++) path.userData.realvirtual[`IKPath_${i}`] = { RobotIK: robotRef(`p1#${OLD_ROBOT_ID}`) };
  root.traverse(node => {
    const parts: string[] = [];
    for (let n: Object3D | null = node; n; n = n.parent) parts.unshift(n.name);
    registry.registerNode(parts.join('/'), node);
  });
  registry.registerDocument(root);
  placements.forEach((placement, i) => registry.registerOccurrence(placement, `p${i + 1}`));
  return { root, registry, placements, robots, path };
}
