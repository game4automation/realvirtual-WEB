// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SharedGlbInfoCardHost } from '../src/core/share/share-plugin';
import { buildSharedGlbInfo } from '../src/core/share/rv-share-meta';
import { clearSharedGlb, setSharedGlb, isSharedModelExportLocked, SHARED_MODEL_EXPORT_REFUSAL } from '../src/core/share/rv-share-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { decideSaveVerb, saveDocument } from '../src/core/editor/rv-save-document';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { packProjectWithLibraries } from '../src/core/project/rv-library-pack';
import { exportProject } from '../src/core/project/rv-project-transport';
import { escalateSharedGlb } from '../src/core/share/rv-share-escalate';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createUsdRecordCommandDescriptors } from '../src/core/hmi/commands/usd-record-commands';

const url = 'https://models.example.org/cell.glb';
const payload = { bytes: new ArrayBuffer(0), finalUrl: url, contentType: null };
function lock(extra = {}) { setSharedGlb({ ...buildSharedGlbInfo({ url }), ...extra }, payload); }
afterEach(() => { clearSharedGlb(); vi.restoreAllMocks(); });

it('locks hosted, own-URL and encrypted demo shares independently of download permission', () => {
  expect(isSharedModelExportLocked()).toBe(false);
  for (const extra of [{ shareId: 'cell' }, {}, { encrypted: true, allowDownload: true, downloadAllowed: true }]) {
    lock(extra); expect(isSharedModelExportLocked()).toBe(true);
  }
  lock({ tier: 'test-only-other-tier' }); expect(isSharedModelExportLocked()).toBe(false);
  clearSharedGlb(); expect(isSharedModelExportLocked()).toBe(false);
});

it.each([false, true])('renders no receiver download even when legacy info permits it (encrypted=%s)', encrypted => {
  lock({ encrypted, allowDownload: true, downloadAllowed: true });
  const html = renderToStaticMarkup(createElement(SharedGlbInfoCardHost));
  expect(html).toContain('shared-glb-info-card');
  expect(html).not.toContain('shared-glb-download');
});

it('refuses Save, Save as, settings saves and both GLB exports before any work', async () => {
  lock();
  // Entry guards must run before reading a document, cloning geometry or touching a backend.
  const store = Object.create(SceneStore.prototype) as SceneStore;
  for (const action of [() => store.save(), () => store.saveAs('copy'),
    () => store.saveSettingsIntoModel('copy'), () => store.exportSceneGlb(),
    () => store.exportSceneGlb({ embedReferences: true }), () => exportAssetGlb(new Object3D())]) {
    await expect(action()).rejects.toThrow(SHARED_MODEL_EXPORT_REFUSAL);
  }
  expect(decideSaveVerb({ lineage: 'planner', open: true, transient: true }, null))
    .toEqual({ verb: 'blocked', reason: SHARED_MODEL_EXPORT_REFUSAL });
  expect(await saveDocument(null, {} as never)).toEqual({ kind: 'blocked', reason: SHARED_MODEL_EXPORT_REFUSAL });
});

it('refuses Pack and project export before accessing any filesystem handles', async () => {
  lock();
  expect(await packProjectWithLibraries({} as never)).toEqual({ kind: 'error', message: SHARED_MODEL_EXPORT_REFUSAL });
  expect(await exportProject(null as never, 'copy')).toEqual({ kind: 'error', message: SHARED_MODEL_EXPORT_REFUSAL });
});

it('refuses escalation even when called outside the hidden receiver button', async () => {
  await expect(escalateSharedGlb(buildSharedGlbInfo({ url }))).rejects.toThrow(SHARED_MODEL_EXPORT_REFUSAL);
});

it.each(['ui', 'shortcut', 'mcp'] as const)('refuses USD recording and animated export through the registry (%s)', async origin => {
  const run = vi.fn();
  const impl = { enabled: () => true as const, run };
  const registry = new CommandRegistry();
  const viewer = { modes: { activeMode: 'viewer' } } as never;
  for (const desc of createUsdRecordCommandDescriptors({ load: async () => ({ impls: {
    'usd.export.animated': impl, 'usd.record.start': impl,
  } }) })) registry.register(desc);
  await registry.preload(['usd.export.animated', 'usd.record.start']);
  lock();
  for (const id of ['usd.export.animated', 'usd.record.start']) {
    expect(registry.enabled(id, {}, viewer)).toEqual({ reason: SHARED_MODEL_EXPORT_REFUSAL });
    expect(await registry.execute(id, {}, { origin, viewer }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: SHARED_MODEL_EXPORT_REFUSAL });
  }
  expect(run).not.toHaveBeenCalled();
});
