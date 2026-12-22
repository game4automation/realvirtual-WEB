// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-blob-references — the ONE answer to "may this OPFS blob go?" (plan-2625).
 *
 * ## One blob, three indices
 *
 * `rv-blobs/<sha256>` is content-addressed and shared. Three localStorage
 * indices name blobs in it, and a blob is garbage only when NONE of them does:
 *
 * | Index | Key | Value | Writer |
 * |---|---|---|---|
 * | scene pointers (drafts, set-aside drafts, plan-2492 base slots) | `rv-scene-glb/<slot>` | `{ sha, … }` | `rv-scene-glb-store` |
 * | retired pointers (plan-716 migration, downgrade path) | `rv-scenes-retired/glb/<id>` | `{ sha, … }` | `rv-workspace-migration` |
 * | path index of every browser project | `rv-project/browser/<id>/blobs` | `{ relPath: sha }` | `browser-backend` |
 *
 * Before plan-2625 each delete site asked only its own index: dropping a draft
 * whose bytes equal the saved document file deleted the FILE, and deleting a
 * document in one browser project deleted bytes a draft or another project
 * still named. A delete of a blob therefore goes through
 * {@link deleteBlobIfUnreferenced} and nowhere else. A fourth index added later
 * belongs in {@link isBlobReferenced}, or the same loss comes back.
 *
 * ## Conservative by construction
 *
 * Keeping an orphan costs space; deleting a live body costs a user's work. So
 * anything this scan cannot read with certainty counts as a reference: no
 * storage, a key snapshot whose length disagrees with `storage.length`, a
 * `getItem` that throws, invalid JSON, or a value of an unexpected shape. That
 * is why this reads strictly instead of through `readSceneGlbPointer`, which
 * turns every one of those into "no pointer".
 *
 * ## Not covered here
 *
 * Coordination between TABS (one tab checks "unreferenced" while another
 * publishes a new reference to the same bytes) is plan-2627. Within a tab the
 * callers run strictly one after another, which this check makes safe.
 *
 * Dependency direction: storage layer only. The key prefixes are literals
 * because their owners (`rv-scene-glb-store`, `core/project`) sit above this
 * module; `tests/opfs-blob-shared-reference.test.ts` (T6) binds the literals to
 * the owners' key builders.
 */

import { getLocalStorage } from '../rv-safe-storage';
import { deleteBlob } from './rv-opfs-blobs';

/** `LS_KEY_SCENE_GLB_PREFIX` of `rv-scene-glb-store`. */
const SCENE_POINTER_PREFIX = 'rv-scene-glb/';
/** `retiredGlbKey('')` of `rv-workspace-migration`. */
const RETIRED_POINTER_PREFIX = 'rv-scenes-retired/glb/';
/** `browserBlobIndexKey(id)` of `browser-backend` = prefix + id + suffix. */
const BROWSER_PROJECT_PREFIX = 'rv-project/browser/';
const BROWSER_BLOB_INDEX_SUFFIX = '/blobs';

/** Thrown inside the scan for anything it cannot read with certainty. */
class Unreadable extends Error {}

/**
 * The blob key a stored value resolves to — the same `trim().toLowerCase()`
 * the blob store applies (`normaliseKey` in `rv-opfs-blobs`), so a reference
 * written as `" ABC… "` still protects the blob `abc…` that `getBlob` reads.
 */
function blobKeyOf(value: string): string {
  return value.trim().toLowerCase();
}

/** A pointer value names `sha`? Throws {@link Unreadable} for an unexpected shape. */
function pointerNames(raw: string, sha: string): boolean {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Unreadable();
  const value = (parsed as { sha?: unknown }).sha;
  if (typeof value !== 'string' || blobKeyOf(value) === '') throw new Unreadable();
  return blobKeyOf(value) === sha;
}

/** A path index (`relPath -> sha`) names `sha`? Throws {@link Unreadable} for an unexpected shape. */
function indexNames(raw: string, sha: string): boolean {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Unreadable();
  let hit = false;
  for (const value of Object.values(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new Unreadable();
    if (blobKeyOf(value) === sha) hit = true;
  }
  return hit;
}

function isBrowserBlobIndexKey(key: string): boolean {
  return key.startsWith(BROWSER_PROJECT_PREFIX)
    && key.endsWith(BROWSER_BLOB_INDEX_SUFFIX)
    && key.length > BROWSER_PROJECT_PREFIX.length + BROWSER_BLOB_INDEX_SUFFIX.length;
}

/**
 * Does any scene pointer, retired pointer or browser-project path index still
 * name `sha`? Call it AFTER the caller's own reference is gone, so any hit is
 * somebody else's. Never throws; anything uncertain answers `true`.
 */
export function isBlobReferenced(sha: string): boolean {
  const want = blobKeyOf(sha ?? '');
  if (!want) return true;
  try {
    const storage = getLocalStorage();
    if (!storage) return true;
    const length = storage.length;
    const keys: string[] = [];
    for (let i = 0; i < length; i++) {
      const key = storage.key(i);
      if (key !== null) keys.push(key);
    }
    // A failed or shifting snapshot must not make a live blob look unreferenced.
    if (keys.length !== length || storage.length !== length) return true;
    for (const key of keys) {
      const pointer = key.startsWith(SCENE_POINTER_PREFIX) || key.startsWith(RETIRED_POINTER_PREFIX);
      const index = !pointer && isBrowserBlobIndexKey(key);
      if (!pointer && !index) continue;
      const raw = storage.getItem(key);
      // Listed a moment ago and gone now: something is writing. Not certain.
      if (raw === null) return true;
      if (pointer ? pointerNames(raw, want) : indexNames(raw, want)) return true;
    }
  } catch {
    // Throwing getItem, invalid JSON, unexpected shape: cannot prove "unreferenced".
    return true;
  }
  return false;
}

/**
 * Delete the blob `sha` unless {@link isBlobReferenced} says something still
 * names it. Never throws: a failed delete leaves an orphan, which is only space.
 */
export async function deleteBlobIfUnreferenced(sha: string): Promise<void> {
  try {
    if (isBlobReferenced(sha)) return;
    await deleteBlob(sha);
  } catch {
    /* an orphan blob is wasted space, never a lost document */
  }
}
