// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { getLoopProbeSnapshot, loopProbeValidation } from '../src/core/hmi/connect-loop-probe';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const gateway = vi.hoisted(() => ({ state: 'connected', serverUrl: 'http://probe.test:5100', gatewayUnreachable: false }));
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
const args = { outSignal: 'Probe_Out', inSignal: 'Probe_In' };
const status = { state: 'done', completed: 200, requested: 200, samples: 200, timeouts: 0, meanMs: 25 };
const execute = (id: string, a: unknown = {}, origin: 'ui' | 'mcp' = 'mcp') => commandRegistry.execute(id, a, { origin, viewer });
ensureConnectCommandsRegistered();
beforeAll(async () => { await commandRegistry.preload(['connect.loopProbe.run', 'connect.loopProbe.status']); });
let counter = 0;
beforeEach(() => { gateway.state = 'connected'; gateway.gatewayUnreachable = false; gateway.serverUrl = `http://probe-${++counter}.test:5100`; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); commandRegistry.attachViewer(undefined); });

describe('loop probe commands', () => {
  it('classifies run as signal and status as read, neither is macro capable', () => {
    for (const [id, cls, readOnly] of [['connect.loopProbe.run', 'signal', false], ['connect.loopProbe.status', 'read', true]] as const) {
      const d = commandRegistry.get(id)!;
      expect(commandClassOf(d)).toBe(cls); expect(d.readOnly).toBe(readOnly); expect(d.macro).toBe(false);
    }
  });

  it.each([
    [{ ...args, samples: 9 }, 'Samples'], [{ ...args, samples: 5001 }, 'Samples'],
    [{ ...args, pauseMs: -1 }, 'Pause'], [{ ...args, timeoutMs: 60001 }, 'Timeout'],
    [{ ...args, timeoutMs: 99 }, 'Timeout'], [{ ...args, samples: 10.5 }, 'Samples'],
    [{ ...args, samples: NaN }, 'Samples'], [{ ...args, inSignal: 'Probe_Out' }, 'differ'],
    [{ ...args, outSignal: '' }, 'output'], [{ ...args, inSignal: '' }, 'input'],
  ])('validates arguments %j', (a, reason) => expect(loopProbeValidation(a)).toContain(reason));

  it('posts normalized arguments and returns 202 immediately without waiting for the run', async () => {
    const mocked = vi.fn(async () => new Response(JSON.stringify({ ...status, state: 'running' }), { status: 202 }));
    vi.stubGlobal('fetch', mocked);
    expect(await execute('connect.loopProbe.run', { ...args, outSignal: ' Probe_Out ' })).toMatchObject({ ok: true });
    const [url, init] = mocked.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${gateway.serverUrl}/diagnose/loop-probe`); expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ ...args, samples: 200, pauseMs: 100, timeoutMs: 2000 });
    expect(getLoopProbeSnapshot().status?.state).toBe('running');
    expect(commandRegistry.enabled('connect.loopProbe.run', args, viewer)).toMatchObject({ reason: expect.stringContaining('already running') });
  });

  it('queries GET with the read command and includes the browser chain', async () => {
    const mocked = vi.fn(async () => new Response(JSON.stringify(status)));
    vi.stubGlobal('fetch', mocked);
    const result = await execute('connect.loopProbe.status');
    expect(result).toMatchObject({ ok: true, value: { state: 'done', signalChain: { active: false } } });
    expect((mocked.mock.calls[0] as unknown as [string, RequestInit])[1].method).toBe('GET');
  });

  it('allows status through web_query and refuses run before any write', async () => {
    const attach = commandRegistry.attachViewer.bind(commandRegistry);
    vi.spyOn(commandRegistry, 'attachViewer').mockImplementation(v => attach(v ?? viewer));
    const mocked = vi.fn(async () => new Response(JSON.stringify(status)));
    vi.stubGlobal('fetch', mocked);
    const tools = new McpCommandTools(() => undefined);
    expect(JSON.parse(await tools.webQuery('connect.loopProbe.run', JSON.stringify(args))))
      .toMatchObject({ ok: false, kind: 'not-read-only' });
    expect(mocked).not.toHaveBeenCalled();
    expect(JSON.parse(await tools.webQuery('connect.loopProbe.status')))
      .toMatchObject({ ok: true, value: { state: 'done', signalChain: { active: false } } });
    expect(mocked).toHaveBeenCalledTimes(1);
  });

  it('does not let a late status response replace the accepted new run', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => init.method === 'GET'
      ? new Promise<Response>(resolve => { finish = resolve; })
      : Promise.resolve(new Response(JSON.stringify({ ...status, state: 'running' }), { status: 202 }))));
    const pending = execute('connect.loopProbe.status');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await execute('connect.loopProbe.run', args);
    finish(new Response(JSON.stringify(status)));
    await pending;
    expect(getLoopProbeSnapshot().status?.state).toBe('running');
  });

  it('has the same disconnected refusal for UI and MCP and performs no request', async () => {
    gateway.state = 'disconnected';
    const mocked = vi.fn(); vi.stubGlobal('fetch', mocked);
    const ui = await execute('connect.loopProbe.run', args, 'ui');
    const mcp = await execute('connect.loopProbe.run', args, 'mcp');
    expect(ui).toMatchObject({ ok: false, kind: 'disabled', reason: 'Not connected to a CONNECT gateway.' });
    expect(mcp).toEqual(ui); expect(mocked).not.toHaveBeenCalled();
  });

  it.each([400, 409])('reports the gateway refusal at HTTP %i', async code => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'refused', message: 'Release the force before measuring.' }), { status: code })));
    expect(await execute('connect.loopProbe.run', args)).toMatchObject({ ok: false });
    expect(getLoopProbeSnapshot()).toMatchObject({ starting: false, error: 'Release the force before measuring.' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(status))));
    await execute('connect.loopProbe.status');
    expect(getLoopProbeSnapshot().error).toBe('Release the force before measuring.');
  });

  it('reports an older gateway and locks measurement after a missing endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    await execute('connect.loopProbe.status');
    expect(commandRegistry.enabled('connect.loopProbe.run', args, viewer)).toMatchObject({ reason: expect.stringContaining('Update CONNECT') });
  });
});
