// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2580 — a partial component override on placed content patches only its fields.
 *
 * Repro (minimised, library references only): an outer placement stores ONE override
 * entry on an empty socket, `{ AssetReference, RobotIK: { HomeJoints } }`. On load the
 * entry used to land on the socket before the robot was instantiated, so
 * `carryRootComponents` took the override's `RobotIK` for the document's own block and
 * did not carry the library robot's: no `Axis`, no `TCP`, a dead robot.
 *
 * The fix is the load order (R2-1, two phases): `AssetReference` / `enabled` and every
 * component the scan and the bake read stay before the scan; the carried components of
 * the entry are applied after the carry of the instance the root receives — the order
 * the live edit path has. Node identity 1/4/9, component-model 3/4.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import '../src/core/engine/rv-robot-ik';
import { BakeRegistry, carriedRootKeysOf } from '../src/core/engine/rv-bake-registry';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import {
  getAssetOverrides, overrideBaseOf, setAssetOverrides, setAssetReference, type ComponentPatch,
} from '../src/core/engine/rv-asset-reference';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { PlacementInstancer, type PlacementRef } from '../src/core/engine/rv-placement-instancer';
import { dropCarriedRootComponents } from '../src/core/engine/rv-placement-integrate';
import { integrateReferenceNode } from '../src/core/engine/rv-reference-integrate';
import { integratedNodeId } from '../src/core/engine/rv-reference-integrate-ids';
import { carryIntegrationSource, type IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { identified, robotBytes, robotTree } from './helpers/robot-placement-fixture';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { RV_CARRIED_ROOT_ID_KEY } from '../src/core/engine/rv-carried-root-keys';

const HOME_A = [1, 1, 1, 1, 1, 1];
const HOME_B = [2, 2, 2, 2, 2, 2];
const OVERRIDE = [-14.76, -110.8, -153.31, 0.02, 174.11, 14.77];
const MOUNT = '#mount';

type Rv = Record<string, Record<string, unknown>>;
const rv = (node: Object3D): Rv => node.userData.realvirtual as Rv;
const ik = (node: Object3D): Record<string, unknown> | undefined => rv(node).RobotIK;

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).reverse().forEach((dispose) => dispose());
  vi.restoreAllMocks();
  resetProblemsForTests();
});

async function robotAsset(sourceBakes: BakeRegistry, name: string, home: number[], a1: number): Promise<BakedAsset> {
  const tree = robotTree(true);
  Object.assign(tree.userData.realvirtual.RobotIK, { HomeJoints: [...home], a1 });
  return (await loadBakedGLB(`${name}.glb`, new Scene(), { data: await robotBytes(tree), bakeRegistry: sourceBakes })).bakedAsset!;
}

/** A rail with one declared socket `Mount` (#mount); `shape` adjusts the TEMPLATE before any instance exists. */
async function railAsset(sourceBakes: BakeRegistry, shape?: (mount: Object3D) => void): Promise<BakedAsset> {
  const rail = new Group(); rail.name = 'Rail'; setNodeId(rail, 'rail-root');
  rail.add(identified('Mount', 'mount', { AssetSocket: {} }));
  const baked = (await loadBakedGLB('rail.glb', new Scene(), { data: await robotBytes(rail), bakeRegistry: sourceBakes })).bakedAsset!;
  let mount: Object3D | undefined;
  baked.template.traverse((n) => { if (identityIdOf(n) === 'mount') mount = n; });
  expect(mount, 'the socket survives the bake').toBeDefined();
  shape?.(mount!);
  return baked;
}

