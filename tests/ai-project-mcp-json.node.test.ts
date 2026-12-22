// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { projectMcpStateText, readProjectMcpState, writeProjectMcpJson, type AiMcpProject } from '../src/core/hmi/ai-project-mcp-json';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

const URL = 'http://localhost:5100/mcp';
const ENTRY = { type: 'http', url: URL };
const MANIFEST = '{ "schemaVersion": 3, "id": "project", "name": "Project", "documents": [] }\n';

async function rig(text?: string, writable = true) {
  const root = new FakeDir('project');
  root.seedText('project.json', MANIFEST);
  if (text !== undefined) root.seedText('.mcp.json', text);
  const dir = asDirHandle(root);
  const backend = new FolderBackend(dir, { writable });
  await backend.activate();
  const write = vi.spyOn(backend, 'writeDocument');
  const project: AiMcpProject = {
    getProject: () => JSON.parse(MANIFEST), getBackend: () => backend,
    getProjectDir: () => dir, isWritable: () => writable,
  };
  return { root, dir, backend, project, write };
}

afterEach(() => { resetProblemsForTests(); vi.restoreAllMocks(); });

describe('explicit project .mcp.json setup', () => {
  it('absent is read without creating anything; the explicit write uses the root backend path only', async () => {
    const r = await rig();
    expect(await readProjectMcpState(r.project, URL)).toBe('absent');
    expect(r.write).not.toHaveBeenCalled();
    expect(await r.root.readText('.mcp.json')).toBeNull();
    expect(await writeProjectMcpJson(r.project, URL)).toBe('written');
    expect(r.write).toHaveBeenCalledWith('.mcp.json', expect.any(Uint8Array), { expectedRevision: 'create' });
    expect(await r.root.readText('.mcp.json')).toBe(JSON.stringify({ mcpServers: { 'realvirtual-CONNECT': ENTRY } }, null, 2) + '\n');
    expect(await r.root.readText('project.json')).toBe(MANIFEST);
  });

  it('keeps other keys and servers, including unknown nested data', async () => {
    const original = { env: { locale: 'en' }, mcpServers: { other: { command: 'other', args: ['a'] } }, future: [1, { x: true }] };
    const r = await rig(JSON.stringify(original));
    expect(await readProjectMcpState(r.project, URL)).toBe('absent');
    expect(await writeProjectMcpJson(r.project, URL)).toBe('written');
    expect(JSON.parse((await r.root.readText('.mcp.json'))!)).toEqual({
      ...original, mcpServers: { ...original.mcpServers, 'realvirtual-CONNECT': ENTRY },
    });
    expect(await r.root.readText('project.json')).toBe(MANIFEST);
  });

  it('same is byte-identical and never writes', async () => {
    const text = JSON.stringify({ mcpServers: { 'realvirtual-CONNECT': ENTRY } });
    const r = await rig(text);
    expect(await readProjectMcpState(r.project, URL)).toBe('same');
    expect(await writeProjectMcpJson(r.project, URL)).toBe('unchanged');
    expect(r.write).not.toHaveBeenCalled();
    expect(await r.root.readText('.mcp.json')).toBe(text);
  });

  it('another address is unchanged by reading and updated only by writing', async () => {
    const text = JSON.stringify({ mcpServers: { 'realvirtual-CONNECT': { type: 'http', url: 'http://localhost:5200/mcp' } } });
    const r = await rig(text);
    expect(await readProjectMcpState(r.project, URL)).toBe('other-url');
    expect(await r.root.readText('.mcp.json')).toBe(text);
    expect(await writeProjectMcpJson(r.project, URL)).toBe('written');
    expect(r.write.mock.calls[0][2].expectedRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(await readProjectMcpState(r.project, URL)).toBe('same');
  });

  it.each(['broken {', '[]', 'null', '{"mcpServers":"wrong"}', '{"mcpServers":[]}', '{/* comment */}'])
    ('refuses invalid structure %s without changing bytes and reports a problem', async (text) => {
      const r = await rig(text);
      expect(await readProjectMcpState(r.project, URL)).toBe('unreadable');
      expect(getProblems()).toEqual([]);
      expect(await writeProjectMcpJson(r.project, URL)).toBe('refused-unparsable');
      expect(await r.root.readText('.mcp.json')).toBe(text);
      expect(r.write).not.toHaveBeenCalled();
      expect(getProblems()).toEqual([expect.objectContaining({ code: 'ai-project-mcp-json', detail: expect.stringContaining('left untouched') })]);
    });

  it('read-only, bundled and no project refuse without reading or writing', async () => {
    const r = await rig(undefined, false);
    const read = vi.spyOn(r.dir, 'getFileHandle');
    expect(await readProjectMcpState(r.project, URL)).toBe('read-only');
    expect(await writeProjectMcpJson(r.project, URL)).toBe('refused-read-only');
    const bundled = { ...r.project, isWritable: () => true, getBackend: () => ({ ...r.backend, kind: 'bundled' } as never) };
    expect(await readProjectMcpState(bundled, URL)).toBe('read-only');
    expect(await writeProjectMcpJson(bundled, URL)).toBe('refused-read-only');
    expect(await readProjectMcpState(null, URL)).toBe('no-project');
    expect(await writeProjectMcpJson(null, URL)).toBe('refused-read-only');
    expect(read).not.toHaveBeenCalled();
    expect(r.write).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid byte', [0xff]], ['incomplete sequence', [0xc3]],
    ['overlong sequence', [0xc0, 0xaf]], ['surrogate', [0xed, 0xa0, 0x80]],
  ] as const)('refuses invalid UTF-8 (%s) without changing bytes', async (_label, invalid) => {
    const r = await rig();
    const bytes = new Uint8Array([
      ...new TextEncoder().encode('{"note":"'), ...invalid,
      ...new TextEncoder().encode('","mcpServers":{"realvirtual-CONNECT":' + JSON.stringify(ENTRY) + '}}'),
    ]);
    r.root.seedBytes('.mcp.json', bytes);
    expect(await readProjectMcpState(r.project, URL)).toBe('unreadable');
    expect(await writeProjectMcpJson(r.project, URL)).toBe('refused-unparsable');
    expect(r.write).not.toHaveBeenCalled();
    const file = await (await r.dir.getFileHandle('.mcp.json')).getFile();
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(getProblems()).toEqual([expect.objectContaining({ detail: expect.stringContaining('valid UTF-8') })]);
  });

  it('a failed read is unreadable and never treated as an absent file', async () => {
    const r = await rig('{}');
    r.root.failures.fail({ point: 'getFile', name: '.mcp.json' });
    expect(await readProjectMcpState(r.project, URL)).toBe('unreadable');
    expect(await writeProjectMcpJson(r.project, URL)).toBe('failed');
    expect(r.write).not.toHaveBeenCalled();
    expect(await r.root.readText('.mcp.json')).toBe('{}');
  });

  it.each(['invalid-json', 'invalid-utf8', 'read-failure'] as const)
    ('an initial %s read supplies the muted explanation without writing or reporting a problem', async (failure) => {
      const r = await rig('broken {');
      if (failure === 'invalid-utf8') r.root.seedBytes('.mcp.json', new Uint8Array([0xff]));
      if (failure === 'read-failure') r.root.failures.fail({ point: 'getFile', name: '.mcp.json' });
      const state = await readProjectMcpState(r.project, URL);
      expect(state).toBe('unreadable');
      expect(projectMcpStateText(state)).toBe("This project's .mcp.json could not be read, so CONNECT cannot update it.");
      expect(r.write).not.toHaveBeenCalled();
      expect(getProblems()).toEqual([]);
      r.root.failures.clear();
      const file = await (await r.dir.getFileHandle('.mcp.json')).getFile();
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(failure === 'invalid-utf8'
        ? new Uint8Array([0xff]) : new TextEncoder().encode('broken {'));
    });

  it('a concurrent edit is refused by the existing backend revision check', async () => {
    const r = await rig('{}');
    const write = r.backend.writeDocument.bind(r.backend);
    r.write.mockImplementation(async (...args) => {
      r.root.seedText('.mcp.json', '{"foreign":true}');
      return write(...args);
    });
    expect(await writeProjectMcpJson(r.project, URL)).toBe('failed');
    expect(await r.root.readText('.mcp.json')).toBe('{"foreign":true}');
    expect(await r.root.readText('project.json')).toBe(MANIFEST);
  });

  it('a project switch during the read grants no write to either project', async () => {
    const r = await rig('{}');
    const original = r.dir.getFileHandle.bind(r.dir);
    vi.spyOn(r.dir, 'getFileHandle').mockImplementation(async (...args) => {
      const file = await original(...args);
      r.project.getBackend = () => null;
      return file;
    });
    expect(await writeProjectMcpJson(r.project, URL)).toBe('refused-read-only');
    expect(r.write).not.toHaveBeenCalled();
  });
});
