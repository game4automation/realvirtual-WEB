// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SceneStore } from '../hmi/scene/scene-store';
import type { UnsavedChoice } from '../hmi/scene/save-dialog-store';
import type { RvDocumentDraft, RvDraftFrameKey } from './rv-document-drafts';

/** Captured from the document named by the guard, before the project or stack changes. */
export interface SwitchDraft {
  frame: RvDraftFrameKey;
  recovered?: RvDraftFrameKey | null;
  bound?: boolean;
  drain?(): Promise<void>;
  discarded?(): Promise<void>;
}

/** Only a completed choice releases the caller's pending switch. A storage failure rejects it. */
export async function resolveSwitchChoice(choice: UnsavedChoice, source: {
  scene?: Pick<SceneStore, 'discard' | 'save' | 'getSnapshot'> | null;
  documents?: readonly { draft?: SwitchDraft }[];
  /** Recovery dialogs name stored revisions. Never delete a replacement from another tab. */
  expected?: readonly RvDocumentDraft[];
}): Promise<boolean> {
  if (choice === 'cancel') return false;
  if (choice === 'save') {
    if (!source.scene) return false;
    const verdict = await source.scene.save();
    if (verdict === 'target-changed') return false;
    const { dirty, saved, transient } = source.scene.getSnapshot();
    if (!dirty && (verdict === 'saved' || (saved && !transient))) return true;
    throw new Error('Could not save all changes. Check that the project is writable and the document can be exported.');
  }

  const drafts = (source.documents ?? []).map(({ draft }) => {
    if (!draft) throw new Error('The editor document is no longer available for discard.');
    return draft;
  });
  const clearFrames = async (shared: RvDraftFrameKey | null) => {
    if (!drafts.length && !shared) return;
    // A queued editor autosave can otherwise put the record back after its deletion.
    for (const draft of drafts) await draft.drain?.();
    const { isDocumentDraftBlocked } = await import('./rv-document-drafts');
    const { clearDocumentDraftFramesStrict } = await import('./rv-document-drafts-discard');
    const frames = drafts.flatMap(d => d.recovered ? [d.frame, d.recovered] : [d.frame]);
    if (shared) frames.push(shared);
    if (frames.some(isDocumentDraftBlocked)) throw new Error('A newer version has unsaved changes in this draft.');
    await clearDocumentDraftFramesStrict(frames, source.expected);
  };
  // The scene checks terms and locks before deleting anything. Its reload must
  // see neither a GLB draft nor the editor's op record for the same document.
  if (source.scene) await source.scene.discard(clearFrames);
  else await clearFrames(null);
  for (const draft of drafts) await draft.discarded?.();
  return true;
}
