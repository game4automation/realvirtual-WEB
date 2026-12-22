// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-783: the closeMeshes default rules and the closed cache token.
 * - live `editor.importCad` without the field → ON (sources whose result declares closedWeld, plan-2636); `editor.importGlb` has no field, and the recorded
 *   line carries the resolved value (`resolveArgs` writes `closeMeshes: true`);
 * - a legacy macro line without the field → replayed OFF (non-mutating shim);
 * - the editor sink stamps the request on STEP units only;
 * - cache keys: 3-argument calls unchanged, `.closed<n>` after the converter token.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cadGlbFileName } from '../src/core/import/rv-cad-glb-cache';
import { itemsToAssetImports } from '../src/core/import/rv-import-asset';
import { withLegacyImportDefaults } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { editorImportCadImpl, editorImportGlbImpl } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { McpEditorTools } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import type { CadImportResult } from '../src/core/editor/rv-cad-provider';
import type { RVViewer } from '../src/core/rv-viewer';

vi.mock('../src/core/hmi/rv-bind-queue', () => ({ whenDocumentSettled: async () => {} }));
afterEach(() => { vi.restoreAllMocks(); });

const ctx = {} as CommandContext;

describe('closeMeshes command defaults (plan-783)', () => {
  it('resolveArgs records the resolved value: absent = ON, explicit false kept', () => {
    expect(editorImportCadImpl.resolveArgs!(ctx, { relPath: 'a/b.step' })).toEqual({ relPath: 'a/b.step', quality: 'standard', closeMeshes: true });
    expect(editorImportCadImpl.resolveArgs!(ctx, { relPath: 'b.step', closeMeshes: false })).toMatchObject({ closeMeshes: false });
    expect(editorImportGlbImpl.resolveArgs!(ctx, { relPath: 'x.glb', closeMeshes: true } as never)).toEqual({ relPath: 'x.glb' });
  });

  it('a legacy macro line without closeMeshes replays OFF; recorded lines and other commands are untouched', () => {
    const legacy = { relPath: 'a.step', quality: 'standard' };
    expect(withLegacyImportDefaults('editor.importCad', legacy)).toEqual({ ...legacy, closeMeshes: false });
    expect(legacy).toEqual({ relPath: 'a.step', quality: 'standard' }); // stored line not rewritten
    expect(withLegacyImportDefaults('editor.importGlb', { relPath: 'x.glb' })).toEqual({ relPath: 'x.glb' });
    expect(withLegacyImportDefaults('editor.importCad', { relPath: 'a.step', closeMeshes: true })).toMatchObject({ closeMeshes: true });
    expect(withLegacyImportDefaults('editor.kinematize', { paths: 'a' })).toEqual({ paths: 'a' });
  });

  it('itemsToAssetImports stamps the request only when asked and only on STEP units', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    const stepCad = { File: 'part.step', Sha256: 'x', Quality: 'standard', ImportScaleFactor: 1, ZIsUpVector: false };
    const step = { kind: 'glb' as const, bytes, suggestedName: 'part', cadlink: stepCad } as never;
    const glb = { kind: 'glb' as const, bytes, suggestedName: 'part.glb' };
    const [on] = await itemsToAssetImports([step], { closeMeshes: true });
    const [off] = await itemsToAssetImports([step]);
    const [nonStep] = await itemsToAssetImports([glb], { closeMeshes: true });
    expect(on.cadlink.CloseMeshes).toBe(1);
    expect('CloseMeshes' in off.cadlink).toBe(false);
    expect('CloseMeshes' in nonStep.cadlink).toBe(false);
    expect('MergePrimitives' in on.cadlink).toBe(false);
  });
});

