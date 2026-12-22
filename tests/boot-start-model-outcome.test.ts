// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix 10 (Thomas 2026-12-01: the Projects dashboard opens by itself
 * ONLY when there is really nothing to show): the boot's outcome for the
 * startup gate, without a full boot.
 *
 * One rule (Codex round 3): `pending` until EVERY boot operation the routing
 * does not wait for has settled — the Firebase demo load and the deferred
 * CONNECT project restore, also both at once — then the final viewer state
 * decides (`finalBootDocumentOutcome`): a user who took over (superseded load,
 * abandoned restore, unsaved work) keeps it shut; a model the session asked
 * for on screen is restored; nothing, or only the catalogue's first model, is
 * empty.
 *
 * The boot routing's own automatic open (`openProjectsWhenBootSettled`) waits
 * for that outcome and takes the session's one verdict.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  awaitConnectRestoreOperation, bootLoadEnd, bootLoadGateEnd, connectRestoreEnd, finalBootDocumentOutcome,
  publishBootOutcomeWhenAllSettled, settleConnectRestoreOperation, type BootOperationEnd,
} from '../src/boot/boot-start-model';
import {
  getBootDocumentOutcome, hasBootProjectsOpenRequest, isStartupProjectsDecided, markStartupProjectsDecided,
  openProjectsWhenBootSettled, resetBootDocumentOutcomeForTests, setBootDocumentOutcome,
} from '../src/core/hmi/projects/boot-document-outcome';
import type { ConnectBootRestoreResult } from '../src/core/project/connect/connect-boot-restore';
import bootSource from '../src/boot/boot-start-model.ts?raw';

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Let every queued continuation run. */
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

type LoadResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** The viewer as the boot operations leave it; the screen the rule reads at the end. */
function makeScreen(initial: unknown, firstModelOnly = false) {
  const viewer: { currentModelRoot: unknown } = { currentModelRoot: initial };
  const routedRoot = initial;
  const readScreen = () => ({
    modelOnScreen: !!viewer.currentModelRoot,
    firstModelOnly: firstModelOnly && viewer.currentModelRoot === routedRoot,
  });
  return { viewer, readScreen };
}

describe('the final rule (finalBootDocumentOutcome)', () => {
  it.each<[string, BootOperationEnd[], { modelOnScreen: boolean; firstModelOnly: boolean }, string]>([
    ['a model the session asked for is on screen', [], { modelOnScreen: true, firstModelOnly: false }, 'restored'],
    ['only the catalogue first model of a first visit', [], { modelOnScreen: true, firstModelOnly: true }, 'empty'],
    ['nothing on screen', [], { modelOnScreen: false, firstModelOnly: false }, 'empty'],
    ['every operation settled, model on screen', ['settled', 'settled'], { modelOnScreen: true, firstModelOnly: false }, 'restored'],
    ['every operation settled, nothing on screen', ['settled', 'settled'], { modelOnScreen: false, firstModelOnly: false }, 'empty'],
    ['the user took over, nothing on screen yet', ['settled', 'user-acted'], { modelOnScreen: false, firstModelOnly: false }, 'restored'],
  ])('%s', (_name, ends, screen, expected) => {
    expect(finalBootDocumentOutcome(ends, screen)).toBe(expected);
  });

  it('a load end: superseded is the user taking over, every other end carries no verdict', () => {
    expect(bootLoadEnd({ ok: true })).toBe('settled');
    expect(bootLoadEnd({ ok: false, error: 'network' })).toBe('settled');
    expect(bootLoadEnd({ ok: false, error: 'superseded' })).toBe('user-acted');
  });

  it('a superseded load counts as the user only when no CONNECT restore runs (Codex round 4)', () => {
    expect(bootLoadGateEnd('user-acted', false)).toBe('user-acted');
    expect(bootLoadGateEnd('user-acted', true)).toBe('settled');
    expect(bootLoadGateEnd('settled', true)).toBe('settled');
    expect(bootLoadGateEnd('settled', false)).toBe('settled');
  });

  it.each<[ConnectBootRestoreResult, BootOperationEnd]>([
    ['opened', 'settled'],
    ['unavailable', 'settled'],
    ['abandoned', 'user-acted'],
    ['skipped-unsaved-work', 'user-acted'],
  ])('a CONNECT restore end: %s -> %s', (result, expected) => {
    expect(connectRestoreEnd(result)).toBe(expected);
  });
});

