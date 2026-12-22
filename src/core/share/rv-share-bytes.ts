// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ActiveDocumentSaveOutcome, ActiveDocumentShare } from '../editor/active-document-view';
import { parseGlbChunks } from '../persistence/rv-glb-chunks';

export const SHARE_PLACEMENTS_BLOCKED = "This model contains placed assets and can't be shared yet.";
export const SHARE_EMPTY_HINT = 'Drop a .glb to share it';

export interface ShareDocumentSource {
  /** Stable document identity, used to reject an asynchronous document switch. */
  key: string;
  name: string;
  dirty: boolean;
  busy: boolean;
  hasPlacements: boolean;
  /** plan-2810 A12: what the saved document IS (a library part keeps its library identity). */
  identity?: { providerId?: string; sourceId?: string; assetId?: string };
  /** Must return the saved base GLB, never an export of the current tree. */
  share?: ActiveDocumentShare;
  getSavedBytes(): Promise<ArrayBuffer>;
  save(): Promise<ActiveDocumentSaveOutcome>;
}

export interface ShareBytesDeps {
  document(): ShareDocumentSource | null;
  loadedFile(): { name: string; bytes: ArrayBuffer } | null;
}

export type PreparedShare =
  /** `package`: the saved main document has placements; the caller builds the share package (plan-2810). */
  | { status: 'ready'; name: string; bytes: ArrayBuffer; package?: true; identity?: ShareDocumentSource['identity'] }
  | { status: 'needs-save' }
  | { status: 'cancelled' }
  | { status: 'blocked'; message: string };

/** Inspect authored JSON only. Embedded references already carry their own bytes. */
export function shareGlbHasPlacements(bytes: ArrayBuffer | Uint8Array): boolean {
  const { json } = parseGlbChunks(bytes);
  const nodes = json.nodes as { extras?: { realvirtual?: Record<string, unknown> } }[] | undefined;
  return (nodes ?? []).some(node => Object.entries(node.extras?.realvirtual ?? {}).some(([key, value]) =>
    /^AssetReference(?:_\d+)?$/.test(key) && !!value && typeof value === 'object'
      && (value as { embedded?: boolean }).embedded !== true));
}

/** A share package container (plan-2810) — recognised by its generator marker, without loading its module. */
export function isShareBundleBytes(bytes: ArrayBuffer | Uint8Array): boolean {
  try {
    const asset = parseGlbChunks(bytes).json.asset as { generator?: unknown } | undefined;
    return asset?.generator === 'realvirtual-share-bundle';
  } catch { return false; }
}

/**
 * Pure orchestration: no stores, tree exports, uploads, or UI dependencies.
 * `allowPackage` (plan-2810 F20): ONLY the share dialog sets it, behind the gate
 * `share.placements`; every other caller (Multiuser) stays blocked by placements.
 */
export async function prepareShareBytes(
  deps: ShareBytesDeps,
  maxFileBytes: number,
  saveAndShare = false,
  opts: { allowPackage?: boolean } = {},
): Promise<PreparedShare> {
  const blocks = (has: boolean): boolean => has && !opts.allowPackage;
  let doc = deps.document();
  const key = doc?.key;
  if (blocks(!!doc?.hasPlacements)) return { status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED };
  if (doc?.busy) return { status: 'blocked', message: 'The document is busy. Try again in a moment.' };
  if (doc?.dirty) {
    if (!saveAndShare) return { status: 'needs-save' };
    const outcome = await doc.save();
    if (outcome.status === 'cancelled') return { status: 'cancelled' };
    if (outcome.status === 'blocked') return { status: 'blocked', message: outcome.reason };
    if (outcome.status === 'error') return { status: 'blocked', message: outcome.message };
    doc = deps.document();
    if (!doc || doc.key !== key) return { status: 'cancelled' };
    if (doc.dirty) return { status: 'needs-save' };
    if (blocks(doc.hasPlacements)) return { status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED };
  }

  const file = doc ? null : deps.loadedFile();
  if (!doc && !file) return { status: 'blocked', message: SHARE_EMPTY_HINT };
  const saved = doc
    ? await (doc.share ? doc.share.getBytes(undefined) : doc.getSavedBytes())
    : file!.bytes;
  if (doc) {
    const current = deps.document();
    if (!current || current.key !== key) return { status: 'cancelled' };
    if (blocks(current.hasPlacements)) return { status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED };
    if (current.dirty) return { status: 'needs-save' };
  }
  // A package is never re-shared as a file (F26: Multiuser refuses it at the sender too).
  if (isShareBundleBytes(saved)) return { status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED };
  const placed = shareGlbHasPlacements(saved);
  if (blocks(placed)) return { status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED };
  // Not stamped here: the share dialog stamps exactly once, right before it
  // encrypts (plan-2327 NFR memory). Its exact envelope check (F9) follows; this
  // is the early refusal before the form opens.
  if (saved.byteLength > maxFileBytes) {
    return { status: 'blocked', message: 'The file is larger than the upload limit.' };
  }
  return { status: 'ready', name: doc?.share?.suggestedName ?? doc?.name ?? file!.name, bytes: saved, ...(placed ? { package: true as const, ...(doc?.identity ? { identity: doc.identity } : {}) } : {}) };
}
