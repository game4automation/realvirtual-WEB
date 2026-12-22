// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { savedOverrides, OTHER_ADDRESS, OTHER_PATCH, SOCKET_ADDRESS, TOOL_TCP_ID } from './helpers/socket-save-fixture';
import { socketCommandFixture, SOCKET, type SocketCommandFixture } from './helpers/socket-command-fixture';

const state = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
let w: SocketCommandFixture | null = null;
afterEach(() => { w?.dispose(); w = null; vi.restoreAllMocks(); resetProblemsForTests(); });

describe('socket references are scoped to the robot document', () => {
  it.each(['B', 'C'])('qualifies tool from %s, saves and loads the right bytes without a planner', async project => {
    w = await socketCommandFixture(store => { state.store = store; });
    await w.load(); w.history();
    expect(w.registry().getAddressForNode(w.socket())).toBe(SOCKET);
    const original = new Uint8Array(w.base.slice(0));
    const result = await w.run('layout.snapAttach', { targetId: 'plc-robot-a', catalogId: 'tool', socketAddress: SOCKET,
      ...(project === 'C' ? { libraryProjectId: 'socket-C' } : {}),
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const reference = { assetId: 'tool', providerId: 'library-projects', sourceId: `socket-${project}` };
    expect(getAssetReference(w.socket())).toMatchObject(reference);
    const saved = await w.save(w.base);
    const patches = savedOverrides(saved);
    expect(patches[SOCKET_ADDRESS]).toEqual({ AssetReference: reference });
    expect(patches[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    expect(JSON.stringify(patches)).not.toMatch(/"path"|byPath|trsByNodeId/);
    expect(new Uint8Array(w.base)).toEqual(original);
    await w.load(saved, false); w.expectIndex();
    expect(w.viewer().getPlugin('layout-planner')).toBeUndefined();
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, 'plc-robot-a/nid-socket')?.name).toBe(`Snap-ZP-robottcp-${project}`);
    expect(w.registry().getNodeByAddress(TOOL_TCP_ID, 'plc-robot-b/nid-socket')).toBeNull();
    expect(w.calls).toContain('socket-A:robot');
    expect(w.calls).toContain(`socket-${project}:tool`);
    expect(getProblems().filter(p => /missing-reference|socket-counter-snap-offset/.test(p.code))).toEqual([]);

    // Detach the saved value through the command's complete outer-value op.
    await w.load(saved); const detachDoc = w.history();
    expect((await w.run('layout.detach', { targetId: 'plc-robot-a', socketAddress: SOCKET })).ok).toBe(true);
    const vacant = await w.save(saved);
    expect(savedOverrides(vacant)[SOCKET_ADDRESS]).toEqual({ AssetReference: {} });
    expect(savedOverrides(vacant)[OTHER_ADDRESS]).toEqual(OTHER_PATCH);
    await w.load(vacant, false); expect(getAssetReference(w.socket())).toBeNull();
    await detachDoc.undo(); w.expectIndex();
    expect(getAssetReference(w.socket())).toMatchObject(reference);
    await detachDoc.redo(); w.expectIndex(); expect(getAssetReference(w.socket())).toBeNull();
  });
});
