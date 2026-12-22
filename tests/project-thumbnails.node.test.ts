// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Project mode of `generate-library-thumbnails.mjs` — the pure parts in
 * `scripts/_project-thumbnails.mjs`:
 *
 *  - which documents of a project get a picture (missing-only by default,
 *    `--only` forces named ids, devOnly never);
 *  - the sidecar name is the one a save writes (`thumbnailSidecarPath`);
 *  - the manifest gains only `thumbnail` fields — every other byte, the key
 *    order, the line endings and the final newline stay as they were;
 *  - the predecessors of a re-rendered id are named for deletion, nothing else.
 */

import { describe, it, expect } from 'vitest';
import { thumbnailSidecarPath } from '../src/core/library/library-types';
import {
  projectDocumentUrl,
  selectThumbnailTargets,
  projectThumbnailPointer,
  withThumbnailPointers,
  staleThumbnailSidecars,
} from '../scripts/_project-thumbnails.mjs';

const manifest = {
  schemaVersion: 2,
  id: 'prj_x',
  documents: [
    { id: 'doc_a', path: 'A.glb', name: 'A', sha256: 'aa' },
    { id: 'doc_b', path: 'lib/B.glb', name: 'B', thumbnail: '.thumbnails/doc_b.12345678.webp' },
    { id: 'doc_c', path: 'C.glb', name: 'C', thumbnail: '.thumbnails/doc_c.deadbeef.webp' },
    { id: 'doc_dev', path: 'dev.glb', name: 'Dev', devOnly: true },
  ],
};
const existing = new Set(['.thumbnails/doc_b.12345678.webp']);
const fileExists = (rel: string) => existing.has(rel);

describe('projectDocumentUrl', () => {
  const base = 'http://127.0.0.1:8746';
  const prefix = base + '/?consent=decline&hmi=0&fresh=1&';

  it('uses the demo project id by default', () => {
    expect(projectDocumentUrl(base, manifest.id, 'doc_a')).toBe(prefix + 'project=prj_x&doc=doc_a');
  });

  it('replaces project with the encoded project URL and keeps doc separate', () => {
    expect(projectDocumentUrl(base, manifest.id, 'a&b', 'http://127.0.0.1:8817/'))
      .toBe(prefix + 'projectUrl=http%3A%2F%2F127.0.0.1%3A8817%2F&doc=a%26b');
  });
});

describe('selectThumbnailTargets', () => {
  it('missing-only: no pointer, or a pointer at a missing file; never devOnly', () => {
    const { targets, unknown } = selectThumbnailTargets(manifest, { fileExists });
    expect(targets.map((t: { id: string }) => t.id)).toEqual(['doc_a', 'doc_c']);
    expect(targets[1]).toMatchObject({ id: 'doc_c', path: 'C.glb', previous: '.thumbnails/doc_c.deadbeef.webp' });
    expect(unknown).toEqual([]);
  });

  it('--only renders the named ids even when they have a valid picture, and reports unknown ids', () => {
    const { targets, unknown } = selectThumbnailTargets(manifest, { fileExists, only: ['doc_b', 'doc_nope', 'doc_dev'] });
    expect(targets.map((t: { id: string }) => t.id)).toEqual(['doc_b']);
    expect(unknown).toEqual(['doc_nope', 'doc_dev']);
  });

  it('a pointer outside .thumbnails or with .. is not a valid picture', () => {
    const m = { documents: [{ id: 'doc_z', path: 'Z.glb', thumbnail: '../x.webp' }] };
    expect(selectThumbnailTargets(m, { fileExists: () => true }).targets.map((t: { id: string }) => t.id)).toEqual(['doc_z']);
  });
});

describe('projectThumbnailPointer', () => {
  it('is the sidecar path a save writes, at the project root', () => {
    for (const id of ['doc_a', 'doc_untitled_gnqvqp', 'doc with space/ä']) {
      expect(projectThumbnailPointer(id, '0aa85fab', 'webp')).toBe(thumbnailSidecarPath(id, '0aa85fab', 'webp'));
    }
  });
});

describe('withThumbnailPointers', () => {
  const crlf = JSON.stringify(manifest, null, 2).replace(/\n/g, '\r\n') + '\r\n';

  it('adds only the thumbnail fields and keeps CRLF, indent, key order and final newline', () => {
    const out = withThumbnailPointers(crlf, { doc_a: '.thumbnails/doc_a.11111111.webp' });
    expect(out.endsWith('\r\n')).toBe(true);
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    const parsed = JSON.parse(out);
    expect(parsed.documents[0]).toEqual({ ...manifest.documents[0], thumbnail: '.thumbnails/doc_a.11111111.webp' });
    expect(Object.keys(parsed.documents[0])).toEqual(['id', 'path', 'name', 'sha256', 'thumbnail']);
    expect(parsed.documents.slice(1)).toEqual(manifest.documents.slice(1));
    // Exactly one added line per pointer, nothing else changed.
    const before = crlf.split('\r\n');
    const after = out.split('\r\n');
    expect(after.length).toBe(before.length + 1);
  });

  it('replaces an existing pointer in place', () => {
    const out = withThumbnailPointers(crlf, { doc_c: '.thumbnails/doc_c.22222222.webp' });
    expect(Object.keys(JSON.parse(out).documents[2])).toEqual(['id', 'path', 'name', 'thumbnail']);
    expect(out.split('\r\n').length).toBe(crlf.split('\r\n').length);
  });

  it('keeps LF and a missing final newline', () => {
    const lf = JSON.stringify(manifest, null, 2);
    const out = withThumbnailPointers(lf, { doc_a: '.thumbnails/doc_a.11111111.webp' });
    expect(out.includes('\r')).toBe(false);
    expect(out.endsWith('}')).toBe(true);
  });

  it('refuses a manifest whose format would not survive the rewrite', () => {
    const odd = JSON.stringify(manifest, null, 4);
    expect(() => withThumbnailPointers(odd, { doc_a: '.thumbnails/doc_a.11111111.webp' })).toThrow(/format/);
  });

  it('refuses an unknown document id', () => {
    expect(() => withThumbnailPointers(crlf, { doc_nope: '.thumbnails/x.11111111.webp' })).toThrow(/doc_nope/);
  });
});

describe('staleThumbnailSidecars', () => {
  it('names the previous pointer, the legacy png and older hashed pictures of the same id only', () => {
    const names = [
      'doc_a.11111111.webp', 'doc_a.22222222.webp', 'doc_a.png', 'doc_ab.33333333.webp', 'doc_a.notahash.webp',
    ];
    expect(staleThumbnailSidecars('doc_a', '.thumbnails/doc_a.11111111.webp', names).sort())
      .toEqual(['doc_a.22222222.webp', 'doc_a.png']);
  });
});
