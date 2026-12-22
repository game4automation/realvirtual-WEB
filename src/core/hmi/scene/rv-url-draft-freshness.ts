// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-url-draft-freshness - a draft of a plain-URL built-in never shadows a
 * newer file of that URL.
 *
 * ## The gap this closes
 *
 * plan-546 stamps the draft of a DOCUMENT (`draft/<documentId>`) with the file
 * revision it was baked from and sets it aside when the file moved on. A
 * built-in addressed by a plain URL (`?model=/models/x.glb`, which every
 * runtime mode - HMI included - opens through `SceneStore.openModelUrl`) has
 * no document row, so its autosave lives in the base-keyed slot
 * `draft/builtin:<encoded url>`, and that slot had no stamp and no check:
 * `_resolveLoad` resumed it before the file whatever the file held by then.
 *
 * ## The rule (same shape as plan-546, same conservatism)
 *
 *  - the autosave stamps `baseSha` = sha-256 of the FILE bytes it was baked on;
 *  - an open compares the stamp with the file as the server serves it now and,
 *    when they differ, MOVES the draft (never deletes it) to
 *    `draft/~stale/<baseKey>/<sha12>`, loads the file, and says so in the
 *    Problems panel;
 *  - a draft with no stamp (written before this rule) is stale only when the
 *    server's `Last-Modified` is later than the draft's own write time;
 *  - everything that cannot be proven - the file does not answer, no usable
 *    header, a draft that cannot be moved - resumes the draft as before. A
 *    hidden draft is lost work; a resumed old draft is the status quo.
 *
 * A DOCUMENT keeps its own check in `scene-store.ts` (`_decideDocumentDraft`);
 * this module is only reached for a workspace with no `documentId`.
 */

import { reportProblem } from '../problems-store';
import { baseKeyOf, baseLabelOf, type SceneBase } from './rv-scene-types';
import { projectAssetRelPath } from '../../project/rv-project-asset-source';
import { revisionOfBytes } from '../../project/rv-scene-record';

/**
 * Is a draft with this pointer older than the file `revision`?
 *
 * Stamped (`baseSha`): a plain comparison. Legacy (no stamp): stale only when
 * the row knows the file's `mtimeMs` and the draft was written before it;
 * anything unparsable resumes (AC 3).
 *
 * Moved here from `SceneStore` (plan-546 `_isDraftStale`) unchanged, with the
 * row's `mtimeMs` passed in: one module now holds both freshness rules, and the
 * store keeps its size. The plain-URL rule below is the same comparison with the
 * server's `Last-Modified` standing in for the row's `mtimeMs`.
 */
export function isDocumentDraftStale(
  body: { baseSha?: string; updatedAt?: string },
  mtimeMs: number | undefined,
  revision: string,
): boolean {
  if (body.baseSha) return body.baseSha.toLowerCase() !== revision.toLowerCase();
  const written = Date.parse(body.updatedAt ?? '');
  return typeof mtimeMs === 'number'
    && Number.isFinite(mtimeMs)
    && Number.isFinite(written)
    && written < mtimeMs;
}

/** A fetchable file URL - not a blob/data URL, which is bytes without an identity. */
function isFileUrl(url: string): boolean {
  return !/^(blob|data):/i.test(url) && projectAssetRelPath(url) === null;
}

/** What the server serves for `url` right now, or null when it does not answer. */
async function probeFile(url: string): Promise<{ revision: string; modifiedMs: number | null } | null> {
  try {
    // `no-cache`: revalidate. The question is "what is the file NOW"; a stale
    // HTTP-cache entry would answer it with the very copy the draft was made on.
    const response = await fetch(url, { cache: 'no-cache' });
    if (!response.ok) return null;
    const modified = Date.parse(response.headers.get('Last-Modified') ?? '');
    return {
      revision: await revisionOfBytes(await response.arrayBuffer()),
      modifiedMs: Number.isFinite(modified) ? modified : null,
    };
  } catch {
    return null;
  }
}

