// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mayWritePlacementEnabled, placementOpGuard, placementWriteGuard, placementWriteReady,
  setPlacementGuardImportForTests } from '../src/core/hmi/placement-write-loader';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';

const guard = { loaded: vi.fn(() => import('../src/core/hmi/placement-write-guards')) };
afterEach(() => {
  setPlacementGuardImportForTests(); setActiveEditTarget(null); vi.restoreAllMocks();
});
beforeEach(() => {
  guard.loaded.mockReset();
  // Reset the loader through its seam instead of resetModules/mock factories.
  // Static imports keep the loader's dependency graph outside the test body;
  // the real guard and loader share edit-target and component-registry state.
  // Count import requests even when the guard module itself is already cached.
  setPlacementGuardImportForTests(guard.loaded);
});

it('loads one guard for a direct switch, a nested override switch, and removal of a disabled override', async () => {
  const nested = { byAddress: { '#socket': { AssetOverrides: {
    byAddress: { '#tool': { AssetReference: { assetId: 'tool', enabled: false } } },
  } } } };
  const direct = placementWriteGuard('AssetReference', {}, { enabled: false });
  const replace = placementWriteGuard('AssetReference', { assetId: 'tool', enabled: false });
  const reset = placementWriteGuard('AssetReference', { enabled: false }, { enabled: undefined });
  const add = placementWriteGuard('AssetOverrides', {}, nested);
  const remove = placementWriteGuard('AssetOverrides', nested, { byAddress: undefined });
  expect(mayWritePlacementEnabled('AssetOverrides', nested, { byAddress: undefined })).toBe(true);
  expect(direct).toBeDefined(); expect(add).toBe(direct); expect(remove).toBe(direct);
  expect(replace).toBe(direct); expect(reset).toBe(direct);
  await direct;
  expect(guard.loaded).toHaveBeenCalledOnce();
});

it('never reports a cold switch as accepted and returns the warmed refusal synchronously', async () => {
  const retry = vi.fn(), refuse = vi.fn();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, null, retry, refuse)).toBe(false);
  expect(retry).not.toHaveBeenCalled();
  expect(refuse).not.toHaveBeenCalled();
  await placementWriteGuard('AssetReference', {}, { enabled: false });
  expect(guard.loaded).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, null, retry, refuse)).toBe(false);
  expect(guard.loaded).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce();
  expect(refuse).toHaveBeenCalledOnce();
  expect(refuse).toHaveBeenCalledWith(expect.stringContaining('placement.setEnabled'));
});

it('does not replay a cold edit into another document', async () => {
  const viewer = { currentModelRoot: {}, documentOpenId: 1 };
  const retry = vi.fn();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, viewer as never, retry)).toBe(false);
  viewer.documentOpenId++;
  await placementWriteGuard('AssetReference', {}, { enabled: false });
  expect(retry).not.toHaveBeenCalled();
});

it('reports a failed cold guard import and retries successfully on the next write', async () => {
  // vi.fn(existingMock) returns that same mock in Vitest. A forwarding function
  // keeps attempted imports separate from calls reaching the real import.
  const load = vi.fn(() => guard.loaded()).mockRejectedValueOnce(new Error('offline'));
  setPlacementGuardImportForTests(load);
  const retry = vi.fn(), refuse = vi.fn();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, null, retry, refuse)).toBe(false);
  await expect(placementWriteGuard('AssetReference', {}, { enabled: false })).rejects.toThrow('offline');
  expect(refuse).toHaveBeenCalledOnce();
  expect(refuse).toHaveBeenCalledWith(expect.stringContaining('placement-guard-load-failed'));
  expect(retry).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledOnce();
  expect(guard.loaded).not.toHaveBeenCalled();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, null, retry, refuse)).toBe(false);
  const recovered = placementWriteGuard('AssetReference', {}, { enabled: false });
  await recovered;
  expect(load).toHaveBeenCalledTimes(2);
  expect(guard.loaded).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce();
  expect(refuse).toHaveBeenCalledOnce();
  setPlacementGuardImportForTests();
  const restored = placementWriteGuard('AssetReference', {}, { enabled: false });
  expect(restored).not.toBe(recovered);
  await restored;
  expect(load).toHaveBeenCalledTimes(2);
});

