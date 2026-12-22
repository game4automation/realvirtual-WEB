// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eagerGraph, norm, REPO_ROOT } from './helpers/static-import-graph';
import { createEditorCommandDescriptors } from '../src/core/hmi/editor-command-descriptors';
import { createMechanismCommandDescriptors } from '../src/core/hmi/mechanism-command-descriptors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { describe, expect, it } from 'vitest';
describe('parameter editor architecture', () => {
  it('keeps blueprint command, draft and report implementations outside the startup import graph', () => {
    const graph = [...eagerGraph(resolve(REPO_ROOT, 'src/main.ts'))].map(norm);
    expect(graph.some(p => /\/rv-blueprint-(commands|draft|report)\.ts$/.test(p))).toBe(false);
  });
  it('keeps draft/accept lazy, with a read-only report and unavailable community descriptors', async () => {
    const load = async () => ({ impls: {} });
    const all = [...createEditorCommandDescriptors({ available: false, load }),
      ...createMechanismCommandDescriptors({ available: false, load })];
    const reg = new CommandRegistry(); for (const d of all) reg.register(d);
    const draft = reg.get('editor.parametricDraft')!, accept = reg.get('editor.parametricAccept')!, report = reg.get('parametric.draftReport')!;
    expect(draft.macro).not.toBe(true); expect(draft.undoLabel).toBeUndefined();
    expect(accept).toMatchObject({ macro: true, undoLabel: 'Accept parametric blueprint', scope: 'editor' });
    expect(report).toMatchObject({ readOnly: true, scope: 'none' }); expect(report.macro).not.toBe(true);
    for (const d of [draft, accept, report]) {
      expect(d.eagerImpl).toBeUndefined(); expect(d.mcp).toBeUndefined();
      expect(commandClassOf(d)).toBe(d.readOnly ? 'read' : 'edit');
      expect(await reg.execute(d.id, {}, { origin: 'mcp' })).toMatchObject({ ok: false, kind: 'unavailable' });
    }
  });
  it('exposes the addressed edit through the generic MCP command door with editor guards', () => {
    const descriptors = createEditorCommandDescriptors({ available: true, load: async () => ({ impls: {} }) });
    const d = descriptors.find(d => d.id === 'editor.setParametricParams')!;
    expect(d.scope).toBe('editor'); expect(d.toolClass).toBe('edit');
    expect(d.readOnly).toBe(false);
    expect(d.argsSchema).toEqual({ address: 'string', values: 'string' });
    expect(d.undoLabel).toBe('Set family parameters');
  });
  it('composes standard editors and has no persistence bypass', () => {
    const source = readFileSync(new URL('../src/core/hmi/rv-parametric-params-editor.tsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/<input\b|<Slider\b|persistFieldOp|updateOverlayField/);
  });
  it('the inspector dispatches the asset command and lazy loads its editor', () => {
    const source = readFileSync(new URL('../src/core/hmi/rv-parametric-values-editor.tsx', import.meta.url), 'utf8');
    expect(source).toContain("'editor.setParametricParams'");
    expect(source).not.toContain('await m.regenerateParametric');
    expect(source).toContain("lazy(() => import('./rv-parametric-params-editor')");
  });
});
