// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { runDocumentOpen } from '../src/core/engine/rv-document-open';
import { activateReceiverLock } from '../src/core/share/rv-receiver-lock';
import { receiverModes } from './helpers/receiver-lock-fixture';
import { deferred } from './helpers/start-layout-apply-fixture';

afterEach(() => localStorage.removeItem('rv-active-mode'));

it('retains the restricted boot lock through document opens and receiver policies', async () => {
  const modes = receiverModes();
  expect(await modes.lock('viewer', { source: 'restricted' })).toBe(true);
  modes.beginDocument(1);
  expect(await modes.lock('commissioning', { source: 'model', docGen: 1 })).toBe(false);
  expect(await modes.setModeAsync('planner')).toBe(false);
  expect([modes.activeMode, modes.lockSource, modes.lockDocGen]).toEqual(['viewer', 'restricted', null]);
  modes.beginDocument(2);
  expect(await modes.setModeAsync('hmi')).toBe(false);
  expect(await modes.lock('hmi', { source: 'deployment' })).toBe(true);
});

it('filters disallowed receiver modes before falling through to an allowed source', async () => {
  const modes = receiverModes(); modes.beginDocument(1); modes.setMode('hmi');
  modes.setRestriction({ allowed: ['hmi', 'viewer'], owner: 'document' });
  expect(modes.lock('planner', { source: 'model', docGen: 1 })).toBe(false);
  expect(modes.lockedMode).toBeNull();
  expect(await activateReceiverLock(modes, 1, { receiver: true, linkMode: 'planner', modelMode: 'hmi' })).toBe(true);
  expect([modes.activeMode, modes.lockSource]).toEqual(['hmi', 'model']);
});

it.each(['false', 'throw', 'async-false', 'reject'] as const)('rolls back a refused %s enter guard and permits later switches', async kind => {
  const modes = receiverModes(); modes.beginDocument(1); modes.setMode('hmi');
  modes.registerEnterGuard('commissioning', () => {
    if (kind === 'throw') throw new Error('entry failed');
    if (kind === 'reject') return Promise.reject(new Error('entry failed'));
    return kind === 'async-false' ? Promise.resolve(false) : false;
  });
  expect(await modes.lock('commissioning', { source: 'model', docGen: 1 })).toBe(false);
  expect([modes.activeMode, modes.lockedMode, modes.lockSource, modes.lockDocGen]).toEqual(['hmi', null, null, null]);
  expect(await modes.setModeAsync('planner')).toBe(true);
});

it('restores the previous lock when replacement entry fails without undoing a newer lock', async () => {
  const modes = receiverModes(); modes.beginDocument(1);
  modes.lock('viewer', { source: 'demo', docGen: 1 });
  const gate = deferred<boolean>(); modes.registerEnterGuard('commissioning', () => gate.promise);
  const pending = modes.lock('commissioning', { source: 'model', docGen: 1 });
  gate.resolve(false); expect(await pending).toBe(false);
  expect([modes.activeMode, modes.lockedMode, modes.lockSource]).toEqual(['viewer', 'viewer', 'demo']);
  const secondGate = deferred<boolean>(); modes.registerEnterGuard('planner', () => secondGate.promise);
  const old = modes.lock('planner', { source: 'model', docGen: 1 });
  modes.lock('hmi', { source: 'deployment' }); secondGate.resolve(false);
  expect(await old).toBe(false);
  expect([modes.activeMode, modes.lockedMode, modes.lockSource]).toEqual(['hmi', 'hmi', 'deployment']);
});

it('rolls back a reentrant lock rejected during the synchronous mode switch', () => {
  let nested: boolean | Promise<boolean> | undefined;
  const modes = receiverModes({ emit(event) {
    if (event === 'mode-changing') nested = modes.lock('viewer', { source: 'model', docGen: 1 });
  } });
  modes.beginDocument(1); modes.setMode('hmi');
  expect(nested).toBe(false);
  expect([modes.activeMode, modes.lockedMode]).toEqual(['hmi', null]);
});

it('releases document locks on Share -> own project -> Share, retaining deployment locks', async () => {
  const modes = receiverModes();
  modes.beginDocument(1);
  await activateReceiverLock(modes, 1, { receiver: true, modelMode: 'commissioning', demoViewer: true });
  expect([modes.activeMode, modes.lockSource, modes.lockDocGen]).toEqual(['commissioning', 'model', 1]);
  modes.beginDocument(2);
  expect(modes.lockedMode).toBeNull();
  await activateReceiverLock(modes, 2, { receiver: false, modelMode: 'commissioning' });
  expect(await modes.setModeAsync('planner')).toBe(true);
  modes.beginDocument(3);
  await activateReceiverLock(modes, 3, { receiver: true, demoViewer: true });
  expect(modes.lockSource).toBe('demo');
  modes.lock('hmi', { source: 'deployment' });
  modes.beginDocument(4);
  expect([modes.lockedMode, modes.lockSource, modes.lockDocGen]).toEqual(['hmi', 'deployment', null]);
  expect(await modes.lock('planner', { source: 'model', docGen: 4 })).toBe(false);
});

it('discards an old async mode entry even when the next document makes no mode request', async () => {
  const modes = receiverModes(); const gate = deferred<boolean>();
  modes.registerEnterGuard('commissioning', () => gate.promise);
  modes.setMode('hmi'); modes.beginDocument(1);
  const old = activateReceiverLock(modes, 1, { receiver: true, modelMode: 'commissioning' });
  modes.beginDocument(2);
  gate.resolve(true);
  expect(await old).toBe(false);
  expect(modes.activeMode).toBe('hmi');
  expect(modes.lockedMode).toBeNull();
  expect(await modes.lock('viewer', { source: 'demo', docGen: 1 })).toBe(false);
});

it('keeps a lock on internal reload and distinguishes same-mode source replacements', async () => {
  const modes = receiverModes(); modes.beginDocument(7);
  await modes.lock('viewer', { source: 'demo', docGen: 7 });
  modes.beginDocument(7);
  expect(modes.lockSource).toBe('demo');
  const revision = modes.lockRevision;
  await modes.lock('viewer', { source: 'model', docGen: 7 });
  expect(modes.lockRevision).toBeGreaterThan(revision);
  expect(modes.lockSource).toBe('model');
});

it('hands a prefetched open to its tracked load and completes once after nested loads', async () => {
  const complete = vi.fn(); const nestedComplete = vi.fn();
  const begin = () => { throw new Error('The byte-fetch already allocated the open'); };
  await runDocumentOpen({ context: { openId: 8, completeOnLoad: true, receiver: { demoViewer: true } },
    begin, current: () => 8, complete,
    load: async context => {
      expect(context.completeOnLoad).toBeUndefined();
      expect(context.receiver?.demoViewer).toBe(true);
      await runDocumentOpen({ context, begin, current: () => 8, complete: nestedComplete, load: async () => {} });
      expect(complete).not.toHaveBeenCalled();
    },
  });
  expect(nestedComplete).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledExactlyOnceWith(8);
});
