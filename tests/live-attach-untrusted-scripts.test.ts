// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { ScriptConsentDialog } from '../src/core/hmi/ScriptConsentDialog';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { ConnectPlugin } from '../src/plugins/connect-plugin';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import { BaseIndustrialInterface } from '../src/interfaces/base-industrial-interface';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { byteOriginOf, carryByteOrigin, classifyByteOrigin, createDocumentUrl, readTrackedBody,
  restoreCodeOrigin, trustedCodeOrigin } from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { computeWebComponentNodePath } from '../src/core/engine/rv-web-component-registry';
import { _resetConnectStore, connectToServer, setServerUrl } from '../src/core/hmi/connect-store';
import {
  _resetCodeConsentForTests, answerCodeConsent, isCodeConsentOpen, pendingCodeConsent,
  scriptConsentOrigins, scriptOriginConsentKey, setCodeConsent,
} from '../src/core/project/rv-code-consent';

let handle: TestViewerHandle | null = null;
beforeEach(() => {
  _resetCodeConsentForTests();
  _resetConnectStore();
  localStorage.setItem('rv-connect-autoconnect-optout', '1');
});
afterEach(() => {
  cleanup();
  handle?.dispose(); handle = null;
  vi.restoreAllMocks();
  _resetCodeConsentForTests();
  _resetConnectStore();
  localStorage.removeItem('rv-connect-autoconnect-optout');
});

const CODE = "function setup(self) { self.signal('Trust.Started').set(true); return {}; }";
function script(name = 'Script'): Object3D {
  const node = new Object3D(); node.name = name;
  node.userData.realvirtual = { WebComponent: { Active: true, Code: CODE } };
  return node;
}

async function world(realInterface = false) {
  render(createElement(ScriptConsentDialog));
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  viewer.use({ id: 'trust-test-signals', order: -1, onModelLoaded(result) {
    result.signalStore.register('Trust.Started', 'Trust/Started', false, 'PLCInputBool');
  } });
  const scripts = new WebComponentPlugin({ allowScripts: true, callDeadlineMs: 200 });
  viewer.use(scripts);
  const connect = vi.fn(async () => {}), disconnect = vi.fn();
  class TestInterface extends BaseIndustrialInterface {
    readonly id = 'test-interface';
    readonly protocolName = 'Test';
    protected async doConnect() { await connect(); }
    protected doDisconnect() { disconnect(); }
    protected sendSignals() {}
    protected async doDiscoverSignals() { return []; }
  }
  const iface = realInterface ? new TestInterface()
    : { id: 'test-interface', onModelLoaded: vi.fn(), connect, disconnect } as unknown as BaseIndustrialInterface;
  const manager = new InterfaceManager();
  manager.register(iface);
  viewer.use(manager);
  async function load(shared = true) {
    const root = new Group(); root.name = 'TrustModel'; root.add(script());
    const data = await objectToGlb(root);
    const url = shared ? 'https://foreign.test/model.glb' : '/p/local.glb';
    if (shared) {
      carryByteOrigin(data, classifyByteOrigin(url));
    } else {
      // Model a warm same-origin load. The loader rechecks this digest on the generated GLB.
      const source = new URL(url, location.href).href;
      const cached = new Blob([data]);
      const digest = await digestOfBytes(data);
      if (!digest) throw new Error('Missing fixture digest');
      restoreCodeOrigin(cached, { ...classifyByteOrigin(source), digest }, url);
      carryByteOrigin(data, byteOriginOf(cached));
      expect(trustedCodeOrigin(byteOriginOf(data))).toBe(true);
    }
    await act(async () => {
      await viewer.loadModel(url, {
        data, selfContained: true,
        ...(shared ? { scriptTrust: 'share-main' as const, trust: { trusted: false },
          provenance: { trusted: false, source: 'share' as const } } : {}),
      });
    });
  }
  return { viewer, scripts, manager, iface, connect, disconnect, load };
}

