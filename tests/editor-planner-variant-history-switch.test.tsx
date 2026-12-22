// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { cleanup } from '@testing-library/react';
import { Group } from 'three';
import { bindFixture, enterEditor, editScene, run, settleEditor, OTHER_ID, PLACEMENT_ID } from './helpers/bind-admission-fixture';
import { historyKey, mountHistoryShell } from './helpers/editor-keyboard-fixture';
import { getActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { documentBase, getActiveAssetContext } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { runSaveFlow } from '@rv-private/plugins/asset-editor/save-flow';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { draftKeyOf, listAllDocumentDrafts } from '../src/core/ops/rv-document-drafts';
import { jsonNodes } from './helpers/nested-placement-fixture';
import '../src/behaviors/Source';

// Source declares a real parameter apply path; Drive fields are not variant parameters.
const boot = bindFixture(root => {
  const source = new Group(); source.name = 'Source2650';
  source.userData.realvirtual = { Source: { Interval: 10, MaxNumberMUs: 1 } };
  root.add(source);
});
afterEach(cleanup);
it('plan-2650 9.11: keyboard follows Editor A → Planner B → Variant → Base → Editor', { timeout: 180_000 }, async () => {
  const w = await boot();
  mountHistoryShell(w);
  await editScene(w); // B already has history; an accidental editor fallback is observable.
  expect(await w.store.save()).toBe('saved');
  const bOps = [...w.store.document.ops];
  setPendingAssetOpen(documentBase(OTHER_ID, 'Other2650', 'Other2650.glb'));
  const a = await enterEditor(w);
  expect(a.document).not.toBe(w.store.document);
  expect(getActiveEditTarget().assetDocument).toBe(a);
  await commandRegistry.preload(['editor.undo', 'editor.redo'], w.viewer);
  await run(w, 'editor.createEmpty', { name: 'AFirst2650' });
  await run(w, 'editor.createEmpty', { name: 'ASecond2650' });
  const aCount = a.document.opCount;
  await historyKey(w, 'z');
  expect(a.document.opCount).toBe(aCount - 1);
  expect([...w.store.document.ops], 'B is foreign to editor A').toEqual(bOps);
  expect(w.viewer.currentModelRoot?.getObjectByName('AFirst2650')).toBeTruthy();
  expect(w.viewer.currentModelRoot?.getObjectByName('ASecond2650')).toBeUndefined();
  await historyKey(w, 'y'); expect(a.document.opCount).toBe(aCount);

  // Save through the Ctrl+S path before leaving so A is clean and its
  // recovery draft cannot outrank B on re-entry.
  expect(a.dirty).toBe(true);
  expect(await runSaveFlow({ viewer: w.viewer, doc: a })).toBe(true);
  expect(a.dirty).toBe(false);
  expect(await w.viewer.modes.requestMode('hmi')).toBe(true);
  await settleEditor(w);
  expect(a.dirty).toBe(false);
  expect((await listAllDocumentDrafts()).some(record => draftKeyOf(record.frame) === draftKeyOf(a.draftFrame))).toBe(false);
  const aSaved = w.project.files.get('Other2650.glb')!.slice();
  expect(jsonNodes(aSaved).map(node => node.name)).toEqual(expect.arrayContaining(['AFirst2650', 'ASecond2650']));
  expect(getActiveAssetContext()).toBeNull();
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  const aKept = [...a.document.ops];
  expect(getActiveEditTarget().assetDocument).toBeUndefined();
  expect(getActiveEditTarget().documentKey).toBe(w.store);
  ensurePlannerCommandsRegistered();
  const n = w.store.document.opCount;
  await run(w, 'layout.move', { id: PLACEMENT_ID, x: 7, y: 0, z: 0 });
  expect(w.store.document.opCount).toBe(n + 1);
  await historyKey(w, 'z');
  expect(w.store.document.opCount).toBe(n);
  expect(w.planner.getPlacedRootById(PLACEMENT_ID)?.position.x).toBeCloseTo(2);
  expect([...a.document.ops]).toEqual(aKept);
  await historyKey(w, 'y'); expect(w.store.document.opCount).toBe(n + 1);
  expect(w.planner.getPlacedRootById(PLACEMENT_ID)?.position.x).toBeCloseTo(7);
  expect([...a.document.ops]).toEqual(aKept);
  await w.viewer.whenSceneReady();

  const made = await run(w, 'variant.create', { name: 'Fast2650' }) as { ok: boolean; id: string };
  expect(made.ok).toBe(true);
  await run(w, 'variant.activate', { id: made.id });
  const rt = await w.variants.runtime();
  expect(getActiveEditTarget().persistsTo).toBe('variant');
  expect(getActiveEditTarget().documentKey).toBe(rt.store);
  let sourcePath: string | null = null;
  w.viewer.currentModelRoot!.traverse(node => { if (node.userData.realvirtual?.Source) sourcePath = w.viewer.registry!.getPathForNode(node); });
  expect(sourcePath).toBeTruthy();
  const baseOps = [...w.store.document.ops];
  const overrides = () => rt.store.variant(made.id)!.overrides;
  expect(await run(w, 'variant.set', { id: made.id, path: sourcePath, component: 'Source', field: 'Interval', value: '4' }))
    .toMatchObject({ component: 'Source', field: 'Interval', values: { [made.id]: 4 } });
  expect(await run(w, 'variant.set', { id: made.id, path: sourcePath, component: 'Source', field: 'MaxNumberMUs', value: '12' }))
    .toMatchObject({ component: 'Source', field: 'MaxNumberMUs', values: { [made.id]: 12 } });
  expect(overrides()).toHaveLength(2);
  await historyKey(w, 'z');
  expect(overrides().map(o => o.field)).toEqual(['Interval']);
  expect([...w.store.document.ops]).toEqual(baseOps); expect([...a.document.ops]).toEqual(aKept);
  await historyKey(w, 'z', { meta: true, shift: true });
  expect(overrides()).toHaveLength(2);
  expect([...w.store.document.ops]).toEqual(baseOps); expect([...a.document.ops]).toEqual(aKept);

  await run(w, 'variant.activate', { id: 'base' });
  expect(getActiveEditTarget().persistsTo).toBe('scene');
  expect(getActiveEditTarget().documentKey).toBe(w.store);
  // Source bytes/base op recipe still carry B's value, not either override.
  let speed: unknown;
  w.viewer.currentModelRoot!.traverse(node => { if (node.name === 'Slide') speed = node.userData.realvirtual?.Drive?.TargetSpeed; });
  expect(speed).toBe(450);
  const baseSource = w.viewer.registry!.findNodeForUser(sourcePath!);
  expect(baseSource?.node.userData.realvirtual?.Source).toMatchObject({ Interval: 10, MaxNumberMUs: 1 });
  const beforeBaseUndo = w.store.document.opCount;
  await historyKey(w, 'z'); expect(w.store.document.opCount).toBe(beforeBaseUndo - 1);
  await historyKey(w, 'y'); expect(w.store.document.opCount).toBe(beforeBaseUndo);
  w.viewer.selectionManager.clear();
  const b = await enterEditor(w);
  expect(getActiveEditTarget().assetDocument).toBe(b);
  expect(b.document).toBe(w.store.document);
  const before = b.document.opCount;
  await run(w, 'editor.createEmpty', { name: 'Reentered2650' });
  await historyKey(w, 'z'); expect(b.document.opCount).toBe(before);
  expect([...a.document.ops]).toEqual(aKept);
  expect(w.project.files.get('Other2650.glb')).toEqual(aSaved);
});

it('LOP #745: placement remove+undo drops AssetOverrides (node-identity R12)', { timeout: 180_000 }, async () => {
  const w = await boot(); mountHistoryShell(w);
  await editScene(w);
  expect(await w.store.save()).toBe('saved');
  setPendingAssetOpen(documentBase(OTHER_ID, 'Other2650', 'Other2650.glb'));
  await enterEditor(w);
  await commandRegistry.preload(['editor.undo', 'editor.redo'], w.viewer);
  await w.viewer.modes.setModeAsync('hmi'); await settleEditor(w);
  await w.viewer.modes.setModeAsync('planner'); await w.viewer.whenSceneReady();
  ensurePlannerCommandsRegistered();

  const speed = () => {
    let value: unknown;
    w.viewer.currentModelRoot!.traverse(node => { if (node.name === 'Slide') value = node.userData.realvirtual?.Drive?.TargetSpeed; });
    return value;
  };
  expect(speed()).toBe(450);
  const n = w.store.document.opCount;
  await run(w, 'layout.move', { id: PLACEMENT_ID, x: 7, y: 0, z: 0 });
  await run(w, 'layout.remove', { id: PLACEMENT_ID, force: true });
  expect(w.store.document.opCount).toBe(n + 2);
  await historyKey(w, 'z');
  expect(w.store.document.opCount).toBe(n + 1);
  expect(w.planner.getPlacedRootById(PLACEMENT_ID)?.position.x).toBeCloseTo(7);
  await historyKey(w, 'y'); expect(w.store.document.opCount).toBe(n + 2);
  expect(w.planner.getPlacedRootById(PLACEMENT_ID)).toBeNull();
  await historyKey(w, 'z');
  await w.viewer.whenSceneReady();
  expect(w.store.document.opCount).toBe(n + 1);
  expect(w.planner.getPlacedRootById(PLACEMENT_ID)?.position.x).toBeCloseTo(7);
  // The restored live placement must retain the saved override, not the asset's 200.
  expect(speed()).toBe(450);
});
