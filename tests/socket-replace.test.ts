// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { getAssetOverrides, getAssetReference } from '../src/core/engine/rv-asset-reference';
import { registerSwapRebinder, type SwapRebinder } from '../src/core/engine/rv-swap-rebinder-registry';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { socketCommandFixture, SOCKET, type SocketCommandFixture } from './helpers/socket-command-fixture';
import { OTHER_ADDRESS, OTHER_PATCH, TOOL_TCP_ID } from './helpers/socket-save-fixture';
import { assembleGlb } from './helpers/glb-fixture';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import { isMissingReferencePlaceholder } from '../src/core/engine/rv-missing-reference-placeholder';
import { inverseOp, materialise, type SetFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import { reportOverrideOrphaned } from '../src/core/hmi/problems-store';
import { activeTcpRefusal } from '../src/core/hmi/rv-robot-tool-socket-rule';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
let w: SocketCommandFixture | null = null;
const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.splice(0).reverse().forEach(off => off());
  setActiveEditTarget(null); w?.dispose(); w = null;
  vi.restoreAllMocks(); resetProblemsForTests();
});

const ownAddress = '#nid-own-socket';
function ownDocument(occupied: boolean, activeTcp?: Record<string, unknown>) {
  return assembleGlb({ asset: { version: '2.0' }, scene: 0,
    scenes: [{ name: 'Cell', nodes: [0], extras: { realvirtual: { NodeId: 'nid-cell', idVersion: 1 } } }],
    nodes: [{ name: 'Mount', translation: [1, 2, 3], extras: { realvirtual: {
      NodeId: 'nid-own-socket', AssetSocket: { Accepts: ['robotflange'], Flip: false, ...(activeTcp ? { ActiveTcp: activeTcp } : {}) },
      LayoutObject: { Label: 'Keep this label', Locked: false },
      ...(occupied ? { AssetReference: { assetId: 'tool', providerId: 'library-projects', sourceId: 'socket-C' } } : {}),
    } } }],
  }, null);
}

async function boot(own = false, occupied = false) {
  w = await socketCommandFixture(store => { state.store = store; });
  const base = own ? ownDocument(occupied) : w.base;
  await w.load(base, false);
  const doc = w.history();
  const address = own ? ownAddress : SOCKET;
  const socket = own ? w.registry().getNodeByAddress('nid-own-socket')! : w.socket();
  const args = { socketAddress: address, catalogId: 'tool' };
  return { w, doc, base, address, socket, args };
}

function serialized(node: Object3D) { return JSON.stringify(node.userData.realvirtual); }

// fix-2 #9: a stored start choice in both branches (station override on the placed
// socket, own-document AssetSocket field). It names a TCP the new tool does not have.
const CHOICE = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'plc-robot-a/nid-socket#nid-missing-tip' };
async function bootWithChoice(own: boolean) {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.namedTcps', 'robot.toolSocket', 'socket.replace']);
  cleanup.push(() => vi.unstubAllGlobals());
  w = await socketCommandFixture(store => { state.store = store; });
  let base: ArrayBuffer;
  if (own) base = ownDocument(false, CHOICE);
  else {
    const json = structuredClone(parseGlbChunks(w.base).json) as { nodes: Array<{ extras: { realvirtual: {
      NodeId: string; AssetOverrides: { byAddress: Record<string, unknown> } } } }> };
    const station = json.nodes.find(node => node.extras.realvirtual.NodeId === 'plc-robot-a')!;
    station.extras.realvirtual.AssetOverrides.byAddress['#nid-socket'] = { AssetSocket: { ActiveTcp: CHOICE } };
    base = assembleGlb(json as never, null);
  }
  await w.load(base, false);
  const doc = w.history();
  const socket = own ? w.registry().getNodeByAddress('nid-own-socket')! : w.socket();
  const args = { socketAddress: own ? ownAddress : SOCKET, catalogId: 'tool' };
  const choice = () => own ? socket.userData.realvirtual.AssetSocket.ActiveTcp
    : Object.values(getAssetOverrides(w!.root())?.byAddress ?? {}).find(patch => patch.AssetSocket)?.AssetSocket?.ActiveTcp;
  return { w, doc, base, socket, args, choice };
}

