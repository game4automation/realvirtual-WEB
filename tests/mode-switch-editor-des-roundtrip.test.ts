// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { bindFixture, enterEditor, run, settleEditor, OTHER_ID } from './helpers/bind-admission-fixture';
import { documentBase, getActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { jsonNodes } from './helpers/nested-placement-fixture';
import { registerDesFeature } from '../src/features/des.register';
import { DESWorkspacePlugin } from '../src/plugins/des/des-workspace-plugin';

const boot = bindFixture();
it.each([true, false])('plan-2650 9.6 / #450: bound=%s, command-driven Editor → DES → Editor retains the saved assembly', { timeout: 120_000 }, async bound => {
  const w = await boot();
  registerDesFeature(w.viewer); w.viewer.use(new DESWorkspacePlugin());
  // #450 saves an UNBOUND dirty editor document, then opens that document in
  // DES. A bound document returns through editorReturn without a file save.
  const identity = bound ? w.store.documentIdentity()! : documentBase(OTHER_ID, 'Other2650', 'Other2650.glb', w.project.project().id);
  const path = bound ? 'Layout2650.glb' : 'Other2650.glb';
  const foreignPath = bound ? 'Other2650.glb' : 'Layout2650.glb';
  const previous = w.project.files.get(foreignPath)!.slice();
  if (!bound) setPendingAssetOpen(identity);
  const doc = await enterEditor(w);
  expect(doc.isBound).toBe(bound);
  expect(doc.document === w.store.document).toBe(bound);
  await run(w, 'editor.createEmpty', { name: 'Roundtrip2650' });
  const restoreBuiltin = vi.spyOn(w.store, 'openBuiltin');
  const restoreEmpty = vi.spyOn(w.store, 'openEmpty');
  const switched = await run(w, 'workspace.setMode', { mode: 'des' });
  if (!bound) expect(switched).toMatchObject({ opened: true, savedDocument: { documentId: OTHER_ID, path } });
  await settleEditor(w);
  expect(restoreBuiltin, 'the explicit document open owns the scene').not.toHaveBeenCalled();
  expect(restoreEmpty).not.toHaveBeenCalled();
  expect(w.editor().restore).toBeNull();
  expect(w.editor().recovery.keepScene).toBeNull();
  expect(w.viewer.modes.activeMode).toBe('des');
  expect(w.viewer.features.isActive('des')).toBe(true);
  expect(w.viewer.getPlugin('des-hmi')).toBeTruthy();
  expect(w.store.documentIdentity()).toEqual(identity);
  expect(w.viewer.currentModelRoot?.getObjectByName('Roundtrip2650')).toBeTruthy();
  expect(w.viewer.currentModelRoot?.getObjectByName('Slide'), 'references completed').toBeTruthy();
  if (bound) {
    expect(w.store.document.ops.some(op => op.kind === 'editorReturn')).toBe(true);
    expect(await w.store.save()).toBe('saved');
  }
  const saved = w.project.files.get(path)!;
  expect(jsonNodes(saved).some(n => n.name === 'Roundtrip2650')).toBe(true);
  await run(w, 'workspace.setMode', { mode: 'editor' });
  await settleEditor(w);
  expect(w.viewer.modes.activeMode).toBe('editor');
  expect(getActiveAssetContext()?.doc.document).toBe(w.store.document);
  expect(w.store.documentIdentity()).toEqual(identity);
  expect(w.viewer.currentModelRoot?.getObjectByName('Roundtrip2650')).toBeTruthy();
  expect(w.viewer.currentModelRoot?.getObjectByName('Slide')).toBeTruthy();
  expect(w.project.files.get(path)).toEqual(saved);
  expect(w.project.files.get(foreignPath)).toEqual(previous);
});
