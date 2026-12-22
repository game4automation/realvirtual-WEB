// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import type { AssetBase } from '../editor/rv-asset-document';
import { getActiveAssetContext, getOpenDocumentBase } from '../editor/active-asset-store';
import { resolveActiveDocumentView } from '../editor/active-document-view';
import { getSceneStore } from '../hmi/scene/scene-store-ref';
import { getAssetReference } from '../engine/rv-asset-reference';
import { getProjectStore } from '../project/project-store';
import { getLibrarySource } from '../library/library-source-registry';
import { LIBRARY_PROJECTS_PROVIDER_ID } from '../library/library-origin';
import { askSaveName, saveDocumentPromptKey, SAVE_PROMPT_BUSY } from '../hmi/scene/save-dialog-store';
import type { ShareBytesDeps } from './rv-share-bytes';

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('The saved model could not be read.');
  return response.arrayBuffer();
}

/** Read committed storage, never the scene's replay base or autosave draft. */
export async function savedDocumentShareBytes(base: AssetBase): Promise<ArrayBuffer> {
  if (base.kind === 'builtinModel') return fetchBytes(base.url);
  if (base.kind === 'document' && !base.path) {
    const { readSceneGlbBody } = await import('../hmi/scene/rv-scene-glb-io');
    const body = await readSceneGlbBody(base.documentId);
    if (!body) throw new Error('The saved model could not be read.');
    return body.glb.slice().buffer as ArrayBuffer;
  }
  const qualification = base.kind === 'libraryDocument'
    ? { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: base.libraryProjectId, assetId: base.documentId }
    : base.kind === 'providerAsset' || base.kind === 'referencedAsset' ? base : null;
  if (qualification?.providerId && qualification.sourceId) {
    const source = getLibrarySource(qualification.providerId, qualification.sourceId);
    if (!source) throw new Error('The model library is no longer connected.');
    const resolved = await source.resolveAsset(qualification.assetId, 'edit');
    try { return await fetchBytes(resolved.url); }
    finally { resolved.revokeUrl?.(); }
  }
  const path = 'path' in base ? base.path : undefined;
  if (!path) throw new Error('The saved model could not be located.');
  const source = await getProjectStore().resolveAssetSource(path);
  if (!source) throw new Error('The saved model could not be read.');
  if (source.kind === 'bytes') return source.bytes;
  try { return await fetchBytes(source.url); }
  finally { source.release(); }
}

/** plan-2810 A12: the identity a share package declares for the saved main document. */
function documentIdentityOf(base: AssetBase): { providerId?: string; sourceId?: string; assetId?: string } {
  if (base.kind === 'libraryDocument') return { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: base.libraryProjectId, assetId: base.documentId };
  if (base.kind === 'providerAsset' || base.kind === 'referencedAsset') return { providerId: base.providerId, sourceId: base.sourceId, assetId: base.assetId };
  if (base.kind === 'document') return { assetId: base.documentId };
  return {};
}

/** Bind the pure provider to the active document, regardless of its mode. */
export function viewerShareBytesDeps(viewer: RVViewer): ShareBytesDeps {
  return {
    document: () => {
      const view = resolveActiveDocumentView(viewer.modes.activeMode);
      if (!view) return null;
      const editor = getActiveAssetContext();
      const scene = getSceneStore();
      const base = editor?.doc.base ?? getOpenDocumentBase() ?? scene?.documentIdentity();
      // An unsaved scene can acquire its first identity through the normal
      // save action. A clean loose-file view still uses the original bytes.
      if (!base && !view.dirty && !view.busy) return null;
      let hasPlacements = false;
      // Read only the reference markers. Never export or clone the rendered tree.
      viewer.currentModelRoot?.traverse(node => {
        const ref = getAssetReference(node);
        if (ref && ref.embedded !== true) hasPlacements = true;
      });
      const getSavedBytes = () => {
        if (!base) throw new Error('Save the document before sharing it.');
        return savedDocumentShareBytes(base);
      };
      return {
        key: editor?.doc.id ?? scene?.document.id ?? JSON.stringify(base),
        ...(base ? { identity: documentIdentityOf(base) } : {}),
        name: view.name,
        dirty: view.dirty,
        busy: view.busy,
        hasPlacements,
        // Preserve the active capability's priority and metadata, but bind its
        // byte getter to committed storage. The legacy editor getter exports
        // the current authored tree, which is not a saved-state share source.
        share: view.actions.share ? { ...view.actions.share, getBytes: getSavedBytes } : undefined,
        getSavedBytes,
        save: () => view.actions.save(async (initial, title) => {
          const answer = await askSaveName({ documentKey: saveDocumentPromptKey(view.name), initial, title });
          return answer === SAVE_PROMPT_BUSY ? null : answer;
        }),
      };
    },
    loadedFile: () => {
      const bytes = viewer.lastLoadResult?.sourceGlb;
      return bytes ? { name: viewer.currentModelUrl?.split('/').pop()?.replace(/\.glb$/i, '') || 'Shared model', bytes } : null;
    },
  };
}