/**
 * The revision of the FILE each workspace was opened on, per workspace.
 *
 * Keyed by the workspace shell object, which every open replaces, so one
 * model's revision can never reach another model opened later in the same
 * store; the base key is stored with it and compared on read as a second fence.
 *
 * It is learned where the store already holds the file's own bytes or a probe of
 * them, never by an extra download:
 *  - `_ensureBaseBytes` fetched the file from its URL ({@link noteFileBytes}) -
 *    the asset editor's bind always passes there (`handover.bakeBytes()`);
 *  - the open resumed a draft after {@link setAsideStaleUrlDraft} had probed
 *    the current file - the draft was accepted against exactly that file.
 *
 * Why not "the bake source's key or buffer": the editor hand-over installs the
 * AUTHORED tree as the bake source under the file's own key
 * (`adoptProjectedBaseBytes`), so a stamp derived from the bake source hashed
 * derived bytes and a reload set the user's edit aside. What a session was
 * opened on does not change when different bytes are baked later.
 */
const openedOn = new WeakMap<object, { baseKey: string; revision: string }>();

function noteFileRevision(workspace: object | null, base: SceneBase, revision: string): void {
  if (workspace) openedOn.set(workspace, { baseKey: baseKeyOf(base), revision });
}

/** The store fetched the file's own bytes for this workspace: remember their revision. */
export async function noteFileBytes(workspace: object | null, base: SceneBase, bytes: ArrayBuffer, current: () => boolean = () => true): Promise<void> {
  try {
    const revision = await revisionOfBytes(bytes);
    if (current()) noteFileRevision(workspace, base, revision);
  } catch {
    // No hash, no stamp: the draft is then judged by the Last-Modified rule.
  }
}

/**
 * The `baseSha` an autosave of a plain-URL built-in carries, or undefined.
 *
 * The revision remembered for this workspace; failing that the stamp the draft
 * pointer already carries (checked against the file when it resumed); failing
 * that NO stamp - an unstamped draft falls back to the conservative
 * `Last-Modified` rule, while a wrong stamp would hide the user's edit.
 */
export async function urlDraftBaseSha(
  workspace: object | null,
  base: SceneBase | undefined,
  slot: string,
): Promise<string | undefined> {
  if (base?.kind !== 'builtin' || !isFileUrl(base.url)) return undefined;
  if (!slot.startsWith('draft/builtin:')) return undefined;
  const known = workspace ? openedOn.get(workspace) : undefined;
  if (known && known.baseKey === baseKeyOf(base)) return known.revision;
  return (await import('./rv-scene-glb-io')).sceneGlbBodyPointer(slot)?.baseSha;
}

/**
 * Is the draft in `slot` older than the file of `base`? When so, set it aside
 * and report it. Returns true when the draft was moved (the caller loads the
 * file), false when it resumes.
 */
export async function setAsideStaleUrlDraft(
  slot: string,
  draftSlot: string,
  body: { revision: string; baseSha?: string; updatedAt?: string },
  base: SceneBase,
  documentId: string | undefined,
  transient: boolean,
  workspace: object | null,
  current: () => boolean = () => true,
): Promise<boolean> {
  if (transient || documentId || slot !== draftSlot) return false;
  // Only the autosave of a plain-URL built-in (`draft/builtin:<url>`) is checked, the same slots
  // `urlDraftBaseSha` stamps. The draft of a workspace saved in place shares the base URL but is the
  // user's work in its own right: setting it aside would also skip its saved body in `_resolveLoad`.
  if (!slot.startsWith('draft/builtin:')) return false;
  if (base.kind !== 'builtin' || !isFileUrl(base.url)) return false;

  const file = await probeFile(base.url);
  if (!file || !current()) return false;
  if (!isDocumentDraftStale(body, file.modifiedMs ?? undefined, file.revision)) {
    // Accepted against exactly this file: the autosaves of this session are based on it.
    noteFileRevision(workspace, base, file.revision);
    return false;
  }

  const baseKey = baseKeyOf(base);
  let aside: string;
  try {
    const io = await import('./rv-scene-glb-io');
    if (!current()) return false;
    aside = io.setAsideSlotFor(baseKey, body.revision);
    const moved = io.moveSceneGlbBody(slot, aside, body.revision, { movedAt: new Date().toISOString() });
    if (moved !== 'moved' && moved !== 'same') return false;
  } catch {
    // A draft that cannot be kept must not be hidden.
    return false;
  }
  if (!current()) return false;
  reportProblem({
    id: `stale-draft-set-aside:${baseKey}`,
    severity: 'warning',
    code: 'stale-draft-set-aside',
    title: 'Unsaved editor changes were set aside',
    detail: `"${baseLabelOf(base)}" changed after these editor changes were autosaved in this browser, `
      + `so the current file was loaded instead. The changes are kept in this browser under "${aside}" `
      + 'and were not deleted.',
  });
  return true;
}