async function rig(opts: { shape?: (mount: Object3D) => void } = {}) {
  const sourceBakes = new BakeRegistry();
  const robotA = await robotAsset(sourceBakes, 'robot-a', HOME_A, .1);
  const robotB = await robotAsset(sourceBakes, 'robot-b', HOME_B, .2);
  const rail = await railAsset(sourceBakes, opts.shape);
  const scene = new Scene(); scene.name = 'Layout';
  const bakeRegistry = new BakeRegistry();
  const placements = new PlacementInstancer({
    bakeRegistry: () => bakeRegistry, uber: () => null, isWebGPU: () => false,
    // The viewer's own socket teardown (rv-placement-integrate.ts), minus the host runtime.
    unmaterializeDefault: (entry) => dropCarriedRootComponents(entry.node),
  });
  vi.spyOn(placements, 'resolveBaked').mockImplementation(async (ref: PlacementRef) => (ref.catalogId === 'robot-b' ? robotB : robotA));
  const place = async (id: string, byAddress?: Record<string, ComponentPatch>): Promise<{ root: Object3D; mount: Object3D }> => {
    const root = identified(`Rail_${id}`, id); scene.add(root);
    if (byAddress) setAssetOverrides(root, { byAddress });
    placements.materialize(root, rail, { id, occurrence: id, label: root.name, catalogId: 'rail', pivot: false, overrides: getAssetOverrides(root) });
    await placements.whenMaterialized();
    return { root, mount: root.getObjectByName('Mount')! };
  };
  const reconcile = async (root: Object3D, byAddress: Record<string, ComponentPatch>): Promise<void> => {
    setAssetOverrides(root, { byAddress });
    await placements.reconcile(root);
    await placements.whenMaterialized();
  };
  cleanups.push(() => {
    placements.release(scene);
    sourceBakes.releaseAll();
    for (const asset of [robotA, robotB, rail]) { asset.retired = true; if (asset.instances === 0) asset.dispose(); }
  });
  return { placements, place, reconcile, robotA, robotB };
}

/** The library robot is complete on `node`: every authored field, the asset's chain. */
function expectLibraryRobot(node: Object3D, a1 = .1): void {
  const rig = ik(node)!;
  expect(rig, 'RobotIK carried onto the socket').toBeDefined();
  expect(rig.Axis).toHaveLength(6);
  expect(rig.Axis).toEqual(Array.from({ length: 6 }, (_, i) => ({ type: 'ComponentReference', componentType: 'Drive', address: `#axis-${i}` })));
  expect(rig.TCP).toEqual({ address: '#tcp' });
  expect(rig.WristType).toBe('Spherical');
  expect(rig.a1).toBe(a1);
  expect(carriedRootKeysOf(node)).toContain('RobotIK');
}

describe('plan-2580 repro: combined entry on an empty socket', () => {
  it('heals on load: AssetReference before the scan, RobotIK after the carry; base = the asset value', async () => {
    const r = await rig();
    const stored = { [MOUNT]: { AssetReference: { assetId: 'robot-a' }, RobotIK: { HomeJoints: OVERRIDE } } };
    const { root, mount } = await r.place('rail-0', structuredClone(stored));
    expect(r.placements.instanceOf(mount), 'the robot materialised in the socket').not.toBeNull();
    expectLibraryRobot(mount);
    expect(ik(mount)!.HomeJoints).toEqual(OVERRIDE);
    // R2-1 / second defect: the base is the library's value, not { has: false }.
    expect(overrideBaseOf(mount, 'RobotIK', 'HomeJoints')).toMatchObject({ has: true, value: HOME_A });
    // Nothing stored differently: the override layer still holds exactly the one field.
    expect(getAssetOverrides(root)!.byAddress).toEqual(stored);
  });

  it('a socket entry without a carried component keeps the old single-phase order', async () => {
    const r = await rig();
    const { mount } = await r.place('rail-0', { [MOUNT]: { AssetReference: { assetId: 'robot-a' } } });
    expectLibraryRobot(mount);
    expect(ik(mount)!.HomeJoints).toEqual(HOME_A);
    expect(overrideBaseOf(mount, 'RobotIK', 'HomeJoints')).toBeNull();
  });
});

describe('plan-2580 R2-2: any root that receives a nested instance', () => {
  it('a plain reference node (no AssetSocket) gets the same order', async () => {
    const r = await rig({ shape: (mount) => {
      delete (mount.userData.realvirtual as Rv).AssetSocket;
      setAssetReference(mount, { assetId: 'robot-a' });
    } });
    const { mount } = await r.place('rail-0', { [MOUNT]: { RobotIK: { HomeJoints: OVERRIDE } } });
    expect(rv(mount).AssetSocket).toBeUndefined();
    expectLibraryRobot(mount);
    expect(ik(mount)!.HomeJoints).toEqual(OVERRIDE);
    expect(overrideBaseOf(mount, 'RobotIK', 'HomeJoints')).toMatchObject({ has: true, value: HOME_A });
  });
});

describe('plan-2580 R1-1: override values as in the live path', () => {
  it('null removes the field; [], false and 0 are values; unknown fields are kept (component-model 3)', async () => {
    const r = await rig();
    const { mount } = await r.place('rail-0', { [MOUNT]: {
      AssetReference: { assetId: 'robot-a' },
      RobotIK: { HomeJoints: [], a1: 0, c4: null, Flip: false },
    } });
    const robotIk = ik(mount)!;
    expect(robotIk.HomeJoints).toEqual([]);
    expect(robotIk.a1).toBe(0);
    expect(robotIk.Flip).toBe(false);
    expect(Object.hasOwn(robotIk, 'c4')).toBe(false);
    expect(robotIk.Axis).toHaveLength(6);
    expect(robotIk.TCP).toEqual({ address: '#tcp' });
    expect(overrideBaseOf(mount, 'RobotIK', 'c4')).toMatchObject({ has: true, value: .085 });
  });
});

