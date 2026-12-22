// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMUDataCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-mu-data-tools';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandClassOf, callClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';

vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({ installMcpDialogPolicy: vi.fn(async () => () => []) }));

const stores: MUDataStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.clear(); resetProblemsForTests(); setRemoteOwnershipActive(false); });

function world(count = 3) {
  setRemoteOwnershipActive(false);
  const store = new MUDataStore(); stores.push(store);
  for (let id = 0; id < count; id++) store.initialize(id, { Fields: [],
    Data: JSON.stringify({ order: { items: [{ id: id % 2 }], accepted: false, empty: null, text: '0' } }) });
  let installed = false;
  const handle = { store, active: true };
  const viewer = { getPlugin: () => installed ? { handle } : undefined, modes: { activeMode: 'hmi' } } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  const load = vi.fn(async () => ({ activate: () => { installed = true; } }));
  features.define({ id: 'mu-data', label: 'MU data', origin: 'core', activation: ['command:mu.data', 'command:mu.data.set', 'command:mu.data.find'], load });
  Object.assign(viewer, { features }); ensureMUDataCommandsRegistered();
  const tools = new McpCommandTools(() => viewer);
  const query = async (args: unknown) => JSON.parse(await tools.webQuery('mu.data.find', JSON.stringify(args)));
  return { store, tools, load, query };
}

describe('MU data document commands (plan-2396)', () => {
  it.each(['component', 'runtime'])('creates top-level paths through MCP with %s declarations and retains legacy field rejection', async declaration => {
    const h = world(1);
    const field = { Name: 'Code', Type: 'Text' as const, Default: 'initial', ShowOnLabel: false };
    h.store.initialize(0, { Fields: declaration === 'component' ? [field] : [] });
    if (declaration === 'runtime') expect(h.store.declareField('Code', 'Text', 'initial', 'runtime')).toBe(true);
    // MCP accepts text paths; segment arrays belong to the store/script seam.
    for (const path of ['status', '["status"]']) {
      h.store.delete(0, ['status']);
      expect(JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 0, path, valueJson: '"ready"' }))))
        .toMatchObject({ ok: true, value: { ok: true } });
      expect(h.store.get(0, ['status'])).toBe('ready');
      expect(h.store.get(0, 'Code')).toBe('initial');
    }
    expect(JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 0, field: 'unknown', valueJson: '1' }))))
      .toMatchObject({ ok: false, error: expect.stringContaining('mu-data-unknown-field') });
  });

  it('finds through web_query, activates once, and returns total independently of limit', async () => {
    const h = world();
    expect(h.load).not.toHaveBeenCalled();
    expect(await h.query({ path: 'order.items[0].id', limit: 2 })).toMatchObject({ ok: true, value: {
      matches: [{ muId: 0, value: 0 }, { muId: 1, value: 1 }], total: 3, truncated: true,
    } });
    expect(await h.query({ path: 'order.items[0].id', limit: 1000 })).toMatchObject({ ok: true, value: { total: 3, truncated: false } });
    expect(h.load).toHaveBeenCalledTimes(1);
  });

  it('defaults to 100 and rejects limits outside 1..1000 before activation', async () => {
    const h = world(1001);
    for (const limit of [0, -1, 1001, 1.5, '2', null]) expect(await h.query({ path: 'order', limit })).toMatchObject({ ok: false, kind: 'disabled' });
    expect(h.load).not.toHaveBeenCalled();
    const result = await h.query({ path: 'order' });
    expect(result.value.matches).toHaveLength(100);
    expect(result.value).toMatchObject({ total: 1001, truncated: true });
    const maximum = await h.query({ path: 'order', limit: 1000 });
    expect(maximum.value.matches).toHaveLength(1000);
    expect(maximum.value).toMatchObject({ total: 1001, truncated: true });
  });

  it('compares scalars without coercion and finds objects and lists only by presence', async () => {
    const h = world();
    for (const [path, equalsJson, total] of [
      ['order.items[0].id', '0', 2], ['order.items[0].id', '"0"', 0],
      ['order.empty', 'null', 3], ['order.accepted', 'false', 3], ['order.text', '"0"', 3],
    ] as const) expect(await h.query({ path, equalsJson })).toMatchObject({ ok: true, value: { total, truncated: false } });
    for (const path of ['order', 'order.items']) expect(await h.query({ path })).toMatchObject({ ok: true, value: { total: 3 } });
    expect(await h.query({ path: 'order.absent' })).toMatchObject({ ok: true, value: { matches: [], total: 0, truncated: false } });
    for (const equalsJson of ['{}', '[]', '{', '1e999']) expect(await h.query({ path: 'order', equalsJson })).toMatchObject({ ok: false, kind: 'disabled' });
  });

  it('reads and writes paths, the field alias and ID zero, with path taking precedence', async () => {
    const h = world();
    for (const key of ['path', 'field']) {
      expect(JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 0, [key]: 'order.items[0]', valueJson: '{"id":7,"tags":[null,true]}' }))))
        .toMatchObject({ ok: true, value: { muId: 0, path: 'order.items[0]', ok: true }, recorded: false });
      expect(JSON.parse(await h.tools.webQuery('mu.data', JSON.stringify({ muId: 0, [key]: 'order.items[0]' }))))
        .toMatchObject({ ok: true, value: { muId: 0, path: 'order.items[0]', value: { id: 7, tags: [null, true] } } });
    }
    expect(JSON.parse(await h.tools.webQuery('mu.data', '{"muId":0,"path":"order.empty","field":"order.text"}')))
      .toMatchObject({ ok: true, value: { path: 'order.empty', value: null } });
    expect(JSON.parse(await h.tools.webQuery('mu.data', '{"muId":0}'))).toMatchObject({ ok: true, value: { muId: 0, data: { order: { items: [{ id: 7 }] } } } });
    expect(JSON.parse(await h.tools.webExecute('mu.data.set', JSON.stringify({ muId: 0, path: '', valueJson: '{"ready":true}' })))).toMatchObject({ ok: true });
    expect(h.store.get(0, '')).toEqual({ ready: true });
  });

  it('rejects write commands through web_query before activation or writing', async () => {
    const h = world(); const write = vi.spyOn(h.store, 'set');
    expect(JSON.parse(await h.tools.webQuery('mu.data.set', '{"muId":0,"path":"order","valueJson":"null"}')))
      .toMatchObject({ ok: false, kind: 'not-read-only', use: 'web_execute' });
    expect(write).not.toHaveBeenCalled(); expect(h.load).not.toHaveBeenCalled();
    for (const path of ['order..id', '__proto__.x', 'order.items[-1]']) expect(await h.query({ path })).toMatchObject({ ok: false, kind: 'disabled' });
    expect(h.load).not.toHaveBeenCalled();
  });

  it('generates find as read and set as edit, also for wrapped and mixed calls', () => {
    const registry = new CommandRegistry(); ensureMUDataCommandsRegistered(registry);
    const classes = new Map(registry.list().map(d => [d.id, commandClassOf(d)]));
    expect(classes.get('mu.data.find')).toBe('read');
    expect(classes.get('mu.data.set')).toBe('edit');
    const classify = (id: string) => classes.get(id);
    expect(callClassOf('web_query', { command: 'mu.data.find' }, classify, () => undefined, 'edit')).toBe('read');
    expect(callClassOf('web_execute', { kwargs: '{"command":"mu.data.find"}' }, classify, () => undefined, 'edit')).toBe('read');
    expect(callClassOf('web_batch', { steps: [{ command: 'mu.data.find' }, { command: 'mu.data.set' }] }, classify, () => undefined, 'edit')).toBe('edit');
  });
});
