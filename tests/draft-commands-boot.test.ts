// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { startNewDraft } from '../src/core/hmi/document-commands';
const h = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../src/core/drafts/draft-body', () => ({ newDraft: h.create }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => ({}) }));
it('registers on first UI start without dashboard, CONNECT or MCP bootstrap, and shares the flight', async () => {
  expect(commandRegistry.get('document.newDraft')).toBeUndefined();
  let finish!: (value: unknown) => void;
  h.create.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const viewer = { documentOpenId: 1 } as never;
  const first = startNewDraft(viewer);
  await vi.waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
  expect(h.create.mock.calls[0][0]).toBe(viewer);
  await startNewDraft(viewer);
  expect(h.create).toHaveBeenCalledTimes(1);
  const created = { documentId: 'draft', projectId: 'workspace-default', path: 'Drafts/Untitled.glb', name: 'Untitled' };
  finish(created);
  expect(await first).toEqual({ ok: true, value: created });
  expect(commandRegistry.get('document.newDraft')).toBeDefined();
  const { ensureCallCommandsRegistered } = await import('../src/plugins/mcp-bridge/rv-mcp-command-bootstrap');
  ensureCallCommandsRegistered();
  const { McpCommandTools } = await import('../src/plugins/mcp-bridge/rv-mcp-command-tools');
  const discovery = JSON.parse(await new McpCommandTools(() => viewer).webCommands('document.newDraft'));
  expect(discovery.commands.map((row: { id: string }) => row.id)).toContain('document.newDraft');
});
