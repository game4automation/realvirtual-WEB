// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAssetOverrides, getAssetReference } from '../src/core/engine/rv-asset-reference';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { assembleGlb } from './helpers/glb-fixture';
import { socketCommandFixture, SOCKET, type SocketCommandFixture } from './helpers/socket-command-fixture';
import { OTHER_ADDRESS, OTHER_PATCH, SOCKET_ADDRESS, TOOL_TCP_ID } from './helpers/socket-save-fixture';
import type { SnapAttachArgs } from '../src/plugins/layout-planner/planner-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { PLACEMENT_ENABLED_WRITE_REFUSAL } from '../src/core/hmi/placement-commands';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
let w: SocketCommandFixture | null = null;
afterEach(() => { w?.dispose(); w = null; vi.restoreAllMocks(); resetProblemsForTests(); });
async function boot() {
  w = await socketCommandFixture(store => { state.store = store; });
  await w.load(); const doc = w.history(); return { w, doc };
}
const attach = { targetId: 'plc-robot-a', catalogId: 'tool', socketAddress: SOCKET };
const detach = { targetId: 'plc-robot-a', socketAddress: SOCKET };

describe('socket commands use the one document history', () => {
  it.each(['ui', 'mcp'] as const)('refuses enabled-only socket edits through component.setFields (%s); the named command switches immediately, including undo/redo', async origin => {
    const { w, doc } = await boot();
    ensureComponentCommandsRegistered(w.reg);
    // Mount only the production overlay writer; its DOM subscriptions are irrelevant.
    const overlay = new RvExtrasEditorPlugin();
    (overlay as unknown as { _viewer: unknown })._viewer = w.viewer();
    const getPlugin = vi.mocked(w.viewer().getPlugin);
    // Capture the fixture's implementation, not the spy that we replace below.
    const plugin = getPlugin.getMockImplementation()!;
    getPlugin.mockImplementation(((id: string) =>
      id === 'rv-extras-editor' ? overlay : plugin(id)) as never);
    expect(await w.run('layout.snapAttach', attach, origin)).toMatchObject({ ok: true });
    const root = w.root(), socket = w.socket();
    const instance = w.viewer().placements.instanceOf(socket);
    expect(instance).not.toBeNull();
    const original = structuredClone(getAssetOverrides(root)!.byAddress);
    const ref = original[SOCKET_ADDRESS].AssetReference as Record<string, unknown>;
    const off = { ...original, [SOCKET_ADDRESS]: { ...original[SOCKET_ADDRESS], AssetReference: { ...ref, enabled: false } } };
    const added = vi.fn(), removed = vi.fn();
    w.viewer().on('layout-content-added', added);
    w.viewer().on('layout-content-removed', removed);
    const progress = { ...w.viewer().placements.progress };
    const bakeStats = { ...w.viewer().bakeRegistry.stats() };
    const unchanged = () => {
      expect(w.viewer().placements.instanceOf(socket)).toBe(instance);
      expect(w.viewer().placements.progress).toEqual(progress);
      expect(w.viewer().bakeRegistry.stats()).toEqual(bakeStats);
      expect(added).not.toHaveBeenCalled(); expect(removed).not.toHaveBeenCalled();
      w.expectIndex();
    };
    const write = async (byAddress: typeof original) => {
      return w.run('component.setFields', {
        path: w.registry().getPathForNode(root)!, type: 'AssetOverrides', props: JSON.stringify({ byAddress }),
      }, origin);
    };
    const beforeOps = doc.opCount;
    expect(await write(off)).toMatchObject({ ok: true, value: { applied: {},
      rejected: [{ field: 'byAddress', reason: PLACEMENT_ENABLED_WRITE_REFUSAL }] } });
    expect(doc.opCount).toBe(beforeOps);
    expect(getAssetOverrides(root)!.byAddress).toEqual(original);
    expect(getAssetReference(socket)?.enabled).toBeUndefined();
    unchanged();
    // The old storage-only success is gone for both origins. The structural
    // command owns the switch and its history; real reference replacements below stay supported.
    expect(await w.run('placement.setEnabled', { address: SOCKET, enabled: false }, origin)).toMatchObject({ ok: true });
    expect(getAssetOverrides(root)!.byAddress).toEqual(off);
    expect(w.viewer().placements.instanceOf(socket)).toBeNull();
    await doc.undo(); await w.viewer().whenSceneReady();
    expect(getAssetOverrides(root)!.byAddress).toEqual(original);
    expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    await doc.redo(); await w.viewer().whenSceneReady();
    expect(getAssetOverrides(root)!.byAddress).toEqual(off);
    expect(w.viewer().placements.instanceOf(socket)).toBeNull();
    const savedOff = await w.save(w.base);
    expect(w.viewer().placements.instanceOf(socket)).toBeNull();
    // A generic reset is refused too; use the same structural command to revert.
    expect(await write(original)).toMatchObject({ ok: true, value: { applied: {},
      rejected: [{ field: 'byAddress', reason: PLACEMENT_ENABLED_WRITE_REFUSAL }] } });
    expect(await w.run('placement.setEnabled', { address: SOCKET, enabled: null }, origin)).toMatchObject({ ok: true });
    expect(getAssetOverrides(root)!.byAddress).toEqual(original);
    expect(w.viewer().placements.instanceOf(socket)).not.toBeNull();
    added.mockClear(); removed.mockClear();
    // The very same command must still replace a genuinely different tool.
    const replacement = { ...original, [SOCKET_ADDRESS]: { AssetReference: {
      assetId: 'tool', providerId: 'library-projects', sourceId: 'socket-C',
    } } };
    expect(await write(replacement)).toMatchObject({ ok: true, value: { applied: { byAddress: replacement }, rejected: [] } });
    expect(w.viewer().placements.instanceOf(socket)).not.toBe(instance);
    expect(removed).toHaveBeenCalledTimes(1); expect(added).toHaveBeenCalledTimes(1);
    expect(getAssetReference(socket)?.sourceId).toBe('socket-C');
    w.expectIndex();
    await w.load(savedOff, false);
    expect(getAssetReference(w.socket())?.enabled).toBe(false);
    expect(w.viewer().placements.instanceOf(w.socket())).toBeNull();
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, 'plc-robot-a/nid-socket')).toBeNull();
  });

  it('attach/detach are one step each; undo/redo preserve other overrides and the other occurrence', async () => {
    const { w, doc } = await boot();
    const root = w.root(), socket = w.socket();
    expect(w.registry().getAddressForNode(socket)).toBe(SOCKET);
    const pose = socket.matrix.toArray();
    expect((await w.run('layout.snapAttach', attach, 'mcp')).ok).toBe(true);
    expect(doc.opCount).toBe(1); expect(doc.describeUndo()).toContain('Attach');
    expect(getAssetOverrides(root)?.byAddress[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, 'plc-robot-a/nid-socket')).toBeTruthy();
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, 'plc-robot-b/nid-socket')).toBeNull();
    expect(w.root()).toBe(root); expect(w.socket()).toBe(socket); expect(socket.matrix.toArray()).toEqual(pose);
    expect((await w.run('layout.detach', detach)).ok).toBe(true);
    expect(doc.opCount).toBe(2); expect(doc.describeUndo()).toContain('Detach');
    expect(getAssetReference(socket)).toBeNull();
    expect(getAssetOverrides(root)?.byAddress[SOCKET_ADDRESS]).toEqual({ AssetReference: {} });
    await doc.undo(); w.expectIndex();
    expect(getAssetReference(socket)?.assetId).toBe('tool');
    await doc.redo(); w.expectIndex();
    expect(getAssetReference(socket)).toBeNull();
    expect(getAssetOverrides(root)?.byAddress[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    await doc.undo(); await doc.undo(); w.expectIndex();
    expect(doc.canUndo()).toBe(false); expect(getAssetReference(socket)).toBeNull();
  });

  it('resolves socket address, tool id and qualifier for macro replay; detach records the same address', async () => {
    const { w } = await boot();
    const prepared = await w.reg.prepare<SnapAttachArgs>('layout.snapAttach', w.reg.captureContext(w.viewer()),
      { targetId: 'plc-robot-a', catalogId: 'tool', targetSnapName: 'Snap-ZP-robotflange' }, w.viewer());
    expect(prepared).toMatchObject({ ok: true, resolved: true, args: {
      targetId: 'plc-robot-a', catalogId: 'tool', socketAddress: SOCKET,
      providerId: 'library-projects', sourceId: 'socket-B', flow: '', libraryProjectId: null,
    } });
    if (!prepared.ok) throw new Error(prepared.reason);
    expect((await w.run('layout.snapAttach', prepared.args)).ok).toBe(true);
    const detached = await w.reg.prepare('layout.detach', w.reg.captureContext(w.viewer()), { targetId: 'plc-robot-a' }, w.viewer());
    expect(detached).toMatchObject({ ok: true, resolved: true, args: { socketAddress: SOCKET } });
    expect(w.reg.get('layout.snapAttach')?.macro).toBe(true);
    expect(w.reg.get('layout.detach')).toMatchObject({ macro: true, readOnly: false });
    expect(w.reg.get('layout.detach')?.mcp).toBeUndefined();
  });

  it.each(['translated', 'rotated', 'first-offset'])('refuses %s counter-snaps without writes or a history step', async catalogId => {
    const { w, doc } = await boot();
    const before = JSON.stringify(w.root().userData.realvirtual);
    for (const origin of ['ui', 'mcp'] as const) {
      const result = await w.run('layout.snapAttach', { ...attach, catalogId }, origin);
      expect(result).toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('must be at the tool origin until seating is supported') });
      expect(doc.opCount).toBe(0); expect(doc.canUndo()).toBe(false);
      expect(JSON.stringify(w.root().userData.realvirtual)).toBe(before);
      expect(getAssetReference(w.socket())).toBeNull(); w.expectIndex();
    }
  });

  it('accepts offsets inside both limits and refuses a second attachment', async () => {
    const { w, doc } = await boot();
    expect((await w.run('layout.snapAttach', { ...attach, catalogId: 'near' })).ok).toBe(true);
    expect(await w.run('layout.snapAttach', attach)).toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('already occupied') });
    expect(doc.opCount).toBe(1);
  });

  it('uses and reports the first matching counter-snap in document order', async () => {
    const { w, doc } = await boot();
    expect(await w.run('layout.snapAttach', { ...attach, catalogId: 'first-origin' })).toMatchObject({
      ok: true, value: { ownSnapName: 'Snap-ZP-robotflange', matchingCounterSnaps: 2 },
    });
    expect(doc.opCount).toBe(1);
    expect(getProblems().filter(p => p.code === 'socket-counter-snap-offset')).toEqual([]);
    const impl = await w.reg.get('layout.snapAttach')!.impl();
    const line = impl!.recordedArgs!({ ...attach, catalogId: 'first-origin' }, { ownSnapName: 'Snap-ZP-robotflange' });
    expect(line.ownSnapName).toBe('Snap-ZP-robotflange');
    await doc.undo();
    expect(await w.run('layout.snapAttach', line)).toMatchObject({ ok: true, value: { ownSnapName: 'Snap-ZP-robotflange' } });
  });

  it('refuses an explicit missing socket counter-snap instead of choosing another', async () => {
    const { w, doc } = await boot();
    expect(await w.run('layout.snapAttach', { ...attach, ownSnapName: 'missing' })).toMatchObject({ ok: false });
    expect(doc.opCount).toBe(0);
  });

  it('keeps the selected source in a macro even when the stored tool is in the robot library', async () => {
    const { w } = await boot();
    const prepared = await w.reg.prepare<SnapAttachArgs>('layout.snapAttach', w.reg.captureContext(w.viewer()),
      { ...attach, libraryProjectId: 'socket-A' }, w.viewer());
    expect(prepared).toMatchObject({ ok: true, args: { providerId: 'library-projects', sourceId: 'socket-A' } });
    if (!prepared.ok) throw new Error(prepared.reason);
    expect((await w.run('layout.snapAttach', prepared.args)).ok).toBe(true);
    expect(getAssetReference(w.socket())).toMatchObject({ assetId: 'tool' });
    expect(getAssetReference(w.socket())?.providerId).toBeUndefined();
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, 'plc-robot-a/nid-socket')?.name).toBe('Snap-ZP-robottcp-A');
  });

  it('an empty Accepts refuses attach and Flip remains reserved', async () => {
    const { w, doc } = await boot();
    w.socket().userData.realvirtual.AssetSocket.Accepts = [];
    expect(await w.run('layout.snapAttach', attach)).toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('Accepts') });
    expect(doc.opCount).toBe(0);
    delete w.socket().userData.realvirtual.AssetSocket.Accepts;
    w.socket().userData.realvirtual.AssetSocket.Flip = true;
    expect((await w.run('layout.snapAttach', attach)).ok).toBe(true);
    expect(w.socket().quaternion.toArray()).toEqual([0, 0, 0, 1]);
  });

  it('layout.snapSuggest at a socket excludes carrier outputs and honors empty Accepts', async () => {
    const { w } = await boot();
    const args = { targetId: 'plc-robot-a', targetSnapName: 'Snap-ZP-robotflange' };
    const result = await w.run('layout.snapSuggest', args);
    expect(result).toMatchObject({ ok: true, value: { suggestions: expect.arrayContaining([
      expect.objectContaining({ catalogId: 'tool', ownSnapName: 'Snap-ZP-robotflange' }),
    ]) } });
    if (!result.ok) throw new Error(result.reason);
    const suggestions = (result.value as { suggestions: Array<{ catalogId: string }> }).suggestions;
    expect(suggestions.map(s => s.catalogId)).not.toContain('carrier');
    w.socket().userData.realvirtual.AssetSocket.Accepts = [];
    expect(await w.run('layout.snapSuggest', args)).toMatchObject({ ok: true, value: { suggestions: [] } });
  });

  it('refuses foreign documents and missing addresses equally for UI and MCP', async () => {
    const { w, doc } = await boot();
    state.store = { ...(state.store as object), isTransient: () => true };
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await w.run('layout.snapAttach', attach, origin)).toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('foreign or read-only') });
      expect(await w.run('layout.detach', detach, origin)).toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('foreign or read-only') });
    }
    state.store = { ...(state.store as object), isTransient: () => false };
    const before = JSON.stringify(w.root().userData.realvirtual);
    for (const socketAddress of ['plc-robot-b#nid-socket', 'plc-robot-a#missing', 'plc-robot-a/nid-socket', '#nid-socket']) {
      for (const origin of ['ui', 'mcp'] as const) {
        for (const command of ['layout.snapAttach', 'layout.detach']) {
          // A valid name must never rescue an invalid or foreign address.
          const args = { ...attach, socketAddress, targetSnapName: 'Snap-ZP-robotflange' };
          const enabled = w.reg.enabled(command, args, w.viewer());
          expect(enabled).toEqual({ reason: `Socket address "${socketAddress}" is not in the target placement` });
          if (enabled === true) throw new Error('An invalid socket address must be disabled');
          expect(await w.run(command, args, origin)).toEqual({ ok: false, kind: 'disabled', ...enabled });
        }
      }
    }
    expect(doc.opCount).toBe(0);
    expect(doc.canUndo()).toBe(false);
    expect(JSON.stringify(w.root().userData.realvirtual)).toBe(before);
    expect(getAssetReference(w.socket())).toBeNull(); w.expectIndex();
  });

  it('reports externally stored offset tools in Problems and retires the entry on the next load', async () => {
    const { w } = await boot();
    const parsed = parseGlbChunks(w.base);
    const nodes = parsed.json.nodes as Array<{ extras: { realvirtual: { AssetOverrides: { byAddress: Record<string, unknown> } } } }>;
    nodes[0].extras.realvirtual.AssetOverrides.byAddress[SOCKET_ADDRESS] = { AssetReference: {
      assetId: 'translated', providerId: 'library-projects', sourceId: 'socket-B',
    } };
    await w.load(assembleGlb(parsed.json, null), false);
    expect(getProblems().filter(p => p.code === 'socket-counter-snap-offset')).toMatchObject([{
      severity: 'warning', detail: expect.stringContaining('must be at the tool origin until seating is supported'),
    }]);
    const socket = w.socket();
    expect(socket.position.toArray()).toEqual([0, 0, 0]);
    expect(socket.quaternion.toArray()).toEqual([0, 0, 0, 1]);
    await w.load(w.base, false);
    expect(getProblems().filter(p => p.code === 'socket-counter-snap-offset')).toEqual([]);
  });
});
