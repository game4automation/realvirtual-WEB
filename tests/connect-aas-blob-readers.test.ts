// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — the seam "content as a Blob" (§2.9).
 *
 * On a CONNECT folder `readDocumentBlob()` answers a lazy file (metadata now, Range reads on
 * `slice`), which keeps a header scan at its header bytes. Consumers that need a REAL Blob — an
 * object URL, the AAS package reader — go through `materializeBlob`. The three AAS readers
 * (`rv-aas-document-mirror.ts`, `rv-aas-source.ts`, `rv-aasx-project-index.ts`) do.
 */

import { describe, expect, it, vi } from 'vitest';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { materializeBlob } from '../src/core/engine/rv-local-filesystem';
import { openMirroredDocument } from '../src/core/aas/rv-aas-document-mirror';

function served() {
  const root = new FakeDir('Cell');
  root.seedText('project.json', '{}');
  root.seedDir('aasx').seedBytes('pump.aasx', new Uint8Array(3000).fill(1));
  root.seedDir('docs').seedText('manual.txt', 'manual text');
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cell', projectId: 'p', name: 'Cell', root });
  const backend = new FolderBackend(connectHandleFor(server, 'lpf_cell'), { writable: false });
  return { server, backend };
}

describe('content as a Blob over CONNECT', () => {
  it('readDocumentBlob is lazy: size known, no content transferred until read', async () => {
    const { server, backend } = served();
    const lazy = await backend.readDocumentBlob('aasx/pump.aasx');
    expect(lazy?.size).toBe(3000);
    expect(server.contentBytesRead).toBe(0);
    expect(await lazy!.slice(0, 4).arrayBuffer()).toHaveProperty('byteLength', 4);
    expect(server.contentBytesRead).toBe(4);
  });

  it('materializeBlob turns it into a real Blob with the file bytes', async () => {
    const { backend } = served();
    const real = await materializeBlob((await backend.readDocumentBlob('aasx/pump.aasx'))!);
    expect(real).toBeInstanceOf(Blob);
    expect(real.size).toBe(3000);
    expect(new Uint8Array(await real.arrayBuffer())[2999]).toBe(1);
  });

  it('a native Blob passes through unchanged', async () => {
    const blob = new Blob(['x']);
    expect(await materializeBlob(blob)).toBe(blob);
  });

  it('the AAS document mirror gets a loadable object URL (a real Blob behind it)', async () => {
    const { backend } = served();
    const opened = await openMirroredDocument('docs/manual.txt', backend);
    expect(opened.owned).toBe(true);
    expect(await (await fetch(opened.url)).text()).toBe('manual text');
    URL.revokeObjectURL(opened.url);
  });

  it('readDocumentUrl hands out an object URL of the fetched bytes', async () => {
    const { backend } = served();
    const resolved = await backend.readDocumentUrl('docs/manual.txt');
    expect(await (await fetch(resolved!.url)).text()).toBe('manual text');
    resolved!.release();
  });
});

// ─── The two other AAS consumers (rework 1, T) ──────────────────────────────

const packageInputs: unknown[] = [];
vi.mock('../src/core/aas/rv-aasx-package', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/aas/rv-aasx-package')>(),
  openAasxPackage: async (input: unknown) => { packageInputs.push(input); return { shells: [] } as never; },
}));

describe('content as a Blob — rv-aas-source and rv-aasx-project-index over CONNECT', () => {
  it('ProjectAasSource.openPackage hands the package reader a real Blob of the whole file', async () => {
    const { backend } = served();
    const { ProjectAasSource } = await import('../src/core/aas/rv-aas-source');
    packageInputs.length = 0;
    await new ProjectAasSource(backend as never, 'p').openPackage('pump.aasx');
    expect(packageInputs[0]).toBeInstanceOf(Blob);
    expect((packageInputs[0] as Blob).size).toBe(3000);
  });

  it('buildProjectAasxIndex reads size/time from metadata and gives the summary reader a real Blob', async () => {
    const { backend } = served();
    const { buildProjectAasxIndex } = await import('../src/core/aas/rv-aasx-project-index');
    const seen: Blob[] = [];
    const { file } = await buildProjectAasxIndex(backend as never, null, {
      readSummary: async (blob: Blob) => { seen.push(blob); return { ok: true, shells: [] } as never; },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(Blob);
    expect(seen[0].size).toBe(3000);
    expect(file.files?.['pump.aasx']?.size).toBe(3000);
  });
});