describe('the outcome waits for every boot operation (publishBootOutcomeWhenAllSettled)', () => {
  beforeEach(() => { resetBootDocumentOutcomeForTests(); settleConnectRestoreOperation(null); });
  afterEach(() => { resetBootDocumentOutcomeForTests(); settleConnectRestoreOperation(null); vi.restoreAllMocks(); });

  it('no operation: publishes at once from the screen', async () => {
    const { readScreen } = makeScreen({ model: true });
    await publishBootOutcomeWhenAllSettled([], readScreen);
    expect(getBootDocumentOutcome()).toBe('restored');
  });

  it('no operation, only the catalogue first model: empty', async () => {
    const { readScreen } = makeScreen({ first: true }, true);
    await publishBootOutcomeWhenAllSettled([], readScreen);
    expect(getBootDocumentOutcome()).toBe('empty');
  });

  describe('the Firebase demo load', () => {
    function run() {
      const { viewer, readScreen } = makeScreen(null);
      const load = deferred<LoadResult>();
      const published = publishBootOutcomeWhenAllSettled([load.promise.then(bootLoadEnd)], readScreen);
      return { viewer, load, published };
    }

    it('stays pending while downloading, restored once the demo is on screen', async () => {
      const { viewer, load, published } = run();
      await flush();
      expect(getBootDocumentOutcome()).toBe('pending');
      viewer.currentModelRoot = { demo: true };
      load.resolve({ ok: true });
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('a failed load with nothing on screen -> empty', async () => {
      const { load, published } = run();
      load.resolve({ ok: false, error: 'network' });
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });

    // Codex round 3, finding 2: a failed load is not "empty" while another model is on screen.
    it('a failed load while another model is on screen -> restored', async () => {
      const { viewer, load, published } = run();
      viewer.currentModelRoot = { other: true };
      load.resolve({ ok: false, error: 'network' });
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    // Codex round 3, finding 2: the user picked another model; it may still be arriving.
    it('superseded by the user\'s pick, replacement still loading -> restored (never over it)', async () => {
      const { load, published } = run();
      load.resolve({ ok: false, error: 'superseded' });
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('a rejected load with nothing on screen -> empty, never pending', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { load, published } = run();
      load.reject(new Error('network'));
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });
  });

  describe('the deferred CONNECT restore', () => {
    /** The fallback model is on screen when the routing ends; the switch unloads it first. */
    function run() {
      const { viewer, readScreen } = makeScreen({ fallback: true });
      const published = publishBootOutcomeWhenAllSettled([awaitConnectRestoreOperation()], readScreen);
      const restore = deferred<ConnectBootRestoreResult>();
      return { viewer, restore, published };
    }

    it('stays pending until scheduled and settled', async () => {
      const { viewer, restore, published } = run();
      await flush();
      expect(getBootDocumentOutcome()).toBe('pending');
      settleConnectRestoreOperation(restore.promise);
      await flush();
      expect(getBootDocumentOutcome()).toBe('pending');
      viewer.currentModelRoot = { connectDocument: true };
      restore.resolve('opened');
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('nothing to restore after all: the routed screen decides (fallback on screen -> restored)', async () => {
      const { published } = run();
      settleConnectRestoreOperation(null);
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('project opened, no active document (fallback unloaded) -> empty', async () => {
      const { viewer, restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      viewer.currentModelRoot = null;
      restore.resolve('opened');
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });

    it('CONNECT unavailable, the fallback model still on screen -> restored', async () => {
      const { restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      restore.resolve('unavailable');
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('CONNECT unavailable, nothing on screen -> empty', async () => {
      const { viewer, restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      viewer.currentModelRoot = null;
      restore.resolve('unavailable');
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });

    it('the restore threw before unloading the fallback -> restored', async () => {
      const { restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      restore.reject(new Error('chunk load failed'));
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('the restore threw after the fallback was unloaded -> empty', async () => {
      const { viewer, restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      viewer.currentModelRoot = null;
      restore.reject(new Error('switch failed'));
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });

    it('the user opened a project meanwhile -> restored (stays shut)', async () => {
      const { viewer, restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      viewer.currentModelRoot = null;
      restore.resolve('abandoned');
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('unsaved work in the fallback project -> restored (stays shut)', async () => {
      const { restore, published } = run();
      settleConnectRestoreOperation(restore.promise);
      restore.resolve('skipped-unsaved-work');
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });
  });

  // Codex round 3, finding 1: a Firebase boot with a CONNECT restore pending must not settle
  // before CONNECT finished; a switch that unloads without opening a document leaves it empty.
  describe('Firebase load and CONNECT restore at the same time', () => {
    function run() {
      const { viewer, readScreen } = makeScreen(null);
      const load = deferred<LoadResult>();
      const restore = deferred<ConnectBootRestoreResult>();
      const published = publishBootOutcomeWhenAllSettled(
        [load.promise.then(bootLoadEnd).then(end => bootLoadGateEnd(end, true)), awaitConnectRestoreOperation()], readScreen,
      );
      settleConnectRestoreOperation(restore.promise);
      return { viewer, load, restore, published };
    }

    it('the demo loaded but CONNECT is still switching: pending; switch without a document -> empty', async () => {
      const { viewer, load, restore, published } = run();
      viewer.currentModelRoot = { demo: true };
      load.resolve({ ok: true });
      await flush();
      expect(getBootDocumentOutcome()).toBe('pending');
      viewer.currentModelRoot = null;
      restore.resolve('opened');
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });

    it('CONNECT finished first, the demo still loading: pending until it is on screen -> restored', async () => {
      const { viewer, load, restore, published } = run();
      restore.resolve('unavailable');
      await flush();
      expect(getBootDocumentOutcome()).toBe('pending');
      viewer.currentModelRoot = { demo: true };
      load.resolve({ ok: true });
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    // Codex round 4: CONNECT's switch supersedes the demo load (an automatic cancellation, not
    // the user) and then opens no document -> nothing on screen -> empty, the dashboard opens.
    it('CONNECT supersedes the demo and opens no document -> empty', async () => {
      const { viewer, load, restore, published } = run();
      viewer.currentModelRoot = null;
      load.resolve({ ok: false, error: 'superseded' });
      await flush();
      expect(getBootDocumentOutcome()).toBe('pending');
      restore.resolve('opened');
      await published;
      expect(getBootDocumentOutcome()).toBe('empty');
    });

    it('CONNECT supersedes the demo and opens its document -> restored', async () => {
      const { viewer, load, restore, published } = run();
      load.resolve({ ok: false, error: 'superseded' });
      viewer.currentModelRoot = { connectDocument: true };
      restore.resolve('opened');
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });

    it('CONNECT opened its document after the demo -> restored', async () => {
      const { viewer, load, restore, published } = run();
      viewer.currentModelRoot = { demo: true };
      load.resolve({ ok: true });
      viewer.currentModelRoot = { connectDocument: true };
      restore.resolve('opened');
      await published;
      expect(getBootDocumentOutcome()).toBe('restored');
    });
  });
});

/**
 * Codex round 2, finding 3: the boot routing's own automatic open
 * (`autoOpenProjectsDashboard` -> `openProjectsWhenBootSettled`) goes through
 * the shared startup decision — it waits until every boot operation settled
 * and takes the one verdict of the session.
 */
describe('the boot routing\'s automatic open waits for the restores (openProjectsWhenBootSettled)', () => {
  beforeEach(() => { resetBootDocumentOutcomeForTests(); settleConnectRestoreOperation(null); });
  afterEach(() => { resetBootDocumentOutcomeForTests(); settleConnectRestoreOperation(null); });

  function drive() {
    const open = vi.fn();
    const released = deferred<void>();
    released.resolve();
    const done = openProjectsWhenBootSettled({ whenReleased: () => released.promise, open });
    return { open, done };
  }

  it('a CONNECT restore pending: no open until it settled; restored -> never opens', async () => {
    setBootDocumentOutcome('pending');
    const { open, done } = drive();
    expect(hasBootProjectsOpenRequest()).toBe(true);
    await flush();
    expect(open).not.toHaveBeenCalled();
    expect(isStartupProjectsDecided()).toBe(false);
    setBootDocumentOutcome('restored');
    await expect(done).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(isStartupProjectsDecided()).toBe(true);
  });

  it('a CONNECT restore pending: settles empty -> opens once', async () => {
    setBootDocumentOutcome('pending');
    const { open, done } = drive();
    await flush();
    expect(open).not.toHaveBeenCalled();
    setBootDocumentOutcome('empty');
    await expect(done).resolves.toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(isStartupProjectsDecided()).toBe(true);
  });

  it('driven through the CONNECT restore operation: fallback kept on a rejection -> no open', async () => {
    const { readScreen } = makeScreen({ fallback: true });
    const published = publishBootOutcomeWhenAllSettled([awaitConnectRestoreOperation()], readScreen);
    const { open, done } = drive();
    const restore = deferred<ConnectBootRestoreResult>();
    settleConnectRestoreOperation(restore.promise);
    await flush();
    expect(open).not.toHaveBeenCalled();
    restore.reject(new Error('chunk load failed'));
    await published;
    await expect(done).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('driven through a superseded Firebase load: never opens over the replacement', async () => {
    const { readScreen } = makeScreen(null);
    const load = deferred<LoadResult>();
    const published = publishBootOutcomeWhenAllSettled([load.promise.then(bootLoadEnd)], readScreen);
    const { open, done } = drive();
    load.resolve({ ok: false, error: 'superseded' });
    await published;
    await expect(done).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('waits for the usage gate before opening', async () => {
    setBootDocumentOutcome('empty');
    const open = vi.fn();
    const released = deferred<void>();
    const done = openProjectsWhenBootSettled({ whenReleased: () => released.promise, open });
    await flush();
    expect(open).not.toHaveBeenCalled();
    released.resolve();
    await expect(done).resolves.toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('the verdict was already taken this session -> no second open', async () => {
    setBootDocumentOutcome('empty');
    markStartupProjectsDecided();
    const { open, done } = drive();
    await expect(done).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('no boot report (unknown) keeps the old behaviour: opens', async () => {
    const { open, done } = drive();
    await expect(done).resolves.toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

/**
 * The boot wires the pieces above (the boot itself is not run here): both
 * operations join the one publish, the CONNECT restore settles its operation
 * on every way out.
 */
describe('applyStartModel / scheduleConnectProjectRestore wire the one rule', () => {
  it('the Firebase demo load is an operation the outcome waits for, never fire-and-forget', () => {
    expect(bootSource).toContain('deferredBootLoad = loadModel(firebaseGlbUrl, { openContext }).then(bootLoadEnd);');
    expect(bootSource).toContain('if (deferredBootLoad) bootOperations.push(deferredBootLoad.then(end => bootLoadGateEnd(end, connectRestorePending)));');
    expect(bootSource).not.toMatch(/^\s*loadModel\(firebaseGlbUrl(?:, \{ openContext \})?\);/m);
  });

  it('a pending CONNECT restore is an operation too, also next to the Firebase load', () => {
    expect(bootSource).toContain('const connectRestorePending = getProjectStore().hasPendingConnectRestore === true;');
    expect(bootSource).toContain('if (connectRestorePending) bootOperations.push(awaitConnectRestoreOperation());');
    expect(bootSource).toContain('void publishBootOutcomeWhenAllSettled(bootOperations, () => ({');
  });

  it('the CONNECT restore settles its operation when it does not run, and when it does', () => {
    expect(bootSource).toContain('settleConnectRestoreOperation(null);');
    expect(bootSource).toContain('settleConnectRestoreOperation(restore);');
  });
});
