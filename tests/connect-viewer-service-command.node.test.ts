// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

const gateway = vi.hoisted(() => ({ state: 'connected', serverUrl: 'http://service.test:5100' }));
vi.mock('../src/core/hmi/connect-store', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-store')>(), getConnectSnapshot: () => gateway,
}));
vi.mock('../src/core/hmi/connect-rest', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestJson: async (url: string, init: RequestInit) => {
    const response = await fetch(url, init);
    if (!response.ok) throw new Error((await response.json()).error);
    return response.json();
  },
}));

const registry = new CommandRegistry();
ensureConnectCommandsRegistered(registry);
const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
const execute = (args: unknown) => registry.execute('connect.viewerService.set', args, { origin: 'ui', viewer });
beforeAll(async () => { await registry.preload(['connect.viewerService.set']); });
beforeEach(() => { gateway.state = 'connected'; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); registry.attachViewer(undefined); });

describe('connect.viewerService.set', () => {
  it('is an edit action with no macro or document history', () => {
    const descriptor = registry.get('connect.viewerService.set')!;
    expect(commandClassOf(descriptor)).toBe('edit');
    expect(descriptor).toMatchObject({ id: 'connect.viewerService.set', label: 'Set headless mode', toolClass: 'edit', readOnly: false, macro: false, scope: 'none' });
  });

  it.each(['start', 'stop'])('posts %s via CONNECT and returns the status', async action => {
    const status = { state: action === 'start' ? 'starting' : 'stopped', ready: false };
    const fetcher = vi.fn(async () => new Response(JSON.stringify(status)));
    vi.stubGlobal('fetch', fetcher);
    const args = { action, project: 'plant', document: 'Cell', performance: 'realtime', trustProjectCode: true };
    expect(await execute(args)).toMatchObject({ ok: true, value: status });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('http://service.test:5100/web/service', expect.objectContaining({
      method: 'POST', body: JSON.stringify(args),
    }));
  });

  it('refuses disconnected gateways and invalid arguments before sending', async () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    gateway.state = 'disconnected';
    expect(await execute({ action: 'start' })).toMatchObject({ ok: false, reason: 'Not connected to a CONNECT gateway.' });
    gateway.state = 'connected';
    for (const args of [{ action: 'restart' }, { action: 'start', performance: 'fast' },
      { action: 'start', trustProjectCode: '1' }, { action: 'start', project: '' }, { action: 'start', document: 1 }]) {
      expect(await execute(args)).toMatchObject({ ok: false });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('names an unreachable gateway and an endpoint refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Gateway unreachable'); }));
    expect(await execute({ action: 'start' })).toMatchObject({ ok: false, reason: expect.stringContaining('CONNECT could not change headless mode: Gateway unreachable') });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"license-required"}', { status: 403 })));
    expect(await execute({ action: 'start' })).toMatchObject({ ok: false, reason: expect.stringContaining('license-required') });
  });
});
