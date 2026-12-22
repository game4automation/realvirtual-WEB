// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const queryModuleLoaded = vi.fn();

beforeEach(() => {
  vi.resetModules();
  queryModuleLoaded.mockClear();
  vi.doMock('../src/core/hmi/connect-agent-approval-fetch', async () => {
    queryModuleLoaded();
    return vi.importActual('../src/core/hmi/connect-agent-approval-fetch');
  });
});

afterEach(async () => {
  const { _resetFollowerBootForTests } = await import('../src/core/engine/rv-follower-flag');
  _resetFollowerBootForTests();
  vi.doUnmock('../src/core/hmi/connect-agent-approval-fetch');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connectedBoot(follower: boolean) {
  const location = new URL(`http://localhost:5177/${follower ? '?muRole=follower' : ''}`);
  vi.stubGlobal('location', location);
  const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
    alwaysAllowLocalAgents: true, version: '2026-11', licenseAccepted: true,
  }), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  const flag = await import('../src/core/engine/rv-follower-flag');
  flag._resetFollowerBootForTests(follower);
  const { _store } = await import('../src/core/hmi/connect-state');
  // Exercise the approval callers even when CONNECT is already marked connected.
  _store.set({ state: 'connected', serverUrl: location.origin });
  const consent = await import('../src/core/hmi/ai-consent-store');
  return { fetcher, flag, consent, location };
}

// Each case re-imports the consent + CONNECT state graph after resetModules: cold transforms take seconds.
describe('CONNECT agent approval during follower boot (plan-2383)', { timeout: 30_000 }, () => {
  it('skips synchronously before loading the query or fetching, and remains safe for finally callers', async () => {
    const { fetcher, flag, consent } = await connectedBoot(true);
    const finished = vi.fn();
    const refresh = consent.refreshConnectAgentApproval();
    expect.soft(flag.followerSkippedSubsystems()).toEqual(['connect-gateway']);
    await expect(refresh.finally(finished)).resolves.toBeUndefined();
    expect(finished).toHaveBeenCalledTimes(1);
    expect.soft(queryModuleLoaded).not.toHaveBeenCalled();
    expect.soft(fetcher).not.toHaveBeenCalled();
    expect(consent.getConnectAgentApproval()).toBeNull();
    // The guard runs before the generation increment: a follower call must not mark an earlier response stale.
    expect(consent.isCurrentApprovalGeneration(0)).toBe(true);
  });

  it('loads the real query and makes exactly one GET /agent-approval for a connected non-follower', async () => {
    const { fetcher, flag, consent, location } = await connectedBoot(false);
    await consent.refreshConnectAgentApproval();
    expect(queryModuleLoaded).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe(`${location.origin}/agent-approval`);
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init).toEqual({
      headers: { 'X-RV-Local-Page': '1' }, cache: 'no-store', signal: expect.any(AbortSignal),
    });
    expect(consent.getConnectAgentApproval()).toEqual({
      alwaysAllow: true, version: consent.AI_BRIDGE_CONSENT_VERSION, licenseAccepted: true,
    });
    expect(flag.followerSkippedSubsystems()).toEqual([]);
    // Healthy counterpart: a real query advances the generation by exactly one.
    expect(consent.isCurrentApprovalGeneration(1)).toBe(true);
  });
});
