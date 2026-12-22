// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { vi } from 'vitest';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import type { FollowerApplierHost, FollowerApplierOptions } from '../../src/core/multiuser/rv-mu-follower-applier';

/** Applier unit host: real Store/replay registry with a fake authority lifecycle.
 * Session integration tests use muSessionHost and enter via MultiuserPlugin. */
export function muTestHost() {
  let nowMs = 1000;
  const frames = new Set<(dt: number, now: number) => void>();
  const restores = new Set<() => void>();
  const store = new SignalStore();
  store.register('S', 'Root/S', false, 'PLCOutputBool');
  const reapply = new SignalReapplyRegistry();
  const order: string[] = [];
  const edges = vi.fn((value: unknown) => { order.push(`change:${value}`); });
  store.subscribe('S', edges);
  const replay = vi.fn((context: { replay: boolean }) => {
    order.push(`replay:${store.get('S')}`);
    expectReplayContext(context);
  });
  reapply.register('#signal', replay);
  const reapplyAll = vi.spyOn(reapply, 'reapplyAll');
  const node = new Object3D();
  const drive = { node, applySyncData: vi.fn() };
  const resolve = vi.fn((_root: Object3D, address: string) => address === '#drive' ? node : null);
  const followerMode = {
    active: false,
    enter() { this.active = true; store.setWriteGate(writer => writer.writerId === 'replication:multiuser'); },
    clearModel() { for (const cb of restores) cb(); },
    dispose() { this.clearModel(); restores.clear(); },
    reassert: vi.fn(),
    registerRestoreHook(fn: () => void) { restores.add(fn); return () => { restores.delete(fn); }; },
  };
  const host = {
    followerMode,
    signalStore: store, signalReapply: reapply, registry: { resolveAddressIn: resolve },
    currentModelRoot: new Object3D(), drives: [drive],
    onFrame(callback: (dt: number, now: number) => void) {
      frames.add(callback); return () => { frames.delete(callback); };
    },
  } satisfies FollowerApplierHost;
  const callbacks = {
    now: () => nowMs, onResyncNeeded: vi.fn(), onRunState: vi.fn(), onHostState: vi.fn(), onProblem: vi.fn(), onView: vi.fn(),
  } satisfies Partial<FollowerApplierOptions>;
  return {
    host, store, reapply, reapplyAll, replay, order, edges, drive, resolve, callbacks, frames, restores,
    frame(time = nowMs) { nowMs = time; for (const cb of frames) cb(1 / 60, nowMs); },
    setTime(time: number) { nowMs = time; },
  };
}

function expectReplayContext(context: { replay: boolean }): void {
  if (context.replay !== true) throw new Error('Replay context must be true');
}
