// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { sceneExtrasOfGltfJson, reconcileSceneExtrasCache } from '../src/core/project/rv-project-documents';
import { foldProjectScanCache, repointToManifestRows, sameDocuments } from '../src/core/project/rv-project-document-cache';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import type { TieredDocumentEntry } from '../src/core/project/rv-project-tiers';
const showcase = { Category: 'robotics' as const, Order: 100, Featured: false, TryThis: ['Move robot'] };
describe('Showcase row cache', () => {
  it('reads the default scene and keeps DocumentInfo independent', async () => {
    const result = await sceneExtrasOfGltfJson({ scene: 1, scenes: [{}, { extras: { realvirtual: { Showcase: showcase, DocumentInfo: { v: 1, summary: 'Summary' } } } }] });
    expect(result.showcase).toEqual(showcase);
    expect(result.documentInfo?.summary).toBe('Summary');
  });
  it('rescans generation 2 even when file stats match', async () => {
    const result = await reconcileSceneExtrasCache([{ id: 'a', name: 'A', path: 'a.glb', sizeBytes: 10, mtimeMs: 20, extrasScan: 2 } as RvDocumentEntry], {
      stats: [{ path: 'a.glb', size: 10, mtime: 20 }],
      readExtras: async () => ({ classification: null, documentInfo: null, showcase }),
    });
    expect(result.read).toEqual(['a.glb']);
    expect(result.documents[0]?.showcase).toEqual(showcase);
    expect(result.documents[0]?.extrasScan).toBe(3);
  });
  it('carries replacement and removal through manifest folds and snapshots', () => {
    const row = { id: 'a', name: 'A', path: 'a.glb', sizeBytes: 10, mtimeMs: 20, showcase } as RvDocumentEntry;
    const project = { id: 'p', documents: [row] } as RvProject;
    for (const value of [undefined, { ...showcase, Order: 2 }]) {
      const scanned: RvDocumentEntry = { ...row, showcase: value, extrasScan: 3 };
      expect(foldProjectScanCache(project, [scanned]).documents?.[0]?.showcase).toEqual(value);
      expect(repointToManifestRows([scanned], project)[0]?.showcase).toEqual(value);
      expect(sameDocuments([row as TieredDocumentEntry], [scanned as TieredDocumentEntry])).toBe(false);
    }
  });
});

it('persists scan results through a manifest roundtrip and reopen, including removal', async () => {
  for (const value of [showcase, null]) {
    const info = { v: 1 as const, summary: 'Keep', description: 'Keep description' };
    const row = { id: 'a', name: 'A', path: 'a.glb', sizeBytes: 10, mtimeMs: 20, extrasScan: 2, showcase, documentInfo: info } as RvDocumentEntry;
    const seams = { stats: [{ path: row.path, size: 10, mtime: 20 }],
      readExtras: async () => ({ classification: null, documentInfo: info, showcase: value }) };
    const scan = await reconcileSceneExtrasCache([row], seams);
    const written = JSON.parse(JSON.stringify(foldProjectScanCache({ id: 'p', documents: [row] } as RvProject, scan.documents)));
    const readExtras = () => { throw new Error('Unchanged file must use generation 3 cache'); };
    const reopened = await reconcileSceneExtrasCache(written.documents, { ...seams, readExtras });
    expect(reopened.documents[0]?.showcase ?? null).toEqual(value);
    expect(reopened.documents[0]?.documentInfo).toEqual(info);
  }
});
