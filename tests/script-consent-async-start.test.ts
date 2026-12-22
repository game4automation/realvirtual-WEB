// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import type { BaseIndustrialInterface } from '../src/interfaces/base-industrial-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { byteOriginOf, carryByteOrigin, classifyByteOrigin, createDocumentUrl, readTrackedBody,
  restoreCodeOrigin, trustedCodeOrigin } from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { computeWebComponentNodePath } from '../src/core/engine/rv-web-component-registry';
import {
  resetBootDocumentOutcomeForTests, setBootDocumentOutcome, whenBootDocumentOutcomeSettled,
} from '../src/core/hmi/projects/boot-document-outcome';
import {
  _resetCodeConsentForTests, answerCodeConsent, isCodeConsentOpen, pendingCodeConsent,
  registerCodeConsentHost, requestScriptCodeConsent, resetCodeConsent, scriptOriginConsentKey, setCodeConsent,
} from '../src/core/project/rv-code-consent';

let handle: TestViewerHandle | null = null;
beforeEach(() => { _resetCodeConsentForTests(); });
afterEach(() => {
  handle?.dispose(); handle = null;
  _resetCodeConsentForTests();
  vi.restoreAllMocks();
});

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
const ORIGIN = 'https://foreign.test';
const CODE = "function setup(self) { self.signal('Async.Started').set(true); return {}; }";
async function world(cold = false) {
  const unregister = registerCodeConsentHost('script');
  setCodeConsent(scriptOriginConsentKey(ORIGIN), true);
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  viewer.use({ id: 'async-trust-signals', order: -1, onModelLoaded(result) {
    result.signalStore.register('Async.Started', 'Async/Started', false, 'PLCInputBool');
  } });
  const hostGate = latch();
  if (!cold) hostGate.release();
  const createHost = vi.fn(async () => { await hostGate.promise; return RVScriptHost.create(); });
  const scripts = new WebComponentPlugin({ allowScripts: true, createHost, callDeadlineMs: 200 });
  viewer.use(scripts);
  const connect = vi.fn(async () => {}), disconnect = vi.fn();
  const manager = new InterfaceManager();
  manager.register({ id: 'test-interface', onModelLoaded: vi.fn(), connect, disconnect } as unknown as BaseIndustrialInterface);
  viewer.use(manager);
  async function load(hosted = false) {
    const root = new Group(); root.name = 'AsyncModel';
    const node = new Object3D(); node.name = 'Script';
    node.userData.realvirtual = { WebComponent: { Active: true, Code: CODE } };
    root.add(node);
    let data = await objectToGlb(root);
    const url = hosted ? location.origin + '/p/codeB/model.glb' : `${ORIGIN}/model.glb`;
    if (hosted) {
      const digest = await digestOfBytes(data);
      if (!digest) throw new Error('Missing fixture digest');
      const cached = new Blob([data]);
      restoreCodeOrigin(cached, { ...classifyByteOrigin(url), digest }, url);
      carryByteOrigin(data, byteOriginOf(cached));
      // The loopback runner needs own-origin evidence. Blob transport keeps
      // the independent foreign Live classification exercised by this test.
      const lease = await createDocumentUrl(new Uint8Array(data), {
        manifest: byteOriginOf(cached), closed: false, releases: new Set(),
      });
      try { data = await readTrackedBody(await fetch(lease.url)); }
      finally { lease.release(); }
      expect(trustedCodeOrigin(byteOriginOf(data))).toBe(true);
    } else carryByteOrigin(data, classifyByteOrigin(url));
    await viewer.loadModel(url, { data, selfContained: true });
  }
  return { viewer, scripts, manager, connect, disconnect, createHost, hostGate, load, unregister };
}