describe('plan-2580 R1-2: instances stay apart, outer wins (node-identity 9)', () => {
  it('outer home wins after an unrelated socket edit and its undo on a surviving robot', async () => {
    const r = await rig({ shape: (mount) => {
      setAssetReference(mount, { assetId: 'robot-a' });
      setAssetOverrides(mount, { byAddress: { '#asset-root': { RobotIK: { HomeJoints: HOME_A } } } });
      mount.parent!.add(identified('OtherMount', 'other-mount', { AssetSocket: {} }));
    } });
    const before = { [MOUNT]: { RobotIK: { HomeJoints: OVERRIDE } } };
    const { root, mount } = await r.place('rail-0', before);
    const robot = r.placements.instanceOf(mount);
    expect(ik(mount)!.HomeJoints, 'load: outer B beats inner A').toEqual(OVERRIDE);
    await r.reconcile(root, { ...before, '#other-mount': { AssetReference: { assetId: 'robot-b' } } });
    expect(r.placements.instanceOf(mount), 'the first robot survives the unrelated edit').toBe(robot);
    expectLibraryRobot(mount);
    expect(ik(mount)!.HomeJoints, 'edit: outer B still wins').toEqual(OVERRIDE);
    await r.reconcile(root, before);
    expect(r.placements.instanceOf(mount)).toBe(robot);
    expect(ik(mount)!.HomeJoints, 'undo: outer B still wins').toEqual(OVERRIDE);
  });

  it('two instances of one asset with the same ids; inner + outer on the same field', async () => {
    const INNER = [5, 5, 5, 5, 5, 5];
    const r = await rig({ shape: (mount) => {
      setAssetReference(mount, { assetId: 'robot-a' });
      setAssetOverrides(mount, { byAddress: { '#asset-root': { RobotIK: { HomeJoints: INNER } } } });
    } });
    const outer = await r.place('rail-0', { [MOUNT]: { RobotIK: { HomeJoints: OVERRIDE } } });
    const plain = await r.place('rail-1');
    expect(identityIdOf(outer.mount)).toBe(identityIdOf(plain.mount));
    expectLibraryRobot(outer.mount); expectLibraryRobot(plain.mount);
    expect(ik(outer.mount)!.HomeJoints, 'outer wins over the inner file').toEqual(OVERRIDE);
    expect(ik(plain.mount)!.HomeJoints, 'the other instance keeps the inner value').toEqual(INNER);
    expect(overrideBaseOf(outer.mount, 'RobotIK', 'HomeJoints')).toMatchObject({ has: true, value: INNER });
    expect(overrideBaseOf(plain.mount, 'RobotIK', 'HomeJoints')).toBeNull();
  });
});

