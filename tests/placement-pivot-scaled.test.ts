// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { Group, Object3D, Vector3 } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { compose } from '../src/core/engine/rv-glb-compose';
import { getAssetReference, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { RV_DRIVE_HOME_KEY, type DriveHomePose } from '../src/core/engine/rv-pre-bake-keys';
import { bootRealLoaderViewer, dataUrlOf, makeInner, referenceNode, type Booted } from './helpers/nested-placement-fixture';

const scales: [number, number, number][] = [[1, 1, 1], [2, 2, 2], [2, 1, 0.5]];
const options = { timeout: 180_000 };
let booted: Booted | null = null;
afterEach(() => { booted?.h.dispose(); booted = null; });

function offCentreAsset(): Group {
  const asset = makeInner(), snap = new Object3D();
  snap.name = 'Snap-XP-conv'; snap.position.set(2.5, 0.4, 0.25); asset.add(snap);
  return asset;
}

function posedReference(name: string, url: string, scale: [number, number, number]): Object3D {
  const root = referenceNode(name, `nid-2679-${name}`, url, true, [2, 1.4, -0.6]);
  root.rotation.y = Math.PI / 9; root.scale.set(...scale);
  return root;
}

function pose(root: Object3D) {
  return { position: root.position.toArray(), rotation: root.quaternion.toArray(), scale: root.scale.toArray() };
}

function worldPoints(root: Object3D, names: string[], withHome = false): number[][] {
  root.updateWorldMatrix(true, true);
  const points = names.map(name => {
    const node = root.getObjectByName(name);
    expect(node, name).toBeDefined();
    return node!.getWorldPosition(new Vector3()).toArray();
  });
  if (withHome) {
    const slide = root.getObjectByName('Slide')!;
    const home = slide.userData[RV_DRIVE_HOME_KEY] as DriveHomePose;
    expect(home?.p).toHaveLength(3);
    points.push(slide.parent!.localToWorld(new Vector3().fromArray(home.p)).toArray());
  }
  return points;
}

function expectPoints(actual: number[][], expected: number[][]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((point, i) => point.forEach((value, j) => expect(value).toBeCloseTo(expected[i][j], 6)));
}

function expectPose(root: Object3D, expected: ReturnType<typeof pose>): void {
  const actual = pose(root);
  expectPoints([actual.position, actual.rotation], [expected.position, expected.rotation]);
  expect(actual.scale).toEqual(expected.scale);
}

const deferredCases = scales.flatMap(scale => [false, true].map(disabled => ({ scale, disabled })));
it.each(deferredCases)('2679 9.2: deferred load/activation matches an equally scaled control (scale=$scale, disabled=$disabled)', options, async ({ scale, disabled }) => {
  const url = dataUrlOf(await objectToGlb(offCentreAsset()));
  const document = new Group(); document.name = 'Layout2679';
  document.position.set(3, 0.7, -2); document.rotation.y = Math.PI / 3;
  const actual = posedReference('Actual', url, scale), control = posedReference('Control', url, [1, 1, 1]);
  setAssetReference(actual, { ...getAssetReference(actual)!, enabled: !disabled });
  document.add(actual, control);
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  await viewer.loadModel('layout2679.glb', { data: await objectToGlb(document) });
  await viewer.whenSceneReady();
  const root = viewer.registry!.getNodeByAddress('nid-2679-Actual')!;
  const controlRoot = viewer.registry!.getNodeByAddress('nid-2679-Control')!;
  expect(root).toBeDefined(); expect(controlRoot).toBeDefined();
  expect(root.scale.toArray()).toEqual(scale);
  const before = pose(root);
  // The control was materialized at unit scale; apply the same saved TRS now.
  controlRoot.position.copy(root.position); controlRoot.quaternion.copy(root.quaternion); controlRoot.scale.set(...scale);
  // The bake merges Tool's mesh into a chunk under Slide; compare the surviving content boundary.
  const names = ['Slide', 'Snap-XP-conv'];
  const expected = worldPoints(controlRoot, names, true);
  if (disabled) {
    expect(root.children).toHaveLength(0);
    const entry = viewer.placements.placementEntries().find(e => e.node === root)!;
    expect(entry).toBeDefined();
    setAssetReference(root, { ...getAssetReference(root)!, enabled: true });
    viewer.placements.refreshEnabledBase(root);
    await viewer.placements.enablePlacement(entry); await viewer.whenSceneReady();
  }
  expectPose(root, before);
  expectPoints(worldPoints(root, names, true), expected);
  expect(worldPoints(controlRoot, names, true)).toEqual(expected);
  expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
});

const composeCases = scales.flatMap(scale => [false, true].map(scaledParent => ({ scale, scaledParent })));
it.each(composeCases)('2679 9.3: Compose with PlacementMeta matches an equally scaled control (scale=$scale, scaledParent=$scaledParent)', async ({ scale, scaledParent }) => {
  const bytes = await objectToGlb(offCentreAsset()), document = new Group();
  document.name = 'Compose2679'; document.position.set(-4, 1, 6); document.rotation.set(0.2, 0.7, -0.1);
  if (scaledParent) document.scale.set(1.5, 2, 0.75);
  const actual = posedReference('Actual', 'cell2679.glb', scale);
  const control = posedReference('Control', 'cell2679.glb', [1, 1, 1]);
  document.add(actual, control); document.updateMatrixWorld(true);
  const before = pose(actual);
  const result = await compose(document, {
    baseUrl: 'layout2679.glb',
    resolve: async () => ({ bytes, url: 'cell2679.glb', sha256: 'sha-cell2679' }),
  });
  try {
    expect(result.missing).toHaveLength(0);
    expect(result.frames).toHaveLength(2);
    control.scale.set(...scale);
    expectPose(actual, before);
    const names = ['Body', 'Slide', 'Tool', 'Snap-XP-conv'];
    expectPoints(worldPoints(actual, names), worldPoints(control, names));
  } finally { result.dispose(); }
});
