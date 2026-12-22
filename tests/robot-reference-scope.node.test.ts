// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scene } from 'three';
import { BakeRegistry, carriedRootKeysOf } from '../src/core/engine/rv-bake-registry';
import { applyOverrideLayers, overrideBaseOf, OVERRIDE_STRENGTH, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { applySchema, queueLateComponentRef, resolveComponentRefs } from '../src/core/engine/rv-component-registry';
import { fieldReferenceContext, setFieldReferenceContext } from '../src/core/engine/rv-reference-context';
import { parseGlbCollectingResources } from '../src/core/engine/rv-binary-resources';
import { getDecodeIdentity } from '../src/core/engine/rv-decode-identity';
import { gltfLoader, detectRenamedNodes, type GltfParserLike } from '../src/core/engine/rv-glb-parse';
import { prepareAndBake } from '../src/core/engine/rv-prepare-and-bake';
import { RVDrive } from '../src/core/engine/rv-drive';
import { RVIKPath, resolveAxisDrivesFromNode, robotsForIKSelection } from '../src/core/engine/rv-ik-path';
import { auditReferences } from '../src/core/engine/rv-reference-audit';
import { robotReferenceScope, storedReadOptions } from '../src/core/engine/rv-carried-root-keys';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-rig';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { disposeComponentsInSubtree, loadGLB } from '../src/core/engine/rv-scene-loader';
import { identified, robotBytes, robotPlacementFixture, robotTree } from './helpers/robot-placement-fixture';

let fixture: Awaited<ReturnType<typeof robotPlacementFixture>> | null = null;
afterEach(() => { fixture?.dispose(); fixture = null; vi.restoreAllMocks(); });
const driveRef = (address: string) => ({ type: 'ComponentReference' as const, componentType: 'Drive', address });
const bits = (values: number[]) => Array.from(new Uint8Array(Float64Array.from(values).buffer));

function expectedAxes(robot: RVRobotIK, occurrence: string) {
  const { registry } = fixture!;
  const expected = Array.from({ length: 6 }, (_, i) => registry.componentOn<RVDrive>(registry.getNodeByAddress(`axis-${i}`, occurrence)!, 'Drive')!);
  expect(expected.every(Boolean)).toBe(true);
  expect(robot.getAxisDrives()).toEqual(expected);
  expect(resolveAxisDrivesFromNode(registry, robot.node)).toEqual(expected);
  return expected;
}

function addCollidingAxes(occurrence: string) {
  const { registry } = fixture!;
  const parent = registry.rootOfOccurrence(occurrence)!;
  return Array.from({ length: 6 }, (_, i) => {
    const node = identified(`OverrideAxis${i}`, `axis-${i}`, { Drive: { Direction: 'RotationZ' } });
    parent.add(node); registry.registerSubtreeIds(node);
    const path = `${registry.getPathForNode(parent) ?? parent.name}/OverrideAxis${i}`;
    registry.registerNode(path, node);
    const drive = new RVDrive(node); registry.register('Drive', path, drive);
    return drive;
  });
}

describe('RobotIK stored references: override, carried content, node document', () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])('main model retains exactly its six axes, TCP and FK bits (root=%s, legacy=%s)', async (carried, legacy) => {
    const bakes = new BakeRegistry();
    // Exercise the PRODUCT loadGLB entry, not a second prepare/bake implementation.
    const loaded = await loadGLB('robot-main.glb', new Scene(), { data: await robotBytes(robotTree(carried, legacy)), bakeRegistry: bakes });
    try {
      const { registry } = loaded;
      const robot = registry.getAll<RVRobotIK>('RobotIK')[0].instance;
      expect(robotReferenceScope(robot.node)).toBeNull();
      expect(carriedRootKeysOf(robot.node)).not.toContain('RobotIK');
      expect(registry.getRegisteredOccurrences()).toEqual(['']);
      const axes = Array.from({ length: 6 }, (_, i) => registry.componentOn<RVDrive>(registry.getNodeByAddress(`axis-${i}`)!, 'Drive')!);
      const tcp = registry.getNodeByAddress('tcp');
      expect(axes.every(Boolean)).toBe(true); expect(tcp).not.toBeNull();
      expect(robot.getAxisDrives()).toEqual(axes); expect(robot.getTcpNode()).toBe(tcp);
      // Unchanged expectation: today's main-model readers name these exact nodes.
      // Compare both chains after the loader freeze, avoiding a compose-vs-matrix ulp.
      robot.invalidateKinematics();
      const direct = chainFromAxisDrives(robot.node, axes, tcp, loaded.drives)!;
      expect(direct).not.toBeNull(); expect(robot.getJointChain()).not.toBeNull();
      for (const q of [[32, -48, 61, -93, 54, 90], [-20, -65, 85, -30, 65, 25]]) {
        const before = chainFk(direct, q).tcp, after = chainFk(robot.getJointChain()!, q).tcp;
        expect(bits([...after.pos, ...after.quat])).toEqual(bits([...before.pos, ...before.quat]));
      }
      // CHANGED (LOP #372): loadGLB's returned BakedAsset used to omit identity;
      // the main document already registered this same record separately.
      expect(loaded.bakedAsset!.identity).not.toBeNull();
      expect(loaded.bakedAsset!.identity).toBe(registry.identityOfOccurrence(''));
      expect(auditReferences(registry).findings).toEqual([]);
    } finally {
      disposeComponentsInSubtree(loaded.registry, loaded.root); bakes.releaseAll();
      loaded.bakedAsset!.retired = true; loaded.bakedAsset!.dispose();
    }
  });

  it.each([false, true])('two inner-node rigs retain their own nodes (nested=%s)', async nested => {
    fixture = await robotPlacementFixture(false, nested);
    fixture.robots.forEach((robot, i) => {
      expect(robotReferenceScope(robot.node)).toBeNull();
      expectedAxes(robot, fixture!.occurrences[i]);
      expect(robot.getTcpNode()).toBe(fixture!.registry.getNodeByAddress('tcp', fixture!.occurrences[i]));
    });
    expect(auditReferences(fixture.registry).findings).toEqual([]);
  });

  it.each([false, true])('carried rigs isolate identical inner ids for all readers (nested=%s)', async nested => {
    fixture = await robotPlacementFixture(true, nested);
    const { registry, roots, robots, occurrences } = fixture;
    robots.forEach((robot, i) => {
      expect(robot.node).toBe(roots[i]);
      expect(carriedRootKeysOf(robot.node)).toContain('RobotIK');
      expect(robotReferenceScope(robot.node)).toBe(robot.node);
      expect(registry.docOccurrenceOf(robot.node)).toBe(nested ? 'assembly' : '');
      expect(registry.getAddressForNode(robot.node)).toBe(`${nested ? 'assembly' : ''}#place-${i ? 'b' : 'a'}`);
      // CHANGED: carried Axis[], TCP, generic refs, path axis binding and reverse
      // index previously read the containing file and missed (or hit colliding ids).
      const axes = expectedAxes(robot, occurrences[i]);
      expect(robot.getTcpNode()).toBe(registry.getNodeByAddress('tcp', occurrences[i]));
      const record = robot as unknown as Record<string, unknown>;
      record.Axis = structuredClone(robot.node.userData.realvirtual.RobotIK.Axis);
      resolveComponentRefs(record, registry);
      expect(record.Axis).toEqual(axes);
      const path = registry.componentOn<RVIKPath>(registry.getNodeByAddress('path', occurrences[i])!, 'IKPath')!;
      expect(path.robot).toBe(robot); expect(robot.getPaths()).toContain(path);
      expect(robotsForIKSelection(registry, path.targets[0].node)).toEqual([robot]);
      path.reapplyConfig('RobotIK');
      expect((path as unknown as { _axisDrives: RVDrive[] })._axisDrives).toEqual(axes);
      expect(registry.getReferencesTo(registry.getPathForNode(axes[0].node)!))
        .toContainEqual(expect.objectContaining({ sourcePath: registry.getPathForNode(robot.node), componentType: 'RobotIK', fieldName: 'Axis', index: 0 }));
    });
    // CHANGED: audit used to report the carried rig's valid content refs as missing.
    expect(auditReferences(registry).findings).toEqual([]);
    expect(robots[0].getAxisDrives().every(d => !robots[1].getAxisDrives().includes(d))).toBe(true);
    expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it.each([false, true])('outer and nested Axis overrides precede carried scope, with undo/reapply (nested=%s)', async nested => {
    fixture = await robotPlacementFixture(true, nested);
    const { registry, robots, occurrences } = fixture;
    const robot = robots[0], node = robot.node;
    const original = structuredClone(node.userData.realvirtual.RobotIK.Axis);
    const outerAxes = addCollidingAxes('');
    const innerAxes = nested ? addCollidingAxes('assembly') : null;
    // CHANGED: without an override, colliding outer ids must no longer steal a
    // carried rig's axes. Override expectations below were already correct.
    expectedAxes(robot, occurrences[0]);
    const patch = { RobotIK: { Axis: Array.from({ length: 6 }, (_, i) => driveRef(`#axis-${i}`)) } };
    const layers = innerAxes ? [{ strength: OVERRIDE_STRENGTH.INNER_REFERENCE, depth: 1, patch, context: { occurrence: 'assembly' } }] : [];
    applyOverrideLayers(node, [...layers, { strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch, context: { occurrence: '' } }]);
    robot.reapplyConfig(); expect(robot.getAxisDrives()).toEqual(outerAxes);
    const record = robot as unknown as Record<string, unknown>;
    applySchema(record, { Axis: { type: 'json' } }, node.userData.realvirtual.RobotIK);
    resolveComponentRefs(record, registry, node); expect(record.Axis).toEqual(outerAxes);
    expect(auditReferences(registry).findings).toEqual([]);
    const base = overrideBaseOf(node, 'RobotIK', 'Axis')!;
    node.userData.realvirtual.RobotIK.Axis = base.value;
    setFieldReferenceContext(node, 'RobotIK', 'Axis', base.context);
    robot.reapplyConfig();
    if (innerAxes) expect(robot.getAxisDrives()).toEqual(innerAxes);
    else expectedAxes(robot, occurrences[0]);
    if (innerAxes) {
      expect(fieldReferenceContext(node, 'RobotIK', 'Axis')).toEqual({ occurrence: 'assembly' });
      node.userData.realvirtual.RobotIK.Axis = original;
      setFieldReferenceContext(node, 'RobotIK', 'Axis'); robot.reapplyConfig();
      expectedAxes(robot, occurrences[0]);
    }
    applyOverrideLayers(node, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, patch, context: { occurrence: '' } }]);
    robot.reapplyConfig(); expect(robot.getAxisDrives()).toEqual(outerAxes);
    registry.invalidateReverseRefs();
    expect(registry.getReferencesTo(registry.getPathForNode(outerAxes[0].node)!))
      .toContainEqual(expect.objectContaining({ componentType: 'RobotIK', fieldName: 'Axis', index: 0 }));
  });

  it.each([false, true])('carried Unity paths migrate in their own robot file (nested=%s)', async nested => {
    fixture = await robotPlacementFixture(true, nested, true);
    const { registry, robots, occurrences, loaded } = fixture;
    // CHANGED (LOP #372): the test helper simply returns loadGLB's asset; it
    // must now carry the same identity as the main-document registration.
    expect(loaded.bakedAsset!.identity).toBe(loaded.registry.identityOfOccurrence(''));
    expect(loaded.bakedAsset!.identity?.migrated).toBe(true);
    robots.forEach((robot, i) => {
      // CHANGED: carried TCP/Axis paths previously resolved in the wrong file;
      // their authored migration now yields nodes only in this occurrence.
      const axes = expectedAxes(robot, occurrences[i]);
      expect(robot.getTcpNode()).toBe(registry.getNodeByAddress('tcp', occurrences[i]));
      expect(registry.identityOfOccurrence(occurrences[i])).toBe(loaded.bakedAsset!.identity);
      const raw = robot.node.userData.realvirtual.RobotIK;
      for (const ref of [raw.TCP, ...raw.Axis]) {
        expect(registry.readStoredRef(null, ref, { scope: robot.node })).toMatchObject({ status: 'resolved', via: 'migrated' });
      }
      const record = robot as unknown as Record<string, unknown>; record.Axis = structuredClone(raw.Axis);
      resolveComponentRefs(record, registry); expect(record.Axis).toEqual(axes);
      expect(registry.getReferencesTo(registry.getPathForNode(axes[0].node)!))
        .toContainEqual(expect.objectContaining({ componentType: 'RobotIK', fieldName: 'Axis', index: 0 }));
    });
    expect(auditReferences(registry).findings).toEqual([]);
  });

  it.each(['missing', 'ambiguous'] as const)('keeps carried Unity TCP and Axis %s verdicts and reports them', async reason => {
    fixture = await robotPlacementFixture(true, true, true, tree => {
      const raw = tree.userData.realvirtual.RobotIK;
      if (reason === 'missing') {
        raw.TCP = 'WrongParent/Snap-ZP-robottcp-robot'; raw.Axis[0].path = 'WrongParent/A1';
      } else {
        const tcp = tree.getObjectByName('Snap-ZP-robottcp-robot')!;
        tcp.parent!.add(identified(tcp.name, 'duplicate-tcp'));
        const first = tree.getObjectByName('A1')!;
        first.parent!.add(identified(first.name, 'duplicate-axis', { Drive: {} }));
      }
    });
    const { registry, robots, occurrences } = fixture;
    robots.forEach((robot, i) => {
      const raw = robot.node.userData.realvirtual.RobotIK, before = JSON.stringify(raw);
      // CHANGED: the verdict now comes from the ROBOT file's authored index;
      // missing/ambiguous refs still never bind by name or another occurrence.
      for (const ref of [raw.TCP, raw.Axis[0]]) expect(registry.readStoredRef(null, ref, { scope: robot.node })).toMatchObject({ status: 'unresolved', reason });
      expect(robot.getTcpNode()).toBeNull(); expect(robot.getAxisDrives()).toHaveLength(5);
      expect(JSON.stringify(raw)).toBe(before);
      const fields = reason === 'ambiguous'
        ? registry.identityProblemsOf(occurrences[i]).filter(p => p.kind === 'ambiguous').map(p => p.field)
        : auditReferences(registry).findings.filter(p => p.referrerPath === registry.getPathForNode(robot.node)).map(p => p.field);
      expect(fields).toContain('TCP'); expect(fields.some(field => /^Axis(?:\[|$)/.test(field))).toBe(true);
    });
  });

  it('keeps an explicit miss unresolved despite a colliding display name', async () => {
    fixture = await robotPlacementFixture();
    const robot = fixture.robots[0]; robot.getTcpNode()!.name = 'missing';
    robot.node.userData.realvirtual.RobotIK.TCP = { address: '#missing' };
    expect(robot.getTcpNode()).toBeNull();
    expect(auditReferences(fixture.registry).findings).toContainEqual(expect.objectContaining({ componentType: 'RobotIK', field: 'TCP' }));
  });

  it('retains carried scope through generic pending resolution', async () => {
    fixture = await robotPlacementFixture();
    const { registry, robots, occurrences, place, loaded } = fixture;
    const robot = robots[0], record = robot as unknown as Record<string, unknown>;
    const late = identified('LaterRobot', 'later', { AssetSocket: {} }); setAssetReference(late, { assetId: 'robot' });
    robot.node.add(late); registry.registerSubtreeIds(late);
    const ref = driveRef('later#axis-0'); robot.node.userData.realvirtual.RobotIK.FutureReference = ref;
    // CHANGED: this ref used to be judged in the outer file and never queued.
    queueLateComponentRef(record, 'FutureReference', ref, registry, undefined, robot.node,
      storedReadOptions(robot.node, 'RobotIK', 'FutureReference', ref));
    expect(registry.pendingRefCount()).toBe(1); expect(auditReferences(registry).findings).toEqual([]);
    place(late, loaded.bakedAsset!, `${occurrences[0]}/later`, occurrences[0]);
    expect(registry.flushPendingRefs()).toBe(1);
    expect(record.FutureReference).toBe(registry.componentOn(registry.getNodeByAddress('axis-0', `${occurrences[0]}/later`)!, 'Drive'));
    expect(registry.pendingRefCount()).toBe(0);
  });

  it('retains outer override provenance through a pending generic ref', async () => {
    fixture = await robotPlacementFixture(true, true);
    const { registry, robots, scene, place, loaded } = fixture;
    const robot = robots[0], record = robot as unknown as Record<string, unknown>;
    const late = identified('OuterLater', 'later', { AssetSocket: {} }); setAssetReference(late, { assetId: 'robot' });
    scene.add(late); registry.registerSubtreeIds(late);
    applyOverrideLayers(robot.node, [{ strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, context: { occurrence: '' }, patch: { RobotIK: {
      FutureReference: driveRef('later#axis-0'), Axis: Array.from({ length: 6 }, (_, i) => driveRef(`later#axis-${i}`)),
    } } }]);
    robot.reapplyConfig(); expect(robot.getAxisDrives()).toEqual([]);
    applySchema(record, { FutureReference: { type: 'componentRef' } }, robot.node.userData.realvirtual.RobotIK);
    resolveComponentRefs(record, registry, robot.node);
    expect(record.FutureReference).toBeNull(); expect(registry.pendingRefCount()).toBe(1);
    place(late, loaded.bakedAsset!, 'later'); registry.flushPendingRefs();
    expect(record.FutureReference).toBe(registry.componentOn(registry.getNodeByAddress('axis-0', 'later')!, 'Drive'));
    expectedAxes(robot, 'later');
    expect(registry.pendingRefCount()).toBe(0);
  });

  it('keeps a placement-authored RobotIK in the containing document', async () => {
    fixture = await robotPlacementFixture();
    const { registry, scene, place, loaded } = fixture;
    const tcp = identified('OuterTCP', 'tcp'); scene.add(tcp); registry.registerSubtreeIds(tcp);
    const raw = structuredClone(fixture.roots[0].userData.realvirtual.RobotIK);
    raw.Axis.forEach((ref: { address: string }) => { ref.address = `authored${ref.address}`; });
    const root = identified('AuthoredPlacement', 'authored', { RobotIK: raw }); scene.add(root);
    place(root, loaded.bakedAsset!, 'authored');
    expect(carriedRootKeysOf(root)).not.toContain('RobotIK'); expect(robotReferenceScope(root)).toBeNull();
    expect(registry.componentOn<RVRobotIK>(root, 'RobotIK')!.getTcpNode()).toBe(tcp);
  });

  it.each(['decoded', 'explicit', 'null'] as const)('prepareAndBake returns the selected file identity (%s)', async mode => {
    const gltf = await parseGlbCollectingResources(await robotBytes(robotTree(true, true)), 'robot-identity', gltfLoader);
    const decoded = getDecodeIdentity(gltf.scene); expect(decoded).not.toBeNull();
    const asset = await prepareAndBake(gltf.scene, {
      assetId: 'robot-identity', renamedNodes: detectRenamedNodes((gltf as unknown as { parser?: GltfParserLike }).parser), signatureState: 'none', uber: null, isWebGPU: false,
      ...(mode === 'decoded' ? {} : { identity: mode === 'explicit' ? decoded : null }),
    });
    try {
      // CHANGED (LOP #372): the return value previously lost this record, even
      // though prepare and survival had already consumed it. Explicit null is
      // still authoritative, matching the existing selection of decode context.
      expect(asset.identity).toBe(mode === 'null' ? null : decoded);
    } finally { asset.retired = true; asset.dispose(); }
  });
});