it.each(['retry', 'refusal'] as const)('observes a throwing %s callback without an unhandled rejection and handles the next write', async delivery => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  const error = new Error(`${delivery} callback failed`);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const retry = vi.fn(), refuse = vi.fn();
  const throwing = vi.fn(() => { throw error; });
  const load = vi.fn(() => guard.loaded());
  if (delivery === 'refusal') load.mockRejectedValueOnce(new Error('offline'));
  setPlacementGuardImportForTests(load);
  process.on('unhandledRejection', onUnhandled);
  try {
    expect(placementWriteReady('AssetReference', {}, { enabled: false }, null,
      delivery === 'retry' ? throwing : retry, delivery === 'refusal' ? throwing : refuse)).toBe(false);
    const pending = placementWriteGuard('AssetReference', {}, { enabled: false });
    if (delivery === 'refusal') await expect(pending).rejects.toThrow('offline');
    else await pending;
    // One event-loop turn delivers Node's unhandledRejection event, if any.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(throwing).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce(); expect(log).toHaveBeenCalledWith(error);
    expect(unhandled).toEqual([]);
    expect(retry).not.toHaveBeenCalled(); expect(refuse).not.toHaveBeenCalled();
    if (delivery === 'refusal') {
      expect(placementWriteReady('AssetReference', {}, { enabled: true }, null, retry, refuse)).toBe(false);
      await placementWriteGuard('AssetReference', {}, { enabled: true });
      expect(load).toHaveBeenCalledTimes(2); expect(retry).toHaveBeenCalledOnce();
    } else expect(load).toHaveBeenCalledOnce();
    // The warmed guard still delivers the ordinary synchronous refusal.
    expect(placementWriteReady('AssetReference', {}, { enabled: true }, null, retry, refuse)).toBe(false);
    expect(refuse).toHaveBeenCalledOnce();
    expect(refuse).toHaveBeenCalledWith(expect.stringContaining('placement.setEnabled'));
    expect(load).toHaveBeenCalledTimes(delivery === 'refusal' ? 2 : 1);
    expect(guard.loaded).toHaveBeenCalledOnce();
    expect(unhandled).toEqual([]);
  } finally { process.off('unhandledRejection', onUnhandled); }
});

it.each(['model', 'document', 'edit target'] as const)('drops a delayed import failure after a change of %s and retries the next write', async changed => {
  const originalTarget = getActiveEditTarget();
  let reject!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, no) => { reject = no; });
  const load = vi.fn(() => guard.loaded()).mockReturnValueOnce(pending);
  setPlacementGuardImportForTests(load);
  const viewer = { currentModelRoot: {}, documentOpenId: 1 };
  const retry = vi.fn(), refuse = vi.fn();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, viewer as never, retry, refuse)).toBe(false);
  const failed = placementWriteGuard('AssetReference', {}, { enabled: false });
  if (changed === 'model') viewer.currentModelRoot = {};
  else if (changed === 'document') viewer.documentOpenId++;
  else setActiveEditTarget({ ...originalTarget });
  reject(new Error('offline'));
  await expect(failed).rejects.toThrow('offline');
  expect(retry).not.toHaveBeenCalled(); expect(refuse).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledOnce();
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, viewer as never, retry, refuse)).toBe(false);
  await placementWriteGuard('AssetReference', {}, { enabled: false });
  expect(load).toHaveBeenCalledTimes(2); expect(guard.loaded).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce(); expect(refuse).not.toHaveBeenCalled();
});

it('delivers the named refusal to both overlapping writes and clears their shared failed import once', async () => {
  let reject!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, no) => { reject = no; });
  const load = vi.fn(() => guard.loaded()).mockReturnValueOnce(pending);
  setPlacementGuardImportForTests(load);
  const retry = vi.fn(), first = vi.fn(), second = vi.fn();
  // The first failure callback starts a fresh import immediately. The second
  // old callback must not clear that replacement promise.
  let replacement: ReturnType<typeof placementWriteGuard>;
  first.mockImplementation(() => { replacement = placementWriteGuard('AssetReference', {}, { enabled: true }); });
  expect(placementWriteReady('AssetReference', {}, { enabled: false }, null, retry, first)).toBe(false);
  const failed = placementWriteGuard('AssetReference', {}, { enabled: false });
  expect(placementWriteReady('AssetReference', {}, { enabled: true }, null, retry, second)).toBe(false);
  expect(placementWriteGuard('AssetReference', {}, { enabled: true })).toBe(failed);
  expect(load).toHaveBeenCalledOnce();
  reject(new Error('offline'));
  await expect(failed).rejects.toThrow('offline');
  for (const refuse of [first, second]) {
    expect(refuse).toHaveBeenCalledOnce();
    expect(refuse).toHaveBeenCalledWith('placement-guard-load-failed: Could not load placement edit validation. Try again.');
  }
  expect(retry).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(2);
  expect(placementWriteGuard('AssetReference', {}, { enabled: false })).toBe(replacement!);
  await replacement!;
  expect(load).toHaveBeenCalledTimes(2); expect(guard.loaded).toHaveBeenCalledOnce();
});

