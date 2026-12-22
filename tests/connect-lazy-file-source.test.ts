// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { connectSourceOf, materializeBlob } from '../src/core/engine/rv-local-filesystem';
import { FakeDir } from './helpers/fake-fs-handles';
import { InMemoryConnectServer, connectHandleFor } from './helpers/in-memory-connect-server';

it('exposes whole-file project-relative provenance without reading bytes', async () => {
  const root = new FakeDir('Project');
  root.seedDir('cad').seedText('Part.step', 'ISO-10303-21;');
  const server = new InMemoryConnectServer();
  server.addFolder({ id: 'lpf_cad', projectId: 'p_cad', name: 'Project', root });
  const directory = connectHandleFor(server, 'lpf_cad');
  const file = await (await (await directory.getDirectoryHandle('cad')).getFileHandle('Part.step')).getFile();
  expect(file.webkitRelativePath).toBe('cad/Part.step');
  expect((file as File & { relPath: string }).relPath).toBe('cad/Part.step');
  expect(connectSourceOf(file)).toEqual({ folderId: 'lpf_cad', relPath: 'cad/Part.step', size: file.size, lastModified: file.lastModified });
  expect(server.contentBytesRead).toBe(0);
  expect(connectSourceOf(file.slice(0, 4))).toBeNull();
  expect(await (await materializeBlob(file.slice(0, 4))).text()).toBe('ISO-');
  expect(server.contentBytesRead).toBe(4);
});

it('does not infer a CONNECT source from a native file name or relative path', () => {
  const file = new File(['native'], 'part.step');
  Object.defineProperty(file, 'webkitRelativePath', { value: 'cad/part.step' });
  for (const value of [file, new Blob(), null, undefined, {}, 'cad/part.step']) expect(connectSourceOf(value)).toBeNull();
});
