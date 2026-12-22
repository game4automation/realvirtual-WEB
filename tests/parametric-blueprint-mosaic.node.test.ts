// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { eagerGraph, norm, REPO_ROOT } from './helpers/static-import-graph';
import { renderBlueprintMosaic } from '../src/private-stubs/geometry/rv-blueprint-mosaic';
import { McpHelpTool } from '../src/plugins/mcp-bridge/rv-mcp-help-tool';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createEditorCommandDescriptors } from '../src/core/hmi/editor-command-descriptors';
import { createMechanismCommandDescriptors } from '../src/core/hmi/mechanism-command-descriptors';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { captureDraftImage } from '../src/plugins/mcp-bridge/rv-mcp-draft-image';

vi.mock('@rv-private/geometry/rv-blueprint-mosaic', () => import('../src/private-stubs/geometry/rv-blueprint-mosaic'));

it('keeps image-tool parameters, help and draft implementations outside startup', () => {
  const eager = new Set([...eagerGraph(resolve(REPO_ROOT, 'src/main.ts'))].map(norm));
  for (const file of [
    'src/plugins/mcp-bridge-plugin.ts', 'src/plugins/mcp-bridge/rv-mcp-observe-tools.ts',
    'src/plugins/mcp-bridge/rv-mcp-draft-image.ts', 'src/plugins/mcp-bridge/rv-mcp-help-tool.ts',
    'src/plugins/mcp-bridge/rv-mcp-command-tools.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-mosaic.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-commands.ts',
    '../realvirtual-WebViewer-Private~/src/geometry/rv-blueprint-draft.ts',
    'src/core/hmi/editor-command-descriptors.ts',
  ]) expect(eager.has(norm(resolve(REPO_ROOT, file))), file).toBe(false);
  for (const file of ['src/plugins/mcp-bridge-plugin.ts', 'src/plugins/mcp-bridge/rv-mcp-observe-tools.ts']) {
    const source = readFileSync(resolve(REPO_ROOT, file), 'utf8');
    expect(source).toMatch(/if \(draftId !== undefined\) return \(await import\('/);
  }
});

it('answers unavailable through the community image path without renderer or Private', async () => {
  expect(() => renderBlueprintMosaic({} as RVViewer, 'draft')).toThrow(/unavailable/i);
  expect(JSON.parse(await captureDraftImage({} as RVViewer, 'draft', 'web_eye')).error).toMatch(/unavailable/i);
});

it('lists and serves the geometry-loop workflow with the image-tool door', async () => {
  const help = new McpHelpTool();
  expect(JSON.parse(await help.webHelp('')).topics['geometry-loop']).toContain('web_eye {draftId}');
  const guide = JSON.parse(await help.webHelp('geometry-loop')).guide;
  for (const text of ['parametric.draftReport', 'editor.parametricAccept', 'discard:true', 'Y up', 'Materials', 'consent', '48,000']) {
    expect(guide).toContain(text);
  }
  expect(guide).not.toContain('parametric.draftMosaic');
});

it('points web_commands at web_eye for draft images and exposes discard on the existing command', async () => {
  const opts = { available: false, load: async () => ({ impls: {} }) };
  const descriptors = [...createEditorCommandDescriptors(opts), ...createMechanismCommandDescriptors(opts)]
    .filter(d => ['editor.parametricDraft', 'parametric.draftReport'].includes(d.id));
  const offs = descriptors.map(d => commandRegistry.register(d));
  try {
    const result = JSON.parse(await new McpCommandTools(() => undefined).webCommands('parametric'));
    for (const row of result.commands) expect(row).toMatchObject({ image: 'web_eye {draftId}', help: 'geometry-loop' });
    expect(result.commands.find((r: { id: string }) => r.id === 'editor.parametricDraft').argsSchema.discard).toBe('boolean');
    expect(result.commands).toHaveLength(2);
  } finally { for (const off of offs) off(); }
});
