// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureMUDataCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-mu-data-tools';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandClassOf, callClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

vi.mock('../src/core/hmi/rv-command-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({
  installMcpDialogPolicy: vi.fn(async () => () => []),
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  vi.restoreAllMocks(); setRemoteOwnershipActive(false); resetProblemsForTests();
});

function world() {
  setRemoteOwnershipActive(false);
  const store = new MUDataStore(); cleanups.push(() => store.clear());
  store.initialize(42, { Fields: [
    { Name: 'Code', Type: 'Text', Default: 'initial', ShowOnLabel: true },
    { Name: 'Count', Type: 'Int', Default: 1, ShowOnLabel: false },
    { Name: 'Weight', Type: 'Float', Default: 2.5, ShowOnLabel: false },
    { Name: 'Accepted', Type: 'Bool', Default: false, ShowOnLabel: false },
  ] });
  const handle = { store, active: true };
  let installed = false;
  const viewer = { getPlugin: (id: string) => installed && id === 'mu-data-runtime' ? { handle } : undefined,
    modes: { activeMode: 'hmi' } } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  const load = vi.fn(async () => ({ activate: () => { installed = true; } }));
  features.define({ id: 'mu-data', label: 'MU data', origin: 'core',
    activation: ['command:mu.data', 'command:mu.data.set'], load });
  Object.assign(viewer, { features });
  ensureMUDataCommandsRegistered();
  const tools = new McpCommandTools(() => viewer);
  return { store, viewer, handle, features, load, tools,
    query: async (args: unknown) => JSON.parse(await tools.webQuery('mu.data', JSON.stringify(args))),
    set: async (field: string, value: unknown) => JSON.parse(await tools.webExecute('mu.data.set', JSON.stringify({ muId: 42, field, valueJson: JSON.stringify(value) }))),
  };
}

