// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup } from '@testing-library/react';
import { bindFixture, enterEditor, editScene, run, OTHER_ID } from './helpers/bind-admission-fixture';
import { historyKey, mountHistoryShell } from './helpers/editor-keyboard-fixture';
import { documentBase } from '../src/core/editor/active-asset-store';
import { getActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';

const boot = bindFixture();
afterEach(cleanup);
describe('plan-2650 9.5: one real key, one document history step (#448)', { timeout: 120_000 }, () => {
  for (const bound of [true, false]) {
    it.each([{ key: 'y', meta: false, shift: false }, { key: 'z', meta: true, shift: true },
      { key: 'z', meta: false, shift: true }] as const)(`bound=${bound}: undo then $meta/$shift/$key redo`, async redo => {
      const w = await boot();
      await editScene(w); // non-empty foreign scene history exposes accidental fallback
      const sceneOps = [...w.store.document.ops];
      if (!bound) setPendingAssetOpen(documentBase(OTHER_ID, 'Other2650', 'Other2650.glb'));
      mountHistoryShell(w);
      const doc = await enterEditor(w);
      await commandRegistry.preload(['editor.undo', 'editor.redo'], w.viewer);
      expect(getActiveEditTarget().assetDocument).toBe(doc);
      expect(doc.document === w.store.document).toBe(bound);
      const n = doc.document.opCount;
      await run(w, 'editor.createEmpty', { name: 'First2650' });
      await run(w, 'editor.createEmpty', { name: 'Second2650' });
      expect(doc.document.opCount).toBe(n + 2);
      const root = () => w.viewer.currentModelRoot!;
      expect(root().getObjectByName('First2650')).toBeTruthy();
      expect(root().getObjectByName('Second2650')).toBeTruthy();
      const undo = await historyKey(w, 'z', { meta: redo.meta });
      expect(undo.defaultPrevented).toBe(true);
      expect(doc.document.opCount).toBe(n + 1);
      expect(root().getObjectByName('First2650')).toBeTruthy();
      expect(root().getObjectByName('Second2650')).toBeUndefined();
      if (!bound) expect([...w.store.document.ops]).toEqual(sceneOps);
      await historyKey(w, redo.key, redo);
      expect(doc.document.opCount).toBe(n + 2);
      expect(root().getObjectByName('Second2650')).toBeTruthy();
      if (!bound) expect([...w.store.document.ops]).toEqual(sceneOps);
    });
  }
  it.each(['input', 'textarea', 'contentEditable'])('focus in %s suppresses both global history handlers', async kind => {
    const w = await boot(); mountHistoryShell(w);
    const doc = await enterEditor(w);
    await run(w, 'editor.createEmpty', { name: 'Focus2650' });
    const ops = [...doc.document.ops], sceneOps = [...w.store.document.ops];
    const target = document.createElement(kind === 'contentEditable' ? 'div' : kind);
    if (kind === 'contentEditable') target.contentEditable = 'true';
    document.body.append(target); target.focus();
    try {
      expect(document.activeElement).toBe(target);
      for (const [key, shift] of [['z', false], ['y', false], ['z', true]] as const) {
        const event = await historyKey(w, key, { target, shift });
        expect(event.defaultPrevented).toBe(false);
        expect([...doc.document.ops]).toEqual(ops);
        expect([...w.store.document.ops]).toEqual(sceneOps);
      }
    } finally { target.remove(); }
  });
});
