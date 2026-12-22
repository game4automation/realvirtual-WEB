// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { getLoopProbeSnapshot, observeLoopProbe, patchLoopProbeDraft, type LoopProbeStatus } from '../src/core/hmi/connect-loop-probe';

const gateway = vi.hoisted(() => ({ state: 'connected', serverUrl: '', gatewayUnreachable: false }));
vi.mock('../src/core/hmi/connect-store', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-store')>(), getConnectSnapshot: () => gateway,
}));
vi.mock('../src/core/hmi/connect-rest', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: (url: string, init: RequestInit) => fetch(url, init),
}));
vi.mock('../src/core/hmi/rv-command-registry', async original => {
  const actual = await original<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
const idle: LoopProbeStatus = { state: 'idle', reason: null, outSignal: null, inSignal: null,
  requested: 200, completed: 0, samples: 0, timeouts: 0, meanMs: null, minMs: null, maxMs: null, p95Ms: null };
let status: LoopProbeStatus;
let calls: number;
let counter = 0;
let releases: (() => void)[];
ensureConnectCommandsRegistered();
beforeAll(async () => {
  await commandRegistry.preload(['connect.loopProbe.run', 'connect.loopProbe.status']);
  await import('../src/interfaces/signal-chain-summary');
});
beforeEach(() => {
  vi.useFakeTimers();
  gateway.serverUrl = `http://poll-${++counter}.test:5100`;
  gateway.state = 'connected'; gateway.gatewayUnreachable = false;
  status = { ...idle }; calls = 0; releases = [];
  vi.stubGlobal('fetch', vi.fn(async () => { calls++; return Response.json(status); }));
});
afterEach(async () => {
  releases.forEach(release => release());
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers(); vi.unstubAllGlobals();
});
const observe = () => { const release = observeLoopProbe(viewer); releases.push(release); return release; };
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('shared lazy loop-probe state', () => {
  it('refreshes once on mount and never polls an idle gateway', async () => {
    observe(); await flush();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(1);
    expect(getLoopProbeSnapshot().checking).toBe(false);
  });

  it('shares one poller between summary and form, continues after closing the form, and stops at done', async () => {
    status = { ...idle, state: 'running' };
    observe(); const closeForm = observe(); await flush();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
    closeForm();
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(3);
    status = { ...status, state: 'done', meanMs: 4.2 };
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(4);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(4);
  });

  it('stops with no observers and refreshes immediately on reopening', async () => {
    status = { ...idle, state: 'running' };
    const close = observe(); await flush(); close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(1);
    status = { ...status, state: 'done', meanMs: 4.2 };
    observe(); await flush();
    expect(calls).toBe(2);
    expect(getLoopProbeSnapshot().status?.state).toBe('done');
  });

  it('blocks another run while the mount status is pending and coalesces overlapping mounts', async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    observe(); observe();
    const args = { outSignal: 'Out', inSignal: 'In' };
    expect(commandRegistry.enabled('connect.loopProbe.run', args, viewer)).toEqual({ reason: 'Loading response time status.' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(Response.json({ ...idle, state: 'running' })); await flush();
    expect(getLoopProbeSnapshot().checking).toBe(false);
    expect(commandRegistry.enabled('connect.loopProbe.run', args, viewer)).toMatchObject({ reason: expect.stringContaining('already running') });
  });

  it('retains every draft field and the result separately for each gateway', async () => {
    const first = gateway.serverUrl;
    patchLoopProbeDraft({ outSignal: 'Out', inSignal: 'In', samples: '240', pauseMs: '25', timeoutMs: '3000' });
    status = { ...idle, state: 'done', meanMs: 4.2 };
    const close = observe(); await flush(); close();
    gateway.serverUrl = `${first}/other`;
    expect(getLoopProbeSnapshot().draft).toEqual({ outSignal: '', inSignal: '', samples: '200', pauseMs: '100', timeoutMs: '2000' });
    patchLoopProbeDraft({ samples: '400' });
    gateway.serverUrl = first;
    expect(getLoopProbeSnapshot().draft).toEqual({ outSignal: 'Out', inSignal: 'In', samples: '240', pauseMs: '25', timeoutMs: '3000' });
    expect(getLoopProbeSnapshot().status?.meanMs).toBe(4.2);
  });
});
