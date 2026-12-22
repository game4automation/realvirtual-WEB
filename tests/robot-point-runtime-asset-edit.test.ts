// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** J1c: the asset persistence port stores explicit preview values without a SceneStore. Not executed. */
import { afterEach, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVViewer } from '../src/core/rv-viewer';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import { axisOwner, claimAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { ikTargetTransformParticipant } from '../src/core/hmi/robot-point-transform-participant';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotPointDocumentRefusal } from '../src/core/hmi/robot-point-document-gate';
import { persistPointPose } from '../src/core/hmi/robot-point-editor-persistence';
import { targetEdit } from '../src/core/hmi/rv-ik-target-edit-external';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { clearAllProblems } from '../src/core/hmi/problems-store';

vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => null }));
const cleanup: Array<() => void> = [];
afterEach(() => {
  setActiveEditTarget(null); setActiveAssetContext(null);
  cleanup.splice(0).reverse().forEach(off => off()); releaseAllAxes(); clearAllProblems(); vi.restoreAllMocks();
});
const oldAngles = [1, 2, 3, 4, 5, 6], previewAngles = [11, 12, 13, 14, 15, 16];
function fixture(shared: boolean) {
  const scene = new Scene(), root = new Group(), node = new Object3D();
  root.name = 'Cell'; node.name = 'Point'; scene.add(root); root.add(node); node.scale.set(-1, 1, 1);
  node.userData.realvirtual = { IKTarget: { AxisPos: [...oldAngles], ExternalAxisPos: 12 } };
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const target = new RVIKTarget(node); target.AxisPos = [...oldAngles]; target.ExternalAxisPos = 12;
  registry.register('IKTarget', 'Cell/Point', target);
  const drives = Array.from({ length: 6 }, () => { const d = new RVDrive(new Object3D()); d.Direction = DriveDirection.RotationZ; d.initDrive(); return d; });
  const rail = new RVDrive(new Object3D()); rail.Direction = DriveDirection.LinearX; rail.initDrive();
  const robot = { node: root, getAxisDrives: () => drives, externalAxisDeclared: () => true } as unknown as RVRobotIK;
  const path = { targets: [target], robot }; registry.register('IKPath', 'Cell/PathA', path);
  if (shared) registry.register('IKPath', 'Cell/PathB', { targets: [target], robot: { ...robot } });
  const candidate = { node, robot, target, ikPath: path, drives, params: null,
    externalSolved: { reachable: true, externalAxisMm: 99 } } as unknown as IKEditCandidate;
  const previous = externalAxisHooks(); cleanup.push(() => setExternalAxisHooks(previous));
  setExternalAxisHooks({ targetEdit, linkOf: r => r === robot ? { robot, drive: rail, unusable: null } : null } as NonNullable<typeof previous>);
  scene.updateMatrixWorld(true);
  const viewer = { scene, registry, currentModelRoot: root, documentOpenId: 'j1c-asset', signalStore: null, transportManager: null,
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, rebuildGroupedBvh() {}, rebuildIKPaths() {} } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer, 'RuntimePointEdit'); cleanup.push(() => doc.dispose());
  cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => registry,
    () => ({ reachable: true, angles: previewAngles, externalAxisMm: 99, solutions: [previewAngles],
      solveFrame: 'chain', tier: 'pro', solver: 'cobot', selectedIndex: 0, limitRejected: 0, limitRejectedAxes: [], refusal: null, refusalCode: null }))));
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) });
  setActiveAssetContext({ viewer, doc });
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  claimAxes([...drives, rail], { name: 'Running controller' });
  const snapshot = () => [...drives, rail].map(d => [d.currentPosition, d.positionOverwrite, axisOwner(d)]);
  const move = () => persistPointPose(candidate, 'Cell/Point', [0, 0, 0], [0, 0, 0, 1], previewAngles,
    () => [candidate], () => true, () => { throw new Error('Unexpected refusal'); }, viewer);
  return { doc, node, target, snapshot, move };
}

it.each([false, true])('asset rail commit is one step and preserves controller drives (shared=%s)', async shared => {
  const f = fixture(shared), before = f.snapshot(); f.node.position.x = .6;
  expect(await f.move()).toBe(true); expect(f.doc.document.ops).toHaveLength(1);
  expect(f.node.userData.realvirtual.IKTarget.AxisPos).toEqual(shared ? [] : previewAngles);
  expect(f.target.AxisPos).toEqual(shared ? [] : previewAngles);
  expect(f.target.ExternalAxisPos).toBe(shared ? 12 : 99); expect(f.snapshot()).toEqual(before);
  await f.doc.undo(); expect(f.target.AxisPos).toEqual(oldAngles); expect(f.target.ExternalAxisPos).toBe(12);
  await f.doc.redo(); expect(f.target.AxisPos).toEqual(shared ? [] : previewAngles);
  expect(f.snapshot()).toEqual(before); expect(f.node.scale.toArray()).toEqual([-1, 1, 1]);
});

it('the asset test-run lock still refuses the same persistence port before any write', async () => {
  const f = fixture(false), before = f.snapshot(), token = f.doc.tryLock('test-run');
  expect(token).not.toBeNull(); cleanup.push(() => f.doc.unlock(token));
  vi.mocked(pointEditorDocument.refusal).mockImplementation(robotPointDocumentRefusal);
  expect(pointEditorDocument.refusal()).toBe('Stop the test run to teach');
  expect(await f.move()).toBe(false); expect(f.doc.document.ops).toHaveLength(0); expect(f.snapshot()).toEqual(before);
});
