// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { decodeIdentity } from '../src/core/engine/rv-decode-identity';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { buildRobotIkRigFields, chainFromDerivation, chainGeometry, estimateOpwFromChain, measureWristType } from '../src/core/engine/rv-robot-rig';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { measureRobotToolPose } from '../src/core/robot-program/rv-robot-tool-pose';
import { maxRotDiff, posOf, quatToM4, referenceVendor } from './helpers/robot-coord-reference';
import { clearIkProblems } from '../src/core/hmi/problems-store';
import rvOdt from '../schema/v1/rv-odt.json';
import rvOdtStructure from '../schema/v1/rv-odt.structure.json';
import { stampJsonIdentity } from '../src/core/engine/rv-json-identity';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { installGlbFileReader } from './helpers/robot-derived-tcp-fixture';

/** Unity's SetTCP: offset from A6 expressed in TCP orientation, metres. */
function rig(rotated: boolean, webSaved = false) {
  const root = new Object3D(); root.name = 'Robot'; setNodeId(root, 'robot');
  root.position.set(0.4, 0.7, -0.3);
  root.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), 0.6);
  let parent = root;
  const axes = Array.from({ length: 6 }, (_, i) => {
    const node = new Object3D(); node.name = `A${i + 1}`; setNodeId(node, `axis${i}`);
    node.position.set(i % 2 ? 0.1 : 0, 0.2, 0);
    parent.add(node); parent = node;
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationY; drive.initDrive();
    return drive;
  });
  const tcp = new Object3D(); tcp.name = 'TCP'; setNodeId(tcp, 'tcp');
  if (rotated) tcp.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
  // Unity TCP-local (10,20,150) mm -> glTF TCP-local (-10,20,150) mm.
  tcp.position.set(-0.01, 0.02, 0.15).applyQuaternion(tcp.quaternion);
  parent.add(tcp); root.updateWorldMatrix(true, true);
  // Decode the actual scene-level marker; node extras alone are not file provenance.
  const identity = decodeIdentity({ scene: root, parser: { json: {
    asset: { version: '2.0' }, nodes: [], scenes: [{ nodes: [],
      extras: { realvirtual: webSaved ? { idVersion: 1 } : {} } }], scene: 0,
  } } });
  const registry = new NodeRegistry(); registry.registerDocument(root, '', identity);
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  axes.forEach(drive => registry.register('Drive', NodeRegistry.computeNodePath(drive.node), drive));
  const derivation = { axes, tcp, tcpReason: 'named-tcp' as const, failure: null,
    rotaryCandidates: axes.map(drive => drive.node), nonRotaryCandidates: [] };
  return { root, axes, tcp, registry, derivation };
}