describe('plan-2580 R1-3 / R2-3: socket content changes re-apply after the carry', () => {
  it('attach A then detach removes the carried root id from the empty socket', async () => {
    const r = await rig();
    const { root, mount } = await r.place('rail-0', { [MOUNT]: { AssetReference: { assetId: 'robot-a' } } });
    expect(mount.userData[RV_CARRIED_ROOT_ID_KEY], 'attach records the asset root identity').toBe('asset-root');
    await r.reconcile(root, { [MOUNT]: { AssetReference: {} } });
    expect(r.placements.instanceOf(mount)).toBeNull();
    expect(ik(mount)).toBeUndefined();
    expect(carriedRootKeysOf(mount)).toEqual([]);
    expect(mount.userData).not.toHaveProperty(RV_CARRIED_ROOT_ID_KEY);
  });

  it('empty -> refill -> swap A to B: no stale carry, base follows the asset that is there now', async () => {
    const r = await rig();
    const filled = (assetId: string) => ({ [MOUNT]: { AssetReference: { assetId }, RobotIK: { HomeJoints: OVERRIDE } } });
    const { root, mount } = await r.place('rail-0', filled('robot-a'));
    expectLibraryRobot(mount);

    await r.reconcile(root, { [MOUNT]: { AssetReference: {}, RobotIK: { HomeJoints: OVERRIDE } } });
    expect(r.placements.instanceOf(mount), 'socket emptied').toBeNull();
    expect(ik(mount), 'no carried robot and no override husk on an empty socket').toBeUndefined();

    await r.reconcile(root, filled('robot-a'));
    expectLibraryRobot(mount);
    expect(ik(mount)!.HomeJoints).toEqual(OVERRIDE);
    expect(overrideBaseOf(mount, 'RobotIK', 'HomeJoints')).toMatchObject({ has: true, value: HOME_A });

    await r.reconcile(root, filled('robot-b'));
    expect(r.placements.instanceOf(mount)?.baked).toBe(r.robotB);
    expectLibraryRobot(mount, .2);
    expect(ik(mount)!.HomeJoints).toEqual(OVERRIDE);
    expect(overrideBaseOf(mount, 'RobotIK', 'HomeJoints'), 'R2-3: the base is B, not A').toMatchObject({ has: true, value: HOME_B });
  });

  it('variant off/on: the override is applied again after the carry', async () => {
    const r = await rig();
    const { mount } = await r.place('rail-0', { [MOUNT]: { AssetReference: { assetId: 'robot-a' }, RobotIK: { HomeJoints: OVERRIDE } } });
    const entry = r.placements.placementEntries().find((e) => e.node === mount)!;
    expect(entry).toBeDefined();
    r.placements.setEnabledAssignments(new Map([[entry.occurrence, false]]));
    await r.placements.disablePlacement(entry);
    await r.placements.whenMaterialized();
    expect(r.placements.instanceOf(mount)).toBeNull();
    r.placements.setEnabledAssignments(new Map([[entry.occurrence, true]]));
    await r.placements.enablePlacement(entry);
    await r.placements.whenMaterialized();
    expectLibraryRobot(mount);
    expect(ik(mount)!.HomeJoints).toEqual(OVERRIDE);
    expect(overrideBaseOf(mount, 'RobotIK', 'HomeJoints')).toMatchObject({ has: true, value: HOME_A });
  });
});

describe('plan-2580 gap: rv-reference-integrate.ts already carries before it folds', () => {
  /**
   * Decides §Kern 3: integration copies the part root's carried components into the
   * placement node (L343-349) and folds the outer overrides AFTER the inner levels
   * (`foldOverrides`, L356) — the order this plan establishes for loading. No change.
   */
  it('outer RobotIK override on a nested reference node keeps the carried Axis/TCP', () => {
    const node = (id: string, name: string, extras: Record<string, unknown> = {}): Group => {
      const n = new Group(); n.name = name; n.userData.realvirtual = structuredClone(extras); setNodeId(n, id); return n;
    };
    const source = (tree: Object3D, inner: Record<string, IntegrationSource> = {}): IntegrationSource => {
      const s: IntegrationSource = { tree, key: `file:${identityIdOf(tree)}`, sourceSha256: `sha:${identityIdOf(tree)}`, scope: null, sources: {}, inner };
      carryIntegrationSource(s); return s;
    };
    const robot = node('robot-root', 'Robot', { RobotIK: {
      Axis: [{ type: 'ComponentReference', componentType: 'Drive', address: '#a1' }], TCP: { address: '#tcp' }, HomeJoints: [1],
    } });
    robot.add(node('a1', 'A1', { Drive: {} }), node('tcp', 'TCP'));
    const rail = node('rail-root', 'Rail');
    const mount = node('mount', 'Mount'); setAssetReference(mount, { assetId: 'robot' }); rail.add(mount);
    const src = source(rail, { mount: source(robot) });
    const doc = node('doc', 'Doc');
    const p = node('p', 'Placed rail'); setAssetReference(p, { assetId: 'rail' }); doc.add(p);
    setAssetOverrides(p, { byAddress: { [MOUNT]: { RobotIK: { HomeJoints: [9] } } } });
    integrateReferenceNode({ root: doc, placement: p, payload: src.tree, source: src, sourceSha256: src.sourceSha256,
      payloadSha256: 'payload', integratedAt: '2026-12-02T00:00:00.000Z', recursive: true, carriesToRoot: (key) => key === 'RobotIK' });
    let integrated: Object3D | undefined;
    p.traverse((n) => { if (identityIdOf(n) === integratedNodeId('p', 'mount')) integrated = n; });
    expect(integrated, 'the integrated mount').toBeDefined();
    const rig = ik(integrated!)!;
    expect(rig.HomeJoints).toEqual([9]);
    expect(rig.Axis).toHaveLength(1);
    expect(rig.TCP).toBeDefined();
  });
});
