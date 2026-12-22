// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { AssetBase } from './rv-asset-document';
import { needsTermsForAction, requireTermsForAction } from '../hmi/usage-gate';
import { handoffParkMode } from '../project/rv-document-mode';
import { whenEditorLifecycleSettled } from './rv-editor-lifecycle';
import { sameDocumentBase } from './active-asset-store';
import type { RecoveryRoot } from './rv-editor-draft-recovery';

/** All asset-entry views use this handoff; permission grants and pending state follow consent. */
export async function requestAssetEditorOpen(
  modes: { requestMode(id: string): unknown; readonly activeMode?: string | null;
    list?(): readonly { id: string }[]; available?(): readonly { id: string }[] },
  target: AssetBase | (() => AssetBase | null | Promise<AssetBase | null>),
  opts: { resumeDraft?: RecoveryRoot } = {},
): Promise<boolean> {
  if (needsTermsForAction() && !await requireTermsForAction('Open the editor')) return false;
  const base = typeof target === 'function' ? await target() : target;
  if (!base) return false;
  const pending = await import('@rv-private/plugins/asset-editor/shared/pending-open-store');
  let owned: ReturnType<typeof pending.setPendingAssetOpen> | undefined;
  try {
    if (opts.resumeDraft) {
      const [{ inventoryEditorDrafts }, { getProjectStore }, { getLibraryProjectLoader }, { recoverableLibraryIds }] = await Promise.all([
        import('./rv-editor-draft-recovery'), import('../project/project-store'),
        import('../library/library-project-loader'), import('../library/library-document-edit'),
      ]);
      const inventory = await inventoryEditorDrafts(getProjectStore().getProject()?.id ?? null,
        recoverableLibraryIds(getLibraryProjectLoader()?.getNodes() ?? []), { preferredRoot: opts.resumeDraft });
      if (!inventory.root || !inventory.base || !sameDocumentBase(base, inventory.base)) {
        const [{ clearForeignEditorDraft }, { showInstruction }] = await Promise.all([
          import('../hmi/scene/rv-scene-live-sync'), import('../hmi/instruction-store'),
        ]);
        clearForeignEditorDraft(opts.resumeDraft);
        showInstruction({ id: 'editor-draft-unavailable', text: 'The requested editor draft is no longer available.',
          anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast', autoClearAfterMs: 4000, source: 'asset-editor' });
        return false;
      }
    }
    // The guarded departure owns Save / Discard / Cancel for the open document.
    // Re-entering is necessary: requesting an already active mode does not activate it.
    if (modes.activeMode === 'editor') {
      const park = handoffParkMode({ list: () => modes.list?.() ?? [], available: modes.available?.bind(modes) });
      if (await modes.requestMode(park) === false) return false;
    }
    owned = pending.setPendingAssetOpen(base, opts.resumeDraft);
    const switched = await modes.requestMode('editor');
    if (switched === false) {
      if (owned) pending.takePendingAssetOpen(owned);
      return false;
    }
    await whenEditorLifecycleSettled();
    return true;
  } catch (e) {
    if (owned) pending.takePendingAssetOpen(owned);
    throw e;
  }
}