async function restorePlacementOrigin(root: Group, url: string, matches = true) {
  const bytes = await objectToGlb(root);
  const digest = await digestOfBytes(bytes);
  if (!digest) throw new Error('Missing fixture digest');
  const blob = new Blob([bytes]);
  restoreCodeOrigin(blob, { ...classifyByteOrigin(url), digest }, matches ? url : url + '?different');
  // An own-origin document behind a blob has code evidence while its Live
  // classification stays foreign, including on the loopback browser runner.
  carryByteOrigin(bytes, byteOriginOf(blob));
  const lease = await createDocumentUrl(new Uint8Array(bytes), {
    manifest: byteOriginOf(blob), closed: false, releases: new Set(),
  });
  try { carryByteOrigin(root, byteOriginOf(await readTrackedBody(await fetch(lease.url)))); }
  finally { lease.release(); }
}

describe('untrusted scripts and live attach', () => {
  it.each([false, true])('hosted placement before and after byte verification keeps the Live question (verified=%s)', async verified => {
    const w = await world();
    await w.load(false);
    await w.scripts.whenWired();
    const url = location.origin + '/p/codeB/part.glb';
    const root = new Group(); root.name = 'Hosted'; root.userData._layoutId = 'hosted';
    root.add(script('HostedScript'));
    await restorePlacementOrigin(root, url, verified);
    expect(trustedCodeOrigin(byteOriginOf(root))).toBe(verified);
    expect(byteOriginOf(root).originClass).toBe('foreign-or-unknown');
    w.viewer.currentModelRoot!.add(root);
    act(() => w.viewer.emit('layout-content-added', { root } as never));
    if (!verified) {
      expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: false });
      act(() => answerCodeConsent(pendingCodeConsent()!.id, true));
    }
    expect(pendingCodeConsent()).toBeNull();
    await w.scripts.whenWired();
    expect(w.scripts.instances.filter(i => i.node.name === 'HostedScript')).toHaveLength(1);
    expect(w.viewer.untrustedScriptsRunning).toBe(true);
    expect(w.connect).not.toHaveBeenCalled();
    for (const allow of [false, true]) {
      let work!: Promise<void>;
      act(() => { work = w.manager.activate('test-interface', INTERFACE_DEFAULTS); });
      expect(pendingCodeConsent()?.kind).toBe('live-attach');
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(w.connect).not.toHaveBeenCalled();
      act(() => answerCodeConsent(pendingCodeConsent()!.id, allow));
      await work;
      expect(w.connect).toHaveBeenCalledTimes(allow ? 1 : 0);
    }
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it.each([
    { hosted: false, allow: true }, { hosted: false, allow: false },
    { hosted: true, allow: true }, { hosted: true, allow: false },
  ])('auto-reconnect retains the active reservation and asks before placement scripts run: hosted=$hosted Run=$allow', async ({ hosted, allow }) => {
    const w = await world(true);
    await w.load(false); await w.scripts.whenWired();
    await w.manager.activate('test-interface', { ...INTERFACE_DEFAULTS, autoConnect: true });
    const assertActive = () => {
      expect(w.manager.activeId).toBe('test-interface');
      expect(w.viewer.liveAttachState.interfaceActive).toBe(true);
    };
    assertActive();
    w.iface.disconnect(); // Keep the manager active, as on a lost transport.
    assertActive();
    let finishReconnect!: () => void;
    const reconnecting = new Promise<void>(resolve => { finishReconnect = resolve; });
    w.connect.mockImplementationOnce(() => reconnecting);
    const reloaded = vi.spyOn(w.iface, 'onModelLoaded');
    await w.load(false); await w.scripts.whenWired();
    await waitFor(() => expect(w.connect).toHaveBeenCalledTimes(2));
    expect(reloaded).toHaveBeenCalled(); // The real base class's reconnect path.
    assertActive();
    const placed = new Group(); placed.name = 'ReconnectPlacement'; placed.userData._layoutId = 'reconnect';
    placed.add(script('ReconnectScript'));
    if (hosted) {
      const url = location.origin + '/p/codeB/reconnect.glb';
      await restorePlacementOrigin(placed, url);
      expect(trustedCodeOrigin(byteOriginOf(placed))).toBe(true);
    } else {
      setCodeConsent(scriptOriginConsentKey('https://foreign.test'), true);
      carryByteOrigin(placed, classifyByteOrigin('https://foreign.test/part.glb'));
    }
    w.viewer.currentModelRoot!.add(placed);
    act(() => w.viewer.emit('layout-content-added', { root: placed } as never));
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true });
    expect(screen.getByText(/Scripts can write signals to the machine/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: allow ? 'Run' : "Don't run" }));
    await w.scripts.whenWired();
    expect(w.scripts.instances.some(i => i.node.name === 'ReconnectScript')).toBe(allow);
    assertActive();
    expect(w.iface.isConnected).toBe(false); // Consent was required during reconnect too.
    finishReconnect();
    await waitFor(() => expect(w.iface.isConnected).toBe(true));
    assertActive();
    w.manager.deactivate();
    expect(w.viewer.liveAttachState.interfaceActive).toBe(false);
  });

  it.each(['keep', 'stop', 'cancel'] as const)('manual share connection: %s', async choice => {
    const w = await world();
    await w.load();
    await w.scripts.whenWired();
    expect(isCodeConsentOpen()).toBe(false); // Share loading stays unchanged.
    expect(w.viewer.untrustedScriptsRunning).toBe(true);
    const instance = w.scripts.instances[0];
    const path = instance.nodePath;
    let attaching!: Promise<void>;
    act(() => { attaching = w.manager.activate('test-interface', INTERFACE_DEFAULTS); });
    expect(w.viewer.liveAttachState.interfaceActive).toBe(true); // Reservation, before async connect.
    expect(w.connect).not.toHaveBeenCalled();
    expect(screen.getByText(/scripts write signals to the machine/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    const label = choice === 'keep' ? 'Connect and keep scripts running'
      : choice === 'stop' ? 'Connect and stop scripts' : 'Cancel';
    await userEvent.click(screen.getByRole('button', { name: label }));
    await attaching;
    await w.scripts.whenWired();
    expect(w.connect).toHaveBeenCalledTimes(choice === 'cancel' ? 0 : 1);
    expect(w.viewer.liveAttachState.interfaceActive).toBe(choice !== 'cancel');
    expect(instance.isDisposed).toBe(choice === 'stop');
    expect(w.viewer.untrustedScriptsRunning).toBe(choice !== 'stop');
    if (choice === 'stop') {
      w.scripts.reload(path, CODE);
      expect(await w.scripts.reloadOrCreate(path, CODE)).toBe(false);
      await w.scripts.setAllowScripts(true);
      expect(w.scripts.instances).toHaveLength(0);
      // Plugin toggling is not a new document load and cannot undo Stop.
      w.viewer.setPluginUserEnabled('web-component', false);
      w.viewer.setPluginUserEnabled('web-component', true);
      await w.scripts.whenWired();
      expect(w.scripts.instances).toHaveLength(0);
      w.manager.deactivate();
      await w.load();
      await w.scripts.whenWired();
      expect(w.scripts.instances).toHaveLength(1);
    }
  });

  it.each([true, false])('connected load asks even with Always saved; Run=%s', async allow => {
    const w = await world();
    await w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    setCodeConsent(scriptOriginConsentKey('https://foreign.test'), true);
    await w.load();
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true });
    expect(screen.getByText(/Scripts can write signals to the machine/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(w.viewer.signalStore?.get('Trust.Started')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: allow ? 'Run' : "Don't run" }));
    await w.scripts.whenWired();
    expect(w.scripts.instances).toHaveLength(allow ? 1 : 0);
    expect(w.viewer.signalStore?.get('Trust.Started')).toBe(allow);
    expect(w.manager.activeId).toBe('test-interface');
    expect(w.disconnect).not.toHaveBeenCalled();
    // Neither the connected response nor a forged Always flag persists live consent.
    await w.load();
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true });
    act(() => answerCodeConsent(pendingCodeConsent()!.id, false, true));
    await w.scripts.whenWired();
  });

  it('asks separately for two placed documents from the same origin while connected', async () => {
    const w = await world(); await w.load(false); await w.scripts.whenWired();
    await w.manager.activate('test-interface', INTERFACE_DEFAULTS);
    for (const name of ['A', 'B']) {
      const placed = new Group(); placed.name = name; placed.userData._layoutId = name;
      carryByteOrigin(placed, classifyByteOrigin('https://foreign.test/part.glb'));
      placed.add(script(`${name}Script`)); w.viewer.currentModelRoot!.add(placed);
      act(() => w.viewer.emit('layout-content-added', { root: placed } as never));
    }
    const first = pendingCodeConsent()!;
    expect(first).toMatchObject({ kind: 'script', connected: true, count: 1 });
    act(() => answerCodeConsent(first.id, true, true));
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', connected: true, count: 1 });
    expect(pendingCodeConsent()!.id).not.toBe(first.id);
    act(() => answerCodeConsent(pendingCodeConsent()!.id, false));
    await w.scripts.whenWired();
    expect(w.scripts.instances.map(i => i.node.name).sort()).toEqual(['AScript', 'Script']);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it('Escape cancels attach, and Enter on the dialog does not choose a connection policy', async () => {
    const w = await world(); await w.load(); await w.scripts.whenWired();
    let attaching!: Promise<void>;
    act(() => { attaching = w.manager.activate('test-interface', INTERFACE_DEFAULTS); });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('dialog')));
    await userEvent.keyboard('{Enter}');
    expect(isCodeConsentOpen()).toBe(true);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.keyboard('{Escape}');
    await attaching;
    expect(w.connect).not.toHaveBeenCalled();
    expect(w.viewer.liveAttachState.interfaceActive).toBe(false);
    expect(w.scripts.instances).toHaveLength(1);
  });

  it.each([true, 'stop', false] as const)('CONNECT stream waits for its own attach decision: %s', async answer => {
    const w = await world(); await w.load(false); await w.scripts.whenWired();
    setCodeConsent(scriptOriginConsentKey('https://foreign.test'), true);
    const placed = new Group(); placed.name = 'Foreign'; placed.userData._layoutId = 'foreign';
    carryByteOrigin(placed, classifyByteOrigin('https://foreign.test/part.glb'));
    placed.add(script('ForeignScript')); w.viewer.currentModelRoot!.add(placed);
    w.viewer.emit('layout-content-added', { root: placed } as never);
    await w.scripts.whenWired();
    expect(w.viewer.untrustedScriptsRunning).toBe(true);
    const streamConnect = vi.spyOn(WebSocketRealtimeInterface.prototype, 'connect').mockResolvedValue();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(
      String(input).includes('/health') ? JSON.stringify({ status: 'ok' }) : '[]',
      { headers: { 'Content-Type': 'application/json' } },
    ));
    setServerUrl('http://127.0.0.1:8765');
    const plugin = new ConnectPlugin(); w.viewer.use(plugin);
    await act(async () => { await connectToServer(); });
    expect(pendingCodeConsent()).toMatchObject({ kind: 'live-attach' });
    expect(w.viewer.liveAttachState.connectStream).toBe(true);
    expect(streamConnect).not.toHaveBeenCalled();
    act(() => answerCodeConsent(pendingCodeConsent()!.id, answer));
    await waitFor(() => expect(w.viewer.liveAttachState.connectStream).toBe(answer !== false));
    if (answer !== false) await waitFor(() => expect(streamConnect).toHaveBeenCalledTimes(1));
    else expect(streamConnect).not.toHaveBeenCalled();
    expect(w.scripts.instances).toHaveLength(answer === 'stop' ? 0 : 2);
    plugin.onDeactivate();
    expect(w.viewer.liveAttachState.connectStream).toBe(false);
    const node = w.viewer.currentModelRoot!.getObjectByName('ForeignScript')!;
    if (answer === 'stop') expect(await w.scripts.reloadOrCreate(computeWebComponentNodePath(node), CODE)).toBe(false);
  });
});