describe('MU data commands (plan-2328 phase 4)', () => {
  it('returns JSON null for declared unset fields, preserves unknown-field errors and validates writes by metadata', async () => {
    const h = world();
    h.store.initialize(42, { Fields: [{ Name: 'Pending', Type: 'Int', Default: null, ShowOnLabel: true }] });
    expect(await h.query({ muId: 42, field: 'Pending' })).toMatchObject({ ok: true, value: { value: null } });
    expect(await h.query({ muId: 42 })).toMatchObject({ ok: true, value: { fields: [{ name: 'Pending', type: 'Int', value: null }] } });
    const document = await h.query({ muId: 42 });
    expect(document).toMatchObject({ ok: true, value: { muId: 42 } });
    expect(document.value.data).toEqual({});
    expect(JSON.stringify(await h.query({ muId: 42, field: 'Missing' }))).toContain('mu-data-unknown-field');
    expect(JSON.stringify(await h.set('Pending', 'wrong'))).toContain('mu-data-type-mismatch');
    expect(await h.set('Pending', 0)).toMatchObject({ ok: true, value: { value: 0 } });
    expect(h.store.get(42, 'Pending')).toBe(0);
  });

  it('discovers descriptors through the normal bootstrap before feature activation', async () => {
    const registry = new CommandRegistry(); ensureQueryCommandsRegistered(registry);
    expect(registry.get('mu.data')).toMatchObject({ readOnly: true, toolClass: 'read', argsSchema: { muId: 'number', field: 'string' } });
    expect(registry.get('mu.data.set')).toMatchObject({ readOnly: false, toolClass: 'edit', argsSchema: { muId: 'number', field: 'string', valueJson: 'string' } });
    expect(registry.get('mu.data.set')?.macro).not.toBe(true);
    expect(registry.get('mu.data.set')?.undoLabel).toBeUndefined();
    const h = world();
    expect(h.features.isActive('mu-data')).toBe(false);
    expect(h.load).not.toHaveBeenCalled();
    const list = JSON.parse(await h.tools.webCommands('mu.data'));
    expect(JSON.stringify(list)).toContain('mu.data.set');
    expect(h.load).not.toHaveBeenCalled();
    expect(await h.query({ muId: 42, field: 'Code' })).toMatchObject({ ok: true, value: { muId: 42, field: 'Code', value: 'initial' } });
    expect(await h.query({ muId: 42, field: 'Code' })).toMatchObject({ ok: true, value: { muId: 42, path: 'Code', value: 'initial' } });
    expect(h.features.isActive('mu-data')).toBe(true);
    expect(h.load).toHaveBeenCalledTimes(1);
    expect(await h.query({ muId: 42 })).toMatchObject({ ok: true, value: { fields: [
      { name: 'Code', type: 'Text', value: 'initial' }, { name: 'Count', type: 'Int', value: 1 },
      { name: 'Weight', type: 'Float', value: 2.5 }, { name: 'Accepted', type: 'Bool', value: false },
    ] } });
    expect(await h.query({ muId: 42 })).toMatchObject({ ok: true, value: { data: {
      Code: 'initial', Count: 1, Weight: 2.5, Accepted: false,
    } } });
  });

  it('rejects mu.data.set at the read-only door before loading or writing', async () => {
    const h = world(); const write = vi.spyOn(h.store, 'set');
    expect(JSON.parse(await h.tools.webQuery('mu.data.set', JSON.stringify({ muId: 42, field: 'Code', valueJson: '"blocked"' }))))
      .toMatchObject({ ok: false, kind: 'not-read-only', use: 'web_execute' });
    expect(write).not.toHaveBeenCalled(); expect(h.load).not.toHaveBeenCalled();
  });

  it('activates from the write command and preserves each scalar type and writer identity', async () => {
    const h = world(); const changes: string[] = [];
    cleanups.push(h.store.onChange((_id, _field, _value, writer) => changes.push(writer)));
    for (const [field, value] of [['Code', 'new'], ['Count', 8], ['Weight', 1.25], ['Accepted', true]] as const) {
      expect(await h.set(field, value)).toMatchObject({ ok: true, value: { muId: 42, field, value }, recorded: false });
      expect(h.store.get(42, field)).toBe(value);
    }
    expect(h.load).toHaveBeenCalledTimes(1);
    expect(changes).toEqual(Array(4).fill('mcp:mu.data.set'));
  });

  it.each(['path', 'field'] as const)('keeps legacy fields alongside new results for single-segment %s arguments', async (key) => {
    const h = world();
    for (const path of ['Code', '["Code"]']) {
      const write = JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 42, [key]: path, valueJson: '"updated"' })));
      expect(write).toMatchObject({ ok: true, value: { muId: 42, field: path, value: 'updated' }, recorded: false });
      expect(write.value).toMatchObject({ muId: 42, path, ok: true });
      const read = await h.query({ muId: 42, [key]: path });
      expect(read).toMatchObject({ ok: true, value: { muId: 42, field: path, value: 'updated' } });
      expect(read.value).toMatchObject({ muId: 42, path, value: 'updated' });
    }
  });

  it.each(['path', 'field'] as const)('omits legacy field for multi-segment %s arguments and retains the written value', async (key) => {
    const h = world();
    h.store.initialize(42, { Fields: [], Data: '{"order":{"items":[{"id":"initial"}]}}' });
    const path = 'order.items[0].id';
    const write = JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 42, [key]: path, valueJson: '"updated"' })));
    expect(write).toMatchObject({ ok: true, value: { muId: 42, path, ok: true } });
    expect(write.value).toHaveProperty('value', 'updated');
    expect(write.value).not.toHaveProperty('field');
    const read = await h.query({ muId: 42, [key]: path });
    expect(read).toMatchObject({ ok: true, value: { muId: 42, path, value: 'updated' } });
    expect(read.value).not.toHaveProperty('field');
    const document = await h.query({ muId: 42 });
    expect(document.value).toEqual({ muId: 42, data: { order: { items: [{ id: 'updated' }] } }, fields: [] });
  });

  it('uses the explicit path for the legacy echo when both argument names are supplied', async () => {
    const h = world();
    const args = { muId: 42, path: 'Code', field: 'Count' };
    expect(await h.query(args)).toMatchObject({ ok: true, value: { field: 'Code', path: 'Code', value: 'initial' } });
    const write = JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ ...args, valueJson: '"updated"' })));
    expect(write).toMatchObject({ ok: true, value: { field: 'Code', value: 'updated' } });
    expect(write.value).toMatchObject({ muId: 42, path: 'Code', ok: true });
    expect(h.store.get(42, 'Count')).toBe(1);
  });

  it('omits legacy field for the root path and retains the written document', async () => {
    const h = world();
    h.store.initialize(42, { Fields: [], Data: '{}' });
    const value = { order: { id: 'updated' } };
    const write = JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 42, path: '', valueJson: JSON.stringify(value) })));
    expect(write).toMatchObject({ ok: true, value: { muId: 42, path: '', ok: true } });
    expect(write.value).toHaveProperty('value', value);
    expect(write.value).not.toHaveProperty('field');
    const read = await h.query({ muId: 42, path: '' });
    expect(read).toMatchObject({ ok: true, value: { muId: 42, path: '', value } });
    expect(read.value).not.toHaveProperty('field');
  });

  it.each([['Count', 1.5], ['Count', '2'], ['Weight', '2.5'], ['Accepted', 1], ['Code', 'x'.repeat(257)], ['Code', null], ['Code', {}]])(
    'returns store type errors and retains the old value for %s', async (field, value) => {
      const h = world(); const before = h.store.get(42, field as string);
      expect(await h.set(field as string, value)).toMatchObject({ ok: false, error: expect.stringContaining('mu-data-type-mismatch') });
      expect(h.store.get(42, field as string)).toBe(before);
      expect(getProblems().map(p => p.code)).toContain('mu-data-type-mismatch');
    });

  it('reports unknown fields, malformed args and inactive/follower writes', async () => {
    const h = world();
    expect(await h.query({ muId: 42, field: 'Missing' })).toMatchObject({ ok: false, error: expect.stringContaining('mu-data-unknown-field') });
    expect(await h.set('Missing', 1)).toMatchObject({ ok: false, error: expect.stringContaining('mu-data-unknown-field') });
    expect(await h.query({ muId: '42', field: 'Code' })).toMatchObject({ ok: false, kind: 'disabled' });
    expect(JSON.parse(await h.tools.webExecute('mu.data.set', '{"muId":42,"field":"Code","valueJson":"{"}')))
      .toMatchObject({ ok: false, kind: 'disabled' });
    h.handle.active = false;
    expect(await h.set('Count', 2)).toMatchObject({ ok: false, error: expect.stringContaining('active continuous simulation') });
    h.handle.active = true; setRemoteOwnershipActive(true);
    expect(await h.set('Count', 2)).toMatchObject({ ok: false, error: expect.stringContaining('local ownership') });
    expect(await h.query({ muId: 42, field: 'Count' })).toMatchObject({ ok: true, value: { value: 1 } });
  });

  it('classifies read/edit directly, wrapped and in mixed batches', () => {
    world();
    const classify = (id: string) => { const descriptor = commandRegistry.get(id); return descriptor && commandClassOf(descriptor); };
    expect(classify('mu.data')).toBe('read'); expect(classify('mu.data.set')).toBe('edit');
    expect(callClassOf('web_query', { command: 'mu.data' }, classify, () => undefined, 'edit')).toBe('read');
    expect(callClassOf('web_execute', { kwargs: '{"command":"mu.data.set"}' }, classify, () => undefined, 'edit')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [{ command: 'mu.data' }, { command: 'mu.data.set' }] }, classify, () => undefined, 'edit')).toBe('edit');
  });
});
