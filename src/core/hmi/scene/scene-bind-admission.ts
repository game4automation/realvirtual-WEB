// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { AssetBase } from '../../editor/rv-asset-document';
import { getOpenDocumentBase, sameDocumentBase } from '../../editor/active-asset-store';
import { isReceiverEditLocked, RECEIVER_EDIT_REFUSAL } from '../../share/rv-receiver-restrictions';
import type { RVViewer } from '../../rv-viewer';
import type { SceneStore } from './scene-store';
import { editorOpenCandidate } from '@rv-private/plugins/asset-editor/shared/selection-asset-resolver';
import { peekPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';

export type EditorBindAdmission = { ok: true } | { ok: false; reason: string };

/** Only an available projection of the SAME living document needs this gate. */
export function editorBindAdmission(ctx: {
  candidate: AssetBase | null;
  sceneIdentity: AssetBase | null;
  projectionSuspended: boolean;
  receiverEditLocked: boolean;
}): EditorBindAdmission {
  if (ctx.projectionSuspended || !sameDocumentBase(ctx.candidate, ctx.sceneIdentity)) return { ok: true };
  if (ctx.receiverEditLocked) return { ok: false, reason: RECEIVER_EDIT_REFUSAL };
  return { ok: true };
}

/** Read current state; Private passes its already-resolved local candidate. */
export function readEditorBindAdmission(store: SceneStore, candidate: AssetBase | null): EditorBindAdmission {
  return editorBindAdmission({
    candidate, sceneIdentity: store.documentIdentity(), projectionSuspended: store.projectionSuspended,
    receiverEditLocked: isReceiverEditLocked(),
  });
}

const installations = new WeakMap<RVViewer, () => void>();

/** Reinstallation replaces only this installer's provider; no feature body is loaded. */
export function installSceneBindAdmission(viewer: RVViewer, store: SceneStore): void {
  installations.get(viewer)?.();
  // Like the document-view installer, tolerate constrained hosts without modes.
  const modes: Partial<RVViewer['modes']> | undefined = viewer.modes;
  if (typeof modes?.registerRefusalProvider !== 'function') return;
  installations.set(viewer, modes.registerRefusalProvider('editor', () => {
    const candidate = editorOpenCandidate(viewer.selectionManager, peekPendingAssetOpen()) ?? getOpenDocumentBase();
    const admission = readEditorBindAdmission(store, candidate);
    return admission.ok ? null : admission.reason;
  }));
}
