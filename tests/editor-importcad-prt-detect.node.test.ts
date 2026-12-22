// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { McpEditorTools } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import { importProviderRegistry, type CadImportProvider } from '../src/core/import/rv-import-provider';
import type { RVViewer } from '../src/core/rv-viewer';
vi.mock('../src/core/hmi/rv-bind-queue', () => ({ whenDocumentSettled: async () => {} }));
afterEach(() => { importFormatRegistry.removeOwner('fixture'); importProviderRegistry.unregister('fixture'); vi.restoreAllMocks(); });
function harness(name: string, text: string) {
  const viewer = { features: { ensure: vi.fn(async () => {}) } } as unknown as RVViewer;
  const tools = new McpEditorTools(() => viewer);
  const importFile = vi.fn(async () => ({ glb: new ArrayBuffer(0), cadlink: {} }));
  const getCadProvider = vi.fn(() => ({ importFile }));
  const doc = { importCad: vi.fn(async () => 'Root') };
  // Isolate file access and editor activation; exercise the real command method.
  const seams = tools as unknown as { _ctx(): unknown; _load(): Promise<unknown>; _readProjectFile(): Promise<unknown> };
  vi.spyOn(seams, '_ctx').mockReturnValue({ viewer, doc });
  vi.spyOn(seams, '_load').mockResolvedValue({ cadProvider: { getCadProvider, cadFormatOfName: () => 'prt' }, importAsset: { isStepFileName: () => false } });
  vi.spyOn(seams, '_readProjectFile').mockResolvedValue({ name, bytes: new TextEncoder().encode(text).buffer });
  return { tools, importFile, getCadProvider, viewer };
}
function declare() {
  importFormatRegistry.declare('fixture', [{ id: 'nx', label: 'NX', extensions: ['prt'], sniff: 'body', signatures: [{ offset: 0, ascii: 'SPLMSSTR' }], foreign: [{ label: 'Creo', signatures: [{ offset: 0, ascii: '#UGC:' }], refusal: 'Creo: please export STEP.' }] }]);
}
it.each(['part.prt', 'part.prt.12'])('refuses %s before provider lookup', async name => {
  declare(); const h = harness(name, '#UGC:');
  expect(JSON.parse(await h.tools.importCad(name, 'standard')).error).toBe(`${name} is a Creo part. Creo: please export STEP.`);
  expect(h.getCadProvider).not.toHaveBeenCalled(); expect(h.importFile).not.toHaveBeenCalled();
});
it('uses lazy sniff for an inconclusive header before conversion', async () => {
  declare(); const h = harness('part.prt', 'unknown');
  importProviderRegistry.register({ id: 'fixture', formats: ['nx'], sniff: () => ({ refused: { label: 'Creo', refusal: 'Creo: please export STEP.' } }) } as unknown as CadImportProvider);
  expect(JSON.parse(await h.tools.importCad('part.prt', 'standard')).error).toContain('Creo');
  expect(h.viewer.features.ensure).toHaveBeenCalledWith('fixture', 'command:import.detect'); expect(h.importFile).not.toHaveBeenCalled();
});
it.each([['part.prt', 'SPLMSSTR'], ['part.step', 'ISO-10303-21']])('preserves conversion for %s', async (name, text) => {
  declare(); const h = harness(name, text);
  expect(JSON.parse(await h.tools.importCad(name, 'fine'))).toMatchObject({ ok: true, rootPath: 'Root' });
  expect(h.importFile).toHaveBeenCalledWith(expect.any(File), 'fine');
});