it('keeps generic executor writes synchronous and refuses unawaited switches in both directions', async () => {
  const viewer = { registry: { getNode: () => ({ userData: { realvirtual: {} } }) } };
  const op = { id: 'edit', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Part',
    componentType: 'Drive', fieldName: 'TargetSpeed', prev: 100, value: 200 } as const;
  for (const inverse of [false, true]) {
    expect(placementOpGuard(viewer as never, op, inverse)).toBeUndefined();
  }
  expect(guard.loaded).not.toHaveBeenCalled();
  for (const inverse of [false, true]) {
    await expect(placementOpGuard(viewer as never,
      { ...op, componentType: 'AssetReference', fieldName: 'enabled', prev: true, value: false }, inverse))
      .rejects.toThrow('placement.setEnabled');
  }
  expect(guard.loaded).toHaveBeenCalledOnce();
});

it('returns generic execution to the caller for an admitted disabled reference attach/detach', async () => {
  const byAddress = { '#socket': { AssetReference: { assetId: 'tool', enabled: false } } };
  const owner = { userData: { realvirtual: { AssetOverrides: { byAddress: {} } } } };
  const viewer = { registry: { getNode: () => owner } };
  const op = { id: 'attach', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Part',
    componentType: 'AssetOverrides', fieldName: 'byAddress', prev: {}, value: byAddress } as const;
  expect(await placementOpGuard(viewer as never, op, false)).toBe(false);
  owner.userData.realvirtual.AssetOverrides.byAddress = byAddress;
  expect(await placementOpGuard(viewer as never, op, true)).toBe(false);
  expect(guard.loaded).toHaveBeenCalledOnce();
});

// plan-2807 fix-2 #2: an override bag holding (or writing) an ActiveTcp choice reaches the
// lazy owner rule; the rule itself applies the robot.namedTcps gate. Unrelated socket fields stay synchronous.
it('loads the guard for a stored or written ActiveTcp override and keeps unrelated socket fields synchronous', async () => {
  const choice = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'robot/socket#tip' };
  const stored = { byAddress: { '#socket': { AssetSocket: { ActiveTcp: choice } } } };
  const nested = { byAddress: { '#rig': { AssetOverrides: { byAddress: { '#socket': { AssetSocket_1: { ActiveTcp: null } } } } } } };
  const unrelated = { byAddress: { '#socket': { AssetSocket: { Accepts: 'robotflange' } } } };
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  try {
    expect(mayWritePlacementEnabled('AssetOverrides', {}, unrelated)).toBe(false);
    expect(placementWriteGuard('AssetOverrides', {}, unrelated)).toBeUndefined();
    expect(mayWritePlacementEnabled('AssetOverrides', {}, stored)).toBe(true);
    expect(mayWritePlacementEnabled('AssetOverrides', stored, { byAddress: {} })).toBe(true);
    expect(mayWritePlacementEnabled('AssetOverrides', {}, nested)).toBe(true);
    expect(mayWritePlacementEnabled('AssetSocket', {}, { ActiveTcp: null })).toBe(true);
    // Undo/redo of an unrelated edit next to a stored choice goes through the same lazy guard.
    const owner = { userData: { realvirtual: { AssetOverrides: structuredClone(stored) } } };
    const viewer = { registry: { getNode: () => owner } };
    const op = { id: 'edit', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Part', componentType: 'AssetOverrides',
      fieldName: 'byAddress', prev: structuredClone(stored.byAddress),
      value: { ...structuredClone(stored.byAddress), '#plain': { WebLabel: { Text: 'x' } } } } as const;
    for (const inverse of [false, true]) expect(await placementOpGuard(viewer as never, op, inverse)).toBe(false);
    expect(guard.loaded).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

// plan-2807 fix-3 #6: a direct AssetSocket.ActiveTcp op (undo, redo, legacy history, direct
// writer) passes the owner and shape rule at the op level (node-identity 14), never the
// resolution check: a stored choice replays verbatim (node-identity 4).
it('refuses a direct ActiveTcp op on a placed socket and replays an own-document choice verbatim', async () => {
  const choice = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'tool#missing-tip' };
  const socket = { userData: { realvirtual: { AssetSocket: { ActiveTcp: null } } } };
  let occurrence: string | null = null;
  const viewer = { registry: { getNode: () => socket, docOccurrenceOf: () => occurrence } };
  const op = { id: 'pick', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Robot/Socket', componentType: 'AssetSocket',
    fieldName: 'ActiveTcp', prev: null, value: choice } as const;
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  try {
    for (const inverse of [false, true]) expect(await placementOpGuard(viewer as never, op, inverse)).toBe(false);
    await expect(placementOpGuard(viewer as never, { ...op, value: 'Robot/Tool/tip' } as never, false))
      .rejects.toThrow('ActiveTcp requires a ToolTcp component address.');
    occurrence = 'robot';
    for (const inverse of [false, true])
      await expect(placementOpGuard(viewer as never, op, inverse)).rejects.toThrow('tool-tcp-selection-foreign');
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    expect(await placementOpGuard(viewer as never, op, false)).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});
