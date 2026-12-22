// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BufferAttribute, BufferGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { projectDocumentBase } from '../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { forgetSavedRevisions, saveDocument } from '../src/core/editor/rv-save-document';
import { GlbGeometryUnavailableError } from '../src/core/import/rv-import-object';

vi.mock('../src/core/project/project-store', () => ({
  getProjectStore: () => ({
    getBackend: () => backend,
    getProject: () => ({ id: 'prj_geometry_guard', documents: [] }),
  }),
}));

const files = new Map<string, Uint8Array>();
const backend = {
  kind: 'browser' as const,
  id: 'geometry-guard',
  writable: true,
  isActive: true,
  writeDocument: vi.fn(async (path: string, bytes: Uint8Array) => {
    files.set(path, bytes);
    return { revision: 'next' };
  }),
};

afterEach(() => {
  files.clear();
  backend.writeDocument.mockClear();
  forgetSavedRevisions();
  vi.restoreAllMocks();
});

describe('editor save refuses unavailable geometry before persistence', () => {
  it.each(['position', 'index'])('leaves stored bytes untouched after a detached %s export error', async (which) => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
    geometry.setIndex([2, 0, 1]);
    const mesh = new Mesh(geometry, new MeshStandardMaterial());
    mesh.name = 'Housing';
    const root = new Group();
    root.name = 'Assembly';
    root.add(mesh);
    const path = 'models/Assembly.glb';
    const stored = new Uint8Array(await exportAssetGlb(root));
    files.set(path, stored);
    const before = stored.slice();
    const buffer = (which === 'position' ? geometry.getAttribute('position') : geometry.index!).array.buffer as ArrayBuffer;
    structuredClone(buffer, { transfer: [buffer] });

    const idle = Promise.resolve();
    const doc = {
      name: 'Assembly',
      base: projectDocumentBase(path, 'Assembly'),
      dirty: true,
      lockOwner: null,
      tryLock: () => ({ kind: 'save', token: Symbol('save'), generation: 1 }),
      unlock: vi.fn(),
      markSaved: vi.fn(),
      document: {
        whenIdle: () => idle,
        opCount: 1,
        runExclusive: <T,>(work: () => Promise<T>) => work(),
        markSaved: vi.fn(),
      },
    };
    const releaseRendering = vi.fn();
    const viewer = {
      currentModelRoot: root,
      emit: vi.fn(),
      holdRendering: () => releaseRendering,
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await saveDocument(viewer as never, doc as never);

    expect(result.kind).toBe('error');
    if (result.kind !== 'error') throw new Error('Save should have refused detached geometry');
    expect(result.message).toContain('Housing');
    expect(result.message).toContain('NOT written');
    expect(errors).toHaveBeenCalledWith('[save-document] save failed:', expect.any(GlbGeometryUnavailableError));
    expect(backend.writeDocument).not.toHaveBeenCalled();
    expect(files.get(path)).toBe(stored);
    expect(files.get(path)).toEqual(before);
    expect(doc.markSaved).not.toHaveBeenCalled();
    expect(doc.document.markSaved).not.toHaveBeenCalled();
    expect(doc.dirty).toBe(true);
    expect(doc.unlock).toHaveBeenCalledOnce();
    expect(releaseRendering).toHaveBeenCalledOnce();
  });
});
