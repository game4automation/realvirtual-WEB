// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AiProjectMcpAction } from '../src/core/hmi/AiProjectMcpAction';
import type { AiMcpProject } from '../src/core/hmi/ai-project-mcp-json';
import { FolderBackend } from '../src/core/project/backends/folder-backend';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

const env = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => env.store }));
const URL = 'http://localhost:5100/mcp';

async function rig(text?: string, writable = true, open = true) {
  const root = new FakeDir('project');
  if (text !== undefined) root.seedText('.mcp.json', text);
  const dir = asDirHandle(root);
  const backend = new FolderBackend(dir, { writable });
  await backend.activate();
  const project = open ? { schemaVersion: 3, id: 'test', name: 'Test', documents: [] } : null;
  const snapshot = { project, writable };
  const store: AiMcpProject & { getSnapshot: () => typeof snapshot; subscribe: () => () => void } = {
    getProject: () => project, getBackend: () => backend, getProjectDir: () => dir, isWritable: () => writable,
    getSnapshot: () => snapshot, subscribe: () => () => {},
  };
  env.store = store;
  return { root, backend, dir };
}

afterEach(() => { cleanup(); resetProblemsForTests(); vi.restoreAllMocks(); });

describe('project MCP checklist action', () => {
  it('opening reads without writing; only clicking Add writes the root file', async () => {
    const r = await rig();
    const write = vi.spyOn(r.backend, 'writeDocument');
    render(<AiProjectMcpAction mcpUrl={URL} />);
    const add = await screen.findByRole('button', { name: "Add CONNECT to this project's .mcp.json" });
    expect(write).not.toHaveBeenCalled();
    expect(await r.root.readText('.mcp.json')).toBeNull();
    fireEvent.click(add);
    await screen.findByText("This project's .mcp.json already points to CONNECT");
    expect(write).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('another URL offers Update and keeps the file untouched until the click', async () => {
    const original = '{"mcpServers":{"realvirtual-CONNECT":{"type":"http","url":"http://localhost:5200/mcp"}}}';
    const r = await rig(original);
    render(<AiProjectMcpAction mcpUrl={URL} />);
    const update = await screen.findByRole('button', { name: "Update this project's .mcp.json" });
    expect(screen.getByText("This project's .mcp.json points to another CONNECT address")).toBeTruthy();
    expect(await r.root.readText('.mcp.json')).toBe(original);
    fireEvent.click(update);
    await screen.findByText("This project's .mcp.json already points to CONNECT");
  });

  it('the same URL shows only the muted confirmation', async () => {
    const r = await rig(JSON.stringify({ mcpServers: { 'realvirtual-CONNECT': { type: 'http', url: URL } } }));
    const write = vi.spyOn(r.backend, 'writeDocument');
    render(<AiProjectMcpAction mcpUrl={URL} />);
    await screen.findByText("This project's .mcp.json already points to CONNECT");
    expect(screen.queryByRole('button')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['invalid-json', 'invalid-utf8', 'read-failure'] as const)
    ('an initially unreadable file (%s) shows a muted explanation and no action', async (failure) => {
      const r = await rig('broken {');
      if (failure === 'invalid-utf8') r.root.seedBytes('.mcp.json', new Uint8Array([0xff]));
      if (failure === 'read-failure') r.root.failures.fail({ point: 'getFile', name: '.mcp.json' });
      const write = vi.spyOn(r.backend, 'writeDocument');
      render(<AiProjectMcpAction mcpUrl={URL} />);
      await screen.findByText("This project's .mcp.json could not be read, so CONNECT cannot update it.");
      expect(screen.queryByRole('button')).toBeNull();
      expect(write).not.toHaveBeenCalled();
      expect(getProblems()).toEqual([]);
      r.root.failures.clear();
      const file = await (await r.dir.getFileHandle('.mcp.json')).getFile();
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(failure === 'invalid-utf8'
        ? new Uint8Array([0xff]) : new TextEncoder().encode('broken {'));
    });

  it.each(['read-only', 'bundled', 'no-project'] as const)('%s exposes no action or file read', async (kind) => {
    const r = await rig(undefined, kind !== 'read-only', kind !== 'no-project');
    if (kind === 'bundled') Object.defineProperty(r.backend, 'kind', { value: 'bundled' });
    const read = vi.spyOn(r.dir, 'getFileHandle');
    const { container } = render(<AiProjectMcpAction mcpUrl={URL} />);
    await waitFor(() => expect(container.textContent).toBe(''));
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('invalid bytes introduced after opening are refused on click and reported in Problems', async () => {
    const r = await rig();
    render(<AiProjectMcpAction mcpUrl={URL} />);
    const add = await screen.findByRole('button', { name: "Add CONNECT to this project's .mcp.json" });
    r.root.seedText('.mcp.json', 'broken');
    fireEvent.click(add);
    await screen.findByText('Not changed. Correct .mcp.json; see Problems.');
    expect(await r.root.readText('.mcp.json')).toBe('broken');
    expect(getProblems().some((problem) => problem.code === 'ai-project-mcp-json')).toBe(true);
  });
});
