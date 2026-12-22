// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * _project-thumbnails.mjs — the pure parts of the project mode of
 * `generate-library-thumbnails.mjs`: which documents of a project get a
 * picture, the sidecar name a save would write, and the manifest update.
 *
 * No file system, no browser — the caller reads and writes. The sidecar lives
 * at the project root (`.thumbnails/<encodeThumbnailId(id)>.<hash8>.<ext>`,
 * the same name `thumbnailSidecarPath` gives a document save) and the row's
 * `thumbnail` points at it. Only `thumbnail` fields change in `project.json`;
 * every other field, the key order, indent, line endings and final newline
 * stay byte-for-byte (documents-projects rule 5: unknown fields survive).
 */

import { encodeThumbnailId } from './build-local-library-catalog.mjs';

const THUMBNAILS = '.thumbnails';
const HASHED_TAIL = /^[0-9a-f]{8}\.(webp|png)$/;

export function projectDocumentUrl(base, projectId, docId, projectUrl) {
  const source = projectUrl ? { projectUrl } : { project: projectId };
  const query = new URLSearchParams({ consent: 'decline', hmi: '0', fresh: '1', ...source, doc: docId });
  return `${base}/?${query}`;
}

/** True when `pointer` names a file directly inside the project's `.thumbnails/`. */
function isSidecarPointer(pointer) {
  if (typeof pointer !== 'string') return false;
  const p = pointer.replace(/^\.\//, '');
  if (p.includes('\\') || p.includes('\0')) return false;
  const segs = p.split('/');
  return segs.length === 2 && segs[0] === THUMBNAILS && segs[1] !== '' && segs[1] !== '.' && segs[1] !== '..';
}

/**
 * The documents to render. Default: every non-devOnly row without a valid
 * picture (no pointer, a pointer outside `.thumbnails/`, or a missing file).
 * With `only`: exactly those ids, even when they already have a picture.
 *
 * @param {{documents?: Array<Record<string, unknown>>}} manifest
 * @param {{fileExists: (rel: string) => boolean, only?: string[] | null}} opts
 * @returns {{targets: Array<{id: string, name: string, path: string, previous: string | null}>, unknown: string[]}}
 */
export function selectThumbnailTargets(manifest, { fileExists, only = null } = {}) {
  const rows = (Array.isArray(manifest?.documents) ? manifest.documents : [])
    .filter((d) => d && typeof d.id === 'string' && d.id !== '' && typeof d.path === 'string' && d.devOnly !== true);
  const toTarget = (d) => ({
    id: d.id,
    name: typeof d.name === 'string' ? d.name : d.id,
    path: d.path,
    previous: typeof d.thumbnail === 'string' ? d.thumbnail : null,
  });
  if (only && only.length > 0) {
    const byId = new Map(rows.map((d) => [d.id, d]));
    return {
      targets: only.filter((id) => byId.has(id)).map((id) => toTarget(byId.get(id))),
      unknown: only.filter((id) => !byId.has(id)),
    };
  }
  const missing = rows.filter((d) => !(isSidecarPointer(d.thumbnail) && fileExists(d.thumbnail.replace(/^\.\//, ''))));
  return { targets: missing.map(toTarget), unknown: [] };
}

/** The pointer a document save writes for `id` at the project root (`thumbnailSidecarPath(id, hash8, ext)`). */
export function projectThumbnailPointer(id, hash8, ext) {
  return `${THUMBNAILS}/${encodeThumbnailId(id)}.${hash8}.${ext}`;
}

/**
 * `project.json` text with `documents[i].thumbnail` set for every id in
 * `pointers`. Throws when the text is not the canonical 2-space JSON the app
 * writes (the rewrite would reformat it) or when an id has no row.
 *
 * @param {string} text
 * @param {Record<string, string>} pointers
 */
export function withThumbnailPointers(text, pointers) {
  const crlf = text.includes('\r\n');
  const eol = crlf ? '\r\n' : '\n';
  const finalNewline = text.endsWith('\n');
  const render = (obj) => {
    let s = JSON.stringify(obj, null, 2);
    if (crlf) s = s.replace(/\n/g, '\r\n');
    return finalNewline ? s + eol : s;
  };
  const manifest = JSON.parse(text);
  if (render(manifest) !== text) {
    throw new Error('project.json is not in the canonical format (2-space JSON); refusing to rewrite it.');
  }
  const rows = Array.isArray(manifest.documents) ? manifest.documents : [];
  for (const [id, pointer] of Object.entries(pointers)) {
    const row = rows.find((d) => d && d.id === id);
    if (!row) throw new Error(`No document row "${id}" in project.json.`);
    row.thumbnail = pointer;
  }
  return render(manifest);
}

/**
 * File names in `.thumbnails/` that a new picture of `id` replaces: the
 * hash-less legacy `<id>.png` and every other hashed picture of the same id.
 * Never another id's file, never the new one.
 *
 * @param {string} id
 * @param {string} nextPointer
 * @param {string[]} names
 */
export function staleThumbnailSidecars(id, nextPointer, names) {
  const prefix = `${encodeThumbnailId(id)}.`;
  const next = nextPointer.split('/').pop();
  return names.filter((name) => name !== next && name.startsWith(prefix)
    && (name === `${prefix}png` || HASHED_TAIL.test(name.slice(prefix.length))));
}
