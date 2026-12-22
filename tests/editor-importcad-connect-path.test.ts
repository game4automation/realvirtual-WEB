// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { McpEditorTools, editorImportCadImpl } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { getProjectStore } from '../src/core/project/project-store';
import { connectSourceOf } from '../src/core/engine/rv-local-filesystem';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';
import type { RVViewer } from '../src/core/rv-viewer';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import type { CadImportResult } from '../src/core/editor/rv-cad-provider';
vi.mock('../src/core/hmi/rv-bind-queue', () => ({ whenDocumentSettled: async () => {} }));
afterEach(() => vi.restoreAllMocks());

it('passes a real lazy project file through the CAD provider without reading the source', async () => {
  const root = new FakeDir('Project'); root.seedDir('cad').seedText('part.step', 'ISO-10303-21;');
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cad', projectId: 'p', name: 'Project', root });
  const backend = new FolderBackend(connectHandleFor(server, 'lpf_cad'));
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend);
  const viewer = { features: { ensure: vi.fn(async () => {}) } } as unknown as RVViewer;
  const tools = new McpEditorTools(() => viewer);
  const importFile = vi.fn(async (file: File): Promise<CadImportResult> => {
    const source = connectSourceOf(file)!;
    expect(source.relPath).toBe('cad/part.step');
    return { glb: new ArrayBuffer(0), closedWeld: true, cadlink: { File: file.name, SourcePath: source.relPath,
      Sha256: 'server-hash', Quality: 'standard', ImportScaleFactor: 0.001, ZIsUpVector: true, Converter: 'connect' } };
  });
  const doc = { importCad: vi.fn(async (_result: CadImportResult) => 'Root') };
  const seams = tools as unknown as { _ctx(): unknown; _load(): Promise<unknown>; _readProjectFile(): Promise<unknown> };
  vi.spyOn(seams, '_ctx').mockReturnValue({ viewer, doc });
  vi.spyOn(seams, '_load').mockResolvedValue({ cadProvider: { getCadProvider: () => ({ importFile }), cadFormatOfName: () => 'step' } });
  const read = vi.spyOn(seams, '_readProjectFile').mockRejectedValue(new Error('must not read source'));
  expect(JSON.parse(await tools.importCad('cad/part.step', 'standard'))).toMatchObject({ ok: true, rootPath: 'Root' });
  expect(read).not.toHaveBeenCalled(); expect(server.contentBytesRead).toBe(0);
  expect(doc.importCad.mock.calls[0][0].cadlink).toMatchObject({ SourcePath: 'cad/part.step', Sha256: 'server-hash', CloseMeshes: 1 });
});

it('records the same normalized macro arguments with no source lookup metadata', () => {
  expect(editorImportCadImpl.resolveArgs!({} as CommandContext, { relPath: ' cad\\part.step ', quality: ' fine ' }))
    .toEqual({ relPath: 'cad/part.step', quality: 'fine', closeMeshes: true });
});
