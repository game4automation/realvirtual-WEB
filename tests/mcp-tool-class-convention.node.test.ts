// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSimCommandDescriptors } from '../src/plugins/sim-controller/sim-commands';
import { commandClassOf, NATIVE_TOOL_CLASSES } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { renderCommandClassAllowlist } from '../src/plugins/mcp-bridge/rv-mcp-command-class-render';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { AI_CANCEL, AI_PROMPT, ensureAiCommandsRegistered } from '../src/core/hmi/ai-command-descriptors';
import { ensureMeshExportCommandsRegistered } from '../src/core/hmi/commands/mesh-export-commands';
import { createEditorCommandDescriptors } from '../src/core/hmi/editor-command-descriptors';

it('classifies comment previews as reads, document adoption as edit and address migration as signal', () => {
  const commands = createEditorCommandDescriptors({ available: false, load: async () => ({ impls: {} }) });
  for (const [id, expected] of Object.entries({
    'editor.signalAdoptPlcCommentsCheck': 'read', 'editor.signalAdoptPlcComments': 'edit',
    'editor.signalMigrateAddressesCheck': 'read', 'editor.signalMigrateAddresses': 'signal',
  })) {
    const command = commands.find(c => c.id === id)!;
    expect(commandClassOf(command)).toBe(expected);
    expect(command.readOnly).toBe(expected === 'read');
    expect(command.macro === true).toBe(expected !== 'read');
    expect(command.mcp).toBeUndefined();
  }
});

it('classifies the display conversion preview as read and the undoable command as edit', () => {
  const commands = createEditorCommandDescriptors({ available: false, load: async () => ({ impls: {} }) });
  const table = new Map(commands.map(d => [d.id, commandClassOf(d)]));
  const rendered = renderCommandClassAllowlist(table, 'edit');
  expect(rendered).toContain('["editor.previewSignalDisplayConversion"] = "read"');
  expect(rendered).toContain('["editor.convertSignalDisplays"] = "edit"');
  for (const id of ['editor.previewSignalDisplayConversion', 'editor.convertSignalDisplays']) {
    expect(commands.find(d => d.id === id)).toMatchObject({ scope: 'editor', available: false });
  }
});

describe('mesh export command class convention', () => {
  it('pins file classification and requires a gateway that knows mesh exports', () => {
    const registry = new CommandRegistry();
    ensureMeshExportCommandsRegistered(registry);
    expect(registry.get('export.mesh')).toMatchObject({ toolClass: 'file', gatewayCapability: 'meshExportCommandClass' });
    const path = resolve(__dirname, '../../realvirtual-Connect~/src/Connect/Api/Mcp/McpCommandClassAllowlist.cs');
    if (existsSync(path)) expect(readFileSync(path, 'utf8')).toContain('["export.mesh"] = "file"');
    const bridge = resolve(__dirname, '../../realvirtual-Connect~/src/Connect/Workers/WebViewerBridge.cs');
    if (existsSync(bridge)) expect(readFileSync(bridge, 'utf8')).toContain('[JsonPropertyName("meshExportCommandClass")]');
    const vectors = (path: string) => JSON.parse(readFileSync(path, 'utf8')).filter((v: { ids?: string[] }) => v.ids?.includes('export.mesh'));
    const local = vectors(resolve(__dirname, 'fixtures/command-class-vectors.json'));
    expect(local).toHaveLength(3);
    const copy = resolve(__dirname, '../../realvirtual-Connect~/tests/Connect.Tests/Fixtures/command-class-vectors.json');
    if (existsSync(copy)) expect(vectors(copy)).toEqual(local);
  });
});

describe('AI command class convention', () => {
  it('classifies prompt as destructive and cancel as edit from the public descriptors', () => {
    const registry = new CommandRegistry();
    ensureAiCommandsRegistered(registry);
    expect(commandClassOf(registry.get(AI_PROMPT)!)).toBe('destructive');
    expect(commandClassOf(registry.get(AI_CANCEL)!)).toBe('edit');
    expect(registry.get(AI_PROMPT)).toMatchObject({ gatewayCapability: 'aiCommandClasses' });
    expect(registry.get(AI_CANCEL)?.gatewayCapability).toBeUndefined();
    expect(registry.get(AI_CANCEL)?.toolClass).toBeUndefined();
    const table = new Map(registry.list().map(desc => [desc.id, commandClassOf(desc)]));
    const rendered = renderCommandClassAllowlist(table, 'edit');
    expect(rendered).toContain('["ai.prompt"] = "destructive"');
    expect(rendered).toContain('["ai.cancel"] = "edit"');
  });
});

describe('text command class convention', () => {
  const commands = createSimCommandDescriptors();
  const table = new Map(commands.map(d => [d.id, commandClassOf(d)]));
  const connect = resolve(__dirname, '../../realvirtual-Connect~');

  it('generates the same signal class for text and float writes', () => {
    expect(table.get('signal.setText')).toBe('signal');
    expect(table.get('signal.setText')).toBe(table.get('signal.setFloat'));
    const rendered = renderCommandClassAllowlist(table, 'edit');
    expect(rendered).toContain('["signal.setText"] = "signal"');
    expect(commands.find(d => d.id === 'signal.setText')?.mcp).toBeUndefined();
    // Phase 8 already added this native CONNECT tool; WEB only mirrors its class.
    expect(NATIVE_TOOL_CLASSES.signal_set_text).toBe('signal');
  });

  it('matches the CONNECT text allowlist entry when the sibling exists', () => {
    const path = resolve(connect, 'src/Connect/Api/Mcp/McpCommandClassAllowlist.cs');
    if (!existsSync(path)) return;
    expect(readFileSync(path, 'utf8')).toContain('["signal.setText"] = "signal"');
  });

  it('mirrors the three CONNECT text extraction vectors when the sibling exists', () => {
    const path = resolve(connect, 'tests/Connect.Tests/Fixtures/command-class-vectors.json');
    if (!existsSync(path)) return;
    const textVectors = (path: string) => (JSON.parse(readFileSync(path, 'utf8')) as Array<{ ids?: string[] }>)
      .filter(v => v.ids?.includes('signal.setText'));
    const local = textVectors(resolve(__dirname, 'fixtures/command-class-vectors.json'));
    expect(local).toHaveLength(3);
    expect(textVectors(path)).toEqual(local);
  });
});
