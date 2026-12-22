// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Euler, Object3D, Quaternion } from 'three';
import { RVDrive, DriveDirection } from '../../src/core/engine/rv-drive';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { RVRobotIK } from '../../src/core/engine/rv-robot-ik';
import { RVIKPath } from '../../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { buildRobotIkRigFields, chainFromDerivation, chainGeometry, estimateOpwFromChain, measureWristType } from '../../src/core/engine/rv-robot-rig';
import { chainFk } from '../../src/core/engine/rv-robot-fk';
import { ikSolverRegistry, type IKSolution } from '../../src/core/engine/rv-ik-solver';
import { ikPathToProgram } from '../../src/core/robot-program/rv-ik-path-to-program';
import { loadRobotPostProcessor } from '../../src/core/robot-program/rv-robot-vendors';
import { getAppConfig, setAppConfig } from '../../src/core/rv-app-config';
import { normalizeGolden } from './robot-program-golden';

/** Real component instances and a short FK-taught path; the double tests routing,
 * not solver accuracy. A moved/rotated base and tilted TCP expose frame mistakes.
 */
export function productGoldenRig() {
  const scene = new Object3D();
  const root = new Object3D(); scene.add(root); root.name = 'ProductRobot'; setNodeId(root, 'product-robot');
  root.position.set(0.7, -0.2, 0.4);
  root.quaternion.setFromEuler(new Euler(0.2, -0.3, 0.4));
  let parent = root;
  const directions = [DriveDirection.RotationY, DriveDirection.RotationZ, DriveDirection.RotationZ,
    DriveDirection.RotationX, DriveDirection.RotationZ, DriveDirection.RotationX];
  const axes = directions.map((direction, i) => {
    const node = new Object3D(); node.name = `A${i + 1}`; setNodeId(node, `product-axis-${i}`);
    node.position.set(i % 2 ? 0.08 : -0.03, 0.12, 0.04);
    parent.add(node); parent = node;
    const drive = new RVDrive(node); drive.Direction = direction; drive.initDrive(); return drive;
  });
  const flange = new Object3D(); flange.name = 'tool0'; setNodeId(flange, 'product-flange'); parent.add(flange);
  const tcp = new Object3D(); tcp.name = 'TCP'; setNodeId(tcp, 'product-tcp'); flange.add(tcp);
  tcp.quaternion.setFromEuler(new Euler(0.3, -0.2, 0.5));
  tcp.position.set(-0.01, 0.02, 0.15).applyQuaternion(tcp.quaternion);
  root.updateWorldMatrix(true, true);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  axes.forEach(d => registry.register('Drive', NodeRegistry.computeNodePath(d.node), d));
  const derivation = { axes, tcp, tcpReason: 'named-tcp' as const, failure: null,
    rotaryCandidates: axes.map(d => d.node), nonRotaryCandidates: [] };
  const chain = chainFromDerivation(root, derivation)!;
  const fields = buildRobotIkRigFields(registry, derivation, estimateOpwFromChain(chain), measureWristType(chainGeometry(chain)));
  if ('error' in fields) throw new Error(fields.error);
  // This fixture uses the full physical chain/TCP solver route, regardless of
  // whether the measured seed geometry happens to resemble a spherical wrist.
  root.userData.realvirtual.RobotIK = { ...fields, WristType: 'NonSpherical',
    Axis: axes.map(d => ({ type: 'ComponentReference', componentType: 'Drive', address: registry.getAddressForNode(d.node)! })),
  };
  const context = { registry, root, signalStore: new SignalStore(), authoring: true, expectSceneReady: true } as ComponentContext;
  const robot = new RVRobotIK(root); robot.WristType = 'NonSpherical'; robot.TcpOrientationSource = 'TcpNode';
  robot.init(context); registry.register('RobotIK', NodeRegistry.computeNodePath(root), robot);
  const samples = [[12, -24, 18, 7, 31, -16], [-19, -11, 26, -13, 42, 21]].map(angles => ({ angles, ...chainFk(chain, angles).tcp }));
  const pathNode = new Object3D(); pathNode.name = 'Product Path'; setNodeId(pathNode, 'product-path'); root.add(pathNode);
  const targets = samples.map((sample, i) => {
    const node = new Object3D(); node.name = `ProductP${i}`; setNodeId(node, `product-target-${i}`); pathNode.add(node);
    node.position.fromArray(sample.pos); node.quaternion.fromArray(sample.quat);
    const target = new RVIKTarget(node); target.AxisPos = [...sample.angles];
    target.InterpolationToTarget = i === 0 ? 'PointToPoint' : 'Linear';
    target.EnableBlending = i === 0; target.BlendRadius = 12;
    target.WaitForSeconds = i === 1 ? 0.25 : 0;
    registry.register('IKTarget', NodeRegistry.computeNodePath(node), target); return target;
  });
  pathNode.userData.realvirtual = { ...pathNode.userData.realvirtual, IKPath: { RobotIK: { type: 'ComponentReference', address: '#product-robot', componentType: 'RobotIK' },
    Path: targets.map(t => ({ type: 'ComponentReference', address: `#${t.node.userData.realvirtual.NodeId}`, componentType: 'IKTarget' })) } };
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  registry.registerDocument(root);
  const path = new RVIKPath(pathNode); path.init(context);
  root.updateWorldMatrix(true, true);
  const solve = (pos: readonly number[], quat: readonly number[]): IKSolution[] => {
    const sample = samples.find(s => Math.hypot(...s.pos.map((v, i) => v - pos[i])) < 1e-8
      && Math.abs(new Quaternion(...s.quat).dot(new Quaternion(...quat as [number, number, number, number]))) > 1 - 1e-10);
    return sample ? [{ reachable: true, angles: [...sample.angles] }] : [];
  };
  const provider = { tier: 'pro' as const, maxRobots: 8, canBlend: true,
    solvePieper: () => [], solveCobot: (_chain: unknown, pos: readonly number[], quat: readonly number[]) => solve(pos, quat) };
  return { root, robot, path, targets, provider, dispose: () => { path.dispose(); robot.dispose(); } };
}

/** Golden pair through ikPathToProgram itself, never hand-built instructions. */
export async function emitProductGoldenFiles(): Promise<Record<string, string>> {
  const config = getAppConfig(), f = productGoldenRig();
  setAppConfig({ ...config, hostedDeploy: true }); ikSolverRegistry.register(f.provider); ikSolverRegistry.resetLiveSolveClaims();
  try {
    const program = ikPathToProgram(f.path);
    if (program.refusal) throw new Error(program.refusal.message);
    if (program.Instructions.length !== 2 || program.FkCheck?.status !== 'ok'
      || program.Instructions.some(m => m.AnglesSource !== 'solved')) {
      throw new Error(`Product golden path did not solve and verify: ${JSON.stringify({
        targets: f.path.targets.length, fk: program.FkCheck, warnings: program.Warnings,
        sources: program.Instructions.map(m => m.AnglesSource),
      })}`);
    }
    const out: Record<string, string> = {};
    for (const vendor of ['abb-rapid', 'sew-srlprg'] as const) {
      const processor = await loadRobotPostProcessor(vendor, { axisBased: false,
        generatedAt: new Date(2026, 10, 24, 13, 5, 7), uuid: '00000000-0000-4000-8000-000000000000' });
      const result = processor.emit(program);
      if (!result.ok) throw new Error(result.refusal.message);
      for (const file of result.files) out[`${vendor}-product${processor.fileExtension}`] = normalizeGolden(file.content);
    }
    return out;
  } finally { f.dispose(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); setAppConfig(config); }
}
