// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { Object3D } from 'three';
import { socketLeafFixture } from './helpers/socket-leaf-fixture';
import { registerMaterializedPlacement } from '../src/core/engine/rv-placement-integrate';
import { socketContentRevision, socketContentRoot } from '../src/core/engine/rv-asset-socket';
import { stageSocketContent, commitSocketContent, retireSocketContent } from '../src/core/engine/rv-socket-content';
import { getAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { applyForward, applyInverse, type ExecutorContext } from '../src/core/hmi/scene/rv-scene-executors';
import type { RvSceneOp, RvSetFieldOp } from '../src/core/ops/rv-unified-ops';

const CLEAN = { unindexed: [], stale: [], wrong: [] };
let fixture: Awaited<ReturnType<typeof socketLeafFixture>> | undefined;
let history: RvDocument | undefined;
afterEach(() => {
  history?.dispose(); history = undefined; fixture?.dispose(); fixture = undefined;
  vi.restoreAllMocks(); resetProblemsForTests();
});
async function setup(options?: Parameters<typeof socketLeafFixture>[0]) {
  return fixture = await socketLeafFixture(options);
}
function state(f: NonNullable<typeof fixture>, root: boolean, revision: number) {
  expect(socketContentRoot(f.socket)).toBe(root ? f.socket : null);
  expect(socketContentRevision(f.socket)).toBe(revision);
  expect(f.registry.auditIdIndex()).toEqual(CLEAN);
}

describe('socket content lifecycle through the real loader, bake, instancer and integration', () => {
  it('a stale instance release cannot retire registered replacement content', () => {
    const socket = new Object3D(), first = {}, replacement = {};
    socket.userData.realvirtual = { AssetSocket: {} };
    stageSocketContent(socket, first); commitSocketContent(socket);
    expect(socketContentRevision(socket)).toBe(1);
    stageSocketContent(socket, replacement);
    expect(socketContentRoot(socket)).toBeNull(); expect(socketContentRevision(socket)).toBe(2);
    commitSocketContent(socket);
    retireSocketContent(socket, first);
    expect(socketContentRoot(socket)).toBe(socket); expect(socketContentRevision(socket)).toBe(3);
    retireSocketContent(socket, replacement); retireSocketContent(socket, replacement);
    expect(socketContentRoot(socket)).toBeNull(); expect(socketContentRevision(socket)).toBe(4);
  });

  it.each([false, true])('first load publishes the socket itself (placed=%s)', async placed => {
    const f = await setup({ filled: true, placed }); state(f, true, 1);
    const tool = f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence)!;
    expect(tool.parent).toBe(f.socket);
    expect(f.registry.docOccurrenceOf(tool)).toBe(f.toolOccurrence);
    f.registry.registerOccurrence(f.socket, f.toolOccurrence);
    state(f, true, 1);
  });

  it('real scene ops await attach, replacement, detach, undo and redo with exactly one bump per event', async () => {
    const f = await setup({ placed: true }); state(f, false, 0);
    const ctx = { viewer: f.host } as unknown as ExecutorContext;
    history = new RvDocument({ id: 'leaf', name: 'Leaf', mode: 'scene', executor: {
      applyForward: op => applyForward(op as RvSceneOp, ctx), applyInverse: op => applyInverse(op as RvSceneOp, ctx),
    } });
    const robot = f.registry.getNodeByAddress('robot')!;
    async function edit(assetId: string | null) {
      const op: RvSetFieldOp = { id: `edit-${history!.opCount}`, ts: 1 + history!.opCount * 1_000_000,
        schemaV: 1, kind: 'setField', nodePath: f.registry.getPathForNode(robot)!, componentType: 'AssetOverrides',
        fieldName: 'byAddress', value: { '#socket': { AssetReference: assetId ? f.ref(assetId) : {} } },
        prev: getAssetOverrides(robot)?.byAddress };
      await history!.applyOp(op);
    }
    await edit('tool'); state(f, true, 1);
    const first = f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence);
    await f.placements.reconcile(robot); state(f, true, 1);
    await edit('replacement'); state(f, true, 3);
    expect(f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence)).not.toBe(first);
    await history.undo(); state(f, true, 5);
    await history.redo(); state(f, true, 7);
    await edit(null); state(f, false, 8);
    await history.undo(); state(f, true, 9);
    await history.redo(); state(f, false, 10);
  });

  it.each([false, true])('source loss and restore bump once each and retain the socket identity (placed=%s)', async placed => {
    const f = await setup({ filled: true, placed }); state(f, true, 1);
    const path = f.registry.getPathForNode(f.socket);
    const address = `${placed ? 'robot' : ''}#socket`;
    for (let cycle = 0; cycle < 2; cycle++) {
      const tool = f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence);
      f.sourceAvailable(false); state(f, false, 2 + cycle * 2);
      expect(f.registry.getNodeByAddress('socket', f.occurrence)).toBe(f.socket);
      expect(f.registry.getAddressForNode(f.socket)).toBe(address);
      expect(f.registry.getPathForNode(f.socket)).toBe(path);
      expect(f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence)).toBeNull();
      expect(f.registry.getRegisteredOccurrences()).not.toContain(f.toolOccurrence);
      await f.restore(); state(f, true, 3 + cycle * 2);
      expect(f.registry.getNodeByAddress('socket', f.occurrence)).toBe(f.socket);
      expect(f.registry.getAddressForNode(f.socket)).toBe(address);
      expect(f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence)).not.toBe(tool);
    }
  });

  it.each(['release', 'clearDocument', 'registry-clear', 'teardown'] as const)('%s retires once across overlapping cleanup paths', async kind => {
    const f = await setup({ filled: true }); state(f, true, 1);
    if (kind === 'release') f.placements.release(f.socket);
    else if (kind === 'clearDocument') f.placements.clearDocument({ documentRoots: [f.loaded.root] });
    else if (kind === 'registry-clear') f.registry.clear();
    else f.detach();
    expect(socketContentRoot(f.socket)).toBeNull(); expect(socketContentRevision(f.socket)).toBe(2);
    f.placements.release(f.socket); f.host.bakeRegistry!.releaseAll();
    expect(socketContentRevision(f.socket)).toBe(2);
  });

  it('a pending load overtaken by a model switch never publishes or bumps', async () => {
    const f = await setup();
    const baked = await f.placements.resolveBaked(f.toolEntry.ref);
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const resolve = vi.spyOn(f.placements, 'resolveBaked').mockImplementation(async () => { await gate; return baked; });
    const pending = f.attach();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalled());
    expect(f.placements.state).toBe('materializing'); state(f, false, 0);
    f.placements.clearDocument({ documentRoots: [f.loaded.root] }); open(); await pending;
    expect(socketContentRoot(f.socket)).toBeNull(); expect(socketContentRevision(f.socket)).toBe(0);
    expect(f.placements.instanceOf(f.socket)).toBeNull();
  });

  it('a queued replacement exposes the removal revision until registration succeeds', async () => {
    const f = await setup({ filled: true, placed: true }); state(f, true, 1);
    const baked = await f.placements.resolveBaked({ ...f.toolEntry.ref, catalogId: 'replacement' });
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const resolve = vi.spyOn(f.placements, 'resolveBaked').mockImplementation(async () => { await gate; return baked; });
    const robot = f.registry.getNodeByAddress('robot')!;
    robot.userData.realvirtual.AssetOverrides = { byAddress: { '#socket': { AssetReference: f.ref('replacement') } } };
    const pending = f.placements.reconcile(robot);
    try {
      await vi.waitFor(() => expect(resolve).toHaveBeenCalled());
      state(f, false, 2);
    } finally { open(); }
    await pending; state(f, true, 3);
  });

  it.each([false, true])('failed registration (after integration=%s) never publishes or bumps', async integrate => {
    const f = await setup();
    await f.attach({ register(entry, instance) {
      if (integrate) registerMaterializedPlacement(f.host, entry, instance);
      expect(socketContentRoot(f.socket)).toBeNull(); expect(socketContentRevision(f.socket)).toBe(0);
      throw new Error('host registration refused');
    } });
    expect(socketContentRoot(f.socket)).toBeNull(); expect(socketContentRevision(f.socket)).toBe(0);
    f.placements.release(f.socket); expect(socketContentRevision(f.socket)).toBe(0);
  });

  it('materialisation without occurrence registration stays unpublished', async () => {
    const f = await setup();
    await f.attach({ register(_entry, instance) {
      expect(instance.root).toBe(f.socket); expect(f.socket.children.length).toBeGreaterThan(0);
      expect(socketContentRoot(f.socket)).toBeNull(); expect(socketContentRevision(f.socket)).toBe(0);
    } });
    expect(f.placements.instanceOf(f.socket)).not.toBeNull(); state(f, false, 0);
    f.placements.release(f.socket); expect(socketContentRevision(f.socket)).toBe(0);
  });

  it('read helpers create no state, using an isolated module realm without global prototype spies', async () => {
    const source = readFileSync(new URL('../src/core/engine/rv-socket-content.ts', import.meta.url), 'utf8');
    let allocations = 0, writes = 0;
    class ObservedWeakMap extends WeakMap<object, unknown> {
      constructor() { super(); allocations++; }
      override set(key: object, value: unknown) { writes++; return super.set(key, value); }
    }
    // Execute the actual leaf module with a realm-local WeakMap constructor.
    // Type-only imports disappear; no application dependency or global is replaced.
    const output = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS } }).outputText;
    const api = {} as typeof import('../src/core/engine/rv-socket-content');
    runInNewContext(output, { exports: api, WeakMap: ObservedWeakMap });
    const before = [allocations, writes];
    const fresh = new Object3D(); Object.defineProperty(fresh, 'userData', { get() { throw new Error('read touched the graph'); } });
    for (let i = 0; i < 100; i++) {
      expect(api.socketContentRoot(fresh)).toBeNull(); expect(api.socketContentRevision(fresh)).toBe(0);
    }
    expect([allocations, writes]).toEqual(before);
    const socket = new Object3D(); socket.userData.realvirtual = { AssetSocket: {} };
    api.stageSocketContent(socket, {});
    expect(writes).toBe(before[1] + 1); // The local instrumentation observes actual writes.
    for (let i = 0; i < 100; i++) {
      expect(api.socketContentRoot(socket)).toBeNull(); expect(api.socketContentRevision(socket)).toBe(0);
    }
    expect([allocations, writes]).toEqual([before[0], before[1] + 1]);
  });
});

