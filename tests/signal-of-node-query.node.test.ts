// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createQueryCommandDescriptors, ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { activate, SelectionSignalsPlugin } from '../src/features/selection-signals.body';
import type { PluginContext } from '../src/core/rv-plugin-context';
import { defineSelectionSignalsFeature } from '../src/features/selection-signals.register';
import type { FeatureDefinition, FeatureLoader } from '../src/core/rv-feature-loader';
import { nodeSignalsFixture } from './helpers/node-signals-fixture';

vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({ installMcpDialogPolicy: vi.fn(async () => () => []) }));
vi.mock('../src/core/hmi/use-signal-usages', () => ({ ensureSignalUsageWiring: vi.fn(viewer => viewer.signalUsage) }));

const cleanups: Array<() => void> = [];
const fixtures: ReturnType<typeof nodeSignalsFixture>[] = [];
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['hierarchy.selectionSignals']));
afterEach(() => {
  for (const off of cleanups.splice(0)) off();
  for (const f of fixtures.splice(0)) f.signalUsage.dispose();
  commandRegistry.attachViewer(undefined);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function fixture() {
  const f = nodeSignalsFixture(); fixtures.push(f);
  const station = f.add('Station', f.root, { LayoutObject: {} });
  f.add('Part', station);
  f.signal('Run', station); f.signal('Mode', station, 'Mode', 'PLCInputInt');
  let selection = ['Scene/Station/Part'];
  const ensure = vi.fn(async () => {});
  Object.assign(f.viewer, { features: { ensure }, selectionManager: { getSnapshot: () => ({ selectedPaths: selection }) } });
  const tools = new McpCommandTools(() => f.viewer);
  return { ...f, tools, ensure, select: (paths: string[]) => { selection = paths; } };
}
function register() {
  const descriptor = createQueryCommandDescriptors({ privateAvailable: false }).find(d => d.id === 'signal.ofNode')!;
  cleanups.push(commandRegistry.register(descriptor));
  return descriptor;
}

describe('signal.ofNode through web_query (T4)', { timeout: 30_000 }, () => {
  it('is read-only, scope none, never a macro, and declares path, placement promotion and limit', () => {
    const descriptor = register();
    expect(descriptor).toMatchObject({ readOnly: true, scope: 'none', macro: false, argsSchema: { path: 'string', rootOfPlacement: 'boolean', limit: 'number' } });
    expect(commandClassOf(descriptor)).toBe('read');
  });

  it('omits the query from the real web_commands response without its gate', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    ensureQueryCommandsRegistered(commandRegistry);
    const f = fixture();
    expect(createQueryCommandDescriptors({ privateAvailable: false }).some(d => d.id === 'signal.ofNode')).toBe(false);
    expect(await f.tools.webCommands('signal.ofNode')).not.toContain('signal.ofNode');
    expect(activate(f.viewer)).toBe(false);
    expect(f.ensure).not.toHaveBeenCalled();
  });

  it('lists the released query and ensures the feature before collecting', async () => {
    register(); const f = fixture();
    expect(await f.tools.webCommands('signal.ofNode')).toContain('signal.ofNode');
    const result = JSON.parse(await f.tools.webQuery('signal.ofNode', '{}'));
    expect(result).toMatchObject({ ok: true, recorded: false, value: {
      selection: 'Scene/Station/Part', anchor: { path: 'Scene/Station/Part', reason: 'node' },
      signals: [], total: 0, truncated: false,
    } });
    expect(f.ensure).toHaveBeenCalledExactlyOnceWith('selection-signals', 'command:signal.ofNode');
  });

  it('only promotes an explicit deep path on request', async () => {
    register(); const f = fixture();
    const path = 'Scene/Station/Part';
    const query = (rootOfPlacement: unknown) => f.tools.webQuery('signal.ofNode', JSON.stringify({ path, rootOfPlacement }));
    expect(JSON.parse(await query(false))).toMatchObject({ ok: true, value: { anchor: { path }, total: 0 } });
    expect(JSON.parse(await query('true'))).toMatchObject({ ok: false });
    f.ensure.mockClear();
    const result = JSON.parse(await query(true));
    expect(result).toMatchObject({ ok: true, recorded: false, value: {
      anchor: { path: 'Scene/Station', reason: 'placement' }, selection: 'Scene/Station/Part',
      signals: [{ name: 'Run', source: 'node', value: false, forced: false }, { name: 'Mode', direction: 'PLCInput', plcType: 'int' }],
      total: 2, truncated: false,
    } });
    expect(f.ensure).toHaveBeenCalledExactlyOnceWith('selection-signals', 'command:signal.ofNode');
  });

  it('keeps the dispatch selection when the selection changes during feature loading', async () => {
    register(); const f = fixture();
    f.ensure.mockImplementation(async () => { f.select([]); });
    const result = JSON.parse(await f.tools.webQuery('signal.ofNode', '{}'));
    expect(result).toMatchObject({ ok: true, value: { selection: 'Scene/Station/Part', anchor: { path: 'Scene/Station/Part' }, total: 0 } });
  });

  it('refuses a stale query when the model root changes during feature loading', async () => {
    register(); const f = fixture();
    f.ensure.mockImplementation(async () => { Object.assign(f.viewer, { currentModelRoot: f.add('Replacement') }); });
    const result = JSON.parse(await f.tools.webQuery('signal.ofNode', '{}'));
    expect(result).toMatchObject({ ok: false, kind: 'stale' });
  });

  it('captures selection before the lazy implementation is loaded', async () => {
    register(); const f = fixture();
    const pending = f.tools.webQuery('signal.ofNode', '{}');
    f.select([]);
    expect(JSON.parse(await pending)).toMatchObject({ ok: true, value: { selection: 'Scene/Station/Part', anchor: { path: 'Scene/Station/Part' }, total: 0 } });
  });

  it('accepts an explicit path, applies limit, and reports total/truncated', async () => {
    register(); const f = fixture(); f.select([]);
    expect(JSON.parse(await f.tools.webQuery('signal.ofNode', JSON.stringify({ path: 'Scene/Station', limit: 1 }))))
      .toMatchObject({ ok: true, value: { selection: 'Scene/Station', signals: [{ name: 'Run' }], total: 2, truncated: true } });
    expect(JSON.parse(await f.tools.webQuery('signal.ofNode', JSON.stringify({ path: 'Scene/Station', limit: 2 }))))
      .toMatchObject({ ok: true, value: { total: 2, truncated: false } });
  });

  it('refuses missing selection/path, unknown nodes and invalid limits with a reason before loading', async () => {
    register(); const f = fixture(); f.select([]);
    expect(JSON.parse(await f.tools.webQuery('signal.ofNode', '{}'))).toMatchObject({ ok: false, kind: 'disabled', error: 'Provide path or select a node' });
    expect(JSON.parse(await f.tools.webQuery('signal.ofNode', '{"path":"absent"}'))).toMatchObject({ ok: false, error: 'Node not found: absent' });
    for (const limit of [0, -1, 1.5]) {
      expect(JSON.parse(await f.tools.webQuery('signal.ofNode', JSON.stringify({ path: 'Scene/Station', limit }))))
        .toMatchObject({ ok: false, error: 'limit must be a positive integer' });
    }
    expect(f.ensure).not.toHaveBeenCalled();
  });

  it('declares a scene-ready feature with a lazy body', () => {
    const definitions: FeatureDefinition[] = [];
    defineSelectionSignalsFeature({ define: (definition: FeatureDefinition) => definitions.push(definition) } as unknown as FeatureLoader);
    expect(definitions).toMatchObject([{ id: 'selection-signals', activation: ['scene:ready'], origin: 'core' }]);
    const f = fixture(); const use = vi.fn(); Object.assign(f.viewer, { use });
    expect(activate(f.viewer)).toBeUndefined();
    expect(use).toHaveBeenCalledWith(expect.objectContaining({ id: 'selection-signals' }), 'core');
  });

  it('registers signal.force/unforce itself, without the MCP bridge (acceptance finding)', () => {
    expect(commandRegistry.get('signal.force')).toBeUndefined();
    const f = fixture(); const plugin = new SelectionSignalsPlugin();
    Object.assign(f.viewer, { on: () => () => {} });
    plugin.init(f.viewer, { events: f.viewer } as unknown as PluginContext);
    cleanups.push(() => plugin.dispose());
    expect(commandRegistry.get('signal.force')).toBeDefined();
    expect(commandRegistry.get('signal.unforce')).toBeDefined();
  });
});
