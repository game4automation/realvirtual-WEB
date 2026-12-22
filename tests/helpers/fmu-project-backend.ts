// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { vi } from 'vitest';
import type { ProjectBackend } from '../../src/core/project/backends/project-backend';

export function fmuProjectBackend(writable = true) {
  const files = new Map<string, Uint8Array>();
  const readDocument = vi.fn(async (path: string) => {
    const bytes = files.get(path);
    return bytes ? { bytes, revision: 'fixture' } : null;
  });
  const writeDocument = vi.fn(async (path: string, bytes: Uint8Array, opts: { expectedRevision: string }) => {
    if (!writable) throw new Error('read-only project');
    if (opts.expectedRevision === 'create' && files.has(path)) throw new Error('file already exists');
    files.set(path, bytes.slice());
    return { revision: 'fixture' };
  });
  const backend = { id: 'fmu-fixture', kind: 'browser', writable, isActive: true,
    readDocument, writeDocument, listAllFiles: async () => [...files.keys()] } as unknown as ProjectBackend;
  return { backend, files, readDocument, writeDocument };
}
