// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2700 P1 / D3 — the ui.preview.* descriptors are open and ALWAYS registered
 * (contract-tier-boundary 6). Off the dev server, and on it without the internal
 * implementation, each one answers "unavailable" with its reason — never "unknown".
 * web_query refuses apply/toggle/clear before they run and accepts list
 * (commands-mcp 5); CONNECT classes are edit/read, directly, wrapped and in
 * mixed batches (strictest class, commands-mcp 7). No undo, no macro line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  UI_PREVIEW_COMMAND_IDS, UI_PREVIEW_UNAVAILABLE_REASON, createUiPreviewCommandDescriptors,
  ensureUiPreviewCommandsRegistered,
} from '../src/core/hmi/ui-preview-command-descriptors';
import { callClassOf, commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

vi.mock('../src/core/hmi/rv-command-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({
  installMcpDialogPolicy: vi.fn(async () => () => []),
}));

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
const WRITES = ['ui.preview.apply', 'ui.preview.toggle', 'ui.preview.clear'] as const;
const ARGS: Record<string, unknown> = { 'ui.preview.apply': { variant: 'a' } };

describe('ui.preview.* descriptors (plan-2700 D3)', () => {
  it('declares four commands: three runtime writes without undo/macro, one read-only query', () => {
    const ds = createUiPreviewCommandDescriptors(false);
    expect(ds.map((d) => d.id)).toEqual([...UI_PREVIEW_COMMAND_IDS]);
    for (const d of ds) {
      expect(d.unavailableReason).toBe(UI_PREVIEW_UNAVAILABLE_REASON);
      expect(d.macro).toBe(false);
      expect(d.undoLabel).toBeUndefined();
      expect(d.scope).toBe('none');
      expect(d.readOnly).toBe(d.id === 'ui.preview.list');
    }
    expect(ds.find((d) => d.id === 'ui.preview.apply')!.argsSchema).toEqual({ variant: 'string' });
    expect(UI_PREVIEW_UNAVAILABLE_REASON).toBe('Design preview is available on the dev server only.');
  });

  it('is available only on the dev server', () => {
    expect(createUiPreviewCommandDescriptors(false).every((d) => !d.available)).toBe(true);
    expect(createUiPreviewCommandDescriptors(true).every((d) => d.available)).toBe(true);
    // The node test run has no __RV_SERVE_INFO__ define: a build.
    expect(createUiPreviewCommandDescriptors().every((d) => !d.available)).toBe(true);
  });

  it('off the dev server the implementation loader is never asked (nothing private loads to say no)', async () => {
    const load = vi.fn(async () => null);
    for (const d of createUiPreviewCommandDescriptors(false, load)) expect(await d.impl()).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('registration is idempotent per registry', () => {
    const r = new CommandRegistry();
    ensureUiPreviewCommandsRegistered(r);
    ensureUiPreviewCommandsRegistered(r);
    expect(r.list().filter((d) => d.id.startsWith('ui.preview.')).map((d) => d.id)).toEqual([...UI_PREVIEW_COMMAND_IDS]);
  });
});

describe('dispatch answers "unavailable" with the reason, never "unknown" (tier-boundary 6)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { cleanups.splice(0).forEach((c) => c()); });

  it.each([false, true])('devServer=%s, no internal implementation', async (dev) => {
    const r = new CommandRegistry();
    r.attachViewer(viewer);
    for (const d of createUiPreviewCommandDescriptors(dev)) cleanups.push(r.register(d));
    for (const id of UI_PREVIEW_COMMAND_IDS) {
      const res = await r.execute(id, ARGS[id] ?? {}, { origin: 'mcp' });
      expect(res, id).toMatchObject({ ok: false, kind: 'unavailable', reason: UI_PREVIEW_UNAVAILABLE_REASON });
    }
  });
});

describe('MCP doors and CONNECT classes', () => {
  let tools: import('../src/plugins/mcp-bridge/rv-mcp-command-tools').McpCommandTools;
  const parse = async (p: Promise<string>) => JSON.parse(await p);

  beforeEach(async () => {
    const { McpCommandTools } = await import('../src/plugins/mcp-bridge/rv-mcp-command-tools');
    tools = new McpCommandTools(() => undefined);
    const attach = commandRegistry.attachViewer.bind(commandRegistry);
    vi.spyOn(commandRegistry, 'attachViewer').mockImplementation((v) => attach(v ?? viewer));
    commandRegistry.attachViewer(viewer);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    commandRegistry.attachViewer(undefined);
  });

  it('the production bootstrap registers all four for discovery and for calls', async () => {
    const bootstrap = await import('../src/plugins/mcp-bridge/rv-mcp-command-bootstrap');
    bootstrap.ensureDiscoverCommandsRegistered();
    bootstrap.ensureCallCommandsRegistered();
    for (const id of UI_PREVIEW_COMMAND_IDS) expect(commandRegistry.get(id), id).toBeDefined();
    const src = readFileSync(resolve(__dirname, '../src/plugins/mcp-bridge/rv-mcp-command-bootstrap.ts'), 'utf8');
    expect(src.match(/ensureUiPreviewCommandsRegistered\(\);/g)).toHaveLength(2);
  }, 120_000);

  it('web_execute answers unavailable with the reason; web_query refuses the writes and runs list', async () => {
    ensureUiPreviewCommandsRegistered(commandRegistry);
    for (const id of WRITES) {
      const ex = await parse(tools.webExecute(id, JSON.stringify(ARGS[id] ?? {})));
      expect(ex, id).toMatchObject({ ok: false, kind: 'unavailable' });
      expect(JSON.stringify(ex)).toContain(UI_PREVIEW_UNAVAILABLE_REASON);
      expect(await parse(tools.webQuery(id, JSON.stringify(ARGS[id] ?? {}))), id)
        .toMatchObject({ ok: false, kind: 'not-read-only', use: 'web_execute' });
    }
    const list = await parse(tools.webQuery('ui.preview.list', '{}'));
    expect(list).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(JSON.stringify(list)).toContain(UI_PREVIEW_UNAVAILABLE_REASON);
    expect(list.kind).not.toBe('unknown');
  });

  it('classes: edit for apply/toggle/clear, read for list; direct, wrapped and in batches', () => {
    const ds = new Map(createUiPreviewCommandDescriptors(false).map((d) => [d.id, d]));
    const classify = (id: string) => { const d = ds.get(id); return d && commandClassOf(d); };
    for (const id of WRITES) {
      expect(commandClassOf(ds.get(id)!)).toBe('edit');
      const step = { command: id, args: ARGS[id] ?? {} };
      expect(callClassOf('web_execute', step, classify, () => undefined, 'file')).toBe('edit');
      expect(callClassOf('web_execute', { kwargs: JSON.stringify(step) }, classify, () => undefined, 'file')).toBe('edit');
      expect(callClassOf('web_batch', { steps: [{ command: 'ui.preview.list', args: {} }, step] }, classify, () => undefined, 'file')).toBe('edit');
    }
    expect(commandClassOf(ds.get('ui.preview.list')!)).toBe('read');
    expect(callClassOf('web_query', { command: 'ui.preview.list', args: {} }, classify, () => undefined, 'file')).toBe('read');
    expect(callClassOf('web_batch', { steps: [{ command: 'ui.preview.list', args: {} }] }, classify, () => undefined, 'file')).toBe('read');
    // Strictest class wins in a mixed batch with a stricter command.
    const mixed = (id: string) => (id === 'document.delete' ? 'destructive' : classify(id));
    expect(callClassOf('web_batch', { steps: [{ command: 'ui.preview.clear', args: {} }, { command: 'document.delete', args: {} }] }, mixed, () => undefined, 'file')).toBe('destructive');
  });
});

describe('with the internal implementation (plan-2700 P2, dev server; D13 gated import)', () => {
  it('the dev-server descriptors run the loaded body; without one they answer unavailable', async () => {
    const r = new CommandRegistry();
    r.attachViewer(viewer);
    const loaded: string[] = [];
    const load = async (id: string) => { loaded.push(id); return { enabled: () => true as const, run: () => ({ ran: id }) }; };
    for (const d of createUiPreviewCommandDescriptors(true, load as never)) r.register(d);
    expect(await r.execute('ui.preview.apply', { variant: 'a' }, { origin: 'mcp' })).toMatchObject({ ok: true, value: { ran: 'ui.preview.apply' } });
    expect(await r.execute('ui.preview.list', {}, { origin: 'mcp' })).toMatchObject({ ok: true, value: { ran: 'ui.preview.list' } });
    expect(loaded).toEqual(['ui.preview.apply', 'ui.preview.list']);
  });

  it('off the dev server the loader is never asked', async () => {
    const load = vi.fn(async () => ({ enabled: () => true as const, run: () => 1 }));
    const r = new CommandRegistry();
    r.attachViewer(viewer);
    for (const d of createUiPreviewCommandDescriptors(false, load as never)) r.register(d);
    for (const id of UI_PREVIEW_COMMAND_IDS) {
      expect(await r.execute(id, {}, { origin: 'mcp' })).toMatchObject({ ok: false, kind: 'unavailable', reason: UI_PREVIEW_UNAVAILABLE_REASON });
    }
    expect(load).not.toHaveBeenCalled();
  });

  it('the production loader reaches private code only through the __RV_INTERNAL__-gated import, on the dev server', () => {
    const text = readFileSync(resolve(__dirname, '../src/core/hmi/ui-preview-command-descriptors.ts'), 'utf8');
    expect(text).toContain("RV_SERVE_INFO !== null && typeof __RV_INTERNAL__ !== 'undefined' && __RV_INTERNAL__");
    expect(text).toContain("import('@rv-private/plugins/design-lab/command-entry')");
    expect(text).not.toMatch(/^import [^;]*@rv-private/m);
    expect(text).not.toMatch(/export function register[A-Z]/);
  });
});
