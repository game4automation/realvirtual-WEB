// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { emptyDocumentBytes, isEmptyDocument } from '../src/core/project/rv-document-empty';
import { EMPTY_DOCUMENT_MAX_BYTES } from '../src/core/project/rv-document-empty-limit';
import { buildEmptyGlbBlob } from '../src/core/hmi/scene/empty-glb';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';

async function glb(nodes: unknown[]): Promise<Uint8Array> {
  const chunks = parseGlbChunks(await buildEmptyGlbBlob().arrayBuffer());
  return rebuildGlbWithJson(chunks, { ...chunks.json, nodes });
}

describe('document emptiness from GLB JSON', () => {
  it('accepts the empty GLB and signals-only nodes', async () => {
    expect(emptyDocumentBytes(await buildEmptyGlbBlob().arrayBuffer())).toBe(true);
    expect(emptyDocumentBytes(await glb([
      { extras: { realvirtual: { Signal: { Value: false } } } },
    ]))).toBe(true);
  });

  it('rejects one mesh node, including mesh index zero', async () => {
    expect(emptyDocumentBytes(await glb([{ mesh: 0 }]))).toBe(false);
  });

  it.each([
    { assetId: 'doc_part' }, { path: 'legacy.glb' }, { assetId: 'doc_part', enabled: false },
  ])('rejects an asset reference %j', async (reference) => {
    expect(emptyDocumentBytes(await glb([{ extras: { realvirtual: { AssetReference: reference } } }]))).toBe(false);
  });

  it('ignores an unresolvable reference just like getAssetReference', async () => {
    expect(emptyDocumentBytes(await glb([{ extras: { realvirtual: { AssetReference: {} } } }]))).toBe(true);
  });

  it('rejects garbage, non-GLB input and malformed nodes', async () => {
    expect(emptyDocumentBytes(new Uint8Array([1, 2, 3]))).toBe(false);
    expect(emptyDocumentBytes(new TextEncoder().encode('{"asset":{"version":"2.0"}}'))).toBe(false);
    expect(emptyDocumentBytes(await glb([null]))).toBe(false);
  });

  it('never reads a large row, including its draft', async () => {
    const readBytes = vi.fn(async () => new ArrayBuffer(0));
    const hasDraft = vi.fn(() => false);
    expect(await isEmptyDocument({ sizeBytes: EMPTY_DOCUMENT_MAX_BYTES + 1, readBytes, hasDraft })).toBe(false);
    expect(readBytes).not.toHaveBeenCalled();
    expect(hasDraft).not.toHaveBeenCalled();
  });

  it('reads small and unknown sizes, but skips any document with a draft', async () => {
    const readBytes = vi.fn(async () => buildEmptyGlbBlob().arrayBuffer());
    expect(await isEmptyDocument({ readBytes, hasDraft: () => false })).toBe(true);
    expect(await isEmptyDocument({ sizeBytes: 112, readBytes, hasDraft: () => false })).toBe(true);
    readBytes.mockClear();
    expect(await isEmptyDocument({ readBytes, hasDraft: () => true })).toBe(false);
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('does not guess towards the editor when any read fails', async () => {
    const readBytes = vi.fn(async () => { throw new Error('unreadable'); });
    expect(await isEmptyDocument({ readBytes, hasDraft: () => false })).toBe(false);
    expect(await isEmptyDocument({ readBytes: async () => null, hasDraft: () => false })).toBe(false);
    expect(await isEmptyDocument({ readBytes, hasDraft: () => { throw new Error('storage blocked'); } })).toBe(false);
  });
});
