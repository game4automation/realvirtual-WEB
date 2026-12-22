// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { commandRegistry, CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSoundPreviewCommandRegistered } from '../src/core/hmi/sound-preview-command';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({
  installMcpDialogPolicy: vi.fn(async () => () => []),
}));

const previewFromGesture = vi.fn(async () => {});
const registry = new NodeRegistry();
const node = new Object3D();
node.userData.realvirtual = { Sound: {}, WebSoundEvent: {} };
registry.registerNode('Cell/Event', node);
const viewer = {
  registry, modes: { activeMode: 'hmi' },
  getPlugin: () => ({ id: 'sound-system', previewFromGesture }),
} as unknown as RVViewer;
beforeEach(() => { ensureSoundPreviewCommandRegistered(); previewFromGesture.mockClear(); });
afterEach(() => commandRegistry.attachViewer(undefined));

describe('sound.preview command / MCP parity', () => {
  it('is eager, non-undoable and never a macro; uses the existing execute door and sim class', async () => {
    const local = new CommandRegistry();
    ensureSoundPreviewCommandRegistered(local); ensureSoundPreviewCommandRegistered(local);
    expect(local.list()).toHaveLength(1);
    const d = local.get('sound.preview')!;
    expect(d).toMatchObject({ readOnly: false, macro: false, scope: 'none', argsSchema: { path: 'string', componentType: 'string' } });
    expect(d.eagerImpl).toBeDefined();
    expect(d.undoLabel).toBeUndefined();
    expect(d.mcp).toBeUndefined();
    expect(commandClassOf(d)).toBe('sim');
    const tools = new McpCommandTools(() => viewer);
    const listing = JSON.parse(await tools.webCommands('sound.preview'));
    expect(listing.commands[0]).toMatchObject({ id: 'sound.preview', door: 'web_execute', macro: false });
    expect(JSON.parse(await tools.webQuery('sound.preview', JSON.stringify({ path: 'Cell/Event', componentType: 'Sound' }))))
      .toMatchObject({ ok: false, kind: 'not-read-only', use: 'web_execute' });
    expect(previewFromGesture).not.toHaveBeenCalled();
  });

  it.each([
    { path: '', componentType: 'Sound' },
    { path: 'Cell/Event', componentType: 'Other' },
    { path: 'Missing', componentType: 'WebSoundEvent' },
  ])('returns the same validation reason to the synchronous UI view and web_execute: %j', async args => {
    const ui = commandRegistry.enabled('sound.preview', args, viewer);
    expect(ui).not.toBe(true);
    const tools = new McpCommandTools(() => viewer);
    const result = JSON.parse(await tools.webExecute('sound.preview', JSON.stringify(args)));
    expect(result).toMatchObject({ ok: false, kind: 'disabled', error: ui === true ? '' : ui.reason });
    expect(previewFromGesture).not.toHaveBeenCalled();
  });

  it.each(['Sound', 'WebSoundEvent'])('runs %s once in the click tick and once via web_execute', async componentType => {
    const args = { path: 'Cell/Event', componentType };
    const result = commandRegistry.execute('sound.preview', args, { viewer, origin: 'ui' });
    expect(previewFromGesture).toHaveBeenCalledExactlyOnceWith(args.path, componentType);
    expect((await result).ok).toBe(true);
    const tools = new McpCommandTools(() => viewer);
    expect(JSON.parse(await tools.webExecute('sound.preview', JSON.stringify(args))).ok).toBe(true);
    expect(previewFromGesture).toHaveBeenCalledTimes(2);
  });
});