describe('RobotIK.ToolOffset authoring contract', () => {
  describe.each(['json', 'editor'] as const)('%s save provenance', path => {
    it('preserves authored RobotIK fields without ToolOffset in a file without idVersion', async () => {
      const f = rig(false);
      const components = { RobotIK: { WristType: 'Spherical', ElbowInUnityX: true, DrawGizmos: true } };
      Object.assign(f.root.userData.realvirtual, components);
      const before = JSON.stringify(f.root.userData);
      let json: Record<string, unknown>;
      if (path === 'json') {
        json = { asset: { version: '2.0' }, scene: 0, nodes: [], scenes: [{ nodes: [],
          extras: { realvirtual: structuredClone(components) } }] };
        stampJsonIdentity(json);
      } else {
        installGlbFileReader();
        json = parseGlbChunks(await exportAssetGlb(f.root)).json;
      }
      const scenes = json.scenes as Array<{ extras: { realvirtual: Record<string, unknown> } }>;
      const written = scenes[0]!.extras.realvirtual;
      expect(written.idVersion).toBe(1);
      expect(written.RobotIK).toEqual(components.RobotIK);
      expect(written.RobotIK).not.toHaveProperty('ToolOffsetConvention');
      expect(JSON.stringify(f.root.userData)).toBe(before);
    });

    it.each([false, true])('preserves offsets and their convention markers, source web-saved=%s', async webSaved => {
      const f = rig(false, webSaved);
      const offset = { x: 0.01, y: 0.02, z: 0.15 };
      const components = {
        RobotIK: { ToolOffset: offset },
        RobotIK_1: { ToolOffset: { x: 0, y: 0, z: 0 } },
        RobotIK_2: { ToolOffset: offset, ToolOffsetConvention: 'existing-marker' },
      };
      Object.assign(f.root.userData.realvirtual, components);
      const before = JSON.stringify(f.root.userData);
      let json: Record<string, unknown>;
      if (path === 'json') {
        json = { asset: { version: '2.0' }, scene: 0, nodes: [], scenes: [{ nodes: [],
          extras: { realvirtual: { ...structuredClone(components), ...(webSaved ? { idVersion: 1 } : {}) } } }] };
        stampJsonIdentity(json);
      } else {
        installGlbFileReader();
        json = parseGlbChunks(await exportAssetGlb(f.root)).json;
      }
      const scenes = json.scenes as Array<{ extras: { realvirtual: Record<string, unknown> } }>;
      const written = scenes[0]!.extras.realvirtual;
      expect(written.idVersion).toBe(1);
      const robotFields = written.RobotIK as Record<string, unknown>;
      expect(robotFields.ToolOffset).toEqual(offset);
      expect(robotFields.ToolOffsetConvention).toBe(webSaved ? undefined : 'tcp-local');
      expect((written.RobotIK_1 as Record<string, unknown>).ToolOffset).toEqual({ x: 0, y: 0, z: 0 });
      expect((written.RobotIK_1 as Record<string, unknown>).ToolOffsetConvention).toBe(webSaved ? undefined : 'tcp-local');
      expect((written.RobotIK_2 as Record<string, unknown>).ToolOffsetConvention).toBe('existing-marker');
      expect(JSON.stringify(f.root.userData)).toBe(before);
      // Reload the written file provenance and fields through the production reader.
      const reloaded = rig(false);
      const identity = decodeIdentity({ scene: reloaded.root, parser: { json } });
      reloaded.registry.registerDocument(reloaded.root, '', identity);
      reloaded.root.userData.realvirtual.RobotIK = robotFields;
      clearIkProblems();
      const robot = new RVRobotIK(reloaded.root);
      try {
        robot.init({ registry: reloaded.registry, root: reloaded.root, authoring: true, expectSceneReady: true } as ComponentContext);
        robot.onSceneReady();
        expect(robot.getToolOffset()).toEqual([offset.x, offset.y, offset.z]);
      } finally { robot.dispose(); clearIkProblems(); }
    });
  });

  it.each([false, true])('writes TCP-local Unity metres for non-axial (10,20,150) mm, rotated=%s (red before rig fix)', rotated => {
    const f = rig(rotated);
    const before = JSON.stringify(f.root.toJSON());
    const chain = chainFromDerivation(f.root, f.derivation)!;
    const fields = buildRobotIkRigFields(f.registry, f.derivation, estimateOpwFromChain(chain), measureWristType(chainGeometry(chain)));
    expect(fields).not.toHaveProperty('error');
    if ('error' in fields) throw new Error(fields.error);
    expect(fields.ToolOffsetConvention).toBe('tcp-local');
    expect(fields.ToolOffset?.x).toBeCloseTo(0.01, 12);
    expect(fields.ToolOffset?.y).toBeCloseTo(0.02, 12);
    expect(fields.ToolOffset?.z).toBeCloseTo(0.15, 12);
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
  });

  it('measures the full rotated tool through E(T), rather than exporting the raw offset vector', () => {
    const f = rig(true);
    f.root.userData.realvirtual.RobotIK = { Axis: f.axes.map((_, i) => ({ type: 'ComponentReference', address: `#axis${i}`, componentType: 'Drive' })), TCP: { address: '#tcp' } };
    const robot = new RVRobotIK(f.root);
    robot.init({ registry: f.registry, root: f.root, authoring: true, expectSceneReady: true } as ComponentContext);
    const before = JSON.stringify(f.root.toJSON());
    const measured = measureRobotToolPose(robot);
    expect(measured.pose).toBeDefined();
    expect(measured.warnings.join(' ')).toContain('last-axis drive frame');
    const expected = referenceVendor(quatToM4(f.tcp.quaternion.toArray(), f.tcp.position.toArray()));
    const actual = quatToM4(measured.pose!.RotationQuat, measured.pose!.PositionMm);
    expect(maxRotDiff(actual, expected)).toBeLessThan(1e-9);
    for (let i = 0; i < 3; i++) expect(posOf(actual)[i]).toBeCloseTo(posOf(expected)[i], 9);
    expect(measured.pose!.PositionMm).not.toEqual([10, 20, 150]);
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
    robot.dispose();
  });

  it('declares Unity TCP-local metres in the normative schema and generated structure', () => {
    const field = rvOdt.$defs.RobotIK.properties.ToolOffset;
    expect(rvOdtStructure.$defs.RobotIK.properties.ToolOffset.unit).toBe('m');
    expect(field.unit).toBe('m');
    expect(field.unityCoords).toBe(true);
    expect(field.description).toContain('TCP-local');
    expect(field.default).toEqual({ x: 0, y: 0, z: 0 });
  });

  it.each(['Flange', 'TcpNode'] as const)('FK-checks the physical rotated tool with %s target semantics without changing the rig', source => {
    const f = rig(true);
    f.root.userData.realvirtual.RobotIK = { Axis: f.axes.map((_, i) => ({ type: 'ComponentReference', address: `#axis${i}`, componentType: 'Drive' })),
      TCP: { address: '#tcp' }, TcpOrientationSource: source };
    const robot = new RVRobotIK(f.root);
    robot.init({ registry: f.registry, root: f.root, authoring: true, expectSceneReady: true } as ComponentContext);
    const before = JSON.stringify(f.root.toJSON());
    expect(measureRobotToolPose(robot).pose).toBeDefined();
    const chain = robot.getJointChain()!;
    const spy = vi.spyOn(robot, 'getJointChain').mockReturnValue({ ...chain,
      tcpLocalRot: [0, 0, 0, 1], tcpLocalOffset: [chain.tcpLocalOffset[0] + 0.02, chain.tcpLocalOffset[1], chain.tcpLocalOffset[2]],
    });
    try {
      const result = measureRobotToolPose(robot);
      expect(result.pose).toBeUndefined();
      expect(result.warnings.join(' ')).toContain('physical chain FK differs');
      expect(JSON.stringify(f.root.toJSON())).toBe(before);
    } finally { spy.mockRestore(); robot.dispose(); }
  });

  it('omits uncheckable tool poses and warns when the FK chain or TCP is absent', () => {
    const f = rig(false);
    f.root.userData.realvirtual.RobotIK = { Axis: f.axes.map((_, i) => ({ type: 'ComponentReference', address: `#axis${i}`, componentType: 'Drive' })), TCP: { address: '#tcp' } };
    const robot = new RVRobotIK(f.root);
    robot.init({ registry: f.registry, root: f.root, authoring: true, expectSceneReady: true } as ComponentContext);
    const chain = vi.spyOn(robot, 'getJointChain').mockReturnValue(null);
    expect(measureRobotToolPose(robot).pose).toBeUndefined();
    expect(measureRobotToolPose(robot).warnings.join(' ')).toContain('tool pose not verified');
    chain.mockRestore();
    const tcp = vi.spyOn(robot, 'getTcpNode').mockReturnValue(null);
    expect(measureRobotToolPose(robot).pose).toBeUndefined();
    expect(measureRobotToolPose(robot).warnings.join(' ')).toContain('tool pose not verified');
    tcp.mockRestore(); robot.dispose();
  });
});
