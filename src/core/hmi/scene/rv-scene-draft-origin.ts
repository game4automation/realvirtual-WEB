// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// The same draft slots drive OPFS routing and origin checks. Keep GLB I/O type-only here.
import { getLocalStorage, readLocalStorage, removeLocalStorage } from '../../rv-safe-storage';
import { isSessionOnly } from '../../rv-session-policy';
import { byteOriginOf, carryDraftOrigin, draftSource, markRemoteDraft, type ByteOrigin } from '../../engine/rv-script-trust';
import { fetchServedBytes } from '../../persistence/rv-served-bytes';
import { projectAssetRelPath } from '../../project/rv-project-asset-source';
import { getProjectStore } from '../../project/project-store';
import { revisionOfBytes } from '../../project/rv-scene-record';
import { sceneGlbRevision } from '../../storage/rv-scene-glb-store';
import type { SceneGlbBody, SceneGlbWrite } from './rv-scene-glb-io';

export const DRAFT_SLOT_PREFIX = 'draft/';

/** Is this slot the autosaved copy of unsaved edits, rather than a document? */
export function isDraftSlot(sceneId: string): boolean {
  return typeof sceneId === 'string' && sceneId.startsWith(DRAFT_SLOT_PREFIX);
}

// The active viewer owns this write context. An unadopted or superseded
// document cannot stamp the next autosave, even if its id was reused.
export let opened: { origin: ByteOrigin; current: () => boolean } | undefined;

export function bindDraftSource(origin: ByteOrigin, current: () => boolean): void {
  opened = draftSource(origin) ? { origin, current } : undefined;
}

export async function originKey(slot: string): Promise<string> {
  return 'rv-scenes/origin/' + await revisionOfBytes(new TextEncoder().encode(slot));
}

function builtinUrl(identity: string): string | null {
  try {
    const url = new URL(identity, typeof location === 'undefined' ? undefined : location.href);
    url.hash = '';
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}

async function draftStamp(slot: string, revision: string, baseSha: string | undefined, origin: ByteOrigin): Promise<string | null> {
  const source = draftSource(origin);
  if (!source || !baseSha || baseSha !== source.digest) return null;
  let url = source.url;
  if (source.documentId) {
    if (slot !== DRAFT_SLOT_PREFIX + source.documentId) return null;
  } else {
    const prefix = DRAFT_SLOT_PREFIX + 'builtin:';
    if (!slot.startsWith(prefix)) return null;
    const canonical = builtinUrl(decodeURIComponent(slot.slice(prefix.length)));
    // A publish can add a revision to the request. The base digest still
    // has to match on every resume, even after the revision hint expires.
    if (!canonical || (url !== canonical && url.replace(/[?&]v=[^&]+$/, '') !== canonical)) return null;
    url = canonical;
  }
  return revisionOfBytes(new TextEncoder().encode(JSON.stringify([slot, revision, baseSha, url])));
}

export async function stampDraft(write: SceneGlbWrite, revision: string, context: typeof opened): Promise<void> {
  const slot = write.sceneId;
  if (!isDraftSlot(slot) || slot.startsWith('draft/~') || isSessionOnly()) return;
  try {
    const stamp = context && await draftStamp(slot, revision, write.baseSha, context.origin);
    const key = await originKey(slot);
    if (sceneGlbRevision(slot) !== revision) return;
    if (stamp && context?.current()) getLocalStorage()?.setItem(key, stamp);
    else removeLocalStorage(key);
  } catch { /* storage unavailable: no automatic code permission */ }
}

export async function resumeBodyOrigin(
  slot: string, body: SceneGlbBody, bytes: ArrayBuffer, documentId: string | undefined,
  identity: string | undefined, markLocal: (bytes: ArrayBuffer) => ArrayBuffer,
): Promise<void> {
  if (documentId) {
    markLocal(bytes);
    if (getProjectStore().getBackend()?.kind === 'bundled') markRemoteDraft(bytes);
  }
  if (!identity || !body.baseSha || body.target !== 'opfs' || !isDraftSlot(slot)) return;
  const stamp = readLocalStorage(await originKey(slot));
  if (!stamp || body.revision !== await revisionOfBytes(body.glb)) return;
  // Re-read through the same authentication boundary. A stored fingerprint
  // cannot replace the key check or bless an unrelated body with the same id.
  const path = projectAssetRelPath(identity);
  let source: ByteOrigin;
  if (path !== null) {
    const backend = getProjectStore().getBackend();
    if (backend?.kind !== 'bundled' || slot !== DRAFT_SLOT_PREFIX + documentId) return;
    const record = await backend.readDocument(path);
    if (!record || record.meta.id !== documentId) return;
    source = byteOriginOf(record.bytes.buffer);
  } else {
    const url = builtinUrl(identity);
    if (!url || slot !== 'draft/builtin:' + encodeURIComponent(identity)) return;
    source = byteOriginOf(await fetchServedBytes(url, { cache: 'no-cache' }));
  }
  if (stamp === await draftStamp(slot, body.revision, body.baseSha, source)) await carryDraftOrigin(bytes, source);
}