describe('closedWeld capability of an import item (plan-2629 D16)', () => {
  it('stamps the request on an item that declares closedWeld (e.g. a SolidWorks part), never without the option', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    const swCad = { File: 'bracket.sldprt', Sha256: 'y', Quality: 'standard', ImportScaleFactor: 0.001, ZIsUpVector: false };
    const sw = { kind: 'glb' as const, bytes, suggestedName: 'bracket', cadlink: swCad, closedWeld: true };
    const swUndeclared = { kind: 'glb' as const, bytes, suggestedName: 'bracket', cadlink: swCad };
    const [on] = await itemsToAssetImports([sw], { closeMeshes: true });
    const [off] = await itemsToAssetImports([sw]);
    const [undeclared] = await itemsToAssetImports([swUndeclared], { closeMeshes: true });
    expect(on.cadlink.CloseMeshes).toBe(1);
    expect(on.cadlink.File).toBe('bracket.sldprt');
    expect('CloseMeshes' in off.cadlink).toBe(false);
    // Without the capability only the legacy STEP file-name rule applies — the core keeps no format list.
    expect('CloseMeshes' in undeclared.cadlink).toBe(false);
  });
});

describe('CAD-GLB cache closed token (plan-783)', () => {
  it('leaves legacy keys bit-identical and appends .closed<n> after the converter token', () => {
    expect(cadGlbFileName('abc', 'standard')).toBe(cadGlbFileName('abc', 'standard', undefined, 0));
    expect(cadGlbFileName('abc', 'standard', 'connect')).toMatch(/\.abc\.standard\.connect\.glb$/);
    expect(cadGlbFileName('abc', 'standard', 'connect', 1)).toMatch(/\.abc\.standard\.connect\.closed1\.glb$/);
    expect(cadGlbFileName('abc', 'standard', undefined, 1)).toMatch(/\.abc\.standard\.closed1\.glb$/);
    expect(cadGlbFileName('abc', 'standard', 'browser', 2)).toMatch(/\.abc\.standard\.closed2\.glb$/);
    expect(cadGlbFileName('abc', 'standard', 'connect', 1)).not.toBe(cadGlbFileName('abc', 'standard', 'connect'));
  });
});

describe('editor.importCad welds every source whose result declares closedWeld (plan-2636 F4, R1)', () => {
  /** The real MCP method; only file access, editor activation and the provider are seams. */
  async function run(name: string, closedWeld: boolean | undefined, closeMeshes: boolean) {
    const viewer = { features: { ensure: vi.fn(async () => {}) } } as unknown as RVViewer;
    const tools = new McpEditorTools(() => viewer);
    const cadlink = { File: name, Sha256: 's', Quality: 'standard', ImportScaleFactor: 0.001, ZIsUpVector: true };
    const result: CadImportResult = { glb: new ArrayBuffer(0), cadlink, ...(closedWeld === undefined ? {} : { closedWeld }) };
    const doc = { importCad: vi.fn(async (_r: CadImportResult) => 'Root') };
    const seams = tools as unknown as { _ctx(): unknown; _load(): Promise<unknown>; _readProjectFile(): Promise<unknown> };
    vi.spyOn(seams, '_ctx').mockReturnValue({ viewer, doc });
    vi.spyOn(seams, '_load').mockResolvedValue({
      cadProvider: { getCadProvider: () => ({ importFile: async () => result }), cadFormatOfName: (n: string) => n.split('.').pop() },
      importAsset: { isStepFileName: (n: string) => /\.(stp|step)$/i.test(n) },
    });
    vi.spyOn(seams, '_readProjectFile').mockResolvedValue({ name, bytes: new ArrayBuffer(4) });
    expect(JSON.parse(await tools.importCad(name, 'standard', closeMeshes))).toMatchObject({ ok: true, rootPath: 'Root' });
    return doc.importCad.mock.calls[0][0].cadlink;
  }

  it.each(['part.step', 'bracket.sldprt', 'plate.igs'])('%s with closedWeld: welded with closeMeshes, never without', async (name) => {
    expect((await run(name, true, true)).CloseMeshes).toBe(1);
    expect('CloseMeshes' in await run(name, true, false)).toBe(false);
  });

  it.each([['part.step', undefined], ['part.jt', undefined], ['bracket.sldprt', false]] as const)(
    '%s without the capability (closedWeld %s) is not welded — no file-name rule on the MCP path', async (name, closedWeld) => {
      expect('CloseMeshes' in await run(name, closedWeld, true)).toBe(false);
    });
});