describe('layout.socketReplace', () => {
  it('records an explicit TCP clear on a placed socket and undoes or rolls it back with the swap', async () => {
    const { w, doc, args, base } = await boot();
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.namedTcps', 'robot.toolSocket', 'socket.replace']);
    cleanup.push(() => vi.unstubAllGlobals());
    const before = new Uint8Array(await w.save(base));
    const recorder = new MacroRecorder();
    cleanup.push(() => recorder._resetForTest());
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'swap', { name: 'Cell' });
    const recorded = await runCommandStep({ command: 'layout.socketReplace', args: { ...args, clearActiveTcp: true },
      registry: w.reg, recorder, doc, viewer: w.viewer() });
    expect(recorded.recorded).toBe(true);
    recorder.stop();
    const line = book.macros.get('swap')!.steps[0] as RvMacroCommandStep;
    expect(line.args).toMatchObject({ clearActiveTcp: true });
    expect(Object.values(getAssetOverrides(w.root())!.byAddress).some(patch => patch.AssetSocket?.ActiveTcp === null)).toBe(true);
    const after = new Uint8Array(await w.save(base));
    await doc.undo();
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    const off = registerSwapRebinder('Test', { preflight: () => {}, prepare: () => {}, apply: () => { throw new Error('rollback'); } });
    try { expect(await w.run(line.command, line.args)).toMatchObject({ ok: false }); }
    finally { off(); }
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    const replay = await runCommandStep({ command: line.command, args: line.args,
      registry: w.reg, recorder, doc, viewer: w.viewer(), record: false });
    expect(replay.result.ok).toBe(true);
    expect(new Uint8Array(await w.save(base))).toEqual(after);
  });

  it.each([false, true])('clearActiveTcp clears a seeded choice with the swap; undo, rollback and replay (own=%s)', async own => {
    const { w, doc, base, args, choice } = await bootWithChoice(own);
    expect(choice()).toEqual(CHOICE);
    const before = new Uint8Array(await w.save(base));
    const recorder = new MacroRecorder();
    cleanup.push(() => recorder._resetForTest());
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'swap', { name: 'Cell' });
    const recorded = await runCommandStep({ command: 'layout.socketReplace', args: { ...args, clearActiveTcp: true },
      registry: w.reg, recorder, doc, viewer: w.viewer() });
    expect(recorded.result.ok).toBe(true);
    recorder.stop();
    const line = book.macros.get('swap')!.steps[0] as RvMacroCommandStep;
    expect(line.args).toMatchObject({ clearActiveTcp: true });
    expect(choice()).toBeNull();
    expect(doc.opCount).toBe(1);
    const after = new Uint8Array(await w.save(base));
    await doc.undo();
    expect(choice()).toEqual(CHOICE);
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    const off = registerSwapRebinder('Test', { preflight: () => {}, prepare: () => {}, apply: () => { throw new Error('rollback'); } });
    try { expect(await w.run(line.command, line.args)).toMatchObject({ ok: false }); }
    finally { off(); }
    expect(choice()).toEqual(CHOICE);
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    const replay = await runCommandStep({ command: line.command, args: line.args,
      registry: w.reg, recorder, doc, viewer: w.viewer(), record: false });
    expect(replay.result.ok).toBe(true);
    expect(choice()).toBeNull();
    expect(new Uint8Array(await w.save(base))).toEqual(after);
  });

  it.each([false, true])('without clearActiveTcp the seeded choice stays verbatim and is reported unresolved (own=%s)', async own => {
    const { w, doc, args, socket, choice } = await bootWithChoice(own);
    expect(await w.run('layout.socketReplace', args, 'mcp')).toMatchObject({ ok: true });
    expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    expect(choice()).toEqual(CHOICE);
    expect(socket.userData.realvirtual.AssetSocket.ActiveTcp).toEqual(CHOICE);
    // The Inspector's inline verdict for the stored value (inspector-editors 10, node-identity 4).
    expect(activeTcpRefusal(choice(), { registry: w.registry(), node: socket }))
      .toMatch(/^tool-tcp-selection-unresolved/);
    await doc.undo();
    expect(choice()).toEqual(CHOICE);
  });

  it.each([false, true])('refuses a scaled resulting world frame before removing existing content (own=%s)', async own => {
    const { w, doc, socket, args } = await boot(own);
    expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const carrier = own ? socket : w.root();
    carrier.scale.setScalar(2); carrier.updateMatrixWorld(true);
    const instance = w.viewer().placements.instanceOf(socket), children = [...socket.children];
    const before = serialized(socket), count = doc.opCount, undo = doc.describeUndo();
    const completed = vi.fn(); w.viewer().on('socket-swap-completed', completed);
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await w.run('layout.socketReplace', { ...args, providerId: 'library-projects', sourceId: 'socket-C' }, origin))
        .toMatchObject({ ok: false, kind: 'refused', details: { code: 'snap-target-scaled', scale: [2, 2, 2] } });
      expect(getProblems().filter(p => p.code === 'snap-target-scaled')).toMatchObject([{ severity: 'error' }]);
      expect(w.viewer().placements.instanceOf(socket)).toBe(instance);
      expect(socket.children).toEqual(children); expect(serialized(socket)).toBe(before);
      expect(doc.opCount).toBe(count); expect(doc.describeUndo()).toBe(undo);
      expect(completed).not.toHaveBeenCalled(); w.expectIndex();
    }
  });

  it.each([false, true])('replaces empty and occupied sockets without a planner; one undo step and redo (own=%s)', async own => {
    const { w, doc, socket, args, base } = await boot(own);
    const before = new Uint8Array(await w.save(base));
    const pose = socket.matrix.toArray();
    const other = structuredClone(socket.userData.realvirtual.AssetSocket);
    expect(w.viewer().getPlugin('layout-planner')).toBeUndefined();
    expect(await w.run('layout.socketReplace', args, 'mcp')).toMatchObject({ ok: true });
    expect(doc.opCount).toBe(1);
    expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    const first = w.viewer().placements.instanceOf(socket);
    const referenceB = structuredClone(getAssetReference(socket));
    expect(await w.run('layout.socketReplace', { ...args, providerId: 'library-projects', sourceId: 'socket-C' })).toMatchObject({ ok: true });
    expect(doc.opCount).toBe(2);
    expect(getAssetReference(socket)).toMatchObject({ assetId: 'tool', providerId: 'library-projects', sourceId: 'socket-C' });
    expect(w.viewer().placements.instanceOf(socket)).not.toBe(first);
    expect(socket.userData.realvirtual.AssetSocket).toEqual(other);
    expect(socket.matrix.toArray()).toEqual(pose);
    if (own) expect(socket.userData.realvirtual.LayoutObject).toEqual({ Label: 'Keep this label', Locked: false });
    else expect(getAssetOverrides(w.root())?.byAddress[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    await doc.undo(); w.expectIndex();
    expect(getAssetReference(socket)).toEqual(referenceB);
    await doc.redo(); w.expectIndex();
    expect(getAssetReference(socket)?.sourceId).toBe('socket-C');
    await doc.undo(); await doc.undo(); w.expectIndex();
    expect(getAssetReference(socket)).toBeNull();
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    if (own) expect(socket.userData.realvirtual.AssetReference).toBeUndefined();
  });

  it.each([[false, false], [true, false], [true, true]])('save/reload keeps changed qualifiers and materialised content (own=%s, occupied=%s)', async (own, occupied) => {
    const { w, socket, args, base } = await boot(own, occupied);
    expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const ref = structuredClone(getAssetReference(socket));
    const saved = await w.save(base);
    if (own) {
      const nodes = parseGlbChunks(saved).json.nodes as Array<{ children?: number[] }>;
      expect(nodes[0].children).toBeUndefined();
    }
    await w.load(saved, false);
    const loaded = own ? w.registry().getNodeByAddress('nid-own-socket')! : w.socket();
    expect(getAssetReference(loaded)).toEqual(ref);
    expect(w.viewer().placements.instanceOf(loaded)).not.toBeNull();
    const occurrence = own ? 'nid-own-socket' : 'plc-robot-a/nid-socket';
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, occurrence)?.name).toBe('Snap-ZP-robottcp-B');
    w.expectIndex();
  });

  it('awaits an ordinary own-document AssetReference field edit, undo and redo', async () => {
    const { w, doc, socket } = await boot(true, true);
    const path = w.registry().getPathForNode(socket)!;
    await doc.applyOp({ kind: 'setField', id: 'qualifier', ts: Date.now(), schemaV: 1,
      nodePath: path, componentType: 'AssetReference', fieldName: 'sourceId', value: 'socket-B', prev: 'socket-C' });
    const marker = () => w.registry().getNodeByAddress(TOOL_TCP_ID, 'nid-own-socket')?.name;
    expect(marker()).toBe('Snap-ZP-robottcp-B');
    await doc.undo(); expect(marker()).toBe('Snap-ZP-robottcp-C');
    await doc.redo(); expect(marker()).toBe('Snap-ZP-robottcp-B'); w.expectIndex();
  });

  it.each([false, true])('a failed entry load keeps old bytes, history and runtime (own=%s)', async own => {
    const { w, doc, socket, args, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const before = new Uint8Array(await w.save(base));
    const instance = w.viewer().placements.instanceOf(socket);
    const count = doc.opCount;
    vi.spyOn(w.viewer().placements, 'resolveBaked').mockRejectedValueOnce(new Error('load failed'));
    expect(await w.run('layout.socketReplace', { ...args, providerId: 'library-projects', sourceId: 'socket-C' })).toMatchObject({ ok: false });
    expect(doc.opCount).toBe(count);
    expect(w.viewer().placements.instanceOf(socket)).toBe(instance);
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'socket-replace-load-failed' })]));
    w.expectIndex();
    expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    expect(getProblems().filter(p => p.code === 'socket-replace-load-failed')).toEqual([]);
  });

  it.each(['carrier', 'translated', 'rotated'])('refuses a missing or unsupported counter-snap (%s)', async catalogId => {
    const { w, doc, socket, args } = await boot();
    const before = serialized(w.root());
    expect(await w.run('layout.socketReplace', { ...args, catalogId })).toMatchObject({ ok: false, kind: 'disabled' });
    expect(doc.opCount).toBe(0); expect(serialized(w.root())).toBe(before);
    expect(getAssetReference(socket)).toBeNull();
  });

  it.each([false, true])('a materialisation failure after preflight restores the old runtime and document (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const before = new Uint8Array(await w.save(base)), count = doc.opCount;
    const reference = structuredClone(getAssetReference(socket));
    cleanup.push(registerSwapRebinder('Test', { preflight: () => {}, apply: () => {}, prepare: () => {
      vi.spyOn(w.viewer().placements, 'resolveBaked').mockRejectedValueOnce(new Error('materialisation failed'));
    } }));
    expect(await w.run('layout.socketReplace', { ...args, providerId: 'library-projects', sourceId: 'socket-C' })).toMatchObject({ ok: false });
    expect(doc.opCount).toBe(count); expect(getAssetReference(socket)).toEqual(reference);
    expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    expect(getProblems()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'socket-replace-load-failed' })]));
    w.expectIndex();
    await w.load(base, false);
    expect(getProblems().filter(p => p.code === 'socket-replace-load-failed')).toEqual([]);
  });

  it('refuses a read-only or locked document for UI and MCP', async () => {
    const { w, doc, args } = await boot();
    const writableStore = state.store;
    const store = new SceneStore(w.viewer());
    cleanup.push(() => { store.document.dispose(); store.dispose(); });
    state.store = store;
    store.markGlbActive('https://read-only.example/cell.glb', 'Read-only cell', { transient: true });
    expect(store.isTransient()).toBe(true);
    const load = vi.spyOn(w.viewer().placements, 'resolveBaked');
    // Mouse and keyboard both dispatch this registered command with origin ui.
    for (const trigger of ['mouse', 'keyboard', 'mcp'] as const) {
      expect(await w.run('layout.socketReplace', args, trigger === 'mcp' ? 'mcp' : 'ui'))
        .toMatchObject({ ok: false, kind: 'disabled' });
    }
    store.markGlbActive('local-cell.glb', 'Cell');
    const lock = await store.tryLockForReplace();
    expect(store.acceptsOps).toBe(false);
    try {
      for (const origin of ['ui', 'mcp'] as const) {
        expect(await w.run('layout.socketReplace', args, origin)).toMatchObject({ ok: false, kind: 'disabled' });
      }
    } finally {
      store.unlockReplace(lock);
    }
    expect(load).not.toHaveBeenCalled(); expect(store.document.opCount).toBe(0);
    state.store = writableStore;
    const unlock = setViewLockPolicy({ readOnlyInspector: true });
    try { expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: false, kind: 'disabled', reason: 'restricted-view' }); }
    finally { unlock(); }
    expect(doc.opCount).toBe(0);
  });

  it.each([false, true])('records fully resolved arguments and replays through the same command (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own);
    const recorder = new MacroRecorder();
    cleanup.push(() => recorder._resetForTest());
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'swap', { name: 'Cell' });
    const recorded = await runCommandStep({ command: 'layout.socketReplace', args,
      registry: w.reg, recorder, doc, viewer: w.viewer() });
    expect(recorded.recorded).toBe(true); recorder.stop();
    const line = book.macros.get('swap')!.steps[0] as RvMacroCommandStep;
    expect(line.args).toEqual({ socketAddress: args.socketAddress, catalogId: 'tool', providerId: 'project', sourceId: 'socket-B', libraryProjectId: null });
    const saved = new Uint8Array(await w.save(base));
    await doc.undo();
    const replay = await runCommandStep({ command: line.command, args: line.args,
      registry: w.reg, recorder, doc, viewer: w.viewer(), record: false });
    expect(replay.result.ok).toBe(true);
    expect(getAssetReference(socket)?.assetId).toBe('tool');
    expect(new Uint8Array(await w.save(base))).toEqual(saved);
  });

  it.each([false, true])('rebinders run preflight, removal, prepare, materialise, apply, committed event (own=%s)', async own => {
    const { w, doc, args, socket } = await boot(own, own);
    const order: string[] = [];
    w.viewer().on('layout-content-removed', () => order.push('remove'));
    w.viewer().on('layout-content-added', () => order.push('materialise'));
    const completed = vi.fn(() => { expect(doc.inTransaction).toBe(false); order.push('completed'); });
    w.viewer().on('socket-swap-completed', completed);
    cleanup.push(registerSwapRebinder('Test', {
      preflight: () => { order.push('preflight'); },
      prepare: async context => {
        expect(w.viewer().placements.instanceOf(socket)).toBeNull(); order.push('prepare');
        const owner = own ? socket : w.root();
        const path = w.registry().getPathForNode(owner)!;
        // An awaited rebinder write must not deadlock the field executor queue.
        await context.target.setFieldAsync!(path, 'LayoutObject', 'Label', 'Rebound', owner.userData.realvirtual.LayoutObject.Label);
      },
      apply: () => { expect(w.viewer().placements.instanceOf(socket)).not.toBeNull(); order.push('apply'); },
    }));
    expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    expect(doc.opCount).toBe(1);
    expect(order.filter(item => item !== 'remove')).toEqual(['preflight', 'prepare', 'materialise', 'apply', 'completed']);
    if (own) expect(order.indexOf('remove')).toBeLessThan(order.indexOf('prepare'));
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ socketAddress: args.socketAddress, newRef: getAssetReference(socket) }));
    await doc.undo(); await doc.redo();
    const afterSwapHistory = completed.mock.calls.length;
    const owner = own ? socket : w.root();
    const path = w.registry().getPathForNode(owner)!;
    await doc.applyOp({ kind: 'setField', id: 'unrelated', ts: Date.now(), schemaV: 1,
      nodePath: path, componentType: 'LayoutObject', fieldName: 'Label', value: 'Unrelated', prev: 'Rebound' });
    await doc.undo(); await doc.redo();
    expect(completed).toHaveBeenCalledTimes(afterSwapHistory);
    w.expectIndex();
  });

  it.each([false, true])('a refusing preflight or throwing prepare/apply restores byte-identical documents (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const before = new Uint8Array(await w.save(base));
    const rv = serialized(socket), count = doc.opCount;
    const completed = vi.fn(); w.viewer().on('socket-swap-completed', completed);
    for (const phase of ['preflight', 'prepare', 'apply'] as const) {
      const rebinder: SwapRebinder = { preflight: () => {}, prepare: () => {}, apply: () => {} };
      if (phase === 'preflight') rebinder.preflight = () => 'preflight refused';
      else rebinder[phase] = async context => {
        const owner = own ? socket : w.root();
        const path = w.registry().getPathForNode(owner)!;
        await context.target.setFieldAsync!(path, 'LayoutObject', 'Label', 'Rebound', owner.userData.realvirtual.LayoutObject.Label);
        throw new Error(`${phase} refused`);
      };
      const off = registerSwapRebinder('Test', rebinder);
      try { expect(await w.run('layout.socketReplace', { ...args, providerId: 'library-projects', sourceId: 'socket-C' })).toMatchObject({ ok: false }); }
      finally { off(); }
      expect(doc.opCount).toBe(count); expect(serialized(socket)).toBe(rv);
      expect(new Uint8Array(await w.save(base))).toEqual(before);
      expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
      expect(completed).not.toHaveBeenCalled(); w.expectIndex();
    }
  });

  it.each([false, true])('defers nested completion to outer commit and drops it on outer rollback (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own);
    const before = new Uint8Array(await w.save(base));
    const completed = vi.fn(() => { expect(doc.inTransaction).toBe(false); });
    w.viewer().on('socket-swap-completed', completed);
    await expect(doc.withTransaction('Outer rollback', async () => {
      expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
      expect(doc.inTransaction).toBe(true); expect(completed).not.toHaveBeenCalled();
      throw new Error('outer failed');
    })).rejects.toThrow('outer failed');
    expect(completed).not.toHaveBeenCalled(); expect(doc.opCount).toBe(0);
    expect(getAssetReference(socket)).toBeNull();
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    await doc.withTransaction('Outer commit', async () => {
      expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
      expect(completed).not.toHaveBeenCalled();
    });
    expect(completed).toHaveBeenCalledTimes(1); expect(doc.opCount).toBe(1);
    await doc.undo(); await doc.redo(); expect(completed).toHaveBeenCalledTimes(1);
    w.expectIndex();
  });

  it.each([false, true])('undo and rollback retain the old saved reference with the loader placeholder when it cannot load (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const old = structuredClone(getAssetReference(socket))!;
    const before = new Uint8Array(await w.save(base)), count = doc.opCount;
    const next = own ? args : { ...args, providerId: 'library-projects', sourceId: 'socket-C' };
    const resolve = PlacementInstancer.prototype.resolveBaked;
    let unavailable = false;
    vi.spyOn(PlacementInstancer.prototype, 'resolveBaked').mockImplementation(function(this: PlacementInstancer, ref, options) {
      if (unavailable && ref.catalogId === old.assetId && ref.sourceId === old.sourceId) return Promise.reject(new Error('A unavailable'));
      return resolve.call(this, ref, options);
    });
    const shown = (node: Object3D) => {
      expect(getAssetReference(node)).toEqual(old);
      expect(w.viewer().placements.instanceOf(node)).toBeNull();
      expect(node.children.filter(isMissingReferencePlaceholder)).toHaveLength(1);
      w.expectIndex();
    };
    const completed = vi.fn(); w.viewer().on('socket-swap-completed', completed);
    const off = registerSwapRebinder('Test', { preflight: () => {}, prepare: () => {}, apply: () => {
      unavailable = true; throw new Error('apply failed');
    } });
    try { expect(await w.run('layout.socketReplace', next)).toMatchObject({ ok: false }); }
    finally { off(); }
    shown(socket); expect(doc.opCount).toBe(count); expect(completed).not.toHaveBeenCalled();
    expect(new Uint8Array(await w.save(base))).toEqual(before);
    unavailable = false;
    expect(await w.run('layout.socketReplace', next)).toMatchObject({ ok: true });
    unavailable = true;
    await doc.undo(); // Must resolve and move the stack despite A's load failure.
    shown(socket); expect(doc.opCount).toBe(count); expect(doc.canRedo()).toBe(true);
    const saved = await w.save(base);
    expect(new Uint8Array(saved)).toEqual(before); // Placeholder never enters saved bytes.
    await doc.redo(); expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    await doc.undo(); shown(socket);
    await w.load(saved, false);
    shown(own ? w.registry().getNodeByAddress('nid-own-socket')! : w.socket());
  });

  it.each([false, true])('a failed socket child compensates earlier composite children without double rebuilding A (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const before = new Uint8Array(await w.save(base)), count = doc.opCount;
    const path = w.registry().getPathForNode(own ? socket : w.root())!;
    const old = structuredClone(getAssetReference(socket))!;
    const replacement = { assetId: 'tool', providerId: own ? 'project' : 'library-projects', sourceId: own ? 'socket-B' : 'socket-C' };
    const bag = own ? {} : (getAssetOverrides(w.root()!)?.byAddress ?? {});
    const refOp: SetFieldOp = own
      ? { id: 'socket', ts: 0, schemaV: 1, kind: 'setField', nodePath: path, componentType: 'AssetReference', fieldName: 'assetId',
        value: replacement.assetId, prev: old.assetId, socketReference: { value: replacement, prev: { ...old } } }
      : { id: 'socket', ts: 0, schemaV: 1, kind: 'setField', nodePath: path, componentType: 'AssetOverrides', fieldName: 'byAddress',
        value: { ...bag, '#nid-socket': { ...bag['#nid-socket'], AssetReference: replacement } }, prev: bag,
        socketReference: { value: replacement, prev: { ...old } } };
    const resolve = w.viewer().placements.resolveBaked.bind(w.viewer().placements);
    vi.spyOn(w.viewer().placements, 'resolveBaked').mockImplementation((ref, options) => ref.sourceId === replacement.sourceId
      ? Promise.reject(new Error('B unavailable')) : resolve(ref, options));
    await expect(doc.applyOp({ kind: 'composite', id: 'batch', ts: 0, schemaV: 1, label: 'Batch', ops: [
      { kind: 'setField', id: 'label', ts: 0, schemaV: 1, nodePath: path, componentType: 'LayoutObject', fieldName: 'Label',
        value: 'Changed', prev: (own ? socket : w.root()).userData.realvirtual.LayoutObject.Label }, refOp,
    ] })).rejects.toThrow();
    expect(doc.opCount).toBe(count); expect(new Uint8Array(await w.save(base))).toEqual(before);
    expect(getAssetReference(socket)).toEqual(old); expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    w.expectIndex();
  });

  it.each([[false, 'apply'], [true, 'apply'], [false, 'materialise'], [true, 'materialise']] as const)
    ('failure restores A only once through command rollback or self-compensation (own=%s, phase=%s)', async (own, phase) => {
    const { w, args, socket } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const added: Object3D[] = [];
    w.viewer().on('layout-content-added', event => { added.push(event.root); });
    const off = registerSwapRebinder('Test', { preflight: () => {}, prepare: () => {
      if (phase === 'materialise') vi.spyOn(w.viewer().placements, 'resolveBaked').mockRejectedValueOnce(new Error('materialise failed'));
    }, apply: () => { if (phase === 'apply') throw new Error('apply failed'); } });
    try {
      expect(await w.run('layout.socketReplace', own ? args : { ...args, providerId: 'library-projects', sourceId: 'socket-C' })).toMatchObject({ ok: false });
    } finally { off(); }
    expect(added.filter(root => root === socket)).toHaveLength(phase === 'apply' ? 2 : 1); // A once; B only if it loaded.
  });

  it.each([false, true])('self-compensation keeps A and one placeholder when neither B nor A can load (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const before = new Uint8Array(await w.save(base)), count = doc.opCount;
    const old = structuredClone(getAssetReference(socket));
    const off = registerSwapRebinder('Test', { preflight: () => {}, apply: () => {}, prepare: () => {
      vi.spyOn(w.viewer().placements, 'resolveBaked').mockRejectedValue(new Error('tool loading unavailable'));
    } });
    try {
      expect(await w.run('layout.socketReplace', own ? args : { ...args, providerId: 'library-projects', sourceId: 'socket-C' })).toMatchObject({ ok: false });
    } finally { off(); }
    expect(doc.opCount).toBe(count); expect(getAssetReference(socket)).toEqual(old);
    expect(w.viewer().placements.instanceOf(socket)).toBeNull();
    expect(socket.children.filter(isMissingReferencePlaceholder)).toHaveLength(1);
    expect(new Uint8Array(await w.save(base))).toEqual(before); w.expectIndex();
  });

  it('snapAttach loads a project-part catalog id while storing its document id; replace uses the same entry id', async () => {
    const f = await boot();
    await f.w.load(f.base, true); const doc = f.w.history();
    const resolve = vi.spyOn(f.w.viewer().placements, 'resolveBaked');
    const part = 'project:Parts/Tool.glb';
    expect(await f.w.run('layout.snapAttach', { targetId: 'plc-robot-a', socketAddress: SOCKET, catalogId: part })).toMatchObject({ ok: true });
    expect(resolve.mock.calls[0][0].catalogId).toBe(part);
    expect(getAssetReference(f.w.socket())?.assetId).toBe('project-part-tool');
    await doc.undo(); expect(getAssetReference(f.w.socket())).toBeNull();
    resolve.mockClear();
    expect(await f.w.run('layout.socketReplace', { socketAddress: SOCKET, catalogId: part })).toMatchObject({ ok: true });
    expect(resolve.mock.calls[0][0].catalogId).toBe(part);
    expect(getAssetReference(f.w.socket())?.assetId).toBe('project-part-tool');
  });

  it('ordinary reference/override failures keep warn-and-skip behavior without socket diagnostics', async () => {
    const { w, doc, socket } = await boot(true, true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = w.registry().getPathForNode(socket)!;
    vi.spyOn(w.viewer().placements, 'reconcileSocket').mockRejectedValueOnce(new Error('ordinary reference failure'));
    await doc.applyOp({ kind: 'setField', id: 'ordinary-ref', ts: 0, schemaV: 1, nodePath: path,
      componentType: 'AssetReference', fieldName: 'sourceId', value: 'socket-B', prev: 'socket-C' });
    vi.spyOn(w.viewer().placements, 'reconcile').mockRejectedValueOnce(new Error('ordinary override failure'));
    await doc.applyOp({ kind: 'setField', id: 'ordinary-override', ts: 0, schemaV: 1, nodePath: path,
      componentType: 'AssetOverrides', fieldName: 'byAddress', value: {}, prev: undefined });
    expect(doc.opCount).toBe(2); expect(warn).toHaveBeenCalledTimes(2);
    expect(getProblems().some(p => p.code === 'socket-replace-load-failed')).toBe(false);
  });

  it('inverse of filling an empty socket deletes its reference, including added-node folding', () => {
    const op: SetFieldOp = { kind: 'setField', id: 'fill', ts: 0, schemaV: 1, nodePath: 'Cell/Mount',
      componentType: 'AssetReference', fieldName: 'assetId', value: 'tool', prev: undefined,
      socketReference: { value: { assetId: 'tool', providerId: 'project', sourceId: 'socket-B' } } };
    const inverse = inverseOp(op) as SetFieldOp;
    expect(inverse.socketReference?.value).toBeUndefined();
    const edits = materialise([{ kind: 'addNode', id: 'add', ts: 0, schemaV: 1, nodePath: 'Cell/Mount',
      spec: { name: 'Mount', parentPath: 'Cell', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
        components: { AssetSocket: { Accepts: ['robotflange'] }, LayoutObject: { Label: 'Keep' } } } }, op, inverse]);
    expect(edits.addedNodes[0].spec.components.AssetReference).toBeUndefined();
    expect(edits.addedNodes[0].spec.components.LayoutObject).toEqual({ Label: 'Keep' });
  });

  it('reconciliation clears resolved or removed orphan keys only for their storing placement', async () => {
    const { w, doc, args } = await boot();
    const path = w.registry().getPathForNode(w.root())!;
    reportOverrideOrphaned({ nodePath: 'Unrelated', label: 'Other', assetId: 'other', addressing: 'address', key: '#gone', componentTypes: ['LayoutObject'] });
    reportOverrideOrphaned({ nodePath: path, label: 'Robot', assetId: 'robot', addressing: 'address', key: '#removed', componentTypes: ['LayoutObject'] });
    expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const orphans = () => getProblems().filter(p => p.code === 'override-orphaned');
    expect(orphans().map(p => p.nodePath)).toEqual(['Unrelated']);
    const prev = getAssetOverrides(w.root())!.byAddress;
    await doc.applyOp({ kind: 'setField', id: 'real-orphan', ts: 0, schemaV: 1, nodePath: path,
      componentType: 'AssetOverrides', fieldName: 'byAddress', value: { ...prev, '#really-missing': { LayoutObject: { Label: 'Missing' } } }, prev });
    expect(orphans().some(p => p.nodePath === path)).toBe(true);
    await doc.undo(); expect(orphans().map(p => p.nodePath)).toEqual(['Unrelated']);
  });

  it('serialises overlapping swaps into independent history steps', async () => {
    const { w, doc, args, socket } = await boot();
    const completed = vi.fn(); w.viewer().on('socket-swap-completed', completed);
    const results = await Promise.all([w.run('layout.socketReplace', args),
      w.run('layout.socketReplace', { ...args, providerId: 'library-projects', sourceId: 'socket-C' })]);
    expect(results.map(result => result.ok)).toEqual([true, true]);
    expect(doc.opCount).toBe(2); expect(completed).toHaveBeenCalledTimes(2);
    expect(getAssetReference(socket)?.sourceId).toBe('socket-C');
    await doc.undo(); expect(getAssetReference(socket)?.sourceId).toBe('socket-B'); w.expectIndex();
  });

  // plan-2596 P1 fix 1 (Codex P1 BLOCKER, commands-mcp 3): the publication belongs to the
  // swap the document provably recorded, in its own commit.
  /** Leave a `socket-replace-load-failed` entry behind: one replace whose entry load fails. */
  async function seedLoadFailure(w: SocketCommandFixture, args: Record<string, unknown>) {
    vi.spyOn(w.viewer().placements, 'resolveBaked').mockRejectedValueOnce(new Error('load failed'));
    expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: false });
    expect(getProblems().filter(p => p.code === 'socket-replace-load-failed')).toHaveLength(1);
  }

  it.each([false, true])('a socket write the document drops (canApply) is refused: no event, the load failure stays, content restored (own=%s)', async own => {
    const { w, doc, args, socket, base } = await boot(own, own);
    if (!own) expect(await w.run('layout.socketReplace', args)).toMatchObject({ ok: true });
    const next = { ...args, providerId: 'library-projects', sourceId: 'socket-C' };
    await seedLoadFailure(w, next);
    const before = new Uint8Array(await w.save(base)), count = doc.opCount, undo = doc.describeUndo();
    const reference = structuredClone(getAssetReference(socket));
    const completed = vi.fn(); w.viewer().on('socket-swap-completed', completed);
    // A load begins while the swap's write waits in the queue: the document drops it there.
    let dropping = false;
    (doc as unknown as { _canApply: () => boolean })._canApply = () => !dropping;
    const off = registerSwapRebinder('Test', { preflight: () => {}, apply: () => {}, prepare: () => { dropping = true; } });
    let result;
    try { result = await w.run('layout.socketReplace', next); } finally { off(); dropping = false; }
    expect(result).toMatchObject({ ok: false });
    expect(completed).not.toHaveBeenCalled();
    expect(getProblems().filter(p => p.code === 'socket-replace-load-failed')).toHaveLength(1);
    expect(doc.opCount).toBe(count); expect(doc.describeUndo()).toBe(undo);
    expect(getAssetReference(socket)).toEqual(reference);
    expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    expect(new Uint8Array(await w.save(base))).toEqual(before); w.expectIndex();
  });

  it.each([false, true])('a swap followed by a queued foreign transaction that aborts: one event, problem cleared, one entry (own=%s)', async own => {
    const { w, doc, args, socket } = await boot(own);
    await seedLoadFailure(w, args);
    const completed = vi.fn(); w.viewer().on('socket-swap-completed', completed);
    let foreign: Promise<unknown> | null = null;
    const off = registerSwapRebinder('Test', { preflight: () => {}, prepare: () => {}, apply: () => {
      const owner = own ? socket : w.root();
      const path = w.registry().getPathForNode(owner)!;
      // A caller outside the swap's chain (a planner job): it waits for its own ticket.
      foreign = doc.withTransaction('Foreign', async () => {
        await doc.applyOp({ kind: 'setField', id: 'foreign', ts: Date.now(), schemaV: 1, nodePath: path,
          componentType: 'LayoutObject', fieldName: 'Label', value: 'Foreign', prev: owner.userData.realvirtual.LayoutObject.Label });
        throw new Error('foreign aborts');
      }, { isolated: true }).then(() => 'committed', (e: unknown) => e);
    } });
    let result;
    try { result = await w.run('layout.socketReplace', args); } finally { off(); }
    expect(result).toMatchObject({ ok: true });
    expect(String((await foreign as Error | null)?.message)).toMatch(/foreign aborts/);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(getProblems().filter(p => p.code === 'socket-replace-load-failed')).toEqual([]);
    expect(doc.opCount).toBe(1);
    expect(getAssetReference(socket)?.assetId).toBe('tool'); w.expectIndex();
  });
});
