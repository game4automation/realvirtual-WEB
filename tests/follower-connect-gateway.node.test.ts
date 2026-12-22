// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2383 Phase 3, review 7/9: a follower boot never uses CONNECT gateway REST, even on a HEALTHY gateway.
 * The marker-cookie /webviewer channel is covered by mcp-bridge-ai-gate and the real-start frame suite.
 * Counterpart of the recorder exemption that was removed: the same ConnectPlugin against a gateway that
 * answers 200 on /health connects in the CONTROL boot (so the silence is not a dead mock) and does
 * nothing at all in the FOLLOWER boot (no probe, no polling, no interface load, no active-document POST).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

interface Call { path: string; method: string }

function healthyGateway() {
  const calls: Call[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ path: url.pathname, method });
    switch (url.pathname) {
      case '/health': return json({ status: 'ok', version: '6.9.0', build: 4242, buildDate: '2026-11-14',
        capabilities: { documentLease: true, multiuserRelay: true }, updateSupported: false, mappingConversion: true });
      case '/config/profiles': return json({ active: 'plant', projectScoped: true, profiles: [] });
      case '/license/status': return json({ tier: 'commercial', registered: true });
      case '/config/interfaces': return json([]);
      case '/interface-types': return json([]);
      case '/project/active-document': return json({ ok: true });
      default: return json({});
    }
  });
  return { calls, fetchMock };
}

async function boot(follower: boolean) {
  vi.resetModules();
  const gateway = healthyGateway();
  vi.stubGlobal('fetch', gateway.fetchMock);
  vi.stubGlobal('window', { location: new URL(`http://localhost:5100/${follower ? '?muRole=follower' : ''}`),
    addEventListener() {}, removeEventListener() {} });
  const flag = await import('../src/core/engine/rv-follower-flag');
  flag._resetFollowerBootForTests(follower);
  const { ConnectPlugin } = await import('../src/plugins/connect-plugin');
  const state = await import('../src/core/hmi/connect-state');
  const { getProjectStore } = await import('../src/core/project/project-store');
  const plugin = new ConnectPlugin();
  plugin.init(undefined, { isModelLoadInProgress: () => false, setLiveAttachState() {} } as never);
  return { gateway, plugin, flag, state, store: getProjectStore() };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('CONNECT gateway auto-connect in a follower boot (healthy gateway answers)', () => {
  it('CONTROL: the plugin probes /health, connects, loads interfaces, polls and notifies the active document', async () => {
    const { gateway, plugin, state, store } = await boot(false);
    try {
      await vi.waitFor(() => expect(state.getConnectSnapshot().state, JSON.stringify(gateway.calls) + state.getConnectSnapshot().errorMessage).toBe('connected'), { timeout: 30_000 });
      const paths = gateway.calls.map(c => c.path);
      expect(paths).toContain('/health');
      expect(paths).toContain('/config/interfaces');
      await vi.waitFor(() => expect(gateway.calls.map(c => c.path)).toContain('/status'), { timeout: 30_000 });
      store.notifyProjectChanged();
      await vi.waitFor(() => expect(gateway.calls).toContainEqual({ path: '/project/active-document', method: 'POST' }), { timeout: 30_000 });
    } finally {
      plugin.dispose();
      // Let the in-flight requests of this boot land on its own mock, never on the next test's.
      await new Promise(resolve => setTimeout(resolve, 600));
    }
  }, 60_000);

  it('FOLLOWER: no probe, no connect, no polling, no interface load, no POST - and the store stays disconnected', { timeout: 60_000 }, async () => {
    const { gateway, plugin, flag, state, store } = await boot(true);
    try {
      store.notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(gateway.calls).toEqual([]);
      expect(gateway.fetchMock).not.toHaveBeenCalled();
      expect(state.getConnectSnapshot().state).toBe('disconnected');
      expect(flag.followerSkippedSubsystems()).toContain('connect-gateway');
      // Even a forced `connected` state (never reachable in a follower) cannot notify the gateway.
      state._store.set({ state: 'connected' });
      expect(state._mayNotifyConnect()).toBe(false);
      store.notifyProjectChanged();
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(gateway.calls).toEqual([]);
    } finally { plugin.dispose(); }
  });

  it('FOLLOWER on a CONNECT-served page resolves the relay from the page origin alone, with the gateway untouched', { timeout: 60_000 }, async () => {
    const { gateway, plugin, state } = await boot(true);
    try {
      const gate = await import('../src/core/multiuser/rv-mu-join-gate');
      // CONNECT marks the page it serves with this cookie; the relay URL derives from the page origin only.
      expect(state.isServedByConnectOrigin(`${state.ORIGIN_MARKER_COOKIE}=1`)).toBe(true);
      for (const cookie of ['', `${state.ORIGIN_MARKER_COOKIE}=0`, `other_${state.ORIGIN_MARKER_COOKIE}=1`]) {
        expect(state.isServedByConnectOrigin(cookie)).toBe(false);
      }
      const origin = 'http://192.168.1.20:5100';
      const decision = gate.decideJoin({ relayUrl: `${origin.replace(/^http/, 'ws')}/multiuser`, pageOrigin: origin,
        connectOrigin: origin, transport: 'connect', hostedConsentGiven: false, fromLink: true });
      expect(decision).toEqual({ action: 'connect', relayUrl: 'ws://192.168.1.20:5100/multiuser' });
      expect(gateway.calls).toEqual([]);
    } finally { plugin.dispose(); }
  });
});
