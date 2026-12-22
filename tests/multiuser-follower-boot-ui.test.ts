// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Browser tests with real authority/store/applier and in-memory transport; no model asset needed.
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Object3D } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { MultiuserPlugin } from '../src/plugins/multiuser-plugin';
import { createLoopbackPair } from '../src/core/multiuser/rv-mu-transport';
import { HOSTED_RELAY_URL, HOSTED_CONSENT_TEXT } from '../src/core/multiuser/rv-mu-join-gate';
import { resetFragmentSecretForTests } from '../src/core/hmi/password-gate-state';
import { MultiuserJoinDialogHost } from '../src/core/hmi/HMIShell';
import { MultiuserButton } from '../src/core/hmi/MultiuserButton';
import { requestWindow } from '../src/core/hmi/register-window';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { defineMultiuserFeature } from '../src/features/multiuser.register';
import { ensureMultiuserFromUrl } from '../src/features/multiuser-url';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { setFollowerNavigator } from '../src/core/multiuser/rv-follower-navigation';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { followerFixture } from './helpers/follower-fixture';
import { createCoreViewer, loadResult, resetModeStorage } from './helpers/core-toggle-viewer';

const cleanups: Array<() => void> = [];
const originalUrl = window.location.href;
beforeEach(() => {
  _resetFollowerBootForTests(false); setFollowerNavigator(() => {});
  localStorage.removeItem('rv-multiuser-settings'); resetModeStorage(); resetFragmentSecretForTests();
  document.cookie = 'rv_connect_origin=; Max-Age=0; path=/';
  history.replaceState(null, '', window.location.pathname);
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  history.replaceState(null, '', originalUrl);
  document.cookie = 'rv_connect_origin=; Max-Age=0; path=/';
  localStorage.removeItem('rv-multiuser-settings');
  _resetFollowerBootForTests(null); setFollowerNavigator(); resetSlotAuthority();
  vi.restoreAllMocks();
});

function fixture() {
  const f = followerFixture();
  const frames = new Set<() => void>();
  const events = new EventEmitter<ViewerEvents>();
  const host = { ...f.host, followerMode: f.mode, currentModelRoot: new Object3D(), registry: null,
    signalReapply: new SignalReapplyRegistry(),
    onBeforeFrame(cb: (dt: number, now: number) => void) {
      const frame = () => cb(1 / 60, performance.now()); frames.add(frame);
      return () => { frames.delete(frame); };
    },
  };
  const context = { followerMode: f.mode, multiuserFollowerHost: host,
    whenSceneReady: async () => {}, emit: events.emit.bind(events) } as unknown as PluginContext;
  const plugin = new MultiuserPlugin();
  plugin.init({} as RVViewer, context);
  const [client, peer] = createLoopbackPair();
  const factory = vi.fn(() => { expect(f.mode.active).toBe(true); return client; });
  plugin.transportFactory = factory;
  cleanups.push(() => { plugin.dispose(); peer.close(); f.mode.dispose(); });
  return { ...f, host, context, plugin, client, peer, factory, events,
    frame() { for (const cb of frames) cb(); } };
}