describe('script consent across asynchronous start paths', () => {
  it.each([true, false])('a connection reserved during the WASM wait requires connected consent; Run=%s', async allow => {
    const w = await world(true);
    const connectionGate = latch();
    w.connect.mockImplementation(() => connectionGate.promise);
    await w.load();
    await vi.waitFor(() => expect(w.createHost).toHaveBeenCalledTimes(1));
    expect(w.scripts.instances).toHaveLength(0);
    const attaching = w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    expect(w.viewer.liveAttachState.interfaceActive).toBe(true);
    await vi.waitFor(() => expect(w.connect).toHaveBeenCalledTimes(1));
    w.hostGate.release();
    await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true }));
    expect(w.viewer.signalStore?.get('Async.Started')).toBe(false);
    answerCodeConsent(pendingCodeConsent()!.id, allow);
    await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(allow ? 1 : 0);
    expect(w.viewer.signalStore?.get('Async.Started')).toBe(allow);
    expect(w.viewer.liveAttachState.interfaceActive).toBe(true);
    connectionGate.release(); await attaching;
  });

  it.each([false, true])('hosted byte evidence during WASM startup respects Live state and load switch=%s', async switched => {
    const w = await world(true);
    await w.load(true);
    await vi.waitFor(() => expect(w.createHost).toHaveBeenCalledTimes(1));
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.viewer.modelProvenance).toMatchObject({ originClass: 'foreign-or-unknown', trusted: false });
    expect(w.connect).not.toHaveBeenCalled();
    await w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    const signals = w.viewer.signalStore!;
    if (switched) w.viewer.clearModel();
    w.hostGate.release();
    if (!switched) {
      await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true }));
      answerCodeConsent(pendingCodeConsent()!.id, false);
    }
    await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(0);
    expect(signals.get('Async.Started')).toBe(false);
    expect(pendingCodeConsent()).toBeNull();
    expect(w.connect).toHaveBeenCalledTimes(1);
  });

  it('a document switch invalidates a cold start before it can ask about or write to the next document', async () => {
    const w = await world(true); await w.load();
    await vi.waitFor(() => expect(w.createHost).toHaveBeenCalledTimes(1));
    await w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    const oldStore = w.viewer.signalStore!;
    w.viewer.clearModel();
    w.hostGate.release();
    await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(0);
    expect(oldStore.get('Async.Started')).toBe(false);
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.viewer.untrustedScriptsRunning).toBe(false);
    // A fresh load asks for itself, despite the old origin's stored grant.
    await w.load();
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true });
    answerCodeConsent(pendingCodeConsent()!.id, true);
    await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(1);
  });

  it('Stop cancels a waiting hot reload and locks every restart path until the next load', async () => {
    const w = await world(); await w.load(); await w.scripts.whenWired();
    const instance = w.scripts.instances[0];
    const path = computeWebComponentNodePath(instance.node);
    const attaching = w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    expect(pendingCodeConsent()).toMatchObject({ kind: 'live-attach' });
    const reload = w.scripts.reloadOrCreate(path, CODE);
    answerCodeConsent(pendingCodeConsent()!.id, 'stop');
    await attaching;
    expect(await reload).toBe(false);
    await w.scripts.whenWired();
    expect(instance.isDisposed).toBe(true);
    expect(w.viewer.untrustedScriptsRunning).toBe(false);
    w.scripts.reload(path, CODE);
    await w.scripts.setAllowScripts(true);
    expect(await w.scripts.reloadOrCreate(path, CODE)).toBe(false);
    expect(w.scripts.instances).toHaveLength(0);
    expect(isCodeConsentOpen()).toBe(false);
    await w.load();
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true });
    answerCodeConsent(pendingCodeConsent()!.id, true);
    await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(1);
  });

  it('Cancel preserves scripts and leaves the next manual connection free to ask again', async () => {
    const w = await world(); await w.load(); await w.scripts.whenWired();
    const first = w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    answerCodeConsent(pendingCodeConsent()!.id, false); await first;
    expect(w.connect).not.toHaveBeenCalled();
    expect(w.viewer.liveAttachState.interfaceActive).toBe(false);
    expect(w.viewer.untrustedScriptsRunning).toBe(true);
    const next = w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    expect(pendingCodeConsent()).toMatchObject({ kind: 'live-attach' });
    answerCodeConsent(pendingCodeConsent()!.id, true); await next;
    expect(w.connect).toHaveBeenCalledTimes(1);
    expect(w.scripts.instances).toHaveLength(1);
  });

  it('Keep covers a hot reload already waiting for the same document, without another question', async () => {
    const w = await world(); await w.load(); await w.scripts.whenWired();
    const attaching = w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    const reload = w.scripts.reloadOrCreate(w.scripts.instances[0].nodePath, CODE);
    answerCodeConsent(pendingCodeConsent()!.id, true);
    await attaching;
    expect(await reload).toBe(true);
    await w.scripts.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.scripts.instances).toHaveLength(1);
  });

  it('a document switch cancels an attach even between the answer and its async continuation', async () => {
    const w = await world(); await w.load(); await w.scripts.whenWired();
    const attaching = w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    answerCodeConsent(pendingCodeConsent()!.id, true);
    w.viewer.clearModel();
    await attaching;
    expect(w.connect).not.toHaveBeenCalled();
    expect(w.viewer.liveAttachState.interfaceActive).toBe(false);
    expect(isCodeConsentOpen()).toBe(false);
  });

  it('a stale connected answer cannot release the next load', async () => {
    const w = await world();
    await w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    await w.load();
    const oldId = pendingCodeConsent()!.id;
    await w.load();
    const nextId = pendingCodeConsent()!.id;
    expect(nextId).not.toBe(oldId);
    answerCodeConsent(oldId, true);
    expect(pendingCodeConsent()!.id).toBe(nextId);
    expect(w.scripts.instances).toHaveLength(0);
    answerCodeConsent(nextId, true); await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(1);
  });

  it('without a dialog host neither running scripts nor saved Always can authorize live attach', async () => {
    const w = await world(); await w.load(); await w.scripts.whenWired();
    w.unregister();
    await w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    expect(w.connect).not.toHaveBeenCalled();
    expect(w.viewer.liveAttachState.interfaceActive).toBe(false);
    expect(w.scripts.instances).toHaveLength(1);
  });

  it('a failed asynchronous connection releases its reservation', async () => {
    const w = await world();
    w.connect.mockRejectedValue(new Error('controller unavailable'));
    await expect(w.manager.activate('test-interface', INTERFACE_DEFAULTS)).rejects.toThrow('controller unavailable');
    expect(w.viewer.liveAttachState.interfaceActive).toBe(false);
    expect(w.manager.activeId).toBeNull();
    expect(w.disconnect).toHaveBeenCalledTimes(1);
  });

  it('disposing a booting viewer cancels only its question and leaves the other host active', async () => {
    const a = await world();
    a.unregister();
    resetCodeConsent(scriptOriginConsentKey(ORIGIN));
    const b = {};
    const release = registerCodeConsentHost('script', b);
    try {
      setBootDocumentOutcome('pending');
      await a.load();
      const first = pendingCodeConsent(a.viewer)!;
      // Join the same scoped question to observe the denial directly.
      if (first.kind !== 'script') throw new Error('Expected startup script consent');
      const cancelled = requestScriptCodeConsent(first.origin, 1, first.scope, false, first.key, undefined,
        { owner: a.viewer, settled: whenBootDocumentOutcomeSettled() });
      const other = requestScriptCodeConsent(ORIGIN, 1, {}, false, undefined, undefined,
        { owner: b, settled: whenBootDocumentOutcomeSettled() });
      handle!.dispose();
      handle = null;
      expect(await cancelled).toBe(false);
      await a.scripts.whenWired();
      expect(a.createHost).not.toHaveBeenCalled();
      expect(a.scripts.instances).toHaveLength(0);
      const next = pendingCodeConsent(b)!;
      expect(next.id).not.toBe(first.id);
      setBootDocumentOutcome('restored');
      await Promise.resolve();
      answerCodeConsent(first.id, true, false, a.viewer);
      expect(pendingCodeConsent(b)).toBe(next);
      answerCodeConsent(next.id, true, false, b);
      expect(await other).toBe(true);
      expect(isCodeConsentOpen()).toBe(false);
    } finally {
      release();
      resetBootDocumentOutcomeForTests();
    }
  });
});
