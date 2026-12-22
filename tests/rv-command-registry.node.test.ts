// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-499 §9.1 — the command registry's dispatcher contract.
 *
 * One dispatcher order (unknown → available → guard → lazy impl → identity
 * recheck → visible → enabled → recheck → run → onExecuted), ONE reason for
 * tooltip and tool result, no `run` on refusal, the loading state before the
 * implementation arrives, an early context capture that pins the call to its
 * document, and `details` / `CommandError` for tool-only extras.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  COMMAND_LOADING_REASON,
  CommandError,
  CommandRegistry,
  type CommandDescriptor,
  type CommandImpl,
  type ExecutedEvent,
} from '../src/core/hmi/rv-command-registry';
import { NEEDS_TARGET } from '../src/core/hmi/editor-command-descriptors';
import { ensureConnectionCommandsRegistered } from '../src/core/hmi/connection-commands';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { Object3D } from 'three';
import { setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { FollowerModeError, FOLLOWER_MODE_REASON } from '../src/core/engine/rv-follower-flag';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import {
  ERR_DOCUMENT_CHANGED,
  ERR_EDITOR_ACTIVATING,
  ERR_EDITOR_UNAVAILABLE,
  ERR_NOT_EDITOR,
} from '../src/core/editor/rv-editor-guard-core';

// ─── Fixture ────────────────────────────────────────────────────────────

function fakeViewer(mode = 'editor', selection: string[] = []): RVViewer & { setMode(m: string): void } {
  let active = mode;
  return {
    modes: { get activeMode() { return active; } },
    selectionManager: { getSnapshot: () => ({ selectedPaths: selection }) },
    setMode(m: string) { active = m; },
  } as unknown as RVViewer & { setMode(m: string): void };
}

function fakeDoc(id: string) {
  return { id, whenIdle: async () => {} } as unknown as ActiveAssetContext['doc'];
}

function enterEditor(viewer: RVViewer, docId = 'doc-1'): void {
  setActiveAssetContext({ viewer, doc: fakeDoc(docId) });
}

type Args = { path?: string | null };

interface Probe {
  loader: ReturnType<typeof vi.fn>;
  enabled: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
  desc: CommandDescriptor<Args, { path: string }>;
}

function probeCommand(opts: { available?: boolean; loadGate?: Promise<void>; run?: (a: Args) => unknown } = {}): Probe {
  const enabled = vi.fn((_ctx, a: Args) => (a?.path ? true : { reason: NEEDS_TARGET }));
  const run = vi.fn(async (_ctx, a: Args) => (opts.run ? opts.run(a) : { path: a.path as string }));
  const impl = { enabled, run } as unknown as CommandImpl<Args, { path: string }>;
  const loader = vi.fn(async () => { if (opts.loadGate) await opts.loadGate; return impl; });
  return {
    loader, enabled, run,
    desc: {
      id: 'editor.probe', label: 'Probe', readOnly: false, scope: 'editor',
      available: opts.available ?? true, unavailableReason: ERR_EDITOR_UNAVAILABLE,
      argsSchema: { path: 'string' },
      buttonKey: () => 'qe.probe', impl: loader,
    },
  };
}

beforeEach(() => { setActiveAssetContext(null); });
afterEach(() => { setActiveAssetContext(null); });

describe('mode-dependent authoring bodies', () => {
  function routed() {
    const registry = new CommandRegistry();
    const run = vi.fn((ctx) => ({ mode: ctx.mode, doc: ctx.doc?.id ?? null }));
    const body: CommandImpl<Record<string, unknown>> = { enabled: () => true, run,
      resolveArgs: (ctx, args) => ({ ...args, mode: ctx.mode }) };
    const load = vi.fn(async () => body);
    const dispatcher: CommandImpl<Record<string, unknown>> = { enabled: () => true, run, forContext: load };
    registry.register({ id: 'probe.authoring', label: 'Authoring', scope: 'authoring', readOnly: false,
      macro: true, available: true, unavailableReason: 'unavailable', argsSchema: {}, impl: async () => dispatcher });
    return { registry, run, load };
  }
  it('keeps the editor document gate and passes the editor document only in editor mode', async () => {
    const r = routed(), viewer = fakeViewer('editor');
    expect(await r.registry.execute('probe.authoring', {}, { viewer, origin: 'mcp' })).toMatchObject({ ok: false });
    expect(r.load).not.toHaveBeenCalled(); enterEditor(viewer);
    expect(await r.registry.execute('probe.authoring', {}, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { mode: 'editor', doc: 'doc-1' } });
    viewer.setMode('planner');
    expect(await r.registry.execute('probe.authoring', {}, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { mode: 'planner', doc: null } });
  });
  it('loads before macro resolution and preserves a structured activation refusal', async () => {
    const r = routed(), viewer = fakeViewer('planner');
    expect(await r.registry.prepare('probe.authoring', r.registry.captureContext(viewer), {}, viewer))
      .toMatchObject({ ok: true, resolved: true, args: { mode: 'planner' } });
    r.load.mockRejectedValueOnce(new CommandError('withheld', { gate: 'probe' }, 'unavailable'));
    expect(await r.registry.execute('probe.authoring', {}, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'unavailable', details: { gate: 'probe' } });
    expect(r.run).not.toHaveBeenCalled();
    expect(await r.registry.execute('probe.authoring', {}, { viewer, origin: 'mcp' })).toMatchObject({ ok: true });
  });
  it.each(['execute', 'prepare'] as const)('rejects a mode switch while %s loads a body', async method => {
    const r = routed(), viewer = fakeViewer('planner');
    r.load.mockImplementationOnce(async () => { viewer.setMode('editor'); return { enabled: () => true, run: r.run }; });
    const result = method === 'execute'
      ? await r.registry.execute('probe.authoring', {}, { viewer, origin: 'mcp' })
      : await r.registry.prepare('probe.authoring', r.registry.captureContext(viewer), {}, viewer);
    expect(result).toMatchObject({ ok: false, kind: 'stale' }); expect(r.run).not.toHaveBeenCalled();
  });
});

describe('refusal envelope compatibility', () => {
  it.each(['ui', 'mcp', 'shortcut'] as const)('keeps discovery refused and never runs the action for %s', async origin => {
    const registry = new CommandRegistry(), viewer = fakeViewer('viewer');
    const reason = 'No reachable configuration';
    const run = vi.fn();
    const value = { ok: false, reachable: false, applied: false, refusal: reason };
    const impl: CommandImpl<{}, typeof value> = {
      enabled: () => ({ reason }), run,
      refusalResult: () => ({ ok: true, value }),
    };
    registry.register({ id: 'probe.solve', label: 'Solve', scope: 'none', readOnly: false,
      available: true, unavailableReason: 'Unavailable', argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    const events: ExecutedEvent[] = []; registry.onExecuted(e => events.push(e));
    expect(registry.enabled('probe.solve', {}, viewer)).toEqual({ reason });
    expect(await registry.execute('probe.solve', {}, { viewer, origin })).toEqual({ ok: true, value });
    expect(run).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0].result).toEqual({ ok: true, value });
  });
  it('retains a detailed failure and falls back to the standard refusal when no adapter result applies', async () => {
    const registry = new CommandRegistry(), viewer = fakeViewer('viewer'), run = vi.fn();
    const legacy = { ok: false as const, kind: 'threw' as const, reason: 'Missing target', details: { tier: 'pro' } };
    const impl: CommandImpl<{ legacy: boolean }, unknown> = {
      enabled: () => ({ reason: legacy.reason }), run,
      refusalResult: (_ctx, args) => args.legacy ? legacy : undefined,
    };
    registry.register({ id: 'probe.edit', label: 'Edit', scope: 'none', readOnly: false,
      available: true, unavailableReason: 'Unavailable', argsSchema: { legacy: 'boolean' }, eagerImpl: impl, impl: async () => impl });
    expect(await registry.execute('probe.edit', { legacy: true }, { viewer, origin: 'mcp' })).toEqual(legacy);
    expect(await registry.execute('probe.edit', { legacy: false }, { viewer, origin: 'mcp' }))
      .toEqual({ ok: false, kind: 'disabled', reason: legacy.reason });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('signal.setText runtime command', () => {
  function fixture() {
    const registry = new CommandRegistry();
    ensureSimCommandsRegistered(registry);
    const store = new SignalStore();
    store.register('Code', 'Signals/Code', '', 'PLCInputText');
    store.setTextLimit('Code', 5);
    store.register('Speed', 'Signals/Speed', 12, 'PLCOutputFloat');
    store.register('Running', 'Signals/Running', false, 'PLCOutputBool');
    const viewer = fakeViewer('viewer');
    Object.assign(viewer, { signalStore: store });
    return { registry, store, viewer };
  }

  it.each(['ui', 'mcp', 'shortcut'] as const)('refuses non-text targets with the enabled reason for %s', async origin => {
    const { registry, store, viewer } = fixture();
    expect(registry.get('signal.setText')!.eagerImpl).toBeUndefined();
    expect(registry.enabled('signal.setText', { name: 'Code', value: '' }, viewer))
      .toEqual({ reason: COMMAND_LOADING_REASON });
    await registry.preload(['signal.setText']);
    for (const name of ['Speed', 'Running', 'Missing']) {
      const args = { name, value: '0042' };
      const enabled = registry.enabled('signal.setText', args, viewer);
      expect(enabled).toEqual({ reason: name === 'Missing' ? 'Signal "Missing" not found' : `Signal "${name}" is not a text signal` });
      expect(await registry.execute('signal.setText', args, { origin, viewer })).toEqual({
        ok: false, kind: 'disabled', ...(enabled as { reason: string }),
      });
    }
    expect(store.get('Speed')).toBe(12);
    expect(store.get('Running')).toBe(false);
  });

  it('writes exact strings and empty text, using the store limit without a history or macro step', async () => {
    const { registry, store, viewer } = fixture();
    const descriptor = registry.get('signal.setText')!;
    expect(descriptor).toMatchObject({ scope: 'none', macro: false });
    expect(descriptor.undoLabel).toBeUndefined();
    for (const [value, expected] of [['0042', '0042'], ['  a  ', '  a  '], ['abcd😀', 'abcd'], ['', '']]) {
      expect(await registry.execute('signal.setText', { name: 'Code', value }, { origin: 'mcp', viewer }))
        .toMatchObject({ ok: true, value: { name: 'Code', value: expected } });
      expect(store.get('Code')).toBe(expected);
    }
  });

  it.each([undefined, null, 42, false])('refuses a non-string value %j before writing', async value => {
    const { registry, store, viewer } = fixture();
    expect(await registry.execute('signal.setText', { name: 'Code', value }, { origin: 'mcp', viewer }))
      .toMatchObject({ ok: false, reason: 'value must be a string' });
    expect(store.get('Code')).toBe('');
  });

  it.each([false, true])('checks every asset fan-out target before writing (mixed types: %s)', async mixed => {
    const { registry, store, viewer } = fixture();
    const nodes = new NodeRegistry();
    const instances = [1, 2].map(index => {
      const root = new Object3D();
      root.name = `Copy${index}`;
      const signal = new Object3D();
      signal.name = 'Code';
      const plcType = mixed && index === 2 ? 'PLCOutputFloat' : 'PLCInputText';
      signal.userData.realvirtual = { [plcType]: { Name: 'Code' } };
      root.add(signal);
      nodes.registerNode(root.name, root);
      nodes.registerNode(`${root.name}/Code`, signal);
      store.register(`${root.name}.Code`, `${root.name}/Code`, mixed && index === 2 ? 12 : '', plcType);
      store.setTextLimit(`${root.name}.Code`, index === 1 ? 4 : 8);
      return { root, baked: { assetId: 'Recipe.glb', template: root } };
    });
    Object.assign(viewer, { registry: nodes, bakeRegistry: { instances } });
    const result = await registry.execute('signal.setText', { name: 'Code', value: '0042-tail', asset: 'Recipe' }, { origin: 'mcp', viewer });
    if (mixed) {
      expect(result).toEqual({ ok: false, kind: 'disabled', reason: 'Signal "Copy2.Code" is not a text signal' });
      expect(store.get('Copy1.Code')).toBe('');
      expect(store.get('Copy2.Code')).toBe(12);
    } else {
      expect(result.ok).toBe(true);
      expect(store.get('Copy1.Code')).toBe('0042');
      expect(store.get('Copy2.Code')).toBe('0042-tai');
    }
  });
});

// ─── Dispatcher order ───────────────────────────────────────────────────

describe('CommandRegistry — dispatcher order', () => {
  it('plan-2646 §9.2b maps a real document guard rejection to a serializable refusal', async () => {
    const scene = new Object3D(), root = new Object3D(); root.name = 'Doc'; scene.add(root);
    const placed = new Object3D(); placed.name = 'Placed'; root.add(placed);
    const inner = new Object3D(); inner.name = 'Inner'; placed.add(inner);
    setAssetReference(placed, { assetId: 'synthetic-part' });
    const nodes = new NodeRegistry();
    root.traverse(node => nodes.registerNode(NodeRegistry.computeNodePath(node), node));
    const viewer = fakeViewer('viewer'); Object.assign(viewer, { registry: nodes, currentModelRoot: root });
    const doc = scratchAssetDocument(viewer); doc.suspendAutosave();
    try {
      // Use today's API and catch its actual error. No import of a future error class.
      const error = await doc.applyOp({ id: 'guard-refusal', ts: 1, schemaV: 1, kind: 'deleteNode', nodePath: 'Doc/Placed/Inner' })
        .then(() => undefined, (e: unknown) => e);
      expect.soft(error).toMatchObject({ name: 'ReferenceGuardError', code: 'structural-in-reference', nodePath: 'Doc/Placed/Inner' });
      const reg = new CommandRegistry();
      reg.register({ id: 'probe.guard', label: 'Guard', scope: 'none', readOnly: false,
        available: true, unavailableReason: 'Unavailable', argsSchema: {},
        impl: async () => ({ enabled: () => true, run: () => { throw error; } }),
      });
      for (const origin of ['ui', 'shortcut', 'mcp'] as const) {
        const result = await reg.execute('probe.guard', {}, { viewer, origin });
        expect.soft(result).toEqual({ ok: false, kind: 'refused', reason: (error as Error | undefined)?.message,
          details: { code: 'structural-in-reference', nodePath: 'Doc/Placed/Inner' } });
        // The reference Object3D must never leak into a JSON response.
        expect.soft(JSON.parse(JSON.stringify(result))).toEqual(result);
      }
      expect(doc.document.opCount).toBe(0);
    } finally { doc.dispose(); }
  });

  it.each([
    { error: new CommandError('Command failed', { field: 'name' }), kind: 'threw', reason: 'Command failed', details: { field: 'name' } },
    { error: new CommandError('Domain refused', { code: 'other-domain' }, 'refused'), kind: 'refused', reason: 'Domain refused', details: { code: 'other-domain' } },
    { error: new FollowerModeError(), kind: 'disabled', reason: FOLLOWER_MODE_REASON, details: { code: 'FOLLOWER_MODE' } },
    { error: new Error('Ordinary failure'), kind: 'threw', reason: 'Ordinary failure', details: undefined },
  ])('plan-2646 §9.2b retains existing error mapping: $reason', async ({ error, kind, reason, details }) => {
    const reg = new CommandRegistry();
    reg.register({ id: 'probe.compatibility', label: 'Compatibility', scope: 'none', readOnly: false,
      available: true, unavailableReason: 'Unavailable', argsSchema: {},
      impl: async () => ({ enabled: () => true, run: () => { throw error; } }),
    });
    expect(await reg.execute('probe.compatibility', {}, { viewer: fakeViewer('viewer'), origin: 'mcp' }))
      .toEqual({ ok: false, kind, reason, ...(details ? { details } : {}) });
  });

  it('preserves domain refusal details for cold UI and MCP calls without loading an implementation', async () => {
    const viewer = fakeViewer('viewer'), probe = probeCommand(), registry = new CommandRegistry();
    const refusal = { reason: 'placement-read-only: The inspector is read-only.', details: { kind: 'placement-read-only' } };
    registry.register({ ...probe.desc, scope: 'none', macro: true, mutationRefusal: refusal });
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      expect(registry.enabled(probe.desc.id, { path: 'Cell/Part' }, viewer)).toEqual(refusal);
      for (const origin of ['ui', 'mcp'] as const) {
        expect(await registry.execute(probe.desc.id, { path: 'Cell/Part' }, { viewer, origin }))
          .toEqual({ ok: false, kind: 'disabled', ...refusal });
      }
      expect(probe.loader).not.toHaveBeenCalled();
      expect(probe.run).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it('rechecks the view lock after loading an authoring implementation', async () => {
    const viewer = fakeViewer(); enterEditor(viewer);
    let resume!: () => void;
    const loadGate = new Promise<void>(resolve => { resume = resolve; });
    const probe = probeCommand({ loadGate });
    const registry = new CommandRegistry(); registry.register(probe.desc);
    const pending = registry.execute(probe.desc.id, { path: 'Cell/Part' }, { viewer, origin: 'mcp' });
    expect(probe.loader).toHaveBeenCalledOnce();
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      resume();
      expect(await pending).toMatchObject({ ok: false, reason: 'restricted-view' });
      expect(probe.run).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it('blocks document-changing commands outside the editor scope while allowing runtime commands', async () => {
    const viewer = fakeViewer('viewer');
    const edit = probeCommand(); const runtime = probeCommand();
    const registry = new CommandRegistry();
    registry.register({ ...edit.desc, scope: 'none', macro: true });
    registry.register({ ...runtime.desc, id: 'runtime.probe', scope: 'none' });
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      expect(registry.enabled(edit.desc.id, { path: 'Cell/Part' }, viewer)).toEqual({ reason: 'restricted-view' });
      expect(await registry.execute(edit.desc.id, { path: 'Cell/Part' }, { viewer, origin: 'mcp' }))
        .toMatchObject({ ok: false, reason: 'restricted-view' });
      expect(edit.loader).not.toHaveBeenCalled(); expect(edit.run).not.toHaveBeenCalled();
      expect(await registry.execute('runtime.probe', { path: 'Cell/Part' }, { viewer, origin: 'ui' })).toMatchObject({ ok: true });
      expect(runtime.run).toHaveBeenCalledOnce();
    } finally { release(); }
  });

  it('registers connection.add eagerly and idempotently while keeping its implementation lazy', () => {
    const registry = new CommandRegistry();
    ensureConnectionCommandsRegistered(registry);
    ensureConnectionCommandsRegistered(registry);
    expect(registry.list().map(d => d.id)).toEqual(['connection.add']);
    const descriptor = registry.get('connection.add')!;
    expect(descriptor.eagerImpl).toBeUndefined();
    expect(descriptor).toMatchObject({ scope: 'none', readOnly: false, macro: true, toolClass: 'edit', undoLabel: 'Add connection' });
  });
  it('unavailable answers BEFORE the mode guard and never loads the impl', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand({ available: false });
    reg.register(p.desc);
    const r = await reg.execute('editor.probe', { path: 'A' }, { origin: 'mcp', viewer: fakeViewer('planner') });
    expect(r).toEqual({ ok: false, kind: 'unavailable', reason: ERR_EDITOR_UNAVAILABLE });
    expect(p.loader).not.toHaveBeenCalled();
    expect(p.run).not.toHaveBeenCalled();
  });

  it('guard before impl load: outside the editor → ERR_NOT_EDITOR, loader untouched', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand();
    reg.register(p.desc);
    const r = await reg.execute('editor.probe', { path: 'A' }, { origin: 'mcp', viewer: fakeViewer('planner') });
    expect(r).toEqual({ ok: false, kind: 'invisible', reason: ERR_NOT_EDITOR });
    expect(p.loader).not.toHaveBeenCalled();
  });

  it('activation race: editor mode without active context → ERR_EDITOR_ACTIVATING', async () => {
    const reg = new CommandRegistry();
    reg.register(probeCommand().desc);
    const r = await reg.execute('editor.probe', { path: 'A' }, { origin: 'mcp', viewer: fakeViewer('editor') });
    expect(r).toMatchObject({ ok: false, reason: ERR_EDITOR_ACTIVATING });
  });

  it('unknown id is only for typos', async () => {
    const reg = new CommandRegistry();
    const r = await reg.execute('editor.nope', {}, { origin: 'mcp', viewer: fakeViewer() });
    expect(r).toMatchObject({ ok: false, kind: 'unknown' });
  });

  it('returns the same reason from enabled() and execute(), run never called, onExecuted fires once', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand();
    reg.register(p.desc);
    const viewer = fakeViewer();
    enterEditor(viewer);
    await reg.preload(['editor.probe']);
    const events: ExecutedEvent[] = [];
    reg.onExecuted((e) => events.push(e));

    const tooltip = reg.enabled('editor.probe', { path: null }, viewer);
    const r = await reg.execute('editor.probe', { path: null }, { origin: 'mcp', viewer });

    expect(tooltip).toEqual({ reason: NEEDS_TARGET });
    expect(r).toEqual({ ok: false, kind: 'disabled', reason: NEEDS_TARGET });
    expect(p.run).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: 'editor.probe', origin: 'mcp', buttonKey: 'qe.probe' });
  });

  it('fires onExecuted with origin and result; value passed through', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand();
    reg.register(p.desc);
    const viewer = fakeViewer();
    enterEditor(viewer);
    const events: ExecutedEvent[] = [];
    reg.onExecuted((e) => events.push(e));
    const r = await reg.execute('editor.probe', { path: 'A' }, { origin: 'ui', viewer });
    expect(r).toEqual({ ok: true, value: { path: 'A' } });
    expect(p.run).toHaveBeenCalledTimes(1);
    expect(events.map((e) => [e.origin, e.buttonKey, e.result.ok])).toEqual([['ui', 'qe.probe', true]]);
  });

  it('reports COMMAND_LOADING_REASON before the impl is loaded and the real reason after preload()', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand();
    reg.register(p.desc);
    const viewer = fakeViewer();
    enterEditor(viewer);
    expect(reg.enabled('editor.probe', { path: null }, viewer)).toEqual({ reason: COMMAND_LOADING_REASON });
    await reg.preload(['editor.probe']);
    expect(reg.enabled('editor.probe', { path: null }, viewer)).toEqual({ reason: NEEDS_TARGET });
    expect(reg.enabled('editor.probe', { path: 'A' }, viewer)).toBe(true);
    // _resetForTest drops the loaded impl again.
    reg._resetForTest();
    expect(reg.enabled('editor.probe', { path: 'A' }, viewer)).toEqual({ reason: COMMAND_LOADING_REASON });
  });

  it('identity recheck: the document changes while the impl loads → stale, nothing runs', async () => {
    const reg = new CommandRegistry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p = probeCommand({ loadGate: gate });
    reg.register(p.desc);
    const viewer = fakeViewer();
    enterEditor(viewer, 'doc-1');

    const pending = reg.execute('editor.probe', { path: 'A' }, { origin: 'mcp', viewer });
    enterEditor(viewer, 'doc-2'); // base swap during the slow load
    release();
    const r = await pending;

    expect(r).toEqual({ ok: false, kind: 'stale', reason: ERR_DOCUMENT_CHANGED });
    expect(p.enabled).not.toHaveBeenCalled();
    expect(p.run).not.toHaveBeenCalled();
  });

  it('identity recheck also catches a mode change during the load', async () => {
    const reg = new CommandRegistry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p = probeCommand({ loadGate: gate });
    reg.register(p.desc);
    const viewer = fakeViewer();
    enterEditor(viewer);
    const pending = reg.execute('editor.probe', { path: 'A' }, { origin: 'mcp', viewer });
    viewer.setMode('planner');
    release();
    expect(await pending).toMatchObject({ ok: false, kind: 'stale' });
    expect(p.run).not.toHaveBeenCalled();
  });

  it('early capture (bridge path): a document swapped between capture and execute is stale, same path or not', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand();
    reg.register(p.desc);
    const viewer = fakeViewer('editor', ['A']);
    enterEditor(viewer, 'doc-A');
    const captured = reg.captureContext(viewer);
    expect(captured.handle?.documentKey).toBe('doc-A');
    expect(captured.selection).toEqual(['A']);
    enterEditor(viewer, 'doc-B'); // document B also has a node "A"
    const r = await reg.execute('editor.probe', { path: 'A' }, { origin: 'mcp', viewer, context: captured });
    expect(r).toEqual({ ok: false, kind: 'stale', reason: ERR_DOCUMENT_CHANGED });
    expect(reg.enabled('editor.probe', { path: 'A' }, viewer, captured)).toEqual({ reason: ERR_DOCUMENT_CHANGED });
    expect(p.run).not.toHaveBeenCalled();
  });

  it('the captured selection (not the live one) reaches enabled() and run()', async () => {
    const reg = new CommandRegistry();
    const seen: string[][] = [];
    reg.register({
      id: 'probe.sel', label: 'Sel', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'x', argsSchema: {},
      impl: async () => ({
        enabled: (ctx) => { seen.push([...ctx.selection]); return true; },
        run: (ctx) => { seen.push([...ctx.selection]); },
      }),
    });
    const viewer = fakeViewer('viewer', ['live']);
    await reg.execute('probe.sel', {}, { origin: 'mcp', viewer, context: { handle: null, selection: ['early'] } });
    expect(seen).toEqual([['early'], ['early']]);
  });

  it('keyboard path: origin shortcut takes the same enabled() gate', async () => {
    const reg = new CommandRegistry();
    const p = probeCommand();
    reg.register(p.desc);
    const viewer = fakeViewer();
    enterEditor(viewer);
    const refused = await reg.execute('editor.probe', { path: null }, { origin: 'shortcut', viewer });
    const done = await reg.execute('editor.probe', { path: 'A' }, { origin: 'shortcut', viewer });
    expect(refused).toMatchObject({ ok: false, reason: NEEDS_TARGET });
    expect(done.ok).toBe(true);
    expect(p.run).toHaveBeenCalledTimes(1);
  });

  it('details ride along a refusal; a CommandError from run() becomes kind threw with details', async () => {
    const reg = new CommandRegistry();
    reg.register({
      id: 'probe.details', label: 'D', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'x', argsSchema: { ok: 'boolean' },
      impl: async () => ({
        enabled: (_c, a: { ok: boolean }) => (a.ok ? true : { reason: 'Unknown type', details: { availableTypes: ['Drive'] } }),
        run: () => { throw new CommandError('did not land', { stored: 1 }); },
      }),
    });
    const viewer = fakeViewer('viewer');
    expect(await reg.execute('probe.details', { ok: false }, { origin: 'mcp', viewer }))
      .toEqual({ ok: false, kind: 'disabled', reason: 'Unknown type', details: { availableTypes: ['Drive'] } });
    expect(await reg.execute('probe.details', { ok: true }, { origin: 'mcp', viewer }))
      .toEqual({ ok: false, kind: 'threw', reason: 'did not land', details: { stored: 1 } });
  });

  it('labelOf / buttonKeyOf read the descriptor (function labels see the args)', () => {
    const reg = new CommandRegistry();
    reg.register({
      id: 'probe.label', label: (a: { axis: string }) => `Rotate ${a.axis}`, readOnly: false, scope: 'none',
      available: true, unavailableReason: 'x', argsSchema: { axis: 'string' },
      buttonKey: (a: { axis: string }) => `qe.rotate-${a.axis}`, impl: async () => null,
    });
    expect(reg.labelOf('probe.label', { axis: 'y' })).toBe('Rotate y');
    expect(reg.buttonKeyOf('probe.label', { axis: 'y' })).toBe('qe.rotate-y');
    expect(reg.buttonKeyOf('nope', {})).toBe('nope');
  });

  it('stale unregister is a no-op after re-register (generation guard)', () => {
    const reg = new CommandRegistry();
    const off1 = reg.register(probeCommand().desc);
    reg.register(probeCommand().desc);
    off1();
    expect(reg.get('editor.probe')).toBeDefined();
  });
});

it('exposes TCP selection only through its development gate', async () => {
  const { ensureIkCommandsRegistered } = await import('../src/plugins/mcp-bridge/rv-mcp-robot-tools');
  const registry = new CommandRegistry();
  ensureIkCommandsRegistered(registry);
  const descriptor = registry.get('ik.robot.selectTcp')!;
  expect(descriptor.toolClass).toBe('sim');
  try {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(descriptor.availableNow?.()).toBe(false);
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.namedTcps']);
    expect(descriptor.availableNow?.()).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});