describe('model-independent feature registration and confirmation UI', () => {
  it('a URL activates the feature for an unrelated model, even with a selective empty plugin list', async () => {
    const f = fixture(), h = createCoreViewer();
    // The prototype harness has no EventEmitter constructor state. Supply a real bus
    // before FeatureLoader subscribes to scene and plugin lifecycle events.
    Object.assign(h.internals, { on: f.events.on.bind(f.events), off: f.events.off.bind(f.events) });
    h.emit.mockImplementation(f.events.emit.bind(f.events));
    Object.assign(h.internals, { _pluginContext: { forPlugin: () => f.context }, features: new FeatureLoader(h.viewer) });
    defineMultiuserFeature(h.viewer.features);
    history.replaceState(null, '', '?multiuserServer=wss%3A%2F%2Fforeign.example%2Frelay');
    cleanups.push(() => h.viewer.getPlugin<MultiuserPlugin>('multiuser')?.dispose());
    await h.load(loadResult([]));
    const plugin = h.viewer.getPlugin<MultiuserPlugin>('multiuser');
    expect(plugin).toBeTruthy(); expect(plugin?.snapshot.pendingConfirmation?.kind).toBe('foreign-relay');
    expect(h.viewer.getPluginOrigin('multiuser')).toBe('core');
    const first = plugin; await ensureMultiuserFromUrl(h.viewer);
    expect(h.viewer.getPlugin('multiuser')).toBe(first);
  });

  it('opening the panel or its button ensures Multiuser without a demo plugin', async () => {
    const f = fixture();
    const ensure = vi.fn().mockResolvedValue(undefined);
    const viewer = { getPlugin: () => null, features: { ensure }, on: f.events.on.bind(f.events) } as unknown as RVViewer;
    const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
    cleanups.push(() => { root.unmount(); node.remove(); });
    // Open through the registered window, as UI and MCP do (commands-mcp 2).
    // Rendering a window body alone is no longer an opening entry point.
    await requestWindow('close', 'multiuser', undefined, viewer);
    root.render(createElement(RVViewerProvider, { value: viewer }, createElement(MultiuserButton)));
    try {
      await vi.waitFor(() => expect(node.querySelector('button[aria-label="Multiuser"]')).not.toBeNull());
      node.querySelector<HTMLButtonElement>('button[aria-label="Multiuser"]')!.click();
      await vi.waitFor(() => expect(ensure).toHaveBeenCalledWith('multiuser', 'command:multiuser.panel'));
      await vi.waitFor(() => expect(node.querySelector('button[aria-label="Multiuser"]')!.getAttribute('aria-pressed')).toBe('true'));
      expect((await requestWindow('close', 'multiuser', undefined, viewer)).ok).toBe(true);
      await vi.waitFor(() => expect(node.querySelector('button[aria-label="Multiuser"]')!.getAttribute('aria-pressed')).toBe('false'));
      ensure.mockClear();
      expect((await requestWindow('open', 'multiuser', undefined, viewer)).ok).toBe(true);
      await vi.waitFor(() => expect(ensure).toHaveBeenCalledWith('multiuser', 'command:multiuser.panel'));
      await vi.waitFor(() => expect(node.querySelector('button[aria-label="Multiuser"]')!.getAttribute('aria-pressed')).toBe('true'));
    } finally {
      await requestWindow('close', 'multiuser', undefined, viewer);
    }
  });

  it('renders an early URL confirmation without an open panel and cancellation rejects it', async () => {
    const f = fixture(); f.plugin.joinSession(HOSTED_RELAY_URL, 'Ada');
    const viewer = { getPlugin: () => f.plugin, on: f.events.on.bind(f.events) } as unknown as RVViewer;
    const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
    cleanups.push(() => { root.unmount(); node.remove(); });
    root.render(createElement(RVViewerProvider, { value: viewer }, createElement(MultiuserJoinDialogHost)));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(HOSTED_CONSENT_TEXT));
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'));
    buttons.find(button => button.textContent === 'Cancel')!.click();
    await vi.waitFor(() => expect(f.plugin.snapshot.pendingConfirmation).toBeNull());
    expect(f.factory).not.toHaveBeenCalled(); expect(f.mode.active).toBe(false);
  });

  it('loads the shell consent dialog when a mounted host receives a new join request', async () => {
    _resetFollowerBootForTests(true);
    const f = fixture();
    const on = vi.fn(f.events.on.bind(f.events));
    const viewer = { getPlugin: () => f.plugin, on } as unknown as RVViewer;
    const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
    cleanups.push(() => { root.unmount(); node.remove(); });
    root.render(createElement(RVViewerProvider, { value: viewer }, createElement(MultiuserJoinDialogHost)));
    await vi.waitFor(() => expect(on).toHaveBeenCalledWith('multiuser-changed', expect.any(Function)));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await f.peer.open();
    f.plugin.joinSession(HOSTED_RELAY_URL, 'Ada', undefined, 'follower', 'room', { sessionKey: new Uint8Array(32) });
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain(HOSTED_CONSENT_TEXT));
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'));
    buttons.find(button => button.textContent === 'Join session')!.click();
    expect(f.mode.active).toBe(true);
    await vi.waitFor(() => expect(f.plugin.isConnected).toBe(true));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
