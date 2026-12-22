// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { Object3D } from 'three';
import { receiverModes } from './helpers/receiver-lock-fixture';
import { buildSharedGlbInfo } from '../src/core/share/rv-share-meta';
import { clearSharedGlb, setSharedGlb, isSharedModelExportLocked, SHARED_MODEL_EXPORT_REFUSAL } from '../src/core/share/rv-share-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { decideSaveVerb, saveDocument } from '../src/core/editor/rv-save-document';

afterEach(() => { clearSharedGlb(); localStorage.removeItem('rv-active-mode'); });

it.each([false, true])('keeps every save/export entry blocked under a Commissioning model lock (encrypted=%s)', async encrypted => {
  const modes = receiverModes(); modes.beginDocument(1);
  await modes.lock('commissioning', { source: 'model', docGen: 1 });
  const url = 'https://files.example.test/cell.glb';
  setSharedGlb({ ...buildSharedGlbInfo({ url }), tier: 'demo', encrypted },
    { bytes: new ArrayBuffer(0), finalUrl: url, contentType: null });
  expect(isSharedModelExportLocked()).toBe(true);
  const store = Object.create(SceneStore.prototype) as SceneStore;
  for (const action of [() => store.save(), () => store.saveAs('copy'), () => store.exportSceneGlb(),
    () => store.saveSettingsIntoModel('copy'), () => exportAssetGlb(new Object3D())]) {
    await expect(action()).rejects.toThrow(SHARED_MODEL_EXPORT_REFUSAL);
  }
  expect(decideSaveVerb({ lineage: 'planner', open: true, transient: true }, null)).toEqual({ verb: 'blocked', reason: SHARED_MODEL_EXPORT_REFUSAL });
  expect(await saveDocument(null, {} as never)).toEqual({ kind: 'blocked', reason: SHARED_MODEL_EXPORT_REFUSAL });
  modes.unlock();
  expect(isSharedModelExportLocked()).toBe(true);
});
